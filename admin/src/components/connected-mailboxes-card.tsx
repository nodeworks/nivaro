import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, Inbox, Loader2, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { cn, formatRelative } from '@/lib/utils'

/**
 * Settings → Microsoft → Connected mailboxes (migration 601). Nivaro reads each mailbox's inbox
 * every five minutes, read-only, and hands new messages to the extensions that listen. Each
 * mailbox reads either as a person's one-time browser sign-in (delegated Mail.Read.Shared) or
 * with the app registration's own permission (application Mail.Read). Owns its own reads and
 * writes; the page's Save button is not involved.
 */

type Mode = 'connected' | 'app'

type Connection = {
  id: number
  mailbox_address: string
  connected_user: string | null
  connected_at: string | null
  last_read_at: string | null
  last_error: string | null
  last_error_at: string | null
  enabled: boolean
  auth_mode: Mode
  has_sign_in: boolean
}

type Status = {
  available: boolean
  reason: string | null
  configured: boolean
  listeners: number
  connections: Connection[]
}

type Check = {
  ok: boolean
  mode: Mode
  mailbox: string
  detail: string
  graph_status: number | null
  graph_code: string | null
}

const KEY = ['mailboxes'] as const

const MODES: ReadonlyArray<readonly [Mode, string]> = [
  ['connected', 'Signed-in account'],
  ['app', 'App permission']
]

function errorText(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: string } } })?.response?.data
  return typeof data?.error === 'string' && data.error ? data.error : fallback
}

function connectHref(mailbox: string): string {
  const q = new URLSearchParams({
    mailbox,
    returnTo: `${window.location.origin}/settings`
  })
  return `/api/mailboxes/connect?${q.toString()}`
}

function ModeSwitch({
  value,
  onChange,
  disabled,
  label
}: {
  value: Mode
  onChange: (m: Mode) => void
  disabled?: boolean
  label: string
}) {
  return (
    <fieldset className='inline-flex min-w-0 rounded-md border border-slate-200 p-0.5 text-[11.5px] dark:border-border'>
      <legend className='sr-only'>{label}</legend>
      {MODES.map(([m, text]) => (
        <button
          key={m}
          type='button'
          aria-pressed={value === m}
          disabled={disabled}
          onClick={() => onChange(m)}
          className={cn(
            'rounded px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 disabled:opacity-50',
            value === m
              ? 'bg-nvr-navy text-white dark:bg-nvr-cyan dark:text-[#172940]'
              : 'text-slate-600 hover:bg-slate-100 dark:text-muted-foreground dark:hover:bg-muted'
          )}
        >
          {text}
        </button>
      ))}
    </fieldset>
  )
}

function CheckResult({ check }: { check: Check }) {
  return (
    <div
      role='status'
      className={cn(
        'flex items-start gap-2 rounded-md px-2.5 py-2 text-[11.5px]',
        check.ok
          ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/10 dark:text-emerald-200'
          : 'bg-rose-50 text-rose-800 dark:bg-rose-400/10 dark:text-rose-200'
      )}
      data-mailbox-check
    >
      {check.ok ? (
        <CheckCircle2 className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
      ) : (
        <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
      )}
      <span className='min-w-0 break-words'>
        {check.detail}
        {!check.ok && check.graph_status && !check.detail.includes(String(check.graph_status)) && (
          <span className='ml-1 font-mono text-[10.5px] opacity-80'>
            ({check.graph_status}
            {check.graph_code ? ` ${check.graph_code}` : ''})
          </span>
        )}
      </span>
    </div>
  )
}

function MailboxRow({ c, onChanged }: { c: Connection; onChanged: () => void }) {
  const [check, setCheck] = useState<Check | null>(null)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (!confirming) return
    const t = window.setTimeout(() => setConfirming(false), 4000)
    return () => window.clearTimeout(t)
  }, [confirming])

  const probe = useMutation({
    mutationFn: (mode: Mode) =>
      api
        .post('/mailboxes/check', { mailbox: c.mailbox_address, auth_mode: mode })
        .then((r) => r.data.data as Check),
    onSuccess: setCheck,
    onError: (err) => toast.error(errorText(err, 'Could not check access'))
  })
  const patch = useMutation({
    mutationFn: (body: { enabled?: boolean; auth_mode?: Mode }) =>
      api.patch(`/mailboxes/${c.id}`, body),
    onSuccess: (_r, body) => {
      onChanged()
      if (body.auth_mode) {
        setCheck(null)
        probe.mutate(body.auth_mode)
      }
    },
    onError: (err) => toast.error(errorText(err, 'Could not save the mailbox'))
  })
  const disconnect = useMutation({
    mutationFn: () => api.post(`/mailboxes/${c.id}/disconnect`),
    onSuccess: () => {
      onChanged()
      toast.success(`${c.mailbox_address} disconnected`)
    },
    onError: (err) => toast.error(errorText(err, 'Could not disconnect'))
  })

  const readAs =
    c.auth_mode === 'app'
      ? 'the app’s own permission'
      : c.connected_user
        ? c.connected_user
        : 'no sign-in yet'

  return (
    <li className='space-y-2 px-3 py-2.5' data-mailbox-row={c.mailbox_address}>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='min-w-0'>
          <p className='truncate text-[12.5px] font-medium text-slate-800 dark:text-foreground'>
            {c.mailbox_address}
          </p>
          <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            Read as <span className='text-slate-700 dark:text-foreground'>{readAs}</span>
            {' · '}
            {c.last_read_at ? `last read ${formatRelative(c.last_read_at)}` : 'not read yet'}
            {!c.enabled && ' · paused'}
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <Label
            htmlFor={`mailbox-on-${c.id}`}
            className='text-[11.5px] text-slate-500 dark:text-muted-foreground'
          >
            Read
          </Label>
          <Switch
            id={`mailbox-on-${c.id}`}
            checked={c.enabled}
            disabled={patch.isPending}
            onCheckedChange={(v) => patch.mutate({ enabled: v })}
          />
        </div>
      </div>

      {c.last_error && (
        <div
          className='flex items-start gap-2 rounded-md bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-100'
          data-mailbox-error
        >
          <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
          <span className='min-w-0 break-words'>
            {c.last_error}
            {c.last_error_at && (
              <span className='text-amber-700 dark:text-amber-200/80'>
                {' '}
                · {formatRelative(c.last_error_at)}
              </span>
            )}
          </span>
        </div>
      )}

      <div className='flex flex-wrap items-center gap-2'>
        <ModeSwitch
          label={`How ${c.mailbox_address} is read`}
          value={c.auth_mode}
          disabled={patch.isPending}
          onChange={(m) => {
            if (m === c.auth_mode) return
            if (m === 'connected' && !c.has_sign_in) {
              window.location.href = connectHref(c.mailbox_address)
              return
            }
            patch.mutate({ auth_mode: m })
          }}
        />
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='h-7 text-[12px]'
          onClick={() => probe.mutate(c.auth_mode)}
          disabled={probe.isPending}
          data-mailbox-check-button
        >
          {probe.isPending && <Loader2 className='mr-1 h-3 w-3 animate-spin' aria-hidden />}
          Check access
        </Button>
        {c.auth_mode === 'connected' && (
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 text-[12px]'
            onClick={() => {
              window.location.href = connectHref(c.mailbox_address)
            }}
          >
            {c.has_sign_in ? 'Reconnect…' : 'Sign in…'}
          </Button>
        )}
        <Button
          type='button'
          size='sm'
          variant='ghost'
          className={cn(
            'h-7 text-[12px]',
            confirming
              ? 'bg-rose-600 text-white hover:bg-rose-700 hover:text-white'
              : 'text-rose-600 hover:text-rose-700 dark:text-rose-400'
          )}
          disabled={disconnect.isPending}
          onClick={() => (confirming ? disconnect.mutate() : setConfirming(true))}
          data-mailbox-disconnect
        >
          {confirming ? 'Click again to disconnect' : 'Disconnect'}
        </Button>
      </div>

      {check && <CheckResult check={check} />}
    </li>
  )
}

export function ConnectedMailboxesCard() {
  const qc = useQueryClient()
  const status = useQuery<Status | null>({
    queryKey: KEY,
    queryFn: () =>
      api
        .get('/mailboxes')
        .then((r) => r.data.data as Status)
        .catch((err) => {
          // 404 = not offered here (Nivaro Cloud): the card is left out.
          if ((err as { response?: { status?: number } })?.response?.status === 404) return null
          throw err
        }),
    staleTime: 60_000
  })
  const refresh = () => qc.invalidateQueries({ queryKey: KEY })
  const [address, setAddress] = useState('')
  const [mode, setMode] = useState<Mode>('connected')
  const [addCheck, setAddCheck] = useState<Check | null>(null)

  // Landing back from the Microsoft sign-in round-trip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const outcome = params.get('mailbox')
    if (!outcome) return
    if (outcome === 'connected')
      toast.success(
        `${params.get('address') ?? 'Mailbox'} connected as ${params.get('user') || 'the signed-in account'}`
      )
    else
      toast.error(params.get('reason') ?? 'The mailbox could not be connected', { duration: 12000 })
    for (const k of ['mailbox', 'address', 'user', 'reason']) params.delete(k)
    const qs = params.toString()
    window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`)
    refresh()
  }, [])

  const addApp = useMutation({
    mutationFn: (mailbox: string) =>
      api
        .post('/mailboxes', { mailbox, auth_mode: 'app' })
        .then((r) => r.data.data as { check: Check }),
    onSuccess: (data) => {
      setAddCheck(data.check)
      setAddress('')
      refresh()
    },
    onError: (err) => toast.error(errorText(err, 'Could not add the mailbox'))
  })
  const precheck = useMutation({
    mutationFn: (mailbox: string) =>
      api.post('/mailboxes/check', { mailbox, auth_mode: 'app' }).then((r) => r.data.data as Check),
    onSuccess: setAddCheck,
    onError: (err) => toast.error(errorText(err, 'Could not check access'))
  })

  if (status.isLoading || status.data === null) return null
  const s = status.data
  if (!s?.available) return null

  const trimmed = address.trim()
  const looksLikeAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)
  const broken = s.connections.some((c) => c.enabled && c.last_error)
  const pill = !s.configured
    ? { text: 'No app registration', tone: 'warn' as const }
    : broken
      ? { text: 'Needs attention', tone: 'warn' as const }
      : s.connections.length
        ? { text: `${s.connections.length} connected`, tone: 'ok' as const }
        : { text: 'Off', tone: 'idle' as const }

  return (
    <div
      className='space-y-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'
      data-connected-mailboxes
    >
      <div className='flex items-start justify-between gap-3'>
        <div>
          <p className='flex items-center gap-1.5 text-[13px] font-semibold text-slate-800 dark:text-foreground'>
            <Inbox className='h-3.5 w-3.5 text-slate-400' aria-hidden />
            Connected mailboxes
          </p>
          <p className='mt-0.5 max-w-[64ch] text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            Reads new messages in a shared inbox every five minutes and hands them to the extensions
            that file them. Read-only: nothing is marked read, moved or deleted.
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
            pill.tone === 'ok' &&
              'bg-emerald-50 text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-300',
            pill.tone === 'warn' &&
              'bg-amber-50 text-amber-800 dark:bg-amber-400/10 dark:text-amber-200',
            pill.tone === 'idle' &&
              'bg-slate-100 text-slate-600 dark:bg-muted dark:text-muted-foreground'
          )}
        >
          {pill.text}
        </span>
      </div>

      {!s.configured && (
        <p className='text-[11.5px] text-amber-800 dark:text-amber-200'>
          Set up the Microsoft app registration (tenant, client id and secret) first — the same one
          directory lookups use.
        </p>
      )}

      {s.connections.length > 0 && (
        <ul className='divide-y divide-slate-200 rounded-md border border-slate-200 dark:divide-border dark:border-border'>
          {s.connections.map((c) => (
            <MailboxRow key={c.id} c={c} onChanged={refresh} />
          ))}
        </ul>
      )}

      {s.connections.length > 0 && s.listeners === 0 && (
        <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground' data-mailbox-idle>
          No extension listens for mailbox messages yet. The sign-in is kept alive; messages stay in
          the mailbox and are read once one does.
        </p>
      )}

      {s.configured && (
        <div
          className='space-y-2 rounded-md border border-dashed border-slate-300 px-3 py-2.5 dark:border-border'
          data-mailbox-add
        >
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <Label
              htmlFor='mailbox-address'
              className='text-[12px] font-medium text-slate-700 dark:text-foreground'
            >
              Add a mailbox
            </Label>
            <ModeSwitch
              label='How the new mailbox is read'
              value={mode}
              onChange={(m) => {
                setMode(m)
                setAddCheck(null)
              }}
            />
          </div>
          <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            {mode === 'connected'
              ? 'Sign in once in the browser as someone with full access to the mailbox. Needs the delegated Mail.Read.Shared permission on the app. Company sign-in policy may ask for a new sign-in now and then — Nivaro tells administrators when it does.'
              : 'Reads with the app’s own token, no sign-in. Needs Mail.Read as an APPLICATION permission with admin consent (an Exchange application access policy can limit it to this mailbox).'}
          </p>
          <div className='flex flex-wrap items-center gap-2'>
            <Input
              id='mailbox-address'
              type='email'
              value={address}
              onChange={(e) => {
                setAddress(e.target.value)
                setAddCheck(null)
              }}
              placeholder='shared-inbox@company.com'
              autoComplete='off'
              className='h-8 max-w-[320px] text-[12px]'
            />
            {mode === 'app' && (
              <Button
                type='button'
                size='sm'
                variant='outline'
                className='h-7 text-[12px]'
                disabled={!looksLikeAddress || precheck.isPending}
                onClick={() => precheck.mutate(trimmed)}
              >
                {precheck.isPending && (
                  <Loader2 className='mr-1 h-3 w-3 animate-spin' aria-hidden />
                )}
                Check access
              </Button>
            )}
            <Button
              type='button'
              size='sm'
              className='h-7 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
              disabled={!looksLikeAddress || addApp.isPending}
              onClick={() => {
                if (mode === 'connected') window.location.href = connectHref(trimmed)
                else addApp.mutate(trimmed)
              }}
              data-mailbox-connect
            >
              {mode === 'connected' ? 'Connect with Microsoft…' : 'Add mailbox'}
            </Button>
          </div>
          {addCheck && <CheckResult check={addCheck} />}
        </div>
      )}
    </div>
  )
}
