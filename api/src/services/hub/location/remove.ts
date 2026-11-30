// Remove an AWS deploy location (spec 5.9). The plan lists every part the build made, with its
// monthly cost from the cost feed, and refuses while an environment or a shared deployment is
// placed on the location (LOCATION_IN_USE), a database lives on its shared database server
// (DATABASES_ON_LOCATION), or a change of the build is still in flight (LOCATION_BUSY).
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
// gone" and forgets it) counts as removed. A pending part (`made.pending`: a create whose row has
// no provider id) is a part too: AWS may have made it, so its delete first looks it up by the
// Hub's resource tag and deletes what it finds; only when AWS has nothing is the row forgotten.
//
// AWS answers a delete while it is still deleting (TerminateInstances, DeleteLoadBalancer,
// DeleteDBInstance), so after each delete the run reads the part at AWS until it is gone before
// the next one; a delete AWS refuses because something still depends on the part
// (DependencyViolation and the like) is tried again until the part's deadline. Done means every
// part's row has `deleted_at` set.
//
// While a step runs, a timer renews the build's lock and the heartbeat (removal row
// `heartbeat_at`, build row `updated_at`) every minute; a lost lock stops the run at the next
// safe point and writes nothing (the row stays `removing` with a stale heartbeat for the watcher
// to resume). A failed removal leaves the build `removing`; starting again resumes the same row.
//
// Azure locations (Hub program 2, idea #11): the same run, in the order VM → network interface →
// public IP → PostgreSQL server → network security group → subnet → virtual network → resource
// group (refused by the adapter while it still holds anything). The Azure DNS zone is never
// deleted. Azure's delete waits for its own long-running operation, so a part's row going is the
// answer; Azure's "still in use" refusals (`IN_USE`, `GROUP_NOT_EMPTY`) are tried again until the
// part's deadline, as AWS's DependencyViolation is.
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
import { type HubResourceRow, listResources, readChange, readResource } from '../providers/store.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  locationLockKey,
  locationMonthlyCents,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationStepState } from './types.js'

export type LocationRemovalCode =
  | 'NOT_FOUND'
  | 'ADMIN_ONLY'
  | 'CONFIRM_REQUIRED'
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
  | {
      code: 'LOCATION_IN_USE'
      environments: Array<{ app: string; env: string }>
      /** Shared deployments (not retired) on the location, with or without environments. */
      shared_deployments?: string[]
    }
  | { code: 'DATABASES_ON_LOCATION'; databases: string[] }
  /** The build is running, or one of its changes is still in flight (ids). */
  | { code: 'LOCATION_BUSY'; changes: number[] }

export interface LocationRemovalPlan {
  parts: LocationRemovalPart[]
  refusal?: LocationRemovalRefusal
  plan_hash: string
}

/** A part as AWS has it now (providers/aws/reads.ts partState). */
export interface RemovalPartState {
  gone: boolean
  status: string | null
}

export interface LocationRemovalDeps {
  /** The change engine for one part (default runCarriedChange). */
  runCarried?: (o: CarriedRun) => Promise<CarriedOutcome>
  lock?: KeyedLock
  /** How the run is started after the removal row exists (default: in the background). */
  schedule?: (run: () => Promise<void>) => void
  /** One part at AWS (default: partState over the connection's context). */
  partState?: (a: {
    connectionId: number
    region: string
    type: string
    externalId: string
  }) => Promise<RemovalPartState>
  /** The provider's own error code of a failed change (default: read from the change row). */
  failureCode?: (changeId: number) => Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** How often a wait reads AWS again (default 15 s). */
  pollMs?: number
  /** How long one wait on one part may take (default 20 minutes). */
  partDeadlineMs?: number
  /** How often the lock and heartbeat are renewed while a step runs (default 60 s). */
  heartbeatMs?: number
}

/** Delete order by role (made.resources keys): what points at something goes before it. */
const REMOVE_ORDER: readonly string[] = [
  // A Neon shared database stands alone (its database server record went in the driver step).
  'neon_project',
  'instance',
  // Azure: the VM's interface, then its address (the interface holds both).
  'nic',
  'public_ip',
  'postgres_server',
  'elastic_ip',
  // Full domains: another domain's certificate on the HTTPS listener (`listener_cert:<domain>`,
  // `domain_cert:<domain>`) goes before the listener; the certificate itself with the others.
  'listener_certs',
  'listener_https',
  'listener_http',
  'load_balancer',
  'target_group',
  'certificate',
  'rds_instance',
  // The instance uses the group until it is gone.
  'rds_params',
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
  'vpc',
  // Azure: the subnet, its network, and last the resource group they all sat in.
  'subnet',
  'vnet',
  'resource_group'
]

/** Where a part with no known role (made by a build change, not recorded by role) goes. */
const TYPE_SLOT: Record<string, string> = {
  'aws.ec2_instance': 'instance',
  'aws.elastic_ip': 'elastic_ip',
  'aws.listener': 'listener_http',
  'aws.listener_certificate': 'listener_certs',
  'aws.load_balancer': 'load_balancer',
  'aws.target_group': 'target_group',
  'aws.acm_certificate': 'certificate',
  'aws.rds_instance': 'rds_instance',
  'aws.rds_subnet_group': 'rds_subnet_group',
  'aws.rds_parameter_group': 'rds_params',
  'aws.security_group': 'agent_sg',
  'aws.route_table': 'route_table',
  'aws.internet_gateway': 'internet_gateway',
  'aws.subnet': 'subnet_a',
  'aws.vpc': 'vpc',
  'neon.project': 'neon_project',
  'azure.virtual_machine': 'instance',
  'azure.network_interface': 'nic',
  'azure.public_ip': 'public_ip',
  'azure.postgres_server': 'postgres_server',
  'azure.network_security_group': 'agent_sg',
  'azure.subnet': 'subnet',
  'azure.virtual_network': 'vnet',
  'azure.resource_group': 'resource_group'
}

/** Picked by the person, never made by a build: a removal never deletes one. */
const NEVER_DELETED_TYPES: ReadonlySet<string> = new Set(['aws.route53_zone', 'azure.dns_zone'])

/**
 * Refusals of a provider whose delete waits for itself (Azure) that mean "something still uses
 * this part" (azure/infra.ts IN_USE; a resource group that still holds a part going away): wait
 * and try again until the part's deadline.
 */
const WAIT_AGAIN_CODES: ReadonlySet<string> = new Set(['IN_USE', 'GROUP_NOT_EMPTY'])

const RDS_TYPE = 'aws.rds_instance'

/**
 * AWS refusals that mean "something still depends on this part" (an ENI the load balancer has not
 * let go yet, an instance still shutting down, a group a rule still names): wait and try again.
 */
const DEPENDENCY_CODES: ReadonlySet<string> = new Set([
  'DependencyViolation',
  'InvalidGroup.InUse',
  'ResourceInUse',
  'ResourceInUseException',
  'InvalidDBInstanceState',
  'InvalidDBInstanceStateFault',
  'InvalidDBSubnetGroupState',
  'InvalidDBSubnetGroupStateFault',
  'InvalidDBParameterGroupState',
  'InvalidDBParameterGroupStateFault',
  'InvalidSubnetID.InUse'
])

/** A change still doing something: the removal waits for it. */
const IN_FLIGHT: ReadonlySet<string> = new Set(['applying', 'pending_approval', 'interrupted'])

/** Prefix of a part found only through a build change (not under a role in `made.resources`). */
const EXTRA_ROLE = 'extra-'

/**
 * Prefix of a pending part (`made.pending`): a create whose row exists but whose provider id was
 * never recorded. AWS may have made it anyway (RunInstances answered, then the wait failed), so it
 * is removed like any part: its delete asks AWS by the Hub's tag first (engine/plan.ts
 * findOwnAtProvider) and deletes what it finds, or forgets the row when AWS has nothing.
 */
const PENDING_ROLE = 'pending-'

interface Part {
  role: string
  resourceId: number
  row: HubResourceRow
}

async function readBuild(buildId: number): Promise<LocationBuildRow> {
  const b = await readLocationBuild(Number(buildId))
  if (b?.kind !== 'build') throw new LocationRemovalError('NOT_FOUND', 'No such deploy location.')
  return b
}

const intIds = (xs: unknown[]) => xs.map(Number).filter((x) => Number.isInteger(x) && x > 0)

/** The build's changes (made.change_ids), read once. */
async function buildChanges(build: LocationBuildRow) {
  const ids = [...new Set(intIds(Object.values(build.made.change_ids)))]
  const rows = await Promise.all(ids.map((id) => readChange(id)))
  return rows.filter((r): r is NonNullable<typeof r> => !!r)
}

/** Changes of the build still in flight (a planned one counts once a run took it). */
async function inFlightChanges(build: LocationBuildRow): Promise<number[]> {
  return (await buildChanges(build))
    .filter((c) => IN_FLIGHT.has(c.status) || (c.status === 'planned' && !!c.run_key))
    .map((c) => c.id)
}

/**
 * Resources the build's changes made (a create or replace step that ran) but `made.resources`
 * does not name: a run that stopped between the change and recording it still made them.
 */
async function extraIds(build: LocationBuildRow): Promise<number[]> {
  const known = new Set(intIds([...Object.values(build.made.resources), ...build.made.adopted]))
  const out = new Set<number>()
  for (const c of await buildChanges(build))
    for (const s of c.steps) {
      const kind = c.plan?.ops?.[s.index]?.kind
      if (s.status !== 'done' || s.resourceId == null) continue
      if (kind !== 'create' && kind !== 'replace') continue
      if (!known.has(Number(s.resourceId))) out.add(Number(s.resourceId))
    }
  return [...out]
}

/**
 * The build's pending parts (`made.pending`) not made under their role since, as removal parts:
 * role `pending-<role>`, never an adopted id or one already listed.
 */
function pendingParts(
  build: LocationBuildRow,
  skip: Set<number>
): Array<{ role: string; resourceId: number }> {
  const pending = build.made.pending
  if (!pending || typeof pending !== 'object') return []
  const out: Array<{ role: string; resourceId: number }> = []
  for (const [role, raw] of Object.entries(pending)) {
    const id = Number(raw)
    if (!Number.isInteger(id) || id <= 0 || build.made.resources[role] != null || skip.has(id))
      continue
    skip.add(id)
    out.push({ role: `${PENDING_ROLE}${role}`, resourceId: id })
  }
  return out
}

/**
 * The parts this build made (never one it adopted), in delete order, with their rows. `extra`
 * adds parts found through the build's changes; the build's pending creates (`made.pending`) are
 * always in. Gone rows and the zone are left out unless `withGone`. A part of a type this file
 * does not know goes first, so nothing is left behind its network.
 */
async function collectParts(
  build: LocationBuildRow,
  o: { extra?: number[]; withGone?: boolean } = {}
): Promise<Part[]> {
  const adopted = new Set(intIds(build.made.adopted))
  const named = Object.entries(build.made.resources)
    .map(([role, id]) => ({ role, resourceId: Number(id) }))
    .filter((p) => Number.isInteger(p.resourceId) && !adopted.has(p.resourceId))
  const extra = (o.extra ?? []).map((id) => ({ role: `${EXTRA_ROLE}${id}`, resourceId: id }))
  const seen = new Set<number>([...adopted, ...[...named, ...extra].map((p) => p.resourceId)])
  const all = [...named, ...extra, ...pendingParts(build, seen)]
  if (!all.length) return []
  const rows = await listResources({ ids: all.map((p) => p.resourceId), includeDeleted: true })
  const byId = new Map(rows.map((r) => [r.id, r]))
  const rank = (p: Part) => {
    const at = REMOVE_ORDER.indexOf(p.role)
    return at >= 0 ? at : REMOVE_ORDER.indexOf(TYPE_SLOT[p.row.type] ?? '')
  }
  const out: Part[] = []
  for (const p of all) {
    const row = byId.get(p.resourceId)
    if (!row || NEVER_DELETED_TYPES.has(row.type)) continue
    if (row.deleted_at && !o.withGone) continue
    out.push({ ...p, row })
  }
  return out.sort((a, b) => rank(a) - rank(b) || a.role.localeCompare(b.role))
}

/**
 * The parts the build made that are still there (resource rows without `deleted_at`; the zone
 * and anything adopted are never counted): what a failed or stopped removal left behind.
 */
export async function locationPartsLeft(buildId: number): Promise<HubResourceRow[]> {
  return (await collectParts(await readBuild(buildId))).map((p) => p.row)
}

type EnvRef = { app: string; env: string }

/**
 * What still runs on the location's driver: environments placed on it (through a placement or a
 * component, as deleteDriver judges IN_USE), and shared deployments on it that are not retired
 * (their apps reach it through placements of kind `shared`, so they are listed too, and a shared
 * deployment with no app yet still holds the driver).
 */
async function onLocation(
  driverId: number | null
): Promise<{ environments: EnvRef[]; shared: string[] }> {
  if (driverId == null) return { environments: [], shared: [] }
  const envSelect = ['a.key as app', 'e.key as env']
  const rows: EnvRef[] = [
    ...((await db('nivaro_hub_placements as p')
      .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
      .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
      .where('p.driver_id', driverId)
      .select(envSelect)) as EnvRef[]),
    ...((await db('nivaro_hub_components as c')
      .join('nivaro_hub_environments as e', 'e.placement_id', 'c.placement_id')
      .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
      .where('c.driver_id', driverId)
      .select(envSelect)) as EnvRef[])
  ]
  let shared: Array<{ id: number; key: string }> = []
  if (await db.schema.hasTable('nivaro_hub_shared_deployments')) {
    shared = (await db('nivaro_hub_shared_deployments')
      .where({ driver_id: driverId })
      .whereNot({ status: 'retired' })
      .orderBy('key')
      .select('id', 'key')) as Array<{ id: number; key: string }>
    if (
      shared.length &&
      (await db.schema.hasColumn('nivaro_hub_placements', 'shared_deployment_id'))
    )
      rows.push(
        ...((await db('nivaro_hub_placements as p')
          .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
          .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
          .whereIn(
            'p.shared_deployment_id',
            shared.map((s) => s.id)
          )
          .select(envSelect)) as EnvRef[])
      )
  }
  const seen = new Map<string, EnvRef>()
  for (const r of rows) seen.set(`${r.app}\0${r.env}`, { app: String(r.app), env: String(r.env) })
  return {
    environments: [...seen.values()].sort(
      (a, b) => a.app.localeCompare(b.app) || a.env.localeCompare(b.env)
    ),
    shared: shared.map((s) => String(s.key))
  }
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

/** The plan and the parts behind it (start needs the parts; the route needs the plan). */
async function planWithParts(
  build: LocationBuildRow,
  now: number = Date.now()
): Promise<{ plan: LocationRemovalPlan; parts: Part[]; extra: number[] }> {
  const extra = await extraIds(build)
  const live = await collectParts(build, { extra })
  const cents = await locationMonthlyCents(live.map((p) => p.resourceId))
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
  const out = (refusal?: LocationRemovalRefusal) => ({
    plan: refusal ? { parts, plan_hash, refusal } : { parts, plan_hash },
    parts: live,
    extra
  })
  const busy = await inFlightChanges(build)
  if (build.status === 'running' || busy.length || (await openRemoval(build, now)).busy)
    return out({ code: 'LOCATION_BUSY', changes: busy })
  const { environments, shared } = await onLocation(build.driver_id)
  if (environments.length || shared.length)
    return out({
      code: 'LOCATION_IN_USE',
      environments,
      ...(shared.length ? { shared_deployments: shared } : {})
    })
  const { databases } = await locationServers(build.id)
  if (databases.length) return out({ code: 'DATABASES_ON_LOCATION', databases })
  return out()
}

/** What a removal of this build would delete. Reads only; the cost never enters the hash. */
export async function planLocationRemoval(buildId: number): Promise<LocationRemovalPlan> {
  return (await planWithParts(await readBuild(buildId))).plan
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

/** A plan's refusal as the error a start (or the plan route) answers. */
export function refusalError(r: LocationRemovalRefusal): LocationRemovalError {
  if (r.code === 'LOCATION_BUSY')
    return new LocationRemovalError(
      'LOCATION_BUSY',
      r.changes.length
        ? 'A change of this location is still running or was interrupted — resume or cancel it first.'
        : 'This location is still being built; stop the build first.',
      { changes: r.changes }
    )
  if (r.code === 'LOCATION_IN_USE') {
    const names = [
      ...r.environments.map((e) => `${e.app} ${e.env}`),
      ...(r.shared_deployments ?? []).map((k) => `shared deployment ${k}`)
    ]
    return new LocationRemovalError(
      'LOCATION_IN_USE',
      `Apps are still placed on this location (${names.join(', ')}): move or remove them first.`,
      { environments: r.environments, shared_deployments: r.shared_deployments ?? [] }
    )
  }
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
async function removalsOf(
  build: LocationBuildRow
): Promise<Array<{ id: number; status: string; beatAt: number | null }>> {
  const rows = (await db(LOCATION_BUILDS)
    .where({ kind: 'removal', connection_id: build.connection_id })
    .orderBy('id', 'desc')
    .select('id', 'status', 'plan', 'heartbeat_at', 'updated_at')) as Array<{
    id: number
    status: string
    plan: unknown
    heartbeat_at: unknown
    updated_at: unknown
  }>
  return rows
    .filter((r) => {
      try {
        const plan = typeof r.plan === 'string' ? JSON.parse(r.plan) : r.plan
        return Number((plan as RemovalPlanRecord | null)?.build_id) === build.id
      } catch {
        return false
      }
    })
    .map((r) => ({
      id: Number(r.id),
      status: String(r.status),
      beatAt: timeOf(r.heartbeat_at) ?? timeOf(r.updated_at)
    }))
}

/** A stored time as epoch ms (SQLite keeps a dateTime as epoch milliseconds), or null. */
function timeOf(v: unknown): number | null {
  if (v == null || v === '') return null
  const t =
    v instanceof Date
      ? v.getTime()
      : typeof v === 'number' || /^\d{12,}$/.test(String(v))
        ? Number(v)
        : Date.parse(String(v))
  return Number.isFinite(t) ? t : null
}

/**
 * A `removing` removal row whose heartbeat (or last write) is older than this stopped: its process
 * died or lost the lock (which then writes nothing). Well past the 60 s renew interval and the
 * 5-minute lock lifetime, so a live run is never taken for a stopped one.
 */
export const REMOVAL_STALE_MS = 10 * 60_000

/**
 * The build's newest removal when a start may resume it (failed, interrupted, or `removing` with a
 * stale heartbeat); `busy` when a live removal runs.
 */
async function openRemoval(
  build: LocationBuildRow,
  now: number
): Promise<{ resumable: { id: number } | null; busy: boolean }> {
  if (build.status !== 'removing') return { resumable: null, busy: false }
  const newest = (await removalsOf(build))[0]
  if (!newest) return { resumable: null, busy: true }
  const stale =
    newest.status === 'removing' &&
    (newest.beatAt == null || now - newest.beatAt > REMOVAL_STALE_MS)
  if (newest.status === 'failed' || newest.status === 'interrupted' || stale)
    return { resumable: newest, busy: false }
  return { resumable: null, busy: true }
}

/**
 * Starts the removal the person confirmed: `planHash` from planLocationRemoval and `confirm` the
 * location's key typed (it stands in for the typed confirmation each delete with data loss would
 * ask for). A new removal row, the build turned `removing`, the run scheduled; returns the removal
 * row's id. A build left `removing` by a failed or interrupted removal resumes THAT row.
 */
export async function startLocationRemoval(
  buildId: number,
  planHash: string,
  actor: HubActor,
  confirm: string,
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
    if (confirm !== build.key)
      throw new LocationRemovalError(
        'CONFIRM_REQUIRED',
        `Type the location key (${build.key}) to remove it and everything it made at ${(build.plan as { provider?: unknown } | null)?.provider === 'azure' ? 'Azure' : 'AWS'}. This cannot be undone.`
      )
    if (build.status === 'removed')
      throw new LocationRemovalError('ALREADY_REMOVED', 'This location is already removed.')
    const now = (deps.now ?? Date.now)()
    const { resumable, busy } = await openRemoval(build, now)
    if (busy)
      throw new LocationRemovalError('LOCATION_BUSY', 'This location is already being removed.')
    const { plan, parts, extra } = await planWithParts(build, now)
    if (plan.plan_hash !== planHash)
      throw new LocationRemovalError(
        'STALE_PLAN',
        'The location changed since this removal was planned; plan it again.'
      )
    if (plan.refusal) throw refusalError(plan.refusal)
    // Parts found through the build's changes join `made.resources`: the origin gate deletes only
    // what the build made, and what is left (locationPartsLeft) reads from there.
    if (extra.length)
      await patchLocationBuild(build.id, {
        made: {
          ...build.made,
          resources: {
            ...build.made.resources,
            ...Object.fromEntries(extra.map((id) => [`${EXTRA_ROLE}${id}`, id]))
          }
        }
      })
    if (resumable) {
      // Retry: the same removal row, its unfinished steps pending again, new parts added.
      const prior = await readLocationBuild(resumable.id)
      const steps = (prior?.steps ?? []).map((s) =>
        s.status === 'done' ? s : { ...s, status: 'pending' as const }
      )
      const record = (prior?.plan ?? { build_id: build.id, parts: [] }) as RemovalPlanRecord
      const have = new Set(record.parts.map((p) => p.resource_id))
      const added = parts.filter((p) => !have.has(p.resourceId))
      await patchLocationBuild(resumable.id, {
        status: 'removing',
        error_code: null,
        error_text: null,
        plan: { ...record, parts: [...record.parts, ...added.map(recordPart)] },
        steps: [...steps, ...added.map((p) => step(`part:${p.role}`))]
      })
      await patchLocationBuild(build.id, {})
      removalId = resumable.id
    } else {
      const record: RemovalPlanRecord = { build_id: build.id, parts: parts.map(recordPart) }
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
    }
  } finally {
    await lock.release(lockKey, token)
    if (removalId != null) {
      const id = removalId
      ;(deps.schedule ?? defaultSchedule)(() => runLocationRemoval(id, deps, actor))
    }
  }
  return removalId as number
}

const recordPart = (p: Part) => ({
  role: p.role,
  resource_id: p.resourceId,
  type: p.row.type,
  name: p.row.name ?? p.role
})

class StepFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** `interrupted` = the run stopped (lost lock); the removal resumes, nothing was refused. */
    readonly outcome: 'failed' | 'interrupted' = 'failed'
  ) {
    super(message)
  }
}

const clip = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })

/** The AWS answer to "is this part gone", over the connection's own context. */
function defaultPartState(): NonNullable<LocationRemovalDeps['partState']> {
  const ctxs = new Map<number, Promise<unknown>>()
  return async ({ connectionId, region, type, externalId }) => {
    const reads = await import('../providers/aws/reads.js')
    if (!ctxs.has(connectionId)) ctxs.set(connectionId, reads.awsCtxForConnection(connectionId))
    const { ctx } = (await ctxs.get(connectionId)) as Awaited<
      ReturnType<typeof reads.awsCtxForConnection>
    >
    return reads.partState(ctx, region, type, externalId)
  }
}

/** The provider's code on the failed step of a change (`providerCode`, engine/run.ts). */
async function defaultFailureCode(changeId: number): Promise<string | null> {
  const c = await readChange(changeId)
  const failed = c ? [...c.steps].reverse().find((s) => s.status === 'failed') : undefined
  return failed?.error?.providerCode ?? null
}

/** The part's region: as AWS reported it, as it was asked for, else the location's. */
function regionOf(row: HubResourceRow, build: LocationBuildRow): string {
  const r =
    row.observed?.fields?.region ??
    row.desired?.region ??
    (build.plan as { region?: unknown } | null)?.region
  return typeof r === 'string' ? r : ''
}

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
  // Only the build id is read before the lock (it never changes); everything else after.
  const first = await readLocationBuild(Number(removalId))
  if (first?.kind !== 'removal') return
  const buildId = Number((first.plan as RemovalPlanRecord | null)?.build_id)
  const lock = deps.lock ?? defaultKeyedLock()
  const lockKey = locationLockKey(buildId)
  const token = await lock.take(lockKey)
  if (!token) return
  const sleep = deps.sleep ?? defaultSleep
  const now = deps.now ?? Date.now
  const pollMs = deps.pollMs ?? 15_000
  const deadlineMs = deps.partDeadlineMs ?? 20 * 60_000
  const runCarried = deps.runCarried ?? runCarriedChange
  const partStateOf = deps.partState ?? defaultPartState()
  const failureCode = deps.failureCode ?? defaultFailureCode
  let lost = false
  let timer: ReturnType<typeof setInterval> | null = null
  try {
    const removal = await readLocationBuild(first.id)
    if (removal?.kind !== 'removal' || removal.status !== 'removing') return
    const record = removal.plan as RemovalPlanRecord
    const steps = removal.steps.map((s) => ({ ...s }))
    const changeIds: Record<string, number> = { ...removal.made.change_ids }
    const beat = async () => {
      await patchLocationBuild(removal.id, { heartbeat_at: new Date() })
      // The build row too: a removal whose process died shows as a build `removing` with a stale
      // updated_at, which the watcher looks for.
      await patchLocationBuild(buildId, {})
    }
    const save = async (extra: Parameters<typeof patchLocationBuild>[1] = {}) => {
      await patchLocationBuild(removal.id, {
        steps,
        made: { ...removal.made, change_ids: changeIds },
        heartbeat_at: new Date(),
        ...extra
      })
      await patchLocationBuild(buildId, {})
    }
    /** A safe point: stop here when the lock was lost. */
    const checkpoint = () => {
      if (lost)
        throw new StepFailure(
          'LOCK_LOST',
          'The removal lost its lock and stopped; start it again to resume.',
          'interrupted'
        )
    }
    timer = setInterval(() => {
      void (async () => {
        if (!(await lock.renew(lockKey, token).catch(() => false))) lost = true
        else await beat().catch(() => undefined)
      })()
    }, deps.heartbeatMs ?? 60_000)
    timer.unref?.()

    try {
      const build = await readBuild(buildId)
      const actor = actorIn ?? (await hubActorForUser(removal.created_by))
      if (!actor)
        throw new StepFailure('ADMIN_ONLY', 'The person who started this removal is gone.')

      /** One carried change on one part; its id is remembered under `key` for a resume. */
      const carry = (
        key: string,
        op: CarriedRun['req']['ops'][number],
        connectionId: number = build.connection_id
      ) =>
        runCarried({
          req: { connectionId, scope: 'shared', ops: [op] },
          actor,
          origin: { kind: 'location', buildId: build.id },
          changeId: changeIds[key] ?? null,
          onPlanned: async (id) => {
            changeIds[key] = id
            await save()
          },
          // The person typed the location key for this removal (startLocationRemoval).
          confirmed: true
        })

      /** Polls `ready` every pollMs until it answers true; PART_WAIT_TIMEOUT past the deadline. */
      const waitUntil = async (ready: () => Promise<boolean>, what: string) => {
        const until = now() + deadlineMs
        for (;;) {
          if (await ready()) return
          if (now() >= until)
            throw new StepFailure(
              'PART_WAIT_TIMEOUT',
              `${what} took longer than ${Math.round(deadlineMs / 60_000)} minutes; start the removal again to keep waiting.`
            )
          await sleep(pollMs)
          checkpoint()
        }
      }

      const rowGone = async (id: number) => {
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
        const region = regionOf(row, build)
        // A part made on another connection (a Neon project): deleted there; the engine's delete
        // waits for Neon's own operations, so its row going is the answer.
        if (row.provider !== 'aws') {
          // Azure answers a delete once its own operation ends (azure/infra.ts), so the row going
          // is the answer; a part something still uses is tried again until the deadline.
          const until = now() + deadlineMs
          for (;;) {
            checkpoint()
            const out = await carry(role, { action: 'delete', resourceId }, row.connection_id)
            if (await rowGone(resourceId)) return 'deleted'
            if (out.status === 'applied')
              throw new StepFailure(
                'PART_REMAINS',
                `${row.name ?? role} is still there after its delete.`
              )
            const code =
              out.status === 'failed' && out.changeId ? await failureCode(out.changeId) : null
            if (!code || !WAIT_AGAIN_CODES.has(code) || now() >= until) throw failureOf(out)
            await sleep(pollMs)
          }
        }
        // The id is read again each time: a pending part (no id yet) gets one when its delete
        // finds it at AWS by the Hub's tag, and the wait below must then wait for THAT.
        const atAws = async (): Promise<RemovalPartState> => {
          const ext = (await readResource(resourceId))?.external_id ?? row.external_id
          return ext
            ? partStateOf({
                connectionId: build.connection_id,
                region,
                type: row.type,
                externalId: ext
              })
            : { gone: true, status: null }
        }
        const label = row.name ?? role

        if (row.type === RDS_TYPE && row.observed?.fields?.deletion_protection !== false) {
          const off = await carry(`${role}:protection`, {
            action: 'update',
            resourceId,
            fields: { deletion_protection: false }
          })
          if (off.status !== 'applied') {
            if (await rowGone(resourceId)) return 'already gone'
            throw failureOf(off)
          }
          // RDS refuses a delete while it is still modifying (a part gone meanwhile is deleted
          // below as "already gone").
          await waitUntil(async () => {
            const s = await atAws()
            return s.gone || s.status === 'available'
          }, `${label} turning off deletion protection`)
        }

        // The delete, tried again while AWS says something still depends on the part.
        const until = now() + deadlineMs
        for (;;) {
          checkpoint()
          const out = await carry(role, { action: 'delete', resourceId })
          if (await rowGone(resourceId)) break
          if (out.status === 'applied')
            throw new StepFailure('PART_REMAINS', `${label} is still there after its delete.`)
          const provider =
            out.status === 'failed' && out.changeId ? await failureCode(out.changeId) : null
          if (!provider || !DEPENDENCY_CODES.has(provider) || now() >= until) throw failureOf(out)
          await sleep(pollMs)
        }
        // AWS answered while still deleting: the next part may depend on this one being gone.
        await waitUntil(async () => (await atAws()).gone, `${label} being deleted at AWS`)
        return 'deleted'
      }

      for (const s of steps) {
        if (s.status === 'done') continue
        checkpoint()
        s.status = 'running'
        s.at = new Date(now()).toISOString()
        await save()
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
            const part = record.parts.find((p) => p.role === role)
            const id = Number(part?.resource_id ?? build.made.resources[role])
            s.note = Number.isInteger(id) ? await removePart(role, id) : 'already gone'
          }
          s.status = 'done'
          await save()
        } catch (e) {
          s.status = e instanceof StepFailure && e.outcome === 'interrupted' ? 'pending' : 'failed'
          s.note = clip(e instanceof Error ? e.message : String(e))
          throw e
        }
      }

      // Done = nothing the build made is left (each delete re-read its row and AWS above).
      const left = await locationPartsLeft(build.id)
      if (left.length)
        throw new StepFailure(
          'PARTS_REMAIN',
          `Parts are still there: ${left.map((r) => r.name ?? r.id).join(', ')}.`
        )
      // The build first: once it is `removed`, no carried change of it is accepted any more.
      await patchLocationBuild(build.id, { status: 'removed' })
      await save({ status: 'removed', error_code: null, error_text: null })
    } catch (e) {
      const stop = e instanceof StepFailure ? e : null
      // A lost lock may mean another process runs this removal now: write nothing. The row
      // stays `removing` with a stale heartbeat, which the watcher picks up.
      if (stop?.outcome === 'interrupted') return
      const text = clip(e instanceof Error ? e.message : String(e))
      // The build stays `removing` (what is left: locationPartsLeft); starting again resumes.
      await save({
        status: 'failed',
        error_code: stop?.code ?? 'REMOVAL_FAILED',
        error_text: text
      })
    }
  } finally {
    if (timer) clearInterval(timer)
    await lock.release(lockKey, token)
  }
}
