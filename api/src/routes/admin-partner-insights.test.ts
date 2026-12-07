import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// /api/admin/partner/workspaces/:id/insights* (routes/admin-partner-insights.ts): administrators
// only, the workspace and organisation must match, bad values are 400 with a plain sentence.

const state = vi.hoisted(() => ({ db: null as unknown, admin: true }))
vi.mock('../db/index.js', () => {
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
vi.mock('../middleware/authenticate.js', () => ({
  authenticate: async () => {},
  requireAdmin: async (req: { user?: unknown }) => {
    if (!state.admin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    req.user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
  }
}))

const seed = await import('../test/unit/partner/insights-seed.js')
const { resetColumnProbes } = await import('../lib/column-probe.js')
const { adminPartnerInsightsRoutes } = await import('./admin-partner-insights.js')

let d: Knex
let app: FastifyInstance
beforeAll(async () => {
  d = await seed.insightsDb()
  state.db = d
  resetColumnProbes()
  app = Fastify()
  await app.register(adminPartnerInsightsRoutes, { prefix: '/admin/partner' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await d.destroy()
})
beforeEach(() => {
  state.admin = true
})

const get = (url: string) => app.inject({ method: 'GET', url: `/admin/partner${url}` })
const base = `/workspaces/${seed.WS}/insights`

describe('admin partner insights routes', () => {
  it('a non-admin signed-in user gets 403 on every insights route', async () => {
    state.admin = false
    for (const url of [
      base,
      `${base}/traffic`,
      `${base}/trail?org=${seed.ORG_A}`,
      `${base}/sessions?org=${seed.ORG_A}`
    ])
      expect((await get(url)).statusCode, url).toBe(403)
  })

  it('an org of another workspace answers 404', async () => {
    for (const url of [`${base}/trail?org=${seed.ORG_X}`, `${base}/sessions?org=${seed.ORG_X}`]) {
      const res = await get(url)
      expect(res.statusCode, url).toBe(404)
      expect(res.json().code).toBe('PARTNER_NOT_FOUND')
    }
  })

  it('an unknown or non-partner workspace answers 404; a person outside the org 404', async () => {
    expect((await get('/workspaces/not-a-uuid/insights')).statusCode).toBe(404)
    expect(
      (await get('/workspaces/99999999-9999-4999-8999-999999999999/insights')).statusCode
    ).toBe(404)
    expect((await get(`${base}/trail?org=${seed.ORG_A}&user=${seed.CAT}`)).statusCode).toBe(404)
  })

  it('days=30 on the summary answers 400', async () => {
    const res = await get(`${base}?days=30`)
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('Days must be 1, 7, 14.')
    expect((await get(`${base}/traffic?minutes=120`)).statusCode).toBe(400)
    expect((await get(`${base}/sessions?org=${seed.ORG_A}&days=14`)).statusCode).toBe(400)
    expect((await get(`${base}/trail?org=${seed.ORG_A}&limit=500`)).statusCode).toBe(400)
    expect((await get(`${base}/trail?org=${seed.ORG_A}&before=nope`)).statusCode).toBe(400)
    expect((await get(`${base}/trail`)).statusCode).toBe(400)
  })

  it('answers the summary, traffic, trail and sessions', async () => {
    const summary = (await get(`${base}?days=7`)).json().data
    expect(summary.orgs.map((o: { org_name: string }) => o.org_name)).toEqual(['Acme', 'Bolt'])
    const traffic = (await get(`${base}/traffic?minutes=60`)).json().data
    expect(traffic.orgs[0].org_name).toBe('Acme')
    expect(traffic.window.from).toBeTruthy()
    const trail = (await get(`${base}/trail?org=${seed.ORG_A}&user=${seed.BOB}&limit=5`)).json()
      .data
    expect(trail.map((r: { user_id: string }) => r.user_id)).toEqual([seed.BOB])
    const sessions = (await get(`${base}/sessions?org=${seed.ORG_B}&days=1`)).json().data
    expect(sessions.crashes).toHaveLength(1)
  })

  it('/insights/org answers the organisation view; another workspace org is 404; days 14 is 400', async () => {
    const res = await get(`${base}/org?org=${seed.ORG_A}&days=30`)
    expect(res.statusCode).toBe(200)
    expect(res.json().data.people.length).toBe(3)
    expect((await get(`${base}/org?org=${seed.ORG_X}`)).statusCode).toBe(404)
    expect((await get(`${base}/org?org=${seed.ORG_A}&days=14`)).statusCode).toBe(400)
    state.admin = false
    expect((await get(`${base}/org?org=${seed.ORG_A}`)).statusCode).toBe(403)
  })
})
