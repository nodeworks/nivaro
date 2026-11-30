import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub cost watch (idea 16) against real SQLite rows: the month-end forecast blending what the
// provider feed billed with the run-rate (basis, confidence, every dimension, owner scope), the
// budget alerts (thresholds, forecast + actual, once per threshold per month, the on-call page at
// the top only when the budget says so, the notify routes) and the daily anomaly run (billed and
// estimated series, drivers, continuation, dismiss / snooze / end, one notice per app).

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db, migrationsDir: '/nowhere' }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
const notices: Array<{ to: string[]; subject: string; message: string; path: string }> = []
vi.mock('../../../services/hub/notify-events.js', () => ({
  deliverHubNotice: vi.fn(
    async (to: string[], n: { subject: string; message: string; path: string }) => {
      notices.push({ to, subject: n.subject, message: n.message, path: n.path })
      return to.length
    }
  ),
  hubEventRecipients: vi.fn(async (appId: number) => [`owner-${appId}`, 'admin']),
  hubAdminRecipients: vi.fn(async () => ['admin'])
}))
const sent: Array<{ event: string; payload: Record<string, unknown> }> = []
vi.mock('../../../services/hub/providers/notify.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/providers/notify.js')>()),
  notifyHub: vi.fn(async (event: string, payload: Record<string, unknown>) => {
    sent.push({ event, payload })
    return []
  })
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const store = await import('../../../services/hub/providers/store.js')
const est = await import('../../../services/hub/providers/estimate.js')
const costsLive = await import('../../../services/hub/providers/costs-live.js')
const { costForecast } = await import('../../../services/hub/providers/cost-forecast.js')
const alerts = await import('../../../services/hub/providers/cost-budget-alerts.js')
const anomalies = await import('../../../services/hub/providers/cost-anomalies.js')
const notify = await import('../../../services/hub/providers/notify.js')
const cb = await import('../../../services/hub/placement/chargeback.js')
const F = await import('./hub-costs-fake.js')

import { join } from 'node:path'
import type {
  AnomalyNotice,
  BudgetPage,
  OverBudgetNotice
} from '../../../services/hub/providers/estimate.js'

const NOW = new Date('2026-11-20T12:00:00Z')
const RATES = {
  cpu_core_month: 10,
  memory_gb_month: 2,
  storage_gb_month: 0.5,
  database_gb_month: 1,
  environment_month: 5
}
/** A monthly figure whose one 15-minute sample accrues exactly 1,000 cents in November. */
const PER_SAMPLE_1000 = 2_880_000

let shop: number
let blog: number
let shopDev: number
let shopProd: number
let conn: number
let rds: number
let box: number

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  process.env.HUB = 'on'
  await F.migrate(db)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of ['584_hub_provider_bindings', '586_hub_provider_costs'])
    await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  shop = Number((await db('nivaro_hub_apps').insert({ key: 'shop', name: 'Shop' }))[0])
  blog = Number((await db('nivaro_hub_apps').insert({ key: 'blog', name: 'Blog' }))[0])
  shopDev = Number(
    (
      await db('nivaro_hub_environments').insert({
        app_id: shop,
        key: 'dev',
        position: 0,
        base_url: 'https://dev.example.com'
      })
    )[0]
  )
  shopProd = Number(
    (
      await db('nivaro_hub_environments').insert({
        app_id: shop,
        key: 'production',
        position: 1,
        base_url: 'https://shop.example.com'
      })
    )[0]
  )
  conn = (
    await store.createConnection({ provider: 'fake', name: 'AWS main', config: {}, secrets: {} })
  ).id
  const res = async (name: string, appId: number | null, envId: number | null) =>
    Number(
      (
        await db('nivaro_hub_resources').insert({
          connection_id: conn,
          provider: 'fake',
          type: 'fake.box',
          external_id: `ext-${name}`,
          name,
          scope: appId == null ? 'shared' : 'app',
          app_id: appId,
          environment_id: envId
        })
      )[0]
    )
  rds = await res('nvr-east-db', shop, shopDev)
  box = await res('box-1', shop, shopProd)
  await cb.writeChargeback({ currency: 'USD', rates: RATES, window_days: 30 })
  await db('nivaro_hub_app_cost_centers').insert({
    app_id: shop,
    department: 'Retail',
    cost_center: 'CC-12'
  })
})

afterAll(async () => {
  delete process.env.HUB
  await db.destroy()
})

beforeEach(async () => {
  est.resetCostsLiveForTest()
  est.configureCostsLive({ now: () => NOW })
  notices.length = 0
  sent.length = 0
  for (const t of [
    'nivaro_hub_cost_runrate',
    'nivaro_hub_cost_budgets',
    'nivaro_hub_cost_alerts',
    'nivaro_hub_cost_anomalies',
    'nivaro_hub_provider_costs',
    'nivaro_hub_resource_changes',
    'nivaro_hub_notify_routes'
  ])
    await db(t).del()
})

const rr = (
  at: Date,
  monthly: number,
  o: {
    kind?: 'resource' | 'stack'
    app?: number | null
    env?: number | null
    res?: number | null
  } = {}
) => ({
  sampled_at: at,
  app_id: o.app === undefined ? shop : o.app,
  environment_id: o.env === undefined ? shopDev : o.env,
  provider: (o.kind ?? 'resource') === 'stack' ? null : 'fake',
  resource_id: (o.kind ?? 'resource') === 'stack' ? null : (o.res ?? rds),
  kind: o.kind ?? 'resource',
  monthly_cents: monthly,
  basis: (o.kind ?? 'resource') === 'stack' ? 'rate_card' : 'price_list',
  confidence: (o.kind ?? 'resource') === 'stack' ? 'exact' : 'list_price'
})

const bill = (
  date: string,
  cents: number,
  o: { app?: number | null; res?: number | null; service?: string; currency?: string } = {}
) => ({
  connection_id: conn,
  provider: 'fake',
  date,
  app_id: o.app === undefined ? shop : o.app,
  resource_id: o.res === undefined ? rds : o.res,
  service: o.service ?? '',
  record_type: 'usage',
  amount_cents: cents,
  currency: o.currency ?? 'USD',
  source: o.res === null ? 'tag' : 'resource'
})

/** The month's figures the forecast and alert tests share. */
async function seedMonth() {
  // The database: three samples (one before the billed day ends, two after), 1,000 ¢ each.
  await db('nivaro_hub_cost_runrate').insert([
    rr(new Date('2026-11-17T12:00:00Z'), PER_SAMPLE_1000),
    rr(new Date('2026-11-19T06:00:00Z'), PER_SAMPLE_1000),
    rr(NOW, PER_SAMPLE_1000),
    // The production stack: one fresh sample (300 ¢ accrued).
    rr(NOW, 864_000, { kind: 'stack', env: shopProd })
  ])
  await db('nivaro_hub_provider_costs').insert([
    bill('2026-11-17', 1_500, { service: 'AmazonRDS' }),
    bill('2026-11-18', 1_500, { service: 'AmazonRDS' }),
    // Blog: tag-mapped spend the run-rate has no series for.
    bill('2026-11-05', 10_000, { app: blog, res: null }),
    // Unassigned spend and a row in another currency.
    bill('2026-11-05', 700, { app: null, res: null }),
    bill('2026-11-06', 900, { app: null, res: null, currency: 'EUR' })
  ])
}

describe('month-end forecast', () => {
  it('billed through the provider’s last day, the estimate after it, the run-rate for the rest', async () => {
    await seedMonth()
    await est.writeBudget(shop, { monthly_cents: 1_000_000, auto_approve_under_cents: null }, null)
    const f = await costForecast({ appIds: null }, NOW)
    expect(f).toMatchObject({
      month: '2026-11',
      currency: 'USD',
      elapsedPct: 65,
      daysLeft: 11,
      fresh: true,
      billedThrough: '2026-11-18',
      otherCurrencyRows: 1
    })
    const left = 10.5 / 30
    // Database line: billed 3,000 through Nov 18 + 2,000 estimated after + the rest.
    const dbRest = Math.round(PER_SAMPLE_1000 * left)
    const stackRest = Math.round(864_000 * left)
    const shopRow = f.byApp.find((r) => r.key === String(shop))
    expect(shopRow).toMatchObject({
      label: 'Shop',
      billedCents: 3_000,
      estimatedCents: 2_000 + 300,
      monthToDateCents: 5_300,
      forecastCents: 5_000 + dbRest + 300 + stackRest,
      basis: 'mixed',
      budgetCents: 1_000_000
    })
    expect(shopRow?.forecastPct).toBe(Math.round(((5_300 + dbRest + stackRest) / 1_000_000) * 100))
    expect(shopRow?.actualPct).toBe(1)
    // Blog: 10,000 billed by tag with nothing running behind it → counted, never repeated.
    expect(f.byApp.find((r) => r.key === String(blog))).toMatchObject({
      monthToDateCents: 10_000,
      restCents: 0,
      forecastCents: 10_000,
      basis: 'billed',
      confidence: 'medium'
    })
    expect(f.byApp.find((r) => r.key === '')).toMatchObject({
      label: 'Not tied to an app',
      monthToDateCents: 700
    })
    // Every dimension.
    expect(f.byEnvironment.map((r) => r.label).sort()).toEqual(
      [
        'Blog · no environment',
        'Not tied to an app · no environment',
        'Shop · dev',
        'Shop · production'
      ].sort()
    )
    expect(f.byDepartment.find((r) => r.label === 'Retail · CC-12')?.monthToDateCents).toBe(5_300)
    expect(f.byDepartment.find((r) => r.label === 'No department')?.monthToDateCents).toBe(10_000)
    expect(f.byProvider.map((r) => r.key).sort()).toEqual(['fake', 'hub-stack'])
    expect(f.byConnection.find((r) => r.label === 'AWS main')?.billedCents).toBe(13_700)
    expect(f.byConnection.find((r) => r.label === 'Hub hosting')?.confidence).toBe('high')
    expect(f.totals.monthToDateCents).toBe(5_300 + 10_000 + 700)
    // Billed with nothing running behind it: counted to date, never repeated.
    expect(f.notProjectedCents).toBe(10_000 + 700)

    // An owner's view: their app only — no other app, no unassigned spend, no other currency.
    const mine = await costForecast({ appIds: [shop], admin: false }, NOW)
    // Account (connection) names are for administrators only.
    expect(mine.byConnection).toEqual([])
    expect(mine.byApp.map((r) => r.key)).toEqual([String(shop)])
    expect(mine.otherCurrencyRows).toBe(0)
    expect(mine.totals.monthToDateCents).toBe(5_300)
  })

  it('a stale run-rate adds nothing for the rest of the month', async () => {
    await db('nivaro_hub_cost_runrate').insert(
      rr(new Date('2026-11-19T00:00:00Z'), PER_SAMPLE_1000)
    )
    const f = await costForecast({ appIds: [shop] }, NOW)
    expect(f.fresh).toBe(false)
    expect(f.totals).toMatchObject({ monthToDateCents: 1_000, restCents: 0, forecastCents: 1_000 })
  })
})

describe('budget alerts', () => {
  const seen: OverBudgetNotice[] = []
  const pages: BudgetPage[] = []
  beforeEach(() => {
    seen.length = 0
    pages.length = 0
    est.configureCostsLive({
      notifyOverBudget: async (n) => {
        seen.push(n)
      },
      pageOverBudget: async (p) => {
        pages.push(p)
        return { page_id: 77 }
      }
    })
  })

  it('once per threshold per month; the top threshold pages only when the budget says so', async () => {
    await seedMonth()
    // Forecast ≈ 1.31 M ¢: 131 % of 1 M. Month so far 5,300 ¢.
    await est.writeBudget(
      shop,
      {
        monthly_cents: 1_000_000,
        auto_approve_under_cents: null,
        alerts: 'both',
        thresholds: [80, 100, 120],
        page_on_top: true
      },
      null
    )
    expect(await costsLive.checkBudgets(NOW)).toBe(1)
    expect(seen).toMatchObject([{ appId: shop, pct: 120, kind: 'forecast', top: true }])
    expect(pages).toHaveLength(1)
    expect(pages[0].subject).toBe('Shop: the forecast passed 120% of its budget')
    const rows = await alerts.listSentAlerts([shop], '2026-11')
    expect(rows.map((r) => [r.kind, r.pct, r.paged]).sort()).toEqual([
      ['forecast', 100, false],
      ['forecast', 120, true],
      ['forecast', 80, false]
    ])
    expect(rows.find((r) => r.pct === 120)?.page_id).toBe(77)
    // The budget remembers the last check (the strip and the app card read it).
    const b = await est.readBudget(shop)
    expect(b).toMatchObject({ alerts: 'both', thresholds: [80, 100, 120], page_on_top: true })
    expect(b?.forecast_pct).toBeGreaterThanOrEqual(120)
    expect(b?.actual_pct).toBe(1)
    expect(b?.checked_at).toBe(NOW.toISOString())
    // A second tick: nothing new.
    expect(await costsLive.checkBudgets(NOW)).toBe(0)

    // Actual spend crosses 80 % of a smaller budget: the actual alert, no page (not the top).
    await est.writeBudget(shop, { monthly_cents: 6_000, auto_approve_under_cents: null }, null)
    seen.length = 0
    pages.length = 0
    expect(await costsLive.checkBudgets(NOW)).toBe(1)
    expect(seen).toMatchObject([{ kind: 'actual', pct: 80, top: false, actualCents: 5_300 }])
    expect(pages).toHaveLength(0)

    // Turned off: nothing more, the status still kept.
    await est.writeBudget(
      shop,
      { monthly_cents: 1_000, auto_approve_under_cents: null, alerts: 'off' },
      null
    )
    seen.length = 0
    expect(await costsLive.checkBudgets(NOW)).toBe(0)
    expect((await est.readBudget(shop))?.actual_pct).toBe(530)
  })

  it('without page_on_top the top threshold is a notice only; the default goes to the routes', async () => {
    await seedMonth()
    await est.writeBudget(shop, { monthly_cents: 1_000_000, auto_approve_under_cents: null }, null)
    est.configureCostsLive({ notifyOverBudget: null })
    expect(await costsLive.checkBudgets(NOW)).toBe(1)
    expect(pages).toHaveLength(0)
    expect(notices).toMatchObject([
      {
        to: [`owner-${shop}`, 'admin'],
        subject: 'Shop: forecast at 100% of its budget',
        path: `/hub/costs?app=${shop}`
      }
    ])
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      event: 'cost.over_budget',
      payload: { appId: shop, severity: 'critical', dedupKey: `cost:${shop}:2026-11:100` }
    })
  })

  it('a one-off charge or a deleted resource never pushes the forecast over a budget', async () => {
    // Day 15 of the month. A $300 one-off charge on Nov 1 (tag-mapped, nothing runs behind it)
    // and a database that ran Nov 1–3 and was deleted: billed $90, its last sample on Nov 3.
    const day15 = new Date('2026-11-15T12:00:00Z')
    est.configureCostsLive({ now: () => day15 })
    await db('nivaro_hub_provider_costs').insert([
      bill('2026-11-01', 30_000, { res: null, service: 'Support plan' }),
      bill('2026-11-01', 3_000, { service: 'RDS' }),
      bill('2026-11-02', 3_000, { service: 'RDS' }),
      bill('2026-11-03', 3_000, { service: 'RDS' }),
      // The account's feed reports through Nov 14 (other spend), so the database is "billed through".
      bill('2026-11-14', 0, { app: null, res: null })
    ])
    await db('nivaro_hub_cost_runrate').insert([
      rr(new Date('2026-11-02T12:00:00Z'), PER_SAMPLE_1000),
      rr(new Date('2026-11-03T12:00:00Z'), PER_SAMPLE_1000)
    ])
    await est.writeBudget(
      shop,
      {
        monthly_cents: 50_000,
        auto_approve_under_cents: null,
        alerts: 'both',
        thresholds: [80, 100, 120],
        page_on_top: true
      },
      null
    )
    const f = await costForecast({ appIds: [shop] }, day15)
    const row = f.byApp.find((r) => r.key === String(shop))
    // $300 + $90 billed, nothing projected: 78 % of $500, under every threshold.
    expect(row).toMatchObject({ monthToDateCents: 39_000, restCents: 0, forecastCents: 39_000 })
    expect(await costsLive.checkBudgets(day15)).toBe(0)
    expect(seen).toEqual([])
    expect(pages).toEqual([])
    expect((await est.readBudget(shop))?.forecast_pct).toBe(78)
  })

  it('on-call is paged once per app and month across forecast and spent', async () => {
    await seedMonth()
    // Both kinds pass 100 % of a $40 budget at once: two notices, one page.
    await est.writeBudget(
      shop,
      {
        monthly_cents: 4_000,
        auto_approve_under_cents: null,
        alerts: 'both',
        thresholds: [100],
        page_on_top: true
      },
      null
    )
    expect(await costsLive.checkBudgets(NOW)).toBe(2)
    expect(seen.map((n) => n.kind).sort()).toEqual(['actual', 'forecast'])
    expect(pages).toHaveLength(1)
    expect((await alerts.listSentAlerts([shop], '2026-11')).filter((r) => r.paged)).toHaveLength(1)
  })

  it('a threshold claimed by 585 is never sent again', async () => {
    await seedMonth()
    await est.writeBudget(shop, { monthly_cents: 1_000_000, auto_approve_under_cents: null }, null)
    await db('nivaro_hub_cost_alerts').insert({
      app_id: shop,
      month: '2026-11',
      kind: 'forecast',
      pct: 100
    })
    expect(await costsLive.checkBudgets(NOW)).toBe(0)
    // 80 % is claimed quietly (a lower threshold after a higher one).
    expect((await alerts.listSentAlerts([shop], '2026-11')).map((r) => r.pct).sort()).toEqual([
      100, 80
    ])
  })
})

describe('anomalies', () => {
  const told: AnomalyNotice[] = []
  // The run at 07:00 on Nov 19 judges Nov 18.
  const RUN = new Date('2026-11-19T07:00:00Z')
  beforeEach(() => {
    told.length = 0
    est.configureCostsLive({
      now: () => RUN,
      notifyAnomalies: async (n) => {
        told.push(n)
      }
    })
  })

  /** 48 samples a day (enough for a figure) of one series, cents a day = monthly / 30. */
  async function dailyRunRate(
    from: string,
    to: string,
    centsADay: (day: string) => number,
    o: Parameters<typeof rr>[2] = {}
  ) {
    const rows = []
    for (
      let d = new Date(`${from}T00:00:00Z`);
      d <= new Date(`${to}T00:00:00Z`);
      d = new Date(d.getTime() + 86_400_000)
    ) {
      const day = d.toISOString().slice(0, 10)
      for (let i = 0; i < 48; i++)
        rows.push(rr(new Date(d.getTime() + i * 30 * 60_000), centsADay(day) * 30, o))
    }
    for (let i = 0; i < rows.length; i += 200)
      await db('nivaro_hub_cost_runrate').insert(rows.slice(i, i + 200))
  }

  it('flags a billed spike with its service and the Hub change behind it, and the app with it', async () => {
    // The database is billed: storage 8 $ + instance 2 $ a day, then storage jumps on Nov 18.
    const bills = []
    for (let i = 4; i <= 18; i++) {
      const day = `2026-11-${String(i).padStart(2, '0')}`
      bills.push(bill(day, day === '2026-11-18' ? 5_000 : 800, { service: 'RDS storage' }))
      bills.push(bill(day, 200, { service: 'RDS instance' }))
    }
    await db('nivaro_hub_provider_costs').insert(bills)
    // The box is estimated: steady $3 a day, never flags (the floor).
    await dailyRunRate('2026-11-04', '2026-11-18', (d) => (d === '2026-11-18' ? 600 : 300), {
      res: box,
      env: shopProd
    })
    // A Hub change grew the storage on Nov 18.
    await db('nivaro_hub_resource_changes').insert({
      connection_id: conn,
      app_id: shop,
      status: 'applied',
      plan: JSON.stringify({
        ops: [{ reason: 'Allocated storage 100 GB → 220 GB' }],
        resourceIds: [rds]
      }),
      finished_at: new Date('2026-11-18T09:00:00Z')
    })
    const r = await anomalies.runCostWatch(RUN)
    expect(r).toMatchObject({ day: '2026-11-18', flagged: 2, notices: 1 })
    const list = await anomalies.listAnomalies({ appIds: null })
    const db1 = list.find((a) => a.subject_key === `resource:${rds}`)
    expect(db1).toMatchObject({
      scope: 'resource',
      app_id: shop,
      kind: 'spike',
      basis: 'billed',
      day: '2026-11-18',
      first_day: '2026-11-18',
      day_cents: 5_200,
      baseline_cents: 1_000,
      change_pct: 420,
      status: 'open'
    })
    expect(db1?.explanation).toBe(
      'fake.box nvr-east-db up 420% on Wednesday 18 November (about $52.00 a day, usually $10.00): most of it is RDS storage (+$42.00 a day); after a Hub change on Wednesday 18 November: Allocated storage 100 GB → 220 GB'
    )
    const app = list.find((a) => a.subject_key === `app:${shop}`)
    expect(app).toMatchObject({ basis: 'mixed', label: 'Shop' })
    expect(app?.explanation).toContain('most of it from fake.box nvr-east-db (+$42.00 a day)')
    // One notice for the app, its own anomaly first.
    expect(told).toHaveLength(1)
    expect(told[0]).toMatchObject({ appId: shop, appName: 'Shop' })
    expect(told[0].anomalies.map((a) => a.id)).toEqual([app?.id, db1?.id])
    expect((await anomalies.readAnomaly(db1?.id ?? 0))?.notified_at).toBe(RUN.toISOString())
    // The same run again: nothing new, nobody told twice.
    told.length = 0
    expect(await anomalies.runCostWatch(RUN)).toMatchObject({ flagged: 0, updated: 0, notices: 0 })
    expect(told).toHaveLength(0)
    // Owners see their own apps only.
    expect(await anomalies.listAnomalies({ appIds: [blog] })).toEqual([])
  })

  it('dismiss keeps a continuing spike quiet; a doubled day reopens it; snooze skips; normal ends', async () => {
    const steady = (d: string) => (d >= '2026-11-18' ? 4_000 : 1_000)
    await dailyRunRate('2026-11-04', '2026-11-18', steady)
    await anomalies.runCostWatch(RUN)
    const first = (await anomalies.listAnomalies({ appIds: [shop] })).find(
      (a) => a.subject_key === `resource:${rds}`
    )
    expect(first).toMatchObject({ basis: 'estimate', kind: 'spike', day_cents: 4_000 })
    expect(first?.explanation).toContain('no Hub change explains it')
    expect(anomalies.checkDecision('dismiss', {})).toBe('Say why in a short note.')
    expect(anomalies.checkDecision('snooze', { note: 'x', days: 0 })).toMatch(/1–90/)
    const d = await anomalies.decideAnomaly(
      first?.id ?? 0,
      { action: 'dismiss', note: 'Storage migration, expected' },
      'AAAAAAAA-0000-4000-8000-000000000001',
      RUN
    )
    expect(d).toMatchObject({ status: 'dismissed', note: 'Storage migration, expected' })
    await expect(
      anomalies.decideAnomaly(first?.id ?? 0, { action: 'dismiss', note: 'again' }, null)
    ).rejects.toMatchObject({ code: 'ALREADY', status: 409 })

    // Nov 19 the same: the dismissed one continues quietly.
    await dailyRunRate('2026-11-19', '2026-11-19', () => 4_200)
    told.length = 0
    const day2 = new Date('2026-11-20T07:00:00Z')
    await anomalies.runCostWatch(day2)
    const after = await anomalies.readAnomaly(first?.id ?? 0)
    expect(after).toMatchObject({ status: 'dismissed', day: '2026-11-19', day_cents: 4_200 })
    expect(told.flatMap((t) => t.anomalies.map((a) => a.id))).not.toContain(first?.id)

    // Nov 20 doubles: reopened, people told again.
    await dailyRunRate('2026-11-20', '2026-11-20', () => 9_000)
    told.length = 0
    await anomalies.runCostWatch(new Date('2026-11-21T07:00:00Z'))
    expect(await anomalies.readAnomaly(first?.id ?? 0)).toMatchObject({
      status: 'open',
      day_cents: 9_000
    })
    expect(told.flatMap((t) => t.anomalies.map((a) => a.id))).toContain(first?.id)

    // Snoozed for a week: the next spike day is skipped.
    await anomalies.decideAnomaly(
      first?.id ?? 0,
      { action: 'snooze', note: 'Known, finance agreed', days: 7 },
      null,
      new Date('2026-11-21T08:00:00Z')
    )
    await dailyRunRate('2026-11-21', '2026-11-21', () => 20_000)
    await anomalies.runCostWatch(new Date('2026-11-22T07:00:00Z'))
    expect(await anomalies.readAnomaly(first?.id ?? 0)).toMatchObject({
      status: 'snoozed',
      day: '2026-11-20'
    })

    // The app's own anomaly ends once its day is back to normal.
    const app = (await anomalies.listAnomalies({ appIds: [shop], status: 'all' })).find(
      (a) => a.subject_key === `app:${shop}`
    )
    await db('nivaro_hub_cost_anomalies').where({ id: app?.id }).update({ status: 'open' })
    await db('nivaro_hub_cost_runrate')
      .where('sampled_at', '>=', new Date('2026-11-22T00:00:00Z'))
      .del()
    await dailyRunRate('2026-11-22', '2026-11-22', () => 1_000)
    await anomalies.runCostWatch(new Date('2026-11-23T07:00:00Z'))
    expect((await anomalies.readAnomaly(app?.id ?? 0))?.status).toBe('ended')
  })

  it('new spend on a shared resource tells administrators only', async () => {
    const shared = Number(
      (
        await db('nivaro_hub_resources').insert({
          connection_id: conn,
          provider: 'fake',
          type: 'fake.box',
          external_id: 'ext-nat',
          name: 'nat-gateway',
          scope: 'shared'
        })
      )[0]
    )
    await dailyRunRate('2026-11-18', '2026-11-18', () => 2_500, {
      res: shared,
      app: null,
      env: null
    })
    est.configureCostsLive({ notifyAnomalies: null })
    const r = await anomalies.runCostWatch(RUN)
    expect(r.flagged).toBe(1)
    expect(notices).toMatchObject([
      {
        to: ['admin'],
        subject: 'Shared spend: unusual cost',
        path: '/hub/costs#anomalies'
      }
    ])
    expect(notices[0].message).toBe(
      'fake.box nat-gateway: new spend on Wednesday 18 November, about $25.00 a day.'
    )
    await vi.waitFor(() => expect(sent.some((s) => s.event === 'cost.anomaly')).toBe(true))
    expect(sent.find((s) => s.event === 'cost.anomaly')?.payload).toMatchObject({
      appId: null,
      severity: 'warning'
    })
    expect(await anomalies.listAnomalies({ appIds: [shop] })).toEqual([])
    await db('nivaro_hub_resources').where({ id: shared }).del()
  })

  it('an expired snooze on a normal day ends; entries nobody can judge for a week end; two deciders conflict', async () => {
    await dailyRunRate('2026-11-04', '2026-11-18', () => 1_000)
    const row = (over: Record<string, unknown>) => ({
      scope: 'resource',
      app_id: shop,
      label: 'x',
      kind: 'spike',
      basis: 'estimate',
      day_cents: 5_000,
      baseline_cents: 1_000,
      explanation: 'x',
      ...over
    })
    const [snoozed] = await db('nivaro_hub_cost_anomalies').insert(
      row({
        subject_key: `resource:${rds}`,
        first_day: '2026-11-08',
        day: '2026-11-09',
        status: 'snoozed',
        snoozed_until: new Date('2026-11-16T00:00:00Z')
      })
    )
    // A resource whose feed stopped: never judged now, its open entry is two weeks old.
    const [stale] = await db('nivaro_hub_cost_anomalies').insert(
      row({
        subject_key: 'resource:9999',
        first_day: '2026-11-03',
        day: '2026-11-04',
        status: 'open'
      })
    )
    // A recent open one of an unjudged subject stays open.
    const [recent] = await db('nivaro_hub_cost_anomalies').insert(
      row({
        subject_key: 'resource:9998',
        first_day: '2026-11-15',
        day: '2026-11-16',
        status: 'open'
      })
    )
    const r = await anomalies.runCostWatch(RUN)
    expect(r.ended).toBe(2)
    expect((await anomalies.readAnomaly(Number(snoozed)))?.status).toBe('ended')
    expect((await anomalies.readAnomaly(Number(stale)))?.status).toBe('ended')
    expect((await anomalies.readAnomaly(Number(recent)))?.status).toBe('open')
    // Two people dismiss at once: one wins, the other answers 409 CHANGED and the first note stays.
    const both = await Promise.allSettled([
      anomalies.decideAnomaly(Number(recent), { action: 'dismiss', note: 'first' }, null),
      anomalies.decideAnomaly(Number(recent), { action: 'dismiss', note: 'second' }, null)
    ])
    expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    const lost = both.find((x) => x.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason).toMatchObject({ status: 409 })
    const won = both.find((x) => x.status === 'fulfilled') as PromiseFulfilledResult<{
      note: string
    }>
    expect((await anomalies.readAnomaly(Number(recent)))?.note).toBe(won.value.note)
    expect(anomalies.checkDecision('snooze', { note: 'x', days: 30 }, 14)).toMatch(
      /1–14 \(a Hub administrator can snooze longer\)/
    )
  })

  it('cost.anomaly is a notify-route event', async () => {
    expect(notify.HUB_NOTIFY_EVENTS).toContain('cost.anomaly')
    expect(notify.NOTIFY_EVENT_LABELS['cost.anomaly']).toBe('Unusual cost')
    await db('nivaro_hub_notify_routes').insert([
      {
        name: 'costs',
        scope: 'app',
        app_id: shop,
        events: JSON.stringify(['cost.anomaly']),
        resource_id: rds,
        enabled: true
      },
      {
        name: 'deploys',
        scope: 'hub',
        events: JSON.stringify(['deploy.failed']),
        resource_id: rds,
        enabled: true
      }
    ])
    expect((await notify.routesFor('cost.anomaly', shop)).map((r) => r.name)).toEqual(['costs'])
    expect(await notify.routesFor('cost.anomaly', blog)).toEqual([])
  })
})
