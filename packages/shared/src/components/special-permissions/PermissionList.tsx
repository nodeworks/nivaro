import { Box, ChevronRight, KeyRound, PenLine, Puzzle, Search, SearchX } from 'lucide-react'
import { useMemo, useState } from 'react'
import { cn } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { Skeleton } from '../ui/skeleton'
import { holdMeta, type SpecialPermission, sourceLabel } from './api'

/** Core / efp-ops / Custom — text and an icon, never colour alone. */
export function SourceChip({
  permission,
  className
}: {
  permission: Pick<SpecialPermission, 'source' | 'extension_id'>
  className?: string
}) {
  const Icon =
    permission.source === 'core' ? Box : permission.source === 'custom' ? PenLine : Puzzle
  return (
    <span
      data-sp-source={permission.source}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-[10.5px] font-medium',
        permission.source === 'custom'
          ? 'bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
          : 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300',
        className
      )}
    >
      <Icon className='h-3 w-3' aria-hidden />
      {sourceLabel(permission)}
    </span>
  )
}

function matches(p: SpecialPermission, q: string) {
  if (!q) return true
  const s = q.toLowerCase()
  return (
    p.label.toLowerCase().includes(s) ||
    p.key.toLowerCase().includes(s) ||
    (p.description ?? '').toLowerCase().includes(s)
  )
}

function Row({
  p,
  selected,
  onSelect
}: {
  p: SpecialPermission
  selected: boolean
  onSelect: (key: string) => void
}) {
  const retired = !!p.retired_at
  return (
    <li>
      <button
        type='button'
        data-sp-row={p.key}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(p.key)}
        className={cn(
          'w-full px-4 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/60',
          selected
            ? 'bg-nvr-cyan/10 dark:bg-nvr-cyan/[0.07]'
            : 'hover:bg-slate-50 dark:hover:bg-muted/50'
        )}
      >
        <span className='flex items-center gap-2'>
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-[13px] font-medium',
              retired
                ? 'text-slate-400 dark:text-slate-500'
                : selected
                  ? 'text-slate-900 dark:text-foreground'
                  : 'text-slate-700 dark:text-slate-300'
            )}
          >
            {p.label}
          </span>
          <SourceChip permission={p} />
        </span>
        <span className='mt-0.5 block text-[11px] tabular-nums text-slate-500 dark:text-slate-400'>
          {retired ? 'Retired — unlocks nothing' : holdMeta(p)}
        </span>
      </button>
    </li>
  )
}

/** The left list: search on top, live permissions A–Z, retired ones folded at the bottom. */
export function PermissionList({
  permissions,
  isLoading,
  error,
  onRetry,
  selectedKey,
  onSelect
}: {
  permissions: SpecialPermission[]
  isLoading: boolean
  error: unknown
  onRetry: () => void
  selectedKey: string | null
  onSelect: (key: string) => void
}) {
  const [q, setQ] = useState('')
  const selectedRetired = permissions.some((p) => p.key === selectedKey && p.retired_at)
  const [showRetired, setShowRetired] = useState(false)
  const { live, retired } = useMemo(() => {
    const sorted = [...permissions]
      .filter((p) => matches(p, q.trim()))
      .sort((a, b) => a.label.localeCompare(b.label))
    return {
      live: sorted.filter((p) => !p.retired_at),
      retired: sorted.filter((p) => p.retired_at)
    }
  }, [permissions, q])
  const retiredOpen = showRetired || selectedRetired || (!!q.trim() && retired.length > 0)

  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='shrink-0 border-b border-slate-100 p-3 dark:border-border'>
        <label className='relative block'>
          <span className='sr-only'>Find a permission</span>
          <Search className='pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
          <input
            type='search'
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder='Find a permission…'
            className='h-8 w-full rounded-md border border-slate-200 bg-white pl-8 pr-2 text-[13px] text-slate-800 placeholder:text-slate-400 focus:border-nvr-cyan focus:outline-none focus:ring-2 focus:ring-nvr-cyan/20 dark:border-border dark:bg-background dark:text-slate-100'
          />
        </label>
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        {isLoading ? (
          <div className='space-y-px p-3' role='status' aria-busy='true' aria-label='Loading'>
            {['a', 'b', 'c', 'd'].map((k) => (
              <div key={k} className='rounded p-2'>
                <Skeleton className='mb-1.5 h-3.5 w-2/3' />
                <Skeleton className='h-3 w-1/3' />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className='p-3'>
            <ErrorNotice error={error} what='the permissions' onRetry={onRetry} />
          </div>
        ) : permissions.length === 0 ? (
          <div className='px-5 py-10 text-center' data-sp-empty-list>
            <KeyRound className='mx-auto mb-2 h-6 w-6 text-slate-300 dark:text-slate-600' />
            <p className='text-[12.5px] font-medium text-slate-700 dark:text-slate-200'>
              No special permissions yet
            </p>
            <p className='mt-1 text-[11.5px] leading-relaxed text-slate-500 dark:text-slate-400'>
              Permissions an extension defines in code appear here on their own. Make your own with
              New permission.
            </p>
          </div>
        ) : live.length === 0 && retired.length === 0 ? (
          <div className='px-5 py-10 text-center'>
            <SearchX className='mx-auto mb-2 h-6 w-6 text-slate-300 dark:text-slate-600' />
            <p className='text-[12px] text-slate-500 dark:text-slate-400'>
              Nothing matches “{q.trim()}”
            </p>
          </div>
        ) : (
          <>
            <ul className='divide-y divide-slate-100 dark:divide-border'>
              {live.map((p) => (
                <Row key={p.key} p={p} selected={p.key === selectedKey} onSelect={onSelect} />
              ))}
            </ul>
            {retired.length > 0 && (
              <div className='border-t border-slate-100 dark:border-border' data-sp-retired-group>
                <button
                  type='button'
                  aria-expanded={retiredOpen}
                  onClick={() => setShowRetired((v) => !v)}
                  className='flex w-full items-center gap-1.5 px-4 py-2 text-left text-[11.5px] font-medium text-slate-500 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/60 dark:text-slate-400 dark:hover:text-slate-200'
                >
                  <ChevronRight
                    className={cn('h-3.5 w-3.5 transition-transform', retiredOpen && 'rotate-90')}
                    aria-hidden
                  />
                  Retired ({retired.length})
                </button>
                {retiredOpen && (
                  <ul className='divide-y divide-slate-100 dark:divide-border'>
                    {retired.map((p) => (
                      <Row key={p.key} p={p} selected={p.key === selectedKey} onSelect={onSelect} />
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
