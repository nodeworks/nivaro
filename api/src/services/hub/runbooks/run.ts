import { logActivity } from '../../activity.js'
import { addEvent } from '../incident/store.js'
import {
  ACTIONS,
  type ActionContext,
  type HubCall,
  POLL_MS,
  type RunOpts,
  type StepOutcome
} from './actions.js'
import { defaultRunbookLock, RUNBOOK_LOCK_RENEW_MS, type RunbookLock } from './lock.js'
import { RunbookError } from './plan.js'
import { patchRun, RUNS, type RunRow, readRun, type StepResult } from './store.js'

/**
 * The runbook runner (Hub program 2, idea #18). Steps run in order, each through its action's
 * own Hub route AS THE PERSON who started (or resumed) the run — `call` is their in-process fetch
 * (injectFetch with their own session or bearer, no MCP marker), held only in this process's
 * memory for the run; nothing credential-like is ever written to the run row.
 *
 *  - one live run per environment: the runbook lock (lock.ts) is taken BEFORE the row turns
 *    `running`, renewed every RUNBOOK_LOCK_RENEW_MS with the row's heartbeat_at;
 *  - every step writes its outcome to `steps` (JSON), one audit row `hub-runbook-step`
 *    (collection nivaro_hub_runbook_runs, the run id) and — when the run came from an incident —
 *    a `runbook` event on the incident timeline;
 *  - a failed step stops the run unless it says `on_fail: continue`;
 *  - Cancel turns the row `cancelling`: the runner stops before the next step (a run a step
 *    started — a deploy, a scale — goes on by itself and the step says so);
 *  - a process that stops mid-run leaves `running` with an old heartbeat and no lock:
 *    healInterrupted() turns it `interrupted`; Resume continues at the unfinished step as
 *    whoever resumes it.
 */

export const HEARTBEAT_STALE_MS = 3 * 60_000

export interface RunnerDeps {
  call: HubCall
  lock?: RunbookLock
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  /** The audit write (tests: a spy). */
  audit?: (a: { action: string; user: string; item: string; comment: string }) => Promise<void>
  /** The incident timeline write (tests: a spy). */
  event?: (incidentId: number, text: string, userId: string | null) => Promise<void>
}

const defaultAudit: NonNullable<RunnerDeps['audit']> = async (a) => {
  await logActivity({
    action: a.action,
    user: a.user,
    collection: RUNS,
    item: a.item,
    comment: a.comment.slice(0, 1000)
  }).catch(() => null)
}

const defaultEvent: NonNullable<RunnerDeps['event']> = async (id, text, userId) => {
  await addEvent(id, 'runbook', text, userId).catch(() => undefined)
}

const nowIso = (n: number) => new Date(n).toISOString()

function envContext(run: RunRow, envKey: string): ActionContext {
  return {
    env: { id: run.environment_id, key: envKey, app_id: run.app_id, docker: true },
    incidentId: run.incident_id,
    confirm: envKey
  }
}

/**
 * Takes the environment's runbook lock and turns the run `running` (from one of `from`).
 * Answers the lock token. Throws RunbookError RUNBOOK_RUNNING when another run holds it.
 */
export async function claimRun(
  run: RunRow,
  from: RunRow['status'][],
  userId: string,
  lock: RunbookLock = defaultRunbookLock(),
  now = Date.now()
): Promise<string> {
  let token: string | null
  try {
    token = await lock.take(run.environment_id)
  } catch (err) {
    throw new RunbookError(503, 'LOCK_UNAVAILABLE', (err as Error).message)
  }
  if (!token)
    throw new RunbookError(
      409,
      'RUNBOOK_RUNNING',
      'Another runbook is running on this environment; wait for it to end.'
    )
  const ok = await patchRun(
    run.id,
    {
      status: 'running',
      started_by: userId || null,
      started_at: run.started_at ? new Date(run.started_at) : new Date(now),
      heartbeat_at: new Date(now),
      finished_at: null,
      error_code: null,
      error: null
    },
    from
  )
  if (!ok) {
    await lock.release(run.environment_id, token)
    throw new RunbookError(409, 'RUN_CHANGED', 'The run changed meanwhile; look at it again.')
  }
  return token
}

/** Runs every step from `step_index` on. Never throws; the row says how it ended. */
export async function executeRun(
  runId: number,
  token: string,
  userId: string,
  envKey: string,
  deps: RunnerDeps
): Promise<RunRow | null> {
  const lock = deps.lock ?? defaultRunbookLock()
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const audit = deps.audit ?? defaultAudit
  const event = deps.event ?? defaultEvent
  let run = await readRun(runId)
  if (!run) {
    return null
  }
  const envId = run.environment_id
  let lost = false
  const beat = setInterval(() => {
    void (async () => {
      if (!(await lock.renew(envId, token))) lost = true
      await patchRun(runId, { heartbeat_at: new Date(now()) }, ['running', 'cancelling']).catch(
        () => false
      )
    })().catch(() => undefined)
  }, RUNBOOK_LOCK_RENEW_MS)
  beat.unref?.()
  const cancelled = async () => {
    const r = await readRun(runId).catch(() => null)
    return lost || r?.status === 'cancelling'
  }
  const opts: RunOpts = { sleep, now, cancelled, pollMs: deps.pollMs ?? POLL_MS }
  const ctx = envContext(run, envKey)
  const say = async (text: string) => {
    if (run?.incident_id != null) await event(run.incident_id, text, userId || null)
  }
  const steps: StepResult[] = run.plan.map(
    (p, i) =>
      run?.steps[i] ?? {
        index: p.index,
        state: 'pending',
        started_at: null,
        finished_at: null
      }
  )
  let final: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'
  let failCode: string | null = null
  let failText: string | null = null
  try {
    if (run.step_index === 0 && steps.every((s) => s.state === 'pending'))
      await say(`Runbook “${run.runbook_name}” started on ${envKey}`)
    else
      await say(`Runbook “${run.runbook_name}” resumed on ${envKey} at step ${run.step_index + 1}`)
    for (let i = run.step_index; i < run.plan.length; i++) {
      if (await cancelled()) {
        final = 'cancelled'
        for (let k = i; k < steps.length; k++)
          if (steps[k].state === 'pending') steps[k] = { ...steps[k], state: 'skipped' }
        break
      }
      const p = run.plan[i]
      const action = ACTIONS[p.action]
      steps[i] = { index: i, state: 'running', started_at: nowIso(now()), finished_at: null }
      await patchRun(runId, { steps, step_index: i, heartbeat_at: new Date(now()) })
      let out: StepOutcome
      try {
        out = await action.run(p.args, ctx, deps.call, opts)
      } catch (err) {
        out = {
          ok: false,
          code: 'STEP_ERROR',
          message: `The step failed: ${String((err as Error)?.message ?? err).slice(0, 300)}`
        }
      }
      steps[i] = {
        index: i,
        state: out.ok ? 'done' : 'failed',
        started_at: steps[i].started_at,
        finished_at: nowIso(now()),
        ok: out.ok,
        code: out.code ?? null,
        message: out.message,
        ref: out.ref ?? null,
        link: out.link ?? null
      }
      await patchRun(runId, { steps, step_index: out.ok || p.on_fail === 'continue' ? i + 1 : i })
      await audit({
        action: 'hub-runbook-step',
        user: userId,
        item: String(runId),
        comment: `${run.runbook_name} · ${envKey} · step ${i + 1} ${p.text}: ${out.ok ? 'done' : `failed (${out.code ?? 'error'})`} — ${out.message}`
      })
      await say(
        `Step ${i + 1} “${p.text}”: ${out.ok ? 'done' : 'failed'} — ${out.message}`.slice(0, 1900)
      )
      if (!out.ok && out.code === 'RUNBOOK_CANCELLED') {
        final = 'cancelled'
        for (let k = i + 1; k < steps.length; k++) steps[k] = { ...steps[k], state: 'skipped' }
        break
      }
      if (!out.ok && p.on_fail !== 'continue') {
        final = 'failed'
        failCode = out.code ?? 'STEP_FAILED'
        failText = `Step ${i + 1} failed: ${out.message}`.slice(0, 1000)
        for (let k = i + 1; k < steps.length; k++) steps[k] = { ...steps[k], state: 'skipped' }
        break
      }
      if (!out.ok) {
        failCode = failCode ?? out.code ?? 'STEP_FAILED'
      }
    }
  } catch (err) {
    final = 'failed'
    failCode = 'RUNNER_ERROR'
    failText = String((err as Error)?.message ?? err).slice(0, 1000)
  } finally {
    clearInterval(beat)
    await patchRun(
      runId,
      {
        status: final,
        steps,
        finished_at: new Date(now()),
        heartbeat_at: null,
        error_code: final === 'succeeded' ? null : failCode,
        error: final === 'succeeded' ? null : failText
      },
      ['running', 'cancelling']
    ).catch(() => false)
    await lock.release(envId, token)
  }
  const words =
    final === 'succeeded' ? 'finished' : final === 'cancelled' ? 'was cancelled' : 'failed'
  await audit({
    action: 'hub-runbook-end',
    user: userId,
    item: String(runId),
    comment: `${run.runbook_name} · ${envKey}: ${words}${failText ? ` — ${failText}` : ''}`
  })
  await say(`Runbook “${run.runbook_name}” ${words}${failText ? ` — ${failText}` : ''}`)
  run = await readRun(runId)
  return run
}

/**
 * Runs whose process went away: `running` / `cancelling` with a heartbeat older than
 * HEARTBEAT_STALE_MS and no lock held on their environment → `interrupted`.
 */
export async function healInterrupted(
  rows: RunRow[],
  lock: RunbookLock = defaultRunbookLock(),
  now = Date.now()
): Promise<number> {
  let n = 0
  for (const r of rows) {
    if (r.status !== 'running' && r.status !== 'cancelling') continue
    const hb = r.heartbeat_at ? Date.parse(r.heartbeat_at) : 0
    if (now - hb < HEARTBEAT_STALE_MS) continue
    if (await lock.held(r.environment_id)) continue
    const ok = await patchRun(
      r.id,
      {
        status: r.status === 'cancelling' ? 'cancelled' : 'interrupted',
        heartbeat_at: null,
        error_code: r.status === 'cancelling' ? null : 'INTERRUPTED',
        error:
          r.status === 'cancelling'
            ? null
            : 'The Hub process running this stopped; Resume continues at the unfinished step.',
        ...(r.status === 'cancelling' ? { finished_at: new Date(now) } : {})
      },
      ['running', 'cancelling']
    )
    if (ok) n++
  }
  return n
}
