import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ctx.auth.onSignIn (EFP #1397): routes/auth.ts tells sign-in listeners after a single sign-on
// succeeds, with the identity provider's email (not the account's stored one). A listener that
// throws or hangs never breaks the sign-in; a sign-in waiting for TOTP is told when the code passes.

vi.hoisted(() => {
  process.env.PUBLIC_URL = 'http://localhost:3055'
  process.env.ADMIN_URL = 'http://localhost:3056'
  process.env.OIDC_CLIENT_ID = 'hub-entra-client-id'
  process.env.OIDC_ISSUER =
    'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0'
})

const state = vi.hoisted(() => ({
  idToken: '',
  totp: false
}))

vi.mock('../../../db/index.js', () => {
  const chain = (table: string) => {
    const c: Record<string, unknown> = {}
    for (const m of ['where', 'whereNull', 'whereNotNull', 'orderBy', 'select']) c[m] = () => c
    // loadSsoProvider: an additional provider row; /totp: the pending person.
    c.first = async () =>
      table === 'nivaro_users'
        ? { id: 'U1', status: 'active', totp_enabled: true, totp_secret: 'SECRET' }
        : {
            id: 5,
            issuer: 'https://idp.other.example',
            client_id: 'other',
            client_secret: null,
            scopes: null
          }
    c.update = async () => 1
    c.catch = () => c
    return c
  }
  return { db: vi.fn((table: string) => chain(table)) }
})
vi.mock('../../../auth/oidc.js', async (orig) => {
  const profile = () => ({
    sub: 'sub-1',
    email: 'pat@entra.example.com',
    name: 'Pat Entra',
    given_name: 'Pat',
    family_name: 'Entra',
    groups: [],
    entraOid: OID,
    entraTid: TID,
    tokens: { id_token: state.idToken }
  })
  return {
    ...(await orig<typeof import('../../../auth/oidc.js')>()),
    handleCallback: vi.fn(async () => profile()),
    handleDynamicCallback: vi.fn(async () => profile())
  }
})
vi.mock('../../../auth/saml.js', async (orig) => ({
  ...(await orig<typeof import('../../../auth/saml.js')>()),
  samlEnabled: () => true,
  getSaml: () => ({
    validatePostResponseAsync: async () => ({ profile: { ID: 'a1' }, loggedOut: false })
  }),
  consumeAssertionId: async () => true,
  // Even a SAML identity that carried an Entra token is never evidence.
  extractSamlIdentity: () => ({
    sub: 'saml:pat',
    email: 'pat@entra.example.com',
    tokens: { id_token: state.idToken }
  })
}))
vi.mock('../../../services/users.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/users.js')>()),
  findOrCreateFromOIDC: vi.fn(async () => ({
    id: 'U1',
    status: 'active',
    totp_enabled: state.totp,
    totp_secret: state.totp ? 'SECRET' : null
  }))
}))
vi.mock('../../../auth/role-sign-in.js', () => ({ signInAllowedByRole: vi.fn(async () => true) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
vi.mock('../../../services/security.js', () => ({ recordLogin: vi.fn(async () => undefined) }))
vi.mock('../../../services/sessions-live.js', () => ({ noteSessionsChanged: vi.fn() }))
vi.mock('../../../services/sign-in-troubleshooter.js', () => ({
  matchAttemptedIdentity: vi.fn(async () => null),
  noteSignInApp: vi.fn(async () => undefined),
  noteSignInFailure: vi.fn(async () => undefined)
}))
vi.mock('../../../db/pool-context.js', async (orig) => ({
  ...(await orig<typeof import('../../../db/pool-context.js')>()),
  runInBackgroundPool: (fn: () => unknown) => fn()
}))
vi.mock('otplib', () => ({ verify: vi.fn(async () => ({ valid: true })) }))

const TID = '11111111-2222-3333-4444-555555555555'
const OID = '99999999-8888-7777-6666-555555555555'

const { authRoutes } = await import('../../../routes/auth.js')
const listeners = await import('../../../services/signin-listeners.js')

function memRedis() {
  const kv = new Map<string, string>()
  const r = {
    mget: async (...ks: string[]) => ks.map((k) => kv.get(k) ?? null),
    get: async (k: string) => kv.get(k) ?? null,
    incr: async () => 1,
    ttl: async () => -2,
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

type FakeSession = Record<string, any> & { sessionId: string }

function fakeSession(init: Record<string, unknown> = {}): FakeSession {
  let n = 0
  const s = {
    ...init,
    sessionId: 'sid-original',
    async regenerate(keys: string[] = []) {
      const keep = Object.fromEntries(keys.map((k) => [k, s[k]]))
      for (const k of Object.keys(s)) if (!['regenerate', 'destroy'].includes(k)) delete s[k]
      Object.assign(s, keep, { sessionId: `sid-new-${++n}` })
    },
    async destroy() {}
  } as FakeSession
  return s
}

async function build(session: FakeSession) {
  const app = Fastify({ logger: false })
  app.decorate('redis', memRedis() as never)
  app.decorateRequest('session', null as never)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { session: FakeSession }).session = session
  })
  await app.register(authRoutes)
  await app.ready()
  return app
}

const callbackSession = (extra: Record<string, unknown> = {}) =>
  fakeSession({
    oidcState: 's',
    codeVerifier: 'v',
    oidcRedirectUri: 'http://localhost:3056/api/auth/callback',
    returnTo: 'http://localhost:3056/',
    ...extra
  })

const flush = () => new Promise((r) => setTimeout(r, 20))

beforeEach(() => {
  state.idToken = ''
  state.totp = false
  listeners._resetSignInListeners()
  listeners._setSignInListenersEnabledCheck(async () => true)
})
afterEach(() => {
  listeners._resetSignInListeners()
  vi.clearAllMocks()
})

describe('ctx.auth.onSignIn from routes/auth.ts', () => {
  it('primary OIDC callback: the listener hears the token email and the provider', async () => {
    const heard = vi.fn()
    listeners.registerSignInListener('efp-ops', heard)
    const s = callbackSession()
    const res = await (await build(s)).inject({ method: 'GET', url: '/callback?code=c&state=s' })
    expect(res.statusCode).toBe(302)
    await flush()
    expect(heard).toHaveBeenCalledWith({
      userId: 'U1',
      email: 'pat@entra.example.com',
      provider: 'primary'
    })
  })

  it('an additional provider says so', async () => {
    const heard = vi.fn()
    listeners.registerSignInListener('efp-ops', heard)
    const s = callbackSession({ oidcProviderId: 5 })
    await (await build(s)).inject({ method: 'GET', url: '/callback?code=c&state=s' })
    await flush()
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ provider: 'additional' }))
  })

  it('a throwing listener never breaks the sign-in, and the next listener still hears it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = vi.fn()
    listeners.registerSignInListener('a', () => {
      throw new Error('boom')
    })
    listeners.registerSignInListener('a', async () => {
      await Promise.reject(new Error('async boom'))
    })
    listeners.registerSignInListener('b', after)
    const s = callbackSession()
    const res = await (await build(s)).inject({ method: 'GET', url: '/callback?code=c&state=s' })
    expect(res.statusCode).toBe(302)
    expect(String(res.headers.location)).not.toMatch(/error/)
    expect(s.userId).toBe('U1')
    await flush()
    expect(after).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('a listener that never finishes does not hold the response', async () => {
    listeners.registerSignInListener('slow', () => new Promise<void>(() => {}))
    const s = callbackSession()
    const res = await (await build(s)).inject({ method: 'GET', url: '/callback?code=c&state=s' })
    expect(res.statusCode).toBe(302)
    expect(s.userId).toBe('U1')
  })

  it('SAML: told with the assertion email', async () => {
    const heard = vi.fn()
    listeners.registerSignInListener('efp-ops', heard)
    const s = fakeSession({ returnTo: 'http://localhost:3056/' })
    await (await build(s)).inject({
      method: 'POST',
      url: '/saml/callback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'SAMLResponse=x'
    })
    await flush()
    expect(heard).toHaveBeenCalledWith({
      userId: 'U1',
      email: 'pat@entra.example.com',
      provider: 'saml'
    })
  })

  it('TOTP: nothing at the callback, told once the code passes', async () => {
    state.totp = true
    const heard = vi.fn()
    listeners.registerSignInListener('efp-ops', heard)
    const s = callbackSession()
    const app = await build(s)
    const cb = await app.inject({ method: 'GET', url: '/callback?code=c&state=s' })
    expect(String(cb.headers.location)).toMatch(/totp=1/)
    await flush()
    expect(heard).not.toHaveBeenCalled()
    const ok = await app.inject({
      method: 'POST',
      url: '/totp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ token: '123456' })
    })
    expect(ok.statusCode).toBe(200)
    await flush()
    expect(heard).toHaveBeenCalledWith({
      userId: 'U1',
      email: 'pat@entra.example.com',
      provider: 'primary'
    })
    expect(s.pendingSignInClaim).toBeUndefined()
  })
})
