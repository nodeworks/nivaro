import Fastify from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// GET /trash for a holder of core.records.purge / core.records.restore: other people's entries
// show only where the holder's reading is not narrowed, a search over them matches the record id
// only (never the values of the deleted record), and their labels come from readable fields.

const s = vi.hoisted(() => ({
  holds: new Set<string>(),
  readable: ['id', 'title'] as string[],
  knex: null as unknown
}))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const k = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  s.knex = k
  return { db: k }
})
vi.mock('../../../middleware/authenticate.js', () => ({
  requireAuth: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'p', role: 'r1' }
    req.isAdmin = false
  })
}))
vi.mock('../../../services/user-scopes.js', () => ({
  seesAllRecords: vi.fn(async (isAdmin: unknown) => !!isAdmin)
}))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && s.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/permissions.js', () => ({
  can: vi.fn(async () => true),
  getAllowedFields: vi.fn(async () => s.readable)
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: vi.fn(async (_u: unknown, c: string) => ({
    permitted: true,
    rowFilter: c === 'payroll' ? { team: { _eq: 'x' } } : null,
    scopes: [],
    strict: null
  }))
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/trash.js', () => ({ restoreTrashRow: vi.fn() }))

const { trashRoutes } = await import('../../../routes/trash.js')
const db = () => s.knex as Knex

beforeAll(async () => {
  await db().schema.createTable('nivaro_trash', (t) => {
    t.increments('id')
    t.string('collection')
    t.string('item_id')
    t.text('data')
    t.string('deleted_by')
    t.datetime('deleted_at')
  })
  await db().schema.createTable('nivaro_users', (t) => {
    t.string('id')
    t.string('first_name')
    t.string('last_name')
  })
  const at = new Date('2026-11-30T10:00:00Z')
  await db()('nivaro_trash').insert([
    {
      collection: 'orders',
      item_id: '42',
      data: JSON.stringify({
        id: 42,
        name: 'Secret name',
        salary: 'SECRET-990',
        title: 'Order 42'
      }),
      deleted_by: 'someone-else',
      deleted_at: at
    },
    {
      collection: 'orders',
      item_id: '43',
      data: JSON.stringify({ id: 43, name: 'Hidden', salary: 'x' }),
      deleted_by: 'someone-else',
      deleted_at: at
    },
    {
      collection: 'payroll',
      item_id: '7',
      data: JSON.stringify({ id: 7, title: 'Pay 7' }),
      deleted_by: 'someone-else',
      deleted_at: at
    },
    {
      collection: 'orders',
      item_id: '50',
      data: JSON.stringify({ id: 50, title: 'Mine SECRET-990' }),
      deleted_by: 'p',
      deleted_at: at
    }
  ])
})
afterAll(async () => {
  await db().destroy()
})
beforeEach(() => {
  s.holds.clear()
  s.readable = ['id', 'title']
})

const list = async (q = '') => {
  const app = Fastify({ logger: false })
  app.register(trashRoutes, { prefix: '/trash' })
  const res = await app.inject({ method: 'GET', url: `/trash${q}` })
  return res.json() as { data: Array<{ item_id: string; label: string }> }
}
const ids = (r: { data: Array<{ item_id: string }> }) => r.data.map((d) => d.item_id).sort()

describe('the trash list', () => {
  it('shows a non-holder their own deletions only, as before', async () => {
    expect(ids(await list())).toEqual(['50'])
  })

  it("shows a holder others' entries only where their reading is not narrowed", async () => {
    s.holds.add('p:core.records.restore')
    expect(ids(await list())).toEqual(['42', '43', '50'])
  })

  it("labels others' entries from readable fields only", async () => {
    s.holds.add('p:core.records.purge')
    const rows = (await list()).data
    expect(rows.find((r) => r.item_id === '42')?.label).toBe('Order 42')
    // `name` is not readable: no label from it, the id stands in.
    expect(rows.find((r) => r.item_id === '43')?.label).toBe('#43')
  })

  it("searches others' entries by record id only, never by their values", async () => {
    s.holds.add('p:core.records.purge')
    // The value of an unreadable field finds only the holder's own deletion.
    expect(ids(await list('?search=SECRET-990'))).toEqual(['50'])
    expect(ids(await list('?search=Secret%20name'))).toEqual([])
    expect(ids(await list('?search=42'))).toEqual(['42'])
  })
})
