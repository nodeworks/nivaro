import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.templates.share and core.views.share_global: a holder gets exactly the sharing an
// administrator had (another role / every role; a list's or a role's default view; default
// columns) on lists they may read. A non-holder is refused exactly as before. The database is a
// stub that stops at the first write: a 500 with REACHED means every gate let the call through.

const s = vi.hoisted(() => ({
  holds: new Set<string>(),
  isAdmin: false,
  canRead: true
}))

vi.mock('../../../middleware/authenticate.js', () => {
  const set = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'p', role: 'r1' }
    req.isAdmin = s.isAdmin
  }
  return {
    authenticate: vi.fn(set),
    requireAuth: vi.fn(set),
    requireAdmin: vi.fn(set),
    requireAdminOrPermission: (key: string) =>
      vi.fn(async (req: { user?: unknown; isAdmin?: boolean }, reply: unknown) => {
        await set(req)
        if (!s.isAdmin && !s.holds.has(`p:${key}`))
          return (reply as { code: (n: number) => { send: (b: unknown) => unknown } })
            .code(403)
            .send({ error: 'Forbidden' })
      })
  }
})
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && s.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  can: vi.fn(async (_u: unknown, action: string) => (action === 'read' ? s.canRead : true))
}))
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1),
  logActivityThrottled: vi.fn(async () => 1)
}))
vi.mock('../../../services/user-sync.js', () => ({ announceMineChanged: vi.fn() }))
vi.mock('../../../db/dialect/ef.js', async (orig) => ({
  ...(await orig<object>()),
  insertReturningRow: vi.fn(async () => {
    throw new Error('REACHED')
  })
}))
vi.mock('../../../db/index.js', () => ({
  db: vi.fn(() => {
    const c: Record<string, unknown> = {}
    for (const m of ['where', 'whereNull', 'orderBy', 'select']) c[m] = vi.fn(() => c)
    c.first = vi.fn(async () => undefined)
    c.update = vi.fn(async () => 1)
    c.insert = vi.fn(() => {
      throw new Error('REACHED')
    })
    return c
  })
}))

import { presetsRoutes } from '../../../routes/presets.js'
import { recordTemplatesRoutes } from '../../../routes/record-templates.js'
import { savedViewsRoutes } from '../../../routes/saved-views.js'

async function call(method: 'POST' | 'PUT', url: string, payload: Record<string, unknown>) {
  const app = Fastify({ logger: false })
  await app.register(recordTemplatesRoutes, { prefix: '/record-templates' })
  await app.register(savedViewsRoutes, { prefix: '/saved-views' })
  await app.register(presetsRoutes, { prefix: '/presets' })
  return app.inject({ method, url, payload })
}
const reached = (r: { statusCode: number; body: string }) =>
  r.statusCode === 500 && r.body.includes('REACHED')

beforeEach(() => {
  s.holds.clear()
  s.isAdmin = false
  s.canRead = true
})

describe('core.templates.share', () => {
  const everyone = { collection: 'orders', name: 'T', data: { a: 1 }, is_shared: true }
  const otherRole = { collection: 'orders', name: 'T', data: { a: 1 }, role_id: 'r2' }
  const ownRole = { collection: 'orders', name: 'T', data: { a: 1 }, role_id: 'r1' }

  it('a non-holder shares with their own role only, as before', async () => {
    expect((await call('POST', '/record-templates', everyone)).statusCode).toBe(403)
    expect((await call('POST', '/record-templates', otherRole)).statusCode).toBe(403)
    expect(reached(await call('POST', '/record-templates', ownRole))).toBe(true)
  })

  it('a holder aims a template at another role or every role', async () => {
    s.holds.add('p:core.templates.share')
    expect(reached(await call('POST', '/record-templates', everyone))).toBe(true)
    expect(reached(await call('POST', '/record-templates', otherRole))).toBe(true)
  })
})

describe('core.views.share_global', () => {
  const listDefault = { collection: 'orders', name: 'V', is_default: true }
  const roleDefault = { collection: 'orders', name: 'V', default_for_role: 'r2' }

  it("a non-holder cannot set a list's or a role's default view, as before", async () => {
    expect((await call('POST', '/saved-views', listDefault)).statusCode).toBe(403)
    expect((await call('POST', '/saved-views', roleDefault)).statusCode).toBe(403)
    expect(
      (await call('PUT', '/presets/system-default', { collection: 'orders', columns: ['id'] }))
        .statusCode
    ).toBe(403)
  })

  it('a holder sets them on a list they may read', async () => {
    s.holds.add('p:core.views.share_global')
    expect(reached(await call('POST', '/saved-views', listDefault))).toBe(true)
    expect(
      reached(
        await call('PUT', '/presets/system-default', { collection: 'orders', columns: ['id'] })
      )
    ).toBe(true)
  })

  it('never on a list the holder may not read', async () => {
    s.holds.add('p:core.views.share_global')
    s.canRead = false
    expect((await call('POST', '/saved-views', listDefault)).statusCode).toBe(403)
    expect(
      (await call('PUT', '/presets/system-default', { collection: 'orders', columns: ['id'] }))
        .statusCode
    ).toBe(403)
  })
})
