import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// GET /api/traffic-map/partner-portal (routes/traffic-map-extras/partner-portal.ts) over the
// insights seed (SQLite): one entry per configured partner workspace, organisations from the
// request log, staff left out.

const state = vi.hoisted(() => ({ db: null as unknown }))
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
