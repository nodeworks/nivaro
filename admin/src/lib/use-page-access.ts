import {
  accessFromMe,
  EVERY_ROLE_KEYS,
  MY_ACCESS_QUERY_KEY,
  MY_ACCESS_QUERY_OPTIONS,
  type MyAccess,
  PERMISSIONS_CHANGED_EVENT,
  permissionsChangeConcerns,
  refreshMyAccess,
  useLiveEvent,
  usePermissionsListenerSeat
} from '@nivaro/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api } from './api'
import { useAuth } from './auth'
import type { PageAccess } from './permission-pages'

/**
 * The person's special permissions for the admin shell (nav, page guard, hub strips, page
 * sections). The same cache entry as the shared `useMyAccess` (MY_ACCESS_QUERY_KEY, same
 * `MyAccess` shape), read with the admin's own client because the shell sits outside any
 * NivaroProvider. Re-read when the server says this person's keys moved.
 *
 * `state`: 'known' (an administrator, or the list has answered at least once — a later failed
 * re-read keeps the last good answer), 'loading' (the first read is under way: a page guard
 * waits instead of sending a holder away) or 'failed' (the first read failed, or `/auth/me`
 * answered without a `permissions` array — an older server, or its read failed there: callers
 * judge as if the table had no say — role settings only, never a redirect on a permission).
 * Only a real array counts as an answer.
 * `access` is null unless the state is 'known'.
 */
export type PageAccessState = 'known' | 'loading' | 'failed'

/** The state from what the read has: an answer (kept after a failed re-read) wins. */
export function pageAccessState(
  isAdmin: boolean,
  enabled: boolean,
  hasAnswer: boolean,
  status: 'pending' | 'error' | 'success'
): PageAccessState {
  if (isAdmin || hasAnswer) return 'known'
  // An answer with no `permissions` array (status success) is as good as a failed read.
  return !enabled || status !== 'pending' ? 'failed' : 'loading'
}

export function usePageAccess(): { access: PageAccess | null; state: PageAccessState } {
  const { user } = useAuth()
  const isAdmin = !!user?.is_admin
  const enabled = !!user && !isAdmin
  const qc = useQueryClient()
  const { data, status } = useQuery<MyAccess>({
    queryKey: MY_ACCESS_QUERY_KEY,
    queryFn: () => api.get('/auth/me').then((r) => accessFromMe(r.data)),
    enabled,
    ...MY_ACCESS_QUERY_OPTIONS
  })
  // One listener per tab (shared with every useMyAccess on this query client).
  const listens = usePermissionsListenerSeat(qc, enabled)
  useLiveEvent(PERMISSIONS_CHANGED_EVENT, () => refreshMyAccess(qc), {
    enabled: listens,
    includeOwn: true,
    match: (p) => permissionsChangeConcerns(p, user?.id ? String(user.id) : null)
  })
  // A missing `permissions` field is unknown, never "holds nothing".
  const permissions = data?.known === true ? data.permissions : undefined
  const state = pageAccessState(isAdmin, enabled, !!permissions, status)
  const access = useMemo<PageAccess | null>(
    () =>
      isAdmin
        ? { isAdmin, permissions: new Set<string>() }
        : permissions
          ? { isAdmin, permissions }
          : null,
    [isAdmin, permissions]
  )
  return { access, state }
}

/**
 * Whether the signed-in person holds `key` (administrators hold every key): undefined until the
 * list is known, so a button renders once, never shown then taken back. When the list is not
 * known (a failed read, or an answer without `permissions`): what everyone had before special
 * permissions — the every-role keys yes, any other no. The server is always the judge.
 * Never a security check.
 */
export function useHolds(key: string): boolean | undefined {
  const { access, state } = usePageAccess()
  if (state === 'loading') return undefined
  if (!access) return EVERY_ROLE_KEYS.has(key)
  return access.isAdmin || access.permissions.has(key)
}
