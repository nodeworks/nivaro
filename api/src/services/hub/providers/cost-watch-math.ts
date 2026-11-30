/**
 * Hub cost watch (idea 16): the pure math behind the month-end forecast, the daily anomaly rule
 * and the budget thresholds. No database, no clock: every function takes what it needs, so the
 * rules are tested on their own (hub-cost-watch-math.test.ts). Design:
 * docs/superpowers/specs/2026-11-30-hubx-costs-design.md
 */

export const DAY_MS = 86_400_000

// ── Days and months (UTC) ──

export const ymd = (d: Date): string => d.toISOString().slice(0, 10)

export function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`)
}

export function addDays(day: string, n: number): string {
  return ymd(new Date(dayStart(day).getTime() + n * DAY_MS))
}

export function daysInMonthOf(day: string): number {
  const d = dayStart(day)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
}

export function monthBounds(now: Date): { start: Date; end: Date; ms: number } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { start, end, ms: end.getTime() - start.getTime() }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
]

/** "Tuesday 24 November" (UTC, English: the Hub's notices are written in English). */
export function dayWords(day: string): string {
  const d = dayStart(day)
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

/** "$12.40" for USD, "12.40 EUR" otherwise (plain, no locale: notices and the digest). */
export function money(cents: number, currency = 'USD'): string {
  const n = (Math.abs(cents) / 100).toFixed(2)
  const sign = cents < 0 ? '-' : ''
  return currency === 'USD' ? `${sign}$${n}` : `${sign}${n} ${currency}`
}

// ── Forecast ──

export type ForecastBasis = 'billed' | 'mixed' | 'estimate'
export type ForecastConfidence = 'high' | 'medium' | 'low'

export interface LineInput {
  /** The feed reported this line this month (a $0 bill is still a bill). */
  hasBilled: boolean
  /** What the feed billed this month, through `billedThrough`. */
  billedCents: number
  /** The connection's newest billed day this month (YYYY-MM-DD), or null. */
  billedThrough: string | null
  /** The run-rate accrual this month up to now (0 without a run-rate series). */
  estimateMtdCents: number
  /** The run-rate accrual this month through the end of `billedThrough`. */
  estimateThroughBilledCents: number
  /** The newest run-rate (cents a month); null = no run-rate series (billed spend only). */
  nowMonthlyCents: number | null
  /** The run-rate's own confidence (exact | list_price | usage_varies | unknown). */
  rateConfidence: string | null
}

export interface LineFigures {
  billedCents: number
  estimatedCents: number
  monthToDateCents: number
  restCents: number
  forecastCents: number
  basis: ForecastBasis
  confidence: ForecastConfidence
  /** The rest of the month came from the billed days' average, not a run-rate. */
  extrapolated: boolean
}

const LEVELS: ForecastConfidence[] = ['low', 'medium', 'high']

/**
 * How sure the forecast is: high when most of the month so far is billed (or the run-rate is an
 * exact rate card) and the month is a quarter gone; medium when it rests mostly on list prices,
 * usage that varies or an extrapolation; low when nothing prices it or the month just began.
 */
export function forecastConfidence(i: {
  elapsed: number
  billedShare: number
  rate: string | null
  extrapolated: boolean
}): ForecastConfidence {
  if (i.rate === 'unknown' && i.billedShare <= 0) return 'low'
  let level = 2
  if (i.billedShare < 0.5 && i.rate !== 'exact') level = 1
  if (i.rate === 'usage_varies' || i.extrapolated) level = Math.min(level, 1)
  if (i.elapsed < 0.1) level = Math.min(level, i.billedShare > 0 ? 1 : 0)
  else if (i.elapsed < 0.25) level = Math.min(level, 1)
  return LEVELS[level]
}

/** One line's month: billed through B, the run-rate after it, the run-rate for the rest. */
export function lineForecast(i: LineInput, now: Date): LineFigures {
  const { start, end, ms } = monthBounds(now)
  const elapsed = Math.min(1, Math.max(0, (now.getTime() - start.getTime()) / ms))
  const left = Math.max(0, end.getTime() - now.getTime()) / ms
  const billed = i.hasBilled ? Math.round(i.billedCents) : 0
  let estimated: number
  let rest: number
  let extrapolated = false
  if (i.nowMonthlyCents == null) {
    // Billed spend with no run-rate: its daily average over the billed days, for the days after.
    estimated = 0
    const through = i.billedThrough ? dayStart(i.billedThrough).getTime() + DAY_MS : null
    const billedDays = through ? (through - start.getTime()) / DAY_MS : 0
    const daysAfter = through ? Math.max(0, (end.getTime() - through) / DAY_MS) : 0
    rest = billedDays > 0 ? Math.max(0, Math.round((billed / billedDays) * daysAfter)) : 0
    extrapolated = rest > 0
  } else {
    estimated =
      i.hasBilled && i.billedThrough
        ? Math.max(0, Math.round(i.estimateMtdCents - i.estimateThroughBilledCents))
        : Math.round(i.estimateMtdCents)
    rest = Math.max(0, Math.round(i.nowMonthlyCents * left))
  }
  const mtd = billed + estimated
  const basis: ForecastBasis = i.hasBilled ? (estimated > 0 ? 'mixed' : 'billed') : 'estimate'
  const billedShare = i.hasBilled ? (mtd > 0 ? Math.max(0, billed) / mtd : 1) : 0
  return {
    billedCents: billed,
    estimatedCents: estimated,
    monthToDateCents: mtd,
    restCents: rest,
    forecastCents: mtd + rest,
    basis,
    confidence: forecastConfidence({
      elapsed,
      billedShare,
      rate: i.nowMonthlyCents == null ? null : i.rateConfidence,
      extrapolated
    }),
    extrapolated
  }
}

export interface GroupFigures {
  billedCents: number
  estimatedCents: number
  monthToDateCents: number
  restCents: number
  forecastCents: number
  basis: ForecastBasis
  confidence: ForecastConfidence
}

/**
 * Lines summed: basis billed / estimate when every line agrees, else mixed; confidence the lowest
 * among the lines carrying at least a fifth of the forecast (all lines when the total is 0).
 */
export function combineLines(lines: readonly LineFigures[]): GroupFigures {
  const sum = (f: (l: LineFigures) => number) => lines.reduce((n, l) => n + f(l), 0)
  const forecast = sum((l) => l.forecastCents)
  const bases = new Set(lines.map((l) => l.basis))
  const basis: ForecastBasis =
    bases.size === 1 ? (lines[0]?.basis ?? 'estimate') : bases.size === 0 ? 'estimate' : 'mixed'
  const weighty = forecast > 0 ? lines.filter((l) => l.forecastCents >= forecast * 0.2) : [...lines]
  const confidence: ForecastConfidence = weighty.length
    ? LEVELS[Math.min(...weighty.map((l) => LEVELS.indexOf(l.confidence)))]
    : 'low'
  return {
    billedCents: sum((l) => l.billedCents),
    estimatedCents: sum((l) => l.estimatedCents),
    monthToDateCents: sum((l) => l.monthToDateCents),
    restCents: sum((l) => l.restCents),
    forecastCents: forecast,
    basis,
    confidence
  }
}

// ── Anomalies ──

/** A day must be at least this much above its baseline to flag ($5 a day). */
export const ANOMALY_FLOOR_CENTS = 500
/** A spike is at least this many times the baseline. */
export const SPIKE_RATIO = 1.5
/** Under this baseline a day's spend is "new spend", not a spike ($1 a day). */
export const NEW_SPEND_BASELINE_CENTS = 100
/** How far back "since" walks. */
export const SINCE_MAX_DAYS = 6

export type AnomalyKind = 'spike' | 'new_spend'

export interface Verdict {
  kind: AnomalyKind
  day: string
  dayCents: number
  baselineCents: number
  /** The 7-day mean (days with a figure). */
  weekCents: number
  /** The same weekday one and two weeks back (null = neither has a figure). */
  weekdayCents: number | null
  changeCents: number
  /** null for new spend (no baseline to compare with). */
  changePct: number | null
  /** The first day of the run of days above (YYYY-MM-DD). */
  since: string
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : 0)

/**
 * The anomaly rule for one day of one subject. `values` maps YYYY-MM-DD → cents; a missing day
 * has no figure (never zero). Baseline = the higher of the 7-day mean and the same-weekday mean,
 * so a weekly peak does not flag. A day under the floor above its baseline never flags.
 */
export function judgeDay(values: ReadonlyMap<string, number>, day: string): Verdict | null {
  const value = values.get(day)
  if (value == null) return null
  const week: number[] = []
  for (let k = 1; k <= 7; k++) {
    const v = values.get(addDays(day, -k))
    if (v != null) week.push(v)
  }
  const same = [7, 14]
    .map((k) => values.get(addDays(day, -k)))
    .filter((v): v is number => v != null)
  const weekCents = Math.round(mean(week))
  const weekdayCents = same.length ? Math.round(mean(same)) : null
  const baseline = Math.max(weekCents, weekdayCents ?? 0)
  const change = value - baseline
  if (change < ANOMALY_FLOOR_CENTS) return null
  let kind: AnomalyKind
  if (baseline < NEW_SPEND_BASELINE_CENTS) kind = 'new_spend'
  else if (value >= baseline * SPIKE_RATIO) kind = 'spike'
  else return null
  const above = (v: number | undefined) =>
    v != null &&
    v - baseline >= ANOMALY_FLOOR_CENTS &&
    (kind === 'new_spend' || v >= baseline * SPIKE_RATIO)
  let since = day
  for (let k = 1; k <= SINCE_MAX_DAYS; k++) {
    const d = addDays(day, -k)
    if (!above(values.get(d))) break
    since = d
  }
  return {
    kind,
    day,
    dayCents: Math.round(value),
    baselineCents: baseline,
    weekCents,
    weekdayCents,
    changeCents: Math.round(change),
    changePct: kind === 'spike' && baseline > 0 ? Math.round((change / baseline) * 100) : null,
    since
  }
}

/** The headline of an anomaly ("RDS nvr-east-db up 340% since Tuesday 24 November …"). */
export function anomalyHeadline(label: string, v: Verdict, currency: string): string {
  const when = v.since === v.day ? `on ${dayWords(v.day)}` : `since ${dayWords(v.since)}`
  if (v.kind === 'new_spend')
    return `${label}: new spend ${when}, about ${money(v.dayCents, currency)} a day`
  return `${label} up ${v.changePct ?? 0}% ${when} (about ${money(v.dayCents, currency)} a day, usually ${money(v.baselineCents, currency)})`
}

/** Headline + the driver sentence, cut to what the column holds. */
export function anomalyExplanation(
  label: string,
  v: Verdict,
  currency: string,
  driver: string | null
): string {
  const head = anomalyHeadline(label, v, currency)
  const text = driver ? `${head}: ${driver}` : `${head}.`
  return text.length > 500 ? `${text.slice(0, 497)}…` : text
}

export type Continuation = 'new' | 'update' | 'reopen' | 'skip'

export interface ExistingAnomaly {
  status: string
  day: string
  day_cents: number
  snoozed_until: string | null
}

/**
 * What a new verdict does to the subject's latest anomaly: a snoozed subject is left alone until
 * the snooze ends; a recent one (its latest day within a week) continues — figures updated, no new
 * notice — and a dismissed one reopens (and tells people again) only when the day doubled; a day
 * already judged is skipped; anything older starts a new anomaly.
 */
export function continuationOf(
  existing: ExistingAnomaly | null,
  verdict: Pick<Verdict, 'day' | 'dayCents'>,
  now: Date
): Continuation {
  if (!existing) return 'new'
  const snoozedUntil = existing.snoozed_until ? Date.parse(existing.snoozed_until) : Number.NaN
  if (existing.status === 'snoozed' && snoozedUntil > now.getTime()) return 'skip'
  if (existing.status === 'ended' || existing.day < addDays(verdict.day, -7)) return 'new'
  if (verdict.day <= existing.day) return 'skip'
  if (existing.status === 'open') return 'update'
  if (existing.status === 'snoozed') return 'reopen'
  // dismissed
  return verdict.dayCents >= existing.day_cents * 2 ? 'reopen' : 'update'
}

// ── Budget thresholds ──

export const DEFAULT_THRESHOLDS = [80, 100] as const
export const MAX_THRESHOLDS = 4
export const THRESHOLD_MIN = 10
export const THRESHOLD_MAX = 500

export type BudgetAlerts = 'off' | 'forecast' | 'actual' | 'both'
export const BUDGET_ALERTS: readonly BudgetAlerts[] = ['off', 'forecast', 'actual', 'both']

/** The stored thresholds ("80,100,120"), sorted; anything unreadable = the defaults. */
export function parseThresholds(raw: unknown): number[] {
  if (raw == null || raw === '') return [...DEFAULT_THRESHOLDS]
  const list = String(raw)
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n >= THRESHOLD_MIN && n <= THRESHOLD_MAX)
  const uniq = [...new Set(list)].sort((a, b) => a - b).slice(0, MAX_THRESHOLDS)
  return uniq.length ? uniq : [...DEFAULT_THRESHOLDS]
}

/** What a budget PUT may send as thresholds: the sorted list, or a refusal sentence. */
export function checkThresholdsInput(raw: unknown): number[] | string {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_THRESHOLDS)
    return `thresholds is a list of 1 to ${MAX_THRESHOLDS} percentages.`
  const out: number[] = []
  for (const x of raw) {
    if (!Number.isInteger(x) || (x as number) < THRESHOLD_MIN || (x as number) > THRESHOLD_MAX)
      return `Each threshold is a whole percentage, ${THRESHOLD_MIN}–${THRESHOLD_MAX}.`
    out.push(x as number)
  }
  if (new Set(out).size !== out.length) return 'Each threshold once.'
  return out.sort((a, b) => a - b)
}

export const alertsOf = (raw: unknown): BudgetAlerts =>
  BUDGET_ALERTS.includes(raw as BudgetAlerts) ? (raw as BudgetAlerts) : 'forecast'

/**
 * The threshold to alert now for one kind (forecast / actual): every crossed threshold not yet
 * claimed this month is claimed; the highest of them is sent, but only when it is above every
 * threshold already sent (a lower one after a higher one is claimed quietly).
 */
export function thresholdsToSend(
  valueCents: number,
  budgetCents: number,
  thresholds: readonly number[],
  already: ReadonlySet<number>
): { send: number | null; claim: number[] } {
  if (!(budgetCents > 0)) return { send: null, claim: [] }
  const pct = (valueCents / budgetCents) * 100
  const claim = thresholds.filter((t) => pct >= t && !already.has(t))
  if (!claim.length) return { send: null, claim: [] }
  const top = Math.max(...claim)
  const sentTop = already.size ? Math.max(...already) : 0
  return { send: top > sentTop ? top : null, claim }
}

/** Percent of a budget, whole (null without a budget). */
export const pctOf = (valueCents: number, budgetCents: number): number | null =>
  budgetCents > 0 ? Math.round((valueCents / budgetCents) * 100) : null
