import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MailX } from 'lucide-react'
import { toast } from 'sonner'
import { useOptionalNivaroClient } from '../../context'
import { del, get, post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate } from '../../lib/utils'

/**
 * Bounce handling (#1299): the mark a person carries while their address is
 * suppressed after a hard bounce. Rendered on the profile header and the
 * contact card; an admin clears it in place. Fetches lazily — the card only
 * asks while it is open — and renders nothing until the answer is "yes".
 */

export interface MailSuppression {
  suppressed: boolean
  id: number | null
  reason: string | null
  since: string | null
  last_seen?: string | null
  count?: number
  /** Inbound mail (migration 608): a bounce report the mailbox heard back. 'bad' = it bounced
   *  and is still mailed; 'suppressed' = no longer mailed. Absent on an older API. */
  bounce?: {
    status: 'bad' | 'suppressed'
    last_bounce_at: string | null
    last_reason: string | null
  } | null
}

export function useMailSuppression(email: string | null | undefined, enabled = true) {
  const client = useOptionalNivaroClient()
  const address = String(email ?? '')
    .trim()
    .toLowerCase()
  return useQuery<MailSuppression>({
    queryKey: ['mail-suppression', address],
    queryFn: () =>
      client!
        .request<{ data: MailSuppression }>(get('/mail-suppressions/check', { address }))
        .then((r) => r.data),
    enabled: !!client && enabled && address.includes('@'),
    staleTime: 60_000
  })
}

export function MailSuppressedPill({
  email,
  canClear = false,
  enabled = true,
  className
}: {
  email: string | null | undefined
  /** Admins may clear the mark in place; the server enforces it anyway. */
  canClear?: boolean
  /** Fetch only while the hosting surface is visible (a popover's open state). */
  enabled?: boolean
  className?: string
}) {
  const client = useOptionalNivaroClient()
  const qc = useQueryClient()
  const { data } = useMailSuppression(email, enabled)
  const clear = useMutation({
    mutationFn: (id: number) => client!.request(del(`/mail-suppressions/${id}`)),
    onSuccess: () => {
      toast.success(`Cleared — mail to ${String(email ?? '').trim()} will send again`)
      void qc.invalidateQueries({ queryKey: ['mail-suppression'] })
      void qc.invalidateQueries({ queryKey: ['mail-suppressions'] })
    },
    onError: (e: unknown) => toastError(e, 'Could not clear the mark')
  })
  if (!data?.suppressed && data?.bounce?.status === 'bad')
    return (
      <BouncedPill
        email={email}
        canClear={canClear}
        at={data.bounce.last_bounce_at}
        reason={data.bounce.last_reason}
        className={className}
      />
    )
  if (!data?.suppressed) return null
  const since = data.since ? formatDate(data.since) : null
  const tip = [
    'The mail relay refused this address with a hard bounce',
    data.reason ? `Reason: ${data.reason}` : null,
    !data.reason && data.bounce?.last_reason ? `Reason: ${data.bounce.last_reason}` : null,
    data.count && data.count > 1 ? `${data.count} bounces` : null,
    'Nothing is sent there until an administrator clears the mark'
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <span
      data-mail-suppressed={data.id ?? ''}
      data-tip={tip}
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-px text-[10.5px] font-semibold text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
        className
      )}
    >
      <MailX className='h-3 w-3 shrink-0' aria-hidden />
      Email bouncing{since ? ` · since ${since}` : ''}
      {canClear && data.id != null && (
        <button
          type='button'
          data-mail-suppressed-clear
          disabled={clear.isPending}
          onClick={(e) => {
            e.stopPropagation()
            clear.mutate(data.id as number)
          }}
          className='ml-0.5 rounded px-1 text-[10px] font-semibold text-rose-700 underline decoration-rose-300 underline-offset-2 hover:bg-rose-100 disabled:opacity-50 dark:text-rose-300 dark:decoration-rose-500/40 dark:hover:bg-rose-500/20'
        >
          Clear
        </button>
      )}
    </span>
  )
}

/** Inbound mail (migration 608): the address bounced at least once (a delivery report) but is
 *  still mailed. Amber, quieter than the rose "not mailed" mark. */
function BouncedPill({
  email,
  canClear,
  at,
  reason,
  className
}: {
  email: string | null | undefined
  canClear: boolean
  at: string | null
  reason: string | null
  className?: string
}) {
  const client = useOptionalNivaroClient()
  const qc = useQueryClient()
  const address = String(email ?? '').trim()
  const clear = useMutation({
    mutationFn: () => client!.request(post('/inbound-mail/addresses/clear', { address })),
    onSuccess: () => {
      toast.success(`Cleared — ${address} starts with a clean record`)
      void qc.invalidateQueries({ queryKey: ['mail-suppression'] })
      void qc.invalidateQueries({ queryKey: ['inbound-mail'] })
    },
    onError: (e: unknown) => toastError(e, 'Could not clear the mark')
  })
  const tip = [
    'A delivery report said an email to this address was not delivered',
    reason ? `Reason: ${reason}` : null,
    'It is still mailed. Signing in with it clears the mark.'
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <span
      data-mail-bounced=''
      data-tip={tip}
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-px text-[10.5px] font-semibold text-amber-800 dark:bg-amber-500/10 dark:text-amber-400',
        className
      )}
    >
      <MailX className='h-3 w-3 shrink-0' aria-hidden />
      Email bounces{at ? ` · ${formatDate(at)}` : ''}
      {canClear && (
        <button
          type='button'
          data-mail-bounced-clear
          disabled={clear.isPending}
          onClick={(e) => {
            e.stopPropagation()
            clear.mutate()
          }}
          className='ml-0.5 rounded px-1 text-[10px] font-semibold text-amber-800 underline decoration-amber-300 underline-offset-2 hover:bg-amber-100 disabled:opacity-50 dark:text-amber-300 dark:decoration-amber-500/40 dark:hover:bg-amber-500/20'
        >
          Clear
        </button>
      )}
    </span>
  )
}
