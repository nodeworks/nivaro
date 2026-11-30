import { randomBytes, randomUUID } from 'node:crypto'
import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { resolveCheckedHost } from '../../../lib/ssrf.js'
import { logActivity } from '../../activity.js'
import { noteCronProgress } from '../../cron-progress.js'
import { deliverHubNotice, hubEventRecipients } from '../notify-events.js'
import { flagOf, productionMap } from '../owner-access.js'
import type { IsolatedRun } from './journey-child.js'
import type { ChildJob } from './journey-child-main.js'
import type { JourneyOutcome, StepResult } from './journey-runner.js'
import {
  type AlertRule,
  type JourneyInput,
  type JourneyStep,
  MAX_JOURNEYS_PER_ENV,
  type OnFail,
  productionRefusal,
  stepsFromJson,
  type Viewport,
  writeSteps
} from './journey-steps.js'
import { callVerify, type VerifyLinkDeps, type VerifyLinkResult, verifyTarget } from './link.js'
import { environmentEvents, LOOKBACK_MS, type RunTrigger } from './smoke.js'

/**
 * Hub browser journeys (idea 17; design: docs/superpowers/specs/2026-11-30-hubx-journeys-design.md).
 * A journey is a short scripted walk through an environment's UI (journey-steps.ts) run in a real
 * headless Chromium (journey-browser.ts) by THIS Hub process when it has one:
 *
 *  - after every deploy, move, shared upgrade and serving resource change of its environment (the
 *    same discovery as the smoke runs: smoke.ts environmentEvents), `settle_seconds` later;
 *  - every `schedule_minutes` as synthetic monitoring (one run per time slot, never two waiting);
 *  - by hand (Run now).
 *
 * A run (nivaro_hub_journey_runs) is claimed queued → running (at most MAX_PARALLEL running across
 * the Hub, a heartbeat after every step), keeps the journey's steps as they were when it was queued,
 * and ends passed | failed | unverified exactly like a smoke run: `failed` only on the app's own
 * answer. After a deploy a failure follows the journey's on_fail (notify; rollback = a breach for
 * the automatic rollback rule through smokeVerdictForDeploy). A scheduled failure counts towards a
 * streak; at `alert_after` in a row the journey's alert rule fires once (notify | page | incident)
 * and a pass closes its pages and says it recovered.
 *
 * Production: a journey with a fill or submit step runs on a production environment only when an
 * administrator marked it writes allowed — judged at save AND before every run.
 *
 * Isolation: the browser never runs in this process. Each run is one child process
 * (journey-child.ts / journey-child-main.ts) with an empty environment — no database, Redis,
 * ENCRYPTION_KEY or sealed secret — that gets only the origin, the pinned address, the steps, the
 * time limit and, for a journey that signs in, the run's key; its answer is re-checked here and
 * its pictures are stored here. Chromium runs with its own sandbox where the platform allows it
 * (the run row records `sandbox` on|off). The key is minted here over the hub link (≤ 150 s,
 * read-only, bound to the Hub's address and to the app's journey route guard) and ended here
 * whatever the child did; it is never stored.
 */

const JOURNEYS = 'nivaro_hub_journeys'
const RUNS = 'nivaro_hub_journey_runs'
const ENVS = 'nivaro_hub_environments'

/** Journeys running at once across the Hub (each is a whole Chromium). */
export const MAX_PARALLEL = 2
/** A queued, due run no process claimed this long after it was due is settled unverified. */
export const UNCLAIMED_MS = 10 * 60_000
/** A running run whose heartbeat is older than this was left by a stopped process. */
export const RUN_STALE_MS = 5 * 60_000
/** Runs (and their pictures) are kept this long. */
export const KEEP_RUNS_MS = 30 * 86_400_000
/** A tick stops starting runs after this long. */
export const JOURNEY_TICK_BUDGET_MS = 150_000

export type JourneyTrigger = RunTrigger | 'schedule'
/**
 * `missed`: a SCHEDULED slot that did not run — the run before was still waiting or running, or no
 * Hub process with a browser took it in time. Said so (and told once), never folded into
 * `unverified`.
 */
export type JourneyRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'unverified' | 'missed'

/** Browser-seconds per second the schedules of every journey may ask for (half the slots). */
export const SCHEDULE_CAPACITY = MAX_PARALLEL * 0.5

export interface Journey extends JourneyInput {
  id: number
  app_id: number
  environment_id: number
  read_only: boolean
  writes_allowed_by: string | null
  writes_allowed_at: string | null
  fail_streak: number
  alerted_at: string | null
  incident_id: number | null
  created_by: string | null
  created_at: string | null
  updated_by: string | null
  updated_at: string | null
}

export interface JourneyRun {
  id: number
  journey_id: number
  app_id: number
  environment_id: number
  name: string | null
  trigger: JourneyTrigger
  deploy_id: number | null
  version: string | null
  status: JourneyRunStatus
  on_fail: OnFail | null
  steps: StepResult[]
  /** How many pictures the run kept (GET /journey-runs/:id/screenshots/:n, 0-based). */
  shots: number
  blocked_hosts: string[]
  /** Chromium's own sandbox for this run: on, off (--no-sandbox inside the isolated child), null = not started. */
  sandbox: 'on' | 'suid-sandbox' | 'off' | null
  /** A fixed code when the run could not go ahead (JOURNEY_SANDBOX_UNAVAILABLE, JOURNEY_KEY_UNBINDABLE…). */
  code: string | null
  ms: number | null
  failed_step: number | null
  reason: string | null
  due_at: string | null
  started_at: string | null
  finished_at: string | null
  created_by: string | null
  created_at: string | null
}

/** What a run keeps of its journey when it is queued (the run uses these, not later edits). */
interface Snapshot {
  name: string
  steps: JourneyStep[]
  viewport: Viewport
  max_seconds: number
  writes_allowed: boolean
}

export class JourneyError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const iso = (v: unknown) => (v == null ? null : new Date(v as string | Date).toISOString())
const num = (v: unknown) => (v == null ? null : Number(v))
const bool = (v: unknown) => v === true || v === 1 || v === '1'
const str = (v: unknown) => (v == null ? null : String(v))

function parse<T>(v: unknown, fallback: T): T {
  try {
    return v == null ? fallback : (JSON.parse(String(v)) as T)
  } catch {
    return fallback
  }
}

export function journeyFromRow(r: Record<string, unknown>): Journey {
  const steps = stepsFromJson(r.steps)
  const alert = String(r.alert ?? 'notify')
  return {
    id: Number(r.id),
    app_id: Number(r.app_id),
    environment_id: Number(r.environment_id),
    name: String(r.name ?? ''),
    enabled: bool(r.enabled),
    steps,
    viewport: r.viewport === 'phone' ? 'phone' : 'desktop',
    max_seconds: Number(r.max_seconds ?? 60),
    after_deploys: bool(r.after_deploys),
    settle_seconds: Number(r.settle_seconds ?? 30),
    schedule_minutes: num(r.schedule_minutes),
    on_fail: r.on_fail === 'rollback' ? 'rollback' : 'notify',
    alert: (alert === 'page' || alert === 'incident' ? alert : 'notify') as AlertRule,
    alert_after: Number(r.alert_after ?? 2),
    writes_allowed: bool(r.writes_allowed),
    writes_reason: str(r.writes_reason),
    read_only: writeSteps(steps) === 0,
    writes_allowed_by: str(r.writes_allowed_by),
    writes_allowed_at: iso(r.writes_allowed_at),
    fail_streak: Number(r.fail_streak ?? 0),
    alerted_at: iso(r.alerted_at),
    incident_id: num(r.incident_id),
    created_by: str(r.created_by),
    created_at: iso(r.created_at),
    updated_by: str(r.updated_by),
    updated_at: iso(r.updated_at)
  }
}

export function journeyRunFromRow(r: Record<string, unknown>): JourneyRun {
  const snap = parse<Partial<Snapshot> | null>(r.journey, null)
  return {
    id: Number(r.id),
    journey_id: Number(r.journey_id),
    app_id: Number(r.app_id),
    environment_id: Number(r.environment_id),
    name: snap?.name ?? null,
    trigger: String(r.trigger_kind) as JourneyTrigger,
    deploy_id: num(r.deploy_id),
    version: str(r.version),
    status: String(r.status) as JourneyRunStatus,
    on_fail: r.on_fail === 'rollback' ? 'rollback' : r.on_fail === 'notify' ? 'notify' : null,
    steps: parse<StepResult[]>(r.steps, []),
    shots: parse<string[]>(r.shots, []).length,
    blocked_hosts: parse<string[]>(r.blocked_hosts, []),
    sandbox:
      r.sandbox === 'on' || r.sandbox === 'suid-sandbox' || r.sandbox === 'off'
        ? (r.sandbox as 'on' | 'suid-sandbox' | 'off')
        : null,
    code: str(r.code),
    ms: num(r.ms),
    failed_step: num(r.failed_step),
    reason: str(r.reason),
    due_at: iso(r.due_at),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    created_by: str(r.created_by),
    created_at: iso(r.created_at)
  }
}

// ─── Production ────────────────────────────────────────────────────────────────

/** Whether the environment counts as production (owner-access productionMap; unknown = yes). */
export async function envIsProduction(envId: number): Promise<boolean> {
  const e = (await db(ENVS).where({ id: envId }).first('app_id')) as { app_id: number } | undefined
  if (!e) return true
  const all = (await db(ENVS)
    .where({ app_id: e.app_id })
    .select('id', 'key', 'position', 'status', 'production')) as Array<Record<string, unknown>>
  const map = productionMap(
    all.map((r) => ({
      id: Number(r.id),
      key: String(r.key),
      position: Number(r.position ?? 0),
      status: r.status == null ? null : String(r.status),
      production: flagOf(r.production)
    }))
  )
  return map.get(envId) ?? true
}

// ─── Journeys ──────────────────────────────────────────────────────────────────

export async function readJourney(id: number): Promise<Journey | null> {
  const r = (await db(JOURNEYS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? journeyFromRow(r) : null
}

export async function listJourneys(envIds: number[]): Promise<Journey[]> {
  if (!envIds.length) return []
  return (
    (await db(JOURNEYS).whereIn('environment_id', envIds).orderBy('id', 'asc')) as Array<
      Record<string, unknown>
    >
  ).map(journeyFromRow)
}

function rowOf(input: JourneyInput, userId: string | null, prev: Journey | null, now: Date) {
  // Who marked it writes allowed, and when: kept while the mark and its reason stay the same.
  const sameMark =
    prev?.writes_allowed && input.writes_allowed && prev.writes_reason === input.writes_reason
  return {
    name: input.name,
    enabled: input.enabled,
    steps: JSON.stringify(input.steps),
    viewport: input.viewport,
    max_seconds: input.max_seconds,
    after_deploys: input.after_deploys,
    settle_seconds: input.settle_seconds,
    schedule_minutes: input.schedule_minutes,
    on_fail: input.on_fail,
    alert: input.alert,
    alert_after: input.alert_after,
    writes_allowed: input.writes_allowed,
    writes_reason: input.writes_allowed ? input.writes_reason : null,
    writes_allowed_by: input.writes_allowed ? (sameMark ? prev?.writes_allowed_by : userId) : null,
    writes_allowed_at: input.writes_allowed
      ? sameMark && prev?.writes_allowed_at
        ? new Date(prev.writes_allowed_at)
        : now
      : null,
    updated_by: userId,
    updated_at: now
  }
}

/** Refuses a journey the environment may not take (production + typing without the mark). */
async function assertAllowed(
  envId: number,
  input: JourneyInput,
  journeyId: number | null
): Promise<void> {
  const why = productionRefusal(input, await envIsProduction(envId))
  if (why) throw new JourneyError(409, why.code, why.message)
  await assertScheduleCapacity(input, journeyId)
}

/** Browser-seconds per second one schedule asks for. */
export const scheduleLoad = (
  j: Pick<JourneyInput, 'enabled' | 'schedule_minutes' | 'max_seconds'>
) => (j.enabled && j.schedule_minutes ? j.max_seconds / (j.schedule_minutes * 60) : 0)

/**
 * Refuses a schedule the Hub cannot keep (409 JOURNEY_SCHEDULE_FULL): every enabled schedule's
 * longest run over its interval, summed over the whole Hub, stays under SCHEDULE_CAPACITY (half
 * the browsers the Hub runs at once), so scheduled runs never queue up behind each other.
 */
export async function assertScheduleCapacity(
  input: Pick<JourneyInput, 'enabled' | 'schedule_minutes' | 'max_seconds'>,
  journeyId: number | null
): Promise<void> {
  const mine = scheduleLoad(input)
  if (!mine) return
  const q = db(JOURNEYS)
    .where({ enabled: true })
    .whereNotNull('schedule_minutes')
    .select('id', 'schedule_minutes', 'max_seconds')
  if (journeyId != null) q.whereNot({ id: journeyId })
  const others = (await q) as Array<Record<string, unknown>>
  const total =
    mine +
    others.reduce(
      (sum, r) =>
        sum +
        scheduleLoad({
          enabled: true,
          schedule_minutes: Number(r.schedule_minutes),
          max_seconds: Number(r.max_seconds)
        }),
      0
    )
  if (total > SCHEDULE_CAPACITY)
    throw new JourneyError(
      409,
      'JOURNEY_SCHEDULE_FULL',
      `The Hub cannot keep this schedule: scheduled journeys would need ${Math.round(total * 100)}% of the browser time it gives them (${Math.round(SCHEDULE_CAPACITY * 100)}%). Run it less often, shorten its time limit, or slow another schedule.`
    )
}

export async function createJourney(
  env: { id: number; app_id: number },
  input: JourneyInput,
  userId: string | null,
  now = new Date()
): Promise<Journey> {
  await assertAllowed(env.id, input, null)
  const have = (await db(JOURNEYS).where({ environment_id: env.id }).count('* as n').first()) as
    | { n?: number | string }
    | undefined
  if (Number(have?.n ?? 0) >= MAX_JOURNEYS_PER_ENV)
    throw new JourneyError(
      409,
      'JOURNEY_LIMIT',
      `An environment holds at most ${MAX_JOURNEYS_PER_ENV} browser journeys`
    )
  const id = await insertReturningId(db, JOURNEYS, {
    app_id: env.app_id,
    environment_id: env.id,
    ...rowOf(input, userId, null, now),
    created_by: userId,
    created_at: now
  })
  return (await readJourney(Number(id))) as Journey
}

export async function updateJourney(
  prev: Journey,
  input: JourneyInput,
  userId: string | null,
  now = new Date()
): Promise<Journey> {
  await assertAllowed(prev.environment_id, input, prev.id)
  await db(JOURNEYS)
    .where({ id: prev.id })
    .update(rowOf(input, userId, prev, now))
  return (await readJourney(prev.id)) as Journey
}

/** Removes a journey, its runs and their pictures. */
export async function deleteJourney(
  id: number,
  storage: ShotStorage = defaultStorage()
): Promise<boolean> {
  const runs = (await db(RUNS).where({ journey_id: id }).select('shots')) as Array<{
    shots: unknown
  }>
  for (const r of runs)
    for (const key of parse<string[]>(r.shots, [])) await storage.delete(key).catch(() => undefined)
  await db(RUNS).where({ journey_id: id }).delete()
  return (await db(JOURNEYS).where({ id }).delete()) > 0
}

// ─── Runs ──────────────────────────────────────────────────────────────────────

export async function readJourneyRun(id: number): Promise<JourneyRun | null> {
  const r = (await db(RUNS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? journeyRunFromRow(r) : null
}

/** The storage key of picture `n` of a run (the route checked the caller may read the app). */
export async function runShotKey(id: number, n: number): Promise<string | null> {
  const r = (await db(RUNS).where({ id }).first('shots')) as { shots?: unknown } | undefined
  const list = parse<string[]>(r?.shots, [])
  const key = Number.isInteger(n) && n >= 0 ? list[n] : undefined
  return typeof key === 'string' && key.startsWith('hub-journeys/') ? key : null
}

export async function listJourneyRuns(o: {
  journeyIds?: number[]
  envIds?: number[]
  limit?: number
}): Promise<JourneyRun[]> {
  const q = db(RUNS)
    .orderBy('id', 'desc')
    .limit(Math.min(o.limit ?? 30, 200))
  if (o.journeyIds) q.whereIn('journey_id', o.journeyIds.length ? o.journeyIds : [-1])
  if (o.envIds) q.whereIn('environment_id', o.envIds.length ? o.envIds : [-1])
  return ((await q) as Array<Record<string, unknown>>).map(journeyRunFromRow)
}

export interface JourneyTrend {
  journey_id: number
  /** Up to 30 finished runs, oldest first. */
  recent: Array<{
    id: number
    status: JourneyRunStatus
    ms: number | null
    at: string | null
    trigger: JourneyTrigger
  }>
  passed_24h: number
  total_24h: number
  passed_7d: number
  total_7d: number
  /** Over the passed runs of the last 7 days. */
  median_ms: number | null
  slowest_ms: number | null
}

function pct(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
}

/** The trend strip of each journey (one read over the last 7 days). */
export async function journeyTrends(
  journeyIds: number[],
  now = Date.now()
): Promise<JourneyTrend[]> {
  if (!journeyIds.length) return []
  const rows = (await db(RUNS)
    .whereIn('journey_id', journeyIds)
    .whereIn('status', ['passed', 'failed', 'unverified', 'missed'])
    .where('finished_at', '>=', new Date(now - 7 * 86_400_000))
    .orderBy('id', 'desc')
    .limit(6000)
    .select('id', 'journey_id', 'status', 'ms', 'finished_at', 'trigger_kind')) as Array<
    Record<string, unknown>
  >
  return journeyIds.map((jid) => {
    const mine = rows.filter((r) => Number(r.journey_id) === jid)
    const day = mine.filter((r) => new Date(r.finished_at as string).getTime() >= now - 86_400_000)
    const judged = (list: typeof mine) =>
      list.filter((r) => r.status === 'passed' || r.status === 'failed')
    const times = mine
      .filter((r) => r.status === 'passed' && r.ms != null)
      .map((r) => Number(r.ms))
      .sort((a, b) => a - b)
    return {
      journey_id: jid,
      recent: mine
        .slice(0, 30)
        .reverse()
        .map((r) => ({
          id: Number(r.id),
          status: String(r.status) as JourneyRunStatus,
          ms: num(r.ms),
          at: iso(r.finished_at),
          trigger: String(r.trigger_kind) as JourneyTrigger
        })),
      passed_24h: day.filter((r) => r.status === 'passed').length,
      total_24h: judged(day).length,
      passed_7d: mine.filter((r) => r.status === 'passed').length,
      total_7d: judged(mine).length,
      median_ms: pct(times, 0.5),
      slowest_ms: times.length ? times[times.length - 1] : null
    }
  })
}

function snapshotOf(j: Journey): Snapshot {
  return {
    name: j.name,
    steps: j.steps,
    viewport: j.viewport,
    max_seconds: j.max_seconds,
    writes_allowed: j.writes_allowed
  }
}

interface QueueInput {
  journey: Journey
  sourceKey: string
  trigger: JourneyTrigger
  deployId?: number | null
  version?: string | null
  dueAt: Date
  createdBy?: string | null
}

/** Queues a run once per source (the unique source_key). Answers its id, or null when it was there. */
export async function queueJourneyRun(o: QueueInput): Promise<number | null> {
  const key = o.sourceKey.slice(0, 120)
  if (await db(RUNS).where({ source_key: key }).first('id')) return null
  try {
    const id = await insertReturningId(db, RUNS, {
      journey_id: o.journey.id,
      app_id: o.journey.app_id,
      environment_id: o.journey.environment_id,
      source_key: key,
      trigger_kind: o.trigger,
      deploy_id: o.deployId ?? null,
      version: o.version ?? null,
      status: 'queued',
      on_fail: o.journey.on_fail,
      journey: JSON.stringify(snapshotOf(o.journey)),
      due_at: o.dueAt,
      created_by: o.createdBy ?? null,
      created_at: new Date()
    })
    if (id != null && Number.isFinite(Number(id))) return Number(id)
  } catch {
    return null // another tick queued it (unique source_key)
  }
  const back = (await db(RUNS).where({ source_key: key }).first('id')) as { id: number } | undefined
  return back ? Number(back.id) : null
}

async function liveEnv(envId: number): Promise<{ placement_id: number | null } | null> {
  const env = (await db(ENVS).where({ id: envId }).first('status', 'placement_id')) as
    | { status: string | null; placement_id: number | null }
    | undefined
  if (!env || env.status === 'archived') return null
  return { placement_id: env.placement_id == null ? null : Number(env.placement_id) }
}

/**
 * Queues a run of every enabled after-deploy journey for each deploy, move, shared upgrade and
 * serving resource change of its environment that finished since the journey was saved (at most
 * LOOKBACK_MS ago). Source `<event>:j<journey>`.
 */
export async function queueDeployJourneyRuns(now = Date.now()): Promise<number> {
  const all = (
    (await db(JOURNEYS).where({ enabled: true, after_deploys: true })) as Array<
      Record<string, unknown>
    >
  ).map(journeyFromRow)
  const byEnv = new Map<number, Journey[]>()
  for (const j of all) byEnv.set(j.environment_id, [...(byEnv.get(j.environment_id) ?? []), j])
  let queued = 0
  for (const [envId, journeys] of byEnv) {
    const env = await liveEnv(envId)
    if (!env) continue
    const sinceOf = (j: Journey) =>
      Math.max(now - LOOKBACK_MS, j.updated_at ? Date.parse(j.updated_at) : 0)
    const since = new Date(Math.min(...journeys.map(sinceOf)))
    const events = await environmentEvents({ id: envId, placement_id: env.placement_id }, since)
    for (const j of journeys)
      for (const e of events) {
        if (e.finishedAt.getTime() < sinceOf(j)) continue
        if (
          await queueJourneyRun({
            journey: j,
            sourceKey: `${e.sourceKey}:j${j.id}`,
            trigger: e.trigger,
            deployId: e.deployId,
            version: e.version,
            dueAt: new Date(e.finishedAt.getTime() + j.settle_seconds * 1000)
          })
        )
          queued++
      }
  }
  return queued
}

/**
 * Queues the scheduled run of every enabled journey with a schedule whose current time slot has
 * none (`schedule:<journey>:<slot>`, slot = whole periods since the epoch). A journey with a run
 * still waiting or running does not pile another one up: the slot is recorded `missed` and the
 * app's people are told once (recordMissed).
 */
export async function queueScheduledRuns(
  now = Date.now(),
  deps: Pick<AlertDeps, 'notify'> = {}
): Promise<number> {
  const all = (
    (await db(JOURNEYS).where({ enabled: true }).whereNotNull('schedule_minutes')) as Array<
      Record<string, unknown>
    >
  ).map(journeyFromRow)
  let queued = 0
  for (const j of all) {
    const every = j.schedule_minutes
    if (!every) continue
    if (!(await liveEnv(j.environment_id))) continue
    const slot = Math.floor(now / (every * 60_000))
    const busy = await db(RUNS)
      .where({ journey_id: j.id })
      .whereIn('status', ['queued', 'running'])
      .first('id')
    if (busy) {
      // The slot is said, not skipped: a `missed` row for it, and one notice per run of misses.
      await recordMissed(j, `schedule:${j.id}:${slot}`, now, MISSED_BUSY, deps)
      continue
    }
    if (
      await queueJourneyRun({
        journey: j,
        sourceKey: `schedule:${j.id}:${slot}`,
        trigger: 'schedule',
        dueAt: new Date(now)
      })
    )
      queued++
  }
  return queued
}

export const MISSED_BUSY =
  'The run before was still waiting or running when this scheduled run was due'
export const MISSED_UNCLAIMED =
  'No Hub process with a free browser took this scheduled run within 10 minutes'

/**
 * Records a scheduled slot that did not run (status `missed`, once per slot) and tells the app's
 * people ONCE per run of misses (journeys.missed_notified_at; a scheduled pass clears it).
 */
export async function recordMissed(
  j: Pick<Journey, 'id' | 'app_id' | 'environment_id' | 'name' | 'on_fail'>,
  sourceKey: string,
  now: number,
  reason: string,
  deps: Pick<AlertDeps, 'notify'> = {}
): Promise<boolean> {
  const key = sourceKey.slice(0, 120)
  if (!(await db(RUNS).where({ source_key: key }).first('id'))) {
    try {
      await db(RUNS).insert({
        journey_id: j.id,
        app_id: j.app_id,
        environment_id: j.environment_id,
        source_key: key,
        trigger_kind: 'schedule',
        status: 'missed',
        on_fail: j.on_fail,
        reason,
        due_at: new Date(now),
        finished_at: new Date(now),
        created_at: new Date(now)
      })
    } catch {
      // another process recorded the same slot
    }
  }
  return noteMissed(j, reason, now, deps)
}

async function noteMissed(
  j: Pick<Journey, 'id' | 'app_id' | 'environment_id' | 'name'>,
  reason: string,
  now: number,
  deps: Pick<AlertDeps, 'notify'> = {}
): Promise<boolean> {
  const claimed = await db(JOURNEYS)
    .where({ id: j.id })
    .whereNull('missed_notified_at')
    .update({ missed_notified_at: new Date(now) })
    .catch(() => 0)
  if (!claimed) return false
  const key = await envKey(j.environment_id)
  await (deps.notify ?? notifyPeople)(j.app_id, {
    subject: `Browser journey missed its schedule: ${j.name} on ${key}`,
    message:
      `${j.name} on ${key}: ${reason}. Scheduled monitoring is not running as set; check the Hub’s journey load on the Smoke checks page.`.slice(
        0,
        1000
      ),
    urgent: false,
    path: `/hub/smoke?env=${j.environment_id}&journey=${j.id}`
  }).catch(() => undefined)
  return true
}

/** Queues a run of one journey now (Run now). */
export async function queueManualJourneyRun(
  j: Journey,
  userId: string | null,
  now = Date.now()
): Promise<number> {
  const id = await queueJourneyRun({
    journey: j,
    sourceKey: `manual:${randomUUID()}`,
    trigger: 'manual',
    dueAt: new Date(now),
    createdBy: userId
  })
  if (id == null) throw new Error('the run could not be queued')
  return id
}

// ─── Running ───────────────────────────────────────────────────────────────────

export interface ShotStorage {
  put(key: string, buf: Buffer, mime: string): Promise<void>
  delete(key: string): Promise<void>
}

function defaultStorage(): ShotStorage {
  return {
    put: async (key, buf, mime) =>
      (await import('../../storage/index.js')).getStorage().put(key, buf, mime),
    delete: async (key) => (await import('../../storage/index.js')).getStorage().delete(key)
  }
}

export interface AlertDeps {
  notify?: (
    appId: number,
    n: { subject: string; message: string; urgent: boolean; path: string }
  ) => Promise<unknown>
  /** The app's on-call page; null = no rota (the caller falls back to notify). */
  page?: (e: {
    appId: number
    envId: number
    kind: string
    subject: string
    message: string
    path: string
    severity: string
  }) => Promise<number | null>
  closePages?: (appId: number, envId: number, kind: string) => Promise<unknown>
  /** Opens an incident; answers its id. */
  openIncident?: (o: {
    app_id: number
    environment_id: number
    title: string
    severity: 'sev2' | 'sev3'
    summary: string
  }) => Promise<number>
  /** Whether incident `id` is still open. */
  incidentOpen?: (id: number) => Promise<boolean>
  incidentNote?: (id: number, text: string) => Promise<unknown>
  /** Whether the environment's automatic rollback rule watches this promotion now. */
  watched?: (deployId: number) => Promise<boolean>
}

export interface JourneyRunDeps extends AlertDeps {
  now(): number
  /**
   * Runs one job in an isolated child process (journey-child.ts); null = this process has no
   * browser (the run stays queued). Default: the real child where the image has Chromium.
   */
  isolate?: IsolateFn | null
  link?: VerifyLinkDeps
  storage?: ShotStorage
  /** The SSRF-checked address of the environment's host. */
  resolveHost?: (host: string) => Promise<{ address: string; family: 4 | 6 }>
  production?: (envId: number) => Promise<boolean>
}

/** A job as the Hub hands it over: the child adds the Chromium path and the sandbox choice. */
export type IsolatedJob = Omit<
  ChildJob,
  'executable_path' | 'sandbox' | 'sandbox_kind' | 'sandbox_helper' | 'profile_dir'
>
export type IsolateFn = ((job: IsolatedJob) => Promise<IsolatedRun>) & {
  /** Set when journeys may not run here at all (no Chromium sandbox, no operator opt-in). */
  refusal?: { code: string; message: string } | null
}

export const SANDBOX_UNAVAILABLE = 'JOURNEY_SANDBOX_UNAVAILABLE'
export const SANDBOX_REFUSAL =
  'Chromium’s sandbox cannot start on this Hub (it runs as root, or user namespaces are off), and journeys do not run without it. The operator can run the Hub as a non-root user with user namespaces allowed (e.g. a seccomp profile that permits them), or set HUB_JOURNEYS_UNSANDBOXED=on to accept reduced isolation.'

/** The real isolation, or null when this process has no Chromium (lazy: puppeteer stays off the import path). */
export async function localIsolate(): Promise<IsolateFn | null> {
  const { journeyIsolation, runJourneyIsolated } = await import('./journey-child.js')
  const iso = await journeyIsolation()
  if (!iso) return null
  const mode = iso.sandbox
  const fn: IsolateFn = (job) =>
    mode
      ? runJourneyIsolated({
          ...job,
          executable_path: iso.executablePath,
          sandbox: mode,
          sandbox_kind: iso.kind,
          sandbox_helper: iso.helper
        })
      : Promise.resolve({ result: null, problem: SANDBOX_REFUSAL, killed: false })
  fn.refusal = mode ? null : { code: SANDBOX_UNAVAILABLE, message: SANDBOX_REFUSAL }
  return fn
}

/** The lifetime a run asks its key for: the journey's limit plus a little (the app caps it). */
export const keyTtlSeconds = (maxSeconds: number) => Math.min(150, maxSeconds + 20)

/** Ends a run's key on the app; tries twice (it expires on its own in at most 150 s anyway). */
async function endKeyWithRetry(
  target: Parameters<typeof callVerify>[0],
  key: string,
  link?: VerifyLinkDeps
): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    const res = await callVerify(target, 'browser-key/end', { key }, link).catch(() => null)
    if (res?.state === 'ok') return true
  }
  return false
}

async function notifyPeople(
  appId: number,
  n: { subject: string; message: string; urgent: boolean; path: string }
): Promise<unknown> {
  return deliverHubNotice(await hubEventRecipients(appId), {
    subject: n.subject,
    message: n.message,
    path: n.path,
    urgent: n.urgent,
    source: { kind: 'hub', label: 'journey_failed', id: appId },
    why: 'You are a Hub administrator or an owner of this app.'
  })
}

/** App refusal codes of a journey key the run keeps as its own code. */
const KEY_CODES = new Set(['JOURNEY_KEY_UNBINDABLE', 'JOURNEYS_NOT_ALLOWED', 'JOURNEY_KEYS_BUSY'])

function keyWords(r: VerifyLinkResult): string {
  if (r.code === 'JOURNEY_KEY_UNBINDABLE')
    return 'the app cannot bind a sign-in key to the Hub’s address (an IPv6 address, or a proxy the app does not trust): sign-in refused'
  if (r.code === 'JOURNEYS_NOT_ALLOWED')
    return 'the app has not allowed Hub browser journeys (an administrator of the app turns them on)'
  switch (r.state) {
    case 'no_link':
      return 'the Hub has no link to this environment, so it cannot sign in'
    case 'refused':
      return r.code === 'JOURNEY_KEYS_BUSY'
        ? 'the app has too many journeys signed in at once'
        : 'the app refused the Hub’s link token'
    case 'too_old':
      return 'the app cannot sign a journey in (it runs a version before 0.3.226)'
    case 'unreachable':
      return 'the app did not answer over its link'
    default:
      return r.code?.startsWith('SMOKE_')
        ? `the app refused its smoke service account (${r.code})`
        : r.code === 'JOURNEY_KEYS_BUSY'
          ? 'the app has too many journeys signed in at once'
          : 'the app could not sign the journey in'
  }
}

function addressWords(err: unknown): string {
  const msg = String((err as { message?: unknown } | null)?.message ?? '')
  if (/private|reserved|loopback/i.test(msg))
    return 'its address is private: add the host to SSRF_ALLOW_HOSTS on the Hub'
  if (/resolved/i.test(msg)) return 'its host name does not resolve'
  return 'its address could not be checked'
}

const TRIGGER_WORDS: Record<JourneyTrigger, string> = {
  promote: 'the promotion',
  rollback: 'the rollback',
  apply: 'Apply now',
  extension: 'an extension deploy',
  move: 'the move',
  upgrade: 'the shared deployment’s upgrade',
  manual: 'a run by hand',
  resource: 'a resource change',
  failover: 'the failover',
  reboot: 'a host reboot',
  schedule: 'its scheduled run'
}

/**
 * Claims a queued run (queued → running) only while fewer than MAX_PARALLEL runs with a live
 * heartbeat are running — the count is inside the same UPDATE (a derived table, so MySQL accepts
 * it), so two claims at once cannot both pass it.
 */
async function claimRun(id: number, now: number): Promise<boolean> {
  const n = await db(RUNS)
    .where({ id, status: 'queued' })
    .whereRaw(
      `(SELECT COUNT(*) FROM (SELECT id FROM ${RUNS} WHERE status = ? AND heartbeat_at >= ?) busy) < ?`,
      ['running', new Date(now - RUN_STALE_MS), MAX_PARALLEL]
    )
    .update({
      status: 'running',
      claimed_at: new Date(now),
      heartbeat_at: new Date(now),
      started_at: new Date(now)
    })
  return Number(n) > 0
}

async function envKey(envId: number): Promise<string> {
  const e = (await db(ENVS).where({ id: envId }).first('key')) as { key: string } | undefined
  return e ? String(e.key) : `#${envId}`
}

/**
 * Claims one queued run (queued → running) and runs it. False when someone else had it, when this
 * process has no browser, or when MAX_PARALLEL runs are already going (it stays queued).
 */
export async function executeJourneyRun(id: number, deps: JourneyRunDeps): Promise<boolean> {
  const isolate = deps.isolate === undefined ? await localIsolate() : deps.isolate
  if (!isolate) return false
  const now = deps.now()
  if (!(await claimRun(id, now))) return false
  const row = (await db(RUNS).where({ id }).first()) as Record<string, unknown>
  const run = journeyRunFromRow(row)
  const snap = parse<Snapshot | null>(row.journey, null)
  const steps = stepsFromJson(snap?.steps)
  const production = await (deps.production ?? envIsProduction)(run.environment_id)
  const key = await envKey(run.environment_id)

  let outcome: JourneyOutcome
  let sandbox: 'on' | 'suid-sandbox' | 'off' | null = null
  let code: string | null = null
  const early = (reason: string): JourneyOutcome => ({
    status: 'unverified',
    steps: [],
    ms: 0,
    blocked_hosts: [],
    failed_step: null,
    reason,
    shots: []
  })
  const refused = productionRefusal(
    { steps, writes_allowed: snap?.writes_allowed === true },
    production
  )
  const target = await verifyTarget(run.environment_id)
  let origin: string | null = null
  try {
    const u = target ? new URL(target.base_url) : null
    origin = u && (u.protocol === 'https:' || u.protocol === 'http:') ? u.origin : null
  } catch {
    origin = null
  }
  if (!snap || !steps.length) outcome = early('The journey had no steps to run')
  else if (refused) outcome = early(`Refused: ${refused.message}`)
  else if (isolate.refusal) {
    // Fail closed: no sandbox, no operator opt-in — nothing is spawned, no key is minted.
    outcome = early(isolate.refusal.message)
    code = isolate.refusal.code
  } else if (!target || !origin) outcome = early('The environment has no usable address')
  else {
    let pin: { address: string; family: 4 | 6 } | null = null
    let addressProblem: string | null = null
    try {
      pin = await (deps.resolveHost ?? resolveCheckedHost)(new URL(origin).hostname)
    } catch (err) {
      addressProblem = addressWords(err)
    }
    if (addressProblem) outcome = early(`The journey could not start: ${addressProblem}`)
    else {
      const storage = deps.storage ?? defaultStorage()
      const folder = `hub-journeys/${id}-${randomBytes(12).toString('hex')}`
      // The run's key is minted HERE (the Hub process holds the link token) and handed to the
      // child only; it is ended below whatever the child did — finished, failed or killed.
      let key: string | null = null
      let keyError: string | null = null
      if (steps.some((s) => s.kind === 'sign_in')) {
        const res = await callVerify(
          target,
          'browser-key',
          { ttl_seconds: keyTtlSeconds(snap.max_seconds) },
          deps.link
        )
        const k = (res.body as { key?: unknown } | null)?.key
        if (res.state === 'ok' && typeof k === 'string' && /^nvk_[a-f0-9]{32}$/.test(k)) key = k
        else {
          keyError = keyWords(res)
          if (res.code && KEY_CODES.has(res.code)) code = res.code
        }
      }
      const beat = setInterval(() => {
        void db(RUNS)
          .where({ id, status: 'running' })
          .update({ heartbeat_at: new Date(deps.now()) })
          .catch(() => undefined)
      }, 30_000)
      let isolated: IsolatedRun
      try {
        isolated = await isolate({
          origin,
          pin,
          steps,
          viewport: snap.viewport === 'phone' ? 'phone' : 'desktop',
          max_seconds: snap.max_seconds,
          // Production and not marked writes allowed: the browser itself sends no write.
          read_only: production && snap.writes_allowed !== true,
          key,
          key_error: keyError
        })
      } catch {
        isolated = { result: null, problem: 'the journey runner failed', killed: false }
      } finally {
        clearInterval(beat)
        if (key) await endKeyWithRetry(target, key, deps.link)
      }
      if (isolated.result) {
        const stored: string[] = []
        for (const [n, b64] of isolated.result.shots.entries()) {
          const k = `${folder}/${n}.jpg`
          try {
            if (!b64) throw new Error('no picture')
            await storage.put(k, Buffer.from(b64, 'base64'), 'image/jpeg')
            stored.push(k)
          } catch {
            stored.push('')
          }
        }
        outcome = { ...isolated.result.outcome, shots: stored }
        sandbox = isolated.result.sandbox
        code = isolated.result.code ?? code
      } else outcome = early(`The journey could not run: ${isolated.problem ?? 'no answer'}`)
    }
  }

  const written = await db(RUNS)
    .where({ id, status: 'running' })
    .update({
      status: outcome.status,
      steps: JSON.stringify(outcome.steps),
      shots: JSON.stringify(outcome.shots),
      blocked_hosts: JSON.stringify(outcome.blocked_hosts.map((h) => h.slice(0, 90)).slice(0, 10)),
      ms: outcome.ms,
      failed_step: outcome.failed_step,
      reason: outcome.reason.slice(0, 1000),
      sandbox,
      code,
      finished_at: new Date(deps.now())
    })
  if (!Number(written)) {
    // The run was healed or its journey deleted meanwhile: no row lists these pictures any more.
    const storage = deps.storage ?? defaultStorage()
    for (const k of outcome.shots) if (k) await storage.delete(k).catch(() => undefined)
    return true
  }
  if (run.trigger === 'schedule' && outcome.status === 'passed')
    await db(JOURNEYS)
      .where({ id: run.journey_id })
      .update({ missed_notified_at: null })
      .catch(() => undefined)
  const name = snap?.name ?? `Journey ${run.journey_id}`
  await logActivity({
    action: `hub-journey-${outcome.status}`,
    user: run.created_by,
    collection: RUNS,
    item: String(id),
    comment: `${name} on ${key} after ${TRIGGER_WORDS[run.trigger]}: ${outcome.reason}`.slice(
      0,
      1000
    ),
    origin: run.created_by ? undefined : 'machine'
  })
  const path = `/hub/smoke?env=${run.environment_id}&journey=${run.journey_id}&jrun=${id}`
  if (run.trigger === 'schedule')
    await afterScheduled(run, outcome, { name, key, production, path }, deps).catch(() => undefined)
  else await afterTriggered(run, outcome, { name, key, production, path }, deps)
  return true
}

interface Facts {
  name: string
  key: string
  production: boolean
  path: string
}

/** After a deploy / move / upgrade / Run now: like a smoke run's failure notice. */
async function afterTriggered(
  run: JourneyRun,
  outcome: JourneyOutcome,
  f: Facts,
  deps: JourneyRunDeps
): Promise<void> {
  const notify = deps.notify ?? notifyPeople
  if (outcome.status === 'unverified') {
    await notify(run.app_id, {
      subject: `Browser journey could not run: ${f.name} on ${f.key}`,
      message:
        `${f.name} on ${f.key} after ${TRIGGER_WORDS[run.trigger]}: ${outcome.reason}. Nothing was rolled back.`.slice(
          0,
          1000
        ),
      urgent: false,
      path: f.path
    }).catch(() => undefined)
    return
  }
  if (outcome.status !== 'failed') return
  let tail = ''
  if (run.on_fail === 'rollback' && run.trigger === 'promote' && run.deploy_id != null) {
    const watched = await (deps.watched ?? defaultWatched)(run.deploy_id).catch(() => false)
    tail = watched
      ? ' Its automatic rollback rule rolls it back to the version it ran before.'
      : ' It is NOT rolled back: no automatic rollback rule watches this promotion now.'
  }
  const version = run.version ? ` (${run.version})` : ''
  await notify(run.app_id, {
    subject: `Browser journey failed: ${f.name} on ${f.key}`,
    message:
      `${f.name} on ${f.key}${version} after ${TRIGGER_WORDS[run.trigger]}: ${outcome.reason}.${tail}`.slice(
        0,
        1000
      ),
    urgent: f.production || run.on_fail === 'rollback',
    path: f.path
  }).catch(() => undefined)
}

async function defaultWatched(deployId: number): Promise<boolean> {
  const { openWatches, WATCHES } = await import('../releases/auto-rollback.js')
  await openWatches().catch(() => 0)
  return !!(await db(WATCHES).where({ deploy_id: deployId, status: 'watching' }).first('id'))
}

/** The page kind of a journey's scheduled failures (32 characters at most). */
export const pageKind = (journeyId: number) => `journey:${journeyId}`.slice(0, 32)

async function defaultPage(e: Parameters<NonNullable<AlertDeps['page']>>[0]) {
  const { routeToOnCall } = await import('../incident/paging.js')
  return routeToOnCall(e)
}

async function defaultClosePages(appId: number, envId: number, kind: string) {
  const { closeAlertPages } = await import('../incident/paging.js')
  return closeAlertPages(appId, envId, kind)
}

async function defaultOpenIncident(
  o: Parameters<NonNullable<AlertDeps['openIncident']>>[0]
): Promise<number> {
  const { openIncident } = await import('../incident/incidents.js')
  const inc = await openIncident(
    { ...o, banner_text: null, freeze: false, page: true },
    // Opened by the Hub itself: no person (opened_by null).
    ''
  )
  return inc.id
}

async function defaultIncidentOpen(id: number): Promise<boolean> {
  const { readIncident } = await import('../incident/store.js')
  return (await readIncident(id))?.status === 'open'
}

async function defaultIncidentNote(id: number, text: string) {
  const { addEvent } = await import('../incident/store.js')
  return addEvent(id, 'note', text, null)
}

/**
 * A scheduled run's outcome on the journey's failure streak: an unverified run changes nothing; a
 * pass ends the streak (closing the journey's pages and saying it recovered if it had alerted); a
 * failure adds one, and at `alert_after` in a row the journey's alert fires ONCE per streak (the
 * alerted_at claim makes that hold across processes).
 */
export async function afterScheduled(
  run: Pick<JourneyRun, 'journey_id' | 'app_id' | 'environment_id'>,
  outcome: Pick<JourneyOutcome, 'status' | 'reason'>,
  f: Facts,
  deps: AlertDeps & { now(): number }
): Promise<'none' | 'recovered' | 'counted' | 'alerted'> {
  if (outcome.status === 'unverified') return 'none'
  const j = await readJourney(run.journey_id)
  if (!j) return 'none'
  const notify = deps.notify ?? notifyPeople
  if (outcome.status === 'passed') {
    if (!j.fail_streak && !j.alerted_at) return 'none'
    await db(JOURNEYS).where({ id: j.id }).update({ fail_streak: 0, alerted_at: null })
    if (!j.alerted_at) return 'none'
    await (deps.closePages ?? defaultClosePages)(j.app_id, j.environment_id, pageKind(j.id)).catch(
      () => undefined
    )
    if (j.incident_id != null)
      await (deps.incidentNote ?? defaultIncidentNote)(
        j.incident_id,
        `Browser journey “${f.name}” passed again.`
      ).catch(() => undefined)
    await notify(j.app_id, {
      subject: `Browser journey recovered: ${f.name} on ${f.key}`,
      message: `${f.name} on ${f.key} passed again after ${j.fail_streak} failed scheduled run${
        j.fail_streak === 1 ? '' : 's'
      }.`,
      urgent: false,
      path: f.path
    }).catch(() => undefined)
    return 'recovered'
  }
  const streak = j.fail_streak + 1
  await db(JOURNEYS).where({ id: j.id }).update({ fail_streak: streak })
  if (streak < j.alert_after || j.alerted_at) return 'counted'
  const claimed = await db(JOURNEYS)
    .where({ id: j.id })
    .whereNull('alerted_at')
    .update({ alerted_at: new Date(deps.now()) })
  if (!claimed) return 'counted'
  const subject = `Browser journey failing: ${f.name} on ${f.key}`
  const message =
    `${f.name} on ${f.key} failed ${streak} scheduled run${streak === 1 ? '' : 's'} in a row: ${outcome.reason}`.slice(
      0,
      1000
    )
  const severity: 'sev2' | 'sev3' = f.production ? 'sev2' : 'sev3'
  if (j.alert === 'incident') {
    const open =
      j.incident_id != null &&
      (await (deps.incidentOpen ?? defaultIncidentOpen)(j.incident_id).catch(() => false))
    if (open && j.incident_id != null) {
      await (deps.incidentNote ?? defaultIncidentNote)(j.incident_id, message).catch(
        () => undefined
      )
      return 'alerted'
    }
    try {
      const incidentId = await (deps.openIncident ?? defaultOpenIncident)({
        app_id: j.app_id,
        environment_id: j.environment_id,
        title: subject.slice(0, 200),
        severity,
        summary: message
      })
      await db(JOURNEYS).where({ id: j.id }).update({ incident_id: incidentId })
      return 'alerted'
    } catch {
      // Falls through to a notice: an alert is never lost to an incident that could not open.
    }
  }
  if (j.alert === 'page' || j.alert === 'incident') {
    const handed = await (deps.page ?? defaultPage)({
      appId: j.app_id,
      envId: j.environment_id,
      kind: pageKind(j.id),
      subject,
      message,
      path: f.path,
      severity
    }).catch(() => null)
    if (handed != null) return 'alerted'
  }
  await notify(j.app_id, { subject, message, urgent: true, path: f.path }).catch(() => undefined)
  return 'alerted'
}

/**
 * Settles what a stopped process or a busy / browser-less Hub left: running runs whose heartbeat
 * stopped (unverified — never a verdict on the app), and due runs nobody claimed within
 * UNCLAIMED_MS: a SCHEDULED one is `missed` (said, and told once per run of misses), any other
 * unverified.
 */
export async function healJourneyRuns(
  now: number,
  deps: Pick<AlertDeps, 'notify'> = {}
): Promise<number> {
  const lateScheduled = (await db(RUNS)
    .where({ status: 'queued', trigger_kind: 'schedule' })
    .where('due_at', '<', new Date(now - UNCLAIMED_MS))
    .select('id', 'journey_id')) as Array<{ id: number; journey_id: number }>
  let missed = 0
  for (const r of lateScheduled) {
    const n = await db(RUNS)
      .where({ id: r.id, status: 'queued' })
      .update({ status: 'missed', reason: MISSED_UNCLAIMED, finished_at: new Date(now) })
    if (!Number(n)) continue
    missed++
    const j = await readJourney(Number(r.journey_id))
    if (j) await noteMissed(j, MISSED_UNCLAIMED, now, deps)
  }
  const stale = await db(RUNS)
    .where({ status: 'running' })
    .where('heartbeat_at', '<', new Date(now - RUN_STALE_MS))
    .update({
      status: 'unverified',
      reason: 'The Hub stopped during this run — run it again',
      finished_at: new Date(now)
    })
  const unclaimed = await db(RUNS)
    .where({ status: 'queued' })
    .where('due_at', '<', new Date(now - UNCLAIMED_MS))
    .update({
      status: 'unverified',
      reason:
        'No Hub process with a browser picked this run up within 10 minutes (journeys run only where the Hub image has Chromium)',
      finished_at: new Date(now)
    })
  return Number(stale) + Number(unclaimed) + missed
}

/**
 * Runs the queued runs that are due, oldest first, MAX_PARALLEL at a time (each lane takes the next
 * one; the claim itself keeps the Hub-wide cap), starting none after JOURNEY_TICK_BUDGET_MS. Each
 * finished run tells the cron watchdog the tick is making progress.
 */
export async function runDueJourneyRuns(
  deps: JourneyRunDeps,
  max = 10,
  progress: () => void = noteCronProgress
): Promise<number> {
  const started = deps.now()
  const due = (await db(RUNS)
    .where({ status: 'queued' })
    .where('due_at', '<=', new Date(started))
    .orderBy('due_at', 'asc')
    .limit(max)
    .select('id')) as Array<{ id: number }>
  let n = 0
  let next = 0
  const lane = async () => {
    while (next < due.length) {
      if (deps.now() - started > JOURNEY_TICK_BUDGET_MS) return
      const id = Number(due[next++].id)
      if (await executeJourneyRun(id, deps).catch(() => false)) n++
      progress()
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, due.length) }, lane))
  return n
}

/** Removes runs older than KEEP_RUNS_MS with their pictures (at most 200 a tick). */
export async function pruneJourneyRuns(
  now: number,
  storage: ShotStorage = defaultStorage()
): Promise<number> {
  const old = (await db(RUNS)
    .whereNotIn('status', ['queued', 'running'])
    .where('created_at', '<', new Date(now - KEEP_RUNS_MS))
    .orderBy('id', 'asc')
    .limit(200)
    .select('id', 'shots')) as Array<{ id: number; shots: unknown }>
  for (const r of old)
    for (const key of parse<string[]>(r.shots, [])) await storage.delete(key).catch(() => undefined)
  if (!old.length) return 0
  await db(RUNS)
    .whereIn(
      'id',
      old.map((r) => Number(r.id))
    )
    .delete()
  return old.length
}

export interface JourneyTickResult {
  queued: number
  ran: number
  healed: number
  pruned: number
  errors: string[]
}

/** The `hub-verify-journeys` minute (one leader; croner never overlaps it). */
export async function journeyTick(
  deps: JourneyRunDeps = { now: () => Date.now() }
): Promise<JourneyTickResult> {
  const out: JourneyTickResult = { queued: 0, ran: 0, healed: 0, pruned: 0, errors: [] }
  const part = async (name: string, fn: () => Promise<number>, set: (n: number) => void) => {
    try {
      set(await fn())
    } catch (err) {
      out.errors.push(`${name}: ${(err as Error | null)?.name ?? 'Error'}`)
    }
  }
  const now = deps.now()
  await part(
    'deploys',
    () => queueDeployJourneyRuns(now),
    (n) => (out.queued += n)
  )
  await part(
    'schedule',
    () => queueScheduledRuns(now, deps),
    (n) => (out.queued += n)
  )
  await part(
    'heal',
    () => healJourneyRuns(now, deps),
    (n) => (out.healed = n)
  )
  await part(
    'run',
    () => runDueJourneyRuns(deps),
    (n) => (out.ran = n)
  )
  await part(
    'prune',
    () => pruneJourneyRuns(now, deps.storage),
    (n) => (out.pruned = n)
  )
  return out
}
