import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Spot locations never carry production (loccost), through the real Hub routes on an in-memory
// SQLite: environment create / update / delete, the production flag (a sibling write that flips
// one too), a placement's driver change; the right-size dismiss route only takes this location's
// own targets.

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
  return { db }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = async (req: {
    headers: Record<string, string | undefined>
    user?: unknown
    isAdmin?: boolean
  }) => {
    req.user = { id: req.headers['x-user'], status: 'active' }
    req.isAdmin = true
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(sign), authenticate: vi.fn(sign) }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
vi.mock('../../../services/hub/create/location-rules.js', async (orig) => ({
  ...((await orig()) as object),
  locationRulesFor: vi.fn(async () => null)
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/544_hub_databases.js'),
  await import('../../../db/migrations/545_hub_creations.js'),
  await import('../../../db/migrations/546_hub_stack_settings.js'),
  await import('../../../db/migrations/550_hub_oidc.js'),
  await import('../../../db/migrations/551_hub_signins.js'),
  await import('../../../db/migrations/570_hub_people_owner_policy.js'),
  await import('../../../db/migrations/587_hub_location_builds.js'),
  await import('../../../db/migrations/588_hub_extra_hostnames.js'),
  await import('../../../db/migrations/596_hub_location_cost.js')
]
const { hubRoutes } = await import('../../../routes/hub.js')

const ADMIN = 'AAAAAAAA-0000-4000-8000-000000000001'
const H = { 'x-user': ADMIN }
let app: FastifyInstance
let spotDriver = 0
let otherDriver = 0
let buildId = 0

beforeAll(async () => {
  process.env.HUB = 'on'
  process.env.ENCRYPTION_KEY = 'a'.repeat(64)
  for (const m of migrations) await m.up(db)
  app = Fastify()
  app.decorate('redis', { get: vi.fn(), set: vi.fn(), del: vi.fn(async () => 1) } as never)
  await app.register(hubRoutes, { prefix: '/hub' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await db.destroy()
})

beforeEach(async () => {
  for (const t of [
    'nivaro_hub_environments',
    'nivaro_hub_apps',
    'nivaro_hub_placements',
    'nivaro_hub_drivers',
    'nivaro_hub_location_builds',
    'nivaro_hub_rightsize_dismissals'
  ])
    await db(t).del()
  ;[spotDriver] = (await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'spot box',
    config: JSON.stringify({ agent_url: 'https://198.51.100.7:7480' })
  })) as number[]
  ;[otherDriver] = (await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'on demand',
    config: JSON.stringify({ agent_url: 'https://198.51.100.8:7480' })
  })) as number[]
  ;[buildId] = (await db('nivaro_hub_location_builds').insert({
    key: 'east',
    connection_id: 4,
    kind: 'build',
    driver_id: spotDriver,
    status: 'ready',
    plan: JSON.stringify({ input: { name: 'East box', market: 'spot' } }),
    plan_hash: 'h'.repeat(64),
    made: JSON.stringify({ resources: { instance: 41 }, adopted: [], change_ids: {} }),
    steps: '[]',
    created_at: new Date(),
    updated_at: new Date()
  })) as number[]
})

const req = (method: InjectOptions['method'], url: string, payload?: unknown) =>
  app.inject({ method, url, headers: H, ...(payload !== undefined ? { payload } : {}) } as never)

async function setup() {
  const [appId] = (await db('nivaro_hub_apps').insert({ key: 'acme', name: 'Acme' })) as number[]
  const [spotPlacement] = (await db('nivaro_hub_placements').insert({
    kind: 'dedicated',
    driver_id: spotDriver,
    target: JSON.stringify({ stack: 'acme-dev' })
  })) as number[]
  const [otherPlacement] = (await db('nivaro_hub_placements').insert({
    kind: 'dedicated',
    driver_id: otherDriver,
    target: JSON.stringify({ stack: 'acme-prod' })
  })) as number[]
  return { appId, spotPlacement, otherPlacement }
}

describe('spot production refusals through the routes', () => {
  it('create / update / production flag / delete judge the whole app', async () => {
    const { appId, spotPlacement, otherPlacement } = await setup()
    // dev alone, on the spot placement: it would be the last environment = production.
    let r = await req('POST', `/hub/apps/${appId}/environments`, {
      key: 'dev',
      base_url: 'https://dev.acme.example.com',
      placement_id: spotPlacement
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('SPOT_PRODUCTION')

    // qa, dev, main in that order; dev in the middle on spot counts as production by nothing.
    const add = async (key: string, position: number, placement_id?: number) => {
      const res = await req('POST', `/hub/apps/${appId}/environments`, {
        key,
        position,
        base_url: `https://${key}.acme.example.com`,
        ...(placement_id ? { placement_id } : {})
      })
      expect(res.statusCode).toBe(200)
      return res.json().data.id as number
    }
    const qa = await add('qa', 0)
    const dev = await add('dev', 1)
    const main = await add('main', 2, otherPlacement)
    r = await req('PATCH', `/hub/environments/${dev}`, { placement_id: spotPlacement })
    expect(r.statusCode).toBe(200)

    // The flag on dev itself: refused.
    r = await req('PUT', `/hub/environments/${dev}/production`, { production: true })
    expect(r.json().code).toBe('SPOT_PRODUCTION')
    // A SIBLING's flag: qa production makes every later one production (dev too): refused.
    r = await req('PUT', `/hub/environments/${qa}/production`, { production: true })
    expect(r.json().code).toBe('SPOT_PRODUCTION')
    // A reorder that makes dev the last one: refused.
    r = await req('PATCH', `/hub/environments/${dev}`, { position: 5 })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('SPOT_PRODUCTION')
    // Deleting main makes dev the last: refused, nothing deleted.
    r = await req('DELETE', `/hub/environments/${main}`)
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('SPOT_PRODUCTION')
    expect(await db('nivaro_hub_environments').where({ id: main }).first('id')).toBeTruthy()

    // dev marked "not production": then main may go.
    r = await req('PUT', `/hub/environments/${dev}/production`, { production: false })
    expect(r.statusCode).toBe(200)
    r = await req('DELETE', `/hub/environments/${main}`)
    // Past the spot judgement (the delete then meets its own stack checks: no agent here).
    expect(r.statusCode === 204 ? null : r.json().code).not.toBe('SPOT_PRODUCTION')
  })

  it('a placement moved onto a spot driver with production on it is refused', async () => {
    const { appId, otherPlacement } = await setup()
    const r0 = await req('POST', `/hub/apps/${appId}/environments`, {
      key: 'prod',
      base_url: 'https://acme.example.com',
      placement_id: otherPlacement
    })
    expect(r0.statusCode).toBe(200)
    const r = await req('PATCH', `/hub/placements/${otherPlacement}`, { driver_id: spotDriver })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('SPOT_PRODUCTION')
  })
})

describe('right-size dismiss takes only this location’s own targets', () => {
  it('another resource id is not found', async () => {
    const bad = await req('POST', `/hub/locations/${buildId}/rightsizing/dismiss`, {
      target_kind: 'machine',
      target_id: 999,
      suggestion: 'smaller:t3.small'
    })
    expect(bad.statusCode).toBe(404)
    const ok = await req('POST', `/hub/locations/${buildId}/rightsizing/dismiss`, {
      target_kind: 'machine',
      target_id: 41,
      suggestion: 'smaller:t3.small',
      days: 30
    })
    expect(ok.statusCode).toBe(200)
    expect(await db('nivaro_hub_rightsize_dismissals').count({ n: '*' }).first()).toMatchObject({
      n: 1
    })
  })
})
