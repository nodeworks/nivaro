// Deploy-location build rows (migration 587): insert, read, patch, list, plus the lock keys the
// runner uses. The lock and cancel-flag helpers are the creation run's (create/store.ts) and are
// imported where the runner needs them; only the key builders are new here. Secrets stay sealed
// inside `made`.
import type { Knex } from 'knex'
import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { selectInChunks } from '../../db-batch.js'
import type { LocationBuildRow, LocationMade, LocationStepState } from './types.js'

export const LOCATION_BUILDS = 'nivaro_hub_location_builds'

export const locationLockKey = (id: number) => `nvr:hub:location:${id}`
/** One agent update at a time per driver (held for the whole run). */
export const locationAgentLockKey = (driverId: number) => `nvr:hub:location-agent:${driverId}`
export const LOCATION_START_LOCK_KEY = 'nvr:hub:location-start'

export type LocationBuildInsert = Omit<
  LocationBuildRow,
  'id' | 'created_at' | 'updated_at' | 'heartbeat_at' | 'error_code' | 'error_text'
> &
  Partial<Pick<LocationBuildRow, 'heartbeat_at' | 'error_code' | 'error_text'>>

export type LocationBuildPatch = Partial<
  Omit<LocationBuildRow, 'id' | 'key' | 'created_at' | 'updated_at'>
>

const JSON_COLUMNS: readonly string[] = ['plan', 'made', 'steps']

/** A JSON text column read back; SQLite and SQL Server give text, Postgres may give an object. */
function parseColumn<T>(raw: unknown, fallback: T): T {
  if (raw == null || raw === '') return fallback
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v)

/**
 * `made` as stored, with the three lists always their own shape: a stored null (or any other
 * shape) reads as empty, so the change engine's origin gate never meets a TypeError.
 */
function normaliseMade(raw: unknown): LocationMade {
  const m = isPlainObject(raw) ? (raw as Partial<LocationMade>) : {}
  return {
    ...m,
    resources: isPlainObject(m.resources) ? (m.resources as Record<string, number>) : {},
    adopted: Array.isArray(m.adopted) ? m.adopted : [],
    change_ids: isPlainObject(m.change_ids) ? (m.change_ids as Record<string, number>) : {}
  }
}

function fromRow(r: Record<string, unknown>): LocationBuildRow {
  const made = parseColumn<unknown>(r.made, {})
  const steps = parseColumn<LocationStepState[]>(r.steps, [])
  return {
    id: Number(r.id),
    key: String(r.key),
    connection_id: Number(r.connection_id),
    kind: r.kind as LocationBuildRow['kind'],
    driver_id: r.driver_id == null ? null : Number(r.driver_id),
    status: r.status as LocationBuildRow['status'],
    plan: parseColumn<unknown>(r.plan, null),
    plan_hash: String(r.plan_hash),
    made: normaliseMade(made),
    steps: Array.isArray(steps) ? steps : [],
    error_code: (r.error_code as string | null) ?? null,
    error_text: (r.error_text as string | null) ?? null,
    heartbeat_at: r.heartbeat_at ? new Date(r.heartbeat_at as string | Date) : null,
    created_by: (r.created_by as string | null) ?? null,
    created_at: new Date(r.created_at as string | Date),
    updated_at: new Date(r.updated_at as string | Date)
  }
}

function toColumns(o: object): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue
    out[k] = JSON_COLUMNS.includes(k) ? JSON.stringify(v) : v
  }
  return out
}

export async function insertLocationBuild(row: LocationBuildInsert, k: Knex = db): Promise<number> {
  const now = new Date()
  return Number(
    await insertReturningId(k, LOCATION_BUILDS, {
      ...toColumns(row),
      created_at: now,
      updated_at: now
    })
  )
}

export async function readLocationBuild(
  id: number,
  k: Knex = db
): Promise<LocationBuildRow | null> {
  if (!Number.isInteger(id)) return null
  const r = (await k(LOCATION_BUILDS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? fromRow(r) : null
}

export async function patchLocationBuild(
  id: number,
  patch: LocationBuildPatch,
  k: Knex = db
): Promise<void> {
  await k(LOCATION_BUILDS)
    .where({ id })
    .update({ ...toColumns(patch), updated_at: new Date() })
}

export async function listLocationBuilds(k: Knex = db): Promise<LocationBuildRow[]> {
  const rows = (await k(LOCATION_BUILDS).orderBy('id', 'desc')) as Array<Record<string, unknown>>
  return rows.map(fromRow)
}

/**
 * A build as the change engine's flow hooks read it: the row plus the resource ids it made,
 * flattened from `made.resources`. Null for a missing row.
 */
export async function locationBuildSource(
  id: number,
  k: Knex = db
): Promise<(LocationBuildRow & { made_resource_ids: number[] }) | null> {
  const row = await readLocationBuild(id, k)
  if (!row) return null
  // Pending rows (a create that did not finish) are the build's own too: its retry re-applies
  // them as an update, which the origin gate allows only for the build's own parts.
  const pending = isPlainObject(row.made.pending) ? Object.values(row.made.pending) : []
  const ids = [...Object.values(row.made.resources), ...pending]
  return { ...row, made_resource_ids: [...new Set(ids.map(Number))] }
}

/**
 * The newest run-rate sample per managed resource, in cents a month (no feed yet, or an unreadable
 * table = no entry). One grouped read per 500 ids: the newest row per resource is picked in SQL,
 * never by reading every sample (the feed keeps one row per 15 minutes for 400 days).
 */
export async function locationMonthlyCents(ids: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  const wanted = [...new Set(ids.filter((id) => Number.isInteger(id)))]
  if (!wanted.length) return out
  try {
    if (!(await db.schema.hasTable('nivaro_hub_cost_runrate'))) return out
    const rows = (await selectInChunks(wanted, 500, (chunk) => {
      const latest = db('nivaro_hub_cost_runrate')
        .where('kind', 'resource')
        .whereIn('resource_id', chunk)
        .groupBy('resource_id')
        .select('resource_id')
        .max({ at: 'sampled_at' })
      return db('nivaro_hub_cost_runrate as r')
        .join(latest.as('m'), function () {
          this.on('m.resource_id', '=', 'r.resource_id').andOn('m.at', '=', 'r.sampled_at')
        })
        .where('r.kind', 'resource')
        .select('r.resource_id', 'r.monthly_cents')
    })) as Array<{ resource_id: number; monthly_cents: number | string }>
    for (const r of rows) out.set(Number(r.resource_id), Number(r.monthly_cents))
  } catch {
    // The cost is shown, never judged: an unreadable feed shows no figure.
  }
  return out
}
