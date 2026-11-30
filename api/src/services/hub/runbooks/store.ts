import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import type { ArgValue } from './actions.js'
import { BUILTIN_RUNBOOKS, builtinRunbook } from './library.js'
import type { Audience, ParamDef, RunbookDef, RunbookInput, StepDef } from './validate.js'

/**
 * Runbook tables (migration 594): admin-defined runbooks and every run. Raw knex on the Hub's
 * own tables only. A run row never holds a credential: the person's session lives only in the
 * runner's memory while it runs.
 */

export const RUNBOOKS = 'nivaro_hub_runbooks'
export const RUNS = 'nivaro_hub_runbook_runs'

export type RunStatus =
  | 'awaiting_approval'
  | 'approved'
  | 'declined'
  | 'expired'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export const OPEN_STATUSES: readonly RunStatus[] = [
  'awaiting_approval',
  'approved',
  'running',
  'cancelling',
  'interrupted'
]

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface PlannedStep {
  index: number
  action: StepDef['action']
  label: string
  text: string
  args: Record<string, ArgValue>
  on_fail: 'stop' | 'continue'
  access: 'admin' | 'owner'
  /** The person who planned it may not run this step and the runbook lets it be skipped. */
  skip?: boolean
}

export interface StepResult {
  index: number
  state: StepState
  started_at: string | null
  finished_at: string | null
  ok?: boolean
  code?: string | null
  message?: string | null
  ref?: { kind: string; id: number } | null
  link?: string | null
}

export interface RunRow {
  id: number
  runbook_key: string
  runbook_name: string
  runbook_rev: number | null
  app_id: number
  environment_id: number
  incident_id: number | null
  status: RunStatus
  params: Record<string, ArgValue>
  plan: PlannedStep[]
  plan_hash: string | null
  steps: StepResult[]
  step_index: number
  error_code: string | null
  error: string | null
  requested_by: string | null
  requested_at: string | null
  approved_by: string | null
  approved_at: string | null
  declined_by: string | null
  decision_note: string | null
  started_by: string | null
  started_at: string | null
  /** The newest start or resume. */
  last_started_at: string | null
  /** Every start and resume (UTC ISO), newest last, at most START_LOG_MAX. */
  start_log: string[]
  finished_at: string | null
  heartbeat_at: string | null
  created_at: string | null
}

export const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function jsonOf<T>(v: unknown, fallback: T): T {
  if (v == null || v === '') return fallback
  if (typeof v !== 'string') return v as T
  try {
    return JSON.parse(v) as T
  } catch {
    return fallback
  }
}

const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

export function runbookFromRow(r: Record<string, unknown>): RunbookDef {
  return {
    id: Number(r.id),
    key: String(r.key),
    name: String(r.name ?? ''),
    description: (r.description as string | null) ?? null,
    app_id: r.app_id == null ? null : Number(r.app_id),
    environment_id: r.environment_id == null ? null : Number(r.environment_id),
    params: jsonOf<ParamDef[]>(r.params, []),
    steps: jsonOf<StepDef[]>(r.steps, []),
    audience: jsonOf<Audience[]>(r.audience, ['admins']),
    approval: bool(r.approval),
    cooldown_minutes: Number(r.cooldown_minutes ?? 5),
    max_per_hour: Number(r.max_per_hour ?? 6),
    enabled: bool(r.enabled),
    builtin: false,
    rev: Number(r.rev ?? 1)
  }
}

/** Every runbook (built-ins first), or only those that apply to one app / environment. */
export async function listRunbooks(scope?: {
  appId: number
  environmentId?: number | null
}): Promise<RunbookDef[]> {
  const q = db(RUNBOOKS).orderBy('name', 'asc').limit(500)
  if (scope) {
    q.where((w) => w.whereNull('app_id').orWhere('app_id', scope.appId))
    if (scope.environmentId != null)
      q.where((w) => w.whereNull('environment_id').orWhere('environment_id', scope.environmentId))
  }
  const rows = ((await q) as Array<Record<string, unknown>>).map(runbookFromRow)
  return [...BUILTIN_RUNBOOKS, ...rows]
}

export async function readRunbook(key: string): Promise<RunbookDef | null> {
  const b = builtinRunbook(key)
  if (b) return b
  const r = (await db(RUNBOOKS).where({ key }).first()) as Record<string, unknown> | undefined
  return r ? runbookFromRow(r) : null
}

function rowOf(v: RunbookInput): Record<string, unknown> {
  return {
    key: v.key,
    name: v.name,
    description: v.description,
    app_id: v.app_id,
    environment_id: v.environment_id,
    params: JSON.stringify(v.params),
    steps: JSON.stringify(v.steps),
    audience: JSON.stringify(v.audience),
    approval: v.approval,
    cooldown_minutes: v.cooldown_minutes,
    max_per_hour: v.max_per_hour,
    enabled: v.enabled
  }
}

export async function insertRunbook(v: RunbookInput, by: string): Promise<number> {
  const now = new Date()
  return Number(
    await insertReturningId(db, RUNBOOKS, {
      ...rowOf(v),
      rev: 1,
      created_by: by || null,
      updated_by: by || null,
      created_at: now,
      updated_at: now
    })
  )
}

/** Compare-and-set on `rev`: answers false when someone saved it since. */
export async function updateRunbook(
  id: number,
  rev: number,
  v: RunbookInput,
  by: string
): Promise<boolean> {
  const n = await db(RUNBOOKS)
    .where({ id, rev })
    .update({ ...rowOf(v), rev: rev + 1, updated_by: by || null, updated_at: new Date() })
  return Number(n) > 0
}

export async function deleteRunbook(id: number): Promise<boolean> {
  return Number(await db(RUNBOOKS).where({ id }).delete()) > 0
}

// ─── Runs ──────────────────────────────────────────────────────────────────

export function runFromRow(r: Record<string, unknown>): RunRow {
  return {
    id: Number(r.id),
    runbook_key: String(r.runbook_key),
    runbook_name: String(r.runbook_name ?? ''),
    runbook_rev: r.runbook_rev == null ? null : Number(r.runbook_rev),
    app_id: Number(r.app_id),
    environment_id: Number(r.environment_id),
    incident_id: r.incident_id == null ? null : Number(r.incident_id),
    status: String(r.status) as RunStatus,
    params: jsonOf<Record<string, ArgValue>>(r.params, {}),
    plan: jsonOf<PlannedStep[]>(r.plan, []),
    plan_hash: (r.plan_hash as string | null) ?? null,
    steps: jsonOf<StepResult[]>(r.steps, []),
    step_index: Number(r.step_index ?? 0),
    error_code: (r.error_code as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    requested_by: (r.requested_by as string | null) ?? null,
    requested_at: iso(r.requested_at),
    approved_by: (r.approved_by as string | null) ?? null,
    approved_at: iso(r.approved_at),
    declined_by: (r.declined_by as string | null) ?? null,
    decision_note: (r.decision_note as string | null) ?? null,
    started_by: (r.started_by as string | null) ?? null,
    started_at: iso(r.started_at),
    last_started_at: iso(r.last_started_at),
    start_log: jsonOf<string[]>(r.start_log, []),
    finished_at: iso(r.finished_at),
    heartbeat_at: iso(r.heartbeat_at),
    created_at: iso(r.created_at)
  }
}

export async function readRun(id: number): Promise<RunRow | null> {
  const r = (await db(RUNS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

export async function insertRun(row: Record<string, unknown>): Promise<number> {
  const now = new Date()
  return Number(
    await insertReturningId(db, RUNS, {
      ...row,
      params: JSON.stringify(row.params ?? {}),
      plan: JSON.stringify(row.plan ?? []),
      steps: JSON.stringify(row.steps ?? []),
      created_at: now,
      updated_at: now
    })
  )
}

/** Writes `patch` when the run is still in one of `expect` (compare-and-set on status). */
export async function patchRun(
  id: number,
  patch: Record<string, unknown>,
  expect?: readonly RunStatus[]
): Promise<boolean> {
  const row: Record<string, unknown> = { ...patch, updated_at: new Date() }
  for (const k of ['steps', 'plan', 'params', 'start_log'])
    if (k in row && typeof row[k] !== 'string') row[k] = JSON.stringify(row[k])
  const q = db(RUNS).where({ id })
  if (expect) q.whereIn('status', [...expect])
  return Number(await q.update(row)) > 0
}

/**
 * Compare-and-set on a run row, in ONE transaction: re-reads the row, refuses (false) unless its
 * status is one of `expect` and — when `expectFinishedAt` is given — it stopped at that same time
 * (a run resumed and stopped again since the caller looked has a newer finished_at), then writes
 * `patch(row)` guarded by the same status AND the finished_at it just read. Two callers at once:
 * exactly one write lands, the other answers false. The patch sees the fresh row, so a start_log
 * entry is appended to the committed log, never to a stale copy.
 */
export async function casRun(
  id: number,
  expect: readonly RunStatus[],
  expectFinishedAt: string | null | undefined,
  patch: (fresh: RunRow) => Record<string, unknown>
): Promise<boolean> {
  return db.transaction(async (trx) => {
    const raw = (await trx(RUNS).where({ id }).first()) as Record<string, unknown> | undefined
    if (!raw) return false
    const fresh = runFromRow(raw)
    if (!expect.includes(fresh.status)) return false
    if (expectFinishedAt !== undefined && fresh.finished_at !== expectFinishedAt) return false
    const row: Record<string, unknown> = { ...patch(fresh), updated_at: new Date() }
    for (const k of ['steps', 'plan', 'params', 'start_log'])
      if (k in row && typeof row[k] !== 'string') row[k] = JSON.stringify(row[k])
    const q = trx(RUNS)
      .where({ id })
      .whereIn('status', [...expect])
    if (raw.finished_at == null) q.whereNull('finished_at')
    else q.where('finished_at', raw.finished_at as string)
    return Number(await q.update(row)) > 0
  })
}

export async function listRuns(o: {
  appIds?: number[] | null
  environmentId?: number | null
  incidentId?: number | null
  limit?: number
}): Promise<RunRow[]> {
  const q = db(RUNS)
    .orderBy('id', 'desc')
    .limit(Math.min(o.limit ?? 50, 200))
  if (o.appIds) q.whereIn('app_id', o.appIds.length ? o.appIds : [-1])
  if (o.environmentId != null) q.where({ environment_id: o.environmentId })
  if (o.incidentId != null) q.where({ incident_id: o.incidentId })
  return ((await q) as Array<Record<string, unknown>>).map(runFromRow)
}

export const START_LOG_MAX = 50

/**
 * Starts AND resumes of one runbook on one environment since `since`, newest first (cooldown +
 * hourly cap): every run whose newest start is in the window, each start of its log counted.
 */
export async function startsSince(
  runbookKey: string,
  environmentId: number,
  since: Date
): Promise<Date[]> {
  const rows = (await db(RUNS)
    .where({ runbook_key: runbookKey, environment_id: environmentId })
    .whereNotNull('last_started_at')
    .where('last_started_at', '>=', since)
    .limit(200)
    .select('last_started_at', 'start_log')) as Array<Record<string, unknown>>
  const out: Date[] = []
  for (const r of rows) {
    const log = jsonOf<string[]>(r.start_log, [])
    const times = log.length ? log : [iso(r.last_started_at) ?? '']
    for (const t of times) {
      const d = new Date(t)
      if (!Number.isNaN(d.getTime()) && d.getTime() >= since.getTime()) out.push(d)
    }
  }
  return out.sort((a, b) => b.getTime() - a.getTime())
}

/** The open request (waiting for or holding an approval) for one runbook on one environment. */
export async function openRequestOf(
  runbookKey: string,
  environmentId: number
): Promise<RunRow | null> {
  const r = (await db(RUNS)
    .where({ runbook_key: runbookKey, environment_id: environmentId })
    .whereIn('status', ['awaiting_approval', 'approved'])
    .orderBy('id', 'desc')
    .first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

/** The environment's run that is live now (running / cancelling), if any. */
export async function liveRunOf(environmentId: number): Promise<RunRow | null> {
  const r = (await db(RUNS)
    .where({ environment_id: environmentId })
    .whereIn('status', ['running', 'cancelling'])
    .orderBy('id', 'desc')
    .first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}
