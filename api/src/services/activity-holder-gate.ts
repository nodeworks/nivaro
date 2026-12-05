import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { castText } from '../db/sql-dialect.js'
import type { User } from '../types.js'
import { gatesUnrestricted } from './access-gates-open.js'
import { guardFieldFilter } from './activity-field-guard.js'
import { type normalizeActivityFilters, VIEW_AS_MOVE_ACTION } from './activity-filters.js'
import { getAllowedFields } from './permissions.js'
import { applyAccessGates, compileAccessGates } from './record-access.js'

type ActivityFilters = ReturnType<typeof normalizeActivityFilters>['filters']

export interface ActivityFilterRefusal {
  status: number
  error: string
  code: string
}

/**
 * The ONE filter gate for every activity read a non-administrator may reach through "Read the
 * full activity log" (special permission): the table, its facets, the audit CSV and its
 * background export job. A changed-field filter needs a collection and fields their role may
 * read (no oracle on a field they cannot read), and no View-as filter: only administrators ever
 * see that an administrator viewed as someone. Null = go on (administrators always).
 */
export async function activityFilterRefusal(
  user: User,
  isAdmin: boolean,
  filters: ActivityFilters
): Promise<ActivityFilterRefusal | null> {
  if (isAdmin) return null
  if (filters.actor_kinds?.includes('view_as' as never))
    return {
      status: 403,
      error: 'Filtering by View-as is for administrators',
      code: 'FILTER_NOT_ALLOWED'
    }
  const guard = await guardFieldFilter(user, false, filters, 'refuse')
  return guard.refusal
    ? { status: guard.refusal.status, error: guard.refusal.error, code: guard.refusal.code }
    : null
}

/** A changed-field name list cut to what the reader's role may read (null = every field). */
export function readableFieldNames(names: string[], allowed: string[] | null): string[] {
  if (allowed === null || allowed.includes('*')) return names
  const ok = new Set(allowed)
  return names.filter((f) => ok.has(f))
}

/**
 * Activity rows as a non-administrator reads them, for every holder-reachable read (table,
 * detail, audit CSV, its background job): no IP / user agent, no administrator behind a View-as
 * write and no View-as move attribution row (routes/activity.ts forNonAdmin), and changed field
 * names (`changes`, `fields_changed`) only where their role may read the field.
 */
export async function holderActivityRows(
  user: User,
  rows: Array<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  const { forNonAdmin } = await import('../routes/activity.js')
  const kept = rows.filter((r) => r.action !== VIEW_AS_MOVE_ACTION)
  const shown = await forNonAdmin(user, kept)
  const allowed = new Map<string, string[] | null>()
  for (const c of new Set(kept.map((r) => String(r.collection ?? '')))) {
    if (c) allowed.set(c, await getAllowedFields(user, 'read', c).catch(() => []))
  }
  return shown.map((r) => {
    if (!Array.isArray(r.fields_changed)) return r
    const c = String(r.collection ?? '')
    // null = every field (kept as null, never read as an empty list).
    const fields = allowed.has(c) ? (allowed.get(c) as string[] | null) : []
    return { ...r, fields_changed: readableFieldNames(r.fields_changed as string[], fields) }
  })
}

/**
 * Administrators' own reading trail and internal rows: never shown to a holder, their own
 * included (compliance reads of chats, AI calls, delivery drills, file downloads, the support
 * desk's rule log).
 */
const ADMIN_ACTIONS = [
  'chat-admin-read',
  'chat-admin-search',
  'ai-call-read',
  'ai-call-search',
  'ai-call-export',
  'ai-conversation-admin-read',
  'delivery-analytics-drill',
  'file-download',
  'hub-access-review-read',
  'person-day-read',
  'revision-value-search',
  'support-traffic-view',
  'session-recording-export',
  'view-as-move'
]
const ADMIN_ACTION_PATTERNS = ['%admin%', '%-read', '%-search']
const INTERNAL_COLLECTIONS = ['nivaro_support_rules']

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/**
 * Which activity rows a holder of "Read the full activity log" (not an administrator) reaches,
 * as a condition for every query of the table, facets and audit CSV — so pages, totals and
 * facet counts all come from the same set: their own actions, plus entries on records they can
 * read as themselves (collections they may read; where a row filter or User Scope applies, only
 * the record ids that pass it). Administrators' compliance reads and internal rows never.
 */
export async function holderActivityScope(
  user: User,
  filters: Pick<ActivityFilters, 'collections'>,
  opts: { cacheOn?: object; only?: string[] } = {}
): Promise<(qb: Knex.QueryBuilder) => void> {
  // One answer per request (the table's page, count and bursts, or a CSV, ask once each; a
  // detail asks for one collection): cached on the request object, never module-wide.
  const wanted = opts.only ?? (filters.collections?.length ? filters.collections : null)
  const key = JSON.stringify([String(user.id), wanted])
  const bag = opts.cacheOn as { [SCOPE_CACHE]?: Map<string, Promise<ScopeFn>> } | undefined
  const cached = bag?.[SCOPE_CACHE]?.get(key)
  if (cached) return cached
  const made = buildScope(user, wanted)
  if (bag) {
    bag[SCOPE_CACHE] ??= new Map()
    bag[SCOPE_CACHE].set(key, made)
  }
  return made
}

type ScopeFn = (qb: Knex.QueryBuilder) => void
const SCOPE_CACHE = Symbol('holder-activity-scope')
/** Collections whose gates are compiled at once (each is a few permission reads). */
const GATE_WIDTH = 8

async function buildScope(user: User, wanted: string[] | null): Promise<ScopeFn> {
  const me = String(user.id)
  // Only the collections this read can return: the filter's when it names some (`only` for a
  // detail: the entry's own, [] = none); else every registered collection.
  const asked = wanted
    ? wanted
    : (
        (await db('nivaro_collections')
          .select('collection')
          .catch(() => [])) as Array<{ collection: string }>
      ).map((r) => String(r.collection))
  const names = [...new Set(asked)].filter((c) => NAME.test(c) && !/^(nivaro_|directus_)/i.test(c))
  const gates: Array<Awaited<ReturnType<typeof compileAccessGates>> | null> = []
  for (let i = 0; i < names.length; i += GATE_WIDTH)
    gates.push(
      ...(await Promise.all(
        names.slice(i, i + GATE_WIDTH).map((c) => compileAccessGates(user, c).catch(() => null))
      ))
    )
  const open: string[] = []
  const gated: Array<{ collection: string; ids: Knex.QueryBuilder }> = []
  names.forEach((c, i) => {
    const g = gates[i]
    if (!g?.permitted || g.strict) return
    if (gatesUnrestricted(g)) {
      open.push(c)
      return
    }
    const idColumn = db.raw('??', [`${c}.id`]).toQuery()
    const ids = db(c).select(db.raw(`${castText(db, idColumn, 64)} as id`))
    applyAccessGates(ids, g)
    gated.push({ collection: c, ids })
  })
  return (qb) => {
    qb.where((w) => {
      w.where('a.user', me)
      if (open.length) w.orWhereIn('a.collection', open)
      for (const g of gated)
        w.orWhere((x) => x.where('a.collection', g.collection).whereIn('a.item', g.ids))
    })
    qb.whereNotIn('a.action', ADMIN_ACTIONS)
    for (const p of ADMIN_ACTION_PATTERNS) qb.whereNot('a.action', 'like', p)
    qb.where((w) => w.whereNull('a.collection').orWhereNotIn('a.collection', INTERNAL_COLLECTIONS))
  }
}

/** The actor-kind facet as a holder reads it: View-as writes counted as the person's own. */
export function foldViewAsBucket<T extends { value: string; count: number }>(values: T[]): T[] {
  const viewAs = values.find((v) => v.value === 'view_as')
  if (!viewAs) return values
  const rest = values.filter((v) => v !== viewAs)
  const person = rest.find((v) => v.value === 'person')
  if (person) return rest.map((v) => (v === person ? { ...v, count: v.count + viewAs.count } : v))
  return [...rest, { ...viewAs, value: 'person' }].sort((a, b) => b.count - a.count)
}
