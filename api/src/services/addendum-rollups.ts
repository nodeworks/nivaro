/**
 * Stored rollups may read nivaro_addendums (EFP: workflows.increase_amount sums
 * `new_amount - previous_amount` over a workflow's approved addendums). Every
 * write to that table is a raw knex write, so the items-service hook that keeps
 * stored rollups fresh never sees it: call this after any write that can change
 * an addendum's status, amounts or existence. Recomputes the PARENT's stored
 * rollups that read nivaro_addendums; never throws.
 */
import { getRollupContributors, recalcRollupsForParent } from './rollups.js'

export interface AddendumParentRef {
  id?: unknown
  parent_collection?: unknown
  parent_id?: unknown
}

export async function refreshAddendumRollups(
  row: AddendumParentRef | null | undefined
): Promise<void> {
  if (!row || row.parent_collection == null || row.parent_id == null) return
  try {
    const entries = await getRollupContributors('nivaro_addendums')
    const parentCollection = String(row.parent_collection)
    const trigger = row.id != null ? { collection: 'nivaro_addendums', item: row.id } : undefined
    for (const entry of entries) {
      // One addendum belongs to one parent collection; a rollup on another
      // collection would only recompute an unrelated record with the same id.
      if (entry.parentCollection !== parentCollection) continue
      await recalcRollupsForParent(entry, String(row.parent_id), 0, trigger)
    }
  } catch (err) {
    console.error({ err, addendum: row.id }, 'Addendum rollup refresh failed')
    const { countSwallow } = await import('./swallow-counter.js')
    countSwallow('addendum-rollup-refresh', err)
  }
}
