import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub deploy locations (AWS), Task 16: the admin routes under /api/hub/locations. Real SQLite for
// the location rows, drivers, shared deployments, managed resources and the cost run-rate; the
// plan's AWS reads are a fake dep (no live call), the agent update is mocked (its own tests cover
// it). The build start runs for real up to its re-plan, so a stale hash is the service's own
// STALE_PLAN.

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
  const sign = async (req: {
    headers: Record<string, string | undefined>
    user?: unknown
    isAdmin?: boolean
  }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' }
    req.isAdmin = req.headers['x-admin'] === '1'
  }
  const admin = async (req: Parameters<typeof sign>[0]) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))

const m = vi.hoisted(() => ({
  ami: 'ami-0b2b2b2b',
  planAgentUpdate: vi.fn(),
  runAgentUpdate: vi.fn(),
  clearSuspension: vi.fn(async () => undefined),
  detect: vi.fn(async () => '198.51.100.9/32'),
  planAddress: vi.fn(),
  settle: vi.fn(async () => false),
  startChange: vi.fn()
}))

vi.mock('../../../services/hub/location/plan-deps.js', () => ({
  defaultLocationPlanDeps: () => ({
    resolveAmi: async () => m.ami,
    readZone: async (id: number) =>
      id === 7 ? { connectionId: 1, domain: 'apps.example.com', private: false } : null,
    readNetwork: async () => ({
      zones: [
        { name: 'us-east-1a', type: 'availability-zone' },
        { name: 'us-east-1b', type: 'availability-zone' }
      ],
      subnets: []
    }),
    estimate: async () => ({ monthly_cents: 4200, lines: [] }),
    keyTaken: async () => false,
    // images.ts pins are placeholders until release (plan tests cover the guard)
    unreleasedImages: () => []
  })
}))
vi.mock('../../../services/hub/location/agent-update.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/location/agent-update.js')>()),
  planAgentUpdate: m.planAgentUpdate,
  runAgentUpdate: m.runAgentUpdate,
  clearSuspension: m.clearSuspension
}))
vi.mock('../../../services/hub/location/hub-address.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/location/hub-address.js')>()),
  detectHubAddress: m.detect
}))
vi.mock('../../../services/hub/location/watch.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/location/watch.js')>()),
  planHubAddressUpdate: m.planAddress,
  settleAddressUpdate: m.settle
}))
vi.mock('../../../services/hub/providers/engine/contract.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/providers/engine/contract.js')>()),
  startResourceChange: m.startChange
}))
vi.mock('../../../services/hub/location/remove.js', async (orig) => {
  const real = await orig<typeof import('../../../services/hub/location/remove.js')>()
  return { ...real, startLocationRemoval: vi.fn(real.startLocationRemoval) }
})

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/544_hub_databases.js'),
  await import('../../../db/migrations/552_hub_shared_deployments.js'),
  await import('../../../db/migrations/582_hub_providers.js'),
  await import('../../../db/migrations/585_hub_cost_live.js'),
  await import('../../../db/migrations/587_hub_location_builds.js')
]
const { hubLocationRoutes } = await import('../../../routes/hub-locations.js')
const { insertLocationBuild } = await import('../../../services/hub/location/store.js')
const { startLocationRemoval } = await import('../../../services/hub/location/remove.js')
const { HUB_ROUTES } = await import('../../../services/hub/api/catalog.js')

import type { LocationInput } from '../../../services/hub/location/plan.js'
import type { LocationBuildInsert } from '../../../services/hub/location/store.js'

const ADMIN_ID = 'AAAAAAAA-0000-4000-8000-000000000001'
const asAdmin = { 'x-user': ADMIN_ID, 'x-admin': '1' }
const asOwner = { 'x-user': 'BBBBBBBB-0000-4000-8000-000000000002' }

const INPUT: LocationInput = {
  key: 'east',
  name: 'East',
  connection_id: 1,
  region: 'us-east-1',
  network: { cidr: '10.40.0.0/16' },
  instance_type: 't3.medium',
  root_volume_gb: 40,
  key_name: null,
  zone_resource_id: 7,
  tls_mode: 'letsencrypt',
  acme_email: 'ops@example.com',
  hub_cidrs: ['203.0.113.7/32'],
  shared_database: null
}

let app: FastifyInstance

beforeAll(async () => {
  for (const mig of migrations) await mig.up(db)
  app = Fastify()
  await app.register(async (f) => hubLocationRoutes(f), { prefix: '/api/hub' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
})
beforeEach(async () => {
  m.ami = 'ami-0b2b2b2b'
  vi.clearAllMocks()
  for (const t of [
    'nivaro_hub_location_builds',
    'nivaro_hub_drivers',
    'nivaro_hub_shared_deployments',
    'nivaro_hub_resources',
    'nivaro_hub_resource_changes',
    'nivaro_hub_cost_runrate'
  ])
    await db(t).del()
})

async function driver(config: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db('nivaro_hub_drivers')
    .insert({ kind: 'docker', name: 'East box', config: JSON.stringify(config), secret: null })
    .returning('id')
  return Number(typeof row === 'object' ? (row as { id: number }).id : row)
}

async function resource(type: string, name: string): Promise<number> {
  const [row] = await db('nivaro_hub_resources')
    .insert({
      connection_id: 1,
      provider: 'aws',
      type,
      external_id: `ext-${name}`,
      name,
      scope: 'shared',
      desired: '{}',
      observed: null,
      tags: '{}',
      refs: '[]'
    })
    .returning('id')
  return Number(typeof row === 'object' ? (row as { id: number }).id : row)
}

function build(over: Partial<LocationBuildInsert> = {}): Promise<number> {
  return insertLocationBuild({
    key: 'east',
    connection_id: 1,
    kind: 'build',
    driver_id: null,
    status: 'ready',
    plan: { input: INPUT },
    plan_hash: 'a'.repeat(64),
    made: { resources: {}, adopted: [], change_ids: {} },
    steps: [{ key: 'network', status: 'done', at: null, note: null }],
    created_by: ADMIN_ID,
    ...over
  })
}

/** Every route the file registers, as the catalog guard reads them. */
function routesInFile(): Array<[string, string]> {
  const src = readFileSync(join(import.meta.dirname, '../../../routes/hub-locations.ts'), 'utf8')
  return [...src.matchAll(/\bapp\.(get|post|put|patch|delete)(?:<[^>]*>)?\(\s*'([^']+)'/g)].map(
    (x) => [x[1].toUpperCase(), x[2]] as [string, string]
  )
}

describe('hub location routes', () => {
  it('owner gets 403 on every route', async () => {
    const routes = routesInFile()
    expect(routes).toHaveLength(14)
    for (const [method, path] of routes) {
      const url = `/api/hub${path.replace(':id', '1')}`
      const res = await app.inject({
        method: method as 'GET' | 'POST',
        url,
        headers: asOwner,
        payload: method === 'GET' ? undefined : {}
      })
      expect(res.statusCode, `${method} ${url}`).toBe(403)
    }
    expect(startLocationRemoval).not.toHaveBeenCalled()
    expect(m.startChange).not.toHaveBeenCalled()
  })

  it('plan → start with stale hash 409 STALE_PLAN', async () => {
    const plan = await app.inject({
      method: 'POST',
      url: '/api/hub/locations/plan',
      headers: asAdmin,
      payload: INPUT
    })
    expect(plan.statusCode).toBe(200)
    const planned = plan.json().data
    expect(planned.plan_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(planned.estimate.monthly_cents).toBe(4200)
    // A newer machine image came out between the plan and the start.
    m.ami = 'ami-0c3c3c3c'
    const start = await app.inject({
      method: 'POST',
      url: '/api/hub/locations',
      headers: asAdmin,
      payload: { input: INPUT, plan_hash: planned.plan_hash }
    })
    expect(start.statusCode).toBe(409)
    expect(start.json().code).toBe('STALE_PLAN')
    expect(await db('nivaro_hub_location_builds').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('refuses a start without an input or a plan hash', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/hub/locations',
      headers: asAdmin,
      payload: { input: INPUT }
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('BAD_INPUT')
  })

  it('a bad plan input answers the plan code, never a 500', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/hub/locations/plan',
      headers: asAdmin,
      payload: { ...INPUT, zone_resource_id: 99 }
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('ZONE_NOT_MANAGED')
  })

  it('detail never contains enrol_code_sealed or token_sealed', async () => {
    const vm = await resource('aws.ec2_instance', 'nvr-east')
    await db('nivaro_hub_cost_runrate').insert({
      sampled_at: new Date(),
      provider: 'aws',
      resource_id: vm,
      kind: 'resource',
      monthly_cents: 3000,
      basis: 'list',
      confidence: 'high'
    })
    const id = await build({
      made: {
        resources: { instance: vm },
        adopted: [],
        change_ids: {},
        enrol_code_sealed: 'SEALED-ENROL',
        token_sealed: 'SEALED-TOKEN',
        db_password_sealed: 'SEALED-DBPASS',
        instance_id: 'i-0123'
      } as never
    })
    const res = await app.inject({
      method: 'GET',
      url: `/api/hub/locations/${id}`,
      headers: asAdmin
    })
    expect(res.statusCode).toBe(200)
    const text = res.body
    for (const bad of ['_sealed', 'SEALED-ENROL', 'SEALED-TOKEN', 'SEALED-DBPASS'])
      expect(text).not.toContain(bad)
    const data = res.json().data
    expect(data.made.instance_id).toBe('i-0123')
    expect(data.steps).toEqual([{ key: 'network', status: 'done', at: null, note: null }])
    expect(data.parts).toEqual([
      expect.objectContaining({
        role: 'instance',
        resource_id: vm,
        type: 'aws.ec2_instance',
        deleted: false,
        monthly_cents: 3000
      })
    ])
  })

  it('lists builds only, with driver, suspension, run-rate and the latest removal / agent update', async () => {
    const d = await driver({ suspended: true, hub_cidrs: ['198.51.100.9/32'] })
    const vm = await resource('aws.ec2_instance', 'nvr-east')
    await db('nivaro_hub_cost_runrate').insert([
      {
        sampled_at: new Date(Date.now() - 3_600_000),
        resource_id: vm,
        kind: 'resource',
        monthly_cents: 1000,
        basis: 'list',
        confidence: 'high'
      },
      {
        sampled_at: new Date(),
        resource_id: vm,
        kind: 'resource',
        monthly_cents: 3000,
        basis: 'list',
        confidence: 'high'
      }
    ])
    const id = await build({
      driver_id: d,
      made: { resources: { instance: vm }, adopted: [], change_ids: {} }
    })
    await build({
      key: 'east-agent-1',
      kind: 'agent_update',
      driver_id: d,
      status: 'failed',
      plan: null
    })
    await build({
      key: 'east-agent-2',
      kind: 'agent_update',
      driver_id: d,
      status: 'ready',
      plan: null
    })
    const res = await app.inject({ method: 'GET', url: '/api/hub/locations', headers: asAdmin })
    expect(res.statusCode).toBe(200)
    const rows = res.json().data
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id,
      key: 'east',
      name: 'East',
      region: 'us-east-1',
      tls_mode: 'letsencrypt',
      shared_database: false,
      hub_cidrs: ['198.51.100.9/32'],
      status: 'ready',
      suspended: true,
      driver: { id: d, name: 'East box', suspended: true },
      monthly_cents: 3000,
      agent_update: { status: 'ready' },
      removal: null
    })
    expect(res.body).not.toContain('_sealed')
  })

  it('list and detail say the TLS mode, the shared database and the current Hub address list', async () => {
    const d = await driver({ hub_cidrs: ['192.0.2.4/32'] })
    const id = await build({
      driver_id: d,
      plan: {
        input: {
          ...INPUT,
          tls_mode: 'load_balancer',
          shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
        }
      }
    })
    await build({
      key: 'east-address-1',
      kind: 'address_update',
      driver_id: d,
      status: 'failed',
      plan: { hub_cidrs: ['192.0.2.5/32'] },
      error_code: 'STEP_FAILED'
    })
    const list = await app.inject({ method: 'GET', url: '/api/hub/locations', headers: asAdmin })
    expect(list.json().data[0]).toMatchObject({
      id,
      tls_mode: 'load_balancer',
      shared_database: true,
      hub_cidrs: ['192.0.2.4/32']
    })
    const detail = await app.inject({
      method: 'GET',
      url: `/api/hub/locations/${id}`,
      headers: asAdmin
    })
    const data = detail.json().data
    expect(data.driver.hub_cidrs).toEqual(['192.0.2.4/32'])
    expect(data.runs).toEqual([
      expect.objectContaining({
        kind: 'address_update',
        status: 'failed',
        error_code: 'STEP_FAILED',
        created_at: expect.any(String),
        updated_at: expect.any(String)
      })
    ])
  })

  it('answers the Hub address', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/hub/locations/hub-address',
      headers: asAdmin
    })
    expect(res.json().data).toEqual({ address: '198.51.100.9/32' })
  })

  it('remove without the typed key 400 CONFIRM_REQUIRED', async () => {
    const id = await build()
    for (const confirm of [undefined, '', 'west']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/remove`,
        headers: asAdmin,
        payload: { plan_hash: 'b'.repeat(64), ...(confirm === undefined ? {} : { confirm }) }
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('CONFIRM_REQUIRED')
    }
    expect(startLocationRemoval).not.toHaveBeenCalled()
  })

  it('remove passes the typed key on to the service as the person', async () => {
    const id = await build()
    vi.mocked(startLocationRemoval).mockResolvedValueOnce(55)
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/remove`,
      headers: asAdmin,
      payload: { plan_hash: 'b'.repeat(64), confirm: 'east' }
    })
    expect(res.statusCode).toBe(202)
    expect(res.json().data).toEqual({ id: 55 })
    expect(startLocationRemoval).toHaveBeenCalledWith(
      id,
      'b'.repeat(64),
      { id: ADMIN_ID, isAdmin: true, via: 'session' },
      'east'
    )
  })

  it('remove plan answers the service refusal (409, code + details) while a shared deployment uses the driver', async () => {
    const d = await driver()
    const id = await build({ driver_id: d })
    await db('nivaro_hub_shared_deployments').insert({
      key: 'pool-a',
      name: 'Pool A',
      mode: 'docker',
      driver_id: d,
      link_url: 'https://pool-a.example.com',
      status: 'live'
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/remove/plan`,
      headers: asAdmin
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({
      code: 'LOCATION_IN_USE',
      details: { environments: [], shared_deployments: ['pool-a'] }
    })
  })

  it('remove plan lists the parts when nothing uses the location', async () => {
    const d = await driver()
    const vm = await resource('aws.ec2_instance', 'nvr-east')
    const id = await build({
      driver_id: d,
      made: { resources: { instance: vm }, adopted: [], change_ids: {} }
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/remove/plan`,
      headers: asAdmin
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.parts).toEqual([expect.objectContaining({ resource_id: vm })])
  })

  it('lift-suspension clears it as the person, audited by the service', async () => {
    const d = await driver({ suspended: true })
    const id = await build({ driver_id: d })
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/lift-suspension`,
      headers: asAdmin
    })
    expect(res.statusCode).toBe(200)
    expect(m.clearSuspension).toHaveBeenCalledWith(d, ADMIN_ID)
  })

  it('agent update start refuses 409 ALREADY_RUNNING while an update still beats', async () => {
    const d = await driver()
    const id = await build({ driver_id: d })
    await build({
      key: 'east-agent-1',
      kind: 'agent_update',
      driver_id: d,
      status: 'running',
      plan: null,
      heartbeat_at: new Date()
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/agent-update`,
      headers: asAdmin,
      payload: { plan_hash: 'c'.repeat(64) }
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('ALREADY_RUNNING')
    expect(m.planAgentUpdate).not.toHaveBeenCalled()
    expect(m.runAgentUpdate).not.toHaveBeenCalled()
  })

  it('agent update start refuses a stale plan before anything runs', async () => {
    const d = await driver()
    const id = await build({ driver_id: d })
    m.planAgentUpdate.mockResolvedValue({
      from: { agent: '0.2.5', traefik: null },
      to: { agent: '0.2.6', traefik: 'traefik:v3' },
      plan_hash: 'c'.repeat(64)
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/agent-update`,
      headers: asAdmin,
      payload: { plan_hash: 'd'.repeat(64) }
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STALE_PLAN')
    expect(m.runAgentUpdate).not.toHaveBeenCalled()
    m.runAgentUpdate.mockResolvedValue(9)
    const ok = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${id}/agent-update`,
      headers: asAdmin,
      payload: { plan_hash: 'c'.repeat(64) }
    })
    expect(ok.statusCode).toBe(202)
    expect(m.runAgentUpdate).toHaveBeenCalledWith(d, 'c'.repeat(64), ADMIN_ID)
  })

  describe('Hub address update', () => {
    /** A planned change row with a fixed id (the address update names 11 and 12). */
    async function changeRow(id: number, status = 'planned') {
      await db('nivaro_hub_resource_changes').insert({
        id,
        connection_id: 1,
        scope: id === 11 ? 'shared' : 'app',
        status,
        plan: null,
        plan_hash: (id === 11 ? 'e' : 'f').repeat(64),
        steps: '[]'
      })
    }
    const setStatus = (id: number, status: string) =>
      db('nivaro_hub_resource_changes').where({ id }).update({ status })

    async function change(scope: string, appId: number | null = null): Promise<number> {
      const [row] = await db('nivaro_hub_resource_changes')
        .insert({
          connection_id: 1,
          scope,
          app_id: appId,
          environment_id: appId ? 20 : null,
          status: 'planned',
          plan: JSON.stringify({
            request: { connectionId: 1, scope, ops: [] },
            ops: [],
            gates: [],
            needsConfirm: null,
            needsApproval: false,
            blockers: [],
            preconditionFingerprint: 'x',
            resourceIds: [],
            sealed: 'SEALED-ENVELOPE'
          }),
          plan_hash: scope === 'shared' ? 'e'.repeat(64) : 'f'.repeat(64),
          steps: '[]'
        })
        .returning('id')
      return Number(typeof row === 'object' ? (row as { id: number }).id : row)
    }

    it('plans every change (shared + per app) and answers what it skipped', async () => {
      const d = await driver()
      const id = await build({ driver_id: d })
      const shared = await change('shared')
      const appChange = await change('app', 3)
      m.planAddress.mockResolvedValue({
        changeId: shared,
        planHash: 'e'.repeat(64),
        changeIds: { address: shared, app_3_20: appChange },
        skipped: [44]
      })
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/plan`,
        headers: asAdmin,
        payload: { cidrs: ['198.51.100.9/32'] }
      })
      expect(res.statusCode).toBe(200)
      const data = res.json().data
      expect(data.skipped).toEqual([44])
      expect(
        data.changes.map((c: { id: number; plan_hash: string }) => [c.id, c.plan_hash])
      ).toEqual([
        [shared, 'e'.repeat(64)],
        [appChange, 'f'.repeat(64)]
      ])
      expect(res.body).not.toContain('SEALED-ENVELOPE')
      expect(m.planAddress).toHaveBeenCalledWith(d, ['198.51.100.9/32'], {
        actor: { id: ADMIN_ID, isAdmin: true, via: 'session' }
      })
    })

    it('starts every planned change as the admin, then settles; refuses a change of another run', async () => {
      const d = await driver()
      const id = await build({ driver_id: d })
      const row = await build({
        key: 'east-address-1',
        kind: 'address_update',
        driver_id: d,
        status: 'planned',
        plan: { hub_cidrs: ['198.51.100.9/32'] },
        made: { resources: {}, adopted: [], change_ids: { address: 11, app_3_20: 12 } }
      })
      await changeRow(11)
      await changeRow(12)
      const foreign = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: { changes: [{ id: 99, plan_hash: 'e'.repeat(64) }] }
      })
      expect(foreign.statusCode).toBe(400)
      expect(m.startChange).not.toHaveBeenCalled()

      m.startChange.mockResolvedValue({ status: 'running' })
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: {
          changes: [
            { id: 11, plan_hash: 'e'.repeat(64) },
            { id: 12, plan_hash: 'f'.repeat(64) }
          ]
        }
      })
      expect(res.statusCode).toBe(202)
      expect(res.json().data.started).toEqual([
        { id: 11, status: 'running' },
        { id: 12, status: 'running' }
      ])
      const admin = { id: ADMIN_ID, isAdmin: true, via: 'session' }
      expect(m.startChange).toHaveBeenCalledWith(11, { planHash: 'e'.repeat(64) }, admin)
      expect(m.startChange).toHaveBeenCalledWith(12, { planHash: 'f'.repeat(64) }, admin)
      expect(m.settle).toHaveBeenCalledWith(row)
    })

    it('refuses a part of an address update 400 ADDRESS_CHANGES_INCOMPLETE, nothing started', async () => {
      const d = await driver()
      const id = await build({ driver_id: d })
      await build({
        key: 'east-address-1',
        kind: 'address_update',
        driver_id: d,
        status: 'planned',
        plan: { hub_cidrs: ['198.51.100.9/32'] },
        made: { resources: {}, adopted: [], change_ids: { address: 11, app_3_20: 12 } }
      })
      await changeRow(11)
      await changeRow(12)
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: { changes: [{ id: 11, plan_hash: 'e'.repeat(64) }] }
      })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({
        code: 'ADDRESS_CHANGES_INCOMPLETE',
        details: { missing: [12] }
      })
      expect(m.startChange).not.toHaveBeenCalled()
      expect(m.settle).not.toHaveBeenCalled()
    })

    it('keeps what started when a later change is refused, and audits the started ones', async () => {
      const { ResourceChangeError } = await import(
        '../../../services/hub/providers/engine/contract.js'
      )
      const { logActivity } = await import('../../../services/activity.js')
      const d = await driver()
      const id = await build({ driver_id: d })
      await build({
        key: 'east-address-1',
        kind: 'address_update',
        driver_id: d,
        status: 'planned',
        plan: { hub_cidrs: ['198.51.100.9/32'] },
        made: { resources: {}, adopted: [], change_ids: { address: 11, app_3_20: 12 } }
      })
      await changeRow(11)
      await changeRow(12)
      m.startChange
        .mockResolvedValueOnce({ status: 'running' })
        .mockRejectedValueOnce(new ResourceChangeError('STALE_PLAN', 'Plan again.'))
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: {
          changes: [
            { id: 11, plan_hash: 'e'.repeat(64) },
            { id: 12, plan_hash: 'f'.repeat(64) }
          ]
        }
      })
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({
        code: 'STALE_PLAN',
        details: { started: [{ id: 11, status: 'running' }] }
      })
      expect(logActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'hub-location-address-start',
          comment: JSON.stringify({ change_ids: [11] })
        })
      )
    })

    it('a partly started update finishes on retry: started changes are skipped, the rest start, the row settles', async () => {
      const { ResourceChangeError } = await import(
        '../../../services/hub/providers/engine/contract.js'
      )
      const d = await driver()
      const id = await build({ driver_id: d })
      const row = await build({
        key: 'east-address-1',
        kind: 'address_update',
        driver_id: d,
        status: 'planned',
        plan: { hub_cidrs: ['198.51.100.9/32'] },
        made: { resources: {}, adopted: [], change_ids: { address: 11, app_3_20: 12 } }
      })
      await changeRow(11)
      await changeRow(12)
      const both = {
        changes: [
          { id: 11, plan_hash: 'e'.repeat(64) },
          { id: 12, plan_hash: 'f'.repeat(64) }
        ]
      }
      // 11 starts (the engine moves it on), 12 is refused and stays planned.
      m.startChange
        .mockImplementationOnce(async () => {
          await setStatus(11, 'running')
          return { status: 'running' }
        })
        .mockRejectedValueOnce(new ResourceChangeError('FROZEN', 'A freeze is on.'))
      const first = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: both
      })
      expect(first.statusCode).toBe(409)
      expect(first.json().details.started).toEqual([{ id: 11, status: 'running' }])
      expect(m.settle).not.toHaveBeenCalled()

      // Retrying only the refused one is not "incomplete": 11 already left `planned`.
      m.startChange.mockReset()
      m.startChange.mockResolvedValueOnce({ status: 'running' })
      const rest = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: { changes: [{ id: 12, plan_hash: 'f'.repeat(64) }] }
      })
      expect(rest.statusCode).toBe(202)
      expect(m.startChange).toHaveBeenCalledTimes(1)
      expect(m.startChange.mock.calls[0][0]).toBe(12)
      expect(m.settle).toHaveBeenCalledWith(row)

      // Retrying the whole list instead also works: 11 is skipped, never started twice.
      await setStatus(12, 'planned')
      m.startChange.mockReset()
      m.startChange.mockResolvedValueOnce({ status: 'running' })
      const again = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/start`,
        headers: asAdmin,
        payload: both
      })
      expect(again.statusCode).toBe(202)
      expect(again.json().data).toMatchObject({
        started: [{ id: 12, status: 'running' }],
        already: [{ id: 11, status: 'running' }]
      })
      expect(m.startChange).toHaveBeenCalledTimes(1)
      expect(m.startChange.mock.calls[0][0]).toBe(12)
    })

    it('a second plan while one is open answers 409 ADDRESS_UPDATE_OPEN', async () => {
      const { LocationPlanError } = await import('../../../services/hub/location/plan.js')
      const d = await driver()
      const id = await build({ driver_id: d })
      m.planAddress.mockRejectedValueOnce(
        new LocationPlanError('ADDRESS_UPDATE_OPEN', 'An address update is still open.')
      )
      const res = await app.inject({
        method: 'POST',
        url: `/api/hub/locations/${id}/hub-address/plan`,
        headers: asAdmin,
        payload: { cidrs: ['198.51.100.9/32'] }
      })
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('ADDRESS_UPDATE_OPEN')
    })
  })

  it('catalog lists every route (hub-api-catalog guard passes)', () => {
    const routes = routesInFile()
    expect(routes).toHaveLength(14)
    for (const [method, path] of routes) {
      const r = `${method} ${path}`
      const hit = HUB_ROUTES.find((e) => e.method === method && e.path === path)
      expect(hit, r).toBeTruthy()
      expect(hit?.auth, r).toBe('admin')
    }
  })
})
