/**
 * Split pushes (erp_submit `split`): one partner order per group of a context list.
 *
 * An inventory request whose lines come from two warehouses is two orders at the partner, one
 * from each warehouse (EFP #1398). The action names the context list to split (`list`, e.g. the
 * request's lines), how a row names its group (`field` on the row, or a `junction` row the row's
 * id points at) and the record field a group stands in for (`record_field`, e.g.
 * supporting_warehouse). Each group is rendered and sent on its own, with a copy of the record
 * whose `record_field` is the group's value (so the action's context queries — the warehouse, its
 * contact — read that group's) and the list narrowed to the group's rows. The record's own value
 * goes first and keeps the record's reference (`split.suffix` = ''); the others follow in value
 * order with suffix '1', '2', … — a template appends `{{ split.suffix }}` to the reference it
 * sends. Rows that name no group belong to the record's own.
 *
 * Pure helpers only: the run lives in workflow-actions.ts.
 */

export interface SplitDef {
  /** The context key whose rows are split (rows of a child collection, with ids). */
  list: string
  /** The record field a group's value stands in for, and the group rows without a value join. */
  record_field: string
  /** The row column naming the group… */
  field?: string
  /** …or a junction row: `table` rows where `row_fk` = the row's id; `value` is the group. A row
   *  with several junction rows belongs to the lowest value. */
  junction?: { table: string; row_fk: string; value: string }
}

export interface SplitGroupRows<R> {
  key: string | null
  rows: R[]
}

const keyText = (v: unknown): string | null =>
  v === null || v === undefined || v === '' ? null : String(v)

/** Numeric order when both are numbers, else text order. */
function compareKeys(a: string, b: string): number {
  const na = Number(a)
  const nb = Number(b)
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
  return a.localeCompare(b)
}

/** The action's `split`, or null when it has none usable. */
export function splitDefOf(action: { split?: unknown }): SplitDef | null {
  const s = action.split as Partial<SplitDef> | undefined
  if (!s || typeof s !== 'object') return null
  if (typeof s.list !== 'string' || !s.list) return null
  if (typeof s.record_field !== 'string' || !s.record_field) return null
  const field = typeof s.field === 'string' && s.field ? s.field : undefined
  const j = s.junction
  const junction =
    j &&
    typeof j === 'object' &&
    typeof j.table === 'string' &&
    typeof j.row_fk === 'string' &&
    typeof j.value === 'string'
      ? { table: j.table, row_fk: j.row_fk, value: j.value }
      : undefined
  if (!field && !junction) return null
  return { list: s.list, record_field: s.record_field, field, junction }
}

/**
 * Group rows by their key: the record's own value (`base`) first — rows with no key join it —
 * then the other values in order. An empty list gives no groups.
 */
export function groupSplitRows<R>(
  rows: R[],
  keyOf: (row: R) => unknown,
  base: unknown
): Array<SplitGroupRows<R>> {
  const baseKey = keyText(base)
  const byKey = new Map<string | null, R[]>()
  for (const r of rows) {
    const k = keyText(keyOf(r)) ?? baseKey
    const list = byKey.get(k)
    if (list) list.push(r)
    else byKey.set(k, [r])
  }
  const out: Array<SplitGroupRows<R>> = []
  const own = byKey.get(baseKey)
  if (own) out.push({ key: baseKey, rows: own })
  const others = [...byKey.keys()].filter((k): k is string => k !== baseKey && k !== null)
  others.sort(compareKeys)
  for (const k of others) out.push({ key: k, rows: byKey.get(k) ?? [] })
  return out
}

/** The reference suffix of the group at `index`: '' for the record's own, then '1', '2', … */
export const splitSuffix = (index: number): string => (index === 0 ? '' : String(index))

/** From junction rows (row id → value), each row's group: the lowest value it names. */
export function junctionKeys(links: Array<{ row: unknown; value: unknown }>): Map<string, string> {
  const out = new Map<string, string>()
  for (const l of links) {
    const row = keyText(l.row)
    const value = keyText(l.value)
    if (row === null || value === null) continue
    const cur = out.get(row)
    if (cur === undefined || compareKeys(value, cur) < 0) out.set(row, value)
  }
  return out
}
