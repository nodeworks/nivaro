import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// GET /api/traffic-map/partner-portal (routes/traffic-map-extras/partner-portal.ts) over the
// insights seed (SQLite): one entry per configured partner workspace, organisations from the
// request log, staff left out.

const state = vi.hoisted(() => ({
  db: null as unknown,
  who: null as null | { id: string; role: string },
  admin: false,
  holds: new Set<string>()
}))
// The parent gate (routes/traffic-map.ts trafficMapAccess) judges the caller: a test sign-in.
vi.mock('../../middleware/authenticate.js', async (orig) => {
  const real = await orig<typeof import('../../middleware/authenticate.js')>()
  const refuse = (statusCode: number, message: string, code: string) =>
    Object.assign(new Error(message), { statusCode, code })
  const authenticate = async (req: import('fastify').FastifyRequest) => {
    if (!state.who) throw refuse(401, 'Unauthorized', 'UNAUTHENTICATED')
    req.user = { ...state.who } as never
    req.isAdmin = state.admin
  }
  return {
    ...real,
    authenticate,
    requireAdmin: async (req: import('fastify').FastifyRequest) => {
      await authenticate(req)
      const r = real.adminRefusal(req)
      if (r) throw refuse(403, r.error, r.code)
    },
    requireAdminOrPermission: (key: string) => async (req: import('fastify').FastifyRequest) => {
      await authenticate(req)
      const r = await real.adminOrPermissionRefusal(req, key)
      if (r) throw refuse(403, r.error, r.code)
    }
  }
})
vi.mock('../../services/special-permissions.js', async (orig) => ({
  ...(await orig<object>()),
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && state.holds.has(`${user.id}:${key}`))
  )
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

const seed = await import('../../test/unit/partner/insights-seed.js')
const { resetColumnProbes } = await import('../../lib/column-probe.js')
const { forgetPartnerConfig } = await import('../../services/partner/config.js')
const { partnerPortalRoutes } = await import('./partner-portal.js')
const { trafficMapAccess, TRAFFIC_MAP_HOLDER_ROUTES } = await import('../traffic-map.js')

let d: Knex
let app: FastifyInstance
beforeAll(async () => {
  d = await seed.insightsDb()
  state.db = d
  resetColumnProbes()
  forgetPartnerConfig()
  await d('nivaro_partner_workspaces')
    .where({ workspace_id: seed.WS })
    .update({ branding: JSON.stringify({ member_noun: 'Vendor', member_noun_plural: 'vendors' }) })
  app = Fastify()
  await app.register(partnerPortalRoutes)
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await d.destroy()
})

describe('GET /partner-portal', () => {
  it('answers one entry per workspace with orgs from api logs', async () => {
    const res = await app.inject({ method: 'GET', url: '/partner-portal?window=900' })
    expect(res.statusCode).toBe(200)
    const data = res.json().data as Array<{
      workspace_id: string
      workspace_name: string
      noun: { one: string; many: string }
      traffic: { orgs: Array<{ org_name: string; requests: number; persons: unknown[] }> }
    }>
    expect(data.map((w) => w.workspace_name)).toEqual(['Carriers', 'Suppliers'])
    const suppliers = data.find((w) => w.workspace_id === seed.WS)
    expect(suppliers?.noun).toEqual({ one: 'Vendor', many: 'vendors' })
    expect(suppliers?.traffic.orgs.map((o) => [o.org_name, o.requests])).toEqual([
      ['Acme', 3],
      ['Bolt', 1]
    ])
    const carriers = data.find((w) => w.workspace_id === seed.WS_OTHER)
    expect(carriers?.traffic.orgs.map((o) => o.org_name)).toEqual(['Xpress'])
    expect(JSON.stringify(data)).not.toContain(seed.STAFF)
  })

  it('a 60-second window holds only the last minute', async () => {
    const data = (await app.inject({ method: 'GET', url: '/partner-portal?window=60' })).json()
      .data as Array<{ traffic: { orgs: unknown[] } }>
    expect(data.every((w) => w.traffic.orgs.length === 0)).toBe(true)
  })

  it('window 120 answers 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/partner-portal?window=120' })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('WINDOW_INVALID')
  })
})

// The lens has no gate of its own: it is admin-only through the parent plugin's preHandler
// (trafficMapAccess), which lets a `core.traffic_map.view` holder read only the map's own routes.
describe('GET /api/traffic-map/partner-portal behind the parent gate', () => {
  let gated: FastifyInstance
  beforeAll(async () => {
    gated = Fastify()
    await gated.register(
      async (tm) => {
        tm.addHook('preHandler', trafficMapAccess())
        await tm.register(partnerPortalRoutes)
        tm.get('/summary', async () => ({ ok: true })) // a map route a holder may read
      },
      { prefix: '/api/traffic-map' }
    )
    await gated.ready()
  })
  afterAll(async () => {
    await gated.close()
    state.who = null
    state.admin = false
    state.holds.clear()
  })
  const get = () => gated.inject({ method: 'GET', url: '/api/traffic-map/partner-portal' })

  it('is not one of the routes a Traffic Map view holder may read', () => {
    expect(TRAFFIC_MAP_HOLDER_ROUTES).not.toContain('/partner-portal')
  })

  it('refuses a signed-in non-admin', async () => {
    state.who = { id: 'U-STAFF', role: 'staff' }
    state.admin = false
    const res = await get()
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'ADMIN_ONLY' })
  })

  it('refuses a holder of the Traffic Map view permission', async () => {
    state.who = { id: 'U-HOLDER', role: 'staff' }
    state.admin = false
    state.holds.add('U-HOLDER:core.traffic_map.view')
    const res = await get()
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'ADMIN_ONLY' })
    // The permission is real here: the same holder reads a map route.
    expect(
      (await gated.inject({ method: 'GET', url: '/api/traffic-map/summary' })).statusCode
    ).toBe(200)
  })

  it('answers an administrator', async () => {
    state.who = { id: 'U-ADMIN', role: 'admin' }
    state.admin = true
    expect((await get()).statusCode).toBe(200)
  })
})
