import { KeyRound, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNivaroClient } from '../../context'
import { del, put } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { SectionCard } from '../profile/primitives'
import { Skeleton } from '../ui/skeleton'
import {
  fromDateInput,
  type PersonPermissionRow,
  spPath,
  toDateInput,
  todayInput,
  usePersonPermissions,
  useRefreshPermissions
} from './api'
import { SourceChip } from './PermissionList'
import { ROW_INPUT, Segmented, StatePill } from './parts'

type Choice = 'default' | 'on' | 'off'

const CHOICES: Array<{ value: Choice; label: string }> = [
  { value: 'default', label: 'Role default' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' }
]

const choiceOf = (r: PersonPermissionRow): Choice =>
  r.state === 'added' ? 'on' : r.state === 'removed' ? 'off' : 'default'

const ended = (iso: string | null) => !!iso && new Date(iso).getTime() < Date.now()

/**
 * Why a person does or does not hold a permission, in words. `self` speaks to the person
 * ("Your role"), otherwise about them ("Their role").
 */
export function whyText(
  r: PersonPermissionRow,
  opts: { roleName?: string | null; self?: boolean; isAdminPerson?: boolean } = {}
): string {
  if (opts.isAdminPerson) return 'Administrators hold every special permission'
  const whose = opts.self ? 'your' : 'their'
  // An "Every role" key the person's role may sign in for: every role is why, not their own.
  const everyRole = r.default_all_roles === true && r.effect_by_role
  const roleLower = everyRole
    ? 'every role'
    : opts.roleName
      ? `${whose} role (${opts.roleName})`
      : `${whose} role`
  const role = roleLower.charAt(0).toUpperCase() + roleLower.slice(1)
  const them = opts.self ? 'you' : 'them'
  const until = r.expires_at && !ended(r.expires_at) ? ` until ${formatDate(r.expires_at)}` : ''
  let text: string
  switch (r.state) {
    case 'role':
      text = `${role} has it`
      break
    case 'added':
      text = `Added for ${them}${until}; ${
        r.effect_by_role ? `${roleLower} has it too` : `${roleLower} does not`
      }`
      break
    case 'removed':
      text = `Removed for ${them}${until}; ${
        r.effect_by_role ? `overrides ${roleLower}` : `${roleLower} does not have it anyway`
      }`
      break
    default:
      text = `${role} does not have it`
  }
  if (r.expires_at && ended(r.expires_at) && (r.state === 'role' || r.state === 'none'))
    text += ` (an exception ended ${formatDate(r.expires_at)})`
  return text
}

function Row({
  row,
  userId,
  editable,
  why
}: {
  row: PersonPermissionRow
  userId: string
  editable: boolean
  why: string
}) {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState(row.note ?? '')
  useEffect(() => setNote(row.note ?? ''), [row.note])
  const choice = choiceOf(row)
  const grantPath = `${spPath(row.key)}/users/${encodeURIComponent(userId)}`

  const run = async (cmd: Parameters<typeof client.request>[0], fallback: string) => {
    setBusy(true)
    try {
      await client.request(cmd)
      refresh()
    } catch (err) {
      toastError(err, fallback)
    } finally {
      setBusy(false)
    }
  }
  const setChoice = (next: Choice) => {
    if (next === 'default') return void run(del(grantPath), 'Could not clear the switch')
    void run(
      put(grantPath, {
        effect: next === 'on' ? 'allow' : 'deny',
        expires_at: choice === 'default' ? null : row.expires_at,
        note: choice === 'default' ? null : row.note
      }),
      'Could not save the switch'
    )
  }
  const save = (patch: { expires_at?: string | null; note?: string | null }) =>
    void run(
      put(grantPath, {
        effect: choice === 'on' ? 'allow' : 'deny',
        expires_at: row.expires_at,
        note: row.note,
        ...patch
      }),
      'Could not save the switch'
    )

  return (
    <li
      data-sp-person-row={row.key}
      className='grid gap-x-4 gap-y-1.5 border-b border-slate-100 py-2.5 last:border-b-0 dark:border-border/60 md:grid-cols-[minmax(0,14rem)_6.5rem_minmax(0,1fr)_auto] md:items-center'
    >
      <div className='flex min-w-0 items-center gap-2'>
        <span className='truncate text-[12.5px] font-medium text-slate-800 dark:text-slate-100'>
          {row.label}
        </span>
        <SourceChip permission={{ source: row.source, extension_id: null }} />
      </div>
      <div className='flex items-center'>
        <StatePill state={row.state} />
      </div>
      <p className='text-[12px] text-slate-500 dark:text-slate-400' data-sp-why>
        {why}
        {row.note && !editable && (
          <span className='text-slate-400 dark:text-slate-500'> — “{row.note}”</span>
        )}
      </p>
      {editable && (
        <div className='flex flex-wrap items-center gap-2 md:justify-end'>
          <Segmented
            label={`${row.label} for this person`}
            value={choice}
            options={CHOICES}
            onChange={setChoice}
            disabled={busy}
            size='xs'
          />
          {choice !== 'default' && (
            <>
              <input
                type='date'
                aria-label={`End date for ${row.label}`}
                className={cn(ROW_INPUT, 'h-6 w-[8.25rem] text-[11.5px]')}
                value={toDateInput(row.expires_at)}
                min={todayInput()}
                disabled={busy}
                onChange={(e) => save({ expires_at: fromDateInput(e.target.value) })}
              />
              <input
                type='text'
                aria-label={`Note for ${row.label}`}
                placeholder='Note'
                maxLength={500}
                className={cn(ROW_INPUT, 'h-6 w-36 text-[11.5px]')}
                value={note}
                disabled={busy}
                onChange={(e) => setNote(e.target.value)}
                onBlur={() => {
                  const next = note.trim() || null
                  if (next !== (row.note ?? null)) save({ note: next })
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  if (e.key === 'Escape') setNote(row.note ?? '')
                }}
              />
            </>
          )}
          {busy && (
            <Loader2 className='h-3.5 w-3.5 animate-spin text-slate-400' aria-label='Saving' />
          )}
        </div>
      )}
    </li>
  )
}

/**
 * "Special permissions" on a person's page: every permission with their state (From role /
 * Added / Removed / —) and why. Administrators switch each one Role default · On · Off, with
 * an optional end date and note; the person themself (`editable` false) reads it only.
 * `hideWhenEmpty` keeps the own-profile column clean when the app has no permissions (or an
 * older server cannot answer).
 */
export function PersonPermissions({
  userId,
  editable,
  roleName,
  isAdminPerson,
  self,
  hideWhenEmpty,
  className
}: {
  userId: string
  editable: boolean
  roleName?: string | null
  /** The person is an administrator: they hold every permission and cannot be switched off. */
  isAdminPerson?: boolean
  self?: boolean
  hideWhenEmpty?: boolean
  className?: string
}) {
  const { data, isLoading, error, refetch } = usePersonPermissions(userId)
  const rows = (data ?? []).slice().sort((a, b) => a.label.localeCompare(b.label))
  if (hideWhenEmpty && (error || (!isLoading && rows.length === 0))) return null
  const exceptions = rows.filter((r) => r.state === 'added' || r.state === 'removed').length
  const canEdit = editable && !isAdminPerson

  return (
    <SectionCard
      icon={<KeyRound className='h-4 w-4' />}
      title='Special permissions'
      hint={
        self
          ? 'Abilities beyond your role, and why you have them'
          : 'Abilities beyond their role, switched on or off for this person'
      }
      actions={
        rows.length > 0 && (
          <span className='text-[11px] tabular-nums text-slate-500 dark:text-slate-400'>
            {rows.filter((r) => r.has).length} of {rows.length} held
            {exceptions > 0 && ` · ${exceptions} exception${exceptions === 1 ? '' : 's'}`}
          </span>
        )
      }
      className={className}
      testId='special-permissions'
    >
      {isLoading ? (
        <div className='space-y-2' role='status' aria-busy='true' aria-label='Loading'>
          {['a', 'b', 'c'].map((k) => (
            <Skeleton key={k} className='h-5 w-full' />
          ))}
        </div>
      ) : error ? (
        <ErrorNotice error={error} what='special permissions' onRetry={() => void refetch()} />
      ) : rows.length === 0 ? (
        <p className='text-[12px] text-slate-500 dark:text-slate-400'>
          There are no special permissions yet.
        </p>
      ) : (
        <>
          {isAdminPerson && (
            <p className='mb-2 text-[12px] text-slate-600 dark:text-slate-300'>
              {self ? 'You are an administrator' : 'This person is an administrator'}, so every
              special permission is on and cannot be switched off.
            </p>
          )}
          <ul data-sp-person-list>
            {rows.map((r) => (
              <Row
                key={r.key}
                row={r}
                userId={userId}
                editable={canEdit}
                why={whyText(r, { roleName, self, isAdminPerson })}
              />
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  )
}
