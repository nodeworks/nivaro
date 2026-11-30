import { useQuery } from '@tanstack/react-query'
import { ShieldAlert } from 'lucide-react'
import { Link } from 'react-router'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { type DrRole, drKeys } from './recovery-api'

/**
 * The strip every page of a STANDBY or FENCED Hub shows (Hub recovery, migration 599): this Hub
 * accepts no changes, and why. Nothing on a primary. Mounted by AppLayout on a Hub only
 * (`enabled`), read every 30 s so a promotion or a fence shows without a reload.
 */
export function HubDrBanner({ enabled }: { enabled: boolean }) {
  const q = useQuery({
    queryKey: drKeys.role(),
    queryFn: () =>
      api
        .get<{ data: { role: DrRole; message: string | null } }>('/hub/dr/role')
        .then((r) => r.data.data),
    enabled,
    refetchInterval: 30_000,
    retry: false
  })
  const role = q.data?.role
  if (!enabled || !role || role === 'primary') return null
  return (
    <div
      role='status'
      className={cn(
        'flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-[12px]',
        role === 'standby'
          ? 'border-sky-200 bg-sky-50 text-sky-950 dark:border-sky-900/60 dark:bg-sky-950/60 dark:text-sky-100'
          : 'border-red-200 bg-red-50 text-red-950 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-100'
      )}
    >
      <ShieldAlert className='h-3.5 w-3.5 shrink-0' aria-hidden />
      <span className='min-w-0 flex-1'>
        <span className='font-semibold'>{role === 'standby' ? 'Standby Hub.' : 'Fenced Hub.'}</span>{' '}
        {role === 'standby'
          ? 'A read-only copy of the primary Hub: changes are refused here.'
          : 'Another Hub took over: this one accepts no changes and runs no jobs.'}
      </span>
      <Link to='/hub/recovery' className='shrink-0 font-medium underline underline-offset-2'>
        Hub recovery
      </Link>
    </div>
  )
}
