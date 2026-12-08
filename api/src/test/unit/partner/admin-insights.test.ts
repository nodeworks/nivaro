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
const trailWords = await import('../../../services/partner/trail-words.js')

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

  it('trail rows read as plain sentences: one sign-in, who was invited, never codes or JSON', async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000)
    await d('nivaro_partner_activity').insert([
      {
        org_id: seed.ORG_A,
        user_id: seed.ANN,
        action: 'sign_in',
        detail: JSON.stringify({ method: 'email' }),
        created_at: at(3)
      },
      {
        org_id: seed.ORG_A,
        user_id: seed.ANN,
        action: 'invite',
        detail: null,
        created_at: at(2)
      },
      {
        org_id: seed.ORG_A,
        user_id: seed.ANN,
        action: 'team_change',
        detail: JSON.stringify({ kind: 'admin_on', member: seed.BOB }),
        created_at: at(1.5)
      }
    ])
    await d('nivaro_partner_invites').insert({
      org_id: seed.ORG_A,
      email: 'new.person@acme.example',
      code_hash: 'h-trail-words',
      expires_at: at(-600),
      invited_by: seed.ANN,
      created_at: at(2.01)
    })
    await d('nivaro_activity').insert([
      // The same sign-in from the activity log: folded into the partner row.
      { action: 'login', user: seed.ANN, timestamp: at(3.02), comment: '{"method":"email"}' },
      {
        action: 'totp_enabled',
        user: seed.ANN,
        timestamp: at(1),
        comment: 'partner authenticator'
      },
      {
        action: 'efp-ops:vendor-portal-view',
        user: seed.BOB,
        timestamp: at(0.5),
        collection: 'vendor_bids',
        item: '2',
        comment: 'Vendor portal: Acme opened the bid'
      },
      {
        action: 'efp-ops:vendor-portal-question',
        user: seed.BOB,
        timestamp: at(0.4),
        collection: 'vendor_bids',
        item: '2',
        comment: '{"q":1}'
      }
    ])
    trailWords.registerTrailLabels('efp-ops', { 'vendor-portal-view': 'opened {record}' })
    try {
      const rows = await insights.partnerTrail(seed.WS, { org: seed.ORG_A, limit: 50 })
      const said = rows.map((r) => `${r.user_name} ${r.summary}${r.text ? ` | ${r.text}` : ''}`)
      expect(said.slice(0, 6)).toEqual([
        // A label nobody registered: its own words, never the JSON comment.
        'Bob vendor portal question · Vendor bid #2',
        'Bob opened Vendor bid #2',
        'Ann Acme turned on an authenticator app',
        'Ann Acme made Bob an organisation admin',
        'Ann Acme invited new.person@acme.example',
        'Ann Acme signed in with an emailed code'
      ])
      expect(rows.filter((r) => r.user_id === seed.ANN && /sign/.test(r.summary))).toHaveLength(1)
      const all = JSON.stringify(rows.map((r) => [r.summary, r.text]))
      expect(all).not.toMatch(/\{|efp-ops|totp_enabled|vendor_bids|partner authenticator/)
    } finally {
      trailWords._resetTrailLabels()
      await d('nivaro_partner_activity')
        .whereIn('action', ['sign_in', 'invite', 'team_change'])
        .delete()
      await d('nivaro_partner_invites').where({ code_hash: 'h-trail-words' }).delete()
      await d('nivaro_activity')
        .whereIn('action', [
          'login',
          'totp_enabled',
          'efp-ops:vendor-portal-view',
          'efp-ops:vendor-portal-question'
        ])
        .where('user', '<>', seed.CAT)
        .delete()
    }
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

  it('a page the sign-in fold shortened still says where the next one starts', async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000)
    await d('nivaro_partner_activity').insert({
      org_id: seed.ORG_A,
      user_id: seed.ANN,
      action: 'sign_in',
      detail: JSON.stringify({ method: 'email' }),
      created_at: at(1)
    })
    // Three activity-log logins of that one sign-in; with a page of 2 the third sits on page 2.
    await d('nivaro_activity').insert(
      [1.01, 1.02, 1.03].map((m) => ({ action: 'login', user: seed.ANN, timestamp: at(m) }))
    )
    try {
      const opts = { org: seed.ORG_A, user: seed.ANN, limit: 2 }
      const one = await insights.partnerTrailPage(seed.WS, opts)
      expect(one.rows.map((r) => r.action)).toEqual(['sign_in'])
      expect(one.next_before).not.toBeNull()
      const said: string[] = one.rows.map((r) => r.summary)
      let next = one.next_before
      for (let i = 0; next && i < 5; i++) {
        const page = await insights.partnerTrailPage(seed.WS, { ...opts, before: new Date(next) })
        said.push(...page.rows.map((r) => r.summary))
        next = page.next_before
      }
      // One sign-in (the login on page 2 folds into the sign-in above the seam), then the older
      // 'update' the short page used to hide.
      expect(said.filter((w) => /sign/.test(w))).toHaveLength(1)
      expect(said).toContain('changed Quote #7')
      expect(next).toBeNull()
    } finally {
      await d('nivaro_partner_activity').where({ action: 'sign_in', user_id: seed.ANN }).delete()
      await d('nivaro_activity').where({ action: 'login', user: seed.ANN }).delete()
    }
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
