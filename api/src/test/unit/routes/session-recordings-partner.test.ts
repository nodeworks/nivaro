import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A partner portal person's whole session in the existing replay player: administrators list it,
 * open it and play its events (every chunk, across page changes); a holder of "Watch session
 * replays" who is not an administrator never sees it (they still see staff sessions).
 */

const state = vi.hoisted(() => ({ db: null as unknown, admin: true }))
vi.mock('../../../db/index.js', () => {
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
vi.mock('../../../services/session-replay-storage.js', () => ({
  ensureRecordingHot: vi.fn(async () => ({ state: 'hot' })),
  deleteColdObject: vi.fn(async () => {}),
  purgeColdObjects: vi.fn(async () => 0),
  replayTierSizes: vi.fn(async () => ({}))
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../middleware/authenticate.js', () => {
  const gate = async (req: { isAdmin?: boolean; user?: unknown }) => {
    req.user = { id: 'VIEWER' }
    req.isAdmin = state.admin
  }
  return {
    authenticate: gate,
    requireAuth: gate,
    requireAdmin: async (
      req: { isAdmin?: boolean; user?: unknown },
      reply: { code(n: number): { send(b: unknown): unknown } }
    ) => {
      if (!state.admin) return reply.code(403).send({ error: 'Forbidden' })
      return gate(req)
    },
    requireAdminOrPermission: () => gate
  }
})

const knex = (await import('knex')).default
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up: up607 } = await import('../../../db/migrations/607_partner_telemetry.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const ingest = await import('../../../services/telemetry-ingest.js')
const { sessionRecordingRoutes } = await import('../../../routes/session-recordings.js')

sqliteCompat()

const ORG = 'a0000000-0000-4000-8000-00000000000a'
const VENDOR = '22222222-2222-4222-8222-222222222222'
const STAFF = '11111111-1111-4111-8111-111111111111'

let d: Knex
let app: FastifyInstance
let partnerId = ''
let staffId = ''
beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('nivaro_session_recordings', (t) => {
    t.string('id', 36).primary()
    t.string('user', 36)
    t.string('app', 100)
    t.string('origin', 255)
    t.text('meta')
    t.string('masquerade_admin', 36)
    t.dateTime('started_at')
    t.dateTime('ended_at')
    t.dateTime('last_event_at')
    t.integer('event_count').defaultTo(0)
    t.bigInteger('byte_size').defaultTo(0)
    t.boolean('truncated').defaultTo(false)
    t.integer('active_ms')
    t.integer('chapter_count')
  })
  await d.schema.createTable('nivaro_session_events', (t) => {
    t.increments('id')
    t.string('recording', 36)
    t.integer('seq')
    t.text('events')
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('first_name', 100)
    t.string('last_name', 100)
    t.uuid('role')
  })
  await d.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.boolean('admin_access')
  })
  await up607(d)
  resetColumnProbes()
  await d('nivaro_users').insert([
    { id: VENDOR, first_name: 'Val', last_name: 'Vendor' },
    { id: STAFF, first_name: 'Sam', last_name: 'Staff' }
  ])
  const allow = { allowFull: async () => true, allowClip: async () => true }
  const p = await ingest.startRecording(
    { origin: 'https://partners.example.com' },
    { stamp: { userId: VENDOR, partnerOrgId: ORG }, ...allow }
  )
  const s = await ingest.startRecording({ app: 'efp-new' }, { stamp: { userId: STAFF }, ...allow })
  if (!('id' in p) || !('id' in s)) throw new Error('not started')
  partnerId = p.id
  staffId = s.id
  // One session over three pages: three chunks, each on its own route.
  for (const [seq, route] of [
    [0, '/bids'],
    [1, '/bids/:id'],
    [2, '/team']
  ] as const)
    await ingest.appendRecordingEvents(
      partnerId,
      { seq, route, events: [{ type: seq === 0 ? 2 : 3, timestamp: 1000 + seq, data: { route } }] },
      { stamp: { userId: VENDOR, partnerOrgId: ORG } }
    )
  app = Fastify()
  await app.register(sessionRecordingRoutes, { prefix: '/session-recordings' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await d.destroy()
})
beforeEach(() => {
  state.admin = true
})

const get = (url: string) => app.inject({ method: 'GET', url: `/session-recordings${url}` })

describe("a partner person's session in the replay player", () => {
  it('admin can list it, open it and play every chunk of the whole session', async () => {
    const list = await get('/')
    expect(list.statusCode).toBe(200)
    const ids = (list.json().data as Array<{ id: string; app: string; user_name: string }>).map(
      (r) => [r.id, r.app, r.user_name]
    )
    expect(ids).toContainEqual([partnerId, 'partner-portal', 'Val Vendor'])
    const one = await get(`/${partnerId}`)
    expect(one.statusCode).toBe(200)
    expect(one.json().data.user_name).toBe('Val Vendor')
    const events = await get(`/${partnerId}/events`)
    expect(events.statusCode).toBe(200)
    const body = events.body
    for (const route of ['/bids', '/bids/:id', '/team']) expect(body).toContain(route)
  })

  it('a non-admin holder of the replay-watch permission cannot list, open or play it', async () => {
    state.admin = false
    const list = await get('/')
    const ids = (list.json().data as Array<{ id: string }>).map((r) => r.id)
    expect(ids).toContain(staffId)
    expect(ids).not.toContain(partnerId)
    expect((await get(`/${partnerId}`)).statusCode).toBe(404)
    expect((await get(`/${partnerId}/events`)).statusCode).toBe(404)
    expect((await get(`/${staffId}`)).statusCode).toBe(200)
  })
})
