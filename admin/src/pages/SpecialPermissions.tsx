import { SpecialPermissionsView } from '@nivaro/shared'
import { useSearchParams } from 'react-router'
import { useAuth } from '@/lib/auth'

/**
 * Special permissions (/special-permissions) — the shared page (@nivaro/shared
 * SpecialPermissionsView, also efp-new's /admin/special-permissions). The open permission
 * rides `?permission=<key>` so a link (Roles, a profile, Used by) can open it.
 */
export function SpecialPermissionsPage() {
  const { user } = useAuth()
  const isAdmin = (user as { is_admin?: boolean } | null)?.is_admin ?? false
  const [params, setParams] = useSearchParams()
  return (
    <SpecialPermissionsView
      isAdmin={isAdmin}
      initialKey={params.get('permission')}
      onSelectedChange={(key) =>
        setParams(
          (prev) => {
            const next = new URLSearchParams(prev)
            if (key) next.set('permission', key)
            else next.delete('permission')
            return next
          },
          { replace: true }
        )
      }
    />
  )
}
