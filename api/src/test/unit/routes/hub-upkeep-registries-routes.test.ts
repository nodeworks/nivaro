import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub agent 0.2.8 routes: a location's reboots and upkeep (/api/hub/locations/:id/…) and a Docker
// driver's private registries (/api/hub/drivers/:id/registries, the stack image). Real SQLite; the
// reboot service and the agent are mocked (their own tests cover them).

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
    authMethod?: string
  }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' }
    req.isAdmin = req.headers['x-admin'] === '1'
    req.authMethod = req.headers['x-key'] ? 'api_key' : 'session'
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
  plan: vi.fn(),
  start: vi.fn(),
  health: vi.fn(),
  setImages: vi.fn(async (_d: unknown, images: string[]) => ({ images }))
}))
vi.mock('../../../services/hub/location/reboot.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/location/reboot.js')>()),
  planReboot: m.plan,
  startReboot: m.start
}))
vi.mock('../../../services/hub/docker/agent-client.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/docker/agent-client.js')>()),
  agentHealth: m.health,
  agentSetImages: m.setImages
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/546_hub_stack_settings.js'),
  await import('../../../db/migrations/587_hub_location_builds.js'),
  await import('../../../db/migrations/591_hub_upkeep_registries.js')
]
const { hubLocationRoutes } = await import('../../../routes/hub-locations.js')
const { hubRegistryRoutes } = await import('../../../routes/hub-registries.js')
const { RebootError } = await import('../../../services/hub/location/reboot.js')
const { insertLocationBuild } = await import('../../../services/hub/location/store.js')

process.env.ENCRYPTION_KEY = 'c'.repeat(64)
const asAdmin = { 'x-user': 'AAAAAAAA-0000-4000-8000-000000000001', 'x-admin': '1' }
const asOwner = { 'x-user': 'BBBBBBBB-0000-4000-8000-000000000002' }
const HASH = 'a'.repeat(64)

let app: FastifyInstance
let buildId = 0
let driverId = 0
let envId = 0

beforeAll(async () => {
  for (const mig of migrations) await mig.up(db)
  app = Fastify()
  await app.register(
    async (f) => {
      hubLocationRoutes(f)
      hubRegistryRoutes(f)
    },
    { prefix: '/api/hub' }
  )
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await db.destroy()
})

beforeEach(async () => {
  m.plan.mockReset()
  m.start.mockReset()
  m.health.mockReset()
  m.setImages.mockClear()
  for (const t of [
    'nivaro_hub_location_builds',
    'nivaro_hub_location_upkeep',
    'nivaro_hub_registry_credentials',
    'nivaro_hub_drivers',
    'nivaro_hub_placements',
    'nivaro_hub_environments',
    'nivaro_hub_stack_settings'
  ])
    await db(t).del()
  ;[driverId] = (await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'east',
    config: JSON.stringify({ agent_url: 'https://10.0.0.5:7480' })
  })) as number[]
  buildId = await insertLocationBuild({
    key: 'loc-a',
    connection_id: 4,
    kind: 'build',
    driver_id: driverId,
    status: 'ready',
    plan: { input: { name: 'East' } },
    plan_hash: 'h'.repeat(64),
    made: { resources: {}, adopted: [], change_ids: {} },
    steps: [],
    created_by: null
  })
  const [placement] = (await db('nivaro_hub_placements').insert({
    kind: 'docker',
    driver_id: driverId,
    target: JSON.stringify({ stack: 'acme-prod' })
  })) as number[]
  ;[envId] = (await db('nivaro_hub_environments').insert({
    app_id: 1,
    key: 'prod',
    base_url: 'https://acme.example.com',
    placement_id: placement
  })) as number[]
})

describe('location reboots and upkeep', () => {
  it('admin only', async () => {
    for (const [method, url] of [
      ['POST', `/api/hub/locations/${buildId}/reboot/plan`],
      ['POST', `/api/hub/locations/${buildId}/reboot`],
      ['PUT', `/api/hub/locations/${buildId}/upkeep`],
      ['POST', `/api/hub/locations/${buildId}/host/check`]
    ] as const) {
      const r = await app.inject({ method, url, headers: asOwner, payload: {} })
      expect(r.statusCode, url).toBe(403)
    }
    expect(m.plan).not.toHaveBeenCalled()
  })

  it('plans; starts with the plan hash; a refusal answers its own code', async () => {
    m.plan.mockResolvedValue({ plan_hash: HASH, blockers: [] })
    const p = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot/plan`,
      headers: asAdmin
    })
    expect(p.json()).toEqual({ data: { plan_hash: HASH, blockers: [] } })
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/hub/locations/${buildId}/reboot`,
          headers: asAdmin,
          payload: {}
        })
      ).json()
    ).toMatchObject({ code: 'BAD_INPUT' })
    m.start.mockResolvedValue({ id: 99, done: Promise.resolve() })
    const s = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot`,
      headers: asAdmin,
      payload: { plan_hash: HASH }
    })
    expect(s.statusCode).toBe(202)
    expect(s.json()).toEqual({ data: { id: 99 } })
    expect(m.start).toHaveBeenCalledWith(buildId, HASH, asAdmin['x-user'], { reason: null })
    m.start.mockRejectedValue(new RebootError('INCIDENT_OPEN', 409, 'An incident is open on acme'))
    const refused = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot`,
      headers: asAdmin,
      payload: { plan_hash: HASH }
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'INCIDENT_OPEN' })
  })

  it('a reason to start outside the window: 10–500 characters, an administrator’s own session only', async () => {
    m.start.mockResolvedValue({ id: 5, done: Promise.resolve() })
    const short = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot`,
      headers: asAdmin,
      payload: { plan_hash: HASH, outside_window_reason: 'now' }
    })
    expect(short.json()).toMatchObject({ code: 'REASON_REQUIRED' })
    const key = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot`,
      headers: { ...asAdmin, 'x-key': '1' },
      payload: { plan_hash: HASH, outside_window_reason: 'kernel fix for a live exploit' }
    })
    expect(key.statusCode).toBe(403)
    const ok = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/reboot`,
      headers: asAdmin,
      payload: { plan_hash: HASH, outside_window_reason: 'kernel fix for a live exploit' }
    })
    expect(ok.statusCode).toBe(202)
    expect(m.start).toHaveBeenLastCalledWith(buildId, HASH, asAdmin['x-user'], {
      reason: 'kernel fix for a live exploit'
    })
  })

  it('saves the window and the switch; the list and the detail carry them', async () => {
    const bad = await app.inject({
      method: 'PUT',
      url: `/api/hub/locations/${buildId}/upkeep`,
      headers: asAdmin,
      payload: { auto_reboot: true }
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ code: 'WINDOW_REQUIRED' })
    const window = { ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' }
    const ok = await app.inject({
      method: 'PUT',
      url: `/api/hub/locations/${buildId}/upkeep`,
      headers: asAdmin,
      payload: { auto_reboot: true, window }
    })
    expect(ok.json().data).toMatchObject({ auto_reboot: true, window })
    m.health.mockResolvedValue({
      api: 1,
      agent_version: '0.2.8',
      host: {
        state: 'ok',
        reboot_required: true,
        reboot_required_since: '2026-11-28T03:10:00Z',
        running_kernel: '6.1.150',
        installed_kernel: '6.1.155',
        boot_id: 'aaaaaaaa-0000-4000-8000-000000000001',
        booted_at: null,
        checked_at: '2026-11-30T11:30:00Z',
        reboot_requested_at: null
      }
    })
    const check = await app.inject({
      method: 'POST',
      url: `/api/hub/locations/${buildId}/host/check`,
      headers: asAdmin
    })
    expect(check.json().data).toMatchObject({
      reboot_needed_since: '2026-11-28T03:10:00.000Z',
      host: { installed_kernel: '6.1.155' }
    })
    const list = await app.inject({ method: 'GET', url: '/api/hub/locations', headers: asAdmin })
    // The list reads the managed zones of the connection (another table): only the upkeep matters.
    expect(list.statusCode).toBe(200)
    {
      const row = list.json().data.find((l: { id: number }) => l.id === buildId)
      expect(row.upkeep).toMatchObject({
        auto_reboot: true,
        reboot_needed_since: '2026-11-28T03:10:00.000Z'
      })
    }
    const detail = await app.inject({
      method: 'GET',
      url: `/api/hub/locations/${buildId}`,
      headers: asAdmin
    })
    expect(detail.json().data.upkeep).toMatchObject({ auto_reboot: true, window })
  })
})

describe('private registries', () => {
  const url = () => `/api/hub/drivers/${driverId}/registries`

  it('admin only; the secret is never answered; a box the Hub built is told the list', async () => {
    expect((await app.inject({ method: 'GET', url: url(), headers: asOwner })).statusCode).toBe(403)
    m.health.mockResolvedValue({ api: 1, agent_version: '0.2.8', hub_images: [] })
    const c = await app.inject({
      method: 'POST',
      url: url(),
      headers: asAdmin,
      payload: {
        registry: 'registry.example.com',
        kind: 'basic',
        username: 'gitlab+deploy-token-4',
        secret: 'deploy-secret-value',
        repositories: ['registry.example.com/group/']
      }
    })
    expect(c.statusCode).toBe(201)
    expect(c.body).not.toContain('deploy-secret-value')
    expect(c.json().data).toMatchObject({ secret_set: true, agent_synced: true })
    expect(m.setImages).toHaveBeenCalledWith(expect.anything(), ['registry.example.com/group/'])
    const id = c.json().data.id
    const list = await app.inject({ method: 'GET', url: url(), headers: asAdmin })
    expect(list.body).not.toContain('deploy-secret-value')
    // A hand-run agent: nothing sent.
    m.setImages.mockClear()
    m.health.mockResolvedValue({ api: 1, agent_version: '0.2.8', hub_images: null })
    const p = await app.inject({
      method: 'PATCH',
      url: `${url()}/${id}`,
      headers: asAdmin,
      payload: { repositories: ['registry.example.com/group/', 'registry.example.com/x/app'] }
    })
    expect(p.json().data).toMatchObject({ secret_set: true, agent_synced: null })
    expect(m.setImages).not.toHaveBeenCalled()
    const bad = await app.inject({
      method: 'POST',
      url: url(),
      headers: asAdmin,
      payload: { registry: 'b.io', kind: 'none', repositories: ['c.io/x'] }
    })
    expect(bad.json()).toMatchObject({ code: 'BAD_REPOSITORIES' })
    const del = await app.inject({ method: 'DELETE', url: `${url()}/${id}`, headers: asAdmin })
    expect(del.json().data).toMatchObject({ deleted: true })
  })

  it('removing the driver removes its credentials and upkeep row', async () => {
    await db('nivaro_hub_registry_credentials').insert({
      driver_id: driverId,
      registry: 'a.io',
      kind: 'none',
      repositories: '["a.io/x"]'
    })
    await db('nivaro_hub_location_upkeep').insert({ driver_id: driverId })
    await db('nivaro_hub_environments').del()
    const { deleteDriver } = await import('../../../services/hub/drivers.js')
    expect(await deleteDriver(driverId)).toEqual({ ok: true })
    expect(await db('nivaro_hub_registry_credentials').where({ driver_id: driverId })).toEqual([])
    expect(await db('nivaro_hub_location_upkeep').where({ driver_id: driverId })).toEqual([])
  })

  it('the stack image must be on the driver’s list', async () => {
    const put = (image_repository: unknown) =>
      app.inject({
        method: 'PUT',
        url: `/api/hub/environments/${envId}/stack/image`,
        headers: asAdmin,
        payload: { image_repository }
      })
    expect((await put('registry.example.com/group/app')).json()).toMatchObject({
      code: 'IMAGE_NOT_IN_REGISTRY_LIST'
    })
    await db('nivaro_hub_registry_credentials').insert({
      driver_id: driverId,
      registry: 'registry.example.com',
      kind: 'none',
      repositories: JSON.stringify(['registry.example.com/group/'])
    })
    expect((await put('registry.example.com/group/app')).json()).toMatchObject({
      code: 'STACK_SETTINGS_MISSING'
    })
    await db('nivaro_hub_stack_settings').insert({ environment_id: envId, settings: '{}' })
    expect((await put('registry.example.com/group/app')).json().data).toMatchObject({
      image_repository: 'registry.example.com/group/app'
    })
    expect((await put('registry.example.com/group/')).json()).toMatchObject({
      code: 'BAD_REPOSITORY'
    })
    expect((await put(null)).json().data).toMatchObject({ image_repository: null })
    // The Hub image is the default, stored as none.
    expect((await put('nodeworks/nivaro')).json().data).toMatchObject({ image_repository: null })
  })
})
