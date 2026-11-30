import { join } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Hub browser journey routes (routes/hub-verify-journeys.ts) on SQLite behind the real credential
// gate: owners read their own app only (404 otherwise — pictures too), every write is
// admin-only and logged, typing on production is refused without "writes allowed", and an API key
// needs hub:write to change a journey.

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
  const sign = async (req: FastifyRequest) => {
    const h = req.headers as Record<string, string | undefined>
    const id = h['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' } as never
    req.isAdmin = h['x-admin'] === '1'
    req.authMethod = (h['x-auth'] ?? 'session') as never
    if (h['x-scopes']) req.apiKeyScopes = JSON.parse(h['x-scopes'])
  }
  const admin = async (req: FastifyRequest) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
const logActivity = vi.fn(async () => 1)
vi.mock('../../../services/activity.js', () => ({ logActivity }))
const stored = new Map<string, Buffer>()
vi.mock('../../../services/storage/index.js', () => ({
  getStorage: () => ({
    get: async (k: string) => {
      const b = stored.get(k)
      if (!b) throw new Error('missing')
      return b
    },
    put: async (k: string, b: Buffer) => {
      stored.set(k, b)
    },
    delete: async (k: string) => {
      stored.delete(k)
    }
  })
}))
// Run now must not start a real browser here.
vi.mock('../../../services/hub/verify/journeys.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/verify/journeys.js')>()),
  executeJourneyRun: vi.fn(async () => false)
}))

process.env.HUB = 'on'
const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { hubVerifyJourneyRoutes } = await import('../../../routes/hub-verify-journeys.js')
const { installHubCredentialGate } = await import('../../../services/hub/api/gate.js')

const ADMIN = 'AAAAAAAA-0000-4000-8000-000000000001'
const OWNER = 'BBBBBBBB-0000-4000-8000-000000000002'
const asAdmin = { 'x-user': ADMIN, 'x-admin': '1' }
const asOwner = { 'x-user': OWNER }
let app: FastifyInstance
let mine: number
let mineProd: number
let theirs: number

beforeAll(async () => {
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of [
    '542_hub_tables',
    '543_hub_promotions',
    '552_hub_shared_deployments',
    '553_hub_moves',
    '565_hub_release_ops',
    '570_hub_people_owner_policy',
    '574_hub_verify',
    '593_hub_journeys'
  ])
    await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  const [a] = await db('nivaro_hub_apps').insert({ key: 'mine', name: 'Mine' })
  const [b] = await db('nivaro_hub_apps').insert({ key: 'theirs', name: 'Theirs' })
  await db('nivaro_hub_app_owners').insert({ app_id: Number(a), user_id: OWNER })
  const [e1] = await db('nivaro_hub_environments').insert({
    app_id: Number(a),
    key: 'staging',
    position: 0,
    base_url: 'https://mine.example.com'
  })
  const [e3] = await db('nivaro_hub_environments').insert({
    app_id: Number(a),
    key: 'production',
    position: 1,
    base_url: 'https://prod.mine.example.com'
  })
  const [e2] = await db('nivaro_hub_environments').insert({
    app_id: Number(b),
    key: 'production',
    base_url: 'https://theirs.example.com'
  })
  mine = Number(e1)
  mineProd = Number(e3)
  theirs = Number(e2)
  app = Fastify()
  installHubCredentialGate(app)
  await app.register(hubVerifyJourneyRoutes, { prefix: '/api/hub' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

const journey = (over: Record<string, unknown> = {}) => ({
  name: 'Open projects',
  steps: [
    { kind: 'goto', path: '/' },
    { kind: 'sign_in' },
    { kind: 'wait_text', text: 'Projects' }
  ],
  ...over
})
const typing = {
  steps: [
    { kind: 'goto', path: '/' },
    { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'pump' }
  ]
}

describe('hub journey routes', () => {
  let jid: number
  it('only administrators add a journey; it is validated and logged', async () => {
    const owner = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mine}/journeys`,
      headers: asOwner,
      payload: journey()
    })
    expect(owner.statusCode).toBe(403)
    const bad = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mine}/journeys`,
      headers: asAdmin,
      payload: journey({ steps: [{ kind: 'evaluate' }] })
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().code).toBe('BAD_JOURNEY')
    const ok = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mine}/journeys`,
      headers: asAdmin,
      payload: journey()
    })
    expect(ok.statusCode).toBe(201)
    jid = ok.json().data.id
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'hub-journey-create' })
    )
  })

  it('refuses typing on production without writes allowed, and logs the mark when given', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mineProd}/journeys`,
      headers: asAdmin,
      payload: journey(typing)
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().code).toBe('JOURNEY_WRITES_ON_PRODUCTION')
    const created = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mineProd}/journeys`,
      headers: asAdmin,
      payload: journey()
    })
    const id = created.json().data.id
    const allowed = await app.inject({
      method: 'PUT',
      url: `/api/hub/journeys/${id}`,
      headers: asAdmin,
      payload: journey({
        ...typing,
        writes_allowed: true,
        writes_reason: 'Search box, read-only account'
      })
    })
    expect(allowed.statusCode).toBe(200)
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'hub-journey-writes-allowed' })
    )
  })

  it('owners read their own journeys, runs and pictures; anything else is 404', async () => {
    const own = await app.inject({
      method: 'GET',
      url: `/api/hub/environments/${mine}/journeys`,
      headers: asOwner
    })
    expect(own.statusCode).toBe(200)
    expect(own.json().data.journeys).toHaveLength(1)
    expect(own.json().data.production).toBe(false)
    const other = await app.inject({
      method: 'GET',
      url: `/api/hub/environments/${theirs}/journeys`,
      headers: asOwner
    })
    expect(other.statusCode).toBe(404)

    const [rid] = await db('nivaro_hub_journey_runs').insert({
      journey_id: jid,
      app_id: (await db('nivaro_hub_journeys').where({ id: jid }).first('app_id')).app_id,
      environment_id: mine,
      source_key: 'manual:x',
      trigger_kind: 'manual',
      status: 'failed',
      shots: JSON.stringify(['hub-journeys/9-abc/0.jpg', '../../etc/passwd']),
      due_at: new Date()
    })
    stored.set('hub-journeys/9-abc/0.jpg', Buffer.from('JPEG'))
    const pic = await app.inject({
      method: 'GET',
      url: `/api/hub/journey-runs/${rid}/screenshots/0`,
      headers: asOwner
    })
    expect(pic.statusCode).toBe(200)
    expect(pic.headers['content-type']).toBe('image/jpeg')
    expect(pic.headers['x-content-type-options']).toBe('nosniff')
    expect(pic.headers['cache-control']).toBe('private, no-store')
    expect(pic.body).toBe('JPEG')
    // A stored name outside the journeys folder is never read.
    const odd = await app.inject({
      method: 'GET',
      url: `/api/hub/journey-runs/${rid}/screenshots/1`,
      headers: asOwner
    })
    expect(odd.statusCode).toBe(404)
    const stranger = await app.inject({
      method: 'GET',
      url: `/api/hub/journey-runs/${rid}/screenshots/0`,
      headers: { 'x-user': 'CCCCCCCC-0000-4000-8000-000000000003' }
    })
    expect(stranger.statusCode).toBe(404)
  })

  it('runs by hand (202) and removes a journey, admin only', async () => {
    const owner = await app.inject({
      method: 'POST',
      url: `/api/hub/journeys/${jid}/run`,
      headers: asOwner
    })
    expect(owner.statusCode).toBe(403)
    const run = await app.inject({
      method: 'POST',
      url: `/api/hub/journeys/${jid}/run`,
      headers: asAdmin
    })
    expect(run.statusCode).toBe(202)
    expect(run.json().data.run_id).toBeGreaterThan(0)
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/hub/journeys/${jid}`,
      headers: asAdmin
    })
    expect(del.statusCode).toBe(200)
    expect(stored.has('hub-journeys/9-abc/0.jpg')).toBe(false)
  })

  it('an API key needs hub:write to change a journey', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/hub/environments/${mine}/journeys`,
      headers: {
        ...asAdmin,
        'x-auth': 'api_key',
        'x-scopes': JSON.stringify([{ collection: '$hub', actions: ['read'] }])
      },
      payload: journey()
    })
    expect(r.statusCode).toBe(403)
  })
})
