// Hub deploy location (AWS), spot machines (Hub program 2, loccost): the spot watch.
//
// The job `hub-location-spot` (every 5 minutes, Hub only) reads the instance of every ready spot
// location (one DescribeInstances through the AWS adapter's own observe) and keeps one row per
// location in nivaro_hub_location_spot:
//
//   running      the box runs (or is starting): nothing to say. Coming back from `interrupted`
//                (AWS started the same instance again when capacity returned: same disk, same
//                agent certificate) tells the people it is back.
//   interrupted  the box is stopped or stopping (AWS's spot interruption: state reason
//                Server.SpotInstanceShutdown), terminated, or gone. The location reads DEGRADED,
//                its apps are down. The owners of every app on it and the Hub administrators are
//                told once per interruption (urgent), with the way out: wait for AWS, or Retry
//                machine (machine-replace.ts), which the location page offers first.
//
// A location whose machine a Hub run is replacing or resizing right now is skipped (the run stops
// the box on purpose). The same tick is the production backstop: an environment on a spot
// location that NOW counts as production (the automatic part of the rule moved) sets
// `production_on_spot` and tells the Hub administrators once.
import type { FastifyInstance } from 'fastify'
import { db } from '../../../db/index.js'
import { hubModeEnabled } from '../mode.js'
import { deliverHubNotice, hubAdminRecipients, hubEventRecipients } from '../notify-events.js'
import { environmentsOn } from './reboot.js'
import { planIsSpot } from './spot.js'
import { listLocationBuilds } from './store.js'
import type { LocationBuildRow } from './types.js'

export const SPOT_JOB = 'hub-location-spot'
export const SPOT_CRON = '*/5 * * * *'
export const SPOT_TABLE = 'nivaro_hub_location_spot'

/** What the instance looks like at AWS. null = gone (terminated and no longer listed, or never). */
export interface SpotInstanceSeen {
  status: string
  /** AWS's state reason code (Server.SpotInstanceShutdown …), when it gave one. */
  reason: string | null
}

export interface SpotRow {
  build_id: number
  driver_id: number | null
  state: 'running' | 'interrupted'
  instance_state: string | null
  reason: string | null
  since: Date | null
  interruptions: number
  notified_at: Date | null
  production_on_spot: boolean
  checked_at: Date | null
}

export interface SpotWatchDeps {
  now?: () => Date
  /** The box as AWS has it now; throws when AWS cannot be asked (the row is left alone). */
  readInstance?: (build: LocationBuildRow) => Promise<SpotInstanceSeen | null>
  /** The production environments on the driver now (keys). */
  productionOn?: (driverId: number) => Promise<string[]>
  /** App ids on the driver (whose owners are told). */
  appsOn?: (driverId: number) => Promise<number[]>
  notify?: typeof deliverHubNotice
  /** True while a Hub run replaces or resizes this location's box. */
  machineRunLive?: (driverId: number) => Promise<boolean>
}

const RUNNING = new Set(['running', 'pending'])

/** Interrupted = anything but running or starting (stopped, stopping, terminated, gone). */
export function judgeSpot(seen: SpotInstanceSeen | null): {
  state: 'running' | 'interrupted'
  instance_state: string
  reason: string | null
} {
  if (!seen) return { state: 'interrupted', instance_state: 'gone', reason: null }
  const status = String(seen.status || 'unknown').toLowerCase()
  return {
    state: RUNNING.has(status) ? 'running' : 'interrupted',
    instance_state: status.slice(0, 24),
    reason: seen.reason ? seen.reason.slice(0, 64) : null
  }
}

function rowOf(r: Record<string, unknown>): SpotRow {
  const date = (v: unknown) => (v == null ? null : new Date(v as string | Date))
  return {
    build_id: Number(r.build_id),
    driver_id: r.driver_id == null ? null : Number(r.driver_id),
    state: r.state === 'interrupted' ? 'interrupted' : 'running',
    instance_state: r.instance_state == null ? null : String(r.instance_state),
    reason: r.reason == null ? null : String(r.reason),
    since: date(r.since),
    interruptions: Number(r.interruptions ?? 0),
    notified_at: date(r.notified_at),
    production_on_spot: r.production_on_spot === true || r.production_on_spot === 1,
    checked_at: date(r.checked_at)
  }
}

async function tableThere(): Promise<boolean> {
  try {
    return await db.schema.hasTable(SPOT_TABLE)
  } catch {
    return false
  }
}

/** The spot row of one location build, or null (not watched yet, or not a spot location). */
export async function readSpotRow(buildId: number): Promise<SpotRow | null> {
  if (!(await tableThere())) return null
  const r = (await db(SPOT_TABLE).where({ build_id: buildId }).first()) as
    | Record<string, unknown>
    | undefined
  return r ? rowOf(r) : null
}

/** Every spot row (for the location list). */
export async function listSpotRows(): Promise<SpotRow[]> {
  if (!(await tableThere())) return []
  return ((await db(SPOT_TABLE).select('*')) as Array<Record<string, unknown>>).map(rowOf)
}

async function saveRow(row: SpotRow, now: Date): Promise<void> {
  const cols = {
    driver_id: row.driver_id,
    state: row.state,
    instance_state: row.instance_state,
    reason: row.reason,
    since: row.since,
    interruptions: row.interruptions,
    notified_at: row.notified_at,
    production_on_spot: row.production_on_spot,
    checked_at: row.checked_at,
    updated_at: now
  }
  const n = await db(SPOT_TABLE).where({ build_id: row.build_id }).update(cols)
  if (!n) await db(SPOT_TABLE).insert({ build_id: row.build_id, ...cols, created_at: now })
}

/** Marks a location running again after a machine replacement made a new box (no notice). */
export async function markSpotRunning(buildId: number, now = new Date()): Promise<void> {
  if (!(await tableThere())) return
  const have = await readSpotRow(buildId)
  if (!have) return
  await saveRow(
    { ...have, state: 'running', instance_state: 'running', reason: null, checked_at: now },
    now
  )
}

async function defaultReadInstance(build: LocationBuildRow): Promise<SpotInstanceSeen | null> {
  const externalId = build.made.instance_id
  if (!externalId) return null
  const region = (build.plan as { input?: { region?: string } } | null)?.input?.region ?? ''
  const { awsCtxForConnection } = await import('../providers/aws/reads.js')
  const { ensureCoreProviders } = await import('../providers/index.js')
  const { getProvider } = await import('../providers/registry.js')
  const { isNotFound } = await import('../providers/aws/client.js')
  ensureCoreProviders()
  const adapter = getProvider('aws')
  if (!adapter) throw new Error('The AWS provider is not available.')
  const { ctx } = await awsCtxForConnection(build.connection_id)
  try {
    const o = await adapter.observe({ ...ctx, region }, 'aws.ec2_instance', externalId)
    if (!o) return null
    const reason = o.fields?.state_reason
    return {
      status: String(o.status ?? 'unknown'),
      reason: typeof reason === 'string' ? reason : null
    }
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

async function defaultProductionOn(driverId: number): Promise<string[]> {
  const { envPolicy } = await import('../owner-access.js')
  const out: string[] = []
  for (const e of await environmentsOn(driverId)) {
    const p = await envPolicy(e.id).catch(() => null)
    if (p?.production) out.push(`${e.app}/${e.key}`)
  }
  return out
}

async function defaultAppsOn(driverId: number): Promise<number[]> {
  return [...new Set((await environmentsOn(driverId)).map((e) => e.app_id))]
}

async function defaultMachineRunLive(driverId: number): Promise<boolean> {
  const { REBOOT_FRESH_MS } = await import('./reboot-live.js')
  const row = await db('nivaro_hub_location_builds')
    .where({ driver_id: driverId, status: 'running' })
    .whereIn('kind', ['resize', 'machine_replace'])
    .where('heartbeat_at', '>=', new Date(Date.now() - REBOOT_FRESH_MS))
    .first('id')
  return !!row
}

const nameOf = (b: LocationBuildRow) =>
  String((b.plan as { input?: { name?: unknown } } | null)?.input?.name ?? b.key)

/**
 * One tick: every ready spot location read and judged. Answers what changed. A location AWS
 * cannot be asked about keeps its row as it was (unknown is not an interruption).
 */
export async function spotWatchTick(deps: SpotWatchDeps = {}): Promise<{
  checked: number
  interrupted: number[]
  back: number[]
  production: number[]
}> {
  const out = {
    checked: 0,
    interrupted: [] as number[],
    back: [] as number[],
    production: [] as number[]
  }
  if (!(await tableThere())) return out
  const now = (deps.now ?? (() => new Date()))()
  const notify = deps.notify ?? deliverHubNotice
  const builds = (await listLocationBuilds()).filter(
    (b) => b.kind === 'build' && b.status === 'ready' && b.driver_id != null && planIsSpot(b.plan)
  )
  for (const b of builds) {
    const driverId = b.driver_id as number
    if (await (deps.machineRunLive ?? defaultMachineRunLive)(driverId).catch(() => false)) continue
    let seen: SpotInstanceSeen | null
    try {
      seen = await (deps.readInstance ?? defaultReadInstance)(b)
    } catch {
      continue
    }
    out.checked++
    const judged = judgeSpot(seen)
    const before = (await readSpotRow(b.id)) ?? {
      build_id: b.id,
      driver_id: driverId,
      state: 'running' as const,
      instance_state: null,
      reason: null,
      since: null,
      interruptions: 0,
      notified_at: null,
      production_on_spot: false,
      checked_at: null
    }
    const row: SpotRow = {
      ...before,
      driver_id: driverId,
      instance_state: judged.instance_state,
      reason: judged.reason,
      checked_at: now
    }
    const path = `/hub/drivers/aws/${b.id}`
    const people = async () => {
      const ids = new Set<string>(await hubAdminRecipients().catch(() => [] as string[]))
      for (const appId of await (deps.appsOn ?? defaultAppsOn)(driverId).catch(() => []))
        for (const id of await hubEventRecipients(appId).catch(() => [] as string[])) ids.add(id)
      return [...ids]
    }
    if (judged.state === 'interrupted' && before.state !== 'interrupted') {
      row.state = 'interrupted'
      row.since = now
      row.interruptions = before.interruptions + 1
      row.notified_at = now
      out.interrupted.push(b.id)
      await notify(await people(), {
        subject: `Deploy location ${nameOf(b)} was stopped by AWS (spot)`,
        message: `AWS took back the spot capacity of deploy location ${nameOf(b)} (its machine is ${judged.instance_state}${judged.reason ? `, ${judged.reason}` : ''}). The apps on it are down until AWS starts the machine again, which it does by itself when capacity returns. To get them back sooner, use Retry machine on the location page (a new machine: data kept only on the old machine is lost).`,
        path,
        urgent: true,
        source: { kind: 'hub', label: 'location-spot', id: b.id },
        why: 'You are a Hub administrator or an owner of an app on this deploy location.'
      }).catch(() => 0)
    } else if (judged.state === 'running' && before.state === 'interrupted') {
      row.state = 'running'
      out.back.push(b.id)
      await notify(await people(), {
        subject: `Deploy location ${nameOf(b)} is running again`,
        message: `AWS started the spot machine of deploy location ${nameOf(b)} again. Its apps come back on their own within a few minutes.`,
        path,
        urgent: false,
        source: { kind: 'hub', label: 'location-spot', id: b.id },
        why: 'You are a Hub administrator or an owner of an app on this deploy location.'
      }).catch(() => 0)
    } else row.state = judged.state

    // The backstop: something on it counts as production now.
    const prod = await (deps.productionOn ?? defaultProductionOn)(driverId).catch(() => [])
    const flagged = prod.length > 0
    if (flagged && !before.production_on_spot) {
      out.production.push(b.id)
      await notify(await hubAdminRecipients().catch(() => [] as string[]), {
        subject: `Production on spot deploy location ${nameOf(b)}`,
        message: `${prod.join(', ')} now counts as production, but deploy location ${nameOf(b)} runs on a spot machine that AWS may stop at any time. Move it to an on-demand location, or mark it "not production" if it is not.`,
        path,
        urgent: true,
        source: { kind: 'hub', label: 'location-spot', id: b.id },
        why: 'You are a Hub administrator.'
      }).catch(() => 0)
    }
    row.production_on_spot = flagged
    await saveRow(row, now)
  }
  return out
}

/** Registers the job (Hub only); the cron plugin holds the leader lease and the tick switch. */
export function registerSpotWatchCron(app: FastifyInstance): void {
  if (!hubModeEnabled() || !app.cron) return
  app.cron.schedule(
    'hub-location-spot', // a literal: cron-scope.guard reads the id from the source
    SPOT_CRON,
    async () => {
      if (!hubModeEnabled()) return
      const { closeStaleMachineRuns } = await import('./machine-run.js')
      await closeStaleMachineRuns().catch(() => 0)
      const r = await spotWatchTick()
      if (r.interrupted.length || r.back.length || r.production.length)
        app.log.info(
          `${SPOT_JOB}: ${r.interrupted.length} interrupted, ${r.back.length} back, ${r.production.length} production on spot`
        )
    },
    {
      quiet: true,
      idempotent: 'safe',
      description:
        'Every 5 minutes (Hub only) — closes machine resizes and replacements a stopped Hub left running, and reads the machine of every AWS deploy location that runs on spot: a machine AWS stopped or took away marks the location degraded and tells the owners of its apps and the Hub administrators once; a machine back running tells them it is back. Also flags an environment on a spot location that now counts as production.'
    }
  )
}
