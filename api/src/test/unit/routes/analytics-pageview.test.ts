import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// POST/PATCH /analytics/pageview after the move to services/telemetry-ingest.ts: the public
// tracker's answers and rows are what they were (self-reported user fields, previous view
// closed by id, PATCH matched on the session id).

const h = vi.hoisted(() => ({ knex: null as unknown }))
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
vi.mock('../../../middleware/authenticate.js', () => ({ requireAdmin: async () => {} }))

const { analyticsRoutes } = await import('../../../routes/analytics.js')
const { up: up607 } = await import('../../../db/migrations/607_partner_telemetry.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')

let k: Knex
let app: FastifyInstance
beforeAll(async () => {
  k = h.knex as Knex
  await k.schema.createTable('nivaro_page_views', (t) => {
    t.increments('id')
    t.string('session_id', 64)
    t.string('user_id', 128)
    t.string('user_email', 254)
    t.string('user_name', 128)
    t.string('page_url', 2048)
    t.string('page_title', 4096)
    t.string('referrer', 2048)
    t.string('device_type', 16)
    t.string('ip', 64)
    t.string('user_agent', 500)
    t.dateTime('viewed_at')
    t.integer('duration_seconds')
  })
  await up607(k)
  resetColumnProbes()
  app = Fastify()
  await app.register(analyticsRoutes, { prefix: '/analytics' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await k.destroy()
})

describe('/analytics/pageview', () => {
  it('refuses a previousViewId that is not a whole number before any read', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/analytics/pageview',
      payload: { sessionId: 's0', pageUrl: '/a', previousViewId: 1.5, previousDuration: 2 }
    })
    expect(res.statusCode).toBe(400)
    expect(await k('nivaro_page_views').where({ session_id: 's0' })).toEqual([])
  })

  it('stores the self-reported person, clips a long URL, closes the previous view by id', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/analytics/pageview',
      headers: { 'user-agent': 'UA' },
      payload: { sessionId: 's1', pageUrl: '/a', userId: 'u1', userName: 'One' }
    })
    expect(first.statusCode).toBe(201)
    const id = first.json().id
    const row = await k('nivaro_page_views').where({ id }).first()
    expect([row.user_id, row.user_name, row.user_agent, row.page_url]).toEqual([
      'u1',
      'One',
      'UA',
      '/a'
    ])
    const second = await app.inject({
      method: 'POST',
      url: '/analytics/pageview',
      payload: {
        sessionId: 'other',
        pageUrl: `/${'x'.repeat(3000)}`,
        previousViewId: id,
        previousDuration: 99999
      }
    })
    expect(second.statusCode).toBe(201)
    expect((await k('nivaro_page_views').where({ id }).first()).duration_seconds).toBe(86400)
    const next = await k('nivaro_page_views').where({ id: second.json().id }).first()
    expect(next.page_url.length).toBe(2048)
  })

  it('PATCH needs the stored session id and answers 204 either way', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/analytics/pageview',
      payload: { sessionId: 's9', pageUrl: '/p' }
    })
    const id = res.json().id
    const wrong = await app.inject({
      method: 'PATCH',
      url: `/analytics/pageview/${id}`,
      payload: { sessionId: 'nope', duration: 5 }
    })
    expect(wrong.statusCode).toBe(204)
    expect((await k('nivaro_page_views').where({ id }).first()).duration_seconds).toBeNull()
    const right = await app.inject({
      method: 'PATCH',
      url: `/analytics/pageview/${id}`,
      payload: { sessionId: 's9', duration: 5.4 }
    })
    expect(right.statusCode).toBe(204)
    expect((await k('nivaro_page_views').where({ id }).first()).duration_seconds).toBe(5)
  })

  it('the page-view stats leave partner portal views out', async () => {
    await k('nivaro_page_views').insert({
      session_id: 'vendor-1',
      page_url: '/portal-only',
      viewed_at: new Date(),
      partner_org_id: 'a0000000-0000-4000-8000-00000000000a'
    })
    const stats = (await app.inject({ method: 'GET', url: '/analytics/pageviews/stats' })).json()
    expect(stats.top_pages.map((p: { page_url: string }) => p.page_url)).not.toContain(
      '/portal-only'
    )
    expect(stats.total_views).toBe(
      Number((await k('nivaro_page_views').whereNull('partner_org_id').count({ n: '*' }))[0].n)
    )
  })
})
