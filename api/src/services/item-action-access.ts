import type { ItemActionDef } from '@nivaro/extension-kit'
import type { FastifyRequest } from 'fastify'

/**
 * Who may see and run an item action (the record button, its choices, preflight, execute and
 * the bulk run). An action is restricted when it says `admin_only` or names a special
 * `permission`; a restricted action is open to an administrator, and to a person holding its
 * permission (never made an admin by it — every record gate still judges them). An unrestricted
 * action is open to everyone signed in, exactly as before.
 */
export function itemActionRestricted(action: Pick<ItemActionDef, 'admin_only' | 'permission'>) {
  return action.admin_only === true || permissionOf(action) !== null
}

function permissionOf(action: Pick<ItemActionDef, 'permission'>): string | null {
  const key = action.permission
  return typeof key === 'string' && key.trim() !== '' ? key.trim() : null
}

export async function mayUseItemAction(
  action: Pick<ItemActionDef, 'admin_only' | 'permission'>,
  req: FastifyRequest
): Promise<boolean> {
  if (!itemActionRestricted(action)) return true
  if (req.isAdmin) return true
  const key = permissionOf(action)
  if (!key || !req.user) return false
  const { hasPermission } = await import('./special-permissions.js')
  return hasPermission(req.user, key, req).catch(() => false)
}

/** The refusal body an action the caller may not use answers with (403). */
export function itemActionRefusal(action: Pick<ItemActionDef, 'label' | 'permission'>): {
  error: string
  code: 'ADMIN_ONLY'
} {
  return {
    error: permissionOf(action)
      ? `${action.label} needs a special permission you do not have`
      : `${action.label} is for administrators only`,
    code: 'ADMIN_ONLY'
  }
}
