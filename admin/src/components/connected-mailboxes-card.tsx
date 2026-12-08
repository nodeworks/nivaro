import { ConfirmButton, toastError } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, Inbox, Loader2, Lock, ShieldAlert, Undo2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button, buttonVariants } from '@/components/ui/button'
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
  failed_messages: number
  /** The same failures per extension (`nivaro-core:inbound-mail` = inbound mail). */
  failed_by?: Record<string, number>
}

/** Where the app-permission list comes from (env MAILBOX_APP_ALLOWLIST wins over the setting). */
type AllowlistState = {
  list: string[]
  source: 'env' | 'setting' | 'none'
  /** The server's env sets the list: shown read-only. */
  locked: boolean
  env_name: string
  /** Env entries that are not one plain address (skipped). */
  env_invalid?: string[]
  /** The env is set but names no valid address: app permission is off. */
  env_no_valid?: boolean
  /** This app's own saved list (kept while the env wins). */
  stored: string[]
  /** App permission cannot be used here (shared deployment). */
  unavailable: string | null
}

type Status = {
  available: boolean
  reason: string | null
  configured: boolean
  listeners: number
  app_allowlist: string[]
  app_allowlist_state?: AllowlistState | null
  /** Does the app token carry application Mail.Read? null = not asked (app mode off here). */
  app_mail_read: { state: 'granted' | 'missing' | 'unknown'; detail: string | null } | null
  /** One mailbox NOT on the allowlist probed with the app's token: tenant_wide = it read. */
  app_reach?: { state: 'tenant_wide' | 'limited' | 'unknown'; detail: string | null } | null
  /** App mode reads with its own registration (MAILBOX_APP_CLIENT_ID), the recommended setup. */
  app_separate_registration?: boolean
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

/** Set by this tab right before it leaves for the Microsoft sign-in: only then does the landing
 *  toast repeat what the return address says (a crafted link gets a fixed sentence). */
const CONNECT_MARK = 'nvr:mailbox-connect'

function markConnect(mailbox: string): void {
  try {
    window.sessionStorage.setItem(CONNECT_MARK, mailbox)
  } catch {
    /* storage off: the landing toast is the fixed sentence */
  }
}

function takeConnectMark(): string | null {
  try {
    const v = window.sessionStorage.getItem(CONNECT_MARK)
    window.sessionStorage.removeItem(CONNECT_MARK)
    return v
  } catch {
    return null
  }
}

/** Asks the server to start the sign-in (POST: the page's own origin is checked), then goes. */
function ConnectConfirm({ mailbox, onCancel }: { mailbox: string; onCancel: () => void }) {
  const start = useMutation({
    mutationFn: () =>
      api
        .post('/mailboxes/connect', {
          mailbox,
          returnTo: `${window.location.origin}/settings`
        })
        .then((r) => r.data.data as { url: string }),
    onSuccess: ({ url }) => {
      markConnect(mailbox)
      window.location.href = url
    },
    onError: (err) => toast.error(errorText(err, 'Could not start the Microsoft sign-in'))
  })
  return (
    <div
      role='alertdialog'
      aria-labelledby='mailbox-connect-confirm'
      className='space-y-2 rounded-md bg-slate-50 px-3 py-2.5 dark:bg-muted/50'
      data-mailbox-connect-confirm
    >
      <p id='mailbox-connect-confirm' className='text-[12px] text-slate-700 dark:text-foreground'>
        Sign in to Microsoft so Nivaro can read <span className='font-semibold'>{mailbox}</span>?
      </p>
      <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
        Sign in as someone with full access to this mailbox. Nivaro keeps that sign-in and reads the
        inbox every five minutes, read-only, as that person.
      </p>
      <div className='flex flex-wrap gap-2'>
        <Button
          type='button'
          size='sm'
          className='h-7 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
          onClick={() => start.mutate()}
          disabled={start.isPending}
          autoFocus
        >
          {start.isPending && <Loader2 className='mr-1 h-3 w-3 animate-spin' aria-hidden />}
          Continue to Microsoft
        </Button>
        <Button
          type='button'
          size='sm'
          variant='ghost'
          className='h-7 text-[12px]'
          onClick={onCancel}
          disabled={start.isPending}
        >
          Cancel
        </Button>
      </div>
    </div>
  )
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

/**
 * "Reading 2 mailboxes: 1 with the app's permission, 1 as a signed-in account." An app-mode
 * mailbox that is not on the list is not read, so it is counted apart: "1 waiting to be listed".
 */
function modesInUse(
  connections: Connection[],
  appAllowed: (mailbox: string) => boolean = () => true
): string | null {
  const on = connections.filter((c) => c.enabled)
  const waiting = on.filter((c) => c.auth_mode === 'app' && !appAllowed(c.mailbox_address)).length
  const read = on.filter((c) => !(c.auth_mode === 'app' && !appAllowed(c.mailbox_address)))
  const wait = waiting > 0 ? `${waiting} waiting to be listed` : ''
  if (read.length === 0) return wait ? `Reading no mailbox; ${wait}.` : null
  const app = read.filter((c) => c.auth_mode === 'app').length
  const signedIn = read.length - app
  const n = (k: number) => `${k} mailbox${k === 1 ? '' : 'es'}`
  const tail = wait ? `; ${wait}` : ''
  if (app === 0) return `Reading ${n(signedIn)} as a signed-in account${tail}.`
  if (signedIn === 0) return `Reading ${n(app)} with the app’s own permission${tail}.`
  return `Reading ${n(read.length)}: ${app} with the app’s own permission, ${signedIn} as a signed-in account${tail}.`
}

function AppPermissionLine({
  status,
  checking,
  onCheckAgain
}: {
  status: Status['app_mail_read']
  checking: boolean
  onCheckAgain: () => void
}) {
  if (!status) return null
  const granted = status.state === 'granted'
  return (
    <div
      role='status'
      className={cn(
        'flex flex-wrap items-start gap-x-2 gap-y-1 text-[11.5px]',
        granted ? 'text-emerald-800 dark:text-emerald-200' : 'text-amber-800 dark:text-amber-200'
      )}
      data-mailbox-app-permission={status.state}
    >
      {granted ? (
        <CheckCircle2 className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
      ) : (
        <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
      )}
      <span className='min-w-0 flex-1 break-words'>
        {granted
          ? 'The app token carries Mail.Read: a listed mailbox is added by its address, no sign-in.'
          : status.state === 'missing'
            ? (status.detail ?? 'The app token has no Mail.Read application permission.')
            : 'Could not ask Microsoft whether the app token carries Mail.Read.'}
      </span>
      {!granted && (
        <button
          type='button'
          onClick={onCheckAgain}
          disabled={checking}
          className='shrink-0 rounded text-[11.5px] font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 disabled:opacity-50'
        >
          {checking ? 'Checking…' : 'Check again'}
        </button>
      )}
    </div>
  )
}

function MailboxRow({
  c,
  onChanged,
  onConnect,
  appAllowed,
  notListedReason,
  notListedFix
}: {
  c: Connection
  onChanged: () => void
  onConnect: (mailbox: string) => void
  appAllowed: boolean
  /** Why app mode may not read this address. */
  notListedReason: string
  /** What to do about it. */
  notListedFix: string
}) {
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
          {c.failed_messages > 0 && (
            <p className='text-[11.5px] text-rose-700 dark:text-rose-300' data-mailbox-failed>
              {c.failed_messages} message{c.failed_messages === 1 ? '' : 's'} could not be handed
              over after 5 attempts — they are still in the mailbox.
              {Object.keys(c.failed_by ?? {}).length > 0 && (
                <>
                  {' '}
                  Failed in:{' '}
                  {Object.entries(c.failed_by ?? {})
                    .map(
                      ([ext, n]) => `${ext.startsWith('nivaro-core') ? 'inbound mail' : ext} (${n})`
                    )
                    .join(', ')}
                  .
                </>
              )}
            </p>
          )}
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

      {c.auth_mode === 'app' && c.enabled && !appAllowed && (
        <div
          className='flex items-start gap-2 rounded-md bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-100'
          data-mailbox-unlisted
        >
          <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
          <span className='min-w-0 break-words'>
            Not read: {notListedReason} <span>{notListedFix}</span>
          </span>
        </div>
      )}

      {c.last_error && !(c.auth_mode === 'app' && !appAllowed) && (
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
              onConnect(c.mailbox_address)
              return
            }
            if (m === 'app' && !appAllowed) {
              toast.error(notListedReason)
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
            onClick={() => onConnect(c.mailbox_address)}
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

/** One address per entry, the same rule the server applies (no wildcards, ≤ 254 characters). */
function entryProblem(raw: string, list: string[]): string | null {
  const v = raw.trim().toLowerCase()
  if (!v) return null
  if (/[*?%]/.test(v)) return 'List exact addresses. Wildcards are not allowed.'
  if (/[\s,;]/.test(v)) return 'One address at a time.'
  if (v.length > 254 || !/^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v))
    return 'Enter one mailbox address, like shared-inbox@company.com.'
  if (list.includes(v)) return 'Already on the list.'
  if (list.length >= 20) return 'At most 20 mailboxes may be listed.'
  return null
}

/** Same mailboxes, whatever the order (a remove + re-add is no change). */
const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x) => b.includes(x))

function AddressChip({
  address,
  onRemove,
  onUndo
}: {
  address: string
  onRemove?: () => void
  /** Set = removed in the unsaved change: shown struck through with Undo. */
  onUndo?: () => void
}) {
  const removed = !!onUndo
  const iconBtn =
    'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-200 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 sm:h-6 sm:w-6 dark:hover:bg-muted dark:hover:text-foreground'
  return (
    <li
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-md border py-0.5 pl-2 text-[12px]',
        removed
          ? 'border-dashed border-slate-300 bg-transparent text-slate-500 dark:border-border dark:text-muted-foreground'
          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-border dark:bg-muted/60 dark:text-foreground'
      )}
      style={{ paddingRight: onRemove || onUndo ? 2 : 8 }}
      data-allowlist-entry={address}
      data-allowlist-removed={removed ? '' : undefined}
    >
      <span className={cn('min-w-0 truncate', removed && 'line-through')}>{address}</span>
      {removed && <span className='sr-only'>(removed, not saved yet)</span>}
      {onUndo ? (
        <button
          type='button'
          onClick={onUndo}
          aria-label={`Undo removing ${address}`}
          data-tip='Undo'
          className={iconBtn}
        >
          <Undo2 className='h-3 w-3' aria-hidden />
        </button>
      ) : (
        onRemove && (
          <button
            type='button'
            onClick={onRemove}
            aria-label={`Remove ${address}`}
            className={iconBtn}
          >
            <X className='h-3 w-3' aria-hidden />
          </button>
        )
      )}
    </li>
  )
}

/**
 * The mailboxes the app's own permission may read. Set by the server (env
 * MAILBOX_APP_ALLOWLIST, read-only here) or kept as this app's own list, which an
 * administrator edits here: every change is logged and told to every administrator.
 */
function AppAllowlistEditor({
  state,
  connections,
  onSaved
}: {
  state: AllowlistState
  connections: Connection[]
  onSaved: (state: AllowlistState) => void
}) {
  const [draft, setDraft] = useState<string[] | null>(null)
  const [entry, setEntry] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const list = draft ?? state.stored
  const dirty = draft !== null && !sameList(draft, state.stored)
  const save = useMutation({
    mutationFn: (next: string[]) =>
      api
        .put('/mailboxes/app-allowlist', { app_allowlist: next, base: state.stored })
        .then((r) => r.data.data as { state: AllowlistState; stops_reading: string[] }),
    onSuccess: (data) => {
      setDraft(null)
      onSaved(data.state)
      toast.success(
        data.stops_reading.length
          ? `List saved. ${data.stops_reading.join(', ')} is no longer read. Every administrator was told.`
          : 'List saved. Every administrator was told.'
      )
    },
    onError: (err) => {
      const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code
      toastError(err, 'Could not save the list')
      if (code === 'ALLOWLIST_STALE' || code === 'ENV_OWNS_ALLOWLIST') {
        setDraft(null)
        onSaved(state)
      }
    }
  })

  if (state.unavailable)
    return (
      <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground' data-allowlist-off>
        {state.unavailable}
      </p>
    )

  const add = () => {
    const p = entryProblem(entry, list)
    const v = entry.trim().toLowerCase()
    if (p || !v) {
      setProblem(p ?? 'Enter one mailbox address, like shared-inbox@company.com.')
      return
    }
    setDraft([...list, v])
    setEntry('')
    setProblem(null)
  }
  const added = list.filter((a) => !state.stored.includes(a))
  const removed = state.stored.filter((a) => !list.includes(a))
  // Saved entries in their saved order (removed ones struck through, with Undo), then new ones.
  const shown = [...state.stored, ...added]
  const stops = connections
    .filter(
      (c) => c.enabled && c.auth_mode === 'app' && removed.includes(c.mailbox_address.toLowerCase())
    )
    .map((c) => c.mailbox_address)

  return (
    <section
      aria-labelledby='mailbox-allowlist-title'
      className='space-y-2 rounded-md border border-slate-200 px-3 py-2.5 dark:border-border'
      data-mailbox-allowlist-editor={state.locked ? 'locked' : 'editable'}
    >
      <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1'>
        <h3
          id='mailbox-allowlist-title'
          className='text-[12px] font-medium text-slate-700 dark:text-foreground'
        >
          Mailboxes the app’s permission may read
        </h3>
        {state.locked && (
          <span
            className='inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-muted-foreground'
            data-allowlist-source='env'
          >
            <Lock className='h-3 w-3' aria-hidden />
            Set by the server ({state.env_name})
          </span>
        )}
      </div>
      <p className='max-w-[72ch] text-[11.5px] text-slate-500 dark:text-muted-foreground'>
        {state.locked
          ? 'Whoever runs the server decides this list. Change it there.'
          : 'Only these mailboxes may be read with the app’s own permission. Adding one widens what the app reads, so every change is logged and every administrator is told.'}
      </p>
      {state.env_no_valid ? (
        <p
          role='alert'
          className='flex items-start gap-2 rounded-md bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-100'
          data-allowlist-env-no-valid
        >
          <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
          <span className='min-w-0 break-words'>
            {state.env_name} is set but names no valid mailbox, so app permission is off — fix the
            server setting.
          </span>
        </p>
      ) : (
        (state.env_invalid?.length ?? 0) > 0 && (
          <p
            className='text-[11.5px] text-amber-800 dark:text-amber-200'
            data-allowlist-env-invalid
          >
            Skipped in {state.env_name} (not one plain mailbox address):{' '}
            <span className='break-all'>{state.env_invalid?.join(', ')}</span>. Fix the server
            setting.
          </p>
        )
      )}

      {(state.locked ? state.list : shown).length > 0 ? (
        <ul className='flex flex-wrap gap-1.5' aria-label='Listed mailboxes'>
          {(state.locked ? state.list : shown).map((a) => (
            <AddressChip
              key={a}
              address={a}
              onUndo={
                !state.locked && removed.includes(a) && !save.isPending
                  ? () => setDraft([...list, a])
                  : undefined
              }
              onRemove={
                state.locked || save.isPending
                  ? undefined
                  : () => setDraft(list.filter((x) => x !== a))
              }
            />
          ))}
        </ul>
      ) : state.env_no_valid ? null : (
        <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground' data-allowlist-empty>
          No mailbox is listed, so the app’s own permission reads nothing.
        </p>
      )}

      {state.locked && state.stored.length > 0 && !sameList(state.stored, state.list) && (
        <p className='text-[11px] text-slate-500 dark:text-muted-foreground'>
          This app’s own list ({state.stored.join(', ')}) applies again once the server setting is
          removed.
        </p>
      )}

      {!state.locked && (
        <div className='space-y-1'>
          <div className='flex flex-wrap items-center gap-2'>
            <Label htmlFor='mailbox-allowlist-add' className='sr-only'>
              Mailbox to list
            </Label>
            <Input
              id='mailbox-allowlist-add'
              type='email'
              value={entry}
              onChange={(e) => {
                setEntry(e.target.value)
                setProblem(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  add()
                }
              }}
              placeholder='mailbox@company.com'
              autoComplete='off'
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? 'mailbox-allowlist-problem' : undefined}
              disabled={save.isPending || list.length >= 20}
              className='h-8 min-w-0 flex-1 basis-40 text-[12px] aria-[invalid=true]:border-rose-400 sm:max-w-[320px] dark:aria-[invalid=true]:border-rose-400/70'
            />
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='h-7 text-[12px]'
              onClick={add}
              disabled={save.isPending || !entry.trim()}
              data-allowlist-add
            >
              Add to list
            </Button>
          </div>
          {problem ? (
            <p
              id='mailbox-allowlist-problem'
              role='alert'
              className='text-[11.5px] text-rose-700 dark:text-rose-300'
            >
              {problem}
            </p>
          ) : (
            list.length >= 20 && (
              <p
                className='text-[11.5px] text-slate-500 dark:text-muted-foreground'
                data-allowlist-full
              >
                At most 20 mailboxes may be listed. Remove one to add another.
              </p>
            )
          )}
        </div>
      )}

      {dirty && (
        <div
          className='space-y-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2 dark:border-border dark:bg-muted/40'
          data-allowlist-pending
        >
          {stops.length > 0 && (
            <p
              className='flex items-start gap-2 rounded-md bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-100'
              data-allowlist-stops
            >
              <ShieldAlert className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
              <span className='min-w-0 break-words'>
                {stops.join(', ')} {stops.length === 1 ? 'is' : 'are'} read with the app’s
                permission now and will stop being read once the list is saved.
              </span>
            </p>
          )}
          <ul className='space-y-0.5 text-[11.5px] text-slate-700 dark:text-foreground'>
            {added.length > 0 && (
              <li>
                <span className='font-medium'>Adds</span> {added.join(', ')}: the app may read
                {added.length === 1 ? ' it' : ' them'} once the list is saved.
              </li>
            )}
            {removed.length > 0 && (
              <li>
                <span className='font-medium'>Removes</span> {removed.join(', ')}.
              </li>
            )}
          </ul>
          <div className='flex flex-wrap gap-2'>
            {stops.length > 0 ? (
              <ConfirmButton
                onConfirm={() => save.mutate(list)}
                disabled={save.isPending}
                className={cn(
                  buttonVariants({ size: 'sm' }),
                  'h-auto min-h-7 whitespace-normal border border-amber-300 bg-amber-50 py-1 text-left text-[12px] text-amber-900 shadow-none hover:bg-amber-100 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-100 dark:hover:bg-amber-400/20'
                )}
                armedClassName='border-rose-600 bg-rose-600 text-white hover:bg-rose-700 dark:border-rose-500 dark:bg-rose-600 dark:text-white dark:hover:bg-rose-700'
                confirmLabel={`Click again to stop reading ${stops.length === 1 ? 'it' : 'them'}`}
              >
                <span data-allowlist-save='stops'>
                  {save.isPending && (
                    <Loader2 className='mr-1 inline h-3 w-3 animate-spin' aria-hidden />
                  )}
                  Save and stop reading {stops.length} mailbox{stops.length === 1 ? '' : 'es'}
                </span>
              </ConfirmButton>
            ) : (
              <Button
                type='button'
                size='sm'
                className='h-7 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
                onClick={() => save.mutate(list)}
                disabled={save.isPending}
                data-allowlist-save
              >
                {save.isPending && <Loader2 className='mr-1 h-3 w-3 animate-spin' aria-hidden />}
                Save list
              </Button>
            )}
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-7 text-[12px]'
              onClick={() => {
                setDraft(null)
                setProblem(null)
              }}
              disabled={save.isPending}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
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
  // Null until someone picks: then the card opens on the app permission when it can be used.
  const [picked, setPicked] = useState<Mode | null>(null)
  const recheck = useMutation({
    mutationFn: () => api.get('/mailboxes?fresh=1').then((r) => r.data.data as Status),
    onSuccess: (data) => qc.setQueryData(KEY, data),
    onError: (err) => toast.error(errorText(err, 'Could not ask Microsoft'))
  })
  const [addCheck, setAddCheck] = useState<Check | null>(null)
  const [pendingConnect, setPendingConnect] = useState<string | null>(null)

  // Landing back from the Microsoft sign-in round-trip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const outcome = params.get('mailbox')
    if (!outcome) return
    // The return address is only trusted for wording when this tab started the sign-in.
    const started = takeConnectMark()
    if (!started)
      toast(
        outcome === 'connected'
          ? 'A mailbox sign-in finished — check the list of connected mailboxes.'
          : 'A mailbox sign-in did not finish — check the list of connected mailboxes.'
      )
    else if (outcome === 'connected')
      toast.success(`${started} connected as ${params.get('user') || 'the signed-in account'}`)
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
  const allowlist = s.app_allowlist ?? []
  const allowState = s.app_allowlist_state ?? null
  const appAllowedFor = (mailbox: string) => allowlist.includes(mailbox.trim().toLowerCase())
  const notListed = (mailbox: string) =>
    allowState?.unavailable
      ? allowState.unavailable
      : allowState?.source === 'env'
        ? `${mailbox} is not in this server's ${allowState.env_name}, so the app's own permission may not read it.`
        : `${mailbox} is not on the list of mailboxes the app's own permission may read.`
  const broken = s.connections.some(
    (c) =>
      c.enabled &&
      (c.last_error ||
        c.failed_messages > 0 ||
        (c.auth_mode === 'app' && !appAllowedFor(c.mailbox_address)))
  )
  const appReady = allowlist.length > 0 && s.app_mail_read?.state === 'granted'
  const mode: Mode = picked ?? (appReady ? 'app' : 'connected')
  const inUse = modesInUse(s.connections, appAllowedFor)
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
          {inUse && (
            <p
              className='mt-1 text-[11.5px] text-slate-600 dark:text-muted-foreground'
              data-mailbox-modes
            >
              {inUse}
            </p>
          )}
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

      {s.app_reach?.state === 'tenant_wide' && (
        <div
          role='alert'
          className='flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-100'
          data-mailbox-tenant-wide
        >
          <ShieldAlert className='mt-0.5 h-3.5 w-3.5 shrink-0' aria-hidden />
          <span className='min-w-0 flex-1 break-words'>
            <span className='font-medium'>
              This app can read every mailbox in the organisation.
            </span>{' '}
            Ask your Exchange admins to limit it to the listed mailboxes.
            {!s.app_separate_registration && (
              <span className='mt-0.5 block text-[11.5px] text-amber-800 dark:text-amber-200'>
                Recommended: a separate app registration that holds only Mail.Read
                (MAILBOX_APP_CLIENT_ID and MAILBOX_APP_CLIENT_SECRET on the server).
              </span>
            )}
          </span>
        </div>
      )}

      {!s.configured && (
        <p className='text-[11.5px] text-amber-800 dark:text-amber-200'>
          Set up the Microsoft app registration (tenant, client id and secret) first — the same one
          directory lookups use.
        </p>
      )}

      {pendingConnect && (
        <ConnectConfirm mailbox={pendingConnect} onCancel={() => setPendingConnect(null)} />
      )}

      {s.connections.length > 0 && (
        <ul className='divide-y divide-slate-200 rounded-md border border-slate-200 dark:divide-border dark:border-border'>
          {s.connections.map((c) => (
            <MailboxRow
              key={c.id}
              c={c}
              onChanged={refresh}
              onConnect={setPendingConnect}
              appAllowed={appAllowedFor(c.mailbox_address)}
              notListedReason={notListed(c.mailbox_address)}
              notListedFix={
                allowState?.unavailable
                  ? 'Switch it to a signed-in account.'
                  : allowState?.locked
                    ? 'Ask whoever runs the server to list it, or switch it to a signed-in account.'
                    : 'List it below, or switch it to a signed-in account.'
              }
            />
          ))}
        </ul>
      )}

      {s.connections.length > 0 && s.listeners === 0 && (
        <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground' data-mailbox-idle>
          No extension listens for mailbox messages yet. The sign-in is kept alive; messages stay in
          the mailbox and are read once one does.
        </p>
      )}

      {allowState && (
        <AppAllowlistEditor
          state={allowState}
          connections={s.connections}
          onSaved={() => refresh()}
        />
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
                setPicked(m)
                setAddCheck(null)
              }}
            />
          </div>
          <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            {mode === 'connected'
              ? 'Sign in once in the browser as someone with full access to the mailbox. Needs the delegated Mail.Read.Shared permission on the app. Company sign-in policy may ask for a new sign-in now and then — Nivaro tells administrators when it does.'
              : 'Reads with the app’s own token, no sign-in. Needs Mail.Read as an APPLICATION permission with admin consent — which lets the app read EVERY mailbox in the tenant unless an Exchange application access policy limits it. Only the mailboxes on the list above may be read this way.'}
          </p>
          {mode === 'app' &&
            (allowlist.length === 0 || (looksLikeAddress && !appAllowedFor(trimmed))) && (
              <p
                className='text-[11.5px] text-amber-800 dark:text-amber-200'
                data-mailbox-allowlist
              >
                {allowState?.unavailable
                  ? allowState.unavailable
                  : allowState?.env_no_valid
                    ? 'App permission is off — see the list above.'
                    : allowlist.length === 0
                      ? 'No mailbox is listed for the app’s permission yet: list it above first.'
                      : allowState?.locked
                        ? `${trimmed.toLowerCase()} is not on the server’s list above. Ask whoever runs the server to add it.`
                        : `${trimmed.toLowerCase()} is not on the list above: list it there first.`}
              </p>
            )}
          {mode === 'app' && (
            <AppPermissionLine
              status={s.app_mail_read}
              checking={recheck.isPending}
              onCheckAgain={() => recheck.mutate()}
            />
          )}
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
                disabled={!looksLikeAddress || precheck.isPending || !appAllowedFor(trimmed)}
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
              disabled={
                !looksLikeAddress || addApp.isPending || (mode === 'app' && !appAllowedFor(trimmed))
              }
              onClick={() => {
                if (mode === 'connected') setPendingConnect(trimmed.toLowerCase())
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
