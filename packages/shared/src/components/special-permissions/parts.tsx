import { Check, Minus, ShieldCheck, ShieldOff, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

/** A white panel on the shell background: title row, optional count + actions, body. */
export function Panel({
  title,
  meta,
  actions,
  children,
  testId,
  className
}: {
  title: string
  meta?: ReactNode
  actions?: ReactNode
  children: ReactNode
  testId?: string
  className?: string
}) {
  return (
    <section
      data-sp-panel={testId}
      aria-label={title}
      className={cn(
        'rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card',
        className
      )}
    >
      <header className='flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-100 px-4 py-2.5 dark:border-border/60'>
        <h2 className='text-[13px] font-semibold text-slate-800 dark:text-slate-100'>{title}</h2>
        {meta && (
          <span className='text-[11.5px] tabular-nums text-slate-500 dark:text-slate-400'>
            {meta}
          </span>
        )}
        {actions && <span className='ml-auto flex items-center gap-2'>{actions}</span>}
      </header>
      <div className='p-4'>{children}</div>
    </section>
  )
}

/** A small set of mutually exclusive buttons (aria-pressed), e.g. Added | Removed. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  size = 'sm'
}: {
  value: T | null
  options: Array<{ value: T; label: string; icon?: ReactNode }>
  onChange: (v: T) => void
  /** Group name for assistive tech ("Exception for Ana"). */
  label: string
  disabled?: boolean
  size?: 'sm' | 'xs'
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own border/legend layout
    <div
      role='group'
      aria-label={label}
      className='inline-flex shrink-0 gap-0.5 rounded-md border border-slate-200 bg-slate-50 p-0.5 dark:border-border dark:bg-background'
    >
      {options.map((o) => {
        const on = o.value === value
        return (
          <button
            key={o.value}
            type='button'
            aria-pressed={on}
            disabled={disabled}
            onClick={() => !on && onChange(o.value)}
            className={cn(
              'inline-flex items-center gap-1 rounded font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 disabled:cursor-not-allowed disabled:opacity-60',
              size === 'xs' ? 'h-6 px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]',
              on
                ? 'bg-white text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.08)] dark:bg-card dark:text-slate-50'
                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
            )}
          >
            {o.icon}
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export type GrantState = 'role' | 'added' | 'removed' | 'none'

const STATE_COPY: Record<GrantState, { text: string; icon: ReactNode; cls: string }> = {
  role: {
    text: 'From role',
    icon: <Users className='h-3 w-3' aria-hidden />,
    cls: 'bg-slate-100 text-slate-700 dark:bg-muted dark:text-slate-200'
  },
  added: {
    text: 'Added',
    icon: <Check className='h-3 w-3' aria-hidden />,
    cls: 'bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
  },
  removed: {
    text: 'Removed',
    icon: <ShieldOff className='h-3 w-3' aria-hidden />,
    cls: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300'
  },
  none: {
    text: '—',
    icon: <Minus className='h-3 w-3' aria-hidden />,
    cls: 'text-slate-400 dark:text-slate-500'
  }
}

/** State as text + icon (never colour alone): From role / Added / Removed / —. */
export function StatePill({ state }: { state: GrantState }) {
  const c = STATE_COPY[state]
  return (
    <span
      data-sp-state={state}
      className={cn(
        'relative inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-px text-[11px] font-semibold',
        c.cls
      )}
    >
      {c.icon}
      {state === 'none' ? (
        <>
          <span aria-hidden>—</span>
          <span className='sr-only'>Not held</span>
        </>
      ) : (
        c.text
      )}
    </span>
  )
}

export const EFFECT_OPTIONS = [
  {
    value: 'allow' as const,
    label: 'Added',
    icon: <ShieldCheck className='h-3 w-3' aria-hidden />
  },
  { value: 'deny' as const, label: 'Removed', icon: <ShieldOff className='h-3 w-3' aria-hidden /> }
]

/** The quiet input the page's rows use (end date, note). */
export const ROW_INPUT =
  'h-7 rounded-md border border-slate-200 bg-white px-2 text-[12px] text-slate-700 placeholder:text-slate-400 focus:border-nvr-cyan focus:outline-none focus:ring-2 focus:ring-nvr-cyan/20 disabled:opacity-60 dark:border-border dark:bg-background dark:text-slate-200 dark:[color-scheme:dark]'
