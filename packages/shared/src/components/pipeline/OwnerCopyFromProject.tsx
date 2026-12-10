import { Check, ChevronDown, Copy, Loader2, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNivaroClient } from '../../context'
import { post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import {
  type CopyAction,
  type CopyContextFilter,
  type CopyMode,
  type CopyPlan,
  type CopyPlanItem,
  planPersonName
} from './owner-copy-stage'

// "Copy from another project…" — pick the project whose overrides to copy onto the
// project picked in the matrix filter, choose what happens where the target already
// has its own owners, and stage the copy for review (a dry run: nothing is written).

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function copyRequestBody(
  field: string,
  from: string,
  to: string,
  toIdValue: number | null,
  mode: CopyMode,
  /** The target's other picked filters (its zone, project type…): the copy lands there. */
  context: CopyContextFilter[] = []
) {
  return { field, from, to, to_id_value: toIdValue, mode, context }
}

export function CopyFromProjectButton({
  templateId,
  field,
  label,
  target,
  targetIdValue,
  sources,
  context,
  disabled,
  onStaged
}: {
  templateId: string
  field: string
  /** The dimension's label (e.g. "Project"). */
  label: string
  target: string
  targetIdValue: number | null
  sources: Array<{ value: string; groups: number }>
  /** The other filters picked with the target; copied owners take these values. */
  context: CopyContextFilter[]
  disabled?: boolean
  onStaged: (plan: CopyPlan) => void
}) {
  const client = useNivaroClient()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [from, setFrom] = useState<string | null>(null)
  const [mode, setMode] = useState<CopyMode>('skip')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const noun = label.toLowerCase()

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50)
    else setQuery('')
  }, [open])
  // A new target starts the choice over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on target change only
  useEffect(() => setFrom(null), [target])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? sources.filter((s) => s.value.toLowerCase().includes(q)) : sources
  }, [sources, query])

  async function stage() {
    if (!from) return
    setBusy(true)
    try {
      const r = await client.request<{ data: CopyPlan }>(
        post(`/pipelines/${templateId}/owner-groups/copy-project`, {
          ...copyRequestBody(field, from, target, targetIdValue, mode, context),
          dry_run: true
        })
      )
      onStaged(r.data)
      setOpen(false)
    } catch (err) {
      toastError(err, 'Could not read the owners to copy')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          disabled={disabled}
          data-owner-copy-open
          data-tip={`Copy another ${noun}'s owner overrides onto ${target}, then review before saving`}
          className='inline-flex shrink-0 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-600 transition-colors hover:border-nvr-cyan/50 hover:text-nvr-cyan-dark disabled:opacity-40 dark:border-border dark:bg-card dark:text-slate-300 dark:hover:text-nvr-cyan'
        >
          <Copy className='h-3.5 w-3.5' />
          Copy from another {noun}…
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' sideOffset={6} className='w-[340px] p-0' data-owner-copy-panel>
        <div className='border-b border-slate-100 px-3 pb-2.5 pt-3 dark:border-border'>
          <p className='text-[13px] font-semibold text-slate-800 dark:text-slate-100'>
            Copy owners onto <span className='text-nvr-cyan-dark dark:text-nvr-cyan'>{target}</span>
          </p>
          <p className='mt-0.5 text-[11.5px] leading-snug text-slate-500 dark:text-muted-foreground'>
            Every override the {noun} you pick has, in every row and step, is staged for {target}.
            Nothing is saved until you review it.
          </p>
        </div>

        <div className='px-3 pt-2.5'>
          <span className='text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>
            Copy from
          </span>
          <div className='relative mt-1'>
            <Search className='pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${noun}s with overrides…`}
              aria-label={`Search ${noun}s to copy from`}
              className='h-7 w-full rounded-md border border-slate-200 bg-slate-50 pl-7 pr-2 text-[12px] text-slate-700 placeholder-slate-400 focus:border-nvr-cyan/50 focus:outline-none focus:ring-1 focus:ring-nvr-cyan/40 dark:border-border dark:bg-muted dark:text-slate-200'
            />
          </div>
          <div
            role='listbox'
            aria-label={`${label}s to copy from`}
            className='mt-1.5 max-h-48 overflow-y-auto rounded-md border border-slate-100 py-1 dark:border-border'
          >
            {shown.map((s) => (
              <button
                key={s.value}
                type='button'
                role='option'
                aria-selected={from === s.value}
                onClick={() => setFrom(s.value)}
                className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] hover:bg-muted ${from === s.value ? 'bg-accent font-medium text-slate-800 dark:text-slate-100' : 'text-slate-600 dark:text-slate-300'}`}
              >
                <Check
                  className={`h-3.5 w-3.5 shrink-0 ${from === s.value ? 'text-nvr-cyan' : 'opacity-0'}`}
                />
                <span className='min-w-0 flex-1 truncate'>{s.value}</span>
                <span className='shrink-0 tabular-nums text-[11px] text-slate-400'>
                  {plural(s.groups, 'override')}
                </span>
              </button>
            ))}
            {shown.length === 0 && (
              <p className='px-2.5 py-2 text-[12px] text-slate-400'>
                {sources.length === 0
                  ? `No other ${noun} has overrides in this pipeline yet.`
                  : `No ${noun} with overrides matches “${query.trim()}”.`}
              </p>
            )}
          </div>
        </div>

        <fieldset className='px-3 pt-3'>
          <legend className='text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>
            Where {target} already has its own owners
          </legend>
          <div className='mt-1 grid grid-cols-2 gap-1 rounded-md bg-slate-100 p-0.5 dark:bg-muted'>
            {(
              [
                ['skip', 'Keep them'],
                ['replace', 'Replace them']
              ] as const
            ).map(([value, text]) => (
              <button
                key={value}
                type='button'
                aria-pressed={mode === value}
                onClick={() => setMode(value)}
                className={`rounded px-2 py-1 text-[12px] font-medium transition-colors ${mode === value ? 'bg-white text-slate-800 shadow-sm dark:bg-card dark:text-slate-100' : 'text-slate-500 hover:text-slate-700 dark:text-muted-foreground dark:hover:text-slate-200'}`}
              >
                {text}
              </button>
            ))}
          </div>
          <p className='mt-1 text-[11px] leading-snug text-slate-400 dark:text-muted-foreground'>
            {mode === 'skip'
              ? 'Cells it already overrides stay exactly as they are.'
              : 'Those cells get the copied owners; their own are removed from that cell.'}
          </p>
        </fieldset>

        <div className='mt-3 flex items-center justify-end gap-2 border-t border-slate-100 px-3 py-2.5 dark:border-border'>
          <Button
            size='sm'
            variant='outline'
            className='h-7 text-[12px]'
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            size='sm'
            className='h-7 bg-nvr-cyan text-[12px] text-white'
            disabled={!from || busy}
            onClick={stage}
            data-owner-copy-stage
          >
            {busy && <Loader2 className='mr-1 h-3 w-3 animate-spin' />}
            Stage for review
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

const ACTION_TEXT: Record<CopyAction, { text: string; cls: string }> = {
  create: {
    text: 'New',
    cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
  },
  replace: {
    text: 'Replaces',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'
  },
  skip: {
    text: 'Kept',
    cls: 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300'
  },
  same: {
    text: 'Already same',
    cls: 'bg-slate-100 text-slate-500 dark:bg-muted dark:text-muted-foreground'
  },
  multiple: {
    text: 'Left alone',
    cls: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'
  }
}

function owners(plan: CopyPlan, users: string[], teams: number[]): string {
  const names = [
    ...teams.map((t) => `${plan.teams.find((x) => x.id === t)?.name ?? `Team ${t}`} (team)`),
    ...users.map((u) => planPersonName(plan, u))
  ]
  return names.length ? names.join(', ') : 'Nobody'
}

/** The staged copy: what Save writes, what stays, and the review list per row and step. */
export function CopyStageBar({
  plan,
  rowLabel,
  saving,
  stale,
  onDiscard,
  onSave
}: {
  plan: CopyPlan
  rowLabel: string
  saving: boolean
  stale: boolean
  onDiscard: () => void
  onSave: () => void
}) {
  const [showList, setShowList] = useState(true)
  const c = plan.counts
  const stateOrder = new Map(plan.states.map((s, i) => [s.id, i]))
  const stateLabel = new Map(plan.states.map((s) => [s.id, s.label]))
  const items = [...plan.items].sort(
    (a, b) =>
      String(a.row_value ?? '').localeCompare(String(b.row_value ?? ''), undefined, {
        numeric: true
      }) || (stateOrder.get(a.state) ?? 0) - (stateOrder.get(b.state) ?? 0)
  )
  const inactive = new Set(plan.people.filter((p) => p.inactive).map((p) => p.id.toUpperCase()))
  const writesInactive = plan.items.some(
    (i) =>
      (i.action === 'create' || i.action === 'replace') &&
      i.users.some((u) => inactive.has(u.toUpperCase()))
  )
  const summary = [
    c.create && `${plural(c.create, 'new override')}`,
    c.replace && `${plural(c.replace, 'override')} replaced`,
    c.skip && `${plural(c.skip, 'cell')} kept as ${plan.to} has them`,
    c.same && `${plural(c.same, 'cell')} already the same`,
    c.multiple &&
      `${plural(c.multiple, 'cell')} left alone (more than one override there — change by hand)`
  ].filter(Boolean)

  return (
    <div
      data-owner-copy-bar
      className='overflow-hidden rounded-lg border border-nvr-cyan/40 bg-nvr-cyan/5 text-[12px] text-slate-700 dark:border-nvr-cyan/30 dark:bg-nvr-cyan/10 dark:text-slate-200'
    >
      <div className='flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2'>
        <Copy className='h-3.5 w-3.5 shrink-0 text-nvr-cyan-dark dark:text-nvr-cyan' />
        <span className='font-semibold text-slate-800 dark:text-slate-100'>
          Copy staged: {plan.from} → {plan.to}
        </span>
        <span className='text-slate-600 dark:text-slate-300'>
          {plan.items.length === 0
            ? `${plan.from} has no overrides to copy.`
            : `${summary.join(' · ')}. Nothing is saved yet.`}
        </span>
        <div className='ml-auto flex items-center gap-2'>
          {plan.items.length > 0 && (
            <button
              type='button'
              onClick={() => setShowList((v) => !v)}
              aria-expanded={showList}
              className='inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] font-medium text-slate-600 hover:bg-white/60 dark:text-slate-300 dark:hover:bg-white/5'
            >
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${showList ? '' : '-rotate-90'}`}
              />
              {showList ? 'Hide list' : 'Show list'}
            </button>
          )}
          <Button
            size='sm'
            variant='outline'
            className='h-7 text-[12px]'
            disabled={saving}
            onClick={onDiscard}
            data-owner-copy-discard
          >
            Discard
          </Button>
          <Button
            size='sm'
            className='h-7 bg-nvr-cyan text-[12px] text-white'
            disabled={plan.nothing_to_do || saving}
            onClick={onSave}
            data-owner-copy-save
          >
            {saving && <Loader2 className='mr-1 h-3 w-3 animate-spin' />}
            Save copy
          </Button>
        </div>
      </div>
      {stale && (
        <p className='border-t border-amber-200 bg-amber-50 px-4 py-1.5 text-[12px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'>
          Someone changed the owner matrix since this was staged. The copy below is the fresh one —
          check it again, then save.
        </p>
      )}
      {writesInactive && (
        <p className='border-t border-nvr-cyan/20 px-4 py-1.5 text-[12px] text-amber-700 dark:text-amber-300'>
          Some copied owners are suspended or no longer here — they are copied as they are.
        </p>
      )}
      {showList && items.length > 0 && (
        <div className='max-h-72 overflow-y-auto border-t border-nvr-cyan/20 bg-white dark:bg-card'>
          <table className='w-full border-collapse text-[12px]'>
            <thead className='sticky top-0 bg-slate-50 text-left text-[11px] font-medium text-slate-500 dark:bg-muted dark:text-muted-foreground'>
              <tr>
                <th className='px-4 py-1.5 font-medium'>{rowLabel}</th>
                <th className='px-2 py-1.5 font-medium'>Step</th>
                <th className='px-2 py-1.5 font-medium'>Owners copied</th>
                <th className='px-2 py-1.5 font-medium'>{plan.to} now</th>
                <th className='px-4 py-1.5 text-right font-medium'>Result</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it: CopyPlanItem) => {
                const a = ACTION_TEXT[it.action]
                const quiet =
                  it.action === 'skip' || it.action === 'same' || it.action === 'multiple'
                return (
                  <tr
                    key={`${it.source_group_id}`}
                    className='border-t border-slate-100 align-top dark:border-border'
                  >
                    <td className='px-4 py-1.5 font-medium text-slate-700 dark:text-slate-200'>
                      {it.row_value ?? '—'}
                    </td>
                    <td className='px-2 py-1.5 text-slate-600 dark:text-slate-300'>
                      {stateLabel.get(it.state) ?? it.state}
                    </td>
                    <td
                      className={`px-2 py-1.5 ${quiet ? 'text-slate-400 dark:text-muted-foreground' : 'text-slate-700 dark:text-slate-200'}`}
                    >
                      {owners(plan, it.users, it.teams)}
                    </td>
                    <td className='px-2 py-1.5 text-slate-500 dark:text-muted-foreground'>
                      {it.target_group_id ? owners(plan, it.current_users, it.current_teams) : '—'}
                      {it.action === 'multiple' && (it.target_groups ?? 0) > 1 && (
                        <span className='block text-[11px] text-rose-700 dark:text-rose-300'>
                          + {plural((it.target_groups ?? 0) - 1, 'more override')} for these values
                        </span>
                      )}
                    </td>
                    <td className='px-4 py-1.5 text-right'>
                      <span
                        data-tip={
                          it.action === 'multiple'
                            ? `${plan.to} has more than one override for this cell, so the copy leaves it alone. Change it by hand.`
                            : undefined
                        }
                        className={`inline-flex rounded px-1.5 py-px text-[10.5px] font-semibold ${a.cls}`}
                      >
                        {a.text}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
