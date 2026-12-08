import Fastify from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Security review 2026-12-08, M3: the inbound list never carries a refused reply's words; an
// administrator reads one only through GET /messages/:id/preview, every read logged, and only
// while it is ≤ 7 days old. Real in-memory SQLite with migration 608; anonymised rows.

const state = vi.hoisted(() => ({ db: null as unknown }))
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
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'u-admin', role: 'admin' }
    req.isAdmin = true
  })
  return { authenticate: sign, requireAuth: sign, requireAdmin: sign }
})
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1 as number | null)
}))
vi.mock('../../../services/ops-report/sections.js', () => ({ registerOpsSection: vi.fn() }))

const knex = (await import('knex')).default
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up: up608 } = await import('../../../db/migrations/608_inbound_mail.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const { inboundMailRoutes } = await import('../../../routes/inbound-mail.js')
const { logActivity } = await import('../../../services/activity.js')

sqliteCompat()
let d: Knex

beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await up608(d)
})
afterAll(async () => {
  state.db = null
  await d.destroy()
})
beforeEach(async () => {
  resetColumnProbes()
  vi.mocked(logActivity).mockClear()
  await d('nivaro_mail_inbound').del()
})

async function app() {
  const f = Fastify()
  await f.register(inboundMailRoutes, { prefix: '/api/inbound-mail' })
  return f
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
async function row(over: Record<string, unknown>): Promise<number> {
  const [id] = (await d('nivaro_mail_inbound').insert({
    graph_id: `g${Math.random()}`,
    kind: 'reply',
    action: 'refused',
    from_address: 'pat@example.com',
    subject: 'RE: SE26-1',
    created_at: new Date(),
    ...over
  })) as number[]
  return Number(id)
}

describe('inbound mail previews (M3)', () => {
  it('the list says has_preview and never carries the words', async () => {
    await row({ preview: 'the words they wrote' })
    await row({ preview: null })
    const f = await app()
    const r = await f.inject({ method: 'GET', url: '/api/inbound-mail/messages' })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain('the words they wrote')
    const data = r.json().data as Array<Record<string, unknown>>
    expect(data.map((x) => x.has_preview).sort()).toEqual([false, true])
    expect(data.every((x) => !('preview' in x))).toBe(true)
  })

  it('N3: when the read cannot be logged the words are not shown (503 READ_NOT_RECORDED)', async () => {
    const id = await row({ preview: 'the words they wrote' })
    vi.mocked(logActivity).mockResolvedValueOnce(null)
    const f = await app()
    const r = await f.inject({ method: 'GET', url: `/api/inbound-mail/messages/${id}/preview` })
    expect(r.statusCode).toBe(503)
    expect(r.json().code).toBe('READ_NOT_RECORDED')
    expect(r.body).not.toContain('the words they wrote')
    vi.mocked(logActivity).mockRejectedValueOnce(new Error('db down'))
    const r2 = await f.inject({ method: 'GET', url: `/api/inbound-mail/messages/${id}/preview` })
    expect(r2.statusCode).toBe(503)
    expect(r2.body).not.toContain('the words they wrote')
  })

  it('reading one is logged; old, missing or posted rows answer 404 NO_PREVIEW', async () => {
    const id = await row({ preview: 'the words they wrote' })
    const old = await row({ preview: 'too old', created_at: ago(8) })
    const posted = await row({ preview: 'x', action: 'comment' })
    const f = await app()
    const r = await f.inject({ method: 'GET', url: `/api/inbound-mail/messages/${id}/preview` })
    expect(r.statusCode).toBe(200)
    expect(r.json().data.preview).toBe('the words they wrote')
    expect(logActivity).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logActivity).mock.calls[0][0]).toMatchObject({
      action: 'inbound-mail-preview-read',
      collection: 'nivaro_mail_inbound',
      item: String(id),
      user: 'u-admin'
    })
    for (const other of [old, posted, 999_999]) {
      const no = await f.inject({
        method: 'GET',
        url: `/api/inbound-mail/messages/${other}/preview`
      })
      expect(no.statusCode).toBe(404)
    }
    expect(logActivity).toHaveBeenCalledTimes(1)
  })

  it("a row still 'working' after 30 minutes is shown as unfinished", async () => {
    await row({ action: 'working', created_at: new Date(Date.now() - 31 * 60_000) })
    await row({ action: 'working' })
    const f = await app()
    const data = (await f.inject({ method: 'GET', url: '/api/inbound-mail/messages' })).json()
      .data as Array<Record<string, unknown>>
    expect(data.map((x) => x.action).sort()).toEqual(['unfinished', 'working'])
  })
})
