import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// ctx.partners for extensions (services/partner/extension-api.ts): the partner caller of an
// extension route (same judgement and same per-user limit as /api/partner/*), which records the
// caller's organisation sees, an organisation's members, and the staff calls (organisation,
// invitations, member state) through the core services. Every refusal is a coded error.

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
vi.mock('../../../routes/partner-auth.js', () => ({
  startPartnerSetupSession: vi.fn(async () => undefined)
}))
vi.mock('../../../services/partner/notify.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/partner/notify.js')>()),
  notifyPartnerOrg: vi.fn(async () => undefined)
}))
vi.mock('../../../services/partner-accounts.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/partner-accounts.js')>()),
  endPartnerSessions: vi.fn(async () => 1)
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const accounts = await import('../../../services/partner-accounts.js')
const { forgetPartnerConfig } = await import('../../../services/partner/config.js')
const m = await import('../../../services/partner/membership.js')
const x = await import('../../../services/partner/extension-api.js')
const { PARTNER_API_RATE_MAX, partnerApiRateLimit } = await import(
  '../../../routes/partner/guard.js'
)
const { currentTenantKey } = await import('../../../services/tenant-rooms.js')
const fx = await import('./partner-member-fixtures.js')
const { onPartnerEvent } = await import('../../../services/partner/bus.js')

sqliteCompat()

const endSessions = vi.mocked(accounts.endPartnerSessions)
const notified = vi.mocked((await import('../../../services/partner/notify.js')).notifyPartnerOrg)
let d: Knex
let redis: ReturnType<typeof fx.fakeRedis>
const app = () => ({ redis }) as never

/** A request to an extension route: `workspace` = the partner host's pinned workspace (null =
 *  an internal host). */
const reqFor = (
  userId: string | null,
  workspace: string | null = fx.WS,
  more: Record<string, unknown> = {}
) =>
  ({
    partnerHost: workspace == null ? null : { host: fx.HOST, workspace, routes: [] },
    user: userId ? { id: userId } : undefined,
    server: { redis },
    headers: {},
    ...more
  }) as never

const limitKey = (userId: string) => `nvr:partner-api:${currentTenantKey()}:${userId.toLowerCase()}`

beforeEach(async () => {
  redis = fx.fakeRedis()
  endSessions.mockClear()
  d = await fx.partnerDb(up, sqliteAfterCreate)
  holder.db = d
  // A collection shared only by code / manual shares (no sharing field).
  await d.schema.createTable('bids', (t) => {
    t.increments('id').primary()
    t.string('name', 100)
  })
  await d('bids').insert([{ name: 'b1' }, { name: 'b2' }, { name: 'b3' }, { name: 'b4' }])
  await d('nivaro_partner_collections').insert({
    workspace_id: fx.WS,
    collection: 'bids',
    readable_fields: JSON.stringify(['name']),
    writable_fields: JSON.stringify([]),
    filterable_fields: JSON.stringify([])
  })
  forgetPartnerConfig()
  m.forgetPartnerMembership()
  accounts.resetPartnerAccountsForTest()
  m.registerCorePartnerAccounts()
})
afterAll(async () => {
  await fx.closeFixtureDbs()
})

describe('caller', () => {
  it('answers the caller of the host workspace and counts the shared partner API limit', async () => {
    const org = await fx.seedOrg(d, { item: '1' })
    const u = await fx.seedMember(d, org, { admin: true })
    const req = reqFor(u)
    expect(await x.partnerExtensionCaller(req)).toEqual({
      userId: u,
      orgId: org,
      orgItem: '1',
      workspaceId: fx.WS,
      isOrgAdmin: true
    })
    // Asked again in the same request: counted once.
    await x.partnerExtensionCaller(req)
    expect(redis.store.get(limitKey(u))?.v).toBe('1')
  })

  it('shares one count with /api/partner (partnerApiRateLimit)', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org)
    redis.store.set(limitKey(u), { v: String(PARTNER_API_RATE_MAX - 1), exp: Date.now() + 60_000 })
    await x.partnerExtensionCaller(reqFor(u)) // the last one under the limit
    const sent: { code?: number; body?: unknown } = {}
    const reply = {
      code(n: number) {
        sent.code = n
        return reply
      },
      send(b: unknown) {
        sent.body = b
        return reply
      }
    }
    await partnerApiRateLimit(
      { partnerCaller: { userId: u }, server: { redis } } as never,
      reply as never
    )
    expect(sent.code).toBe(429)
    await expect(x.partnerExtensionCaller(reqFor(u))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      statusCode: 429
    })
  })

  it('NOT_FOUND on an internal host, for staff, a disabled person or another workspace', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org)
    const off = await fx.seedMember(d, org, { status: 'disabled' })
    const notFound = { code: 'NOT_FOUND', statusCode: 404 }
    await expect(x.partnerExtensionCaller(reqFor(u, null))).rejects.toMatchObject(notFound)
    await expect(x.partnerExtensionCaller(reqFor(fx.STAFF_ID))).rejects.toMatchObject(notFound)
    await expect(x.partnerExtensionCaller(reqFor(off))).rejects.toMatchObject(notFound)
    await expect(x.partnerExtensionCaller(reqFor(u, fx.WS_APP_ONLY))).rejects.toMatchObject(
      notFound
    )
    await expect(x.partnerExtensionCaller(reqFor(null))).rejects.toMatchObject(notFound)
    // A strict host (a proof that matched no partner host) answers nothing either.
    await expect(
      x.partnerExtensionCaller(
        reqFor(u, fx.WS, { partnerHost: { host: 'x', workspace: fx.WS, routes: [], strict: true } })
      )
    ).rejects.toMatchObject(notFound)
  })

  it('a setup-only session on a partner host answers PARTNER_SETUP_INCOMPLETE 403', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org, { status: 'pending' })
    await expect(
      x.partnerExtensionCaller(reqFor(u, fx.WS, { partnerSetupOnly: true }))
    ).rejects.toMatchObject({ code: 'PARTNER_SETUP_INCOMPLETE', statusCode: 403 })
    // The same flag off a partner host is still NOT_FOUND.
    await expect(
      x.partnerExtensionCaller(reqFor(u, null, { partnerSetupOnly: true }))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // Pending without the setup flag: NOT_FOUND.
    await expect(x.partnerExtensionCaller(reqFor(u))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('BUSY when Redis fails or is missing', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org)
    redis.down = true
    await expect(x.partnerExtensionCaller(reqFor(u))).rejects.toMatchObject({
      code: 'BUSY',
      statusCode: 503
    })
    await expect(x.partnerExtensionCaller(reqFor(u, fx.WS, { server: {} }))).rejects.toMatchObject({
      code: 'BUSY'
    })
  })
})

describe('visible', () => {
  it('only the items shared with the caller organisation, with their level; expired left out', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    const b = await fx.seedOrg(d, { item: '2' })
    const ua = await fx.seedMember(d, a)
    await fx.seedMember(d, b)
    const now = Date.now()
    await d('nivaro_partner_shares').insert([
      { collection: 'bids', item: '1', org_id: a, may: 'reply', source: 'code' },
      { collection: 'bids', item: '1', org_id: a, may: 'read', source: 'manual' },
      { collection: 'bids', item: '2', org_id: a, may: 'edit', source: 'code' },
      {
        collection: 'bids',
        item: '3',
        org_id: a,
        may: 'edit',
        source: 'code',
        expires_at: new Date(now - 1000)
      },
      { collection: 'bids', item: '4', org_id: b, may: 'edit', source: 'code' }
    ])
    const seen = await x.partnerExtensionVisible({
      userId: ua,
      collection: 'bids',
      items: ['1', '2', '3', '4', '99']
    })
    expect([...seen.entries()].sort()).toEqual([
      ['1', 'reply'],
      ['2', 'edit']
    ])
    // The caller object from caller() works the same.
    const c = await x.partnerExtensionCaller(reqFor(ua))
    expect(
      (await x.partnerExtensionVisible({ caller: c, collection: 'bids', items: ['2'] })).get('2')
    ).toBe('edit')
  })

  it('no view = empty; not a partner = NOT_FOUND; too many or bad items = INVALID', async () => {
    const a = await fx.seedOrg(d)
    const ua = await fx.seedMember(d, a)
    expect(
      (await x.partnerExtensionVisible({ userId: ua, collection: 'suppliers', items: ['1'] })).size
    ).toBe(0)
    await expect(
      x.partnerExtensionVisible({ userId: fx.STAFF_ID, collection: 'bids', items: ['1'] })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      x.partnerExtensionVisible({
        userId: ua,
        collection: 'bids',
        items: Array.from({ length: 501 }, (_, i) => String(i))
      })
    ).rejects.toMatchObject({ code: 'INVALID', statusCode: 400 })
    await expect(
      x.partnerExtensionVisible({ userId: ua, collection: 'bids; drop', items: [] })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      x.partnerExtensionVisible({
        caller: { userId: ua, orgId: fx.uid() },
        collection: 'bids',
        items: ['1']
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('members', () => {
  it("lists only the linked organisation's people; unknown organisation = []", async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    const b = await fx.seedOrg(d, { item: '2' })
    const ua = await fx.seedMember(d, a, { admin: true, email: 'a@acme.example' })
    const ub = await fx.seedMember(d, b, { email: 'b@globex.example' })
    const list = await x.partnerExtensionMembers({ orgItem: '1' })
    expect(list).toEqual([
      {
        userId: ua,
        email: 'a@acme.example',
        firstName: 'Pat',
        lastName: null,
        status: 'active',
        isOrgAdmin: true
      }
    ])
    expect(JSON.stringify(list)).not.toContain(ub)
    expect(await x.partnerExtensionMembers({ orgItem: '3' })).toEqual([])
  })

  it('the same linked item in two workspaces needs the workspace (INVALID without)', async () => {
    await fx.seedOrg(d, { item: '1' })
    const other = await fx.seedOrg(d, { item: '1', workspace: fx.WS_APP_ONLY })
    const u = await fx.seedMember(d, other)
    await expect(x.partnerExtensionMembers({ orgItem: '1' })).rejects.toMatchObject({
      code: 'INVALID'
    })
    const list = await x.partnerExtensionMembers({ orgItem: '1', workspace: fx.WS_APP_ONLY })
    expect(list.map((r) => r.userId)).toEqual([u])
  })
})

describe('organisation resolution (like partnerOrgIdForLinkedItem)', () => {
  it('a named workspace scopes the lookup; omitted resolves only when one workspace holds the item', async () => {
    const other = await fx.seedOrg(d, { item: '5', workspace: fx.WS_APP_ONLY })
    const u = await fx.seedMember(d, other)
    // Named: only that workspace.
    expect(await x.partnerExtensionMembers({ orgItem: '5', workspace: fx.WS })).toEqual([])
    expect(
      (await x.partnerExtensionMembers({ orgItem: '5', workspace: fx.WS_APP_ONLY })).map(
        (r) => r.userId
      )
    ).toEqual([u])
    // A workspace that is not a partner workspace finds nothing.
    expect(await x.partnerExtensionMembers({ orgItem: '5', workspace: fx.uid() })).toEqual([])
    expect(await x.partnerExtensionInvites({ orgItem: '5', workspace: fx.WS })).toEqual([])
    await expect(
      x.partnerExtensionInvite(app(), {
        orgItem: '5',
        workspace: fx.WS,
        email: 'a@acme.example',
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // Omitted: exactly one workspace holds an organisation for the item = that one.
    expect((await x.partnerExtensionMembers({ orgItem: '5' })).map((r) => r.userId)).toEqual([u])
    // Two workspaces hold one: INVALID for every lookup.
    await fx.seedOrg(d, { item: '5', workspace: fx.WS })
    await expect(x.partnerExtensionMembers({ orgItem: '5' })).rejects.toMatchObject({
      code: 'INVALID'
    })
    await expect(x.partnerExtensionInvites({ orgItem: '5' })).rejects.toMatchObject({
      code: 'INVALID'
    })
    await expect(
      x.partnerExtensionInvite(app(), { orgItem: '5', email: 'a@acme.example', by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'INVALID' })
  })
})

describe('share (code share)', () => {
  it('a new share tells the organisation; quiet: true does not; a repeat is silent', async () => {
    const org = await fx.seedOrg(d, { item: '1' })
    notified.mockClear()
    const one = await x.partnerExtensionShare(app(), 'efp-ops', {
      collection: 'bids',
      item: '1',
      orgItem: '1',
      workspace: fx.WS,
      may: 'reply'
    })
    expect(notified).toHaveBeenCalledTimes(1)
    expect(notified.mock.calls[0][1]).toBe(org)
    expect(notified.mock.calls[0][2]).toEqual({
      kind: 'share_added',
      collection: 'bids',
      item: '1'
    })
    await x.partnerExtensionShare(app(), 'efp-ops', {
      collection: 'bids',
      item: '1',
      orgItem: '1',
      workspace: fx.WS,
      may: 'reply'
    })
    expect(notified).toHaveBeenCalledTimes(1)
    const two = await x.partnerExtensionShare(app(), 'efp-ops', {
      collection: 'bids',
      item: '2',
      orgItem: '1',
      workspace: fx.WS,
      quiet: true
    })
    expect(notified).toHaveBeenCalledTimes(1)
    const rows = await d('nivaro_partner_shares').where({ org_id: org }).orderBy('id')
    expect(rows.map((r) => [r.id, r.item, r.may, r.source, r.source_ref])).toEqual([
      [one.id, '1', 'reply', 'code', 'ext:efp-ops'],
      [two.id, '2', 'read', 'code', 'ext:efp-ops']
    ])
  })
})

describe('touch', () => {
  type Heard = import('../../../services/partner/types.js').PartnerBusEvent

  it('counts the active organisations that see the record now, in the asked workspace', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    const b = await fx.seedOrg(d, { item: '2' })
    const off = await fx.seedOrg(d, { item: '3', status: 'disabled' })
    const late = await fx.seedOrg(d, { item: '4' })
    const other = await fx.seedOrg(d, { item: '5', workspace: fx.WS_APP_ONLY })
    await d('nivaro_partner_shares').insert([
      { collection: 'bids', item: '1', org_id: a, may: 'read', source: 'code' },
      { collection: 'bids', item: '1', org_id: a, may: 'reply', source: 'manual' },
      { collection: 'bids', item: '2', org_id: b, may: 'read', source: 'code' },
      { collection: 'bids', item: '1', org_id: off, may: 'read', source: 'code' },
      {
        collection: 'bids',
        item: '1',
        org_id: late,
        may: 'read',
        source: 'code',
        expires_at: new Date(Date.now() - 1000)
      },
      // Shared, but its workspace has no view of bids.
      { collection: 'bids', item: '1', org_id: other, may: 'read', source: 'code' }
    ])
    expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '1' })).toBe(1)
    expect(
      await x.partnerExtensionTouch(app(), {
        collection: 'bids',
        item: 1 as never,
        workspace: fx.WS
      })
    ).toBe(1)
    expect(
      await x.partnerExtensionTouch(app(), {
        collection: 'bids',
        item: '1',
        workspace: fx.WS_APP_ONLY
      })
    ).toBe(0)
    expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '3' })).toBe(0)
    // Let this test's pending sends go out before the next test listens.
    await new Promise((r) => setTimeout(r, x.PARTNER_TOUCH_COALESCE_MS + 100))
  })

  it('answers 0 and sends nothing for no view, an unknown record or bad input; never throws', async () => {
    const heard: Heard[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    try {
      const a = await fx.seedOrg(d, { item: '1' })
      await d('nivaro_partner_shares').insert({
        collection: 'suppliers',
        item: '1',
        org_id: a,
        may: 'read',
        source: 'code'
      })
      const warn = vi.fn()
      const log = { log: { warn } }
      expect(await x.partnerExtensionTouch(log, { collection: 'suppliers', item: '1' })).toBe(0)
      expect(await x.partnerExtensionTouch(log, { collection: 'bids', item: '99' })).toBe(0)
      expect(await x.partnerExtensionTouch(log, { collection: 'bids; drop', item: '1' })).toBe(0)
      expect(await x.partnerExtensionTouch(log, { collection: 'bids', item: '' })).toBe(0)
      expect(
        await x.partnerExtensionTouch(log, { collection: 'bids', item: '1', workspace: 'nope' })
      ).toBe(0)
      expect(await x.partnerExtensionTouch(log, null as never)).toBe(0)
      holder.db = null
      expect(await x.partnerExtensionTouch(log, { collection: 'bids', item: '1' })).toBe(0)
      holder.db = d
      await new Promise((r) => setTimeout(r, x.PARTNER_TOUCH_COALESCE_MS + 100))
      expect(heard).toEqual([])
    } finally {
      holder.db = d
      stop()
    }
  })

  const drainTouches = () => new Promise((r) => setTimeout(r, x.PARTNER_TOUCH_COALESCE_MS + 100))

  it('orgItem keeps the touch to that organisation (an older share elsewhere hears nothing)', async () => {
    const now = await fx.seedOrg(d, { item: '1' })
    const old = await fx.seedOrg(d, { item: '2' })
    await fx.seedOrg(d, { item: '3', status: 'disabled' })
    await d('nivaro_partner_shares').insert([
      { collection: 'bids', item: '3', org_id: now, may: 'read', source: 'code' },
      // The bid moved: the old organisation's share still stands.
      { collection: 'bids', item: '3', org_id: old, may: 'read', source: 'code' }
    ])
    const heard: Heard[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    try {
      expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '3' })).toBe(2)
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '3', orgItem: '1' })
      ).toBe(1)
      // Unknown, disabled, or an organisation that does not see it: 0.
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '3', orgItem: '77' })
      ).toBe(0)
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '3', orgItem: '3' })
      ).toBe(0)
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '4', orgItem: '1' })
      ).toBe(0)
      await drainTouches()
      expect(heard).toContainEqual({
        kind: 'record_changed',
        collection: 'bids',
        item: '3',
        touch: true,
        orgId: now
      })
      expect(heard.length).toBe(2)
    } finally {
      stop()
    }
  })

  it('minMay counts and targets only organisations at that level or above', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    const b = await fx.seedOrg(d, { item: '2' })
    await d('nivaro_partner_shares').insert([
      { collection: 'bids', item: '1', org_id: a, may: 'read', source: 'code' },
      { collection: 'bids', item: '1', org_id: b, may: 'reply', source: 'manual' }
    ])
    const heard: Heard[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    try {
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '1', minMay: 'reply' })
      ).toBe(1)
      expect(
        await x.partnerExtensionTouch(app(), { collection: 'bids', item: '1', minMay: 'edit' })
      ).toBe(0)
      expect(
        await x.partnerExtensionTouch(app(), {
          collection: 'bids',
          item: '1',
          minMay: 'x' as never
        })
      ).toBe(0)
      await drainTouches()
      expect(heard).toEqual([
        { kind: 'record_changed', collection: 'bids', item: '1', touch: true, minMay: 'reply' }
      ])
    } finally {
      stop()
    }
  })

  it('inside the window a repeat answers the same count without reading again', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    await d('nivaro_partner_shares').insert({
      collection: 'bids',
      item: '4',
      org_id: a,
      may: 'read',
      source: 'code'
    })
    expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '4' })).toBe(1)
    holder.db = null // any read now would fail and answer 0
    try {
      expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '4' })).toBe(1)
    } finally {
      holder.db = d
    }
    await drainTouches()
  })

  it('a child view without both owner and parent field shows the row to no one: 0', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    await d.schema.createTable('bid_lines', (t) => {
      t.increments('id').primary()
      t.integer('bid')
      t.integer('supplier')
    })
    await d('bid_lines').insert({ bid: 1, supplier: 1 })
    await d('nivaro_partner_collections').insert({
      workspace_id: fx.WS,
      collection: 'bid_lines',
      readable_fields: JSON.stringify(['bid']),
      writable_fields: JSON.stringify([]),
      filterable_fields: JSON.stringify([]),
      parent_field: 'bid'
    })
    await d('nivaro_partner_shares').insert({
      collection: 'bid_lines',
      item: '1',
      org_id: a,
      may: 'read',
      source: 'code'
    })
    forgetPartnerConfig()
    // The wall agrees: no organisation sees such a row.
    const caller = { userId: '', orgId: a, orgItemId: '1', workspaceId: fx.WS, isOrgAdmin: false }
    const { partnerMayOn } = await import('../../../services/partner/wall.js')
    expect(await partnerMayOn(caller, 'bid_lines', '1')).toBeNull()
    expect(await x.partnerExtensionTouch(app(), { collection: 'bid_lines', item: '1' })).toBe(0)
  })

  it('a burst of touches of one record is one bus event, ids only, marked touch', async () => {
    const a = await fx.seedOrg(d, { item: '1' })
    await d('nivaro_partner_shares').insert({
      collection: 'bids',
      item: '2',
      org_id: a,
      may: 'read',
      source: 'code'
    })
    const heard: Heard[] = []
    const stop = onPartnerEvent((e) => heard.push(e))
    try {
      for (let i = 0; i < 4; i++)
        expect(await x.partnerExtensionTouch(app(), { collection: 'bids', item: '2' })).toBe(1)
      expect(heard).toEqual([]) // sent at the end of the window, not per touch
      await new Promise((r) => setTimeout(r, x.PARTNER_TOUCH_COALESCE_MS + 100))
      expect(heard).toEqual([
        { kind: 'record_changed', collection: 'bids', item: '2', touch: true }
      ])
      // The next window sends again.
      await x.partnerExtensionTouch(app(), { collection: 'bids', item: '2', workspace: fx.WS })
      await new Promise((r) => setTimeout(r, x.PARTNER_TOUCH_COALESCE_MS + 100))
      expect(heard.at(-1)).toEqual({
        kind: 'record_changed',
        collection: 'bids',
        item: '2',
        touch: true,
        workspace: fx.WS
      })
      expect(heard.length).toBe(2)
    } finally {
      stop()
    }
  })
})

describe('staff calls', () => {
  it('refuse a userId that is not a partner member (NOT_FOUND)', async () => {
    const stranger = fx.uid()
    for (const userId of [fx.STAFF_ID, stranger, 'not-a-uuid']) {
      await expect(
        x.partnerExtensionSetMemberStatus(app(), { userId, status: 'disabled', by: fx.STAFF_ID })
      ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
      await expect(
        x.partnerExtensionSetOrgAdmin({ userId, isOrgAdmin: true, by: fx.STAFF_ID })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        x.partnerExtensionResetFactor(app(), { userId, by: fx.STAFF_ID })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    // Staff's own row is untouched.
    expect((await d('nivaro_users').where({ id: fx.STAFF_ID }).first()).status).toBe('active')
  })

  it('`by` must be an existing, active, non-partner user (NOT_ALLOWED); a bad input is INVALID', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org)
    const inactive = fx.uid()
    await d('nivaro_users').insert({
      id: inactive,
      email: 'gone@internal.example',
      role: fx.STAFF_ROLE,
      status: 'suspended'
    })
    for (const by of [u, inactive, fx.uid(), 'not-a-uuid', ''])
      await expect(
        x.partnerExtensionSetOrgAdmin({ userId: u, isOrgAdmin: true, by })
      ).rejects.toMatchObject({ code: 'NOT_ALLOWED', statusCode: 403 })
    await expect(
      x.partnerExtensionEnsureOrg({ orgItem: '1', workspace: fx.WS, name: 'A', by: inactive })
    ).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    expect(
      (await d('nivaro_partner_members').where({ user_id: u }).first()).is_org_admin
    ).toBeFalsy()
    await expect(
      x.partnerExtensionSetMemberStatus(app(), {
        userId: u,
        status: 'gone' as never,
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      x.partnerExtensionRevokeInvite({ id: 'x' as never, by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('disable, org admin and factor reset go through the membership service', async () => {
    const org = await fx.seedOrg(d)
    const u = await fx.seedMember(d, org)
    await x.partnerExtensionSetOrgAdmin({ userId: u, isOrgAdmin: true, by: fx.STAFF_ID })
    expect(
      (
        await x.partnerExtensionMembers({
          orgItem: String((await d('nivaro_partner_orgs').where({ id: org }).first()).linked_item)
        })
      )[0].isOrgAdmin
    ).toBe(true)
    await x.partnerExtensionSetMemberStatus(app(), {
      userId: u,
      status: 'disabled',
      by: fx.STAFF_ID
    })
    expect((await d('nivaro_partner_members').where({ user_id: u }).first()).status).toBe(
      'disabled'
    )
    expect(endSessions).toHaveBeenCalledWith(redis, u)
    endSessions.mockClear()
    await x.partnerExtensionResetFactor(app(), { userId: u, by: fx.STAFF_ID })
    expect(endSessions).toHaveBeenCalledWith(redis, u)
    expect((await d('nivaro_users').where({ id: u }).first()).totp_enabled).toBeFalsy()
  })

  it('ensureOrg: workspace rule, made once, then answered as it is', async () => {
    // Both fixture workspaces use `suppliers`: without a workspace that is ambiguous.
    await expect(
      x.partnerExtensionEnsureOrg({ orgItem: '2', name: 'Globex', by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'INVALID' })
    const made = await x.partnerExtensionEnsureOrg({
      orgItem: '2',
      workspace: fx.WS,
      name: 'Globex',
      emailDomains: ['globex.example'],
      by: fx.STAFF_ID
    })
    expect(made.created).toBe(true)
    // Answered as it is, even with another name; still named workspace only.
    expect(
      await x.partnerExtensionEnsureOrg({
        orgItem: '2',
        workspace: fx.WS,
        name: 'Other',
        by: fx.STAFF_ID
      })
    ).toEqual({ orgId: made.orgId, created: false })
    // Linked in exactly one workspace, but two partner workspaces exist: still INVALID.
    await expect(
      x.partnerExtensionEnsureOrg({ orgItem: '2', name: 'Other', by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'INVALID' })
    // A workspace that is not a partner workspace.
    await expect(
      x.partnerExtensionEnsureOrg({
        orgItem: '2',
        workspace: fx.uid(),
        name: 'Other',
        by: fx.STAFF_ID
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await d('nivaro_partner_orgs').where({ id: made.orgId }).first()).name).toBe('Globex')
    await expect(
      x.partnerExtensionEnsureOrg({ orgItem: '999', workspace: fx.WS, name: 'X', by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('invite, list (never the code), approve-not-waiting, revoke', async () => {
    const org = await fx.seedOrg(d, { item: '1' })
    const out = await x.partnerExtensionInvite(app(), {
      orgItem: '1',
      email: 'New@Acme.example',
      by: fx.STAFF_ID
    })
    expect(out).toEqual({ inviteId: expect.any(Number), needsStaffApproval: false })
    const list = await x.partnerExtensionInvites({ orgItem: '1' })
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: out.inviteId, email: 'new@acme.example', status: 'open' })
    expect(Object.keys(list[0]).sort()).toEqual(
      ['createdAt', 'email', 'expiresAt', 'id', 'invitedBy', 'status'].sort()
    )
    expect(JSON.stringify(list)).not.toMatch(/code|hash/)
    await expect(
      x.partnerExtensionApproveInvite(app(), { id: out.inviteId, by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'PARTNER_INVITE_NOT_WAITING', statusCode: 409 })
    await x.partnerExtensionRevokeInvite({ id: out.inviteId, by: fx.STAFF_ID })
    expect((await x.partnerExtensionInvites({ orgItem: '1' }))[0].status).toBe('revoked')
    await expect(
      x.partnerExtensionRevokeInvite({ id: 98765, by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      x.partnerExtensionInvite(app(), { orgItem: '77', email: 'a@acme.example', by: fx.STAFF_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(org).toBeTruthy()
  })
})
