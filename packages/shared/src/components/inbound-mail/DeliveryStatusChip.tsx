import { cn, formatDateTime } from '../../lib/utils'
import { TONE } from './inbound-types'

/**
 * Inbound mail (migration 608): what the mailbox heard back about one send. On a mail-log row it
 * QUALIFIES "Sent": shown instead of the Sent chip (never a green Sent beside a rose Bounced).
 * Nothing heard = nothing shown (delivered as far as anyone knows).
 */
const LABEL: Record<string, string> = {
  bounced: 'Bounced',
  delayed: 'Delayed',
  auto_reply: 'Auto-reply',
  unverified: 'Unverified'
}
const TONE_OF: Record<string, string> = {
  bounced: TONE.bad,
  delayed: TONE.warn,
  auto_reply: TONE.quiet,
  unverified: TONE.warn
}
const HINT: Record<string, string> = {
  bounced: 'Sent, then a delivery report said it was not delivered',
  delayed: 'Sent; a delivery report said delivery is still being tried',
  auto_reply: 'Sent, and an automatic reply (out of office) came back: it was delivered',
  unverified:
    'Sent; a delivery report came back that could not be proven to come from a mail server. It is not counted against any address.'
}

/** Is there a delivery chip for this status? (A mail-log row shows it INSTEAD of "Sent".) */
export function hasDeliveryStatus(status: string | null | undefined): boolean {
  return !!status && !!LABEL[status]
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
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold',
        TONE_OF[status],
        className
      )}
    >
      {LABEL[status]}
    </span>
  )
}
