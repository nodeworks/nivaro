import type { StepBuilder } from './kind.js'
import { CODE_LOCK_RENEW_MS, type CodeLock } from './lock.js'
import { liveResolver } from './refs.js'
import { kindOf } from './registry.js'
import { type CodeRun, casRun, patchRun, type StepResult } from './store.js'
import type { CodeObject, CodePlan, HubCaller, PlanOp, Resolver } from './types.js'

/**
 * Hub as code, the apply: each planned change becomes the calls the Hub page makes for it
 * (kinds*.ts), made in order through `call` — the Hub's own routes, in-process, as the person
 * who confirmed (or with the auto-apply key). Nothing here writes a Hub table: every gate the
 * page meets (admin-only, freeze, deploy windows, open moves, running stacks, production rules)
 * is the route's, and the first refusal stops the run with the route's code and words. Steps
 * already made stay made (each was one complete route write); the next plan shows what is left.
 */

export const isApplied = (action: string) =>
  action === 'create' || action === 'update' || action === 'delete'

export function opSteps(op: PlanOp): StepBuilder[] {
  const kind = kindOf(op.kind)
  if (!kind || kind.mode !== 'apply') return []
  const obj = (data: Record<string, unknown> | null): CodeObject => ({
    kind: op.kind,
    app: op.app,
    name: op.name,
    data: data ?? {}
  })
  if (op.action === 'create') return kind.create?.(obj(op.after)) ?? []
  if (op.action === 'update')
    return (
      kind.update?.(
        obj(op.after),
        obj(op.before),
        op.changes.map((c) => c.field)
      ) ?? []
    )
  if (op.action === 'delete') return kind.remove?.(obj(op.before)) ?? []
  return []
}

export interface ApplyDeps {
  call: HubCaller
  lock: CodeLock
  resolver?: Resolver
  log?: (err: unknown, where: string) => void
  renewMs?: number
}

export interface ApplyOutcome {
  status: 'applied' | 'failed'
  steps: StepResult[]
  ops_done: number
  error_code: string | null
  error: string | null
}

const words = (v: unknown, max = 500) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : null

/**
 * Runs an apply whose run row is already `applying` and whose lock `token` is held. Always
 * releases the lock and writes the outcome (status applied | failed).
 */
export async function executeApply(
  run: CodeRun,
  plan: CodePlan,
  token: string,
  deps: ApplyDeps
): Promise<ApplyOutcome> {
  const resolver = deps.resolver ?? liveResolver()
  const steps: StepResult[] = []
  let opsDone = 0
  let errorCode: string | null = null
  let error: string | null = null
  let lockLost = false
  const timer = setInterval(() => {
    void (async () => {
      try {
        if (!(await deps.lock.renew(token))) lockLost = true
        await patchRun(run.id, { heartbeat_at: new Date() })
      } catch (err) {
        deps.log?.(err, 'heartbeat')
      }
    })()
  }, deps.renewMs ?? CODE_LOCK_RENEW_MS)
  timer.unref?.()
  try {
    outer: for (const op of plan.ops) {
      if (!isApplied(op.action)) continue
      for (const build of opSteps(op)) {
        const at = new Date().toISOString()
        if (lockLost) {
          errorCode = 'LOCK_LOST'
          error = 'This apply lost its lock (another may have started). Plan again to continue.'
          break outer
        }
        let call: Awaited<ReturnType<StepBuilder>>
        try {
          call = await build(resolver)
        } catch (e) {
          errorCode = String((e as { code?: unknown }).code ?? 'STEP_FAILED')
          error = words((e as Error).message) ?? 'The step could not be prepared.'
          steps.push({
            op: op.id,
            label: op.label,
            what: op.label,
            method: '',
            path: '',
            status: null,
            ok: false,
            code: errorCode,
            message: error,
            at
          })
          break outer
        }
        if (!call) continue
        let status: number | null = null
        let json: Record<string, unknown> | null = null
        try {
          const res = await deps.call(call.method, call.path, call.body)
          status = res.status
          json = res.json
        } catch (e) {
          deps.log?.(e, 'call')
          status = null
        }
        const ok = status != null && status < 400
        const code = ok
          ? null
          : (words(json?.code, 64) ?? (status == null ? 'CALL_FAILED' : `HTTP_${status}`))
        const message = ok
          ? null
          : (words(json?.error) ?? words(json?.message) ?? 'The Hub refused this step.')
        steps.push({
          op: op.id,
          label: op.label,
          what: call.what,
          method: call.method,
          path: call.path,
          status,
          ok,
          code,
          message,
          at
        })
        await patchRun(run.id, {
          steps: JSON.stringify(steps),
          ops_done: opsDone,
          heartbeat_at: new Date()
        })
        if (!ok) {
          errorCode = code
          error = message
          break outer
        }
      }
      opsDone++
    }
  } finally {
    clearInterval(timer)
    await deps.lock.release(token).catch(() => undefined)
  }
  const status = errorCode ? 'failed' : 'applied'
  await casRun(run.id, ['applying', 'interrupted'], {
    status,
    steps: JSON.stringify(steps),
    ops_done: opsDone,
    error_code: errorCode,
    error,
    finished_at: new Date(),
    heartbeat_at: new Date()
  })
  return { status, steps, ops_done: opsDone, error_code: errorCode, error }
}

/** An `applying` run whose heartbeat stopped (its process ended) becomes `interrupted`. */
export const STALE_HEARTBEAT_MS = 5 * 60_000
export async function healInterrupted(runs: CodeRun[], now = Date.now()): Promise<void> {
  for (const r of runs) {
    if (r.status !== 'applying') continue
    const beat = Date.parse(r.heartbeat_at ?? r.started_at ?? '') || 0
    if (now - beat > STALE_HEARTBEAT_MS)
      await casRun(r.id, ['applying'], {
        status: 'interrupted',
        error_code: 'INTERRUPTED',
        error: 'The Hub stopped while applying. Plan again: the plan shows what is left.',
        finished_at: new Date(now)
      })
  }
}
