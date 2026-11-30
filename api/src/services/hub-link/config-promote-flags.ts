import type { SnapshotRow } from '../config-inventory.js'

/**
 * Hub config promotion — likely renames among forms and pipelines (hubx cfg), shown BEFORE any
 * removal, like the flow check (renameSuspects). Rows are matched by name, so a renamed move, form
 * or a changed owner group arrives as a NEW row beside the old one. Pure; `mapped` rows are keyed
 * by the target's ids, `inserted` = the ones new on the target.
 *
 *   move         same pipeline, same from and to steps, new label
 *   form         same collection and link name (slug), new name
 *   owner group  same step and the same filter fields, other values — its people are NOT moved
 */

type Tables = Record<string, Record<string, SnapshotRow>>

export interface RenameFlag {
  code: 'RENAME_SUSPECTED'
  table: string
  key: string
  label: string | null
  reason: string
}

const s = (v: unknown) => (v == null ? '' : String(v))
const lc = (v: unknown) => s(v).trim().toLowerCase()
const name = (d: Record<string, unknown> | undefined, ...cols: string[]) => {
  for (const c of cols)
    if (typeof d?.[c] === 'string' && (d[c] as string).trim()) return (d[c] as string).slice(0, 120)
  return null
}

function filterFields(v: unknown): string {
  let list: unknown = v
  if (typeof v === 'string')
    try {
      list = JSON.parse(v)
    } catch {
      list = null
    }
  if (!Array.isArray(list)) return ''
  return list
    .map((f) => lc((f as { field?: unknown } | null)?.field))
    .sort()
    .join(',')
}

/** Live rows of a table the promotion does not write (the source has nothing of that name). */
const unmatched = (mapped: Tables, live: Tables, table: string) =>
  Object.entries(live[table] ?? {}).filter(([id]) => !mapped[table]?.[id])

export function pipelineFlags(
  mapped: Tables,
  live: Tables,
  inserted: Record<string, Set<string>>
): RenameFlag[] {
  const out: RenameFlag[] = []
  const T = 'nivaro_workflow_transitions'
  const moves = unmatched(mapped, live, T)
  for (const id of inserted[T] ?? []) {
    const d = mapped[T]?.[id]?.data
    if (!d) continue
    const twin = moves.find(
      ([, r]) =>
        s(r.data.template) === s(d.template) &&
        s(r.data.from_state) === s(d.from_state) &&
        s(r.data.to_state) === s(d.to_state)
    )
    if (twin)
      out.push({
        code: 'RENAME_SUSPECTED',
        table: T,
        key: id,
        label: name(d, 'label'),
        reason: `Same steps as the move “${name(twin[1].data, 'label') ?? twin[0]}” on the target, under a new label. Promoting adds a second move beside it; rename it on the target first to keep one.`
      })
  }
  const L = 'nivaro_collection_layouts'
  const forms = unmatched(mapped, live, L)
  for (const id of inserted[L] ?? []) {
    const d = mapped[L]?.[id]?.data
    if (!d || !lc(d.slug)) continue
    const twin = forms.find(
      ([, r]) => lc(r.data.collection) === lc(d.collection) && lc(r.data.slug) === lc(d.slug)
    )
    if (twin)
      out.push({
        code: 'RENAME_SUSPECTED',
        table: L,
        key: id,
        label: name(d, 'name'),
        reason: `Same link name (${s(d.slug)}) as the form “${name(twin[1].data, 'name') ?? twin[0]}” on the target, under a new name. Promoting adds a second form with that link name; rename it on the target first to keep one.`
      })
  }
  const G = 'nivaro_pipeline_owner_groups'
  const groups = unmatched(mapped, live, G)
  for (const id of inserted[G] ?? []) {
    const d = mapped[G]?.[id]?.data
    if (!d) continue
    const fields = filterFields(d.filters)
    const twin = groups.find(
      ([, r]) => s(r.data.state) === s(d.state) && filterFields(r.data.filters) === fields
    )
    if (twin)
      out.push({
        code: 'RENAME_SUSPECTED',
        table: G,
        key: id,
        label: name(d, 'name'),
        reason: `Looks like a changed version of the owner group “${name(twin[1].data, 'name') ?? 'without a name'}” on the target (same step and filter fields, other values). It arrives as a new group with nobody in it; the people of the old group are not moved.`
      })
  }
  return out
}
