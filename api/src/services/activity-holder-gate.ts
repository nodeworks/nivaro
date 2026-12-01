import type { User } from '../types.js'
import { guardFieldFilter } from './activity-field-guard.js'
import { type normalizeActivityFilters, VIEW_AS_MOVE_ACTION } from './activity-filters.js'
import { getAllowedFields } from './permissions.js'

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
