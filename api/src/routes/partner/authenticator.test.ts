import { generate } from 'otplib'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A1,
  A2,
  boot,
  ctx,
  HOST,
  PROOF,
  redisFake,
  shutdown
} from '../../test/helpers/partner-routes.js'

// POST /api/partner/me/authenticator (+ /confirm): a signed-in partner adds an authenticator app.
// The shared harness (sqlite schema, host, callers) is src/test/helpers/partner-routes.ts; the
// sign-in throttles (auth/login-limits.ts) and the password hash are the REAL ones over a Map
// backed Redis fake.

vi.mock('../../db/index.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).dbMock(await orig())
)
vi.mock('../../services/partner/wall.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).wallMock()
)
vi.mock('../../services/partner/shares.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).sharesMock()
)
vi.mock('../../services/partner/audit.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).auditMock(await orig())
)
// authenticate: the user is `x-user`, the session id `x-sid`; `x-setup` is a setup-only session.
vi.mock('../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(
    async (req: { headers: Record<string, string>; user?: unknown; session?: unknown }) => {
      const id = req.headers['x-user']
      if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
      if (req.headers['x-setup'])
        throw Object.assign(new Error('Finish setting up'), {
          statusCode: 403,
          code: 'PARTNER_SETUP_INCOMPLETE'
        })
      req.user = { id }
      req.session = { sessionId: req.headers['x-sid'] ?? 'sid-1' }
    }
  )
}))
const mocks = vi.hoisted(() => ({
  mails: [] as Array<Record<string, unknown>>,
  mailFails: false,
  forgotten: [] as string[],
  revoked: [] as Array<[string, string, Record<string, unknown>]>,
  revokeFails: false,
  activity: [] as Array<Record<string, unknown>>
}))
vi.mock('../../services/mail.js', () => ({
  sendMail: vi.fn(async (o: Record<string, unknown>) => {
    if (mocks.mailFails) throw new Error('smtp down')
    mocks.mails.push(o)
    return true
  })
}))
vi.mock('../../services/partner/membership.js', () => ({
  forgetPartnerMembership: vi.fn((id: string) => void mocks.forgotten.push(id))
}))
vi.mock('../../auth/session.js', () => ({
  revokeUserSessions: vi.fn(async (_r: unknown, id: string, o: Record<string, unknown>) => {
    if (mocks.revokeFails) throw new Error('scan did not finish')
    mocks.revoked.push(['redis', id, o])
    return 2
  })
}))
vi.mock('../../services/activity.js', () => ({
  logActivity: vi.fn(async (e: Record<string, unknown>) => void mocks.activity.push(e))
}))

const { hashPassword } = await import('../../auth/password-hash.js')
const { loginFailureKeys } = await import('../../auth/login-limits.js')
const { currentTenantKey } = await import('../../services/tenant-rooms.js')
const { partnerAudit } = await import('../../services/partner/audit.js')
const { authenticatorRoutes } = await import('./authenticator.js')

const PASSWORD = 'correct-horse-battery'
const strings = new Map<string, string>()
let mgetThrows = false

beforeAll(async () => {
  Object.assign(redisFake, {
    get: async (k: string) => strings.get(k) ?? null,
    set: async (k: string, v: string) => {
      strings.set(k, v)
      return 'OK'
    },
    del: async (...ks: string[]) => {
      let n = 0
      for (const k of ks) {
        if (strings.delete(k)) n++
        if (redisFake.counters.delete(k)) n++
      }
      return n
    },
    mget: async (...ks: string[]) => {
      if (mgetThrows) throw new Error('READONLY')
      return ks.map((k) =>
        redisFake.counters.has(k) ? String(redisFake.counters.get(k)) : (strings.get(k) ?? null)
      )
    }
  })
  await boot(authenticatorRoutes)
  const k = ctx.k
  await k.schema.alterTable('nivaro_users', (t) => {
    t.string('password_hash')
    t.string('totp_secret')
    t.boolean('totp_enabled')
    t.datetime('updated_at')
  })
  await k.schema.alterTable('nivaro_partner_members', (t) => {
    t.boolean('email_factor')
    t.datetime('updated_at')
  })
  await k('nivaro_users')
    .whereIn('id', [A1, A2])
    .update({ password_hash: await hashPassword(PASSWORD) })
})
afterAll(shutdown)

beforeEach(async () => {
  strings.clear()
  redisFake.counters.clear()
  redisFake.throws = false
  mgetThrows = false
  mocks.mails.length = 0
  mocks.mailFails = false
  mocks.forgotten.length = 0
  mocks.revoked.length = 0
  mocks.revokeFails = false
  mocks.activity.length = 0
  vi.mocked(partnerAudit).mockClear()
  await ctx
    .k('nivaro_users')
    .whereIn('id', [A1, A2])
    .update({ totp_secret: null, totp_enabled: false })
  await ctx.k('nivaro_partner_members').update({ email_factor: true })
})

const proofHeaders = async (user: string | null, extra: Record<string, string> = {}) => {
  const { PARTNER_PROOF_HEADER } = await import('../../services/partner-hosts.js')
  return {
    host: HOST,
    [PARTNER_PROOF_HEADER]: PROOF,
    ...(user ? { 'x-user': user } : {}),
    ...extra
  }
}
const start = async (user: string | null, payload: unknown, extra: Record<string, string> = {}) =>
  ctx.app.inject({
    method: 'POST',
    url: '/api/partner/me/authenticator',
    headers: await proofHeaders(user, extra),
    payload: payload as never
  })
const confirm = async (user: string | null, payload: unknown, extra: Record<string, string> = {}) =>
  ctx.app.inject({
    method: 'POST',
    url: '/api/partner/me/authenticator/confirm',
    headers: await proofHeaders(user, extra),
    payload: payload as never
  })
const endOthers = async (user: string | null, extra: Record<string, string> = {}) =>
  ctx.app.inject({
    method: 'POST',
    url: '/api/partner/me/sessions/end-others',
    headers: await proofHeaders(user, extra),
    payload: {}
  })
const row = (id: string) =>
  ctx.k('nivaro_users').where({ id }).first() as Promise<Record<string, unknown>>
const member = (id: string) =>
  ctx.k('nivaro_partner_members').where({ user_id: id }).first() as Promise<Record<string, unknown>>
const code = async (secret: string) => generate({ secret })
const pendingKey = (sid: string) => `nvr:partner-totp-pending:${currentTenantKey()}:${sid}`
const errCode = (res: { json: () => { error?: { code?: string } } }) => res.json().error?.code

describe('gates', () => {
  it('off a partner host both routes answer 404, whatever the body', async () => {
    for (const url of ['/api/partner/me/authenticator', '/api/partner/me/authenticator/confirm']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { host: 'intranet.test', 'x-user': A1 },
        payload: { password: PASSWORD, token: '123456' }
      })
      expect(res.statusCode).toBe(404)
    }
  })

  it('a setup-only session is refused before anything runs; no session is 401', async () => {
    const setup = await start(A1, { password: PASSWORD }, { 'x-setup': '1' })
    expect(setup.statusCode).toBe(403)
    expect(strings.size).toBe(0)
    expect((await start(null, { password: PASSWORD })).statusCode).toBe(401)
  })

  it('answers no-store; a bad body is INVALID', async () => {
    const ok = await start(A1, { password: PASSWORD })
    expect(ok.headers['cache-control']).toBe('no-store')
    for (const payload of [
      {},
      { password: 5 },
      { password: '' },
      [],
      { password: 'x'.repeat(2000) }
    ])
      expect(errCode(await start(A1, payload))).toBe('INVALID')
    expect(errCode(await confirm(A1, { token: '' }))).toBe('INVALID')
    expect((await confirm(A1, { token: '1' })).headers['cache-control']).toBe('no-store')
  })
})

describe('start', () => {
  it('answers qr, uri and secret; the secret is only in Redis, bound to session + person', async () => {
    const res = await start(A1, { password: PASSWORD })
    expect(res.statusCode).toBe(200)
    const { qr, uri, secret } = res.json().data
    expect(qr).toMatch(/^data:image\/png;base64,/)
    expect(uri).toContain('otpauth://totp/')
    expect(uri).toContain(secret)
    // Never in the database before a proven code.
    expect((await row(A1)).totp_secret).toBeNull()
    expect(Number((await row(A1)).totp_enabled)).toBe(0)
    const stored = JSON.parse(strings.get(pendingKey('sid-1')) as string)
    expect(stored).toEqual({ u: A1.toUpperCase(), secret })
  })

  it('a wrong password is 403 REAUTH_FAILED and counted like a sign-in failure', async () => {
    const res = await start(A1, { password: 'nope' })
    expect(res.statusCode).toBe(403)
    expect(errCode(res)).toBe('REAUTH_FAILED')
    expect(strings.size).toBe(0)
    // The sign-in counters of THIS host: per address and per `<host>|<email>`.
    const keys = loginFailureKeys('password', '127.0.0.1', `${HOST}|a1@a.test`)
    expect(redisFake.counters.get(keys.ip as string)).toBe(1)
    expect(redisFake.counters.get(keys.account as string)).toBe(1)
  })

  it('locks out after the sign-in limit, even for the right password', async () => {
    const { LOGIN_LIMITS } = await import('../../auth/login-limits.js')
    for (let i = 0; i < LOGIN_LIMITS.password.perAccount; i++)
      expect(errCode(await start(A1, { password: 'nope' }))).toBe('REAUTH_FAILED')
    const blocked = await start(A1, { password: PASSWORD })
    expect(blocked.statusCode).toBe(429)
    expect(errCode(blocked)).toBe('RATE_LIMITED')
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)
    expect(strings.size).toBe(0)
  })

  it('fails closed when the sign-in limits cannot be read', async () => {
    mgetThrows = true
    const res = await start(A1, { password: PASSWORD })
    expect(res.statusCode).toBe(503)
    expect(errCode(res)).toBe('BUSY')
    expect(res.body).not.toContain('READONLY')
    expect(strings.size).toBe(0)
  })

  it('5 starts per 15 minutes per person; the 6th is RATE_LIMITED', async () => {
    for (let i = 0; i < 5; i++)
      expect((await start(A1, { password: PASSWORD })).statusCode).toBe(200)
    const sixth = await start(A1, { password: PASSWORD })
    expect(sixth.statusCode).toBe(429)
    expect(errCode(sixth)).toBe('RATE_LIMITED')
    // Another person has their own count.
    expect((await start(A2, { password: PASSWORD })).statusCode).toBe(200)
    expect(
      redisFake.counters.has(`nvr:partner-totp-start:${currentTenantKey()}:${A1.toUpperCase()}`)
    ).toBe(true)
  })

  it('an authenticator already on is 409 AUTHENTICATOR_ALREADY_ON, before the password is judged', async () => {
    await ctx.k('nivaro_users').where({ id: A1 }).update({ totp_enabled: true, totp_secret: 'S' })
    const res = await start(A1, { password: 'nope' })
    expect(res.statusCode).toBe(409)
    expect(errCode(res)).toBe('AUTHENTICATOR_ALREADY_ON')
    expect(redisFake.counters.size).toBe(1) // only the partner API limiter, no failure counted
  })
})

describe('confirm', () => {
  it('without a start is 409 AUTHENTICATOR_NOT_STARTED', async () => {
    const res = await confirm(A1, { token: '123456' })
    expect(res.statusCode).toBe(409)
    expect(errCode(res)).toBe('AUTHENTICATOR_NOT_STARTED')
  })

  it('another session, or another person on the same session id, never sees the pending secret', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    expect(errCode(await confirm(A1, { token: await code(secret) }, { 'x-sid': 'sid-2' }))).toBe(
      'AUTHENTICATOR_NOT_STARTED'
    )
    expect(errCode(await confirm(A2, { token: await code(secret) }))).toBe(
      'AUTHENTICATOR_NOT_STARTED'
    )
    expect((await row(A1)).totp_enabled).toBeFalsy()
  })

  it('a wrong code is 400 CODE_INVALID; the fifth wrong one drops the secret', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    for (let i = 1; i <= 5; i++) {
      const res = await confirm(A1, { token: '000000' })
      expect(res.statusCode).toBe(400)
      expect(errCode(res)).toBe('CODE_INVALID')
      expect(strings.has(pendingKey('sid-1'))).toBe(i < 5)
    }
    // Even the right code no longer works: start again.
    const late = await confirm(A1, { token: await code(secret) })
    expect(errCode(late)).toBe('AUTHENTICATOR_NOT_STARTED')
    expect((await row(A1)).totp_enabled).toBeFalsy()
    expect(mocks.mails).toHaveLength(0)
  })

  it('a right code after fewer wrong ones succeeds', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    for (let i = 0; i < 4; i++) await confirm(A1, { token: '000000' })
    expect((await confirm(A1, { token: await code(secret) })).statusCode).toBe(200)
  })

  it('success: totp on, emailed code off, other sessions ended, audit, mail, secret gone', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    const res = await confirm(A1, {
      token: ` ${(await code(secret)).slice(0, 3)} ${(await code(secret)).slice(3)} `
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ data: { second_factor: 'totp' } })
    expect(res.headers['cache-control']).toBe('no-store')

    const u = await row(A1)
    expect(u.totp_secret).toBe(secret)
    expect(Number(u.totp_enabled)).toBe(1)
    expect(Number((await member(A1)).email_factor)).toBe(0)
    // Another member keeps theirs.
    expect(Number((await member(A2)).email_factor)).toBe(1)

    expect(strings.has(pendingKey('sid-1'))).toBe(false)
    expect(mocks.forgotten).toEqual([A1])
    // Other sessions end; the one that asked stays.
    expect(mocks.revoked).toEqual([['redis', A1, { except: 'sid-1' }]])
    expect(mocks.activity[0]).toMatchObject({ action: 'totp_enabled', user: A1 })
    expect(partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ userId: A1 }),
      'factor_change',
      undefined,
      { method: 'totp' }
    )
    expect(mocks.mails).toHaveLength(1)
    const mail = mocks.mails[0]
    expect(mail).toMatchObject({
      to: 'a1@a.test',
      template: 'partner-authenticator-added',
      category: 'partner'
    })
    expect(JSON.stringify(mail)).not.toContain(secret)

    // Starting again: it is on now.
    expect(errCode(await start(A1, { password: PASSWORD }))).toBe('AUTHENTICATOR_ALREADY_ON')
  })

  it('two confirms racing: the conditional update lets one win, the other is 409', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    // Someone else turned it on between start and confirm.
    await ctx
      .k('nivaro_users')
      .where({ id: A1 })
      .update({ totp_enabled: true, totp_secret: 'OTHER' })
    const res = await confirm(A1, { token: await code(secret) })
    expect(res.statusCode).toBe(409)
    expect(errCode(res)).toBe('AUTHENTICATOR_ALREADY_ON')
    expect((await row(A1)).totp_secret).toBe('OTHER')
    expect(Number((await member(A1)).email_factor)).toBe(1)
    expect(mocks.mails).toHaveLength(0)
    expect(strings.has(pendingKey('sid-1'))).toBe(false)
  })

  it('a mail that cannot be sent does not undo the change', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    mocks.mailFails = true
    expect((await confirm(A1, { token: await code(secret) })).statusCode).toBe(200)
    expect(Number((await row(A1)).totp_enabled)).toBe(1)
  })

  it('other sessions that cannot all be ended: BUSY, but the change stands and is audited', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    mocks.revokeFails = true
    const res = await confirm(A1, { token: await code(secret) })
    expect(res.statusCode).toBe(409)
    expect(errCode(res)).toBe('SESSIONS_NOT_ENDED')
    expect(Number((await row(A1)).totp_enabled)).toBe(1)
    expect(partnerAudit).toHaveBeenCalled()
    // The retry path: end-others works once the sessions can be found.
    mocks.revokeFails = false
    const again = await endOthers(A1)
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual({ data: { ended: true } })
    expect(mocks.revoked.at(-1)?.[2]).toEqual({ except: 'sid-1' })
  })

  it('end-others: no-store, full session only, BUSY on failure, 5 per window, audited', async () => {
    expect((await endOthers(null)).statusCode).toBe(401)
    const ok = await endOthers(A1, { 'x-sid': 'sid-9' })
    expect(ok.headers['cache-control']).toBe('no-store')
    expect(mocks.revoked.at(-1)?.[2]).toEqual({ except: 'sid-9' })
    expect(partnerAudit).toHaveBeenCalledTimes(1)
    mocks.revokeFails = true
    const busy = await endOthers(A1)
    expect(busy.statusCode).toBe(503)
    expect(errCode(busy)).toBe('BUSY')
    mocks.revokeFails = false
    await endOthers(A1)
    await endOthers(A1)
    await endOthers(A1)
    const limited = await endOthers(A1)
    expect(limited.statusCode).toBe(429)
    expect(errCode(limited)).toBe('RATE_LIMITED')
    expect((await endOthers(A2)).statusCode).toBe(200)
    expect((await endOthers(A1, { 'x-setup': '1' })).statusCode).toBe(403)
  })

  it('Redis down is BUSY, never a verdict', async () => {
    const { secret } = (await start(A1, { password: PASSWORD })).json().data
    redisFake.throws = true
    const res = await confirm(A1, { token: await code(secret) })
    expect(res.statusCode).toBe(503)
    expect((await row(A1)).totp_enabled).toBeFalsy()
  })
})
