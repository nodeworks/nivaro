import { db } from '../../../db/index.js'

/**
 * hubx failover (migration 597): the standby row of an environment — where its standby stack runs,
 * which database copy stands by, the last lag reading, the drill cadence and its measured figures.
 * One row per environment (unique); a removed standby keeps its row (status `removed`) so its
 * history stays readable until a new one is set up over it.
 */

export const STANDBYS = 'nivaro_hub_standbys'

export type StandbyStatus =
  | 'planned'
  | 'setting_up'
  | 'ready'
  | 'degraded'
  | 'failing_over'
  | 'failed_over'
  | 'removing'
  | 'removed'

export type StandbyDbKind = 'rds_replica' | 'neon_replica'

export interface StandbyRow {
  id: number
  environment_id: number
  app_id: number
  status: StandbyStatus
  placement_id: number | null
  driver_id: number | null
  stack: string | null
  primary_placement_id: number | null
  db_kind: StandbyDbKind
  db_resource_id: number | null
  db_source_resource_id: number | null
  old_db_resource_id: number | null
  lag_seconds: number | null
  lag_at: string | null
  lag_note: string | null
  cost_monthly_cents: number | null
  cost_currency: string | null
  dns_ttl: number | null
  drill_every_days: number | null
  last_drill_run_id: number | null
  last_drill_at: string | null
  last_rto_seconds: number | null
  last_rpo_seconds: number | null
  drill_reminded_at: string | null
  last_failover_run_id: number | null
  failed_over_at: string | null
  switch_back_at: string | null
  switch_back_by: string | null
  last_setup_run_id: number | null
  created_by: string | null
  created_at: string | null
  updated_at: string | null
}

/** A standby that exists (anything but removed). */
export const LIVE_STATUSES: readonly StandbyStatus[] = [
  'planned',
  'setting_up',
  'ready',
  'degraded',
  'failing_over',
  'failed_over',
  'removing'
]

const n = (v: unknown): number | null =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null
  // SQLite hands a datetime back as epoch milliseconds (a number, or its text).
  const d =
    v instanceof Date
      ? v
      : typeof v === 'number' || /^\d{10,}$/.test(String(v))
        ? new Date(Number(v))
        : new Date(String(v))
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

export function standbyFromRow(r: Record<string, unknown>): StandbyRow {
  return {
    id: Number(r.id),
    environment_id: Number(r.environment_id),
    app_id: Number(r.app_id),
    status: String(r.status) as StandbyStatus,
    placement_id: n(r.placement_id),
    driver_id: n(r.driver_id),
    stack: s(r.stack),
    primary_placement_id: n(r.primary_placement_id),
    db_kind: String(r.db_kind) as StandbyDbKind,
    db_resource_id: n(r.db_resource_id),
    db_source_resource_id: n(r.db_source_resource_id),
    old_db_resource_id: n(r.old_db_resource_id),
    lag_seconds: n(r.lag_seconds),
    lag_at: iso(r.lag_at),
    lag_note: s(r.lag_note),
    cost_monthly_cents: n(r.cost_monthly_cents),
    cost_currency: s(r.cost_currency),
    dns_ttl: n(r.dns_ttl),
    drill_every_days: n(r.drill_every_days),
    last_drill_run_id: n(r.last_drill_run_id),
    last_drill_at: iso(r.last_drill_at),
    last_rto_seconds: n(r.last_rto_seconds),
    last_rpo_seconds: n(r.last_rpo_seconds),
    drill_reminded_at: iso(r.drill_reminded_at),
    last_failover_run_id: n(r.last_failover_run_id),
    failed_over_at: iso(r.failed_over_at),
    switch_back_at: iso(r.switch_back_at),
    switch_back_by: s(r.switch_back_by),
    last_setup_run_id: n(r.last_setup_run_id),
    created_by: s(r.created_by),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at)
  }
}

export async function readStandby(envId: number): Promise<StandbyRow | null> {
  const r = (await db(STANDBYS).where({ environment_id: envId }).first()) as
    | Record<string, unknown>
    | undefined
  return r ? standbyFromRow(r) : null
}

export async function listStandbys(statuses?: readonly StandbyStatus[]): Promise<StandbyRow[]> {
  const q = db(STANDBYS).orderBy('id')
  if (statuses?.length) q.whereIn('status', [...statuses])
  return ((await q) as Array<Record<string, unknown>>).map(standbyFromRow)
}

type Writable = Partial<Omit<StandbyRow, 'id' | 'created_at' | 'updated_at'>>

const toCols = (p: Writable): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined) continue
    if (/_at$/.test(k) && typeof v === 'string') out[k] = new Date(v)
    else out[k] = v
  }
  return out
}

/** Inserts or replaces the environment's standby row (one per environment). */
export async function upsertStandby(
  envId: number,
  appId: number,
  patch: Writable & { db_kind: StandbyDbKind }
): Promise<StandbyRow> {
  const now = new Date()
  const have = await readStandby(envId)
  if (have)
    await db(STANDBYS)
      .where({ id: have.id })
      .update({ ...toCols(patch), app_id: appId, updated_at: now })
  else
    await db(STANDBYS).insert({
      ...toCols(patch),
      environment_id: envId,
      app_id: appId,
      created_at: now,
      updated_at: now
    })
  return (await readStandby(envId)) as StandbyRow
}

export async function patchStandby(envId: number, patch: Writable): Promise<void> {
  await db(STANDBYS)
    .where({ environment_id: envId })
    .update({ ...toCols(patch), updated_at: new Date() })
}
