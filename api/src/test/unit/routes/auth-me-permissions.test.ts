import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// GET /auth/me carries `permissions` (special permissions, migration 600): the keys the signed-in
// person holds, sorted. Admins hold every key that is not retired; under View-as the answer is
// the person's, never the admin's behind it. Real evaluator over an in-memory SQLite catalog.

const ADMIN_ROLE = 'aaaaaaaa-0000-4000-8000-00000000000a'
const STAFF_ROLE = 'bbbbbbbb-0000-4000-8000-00000000000b'
const PERSON = 'cccccccc-0000-4000-8000-00000000000c'
const ADMIN = 'dddddddd-0000-4000-8000-00000000000d'

const h = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  admin: false,
  masqueradeAdminId: null as string | null,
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
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/permissions.js', async (orig) => {
  const real = await orig<typeof import('../../../services/permissions.js')>()
  return {
    ...real,
    isAdminRole: async (user: { role?: string | null }) =>
      String(user?.role ?? '').toLowerCase() === ADMIN_ROLE
  }
})
vi.mock('../../../services/access-pending.js', () => ({
  accessPendingFor: vi.fn(async () => null)
}))
vi.mock('../../../services/team.js', () => ({ hasReports: vi.fn(async () => false) }))
vi.mock('../../../middleware/authenticate.js', async (orig) => ({
  ...(await orig<object>()),
  authenticate: vi.fn(async (req: Record<string, unknown>) => {
    req.user = { ...h.user }
    req.isAdmin = h.admin
    req.userRole = { name: 'Whatever', app_access: true }
    if (h.masqueradeAdminId) req.masqueradeAdminId = h.masqueradeAdminId
  })
}))

const { up } = await import('../../../db/migrations/600_special_permissions.js')
const { authRoutes } = await import('../../../routes/auth.js')
const { dropPermissionCache } = await import('../../../services/special-permissions.js')

const db = () => h.knex as Knex

let app: FastifyInstance
beforeAll(async () => {
  await up(db())
  await db().schema.createTable('nivaro_users', (t) => {
    t.uuid('id')
    t.uuid('role')
  })
  await db()('nivaro_users').insert([
    { id: PERSON, role: STAFF_ROLE },
    { id: ADMIN, role: ADMIN_ROLE }
  ])
  await db()('nivaro_permissions').insert([
    { key: 'reports.export', label: 'Export reports', source: 'core' },
    { key: 'ai.bulk', label: 'Bulk AI', source: 'core' },
    { key: 'custom.night_shift', label: 'Night shift', source: 'custom' },
    { key: 'old.gone', label: 'Gone', source: 'core', retired_at: new Date() }
  ])
  await db()('nivaro_permission_grants').insert([
    { permission_key: 'reports.export', subject_kind: 'role', subject_id: STAFF_ROLE },
    { permission_key: 'ai.bulk', subject_kind: 'user', subject_id: PERSON },
    { permission_key: 'old.gone', subject_kind: 'user', subject_id: PERSON }
  ])
  app = Fastify()
  app.decorate('redis', {} as never)
  await app.register(authRoutes, { prefix: '/auth' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await db().destroy()
})
beforeEach(() => {
  h.admin = false
  h.masqueradeAdminId = null
  dropPermissionCache()
})

const me = async () => (await app.inject({ url: '/auth/me' })).json().data

describe('/auth/me permissions', () => {
  it('lists what the person holds, sorted, never a retired key', async () => {
    h.user = { id: PERSON, role: STAFF_ROLE }
    expect((await me()).permissions).toEqual(['ai.bulk', 'reports.export'])
  })

  it('an admin gets every key that is not retired', async () => {
    h.user = { id: ADMIN, role: ADMIN_ROLE }
    h.admin = true
    expect((await me()).permissions).toEqual(['ai.bulk', 'custom.night_shift', 'reports.export'])
  })

  it('View-as answers the person’s set, not the admin’s behind it', async () => {
    h.user = { id: PERSON, role: STAFF_ROLE }
    h.masqueradeAdminId = ADMIN
    const data = await me()
    expect(data.masquerade).toBe(true)
    expect(data.permissions).toEqual(['ai.bulk', 'reports.export'])
  })

  it('a person grant deny takes away what the role gives', async () => {
    await db()('nivaro_permission_grants').insert({
      permission_key: 'reports.export',
      subject_kind: 'user',
      subject_id: PERSON,
      effect: 'deny'
    })
    h.user = { id: PERSON, role: STAFF_ROLE }
    expect((await me()).permissions).toEqual(['ai.bulk'])
  })
})

describe('/auth/me permissions when the read fails', () => {
  it('logs the failure and leaves the field out (unknown, never [])', async () => {
    const warn = vi.fn()
    const logger = {
      level: 'info',
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      silent: vi.fn(),
      warn,
      child() {
        return logger
      }
    }
    const logged = Fastify({ loggerInstance: logger as never })
    logged.decorate('redis', {} as never)
    await logged.register(authRoutes, { prefix: '/auth' })
    await logged.ready()
    try {
      // A role the evaluator cannot read: permissionsOf throws before any cache.
      h.user = {
        id: PERSON,
        role: {
          toString() {
            throw new Error('boom')
          }
        }
      }
      const res = await logged.inject({ url: '/auth/me' })
      expect(res.statusCode).toBe(200)
      // 0.3.230 had no field: apps keep their old behaviour when it is missing.
      expect('permissions' in res.json().data).toBe(false)
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        '[special-permissions] /auth/me permissions failed'
      )
    } finally {
      await logged.close()
    }
  })

  it('a grants read that fails (no fresh last answer) leaves the field out too', async () => {
    h.user = { id: PERSON, role: STAFF_ROLE }
    await db().schema.dropTable('nivaro_permission_grants')
    expect('permissions' in (await me())).toBe(false)
  })
})
