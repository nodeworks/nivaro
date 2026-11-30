// Hub deploy location (AWS and Azure): rebooting the box for OS updates (Hub agent 0.2.8, #14).
//
// The box installs security updates daily (dnf-automatic) and never reboots by itself. The agent
// reports the host's reboot status (`host`, read from a file the host's own fixed unit writes)
// and asks the host to reboot through one request file (packages/hub-agent/src/host.ts; the boot
// script's units are in user-data.ts). This module plans and runs that reboot:
//
//   plan    the host status, the environments on the box (dedicated stacks and shared
//           deployments) and their apps, who is told, the expected downtime, the window (the
//           location's own when set, else each environment's deploy windows) and its next
//           opening, the smoke suites that run afterwards, and what refuses it. `plan_hash`
//           covers the driver, the boot id, the environment set and whether a reason is needed.
//   start   re-plans (STALE_PLAN), refuses FROZEN / INCIDENT_OPEN (never overridable), and
//           OUTSIDE_WINDOW unless an administrator on their own session typed a reason (the
//           route checks that, changes/emergency.ts); takes the agent lock (one agent-affecting
//           run per box, shared with agent updates), records a `reboot` row and runs on.
//   run     notify → banner → reboot → wait (a NEW boot id over the SAME pinned certificate) →
//           stacks (all converged, every replica running) → smoke → banner_clear (always). A
//           different certificate = AGENT_FINGERPRINT_CHANGED and the location is suspended.
//   auto    the job `hub-location-reboot` (every 15 min) reboots a box whose automatic reboot is
//           on, inside the location's OWN window only, when the host says one is needed, nothing
//           refuses it and no reboot ran in the last 6 hours. Never with an override.
//
// The banner reuses the incident banner seam (incident/banner.ts) with the id
// REBOOT_BANNER_BASE + row id: an app keeps one banner and clears only the id it is told, so a
// reboot never clears an incident's banner (and a reboot never runs during an open incident).
import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { db } from '../../../db/index.js'
import { logActivity } from '../../activity.js'
import { defaultKeyedLock } from '../create/store.js'
import {
  AgentError,
  agentHealth,
  agentHostReboot,
  agentListStacks,
  agentStack,
  describeAgentError
} from '../docker/agent-client.js'
import type { AgentHealth, AgentHostStatus, StackStatus } from '../docker/agent-types.js'
import { agentVersionAtLeast } from '../docker/templates.js'
import { type DockerDriverRow, getDriver } from '../drivers.js'
import type { BannerEnv, BannerState } from '../incident/banner.js'
import { hubModeEnabled } from '../mode.js'
import { deliverHubNotice, hubAdminRecipients, hubEventRecipients } from '../notify-events.js'
import type { FreezeRefusal } from '../releases/freeze.js'
import { REBOOT_FRESH_MS, runsInProgressOn } from './reboot-live.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  listLocationBuilds,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow, LocationRebootStepKey, LocationStepState } from './types.js'
import { judgeUpkeepWindow, noteHostStatus, readUpkeep } from './upkeep.js'

export const REBOOT_AGENT_MIN_VERSION = '0.2.8'
/** The reboot banner's id on the app: never an incident's (those are row ids, far below). */
export const REBOOT_BANNER_BASE = 1_000_000_000
/** What the plan says about downtime: a box on AL2023 is back in a few minutes. */
export const REBOOT_DOWNTIME = { min_minutes: 3, max_minutes: 5 } as const
export const AUTO_REBOOT_JOB = 'hub-location-reboot'
export const AUTO_REBOOT_CRON = '*/15 * * * *'
/** An automatic reboot never follows another reboot of the same box this soon. */
export const AUTO_REBOOT_GAP_MS = 6 * 60 * 60_000

export const REBOOT_STEPS: readonly LocationRebootStepKey[] = [
  'notify',
  'banner',
  'reboot',
  'wait',
  'stacks',
  'smoke',
  'banner_clear'
]

export type RebootCode =
  | 'NOT_A_LOCATION'
  | 'STALE_PLAN'
  | 'ALREADY_RUNNING'
  | 'OUTSIDE_WINDOW'
  | 'FROZEN'
  | 'INCIDENT_OPEN'
  | 'WINDOW_INVALID'
  | 'FREEZE_UNKNOWN'
  | 'HOST_STATUS_UNSUPPORTED'
  | 'AGENT_TOO_OLD'
  | 'LOCATION_SUSPENDED'
  | 'RUN_IN_PROGRESS'

export class RebootError extends Error {
  constructor(
    readonly code: RebootCode,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'RebootError'
  }
}

export interface RebootEnvironment {
  id: number
  key: string
  app_id: number
  app: string
  production: boolean
  /** The shared deployment it is placed on (null = its own stack). */
  shared: string | null
  smoke: boolean
}

export interface RebootBlocker {
  code: RebootCode
  message: string
}

export interface RebootPlan {
  location: { id: number; key: string; name: string }
  driver_id: number
  agent_version: string
  host: AgentHostStatus | null
  boot_id: string | null
  reboot_needed_since: string | null
  environments: RebootEnvironment[]
  apps: Array<{ id: number; key: string }>
  /** How many people the run tells (each app's owners and the Hub administrators). */
  notify_people: number
  downtime: typeof REBOOT_DOWNTIME
  window: {
    /** location = its own maintenance window; apps = the environments' deploy windows. */
    source: 'location' | 'apps' | 'none'
    open: boolean
    words: string | null
    next_opening: string | null
    message: string | null
    /** The location's own window cannot be read (WINDOW_INVALID; closed until fixed). */
    invalid?: boolean
  }
  /**
   * The stacks that ran converged with all their replicas when planned: the run judges only these
   * afterwards (one already degraded is not the reboot's fault). null = not read: every stack.
   */
  stacks_before?: string[] | null
  /** The window is closed: only an administrator with a typed reason may start it. */
  needs_reason: boolean
  smoke_suites: number
  blockers: RebootBlocker[]
  plan_hash: string
}

// ── dependencies (tests hand in fakes) ──

export interface RebootDeps {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Poll gap while waiting for the box and its stacks. */
  pollMs?: number
  /** How long the box may take to answer again with a new boot (spec: 15 minutes). */
  bootTimeoutMs?: number
  /** How long the stacks may take to converge after it is back (10 minutes). */
  stacksTimeoutMs?: number
  /**
   * The background heartbeat of a running reboot (default 30 s): it renews the row's heartbeat
   * and the agent lock for the WHOLE run, a slow smoke step included.
   */
  heartbeatMs?: number
  agent?: Partial<{
    health: typeof agentHealth
    reboot: typeof agentHostReboot
    listStacks: typeof agentListStacks
    stack: typeof agentStack
  }>
  banner?: (
    env: BannerEnv,
    banner: Parameters<typeof import('../incident/banner.js').pushBanner>[1]
  ) => Promise<BannerState>
  notify?: typeof deliverHubNotice
  /**
   * Smoke: queue and run the environment's suite once; resolves the run's status. `beat` keeps
   * the reboot row and its lock alive while it waits; false = the lock is lost ('lock_lost').
   */
  smoke?: (
    envId: number,
    rowId: number,
    actor: string | null,
    beat: () => Promise<boolean>
  ) => Promise<string | null>
  /** Live runs on the machine's environments / shared deployments (reboot-live.ts). */
  runsInProgress?: (envIds: number[], sharedIds: number[]) => Promise<string[]>
  freeze?: (appIds: number[]) => Promise<FreezeRefusal | null>
  windows?: (appId: number, envId: number) => Promise<FreezeRefusal | null>
  openIncidentApps?: () => Promise<Set<number>>
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function defaultBanner(
  env: BannerEnv,
  banner: Parameters<typeof import('../incident/banner.js').pushBanner>[1]
): Promise<BannerState> {
  const { pushBanner } = await import('../incident/banner.js')
  return pushBanner(env, banner)
}

export async function defaultFreeze(appIds: number[]): Promise<FreezeRefusal | null> {
  const { freezeRefusal } = await import('../releases/freeze.js')
  return freezeRefusal({ appIds, action: 'reboot', skipWindows: true })
}

export async function defaultWindows(appId: number, envId: number): Promise<FreezeRefusal | null> {
  const { windowRefusal } = await import('../releases/windows.js')
  return windowRefusal({ appIds: [appId], action: 'reboot', envId })
}

export async function defaultOpenIncidentApps(): Promise<Set<number>> {
  try {
    if (!(await db.schema.hasTable('nivaro_hub_incidents'))) return new Set()
    const { openIncidents } = await import('../incident/store.js')
    return new Set((await openIncidents()).map((i) => Number(i.app_id)))
  } catch {
    // Unknown is never "no incident": the plan refuses until it can tell.
    return new Set([-1])
  }
}

export async function defaultSmoke(
  envId: number,
  rowId: number,
  actor: string | null,
  beat: () => Promise<boolean>
) {
  const smoke = await import('../verify/smoke.js')
  const suite = await smoke.readSuite(envId)
  if (!suite?.enabled || !suite.checks.length) return null
  const env = (await db('nivaro_hub_environments').where({ id: envId }).first('app_id')) as
    | { app_id: number }
    | undefined
  if (!env) return null
  const id = await smoke.queueRun({
    appId: Number(env.app_id),
    envId,
    sourceKey: `reboot:${rowId}:env:${envId}`,
    trigger: 'reboot',
    dueAt: new Date(),
    createdBy: actor,
    suite
  })
  if (id == null) return null
  if (!(await beat())) return 'lock_lost'
  await smoke.executeRun(id)
  // Taken by the smoke tick meanwhile: read what it decided, a little later.
  for (let i = 0; i < 24; i++) {
    const run = await smoke.readRun(id)
    if (run && run.status !== 'queued' && run.status !== 'running') return run.status
    if (!(await beat())) return 'lock_lost'
    await realSleep(5_000)
  }
  return 'unverified'
}

// ── what is on the box ──

export interface EnvRow {
  id: number
  key: string
  app_id: number
  app: string
  base_url: string
  hub_token: string | null
  placement_id: number | null
  status: string
  shared: string | null
}

export async function environmentsOn(driverId: number): Promise<EnvRow[]> {
  const select = [
    'e.id',
    'e.key',
    'e.app_id',
    'a.key as app',
    'e.base_url',
    'e.hub_token',
    'e.placement_id',
    'e.status'
  ]
  const rows: EnvRow[] = [
    ...((await db('nivaro_hub_placements as p')
      .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
      .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
      .where('p.driver_id', driverId)
      .select(select)) as EnvRow[]),
    ...((await db('nivaro_hub_components as c')
      .join('nivaro_hub_environments as e', 'e.placement_id', 'c.placement_id')
      .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
      .where('c.driver_id', driverId)
      .select(select)) as EnvRow[])
  ]
  if (
    (await db.schema.hasTable('nivaro_hub_shared_deployments')) &&
    (await db.schema.hasColumn('nivaro_hub_placements', 'shared_deployment_id'))
  ) {
    const shared = (await db('nivaro_hub_shared_deployments')
      .where({ driver_id: driverId })
      .whereNot({ status: 'retired' })
      .select('id', 'key')) as Array<{ id: number; key: string }>
    if (shared.length) {
      const keyOf = new Map(shared.map((s) => [Number(s.id), String(s.key)]))
      const placed = (await db('nivaro_hub_placements as p')
        .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
        .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
        .whereIn(
          'p.shared_deployment_id',
          shared.map((s) => s.id)
        )
        .select([...select, 'p.shared_deployment_id'])) as Array<
        EnvRow & { shared_deployment_id: number }
      >
      for (const r of placed)
        rows.push({ ...r, shared: keyOf.get(Number(r.shared_deployment_id)) ?? null })
    }
  }
  const seen = new Map<number, EnvRow>()
  for (const r of rows) {
    if (String(r.status ?? '').toLowerCase() === 'archived') continue
    const id = Number(r.id)
    if (!seen.has(id))
      seen.set(id, {
        id,
        key: String(r.key),
        app_id: Number(r.app_id),
        app: String(r.app),
        base_url: String(r.base_url ?? ''),
        hub_token: r.hub_token == null ? null : String(r.hub_token),
        placement_id: r.placement_id == null ? null : Number(r.placement_id),
        status: String(r.status ?? ''),
        shared: r.shared ?? null
      })
  }
  return [...seen.values()].sort((a, b) => a.app.localeCompare(b.app) || a.key.localeCompare(b.key))
}

/** The shared deployments (not retired) whose stack runs on this driver. */
export async function sharedIdsOn(driverId: number): Promise<number[]> {
  if (!(await db.schema.hasTable('nivaro_hub_shared_deployments'))) return []
  const rows = (await db('nivaro_hub_shared_deployments')
    .where({ driver_id: driverId })
    .whereNot({ status: 'retired' })
    .select('id')) as Array<{ id: number }>
  return rows.map((r) => Number(r.id))
}

/** The stacks running converged with every replica up, or null when the agent could not say. */
export async function healthyStacks(
  driver: DockerDriverRow,
  deps: RebootDeps
): Promise<string[] | null> {
  try {
    const list = await (deps.agent?.listStacks ?? agentListStacks)(driver)
    const out: string[] = []
    for (const s of list) {
      const st = await (deps.agent?.stack ?? agentStack)(driver, s.name)
      if (stackHealthy(st)) out.push(s.name)
    }
    return out
  } catch {
    return null
  }
}

export const stackHealthy = (st: StackStatus | null): boolean =>
  !!st &&
  st.state === 'converged' &&
  st.services.every((x) => Number(x.replicas?.running) >= Number(x.replicas?.desired))

async function production(envId: number): Promise<boolean> {
  try {
    const { envPolicy } = await import('../owner-access.js')
    return (await envPolicy(envId))?.production ?? true
  } catch {
    return true
  }
}

interface LocationFacts {
  build: LocationBuildRow
  driver: DockerDriverRow
}

async function locationOf(buildId: number): Promise<LocationFacts> {
  const build = await readLocationBuild(buildId)
  if (build?.kind !== 'build' || build.driver_id == null)
    throw new RebootError('NOT_A_LOCATION', 409, 'This location has no deploy driver yet.')
  const driver = await getDriver(build.driver_id)
  if (driver?.kind !== 'docker')
    throw new RebootError('NOT_A_LOCATION', 409, 'This location has no Docker driver.')
  return { build, driver }
}

const nameOf = (b: LocationBuildRow) =>
  String((b.plan as { input?: { name?: unknown } } | null)?.input?.name ?? b.key)

/** A `reboot` row of this driver still running with a fresh heartbeat (the run's own quiet gaps). */
function liveReboot(rows: LocationBuildRow[], driverId: number, now: number) {
  const freshMs = REBOOT_FRESH_MS
  return rows.find(
    (r) =>
      r.kind === 'reboot' &&
      r.driver_id === driverId &&
      r.status === 'running' &&
      now - (r.heartbeat_at ?? r.updated_at).getTime() <= freshMs
  )
}

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export async function planReboot(buildId: number, deps: RebootDeps = {}): Promise<RebootPlan> {
  const now = (deps.now ?? Date.now)()
  const { build, driver } = await locationOf(buildId)
  const driverId = driver.id
  const health: AgentHealth = await (deps.agent?.health ?? agentHealth)(driver)
  const host = health.host ?? null
  await noteHostStatus(driverId, host, new Date(now)).catch(() => undefined)
  const upkeep = await readUpkeep(driverId)

  const blockers: RebootBlocker[] = []
  if (!agentVersionAtLeast(health.agent_version, REBOOT_AGENT_MIN_VERSION))
    blockers.push({
      code: 'AGENT_TOO_OLD',
      message: `Rebooting needs Hub agent ${REBOOT_AGENT_MIN_VERSION} or later on this machine (it runs ${String(health.agent_version).slice(0, 16)}): update the agent first.`
    })
  else if (!host?.boot_id)
    blockers.push({
      code: 'HOST_STATUS_UNSUPPORTED',
      message:
        'This machine was built before the Hub could reboot it: it reports no host status. Replace the location to get reboots.'
    })

  const envRows = await environmentsOn(driverId)
  const environments: RebootEnvironment[] = []
  const suiteIds = new Set<number>()
  if (envRows.length) {
    const { listSuites } = await import('../verify/smoke.js')
    for (const s of await listSuites(envRows.map((e) => e.id)).catch(() => []))
      if (s.enabled && s.checks.length) suiteIds.add(Number(s.environment_id))
  }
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

  // Freezes (never overridable).
  if (apps.length) {
    const frozen = await (deps.freeze ?? defaultFreeze)(apps.map((a) => a.id))
    if (frozen)
      blockers.push({
        code: frozen.code === 'FROZEN' ? 'FROZEN' : 'FREEZE_UNKNOWN',
        message: frozen.message
      })
  }
  // Open incidents on an affected app (never overridable).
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
        message: `An incident is open on ${hit.join(', ')}: a reboot waits until it is resolved.`
      })
  }

  // The window: the location's own, else every environment's deploy windows.
  const own = judgeUpkeepWindow(upkeep, now)
  let window: RebootPlan['window']
  if (own.own) {
    window = {
      source: 'location',
      open: own.open,
      words: own.words,
      next_opening: own.next ? new Date(own.next.start).toISOString() : null,
      message: own.invalid
        ? `This location's maintenance window ${own.invalid}.`
        : own.open
          ? null
          : `Reboots of this location run inside its maintenance window (${own.words}). ${own.next ? `The next one opens ${utc(own.next.start)}.` : 'No window opens in the next 15 days.'}`,
      invalid: !!own.invalid
    }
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
    const governed = environments.length > 0
    window = {
      source: governed ? 'apps' : 'none',
      open: !closed,
      words: null,
      next_opening: closed?.next_opening ?? null,
      message: closed
        ? closed.message.replace(/ A rollback to an older version is always allowed\.$/, '')
        : null
    }
  }

  const rows = await listLocationBuilds()
  if (liveReboot(rows, driverId, now))
    blockers.push({
      code: 'ALREADY_RUNNING',
      message: 'A reboot of this location is already running.'
    })
  if (driver.config && (driver.config as { suspended?: unknown }).suspended === true)
    blockers.push({
      code: 'LOCATION_SUSPENDED',
      message: 'This location is suspended: check the machine and lift the suspension first.'
    })
  // Never in the middle of a deploy, move, scale run, creation or shared upgrade on the machine
  // (those refuse LOCATION_REBOOTING while a reboot runs, reboot-live.ts).
  const busy = await (deps.runsInProgress ?? runsInProgressOn)(
    environments.map((e) => e.id),
    await sharedIdsOn(driverId)
  )
  if (busy.length)
    blockers.push({
      code: 'RUN_IN_PROGRESS',
      message: `Something is changing an app on this machine right now: ${busy.join('; ')}. Reboot once it has finished.`
    })

  const people = new Set<string>()
  try {
    for (const id of await hubAdminRecipients()) people.add(id.toUpperCase())
    for (const a of apps)
      for (const id of await hubEventRecipients(a.id)) people.add(id.toUpperCase())
  } catch {
    // Counted for the plan only; the run tells whoever it can.
  }

  const needsReason = !window.open
  const bootId = host?.boot_id ?? null
  const plan_hash = createHash('sha256')
    .update(
      JSON.stringify({
        driver: driverId,
        boot: bootId,
        envs: environments.map((e) => e.id),
        needs_reason: needsReason
      })
    )
    .digest('hex')
  return {
    location: { id: build.id, key: build.key, name: nameOf(build) },
    driver_id: driverId,
    agent_version: String(health.agent_version),
    host,
    boot_id: bootId,
    reboot_needed_since: upkeep.reboot_needed_since,
    environments,
    apps,
    notify_people: people.size,
    downtime: REBOOT_DOWNTIME,
    window,
    needs_reason: needsReason,
    smoke_suites: suiteIds.size,
    blockers,
    // Read only when nothing refuses (a start reads it again under its lock).
    stacks_before: blockers.length ? null : await healthyStacks(driver, deps),
    plan_hash
  }
}

// ── the run ──

async function audit(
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

/** Suspends the driver (its certificate changed): nothing else is sent until a person looked. */
export async function suspend(driverId: number): Promise<void> {
  await db.transaction(async (trx) => {
    const row = (await trx('nivaro_hub_drivers').where({ id: driverId }).first('config')) as
      | { config?: unknown }
      | undefined
    if (!row) return
    const raw = row.config
    const cfg = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? {})) as Record<string, unknown>
    cfg.suspended = true
    await trx('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify(cfg), updated_at: new Date() })
  })
}

export interface StartedReboot {
  id: number
  /** The background run; resolves once the row is ready, failed or interrupted. */
  done: Promise<void>
}

export interface StartOptions {
  /** An administrator's typed reason to start outside the window (checked by the route). */
  reason?: string | null
}

/**
 * Starts a planned reboot: re-plans, refuses what the plan refuses, takes the agent lock,
 * records the row and runs on in the background (`done`). Throws RebootError for a start that
 * never began; the run's own failures are on the row.
 */
export async function startReboot(
  buildId: number,
  planHash: string,
  actor: string | null,
  opts: StartOptions = {},
  deps: RebootDeps = {}
): Promise<StartedReboot> {
  if (!/^[0-9a-f]{64}$/.test(planHash))
    throw new RebootError('STALE_PLAN', 409, 'That is not a plan hash; plan again.')
  const plan = await planReboot(buildId, deps)
  if (plan.plan_hash !== planHash)
    throw new RebootError(
      'STALE_PLAN',
      409,
      'The location changed since this plan was made; plan again.'
    )
  const blocker = plan.blockers[0]
  if (blocker) throw new RebootError(blocker.code, 409, blocker.message)
  // A reason counts only when the window is closed: an open window is no emergency start.
  const reason = plan.needs_reason ? opts.reason?.trim() || null : null
  if (plan.needs_reason && !reason)
    throw new RebootError(
      plan.window.invalid ? 'WINDOW_INVALID' : 'OUTSIDE_WINDOW',
      409,
      plan.window.message ?? 'The window is closed.',
      { next_opening: plan.window.next_opening }
    )

  const locks = defaultKeyedLock()
  const lockKey = locationAgentLockKey(plan.driver_id)
  const token = await locks.take(lockKey)
  if (!token)
    throw new RebootError(
      'ALREADY_RUNNING',
      409,
      'Another run is changing this location’s machine.'
    )
  let id: number
  try {
    // A reboot whose Hub process died left its row running: close it first (banner, audit).
    // We hold the agent lock, so no live run of this machine can be among them.
    await interruptStaleReboots(plan.driver_id, deps, { lockHeld: true })
    const build = (await readLocationBuild(buildId)) as LocationBuildRow
    id = await insertLocationBuild({
      key: `${build.key.slice(0, 40)}-reboot-${Date.now()}`,
      connection_id: build.connection_id,
      kind: 'reboot',
      driver_id: plan.driver_id,
      status: 'running',
      plan: { ...plan, build_id: buildId, reason, auto: actor === null },
      plan_hash: planHash,
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: REBOOT_STEPS.map((key) => ({ key, status: 'pending', at: null, note: null })),
      created_by: actor,
      heartbeat_at: new Date()
    })
  } catch (err) {
    await locks.release(lockKey, token)
    throw err
  }
  await audit('hub-location-reboot-start', actor, id, {
    driver_id: plan.driver_id,
    build_id: buildId,
    environments: plan.environments.map((e) => e.id),
    ...(reason ? { outside_window_reason: reason } : {})
  })
  if (reason) {
    const { recordOutsideWindow } = await import('../changes/emergency.js')
    await recordOutsideWindow({
      userId: actor ?? '',
      action: 'reboot',
      appIds: plan.apps.map((a) => a.id),
      where: `deploy location ${plan.location.name}`,
      reason,
      collection: LOCATION_BUILDS,
      item: String(id)
    })
  }
  // ONE background heartbeat for the whole run: the row's heartbeat and the agent lock are
  // renewed every heartbeatMs whatever step is running (a smoke run may take minutes). A renew
  // that fails marks the lock lost; the run stops at its next step with LOCK_LOST.
  const nowFn = deps.now ?? Date.now
  let lost = false
  const beat = async (): Promise<boolean> => {
    if (lost) return false
    try {
      await patchLocationBuild(id, { heartbeat_at: new Date(nowFn()) })
      if (!(await locks.renew(lockKey, token))) lost = true
    } catch {
      // One failed write is not a lost lock; the next beat tries again.
    }
    return !lost
  }
  const timer = setInterval(() => void beat(), deps.heartbeatMs ?? 30_000)
  timer.unref?.()
  const done = runReboot(id, plan, actor, { beat, lost: () => lost }, deps)
    .catch(async (err) => {
      await patchLocationBuild(id, {
        status: 'failed',
        error_code: 'HUB_ERROR',
        error_text: `The Hub stopped the reboot run: ${(err as Error)?.name ?? 'error'}. Check the machine.`
      }).catch(() => undefined)
    })
    .finally(async () => {
      clearInterval(timer)
      await locks.release(lockKey, token)
    })
  return { id, done }
}

type Lock = {
  /** Renews the row's heartbeat and the agent lock now; false once the lock is lost. */
  beat: () => Promise<boolean>
  /** Whether the background heartbeat lost the lock. */
  lost: () => boolean
}

async function runReboot(
  id: number,
  plan: RebootPlan,
  actor: string | null,
  lock: Lock,
  deps: RebootDeps
): Promise<void> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? realSleep
  const pollMs = deps.pollMs ?? 10_000
  const bootTimeoutMs = deps.bootTimeoutMs ?? 15 * 60_000
  const stacksTimeoutMs = deps.stacksTimeoutMs ?? 10 * 60_000
  const health = deps.agent?.health ?? agentHealth
  const notify = deps.notify ?? deliverHubNotice
  const banner = deps.banner ?? defaultBanner
  const { driver } = await locationOf(plan.location.id)

  let steps: LocationStepState[] = REBOOT_STEPS.map((key) => ({
    key,
    status: 'pending',
    at: null,
    note: null
  }))
  const step = async (
    key: LocationRebootStepKey,
    status: LocationStepState['status'],
    note: string | null = null
  ) => {
    steps = steps.map((s) =>
      s.key === key ? { ...s, status, at: new Date(now()).toISOString(), note } : s
    )
    await patchLocationBuild(id, { steps, heartbeat_at: new Date(now()) })
  }
  const beat = lock.beat

  const people = async () => {
    const out = new Set<string>()
    for (const id of await hubAdminRecipients().catch(() => [] as string[])) out.add(id)
    for (const a of plan.apps)
      for (const id of await hubEventRecipients(a.id).catch(() => [] as string[])) out.add(id)
    return [...out]
  }
  const appsWords = plan.apps.length ? plan.apps.map((a) => a.key).join(', ') : 'no apps'
  const path = `/hub/drivers/aws/${plan.location.id}`
  const source = { kind: 'hub', label: 'location-reboot', id }
  const why = 'You are a Hub administrator or an owner of an app on this deploy location.'

  // The environments the banner goes to (BannerEnv needs the link facts).
  const envs = (
    plan.environments.length
      ? ((await db('nivaro_hub_environments')
          .whereIn(
            'id',
            plan.environments.map((e) => e.id)
          )
          .select('id', 'app_id', 'base_url', 'hub_token', 'placement_id')) as Array<
          Record<string, unknown>
        >)
      : []
  ).map(
    (r): BannerEnv => ({
      id: Number(r.id),
      app_id: Number(r.app_id),
      base_url: String(r.base_url ?? ''),
      hub_token: r.hub_token == null ? null : String(r.hub_token),
      placement_id: r.placement_id == null ? null : Number(r.placement_id)
    })
  )
  const bannerId = REBOOT_BANNER_BASE + id
  let bannerShown = false

  const finish = async (
    status: 'ready' | 'failed' | 'interrupted',
    code: string | null,
    text: string | null
  ) => {
    // The banner always comes down, also after a failure: the run says so on the row.
    if (bannerShown) {
      const results = await Promise.all(
        envs.map((e) => banner(e, { clear: true, incident_id: bannerId }).catch(() => 'failed'))
      )
      await step(
        'banner_clear',
        'done',
        `cleared on ${results.filter((r) => r === 'cleared').length} of ${envs.length}`
      )
    } else await step('banner_clear', 'skipped')
    await patchLocationBuild(id, {
      status,
      error_code: code,
      error_text: text ? text.slice(0, 500) : null,
      heartbeat_at: new Date(now())
    })
    await audit('hub-location-reboot-end', actor, id, {
      driver_id: plan.driver_id,
      result: code ?? status
    })
    const ok = status === 'ready'
    await notify(await people(), {
      subject: ok
        ? `Deploy location ${plan.location.name} is back after its reboot`
        : `Reboot of deploy location ${plan.location.name} needs a look`,
      message: ok
        ? `The machine rebooted for operating system updates and its apps (${appsWords}) are running again.`
        : `The reboot did not finish cleanly: ${text ?? code ?? 'see the location page'}`,
      path,
      urgent: !ok,
      source,
      why
    }).catch(() => 0)
  }

  // 1. Tell the people.
  await notify(await people(), {
    subject: `Deploy location ${plan.location.name} restarts for updates`,
    message: `The machine of deploy location ${plan.location.name} restarts now for operating system updates. Apps on it (${appsWords}) are unavailable for about ${REBOOT_DOWNTIME.min_minutes}–${REBOOT_DOWNTIME.max_minutes} minutes.`,
    path,
    urgent: false,
    source,
    why
  }).catch(() => 0)
  await step('notify', 'done')

  // 2. The banner on every environment on the box.
  if (envs.length) {
    const results = await Promise.all(
      envs.map((e) =>
        banner(e, {
          text: `Planned maintenance: this app restarts in the next few minutes and is unavailable for about ${REBOOT_DOWNTIME.min_minutes}–${REBOOT_DOWNTIME.max_minutes} minutes.`,
          tone: 'warn',
          incident_id: bannerId
        }).catch(() => 'failed' as BannerState)
      )
    )
    bannerShown = true
    await step(
      'banner',
      'done',
      `shown on ${results.filter((r) => r === 'shown').length} of ${envs.length}`
    )
  } else await step('banner', 'skipped', 'no environments on this location')

  // 3. Ask the agent.
  const bootBefore = plan.boot_id as string
  try {
    await (deps.agent?.reboot ?? agentHostReboot)(driver, bootBefore)
  } catch (err) {
    if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
      await suspend(plan.driver_id)
      await step('reboot', 'failed')
      return finish(
        'failed',
        'AGENT_FINGERPRINT_CHANGED',
        "The agent's certificate no longer matches the one the Hub pinned. The location is suspended until someone has checked the machine."
      )
    }
    // Only a definite refusal means nothing will happen. A lost answer (timeout, no connection,
    // a 5xx) may still have written the request: the run waits for a new boot and lets the
    // deadline decide (REBOOT_TIMEOUT). REBOOT_PENDING (a request already waits) and
    // BOOT_CHANGED (the box already booted again) go on to the wait as well.
    const definite =
      err instanceof AgentError &&
      err.status >= 400 &&
      err.status < 500 &&
      err.code !== 'REBOOT_PENDING' &&
      err.code !== 'BOOT_CHANGED'
    if (definite) {
      await step('reboot', 'failed')
      return finish(
        'failed',
        (err as InstanceType<typeof AgentError>).code,
        describeAgentError(err as InstanceType<typeof AgentError>, { location: true })
      )
    }
    if (!(err instanceof AgentError)) {
      await step('reboot', 'failed')
      return finish('failed', 'HUB_ERROR', 'The Hub could not ask the agent to reboot.')
    }
    await step('reboot', 'done', 'the agent’s answer was lost: waiting for the machine')
  }
  if (steps.find((x) => x.key === 'reboot')?.status !== 'done') await step('reboot', 'done')

  // 4. Wait for a NEW boot over the SAME pinned certificate (the pin is checked on every call).
  await step('wait', 'running')
  const bootDeadline = now() + bootTimeoutMs
  let back: AgentHealth | null = null
  for (;;) {
    try {
      const h = await health(driver)
      const boot = h.host?.boot_id ?? null
      if (boot && boot !== bootBefore) {
        back = h
        break
      }
    } catch (err) {
      if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
        await suspend(plan.driver_id)
        await step('wait', 'failed')
        return finish(
          'failed',
          'AGENT_FINGERPRINT_CHANGED',
          'The machine came back with a certificate the Hub did not pin. The location is suspended until someone has checked it.'
        )
      }
      // Down for a while is the point; any other answer is waited out too.
    }
    if (now() >= bootDeadline) {
      await step('wait', 'failed')
      return finish(
        'failed',
        'REBOOT_TIMEOUT',
        'The machine did not answer with a new boot within 15 minutes. Check it in the cloud console (AWS or Azure).'
      )
    }
    if (!(await beat())) {
      await step('wait', 'failed', 'lock lost')
      return finish('interrupted', 'LOCK_LOST', 'The reboot run lost its lock; check the machine.')
    }
    await sleep(pollMs)
  }
  await noteHostStatus(plan.driver_id, back.host ?? null, new Date(now())).catch(() => undefined)
  await step('wait', 'done', `kernel ${back.host?.running_kernel ?? 'unknown'}`)

  // 5. Every stack converged with all its replicas running.
  await step('stacks', 'running')
  const stacksDeadline = now() + stacksTimeoutMs
  let unhealthy: string[] = []
  for (;;) {
    unhealthy = []
    try {
      const list = await (deps.agent?.listStacks ?? agentListStacks)(driver)
      // Only the stacks that were healthy before the reboot (one already degraded is not ours).
      const judged = Array.isArray(plan.stacks_before)
        ? list.filter((s) => (plan.stacks_before as string[]).includes(s.name))
        : list
      for (const s of judged) {
        const st: StackStatus | null = await (deps.agent?.stack ?? agentStack)(driver, s.name)
        if (!stackHealthy(st)) unhealthy.push(s.name)
      }
    } catch {
      unhealthy = ['(the agent did not answer)']
    }
    if (!unhealthy.length) break
    if (now() >= stacksDeadline) {
      await step('stacks', 'failed', unhealthy.join(', ').slice(0, 200))
      return finish(
        'failed',
        'STACKS_UNHEALTHY',
        `The machine is back but these stacks did not come up within 10 minutes: ${unhealthy.join(', ')}.`
      )
    }
    if (!(await beat())) {
      await step('stacks', 'failed', 'lock lost')
      return finish('interrupted', 'LOCK_LOST', 'The reboot run lost its lock; check the stacks.')
    }
    await sleep(pollMs)
  }
  await step('stacks', 'done')

  // 6. Smoke checks where an environment has them.
  const withSuite = plan.environments.filter((e) => e.smoke)
  if (!withSuite.length) await step('smoke', 'skipped', 'no smoke checks on these environments')
  else {
    await step('smoke', 'running')
    const failed: string[] = []
    for (const e of withSuite) {
      // The row and its lock stay alive across every suite (a run may take minutes).
      const status = (await beat())
        ? await (deps.smoke ?? defaultSmoke)(e.id, id, actor, beat).catch(() => 'unverified')
        : 'lock_lost'
      if (status === 'lock_lost') {
        await step('smoke', 'failed', 'lock lost')
        return finish('interrupted', 'LOCK_LOST', 'The reboot run lost its lock; check the apps.')
      }
      if (status === 'failed') failed.push(`${e.app}/${e.key}`)
    }
    if (failed.length) {
      await step('smoke', 'failed', failed.join(', ').slice(0, 200))
      return finish(
        'failed',
        'SMOKE_FAILED',
        `The machine and its stacks are back, but smoke checks failed on ${failed.join(', ')}.`
      )
    }
    await step('smoke', 'done')
  }
  if (lock.lost())
    return finish('interrupted', 'LOCK_LOST', 'The reboot run lost its lock; check the apps.')
  return finish('ready', null, null)
}

// ── a run whose Hub process died ──

/**
 * Closes `running` reboot rows whose heartbeat stopped (the Hub restarted mid-run): status
 * interrupted (INTERRUPTED), their banner taken down on the environments they planned, an end
 * audit row, and the Hub administrators told. A row still beating is left alone. Called under
 * the agent lock by startReboot and by the 15-minute job. Answers how many were closed.
 */
export async function interruptStaleReboots(
  driverId?: number,
  deps: RebootDeps = {},
  /** The caller already holds this driver's agent lock (startReboot). */
  opts: { lockHeld?: boolean } = {}
): Promise<number> {
  const now = (deps.now ?? Date.now)()
  const stale = (await listLocationBuilds()).filter(
    (r) =>
      r.kind === 'reboot' &&
      r.status === 'running' &&
      (driverId == null || r.driver_id === driverId) &&
      now - (r.heartbeat_at ?? r.updated_at).getTime() > REBOOT_FRESH_MS
  )
  const banner = deps.banner ?? defaultBanner
  const notify = deps.notify ?? deliverHubNotice
  const locks = defaultKeyedLock()
  let closed = 0
  for (const r of stale) {
    // Stale means BOTH an old heartbeat and nobody holding the machine's agent lock: a live run
    // (or an agent update) holds it, so its row is left alone however quiet it looks.
    let token: string | null = null
    if (!opts.lockHeld) {
      if (r.driver_id == null) continue
      token = await locks.take(locationAgentLockKey(r.driver_id))
      if (!token) continue
    }
    try {
      await closeStaleReboot(r, now, banner, notify)
      closed++
    } finally {
      if (token && r.driver_id != null)
        await locks.release(locationAgentLockKey(r.driver_id), token)
    }
  }
  return closed
}

async function closeStaleReboot(
  r: LocationBuildRow,
  now: number,
  banner: NonNullable<RebootDeps['banner']>,
  notify: typeof deliverHubNotice
): Promise<void> {
  await patchLocationBuild(r.id, {
    status: 'interrupted',
    error_code: 'INTERRUPTED',
    error_text:
      'The Hub stopped while this reboot ran. Check the machine and its apps; plan a new reboot if it is still needed.',
    heartbeat_at: new Date(now)
  })
  const plan = (r.plan ?? {}) as Partial<RebootPlan>
  const envIds = (plan.environments ?? []).map((e) => Number(e.id)).filter(Number.isInteger)
  if (envIds.length) {
    const envs = (await db('nivaro_hub_environments')
      .whereIn('id', envIds)
      .select('id', 'app_id', 'base_url', 'hub_token', 'placement_id')) as Array<
      Record<string, unknown>
    >
    await Promise.all(
      envs.map((e) =>
        banner(
          {
            id: Number(e.id),
            app_id: Number(e.app_id),
            base_url: String(e.base_url ?? ''),
            hub_token: e.hub_token == null ? null : String(e.hub_token),
            placement_id: e.placement_id == null ? null : Number(e.placement_id)
          },
          { clear: true, incident_id: REBOOT_BANNER_BASE + r.id }
        ).catch(() => 'failed')
      )
    )
  }
  await audit('hub-location-reboot-end', r.created_by, r.id, {
    driver_id: r.driver_id,
    result: 'INTERRUPTED'
  })
  const name = plan.location?.name ?? r.key
  await notify(await hubAdminRecipients().catch(() => [] as string[]), {
    subject: `Reboot of deploy location ${name} was interrupted`,
    message:
      'The Hub stopped while the machine was rebooting. Check that the machine and its apps are back.',
    // The location's own page (its build id), where the interrupted row is listed.
    path: `/hub/drivers/aws/${plan.location?.id ?? (r.plan as { build_id?: number } | null)?.build_id ?? r.id}`,
    urgent: true,
    source: { kind: 'hub', label: 'location-reboot', id: r.id },
    why: 'You are a Hub administrator.'
  }).catch(() => 0)
}

// ── automatic reboots ──

export interface AutoRebootResult {
  started: number[]
  skipped: Array<{ driver_id: number; reason: string }>
}

/**
 * One tick of the automatic reboot (every 15 minutes, Hub only): for each location whose
 * automatic reboot is on, start a reboot when its OWN window is open now, the host says a reboot
 * is needed, nothing refuses it and none ran in the last AUTO_REBOOT_GAP_MS. Never overrides a
 * window. Returns what it started (the runs go on in the background).
 */
export async function autoRebootTick(deps: RebootDeps = {}): Promise<AutoRebootResult> {
  const now = (deps.now ?? Date.now)()
  const { listUpkeep } = await import('./upkeep.js')
  const out: AutoRebootResult = { started: [], skipped: [] }
  const rows = await listLocationBuilds()
  for (const u of await listUpkeep()) {
    if (!u.auto_reboot) continue
    const skip = (reason: string) => out.skipped.push({ driver_id: u.driver_id, reason })
    const w = judgeUpkeepWindow(u, now)
    if (!w.own || !w.open) {
      skip('window closed')
      continue
    }
    const recent = rows.some(
      (r) =>
        r.kind === 'reboot' &&
        r.driver_id === u.driver_id &&
        now - r.created_at.getTime() < AUTO_REBOOT_GAP_MS
    )
    if (recent) {
      skip('rebooted recently')
      continue
    }
    const build = rows.find((r) => r.kind === 'build' && r.driver_id === u.driver_id)
    if (build?.status !== 'ready') {
      skip('no ready location')
      continue
    }
    let plan: RebootPlan
    try {
      plan = await planReboot(build.id, deps)
    } catch {
      skip('agent unreachable')
      continue
    }
    if (plan.host?.reboot_required !== true) {
      skip('no reboot needed')
      continue
    }
    if (plan.blockers.length || plan.needs_reason) {
      skip(plan.blockers[0]?.code ?? 'window closed')
      continue
    }
    try {
      const started = await startReboot(build.id, plan.plan_hash, null, {}, deps)
      out.started.push(started.id)
    } catch (err) {
      skip((err as { code?: string })?.code ?? 'refused')
    }
  }
  return out
}

/**
 * Reads every ready location's host status (one pinned health call each) into its upkeep row,
 * so the location list says "Reboot needed since …" without anyone opening the page. A box that
 * does not answer keeps its last reading. Answers how many were read.
 */
export async function refreshHostStatuses(deps: RebootDeps = {}): Promise<number> {
  const now = (deps.now ?? Date.now)()
  let n = 0
  for (const b of await listLocationBuilds()) {
    if (b.kind !== 'build' || b.status !== 'ready' || b.driver_id == null) continue
    const driver = await getDriver(b.driver_id).catch(() => null)
    if (driver?.kind !== 'docker') continue
    if ((driver.config as { suspended?: unknown }).suspended === true) continue
    try {
      const h = await (deps.agent?.health ?? agentHealth)(driver)
      await noteHostStatus(driver.id, h.host ?? null, new Date(now))
      n++
    } catch {
      // Unreachable or refused: the last reading stands.
    }
  }
  return n
}

/**
 * Registers the job (Hub only). The cron plugin holds the one-leader Redis lease and ticks only
 * where cronTicksEnabled().
 */
export function registerRebootCron(app: FastifyInstance): void {
  if (!hubModeEnabled() || !app.cron) return
  app.cron.schedule(
    'hub-location-reboot', // a literal: cron-scope.guard reads the id from the source
    AUTO_REBOOT_CRON,
    async () => {
      if (!hubModeEnabled()) return
      await interruptStaleReboots()
      await refreshHostStatuses()
      const r = await autoRebootTick()
      if (r.started.length) app.log.info(`${AUTO_REBOOT_JOB}: started ${r.started.length}`)
    },
    {
      quiet: true,
      idempotent: 'safe',
      description:
        'Every 15 minutes (Hub only) — reads each AWS or Azure deploy location machine’s reboot status, then reboots a deploy location whose automatic reboot is on, inside its own maintenance window only, when the machine says operating system updates need a reboot, no freeze or open incident holds an app on it and it did not reboot in the last 6 hours.'
    }
  )
}
