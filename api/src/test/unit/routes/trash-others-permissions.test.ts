import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.records.purge / core.records.restore: a holder may purge / restore OTHER people's trash
// entries, but only where nothing narrows what they read (no row filter, no User Scope) and they
// could have read, changed and deleted / created that record. A non-holder keeps their own only.

const s = vi.hoisted(() => ({
  holds: new Set<string>(),
  user: { id: 'p', role: 'r1' } as Record<string, unknown>,
  isAdmin: false,
  restricted: false,
  can: { read: true, update: true, delete: true, create: true } as Record<string, boolean>,
  rowFilter: null as unknown,
  scopes: [] as unknown[],
  trash: [] as Array<Record<string, unknown>>,
  purged: [] as unknown[],
  restored: [] as unknown[]
}))

vi.mock('../../../middleware/authenticate.js', () => ({
  requireAuth: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = s.user
    req.isAdmin = s.isAdmin
  })
}))
vi.mock('../../../services/user-scopes.js', () => ({
  seesAllRecords: vi.fn(async (isAdmin: unknown) => !!isAdmin && !s.restricted)
}))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && s.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/permissions.js', () => ({
  can: vi.fn(async (_u: unknown, action: string) => s.can[action] ?? false),
  getAllowedFields: vi.fn(async () => ['*'])
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: vi.fn(async () => ({
    permitted: s.can.read,
    rowFilter: s.rowFilter,
    scopes: s.scopes,
    strict: null
  }))
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/trash.js', () => ({
  restoreTrashRow: vi.fn(async (_u: unknown, id: unknown) => {
    s.restored.push(id)
    return { item_id: '42' }
  })
}))
vi.mock('../../../db/index.js', () => ({
  db: vi.fn((table: string) => {
    const filters: Array<Record<string, unknown>> = []
    const rows = () =>
      (table === 'nivaro_trash' ? s.trash : []).filter((r) =>
        filters.every((f) => Object.entries(f).every(([k, v]) => r[k] === v))
      )
    const qb = {
      where(f: Record<string, unknown>) {
        filters.push(f)
        return qb
      },
      whereNull() {
        return qb
      },
      async first() {
        return rows()[0]
      },
      async del() {
        s.purged.push(filters[0]?.id)
        return 1
      }
    }
    return qb
  })
}))

import { trashRoutes } from '../../../routes/trash.js'

const app = () => {
  const a = Fastify({ logger: false })
  a.register(trashRoutes, { prefix: '/trash' })
  return a
}
const purge = () => app().inject({ method: 'DELETE', url: '/trash/7' })
const restore = () => app().inject({ method: 'POST', url: '/trash/7/restore' })

beforeEach(() => {
  s.holds.clear()
  s.user = { id: 'p', role: 'r1' }
  s.isAdmin = false
  s.restricted = false
  s.can = { read: true, update: true, delete: true, create: true }
  s.rowFilter = null
  s.scopes = []
  s.trash = [{ id: 7, collection: 'orders', item_id: '42', deleted_by: 'someone-else', data: '{}' }]
  s.purged = []
  s.restored = []
})

describe("someone else's trash entry", () => {
  it('stays closed to a non-holder, as before', async () => {
    expect((await purge()).statusCode).toBe(403)
    expect((await restore()).statusCode).toBe(403)
    expect(s.purged).toEqual([])
    expect(s.restored).toEqual([])
  })

  it('a purge holder purges it, and cannot restore it with that key', async () => {
    s.holds.add('p:core.records.purge')
    expect((await purge()).statusCode).toBe(200)
    expect(s.purged).toEqual([7])
    expect((await restore()).statusCode).toBe(403)
  })

  it('a restore holder restores it, and cannot purge it with that key', async () => {
    s.holds.add('p:core.records.restore')
    expect((await restore()).statusCode).toBe(200)
    expect(s.restored).toEqual([7])
    expect((await purge()).statusCode).toBe(403)
  })

  it('stays closed to a holder whose reading of the list is narrowed', async () => {
    s.holds.add('p:core.records.purge')
    s.holds.add('p:core.records.restore')
    s.rowFilter = { region: { _eq: 'east' } }
    expect((await purge()).statusCode).toBe(403)
    expect((await restore()).statusCode).toBe(403)
    s.rowFilter = null
    s.scopes = [{ dimension: 'zone' }]
    expect((await purge()).statusCode).toBe(403)
  })

  it('stays closed to a holder who could not have changed the live record', async () => {
    s.holds.add('p:core.records.purge')
    s.can.update = false
    expect((await purge()).statusCode).toBe(403)
    s.can.update = true
    s.can.delete = false
    expect((await purge()).statusCode).toBe(403)
  })

  it('stays closed to a holder signed in with a narrowed API key', async () => {
    s.holds.add('p:core.records.purge')
    s.user = { id: 'p', role: 'r1', api_key_scopes: [{ collection: 'orders' }] }
    expect((await purge()).statusCode).toBe(403)
  })
})

it('an administrator with a restrict User Scope keeps their own deletions only (0.3.230)', async () => {
  s.isAdmin = true
  s.restricted = true
  s.holds.add('p:core.records.purge')
  s.holds.add('p:core.records.restore')
  s.scopes = [{ dimension: 'zone' }]
  expect((await purge()).statusCode).toBe(403)
  expect((await restore()).statusCode).toBe(403)
  // Even in a collection their scope does not reach: holding every key adds nothing for them.
  s.scopes = []
  expect((await purge()).statusCode).toBe(403)
  expect((await restore()).statusCode).toBe(403)
  // Their own deletion: as before.
  s.trash[0].deleted_by = 'p'
  expect((await purge()).statusCode).toBe(200)
})

it("the trash list offers a restricted administrator no one else's collections", async () => {
  const { othersTrashCollections } = await import('../../../services/trash-access.js')
  s.holds.add('p:core.records.purge')
  s.holds.add('p:core.records.restore')
  expect(await othersTrashCollections({ user: s.user, isAdmin: true } as never)).toEqual([])
})

it('an unrestricted administrator reaches every entry, as before', async () => {
  s.isAdmin = true
  expect((await purge()).statusCode).toBe(200)
  expect((await restore()).statusCode).toBe(200)
})

it('their own deletion works for anyone, holder or not', async () => {
  s.trash[0].deleted_by = 'p'
  expect((await purge()).statusCode).toBe(200)
})
