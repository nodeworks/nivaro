/**
 * How much the addendums in approval would raise one figure of a record.
 *
 * An addendum proposes new lines, and the record keeps its old ones until the
 * addendum completes. A `sum_cap` rule read the stored figure alone, so a
 * workflow going from $79,100 to $299,100 could not be forecast at $299,100
 * while its addendum was in approval — and the form saves the forecast before
 * it moves the step, so the approval was blocked too (EFP FU27-82054).
 *
 * What counts is kept narrow, because this lifts a limit:
 * - only a SUBMITTED addendum (its pipeline is past the template's first step, or an
 *   administrator configured it to start past it, or its status is
 *   'review'). A draft is one person's own typing and raises nothing;
 * - the figure is worked out now, for this field, from the proposed rows — never from the
 *   stored amounts, which may be stale or belong to another figure;
 * - only what approval would apply counts, and only increases: a pending reduction never
 *   lowers the cap early. Several add up.
 * One canceled or rejected stops counting at once; rows already saved stay, and the rule
 * then refuses any further growth.
 */
import { db } from '../db/index.js'
import { addendumApplyKeys } from './addendum-approve.js'
import { buildAddendumRenderOverlay } from './addendum-render.js'
import { matchesParentFilter, parseRollupFormula } from './rollups.js'

const SETTLED = ['approved', 'rejected', 'reverted']

export interface CapFieldDef {
  computed_type?: string | null
  computed_formula?: string | null
}

/** Pure: what one addendum adds to `field`; 0 when it lowers it or leaves it alone. */
export function proposedIncrease(input: {
  field: string
  parent: Record<string, unknown>
  def: CapFieldDef | null | undefined
  /** The record with the addendum applied, and the child lists it proposes. */
  overlay: { item: Record<string, unknown>; childRowsOverride: Record<string, unknown[]> }
  /** Child collection → its list names on the parent. */
  aliases: Record<string, string[]>
}): number {
  const { field, parent, def, overlay, aliases } = input
  const rollup =
    def?.computed_type === 'rollup' ? parseRollupFormula(def.computed_formula ?? null) : null
  // A summed figure moves only through every list it sums: a value typed for the figure
  // itself is not what approval would leave behind.
  if (
    rollup &&
    matchesParentFilter(parent, rollup.parent_filter) &&
    !rollup.sources.every((s) =>
      (aliases[s.related_collection] ?? []).some((k) => k in overlay.childRowsOverride)
    )
  )
    return 0
  const delta = Number(overlay.item[field] ?? 0) - Number(parent[field] ?? 0)
  return Number.isFinite(delta) && delta > 0 ? Math.round(delta * 100) / 100 : 0
}

/** The increase the record's addendums in approval propose for `field`; 0 when none. */
export async function pendingAddendumIncrease(
  collection: string,
  parentId: string | number,
  field: string
): Promise<number> {
  const rows = (await db('nivaro_addendums')
    .where({ parent_collection: collection, parent_id: String(parentId) })
    .whereNotIn('status', SETTLED)
    .select('id', 'status')) as Array<{ id: unknown; status: string }>
  if (rows.length === 0) return 0
  // `status` stays 'draft' while an addendum runs its pipeline, so the run decides.
  const runs = (await db('nivaro_workflow_instances as i')
    .join('nivaro_workflow_states as s', 's.id', 'i.current_state')
    .where('i.collection', 'nivaro_addendums')
    .whereIn(
      'i.item',
      rows.map((r) => String(r.id))
    )
    .select('i.item', 'i.completed_at', 's.is_initial')) as Array<{
    item: unknown
    completed_at: unknown
    is_initial: unknown
  }>
  const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase()
  const submitted = rows.filter((r) => {
    const own = runs.filter((i) => same(i.item, r.id))
    return own.length === 0
      ? r.status === 'review'
      : own.some((i) => i.completed_at == null && !i.is_initial)
  })
  if (submitted.length === 0) return 0

  const [parent, def, rels] = await Promise.all([
    db(collection).where({ id: parentId }).first() as Promise<Record<string, unknown> | undefined>,
    db('nivaro_fields')
      .where({ collection, field })
      .first('computed_type', 'computed_formula') as Promise<CapFieldDef | undefined>,
    db('nivaro_relations')
      .where({ one_collection: collection })
      .whereNull('junction_field')
      .select('many_collection', 'one_field') as Promise<
      Array<{ many_collection: string; one_field: string | null }>
    >
  ])
  if (!parent) return 0
  const aliases: Record<string, string[]> = {}
  for (const r of rels) {
    aliases[r.many_collection] ??= []
    aliases[r.many_collection].push(r.one_field ?? r.many_collection)
  }
  let total = 0
  for (const a of submitted) {
    const id = String(a.id)
    const keys = await addendumApplyKeys(collection, id)
    const overlay = await buildAddendumRenderOverlay(collection, parent, id, keys)
    if (overlay) total += proposedIncrease({ field, parent, def, overlay, aliases })
  }
  return Math.round(total * 100) / 100
}
