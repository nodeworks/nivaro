import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// services/partner/admin-insights.ts over a small partner world (insights-seed.ts, SQLite).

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

const seed = await import('./insights-seed.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const insights = await import('../../../services/partner/admin-insights.js')

let d: Knex
beforeAll(async () => {
  d = await seed.insightsDb()
  state.db = d
  resetColumnProbes()
})
afterAll(async () => {
  await d.destroy()
})

const hourAgo = () => new Date(Date.now() - 60 * 60_000)

describe('admin partner insights', () => {
  it('traffic groups api-log rows by organisation and leaves staff rows out', async () => {
    const t = await insights.partnerTraffic(seed.WS, hourAgo(), new Date())
    expect(t.orgs.map((o) => [o.org_name, o.requests, o.people])).toEqual([
      ['Acme', 3, 2],
      ['Bolt', 1, 1]
    ])
    const acme = t.orgs[0]
    expect(acme.errors_4xx).toBe(1)
    expect(acme.errors_5xx).toBe(0)
    expect(acme.p95_ms).toBe(300)
    expect(acme.top_routes[0]).toEqual({
      route: 'GET /api/partner/records/quotes/:id',
      n: 2,
      p95_ms: 300
    })
    expect(acme.persons.map((p) => [p.name, p.requests, p.errors])).toEqual([
      ['Ann Acme', 2, 0],
      ['Bob', 1, 1]
    ])
    expect(t.orgs[1].errors_5xx).toBe(1)
    // Staff and the other workspace's people never appear.
    const ids = t.orgs.flatMap((o) => o.persons.map((p) => p.user_id))
    expect(ids).not.toContain(seed.STAFF)
    expect(ids).not.toContain(seed.XEN)
  })

  it('summary counts sessions as distinct page-view sessions, per tagged organisation', async () => {
    const s = await insights.workspaceSummary(seed.WS, 1)
    const by = new Map(s.orgs.map((o) => [o.org_name, o]))
    expect(by.get('Acme')).toMatchObject({
      sessions: 2,
      page_views: 3,
      requests: 4,
      active_people: 2,
      crashes: 2,
      replays: 2,
      errors_4xx: 1
    })
    // MOVER is in Acme now, but the page view, clip and crash tagged Bolt stay with Bolt.
    expect(by.get('Bolt')).toMatchObject({ sessions: 1, page_views: 1, crashes: 1, replays: 1 })
    expect(by.get('Acme')?.last_active_at).not.toBeNull()
    expect(s.orgs.map((o) => o.org_name)).toEqual(['Acme', 'Bolt'])
  })

  it('trail drops nivaro_activity rows whose action starts partner_', async () => {
    const rows = await insights.partnerTrail(seed.WS, { org: seed.ORG_A, limit: 50 })
    // Staff actions on the organisation's records (logged per organisation) are part of the
    // admin trail; partner_* rows of the activity log are not (they duplicate partner rows).
    expect(rows.map((r) => [r.source, r.action, r.user_name])).toEqual([
      ['partner', 'share', 'Staff Person'],
      ['activity', 'update', 'Ann Acme'],
      ['partner', 'read', 'Bob']
    ])
    expect(rows.some((r) => r.action.startsWith('partner_'))).toBe(false)
  })

  it("trail of org A never lists org B's people", async () => {
    const a = await insights.partnerTrail(seed.WS, { org: seed.ORG_A, limit: 50 })
    expect(a.map((r) => r.user_id)).not.toContain(seed.CAT)
    const b = await insights.partnerTrail(seed.WS, { org: seed.ORG_B, limit: 50 })
    expect(b.map((r) => [r.source, r.user_id])).toEqual([
      ['activity', seed.CAT],
      ['partner', seed.CAT]
    ])
    const onlyBob = await insights.partnerTrail(seed.WS, {
      org: seed.ORG_A,
      user: seed.BOB,
      limit: 50
    })
    expect(onlyBob.map((r) => r.user_id)).toEqual([seed.BOB])
    const older = await insights.partnerTrail(seed.WS, {
      org: seed.ORG_A,
      before: new Date(Date.now() - 12 * 60_000),
      limit: 50
    })
    expect(older.map((r) => r.action)).toEqual(['read'])
  })

  it('sessions lists one row per session and the organisation crashes only', async () => {
    const a = await insights.partnerSessions(seed.WS, { org: seed.ORG_A, days: 1 })
    expect(a.replays.map((r) => [r.user_name, r.clip])).toEqual([['Ann Acme', false]])
    expect(a.crashes.map((c) => [c.user_name, c.screen, c.title])).toEqual([
      ['Ann Acme', '/bids/:id', 'Bolt secret 42'],
      ['Bob', '/bids/:id', 'TypeError: x']
    ])
    const b = await insights.partnerSessions(seed.WS, { org: seed.ORG_B, days: 1 })
    expect(b.replays.map((r) => r.clip)).toEqual([true])
    expect(b.crashes.map((c) => c.user_id)).toEqual([seed.MOVER])
  })

  it('percentile uses the nearest rank', () => {
    expect(insights.percentile([], 0.5)).toBeNull()
    expect(insights.percentile([5, 1, 3], 0.5)).toBe(3)
    expect(insights.percentile([1, 2, 3, 4], 0.95)).toBe(4)
  })
})
