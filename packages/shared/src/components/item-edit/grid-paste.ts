/**
 * Paste rows into a grid (inline-table option `paste_rows`, 2026-12-03).
 *
 * A block copied from a spreadsheet (tab-separated; commas or runs of spaces when there is no
 * tab) becomes one new row per line. The pasted columns map left to right onto `columns`.
 * A many-to-one column named in `match` takes the related row's text (a code) and is resolved
 * by the grid against the related collection, narrowed by the column's own option filter /
 * cascade — so a code is only ever matched among the rows the picker would offer. Lines that
 * cannot become a row (an unknown code, a number that is not one, too few cells) are listed
 * with the reason and never written. Pure: no I/O.
 */

/** options.paste_rows on an inline-table placement. */
export interface PasteRowsConfig {
  /** The toolbar button's label (default "Paste rows"). */
  label?: string
  /** The pasted columns, left to right: a grid field each. */
  columns: string[]
  /** Many-to-one fields whose pasted text names the related row by this related field (e.g.
   *  `{ sow_item: 'sow_code' }`). Without one, the pasted text must be the related id. */
  match?: Record<string, string>
  /** One sentence under the paste box. */
  hint?: string
}

export type PasteKind = 'number' | 'text' | 'match'

export interface ParsedPasteLine {
  /** 1-based line of the pasted block. */
  line: number
  /** The pasted cells, one per configured column (missing = ''). */
  cells: Record<string, string>
  /** Why the line cannot become a row before any lookup (null = fine so far). */
  problem: string | null
}

export interface ParsedPaste {
  lines: ParsedPasteLine[]
  /** The first line read as column headings and left out. */
  headerSkipped: boolean
}

/** Reads a config from layout options (null when unusable). */
export function pasteRowsConfig(raw: unknown): PasteRowsConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const columns = Array.isArray(o.columns)
    ? o.columns.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    : []
  if (columns.length === 0) return null
  const match: Record<string, string> = {}
  if (o.match && typeof o.match === 'object' && !Array.isArray(o.match)) {
    for (const [k, v] of Object.entries(o.match as Record<string, unknown>))
      if (typeof v === 'string' && v.trim()) match[k] = v
  }
  return {
    columns,
    match,
    label: typeof o.label === 'string' && o.label.trim() ? o.label : undefined,
    hint: typeof o.hint === 'string' && o.hint.trim() ? o.hint : undefined
  }
}

/** A typed figure as people paste it ("1,250", "$3.50", " 4 ") → number; null when it is not. */
export function pastedNumber(raw: string): number | null {
  const t = raw.replace(/[\s$,]/g, '')
  if (t === '') return null
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function splitLine(line: string, sep: 'tab' | 'comma' | 'space'): string[] {
  if (sep === 'tab') return line.split('\t')
  if (sep === 'comma') return line.split(/[,;]/)
  return line.trim().split(/\s{1,}/)
}

/**
 * Split a pasted block into lines of cells. `kinds` says how each column reads (a `number`
 * column that does not hold a figure is a problem; on the FIRST line it marks the line as
 * headings, skipped, when no number column there holds a figure).
 */
export function parsePastedRows(
  text: string,
  columns: string[],
  kinds: Record<string, PasteKind>,
  labels: Record<string, string> = {}
): ParsedPaste {
  const raw = text.replace(/\r\n?/g, '\n').split('\n')
  while (raw.length && raw[raw.length - 1].trim() === '') raw.pop()
  const sep: 'tab' | 'comma' | 'space' = raw.some((l) => l.includes('\t'))
    ? 'tab'
    : raw.some((l) => /[,;]/.test(l))
      ? 'comma'
      : 'space'
  const numberCols = columns.filter((c) => kinds[c] === 'number')
  const lines: ParsedPasteLine[] = []
  let headerSkipped = false
  raw.forEach((l, i) => {
    if (l.trim() === '') return
    const parts = splitLine(l, sep).map((p) => p.trim())
    const cells: Record<string, string> = {}
    columns.forEach((c, j) => {
      cells[c] = parts[j] ?? ''
    })
    if (
      lines.length === 0 &&
      !headerSkipped &&
      numberCols.length > 0 &&
      numberCols.every((c) => cells[c] !== '' && pastedNumber(cells[c]) == null)
    ) {
      headerSkipped = true
      return
    }
    let problem: string | null = null
    const first = columns[0]
    if (!cells[first]) problem = 'Nothing in the first column'
    else
      for (const c of numberCols) {
        if (cells[c] === '') {
          problem = `No ${(labels[c] ?? c.replace(/_/g, ' ')).toLowerCase()}`
          break
        }
        if (pastedNumber(cells[c]) == null) {
          problem = `“${cells[c]}” is not a number`
          break
        }
      }
    lines.push({ line: i + 1, cells, problem })
  })
  return { lines, headerSkipped }
}

/** The texts each match column must be looked up for (distinct, as pasted). */
export function textsToMatch(
  parsed: ParsedPaste,
  match: Record<string, string>
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const field of Object.keys(match)) {
    const seen = new Set<string>()
    for (const l of parsed.lines) {
      if (l.problem) continue
      const t = l.cells[field]?.trim()
      if (t) seen.add(t)
    }
    out[field] = [...seen]
  }
  return out
}

const key = (s: unknown) =>
  String(s ?? '')
    .trim()
    .toUpperCase()

/** Lookup answers: per match field, the related rows found ({id, [matchField]: text}). */
export type PasteLookup = Record<string, Array<Record<string, unknown>>>

export interface PastePlan {
  /** Rows to write, in paste order, with the line each came from. */
  ready: Array<{ line: number; label: string; row: Record<string, unknown> }>
  /** Lines left out, with the reason. */
  left: Array<{ line: number; label: string; reason: string }>
}

/**
 * Turn the parsed lines + lookup answers into rows. A match is case- and space-blind; a text
 * that names two related rows is left out (ambiguous) rather than guessed.
 */
export function planPastedRows(
  parsed: ParsedPaste,
  config: PasteRowsConfig,
  kinds: Record<string, PasteKind>,
  lookup: PasteLookup,
  labels: Record<string, string> = {}
): PastePlan {
  const match = config.match ?? {}
  const index: Record<string, Map<string, unknown[]>> = {}
  for (const [field, relField] of Object.entries(match)) {
    const m = new Map<string, unknown[]>()
    for (const r of lookup[field] ?? []) {
      const k = key(r[relField])
      if (!k) continue
      m.set(k, [...(m.get(k) ?? []), r.id])
    }
    index[field] = m
  }
  const ready: PastePlan['ready'] = []
  const left: PastePlan['left'] = []
  for (const l of parsed.lines) {
    const label = config.columns
      .map((c) => l.cells[c])
      .filter(Boolean)
      .join(' · ')
    if (l.problem) {
      left.push({ line: l.line, label, reason: l.problem })
      continue
    }
    const row: Record<string, unknown> = {}
    let reason: string | null = null
    for (const c of config.columns) {
      const v = l.cells[c] ?? ''
      if (match[c]) {
        if (!v) continue
        const ids = index[c]?.get(key(v)) ?? []
        const name = labels[c] ?? c.replace(/_/g, ' ')
        if (ids.length === 0) {
          reason = `No ${name} “${v}” on this list`
          break
        }
        if (ids.length > 1) {
          reason = `“${v}” names ${ids.length} rows — pick it by hand`
          break
        }
        row[c] = ids[0]
      } else if (kinds[c] === 'number') {
        const n = pastedNumber(v)
        if (n != null) row[c] = n
      } else if (v !== '') row[c] = v
    }
    if (reason) left.push({ line: l.line, label, reason })
    else ready.push({ line: l.line, label, row })
  }
  return { ready, left }
}

/** The grid field type → how a pasted cell reads. */
export function pasteKindOf(type: string | null | undefined, isMatch: boolean): PasteKind {
  if (isMatch) return 'match'
  const t = String(type ?? '').toLowerCase()
  return ['integer', 'biginteger', 'float', 'decimal', 'number'].includes(t) ? 'number' : 'text'
}
