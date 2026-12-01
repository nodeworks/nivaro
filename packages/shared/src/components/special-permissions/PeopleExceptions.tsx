import { Loader2, UserPlus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { del, put } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate } from '../../lib/utils'
import { AsyncUserPicker } from '../panels/AsyncUserPicker'
import { PersonChip } from '../profile/primitives'
import {
  fromDateInput,
  type PermissionPerson,
  spPath,
  toDateInput,
  todayInput,
  useRefreshPermissions
} from './api'
import { EFFECT_OPTIONS, Panel, ROW_INPUT, Segmented } from './parts'

type Effect = 'allow' | 'deny'
interface GrantBody {
  effect: Effect
  expires_at: string | null
  note: string | null
}

/** PUT / DELETE one person's exception, then every reader re-reads. */
export function usePersonGrant(permKey: string) {
  const client = useNivaroClient()
  const refresh = useRefreshPermissions()
  const [busy, setBusy] = useState<string | null>(null)
  const set = async (userId: string, body: GrantBody) => {
    setBusy(userId)
    try {
      await client.request(put(`${spPath(permKey)}/users/${encodeURIComponent(userId)}`, body))
      refresh()
      return true
    } catch (err) {
      toastError(err, 'Could not save the exception')
      return false
    } finally {
      setBusy(null)
    }
  }
  const clear = async (userId: string) => {
    setBusy(userId)
    try {
      await client.request(del(`${spPath(permKey)}/users/${encodeURIComponent(userId)}`))
      refresh()
      return true
    } catch (err) {
      toastError(err, 'Could not remove the exception')
      return false
    } finally {
      setBusy(null)
    }
  }
  return { set, clear, busy }
}

function bodyOf(p: PermissionPerson): GrantBody {
  return { effect: p.effect, expires_at: p.expires_at, note: p.note }
}

function ExceptionRow({
  person,
  readOnly,
  busy,
  onSet,
  onRemove
}: {
  person: PermissionPerson
  readOnly: boolean
  busy: boolean
  onSet: (body: GrantBody) => void
  onRemove: () => void
}) {
  const [note, setNote] = useState(person.note ?? '')
  useEffect(() => setNote(person.note ?? ''), [person.note])
  const commitNote = () => {
    const next = note.trim() || null
    if (next !== (person.note ?? null)) onSet({ ...bodyOf(person), note: next })
  }
  const name = person.name || 'Unknown person'
  return (
    <li
      data-sp-exception={person.user_id}
      data-expired={person.expired ? '' : undefined}
      className='flex flex-col gap-2 rounded-md border border-slate-200 p-3 dark:border-border sm:flex-row sm:flex-wrap sm:items-center sm:gap-3 sm:rounded-none sm:border-0 sm:border-b sm:border-slate-100 sm:px-0 sm:py-2.5 sm:last:border-b-0 sm:dark:border-border/60'
    >
      <div className={cn('min-w-0 sm:w-44', person.expired && 'line-through opacity-60')}>
        <PersonChip person={{ id: person.user_id, name }} />
      </div>
      {person.expired && (
        <span className='text-[11.5px] text-slate-500 dark:text-slate-400'>
          Ended {formatDate(person.expires_at ?? '')}
        </span>
      )}
      <div className='flex flex-wrap items-center gap-2 sm:ml-auto'>
        {person.expired ? (
          // Kept for history: what it was and why, never editable (the server refuses an end
          // date in the past). To give it again, add the person anew.
          <span className='text-[12px] text-slate-500 dark:text-slate-400' data-sp-history>
            Was {person.effect === 'allow' ? 'Added' : 'Removed'}
            {person.note && <> — “{person.note}”</>}
          </span>
        ) : (
          <>
            {readOnly ? (
              <span className='text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                {person.effect === 'allow' ? 'Added' : 'Removed'}
              </span>
            ) : (
              <Segmented
                label={`Exception for ${name}`}
                value={person.effect}
                options={EFFECT_OPTIONS}
                disabled={busy}
                onChange={(effect) => onSet({ ...bodyOf(person), effect })}
              />
            )}
            <label className='flex items-center gap-1.5 text-[11.5px] text-slate-500 dark:text-slate-400'>
              <span>Until</span>
              <input
                type='date'
                aria-label={`End date for ${name}`}
                className={cn(ROW_INPUT, 'w-[8.5rem]')}
                value={toDateInput(person.expires_at)}
                min={todayInput()}
                disabled={readOnly || busy}
                onChange={(e) =>
                  onSet({ ...bodyOf(person), expires_at: fromDateInput(e.target.value) })
                }
              />
            </label>
            <input
              type='text'
              aria-label={`Note for ${name}`}
              placeholder='Note (why)'
              className={cn(ROW_INPUT, 'min-w-0 flex-1 sm:w-48 sm:flex-none')}
              value={note}
              maxLength={500}
              disabled={readOnly || busy}
              onChange={(e) => setNote(e.target.value)}
              onBlur={commitNote}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setNote(person.note ?? '')
              }}
            />
          </>
        )}
        {busy && (
          <Loader2 className='h-3.5 w-3.5 animate-spin text-slate-400' aria-label='Saving' />
        )}
        {!readOnly && (
          <button
            type='button'
            aria-label={`Remove exception for ${name}`}
            data-tip='Remove exception'
            disabled={busy}
            onClick={onRemove}
            className='inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 disabled:opacity-50 dark:hover:bg-muted dark:hover:text-slate-200'
          >
            <X className='h-3.5 w-3.5' />
          </button>
        )}
      </div>
    </li>
  )
}

/**
 * People exceptions: one row per person who is Added (on without the role) or Removed (off
 * despite the role), with an optional end date and note. Changes save on action; removing an
 * exception offers Undo. Expired rows stay, struck, for history.
 */
export function PeopleExceptions({
  permKey,
  people,
  readOnly
}: {
  permKey: string
  people: PermissionPerson[]
  readOnly: boolean
}) {
  const { set, clear, busy } = usePersonGrant(permKey)
  const [addEffect, setAddEffect] = useState<Effect>('allow')
  const live = people.filter((p) => !p.expired)
  const added = live.filter((p) => p.effect === 'allow').length
  const removed = live.length - added
  const sorted = [...people].sort(
    (a, b) => Number(a.expired) - Number(b.expired) || a.name.localeCompare(b.name)
  )

  const remove = async (p: PermissionPerson) => {
    if (!(await clear(p.user_id))) return
    // An ended exception cannot be put back as it was (its end date is in the past): no Undo.
    if (p.expired) {
      toast.success(`Removed ${p.name}'s ended exception`)
      return
    }
    toast.success(`${p.name} no longer has an exception`, {
      action: { label: 'Undo', onClick: () => void set(p.user_id, bodyOf(p)) }
    })
  }

  return (
    <Panel
      title='People exceptions'
      testId='people'
      meta={live.length ? `${added} added · ${removed} removed` : undefined}
    >
      {sorted.length === 0 ? (
        <p className='text-[12px] text-slate-500 dark:text-slate-400'>
          No exceptions. Everyone follows their role.
        </p>
      ) : (
        <ul className='flex flex-col gap-2 sm:gap-0'>
          {sorted.map((p) => (
            <ExceptionRow
              key={p.user_id}
              person={p}
              readOnly={readOnly}
              busy={busy === p.user_id}
              onSet={(body) => void set(p.user_id, body)}
              onRemove={() => void remove(p)}
            />
          ))}
        </ul>
      )}
      {!readOnly && (
        <div
          className='mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3 dark:border-border/60 sm:flex-row sm:items-center'
          data-sp-add-person
        >
          <span className='flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-300'>
            <UserPlus className='h-3.5 w-3.5' aria-hidden />
            Add person as
          </span>
          <Segmented
            label='New exception is'
            value={addEffect}
            options={EFFECT_OPTIONS}
            onChange={setAddEffect}
          />
          <div className='sm:w-64'>
            <AsyncUserPicker
              value=''
              onChange={(id, person) => {
                if (!id) return
                const already = people.find((p) => p.user_id === id && !p.expired)
                if (already && already.effect === addEffect) {
                  toast.info(
                    `Already ${addEffect === 'allow' ? 'added' : 'removed'}: ${person?.name ?? 'that person'}`
                  )
                  return
                }
                void set(id, { effect: addEffect, expires_at: null, note: null }).then(
                  (ok) =>
                    ok &&
                    toast.success(
                      `${person?.name ?? 'Person'} ${addEffect === 'allow' ? 'added' : 'removed'}`
                    )
                )
              }}
            />
          </div>
        </div>
      )}
    </Panel>
  )
}
