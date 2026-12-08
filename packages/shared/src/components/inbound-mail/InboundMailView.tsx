import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, ChevronDown, Inbox, Mail, MailWarning, Search } from 'lucide-react'
import { type ReactNode, type Ref, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { get, patch, post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDateTime, formatDateTimeShort } from '../../lib/utils'
import { EmptyState } from '../EmptyState'
import { ErrorNotice } from '../ErrorNotice'
import { ConfirmButton } from '../profile/primitives'
import { QueryErrorState } from '../QueryErrorState'
import { Skeleton } from '../ui/skeleton'
import { Switch } from '../ui/switch'
import {
  ACTION_LABEL,
  ACTION_TONE,
  actionTone,
  type InboundAddress,
  type InboundMessage,
  type InboundSettings,
  type InboundSummary,
  KIND_LABEL,
  MESSAGE_FILTERS,
  type MessageFilter,
  TONE,
  TONE_TEXT
} from './inbound-types'

export interface InboundMailViewProps {
  /** Map an app path (`/collections/<c>/<id>`, `/chat?room=…`, `/settings?section=microsoft`)
   *  onto the host's own routes; null = show it as plain text. */
  linkTo?: (path: string) => string | null
  /** Open one mail-log row (the email a message answered); absent = no link. */
  onOpenMailLog?: (id: number) => void
  className?: string
}

const WINDOWS = [
  { days: 1, label: '24 hours', short: '24h' },
  { days: 7, label: '7 days', short: '7d' },
  { days: 30, label: '30 days', short: '30d' }
]

/** The app path a message's target names (`collection:item` or `chat:<room>`). */
function targetPath(target: string | null): string | null {
  if (!target) return null
  if (target.startsWith('chat:')) return `/chat?room=${encodeURIComponent(target.slice(5))}`
  const i = target.indexOf(':')
  if (i <= 0) return null
  const c = target.slice(0, i)
  const id = target.slice(i + 1)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c) || !id) return null
  return `/collections/${c}/${encodeURIComponent(id)}`
}

type TileTone = 'warn' | 'bad' | 'good' | 'quiet'

function Stat({
  label,
  value,
  tone,
  hint,
  pressed,
  onPress,
  ...rest
}: {
  label: string
  value: number | null
  tone: TileTone
  hint: string
  pressed: boolean
  onPress: () => void
  [k: `data-${string}`]: string
}) {
  return (
    <button
      type='button'
      aria-pressed={pressed}
      data-tip={hint}
      onClick={onPress}
      className={cn(
        'bg-white px-3 py-2.5 text-left transition-colors hover:bg-slate-50 focus-visible:relative focus-visible:z-[1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/60 dark:bg-card dark:hover:bg-muted/60',
        pressed && 'ring-2 ring-inset ring-nvr-cyan/70'
      )}
      {...rest}
    >
      <span className='block text-[11.5px] font-medium text-slate-500 dark:text-muted-foreground'>
        {label}
      </span>
      <span
        className={cn(
          'mt-0.5 block text-[18px] font-semibold tabular-nums text-slate-900 dark:text-foreground',
          value ? TONE_TEXT[tone] : ''
        )}
      >
        {value == null ? '—' : value.toLocaleString()}
      </span>
    </button>
  )
}

function ActionChip({ action }: { action: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-px text-[11px] font-semibold',
        ACTION_TONE[action] ?? TONE.quiet
      )}
      data-inbound-action={action}
    >
      {ACTION_LABEL[action] ?? action}
    </span>
  )
}

function Section({
  title,
  subtitle,
  aside,
  children,
  sectionRef,
  ...rest
}: {
  title: string
  subtitle?: string
  aside?: ReactNode
  children?: ReactNode
  sectionRef?: Ref<HTMLElement>
  [k: `data-${string}`]: string
}) {
  return (
    <section
      ref={sectionRef}
      tabIndex={sectionRef ? -1 : undefined}
      className='min-w-0 scroll-mt-4 overflow-hidden rounded-lg border border-slate-200 bg-white focus:outline-none dark:border-border dark:bg-card'
      {...rest}
    >
      <div className='flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2.5 dark:border-border'>
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-foreground'>{title}</h2>
        {subtitle && (
          <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>{subtitle}</span>
        )}
        {aside && <div className='ml-auto flex flex-wrap items-center gap-2'>{aside}</div>}
      </div>
      {children}
    </section>
  )
}

/** The switch, mode and mailbox — inline, saved with one button. */
function SettingsCard({
  settings,
  onSaved,
  open,
  onToggle
}: {
  settings: InboundSettings
  onSaved: (s: InboundSettings) => void
  /** Collapsed by default (design review: it pushed the page past a screen). */
  open: boolean
  onToggle: () => void
}) {
  const client = useNivaroClient()
  const [form, setForm] = useState<InboundSettings>(settings)
  const [mailboxText, setMailboxText] = useState(settings.mailbox ?? '')
  useEffect(() => {
    setForm(settings)
    setMailboxText(settings.mailbox ?? '')
  }, [settings])
  const save = useMutation({
    mutationFn: (body: Partial<InboundSettings>) =>
      client.request<{ data: InboundSettings }>(patch('/inbound-mail/settings', body)),
    onSuccess: (r) => {
      onSaved(r.data)
      toast.success('Inbound mail settings saved')
    },
    onError: (err) => toastError(err, 'Could not save the settings')
  })
  const dirty =
    form.enabled !== settings.enabled ||
    form.mode !== settings.mode ||
    form.post_replies !== settings.post_replies ||
    form.claim_unmatched !== settings.claim_unmatched ||
    form.suppress_after !== settings.suppress_after ||
    (mailboxText.trim() || null) !== (settings.mailbox ?? null)
  /** A switch sits beside its words; an input goes under its label (stacked). */
  const row = (label: string, help: string, control: ReactNode, key: string, stacked = false) => (
    <div
      className={cn('py-2.5', stacked ? 'space-y-1.5' : 'flex items-start gap-3')}
      data-inbound-setting={key}
    >
      <div className='min-w-0 flex-1'>
        <p className='text-[12.5px] font-medium text-slate-800 dark:text-foreground'>{label}</p>
        <p className='mt-0.5 text-[12px] leading-snug text-slate-500 dark:text-muted-foreground'>
          {help}
        </p>
      </div>
      <div className={stacked ? '' : 'shrink-0 pt-0.5'}>{control}</div>
    </div>
  )
  return (
    <Section
      title='Settings'
      data-inbound-settings=''
      aside={
        <button
          type='button'
          aria-expanded={open}
          aria-controls='inbound-mail-settings'
          data-inbound-settings-toggle=''
          onClick={onToggle}
          className='inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-slate-600 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 max-sm:min-h-10 dark:text-muted-foreground'
        >
          {open ? 'Hide' : 'Show'}
          <ChevronDown
            className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')}
            aria-hidden
          />
        </button>
      }
    >
      {open && (
        <>
          <div
            id='inbound-mail-settings'
            className='divide-y divide-slate-100 px-4 dark:divide-border'
          >
            {settings.locked &&
              (settings.source === 'cloud' ? (
                <p className='py-2.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
                  Not available in Nivaro Cloud.
                </p>
              ) : (
                <p className='py-2.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
                  The INBOUND_MAIL setting on the server turns this {settings.active ? 'on' : 'off'}
                  . The switch below cannot change that.
                </p>
              ))}
            {row(
              'Read replies and bounces',
              'Acts on new messages in the connected mailbox that answer an email this app sent.',
              <Switch
                checked={form.enabled}
                disabled={settings.locked}
                onCheckedChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
                aria-label='Read replies and bounces'
              />,
              'enabled'
            )}
            {row(
              'Mode',
              form.mode === 'dry_run'
                ? 'Dry run: records what it would do and changes nothing. Start here.'
                : 'Live: posts replies, marks bounced sends and addresses.',
              <div
                role='radiogroup'
                aria-label='Mode'
                className='inline-flex rounded-md border border-slate-200 p-0.5 dark:border-border'
              >
                {(['dry_run', 'live'] as const).map((m) => (
                  <button
                    key={m}
                    type='button'
                    role='radio'
                    aria-checked={form.mode === m}
                    data-inbound-mode={m}
                    onClick={() => setForm((f) => ({ ...f, mode: m }))}
                    className={cn(
                      'rounded px-2.5 py-1 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
                      form.mode === m
                        ? 'bg-nvr-cyan/10 text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'
                        : 'text-slate-600 hover:bg-muted dark:text-muted-foreground'
                    )}
                  >
                    {m === 'dry_run' ? 'Dry run' : 'Live'}
                  </button>
                ))}
              </div>,
              'mode'
            )}
            {row(
              'Post replies in the app',
              'A reply to a record email becomes a comment on it; a reply to a chat email, a message in that chat. Always as the sender.',
              <Switch
                checked={form.post_replies}
                onCheckedChange={(v) => setForm((f) => ({ ...f, post_replies: v }))}
                aria-label='Post replies in the app'
              />,
              'post_replies'
            )}
            {row(
              'Mailbox',
              'Which connected mailbox to read. Leave empty for the address the app sends from.',
              <input
                value={mailboxText}
                onChange={(e) => setMailboxText(e.target.value)}
                placeholder='The sender address'
                aria-label='Mailbox'
                className='h-8 w-full rounded-md border border-slate-300 bg-background px-2.5 text-[12.5px] dark:border-border'
              />,
              'mailbox',
              true
            )}
            {row(
              'Stop mailing after',
              'Hard bounces, on at least two different emails within 7 days, before an address is no longer mailed (it is mailed again when the person signs in, or an administrator clears it).',
              <input
                type='number'
                min={2}
                max={10}
                value={form.suppress_after}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    suppress_after: Math.min(10, Math.max(2, Number(e.target.value) || 2))
                  }))
                }
                aria-label='Hard bounces before an address is no longer mailed'
                className='h-8 w-[72px] rounded-md border border-slate-300 bg-background px-2.5 text-[12.5px] tabular-nums dark:border-border'
              />,
              'suppress_after',
              true
            )}
            {row(
              'Record messages that are not ours',
              'Keep a row (sender and subject, 7 days, seen by every administrator) for messages that answer none of this environment’s emails. Turn on in one environment only (usually production).',
              <Switch
                checked={form.claim_unmatched}
                onCheckedChange={(v) => setForm((f) => ({ ...f, claim_unmatched: v }))}
                aria-label='Record messages that are not ours'
              />,
              'claim_unmatched'
            )}
          </div>
          <div className='flex items-center justify-end gap-2 border-t border-slate-200 px-4 py-2.5 dark:border-border'>
            <button
              type='button'
              disabled={!dirty || save.isPending}
              onClick={() => {
                setForm(settings)
                setMailboxText(settings.mailbox ?? '')
              }}
              className='rounded-md px-3 py-1.5 text-[12.5px] font-medium text-slate-600 hover:bg-muted disabled:opacity-40 dark:text-muted-foreground'
            >
              Undo changes
            </button>
            <button
              type='button'
              data-inbound-save=''
              disabled={!dirty || save.isPending}
              onClick={() =>
                save.mutate({
                  ...(settings.locked ? {} : { enabled: form.enabled }),
                  mode: form.mode,
                  post_replies: form.post_replies,
                  claim_unmatched: form.claim_unmatched,
                  suppress_after: form.suppress_after,
                  mailbox: mailboxText.trim() || null
                })
              }
              className='rounded-md bg-nvr-cyan px-3 py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-40'
            >
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </>
      )}
    </Section>
  )
}

function AddressList({ rows, onCleared }: { rows: InboundAddress[]; onCleared: () => void }) {
  const client = useNivaroClient()
  const clear = useMutation({
    mutationFn: (address: string) =>
      client.request<{ data: { cleared: boolean } }>(
        post('/inbound-mail/addresses/clear', { address })
      ),
    onSuccess: (_r, address) => {
      toast.success(`Cleared — ${address} is mailed again`)
      onCleared()
    },
    onError: (err) => toastError(err, 'Could not clear the address')
  })
  if (!rows.length)
    return (
      <EmptyState
        icon={CheckCircle2}
        title='No address is bouncing'
        detail='Every address the app mails is being delivered, as far as the mailbox can tell.'
      />
    )
  return (
    <ul className='divide-y divide-slate-100 dark:divide-border' data-inbound-addresses=''>
      {rows.map((r) => (
        <li
          key={r.id}
          className='relative flex flex-wrap items-start gap-x-3 gap-y-1.5 px-4 py-2.5'
          data-inbound-address={r.address}
        >
          <div className='min-w-0 flex-1'>
            <div className='flex min-w-0 items-center gap-2'>
              <p
                className='min-w-0 truncate text-[12.5px] font-medium text-slate-800 dark:text-foreground'
                data-tip={r.address}
              >
                {r.address}
              </p>
              <span
                className={cn(
                  'inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-px text-[11px] font-semibold',
                  TONE.bad
                )}
              >
                {r.status === 'suppressed' ? 'Not mailed' : 'Bounced'}
              </span>
            </div>
            <p
              className='mt-0.5 line-clamp-2 text-[12px] text-slate-500 dark:text-muted-foreground'
              data-tip={r.last_bounce_at ? formatDateTime(r.last_bounce_at) : undefined}
            >
              {r.user_name ?? 'Not a person in the app'}
              {r.last_bounce_at ? ` · last bounce ${formatDateTimeShort(r.last_bounce_at)}` : ''}
              {` · ${r.hard_count} hard, ${r.soft_count} soft`}
            </p>
            {r.last_reason && (
              <p className='mt-0.5 line-clamp-2 text-[12px] text-slate-500 dark:text-muted-foreground'>
                {r.last_reason}
              </p>
            )}
          </div>
          <ConfirmButton
            disabled={clear.isPending}
            onConfirm={() => clear.mutate(r.address)}
            title={
              r.status === 'suppressed'
                ? `Clear ${r.address}: mail it again and start its bounce count over`
                : `Clear ${r.address}: start its bounce count over`
            }
            confirmLabel='Clear?'
            confirmTitle={`Press again to clear ${r.address}`}
            className='shrink-0 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 disabled:opacity-40 max-sm:min-h-10 dark:border-border dark:bg-card dark:text-foreground dark:hover:bg-muted'
            armedClassName='border-rose-300 text-rose-700 dark:border-rose-500/50 dark:text-rose-400'
          >
            <span data-inbound-address-clear=''>Clear</span>
          </ConfirmButton>
        </li>
      ))}
    </ul>
  )
}

/** "Show what they wrote": a refused reply's words, read on demand (every read is logged). */
function PreviewReveal({ id }: { id: number }) {
  const client = useNivaroClient()
  const [open, setOpen] = useState(false)
  const preview = useQuery({
    queryKey: ['inbound-mail', 'preview', id],
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () =>
      client
        .request<{ data: { id: number; preview: string } }>(
          get(`/inbound-mail/messages/${id}/preview`)
        )
        .then((r) => r.data.preview)
  })
  if (!open)
    return (
      <button
        type='button'
        data-inbound-preview-open={id}
        onClick={() => setOpen(true)}
        data-tip='Reading it is recorded in the activity log'
        className='whitespace-nowrap text-[12px] font-medium text-slate-600 underline decoration-slate-300 underline-offset-2 hover:text-slate-800 dark:text-muted-foreground dark:decoration-slate-600 dark:hover:text-foreground'
      >
        Show what they wrote
      </button>
    )
  if (preview.isLoading) return <Skeleton className='h-4 w-48' />
  if (preview.error)
    return (
      <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} className='mt-1' />
    )
  return (
    <p
      className='line-clamp-3 text-[12px] italic text-slate-600 dark:text-muted-foreground'
      data-inbound-preview={id}
    >
      “{preview.data}”
    </p>
  )
}

function MessageTarget({
  m,
  linkTo,
  onOpenMailLog
}: {
  m: InboundMessage
  linkTo?: InboundMailViewProps['linkTo']
  onOpenMailLog?: InboundMailViewProps['onOpenMailLog']
}) {
  const path = targetPath(m.target)
  const href = path && linkTo ? linkTo(path) : null
  const refused =
    m.action === 'refused' ||
    m.action === 'would_refuse' ||
    m.action === 'report_unverified' ||
    m.action === 'would_report_unverified'
  const openEmail =
    m.mail_log_id != null && onOpenMailLog ? (
      <button
        type='button'
        onClick={() => onOpenMailLog(m.mail_log_id as number)}
        data-tip='Open the email it answers'
        aria-label='Open the email it answers'
        data-inbound-open-email={m.mail_log_id}
        className='inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-muted hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 max-sm:h-8 max-sm:w-8 dark:hover:text-foreground'
      >
        <Mail className='h-3.5 w-3.5' aria-hidden />
      </button>
    ) : null
  const linkClass =
    'text-[12px] font-medium text-nvr-navy underline decoration-slate-300 underline-offset-2 hover:decoration-current dark:text-nvr-cyan dark:decoration-slate-600'
  return (
    <div className='min-w-0 space-y-1'>
      {/* Wide screens: the reason sits right after the chip (it moves under a long chip rather
          than squeeze below 10rem); phone cards: under it. The email button stays beside the
          first line, never wrapped onto a line of its own. */}
      <div className='flex items-start gap-2'>
        <div
          className={cn(
            'flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1',
            refused && m.refusal && 'flex-1'
          )}
        >
          <ActionChip action={m.action} />
          {href && !refused && (
            <a href={href} className={cn('truncate leading-5', linkClass)}>
              {m.action === 'chat' || m.action === 'would_chat'
                ? 'Open the chat'
                : 'Open the record'}
            </a>
          )}
          {refused && m.refusal && (
            <p
              className={cn(
                'min-w-0 grow basis-40 text-[12px] leading-5 max-md:basis-full',
                TONE_TEXT[actionTone(m.action)]
              )}
              data-inbound-refusal=''
            >
              {m.refusal}
            </p>
          )}
        </div>
        {openEmail}
      </div>
      {((refused && href) || m.has_preview) && (
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1' data-inbound-links=''>
          {refused && href && (
            <a
              href={href}
              className={cn('whitespace-nowrap', linkClass)}
              data-tip='Open the record this email was about'
            >
              Open the record
            </a>
          )}
          {m.has_preview && <PreviewReveal id={m.id} />}
        </div>
      )}
    </div>
  )
}

/** What the list says when it has no rows, per filter (a quiet period is good news). */
function emptyCopy(
  filter: MessageFilter,
  q: string,
  days: number,
  dry: boolean
): { title: string; detail: string } | null {
  const period = days === 1 ? 'the last 24 hours' : `the last ${days} days`
  if (q) return { title: 'Nothing matches', detail: `No sender or subject in ${period} matches.` }
  const by: Partial<Record<MessageFilter, { title: string; detail: string }>> = {
    refused: {
      title: 'No refused replies in this period',
      detail: `Every reply in ${period} was posted, or none came.`
    },
    bounces: { title: 'No bounce reports in this period', detail: `Nothing bounced in ${period}.` },
    delays: {
      title: 'No delays in this period',
      detail: `No delivery was reported late in ${period}.`
    },
    auto: {
      title: 'No automatic replies in this period',
      detail: `No out-of-office or other automatic answer came back in ${period}.`
    },
    replies: {
      title: 'No replies in this period',
      detail: `Nobody answered the app’s emails in ${period}.`
    }
  }
  if (filter !== 'all') return by[filter] ?? null
  if (dry)
    return {
      title: 'Nothing yet in dry run',
      detail: `Dry run is on: messages show here with what would happen, and nothing changes. None came in ${period}.`
    }
  return null
}

/**
 * Inbound mail (administrators): what came back to the app's emails — replies posted or refused,
 * bounce and delay reports, automatic replies — and the addresses that bounce. Settings inline,
 * folded away. Needs the host's NivaroProvider.
 */
export function InboundMailView({ linkTo, onOpenMailLog, className }: InboundMailViewProps) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [days, setDays] = useState(7)
  const [filter, setFilter] = useState<MessageFilter>('all')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [allTiles, setAllTiles] = useState(false)
  const messagesRef = useRef<HTMLElement>(null)
  const addressesRef = useRef<HTMLElement>(null)
  const settingsRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  const summary = useQuery({
    queryKey: ['inbound-mail', 'summary', days],
    queryFn: () =>
      client
        .request<{ data: InboundSummary }>(get('/inbound-mail/summary', { days }))
        .then((r) => r.data)
  })
  const f = MESSAGE_FILTERS.find((x) => x.key === filter) ?? MESSAGE_FILTERS[0]
  // The list follows the same window as the figures above it (design review: they must add up).
  const messages = useInfiniteQuery({
    queryKey: ['inbound-mail', 'messages', days, filter, q],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) =>
      client.request<{ data: InboundMessage[]; next: number | null }>(
        get('/inbound-mail/messages', {
          limit: 50,
          days,
          ...(f.kind ? { kind: f.kind } : {}),
          ...(f.action ? { action: f.action } : {}),
          ...(q ? { q } : {}),
          ...(pageParam ? { before: pageParam } : {})
        })
      ),
    getNextPageParam: (last) => last.next
  })
  const addresses = useQuery({
    queryKey: ['inbound-mail', 'addresses'],
    queryFn: () =>
      client.request<{ data: InboundAddress[] }>(get('/inbound-mail/addresses')).then((r) => r.data)
  })
  // Every inbound read except open previews: a preview read is logged, and refreshing the list
  // must not read (and log) it again (re-review N3).
  const refreshAll = () =>
    void qc.invalidateQueries({
      queryKey: ['inbound-mail'],
      predicate: (q) => q.queryKey[1] !== 'preview'
    })

  const s = summary.data
  const settings = s?.settings
  const a = s?.actions ?? {}
  const sum = (...keys: string[]) => keys.reduce((n, k) => n + (a[k] ?? 0), 0)
  const dry = settings?.mode === 'dry_run'
  const rows = messages.data?.pages.flatMap((p) => p.data) ?? []
  const settingsHref = linkTo ? linkTo('/settings?section=microsoft') : null
  const windowLabel = WINDOWS.find((w) => w.days === days)?.label ?? `${days} days`
  const reveal = (el: HTMLElement | null) => {
    el?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    el?.focus?.({ preventScroll: true })
  }
  const pickFilter = (next: MessageFilter) => {
    setFilter((cur) => (cur === next ? 'all' : next))
    reveal(messagesRef.current)
  }

  // Ordered by what needs someone first; the first four show on a phone, the rest fold away.
  const tiles: Array<{
    key: string
    label: string
    value: number
    tone: TileTone
    hint: string
    filter?: MessageFilter
  }> = s
    ? [
        {
          key: 'refused',
          label: 'Replies refused',
          value: sum('refused', 'would_refuse'),
          tone: 'warn',
          hint: 'Replies that were not posted. Show them: the reason is on each one.',
          filter: 'refused'
        },
        {
          key: 'bounces',
          label: 'Bounces',
          value: sum('bounce', 'would_bounce'),
          tone: 'bad',
          hint: 'Reports that an email was not delivered. Show them.',
          filter: 'bounces'
        },
        {
          key: 'suppressed',
          label: 'Not mailed',
          value: s.addresses.suppressed,
          tone: 'bad',
          hint: 'Addresses the app stopped mailing after repeated hard bounces. Show the list.'
        },
        {
          key: 'posted',
          label: dry ? 'Replies it would post' : 'Replies posted',
          value: dry
            ? sum('would_comment', 'would_chat', 'would_partner')
            : sum('comment', 'chat', 'partner'),
          tone: 'good',
          hint: 'Replies to the app’s emails that became a comment or a chat message. Show replies.',
          filter: 'replies'
        },
        {
          key: 'bad',
          label: 'Addresses bouncing',
          value: s.addresses.bad,
          tone: 'bad',
          hint: 'Addresses that bounced and are still mailed. Show the list.'
        },
        {
          key: 'delays',
          label: 'Delays',
          value: sum('delay', 'would_delay'),
          tone: 'warn',
          hint: 'Reports that delivery is still being tried. Show them.',
          filter: 'delays'
        },
        {
          key: 'auto',
          label: 'Automatic replies',
          value: sum('auto_reply', 'would_auto_reply'),
          tone: 'quiet',
          hint: 'Out-of-office and other automatic answers. Never posted. Show them.',
          filter: 'auto'
        }
      ]
    : []
  const empty = emptyCopy(filter, q, days, !!dry)

  return (
    <div className={cn('flex flex-1 min-h-0 flex-col', className)} data-inbound-mail-view=''>
      <div className='flex-1 overflow-y-auto bg-slate-50 dark:bg-background'>
        <div className='space-y-4 p-4'>
          {summary.isLoading ? (
            <div className='space-y-3' aria-busy='true'>
              <Skeleton className='h-10 w-full' />
              <Skeleton className='h-20 w-full' />
            </div>
          ) : summary.error ? (
            <QueryErrorState
              error={summary.error}
              what='inbound mail'
              onRetry={() => void summary.refetch()}
            />
          ) : (
            s &&
            settings && (
              <>
                <div
                  className='flex flex-wrap items-center gap-x-2 gap-y-1.5'
                  data-inbound-state={settings.active ? (dry ? 'dry_run' : 'live') : 'off'}
                >
                  <button
                    type='button'
                    onClick={() => {
                      setSettingsOpen(true)
                      reveal(settingsRef.current)
                    }}
                    data-tip='Change it in Settings'
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
                      !settings.active ? TONE.quiet : dry ? TONE.warn : TONE.good
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        !settings.active ? 'bg-slate-400' : dry ? 'bg-amber-500' : 'bg-emerald-500'
                      )}
                      aria-hidden
                    />
                    {!settings.active ? (
                      'Off'
                    ) : dry ? (
                      <>
                        Dry run<span className='max-sm:hidden'> — nothing is changed</span>
                      </>
                    ) : (
                      'Live'
                    )}
                  </button>
                  <span className='order-3 min-w-0 basis-full truncate text-[12px] text-slate-500 sm:order-none sm:basis-auto dark:text-muted-foreground'>
                    {settings.mailbox
                      ? `Reading ${settings.mailbox}`
                      : 'Reading the sender mailbox'}
                    {s.last_at ? ` · last message ${formatDateTimeShort(s.last_at)}` : ''}
                  </span>
                  <div
                    role='radiogroup'
                    aria-label='Period'
                    className='ml-auto inline-flex rounded-md border border-slate-200 bg-white p-0.5 dark:border-border dark:bg-card'
                  >
                    {WINDOWS.map((w) => (
                      <button
                        key={w.days}
                        type='button'
                        role='radio'
                        aria-checked={days === w.days}
                        aria-label={w.label}
                        onClick={() => setDays(w.days)}
                        className={cn(
                          'rounded px-2.5 py-1 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
                          days === w.days
                            ? 'bg-nvr-cyan/10 text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'
                            : 'text-slate-600 hover:bg-muted dark:text-muted-foreground'
                        )}
                      >
                        <span className='sm:hidden' aria-hidden>
                          {w.short}
                        </span>
                        <span className='max-sm:hidden'>{w.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {!s.ready && (
                  <ErrorNotice
                    description={{
                      title: 'Inbound mail is not set up on this database yet',
                      hint: 'The database is behind the update that adds it. It appears after the next upgrade.'
                    }}
                  />
                )}
                <div>
                  <div
                    className='grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 sm:grid-cols-4 sm:max-lg:[&>*:last-child:nth-child(7)]:col-span-2 lg:grid-cols-7 dark:border-border dark:bg-border'
                    data-inbound-stats=''
                  >
                    {tiles.map((t, i) => (
                      <div
                        key={t.key}
                        className={cn('grid', i >= 4 && !allTiles && 'max-sm:hidden')}
                      >
                        <Stat
                          label={t.label}
                          value={t.value}
                          tone={t.tone}
                          hint={t.hint}
                          data-inbound-tile={t.key}
                          pressed={!!t.filter && filter === t.filter}
                          onPress={() =>
                            t.filter ? pickFilter(t.filter) : reveal(addressesRef.current)
                          }
                        />
                      </div>
                    ))}
                  </div>
                  <button
                    type='button'
                    onClick={() => setAllTiles((v) => !v)}
                    aria-expanded={allTiles}
                    className='mt-1.5 min-h-10 rounded-md px-2 text-[12px] font-medium text-slate-600 hover:bg-muted sm:hidden dark:text-muted-foreground'
                  >
                    {allTiles ? 'Fewer figures' : 'All 7 figures'}
                  </button>
                </div>
              </>
            )
          )}

          {/* Below xl the rail (bouncing addresses, settings) comes FIRST: after an endless
              message list it would be out of reach on a phone. */}
          <div className='grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[minmax(0,1fr)_380px]'>
            <div className='space-y-4 xl:col-start-2 xl:row-start-1'>
              <Section
                title='Addresses that bounce'
                data-inbound-address-section=''
                sectionRef={addressesRef}
                aside={<MailWarning className='h-4 w-4 text-slate-400' aria-hidden />}
              >
                {addresses.isLoading ? (
                  <div className='space-y-2 p-4' aria-busy='true'>
                    <Skeleton className='h-9 w-full' />
                    <Skeleton className='h-9 w-full' />
                  </div>
                ) : addresses.error ? (
                  <div className='p-4'>
                    <QueryErrorState
                      error={addresses.error}
                      what='bounced addresses'
                      onRetry={() => void addresses.refetch()}
                    />
                  </div>
                ) : (
                  <AddressList rows={addresses.data ?? []} onCleared={refreshAll} />
                )}
              </Section>
              {settings && (
                <div ref={settingsRef as Ref<HTMLDivElement>} className='scroll-mt-4'>
                  <SettingsCard
                    settings={settings}
                    open={settingsOpen}
                    onToggle={() => setSettingsOpen((v) => !v)}
                    onSaved={(next) => {
                      qc.setQueryData<InboundSummary>(['inbound-mail', 'summary', days], (old) =>
                        old ? { ...old, settings: next } : old
                      )
                      refreshAll()
                    }}
                  />
                </div>
              )}
            </div>

            <div className='min-w-0 xl:col-start-1 xl:row-start-1'>
              <Section
                title='Messages'
                subtitle={`Last ${windowLabel}`}
                data-inbound-messages=''
                sectionRef={messagesRef}
                aside={
                  <label className='relative max-sm:w-full'>
                    <span className='sr-only'>Search sender or subject</span>
                    <Search
                      className='pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400'
                      aria-hidden
                    />
                    <input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder='Sender or subject'
                      className='h-8 w-[200px] rounded-md border border-slate-300 bg-background pl-7 pr-2.5 text-[12.5px] max-sm:h-10 max-sm:w-full dark:border-border'
                    />
                  </label>
                }
              >
                <div
                  role='tablist'
                  aria-label='Show'
                  className='flex flex-wrap gap-1 border-b border-slate-100 px-3 py-2 dark:border-border'
                >
                  {MESSAGE_FILTERS.map((x) => (
                    <button
                      key={x.key}
                      type='button'
                      role='tab'
                      aria-selected={filter === x.key}
                      data-inbound-filter={x.key}
                      onClick={() => setFilter(x.key)}
                      className={cn(
                        'rounded-md px-2.5 py-1 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 max-sm:min-h-10',
                        filter === x.key
                          ? 'bg-nvr-cyan/10 text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'
                          : 'text-slate-600 hover:bg-muted dark:text-muted-foreground'
                      )}
                    >
                      {x.label}
                    </button>
                  ))}
                </div>
                {messages.isLoading ? (
                  <div className='space-y-2 p-4' aria-busy='true'>
                    <Skeleton className='h-10 w-full' />
                    <Skeleton className='h-10 w-full' />
                    <Skeleton className='h-10 w-full' />
                  </div>
                ) : messages.error ? (
                  <div className='p-4'>
                    <QueryErrorState
                      error={messages.error}
                      what='inbound messages'
                      onRetry={() => void messages.refetch()}
                    />
                  </div>
                ) : rows.length === 0 ? (
                  <EmptyState
                    icon={empty && filter !== 'all' && !q ? CheckCircle2 : Inbox}
                    title={empty?.title ?? 'No messages yet'}
                    detail={
                      empty?.detail ??
                      (settings?.active
                        ? 'Replies, bounce reports and automatic replies to the app’s emails show here as they arrive.'
                        : 'Connect the mailbox the app sends from (Settings → Microsoft → Connected mailboxes), then turn this on — in dry run first.')
                    }
                    action={
                      !settings?.active && settingsHref && !empty ? (
                        <a
                          href={settingsHref}
                          className='text-[12.5px] font-medium text-nvr-navy underline underline-offset-2 dark:text-nvr-cyan'
                        >
                          Open connected mailboxes
                        </a>
                      ) : undefined
                    }
                  />
                ) : (
                  <>
                    {/* Fixed layout: the columns share the card's width, long cells truncate
                        (full text in the tip) or wrap inside their own column. */}
                    <table className='hidden w-full table-fixed text-[12px] md:table'>
                      <colgroup>
                        <col className='w-[124px]' />
                        <col className='w-[18%]' />
                        <col />
                        <col className='w-[92px]' />
                        <col className='w-[40%]' />
                      </colgroup>
                      <thead>
                        <tr className='border-b border-slate-100 text-left text-[11.5px] font-medium text-slate-500 dark:border-border dark:text-muted-foreground'>
                          <th className='px-4 py-2 font-medium'>Received</th>
                          <th className='px-3 py-2 font-medium'>From</th>
                          <th className='px-3 py-2 font-medium'>Subject</th>
                          <th className='px-3 py-2 font-medium'>Kind</th>
                          <th className='px-3 py-2 pr-4 font-medium'>What happened</th>
                        </tr>
                      </thead>
                      <tbody className='divide-y divide-slate-100 dark:divide-border'>
                        {rows.map((m) => (
                          <tr key={m.id} className='align-top' data-inbound-row={m.id}>
                            <td
                              className='whitespace-nowrap px-4 py-2 tabular-nums text-slate-500 dark:text-muted-foreground'
                              data-tip={m.received_at ? formatDateTime(m.received_at) : undefined}
                            >
                              {m.received_at ? formatDateTimeShort(m.received_at) : '—'}
                            </td>
                            <td
                              className='truncate px-3 py-2 font-medium text-slate-700 dark:text-foreground'
                              data-tip={m.from_address ?? undefined}
                            >
                              {m.from_address ?? '—'}
                            </td>
                            <td
                              className='truncate px-3 py-2 text-slate-600 dark:text-muted-foreground'
                              data-tip={m.subject || undefined}
                            >
                              {m.subject || '(no subject)'}
                            </td>
                            <td className='px-3 py-2 text-slate-600 dark:text-muted-foreground'>
                              {KIND_LABEL[m.kind] ?? m.kind}
                            </td>
                            <td className='min-w-0 break-words px-3 py-2 pr-4'>
                              <MessageTarget m={m} linkTo={linkTo} onOpenMailLog={onOpenMailLog} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <ul className='divide-y divide-slate-100 md:hidden dark:divide-border'>
                      {rows.map((m) => (
                        <li
                          key={m.id}
                          className='relative space-y-1 px-4 py-3'
                          data-inbound-card={m.id}
                        >
                          <div className='flex items-baseline gap-2'>
                            <p className='min-w-0 flex-1 truncate text-[13px] font-medium text-slate-800 dark:text-foreground'>
                              {m.from_address ?? '—'}
                            </p>
                            <span className='shrink-0 text-[12px] tabular-nums text-slate-500 dark:text-muted-foreground'>
                              {m.received_at ? formatDateTimeShort(m.received_at) : ''}
                            </span>
                          </div>
                          <p className='truncate text-[12px] text-slate-600 dark:text-muted-foreground'>
                            {KIND_LABEL[m.kind] ?? m.kind} · {m.subject || '(no subject)'}
                          </p>
                          <MessageTarget m={m} linkTo={linkTo} onOpenMailLog={onOpenMailLog} />
                        </li>
                      ))}
                    </ul>
                    {messages.hasNextPage && (
                      <div className='border-t border-slate-100 px-4 py-2 text-center dark:border-border'>
                        <button
                          type='button'
                          disabled={messages.isFetchingNextPage}
                          onClick={() => void messages.fetchNextPage()}
                          className='min-h-9 rounded-md px-3 py-1 text-[12px] font-medium text-slate-600 hover:bg-muted disabled:opacity-40 dark:text-muted-foreground'
                        >
                          {messages.isFetchingNextPage ? 'Loading…' : 'Show older'}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </Section>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
