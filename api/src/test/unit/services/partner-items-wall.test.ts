import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The items service applies the partner wall and the field view (Task 7, partner workspaces).
// Real readItems / readOne / updateOne / createOne / deleteOne / aggregateItems over an in-memory
// SQLite database (the Task 2 fixture: suppliers = the org collection; quotes shared by the M2O
// `supplier` or a share row; replies = child rows owned by a supplier under a quote), with role
// permissions mocked to allow everything — so every refusal below is the wall's or the view's.
// PW_TEST_PG=<connection string> runs the same file on Postgres.

const state = vi.hoisted(() => ({
  db: null as unknown,
  callers: new Map<string, unknown>(),
  accountStates: new Map<string, unknown>(),
  sql: [] as string[]
}))

vi.mock('../../../db/index.js', async (orig) => {
  const real = await orig<typeof import('../../../db/index.js')>()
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
  return {
    ...real,
    db,
    dbRead: db,
    isMssql: () => false,
    _backgroundDb: null,
    resolveDb: () => db
  }
})

vi.mock('../../../services/partner/membership.js', () => ({
  registerCorePartnerAccounts: () => {},
  partnerCallerOf: vi.fn(async (userId: string) => state.callers.get(userId) ?? null)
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

vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  can: vi.fn(async () => true),
  isAdminRole: vi.fn(async () => false),
  getAllowedFields: vi.fn(async () => null),
  getRowFilter: vi.fn(async () => null)
}))

vi.mock('../../../services/user-scopes.js', async (orig) => ({
  ...(await orig<object>()),
  applyUserScopesToQuery: vi.fn(async () => {}),
  getUserScopeEnforcement: vi.fn(async () => ({ deny: false, filters: [] })),
  applyScopeEnforcement: vi.fn(() => {})
}))

vi.mock('../../../services/tree-permissions.js', async (orig) => ({
  ...(await orig<object>()),
  getTreePermission: vi.fn(async () => null),
  filterRowsByTreePermissions: vi.fn(async (_u: unknown, _c: unknown, rows: unknown) => rows)
}))

vi.mock('../../../services/activity.js', async (orig) => ({
  ...(await orig<object>()),
  logActivity: vi.fn(async () => 1)
}))

const COLLECTIONS = ['suppliers', 'quotes', 'quote_invites', 'replies', 'notes']
vi.mock('../../../services/collections.js', async (orig) => {
  const real = await orig<typeof import('../../../services/collections.js')>()
  return {
    ...real,
    getCollection: vi.fn(async (c: string) =>
      COLLECTIONS.includes(c) ? { collection: c, singleton: false } : undefined
    ),
    getFields: vi.fn(async () => [])
  }
})

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const cfg = await import('../../../services/partner/config.js')
const items = await import('../../../services/items.js')
const { PartnerRefusal } = await import('../../../services/partner/errors.js')

sqliteCompat()

const PG = process.env.PW_TEST_PG
const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
const ROLE = 'dddddddd-4444-4444-8444-444444444444'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const CALLER_A = { userId: 'user-a', orgId: ORG_A, orgItemId: 'sup-a', workspaceId: WS }
const CALLER_B = { userId: 'user-b', orgId: ORG_B, orgItemId: 'sup-b', workspaceId: WS }
const USER_A = { id: 'user-a', role: ROLE } as never
const USER_B = { id: 'user-b', role: ROLE } as never
const STAFF = { id: 'staff-1', role: 'staff-role' } as never

let d: Knex

/** The core metadata tables the items service reads, empty (000_base_schema makes them for real). */
async function metaTables() {
  await d.schema.createTable('nivaro_fields', (t) => {
    t.increments('id').primary()
    for (const c of ['collection', 'field', 'type', 'interface', 'special', 'computed_type'])
      t.string(c, 64).nullable()
    for (const c of ['options', 'computed_formula', 'validation', 'conditions', 'note'])
      t.text(c).nullable()
    for (const c of ['is_encrypted', 'computed_store', 'readonly', 'hidden', 'required'])
      t.boolean(c).nullable()
  })
}

async function seed() {
  for (const t of ['quotes', 'quote_invites', 'replies', 'suppliers', 'notes']) await d(t).delete()
  await d('suppliers').insert([
    { id: 'sup-a', name: 'A' },
    { id: 'sup-b', name: 'B' }
  ])
  // 1 names A; 2 names B; 3 nobody (A invited via M2M); 4 nobody.
  await d('quotes').insert([
    { id: 1, title: 'q1', supplier: 'sup-a', secret: 's1', note: null },
    { id: 2, title: 'q2', supplier: 'sup-b', secret: 's2', note: null },
    { id: 3, title: 'q3', supplier: null, secret: 's3', note: 1 },
    { id: 4, title: 'q4', supplier: null, secret: 's4', note: null }
  ])
  await d('quote_invites').insert({ id: 1, quotes_id: 3, suppliers_id: 'sup-a' })
  await d('replies').insert([
    { id: 1, owner_supplier: 'sup-a', quote: 1, body: 'r1' },
    { id: 2, owner_supplier: 'sup-b', quote: 2, body: 'r2' },
    { id: 3, owner_supplier: 'sup-a', quote: 4, body: 'r3' }
  ])
  await d('notes').insert({ id: 1, body: 'internal only' })
  // Rows above were given their ids: new replies take the next free one.
  if (PG) await d.raw(`SELECT setval(pg_get_serial_sequence('replies', 'id'), 100)`)
  await d('nivaro_partner_shares').delete()
}

async function setViews(quotes: Record<string, unknown> = {}) {
  await d('nivaro_partner_collections').delete()
  await d('nivaro_partner_collections').insert([
    {
      workspace_id: WS,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title', 'supplier', 'note']),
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
      readable_fields: JSON.stringify(['body', 'quote', 'owner_supplier']),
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

async function share(item: number, org: string, may: string) {
  await d('nivaro_partner_shares').insert({
    collection: 'quotes',
    item: String(item),
    org_id: org,
    may,
    source: `m${item}${may}`,
    expires_at: null
  })
}

beforeAll(async () => {
  d = PG
    ? knex({ client: 'pg', connection: PG, pool: { min: 1, max: 2 } })
    : knex({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
        pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
      })
  state.db = d
  // A throwaway Postgres database starts from an empty schema on every run.
  if (PG) await d.raw('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
  d.on('query', (q: { sql: string }) => {
    state.sql.push(q.sql)
  })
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
  await d.schema.createTable('quotes', (t) => {
    t.integer('id').primary()
    t.string('title', 100)
    t.string('supplier', 36).nullable()
    t.string('secret', 100).nullable()
    t.integer('note').nullable()
  })
  await d.schema.createTable('quote_invites', (t) => {
    t.integer('id').primary()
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
    t.integer('id').primary()
    t.string('body', 200)
  })
  await metaTables()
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
  await d('nivaro_relations').insert([
    { many_collection: 'quotes', many_field: 'supplier', one_collection: 'suppliers' },
    { many_collection: 'quotes', many_field: 'note', one_collection: 'notes' },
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
}, 30_000)

afterAll(async () => {
  await d.destroy()
})

beforeEach(async () => {
  state.callers.clear()
  state.accountStates.clear()
  state.callers.set('user-a', { ...CALLER_A, isOrgAdmin: false })
  state.callers.set('user-b', { ...CALLER_B, isOrgAdmin: false })
  state.accountStates.set('user-a', 'active')
  state.accountStates.set('user-b', 'active')
  await seed()
  await setViews()
})

const ids = (r: { data: Array<Record<string, unknown>> }) =>
  r.data.map((x) => Number(x.id)).sort((a, b) => a - b)

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    if (err instanceof PartnerRefusal) return err.code
    return `other:${(err as Error)?.constructor?.name}:${(err as Error)?.message}`
  }
  return 'no refusal'
}

describe('internal callers (staff)', () => {
  it('read every row, every field', async () => {
    const r = (await items.readItems(STAFF, 'quotes', {})) as {
      data: Array<Record<string, unknown>>
      total: number
    }
    expect(ids(r)).toEqual([1, 2, 3, 4])
    expect(r.total).toBe(4)
    expect(r.data.find((x) => Number(x.id) === 1)?.secret).toBe('s1')
    const one = (await items.readOne(STAFF, 'quotes', 2)) as Record<string, unknown>
    expect(one.secret).toBe('s2')
  })

  it('update and delete any row', async () => {
    await items.updateOne(STAFF, 'quotes', 2, { secret: 'changed' })
    expect((await d('quotes').where({ id: 2 }).first()).secret).toBe('changed')
    await items.deleteOne(STAFF, 'notes', 1)
    expect(await d('notes').where({ id: 1 }).first()).toBeUndefined()
  })
})

/** Every statement `run` sends that reads or writes a fixture table (metadata reads left out). */
async function fixtureSql(run: () => Promise<unknown>): Promise<string[]> {
  state.sql.length = 0
  await run()
  return state.sql.filter(
    (s) => /\b(quotes|replies|notes|suppliers)\b/.test(s) && !/nivaro_(fields|relations)/.test(s)
  )
}

/** The statements an internal caller's calls sent at 87234e662, before the wall existed. */
const BEFORE_THE_WALL = {
  list: [
    'select count(*) as `count` from `quotes` where `title` != ?',
    'select `id`, `title`, `supplier` from `quotes` where `title` != ? order by `title` COLLATE NOCASE desc limit ?',
    'select `id`, `name` from `suppliers` where `id` in (?, ?) limit ?'
  ],
  one: ['select * from `quotes` where `id` = ? limit ?'],
  canUpdate: ['select `id` from `quotes` where `id` = ? limit ?'],
  update: [
    'select * from `quotes` where `id` = ? limit ?',
    'update `quotes` set `title` = ? where `id` = ?',
    'select * from `quotes` where `id` = ? limit ?'
  ],
  create: [
    'insert into `replies` (`body`, `owner_supplier`, `quote`) values (?, ?, ?) returning `id`',
    'select * from `replies` where `id` = ? limit ?'
  ],
  delete: ['select * from `notes` where `id` = ? limit ?', 'delete from `notes` where `id` = ?'],
  aggregate: ['select COUNT(*) as `countAll` from `quotes`']
}

describe('internal callers: byte-identical statements', () => {
  it.skipIf(!!PG)(
    'reads, writes, the count and the aggregate send what they sent before',
    async () => {
      const out: Record<string, string[]> = {}
      out.list = await fixtureSql(() =>
        items.readItems(STAFF, 'quotes', {
          filter: { title: { _neq: 'zz' } },
          sort: ['-title'],
          fields: ['id', 'title', 'supplier.name']
        })
      )
      out.one = await fixtureSql(() => items.readOne(STAFF, 'quotes', 2))
      out.canUpdate = await fixtureSql(() => items.canUpdateItem(STAFF, 'quotes', 1))
      out.update = await fixtureSql(() => items.updateOne(STAFF, 'quotes', 2, { title: 'x' }))
      out.create = await fixtureSql(() =>
        items.createOne(STAFF, 'replies', { quote: 1, body: 'new', owner_supplier: 'sup-b' })
      )
      out.delete = await fixtureSql(() => items.deleteOne(STAFF, 'notes', 1))
      out.aggregate = await fixtureSql(() =>
        items.aggregateItems(STAFF, 'quotes', { aggregate: { countAll: true } })
      )
      expect(out).toEqual(BEFORE_THE_WALL)
      // ...and no partner table was read for them.
      state.sql.length = 0
      await items.readItems(STAFF, 'quotes', {})
      expect(state.sql.some((s) => /nivaro_partner_|1=0/.test(s))).toBe(false)
    }
  )
})

describe('partner callers: the wall on reads', () => {
  it("a list shows only the org's rows, and the total counts only those", async () => {
    const a = (await items.readItems(USER_A, 'quotes', {})) as {
      data: Array<Record<string, unknown>>
      total: number
    }
    expect(ids(a)).toEqual([1])
    expect(a.total).toBe(1)
    await share(4, ORG_A, 'read')
    const a2 = (await items.readItems(USER_A, 'quotes', {})) as {
      data: Array<Record<string, unknown>>
      total: number
    }
    expect(ids(a2)).toEqual([1, 4])
    expect(a2.total).toBe(2)
    const b = (await items.readItems(USER_B, 'quotes', {})) as {
      data: Array<Record<string, unknown>>
      total: number
    }
    expect(ids(b)).toEqual([2])
    expect(b.total).toBe(1)
  })

  it('a list projects the readable fields only: no fields / empty fields never mean *', async () => {
    for (const fields of [undefined, []]) {
      const r = (await items.readItems(USER_A, 'quotes', fields ? { fields } : {})) as {
        data: Array<Record<string, unknown>>
      }
      expect(Object.keys(r.data[0]).sort()).toEqual(['id', 'note', 'supplier', 'title'])
    }
    const one = (await items.readOne(USER_A, 'quotes', 1)) as Record<string, unknown>
    expect(Object.keys(one).sort()).toEqual(['id', 'note', 'supplier', 'title'])
  })

  it("readOne of another org's row is null, the same as a missing one", async () => {
    expect(await items.readOne(USER_A, 'quotes', 2)).toBeNull()
    expect(await items.readOne(USER_A, 'quotes', 999)).toBeNull()
    expect(((await items.readOne(USER_A, 'quotes', 1)) as Record<string, unknown>).title).toBe('q1')
  })

  it('child rows: own rows under a visible parent only', async () => {
    const r = (await items.readItems(USER_A, 'replies', {})) as {
      data: Array<Record<string, unknown>>
      total: number
    }
    expect(ids(r)).toEqual([1])
    expect(r.total).toBe(1)
  })

  it('a collection with no view is not found', async () => {
    expect(await refusal(items.readItems(USER_A, 'notes', {}))).toBe('NOT_FOUND')
    expect(await refusal(items.readOne(USER_A, 'notes', 1))).toBe('NOT_FOUND')
  })

  it('a filter, sort or fields outside the view is INVALID', async () => {
    expect(
      await refusal(items.readItems(USER_A, 'quotes', { filter: { secret: { _eq: 's1' } } }))
    ).toBe('INVALID')
    expect(
      await refusal(
        items.readItems(USER_A, 'quotes', { filter: { _or: [{ secret: { _eq: 's2' } }] } })
      )
    ).toBe('INVALID')
    expect(await refusal(items.readItems(USER_A, 'quotes', { sort: ['-secret'] }))).toBe('INVALID')
    // supplier is readable but not filterable
    expect(await refusal(items.readItems(USER_A, 'quotes', { sort: ['supplier'] }))).toBe('INVALID')
    expect(await refusal(items.readItems(USER_A, 'quotes', { fields: ['secret'] }))).toBe('INVALID')
    expect(await refusal(items.readItems(USER_A, 'quotes', { fields: ['*'] }))).toBe('INVALID')
    expect(await refusal(items.readItems(USER_A, 'quotes', { fields: ['supplier.name'] }))).toBe(
      'INVALID'
    )
    expect(await refusal(items.readItems(USER_A, 'quotes', { search: 'q' }))).toBe('INVALID')
    expect(await refusal(items.readOne(USER_A, 'quotes', 1, undefined, ['secret']))).toBe('INVALID')
    // a filterable field filters
    const r = (await items.readItems(USER_A, 'quotes', { filter: { title: { _eq: 'q1' } } })) as {
      data: unknown[]
    }
    expect(r.data).toHaveLength(1)
  })

  it('request-borne filters and sums (conditions, agg) are INVALID for a partner', async () => {
    const req = { query: { conditions: '[]' } } as never
    expect(await refusal(items.readItems(USER_A, 'quotes', {}, req))).toBe('INVALID')
    const req2 = { query: { agg: 'id' } } as never
    expect(await refusal(items.readItems(USER_A, 'quotes', {}, req2))).toBe('INVALID')
  })

  it('a link to a row outside the wall comes back null: no id, no label', async () => {
    // q1.supplier names sup-a (suppliers has no view); q3.note names an internal-only note.
    await share(3, ORG_A, 'read')
    const r = (await items.readItems(USER_A, 'quotes', {})) as {
      data: Array<Record<string, unknown>>
    }
    const byId = new Map(r.data.map((x) => [Number(x.id), x]))
    expect(byId.get(1)?.supplier).toBeNull()
    expect(byId.get(3)?.note).toBeNull()
    const one = (await items.readOne(USER_A, 'quotes', 3)) as Record<string, unknown>
    expect(one.note).toBeNull()
    // A link to a visible row stays: reply r1 names quote 1, which A sees.
    const rep = (await items.readOne(USER_A, 'replies', 1)) as Record<string, unknown>
    expect(Number(rep.quote)).toBe(1)
    // Staff still get the raw link.
    expect(((await items.readOne(STAFF, 'quotes', 3)) as Record<string, unknown>).note).toBe(1)
  })

  it('aggregates are NOT_ALLOWED', async () => {
    expect(
      await refusal(items.aggregateItems(USER_A, 'quotes', { aggregate: { countAll: true } }))
    ).toBe('NOT_ALLOWED')
    expect(
      await refusal(items.readItems(USER_A, 'quotes', { aggregate: { countAll: true } }))
    ).toBe('INVALID')
  })

  it('a denied caller (account no longer active) is refused', async () => {
    state.accountStates.set('user-a', 'disabled')
    expect(await refusal(items.readItems(USER_A, 'quotes', {}))).toBe('NOT_ALLOWED')
    expect(await refusal(items.readOne(USER_A, 'quotes', 1))).toBe('NOT_ALLOWED')
  })

  it('resolves the wall once per request', async () => {
    const membership = await import('../../../services/partner/membership.js')
    const req = { query: {} } as never
    vi.mocked(membership.partnerCallerOf).mockClear()
    await items.readItems(USER_A, 'quotes', {}, req)
    expect(membership.partnerCallerOf).toHaveBeenCalledTimes(1)
  })
})

describe('partner callers: the wall on writes', () => {
  it('update: a read share is refused, an edit share writes', async () => {
    await share(4, ORG_A, 'read')
    expect(await refusal(items.updateOne(USER_A, 'quotes', 4, { title: 'mine' }))).toMatch(
      /NotFound/
    )
    expect((await d('quotes').where({ id: 4 }).first()).title).toBe('q4')
    await d('nivaro_partner_shares').delete()
    await share(4, ORG_A, 'edit')
    await items.updateOne(USER_A, 'quotes', 4, { title: 'mine' })
    expect((await d('quotes').where({ id: 4 }).first()).title).toBe('mine')
  })

  it("update: the share field's read access never writes; another org's row is not found", async () => {
    expect(await refusal(items.updateOne(USER_A, 'quotes', 1, { title: 'x' }))).toMatch(/NotFound/)
    expect(await refusal(items.updateOne(USER_A, 'quotes', 2, { title: 'x' }))).toMatch(/NotFound/)
    expect((await d('quotes').whereIn('id', [1, 2]).select('title')).map((r) => r.title)).toEqual([
      'q1',
      'q2'
    ])
  })

  it('update: a key outside writable is NOT_ALLOWED, before anything is read', async () => {
    await share(4, ORG_A, 'edit')
    expect(await refusal(items.updateOne(USER_A, 'quotes', 4, { secret: 'x' }))).toBe('NOT_ALLOWED')
    expect(
      await refusal(items.updateOne(USER_A, 'quotes', 4, { title: 'ok', supplier: 'sup-a' }))
    ).toBe('NOT_ALLOWED')
    expect(await refusal(items.updateOne(USER_A, 'quotes', 2, { secret: 'x' }))).toBe('NOT_ALLOWED')
    expect(await refusal(items.updateOne(USER_A, 'replies', 1, { owner_supplier: 'sup-b' }))).toBe(
      'NOT_ALLOWED'
    )
    expect((await d('quotes').where({ id: 4 }).first()).secret).toBe('s4')
  })

  it('update: own child row writes; a dry run is walled too', async () => {
    await items.updateOne(USER_A, 'replies', 1, { body: 'edited' })
    expect((await d('replies').where({ id: 1 }).first()).body).toBe('edited')
    expect(
      await refusal(
        items.updateOne(USER_A, 'replies', 2, { body: 'x' }, undefined, undefined, {
          dryRun: true
        })
      )
    ).toMatch(/NotFound/)
  })

  it('canUpdateItem follows the update wall', async () => {
    expect(await items.canUpdateItem(USER_A, 'quotes', 1)).toBe(false)
    await share(1, ORG_A, 'edit')
    expect(await items.canUpdateItem(USER_A, 'quotes', 1)).toBe(true)
    expect(await items.canUpdateItem(USER_A, 'quotes', 2)).toBe(false)
    expect(await items.canUpdateItem(STAFF, 'quotes', 2)).toBe(true)
  })

  it('create: a reply is owned by the caller org whatever the body says', async () => {
    // The sharing field gives `read`: replying needs a `reply` share on the quote.
    expect(await refusal(items.createOne(USER_A, 'replies', { quote: 1, body: 'early' }))).toBe(
      'NOT_FOUND'
    )
    await share(1, ORG_A, 'reply')
    const made = (await items.createOne(USER_A, 'replies', {
      quote: 1,
      body: 'hello',
      owner_supplier: 'sup-b'
    })) as Record<string, unknown>
    const row = await d('replies').where({ body: 'hello' }).first()
    expect(row.owner_supplier).toBe('sup-a')
    expect(Number(made.id)).toBe(Number(row.id))
    expect(Object.keys(made).sort()).toEqual(['body', 'id', 'owner_supplier', 'quote'])
  })

  it('create: under a parent the org cannot see is NOT_FOUND; a key outside writable NOT_ALLOWED', async () => {
    expect(await refusal(items.createOne(USER_A, 'replies', { quote: 2, body: 'x' }))).toBe(
      'NOT_FOUND'
    )
    expect(await refusal(items.createOne(USER_A, 'replies', { quote: 1, body: 'x', id: 77 }))).toBe(
      'NOT_ALLOWED'
    )
    expect(await refusal(items.createOne(USER_A, 'quotes', { title: 'x' }))).toBe('NOT_ALLOWED')
    expect(Number((await d('replies').where({ quote: 2 }).count('* as n').first())?.n)).toBe(1)
  })

  it('delete: refused, zero rows removed', async () => {
    await share(4, ORG_A, 'edit')
    expect(await refusal(items.deleteOne(USER_A, 'quotes', 4))).toMatch(/NotFound/)
    expect(await refusal(items.deleteOne(USER_A, 'replies', 1))).toMatch(/NotFound/)
    expect(await d('quotes').where({ id: 4 }).first()).toBeTruthy()
    expect(await d('replies').where({ id: 1 }).first()).toBeTruthy()
  })
})
