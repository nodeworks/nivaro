import { readFileSync } from 'node:fs'
import type { Knex } from 'knex'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner membership (services/partner/membership.ts): core answers the partner account check
// and lister from its own member + organisation rows, per app, in every deployment mode; an
// extension answer that is not null still wins (the EFP path is unchanged). Missing tables =
// nobody is a partner (staff unaffected); a failing read keeps a verdict under 5 minutes on
// internal paths. Disabling an organisation ends every member's sessions, revokes its pending
// invites and tells the partner streams. An `app_only` workspace refuses the emailed code.

const holder = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!holder.db) throw new Error('no test database')
    return holder.db as Record<string | symbol, unknown> & ((...a: unknown[]) => unknown)
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => pick()(...args),
    get: (_t, prop) => {
      const d = pick()
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/mail.js', () => ({
  sendMail: vi.fn(async () => ({ status: 'sent' }))
}))
vi.mock('../../../services/partner-accounts.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/partner-accounts.js')>()),
  endPartnerSessions: vi.fn(async () => 1)
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const accounts = await import('../../../services/partner-accounts.js')
const { forgetPartnerConfig, partnerTablesPresent } = await import(
  '../../../services/partner/config.js'
)
const { onPartnerEvent } = await import('../../../services/partner/bus.js')
const { logActivity } = await import('../../../services/activity.js')
const m = await import('../../../services/partner/membership.js')
const fx = await import('./partner-member-fixtures.js')

sqliteCompat()

const endSessions = vi.mocked(accounts.endPartnerSessions)
const saved = { ...process.env }
let d: Knex
let redis: ReturnType<typeof fx.fakeRedis>
const app = () => ({ redis }) as never

async function fresh(withTables = true): Promise<void> {
  d = withTables
    ? await fx.partnerDb(up, sqliteAfterCreate)
    : await (async () => {
        const x = fx.memoryDb(sqliteAfterCreate)
        await fx.baseTables(x)
        return x
      })()
  holder.db = d
  forgetPartnerConfig()
  m.forgetPartnerMembership()
  accounts.resetPartnerAccountsForTest()
  m.registerCorePartnerAccounts()
}

beforeEach(async () => {
  redis = fx.fakeRedis()
  endSessions.mockClear()
  vi.mocked(logActivity).mockClear()
  await fresh()
})
afterEach(() => {
  process.env = { ...saved }
  vi.restoreAllMocks()
})
afterAll(async () => {
  await fx.closeFixtureDbs()
})

describe('corePartnerAccountAnswer', () => {
  it('maps member × organisation state (6 combinations); no row = null', async () => {
    const until = new Date(Date.now() + 3600_000)
    const table: Array<[string, string, unknown]> = [
      ['active', 'active', 'active'],
      ['pending', 'active', { state: 'pending', setupUntil: until.getTime() }],
      ['disabled', 'active', 'disabled'],
      ['active', 'disabled', 'disabled'],
      ['pending', 'disabled', 'disabled'],
      ['disabled', 'disabled', 'disabled']
    ]
    for (const [member, org, want] of table) {
      const o = await fx.seedOrg(d, { status: org })
      const u = await fx.seedMember(d, o, {
        status: member,
        setupUntil: member === 'pending' ? until : null
      })
      const got = await m.corePartnerAccountAnswer(u)
      const norm =
        got && typeof got === 'object'
          ? { state: got.state, setupUntil: new Date(got.setupUntil as never).getTime() }
          : got
      expect(norm, `${member} member in a ${org} organisation`).toEqual(want)
    }
    expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
    expect(await m.corePartnerAccountAnswer('not-a-uuid')).toBeNull()
  })

  it('an active member after a factor reset answers active with its setup window', async () => {
    const o = await fx.seedOrg(d)
    const until = new Date(Date.now() + 3600_000)
    const u = await fx.seedMember(d, o, { setupUntil: until })
    const got = (await m.corePartnerAccountAnswer(u)) as { state: string; setupUntil: unknown }
    expect(got.state).toBe('active')
    expect(new Date(got.setupUntil as never).getTime()).toBe(until.getTime())
  })

  it('a staff verdict costs at most one primary-key read on the partner tables, never nivaro_users', async () => {
    // Prime the table presence and the config (both cached), then judge staff fresh.
    expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
    accounts.forgetPartnerAccount()
    const sql: string[] = []
    const onQuery = (q: { sql: string }) => sql.push(q.sql)
    d.on('query', onQuery)
    try {
      expect(await accounts.partnerAccountState(fx.STAFF_ID)).toBeNull()
      // Cached: the next requests read nothing.
      expect(await accounts.partnerAccountState(fx.STAFF_ID)).toBeNull()
      expect(
        await accounts.partnerSignInRefusal({ host: null, userId: fx.STAFF_ID, session: null })
      ).toBeNull()
    } finally {
      d.removeListener('query', onQuery)
    }
    expect(sql).toHaveLength(1)
    expect(sql[0]).toMatch(/nivaro_partner_members/)
    expect(sql[0]).not.toMatch(/nivaro_users/i)
  })

  it('a member added after a staff-only config was cached is judged at once (no cached negative)', async () => {
    await d('nivaro_partner_workspaces').delete()
    forgetPartnerConfig()
    expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
    // The cached config says no workspace; a member row appears (another replica's write).
    await d('nivaro_partner_workspaces').insert({
      workspace_id: fx.WS,
      org_collection: 'suppliers',
      partner_role: fx.PARTNER_ROLE,
      second_factor: 'app_or_email'
    })
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'active' })
    expect(await m.corePartnerAccountAnswer(u)).toBe('active')
  })

  it('organisations left after their workspace was turned off: members are still judged', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'active' })
    await d('nivaro_partner_workspaces').delete()
    forgetPartnerConfig()
    expect(await m.corePartnerAccountAnswer(u)).toBe('active')
    expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
  })

  it('the account check reads only partner tables, never nivaro_users', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'active' })
    await m.partnerCallerOf(u)
    forgetPartnerConfig()
    m.forgetPartnerMembership()
    await m.corePartnerAccountAnswer(fx.STAFF_ID)
    const sql: string[] = []
    const onQuery = (q: { sql: string }) => sql.push(q.sql)
    d.on('query', onQuery)
    try {
      expect(await m.corePartnerAccountAnswer(u)).toBe('active')
      expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
      expect(await m.partnerCallerOf(u)).not.toBeNull()
    } finally {
      d.removeListener('query', onQuery)
    }
    expect(sql.length).toBeGreaterThan(0)
    expect(sql.filter((q) => /nivaro_users/i.test(q))).toEqual([])
  })

  it('one member-status rule: the account check and the partner caller agree on every row', async () => {
    const o = await fx.seedOrg(d)
    // A pending member with TOTP on is still in setup until the member row says 'active'.
    const pendingTotp = await fx.seedMember(d, o, { status: 'pending', totp: true })
    expect(await m.corePartnerAccountAnswer(pendingTotp)).toEqual(
      expect.objectContaining({ state: 'pending' })
    )
    expect(await m.partnerCallerOf(pendingTotp)).toBeNull()
    const active = await fx.seedMember(d, o, { status: 'active', totp: true })
    expect(await m.corePartnerAccountAnswer(active)).toBe('active')
    expect(await m.partnerCallerOf(active)).not.toBeNull()
  })

  it('markPartnerFactorProven: a pending member turns active (account check and caller)', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'pending', totp: true })
    expect(await m.partnerCallerOf(u)).toBeNull()
    expect(await m.markPartnerFactorProven(u)).toBe('marked')
    expect((await d('nivaro_partner_members').where({ user_id: u }).first()).status).toBe('active')
    expect(await m.corePartnerAccountAnswer(u)).toBe('active')
    // The cached caller was dropped: active at once.
    expect(await m.partnerCallerOf(u)).not.toBeNull()
  })

  it('markPartnerFactorProven: staff, disabled members and disabled organisations are untouched', async () => {
    expect(await m.markPartnerFactorProven(fx.STAFF_ID)).toBe('not_member')
    const o = await fx.seedOrg(d)
    const off = await fx.seedMember(d, o, { status: 'disabled' })
    expect(await m.markPartnerFactorProven(off)).toBe('refused')
    expect((await d('nivaro_partner_members').where({ user_id: off }).first()).status).toBe(
      'disabled'
    )
    const o2 = await fx.seedOrg(d, { status: 'disabled' })
    const inOff = await fx.seedMember(d, o2, { status: 'pending' })
    expect(await m.markPartnerFactorProven(inOff)).toBe('refused')
    expect((await d('nivaro_partner_members').where({ user_id: inOff }).first()).status).toBe(
      'pending'
    )
  })

  it('tables missing: null for everyone, staff unaffected, nobody is a partner caller', async () => {
    await fresh(false)
    expect(await m.corePartnerAccountAnswer(fx.STAFF_ID)).toBeNull()
    expect(await accounts.partnerAccountState(fx.STAFF_ID)).toBeNull()
    expect(
      await accounts.partnerSignInRefusal({ host: null, userId: fx.STAFF_ID, session: null })
    ).toBeNull()
    expect(await m.partnerCallerOf(fx.STAFF_ID)).toBeNull()
    expect([...(await accounts.partnerAccountIds({ fresh: true }))]).toEqual([])
  })

  it('the partner account check answers from core (internal paths refuse partner accounts)', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    expect(await accounts.partnerAccountState(u)).toBe('active')
    expect(await accounts.partnerAccountState(fx.STAFF_ID)).toBeNull()
    expect(
      await accounts.partnerSignInRefusal({ host: null, userId: u, session: null })
    ).toMatchObject({ code: 'PARTNER_ACCOUNT_REFUSED' })
    expect([...(await accounts.partnerAccountIds({ fresh: true }))]).toEqual([u.toUpperCase()])
  })
})

describe('a failing read', () => {
  it('stale: a verdict under 5 minutes stands, else unknown; never null', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    expect(await accounts.partnerAccountState(u, { fresh: true })).toBe('active')
    await d.schema.dropTable('nivaro_partner_members')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await accounts.partnerAccountState(u, { fresh: true, onError: 'stale' })).toBe('active')
    expect(await accounts.partnerAccountState(u, { fresh: true, onError: 'refuse' })).toBe(
      'unknown'
    )
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + accounts.PARTNER_STALE_MAX_MS + 10_000)
    expect(await accounts.partnerAccountState(u, { fresh: true, onError: 'stale' })).toBe('unknown')
  })

  it('partnerCallerOf throws on a failed read (never cached as "not a partner")', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    expect(await m.partnerCallerOf(u)).not.toBeNull()
    m.forgetPartnerMembership(u)
    // The tables were seen; a read that now fails is a failure, not "no partner feature".
    await d.schema.dropTable('nivaro_partner_orgs')
    await expect(m.partnerCallerOf(u)).rejects.toThrow()
    await expect(m.partnerCallerOf(u)).rejects.toThrow()
  })
})

describe('deployment modes and the extension path', () => {
  it('a multi-tenant deployment runs the core check (and never an extension one)', async () => {
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    const ext = vi.fn(async () => 'disabled' as const)
    accounts.registerPartnerAccountCheck(ext)
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    expect(await accounts.partnerAccountsActive()).toBe(true)
    expect(await accounts.partnerAccountState(u)).toBe('active')
    expect(ext).not.toHaveBeenCalled()
  })

  it('an extension answer that is not null wins; a null one leaves the core answer', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    const answers: Record<string, 'pending' | null> = {}
    accounts.registerPartnerAccountCheck(async (id) => answers[id] ?? null)
    expect(await accounts.partnerAccountState(u, { fresh: true })).toBe('active')
    answers[u] = 'pending'
    expect(await accounts.partnerAccountState(u, { fresh: true })).toBe('pending')
    // An extension-only account (no core member row) stays a partner account.
    answers.X = 'pending'
    expect(await accounts.partnerAccountState('X', { fresh: true })).toBe('pending')
  })
})

describe('partnerCallerOf', () => {
  it('an active member of an active organisation in a configured workspace; cached 30 s', async () => {
    const o = await fx.seedOrg(d, { item: '1' })
    const u = await fx.seedMember(d, o, { admin: true })
    expect(await m.partnerCallerOf(u)).toEqual({
      userId: u,
      orgId: o,
      orgItemId: '1',
      workspaceId: fx.WS,
      isOrgAdmin: true
    })
    await d('nivaro_partner_members').where({ user_id: u }).update({ status: 'disabled' })
    expect(await m.partnerCallerOf(u)).not.toBeNull()
    m.forgetPartnerMembership(u)
    expect(await m.partnerCallerOf(u)).toBeNull()
  })

  it('pending, disabled, a disabled org, or an unconfigured workspace = null', async () => {
    const o = await fx.seedOrg(d)
    const pending = await fx.seedMember(d, o, { status: 'pending' })
    const off = await fx.seedMember(d, await fx.seedOrg(d, { status: 'disabled' }))
    const stray = await fx.seedMember(
      d,
      await fx.seedOrg(d, { workspace: 'cccccccc-3333-4333-8333-333333333333' })
    )
    for (const u of [pending, off, stray]) expect(await m.partnerCallerOf(u)).toBeNull()
  })
})

describe('partnerAccountIdList', () => {
  // Independent of real time and of the database: an in-memory extension lister whose answer
  // (or failure) the test controls, a fixed clock (Date.now), and fake timers so the lister's
  // 2 s timeout can never fire on a busy machine.
  const T0 = 1_800_000_000_000
  let listed: string[]
  let listerImpl: () => Promise<string[]>
  let clock: ReturnType<typeof vi.spyOn>
  const at = (ms: number) => clock.mockReturnValue(T0 + ms)
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    clock = vi.spyOn(Date, 'now').mockReturnValue(T0)
    accounts.resetPartnerAccountsForTest()
    listed = ['USER-A']
    listerImpl = async () => listed
    accounts.registerPartnerAccountLister(() => listerImpl())
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('answers the last good list with whether it is fresh enough to say "not a partner"', async () => {
    const list = await accounts.partnerAccountIdList()
    expect(list?.ids.has('USER-A')).toBe(true)
    expect(list?.fresh).toBe(true)
    // Older than PARTNER_STALE_MAX_MS and the lister fails: the old list stands, marked stale.
    at(accounts.PARTNER_STALE_MAX_MS + 1)
    listerImpl = async () => {
      throw new Error('lister down')
    }
    const stale = await accounts.partnerAccountIdList()
    expect(stale?.ids.has('USER-A')).toBe(true)
    expect(stale?.fresh).toBe(false)
  })

  it('complete only while every registered account check also lists its accounts', async () => {
    expect((await accounts.partnerAccountIdList())?.complete).toBe(true)
    // An extension check with no lister: its accounts can never be on the list.
    accounts.resetPartnerAccountsForTest()
    accounts.registerPartnerAccountCheck(async () => null)
    expect((await accounts.partnerAccountIdList())?.complete).toBe(false)
    accounts.registerPartnerAccountLister(async () => [])
    expect((await accounts.partnerAccountIdList({ fresh: true }))?.complete).toBe(true)
  })

  it('a stale list answered while another call refreshed the list is still not fresh', async () => {
    expect((await accounts.partnerAccountIdList())?.fresh).toBe(true)
    at(accounts.PARTNER_STALE_MAX_MS + 1)
    // This call's list read hangs until the test fails it: it answers the stale list it
    // started from.
    let failSlow: ((err: Error) => void) | null = null
    listerImpl = () =>
      new Promise<string[]>((_, reject) => {
        failSlow = reject
      })
    const slow = accounts.partnerAccountIdList()
    // Let the slow read reach the lister (microtasks only: no timer, no wall clock).
    for (let i = 0; i < 100 && !failSlow; i++) await Promise.resolve()
    expect(failSlow).not.toBeNull()
    // Meanwhile another request refreshes the shared list successfully.
    listerImpl = async () => listed
    expect((await accounts.partnerAccountIds({ fresh: true })).has('USER-A')).toBe(true)
    ;(failSlow as unknown as (err: Error) => void)(new Error('slow failure'))
    const answered = await slow
    expect(answered?.fresh).toBe(false)
  })

  it('a stale list answered during the lister backoff is not fresh (freshness from that list only)', async () => {
    expect((await accounts.partnerAccountIdList())?.fresh).toBe(true)
    at(accounts.PARTNER_STALE_MAX_MS + 1)
    // The lister fails once: the backoff starts and the old (stale) list is answered.
    listerImpl = async () => {
      throw new Error('lister down')
    }
    expect((await accounts.partnerAccountIdList())?.fresh).toBe(false)
    // Inside the backoff the lister is not asked: the same stale list, still not fresh, even
    // though the lister works again.
    listerImpl = async () => listed
    at(accounts.PARTNER_STALE_MAX_MS + 2)
    const during = await accounts.partnerAccountIdList()
    expect(during?.ids.has('USER-A')).toBe(true)
    expect(during?.fresh).toBe(false)
    // After the backoff a good read is fresh again.
    at(accounts.PARTNER_STALE_MAX_MS + accounts.PARTNER_LIST_BACKOFF_MS + 10)
    expect((await accounts.partnerAccountIdList())?.fresh).toBe(true)
  })
})

describe('organisation and member admin', () => {
  it('disabling an organisation ends every member session, revokes pending invites, emits org_disabled', async () => {
    const o = await fx.seedOrg(d)
    const a = await fx.seedMember(d, o)
    const b = await fx.seedMember(d, o, { status: 'pending' })
    const other = await fx.seedMember(d, await fx.seedOrg(d))
    await d('nivaro_partner_invites').insert([
      {
        org_id: o,
        email: 'new@acme.example',
        code_hash: 'a'.repeat(64),
        expires_at: new Date(Date.now() + 86400_000)
      },
      {
        org_id: o,
        email: 'used@acme.example',
        code_hash: 'b'.repeat(64),
        expires_at: new Date(Date.now() + 86400_000),
        used_at: new Date()
      }
    ])
    const heard: unknown[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    expect(await m.partnerCallerOf(a)).not.toBeNull()
    await m.setPartnerOrgStatus(app(), o, 'disabled', fx.STAFF_ID)
    stop()
    const ended = endSessions.mock.calls.map((c) => c[1]).sort()
    expect(ended).toEqual([a, b].sort())
    expect(ended).not.toContain(other)
    for (const c of endSessions.mock.calls) expect(c[0]).toBe(redis)
    const invites = await d('nivaro_partner_invites').where({ org_id: o }).orderBy('id')
    expect(invites[0].revoked_at).not.toBeNull()
    expect(invites[1].revoked_at).toBeNull()
    expect(heard).toEqual([{ kind: 'org_disabled', orgId: o }])
    expect(await m.partnerCallerOf(a)).toBeNull()
    expect(await accounts.partnerAccountState(a)).toBe('disabled')
    expect(vi.mocked(logActivity)).toHaveBeenCalledWith(
      expect.objectContaining({ user: fx.STAFF_ID, item: o })
    )
  })

  it("disabling a member revokes the pending invites it issued (never other people's)", async () => {
    const o = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, o, { admin: true })
    const colleague = await fx.seedMember(d, o, { admin: true })
    const later = new Date(Date.now() + 86400_000)
    await d('nivaro_partner_invites').insert([
      {
        org_id: o,
        email: 'a@acme.example',
        code_hash: 'c'.repeat(64),
        expires_at: later,
        invited_by: admin
      },
      {
        org_id: o,
        email: 'b@acme.example',
        code_hash: 'd'.repeat(64),
        expires_at: later,
        invited_by: admin,
        used_at: new Date()
      },
      {
        org_id: o,
        email: 'c@acme.example',
        code_hash: 'e'.repeat(64),
        expires_at: later,
        invited_by: colleague
      }
    ])
    await m.setPartnerMemberStatus(app(), admin, 'disabled', fx.STAFF_ID)
    const rows = await d('nivaro_partner_invites').where({ org_id: o }).orderBy('id')
    expect(rows[0].revoked_at).not.toBeNull()
    expect(rows[1].revoked_at).toBeNull()
    expect(rows[2].revoked_at).toBeNull()
  })

  it('demoting an org admin revokes the pending invites it issued; promoting touches none', async () => {
    const o = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, o, { admin: true })
    const later = new Date(Date.now() + 86400_000)
    await d('nivaro_partner_invites').insert({
      org_id: o,
      email: 'z@acme.example',
      code_hash: 'f'.repeat(64),
      expires_at: later,
      invited_by: admin
    })
    await m.setPartnerOrgAdmin(admin, true, fx.STAFF_ID)
    expect((await d('nivaro_partner_invites').where({ org_id: o }).first()).revoked_at).toBeNull()
    await m.setPartnerOrgAdmin(admin, false, fx.STAFF_ID)
    expect(
      (await d('nivaro_partner_invites').where({ org_id: o }).first()).revoked_at
    ).not.toBeNull()
  })

  it('disabling a member ends its sessions and emits member_disabled', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o)
    const heard: unknown[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    await m.setPartnerMemberStatus(app(), u, 'disabled', fx.STAFF_ID)
    stop()
    expect(endSessions).toHaveBeenCalledWith(redis, u)
    expect(heard).toEqual([{ kind: 'member_disabled', userId: u }])
    expect(await accounts.partnerAccountState(u)).toBe('disabled')
  })

  it('turning a member back on: with no second factor = pending with a fresh window; with one = active', async () => {
    const o = await fx.seedOrg(d)
    const bare = await fx.seedMember(d, o, { status: 'disabled', totp: false })
    const withApp = await fx.seedMember(d, o, { status: 'disabled', totp: true })
    const withMail = await fx.seedMember(d, o, {
      status: 'disabled',
      totp: false,
      emailFactor: true
    })
    for (const u of [bare, withApp, withMail])
      await m.setPartnerMemberStatus(app(), u, 'active', fx.STAFF_ID)
    const row = async (u: string) => d('nivaro_partner_members').where({ user_id: u }).first()
    const b = await row(bare)
    expect(b.status).toBe('pending')
    expect(new Date(b.setup_until).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000)
    const info = await accounts.partnerAccountInfo(bare, { fresh: true })
    expect(accounts.partnerSetupOpen(info.v, info.setupUntil, null)).toBe(true)
    for (const u of [withApp, withMail]) {
      const r = await row(u)
      expect(r.status).toBe('active')
      expect(r.setup_until).toBeNull()
    }
  })

  it('turning a member back on under app_only: an emailed-code factor counts as none (pending, fresh window)', async () => {
    const o = await fx.seedOrg(d, { workspace: fx.WS_APP_ONLY })
    const mailOnly = await fx.seedMember(d, o, {
      status: 'disabled',
      totp: false,
      emailFactor: true
    })
    const withApp = await fx.seedMember(d, o, {
      status: 'disabled',
      totp: true,
      emailFactor: true
    })
    const before = Date.now()
    for (const u of [mailOnly, withApp])
      await m.setPartnerMemberStatus(app(), u, 'active', fx.STAFF_ID)
    const row = async (u: string) => d('nivaro_partner_members').where({ user_id: u }).first()
    const r = await row(mailOnly)
    expect(r.status).toBe('pending')
    const until = new Date(r.setup_until).getTime()
    expect(until).toBeGreaterThanOrEqual(before + 24 * 3600_000 - 2000)
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 2000)
    const info = await accounts.partnerAccountInfo(mailOnly, { fresh: true })
    expect(accounts.partnerSetupOpen(info.v, info.setupUntil, null)).toBe(true)
    const a = await row(withApp)
    expect(a.status).toBe('active')
    expect(a.setup_until).toBeNull()
  })

  it('turning a member back on when the partner settings cannot be read: a coded 503, nothing changed', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'disabled', totp: false, emailFactor: true })
    forgetPartnerConfig()
    expect(await partnerTablesPresent()).toBe(true)
    await d.raw('ALTER TABLE nivaro_partner_workspaces RENAME TO pw_ws_gone')
    await expect(m.setPartnerMemberStatus(app(), u, 'active', fx.STAFF_ID)).rejects.toMatchObject({
      statusCode: 503,
      code: 'PARTNER_BUSY'
    })
    const r = await d('nivaro_partner_members').where({ user_id: u }).first()
    expect(r.status).toBe('disabled')
  })

  it('a factor reset clears core TOTP, opens 24 h to set up, ends sessions', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { emailFactor: true })
    const before = Date.now()
    await m.resetPartnerFactor(app(), u, fx.STAFF_ID)
    const user = await d('nivaro_users').where({ id: u }).first()
    expect(user.totp_secret).toBeNull()
    expect(Boolean(user.totp_enabled)).toBe(false)
    const row = await d('nivaro_partner_members').where({ user_id: u }).first()
    expect(Boolean(row.email_factor)).toBe(false)
    expect(await accounts.partnerSecondFactor({ id: u, totp_enabled: false })).toBeNull()
    const until = new Date(row.setup_until).getTime()
    expect(until).toBeGreaterThanOrEqual(before + 24 * 3600_000 - 2000)
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 2000)
    expect(endSessions).toHaveBeenCalledWith(redis, u)
    const info = await accounts.partnerAccountInfo(u, { fresh: true })
    expect(info.v).toBe('active')
    expect(accounts.partnerSetupOpen(info.v, info.setupUntil, null)).toBe(true)
  })

  it('createPartnerOrg: the linked item must exist, once per workspace; domains cleaned', async () => {
    const { id } = await m.createPartnerOrg({
      workspaceId: fx.WS,
      linkedItem: '2',
      name: ' Globex ',
      emailDomains: ['@Globex.Example ', 'globex.example'],
      by: fx.STAFF_ID
    })
    const row = await d('nivaro_partner_orgs').where({ id }).first()
    expect(row).toMatchObject({ linked_item: '2', name: 'Globex', status: 'active' })
    expect(JSON.parse(row.email_domains)).toEqual(['globex.example'])
    await expect(
      m.createPartnerOrg({
        workspaceId: fx.WS,
        linkedItem: '2',
        name: 'Again',
        emailDomains: [],
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'PARTNER_ORG_EXISTS' })
    await expect(
      m.createPartnerOrg({
        workspaceId: fx.WS,
        linkedItem: '404',
        name: 'Nobody',
        emailDomains: [],
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'PARTNER_ITEM_NOT_FOUND' })
    await expect(
      m.createPartnerOrg({
        workspaceId: 'cccccccc-3333-4333-8333-333333333333',
        linkedItem: '1',
        name: 'x',
        emailDomains: [],
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'PARTNER_WORKSPACE_NOT_FOUND' })
    await m.updatePartnerOrg(
      id,
      { name: 'Globex Ltd', emailDomains: ['globex.example'] },
      fx.STAFF_ID
    )
    expect((await d('nivaro_partner_orgs').where({ id }).first()).name).toBe('Globex Ltd')
  })

  it('org admin flag and the member list', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { email: 'lee@acme.example' })
    await m.setPartnerOrgAdmin(u, true, fx.STAFF_ID)
    const list = await m.listPartnerMembers(o)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      userId: u,
      email: 'lee@acme.example',
      name: 'Pat',
      status: 'active',
      isOrgAdmin: true
    })
    expect((await m.partnerCallerOf(u))?.isOrgAdmin).toBe(true)
  })
})

describe('second-factor rule', () => {
  it('app_only refuses the emailed code; app_or_email and non-members allow it', async () => {
    const strict = await fx.seedMember(d, await fx.seedOrg(d, { workspace: fx.WS_APP_ONLY }))
    const relaxed = await fx.seedMember(d, await fx.seedOrg(d))
    expect(await m.partnerEmailCodeAllowed(strict)).toBe(false)
    expect(await m.partnerEmailCodeAllowed(relaxed)).toBe(true)
    expect(await m.partnerEmailCodeAllowed(fx.STAFF_ID)).toBe(true)
  })

  it('a core member enrols the emailed code during setup: the factor answers email, the member turns active', async () => {
    const o = await fx.seedOrg(d)
    const u = await fx.seedMember(d, o, { status: 'pending' })
    expect(await accounts.partnerSecondFactor({ id: u, totp_enabled: false })).toBeNull()
    expect(await accounts.partnerAccountState(u, { fresh: true })).toBe('pending')
    expect(await m.markPartnerEmailFactor(u)).toBe('marked')
    expect(await accounts.partnerSecondFactor({ id: u, totp_enabled: false })).toBe('email')
    expect(await accounts.partnerAccountState(u)).toBe('active')
    const row = await d('nivaro_partner_members').where({ user_id: u }).first()
    expect(row.status).toBe('active')
    expect(Boolean(row.email_factor)).toBe(true)
    // Not a core member: left to the extension.
    expect(await m.markPartnerEmailFactor(fx.STAFF_ID)).toBe('not_member')
  })

  it('app_only: the emailed code is never enrolled nor answered as a factor', async () => {
    const o = await fx.seedOrg(d, { workspace: fx.WS_APP_ONLY })
    const u = await fx.seedMember(d, o, { status: 'pending' })
    expect(await m.markPartnerEmailFactor(u)).toBe('refused')
    expect(
      Boolean((await d('nivaro_partner_members').where({ user_id: u }).first()).email_factor)
    ).toBe(false)
    // Even a flag set before the rule changed is not a factor there.
    await d('nivaro_partner_members').where({ user_id: u }).update({ email_factor: true })
    expect(await accounts.partnerSecondFactor({ id: u, totp_enabled: false })).toBeNull()
    expect(await m.coreEmailFactor(u)).toBeNull()
  })

  it('wiring: the setup-only email-code verify marks the core factor before proving the session', () => {
    const src = readFileSync(new URL('../../../routes/partner-auth.ts', import.meta.url), 'utf8')
    const verify = src.slice(
      src.indexOf("app.post('/email-code/verify'"),
      src.indexOf('async function completeSignIn')
    )
    const mark = verify.indexOf('markPartnerEmailFactor(target.userId)')
    expect(mark).toBeGreaterThan(-1)
    expect(mark).toBeLessThan(verify.indexOf('req.session.partnerFactorProven = true'))
    expect(verify).toMatch(/marked === 'refused'[^\n]*EMAIL_CODE_NOT_ALLOWED/)
  })

  it('wiring: the emailed-code send and verify routes apply it', () => {
    const src = readFileSync(new URL('../../../routes/partner-auth.ts', import.meta.url), 'utf8')
    const send = src.slice(
      src.indexOf("app.post('/email-code/send'"),
      src.indexOf("app.post('/email-code/verify'")
    )
    const verify = src.slice(
      src.indexOf("app.post('/email-code/verify'"),
      src.indexOf('async function completeSignIn')
    )
    expect(send).toMatch(/emailCodeRefusal\(/)
    expect(verify).toMatch(/emailCodeRefusal\(/)
    expect(src).toMatch(/partnerEmailCodeAllowed\(/)
  })
})
