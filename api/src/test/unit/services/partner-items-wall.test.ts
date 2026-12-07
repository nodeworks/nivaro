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
  sql: [] as string[],
  collectionMeta: {} as Record<string, Record<string, unknown>>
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

// What a write records and broadcasts: the revision row and the webhook delivery, captured.
vi.mock('../../../services/revisions.js', async (orig) => ({
  ...(await orig<object>()),
  writeRevision: vi.fn(async () => {})
}))

vi.mock('../../../services/webhook-dispatch.js', async (orig) => ({
  ...(await orig<object>()),
  fireWebhooks: vi.fn(async () => {})
}))

const COLLECTIONS = ['suppliers', 'quotes', 'quote_invites', 'replies', 'notes', 'areas']
vi.mock('../../../services/collections.js', async (orig) => {
  const real = await orig<typeof import('../../../services/collections.js')>()
  return {
    ...real,
    getCollection: vi.fn(async (c: string) =>
      COLLECTIONS.includes(c)
        ? { collection: c, singleton: false, ...(state.collectionMeta[c] ?? {}) }
        : undefined
    ),
    getFields: vi.fn(async () => [])
  }
})

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const cfg = await import('../../../services/partner/config.js')
const items = await import('../../../services/items.js')
const { PartnerRefusal } = await import('../../../services/partner/errors.js')
const { hooks } = await import('../../../hooks/registry.js')
const { registerActivityHooks } = await import('../../../hooks/activity.js')
const { logActivity } = await import('../../../services/activity.js')
const { writeRevision } = await import('../../../services/revisions.js')
const { fireWebhooks } = await import('../../../services/webhook-dispatch.js')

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
    for (const c of [
      'is_encrypted',
      'computed_store',
      'readonly',
      'hidden',
      'required',
      'is_inheritable'
    ])
      t.boolean(c).nullable()
  })
  await d.schema.createTable('nivaro_tree_configs', (t) => {
    t.increments('id').primary()
    t.string('collection', 64)
    t.string('parent_field', 64)
    t.string('label_field', 64)
    t.string('order_field', 64).nullable()
    t.boolean('maintain_path').nullable()
  })
}

async function seed() {
  for (const t of ['quotes', 'quote_invites', 'replies', 'suppliers', 'notes', 'areas'])
    await d(t).delete()
  await d('suppliers').insert([
    { id: 'sup-a', name: 'A' },
    { id: 'sup-b', name: 'B' }
  ])
  // 1 names A; 2 names B; 3 nobody (A invited via M2M); 4 nobody.
  await d('quotes').insert([
    { id: 1, title: 'q1', supplier: 'sup-a', secret: 's1', note: null },
    { id: 2, title: 'q2', supplier: 'sup-b', secret: 's2', note: null },
    {
      id: 3,
      title: 'q3',
      supplier: null,
      secret: 's3',
      note: 1,
      ref_item: '1',
      ref_collection: 'notes'
    },
    { id: 4, title: 'q4', supplier: null, secret: 's4', note: null }
  ])
  await d('quote_invites').insert({ id: 1, quotes_id: 3, suppliers_id: 'sup-a' })
  await d('replies').insert([
    { id: 1, owner_supplier: 'sup-a', quote: 1, body: 'r1' },
    { id: 2, owner_supplier: 'sup-b', quote: 2, body: 'r2' },
    { id: 3, owner_supplier: 'sup-a', quote: 4, body: 'r3' }
  ])
  await d('notes').insert({ id: 1, body: 'internal only' })
  // A tree: area 1 (A's) under area 2 (B's), whose zone area 1 would inherit.
  await d('areas').insert([
    { id: 1, name: 'a1', supplier: 'sup-a', parent: 2, path: '/2/1', zone: null },
    { id: 2, name: 'a2', supplier: 'sup-b', parent: null, path: '/2', zone: 'east-secret' }
  ])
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
      readable_fields: JSON.stringify(['title', 'supplier', 'note', 'ref_item', 'ref_collection']),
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
    },
    {
      workspace_id: WS,
      collection: 'areas',
      readable_fields: JSON.stringify(['name', 'zone']),
      writable_fields: JSON.stringify([]),
      filterable_fields: JSON.stringify([]),
      may_create: false,
      share_field: 'supplier',
      share_field_may: 'read',
      owner_field: null,
      parent_field: null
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
  // One administrator role: what the service reads a partner's write back as, staff side.
  await d.schema.createTable('nivaro_roles', (t) => {
    t.string('id', 36).primary()
    t.string('name', 100)
    t.boolean('admin_access')
  })
  await d('nivaro_roles').insert({ id: 'admin-role', name: 'Administrator', admin_access: true })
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
    t.string('one_collection_field', 64).nullable()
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
    t.string('ref_item', 36).nullable()
    t.string('ref_collection', 64).nullable()
  })
  await d.schema.createTable('areas', (t) => {
    t.integer('id').primary()
    t.string('name', 100)
    t.string('supplier', 36).nullable()
    t.integer('parent').nullable()
    t.string('path', 200).nullable()
    t.string('zone', 100).nullable()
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
    { many_collection: 'replies', many_field: 'quote', one_collection: 'quotes' },
    {
      many_collection: 'quotes',
      many_field: 'ref_item',
      one_collection: null,
      one_allowed_collections: JSON.stringify(['notes']),
      one_collection_field: 'ref_collection'
    },
    { many_collection: 'areas', many_field: 'supplier', one_collection: 'suppliers' }
  ])
  await d('nivaro_tree_configs').insert({
    collection: 'areas',
    parent_field: 'parent',
    label_field: 'name',
    order_field: null,
    maintain_path: true
  })
  await d('nivaro_fields').insert({ collection: 'areas', field: 'zone', is_inheritable: true })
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
  state.collectionMeta = {}
  await seed()
  await setViews()
})

const QUOTE_KEYS = ['id', 'note', 'ref_collection', 'ref_item', 'supplier', 'title']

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
      expect(Object.keys(r.data[0]).sort()).toEqual(QUOTE_KEYS)
    }
    const one = (await items.readOne(USER_A, 'quotes', 1)) as Record<string, unknown>
    expect(Object.keys(one).sort()).toEqual(QUOTE_KEYS)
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
    // A many-to-any link to an internal-only note: the id AND the collection it names go.
    expect(one.ref_item).toBeNull()
    expect(one.ref_collection).toBeNull()
    expect(byId.get(3)?.ref_item).toBeNull()
    expect(byId.get(3)?.ref_collection).toBeNull()
    // A link to a visible row stays: reply r1 names quote 1, which A sees.
    const rep = (await items.readOne(USER_A, 'replies', 1)) as Record<string, unknown>
    expect(Number(rep.quote)).toBe(1)
    // Staff still get the raw link.
    const staff3 = (await items.readOne(STAFF, 'quotes', 3)) as Record<string, unknown>
    expect(staff3.note).toBe(1)
    expect(staff3.ref_item).toBe('1')
    expect(staff3.ref_collection).toBe('notes')
  })

  it('a hidden many-to-any link loses its collection even when the id field is not asked for', async () => {
    await share(3, ORG_A, 'read')
    const list = (await items.readItems(USER_A, 'quotes', {
      fields: ['id', 'ref_collection']
    })) as { data: Array<Record<string, unknown>> }
    const q3 = list.data.find((x) => Number(x.id) === 3)
    expect(q3).toBeDefined()
    expect(q3?.ref_collection).toBeNull()
    expect(q3 && 'ref_item' in q3).toBe(false)
    const one = (await items.readOne(USER_A, 'quotes', 3, undefined, [
      'id',
      'ref_collection'
    ])) as Record<string, unknown>
    expect(one.ref_collection).toBeNull()
    // Staff asking the same keep the name.
    const staff = (await items.readOne(STAFF, 'quotes', 3, undefined, [
      'id',
      'ref_collection'
    ])) as Record<string, unknown>
    expect(staff.ref_collection).toBe('notes')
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

  it('update: own child row writes; a dry run is NOT_ALLOWED for a partner', async () => {
    await items.updateOne(USER_A, 'replies', 1, { body: 'edited' })
    expect((await d('replies').where({ id: 1 }).first()).body).toBe('edited')
    for (const id of [1, 2])
      expect(
        await refusal(
          items.updateOne(USER_A, 'replies', id, { body: 'x' }, undefined, undefined, {
            dryRun: true
          })
        )
      ).toBe('NOT_ALLOWED')
    expect((await d('replies').where({ id: 1 }).first()).body).toBe('edited')
  })

  it('update: a partner never moves pipeline state through updateOne', async () => {
    for (const may of ['read', 'edit']) {
      await d('nivaro_partner_shares').delete()
      await share(4, ORG_A, may)
      const asks: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [{ $state: 'done' }, { acceptStateMove: true }],
        [{ title: 't', $state: 'done' }, { acceptStateMove: true }],
        [{ _state: 'done' }, { acceptStateMove: true }],
        [{}, { state: 'done' }],
        [{ title: 't' }, { state: 'done', acceptStateMove: true }]
      ]
      for (const [body, opts] of asks)
        expect(
          await refusal(items.updateOne(USER_A, 'quotes', 4, body, undefined, undefined, opts))
        ).toBe('NOT_ALLOWED')
      expect((await d('quotes').where({ id: 4 }).first()).title).toBe('q4')
    }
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

  it('create: a dry run is NOT_ALLOWED for a partner (like updates); nothing is written', async () => {
    await share(1, ORG_A, 'reply')
    const before = (await d('replies').count('* as n').first()) as { n: number | string }
    for (const dryRun of [{ insert: false }, { insert: true }])
      expect(
        await refusal(
          items.createOne(
            USER_A,
            'replies',
            { quote: 1, body: 'rehearsed' },
            undefined,
            undefined,
            {
              dryRun
            }
          )
        )
      ).toBe('NOT_ALLOWED')
    const after = (await d('replies').count('* as n').first()) as { n: number | string }
    expect(Number(after.n)).toBe(Number(before.n))
    expect(await d('replies').where({ body: 'rehearsed' }).first()).toBeUndefined()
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

  it("create: a partner never upserts — another org's matching row changes nothing", async () => {
    // Natural key `body`: B's reply r2 has body 'r2'.
    state.collectionMeta.replies = { upsert_keys: JSON.stringify(['body']) }
    await share(1, ORG_A, 'reply')
    const clash = (await items.createOne(USER_A, 'replies', { quote: 1, body: 'r2' })) as Record<
      string,
      unknown
    >
    const fresh = (await items.createOne(USER_A, 'replies', {
      quote: 1,
      body: 'fresh'
    })) as Record<string, unknown>
    // Both answer the same way: a new row of A's, read back through the view.
    expect(Object.keys(clash).sort()).toEqual(Object.keys(fresh).sort())
    expect(Number(clash.id)).not.toBe(2)
    const r2 = await d('replies').where({ id: 2 }).first()
    expect(r2).toMatchObject({ owner_supplier: 'sup-b', body: 'r2' })
    expect(Number(r2.quote)).toBe(2)
    const mine = await d('replies').where({ quote: 1, owner_supplier: 'sup-a' }).select('body')
    expect(mine.map((r) => r.body).sort()).toEqual(['fresh', 'r1', 'r2'])
    // Staff still upsert on the key.
    const before = Number((await d('replies').count('* as n').first())?.n)
    await items.createOne(STAFF, 'replies', { quote: 2, body: 'fresh' })
    expect(Number((await d('replies').count('* as n').first())?.n)).toBe(before)
  })

  it('write values: a nested relational write is INVALID on create and update', async () => {
    await share(1, ORG_A, 'reply')
    const nested = { create: [{ body: 'smuggled' }] }
    const before = Number((await d('replies').count('* as n').first())?.n)
    expect(await refusal(items.createOne(USER_A, 'replies', { quote: 1, body: nested }))).toBe(
      'INVALID'
    )
    expect(Number((await d('replies').count('* as n').first())?.n)).toBe(before)
    expect(await refusal(items.updateOne(USER_A, 'replies', 1, { body: nested }))).toBe('INVALID')
    expect((await d('replies').where({ id: 1 }).first()).body).toBe('r1')
  })

  it('delete: refused, zero rows removed', async () => {
    await share(4, ORG_A, 'edit')
    expect(await refusal(items.deleteOne(USER_A, 'quotes', 4))).toMatch(/NotFound/)
    expect(await refusal(items.deleteOne(USER_A, 'replies', 1))).toMatch(/NotFound/)
    expect(await d('quotes').where({ id: 4 }).first()).toBeTruthy()
    expect(await d('replies').where({ id: 1 }).first()).toBeTruthy()
  })
})

describe('partner callers: rows as they leave the items service', () => {
  it('no inheritance from an ancestor behind the wall, and no `_inherited`', async () => {
    const staff = (await items.readOne(STAFF, 'areas', 1)) as Record<string, unknown>
    expect(staff.zone).toBe('east-secret')
    expect(staff._inherited).toEqual({ zone: 2 })
    const one = (await items.readOne(USER_A, 'areas', 1)) as Record<string, unknown>
    expect(one.zone).toBeNull()
    expect(one).not.toHaveProperty('_inherited')
    expect(Object.keys(one).sort()).toEqual(['id', 'name', 'zone'])
    const list = (await items.readItems(USER_A, 'areas', {})) as {
      data: Array<Record<string, unknown>>
    }
    expect(list.data.map((r) => ({ ...r, id: Number(r.id) }))).toEqual([
      { id: 1, name: 'a1', zone: null }
    ])
  })

  it('a key an after-read hook adds is cut from partner rows', async () => {
    hooks.after(
      'quotes',
      'read',
      async (ctx) => {
        const rows = (ctx as { result?: { data?: Array<Record<string, unknown>> } }).result?.data
        for (const r of rows ?? []) {
          r.secret = 'leaked'
          r._extra = 1
        }
      },
      { extensionId: 'pw7-test-hook' }
    )
    try {
      const a = (await items.readItems(USER_A, 'quotes', {})) as {
        data: Array<Record<string, unknown>>
      }
      expect(Object.keys(a.data[0]).sort()).toEqual(QUOTE_KEYS)
      const staff = (await items.readItems(STAFF, 'quotes', {})) as {
        data: Array<Record<string, unknown>>
      }
      expect(staff.data[0]._extra).toBe(1)
    } finally {
      hooks.removeExtensionHooks('pw7-test-hook')
    }
  })

  it('a key an after-read hook adds is cut from a partner write answer too (answerCopy, R3-I1)', async () => {
    await share(4, ORG_A, 'edit')
    hooks.after(
      'quotes',
      'read',
      async (ctx) => {
        const rows = (ctx as { result?: { data?: Array<Record<string, unknown>> } }).result?.data
        for (const r of rows ?? []) {
          r.sealed = true
          r.sealed_until = '2027-01-01'
        }
      },
      { extensionId: 'pw7-answer-hook' }
    )
    try {
      const one = (await items.readOne(USER_A, 'quotes', 4)) as Record<string, unknown>
      expect('sealed' in one).toBe(false)
      const answer = (await items.updateOne(USER_A, 'quotes', 4, {
        title: 'answer cut'
      })) as Record<string, unknown>
      expect(answer.title).toBe('answer cut')
      expect('sealed' in answer).toBe(false)
      expect('sealed_until' in answer).toBe(false)
      for (const k of Object.keys(answer)) expect(QUOTE_KEYS, k).toContain(k)
      // Staff answers keep what the hook added.
      const staff = (await items.updateOne(STAFF, 'quotes', 4, { title: 'staff' })) as Record<
        string,
        unknown
      >
      expect(staff.sealed).toBe(true)
    } finally {
      hooks.removeExtensionHooks('pw7-answer-hook')
    }
  })

  it('a cursor walk pages through the walled rows only', async () => {
    await share(4, ORG_A, 'read')
    const seen: number[] = []
    let after: string | undefined = 'start'
    for (let i = 0; i < 5 && after; i++) {
      const page = (await items.readItems(USER_A, 'quotes', {
        after,
        sort: ['title'],
        limit: 1
      })) as { data: Array<Record<string, unknown>>; total: number; next_cursor?: string | null }
      seen.push(...page.data.map((r) => Number(r.id)))
      expect(page.total).toBe(2)
      after = page.next_cursor ?? undefined
    }
    expect(seen).toEqual([1, 4])
  })

  it("count 'approx' counts the walled rows, per organisation", async () => {
    for (let i = 0; i < 2; i++) {
      const a = (await items.readItems(USER_A, 'quotes', { count: 'approx' })) as { total: number }
      expect(a.total).toBe(1)
      const b = (await items.readItems(USER_B, 'quotes', { count: 'approx' })) as { total: number }
      expect(b.total).toBe(1)
    }
    const staff = (await items.readItems(STAFF, 'quotes', { count: 'approx' })) as {
      total: number
    }
    expect(staff.total).toBe(4)
  })

  it('a label lookup returns only walled rows, per organisation', async () => {
    const q = { filter: { id: { _in: [1, 2, 3, 4] } }, labels: true }
    for (let i = 0; i < 2; i++) {
      expect(ids((await items.readItems(USER_A, 'quotes', q)) as never)).toEqual([1])
      expect(ids((await items.readItems(USER_B, 'quotes', q)) as never)).toEqual([2])
    }
    expect(ids((await items.readItems(STAFF, 'quotes', q)) as never)).toEqual([1, 2, 3, 4])
  })
})

describe('partner callers: what a write records and broadcasts', () => {
  // The real activity hooks (history, revision, webhook), registered under a name so they go
  // again after this block.
  beforeAll(() => {
    const after = hooks.after.bind(hooks)
    const spy = vi
      .spyOn(hooks, 'after')
      .mockImplementation((c, a, fn) => after(c, a, fn, { extensionId: 'pw-activity-test' }))
    try {
      registerActivityHooks()
    } finally {
      spy.mockRestore()
    }
  })
  afterAll(() => {
    hooks.removeExtensionHooks('pw-activity-test')
  })
  beforeEach(() => {
    vi.mocked(logActivity).mockClear()
    vi.mocked(writeRevision).mockClear()
    vi.mocked(fireWebhooks).mockClear()
  })

  const onlyCall = <T extends (...a: never[]) => unknown>(fn: T) => {
    const calls = vi.mocked(fn).mock.calls
    expect(calls.length).toBe(1)
    return calls[0] as unknown as Parameters<T>
  }

  it('an update records only what changed, on the full row; the answer stays walled', async () => {
    // Quote 1 names A in the sharing field (an M2O to the org collection, which the partner
    // reads as null) and keeps a field outside the view (secret).
    await setViews({ share_field_may: 'edit' })
    const answer = (await items.updateOne(USER_A, 'quotes', 1, {
      title: 'changed by A'
    })) as Record<string, unknown>

    // History: exactly the field the partner wrote.
    const [entry] = onlyCall(logActivity)
    expect((entry as { changed_fields?: string[] }).changed_fields).toEqual(['title'])
    // The revision: the full row as stored, the delta the written field only.
    const [rev] = onlyCall(writeRevision)
    expect(rev.delta).toEqual({ title: 'changed by A' })
    expect(rev.data).toMatchObject({ supplier: 'sup-a', secret: 's1', title: 'changed by A' })
    // The webhook: the real sharing value, and only the written field changed.
    const [collection, action, payload, meta] = onlyCall(fireWebhooks)
    expect([collection, action]).toEqual(['quotes', 'update'])
    expect(payload).toMatchObject({ supplier: 'sup-a', secret: 's1', title: 'changed by A' })
    expect((meta as { changed_fields: string[] }).changed_fields).toEqual(['title'])
    // The stored row is untouched apart from the write.
    expect(await d('quotes').where({ id: 1 }).first()).toMatchObject({
      supplier: 'sup-a',
      secret: 's1',
      title: 'changed by A'
    })
    // What goes back to the partner: walled and cut to the view.
    expect(answer.title).toBe('changed by A')
    expect(answer.supplier ?? null).toBeNull()
    expect('secret' in answer).toBe(false)
  })

  it('a create records the full row; the answer stays walled', async () => {
    await share(1, ORG_A, 'reply')
    const answer = (await items.createOne(USER_A, 'replies', {
      quote: 1,
      body: 'hello'
    })) as Record<string, unknown>
    const row = await d('replies').where({ body: 'hello' }).first()
    // The owner field is an M2O to the org collection: the partner reads it as null.
    expect(answer.owner_supplier ?? null).toBeNull()
    const [rev] = onlyCall(writeRevision)
    expect(rev.data).toMatchObject({ owner_supplier: 'sup-a', quote: 1, body: 'hello' })
    expect(String(rev.item)).toBe(String(row.id))
    const [collection, action, payload] = onlyCall(fireWebhooks)
    expect([collection, action]).toEqual(['replies', 'create'])
    expect(payload).toMatchObject({ owner_supplier: 'sup-a', quote: 1, body: 'hello' })
  })

  it('a staff write records what it always did', async () => {
    await items.updateOne(STAFF, 'quotes', 2, { title: 'staff edit' })
    const [entry] = onlyCall(logActivity)
    expect((entry as { changed_fields?: string[] }).changed_fields).toEqual(['title'])
    const [rev] = onlyCall(writeRevision)
    expect(rev.delta).toEqual({ title: 'staff edit' })
    expect(rev.data).toMatchObject({ supplier: 'sup-b', secret: 's2', title: 'staff edit' })
    const [, , payload] = onlyCall(fireWebhooks)
    expect(payload).toMatchObject({ supplier: 'sup-b', secret: 's2' })
  })
})
