/**
 * A transition's `required_roles`: who may make the move. Role ids and special permissions
 * (`perm:<key>`), stored as written (api routes/pipelines.ts toJsonStr). Empty = no limit:
 * anyone who can otherwise make the move (services/manual-transition-gate.ts skips an empty
 * list). Administrators always pass.
 */
import { permKeyOf } from '../../lib/role-list-rule'
import { type SpecialPermissionEntry, useSpecialPermissionsList } from '../../lib/use-permission'
import { RolesPicker } from '../layout-editor/editors/RolesPicker'
import { type PipelineRoleRow, usePipelineRoleRows } from './BindingStartStateSettings'

/**
 * Names for the read-back sentence: a role by its name, a permission as "holders of …".
 * Role ids are matched without case, as the server does.
 */
export function transitionWhoLabels(
  roles: ReadonlyArray<{ id: string; name: string }>,
  permissions: ReadonlyArray<SpecialPermissionEntry> | undefined,
  entries: readonly string[] | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of entries ?? []) {
    const key = permKeyOf(entry)
    if (key) {
      const p = permissions?.find((x) => x.key === key)
      if (p) out[entry] = `holders of “${p.label?.trim() || p.key}”`
      continue
    }
    const role = roles.find((r) => r.id.toUpperCase() === entry.toUpperCase())
    if (role) out[entry] = role.name
  }
  return out
}

/** `transitionWhoLabels` over the editor's own role list and permission catalog. */
export function useTransitionWhoLabels(
  entries: readonly string[] | null | undefined
): Record<string, string> {
  const roles = usePipelineRoleRows()
  const permissions = useSpecialPermissionsList()
  return transitionWhoLabels(roles ?? [], permissions, entries)
}

export function TransitionWhoField({
  value,
  onChange,
  requireOwner,
  roles,
  permissions
}: {
  value: string[] | null
  /** An emptied list is sent as null: no limit, same as a transition that never had one. */
  onChange: (next: string[] | null) => void
  requireOwner: boolean
  /** Test seam; the editor reads the role list itself. */
  roles?: PipelineRoleRow[]
  permissions?: SpecialPermissionEntry[]
}) {
  const fetched = usePipelineRoleRows()
  const roleRows = roles ?? fetched ?? []
  return (
    <div
      className='rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-border dark:bg-card'
      data-transition-who
    >
      <span className='text-[12px] font-medium text-slate-700 dark:text-slate-200'>
        Who can make this move
      </span>
      <div className='mt-1.5'>
        <RolesPicker
          value={value ?? []}
          roles={roleRows}
          permissions={permissions}
          // Administrators always can, so their roles would add nothing.
          offerRole={(r) => !r.admin_access}
          onChange={(next) => onChange(next.length > 0 ? next : null)}
          addLabel='Add a role or permission'
          emptyLabel='Anyone'
          ariaLabel='Add a role or permission that can make this move'
        />
      </div>
      <p className='mt-1.5 text-[11px] text-slate-500 dark:text-slate-400'>
        Empty means anyone who can otherwise make this move. Administrators always can.
        {requireOwner ? ' With “Only the step’s owner” on, a person needs both.' : ''}
      </p>
    </div>
  )
}
