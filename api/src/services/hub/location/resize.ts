// Hub deploy location (AWS): a type change of the location's machine or of its shared RDS
// (Hub program 2, loccost: "Apply" on a right-size suggestion, or a type picked by hand).
//
//   plan   from → to, the downtime (machine: stop → modify → start, 3–6 minutes; database: RDS
//          modifies in place, 5–15 minutes), the environments and apps, who is told, the window,
//          smoke suites, the price now and after, and what refuses it: everything machine-run.ts
//          judges (ONLY inside the window, never during a freeze or an open incident), plus
//          SPOT_TYPE_FIXED (AWS cannot change a spot instance's type: Retry machine with the new
//          type), BAD_TYPE (another CPU kind needs a new machine: Retry machine), SAME_MACHINE,
//          NO_DATABASE. `plan_hash` covers the target, both types and the environments.
//   start  re-plans (STALE_PLAN), refuses the first blocker, takes the machine's agent lock,
//          records a `resize` row, runs in the background.
//   run    notify → banner → resize (one ordinary shared change through the change engine, for
//          the person who started it: instance_type / instance_class; the EC2 adapter stops,
//          modifies and starts the box) → wait (machine: the agent answers over the SAME pinned
//          certificate; another one suspends the location, AGENT_FINGERPRINT_CHANGED) → stacks
//          → smoke → banner_clear. Once the change applied, the build's plan input follows the
//          new type (what the location page, right-sizing and a later Retry machine read).
import { defaultKeyedLock } from '../create/store.js'
import { AgentError, agentHealth } from '../docker/agent-client.js'
import type { DockerDriverRow } from '../drivers.js'
import type { HubActor } from '../providers/engine/contract.js'
import {
  type CarriedOutcome,
  type CarriedRun,
  hubActorForUser,
  runCarriedChange
} from '../providers/hooks/carried.js'
import { type InstanceSeen, readInstanceLive } from './machine-facts.js'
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
import { archOf, isNitroType } from './plan.js'
import { healthyStacks, suspend } from './reboot.js'
import { onDemandMonthlyCents } from './rightsize.js'
import { shapeOf, type TargetKind } from './rightsize-math.js'
import { planIsSpot } from './spot.js'
import {
  insertLocationBuild,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow } from './types.js'

export const RESIZE_STEPS = [
  'notify',
  'banner',
  'resize',
  'wait',
  'stacks',
  'smoke',
  'banner_clear'
] as const

export const RESIZE_DOWNTIME = {
  machine: { min_minutes: 3, max_minutes: 6 },
  database: { min_minutes: 5, max_minutes: 15 }
} as const

const EC2_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/
const RDS_CLASS = /^db\.[a-z0-9]+\.[a-z0-9]+$/

export interface ResizePlan extends MachineFrame {
  target: TargetKind
  /** The machine is stopped at its new type already: the run only starts it. */
  start_only: boolean
  resource_id: number
  from_type: string
  to_type: string
  downtime: { min_minutes: number; max_minutes: number }
  monthly_cents_now: number | null
  monthly_cents_after: number | null
  /** The vCPUs and memory of both types, when the Hub knows them. */
  shape_now: { vcpu: number; memory_mb: number } | null
  shape_after: { vcpu: number; memory_mb: number } | null
  /** The stacks healthy before (the run judges only these afterwards). */
  stacks_before: string[] | null
  plan_hash: string
}

export interface ResizeDeps extends MachineDeps, Partial<MachineRunHooks> {
  price?: (kind: TargetKind, type: string, build: LocationBuildRow) => Promise<number | null>
  carried?: (run: CarriedRun) => Promise<CarriedOutcome>
  health?: typeof agentHealth
  actorFor?: (userId: string | null) => Promise<HubActor | null>
  heartbeatMs?: number
  bootTimeoutMs?: number
  stacksTimeoutMs?: number
  /** The box as AWS has it now, by instance id (null = gone). */
  readInstance?: (
    connectionId: number,
    region: string,
    externalId: string
  ) => Promise<InstanceSeen | null>
  /** The stacks healthy now (default: the agent, as reboots read them). */
  healthyStacks?: (driver: DockerDriverRow) => Promise<string[] | null>
}

const inputOf = (b: LocationBuildRow) =>
  ((b.plan as { input?: Record<string, unknown> } | null)?.input ?? {}) as Record<string, unknown>

/** The current type of the target and its resource row, or null when there is no such target. */
function targetOf(
  build: LocationBuildRow,
  target: TargetKind
): { type: string; resourceId: number } | null {
  const input = inputOf(build)
  if (target === 'machine') {
    const id = build.made.resources.instance
    const t = input.instance_type
    return id && typeof t === 'string' ? { type: t, resourceId: Number(id) } : null
  }
  const d = input.shared_database as Record<string, unknown> | null | undefined
  const id = build.made.resources.rds_instance
  if (!d || d.provider === 'neon' || !id || typeof d.instance_class !== 'string') return null
  return { type: d.instance_class, resourceId: Number(id) }
}

export async function planResize(
  buildId: number,
  raw: { target?: unknown; to_type?: unknown },
  deps: ResizeDeps = {}
): Promise<ResizePlan> {
  const target: TargetKind = raw.target === 'database' ? 'database' : 'machine'
  const to = typeof raw.to_type === 'string' ? raw.to_type.trim().toLowerCase() : ''
  const { build, driver } = await machineLocation(buildId)
  const t = targetOf(build, target)
  if (!t)
    throw new MachineRunError(
      'NO_DATABASE',
      409,
      target === 'database'
        ? 'This location has no shared RDS database to resize.'
        : 'This location has no machine on record yet.'
    )
  if (!(target === 'machine' ? EC2_TYPE : RDS_CLASS).test(to))
    throw new MachineRunError(
      'BAD_TYPE',
      400,
      target === 'machine'
        ? `"${to}" is not an EC2 instance type.`
        : `"${to}" is not an RDS instance class.`
    )
  // The same type is a plan only to START a machine a resize left stopped (the way back from a
  // type change whose start failed): the change then only sets it running.
  let startOnly = false
  if (to === t.type) {
    const seen =
      target === 'machine' && build.made.instance_id
        ? await (deps.readInstance ?? readInstanceLive)(
            build.connection_id,
            String(inputOf(build).region ?? ''),
            build.made.instance_id
          ).catch(() => null)
        : null
    if (!seen || !['stopped', 'stopping'].includes(seen.status.toLowerCase()))
      throw new MachineRunError('SAME_MACHINE', 409, `It already runs ${to}.`)
    startOnly = true
  }
  const frame = await machineFrame(build, driver, deps)
  const blockers: MachineBlocker[] = [...frame.blockers]
  if (target === 'machine') {
    if (planIsSpot(build.plan))
      blockers.unshift({
        code: 'SPOT_TYPE_FIXED',
        message:
          'AWS cannot change the type of a spot machine. Use Retry machine with the new type instead (a new machine).'
      })
    if (archOf(to) !== archOf(t.type))
      blockers.unshift({
        code: 'BAD_TYPE',
        message: `${to} is another kind of CPU (${archOf(to) === 'arm64' ? 'Arm' : 'x86'}) than ${t.type}: it needs a new machine. Use Retry machine with ${to}.`
      })
    else if (!isNitroType(to))
      blockers.unshift({
        code: 'BAD_TYPE',
        message: `${to} is an older (Xen) instance type the Hub cannot watch; pick a current type.`
      })
  }
  const price = (type: string) =>
    (deps.price
      ? deps.price(target, type, build)
      : onDemandMonthlyCents(target, type, build, {
          id: '',
          isAdmin: true,
          via: 'session'
        })
    ).catch(() => null)
  const plan_hash = machinePlanHash(frame, {
    kind: 'resize',
    start_only: startOnly,
    target,
    resource: t.resourceId,
    from: t.type,
    to
  })
  return {
    ...frame,
    blockers,
    target,
    start_only: startOnly,
    resource_id: t.resourceId,
    from_type: t.type,
    to_type: to,
    downtime: RESIZE_DOWNTIME[target],
    monthly_cents_now: await price(t.type),
    monthly_cents_after: await price(to),
    shape_now: shapeOf(target, t.type),
    shape_after: shapeOf(target, to),
    stacks_before: blockers.length
      ? null
      : await (deps.healthyStacks ?? ((d) => healthyStacks(d, {})))(driver).catch(() => null),
    plan_hash
  }
}

export interface StartedResize {
  id: number
  done: Promise<void>
}

/** Starts a planned resize (re-planned; the first blocker refuses; never outside the window). */
export async function startResize(
  buildId: number,
  raw: { target?: unknown; to_type?: unknown },
  planHash: string,
  actorId: string | null,
  deps: ResizeDeps = {}
): Promise<StartedResize> {
  if (!/^[0-9a-f]{64}$/.test(planHash))
    throw new MachineRunError('STALE_PLAN', 409, 'That is not a plan hash; plan again.')
  const plan = await planResize(buildId, raw, deps)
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
      'Only a Hub administrator changes a location machine.'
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
    id = await insertLocationBuild({
      key: `${build.key.slice(0, 40)}-resize-${Date.now()}`,
      connection_id: build.connection_id,
      kind: 'resize',
      driver_id: plan.driver_id,
      status: 'running',
      plan: { ...plan, build_id: buildId },
      plan_hash: planHash,
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: RESIZE_STEPS.map((key) => ({ key, status: 'pending', at: null, note: null })),
      created_by: actorId,
      heartbeat_at: new Date()
    })
  } catch (err) {
    await locks.release(lockKey, token)
    throw err
  }
  await auditMachine('hub-location-resize-start', actorId, id, {
    build_id: buildId,
    target: plan.target,
    from: plan.from_type,
    to: plan.to_type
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
  const done = runResize(id, buildId, plan, actor, hooks, hb, deps)
    .catch(async (err) => {
      await patchLocationBuild(id, {
        status: 'failed',
        error_code: 'HUB_ERROR',
        error_text: `The Hub stopped the resize: ${(err as Error)?.name ?? 'error'}. Check the machine.`
      }).catch(() => undefined)
    })
    .finally(async () => {
      hb.stop()
      await locks.release(lockKey, token)
    })
  return { id, done }
}

/** The build's plan input follows the applied type (machine: instance_type; RDS: its class). */
async function followType(buildId: number, target: TargetKind, to: string): Promise<void> {
  const build = await readLocationBuild(buildId)
  if (!build) return
  const plan = (build.plan ?? {}) as Record<string, unknown>
  const input = { ...((plan.input ?? {}) as Record<string, unknown>) }
  if (target === 'machine') input.instance_type = to
  else input.shared_database = { ...((input.shared_database ?? {}) as object), instance_class: to }
  await patchLocationBuild(buildId, { plan: { ...plan, input } })
}

async function runResize(
  id: number,
  buildId: number,
  plan: ResizePlan,
  actor: HubActor,
  hooks: MachineRunHooks,
  hb: { beat: () => Promise<boolean>; lost: () => boolean },
  deps: ResizeDeps
): Promise<void> {
  const { driver, build } = await machineLocation(buildId)
  const what = plan.target === 'machine' ? 'machine' : 'shared database'
  const r = machineRunner({
    id,
    frame: plan,
    actor: actor.id,
    steps: [...RESIZE_STEPS],
    hooks,
    auditPrefix: 'hub-location-resize',
    sourceLabel: 'location-resize',
    doneWords: {
      subject: `Deploy location ${plan.location.name} now runs ${plan.to_type}`,
      message: `The ${what} of deploy location ${plan.location.name} changed from ${plan.from_type} to ${plan.to_type} and its apps are running again.`
    },
    failSubject: `Resizing deploy location ${plan.location.name} needs a look`
  })
  const apps = plan.apps.length ? plan.apps.map((a) => a.key).join(', ') : 'no apps'

  await r.tell(
    `Deploy location ${plan.location.name} restarts to change its size`,
    `The ${what} of deploy location ${plan.location.name} changes from ${plan.from_type} to ${plan.to_type} now. Apps on it (${apps}) are unavailable for about ${plan.downtime.min_minutes}–${plan.downtime.max_minutes} minutes.`,
    false
  )
  await r.step('notify', 'done')
  await r.banner(
    `Planned maintenance: this app restarts in the next few minutes and is unavailable for about ${plan.downtime.min_minutes}–${plan.downtime.max_minutes} minutes.`
  )

  // The type change: one carried change with the location origin on this row, whose only part is
  // the machine (or the RDS server): the location gate allows nothing else. A machine's change
  // also asks it to be RUNNING, so a retried change (a stop that timed out, a start that failed)
  // always ends with the box started.
  await r.step('resize', 'running')
  const role = plan.target === 'machine' ? 'instance' : 'rds_instance'
  await patchLocationBuild(id, {
    made: { resources: { [role]: plan.resource_id }, adopted: [], change_ids: {} }
  })
  const out = await (deps.carried ?? runCarriedChange)({
    req: {
      connectionId: build.connection_id,
      scope: 'shared',
      ops: [
        {
          action: 'update',
          resourceId: plan.resource_id,
          fields:
            plan.target === 'machine'
              ? { instance_type: plan.to_type, running: true }
              : { instance_class: plan.to_type }
        }
      ]
    },
    actor,
    origin: { kind: 'location', buildId: id },
    confirmed: true,
    onPlanned: async (changeId) => {
      await patchLocationBuild(id, {
        made: {
          resources: { [role]: plan.resource_id },
          adopted: [],
          change_ids: { resize: changeId }
        }
      })
    },
    now: hooks.now,
    sleep: hooks.sleep,
    deadlineMs: 60 * 60_000
  })
  if (out.status !== 'applied') {
    await r.step('resize', 'failed', `change #${out.changeId}`)
    return r.finish(
      out.status === 'interrupted' ? 'interrupted' : 'failed',
      'code' in out ? out.code : 'APPROVAL_PENDING',
      'message' in out
        ? `Resource change #${out.changeId} did not apply: ${out.message}`
        : `Resource change #${out.changeId} waits for an approval.`
    )
  }
  await followType(buildId, plan.target, plan.to_type)
  await r.step('resize', 'done', `change #${out.changeId}`)

  // The box answers again over the SAME pinned certificate (the pin is checked on every call).
  if (plan.target === 'machine') {
    await r.step('wait', 'running')
    // A box the change left stopped never answers: say so at once, with the way back.
    const seen = build.made.instance_id
      ? await (deps.readInstance ?? readInstanceLive)(
          build.connection_id,
          String(inputOf(build).region ?? ''),
          build.made.instance_id
        ).catch(() => null)
      : null
    if (seen && ['stopped', 'stopping'].includes(seen.status.toLowerCase())) {
      await r.step('wait', 'failed', 'stopped')
      return r.finish(
        'failed',
        'MACHINE_STOPPED',
        `The machine is stopped at ${plan.to_type}. Start it: plan the resize to ${plan.to_type} again (it only starts the machine), or set Running on its instance in the Hub.`
      )
    }
    const health = deps.health ?? agentHealth
    const deadline = hooks.now() + (deps.bootTimeoutMs ?? 15 * 60_000)
    for (;;) {
      try {
        await health(driver)
        break
      } catch (err) {
        if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
          await suspend(plan.driver_id)
          await r.step('wait', 'failed')
          return r.finish(
            'failed',
            'AGENT_FINGERPRINT_CHANGED',
            'The machine came back with a certificate the Hub did not pin. The location is suspended until someone has checked it.'
          )
        }
      }
      if (hooks.now() >= deadline) {
        await r.step('wait', 'failed')
        return r.finish(
          'failed',
          'RESIZE_TIMEOUT',
          'The machine did not answer within 15 minutes of its type change. Check it in the AWS console.'
        )
      }
      if (!(await hb.beat())) {
        await r.step('wait', 'failed', 'lock lost')
        return r.finish('interrupted', 'LOCK_LOST', 'The resize lost its lock; check the machine.')
      }
      await hooks.sleep(hooks.pollMs)
    }
    await r.step('wait', 'done', 'the agent answers with the pinned certificate')
  } else await r.step('wait', 'skipped', 'a database keeps its address')

  await r.step('stacks', 'running')
  const unhealthy = await r.stacks(
    driver,
    plan.stacks_before,
    deps.stacksTimeoutMs ?? 10 * 60_000,
    hb.beat
  )
  if (unhealthy === 'lock_lost') {
    await r.step('stacks', 'failed', 'lock lost')
    return r.finish('interrupted', 'LOCK_LOST', 'The resize lost its lock; check the stacks.')
  }
  if (unhealthy.length) {
    await r.step('stacks', 'failed', unhealthy.join(', ').slice(0, 200))
    return r.finish(
      'failed',
      'STACKS_UNHEALTHY',
      `The ${what} now runs ${plan.to_type}, but these stacks did not come up within 10 minutes: ${unhealthy.join(', ')}.`
    )
  }
  await r.step('stacks', 'done')

  const smoke = await r.smoke(hb.beat)
  if (smoke === 'lock_lost') {
    await r.step('smoke', 'failed', 'lock lost')
    return r.finish('interrupted', 'LOCK_LOST', 'The resize lost its lock; check the apps.')
  }
  if (smoke === null) await r.step('smoke', 'skipped', 'no smoke checks on these environments')
  else if (smoke.length) {
    await r.step('smoke', 'failed', smoke.join(', ').slice(0, 200))
    return r.finish(
      'failed',
      'SMOKE_FAILED',
      `The ${what} now runs ${plan.to_type}, but smoke checks failed on ${smoke.join(', ')}.`
    )
  } else await r.step('smoke', 'done')
  if (hb.lost())
    return r.finish('interrupted', 'LOCK_LOST', 'The resize lost its lock; check the apps.')
  await auditMachine('hub-location-resize-applied', actor.id, id, { to: plan.to_type })
  return r.finish('ready', null, null)
}
