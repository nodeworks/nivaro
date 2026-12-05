import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  clearLoginFailures,
  loginBlockedStrict,
  noteLoginFailure,
  SIGN_IN_UNAVAILABLE,
  tooManyAttemptsBody
} from '../auth/login-limits.js'
import { signInAllowedByRole } from '../auth/role-sign-in.js'
import { config } from '../config.js'
import { whereEqualsCi } from '../db/dialect/h2.js'
import { db } from '../db/index.js'
import { authenticate } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { sendMail } from '../services/mail.js'
import { markPartnerEmailFactor, partnerEmailCodeAllowed } from '../services/partner/membership.js'
import {
  PARTNER_PASSWORD_MIN,
  partnerAccountInfo,
  partnerAccountState,
  partnerSecondFactor,
  partnerSetupOpen,
  setPartnerPassword
} from '../services/partner-accounts.js'
import { type PartnerHost, partnerHostOf } from '../services/partner-hosts.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { pendingSecondFactorStale, startSignedInSession } from './auth.js'

/**
 * Partner hosts (services/partner-hosts.ts): the emailed sign-in code and the password reset.
 * Mounted under /api/auth only when partner hosts are configured; every route answers 404 on an
 * internal host (and the gate answers 404 on a strict one).
 *
 *   POST /email-code/send      mails a 6-digit code to the account's address, for
 *                              (a) a sign-in waiting for its emailed code (the password step
 *                              answered `email_code_required`), or
 *                              (b) a setup-only session enrolling email as its second factor.
 *   POST /email-code/verify    {code}: (a) completes the sign-in like POST /auth/totp; (b) marks
 *                              this session as having proved the factor (partnerFactorProven),
 *                              like a TOTP enrolment's verify; for a core partner member the
 *                              emailed code becomes its second factor (markPartnerEmailFactor).
 *   POST /password-reset/request   {email}: always 202 with the same words; mails a link to an
 *                              'active' or 'pending' partner account (never anyone else).
 *   POST /password-reset/complete  {token, password}: sets the password (>= 12 characters) and
 *                              ends every session and phone of that person; 204.
 *
 * A pending emailed-code sign-in lapses 15 minutes after the password step, or as soon as the
 * account's password changes (routes/auth.ts pendingSecondFactorStale).
 *
 * A member of a partner workspace whose second-factor rule is 'app_only'
 * (services/partner/membership.ts partnerEmailCodeAllowed) never sends nor verifies an emailed
 * code: 403 EMAIL_CODE_NOT_ALLOWED (a rule that cannot be read: 503 SIGN_IN_UNAVAILABLE).
 *
 * Secrets: a code is kept in Redis only as an HMAC (SESSION_SECRET) per tenant + session, 10
 * minutes, 5 tries, at most 3 sends per account per 15 minutes (a send that fails gives its count
 * back); a reset token only as its SHA-256, 30 minutes, single use, host-bound, at most
 * PARTNER_RESET_LIVE_LINKS live per account (the oldest goes; a completed reset drops them all),
 * sent as `<entry origin, default https://<host>>/reset#token=…` — in the FRAGMENT (never the
 * query string, so it never reaches a server log or a Referer). Neither is logged; the mail log keeps a masked copy
 * that is never resent (MailOptions.logRedact). The reset limit keys carry an HMAC of the email /
 * address, never the bare value.
 */

export const PARTNER_CODE_TTL_S = 10 * 60
export const PARTNER_CODE_MAX_TRIES = 5
export const PARTNER_CODE_MAX_SENDS = 3
export const PARTNER_CODE_SEND_WINDOW_S = 15 * 60
export const PARTNER_RESET_TTL_S = 30 * 60
/** Live reset links one account may hold at once: a stranger's request never kills the owner's. */
export const PARTNER_RESET_LIVE_LINKS = 2
const RESET_MAX_PER_EMAIL = 3
const RESET_MAX_PER_ADDRESS = 20
const RESET_WINDOW_S = 15 * 60

/** The one answer a reset request gets, whoever the email belongs to. */
export const RESET_REQUESTED = {
  ok: true,
  message: 'If that email has an account here, we sent it a link to reset the password.'
}

const NO_PENDING = { error: 'No sign-in is waiting for a code. Sign in again.', code: 'NO_PENDING' }
const EMAIL_CODE_NOT_ALLOWED = {
  error: 'This account signs in with an authenticator app.',
  code: 'EMAIL_CODE_NOT_ALLOWED'
}
const LINK_INVALID = {
  error: 'This link has expired or was already used. Ask for a new one.',
  code: 'RESET_LINK_INVALID'
}

type Purpose = 'signin' | 'setup'
type CodeRecord = { u: string; p: Purpose; h: string }
type ResetRecord = { u: string; h: string }

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')
const tenant = () => currentTenantKey()
const codeKey = (sid: string) => `nvr:partner-code:${tenant()}:${sid}`
const triesKey = (sid: string) => `nvr:partner-code-tries:${tenant()}:${sid}`
const sendsKey = (userId: string) => `nvr:partner-code-sends:${tenant()}:${userId.toUpperCase()}`
const resetKey = (tokenHash: string) => `nvr:partner-reset:${tenant()}:${tokenHash}`
const resetUserKey = (userId: string) =>
  `nvr:partner-reset-user:${tenant()}:${userId.toUpperCase()}`

/** HMAC (SESSION_SECRET) of `input`: the stored form of a code, and the email / address in the
 *  reset limit keys (a bare hash of an email is a lookup table away from the address). */
function keyedDigest(input: string): string {
  return createHmac('sha256', config.SESSION_SECRET).update(input).digest('hex')
}

/** The stored form of a code: an HMAC bound to the tenant, session, account and purpose. */
function codeDigest(sid: string, userId: string, purpose: Purpose, code: string): string {
  return keyedDigest(`partner-code:${tenant()}:${sid}:${userId.toUpperCase()}:${purpose}:${code}`)
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

/** The public origin of a mailed link: the entry's configured `origin` (validated at load,
 *  services/partner-hosts.ts), else `https://<host>`. Never anything from the request — a client
 *  must not be able to point a mailed link elsewhere. */
function linkOrigin(partner: PartnerHost): string {
  return partner.origin ?? `https://${partner.host}`
}

function notFound(reply: FastifyReply) {
  return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' })
}

/** The configured partner host this request arrived on; null = internal or strict (404). */
function livePartnerHost(req: FastifyRequest): PartnerHost | null {
  const p = partnerHostOf(req)
  return p && !p.strict ? p : null
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/** Count one send against the account; seconds to wait when over the limit, else null. */
async function sendLimitWait(app: FastifyInstance, userId: string): Promise<number | null> {
  const key = sendsKey(userId)
  const n = await app.redis.incr(key)
  if (n === 1 || (await app.redis.ttl(key)) < 0)
    await app.redis.expire(key, PARTNER_CODE_SEND_WINDOW_S)
  if (n <= PARTNER_CODE_MAX_SENDS) return null
  const ttl = await app.redis.ttl(key)
  return ttl > 0 ? ttl : PARTNER_CODE_SEND_WINDOW_S
}

/** Count one event against `key` in its window: true while under `max`. */
async function underLimit(
  app: FastifyInstance,
  key: string,
  max: number,
  windowS: number
): Promise<boolean> {
  const n = await app.redis.incr(key)
  if (n === 1 || (await app.redis.ttl(key)) < 0) await app.redis.expire(key, windowS)
  return n <= max
}

/**
 * ctx.partnerHosts.startSetupSession: open a SETUP-ONLY session on this request for a partner
 * account that has just proved who it is some other way (an extension's invitation, which also
 * set its password through ctx.partnerHosts.setPassword) — so the person goes straight on to
 * choosing a second factor, with no second password entry. Exactly what a password sign-in gives
 * a partner account with no factor yet (routes/auth.ts): a NEW session id, partnerHost = this
 * host, partnerSetup. Refused (coded error, no session) unless the request is on a live partner
 * host and the account (asked fresh, fail closed) is 'pending' or 'active' inside its setup
 * window with no second factor yet, in a role it may sign in with there.
 */
export async function startPartnerSetupSession(
  app: FastifyInstance,
  req: FastifyRequest,
  userId: string
): Promise<void> {
  const fail = (message: string, code: string, statusCode = 409) =>
    Object.assign(new Error(message), { code, statusCode })
  const partner = livePartnerHost(req)
  if (!partner) throw fail('Not on a partner host.', 'NOT_ON_PARTNER_HOST', 404)
  const user = (await db('nivaro_users')
    .where({ id: String(userId), status: 'active' })
    .first('id', 'role', 'totp_enabled', 'created_at', 'account_kind')) as
    | (Record<string, unknown> & { id: string; role?: string | null })
    | undefined
  if (!user) throw fail('Account not found.', 'NOT_FOUND', 404)
  const info = await partnerAccountInfo(String(user.id), { fresh: true, onError: 'refuse' })
  if (info.v === 'unknown')
    throw fail('Could not check this account. Try again.', 'PARTNER_CHECK_FAILED', 503)
  if (info.v === null) throw fail('Not a partner account.', 'NOT_A_PARTNER_ACCOUNT', 403)
  const factor = await partnerSecondFactor(user)
  if (factor === 'unknown')
    throw fail('Could not check this account. Try again.', 'PARTNER_CHECK_FAILED', 503)
  if (factor !== null || !partnerSetupOpen(info.v, info.setupUntil, user.created_at))
    throw fail('This account is not waiting for its set-up.', 'PARTNER_SETUP_CLOSED')
  if (!(await signInAllowedByRole(user as never, { partnerHost: partner })))
    throw fail('Sign-in is turned off for this account.', 'SIGN_IN_DISABLED', 403)
  await startSignedInSession(app, req, String(user.id), 'password')
  req.session.partnerHost = partner.host
  req.session.partnerSetup = true
  await logActivity({
    action: 'login',
    user: user.id,
    req,
    comment: 'second factor setup (invitation)'
  })
}

export async function partnerAuthRoutes(app: FastifyInstance) {
  /** End a pending emailed-code sign-in on this session. */
  function clearPending(req: FastifyRequest): void {
    req.session.pendingEmailCodeUserId = undefined
    req.session.pendingPartnerHost = undefined
    req.session.pendingAt = undefined
    req.session.pendingPwFp = undefined
    req.session.totpFailures = undefined
  }

  /** The account's reset links still live, oldest first (the per-account list, pruned of links
   *  that expired or were used). */
  async function liveResetHashes(userId: string): Promise<string[]> {
    const list = parseJson<unknown>(await app.redis.get(resetUserKey(userId)))
    const out: string[] = []
    for (const h of Array.isArray(list) ? list : [])
      if (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) && (await app.redis.get(resetKey(h))))
        out.push(h)
    return out
  }

  /**
   * Who a code is for on this request: the account of a pending emailed-code sign-in on THIS
   * host, or (a setup-only session) the signed-in account. Answers the refusal itself and
   * returns null otherwise. A TOTP-pending sign-in never gets an emailed code (email is not a
   * fallback for an authenticator), nor does a full session.
   */
  async function codeTarget(
    req: FastifyRequest,
    reply: FastifyReply,
    partner: PartnerHost
  ): Promise<{ userId: string; purpose: Purpose } | null> {
    const pending = req.session.pendingEmailCodeUserId
    if (pending) {
      // Same host, under 15 minutes old, and the password unchanged since the password step
      // (a reset in between ends it).
      const row = (await db('nivaro_users')
        .where({ id: String(pending) })
        .first('password_hash')) as { password_hash?: unknown } | undefined
      if (
        req.session.pendingPartnerHost !== partner.host ||
        pendingSecondFactorStale(req.session, row?.password_hash, { requireStamp: true })
      ) {
        clearPending(req)
        void reply.code(400).send(NO_PENDING)
        return null
      }
      return { userId: String(pending), purpose: 'signin' }
    }
    if (req.session.pendingTotpUserId || !req.session.userId) {
      void reply.code(400).send(NO_PENDING)
      return null
    }
    // A signed-in session: judged by authenticate (partner host, account state, setup window);
    // a refusal there answers 401.
    await authenticate(req, reply)
    if (!req.user || !req.partnerSetupOnly) {
      void reply
        .code(400)
        .send({ error: 'Your sign-in is already complete.', code: 'NOT_IN_SETUP' })
      return null
    }
    return { userId: String(req.user.id), purpose: 'setup' }
  }

  /**
   * The workspace's second-factor rule: an 'app_only' member never uses the emailed code. Sends
   * the refusal itself (a pending sign-in ends) and answers true when refused; a rule that
   * cannot be read refuses too (fail closed).
   */
  async function emailCodeRefusal(
    req: FastifyRequest,
    reply: FastifyReply,
    target: { userId: string; purpose: Purpose }
  ): Promise<boolean> {
    let allowed: boolean
    try {
      allowed = await partnerEmailCodeAllowed(target.userId)
    } catch {
      void reply.code(503).header('Retry-After', '60').send(SIGN_IN_UNAVAILABLE)
      return true
    }
    if (allowed) return false
    if (target.purpose === 'signin') clearPending(req)
    void reply.code(403).send(EMAIL_CODE_NOT_ALLOWED)
    return true
  }

  async function activeUser(userId: string) {
    return (await db('nivaro_users')
      .where({ id: userId, status: 'active' })
      .first('id', 'email', 'first_name', 'totp_enabled', 'role', 'status')) as
      | {
          id: string
          email?: string | null
          first_name?: string | null
          totp_enabled?: unknown
          role?: string | null
        }
      | undefined
  }

  app.post('/email-code/send', async (req, reply) => {
    const partner = livePartnerHost(req)
    if (!partner) return notFound(reply)
    reply.header('Cache-Control', 'no-store')
    const target = await codeTarget(req, reply, partner)
    if (!target) return reply
    if (await emailCodeRefusal(req, reply, target)) return reply
    const user = await activeUser(target.userId)
    const email = typeof user?.email === 'string' ? user.email.trim() : ''
    // A sign-in waiting for an emailed code: the account must still use the emailed code.
    const factorOk =
      target.purpose === 'setup' || (user && (await partnerSecondFactor(user)) === 'email')
    if (!user || !email || !factorOk) {
      if (target.purpose === 'signin') clearPending(req)
      return reply.code(400).send(NO_PENDING)
    }
    // No Redis = no send limit and nowhere to keep the code: refused (fail closed).
    let wait: number | null
    try {
      wait = await sendLimitWait(app, target.userId)
    } catch {
      return reply.code(503).header('Retry-After', '60').send(SIGN_IN_UNAVAILABLE)
    }
    if (wait != null)
      return reply
        .code(429)
        .header('Retry-After', String(wait))
        .send({
          error: `Too many codes sent. Try again in ${Math.max(1, Math.ceil(wait / 60))} minutes.`,
          code: 'CODE_SEND_LIMIT',
          retry_after: wait
        })

    const sid = req.session.sessionId
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const record: CodeRecord = {
      u: target.userId,
      p: target.purpose,
      h: codeDigest(sid, target.userId, target.purpose, code)
    }
    await app.redis.setex(codeKey(sid), PARTNER_CODE_TTL_S, JSON.stringify(record))
    await app.redis.del(triesKey(sid))
    let sent: Awaited<ReturnType<typeof sendMail>> | null = null
    try {
      sent = await sendMail({
        to: email,
        subject: 'Your sign-in code',
        template: 'partner-sign-in-code',
        data: {
          code,
          first_name: user.first_name ?? null,
          host: partner.host,
          minutes: PARTNER_CODE_TTL_S / 60,
          purpose: target.purpose
        },
        skipDigest: true,
        logRedact: [code]
      })
    } catch {
      sent = null
    }
    if (!sent || sent.status === 'failed' || sent.status === 'unconfigured') {
      await app.redis.del(codeKey(sid))
      // A code that never left does not count against the account's sends.
      await app.redis.decr(sendsKey(target.userId)).catch(() => undefined)
      return reply
        .code(503)
        .send({ error: 'The code could not be sent. Try again shortly.', code: 'CODE_NOT_SENT' })
    }
    return reply.send({ ok: true, expires_in: PARTNER_CODE_TTL_S })
  })

  app.post('/email-code/verify', async (req, reply) => {
    const partner = livePartnerHost(req)
    if (!partner) return notFound(reply)
    reply.header('Cache-Control', 'no-store')
    const code = String((req.body as { code?: unknown } | null)?.code ?? '').replace(/\s+/g, '')
    if (!/^\d{6}$/.test(code))
      return reply.code(400).send({ error: 'Enter the 6-digit code.', code: 'CODE_FORMAT' })
    const target = await codeTarget(req, reply, partner)
    if (!target) return reply
    if (await emailCodeRefusal(req, reply, target)) return reply
    // The same per-account and per-address limits as an authenticator code.
    const blocked = await loginBlockedStrict(app.redis, 'totp', req.ip, target.userId)
    if (blocked === 'unavailable')
      return reply.code(503).header('Retry-After', '60').send(SIGN_IN_UNAVAILABLE)
    if (blocked != null)
      return reply
        .code(429)
        .header('Retry-After', String(blocked))
        .send(tooManyAttemptsBody(blocked))

    const sid = req.session.sessionId
    const record = parseJson<CodeRecord>(await app.redis.get(codeKey(sid)))
    if (!record || record.u !== target.userId || record.p !== target.purpose) {
      if (record) await app.redis.del(codeKey(sid))
      return reply
        .code(400)
        .send({ error: 'That code has expired. Send a new one.', code: 'NO_CODE' })
    }
    const tries = await app.redis.incr(triesKey(sid))
    if (tries === 1) await app.redis.expire(triesKey(sid), PARTNER_CODE_TTL_S)
    const right =
      tries <= PARTNER_CODE_MAX_TRIES &&
      sameHex(codeDigest(sid, target.userId, target.purpose, code), record.h)
    // A right code is spent at once; only the request that removed it goes on.
    if (right && (await app.redis.del(codeKey(sid))) === 1) {
      await app.redis.del(triesKey(sid))
      await clearLoginFailures(app.redis, 'totp', target.userId)
      if (target.purpose === 'setup') {
        // A core partner member: the emailed code becomes its second factor now (an extension
        // account keeps its own record). Refused under an 'app_only' rule.
        let marked: Awaited<ReturnType<typeof markPartnerEmailFactor>>
        try {
          marked = await markPartnerEmailFactor(target.userId)
        } catch {
          return reply.code(503).header('Retry-After', '60').send(SIGN_IN_UNAVAILABLE)
        }
        if (marked === 'refused') return reply.code(403).send(EMAIL_CODE_NOT_ALLOWED)
        req.session.partnerFactorProven = true
        await logActivity({
          action: 'two-factor-verified',
          user: target.userId,
          req,
          comment: 'emailed code'
        })
        return reply.send({ ok: true })
      }
      return completeSignIn(req, reply, partner, target.userId)
    }
    if (right)
      return reply
        .code(400)
        .send({ error: 'That code has expired. Send a new one.', code: 'NO_CODE' })

    await noteLoginFailure(app.redis, 'totp', req.ip, target.userId)
    if (tries >= PARTNER_CODE_MAX_TRIES) {
      await app.redis.del(codeKey(sid), triesKey(sid))
      if (target.purpose === 'signin') {
        clearPending(req)
        return reply
          .code(401)
          .send({ error: 'Too many wrong codes. Sign in again.', code: 'CODE_RESTART' })
      }
      return reply
        .code(401)
        .send({ error: 'Too many wrong codes. Send a new code.', code: 'CODE_RESTART' })
    }
    return reply.code(401).send({ error: 'Invalid verification code', code: 'CODE_WRONG' })
  })

  /** A right emailed code at sign-in: the account is re-judged, then signed in on this host. */
  async function completeSignIn(
    req: FastifyRequest,
    reply: FastifyReply,
    partner: PartnerHost,
    userId: string
  ) {
    const user = await activeUser(userId)
    const state = await partnerAccountState(userId, { fresh: true, onError: 'refuse' })
    const ok =
      !!user &&
      (state === 'active' || state === 'pending') &&
      (await partnerSecondFactor(user)) === 'email' &&
      (await signInAllowedByRole(user as never, { partnerHost: partner }))
    if (!ok || !user) {
      clearPending(req)
      return reply.code(400).send(NO_PENDING)
    }
    await startSignedInSession(app, req, String(user.id), 'password')
    req.session.partnerHost = partner.host
    // A 'pending' account that already has its factor: setup-only, the factor proven here.
    if (state === 'pending') {
      req.session.partnerSetup = true
      req.session.partnerFactorProven = true
    }
    await logActivity({ action: 'login', user: user.id, req, comment: 'emailed code' })
    // A full partner sign-in (password + emailed code) is written to its organisation's activity.
    if (state === 'active') {
      const { auditPartnerSignIn } = await import('../services/partner/audit.js')
      await auditPartnerSignIn(app, req, String(user.id), 'email')
    }
    // Never the internal app's address on a partner host.
    return reply.send({ ok: true, returnTo: '/' })
  }

  app.post('/password-reset/request', async (req, reply) => {
    const partner = livePartnerHost(req)
    if (!partner) return notFound(reply)
    const raw = (req.body as { email?: unknown } | null)?.email
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    const ip = String(req.ip ?? '')
    const origin = linkOrigin(partner)
    // The work runs after the answer: the answer and its timing are the same for every email.
    if (email && email.length <= 320 && email.includes('@'))
      setImmediate(() => {
        mailResetLink(partner, origin, email, ip).catch((err: unknown) => {
          req.log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'partner password reset: the link could not be sent'
          )
        })
      })
    return reply.code(202).header('Cache-Control', 'no-store').send(RESET_REQUESTED)
  })

  /** Mail a reset link to an 'active' or 'pending' partner account; nothing for anyone else. */
  async function mailResetLink(
    partner: PartnerHost,
    origin: string,
    email: string,
    ip: string
  ): Promise<void> {
    if (
      ip &&
      !(await underLimit(
        app,
        `nvr:partner-reset-ip:${tenant()}:${keyedDigest(`partner-reset-ip:${ip}`)}`,
        RESET_MAX_PER_ADDRESS,
        RESET_WINDOW_S
      ))
    )
      return
    if (
      !(await underLimit(
        app,
        `nvr:partner-reset-sends:${tenant()}:${keyedDigest(`partner-reset-email:${email}`)}`,
        RESET_MAX_PER_EMAIL,
        RESET_WINDOW_S
      ))
    )
      return
    const user = (await whereEqualsCi(db('nivaro_users'), db, 'email', email)
      .where({ status: 'active' })
      .first('id', 'email', 'first_name')) as
      | { id: string; email?: string | null; first_name?: string | null }
      | undefined
    if (!user?.email) return
    const state = await partnerAccountState(user.id, { fresh: true, onError: 'refuse' })
    if (state !== 'active' && state !== 'pending') return

    const token = randomBytes(32).toString('base64url')
    const hash = sha256(token)
    const record: ResetRecord = { u: String(user.id), h: partner.host }
    await app.redis.setex(resetKey(hash), PARTNER_RESET_TTL_S, JSON.stringify(record))
    // At most PARTNER_RESET_LIVE_LINKS live links per account: the oldest beyond that goes, so
    // someone else asking for links never kills the one the owner just got.
    const live: string[] = []
    for (const h of await liveResetHashes(String(user.id))) live.push(h)
    live.push(hash)
    while (live.length > PARTNER_RESET_LIVE_LINKS) {
      const oldest = live.shift()
      if (oldest) await app.redis.del(resetKey(oldest))
    }
    await app.redis.setex(resetUserKey(String(user.id)), PARTNER_RESET_TTL_S, JSON.stringify(live))
    await sendMail({
      to: user.email,
      subject: 'Reset your password',
      template: 'partner-password-reset',
      data: {
        first_name: user.first_name ?? null,
        host: partner.host,
        // The token rides the fragment: browsers never send it to a server.
        reset_url: `${origin}/reset#token=${token}`,
        minutes: PARTNER_RESET_TTL_S / 60
      },
      skipDigest: true,
      logRedact: [token]
    })
  }

  app.post('/password-reset/complete', async (req, reply) => {
    const partner = livePartnerHost(req)
    if (!partner) return notFound(reply)
    reply.header('Cache-Control', 'no-store')
    const body = (req.body ?? {}) as { token?: unknown; password?: unknown }
    const password = typeof body.password === 'string' ? body.password : ''
    // The password is judged first: a refused one never spends the link.
    if (password.length < PARTNER_PASSWORD_MIN)
      return reply.code(400).send({
        error: `A password needs at least ${PARTNER_PASSWORD_MIN} characters.`,
        code: 'PASSWORD_TOO_SHORT'
      })
    if (password.length > 1024)
      return reply
        .code(400)
        .send({ error: 'That password is too long.', code: 'PASSWORD_TOO_LONG' })
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) return reply.code(400).send(LINK_INVALID)
    const key = resetKey(sha256(token))
    const record = parseJson<ResetRecord>(await app.redis.get(key))
    if (!record?.u || record.h !== partner.host) return reply.code(400).send(LINK_INVALID)
    const state = await partnerAccountState(record.u, { fresh: true, onError: 'refuse' })
    if (state === 'unknown')
      return reply
        .code(503)
        .send({ error: 'Could not check this account. Try again.', code: 'PARTNER_CHECK_FAILED' })
    if (state !== 'active' && state !== 'pending') {
      await app.redis.del(key)
      return reply.code(400).send(LINK_INVALID)
    }
    // Single use: only the request that takes the token goes on. Every other live link of the
    // account goes too: the password it was for is gone.
    if (!(await app.redis.getdel(key))) return reply.code(400).send(LINK_INVALID)
    for (const h of await liveResetHashes(record.u)) await app.redis.del(resetKey(h))
    await app.redis.del(resetUserKey(record.u))
    try {
      // Ends every session and phone of that person (none of them is this request's).
      await setPartnerPassword(app.redis, record.u, password)
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'PASSWORD_TOO_SHORT' || code === 'PASSWORD_TOO_LONG')
        return reply.code(400).send({ error: (err as Error).message, code })
      return reply
        .code(503)
        .send({ error: 'The password could not be set. Ask for a new link.', code: 'RESET_FAILED' })
    }
    // The owner of the mailbox proved it: this host's sign-in lockout for the account lifts.
    const row = (await db('nivaro_users').where({ id: record.u }).first('email')) as
      | { email?: string | null }
      | undefined
    if (row?.email)
      await clearLoginFailures(
        app.redis,
        'password',
        `${partner.host}|${row.email.toLowerCase().trim()}`
      )
    await logActivity({
      action: 'password-reset',
      user: record.u,
      req,
      comment: 'emailed link (partner host)'
    })
    return reply.code(204).send()
  })
}
