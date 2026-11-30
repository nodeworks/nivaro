import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub disaster recovery routes (routes/hub-dr.ts) on real SQLite rows: the bearer feed (404
// without a token, 401 with a wrong one), role gates, own-session-only promotion, the fence
// endpoint, and the root refusal a standby answers for every other write.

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
    req.authMethod = req.headers['x-session'] === '1' ? 'session' : 'api_key'
  }
  const admin = async (req: Parameters<typeof sign>[0]) => {
    await sign(req)
    if (!req.isAdmin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
const m = vi.hoisted(() => ({ log: vi.fn(async () => null) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: m.log }))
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

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const m599 = await import('../../../db/migrations/599_hub_dr.js')
const { hubDrRoutes } = await import('../../../routes/hub-dr.js')
const { drMachineGate, hubDrRefusal } = await import('../../../services/hub/dr/guard.js')
const roleCache = await import('../../../services/hub/dr/role-cache.js')

const TOKEN = 'k'.repeat(40)
const ADMIN = { 'x-user': '33333333-3333-4333-8333-333333333333', 'x-admin': '1' }
let app: FastifyInstance

beforeAll(async () => {
  await db.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id')
    t.string('key')
    t.text('value')
    t.dateTime('updated_at')
    t.uuid('updated_by').nullable()
  })
  await m599.up(db)
  app = Fastify()
  // The root hook as server.ts runs it (services/maintenance-freeze.ts calls hubDrRefusal first).
  app.addHook('preHandler', async (req, reply) => {
    if (hubDrRefusal(req, reply)) return reply
  })
  await app.register(
    async (f) => {
      hubDrRoutes(f)
      f.post('/apps', async () => ({ ok: true }))
      f.get('/apps', async () => ({ ok: true }))
      // A machine plugin as hub-oidc.ts / hub-app-link.ts / hub-shared-tenants.ts mount it.
      f.register(
        async (m) => {
          m.addHook('onRequest', drMachineGate)
          m.get('/ping', async () => ({ ok: true }))
          m.post('/token', async () => ({ ok: true }))
        },
        { prefix: '/oidc' }
      )
    },
    { prefix: '/api/hub' }
  )
  await app.ready()
})
afterAll(async () => {
  await app.close()
  roleCache.setHubDrRole('primary')
})
beforeEach(async () => {
  process.env.HUB_DR_TOKEN = TOKEN
  delete process.env.HUB_STANDBY
  roleCache.setHubDrRole('primary')
  await db('nivaro_hub_dr_state').del()
  m.log.mockClear()
})

describe('the bearer feed', () => {
  it('is not there without HUB_DR_TOKEN, refuses a wrong token and answers the right one', async () => {
    delete process.env.HUB_DR_TOKEN
    expect((await app.inject({ url: '/api/hub/dr/feed' })).statusCode).toBe(404)
    process.env.HUB_DR_TOKEN = TOKEN
    const wrong = await app.inject({
      url: '/api/hub/dr/feed',
      headers: { authorization: `Bearer ${'x'.repeat(40)}` }
    })
    expect(wrong.statusCode).toBe(401)
    const ok = await app.inject({
      url: '/api/hub/dr/feed',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-nivaro-hub-standby': 'https://hub-standby.example.com'
      }
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ role: 'primary', epoch: 1, latest: null })
    expect(ok.headers['cache-control']).toBe('no-store')
    // The primary now knows its standby (and asks it the peer question every minute).
    const s = await db('nivaro_hub_dr_state').where({ id: 1 }).first()
    expect(s.peer_origin).toBe('https://hub-standby.example.com')
  })

  it('a fence call fences this Hub, and is logged', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/hub/dr/feed/fence',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { epoch: 2, note: 'test' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ fenced: true, epoch: 2, open_runs: [] })
    expect(roleCache.hubDrRoleSync()).toBe('fenced')
    expect(m.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'hub-dr-fenced' }))
    const role = await app.inject({ url: '/api/hub/dr/role', headers: ADMIN })
    expect(role.json().data.role).toBe('fenced')
    const write = await app.inject({ method: 'POST', url: '/api/hub/apps', headers: ADMIN })
    expect(write.statusCode).toBe(503)
    expect(write.json().code).toBe('HUB_FENCED')
  })
})

describe('admin routes', () => {
  it('a backup needs a target and a primary', async () => {
    process.env.HUB_BACKUP_KEY = 'b'.repeat(40)
    const res = await app.inject({ method: 'POST', url: '/api/hub/dr/backup', headers: ADMIN })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('NO_TARGET')
    roleCache.setHubDrRole('standby')
    const sb = await app.inject({ method: 'POST', url: '/api/hub/dr/backup', headers: ADMIN })
    expect(sb.json().code).toBe('NOT_PRIMARY')
  })

  it('people who are not administrators get nothing', async () => {
    const res = await app.inject({
      url: '/api/hub/dr',
      headers: { 'x-user': '44444444-4444-4444-8444-444444444444' }
    })
    expect(res.statusCode).toBe(403)
  })

  it('the overview answers the role, settings and objectives', async () => {
    const res = await app.inject({ url: '/api/hub/dr', headers: ADMIN })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      role: 'primary',
      epoch: 1,
      settings: { enabled: false, target: null },
      objectives: { rpo_target_minutes: null, rto_basis: 'rebuild' }
    })
  })

  it('promotion is for an administrator on their own session, on a standby', async () => {
    roleCache.setHubDrRole('standby')
    const key = await app.inject({
      method: 'POST',
      url: '/api/hub/dr/standby/promote',
      headers: ADMIN,
      payload: {}
    })
    expect(key.statusCode).toBe(403)
    expect(key.json().code).toBe('OWN_SESSION_ONLY')
    roleCache.setHubDrRole('primary')
    const notStandby = await app.inject({
      method: 'POST',
      url: '/api/hub/dr/standby/promote',
      headers: { ...ADMIN, 'x-session': '1' },
      payload: {}
    })
    expect(notStandby.json().code).toBe('NOT_STANDBY')
  })

  it('a standby keeps reads open and refuses other writes at the root', async () => {
    roleCache.setHubDrRole('standby')
    expect((await app.inject({ url: '/api/hub/apps', headers: ADMIN })).statusCode).toBe(200)
    const w = await app.inject({ method: 'POST', url: '/api/hub/apps', headers: ADMIN })
    expect(w.statusCode).toBe(503)
    expect(w.json().code).toBe('HUB_STANDBY')
  })
})

describe('machine endpoints fail closed on a standby', () => {
  it('answers 503 on every spelling that reaches the route, and 200 on a primary', async () => {
    expect((await app.inject({ url: '/api/hub/oidc/ping' })).statusCode).toBe(200)
    roleCache.setHubDrRole('standby')
    for (const url of ['/api/hub/oidc/ping', '/api/hub/oidc/ping?x=%2F', '/api/hub/oidc%2Fping']) {
      const res = await app.inject({ url })
      expect([503, 404], url).toContain(res.statusCode)
      if (res.statusCode === 503) expect(res.json().code).toBe('HUB_STANDBY')
    }
    expect((await app.inject({ url: '/api/hub/oidc/ping' })).statusCode).toBe(503)
    const post = await app.inject({ method: 'POST', url: '/api/hub/oidc/token' })
    expect(post.statusCode).toBe(503)
    roleCache.setHubDrRole('fenced')
    expect((await app.inject({ url: '/api/hub/oidc/ping' })).json().code).toBe('HUB_FENCED')
  })
})

describe('boot: closed until the stored role is read', () => {
  it('a Hub without HUB_STANDBY registers as unknown and opens only after the read', async () => {
    roleCache.setHubDrRole('primary')
    const fresh = Fastify()
    await fresh.register(async (f) => hubDrRoutes(f), { prefix: '/api/hub' })
    expect(roleCache.hubDrRoleSync()).toBe('unknown')
    expect(roleCache.hubDrJobAllowed('hub-data-tick')).toBe(false)
    await fresh.ready()
    expect(roleCache.hubDrRoleSync()).toBe('primary')
    await fresh.close()
  })
})
