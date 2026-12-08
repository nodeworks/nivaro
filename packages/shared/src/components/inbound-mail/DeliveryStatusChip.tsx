import { cn, formatDateTime } from '../../lib/utils'

/**
 * Inbound mail (migration 608): what the mailbox heard back about one send — shown beside its
 * status on a mail-log row. Nothing heard = nothing shown (delivered as far as anyone knows).
 */
const LABEL: Record<string, string> = {
  bounced: 'Bounced',
  delayed: 'Delayed',
  auto_reply: 'Auto-reply',
  unverified: 'Unverified report'
}
const TONE: Record<string, string> = {
  bounced: 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
  delayed: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-400',
  auto_reply: 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300',
  unverified:
    'border border-dashed border-amber-300 text-amber-800 dark:border-amber-500/40 dark:text-amber-400'
}
const HINT: Record<string, string> = {
  bounced: 'A delivery report said this email was not delivered',
  delayed: 'A delivery report said delivery is still being tried',
  auto_reply: 'An automatic reply (out of office) came back: it was delivered',
  unverified:
    'A delivery report came back that could not be proven to come from a mail server. It is not counted against any address.'
}

export function DeliveryStatusChip({
  status,
  detail,
  at,
  className
}: {
  status: string | null | undefined
  detail?: string | null
  at?: string | null
  className?: string
}) {
  if (!status || !LABEL[status]) return null
  const tip = [HINT[status], detail || null, at ? formatDateTime(at) : null]
    .filter(Boolean)
    .join('\n')
  return (
    <span
      data-mail-delivery={status}
      data-tip={tip}
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
        TONE[status],
        className
      )}
    >
      {LABEL[status]}
    </span>
  )
}
