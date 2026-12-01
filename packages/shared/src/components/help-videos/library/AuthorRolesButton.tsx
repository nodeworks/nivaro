import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Users } from 'lucide-react'
import { useRef, useState } from 'react'
import { useItemEditAuth, useNivaroClient } from '../../../context'
import { get } from '../../../lib/commands'
import { isPermEntry } from '../../../lib/role-list-rule'
import { userErrorMessage } from '../../../lib/safe-error'
import {
  permEntryFor,
  roleListEntryLabel,
  useSpecialPermissionsList
} from '../../../lib/use-permission'
import { PermissionGlyph } from '../../layout-editor/editors/RolesPicker'
import { Button } from '../../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { helpVideoApi, helpVideoKeys } from '../api'
import { PickerCombo, RemovableChip } from '../editor/PickerCombo'

const AUTHOR_ROLES_KEY = ['help-videos', 'author-roles']

const noteClass = 'text-[12.5px] text-muted-foreground'
const errorClass =
  'flex items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[12.5px] text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200'

/** Admins choose which roles may record and edit videos (admins always can). */
export function AuthorRolesButton() {
  const { isAdmin } = useItemEditAuth()
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // The last list the server confirmed; a failed save puts this back.
  const confirmed = useRef<string[] | null>(null)
  const latest = useRef<string[]>([])
  const chain = useRef<Promise<void>>(Promise.resolve())
  const queued = useRef(0)
  const failures = useRef(0)
  const current = useQuery({
    queryKey: AUTHOR_ROLES_KEY,
    enabled: isAdmin && open,
    queryFn: async () => {
      const ids = await helpVideoApi(client).authorRoles()
      confirmed.current = ids
      return ids
    }
  })
  const roles = useQuery({
    queryKey: ['chat-roles'],
    enabled: isAdmin && open,
    queryFn: async () =>
      (await client.request(get<{ data: Array<{ id: string; name: string }> }>('/chat/roles'))).data
  })
  // Special permissions (`perm:<key>`) may sit beside roles: anyone holding one may record.
  const permissions = useSpecialPermissionsList({ enabled: isAdmin && open })
  if (!isAdmin) return null
  const ids = current.data ?? []
  const name = (id: string) => {
    if (isPermEntry(id)) return roleListEntryLabel(id, [], permissions).label
    if (roles.isPending) return 'Loading…'
    return roles.data?.find((r) => r.id.toUpperCase() === id.toUpperCase())?.name ?? 'Unknown role'
  }
  const chosen = new Set(ids.map((x) => x.toUpperCase()))
  // Saves run one at a time, each carrying the list as the person last saw it,
  // so two quick picks cannot drop the first. A failed save skips the ones
  // queued behind it and, once the queue drains, shows the confirmed list.
  const save = (change: (list: string[]) => string[]) => {
    setSaveError(null)
    const next = change(latest.current)
    latest.current = next
    qc.setQueryData(AUTHOR_ROLES_KEY, next)
    queued.current += 1
    const epoch = failures.current
    chain.current = chain.current
      .then(async () => {
        if (failures.current !== epoch) return
        try {
          await helpVideoApi(client).setAuthorRoles(next)
          confirmed.current = next
          // can_author changes for people in these roles; refresh every list that reports it.
          void qc.invalidateQueries({ queryKey: helpVideoKeys.all })
        } catch (e) {
          failures.current += 1
          setSaveError(`That change was not saved. ${userErrorMessage(e, '')}`)
        }
      })
      .finally(() => {
        queued.current -= 1
        if (queued.current === 0 && confirmed.current) {
          latest.current = confirmed.current
          qc.setQueryData(AUTHOR_ROLES_KEY, confirmed.current)
        }
      })
  }
  if (queued.current === 0) latest.current = ids
  const removeLabel = (id: string) =>
    roles.isPending && !isPermEntry(id) ? 'Remove role' : `Remove ${name(id)}`
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setSaveError(null)
      }}
    >
      <PopoverTrigger asChild>
        <Button size='sm' variant='outline' data-hv-author-roles>
          <Users className='mr-1 h-4 w-4' aria-hidden /> Who can record
        </Button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-[min(320px,calc(100vw-2rem))] space-y-3 text-[13px]'>
        <p className='text-muted-foreground'>
          Administrators can always record and edit videos. Add roles, or a special permission, to
          let more people do it.
        </p>
        {current.isPending ? (
          <p className={noteClass} role='status'>
            Loading…
          </p>
        ) : current.isError ? (
          <div className={errorClass} role='alert'>
            <span>The roles that can record could not be loaded.</span>
            <Button size='sm' variant='outline' onClick={() => void current.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <div className='flex flex-wrap items-center gap-1.5'>
            {ids.length === 0 && <span className={noteClass}>No roles added yet.</span>}
            {ids.map((id) => (
              <RemovableChip
                key={id}
                data-hv-author-role={id}
                removeLabel={removeLabel(id)}
                onRemove={() => save((list) => list.filter((x) => x !== id))}
              >
                {isPermEntry(id) && <PermissionGlyph className='mr-1 h-3 w-3' />}
                {name(id)}
              </RemovableChip>
            ))}
            <PickerCombo
              ariaLabel='Add a role'
              placeholder='Add a role'
              emptyText={
                roles.isPending
                  ? 'Loading…'
                  : roles.isError
                    ? 'Roles could not be loaded.'
                    : 'Nothing matches.'
              }
              options={[
                ...(roles.data ?? [])
                  .filter((r) => !chosen.has(r.id.toUpperCase()))
                  .map((r) => ({ value: r.id, label: r.name, group: 'Roles' })),
                ...(permissions ?? [])
                  .filter((p) => !p.retired_at && !chosen.has(permEntryFor(p.key).toUpperCase()))
                  .map((p) => ({
                    value: permEntryFor(p.key),
                    label: p.label || p.key,
                    group: 'Special permissions',
                    icon: <PermissionGlyph className='h-3.5 w-3.5 text-muted-foreground' />
                  }))
              ]}
              onPick={(v) => save((list) => [...list, v])}
            />
          </div>
        )}
        {roles.isError && (
          <div className={errorClass} role='alert'>
            <span>Role names could not be loaded.</span>
            <Button size='sm' variant='outline' onClick={() => void roles.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {saveError && (
          <p className={errorClass} role='alert'>
            {saveError}
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}
