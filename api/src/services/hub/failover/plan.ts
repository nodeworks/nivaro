import { createHash } from 'node:crypto'
import { type DbShape, readDbShape } from '../data/db-shape.js'
import { assertNotBundled, type EnvData, envData } from '../data/env-db.js'
import { type DataGate, readGate } from '../data/gate.js'
import { openRunFor } from '../data/runs.js'
import { STACK_NAME_RE } from '../drivers.js'
import { moveOpenMessage, openMoveFor } from '../move-open.js'
import type { HubResourceRow } from '../providers/store.js'
import {
  driverSide,
  estimateOf,
  type ManagedName,
  managedNames,
  type PlacementSide,
  recordTypeFor,
  sideOf
} from './facts.js'
import { readStandby, type StandbyDbKind, type StandbyRow } from './store.js'

/**
 * hubx failover: the plans. Every plan reads Hub rows (and, for a failover, asks the primary's
 * agent and hub link whether they answer), lists what changes in plain sentences, the checks
 * (`fail` blocks), the cost, and a plan_hash over what the run will act on. The run plans again
 * at start and refuses PLAN_CHANGED when the hash moved.
 */

export interface FailoverCheck {
  id: string
  state: 'ok' | 'warn' | 'fail'
  text: string
}

export const GONE_PHRASE = 'the primary is gone'
/** The TTL (seconds) a standby gives the environment's names unless told otherwise. */
export const DEFAULT_TTL = 60
export const DEFAULT_DRILL_DAYS = 90
/** A lag reading older than this is not trusted as the data-loss window. */
export const LAG_FRESH_MS = 15 * 60_000

export interface SideView {
  placement_id: number | null
  driver_id: number | null
  driver_name: string | null
  stack: string | null
  region: string | null
  location: string | null
  edge: string | null
}

export interface DbStandbyView {
  kind: StandbyDbKind | null
  source_row: number | null
  source: string | null
  /** The replica's row (a failover; a set up makes it). */
  replica_row: number | null
  replica_name: string | null
  cross_region: boolean
  encrypted: boolean
}

export interface StandbyPlan {
  kind: 'standby'
  reseed: boolean
  environment: { id: number; key: string; production: boolean }
  app: { id: number; key: string; name: string }
  provider: 'rds' | 'neon' | null
  primary: SideView
  standby: SideView
  database: DbStandbyView
  names: {
    managed: Array<{ name: string; ttl: number | null }>
    unmanaged: string[]
    lower_ttl_to: number | null
  }
  /** Old databases a failover left behind (kept: a person deletes them once sure, ruling F8). */
  kept: string[]
  changes: string[]
  cost: { monthly_cents: number | null; currency: string | null; text: string }
  checks: FailoverCheck[]
  blocked: boolean
  confirm: string
  drill_every_days: number | null
  plan_hash: string
}

export interface FailoverPlan {
  kind: 'failover' | 'failover_drill'
  environment: { id: number; key: string; production: boolean }
  app: { id: number; key: string; name: string }
  provider: 'rds' | 'neon' | null
  standby_id: number | null
  from: SideView & { reachable: boolean | null; why: string | null }
  to: SideView
  database: DbStandbyView
  primary_gone: boolean
  gone_phrase: string
  /** The “primary is gone” path needs a typed reason, kept with the run. */
  reason_required: boolean
  cost: { monthly_cents: number | null; currency: string | null; text: string } | null
  /** The newest lag reading (seconds) and its time: the data-loss window if the primary is lost. */
  lag: { seconds: number | null; at: string | null; fresh: boolean }
  data_loss: string
  downtime: string
  dns_ttl: number | null
  names: { managed: Array<{ name: string; ttl: number | null }>; unmanaged: string[] }
  steps: Array<{ key: string; label: string }>
  risks: string[]
  changes: string[]
  checks: FailoverCheck[]
  blocked: boolean
  confirm: string
  plan_hash: string
}

export interface PlanDeps {
  gate?: () => Promise<DataGate>
  shape?: (d: EnvData) => Promise<DbShape>
  estimate?: (row: HubResourceRow) => Promise<{ monthlyCents: number; currency: string } | null>
  /** Does the primary answer (its agent's health, its hub link)? Plans only; reads. */
  reachable?: (side: PlacementSide, envId: number) => Promise<{ ok: boolean; why: string | null }>
  readResource?: (id: number) => Promise<HubResourceRow | null>
  /** The live reboot / machine run on a driver (default location/reboot-live.ts rebootLiveOn). */
  rebootLive?: (driverId: number) => Promise<number | null>
  /** What the app last reported as NIVARO_ENVIRONMENT (default owner-access reportedEnvironment). */
  reportedEnv?: (envId: number) => Promise<string | null>
  /** THE production rule (default owner-access envPolicy). */
  productionOf?: (envId: number) => Promise<boolean>
}

async function defaultRebootLive(driverId: number): Promise<number | null> {
  return (await import('../location/reboot-live.js')).rebootLiveOn(driverId)
}
async function defaultReported(envId: number): Promise<string | null> {
  return (await import('../owner-access.js')).reportedEnvironment(envId)
}
async function defaultProductionOf(envId: number): Promise<boolean> {
  const p = await (await import('../owner-access.js')).envPolicy(envId)
  return p ? p.production : true
}

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')

function view(side: PlacementSide): SideView {
  return {
    placement_id: side.placement?.id ?? null,
    driver_id: side.driver?.id ?? null,
    driver_name: side.driver?.name ?? null,
    stack: side.stack,
    region: side.location?.region ?? null,
    location: side.location?.key ?? null,
    edge: side.edge
  }
}

async function readRes(deps: PlanDeps, id: number | null): Promise<HubResourceRow | null> {
  if (!id) return null
  const read = deps.readResource ?? (await import('../providers/store.js')).readResource
  return read(id)
}

/** A replica identifier from the source's (RDS rules: letter first, ≤ 63, no `--`, no trailing `-`). */
export function replicaIdentifier(source: string, runId: number): string {
  const tail = `-sb${runId}`
  const base = source
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/-$/, '')
    .replace(/-sb\d+$/, '')
  const cut = base.slice(0, 63 - tail.length).replace(/-$/, '')
  return `${/^[a-zA-Z]/.test(cut) ? '' : 'r'}${cut}${tail}`.slice(0, 63)
}

/** Pure: the shared checks every plan starts with. */
async function commonChecks(
  d: EnvData,
  gate: DataGate,
  resumingRun: number
): Promise<FailoverCheck[]> {
  const checks: FailoverCheck[] = []
  if (!gate.failover_enabled)
    checks.push({
      id: 'feature_off',
      state: 'fail',
      text: 'Standbys and failovers are switched off on this Hub (Backups & data → Switches).'
    })
  const move = await openMoveFor({ envIds: [d.env.id] })
  if (move) checks.push({ id: 'move_open', state: 'fail', text: moveOpenMessage(move) })
  const open = await openRunFor(d.env.id)
  if (open && open.id !== resumingRun)
    checks.push({
      id: 'data_busy',
      state: 'fail',
      text: `A ${open.kind.replace('_', ' ')} (run ${open.id}) is still open on this environment.`
    })
  return checks
}

/** The database standby a shape allows, or why not (ruling F2 / F4). */
function dbStandbyProblem(shape: DbShape, d: EnvData): string | null {
  if (shape.kind === 'none') return shape.why
  if (shape.kind === 'rds') {
    if (
      shape.instance.scope !== 'app' ||
      shape.instance.app_id !== d.app.id ||
      shape.instance.environment_id !== d.env.id ||
      shape.others > 0
    )
      return `${shape.instance.identifier} is not ${d.env.key}’s own instance (it is shared, app-wide or holds ${shape.others} other Hub database${shape.others === 1 ? '' : 's'}): a replica copies the whole instance. Give ${d.env.key} an instance of its own first.`
    if (shape.instance.fields.read_replica === true)
      return `${shape.instance.identifier} is itself a read replica: promote it first.`
    return null
  }
  if (!shape.branch.row_id)
    return 'The Neon branch this database is on is not linked in the Hub (adopt the branch first): the standby compute is made on it.'
  return null
}

function namesView(managed: ManagedName[]) {
  return managed.map((m) => ({ name: m.name, ttl: m.ttl }))
}

// ─── Standby (set up / re-seed) ─────────────────────────────────────────────

/**
 * The plan of a standby: set up (body.driver_id = the standby location's driver) or a re-seed
 * after a failover (body.reseed: the old side becomes the standby again; driver_id may name
 * another driver when the old location is gone for good).
 */
export async function planStandby(
  envId: number,
  body: Record<string, unknown>,
  deps: PlanDeps = {}
): Promise<StandbyPlan> {
  const d = await envData(envId)
  assertNotBundled(d)
  const gate = await (deps.gate ?? readGate)()
  const resuming = Number(body.resuming_run ?? 0)
  const checks = await commonChecks(d, gate, resuming)
  const have = await readStandby(envId)
  const reseed = body.reseed === true
  if (reseed && have?.status !== 'failed_over')
    checks.push({
      id: 'not_failed_over',
      state: 'fail',
      text: 'A re-seed follows a failover: this environment has not failed over.'
    })
  if (
    !reseed &&
    have &&
    have.status !== 'removed' &&
    !(resuming && have.last_setup_run_id === resuming)
  )
    checks.push({
      id: 'standby_exists',
      state: 'fail',
      text: `${d.env.key} already has a standby (${have.status.replace('_', ' ')}). Remove it first, or re-seed it after a failover.`
    })
  const primary = await sideOf(d.env.placement_id)
  if (!primary.placement || primary.placement.kind !== 'dedicated' || !primary.driver)
    checks.push({
      id: 'not_docker',
      state: 'fail',
      text: `${d.env.key} does not run as a Docker stack of its own (a shared deployment or a GitLab placement): a standby needs one.`
    })
  const driverId = Number(body.driver_id ?? (reseed ? have?.driver_id : NaN))
  const stackRaw =
    typeof body.stack === 'string' && body.stack.trim()
      ? body.stack.trim()
      : reseed && have?.stack
        ? have.stack
        : primary.stack
  const stack = stackRaw && STACK_NAME_RE.test(stackRaw) ? stackRaw : null
  if (!stack)
    checks.push({
      id: 'stack',
      state: 'fail',
      text: 'Give the standby stack a name: 2–41 lower-case letters, digits or dashes.'
    })
  const target = Number.isSafeInteger(driverId)
    ? await driverSide(driverId, stack)
    : await driverSide(-1, stack)
  if (!target.driver)
    checks.push({
      id: 'driver',
      state: 'fail',
      text: 'Pick the Docker deploy location the standby runs in.'
    })
  else {
    if (primary.driver && target.driver.id === primary.driver.id)
      checks.push({
        id: 'same_driver',
        state: 'fail',
        text: 'The standby must run on another deploy location than the primary (a lost location takes both).'
      })
    if (target.driver.config.suspended)
      checks.push({
        id: 'suspended',
        state: 'fail',
        text: `${target.driver.name} is suspended (its agent no longer matched its pin): a person checks the machine first.`
      })
    if (!target.edge)
      checks.push({
        id: 'no_edge',
        state: 'warn',
        text: `${target.driver.name} names no edge address: at a failover the names cannot be pointed there automatically.`
      })
  }
  const primaryRegion = primary.location?.region ?? null
  if (primaryRegion && target.location?.region && primaryRegion === target.location.region)
    checks.push({
      id: 'same_region',
      state: 'warn',
      text: `Both locations are in ${primaryRegion}: a standby there survives a lost machine, not a lost region.`
    })

  for (const side of [primary, target]) {
    const live = side.driver
      ? await (deps.rebootLive ?? defaultRebootLive)(side.driver.id).catch(() => null)
      : null
    if (live != null)
      checks.push({
        id: 'rebooting',
        state: 'fail',
        text: `${side.driver?.name} is being rebooted or its machine replaced (run ${live}): wait for it to end.`
      })
  }
  const shape = await (deps.shape ?? readDbShape)(d)
  const dbWhy = dbStandbyProblem(shape, d)
  if (dbWhy) checks.push({ id: 'db', state: 'fail', text: dbWhy })
  const database: DbStandbyView = {
    kind: shape.kind === 'rds' ? 'rds_replica' : shape.kind === 'neon' ? 'neon_replica' : null,
    source_row:
      shape.kind === 'rds'
        ? shape.instance.row_id
        : shape.kind === 'neon'
          ? shape.branch.row_id
          : null,
    source:
      shape.kind === 'rds'
        ? shape.instance.identifier
        : shape.kind === 'neon'
          ? (shape.branch.name ?? shape.project.neon_id)
          : null,
    replica_row: null,
    replica_name: null,
    cross_region: false,
    encrypted: false
  }
  const changes: string[] = []
  const kept: string[] = []
  let cost: StandbyPlan['cost'] = {
    monthly_cents: null,
    currency: null,
    text: 'The standby stack runs nothing (0 replicas): it costs only its share of the location.'
  }
  if (shape.kind === 'rds') {
    const srcRegion = shape.instance.region
    const dstRegion = target.location?.region ?? null
    database.cross_region = !!srcRegion && !!dstRegion && srcRegion !== dstRegion
    database.encrypted = shape.instance.fields.storage_encrypted === true
    database.replica_name = replicaIdentifier(shape.instance.identifier, 0).replace(/-sb0$/, '-sb…')
    if (!target.location)
      checks.push({
        id: 'no_location',
        state: 'fail',
        text: 'An RDS standby lives in the standby location’s own network: pick a driver an AWS deploy location made.'
      })
    else if (target.location.provider !== 'aws')
      checks.push({
        id: 'not_aws',
        state: 'fail',
        text: `${target.location.key} is an Azure deploy location: an RDS replica (and its promotion) is AWS-only. Pick an AWS location, or put the environment on a Neon database to stand by on Azure.`
      })
    else {
      if (target.location.connection_id !== shape.connection_id)
        checks.push({
          id: 'other_account',
          state: 'fail',
          text: 'The standby location is on another AWS connection than the database: a replica stays in one account.'
        })
      if (!target.location.rds_subnet_group || !target.location.db_sg)
        checks.push({
          id: 'no_db_network',
          state: 'fail',
          text: `The location ${target.location.key} has no database network (it was built without an RDS shared database): the replica needs its subnet group and database security group.`
        })
    }
    if (shape.instance.status && shape.instance.status !== 'available')
      checks.push({
        id: 'instance_busy',
        state: 'fail',
        text: `${shape.instance.identifier} is ${shape.instance.status}: set the standby up once it is available.`
      })
    const { madeByThisHub } = await import('../providers/hub-identity.js')
    const live = await readRes(deps, shape.instance.row_id)
    if (!madeByThisHub(live?.observed?.tags ?? {}))
      checks.push({
        id: 'not_hub_made',
        state: 'fail',
        text: `${shape.instance.identifier} was not made by this Hub (no Hub identity tag): the Hub copies only instances it made.`
      })
    changes.push(
      `A read replica of ${shape.instance.identifier} in ${dstRegion ?? 'the standby location'}${database.cross_region ? ` (another region: RDS copies across regions${database.encrypted ? ', encrypted with the RDS key of that region' : ''})` : ''}, in the standby location’s database network.`
    )
    const est = live ? await (deps.estimate ?? estimateOf)(live) : null
    cost = {
      monthly_cents: est?.monthlyCents ?? null,
      currency: est?.currency ?? null,
      text: `The replica costs about the same as ${shape.instance.identifier}${est ? '' : ' (the Hub could not price it now)'}${database.cross_region ? ', plus AWS’s charge per GB copied between regions' : ''}. The standby stack runs nothing.`
    }
    if (
      reseed &&
      have?.db_source_resource_id &&
      have.db_source_resource_id !== shape.instance.row_id
    ) {
      const old = await readRes(deps, have.db_source_resource_id)
      if (old && !old.deleted_at)
        kept.push(
          `${old.external_id ?? `resource ${old.id}`} (the database the environment ran on before the failover) is kept, untouched. Delete it from its resource page once you are sure nothing in it is needed.`
        )
    }
  } else if (shape.kind === 'neon') {
    const endpointLive =
      reseed && have?.db_resource_id ? await readRes(deps, have.db_resource_id) : null
    if (endpointLive && !endpointLive.deleted_at)
      changes.push('The Neon read-only compute made before is kept as the standby’s database path.')
    else
      changes.push(
        `A read-only compute on the Neon branch ${database.source ?? ''}, used only as a health probe the Hub watches (Neon keeps the data in its own storage across zones; at a failover the standby side uses the branch’s own read-write compute, so there is nothing to copy or promote).`
      )
    cost = {
      monthly_cents: null,
      currency: null,
      text: 'Neon bills the read-only compute while it runs (it suspends when idle). The standby stack runs nothing.'
    }
    checks.push({
      id: 'neon_region',
      state: 'warn',
      text: 'A Neon project lives in one region: the standby survives a lost deploy location, not a Neon outage.'
    })
  }
  if (primary.placement && stack && target.driver)
    changes.unshift(
      `${d.env.key}’s stack ${stack} deployed on ${target.driver.name}${target.location?.region ? ` (${target.location.region})` : ''} with every role at 0 replicas and no names: kept ready, never serving.`
    )
  const { managed, unmanaged } = await managedNames(envId)
  const lowerRaw = body.lower_ttl === undefined ? DEFAULT_TTL : body.lower_ttl
  const lowerTo =
    lowerRaw === null || lowerRaw === false
      ? null
      : Number.isSafeInteger(Number(lowerRaw)) && Number(lowerRaw) >= 30
        ? Number(lowerRaw)
        : DEFAULT_TTL
  const toLower = lowerTo ? managed.filter((m) => (m.ttl ?? 300) > lowerTo) : []
  if (toLower.length)
    changes.push(
      `The TTL of ${toLower.map((m) => m.name).join(', ')} goes down to ${lowerTo} s, so a failover reaches people within about a minute.`
    )
  if (unmanaged.length)
    checks.push({
      id: 'names_unmanaged',
      state: 'warn',
      text: `The Hub does not manage the DNS record of ${unmanaged.join(', ')}: at a failover someone points ${unmanaged.length === 1 ? 'it' : 'them'} at the standby location.`
    })
  checks.push({
    id: 'files',
    state: 'warn',
    text: 'Uploaded files on the primary location’s own disk are not copied: the standby side reaches only files in shared storage (S3).'
  })
  const drillRaw = body.drill_every_days === undefined ? DEFAULT_DRILL_DAYS : body.drill_every_days
  const drill =
    drillRaw === null || drillRaw === false
      ? null
      : Math.min(365, Math.max(7, Number.isFinite(Number(drillRaw)) ? Number(drillRaw) : 90))
  const base: Omit<StandbyPlan, 'plan_hash'> = {
    kind: 'standby',
    reseed,
    environment: { id: d.env.id, key: d.env.key, production: d.production },
    app: d.app,
    provider: shape.kind === 'none' ? null : shape.kind,
    primary: view(primary),
    standby: view(target),
    database,
    names: { managed: namesView(managed), unmanaged, lower_ttl_to: lowerTo },
    kept,
    changes,
    cost,
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    confirm: d.env.key,
    drill_every_days: drill
  }
  return {
    ...base,
    plan_hash: hash({
      k: 'standby',
      e: d.env.id,
      r: reseed,
      pl: d.env.placement_id,
      dr: target.driver?.id ?? null,
      st: stack,
      db: [database.kind, database.source_row],
      ttl: lowerTo,
      f: checks.filter((c) => c.state === 'fail').map((c) => c.id)
    })
  }
}

// ─── Failover / drill ───────────────────────────────────────────────────────

export const FAILOVER_STEPS = [
  { key: 'fence', label: 'Fence the primary: maintenance on, its stack stopped (proven)' },
  { key: 'catch_up', label: 'Let the standby database catch up' },
  { key: 'promote', label: 'Promote the standby database' },
  { key: 'records', label: 'Record the database the standby side uses' },
  { key: 'switch', label: 'Run the environment on the standby side (Apply now)' },
  { key: 'dns', label: 'Point the names at the standby location' },
  { key: 'open', label: 'Lift maintenance on the new side' },
  { key: 'smoke', label: 'Smoke-check the environment' },
  { key: 'record', label: 'Record the failover and its measured times' }
] as const

/** Does the primary answer: its agent's health, then its hub link's version. Never throws. */
export async function defaultReachable(
  side: PlacementSide,
  envId: number
): Promise<{ ok: boolean; why: string | null }> {
  if (!side.driver) return { ok: false, why: 'the primary has no Docker driver' }
  try {
    const { agentHealth } = await import('../docker/agent-client.js')
    await agentHealth(side.driver, { timeoutMs: 5_000 })
  } catch (err) {
    return { ok: false, why: `its agent does not answer (${(err as Error).message.slice(0, 120)})` }
  }
  try {
    const { appChannelFor } = await import('../data/app-calls.js')
    const ch = await appChannelFor(envId)
    await ch.version()
  } catch {
    return { ok: true, why: 'its agent answers; the app itself does not' }
  }
  return { ok: true, why: null }
}

/** The plan of a failover (or, kind `failover_drill`, a drill on a non-production environment). */
export async function planFailover(
  envId: number,
  body: Record<string, unknown>,
  deps: PlanDeps = {}
): Promise<FailoverPlan> {
  const drill = body.drill === true
  const d = await envData(envId)
  assertNotBundled(d)
  const gate = await (deps.gate ?? readGate)()
  const checks = await commonChecks(d, gate, Number(body.resuming_run ?? 0))
  const standby: StandbyRow | null = await readStandby(envId)
  const resuming = Number(body.resuming_run ?? 0)
  /** A resumed run past its promote acts on the new facts; before it, every check applies. */
  const pastPromote = resuming > 0 && body.past_promote === true
  if (!standby || standby.status === 'removed')
    checks.push({ id: 'no_standby', state: 'fail', text: `${d.env.key} has no standby.` })
  else if (
    !['ready', 'degraded'].includes(standby.status) &&
    !(resuming && standby.status === 'failing_over' && standby.last_failover_run_id === resuming)
  )
    checks.push({
      id: 'standby_not_ready',
      state: 'fail',
      text:
        standby.status === 'failed_over'
          ? `${d.env.key} already failed over: re-seed the old side as its standby first.`
          : `The standby is ${standby.status.replace('_', ' ')}, not ready.`
    })
  if (drill) {
    // THE production rule (owner-access productionMap: flag, key word, the app's own report,
    // everything after the first production signal, the last environment) AND the data rule,
    // AND the app's live answer: a drill runs only where all say "not production".
    const byRule = await (deps.productionOf ?? defaultProductionOf)(envId).catch(() => true)
    const reported = await (deps.reportedEnv ?? defaultReported)(envId).catch(() => null)
    if (d.production || byRule)
      checks.push({
        id: 'drill_production',
        state: 'fail',
        text: `${d.env.key} counts as production${d.production_reasons.length ? ` (${d.production_reasons.join('; ')})` : ' (its production flag, its place in the chain, or what the app reports)'}: a drill runs the real failover, so it runs only on other environments.`
      })
    else if (reported === 'production')
      checks.push({
        id: 'drill_production',
        state: 'fail',
        text: `The ${d.env.key} app reports itself as production (NIVARO_ENVIRONMENT): no drill there.`
      })
    else if (reported === null)
      checks.push({
        id: 'drill_unverified',
        state: 'fail',
        text: `The ${d.env.key} app has not said which environment it is (its status is not known): a drill runs only on an app that says it is not production.`
      })
  }
  const primary = await sideOf(
    resuming && standby?.primary_placement_id ? standby.primary_placement_id : d.env.placement_id
  )
  const target = await sideOf(standby?.placement_id ?? null)
  if (!target.placement || !target.driver)
    checks.push({
      id: 'standby_side',
      state: 'fail',
      text: 'The standby’s placement or driver is gone.'
    })
  else if (target.driver.config.suspended)
    checks.push({
      id: 'suspended',
      state: 'fail',
      text: `${target.driver.name} is suspended: a person checks the machine first.`
    })
  for (const [side, label] of [
    [primary, 'The primary location'],
    [target, 'The standby location']
  ] as const) {
    const live = side.driver
      ? await (deps.rebootLive ?? defaultRebootLive)(side.driver.id).catch(() => null)
      : null
    if (live != null)
      checks.push({
        id: 'rebooting',
        state: 'fail',
        text: `${label} (${side.driver?.name}) is being rebooted or its machine replaced (run ${live}): wait for it to end. An unreachable primary during a reboot is not a lost primary.`
      })
  }
  if (standby && !pastPromote && standby.primary_placement_id !== d.env.placement_id)
    checks.push({
      id: 'moved',
      state: 'fail',
      text: `${d.env.key} runs somewhere else than when its standby was set up: remove the standby and set it up again.`
    })
  const shape = await (deps.shape ?? readDbShape)(d)
  if (
    standby?.db_kind === 'rds_replica' &&
    !pastPromote &&
    (shape.kind !== 'rds' || shape.instance.row_id !== standby.db_source_resource_id)
  )
    checks.push({
      id: 'db_changed',
      state: 'fail',
      text: `${d.env.key}’s database is no longer the one its replica copies: remove the standby and set it up again.`
    })
  const replica = await readRes(deps, standby?.db_resource_id ?? null)
  const database: DbStandbyView = {
    kind: standby?.db_kind ?? null,
    source_row: standby?.db_source_resource_id ?? null,
    source:
      shape.kind === 'rds'
        ? shape.instance.identifier
        : shape.kind === 'neon'
          ? shape.branch.name
          : null,
    replica_row: replica && !replica.deleted_at ? replica.id : null,
    replica_name: replica?.external_id ?? null,
    cross_region: false,
    encrypted: false
  }
  if (standby?.status === 'degraded')
    checks.push({
      id: 'standby_degraded',
      state: 'warn',
      text: `The standby is behind or unhealthy${standby.lag_note ? `: ${standby.lag_note}` : standby.lag_seconds != null ? ` (${standby.lag_seconds} s behind)` : ''}. A failover waits for it to catch up, or asks you to accept the loss.`
    })
  if (standby?.db_kind === 'rds_replica' && !pastPromote) {
    if (!replica || replica.deleted_at)
      checks.push({ id: 'no_replica', state: 'fail', text: 'The standby’s RDS replica is gone.' })
    else if (replica.observed?.status && replica.observed.status !== 'available')
      checks.push({
        id: 'replica_busy',
        state: 'warn',
        text: `The replica is ${replica.observed.status}: the promotion waits until RDS can do it.`
      })
  }
  const primaryGone = body.primary_gone === true && !drill
  // A resumed run whose fence already held (or took the gone path) does not ask the primary.
  const reach =
    body.fenced === true
      ? { ok: true, why: null }
      : await (deps.reachable ?? defaultReachable)(primary, envId)
  if (!reach.ok && !primaryGone)
    checks.push({
      id: 'fence',
      state: 'fail',
      text: `The primary cannot be reached (${reach.why ?? 'no answer'}), so the Hub cannot prove it stopped. If the primary location is gone, plan again with “${GONE_PHRASE}”.`
    })
  if (drill && !reach.ok)
    checks.push({
      id: 'drill_unreachable',
      state: 'fail',
      text: 'A drill needs a primary the Hub can fence (it never takes the “primary is gone” path).'
    })
  const risks: string[] = []
  if (primaryGone) {
    if (shape.kind === 'neon') {
      risks.push(
        'Both sides use ONE Neon database. Because the primary cannot be stopped, the Hub locks it out at the database instead: the app’s login gets a new password that only the standby side receives, then every open session of that login is ended and the Hub checks none is left. If one cannot be ended, the run stops before the standby side starts.'
      )
      if (!shape.branch.neon_id || !shape.login)
        checks.push({
          id: 'gone_neon',
          state: 'fail',
          text: 'The Hub cannot lock the old side out of the Neon database (the branch or the app’s login is not known): it will not risk two writers on one database.'
        })
    } else
      risks.push(
        'If the old side is still running somewhere, it keeps writing to the OLD database, which the promoted replica no longer follows: those writes are lost to this environment (they stay in the old instance, which the Hub never deletes).'
      )
    if (reach.ok)
      risks.push(
        'The primary answers right now: the run still fences it first, and takes the “gone” path only if that fails.'
      )
  }
  const lagFresh = !!standby?.lag_at && Date.now() - Date.parse(standby.lag_at) < LAG_FRESH_MS
  const lagSeconds = standby?.lag_seconds ?? null
  const dataLoss =
    standby?.db_kind === 'neon_replica'
      ? 'None: both sides use the same Neon storage.'
      : !primaryGone
        ? 'None expected: the primary is fenced first and the replica must report 0 s of lag, measured after the fence, before it is promoted. If it does not within 10 minutes the run stops and asks you (the primary stays stopped, its database intact).'
        : lagSeconds === null || standby?.status === 'degraded'
          ? `Unknown: ${standby?.status === 'degraded' ? `the standby was behind or unhealthy (${standby.lag_note ?? 'see its lag'}), so its last reading is not trusted` : 'the Hub has no recent lag reading'}. Writes the replica had not received when the primary was lost are gone; the run asks you to accept an unknown loss.`
          : `About ${lagSeconds} s of writes (the last lag reading${lagFresh ? '' : ', which is old'}): writes the replica had not received when the primary was lost are gone.`
  const { managed, unmanaged } = await managedNames(envId)
  const ttl = managed.length ? Math.max(...managed.map((m) => m.ttl ?? 300)) : null
  const edge = target.edge
  const mismatch = edge ? managed.filter((m) => m.record_type !== recordTypeFor(edge)) : []
  if (!edge && managed.length)
    checks.push({
      id: 'no_edge',
      state: 'warn',
      text: `The standby location names no edge address: point ${managed.map((m) => m.name).join(', ')} there yourself.`
    })
  if (mismatch.length)
    checks.push({
      id: 'record_type',
      state: 'warn',
      text: `${mismatch.map((m) => m.name).join(', ')} ${mismatch.length === 1 ? 'is' : 'are'} not ${edge ? recordTypeFor(edge) : ''} record${mismatch.length === 1 ? '' : 's'}: the Hub leaves ${mismatch.length === 1 ? 'it' : 'them'} for you to point at ${edge}.`
    })
  if (unmanaged.length)
    checks.push({
      id: 'names_unmanaged',
      state: 'warn',
      text: `Point ${unmanaged.join(', ')} at ${edge ?? 'the standby location'} yourself: the Hub does not manage ${unmanaged.length === 1 ? 'its record' : 'their records'}.`
    })
  const downtime = `From the fence to the names reaching people: ${
    standby?.db_kind === 'rds_replica' ? 'the replica’s promotion (usually 2 to 10 minutes), ' : ''
  }the app starting on the standby side (a few minutes)${ttl ? `, and up to ${ttl} s for the names (their TTL)` : ''}. The primary goes into maintenance and is then stopped, so the app is unreachable until the standby side answers.`
  // What stays behind costs money until a person deletes it (review: drills must show it).
  let cost: FailoverPlan['cost'] = null
  if (shape.kind === 'rds') {
    const live = await readRes(deps, shape.instance.row_id)
    const est = live ? await (deps.estimate ?? estimateOf)(live) : null
    cost = {
      monthly_cents: est?.monthlyCents ?? null,
      currency: est?.currency ?? null,
      text: `${shape.instance.identifier} stays behind, untouched, and keeps costing about ${est ? 'this much' : 'what it costs now'} a month until you delete it (Delete the old database, once the environment runs well on the standby side). Re-seeding the old side makes a new replica that costs about the same.${drill ? ' A drill leaves both behind like a real failover: switch back and delete the old database to end its cost.' : ''}`
    }
  }
  const oldDb = await readRes(deps, standby?.old_db_resource_id ?? null)
  if (oldDb && !oldDb.deleted_at)
    checks.push({
      id: 'old_database',
      state: 'warn',
      text: `${oldDb.external_id ?? `Resource ${oldDb.id}`}, left behind by an earlier failover, still exists (and costs money): delete it first if it is no longer needed.`
    })
  const changes = [
    `${d.env.key} stops on ${primary.driver?.name ?? 'the primary'}${primaryGone ? ' (or, if that cannot be proven, is treated as gone)' : ''}.`,
    standby?.db_kind === 'rds_replica'
      ? `The replica ${database.replica_name ?? ''} is promoted: it becomes ${d.env.key}’s database and stops following the old one.`
      : `The standby side uses the same Neon branch${primaryGone ? ' with a new password for the app’s login' : ''}.`,
    `${d.env.key} runs on ${target.driver?.name ?? 'the standby location'} with its names and its normal size (an Apply now).`,
    managed.length
      ? `${managed.map((m) => m.name).join(', ')} point${managed.length === 1 ? 's' : ''} at ${edge ?? 'the standby edge'}.`
      : 'No managed names to point (see the checks).'
  ]
  const base: Omit<FailoverPlan, 'plan_hash'> = {
    kind: drill ? 'failover_drill' : 'failover',
    environment: { id: d.env.id, key: d.env.key, production: d.production },
    app: d.app,
    provider: shape.kind === 'none' ? null : shape.kind,
    standby_id: standby?.id ?? null,
    from: { ...view(primary), reachable: reach.ok, why: reach.why },
    to: view(target),
    database,
    primary_gone: primaryGone,
    gone_phrase: GONE_PHRASE,
    reason_required: primaryGone,
    cost,
    lag: { seconds: lagSeconds, at: standby?.lag_at ?? null, fresh: lagFresh },
    data_loss: dataLoss,
    downtime,
    dns_ttl: ttl,
    names: { managed: namesView(managed), unmanaged },
    steps: FAILOVER_STEPS.map((s) => ({ ...s })),
    risks,
    changes,
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    confirm: d.env.key
  }
  return {
    ...base,
    plan_hash: hash({
      k: base.kind,
      e: d.env.id,
      s: standby?.id ?? null,
      from: primary.placement?.id ?? null,
      to: target.placement?.id ?? null,
      rep: database.replica_row,
      g: primaryGone,
      f: checks.filter((c) => c.state === 'fail').map((c) => c.id)
    })
  }
}

// ─── Removal ────────────────────────────────────────────────────────────────

export interface RemovePlan {
  kind: 'standby_remove'
  environment: { id: number; key: string }
  changes: string[]
  checks: FailoverCheck[]
  blocked: boolean
  confirm: string
  plan_hash: string
}

export async function planRemove(envId: number, deps: PlanDeps = {}): Promise<RemovePlan> {
  const d = await envData(envId)
  const gate = await (deps.gate ?? readGate)()
  const checks = await commonChecks(d, { ...gate, failover_enabled: true }, 0)
  const standby = await readStandby(envId)
  if (!standby || standby.status === 'removed')
    checks.push({ id: 'no_standby', state: 'fail', text: `${d.env.key} has no standby.` })
  else if (standby.status === 'failing_over')
    checks.push({
      id: 'failing_over',
      state: 'fail',
      text: 'A failover is running or stopped half-way: resume it first.'
    })
  const side = await sideOf(standby?.placement_id ?? null)
  const replica = await readRes(deps, standby?.db_resource_id ?? null)
  const changes: string[] = []
  if (side.stack && side.driver)
    changes.push(
      `The stack ${side.stack} is removed from ${side.driver.name} (its volumes are kept).`
    )
  if (replica && !replica.deleted_at)
    changes.push(
      `${replica.external_id ?? `Resource ${replica.id}`} is deleted${replica.type === 'aws.rds_instance' ? ' (RDS keeps a final snapshot)' : ''}.`
    )
  if (standby?.status === 'failed_over')
    changes.push(
      'This forgets the side the environment failed over FROM (no re-seed); the database it ran on there is kept.'
    )
  changes.push('The names keep their TTL; set it back on their resource pages if you want.')
  return {
    kind: 'standby_remove',
    environment: { id: d.env.id, key: d.env.key },
    changes,
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    confirm: d.env.key,
    plan_hash: hash({
      k: 'standby_remove',
      e: d.env.id,
      s: standby?.id ?? null,
      st: standby?.status ?? null,
      f: checks.filter((c) => c.state === 'fail').map((c) => c.id)
    })
  }
}
