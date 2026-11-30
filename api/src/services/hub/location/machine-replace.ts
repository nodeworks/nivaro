// Hub deploy location (AWS): Retry machine — a NEW machine for the location (Hub program 2,
// loccost). The way back after a spot interruption AWS does not end, and the way to switch a
// location between spot and on demand, or to another CPU kind (Graviton).
//
//   plan   the new type and market (default: as now), the latest Amazon Linux image for its CPU,
//          the CURRENT agent version (the new box always boots this release's agent), what is
//          lost (anything kept only on the old machine), the environments, who is told, the
//          window, the price now and after (and the spot saving), and what refuses it —
//          machine-run.ts's refusals, SPOT_PRODUCTION, IMAGES_NOT_RELEASED. The old box is READ
//          LIVE: only a spot box AWS took back (gone, terminated, or stopped with AWS's spot
//          reason) makes this a recovery, which does not wait for the window, a freeze, an open
//          incident or a suspension (the apps are already down). The live state is in plan_hash.
//   start  typed confirm (the location key), re-plan (STALE_PLAN), the machine's agent lock, a
//          `machine_replace` row with a fresh one-time enrol code and agent token (sealed).
//   run    every provider write is a carried change with the location origin on this row, so the
//          location gate (engine gates.ts, machine runs) allows only its own parts:
//            notify → banner →
//            machine  the new instance only (boot script rendered for this release's agent);
//            wait → pin → enrol  over the NEW box's own public address: the old box keeps the
//                     location's address and its stacks until the new one is proven;
//            move     the elastic IP (and the load balancer's target) to the new box;
//            retire   the old instance (spot request cancelled, terminated) and any an earlier try
//                     left, then PROVEN gone (provenGone): otherwise the run stops
//                     OLD_MACHINE_LIVE and no stack is put on the new box — never two writers;
//            repin    the driver pins the new box; the build's record follows it; the row is
//                     marked done with the box (made.machine_done: stack writes are no longer held
//                     back by it) and the machine lock is released;
//            stacks   Apply now on every dedicated environment, WAITED for: the row ends ready
//                     only when every one succeeded (STACKS_FAILED otherwise) →
//            banner_clear.
//
// Never automatic: a new machine throws away what was kept only on the old one.
import { createHash, randomBytes } from 'node:crypto'
import { db } from '../../../db/index.js'
import { defaultKeyedLock } from '../create/store.js'
import { dbRef } from '../db/databases.js'
import type { HubActor, PlanRequestOp } from '../providers/engine/contract.js'
import {
  type CarriedOutcome,
  type CarriedRun,
  hubActorForUser,
  runCarriedChange
} from '../providers/hooks/carried.js'
import { readChange, readResource } from '../providers/store.js'
import { openSecret, sealSecret } from '../secrets.js'
import {
  LOCATION_AGENT_IMAGES,
  LOCATION_AGENT_VERSION,
  unreleasedLocationImages
} from './images.js'
import {
  type InstanceSeen,
  provenGone,
  readInstanceLive,
  readSpotRequest,
  recoveryOf,
  seenWords
} from './machine-facts.js'
import {
  auditMachine,
  type MachineBlocker,
  type MachineDeps,
  type MachineFrame,
  MachineRunError,
  type MachineRunHooks,
  machineFrame,
  machineHeartbeat,
  machineHooks,
  machineLocation,
  machinePlanHash,
  machineRunner
} from './machine-run.js'
import {
  archOf,
  isNitroType,
  type LocationInput,
  type LocationPlan,
  type LocationPlanDeps,
  type LocationPlanOp,
  locationUserDataInput,
  PLAN_ENROL_HASH,
  resolveStepRefs
} from './plan.js'
import { onDemandMonthlyCents } from './rightsize.js'
import type { TargetKind } from './rightsize-math.js'
import { type LocationDeps, resolveLocationDeps } from './run.js'
import { planIsSpot } from './spot.js'
import { type SpotSaving, spotSavingOf } from './spot-price.js'
import { markSpotRunning } from './spot-watch.js'
import { LOCATION_STEPS, type LocationStepContext } from './steps.js'
import {
  insertLocationBuild,
  listLocationBuilds,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationMade } from './types.js'
import { renderUserData } from './user-data.js'

export const REPLACE_STEPS = [
  'notify',
  'banner',
  'machine',
  'wait',
  'pin',
  'enrol',
  'move',
  'retire',
  'repin',
  'stacks',
  'banner_clear'
] as const

/** A new machine boots, installs Docker and the agent, and is enrolled: about this long. */
export const REPLACE_DOWNTIME = { min_minutes: 8, max_minutes: 20 } as const

/** How long the run waits for every Apply now it started (each may pull images). */
const STACKS_DEADLINE_MS = 45 * 60_000

const EC2_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/

/** Blockers a recovery from a spot interruption does not wait for (the apps are already down). */
const RECOVERY_SKIPS: ReadonlySet<string> = new Set([
  'OUTSIDE_WINDOW',
  'WINDOW_INVALID',
  'FROZEN',
  'INCIDENT_OPEN',
  'LOCATION_SUSPENDED'
])

export interface ReplacePlan extends MachineFrame {
  from: { instance_type: string; market: 'spot' | 'on_demand' }
  to: { instance_type: string; market: 'spot' | 'on_demand' }
  ami: string
  /** The agent the new box boots (this release's) and the one the location was built with. */
  agent_version: string
  agent_was: string | null
  /** The old box as AWS has it now (read live). */
  machine_now: string
  /** AWS took the spot box back: a recovery (see RECOVERY_SKIPS). */
  recovery: boolean
  /** Environments whose database is the bundled PostgreSQL on the old machine (lost). */
  data_lost: Array<{ app: string; key: string }>
  /** Shared deployments on the machine: redeploy them yourself afterwards. */
  shared_deployments: string[]
  downtime: typeof REPLACE_DOWNTIME
  monthly_cents_now: number | null
  monthly_cents_after: number | null
  spot?: SpotSaving
  plan_hash: string
}

export interface ReplaceDeps extends MachineDeps, Partial<MachineRunHooks> {
  /** AMI and spot price reads (default: the location plan's own, plan-deps.ts). */
  planDeps?: Pick<LocationPlanDeps, 'resolveAmi' | 'spotPrice'>
  price?: (kind: TargetKind, type: string, build: LocationBuildRow) => Promise<number | null>
  carried?: (run: CarriedRun) => Promise<CarriedOutcome>
  /** The build run's deps for wait / pin / enrol (console reads, the pinned agent calls). */
  location?: Partial<LocationDeps>
  actorFor?: (userId: string | null) => Promise<HubActor | null>
  heartbeatMs?: number
  /** Apply now on one environment; answers its deploy id (default: promote-run.ts). */
  applyStack?: (
    envId: number,
    key: string,
    actorId: string | null,
    reason: string | null
  ) => Promise<number>
  /** A deploy's status (success | failed | cancelled | interrupted | running …). */
  deployStatus?: (deployId: number) => Promise<string | null>
  unreleasedImages?: (refs: readonly string[]) => string[]
  /** The resource a change's first create made (default: read from the change row). */
  createdBy?: (changeId: number) => Promise<number | null>
  /** A box as AWS has it now, by instance id (null = gone). */
  readInstance?: (
    connectionId: number,
    region: string,
    externalId: string
  ) => Promise<InstanceSeen | null>
  /** A spot request's state (null = no longer listed). */
  spotRequest?: (connectionId: number, region: string, requestId: string) => Promise<string | null>
}

const inputOf = (b: LocationBuildRow) =>
  ((b.plan as { input?: Record<string, unknown> } | null)?.input ?? {}) as Record<string, unknown>

const machineStepOf = (b: LocationBuildRow) =>
  ((b.plan as LocationPlan | null)?.steps ?? []).find((s) => s.key === 'machine')

/** Environments on the machine whose database is the bundled PostgreSQL on it. */
async function bundledDatabases(
  envs: Array<{ id: number; app: string; key: string; shared: string | null }>
): Promise<Array<{ app: string; key: string }>> {
  const dedicated = envs.filter((e) => e.shared == null)
  if (!dedicated.length) return []
  try {
    const rows = (await db('nivaro_hub_environments')
      .whereIn(
        'id',
        dedicated.map((e) => e.id)
      )
      .select('id', 'db_ref')) as Array<{ id: number; db_ref: string | null }>
    const bundled = (await db('nivaro_hub_databases')
      .whereNull('server_id')
      .where('host', 'like', '%_postgres')
      .select('id')) as Array<{ id: number }>
    const refs = new Set(bundled.map((b) => dbRef(Number(b.id))))
    const hit = new Set(rows.filter((r) => r.db_ref && refs.has(r.db_ref)).map((r) => Number(r.id)))
    return dedicated.filter((e) => hit.has(e.id)).map((e) => ({ app: e.app, key: e.key }))
  } catch {
    return []
  }
}

/** Instances earlier unfinished tries made for this location (retired by the next run). */
async function leftoverInstances(build: LocationBuildRow): Promise<number[]> {
  const current = build.made.resources.instance
  const out: number[] = []
  for (const r of await listLocationBuilds()) {
    if (r.kind !== 'machine_replace' || r.driver_id !== build.driver_id) continue
    if (r.status === 'running' || r.status === 'ready') continue
    const made = r.made.resources.instance_new
    if (made && made !== current) {
      const row = await readResource(Number(made))
      if (row && !row.deleted_at) out.push(Number(made))
    }
  }
  return out
}

/** The old box, read live; a read that fails counts as "not known" (never a recovery). */
async function oldBoxNow(
  build: LocationBuildRow,
  deps: ReplaceDeps
): Promise<{ seen: InstanceSeen | null; known: boolean }> {
  const id = build.made.instance_id
  if (!id) return { seen: null, known: false }
  try {
    const seen = await (deps.readInstance ?? readInstanceLive)(
      build.connection_id,
      String(inputOf(build).region ?? ''),
      id
    )
    return { seen, known: true }
  } catch {
    return { seen: null, known: false }
  }
}

export async function planReplaceMachine(
  buildId: number,
  raw: { instance_type?: unknown; market?: unknown },
  deps: ReplaceDeps = {}
): Promise<ReplacePlan> {
  const { build, driver } = await machineLocation(buildId)
  const input = inputOf(build)
  const fromType = String(input.instance_type ?? '')
  const fromMarket = planIsSpot(build.plan) ? 'spot' : 'on_demand'
  const toType =
    typeof raw.instance_type === 'string' && raw.instance_type.trim()
      ? raw.instance_type.trim().toLowerCase()
      : fromType
  const toMarket =
    raw.market === 'spot' || raw.market === 'on_demand'
      ? (raw.market as 'spot' | 'on_demand')
      : fromMarket
  if (!EC2_TYPE.test(toType))
    throw new MachineRunError('BAD_TYPE', 400, `"${toType}" is not an EC2 instance type.`)
  if (!isNitroType(toType))
    throw new MachineRunError(
      'BAD_TYPE',
      400,
      `${toType} is an older (Xen) instance type the Hub cannot watch; pick a current type.`
    )
  if (!build.made.resources.instance || !build.made.resources.elastic_ip || !machineStepOf(build))
    throw new MachineRunError(
      'NOT_A_LOCATION',
      409,
      'This location has no machine on record to replace.'
    )

  const frame = await machineFrame(build, driver, deps)
  // Live, never the watch's row: only AWS's own spot stop (or a box that is gone) is a recovery.
  const now = await oldBoxNow(build, deps)
  const recovery = now.known && recoveryOf(fromMarket === 'spot', now.seen)
  const blockers: MachineBlocker[] = frame.blockers.filter(
    (b) => !(recovery && RECOVERY_SKIPS.has(b.code))
  )
  if (toMarket === 'spot') {
    const prod = frame.environments.filter((e) => e.production)
    if (prod.length)
      blockers.unshift({
        code: 'SPOT_PRODUCTION',
        message: `A spot machine never carries production, and ${prod.map((e) => `${e.app}/${e.key}`).join(', ')} counts as production. Keep this location on demand, or mark those environments "not production" if they are not.`
      })
  }
  // The new box boots THIS release's agent, whatever the location was built with.
  const agentImage = LOCATION_AGENT_IMAGES[LOCATION_AGENT_VERSION]
  const unreleased = (deps.unreleasedImages ?? unreleasedLocationImages)(
    agentImage ? [agentImage] : []
  )
  if (!agentImage || unreleased.length)
    blockers.push({
      code: 'IMAGES_NOT_RELEASED',
      message:
        'This Hub release has no published agent image for a location yet, so a new machine could not start its agent. Update the Hub first.'
    })

  const planDeps =
    deps.planDeps ??
    (await import('./plan-deps.js')).defaultLocationPlanDeps({
      id: '',
      isAdmin: true,
      via: 'session'
    })
  const region = String(input.region ?? '')
  const ami = await planDeps.resolveAmi({
    connectionId: build.connection_id,
    region,
    arch: archOf(toType)
  })
  const price = (type: string) =>
    (deps.price
      ? deps.price('machine', type, build)
      : onDemandMonthlyCents('machine', type, build, { id: '', isAdmin: true, via: 'session' })
    ).catch(() => null)
  const nowCents = await price(fromType)
  const afterOnDemand = await price(toType)
  let spot: SpotSaving | undefined
  if (toMarket === 'spot') {
    const hourly = planDeps.spotPrice
      ? await planDeps
          .spotPrice({ connectionId: build.connection_id, region, instanceType: toType })
          .catch(() => null)
      : null
    spot = spotSavingOf(afterOnDemand, hourly)
  }
  const envRows = frame.environments.map((e) => ({
    id: e.id,
    app: e.app,
    key: e.key,
    shared: e.shared
  }))
  const machineNow = now.known ? seenWords(now.seen) : 'not known (AWS did not answer)'
  return {
    ...frame,
    blockers,
    from: { instance_type: fromType, market: fromMarket },
    to: { instance_type: toType, market: toMarket },
    ami,
    agent_version: LOCATION_AGENT_VERSION,
    agent_was: typeof input.agent_version === 'string' ? input.agent_version : null,
    machine_now: machineNow,
    recovery,
    data_lost: await bundledDatabases(envRows),
    shared_deployments: [
      ...new Set(envRows.filter((e) => e.shared).map((e) => e.shared as string))
    ],
    downtime: REPLACE_DOWNTIME,
    monthly_cents_now: nowCents,
    monthly_cents_after: toMarket === 'spot' ? (spot?.spot_monthly_cents ?? null) : afterOnDemand,
    ...(spot ? { spot } : {}),
    plan_hash: machinePlanHash(frame, {
      kind: 'replace',
      instance: build.made.resources.instance,
      from: fromType,
      to: toType,
      market: toMarket,
      ami,
      agent: LOCATION_AGENT_VERSION,
      machine_now: machineNow,
      recovery
    })
  }
}

export interface StartedReplace {
  id: number
  done: Promise<void>
}

export async function startReplaceMachine(
  buildId: number,
  raw: { instance_type?: unknown; market?: unknown },
  planHash: string,
  confirm: unknown,
  actorId: string | null,
  deps: ReplaceDeps = {}
): Promise<StartedReplace> {
  if (!/^[0-9a-f]{64}$/.test(planHash))
    throw new MachineRunError('STALE_PLAN', 409, 'That is not a plan hash; plan again.')
  const plan = await planReplaceMachine(buildId, raw, deps)
  if (confirm !== plan.location.key)
    throw new MachineRunError(
      'CONFIRM_REQUIRED',
      400,
      `Type the location key (${plan.location.key}) to replace its machine.`
    )
  if (plan.plan_hash !== planHash)
    throw new MachineRunError(
      'STALE_PLAN',
      409,
      'The location or its machine changed since this plan was made; plan again.'
    )
  const blocker = plan.blockers[0]
  if (blocker) throw new MachineRunError(blocker.code, 409, blocker.message)
  const actor = await (deps.actorFor ?? hubActorForUser)(actorId)
  if (!actor?.isAdmin)
    throw new MachineRunError(
      'NOT_A_LOCATION',
      403,
      'Only a Hub administrator replaces a location machine.'
    )

  const locks = defaultKeyedLock()
  const lockKey = locationAgentLockKey(plan.driver_id)
  const token = await locks.take(lockKey)
  if (!token)
    throw new MachineRunError(
      'ALREADY_RUNNING',
      409,
      'Another run is changing this location’s machine.'
    )
  let id: number
  try {
    const build = (await readLocationBuild(buildId)) as LocationBuildRow
    // A fresh identity for the new machine: its one-time enrol code and its agent token.
    const made: LocationMade = {
      resources: {},
      adopted: [],
      change_ids: {},
      enrol_code_sealed: sealSecret(randomBytes(32).toString('base64url')) as string,
      token_sealed: sealSecret(randomBytes(32).toString('base64url')) as string
    }
    id = await insertLocationBuild({
      key: `${build.key.slice(0, 40)}-machine-${Date.now()}`,
      connection_id: build.connection_id,
      kind: 'machine_replace',
      driver_id: plan.driver_id,
      status: 'running',
      plan: { ...plan, build_id: buildId, leftovers: await leftoverInstances(build) },
      plan_hash: planHash,
      made,
      steps: REPLACE_STEPS.map((key) => ({ key, status: 'pending', at: null, note: null })),
      created_by: actorId,
      heartbeat_at: new Date()
    })
  } catch (err) {
    await locks.release(lockKey, token)
    throw err
  }
  await auditMachine('hub-location-machine-start', actorId, id, {
    build_id: buildId,
    from: plan.from,
    to: plan.to,
    recovery: plan.recovery
  })
  const hooks = machineHooks(deps)
  const hb = machineHeartbeat({
    id,
    lockKey,
    token,
    locks,
    now: hooks.now,
    everyMs: deps.heartbeatMs ?? 30_000
  })
  // After the box is done the lock goes (Apply now writes to the agent); the row's own heartbeat
  // goes on until the run ends, so it is never taken for a dead run while stacks deploy.
  let released = false
  let rowBeat: ReturnType<typeof setInterval> | null = null
  const release = async () => {
    if (released) return
    released = true
    hb.stop()
    await locks.release(lockKey, token)
    rowBeat = setInterval(
      () =>
        void patchLocationBuild(id, { heartbeat_at: new Date(hooks.now()) }).catch(() => undefined),
      deps.heartbeatMs ?? 30_000
    )
    rowBeat.unref?.()
  }
  const done = runReplace(id, buildId, plan, actor, hooks, hb, release, deps)
    .catch(async (err) => {
      await patchLocationBuild(id, {
        status: 'failed',
        error_code: 'HUB_ERROR',
        error_text: `The Hub stopped the machine replacement: ${(err as Error)?.name ?? 'error'}. Check the location.`
      }).catch(() => undefined)
    })
    .finally(async () => {
      await release()
      if (rowBeat) clearInterval(rowBeat)
    })
  return { id, done }
}

/** The resource id a change's first done create made. */
async function createdBy(changeId: number): Promise<number | null> {
  const row = await readChange(changeId)
  const plan = row?.plan
  if (!row || !plan) return null
  for (const [i, st] of row.steps.entries()) {
    const rid = st?.resourceId ?? plan.resourceIds?.[i] ?? null
    if (st?.status === 'done' && rid && plan.ops?.[i]?.kind === 'create') return Number(rid)
  }
  return null
}

/** The trusted proxy ranges a load-balancer box's boot script names (Traefik's trustedIPs). */
export function trustedFromUserData(userData: unknown): string[] {
  const m = /forwardedHeaders\.trustedIPs=([0-9./,]+)/.exec(String(userData ?? ''))
  return m ? m[1].split(',').filter(Boolean) : []
}

const DEPLOY_DONE: ReadonlySet<string> = new Set([
  'success',
  'failed',
  'cancelled',
  'interrupted',
  'rolled_back'
])

async function defaultDeployStatus(deployId: number): Promise<string | null> {
  const r = (await db('nivaro_hub_deploys').where({ id: deployId }).first('status')) as
    | { status: string }
    | undefined
  return r?.status ?? null
}

async function runReplace(
  id: number,
  buildId: number,
  plan: ReplacePlan,
  actor: HubActor,
  hooks: MachineRunHooks,
  hb: { beat: () => Promise<boolean>; lost: () => boolean },
  release: () => Promise<void>,
  deps: ReplaceDeps
): Promise<void> {
  const { build, driver } = await machineLocation(buildId)
  const input = inputOf(build) as unknown as LocationInput
  const region = String(input.region ?? '')
  const carried = deps.carried ?? runCarriedChange
  const read = deps.readInstance ?? readInstanceLive
  const row = (await readLocationBuild(id)) as LocationBuildRow
  const made: LocationMade = row.made
  const save = () => patchLocationBuild(id, { made })
  const r = machineRunner({
    id,
    frame: plan,
    actor: actor.id,
    steps: [...REPLACE_STEPS],
    hooks,
    auditPrefix: 'hub-location-machine',
    sourceLabel: 'location-machine',
    doneWords: {
      subject: `Deploy location ${plan.location.name} has a new machine`,
      message: `Deploy location ${plan.location.name} runs on a new ${plan.to.instance_type} (${plan.to.market === 'spot' ? 'spot' : 'on demand'}) with agent ${plan.agent_version}, and its stacks are applied again.`
    },
    failSubject: `The new machine of deploy location ${plan.location.name} needs a look`
  })
  const fail = async (
    step: string,
    code: string,
    text: string,
    status: 'failed' | 'interrupted' = 'failed'
  ) => {
    await r.step(step, 'failed', code)
    return r.finish(status, code, text)
  }
  /** One carried change with the location origin on this row; `own` = the parts it may touch. */
  const change = async (key: string, own: Record<string, number>, ops: PlanRequestOp[]) => {
    made.resources = own
    await save()
    return carried({
      req: { connectionId: build.connection_id, scope: 'shared', ops },
      actor,
      origin: { kind: 'location', buildId: id },
      confirmed: true,
      onPlanned: async (changeId) => {
        made.change_ids[key] = changeId
        await save()
      },
      now: hooks.now,
      sleep: hooks.sleep,
      deadlineMs: 30 * 60_000
    })
  }
  const lost = plan.data_lost.length
    ? ` Data kept only on the old machine is lost (the databases of ${plan.data_lost.map((d) => `${d.app}/${d.key}`).join(', ')}).`
    : ''

  await r.tell(
    `Deploy location ${plan.location.name} gets a new machine`,
    `Deploy location ${plan.location.name} gets a new ${plan.to.instance_type} machine now. Apps on it are unavailable for about ${plan.downtime.min_minutes}–${plan.downtime.max_minutes} minutes and are applied again on the new machine.${lost}`,
    false
  )
  await r.step('notify', 'done')
  await r.banner(
    `Planned maintenance: this app moves to a new machine and is unavailable for about ${plan.downtime.min_minutes}–${plan.downtime.max_minutes} minutes.`
  )

  // 1. The new machine, booting this release's agent with this run's enrol hash.
  await r.step('machine', 'running')
  const step = machineStepOf(build)
  const code = openSecret(made.enrol_code_sealed ?? null)
  if (!step || !code) return fail('machine', 'ENROL_CODE_MISSING', 'The run lost its enrol code.')
  const enrolHash = createHash('sha256').update(code, 'utf8').digest('hex')
  const boxOp = step.ops.find((o) => o.type === 'aws.ec2_instance' && o.action === 'create') as
    | LocationPlanOp
    | undefined
  const domain = String((driver.config as { wildcard_domain?: unknown }).wildcard_domain ?? '')
  if (!boxOp || !domain)
    return fail('machine', 'NOT_A_LOCATION', 'The build has no machine or domain to copy.')
  const trusted = trustedFromUserData(boxOp.fields?.user_data)
  if (input.tls_mode === 'load_balancer' && !trusted.length)
    return fail(
      'machine',
      'NOT_A_LOCATION',
      'The load balancer ranges of the old machine could not be read.'
    )
  let fields: Record<string, unknown>
  try {
    const userData = renderUserData(
      locationUserDataInput(
        { ...input, agent_version: plan.agent_version },
        domain,
        PLAN_ENROL_HASH,
        trusted
      )
    )
    const [resolved] = resolveStepRefs(
      [{ ...boxOp, fields: { ...boxOp.fields, user_data: userData } }],
      {
        resources: build.made.resources,
        enrolHash
      }
    )
    fields = { ...(resolved.fields ?? {}) } as Record<string, unknown>
  } catch (e) {
    return fail('machine', 'MACHINE_INCOMPLETE', (e as Error).message)
  }
  fields.instance_type = plan.to.instance_type
  fields.image_id = plan.ami
  if (plan.to.market === 'spot') fields.market = 'spot'
  else delete fields.market
  const out = await change('machine', {}, [{ action: 'create', type: 'aws.ec2_instance', fields }])
  // What the change made, even when it ended badly: a later run retires a half-made machine.
  const newId = out.changeId ? await (deps.createdBy ?? createdBy)(out.changeId) : null
  if (newId) {
    made.resources = { instance_new: newId }
    await save()
  }
  if (out.status !== 'applied' || !newId)
    return fail(
      'machine',
      'code' in out ? out.code : 'APPROVAL_PENDING',
      `Resource change #${out.changeId} did not make the new machine: ${'message' in out ? out.message : 'it waits for an approval'}`,
      out.status === 'interrupted' ? 'interrupted' : 'failed'
    )
  const box = await readResource(newId)
  if (!box?.external_id) return fail('machine', 'MACHINE_INCOMPLETE', 'The new machine has no id.')
  made.instance_id = box.external_id
  await save()
  const fresh = await read(build.connection_id, region, box.external_id).catch(() => null)
  // A subnet that gives no public address of its own: a recovery (the old box is down anyway)
  // moves the location's address first and proves the new box there; a planned replacement
  // stops here, the old machine still serving.
  const moveFirst = !fresh?.public_ip
  if (moveFirst && !plan.recovery)
    return fail(
      'machine',
      'NEW_MACHINE_NO_ADDRESS',
      `The new machine ${box.external_id} has no public address of its own to prove it on, so the old machine keeps the location's address and still serves. Remove the new one in the Hub; a new machine needs a subnet that gives public addresses.`
    )
  await r.step('machine', 'done', `change #${out.changeId}`)

  // The location's address (and the load balancer's target) moves to the new box.
  const eip = Number(build.made.resources.elastic_ip)
  const tg = build.made.resources.target_group ? Number(build.made.resources.target_group) : null
  const moveAddress = async (): Promise<boolean> => {
    await r.step('move', 'running')
    const moved = await change(
      'move',
      { instance_new: newId, elastic_ip: eip, ...(tg ? { target_group: tg } : {}) },
      [
        { action: 'update', resourceId: eip, fields: { instance: { resourceId: newId } } },
        ...(tg
          ? [
              {
                action: 'update' as const,
                resourceId: tg,
                fields: { targets: [{ resourceId: newId }] }
              }
            ]
          : [])
      ]
    )
    if (moved.status !== 'applied') {
      await fail(
        'move',
        'code' in moved ? moved.code : 'APPROVAL_PENDING',
        `The address did not move to the new machine (change #${moved.changeId}).`
      )
      return false
    }
    await r.step('move', 'done', `change #${moved.changeId}`)
    return true
  }
  if (moveFirst && !(await moveAddress())) return

  // 2. wait → pin → enrol: the build's own steps, on the NEW box's own address. Until it is
  //    enrolled, the old box keeps the location's address and its stacks.
  const ctrl = new AbortController()
  const ctx: LocationStepContext = {
    buildId: id,
    plan: build.plan as LocationPlan,
    made: {
      ...made,
      resources: { ...build.made.resources, instance: newId },
      instance_id: box.external_id,
      elastic_ip: moveFirst ? build.made.elastic_ip : (fresh?.public_ip as string),
      fingerprint: undefined
    },
    saveMade: async () => {
      made.fingerprint = ctx.made.fingerprint
      await save()
    },
    actor,
    deps: resolveLocationDeps(actor, {
      ...(deps.location ?? {}),
      now: hooks.now,
      sleep: hooks.sleep
    }),
    signal: ctrl.signal
  }
  for (const key of ['wait', 'pin', 'enrol'] as const) {
    if (hb.lost())
      return fail(key, 'LOCK_LOST', 'The run lost its lock; check the location.', 'interrupted')
    await r.step(key, 'running')
    try {
      const note = await LOCATION_STEPS[key](ctx)
      await r.step(key, 'done', note.slice(0, 300))
    } catch (e) {
      const c = (e as { code?: unknown }).code
      return fail(
        key,
        typeof c === 'string' ? c : 'STEP_FAILED',
        `${(e as Error).message} The old machine still serves the location; the new one (${made.instance_id}) is removed by the next Retry machine, or delete it in the Hub.`
      )
    }
    await hb.beat()
  }

  // 3. The address moves now (unless it moved first).
  if (!moveFirst && !(await moveAddress())) return

  // 4. The old box (and any an earlier try left), then PROVEN gone: never two writers.
  await r.step('retire', 'running')
  const oldIds = [
    Number(build.made.resources.instance),
    ...(((plan as unknown as { leftovers?: number[] }).leftovers ?? []) as number[])
  ].filter((x) => x !== newId)
  const live: number[] = []
  for (const rid of [...new Set(oldIds)]) {
    const rr = await readResource(rid)
    if (rr && !rr.deleted_at) live.push(rid)
  }
  if (live.length) {
    const own: Record<string, number> = { instance_new: newId }
    for (const rid of live) own[`retire_${rid}`] = rid
    const gone = await change(
      'retire',
      own,
      live.map((rid) => ({ action: 'delete' as const, resourceId: rid }))
    )
    if (gone.status !== 'applied')
      await r.step('retire', 'running', `change #${gone.changeId} did not apply; checking AWS`)
  }
  const still: string[] = []
  for (const rid of oldIds) {
    const rr = await readResource(rid)
    const ext =
      rr?.external_id ??
      (rid === Number(build.made.resources.instance) ? build.made.instance_id : null)
    if (!ext) continue
    let seen: InstanceSeen | null
    let requestState: string | null = null
    try {
      seen = await read(build.connection_id, region, ext)
      if (seen?.spot_request)
        requestState = await (deps.spotRequest ?? readSpotRequest)(
          build.connection_id,
          region,
          seen.spot_request
        )
    } catch {
      still.push(`${ext} (AWS did not answer)`)
      continue
    }
    if (!provenGone(seen, requestState)) still.push(`${ext} (${seenWords(seen)})`)
  }
  if (still.length)
    return fail(
      'retire',
      'OLD_MACHINE_LIVE',
      `The old machine could not be proven gone: ${still.join(', ')}. No stack was put on the new machine, so two copies never write the same database. Delete the old instance in the Hub (or in AWS), then Retry machine.`
    )
  await r.step('retire', 'done', live.length ? 'the old machine is gone' : 'already gone')

  // 5. The driver pins the new box; the build's record follows it.
  await r.step('repin', 'running')
  const drv = (await db('nivaro_hub_drivers').where({ id: plan.driver_id }).first('config')) as
    | { config: unknown }
    | undefined
  const cfg = (
    typeof drv?.config === 'string' ? JSON.parse(drv.config) : (drv?.config ?? {})
  ) as Record<string, unknown>
  cfg.agent_fingerprint = made.fingerprint
  cfg.suspended = false
  await db('nivaro_hub_drivers')
    .where({ id: plan.driver_id })
    .update({ config: JSON.stringify(cfg), secret: made.token_sealed, updated_at: new Date() })
  const latest = (await readLocationBuild(buildId)) as LocationBuildRow
  const bp = (latest.plan ?? {}) as LocationPlan & Record<string, unknown>
  const binput = { ...(bp.input ?? {}) } as Record<string, unknown>
  binput.instance_type = plan.to.instance_type
  binput.agent_version = plan.agent_version
  if (plan.to.market === 'spot') binput.market = 'spot'
  else delete binput.market
  const bsteps = (bp.steps ?? []).map((s) =>
    s.key !== 'machine'
      ? s
      : {
          ...s,
          ops: s.ops.map((o) =>
            o.type === 'aws.ec2_instance' && o.action === 'create'
              ? {
                  ...o,
                  fields: {
                    ...(o.fields ?? {}),
                    instance_type: plan.to.instance_type,
                    image_id: plan.ami,
                    market: plan.to.market === 'spot' ? 'spot' : undefined
                  }
                }
              : o
          )
        }
  )
  await patchLocationBuild(buildId, {
    plan: { ...bp, input: binput as LocationPlan['input'], steps: bsteps, ami: plan.ami },
    made: {
      ...latest.made,
      resources: { ...latest.made.resources, instance: newId },
      instance_id: made.instance_id,
      fingerprint: made.fingerprint,
      token_sealed: made.token_sealed,
      enrol_code_sealed: made.enrol_code_sealed
    }
  })
  await markSpotRunning(buildId).catch(() => undefined)
  await auditMachine('hub-location-machine-repin', actor.id, id, {
    driver_id: plan.driver_id,
    instance: made.instance_id
  })
  // Done with the box: its own Apply now must not be held back by this row (reboot-live.ts).
  made.machine_done = true
  made.resources = { instance_new: newId }
  await save()
  await r.step('repin', 'done', `pinned ${made.fingerprint}`)
  await release()

  // 6. Every dedicated stack applied again, and waited for.
  await r.step('stacks', 'running')
  const reason = plan.recovery
    ? `New machine after a spot interruption (Retry machine #${id}).`
    : null
  const apply =
    deps.applyStack ??
    (async (envId: number, key: string, actorId: string | null, why: string | null) => {
      const { startStackApply } = await import('../promote-run.js')
      const s = await startStackApply(envId, {
        confirm: key,
        user: actorId ? { id: actorId } : null,
        ...(why ? { outsideWindow: { reason: why } } : {})
      })
      return s.deployId
    })
  const started: Array<{ label: string; deployId: number }> = []
  const refused: string[] = []
  for (const e of plan.environments.filter((x) => x.shared == null)) {
    try {
      const deployId = await apply(e.id, e.key, actor.id, reason)
      started.push({ label: `${e.app}/${e.key}`, deployId })
    } catch (err) {
      const c = (err as { code?: unknown }).code
      refused.push(`${e.app}/${e.key}${typeof c === 'string' ? ` (${c})` : ''}`)
    }
  }
  const statusOf = deps.deployStatus ?? defaultDeployStatus
  const deadline = hooks.now() + STACKS_DEADLINE_MS
  const outcome = new Map<number, string>()
  while (started.some((s) => !outcome.has(s.deployId))) {
    for (const s of started) {
      if (outcome.has(s.deployId)) continue
      const st = await statusOf(s.deployId).catch(() => null)
      if (st && DEPLOY_DONE.has(st)) outcome.set(s.deployId, st)
    }
    if (!started.some((s) => !outcome.has(s.deployId))) break
    if (hooks.now() >= deadline) break
    await hooks.sleep(hooks.pollMs)
  }
  const failed = started
    .filter((s) => outcome.get(s.deployId) !== 'success')
    .map((s) => `${s.label} (#${s.deployId} ${outcome.get(s.deployId) ?? 'still running'})`)
  const sharedNote = plan.shared_deployments.length
    ? ` Redeploy the shared deployment${plan.shared_deployments.length === 1 ? '' : 's'} ${plan.shared_deployments.join(', ')} from its page.`
    : ''
  const bad = [...refused, ...failed]
  await r.step(
    'stacks',
    bad.length ? 'failed' : started.length ? 'done' : 'skipped',
    `${
      started.length
        ? `Applied: ${
            started
              .filter((s) => outcome.get(s.deployId) === 'success')
              .map((s) => s.label)
              .join(', ') || 'none'
          }.`
        : 'No dedicated stacks.'
    }${bad.length ? ` Not applied: ${bad.join(', ')} — press Apply now on them.` : ''}${sharedNote}`.slice(
      0,
      500
    )
  )
  if (bad.length)
    return r.finish(
      'failed',
      'STACKS_FAILED',
      `The new machine runs, but these stacks are not back: ${bad.join(', ')}. Press Apply now on them.${sharedNote}`
    )
  return r.finish('ready', null, sharedNote ? sharedNote.trim() : null)
}
