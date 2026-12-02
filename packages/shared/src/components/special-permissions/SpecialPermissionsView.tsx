import { ArrowLeft, KeyRound, Lock, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { cn } from '../../lib/utils'
import { usePermissionList } from './api'
import { compareGroups, permissionGroupOf } from './groups'
import { PermissionDetail, PermissionForm, useCreatePermission } from './PermissionDetail'
import { PermissionList } from './PermissionList'

/**
 * Special permissions — named abilities ("Create PUB Request") an administrator gives to whole
 * roles and switches on or off for single people. One page for every host: the admin app's
 * /special-permissions and efp-new's /admin/special-permissions render this.
 *
 * Master-detail (the Roles / Pipelines pattern): the permission list on the left, one
 * permission's full answer on the right. On a phone the list and the detail stack (list →
 * detail with Back). Everything a non-administrator (or a View-as session) sees is read-only.
 */

export interface SpecialPermissionsViewProps {
  /** The reader may change grants (an administrator on their own session). */
  isAdmin: boolean
  /** Page title (default "Special permissions"). */
  title?: string
  /** The permission open at first (e.g. from `?permission=` in the host's URL). */
  initialKey?: string | null
  /** Told whenever the open permission changes, so the host can keep it in its URL. */
  onSelectedChange?: (key: string | null) => void
}

export function SpecialPermissionsView({
  isAdmin,
  title = 'Special permissions',
  initialKey = null,
  onSelectedChange
}: SpecialPermissionsViewProps) {
  const readOnly = !isAdmin
  const { data, isLoading, error, refetch } = usePermissionList()
  const permissions = data ?? []
  const [selected, setSelected] = useState<string | null>(initialKey)
  const [creating, setCreating] = useState(false)
  const create = useCreatePermission()

  const select = (key: string | null) => {
    setSelected(key)
    setCreating(false)
    onSelectedChange?.(key)
  }

  // Wide screens open the first permission (as the grouped list shows it) so the detail is never a blank well.
  useEffect(() => {
    if (selected || creating || !data?.length) return
    if (typeof window !== 'undefined' && window.matchMedia?.('(min-width: 768px)').matches) {
      const first = [...data]
        .filter((p) => !p.retired_at)
        .sort(
          (a, b) =>
            compareGroups(permissionGroupOf(a), permissionGroupOf(b)) ||
            a.label.localeCompare(b.label)
        )[0]
      if (first) setSelected(first.key)
    }
  }, [data, selected, creating])

  const showDetail = creating || !!selected

  return (
    <div className='flex min-h-0 flex-1 flex-col' data-special-permissions>
      <div className='shrink-0 border-b border-slate-200 bg-white px-4 py-3 dark:border-border dark:bg-card sm:px-6 sm:py-4'>
        <div className='flex items-center gap-2.5'>
          <h1 className='text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-foreground'>
            {title}
          </h1>
          {data && (
            <span className='inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-500 dark:bg-muted dark:text-muted-foreground'>
              {permissions.filter((p) => !p.retired_at).length}
            </span>
          )}
          {readOnly ? (
            <span className='ml-auto inline-flex items-center gap-1 text-[11.5px] text-slate-500 dark:text-slate-400'>
              <Lock className='h-3 w-3' aria-hidden /> Read only
            </span>
          ) : (
            <button
              type='button'
              onClick={() => {
                setCreating(true)
                setSelected(null)
                onSelectedChange?.(null)
              }}
              className='ml-auto inline-flex h-8 items-center gap-1.5 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-background'
            >
              <Plus className='h-3.5 w-3.5' /> New permission
            </button>
          )}
        </div>
        <p className='mt-1 hidden text-[12px] text-slate-500 dark:text-slate-400 sm:block'>
          Named abilities you give to whole roles, and switch on or off for single people.
        </p>
      </div>

      <div className='flex min-h-0 flex-1 overflow-hidden'>
        <aside
          className={cn(
            'shrink-0 flex-col border-r border-slate-200 bg-white max-md:w-full dark:border-border dark:bg-card md:flex md:w-[272px]',
            showDetail ? 'hidden' : 'flex'
          )}
          aria-label='Permissions'
        >
          <PermissionList
            permissions={permissions}
            isLoading={isLoading}
            error={error}
            onRetry={() => void refetch()}
            selectedKey={selected}
            onSelect={select}
          />
        </aside>

        <div
          className={cn(
            'min-w-0 flex-1 overflow-y-auto bg-slate-50 dark:bg-background',
            showDetail ? 'block' : 'hidden md:block'
          )}
        >
          <div className='p-4 sm:p-6'>
            {showDetail && (
              <button
                type='button'
                onClick={() => select(null)}
                className='mb-3 inline-flex items-center gap-1 text-[12px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 md:hidden'
              >
                <ArrowLeft className='h-3.5 w-3.5' /> All permissions
              </button>
            )}
            {creating && !readOnly ? (
              <PermissionForm
                title='New permission'
                submitLabel='Create permission'
                onCancel={() => setCreating(false)}
                onSubmit={async (v) => {
                  const key = await create(v)
                  if (key) select(key)
                }}
              />
            ) : selected ? (
              <PermissionDetail
                key={selected}
                permKey={selected}
                readOnly={readOnly}
                onDeleted={() => select(null)}
              />
            ) : (
              <div className='flex flex-col items-center py-20 text-center'>
                <KeyRound className='mb-2 h-6 w-6 text-slate-300 dark:text-slate-600' />
                <p className='text-[12.5px] text-slate-500 dark:text-slate-400'>
                  Pick a permission to see who has it.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
