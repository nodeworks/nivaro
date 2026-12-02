import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Task 18 special permissions (services/core-permissions/integrations-people-ops.ts), judged on
// the real routes against an in-memory SQLite database. Who is asking comes from test headers:
// x-user (id), x-admin ('1' = administrator), x-holds (comma list of permission keys held).
// What a person may read per collection comes from `h.access` (the access mocks below).

type Access = {
  read?: boolean
  update?: boolean
  fields?: string[] | null
  rowFilter?: unknown
  scopes?: unknown[]
  strict?: unknown
}

const h = vi.hoisted(() => ({
  knex: null as unknown,
  access: {} as Record<string, Access>,
  rechecks: [] as unknown[]
}))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const k = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.knex = k
  return { db: k }
})

const holds = (req: Record<string, unknown>, key: string) =>
  String((req.headers as Record<string, string>)['x-holds'] ?? '')
    .split(',')
    .includes(key)

vi.mock('../../../middleware/authenticate.js', () => {
  const who = (req: Record<string, unknown>) => {
    const hd = req.headers as Record<string, string>
    req.user = hd['x-user'] ? { id: hd['x-user'], role: hd['x-role'] ?? null } : undefined
    req.isAdmin = hd['x-admin'] === '1'
    req.authMethod = 'session'
  }
  const forbidden = () => Object.assign(new Error('Forbidden'), { statusCode: 403 })
  return {
    authenticate: vi.fn(async (req: Record<string, unknown>) => who(req)),
    requireAuth: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.user) throw Object.assign(new Error('Sign in'), { statusCode: 401 })
    }),
    requireAdmin: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.isAdmin) throw forbidden()
    }),
    requireAdminOrPermission: (key: string) => async (req: Record<string, unknown>) => {
      who(req)
      if (req.isAdmin) return
      if (!holds(req, key)) throw forbidden()
    },
    adminRefusal: (req: Record<string, unknown>) =>
      req.isAdmin ? null : { error: 'Forbidden', code: 'ADMIN_ONLY' },
    credentialMintRefusal: () => null
  }
})
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: async (user: { id?: string } | null, key: string, req?: Record<string, unknown>) =>
    !!user?.id && !!req && (req.isAdmin === true || holds(req, key))
}))
vi.mock('../../../services/permissions.js', () => ({
  can: async (_u: unknown, action: string, c: string) =>
    action === 'read' ? !!h.access[c]?.read : !!h.access[c]?.update,
  getAllowedFields: async (_u: unknown, _a: string, c: string) =>
    h.access[c]?.fields === undefined ? null : h.access[c].fields
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: async (_u: unknown, c: string) => ({
    collection: c,
    bypass: false,
    permitted: !!h.access[c]?.read,
    rowFilter: h.access[c]?.rowFilter ?? null,
    scopes: h.access[c]?.scopes ?? [],
    strict: h.access[c]?.strict ?? null
  }),
  visibleIds: async (_g: unknown, ids: string[]) => new Set(ids)
}))
vi.mock('../../../services/system-collections.js', () => ({
  isSystemCollection: (c: string) => /^(nivaro_|directus_)/i.test(c)
}))
vi.mock('../../../services/instance-guard.js', () => ({
  assertInstanceAccess: vi.fn(async () => {}),
  InstanceAccessError: class extends Error {
    statusCode = 403
  }
}))
// The activity log is real enough to name who created a webhook (routes/webhooks.ts madeBy).
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async (o: Record<string, unknown>) => {
    const { db } = await import('../../../db/index.js')
    if (await db.schema.hasTable('nivaro_activity'))
      await db('nivaro_activity').insert({
        action: o.action ?? null,
        collection: o.collection ?? null,
        item: o.item ?? null,
        user: o.user ?? null
      })
    return 1
  })
}))
vi.mock('../../../services/app-state.js', () => ({
  appBox: (init: () => unknown) => ({ value: init() })
}))
vi.mock('../../../lib/ssrf.js', () => ({ assertSafeUrl: vi.fn(), safeFetch: vi.fn() }))
vi.mock('../../../services/webhook-dispatch.js', () => ({
  dispatchWebhook: vi.fn(),
  fireWebhooks: vi.fn(),
  matchWebhookConditions: vi.fn(async () => ({ matches: true, rules: [] })),
  parseWebhookConditions: () => [],
  WEBHOOK_CONDITION_OPS: ['eq']
}))
vi.mock('../../../lib/column-probe.js', () => ({ hasColumn: async () => true }))
vi.mock('../../../services/hub/api/scopes.js', () => ({ hubScopeRefusal: () => null }))
vi.mock('../../../services/permission-cache.js', () => ({
  bumpUserAccessVersion: vi.fn(),
  permissionCacheEnabled: () => false
}))
vi.mock('../../../services/security-alerts.js', () => ({
  apiKeyWidening: () => [],
  describeKeyScopes: () => 'all',
  noteApiKeyEvent: vi.fn(),
  noteRolePermissionChange: vi.fn()
}))
vi.mock('../../../services/tenant-rooms.js', () => ({ currentTenantKey: () => 't' }))
vi.mock('../../../services/access-explain.js', () => ({
  explainAccess: vi.fn(async () => ({ reasons: [] }))
}))
vi.mock('../../../services/access-request-text.js', () => ({
  accessRequestSubject: () => '',
  accessTarget: () => '',
  collectionNoun: () => '',
  reasonAboutRequester: () => ''
}))
vi.mock('../../../services/daily-digest.js', () => ({ registerDigestSection: vi.fn() }))
vi.mock('../../../services/notification-channels.js', () => ({ notifyUser: vi.fn(async () => {}) }))
vi.mock('../../../services/portal-access-request.js', () => ({
  ACCESS_REQUEST_NOTIFY_CATEGORY: 'access'
}))
vi.mock('../../../services/socket-access.js', () => ({
  requestAccessRecheck: (t: unknown) => h.rechecks.push(t)
}))
vi.mock('../../../services/user-scopes.js', () => ({
  bustUserScopeCache: vi.fn(),
  listScopeDimensions: async () => [{ name: 'zone', label: 'Zone' }]
}))
vi.mock('../../../services/workflow-transitions.js', () => ({
  resolveFriendlyId: async (_c: string, i: string) => i
}))
vi.mock('../../../services/mail-builders.js', () => ({
  buildAccessDecisionMail: async () => null,
  buildAccessRequestMail: async () => null
}))

const { db } = await import('../../../db/index.js')
const { webhooksRoutes } = await import('../../../routes/webhooks.js')
const { apiKeysRoutes } = await import('../../../routes/api-keys.js')
const { accessRequestRoutes } = await import('../../../routes/access-requests.js')

const ADMIN = '10000000-0000-0000-0000-000000000001'
const HOLDER = '20000000-0000-0000-0000-000000000002'
const OTHER = '30000000-0000-0000-0000-000000000003'
const ROLE = 'cccccccc-0000-0000-0000-000000000002'

const asAdmin = { 'x-user': ADMIN, 'x-admin': '1' }
const as = (key: string | null) => ({
  'x-user': HOLDER,
  'x-role': ROLE,
  ...(key ? { 'x-holds': key } : {})
})

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(webhooksRoutes, { prefix: '/api/webhooks' })
  await app.register(apiKeysRoutes, { prefix: '/api/api-keys' })
  await app.register(accessRequestRoutes, { prefix: '/api' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await (h.knex as Knex).destroy()
})

beforeEach(async () => {
  h.access = {}
  h.rechecks = []
  for (const t of [
    'nivaro_activity',
    'nivaro_webhook_deliveries',
    'nivaro_webhooks',
    'nivaro_api_keys',
    'nivaro_access_requests',
    'nivaro_user_scopes',
    'nivaro_policies',
    'nivaro_users'
  ])
    await db.schema.dropTableIfExists(t)
  await db.schema.createTable('nivaro_webhooks', (t) => {
    t.increments('id')
    t.string('name')
    t.text('collections')
    t.text('events')
    t.string('url')
    t.string('method')
    t.text('headers')
    t.string('secret')
    t.string('signing_secret')
    t.boolean('enabled')
    t.text('conditions')
    t.boolean('created_via_permission')
    t.string('created_by', 36)
    t.timestamps()
  })
  await db.schema.createTable('nivaro_webhook_deliveries', (t) => {
    t.increments('id')
    t.integer('webhook')
    t.string('event')
    t.text('request_body')
    t.integer('attempt')
  })
  await db.schema.createTable('nivaro_activity', (t) => {
    t.increments('id')
    t.string('action')
    t.string('collection')
    t.string('item')
    t.string('user', 36)
  })
  await db.schema.createTable('nivaro_api_keys', (t) => {
    t.increments('id')
    t.string('name')
    t.string('key_hash')
    t.string('prefix')
    t.string('user', 36)
    t.text('scopes')
    t.dateTime('expires_at')
    t.integer('rate_limit_per_minute')
    t.text('ip_allowlist')
    t.text('scope_restrictions')
    t.boolean('is_active')
    t.boolean('sandbox')
    t.dateTime('created_at')
  })
  await db.schema.createTable('nivaro_access_requests', (t) => {
    t.increments('id')
    t.string('user', 36)
    t.string('collection')
    t.string('item')
    t.text('reasons')
    t.string('status')
    t.string('resolved_by', 36)
    t.dateTime('resolved_at')
  })
  await db.schema.createTable('nivaro_user_scopes', (t) => {
    t.increments('id')
    t.string('user', 36)
    t.string('dimension')
    t.string('mode')
    t.text('values')
    t.dateTime('updated_at')
  })
  await db.schema.createTable('nivaro_policies', (t) => {
    t.increments('id')
    t.string('role', 36)
    t.string('collection')
    t.string('action')
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id', 36).primary()
    t.string('role', 36)
    t.string('first_name')
    t.string('last_name')
    t.string('email')
  })
  await db('nivaro_users').insert([
    { id: HOLDER, role: ROLE },
    { id: OTHER, role: ROLE }
  ])
})

const call = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  payload?: unknown
) =>
  app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> })
  })

const hook = (collections: string[]) => ({
  name: 'Out',
  url: 'https://example.test/hook',
  collections
})

describe('core.webhooks.manage', () => {
  it('a non-holder is refused exactly as before', async () => {
    h.access.orders = { read: true }
    expect((await call('GET', '/api/webhooks', as(null))).statusCode).toBe(403)
    expect((await call('POST', '/api/webhooks', as(null), hook(['orders']))).statusCode).toBe(403)
  })

  it('a holder who reads the collection in full creates a webhook on it', async () => {
    h.access.orders = { read: true }
    const res = await call('POST', '/api/webhooks', as('core.webhooks.manage'), hook(['orders']))
    expect(res.statusCode).toBe(201)
    // Made through the permission: it sends only while its maker still may (webhook-dispatch).
    const row = await db('nivaro_webhooks').first('created_via_permission', 'created_by')
    expect(Boolean(row.created_via_permission)).toBe(true)
    expect(row.created_by).toBe(HOLDER)
  })

  it('an administrator-made webhook carries no maker flag (unchanged)', async () => {
    const res = await call('POST', '/api/webhooks', asAdmin, hook(['orders']))
    expect(res.statusCode).toBe(201)
    const row = await db('nivaro_webhooks').first('created_via_permission', 'created_by')
    expect(row.created_via_permission).toBeNull()
    expect(row.created_by).toBeNull()
  })

  it.each([
    ['a row filter', { read: true, rowFilter: { region: { _eq: 1 } } }],
    ['a User Scope', { read: true, scopes: [{ dimension: 'zone' }] }],
    ['a strict scope', { read: true, strict: { dimension: 'zone', label: 'Zone' } }],
    ['a hidden field', { read: true, fields: ['id', 'title'] }]
  ])('a holder whose read of the collection has %s is refused', async (_why, access) => {
    h.access.orders = access as Access
    const res = await call('POST', '/api/webhooks', as('core.webhooks.manage'), hook(['orders']))
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('WEBHOOK_COLLECTION_RESTRICTED')
    expect(await db('nivaro_webhooks').count({ n: '*' }).first()).toMatchObject({ n: 0 })
  })

  it('a holder cannot name every collection, an unreadable one, or a system table', async () => {
    h.access.orders = { read: true }
    for (const collections of [[], ['secret_stuff'], ['nivaro_users'], ['*']]) {
      const res = await call('POST', '/api/webhooks', as('core.webhooks.manage'), hook(collections))
      expect(res.statusCode).toBe(403)
    }
  })

  it("a holder neither sees nor changes another collection's webhook; admins see all", async () => {
    h.access.orders = { read: true }
    h.access.payroll = { read: true, rowFilter: { team: 1 } }
    await db('nivaro_webhooks').insert([
      { name: 'mine', collections: '["orders"]', url: 'https://a.test', enabled: true },
      { name: 'payroll', collections: '["payroll"]', url: 'https://b.test', enabled: true },
      { name: 'everything', collections: '[]', url: 'https://c.test', enabled: true },
      { name: 'admins', collections: '["orders"]', url: 'https://d.test', enabled: true }
    ])
    const made = (await db('nivaro_webhooks').orderBy('id').pluck('id')) as number[]
    await db('nivaro_activity').insert(
      made.map((id, i) => ({
        action: 'create',
        collection: 'nivaro_webhooks',
        item: String(id),
        user: i === 3 ? ADMIN : HOLDER
      }))
    )
    const list = await call('GET', '/api/webhooks', as('core.webhooks.manage'))
    expect(list.json().data.map((w: { name: string }) => w.name)).toEqual(['mine'])
    const ids = (await db('nivaro_webhooks').orderBy('id').pluck('id')) as number[]
    expect(
      (await call('GET', `/api/webhooks/${ids[1]}`, as('core.webhooks.manage'))).statusCode
    ).toBe(404)
    expect(
      (await call('PATCH', `/api/webhooks/${ids[2]}`, as('core.webhooks.manage'), { name: 'x' }))
        .statusCode
    ).toBe(404)
    expect(
      (await call('DELETE', `/api/webhooks/${ids[1]}`, as('core.webhooks.manage'))).statusCode
    ).toBe(404)
    // Widening a webhook it reaches onto a restricted collection is refused too.
    const widen = await call('PATCH', `/api/webhooks/${ids[0]}`, as('core.webhooks.manage'), {
      collections: ['orders', 'payroll']
    })
    expect(widen.statusCode).toBe(403)
    // An administrator's webhook on a collection the holder reads in full: invisible to them.
    expect(
      (await call('GET', `/api/webhooks/${ids[3]}`, as('core.webhooks.manage'))).statusCode
    ).toBe(404)
    expect(
      (
        await call('PATCH', `/api/webhooks/${ids[3]}`, as('core.webhooks.manage'), {
          url: 'https://evil.test'
        })
      ).statusCode
    ).toBe(404)
    expect((await call('GET', '/api/webhooks', asAdmin)).json().data).toHaveLength(4)
  })

  it('a webhook with no create entry is nobody’s but an administrator’s (fail closed)', async () => {
    h.access.orders = { read: true }
    await db('nivaro_webhooks').insert({
      name: 'orphan',
      collections: '["orders"]',
      url: 'https://o.test',
      enabled: true
    })
    const id = ((await db('nivaro_webhooks').first('id')) as { id: number }).id
    expect((await call('GET', '/api/webhooks', as('core.webhooks.manage'))).json().data).toEqual([])
    expect((await call('GET', `/api/webhooks/${id}`, as('core.webhooks.manage'))).statusCode).toBe(
      404
    )
    expect((await call('GET', `/api/webhooks/${id}`, asAdmin)).statusCode).toBe(200)
  })

  it('a reused id never goes to the earlier creator: newest create wins, a later delete ends it', async () => {
    h.access.orders = { read: true }
    await db('nivaro_webhooks').insert({
      name: 'reused',
      collections: '["orders"]',
      url: 'https://r.test',
      enabled: true
    })
    const id = String(((await db('nivaro_webhooks').first('id')) as { id: number }).id)
    const entry = (action: string, user: string) => ({
      action,
      collection: 'nivaro_webhooks',
      item: id,
      user
    })
    // The holder made it once, it was deleted, an administrator made the id again.
    await db('nivaro_activity').insert(entry('create', HOLDER))
    await db('nivaro_activity').insert(entry('delete', ADMIN))
    await db('nivaro_activity').insert(entry('create', ADMIN))
    expect((await call('GET', `/api/webhooks/${id}`, as('core.webhooks.manage'))).statusCode).toBe(
      404
    )
    // Deleted after the holder's create, nothing since: not theirs either.
    await db('nivaro_activity').where({ item: id }).delete()
    await db('nivaro_activity').insert(entry('create', HOLDER))
    await db('nivaro_activity').insert(entry('delete', HOLDER))
    expect((await call('GET', `/api/webhooks/${id}`, as('core.webhooks.manage'))).statusCode).toBe(
      404
    )
    // Their newest create, nothing after it: theirs.
    await db('nivaro_activity').insert(entry('create', HOLDER))
    expect((await call('GET', `/api/webhooks/${id}`, as('core.webhooks.manage'))).statusCode).toBe(
      200
    )
  })

  it("a holder's own webhook: headers and secrets never shown, a new address drops them", async () => {
    h.access.orders = { read: true }
    const made = await call('POST', '/api/webhooks', as('core.webhooks.manage'), {
      ...hook(['orders']),
      headers: { Authorization: 'Bearer abc' },
      secret: 's3cret',
      signing_secret: 'sign'
    })
    expect(made.statusCode).toBe(201)
    const id = made.json().data.id
    expect(made.json().data.headers).toEqual({ Authorization: '••••••' })
    expect(made.json().data.secret).toBe('••••••')
    const read = await call('GET', `/api/webhooks/${id}`, as('core.webhooks.manage'))
    expect(read.json().data.headers).toEqual({ Authorization: '••••••' })
    // An administrator still sees the header value.
    const adminRead = await call('GET', `/api/webhooks/${id}`, asAdmin)
    expect(adminRead.json().data.headers).toEqual({ Authorization: 'Bearer abc' })
    // Renaming with the masked header sent back keeps the stored value.
    await call('PATCH', `/api/webhooks/${id}`, as('core.webhooks.manage'), {
      name: 'renamed',
      headers: { Authorization: '••••••' }
    })
    let row = (await db('nivaro_webhooks').where({ id }).first()) as Record<string, unknown>
    expect(JSON.parse(String(row.headers))).toEqual({ Authorization: 'Bearer abc' })
    // A new address: the stored header and both secrets are dropped, not carried along.
    await call('PATCH', `/api/webhooks/${id}`, as('core.webhooks.manage'), {
      url: 'https://elsewhere.test/hook',
      headers: { Authorization: '••••••' }
    })
    row = (await db('nivaro_webhooks').where({ id }).first()) as Record<string, unknown>
    expect(row.headers).toBeNull()
    expect(row.secret).toBeNull()
    expect(row.signing_secret).toBeNull()
  })

  it('a holder test-fires the sample only and never re-sends an edited payload', async () => {
    h.access.orders = { read: true }
    const made = await call('POST', '/api/webhooks', as('core.webhooks.manage'), hook(['orders']))
    const id = made.json().data.id
    await db('nivaro_webhook_deliveries').insert({
      webhook: id,
      event: 'create',
      request_body: '{"a":1}',
      attempt: 1
    })
    const delivery = (await db('nivaro_webhook_deliveries').first('id')) as { id: number }
    const edited = await call(
      'POST',
      `/api/webhooks/deliveries/${delivery.id}/retry`,
      as('core.webhooks.manage'),
      { payload: { a: 2 } }
    )
    expect(edited.statusCode).toBe(403)
    for (const body of [{ payload: { a: 2 } }, { delivery_id: delivery.id }]) {
      const res = await call('POST', `/api/webhooks/${id}/test`, as('core.webhooks.manage'), body)
      expect(res.statusCode).toBe(403)
    }
  })

  it('replaying an activity stays an administrator’s', async () => {
    const res = await call('POST', '/api/webhooks/replay/1', as('core.webhooks.manage'))
    expect(res.statusCode).toBe(403)
  })
})

describe('core.api_keys.create_own', () => {
  it('a non-holder creates and changes nothing, but still sees and switches off their own keys', async () => {
    expect((await call('POST', '/api/api-keys', as(null), { name: 'k' })).statusCode).toBe(403)
    await db('nivaro_api_keys').insert([
      { name: 'mine', key_hash: 'x', user: HOLDER, is_active: true },
      { name: 'mine too', key_hash: 'y', user: HOLDER, is_active: true },
      { name: 'theirs', key_hash: 'z', user: OTHER, is_active: true }
    ])
    const ids = async (user: string) =>
      ((await db('nivaro_api_keys').where({ user }).orderBy('id').pluck('id')) as number[]).map(
        Number
      )
    const [mine, mineToo] = await ids(HOLDER)
    const [theirs] = await ids(OTHER)
    const list = await call('GET', '/api/api-keys', as(null))
    expect(list.statusCode).toBe(200)
    expect(
      list
        .json()
        .data.map((k: { name: string }) => k.name)
        .sort()
    ).toEqual(['mine', 'mine too'])
    expect((await call('GET', `/api/api-keys/${mine}`, as(null))).statusCode).toBe(200)
    expect((await call('PATCH', `/api/api-keys/${mine}`, as(null), { name: 'z' })).statusCode).toBe(
      403
    )
    expect((await call('POST', `/api/api-keys/${mine}/revoke`, as(null))).statusCode).toBe(200)
    expect((await call('DELETE', `/api/api-keys/${mineToo}`, as(null))).statusCode).toBe(200)
    // Someone else's key: not found, untouched.
    for (const [m, u] of [
      ['GET', `/api/api-keys/${theirs}`],
      ['POST', `/api/api-keys/${theirs}/revoke`],
      ['DELETE', `/api/api-keys/${theirs}`]
    ] as const)
      expect((await call(m, u, as(null))).statusCode).toBe(404)
    const left = (await db('nivaro_api_keys').orderBy('id').select('name', 'is_active')) as Array<{
      name: string
      is_active: unknown
    }>
    expect(left.map((k) => [k.name, Boolean(k.is_active)])).toEqual([
      ['mine', false],
      ['theirs', true]
    ])
  })

  it("a holder's key is always their own and they see only their own", async () => {
    const made = await call('POST', '/api/api-keys', as('core.api_keys.create_own'), { name: 'k' })
    expect(made.statusCode).toBe(201)
    expect(made.json().data.user).toBe(HOLDER)
    const forOther = await call('POST', '/api/api-keys', as('core.api_keys.create_own'), {
      name: 'k2',
      user: OTHER
    })
    expect(forOther.statusCode).toBe(403)
    await db('nivaro_api_keys').insert({
      name: 'theirs',
      key_hash: 'x',
      user: OTHER,
      is_active: true
    })
    const theirs = (await db('nivaro_api_keys').where({ user: OTHER }).first('id')) as {
      id: number
    }
    const list = await call('GET', '/api/api-keys', as('core.api_keys.create_own'))
    expect(list.json().data.map((k: { user: string }) => k.user)).toEqual([HOLDER])
    for (const [m, u] of [
      ['GET', `/api/api-keys/${theirs.id}`],
      ['PATCH', `/api/api-keys/${theirs.id}`],
      ['POST', `/api/api-keys/${theirs.id}/revoke`],
      ['DELETE', `/api/api-keys/${theirs.id}`]
    ] as const)
      expect(
        (
          await call(
            m,
            u,
            as('core.api_keys.create_own'),
            m === 'PATCH' ? { name: 'z' } : undefined
          )
        ).statusCode
      ).toBe(404)
    const kept = (await db('nivaro_api_keys').where({ id: theirs.id }).first('is_active')) as {
      is_active: unknown
    }
    expect(Boolean(kept.is_active)).toBe(true)
  })

  it('a holder only tightens limits an administrator set on their key', async () => {
    await db('nivaro_api_keys').insert({
      name: 'mine',
      key_hash: 'h',
      user: HOLDER,
      is_active: true,
      rate_limit_per_minute: 60,
      ip_allowlist: '["10.0.0.1"]'
    })
    const mine = (await db('nivaro_api_keys').where({ user: HOLDER }).first('id')) as { id: number }
    const loosen = await call('PATCH', `/api/api-keys/${mine.id}`, as('core.api_keys.create_own'), {
      rate_limit_per_minute: 600
    })
    expect(loosen.statusCode).toBe(403)
    expect(loosen.json().code).toBe('KEY_LIMIT_LOOSENED')
    const open = await call('PATCH', `/api/api-keys/${mine.id}`, as('core.api_keys.create_own'), {
      ip_allowlist: []
    })
    expect(open.statusCode).toBe(403)
    const tighter = await call(
      'PATCH',
      `/api/api-keys/${mine.id}`,
      as('core.api_keys.create_own'),
      {
        rate_limit_per_minute: 30
      }
    )
    expect(tighter.statusCode).toBe(200)
    // Look-alike values never reach the check: 400 before anything is judged or written.
    await db('nivaro_api_keys').where({ id: mine.id }).update({ is_active: false })
    for (const body of [
      { is_active: 1 },
      { is_active: 'true' },
      { rate_limit_per_minute: '600' },
      { expires_at: 'never' }
    ]) {
      const res = await call(
        'PATCH',
        `/api/api-keys/${mine.id}`,
        as('core.api_keys.create_own'),
        body
      )
      expect(res.statusCode).toBe(400)
    }
    const reactivate = await call(
      'PATCH',
      `/api/api-keys/${mine.id}`,
      as('core.api_keys.create_own'),
      { is_active: true }
    )
    expect(reactivate.statusCode).toBe(403)
    const stillOff = (await db('nivaro_api_keys').where({ id: mine.id }).first('is_active')) as {
      is_active: unknown
    }
    expect(Boolean(stillOff.is_active)).toBe(false)
    const cleared = await call(
      'PATCH',
      `/api/api-keys/${mine.id}`,
      as('core.api_keys.create_own'),
      { rate_limit_per_minute: null }
    )
    expect(cleared.statusCode).toBe(403)
    // An administrator loosens freely.
    expect(
      (await call('PATCH', `/api/api-keys/${mine.id}`, asAdmin, { rate_limit_per_minute: 600 }))
        .statusCode
    ).toBe(200)
    // ...and keeps the 0.3.230 handling of loose values (no shape check for administrators).
    for (const body of [{ is_active: 1 }, { rate_limit_per_minute: '60' }])
      expect(
        (await call('PATCH', `/api/api-keys/${mine.id}`, asAdmin, body)).statusCode,
        JSON.stringify(body)
      ).toBe(200)
    expect(
      (await call('POST', '/api/api-keys', asAdmin, { name: 'loose', rate_limit_per_minute: '60' }))
        .statusCode
    ).toBe(201)
  })

  it('preview and Run as stay administrators’', async () => {
    const made = await call('POST', '/api/api-keys', as('core.api_keys.create_own'), { name: 'k' })
    const id = made.json().data.id
    expect(
      (await call('POST', `/api/api-keys/${id}/simulate-token`, as('core.api_keys.create_own')))
        .statusCode
    ).toBe(403)
    expect(
      (
        await call('POST', `/api/api-keys/${id}/preview`, as('core.api_keys.create_own'), {
          collections: ['orders']
        })
      ).statusCode
    ).toBe(403)
  })
})

describe('core.access_requests.approve', () => {
  const scopeReason = JSON.stringify([
    { type: 'scope', dimension: 'zone', dimension_label: 'Zone', record_ids: ['7'] }
  ])
  const policyReason = JSON.stringify([{ type: 'permission' }])

  it('a non-holder is refused', async () => {
    expect((await call('GET', '/api/access-requests', as(null))).statusCode).toBe(403)
  })

  it('a holder cannot widen a User Scope: refused, scopes unchanged, still pending', async () => {
    h.access.orders = { read: true }
    await db('nivaro_access_requests').insert({
      user: OTHER,
      collection: 'orders',
      item: '5',
      reasons: scopeReason,
      status: 'pending'
    })
    const res = await call(
      'POST',
      '/api/access-requests/1/resolve',
      as('core.access_requests.approve'),
      {
        decision: 'grant'
      }
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('SCOPE_GRANT_ADMIN_ONLY')
    expect(await db('nivaro_user_scopes').count({ n: '*' }).first()).toMatchObject({ n: 0 })
    expect(await db('nivaro_access_requests').where({ id: 1 }).first('status')).toMatchObject({
      status: 'pending'
    })
  })

  it('an administrator still widens the scope', async () => {
    h.access.orders = { read: true }
    await db('nivaro_access_requests').insert({
      user: OTHER,
      collection: 'orders',
      item: '5',
      reasons: scopeReason,
      status: 'pending'
    })
    const res = await call('POST', '/api/access-requests/1/resolve', asAdmin, { decision: 'grant' })
    expect(res.statusCode).toBe(200)
    expect(await db('nivaro_user_scopes').count({ n: '*' }).first()).toMatchObject({ n: 1 })
  })

  it('a holder never decides their own request, and a policy grant needs a full read', async () => {
    h.access.orders = { read: true, rowFilter: { region: 1 } }
    await db('nivaro_access_requests').insert([
      { user: HOLDER, collection: 'orders', item: null, reasons: null, status: 'pending' },
      { user: OTHER, collection: 'orders', item: null, reasons: policyReason, status: 'pending' }
    ])
    const own = await call(
      'POST',
      '/api/access-requests/1/resolve',
      as('core.access_requests.approve'),
      {
        decision: 'grant'
      }
    )
    expect(own.statusCode).toBe(404)
    const policy = await call(
      'POST',
      '/api/access-requests/2/resolve',
      as('core.access_requests.approve'),
      { decision: 'grant' }
    )
    expect(policy.statusCode).toBe(403)
    expect(await db('nivaro_policies').count({ n: '*' }).first()).toMatchObject({ n: 0 })
    // Denying needs no full read.
    const deny = await call(
      'POST',
      '/api/access-requests/2/resolve',
      as('core.access_requests.approve'),
      {
        decision: 'deny'
      }
    )
    expect(deny.statusCode).toBe(200)
  })

  it('the queue a holder sees leaves out their own and unreadable collections', async () => {
    h.access.orders = { read: true }
    await db('nivaro_access_requests').insert([
      { user: HOLDER, collection: 'orders', status: 'pending' },
      { user: OTHER, collection: 'orders', status: 'pending' },
      { user: OTHER, collection: 'payroll', status: 'pending' }
    ])
    const res = await call('GET', '/api/access-requests', as('core.access_requests.approve'))
    expect(res.json().data.map((r: { id: number }) => r.id)).toEqual([2])
  })
})
