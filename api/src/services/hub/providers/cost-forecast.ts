import type { Knex } from 'knex'
import { db } from '../../../db/index.js'
import { chunkArray } from '../../db-batch.js'
import { COST_CENTERS, readChargeback } from '../placement/chargeback.js'
import {
  combineLines,
  DAY_MS,
  type GroupFigures,
  type LineFigures,
  lineForecast,
  monthBounds,
  pctOf,
  ymd
} from './cost-watch-math.js'
import { RUNRATE, SAMPLE_MS } from './costs-live.js'
import { listBudgets } from './estimate.js'
import { PROVIDER_COSTS } from './pricing/index.js'
import { CONNECTIONS, listResources } from './store.js'

/**
 * Hub cost watch (idea 16): the month-end forecast per app, environment, department / cost
 * centre, provider and connection (GET /api/hub/costs/forecast, the budget alerts, the app's cost
 * card and the weekly digest). Reads only: the run-rate (Task 44a) and the provider cost feed
 * (Task 34). Never calls a provider.
 *
 * One LINE per run-rate series (a managed resource or an environment's stack) and one per group of
 * billed rows the run-rate has no series for (unmanaged spend, rows mapped by tag only). Each line:
 *   billed     the feed's rows this month for that resource, through the connection's newest day B
 *   estimated  the run-rate accrual after B (the whole month so far when nothing is billed)
 *   rest       the newest run-rate × what is left of the month — what STILL RUNS. A billed-only
 *              line (a one-off charge, a monthly fee, an unmanaged or deleted resource) adds
 *              nothing: billed-to-date is never projected in a straight line (`notProjectedCents`).
 * with a basis (billed | mixed | estimate) and a confidence (cost-watch-math.ts). Groups are sums.
 * Billed rows in another currency than the rate card's are left out (`otherCurrencyRows`).
 */

export interface ForecastFilter {
  /** null = every app, shared and unassigned spend too (administrators). */
  appIds: number[] | null
  /**
   * false = an app owner's view: no by-account rows (connection names are for administrators,
   * as on the app page). Absent = everything (the Hub's own callers).
   */
  admin?: boolean
}

export interface ForecastRow extends GroupFigures {
  key: string
  label: string
  /** Only on per-app rows. */
  budgetCents?: number | null
  forecastPct?: number | null
  actualPct?: number | null
  /** byEnvironment rows: the environment's app. */
  appId?: number | null
}

export interface CostForecast {
  month: string
  currency: string
  /** How far the month is (0–100). */
  elapsedPct: number
  daysLeft: number
  sampledAt: string | null
  /** A run-rate sample under 30 minutes old (else the rest of the month counts nothing new). */
  fresh: boolean
  /** The newest billed day this month across the lines (null = nothing billed yet). */
  billedThrough: string | null
  totals: GroupFigures
  byApp: ForecastRow[]
  byEnvironment: ForecastRow[]
  byDepartment: ForecastRow[]
  byProvider: ForecastRow[]
  byConnection: ForecastRow[]
  otherCurrencyRows: number
  /** Billed this month with nothing running behind it: counted to date, not projected. */
  notProjectedCents: number
}

/** One line with what it belongs to. */
export interface ForecastLine extends LineFigures {
  kind: 'resource' | 'stack' | 'billed'
  app_id: number | null
  environment_id: number | null
  provider: string | null
  connection_id: number | null
  resource_id: number | null
  billedThrough: string | null
}

const num = (v: unknown) => Number(v) || 0
const at = (v: unknown): number => (v instanceof Date ? v : new Date(String(v))).getTime()
const dayOf = (v: unknown): string =>
  v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)

function scoped(q: Knex.QueryBuilder, f: ForecastFilter): Knex.QueryBuilder {
  if (f.appIds) q.whereIn('app_id', f.appIds.length ? f.appIds : [-1])
  return q
}

const seriesKey = (r: Record<string, unknown>) =>
  [r.kind, r.app_id, r.environment_id, r.provider, r.resource_id].map((x) => x ?? '').join('|')

interface Series {
  kind: 'resource' | 'stack'
  app_id: number | null
  environment_id: number | null
  provider: string | null
  resource_id: number | null
  mtdCents: number
  nowCents: number | null
  confidence: string | null
}

/** The run-rate series this month (month-to-date accrual + the newest figure when fresh). */
async function readSeries(
  f: ForecastFilter,
  now: Date
): Promise<{ series: Series[]; sampledAt: Date | null; fresh: boolean }> {
  const { start, ms } = monthBounds(now)
  const newest = (await scoped(db(RUNRATE), f)
    .where('sampled_at', '<=', now)
    .max({ at: 'sampled_at' })
    .first()) as { at: unknown } | undefined
  const sampledAt = newest?.at == null ? null : new Date(at(newest.at))
  const fresh = !!sampledAt && now.getTime() - sampledAt.getTime() <= 2 * SAMPLE_MS
  const sums = (await scoped(db(RUNRATE), f)
    .where('sampled_at', '>=', start)
    .where('sampled_at', '<=', now)
    .groupBy('kind', 'app_id', 'environment_id', 'provider', 'resource_id')
    .select('kind', 'app_id', 'environment_id', 'provider', 'resource_id')
    .sum({ s: 'monthly_cents' })) as Array<Record<string, unknown>>
  const out = new Map<string, Series>()
  const seriesOf = (r: Record<string, unknown>) => {
    const k = seriesKey(r)
    let s = out.get(k)
    if (!s) {
      s = {
        kind: r.kind === 'stack' ? 'stack' : 'resource',
        app_id: r.app_id == null ? null : Number(r.app_id),
        environment_id: r.environment_id == null ? null : Number(r.environment_id),
        provider: r.provider == null ? null : String(r.provider),
        resource_id: r.resource_id == null ? null : Number(r.resource_id),
        mtdCents: 0,
        nowCents: null,
        confidence: null
      }
      out.set(k, s)
    }
    return s
  }
  for (const r of sums) seriesOf(r).mtdCents = num(r.s) * (SAMPLE_MS / ms)
  if (sampledAt) {
    const rows = (await scoped(db(RUNRATE), f).where('sampled_at', sampledAt).select('*')) as Array<
      Record<string, unknown>
    >
    for (const r of rows) {
      const s = seriesOf(r)
      // A stale sample is "not running now": the rest of the month adds nothing.
      s.nowCents = fresh ? num(r.monthly_cents) : 0
      s.confidence = String(r.confidence)
    }
  }
  for (const s of out.values()) if (s.nowCents == null) s.nowCents = 0
  return { series: [...out.values()], sampledAt, fresh }
}

interface BilledGroup {
  connection_id: number
  provider: string
  app_id: number | null
  resource_id: number | null
  cents: number
  through: string
}

/** The feed's rows this month in the rate card's currency, grouped; and the other-currency count. */
async function readBilled(
  f: ForecastFilter,
  now: Date,
  currency: string
): Promise<{ groups: BilledGroup[]; throughByConn: Map<number, string>; otherRows: number }> {
  const empty = { groups: [], throughByConn: new Map<number, string>(), otherRows: 0 }
  try {
    if (!(await db.schema.hasTable(PROVIDER_COSTS))) return empty
    const { start } = monthBounds(now)
    const from = ymd(start)
    const to = ymd(now)
    const base = () =>
      scoped(db(PROVIDER_COSTS), f).where('date', '>=', from).where('date', '<=', to)
    const rows = (await base()
      .where('currency', currency)
      .groupBy('connection_id', 'provider', 'app_id', 'resource_id')
      .select('connection_id', 'provider', 'app_id', 'resource_id')
      .sum({ s: 'amount_cents' })
      .max({ d: 'date' })) as Array<Record<string, unknown>>
    const other = (await base().whereNot('currency', currency).count({ n: '*' }).first()) as
      | { n: unknown }
      | undefined
    const throughByConn = new Map<number, string>()
    const groups = rows.map((r) => {
      const g: BilledGroup = {
        connection_id: Number(r.connection_id),
        provider: String(r.provider),
        app_id: r.app_id == null ? null : Number(r.app_id),
        resource_id: r.resource_id == null ? null : Number(r.resource_id),
        cents: Math.round(num(r.s)),
        through: dayOf(r.d)
      }
      const prev = throughByConn.get(g.connection_id)
      if (!prev || g.through > prev) throughByConn.set(g.connection_id, g.through)
      return g
    })
    return { groups, throughByConn, otherRows: num(other?.n) }
  } catch {
    return empty
  }
}

/** The run-rate accrual this month through the end of each connection's billed day, per resource. */
async function accrualThroughBilled(
  resourcesByConn: Map<number, number[]>,
  throughByConn: Map<number, string>,
  now: Date
): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  const { start, ms } = monthBounds(now)
  for (const [conn, ids] of resourcesByConn) {
    const through = throughByConn.get(conn)
    if (!through || !ids.length) continue
    const until = new Date(
      Math.min(new Date(`${through}T00:00:00Z`).getTime() + DAY_MS, now.getTime() + 1)
    )
    for (const chunk of chunkArray(ids, 500)) {
      const rows = (await db(RUNRATE)
        .whereIn('resource_id', chunk)
        .where('kind', 'resource')
        .where('sampled_at', '>=', start)
        .where('sampled_at', '<', until)
        .groupBy('resource_id')
        .select('resource_id')
        .sum({ s: 'monthly_cents' })) as Array<Record<string, unknown>>
      for (const r of rows) out.set(Number(r.resource_id), num(r.s) * (SAMPLE_MS / ms))
    }
  }
  return out
}

/** Every line of the month for the filter (the forecast's building blocks). */
export async function forecastLines(
  f: ForecastFilter,
  now: Date
): Promise<{
  lines: ForecastLine[]
  currency: string
  sampledAt: Date | null
  fresh: boolean
  otherRows: number
}> {
  const { currency } = await readChargeback()
  const { series, sampledAt, fresh } = await readSeries(f, now)
  const billed = await readBilled(f, now, currency)
  const resourceIds = [
    ...new Set(
      [...series.map((s) => s.resource_id), ...billed.groups.map((g) => g.resource_id)].filter(
        (x): x is number => x != null
      )
    )
  ]
  const resources = new Map(
    (resourceIds.length ? await listResources({ ids: resourceIds, includeDeleted: true }) : []).map(
      (r) => [r.id, r]
    )
  )
  // Billed rows per resource (any app id the feed gave it): those resources' lines are billed.
  const billedByResource = new Map<number, { cents: number; through: string; conn: number }>()
  for (const g of billed.groups) {
    if (g.resource_id == null) continue
    const prev = billedByResource.get(g.resource_id)
    billedByResource.set(g.resource_id, {
      cents: (prev?.cents ?? 0) + g.cents,
      through: prev && prev.through > g.through ? prev.through : g.through,
      conn: g.connection_id
    })
  }
  const seriesResources = new Set(
    series.filter((s) => s.resource_id != null).map((s) => s.resource_id as number)
  )
  const resourcesByConn = new Map<number, number[]>()
  for (const id of seriesResources) {
    const b = billedByResource.get(id)
    if (!b) continue
    resourcesByConn.set(b.conn, [...(resourcesByConn.get(b.conn) ?? []), id])
  }
  const through = await accrualThroughBilled(resourcesByConn, billed.throughByConn, now)

  const lines: ForecastLine[] = []
  for (const s of series) {
    const res = s.resource_id != null ? resources.get(s.resource_id) : undefined
    const b = s.resource_id != null ? billedByResource.get(s.resource_id) : undefined
    const connThrough = b ? (billed.throughByConn.get(b.conn) ?? b.through) : null
    const fig = lineForecast(
      {
        hasBilled: !!b,
        billedCents: b?.cents ?? 0,
        billedThrough: connThrough,
        estimateMtdCents: s.mtdCents,
        estimateThroughBilledCents: s.resource_id != null ? (through.get(s.resource_id) ?? 0) : 0,
        nowMonthlyCents: s.nowCents ?? 0,
        rateConfidence: s.confidence
      },
      now
    )
    lines.push({
      ...fig,
      kind: s.kind,
      app_id: s.app_id,
      environment_id: s.environment_id,
      provider: s.kind === 'stack' ? null : s.provider,
      connection_id: res?.connection_id ?? null,
      resource_id: s.resource_id,
      billedThrough: connThrough
    })
  }
  // Billed spend the run-rate has no series for: its own line, month to date only (rest 0).
  for (const g of billed.groups) {
    if (g.resource_id != null && seriesResources.has(g.resource_id)) continue
    const res = g.resource_id != null ? resources.get(g.resource_id) : undefined
    const connThrough = billed.throughByConn.get(g.connection_id) ?? g.through
    const fig = lineForecast(
      {
        hasBilled: true,
        billedCents: g.cents,
        billedThrough: connThrough,
        estimateMtdCents: 0,
        estimateThroughBilledCents: 0,
        nowMonthlyCents: null,
        rateConfidence: null
      },
      now
    )
    lines.push({
      ...fig,
      kind: 'billed',
      app_id: g.app_id ?? res?.app_id ?? null,
      environment_id: res?.environment_id ?? null,
      provider: g.provider,
      connection_id: g.connection_id,
      resource_id: g.resource_id,
      billedThrough: connThrough
    })
  }
  return { lines, currency, sampledAt, fresh, otherRows: billed.otherRows }
}

function rollup(
  lines: ForecastLine[],
  keyOf: (l: ForecastLine) => string,
  labelOf: (key: string, l: ForecastLine) => string,
  extra?: (key: string, row: ForecastRow, first: ForecastLine) => void
): ForecastRow[] {
  const groups = new Map<string, ForecastLine[]>()
  for (const l of lines) {
    const k = keyOf(l)
    groups.set(k, [...(groups.get(k) ?? []), l])
  }
  const out: ForecastRow[] = []
  for (const [key, ls] of groups) {
    const row: ForecastRow = { key, label: labelOf(key, ls[0]), ...combineLines(ls) }
    extra?.(key, row, ls[0])
    out.push(row)
  }
  return out.sort((a, b) => b.forecastCents - a.forecastCents || a.label.localeCompare(b.label))
}

const NO_DEPARTMENT = 'No department'

/** The month-end forecast for the filter (GET /costs/forecast). */
export async function costForecast(f: ForecastFilter, now = new Date()): Promise<CostForecast> {
  const { lines, currency, sampledAt, fresh, otherRows } = await forecastLines(f, now)
  const { start, end, ms } = monthBounds(now)
  const appIds = [...new Set(lines.map((l) => l.app_id).filter((x): x is number => x != null))]
  const budgetApps = f.appIds ?? null
  const budgets = new Map(
    (await listBudgets())
      .filter((b) => budgetApps == null || budgetApps.includes(b.app_id))
      .map((b) => [b.app_id, b.monthly_cents])
  )
  const allApps = [...new Set([...appIds, ...budgets.keys()])]
  const apps = new Map<number, string>()
  const envs = new Map<number, string>()
  const departments = new Map<number, string>()
  if (allApps.length) {
    for (const chunk of chunkArray(allApps, 500)) {
      for (const a of (await db('nivaro_hub_apps')
        .whereIn('id', chunk)
        .select('id', 'key', 'name')) as Array<Record<string, unknown>>)
        apps.set(Number(a.id), String(a.name || a.key))
      for (const e of (await db('nivaro_hub_environments')
        .whereIn('app_id', chunk)
        .select('id', 'key')) as Array<Record<string, unknown>>)
        envs.set(Number(e.id), String(e.key))
      try {
        for (const c of (await db(COST_CENTERS)
          .whereIn('app_id', chunk)
          .select('app_id', 'department', 'cost_center')) as Array<Record<string, unknown>>) {
          const dep = [c.department, c.cost_center]
            .filter((x) => x != null && String(x).trim())
            .map((x) => String(x).trim())
            .join(' · ')
          if (dep) departments.set(Number(c.app_id), dep)
        }
      } catch {
        /* behind migration 580: every app has no department */
      }
    }
  }
  const connIds = [
    ...new Set(lines.map((l) => l.connection_id).filter((x): x is number => x != null))
  ]
  const connections = new Map<number, string>()
  if (connIds.length)
    for (const c of (await db(CONNECTIONS)
      .whereIn('id', connIds)
      .select('id', 'name', 'provider')) as Array<Record<string, unknown>>)
      connections.set(Number(c.id), String(c.name || c.provider))

  const appLabel = (id: number | null) =>
    id == null ? 'Not tied to an app' : (apps.get(id) ?? `App ${id}`)
  const byApp = rollup(
    lines,
    (l) => String(l.app_id ?? ''),
    (_k, l) => appLabel(l.app_id),
    (_k, row, l) => {
      const b = l.app_id != null ? (budgets.get(l.app_id) ?? 0) : 0
      row.budgetCents = b > 0 ? b : null
      row.forecastPct = pctOf(row.forecastCents, b)
      row.actualPct = pctOf(row.monthToDateCents, b)
    }
  )
  // An app with a budget and nothing priced yet still has a row (0 of its budget).
  for (const [appId, b] of budgets) {
    if (b <= 0 || byApp.some((r) => r.key === String(appId))) continue
    byApp.push({
      key: String(appId),
      label: appLabel(appId),
      ...combineLines([]),
      basis: 'estimate',
      budgetCents: b,
      forecastPct: 0,
      actualPct: 0
    })
  }
  const byEnvironment = rollup(
    lines,
    (l) => `${l.app_id ?? ''}|${l.environment_id ?? ''}`,
    (_k, l) =>
      `${appLabel(l.app_id)} · ${l.environment_id == null ? 'no environment' : (envs.get(l.environment_id) ?? `environment ${l.environment_id}`)}`,
    (_k, row, l) => {
      row.appId = l.app_id
    }
  )
  const byDepartment = rollup(
    lines,
    (l) => (l.app_id == null ? '~none' : (departments.get(l.app_id) ?? '').toLowerCase()),
    (_k, l) =>
      l.app_id == null ? 'Not tied to an app' : (departments.get(l.app_id) ?? NO_DEPARTMENT)
  )
  const byProvider = rollup(
    lines,
    (l) => (l.kind === 'stack' ? 'hub-stack' : (l.provider ?? 'other')),
    (k) => k
  )
  const byConnection =
    f.admin === false
      ? []
      : rollup(
          lines,
          (l) => String(l.connection_id ?? (l.kind === 'stack' ? 'hub-stack' : '')),
          (k, l) =>
            l.connection_id != null
              ? (connections.get(l.connection_id) ?? `Connection ${l.connection_id}`)
              : k === 'hub-stack'
                ? 'Hub hosting'
                : 'No connection'
        )
  const billedDays = lines.map((l) => l.billedThrough).filter((x): x is string => !!x)
  return {
    month: ymd(start).slice(0, 7),
    currency,
    elapsedPct: Math.round(Math.min(1, Math.max(0, (now.getTime() - start.getTime()) / ms)) * 100),
    daysLeft: Math.max(0, Math.ceil((end.getTime() - now.getTime()) / DAY_MS)),
    sampledAt: sampledAt ? sampledAt.toISOString() : null,
    fresh,
    billedThrough: billedDays.length ? (billedDays.sort().at(-1) ?? null) : null,
    totals: combineLines(lines),
    byApp: byApp.sort(
      (a, b) => b.forecastCents - a.forecastCents || a.label.localeCompare(b.label)
    ),
    byEnvironment,
    byDepartment,
    byProvider,
    byConnection,
    otherCurrencyRows: otherRows,
    notProjectedCents: lines
      .filter((l) => l.restUncounted)
      .reduce((n, l) => n + l.monthToDateCents, 0)
  }
}
