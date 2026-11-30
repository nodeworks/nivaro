import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { iso, jsonOf } from './kind.js'
import type { CodePlan } from './types.js'

/** nivaro_hub_code_runs / nivaro_hub_code_events (migration 598). */

export const RUNS = 'nivaro_hub_code_runs'
export const EVENTS = 'nivaro_hub_code_events'

export type RunKind = 'export' | 'apply'
export type RunStatus =
  | 'planned'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'stale'
  | 'interrupted'
  | 'cancelled'
  | 'exported'
  | 'unchanged'

export interface StepResult {
  op: string
  label: string
  what: string
  method: string
  path: string
  status: number | null
  ok: boolean
  code?: string | null
  message?: string | null
  at: string
}

export interface CodeRun {
  id: number
  kind: RunKind
  status: RunStatus
  trigger: string
  source_ref: string | null
  source_sha: string | null
  mr_iid: number | null
  branch: string | null
  plan: CodePlan | null
  plan_hash: string | null
  steps: StepResult[]
  ops_total: number
  ops_done: number
  error_code: string | null
  error: string | null
  requested_by: string | null
  confirmed_by: string | null
  acted_as: string | null
  started_at: string | null
  finished_at: string | null
  heartbeat_at: string | null
  created_at: string | null
}

export function runFromRow(r: Record<string, unknown>): CodeRun {
  return {
    id: Number(r.id),
    kind: r.kind === 'export' ? 'export' : 'apply',
    status: String(r.status) as RunStatus,
    trigger: String(r.trigger_kind ?? 'manual'),
    source_ref: (r.source_ref as string | null) ?? null,
    source_sha: (r.source_sha as string | null) ?? null,
    mr_iid: r.mr_iid == null ? null : Number(r.mr_iid),
    branch: (r.branch as string | null) ?? null,
    plan: jsonOf<CodePlan | null>(r.plan, null),
    plan_hash: (r.plan_hash as string | null) ?? null,
    steps: jsonOf<StepResult[]>(r.steps, []),
    ops_total: Number(r.ops_total ?? 0),
    ops_done: Number(r.ops_done ?? 0),
    error_code: (r.error_code as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    requested_by: (r.requested_by as string | null) ?? null,
    confirmed_by: (r.confirmed_by as string | null) ?? null,
    acted_as: (r.acted_as as string | null) ?? null,
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    heartbeat_at: iso(r.heartbeat_at),
    created_at: iso(r.created_at)
  }
}

const uuidOrNull = (v: string | null | undefined) => (v && /^[0-9a-f-]{36}$/i.test(v) ? v : null)

export async function insertRun(r: {
  kind: RunKind
  status: RunStatus
  trigger: string
  source_ref?: string | null
  source_sha?: string | null
  mr_iid?: number | null
  branch?: string | null
  plan?: CodePlan | null
  requested_by?: string | null
  error_code?: string | null
  error?: string | null
}): Promise<number> {
  const now = new Date()
  const applied = r.plan ? r.plan.counts.create + r.plan.counts.update + r.plan.counts.delete : 0
  return Number(
    await insertReturningId(db, RUNS, {
      kind: r.kind,
      status: r.status,
      trigger_kind: r.trigger,
      source_ref: r.source_ref?.slice(0, 200) ?? null,
      source_sha: r.source_sha ?? null,
      mr_iid: r.mr_iid ?? null,
      branch: r.branch?.slice(0, 200) ?? null,
      plan: r.plan ? JSON.stringify(r.plan) : null,
      plan_hash: r.plan?.hash ?? null,
      steps: '[]',
      ops_total: applied,
      ops_done: 0,
      error_code: r.error_code ?? null,
      error: r.error?.slice(0, 1000) ?? null,
      requested_by: uuidOrNull(r.requested_by),
      created_at: now,
      updated_at: now
    })
  )
}

export async function readRun(id: number): Promise<CodeRun | null> {
  const r = (await db(RUNS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

export async function listRuns(o: { limit?: number; kind?: RunKind } = {}): Promise<CodeRun[]> {
  const q = db(RUNS)
    .orderBy('id', 'desc')
    .limit(Math.max(1, Math.min(100, o.limit ?? 30)))
  if (o.kind) q.where({ kind: o.kind })
  return ((await q) as Array<Record<string, unknown>>).map((r) => {
    // Lists carry the counts, not the whole plan.
    const run = runFromRow(r)
    return run.plan
      ? { ...run, plan: { ...run.plan, ops: [], refusals: run.plan.refusals.slice(0, 3) } }
      : run
  })
}

/** Compare-and-set on status (a run moves forward once). */
export async function casRun(
  id: number,
  from: RunStatus[],
  patch: Record<string, unknown>
): Promise<boolean> {
  const n = await db(RUNS)
    .where({ id })
    .whereIn('status', from)
    .update({ ...patch, updated_at: new Date() })
  return Number(n) > 0
}

export async function patchRun(id: number, patch: Record<string, unknown>): Promise<void> {
  await db(RUNS)
    .where({ id })
    .update({ ...patch, updated_at: new Date() })
}

/** The newest planned apply of a commit (a webhook and the poll make one per commit). */
export async function plannedFor(sha: string): Promise<CodeRun | null> {
  const r = (await db(RUNS)
    .where({ kind: 'apply', source_sha: sha })
    .whereIn('trigger_kind', ['webhook', 'poll'])
    .orderBy('id', 'desc')
    .first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

/** Records a delivery or a posted comment once; false = seen before. */
export async function noteEvent(e: {
  kind: string
  uuid: string
  mr_iid?: number | null
  sha?: string | null
  outcome?: string | null
  detail?: string | null
}): Promise<boolean> {
  try {
    await db(EVENTS).insert({
      kind: e.kind.slice(0, 32),
      event_uuid: e.uuid.slice(0, 100),
      mr_iid: e.mr_iid ?? null,
      sha: e.sha?.slice(0, 64) ?? null,
      outcome: e.outcome?.slice(0, 32) ?? null,
      detail: e.detail?.slice(0, 500) ?? null,
      created_at: new Date()
    })
    return true
  } catch {
    return false
  }
}

/** Forgets a claim (planning or posting failed): the next delivery or poll tries again. */
export async function dropEvent(uuid: string): Promise<void> {
  await db(EVENTS)
    .where({ event_uuid: uuid.slice(0, 100) })
    .delete()
}

export async function setEventOutcome(uuid: string, outcome: string, detail?: string | null) {
  await db(EVENTS)
    .where({ event_uuid: uuid.slice(0, 100) })
    .update({ outcome: outcome.slice(0, 32), detail: detail?.slice(0, 500) ?? null })
}

export async function recentEvents(limit = 20) {
  return (
    (await db(EVENTS).orderBy('id', 'desc').limit(limit)) as Array<Record<string, unknown>>
  ).map((e) => ({
    id: Number(e.id),
    kind: String(e.kind),
    mr_iid: e.mr_iid == null ? null : Number(e.mr_iid),
    sha: (e.sha as string | null) ?? null,
    outcome: (e.outcome as string | null) ?? null,
    detail: (e.detail as string | null) ?? null,
    at: iso(e.created_at)
  }))
}
