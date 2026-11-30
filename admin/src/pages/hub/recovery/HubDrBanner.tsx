import { useQuery } from '@tanstack/react-query'
import { ShieldAlert } from 'lucide-react'
import { Link } from 'react-router'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { type DrRole, drKeys } from './recovery-api'

/**
 * The strip every page of a Hub shows when its recovery state needs saying (migration 599): a
 * standby, a fenced Hub, one still reading its role, a promoted Hub on hold, a standby whose
 * pulls keep failing, or two Hubs answering as primary. Nothing on a healthy primary. Mounted by
 * AppLayout on a Hub only (`enabled`), read every 30 s.
 */
export function HubDrBanner({ enabled }: { enabled: boolean }) {
  const q = useQuery({
    queryKey: drKeys.role(),
    queryFn: () =>
      api
        .get<{
          data: {
            role: DrRole
            held: boolean
            message: string | null
            tone: 'info' | 'danger' | null
          }
        }>('/hub/dr/role')
        .then((r) => r.data.data),
    enabled,
    refetchInterval: 30_000,
    retry: false
  })
  const d = q.data
  if (!enabled || !d?.message) return null
  const info = d.tone === 'info'
  return (
    <div
      role='status'
      className={cn(
        'flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-[12px]',
        info
          ? 'border-sky-200 bg-sky-50 text-sky-950 dark:border-sky-900/60 dark:bg-sky-950/60 dark:text-sky-100'
          : 'border-red-200 bg-red-50 text-red-950 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-100'
      )}
    >
      <ShieldAlert className='h-3.5 w-3.5 shrink-0' aria-hidden />
      <span className='min-w-0 flex-1'>{d.message}</span>
      <Link to='/hub/recovery' className='shrink-0 font-medium underline underline-offset-2'>
        Hub recovery
      </Link>
    </div>
  )
}
