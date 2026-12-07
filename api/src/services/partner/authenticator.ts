import type { FastifyInstance, FastifyRequest } from 'fastify'
import { generateSecret, generateURI, verify } from 'otplib'
import QRCode from 'qrcode'
import { loginBlockedStrict, noteLoginFailure } from '../../auth/login-limits.js'
import { verifyPassword } from '../../auth/password-hash.js'
import { revokeUserSessions } from '../../auth/session.js'
import { db } from '../../db/index.js'
import { logActivity } from '../activity.js'
import { sendMail } from '../mail.js'
import { partnerHostOf } from '../partner-hosts.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { partnerAudit } from './audit.js'
import { forgetPartnerMembership } from './membership.js'
import type { PartnerCaller } from './types.js'

/**
 * A signed-in partner adds an authenticator app later (replacing the emailed sign-in code).
 *
 * Two steps, both for a FULL partner session only (routes/partner/authenticator.ts):
 *
 *   start    {password}: the password is checked again through the SAME throttles as sign-in (the
 *            partner host's per-address and per-account `password` failure counters, fail closed
 *            when Redis cannot be read), plus 5 starts per person per 15 minutes. The new secret
 *            lives ONLY in Redis, bound to this session and person, for 10 minutes. It is never
 *            written to nivaro_users before the person proves a code from it.
 *   confirm  {token}: at most 5 tries per pending secret (then it is dropped). On a right code,
 *            in one transaction the secret and totp_enabled are set (conditional: only while
 *            totp_enabled is off, so two confirms never both win) and the member's emailed-code
 *            factor is cleared. Then: caches dropped, every OTHER session ends (this one stays),
 *            the activity and partner audit rows are written, and the person is told by email.
 *
 * Sign-in already asks for the authenticator code first once totp_enabled is set
 * (services/partner-accounts.ts partnerSecondFactor), so the emailed code stops being asked at
 * once; clearing email_factor makes the record say so.
 */

export const AUTHENTICATOR_PENDING_TTL_S = 10 * 60
export const AUTHENTICATOR_MAX_TRIES = 5
export const AUTHENTICATOR_START_MAX = 5
export const AUTHENTICATOR_START_WINDOW_S = 15 * 60

const TOTP_ISSUER = 'Nivaro CMS'

/** An answer the route sends as the partner envelope with this status and fixed text. */
export class AuthenticatorRefusal extends Error {
  readonly statusCode: number
  readonly code: string
  readonly retryAfter?: number
  constructor(statusCode: number, code: string, message: string, retryAfter?: number) {
    super(message)
    this.name = 'AuthenticatorRefusal'
    this.statusCode = statusCode
    this.code = code
    this.retryAfter = retryAfter
  }
}

const BUSY = () => new AuthenticatorRefusal(503, 'BUSY', 'Busy. Try again shortly.')
const TOO_MANY = (wait?: number) =>
  new AuthenticatorRefusal(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', wait)

const tenant = () => currentTenantKey()
/** The pending secret: tenant + session id; the value names the person, so another person's
 *  session never reads it. */
const secretKey = (sid: string) => `nvr:partner-totp-pending:${tenant()}:${sid}`
const triesKey = (sid: string) => `nvr:partner-totp-tries:${tenant()}:${sid}`
const startKey = (userId: string) =>
  `nvr:partner-totp-start:${tenant()}:${String(userId).toUpperCase()}`

type Pending = { u: string; secret: string }

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

function sidOf(req: FastifyRequest): string {
  const sid = (req.session as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof sid !== 'string' || sid === '')
    throw new AuthenticatorRefusal(403, 'NOT_ALLOWED', 'Not allowed.')
  return sid
}

function redisOf(app: FastifyInstance) {
  const redis = (app as { redis?: FastifyInstance['redis'] }).redis
  if (!redis) throw BUSY()
  return redis
}

/** Count one event against `key` in its window: true while at or under `max`. */
async function underLimit(
  redis: FastifyInstance['redis'],
  key: string,
  max: number,
  windowS: number
): Promise<boolean> {
  const n = await redis.incr(key)
  if (n === 1 || (await redis.ttl(key)) < 0) await redis.expire(key, windowS)
  return n <= max
}

function parsePending(raw: string | null): Pending | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<Pending>
    return typeof v.u === 'string' && typeof v.secret === 'string'
      ? { u: v.u, secret: v.secret }
      : null
  } catch {
    return null
  }
}

async function verifyCode(secret: string, token: string): Promise<boolean> {
  if (!/^\d{6}$/.test(token)) return false
  try {
    return (await verify({ secret, token, epochTolerance: 30 })).valid === true
  } catch {
    return false
  }
}

type AuthRow = {
  id: string
  email: string | null
  first_name: string | null
  password_hash: string | null
  totp_enabled: unknown
}

async function readUser(userId: string): Promise<AuthRow> {
  const row = (await db('nivaro_users')
    .where({ id: userId })
    .first('id', 'email', 'first_name', 'password_hash', 'totp_enabled')) as AuthRow | undefined
  if (!row) throw new AuthenticatorRefusal(404, 'NOT_FOUND', 'Not found.')
  return row
}

const alreadyOn = () =>
  new AuthenticatorRefusal(
    409,
    'AUTHENTICATOR_ALREADY_ON',
    'An authenticator app is already set up.'
  )

/** Step 1. THROWS AuthenticatorRefusal for every refusal. */
export async function startPartnerAuthenticator(
  app: FastifyInstance,
  req: FastifyRequest,
  caller: PartnerCaller,
  password: string
): Promise<{ qr: string; uri: string; secret: string }> {
  const sid = sidOf(req)
  const userId = String(caller.userId)
  const host = partnerHostOf(req)
  if (!host || host.strict) throw new AuthenticatorRefusal(404, 'NOT_FOUND', 'Not found.')
  const redis = redisOf(app)
  const user = await readUser(userId)
  if (truthy(user.totp_enabled)) throw alreadyOn()

  // The same counters as sign-in on this host (routes/auth.ts /login/password): per address and
  // per `<host>|<email>`. A limit that cannot be read refuses (fail closed).
  const email = String(user.email ?? '')
    .toLowerCase()
    .trim()
  const throttleKey = `${host.host}|${email}`
  const blocked = await loginBlockedStrict(redis, 'password', req.ip, throttleKey)
  if (blocked === 'unavailable') throw BUSY()
  if (blocked != null) throw TOO_MANY(blocked)

  const valid = user.password_hash ? await verifyPassword(password, user.password_hash) : false
  if (!valid) {
    await noteLoginFailure(redis, 'password', req.ip, throttleKey)
    throw new AuthenticatorRefusal(403, 'REAUTH_FAILED', 'That password is not right.')
  }

  try {
    if (
      !(await underLimit(
        redis,
        startKey(userId),
        AUTHENTICATOR_START_MAX,
        AUTHENTICATOR_START_WINDOW_S
      ))
    )
      throw TOO_MANY(AUTHENTICATOR_START_WINDOW_S)
  } catch (err) {
    if (err instanceof AuthenticatorRefusal) throw err
    throw BUSY()
  }

  const secret = generateSecret()
  const uri = generateURI({ issuer: TOTP_ISSUER, label: email || userId, secret })
  const qr = await QRCode.toDataURL(uri)
  try {
    const pending: Pending = { u: userId.toUpperCase(), secret }
    await redis.set(secretKey(sid), JSON.stringify(pending), 'EX', AUTHENTICATOR_PENDING_TTL_S)
    await redis.del(triesKey(sid))
  } catch {
    throw BUSY()
  }
  return { qr, uri, secret }
}

/** Step 2. THROWS AuthenticatorRefusal for every refusal. */
export async function confirmPartnerAuthenticator(
  app: FastifyInstance,
  req: FastifyRequest,
  caller: PartnerCaller,
  token: string
): Promise<{ second_factor: 'totp' }> {
  const sid = sidOf(req)
  const userId = String(caller.userId)
  const redis = redisOf(app)

  let pending: Pending | null
  try {
    pending = parsePending(await redis.get(secretKey(sid)))
  } catch {
    throw BUSY()
  }
  if (!pending || pending.u !== userId.toUpperCase())
    throw new AuthenticatorRefusal(
      409,
      'AUTHENTICATOR_NOT_STARTED',
      'Start again: no authenticator set-up is waiting.'
    )

  // Every attempt is counted before it is judged (atomic, so parallel guesses never exceed the
  // limit); the fifth wrong one drops the secret.
  let tries: number
  try {
    tries = await redis.incr(triesKey(sid))
    if (tries === 1 || (await redis.ttl(triesKey(sid))) < 0)
      await redis.expire(triesKey(sid), AUTHENTICATOR_PENDING_TTL_S)
  } catch {
    throw BUSY()
  }
  const drop = async () => {
    try {
      await redis.del(secretKey(sid), triesKey(sid))
    } catch {
      /* the key expires on its own */
    }
  }
  const invalid = () =>
    new AuthenticatorRefusal(400, 'CODE_INVALID', 'That code is not right. Try the newest one.')
  if (tries > AUTHENTICATOR_MAX_TRIES) {
    await drop()
    throw invalid()
  }
  if (!(await verifyCode(pending.secret, token))) {
    if (tries >= AUTHENTICATOR_MAX_TRIES) await drop()
    throw invalid()
  }

  const user = await readUser(userId)
  const now = new Date()
  try {
    await db.transaction(async (trx) => {
      const changed = await trx('nivaro_users')
        .where({ id: userId })
        .andWhere((q) => q.where('totp_enabled', false).orWhereNull('totp_enabled'))
        .update({ totp_secret: pending.secret, totp_enabled: true, updated_at: now })
      if (changed === 0) throw alreadyOn()
      await trx('nivaro_partner_members')
        .where({ user_id: userId })
        .update({ email_factor: false, updated_at: now })
    })
  } catch (err) {
    if (err instanceof AuthenticatorRefusal) {
      await drop()
      throw err
    }
    throw BUSY()
  }
  await drop()
  forgetPartnerMembership(userId)

  await logActivity({ action: 'totp_enabled', user: userId, req, comment: 'partner authenticator' })
  await partnerAudit(app, req, caller, 'factor_change', undefined, { method: 'totp' })
  try {
    if (user.email)
      await sendMail({
        to: user.email,
        subject: 'An authenticator app now gives your sign-in codes',
        template: 'partner-authenticator-added',
        data: {
          first_name: user.first_name ?? null,
          host: partnerHostOf(req)?.host ?? ''
        },
        skipDigest: true,
        category: 'partner'
      })
  } catch (err) {
    app.log?.warn?.({ err }, 'partner authenticator: the security mail could not be sent')
  }

  // Every other session ends, this one stays. Done last, after the change is final: when the
  // sessions cannot all be found the answer is 409 SESSIONS_NOT_ENDED (the change itself stands;
  // the client retries through endOtherPartnerSessions).
  try {
    await revokeUserSessions(redis, userId, { except: sid })
  } catch (err) {
    app.log?.warn?.({ err }, 'partner authenticator: other sessions could not be ended')
    // The app IS on. 409, not 503: a retry of confirm can never work (AUTHENTICATOR_ALREADY_ON),
    // the client must call POST /me/sessions/end-others instead.
    throw new AuthenticatorRefusal(
      409,
      'SESSIONS_NOT_ENDED',
      'The authenticator app is on, but your other devices could not be signed out. Sign them out again.'
    )
  }
  return { second_factor: 'totp' }
}

export const END_OTHERS_MAX = 5
export const END_OTHERS_WINDOW_S = 15 * 60
const endOthersKey = (userId: string) =>
  `nvr:partner-end-others:${tenant()}:${String(userId).toUpperCase()}`

/**
 * Ends every OTHER session of the caller (this one stays): the retry path of a confirm that
 * answered SESSIONS_NOT_ENDED. 5 per person per 15 minutes. THROWS AuthenticatorRefusal.
 */
export async function endOtherPartnerSessions(
  app: FastifyInstance,
  req: FastifyRequest,
  caller: PartnerCaller
): Promise<{ ended: true }> {
  const sid = sidOf(req)
  const userId = String(caller.userId)
  const redis = redisOf(app)
  try {
    if (!(await underLimit(redis, endOthersKey(userId), END_OTHERS_MAX, END_OTHERS_WINDOW_S)))
      throw TOO_MANY(END_OTHERS_WINDOW_S)
  } catch (err) {
    if (err instanceof AuthenticatorRefusal) throw err
    throw BUSY()
  }
  try {
    await revokeUserSessions(redis, userId, { except: sid })
  } catch (err) {
    app.log?.warn?.({ err }, 'partner sessions: other sessions could not be ended')
    throw BUSY()
  }
  await partnerAudit(app, req, caller, 'factor_change', undefined, { method: 'end_other_sessions' })
  return { ended: true }
}
