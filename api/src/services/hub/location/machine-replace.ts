// Hub deploy location (AWS): Retry machine — a NEW machine for the location (Hub program 2,
// loccost). The way back after a spot interruption AWS does not end, and the way to switch a
// location between spot and on demand, or to another CPU kind (Graviton).
//
//   plan   the new type and market (default: as now), the latest Amazon Linux image for its CPU,
//          what is lost (anything kept only on the old machine: the bundled PostgreSQL databases,
//          the bundled Redis, files on the machine's own disk), the environments, who is told,
//          the window, the price now and after (and the spot saving), and what refuses it —
//          machine-run.ts's refusals, SPOT_PRODUCTION (a spot machine for a location that
//          carries production), IMAGES_NOT_RELEASED. While the spot watch says the machine is
//          INTERRUPTED (its apps are already down) the window, freezes, open incidents and a
//          suspension do not hold it back: this is the recovery.
//   start  typed confirm (the location key), re-plan (STALE_PLAN), the machine's agent lock, a
//          `machine_replace` row with a fresh one-time enrol code and agent token (sealed).
//   run    notify → banner → machine (one ordinary shared change, for the person who started it:
//          the new instance, made from the build's own boot script with the new enrol hash, the
//          elastic IP moved to it and, in load balancer mode, the target group) → retire (the old
//          instance: its spot request cancelled, terminated; also a machine an earlier try made
//          and never finished) → wait → pin → enrol (the build's own steps, steps.ts: the NEW
//          machine is a new identity and is pinned and enrolled exactly like a build's) → repin
//          (the driver's pinned certificate and token, the suspension lifted; the build's record
//          follows the new machine) → the row is ready, the lock released → stacks (Apply now on
//          every dedicated environment on it; shared deployments are listed for their own
//          redeploy) → banner_clear.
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
  type LocationPlan,
  type LocationPlanDeps,
  type LocationPlanOp,
  resolveStepRefs
} from './plan.js'
import { onDemandMonthlyCents } from './rightsize.js'
import type { TargetKind } from './rightsize-math.js'
import { type LocationDeps, resolveLocationDeps } from './run.js'
import { planIsSpot } from './spot.js'
import { type SpotSaving, spotSavingOf } from './spot-price.js'
import { markSpotRunning, readSpotRow } from './spot-watch.js'
import { LOCATION_STEPS, type LocationStepContext } from './steps.js'
import {
  insertLocationBuild,
  listLocationBuilds,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationMade } from './types.js'

export const REPLACE_STEPS = [
  'notify',
  'banner',
  'machine',
  'retire',
  'wait',
  'pin',
  'enrol',
  'repin',
  'stacks',
  'banner_clear'
] as const

/** A new machine boots, installs Docker and the agent, and is enrolled: about this long. */
export const REPLACE_DOWNTIME = { min_minutes: 8, max_minutes: 20 } as const

const EC2_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/

/** Blockers a recovery from an interruption does not wait for (the apps are already down). */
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
  /** The spot watch said the machine is interrupted: a recovery (see RECOVERY_SKIPS). */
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
  /** Apply now on one environment (default: promote-run.ts startStackApply). */
  applyStack?: (
    envId: number,
    key: string,
    actorId: string | null,
    reason: string | null
  ) => Promise<number>
  unreleasedImages?: (refs: readonly string[]) => string[]
  /** The resource a change's first create made (default: read from the change row). */
  createdBy?: (changeId: number) => Promise<number | null>
}

const inputOf = (b: LocationBuildRow) =>
  ((b.plan as { input?: Record<string, unknown> } | null)?.input ?? {}) as Record<string, unknown>

const machineStepOf = (b: LocationBuildRow) =>
  ((b.plan as LocationPlan | null)?.steps ?? []).find((s) => s.key === 'machine')

/** Environments on the machine whose database is the bundled PostgreSQL there. */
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
    const made = r.made.resources.instance
    if (made && made !== current) {
      const row = await readResource(Number(made))
      if (row && !row.deleted_at) out.push(Number(made))
    }
  }
  return out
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
  const spotRow = await readSpotRow(build.id).catch(() => null)
  const recovery = spotRow?.state === 'interrupted'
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
  const agentImage = LOCATION_AGENT_IMAGES[String(input.agent_version ?? LOCATION_AGENT_VERSION)]
  const unreleased = (deps.unreleasedImages ?? unreleasedLocationImages)(
    agentImage ? [agentImage] : []
  )
  if (!agentImage || unreleased.length)
    blockers.push({
      code: 'IMAGES_NOT_RELEASED',
      message:
        'This Hub release has no published agent image for this location yet, so a new machine could not start its agent. Update the Hub first.'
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
  return {
    ...frame,
    blockers,
    from: { instance_type: fromType, market: fromMarket },
    to: { instance_type: toType, market: toMarket },
    ami,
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
      'The location changed since this plan was made; plan again.'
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
      token_sealed: sealSecret(randomBytes(32).toString('base64url')) as string,
      elastic_ip: build.made.elastic_ip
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
  let released = false
  const release = async () => {
    if (released) return
    released = true
    hb.stop()
    await locks.release(lockKey, token)
  }
  const done = runReplace(id, buildId, plan, actor, hooks, hb, release, deps)
    .catch(async (err) => {
      await patchLocationBuild(id, {
        status: 'failed',
        error_code: 'HUB_ERROR',
        error_text: `The Hub stopped the machine replacement: ${(err as Error)?.name ?? 'error'}. Check the location.`
      }).catch(() => undefined)
    })
    .finally(release)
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
  const { build } = await machineLocation(buildId)
  const carried = deps.carried ?? runCarriedChange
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
      message: `Deploy location ${plan.location.name} runs on a new ${plan.to.instance_type} (${plan.to.market === 'spot' ? 'spot' : 'on demand'}). Its stacks are being applied again.`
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

  // 1. The new machine, from the build's own boot script with this run's enrol hash.
  await r.step('machine', 'running')
  const step = machineStepOf(build)
  const code = openSecret(made.enrol_code_sealed ?? null)
  if (!step || !code) return fail('machine', 'ENROL_CODE_MISSING', 'The run lost its enrol code.')
  const enrolHash = createHash('sha256').update(code, 'utf8').digest('hex')
  const boxOp = step.ops.find((o) => o.type === 'aws.ec2_instance' && o.action === 'create') as
    | LocationPlanOp
    | undefined
  if (!boxOp) return fail('machine', 'NOT_A_LOCATION', 'The build has no machine to copy.')
  let resolved: PlanRequestOp
  try {
    ;[resolved] = resolveStepRefs([boxOp], { resources: build.made.resources, enrolHash })
  } catch (e) {
    return fail('machine', 'MACHINE_INCOMPLETE', (e as Error).message)
  }
  const fields = { ...(resolved.fields ?? {}) } as Record<string, unknown>
  fields.instance_type = plan.to.instance_type
  fields.image_id = plan.ami
  if (plan.to.market === 'spot') fields.market = 'spot'
  else delete fields.market
  const ops: PlanRequestOp[] = [
    { action: 'create', type: 'aws.ec2_instance', fields },
    {
      action: 'update',
      resourceId: Number(build.made.resources.elastic_ip),
      fields: { instance: { resourceId: -1 } }
    }
  ]
  if (build.made.resources.target_group)
    ops.push({
      action: 'update',
      resourceId: Number(build.made.resources.target_group),
      fields: { targets: [{ resourceId: -1 }] }
    })
  const out = await carried({
    req: { connectionId: build.connection_id, scope: 'shared', ops },
    actor,
    origin: null,
    confirmed: true,
    onPlanned: async (changeId) => {
      made.change_ids.machine = changeId
      await save()
    },
    now: hooks.now,
    sleep: hooks.sleep,
    deadlineMs: 30 * 60_000
  })
  // What the change made, even when it ended badly: a later run retires a half-made machine.
  const newId = out.changeId ? await (deps.createdBy ?? createdBy)(out.changeId) : null
  if (newId) {
    made.resources.instance = newId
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
  await r.step('machine', 'done', `change #${out.changeId}`)

  // 2. The old machine (and any an earlier try left), spot request first.
  await r.step('retire', 'running')
  const old = [
    Number(build.made.resources.instance),
    ...(((plan as unknown as { leftovers?: number[] }).leftovers ?? []) as number[])
  ]
  const retire: PlanRequestOp[] = []
  for (const rid of [...new Set(old)].filter((x) => x !== newId)) {
    const rr = await readResource(rid)
    if (rr && !rr.deleted_at) retire.push({ action: 'delete', resourceId: rid })
  }
  if (retire.length) {
    const gone = await carried({
      req: { connectionId: build.connection_id, scope: 'shared', ops: retire },
      actor,
      origin: null,
      confirmed: true,
      onPlanned: async (changeId) => {
        made.change_ids.retire = changeId
        await save()
      },
      now: hooks.now,
      sleep: hooks.sleep,
      deadlineMs: 30 * 60_000
    })
    // The new machine already carries the address: a retire that failed leaves the old one
    // billing, said on the row and in the end notice, and the run goes on.
    await r.step(
      'retire',
      gone.status === 'applied' ? 'done' : 'failed',
      gone.status === 'applied'
        ? `change #${gone.changeId}`
        : `change #${gone.changeId} did not apply: the old machine still bills; delete it in the Hub`
    )
  } else await r.step('retire', 'skipped', 'the old machine is already gone')

  // 3. wait → pin → enrol: the build's own steps, on the new machine.
  const ctrl = new AbortController()
  const ctx: LocationStepContext = {
    buildId: id,
    plan: build.plan as LocationPlan,
    made: {
      ...made,
      resources: { ...build.made.resources, instance: newId },
      elastic_ip: build.made.elastic_ip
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
        `${(e as Error).message} The new machine is ${made.instance_id}; Retry machine again, or remove the location.`
      )
    }
    await hb.beat()
  }

  // 4. The driver pins the new machine; the build's record follows it.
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
  const fresh = (await readLocationBuild(buildId)) as LocationBuildRow
  const bp = (fresh.plan ?? {}) as LocationPlan & Record<string, unknown>
  const binput = { ...(bp.input ?? {}) } as Record<string, unknown>
  binput.instance_type = plan.to.instance_type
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
                    ...(plan.to.market === 'spot' ? { market: 'spot' } : { market: undefined })
                  }
                }
              : o
          )
        }
  )
  await patchLocationBuild(buildId, {
    plan: { ...bp, input: binput as LocationPlan['input'], steps: bsteps, ami: plan.ami },
    made: {
      ...fresh.made,
      resources: { ...fresh.made.resources, instance: newId },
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
  await r.step('repin', 'done', `pinned ${made.fingerprint}`)

  // 5. The machine is done: the lock goes (Apply now writes to the agent), then every dedicated
  //    stack is applied again; shared deployments are listed.
  await release()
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
  const started: string[] = []
  const refused: string[] = []
  for (const e of plan.environments.filter((x) => x.shared == null)) {
    try {
      const deployId = await apply(e.id, e.key, actor.id, reason)
      started.push(`${e.app}/${e.key} (#${deployId})`)
    } catch (err) {
      const c = (err as { code?: unknown }).code
      refused.push(`${e.app}/${e.key}${typeof c === 'string' ? ` (${c})` : ''}`)
    }
  }
  const sharedNote = plan.shared_deployments.length
    ? ` Redeploy the shared deployment${plan.shared_deployments.length === 1 ? '' : 's'} ${plan.shared_deployments.join(', ')} from its page.`
    : ''
  await r.step(
    'stacks',
    refused.length
      ? 'failed'
      : started.length || plan.shared_deployments.length
        ? 'done'
        : 'skipped',
    `${started.length ? `Apply now started: ${started.join(', ')}.` : 'No dedicated stacks.'}${refused.length ? ` Not started: ${refused.join(', ')} — press Apply now on them.` : ''}${sharedNote}`.slice(
      0,
      500
    )
  )
  return r.finish(
    'ready',
    refused.length ? 'STACKS_NOT_STARTED' : null,
    refused.length
      ? `The new machine runs, but Apply now did not start on ${refused.join(', ')}: press Apply now on them.${sharedNote}`
      : sharedNote
        ? sharedNote.trim()
        : null
  )
}
