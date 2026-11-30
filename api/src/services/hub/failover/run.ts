import { db } from '../../../db/index.js'
import {
  type Art,
  neonPassword,
  runActor,
  runChange,
  type Save,
  stepCheckCopy,
  stepNeonPassword,
  stepRecords
} from '../data/copy-switch.js'
import { type DbShape, type NeonShape, type RdsShape, readDbShape } from '../data/db-shape.js'
import { envData, errText } from '../data/env-db.js'
import { assertGate } from '../data/gate.js'
import { defaultDataLock } from '../data/lock.js'
import { type RunCtx, resumeDataRun, startDataRun } from '../data/runner.js'
import { patchRun, readRun } from '../data/runs.js'
import { DataError, type DataRun } from '../data/types.js'
import type { HubDbConnection } from '../db/connection.js'
import { getServerRow, openAdminSecret } from '../db/servers.js'
import { hubNotify } from '../providers/notify-hook.js'
import {
  agentOps,
  assertNotRebooting,
  channelOf,
  type FailoverDeps,
  type FailoverHold,
  holdPromotion,
  nowOf,
  sleepOf
} from './deps.js'
import { type LagReading, managedNames, recordTypeFor, sideOf } from './facts.js'
import { FAILOVER_STEPS, type FailoverPlan, GONE_PHRASE, planFailover } from './plan.js'
import { withFailoverRun } from './run-context.js'
import { touchListed, waitResource } from './standby.js'
import { patchStandby, readStandby, STANDBYS, type StandbyStatus } from './store.js'

/**
 * hubx failover: the failover run (kind `failover`, or `failover_drill` on a non-production
 * environment). The order is the move invariants applied (services/hub/move/rollback.ts):
 *
 *   0. The environment's PROMOTION LOCK is held (holder `data`) from before the fence until the
 *      switch's Apply now takes it: no promotion, train, schedule or Apply now can redeploy the
 *      fenced primary meanwhile.
 *   1. FENCE the primary, proven as a move proves an old home stopped (move/ops.ts R2-1): its
 *      stack removed on its agent (volumes kept) and no container of it running or draining
 *      (`tasks_active === 0`, agent 0.2.1+), polled to a deadline; strict maintenance first.
 *      Not proven → the run stops (FENCE_UNPROVEN, saying what it did change); Abandon puts the
 *      primary back, or a person on their own session resumes with “the primary is gone” and a
 *      reason. On that path a Neon database — which both sides share — is fenced AT THE
 *      DATABASE: the app's login gets a new password only the standby side receives, then every
 *      open session of that login is ended and none may be left (NEON_SESSIONS_LEFT otherwise).
 *   2. catch up (fenced RDS): the replica must report 0 s of lag in a datapoint measured AFTER
 *      the fence; -1 (replication stopped), no figure or lag at the deadline stop the run
 *      (CATCH_UP_TIMEOUT) — never an automatic promote. A person continues only by typing
 *      “promote anyway” and the minutes of writes they accept to lose (never on a drill).
 *   3. promote (refused in code unless step 1 finished, and only while the run still holds its
 *      locks), 4. record the new database, 5. Apply now on the standby placement with placement
 *      AND database swapped inside its lock (locks re-checked first), 6. names, 7. maintenance
 *      off, 8. smoke, 9. record the measured RTO / RPO and swap the standby row's sides.
 *
 * Never two writers on one database, never an app with no working home: until the switch the
 * environment row still names the primary, and a run stopped before its promote can always be
 * abandoned (the primary redeployed and maintenance lifted).
 */

const MAINT_MESSAGE = 'This environment is moving to its standby location.'
const CATCH_UP_MS = 10 * 60_000
const FENCE_STOP_MS = 5 * 60_000
const LAG_FRESH_MS = 15 * 60_000
export const LOSS_PHRASE = 'promote anyway'
export const REASON_MIN = 8

export function goneConfirmed(body: Record<string, unknown>): boolean {
  return (
    String(body.gone_confirm ?? '')
      .trim()
      .toLowerCase() === GONE_PHRASE
  )
}

export interface StartOpts {
  /** The caller is a person on their own browser session (routes: ownSession). */
  ownSession?: boolean
  /** Started by the tick from a schedule (never the gone path, never an accepted loss). */
  scheduled?: boolean
}

function reasonOf(body: Record<string, unknown>): string | null {
  const r = typeof body.reason === 'string' ? body.reason.trim() : ''
  return r.length >= REASON_MIN ? r.slice(0, 500) : null
}

/** The gone path: typed phrase, a person on their own session, a reason (recorded). */
function assertGone(body: Record<string, unknown>, opts: StartOpts): string {
  if (!goneConfirmed(body))
    throw new DataError(
      'GONE_CONFIRM',
      `Type “${GONE_PHRASE}” to confirm the primary location is lost and cannot be stopped.`
    )
  if (opts.ownSession !== true || opts.scheduled)
    throw new DataError(
      'OWN_SESSION_ONLY',
      'Only an administrator on their own browser session may say the primary is gone (never a key, a token or a schedule).',
      403
    )
  const reason = reasonOf(body)
  if (!reason)
    throw new DataError(
      'REASON_REQUIRED',
      `Say why the primary is gone (at least ${REASON_MIN} characters): it is kept with the run.`,
      400
    )
  return reason
}

async function checkedPlan(
  envId: number,
  body: Record<string, unknown>,
  deps: FailoverDeps,
  opts: StartOpts
): Promise<{ plan: FailoverPlan; goneReason: string | null }> {
  await assertGate('failover_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = await planFailover(envId, body, deps)
  if (body.plan_hash !== plan.plan_hash)
    throw new DataError('PLAN_CHANGED', 'The facts changed since the plan: review it again.', 409, {
      plan
    })
  if (plan.blocked)
    throw new DataError('PLAN_BLOCKED', 'The plan has a check that blocks it.', 409, { plan })
  if (String(body.confirm ?? '').trim() !== plan.confirm)
    throw new DataError(
      'CONFIRM_MISMATCH',
      `Type the environment key (${plan.confirm}) to confirm.`
    )
  const goneReason = plan.primary_gone ? assertGone(body, opts) : null
  return { plan, goneReason }
}

/** Compare-and-set: only a ready / degraded standby becomes `failing_over` (one start wins). */
async function claimStandby(envId: number): Promise<StandbyStatus> {
  const sb = await readStandby(envId)
  const from = sb?.status
  if (from !== 'ready' && from !== 'degraded')
    throw new DataError('STANDBY_NOT_READY', 'The standby is not ready (another run may own it).')
  const n = await db(STANDBYS)
    .where({ environment_id: envId, status: from })
    .update({ status: 'failing_over', updated_at: new Date() })
  if (!n)
    throw new DataError('STANDBY_NOT_READY', 'Another failover of this environment just started.')
  return from
}

async function unclaim(envId: number, to: StandbyStatus): Promise<void> {
  await db(STANDBYS)
    .where({ environment_id: envId, status: 'failing_over' })
    .update({ status: to, updated_at: new Date() })
}

export async function startFailover(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {},
  opts: StartOpts = {}
): Promise<number> {
  const { plan, goneReason } = await checkedPlan(envId, body, deps, opts)
  const d = await envData(envId)
  const shape = await (deps.shape ?? readDbShape)(d)
  const prior = await claimStandby(envId)
  let hold: FailoverHold
  try {
    hold = await holdPromotion(deps, envId)
  } catch (err) {
    await unclaim(envId, prior)
    throw err
  }
  let runId: number
  try {
    runId = await startDataRun({
      kind: plan.kind,
      environmentId: envId,
      envIds: [envId],
      steps: FAILOVER_STEPS,
      plan: {
        ...plan,
        prior_status: prior,
        scheduled: opts.scheduled === true,
        gone_reason: goneReason
      } as unknown as Record<string, unknown>,
      planHash: plan.plan_hash,
      by,
      body: (ctx) => withFailoverRun(envId, () => failoverBody(envId, shape, by, deps, hold)(ctx)),
      cleanup: async () => hold.release(),
      deps
    })
  } catch (err) {
    await hold.release()
    await unclaim(envId, prior)
    throw err
  }
  const now = await readStandby(envId)
  if (now?.status === 'failing_over') await patchStandby(envId, { last_failover_run_id: runId })
  return runId
}

/** Anything irreversible the run started: past it, resume never compares the old plan. */
function pastPromote(art: Art): boolean {
  const ch = (art.changes ?? {}) as Record<string, unknown>
  return (
    ch.promote != null ||
    ch.password != null ||
    art.promoted_row != null ||
    (art.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null ||
    (art.switch as { started_at?: unknown } | undefined)?.started_at != null
  )
}

/**
 * Continues a failover that stopped (interrupted or failed): planned again (gate, moves, data
 * runs, the database it copies, the placement, reboots — PLAN_CHANGED / PLAN_BLOCKED before its
 * promote). Optional, a person on their own session only (never on a drill):
 *   `primary_gone` + the typed phrase + a reason — take the gone path at the fence;
 *   `accept_loss` + “promote anyway” + `accept_loss_minutes` — promote although the replica
 *   did not prove it caught up.
 */
export async function resumeFailover(
  runId: number,
  body: Record<string, unknown>,
  deps: FailoverDeps = {},
  opts: StartOpts = {}
): Promise<void> {
  const run = await readRun(runId)
  if (!run || (run.kind !== 'failover' && run.kind !== 'failover_drill'))
    throw new DataError('NOT_FOUND', 'No such run.', 404)
  if (!['failed', 'interrupted', 'waiting'].includes(run.status))
    throw new DataError('NOT_RESUMABLE', `A ${run.status} run cannot be continued.`)
  await assertGate('failover_enabled', deps.gate ? await deps.gate() : undefined)
  const stored = (run.plan ?? {}) as unknown as FailoverPlan & { scheduled?: boolean }
  const art: Art = { ...(run.artifact ?? {}) }
  const drill = run.kind === 'failover_drill'
  const extra: Record<string, unknown> = {}
  const addingGone = body.primary_gone === true
  if (addingGone) {
    if (drill)
      throw new DataError('GONE_CONFIRM', 'A drill never takes the “primary is gone” path.')
    extra.gone_allowed = true
    extra.gone_reason = assertGone(body, opts)
  }
  if (body.accept_loss === true) {
    if (drill)
      throw new DataError(
        'LOSS_CONFIRM',
        'A drill never promotes without proof: abandon it (the primary comes back) and look at the replica.'
      )
    if (opts.ownSession !== true || opts.scheduled)
      throw new DataError(
        'OWN_SESSION_ONLY',
        'Only an administrator on their own browser session may accept losing data.',
        403
      )
    const minutes = Number(body.accept_loss_minutes)
    if (
      String(body.loss_confirm ?? '')
        .trim()
        .toLowerCase() !== LOSS_PHRASE ||
      !Number.isFinite(minutes) ||
      minutes < 1
    )
      throw new DataError(
        'LOSS_CONFIRM',
        `Type “${LOSS_PHRASE}” and the minutes of writes you accept to lose (1 or more).`
      )
    extra.accept_loss_minutes = Math.ceil(minutes)
    extra.accept_unknown_loss = body.accept_unknown_loss === true
    extra.accept_loss_by = opts.ownSession ? 'person' : null
  }
  const past = pastPromote(art)
  const plan = await planFailover(
    run.environment_id,
    {
      resuming_run: runId,
      past_promote: past,
      fenced: !!art.fenced_at || art.gone === true,
      primary_gone: stored.primary_gone === true || addingGone,
      drill
    },
    deps
  )
  if (plan.blocked)
    throw new DataError('PLAN_BLOCKED', 'The plan has a check that blocks it.', 409, { plan })
  // STALE_PLAN: before anything irreversible, the facts must be the ones the run was started on.
  if (!past && !addingGone && plan.plan_hash !== run.plan_hash)
    throw new DataError(
      'PLAN_CHANGED',
      'The facts changed since this failover was planned (its database, placement or standby): abandon it and plan again.',
      409,
      { plan }
    )
  if (Object.keys(extra).length) await patchRun(runId, { artifact: { ...art, ...extra } })
  const d = await envData(run.environment_id)
  const shape = await (deps.shape ?? readDbShape)(d)
  const hold = await holdPromotion(deps, run.environment_id)
  try {
    await resumeDataRun(runId, {
      envIds: [run.environment_id],
      body: (ctx) =>
        withFailoverRun(run.environment_id, () =>
          failoverBody(run.environment_id, shape, run.started_by, deps, hold)(ctx)
        ),
      cleanup: async () => hold.release(),
      deps,
      statuses: ['interrupted', 'waiting', 'failed']
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

/**
 * Abandons a failover that stopped BEFORE anything irreversible (no promote, no lock-out, no
 * switch): the primary stack is redeployed if its remove was sent (Apply now on its own
 * placement), strict maintenance is lifted, the standby goes back to what it was, and the run is
 * marked cancelled. A run past its promote refuses (NOT_ABANDONABLE: resume it instead).
 */
export async function abandonFailover(
  runId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {}
): Promise<void> {
  const run = await readRun(runId)
  if (!run || (run.kind !== 'failover' && run.kind !== 'failover_drill'))
    throw new DataError('NOT_FOUND', 'No such run.', 404)
  if (!['failed', 'interrupted', 'waiting'].includes(run.status))
    throw new DataError('NOT_ABANDONABLE', `A ${run.status} run cannot be abandoned.`)
  const art: Art = { ...(run.artifact ?? {}) }
  if (pastPromote(art))
    throw new DataError(
      'NOT_ABANDONABLE',
      'This failover already promoted the standby database, locked the old side out or started the switch: resume it instead.'
    )
  const d = await envData(run.environment_id)
  if (String(body.confirm ?? '').trim() !== d.env.key)
    throw new DataError('CONFIRM_MISMATCH', `Type the environment key (${d.env.key}) to confirm.`)
  // Only while the environment still names the primary placement and its old database: after
  // the switch started, only Resume (or a failback) is safe.
  const envRow = (await db('nivaro_hub_environments')
    .where({ id: run.environment_id })
    .first('placement_id', 'db_ref')) as { placement_id: unknown; db_ref: unknown } | undefined
  const fromPlacement = art.from_placement == null ? null : Number(art.from_placement)
  const oldRecord = art.old_record_id == null ? null : Number(art.old_record_id)
  if (
    (fromPlacement != null && Number(envRow?.placement_id) !== fromPlacement) ||
    (oldRecord != null && String(envRow?.db_ref ?? '') !== `hub-db:${oldRecord}`)
  )
    throw new DataError(
      'NOT_ABANDONABLE',
      'The environment no longer runs on its primary placement and database (the switch started): resume this failover, or fail back later.'
    )
  const lock = deps.lock ?? defaultDataLock()
  const token = await lock.take(run.environment_id)
  if (!token)
    throw new DataError('DATA_BUSY', 'Another run holds this environment — wait for it to end.')
  let hold: FailoverHold
  try {
    hold = await holdPromotion(deps, run.environment_id)
  } catch (err) {
    await lock.release(run.environment_id, token)
    throw err
  }
  const work = withFailoverRun(run.environment_id, async () => {
    const notes: string[] = []
    try {
      if (art.remove_sent === true) {
        await hold.release()
        const deployId = await applyOn(run, d.env.key, by, deps)
        notes.push(`the primary stack was deployed again (deploy ${deployId})`)
      }
      if (art.maintenance_set === true) {
        const off = await maintenanceOff(run.environment_id, deps)
        notes.push(
          off
            ? 'maintenance is off again'
            : 'maintenance could not be lifted yet: lift it from the environment page'
        )
      }
      const prior = ((run.plan ?? {}) as { prior_status?: StandbyStatus }).prior_status ?? 'ready'
      await unclaim(run.environment_id, prior)
      await patchRun(run.id, {
        status: 'cancelled',
        artifact: { ...art, abandoned_at: new Date().toISOString(), abandoned_by: by },
        error: `Abandoned before anything was promoted: ${notes.join('; ') || 'nothing had changed'}.`,
        finished: true
      })
    } catch (err) {
      await patchRun(run.id, {
        artifact: { ...art, abandon_error: errText(err).slice(0, 300) }
      }).catch(() => undefined)
      throw err
    } finally {
      await hold.release()
      await lock.release(run.environment_id, token)
    }
  })
  if (deps.background === false) await work
  else void work.catch(() => undefined)
}

/** Apply now of the environment on its own (primary) placement; waits for the deploy. */
async function applyOn(
  run: DataRun,
  envKey: string,
  by: string | null,
  deps: FailoverDeps
): Promise<number> {
  const apply =
    deps.apply ??
    (async (envId: number, req: Parameters<NonNullable<FailoverDeps['apply']>>[1]) => {
      const { startStackApply } = await import('../promote-run.js')
      return startStackApply(envId, req)
    })
  const started = await apply(run.environment_id, {
    confirm: envKey,
    user: by ? { id: by } : null,
    freezeExempt: 'data',
    hooks: {}
  })
  const status = await (deps.waitDeploy ?? defaultWait(deps))(started.deployId)
  if (status !== 'success')
    throw new DataError(
      'SWITCH_FAILED',
      `Deploying the primary again (deploy ${started.deployId}) ended ${status}: abandon again, or deploy it from the environment page.`
    )
  return started.deployId
}

function defaultWait(deps: FailoverDeps) {
  return async (deployId: number) => {
    const { awaitPromotion } = await import('../promote-run.js')
    await awaitPromotion(deployId).catch(() => undefined)
    const sleep = sleepOf(deps)
    for (let i = 0; i < 360; i++) {
      const r = (await db('nivaro_hub_deploys').where({ id: deployId }).first('status')) as
        | { status: string }
        | undefined
      if (!r) return 'gone'
      if (r.status !== 'running') return r.status
      await sleep(5_000)
    }
    return 'running'
  }
}

async function maintenanceOff(envId: number, deps: FailoverDeps): Promise<boolean> {
  const chFor = await channelOf(deps)
  const sleep = sleepOf(deps)
  for (let i = 0; i < 6; i++) {
    try {
      const ch = await chFor(envId)
      await ch.call('POST', 'maintenance', { on: false })
      return true
    } catch {
      await sleep(10_000)
    }
  }
  return false
}

const lagWords = (r: LagReading | null) =>
  !r
    ? 'no reading'
    : r.stopped
      ? 'RDS says replication has stopped'
      : r.seconds === null
        ? 'RDS gave no lag figure'
        : `${r.seconds} s behind${r.at ? ` (measured ${r.at})` : ''}`

function failoverBody(
  envId: number,
  shapeAtStart: DbShape,
  by: string | null,
  deps: FailoverDeps,
  hold: FailoverHold
) {
  return async (ctx: RunCtx) => {
    const run = await readRun(ctx.id)
    const plan = (run?.plan ?? {}) as unknown as FailoverPlan & { scheduled?: boolean }
    const art: Art = { ...(run?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    const now = nowOf(deps)
    const sleep = sleepOf(deps)
    if (art.started_ms === undefined) await save({ started_ms: now() })
    const sb = await readStandby(envId)
    if (!sb) throw new DataError('NO_STANDBY', 'The standby is gone.')
    if (sb.last_failover_run_id !== ctx.id)
      await patchStandby(envId, { last_failover_run_id: ctx.id })
    const d = await envData(envId)
    const primary = await sideOf(sb.primary_placement_id)
    const target = await sideOf(sb.placement_id)
    const actor = await runActor(by, deps)
    const agent = await agentOps(deps)
    const chFor = await channelOf(deps)
    const read = deps.readResource ?? (await import('../providers/store.js')).readResource
    // The database as it was when the run started (the switch changes what the env points at).
    const shape = shapeAtStart
    if (art.old_record_id === undefined)
      await save({
        old_record_id: shape.kind === 'none' ? null : shape.record_id,
        from_placement: sb.primary_placement_id,
        to_placement: sb.placement_id
      })
    /** Move invariant R3-I-3: right before an irreversible action, both locks still held. */
    const assertHeld = async (what: string) => {
      if (!(await ctx.stillHeld()) || !(await hold.stillHeld()))
        throw new DataError(
          'DATA_BUSY',
          `This run lost its hold on the environment before ${what}: nothing more was done. Resume it.`
        )
    }

    // 1 ── fence ───────────────────────────────────────────────────────────
    await ctx.step('fence', async () => {
      if (art.fenced_at) return 'The primary was fenced.'
      // A reboot makes an agent look gone: never read it as a lost primary.
      await assertNotRebooting(deps, primary.driver?.id, `The primary’s machine`)
      const why: string[] = []
      try {
        const ch = await chFor(envId)
        await ch.call('POST', 'maintenance', { on: true, message: MAINT_MESSAGE })
        await save({ maintenance_set: true })
      } catch (err) {
        why.push(`maintenance could not be set (${errText(err).slice(0, 120)})`)
      }
      let stopped = false
      if (primary.driver && primary.stack) {
        const owner = { app: d.app.key, environment: d.env.key }
        let removeFailed = false
        await save({ remove_sent: true })
        try {
          await agent.agentRemove(primary.driver, primary.stack, { removeVolumes: false, owner })
        } catch (err) {
          if ((err as { code?: unknown }).code !== 'STACK_NOT_FOUND') {
            removeFailed = true
            why.push(`the remove of ${primary.stack} failed (${errText(err).slice(0, 120)})`)
          }
        }
        // Proven only when no container of the stack still runs or drains, across the swarm
        // (move/ops.ts R2-1), polled to a deadline — never "its services are gone".
        const by = now() + (deps.fenceStopMs ?? FENCE_STOP_MS)
        for (;;) {
          let left: Awaited<ReturnType<typeof agent.agentLeftovers>> | null = null
          try {
            left = await agent.agentLeftovers(primary.driver, primary.stack, owner)
          } catch (err) {
            left = null
            if (now() >= by) why.push(`its agent does not answer (${errText(err).slice(0, 120)})`)
          }
          if (left && typeof left.tasks_active !== 'number') {
            why.push(
              'its Hub agent is older than 0.2.1 and cannot report whether its containers stopped'
            )
            break
          }
          if (!removeFailed && left && left.services.length === 0 && left.tasks_active === 0) {
            stopped = true
            break
          }
          if (removeFailed || now() >= by) {
            if (left)
              why.push(
                `${left.tasks_active ?? '?'} container(s) of ${primary.stack} still running or shutting down`
              )
            break
          }
          await sleep(5_000)
        }
      } else why.push('the primary has no Docker stack the Hub can stop')
      if (stopped) {
        await save({ fenced_at: new Date(now()).toISOString(), fence_note: why.join('; ') || null })
        return `The primary is fenced: ${primary.stack} is stopped on ${primary.driver?.name}, no container left (volumes kept)${art.maintenance_set ? ', after strict maintenance' : ''}.`
      }
      const fresh = (await readRun(ctx.id))?.artifact ?? {}
      if (!plan.primary_gone && fresh.gone_allowed !== true) {
        const changed = [
          art.maintenance_set ? 'strict maintenance is ON on the primary' : null,
          art.remove_sent ? `the remove of ${primary.stack} was sent (not proven)` : null
        ].filter(Boolean)
        throw new DataError(
          'FENCE_UNPROVEN',
          `The primary could not be proven stopped (${why.join('; ')}). Nothing was promoted or switched${changed.length ? `, but ${changed.join(' and ')}` : ''}. Abandon brings the primary back; if the primary location is lost, resume with “${GONE_PHRASE}”.`
        )
      }
      await save({ gone: true, gone_at: new Date(now()).toISOString(), fence_note: why.join('; ') })
      return {
        warn: true,
        note: `The primary could not be fenced (${why.join('; ')}); going on because you confirmed it is gone.`
      }
    })
    const fencedOrGone = () => !!art.fenced_at || art.gone === true
    /**
     * Re-review R1: the fence is proven AGAIN right before every irreversible step, on every run
     * and resume — never trusted from before (a promotion or Apply now may have redeployed the
     * primary while the run was stopped). A running primary stops the run (FENCE_LOST); one whose
     * agent cannot be reached passes only on the gone path the person confirmed.
     */
    const reproveFence = async (what: string) => {
      const owner = { app: d.app.key, environment: d.env.key }
      let left: Awaited<ReturnType<typeof agent.agentLeftovers>> | null = null
      if (primary.driver && primary.stack)
        try {
          left = await agent.agentLeftovers(primary.driver, primary.stack, owner)
        } catch {
          left = null
        }
      if (left && left.services.length === 0 && left.tasks_active === 0) return
      if (left)
        throw new DataError(
          'FENCE_LOST',
          `The primary runs again (${left.services.length} service(s), ${left.tasks_active ?? '?'} container(s) of ${primary.stack}) — something redeployed it. Nothing more was done before ${what}. Stop it (or abandon this failover), then resume.`
        )
      const fresh = (await readRun(ctx.id))?.artifact ?? {}
      if (art.gone === true || fresh.gone_allowed === true) return
      throw new DataError(
        'FENCE_LOST',
        `The Hub cannot reach the primary’s agent to prove it is still stopped before ${what}: nothing more was done. Resume when it answers, or with “${GONE_PHRASE}” if the location is lost.`
      )
    }

    // 2 ── catch up ────────────────────────────────────────────────────────
    await ctx.step('catch_up', async () => {
      if (shape.kind === 'neon') {
        await save({ rpo_seconds: 0, lost_seconds: 0 })
        return {
          note: 'Neon: both sides read the same storage, nothing to catch up.',
          skipped: true
        }
      }
      if (shape.kind !== 'rds') throw new DataError('STANDBY_UNSUPPORTED', 'No database standby.')
      const row = sb.db_resource_id ? await read(sb.db_resource_id) : null
      if (!row) throw new DataError('CHANGE_FAILED', 'The replica is gone.')
      const reader = deps.lag ?? (await import('./facts.js')).rdsReplicaLag
      const fresh = (await readRun(ctx.id))?.artifact ?? {}
      const accepted = Number(fresh.accept_loss_minutes) || null
      const acceptUnknown = fresh.accept_unknown_loss === true
      if (accepted)
        await save({ accept_loss_minutes: accepted, accept_unknown_loss: acceptUnknown })
      /** R3: an accepted loss covers only what was measured, or an unknown loss said so. */
      const acceptedCovers = (seconds: number | null): string | null => {
        if (!accepted) return 'no loss was accepted'
        if (seconds === null)
          return acceptUnknown ? null : 'how much would be lost is unknown (accept an unknown loss)'
        return seconds <= accepted * 60
          ? null
          : `the replica is ${seconds} s behind, more than the ${accepted} minutes you accepted`
      }
      if (art.gone) {
        // The primary is gone: what the replica had not received is lost. Only a recent reading
        // from a HEALTHY standby (before the loss) bounds it — a standby the watch marked
        // degraded (replication stopped, no figure, copying another database) is unknown (R4).
        const lagAt = sb.lag_at ? Date.parse(sb.lag_at) : Number.NaN
        const prior = (plan as { prior_status?: string }).prior_status
        const known =
          prior !== 'degraded' &&
          sb.lag_seconds != null &&
          Number.isFinite(lagAt) &&
          Date.parse(String(art.gone_at)) - lagAt < LAG_FRESH_MS
        const lostKnown = known ? sb.lag_seconds : null
        if (!known) {
          const why = acceptedCovers(null)
          if (why)
            throw new DataError(
              'LOSS_CONFIRM',
              `The primary is gone and the Hub has no trustworthy lag reading (${prior === 'degraded' ? 'the standby was behind or unhealthy' : 'none recent'}), so how much is lost is unknown. Nothing was promoted. Resume with “promote anyway”, the minutes you accept and “accept an unknown loss”.`
            )
        }
        const lost = lostKnown
        await save({ rpo_seconds: lost, lost_seconds: lost })
        return {
          warn: !known,
          note: known
            ? `Primary gone: about ${lost} s of writes may be lost (the last lag reading).`
            : `Primary gone: how much is lost is unknown; you accepted up to ${accepted} minutes.`
        }
      }
      const fencedAt = Date.parse(String(art.fenced_at))
      const until = now() + CATCH_UP_MS
      let first: LagReading | null = null
      let last: LagReading | null = null
      for (;;) {
        last = await reader(row)
        if (!first) {
          first = last
          // The exposure: what a sudden loss at the fence would have cost (the drill's RPO).
          if (art.rpo_seconds === undefined) await save({ rpo_seconds: last.seconds })
        }
        if (last.stopped) break
        // Proof: 0 s in a datapoint measured after the fence (an older 0 proves nothing).
        if (last.seconds === 0 && last.at && Date.parse(last.at) >= fencedAt) {
          await save({ lost_seconds: 0, caught_up_ms: now() })
          return `The replica caught up (0 s measured at ${last.at}; ${first.seconds ?? 'unknown'} s when the primary stopped).`
        }
        if (now() > until) break
        await sleep(15_000)
      }
      const why = acceptedCovers(last && !last.stopped ? last.seconds : null)
      if (accepted && !why && plan.kind !== 'failover_drill' && !plan.scheduled) {
        await save({ lost_seconds: last?.seconds ?? null })
        return {
          warn: true,
          note: `Not proven caught up (${lagWords(last)}); promoting because you accepted losing up to ${accepted} minutes of writes.`
        }
      }
      throw new DataError(
        'CATCH_UP_TIMEOUT',
        `The replica did not prove it caught up within 10 minutes (${lagWords(last)}). Nothing was promoted: the primary is stopped and its database intact. Abandon brings the primary back${plan.kind === 'failover_drill' || plan.scheduled ? '' : `; or resume with “${LOSS_PHRASE}” and the minutes of writes you accept to lose`}${accepted && why ? ` (not promoted: ${why})` : ''}.`
      )
    })

    // 3 ── promote (RDS) / lock the old side out (Neon, gone) ─────────────
    await ctx.step('promote', async () => {
      // Fence first, in code (not only by the step order): never two writers on one database.
      if (!fencedOrGone())
        throw new DataError('FENCE_UNPROVEN', 'The primary is not fenced: nothing is promoted.')
      if (shape.kind === 'neon') {
        if (!art.gone)
          return {
            note: 'Neon: nothing to promote (the same branch serves the standby side).',
            skipped: true
          }
        await assertHeld('locking the old side out')
        await reproveFence('locking the old side out')
        return neonLockOut(ctx, art, save, shape, d, actor, deps)
      }
      if (shape.kind !== 'rds' || !sb.db_resource_id)
        throw new DataError('STANDBY_UNSUPPORTED', 'No database standby.')
      const row = await read(sb.db_resource_id)
      if (!row || row.deleted_at) throw new DataError('CHANGE_FAILED', 'The replica is gone.')
      if (row.observed?.fields.read_replica !== false) {
        await assertHeld('the promotion')
        await reproveFence('the promotion')
        await save(touchListed(art, [row.id]))
        await runChange(
          ctx,
          art,
          save,
          'promote',
          {
            connectionId: row.connection_id,
            scope: 'app',
            appId: d.app.id,
            environmentId: envId,
            ops: [{ action: 'update', resourceId: row.id, fields: { read_replica: false } }]
          },
          actor,
          deps
        )
      }
      const done = await waitResource(
        row.id,
        (x) => x.observed?.status === 'available' && x.observed.fields.read_replica === false,
        `The promoted instance ${row.external_id}`,
        deps
      )
      await save({ promoted_row: done.id, promoted: done.external_id, promoted_ms: now() })
      return `${done.external_id} is promoted: a standalone instance, no longer following the old one.`
    })

    // 4 ── records ─────────────────────────────────────────────────────────
    await ctx.step('records', async () => {
      if (shape.kind === 'neon') {
        if (!art.gone)
          return {
            note: 'The standby side uses the environment’s own database record.',
            skipped: true
          }
        const old = await openRecordOf(deps, shape.record_id)
        const conn: HubDbConnection = { ...old, password: await neonPassword(art, deps) }
        const note = await stepRecords(art, save, {
          runId: ctx.id,
          by,
          serverName: `${d.app.name} ${d.env.key} after failover (run ${ctx.id})`,
          resourceRow: Number(shape.branch.row_id),
          conn,
          notes: `Neon login locked out of the old side by Hub failover run ${ctx.id}.`
        })
        return `${note} ${await stepCheckCopy(conn, deps)}`
      }
      if (shape.kind !== 'rds') throw new DataError('STANDBY_UNSUPPORTED', 'No database standby.')
      const r = await read(Number(art.promoted_row))
      const host = String(r?.observed?.fields?.endpoint ?? '')
      if (!host)
        throw new DataError(
          'CHANGE_FAILED',
          'RDS did not say the promoted instance’s address yet: resume to ask again.'
        )
      const old = await openRecordOf(deps, shape.record_id)
      const port =
        typeof r?.observed?.fields?.port === 'number'
          ? (r.observed.fields.port as number)
          : old.port
      const conn: HubDbConnection = { ...old, host, port }
      const server = await getServerRow(shape.server_id)
      let admin: { user: string; password: string } | null = null
      try {
        admin = server ? openAdminSecret(server) : null
      } catch {
        admin = null
      }
      const note = await stepRecords(art, save, {
        runId: ctx.id,
        by,
        serverName: `${d.app.name} ${d.env.key} promoted standby (run ${ctx.id})`,
        resourceRow: Number(art.promoted_row),
        conn,
        admin,
        notes: `RDS replica promoted by Hub failover run ${ctx.id}.`
      })
      return `${note} ${await stepCheckCopy(conn, deps)}`
    })

    // 5 ── switch ──────────────────────────────────────────────────────────
    await ctx.step('switch', async () => {
      if (!fencedOrGone())
        throw new DataError('FENCE_UNPROVEN', 'The primary is not fenced: nothing is switched.')
      await assertHeld('the switch')
      if (!(art.switch as { deploy_id?: unknown } | undefined)?.deploy_id)
        await reproveFence('the switch')
      await assertNotRebooting(deps, target.driver?.id, 'The standby’s machine')
      return switchHome(
        art,
        save,
        {
          runId: ctx.id,
          envId,
          envKey: d.env.key,
          by,
          fromPlacement: Number(art.from_placement),
          toPlacement: Number(art.to_placement),
          fromRecord: art.old_record_id == null ? null : Number(art.old_record_id),
          toRecord: Number(art.new_record_id) || null,
          // The Apply now takes the promotion lock this run held since before the fence.
          beforeApply: () => hold.release()
        },
        deps
      )
    })

    // 6 ── names ───────────────────────────────────────────────────────────
    await ctx.step('dns', async () => {
      const edge = target.edge
      const { managed, unmanaged } = await managedNames(envId)
      const manual = [...unmanaged]
      if (!edge) {
        await save({ manual_names: [...manual, ...managed.map((m) => m.name)] })
        return {
          warn: true,
          note: `The standby location names no edge: point ${[...managed.map((m) => m.name), ...manual].join(', ') || 'the names'} there yourself.`
        }
      }
      const want = recordTypeFor(edge)
      const ok = managed.filter((m) => m.record_type === want)
      for (const m of managed) if (m.record_type !== want) manual.push(m.name)
      const todo = ok.filter((m) => !(m.values.length === 1 && m.values[0] === edge))
      if (todo.length) {
        await save(
          touchListed(
            art,
            todo.map((m) => m.row_id)
          )
        )
        const groups = new Map<string, typeof todo>()
        for (const m of todo) {
          const k = `${m.connection_id}|${m.type}`
          groups.set(k, [...(groups.get(k) ?? []), m])
        }
        let gi = 0
        for (const g of groups.values())
          await runChange(
            ctx,
            art,
            save,
            `dns_${gi++}`,
            {
              connectionId: g[0].connection_id,
              scope: 'app',
              appId: d.app.id,
              environmentId: envId,
              ops: g.map((m) => ({
                action: 'update' as const,
                resourceId: m.row_id,
                fields: m.type === 'aws.route53_record' ? { values: [edge] } : { content: edge }
              }))
            },
            actor,
            deps
          )
      }
      await save({ manual_names: manual, dns_ms: now() })
      const did = ok.map((m) => m.name)
      return {
        warn: manual.length > 0,
        note: `${did.length ? `${did.join(', ')} now point${did.length === 1 ? 's' : ''} at ${edge}.` : 'No managed name to point.'}${manual.length ? ` Point ${manual.join(', ')} at ${edge} yourself.` : ''}`
      }
    })

    // 7 ── maintenance off on the new side ─────────────────────────────────
    await ctx.step('open', async () => {
      let last: unknown = null
      for (let i = 0; i < 6; i++) {
        try {
          const ch = await chFor(envId)
          await ch.call('POST', 'maintenance', { on: false })
          return 'Maintenance is off on the standby side.'
        } catch (err) {
          last = err
          await sleep(10_000)
        }
      }
      return {
        warn: true,
        note: `The new side did not take “maintenance off” yet (${errText(last).slice(0, 120)}): turn it off from the environment page once its names reach it.`
      }
    })

    // 8 ── smoke ───────────────────────────────────────────────────────────
    await ctx.step('smoke', async () => {
      const smoke = deps.smoke ?? defaultSmoke(deps)
      const verdict = await smoke(envId, ctx.id)
      await save({ smoke: verdict, smoke_ms: now() })
      if (verdict === 'passed') return 'The smoke checks passed on the standby side.'
      if (verdict === 'none')
        return { note: 'No smoke suite: the app answers its version.', warn: false }
      return {
        warn: true,
        note:
          verdict === 'failed'
            ? 'A smoke check FAILED on the standby side: look at the smoke run before people do.'
            : 'The smoke checks could not be judged (the app did not answer them yet).'
      }
    })

    // 9 ── record ──────────────────────────────────────────────────────────
    let result: Record<string, unknown> = {}
    await ctx.step('record', async () => {
      const end = Number(art.smoke_ms ?? now())
      const rto = Math.max(0, Math.round((end - Number(art.started_ms)) / 1000))
      const rpo = art.rpo_seconds == null ? null : Number(art.rpo_seconds)
      const drill = plan.kind === 'failover_drill'
      await patchStandby(envId, {
        status: 'failed_over',
        // The sides swap: the standby row now names the side the environment left.
        placement_id: sb.primary_placement_id,
        driver_id: primary.driver?.id ?? null,
        stack: primary.stack,
        primary_placement_id: sb.placement_id,
        db_resource_id: shape.kind === 'neon' ? sb.db_resource_id : null,
        // Kept: the database left on the old side (a re-seed names it; it copies the live one).
        db_source_resource_id: sb.db_source_resource_id,
        old_db_resource_id: shape.kind === 'rds' ? shape.instance.row_id : sb.old_db_resource_id,
        failed_over_at: new Date(now()).toISOString(),
        last_failover_run_id: ctx.id,
        lag_seconds: null,
        lag_at: null,
        lag_note: null,
        ...(drill
          ? {
              last_drill_run_id: ctx.id,
              last_drill_at: new Date(now()).toISOString(),
              last_rto_seconds: rto,
              last_rpo_seconds: rpo,
              drill_reminded_at: null
            }
          : {})
      })
      result = {
        rto_seconds: rto,
        rpo_seconds: rpo,
        lost_seconds: art.lost_seconds ?? null,
        primary_gone: art.gone === true,
        smoke: art.smoke ?? null,
        manual_names: art.manual_names ?? [],
        drill
      }
      hubNotify('failover.finished', {
        envId,
        title: drill ? `Failover drill done: ${d.env.key}` : `Failed over: ${d.env.key}`,
        detail: `recovery ${rto} s${rpo == null ? '' : `, data-loss window ${rpo} s`}`,
        link: `/hub/data?env=${envId}`
      })
      return `Recovered in ${rto} s${rpo == null ? '' : `; data-loss window ${rpo} s${art.lost_seconds === 0 ? ' (nothing lost: the replica caught up)' : ''}`}.`
    })
    return { result }
  }
}

async function openRecordOf(deps: FailoverDeps, id: number): Promise<HubDbConnection> {
  const open = deps.openRecord ?? (await import('../db/databases.js')).openDatabaseConnection
  return open(id)
}

/**
 * Neon, primary gone: the database-level fence. The app's login on the branch gets a new
 * password (a carried change); the standby side gets a record with it; the old side cannot sign
 * in any more. The role row: the one the Hub manages, or adopted now.
 */
async function neonLockOut(
  ctx: RunCtx,
  art: Art,
  save: Save,
  shape: NeonShape,
  d: Awaited<ReturnType<typeof envData>>,
  actor: Awaited<ReturnType<typeof runActor>>,
  deps: FailoverDeps
) {
  if (!shape.branch.neon_id || !shape.login)
    throw new DataError(
      'FENCE_UNPROVEN',
      'The branch or the app’s login is not known: the Hub will not risk two writers on one database.'
    )
  const branch = `${shape.project.neon_id}/${shape.branch.neon_id}`
  if (!art.new_branch) await save({ new_branch: branch })
  if (!art.new_role_row) {
    const { listResources } = await import('../providers/store.js')
    const role = (
      await listResources({ type: 'neon.role', externalId: `${branch}/${shape.login}` })
    )[0]
    if (role) await save({ ...touchListed(art, [role.id]), new_role_row: role.id })
  }
  await stepNeonPassword(
    ctx,
    art,
    save,
    { connectionId: shape.connection_id, appId: d.app.id, envId: d.env.id, role: shape.login },
    actor,
    deps
  )
  // A new password does not end sessions already open (nor the pooler's server connections):
  // end every session of the login with the NEW credentials, then prove none is left.
  const old = await (
    deps.openRecord ?? (await import('../db/databases.js')).openDatabaseConnection
  )(shape.record_id)
  const conn: HubDbConnection = { ...old, password: await neonPassword(art, deps) }
  const exec = deps.dbExec ?? (await import('../data/env-db.js')).withDatabaseExec
  const sleep = sleepOf(deps)
  let left = -1
  for (let i = 0; i < 6; i++) {
    left = await exec(conn, async (q) => {
      await q(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ? AND pid <> pg_backend_pid()',
        [shape.login]
      )
      const r = await q(
        'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE usename = ? AND pid <> pg_backend_pid()',
        [shape.login]
      )
      return Number(r[0]?.n ?? r[0]?.count ?? 0)
    })
    if (left === 0) break
    await sleep(5_000)
  }
  if (left !== 0)
    throw new DataError(
      'NEON_SESSIONS_LEFT',
      `${left} session(s) of ${shape.login} are still open on the Neon branch after the password change: the old side may still write. Nothing was switched; resume to try again.`
    )
  await save({ sessions_cut_at: new Date().toISOString() })
  return `The app’s login ${shape.login} has a new password and none of its old sessions is left: the old side can no longer reach the database.`
}

/**
 * The environment's own Apply now with its placement AND database record swapped inside the
 * promotion lock (onLocked, before gather reads them): the stack is rendered on the standby
 * driver. A start refused before anything deployed puts both back (onEnd with no deploy).
 */
export async function switchHome(
  art: Art,
  save: Save,
  o: {
    runId: number
    envId: number
    envKey: string
    by: string | null
    fromPlacement: number
    toPlacement: number
    fromRecord: number | null
    toRecord: number | null
    /** Lets go of the promotion lock the run held, right before the Apply now takes it. */
    beforeApply?: () => Promise<void>
  },
  deps: FailoverDeps
): Promise<string> {
  const { attachDatabase, holdDatabase } = await import('../db/databases.js')
  const sw = { ...((art.switch as Record<string, unknown> | undefined) ?? {}) }
  const sleep = sleepOf(deps)
  const wait =
    deps.waitDeploy ??
    (async (deployId: number) => {
      const { awaitPromotion } = await import('../promote-run.js')
      await awaitPromotion(deployId).catch(() => undefined)
      for (let i = 0; i < 360; i++) {
        const r = (await db('nivaro_hub_deploys').where({ id: deployId }).first('status')) as
          | { status: string }
          | undefined
        if (!r) return 'gone'
        if (r.status !== 'running') return r.status
        await sleep(5_000)
      }
      return 'running'
    })
  if (typeof sw.deploy_id === 'number') {
    const status = await wait(sw.deploy_id)
    if (status === 'success') {
      await save({ switch: { ...sw, done_at: new Date().toISOString() } })
      return `The environment runs on the standby side (deploy ${sw.deploy_id}).`
    }
  }
  const env = (await db('nivaro_hub_environments').where({ id: o.envId }).first('placement_id')) as
    | { placement_id: number | null }
    | undefined
  if (env?.placement_id !== o.fromPlacement && env?.placement_id !== o.toPlacement)
    throw new DataError(
      'TARGET_CHANGED',
      'The environment runs somewhere else than this failover moves it from: nothing was switched.'
    )
  const setPlacement = (id: number) =>
    db('nivaro_hub_environments')
      .where({ id: o.envId })
      .update({ placement_id: id, updated_at: new Date() })
  const apply =
    deps.apply ??
    (async (envId: number, req: Parameters<NonNullable<FailoverDeps['apply']>>[1]) => {
      const { startStackApply } = await import('../promote-run.js')
      return startStackApply(envId, req)
    })
  // Re-review R5: the switch start is written BEFORE the Apply now (whose onLocked moves the
  // placement): from here on the run is past its point of no return (no abandon).
  await save({ switch: { ...sw, started_at: new Date().toISOString(), from: o.fromPlacement } })
  sw.started_at = new Date().toISOString()
  await o.beforeApply?.()
  let started: { deployId: number }
  try {
    started = await apply(o.envId, {
      confirm: o.envKey,
      user: o.by ? { id: o.by } : null,
      // A failover is treated like a rollback: freezes and deploy windows do not stop it.
      freezeExempt: 'data',
      hooks: {
        onLocked: async () => {
          await setPlacement(o.toPlacement)
          if (o.toRecord)
            await attachDatabase(o.toRecord, o.envId, undefined, {
              expect: ['ready'],
              heldBy: o.runId
            })
        },
        onEnd: async (ok, deployId) => {
          if (!ok && deployId === null) {
            await setPlacement(o.fromPlacement).catch(() => undefined)
            if (o.toRecord && o.fromRecord)
              await attachDatabase(o.fromRecord, o.envId, undefined, { heldBy: o.runId }).catch(
                () => undefined
              )
          }
        }
      }
    })
  } catch (err) {
    throw new DataError(
      'SWITCH_FAILED',
      `The environment could not be started on the standby side: ${errText(err).slice(0, 300)}`
    )
  }
  await save({ switch: { ...sw, deploy_id: started.deployId } })
  const status = await wait(started.deployId)
  if (status !== 'success')
    throw new DataError(
      'SWITCH_FAILED',
      `The deploy on the standby side (${started.deployId}) ended ${status}: resume tries again.`
    )
  // The new record is the environment's own now: no run holds it any more.
  if (o.toRecord) await holdDatabase(o.toRecord, null).catch(() => undefined)
  await save({ switch: { ...sw, deploy_id: started.deployId, done_at: new Date().toISOString() } })
  return `The environment runs on the standby side (deploy ${started.deployId}).`
}

/** The default smoke step: the environment's suite run now, or (no suite) its version answers. */
function defaultSmoke(deps: FailoverDeps) {
  return async (envId: number, runId: number) => {
    const smoke = await import('../verify/smoke.js')
    const suite = await smoke.readSuite(envId)
    if (!suite?.checks.length || !suite.enabled) {
      const ch = await (await channelOf(deps))(envId)
      for (let i = 0; i < 6; i++) {
        if (await ch.version().catch(() => null)) return 'none' as const
        await sleepOf(deps)(10_000)
      }
      return 'unverified' as const
    }
    const env = (await db('nivaro_hub_environments').where({ id: envId }).first('app_id')) as {
      app_id: number
    }
    const id = await smoke.queueRun({
      appId: Number(env.app_id),
      envId,
      sourceKey: `failover:${runId}`,
      trigger: 'failover',
      dueAt: new Date(),
      suite
    })
    if (id == null) return 'unverified' as const
    await smoke.executeRun(id)
    const r = await smoke.readRun(id)
    return r?.status === 'passed' ? 'passed' : r?.status === 'failed' ? 'failed' : 'unverified'
  }
}

export type { RdsShape }
