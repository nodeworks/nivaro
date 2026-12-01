import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { cn } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { PersonChip } from '../profile/primitives'
import { Skeleton } from '../ui/skeleton'
import { HOLDERS_PAGE, type HolderState, usePermissionHolders } from './api'
import { Panel, Segmented, StatePill } from './parts'

const FILTERS: Array<{ value: HolderState | 'all'; label: string }> = [
  { value: 'all', label: 'Everyone' },
  { value: 'role', label: 'From role' },
  { value: 'added', label: 'Added' },
  { value: 'removed', label: 'Removed' }
]

/**
 * "Who has it": everyone the permission reaches, read-only, searchable and paged (a role can
 * hold hundreds). Removed people are listed under their own filter: they hold the role but
 * not the permission.
 */
export function HoldersList({ permKey, total }: { permKey: string; total: number }) {
  const [draft, setDraft] = useState('')
  const [q, setQ] = useState('')
  const [state, setState] = useState<HolderState | 'all'>('all')
  const [offset, setOffset] = useState(0)

  // A short settle so each keystroke is not a request.
  useEffect(() => {
    const t = setTimeout(() => setQ(draft.trim()), 250)
    return () => clearTimeout(t)
  }, [draft])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search, filter or permission starts at page one
  useEffect(() => setOffset(0), [q, state, permKey])

  const { data, isLoading, isFetching, error, refetch } = usePermissionHolders(
    permKey,
    q,
    state === 'all' ? '' : state,
    offset
  )
  const rows = data?.data ?? []
  const count = data?.total ?? 0
  const from = count === 0 ? 0 : offset + 1
  const to = Math.min(offset + HOLDERS_PAGE, count)

  return (
    <Panel
      title='Who has it'
      testId='holders'
      meta={`${total.toLocaleString('en-US')} ${total === 1 ? 'person' : 'people'}`}
    >
      {/* The list counts grants only; administrators pass every check without one. */}
      <p className='-mt-1 mb-3 text-[11.5px] text-slate-500 dark:text-slate-400' data-sp-admin-note>
        Administrators hold every permission.
      </p>
      <div className='mb-3 flex flex-col gap-2 sm:flex-row sm:items-center'>
        <label className='relative block sm:w-64'>
          <span className='sr-only'>Find a person</span>
          <Search className='pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
          <input
            type='search'
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder='Find a person…'
            className='h-8 w-full rounded-md border border-slate-200 bg-white pl-8 pr-2 text-[12.5px] text-slate-800 placeholder:text-slate-400 focus:border-nvr-cyan focus:outline-none focus:ring-2 focus:ring-nvr-cyan/20 dark:border-border dark:bg-background dark:text-slate-100'
          />
        </label>
        <div className='overflow-x-auto'>
          <Segmented label='Show' value={state} options={FILTERS} onChange={setState} size='xs' />
        </div>
      </div>
      {error ? (
        <ErrorNotice error={error} what='who has it' onRetry={() => void refetch()} />
      ) : isLoading ? (
        <div className='space-y-2' role='status' aria-busy='true' aria-label='Loading'>
          {['a', 'b', 'c'].map((k) => (
            <Skeleton key={k} className='h-5 w-full' />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className='text-[12px] text-slate-500 dark:text-slate-400'>
          {q
            ? `No one matching “${q}”.`
            : state === 'all'
              ? 'No one holds this permission yet. Administrators always do.'
              : 'No one here.'}
        </p>
      ) : (
        <ul
          className={cn(
            'divide-y divide-slate-100 dark:divide-border/60',
            isFetching && 'opacity-70'
          )}
          data-sp-holders
        >
          {rows.map((h) => (
            <li
              key={h.user_id}
              data-sp-holder={h.user_id}
              className='flex items-center gap-3 py-1.5'
            >
              <span className='min-w-0 flex-1'>
                <PersonChip
                  person={{ id: h.user_id, name: h.name }}
                  meta={h.role_name ?? undefined}
                />
              </span>
              <StatePill state={h.state} />
            </li>
          ))}
        </ul>
      )}
      {count > HOLDERS_PAGE && (
        <div className='mt-3 flex items-center gap-2 border-t border-slate-100 pt-3 text-[11.5px] tabular-nums text-slate-500 dark:border-border/60 dark:text-slate-400'>
          <span>
            {from.toLocaleString('en-US')}–{to.toLocaleString('en-US')} of{' '}
            {count.toLocaleString('en-US')}
          </span>
          <span className='ml-auto flex gap-1'>
            <button
              type='button'
              aria-label='Previous page'
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - HOLDERS_PAGE))}
              className='inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 dark:border-border dark:text-slate-300 dark:hover:bg-muted'
            >
              <ChevronLeft className='h-3.5 w-3.5' />
            </button>
            <button
              type='button'
              aria-label='Next page'
              disabled={to >= count}
              onClick={() => setOffset(offset + HOLDERS_PAGE)}
              className='inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 dark:border-border dark:text-slate-300 dark:hover:bg-muted'
            >
              <ChevronRight className='h-3.5 w-3.5' />
            </button>
          </span>
        </div>
      )}
    </Panel>
  )
}
