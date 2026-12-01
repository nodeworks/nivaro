import {
  ActivityFeed,
  ActivityTable,
  type ActivityTableFilters,
  type ActivityTableState,
  DEFAULT_TABLE_STATE,
  queryKeys,
  readableTitle,
  TABLE_PARAM_KEYS,
  tableStateFromParams,
  tableStateToParams,
  UndoButton,
  useActivityLabels
} from '@nivaro/shared'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, List, Table2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import {
  ActivityFilterChips,
  type ActivityFilters,
  ActivitySearchBox,
  activityParams,
  cleanFilters,
  type PersonCandidate
} from '@/components/activity/activity-search'
import { SavedViewsMenu } from '@/components/activity/saved-views'
import { HubToolbar } from '@/components/hub-page'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { type ActivityEntry, api, type Collection } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn, formatDate, formatNumber, titleCase } from '@/lib/utils'
import { type PulseEvent, usePulse, useThrottledCall } from '@/pages/overview/live'
import { pulseMatchesLog, tableFollowsPulse } from './activity-live'

function collectionLabel(name: string, collections: Collection[]): string {
  const found = collections.find((c) => c.collection === name)
  if (found?.display_name) return found.display_name
  return titleCase(name.replace(/^nivaro_/, '').replace(/_/g, ' '))
}

type LogView = 'timeline' | 'table'

/** Timeline | Table — the same entries as sentences or as a sortable table. */
function ViewToggle({ view, onChange }: { view: LogView; onChange: (v: LogView) => void }) {
  const item = (v: LogView, label: string, Icon: typeof List) => (
    // biome-ignore lint/a11y/useSemanticElements: a two-way segmented switch, not a form field
    <button
      type='button'
      role='radio'
      aria-checked={view === v}
      onClick={() => onChange(v)}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60',
        view === v
          ? 'bg-white text-slate-900 shadow-sm dark:bg-white/10 dark:text-slate-50'
          : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'
      )}
    >
      <Icon className='h-3.5 w-3.5' aria-hidden />
      {label}
    </button>
  )
  return (
    <div
      role='radiogroup'
      aria-label='Show the log as'
      className='inline-flex shrink-0 items-center gap-0.5 rounded-md bg-slate-100 p-0.5 dark:bg-white/[0.06]'
      data-activity-view={view}
    >
      {item('timeline', 'Timeline', List)}
      {item('table', 'Table', Table2)}
    </div>
  )
}

function filtersFromUrl(p: URLSearchParams): ActivityFilters {
  const list = (k: string) =>
    p
      .getAll(k)
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean)
  return cleanFilters({
    user: p.get('user'),
    actions: list('action'),
    collections: list('collection'),
    item: p.get('item'),
    range: p.get('range'),
    from: p.get('from'),
    to: p.get('to'),
    q: p.get('q')
  })
}

export function ActivityPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  // Not an administrator = a core.activity.read_all holder (the page guard lets no one else in):
  // the Table, which is what their permission opens; the whole-log Timeline, saved views and
  // the search box read routes that stay with administrators.
  const { user } = useAuth()
  const tableOnly = !user?.is_admin
  const view: LogView = tableOnly || searchParams.get('view') === 'table' ? 'table' : 'timeline'
  const switchTo = (next: LogView, filters: ActivityFilters) => {
    const p = new URLSearchParams()
    if (next === 'table') {
      p.set('view', 'table')
      const state = { ...DEFAULT_TABLE_STATE, filters: filters as ActivityTableFilters }
      for (const [k, v] of Object.entries(tableStateToParams(state))) p.set(k, v)
    } else {
      for (const [k, v] of Object.entries(activityParams(filters))) if (v) p.set(k, v)
      if (filters.group_key) p.set('group_key', filters.group_key)
    }
    setSearchParams(p)
  }
  return view === 'table' ? (
    <ActivityTableView onSwitch={tableOnly ? null : (f) => switchTo('timeline', f)} />
  ) : (
    <ActivityTimelineView
      key={searchParams.get('view') ?? 'timeline'}
      onSwitch={(f) => switchTo('table', f)}
    />
  )
}

/** The Table view: its whole state lives in the URL (filters, sort, page, open entry). */
function ActivityTableView({
  onSwitch
}: {
  /** null = no Timeline to switch to, and no saved views or search box (a holder). */
  onSwitch: ((f: ActivityFilters) => void) | null
}) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [activeViewId, setActiveViewId] = useState<number | null>(null)
  const state = useMemo(() => tableStateFromParams(searchParams), [searchParams])
  const setState = (next: ActivityTableState) => {
    const p = new URLSearchParams(searchParams)
    for (const k of TABLE_PARAM_KEYS) p.delete(k)
    for (const [k, v] of Object.entries(tableStateToParams(next))) p.set(k, v)
    // Opening or closing an entry is a step Back undoes; paging and filters replace.
    const entryMove = next.entry !== state.entry
    setSearchParams(p, { replace: !entryMove })
  }
  const setFilters = (f: ActivityFilters) =>
    setState({ ...state, filters: f as ActivityTableFilters, page: 1, entry: null })
  useActivityTableLive(state)
  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <HubToolbar
        description='Every entry as a row: sort any column, filter with the chips, open a row for everything it recorded. Bulk changes fold into one row — open it to see each record.'
        actions={
          onSwitch && (
            <ViewToggle view='table' onChange={() => onSwitch(state.filters as ActivityFilters)} />
          )
        }
      />
      <div className='flex min-h-0 flex-1 flex-col bg-slate-50 p-3 sm:p-4 dark:bg-background'>
        <ActivityTable
          state={state}
          onStateChange={setState}
          storageKey='activity-log-table'
          toolbarStart={
            onSwitch && (
              <ActivitySearchBox
                onParsed={(r) => {
                  setActiveViewId(null)
                  setFilters(r.filters)
                }}
              />
            )
          }
          toolbarEnd={
            onSwitch && (
              <SavedViewsMenu
                filters={cleanFilters(state.filters as ActivityFilters)}
                activeId={activeViewId}
                onApply={(v) => {
                  setActiveViewId(v?.id ?? null)
                  setFilters(v ? v.filters : {})
                }}
              />
            )
          }
        />
      </div>
    </div>
  )
}

/**
 * rt-fix C (admin #12): the Table view follows the activity pulse like the Timeline does —
 * administrators (the pulse room admits no one else), page 1, newest first. A burst of writes
 * is one re-read (2 s; routine reads 15 s); a hidden tab owes the re-read until it is shown.
 */
function useActivityTableLive(state: ActivityTableState) {
  const { user } = useAuth()
  const qc = useQueryClient()
  const following = !!user?.is_admin && tableFollowsPulse(state, DEFAULT_TABLE_STATE.sort)
  const owed = useRef(false)
  const reread = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      owed.current = true
      return
    }
    owed.current = false
    void qc.invalidateQueries({ queryKey: ['activity-table'], refetchType: 'active' })
  }
  const rereadSoon = useThrottledCall(reread, 2000)
  const rereadLater = useThrottledCall(reread, 15_000)
  usePulse(
    following,
    (e: PulseEvent) => {
      const verdict = pulseMatchesLog(e, state.filters as ActivityFilters)
      if (verdict === 'read') rereadLater()
      else if (verdict) rereadSoon()
    },
    user?.id
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: one listener for the page's life
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState === 'visible' && owed.current) reread()
    }
    document.addEventListener('visibilitychange', onShow)
    return () => document.removeEventListener('visibilitychange', onShow)
  }, [])
}

function ActivityTimelineView({ onSwitch }: { onSwitch: (f: ActivityFilters) => void }) {
  const navigate = useNavigate()
  // #10/#11 — one filter set, from the controls, the search box or a saved view.
  // Deep links (`/activity?collection=&item=` from a config screen's History) open filtered.
  const [searchParams, setSearchParams] = useSearchParams()
  // `?group_key=` (an entry's "See the whole burst"): one bulk action / import / flow run.
  const groupKey = searchParams.get('group_key') ?? ''
  const [filters, setFiltersState] = useState<ActivityFilters>(() => filtersFromUrl(searchParams))
  const [userLabel, setUserLabel] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<PersonCandidate[] | undefined>()
  const [searchNote, setSearchNote] = useState<string | null>(null)
  const [activeViewId, setActiveViewId] = useState<number | null>(null)
  const [page, setPage] = useState(1)
  const setFilters = (next: ActivityFilters, meta?: { userLabel?: string | null }) => {
    const clean = cleanFilters(next)
    if (clean.user !== filters.user || meta?.userLabel !== undefined) {
      setUserLabel(meta?.userLabel ?? null)
      if (clean.user !== filters.user) setCandidates(undefined)
    }
    setFiltersState(clean)
    setPage(1)
  }
  const collection = filters.collections?.length === 1 ? filters.collections[0] : ''
  const action = filters.actions?.length === 1 ? filters.actions[0] : ''
  const limit = 25

  const { data: collectionsData } = useQuery({
    queryKey: queryKeys.collections(),
    queryFn: () => api.get('/collections').then((r) => r.data.data)
  })

  const { data: actionsData } = useQuery({
    queryKey: ['activity-actions'],
    queryFn: () => api.get('/activity/actions').then((r) => r.data.data as string[])
  })

  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['activity', filters, groupKey, page],
    // Paging, search or a filter keeps the previous rows on screen, dimmed and marked busy
    // (isPlaceholderData), instead of a skeleton.
    placeholderData: keepPreviousData,
    queryFn: () =>
      api
        .get('/activity', {
          params: {
            ...activityParams(filters),
            group_key: groupKey || undefined,
            limit,
            offset: (page - 1) * limit
          }
        })
        .then((r) => r.data)
  })

  const rows: ActivityEntry[] = data?.data ?? []
  const labels = useActivityLabels(rows)

  // rt4 #15 — the first page follows new entries as they are written (administrators: the
  // activity pulse room). One re-read per 2 s at most for writes, 15 s for record views; never
  // while the person has scrolled down or has the pointer over the list — then the new entries
  // wait behind a quiet "N newer" line and land when they come back to the top.
  const { user } = useAuth()
  const qc = useQueryClient()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const hoverRef = useRef(false)
  const [waiting, setWaiting] = useState(0)
  // The newest id before a live re-read, for the filters it was taken under.
  const [freshFrom, setFreshFrom] = useState<{ id: number; key: string } | null>(null)
  const liveKey = JSON.stringify([filters, groupKey])
  const following = page === 1 && !!user?.is_admin
  const topId = rows[0]?.id ?? null
  const reread = () => {
    setFreshFrom(typeof topId === 'number' ? { id: topId, key: liveKey } : null)
    setWaiting(0)
    void qc.invalidateQueries({ queryKey: ['activity', filters, groupKey, page] })
  }
  const canApply = () => !hoverRef.current && (scrollRef.current?.scrollTop ?? 0) < 24
  const rereadSoon = useThrottledCall(() => (canApply() ? reread() : undefined), 2000)
  const rereadLater = useThrottledCall(() => (canApply() ? reread() : undefined), 15_000)
  usePulse(
    following,
    (e: PulseEvent) => {
      const verdict = pulseMatchesLog(e, filters, groupKey)
      if (!verdict) return
      if (!canApply()) {
        setWaiting((n) => n + 1)
        return
      }
      if (verdict === 'read') rereadLater()
      else rereadSoon()
    },
    user?.id
  )
  const applyWaiting = () => {
    if (waiting > 0 && canApply()) reread()
  }
  const fresh = (e: { id?: unknown }) =>
    freshFrom?.key === liveKey && typeof e.id === 'number' && e.id > freshFrom.id
  const total: number = data?.total ?? 0
  const totalPages = Math.ceil(total / limit)

  const changeFilter = (key: 'collections' | 'actions') => (v: string) =>
    setFilters({ ...filters, [key]: v === '__all__' ? [] : [v] })
  const windowFrom: string | null = data?.window_from ?? null

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <HubToolbar
        description='Everything that happened, newest first, in plain sentences. Bulk changes, imports and automations fold into one line — open it to see each record. Open an entry for its full detail.'
        actions={
          <>
            <ViewToggle view='timeline' onChange={() => onSwitch(filters)} />
            <ActivitySearchBox
              onParsed={(r) => {
                setActiveViewId(null)
                setFilters(r.filters, { userLabel: r.user_label ?? null })
                setCandidates(r.person_candidates)
                setSearchNote(
                  r.note ??
                    (r.unmatched_person
                      ? `No one named “${r.unmatched_person}” — searching the words.`
                      : null)
                )
              }}
            />
            <Select value={collection || '__all__'} onValueChange={changeFilter('collections')}>
              <SelectTrigger className='h-8 w-52 text-[12px]' aria-label='Collection'>
                <SelectValue placeholder='All Collections' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='__all__'>All Collections</SelectItem>
                {(collectionsData ?? []).map(
                  (c: { collection: string; display_name: string | null }) => (
                    <SelectItem key={c.collection} value={c.collection}>
                      {c.display_name ?? c.collection}
                    </SelectItem>
                  )
                )}
              </SelectContent>
            </Select>

            <Select value={action || '__all__'} onValueChange={changeFilter('actions')}>
              <SelectTrigger className='h-8 w-40 text-[12px]' aria-label='Action'>
                <SelectValue placeholder='All Actions' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='__all__'>All Actions</SelectItem>
                {(actionsData ?? []).map((a) => (
                  <SelectItem key={a} value={a}>
                    {readableTitle(a) || a}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <SavedViewsMenu
              filters={filters}
              activeId={activeViewId}
              onApply={(v) => {
                setActiveViewId(v?.id ?? null)
                setSearchNote(null)
                setFilters(v ? v.filters : {})
              }}
            />
          </>
        }
      >
        <div className='mt-2 empty:hidden'>
          <ActivityFilterChips
            filters={filters}
            onChange={(next, meta) => {
              setSearchNote(null)
              setFilters(next, meta)
            }}
            userLabel={userLabel}
            candidates={candidates}
            collectionLabel={(c) => collectionLabel(c, collectionsData ?? [])}
            note={
              searchNote ??
              (windowFrom ? `Text search reads back to ${formatDate(windowFrom)}.` : null)
            }
          />
        </div>
      </HubToolbar>

      <div
        ref={scrollRef}
        onScroll={applyWaiting}
        className='flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'
      >
        {groupKey && (
          <div className='mb-3 flex items-center gap-2 text-[12.5px] text-slate-600 dark:text-slate-300'>
            <span>Showing every entry of one bulk change, import or automation run.</span>
            <Button
              variant='outline'
              size='sm'
              className='h-7'
              onClick={() => {
                const next = new URLSearchParams(searchParams)
                next.delete('group_key')
                setSearchParams(next, { replace: true })
                setPage(1)
              }}
            >
              Show all activity
            </Button>
          </div>
        )}
        <Card
          onMouseEnter={() => {
            hoverRef.current = true
          }}
          onMouseLeave={() => {
            hoverRef.current = false
            applyWaiting()
          }}
        >
          {following && waiting > 0 && (
            <button
              type='button'
              onClick={() => {
                scrollRef.current?.scrollTo({ top: 0 })
                hoverRef.current = false
                reread()
              }}
              className='sticky -top-4 z-10 flex w-full items-center justify-center gap-1.5 rounded-t-lg border-b border-slate-100 bg-card py-2 text-[12px] font-medium text-nvr-cyan shadow-sm transition-colors hover:bg-nvr-cyan/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan motion-safe:animate-[nvr-fade-in_240ms_ease-out_backwards] sm:-top-6 dark:border-border dark:hover:bg-nvr-cyan/15'
            >
              <ArrowUp className='h-3.5 w-3.5' aria-hidden />
              {waiting === 1 ? 'Show 1 newer entry' : `Show ${formatNumber(waiting)} newer entries`}
            </button>
          )}
          {isLoading ? (
            <div className='p-6 space-y-3'>
              {[...Array(8)].map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: skeleton
                <Skeleton key={i} className='h-10 w-full' />
              ))}
            </div>
          ) : (
            <>
              <div
                data-stale={isPlaceholderData ? '' : undefined}
                aria-busy={isPlaceholderData || undefined}
                className={cn('transition-opacity', isPlaceholderData && 'opacity-60')}
              >
                <ActivityFeed
                  className='px-2 py-1'
                  entries={rows}
                  labels={labels}
                  isFresh={following ? fresh : undefined}
                  onOpen={(e) => e.id != null && navigate(`/activity/${e.id}`)}
                  actionsFor={(g) =>
                    g.entries[0]?.id != null ? <UndoButton activityId={g.entries[0].id} /> : null
                  }
                  empty={
                    <p className='py-12 text-center text-sm text-muted-foreground'>
                      {Object.keys(filters).length || groupKey
                        ? 'Nothing matches these filters.'
                        : 'No activity recorded yet.'}
                    </p>
                  }
                />
              </div>

              {total > 0 && (
                <div className='flex items-center justify-between px-4 py-3 border-t dark:border-border'>
                  <p className='text-sm text-muted-foreground'>{formatNumber(total)} events</p>
                  <div className='flex items-center gap-2'>
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={page <= 1}
                      onClick={() => setPage((p) => p - 1)}
                    >
                      Previous
                    </Button>
                    <span className='text-sm text-muted-foreground'>
                      Page {page} of {totalPages}
                    </span>
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={page >= totalPages}
                      onClick={() => setPage((p) => p + 1)}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  )
}
