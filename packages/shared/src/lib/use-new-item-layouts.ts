import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useItemEditAuth, useNivaroClient } from '../context'
import { get } from './commands'
import { listAllows } from './role-list-rule'
import { useMyAccess } from './use-permission'

/**
 * Layout choices for a "New item" button — the same slug-opt-in rules the
 * admin's classic browser used: grouped layouts only, a non-active layout
 * joins the menu when it has a slug and isn't create_hidden, role-conditioned
 * layouts only show for matching roles (admins see all). Returns null when no
 * alternative layouts exist — hosts render their plain button.
 */
export interface CreateLayoutOption {
  id: number
  name: string
  slug: string | null
  create_label: string | null
  /** Quick-picker steps (layout.quick_picker) — a row offers "Quick pick" when set. */
  quick_picker?: string[] | null
  create_hidden: boolean | number
  is_active: boolean | number
  layout_type: string
  conditions: { role_ids?: string[] } | null
}

export function useNewItemLayouts(
  collection: string | null | undefined
): { active: CreateLayoutOption | null; options: CreateLayoutOption[] } | null {
  const client = useNivaroClient()
  const { isAdmin } = useItemEditAuth()

  // Role + special permissions for conditional layouts — ItemEditAuth carries only id/isAdmin.
  const me = useMyAccess({ enabled: !!collection })

  const { data: layouts } = useQuery<CreateLayoutOption[]>({
    queryKey: ['nvr-create-layouts', collection],
    queryFn: () =>
      client
        .request<{ data: CreateLayoutOption[] }>(
          get('/collection-layouts', { collection: collection as string })
        )
        .then((r) => r.data ?? []),
    enabled: !!collection,
    staleTime: 60_000
  })

  return useMemo(() => {
    if (!collection) return null
    // The server's layout rule: admins see all; a role id (any case) or a held special
    // permission (`perm:<key>`) matches; no list = everyone.
    const who = { roleId: me.roleId, isAdmin: isAdmin || me.isAdmin, permissions: me.permissions }
    const visible = (layouts ?? []).filter((l) => {
      if (l.layout_type !== 'grouped') return false
      return listAllows(l.conditions?.role_ids, who, true)
    })
    const options = visible.filter((l) => l.slug && !l.is_active && !l.create_hidden)
    if (options.length === 0) return null
    return { active: visible.find((l) => !!l.is_active) ?? null, options }
  }, [collection, layouts, me, isAdmin])
}
