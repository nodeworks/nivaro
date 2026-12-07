/**
 * Per-collection list-search columns: `nivaro_collections.browser_config.search_fields`.
 *
 * A list `?search=` matches `%term%` against every string and text field. On a
 * wide table that includes long narrative columns (EFP workflows: objective,
 * overview, considerations, risks… 13 of them, nvarchar(max)), and a LIKE over
 * those reads every LOB page — 2.3–2.6 s per search with no match, 0.8 s
 * without them (staging army test 2026-10-23: 5–9 s under load). Naming the
 * columns people actually search by keeps search on them only.
 *
 * Unset, empty or malformed = every string/text field, as before. The list only
 * ever narrows: a name that is not a string/text field of the collection is
 * ignored, so it never widens what a caller can match on.
 */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** A string[] of safe field names under `key` of browser_config (JSON text or an
 *  object); null when unset, empty, malformed or holding no safe name. */
function parseFieldList(browserConfig: unknown, key: string): string[] | null {
  try {
    const bc =
      typeof browserConfig === 'string'
        ? (JSON.parse(browserConfig) as Record<string, unknown>)
        : (browserConfig as Record<string, unknown> | null)
    const raw = bc?.[key]
    if (!Array.isArray(raw)) return null
    const names = raw.map((v) => String(v ?? '').trim()).filter((v) => IDENT.test(v))
    return names.length ? [...new Set(names)] : null
  } catch {
    return null
  }
}

export function parseSearchFields(browserConfig: unknown): string[] | null {
  return parseFieldList(browserConfig, 'search_fields')
}

/**
 * `browser_config.label_search_fields` (search item 23): extra text fields a
 * labels-only search (`GET /global-search?labels=1`, a portal palette) also
 * matches — e.g. an inventory request's name or project when its label shows
 * only the request number. Same shape and rules as `search_fields`: unset,
 * empty or malformed = null (the label columns alone, as before).
 *
 * The list is a CLAIM, never a grant: the search plan keeps only names that
 * are string/text columns of the collection (`withLabelSearchFields`), and the
 * caller's readable fields are applied after that like every other column.
 */
export function labelSearchFieldsOf(browserConfig: unknown): string[] | null {
  return parseFieldList(browserConfig, 'label_search_fields')
}

/**
 * The columns a labels-only search matches: the label's own columns, then the
 * configured extras that are text columns of the table (`available`), without
 * repeats. A configured name that is not a text column is ignored.
 */
export function withLabelSearchFields(
  labelColumns: string[],
  configured: string[] | null,
  available: ReadonlySet<string> | readonly string[]
): string[] {
  if (!configured?.length) return labelColumns
  const list = available as readonly string[]
  const set = available as ReadonlySet<string>
  const has = Array.isArray(available) ? (c: string) => list.includes(c) : (c: string) => set.has(c)
  const out = [...labelColumns]
  for (const c of configured) if (has(c) && !out.includes(c)) out.push(c)
  return out
}

/** The searchable columns narrowed to the configured list; a configured list
 *  that matches none of them falls back to all of them (search never goes
 *  silently empty). */
export function narrowSearchColumns(
  searchable: string[],
  configured: string[] | null,
  /** A list a read hook narrowed: keeping nothing matches nothing, never every column. (A
   *  request's own list keeps the fallback.) */
  opts: { strict?: boolean } = {}
): string[] {
  if (!configured) return searchable
  const want = new Set(configured)
  const kept = searchable.filter((c) => want.has(c))
  return kept.length || opts.strict ? kept : searchable
}

/**
 * The search fields after a before-read hook had the query (readItems): a hook may only NARROW.
 * `next` is what the hook left on its copy. Unchanged, absent or not a list → `asked` as it was;
 * a list → its names that `asked` allows (every name when nothing was asked: any list narrows
 * "all text fields"). An empty result keeps the search matching nothing (strict narrowing).
 */
export function narrowedSearchFields(
  asked: string[] | undefined,
  next: unknown
): string[] | undefined {
  if (!Array.isArray(next)) return asked
  const names = next.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  if (asked && names.length === asked.length && names.every((n, i) => n === asked[i])) return asked
  const out = asked ? names.filter((n) => asked.includes(n)) : names
  // A hook that cleared the list narrowed to nothing: one name no column has.
  return out.length ? out : ['\u0000none']
}

/** Text columns a fallback search (no field metadata) never reads: secrets, images, JSON. */
const NEVER_SEARCHED = /password|token|secret|totp|external_id/i
const NOT_SEARCHABLE = /avatar|preferences|last_page|_directory$|^directory_|^entra_|_json$|^data$/i
/** What a person search reads: who they are, not what is stored about them. */
const PEOPLE_SEARCH_COLUMNS: Record<string, string[]> = {
  nivaro_users: [
    'first_name',
    'last_name',
    'email',
    'title',
    'department',
    'company',
    'office_location',
    'city',
    'employee_id'
  ]
}

/** Set on the request when a before-read hook narrowed its search (readItems). */
const HOOK_NARROWED = Symbol('nivaro:search-hook-narrowed')

/** Mark the request: a read hook narrowed this search (an extension keeps it off some columns). */
export function markHookNarrowed(req: unknown): void {
  if (req && typeof req === 'object') (req as Record<symbol, unknown>)[HOOK_NARROWED] = true
}

/** Did a read hook narrow a search on this request? Paths that search on their own (the picker
 *  typo pass runs its own SQL over display columns) then stay out. */
export function hookNarrowedOn(req: unknown): boolean {
  return (
    !!req && typeof req === 'object' && (req as Record<symbol, unknown>)[HOOK_NARROWED] === true
  )
}

/**
 * The columns a list search reads on a collection with no field metadata
 * (nivaro_users is served from virtual meta), from the table's own text
 * columns. Never a secret (matching one would let a caller confirm a token by
 * probing for it) and never a blob: an avatar is a base64 data URI and
 * preferences / *_directory are JSON — "Robert Lee" matched Glo Dendy through
 * her avatar bytes and her manager's name (2026-10-28). People collections
 * search the person columns only.
 */
export function fallbackSearchColumns(collection: string, textCols: string[]): string[] {
  const cols = textCols.filter((c) => !NEVER_SEARCHED.test(c) && !NOT_SEARCHABLE.test(c))
  const people = PEOPLE_SEARCH_COLUMNS[collection]
  if (!people) return cols
  const kept = cols.filter((c) => people.includes(c))
  return kept.length ? kept : cols
}

/**
 * `browser_config.search_group_by` (army 9, opt-in): the field whose value several rows
 * share as ONE thing people search for — an invoice's lines all carry its `number`.
 * Global search shows one row per value in the palette answer (`group_size`), never on
 * the paged per-collection list. `browser_config.search_detail`: fields that tell such
 * rows apart on that list ("Line 22 · $2,115.19"). Unset / malformed = no grouping.
 */
export function searchGroupOf(browserConfig: unknown): { by: string | null; detail: string[] } {
  let by: string | null = null
  try {
    const bc =
      typeof browserConfig === 'string'
        ? (JSON.parse(browserConfig) as Record<string, unknown>)
        : (browserConfig as Record<string, unknown> | null)
    const raw = String(bc?.search_group_by ?? '').trim()
    if (raw && IDENT.test(raw) && raw !== 'id') by = raw
  } catch {
    by = null
  }
  return { by, detail: (parseFieldList(browserConfig, 'search_detail') ?? []).slice(0, 3) }
}

/**
 * `browser_config.search_internal_fields` (army 11 a3 G): columns that hold another
 * system's ids (an invoice's Fusion `invoice_id` / `key`). A value pasted WHOLE still
 * finds its record (exact equality), but the column is never matched by its start or its
 * contents and global search never shows its value — no "Invoice Id: 100200585-…"
 * subtitle, no noise rows whose internal id merely starts with the typed number.
 * Same shape and rules as `search_fields`; unset = none.
 */
export function searchInternalFieldsOf(browserConfig: unknown): string[] {
  return parseFieldList(browserConfig, 'search_internal_fields') ?? []
}

const PATH = /^[A-Za-z_][A-Za-z0-9_]{0,127}(\.[A-Za-z_][A-Za-z0-9_]{0,127})?$/

/**
 * `browser_config.search_group_detail` (army 11 a3 G): what tells ONE grouped palette
 * row from another that shares its label — four vendors' invoices all numbered 10020.
 * Field names or one relation hop (`vendor.name`), at most three, read AS THE CALLER;
 * the row's second line becomes "DEPLOYMENT TECHNOLOGIES INC · Oct 12, 2026". Unset /
 * malformed = none (the row keeps its snippet).
 */
export function searchGroupDetailOf(browserConfig: unknown): string[] {
  try {
    const bc =
      typeof browserConfig === 'string'
        ? (JSON.parse(browserConfig) as Record<string, unknown>)
        : (browserConfig as Record<string, unknown> | null)
    const raw = bc?.search_group_detail
    if (!Array.isArray(raw)) return []
    const paths = raw.map((v) => String(v ?? '').trim()).filter((v) => PATH.test(v))
    return [...new Set(paths)].slice(0, 3)
  } catch {
    return []
  }
}
