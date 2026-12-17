import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Search, UserRoundCheck, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { get, post } from '../../lib/commands'
import { cn } from '../../lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Skeleton } from '../ui/skeleton'
import { ConfirmButton } from './primitives'
import { errorText, useInvalidatePerson } from './types'

/**
 * People → a person → Responsibilities → Replace owner (admins). Every owner-matrix seat
 * the person holds — one row per pipeline step × Region / Zone / Project Type / Project —
 * grouped by pipeline step. Pick rows (or a whole step, or everything the filter shows),
 * pick one or more new owners, replace in one press. Reads GET /owner-seats/:id, writes
 * POST /owner-seats/:id/replace.
 */

interface SeatRow {
  id: number
  pipeline_id: string | null
  pipeline: string
  state: string
  values: Record<string, string>
  is_default: boolean
  others: string[]
  teams: number
}
interface Seats {
  columns: string[]
  rows: SeatRow[]
}
interface Person {
  id: string
  name: string
  email?: string | null
}

/** Rows drawn before "Show more" — a person can hold thousands of seats. */
const PAGE = 400
const MAX_SUCCESSORS = 10
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']

export const ownerSeatsKey = (userId: string) => ['nvr-owner-seats', userId] as const

const stepKey = (r: Pick<SeatRow, 'pipeline' | 'state'>) => `${r.pipeline}\u0000${r.state}`

export function ReplaceOwnerDialog({
  open,
  onOpenChange,
  person,
  initialStep
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  person: { id: string; name: string }
  /** Open narrowed to one pipeline step (a pill in the Approves list). */
  initialStep?: { pipeline: string; state: string } | null
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const invalidatePerson = useInvalidatePerson(person.id)
  const [search, setSearch] = useState('')
  const [step, setStep] = useState<string>('')
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [shown, setShown] = useState(PAGE)
  const [to, setTo] = useState<Person[]>([])
  const [keep, setKeep] = useState(false)

  useEffect(() => {
    if (!open) return
    setSearch('')
    setPicked(new Set())
    setShown(PAGE)
    setTo([])
    setKeep(false)
    setStep(initialStep ? stepKey(initialStep) : '')
  }, [open, initialStep])

  const { data, isLoading, isError, refetch } = useQuery<Seats>({
    queryKey: ownerSeatsKey(person.id),
    queryFn: () =>
      client.request<{ data: Seats }>(get(`/owner-seats/${person.id}`)).then((r) => r.data),
    enabled: open
  })
  const columns = data?.columns ?? []
  const rows = data?.rows ?? []

  const steps = useMemo(() => {
    const m = new Map<string, { pipeline: string; state: string; n: number }>()
    for (const r of rows) {
      const k = stepKey(r)
      const e = m.get(k)
      if (e) e.n++
      else m.set(k, { pipeline: r.pipeline, state: r.state, n: 1 })
    }
    return [...m.entries()].map(([k, v]) => ({ key: k, ...v }))
  }, [rows])

  const visible = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    return rows.filter((r) => {
      if (step && stepKey(r) !== step) return false
      if (!words.length) return true
      const hay = [r.pipeline, r.state, ...Object.values(r.values), ...r.others]
        .join(' ')
        .toLowerCase()
      return words.every((w) => hay.includes(w))
    })
  }, [rows, search, step])

  const groups = useMemo(() => {
    const out: Array<{ key: string; pipeline: string; state: string; rows: SeatRow[] }> = []
    for (const r of visible.slice(0, shown)) {
      const k = stepKey(r)
      const last = out[out.length - 1]
      if (last?.key === k) last.rows.push(r)
      else out.push({ key: k, pipeline: r.pipeline, state: r.state, rows: [r] })
    }
    return out
  }, [visible, shown])
  const groupTotals = useMemo(() => {
    const m = new Map<string, SeatRow[]>()
    for (const r of visible) m.set(stepKey(r), [...(m.get(stepKey(r)) ?? []), r])
    return m
  }, [visible])

  const allVisiblePicked = visible.length > 0 && visible.every((r) => picked.has(r.id))
  const someVisiblePicked = visible.some((r) => picked.has(r.id))
  const setMany = (list: SeatRow[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev)
      for (const r of list) on ? next.add(r.id) : next.delete(r.id)
      return next
    })
  const pickedSole = rows.filter((r) => picked.has(r.id) && r.others.length === 0 && !r.teams)

  const run = useMutation({
    mutationFn: () =>
      client
        .request<{
          data: { seats: number; added: number; already: number; removed: number }
        }>(
          post(`/owner-seats/${person.id}/replace`, {
            ids: [...picked],
            to: to.map((p) => p.id),
            keep
          })
        )
        .then((r) => r.data),
    onSuccess: (d) => {
      toast.success(
        `${d.seats.toLocaleString()} seat${d.seats === 1 ? '' : 's'} handed to ${to.map((p) => p.name).join(', ')}`,
        {
          description: [
            `${d.added.toLocaleString()} added`,
            d.already ? `${d.already.toLocaleString()} already theirs` : null,
            keep
              ? `${person.name} kept on`
              : `${person.name} taken off ${d.removed.toLocaleString()}`
          ]
            .filter(Boolean)
            .join(' · ')
        }
      )
      setPicked(new Set())
      setTo([])
      void qc.invalidateQueries({ queryKey: ownerSeatsKey(person.id) })
      invalidatePerson()
    },
    onError: (e) => toast.error(errorText(e, 'Could not replace the owner'))
  })

  const n = picked.size
  const ready = n > 0 && to.length > 0 && !run.isPending

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className='flex h-[min(860px,90vh)] max-w-[min(1180px,96vw)] flex-col overflow-hidden p-0 dark:bg-card'
        data-replace-owner
      >
        <header className='shrink-0 border-b border-slate-200 px-5 pb-3 pt-4 dark:border-border'>
          <DialogTitle className='text-[15px] font-semibold text-slate-900 dark:text-foreground'>
            Replace owner · {person.name}
          </DialogTitle>
          <DialogDescription className='mt-0.5 text-[12.5px] text-slate-500 dark:text-slate-400'>
            {isLoading
              ? 'Loading their approval seats…'
              : `${rows.length.toLocaleString()} owner seat${rows.length === 1 ? '' : 's'} across ${steps.length} pipeline step${steps.length === 1 ? '' : 's'}. Pick the seats, then who takes them.`}
          </DialogDescription>
          <div className='mt-3 flex flex-wrap items-center gap-2'>
            <label className='relative'>
              <Search className='pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
              <span className='sr-only'>Filter seats</span>
              <input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value)
                  setShown(PAGE)
                }}
                placeholder='Filter — region, zone, project type, project…'
                className='h-8 w-[320px] rounded-md border border-slate-200 bg-white pl-8 pr-2.5 text-[12.5px] dark:border-border dark:bg-background'
              />
            </label>
            <StepPicker
              steps={steps}
              value={step}
              onChange={(v) => {
                setStep(v)
                setShown(PAGE)
              }}
            />
            <span className='ml-auto text-[12px] tabular-nums text-slate-500 dark:text-slate-400'>
              {visible.length === rows.length
                ? `${rows.length.toLocaleString()} shown`
                : `${visible.length.toLocaleString()} of ${rows.length.toLocaleString()} shown`}
            </span>
          </div>
        </header>

        <div className='min-h-0 flex-1 overflow-auto'>
          {isError ? (
            <div className='p-6 text-[13px] text-slate-600 dark:text-slate-300'>
              Could not load the seats.{' '}
              <button
                type='button'
                onClick={() => void refetch()}
                className='text-nvr-navy underline dark:text-nvr-cyan'
              >
                Try again
              </button>
            </div>
          ) : isLoading ? (
            <div className='space-y-2 p-5'>
              {SKELETON_ROWS.map((k) => (
                <Skeleton key={k} className='h-7 rounded' />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <div className='p-8 text-center text-[13px] text-slate-500 dark:text-slate-400'>
              {person.name} holds no owner seats.
            </div>
          ) : visible.length === 0 ? (
            <div className='p-8 text-center text-[13px] text-slate-500 dark:text-slate-400'>
              No seat matches this filter.
            </div>
          ) : (
            <table className='w-full border-separate border-spacing-0 text-[12.5px]'>
              <thead className='sticky top-0 z-10 bg-slate-50 text-left text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:bg-[#141b26] dark:text-slate-400'>
                <tr>
                  <th className='w-9 border-b border-slate-200 py-2 pl-5 pr-1 dark:border-border'>
                    <input
                      type='checkbox'
                      aria-label='Select every seat shown'
                      checked={allVisiblePicked}
                      ref={(el) => {
                        if (el) el.indeterminate = !allVisiblePicked && someVisiblePicked
                      }}
                      onChange={(e) => setMany(visible, e.target.checked)}
                      className='h-3.5 w-3.5 accent-[var(--nvr-cyan,#00ceff)]'
                    />
                  </th>
                  {columns.map((c) => (
                    <th
                      key={c}
                      className='border-b border-slate-200 px-2 py-2 font-medium dark:border-border'
                    >
                      {c}
                    </th>
                  ))}
                  <th className='border-b border-slate-200 px-2 py-2 pr-5 font-medium dark:border-border'>
                    Also owned by
                  </th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const all = groupTotals.get(g.key) ?? g.rows
                  const allOn = all.every((r) => picked.has(r.id))
                  const someOn = all.some((r) => picked.has(r.id))
                  return (
                    <GroupRows
                      key={g.key}
                      label={`${g.pipeline} · ${g.state}`}
                      count={all.length}
                      span={columns.length + 2}
                      allOn={allOn}
                      someOn={someOn}
                      onToggleAll={(on) => setMany(all, on)}
                    >
                      {g.rows.map((r) => {
                        const on = picked.has(r.id)
                        return (
                          <tr
                            key={r.id}
                            onClick={() => setMany([r], !on)}
                            className={cn(
                              'cursor-pointer',
                              on
                                ? 'bg-[#e6f9ff] dark:bg-[#0f2a33]'
                                : 'hover:bg-slate-50 dark:hover:bg-[#161e2a]'
                            )}
                          >
                            <td className='border-b border-slate-100 py-1.5 pl-5 pr-1 dark:border-border/60'>
                              <input
                                type='checkbox'
                                aria-label={`Select ${r.state} ${Object.values(r.values).join(' ')}`}
                                checked={on}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => setMany([r], e.target.checked)}
                                className='h-3.5 w-3.5 accent-[var(--nvr-cyan,#00ceff)]'
                              />
                            </td>
                            {columns.map((c, i) => (
                              <td
                                key={c}
                                className={cn(
                                  'border-b border-slate-100 px-2 py-1.5 dark:border-border/60',
                                  i === 0
                                    ? 'font-medium text-slate-800 dark:text-slate-100'
                                    : 'text-slate-600 dark:text-slate-300'
                                )}
                              >
                                {r.is_default && i === 0 ? (
                                  <span className='text-slate-500 dark:text-slate-400'>
                                    Every record (default group)
                                  </span>
                                ) : (
                                  r.values[c] || (
                                    <span className='text-slate-300 dark:text-slate-600'>Any</span>
                                  )
                                )}
                              </td>
                            ))}
                            <td className='border-b border-slate-100 px-2 py-1.5 pr-5 dark:border-border/60'>
                              {r.others.length === 0 && !r.teams ? (
                                <span className='rounded-full bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'>
                                  Only owner
                                </span>
                              ) : (
                                <span className='text-slate-500 dark:text-slate-400'>
                                  {r.others.slice(0, 2).join(', ')}
                                  {r.others.length > 2 && ` +${r.others.length - 2}`}
                                  {r.teams > 0 &&
                                    `${r.others.length ? ' · ' : ''}${r.teams} team${r.teams === 1 ? '' : 's'}`}
                                </span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </GroupRows>
                  )
                })}
              </tbody>
            </table>
          )}
          {visible.length > shown && (
            <div className='flex justify-center py-3'>
              <button
                type='button'
                onClick={() => setShown((s) => s + PAGE)}
                className='rounded-md border border-slate-200 px-3 py-1.5 text-[12px] text-slate-600 hover:bg-muted dark:border-border dark:text-slate-300'
              >
                Show {Math.min(PAGE, visible.length - shown).toLocaleString()} more of{' '}
                {(visible.length - shown).toLocaleString()}
              </button>
            </div>
          )}
        </div>

        <footer className='shrink-0 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-border dark:bg-[#121925]'>
          <div className='flex flex-wrap items-center gap-x-4 gap-y-2'>
            <span className='text-[12.5px] font-medium text-slate-700 dark:text-slate-200'>
              {n === 0
                ? 'No seats selected'
                : `${n.toLocaleString()} seat${n === 1 ? '' : 's'} selected`}
              {n > 0 && (
                <button
                  type='button'
                  onClick={() => setPicked(new Set())}
                  className='ml-2 text-[11.5px] font-normal text-slate-500 underline decoration-dotted underline-offset-2 dark:text-slate-400'
                >
                  clear
                </button>
              )}
            </span>
            <PeoplePicker excludeId={person.id} value={to} onChange={setTo} />
            <label className='flex items-center gap-1.5 text-[12px] text-slate-600 dark:text-slate-300'>
              <input
                type='checkbox'
                checked={keep}
                onChange={(e) => setKeep(e.target.checked)}
                className='h-3.5 w-3.5 accent-[var(--nvr-cyan,#00ceff)]'
              />
              Keep {person.name.split(' ')[0]} on these seats too
            </label>
            <ConfirmButton
              disabled={!ready}
              onConfirm={() => run.mutate()}
              title={keep ? 'Add the new owners' : 'Replace the owner'}
              confirmLabel={
                keep
                  ? `Add ${to.length} owner${to.length === 1 ? '' : 's'} to ${n.toLocaleString()}?`
                  : `Replace on ${n.toLocaleString()} seat${n === 1 ? '' : 's'}?`
              }
              className='ml-auto inline-flex h-8 items-center gap-1.5 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40'
              armedClassName='bg-amber-500 text-[#fff]'
            >
              <UserRoundCheck className='h-3.5 w-3.5' />
              {run.isPending
                ? 'Replacing…'
                : keep
                  ? `Add to ${n.toLocaleString()} seat${n === 1 ? '' : 's'}`
                  : `Replace on ${n.toLocaleString()} seat${n === 1 ? '' : 's'}`}
            </ConfirmButton>
          </div>
          {!keep && pickedSole.length > 0 && to.length === 0 && (
            <p className='mt-1.5 text-[11.5px] text-amber-700 dark:text-amber-300'>
              {pickedSole.length.toLocaleString()} of the selected seats have no other owner — pick
              who takes them.
            </p>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  )
}

function GroupRows({
  label,
  count,
  span,
  allOn,
  someOn,
  onToggleAll,
  children
}: {
  label: string
  count: number
  span: number
  allOn: boolean
  someOn: boolean
  onToggleAll: (on: boolean) => void
  children: React.ReactNode
}) {
  return (
    <>
      <tr>
        <td
          colSpan={span}
          className='sticky top-[33px] z-[5] border-b border-slate-200 bg-white px-5 py-1.5 dark:border-border dark:bg-card'
        >
          <label className='flex cursor-pointer items-center gap-2 text-[12px] font-semibold text-slate-800 dark:text-slate-100'>
            <input
              type='checkbox'
              checked={allOn}
              ref={(el) => {
                if (el) el.indeterminate = !allOn && someOn
              }}
              onChange={(e) => onToggleAll(e.target.checked)}
              className='h-3.5 w-3.5 accent-[var(--nvr-cyan,#00ceff)]'
            />
            {label}
            <span className='font-normal tabular-nums text-slate-400'>
              {count.toLocaleString()}
            </span>
          </label>
        </td>
      </tr>
      {children}
    </>
  )
}

function StepPicker({
  steps,
  value,
  onChange
}: {
  steps: Array<{ key: string; pipeline: string; state: string; n: number }>
  value: string
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const current = steps.find((s) => s.key === value)
  return (
    <div className='relative'>
      <button
        type='button'
        onClick={() => setOpen((o) => !o)}
        aria-haspopup='listbox'
        aria-expanded={open}
        className={cn(
          'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12.5px]',
          current
            ? 'border-nvr-cyan/50 bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
            : 'border-slate-200 bg-white text-slate-600 dark:border-border dark:bg-background dark:text-slate-300'
        )}
      >
        {current ? `${current.pipeline} · ${current.state}` : 'Every pipeline step'}
        {current && (
          <X
            className='h-3 w-3'
            onClick={(e) => {
              e.stopPropagation()
              onChange('')
            }}
          />
        )}
      </button>
      {open && (
        <div
          role='listbox'
          className='absolute left-0 z-20 mt-1 max-h-[320px] w-[340px] overflow-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg dark:border-border dark:bg-card'
        >
          {[{ key: '', pipeline: 'Every pipeline step', state: '', n: 0 }, ...steps].map((s) => (
            <button
              key={s.key || 'all'}
              type='button'
              role='option'
              aria-selected={s.key === value}
              onClick={() => {
                onChange(s.key)
                setOpen(false)
              }}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] hover:bg-muted',
                s.key === value
                  ? 'bg-accent text-slate-900 dark:text-foreground'
                  : 'text-slate-700 dark:text-slate-200'
              )}
            >
              <span className='flex-1'>
                {s.pipeline}
                {s.state && <span className='text-slate-400'> · {s.state}</span>}
              </span>
              {s.n > 0 && (
                <span className='tabular-nums text-[11px] text-slate-400'>
                  {s.n.toLocaleString()}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** One or more new owners: chips + a search box over active people. */
function PeoplePicker({
  excludeId,
  value,
  onChange
}: {
  excludeId: string
  value: Person[]
  onChange: (v: Person[]) => void
}) {
  const client = useNivaroClient()
  const [search, setSearch] = useState('')
  const { data: users = [] } = useQuery<
    Array<{ id: string; first_name: string | null; last_name: string | null; email: string }>
  >({
    queryKey: ['nvr-replace-owner-people', search],
    queryFn: () =>
      client
        .request<{ data: never }>(get('/users', { search, limit: 8 }))
        .then((r) => r.data as never),
    enabled: search.length > 1
  })
  const taken = new Set([excludeId.toUpperCase(), ...value.map((p) => p.id.toUpperCase())])
  const options = users.filter((u) => !taken.has(u.id.toUpperCase()))
  const full = value.length >= MAX_SUCCESSORS
  return (
    <div className='flex flex-wrap items-center gap-1.5'>
      <span className='text-[12px] text-slate-500 dark:text-slate-400'>
        New owner{value.length === 1 ? '' : 's'}
      </span>
      {value.map((p) => (
        <span
          key={p.id}
          className='inline-flex items-center gap-1 rounded-full bg-nvr-cyan/10 px-2 py-0.5 text-[12px] font-medium text-nvr-navy dark:text-nvr-cyan'
        >
          {p.name}
          <button
            type='button'
            aria-label={`Remove ${p.name}`}
            onClick={() => onChange(value.filter((x) => x.id !== p.id))}
          >
            <X className='h-3 w-3' />
          </button>
        </span>
      ))}
      {!full && (
        <div className='relative'>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={value.length ? 'Add another…' : 'Search people…'}
            aria-label='Search for a new owner'
            className='h-8 w-[200px] rounded-md border border-slate-200 bg-white px-2.5 text-[12.5px] dark:border-border dark:bg-background'
          />
          {search.length > 1 && options.length > 0 && (
            <div className='absolute bottom-full z-20 mb-1 w-[280px] rounded-md border border-slate-200 bg-white py-1 shadow-lg dark:border-border dark:bg-card'>
              {options.map((u) => {
                const name = `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email
                return (
                  <button
                    key={u.id}
                    type='button'
                    onClick={() => {
                      onChange([...value, { id: u.id, name, email: u.email }])
                      setSearch('')
                    }}
                    className='block w-full px-2.5 py-1.5 text-left text-[12.5px] text-slate-700 hover:bg-muted dark:text-foreground'
                  >
                    {name}
                    <span className='ml-1.5 text-[11px] text-slate-400'>{u.email}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
