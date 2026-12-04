/**
 * Line-grid tools (inline-table options, 2026-12-03). Each is opt-in per placement and off by
 * default; nothing here changes a grid that does not name it. Pure: no I/O.
 *
 * - `group_views` — a "Group" switch in the toolbar: None (the default) or one of the named
 *   views. A view groups the lines into collapsible sections by a value (a plain field, or a
 *   dotted relation path the grid resolves) with each section's subtotals (the columns that
 *   carry `aggregate`). `min_groups` offers a view only when the lines make that many groups.
 * - `row_duplicate` — a Duplicate row action: a new line with the row's own typed values.
 * - `row_limits` — a number field limited by the row a many-to-one column points at (min, max,
 *   whole numbers), judged at the line's Save like the column's own validation.
 * - `undo_last` — an Undo button for the last line change made here in this tab (an edit, an
 *   add or a delete), undone through the same writes, and only while the line still holds what
 *   that change wrote.
 */

export interface GroupView {
  /** The switch's label ("By site"). */
  label: string
  /** A plain field on the row, or a dotted relation path ('site.name'). */
  by: string
  /** The section name for rows with no value (default "Uncategorized"). */
  empty_label?: string
  /** Offered only when the lines make at least this many groups (default 1). */
  min_groups?: number
}

export interface RowLimit {
  /** The number field judged ('quantity'). */
  field: string
  /** The many-to-one field whose related row holds the limits ('sow_item'). */
  from: string
  /** Related fields holding the limits; a blank value is no limit. */
  min?: string
  max?: string
  whole?: string
  /** Related field that names the related row in the message ('sow_code'). */
  name?: string
}

export interface GridTools {
  groupViews: GroupView[]
  duplicate: { label: string; omit: string[] } | null
  limits: RowLimit[]
  undo: boolean
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined

/** The four options from a placement's options (absent or unusable entries are dropped). */
export function gridToolsConfig(opts: Record<string, unknown> | null | undefined): GridTools {
  const o = opts ?? {}
  const groupViews: GroupView[] = []
  if (Array.isArray(o.group_views)) {
    for (const raw of o.group_views) {
      if (!raw || typeof raw !== 'object') continue
      const r = raw as Record<string, unknown>
      const label = str(r.label)
      const by = str(r.by)
      if (!label || !by || !/^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*$/.test(by)) continue
      const min = Number(r.min_groups)
      groupViews.push({
        label,
        by,
        ...(str(r.empty_label) ? { empty_label: str(r.empty_label) } : {}),
        ...(Number.isInteger(min) && min > 1 ? { min_groups: min } : {})
      })
    }
  }
  let duplicate: GridTools['duplicate'] = null
  if (o.row_duplicate === true) duplicate = { label: 'Duplicate', omit: [] }
  else if (o.row_duplicate && typeof o.row_duplicate === 'object') {
    const d = o.row_duplicate as Record<string, unknown>
    duplicate = {
      label: str(d.label) ?? 'Duplicate',
      omit: Array.isArray(d.omit) ? d.omit.filter((x): x is string => typeof x === 'string') : []
    }
  }
  const limits: RowLimit[] = []
  if (Array.isArray(o.row_limits)) {
    for (const raw of o.row_limits) {
      if (!raw || typeof raw !== 'object') continue
      const r = raw as Record<string, unknown>
      const field = str(r.field)
      const from = str(r.from)
      if (!field || !from) continue
      const lim: RowLimit = { field, from }
      for (const k of ['min', 'max', 'whole', 'name'] as const) {
        const v = str(r[k])
        if (v) lim[k] = v
      }
      if (lim.min || lim.max || lim.whole) limits.push(lim)
    }
  }
  return { groupViews, duplicate, limits, undo: o.undo_last === true }
}

// ── group views ──────────────────────────────────────────────────────────────

/** A row's group name under a view: its value (plain field, or the resolved path), trimmed. */
export function groupNameOf(
  row: Record<string, unknown>,
  view: Pick<GroupView, 'by' | 'empty_label'>,
  resolved?: Record<string, string> | null
): string {
  const raw = view.by.includes('.') ? resolved?.[view.by] : row[view.by]
  const v =
    raw == null
      ? ''
      : typeof raw === 'object'
        ? String((raw as Record<string, unknown>).name ?? (raw as Record<string, unknown>).id ?? '')
        : String(raw)
  return v.trim() || view.empty_label || 'Uncategorized'
}

/** The views offered for these rows: each one whose rows make at least `min_groups` groups.
 *  A dotted view whose paths are not resolved yet is held back (its groups are unknown). */
export function offeredGroupViews(
  views: GroupView[],
  rows: Array<Record<string, unknown>>,
  resolvedOf: (row: Record<string, unknown>) => Record<string, string> | null | undefined,
  resolvedReady: boolean
): GroupView[] {
  return views.filter((v) => {
    const need = v.min_groups ?? 1
    if (need <= 1) return true
    if (v.by.includes('.') && !resolvedReady) return false
    const names = new Set(rows.map((r) => groupNameOf(r, v, resolvedOf(r))))
    return names.size >= need
  })
}

// ── duplicate ────────────────────────────────────────────────────────────────

export interface DuplicateColumn {
  field: string
  /** The person cannot type into it (a read-only or server-owned column). */
  locked: boolean
}

/** The values a duplicate of `row` carries: every column the person may type into, except the
 *  omitted ones, the parent link and the row's order field. A relation value is sent as its id. */
export function duplicateValues(
  row: Record<string, unknown>,
  columns: DuplicateColumn[],
  skip: string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const omit = new Set(['id', ...skip])
  for (const c of columns) {
    if (c.locked || omit.has(c.field) || c.field.startsWith('$')) continue
    const v = row[c.field]
    if (v === undefined) continue
    out[c.field] =
      v && typeof v === 'object' && !Array.isArray(v) && 'id' in (v as Record<string, unknown>)
        ? (v as Record<string, unknown>).id
        : v
  }
  return out
}

// ── row limits ───────────────────────────────────────────────────────────────

const numOrNull = (v: unknown): number | null => {
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}
const truthy = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true'
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 })

/** The id a many-to-one value holds (an id, or an expanded `{id}`), as a string. */
export function relatedIdOf(v: unknown): string | null {
  if (v == null || v === '') return null
  if (typeof v === 'object') {
    const id = (v as Record<string, unknown>).id
    return id == null ? null : String(id)
  }
  return String(v)
}

/**
 * The limits a line breaks: one message per limited field, under its cell. `related` maps a
 * related row's id to its values (as the person may read them); a row not read yet is not judged
 * (the server judges every write). An empty value is never judged here (required marks do that).
 */
export function rowLimitErrors(
  draft: Record<string, unknown>,
  limits: RowLimit[],
  related: (from: string, id: string) => Record<string, unknown> | undefined,
  labelOf: (field: string) => string
): Array<{ field: string; message: string }> {
  const out: Array<{ field: string; message: string }> = []
  for (const lim of limits) {
    const value = numOrNull(draft[lim.field])
    if (value == null) continue
    const id = relatedIdOf(draft[lim.from])
    if (!id) continue
    const rel = related(lim.from, id)
    if (!rel) continue
    const min = lim.min ? numOrNull(rel[lim.min]) : null
    const max = lim.max ? numOrNull(rel[lim.max]) : null
    const whole = lim.whole ? truthy(rel[lim.whole]) : false
    const who = lim.name && rel[lim.name] != null ? String(rel[lim.name]) : labelOf(lim.from)
    const label = labelOf(lim.field)
    const range =
      min != null && max != null
        ? `between ${fmt(min)} and ${fmt(max)}`
        : min != null
          ? `${fmt(min)} or more`
          : max != null
            ? `${fmt(max)} or less`
            : ''
    const broken =
      (whole && !Number.isInteger(value)) ||
      (min != null && value < min) ||
      (max != null && value > max)
    if (!broken) continue
    const what = whole ? `a whole number${range ? ` ${range}` : ''}` : range
    out.push({ field: lim.field, message: `${who} takes a ${label.toLowerCase()} of ${what}.` })
  }
  return out
}

// ── undo the last line change ────────────────────────────────────────────────

export type UndoEntry =
  | {
      kind: 'edit'
      /** The rows the change wrote: what each field held before, and what was written. */
      rows: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }>
      label: string
    }
  | { kind: 'add'; id: string; label: string }
  | { kind: 'delete'; values: Record<string, unknown>; label: string }

const MAX_UNDO = 20
const stacks = new Map<string, UndoEntry[]>()
const listeners = new Set<() => void>()

/** The tab's undo list for one grid (collection + parent field + parent id). */
export function undoKey(collection: string, field: string, parentId: string): string {
  return `${collection}|${field}|${parentId}`
}
export function pushUndo(key: string, e: UndoEntry): void {
  const list = [...(stacks.get(key) ?? []), e].slice(-MAX_UNDO)
  stacks.set(key, list)
  for (const fn of listeners) fn()
}
export function peekUndo(key: string): UndoEntry | null {
  const list = stacks.get(key)
  return list?.length ? list[list.length - 1] : null
}
export function popUndo(key: string): void {
  const list = stacks.get(key)
  if (!list?.length) return
  stacks.set(key, list.slice(0, -1))
  for (const fn of listeners) fn()
}
export function subscribeUndo(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
/** Tests only. */
export function resetUndo(): void {
  stacks.clear()
  for (const fn of listeners) fn()
}

const sameValue = (a: unknown, b: unknown): boolean => {
  const n = (v: unknown) =>
    v == null || v === ''
      ? null
      : typeof v === 'object' && !Array.isArray(v)
        ? relatedIdOf(v)
        : typeof v === 'boolean'
          ? v
          : String(v)
  const x = n(a)
  const y = n(b)
  if (x === y) return true
  if (x != null && y != null && !Number.isNaN(Number(x)) && !Number.isNaN(Number(y)))
    return Math.abs(Number(x) - Number(y)) < 1e-9
  return false
}

/** Fields of `after` that the stored row no longer holds (someone changed them since). */
export function changedSince(
  stored: Record<string, unknown>,
  after: Record<string, unknown>
): string[] {
  return Object.keys(after).filter((k) => !sameValue(stored[k], after[k]))
}
