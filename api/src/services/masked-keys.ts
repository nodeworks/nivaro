// The masked-keys contract for read hooks (extension field masking, e.g. efp-ops sealed bids).
// An after-read hook that masks a row's field (answers null in its place) lists the masked keys
// on the row under `$masked`. A copy or undo path that would WRITE what it read drops those keys
// (exactly as for a field the caller cannot read at all), so a masked null is never written; the
// `$masked` mark itself is stripped from every answer (readOne / readItems / answerCopy) unless
// the read asked to keep it (`readOpts.keepMasked`, the copy/undo paths below).
//
// Readers that keep it: clone (routes/items.ts), integrity "delete with undo"
// (integrity-proposals.ts), the widget toggle (widgets-internal.ts) and record-merge undo
// (record-merge/apply.ts).
type Row = Record<string, unknown>

export const MASKED_KEY = '$masked'

/** The keys a read hook masked on this row. */
export function maskedKeysOf(row: unknown): string[] {
  if (!row || typeof row !== 'object') return []
  const v = (row as Row)[MASKED_KEY]
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []
}

/** A copy of the row without its masked keys and without the mark (what a copy may write). */
export function withoutMasked<T extends Row>(row: T): T {
  const masked = new Set(maskedKeysOf(row))
  const out: Row = {}
  for (const [k, v] of Object.entries(row)) {
    if (k === MASKED_KEY || masked.has(k)) continue
    out[k] = v
  }
  return out as T
}

/** Remove the mark from a row and its nested rows (in place): it is never part of an answer. */
export function stripMaskedMark(v: unknown, depth = 0): void {
  if (!v || typeof v !== 'object' || depth > 4) return
  if (Array.isArray(v)) {
    for (const x of v) stripMaskedMark(x, depth + 1)
    return
  }
  const row = v as Row
  if (MASKED_KEY in row) delete row[MASKED_KEY]
  for (const x of Object.values(row)) if (x && typeof x === 'object') stripMaskedMark(x, depth + 1)
}
