import { randomBytes, scryptSync } from 'node:crypto'
import fastifyCookie from '@fastify/cookie'
import fastifySession from '@fastify/session'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Partner sessions and partner accounts (core): a partner account signs in only on a partner
 * host, a session made there is used only there, and a partner host takes no token of any kind.
 * Real authenticate, real @fastify/session (memory store), real partner-host gate; the database
 * is a small in-memory fake.
 */

const h = vi.hoisted(() => ({
  users: [] as Array<Record<string, unknown>>,
  states: {} as Record<string, 'active' | 'pending' | 'disabled' | 'throw'>,
  emailFactor: new Set<string>(),
  setupUntil: {} as Record<string, number>,
  asked: [] as string[],
  revoked: [] as Array<{ userId: string; except?: string | null }>,
  /** Roles whose app access is off (an app-access-off role is what partner accounts sit in). */
  rolesOff: new Set<string>()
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
        return [{ id, name: id, admin_access: id === 'R-ADMIN', app_access: !h.rolesOff.has(id) }]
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
// The no-proof host gate (finding F1) reads the active partner host names from the database
// config; these tests judge partner hosts through the static test seam, so none are active there.
vi.mock('../services/partner/config.js', async (orig) => ({
  ...(await orig<typeof import('../services/partner/config.js')>()),
  partnerActiveHostsSync: () => new Set<string>(),
  partnerActiveHosts: async () => new Set<string>()
}))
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
  revokeUserSessions: vi.fn(async (_r: unknown, userId: string, opts: { except?: string }) => {
    h.revoked.push({ userId, except: opts?.except ?? null })
    return 1
  })
}))

import { loginFailureKeys } from '../auth/login-limits.js'
import { verifyPassword } from '../auth/password-hash.js'
import { buildRedisStore } from '../auth/session.js'
import { authenticate, partnerPrincipalGate, sessionPrincipal } from '../middleware/authenticate.js'
import { resolveWorkspace } from '../middleware/workspace.js'
import {
  endPartnerSessions,
  forgetPartnerAccount,
  PARTNER_DUMMY_USER_ID,
  partnerAccountState,
  registerCorePartnerSecondFactor,
  registerPartnerAccountCheckForTest,
  resetPartnerAccountsForTest,
  setPartnerPassword
} from '../services/partner-accounts.js'
import {
  allowPartnerRoutes,
  partnerHostGate,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../services/partner-hosts.js'
import { authRoutes } from './auth.js'
import { startPartnerSetupSession } from './partner-auth.js'
import { twoFactorRoutes } from './two-factor.js'

const PROOF = 'proof-0123456789abcdefghijklmnopqrstuvwxyz'
const PORTAL = { host: 'portal.test', 'x-nivaro-partner-proof': PROOF }
const OTHER = { host: 'other.test', 'x-nivaro-partner-proof': PROOF }
const INTERNAL = { host: 'intranet.test' }

function hashed(password: string): string {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`
}

function memRedis() {
  const kv = new Map<string, string>()
  const r = {
    kv,
    mget: async (...ks: string[]) => ks.map((k) => kv.get(k) ?? null),
    get: async (k: string) => kv.get(k) ?? null,
    incr: async (k: string) => {
      const n = Number(kv.get(k) ?? 0) + 1
      kv.set(k, String(n))
      return n
    },
    ttl: async () => -1,
    expire: async () => 1,
    del: async (...ks: string[]) => ks.filter((k) => kv.delete(k)).length,
    set: async (k: string, v: string, ...opts: unknown[]) => {
      if (opts.includes('NX') && kv.has(k)) return null
      kv.set(k, v)
      return 'OK'
    },
    setex: async (k: string, _s: number, v: string) => {
      kv.set(k, v)
      return 'OK'
    },
    // The session store's save (auth/session.ts SET_UNLESS_REVOKED): no write over a revoked id.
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
// One store for the app: cleared before each test (a TOTP code works once per account).
const appRedis = memRedis()

async function build() {
  const a = Fastify({ logger: false })
  a.decorate('redis', appRedis as never)
  // As server.ts: the gate is the FIRST root onRequest hook, before the session.
  a.addHook('onRequest', partnerHostGate)
  await a.register(fastifyCookie)
  await a.register(fastifySession, {
    secret: 'partner-test-session-secret-0123456789abcdef',
    cookieName: 'nivaro_session',
    cookie: { secure: false, httpOnly: true, sameSite: 'lax' },
    // The real store (auth/session.ts) on the in-memory Redis: revocation markers included.
    store: buildRedisStore(appRedis as never) as never,
    saveUninitialized: false
  })
  a.addHook('preHandler', resolveWorkspace)
  await a.register(
    async (f) => {
      await f.register(authRoutes, { prefix: '/auth' })
      await f.register(twoFactorRoutes, { prefix: '/two-factor' })
      const who = async (req: Record<string, any>) => ({
        user: req.user?.id ?? null,
        workspace: req.workspaceId ?? null,
        setup: !!req.partnerSetupOnly
      })
      f.get('/portal/ws', { preHandler: authenticate }, who as never)
      f.get('/portal/setup/whoami', { preHandler: authenticate }, who as never)
      f.get('/items/thing', { preHandler: authenticate }, who as never)
      // An extension's invitation accept (ctx.partnerHosts.startSetupSession).
      f.post('/portal/accept', async (req, reply) => {
        try {
          await startPartnerSetupSession(a, req, String((req.body as { id?: string }).id))
          return { ok: true }
        } catch (err) {
          const e = err as { statusCode?: number; code?: string }
          return reply.code(e.statusCode ?? 500).send({ code: e.code })
        }
      })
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

async function login(
  headers: Record<string, string>,
  email: string,
  password = 'correct-horse-battery'
) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login/password',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: { email, password }
  })
}

const get = (url: string, headers: Record<string, string>, cookie?: string) =>
  app.inject({ method: 'GET', url, headers: { ...headers, ...(cookie ? { cookie } : {}) } })

beforeAll(async () => {
  setStaticPartnerHostsForTest(
    [
      { host: 'portal.test', workspace: 'WS-PARTNER', routes: ['/api/portal/'] },
      { host: 'other.test', workspace: 'WS-OTHER', routes: ['/api/portal/'] }
    ],
    PROOF
  )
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
  h.users = []
  h.states = {}
  h.emailFactor = new Set()
  h.setupUntil = {}
  h.asked = []
  h.revoked = []
  h.rolesOff = new Set()
  resetPartnerAccountsForTest()
  registerPartnerAccountCheckForTest(async (id) => {
    h.asked.push(id)
    const s = h.states[id.toUpperCase()]
    if (s === 'throw') throw new Error('check failed')
    const until = h.setupUntil[id.toUpperCase()]
    return s && until !== undefined ? { state: s, setupUntil: until } : (s ?? null)
  })
  registerCorePartnerSecondFactor(async (id) =>
    h.emailFactor.has(id.toUpperCase()) ? 'email' : null
  )
  user('U-STAFF', 'staff@intranet.test', { role: 'R-ADMIN', static_token: 'staff-static-1234' })
  user('U-PT', 'pt@supplier.test', { totp_enabled: true, totp_secret: 'S' })
  user('U-PN', 'pn@supplier.test')
  user('U-PP', 'pp@supplier.test')
  user('U-PE', 'pe@supplier.test')
  user('U-PD', 'pd@supplier.test', { static_token: 'partner-static-1234' })
  user('U-PX', 'px@supplier.test')
  h.states = {
    'U-PT': 'active',
    'U-PN': 'active',
    'U-PP': 'pending',
    'U-PE': 'active',
    'U-PD': 'disabled',
    'U-PX': 'throw'
  }
  h.emailFactor.add('U-PE')
  // An active account without a factor (staff reset) sets up only inside a window the check gives.
  h.setupUntil['U-PN'] = Date.now() + 3600_000
})

const GENERIC = { error: 'Invalid email or password' }

describe('partner account sign-in', () => {
  it('TOTP account: parks a pending second factor, completes, and the session works only on its host', async () => {
    const first = await login(PORTAL, 'pt@supplier.test')
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({ ok: true, totp_required: true })
    let cookie = cookieOf(first)
    // Not signed in yet.
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)

    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(done.statusCode).toBe(200)
    // Never the internal app's address on a partner host.
    expect(done.json()).toEqual({ ok: true, returnTo: '/' })
    cookie = cookieOf(done)

    const me = await get('/api/auth/me', PORTAL, cookie)
    expect(me.statusCode).toBe(200)
    expect(me.json().data.id).toBe('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).json()).toMatchObject({ user: 'U-PT' })

    // The same cookie on the internal host (and an in-process call, which carries no proof).
    expect((await get('/api/auth/me', INTERNAL, cookie)).statusCode).toBe(401)
    expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(401)
    // ... and on another partner host.
    expect((await get('/api/portal/ws', OTHER, cookie)).statusCode).toBe(401)
    // Still good on its own host (a refusal elsewhere does not end it).
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(200)
  })

  it('a second factor pending on the partner host cannot be completed on the internal host', async () => {
    const first = await login(PORTAL, 'pt@supplier.test')
    const cookie = cookieOf(first)
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...INTERNAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(res.statusCode).toBe(400)
  })

  it('an internal account on the partner host: the wrong-password answer', async () => {
    const res = await login(PORTAL, 'staff@intranet.test')
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual(GENERIC)
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('a partner account on the internal host: the wrong-password answer', async () => {
    for (const email of ['pt@supplier.test', 'pn@supplier.test', 'pp@supplier.test']) {
      const res = await login(INTERNAL, email)
      expect(res.statusCode, email).toBe(401)
      expect(res.json()).toEqual(GENERIC)
    }
  })

  it('a disabled partner account, or one whose check throws: the wrong-password answer', async () => {
    for (const email of ['pd@supplier.test', 'px@supplier.test']) {
      for (const host of [PORTAL, INTERNAL]) {
        const res = await login(host, email)
        expect(res.statusCode, email).toBe(401)
        expect(res.json()).toEqual(GENERIC)
      }
    }
  })

  it('an internal account signs in on the internal host as before', async () => {
    const res = await login(INTERNAL, 'staff@intranet.test')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    const cookie = cookieOf(res)
    expect((await get('/api/items/thing', INTERNAL, cookie)).json()).toMatchObject({
      user: 'U-STAFF'
    })
    // An internal session is not a sign-in on the partner host.
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)
  })

  it('an emailed-code member who adds an authenticator signs in with the app code next time', async () => {
    // What POST /api/partner/me/authenticator/confirm leaves: totp_enabled and a secret. The
    // emailed factor is also left ON here (the worst case): TOTP is asked first regardless.
    const pe = h.users.find((u) => u.id === 'U-PE')
    Object.assign(pe as object, { totp_enabled: true, totp_secret: 'S' })
    const res = await login(PORTAL, 'pe@supplier.test')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, totp_required: true })
    expect((await get('/api/auth/me', PORTAL, cookieOf(res))).statusCode).toBe(401)
  })

  it('email second factor: parks a pending email code, not signed in', async () => {
    const res = await login(PORTAL, 'pe@supplier.test')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, email_code_required: true })
    expect((await get('/api/auth/me', PORTAL, cookieOf(res))).statusCode).toBe(401)
  })
})

describe('setup-only session', () => {
  it('an active account without a second factor gets a setup-only session', async () => {
    const res = await login(PORTAL, 'pn@supplier.test')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, setup_required: true })
    const cookie = cookieOf(res)

    const ws = await get('/api/portal/ws', PORTAL, cookie)
    expect(ws.statusCode).toBe(401)
    expect(ws.json()).toMatchObject({ code: 'PARTNER_SETUP_INCOMPLETE' })

    const me = await get('/api/auth/me', PORTAL, cookie)
    expect(me.statusCode).toBe(200)
    expect(me.json().data).toMatchObject({ id: 'U-PN', partner_setup: true })
    expect((await get('/api/two-factor/status', PORTAL, cookie)).statusCode).toBe(200)
    expect((await get('/api/portal/setup/whoami', PORTAL, cookie)).json()).toMatchObject({
      user: 'U-PN',
      setup: true
    })

    // TOTP enrolment through the core routes.
    const setup = await app.inject({
      method: 'POST',
      url: '/api/two-factor/setup',
      headers: { ...PORTAL, cookie }
    })
    expect(setup.statusCode).toBe(200)
    const verify = await app.inject({
      method: 'POST',
      url: '/api/two-factor/verify',
      headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(verify.statusCode).toBe(200)

    // The next request upgrades the session ON A NEW SESSION ID: the account is active with a
    // factor this session proved.
    const up = await get('/api/portal/ws', PORTAL, cookie)
    expect(up.json()).toMatchObject({ user: 'U-PN', setup: false })
    const full = cookieOf(up)
    expect(full).not.toBe(cookie)
    expect((await get('/api/auth/me', PORTAL, full)).json().data.partner_setup).toBeUndefined()
    // The setup-era id is no sign-in any more.
    expect((await get('/api/auth/me', PORTAL, cookie)).statusCode).toBe(401)
  })

  async function enrolTotp(cookie: string) {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/two-factor/setup',
          headers: { ...PORTAL, cookie }
        })
      ).statusCode
    ).toBe(200)
    const v = await app.inject({
      method: 'POST',
      url: '/api/two-factor/verify',
      headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(v.statusCode).toBe(200)
  }

  it('a pending account stays setup-only after enrolling, and is upgraded once active', async () => {
    const res = await login(PORTAL, 'pp@supplier.test')
    expect(res.json()).toEqual({ ok: true, setup_required: true })
    const cookie = cookieOf(res)
    await enrolTotp(cookie)
    const ws = await get('/api/portal/ws', PORTAL, cookie)
    expect(ws.json()).toMatchObject({ code: 'PARTNER_SETUP_INCOMPLETE' })
    h.states['U-PP'] = 'active'
    forgetPartnerAccount('U-PP')
    expect((await get('/api/portal/ws', PORTAL, cookie)).json()).toMatchObject({
      user: 'U-PP',
      setup: false
    })
  })

  it('two setup-only sessions: the one that enrols is upgraded, the other is ended', async () => {
    const a = cookieOf(await login(PORTAL, 'pn@supplier.test'))
    const b = cookieOf(await login(PORTAL, 'pn@supplier.test'))
    await enrolTotp(a)
    const other = await get('/api/two-factor/status', PORTAL, b)
    expect(other.statusCode).toBe(401)
    expect(other.json()).toMatchObject({ code: 'PARTNER_SETUP_SUPERSEDED' })
    // Ended, not just refused.
    expect((await get('/api/auth/me', PORTAL, b)).statusCode).toBe(401)
    expect((await get('/api/portal/ws', PORTAL, a)).json()).toMatchObject({ user: 'U-PN' })
  })

  it('a factor set elsewhere (email) ends a setup-only session that did not prove it', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pn@supplier.test'))
    h.emailFactor.add('U-PN')
    const res = await get('/api/portal/setup/whoami', PORTAL, cookie)
    expect(res.json()).toMatchObject({ code: 'PARTNER_SETUP_SUPERSEDED' })
  })

  it('an account with a factor never gets a setup-only session on a password alone', async () => {
    // A pending account that already has TOTP: the code step first, then setup-only.
    const pp = h.users.find((u) => u.id === 'U-PP')!
    Object.assign(pp, { totp_enabled: true, totp_secret: 'S' })
    const first = await login(PORTAL, 'pp@supplier.test')
    expect(first.json()).toEqual({ ok: true, totp_required: true })
    expect((await get('/api/auth/me', PORTAL, cookieOf(first))).statusCode).toBe(401)
    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...PORTAL, cookie: cookieOf(first), 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(done.statusCode).toBe(200)
    const cookie = cookieOf(done)
    expect((await get('/api/auth/me', PORTAL, cookie)).json().data.partner_setup).toBe(true)
    h.states['U-PP'] = 'active'
    forgetPartnerAccount('U-PP')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(200)
    // A pending account with an email factor: the email code step.
    h.emailFactor.add('U-PN')
    h.states['U-PN'] = 'pending'
    expect((await login(PORTAL, 'pn@supplier.test')).json()).toEqual({
      ok: true,
      email_code_required: true
    })
  })
})

describe('signed-in partner sessions', () => {
  async function signedIn(): Promise<string> {
    const first = await login(PORTAL, 'pt@supplier.test')
    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...PORTAL, cookie: cookieOf(first), 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    return cookieOf(done)
  }

  it('a disabled account ends its session at once (after the cache)', async () => {
    const cookie = await signedIn()
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(200)
    h.states['U-PT'] = 'disabled'
    forgetPartnerAccount('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(401)
    // Ended, not just refused: active again, the old session is still gone.
    h.states['U-PT'] = 'active'
    forgetPartnerAccount('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(401)
  })

  it('an account that is no longer a partner account ends its session', async () => {
    const cookie = await signedIn()
    delete h.states['U-PT']
    forgetPartnerAccount('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(401)
  })

  it('a partner-host session is refused on the internal host even once the account is internal', async () => {
    const cookie = await signedIn()
    delete h.states['U-PT']
    forgetPartnerAccount('U-PT')
    const res = await get('/api/items/thing', INTERNAL, cookie)
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
  })

  it('a check that throws refuses the request but does not end the session', async () => {
    const cookie = await signedIn()
    h.states['U-PT'] = 'throw'
    forgetPartnerAccount('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(401)
    h.states['U-PT'] = 'active'
    forgetPartnerAccount('U-PT')
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(200)
  })

  it('caches the account check per user for a short while', async () => {
    const cookie = await signedIn()
    expect((await get('/api/portal/ws', PORTAL, cookie)).statusCode).toBe(200)
    h.states['U-PT'] = 'disabled'
    // Inside the cache window the old answer stands; forgetting it applies the new one.
    expect(await partnerAccountState('U-PT')).toBe('active')
    forgetPartnerAccount('U-PT')
    expect(await partnerAccountState('U-PT')).toBe('disabled')
  })
})

describe('credentials on a partner host', () => {
  it('refuses every Authorization header, whoever the token belongs to', async () => {
    for (const auth of [
      'Bearer staff-static-1234',
      'Bearer nvk_anything',
      'Bearer nvm_anything',
      'Bearer nvo_anything',
      'Basic Zm9vOmJhcg=='
    ]) {
      const res = await get('/api/portal/ws', { ...PORTAL, authorization: auth })
      expect(res.statusCode, auth).toBe(401)
      expect(res.json()).toMatchObject({ code: 'PARTNER_HOST_SESSION_ONLY' })
    }
    // The same static token works on the internal host.
    expect(
      (await get('/api/items/thing', { ...INTERNAL, authorization: 'Bearer staff-static-1234' }))
        .statusCode
    ).toBe(200)
  })

  it('a disabled partner account is refused on the internal host with any credential', async () => {
    const res = await get('/api/items/thing', {
      ...INTERNAL,
      authorization: 'Bearer partner-static-1234'
    })
    expect(res.statusCode).toBe(401)
  })
})

describe('workspace on a partner host', () => {
  it('pins the partner host workspace, whatever x-workspace says', async () => {
    const first = await login(PORTAL, 'pt@supplier.test')
    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...PORTAL, cookie: cookieOf(first), 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    const res = await get(
      '/api/portal/ws',
      { ...PORTAL, 'x-workspace': '00000000-0000-0000-0000-000000000001' },
      cookieOf(done)
    )
    expect(res.json()).toMatchObject({ user: 'U-PT', workspace: 'WS-PARTNER' })
  })
})

describe('setPartnerPassword', () => {
  const redis = memRedis() as never

  it('needs 12 characters, hashes with the core hash and ends other sessions', async () => {
    await expect(setPartnerPassword(redis, 'U-PN', 'short-pw')).rejects.toMatchObject({
      code: 'PASSWORD_TOO_SHORT'
    })
    await setPartnerPassword(redis, 'U-PN', 'a-long-new-password', { keepSession: 'sid-1' })
    const row = h.users.find((u) => u.id === 'U-PN')!
    expect(await verifyPassword('a-long-new-password', String(row.password_hash))).toBe(true)
    expect(h.revoked).toEqual([{ userId: 'U-PN', except: 'sid-1' }])
  })

  it('only for partner accounts', async () => {
    await expect(setPartnerPassword(redis, 'U-STAFF', 'a-long-new-password')).rejects.toMatchObject(
      { code: 'NOT_A_PARTNER_ACCOUNT' }
    )
  })
})

describe('setup window (invite flow, staff factor reset)', () => {
  const failures = () =>
    appRedis.kv.get(
      loginFailureKeys('password', null, `portal.test|${'pp@supplier.test'}`).account!
    )

  it('a pending account past 24 h of its creation: exactly the wrong-password answer, counted', async () => {
    const pp = h.users.find((u) => u.id === 'U-PP')!
    pp.created_at = new Date(Date.now() - 25 * 3600_000)
    const res = await login(PORTAL, 'pp@supplier.test')
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual(GENERIC)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(failures()).toBe('1')
    // A wrong password gives the very same answer.
    expect((await login(PORTAL, 'pp@supplier.test', 'wrong-password-x')).json()).toEqual(GENERIC)
  })

  it("the check's setupUntil wins for pending; an active account needs one in the future", async () => {
    h.setupUntil['U-PP'] = Date.now() + 3600_000
    const pp = h.users.find((u) => u.id === 'U-PP')!
    pp.created_at = new Date(Date.now() - 30 * 24 * 3600_000)
    expect((await login(PORTAL, 'pp@supplier.test')).json()).toEqual({
      ok: true,
      setup_required: true
    })
    h.setupUntil['U-PN'] = Date.now() - 1000
    forgetPartnerAccount('U-PN')
    expect((await login(PORTAL, 'pn@supplier.test')).json()).toEqual(GENERIC)
    delete h.setupUntil['U-PN']
    forgetPartnerAccount('U-PN')
    expect((await login(PORTAL, 'pn@supplier.test')).json()).toEqual(GENERIC)
  })

  it('an open setup session ends once its window closes', async () => {
    const cookie = cookieOf(await login(PORTAL, 'pn@supplier.test'))
    expect((await get('/api/two-factor/status', PORTAL, cookie)).statusCode).toBe(200)
    h.setupUntil['U-PN'] = Date.now() - 1000
    forgetPartnerAccount('U-PN')
    const res = await get('/api/two-factor/status', PORTAL, cookie)
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ code: 'PARTNER_SETUP_EXPIRED' })
    h.setupUntil['U-PN'] = Date.now() + 3600_000
    forgetPartnerAccount('U-PN')
    expect((await get('/api/two-factor/status', PORTAL, cookie)).statusCode).toBe(401)
  })
})

describe('sign-in timing', () => {
  it('the account check runs before the password verdict, for known and unknown emails', async () => {
    await login(PORTAL, 'pt@supplier.test', 'wrong-password-x')
    expect(h.asked).toContain('U-PT')
    h.asked = []
    await login(PORTAL, 'nobody@nowhere.test', 'wrong-password-x')
    expect(h.asked).toEqual([PARTNER_DUMMY_USER_ID])
    h.asked = []
    await login(INTERNAL, 'nobody@nowhere.test', 'wrong-password-x')
    expect(h.asked.length).toBeLessThanOrEqual(1)
  })
})

describe('realtime tier (no partner account check)', () => {
  it('with partner hosts configured, a direct static or View-as token signs nothing in', async () => {
    const saved = { ...process.env }
    process.env.NIVARO_ROLE = 'realtime'
    process.env.PARTNER_HOSTS = '[{"host":"portal.test"}]'
    try {
      for (const auth of [
        'Bearer staff-static-1234',
        'Bearer nvm_anything',
        'Bearer nvk_anything',
        'Bearer nvq_anything',
        'Bearer nvd_anything',
        'Bearer nvo_anything',
        'Basic c3RhZmY6cHc='
      ]) {
        const res = await get('/api/items/thing', { ...INTERNAL, authorization: auth })
        expect(res.statusCode, auth).toBe(401)
        expect(res.json()).toMatchObject({ code: 'DIRECT_TOKEN_REFUSED' })
      }
    } finally {
      process.env = saved
    }
    expect(
      (await get('/api/items/thing', { ...INTERNAL, authorization: 'Bearer staff-static-1234' }))
        .statusCode
    ).toBe(200)
  })
})

describe('internal paths: every credential', () => {
  it('View-as: a partner account cannot be the target, and an existing nvm_ token is refused', async () => {
    const mint = await app.inject({
      method: 'POST',
      url: '/api/auth/masquerade',
      headers: {
        ...INTERNAL,
        authorization: 'Bearer staff-static-1234',
        'content-type': 'application/json'
      },
      payload: { user_id: 'U-PT' }
    })
    expect(mint.statusCode).toBe(409)
    expect(mint.json()).toMatchObject({ code: 'PARTNER_ACCOUNT' })

    appRedis.kv.set('masq:nvm_partner', JSON.stringify({ user_id: 'U-PT', admin_id: 'U-STAFF' }))
    const res = await get('/api/items/thing', { ...INTERNAL, authorization: 'Bearer nvm_partner' })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ code: 'PARTNER_ACCOUNT_REFUSED' })
  })

  it('an optional sign-in that catches the refusal keeps nothing of the credential', async () => {
    const req: Record<string, any> = {
      headers: { authorization: 'Bearer partner-static-1234' },
      partnerHost: null,
      session: null,
      method: 'GET',
      url: '/x',
      server: app
    }
    h.states['U-PD'] = 'active'
    await expect(authenticate(req as never, {} as never)).rejects.toMatchObject({
      statusCode: 401
    })
    expect(req.user).toBeUndefined()
    expect(req.authMethod).toBeUndefined()
    expect(req.isAdmin).toBe(false)
  })

  it('the session principal (Hub authorize) refuses a partner session and a partner account', async () => {
    const fakeReq = (session: Record<string, unknown>) => ({
      partnerHost: null,
      headers: {},
      session: { ...session, destroy: async () => undefined }
    })
    expect(
      await sessionPrincipal(fakeReq({ userId: 'U-STAFF', partnerHost: 'portal.test' }) as never)
    ).toEqual({ ok: false, code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(
      await sessionPrincipal(fakeReq({ userId: 'U-STAFF', partnerSetup: true }) as never)
    ).toEqual({ ok: false, code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await sessionPrincipal(fakeReq({ userId: 'U-PT' }) as never)).toEqual({
      ok: false,
      code: 'PARTNER_ACCOUNT_REFUSED'
    })
    expect(await sessionPrincipal(fakeReq({ userId: 'U-STAFF' }) as never)).toMatchObject({
      ok: true
    })
  })
})

describe('partner hosts off', () => {
  it('a registered check still keeps partner accounts off the internal host', async () => {
    resetPartnerHostsForTest({})
    try {
      expect((await login(INTERNAL, 'pn@supplier.test')).json()).toEqual(GENERIC)
      expect(
        (
          await get('/api/items/thing', {
            ...INTERNAL,
            authorization: 'Bearer partner-static-1234'
          })
        ).statusCode
      ).toBe(401)
      const staff = await login(INTERNAL, 'staff@intranet.test')
      expect(staff.json()).toEqual({ ok: true })
    } finally {
      setStaticPartnerHostsForTest(
        [
          { host: 'portal.test', workspace: 'WS-PARTNER', routes: ['/api/portal/'] },
          { host: 'other.test', workspace: 'WS-OTHER', routes: ['/api/portal/'] }
        ],
        PROOF
      )
      allowPartnerRoutes(['/api/portal/'])
    }
  })
})

describe('a failing check on an internal path (stale-if-error)', () => {
  it('a verdict under 5 minutes old stands; an older one or none refuses', async () => {
    const res = await login(INTERNAL, 'staff@intranet.test')
    const cookie = cookieOf(res)
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now')
    try {
      expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(200)
      h.states['U-STAFF'] = 'throw'
      now.mockReturnValue(t0 + 2 * 60_000)
      expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(200)
      now.mockReturnValue(t0 + 6 * 60_000)
      const late = await get('/api/items/thing', INTERNAL, cookie)
      expect(late.statusCode).toBe(401)
      expect(late.json()).toMatchObject({ code: 'PARTNER_ACCOUNT_UNKNOWN' })
      // Not ended: the check answering again lets the same session through — after the 5 s
      // backoff (inside it the failure stands).
      h.states = { ...h.states, 'U-STAFF': undefined as never }
      expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(401)
      now.mockReturnValue(t0 + 6 * 60_000 + 6_000)
      expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(200)
    } finally {
      now.mockRestore()
    }
    // No verdict at all: refused.
    forgetPartnerAccount()
    h.states['U-STAFF'] = 'throw'
    expect(
      (await get('/api/items/thing', { ...INTERNAL, authorization: 'Bearer staff-static-1234' }))
        .statusCode
    ).toBe(401)
  })
})

describe('sign-in lockout is per host', () => {
  it('a partner-host failure never counts against the internal account counter', async () => {
    await login(PORTAL, 'staff@intranet.test', 'wrong-password-x')
    await login(PORTAL, 'staff@intranet.test')
    const internal = loginFailureKeys('password', null, 'staff@intranet.test').account!
    const onHost = loginFailureKeys('password', null, 'portal.test|staff@intranet.test').account!
    expect(appRedis.kv.has(internal)).toBe(false)
    expect(appRedis.kv.get(onHost)).toBe('2')
  })
})

describe('endPartnerSessions', () => {
  it('ends every session of a partner account; refuses an internal one', async () => {
    const redis = memRedis() as never
    expect(await endPartnerSessions(redis, 'U-PT')).toBe(1)
    expect(h.revoked).toEqual([{ userId: 'U-PT', except: null }])
    await expect(endPartnerSessions(redis, 'U-STAFF')).rejects.toMatchObject({
      code: 'NOT_A_PARTNER_ACCOUNT'
    })
  })
})

describe('setup-only session gate (partnerPrincipalGate)', () => {
  it('a check with no verdict refuses PARTNER_ACCOUNT_UNKNOWN and keeps the session', async () => {
    const destroy = vi.fn(async () => undefined)
    const req = {
      user: { id: 'U-PX', created_at: new Date() },
      authMethod: 'session',
      method: 'GET',
      url: '/api/portal/ws',
      routeOptions: { url: '/api/portal/ws' },
      session: { partnerHost: 'portal.test', partnerSetup: true, destroy },
      server: { redis: appRedis }
    }
    const portal = { host: 'portal.test', workspace: null, routes: ['/api/portal/'] }
    await expect(partnerPrincipalGate(req as never, portal)).rejects.toMatchObject({
      statusCode: 401,
      code: 'PARTNER_ACCOUNT_UNKNOWN'
    })
    expect(destroy).not.toHaveBeenCalled()
    expect(req.session.partnerSetup).toBe(true)
  })
})

describe('final review fixes', () => {
  async function fullTotpSession(): Promise<string> {
    const first = await login(PORTAL, 'pt@supplier.test')
    const cookie = cookieOf(first)
    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/totp',
      headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    expect(done.statusCode).toBe(200)
    return cookieOf(done)
  }

  it('C1: a partner account in an app-access-off role works on its host and nowhere else', async () => {
    h.rolesOff.add('R-PARTNER')
    const cookie = await fullTotpSession()
    expect((await get('/api/portal/ws', PORTAL, cookie)).json()).toMatchObject({ user: 'U-PT' })
    // Internal paths stay refused (the partner rule and the role are two locks).
    expect((await get('/api/items/thing', INTERNAL, cookie)).statusCode).toBe(401)
    // An internal person in the same role is still refused, session or not.
    h.users.find((u) => u.id === 'U-STAFF')!.role = 'R-PARTNER'
    const token = await get('/api/items/thing', {
      ...INTERNAL,
      authorization: 'Bearer staff-static-1234'
    })
    expect(token.json()).toMatchObject({ code: 'SIGN_IN_DISABLED' })
  })

  it('M8: /auth/me on a partner host answers only who is signed in', async () => {
    const cookie = await fullTotpSession()
    const me = (await get('/api/auth/me', PORTAL, cookie)).json().data
    expect(Object.keys(me).sort()).toEqual(
      ['email', 'first_name', 'id', 'last_name', 'totp_enabled'].sort()
    )
    expect(me).toMatchObject({ id: 'U-PT', totp_enabled: true })
  })

  it('M6: a full partner session cannot enrol (or re-enrol) TOTP; a setup-only one can', async () => {
    h.emailFactor.add('U-PT')
    const cookie = await fullTotpSession()
    for (const url of ['/api/two-factor/setup', '/api/two-factor/verify']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
        payload: { token: '123456' }
      })
      expect(res.statusCode).toBe(403)
      expect(res.json()).toMatchObject({ code: 'PARTNER_FACTOR_LOCKED' })
    }
    const setup = cookieOf(await login(PORTAL, 'pp@supplier.test'))
    const ok = await app.inject({
      method: 'POST',
      url: '/api/two-factor/setup',
      headers: { ...PORTAL, cookie: setup }
    })
    expect(ok.statusCode).toBe(200)
  })

  it('I2: a setup-only session sees the account turn active on its next request (no cache wait)', async () => {
    const res = await login(PORTAL, 'pp@supplier.test')
    const cookie = cookieOf(res)
    // Cache 'pending' first, as the setup requests do.
    expect((await get('/api/auth/me', PORTAL, cookie)).json().data.partner_setup).toBe(true)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/two-factor/setup',
          headers: { ...PORTAL, cookie }
        })
      ).statusCode
    ).toBe(200)
    await app.inject({
      method: 'POST',
      url: '/api/two-factor/verify',
      headers: { ...PORTAL, cookie, 'content-type': 'application/json' },
      payload: { token: '123456' }
    })
    h.states['U-PP'] = 'active'
    // No forgetPartnerAccount: the setup-only session asks fresh.
    expect((await get('/api/portal/ws', PORTAL, cookie)).json()).toMatchObject({
      user: 'U-PP',
      setup: false
    })
  })

  it('I1: startSetupSession opens a setup-only session for a pending account on its host only', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/portal/accept',
      headers: { ...PORTAL, 'content-type': 'application/json' },
      payload: { id: 'U-PP' }
    })
    expect(res.json()).toEqual({ ok: true })
    const cookie = cookieOf(res)
    expect((await get('/api/auth/me', PORTAL, cookie)).json().data).toMatchObject({
      id: 'U-PP',
      partner_setup: true
    })
    expect((await get('/api/portal/setup/whoami', PORTAL, cookie)).json()).toMatchObject({
      setup: true
    })
    expect((await get('/api/portal/ws', PORTAL, cookie)).json()).toMatchObject({
      code: 'PARTNER_SETUP_INCOMPLETE'
    })
    // An account with a factor, an internal person, a disabled account: no session.
    for (const [id, code] of [
      ['U-PT', 'PARTNER_SETUP_CLOSED'],
      ['U-STAFF', 'NOT_A_PARTNER_ACCOUNT'],
      ['U-PD', 'PARTNER_SETUP_CLOSED'],
      ['U-PX', 'PARTNER_CHECK_FAILED']
    ] as const) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/portal/accept',
        headers: { ...PORTAL, 'content-type': 'application/json' },
        payload: { id }
      })
      expect(r.json(), id).toEqual({ code })
      expect(r.headers['set-cookie'], id).toBeUndefined()
    }
  })

  it('partner-host sign-in fails CLOSED when its limits cannot be read; internal fails open', async () => {
    const mget = appRedis.mget
    appRedis.mget = async () => {
      throw new Error('redis down')
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const partner = await login(PORTAL, 'pt@supplier.test')
      expect(partner.statusCode).toBe(503)
      expect(partner.json()).toMatchObject({ code: 'SIGN_IN_UNAVAILABLE' })
      const staff = await login(INTERNAL, 'staff@intranet.test')
      expect(staff.statusCode).toBe(200)
    } finally {
      appRedis.mget = mget
    }
  })
})
