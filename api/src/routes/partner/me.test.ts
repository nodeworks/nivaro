import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner caller's own routes (routes/partner/me.ts): GET/PATCH /me and GET /workspace.
// Real partner config and wall (in-memory sqlite); the user store is a stand-in.

const state = vi.hoisted(() => ({
  db: null as unknown,
  callers: new Map<string, unknown>(),
  accountStates: new Map<string, unknown>(),
  users: new Map<string, Record<string, unknown>>()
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

vi.mock('../../services/users.js', () => ({
  getUser: vi.fn(async (id: string) => {
    const u = state.users.get(id)
    return u ? { ...u } : undefined
  }),
  updateUser: vi.fn(async (id: string, data: Record<string, unknown>) => {
    const u = state.users.get(id)
    if (u) Object.assign(u, data)
    return u ? { ...u } : undefined
  })
}))

vi.mock('../../services/partner/audit.js', () => ({ partnerAudit: vi.fn(async () => {}) }))
vi.mock('../../services/error-tracking.js', () => ({ trackError: vi.fn(async () => {}) }))

const { sqliteAfterCreate, sqliteCompat } = await import('../../db/sqlite.js')
const { up } = await import('../../db/migrations/603_partner_workspaces.js')
const cfg = await import('../../services/partner/config.js')
const hosts = await import('../../services/partner-hosts.js')
const users = await import('../../services/users.js')
const accounts = await import('../../services/partner-accounts.js')
const audit = await import('../../services/partner/audit.js')
const { partnerApiRoutes } = await import('./index.js')

sqliteCompat()

const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
const WS_OTHER = 'bbbbbbbb-2222-4222-8222-222222222222'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const CALLER_A = {
  userId: 'user-a',
  orgId: ORG_A,
  orgItemId: 'sup-a',
  workspaceId: WS,
  isOrgAdmin: true
}
const HOST = 'portal.example.com'
const PROOF = randomBytes(24).toString('hex')
const INVALID = { error: { code: 'INVALID', message: 'That request is not valid.' } }
const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found.' } }

let d: Knex
let app: FastifyInstance
const fakeRedis = { incr: async () => 1, ttl: async () => 100, expire: async () => 1 }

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
  await d.schema.createTable('nivaro_workflow_transitions', (t) => {
    t.string('id', 36).primary()
    t.string('label', 100)
    t.string('template', 36)
    t.text('actions').nullable()
  })
  await d('nivaro_workspaces').insert([
    { id: WS, name: 'Suppliers', kind: 'partner' },
    { id: WS_OTHER, name: 'Carriers', kind: 'partner' }
  ])
  await d('nivaro_partner_workspaces').insert([
    {
      workspace_id: WS,
      org_collection: 'suppliers',
      branding: JSON.stringify({ title: 'Supplier portal', accent: '#0aa' })
    },
    { workspace_id: WS_OTHER, org_collection: 'carriers' }
  ])
  await d('nivaro_partner_orgs').insert({
    id: ORG_A,
    workspace_id: WS,
    linked_item: 'sup-a',
    name: 'Org A',
    status: 'active'
  })
  await d('nivaro_workflow_transitions').insert([
    { id: 't-submit', label: 'Submit quote', template: 'tpl', actions: '{"internal":"x"}' },
    { id: 't-approve', label: 'Approve', template: 'tpl' }
  ])
  await d('nivaro_partner_collections').insert([
    {
      workspace_id: WS,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title', 'amount']),
      writable_fields: JSON.stringify(['amount']),
      filterable_fields: JSON.stringify(['title']),
      may_create: false,
      share_field: 'supplier',
      transitions: JSON.stringify(['t-submit', 't-gone'])
    },
    {
      workspace_id: WS_OTHER,
      collection: 'loads',
      readable_fields: JSON.stringify(['ref']),
      writable_fields: JSON.stringify([]),
      filterable_fields: JSON.stringify([]),
      may_create: false,
      share_field: 'carrier'
    }
  ])
  cfg.forgetPartnerConfig()

  hosts.setStaticPartnerHostsForTest([{ host: HOST, workspace: WS, routes: [] }], PROOF)
  app = Fastify({ logger: false })
  app.decorate('redis', fakeRedis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  hosts.resetPartnerHostsForTest()
  await d.destroy()
})

beforeEach(() => {
  vi.clearAllMocks()
  accounts.resetPartnerAccountsForTest()
  state.callers.clear()
  state.accountStates.clear()
  state.callers.set('user-a', CALLER_A)
  state.accountStates.set('user-a', 'active')
  state.users.clear()
  state.users.set('user-a', {
    id: 'user-a',
    email: 'pat@supplier.example',
    first_name: 'Pat',
    last_name: 'Lee',
    phone: null,
    role: 'partner-role',
    status: 'active',
    preferences: { secret: true }
  })
})

describe('GET /me', () => {
  it('answers the profile, the organisation and the admin flag only', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/partner/me', headers: as('user-a') })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      data: {
        id: 'user-a',
        email: 'pat@supplier.example',
        first_name: 'Pat',
        last_name: 'Lee',
        phone: null,
        org: { id: ORG_A, name: 'Org A' },
        is_org_admin: true,
        second_factor: null,
        insights: true
      }
    })
  })

  it('/me says insights true for an org admin, false for a member while the audience is org_admins', async () => {
    const me = async () =>
      (await app.inject({ method: 'GET', url: '/api/partner/me', headers: as('user-a') })).json()
        .data.insights
    expect(await me()).toBe(true)
    state.callers.set('user-a', { ...CALLER_A, isOrgAdmin: false })
    expect(await me()).toBe(false)
  })

  it('second_factor says which sign-in step the person has: totp, email or null', async () => {
    const factor = async () =>
      (await app.inject({ method: 'GET', url: '/api/partner/me', headers: as('user-a') })).json()
        .data.second_factor
    expect(await factor()).toBeNull()
    state.users.get('user-a')!.totp_enabled = true
    expect(await factor()).toBe('totp')
    // The authenticator wins over a registered emailed-code check.
    accounts.registerCorePartnerSecondFactor(async () => 'email')
    expect(await factor()).toBe('totp')
    state.users.get('user-a')!.totp_enabled = false
    expect(await factor()).toBe('email')
  })

  it('a second-factor check that cannot answer is BUSY, never "none"', async () => {
    accounts.registerCorePartnerSecondFactor(async () => {
      throw new Error('boom')
    })
    const res = await app.inject({ method: 'GET', url: '/api/partner/me', headers: as('user-a') })
    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('BUSY')
  })

  it('an internal host answers 404; no user answers 401 NOT_ALLOWED', async () => {
    const internal = await app.inject({
      method: 'GET',
      url: '/api/partner/me',
      headers: { host: HOST, 'x-test-user': 'user-a' }
    })
    expect(internal.statusCode).toBe(404)
    expect(internal.json()).toEqual(NOT_FOUND)
    const anon = await app.inject({ method: 'GET', url: '/api/partner/me', headers: as(null) })
    expect(anon.statusCode).toBe(401)
  })
})

describe('PATCH /me', () => {
  it('changes name and phone only, and audits profile', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/partner/me',
      headers: as('user-a'),
      payload: { first_name: ' Robin ', phone: '+1 555 0100' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({ first_name: 'Robin', phone: '+1 555 0100' })
    expect(vi.mocked(users.updateUser).mock.calls[0]).toEqual([
      'user-a',
      { first_name: 'Robin', phone: '+1 555 0100' }
    ])
    expect(audit.partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      CALLER_A,
      'profile'
    )
  })

  it('anything else is INVALID and nothing is written', async () => {
    for (const payload of [
      { email: 'x@y.z' },
      { first_name: 'A', role: 'admin' },
      { first_name: 5 },
      { last_name: 'x'.repeat(300) },
      { phone: 'call\nme' },
      {}
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/partner/me',
        headers: as('user-a'),
        payload
      })
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json()).toEqual(INVALID)
    }
    expect(users.updateUser).not.toHaveBeenCalled()
  })
})

describe('GET /workspace', () => {
  it("answers the caller workspace's views with transition labels only", async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/workspace',
      headers: as('user-a')
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      data: {
        name: 'Suppliers',
        branding: { title: 'Supplier portal', accent: '#0aa' },
        collections: [
          {
            collection: 'quotes',
            readable: ['id', 'title', 'amount'],
            writable: ['amount'],
            filterable: ['title'],
            may_create: false,
            transitions: [{ id: 't-submit', label: 'Submit quote' }]
          }
        ]
      }
    })
    expect(res.body).not.toContain('loads')
    expect(res.body).not.toContain('internal')
    expect(res.body).not.toContain('supplier"')
  })
})
