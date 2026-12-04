import { randomBytes, scryptSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import fastifyCookie from '@fastify/cookie'
import fastifySession from '@fastify/session'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Partner hosts: the emailed sign-in code and the password reset (routes/partner-auth.ts).
 * Real authenticate, real @fastify/session over the real store (in-memory Redis), real
 * partner-host gate; the database is a small in-memory fake and mail is a spy.
 */

const h = vi.hoisted(() => ({
  users: [] as Array<Record<string, unknown>>,
  states: {} as Record<string, 'active' | 'pending' | 'disabled' | 'throw'>,
  emailFactor: new Set<string>(),
  setupUntil: {} as Record<string, number>,
  revoked: [] as Array<{ userId: string; except?: string | null }>,
  mails: [] as Array<Record<string, any>>
}))

vi.mock('../db/index.js', () => {
  function chain(table: string) {
    const conds: Array<Record<string, unknown>> = []
    const rows = () => {
      if (table === 'nivaro_users')
        return h.users.filter((u) =>
          conds.every((c) =>
            Object.entries(c).every(([k, v]) =>
              k === 'email'
                ? String(u.email).toLowerCase() === String(v).toLowerCase()
                : String(u[k] ?? '').toUpperCase() === String(v ?? '').toUpperCase()
            )
          )
        )
      if (table === 'nivaro_roles') {
        const id = String(conds[0]?.id ?? '')
        return [{ id, name: id, admin_access: id === 'R-ADMIN', app_access: true }]
      }
      if (table === 'nivaro_workspaces') return [{ id: '00000000-0000-0000-0000-000000000001' }]
      return []
    }
    const c: Record<string, unknown> = {}
    c.where = (a: unknown, b?: unknown) => {
      if (typeof a === 'string') conds.push({ [a]: b })
      else if (a && typeof a === 'object') conds.push(a as Record<string, unknown>)
      return c
    }
    for (const m of [
      'whereNull',
      'whereNotNull',
      'orderBy',
      'select',
      'join',
      'leftJoin',
      'limit',
      'whereIn',
      'modify'
    ])
      c[m] = () => c
    c.whereRaw = () => c
    c.first = async () => rows()[0] ?? null
    c.update = async (patch: Record<string, unknown>) => {
      const hit = rows()
      for (const u of hit) Object.assign(u, patch)
      return hit.length
    }
    c.insert = async () => [1]
    c.catch = () => c
    return c
  }
  const db = vi.fn((t: string) => chain(String(t).split(' ')[0]))
  ;(db as unknown as Record<string, unknown>).raw = vi.fn(async () => [])
  return { db, _staticDb: db, _backgroundDb: null, resolveDb: () => db }
})
vi.mock('../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
vi.mock('../services/security.js', () => ({ recordLogin: vi.fn(async () => undefined) }))
vi.mock('../services/sign-in-troubleshooter.js', () => ({
  noteSignInFailure: vi.fn(async () => undefined),
  noteSignInApp: vi.fn(async () => undefined),
  matchAttemptedIdentity: vi.fn(async () => null)
}))
vi.mock('../auth/role-sign-in.js', async (orig) => ({
  ...(await orig<typeof import('../auth/role-sign-in.js')>()),
  signInAllowedByRole: vi.fn(async () => true)
}))
vi.mock('otplib', () => ({
  verify: vi.fn(async ({ token }: { token: string }) => ({ valid: token === '123456' })),
  generateSecret: () => 'SECRET',
  generateURI: () => 'otpauth://x'
}))
vi.mock('../auth/session.js', async (orig) => ({
  ...(await orig<typeof import('../auth/session.js')>()),
  revokeUserSessions: vi.fn(async (_r: unknown, userId: string, opts?: { except?: string }) => {
    h.revoked.push({ userId, except: opts?.except ?? null })
    return 1
  })
}))
// Mail: the spy stands where the core send (and its test mode) would.
vi.mock('../services/mail.js', async (orig) => ({
  ...(await orig<typeof import('../services/mail.js')>()),
  sendMail: vi.fn(async (opts: Record<string, any>) => {
    h.mails.push(opts)
    return { status: 'sent', log_id: 1 }
  })
}))

import { verifyPassword } from '../auth/password-hash.js'
import { buildRedisStore } from '../auth/session.js'
import { authenticate } from '../middleware/authenticate.js'
import {
  registerPartnerAccountCheck,
  registerPartnerSecondFactor,
  resetPartnerAccountsForTest
} from '../services/partner-accounts.js'
import {
  allowPartnerRoutes,
  partnerHostGate,
  resetPartnerHostsForTest
} from '../services/partner-hosts.js'
import { authRoutes } from './auth.js'
import { partnerAuthRoutes } from './partner-auth.js'
import { twoFactorRoutes } from './two-factor.js'

const PROOF = 'proof-0123456789abcdefghijklmnopqrstuvwxyz'
const PORTAL = { host: 'portal.test', 'x-nivaro-partner-proof': PROOF }
const OTHER = { host: 'other.test', 'x-nivaro-partner-proof': PROOF }
const STRICT = { host: 'unknown.test', 'x-nivaro-partner-proof': PROOF }
const INTERNAL = { host: 'intranet.test' }

function hashed(password: string): string {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`
}

function memRedis() {
  const kv = new Map<string, string>()
  const ttls = new Map<string, number>()
  const r = {
    kv,
    ttls,
    mget: async (...ks: string[]) => ks.map((k) => kv.get(k) ?? null),
    get: async (k: string) => kv.get(k) ?? null,
    getdel: async (k: string) => {
      const v = kv.get(k) ?? null
      kv.delete(k)
      return v
    },
    incr: async (k: string) => {
      const n = Number(kv.get(k) ?? 0) + 1
      kv.set(k, String(n))
      return n
    },
    ttl: async (k: string) => ttls.get(k) ?? -1,
    expire: async (k: string, s: number) => {
      ttls.set(k, s)
      return 1
    },
    del: async (...ks: string[]) => ks.filter((k) => kv.delete(k)).length,
    set: async (k: string, v: string, ...opts: unknown[]) => {
      if (opts.includes('NX') && kv.has(k)) return null
      kv.set(k, v)
      const ex = opts.indexOf('EX')
      if (ex >= 0) ttls.set(k, Number(opts[ex + 1]))
      return 'OK'
    },
    setex: async (k: string, s: number, v: string) => {
      kv.set(k, v)
      ttls.set(k, s)
      return 'OK'
    },
    eval: async (
      _script: string,
      _n: number,
      key: string,
      revokedKey: string,
      _ttl: number,
      v: string
    ) => {
      if (kv.has(revokedKey)) return 0
      kv.set(key, v)
      return 1
    },
    multi: () => {
      const ops: Array<() => Promise<unknown>> = []
      const m = {
        del: (k: string) => {
          ops.push(() => r.del(k))
          return m
        },
        setex: (k: string, s: number, v: string) => {
          ops.push(() => r.setex(k, s, v))
          return m
        },
        exec: async () => Promise.all(ops.map((o) => o()))
      }
      return m
    }
  }
  return r
}

function user(id: string, email: string, extra: Record<string, unknown> = {}) {
  h.users.push({
    id,
    email,
    first_name: 'Pat',
    status: 'active',
    role: 'R-PARTNER',
    password_hash: hashed('correct-horse-battery'),
    totp_enabled: false,
    totp_secret: null,
    static_token: null,
    current_workspace: null,
    created_at: new Date(),
    ...extra
  })
}

let app: FastifyInstance
const appRedis = memRedis()

async function build() {
  const a = Fastify({ logger: false })
  a.decorate('redis', appRedis as never)
  a.addHook('onRequest', partnerHostGate)
  await a.register(fastifyCookie)
  await a.register(fastifySession, {
    secret: 'partner-test-session-secret-0123456789abcdef',
    cookieName: 'nivaro_session',
    cookie: { secure: false, httpOnly: true, sameSite: 'lax' },
    store: buildRedisStore(appRedis as never) as never,
    saveUninitialized: false
  })
  await a.register(
    async (f) => {
      await f.register(authRoutes, { prefix: '/auth' })
      await f.register(partnerAuthRoutes, { prefix: '/auth' })
      await f.register(twoFactorRoutes, { prefix: '/two-factor' })
      f.get('/portal/ws', { preHandler: authenticate }, (async (req: any) => ({
        user: req.user?.id ?? null,
        setup: !!req.partnerSetupOnly
      })) as never)
    },
    { prefix: '/api' }
  )
  await a.ready()
  return a
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
  const c = list.find((x) => String(x).startsWith('nivaro_session='))
  if (!c) throw new Error('no session cookie')
  return String(c).split(';')[0]
}

const post = (
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown> = {},
  cookie?: string
) =>
  app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    payload
  })
const get = (url: string, headers: Record<string, string>, cookie?: string) =>
  app.inject({ method: 'GET', url, headers: { ...headers, ...(cookie ? { cookie } : {}) } })

const login = (
  headers: Record<string, string>,
  email: string,
  password = 'correct-horse-battery'
) => post('/api/auth/login/password', headers, { email, password })

const send = (cookie?: string, headers: Record<string, string> = PORTAL) =>
  post('/api/auth/email-code/send', headers, {}, cookie)
const verify = (code: string, cookie?: string, headers: Record<string, string> = PORTAL) =>
  post('/api/auth/email-code/verify', headers, { code }, cookie)

const lastCode = () => String(h.mails.at(-1)?.data?.code ?? '')
const wrong = (code: string) => (code === '000000' ? '000001' : '000000')

beforeAll(async () => {
  resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([
      { host: 'portal.test', workspace: null, routes: ['/api/portal/'] },
      { host: 'other.test', workspace: null, routes: ['/api/portal/'] }
    ]),
    PARTNER_HOST_PROOF: PROOF
  })
  allowPartnerRoutes(['/api/portal/'])
  app = await build()
})
afterAll(async () => {
  resetPartnerHostsForTest()
  resetPartnerAccountsForTest()
  await app.close()
})

beforeEach(() => {
  appRedis.kv.clear()
  appRedis.ttls.clear()
  h.users = []
  h.emailFactor = new Set()
  h.setupUntil = {}
  h.revoked = []
  h.mails = []
  resetPartnerAccountsForTest()
  registerPartnerAccountCheck(async (id) => {
    const s = h.states[id.toUpperCase()]
    if (s === 'throw') throw new Error('check failed')
    const until = h.setupUntil[id.toUpperCase()]
    return s && until !== undefined ? { state: s, setupUntil: until } : (s ?? null)
  })
  registerPartnerSecondFactor(async (id) => (h.emailFactor.has(id.toUpperCase()) ? 'email' : null))
  user('U-STAFF', 'staff@intranet.test', { role: 'R-ADMIN' })
  user('U-PT', 'pt@supplier.test', { totp_enabled: true, totp_secret: 'S' })
  user('U-PE', 'pe@supplier.test')
  user('U-PEP', 'pep@supplier.test')
  user('U-PN', 'pn@supplier.test')
  user('U-PP', 'pp@supplier.test')
  user('U-PD', 'pd@supplier.test')
  h.states = {
    'U-PT': 'active',
    'U-PE': 'active',
    'U-PEP': 'pending',
    'U-PN': 'active',
    'U-PP': 'pending',
    'U-PD': 'disabled'
  }
  h.emailFactor.add('U-PE')
  h.emailFactor.add('U-PEP')
  h.setupUntil['U-PN'] = Date.now() + 3600_000
})

describe('emailed sign-in code', () => {
  it('a pending email sign-in: mails a 6-digit code, stores only its hash, the right code signs in on its host', async () => {
    const first = await login(PORTAL, 'pe@supplier.test')
    expect(first.json()).toEqual({ ok: true, email_code_required: true })
    const cookie = cookieOf(first)

    const sent = await send(cookie)
    expect(sent.statusCode).toBe(200)
    expect(h.mails).toHaveLength(1)
    const mail = h.mails[0]
    expect(mail.to).toBe('pe@supplier.test')
    expect(mail.template).toBe('partner-sign-in-code')
    const code = lastCode()
    expect(code).toMatch(/^\d{6}$/)
    // The code never reaches the mail log in clear, and Redis holds only a hash.
    expect(mail.logRedact).toEqual([code])
    const codeKeys = [...appRedis.kv.keys()].filter((k) => k.startsWith('nvr:partner-code:'))
    expect(codeKeys).toHaveLength(1)
    expect(appRedis.ttls.get(codeKeys[0])).toBe(600)
    for (const v of appRedis.kv.values()) expect(v).not.toContain(code)

    // Not signed in yet.
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)
    const done = await verify(code, cookie)
    expect(done.statusCode).toBe(200)
    expect(done.json()).toEqual({ ok: true, returnTo: '/' })
    const signedIn = cookieOf(done)
    expect((await get('/api/portal/ws', PORTAL, signedIn)).json()).toMatchObject({
      user: 'U-PE',
      setup: false
    })
    // Only on its own host.
    expect((await get('/api/auth/me', INTERNAL, signedIn)).statusCode).toBe(401)
    expect((await get('/api/portal/ws', OTHER, signedIn)).statusCode).toBe(401)
    // A code works once.
    expect((await verify(code, signedIn)).statusCode).toBe(400)
  })

  it('a pending account that proves its emailed code lands in a setup-only session', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pep@supplier.test'))
    await send(cookie)
    const done = await verify(lastCode(), cookie)
    expect(done.statusCode).toBe(200)
    expect((await get('/api/auth/me', PORTAL, cookieOf(done))).json().data.partner_setup).toBe(true)
  })

  it('at most 3 sends per 15 minutes per account, whatever the session', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    for (let i = 0; i < 3; i++) expect((await send(cookie)).statusCode).toBe(200)
    const over = await send(cookie)
    expect(over.statusCode).toBe(429)
    expect(over.headers['retry-after']).toBeDefined()
    expect(over.json()).toMatchObject({ code: 'CODE_SEND_LIMIT' })
    // A new sign-in (new session id) does not reset it.
    const again = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    expect((await send(again)).statusCode).toBe(429)
    expect(h.mails).toHaveLength(3)
  })

  it('5 wrong codes end the pending sign-in; the right code then does nothing', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    await send(cookie)
    const code = lastCode()
    for (let i = 0; i < 4; i++) {
      const res = await verify(wrong(code), cookie)
      expect(res.statusCode).toBe(401)
      expect(res.json()).toMatchObject({ code: 'CODE_WRONG' })
    }
    const fifth = await verify(wrong(code), cookie)
    expect(fifth.statusCode).toBe(401)
    expect(fifth.json()).toMatchObject({ code: 'CODE_RESTART' })
    const after = await verify(code, cookie)
    expect(after.statusCode).toBe(400)
    expect((await send(cookie)).statusCode).toBe(400)
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)
  })

  it('an expired code (gone from Redis) is refused', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    await send(cookie)
    const code = lastCode()
    for (const k of [...appRedis.kv.keys()])
      if (k.startsWith('nvr:partner-code:')) appRedis.kv.delete(k)
    const res = await verify(code, cookie)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'NO_CODE' })
  })

  it('a disabled account at the code step: refused, nothing signed in', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    await send(cookie)
    h.states['U-PE'] = 'disabled'
    const res = await verify(lastCode(), cookie)
    expect(res.statusCode).toBe(400)
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)
  })

  it('a pending email sign-in is completed only on the host it started on', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pe@supplier.test'))
    await send(cookie)
    expect((await verify(lastCode(), cookie, OTHER)).statusCode).toBe(400)
  })

  it('no code for a TOTP-pending sign-in, an anonymous caller or a full session', async () => {
    const totp = cookieOf(await login(PORTAL, 'pt@supplier.test'))
    expect((await send(totp)).statusCode).toBe(400)
    expect((await send()).statusCode).toBe(400)
    const done = await post('/api/auth/totp', PORTAL, { token: '123456' }, totp)
    expect((await send(cookieOf(done))).statusCode).toBe(400)
    expect(h.mails).toHaveLength(0)
  })

  it('a setup-only session enrols email: the proven code upgrades it once the factor is recorded', async () => {
    const res = await login(PORTAL, 'pn@supplier.test')
    expect(res.json()).toEqual({ ok: true, setup_required: true })
    const cookie = cookieOf(res)
    expect((await send(cookie)).statusCode).toBe(200)
    expect(h.mails.at(-1)?.to).toBe('pn@supplier.test')
    expect((await verify(wrong(lastCode()), cookie)).statusCode).toBe(401)
    const ok = await verify(lastCode(), cookie)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true })
    // The extension records 'email' as the factor; this session proved it → upgraded.
    h.emailFactor.add('U-PN')
    const next = await get('/api/portal/ws', PORTAL, cookie)
    expect(next.statusCode).toBe(200)
    expect(next.json()).toMatchObject({ user: 'U-PN', setup: false })
  })

  it('a setup-only session with 5 wrong codes keeps its session but loses the code', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pn@supplier.test'))
    await send(cookie)
    const code = lastCode()
    for (let i = 0; i < 5; i++) await verify(wrong(code), cookie)
    expect((await verify(code, cookie)).json()).toMatchObject({ code: 'NO_CODE' })
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(200)
  })
})

describe('password reset', () => {
  const request = (email: string, headers: Record<string, string> = PORTAL) =>
    post('/api/auth/password-reset/request', headers, { email })
  const complete = (token: string, password: string, headers: Record<string, string> = PORTAL) =>
    post('/api/auth/password-reset/complete', headers, { token, password })
  const settle = () => new Promise((r) => setTimeout(r, 30))
  const tokenOf = (mail: Record<string, any>) => {
    const url = String(mail.data.reset_url)
    return decodeURIComponent(url.split('#token=')[1] ?? '')
  }

  it('the same 202 for every email; mail only for active and pending partner accounts', async () => {
    const answers = new Set<string>()
    for (const email of [
      'nobody@nowhere.test',
      'staff@intranet.test',
      'pd@supplier.test',
      'pe@supplier.test',
      'pp@supplier.test'
    ]) {
      const res = await request(email)
      expect(res.statusCode, email).toBe(202)
      answers.add(res.body)
    }
    expect(answers.size).toBe(1)
    await vi.waitFor(() => expect(h.mails).toHaveLength(2))
    await settle()
    expect(h.mails.map((m) => m.to).sort()).toEqual(['pe@supplier.test', 'pp@supplier.test'])
    for (const m of h.mails) {
      expect(m.template).toBe('partner-password-reset')
      // The token rides the fragment, never the query string.
      expect(String(m.data.reset_url)).toMatch(/^https:\/\/portal\.test\/reset#token=[\w-]{40,}$/)
      expect(m.logRedact).toEqual([tokenOf(m)])
    }
    // Redis holds the token's hash only.
    for (const m of h.mails)
      for (const [k, v] of appRedis.kv) {
        expect(k).not.toContain(tokenOf(m))
        expect(v).not.toContain(tokenOf(m))
      }
  })

  it('an unknown email: 202 and no mail', async () => {
    expect((await request('nobody@nowhere.test')).statusCode).toBe(202)
    await settle()
    expect(h.mails).toHaveLength(0)
  })

  it('complete: sets the password, ends the other sessions, the token works once', async () => {
    const before = cookieOf(await login(PORTAL, 'pt@supplier.test'))
    await request('pe@supplier.test')
    await vi.waitFor(() => expect(h.mails).toHaveLength(1))
    const token = tokenOf(h.mails[0])

    const done = await complete(token, 'a-brand-new-passphrase')
    expect(done.statusCode).toBe(204)
    const row = h.users.find((u) => u.id === 'U-PE')!
    expect(await verifyPassword('a-brand-new-passphrase', String(row.password_hash))).toBe(true)
    expect(h.revoked).toContainEqual({ userId: 'U-PE', except: null })
    expect(before).toBeTruthy()

    const again = await complete(token, 'another-new-passphrase')
    expect(again.statusCode).toBe(400)
    expect(again.json()).toMatchObject({ code: 'RESET_LINK_INVALID' })
  })

  it('a short password is refused without spending the token', async () => {
    await request('pe@supplier.test')
    await vi.waitFor(() => expect(h.mails).toHaveLength(1))
    const token = tokenOf(h.mails[0])
    const short = await complete(token, 'short')
    expect(short.statusCode).toBe(400)
    expect(short.json()).toMatchObject({ code: 'PASSWORD_TOO_SHORT' })
    expect((await complete(token, 'long-enough-passphrase')).statusCode).toBe(204)
  })

  it('a token is used only on the host it was sent for, and a new request replaces the old link', async () => {
    await request('pe@supplier.test')
    await vi.waitFor(() => expect(h.mails).toHaveLength(1))
    const first = tokenOf(h.mails[0])
    expect((await complete(first, 'long-enough-passphrase', OTHER)).statusCode).toBe(400)
    await request('pe@supplier.test')
    await vi.waitFor(() => expect(h.mails).toHaveLength(2))
    const second = tokenOf(h.mails[1])
    expect((await complete(first, 'long-enough-passphrase')).statusCode).toBe(400)
    expect((await complete(second, 'long-enough-passphrase')).statusCode).toBe(204)
  })

  it('an account disabled after the link was sent cannot use it', async () => {
    await request('pe@supplier.test')
    await vi.waitFor(() => expect(h.mails).toHaveLength(1))
    h.states['U-PE'] = 'disabled'
    expect((await complete(tokenOf(h.mails[0]), 'long-enough-passphrase')).statusCode).toBe(400)
  })
})

describe('only on a partner host', () => {
  it('all four routes answer 404 on the internal host and on a strict partner host', async () => {
    for (const headers of [INTERNAL, STRICT]) {
      for (const url of [
        '/api/auth/email-code/send',
        '/api/auth/email-code/verify',
        '/api/auth/password-reset/request',
        '/api/auth/password-reset/complete'
      ]) {
        const res = await post(url, headers, { email: 'pe@supplier.test', code: '123456' })
        expect(res.statusCode, `${headers.host} ${url}`).toBe(404)
      }
    }
    expect(h.mails).toHaveLength(0)
  })
})

describe('mounting', () => {
  it('routes/index.ts mounts these routes only when partner hosts are configured', () => {
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
    expect(src).toMatch(
      /if \(loadPartnerHosts\(\)\.length > 0\) await app\.register\(partnerAuthRoutes, \{ prefix: '\/auth' \}\)/
    )
  })
})
