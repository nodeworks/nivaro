import { api } from '@/lib/api'

/**
 * Live costs and estimates (Task 44c, over the routes of Task 44a): the estimate shape every
 * figure carries, the live run-rate answer, budgets and the Hub-wide auto-approve limit. Amounts
 * are cents. Every figure is an estimate at list price and says so; Billed is the providers' own
 * bills (the cost feed), shown beside it with the gap.
 */

export type CostBasis = 'price_list' | 'plan_price' | 'rate_card' | 'usage' | 'free'
export type CostConfidence = 'exact' | 'list_price' | 'usage_varies' | 'unknown'
export type CostLineKind = 'base' | 'transfer' | 'tax' | 'discount'
export type CostLineSource =
  | 'price_list'
  | 'plan_price'
  | 'measured'
  | 'assumed'
  | 'learned_from_bill'
  | 'admin_rate'

export interface CostLine {
  label: string
  qty: number
  unit: string
  unitCents: number
  monthlyCents: number
  kind: CostLineKind
  source: CostLineSource
}

export interface CostEstimate {
  currency: string
  monthlyCents: number
  oneTimeCents: number
  yearlyCents: number
  basis: CostBasis
  confidence: CostConfidence
  lines: CostLine[]
  priceAsOf: string | null
  note?: string
}

export interface EstimateTraffic {
  egressGbMonth: number
  source: 'form' | 'measured'
}

/** POST /providers/estimate: the figure (after the change), what it costs now, the traffic used. */
export interface ProviderEstimate extends CostEstimate {
  before: CostEstimate | null
  deltaMonthlyCents: number
  traffic: EstimateTraffic | null
}

export interface ProviderEstimateBody {
  connection_id: number
  type?: string
  desired?: Record<string, unknown>
  resource_id?: number
  app_id?: number
  environment_id?: number
  /** Absent = the Hub's measured figure (or none). */
  egress_gb_month?: number
  delete?: boolean
}

export interface BeforeAfter {
  before: CostEstimate | null
  after: CostEstimate | null
  deltaMonthlyCents: number
}

export interface PlanCostTotal {
  deltaMonthlyCents: number
  oneTimeCents: number
  yearlyCents: number
  unknownOps: number
  checkedAt: string
}

export interface OpCost {
  before: CostEstimate | null
  after: CostEstimate | null
  deltaMonthlyCents: number
}

export interface CreateEstimateEnv {
  key: string
  stack: CostEstimate | null
  providers: Array<{
    connection_id: number
    type: string
    estimate: CostEstimate | null
    error?: string
  }>
  monthlyCents: number
  unknown: number
}

export interface CreateEstimate {
  currency: string
  monthlyCents: number
  oneTimeCents: number
  unknown: number
  environments: CreateEstimateEnv[]
  note?: string
}

export interface LiveSeries {
  kind: 'resource' | 'stack'
  app_id: number | null
  environment_id: number | null
  provider: string | null
  resource_id: number | null
  nowCents: number
  monthToDateCents: number
  basis: string | null
  confidence: string | null
}

export interface LiveCosts {
  currency: string
  sampledAt: string | null
  nowCents: number
  monthToDateCents: number
  forecastCents: number
  month: string
  /** null = no provider cost feed yet ("No bill yet"). */
  billed: { throughDate: string | null; monthToDateCents: number } | null
  gapCents: number | null
  byApp: Array<{
    app_id: number
    nowCents: number
    monthToDateCents: number
    forecastCents: number
  }>
  byProvider: Array<{ provider: string; nowCents: number; monthToDateCents: number }>
  series: LiveSeries[]
}

export interface CostBudget {
  app_id: number
  monthly_cents: number
  /** null = the Hub-wide limit applies. */
  auto_approve_under_cents: number | null
  last_alert_month: string | null
  last_alert_pct: number | null
  updated_by: string | null
  updated_at: string | null
  /** Cost watch: which alerts this budget sends (forecast by default). */
  alerts?: BudgetAlerts
  /** Percentages of the budget that alert, ascending (80, 100 by default). */
  thresholds?: number[]
  /** Page on-call at the highest threshold. */
  page_on_top?: boolean
  forecast_pct?: number | null
  actual_pct?: number | null
  checked_at?: string | null
}

export type BudgetAlerts = 'off' | 'forecast' | 'actual' | 'both'

export interface BudgetBody {
  monthly_cents: number
  auto_approve_under_cents: number | null
  alerts?: BudgetAlerts
  thresholds?: number[]
  page_on_top?: boolean
}

// ─── Cost watch: forecast, anomalies, alerts sent ───────────────────────────

export type ForecastBasis = 'billed' | 'mixed' | 'estimate'
export type ForecastConfidence = 'high' | 'medium' | 'low'

export interface ForecastFigures {
  billedCents: number
  estimatedCents: number
  monthToDateCents: number
  restCents: number
  forecastCents: number
  basis: ForecastBasis
  confidence: ForecastConfidence
}

export interface ForecastRow extends ForecastFigures {
  key: string
  label: string
  budgetCents?: number | null
  forecastPct?: number | null
  actualPct?: number | null
  appId?: number | null
}

export interface CostForecast {
  month: string
  currency: string
  elapsedPct: number
  daysLeft: number
  sampledAt: string | null
  fresh: boolean
  billedThrough: string | null
  totals: ForecastFigures
  byApp: ForecastRow[]
  byEnvironment: ForecastRow[]
  byDepartment: ForecastRow[]
  byProvider: ForecastRow[]
  byConnection: ForecastRow[]
  otherCurrencyRows: number
  /** Billed this month with nothing running behind it: counted to date, never projected. */
  notProjectedCents?: number
}

export type AnomalyStatus = 'open' | 'dismissed' | 'snoozed' | 'ended'

export interface CostAnomaly {
  id: number
  subject_key: string
  scope: 'resource' | 'app'
  app_id: number | null
  environment_id: number | null
  resource_id: number | null
  label: string
  first_day: string
  day: string
  kind: 'spike' | 'new_spend'
  basis: 'billed' | 'estimate' | 'mixed'
  day_cents: number
  baseline_cents: number
  change_pct: number | null
  currency: string
  explanation: string
  status: AnomalyStatus
  snoozed_until: string | null
  note: string | null
  decided_by: string | null
  decided_at: string | null
}

export interface SentAlert {
  id: number
  app_id: number
  month: string
  kind: 'forecast' | 'actual'
  pct: number
  value_cents: number
  budget_cents: number
  currency: string
  paged: boolean
  sent_at: string | null
}

export interface CostWatchRun {
  day: string
  subjects: number
  flagged: number
  updated: number
  reopened: number
  ended: number
  notices: number
}

export interface CostSettings {
  cost_auto_approve_under_cents: number
}

// ─── Query keys (every one starts with `hub`: live Hub updates refresh them) ──

export const costKeys = {
  all: ['hub-costs'] as const,
  live: (appId: number | null, envId: number | null = null) =>
    ['hub-costs', 'live', appId, envId] as const,
  budget: (appId: number) => ['hub-costs', 'budget', appId] as const,
  settings: () => ['hub-costs', 'settings'] as const,
  estimate: (what: string, body: unknown) => ['hub-costs', 'estimate', what, body] as const,
  forecast: (appId: number | null) => ['hub-costs', 'forecast', appId] as const,
  anomalies: (appId: number | null, status: string) =>
    ['hub-costs', 'anomalies', appId, status] as const,
  alerts: (appId: number | null) => ['hub-costs', 'alerts', appId] as const
}

const data = <T>(r: { data: { data: T } }) => r.data.data

export const fetchLiveCosts = (appId: number | null, envId: number | null = null) => {
  const q = new URLSearchParams()
  if (appId != null) q.set('app_id', String(appId))
  if (envId != null) q.set('environment_id', String(envId))
  const s = q.toString()
  return api.get<{ data: LiveCosts }>(`/hub/costs/live${s ? `?${s}` : ''}`).then(data)
}

export const fetchBudget = (appId: number) =>
  api.get<{ data: CostBudget }>(`/hub/apps/${appId}/cost-budget`).then(data)

export const saveBudget = (appId: number, body: BudgetBody) =>
  api.put<{ data: CostBudget }>(`/hub/apps/${appId}/cost-budget`, body).then(data)

const appQuery = (appId: number | null, extra: Record<string, string> = {}) => {
  const q = new URLSearchParams(extra)
  if (appId != null) q.set('app_id', String(appId))
  const s = q.toString()
  return s ? `?${s}` : ''
}

export const fetchForecast = (appId: number | null) =>
  api.get<{ data: CostForecast }>(`/hub/costs/forecast${appQuery(appId)}`).then(data)

export const fetchAnomalies = (appId: number | null, status = 'active') =>
  api
    .get<{ data: CostAnomaly[] }>(
      `/hub/costs/anomalies${appQuery(appId, status === 'active' ? {} : { status })}`
    )
    .then(data)

export const fetchSentAlerts = (appId: number | null) =>
  api.get<{ data: SentAlert[] }>(`/hub/costs/alerts${appQuery(appId)}`).then(data)

export const decideAnomaly = (
  id: number,
  action: 'dismiss' | 'snooze' | 'reopen',
  body: { note?: string; days?: number }
) => api.post<{ data: CostAnomaly }>(`/hub/costs/anomalies/${id}/${action}`, body).then(data)

export const checkAnomaliesNow = () =>
  api.post<{ data: CostWatchRun }>('/hub/costs/anomalies/check', {}).then(data)

export const BASIS_WORDS: Record<ForecastBasis, { label: string; hint: string }> = {
  billed: { label: 'Billed', hint: 'What the provider billed so far this month.' },
  mixed: {
    label: 'Billed + estimate',
    hint: 'Billed through the provider’s last reported day, the Hub’s estimate since.'
  },
  estimate: { label: 'Estimate', hint: 'The Hub’s own estimate; no bill reported yet.' }
}

export const CONFIDENCE_WORDS: Record<ForecastConfidence, string> = {
  high: 'Mostly billed, or priced exactly, and the month is well under way.',
  medium: 'Rests on list prices, usage that varies, or an average of the billed days.',
  low: 'Little to go on yet: early in the month, or nothing prices it.'
}

export const fetchCostSettings = () =>
  api.get<{ data: CostSettings }>('/hub/costs/settings').then(data)

export const saveCostSettings = (body: CostSettings) =>
  api.put<{ data: CostSettings }>('/hub/costs/settings', body).then(data)

export const estimateProvider = (body: ProviderEstimateBody, signal?: AbortSignal) =>
  api.post<{ data: ProviderEstimate }>('/hub/providers/estimate', body, { signal }).then(data)

export const estimateStack = (
  envId: number,
  body: { size?: string; replicas?: Record<string, number> },
  signal?: AbortSignal
) =>
  api
    .post<{ data: BeforeAfter }>(`/hub/environments/${envId}/stack/estimate`, body, { signal })
    .then(data)

export const estimateCreate = (body: unknown, signal?: AbortSignal) =>
  api.post<{ data: CreateEstimate }>('/hub/apps/create/estimate', body, { signal }).then(data)

// ─── Words ───────────────────────────────────────────────────────────────────

/** An amount in cents, in the estimate's currency ("$48.20"). */
export function cents(n: number, currency = 'USD'): string {
  const v = (Number.isFinite(n) ? n : 0) / 100
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(v)
  } catch {
    return `${v.toFixed(2)} ${currency}`
  }
}

/** A unit price in cents, keeping small prices readable ("$0.0104"). */
export function unitPrice(n: number, currency = 'USD'): string {
  const v = (Number.isFinite(n) ? n : 0) / 100
  const digits = v !== 0 && Math.abs(v) < 1 ? 4 : 2
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: digits
    }).format(v)
  } catch {
    return `${v.toFixed(digits)} ${currency}`
  }
}

/** "+$3.20" / "−$3.20" / "$0.00": a monthly difference. */
export function signedCents(n: number, currency = 'USD'): string {
  if (!n) return cents(0, currency)
  return `${n > 0 ? '+' : '−'}${cents(Math.abs(n), currency)}`
}

/** Monthly cents as an hourly figure (730 hours a month, the price lists' month). */
export const hourly = (monthlyCents: number, currency = 'USD') =>
  unitPrice(monthlyCents / 730, currency)

export const BASIS_COPY: Record<CostBasis, { label: string; hint: string }> = {
  price_list: { label: 'List price', hint: 'The provider’s published price list.' },
  plan_price: {
    label: 'Plan price',
    hint: 'The plan the account is on; the provider bills the account, not each resource.'
  },
  rate_card: { label: 'Hub rates', hint: 'The rates a Hub administrator set under Costs.' },
  usage: { label: 'Plus usage', hint: 'Priced by what it uses; the figure is the base only.' },
  free: { label: 'Free', hint: 'The provider does not charge for this.' }
}

export const SOURCE_COPY: Record<CostLineSource, string> = {
  price_list: 'price list',
  plan_price: 'plan price',
  measured: 'measured',
  assumed: 'assumed',
  learned_from_bill: 'from your bills',
  admin_rate: 'rate set by an administrator'
}

/** Where the traffic figure on a form came from. */
export function trafficWords(t: EstimateTraffic | null | undefined, typed: boolean): string {
  if (typed) return 'you entered'
  if (!t || !(t.egressGbMonth > 0)) return 'none assumed'
  return t.source === 'measured' ? 'measured' : 'you entered'
}

/** "Prices as of Nov 26" (the price's own date). */
export function asOfWords(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso)
  if (!Number.isFinite(d.getTime())) return null
  return `prices as of ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getUTCFullYear() === new Date().getUTCFullYear() ? undefined : 'numeric' })}`
}

/** A figure the screens can draw (an older Hub, or an unexpected answer, reads as no estimate). */
export const isEstimate = (e: unknown): e is CostEstimate =>
  !!e &&
  typeof e === 'object' &&
  typeof (e as CostEstimate).monthlyCents === 'number' &&
  typeof (e as CostEstimate).currency === 'string' &&
  Array.isArray((e as CostEstimate).lines)

export const isUnknown = (e: CostEstimate | null | undefined): boolean =>
  !isEstimate(e) || e.confidence === 'unknown'

/**
 * The plain sentences under a figure: what it leaves out (no transfer, tax or discount line) and
 * the estimate's own note. Never claims a line that is not there.
 */
export function caveats(e: CostEstimate): string[] {
  if (e.confidence === 'unknown') return e.note ? [e.note] : []
  const has = (k: CostLineKind) => e.lines.some((l) => l.kind === k)
  const out: string[] = []
  if (e.basis === 'free') {
    if (e.note) out.push(e.note)
    return out
  }
  if (!has('transfer') && !/transfer/i.test(e.note ?? '')) out.push('No data transfer counted.')
  if (!has('tax') && !/tax not included/i.test(e.note ?? '')) out.push('Tax not included.')
  if (!has('discount')) out.push('Credits and discounts not counted.')
  if (e.note) out.push(e.note)
  return out
}

/** The secret values of a form payload replaced by "set": an estimate never sends a secret. */
export function withoutSecrets(
  fields: Array<{ key: string; kind: string; fields?: unknown; items?: unknown }>,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const f = fields.find((x) => x.key === k)
    out[k] = f ? scrub(f, v) : v
  }
  return out
}

type SpecLike = { key: string; kind: string; fields?: unknown; items?: unknown }

function scrub(f: SpecLike, v: unknown): unknown {
  if (f.kind === 'secret') return v != null && v !== '' ? true : null
  if (f.kind === 'object' && v && typeof v === 'object' && !Array.isArray(v))
    return withoutSecrets((f.fields as SpecLike[] | undefined) ?? [], v as Record<string, unknown>)
  if (f.kind === 'list' && Array.isArray(v) && f.items)
    return v.map((x) => scrub(f.items as SpecLike, x))
  return v
}
