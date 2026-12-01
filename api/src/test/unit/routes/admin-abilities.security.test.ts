import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Special permissions group 2 (Task 14): admin-only abilities a permission opens one at a time.
// For each key: a non-holder is refused exactly as before, a holder gets the one ability and
// nothing else from that route group, View-as of a holder behaves as the holder (the person's own
// keys decide), and an API key limited to named collections stays out. Real gates, real
// refusal order (adminOrPermissionRefusal), an in-memory SQLite database.

const ADMIN = 'aaaaaaaa-0000-4000-8000-00000000000a'
const HOLDER = 'bbbbbbbb-0000-4000-8000-00000000000b'
const OTHER = 'cccccccc-0000-4000-8000-00000000000c'

const h = vi.hoisted(() => ({
  who: null as null | { id: string; role: string; email?: string; api_key_scopes?: unknown },
  admin: false,
  masqueradeAdminId: null as string | null,
  /** `${userId}:${key}` pairs the person holds. */
  holds: new Set<string>(),
  knex: null as unknown
}))

vi.mock('../../../db/index.js', async (orig) => {
  const real = await orig<typeof import('../../../db/index.js')>()
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { ...real, db: h.knex }
})
vi.mock('../../../services/activity.js', async (orig) => ({
  ...(await orig<object>()),
  logActivity: vi.fn(async () => 1)
}))
vi.mock('../../../services/special-permissions.js', async (orig) => ({
  ...(await orig<object>()),
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && h.holds.has(`${user.id}:${key}`))
  )
}))
// Activity reads (core.activity.read_all): two entries, one an update made under View-as that
// changed a readable and an unreadable field, one a View-as move's attribution row.
const ACTIVITY_ROWS = [
  {
    id: 1,
    action: 'update',
    collection: 'things',
    item: '7',
    user: 'cccccccc-0000-4000-8000-00000000000c',
    group_key: 'g1',
    ip: '10.0.0.1',
    user_agent: 'UA',
    auth_method: 'masquerade',
    actor: JSON.stringify({ kind: 'view_as', id: 'x', on_behalf_of: 'admin' }),
    changes: [
      { field: 'name', label: 'Name', from: 'A', to: 'B' },
      { field: 'salary', label: 'Salary', from: '1', to: '99999' }
    ]
  },
  { id: 2, action: 'view-as-move', collection: 'nivaro_workflow_history', item: '9' }
]
vi.mock('../../../routes/activity.js', async (orig) => ({
  ...(await orig<object>()),
  pageRows: vi.fn(async (ids: number[]) =>
    ACTIVITY_ROWS.filter((r) => ids.includes(r.id)).map((r) => ({ ...r }))
  )
}))
vi.mock('../../../services/activity-table.js', async (orig) => ({
  ...(await orig<object>()),
  readTablePage: vi.fn(async () => ({
    ids: [1],
    total: 1,
    hasMore: false,
    groupCounts: new Map(),
    defaultedFrom: null
  })),
  changedFieldsFor: vi.fn(
    async (ids: number[]) => new Map(ids.map((i) => [i, ['name', 'salary']]))
  ),
  requestsFor: vi.fn(async () => new Map()),
  revisionFor: vi.fn(async () => ({
    id: 1,
    previous_id: null,
    delta: JSON.stringify({ name: 'B', salary: 99 }),
    previous_data: JSON.stringify({ name: 'A', salary: 1 }),
    data: JSON.stringify({ name: 'B', salary: 99 })
  })),
  relatedIds: vi.fn(async () => ({
    sameRequest: [2],
    sameGroup: { count: 5, ids: [] },
    before: null,
    after: null,
    onRecord: 1
  })),
  readFacets: vi.fn(async () => ({
    facets: {
      action: [],
      collection: [],
      user: [],
      source: [],
      actor_kind: [
        { value: 'person', count: 3 },
        { value: 'view_as', count: 1 }
      ]
    },
    from: null,
    defaulted: false
  }))
}))
// Mail resend (core.mail.resend): a holder reads record things/7, never things/8; sending is faked.
vi.mock('../../../services/erp-record-gate.js', () => ({
  recordRefusal: vi.fn(async (req: { isAdmin?: boolean }, c: string, i: string) =>
    req.isAdmin || (c === 'things' && i === '7')
      ? null
      : { code: 404, body: { error: 'Not found' } }
  )
}))
vi.mock('../../../services/mail-retry.js', async (orig) => ({
  ...(await orig<object>()),
  takeSendLock: vi.fn(async () => async () => {}),
  replayMailLogRow: vi.fn(async () => ({ status: 'sent', log_id: 999 }))
}))
vi.mock('../../../services/mail-retry-state.js', async (orig) => ({
  ...(await orig<object>()),
  clearPendingRetry: vi.fn(async () => {}),
  hasRetryColumns: vi.fn(async () => false)
}))
vi.mock('../../../services/mail-resends.js', async (orig) => ({
  ...(await orig<object>()),
  hasResendColumns: vi.fn(async () => false),
  resendsOf: vi.fn(async () => []),
  deliveredAfter: vi.fn(async () => null)
}))
// The test database is SQLite, whatever the configured client says.
vi.mock('../../../services/search-like.js', async (orig) => ({
  ...(await orig<object>()),
  onMssql: () => false
}))
// Reads as the holder: in `things` they can read record 1 only.
vi.mock('../../../services/items.js', async (orig) => ({
  ...(await orig<object>()),
  createOne: vi.fn(async () => ({ id: 99 })),
  readItems: vi.fn(
    async (_u: unknown, c: string, q: { filter?: { id?: { _in?: unknown[] } } }) => ({
      data: (q.filter?.id?._in ?? [])
        .map(String)
        .filter((id) => c === 'things' && id === '1')
        .map((id) => ({ id }))
    })
  )
}))
// Activity reach: `things` is readable only where id = 1 (a row filter); `secrets` not at all.
vi.mock('../../../services/record-access.js', async (orig) => ({
  ...(await orig<object>()),
  compileAccessGates: vi.fn(async (user: unknown, c: string) => ({
    collection: c,
    user,
    bypass: false,
    permitted: c === 'things',
    rowFilter: c === 'things' ? { id: { _eq: 1 } } : null,
    scopes: [],
    strict: null
  })),
  applyAccessGates: vi.fn((q: Knex.QueryBuilder, g: { collection: string }) => {
    q.where(`${g.collection}.id`, 1)
  })
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  // Holder and other read `name` in `things`, never `salary`.
  getAllowedFields: vi.fn(async (_u: unknown, _a: string, c: string) =>
    c === 'things' ? ['id', 'name', 'code'] : []
  ),
  // Holder and other may create (and update) records in `things` only.
  can: vi.fn(
    async (user: { id?: string } | null, action: string, collection: string) =>
      Boolean(user?.id) && collection === 'things' && ['create', 'update', 'read'].includes(action)
  )
}))
vi.mock('../../../middleware/authenticate.js', async (orig) => {
  const real = await orig<typeof import('../../../middleware/authenticate.js')>()
  const httpError = (statusCode: number, message: string, code: string) =>
    Object.assign(new Error(message), { statusCode, code })
  const authenticate = async (req: FastifyRequest) => {
    if (!h.who) throw httpError(401, 'Unauthorized', 'UNAUTHENTICATED')
    req.user = { ...h.who } as never
    req.isAdmin = h.admin
    if (h.masqueradeAdminId) {
      req.masqueradeAdminId = h.masqueradeAdminId
      req.authMethod = 'masquerade' as never
    } else req.authMethod = 'session' as never
  }
  return {
    ...real,
    isActiveAdmin: async (id: string) => id === 'aaaaaaaa-0000-4000-8000-00000000000a',
    authenticate,
    requireAuth: authenticate,
    requireAdmin: async (req: FastifyRequest) => {
      await authenticate(req)
      const r = real.adminRefusal(req)
      if (r) throw httpError(403, r.error, r.code)
    },
    requireAdminOrPermission: (key: string) => async (req: FastifyRequest) => {
      await authenticate(req)
      const r = await real.adminOrPermissionRefusal(req, key)
      if (r) throw httpError(403, r.error, r.code)
    }
  }
})

await import('../../../db/index.js')
const db = () => h.knex as Knex

function as(
  who: 'admin' | 'holder' | 'other',
  opts: { viewAs?: boolean; scopedKey?: boolean } = {}
) {
  const id = who === 'admin' ? ADMIN : who === 'holder' ? HOLDER : OTHER
  h.who = {
    id,
    role: who === 'admin' ? 'admin-role' : 'staff-role',
    email: `${who}@example.test`,
    ...(opts.scopedKey ? { api_key_scopes: [{ collection: 'things', actions: ['read'] }] } : {})
  }
  h.admin = who === 'admin'
  h.masqueradeAdminId = opts.viewAs ? ADMIN : null
}

beforeEach(() => {
  h.holds.clear()
  as('other')
})

// Shared tables every group may join, made once whatever describe runs first.
beforeAll(async () => {
  await db().schema.createTable('nivaro_users', (t) => {
    t.uuid('id')
    for (const c of ['first_name', 'last_name', 'email', 'status', 'account_kind']) t.string(c)
    t.uuid('role')
    t.boolean('is_redacted')
    t.boolean('is_placeholder')
  })
  await db().schema.createTable('nivaro_roles', (t) => {
    t.uuid('id')
    t.string('name')
    t.boolean('admin_access')
  })
})

afterAll(async () => {
  await db().destroy()
})

// ─── core.replays.watch ──────────────────────────────────────────────────────

describe('core.replays.watch', () => {
  const KEY = 'core.replays.watch'
  let app: FastifyInstance
  const REC = '11111111-0000-4000-8000-000000000001'
  const PLAIN = '11111111-0000-4000-8000-000000000002'
  const ADMINS = '11111111-0000-4000-8000-000000000003'
  const ADMIN_ROLE = 'eeeeeeee-0000-4000-8000-00000000000e'

  beforeAll(async () => {
    await db().schema.createTable('nivaro_session_recordings', (t) => {
      t.uuid('id')
      t.uuid('user')
      t.string('app')
      t.string('origin')
      t.text('meta')
      t.uuid('masquerade_admin')
      t.datetime('started_at')
      t.datetime('ended_at')
      t.datetime('last_event_at')
      t.integer('event_count')
      t.integer('byte_size')
      t.boolean('truncated')
      t.integer('active_ms')
      t.integer('chapter_count')
    })
    if (!(await db().schema.hasTable('nivaro_users')))
      await db().schema.createTable('nivaro_users', (t) => {
        t.uuid('id')
        t.string('first_name')
        t.string('last_name')
        t.string('email')
        t.uuid('role')
        t.string('status')
      })
    await db()('nivaro_roles').insert({ id: ADMIN_ROLE, name: 'Admin', admin_access: true })
    await db()('nivaro_users').insert([
      {
        id: ADMIN,
        first_name: 'Ada',
        last_name: 'Admin',
        email: 'admin@example.test',
        role: ADMIN_ROLE
      },
      { id: OTHER, first_name: 'Oli', last_name: 'Other', email: 'other@example.test' }
    ])
    const base = { app: 'admin', origin: 'http://x.test', started_at: new Date(), byte_size: 10 }
    await db()('nivaro_session_recordings').insert([
      // Recorded while an administrator viewed as OTHER.
      { ...base, id: REC, user: OTHER, masquerade_admin: ADMIN },
      { ...base, id: PLAIN, user: OTHER },
      // An administrator's own session.
      { ...base, id: ADMINS, user: ADMIN }
    ])
    const { sessionRecordingRoutes } = await import('../../../routes/session-recordings.js')
    const { sessionReplayNotesRoutes } = await import('../../../routes/session-replay-notes.js')
    app = Fastify()
    await app.register(sessionRecordingRoutes, { prefix: '/session-recordings' })
    await app.register(sessionReplayNotesRoutes, { prefix: '/session-recordings' })
    await app.ready()
  })
  afterAll(async () => app.close())

  it('a non-holder is refused exactly as before', async () => {
    for (const url of ['/session-recordings/origins', `/session-recordings/${REC}`]) {
      const res = await app.inject({ url })
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('ADMIN_ONLY')
    }
  })

  it('a holder reads plain recordings, never View-as or administrators’ sessions', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    const origins = await app.inject({ url: '/session-recordings/origins' })
    expect(origins.statusCode).toBe(200)
    expect(origins.json().data.map((o: { c: number }) => Number(o.c))).toEqual([1])
    const one = await app.inject({ url: `/session-recordings/${PLAIN}` })
    expect(one.statusCode).toBe(200)
    expect(one.json().data).not.toHaveProperty('masquerade_admin')
    expect(one.json().data).not.toHaveProperty('masquerade_admin_name')
    const list = await app.inject({ url: '/session-recordings' })
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().data.map((r: { id: string }) => r.id)).toEqual([PLAIN])
    const people = await app.inject({ url: '/session-recordings/people' })
    expect(people.statusCode, people.body).toBe(200)
    expect(people.json().data.map((p: { user: string }) => p.user)).toEqual([OTHER])
    for (const id of [REC, ADMINS])
      for (const tail of ['', '/events', '/events-rail', '/notes']) {
        const res = await app.inject({ url: `/session-recordings/${id}${tail}` })
        expect(res.statusCode, `${id}${tail}`).toBe(404)
      }
  })

  it('an administrator still sees the View-as administrator', async () => {
    as('admin')
    const one = await app.inject({ url: `/session-recordings/${REC}` })
    expect(one.json().data.masquerade_admin).toBe(ADMIN)
  })

  it('a holder gets nothing else: delete, export and note writes stay admin-only', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    const del = await app.inject({ method: 'DELETE', url: `/session-recordings/${REC}` })
    expect(del.statusCode).toBe(403)
    const pw = await app.inject({ url: `/session-recordings/${REC}/playwright` })
    expect(pw.statusCode).toBe(403)
    const note = await app.inject({
      method: 'POST',
      url: `/session-recordings/${REC}/notes`,
      payload: { at_ms: 0, text: 'x' }
    })
    expect(note.statusCode).toBe(403)
    expect(await db()('nivaro_session_recordings').where({ id: REC }).first()).toBeTruthy()
  })

  it('View-as of a holder behaves as the holder; of a non-holder as the non-holder', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await app.inject({ url: '/session-recordings/origins' })).statusCode).toBe(200)
    as('other', { viewAs: true })
    expect((await app.inject({ url: '/session-recordings/origins' })).statusCode).toBe(403)
  })

  it('an API key limited to named collections stays out, holder or not', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { scopedKey: true })
    const res = await app.inject({ url: '/session-recordings/origins' })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('API_KEY_SCOPE_MISSING')
  })
})

// ─── core.imports.run ────────────────────────────────────────────────────────

describe('core.imports.run', () => {
  const KEY = 'core.imports.run'
  let app: FastifyInstance
  const MINE = '22222222-0000-4000-8000-000000000001'
  const THEIRS = '22222222-0000-4000-8000-000000000002'

  beforeAll(async () => {
    await db().schema.createTable('nivaro_import_jobs', (t) => {
      t.uuid('id')
      t.string('collection')
      t.string('file_name')
      t.text('csv_data')
      t.text('transforms')
      t.text('column_map')
      t.string('duplicate_strategy')
      t.string('id_field')
      t.boolean('through_items')
      t.string('status')
      t.integer('processed_rows')
      t.integer('created_rows')
      t.integer('updated_rows')
      t.integer('skipped_rows')
      t.integer('error_rows')
      t.text('errors')
      t.text('rollback_data')
      t.datetime('rolled_back_at')
      t.uuid('created_by')
      t.datetime('created_at')
      t.integer('total_rows')
    })
    const base = { collection: 'things', status: 'complete', csv_data: 'a\n1', errors: '[]' }
    await db()('nivaro_import_jobs').insert([
      { ...base, id: MINE, created_by: HOLDER, created_at: new Date() },
      { ...base, id: THEIRS, created_by: OTHER, created_at: new Date() }
    ])
    const { importsRoutes } = await import('../../../routes/imports.js')
    app = Fastify()
    app.decorate('redis', null as never)
    await app.register(importsRoutes, { prefix: '/imports' })
    await app.ready()
  })
  afterAll(async () => app.close())

  const holder = () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
  }

  it('a non-holder is refused exactly as before', async () => {
    const res = await app.inject({ url: '/imports' })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('ADMIN_ONLY')
  })

  it('a holder lists and opens only their own jobs', async () => {
    holder()
    const list = await app.inject({ url: '/imports' })
    expect(list.statusCode).toBe(200)
    expect(list.json().data.map((j: { id: string }) => j.id)).toEqual([MINE])
    expect((await app.inject({ url: `/imports/${MINE}` })).statusCode).toBe(200)
    for (const [method, url] of [
      ['GET', `/imports/${THEIRS}`],
      ['GET', `/imports/${THEIRS}/failed-rows`],
      ['GET', `/imports/${THEIRS}/file`],
      ['POST', `/imports/${THEIRS}/cancel`],
      ['POST', `/imports/${THEIRS}/repair-row`],
      ['DELETE', `/imports/${THEIRS}`]
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined })
      expect(res.statusCode, `${method} ${url}`).toBe(404)
    }
    expect(await db()('nivaro_import_jobs').where({ id: THEIRS }).first()).toBeTruthy()
  })

  it('an administrator still reaches every job', async () => {
    as('admin')
    const list = await app.inject({ url: '/imports' })
    expect(list.json().data).toHaveLength(2)
    expect((await app.inject({ url: `/imports/${THEIRS}` })).statusCode).toBe(200)
  })

  it('a holder gets nothing else: URL fetch and rollback stay admin-only', async () => {
    holder()
    const fromUrl = await app.inject({
      method: 'POST',
      url: '/imports/from-url',
      payload: { url: 'http://example.test/a.csv' }
    })
    expect(fromUrl.statusCode).toBe(403)
    const rollback = await app.inject({ method: 'POST', url: `/imports/${MINE}/rollback` })
    expect(rollback.statusCode).toBe(403)
  })

  it('a holder job always writes through the items service, as them', async () => {
    holder()
    const res = await app.inject({
      method: 'POST',
      url: '/imports',
      payload: {
        collection: 'things',
        csv_data: 'Name\nx',
        column_map: { Name: 'name' },
        duplicate_strategy: 'skip',
        through_items: false
      }
    })
    expect(res.statusCode).toBe(201)
    const row = await db()('nivaro_import_jobs').where({ id: res.json().data.id }).first()
    expect(Boolean(row.through_items)).toBe(true)
    expect(String(row.created_by).toLowerCase()).toBe(HOLDER)
  })

  it('a holder preview gives row counts judged against what they can read', async () => {
    if (!(await db().schema.hasTable('things')))
      await db().schema.createTable('things', (t) => {
        t.increments('id')
        t.string('code')
        t.string('name')
        t.string('salary')
      })
    await db()('things').insert([
      { id: 1, code: 'A', name: 'old', salary: '1' },
      { id: 2, code: 'B', name: 'hidden', salary: '2' }
    ])
    holder()
    const preview = (body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/imports/preview',
        payload: {
          collection: 'things',
          csv_data: 'Code,Name\nA,x\nB,y\nC,z',
          column_map: { Code: 'code', Name: 'name' },
          match_fields: ['code'],
          duplicate_strategy: 'skip',
          ...body
        }
      })
    const res = await preview({})
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    // B matches a record they cannot read: counted with the new rows, never as matched.
    expect(data).toMatchObject({ total: 3, matched: 1, new: 2 })
    for (const k of ['diffs', 'field_change_counts', 'changed', 'unchanged', 'conflicts'])
      expect(data, k).not.toHaveProperty(k)
    expect(JSON.stringify(data)).not.toContain('hidden')
    // Repeated rows (C twice) are neither new nor matched.
    const repeated = await preview({ csv_data: 'Code,Name\nA,x\nB,y\nC,z\nC,w' })
    expect(repeated.json().data).toMatchObject({ total: 4, matched: 1, new: 1 })
    // No matching on a field they cannot read.
    const oracle = await preview({ column_map: { Code: 'salary' }, match_fields: ['salary'] })
    expect(oracle.statusCode).toBe(403)
    // An administrator still gets the full preview.
    as('admin')
    expect((await preview({})).json().data).toHaveProperty('diffs')
  })

  it('repair-row never names a record the holder cannot read', async () => {
    if (!(await db().schema.hasTable('nivaro_relations')))
      await db().schema.createTable('nivaro_relations', (t) => {
        t.increments('id')
        for (const c of ['many_collection', 'many_field', 'one_collection', 'one_field'])
          t.string(c)
        for (const c of ['junction_field', 'one_allowed_collections', 'one_collection_field'])
          t.string(c)
      })
    await db()('nivaro_import_jobs')
      .where({ id: MINE })
      .update({ id_field: 'code', duplicate_strategy: 'skip' })
    holder()
    const repair = (code: string) =>
      app.inject({
        method: 'POST',
        url: `/imports/${MINE}/repair-row`,
        payload: { values: { code, name: 'q' } }
      })
    // B matches only a record they cannot read: exactly like no match (a create, as them).
    const hidden = await repair('B')
    expect(hidden.statusCode, hidden.body).toBe(200)
    expect(hidden.json()).toMatchObject({ outcome: 'created', data: { id: 99 } })
    expect(String((await repair('A')).json().data.id)).toBe('1')
    // A second record coded A they cannot read: no AMBIGUOUS_MATCH for them, an admin gets it.
    await db()('things').insert({ id: 3, code: 'A', name: 'hidden twin' })
    const twin = await repair('A')
    expect(twin.json()).toMatchObject({ outcome: 'skipped', data: { id: '1' } })
    as('admin')
    expect((await repair('A')).json().code).toBe('AMBIGUOUS_MATCH')
    await db()('things').where({ id: 3 }).delete()
  })

  it('a holder needs create on the collection', async () => {
    holder()
    const res = await app.inject({
      method: 'POST',
      url: '/imports',
      payload: { collection: 'secrets', csv_data: 'Name\nx', column_map: { Name: 'name' } }
    })
    expect(res.statusCode).toBe(403)
  })

  it('View-as of a holder behaves as the holder; a scoped key stays out', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await app.inject({ url: '/imports' })).statusCode).toBe(200)
    as('holder', { scopedKey: true })
    expect((await app.inject({ url: '/imports' })).json().code).toBe('API_KEY_SCOPE_MISSING')
  })
})

describe('core.imports.run — staged imports', () => {
  const KEY = 'core.imports.run'
  let app: FastifyInstance

  beforeAll(async () => {
    await db().schema.createTable('nivaro_import_queue', (t) => {
      t.increments('id')
      for (const c of ['definition', 'sort', 'row_count', 'duration', 'legacy_id']) t.integer(c)
      for (const c of ['import_key', 'status', 'file', 'ran_via']) t.string(c)
      t.text('logs')
      for (const c of ['started_at', 'finished_at', 'created_at', 'updated_at', 'reverted_at'])
        t.datetime(c)
      t.uuid('created_by')
    })
    await db().schema.createTable('nivaro_import_definitions', (t) => {
      t.increments('id')
      for (const c of ['key', 'label', 'staging_table', 'procedure', 'processor', 'loader'])
        t.string(c)
      t.text('procedure_body')
      t.boolean('is_active')
      t.integer('sort')
    })
    await db().schema.createTable('nivaro_files', (t) => {
      t.uuid('id')
      t.string('filename_download')
      t.integer('filesize')
    })
    await db()('nivaro_import_definitions').insert([
      {
        key: 'invoices',
        label: 'Invoices',
        procedure: 'sp_secret',
        procedure_body: 'CREATE PROCEDURE sp_secret AS SELECT 1',
        is_active: true,
        sort: 1
      },
      { key: 'people', label: 'People', processor: 'service', is_active: true, sort: 2 }
    ])
    await db()('nivaro_import_queue').insert([
      {
        import_key: 'invoices',
        status: 'failed',
        file: 'f1',
        created_by: HOLDER,
        created_at: new Date()
      },
      { import_key: 'invoices', status: 'failed', created_by: OTHER, created_at: new Date() }
    ])
    const { stagedImportRoutes } = await import('../../../routes/staged-imports.js')
    app = Fastify()
    app.decorate('redis', null as never)
    await app.register((await import('@fastify/multipart')).default)
    await app.register(stagedImportRoutes, { prefix: '/staged-imports' })
    await app.ready()
  })
  afterAll(async () => app.close())

  it('a non-holder is refused exactly as before', async () => {
    for (const url of ['/staged-imports', '/staged-imports/definitions']) {
      const res = await app.inject({ url })
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('ADMIN_ONLY')
    }
  })

  it('a holder lists only their own runs and acts only on them', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    const list = await app.inject({ url: '/staged-imports' })
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().total).toBe(1)
    expect(String(list.json().data[0].created_by).toLowerCase()).toBe(HOLDER)
    const theirs = await db()('nivaro_import_queue').where({ created_by: OTHER }).first()
    for (const op of ['requeue', 'cancel']) {
      const res = await app.inject({
        method: 'POST',
        url: `/staged-imports/${theirs.id}/${op}`
      })
      expect(res.statusCode, op).toBe(404)
    }
    expect((await db()('nivaro_import_queue').where({ id: theirs.id }).first()).status).toBe(
      'failed'
    )
  })

  it('a holder sees processor definitions by name only, never procedure ones', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    const res = await app.inject({ url: '/staged-imports/definitions?all=true' })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([
      { id: 2, key: 'people', label: 'People', description: null, is_active: true }
    ])
  })

  it('a holder never runs a procedure-backed definition (upload, preview, requeue)', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    const boundary = 'XBOUNDARY'
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="import_key"',
      '',
      'invoices',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="a.csv"',
      'Content-Type: text/csv',
      '',
      'a,b',
      '1,2',
      `--${boundary}--`,
      ''
    ].join('\r\n')
    for (const url of ['/staged-imports', '/staged-imports/preview']) {
      const res = await app.inject({
        method: 'POST',
        url,
        payload: body,
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
      })
      expect(res.statusCode, url).toBe(403)
      expect(res.json().code).toBe('IMPORT_DEFINITION_ADMIN_ONLY')
    }
    const mine = await db()('nivaro_import_queue').where({ created_by: HOLDER }).first()
    const rq = await app.inject({ method: 'POST', url: `/staged-imports/${mine.id}/requeue` })
    expect(rq.statusCode).toBe(403)
    expect((await db()('nivaro_import_queue').where({ id: mine.id }).first()).status).toBe('failed')
  })

  it('definitions, processors and rehearsals stay admin-only for a holder', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    for (const [method, url] of [
      ['GET', '/staged-imports/processors'],
      ['POST', '/staged-imports/definitions'],
      ['GET', '/staged-imports/stats']
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined })
      expect(res.statusCode, url).toBe(403)
    }
  })

  it('an administrator still lists every run with full definitions', async () => {
    as('admin')
    expect((await app.inject({ url: '/staged-imports' })).json().total).toBe(2)
    const defs = await app.inject({ url: '/staged-imports/definitions' })
    expect(defs.json().data[0].procedure_body).toContain('sp_secret')
  })
})

// ─── core.reports.schedule ───────────────────────────────────────────────────

describe('core.reports.schedule', () => {
  const KEY = 'core.reports.schedule'
  let app: FastifyInstance
  let theirs: number

  beforeAll(async () => {
    await db().schema.createTable('nivaro_scheduled_reports', (t) => {
      t.increments('id')
      for (const c of ['name', 'report_type', 'collection', 'queue_id', 'cron_schedule'])
        t.string(c)
      for (const c of ['filters', 'fields', 'recipients', 'last_run_status']) t.text(c)
      t.string('orientation')
      t.integer('row_limit')
      t.boolean('is_active')
      t.uuid('created_by')
      for (const c of ['created_at', 'updated_at', 'last_run_at']) t.datetime(c)
    })
    const [row] = await db()('nivaro_scheduled_reports')
      .insert({
        name: 'Theirs',
        report_type: 'collection',
        collection: 'things',
        recipients: '["other@example.test"]',
        cron_schedule: '0 9 * * 1',
        created_by: OTHER
      })
      .returning('id')
    theirs = typeof row === 'object' ? (row as { id: number }).id : row
    const { scheduledReportsRoutes } = await import('../../../routes/scheduled-reports.js')
    app = Fastify()
    await app.register(scheduledReportsRoutes, { prefix: '/scheduled-reports' })
    await app.ready()
  })
  afterAll(async () => app.close())

  const holder = () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
  }
  const create = (body: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/scheduled-reports',
      payload: {
        name: 'Mine',
        report_type: 'collection',
        collection: 'things',
        cron_schedule: '0 9 * * 1',
        recipients: ['holder@example.test'],
        ...body
      }
    })

  it('a non-holder is refused exactly as before', async () => {
    const res = await app.inject({ url: '/scheduled-reports' })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('ADMIN_ONLY')
  })

  it('a holder schedules their own report and sees only their own', async () => {
    holder()
    expect((await create({})).statusCode).toBe(201)
    const list = await app.inject({ url: '/scheduled-reports' })
    expect(list.json().data.map((r: { name: string }) => r.name)).toEqual(['Mine'])
  })

  it('a holder cannot touch someone else’s schedule', async () => {
    holder()
    for (const [method, url] of [
      ['PATCH', `/scheduled-reports/${theirs}`],
      ['DELETE', `/scheduled-reports/${theirs}`],
      ['POST', `/scheduled-reports/${theirs}/run`]
    ] as const) {
      const res = await app.inject({ method, url, payload: { name: 'x' } })
      expect(res.statusCode, `${method} ${url}`).toBe(404)
    }
    expect((await db()('nivaro_scheduled_reports').where({ id: theirs }).first()).name).toBe(
      'Theirs'
    )
  })

  it('a holder gets nothing else: no ops brief, no unreadable collection, no strangers', async () => {
    holder()
    expect((await create({ report_type: 'ops_brief' })).statusCode).toBe(403)
    expect((await create({ collection: 'secrets' })).statusCode).toBe(403)
    expect((await create({ recipients: ['stranger@elsewhere.test'] })).statusCode).toBe(403)
  })

  it('a run judges a non-admin creator again and pauses the schedule', async () => {
    if (!(await db()('nivaro_users').where({ id: HOLDER }).first()))
      await db()('nivaro_users').insert({ id: HOLDER, email: 'holder@example.test' })
    if (!(await db()('nivaro_users').where({ id: OTHER }).first()))
      await db()('nivaro_users').insert({ id: OTHER, email: 'other@example.test' })
    const { runScheduledReport } = await import('../../../services/scheduled-reports.js')
    const run = async (id: number) =>
      runScheduledReport(await db()('nivaro_scheduled_reports').where({ id }).first())
    // The creator (OTHER) does not hold it.
    const r1 = await run(theirs)
    expect(r1.error).toMatch(/Paused/)
    const row1 = await db()('nivaro_scheduled_reports').where({ id: theirs }).first()
    expect(Boolean(row1.is_active)).toBe(false)
    expect(row1.last_run_status).toMatch(/^paused: its creator no longer may schedule reports/)
    // A holder whose recipients are no longer people they can see.
    h.holds.add(`${HOLDER}:${KEY}`)
    const [x] = await db()('nivaro_scheduled_reports')
      .insert({
        name: 'Stale',
        report_type: 'collection',
        collection: 'things',
        recipients: '["stranger@elsewhere.test"]',
        cron_schedule: '0 9 * * 1',
        is_active: true,
        created_by: HOLDER
      })
      .returning('id')
    const id = typeof x === 'object' ? (x as { id: number }).id : (x as number)
    const r2 = await run(id)
    expect(r2.error).toMatch(/Paused: its creator cannot see stranger@elsewhere.test/)
    expect(Boolean((await db()('nivaro_scheduled_reports').where({ id }).first()).is_active)).toBe(
      false
    )
  })

  it('a run pauses the schedule of a suspended non-admin creator', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { runScheduledReport } = await import('../../../services/scheduled-reports.js')
    const [x] = await db()('nivaro_scheduled_reports')
      .insert({
        name: 'Gone',
        report_type: 'collection',
        collection: 'things',
        recipients: '["holder@example.test"]',
        cron_schedule: '0 9 * * 1',
        is_active: true,
        created_by: HOLDER
      })
      .returning('id')
    const id = typeof x === 'object' ? (x as { id: number }).id : (x as number)
    await db()('nivaro_users').where({ id: HOLDER }).update({ status: 'suspended' })
    const r = await runScheduledReport(await db()('nivaro_scheduled_reports').where({ id }).first())
    await db()('nivaro_users').where({ id: HOLDER }).update({ status: null })
    expect(r.error).toBe('Paused: its creator is no longer active')
    expect(Boolean((await db()('nivaro_scheduled_reports').where({ id }).first()).is_active)).toBe(
      false
    )
  })

  it('an administrator still sees every schedule', async () => {
    as('admin')
    const list = await app.inject({ url: '/scheduled-reports' })
    expect(list.json().data.length).toBeGreaterThanOrEqual(2)
  })

  it('View-as of a holder behaves as the holder; a scoped key stays out', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await app.inject({ url: '/scheduled-reports' })).statusCode).toBe(200)
    as('holder', { scopedKey: true })
    const res = await app.inject({ url: '/scheduled-reports' })
    expect(res.json().code).toBe('API_KEY_SCOPE_MISSING')
  })
})

// ─── core.dashboards.share_public (every role on day one: case b) ────────────

describe('core.dashboards.share_public', () => {
  const KEY = 'core.dashboards.share_public'
  let app: FastifyInstance
  const HOLDER_DASH = '33333333-0000-4000-8000-000000000001'
  const OTHER_DASH = '33333333-0000-4000-8000-000000000002'

  beforeAll(async () => {
    await db().schema.createTable('nivaro_dashboards', (t) => {
      t.uuid('id')
      t.uuid('user')
      t.string('name')
    })
    await db().schema.createTable('nivaro_dashboard_links', (t) => {
      t.increments('id')
      t.uuid('dashboard')
      t.string('token')
      t.datetime('expires_at')
      t.boolean('is_active')
      t.integer('view_count')
      t.uuid('created_by')
      t.datetime('created_at')
    })
    await db()('nivaro_dashboards').insert([
      { id: HOLDER_DASH, user: HOLDER, name: 'Mine' },
      { id: OTHER_DASH, user: OTHER, name: 'Theirs' }
    ])
    const { dashboardLinkRoutes } = await import('../../../routes/dashboard-links.js')
    app = Fastify()
    await app.register(dashboardLinkRoutes, { prefix: '/dashboard-links' })
    await app.ready()
  })
  afterAll(async () => app.close())

  const link = (dashboard_id: string) =>
    app.inject({ method: 'POST', url: '/dashboard-links', payload: { dashboard_id } })

  it('someone without it (Removed, or a role it was taken from) makes no public link', async () => {
    as('other')
    const res = await link(OTHER_DASH)
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('PERMISSION_REQUIRED')
  })

  it('a holder links their own dashboard, never someone else’s', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    expect((await link(HOLDER_DASH)).statusCode).toBe(200)
    expect((await link(OTHER_DASH)).statusCode).toBe(403)
  })

  it('an administrator is unchanged', async () => {
    as('admin')
    expect((await link(OTHER_DASH)).statusCode).toBe(200)
  })

  it('View-as of a holder behaves as the holder', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await link(HOLDER_DASH)).statusCode).toBe(200)
  })
})

// ─── core.activity.read_all ──────────────────────────────────────────────────

describe('core.activity.read_all', () => {
  const KEY = 'core.activity.read_all'
  let app: FastifyInstance

  beforeAll(async () => {
    if (!(await db().schema.hasTable('things')))
      await db().schema.createTable('things', (t) => {
        t.increments('id')
        t.string('code')
        t.string('name')
        t.string('salary')
      })
    if (!(await db()('things').where({ id: 1 }).first())) await db()('things').insert({ id: 1 })
    await db().schema.createTable('nivaro_collections', (t) => {
      t.string('collection')
    })
    await db()('nivaro_collections').insert([{ collection: 'things' }, { collection: 'secrets' }])
    await db().schema.createTable('nivaro_activity', (t) => {
      t.integer('id')
      t.string('user_agent')
      for (const c of ['action', 'collection', 'item', 'user', 'group_key']) t.string(c)
      t.datetime('timestamp')
    })
    await db()('nivaro_activity').insert([
      {
        id: 1,
        user_agent: 'UA',
        action: 'update',
        collection: 'things',
        item: '1',
        user: 'cccccccc-0000-4000-8000-00000000000c',
        group_key: 'g1',
        timestamp: new Date()
      },
      // Same burst, on a record they cannot read.
      {
        id: 20,
        user_agent: 'UA',
        action: 'update',
        collection: 'secrets',
        item: '9',
        group_key: 'g1',
        timestamp: new Date()
      },
      { id: 2, user_agent: 'UA', action: 'view-as-move', timestamp: new Date() }
    ])
    if (!(await db().schema.hasTable('nivaro_users')))
      await db().schema.createTable('nivaro_users', (t) => {
        t.uuid('id')
        t.string('first_name')
        t.string('last_name')
        t.string('email')
        t.uuid('role')
        t.string('status')
      })
    for (const c of ['is_redacted', 'account_kind', 'is_placeholder'])
      if (!(await db().schema.hasColumn('nivaro_users', c)))
        await db().schema.alterTable('nivaro_users', (t) => {
          t.string(c)
        })
    if (!(await db().schema.hasTable('nivaro_roles')))
      await db().schema.createTable('nivaro_roles', (t) => {
        t.uuid('id')
        t.string('name')
      })
    const { activityTableRoutes } = await import('../../../routes/activity-table.js')
    const { reportsRoutes } = await import('../../../routes/reports.js')
    app = Fastify()
    await app.register(activityTableRoutes, { prefix: '/activity' })
    await app.register(reportsRoutes, { prefix: '/reports' })
    await app.ready()
  })
  afterAll(async () => app.close())

  const holder = () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
  }

  it('a non-holder is refused exactly as before', async () => {
    for (const url of ['/activity/table', '/activity/table/facets', '/activity/1/detail']) {
      const res = await app.inject({ url })
      expect(res.statusCode, url).toBe(403)
      expect(res.json().code).toBe('ADMIN_ONLY')
    }
  })

  it('a holder reads the table as a non-admin: no IP, no View-as admin, readable fields only', async () => {
    holder()
    const res = await app.inject({ url: '/activity/table' })
    expect(res.statusCode).toBe(200)
    const row = res.json().data[0]
    expect(row).not.toHaveProperty('ip')
    expect(row).not.toHaveProperty('user_agent')
    expect(row).not.toHaveProperty('auth_method')
    expect(JSON.stringify(row.actor ?? null)).not.toContain('view_as')
    expect(row.fields_changed).toEqual(['name'])
  })

  it('a holder gets no View-as filter, facet or attribution row', async () => {
    holder()
    expect((await app.inject({ url: '/activity/table?actor_kind=view_as' })).statusCode).toBe(403)
    const facets = await app.inject({ url: '/activity/table/facets' })
    // The View-as count joins the person bucket, so the buckets still add up.
    expect(facets.json().data.facets.actor_kind).toEqual([{ value: 'person', count: 4 }])
    expect((await app.inject({ url: '/activity/2/detail' })).statusCode).toBe(404)
  })

  it('a holder’s entry detail shows only readable field values', async () => {
    holder()
    const res = await app.inject({ url: '/activity/1/detail' })
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.changes.map((c: { field: string }) => c.field)).toEqual(['name'])
    expect(Object.keys(data.snapshot)).toEqual(['name'])
    expect(data.entry.user_agent).toBe(null)
    expect(data.entry.fields_changed).toEqual(['name'])
    expect(data.related.same_request).toEqual([])
    // The burst counts only rows inside their reach (5 in all, 1 they may see).
    expect(data.related.same_group.count).toBe(1)
  })

  it('an administrator is unchanged', async () => {
    as('admin')
    const res = await app.inject({ url: '/activity/table' })
    expect(res.json().data[0].fields_changed).toEqual(['name', 'salary'])
    expect((await app.inject({ url: '/activity/2/detail' })).statusCode).toBe(200)
    const facets = await app.inject({ url: '/activity/table/facets' })
    expect(facets.json().data.facets.actor_kind).toHaveLength(2)
  })

  it('a holder’s reach: own actions + readable records, no admin or internal rows', async () => {
    const t = new Date()
    await db()('nivaro_activity').insert([
      { id: 10, user: OTHER, action: 'update', collection: 'things', item: '1', timestamp: t },
      { id: 11, user: OTHER, action: 'update', collection: 'things', item: '2', timestamp: t },
      { id: 12, user: HOLDER, action: 'update', collection: 'secrets', item: '5', timestamp: t },
      { id: 13, user: OTHER, action: 'update', collection: 'secrets', item: '5', timestamp: t },
      {
        id: 14,
        user: OTHER,
        action: 'chat-admin-read',
        collection: 'things',
        item: '1',
        timestamp: t
      },
      { id: 15, user: HOLDER, action: 'ai-call-search', timestamp: t },
      {
        id: 16,
        user: OTHER,
        action: 'rule',
        collection: 'nivaro_support_rules',
        item: '1',
        timestamp: t
      }
    ])
    const { holderActivityScope } = await import('../../../services/activity-holder-gate.js')
    as('holder')
    const reach = await holderActivityScope(h.who as never, {})
    const q = db()('nivaro_activity as a').where('a.id', '>=', 10).select('a.id').orderBy('a.id')
    reach(q)
    expect(((await q) as Array<{ id: number }>).map((r) => r.id)).toEqual([10, 12])
    // The table hands the same reach to the page, count and bursts; administrators get none.
    const { readTablePage } = await import('../../../services/activity-table.js')
    h.holds.add(`${HOLDER}:${KEY}`)
    await app.inject({ url: '/activity/table' })
    expect(vi.mocked(readTablePage).mock.lastCall?.[2]).toBeTypeOf('function')
    as('admin')
    await app.inject({ url: '/activity/table' })
    expect(vi.mocked(readTablePage).mock.lastCall?.[2]).toBeUndefined()
    // The reach is built once per request and only for the collections asked.
    const { compileAccessGates } = await import('../../../services/record-access.js')
    vi.mocked(compileAccessGates).mockClear()
    const bag = {}
    await holderActivityScope(h.who as never, { collections: ['things'] }, { cacheOn: bag })
    await holderActivityScope(h.who as never, { collections: ['things'] }, { cacheOn: bag })
    expect(vi.mocked(compileAccessGates).mock.calls.map((c) => c[1])).toEqual(['things'])
    // A holder's table is windowed (never a count over the whole log).
    const { boundedFilters } = await vi.importActual<
      typeof import('../../../services/activity-table.js')
    >('../../../services/activity-table.js')
    const sort = { key: 'when', dir: 'desc' } as const
    expect(boundedFilters({ filters: {}, sort }).defaultedFrom).toBe(null)
    expect(boundedFilters({ filters: {}, sort }, new Date(), true).defaultedFrom).toBeInstanceOf(
      Date
    )
    // An entry outside the reach does not open for a holder.
    holder()
    await db()('nivaro_activity').where('id', 1).update({ item: '2' })
    expect((await app.inject({ url: '/activity/1/detail' })).statusCode).toBe(404)
    await db()('nivaro_activity').where('id', 1).update({ item: '1' })
    expect((await app.inject({ url: '/activity/1/detail' })).statusCode).toBe(200)
    await db()('nivaro_activity').where('id', '>=', 10).delete()
  })

  it('the audit CSV gives a holder the same filter gate and no View-as administrator', async () => {
    holder()
    const csv = (q: string) =>
      app.inject({ url: `/reports/activity?format=csv&readable=1&background=off${q}` })
    const viewAs = await csv('&actor_kind=view_as')
    expect(viewAs.statusCode).toBe(403)
    expect(viewAs.json().code).toBe('FILTER_NOT_ALLOWED')
    // A changed-field filter on a field they cannot read is no oracle.
    expect((await csv('&collection=things&field=salary')).statusCode).toBe(403)
    expect((await csv('&field=name')).statusCode).toBe(400)
    const ok = await csv('')
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.body).not.toContain('view_as')
    expect(ok.body).not.toContain('view-as-move')
    expect(ok.body).not.toContain('10.0.0.1')
    // Value columns and sentences hold only fields their role may read.
    expect(ok.body).not.toContain('Salary')
    expect(ok.body).not.toContain('99999')
  })

  it('a holder’s audit CSV with no date gets the table’s 30-day window, and says so', async () => {
    holder()
    const res = await app.inject({ url: '/reports/activity?format=csv&readable=1&background=off' })
    expect(res.statusCode, res.body).toBe(200)
    const from = new Date(String(res.headers['x-export-window-from']))
    expect(Date.now() - from.getTime()).toBeGreaterThan(29 * 86_400_000)
    expect(Date.now() - from.getTime()).toBeLessThan(31 * 86_400_000)
    expect(String(res.headers['content-disposition'])).toContain('-last-30-days.csv')
    // A date given: no default window.
    const dated = await app.inject({
      url: '/reports/activity?format=csv&readable=1&background=off&from=2020-01-01'
    })
    expect(dated.headers['x-export-window-from']).toBeUndefined()
    // An administrator: unchanged.
    as('admin')
    const admin = await app.inject({
      url: '/reports/activity?format=csv&readable=1&background=off'
    })
    expect(admin.headers['x-export-window-from']).toBeUndefined()
    expect(String(admin.headers['content-disposition'])).toContain('audit-report.csv')
    // The background job builds the same window for a holder.
    h.holds.add(`${HOLDER}:${KEY}`)
    const { auditExportFromJob } = await import('../../../routes/reports.js')
    const ctx = { throwIfCancelled: async () => {}, progress: () => {} } as never
    const file = await auditExportFromJob(
      { params: { query: {} } } as never,
      { user: { id: HOLDER, role: 'staff-role' } as never, isAdmin: false },
      ctx
    )
    expect(file.filename).toMatch(/-last-30-days\.csv$/)
    const adminFile = await auditExportFromJob(
      { params: { query: {} } } as never,
      { user: { id: ADMIN, role: 'admin-role' } as never, isAdmin: true },
      ctx
    )
    expect(adminFile.filename).not.toContain('last-30-days')
  })

  it('a background audit CSV runs the same gate for a holder', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { auditExportFromJob } = await import('../../../routes/reports.js')
    const who = { user: { id: HOLDER, role: 'staff-role' } as never, isAdmin: false }
    for (const query of [{ actor_kind: 'view_as' }, { collection: 'things', field: 'salary' }])
      await expect(
        auditExportFromJob({ params: { query } } as never, who, {} as never)
      ).rejects.toMatchObject({ statusCode: expect.any(Number) })
    await expect(
      auditExportFromJob(
        { params: { query: { actor_kind: 'view_as' } } } as never,
        who,
        {} as never
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'FILTER_NOT_ALLOWED' })
  })

  it('a background audit CSV is judged again: a non-holder is refused', async () => {
    const { auditExportFromJob } = await import('../../../routes/reports.js')
    const job = { params: { query: { format: 'csv' } } } as never
    await expect(
      auditExportFromJob(job, { user: { id: OTHER } as never, isAdmin: false }, {} as never)
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a holder gets nothing else: the raw activity report and summary stay admin-only', async () => {
    holder()
    expect((await app.inject({ url: '/reports/activity' })).statusCode).toBe(403)
    expect((await app.inject({ url: '/reports/summary' })).statusCode).toBe(403)
  })

  it('View-as of a holder behaves as the holder; a scoped key stays out', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await app.inject({ url: '/activity/table' })).statusCode).toBe(200)
    as('holder', { scopedKey: true })
    expect((await app.inject({ url: '/activity/table' })).json().code).toBe('API_KEY_SCOPE_MISSING')
  })
})

// ─── core.mail.resend ────────────────────────────────────────────────────────

describe('core.mail.resend', () => {
  const KEY = 'core.mail.resend'
  let app: FastifyInstance
  const rowId = { toMe: 0, aboutRecord: 0, aboutHidden: 0, chat: 0 }

  beforeAll(async () => {
    await db().schema.createTable('nivaro_mail_log', (t) => {
      t.increments('id')
      for (const c of ['to', 'subject', 'template', 'status', 'error', 'collection', 'item'])
        t.string(c)
      t.text('body')
      t.integer('resend_of')
      t.datetime('created_at')
    })
    const add = async (r: Record<string, unknown>) => {
      const [x] = await db()('nivaro_mail_log')
        .insert({ subject: 's', status: 'sent', body: '<p>secret</p>', ...r })
        .returning('id')
      return typeof x === 'object' ? (x as { id: number }).id : (x as number)
    }
    rowId.toMe = await add({ to: 'Holder@Example.test, x@y.test' })
    rowId.aboutRecord = await add({ to: 'someone@else.test', collection: 'things', item: '7' })
    rowId.aboutHidden = await add({ to: 'someone@else.test', collection: 'things', item: '8' })
    rowId.chat = await add({ to: 'someone@else.test', collection: '__chat__', item: 'r1' })
    // Holds the holder's address as a substring only: never theirs.
    await add({ to: 'notholder@example.test' })
    const { mailLogRoutes } = await import('../../../routes/mail-log.js')
    app = Fastify()
    app.decorate('redis', null as never)
    await app.register(mailLogRoutes, { prefix: '/mail-log' })
    await app.ready()
  })
  afterAll(async () => app.close())

  const holder = () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
  }
  const resend = (id: number) =>
    app.inject({ method: 'POST', url: `/mail-log/${id}/resend`, payload: { force: true } })

  it('a non-holder is refused exactly as before', async () => {
    for (const url of ['/mail-log', `/mail-log/${rowId.toMe}`]) {
      const res = await app.inject({ url })
      expect(res.statusCode, url).toBe(403)
      expect(res.json().code).toBe('ADMIN_ONLY')
    }
    expect((await resend(rowId.toMe)).statusCode).toBe(403)
  })

  it('a holder lists only mail sent to them', async () => {
    holder()
    const list = await app.inject({ url: '/mail-log' })
    expect(list.statusCode).toBe(200)
    expect(list.json().data.map((r: { id: number }) => r.id)).toEqual([rowId.toMe])
    // The total counts the same exact set as the page.
    expect(list.json().total).toBe(1)
  })

  it('a holder reads their own mail whole, a readable record’s as headers only', async () => {
    holder()
    const mine = (await app.inject({ url: `/mail-log/${rowId.toMe}` })).json().data
    expect(mine.body).toContain('secret')
    const rec = await app.inject({ url: `/mail-log/${rowId.aboutRecord}` })
    expect(rec.statusCode).toBe(200)
    expect(rec.json().data.body).toBe(null)
    expect(rec.json().data.body_withheld).toBe(true)
  })

  it('a holder never reaches another record’s or a private chat’s mail', async () => {
    holder()
    for (const id of [rowId.aboutHidden, rowId.chat]) {
      expect((await app.inject({ url: `/mail-log/${id}` })).statusCode).toBe(404)
      expect((await resend(id)).statusCode).toBe(404)
    }
  })

  it('a holder resends their own mail and a readable record’s', async () => {
    holder()
    expect((await resend(rowId.toMe)).statusCode).toBe(200)
    expect((await resend(rowId.aboutRecord)).statusCode).toBe(200)
  })

  it('a holder gets nothing else: relay and statistics stay admin-only', async () => {
    holder()
    for (const url of ['/mail-log/relay', '/mail-log/stats'])
      expect((await app.inject({ url })).statusCode, url).toBe(403)
  })

  it('an administrator is unchanged', async () => {
    as('admin')
    expect((await app.inject({ url: '/mail-log' })).json().data).toHaveLength(5)
    expect(
      (await app.inject({ url: `/mail-log/${rowId.aboutHidden}` })).json().data.body
    ).toContain('secret')
  })

  it('View-as of a holder behaves as the holder; a scoped key stays out', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder', { viewAs: true })
    expect((await app.inject({ url: '/mail-log' })).statusCode).toBe(200)
    as('holder', { scopedKey: true })
    expect((await app.inject({ url: '/mail-log' })).json().code).toBe('API_KEY_SCOPE_MISSING')
  })
})

// ─── core.support.work_desk ──────────────────────────────────────────────────

describe('core.support.work_desk', () => {
  const KEY = 'core.support.work_desk'
  const ticket = { id: 5, created_by: ADMIN, assignee: null, team_id: 42 } as never

  beforeAll(async () => {
    if (!(await db().schema.hasTable('nivaro_user_group_members')))
      await db().schema.createTable('nivaro_user_group_members', (t) => {
        t.uuid('user')
        t.integer('group_id')
      })
    if (!(await db().schema.hasTable('nivaro_task_categories')))
      await db().schema.createTable('nivaro_task_categories', (t) => {
        t.increments('id')
        t.integer('team_id')
        t.boolean('is_active')
      })
  })

  const viewerFor = async (who: 'holder' | 'other' | 'admin', viewAs = false) => {
    as(who, { viewAs })
    const s = await import('../../../services/support-tickets.js')
    const req = { user: { ...h.who }, isAdmin: h.admin } as unknown as FastifyRequest
    await s.noteSupportDesk(req)
    return { s, viewer: s.viewerOf(req) }
  }

  it('a non-holder outside the ticket’s team is refused exactly as before', async () => {
    const { s, viewer } = await viewerFor('other')
    expect(viewer.desk).toBe(false)
    expect(await s.canWorkDesk(viewer)).toBe(false)
    expect(await s.canSeeTicket(viewer, ticket)).toBe(false)
    expect(await s.canWorkTicket(viewer, ticket)).toBe(false)
  })

  it('a holder works every ticket on the desk, without becoming admin', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { s, viewer } = await viewerFor('holder')
    expect(viewer).toMatchObject({ isAdmin: false, desk: true })
    expect(await s.canWorkDesk(viewer)).toBe(true)
    expect(await s.canSeeTicket(viewer, ticket)).toBe(true)
    expect(await s.canWorkTicket(viewer, ticket)).toBe(true)
    expect(s.worksWholeDesk(viewer)).toBe(true)
  })

  it('View-as of a holder behaves as the holder', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { viewer } = await viewerFor('holder', true)
    expect(viewer.desk).toBe(true)
  })

  it('an administrator is unchanged (no desk flag needed)', async () => {
    const { s, viewer } = await viewerFor('admin')
    expect(viewer.desk).toBe(false)
    expect(await s.canWorkTicket(viewer, ticket)).toBe(true)
  })
})

// ─── core.records.bulk_edit ──────────────────────────────────────────────────

describe('core.records.bulk_edit', () => {
  const KEY = 'core.records.bulk_edit'

  beforeAll(async () => {
    await db().schema.createTable('nivaro_bulk_actions', (t) => {
      t.increments('id')
      for (const c of ['collection', 'key', 'kind', 'label', 'icon', 'variant', 'access'])
        t.string(c)
      for (const c of ['config', 'guard', 'confirm_text']) t.text(c)
      t.boolean('is_active')
      t.boolean('require_reason')
      t.integer('sort')
      t.uuid('created_by')
    })
    const admin = JSON.stringify({ mode: 'admin' })
    await db()('nivaro_bulk_actions').insert([
      {
        collection: 'things',
        key: 'update-field',
        kind: 'builtin',
        access: admin,
        is_active: true
      },
      { collection: 'things', key: 'transition', kind: 'builtin', access: admin, is_active: true },
      { collection: 'off', key: 'update-field', kind: 'builtin', access: admin, is_active: false }
    ])
  })

  const reqFor = (who: 'holder' | 'other' | 'admin') => {
    as(who)
    return { user: { ...h.who }, isAdmin: h.admin } as unknown as FastifyRequest
  }

  it('a non-holder is refused exactly as before', async () => {
    const { builtinAllowed } = await import('../../../services/bulk-actions.js')
    const req = reqFor('other')
    expect(await builtinAllowed('things', 'update-field', req)).toBe(false)
    expect(await builtinAllowed('things', 'transition', req)).toBe(false)
  })

  it('a holder gets Update field and Transition where they are kept for admins', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { builtinAllowed, listAvailable } = await import('../../../services/bulk-actions.js')
    const req = reqFor('holder')
    expect(await builtinAllowed('things', 'update-field', req)).toBe(true)
    expect(await builtinAllowed('things', 'transition', req)).toBe(true)
    const keys = (await listAvailable('things', req)).map((a) => a.key)
    expect(keys).toEqual(expect.arrayContaining(['update-field', 'transition']))
    expect(req.isAdmin).toBe(false)
  })

  it('a holder gets nothing else: merge stays locked, a switched-off action stays off', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    const { builtinAllowed } = await import('../../../services/bulk-actions.js')
    const req = reqFor('holder')
    expect(await builtinAllowed('things', 'merge', req)).toBe(false)
    expect(await builtinAllowed('off', 'update-field', req)).toBe(false)
  })

  it('an administrator is unchanged', async () => {
    const { builtinAllowed } = await import('../../../services/bulk-actions.js')
    const req = reqFor('admin')
    expect(await builtinAllowed('things', 'update-field', req)).toBe(true)
    expect(await builtinAllowed('off', 'update-field', req)).toBe(true)
  })
})
