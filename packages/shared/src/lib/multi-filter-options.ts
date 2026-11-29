/**
 * Shared rules for the multi-select filter dropdowns in list column headers —
 * the collection browser's MultiPick and DataTable's multi combobox (queue
 * column filters). Pure, so both controls and their tests agree.
 */

/**
 * The "Select all / Select none" row. It acts on the options SHOWN — after a
 * search narrows the list, "Select all" picks the matches only, and "Select
 * none" takes only those back out, leaving any other picks alone.
 *
 * `allSelected` is true when every shown option is already picked (then the
 * row reads "Select none"). `next` is the selection after a press.
 */
export function selectAllToggle<T extends string | number>(
  shown: ReadonlyArray<T>,
  selected: ReadonlyArray<T>
): { allSelected: boolean; next: T[] } {
  const picked = new Set(selected.map(String))
  const shownKeys = new Set(shown.map(String))
  const allSelected = shown.length > 0 && shown.every((v) => picked.has(String(v)))
  if (allSelected) {
    return { allSelected, next: selected.filter((v) => !shownKeys.has(String(v))) }
  }
  const next = [...selected]
  for (const v of shown) {
    if (!picked.has(String(v))) {
      next.push(v)
      picked.add(String(v))
    }
  }
  return { allSelected, next }
}

/**
 * Pipeline states a list's State filter offers: every step except those set
 * to "Always hidden from stages" (`stage_visibility: 'hide'` — retired steps
 * nobody is in). A hidden step that is already picked stays, so a saved view
 * or shared link that names it still shows what it filters on.
 */
export function stateFilterStates<S extends { key: string; stage_visibility?: string | null }>(
  states: ReadonlyArray<S>,
  selected: ReadonlyArray<string | number> = []
): S[] {
  const picked = new Set(selected.map(String))
  return states.filter((s) => s.stage_visibility !== 'hide' || picked.has(s.key))
}
