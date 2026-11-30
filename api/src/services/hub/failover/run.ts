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
import { type RunCtx, resumeDataRun, startDataRun } from '../data/runner.js'
import { patchRun, readRun } from '../data/runs.js'
import { DataError } from '../data/types.js'
import type { HubDbConnection } from '../db/connection.js'
import { getServerRow, openAdminSecret } from '../db/servers.js'
import { hubNotify } from '../providers/notify-hook.js'
import { agentOps, channelOf, type FailoverDeps, nowOf, sleepOf } from './deps.js'
import { managedNames, recordTypeFor, sideOf } from './facts.js'
import { FAILOVER_STEPS, type FailoverPlan, GONE_PHRASE, planFailover } from './plan.js'
import { touchListed, waitResource } from './standby.js'
import { patchStandby, readStandby } from './store.js'

/**
 * hubx failover: the failover run (kind `failover`, or `failover_drill` on a non-production
 * environment). The order is the move invariants applied (services/hub/move/rollback.ts):
 *
 *   1. FENCE the primary, proven: its stack removed on its agent (volumes kept) and read back as
 *      gone; strict maintenance first. Not proven → the run stops (FENCE_UNPROVEN) unless the
 *      person said “the primary is gone” (typed). On that path a Neon database — which both
 *      sides share — is fenced AT THE DATABASE: the app's login gets a new password only the
 *      standby side receives. An RDS replica becomes a separate database when promoted, so an old
 *      side still running would only write to the old instance (lost writes, said on the plan).
 *   2. catch up (fenced RDS: until the replica's lag is 0), 3. promote (refused in code unless
 *      step 1 finished), 4. record the new database, 5. Apply now on the standby placement with
 *      placement AND database swapped inside its lock, 6. names, 7. maintenance off, 8. smoke,
 *      9. record the measured RTO / RPO and swap the standby row's sides.
 *
 * Never two writers on one database, never an app with no working home: the primary is only
 * given up once the standby side has been promoted and the Apply now on it succeeded; until the
 * switch the environment row still names the primary.
 */

const MAINT_MESSAGE = 'This environment is moving to its standby location.'
const CATCH_UP_MS = 10 * 60_000

export function goneConfirmed(body: Record<string, unknown>): boolean {
  return (
    String(body.gone_confirm ?? '')
      .trim()
      .toLowerCase() === GONE_PHRASE
  )
}

async function checkedPlan(
  envId: number,
  body: Record<string, unknown>,
  deps: FailoverDeps
): Promise<FailoverPlan> {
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
  if (plan.primary_gone && !goneConfirmed(body))
    throw new DataError(
      'GONE_CONFIRM',
      `Type “${GONE_PHRASE}” to confirm the primary location is lost and cannot be stopped.`
    )
  return plan
}

export async function startFailover(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {}
): Promise<number> {
  const plan = await checkedPlan(envId, body, deps)
  const d = await envData(envId)
  const shape = await (deps.shape ?? readDbShape)(d)
  const before = await readStandby(envId)
  // Before the run starts (a run awaited in tests ends before startDataRun answers).
  await patchStandby(envId, { status: 'failing_over' })
  let runId: number
  try {
    runId = await startDataRun({
      kind: plan.kind,
      environmentId: envId,
      envIds: [envId],
      steps: FAILOVER_STEPS,
      plan: { ...plan } as unknown as Record<string, unknown>,
      planHash: plan.plan_hash,
      by,
      body: failoverBody(envId, shape, by, deps),
      deps
    })
  } catch (err) {
    if (before) await patchStandby(envId, { status: before.status })
    throw err
  }
  const now = await readStandby(envId)
  if (now?.status === 'failing_over') await patchStandby(envId, { last_failover_run_id: runId })
  return runId
}

/**
 * Continues a failover that stopped (interrupted or failed). `primary_gone` (+ the typed phrase)
 * may be added on a run that stopped at the fence: the gone path is then taken (never on a
 * drill).
 */
export async function resumeFailover(
  runId: number,
  body: Record<string, unknown>,
  deps: FailoverDeps = {}
): Promise<void> {
  const run = await readRun(runId)
  if (!run || (run.kind !== 'failover' && run.kind !== 'failover_drill'))
    throw new DataError('NOT_FOUND', 'No such run.', 404)
  if (body.primary_gone === true) {
    if (run.kind === 'failover_drill')
      throw new DataError('GONE_CONFIRM', 'A drill never takes the “primary is gone” path.')
    if (!goneConfirmed(body))
      throw new DataError('GONE_CONFIRM', `Type “${GONE_PHRASE}” to confirm.`)
    // Kept in the run's artifact (written by Hub code only); the fence step reads it.
    await patchRun(runId, { artifact: { ...(run.artifact ?? {}), gone_allowed: true } })
  }
  const d = await envData(run.environment_id)
  const shape = await (deps.shape ?? readDbShape)(d)
  await resumeDataRun(runId, {
    envIds: [run.environment_id],
    body: failoverBody(run.environment_id, shape, run.started_by, deps),
    deps,
    statuses: ['interrupted', 'waiting', 'failed']
  })
}

function failoverBody(envId: number, shapeAtStart: DbShape, by: string | null, deps: FailoverDeps) {
  return async (ctx: RunCtx) => {
    const run = await readRun(ctx.id)
    const plan = (run?.plan ?? {}) as unknown as FailoverPlan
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

    // 1 ── fence ───────────────────────────────────────────────────────────
    await ctx.step('fence', async () => {
      if (art.fenced_at) return 'The primary was fenced.'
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
        try {
          try {
            await agent.agentRemove(primary.driver, primary.stack, {
              removeVolumes: false,
              owner: { app: d.app.key, environment: d.env.key }
            })
          } catch (err) {
            if ((err as { code?: unknown }).code !== 'STACK_NOT_FOUND') throw err
          }
          // Proof: the agent reads the stack back as gone (null), never “asked to stop”.
          const st = await agent.agentStack(primary.driver, primary.stack)
          if (st === null) stopped = true
          else why.push(`the agent still reports ${primary.stack}`)
        } catch (err) {
          why.push(`its agent does not answer (${errText(err).slice(0, 120)})`)
        }
      } else why.push('the primary has no Docker stack the Hub can stop')
      if (stopped) {
        await save({ fenced_at: new Date(now()).toISOString(), fence_note: why.join('; ') || null })
        return `The primary is fenced: ${primary.stack} is stopped on ${primary.driver?.name} (volumes kept)${art.maintenance_set ? ', after strict maintenance' : ''}.`
      }
      const fresh = (await readRun(ctx.id))?.artifact ?? {}
      if (!plan.primary_gone && fresh.gone_allowed !== true)
        throw new DataError(
          'FENCE_UNPROVEN',
          `The primary could not be fenced (${why.join('; ')}). Nothing else was changed. If the primary location is lost, resume with “${GONE_PHRASE}”.`
        )
      await save({ gone: true, gone_at: new Date(now()).toISOString(), fence_note: why.join('; ') })
      return {
        warn: true,
        note: `The primary could not be fenced (${why.join('; ')}); going on because you confirmed it is gone.`
      }
    })
    const fencedOrGone = () => !!art.fenced_at || art.gone === true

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
      if (art.gone) {
        const lost = sb.lag_seconds
        await save({ rpo_seconds: lost, lost_seconds: lost })
        return {
          note:
            lost === null
              ? 'Primary gone: no recent lag reading, so how much was lost is unknown.'
              : `Primary gone: about ${lost} s of writes may be lost (the last lag reading).`,
          skipped: true
        }
      }
      const until = now() + CATCH_UP_MS
      let first: number | null | undefined
      let last: number | null = null
      for (;;) {
        last = await reader(row)
        if (first === undefined) {
          first = last
          // The exposure: what a sudden loss at the fence would have cost (the drill's RPO).
          await save({ rpo_seconds: last })
        }
        if (last === 0) {
          await save({ lost_seconds: 0, caught_up_ms: now() })
          return `The replica caught up (lag 0 s; ${first ?? 'no'} s when the primary stopped).`
        }
        if (now() > until) {
          await save({ lost_seconds: last })
          return {
            warn: true,
            note:
              last === null
                ? 'RDS gave no lag figure within 10 minutes: promoting anyway (the primary is stopped, so nothing new is written).'
                : `The replica still reported ${last} s of lag after 10 minutes: promoting anyway.`
          }
        }
        await sleep(15_000)
      }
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
        return neonLockOut(ctx, art, save, shape, d, actor, deps)
      }
      if (shape.kind !== 'rds' || !sb.db_resource_id)
        throw new DataError('STANDBY_UNSUPPORTED', 'No database standby.')
      const row = await read(sb.db_resource_id)
      if (!row || row.deleted_at) throw new DataError('CHANGE_FAILED', 'The replica is gone.')
      if (row.observed?.fields.read_replica !== false) {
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
          toRecord: Number(art.new_record_id) || null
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
  return `The app’s login ${shape.login} has a new password: the old side can no longer reach the database.`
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
