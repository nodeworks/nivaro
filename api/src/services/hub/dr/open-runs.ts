import type { Knex } from 'knex'
import { db } from '../../../db/index.js'

/**
 * The Hub's run tables and the statuses that mean "a process is (or was) driving this right
 * now". Used two ways in disaster recovery:
 *
 *  - the FENCED old primary answers how many of its runs are still open (the promotion plan
 *    shows them; each stops at its next lock renewal, role-cache hubDrRunsStopped);
 *  - a PROMOTION marks every copied open row `interrupted`, so nothing on the new primary picks
 *    a run up that the old Hub may have finished after the last backup — a person reviews and
 *    resumes or abandons each one.
 *
 * Retirements and offboardings are left out (they are person-paced and resume only by a
 * person already); a run table added later belongs here.
 */
export const OPEN_RUNS: ReadonlyArray<{ table: string; open: readonly string[]; label: string }> = [
  { table: 'nivaro_hub_deploys', open: ['running'], label: 'promotions and rollbacks' },
  { table: 'nivaro_hub_moves', open: ['running', 'waiting'], label: 'moves' },
  { table: 'nivaro_hub_creations', open: ['running'], label: 'app creations' },
  { table: 'nivaro_hub_location_builds', open: ['running'], label: 'deploy location builds' },
  { table: 'nivaro_hub_shared_deploys', open: ['running'], label: 'shared upgrades' },
  { table: 'nivaro_hub_scale_runs', open: ['running'], label: 'scaling runs' },
  { table: 'nivaro_hub_config_promotions', open: ['applying'], label: 'config promotions' },
  {
    table: 'nivaro_hub_extension_promotions',
    open: ['starting', 'deploying'],
    label: 'extension promotions'
  },
  { table: 'nivaro_hub_resource_changes', open: ['applying'], label: 'provider changes' },
  { table: 'nivaro_hub_data_runs', open: ['running', 'waiting'], label: 'data runs' }
]

export interface OpenRunCount {
  table: string
  label: string
  count: number
}

/** Open runs per table on `knex` (a table that does not exist counts 0). */
export async function countOpenRuns(knex: Knex = db): Promise<OpenRunCount[]> {
  const out: OpenRunCount[] = []
  for (const r of OPEN_RUNS) {
    let count = 0
    try {
      if (await knex.schema.hasTable(r.table)) {
        const row = (await knex(r.table)
          .whereIn('status', r.open as string[])
          .count({ n: '*' })
          .first()) as { n: number | string } | undefined
        count = Number(row?.n ?? 0)
      }
    } catch {
      count = 0
    }
    if (count) out.push({ table: r.table, label: r.label, count })
  }
  return out
}

/**
 * Marks every open copied run `interrupted` (with `heartbeat_at` cleared where the table has
 * it). Answers how many per table. Runs inside the caller's transaction when given one.
 */
export async function interruptCopiedRuns(
  knex: Knex | Knex.Transaction = db
): Promise<OpenRunCount[]> {
  const out: OpenRunCount[] = []
  for (const r of OPEN_RUNS) {
    if (!(await knex.schema.hasTable(r.table))) continue
    const patch: Record<string, unknown> = { status: 'interrupted' }
    if (await knex.schema.hasColumn(r.table, 'heartbeat_at')) patch.heartbeat_at = null
    if (await knex.schema.hasColumn(r.table, 'error'))
      patch.error =
        'Interrupted by a Hub promotion: the old Hub may have gone on with it after the last backup. Check the outcome, then resume or abandon it.'
    const n = await knex(r.table)
      .whereIn('status', r.open as string[])
      .update(patch)
    if (Number(n)) out.push({ table: r.table, label: r.label, count: Number(n) })
  }
  return out
}
