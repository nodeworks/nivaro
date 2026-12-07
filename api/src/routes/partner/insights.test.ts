import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// GET /api/partner/insights (routes/partner/insights.ts): partner host only, the caller's own
// organisation only, the workspace's audience rule, no org/user from the query.

const state = vi.hoisted(() => ({
  db: null as unknown,
  isOrgAdmin: true,
  audience: 'org_admins' as 'org_admins' | 'members'
}))
vi.mock('../../db/index.js', () => {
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
const seed = vi.hoisted(() => ({
  WS: '11111111-1111-4111-8111-111111111111',
  ORG_A: 'a0000000-0000-4000-8000-00000000000a',
  ANN: 'aaaaaaaa-0000-4000-8000-000000000001'
}))
vi.mock('../../middleware/authenticate.js', async (orig) => ({
  ...(await orig<typeof import('../../middleware/authenticate.js')>()),
  authenticate: vi.fn(async (req: { user?: unknown }) => {
    req.user = { id: seed.ANN }
  })
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async () => ({
    kind: 'partner',
    caller: {
      userId: seed.ANN,
      orgId: seed.ORG_A,
      orgItemId: '1',
      workspaceId: seed.WS,
      isOrgAdmin: state.isOrgAdmin
    }
  })),
  partnerMayOn: vi.fn(async () => null)
}))
vi.mock('../../services/partner/telemetry-settings.js', async (orig) => {
  const real = await orig<typeof import('../../services/partner/telemetry-settings.js')>()
  return {
    ...real,
    partnerTelemetryFor: vi.fn(async () =>
      real.normalizePartnerTelemetry({ insights_audience: state.audience })
    )
  }
})

const fixtures = await import('../../test/unit/partner/insights-seed.js')
const hosts = await import('../../services/partner-hosts.js')
const { resetColumnProbes } = await import('../../lib/column-probe.js')
const { partnerApiRoutes } = await import('./index.js')

const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const redis = { incr: async () => 1, ttl: async () => 100, expire: async () => 1 }

let d: Knex
let app: FastifyInstance
beforeAll(async () => {
  d = await fixtures.insightsDb()
  state.db = d
  resetColumnProbes()
  hosts.setStaticPartnerHostsForTest([{ host: HOST, workspace: seed.WS, routes: [] }], PROOF)
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  hosts.resetPartnerHostsForTest()
  await d.destroy()
})
beforeEach(() => {
  state.isOrgAdmin = true
  state.audience = 'org_admins'
})

const get = (url: string, partnerHost = true) =>
  app.inject({
    method: 'GET',
    url: `/api/partner${url}`,
    headers: partnerHost ? { host: HOST, [hosts.PARTNER_PROOF_HEADER]: PROOF } : {}
  })

describe('GET /api/partner/insights', () => {
  it("answers the caller's own organisation", async () => {
    const res = await get('/insights')
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.people.map((p: { user_id: string }) => p.user_id)).toContain(seed.ANN)
    expect(JSON.stringify(data)).not.toContain('Cat Bolt')
  })

  it('a member who is not an org admin gets NOT_ALLOWED while the audience is org_admins', async () => {
    state.isOrgAdmin = false
    const res = await get('/insights')
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('NOT_ALLOWED')
  })

  it('audience members lets them in', async () => {
    state.isOrgAdmin = false
    state.audience = 'members'
    expect((await get('/insights?days=30')).statusCode).toBe(200)
  })

  it('?org=… answers INVALID; days=14 answers INVALID', async () => {
    expect((await get(`/insights?org=${fixtures.ORG_B}`)).json().error.code).toBe('INVALID')
    expect((await get(`/insights?user=${fixtures.CAT}`)).statusCode).toBe(400)
    expect((await get('/insights?days=14')).json().error.code).toBe('INVALID')
  })

  it('internal host answers NOT_FOUND', async () => {
    const res = await get('/insights', false)
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('NOT_FOUND')
  })
})
