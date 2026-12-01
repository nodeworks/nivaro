import {
  Box,
  ChevronRight,
  KeyRound,
  PenLine,
  Puzzle,
  Search,
  SearchX,
  ShieldAlert
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { cn } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { Skeleton } from '../ui/skeleton'
import { holdMeta, type SpecialPermission, sourceLabel } from './api'
import { compareGroups, type PermissionGroup, permissionGroupOf } from './groups'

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

/** "Give with care" — text and an icon, never colour alone. */
export function SensitiveChip({ className }: { className?: string }) {
  return (
    <span
      data-sp-sensitive
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-[10.5px] font-medium',
        'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
        className
      )}
    >
      <ShieldAlert className='h-3 w-3' aria-hidden />
      Sensitive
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
  onSelect,
  showSource = true
}: {
  p: SpecialPermission
  selected: boolean
  onSelect: (key: string) => void
  /** Off inside a group that already names the source (a core purpose, an extension, Custom). */
  showSource?: boolean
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
          {p.sensitive && <SensitiveChip />}
          {showSource && <SourceChip permission={p} />}
        </span>
        <span className='mt-0.5 block text-[11px] tabular-nums text-slate-500 dark:text-slate-400'>
          {retired ? 'Retired — unlocks nothing' : holdMeta(p)}
        </span>
      </button>
    </li>
  )
}

/** Open/closed groups, kept per browser (a blocked or full storage just forgets). */
const COLLAPSED_KEY = 'nvr:sp-groups-collapsed'
const RETIRED_GROUP = 'retired'

function readCollapsed(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeCollapsed(ids: Set<string>) {
  try {
    // Retired's own fold is the default and never stored; "!retired" = left open.
    const keep = [...ids].filter((x) => x !== RETIRED_GROUP)
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(keep))
  } catch {
    /* storage off: the groups simply open again next visit */
  }
}

/** A group's sticky header: name, count, and the open/close switch. */
function GroupHeader({
  id,
  label,
  count,
  open,
  onToggle,
  muted
}: {
  id: string
  label: string
  count: number
  open: boolean
  onToggle: () => void
  muted?: boolean
}) {
  return (
    <h3 className='sticky top-0 z-[1]'>
      <button
        type='button'
        aria-expanded={open}
        aria-label={`${label} (${count})`}
        data-sp-group-toggle={id}
        onClick={onToggle}
        className={cn(
          'flex w-full items-center gap-1.5 border-b border-slate-100 bg-white px-4 py-1.5 text-left text-[11.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/60 dark:border-border dark:bg-card',
          muted
            ? 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
        )}
      >
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform',
            open && 'rotate-90'
          )}
          aria-hidden
        />
        <span className='min-w-0 flex-1 truncate'>{label}</span>
        <span className='shrink-0 font-normal tabular-nums text-slate-400 dark:text-slate-500'>
          {count}
        </span>
      </button>
    </h3>
  )
}

/**
 * The left list: search on top, live permissions grouped by purpose (each group A–Z, sticky
 * collapsible headers with a count), retired ones folded at the bottom. A search looks across
 * every group and shows only the groups with a match, opened.
 */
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
  const searching = !!q.trim()
  // Retired starts folded; every purpose group starts open.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    const stored = readCollapsed()
    if (!stored.has(`!${RETIRED_GROUP}`)) stored.add(RETIRED_GROUP)
    return stored
  })
  const { groups, retired } = useMemo(() => {
    const sorted = [...permissions]
      .filter((p) => matches(p, q.trim()))
      .sort((a, b) => a.label.localeCompare(b.label))
    const byId = new Map<string, { group: PermissionGroup; rows: SpecialPermission[] }>()
    for (const p of sorted) {
      if (p.retired_at) continue
      const group = permissionGroupOf(p)
      const entry = byId.get(group.id) ?? { group, rows: [] }
      entry.rows.push(p)
      byId.set(group.id, entry)
    }
    return {
      groups: [...byId.values()].sort((a, b) => compareGroups(a.group, b.group)),
      retired: sorted.filter((p) => p.retired_at)
    }
  }, [permissions, q])

  const toggle = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      // Retired's default is folded: remember an opened Retired as "!retired".
      if (id === RETIRED_GROUP) {
        if (next.has(id)) next.delete(`!${RETIRED_GROUP}`)
        else next.add(`!${RETIRED_GROUP}`)
      }
      writeCollapsed(next)
      return next
    })
  }, [])

  // The selected permission's group opens by itself (a link, a new permission, a search pick).
  const selected = permissions.find((p) => p.key === selectedKey) ?? null
  const selectedGroup = selected
    ? selected.retired_at
      ? RETIRED_GROUP
      : permissionGroupOf(selected).id
    : null
  useEffect(() => {
    if (!selectedGroup) return
    setCollapsed((prev) => {
      if (!prev.has(selectedGroup)) return prev
      const next = new Set(prev)
      next.delete(selectedGroup)
      if (selectedGroup !== RETIRED_GROUP) writeCollapsed(next)
      return next
    })
  }, [selectedGroup])

  const isOpen = (id: string) => searching || !collapsed.has(id)
  const total = groups.reduce((n, g) => n + g.rows.length, 0)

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
      <div className='relative min-h-0 flex-1 overflow-y-auto'>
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
        ) : total === 0 && retired.length === 0 ? (
          <div className='px-5 py-10 text-center'>
            <SearchX className='mx-auto mb-2 h-6 w-6 text-slate-300 dark:text-slate-600' />
            <p className='text-[12px] text-slate-500 dark:text-slate-400'>
              Nothing matches “{q.trim()}”
            </p>
          </div>
        ) : (
          <>
            {groups.map(({ group, rows }) => (
              <section key={group.id} data-sp-group={group.id} aria-label={group.label}>
                <GroupHeader
                  id={group.id}
                  label={group.label}
                  count={rows.length}
                  open={isOpen(group.id)}
                  onToggle={() => toggle(group.id)}
                />
                {isOpen(group.id) && (
                  <ul className='divide-y divide-slate-100 border-b border-slate-100 dark:divide-border dark:border-border'>
                    {rows.map((p) => (
                      <Row
                        key={p.key}
                        p={p}
                        selected={p.key === selectedKey}
                        onSelect={onSelect}
                        showSource={group.id === 'other'}
                      />
                    ))}
                  </ul>
                )}
              </section>
            ))}
            {retired.length > 0 && (
              <section data-sp-retired-group aria-label='Retired'>
                <GroupHeader
                  id={RETIRED_GROUP}
                  label='Retired'
                  count={retired.length}
                  open={isOpen(RETIRED_GROUP)}
                  onToggle={() => toggle(RETIRED_GROUP)}
                  muted
                />
                {isOpen(RETIRED_GROUP) && (
                  <ul className='divide-y divide-slate-100 dark:divide-border'>
                    {retired.map((p) => (
                      <Row key={p.key} p={p} selected={p.key === selectedKey} onSelect={onSelect} />
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
