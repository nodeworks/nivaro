import { readFileSync } from 'node:fs'
import fastifyCookie from '@fastify/cookie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * services/partner-accounts.ts: the one partner rule (partnerSignInRefusal), the check cache
 * (stale-if-error on internal paths, 5 minutes at most), multi-tenant inertness, and its use by
 * the socket handshake session reader and the socket.io sign-in.
 */

const users = vi.hoisted(() => new Map<string, Record<string, unknown>>())
// The bind itself is judged elsewhere (socket-access tests): here it is always still good.
vi.mock('./socket-access.js', async (orig) => ({
  ...(await orig<typeof import('./socket-access.js')>()),
  checkBind: vi.fn(async () => null)
}))
vi.mock('../db/index.js', () => {
  const db = vi.fn(() => {
    let where: Record<string, unknown> = {}
    const c: Record<string, unknown> = {
      where: (w: Record<string, unknown>) => {
        where = w
        return c
      },
      first: async () => users.get(String(where.id)) ?? null
    }
    return c
  })
  return { db, _staticDb: db, _backgroundDb: null, resolveDb: () => db }
})
// The partner tables of this app (services/partner/config.ts), steered per test.
const partnerDb = vi.hoisted(() => ({
  tables: true as boolean | 'throw',
  hosts: [] as unknown[],
  config: 'ok' as 'ok' | 'throw'
}))
vi.mock('./partner/config.js', () => ({
  partnerTablesPresent: vi.fn(async () => {
    if (partnerDb.tables === 'throw') throw new Error('db blip')
    return partnerDb.tables
  }),
  partnerConfig: vi.fn(async () => {
    if (partnerDb.config === 'throw') throw new Error('db blip')
    // Tables missing = an empty config (services/partner/config.ts).
    return {
      workspaces: new Map(),
      hosts: partnerDb.tables === true ? partnerDb.hosts : [],
      views: new Map()
    }
  })
}))

import { roleAllowsSignIn } from '../auth/role-sign-in.js'
import { config } from '../config.js'
import { runWithTenantDb } from '../db/tenant-context.js'
import {
  directTokenSignInRefused,
  forgetPartnerAccount,
  PARTNER_CHECK_BACKOFF_MS,
  PARTNER_CHECK_TIMEOUT_MS,
  PARTNER_STALE_MAX_MS,
  partnerAccountIds,
  partnerAccountState,
  partnerAccountsActive,
  partnerSecondFactor,
  partnerSetupOpen,
  partnerSignInRefusal,
  registerCorePartnerAccountCheck,
  registerCorePartnerAccountLister,
  registerCorePartnerSecondFactor,
  registerPartnerAccountCheckForTest,
  registerPartnerAccountListerForTest,
  resetPartnerAccountsForTest,
  withoutPartnerAccounts
} from './partner-accounts.js'
import { handshakeSessionUser } from './socket-handshake-session.js'
import { loadStreamIdentity, recheckStreamIdentity } from './stream-ticket.js'

const states: Record<string, 'active' | 'pending' | 'disabled' | 'throw' | undefined> = {}
const saved = { ...process.env }

beforeEach(() => {
  resetPartnerAccountsForTest()
  partnerDb.tables = true
  partnerDb.hosts = []
  partnerDb.config = 'ok'
  for (const k of Object.keys(states)) delete states[k]
  registerPartnerAccountCheckForTest(async (id) => {
    const s = states[id]
    if (s === 'throw') throw new Error('db blip')
    return s ?? null
  })
})
afterEach(() => {
  process.env = { ...saved }
  vi.restoreAllMocks()
  users.clear()
})

const PORTAL = { host: 'portal.test' }

describe('partnerSignInRefusal', () => {
  it('internal: a partner session is refused (kept); a partner account by any credential too', async () => {
    states.P = 'active'
    states.D = 'disabled'
    expect(
      await partnerSignInRefusal({
        host: null,
        userId: 'S',
        session: { partnerHost: 'portal.test' }
      })
    ).toEqual({ code: 'PARTNER_SESSION_ELSEWHERE', endSession: false })
    expect(
      await partnerSignInRefusal({ host: null, userId: 'S', session: { partnerSetup: true } })
    ).toEqual({ code: 'PARTNER_SESSION_ELSEWHERE', endSession: false })
    expect(await partnerSignInRefusal({ host: null, userId: 'P', session: null })).toEqual({
      code: 'PARTNER_ACCOUNT_REFUSED',
      endSession: false
    })
    expect(await partnerSignInRefusal({ host: null, userId: 'D', session: {} })).toEqual({
      code: 'PARTNER_ACCOUNT_REFUSED',
      endSession: true
    })
    expect(await partnerSignInRefusal({ host: null, userId: 'S', session: {} })).toBeNull()
  })

  it('partner host: only a session made on THIS host, of a live partner account', async () => {
    states.P = 'active'
    states.D = 'disabled'
    states.X = 'throw'
    const on = (userId: string, session: Record<string, unknown> | null) =>
      partnerSignInRefusal({ host: PORTAL, userId, session })
    expect(await on('P', { partnerHost: 'portal.test' })).toBeNull()
    expect(await on('P', null)).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('P', {})).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('P', { partnerHost: 'other.test' })).toMatchObject({
      code: 'PARTNER_SESSION_ELSEWHERE'
    })
    expect(
      await partnerSignInRefusal({
        host: { host: 'portal.test', strict: true },
        userId: 'P',
        session: { partnerHost: 'portal.test' }
      })
    ).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('D', { partnerHost: 'portal.test' })).toEqual({
      code: 'ACCOUNT_NOT_ACTIVE',
      endSession: true
    })
    expect(await on('S', { partnerHost: 'portal.test' })).toEqual({
      code: 'ACCOUNT_NOT_ACTIVE',
      endSession: true
    })
    expect(await on('X', { partnerHost: 'portal.test' })).toEqual({
      code: 'PARTNER_ACCOUNT_UNKNOWN',
      endSession: false
    })
  })
})

describe('a failing check', () => {
  it('internal (stale): a verdict under 5 minutes stands, older or none = unknown, never null', async () => {
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    states.S = 'throw'
    now.mockReturnValue(t0 + 2 * 60_000)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    now.mockReturnValue(t0 + PARTNER_STALE_MAX_MS + 60_000)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBe('unknown')
    forgetPartnerAccount('S')
    now.mockReturnValue(t0)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBe('unknown')
    expect(await partnerSignInRefusal({ host: null, userId: 'S', session: {} })).toEqual({
      code: 'PARTNER_ACCOUNT_UNKNOWN',
      endSession: false
    })
  })

  it('refuse (partner host / default): unknown even with a fresh cached verdict', async () => {
    states.P = 'active'
    expect(await partnerAccountState('P')).toBe('active')
    states.P = 'throw'
    expect(await partnerAccountState('P', { fresh: true })).toBe('unknown')
  })

  it('an answer that is not a state is treated as a failure', async () => {
    resetPartnerAccountsForTest()
    registerPartnerAccountCheckForTest(async () => 'admin' as never)
    expect(await partnerAccountState('S')).toBe('unknown')
  })

  it('warns at most once a minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    states.S = 'throw'
    for (let i = 0; i < 5; i++) await partnerAccountState(`S`, { onError: 'stale', fresh: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('multi-tenant', () => {
  it('core partner checks run per app on a multi-tenant deployment too (no extension list is left)', async () => {
    resetPartnerAccountsForTest()
    registerCorePartnerAccountCheck(async (id) => (id === 'P' ? 'disabled' : null))
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    expect(await partnerAccountState('P')).toBe('disabled')
    partnerDb.tables = false
    forgetPartnerAccount()
    expect(await partnerAccountState('P')).toBeNull()
  })
})

describe('socket handshake session (tenant:join)', () => {
  const sign = (sid: string) =>
    `nivaro_session=${encodeURIComponent(new fastifyCookie.Signer(config.SESSION_SECRET, 'sha256').sign(sid))}`
  const headers = { origin: 'https://a.example', host: 'a.example', cookie: sign('s1') }
  const redis = (blob: Record<string, unknown>) =>
    ({
      mget: vi.fn(async (...keys: string[]) =>
        keys.map((k) => (k === 'sess:s1' ? JSON.stringify(blob) : null))
      )
    }) as never

  it('a partner session or a partner account signs no socket in', async () => {
    users.set('S', { id: 'S', status: 'active', role: 'R' })
    users.set('P', { id: 'P', status: 'active', role: 'R' })
    states.P = 'active'
    const sock = { handshake: { headers } }
    expect((await handshakeSessionUser(sock, redis({ userId: 'S' })))?.sid).toBe('s1')
    expect(
      await handshakeSessionUser(sock, redis({ userId: 'S', partnerHost: 'portal.test' }))
    ).toBeNull()
    expect(await handshakeSessionUser(sock, redis({ userId: 'S', partnerSetup: true }))).toBeNull()
    expect(await handshakeSessionUser(sock, redis({ userId: 'P' }))).toBeNull()
  })
})

describe('wiring: every other session / credential reader applies the rule', () => {
  const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

  it('socket.io: signInJudged refuses first, and every auth path (ws token, View-as, static) goes through it', () => {
    const s = src('../plugins/socketio.ts')
    const judged = s.slice(s.indexOf('const signInJudged = async'))
    const body = judged.slice(0, judged.indexOf('accessPendingSocket('))
    expect(body).toContain(
      'if (await partnerSignInRefusal({ host: null, userId: user.id, session: null })) return false'
    )
    const onAuth = s.slice(
      s.indexOf('const onAuth = async'),
      s.indexOf('const mintedForThisTenant')
    )
    expect(onAuth.match(/signInJudged\(/g)?.length).toBe(3)
    expect(onAuth).not.toMatch(/\bsignIn\(/)
  })

  it('graphql-ws, the session principal and the Teams connect page call it', () => {
    expect(src('../plugins/graphql.ts')).toMatch(
      /partnerSignInRefusal\(\{ host: null, userId, session: null \}\)/
    )
    expect(src('../middleware/authenticate.ts')).toMatch(
      /partnerSignInRefusal\(\{\s*host: partnerHostOf\(req\),\s*userId: user\.id,\s*session: req\.session\s*\}\)/
    )
    expect(src('../routes/teams-bot.ts')).toContain('partnerSignInRefusal({ host: null')
  })
})

describe('check timeout and backoff', () => {
  it('a check slower than 2 s is a failure', async () => {
    vi.useFakeTimers()
    try {
      resetPartnerAccountsForTest()
      registerPartnerAccountCheckForTest(() => new Promise(() => {}))
      const p = partnerAccountState('S', { fresh: true })
      await vi.advanceTimersByTimeAsync(PARTNER_CHECK_TIMEOUT_MS + 10)
      expect(await p).toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failure is not asked again for 5 s; the stale verdict answers meanwhile', async () => {
    let calls = 0
    resetPartnerAccountsForTest()
    registerPartnerAccountCheckForTest(async (id) => {
      calls++
      if (states[id] === 'throw') throw new Error('db blip')
      return null
    })
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    states.S = 'throw'
    now.mockReturnValue(t0 + 60_000)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    expect(calls).toBe(2)
    states.S = undefined
    now.mockReturnValue(t0 + 60_000 + PARTNER_CHECK_BACKOFF_MS - 1)
    expect(await partnerAccountState('S', { onError: 'stale', fresh: true })).toBeNull()
    expect(await partnerAccountState('S', { fresh: true })).toBe('unknown')
    expect(calls).toBe(2)
    now.mockReturnValue(t0 + 60_000 + PARTNER_CHECK_BACKOFF_MS + 1)
    expect(await partnerAccountState('S', { fresh: true })).toBeNull()
    expect(calls).toBe(3)
  })
})

describe('setup window', () => {
  it('pending: setupUntil, else created_at + 24 h; active: only a future setupUntil', () => {
    const now = Date.now()
    expect(partnerSetupOpen('pending', null, new Date(now - 3600_000), now)).toBe(true)
    expect(partnerSetupOpen('pending', null, new Date(now - 25 * 3600_000), now)).toBe(false)
    expect(partnerSetupOpen('pending', null, null, now)).toBe(false)
    expect(partnerSetupOpen('pending', now + 1000, new Date(0), now)).toBe(true)
    expect(partnerSetupOpen('active', null, new Date(now), now)).toBe(false)
    expect(partnerSetupOpen('active', now + 1000, null, now)).toBe(true)
    expect(partnerSetupOpen('active', now - 1, null, now)).toBe(false)
    expect(partnerSetupOpen('disabled', now + 1000, null, now)).toBe(false)
    expect(partnerSetupOpen('unknown', now + 1000, null, now)).toBe(false)
  })
})

describe('stream identity (graphql-sse, view / events streams, graphql-ws)', () => {
  it('a partner account gets no stream', async () => {
    users.set('S', { id: 'S', status: 'active' })
    users.set('P', { id: 'P', status: 'active' })
    states.P = 'active'
    expect(
      (await loadStreamIdentity('S', { kind: 'token', tokenHash: 'h' } as never))?.user.id
    ).toBe('S')
    expect(await loadStreamIdentity('P', { kind: 'token', tokenHash: 'h' } as never)).toBeNull()
  })

  it('a check outage ends an open stream with its own reason, not "account inactive"', async () => {
    users.set('S', { id: 'S', status: 'active' })
    users.set('P', { id: 'P', status: 'active' })
    states.S = 'throw'
    states.P = 'active'
    const bind = { kind: 'token', tokenHash: 'h' } as never
    const last = { user: { id: 'S' }, isAdmin: false } as never
    expect(await recheckStreamIdentity({} as never, 'S', bind, last)).toEqual({
      identity: null,
      reason: 'account_check_failed'
    })
    expect(await loadStreamIdentity('S', bind)).toBeNull()
    expect((await recheckStreamIdentity({} as never, 'P', bind, last)).reason).toBe(
      'account_inactive'
    )
  })
})

describe('realtime tier', () => {
  it('the retired PARTNER_HOSTS / PARTNER_HOST_PROOF settings never refuse anything: only database host rows do', async () => {
    const env = { PARTNER_HOSTS: '[]', PARTNER_HOST_PROOF: 'x' }
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'realtime', ...env })).toBe(false)
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'realtime' })).toBe(false)
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'web', ...env })).toBe(false)
    expect(await directTokenSignInRefused(env)).toBe(false)
    // A database host row refuses on the realtime tier, and only there.
    resetPartnerAccountsForTest()
    partnerDb.hosts = [{ id: 1 }]
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'realtime' })).toBe(true)
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'web' })).toBe(false)
  })

  it('wiring: socket.io View-as + static token and graphql-ws static token honour it; tickets do not', () => {
    const io = readFileSync(new URL('../plugins/socketio.ts', import.meta.url), 'utf8')
    const onAuth = io.slice(
      io.indexOf('const onAuth = async'),
      io.indexOf('const mintedForThisTenant')
    )
    const gate = onAuth.indexOf('if (await directTokenSignInRefused()) return')
    expect(gate).toBeGreaterThan(onAuth.indexOf('ws:token:'))
    expect(gate).toBeLessThan(onAuth.indexOf("token.startsWith('nvm_')"))
    const gql = readFileSync(new URL('../plugins/graphql.ts', import.meta.url), 'utf8')
    expect(gql).toContain('else if (token && !(await inTenant(() => directTokenSignInRefused())))')
    const auth = readFileSync(new URL('../middleware/authenticate.ts', import.meta.url), 'utf8')
    expect(auth).toContain('(await directTokenSignInRefused())')
  })

  it('wiring: the pending-access timer re-runs the partner rule before signing in fully', () => {
    const io = readFileSync(new URL('../plugins/socketio.ts', import.meta.url), 'utf8')
    const start = io.indexOf('pendingTimer = setInterval(')
    const timer = io.slice(start, io.indexOf('ACCESS_PENDING_RECHECK_MS', start))
    expect(timer.indexOf('partnerSignInRefusal({ host: null, userId: fresh.id')).toBeGreaterThan(-1)
    expect(timer.indexOf('partnerSignInRefusal')).toBeLessThan(timer.indexOf('signIn(fresh, bind)'))
  })
})

describe('a setup-only session asks fresh', () => {
  it('sees an account turn active at once (no 30 s old pending)', async () => {
    states.P = 'pending'
    const setup = { partnerHost: 'portal.test', partnerSetup: true }
    expect(await partnerSignInRefusal({ host: PORTAL, userId: 'P', session: setup })).toBeNull()
    expect(await partnerAccountState('P')).toBe('pending')
    states.P = 'active'
    // A full session reads the cache (still 'pending' for up to 30 s) …
    expect(await partnerAccountState('P')).toBe('pending')
    // … a setup-only one asks again, and refreshes the cache for the rest of the request.
    expect(await partnerSignInRefusal({ host: PORTAL, userId: 'P', session: setup })).toBeNull()
    expect(await partnerAccountState('P')).toBe('active')
  })
})

describe('account lister (bulk people lists)', () => {
  it('none registered = no partner accounts; upper-cased; cached 30 s', async () => {
    expect([...(await partnerAccountIds())]).toEqual([])
    let calls = 0
    registerPartnerAccountListerForTest(async () => {
      calls++
      return ['ab-1', 'Ab-2', '']
    })
    expect([...(await partnerAccountIds())].sort()).toEqual(['AB-1', 'AB-2'])
    await partnerAccountIds()
    expect(calls).toBe(1)
    expect(await withoutPartnerAccounts([{ id: 'ab-1' }, { id: 'staff' }, { id: 'AB-2' }])).toEqual(
      [{ id: 'staff' }]
    )
  })

  it('a failing lister never fails the caller: no list yet = empty (one warning), backs off, recovers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let fail = true
    let calls = 0
    registerPartnerAccountListerForTest(async () => {
      calls++
      if (fail) throw new Error('db down')
      return ['p-1']
    })
    expect([...(await partnerAccountIds())]).toEqual([])
    expect(await withoutPartnerAccounts([{ id: 'x' }])).toEqual([{ id: 'x' }])
    // Backed off: the broken lister is not asked again at once.
    expect(calls).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    fail = false
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual(['P-1'])
    fail = true
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual(['P-1'])
  })

  it('runs per app on a multi-tenant deployment, and is empty where the partner tables are missing', async () => {
    resetPartnerAccountsForTest()
    registerCorePartnerAccountLister(async () => ['p-1'])
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual(['P-1'])
    partnerDb.tables = false
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual([])
  })
})

describe('core partner accounts (partner workspaces)', () => {
  const core: Record<string, 'active' | 'pending' | 'disabled' | 'throw' | undefined> = {}
  beforeEach(() => {
    resetPartnerAccountsForTest()
    for (const k of Object.keys(core)) delete core[k]
    registerCorePartnerAccountCheck(async (id) => {
      const s = core[id]
      if (s === 'throw') throw new Error('db blip')
      return s ?? null
    })
  })

  it('runs per app wherever the partner tables are there, in every deployment mode', async () => {
    core.C = 'active'
    expect(await partnerAccountsActive()).toBe(true)
    expect(await partnerAccountState('C')).toBe('active')
    forgetPartnerAccount()
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    expect(await partnerAccountState('C')).toBe('active')
    expect(await partnerAccountState('S')).toBeNull()
  })

  it('tables missing: never asked, nobody is a partner account (staff unaffected)', async () => {
    partnerDb.tables = false
    core.C = 'disabled'
    expect(await partnerAccountsActive()).toBe(false)
    expect(await partnerAccountState('C')).toBeNull()
    expect(await partnerSignInRefusal({ host: null, userId: 'S', session: null })).toBeNull()
  })

  it('a failing table check is a failing check: stale verdict on internal paths, else unknown', async () => {
    core.C = 'active'
    expect(await partnerAccountState('C')).toBe('active')
    partnerDb.tables = 'throw'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await partnerAccountState('C', { fresh: true, onError: 'stale' })).toBe('active')
    expect(await partnerAccountState('N', { fresh: true, onError: 'stale' })).toBe('unknown')
    expect(await partnerAccountState('C', { fresh: true, onError: 'refuse' })).toBe('unknown')
  })

  it('core is the only source: the first non-null core answer wins, and the extension seams are gone', async () => {
    core.C = 'active'
    registerCorePartnerAccountCheck(async (id) => (id === 'C' ? 'disabled' : null))
    expect(await partnerAccountState('C')).toBe('active')
    const mod = (await import('./partner-accounts.js')) as Record<string, unknown>
    for (const gone of [
      'registerPartnerAccountCheck',
      'registerPartnerAccountLister',
      'registerPartnerSecondFactor'
    ])
      expect(mod[gone], gone).toBeUndefined()
  })

  it('the core lister runs per app in every mode; none where the partner tables are missing', async () => {
    registerCorePartnerAccountLister(async () => ['c-1'])
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual(['C-1'])
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual(['C-1'])
    partnerDb.tables = false
    expect([...(await partnerAccountIds({ fresh: true }))]).toEqual([])
  })

  it('a second-factor check registered twice is asked once', async () => {
    let calls = 0
    const fn = async () => {
      calls++
      return 'email' as const
    }
    registerCorePartnerSecondFactor(fn)
    registerCorePartnerSecondFactor(fn)
    expect(await partnerSecondFactor({ id: 'C' })).toBe('email')
    expect(calls).toBe(1)
  })

  it('registering the same core check twice keeps one', async () => {
    let calls = 0
    const fn = async () => {
      calls++
      return null
    }
    resetPartnerAccountsForTest()
    registerCorePartnerAccountCheck(fn)
    registerCorePartnerAccountCheck(fn)
    await partnerAccountState('Z')
    expect(calls).toBe(1)
  })
})

describe('realtime tier: partner hosts in the database', () => {
  const RT = { NIVARO_ROLE: 'realtime' }
  const CLOUD_RT = { ...RT, CLOUD_META_DB_URL: 'postgres://meta@127.0.0.1:1/meta' }
  const inApp = <T>(id: string, fn: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      runWithTenantDb({} as never, id, () => void fn().then(resolve, reject), id)
    })

  it('the first request after a start with no partner tables is allowed (nothing primed)', async () => {
    partnerDb.tables = false
    expect(await directTokenSignInRefused(RT)).toBe(false)
  })

  it('partner host rows refuse; none allow; a failed read refuses and is not kept', async () => {
    partnerDb.hosts = [{ id: 1 }]
    expect(await directTokenSignInRefused(RT)).toBe(true)
    resetPartnerAccountsForTest()
    partnerDb.hosts = []
    expect(await directTokenSignInRefused(RT)).toBe(false)
    resetPartnerAccountsForTest()
    partnerDb.config = 'throw'
    expect(await directTokenSignInRefused(RT)).toBe(true)
    partnerDb.config = 'ok'
    expect(await directTokenSignInRefused(RT)).toBe(false)
    // Never on a web process.
    partnerDb.hosts = [{ id: 1 }]
    expect(await directTokenSignInRefused({ NIVARO_ROLE: 'web' })).toBe(false)
  })

  it('multi-tenant: refused outside an app (nothing read), judged per app inside one', async () => {
    const { partnerConfig } = await import('./partner/config.js')
    vi.mocked(partnerConfig).mockClear()
    partnerDb.hosts = []
    expect(await directTokenSignInRefused(CLOUD_RT)).toBe(true)
    expect(partnerConfig).not.toHaveBeenCalled()
    expect(await inApp('tenant-a', () => directTokenSignInRefused(CLOUD_RT))).toBe(false)
    partnerDb.hosts = [{ id: 1 }]
    expect(await inApp('tenant-b', () => directTokenSignInRefused(CLOUD_RT))).toBe(true)
    // Each app keeps its own answer.
    expect(await inApp('tenant-a', () => directTokenSignInRefused(CLOUD_RT))).toBe(false)
  })

  it('an answer made outside an app never answers for an app', async () => {
    // Single-app process: the outside answer is cached for the process's own app only.
    partnerDb.hosts = [{ id: 1 }]
    expect(await directTokenSignInRefused(RT)).toBe(true)
    partnerDb.hosts = []
    expect(await inApp('tenant-a', () => directTokenSignInRefused(RT))).toBe(false)
    expect(await inApp('tenant-c', () => directTokenSignInRefused(RT))).toBe(false)
  })
})

describe('an app-access-off role (roleAllowsSignIn)', () => {
  it('admits a partner account only on its partner host; machine accounts as before', () => {
    const off = { app_access: false }
    expect(roleAllowsSignIn(off, {})).toBe(false)
    expect(roleAllowsSignIn(off, {}, { partnerOnHost: true })).toBe(true)
    expect(roleAllowsSignIn(off, { account_kind: 'integration' })).toBe(true)
    expect(roleAllowsSignIn({ app_access: true }, {})).toBe(true)
    expect(roleAllowsSignIn(null, {})).toBe(true)
  })
})
