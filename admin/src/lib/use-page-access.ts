import {
  accessFromMe,
  MY_ACCESS_QUERY_KEY,
  type MyAccess,
  PERMISSIONS_CHANGED_EVENT,
  permissionsChangeConcerns,
  useLiveEvent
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
 * waits instead of sending a holder away) or 'failed' (the first read failed: callers judge as
 * if the table had no say — role settings only, never a redirect on a permission).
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
  return !enabled || status === 'error' ? 'failed' : 'loading'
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
      match: (p) => permissionsChangeConcerns(p, user?.id ? String(user.id) : null)
    }
  )
  const permissions = data?.permissions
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
 * list is known, so a button renders once, never shown then taken back. A first read that
 * failed answers true — the server is always the judge, the button only stops hiding.
 * Never a security check.
 */
export function useHolds(key: string): boolean | undefined {
  const { access, state } = usePageAccess()
  if (state === 'loading') return undefined
  if (!access) return true
  return access.isAdmin || access.permissions.has(key)
}
