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
 * `ready` is false only while a non-administrator's list is still loading: a page guard waits
 * for it instead of sending a holder away from a page their permission opens.
 * Administrators hold every key and are never waited on.
 */
export function usePageAccess(): { access: PageAccess; ready: boolean } {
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
  const access = useMemo<PageAccess>(
    () => ({ isAdmin, permissions: permissions ?? new Set<string>() }),
    [isAdmin, permissions]
  )
  return { access, ready: !enabled || status !== 'pending' }
}

/** Whether the signed-in person holds `key` (administrators hold every key). Never a security check. */
export function useHolds(key: string): boolean {
  const { access } = usePageAccess()
  return access.isAdmin || access.permissions.has(key)
}
