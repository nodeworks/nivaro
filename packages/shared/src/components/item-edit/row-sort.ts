// One "sort rows by" rule for an inline grid (field option `sort_field` / `sort_dir`), shared by
// the record's own rows and an addendum's proposed rows, so both views list lines in the same
// order. Empty values go last. Addendum / staged rows carry numbers as strings ("12"), so two
// numeric strings compare as numbers.

const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function compareRowValues(va: unknown, vb: unknown, dir: 'asc' | 'desc'): number {
  if (va == null && vb == null) return 0
  if (va == null) return 1
  if (vb == null) return -1
  const na = asNumber(va)
  const nb = asNumber(vb)
  const cmp =
    na != null && nb != null
      ? na - nb
      : String(va).localeCompare(String(vb), undefined, { sensitivity: 'base' })
  return dir === 'desc' ? -cmp : cmp
}

/** A sorted copy (stable); the list itself when there is no sort field. */
export function sortRowsByField<R extends Record<string, unknown>>(
  rows: readonly R[],
  field: string | undefined,
  dir: 'asc' | 'desc',
  valueOf: (row: R, field: string) => unknown = (row, f) => row[f]
): R[] {
  if (!field) return rows as R[]
  return [...rows].sort((a, b) => compareRowValues(valueOf(a, field), valueOf(b, field), dir))
}
