import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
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
 * (`permissions:changed {user_ids}` on the person's own room), on window focus once it is a
 * minute old, and every ten minutes so an expired grant drops out.
 */

/** What `useMyAccess` stores: exactly what `listAllows` needs as `who`. */
export interface MyAccess {
  roleId: string | null
  isAdmin: boolean
  permissions: ReadonlySet<string>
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
const NONE: MyAccess = { roleId: null, isAdmin: false, permissions: EMPTY }

/** Reads `/auth/me`'s answer (with or without the `data` envelope) into `MyAccess`. */
export function accessFromMe(raw: unknown): MyAccess {
  const r = (raw ?? {}) as Record<string, unknown>
  const me = (r.data && typeof r.data === 'object' ? r.data : r) as Record<string, unknown>
  const list = Array.isArray(me.permissions) ? me.permissions : []
  return {
    roleId: typeof me.role === 'string' && me.role ? me.role : null,
    isAdmin: me.is_admin === true,
    permissions: new Set(list.filter((k): k is string => typeof k === 'string' && k !== ''))
  }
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
    staleTime: 60_000,
    refetchInterval: 10 * 60_000,
    refetchOnWindowFocus: true
  })
  useLiveEvent(
    PERMISSIONS_CHANGED_EVENT,
    () => void qc.invalidateQueries({ queryKey: MY_ACCESS_QUERY_KEY }),
    {
      enabled,
      includeOwn: true,
      match: (p) => permissionsChangeConcerns(p, userId || null)
    }
  )
  return data ?? NONE
}

/** The person's effective special-permission keys. */
export function useMyPermissions(): ReadonlySet<string> {
  return useMyAccess().permissions
}

/** Whether the person holds `key` (admins hold every key). Never a security check. */
export function usePermission(key: string): boolean {
  const access = useMyAccess()
  return access.isAdmin || access.permissions.has(key)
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
