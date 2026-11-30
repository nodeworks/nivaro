// Hub deploy location (AWS): what a run that stops or replaces the location's machine shares
// (Hub program 2, loccost: a resize, resize.ts, and Retry machine, machine-replace.ts). Both are
// judged like a reboot (reboot.ts, whose helpers this reuses): the environments and apps on the
// machine, who is told, the window (the location's own maintenance window when set, else every
// environment's deploy windows — judged as the `reboot` action), freezes and open incidents
// (never overridable), live runs on the machine, the suspension, another machine run.
//
// Unlike a reboot there is NO outside-window override: a resize or a new machine is never an
// emergency. One run per machine (the agent lock, shared with reboots and agent updates).
import { createHash } from 'node:crypto'
import { logActivity } from '../../activity.js'
import { agentListStacks, agentStack } from '../docker/agent-client.js'
import { type DockerDriverRow, getDriver } from '../drivers.js'
import type { BannerEnv } from '../incident/banner.js'
import { deliverHubNotice, hubAdminRecipients, hubEventRecipients } from '../notify-events.js'
import type { FreezeRefusal } from '../releases/freeze.js'
import {
  defaultBanner,
  defaultFreeze,
  defaultOpenIncidentApps,
  defaultSmoke,
  defaultWindows,
  environmentsOn,
  type RebootDeps,
  sharedIdsOn,
  stackHealthy
} from './reboot.js'
import { REBOOT_FRESH_MS, runsInProgressOn } from './reboot-live.js'
import {
  LOCATION_BUILDS,
  listLocationBuilds,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationStepState } from './types.js'
import { judgeUpkeepWindow, readUpkeep } from './upkeep.js'

export type MachineRunCode =
  | 'NOT_A_LOCATION'
  | 'STALE_PLAN'
  | 'ALREADY_RUNNING'
  | 'OUTSIDE_WINDOW'
  | 'WINDOW_INVALID'
  | 'FROZEN'
  | 'FREEZE_UNKNOWN'
  | 'INCIDENT_OPEN'
  | 'LOCATION_SUSPENDED'
  | 'RUN_IN_PROGRESS'
  | 'SPOT_TYPE_FIXED'
  | 'SPOT_PRODUCTION'
  | 'SAME_MACHINE'
  | 'BAD_TYPE'
  | 'NO_DATABASE'
  | 'CONFIRM_REQUIRED'
  | 'IMAGES_NOT_RELEASED'
  | 'NOT_AWS'

export class MachineRunError extends Error {
  constructor(
    readonly code: MachineRunCode,
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'MachineRunError'
  }
}

export interface MachineBlocker {
  code: MachineRunCode
  message: string
}

export interface MachineEnvironment {
  id: number
  key: string
  app_id: number
  app: string
  production: boolean
  shared: string | null
  smoke: boolean
}

export interface MachineFrame {
  location: { id: number; key: string; name: string }
  driver_id: number
  environments: MachineEnvironment[]
  apps: Array<{ id: number; key: string }>
  notify_people: number
  window: {
    source: 'location' | 'apps' | 'none'
    open: boolean
    words: string | null
    next_opening: string | null
    message: string | null
  }
  smoke_suites: number
  blockers: MachineBlocker[]
}

export type MachineDeps = Pick<
  RebootDeps,
  'freeze' | 'windows' | 'openIncidentApps' | 'runsInProgress' | 'now'
>

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export const nameOfBuild = (b: LocationBuildRow) =>
  String((b.plan as { input?: { name?: unknown } } | null)?.input?.name ?? b.key)

/** The location build and its Docker driver (NOT_A_LOCATION otherwise). */
export async function machineLocation(
  buildId: number
): Promise<{ build: LocationBuildRow; driver: DockerDriverRow }> {
  const build = await readLocationBuild(buildId)
  if (build?.kind !== 'build' || build.driver_id == null || build.status !== 'ready')
    throw new MachineRunError(
      'NOT_A_LOCATION',
      409,
      'This location is not ready: its machine can be changed once its build has finished.'
    )
  // Spot machines, resizing and Retry machine are built on EC2 (AWS-only for now).
  if ((build.plan as { input?: { provider?: unknown } } | null)?.input?.provider === 'azure')
    throw new MachineRunError(
      'NOT_AWS',
      409,
      'Resizing and new machines are for AWS deploy locations; this one runs on Azure.'
    )
  const driver = await getDriver(build.driver_id)
  if (driver?.kind !== 'docker')
    throw new MachineRunError('NOT_A_LOCATION', 409, 'This location has no Docker driver.')
  return { build, driver }
}

async function production(envId: number): Promise<boolean> {
  try {
    const { envPolicy } = await import('../owner-access.js')
    return (await envPolicy(envId))?.production ?? true
  } catch {
    return true
  }
}

/** A machine run (resize / replace / reboot) of this driver whose heartbeat is still fresh. */
function liveMachineRun(rows: LocationBuildRow[], driverId: number, now: number) {
  return rows.find(
    (r) =>
      ['reboot', 'resize', 'machine_replace'].includes(r.kind) &&
      r.driver_id === driverId &&
      r.status === 'running' &&
      now - (r.heartbeat_at ?? r.updated_at).getTime() <= REBOOT_FRESH_MS
  )
}

/** Everything a machine run's plan says about the location, and what refuses it. */
export async function machineFrame(
  build: LocationBuildRow,
  driver: DockerDriverRow,
  deps: MachineDeps = {}
): Promise<MachineFrame> {
  const now = (deps.now ?? Date.now)()
  const blockers: MachineBlocker[] = []
  const envRows = await environmentsOn(driver.id)
  const suiteIds = new Set<number>()
  if (envRows.length) {
    const { listSuites } = await import('../verify/smoke.js')
    for (const s of await listSuites(envRows.map((e) => e.id)).catch(() => []))
      if (s.enabled && s.checks.length) suiteIds.add(Number(s.environment_id))
  }
  const environments: MachineEnvironment[] = []
  for (const e of envRows)
    environments.push({
      id: e.id,
      key: e.key,
      app_id: e.app_id,
      app: e.app,
      production: await production(e.id),
      shared: e.shared,
      smoke: suiteIds.has(e.id)
    })
  const appMap = new Map<number, string>()
  for (const e of environments) appMap.set(e.app_id, e.app)
  const apps = [...appMap].map(([id, key]) => ({ id, key }))

  if (apps.length) {
    const frozen = await (deps.freeze ?? defaultFreeze)(apps.map((a) => a.id))
    if (frozen)
      blockers.push({
        code: frozen.code === 'FROZEN' ? 'FROZEN' : 'FREEZE_UNKNOWN',
        message: frozen.message
      })
  }
  const incidentApps = await (deps.openIncidentApps ?? defaultOpenIncidentApps)()
  if (incidentApps.has(-1))
    blockers.push({
      code: 'INCIDENT_OPEN',
      message: 'The Hub could not read its incidents; try again shortly.'
    })
  else {
    const hit = apps.filter((a) => incidentApps.has(a.id)).map((a) => a.key)
    if (hit.length)
      blockers.push({
        code: 'INCIDENT_OPEN',
        message: `An incident is open on ${hit.join(', ')}: the machine is not changed until it is resolved.`
      })
  }

  const upkeep = await readUpkeep(driver.id)
  const own = judgeUpkeepWindow(upkeep, now)
  let window: MachineFrame['window']
  if (own.own) {
    window = {
      source: 'location',
      open: own.open && !own.invalid,
      words: own.words,
      next_opening: own.next ? new Date(own.next.start).toISOString() : null,
      message: own.invalid
        ? `This location's maintenance window ${own.invalid}.`
        : own.open
          ? null
          : `Changes to this location's machine run inside its maintenance window (${own.words}). ${own.next ? `The next one opens ${utc(own.next.start)}.` : 'No window opens in the next 15 days.'}`
    }
    if (own.invalid) blockers.push({ code: 'WINDOW_INVALID', message: window.message as string })
  } else {
    let closed: FreezeRefusal | null = null
    for (const e of environments) {
      const r = await (deps.windows ?? defaultWindows)(e.app_id, e.id)
      if (r?.code === 'FREEZE_UNKNOWN') {
        blockers.push({ code: 'FREEZE_UNKNOWN', message: r.message })
        break
      }
      if (r && !closed) closed = r
    }
    window = {
      source: environments.length ? 'apps' : 'none',
      open: !closed,
      words: null,
      next_opening: closed?.next_opening ?? null,
      message: closed
        ? closed.message.replace(/ A rollback to an older version is always allowed\.$/, '')
        : null
    }
  }
  // Only inside the window: a resize or a new machine is never an emergency.
  if (!window.open && !blockers.some((b) => b.code === 'WINDOW_INVALID'))
    blockers.push({
      code: 'OUTSIDE_WINDOW',
      message: window.message ?? 'The window is closed.'
    })

  if (liveMachineRun(await listLocationBuilds(), driver.id, now))
    blockers.push({
      code: 'ALREADY_RUNNING',
      message: 'A reboot, resize or machine replacement of this location is already running.'
    })
  if ((driver.config as { suspended?: unknown }).suspended === true)
    blockers.push({
      code: 'LOCATION_SUSPENDED',
      message: 'This location is suspended: check the machine and lift the suspension first.'
    })
  const busy = await (deps.runsInProgress ?? runsInProgressOn)(
    environments.map((e) => e.id),
    await sharedIdsOn(driver.id)
  )
  if (busy.length)
    blockers.push({
      code: 'RUN_IN_PROGRESS',
      message: `Something is changing an app on this machine right now: ${busy.join('; ')}. Try again once it has finished.`
    })

  const people = new Set<string>()
  try {
    for (const id of await hubAdminRecipients()) people.add(id.toUpperCase())
    for (const a of apps)
      for (const id of await hubEventRecipients(a.id)) people.add(id.toUpperCase())
  } catch {
    // Counted for the plan only; the run tells whoever it can.
  }
  return {
    location: { id: build.id, key: build.key, name: nameOfBuild(build) },
    driver_id: driver.id,
    environments,
    apps,
    notify_people: people.size,
    window,
    smoke_suites: suiteIds.size,
    blockers
  }
}

/** The plan hash of a machine run: its own facts plus the environments it touches. */
export function machinePlanHash(frame: MachineFrame, facts: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        driver: frame.driver_id,
        envs: frame.environments.map((e) => e.id),
        ...facts
      })
    )
    .digest('hex')
}

/** Everyone a machine run tells: the Hub administrators and the owners of each app on it. */
export async function machinePeople(apps: Array<{ id: number }>): Promise<string[]> {
  const out = new Set<string>()
  for (const id of await hubAdminRecipients().catch(() => [] as string[])) out.add(id)
  for (const a of apps)
    for (const id of await hubEventRecipients(a.id).catch(() => [] as string[])) out.add(id)
  return [...out]
}

/** The environments a banner goes to (BannerEnv needs the link facts). */
export async function bannerEnvs(envIds: number[]): Promise<BannerEnv[]> {
  if (!envIds.length) return []
  const { db } = await import('../../../db/index.js')
  const rows = (await db('nivaro_hub_environments')
    .whereIn('id', envIds)
    .select('id', 'app_id', 'base_url', 'hub_token', 'placement_id')) as Array<
    Record<string, unknown>
  >
  return rows.map((r) => ({
    id: Number(r.id),
    app_id: Number(r.app_id),
    base_url: String(r.base_url ?? ''),
    hub_token: r.hub_token == null ? null : String(r.hub_token),
    placement_id: r.placement_id == null ? null : Number(r.placement_id)
  }))
}

export async function auditMachine(
  action: string,
  actor: string | null,
  id: number,
  extra: Record<string, unknown>
): Promise<void> {
  await logActivity({
    action,
    user: actor,
    collection: LOCATION_BUILDS,
    item: String(id),
    origin: actor ? 'person' : 'machine',
    comment: JSON.stringify(extra)
  }).catch(() => null)
}

// ── the run's frame (resize.ts, machine-replace.ts) ──

export interface MachineRunHooks {
  now: () => number
  sleep: (ms: number) => Promise<void>
  pollMs: number
  notify: typeof deliverHubNotice
  banner: NonNullable<RebootDeps['banner']>
  smoke: NonNullable<RebootDeps['smoke']>
  listStacks: typeof agentListStacks
  stack: typeof agentStack
}

export function machineHooks(deps: Partial<MachineRunHooks> = {}): MachineRunHooks {
  return {
    now: deps.now ?? Date.now,
    sleep:
      deps.sleep ??
      ((ms) =>
        new Promise<void>((r) => {
          const t = setTimeout(r, ms)
          t.unref?.()
        })),
    pollMs: deps.pollMs ?? 10_000,
    notify: deps.notify ?? deliverHubNotice,
    banner: deps.banner ?? defaultBanner,
    smoke: deps.smoke ?? defaultSmoke,
    listStacks: deps.listStacks ?? agentListStacks,
    stack: deps.stack ?? agentStack
  }
}

/**
 * One machine run's bookkeeping: its steps on the row, the people, the banner on every
 * environment, the stack and smoke checks, and the end (banner down, row closed, audited, people
 * told).
 */
export function machineRunner(o: {
  id: number
  frame: MachineFrame
  actor: string | null
  steps: string[]
  hooks: MachineRunHooks
  auditPrefix: string
  sourceLabel: string
  doneWords: { subject: string; message: string }
  failSubject: string
}) {
  const { hooks, frame } = o
  let steps: LocationStepState[] = o.steps.map((key) => ({
    key: key as LocationStepState['key'],
    status: 'pending',
    at: null,
    note: null
  }))
  const path = `/hub/drivers/aws/${frame.location.id}`
  const source = { kind: 'hub', label: o.sourceLabel, id: o.id }
  const why = 'You are a Hub administrator or an owner of an app on this deploy location.'
  let envs: BannerEnv[] = []
  let bannerShown = false
  // A banner id of its own: never an incident's (row ids) nor a reboot's (REBOOT_BANNER_BASE + id).
  const bannerId = MACHINE_BANNER_BASE + o.id

  const step = async (
    key: string,
    status: LocationStepState['status'],
    note: string | null = null
  ) => {
    steps = steps.map((s) =>
      s.key === key ? { ...s, status, at: new Date(hooks.now()).toISOString(), note } : s
    )
    await patchLocationBuild(o.id, { steps, heartbeat_at: new Date(hooks.now()) })
  }
  const tell = async (subject: string, message: string, urgent: boolean) =>
    hooks
      .notify(await machinePeople(frame.apps), { subject, message, path, urgent, source, why })
      .catch(() => 0)

  return {
    step,
    tell,
    async banner(text: string) {
      envs = await bannerEnvs(frame.environments.map((e) => e.id))
      if (!envs.length) return step('banner', 'skipped', 'no environments on this location')
      const results = await Promise.all(
        envs.map((e) =>
          hooks
            .banner(e, { text, tone: 'warn', incident_id: bannerId })
            .catch(() => 'failed' as const)
        )
      )
      bannerShown = true
      return step(
        'banner',
        'done',
        `shown on ${results.filter((r) => r === 'shown').length} of ${envs.length}`
      )
    },
    /** The stacks not healthy by the deadline ([] = all healthy), or 'lock_lost'. */
    async stacks(
      driver: DockerDriverRow,
      judged: string[] | null,
      timeoutMs: number,
      beat: () => Promise<boolean>
    ): Promise<string[] | 'lock_lost'> {
      const deadline = hooks.now() + timeoutMs
      for (;;) {
        const unhealthy: string[] = []
        try {
          const list = await hooks.listStacks(driver)
          for (const s of judged ? list.filter((x) => judged.includes(x.name)) : list)
            if (!stackHealthy(await hooks.stack(driver, s.name))) unhealthy.push(s.name)
        } catch {
          unhealthy.push('(the agent did not answer)')
        }
        if (!unhealthy.length || hooks.now() >= deadline) return unhealthy
        if (!(await beat())) return 'lock_lost'
        await hooks.sleep(hooks.pollMs)
      }
    },
    /** Smoke checks where an environment has them: the failed ones, 'lock_lost', or null (none). */
    async smoke(beat: () => Promise<boolean>): Promise<string[] | 'lock_lost' | null> {
      const withSuite = frame.environments.filter((e) => e.smoke)
      if (!withSuite.length) return null
      const failed: string[] = []
      for (const e of withSuite) {
        const status = (await beat())
          ? await hooks.smoke(e.id, o.id, o.actor, beat).catch(() => 'unverified')
          : 'lock_lost'
        if (status === 'lock_lost') return 'lock_lost'
        if (status === 'failed') failed.push(`${e.app}/${e.key}`)
      }
      return failed
    },
    async finish(
      status: 'ready' | 'failed' | 'interrupted',
      code: string | null,
      text: string | null
    ) {
      if (bannerShown) {
        const results = await Promise.all(
          envs.map((e) =>
            hooks.banner(e, { clear: true, incident_id: bannerId }).catch(() => 'failed' as const)
          )
        )
        await step(
          'banner_clear',
          'done',
          `cleared on ${results.filter((r) => r === 'cleared').length} of ${envs.length}`
        )
      } else if (o.steps.includes('banner_clear')) await step('banner_clear', 'skipped')
      await patchLocationBuild(o.id, {
        status,
        error_code: code,
        error_text: text ? text.slice(0, 500) : null,
        heartbeat_at: new Date(hooks.now())
      })
      await auditMachine(`${o.auditPrefix}-end`, o.actor, o.id, {
        driver_id: frame.driver_id,
        result: code ?? status
      })
      const ok = status === 'ready'
      await tell(
        ok ? o.doneWords.subject : o.failSubject,
        ok
          ? o.doneWords.message
          : `It did not finish cleanly: ${text ?? code ?? 'see the location page'}`,
        !ok
      )
    }
  }
}

/** Banner ids of machine runs: above every reboot's (REBOOT_BANNER_BASE + row id). */
export const MACHINE_BANNER_BASE = 1_500_000_000

/**
 * Closes resize / machine-replacement rows a dead Hub process left `running` (heartbeat older
 * than REBOOT_FRESH_MS and nobody holding the machine's agent lock): interrupted, their banner
 * taken down, the Hub administrators told. Run by the spot watch every 5 minutes. Answers how
 * many it closed.
 */
export async function closeStaleMachineRuns(
  o: {
    now?: number
    banner?: MachineRunHooks['banner']
    notify?: typeof deliverHubNotice
    locks?: {
      take(key: string): Promise<string | null>
      release(key: string, token: string): Promise<unknown>
    }
  } = {}
): Promise<number> {
  const now = o.now ?? Date.now()
  const { defaultKeyedLock } = await import('../create/store.js')
  const { locationAgentLockKey } = await import('./store.js')
  const locks = o.locks ?? defaultKeyedLock()
  let closed = 0
  for (const r of await listLocationBuilds()) {
    if (!['resize', 'machine_replace'].includes(r.kind) || r.status !== 'running') continue
    if (r.driver_id == null || now - (r.heartbeat_at ?? r.updated_at).getTime() <= REBOOT_FRESH_MS)
      continue
    const key = locationAgentLockKey(r.driver_id)
    const token = await locks.take(key)
    if (!token) continue
    try {
      await patchLocationBuild(r.id, {
        status: 'interrupted',
        error_code: 'INTERRUPTED',
        error_text:
          'The Hub stopped while this run changed the machine. Check the machine and its apps; plan again if it is still needed.',
        heartbeat_at: new Date(now)
      })
      const envIds = (
        ((r.plan ?? {}) as { environments?: Array<{ id: number }> }).environments ?? []
      )
        .map((e) => Number(e.id))
        .filter(Number.isInteger)
      const banner = o.banner ?? defaultBanner
      for (const e of await bannerEnvs(envIds))
        await banner(e, { clear: true, incident_id: MACHINE_BANNER_BASE + r.id }).catch(
          () => 'failed'
        )
      await auditMachine(
        `${r.kind === 'resize' ? 'hub-location-resize' : 'hub-location-machine'}-end`,
        r.created_by,
        r.id,
        { driver_id: r.driver_id, result: 'INTERRUPTED' }
      )
      const loc = (r.plan as { location?: { id?: number; name?: string } } | null)?.location
      await (o.notify ?? deliverHubNotice)(await hubAdminRecipients().catch(() => []), {
        subject: `A machine change of deploy location ${loc?.name ?? r.key} was interrupted`,
        message:
          'The Hub stopped while it was changing the machine. Check that the machine and its apps are back.',
        path: `/hub/drivers/aws/${loc?.id ?? r.id}`,
        urgent: true,
        source: { kind: 'hub', label: 'location-machine', id: r.id },
        why: 'You are a Hub administrator.'
      }).catch(() => 0)
      closed++
    } finally {
      await locks.release(key, token)
    }
  }
  return closed
}

/**
 * The agent lock of the machine and the row's heartbeat, renewed every `everyMs` in the
 * background for the whole run (as reboots do). `beat()` renews now; false once the lock is lost.
 */
export function machineHeartbeat(o: {
  id: number
  lockKey: string
  token: string
  locks: { renew(key: string, token: string): Promise<boolean> }
  now: () => number
  everyMs: number
}) {
  let lost = false
  const beat = async (): Promise<boolean> => {
    if (lost) return false
    try {
      await patchLocationBuild(o.id, { heartbeat_at: new Date(o.now()) })
      if (!(await o.locks.renew(o.lockKey, o.token))) lost = true
    } catch {
      // One failed write is not a lost lock; the next beat tries again.
    }
    return !lost
  }
  const timer = setInterval(() => void beat(), o.everyMs)
  timer.unref?.()
  return { beat, lost: () => lost, stop: () => clearInterval(timer) }
}
