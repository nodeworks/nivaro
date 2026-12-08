import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Inbox, MailWarning, Search } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { get, patch, post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate, formatDateTime } from '../../lib/utils'
import { EmptyState } from '../EmptyState'
import { ErrorNotice } from '../ErrorNotice'
import { QueryErrorState } from '../QueryErrorState'
import { Skeleton } from '../ui/skeleton'
import { Switch } from '../ui/switch'
import {
  ACTION_LABEL,
  ACTION_TONE,
  type InboundAddress,
  type InboundMessage,
  type InboundSettings,
  type InboundSummary,
  KIND_LABEL,
  MESSAGE_FILTERS,
  type MessageFilter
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
  { days: 1, label: '24 hours' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' }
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

function Stat({
  label,
  value,
  tone,
  hint
}: {
  label: string
  value: number | null
  tone?: 'warn' | 'bad'
  hint: string
}) {
  return (
    <div className='bg-white px-3 py-2.5 dark:bg-card' data-tip={hint}>
      <p className='text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>{label}</p>
      <p
        className={cn(
          'mt-0.5 text-[18px] font-semibold tabular-nums text-slate-900 dark:text-foreground',
          value && tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : '',
          value && tone === 'bad' ? 'text-rose-700 dark:text-rose-400' : ''
        )}
      >
        {value == null ? '—' : value.toLocaleString()}
      </p>
    </div>
  )
}

function ActionChip({ action }: { action: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full px-2 py-px text-[10.5px] font-semibold',
        ACTION_TONE[action] ?? 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300'
      )}
      data-inbound-action={action}
    >
      {ACTION_LABEL[action] ?? action}
    </span>
  )
}

function Section({
  title,
  aside,
  children,
  ...rest
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
  [k: `data-${string}`]: string
}) {
  return (
    <section
      className='min-w-0 overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card'
      {...rest}
    >
      <div className='flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2.5 dark:border-border'>
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-foreground'>{title}</h2>
        {aside && <div className='ml-auto flex flex-wrap items-center gap-2'>{aside}</div>}
      </div>
      {children}
    </section>
  )
}

/** The switch, mode and mailbox — inline, saved with one button. */
function SettingsCard({
  settings,
  onSaved
}: {
  settings: InboundSettings
  onSaved: (s: InboundSettings) => void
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
  const row = (label: string, help: string, control: ReactNode, key: string) => (
    <div className='flex items-start gap-3 py-2.5' data-inbound-setting={key}>
      <div className='min-w-0 flex-1'>
        <p className='text-[12.5px] font-medium text-slate-800 dark:text-foreground'>{label}</p>
        <p className='mt-0.5 text-[11.5px] leading-snug text-slate-500 dark:text-muted-foreground'>
          {help}
        </p>
      </div>
      <div className='shrink-0 pt-0.5'>{control}</div>
    </div>
  )
  return (
    <Section title='Settings' data-inbound-settings=''>
      <div className='divide-y divide-slate-100 px-4 dark:divide-border'>
        {settings.locked &&
          (settings.source === 'cloud' ? (
            <p className='py-2.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
              Not available in Nivaro Cloud.
            </p>
          ) : (
            <p className='py-2.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
              The INBOUND_MAIL setting on the server turns this {settings.active ? 'on' : 'off'}.
              The switch below cannot change that.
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
            className='h-8 w-[220px] max-w-[52vw] rounded-md border border-slate-200 bg-background px-2.5 text-[12.5px] dark:border-border'
          />,
          'mailbox'
        )}
        {row(
          'Stop mailing after',
          `Hard bounces within 7 days before an address is no longer mailed (it is mailed again when the person signs in, or an administrator clears it).`,
          <input
            type='number'
            min={1}
            max={10}
            value={form.suppress_after}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                suppress_after: Math.min(10, Math.max(1, Number(e.target.value) || 1))
              }))
            }
            aria-label='Hard bounces before an address is no longer mailed'
            className='h-8 w-[72px] rounded-md border border-slate-200 bg-background px-2.5 text-[12.5px] tabular-nums dark:border-border'
          />,
          'suppress_after'
        )}
        {row(
          'Record messages that are not ours',
          'Keep a row for messages that answer none of this environment’s emails. Turn on in one environment only (usually production).',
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
      <p className='px-4 py-6 text-center text-[12.5px] text-slate-500 dark:text-muted-foreground'>
        No address is bouncing.
      </p>
    )
  return (
    <ul className='divide-y divide-slate-100 dark:divide-border' data-inbound-addresses=''>
      {rows.map((r) => (
        <li
          key={r.id}
          className='flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2.5'
          data-inbound-address={r.address}
        >
          <div className='min-w-0 flex-1'>
            <p className='truncate text-[12.5px] font-medium text-slate-800 dark:text-foreground'>
              {r.address}
            </p>
            <p className='mt-0.5 truncate text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              {r.user_name ?? 'Not a person in the app'}
              {r.last_bounce_at ? ` · last bounce ${formatDate(r.last_bounce_at)}` : ''}
              {` · ${r.hard_count} hard, ${r.soft_count} soft`}
            </p>
            {r.last_reason && (
              <p className='mt-0.5 line-clamp-2 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                {r.last_reason}
              </p>
            )}
          </div>
          <span
            className={cn(
              'mt-0.5 inline-flex shrink-0 items-center rounded-full px-2 py-px text-[10.5px] font-semibold',
              r.status === 'suppressed'
                ? 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400'
                : 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-400'
            )}
          >
            {r.status === 'suppressed' ? 'Not mailed' : 'Bounced'}
          </span>
          <button
            type='button'
            disabled={clear.isPending}
            data-inbound-address-clear=''
            onClick={() => clear.mutate(r.address)}
            className='shrink-0 rounded-md px-2 py-0.5 text-[12px] font-medium text-slate-600 hover:bg-muted disabled:opacity-40 dark:text-muted-foreground'
            data-tip={
              r.status === 'suppressed'
                ? 'Mail this address again and start its bounce count over'
                : 'Start its bounce count over'
            }
          >
            Clear
          </button>
        </li>
      ))}
    </ul>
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
  const refused = m.action === 'refused' || m.action === 'would_refuse'
  return (
    <div className='min-w-0 space-y-0.5'>
      <div className='flex flex-wrap items-center gap-1.5'>
        <ActionChip action={m.action} />
        {href ? (
          <a
            href={href}
            className='truncate text-[11.5px] text-nvr-navy underline decoration-slate-300 underline-offset-2 hover:decoration-current dark:text-nvr-cyan dark:decoration-slate-600'
          >
            {m.action === 'chat' || m.action === 'would_chat' ? 'Open the chat' : 'Open the record'}
          </a>
        ) : (
          m.target &&
          !refused && (
            <span className='truncate text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              {m.target}
            </span>
          )
        )}
        {m.mail_log_id != null && onOpenMailLog && (
          <button
            type='button'
            onClick={() => onOpenMailLog(m.mail_log_id as number)}
            className='text-[11.5px] text-slate-500 underline decoration-slate-300 underline-offset-2 hover:text-slate-700 dark:text-muted-foreground dark:decoration-slate-600'
          >
            The email it answers
          </button>
        )}
      </div>
      {refused && m.refusal && (
        <p className='text-[11.5px] text-rose-700 dark:text-rose-400'>{m.refusal}</p>
      )}
      {refused && m.preview && (
        <p className='line-clamp-2 text-[11.5px] italic text-slate-500 dark:text-muted-foreground'>
          “{m.preview}”
        </p>
      )}
    </div>
  )
}

/**
 * Inbound mail (administrators): what came back to the app's emails — replies posted or refused,
 * bounce and delay reports, automatic replies — and the addresses that bounce. Settings inline.
 * Needs the host's NivaroProvider.
 */
export function InboundMailView({ linkTo, onOpenMailLog, className }: InboundMailViewProps) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [days, setDays] = useState(7)
  const [filter, setFilter] = useState<MessageFilter>('all')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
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
  const messages = useInfiniteQuery({
    queryKey: ['inbound-mail', 'messages', filter, q],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) =>
      client.request<{ data: InboundMessage[]; next: number | null }>(
        get('/inbound-mail/messages', {
          limit: 50,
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
  const refreshAll = () => void qc.invalidateQueries({ queryKey: ['inbound-mail'] })

  const s = summary.data
  const settings = s?.settings
  const a = s?.actions ?? {}
  const sum = (...keys: string[]) => keys.reduce((n, k) => n + (a[k] ?? 0), 0)
  const dry = settings?.mode === 'dry_run'
  const rows = messages.data?.pages.flatMap((p) => p.data) ?? []
  const settingsHref = linkTo ? linkTo('/settings?section=microsoft') : null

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
                  className='flex flex-wrap items-center gap-2'
                  data-inbound-state={settings.active ? (dry ? 'dry_run' : 'live') : 'off'}
                >
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold',
                      !settings.active
                        ? 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300'
                        : dry
                          ? 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-400'
                          : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        !settings.active ? 'bg-slate-400' : dry ? 'bg-amber-500' : 'bg-emerald-500'
                      )}
                      aria-hidden
                    />
                    {!settings.active ? 'Off' : dry ? 'Dry run — nothing is changed' : 'Live'}
                  </span>
                  <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
                    {settings.mailbox
                      ? `Reading ${settings.mailbox}`
                      : 'Reading the sender mailbox'}
                    {s.last_at ? ` · last message ${formatDateTime(s.last_at)}` : ''}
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
                        onClick={() => setDays(w.days)}
                        className={cn(
                          'rounded px-2.5 py-1 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
                          days === w.days
                            ? 'bg-nvr-cyan/10 text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'
                            : 'text-slate-600 hover:bg-muted dark:text-muted-foreground'
                        )}
                      >
                        {w.label}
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
                <div
                  className='grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 sm:grid-cols-4 sm:max-lg:[&>*:last-child:nth-child(7)]:col-span-2 lg:grid-cols-7 dark:border-border dark:bg-border'
                  data-inbound-stats=''
                >
                  <Stat
                    label={dry ? 'Replies it would post' : 'Replies posted'}
                    value={
                      dry
                        ? sum('would_comment', 'would_chat', 'would_partner')
                        : sum('comment', 'chat', 'partner')
                    }
                    hint='Replies to the app’s emails that became a comment or a chat message'
                  />
                  <Stat
                    label='Replies refused'
                    value={sum('refused', 'would_refuse')}
                    tone='warn'
                    hint='Replies that were not posted: the reason is on each one below'
                  />
                  <Stat
                    label='Bounces'
                    value={sum('bounce', 'would_bounce')}
                    tone='bad'
                    hint='Reports that an email was not delivered'
                  />
                  <Stat
                    label='Delays'
                    value={sum('delay', 'would_delay')}
                    hint='Reports that delivery is still being tried'
                  />
                  <Stat
                    label='Automatic replies'
                    value={sum('auto_reply', 'would_auto_reply')}
                    hint='Out-of-office and other automatic answers. Never posted.'
                  />
                  <Stat
                    label='Addresses bouncing'
                    value={s.addresses.bad}
                    tone='warn'
                    hint='Addresses that hard-bounced and are still mailed'
                  />
                  <Stat
                    label='Not mailed'
                    value={s.addresses.suppressed}
                    tone='bad'
                    hint='Addresses the app stopped mailing after repeated hard bounces'
                  />
                </div>
              </>
            )
          )}

          <div className='grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[minmax(0,1fr)_380px]'>
            <Section
              title='Messages'
              data-inbound-messages=''
              aside={
                <label className='relative'>
                  <span className='sr-only'>Search sender or subject</span>
                  <Search
                    className='pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400'
                    aria-hidden
                  />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder='Sender or subject'
                    className='h-8 w-[200px] max-w-[60vw] rounded-md border border-slate-200 bg-background pl-7 pr-2.5 text-[12.5px] dark:border-border'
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
                      'rounded-md px-2.5 py-1 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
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
                  icon={Inbox}
                  title={q || filter !== 'all' ? 'Nothing matches' : 'No messages yet'}
                  detail={
                    q || filter !== 'all'
                      ? 'Try another filter or search.'
                      : settings?.active
                        ? 'Replies, bounce reports and automatic replies to the app’s emails show here as they arrive.'
                        : 'Connect the mailbox the app sends from (Settings → Microsoft → Connected mailboxes), then turn this on — in dry run first.'
                  }
                  action={
                    !settings?.active && settingsHref ? (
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
                  {/* Fixed layout: the columns share the card's width, long cells truncate or
                      wrap inside their own column instead of pushing past the card. */}
                  <table className='hidden w-full table-fixed text-[12px] md:table'>
                    <colgroup>
                      <col className='w-[136px]' />
                      <col className='w-[19%]' />
                      <col />
                      <col className='w-[92px]' />
                      <col className='w-[30%]' />
                    </colgroup>
                    <thead>
                      <tr className='border-b border-slate-100 text-left text-[11px] font-medium text-slate-500 dark:border-border dark:text-muted-foreground'>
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
                          <td className='px-4 py-2 tabular-nums text-slate-500 dark:text-muted-foreground'>
                            {m.received_at ? formatDateTime(m.received_at) : '—'}
                          </td>
                          <td className='truncate px-3 py-2 font-medium text-slate-700 dark:text-foreground'>
                            {m.from_address ?? '—'}
                          </td>
                          <td className='truncate px-3 py-2 text-slate-600 dark:text-muted-foreground'>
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
                      <li key={m.id} className='space-y-1 px-4 py-2.5' data-inbound-card={m.id}>
                        <div className='flex items-baseline gap-2'>
                          <p className='min-w-0 flex-1 truncate text-[12.5px] font-medium text-slate-800 dark:text-foreground'>
                            {m.from_address ?? '—'}
                          </p>
                          <span className='shrink-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
                            {m.received_at ? formatDateTime(m.received_at) : ''}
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
                        className='rounded-md px-3 py-1 text-[12px] font-medium text-slate-600 hover:bg-muted disabled:opacity-40 dark:text-muted-foreground'
                      >
                        {messages.isFetchingNextPage ? 'Loading…' : 'Show older'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </Section>

            <div className='space-y-4'>
              <Section
                title='Addresses that bounce'
                data-inbound-address-section=''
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
                <SettingsCard
                  settings={settings}
                  onSaved={(next) => {
                    qc.setQueryData<InboundSummary>(['inbound-mail', 'summary', days], (old) =>
                      old ? { ...old, settings: next } : old
                    )
                    refreshAll()
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
