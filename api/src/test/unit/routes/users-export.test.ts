import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// People CSV (GET /api/users/export): administrators only, picked columns in order, the list's
// own filter reading, one activity entry per export.

vi.mock('../../../middleware/authenticate.js', () => {
  const requireAdmin = vi.fn(
    async (
      req: { headers: Record<string, string | undefined>; user?: unknown; isAdmin?: boolean },
      reply: { code: (n: number) => { send: (b: unknown) => unknown } }
    ) => {
      const who = req.headers['x-test-user'] ?? 'nobody'
      req.user = { id: who }
      req.isAdmin = who === 'admin'
      if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    }
  )
  return { requireAdmin, authenticate: requireAdmin, requireAuth: requireAdmin }
})
const activity = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async (opts: Record<string, unknown>) => {
    activity.calls.push(opts)
    return 1
  })
}))
const limits = vi.hoisted(() => ({ read: [] as string[] }))
vi.mock('../../../services/export-limits.js', () => ({
  readExportLimit: vi.fn(async (key: string) => {
    limits.read.push(key)
    return Number.POSITIVE_INFINITY
  }),
  inMemoryExportRows: vi.fn(() => 50_000)
}))
const built = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>> }))
vi.mock('../../../services/user-export.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>
  return {
    ...real,
    buildUserExport: vi.fn(async (opts: Record<string, unknown>) => {
      built.opts.push(opts)
      return { csv: '﻿Email\r\na@x.test\r\n', rows: 1, truncated: false }
    })
  }
})
vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))

const { usersExportRoutes } = await import('../../../routes/users-export.js')

async function buildApp() {
  const app = Fastify()
  await app.register(usersExportRoutes, { prefix: '/users' })
  await app.ready()
  return app
}

beforeEach(() => {
  activity.calls = []
  built.opts = []
})

describe('GET /users/export/columns', () => {
  it('lists the registry for an administrator', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export/columns',
      headers: { 'x-test-user': 'admin' }
    })
    expect(res.statusCode).toBe(200)
    const cols = res.json().data as Array<{ key: string; default: boolean; group: string }>
    expect(cols.find((c) => c.key === 'email')).toMatchObject({
      default: true,
      group: 'Name & contact'
    })
  })

  it('refuses a non-administrator', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export/columns',
      headers: { 'x-test-user': 'pat' }
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('GET /users/export', () => {
  it('refuses a non-administrator and builds nothing', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export?columns=email',
      headers: { 'x-test-user': 'pat' }
    })
    expect(res.statusCode).toBe(403)
    expect(built.opts).toHaveLength(0)
    expect(activity.calls).toHaveLength(0)
  })

  it('answers 400 naming an unknown column', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export?columns=email,password_hash',
      headers: { 'x-test-user': 'admin' }
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'UNKNOWN_EXPORT_COLUMN' })
    expect(res.json().error).toContain('password_hash')
  })

  it('answers 400 with no columns', async () => {
    const app = await buildApp()
    const res = await app.inject({ url: '/users/export', headers: { 'x-test-user': 'admin' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'NO_EXPORT_COLUMNS' })
  })

  it('answers 400 for a filter the list cannot apply', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export?columns=email&filter[static_token][_eq]=x',
      headers: { 'x-test-user': 'admin' }
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'INVALID_FILTER' })
  })

  it('sends the CSV and passes the list filters through', async () => {
    const app = await buildApp()
    const res = await app.inject({
      url: '/users/export?columns=email,first_name&search=ana&filter[status][_eq]=active&include_suspended=true&people=1&sort=-created_at',
      headers: { 'x-test-user': 'admin' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8')
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="people-\d{4}-\d{2}-\d{2}\.csv"$/
    )
    expect(res.headers['x-export-rows']).toBe('1')
    expect(res.body).toBe('﻿Email\r\na@x.test\r\n')
    const opts = built.opts[0]
    expect((opts.columns as Array<{ key: string }>).map((c) => c.key)).toEqual([
      'email',
      'first_name'
    ])
    // Built in memory in one response: the in-memory request limit, not the file limit.
    expect(opts.maxRows).toBe(50_000)
    expect(opts).toMatchObject({
      search: 'ana',
      sort: '-created_at',
      includeSuspended: true,
      hiddenOnly: false,
      peopleOnly: true,
      filter: { status: { _eq: 'active' } }
    })
  })

  it('writes one users-export activity entry with columns, rows and filters', async () => {
    const app = await buildApp()
    await app.inject({
      url: '/users/export?columns=email&hidden=only',
      headers: { 'x-test-user': 'admin' }
    })
    expect(activity.calls).toHaveLength(1)
    expect(activity.calls[0]).toMatchObject({
      action: 'users-export',
      user: 'admin',
      collection: 'nivaro_users'
    })
    const comment = JSON.parse(String(activity.calls[0].comment))
    expect(comment).toMatchObject({ columns: ['email'], rows: 1, filters: { hidden: 'only' } })
  })
})
