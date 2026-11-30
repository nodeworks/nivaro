// Hub deploy location reboots (Hub agent 0.2.8): which runs may not overlap a reboot.
//
// Both directions of one rule: a reboot never starts while a deploy, Apply now, move, scale
// run, app creation or shared upgrade is live on an environment of the machine
// (runsInProgressOn → plan blocker RUN_IN_PROGRESS), and none of those writes to the machine's
// agent while a reboot of it is live (rebootLiveOn → LOCATION_REBOOTING, judged where every
// stack write is prepared). A run counts as live while its heartbeat is fresh: a run whose
// process died stops counting (each feature heals its own rows).
import { db } from '../../../db/index.js'

/** A reboot row beats at least every poll and around every agent call; older = it died. */
export const REBOOT_FRESH_MS = 3 * 60_000
/** A deploy / move / scale / creation / upgrade with no heartbeat for this long has died. */
export const RUN_FRESH_MS = 15 * 60_000

const BUILDS = 'nivaro_hub_location_builds'

async function tableThere(t: string): Promise<boolean> {
  try {
    return await db.schema.hasTable(t)
  } catch {
    return false
  }
}

/** The live reboot row on this driver (heartbeat-fresh), or null. */
export async function rebootLiveOn(driverId: number, now = Date.now()): Promise<number | null> {
  if (!(await tableThere(BUILDS))) return null
  const rows = (await db(BUILDS)
    .where({ driver_id: driverId, status: 'running' })
    // A resize or a machine replacement restarts or replaces the box too (loccost).
    .whereIn('kind', ['reboot', 'resize', 'machine_replace'])
    .where('heartbeat_at', '>=', new Date(now - REBOOT_FRESH_MS))
    .select('id', 'made')) as Array<{ id: number; made: unknown }>
  // A new machine that is done with the box (re-pinned) and only re-applies its stacks no longer
  // holds stack writes back: its own Apply now must run (loccost, made.machine_done).
  const live = rows.find((r) => !machineDone(r.made))
  return live ? Number(live.id) : null
}

/** True when a machine run's `made` says it is done with the box (`machine_done`). */
export function machineDone(made: unknown): boolean {
  let m = made
  if (typeof m === 'string') {
    try {
      m = JSON.parse(m)
    } catch {
      return false
    }
  }
  return !!m && typeof m === 'object' && (m as { machine_done?: unknown }).machine_done === true
}

/**
 * Live runs touching these environments or shared deployments, in words ("a deploy of #12"),
 * empty when none. Fails closed: a table that cannot be read counts as a run in progress.
 */
export async function runsInProgressOn(
  envIds: number[],
  sharedIds: number[],
  now = Date.now()
): Promise<string[]> {
  const fresh = new Date(now - RUN_FRESH_MS)
  const out: string[] = []
  const look = async (
    table: string,
    words: string,
    build: (q: ReturnType<typeof db>) => ReturnType<typeof db>
  ) => {
    if (!(await tableThere(table))) return
    try {
      const rows = (await build(db(table)).select('id')) as Array<{ id: number }>
      if (rows.length) out.push(`${words} (${rows.map((r) => `#${r.id}`).join(', ')})`)
    } catch {
      out.push(`${words} (unreadable)`)
    }
  }
  if (envIds.length) {
    await look('nivaro_hub_deploys', 'a deploy', (q) =>
      q
        .whereIn('environment_id', envIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
    await look('nivaro_hub_moves', 'a move', (q) =>
      q
        .whereIn('environment_id', envIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
    await look('nivaro_hub_creations', 'an app creation', (q) =>
      q
        .whereIn('environment_id', envIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
    await look('nivaro_hub_scale_runs', 'a scale run', (q) =>
      q
        .where('target_kind', 'environment')
        .whereIn('target_id', envIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
  }
  if (sharedIds.length) {
    await look('nivaro_hub_shared_deploys', 'a shared deployment upgrade', (q) =>
      q
        .whereIn('shared_deployment_id', sharedIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
    await look('nivaro_hub_scale_runs', 'a scale run', (q) =>
      q
        .where('target_kind', 'shared')
        .whereIn('target_id', sharedIds)
        .where('status', 'running')
        .where('heartbeat_at', '>=', fresh)
    )
  }
  return out
}
