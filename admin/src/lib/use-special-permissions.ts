import { normalizePermissionList, queryKeys, type SpecialPermissionEntry } from '@nivaro/shared'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'

/**
 * The special-permission catalog for admin role pickers that sit outside a NivaroProvider
 * (`GET /api/special-permissions`, admin). Same key (`queryKeys.specialPermissions()`) and
 * shape (normalizePermissionList rows) as the shared `useSpecialPermissionsList` and the
 * Special permissions page, so all fill one cache entry. A failed read = no permissions
 * group, the roles still work.
 */
export function useSpecialPermissionCatalog(enabled = true): SpecialPermissionEntry[] | undefined {
  const { data } = useQuery<SpecialPermissionEntry[]>({
    queryKey: queryKeys.specialPermissions(),
    queryFn: () =>
      api
        .get<{ data?: unknown }>('/special-permissions')
        .then((r) => normalizePermissionList(r.data?.data)),
    enabled,
    staleTime: 60_000,
    retry: false
  })
  return data
}
