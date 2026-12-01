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

afterAll(async () => {
  await db().destroy()
})

// ─── core.replays.watch ──────────────────────────────────────────────────────

describe('core.replays.watch', () => {
  const KEY = 'core.replays.watch'
  let app: FastifyInstance
  const REC = '11111111-0000-4000-8000-000000000001'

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
    await db()('nivaro_users').insert([
      { id: ADMIN, first_name: 'Ada', last_name: 'Admin', email: 'admin@example.test' },
      { id: OTHER, first_name: 'Oli', last_name: 'Other', email: 'other@example.test' }
    ])
    await db()('nivaro_session_recordings').insert({
      id: REC,
      user: OTHER,
      app: 'admin',
      origin: 'http://x.test',
      masquerade_admin: ADMIN,
      started_at: new Date(),
      event_count: 1,
      byte_size: 10
    })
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

  it('a holder reads the recordings, without the administrator behind a View-as', async () => {
    h.holds.add(`${HOLDER}:${KEY}`)
    as('holder')
    expect((await app.inject({ url: '/session-recordings/origins' })).statusCode).toBe(200)
    const one = await app.inject({ url: `/session-recordings/${REC}` })
    expect(one.statusCode).toBe(200)
    expect(one.json().data.id).toBe(REC)
    expect(one.json().data).not.toHaveProperty('masquerade_admin')
    expect(one.json().data).not.toHaveProperty('masquerade_admin_name')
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
