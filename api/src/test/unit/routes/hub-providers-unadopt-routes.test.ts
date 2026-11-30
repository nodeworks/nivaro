import { join } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Unadopt ("Stop managing") over REST: POST /api/hub/resources/plan with `action: 'unadopt'`, then
// POST /api/hub/resource-changes/:id/start, through the REAL change engine (inline runs), the real
// store and the real credential gate on in-memory SQLite. Who may: an owner of the app (through an
// allowed connection), Hub administrators for shared rows; a hub:read key and an MCP tool call
// plan but never start. Refusals answer their code (NOT_ADOPTED, HAS_DEPENDENTS…). Auth is faked
// from headers: x-user, x-admin, x-auth, x-scopes, x-mcp.

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db, migrationsDir: '/nowhere' }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = async (req: FastifyRequest) => {
    const h = req.headers as Record<string, string | undefined>
    const id = h['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' } as never
    req.isAdmin = h['x-admin'] === '1'
    req.authMethod = (h['x-auth'] ?? 'session') as never
    if (h['x-scopes']) req.apiKeyScopes = JSON.parse(h['x-scopes'])
    if (h['x-mcp'] === '1') req.mcpInner = true
  }
  const admin = async (req: FastifyRequest) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const { hubProviderRoutes } = await import('../../../routes/hub-providers.js')
const { installHubCredentialGate } = await import('../../../services/hub/api/gate.js')
const registry = await import('../../../services/hub/providers/registry.js')
const store = await import('../../../services/hub/providers/store.js')
const deps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
const { HUB_ROUTES } = await import('../../../services/hub/api/catalog.js')

import type { ProviderAdapter } from '../../../services/hub/providers/types.js'

const MIGRATIONS = [
  '542_hub_tables',
  '543_hub_promotions',
  '544_hub_databases',
  '553_hub_moves',
  '565_hub_release_ops',
  '570_hub_people_owner_policy',
  '573_hub_change_ops',
  '579_hub_lifecycle',
  '582_hub_providers',
  '583_hub_provider_hooks',
  '584_hub_provider_bindings',
  '586_hub_provider_costs',
  '587_hub_location_builds'
]

const ADMIN = 'AAAAAAAA-0000-4000-8000-000000000001'
const OWNER = 'BBBBBBBB-0000-4000-8000-000000000002'
const OTHER = 'CCCCCCCC-0000-4000-8000-000000000003'
const admin = { 'x-user': ADMIN, 'x-admin': '1' }
const owner = { 'x-user': OWNER }
const other = { 'x-user': OTHER }
const key = (level: 'read' | 'write', who: Record<string, string> = admin) => ({
  ...who,
  'x-auth': 'api_key',
  'x-scopes': JSON.stringify([
    { collection: '*', actions: ['*'] },
    { collection: '$hub', actions: level === 'write' ? ['read', 'write'] : ['read'] }
  ])
})

const providerCalls: string[] = []
const adapter: ProviderAdapter = {
  key: 'demo',
  label: 'Demo',
  connection: { fields: [], hosts: () => ['demo.example'], describe: () => 'Demo' },
  types: (['app', 'shared'] as const).map((scope) => ({
    key: scope === 'app' ? 'demo.thing' : 'demo.net',
    label: scope === 'app' ? 'Thing' : 'Net',
    scope,
    fields: [
      { key: 'name', label: 'Name', kind: 'string' as const, required: true },
      { key: 'parent', label: 'Parent', kind: 'ref' as const, refType: 'demo.thing' }
    ],
    capabilities: {
      create: true,
      update: true,
      delete: true,
      adopt: true,
      snapshot: false,
      tag: false
    },
    reversible: true,
    refs: [{ field: 'parent', type: 'demo.thing' }],
    risk: () => []
  })),
  testConnection: async () => ({ ok: true, identity: 'demo', permissions: [], missing: [] }),
  observe: async () => {
    providerCalls.push('observe')
    return null
  },
  list: async () => {
    providerCalls.push('list')
    return { items: [], cursor: null }
  },
  plan: () => {
    providerCalls.push('plan')
    return []
  },
  apply: async () => {
    providerCalls.push('apply')
    return { ok: true, externalId: null, observed: null }
  }
}

let app: FastifyInstance
let prevHub: string | undefined
let prevKey: string | undefined
let appA = 0
let appB = 0
let envA = 0
let connId = 0
let n = 0

function inject(
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = admin
) {
  return app.inject({ method, url: `/api/hub${url}`, payload: payload as never, headers })
}

async function insert(table: string, values: Record<string, unknown>): Promise<number> {
  const [r] = await db(table).insert(values).returning('id')
  return Number(typeof r === 'object' ? (r as { id: number }).id : r)
}

async function thing(
  o: {
    adopted?: boolean
    scope?: 'app' | 'shared'
    app?: number
    refs?: Array<{ field: string; resourceId: number }>
  } = {}
) {
  const scope = o.scope ?? 'app'
  const name = `thing-${++n}`
  return store.insertResource({
    connection_id: connId,
    provider: 'demo',
    type: scope === 'app' ? 'demo.thing' : 'demo.net',
    external_id: `ext-${name}`,
    name,
    scope,
    app_id: scope === 'app' ? (o.app ?? appA) : null,
    environment_id: scope === 'app' && (o.app ?? appA) === appA ? envA : null,
    desired: { name },
    refs: o.refs ?? [],
    adopted: o.adopted ?? true
  })
}

const planBody = (resourceId: number, scope: 'app' | 'shared' = 'app', appId = appA) => ({
  connectionId: connId,
  scope,
  ...(scope === 'app' ? { appId, environmentId: appId === appA ? envA : undefined } : {}),
  ops: [{ action: 'unadopt', resourceId }]
})

beforeAll(async () => {
  prevHub = process.env.HUB
  prevKey = process.env.ENCRYPTION_KEY
  process.env.HUB = 'on'
  process.env.ENCRYPTION_KEY = 'd'.repeat(64)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  app = Fastify()
  installHubCredentialGate(app)
  await app.register(hubProviderRoutes, { prefix: '/api/hub' })
  await app.ready()
  appA = await insert('nivaro_hub_apps', { key: 'app-a', name: 'A' })
  appB = await insert('nivaro_hub_apps', { key: 'app-b', name: 'B' })
  envA = await insert('nivaro_hub_environments', {
    app_id: appA,
    key: 'dev',
    position: 0,
    base_url: 'https://a.example.com',
    hub_token: 'sealed',
    production: false
  })
  await db('nivaro_hub_app_owners').insert({ app_id: appA, user_id: OWNER })
  await db('nivaro_hub_app_owners').insert({ app_id: appB, user_id: OTHER })
  registry.resetProvidersForTest()
  registry.registerProvider(adapter)
  connId = (
    await store.createConnection({ provider: 'demo', name: 'Demo', config: {}, secrets: {} })
  ).id
  await store.setAppAllowedConnections(appA, [connId])
  await store.setAppAllowedConnections(appB, [connId])
})

afterAll(async () => {
  await app.close()
  await db.destroy()
  if (prevHub === undefined) delete process.env.HUB
  else process.env.HUB = prevHub
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
})

beforeEach(async () => {
  registry.resetProvidersForTest()
  registry.registerProvider(adapter)
  locks.resetMemoryResourceLocksForTest()
  deps.resetResourceEngineForTest()
  deps.configureResourceEngine({
    lock: () => locks.memoryResourceLock(),
    inline: true,
    notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
  })
  providerCalls.length = 0
  for (const t of [
    'nivaro_hub_resources',
    'nivaro_hub_resource_changes',
    'nivaro_hub_resource_bindings'
  ])
    await db(t).del()
})

describe('unadopt over REST', () => {
  it('the catalog names unadopt on the plan route', () => {
    const plan = HUB_ROUTES.find((r) => r.method === 'POST' && r.path === '/resources/plan')
    expect(JSON.stringify(plan)).toContain('unadopt')
  })

  it('an owner plans and starts it on their own app; the row is gone, the provider untouched', async () => {
    const r = await thing()
    const res = await inject('POST', '/resources/plan', planBody(r.id), owner)
    expect(res.statusCode).toBe(200)
    const plan = res.json().data
    expect(plan.ops).toEqual([
      expect.objectContaining({ kind: 'noop', action: 'unadopt', resourceId: r.id })
    ])
    expect(plan.ops[0].reason).toContain('Nothing changes at the provider')
    expect(plan.blockers).toEqual([])
    const start = await inject(
      'POST',
      `/resource-changes/${plan.changeId}/start`,
      { planHash: plan.planHash },
      owner
    )
    expect(start.statusCode).toBe(202)
    expect(start.json().data.status).toBe('applied')
    expect((await store.readResource(r.id))?.deleted_at).not.toBeNull()
    // The owner no longer sees it; the change stays in the history.
    const list = await inject('GET', `/resources?app=${appA}`, undefined, owner)
    expect(list.json().data.map((x: { id: number }) => x.id)).not.toContain(r.id)
    expect(
      (await inject('GET', `/resource-changes/${plan.changeId}`, undefined, owner)).statusCode
    ).toBe(200)
    expect(providerCalls).toEqual([])
  })

  it('another app’s owner and a non-admin on a shared row are refused', async () => {
    const r = await thing()
    const foreign = await inject('POST', '/resources/plan', planBody(r.id), other)
    expect(foreign.statusCode).toBe(403)
    expect(foreign.json().code).toBe('ADMIN_ONLY')
    const net = await thing({ scope: 'shared' })
    const shared = await inject('POST', '/resources/plan', planBody(net.id, 'shared'), owner)
    expect(shared.statusCode).toBe(403)
    expect(shared.json().code).toBe('SHARED_ADMIN_ONLY')
    const ok = await inject('POST', '/resources/plan', planBody(net.id, 'shared'), admin)
    expect(ok.statusCode).toBe(200)
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
  })

  it('refusals answer their code: NOT_ADOPTED at plan, HAS_DEPENDENTS and IN_USE at start', async () => {
    const made = await thing({ adopted: false })
    const notAdopted = await inject('POST', '/resources/plan', planBody(made.id), owner)
    expect(notAdopted.statusCode).toBe(409)
    expect(notAdopted.json().code).toBe('NOT_ADOPTED')

    const parent = await thing()
    await thing({ refs: [{ field: 'parent', resourceId: parent.id }] })
    const p = (await inject('POST', '/resources/plan', planBody(parent.id), owner)).json().data
    expect(p.blockers.map((b: { code: string }) => b.code)).toEqual(['HAS_DEPENDENTS'])
    const start = await inject(
      'POST',
      `/resource-changes/${p.changeId}/start`,
      { planHash: p.planHash },
      owner
    )
    expect(start.statusCode).toBe(409)
    expect(start.json().code).toBe('HAS_DEPENDENTS')
    expect(start.json().details.blockers[0].message).toContain('thing-')

    const bound = await thing()
    await db('nivaro_hub_resource_bindings').insert({
      resource_id: bound.id,
      output_key: 'key',
      environment_id: envA,
      target: 'stack_secret',
      target_key: 'API_KEY'
    })
    const b = (await inject('POST', '/resources/plan', planBody(bound.id), owner)).json().data
    const s = await inject(
      'POST',
      `/resource-changes/${b.changeId}/start`,
      { planHash: b.planHash },
      owner
    )
    expect(s.statusCode).toBe(409)
    expect(s.json().code).toBe('IN_USE')
    expect(providerCalls).toEqual([])
  })

  it('a hub:read key and an MCP tool call plan it but never start it; a hub:write key does', async () => {
    const r = await thing()
    const read = await inject('POST', '/resources/plan', planBody(r.id), key('read'))
    expect(read.statusCode).toBe(200)
    const p = read.json().data
    const blocked = await inject(
      'POST',
      `/resource-changes/${p.changeId}/start`,
      { planHash: p.planHash },
      key('read')
    )
    expect(blocked.statusCode).toBe(403)
    expect(blocked.json().code).toBe('HUB_SCOPE_MISSING')
    const mcp = await inject(
      'POST',
      `/resource-changes/${p.changeId}/start`,
      { planHash: p.planHash },
      { ...admin, 'x-mcp': '1' }
    )
    expect(mcp.statusCode).toBe(403)
    expect(mcp.json().code).toBe('HUB_WRITE_NOT_FOR_AGENTS')
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
    const write = await inject(
      'POST',
      `/resource-changes/${p.changeId}/start`,
      { planHash: p.planHash },
      key('write')
    )
    expect(write.statusCode).toBe(202)
    expect((await store.readResource(r.id))?.deleted_at).not.toBeNull()
  })

  it('an unknown action is still a 400; unadopt with fields is refused by the engine', async () => {
    const r = await thing()
    const bad = await inject('POST', '/resources/plan', {
      ...planBody(r.id),
      ops: [{ action: 'forget', resourceId: r.id }]
    })
    expect(bad.statusCode).toBe(400)
    expect(JSON.stringify(bad.json())).toContain('unadopt')
    const fields = await inject('POST', '/resources/plan', {
      ...planBody(r.id),
      ops: [{ action: 'unadopt', resourceId: r.id, fields: { name: 'x' } }]
    })
    expect(fields.statusCode).toBe(400)
    expect(fields.json().code).toBe('INVALID_FIELDS')
  })
})
