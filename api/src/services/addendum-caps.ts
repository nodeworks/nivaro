/**
 * How much the open addendums of a record would raise one of its figures.
 *
 * An addendum proposes new lines, and the record keeps its old ones until the
 * addendum completes. A `sum_cap` rule read the stored figure alone, so a
 * workflow going from $79,100 to $299,100 could not be forecast at $299,100
 * while its addendum was in approval — and the form saves the forecast before
 * it moves the step, so the approval was blocked too (EFP FU27-82054).
 *
 * Only increases count: a pending reduction never lowers the cap before it is
 * approved. Several open increases add up (each stores its own change).
 */
import { db } from '../db/index.js'
import { matchesParentFilter, parseRollupFormula } from './rollups.js'

const SETTLED = ['approved', 'rejected', 'reverted']

export interface OpenAddendumRow {
  data: string | null
  previous_amount: unknown
  new_amount: unknown
}

export interface CapFieldDef {
  computed_type?: string | null
  computed_formula?: string | null
}

const cents = (n: number) => Math.round(n * 100) / 100

/**
 * Pure: the increase the rows propose for `field`.
 * - a rollup field: the addendum's stored change (new − previous, computed by
 *   the server from the proposed rows), when it proposes rows the rollup reads;
 * - an entered field: the proposed value less the current one.
 */
export function pendingIncreaseOf(input: {
  field: string
  parent: Record<string, unknown>
  def: CapFieldDef | null | undefined
  /** Child collections' alias keys on the parent: collection → keys used in `data`. */
  aliases: Record<string, string[]>
  addendums: OpenAddendumRow[]
}): number {
  const { field, parent, def, aliases, addendums } = input
  const rollup =
    def?.computed_type === 'rollup' ? parseRollupFormula(def.computed_formula ?? null) : null
  const rolled = !!rollup && matchesParentFilter(parent, rollup.parent_filter)
  let total = 0
  for (const a of addendums) {
    let data: Record<string, unknown> = {}
    try {
      data = a.data ? (JSON.parse(a.data) as Record<string, unknown>) : {}
    } catch {
      continue
    }
    let delta = 0
    if (rolled) {
      const feeds = rollup.sources.some((s) =>
        (aliases[s.related_collection] ?? []).some((k) => Array.isArray(data[k]))
      )
      if (!feeds || a.new_amount == null || a.previous_amount == null) continue
      delta = Number(a.new_amount) - Number(a.previous_amount)
    } else if (data[field] != null && data[field] !== '') {
      delta = Number(data[field]) - Number(parent[field] ?? 0)
    }
    if (Number.isFinite(delta) && delta > 0) total += delta
  }
  return cents(total)
}

/** The increase the record's open addendums propose for `field`; 0 when there is none. */
export async function pendingAddendumIncrease(
  collection: string,
  parentId: string | number,
  field: string
): Promise<number> {
  const rows = (await db('nivaro_addendums')
    .where({ parent_collection: collection, parent_id: String(parentId) })
    .whereNotIn('status', SETTLED)
    .select('id', 'data', 'previous_amount', 'new_amount')) as Array<
    OpenAddendumRow & { id: unknown }
  >
  if (rows.length === 0) return 0
  // `status` stays 'draft' while an addendum runs its pipeline: one whose run
  // has ended (canceled, completed) is not open whatever its status says.
  const runs = (await db('nivaro_workflow_instances')
    .where({ collection: 'nivaro_addendums' })
    .whereIn(
      'item',
      rows.map((r) => String(r.id))
    )
    .select('item', 'completed_at')) as Array<{ item: unknown; completed_at: unknown }>
  const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase()
  const open = rows.filter((r) => {
    const own = runs.filter((i) => same(i.item, r.id))
    return own.length === 0 || own.some((i) => i.completed_at == null)
  })
  if (open.length === 0) return 0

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
  return pendingIncreaseOf({ field, parent, def, aliases, addendums: open })
}
