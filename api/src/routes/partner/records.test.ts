import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner API's record routes (routes/partner/records.ts): list, read, create, update, move
// and the partner form. Every answer stays inside the caller's field view and the wall; every
// refusal is the fixed envelope. The wall, config and field view are real (an in-memory sqlite
// app database); the items service, the move and the form evaluator are stand-ins. The items
// stand-in applies NO wall, so a refusal of another organisation's record proves the route's
// own check (the items-service wall is built separately).

const state = vi.hoisted(() => ({
  db: null as unknown,
  callers: new Map<string, unknown>(),
  accountStates: new Map<string, unknown>(),
  listAnswer: null as null | (() => unknown),
  createAnswer: null as null | ((data: Record<string, unknown>) => unknown)
}))

vi.mock('../../db/index.js', () => {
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

vi.mock('../../middleware/authenticate.js', async (orig) => ({
  ...(await orig<typeof import('../../middleware/authenticate.js')>()),
  authenticate: vi.fn(async (req: { headers: Record<string, unknown>; user?: unknown }) => {
    const id = req.headers['x-test-user']
    if (typeof id !== 'string' || !id)
      throw Object.assign(new Error('Authentication required'), { statusCode: 401 })
    req.user = { id, role: 'partner-role', email: `${id}@example.com` }
  })
}))

vi.mock('../../services/partner/membership.js', () => ({
  registerCorePartnerAccounts: () => {},
  partnerCallerOf: vi.fn(async (userId: string) => state.callers.get(userId) ?? null)
}))

vi.mock('../../services/partner-accounts.js', async (orig) => ({
  ...(await orig<typeof import('../../services/partner-accounts.js')>()),
  partnerAccountState: vi.fn(async (userId: string) =>
    state.accountStates.has(userId) ? state.accountStates.get(userId) : null
  )
}))

vi.mock('../../services/items.js', () => {
  const outOfView = new WeakSet<object>()
  const d = () => state.db as Knex
  return {
    readItems: vi.fn(async (_user: unknown, collection: string, q: Record<string, unknown>) => {
      if (state.listAnswer) return state.listAnswer()
      const rows = await d()(collection)
        .select((q.fields as string[]) ?? ['*'])
        .orderBy('id')
      return { data: rows, total: rows.length, limit: q.limit, offset: 0 }
    }),
    readOne: vi.fn(
      async (_u: unknown, collection: string, id: string, _ws: unknown, fields?: string[]) =>
        ((await d()(collection)
          .where('id', id)
          .first(fields ?? ['*'])) as Record<string, unknown> | undefined) ?? null
    ),
    createOne: vi.fn(async (_u: unknown, collection: string, data: Record<string, unknown>) => {
      if (state.createAnswer) return state.createAnswer(data)
      const [id] = await d()(collection).insert(data)
      return { ...(await d()(collection).where('id', id).first()) }
    }),
    updateOne: vi.fn(
      async (_u: unknown, collection: string, id: string, data: Record<string, unknown>) => {
        await d()(collection).where('id', id).update(data)
        return d()(collection).where('id', id).first()
      }
    ),
    isOutOfView: (item: unknown) => !!item && typeof item === 'object' && outOfView.has(item),
    __markOutOfView: (item: object) => {
      outOfView.add(item)
      return item
    }
  }
})

vi.mock('../../services/record-transition.js', () => ({
  runRecordTransition: vi.fn(async () => ({
    status: 200,
    body: {
      data: {
        instance: { id: 'inst-1', current_state: 'st-2', owners: ['staff-9'] },
        new_state: { id: 'st-2', label: 'Submitted', approvers: ['staff-9'], owners: ['x'] }
      }
    }
  }))
}))

vi.mock('../../services/form-state.js', () => ({
  computeFormState: vi.fn(async () => ({
    collection: 'quotes',
    record: '1',
    as: { role: 'Internal Partner Role', admin: false, preview: false },
    layout: { id: 41, name: 'Supplier form', why: 'role rule on secret' },
    can_update: true,
    derived: { amount: 12, secret: 'derived-hidden-value' },
    groups: [
      {
        key: 'main',
        label: 'Main',
        type: 'section',
        parent_key: null,
        visible: true,
        locked: false
      },
      {
        key: 'internal',
        label: 'Internal',
        type: 'section',
        parent_key: null,
        visible: true,
        locked: false,
        why: 'shown while secret is set'
      },
      { key: 'tabs', label: 'Tabs', type: 'tabs', parent_key: null, visible: true, locked: false },
      {
        key: 'tab1',
        label: 'Tab 1',
        type: 'tab',
        parent_key: 'tabs',
        visible: true,
        locked: false
      }
    ],
    fields: [
      {
        field: 'title',
        label: 'Title',
        group_key: 'main',
        section: 'Main',
        visible: true,
        required: true,
        locked: false
      },
      {
        field: 'amount',
        label: 'Amount',
        group_key: 'tab1',
        section: 'Tab 1',
        visible: true,
        required: false,
        locked: true,
        locked_by: 'field_rule',
        why: 'locked while secret is empty'
      },
      {
        field: 'secret',
        label: 'Secret',
        group_key: 'internal',
        section: 'Internal',
        visible: true,
        required: true,
        locked: false,
        missing: true
      }
    ],
    summary: {
      visible: 3,
      hidden: 0,
      required: ['title', 'secret'],
      locked: ['amount'],
      missing: ['secret']
    },
    note: 'about secret',
    _facts: { secret: true },
    _values: { secret: 'value' },
    _principal: {},
    _rows: [{ field: 'secret' }],
    _groups: []
  }))
}))

vi.mock('../../services/partner/audit.js', () => ({
  partnerAudit: vi.fn(async () => {})
}))
vi.mock('../../services/partner/notify.js', () => ({
  notifyPartnerOrg: vi.fn(async () => {})
}))
vi.mock('../../services/error-tracking.js', () => ({ trackError: vi.fn(async () => {}) }))

const { sqliteAfterCreate, sqliteCompat } = await import('../../db/sqlite.js')
const { up } = await import('../../db/migrations/603_partner_workspaces.js')
const cfg = await import('../../services/partner/config.js')
const hosts = await import('../../services/partner-hosts.js')
const items = await import('../../services/items.js')
const transition = await import('../../services/record-transition.js')
const formState = await import('../../services/form-state.js')
const audit = await import('../../services/partner/audit.js')
const notify = await import('../../services/partner/notify.js')
const { partnerApiRoutes } = await import('./index.js')
const { PARTNER_API_RATE_MAX } = await import('./guard.js')

sqliteCompat()

const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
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
const HOST = 'portal.example.com'
const PROOF = randomBytes(24).toString('hex')

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found.' } }
const NOT_ALLOWED = { error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } }
const INVALID = { error: { code: 'INVALID', message: 'That request is not valid.' } }
const BUSY = { error: { code: 'BUSY', message: 'Busy. Try again shortly.' } }

let d: Knex
let app: FastifyInstance
const counters = new Map<string, number>()
let redisThrows = false
const fakeRedis = {
  incr: async (k: string) => {
    if (redisThrows) throw new Error('connect ECONNREFUSED 10.0.0.5:6379')
    const n = (counters.get(k) ?? 0) + 1
    counters.set(k, n)
    return n
  },
  ttl: async () => 100,
  expire: async () => 1
}

const as = (user: string | null) => ({
  host: HOST,
  [hosts.PARTNER_PROOF_HEADER]: PROOF,
  ...(user ? { 'x-test-user': user } : {})
})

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
  await d.schema.createTable('nivaro_collection_layouts', (t) => {
    t.increments('id').primary()
    t.string('collection', 64)
    t.string('slug', 255).nullable()
  })
  await d.schema.createTable('suppliers', (t) => {
    t.string('id', 36).primary()
    t.string('name', 100)
  })
  await d.schema.createTable('quotes', (t) => {
    t.increments('id').primary()
    t.string('title', 100)
    t.string('supplier', 36).nullable()
    t.string('secret', 100).nullable()
    t.integer('amount').nullable()
    t.integer('linked_quote').nullable()
  })
  await d.schema.createTable('replies', (t) => {
    t.increments('id').primary()
    t.string('owner_supplier', 36).nullable()
    t.integer('quote').nullable()
    t.string('body', 200).nullable()
    t.string('internal_note', 200).nullable()
  })
  await d.schema.createTable('nivaro_fields', (t) => {
    t.increments('id').primary()
    t.string('collection', 64)
    t.string('field', 64)
    t.string('type', 32).nullable()
    t.text('special').nullable()
    t.integer('sort').nullable()
    t.text('display_options').nullable()
    t.text('options').nullable()
    t.text('validation').nullable()
  })
  await d.schema.createTable('notes', (t) => {
    t.increments('id').primary()
    t.string('body', 200)
  })
  await d('nivaro_workspaces').insert({ id: WS, name: 'Suppliers', kind: 'partner' })
  await d('nivaro_partner_workspaces').insert({ workspace_id: WS, org_collection: 'suppliers' })
  await d('nivaro_partner_orgs').insert([
    { id: ORG_A, workspace_id: WS, linked_item: 'sup-a', name: 'Org A', status: 'active' },
    { id: ORG_B, workspace_id: WS, linked_item: 'sup-b', name: 'Org B', status: 'active' }
  ])
  await d('suppliers').insert([
    { id: 'sup-a', name: 'A' },
    { id: 'sup-b', name: 'B' }
  ])
  await d('nivaro_relations').insert([
    { many_collection: 'quotes', many_field: 'supplier', one_collection: 'suppliers' },
    { many_collection: 'replies', many_field: 'owner_supplier', one_collection: 'suppliers' },
    { many_collection: 'replies', many_field: 'quote', one_collection: 'quotes' },
    { many_collection: 'quotes', many_field: 'linked_quote', one_collection: 'quotes' }
  ])
  await d('nivaro_collection_layouts').insert({
    id: 41,
    collection: 'quotes',
    slug: 'supplier_form'
  })

  hosts.resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([{ host: HOST, workspace: WS, routes: [] }]),
    PARTNER_HOST_PROOF: PROOF
  })
  app = Fastify({ logger: false })
  app.decorate('redis', fakeRedis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
  hosts.resetPartnerHostsForTest()
  await d.destroy()
})

async function setViews(quotes: Record<string, unknown> = {}) {
  await d('nivaro_partner_collections').delete()
  await d('nivaro_partner_collections').insert([
    {
      workspace_id: WS,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title', 'supplier', 'amount', 'linked_quote']),
      writable_fields: JSON.stringify(['title', 'amount', 'supplier', 'linked_quote']),
      filterable_fields: JSON.stringify(['title']),
      may_create: false,
      share_field: 'supplier',
      share_field_may: 'edit',
      transitions: JSON.stringify(['t-submit']),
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

beforeEach(async () => {
  state.callers.clear()
  state.accountStates.clear()
  state.callers.set('user-a', CALLER_A)
  state.callers.set('user-b', CALLER_B)
  state.accountStates.set('user-a', 'active')
  state.accountStates.set('user-b', 'active')
  state.listAnswer = null
  state.createAnswer = null
  counters.clear()
  redisThrows = false
  vi.clearAllMocks()
  await d('quotes').delete()
  await d('replies').delete()
  await d('nivaro_partner_shares').delete()
  // 1: field-shared with A (edit); 2: B's; 3: A by a read share row; 4: nobody.
  await d('quotes').insert([
    { id: 1, title: 'q1', supplier: 'sup-a', secret: 's1', amount: 10 },
    { id: 2, title: 'q2', supplier: 'sup-b', secret: 's2', amount: 20 },
    { id: 3, title: 'q3', supplier: null, secret: 's3', amount: 30 },
    { id: 4, title: 'q4', supplier: null, secret: 's4', amount: 40 }
  ])
  await d('nivaro_partner_shares').insert({
    collection: 'quotes',
    item: '3',
    org_id: ORG_A,
    may: 'read',
    source: 'manual'
  })
  await d('replies').insert([
    { id: 1, owner_supplier: 'sup-a', quote: 1, body: 'r1', internal_note: 'n1' }
  ])
  await setViews()
})

// ─── list ─────────────────────────────────────────────────────────────────────

describe('GET /records/:collection', () => {
  it('answers the page with readable fields only, and meta', async () => {
    state.listAnswer = async () => ({
      data: await d('quotes')
        .whereIn('id', [1, 3])
        .select('id', 'title', 'supplier', 'amount', 'secret'),
      total: 2,
      limit: 25,
      offset: 0
    })
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes?page=1&limit=25',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.meta).toEqual({ total: 2, page: 1, limit: 25 })
    expect(body.data.map((r: { id: number }) => r.id)).toEqual([1, 3])
    expect(res.body).not.toContain('secret')
    expect(res.body).not.toContain('"s1"')
    const call = vi.mocked(items.readItems).mock.calls[0]
    expect(call[1]).toBe('quotes')
    expect((call[2] as { fields: string[] }).fields).toEqual([
      'id',
      'title',
      'supplier',
      'amount',
      'linked_quote'
    ])
    expect(call[4]).toBeUndefined()
    // A list page logs nothing per row.
    expect(audit.partnerAudit).not.toHaveBeenCalled()
  })

  it('passes comma-joined fields, sort, filter, page and limit through within the view', async () => {
    state.listAnswer = () => ({ data: [{ id: 1, title: 'q1' }], total: 1 })
    const res = await app.inject({
      method: 'GET',
      url: `/api/partner/records/quotes?fields=title&sort=-title&page=2&limit=10&filter=${encodeURIComponent(
        JSON.stringify({ title: { _eq: 'q1' } })
      )}`,
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      data: [{ id: 1, title: 'q1' }],
      meta: { total: 1, page: 2, limit: 10 }
    })
    const q = vi.mocked(items.readItems).mock.calls[0][2] as Record<string, unknown>
    expect(q).toMatchObject({
      fields: ['id', 'title'],
      sort: ['-title'],
      page: 2,
      limit: 10,
      filter: { title: { _eq: 'q1' } }
    })
  })

  it('a filter, sort or field outside the view is INVALID before items runs', async () => {
    for (const qs of [
      `filter=${encodeURIComponent(JSON.stringify({ secret: { _eq: 's2' } }))}`,
      `filter=${encodeURIComponent(JSON.stringify({ _or: [{ amount: { _gt: 1 } }] }))}`,
      'sort=secret',
      'fields=secret',
      'fields=*',
      'fields=supplier.name',
      'search=q',
      'limit=0',
      'limit=101',
      'page=0',
      'page=abc',
      'offset=5',
      'filter=not-json'
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/partner/records/quotes?${qs}`,
        headers: as('user-a')
      })
      expect(res.statusCode, qs).toBe(400)
      expect(res.json(), qs).toEqual(INVALID)
    }
    expect(items.readItems).not.toHaveBeenCalled()
  })

  it('an unconfigured or unknown collection is NOT_FOUND before items runs', async () => {
    for (const c of ['notes', 'nivaro_users', 'nope', 'bad%20name']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/partner/records/${c}`,
        headers: as('user-a')
      })
      expect(res.statusCode, c).toBe(404)
      expect(res.json(), c).toEqual(NOT_FOUND)
    }
    expect(items.readItems).not.toHaveBeenCalled()
  })

  it('a page carrying a row outside the wall fails closed (BUSY), with none of its values', async () => {
    state.listAnswer = async () => ({
      data: await d('quotes').whereIn('id', [1, 2]).select('id', 'title'),
      total: 2
    })
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual(BUSY)
  })

  it('a driver error from items is BUSY without its text', async () => {
    state.listAnswer = () => {
      throw new Error('SQLITE_ERROR: no such column: secret_internal in SELECT * FROM quotes')
    }
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual(BUSY)
    expect(res.body).not.toContain('SQLITE')
    expect(res.body).not.toContain('secret_internal')
  })

  it('an items refusal carrying its own text answers the envelope only', async () => {
    state.listAnswer = () => {
      throw Object.assign(new Error('You cannot read field "secret" on quotes'), {
        statusCode: 403
      })
    }
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes',
      headers: as('user-a')
    })
    expect(res.json()).toEqual(NOT_ALLOWED)
    expect(res.body).not.toContain('secret')
  })
})

// ─── one record ───────────────────────────────────────────────────────────────

describe('GET /records/:collection/:id', () => {
  it('answers the record with readable fields only and audits a folded read', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      data: { id: 1, title: 'q1', supplier: 'sup-a', amount: 10, linked_quote: null }
    })
    expect(audit.partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      CALLER_A,
      'read',
      { collection: 'quotes', item: '1' }
    )
  })

  it("another organisation's record answers byte-for-byte what a missing id does", async () => {
    const theirs = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/2',
      headers: as('user-a')
    })
    const missing = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/999',
      headers: as('user-a')
    })
    const unshared = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/4',
      headers: as('user-a')
    })
    expect(theirs.statusCode).toBe(404)
    expect(missing.statusCode).toBe(404)
    expect(theirs.body).toBe(missing.body)
    expect(unshared.body).toBe(missing.body)
    expect(theirs.headers['content-type']).toBe(missing.headers['content-type'])
    expect(JSON.parse(missing.body)).toEqual(NOT_FOUND)
    expect(items.readOne).not.toHaveBeenCalled()
    expect(audit.partnerAudit).not.toHaveBeenCalled()
  })

  it('org B reads its own record', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/2',
      headers: as('user-b')
    })
    expect(res.json().data.title).toBe('q2')
  })
})

// ─── create ───────────────────────────────────────────────────────────────────

describe('POST /records/:collection', () => {
  it('creates a child row owned by the caller organisation under a parent it may reply on', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: as('user-a'),
      payload: { body: 'hello', quote: 1, owner_supplier: 'sup-b' }
    })
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data).toMatchObject({ body: 'hello', quote: 1 })
    expect(Object.keys(data).sort()).toEqual(['body', 'id', 'quote'])
    const stored = vi.mocked(items.createOne).mock.calls[0][2]
    expect(stored).toEqual({ body: 'hello', quote: 1, owner_supplier: 'sup-a' })
    expect(audit.partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      CALLER_A,
      'create',
      { collection: 'replies', item: String(data.id) }
    )
  })

  it('answers {id} only when the read-back is out of view', async () => {
    const mod = items as unknown as { __markOutOfView: (o: object) => object }
    state.createAnswer = () => mod.__markOutOfView({ id: 77 })
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: as('user-a'),
      payload: { body: 'x', quote: 1 }
    })
    expect(res.json()).toEqual({ data: { id: 77 } })
  })

  it('refuses no may_create, a key outside writable, a parent outside the wall, a non-object', async () => {
    const shared = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes',
      headers: as('user-a'),
      payload: { title: 'new' }
    })
    expect(shared.json()).toEqual(NOT_ALLOWED)
    const hidden = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: as('user-a'),
      payload: { body: 'x', quote: 1, internal_note: 'sneak' }
    })
    expect(hidden.json()).toEqual(NOT_ALLOWED)
    const foreignParent = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: as('user-a'),
      payload: { body: 'x', quote: 2 }
    })
    expect(foreignParent.json()).toEqual(NOT_FOUND)
    const notAnObject = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: { ...as('user-a'), 'content-type': 'application/json' },
      payload: '[1,2]'
    })
    expect(notAnObject.json()).toEqual(INVALID)
    expect(items.createOne).not.toHaveBeenCalled()
  })
})

// ─── update ───────────────────────────────────────────────────────────────────

describe('PATCH /records/:collection/:id', () => {
  it('updates writable fields on an edit share and audits the changed names', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a'),
      payload: { title: 'changed' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      data: { id: 1, title: 'changed', supplier: 'sup-a', amount: 10, linked_quote: null }
    })
    expect(vi.mocked(items.updateOne).mock.calls[0][3]).toEqual({ title: 'changed' })
    expect(audit.partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      CALLER_A,
      'update',
      { collection: 'quotes', item: '1' },
      { changed: ['title'] }
    )
  })

  it('refuses hidden / owner keys, a read-only share, a walled record, an empty body', async () => {
    const hidden = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a'),
      payload: { secret: 'x' }
    })
    expect(hidden.json()).toEqual(NOT_ALLOWED)
    const owner = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/replies/1',
      headers: as('user-a'),
      payload: { owner_supplier: 'sup-b' }
    })
    expect(owner.json()).toEqual(NOT_ALLOWED)
    const readOnly = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/3',
      headers: as('user-a'),
      payload: { title: 'x' }
    })
    expect(readOnly.json()).toEqual(NOT_ALLOWED)
    const theirs = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/2',
      headers: as('user-a'),
      payload: { title: 'x' }
    })
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/999',
      headers: as('user-a'),
      payload: { title: 'x' }
    })
    expect(theirs.body).toBe(missing.body)
    expect(theirs.json()).toEqual(NOT_FOUND)
    const empty = await app.inject({
      method: 'PATCH',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a'),
      payload: {}
    })
    expect(empty.json()).toEqual(INVALID)
    expect(items.updateOne).not.toHaveBeenCalled()
  })
})

// ─── move ─────────────────────────────────────────────────────────────────────

describe('POST /records/:collection/:id/move', () => {
  it('runs an allowed transition as the caller and answers ok + the state label only', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/1/move',
      headers: as('user-a'),
      payload: { transition: 't-submit', comment: 'done' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ data: { ok: true, state: 'Submitted' } })
    const opts = vi.mocked(transition.runRecordTransition).mock.calls[0][0]
    expect(opts).toMatchObject({
      isAdmin: false,
      collection: 'quotes',
      item: '1',
      transitionId: 't-submit',
      comment: 'done'
    })
    expect((opts.user as { id: string }).id).toBe('user-a')
    expect(notify.notifyPartnerOrg).toHaveBeenCalledWith(expect.anything(), ORG_A, {
      kind: 'record_moved',
      collection: 'quotes',
      item: '1'
    })
    expect(audit.partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      CALLER_A,
      'move',
      { collection: 'quotes', item: '1' }
    )
  })

  it('a transition not in the view is NOT_ALLOWED; a walled record NOT_FOUND', async () => {
    const other = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/1/move',
      headers: as('user-a'),
      payload: { transition: 't-approve' }
    })
    expect(other.statusCode).toBe(403)
    expect(other.json()).toEqual(NOT_ALLOWED)
    const theirs = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/2/move',
      headers: as('user-a'),
      payload: { transition: 't-submit' }
    })
    expect(theirs.json()).toEqual(NOT_FOUND)
    const bad = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/1/move',
      headers: as('user-a'),
      payload: { transition: 5 }
    })
    expect(bad.json()).toEqual(INVALID)
    expect(transition.runRecordTransition).not.toHaveBeenCalled()
  })

  it('a read-only share may not move the record', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/3/move',
      headers: as('user-a'),
      payload: { transition: 't-submit' }
    })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual(NOT_ALLOWED)
    expect(transition.runRecordTransition).not.toHaveBeenCalled()
  })

  it('answers the step external label when the step has one', async () => {
    vi.mocked(transition.runRecordTransition).mockResolvedValueOnce({
      status: 200,
      body: { data: { new_state: { label: 'Internal review', external_label: 'Under review' } } }
    })
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/1/move',
      headers: as('user-a'),
      payload: { transition: 't-submit' }
    })
    expect(res.json()).toEqual({ data: { ok: true, state: 'Under review' } })
  })

  it("a refusal from the move answers the envelope without the move's text", async () => {
    vi.mocked(transition.runRecordTransition).mockResolvedValueOnce({
      status: 422,
      body: { error: 'A note is required by approver Jane Staff' }
    })
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/records/quotes/1/move',
      headers: as('user-a'),
      payload: { transition: 't-submit' }
    })
    expect(res.json()).toEqual(INVALID)
    expect(res.body).not.toContain('Jane')
    expect(notify.notifyPartnerOrg).not.toHaveBeenCalled()
  })
})

// ─── form ─────────────────────────────────────────────────────────────────────

describe('GET /records/:collection/:id/form', () => {
  it('answers the form judged as the caller with no hidden field anywhere in it', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1/form?viewport=phone',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain('secret')
    expect(res.body).not.toContain('Internal')
    expect(res.body).not.toContain('derived-hidden-value')
    const data = res.json().data
    expect(data.fields.map((f: { field: string }) => f.field)).toEqual(['title', 'amount'])
    expect(data.groups.map((g: { key: string }) => g.key)).toEqual(['main', 'tabs', 'tab1'])
    expect(data.derived).toEqual({ amount: 12 })
    expect(data.layout).toEqual({ id: 41 })
    expect(data.can_update).toBe(true)
    expect(data.summary).toEqual({
      visible: 2,
      hidden: 0,
      required: ['title'],
      locked: ['amount'],
      missing: []
    })
    expect(data).not.toHaveProperty('as')
    expect(data).not.toHaveProperty('note')
    expect(data).not.toHaveProperty('_values')
    const [user, isAdmin, opts] = vi.mocked(formState.computeFormState).mock.calls[0]
    expect((user as { id: string }).id).toBe('user-a')
    expect(isAdmin).toBe(false)
    expect(opts).toMatchObject({ collection: 'quotes', item: '1', viewport: 'phone' })
  })

  it('a read-only share reads the form locked, can_update false, no layout name', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/3/form',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.can_update).toBe(false)
    expect(data.fields.every((f: { locked: boolean }) => f.locked)).toBe(true)
    expect(data.groups.every((g: { locked: boolean }) => g.locked)).toBe(true)
    expect(data.summary.locked).toEqual(['title', 'amount'])
    expect(data.layout).toEqual({ id: 41 })
    expect(res.body).not.toContain('Supplier form')
  })

  it("uses the view's partner form when one is set (by slug)", async () => {
    await setViews({ form_layout: 'supplier_form' })
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1/form',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    expect(vi.mocked(formState.computeFormState).mock.calls[0][2]).toMatchObject({ layoutId: 41 })
  })

  it("another organisation's record is NOT_FOUND", async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/2/form',
      headers: as('user-a')
    })
    expect(res.json()).toEqual(NOT_FOUND)
    expect(formState.computeFormState).not.toHaveBeenCalled()
  })
})

// ─── write values (nested writes, sharing field, links) ───────────────────────

describe('write values', () => {
  const patch = (id: number, payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: `/api/partner/records/quotes/${id}`,
      headers: as('user-a'),
      payload
    })

  it('a nested relational write or an array is INVALID and nothing is written', async () => {
    for (const payload of [
      { linked_quote: { create: [{ title: 'planted', supplier: 'sup-b' }] } },
      { linked_quote: { update: { id: 2, title: 'x' } } },
      { amount: [1, 2] },
      { title: { _eq: 'x' } }
    ]) {
      const res = await patch(1, payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json()).toEqual(INVALID)
    }
    const created = await app.inject({
      method: 'POST',
      url: '/api/partner/records/replies',
      headers: as('user-a'),
      payload: { body: { create: [{ body: 'nested' }] }, quote: 1 }
    })
    expect(created.json()).toEqual(INVALID)
    expect(items.updateOne).not.toHaveBeenCalled()
    expect(items.createOne).not.toHaveBeenCalled()
  })

  it('the sharing field is never writable, even when the view lists it', async () => {
    const res = await patch(1, { supplier: 'sup-b' })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual(NOT_ALLOWED)
    expect(items.updateOne).not.toHaveBeenCalled()
  })

  it('a link to a row the organisation cannot see is NOT_FOUND; a visible one is written', async () => {
    for (const target of [2, 4, 999]) {
      const res = await patch(1, { linked_quote: target })
      expect(res.json(), String(target)).toEqual(NOT_FOUND)
    }
    expect(items.updateOne).not.toHaveBeenCalled()
    const ok = await patch(1, { linked_quote: 3 })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data.linked_quote).toBe(3)
    const cleared = await patch(1, { linked_quote: null })
    expect(cleared.statusCode).toBe(200)
  })
})

// ─── gates ────────────────────────────────────────────────────────────────────

describe('gates', () => {
  it('a limiter whose Redis fails answers BUSY without its text', async () => {
    redisThrows = true
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual(BUSY)
    expect(res.body).not.toContain('ECONNREFUSED')
    expect(items.readOne).not.toHaveBeenCalled()
  })
  it('an internal host answers 404 NOT_FOUND', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: { host: HOST, 'x-test-user': 'user-a' }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('no signed-in user is refused, never treated as internal', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as(null)
    })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual(NOT_ALLOWED)
  })

  it('a staff (internal) account on the partner host is NOT_FOUND', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as('staff-1')
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('rate limits per user, and the limit is one user only', async () => {
    const first = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a')
    })
    expect(first.statusCode).toBe(200)
    const key = [...counters.keys()].find((k) => k.endsWith(':user-a'))
    expect(key).toBeTruthy()
    counters.set(key as string, PARTNER_API_RATE_MAX)
    const over = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/1',
      headers: as('user-a')
    })
    expect(over.statusCode).toBe(429)
    expect(over.json().error.code).toBe('RATE_LIMITED')
    const other = await app.inject({
      method: 'GET',
      url: '/api/partner/records/quotes/2',
      headers: as('user-b')
    })
    expect(other.statusCode).toBe(200)
  })
})
