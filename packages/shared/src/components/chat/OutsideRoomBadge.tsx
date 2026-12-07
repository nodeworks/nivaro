import { Building2 } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { PartnerMark } from './chat-core'
import { outsideBadgeText } from './outside-room'

/**
 * The "Vendor · Acme Electric" chip on a room or a person shared with an outside organisation
 * (partner chat). Quiet amber so it reads as "outside" without shouting; the full text is the
 * tooltip when the row truncates it.
 */
export function OutsideRoomBadge({
  mark,
  className
}: {
  mark: Pick<PartnerMark, 'noun' | 'org_name'>
  className?: string
}) {
  const text = outsideBadgeText(mark)
  return (
    <span
      className={cn(
        'inline-flex min-w-0 max-w-[12rem] shrink items-center gap-1 rounded-full border border-amber-300/70 bg-amber-50 px-1.5 py-px text-[10px] font-medium leading-4 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300',
        className
      )}
      data-tip={text}
      data-chat-outside-badge
    >
      <Building2 className='h-2.5 w-2.5 shrink-0' strokeWidth={2.2} aria-hidden />
      <span className='truncate'>{text}</span>
    </span>
  )
}
