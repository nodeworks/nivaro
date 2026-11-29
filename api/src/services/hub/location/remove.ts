// Remove an AWS deploy location (spec 5.9). The plan lists every part the build made, with its
// monthly cost from the cost feed, and refuses while an environment is placed on the location
// (LOCATION_IN_USE) or a database lives on its shared database server (DATABASES_ON_LOCATION).
//
// The run is a removal row (kind `removal`, key `<build key>-removal-<n>`) that carries the steps;
// the BUILD row turns `removing` for the run, because the change engine's origin gate reads the
// build's status: while it is `removing`, a change carried with `{kind: 'location', buildId}` may
// only delete what the build made (never what it adopted), plus turn off deletion protection on
// its own RDS instance (engine/gates.ts). Order: the Hub records first (driver row, empty database
// servers the build linked), then the parts in reverse of how they were made — instance, elastic
// IP, listeners, load balancer, target group, certificate, RDS instance, RDS subnet group,
// security groups, then the network the build made. A Route 53 zone is never deleted (picked, not
// made). A part that is already gone (row deleted, or gone at AWS: the engine plans "already
// gone" and forgets it) counts as removed. Done means every part's row has `deleted_at` set.
import { createHash } from 'node:crypto'
import { db } from '../../../db/index.js'
import { defaultKeyedLock, type KeyedLock } from '../create/store.js'
import { deleteServer } from '../db/servers.js'
import { deleteDriver } from '../drivers.js'
import type { HubActor } from '../providers/engine/contract.js'
import {
  type CarriedOutcome,
  type CarriedRun,
  hubActorForUser,
  runCarriedChange
} from '../providers/hooks/carried.js'
import { type HubResourceRow, listResources, readResource } from '../providers/store.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  locationLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationMade, LocationStepState } from './types.js'

export type LocationRemovalCode =
  | 'NOT_FOUND'
  | 'ADMIN_ONLY'
  | 'LOCATION_BUSY'
  | 'ALREADY_REMOVED'
  | 'STALE_PLAN'
  | 'LOCATION_IN_USE'
  | 'DATABASES_ON_LOCATION'

export class LocationRemovalError extends Error {
  constructor(
    readonly code: LocationRemovalCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'LocationRemovalError'
  }
}

export interface LocationRemovalPart {
  resource_id: number
  type: string
  name: string
  monthly_cents: number | null
}

export type LocationRemovalRefusal =
  | { code: 'LOCATION_IN_USE'; environments: Array<{ app: string; env: string }> }
  | { code: 'DATABASES_ON_LOCATION'; databases: string[] }

export interface LocationRemovalPlan {
  parts: LocationRemovalPart[]
  refusal?: LocationRemovalRefusal
  plan_hash: string
}

export interface LocationRemovalDeps {
  /** The change engine for one part (default runCarriedChange). */
  runCarried?: (o: CarriedRun) => Promise<CarriedOutcome>
  lock?: KeyedLock
  /** How the run is started after the removal row exists (default: in the background). */
  schedule?: (run: () => Promise<void>) => void
}

/** Delete order by role (made.resources keys): what points at something goes before it. */
const REMOVE_ORDER: readonly string[] = [
  'instance',
  'elastic_ip',
  'listener_https',
  'listener_http',
  'load_balancer',
  'target_group',
  'certificate',
  'rds_instance',
  'rds_subnet_group',
  // A group whose rule names another group (db → agent, edge → load balancer) goes first.
  'db_sg',
  'edge_sg',
  'lb_sg',
  'agent_sg',
  'route_table',
  'internet_gateway',
  'subnet_b',
  'subnet_a',
  'vpc'
]

/** Picked by the person, never made by a build: a removal never deletes one. */
const NEVER_DELETED_TYPES: ReadonlySet<string> = new Set(['aws.route53_zone'])

const RDS_TYPE = 'aws.rds_instance'

interface OwnPart {
  role: string
  resourceId: number
}

/**
 * The parts this build made (never one it adopted), in delete order. A role this file does not
 * know goes first, so a part a later build step adds is never left behind its network.
 */
function ownParts(made: LocationMade): OwnPart[] {
  const adopted = new Set(made.adopted.map(Number))
  const rank = (role: string) => REMOVE_ORDER.indexOf(role)
  return Object.entries(made.resources)
    .map(([role, id]) => ({ role, resourceId: Number(id) }))
    .filter((p) => Number.isInteger(p.resourceId) && !adopted.has(p.resourceId))
    .sort((a, b) => rank(a.role) - rank(b.role) || a.role.localeCompare(b.role))
}

async function readBuild(buildId: number): Promise<LocationBuildRow> {
  const b = await readLocationBuild(Number(buildId))
  if (b?.kind !== 'build') throw new LocationRemovalError('NOT_FOUND', 'No such deploy location.')
  return b
}

/** The live parts to delete, with their rows (gone rows and the zone left out). */
async function liveParts(
  build: LocationBuildRow
): Promise<Array<OwnPart & { row: HubResourceRow }>> {
  const own = ownParts(build.made)
  if (!own.length) return []
  const rows = await listResources({ ids: own.map((p) => p.resourceId), includeDeleted: true })
  const byId = new Map(rows.map((r) => [r.id, r]))
  const out: Array<OwnPart & { row: HubResourceRow }> = []
  for (const p of own) {
    const row = byId.get(p.resourceId)
    if (!row || row.deleted_at || NEVER_DELETED_TYPES.has(row.type)) continue
    out.push({ ...p, row })
  }
  return out
}

/** The newest run-rate sample per resource, or null (no feed yet, or an unreadable table). */
async function monthlyCents(ids: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  if (!ids.length) return out
  try {
    if (!(await db.schema.hasTable('nivaro_hub_cost_runrate'))) return out
    const rows = (await db('nivaro_hub_cost_runrate')
      .whereIn('resource_id', ids)
      .orderBy('sampled_at', 'desc')
      .select('resource_id', 'monthly_cents')) as Array<{
      resource_id: number
      monthly_cents: number | string
    }>
    for (const r of rows) {
      const id = Number(r.resource_id)
      if (!out.has(id)) out.set(id, Number(r.monthly_cents))
    }
  } catch {
    // The cost is shown, never judged: an unreadable feed shows no figure.
  }
  return out
}

/** Environments placed on the location's driver (as deleteDriver judges IN_USE). */
async function placedEnvironments(
  driverId: number | null
): Promise<Array<{ app: string; env: string }>> {
  if (driverId == null) return []
  const viaPlacement = (await db('nivaro_hub_placements as p')
    .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
    .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
    .where('p.driver_id', driverId)
    .select('a.key as app', 'e.key as env')) as Array<{ app: string; env: string }>
  const viaComponent = (await db('nivaro_hub_components as c')
    .join('nivaro_hub_environments as e', 'e.placement_id', 'c.placement_id')
    .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
    .where('c.driver_id', driverId)
    .select('a.key as app', 'e.key as env')) as Array<{ app: string; env: string }>
  const seen = new Map<string, { app: string; env: string }>()
  for (const r of [...viaPlacement, ...viaComponent])
    seen.set(`${r.app}\0${r.env}`, { app: String(r.app), env: String(r.env) })
  return [...seen.values()].sort((a, b) => a.app.localeCompare(b.app) || a.env.localeCompare(b.env))
}

/** Database servers the build linked (its shared RDS), and the databases still on them. */
async function locationServers(buildId: number): Promise<{ ids: number[]; databases: string[] }> {
  if (!(await db.schema.hasColumn('nivaro_hub_db_servers', 'location_build_id')))
    return { ids: [], databases: [] }
  const ids = (
    (await db('nivaro_hub_db_servers')
      .where({ location_build_id: buildId })
      .select('id')) as Array<{
      id: number
    }>
  ).map((r) => Number(r.id))
  if (!ids.length) return { ids, databases: [] }
  const dbs = (await db('nivaro_hub_databases')
    .whereIn('server_id', ids)
    .select('database_name')) as Array<{ database_name: string }>
  return { ids, databases: dbs.map((d) => String(d.database_name)).sort() }
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`)
      .join(',')}}`
  return JSON.stringify(v ?? null)
}

/** What a removal of this build would delete. Reads only; the cost never enters the hash. */
export async function planLocationRemoval(buildId: number): Promise<LocationRemovalPlan> {
  const build = await readBuild(buildId)
  const live = await liveParts(build)
  const cents = await monthlyCents(live.map((p) => p.resourceId))
  const parts: LocationRemovalPart[] = live.map((p) => ({
    resource_id: p.resourceId,
    type: p.row.type,
    name: p.row.name ?? p.role,
    monthly_cents: cents.get(p.resourceId) ?? null
  }))
  const plan_hash = createHash('sha256')
    .update(
      stable({
        build_id: build.id,
        driver_id: build.driver_id,
        parts: live.map((p) => [p.role, p.resourceId, p.row.type])
      })
    )
    .digest('hex')
  const environments = await placedEnvironments(build.driver_id)
  if (environments.length)
    return { parts, plan_hash, refusal: { code: 'LOCATION_IN_USE', environments } }
  const { databases } = await locationServers(build.id)
  if (databases.length)
    return { parts, plan_hash, refusal: { code: 'DATABASES_ON_LOCATION', databases } }
  return { parts, plan_hash }
}

/** The removal row's plan: which build, and the parts by role in delete order. */
interface RemovalPlanRecord {
  build_id: number
  parts: Array<{ role: string; resource_id: number; type: string; name: string }>
}

const step = (key: LocationStepState['key']): LocationStepState => ({
  key,
  status: 'pending',
  at: null,
  note: null
})

function refusalError(r: LocationRemovalRefusal): LocationRemovalError {
  if (r.code === 'LOCATION_IN_USE')
    return new LocationRemovalError(
      'LOCATION_IN_USE',
      `Apps are still placed on this location (${r.environments.map((e) => `${e.app} ${e.env}`).join(', ')}): move or remove them first.`,
      { environments: r.environments }
    )
  return new LocationRemovalError(
    'DATABASES_ON_LOCATION',
    `Databases still live on this location's database server (${r.databases.join(', ')}): move or drop them first.`,
    { databases: r.databases }
  )
}

const defaultSchedule = (run: () => Promise<void>) => {
  void run().catch(() => undefined)
}

/** This build's removal rows, newest first (the build id lives in the removal's plan). */
async function removalsOf(build: LocationBuildRow): Promise<Array<{ id: number; status: string }>> {
  const rows = (await db(LOCATION_BUILDS)
    .where({ kind: 'removal', connection_id: build.connection_id })
    .orderBy('id', 'desc')
    .select('id', 'status', 'plan')) as Array<{ id: number; status: string; plan: unknown }>
  return rows
    .filter((r) => {
      try {
        const plan = typeof r.plan === 'string' ? JSON.parse(r.plan) : r.plan
        return Number((plan as RemovalPlanRecord | null)?.build_id) === build.id
      } catch {
        return false
      }
    })
    .map((r) => ({ id: Number(r.id), status: String(r.status) }))
}

/**
 * The parts the build made that are still there (resource rows without `deleted_at`; the zone
 * and anything adopted are never counted): what a failed or stopped removal left behind.
 */
export async function locationPartsLeft(buildId: number): Promise<HubResourceRow[]> {
  const build = await readBuild(buildId)
  const own = ownParts(build.made).map((p) => p.resourceId)
  return (own.length ? await listResources({ ids: own }) : []).filter(
    (r) => !NEVER_DELETED_TYPES.has(r.type)
  )
}

/**
 * Starts the removal the person confirmed (`planHash` from planLocationRemoval): a new removal
 * row, the build turned `removing`, the run scheduled. Returns the removal row's id. A build left
 * `removing` by a failed removal retries THAT removal row (its done steps stay done).
 */
export async function startLocationRemoval(
  buildId: number,
  planHash: string,
  actor: HubActor,
  deps: LocationRemovalDeps = {}
): Promise<number> {
  if (actor.via === 'mcp' || actor.via === 'view_as' || !actor.isAdmin)
    throw new LocationRemovalError('ADMIN_ONLY', 'Only a Hub administrator removes a location.')
  const lock = deps.lock ?? defaultKeyedLock()
  const lockKey = locationLockKey(Number(buildId))
  const token = await lock.take(lockKey)
  if (!token)
    throw new LocationRemovalError('LOCATION_BUSY', 'This location is busy; try again shortly.')
  let removalId: number | null = null
  try {
    const build = await readBuild(buildId)
    if (build.status === 'removed')
      throw new LocationRemovalError('ALREADY_REMOVED', 'This location is already removed.')
    const failed =
      build.status === 'removing'
        ? (await removalsOf(build)).find((r, i) => i === 0 && r.status === 'failed')
        : undefined
    if (build.status === 'running' || (build.status === 'removing' && !failed))
      throw new LocationRemovalError(
        'LOCATION_BUSY',
        build.status === 'running'
          ? 'This location is still being built; stop the build first.'
          : 'This location is already being removed.'
      )
    const plan = await planLocationRemoval(build.id)
    if (plan.plan_hash !== planHash)
      throw new LocationRemovalError(
        'STALE_PLAN',
        'The location changed since this removal was planned; plan it again.'
      )
    if (plan.refusal) throw refusalError(plan.refusal)
    if (failed) {
      // Retry: the same removal row, its failed step pending again.
      const prior = await readLocationBuild(failed.id)
      await patchLocationBuild(failed.id, {
        status: 'removing',
        error_code: null,
        error_text: null,
        steps: (prior?.steps ?? []).map((s) =>
          s.status === 'done' ? s : { ...s, status: 'pending' as const }
        )
      })
      await patchLocationBuild(build.id, {})
      removalId = failed.id
      return removalId
    }
    const live = await liveParts(build)
    const record: RemovalPlanRecord = {
      build_id: build.id,
      parts: live.map((p) => ({
        role: p.role,
        resource_id: p.resourceId,
        type: p.row.type,
        name: p.row.name ?? p.role
      }))
    }
    const suffix = `-removal-${(await removalsOf(build)).length + 1}`
    removalId = await insertLocationBuild({
      key: `${build.key.slice(0, 64 - suffix.length)}${suffix}`,
      connection_id: build.connection_id,
      kind: 'removal',
      driver_id: build.driver_id,
      status: 'removing',
      plan: record,
      plan_hash: plan.plan_hash,
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: [step('driver'), ...record.parts.map((p) => step(`part:${p.role}`))],
      created_by: actor.id
    })
    await patchLocationBuild(build.id, { status: 'removing', error_code: null, error_text: null })
  } finally {
    await lock.release(lockKey, token)
    if (removalId != null) {
      const id = removalId
      ;(deps.schedule ?? defaultSchedule)(() => runLocationRemoval(id, deps, actor))
    }
  }
  return removalId as number
}

class StepFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

const clip = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/**
 * Runs (or picks up) a removal: each step in order, skipping the ones already done, under the
 * build's lock. A step's change ids are kept on the removal row, so a second run resumes the same
 * change rather than planning a second one. Returns quietly when another process holds the lock.
 */
export async function runLocationRemoval(
  removalId: number,
  deps: LocationRemovalDeps = {},
  actorIn?: HubActor
): Promise<void> {
  const removal = await readLocationBuild(Number(removalId))
  if (removal?.kind !== 'removal' || removal.status !== 'removing') return
  const record = removal.plan as RemovalPlanRecord
  const buildId = Number(record?.build_id)
  const lock = deps.lock ?? defaultKeyedLock()
  const lockKey = locationLockKey(buildId)
  const token = await lock.take(lockKey)
  if (!token) return
  const runCarried = deps.runCarried ?? runCarriedChange
  const steps = removal.steps.map((s) => ({ ...s }))
  const changeIds: Record<string, number> = { ...removal.made.change_ids }
  // Every save also touches the BUILD row (updated_at): a removal whose process died shows as a
  // build `removing` with a stale updated_at, which the watcher looks for.
  const save = async (extra: Parameters<typeof patchLocationBuild>[1] = {}) => {
    await patchLocationBuild(removal.id, {
      steps,
      made: { ...removal.made, change_ids: changeIds },
      heartbeat_at: new Date(),
      ...extra
    })
    await patchLocationBuild(buildId, {})
  }
  try {
    const build = await readBuild(buildId)
    const actor = actorIn ?? (await hubActorForUser(removal.created_by))
    if (!actor) throw new StepFailure('ADMIN_ONLY', 'The person who started this removal is gone.')

    /** One carried change on one part; its id is remembered under `key` for a resume. */
    const carry = (key: string, op: CarriedRun['req']['ops'][number]) =>
      runCarried({
        req: { connectionId: build.connection_id, scope: 'shared', ops: [op] },
        actor,
        origin: { kind: 'location', buildId: build.id },
        changeId: changeIds[key] ?? null,
        onPlanned: async (id) => {
          changeIds[key] = id
          await save()
        },
        // The person confirmed this removal's plan, which lists every part (the typed
        // confirmation of a delete with data loss is that one).
        confirmed: true
      })

    const gone = async (id: number) => {
      const row = await readResource(id)
      return !row || !!row.deleted_at
    }

    /** A change that did not apply, as the step's failure. */
    const failureOf = (out: Exclude<CarriedOutcome, { status: 'applied' }>) =>
      out.status === 'pending_approval'
        ? new StepFailure('PENDING_APPROVAL', 'The change waits for a Hub administrator.')
        : new StepFailure(out.code, out.message)

    const removePart = async (role: string, resourceId: number) => {
      const row = await readResource(resourceId)
      if (!row || row.deleted_at) return 'already gone'
      if (NEVER_DELETED_TYPES.has(row.type)) return 'kept (picked, not made)'
      if (row.type === RDS_TYPE && row.observed?.fields?.deletion_protection !== false) {
        const off = await carry(`${role}:protection`, {
          action: 'update',
          resourceId,
          fields: { deletion_protection: false }
        })
        if (off.status !== 'applied') {
          if (await gone(resourceId)) return 'already gone'
          throw failureOf(off)
        }
      }
      const out = await carry(role, { action: 'delete', resourceId })
      if (await gone(resourceId)) return out.status === 'applied' ? 'deleted' : 'already gone'
      if (out.status === 'applied')
        throw new StepFailure(
          'PART_REMAINS',
          `${row.name ?? role} is still there after its delete.`
        )
      throw failureOf(out)
    }

    for (const s of steps) {
      if (s.status === 'done') continue
      s.status = 'running'
      s.at = new Date().toISOString()
      await save()
      await lock.renew(lockKey, token)
      try {
        if (s.key === 'driver') {
          if (build.driver_id != null) {
            const r = await deleteDriver(build.driver_id)
            if (!r.ok && r.code !== 'NOT_FOUND')
              throw new StepFailure(
                'LOCATION_IN_USE',
                'Something still uses this location: move it before removing.'
              )
          }
          for (const id of (await locationServers(build.id)).ids) {
            const r = await deleteServer(id)
            if (!r.ok && r.code !== 'NOT_FOUND')
              throw new StepFailure(
                'DATABASES_ON_LOCATION',
                "Databases still live on this location's database server."
              )
          }
          s.note = 'Hub records removed'
        } else {
          const role = String(s.key).slice('part:'.length)
          const id = Number(build.made.resources[role])
          s.note = Number.isInteger(id) ? await removePart(role, id) : 'already gone'
        }
        s.status = 'done'
        await save()
      } catch (e) {
        s.status = 'failed'
        s.note = clip(e instanceof Error ? e.message : String(e))
        throw e
      }
    }

    // Done = nothing the build made is left at AWS (each delete re-read its row above).
    const left = await locationPartsLeft(build.id)
    if (left.length)
      throw new StepFailure(
        'PARTS_REMAIN',
        `Parts are still there: ${left.map((r) => r.name ?? r.id).join(', ')}.`
      )
    await save({ status: 'removed', error_code: null, error_text: null })
    await patchLocationBuild(build.id, { status: 'removed' })
  } catch (e) {
    const code = e instanceof StepFailure ? e.code : 'REMOVAL_FAILED'
    const text = clip(e instanceof Error ? e.message : String(e))
    // The build stays `removing` (what is left: locationPartsLeft); a retry resumes this row.
    await save({ status: 'failed', error_code: code, error_text: text })
  } finally {
    await lock.release(lockKey, token)
  }
}
