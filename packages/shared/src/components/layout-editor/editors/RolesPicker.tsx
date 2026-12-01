import { KeyRound, Plus } from 'lucide-react'
import { useState } from 'react'
import {
  permEntryFor,
  type SpecialPermissionEntry,
  useRoleListLabels,
  useSpecialPermissionsList
} from '../../../lib/use-permission'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '../../ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { Chip, quietText } from '../settings/controls'

/** The key glyph that marks a special permission wherever a role list shows one. */
export function PermissionGlyph({ className = 'h-3 w-3' }: { className?: string }) {
  return <KeyRound className={`shrink-0 ${className}`} aria-hidden />
}

/**
 * Who a setting is for: roles by name (never ids) and, in a second group, special permissions
 * (stored as `perm:<key>`, shown by label with a key). Empty = `emptyLabel` ("Everyone" for a
 * layout). An entry the lists no longer know shows as "Unknown role" / "Unknown permission" so
 * it can still be removed. `permissions` undefined = read the catalog here (admins only; anyone
 * else simply gets no permissions group). `permissionsGroup={false}` hides the group for a list
 * the server judges by role only. `offerRole` narrows which roles are offered (chips of a stored
 * role still show its name).
 */
export function RolesPicker<R extends { id: string; name: string }>({
  value,
  roles,
  onChange,
  permissions,
  emptyLabel = 'Everyone',
  addLabel = 'Add role',
  permissionsGroup = true,
  offerRole,
  ariaLabel
}: {
  value: string[]
  roles: R[]
  onChange: (entries: string[]) => void
  permissions?: SpecialPermissionEntry[]
  emptyLabel?: string
  addLabel?: string
  /** false = roles only (a list the server judges by role alone). */
  permissionsGroup?: boolean
  /** Which roles may be offered (e.g. leave out administrator roles that already pass). */
  offerRole?: (role: R) => boolean
  /** Names the add button for a screen reader when the visible label is not enough. */
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const fetched = useSpecialPermissionsList({
    enabled: permissionsGroup && permissions === undefined
  })
  const catalog = permissionsGroup ? (permissions ?? fetched) : undefined
  const labelOf = useRoleListLabels(roles, catalog)
  const chosen = new Set(value.map((v) => v.toUpperCase()))
  const availableRoles = roles
    .filter((r) => !chosen.has(r.id.toUpperCase()) && (!offerRole || offerRole(r)))
    .sort((a, b) => a.name.localeCompare(b.name))
  // A retired permission no longer unlocks anything: never offered, still removable.
  const availablePerms = (catalog ?? [])
    .filter((p) => !p.retired_at && !chosen.has(permEntryFor(p.key).toUpperCase()))
    .sort((a, b) => (a.label || a.key).localeCompare(b.label || b.key))
  const pick = (entry: string) => {
    onChange([...value, entry])
    setOpen(false)
  }
  return (
    <div className='space-y-1.5' data-roles-picker>
      <div className='flex flex-wrap items-center gap-1.5'>
        {value.length === 0 ? (
          <span className={quietText}>{emptyLabel}</span>
        ) : (
          value.map((entry) => {
            const l = labelOf(entry)
            return (
              <Chip
                key={entry}
                label={l.label}
                icon={l.permission ? <PermissionGlyph /> : undefined}
                note={l.retired ? 'retired' : undefined}
                tip={
                  l.permission
                    ? l.retired
                      ? 'Special permission — retired, it no longer lets anyone in'
                      : `Special permission: anyone holding ${l.label}`
                    : undefined
                }
                onRemove={() => onChange(value.filter((x) => x !== entry))}
              />
            )
          })
        )}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type='button'
              aria-label={ariaLabel}
              className='inline-flex items-center gap-1 rounded border border-dashed border-slate-300 px-1.5 py-0.5 text-[12px] text-slate-600 hover:border-nvr-cyan hover:text-nvr-navy focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:border-border dark:text-muted-foreground dark:hover:text-nvr-cyan'
            >
              <Plus className='h-3 w-3' />
              {addLabel}
            </button>
          </PopoverTrigger>
          <PopoverContent className='w-64 p-0' align='start'>
            <Command>
              <CommandInput
                placeholder={catalog?.length ? 'Search roles and permissions…' : 'Search roles…'}
                className='h-8 text-[12px]'
              />
              <CommandList className='max-h-64'>
                <CommandEmpty className='px-2 py-3 text-center text-[12px] text-muted-foreground'>
                  Nothing more to add
                </CommandEmpty>
                {availableRoles.length > 0 && (
                  <CommandGroup heading='Roles' data-roles-group='roles'>
                    {availableRoles.map((r) => (
                      <CommandItem
                        key={r.id}
                        value={`role ${r.name} ${r.id}`}
                        data-option={r.id}
                        onSelect={() => pick(r.id)}
                        className='py-1 text-[12px]'
                      >
                        <span className='truncate'>{r.name}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                {availablePerms.length > 0 && (
                  <CommandGroup heading='Special permissions' data-roles-group='permissions'>
                    {availablePerms.map((p) => (
                      <CommandItem
                        key={p.key}
                        value={`perm ${p.label} ${p.key}`}
                        data-option={permEntryFor(p.key)}
                        onSelect={() => pick(permEntryFor(p.key))}
                        className='py-1 text-[12px]'
                      >
                        <PermissionGlyph className='!h-3.5 !w-3.5 text-muted-foreground' />
                        <span className='truncate'>{p.label || p.key}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
