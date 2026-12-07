import type { ReactNode } from 'react'
import { cn, formatNumber, formatRelative } from '../../lib/utils'
import { Skeleton } from '../ui/skeleton'

/** Small pieces shared by the partner insights tabs (admin; light + dark; phone width). */

export const fmtMs = (v: number | null | undefined) =>
  v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`

export const fmtCount = (v: number | null | undefined) => (v == null ? '—' : formatNumber(v))

export const ago = (v: string | null | undefined) => (v ? formatRelative(v) : 'Not yet')

export function Section({
  title,
  aside,
  children
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className='min-w-0 rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card'>
      <div className='flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 dark:border-border'>
        <h3 className='text-[13px] font-semibold text-slate-900 dark:text-foreground'>{title}</h3>
        {aside}
      </div>
      <div className='min-w-0 px-4 py-3'>{children}</div>
    </section>
  )
}

export function Quiet({ children }: { children: ReactNode }) {
  return (
    <p className='py-6 text-center text-[12.5px] text-slate-500 dark:text-muted-foreground'>
      {children}
    </p>
  )
}

export function Loading() {
  return (
    <div className='space-y-2' aria-busy='true'>
      <Skeleton className='h-8 w-full' />
      <Skeleton className='h-8 w-full' />
      <Skeleton className='h-8 w-2/3' />
    </div>
  )
}

/** A compact table that scrolls sideways on a phone instead of squeezing. */
export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className='-mx-4 overflow-x-auto px-4'>
      <table className='w-full min-w-[560px] text-left text-[12px]'>
        <thead>
          <tr className='border-b border-slate-100 text-[11px] font-medium text-slate-500 dark:border-border dark:text-muted-foreground'>
            {head.map((h, i) => (
              <th key={h} className={cn('py-1.5 pr-3 font-medium', i > 0 && 'text-right')}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className='tabular-nums text-slate-700 dark:text-foreground'>{children}</tbody>
      </table>
    </div>
  )
}

export const ROW =
  'border-b border-slate-100 last:border-b-0 hover:bg-slate-50 dark:border-border dark:hover:bg-muted/40'
export const CELL_R = 'py-1.5 pr-3 text-right'
export const LINK =
  'rounded-sm text-left font-medium text-slate-900 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:text-foreground'

export function PresenceDot({ state }: { state: 'online' | 'idle' | 'offline' }) {
  return (
    <span
      role='img'
      aria-label={state === 'online' ? 'Online' : state === 'idle' ? 'Idle' : 'Offline'}
      className={cn(
        'inline-block h-2 w-2 shrink-0 rounded-full',
        state === 'online'
          ? 'bg-emerald-500'
          : state === 'idle'
            ? 'bg-amber-400'
            : 'bg-slate-300 dark:bg-slate-600'
      )}
    />
  )
}

/** A two-or-three-way segmented control (aria-pressed buttons). */
export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (v: T) => void
}) {
  return (
    <fieldset
      aria-label={label}
      className='inline-flex overflow-hidden rounded-md border border-slate-200 dark:border-border'
    >
      {options.map((o, i) => (
        <button
          key={String(o.value)}
          type='button'
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            'px-2.5 py-1 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan',
            i > 0 && 'border-l border-slate-200 dark:border-border',
            o.value === value
              ? 'bg-slate-900 text-white dark:bg-foreground dark:text-background'
              : 'bg-white text-slate-600 hover:bg-slate-50 dark:bg-card dark:text-muted-foreground dark:hover:bg-muted'
          )}
        >
          {o.label}
        </button>
      ))}
    </fieldset>
  )
}

/** Plain words for a partner activity action (`partner_read` → "Opened a record"). */
export function actionWords(action: string): string {
  const a = action.replace(/^partner_/, '')
  const words: Record<string, string> = {
    sign_in: 'Signed in',
    read: 'Opened a record',
    download: 'Downloaded a file',
    create: 'Created a record',
    update: 'Changed a record',
    move: 'Moved a record on',
    comment: 'Commented',
    upload: 'Uploaded a file',
    share: 'Shared a record',
    unshare: 'Stopped sharing a record',
    invite: 'Invited someone',
    team_change: 'Changed the team',
    profile: 'Changed their profile',
    factor_change: 'Changed their sign-in step'
  }
  return words[a] ?? a.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}
