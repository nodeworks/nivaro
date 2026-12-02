/**
 * People CSV export — the pure half of PeopleExportButton: the column list the API offers
 * (GET /api/users/export/columns), the picked order, the request URL and the remembered choice.
 */

export interface PeopleExportColumn {
  key: string
  label: string
  group: string
  default: boolean
}

/** The list filters the file must match (what the admin is looking at). */
export interface PeopleExportFilters {
  search?: string
  /** The list's admin filter, e.g. `{status: {_eq: 'active'}}` (sent as `filter=<JSON>`). */
  filter?: Record<string, unknown> | null
  includeSuspended?: boolean
  /** The redacted / hidden accounts view (`hidden=only`). */
  hidden?: boolean
  /** Leave out service, integration, bot and placeholder accounts (`people=1`). */
  peopleOnly?: boolean
  /** The list's sort (`last_name`, `-created_at` …); the file is in name order without it. */
  sort?: string
}

/** Groups in the order the API lists their first column. */
export function groupColumns(
  columns: PeopleExportColumn[]
): Array<{ group: string; columns: PeopleExportColumn[] }> {
  const out: Array<{ group: string; columns: PeopleExportColumn[] }> = []
  for (const c of columns) {
    let g = out.find((x) => x.group === c.group)
    if (!g) {
      g = { group: c.group, columns: [] }
      out.push(g)
    }
    g.columns.push(c)
  }
  return out
}

export const defaultPicks = (columns: PeopleExportColumn[]) =>
  columns.filter((c) => c.default).map((c) => c.key)

/** Ticking adds at the end (the order is the file's); unticking removes. */
export function toggleKey(picked: string[], key: string, on: boolean): string[] {
  if (on) return picked.includes(key) ? picked : [...picked, key]
  return picked.filter((k) => k !== key)
}

/** Add every key not yet picked, at the end, in the order given. */
export function addKeys(picked: string[], keys: string[]): string[] {
  return [...picked, ...keys.filter((k) => !picked.includes(k))]
}

/** Move one picked key up (-1) or down (+1); out of range = unchanged. */
export function moveKey(picked: string[], key: string, by: -1 | 1): string[] {
  const i = picked.indexOf(key)
  const j = i + by
  if (i < 0 || j < 0 || j >= picked.length) return picked
  const next = [...picked]
  next[i] = picked[j]
  next[j] = key
  return next
}

/** `columns=…&search=…&filter=…&include_suspended=true&hidden=only&people=1&sort=…` */
export function peopleExportQuery(picked: string[], f: PeopleExportFilters): string {
  const qs = new URLSearchParams()
  qs.set('columns', picked.join(','))
  if (f.search?.trim()) qs.set('search', f.search.trim())
  if (f.filter && Object.keys(f.filter).length > 0) qs.set('filter', JSON.stringify(f.filter))
  if (f.hidden) qs.set('hidden', 'only')
  else if (f.includeSuspended) qs.set('include_suspended', 'true')
  if (f.peopleOnly) qs.set('people', '1')
  if (f.sort) qs.set('sort', f.sort)
  return qs.toString()
}

/** The file name the server sent, else `people-<today>.csv`. */
export function exportFileName(disposition: string | null, now = new Date()): string {
  const m = /filename="([^"]+)"/.exec(disposition ?? '')
  return m?.[1] ?? `people-${now.toISOString().slice(0, 10)}.csv`
}

const storageKey = (viewer: string) => `nvr:people-export:${viewer || 'me'}`

/** The viewer's last column choice, known keys only; null when there is none. */
export function readSavedPicks(viewer: string, columns: PeopleExportColumn[]): string[] | null {
  try {
    const raw = window.localStorage.getItem(storageKey(viewer))
    if (!raw) return null
    const list = JSON.parse(raw) as unknown
    if (!Array.isArray(list)) return null
    const known = new Set(columns.map((c) => c.key))
    const keys = list.filter((k): k is string => typeof k === 'string' && known.has(k))
    return keys.length > 0 ? [...new Set(keys)] : null
  } catch {
    return null
  }
}

export function savePicks(viewer: string, picked: string[]): void {
  try {
    window.localStorage.setItem(storageKey(viewer), JSON.stringify(picked))
  } catch {
    /* private window / storage blocked: the choice just is not remembered */
  }
}
