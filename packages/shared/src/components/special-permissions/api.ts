import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { useNivaroClient } from '../../context'
import { get } from '../../lib/commands'
import { queryKeys } from '../../lib/query-keys'
import { normalizePermissionList, type SpecialPermissionEntry } from '../../lib/use-permission'

/**
 * Reads behind the Special permissions page and the profile section, all through the host's
 * Nivaro client (`/api/special-permissions`, admin; a person may read their own
 * `/users/:id`). Every key root here stores one shape (query-keys.ts rule). The list lives
 * under `queryKeys.specialPermissions()` as normalizePermissionList rows — the same entry the
 * role pickers read — so one write refreshes both; the page fills in missing counts with
 * `select` (never stored).
 */

export type PermissionSource = 'core' | 'extension' | 'custom'

export interface SpecialPermission {
  key: string
  label: string
  description: string | null
  unlocks: string | null
  source: PermissionSource
  extension_id: string | null
  retired_at: string | null
  role_count: number
  allow_count: number
  deny_count: number
}

export interface PermissionPerson {
  user_id: string
  name: string
  effect: 'allow' | 'deny'
  expires_at: string | null
  note: string | null
  granted_by: string | null
  granted_at: string | null
  expired: boolean
}

export interface PermissionUse {
  kind: string
  label: string
  href: string
}

export interface PermissionDetail extends SpecialPermission {
  roles: Array<{ id: string; name: string }>
  people: PermissionPerson[]
  holders_total: number
  used_by: PermissionUse[]
  /** The server could not finish the "where is it used" scan (used_by may be incomplete). */
  used_by_failed?: boolean
}

export type HolderState = 'role' | 'added' | 'removed'

export interface PermissionHolder {
  user_id: string
  name: string
  role_name: string | null
  state: HolderState
}

export interface PersonPermissionRow {
  key: string
  label: string
  source: PermissionSource
  state: 'role' | 'added' | 'removed' | 'none'
  effect_by_role: boolean
  expires_at: string | null
  note: string | null
  has: boolean
}

export const SP_BASE = '/special-permissions'

export const spPath = (key: string) => `${SP_BASE}/${encodeURIComponent(key)}`

/** Query keys (one root = one shape). Prefix invalidation works on each root. */
export const SP_KEYS = {
  detail: (key: string) => ['special-permission', key] as const,
  holders: (key: string, q: string, state: HolderState | '', offset: number) =>
    ['special-permission-holders', key, q, state, offset] as const,
  person: (userId: string) => ['special-permissions-person', userId] as const,
  roles: ['nvr-roles-lite'] as const
}

/** A catalog row with every field the page reads (older or partial rows read as empty). */
function withDefaults(p: SpecialPermissionEntry): SpecialPermission {
  return {
    key: p.key,
    label: p.label || p.key,
    description: p.description ?? null,
    unlocks: p.unlocks ?? null,
    source: p.source ?? 'core',
    extension_id: p.extension_id ?? null,
    retired_at: p.retired_at ?? null,
    role_count: p.role_count ?? 0,
    allow_count: p.allow_count ?? 0,
    deny_count: p.deny_count ?? 0
  }
}

const fillRows = (rows: SpecialPermissionEntry[]) => rows.map(withDefaults)

/** Every permission (GET /special-permissions): the shared catalog entry, filled in. */
export function usePermissionList(enabled = true) {
  const client = useNivaroClient()
  return useQuery({
    queryKey: queryKeys.specialPermissions(),
    queryFn: () =>
      client
        .request<{ data?: unknown }>(get('/special-permissions'))
        .then((r) => normalizePermissionList(r?.data)),
    select: fillRows,
    enabled,
    staleTime: 30_000
  })
}

/** One permission with its roles, people exceptions, head count and where it is named. */
export function usePermissionDetail(key: string | null) {
  const client = useNivaroClient()
  return useQuery<PermissionDetail>({
    queryKey: SP_KEYS.detail(key ?? ''),
    queryFn: () =>
      client.request<{ data: PermissionDetail }>(get(spPath(key as string))).then((r) => r.data),
    enabled: !!key
  })
}

export const HOLDERS_PAGE = 50

/** Who has it, paged and searchable (a role can hold hundreds of people). */
export function usePermissionHolders(
  key: string,
  q: string,
  state: HolderState | '',
  offset: number
) {
  const client = useNivaroClient()
  return useQuery<{ data: PermissionHolder[]; total: number }>({
    queryKey: SP_KEYS.holders(key, q, state, offset),
    queryFn: () =>
      client
        .request<{ data: PermissionHolder[]; total: number }>(
          get(`${spPath(key)}/holders`, {
            ...(q ? { q } : {}),
            ...(state ? { state } : {}),
            offset,
            limit: HOLDERS_PAGE
          })
        )
        .then((r) => ({ data: r.data ?? [], total: Number(r.total ?? 0) })),
    placeholderData: keepPreviousData
  })
}

/** Every permission with one person's state (admin, or the person themself). */
export function usePersonPermissions(userId: string | null) {
  const client = useNivaroClient()
  return useQuery<PersonPermissionRow[]>({
    queryKey: SP_KEYS.person(userId ?? ''),
    queryFn: () =>
      client
        .request<{ data: PersonPermissionRow[] }>(
          get(`${SP_BASE}/users/${encodeURIComponent(userId as string)}`)
        )
        .then((r) => (Array.isArray(r.data) ? r.data : [])),
    enabled: !!userId
  })
}

/** Role names (same key + shape as the View-as role picker's read). */
export function useRolesLite(enabled = true) {
  const client = useNivaroClient()
  return useQuery<Array<{ id: string; name: string }>>({
    queryKey: SP_KEYS.roles,
    queryFn: () =>
      client
        .request<{ data: Array<{ id: string; name: string }> }>(get('/roles'))
        .then((r) => (r.data ?? []).map((x) => ({ id: String(x.id), name: String(x.name) }))),
    enabled,
    staleTime: 5 * 60_000
  })
}

/** After any grant or catalog write: every reader of special permissions re-reads. */
export function useRefreshPermissions() {
  const qc = useQueryClient()
  return useCallback(() => {
    for (const root of [
      'special-permissions',
      'special-permission',
      'special-permission-holders',
      'special-permissions-person'
    ]) {
      void qc.invalidateQueries({ queryKey: [root] })
    }
  }, [qc])
}

// ─── Wording ─────────────────────────────────────────────────────────────────

export function sourceLabel(p: Pick<SpecialPermission, 'source' | 'extension_id'>): string {
  if (p.source === 'core') return 'Core'
  if (p.source === 'custom') return 'Custom'
  return p.extension_id || 'Extension'
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** "3 roles · 2 people" — the list row's meta. */
export function holdMeta(p: Pick<SpecialPermission, 'role_count' | 'allow_count' | 'deny_count'>) {
  const people = (p.allow_count ?? 0) + (p.deny_count ?? 0)
  return `${plural(p.role_count ?? 0, 'role')} · ${plural(people, 'person', 'people')}`
}

/**
 * The detail's plain-language answer: "Workflow Creator and Workflow Approver, plus 2 people
 * added, 1 removed — 852 people in all". Expired exceptions no longer count.
 */
export function summaryLine(d: Pick<PermissionDetail, 'roles' | 'people' | 'holders_total'>) {
  const live = d.people.filter((p) => !p.expired)
  const added = live.filter((p) => p.effect === 'allow').length
  const removed = live.filter((p) => p.effect === 'deny').length
  const roles = joinNames(d.roles.map((r) => r.name))
  const total = `${plural(d.holders_total ?? 0, 'person', 'people')} in all`
  if (!roles && added === 0) {
    return removed > 0 ? `No one — ${plural(removed, 'person', 'people')} removed` : 'No one yet'
  }
  let head: string
  if (roles) {
    const extras: string[] = []
    if (added > 0) extras.push(`plus ${plural(added, 'person', 'people')} added`)
    if (removed > 0)
      extras.push(
        added > 0 ? `${removed} removed` : `with ${plural(removed, 'person', 'people')} removed`
      )
    head = extras.length ? `${roles}, ${extras.join(', ')}` : roles
  } else {
    head = `${plural(added, 'person', 'people')} added`
    if (removed > 0) head += `, ${removed} removed`
  }
  return `${head} — ${total}`
}

// ─── Dates ───────────────────────────────────────────────────────────────────

/** An end date as the date input shows it (local calendar day), '' for none. */
export function toDateInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** A picked calendar day → the grant ends at the close of that local day. */
export function fromDateInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const d = new Date(`${value}T23:59:59`)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** Today as the date input's `min`. */
export function todayInput(): string {
  return toDateInput(new Date().toISOString())
}

/** The `used_by` list a 409 PERMISSION_IN_USE refusal carries, else null. */
export function usedByOf(err: unknown): PermissionUse[] | null {
  const e = err as { code?: string | null; response?: unknown } | null
  const body = (e?.response ?? null) as {
    code?: string
    used_by?: PermissionUse[]
    data?: { code?: string; used_by?: PermissionUse[] }
  } | null
  const code = e?.code ?? body?.code ?? body?.data?.code
  if (code !== 'PERMISSION_IN_USE') return null
  const list = body?.used_by ?? body?.data?.used_by
  return Array.isArray(list) ? list : []
}
