/**
 * Bulk edit "multiply" (bid ideas #7, 2026-12-03): a number column of the selected rows is
 * multiplied by one factor instead of set to one value — each row keeps its own figure scaled
 * (Qty × 2, a 10 % uplift × 1.1). Pure.
 */

const INTEGER_TYPES = new Set(['integer', 'biginteger', 'smallint', 'int'])
const NUMBER_TYPES = new Set([...INTEGER_TYPES, 'decimal', 'float', 'double', 'number'])

/** A column that can be multiplied (a number field). */
export function isMultipliable(type: string | null | undefined): boolean {
  return NUMBER_TYPES.has(String(type ?? '').toLowerCase())
}

/** The typed factor → a number, or null ("", "abc", 0 or less are not factors). */
export function parseFactor(raw: unknown): number | null {
  const t = String(raw ?? '')
    .trim()
    .replace(/^[x×*]\s*/i, '')
  if (!/^\d*\.?\d+$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** `base × factor`, rounded to whole numbers on an integer field and to 4 places otherwise;
 *  null when the row holds no figure (it is then left as it is). */
export function multiplied(
  base: unknown,
  factor: number,
  type: string | null | undefined
): number | null {
  if (base == null || base === '') return null
  const n = typeof base === 'number' ? base : Number(base)
  if (!Number.isFinite(n)) return null
  const places = INTEGER_TYPES.has(String(type ?? '').toLowerCase()) ? 0 : 4
  const f = 10 ** places
  return Math.round(n * factor * f) / f
}

/** One row's values to write: `touched` plus each multiplied field the row has a figure for. */
export function rowValues(
  touched: Record<string, unknown>,
  multiply: Record<string, number> | undefined,
  row: Record<string, unknown>,
  typeOf: (field: string) => string | null | undefined
): Record<string, unknown> {
  if (!multiply) return touched
  const out: Record<string, unknown> = { ...touched }
  for (const [k, factor] of Object.entries(multiply)) {
    const v = multiplied(row[k], factor, typeOf(k))
    if (v != null) out[k] = v
  }
  return out
}
