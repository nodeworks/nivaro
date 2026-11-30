// Hub deploy location (AWS), spot machines (Hub program 2, loccost): which locations run on spot,
// and the one rule that keeps production off them, judged in both directions:
//
//   - a spot machine is never planned for a location that carries production (machine-replace.ts
//     refuses SPOT_PRODUCTION at plan and at start);
//   - nothing production is placed on a spot location afterwards: environment create / update
//     (its placement or its production flag), a placement's driver change, Create app onto a
//     location, a move or a host move onto it, an environment placed on a shared deployment whose
//     stack runs there (each caller asks `spotPlacementRefusal`).
//
// "Production" is THE production rule (owner-access.ts productionMap): a flag, a production word
// in the key, the app's own report, anything after the first production environment, and the
// last environment of an app unless an administrator marked it "not production". The automatic
// part can change without anyone placing anything (a newer environment added before it): the spot
// watch (spot-watch.ts) flags that on the location as `production_on_spot`.
import type { Knex } from 'knex'
import { db } from '../../../db/index.js'
import { type EnvOrder, isProductionEnv, reportedEnvironment } from '../owner-access.js'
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
 * The spot location a driver belongs to, or null (not a location, removed, or on demand). Reads
 * the build row the driver names; an unreadable table answers null (nothing to refuse).
 */
export async function spotLocationOfDriver(
  driverId: number | null | undefined,
  k: Knex = db
): Promise<{ buildId: number; key: string; name: string } | null> {
  if (driverId == null || !Number.isInteger(Number(driverId))) return null
  try {
    const rows = (await k(LOCATION_BUILDS)
      .where({ driver_id: Number(driverId), kind: 'build' })
      .whereNot({ status: 'removed' })
      .select('id', 'key', 'plan')) as Array<{ id: number; key: string; plan: unknown }>
    for (const r of rows) {
      const plan = parse(r.plan)
      if (planIsSpot(plan))
        return {
          buildId: Number(r.id),
          key: String(r.key),
          name: String((plan?.input as { name?: unknown } | undefined)?.name ?? r.key)
        }
    }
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

/** The environments of one app as the production rule reads them (archived ones included). */
async function appEnvs(appId: number, k: Knex): Promise<EnvOrder[]> {
  const rows = (await k('nivaro_hub_environments')
    .where({ app_id: appId })
    .select('id', 'key', 'position', 'status', 'production')) as Array<Record<string, unknown>>
  return rows.map((e) => ({
    id: Number(e.id),
    key: String(e.key),
    position: Number(e.position ?? 0),
    status: e.status == null ? null : String(e.status),
    production:
      e.production === true || e.production === 1 || e.production === '1'
        ? true
        : e.production === false || e.production === 0 || e.production === '0'
          ? false
          : null
  }))
}

/**
 * Whether this environment counts as production, as it WILL be after the write being judged
 * (`next` = the fields the write sets; an environment not yet written has id <= 0). Fails closed:
 * an unreadable app counts as production.
 */
export async function wouldBeProduction(
  env: { id: number; app_id: number; key: string; position?: number | null },
  next: { production?: boolean | null; status?: string | null } = {},
  k: Knex = db
): Promise<boolean> {
  try {
    const all = await appEnvs(Number(env.app_id), k)
    // The app's own report only ever adds production (bounded, null when unknown).
    for (const e of all) e.reported = await reportedEnvironment(e.id).catch(() => null)
    const have = all.find((e) => e.id === env.id)
    const me: EnvOrder = {
      id: env.id > 0 ? env.id : -1,
      key: env.key,
      position: Number(env.position ?? have?.position ?? Number.MAX_SAFE_INTEGER),
      status: next.status !== undefined ? next.status : (have?.status ?? null),
      production: next.production !== undefined ? next.production : (have?.production ?? null)
    }
    return isProductionEnv(me, all)
  } catch {
    return true
  }
}

/**
 * The refusal for placing these environments on this driver (null = allowed): the driver belongs
 * to a spot location and one of them counts as production. `envs` carry what the write will set.
 */
export async function spotPlacementRefusal(
  driverId: number | null | undefined,
  envs: Array<{
    id: number
    app_id: number
    key: string
    position?: number | null
    production?: boolean | null
  }>,
  k: Knex = db
): Promise<SpotRefusal | null> {
  const spot = await spotLocationOfDriver(driverId, k)
  if (!spot || !envs.length) return null
  const hits: string[] = []
  for (const e of envs)
    if (
      await wouldBeProduction(e, e.production !== undefined ? { production: e.production } : {}, k)
    )
      hits.push(e.key)
  if (!hits.length) return null
  return {
    status: 409,
    code: SPOT_PRODUCTION,
    message: spotProductionMessage(spot.name, hits)
  }
}

/**
 * The environments on a driver as the placement code knows them: dedicated placements on it and
 * shared deployments whose stack runs on it. Used by the refusal of a placement's driver change
 * and of placing on a shared deployment.
 */
export async function environmentsOfPlacement(
  placementId: number,
  k: Knex = db
): Promise<Array<{ id: number; app_id: number; key: string; position: number }>> {
  const rows = (await k('nivaro_hub_environments')
    .where({ placement_id: placementId })
    .select('id', 'app_id', 'key', 'position')) as Array<Record<string, unknown>>
  return rows.map((r) => ({
    id: Number(r.id),
    app_id: Number(r.app_id),
    key: String(r.key),
    position: Number(r.position ?? 0)
  }))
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

/** One environment as the refusal reads it (null = no such environment). */
async function envFacts(
  envId: number,
  k: Knex = db
): Promise<{ id: number; app_id: number; key: string; position: number } | null> {
  const r = (await k('nivaro_hub_environments')
    .where({ id: envId })
    .first('id', 'app_id', 'key', 'position')) as Record<string, unknown> | undefined
  return r
    ? {
        id: Number(r.id),
        app_id: Number(r.app_id),
        key: String(r.key),
        position: Number(r.position ?? 0)
      }
    : null
}

/** The refusal for putting environment `envId` onto `driverId` (null = allowed). */
export async function spotEnvironmentRefusal(
  envId: number,
  driverId: number | null | undefined,
  k: Knex = db
): Promise<SpotRefusal | null> {
  if (driverId == null) return null
  const env = await envFacts(envId, k)
  return env ? spotPlacementRefusal(driverId, [env], k) : null
}

/**
 * A move's target ({kind: 'shared', shared_id} | {kind: 'dedicated', placement_id}, as the move
 * routes take it): the refusal for moving a production environment onto a spot location.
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
