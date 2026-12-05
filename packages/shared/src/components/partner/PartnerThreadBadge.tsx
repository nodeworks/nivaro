import { Building2 } from 'lucide-react'
import { cn } from '../../lib/utils'

/**
 * The mark of a partner organisation: on its comment thread's tab, and on timeline entries a
 * partner made. One violet tone everywhere a partner shows on staff screens, so "outside this
 * company" reads the same in every panel. The name is the organisation's own; absent, the badge
 * says "Partner".
 */
export function PartnerThreadBadge({
  name,
  tip,
  className
}: {
  name: string | null | undefined
  /** Instant tooltip; default says what the badge means. */
  tip?: string
  className?: string
}) {
  const label = name?.trim() || 'Partner'
  return (
    <span
      data-partner-org-badge=''
      data-tip={tip ?? `Partner organisation: ${label}`}
      className={cn(
        'inline-flex min-w-0 shrink-0 items-center gap-1 rounded border border-violet-200 bg-violet-50 px-1.5 py-px text-[10.5px] font-medium leading-4 text-violet-700',
        'dark:border-violet-400/30 dark:bg-violet-500/15 dark:text-violet-200',
        className
      )}
    >
      <Building2 className='h-3 w-3 shrink-0' aria-hidden />
      <span className='max-w-[22ch] truncate'>{label}</span>
    </span>
  )
}
