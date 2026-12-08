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

  it('last active counts only what was written under this organisation', async () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000)
    const act = (org: string, user: string, action: string, min: number) =>
      d('nivaro_partner_activity').insert({
        org_id: org,
        user_id: user,
        action,
        collection: action === 'sign_in' ? null : 'quotes',
        item: action === 'sign_in' ? null : '8',
        created_at: ago(min)
      })
    // Ann signed in to Acme 30 minutes ago; her heartbeat (active 1 min ago) has no organisation.
    await act(seed.ORG_A, seed.ANN, 'sign_in', 30)
    // MOVER acted under Bolt a minute ago: that is Bolt's, never Acme's.
    await act(seed.ORG_B, seed.MOVER, 'read', 1)
    // MOVER's heartbeat is one row per person with no organisation: its times are Bolt-era.
    await d('nivaro_partner_presence').insert({
      user_id: seed.MOVER,
      is_online: false,
      is_idle: false,
      last_seen: ago(20),
      last_active: ago(25),
      display_name: 'Mo Ver'
    })
    // A heartbeat seen but never active: last seen is not activity and is never shown.
    await d('nivaro_partner_presence').insert({
      user_id: seed.CAT,
      is_online: false,
      is_idle: true,
      last_seen: ago(2),
      last_active: null,
      display_name: 'Cat Bolt'
    })
    const minutes = (at: string | null) => (Date.now() - Date.parse(at as string)) / 60_000
    try {
      const acme = await insights.orgInsights(seed.ORG_A, 7)
      const at = (id: string) => acme.people.find((p) => p.user_id === id)?.last_active ?? null
      // Ann: her newest row in Acme (the sign-in), never the heartbeat's time.
      expect(minutes(at(seed.ANN))).toBeGreaterThan(29)
      expect(minutes(at(seed.ANN))).toBeLessThan(31)
      // Bob: no heartbeat; his newest partner activity in Acme (14 minutes ago).
      expect(minutes(at(seed.BOB))).toBeGreaterThan(13)
      expect(minutes(at(seed.BOB))).toBeLessThan(15)
      // Mover: nothing in Acme yet; neither the Bolt row nor the Bolt-era heartbeat shows.
      expect(at(seed.MOVER)).toBeNull()

      // Mover signs in to Acme 10 minutes ago: that row counts; the older heartbeat still does not.
      await act(seed.ORG_A, seed.MOVER, 'sign_in', 10)
      const moved = await insights.orgInsights(seed.ORG_A, 7)
      const mo = moved.people.find((p) => p.user_id === seed.MOVER)?.last_active ?? null
      expect(minutes(mo)).toBeGreaterThan(9)
      expect(minutes(mo)).toBeLessThan(11)

      // Cat (Bolt): last seen 2 minutes ago is not activity; her Bolt comment (15 min) is.
      const bolt = await insights.orgInsights(seed.ORG_B, 7)
      const cat = minutes(bolt.people.find((p) => p.user_id === seed.CAT)?.last_active ?? null)
      expect(cat).toBeGreaterThan(14)
      expect(cat).toBeLessThan(16)

      // Rows older than the 90-day look-back are not read.
      await d('nivaro_partner_activity')
        .where({ org_id: seed.ORG_B, user_id: seed.CAT })
        .update({ created_at: ago(91 * 24 * 60) })
      const old = await insights.orgInsights(seed.ORG_B, 7)
      expect(old.people.find((p) => p.user_id === seed.CAT)?.last_active).toBeNull()
    } finally {
      await d('nivaro_partner_activity')
        .whereIn('action', ['sign_in'])
        .whereIn('user_id', [seed.ANN, seed.MOVER])
        .delete()
      await d('nivaro_partner_activity').where({ org_id: seed.ORG_B, user_id: seed.MOVER }).delete()
      await d('nivaro_partner_activity')
        .where({ org_id: seed.ORG_B, user_id: seed.CAT })
        .update({ created_at: ago(15) })
      await d('nivaro_partner_presence').whereIn('user_id', [seed.CAT, seed.MOVER]).delete()
    }
  })

  it('a person re-added to an organisation never shows time spent in another one', async () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000)
    const day = 24 * 60
    // MOVER acted in Acme 80 days ago, moved to Bolt and was active there yesterday, and is
    // now back in Acme (the seed's membership). The heartbeat, one row per person, says yesterday.
    await d('nivaro_partner_activity').insert([
      {
        org_id: seed.ORG_A,
        user_id: seed.MOVER,
        action: 'read',
        collection: 'quotes',
        item: '7',
        created_at: ago(80 * day)
      },
      {
        org_id: seed.ORG_B,
        user_id: seed.MOVER,
        action: 'read',
        collection: 'quotes',
        item: '8',
        created_at: ago(day)
      }
    ])
    await d('nivaro_partner_presence').insert({
      user_id: seed.MOVER,
      is_online: false,
      is_idle: false,
      last_seen: ago(day),
      last_active: ago(day),
      display_name: 'Mo Ver'
    })
    try {
      const acme = await insights.orgInsights(seed.ORG_A, 7)
      const mo = acme.people.find((p) => p.user_id === seed.MOVER)?.last_active ?? null
      // Acme shows its own row from 80 days ago, never Bolt's yesterday.
      const days = (Date.now() - Date.parse(mo as string)) / 86_400_000
      expect(days).toBeGreaterThan(79.9)
      expect(days).toBeLessThan(80.1)
    } finally {
      await d('nivaro_partner_activity').where({ user_id: seed.MOVER }).delete()
      await d('nivaro_partner_presence').where({ user_id: seed.MOVER }).delete()
    }
  })

  it("a person's address is answered to administrators only", async () => {
    const team = await insights.orgInsights(seed.ORG_A, 7)
    expect(team.people.some((p) => 'email' in p)).toBe(false)
    expect(JSON.stringify(team)).not.toContain('@acme.example')
    const admin = await insights.orgInsights(seed.ORG_A, 7, { emails: true })
    expect(admin.people.find((p) => p.user_id === seed.BOB)?.email).toBe('bob@acme.example')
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
