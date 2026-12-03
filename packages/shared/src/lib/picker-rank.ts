/**
 * Option order while someone types in a picker. The server's search is a
 * filter (every word matches some column), not a ranking, and pickers sort
 * what comes back by label — so typing "Robert Lee" listed every Robert
 * alphabetically and the exact person landed wherever "Lee" falls. Rank the
 * label against the typed text first, then keep the label order.
 */

const norm = (s: string) => s.toLocaleLowerCase().replace(/\s+/g, ' ').trim()

/** 0 exact · 1 label starts with the text · 2 every typed word starts a word of
 *  the label · 3 label contains the text · 4 anything else (matched elsewhere). */
export function pickerMatchTier(label: string, query: string): number {
  const q = norm(query)
  if (!q) return 4
  const l = norm(label)
  if (l === q) return 0
  if (l.startsWith(q)) return 1
  const words = l.split(/[\s,.;:()/\-_@]+/).filter(Boolean)
  if (q.split(' ').every((w) => words.some((x) => x.startsWith(w)))) return 2
  if (l.includes(q)) return 3
  return 4
}

/**
 * Natural option order (2026-12-03, Rob: "alphabetical for text, numerical for numbers like
 * CIFA"): case-blind A→Z, with runs of digits compared as numbers, so 2 < 10 and "CIFA 9" <
 * "CIFA 10". Ties fall back to the exact text so the order is stable. Every dropdown that lists
 * records sorts with this unless its field configures an order (option_sort).
 */
export function naturalCompare(a: string, b: string): number {
  return (
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) ||
    (a < b ? -1 : a > b ? 1 : 0)
  )
}

/** Comparator: match tier first (only while there is a query), then label. */
export function compareByMatch(
  aLabel: string,
  bLabel: string,
  query: string,
  descending = false
): number {
  if (query.trim()) {
    const t = pickerMatchTier(aLabel, query) - pickerMatchTier(bLabel, query)
    if (t) return t
  }
  return descending ? naturalCompare(bLabel, aLabel) : naturalCompare(aLabel, bLabel)
}
