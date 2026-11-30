// Hub deploy location (AWS), spot machines (Hub program 2, loccost): which locations run on spot,
// and the ONE rule that keeps production off them.
//
// `spotProductionRefusal(appId, change)` judges a whole app as it will be after a write: THE
// production rule (owner-access.ts productionMap — a flag, a production word in the key, the
// app's own report, anything after the first production environment, and the last environment
// unless marked "not production") is computed over every environment of the app with the write
// applied, and any environment that would then sit on a spot location AND count as production
// refuses the write. A write to a SIBLING can flip an environment on spot to production (a flag
// set on an earlier one, the last one deleted or archived, a reorder), so every environment write
// is judged this way, never only the one being written.
//
// Callers (every path that places an environment or changes what counts as production):
// environment create / update / delete and the production flag (routes/hub.ts, hub-people.ts),
// a placement's driver change, the move service (planFor + startMove: the route, capacity
// rebalance and any later caller), placing on a shared deployment (shared/place.ts), a host
// placement (placement/regions.ts), and Create app (create/plan.ts, for a Docker location and a
// shared deployment whose stack runs on one). A spot machine is never planned for a location that
// carries production (machine-replace.ts). The spot watch flags anything that slips through.
import type { Knex } from 'knex'
import { db } from '../../../db/index.js'
import {
  appEnvironments,
  type EnvOrder,
  flagOf,
  productionMap,
  reportedEnvironment
} from '../owner-access.js'
import { LOCATION_BUILDS } from './store.js'

export const SPOT_PRODUCTION = 'SPOT_PRODUCTION'

export interface SpotRefusal {
  status: 409
  code: typeof SPOT_PRODUCTION
  message: string
}

const parse = (raw: unknown): Record<string, unknown> | null => {
  if (raw == null || raw === '') return null
  if (typeof raw === 'object') return raw as Record<string, unknown>
  try {
    return JSON.parse(String(raw)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** True when a build's plan runs its machine on spot. */
export function planIsSpot(plan: unknown): boolean {
  const input = (plan as { input?: { market?: unknown } } | null)?.input
  return input?.market === 'spot'
}

/**
 * The spot location a driver belongs to, or null (not a location, removed, or on demand). A
 * location whose machine is being REPLACED by a spot one counts as spot already (the new box may
 * be live before the build's record follows it). An unreadable table answers null.
 */
export async function spotLocationOfDriver(
  driverId: number | null | undefined,
  k: Knex = db
): Promise<{ buildId: number; key: string; name: string } | null> {
  if (driverId == null || !Number.isInteger(Number(driverId))) return null
  try {
    const rows = (await k(LOCATION_BUILDS)
      .where({ driver_id: Number(driverId) })
      .whereIn('kind', ['build', 'machine_replace'])
      .whereNot({ status: 'removed' })
      .select('id', 'key', 'kind', 'status', 'plan')) as Array<{
      id: number
      key: string
      kind: string
      status: string
      plan: unknown
    }>
    const build = rows.find((r) => r.kind === 'build')
    if (!build) return null
    const plan = parse(build.plan)
    const name = String((plan?.input as { name?: unknown } | undefined)?.name ?? build.key)
    const replacing = rows.some(
      (r) =>
        r.kind === 'machine_replace' &&
        r.status === 'running' &&
        (parse(r.plan)?.to as { market?: unknown } | undefined)?.market === 'spot'
    )
    if (planIsSpot(plan) || replacing) return { buildId: Number(build.id), key: build.key, name }
  } catch {
    return null
  }
  return null
}

/** The sentence every refusal uses, naming the location and the environment(s). */
export function spotProductionMessage(location: string, envs: string[]): string {
  const which = envs.length ? ` (${envs.join(', ')})` : ''
  return `Deploy location ${location} runs on a spot machine, which AWS may stop at any time, so it never carries production${which}. Place production on an on-demand location, or mark the environment "not production" if it is not.`
}

/** The driver a shared deployment's stack runs on (null = none or no such deployment). */
export async function sharedDeploymentDriver(
  sharedId: number | null | undefined,
  k: Knex = db
): Promise<number | null> {
  if (sharedId == null) return null
  try {
    const r = (await k('nivaro_hub_shared_deployments')
      .where({ id: Number(sharedId) })
      .first('driver_id')) as { driver_id: unknown } | undefined
    return r?.driver_id == null ? null : Number(r.driver_id)
  } catch {
    return null
  }
}

/** The driver a placement points at, directly (dedicated) or through its shared deployment. */
export async function placementDriver(
  placementId: number | null | undefined,
  k: Knex = db
): Promise<number | null> {
  if (placementId == null) return null
  const p = (await k('nivaro_hub_placements')
    .where({ id: Number(placementId) })
    .first('*')) as Record<string, unknown> | undefined
  if (!p) return null
  if (p.kind === 'shared') return sharedDeploymentDriver(p.shared_deployment_id as number, k)
  return p.driver_id == null || Number(p.driver_id) <= 0 ? null : Number(p.driver_id)
}

/**
 * One write to an app's environments, as the refusal applies it: an environment written (a new
 * one has `id` <= 0; only the fields the write sets), or one removed.
 */
export type EnvWrite =
  | {
      env: {
        id: number
        key?: string
        position?: number | null
        status?: string | null
        production?: boolean | null
        /** The placement it will name (undefined = unchanged). */
        placement_id?: number | null
        /** Or the driver it will run on directly (a move / host placement before its row exists). */
        driver_id?: number | null
      }
    }
  | { remove: number }

type Judged = EnvOrder & { placement_id: number | null; driver_id?: number | null }

/**
 * THE one spot check: the app with `writes` applied, judged by the production rule; an
 * environment that would then count as production on a spot location refuses (null = allowed).
 * Fails closed: an app that cannot be read refuses only when one of its environments is on spot.
 */
export async function spotProductionRefusal(
  appId: number,
  writes: EnvWrite[],
  k: Knex = db
): Promise<SpotRefusal | null> {
  const base = await appEnvironments(Number(appId))
  const placements = (await k('nivaro_hub_environments')
    .where({ app_id: Number(appId) })
    .select('id', 'placement_id')) as Array<{ id: number; placement_id: number | null }>
  const placeOf = new Map(placements.map((p) => [Number(p.id), p.placement_id]))
  let list: Judged[] = base.map((e) => ({
    ...e,
    placement_id: placeOf.get(e.id) == null ? null : Number(placeOf.get(e.id))
  }))
  for (const w of writes) {
    if ('remove' in w) {
      list = list.filter((e) => e.id !== Number(w.remove))
      continue
    }
    const x = w.env
    const id = x.id > 0 ? Number(x.id) : -1 - list.filter((e) => e.id < 0).length
    const have = list.find((e) => e.id === id)
    const next: Judged = {
      id,
      key: x.key ?? have?.key ?? '',
      position:
        x.position != null
          ? Number(x.position)
          : (have?.position ?? Math.max(0, ...list.map((e) => e.position + 1))),
      status: x.status !== undefined ? x.status : (have?.status ?? null),
      production: x.production !== undefined ? flagOf(x.production) : (have?.production ?? null),
      placement_id: x.placement_id !== undefined ? x.placement_id : (have?.placement_id ?? null),
      ...(x.driver_id !== undefined ? { driver_id: x.driver_id } : {})
    }
    list = have ? list.map((e) => (e.id === id ? next : e)) : [...list, next]
  }
  // Which environments sit on a spot location after the write.
  const onSpot = new Map<number, string>()
  for (const e of list) {
    if (String(e.status ?? '').toLowerCase() === 'archived') continue
    const driverId =
      e.driver_id !== undefined ? e.driver_id : await placementDriver(e.placement_id, k)
    const spot = await spotLocationOfDriver(driverId, k)
    if (spot) onSpot.set(e.id, spot.name)
  }
  if (!onSpot.size) return null
  for (const e of list) if (e.id > 0) e.reported = await reportedEnvironment(e.id).catch(() => null)
  const prod = productionMap(list)
  const hits = list.filter((e) => onSpot.has(e.id) && prod.get(e.id) !== false)
  if (!hits.length) return null
  const location = onSpot.get(hits[0].id) as string
  return {
    status: 409,
    code: SPOT_PRODUCTION,
    message: spotProductionMessage(
      location,
      hits.map((e) => e.key)
    )
  }
}

/** The app of an environment (null = none). */
async function appOf(envId: number, k: Knex = db): Promise<number | null> {
  const r = (await k('nivaro_hub_environments').where({ id: envId }).first('app_id')) as
    | { app_id: number }
    | undefined
  return r ? Number(r.app_id) : null
}

/** The refusal for putting environment `envId` onto `driverId` (null = allowed). */
export async function spotEnvironmentRefusal(
  envId: number,
  driverId: number | null | undefined,
  k: Knex = db
): Promise<SpotRefusal | null> {
  if (driverId == null) return null
  const appId = await appOf(envId, k)
  return appId == null
    ? null
    : spotProductionRefusal(appId, [{ env: { id: envId, driver_id: driverId } }], k)
}

/**
 * A move's target ({kind: 'shared', shared_id} | {kind: 'dedicated', placement_id}, as the move
 * service takes it): the refusal for moving a production environment onto a spot location.
 */
export async function spotMoveRefusal(envId: number, to: unknown): Promise<SpotRefusal | null> {
  const t = (to && typeof to === 'object' ? to : {}) as Record<string, unknown>
  const driverId =
    t.kind === 'shared'
      ? await sharedDeploymentDriver(Number(t.shared_id))
      : t.kind === 'dedicated' && Number.isInteger(Number(t.placement_id))
        ? await placementDriver(Number(t.placement_id))
        : null
  return spotEnvironmentRefusal(envId, driverId)
}

/** A placement's driver change: every live environment naming it, judged on the new driver. */
export async function spotPlacementDriverRefusal(
  placementId: number,
  driverId: number | null,
  k: Knex = db
): Promise<SpotRefusal | null> {
  const rows = (await k('nivaro_hub_environments')
    .where({ placement_id: placementId })
    .where((q) => q.whereNull('status').orWhereNot('status', 'archived'))
    .select('id', 'app_id')) as Array<{ id: number; app_id: number }>
  for (const r of rows) {
    const refused = await spotProductionRefusal(
      Number(r.app_id),
      [{ env: { id: Number(r.id), driver_id: driverId } }],
      k
    )
    if (refused) return refused
  }
  return null
}
