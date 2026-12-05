import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner wall (services/partner/wall.ts): an outside organisation's people see only the
// records shared with their organisation — by the view's sharing field (M2O or M2M to the org
// collection), by an unexpired share row, or (child rows) their own rows under a visible parent.
// Fixture: suppliers (the org collection), quotes (M2O `supplier`, M2M `invited` through
// quote_invites), replies (child rows: `owner_supplier`, `quote`), orgs A and B.

const state = vi.hoisted(() => ({
  db: null as unknown,
  callers: new Map<string, unknown>(),
  accountStates: new Map<string, unknown>(),
  callerThrows: false
}))

vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

vi.mock('../../../services/partner/membership.js', () => ({
  registerCorePartnerAccounts: () => {},
  partnerCallerOf: vi.fn(async (userId: string) => {
    if (state.callerThrows) throw new Error('database busy')
    return state.callers.get(userId) ?? null
  })
}))

vi.mock('../../../services/partner-accounts.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/partner-accounts.js')>()
  return {
    ...real,
    partnerAccountState: vi.fn(async (userId: string) =>
      state.accountStates.has(userId) ? state.accountStates.get(userId) : null
    )
  }
})

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const cfg = await import('../../../services/partner/config.js')
const wall = await import('../../../services/partner/wall.js')
const membership = await import('../../../services/partner/membership.js')
const accounts = await import('../../../services/partner-accounts.js')

sqliteCompat()

const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
const ROLE = 'dddddddd-4444-4444-8444-444444444444'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const CALLER_A = {
  userId: 'user-a',
  orgId: ORG_A,
  orgItemId: 'sup-a',
  workspaceId: WS,
  isOrgAdmin: false
}
const CALLER_B = {
  userId: 'user-b',
  orgId: ORG_B,
  orgItemId: 'sup-b',
  workspaceId: WS,
  isOrgAdmin: false
}
const USER_A = { id: 'user-a' }
const USER_B = { id: 'user-b' }
const STAFF = { id: 'staff-1' }

let d: Knex

beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await up(d)
  await d.schema.createTable('nivaro_relations', (t) => {
    t.increments('id').primary()
    t.string('many_collection', 64)
    t.string('many_field', 64)
    t.string('one_collection', 64).nullable()
    t.string('one_field', 64).nullable()
    t.string('junction_field', 64).nullable()
    t.text('one_allowed_collections').nullable()
  })
  await d.schema.createTable('suppliers', (t) => {
    t.string('id', 36).primary()
    t.string('name', 100)
  })
  await d.schema.createTable('other_orgs', (t) => {
    t.string('id', 36).primary()
  })
  await d.schema.createTable('quotes', (t) => {
    t.increments('id').primary()
    t.string('title', 100)
    t.string('supplier', 36).nullable()
    t.string('secret', 100).nullable()
  })
  await d.schema.createTable('quote_invites', (t) => {
    t.increments('id').primary()
    t.integer('quotes_id')
    t.string('suppliers_id', 36)
  })
  await d.schema.createTable('replies', (t) => {
    t.increments('id').primary()
    t.string('owner_supplier', 36).nullable()
    t.integer('quote').nullable()
    t.string('body', 200).nullable()
  })
  await d.schema.createTable('notes', (t) => {
    t.increments('id').primary()
    t.string('body', 200)
  })

  await d('nivaro_workspaces').insert({ id: WS, name: 'Suppliers', kind: 'partner' })
  await d('nivaro_partner_workspaces').insert({
    workspace_id: WS,
    org_collection: 'suppliers',
    partner_role: ROLE
  })
  await d('nivaro_partner_orgs').insert([
    { id: ORG_A, workspace_id: WS, linked_item: 'sup-a', name: 'Org A', status: 'active' },
    { id: ORG_B, workspace_id: WS, linked_item: 'sup-b', name: 'Org B', status: 'active' }
  ])
  await d('suppliers').insert([
    { id: 'sup-a', name: 'A' },
    { id: 'sup-b', name: 'B' }
  ])
  // 1: M2O names A; 2: M2O names B; 3: nobody (A invited via M2M); 4: nobody.
  await d('quotes').insert([
    { id: 1, title: 'q1', supplier: 'sup-a' },
    { id: 2, title: 'q2', supplier: 'sup-b' },
    { id: 3, title: 'q3', supplier: null },
    { id: 4, title: 'q4', supplier: null }
  ])
  await d('quote_invites').insert({ quotes_id: 3, suppliers_id: 'sup-a' })
  // r1: A on q1 (shared with A); r2: B on q2; r3: A on q4 (q4 not shared with A).
  await d('replies').insert([
    { id: 1, owner_supplier: 'sup-a', quote: 1, body: 'r1' },
    { id: 2, owner_supplier: 'sup-b', quote: 2, body: 'r2' },
    { id: 3, owner_supplier: 'sup-a', quote: 4, body: 'r3' }
  ])
})

afterAll(async () => {
  await d.destroy()
})

async function resetRelations() {
  await d('nivaro_relations').delete()
  await d('nivaro_relations').insert([
    { many_collection: 'quotes', many_field: 'supplier', one_collection: 'suppliers' },
    {
      many_collection: 'quote_invites',
      many_field: 'quotes_id',
      one_collection: 'quotes',
      one_field: 'invited',
      junction_field: 'suppliers_id'
    },
    {
      many_collection: 'quote_invites',
      many_field: 'suppliers_id',
      one_collection: 'suppliers',
      junction_field: 'quotes_id'
    },
    { many_collection: 'replies', many_field: 'owner_supplier', one_collection: 'suppliers' },
    { many_collection: 'replies', many_field: 'quote', one_collection: 'quotes' }
  ])
}

async function setViews(quotes: Record<string, unknown> = {}) {
  await d('nivaro_partner_collections').delete()
  await d('nivaro_partner_collections').insert([
    {
      workspace_id: WS,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title', 'supplier']),
      writable_fields: JSON.stringify(['title']),
      filterable_fields: JSON.stringify(['title']),
      may_create: false,
      share_field: 'supplier',
      share_field_may: 'read',
      owner_field: null,
      parent_field: null,
      ...quotes
    },
    {
      workspace_id: WS,
      collection: 'replies',
      readable_fields: JSON.stringify(['body', 'quote']),
      writable_fields: JSON.stringify(['body']),
      filterable_fields: JSON.stringify([]),
      may_create: true,
      share_field: null,
      share_field_may: 'read',
      owner_field: 'owner_supplier',
      parent_field: 'quote'
    }
  ])
  cfg.forgetPartnerConfig()
}

async function share(item: number, org: string, may: string, expiresAt: Date | null = null) {
  await d('nivaro_partner_shares').insert({
    collection: 'quotes',
    item: String(item),
    org_id: org,
    may,
    source: `m${item}${may}`,
    expires_at: expiresAt
  })
}

/** The ids `user` gets from `collection` behind the wall for `action`. */
async function visible(
  collection: string,
  user: { id: string },
  action: 'read' | 'update' | 'delete' = 'read'
): Promise<number[]> {
  const q = d(collection).select(`${collection}.id`).orderBy(`${collection}.id`)
  await wall.applyPartnerWall(q, collection, user, action)
  return (await q).map((r: { id: number }) => Number(r.id))
}

beforeEach(async () => {
  state.callers.clear()
  state.accountStates.clear()
  state.callerThrows = false
  state.callers.set('user-a', CALLER_A)
  state.callers.set('user-b', CALLER_B)
  state.accountStates.set('user-a', 'active')
  state.accountStates.set('user-b', 'active')
  vi.mocked(membership.partnerCallerOf).mockClear()
  vi.mocked(accounts.partnerAccountState).mockClear()
  await d('nivaro_partner_shares').delete()
  await resetRelations()
  await setViews()
})

describe('partnerWallOf', () => {
  it('a person who is not a partner account is internal', async () => {
    expect(await wall.partnerWallOf(STAFF)).toEqual({ kind: 'internal' })
    expect(await wall.partnerWallOf(null)).toEqual({ kind: 'internal' })
    expect(accounts.partnerAccountState).toHaveBeenCalledWith('staff-1', { onError: 'stale' })
  })

  it('an active partner with a caller in a configured workspace is a partner', async () => {
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'partner', caller: CALLER_A })
  })

  it("account verdict 'unknown' = deny", async () => {
    state.accountStates.set('user-a', 'unknown')
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
    expect(await visible('quotes', USER_A)).toEqual([])
  })

  it('a disabled or pending account = deny', async () => {
    state.accountStates.set('user-a', 'disabled')
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
    state.accountStates.set('user-a', 'pending')
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
  })

  it('caller lookup throws = deny; no caller = deny', async () => {
    state.callerThrows = true
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
    expect(await visible('quotes', USER_A)).toEqual([])
    state.callerThrows = false
    state.callers.delete('user-a')
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
  })

  it('a caller whose workspace is not configured = deny', async () => {
    state.callers.set('user-a', {
      ...CALLER_A,
      workspaceId: 'ffffffff-0000-4000-8000-000000000000'
    })
    expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
  })

  it('a failed config read = deny', async () => {
    await cfg.partnerConfig() // presence cached: the next read fails on the moved table
    cfg.forgetPartnerConfig()
    await cfg.partnerTablesPresent()
    await d.schema.renameTable('nivaro_partner_hosts', 'hosts_away')
    try {
      expect(await wall.partnerWallOf(USER_A)).toEqual({ kind: 'deny' })
    } finally {
      await d.schema.renameTable('hosts_away', 'nivaro_partner_hosts')
      cfg.forgetPartnerConfig()
    }
  })

  it('preview users are never memoised: two orgs in one request each get their own', async () => {
    const req = {}
    const a = await wall.partnerPreviewUser(ORG_A)
    const b = await wall.partnerPreviewUser(ORG_B)
    const wa = await wall.partnerWallOf(a, req)
    const wb = await wall.partnerWallOf(b, req)
    expect(wa.kind === 'partner' && wa.caller.orgId).toBe(ORG_A)
    expect(wb.kind === 'partner' && wb.caller.orgId).toBe(ORG_B)
    // A copy of a preview user in the same request is still denied, not handed a cached caller.
    expect(await wall.partnerWallOf({ ...a }, req)).toEqual({ kind: 'deny' })
  })

  it('is memoised per request object', async () => {
    const req = {}
    await wall.partnerWallOf(USER_A, req)
    await wall.partnerWallOf(USER_A, req)
    expect(membership.partnerCallerOf).toHaveBeenCalledTimes(1)
    await wall.partnerWallOf(USER_A, {})
    expect(membership.partnerCallerOf).toHaveBeenCalledTimes(2)
  })
})

describe('applyPartnerWall — shared collection', () => {
  it('internal caller: no predicate added (SQL unchanged)', async () => {
    const q = d('quotes').select('id')
    const before = q.toSQL().sql
    await wall.applyPartnerWall(q, 'quotes', STAFF, 'read')
    expect(q.toSQL().sql).toBe(before)
    expect((await q).length).toBe(4)
  })

  it('M2O share field: A sees the quote naming A, B the one naming B', async () => {
    expect(await visible('quotes', USER_A)).toEqual([1])
    expect(await visible('quotes', USER_B)).toEqual([2])
  })

  it('M2M share field: the junction row for A shows the quote to A only', async () => {
    await setViews({ share_field: 'invited' })
    expect(await visible('quotes', USER_A)).toEqual([3])
    expect(await visible('quotes', USER_B)).toEqual([])
  })

  it('a manual share row shows the record; an expired one does not', async () => {
    await share(2, ORG_A, 'read')
    await share(4, ORG_A, 'read', new Date(Date.now() - 60_000))
    await share(3, ORG_A, 'read', new Date(Date.now() + 3_600_000))
    expect(await visible('quotes', USER_A)).toEqual([1, 2, 3])
    expect(await visible('quotes', USER_B)).toEqual([2])
  })

  it('no view for the collection = nothing', async () => {
    expect(await visible('notes', USER_A)).toEqual([])
    expect(await visible('suppliers', USER_A)).toEqual([])
  })

  it('M2O share field retargeted to another collection = that branch shows nothing', async () => {
    await d('nivaro_relations')
      .where({ many_collection: 'quotes', many_field: 'supplier' })
      .update({ one_collection: 'other_orgs' })
    expect(await visible('quotes', USER_A)).toEqual([])
    await share(2, ORG_A, 'read')
    expect(await visible('quotes', USER_A)).toEqual([2])
  })

  it('M2M share field retargeted to another collection = nothing', async () => {
    await setViews({ share_field: 'invited' })
    await d('nivaro_relations')
      .where({ many_collection: 'quote_invites', many_field: 'suppliers_id' })
      .update({ one_collection: 'other_orgs' })
    expect(await visible('quotes', USER_A)).toEqual([])
  })

  it('a share field that is neither a column nor a relation = nothing from that branch', async () => {
    await setViews({ share_field: 'gone_field' })
    expect(await visible('quotes', USER_A)).toEqual([])
  })

  it('update: a read share refuses, an edit share allows; field share follows share_field_may', async () => {
    await share(2, ORG_A, 'read')
    await share(4, ORG_A, 'edit')
    expect(await visible('quotes', USER_A, 'update')).toEqual([4])
    await setViews({ share_field_may: 'edit' })
    expect(await visible('quotes', USER_A, 'update')).toEqual([1, 4])
  })

  it('delete: always nothing for partners', async () => {
    await share(4, ORG_A, 'edit')
    await setViews({ share_field_may: 'edit' })
    expect(await visible('quotes', USER_A, 'delete')).toEqual([])
    expect(await visible('replies', USER_A, 'delete')).toEqual([])
  })

  it('never interpolates a value: the org ids ride as bindings', async () => {
    const built = await wall.partnerWallSql(CALLER_A, 'quotes', '"quotes"."id"', 'read')
    expect(built.sql).not.toContain('sup-a')
    expect(built.sql).not.toContain(ORG_A)
    expect(built.bindings).toContain('sup-a')
    expect(built.bindings).toContain(ORG_A)
  })

  it('a bare id expression = 1=0 (it would bind to the inner table of the EXISTS)', async () => {
    await share(1, ORG_A, 'read') // share row id 1, item '1': a bare id would match every quote
    for (const bare of ['"id"', 'id', '[id]', '`id`'])
      expect(await wall.partnerWallSql(CALLER_A, 'quotes', bare, 'read')).toEqual({
        sql: '1=0',
        bindings: []
      })
    const q = d('quotes').select('id')
    await wall.applyPartnerWall(q, 'quotes', USER_A, 'read', { idExpr: '"id"' })
    expect(await q).toEqual([])
  })

  it('an aliased, qualified id expression works', async () => {
    await share(2, ORG_A, 'read')
    for (const idExpr of ['t."id"', '"t"."id"', 't.id']) {
      const q = d('quotes as t').select('t.id').orderBy('t.id')
      await wall.applyPartnerWall(q, 'quotes', USER_A, 'read', { idExpr })
      expect((await q).map((r: { id: number }) => r.id)).toEqual([1, 2])
    }
  })

  it('partnerIdQualifier: qualified ids in each dialect quoting pass, anything else is refused', () => {
    const k = (client: string) => ({ client: { config: { client } } }) as unknown as Knex
    const cases: Array<[string, string, string | null]> = [
      ['pg', '"t"."id"', '"t"'],
      ['pg', 't."id"', 't'],
      ['pg', 't.id', 't'],
      ['pg', '"id"', null],
      ['pg', '`t`.`id`', null],
      ['mysql', '`t`.`id`', '`t`'],
      ['mysql', 't.`id`', 't'],
      ['mysql', '"t"."id"', null],
      ['mssql', '[t].[id]', '[t]'],
      ['mssql', 't.[id]', 't'],
      ['mssql', '[id]', null],
      ['mssql', '[t"].[id]', null],
      ['better-sqlite3', '"quotes"."id"', '"quotes"'],
      ['better-sqlite3', 'id', null],
      ['better-sqlite3', 'a.b.id', null],
      ['better-sqlite3', 'x) OR 1=1 --.id', null],
      ['better-sqlite3', '.id', null]
    ]
    for (const [client, idExpr, want] of cases)
      expect([client, idExpr, wall.partnerIdQualifier(idExpr, k(client))]).toEqual([
        client,
        idExpr,
        want
      ])
  })

  it('a missing junction table = the M2M branch is 1=0', async () => {
    await setViews({ share_field: 'invited' })
    await d('nivaro_relations')
      .where({ many_collection: 'quote_invites' })
      .update({ many_collection: 'gone_invites' })
    expect(await visible('quotes', USER_A)).toEqual([])
    await share(4, ORG_A, 'read')
    expect(await visible('quotes', USER_A)).toEqual([4])
  })

  it('config field names in another letter case emit the live column spelling', async () => {
    await setViews({ share_field: 'SUPPLIER' })
    const built = await wall.partnerWallSql(CALLER_A, 'quotes', '"quotes"."id"', 'read')
    expect(built.sql).toContain('"quotes"."supplier"')
    expect(built.sql).not.toContain('SUPPLIER')
    expect(await visible('quotes', USER_A)).toEqual([1])
  })

  it('an unusable collection name or id expression = 1=0', async () => {
    expect((await wall.partnerWallSql(CALLER_A, 'quotes; drop', '"id"', 'read')).sql).toBe('1=0')
    expect((await wall.partnerWallSql(CALLER_A, 'quotes', 'whatever()', 'read')).sql).toBe('1=0')
  })

  it("a qualifier that names one of the wall's own inner aliases (pw_*) is refused = 1=0", async () => {
    // pw_s / pw_j / pw_p / pw_r are the wall's subquery aliases: an outer qualifier with the same
    // name would bind to the INNER table inside EXISTS, so the wall would compare a row to itself.
    const k = (client: string) => ({ client: { config: { client } } }) as unknown as Knex
    const cases: Array<[string, string]> = [
      ['pg', 'pw_s.id'],
      ['pg', '"pw_j"."id"'],
      ['pg', 'pw_p."id"'],
      ['pg', 'PW_R.id'],
      ['pg', '"Pw_S"."id"'],
      ['pg', 'pw_anything.id'],
      ['mysql', '`pw_s`.`id`'],
      ['mssql', '[pw_r].[id]'],
      ['better-sqlite3', '"pw_p"."id"']
    ]
    for (const [client, idExpr] of cases)
      expect([client, idExpr, wall.partnerIdQualifier(idExpr, k(client))]).toEqual([
        client,
        idExpr,
        null
      ])
    // A near miss that is not the prefix still passes.
    expect(wall.partnerIdQualifier('pws.id', k('pg'))).toBe('pws')
    expect(wall.partnerIdQualifier('"xpw_s"."id"', k('pg'))).toBe('"xpw_s"')
    for (const idExpr of ['pw_s.id', 'pw_r.id', '"pw_p"."id"', 'pw_j.id'])
      for (const action of ['read', 'update'] as const)
        expect((await wall.partnerWallSql(CALLER_A, 'quotes', idExpr, action)).sql).toBe('1=0')
    expect((await wall.partnerWallSql(CALLER_A, 'replies', 'pw_p.id', 'read')).sql).toBe('1=0')
  })
})

describe('applyPartnerWall — child collection', () => {
  it('A sees only its own replies, and none under a quote not shared with A', async () => {
    expect(await visible('replies', USER_A)).toEqual([1])
    expect(await visible('replies', USER_B)).toEqual([2])
    await share(4, ORG_A, 'read')
    expect(await visible('replies', USER_A)).toEqual([1, 3])
  })

  it('update: own replies under a visible parent are editable', async () => {
    expect(await visible('replies', USER_A, 'update')).toEqual([1])
  })

  it('a parent that is itself a child collection = nothing', async () => {
    await d('nivaro_partner_collections')
      .where({ collection: 'quotes' })
      .update({ owner_field: 'supplier', parent_field: 'supplier' })
    cfg.forgetPartnerConfig()
    expect(await visible('replies', USER_A)).toEqual([])
  })

  it('an owner field that no longer points at the org collection = nothing', async () => {
    await d('nivaro_relations')
      .where({ many_collection: 'replies', many_field: 'owner_supplier' })
      .update({ one_collection: 'other_orgs' })
    expect(await visible('replies', USER_A)).toEqual([])
  })

  it('a parent collection with no view = nothing', async () => {
    await d('nivaro_partner_collections').where({ collection: 'quotes' }).delete()
    cfg.forgetPartnerConfig()
    expect(await visible('replies', USER_A)).toEqual([])
  })
})

describe('partnerMayOn', () => {
  it('answers edit / reply / read / null', async () => {
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', 1)).toBe('read')
    await share(1, ORG_A, 'reply')
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', 1)).toBe('reply')
    await share(4, ORG_A, 'edit')
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', '4')).toBe('edit')
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', 2)).toBeNull()
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', 999)).toBeNull()
    await share(3, ORG_A, 'edit', new Date(Date.now() - 1000))
    expect(await wall.partnerMayOn(CALLER_A, 'quotes', 3)).toBeNull()
  })

  it('own child row = edit; another org child row or one under a hidden parent = null', async () => {
    expect(await wall.partnerMayOn(CALLER_A, 'replies', 1)).toBe('edit')
    expect(await wall.partnerMayOn(CALLER_A, 'replies', 2)).toBeNull()
    expect(await wall.partnerMayOn(CALLER_A, 'replies', 3)).toBeNull()
  })

  it('no view = null', async () => {
    expect(await wall.partnerMayOn(CALLER_A, 'notes', 1)).toBeNull()
  })
})

describe('partnerMayOnMany (one query for a list)', () => {
  it('field (M2O and M2M), share rows (best level wins), expired left out, keyed as asked', async () => {
    await share(1, ORG_A, 'reply')
    await share(4, ORG_A, 'edit')
    await share(2, ORG_B, 'edit')
    await share(3, ORG_A, 'edit', new Date(Date.now() - 1000))
    const got = await wall.partnerMayOnMany(CALLER_A, 'quotes', ['1', 2, '3', '4', '999', '1'])
    // 1: field (read) + reply share = reply; 2: another org's; 3: invited by M2M only when the
    // view's field is the M2M (it is the M2O here), its share expired; 4: edit share.
    expect([...got.entries()].sort()).toEqual([
      ['1', 'reply'],
      ['4', 'edit']
    ])
    await setViews({ share_field: 'invited', share_field_may: 'reply' })
    const m2m = await wall.partnerMayOnMany(CALLER_A, 'quotes', ['1', '3'])
    expect([...m2m.entries()].sort()).toEqual([
      ['1', 'reply'],
      ['3', 'reply']
    ])
  })

  it('child rows: own rows under a visible parent = edit', async () => {
    const got = await wall.partnerMayOnMany(CALLER_A, 'replies', [1, 2, 3])
    expect([...got.entries()]).toEqual([['1', 'edit']])
  })

  it('no view, no ids, too many ids or a broken caller = empty', async () => {
    expect((await wall.partnerMayOnMany(CALLER_A, 'notes', ['1'])).size).toBe(0)
    expect((await wall.partnerMayOnMany(CALLER_A, 'quotes', [])).size).toBe(0)
    const many = Array.from({ length: wall.PARTNER_MAY_MANY_MAX + 1 }, (_, i) => String(i + 1))
    expect((await wall.partnerMayOnMany(CALLER_A, 'quotes', many)).size).toBe(0)
    expect(
      (await wall.partnerMayOnMany({ ...CALLER_A, orgItemId: '' }, 'quotes', ['1'])).size
    ).toBe(0)
  })

  it('agrees with partnerMayOn row by row', async () => {
    await share(1, ORG_A, 'edit')
    await share(3, ORG_A, 'read')
    const ids = [1, 2, 3, 4]
    const many = await wall.partnerMayOnMany(CALLER_A, 'quotes', ids)
    for (const id of ids)
      expect(many.get(String(id)) ?? null).toBe(await wall.partnerMayOn(CALLER_A, 'quotes', id))
  })
})

describe('preview users', () => {
  it('a preview user answers its stored caller without any lookup', async () => {
    const user = await wall.partnerPreviewUser(ORG_A)
    expect(user.id).toBe(wall.PARTNER_PREVIEW_USER_ID)
    expect(user.id).toBe('00000000-0000-4000-8000-0000000000ae')
    expect(user.role).toBe(ROLE)
    expect(wall.isPartnerPreviewUser(user)).toBe(true)
    const w = await wall.partnerWallOf(user)
    expect(w).toEqual({
      kind: 'partner',
      caller: {
        userId: wall.PARTNER_PREVIEW_USER_ID,
        orgId: ORG_A,
        orgItemId: 'sup-a',
        workspaceId: WS,
        isOrgAdmin: false
      }
    })
    expect(accounts.partnerAccountState).not.toHaveBeenCalled()
    expect(membership.partnerCallerOf).not.toHaveBeenCalled()
    expect(await visible('quotes', user)).toEqual([1])
  })

  it('a copy of a preview user (not registered) is denied, never internal', async () => {
    const user = await wall.partnerPreviewUser(ORG_A)
    const copy = { ...user }
    expect(wall.isPartnerPreviewUser(copy)).toBe(false)
    expect(await wall.partnerWallOf(copy)).toEqual({ kind: 'deny' })
    expect(await wall.partnerWallOf({ id: wall.PARTNER_PREVIEW_USER_ID })).toEqual({
      kind: 'deny'
    })
  })

  it('an unknown organisation = refused', async () => {
    await expect(
      wall.partnerPreviewUser('99999999-0000-4000-8000-000000000000')
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('partnerFieldShareOrgs (staff shares panel)', () => {
  it('M2O share field: the organisation the field names, with the view may; none when empty', async () => {
    await setViews({ share_field_may: 'reply' })
    expect(await wall.partnerFieldShareOrgs('quotes', '1')).toEqual([
      { orgId: ORG_A, orgName: 'Org A', workspaceId: WS, may: 'reply', field: 'supplier' }
    ])
    expect(await wall.partnerFieldShareOrgs('quotes', 2)).toEqual([
      { orgId: ORG_B, orgName: 'Org B', workspaceId: WS, may: 'reply', field: 'supplier' }
    ])
    expect(await wall.partnerFieldShareOrgs('quotes', '3')).toEqual([])
    expect(await wall.partnerFieldShareOrgs('quotes', '999')).toEqual([])
  })

  it('M2M share field: every organisation a junction row pairs the record with', async () => {
    await setViews({ share_field: 'invited' })
    await d('quote_invites').insert({ quotes_id: 3, suppliers_id: 'sup-b' })
    try {
      const got = await wall.partnerFieldShareOrgs('quotes', '3')
      expect(got.map((o) => o.orgId).sort()).toEqual([ORG_A, ORG_B].sort())
      for (const o of got) expect(o).toMatchObject({ may: 'read', field: 'invited' })
      expect(await wall.partnerFieldShareOrgs('quotes', '1')).toEqual([])
    } finally {
      await d('quote_invites').where({ quotes_id: 3, suppliers_id: 'sup-b' }).delete()
    }
  })

  it('a disabled organisation is not listed', async () => {
    await d('nivaro_partner_orgs').where({ id: ORG_A }).update({ status: 'disabled' })
    try {
      expect(await wall.partnerFieldShareOrgs('quotes', '1')).toEqual([])
    } finally {
      await d('nivaro_partner_orgs').where({ id: ORG_A }).update({ status: 'active' })
    }
  })

  it('the record id is read the way the database prints it (a uuid typed in another case)', async () => {
    const DOC = 'd0c00000-0000-4000-8000-00000000abcd'
    if (!(await d.schema.hasTable('docs')))
      await d.schema.createTable('docs', (t) => {
        t.string('id', 36).primary()
        t.string('supplier', 36).nullable()
      })
    await d('docs').insert({ id: DOC, supplier: 'sup-a' })
    await d('nivaro_relations').insert({
      many_collection: 'docs',
      many_field: 'supplier',
      one_collection: 'suppliers'
    })
    await d('nivaro_partner_collections').insert({
      workspace_id: WS,
      collection: 'docs',
      readable_fields: JSON.stringify(['supplier']),
      writable_fields: JSON.stringify([]),
      filterable_fields: JSON.stringify([]),
      may_create: false,
      share_field: 'supplier',
      share_field_may: 'read',
      owner_field: null,
      parent_field: null
    })
    cfg.forgetPartnerConfig()
    try {
      const got = await wall.partnerFieldShareOrgs('docs', DOC.toUpperCase())
      expect(got.map((o) => o.orgId)).toEqual([ORG_A])
    } finally {
      await d('docs').delete()
    }
  })

  it('fails closed: no view, a child view, a retargeted relation or a bad name = none', async () => {
    expect(await wall.partnerFieldShareOrgs('notes', '1')).toEqual([])
    expect(await wall.partnerFieldShareOrgs('replies', '1')).toEqual([])
    expect(await wall.partnerFieldShareOrgs('quotes; drop', '1')).toEqual([])
    await d('nivaro_relations')
      .where({ many_collection: 'quotes', many_field: 'supplier' })
      .update({ one_collection: 'other_orgs' })
    expect(await wall.partnerFieldShareOrgs('quotes', '1')).toEqual([])
  })
})
