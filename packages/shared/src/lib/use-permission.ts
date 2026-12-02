import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useItemEditAuth, useOptionalNivaroClient } from '../context'
import { get } from './commands'
import { useLiveEvent } from './live'
import { queryKeys } from './query-keys'
import { PERM_PREFIX, permKeyOf } from './role-list-rule'

/**
 * Special permissions in the browser (spec 2026-12-01 "Browser").
 *
 * `/auth/me` answers `permissions: string[]` — the person's effective keys (admins get every
 * key that is not retired). The browser only shows or hides buttons from it; the server is
 * always the judge. The list is re-read when the server says it changed
 * (`permissions:changed {user_ids}` on the person's own room — ONE listener per tab, see
 * usePermissionsChangedListener) and every ten minutes so an expired grant drops out; it is
 * five minutes fresh and never re-read on window focus (the same load as before 0.3.231).
 *
 * Unknown (no answer yet, a failed read, or an answer without a `permissions` array — an older
 * server, or a read that failed there) = the behaviour before special permissions: the
 * abilities everyone had (EVERY_ROLE_KEYS) show, nothing else does. Only a real array counts.
 */

/** What `useMyAccess` stores: exactly what `listAllows` needs as `who`. */
export interface MyAccess {
  roleId: string | null
  isAdmin: boolean
  permissions: ReadonlySet<string>
  /** `/auth/me` answered a real `permissions` array (false = unknown, see EVERY_ROLE_KEYS). */
  known: boolean
}

/**
 * The core keys code declares with `defaultRoles: '*'` (every role held them before special
 * permissions; api/src/services/core-permissions/*). While a person's list is unknown these are
 * the ones shown, exactly as before 0.3.231. Keep in step with the server's declarations.
 */
export const EVERY_ROLE_KEYS: ReadonlySet<string> = new Set([
  'core.ai.ask',
  'core.ai.autofill',
  'core.chat.create_public_channel',
  'core.chat.record_huddle',
  'core.dashboards.create',
  'core.dashboards.share_public',
  'core.reports.build',
  'core.command_center.view',
  'core.integrations.retry',
  'core.integrations.replay',
  'core.mcp.connect',
  'core.records.merge',
  'core.records.bulk_delete'
])

/**
 * Whether `access` holds `key`: admins every key; a known list by its keys; an unknown one the
 * every-role keys only (what everyone had before special permissions).
 */
export function accessHolds(access: MyAccess, key: string): boolean {
  if (access.isAdmin) return true
  return access.known ? access.permissions.has(key) : EVERY_ROLE_KEYS.has(key)
}

/** One row of `GET /api/special-permissions` (admin). */
export interface SpecialPermissionEntry {
  key: string
  label: string
  description?: string | null
  unlocks?: string | null
  source?: 'core' | 'extension' | 'custom'
  extension_id?: string | null
  retired_at?: string | null
  /** Every role that may sign in holds it ("Every role"); role grants then add nothing. */
  default_all_roles?: boolean
  /** Give with care: the admin page marks it. */
  sensitive?: boolean
  role_count?: number
  allow_count?: number
  deny_count?: number
}

/** One shape each (see query-keys.ts): `MyAccess`, and `SpecialPermissionEntry[]`. */
export const MY_ACCESS_QUERY_KEY = ['nvr-my-access'] as const
/** = `queryKeys.specialPermissions()`; readers use the builder so the key guard sees them. */
export const SPECIAL_PERMISSIONS_QUERY_KEY: readonly unknown[] = queryKeys.specialPermissions()

export const PERMISSIONS_CHANGED_EVENT = 'permissions:changed'

const EMPTY: ReadonlySet<string> = new Set()
const NONE: MyAccess = { roleId: null, isAdmin: false, permissions: EMPTY, known: false }

/**
 * Reads `/auth/me`'s answer (with or without the `data` envelope) into `MyAccess`. A missing or
 * null `permissions` (an older server, or a read that failed there) is UNKNOWN, never "holds
 * nothing".
 */
export function accessFromMe(raw: unknown): MyAccess {
  const r = (raw ?? {}) as Record<string, unknown>
  const me = (r.data && typeof r.data === 'object' ? r.data : r) as Record<string, unknown>
  const known = Array.isArray(me.permissions)
  const list = known ? (me.permissions as unknown[]) : []
  return {
    roleId: typeof me.role === 'string' && me.role ? me.role : null,
    isAdmin: me.is_admin === true,
    permissions: new Set(list.filter((k): k is string => typeof k === 'string' && k !== '')),
    known
  }
}

/** One `/auth/me` read every five minutes at most, as before 0.3.231; no re-read on focus. */
export const MY_ACCESS_QUERY_OPTIONS = {
  staleTime: 5 * 60_000,
  refetchInterval: 10 * 60_000,
  refetchOnWindowFocus: false
} as const

/** Per query client (one per tab): the mounted readers, in mount order; the first listens. */
interface ListenerSeats {
  order: object[]
  subs: Set<() => void>
}
const seats = new WeakMap<QueryClient, ListenerSeats>()

function seatsOf(qc: QueryClient): ListenerSeats {
  let s = seats.get(qc)
  if (!s) {
    s = { order: [], subs: new Set() }
    seats.set(qc, s)
  }
  return s
}

/**
 * True for exactly ONE mounted reader of the person's access per query client (the first one
 * mounted; the next takes over when it unmounts), so a `permissions:changed` event re-reads
 * `/auth/me` once per tab, not once per mounted hook. Shared by `useMyAccess` and the admin
 * shell's `usePageAccess`.
 */
export function usePermissionsListenerSeat(qc: QueryClient, active: boolean): boolean {
  const [me] = useState<object>(() => ({}))
  const s = seatsOf(qc)
  useEffect(() => {
    if (!active) return
    s.order.push(me)
    for (const fn of s.subs) fn()
    return () => {
      const i = s.order.indexOf(me)
      if (i >= 0) s.order.splice(i, 1)
      for (const fn of s.subs) fn()
    }
  }, [s, me, active])
  return useSyncExternalStore(
    (cb) => {
      s.subs.add(cb)
      return () => {
        s.subs.delete(cb)
      }
    },
    () => active && s.order[0] === me,
    () => false
  )
}

/** Re-reads the person's access once (a read already under way is reused, never restarted). */
export function refreshMyAccess(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: MY_ACCESS_QUERY_KEY }, { cancelRefetch: false })
}

/** Whether a `permissions:changed` payload names this person (no ids = everyone listening). */
export function permissionsChangeConcerns(payload: unknown, userId: string | null): boolean {
  const ids = (payload as { user_ids?: unknown } | null)?.user_ids
  if (!Array.isArray(ids) || ids.length === 0 || !userId) return true
  const me = userId.toUpperCase()
  return ids.some((id) => typeof id === 'string' && id.toUpperCase() === me)
}

/**
 * The signed-in person's role, admin flag and special permissions. `enabled: false` reads
 * nothing (callers that only need it for some forms). Without a Nivaro client: nothing held.
 */
export function useMyAccess(opts: { enabled?: boolean } = {}): MyAccess {
  const client = useOptionalNivaroClient()
  const { userId } = useItemEditAuth()
  const qc = useQueryClient()
  const enabled = opts.enabled !== false && !!client
  const { data } = useQuery<MyAccess>({
    queryKey: MY_ACCESS_QUERY_KEY,
    queryFn: async () => accessFromMe(await client!.request(get('/auth/me'))),
    enabled,
    ...MY_ACCESS_QUERY_OPTIONS
  })
  const listens = usePermissionsListenerSeat(qc, enabled)
  useLiveEvent(PERMISSIONS_CHANGED_EVENT, () => refreshMyAccess(qc), {
    enabled: listens,
    includeOwn: true,
    match: (p) => permissionsChangeConcerns(p, userId || null)
  })
  return data ?? NONE
}

/** The person's effective special-permission keys. */
export function useMyPermissions(): ReadonlySet<string> {
  return useMyAccess().permissions
}

/**
 * Whether the person holds `key` (admins hold every key). While the list is unknown: the
 * every-role keys only (accessHolds). Never a security check.
 */
export function usePermission(key: string): boolean {
  return accessHolds(useMyAccess(), key)
}

/**
 * The permission catalog for role pickers (admin only — anyone else gets an empty list, so a
 * picker simply shows no "Special permissions" group).
 */
export function useSpecialPermissionsList(
  opts: { enabled?: boolean } = {}
): SpecialPermissionEntry[] | undefined {
  const client = useOptionalNivaroClient()
  const { data } = useQuery<SpecialPermissionEntry[]>({
    queryKey: queryKeys.specialPermissions(),
    queryFn: () =>
      client!
        .request<{ data?: unknown }>(get('/special-permissions'))
        .then((r) => normalizePermissionList(r?.data)),
    enabled: opts.enabled !== false && !!client,
    staleTime: 60_000,
    retry: false
  })
  return data
}

/** Keeps only well-formed rows of a catalog answer. */
export function normalizePermissionList(raw: unknown): SpecialPermissionEntry[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (p): p is SpecialPermissionEntry =>
      !!p &&
      typeof p === 'object' &&
      typeof (p as { key?: unknown }).key === 'string' &&
      (p as { key: string }).key !== ''
  )
}

/** The value a role list stores for a permission. */
export function permEntryFor(key: string): string {
  return `${PERM_PREFIX}${key}`
}

/**
 * How a role-list entry reads to a person: a role's name, a permission's label, or an
 * honest "Unknown …" so a dangling entry can still be removed.
 */
export function roleListEntryLabel(
  entry: string,
  roles: ReadonlyArray<{ id: string; name: string }>,
  permissions: ReadonlyArray<SpecialPermissionEntry> | undefined
): { label: string; permission: boolean; retired: boolean } {
  const key = permKeyOf(entry)
  if (key) {
    const p = permissions?.find((x) => x.key === key)
    return {
      label: p?.label?.trim() || (permissions ? 'Unknown permission' : key),
      permission: true,
      retired: !!p?.retired_at
    }
  }
  const up = entry.toUpperCase()
  const role = roles.find((r) => r.id.toUpperCase() === up)
  return { label: role?.name ?? 'Unknown role', permission: false, retired: false }
}

/** Memoised `roleListEntryLabel` lookups for one picker. */
export function useRoleListLabels(
  roles: ReadonlyArray<{ id: string; name: string }>,
  permissions: ReadonlyArray<SpecialPermissionEntry> | undefined
): (entry: string) => ReturnType<typeof roleListEntryLabel> {
  return useMemo(
    () => (entry: string) => roleListEntryLabel(entry, roles, permissions),
    [roles, permissions]
  )
}
