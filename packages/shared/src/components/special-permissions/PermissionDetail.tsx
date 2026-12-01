import {
  Archive,
  ChevronsUpDown,
  Globe2,
  Link2,
  Loader2,
  Pencil,
  Plus,
  ShieldAlert,
  Trash2,
  Users,
  X
} from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { toast } from 'sonner'
import { useNavigation, useNivaroClient } from '../../context'
import { del, patch, post, put } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { ConfirmButton } from '../profile/primitives'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '../ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Skeleton } from '../ui/skeleton'
import { Switch } from '../ui/switch'
import {
  type PermissionDetail as Detail,
  joinNames,
  type PermissionUse,
  plural,
  SP_BASE,
  type SpecialPermission,
  spPath,
  summaryLine,
  usedByOf,
  usePermissionDetail,
  useRefreshPermissions,
  useRolesLite,
  useSignInRoles
} from './api'
import { HoldersList } from './HoldersList'
import { PeopleExceptions } from './PeopleExceptions'
import { SourceChip } from './PermissionList'
import { Panel } from './parts'

const FIELD =
  'w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[13px] text-slate-800 placeholder:text-slate-400 focus:border-nvr-cyan focus:outline-none focus:ring-2 focus:ring-nvr-cyan/20 dark:border-border dark:bg-background dark:text-slate-100'
const PRIMARY =
  'inline-flex h-8 items-center gap-1.5 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 focus-visible:ring-offset-2 disabled:opacity-50 dark:focus-visible:ring-offset-background'
const GHOST =
  'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12.5px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:text-slate-300 dark:hover:bg-muted dark:hover:text-white'

// ─── New / edit form (custom permissions) ────────────────────────────────────

type FormValues = { label: string; description: string; unlocks: string }

/** Name, description and what it unlocks — the inline form for New and Edit. */
export function PermissionForm({
  initial,
  submitLabel,
  title,
  onSubmit,
  onCancel
}: {
  initial?: Partial<FormValues>
  submitLabel: string
  title: string
  onSubmit: (v: FormValues) => Promise<void>
  onCancel: () => void
}) {
  const [v, setV] = useState<FormValues>({
    label: initial?.label ?? '',
    description: initial?.description ?? '',
    unlocks: initial?.unlocks ?? ''
  })
  const [saving, setSaving] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!v.label.trim()) return
    setSaving(true)
    try {
      await onSubmit({
        label: v.label.trim(),
        description: v.description.trim(),
        unlocks: v.unlocks.trim()
      })
    } finally {
      setSaving(false)
    }
  }
  return (
    <form
      onSubmit={submit}
      aria-label={title}
      data-sp-form
      className='rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'
    >
      <h2 className='mb-3 text-[14px] font-semibold text-slate-900 dark:text-slate-50'>{title}</h2>
      <div className='grid gap-3'>
        <label className='grid gap-1'>
          <span className='text-[12px] font-medium text-slate-600 dark:text-slate-300'>Name</span>
          <input
            className={FIELD}
            value={v.label}
            maxLength={120}
            required
            // biome-ignore lint/a11y/noAutofocus: the form opens because the person asked for it
            autoFocus
            placeholder='e.g. Create PUB Request'
            onChange={(e) => setV({ ...v, label: e.target.value })}
          />
        </label>
        <label className='grid gap-1'>
          <span className='text-[12px] font-medium text-slate-600 dark:text-slate-300'>
            Description
          </span>
          <textarea
            className={cn(FIELD, 'min-h-[60px] resize-y')}
            value={v.description}
            maxLength={1000}
            placeholder='Who should have it, and why'
            onChange={(e) => setV({ ...v, description: e.target.value })}
          />
        </label>
        <label className='grid gap-1'>
          <span className='text-[12px] font-medium text-slate-600 dark:text-slate-300'>
            What it unlocks
          </span>
          <input
            className={FIELD}
            value={v.unlocks}
            maxLength={500}
            placeholder='e.g. The PUB Request choice in New Workflow'
            onChange={(e) => setV({ ...v, unlocks: e.target.value })}
          />
        </label>
      </div>
      <div className='mt-4 flex items-center gap-2'>
        <button type='submit' className={PRIMARY} disabled={saving || !v.label.trim()}>
          {saving && <Loader2 className='h-3.5 w-3.5 animate-spin' />}
          {submitLabel}
        </button>
        <button type='button' className={GHOST} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** POST a new custom permission; answers its key. */
export function useCreatePermission() {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  return async (v: FormValues): Promise<string | null> => {
    try {
      const r = await client.request<{ data: SpecialPermission }>(
        post(SP_BASE, {
          label: v.label,
          description: v.description || null,
          unlocks: v.unlocks || null
        })
      )
      refresh()
      toast.success(`${v.label} created`)
      return r.data?.key ?? null
    } catch (err) {
      toastError(err, 'Could not create the permission')
      return null
    }
  }
}

// ─── Roles ───────────────────────────────────────────────────────────────────

/** Turns "Every role" on or off (PATCH default_all_roles); answers whether it saved. */
function useSetEveryRole(key: string) {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  const set = async (on: boolean, quiet = false): Promise<boolean> => {
    try {
      await client.request(patch(spPath(key), { default_all_roles: on }))
      refresh()
      if (!quiet)
        toast.success(on ? 'Every role holds it now' : 'Every role turned off', {
          action: { label: 'Undo', onClick: () => void set(!on, true) }
        })
      return true
    } catch (err) {
      toastError(err, on ? 'Could not give it to every role' : 'Could not turn off Every role')
      return false
    }
  }
  return set
}

/**
 * "Every role" is on: one clear state, and (admins) a switch to turn it off. Turning it off
 * asks first, saying only the roles listed will hold it, and offers to list every role that
 * can sign in before it turns off so nobody loses it.
 */
function EveryRoleState({ detail, readOnly }: { detail: Detail; readOnly: boolean }) {
  const client = useNivaroClient()
  const setEveryRole = useSetEveryRole(detail.key)
  const switchId = useId()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState<'keep' | 'off' | null>(null)
  const { data: signInRoles, isLoading: rolesLoading } = useSignInRoles(!readOnly && asking)
  const held = new Set(detail.roles.map((r) => r.id.toLowerCase()))
  const toAdd = (signInRoles ?? []).filter((r) => !held.has(r.id.toLowerCase()))
  const listed = joinNames(detail.roles.map((r) => r.name))

  const turnOff = async () => {
    setBusy('off')
    if (await setEveryRole(false)) setAsking(false)
    setBusy(null)
  }
  const keepThenOff = async () => {
    setBusy('keep')
    try {
      for (const r of toAdd) {
        await client.request(put(`${spPath(detail.key)}/roles/${encodeURIComponent(r.id)}`))
      }
    } catch (err) {
      toastError(err, 'Could not list every role, so Every role stays on')
      setBusy(null)
      return
    }
    if (await setEveryRole(false, true)) {
      toast.success(`Every role turned off — ${plural(toAdd.length, 'role')} listed instead`)
      setAsking(false)
    }
    setBusy(null)
  }

  return (
    <div data-sp-every-role>
      <div className='flex items-start gap-3'>
        <Globe2 className='mt-0.5 h-4 w-4 shrink-0 text-nvr-cyan' aria-hidden />
        <div className='min-w-0 flex-1'>
          <p className='text-[13px] font-medium text-slate-800 dark:text-slate-100'>
            Every role that can sign in holds this
          </p>
          <p className='mt-0.5 text-[12px] leading-relaxed text-slate-500 dark:text-slate-400'>
            {listed
              ? `Also listed: ${listed}. They keep it if Every role is turned off.`
              : 'New roles get it too. Use the exceptions below to take it from one person.'}
          </p>
        </div>
        {!readOnly && (
          <span className='flex shrink-0 items-center gap-2'>
            <label
              htmlFor={switchId}
              className='text-[12px] font-medium text-slate-600 dark:text-slate-300'
            >
              Every role
            </label>
            <Switch
              id={switchId}
              aria-label='Every role'
              checked
              disabled={busy !== null}
              onCheckedChange={(on) => {
                if (!on) setAsking(true)
              }}
              className='data-[state=checked]:bg-nvr-cyan'
            />
          </span>
        )}
      </div>
      {!readOnly && asking && (
        <div
          role='alertdialog'
          aria-label='Turn off Every role'
          data-sp-every-role-confirm
          className='mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-500/30 dark:bg-amber-500/10'
        >
          <p className='text-[12.5px] font-semibold text-amber-900 dark:text-amber-200'>
            Turn off Every role?
          </p>
          <p className='mt-1 text-[12px] leading-relaxed text-amber-900/80 dark:text-amber-200/80'>
            Only the roles listed here will hold it.{' '}
            {listed
              ? `Listed now: ${listed}.`
              : 'No role is listed yet, so only administrators and people added below would keep it.'}
          </p>
          <div className='mt-3 flex flex-wrap items-center gap-2'>
            {toAdd.length > 0 && (
              <button
                type='button'
                className={PRIMARY}
                disabled={busy !== null}
                onClick={() => void keepThenOff()}
              >
                {busy === 'keep' && <Loader2 className='h-3.5 w-3.5 animate-spin' />}
                List the {plural(toAdd.length, 'sign-in role')} first, then turn off
              </button>
            )}
            <button
              type='button'
              className={cn(
                GHOST,
                'hover:text-amber-900 dark:hover:text-amber-100',
                toAdd.length === 0 && 'bg-white dark:bg-card'
              )}
              disabled={busy !== null || rolesLoading}
              onClick={() => void turnOff()}
            >
              {busy === 'off' && <Loader2 className='h-3.5 w-3.5 animate-spin' />}
              {toAdd.length > 0 ? 'Just turn off' : 'Turn off'}
            </button>
            <button
              type='button'
              className={GHOST}
              disabled={busy !== null}
              onClick={() => setAsking(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function RolesPanel({ detail, readOnly }: { detail: Detail; readOnly: boolean }) {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  const setEveryRole = useSetEveryRole(detail.key)
  const everyRole = detail.default_all_roles === true
  const { data: roles } = useRolesLite(!readOnly && !everyRole)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const held = new Set(detail.roles.map((r) => r.id.toLowerCase()))
  const options = (roles ?? []).filter((r) => !held.has(r.id.toLowerCase()))

  const grant = async (role: { id: string; name: string }, quiet = false) => {
    setBusy(role.id)
    try {
      await client.request(put(`${spPath(detail.key)}/roles/${encodeURIComponent(role.id)}`))
      refresh()
      if (!quiet) toast.success(`${role.name} added`)
    } catch (err) {
      toastError(err, 'Could not add the role')
    } finally {
      setBusy(null)
    }
  }
  const ungrant = async (role: { id: string; name: string }) => {
    setBusy(role.id)
    try {
      await client.request(del(`${spPath(detail.key)}/roles/${encodeURIComponent(role.id)}`))
      refresh()
      toast.success(`${role.name} removed`, {
        action: { label: 'Undo', onClick: () => void grant(role, true) }
      })
    } catch (err) {
      toastError(err, 'Could not remove the role')
    } finally {
      setBusy(null)
    }
  }

  if (everyRole) {
    return (
      <Panel title='Roles' testId='roles' meta='Every role'>
        <EveryRoleState detail={detail} readOnly={readOnly} />
      </Panel>
    )
  }

  return (
    <Panel
      title='Roles'
      testId='roles'
      meta={detail.roles.length ? `${detail.roles.length}` : undefined}
      actions={
        readOnly ? undefined : (
          <ConfirmButton
            onConfirm={() => void setEveryRole(true)}
            title='Give to every role'
            confirmLabel='Every role that can sign in?'
            className='inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:text-slate-400 dark:hover:bg-muted dark:hover:text-white'
            armedClassName='bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
          >
            <Globe2 className='h-3 w-3' aria-hidden /> Give to every role
          </ConfirmButton>
        )
      }
    >
      <div className='flex flex-wrap items-center gap-1.5'>
        {detail.roles.length === 0 && (
          <span className='mr-1 text-[12px] text-slate-500 dark:text-slate-400'>
            No role holds it.
          </span>
        )}
        {detail.roles.map((r) => (
          <span
            key={r.id}
            data-sp-role={r.id}
            className='inline-flex items-center gap-1 rounded-md bg-slate-100 py-1 pl-2.5 pr-1 text-[12.5px] font-medium text-slate-700 dark:bg-muted dark:text-slate-200'
          >
            <Users className='h-3 w-3 text-slate-400' aria-hidden />
            {r.name}
            {!readOnly && (
              <button
                type='button'
                aria-label={`Remove ${r.name}`}
                disabled={busy === r.id}
                onClick={() => void ungrant(r)}
                className='ml-0.5 rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 disabled:opacity-50 dark:hover:bg-border dark:hover:text-white'
              >
                {busy === r.id ? (
                  <Loader2 className='h-3 w-3 animate-spin' />
                ) : (
                  <X className='h-3 w-3' />
                )}
              </button>
            )}
          </span>
        ))}
        {!readOnly && (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <button
                type='button'
                className='inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-slate-300 px-2 text-[12px] text-slate-600 hover:border-slate-400 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:border-border dark:text-slate-300 dark:hover:text-white'
              >
                <Plus className='h-3.5 w-3.5' /> Add role
                <ChevronsUpDown className='h-3 w-3 opacity-60' />
              </button>
            </PopoverTrigger>
            <PopoverContent align='start' className='w-64 p-0'>
              <Command>
                <CommandInput placeholder='Find a role' />
                <CommandList>
                  <CommandEmpty>No role matches.</CommandEmpty>
                  <CommandGroup>
                    {options.map((r) => (
                      <CommandItem
                        key={r.id}
                        value={`${r.name} ${r.id}`}
                        onSelect={() => {
                          setOpen(false)
                          void grant(r)
                        }}
                      >
                        {r.name}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
        )}
      </div>
    </Panel>
  )
}

// ─── Used by ─────────────────────────────────────────────────────────────────

function UseLinks({ uses }: { uses: PermissionUse[] }) {
  const nav = useNavigation()
  return (
    <ul className='divide-y divide-slate-100 dark:divide-border/60' data-sp-used-by>
      {uses.map((u) => (
        <li key={`${u.kind}:${u.href}:${u.label}`} className='flex items-center gap-2 py-1.5'>
          <Link2 className='h-3.5 w-3.5 shrink-0 text-slate-400' aria-hidden />
          <a
            href={u.href}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
              e.preventDefault()
              nav.navigate(u.href)
            }}
            className='min-w-0 truncate text-[12.5px] font-medium text-slate-700 underline-offset-2 hover:text-nvr-navy hover:underline dark:text-slate-200 dark:hover:text-nvr-cyan'
          >
            {u.label}
          </a>
          <span className='ml-auto shrink-0 text-[11px] text-slate-500 dark:text-slate-400'>
            {u.kind}
          </span>
        </li>
      ))}
    </ul>
  )
}

// ─── The detail ──────────────────────────────────────────────────────────────

function DetailSkeleton() {
  return (
    <div className='space-y-4' role='status' aria-busy='true' aria-label='Loading permission'>
      <Skeleton className='h-6 w-1/3' />
      <Skeleton className='h-4 w-2/3' />
      <Skeleton className='h-24 w-full' />
      <Skeleton className='h-32 w-full' />
    </div>
  )
}

/**
 * One permission's full answer: who it is, the plain-language summary, then Roles → People
 * exceptions → Who has it, with Used by last. Changes save in place.
 */
export function PermissionDetail({
  permKey,
  readOnly,
  onDeleted
}: {
  permKey: string
  readOnly: boolean
  onDeleted: () => void
}) {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  const { data: d, isLoading, error, refetch } = usePermissionDetail(permKey)
  const [editing, setEditing] = useState(false)
  const [refusal, setRefusal] = useState<PermissionUse[] | null>(null)
  const [deleting, setDeleting] = useState(false)

  if (isLoading) return <DetailSkeleton />
  if (error || !d) {
    return <ErrorNotice error={error} what='this permission' onRetry={() => void refetch()} />
  }

  const custom = d.source === 'custom'
  const retired = !!d.retired_at

  const save = async (v: FormValues) => {
    try {
      await client.request(
        patch(spPath(d.key), {
          label: v.label,
          description: v.description || null,
          unlocks: v.unlocks || null
        })
      )
      refresh()
      setEditing(false)
      toast.success('Saved')
    } catch (err) {
      toastError(err, 'Could not save the permission')
    }
  }
  const remove = async () => {
    setDeleting(true)
    setRefusal(null)
    try {
      await client.request(del(spPath(d.key)))
      refresh()
      toast.success(`${d.label} deleted`)
      onDeleted()
    } catch (err) {
      const uses = usedByOf(err)
      if (uses) setRefusal(uses)
      else toastError(err, 'Could not delete the permission')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className='flex flex-col gap-4' data-sp-detail={d.key}>
      {editing ? (
        <PermissionForm
          title={`Edit ${d.label}`}
          submitLabel='Save'
          initial={{
            label: d.label,
            description: d.description ?? '',
            unlocks: d.unlocks ?? ''
          }}
          onSubmit={save}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <header className='flex flex-col gap-1.5'>
          <div className='flex flex-wrap items-center gap-2'>
            <h2
              className={cn(
                'text-[18px] font-semibold tracking-[-0.01em]',
                retired ? 'text-slate-500 dark:text-slate-400' : 'text-slate-900 dark:text-slate-50'
              )}
            >
              {d.label}
            </h2>
            <SourceChip permission={d} />
            {custom && !readOnly && (
              <span className='ml-auto flex items-center gap-1'>
                <button type='button' className={GHOST} onClick={() => setEditing(true)}>
                  <Pencil className='h-3.5 w-3.5' /> Edit
                </button>
                <ConfirmButton
                  onConfirm={() => void remove()}
                  disabled={deleting}
                  title={`Delete ${d.label}`}
                  confirmLabel='Delete?'
                  className={cn(GHOST, 'hover:text-red-700 dark:hover:text-red-400')}
                  armedClassName='bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-400'
                >
                  <Trash2 className='h-3.5 w-3.5' /> Delete
                </ConfirmButton>
              </span>
            )}
          </div>
          {d.description && (
            <p className='max-w-[70ch] text-[13px] leading-relaxed text-slate-600 dark:text-slate-300'>
              {d.description}
            </p>
          )}
          <p className='flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-slate-500 dark:text-slate-400'>
            <code className='rounded bg-slate-100 px-1.5 py-px font-mono text-[11.5px] text-slate-700 dark:bg-muted dark:text-slate-300'>
              {d.key}
            </code>
            {d.unlocks && (
              <span>
                Unlocks: <span className='text-slate-700 dark:text-slate-200'>{d.unlocks}</span>
              </span>
            )}
          </p>
        </header>
      )}

      {refusal && (
        <div
          role='alert'
          data-sp-refusal
          className='rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-500/30 dark:bg-amber-500/10'
        >
          <p className='flex items-center gap-1.5 text-[12.5px] font-semibold text-amber-900 dark:text-amber-200'>
            <ShieldAlert className='h-3.5 w-3.5' aria-hidden />
            {d.label} is still in use, so it can’t be deleted
          </p>
          <p className='mt-1 text-[12px] text-amber-900/80 dark:text-amber-200/80'>
            Take it out of these role lists first:
          </p>
          <div className='mt-2 rounded-md bg-white px-3 dark:bg-card'>
            {refusal.length > 0 ? (
              <UseLinks uses={refusal} />
            ) : (
              <p className='py-2 text-[12px] text-slate-500'>The server did not say where.</p>
            )}
          </div>
        </div>
      )}

      {retired && (
        <div
          data-sp-retired
          className='flex gap-2 rounded-lg border border-slate-200 bg-slate-100/70 p-3 text-[12.5px] text-slate-600 dark:border-border dark:bg-muted/40 dark:text-slate-300'
        >
          <Archive className='mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400' aria-hidden />
          <p>
            Retired {formatDate(d.retired_at ?? '')}. The code that defined it no longer registers
            it, so it unlocks nothing for anyone but administrators. Its grants are kept for
            history.
          </p>
        </div>
      )}

      <div className={cn('flex items-start gap-2.5', retired && 'opacity-70')}>
        <Users className='mt-0.5 h-4 w-4 shrink-0 text-nvr-cyan' aria-hidden />
        <div>
          <p
            className='text-[15px] font-medium leading-snug text-slate-900 dark:text-slate-50'
            data-sp-summary
          >
            {summaryLine(d)}
          </p>
          <p className='mt-0.5 text-[11.5px] text-slate-500 dark:text-slate-400'>
            Administrators always hold every special permission.
          </p>
        </div>
      </div>

      <RolesPanel detail={d} readOnly={readOnly} />
      <PeopleExceptions permKey={d.key} people={d.people} readOnly={readOnly} />
      <HoldersList permKey={d.key} total={d.holders_total} />
      <Panel title='Used by' testId='used-by'>
        {d.used_by_failed ? (
          <p
            className='mb-2 text-[12px] text-amber-700 dark:text-amber-400'
            data-testid='used-by-failed'
          >
            Couldn’t check where it’s used. The list below may be incomplete — open the permission
            again to retry.
          </p>
        ) : null}
        {d.used_by.length > 0 ? (
          <UseLinks uses={d.used_by} />
        ) : d.used_by_failed ? null : (
          <p className='text-[12px] text-slate-500 dark:text-slate-400'>
            {custom
              ? 'No role list names it yet. Pick it in any role list to put it to work.'
              : 'No role list names it. It is checked in code.'}
          </p>
        )}
      </Panel>
    </div>
  )
}
