import { createHash } from 'node:crypto'
import { db } from '../../../db/index.js'
import { isAppOwner } from '../apps.js'
import { onCallAt } from '../incident/rota.js'
import { listOverrides, readIncident, readRota } from '../incident/store.js'
import { ACTIONS, type ActionContext, type ArgValue, type HubCall, isRefusal } from './actions.js'
import { liveRunOf, type PlannedStep, startsSince } from './store.js'
import { type Audience, type RunbookDef, resolveParams, stepArgs } from './validate.js'

/**
 * Planning one runbook run (Hub program 2, idea #18): runbook + environment + parameters (+ the
 * incident it is started from) → the steps in plain words with every argument resolved (dynamic
 * ones like "previous version" turned into a concrete value AS THE PERSON, through the same Hub
 * routes), whether the person may run each step, the blockers, approval and cooldown — and a
 * `plan_hash` over everything the run depends on. Start re-plans and refuses STALE_PLAN when the
 * hash moved (a new version landed, the runbook was edited, …).
 */

export class RunbookError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message)
  }
}

export interface Viewer {
  userId: string
  isAdmin: boolean
}

export interface PlanStep extends PlannedStep {
  allowed: boolean
  why: string | null
}

/**
 * Whether `approver` may approve a run as it is STORED: in the runbook's audience, and allowed
 * every step left that is NOT skipped in the requester's plan (the requester WILL run those).
 * The approver's own skip marks never excuse a step: a skippable step the requester runs must be
 * one the approver may run too.
 */
export async function approverMayApprove(
  rb: RunbookDef,
  run: { app_id: number; step_index: number; plan: Array<Pick<PlannedStep, 'access' | 'skip'>> },
  approver: Viewer,
  deps: PlanDeps = {}
): Promise<boolean> {
  if (!(await audienceOf(rb, run.app_id, approver, deps)).length) return false
  for (const s of run.plan.slice(run.step_index)) {
    if (s.skip) continue
    if (!(await mayRun(s.access, run.app_id, approver, deps))) return false
  }
  return true
}

/** Whether the person may run every step that does not skip itself for them. */
export async function canRunRunbook(
  rb: RunbookDef,
  appId: number,
  v: Viewer,
  deps: PlanDeps = {}
): Promise<boolean> {
  if (!rb.enabled) return false
  if (!(await audienceOf(rb, appId, v, deps)).length) return false
  for (const s of rb.steps) {
    if (s.if_not_allowed === 'skip') continue
    if (!(await mayRun(ACTIONS[s.action].access, appId, v, deps))) return false
  }
  return true
}

export interface RunbookPlan {
  runbook: { key: string; name: string; rev: number; builtin: boolean; description: string | null }
  app_id: number
  environment: { id: number; key: string }
  incident_id: number | null
  params: Record<string, ArgValue>
  steps: PlanStep[]
  blockers: Array<{ code: string; text: string }>
  approval: boolean
  /** What the person types to start (the environment key). */
  confirm: string
  /** When a cooldown / the hourly cap lets it run again (null: now). */
  next_start_at: string | null
  /** Why the person may run it: their audience. */
  as: Audience[]
  plan_hash: string
}

export interface PlanDeps {
  now?: () => number
  isOwner?: (appId: number, userId: string) => Promise<boolean>
  onCall?: (appId: number, now: number) => Promise<string | null>
  isDocker?: (envId: number) => Promise<boolean>
}

async function defaultOnCall(appId: number, now: number): Promise<string | null> {
  const rota = await readRota(appId)
  if (!rota) return null
  const overrides = await listOverrides(appId, new Date(now))
  return onCallAt(rota, overrides, now).user_id
}

async function defaultIsDocker(envId: number): Promise<boolean> {
  const { dockerTargetOf } = await import('../docker/stack-guards.js')
  return !!(await dockerTargetOf(envId).catch(() => null))
}

/** Which of the runbook's audiences the person is in for this app (empty: none). */
export async function audienceOf(
  rb: Pick<RunbookDef, 'audience'>,
  appId: number,
  v: Viewer,
  deps: PlanDeps = {}
): Promise<Audience[]> {
  const now = (deps.now ?? Date.now)()
  const out: Audience[] = []
  if (rb.audience.includes('admins') && v.isAdmin) out.push('admins')
  if (rb.audience.includes('owners') && (await (deps.isOwner ?? isAppOwner)(appId, v.userId)))
    out.push('owners')
  if (rb.audience.includes('on_call')) {
    const who = await (deps.onCall ?? defaultOnCall)(appId, now).catch(() => null)
    if (who && who.toLowerCase() === v.userId.toLowerCase()) out.push('on_call')
  }
  return out
}

/** Whether the person may run a step whose route allows `access` (owner = admins + owners). */
async function mayRun(
  access: 'admin' | 'owner',
  appId: number,
  v: Viewer,
  deps: PlanDeps
): Promise<boolean> {
  if (v.isAdmin) return true
  if (access === 'admin') return false
  return (deps.isOwner ?? isAppOwner)(appId, v.userId)
}

export function planHashOf(p: {
  key: string
  rev: number
  environment_id: number
  incident_id: number | null
  params: Record<string, ArgValue>
  steps: Array<Pick<PlannedStep, 'action' | 'args' | 'on_fail'>>
}): string {
  const canon = JSON.stringify({
    k: p.key,
    r: p.rev,
    e: p.environment_id,
    i: p.incident_id,
    p: Object.keys(p.params)
      .sort()
      .map((k) => [k, p.params[k]]),
    s: p.steps.map((s) => [
      s.action,
      Object.keys(s.args)
        .sort()
        .map((k) => [k, s.args[k]]),
      s.on_fail
    ])
  })
  return createHash('sha256').update(canon).digest('hex')
}

export interface PlanInput {
  runbook: RunbookDef
  environmentId: number
  incidentId: number | null
  params: unknown
  /** Resume: plan (and hash) only the steps from this index on; the ones before already ran. */
  from?: number
}

/**
 * The plan. Throws RunbookError for what makes no plan at all (unknown environment, not for this
 * person, a bad parameter); everything else is a blocker or a step marked not allowed.
 */
export async function planRunbook(
  input: PlanInput,
  viewer: Viewer,
  call: HubCall,
  deps: PlanDeps = {}
): Promise<RunbookPlan> {
  const now = (deps.now ?? Date.now)()
  const rb = input.runbook
  const env = (await db('nivaro_hub_environments')
    .where({ id: input.environmentId })
    .first('id', 'app_id', 'key', 'status')) as
    | { id: number; app_id: number; key: string; status: string | null }
    | undefined
  if (!env) throw new RunbookError(404, 'NOT_FOUND', 'Not found')
  const appId = Number(env.app_id)
  if (
    (rb.app_id != null && rb.app_id !== appId) ||
    (rb.environment_id != null && rb.environment_id !== Number(env.id))
  )
    throw new RunbookError(400, 'RUNBOOK_NOT_HERE', `${rb.name} is not for ${env.key}.`)
  const as = await audienceOf(rb, appId, viewer, deps)
  if (!as.length)
    throw new RunbookError(
      403,
      'RUNBOOK_NOT_FOR_YOU',
      `${rb.name} is for ${rb.audience.map((a) => (a === 'on_call' ? 'the person on call' : a)).join(', ')}.`
    )
  const blockers: Array<{ code: string; text: string }> = []
  if (!rb.enabled) blockers.push({ code: 'RUNBOOK_DISABLED', text: `${rb.name} is switched off.` })

  let incidentId: number | null = null
  if (input.incidentId != null) {
    const inc = await readIncident(input.incidentId)
    if (!inc || inc.app_id !== appId)
      throw new RunbookError(400, 'BAD_INCIDENT', 'That incident is not one of this app’s.')
    if (inc.status !== 'open')
      blockers.push({ code: 'INCIDENT_RESOLVED', text: 'That incident is resolved.' })
    incidentId = inc.id
  }

  const values = resolveParams(rb, input.params)
  if ('error' in values) throw new RunbookError(400, 'BAD_PARAMS', String(values.error))

  const docker = rb.steps.some((s) => ACTIONS[s.action].docker)
    ? await (deps.isDocker ?? defaultIsDocker)(Number(env.id))
    : true
  const ctx: ActionContext = {
    env: { id: Number(env.id), key: String(env.key), app_id: appId, docker },
    incidentId,
    confirm: String(env.key)
  }

  const steps: PlanStep[] = []
  const from = Math.max(0, Math.min(input.from ?? 0, rb.steps.length))
  for (let i = from; i < rb.steps.length; i++) {
    const s = rb.steps[i]
    const action = ACTIONS[s.action]
    let args = stepArgs(s, values)
    let why: string | null = null
    if ('error' in args) throw new RunbookError(400, 'BAD_PARAMS', String(args.error))
    const allowed = await mayRun(action.access, appId, viewer, deps)
    const skip = !allowed && s.if_not_allowed === 'skip'
    if (!allowed)
      why = skip
        ? action.access === 'admin'
          ? 'Skipped for you: only a Hub administrator may do this.'
          : 'Skipped for you: only an administrator or an owner of this app may do this.'
        : action.access === 'admin'
          ? 'Only a Hub administrator may do this.'
          : 'Only an administrator or an owner of this app may do this.'
    if (action.incident === 'required' && incidentId == null && !skip)
      blockers.push({
        code: 'NEEDS_INCIDENT',
        text: `${action.label}: start this from an incident.`
      })
    if (action.docker && !docker && !skip)
      blockers.push({
        code: 'NOT_DOCKER',
        text: `${action.label}: ${env.key} has no Docker stack.`
      })
    if (allowed && action.resolve && !(action.incident === 'required' && incidentId == null)) {
      const r = await action.resolve(args, ctx, call)
      if (isRefusal(r)) blockers.push({ code: r.code, text: r.message })
      else args = r
    }
    steps.push({
      index: i,
      action: s.action,
      label: action.label,
      text: action.describe(args as Record<string, ArgValue>, ctx),
      args: args as Record<string, ArgValue>,
      on_fail: s.on_fail,
      access: action.access,
      ...(skip ? { skip: true } : {}),
      allowed,
      why
    })
  }
  const notAllowed = steps.filter((s) => !s.allowed && !s.skip)
  if (notAllowed.length)
    blockers.push({
      code: 'RUNBOOK_STEP_NOT_ALLOWED',
      text: `You may not run ${notAllowed.length === 1 ? 'step' : 'steps'} ${notAllowed.map((s) => s.index + 1).join(', ')} (${notAllowed[0].why})`
    })

  // Cooldown + hourly cap per runbook per environment.
  let next: number | null = null
  const starts = await startsSince(rb.key, Number(env.id), new Date(now - 3_600_000))
  if (rb.cooldown_minutes > 0 && starts[0]) {
    const at = starts[0].getTime() + rb.cooldown_minutes * 60_000
    if (at > now) next = at
  }
  if (starts.length >= rb.max_per_hour) {
    const at = starts[rb.max_per_hour - 1].getTime() + 3_600_000
    next = Math.max(next ?? 0, at)
  }
  if (next != null)
    blockers.push({
      code: starts.length >= rb.max_per_hour ? 'RUNBOOK_RATE_LIMITED' : 'RUNBOOK_COOLDOWN',
      text: `${rb.name} ran here recently; it can run again at ${new Date(next).toISOString()}.`
    })
  const live = await liveRunOf(Number(env.id))
  if (live)
    blockers.push({
      code: 'RUNBOOK_RUNNING',
      text: `${live.runbook_name} is running on ${env.key}; wait for it to end.`
    })

  return {
    runbook: {
      key: rb.key,
      name: rb.name,
      rev: rb.rev,
      builtin: rb.builtin,
      description: rb.description
    },
    app_id: appId,
    environment: { id: Number(env.id), key: String(env.key) },
    incident_id: incidentId,
    params: values,
    steps,
    blockers,
    approval: rb.approval,
    confirm: String(env.key),
    next_start_at: next != null ? new Date(next).toISOString() : null,
    as,
    plan_hash: planHashOf({
      key: rb.key,
      rev: rb.rev,
      environment_id: Number(env.id),
      incident_id: incidentId,
      params: values,
      steps
    })
  }
}
