import type { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// services/partner/insights.ts (Team insights) over the insights seed (SQLite).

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
const insights = await import('../../../services/partner/insights.js')

let d: Knex
beforeAll(async () => {
  d = await seed.insightsDb()
  state.db = d
  resetColumnProbes()
})
afterAll(async () => {
  await d.destroy()
})
afterEach(() => {
  insights._resetInsightMetrics()
  vi.useRealTimers()
})

describe('Team insights', () => {
  it('rows tagged with the old org never count for the new one', async () => {
    // MOVER belongs to Acme now; their page view, timing and crash were written under Bolt.
    const acme = await insights.orgInsights(seed.ORG_A, 7)
    const mover = acme.people.find((p) => p.user_id === seed.MOVER)
    expect(mover).toMatchObject({ sessions: 0, page_views: 0 })
    expect(acme.crashes.map((c) => c.user_name)).not.toContain('Mo Ver')
    expect(acme.speed.load_p75_ms).toBe(1000)
    const bolt = await insights.orgInsights(seed.ORG_B, 7)
    expect(bolt.crashes).toHaveLength(1)
    expect(bolt.speed.load_p75_ms).toBe(9000)
  })

  it("another org's rows never appear, nor staff rows", async () => {
    const acme = await insights.orgInsights(seed.ORG_A, 7)
    expect(acme.people.map((p) => p.user_id).sort()).toEqual(
      [seed.ANN, seed.BOB, seed.MOVER].sort()
    )
    expect(acme.people.find((p) => p.user_id === seed.ANN)).toMatchObject({
      sessions: 1,
      page_views: 2,
      presence: 'online',
      is_org_admin: true
    })
    // Bolt's partner activity and the staff 'share' on Acme's records are not Acme's team.
    expect(acme.activity).toEqual([{ action: 'read', count: 1 }])
    expect(acme.activity_by_day.reduce((n, x) => n + x.count, 0)).toBe(1)
    expect(acme.activity_by_day.length).toBeGreaterThanOrEqual(7)
    // Staff timings (7000 ms) never reach Acme's page speed.
    expect(acme.speed.slowest.map((s) => s.route)).toEqual(['/bids'])
    // A crash group Bolt opened shows to Acme without Bolt's message.
    const ann = acme.crashes.find((c) => c.user_name === 'Ann Acme')
    expect(ann?.message).toBe('Something went wrong on this screen.')
    const bob = acme.crashes.find((c) => c.user_name === 'Bob')
    expect(bob?.message).toBe('TypeError: x')
    expect(JSON.stringify(acme)).not.toContain('Bolt secret')
  })

  it('a crash title written while the raiser was in another organisation stays there', async () => {
    // MOVER raised group 3 while in Bolt; MOVER is Acme's now. Ann (Acme) hits the same group:
    // the title is Bolt-era text, so Acme sees the generic message.
    await d('nivaro_issues').insert({ id: 3, title: 'Mover Bolt-era text', raised_by: seed.MOVER })
    const ago = (h: number) => new Date(Date.now() - h * 3_600_000)
    await d('nivaro_issue_occurrences').insert([
      {
        issue: 3,
        occurred_at: ago(400),
        user_id: seed.MOVER,
        route: '/bids',
        source: 'client',
        partner_org_id: seed.ORG_B
      },
      {
        issue: 3,
        occurred_at: ago(2),
        user_id: seed.ANN,
        route: '/bids',
        source: 'client',
        partner_org_id: seed.ORG_A
      }
    ])
    try {
      const acme = await insights.orgInsights(seed.ORG_A, 7)
      expect(JSON.stringify(acme)).not.toContain('Mover Bolt-era text')
      // The raiser's own occurrence under Acme opens the title to Acme.
      await d('nivaro_issue_occurrences').insert({
        issue: 3,
        occurred_at: ago(1),
        user_id: seed.MOVER,
        route: '/bids',
        source: 'client',
        partner_org_id: seed.ORG_A
      })
      const again = await insights.orgInsights(seed.ORG_A, 7)
      expect(again.crashes.some((c) => c.message === 'Mover Bolt-era text')).toBe(true)
    } finally {
      await d('nivaro_issue_occurrences').where({ issue: 3 }).delete()
      await d('nivaro_issues').where({ id: 3 }).delete()
    }
  })

  it('an unknown organisation is 404', async () => {
    await expect(
      insights.orgInsights('99999999-9999-4999-8999-999999999999', 7)
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a provider that throws or runs past 3 s adds nothing', async () => {
    insights.registerInsightMetrics('throws', async () => {
      throw new Error('boom')
    })
    insights.registerInsightMetrics('slow', () => new Promise(() => {}))
    insights.registerInsightMetrics('ok', async (orgItem) => [
      { key: 'bids', label: `Bids of ${orgItem}`, value: 3, unit: 'count' }
    ])
    vi.useFakeTimers()
    const p = insights.insightExtras('1', seed.WS, { from: new Date(0), to: new Date() })
    await vi.advanceTimersByTimeAsync(insights.INSIGHT_PROVIDER_TIMEOUT_MS + 1)
    expect(await p).toEqual([{ key: 'bids', label: 'Bids of 1', value: 3, unit: 'count' }])
  })

  it('extra keeps at most 12 rows, first key wins', async () => {
    insights.registerInsightMetrics('a', async () =>
      Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, label: `A ${i}`, value: i }))
    )
    insights.registerInsightMetrics('b', async () => [
      { key: 'k0', label: 'B wins?', value: 99 },
      ...Array.from({ length: 5 }, (_, i) => ({ key: `b${i}`, label: `B ${i}`, value: i }))
    ])
    const rows = await insights.insightExtras('1', seed.WS, { from: new Date(0), to: new Date() })
    expect(rows).toHaveLength(12)
    expect(rows.find((r) => r.key === 'k0')?.label).toBe('A 0')
    const acme = await insights.orgInsights(seed.ORG_A, 30)
    expect(acme.extra).toHaveLength(12)
  })

  it('insightsAllowed follows the audience', () => {
    const caller = { userId: 'u', orgId: 'o', orgItemId: '1', workspaceId: 'w', isOrgAdmin: false }
    const s = {
      rum: true,
      crash: true,
      pageviews: true,
      replay: 'follow' as const,
      insights_audience: 'org_admins' as const
    }
    expect(insights.insightsAllowed(caller, s)).toBe(false)
    expect(insights.insightsAllowed({ ...caller, isOrgAdmin: true }, s)).toBe(true)
    expect(insights.insightsAllowed(caller, { ...s, insights_audience: 'members' })).toBe(true)
  })
})
