import { randomBytes } from 'node:crypto'
import { db } from '../../../db/index.js'
import {
  type Art,
  deleteListed,
  listed,
  runActor,
  runChange,
  type Save,
  stepRows
} from '../data/copy-switch.js'
import { type DbShape, readDbShape } from '../data/db-shape.js'
import { envData } from '../data/env-db.js'
import { assertGate } from '../data/gate.js'
import { type RunCtx, resumeDataRun, startDataRun } from '../data/runner.js'
import { readRun } from '../data/runs.js'
import { DataError } from '../data/types.js'
import type { DockerDriverRow } from '../drivers.js'
import type { HubResourceRow } from '../providers/store.js'
import {
  agentOps,
  assertNotRebooting,
  deployedOf,
  type FailoverDeps,
  nowOf,
  prepareOf,
  sleepOf
} from './deps.js'
import { locationOf, managedNames, sideOf } from './facts.js'
import {
  planRemove,
  planStandby,
  type RemovePlan,
  replicaIdentifier,
  type StandbyPlan
} from './plan.js'
import { patchStandby, readStandby, upsertStandby } from './store.js'

/**
 * hubx failover: setting up a standby (or re-seeding the old side after a failover) and removing
 * one — data runs of kinds `standby` / `standby_remove` (admin only, the environment's data lock,
 * heartbeat, resume). Every provider write is a carried change (origin `{kind: 'data'}`).
 */

export const STANDBY_STEPS = [
  { key: 'placement', label: 'Record the standby placement' },
  { key: 'stack', label: 'Deploy the stack on the standby location, scaled to 0' },
  { key: 'replica', label: 'Make the standby database' },
  { key: 'replica_wait', label: 'Wait until the standby database is ready' },
  { key: 'names_ttl', label: 'Lower the names’ TTL' },
  { key: 'ready', label: 'Mark the standby ready' }
] as const

export const REMOVE_STEPS = [
  { key: 'stack', label: 'Remove the standby stack (volumes kept)' },
  { key: 'replica', label: 'Delete the standby database' },
  { key: 'placement', label: 'Forget the standby placement' },
  { key: 'done', label: 'Mark the standby removed' }
] as const

const STACK_CONVERGE_MS = 30 * 60_000
const REPLICA_WAIT_MS = 3 * 60 * 60_000

function confirmOf(plan: { confirm: string }, body: Record<string, unknown>) {
  if (String(body.confirm ?? '').trim() !== plan.confirm)
    throw new DataError(
      'CONFIRM_MISMATCH',
      `Type the environment key (${plan.confirm}) to confirm.`
    )
}

function planFresh<T extends { plan_hash: string; blocked: boolean }>(
  plan: T,
  body: Record<string, unknown>
): void {
  if (body.plan_hash !== plan.plan_hash)
    throw new DataError('PLAN_CHANGED', 'The facts changed since the plan: review it again.', 409, {
      plan
    })
  if (plan.blocked)
    throw new DataError('PLAN_BLOCKED', 'The plan has a check that blocks it.', 409, { plan })
}

/**
 * Applies the environment's stack on a Docker side with every role at 0 replicas and no names
 * (ruling F5): ready to run, never serving. Waits until swarm says converged.
 */
export async function applyIdleStack(
  o: { envId: number; placementId: number; driverId: number; stack: string; fromStack: string },
  deps: FailoverDeps
): Promise<{ driver: DockerDriverRow; specHash: string }> {
  const want = await (await deployedOf(deps))(o.envId, o.fromStack)
  if (!want)
    throw new DataError(
      'CHANGE_FAILED',
      'The Hub has no record of what the environment’s stack runs: deploy it once, then try again.'
    )
  const prepared = await (await prepareOf(deps))(
    o.envId,
    { name: o.stack, driverId: o.driverId, ...want },
    { placementId: o.placementId }
  )
  const spec = { ...prepared.spec }
  spec.roles = spec.roles.map((r) => ({ ...r, replicas: 0 }))
  spec.hostnames = []
  delete spec.redirect_hostnames
  delete spec.edge_tls
  delete spec.host_pattern
  await assertNotRebooting(deps, o.driverId, `The machine of ${prepared.driver.name}`)
  const agent = await agentOps(deps)
  const applied = await agent.agentApply(prepared.driver, o.stack, spec, {
    pullAuth: prepared.pullAuth
  })
  const hash = applied?.spec_hash
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
    throw new DataError('CHANGE_FAILED', 'The Hub agent answered without a spec hash.')
  const sleep = sleepOf(deps)
  const now = nowOf(deps)
  const until = now() + STACK_CONVERGE_MS
  for (;;) {
    const st = await agent.agentStack(prepared.driver, o.stack, hash).catch(() => null)
    if (st?.state === 'converged') return { driver: prepared.driver, specHash: hash }
    if (st?.state === 'rolled_back' || st?.state === 'paused')
      throw new DataError('CHANGE_FAILED', `Swarm did not apply ${o.stack} (${st.state}).`)
    if (now() > until)
      throw new DataError(
        'CHANGE_FAILED',
        `${o.stack} did not converge within 30 minutes: resume to wait on.`
      )
    await sleep(5_000)
  }
}

/** Waits until a resource the run made answers `ready` per `ok` (RDS: available). */
export async function waitResource(
  rowId: number,
  ok: (r: HubResourceRow) => boolean,
  what: string,
  deps: FailoverDeps,
  maxMs = REPLICA_WAIT_MS
): Promise<HubResourceRow> {
  const read = deps.readResource ?? (await import('../providers/store.js')).readResource
  const observe =
    deps.observe ??
    (async (id: number) => {
      const { observeOne } = await import('../providers/observe.js')
      await observeOne(id)
    })
  const sleep = sleepOf(deps)
  const now = nowOf(deps)
  const until = now() + maxMs
  for (;;) {
    await observe(rowId).catch(() => undefined)
    const r = await read(rowId)
    if (r && ok(r)) return r
    const st = r?.observed?.status ?? null
    if (st && /fail|incompatible|storage-full/.test(st))
      throw new DataError('CHANGE_FAILED', `${what} is ${st}.`)
    if (now() > until)
      throw new DataError('CHANGE_FAILED', `${what} is still not ready: resume to wait on.`)
    await sleep(30_000)
  }
}

/** Pure: the RDS replica's create fields (the source's size and login; the standby's network). */
export function replicaFields(o: {
  source: HubResourceRow
  name: string
  region: string
  sourceRegion: string | null
  subnetGroup: number
  dbSg: number
  masterPassword: string
}): Record<string, unknown> {
  const f = o.source.observed?.fields ?? {}
  const d = (o.source.desired ?? {}) as Record<string, unknown>
  const pick = (k: string) => (d[k] !== undefined ? d[k] : f[k])
  return {
    region: o.region,
    name: o.name,
    engine: pick('engine'),
    instance_class: pick('instance_class'),
    allocated_storage_gb: pick('allocated_storage_gb'),
    storage_type: pick('storage_type') ?? 'gp3',
    multi_az: false,
    master_username: pick('master_username'),
    // Never sent (a replica carries its source's logins); the field is required by the type.
    master_password: o.masterPassword,
    subnet_group: { resourceId: o.subnetGroup },
    security_groups: [{ resourceId: o.dbSg }],
    backup_retention_days: pick('backup_retention_days') ?? 7,
    publicly_accessible: pick('publicly_accessible') === true,
    deletion_protection: true,
    storage_encrypted: pick('storage_encrypted') !== false,
    replica_of: { resourceId: o.source.id },
    ...(o.sourceRegion && o.sourceRegion !== o.region
      ? { replica_source_region: o.sourceRegion }
      : {}),
    read_replica: true
  }
}

/** Adds rows to the run's update-only list (ruling F6, engine/gates.ts judgeDataOrigin). */
export function touchListed(art: Art, ids: number[]): Art {
  const box = { ...((art.touch as Record<string, unknown> | undefined) ?? {}) }
  const have = Array.isArray(box.resources) ? (box.resources as number[]) : []
  box.resources = [...new Set([...have, ...ids.filter((x) => Number.isSafeInteger(x))])]
  return { ...art, touch: box }
}

// ─── Set up / re-seed ───────────────────────────────────────────────────────

export async function startStandby(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {}
): Promise<number> {
  await assertGate('failover_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = await planStandby(envId, body, deps)
  planFresh(plan, body)
  confirmOf(plan, body)
  const d = await envData(envId)
  const shape = await (deps.shape ?? readDbShape)(d)
  if (!plan.database.kind) throw new DataError('STANDBY_UNSUPPORTED', 'No database standby here.')
  const had = await readStandby(envId)
  await upsertStandby(envId, d.app.id, {
    status: 'setting_up',
    db_kind: plan.database.kind,
    primary_placement_id: d.env.placement_id,
    driver_id: plan.standby.driver_id,
    stack: plan.standby.stack,
    // A re-seed keeps the old side's placement when it is the same driver (step `placement`).
    placement_id:
      plan.reseed && had?.driver_id === plan.standby.driver_id ? had.placement_id : null,
    db_source_resource_id: plan.database.source_row,
    db_resource_id:
      plan.reseed && plan.database.kind === 'neon_replica' ? (had?.db_resource_id ?? null) : null,
    cost_monthly_cents: plan.cost.monthly_cents,
    cost_currency: plan.cost.currency,
    drill_every_days: plan.drill_every_days,
    lag_seconds: null,
    lag_at: null,
    lag_note: null,
    created_by: by
  })
  const runId = await startDataRun({
    kind: 'standby',
    environmentId: envId,
    envIds: [envId],
    steps: STANDBY_STEPS,
    plan: { ...plan } as unknown as Record<string, unknown>,
    planHash: plan.plan_hash,
    by,
    body: standbyBody(envId, plan, shape, by, deps),
    deps
  })
  await patchStandby(envId, { last_setup_run_id: runId })
  return runId
}

export async function resumeStandby(runId: number, deps: FailoverDeps = {}): Promise<void> {
  const run = await readRun(runId)
  if (!run || run.kind !== 'standby') throw new DataError('NOT_FOUND', 'No such run.', 404)
  const plan = run.plan as unknown as StandbyPlan
  const d = await envData(run.environment_id)
  const shape = await (deps.shape ?? readDbShape)(d)
  await resumeDataRun(runId, {
    envIds: [run.environment_id],
    body: standbyBody(run.environment_id, plan, shape, run.started_by, deps),
    deps,
    statuses: ['interrupted', 'waiting', 'failed']
  })
}

function standbyBody(
  envId: number,
  plan: StandbyPlan,
  shape: DbShape,
  by: string | null,
  deps: FailoverDeps
) {
  return async (ctx: RunCtx) => {
    const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    const actor = await runActor(by, deps)
    const d = await envData(envId)
    const driverId = Number(plan.standby.driver_id)
    const stack = String(plan.standby.stack)

    await ctx.step('placement', async () => {
      const sb = await readStandby(envId)
      if (sb?.placement_id) {
        const side = await sideOf(sb.placement_id)
        if (side.driver?.id === driverId && side.stack === stack) {
          await save({ placement_id: sb.placement_id })
          return `Placement ${sb.placement_id} on ${side.driver.name} is kept.`
        }
      }
      if (Number(art.placement_id)) return `Placement ${art.placement_id} recorded.`
      // A placement an interrupted try made (no environment on it) is taken, never a second one.
      const { createPlacement, getPlacement } = await import('../drivers.js')
      const rows = (await db('nivaro_hub_placements')
        .where({ kind: 'dedicated', driver_id: driverId })
        .select('id')) as Array<{ id: number }>
      for (const r of rows) {
        const pl = await getPlacement(Number(r.id))
        if (pl?.kind !== 'dedicated' || pl.target.stack !== stack) continue
        const used = await db('nivaro_hub_environments').where({ placement_id: pl.id }).first('id')
        if (used) continue
        await save({ placement_id: pl.id })
        await patchStandby(envId, { placement_id: pl.id, driver_id: driverId, stack })
        return `Placement ${pl.id} on the standby location (stack ${stack}) is taken.`
      }
      const p = await createPlacement({ kind: 'dedicated', driver_id: driverId, target: { stack } })
      await save({ placement_id: p.id })
      await patchStandby(envId, { placement_id: p.id, driver_id: driverId, stack })
      return `Placement ${p.id} recorded on the standby location (stack ${stack}).`
    })

    await ctx.step('stack', async () => {
      const primary = await sideOf(d.env.placement_id)
      const done = await applyIdleStack(
        {
          envId,
          placementId: Number(art.placement_id),
          driverId,
          stack,
          fromStack: primary.stack ?? stack
        },
        deps
      )
      await save({ stack_hash: done.specHash })
      return `${stack} is deployed on ${done.driver.name} with every role at 0 replicas and no names.`
    })

    await ctx.step('replica', async () => {
      if (Number(art.replica_row))
        return `The standby database (resource ${art.replica_row}) is already made.`
      if (shape.kind === 'rds') {
        const target = await locationOf(driverId)
        if (!target?.region || !target.rds_subnet_group || !target.db_sg)
          throw new DataError(
            'STANDBY_NO_DB_NETWORK',
            'The standby location has no database network (subnet group and security group).'
          )
        const read = deps.readResource ?? (await import('../providers/store.js')).readResource
        const source = await read(shape.instance.row_id)
        if (!source || source.deleted_at)
          throw new DataError('CHANGE_FAILED', 'The database to copy is no longer managed.')
        const name = replicaIdentifier(shape.instance.identifier, ctx.id)
        const change = await runChange(
          ctx,
          art,
          save,
          'replica',
          {
            connectionId: shape.connection_id,
            scope: 'app',
            appId: d.app.id,
            environmentId: envId,
            ops: [
              {
                action: 'create',
                type: 'aws.rds_instance',
                fields: replicaFields({
                  source,
                  name,
                  region: target.region,
                  sourceRegion: shape.instance.region,
                  subnetGroup: target.rds_subnet_group,
                  dbSg: target.db_sg,
                  masterPassword: `nvr-${randomBytes(24).toString('base64url')}`
                })
              }
            ]
          },
          actor,
          deps
        )
        const row = stepRows(change)[0]
        if (!row) throw new DataError('CHANGE_FAILED', 'The replica has no Hub row.')
        await save({ ...listed(art, 'made', 'resources', [row]), replica_row: row, replica: name })
        await patchStandby(envId, { db_resource_id: row })
        return `RDS is making the replica ${name} in ${target.region}.`
      }
      if (shape.kind === 'neon') {
        const sb = await readStandby(envId)
        const read = deps.readResource ?? (await import('../providers/store.js')).readResource
        const kept = sb?.db_resource_id ? await read(sb.db_resource_id) : null
        if (kept && !kept.deleted_at) {
          await save({ replica_row: kept.id })
          return 'The Neon read-only compute made before is kept.'
        }
        const ep: Record<string, unknown> = {
          project: { resourceId: shape.project.row_id },
          branch: { resourceId: Number(shape.branch.row_id) },
          type: 'read_only'
        }
        if (shape.endpoint?.min_cu != null) ep.minCu = shape.endpoint.min_cu
        if (shape.endpoint?.max_cu != null) ep.maxCu = shape.endpoint.max_cu
        if (shape.endpoint?.suspend_s != null) ep.suspendTimeoutSeconds = shape.endpoint.suspend_s
        const change = await runChange(
          ctx,
          art,
          save,
          'replica',
          {
            connectionId: shape.connection_id,
            scope: 'app',
            appId: d.app.id,
            environmentId: envId,
            ops: [{ action: 'create', type: 'neon.endpoint', fields: ep }]
          },
          actor,
          deps
        )
        const row = stepRows(change)[0]
        if (!row) throw new DataError('CHANGE_FAILED', 'The read-only compute has no Hub row.')
        await save({ ...listed(art, 'made', 'resources', [row]), replica_row: row })
        await patchStandby(envId, { db_resource_id: row })
        return 'A read-only Neon compute on the branch stands by.'
      }
      throw new DataError('STANDBY_UNSUPPORTED', 'This database has no standby the Hub can make.')
    })

    await ctx.step('replica_wait', async () => {
      const row = Number(art.replica_row)
      if (shape.kind === 'neon') return { note: 'Neon computes start when asked.', skipped: true }
      const r = await waitResource(
        row,
        (x) => x.observed?.status === 'available' && x.observed.fields.read_replica === true,
        `The replica ${art.replica ?? row}`,
        deps
      )
      return `${r.external_id} is available and copying.`
    })

    await ctx.step('names_ttl', async () => {
      const to = plan.names.lower_ttl_to
      if (!to) return { note: 'Left as they are (asked).', skipped: true }
      const { managed } = await managedNames(envId)
      const lower = managed.filter((m) => (m.ttl ?? 300) > to)
      if (!lower.length)
        return { note: 'Every managed name already has a short TTL.', skipped: true }
      await save(
        touchListed(
          art,
          lower.map((m) => m.row_id)
        )
      )
      const groups = new Map<number, typeof lower>()
      for (const m of lower)
        groups.set(m.connection_id, [...(groups.get(m.connection_id) ?? []), m])
      let gi = 0
      for (const [connectionId, g] of groups) {
        await runChange(
          ctx,
          art,
          save,
          `ttl_${gi++}`,
          {
            connectionId,
            scope: 'app',
            appId: d.app.id,
            environmentId: envId,
            ops: g.map((m) => ({
              action: 'update' as const,
              resourceId: m.row_id,
              fields: { ttl: to }
            }))
          },
          actor,
          deps
        )
      }
      await patchStandby(envId, { dns_ttl: to })
      return `${lower.map((m) => m.name).join(', ')} now ${lower.length === 1 ? 'has' : 'have'} a ${to} s TTL.`
    })

    await ctx.step('ready', async () => {
      let lag: number | null = null
      if (shape.kind === 'rds') {
        const read = deps.readResource ?? (await import('../providers/store.js')).readResource
        const r = await read(Number(art.replica_row))
        const reader = deps.lag ?? (await import('./facts.js')).rdsReplicaLag
        lag = r ? (await reader(r)).seconds : null
      } else lag = 0
      await patchStandby(envId, {
        status: 'ready',
        lag_seconds: lag,
        lag_at: new Date(nowOf(deps)()).toISOString(),
        lag_note: shape.kind === 'neon' ? 'Same Neon storage: no copy lag.' : null,
        ...(plan.reseed ? { failed_over_at: null } : {})
      })
      return 'The standby is ready.'
    })
    return {
      result: {
        standby: plan.standby,
        replica: art.replica ?? art.replica_row ?? null
      }
    }
  }
}

// ─── Removal ────────────────────────────────────────────────────────────────

export async function startRemove(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {}
): Promise<number> {
  const plan = await planRemove(envId, deps)
  planFresh(plan, body)
  confirmOf(plan, body)
  await patchStandby(envId, { status: 'removing' })
  return startDataRun({
    kind: 'standby_remove',
    environmentId: envId,
    envIds: [envId],
    steps: REMOVE_STEPS,
    plan: { ...plan } as unknown as Record<string, unknown>,
    planHash: plan.plan_hash,
    by,
    body: removeBody(envId, plan, by, deps),
    deps
  })
}

export async function resumeRemove(runId: number, deps: FailoverDeps = {}): Promise<void> {
  const run = await readRun(runId)
  if (!run || run.kind !== 'standby_remove') throw new DataError('NOT_FOUND', 'No such run.', 404)
  if ((run.plan as { kind?: unknown } | null)?.kind === 'old_db_remove')
    throw new DataError(
      'NOT_RESUMABLE',
      'Plan the deletion of the old database again and start it (it picks up what is left).'
    )
  await resumeDataRun(runId, {
    envIds: [run.environment_id],
    body: removeBody(run.environment_id, run.plan as unknown as RemovePlan, run.started_by, deps),
    deps,
    statuses: ['interrupted', 'waiting', 'failed']
  })
}

function removeBody(envId: number, _plan: RemovePlan, by: string | null, deps: FailoverDeps) {
  return async (ctx: RunCtx) => {
    const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    const sb = await readStandby(envId)
    if (!sb) throw new DataError('NO_STANDBY', 'The standby is gone.')
    const d = await envData(envId)
    await ctx.step('stack', async () => {
      const side = await sideOf(sb.placement_id)
      if (!side.driver || !side.stack) return { note: 'No standby stack to remove.', skipped: true }
      if (side.placement?.id === d.env.placement_id)
        throw new DataError(
          'CHANGE_FAILED',
          'The environment runs on this placement: nothing removed.'
        )
      const agent = await agentOps(deps)
      try {
        await agent.agentRemove(side.driver, side.stack, {
          removeVolumes: false,
          owner: { app: d.app.key, environment: d.env.key }
        })
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'STACK_NOT_FOUND')
          throw new DataError(
            'CHANGE_FAILED',
            `${side.stack} could not be removed from ${side.driver.name}: ${(err as Error).message.slice(0, 200)}`
          )
      }
      return `${side.stack} removed from ${side.driver.name} (volumes kept).`
    })
    await ctx.step('replica', async () => {
      if (!sb.db_resource_id) return { note: 'No standby database.', skipped: true }
      const actor = await runActor(by, deps)
      await save(listed(art, 'retire', 'resources', [sb.db_resource_id]))
      const read = deps.readResource ?? (await import('../providers/store.js')).readResource
      const row = await read(sb.db_resource_id)
      if (!row || row.deleted_at) return { note: 'Already gone.', skipped: true }
      if (row.type === 'aws.rds_instance')
        return deleteListed(ctx, art, save, 'remove', [row.id], actor, deps)
      // A Neon read-only compute hangs off the live branch: deleteListed spares those, so it is
      // deleted by its own carried change (the run listed it in retire).
      await runChange(
        ctx,
        art,
        save,
        'remove',
        {
          connectionId: row.connection_id,
          scope: 'app',
          appId: row.app_id ?? d.app.id,
          environmentId: envId,
          ops: [{ action: 'delete', resourceId: row.id }]
        },
        actor,
        deps
      )
      return 'The read-only Neon compute is deleted.'
    })
    await ctx.step('placement', async () => {
      if (!sb.placement_id) return { note: 'No placement.', skipped: true }
      const used = await db('nivaro_hub_environments')
        .where({ placement_id: sb.placement_id })
        .first('id')
      if (used) return { note: 'The placement is in use: kept.', warn: true }
      await db('nivaro_hub_placements').where({ id: sb.placement_id }).del()
      return `Placement ${sb.placement_id} forgotten.`
    })
    await ctx.step('done', async () => {
      await patchStandby(envId, {
        status: 'removed',
        placement_id: null,
        db_resource_id: null,
        switch_back_at: null,
        switch_back_by: null
      })
      return 'The standby is removed.'
    })
    return {}
  }
}

// ─── The database a failover left behind ────────────────────────────────────

export interface OldDbPlan {
  kind: 'old_db_remove'
  environment: { id: number; key: string }
  database: { row_id: number | null; name: string | null }
  cost: { monthly_cents: number | null; currency: string | null } | null
  changes: string[]
  checks: Array<{ id: string; state: 'ok' | 'warn' | 'fail'; text: string }>
  blocked: boolean
  confirm: string
  plan_hash: string
}

/**
 * Plan of deleting the database a failover left on the old side (the old primary RDS instance):
 * never one any environment's current database lives on, never the replica's source.
 */
export async function planOldDbRemove(envId: number, deps: FailoverDeps = {}): Promise<OldDbPlan> {
  const d = await envData(envId)
  const sb = await readStandby(envId)
  const read = deps.readResource ?? (await import('../providers/store.js')).readResource
  const row = sb?.old_db_resource_id ? await read(sb.old_db_resource_id) : null
  const checks: OldDbPlan['checks'] = []
  if (!row || row.deleted_at)
    checks.push({ id: 'none', state: 'fail', text: 'No database left behind by a failover.' })
  else {
    const { liveResources } = await import('../data/copy-switch.js')
    if ((await liveResources()).has(row.id))
      checks.push({
        id: 'live',
        state: 'fail',
        text: 'An environment’s database lives on it now: it is not deleted.'
      })
    if (sb?.db_source_resource_id === row.id && ['ready', 'degraded'].includes(sb.status))
      checks.push({ id: 'source', state: 'fail', text: 'The standby replica copies it.' })
    if (sb?.status === 'failing_over')
      checks.push({
        id: 'busy',
        state: 'fail',
        text: 'A failover is open: resume or abandon it first.'
      })
  }
  const estimate = deps.estimate ?? (await import('./facts.js')).estimateOf
  const est = row && !row.deleted_at ? await estimate(row) : null
  const name = row?.external_id ?? null
  const base = {
    kind: 'old_db_remove' as const,
    environment: { id: d.env.id, key: d.env.key },
    database: { row_id: row?.id ?? null, name },
    cost: est ? { monthly_cents: est.monthlyCents, currency: est.currency } : null,
    changes: name
      ? [
          `${name} is deleted (its deletion protection is turned off first; RDS keeps a final snapshot).`
        ]
      : [],
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    confirm: d.env.key
  }
  const { createHash } = await import('node:crypto')
  return {
    ...base,
    plan_hash: createHash('sha256')
      .update(
        JSON.stringify({
          k: base.kind,
          e: d.env.id,
          r: base.database.row_id,
          f: checks.map((c) => c.id)
        })
      )
      .digest('hex')
  }
}

/** Deletes the database a failover left behind (a `standby_remove` run of one step). */
export async function startOldDbRemove(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: FailoverDeps = {}
): Promise<number> {
  const plan = await planOldDbRemove(envId, deps)
  planFresh(plan, body)
  confirmOf(plan, body)
  const rowId = Number(plan.database.row_id)
  return startDataRun({
    kind: 'standby_remove',
    environmentId: envId,
    envIds: [envId],
    steps: [{ key: 'old_db', label: 'Delete the database left behind by the failover' }],
    plan: { ...plan } as unknown as Record<string, unknown>,
    planHash: plan.plan_hash,
    by,
    deps,
    body: async (ctx: RunCtx) => {
      const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
      const save: Save = async (extra) => {
        Object.assign(art, extra)
        await ctx.patch({ artifact: { ...art } })
      }
      await ctx.step('old_db', async () => {
        const actor = await runActor(by, deps)
        await save(listed(art, 'retire', 'resources', [rowId]))
        const note = await deleteListed(ctx, art, save, 'old_db', [rowId], actor, deps)
        await patchStandby(envId, { old_db_resource_id: null })
        return note
      })
      return {}
    }
  })
}
