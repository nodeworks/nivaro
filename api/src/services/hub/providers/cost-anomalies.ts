import type { FastifyInstance } from 'fastify'
import { db } from '../../../db/index.js'
import { chunkArray } from '../../db-batch.js'
import { type InsightRedis, withInsightLock } from '../insight/lock.js'
import { hubModeEnabled } from '../mode.js'
import { deliverHubNotice, hubAdminRecipients, hubEventRecipients } from '../notify-events.js'
import { readChargeback } from '../placement/chargeback.js'
import {
  ANOMALY_FLOOR_CENTS,
  addDays,
  anomalyExplanation,
  type Continuation,
  continuationOf,
  DAY_MS,
  dayStart,
  daysInMonthOf,
  dayWords,
  judgeDay,
  money,
  type Verdict,
  ymd
} from './cost-watch-math.js'
import { RUNRATE, SAMPLE_MS } from './costs-live.js'
import { type AnomalyNotice, costsLiveDeps } from './estimate.js'
import { PROVIDER_COSTS } from './pricing/index.js'
import { findType } from './registry.js'
import { listResources } from './store.js'

/**
 * Hub cost watch (idea 16): daily cost anomalies per managed resource and per app. Runs once a day
 * (`hub-cost-watch`, 06:40 UTC — after the 06:10 provider cost feed; Hub only, one leader through
 * the cron plugin's Redis lease, only where cronTicksEnabled()) and on an administrator's "Check
 * now" (one run at a time: nvr:hub:cost-watch). Reads the run-rate and the provider cost feed;
 * never calls a provider.
 *
 *  - Daily cents per subject over the last WINDOW_DAYS days. A resource the feed reports uses its
 *    billed rows (judged on its connection's newest billed day, at most BILLED_LAG_DAYS back);
 *    any other resource and every stack uses the run-rate: the mean monthly figure of the day's
 *    samples ÷ the days in that month, and a day with under half its samples has no figure. An
 *    app's day is the sum of its resources (each on its own basis), stacks and billed rows the
 *    feed tied to the app only; apps are judged on yesterday (UTC).
 *  - The rule is cost-watch-math.ts judgeDay (floor $5 a day, 1.5 × the higher of the 7-day and
 *    the same-weekday baseline; new spend under a $1 baseline). The explanation names the driver:
 *    the billed service that rose most, a Hub change applied to the resource in the window, or —
 *    for an app — the part that rose most.
 *  - One row per anomaly (subject + first day); continuation / reopen / snooze / end follow
 *    continuationOf. One notice per app per run (admins + owners; shared and unassigned spend:
 *    admins) and `cost.anomaly` through the notify routes.
 */

export const ANOMALIES = 'nivaro_hub_cost_anomalies'
export const COST_WATCH_JOB = 'hub-cost-watch'
export const COST_WATCH_CRON = '40 6 * * *'
export const WINDOW_DAYS = 15
export const BILLED_LAG_DAYS = 3
/** A day needs at least half its run-rate samples to have a figure. */
export const MIN_SAMPLES = Math.ceil(DAY_MS / SAMPLE_MS / 2)
export const COST_WATCH_LOCK_KEY = 'nvr:hub:cost-watch'
export const COST_WATCH_LOCK_TTL_MS = 20 * 60_000

export type AnomalyStatus = 'open' | 'dismissed' | 'snoozed' | 'ended'

export interface CostAnomaly {
  id: number
  subject_key: string
  scope: 'resource' | 'app'
  app_id: number | null
  environment_id: number | null
  resource_id: number | null
  connection_id: number | null
  provider: string | null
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
  notified_at: string | null
  created_at: string | null
  updated_at: string | null
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}
const intOrNull = (v: unknown) => (v == null || v === '' ? null : Number(v))
const num = (v: unknown) => Number(v) || 0
const dayOf = (v: unknown): string =>
  v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)

export function anomalyOf(r: Record<string, unknown>): CostAnomaly {
  const status = String(r.status)
  return {
    id: Number(r.id),
    subject_key: String(r.subject_key),
    scope: r.scope === 'app' ? 'app' : 'resource',
    app_id: intOrNull(r.app_id),
    environment_id: intOrNull(r.environment_id),
    resource_id: intOrNull(r.resource_id),
    connection_id: intOrNull(r.connection_id),
    provider: r.provider == null ? null : String(r.provider),
    label: String(r.label ?? ''),
    first_day: String(r.first_day),
    day: String(r.day),
    kind: r.kind === 'new_spend' ? 'new_spend' : 'spike',
    basis: r.basis === 'billed' ? 'billed' : r.basis === 'mixed' ? 'mixed' : 'estimate',
    day_cents: num(r.day_cents),
    baseline_cents: num(r.baseline_cents),
    change_pct: intOrNull(r.change_pct),
    currency: String(r.currency ?? 'USD'),
    explanation: String(r.explanation ?? ''),
    status: (['open', 'dismissed', 'snoozed', 'ended'].includes(status)
      ? status
      : 'open') as AnomalyStatus,
    snoozed_until: iso(r.snoozed_until),
    note: r.note == null ? null : String(r.note),
    decided_by: r.decided_by == null ? null : String(r.decided_by),
    decided_at: iso(r.decided_at),
    notified_at: iso(r.notified_at),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at)
  }
}

// ── Daily series ──

type DayMap = Map<string, number>

interface Component {
  key: string
  label: string
  basis: 'billed' | 'estimate'
  values: DayMap
}

interface ResourceSubject {
  id: number
  app_id: number | null
  environment_id: number | null
  connection_id: number | null
  provider: string | null
  label: string
  basis: 'billed' | 'estimate'
  values: DayMap
  /** service → day → cents (billed only): the driver. */
  services: Map<string, DayMap>
  evalDay: string
}

export interface WatchSeries {
  resources: ResourceSubject[]
  /** app id → its parts (resources on their basis, stacks, app-only billed rows). */
  apps: Map<number, Component[]>
}

const add = (m: DayMap, day: string, cents: number) => m.set(day, (m.get(day) ?? 0) + cents)

function resourceLabel(r: {
  type: string
  name: string | null
  external_id: string | null
  id: number
}) {
  let type = r.type
  try {
    type = findType(r.type)?.type.label ?? r.type
  } catch {
    /* registry not loaded: the type key */
  }
  return `${type} ${r.name || r.external_id || `#${r.id}`}`.slice(0, 200)
}

/** The window's daily figures for every subject (reads only). */
export async function watchSeries(day: string, currency: string): Promise<WatchSeries> {
  const from = addDays(day, -(WINDOW_DAYS - 1))
  // Run-rate per resource and per stack, one statement per day (15 small grouped reads).
  const est = new Map<
    number,
    { app: number | null; env: number | null; provider: string | null; values: DayMap }
  >()
  const stacks = new Map<string, { app: number; env: number | null; values: DayMap }>()
  for (let d = from; d <= day; d = addDays(d, 1)) {
    const lo = dayStart(d)
    const hi = new Date(lo.getTime() + DAY_MS)
    const rows = (await db(RUNRATE)
      .where('sampled_at', '>=', lo)
      .where('sampled_at', '<', hi)
      .groupBy('kind', 'app_id', 'environment_id', 'provider', 'resource_id')
      .select('kind', 'app_id', 'environment_id', 'provider', 'resource_id')
      .sum({ s: 'monthly_cents' })
      .count({ n: '*' })) as Array<Record<string, unknown>>
    const days = daysInMonthOf(d)
    for (const r of rows) {
      const n = num(r.n)
      if (n < MIN_SAMPLES) continue
      const cents = Math.round(num(r.s) / n / days)
      if (r.kind === 'stack') {
        if (r.app_id == null) continue
        const k = `${r.app_id}|${r.environment_id ?? ''}`
        const s = stacks.get(k) ?? {
          app: Number(r.app_id),
          env: r.environment_id == null ? null : Number(r.environment_id),
          values: new Map()
        }
        add(s.values, d, cents)
        stacks.set(k, s)
      } else if (r.resource_id != null) {
        const id = Number(r.resource_id)
        const s = est.get(id) ?? {
          app: r.app_id == null ? null : Number(r.app_id),
          env: r.environment_id == null ? null : Number(r.environment_id),
          provider: r.provider == null ? null : String(r.provider),
          values: new Map()
        }
        add(s.values, d, cents)
        est.set(id, s)
      }
    }
  }
  // Billed rows per resource (+ service) and per app-only, and each connection's newest day.
  const billed = new Map<
    number,
    {
      conn: number
      provider: string
      app: number | null
      values: DayMap
      services: Map<string, DayMap>
    }
  >()
  const appBilled = new Map<number, DayMap>()
  const newestByConn = new Map<number, string>()
  try {
    if (await db.schema.hasTable(PROVIDER_COSTS)) {
      const rows = (await db(PROVIDER_COSTS)
        .where('date', '>=', from)
        .where('date', '<=', day)
        .where('currency', currency)
        .groupBy('date', 'connection_id', 'provider', 'app_id', 'resource_id', 'service')
        .select('date', 'connection_id', 'provider', 'app_id', 'resource_id', 'service')
        .sum({ s: 'amount_cents' })) as Array<Record<string, unknown>>
      for (const r of rows) {
        const d = dayOf(r.date)
        const conn = Number(r.connection_id)
        const prev = newestByConn.get(conn)
        if (!prev || d > prev) newestByConn.set(conn, d)
        const cents = Math.round(num(r.s))
        if (r.resource_id != null) {
          const id = Number(r.resource_id)
          const b = billed.get(id) ?? {
            conn,
            provider: String(r.provider),
            app: r.app_id == null ? null : Number(r.app_id),
            values: new Map(),
            services: new Map()
          }
          add(b.values, d, cents)
          const svc = String(r.service || 'other')
          const sv = b.services.get(svc) ?? new Map()
          add(sv, d, cents)
          b.services.set(svc, sv)
          billed.set(id, b)
        } else if (r.app_id != null) {
          const m = appBilled.get(Number(r.app_id)) ?? new Map()
          add(m, d, cents)
          appBilled.set(Number(r.app_id), m)
        }
      }
    }
  } catch {
    /* behind migration 586: the run-rate alone */
  }
  const ids = [...new Set([...est.keys(), ...billed.keys()])]
  const rows = new Map(
    (ids.length ? await listResources({ ids, includeDeleted: true }) : []).map((r) => [r.id, r])
  )
  const resources: ResourceSubject[] = []
  for (const id of ids) {
    const row = rows.get(id)
    const b = billed.get(id)
    const e = est.get(id)
    const label = row ? resourceLabel(row) : `Resource #${id}`
    const base = {
      id,
      app_id: row?.app_id ?? b?.app ?? e?.app ?? null,
      environment_id: row?.environment_id ?? e?.env ?? null,
      connection_id: row?.connection_id ?? b?.conn ?? null,
      provider: row?.provider ?? b?.provider ?? e?.provider ?? null,
      label
    }
    if (b) {
      const newest = newestByConn.get(b.conn) ?? day
      resources.push({
        ...base,
        basis: 'billed',
        values: b.values,
        services: b.services,
        evalDay: newest < day ? newest : day
      })
    } else if (e) {
      resources.push({
        ...base,
        basis: 'estimate',
        values: e.values,
        services: new Map(),
        evalDay: day
      })
    }
  }
  const apps = new Map<number, Component[]>()
  const push = (app: number | null, c: Component) => {
    if (app == null) return
    apps.set(app, [...(apps.get(app) ?? []), c])
  }
  for (const r of resources)
    push(r.app_id, { key: `resource:${r.id}`, label: r.label, basis: r.basis, values: r.values })
  const envKeys = new Map<number, string>()
  const stackApps = [...new Set([...stacks.values()].map((s) => s.app))]
  for (const chunk of chunkArray(stackApps, 500))
    for (const e of (await db('nivaro_hub_environments')
      .whereIn('app_id', chunk)
      .select('id', 'key')) as Array<Record<string, unknown>>)
      envKeys.set(Number(e.id), String(e.key))
  for (const s of stacks.values())
    push(s.app, {
      key: `stack:${s.app}:${s.env ?? ''}`,
      label: `${s.env != null ? (envKeys.get(s.env) ?? 'environment') : 'app'} stack (Hub rates)`,
      basis: 'estimate',
      values: s.values
    })
  for (const [app, values] of appBilled)
    push(app, {
      key: `billed:${app}`,
      label: 'billed spend not tied to a resource',
      basis: 'billed',
      values
    })
  return { resources, apps }
}

/** An app's day = the sum of its parts that have a figure that day (none = no figure). */
export function sumComponents(parts: readonly Component[], from: string, to: string): DayMap {
  const out: DayMap = new Map()
  for (let d = from; d <= to; d = addDays(d, 1))
    for (const p of parts) {
      const v = p.values.get(d)
      if (v != null) add(out, d, v)
    }
  return out
}

/** The part that rose most on `day` against its own 7-day mean (missing days = 0). */
export function topRise(
  parts: ReadonlyArray<{ label: string; values: ReadonlyMap<string, number> }>,
  day: string
): { label: string; riseCents: number } | null {
  let best: { label: string; riseCents: number } | null = null
  for (const p of parts) {
    const v = p.values.get(day)
    if (v == null) continue
    let sum = 0
    for (let k = 1; k <= 7; k++) sum += p.values.get(addDays(day, -k)) ?? 0
    const rise = Math.round(v - sum / 7)
    if (rise >= 100 && (!best || rise > best.riseCents)) best = { label: p.label, riseCents: rise }
  }
  return best
}

// ── Drivers ──

/** Hub changes applied to each resource between `from` and `to` (YYYY-MM-DD): day + reason. */
async function appliedChanges(
  from: string,
  to: string
): Promise<Map<number, Array<{ day: string; reason: string }>>> {
  const out = new Map<number, Array<{ day: string; reason: string }>>()
  try {
    const rows = (await db('nivaro_hub_resource_changes')
      .where('status', 'applied')
      .where('finished_at', '>=', dayStart(from))
      .where('finished_at', '<', new Date(dayStart(to).getTime() + DAY_MS))
      .orderBy('id', 'desc')
      .limit(500)
      .select('plan', 'finished_at')) as Array<Record<string, unknown>>
    for (const r of rows) {
      let plan: { ops?: Array<{ reason?: unknown }>; resourceIds?: Array<number | null> } | null
      try {
        plan = typeof r.plan === 'string' ? JSON.parse(r.plan) : null
      } catch {
        plan = null
      }
      const day = dayOf(r.finished_at)
      plan?.ops?.forEach((op, i) => {
        const id = plan?.resourceIds?.[i]
        if (id == null || typeof op.reason !== 'string' || !op.reason.trim()) return
        out.set(id, [...(out.get(id) ?? []), { day, reason: op.reason.trim().slice(0, 160) }])
      })
    }
  } catch {
    /* no change history to point at */
  }
  return out
}

function resourceDriver(
  r: ResourceSubject,
  v: Verdict,
  currency: string,
  changes: Map<number, Array<{ day: string; reason: string }>>
): string | null {
  const bits: string[] = []
  if (r.basis === 'billed' && r.services.size > 1) {
    const top = topRise(
      [...r.services].map(([label, values]) => ({ label, values })),
      v.day
    )
    if (top) bits.push(`most of it is ${top.label} (+${money(top.riseCents, currency)} a day)`)
  }
  const change = (changes.get(r.id) ?? []).find(
    (c) => c.day >= addDays(v.since, -2) && c.day <= v.day
  )
  if (change) bits.push(`after a Hub change on ${dayWords(change.day)}: ${change.reason}`)
  if (!bits.length && v.kind === 'spike')
    bits.push(
      r.basis === 'billed'
        ? 'no Hub change explains it; the provider’s bill has the detail'
        : 'no Hub change explains it; the run-rate follows what the provider reports'
    )
  return bits.length ? bits.join('; ') : null
}

// ── The run ──

export interface CostWatchSummary {
  day: string
  subjects: number
  flagged: number
  updated: number
  reopened: number
  ended: number
  notices: number
}

interface Finding {
  scope: 'resource' | 'app'
  subjectKey: string
  appId: number | null
  envId: number | null
  resourceId: number | null
  connectionId: number | null
  provider: string | null
  label: string
  basis: 'billed' | 'estimate' | 'mixed'
  evalDay: string
  verdict: Verdict | null
  driver: string | null
}

async function latestBySubject(keys: string[]): Promise<Map<string, CostAnomaly>> {
  const out = new Map<string, CostAnomaly>()
  for (const chunk of chunkArray(keys, 500)) {
    const rows = (await db(ANOMALIES)
      .whereIn('subject_key', chunk)
      .orderBy('id', 'desc')
      .select('*')) as Array<Record<string, unknown>>
    for (const r of rows) {
      const a = anomalyOf(r)
      if (!out.has(a.subject_key)) out.set(a.subject_key, a)
    }
  }
  return out
}

/** One pass over yesterday (UTC) relative to `now`; answers what it did. Never throws per subject. */
export async function runCostWatch(now = costsLiveDeps().now()): Promise<CostWatchSummary> {
  const day = ymd(new Date(now.getTime() - DAY_MS))
  const out: CostWatchSummary = {
    day,
    subjects: 0,
    flagged: 0,
    updated: 0,
    reopened: 0,
    ended: 0,
    notices: 0
  }
  if (!(await db.schema.hasTable(ANOMALIES))) return out
  const { currency } = await readChargeback()
  const series = await watchSeries(day, currency)
  const changes = await appliedChanges(addDays(day, -(WINDOW_DAYS - 1)), day)
  const appNames = new Map<number, string>()
  const appIds = [...series.apps.keys()]
  for (const chunk of chunkArray(appIds, 500))
    for (const a of (await db('nivaro_hub_apps')
      .whereIn('id', chunk)
      .select('id', 'key', 'name')) as Array<Record<string, unknown>>)
      appNames.set(Number(a.id), String(a.name || a.key))

  const findings: Finding[] = []
  for (const r of series.resources) {
    if (r.evalDay < addDays(day, -BILLED_LAG_DAYS)) continue
    const verdict = judgeDay(r.values, r.evalDay)
    findings.push({
      scope: 'resource',
      subjectKey: `resource:${r.id}`,
      appId: r.app_id,
      envId: r.environment_id,
      resourceId: r.id,
      connectionId: r.connection_id,
      provider: r.provider,
      label: r.label,
      basis: r.basis,
      evalDay: r.evalDay,
      verdict,
      driver: verdict ? resourceDriver(r, verdict, currency, changes) : null
    })
  }
  const from = addDays(day, -(WINDOW_DAYS - 1))
  for (const [appId, parts] of series.apps) {
    const values = sumComponents(parts, from, day)
    const verdict = judgeDay(values, day)
    const bases = new Set(parts.map((p) => p.basis))
    let driver: string | null = null
    if (verdict && parts.length > 1) {
      const top = topRise(parts, day)
      if (top) driver = `most of it from ${top.label} (+${money(top.riseCents, currency)} a day)`
    }
    findings.push({
      scope: 'app',
      subjectKey: `app:${appId}`,
      appId,
      envId: null,
      resourceId: null,
      connectionId: null,
      provider: null,
      label: appNames.get(appId) ?? `App ${appId}`,
      basis: bases.size === 1 ? (bases.has('billed') ? 'billed' : 'estimate') : 'mixed',
      evalDay: day,
      verdict,
      driver
    })
  }
  out.subjects = findings.length
  const latest = await latestBySubject(findings.map((f) => f.subjectKey))
  const toTell: CostAnomaly[] = []
  for (const f of findings) {
    try {
      const existing = latest.get(f.subjectKey) ?? null
      if (!f.verdict) {
        // Back to normal: an open anomaly whose latest day is before this one ends, and so does
        // a snoozed one whose snooze is over (else it would sit in "Needs a look" for ever).
        const snoozeOver =
          existing?.status === 'snoozed' &&
          (!existing.snoozed_until || Date.parse(existing.snoozed_until) <= now.getTime())
        if (existing && existing.day < f.evalDay && (existing.status === 'open' || snoozeOver)) {
          await db(ANOMALIES)
            .where({ id: existing.id })
            .update({ status: 'ended', updated_at: now })
          out.ended++
        }
        continue
      }
      const what: Continuation = continuationOf(existing, f.verdict, now)
      if (what === 'skip') continue
      const figures = {
        day: f.verdict.day,
        kind: f.verdict.kind,
        basis: f.basis,
        day_cents: f.verdict.dayCents,
        baseline_cents: f.verdict.baselineCents,
        change_pct: f.verdict.changePct,
        currency,
        label: f.label.slice(0, 255),
        explanation: anomalyExplanation(f.label, f.verdict, currency, f.driver),
        updated_at: now
      }
      if (what === 'new') {
        const row = {
          subject_key: f.subjectKey,
          scope: f.scope,
          app_id: f.appId,
          environment_id: f.envId,
          resource_id: f.resourceId,
          connection_id: f.connectionId,
          provider: f.provider,
          first_day: f.verdict.since,
          status: 'open',
          created_at: now,
          ...figures
        }
        const hit = (await db(ANOMALIES)
          .where({ subject_key: f.subjectKey, first_day: f.verdict.since })
          .first('id', 'status')) as { id: unknown; status: unknown } | undefined
        // An ended entry with the same first day (the run walked back to it) comes back open.
        const revived = hit?.status === 'ended'
        if (hit)
          await db(ANOMALIES)
            .where({ id: Number(hit.id) })
            .update({ ...figures, ...(revived ? { status: 'open', snoozed_until: null } : {}) })
        else await db(ANOMALIES).insert(row)
        const back = (await db(ANOMALIES)
          .where({ subject_key: f.subjectKey, first_day: f.verdict.since })
          .first('*')) as Record<string, unknown> | undefined
        if (back && (!hit || revived)) toTell.push(anomalyOf(back))
        out.flagged++
      } else if (existing) {
        const reopen = what === 'reopen'
        await db(ANOMALIES)
          .where({ id: existing.id })
          .update({ ...figures, ...(reopen ? { status: 'open', snoozed_until: null } : {}) })
        if (reopen) {
          out.reopened++
          toTell.push({
            ...existing,
            ...figures,
            status: 'open',
            updated_at: now.toISOString()
          } as CostAnomaly)
        } else out.updated++
      }
    } catch {
      /* one subject's trouble never stops the others */
    }
  }
  // Open entries nobody could judge for a week (a feed that stopped, an app with no parts left)
  // end too, so the strip, the app card and the digest stop counting them.
  try {
    const judged = new Set(findings.map((f) => f.subjectKey))
    const stale = (await db(ANOMALIES)
      .where('status', 'open')
      .where('day', '<', addDays(day, -7))
      .select('id', 'subject_key')) as Array<{ id: unknown; subject_key: unknown }>
    const ids = stale.filter((r) => !judged.has(String(r.subject_key))).map((r) => Number(r.id))
    for (const chunk of chunkArray(ids, 500)) {
      await db(ANOMALIES).whereIn('id', chunk).update({ status: 'ended', updated_at: now })
      out.ended += chunk.length
    }
  } catch {
    /* the next run tries again */
  }
  out.notices = await tell(toTell, currency, appNames, now)
  return out
}

async function defaultNotify(p: AnomalyNotice): Promise<void> {
  const first = p.anomalies[0]
  if (!first) return
  const who = p.appName ?? 'Shared spend'
  const subject =
    p.anomalies.length === 1
      ? `${who}: unusual cost`
      : `${who}: ${p.anomalies.length} unusual costs`
  const message = p.anomalies
    .map((a) => a.explanation)
    .join('\n')
    .slice(0, 1000)
  const path = p.appId != null ? `/hub/costs?app=${p.appId}#anomalies` : '/hub/costs#anomalies'
  const recipients =
    p.appId != null ? await hubEventRecipients(p.appId) : await hubAdminRecipients()
  await deliverHubNotice(recipients, {
    subject,
    message,
    path,
    source: { kind: 'hub-cost-anomaly', label: who, id: first.id },
    why:
      p.appId != null
        ? 'You are a Hub administrator or an owner of this app.'
        : 'You are a Hub administrator.'
  })
  const { notifyHub } = await import('./notify.js')
  void notifyHub('cost.anomaly', {
    appId: p.appId,
    title: subject,
    body: message,
    link: path,
    severity: 'warning',
    dedupKey: `cost-anomaly:${first.id}`
  })
}

/** One notice per app (shared spend: one for administrators); marks the rows told. */
async function tell(
  list: CostAnomaly[],
  currency: string,
  appNames: Map<number, string>,
  now: Date
): Promise<number> {
  const byApp = new Map<string, CostAnomaly[]>()
  for (const a of list) {
    // An app's own anomaly and its resources' are one notice; the explanation lists each.
    const k = String(a.app_id ?? '')
    byApp.set(k, [...(byApp.get(k) ?? []), a])
  }
  let n = 0
  for (const [k, items] of byApp) {
    const appId = k === '' ? null : Number(k)
    try {
      await (costsLiveDeps().notifyAnomalies ?? defaultNotify)({
        appId,
        appName: appId == null ? null : (appNames.get(appId) ?? `App ${appId}`),
        anomalies: items
          .sort((x, y) => (x.scope === 'app' ? -1 : 0) - (y.scope === 'app' ? -1 : 0))
          .map((a) => ({
            id: a.id,
            explanation: a.explanation,
            kind: a.kind,
            changeCents: a.day_cents - a.baseline_cents
          })),
        currency
      })
      await db(ANOMALIES)
        .whereIn(
          'id',
          items.map((a) => a.id)
        )
        .update({ notified_at: now })
      n++
    } catch {
      /* the rows stay; nobody is told twice by the next run (continuations never notify) */
    }
  }
  return n
}

// ── Reads and decisions ──

export interface AnomalyFilter {
  /** null = every anomaly (administrators); else these apps only (shared spend excluded). */
  appIds: number[] | null
  status?: AnomalyStatus | 'active' | 'all'
  limit?: number
}

/** Anomalies newest first; `active` = open + snoozed (the default). */
export async function listAnomalies(f: AnomalyFilter): Promise<CostAnomaly[]> {
  try {
    const q = db(ANOMALIES)
      .orderBy('day', 'desc')
      .orderBy('id', 'desc')
      .limit(Math.min(Math.max(f.limit ?? 100, 1), 500))
    const status = f.status ?? 'active'
    if (status === 'active') q.whereIn('status', ['open', 'snoozed'])
    else if (status !== 'all') q.where('status', status)
    if (f.appIds) q.whereIn('app_id', f.appIds.length ? f.appIds : [-1])
    return ((await q.select('*')) as Array<Record<string, unknown>>).map(anomalyOf)
  } catch {
    return []
  }
}

export async function readAnomaly(id: number): Promise<CostAnomaly | null> {
  try {
    const r = (await db(ANOMALIES).where({ id }).first('*')) as Record<string, unknown> | undefined
    return r ? anomalyOf(r) : null
  } catch {
    return null
  }
}

/** Open anomalies per app (the fleet strip, the app card, the digest). */
export async function openAnomalyCounts(
  appIds: number[] | null
): Promise<Map<number | null, number>> {
  const out = new Map<number | null, number>()
  try {
    const q = db(ANOMALIES)
      .where('status', 'open')
      .groupBy('app_id')
      .select('app_id')
      .count({ n: '*' })
    if (appIds) q.whereIn('app_id', appIds.length ? appIds : [-1])
    for (const r of (await q) as Array<Record<string, unknown>>)
      out.set(r.app_id == null ? null : Number(r.app_id), num(r.n))
  } catch {
    /* behind migration 592 */
  }
  return out
}

export class AnomalyDecisionError extends Error {
  constructor(
    public code: string,
    public status: number,
    message: string
  ) {
    super(message)
    this.name = 'AnomalyDecisionError'
  }
}

export const MAX_SNOOZE_DAYS = 90
/** An app owner's snooze also quiets the administrators' notices for that app: two weeks at most. */
export const OWNER_MAX_SNOOZE_DAYS = 14

export interface DecisionInput {
  action: 'dismiss' | 'snooze' | 'reopen'
  note: string | null
  days?: number
}

/** What a decision body may send: the checked input, or a refusal sentence. */
export function checkDecision(
  action: DecisionInput['action'],
  raw: unknown,
  maxDays = MAX_SNOOZE_DAYS
): DecisionInput | string {
  const o =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const note = typeof o.note === 'string' ? o.note.trim().slice(0, 500) : ''
  if (action !== 'reopen' && !note) return 'Say why in a short note.'
  if (action === 'snooze') {
    const days = o.days
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > maxDays)
      return `days is a whole number, 1–${maxDays}${maxDays < MAX_SNOOZE_DAYS ? ' (a Hub administrator can snooze longer)' : ''}.`
    return { action, note, days: days as number }
  }
  return { action, note: note || null }
}

/** Dismiss / snooze / reopen one anomaly; answers it as stored. */
export async function decideAnomaly(
  id: number,
  input: DecisionInput,
  by: string | null,
  now = new Date()
): Promise<CostAnomaly> {
  const a = await readAnomaly(id)
  if (!a) throw new AnomalyDecisionError('NOT_FOUND', 404, 'No such anomaly.')
  const who = by && /^[0-9a-f-]{36}$/i.test(by) ? by : null
  const values: Record<string, unknown> = { decided_by: who, decided_at: now, updated_at: now }
  if (input.action === 'dismiss') {
    if (a.status === 'dismissed')
      throw new AnomalyDecisionError('ALREADY', 409, 'Already dismissed.')
    Object.assign(values, { status: 'dismissed', note: input.note, snoozed_until: null })
  } else if (input.action === 'snooze') {
    Object.assign(values, {
      status: 'snoozed',
      note: input.note,
      snoozed_until: new Date(now.getTime() + (input.days ?? 1) * DAY_MS)
    })
  } else {
    if (a.status === 'open') throw new AnomalyDecisionError('ALREADY', 409, 'Already open.')
    Object.assign(values, {
      status: 'open',
      snoozed_until: null,
      ...(input.note ? { note: input.note } : {})
    })
  }
  // Only if nobody decided in between (two people at once: the second answers 409).
  const n = Number(await db(ANOMALIES).where({ id, status: a.status }).update(values)) || 0
  if (!n)
    throw new AnomalyDecisionError('CHANGED', 409, 'Someone else just decided on this. Reload it.')
  return (await readAnomaly(id)) as CostAnomaly
}

// ── The daily job ──

/** Runs one pass under the run lock (the daily cron and Check now). ran=false: one is running. */
export async function runCostWatchLocked(
  redis: InsightRedis | null | undefined,
  now?: Date
): Promise<{ ran: true; value: CostWatchSummary } | { ran: false }> {
  return withInsightLock(redis, COST_WATCH_LOCK_KEY, COST_WATCH_LOCK_TTL_MS, () =>
    runCostWatch(now)
  )
}

/**
 * Registers the daily job (06:40 UTC). The cron plugin holds the one-leader Redis lease and ticks
 * only where cronTicksEnabled(); this adds the Hub-mode check.
 */
export function registerCostWatchCron(app: FastifyInstance): void {
  if (!hubModeEnabled() || !app.cron) return
  app.cron.schedule(
    'hub-cost-watch', // a literal: cron-scope.guard reads the id from the source
    COST_WATCH_CRON,
    async () => {
      if (!hubModeEnabled()) return
      const redis = (app as unknown as { redis?: InsightRedis }).redis ?? null
      const r = await runCostWatchLocked(redis)
      if (r.ran && r.value.flagged)
        app.log.info(
          `${COST_WATCH_JOB}: ${r.value.subjects} subjects, ${r.value.flagged} new cost anomalies on ${r.value.day}`
        )
    },
    {
      quiet: true,
      idempotent: 'safe',
      timezone: 'UTC',
      description: `Daily 06:40 UTC (Hub only) — looks for unusual costs: yesterday's spend per managed resource and per app (billed by the provider where the cost feed reports it, else the run-rate) against the 7-day and same-weekday baseline; flags a day at least ${money(ANOMALY_FLOOR_CENTS)} and 1.5 × above it, or new spend, in nivaro_hub_cost_anomalies with a plain explanation, and tells the app's owners and the notify routes (cost.anomaly) once per anomaly.`
    }
  )
}
