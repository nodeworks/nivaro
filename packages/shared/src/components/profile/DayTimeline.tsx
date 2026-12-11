import { useQuery } from '@tanstack/react-query'
import { CalendarClock, ChevronLeft, ChevronRight, Crosshair, X } from 'lucide-react'
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useItemNavigation, useNavigation, useNivaroClient } from '../../context'
import { get } from '../../lib/commands'
import { cn } from '../../lib/utils'
import { SkeletonBar } from '../Skeletons'
import {
  activeSpan,
  binRequests,
  isSafeAdminPath,
  localDateKey,
  localDayOffset,
  MINUTE_MS,
  type MinuteCount,
  packRows,
  pct,
  type RequestBin,
  recordingAt,
  segmentBox,
  shiftDate,
  type TimeView
} from './dayTimelineLayout'
import {
  activityBands,
  atOn,
  type Band,
  bandTotals,
  clusterPoints,
  type DayEvent,
  eventsAt,
  fmtSpan,
  fmtTick,
  foldEdits,
  hhmm,
  LANE_LABEL,
  type LaneKey,
  POINT_LANES,
  type RecordRef,
  readDayLink,
  recordKey,
  timeTicks,
  writeDayLink
} from './dayTimelineModel'
import { fmtClock, type JourneyLabel } from './journey-view'
import { fetchJourneyDays, fmtDuration, pageLabel } from './PersonActivity'
import { EmptyLine, SectionCard } from './primitives'

// ─── One day of one person (#1367, built out 2026-12-10) ─────────────────────
//
// The Activity tab's Day view: recordings, pages, requests per minute, moves, edits, comments,
// downloads, queries, refused writes and tasks for one date on one horizontal timeline, in the
// viewer's own hours. A crosshair reads every lane at the pointer's minute; drag to zoom; a
// record can be put in focus; the event list under the chart follows the visible range. The
// Week view shows seven days as an hour grid. Every mark opens its own thing. Administrators
// only (GET /journeys/day/:id is requireAdmin), and the API logs each read.

interface DayRecording {
  id: string
  app: string | null
  start: string
  end: string
  live: boolean
}
interface DayPage {
  path: string
  session_id: string
  start: string
  end: string
  duration_seconds: number | null
  /** #1391 — 'admin' or the portal's app label. */
  app?: string
  /** The place in words, as the viewer may read it (absent on an older API). */
  label?: JourneyLabel
}
interface DayTransition {
  id: number
  at: string
  collection: string
  item: string
  from: string | null
  to: string | null
  label: string | null
  /** The request chain the move ran in: its own side-effect writes share it. */
  chain?: string | null
  origin?: string | null
}
interface DayTask {
  id: number
  at: string
  kind: 'created' | 'completed'
  title: string
  collection: string | null
  item: string | null
}
interface DayEdit {
  id: number
  at: string
  action: 'create' | 'update' | 'delete'
  collection: string
  item: string | null
  group: string | null
  chain: string | null
  origin: string | null
}
interface DayComment {
  id: number
  at: string
  collection: string
  item: string
  field: string | null
  text: string
}
interface DayDownload {
  id: number
  at: string
  collection: string | null
  item: string | null
  name: string | null
  file: string | null
}
interface DayQuery {
  id: number
  at: string
  query: string
  name: string | null
}
interface DayBlocked {
  at: string
  method: string
  path: string
  status: number
  reason: string | null
  collection: string | null
}
interface PersonDay {
  date: string
  tz_offset: number
  day_start: string
  day_end: string
  /** null = that lane's source is unavailable on this instance; absent = an older API. */
  recordings: DayRecording[] | null
  pages: DayPage[] | null
  requests: MinuteCount[] | null
  transitions: DayTransition[] | null
  tasks: DayTask[] | null
  edits?: DayEdit[] | null
  comments?: DayComment[] | null
  downloads?: DayDownload[] | null
  queries?: DayQuery[] | null
  blocked?: DayBlocked[] | null
  /** Record and collection names, read as the viewer. */
  labels?: {
    records?: Record<string, string | null>
    collections?: Record<string, { singular?: string | null; plural?: string | null } | string>
  }
  /** #1388 — the day's worst frustration score (0–100); null/absent when none was scored. */
  frustration?: {
    score: number
    sessions: number
    worst: {
      top_route: string | null
      recording_id: string | null
      session_start: string | null
      components: { counts?: Record<string, number> }
    }
  } | null
  capped: string[]
}
interface WeekDay {
  date: string
  hours: number[]
  /** Actions, moves and page visits per hour (older APIs leave it out). */
  activity?: number[]
  requests: number
  actions?: number
  moves: number
  pages: number
}

const ROW_H = 10
const ROW_GAP = 3
const LANE_PAD = 6
const REQUEST_LANE_H = 34
const POINT_LANE_H = 20
/** Overlapping recordings / page visits stack at most this deep; deeper ones share the last
 *  row (a service account with 40 tabs open would otherwise push every other lane off screen). */
const MAX_SEG_ROWS = 4
const STATUS_LANE_H = 10
const LABEL_W = 112
const LABEL_W_COMPACT = 92
/** The track never draws narrower than this; a phone scrolls it sideways. */
const TRACK_MIN_W = 640
/** Marks closer than this many pixels merge into one counted cluster. */
const CLUSTER_PX = 9
const CLUSTER_PX_COMPACT = 18
/** A drag shorter than this is a click. */
const DRAG_PX = 5
/** The narrowest zoom. */
const MIN_ZOOM_MS = 10 * MINUTE_MS
const LIST_PAGE = 200

const fmtTime = (t: number | string) => fmtClock(new Date(t).toISOString())
/** "Nov 11" for a YYYY-MM-DD key, in the viewer's calendar. */
const shortDay = (date: string) => {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}
/** "Wed, Dec 10". */
const weekdayDay = (date: string) => {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  })
}
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`
const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

function fmtZone(tzOffset: number): string {
  const east = -tzOffset
  const a = Math.abs(east)
  return `UTC${east < 0 ? '−' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`
}

const FRUSTRATION_LABELS: Record<string, string> = {
  rage_clicks: 'rage click',
  dead_clicks: 'dead click',
  client_errors: 'client error',
  loops: 'back-and-forth',
  slow_actions: 'slow call',
  abandoned_forms: 'abandoned form'
}

/** #1388 — the day's frustration score; links to the worst session's replay when one exists. */
function FrustrationChip({
  f,
  href,
  onGo
}: {
  f: NonNullable<PersonDay['frustration']>
  href: string | null
  onGo: (href: string) => void
}) {
  const why = Object.entries(f.worst.components.counts ?? {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => plural(n, FRUSTRATION_LABELS[k] ?? k))
    .join(', ')
  const title = `Frustration ${f.score}/100 — worst of ${plural(f.sessions, 'session')}${
    f.worst.top_route ? ` (mostly ${f.worst.top_route})` : ''
  }${why ? `: ${why}` : ''}${href ? '. Click to watch it.' : ''}`
  const cls = cn(
    'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] tabular-nums',
    f.score >= 50
      ? 'border-rose-300 text-rose-700 dark:border-rose-500/50 dark:text-rose-300'
      : 'border-slate-200 text-slate-600 dark:border-border dark:text-slate-300'
  )
  return href ? (
    <a
      href={href}
      data-tip={title}
      aria-label={title}
      data-day-frustration={f.score}
      className={cls}
      onClick={routed(() => onGo(href))}
    >
      Frustration {f.score}
    </a>
  ) : (
    <span data-tip={title} data-day-frustration={f.score} className={cls}>
      Frustration {f.score}
      <span className='sr-only'>. {title}</span>
    </span>
  )
}

/** Keeps a plain click inside the host router; ⌘/Ctrl-click opens a new tab. */
function routed(go: () => void) {
  return (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    go()
  }
}

/** Width of an element, kept current (falls back where ResizeObserver is missing). */
/** A refused request's path may hold a malformed escape: no record rather than a crash. */
function safeDecode(seg: string): string | null {
  try {
    return decodeURIComponent(seg)
  } catch {
    return null
  }
}

/** A touch-first device (no hover, no Shift): the hints say tap, not drag. */
function useCoarsePointer(): boolean {
  const [coarse] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches
  )
  return coarse
}

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    setW(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

// ─── Lane looks ──────────────────────────────────────────────────────────────

/** One look per point lane: a shape and a colour, readable in light and dark. */
const MARK: Record<string, string> = {
  transitions: 'rounded-full bg-emerald-500 dark:bg-emerald-400',
  edits: 'rounded-full bg-slate-500 dark:bg-slate-300',
  comments: 'rounded-[2px] bg-indigo-500 dark:bg-indigo-300',
  downloads: 'rounded-[1px] bg-sky-600 dark:bg-sky-300',
  queries: 'rotate-45 rounded-[1px] bg-slate-400 dark:bg-slate-400',
  blocked: 'rounded-full bg-red-500 dark:bg-red-400',
  tasks: 'rotate-45 rounded-[1px] bg-amber-500'
}
const CLUSTER: Record<string, string> = {
  transitions: 'bg-emerald-600 text-[#fff] dark:bg-emerald-400 dark:text-emerald-950',
  edits: 'bg-slate-600 text-[#fff] dark:bg-slate-300 dark:text-[#0f172a]',
  comments: 'bg-indigo-600 text-[#fff] dark:bg-indigo-300 dark:text-indigo-950',
  downloads: 'bg-sky-700 text-[#fff] dark:bg-sky-300 dark:text-sky-950',
  queries: 'bg-slate-500 text-[#fff] dark:bg-slate-400 dark:text-[#0f172a]',
  blocked: 'bg-red-600 text-[#fff] dark:bg-red-400 dark:text-red-950',
  tasks: 'bg-amber-600 text-[#fff] dark:bg-amber-400 dark:text-amber-950'
}
/** A count bubble keeps its lane's shape (round for moves / edits / blocked, square for the
 *  rest), so lanes never differ by hue alone. */
const CLUSTER_SHAPE: Record<string, string> = {
  transitions: 'rounded-full',
  edits: 'rounded-full',
  blocked: 'rounded-full',
  comments: 'rounded-[3px]',
  downloads: 'rounded-[3px]',
  queries: 'rounded-[3px]',
  tasks: 'rounded-[3px]'
}
const DOT: Record<LaneKey, string> = {
  recordings: 'bg-violet-400 dark:bg-violet-400',
  pages: 'bg-nvr-cyan',
  requests: 'bg-slate-400',
  transitions: 'bg-emerald-500 dark:bg-emerald-400',
  edits: 'bg-slate-500 dark:bg-slate-300',
  comments: 'bg-indigo-500 dark:bg-indigo-300',
  downloads: 'bg-sky-600 dark:bg-sky-300',
  queries: 'bg-slate-400',
  blocked: 'bg-red-500 dark:bg-red-400',
  tasks: 'bg-amber-500'
}

// ─── The card ────────────────────────────────────────────────────────────────

export function DayTimelineCard({ userId, initialDate }: { userId: string; initialDate?: string }) {
  const coarse = useCoarsePointer()
  const client = useNivaroClient()
  const nav = useNavigation()
  const { urlFor, open } = useItemNavigation()
  const today = localDateKey(new Date())
  // ?day=&at= opens a shared link on its day and minute.
  const link = useMemo(
    () =>
      typeof window === 'undefined'
        ? { date: null, at: null }
        : readDayLink(window.location.search),
    []
  )
  const [date, setDate] = useState(initialDate ?? link.date ?? today)
  const [mode, setMode] = useState<'day' | 'week'>('day')
  const [wholeDay, setWholeDay] = useState(false)
  const [zoom, setZoom] = useState<TimeView | null>(() => {
    if (!link.at) return null
    const t = atOn(initialDate ?? link.date ?? today, link.at)
    return { start: t - 30 * MINUTE_MS, end: t + 30 * MINUTE_MS }
  })
  const [focus, setFocus] = useState<RecordRef | null>(null)
  // #1391 — null = pages from every front end.
  const [app, setApp] = useState<string | null>(null)
  const tzOffset = localDayOffset(date)

  const changeDate = useCallback((d: string) => {
    setDate(d)
    setZoom(null)
    setFocus(null)
  }, [])

  // Same key and source as the Pages visited card's chips — one fetch for both.
  const { data: dayData } = useQuery({
    queryKey: ['nvr-journey-days', userId, null],
    queryFn: () => fetchJourneyDays(client, userId, null)
  })
  const days = dayData?.days ?? []
  const apps = dayData?.apps ?? []
  // Each fetch is an audited read, so no refetch on focus: a day is read when
  // it is opened, or when the reader asks again.
  const { data, isLoading, isError } = useQuery<PersonDay>({
    queryKey: ['nvr-person-day', userId, date, tzOffset, app],
    queryFn: () =>
      client
        .request<{ data: PersonDay }>(
          get(`/journeys/day/${userId}`, {
            date,
            tz_offset: tzOffset,
            ...(app ? { app } : {})
          })
        )
        .then((r) => r.data),
    enabled: mode === 'day',
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false
  })

  // The link follows the view: the day, and the zoom's middle minute.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.replaceState) return
    const at = zoom ? hhmm((zoom.start + zoom.end) / 2) : null
    const next = writeDayLink(window.location.search, date, at)
    if (next === window.location.search) return
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${next}${window.location.hash}`
    )
  }, [date, zoom])

  const adminHref = useCallback(
    (path: string) => (nav.consoleUrl ? nav.consoleUrl(path) : path),
    [nav]
  )
  const replayHref = useCallback(
    (id: string, offsetMs?: number) =>
      adminHref(
        `/session-replays?recording=${encodeURIComponent(id)}${
          offsetMs != null ? `&t=${Math.round(offsetMs)}` : ''
        }`
      ),
    [adminHref]
  )

  const model = useMemo(
    () => (data ? buildDay(data, { wholeDay, zoom, replayHref, adminHref }) : null),
    [data, wholeDay, zoom, replayHref, adminHref]
  )

  const goEvent = useCallback(
    (e: DayEvent) => {
      if (e.record) open({ collection: e.record.collection, itemId: e.record.item })
      else if (e.href) nav.navigate(e.href)
    },
    [open, nav]
  )
  const hrefOf = useCallback(
    (e: DayEvent) =>
      e.record
        ? urlFor({ collection: e.record.collection, itemId: e.record.item })
        : (e.href ?? null),
    [urlFor]
  )

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return
    const step = mode === 'week' ? 7 : 1
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      changeDate(shiftDate(date, -step))
    } else if (e.key === 'ArrowRight' && date < today) {
      e.preventDefault()
      const next = shiftDate(date, step)
      changeDate(next > today ? today : next)
    } else if (e.key === 'Escape' && (zoom || focus)) {
      e.preventDefault()
      if (focus) setFocus(null)
      else setZoom(null)
    }
  }

  const dateControls = (
    <div className='flex items-center gap-2'>
      <fieldset
        aria-label='View'
        className='m-0 inline-flex h-7 min-w-0 items-center rounded-md border border-slate-200 p-0.5 dark:border-border'
      >
        {(['day', 'week'] as const).map((m) => (
          <button
            key={m}
            type='button'
            aria-pressed={mode === m}
            data-day-mode={m}
            onClick={() => setMode(m)}
            className={cn(
              'h-full rounded-[5px] px-2 text-[11.5px] font-medium',
              mode === m
                ? 'bg-slate-100 text-slate-900 dark:bg-muted dark:text-slate-100'
                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
            )}
          >
            {m === 'day' ? 'Day' : 'Week'}
          </button>
        ))}
      </fieldset>
      <div className='flex items-center gap-1'>
        <button
          type='button'
          aria-label={mode === 'week' ? 'Previous week' : 'Previous day'}
          onClick={() => changeDate(shiftDate(date, mode === 'week' ? -7 : -1))}
          className='inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-50 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-muted'
        >
          <ChevronLeft className='h-3.5 w-3.5' />
        </button>
        <input
          type='date'
          aria-label='Day'
          value={date}
          max={today}
          onChange={(e) => e.target.value && changeDate(e.target.value)}
          className='h-7 rounded-md border border-slate-200 bg-white px-1.5 text-[11.5px] text-slate-700 tabular-nums dark:border-border dark:bg-card dark:text-slate-200 dark:[color-scheme:dark]'
        />
        <button
          type='button'
          aria-label={mode === 'week' ? 'Next week' : 'Next day'}
          disabled={date >= today}
          onClick={() => {
            const next = shiftDate(date, mode === 'week' ? 7 : 1)
            changeDate(next > today ? today : next)
          }}
          className='inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-50 hover:text-slate-800 disabled:opacity-30 dark:text-slate-400 dark:hover:bg-muted'
        >
          <ChevronRight className='h-3.5 w-3.5' />
        </button>
      </div>
    </div>
  )

  return (
    <SectionCard
      icon={<CalendarClock className='h-4 w-4' />}
      title={mode === 'week' ? 'One week' : 'One day'}
      hint={
        mode === 'week'
          ? 'Seven days by the hour, in your time. Pick an hour to open it.'
          : 'Everything they did on one timeline, in your time'
      }
      testId='day-timeline'
      actions={dateControls}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a focusable region for ← → and Esc, not a form group */}
      <div
        role='group'
        aria-label={mode === 'week' ? 'Week by the hour' : 'Day timeline'}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the card takes ← → and Esc
        tabIndex={0}
        onKeyDown={onKey}
        className='-m-1 rounded-md p-1 outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60'
      >
        {mode === 'week' ? (
          <WeekView
            userId={userId}
            endDate={date}
            onOpen={(d, hour) => {
              setMode('day')
              setDate(d)
              setFocus(null)
              if (hour != null) {
                const t = atOn(d, `${String(hour).padStart(2, '0')}:00`)
                setZoom({ start: t, end: t + 60 * MINUTE_MS })
              } else setZoom(null)
            }}
          />
        ) : (
          <>
            {(apps.length > 1 || (apps.length === 1 && apps[0] !== 'admin')) && (
              <div className='mb-2 flex flex-wrap items-center gap-1.5' data-day-apps>
                {[null, ...apps].map((a) => (
                  <button
                    key={a ?? '__all'}
                    type='button'
                    aria-pressed={app === a}
                    data-day-app-filter={a ?? 'all'}
                    onClick={() => setApp(a)}
                    className={cn(
                      'rounded-md border px-2 py-0.5 text-[11px]',
                      app === a
                        ? 'border-nvr-cyan bg-accent text-nvr-navy dark:text-nvr-cyan'
                        : 'border-slate-200 text-slate-500 hover:text-slate-800 dark:border-border dark:text-slate-400 dark:hover:text-slate-200'
                    )}
                  >
                    {a ?? 'All apps'}
                  </button>
                ))}
              </div>
            )}
            {days.length > 0 && (
              <div className='mb-3 flex flex-wrap gap-1.5' data-day-chips>
                {days.slice(0, 14).map((d) => (
                  <button
                    key={d.date}
                    type='button'
                    aria-pressed={date === d.date}
                    onClick={() => changeDate(d.date)}
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-[11px] tabular-nums',
                      date === d.date
                        ? 'border-nvr-cyan bg-accent text-nvr-navy dark:text-nvr-cyan'
                        : 'border-slate-200 text-slate-500 hover:text-slate-800 dark:border-border dark:text-slate-400 dark:hover:text-slate-200'
                    )}
                    data-tip={`${plural(d.steps, 'page view')}`}
                  >
                    {d.date === today ? 'Today' : shortDay(d.date)}
                  </button>
                ))}
              </div>
            )}

            {isLoading ? (
              <TimelineSkeleton />
            ) : isError || !data || !model ? (
              <EmptyLine>This day could not be loaded.</EmptyLine>
            ) : model.empty ? (
              <EmptyLine>Nothing recorded {date === today ? 'today' : `on ${date}`}.</EmptyLine>
            ) : (
              <div data-day-timeline={data.date}>
                <div className='mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5'>
                  <p
                    className='text-[11.5px] tabular-nums text-slate-500 dark:text-slate-400'
                    data-day-summary
                  >
                    {model.summary.join(' · ')}
                  </p>
                  {model.worked && (
                    <p
                      className='text-[11.5px] tabular-nums text-slate-600 dark:text-slate-300'
                      data-day-worked
                      data-tip='Read from their own actions and the pages they had open, not a clock'
                    >
                      Active ~{fmtSpan(model.worked.active)}
                      {model.worked.idle > 0 && (
                        <span className='text-slate-400'> · idle {fmtSpan(model.worked.idle)}</span>
                      )}
                    </p>
                  )}
                  {data.frustration && (
                    <FrustrationChip
                      f={data.frustration}
                      href={
                        data.frustration.worst.recording_id
                          ? replayHref(data.frustration.worst.recording_id)
                          : null
                      }
                      onGo={(href) => nav.navigate(href)}
                    />
                  )}
                  <div className='ml-auto flex items-center gap-1.5'>
                    {zoom && (
                      <button
                        type='button'
                        data-day-zoom
                        onClick={() => setZoom(null)}
                        className='inline-flex h-6 items-center gap-1 rounded-md border border-nvr-cyan/50 bg-accent px-2 text-[11px] tabular-nums text-nvr-navy dark:text-nvr-cyan'
                      >
                        {fmtTime(zoom.start)}–{fmtTime(zoom.end)}
                        <X className='h-3 w-3' aria-label='Show the whole range' />
                      </button>
                    )}
                    {focus && (
                      <button
                        type='button'
                        data-day-focus
                        onClick={() => setFocus(null)}
                        className='inline-flex h-6 max-w-[260px] items-center gap-1 rounded-md border border-nvr-cyan/50 bg-accent px-2 text-[11px] text-nvr-navy dark:text-nvr-cyan'
                      >
                        <Crosshair className='h-3 w-3 shrink-0' />
                        <span className='truncate'>{model.recordName(focus)}</span>
                        <X className='h-3 w-3 shrink-0' aria-label='Stop focusing' />
                      </button>
                    )}
                    {!zoom && (
                      <button
                        type='button'
                        aria-pressed={wholeDay}
                        onClick={() => setWholeDay((w) => !w)}
                        className='inline-flex h-6 items-center rounded-md border border-slate-200 px-2 text-[11px] text-slate-600 hover:bg-slate-50 dark:border-border dark:text-slate-300 dark:hover:bg-muted'
                      >
                        {wholeDay ? 'Active hours' : 'Whole day'}
                      </button>
                    )}
                  </div>
                </div>

                <DayTrack
                  model={model}
                  focus={focus}
                  onZoom={setZoom}
                  onFocus={setFocus}
                  onGo={goEvent}
                  hrefOf={hrefOf}
                  recordings={data.recordings ?? []}
                  replayHref={replayHref}
                  onNavigate={(href) => nav.navigate(href)}
                />

                <p className='mt-2 text-[10.5px] text-slate-400'>
                  Times in your zone ({fmtZone(data.tz_offset)}).{' '}
                  {coarse
                    ? 'Tap the chart to read that minute, tap a number to zoom in, × to zoom out, Follow in the list to fade the rest.'
                    : 'Drag across the chart to zoom, double-click to zoom out, Shift-click a mark to follow its record, ← → for the day before or after.'}{' '}
                  Opening a day is recorded in the activity log.
                  {data.capped.length > 0 &&
                    ` Some lanes show only their first entries (${data.capped.join(', ')}).`}
                </p>

                <EventList
                  model={model}
                  focus={focus}
                  onFocus={setFocus}
                  onGo={goEvent}
                  hrefOf={hrefOf}
                />
              </div>
            )}
          </>
        )}
      </div>
    </SectionCard>
  )
}

function TimelineSkeleton() {
  return (
    <div role='status' className='space-y-2.5' aria-busy='true' aria-label='Loading'>
      <SkeletonBar width={260} />
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className='flex items-center gap-3'>
          <SkeletonBar width={72} />
          <SkeletonBar className='h-3.5 flex-1' />
        </div>
      ))}
    </div>
  )
}

// ─── Building the day ────────────────────────────────────────────────────────

type DayModel = ReturnType<typeof buildDay>

function buildDay(
  d: PersonDay,
  opts: {
    wholeDay: boolean
    zoom: TimeView | null
    replayHref: (id: string, offsetMs?: number) => string | null
    adminHref: (path: string) => string | null
  }
) {
  const dayStart = Date.parse(d.day_start)
  const day: TimeView = { start: dayStart, end: Date.parse(d.day_end) }
  const ms = (iso: string) => Date.parse(iso)

  const collNoun = (c: string) => {
    const n = d.labels?.collections?.[c]
    if (typeof n === 'string') return n
    return n?.singular || (n?.plural ? n.plural.replace(/s$/, '') : null) || titleCase(c)
  }
  const recordName = (r: RecordRef) => {
    const l = d.labels?.records?.[recordKey(r)]
    return l ? `${collNoun(r.collection)} ${l}` : `${collNoun(r.collection)} #${r.item}`
  }

  const events: DayEvent[] = []

  for (const r of d.recordings ?? [])
    events.push({
      id: `rec-${r.id}`,
      lane: 'recordings',
      start: ms(r.start),
      end: ms(r.end),
      title: `Recording${r.app ? ` · ${r.app}` : ''}`,
      detail: r.live
        ? 'Live now'
        : `${fmtTime(r.start)}–${fmtTime(r.end)} · ${fmtSpan(ms(r.end) - ms(r.start))}`,
      href: opts.replayHref(r.id)
    })

  for (const p of d.pages ?? []) {
    // A readable record opens in this app; another admin page through the console map; a portal
    // page that is not a record is shown, not linked.
    const portal = (p.app ?? 'admin') !== 'admin'
    const rec = p.label?.record
    const place = p.label
      ? p.label.section && p.label.kind === 'page'
        ? `${p.label.section} › ${p.label.title}`
        : p.label.title
      : pageLabel(p.path)
    events.push({
      id: `page-${p.session_id}-${p.start}-${p.path}`,
      lane: 'pages',
      start: ms(p.start),
      end: ms(p.end),
      title: `${portal ? `${p.app} · ` : ''}${place}${p.label?.detail ? ` (${p.label.detail})` : ''}`,
      detail:
        p.duration_seconds != null ? `On the page ${fmtDuration(p.duration_seconds)}` : undefined,
      ...(rec
        ? { record: { collection: rec.collection, item: String(rec.id) } }
        : {
            href:
              !portal && p.label?.kind !== 'record' && isSafeAdminPath(p.path)
                ? opts.adminHref(p.path)
                : null
          })
    })
  }

  const moves = d.transitions ?? []
  const moveChains = new Set(moves.map((t) => t.chain).filter((c): c is string => !!c))
  const { edits, perChain } = foldEdits(d.edits ?? [], moveChains)

  for (const t of moves) {
    const carried = t.chain ? (perChain.get(t.chain) ?? 0) : 0
    const rec = { collection: t.collection, item: t.item }
    events.push({
      id: `move-${t.id}`,
      lane: 'transitions',
      start: ms(t.at),
      end: ms(t.at),
      title: `${t.label ?? 'Moved'}${t.from || t.to ? ` (${t.from ?? '—'} → ${t.to ?? '—'})` : ''}`,
      detail: `${recordName(rec)}${carried ? ` · ${plural(carried, 'automatic change')}` : ''}`,
      record: rec,
      tone: 'good',
      folded: carried
    })
  }

  const VERB = { create: 'Created', update: 'Edited', delete: 'Deleted' } as const
  for (const e of edits) {
    const rec = e.item ? { collection: e.collection, item: e.item } : undefined
    events.push({
      id: `edit-${e.id}`,
      lane: 'edits',
      start: ms(e.at),
      end: ms(e.at),
      title: `${VERB[e.action]} ${rec ? recordName(rec) : collNoun(e.collection)}`,
      detail: e.folded ? `With ${plural(e.folded, 'other change')} in the same run` : undefined,
      record: rec,
      tone: e.action === 'delete' ? 'warn' : undefined,
      folded: e.folded
    })
  }

  for (const c of d.comments ?? []) {
    const rec = { collection: c.collection, item: c.item }
    events.push({
      id: `comment-${c.id}`,
      lane: 'comments',
      start: ms(c.at),
      end: ms(c.at),
      title: `Commented on ${recordName(rec)}`,
      detail: c.text ? `“${c.text}”` : undefined,
      record: rec
    })
  }

  for (const f of d.downloads ?? []) {
    const rec = f.collection && f.item ? { collection: f.collection, item: f.item } : undefined
    events.push({
      id: `dl-${f.id}`,
      lane: 'downloads',
      start: ms(f.at),
      end: ms(f.at),
      title: `Downloaded ${f.name ?? 'a file'}`,
      detail: rec ? `From ${recordName(rec)}` : undefined,
      record: rec
    })
  }

  for (const q of d.queries ?? [])
    events.push({
      id: `query-${q.id}`,
      lane: 'queries',
      start: ms(q.at),
      end: ms(q.at),
      title: `Ran ${q.name ? `“${q.name}”` : `query #${q.query}`}`,
      href: /^\d+$/.test(q.query) ? opts.adminHref(`/custom-queries/${q.query}`) : null
    })

  for (const [i, b] of (d.blocked ?? []).entries()) {
    const m = /\/items\/([A-Za-z_][\w]*)\/([^/?]+)/.exec(b.path)
    const item = m ? safeDecode(m[2]) : null
    const rec = m && item != null ? { collection: m[1], item } : undefined
    events.push({
      id: `blocked-${i}-${b.at}`,
      lane: 'blocked',
      start: ms(b.at),
      end: ms(b.at),
      title: b.reason ? `Refused: ${b.reason}` : `Refused (${b.status})`,
      detail: rec ? recordName(rec) : `${b.method} ${b.path}`,
      record: rec,
      tone: 'bad'
    })
  }

  for (const t of d.tasks ?? []) {
    const rec = t.collection && t.item ? { collection: t.collection, item: t.item } : undefined
    events.push({
      id: `task-${t.kind}-${t.id}`,
      lane: 'tasks',
      start: ms(t.at),
      end: ms(t.at),
      title: `Task ${t.kind}: ${t.title}`,
      detail: rec ? recordName(rec) : undefined,
      record: rec,
      href: rec ? undefined : opts.adminHref('/tasks')
    })
  }

  const reqs = d.requests ?? []
  const times = [
    ...events.flatMap((e) => (e.end > e.start ? [e.start, e.end - 1] : [e.start])),
    ...reqs.map((m) => ms(m.minute))
  ]
  const base = opts.wholeDay ? day : activeSpan(times, day)
  const view: TimeView = opts.zoom
    ? {
        start: Math.max(day.start, opts.zoom.start),
        end: Math.min(day.end, Math.max(opts.zoom.end, opts.zoom.start + MIN_ZOOM_MS))
      }
    : base
  const span = view.end - view.start

  const spanRows = (lane: LaneKey) => {
    const list = events.filter((e) => e.lane === lane)
    const pack = packRows(list.map((e) => ({ start: e.start, end: e.end })))
    return {
      count: Math.min(pack.count, MAX_SEG_ROWS),
      items: list.flatMap((e, i) => {
        const box = segmentBox(e.start, e.end, view)
        return box ? [{ e, box, row: Math.min(pack.rows[i], MAX_SEG_ROWS - 1) }] : []
      })
    }
  }
  const recRows = spanRows('recordings')
  const pageRows = spanRows('pages')

  const { bins, binMinutes } = binRequests(reqs, view)
  const requestMax = Math.max(1, ...bins.map((b) => b.count))
  const reqTotal = reqs.reduce((n, m) => n + m.count, 0)
  const errTotal = reqs.reduce((n, m) => n + m.errors, 0)

  const rowsH = (rows: number) =>
    LANE_PAD + Math.max(1, rows) * ROW_H + (Math.max(1, rows) - 1) * ROW_GAP
  const laneCount = (k: LaneKey) => events.filter((e) => e.lane === k).length
  // A lane is drawn when its source answered. The three time lanes draw even when empty (0);
  // an empty point lane is left out — the summary line above still counts it.
  const answered: Record<LaneKey, unknown> = {
    recordings: d.recordings,
    pages: d.pages,
    requests: d.requests,
    transitions: d.transitions,
    edits: d.edits,
    comments: d.comments,
    downloads: d.downloads,
    queries: d.queries,
    blocked: d.blocked,
    tasks: d.tasks
  }
  const ORDER: LaneKey[] = [
    'recordings',
    'pages',
    'requests',
    'transitions',
    'edits',
    'comments',
    'downloads',
    'queries',
    'blocked',
    'tasks'
  ]
  const TIME_LANES = new Set<LaneKey>(['recordings', 'pages', 'requests'])
  const lanes = ORDER.filter(
    (k) => Array.isArray(answered[k]) && (TIME_LANES.has(k) || laneCount(k) > 0)
  ).map((key) => ({
    key,
    label: LANE_LABEL[key],
    count:
      key === 'requests'
        ? errTotal
          ? `${reqTotal.toLocaleString()} · ${errTotal} err`
          : reqTotal.toLocaleString()
        : laneCount(key).toLocaleString(),
    height:
      key === 'recordings'
        ? rowsH(recRows.count)
        : key === 'pages'
          ? rowsH(pageRows.count)
          : key === 'requests'
            ? REQUEST_LANE_H
            : POINT_LANE_H
  }))

  const bands = activityBands(events, reqs, day)
  const visibleBands: Band[] = bands.flatMap((b) => {
    const s = Math.max(b.start, view.start)
    const e = Math.min(b.end, view.end)
    return e > s ? [{ ...b, start: s, end: e }] : []
  })
  const totals = bandTotals(bands)

  const summary = [
    d.recordings && plural(d.recordings.length, 'recording'),
    d.pages && plural(d.pages.length, 'page'),
    d.requests &&
      `${plural(reqTotal, 'request')}${errTotal ? ` (${plural(errTotal, 'error')})` : ''}`,
    d.transitions && plural(moves.length, 'move'),
    d.edits && plural(laneCount('edits'), 'edit'),
    d.comments && plural(laneCount('comments'), 'comment'),
    d.downloads && plural(laneCount('downloads'), 'download'),
    d.queries && plural(laneCount('queries'), 'query', 'queries'),
    d.blocked && laneCount('blocked') > 0 && plural(laneCount('blocked'), 'refusal'),
    d.tasks && plural(laneCount('tasks'), 'task')
  ].filter((s): s is string => !!s)

  const now = Date.now()
  return {
    day,
    view,
    span,
    zoomed: !!opts.zoom,
    ticks: timeTicks(view, dayStart),
    now: now >= view.start && now < view.end ? now : null,
    lanes,
    events,
    recordings: recRows.items,
    pages: pageRows.items,
    requests: bins,
    binMinutes,
    requestMax,
    bands: visibleBands,
    worked: totals.active > 0 ? totals : null,
    summary,
    recordName,
    empty: times.length === 0
  }
}

// ─── The track ───────────────────────────────────────────────────────────────

interface Hover {
  x: number
  t: number
}
interface Drag {
  x0: number
  x1: number
}

function DayTrack({
  model,
  focus,
  onZoom,
  onFocus,
  onGo,
  hrefOf,
  recordings,
  replayHref,
  onNavigate
}: {
  model: DayModel
  focus: RecordRef | null
  onZoom: (v: TimeView | null) => void
  onFocus: (r: RecordRef | null) => void
  onGo: (e: DayEvent) => void
  hrefOf: (e: DayEvent) => string | null
  recordings: DayRecording[]
  replayHref: (id: string, offsetMs?: number) => string | null
  onNavigate: (href: string) => void
}) {
  const [trackRef, width] = useWidth<HTMLDivElement>()
  const [boxRef, boxW] = useWidth<HTMLDivElement>()
  // A phone-width card fits the whole range instead of scrolling a 640px track sideways.
  const compact = boxW > 0 && boxW < TRACK_MIN_W + LABEL_W
  const labelW = compact ? LABEL_W_COMPACT : LABEL_W
  const [hover, setHover] = useState<Hover | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const dragged = useRef(false)
  const pinned = useRef(false)
  const touchX = useRef<number | null>(null)
  const { view, span } = model
  // One tick per ~56px (at least four), so a phone-width track never runs its labels together.
  const ticks = useMemo(
    () => timeTicks(view, model.day.start, Math.max(4, Math.floor((width || TRACK_MIN_W) / 56))),
    [view, model.day.start, width]
  )
  const w = width || TRACK_MIN_W
  const focusKey = focus ? recordKey(focus) : null
  const dim = (e: DayEvent) => !!focusKey && (!e.record || recordKey(e.record) !== focusKey)

  const tAt = (clientX: number) => {
    const r = trackRef.current?.getBoundingClientRect()
    if (!r) return null
    const x = Math.max(0, Math.min(r.width, clientX - r.left))
    return { x, t: view.start + (x / r.width) * span }
  }

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    // A finger jitters between down and up: on touch only a tap moves the readout.
    if (e.pointerType === 'touch') return
    const p = tAt(e.clientX)
    if (!p) return
    if (drag) {
      setDrag({ ...drag, x1: p.x })
      if (Math.abs(p.x - drag.x0) > DRAG_PX) dragged.current = true
    }
    setHover(p)
  }
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      touchX.current = e.clientX
      return
    }
    if (e.button !== 0) return
    const p = tAt(e.clientX)
    if (!p) return
    dragged.current = false
    setDrag({ x0: p.x, x1: p.x })
  }
  const unpin = useCallback(() => {
    pinned.current = false
    setHover(null)
  }, [])
  // A pinned readout lets go on any scroll (it is placed for where the chart was) and on a
  // tap anywhere outside the chart.
  useEffect(() => {
    if (!hover || !pinned.current) return
    const el = trackRef.current
    const off = (e: Event) => {
      if (e.type === 'pointerdown' && el && e.target instanceof Node && el.contains(e.target))
        return
      unpin()
    }
    window.addEventListener('scroll', off, { capture: true, passive: true })
    document.addEventListener('pointerdown', off, true)
    return () => {
      window.removeEventListener('scroll', off, true)
      document.removeEventListener('pointerdown', off, true)
    }
  }, [hover, unpin, trackRef])
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      // A tap (not a swipe) pins the readout at that minute; tapping the same spot lets go.
      const start = touchX.current
      touchX.current = null
      if (start == null || Math.abs(e.clientX - start) > DRAG_PX) return
      const p = tAt(e.clientX)
      if (!p) return
      if (pinned.current && hover && Math.abs(hover.x - p.x) <= DRAG_PX) return unpin()
      pinned.current = true
      setHover(p)
      return
    }
    if (drag && dragged.current) {
      const a = Math.min(drag.x0, drag.x1)
      const b = Math.max(drag.x0, drag.x1)
      const s = view.start + (a / w) * span
      const e = view.start + (b / w) * span
      onZoom({ start: s, end: Math.max(e, s + MIN_ZOOM_MS) })
    }
    setDrag(null)
  }
  // A drag ends in a click on whatever it started on: that click is not a click.
  const swallowDragClick = (e: MouseEvent) => {
    if (dragged.current) {
      e.preventDefault()
      e.stopPropagation()
      dragged.current = false
    }
  }

  const readout = hover && !drag ? eventsAt(model.events, hover.t, (span / w) * 6) : null
  const binAt = hover
    ? (model.requests.find((b) => hover.t >= b.start && hover.t < b.end) ?? null)
    : null

  // A phone-width track merges marks further apart: a count bubble is ~16px wide.
  const gapPct = ((compact ? CLUSTER_PX_COMPACT : CLUSTER_PX) / w) * 100

  const markClick = (items: DayEvent[]) => (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey) return
    e.preventDefault()
    const withRecord = items.find((i) => i.record)
    if (e.shiftKey && withRecord?.record) {
      onFocus(withRecord.record)
      return
    }
    if (items.length === 1) onGo(items[0])
    else {
      // A cluster opens its own few minutes.
      const s = Math.min(...items.map((i) => i.start))
      const t = Math.max(...items.map((i) => i.start))
      const pad = Math.max(2 * MINUTE_MS, (t - s) * 0.25)
      onZoom({ start: s - pad, end: Math.max(t + pad, s - pad + MIN_ZOOM_MS) })
    }
  }

  return (
    <div ref={boxRef} className='overflow-x-auto overscroll-x-contain' data-day-scroll>
      <div className='flex' style={compact ? undefined : { minWidth: TRACK_MIN_W + LABEL_W }}>
        {/* Lane labels: stay put while a phone scrolls the track. */}
        <div
          className='sticky left-0 z-10 shrink-0 bg-white pr-2 dark:bg-card'
          style={{ width: labelW }}
          aria-hidden
        >
          <div className='h-5' />
          <div
            className='flex items-center border-t border-slate-100 dark:border-border/60'
            style={{ height: STATUS_LANE_H + 4 }}
          >
            <span className='text-[10.5px] text-slate-400'>At work</span>
          </div>
          {model.lanes.map((l) => (
            <div
              key={l.key}
              className='flex items-center gap-1.5 border-t border-slate-100 dark:border-border/60'
              style={{ height: l.height }}
            >
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', DOT[l.key])} />
              <span className='min-w-0 truncate text-[11px] font-medium text-slate-600 dark:text-slate-300'>
                {l.label}
              </span>
              {!compact && (
                <span className='ml-auto shrink-0 text-[10px] tabular-nums text-slate-400'>
                  {l.count}
                </span>
              )}
            </div>
          ))}
        </div>

        {/* Track */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer crosshair + drag-to-zoom; keyboard users zoom with the cluster buttons, ← → and the list below */}
        <div
          ref={trackRef}
          className={cn(
            'relative min-w-0 flex-1 touch-pan-x touch-pan-y select-none',
            drag ? 'cursor-col-resize' : 'cursor-crosshair'
          )}
          onPointerMove={onMove}
          onPointerDown={onDown}
          onPointerUp={onUp}
          onPointerCancel={() => {
            touchX.current = null
            unpin()
            setDrag(null)
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'touch' && pinned.current) return
            setHover(null)
            setDrag(null)
          }}
          onClickCapture={swallowDragClick}
          onDoubleClick={() => model.zoomed && onZoom(null)}
          data-day-track
        >
          {/* Axis */}
          <div className='relative h-5'>
            {ticks.map((t, i) => {
              const x = pct(t, view)
              return (
                <span
                  key={t}
                  className='absolute top-0.5 whitespace-nowrap text-[10px] tabular-nums text-slate-400'
                  style={{
                    left: `${x}%`,
                    transform:
                      i === 0 && x < 2
                        ? undefined
                        : x > 96
                          ? 'translateX(-100%)'
                          : 'translateX(-50%)'
                  }}
                >
                  {fmtTick(t)}
                </span>
              )
            })}
          </div>

          {/* Grid, now line, drag selection, crosshair */}
          <div className='pointer-events-none absolute inset-x-0 bottom-0 top-5' aria-hidden>
            {model.bands
              .filter((b) => b.kind === 'active')
              .map((b) => {
                const box = segmentBox(b.start, b.end, view)
                return box ? (
                  <span
                    key={`wash-${b.start}`}
                    className='absolute inset-y-0 bg-slate-50 dark:bg-white/[0.025]'
                    style={{ left: `${box.left}%`, width: `${box.width}%` }}
                  />
                ) : null
              })}
            {ticks.map((t) => (
              <span
                key={t}
                className='absolute inset-y-0 w-px bg-slate-100 dark:bg-border/60'
                style={{ left: `${pct(t, view)}%` }}
              />
            ))}
            {model.now != null && (
              <span
                className='absolute inset-y-0 w-px bg-red-400/70'
                style={{ left: `${pct(model.now, view)}%` }}
              />
            )}
            {drag && Math.abs(drag.x1 - drag.x0) > DRAG_PX && (
              <span
                className='absolute inset-y-0 border-x border-nvr-cyan bg-nvr-cyan/10'
                style={{
                  left: Math.min(drag.x0, drag.x1),
                  width: Math.abs(drag.x1 - drag.x0)
                }}
              />
            )}
            {hover && (
              <span
                className='absolute inset-y-0 w-px bg-slate-900/40 dark:bg-white/50'
                style={{ left: hover.x }}
                data-day-crosshair
              />
            )}
          </div>
          {hover && (
            <span
              className='pointer-events-none absolute top-0 z-20 -translate-x-1/2 rounded bg-[#0f172a] px-1 py-px text-[10px] font-medium tabular-nums text-[#fff] dark:bg-[#f1f5f9] dark:text-[#0f172a]'
              style={{ left: Math.max(18, Math.min(w - 18, hover.x)) }}
              aria-hidden
            >
              {fmtTime(hover.t)}
            </span>
          )}

          {/* At work: active and idle stretches */}
          <ul
            aria-label='Active and idle stretches'
            data-day-status
            className='relative border-t border-slate-100 dark:border-border/60'
            style={{ height: STATUS_LANE_H + 4 }}
          >
            {model.bands.map((b) => {
              const box = segmentBox(b.start, b.end, view)
              if (!box) return null
              return (
                <li
                  key={`${b.kind}-${b.start}`}
                  className={cn(
                    'absolute top-[5px] h-1 rounded-full',
                    b.kind === 'active'
                      ? 'bg-emerald-500/70 dark:bg-emerald-400/70'
                      : 'bg-slate-200 dark:bg-slate-700'
                  )}
                  style={{ left: `${box.left}%`, width: `${box.width}%` }}
                  aria-label={`${b.kind === 'active' ? 'Active' : 'Idle'} ${fmtTime(b.start)}–${fmtTime(b.end)}`}
                />
              )
            })}
          </ul>

          {model.lanes.map((l) => (
            <ul
              key={l.key}
              aria-label={`${l.label}: ${l.count}`}
              data-day-lane={l.key}
              className='relative border-t border-slate-100 dark:border-border/60'
              style={{ height: l.height }}
            >
              {l.key === 'recordings' &&
                model.recordings.map(({ e, box, row }) => (
                  <Seg key={e.id} box={box} row={row}>
                    <SegLink
                      href={hrefOf(e)}
                      label={`Watch ${e.title} · ${e.detail ?? ''}`}
                      onGo={() => onGo(e)}
                      className={cn(
                        'bg-violet-400/80 hover:bg-violet-500 dark:bg-violet-500/70 dark:hover:bg-violet-400',
                        e.detail === 'Live now' && 'ring-1 ring-red-400',
                        dim(e) && 'opacity-25'
                      )}
                    />
                  </Seg>
                ))}
              {l.key === 'pages' &&
                model.pages.map(({ e, box, row }) => {
                  const href = hrefOf(e)
                  const text = `${e.title} · ${fmtTime(e.start)}`
                  return (
                    <Seg key={e.id} box={box} row={row}>
                      <SegLink
                        href={href}
                        label={href ? `Open ${text}` : text}
                        onGo={() => onGo(e)}
                        onShift={e.record ? () => onFocus(e.record ?? null) : undefined}
                        className={cn(
                          'bg-nvr-cyan/70 hover:bg-nvr-cyan',
                          dim(e) && 'opacity-25',
                          !!focusKey && !dim(e) && 'ring-1 ring-nvr-navy dark:ring-white'
                        )}
                      />
                    </Seg>
                  )
                })}
              {l.key === 'requests' &&
                model.requests.map((b) => (
                  <RequestBar
                    key={b.start}
                    b={b}
                    model={model}
                    recordings={recordings}
                    replayHref={replayHref}
                    onNavigate={onNavigate}
                  />
                ))}
              {POINT_LANES.has(l.key) &&
                clusterPoints(
                  model.events.filter(
                    (e) => e.lane === l.key && e.start >= view.start && e.start < view.end
                  ),
                  (e) => pct(e.start, view),
                  gapPct
                ).map((c) => {
                  const one = c.items.length === 1 ? c.items[0] : null
                  const faded = c.items.every(dim)
                  const label = one
                    ? `Open ${one.title}${one.detail ? ` · ${one.detail}` : ''} · ${fmtTime(one.start)}`
                    : `${plural(c.items.length, LANE_LABEL[l.key].toLowerCase().replace(/s$/, ''))} ${fmtTime(c.items[0].start)}–${fmtTime(c.items[c.items.length - 1].start)}: zoom in`
                  const href = one ? hrefOf(one) : null
                  return (
                    <li
                      key={c.items[0].id}
                      className='absolute top-1/2 -translate-x-1/2 -translate-y-1/2'
                      style={{ left: `clamp(8px, ${c.x}%, calc(100% - 8px))` }}
                    >
                      {one ? (
                        <a
                          href={href ?? undefined}
                          aria-label={label}
                          onClick={markClick(c.items)}
                          className={cn(
                            'block h-2.5 w-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                            MARK[l.key],
                            'hover:scale-125 motion-safe:transition-transform',
                            faded && 'opacity-20'
                          )}
                        >
                          <span className='sr-only'>{label}</span>
                        </a>
                      ) : (
                        <button
                          type='button'
                          aria-label={label}
                          onClick={markClick(c.items)}
                          className={cn(
                            'flex h-4 min-w-4 items-center justify-center px-1 text-[9.5px] font-semibold leading-none tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                            CLUSTER_SHAPE[l.key] ?? 'rounded-full',
                            CLUSTER[l.key],
                            faded && 'opacity-20'
                          )}
                        >
                          {c.items.length}
                        </button>
                      )}
                    </li>
                  )
                })}
            </ul>
          ))}

          {readout && hover && (
            <HoverCard
              hover={hover}
              track={trackRef.current?.getBoundingClientRect() ?? null}
              readout={readout}
              bin={binAt}
              binMinutes={model.binMinutes}
              lanes={model.lanes.map((l) => l.key)}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function RequestBar({
  b,
  model,
  recordings,
  replayHref,
  onNavigate
}: {
  b: RequestBin
  model: DayModel
  recordings: DayRecording[]
  replayHref: (id: string, offsetMs?: number) => string | null
  onNavigate: (href: string) => void
}) {
  const box = segmentBox(b.start, b.end, model.view, 0.25)
  if (!box) return null
  const h = Math.max(2, Math.round((b.count / model.requestMax) * (REQUEST_LANE_H - 6)))
  const errH = b.errors ? Math.max(2, Math.round((b.errors / b.count) * h)) : 0
  // The recording running at the bar's start, else one that began inside the bar (played from
  // its first moment).
  const later = recordingAt(recordings, b.end - 1)
  const covering = recordingAt(recordings, b.start) ?? (later && { ...later, offsetMs: 0 })
  const href = covering ? replayHref(covering.recording.id, covering.offsetMs) : null
  const text = `${fmtTime(b.start)}${model.binMinutes > 1 ? `–${fmtTime(b.end)}` : ''} · ${plural(
    b.count,
    'request'
  )}${b.errors ? ` · ${plural(b.errors, 'error')}` : ''}`
  return (
    <li
      className='absolute bottom-0.5 flex flex-col justify-end'
      style={{ left: `${box.left}%`, width: `${box.width}%`, height: h }}
    >
      <SegLink
        href={href}
        label={href ? `Watch the recording at ${text}` : text}
        onGo={() => href && onNavigate(href)}
        className={cn(
          'flex h-full flex-col justify-end overflow-hidden rounded-[1px] bg-slate-300 dark:bg-slate-600',
          href && 'hover:bg-slate-400 dark:hover:bg-slate-500'
        )}
      >
        {errH > 0 && <span className='block w-full bg-red-500' style={{ height: errH }} />}
      </SegLink>
    </li>
  )
}

/** Everything at the pointer's minute, one line per lane. Shown at once, never on a delay. */
/** Rows the hover card lists at most; the rest are counted, never drawn off screen. */
const HOVER_MAX_ROWS = 8

function HoverCard({
  hover,
  track,
  readout,
  bin,
  binMinutes,
  lanes
}: {
  hover: Hover
  /** The track's box on screen: the card is portalled to body (the track scrolls sideways,
   *  which clips anything that hangs below it) and placed from this. */
  track: DOMRect | null
  readout: Map<LaneKey, DayEvent[]>
  bin: RequestBin | null
  binMinutes: number
  lanes: LaneKey[]
}) {
  type Row = {
    id: string
    k: LaneKey
    text: string
    detail?: string
    tone?: 'good' | 'bad' | 'warn'
    more: number
  }
  const rows = lanes.flatMap((k): Row[] => {
    if (k === 'requests') {
      if (!bin) return []
      return [
        {
          id: 'requests',
          k,
          text: `${plural(bin.count, 'request')}${binMinutes > 1 ? ` in ${binMinutes} min` : ''}`,
          detail: bin.errors ? plural(bin.errors, 'error') : undefined,
          tone: bin.errors ? ('bad' as const) : undefined,
          more: 0
        }
      ]
    }
    const list = readout.get(k)
    if (!list?.length) return []
    return list.slice(0, 3).map((e, i) => ({
      id: e.id,
      k,
      text: e.title,
      detail: e.detail,
      tone: e.tone,
      more: i === 2 ? list.length - 3 : 0
    }))
  })
  const shown = rows.slice(0, HOVER_MAX_ROWS)
  const hidden = rows.length - shown.length
  if (!track || typeof document === 'undefined') return null
  const vw = window.innerWidth
  const vh = window.innerHeight
  const x = track.left + hover.x
  const flip = x > vw * 0.6
  const top = Math.max(8, Math.min(track.top + 24, vh - 240))
  const card = (
    <div
      role='tooltip'
      data-day-hover
      className={cn(
        'pointer-events-none fixed z-[60] w-[300px] max-w-[calc(100vw-16px)] overflow-hidden rounded-md border border-slate-200 bg-white px-2.5 py-2 text-[11.5px] shadow-[0_6px_20px_-8px_rgba(15,23,42,0.25)] dark:border-border dark:bg-card dark:shadow-[0_8px_24px_-8px_rgba(0,0,0,0.6)]'
      )}
      style={{
        top,
        maxHeight: vh - top - 8,
        ...(flip ? { right: Math.max(8, vw - x + 10) } : { left: Math.min(x + 10, vw - 308) })
      }}
    >
      <p className='mb-1 text-[10.5px] font-medium tabular-nums text-slate-500 dark:text-slate-400'>
        {fmtTime(hover.t)}
      </p>
      {rows.length === 0 ? (
        <p className='text-slate-400'>Nothing at this minute</p>
      ) : (
        <ul className='space-y-1'>
          {shown.map((r) => (
            <li key={r.id} className='flex gap-1.5'>
              <span className={cn('mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full', DOT[r.k])} />
              <span className='min-w-0'>
                <span
                  className={cn(
                    'block truncate font-medium text-slate-800 dark:text-slate-100',
                    r.tone === 'bad' && 'text-red-700 dark:text-red-300'
                  )}
                >
                  {r.text}
                </span>
                {r.detail && (
                  <span className='block truncate text-slate-500 dark:text-slate-400'>
                    {r.detail}
                  </span>
                )}
                {r.more > 0 && <span className='block text-slate-400'>and {r.more} more here</span>}
              </span>
            </li>
          ))}
          {hidden > 0 && <li className='text-slate-400'>and {plural(hidden, 'more line')}</li>}
        </ul>
      )}
    </div>
  )
  return createPortal(card, document.body)
}

/** A span segment: absolutely placed in its row. */
function Seg({
  box,
  row,
  children
}: {
  box: { left: number; width: number }
  row: number
  children: ReactNode
}) {
  return (
    <li
      className='absolute'
      style={{
        left: `${box.left}%`,
        width: `${box.width}%`,
        top: LANE_PAD / 2 + row * (ROW_H + ROW_GAP),
        height: ROW_H
      }}
    >
      {children}
    </li>
  )
}

/** The clickable body of a segment, or an inert one with the same label. */
function SegLink({
  href,
  label,
  onGo,
  onShift,
  className,
  children
}: {
  href: string | null
  label: string
  onGo: () => void
  /** Shift-click: follow this mark's record instead of opening it. */
  onShift?: () => void
  className?: string
  children?: ReactNode
}) {
  const cls = cn(
    'block h-full w-full rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
    className
  )
  if (!href) {
    return (
      <span role='img' aria-label={label} className={cls}>
        {children}
      </span>
    )
  }
  return (
    <a
      href={href}
      aria-label={label}
      onClick={(e) => {
        if (e.shiftKey && onShift) {
          e.preventDefault()
          onShift()
          return
        }
        routed(onGo)(e)
      }}
      className={cls}
    >
      {children}
    </a>
  )
}

// ─── The event list ──────────────────────────────────────────────────────────

const LIST_LANES: LaneKey[] = [
  'transitions',
  'edits',
  'comments',
  'downloads',
  'queries',
  'blocked',
  'tasks',
  'pages',
  'recordings'
]

function EventList({
  model,
  focus,
  onFocus,
  onGo,
  hrefOf
}: {
  model: DayModel
  focus: RecordRef | null
  onFocus: (r: RecordRef | null) => void
  onGo: (e: DayEvent) => void
  hrefOf: (e: DayEvent) => string | null
}) {
  const present = LIST_LANES.filter((k) => model.events.some((e) => e.lane === k))
  // Pages and recordings are on the chart already; the list starts with what they did.
  const [shown, setShown] = useState<Set<LaneKey>>(
    () => new Set(present.filter((k) => k !== 'pages' && k !== 'recordings'))
  )
  const [limit, setLimit] = useState(LIST_PAGE)
  const focusKey = focus ? recordKey(focus) : null
  const rows = model.events
    .filter(
      (e) =>
        shown.has(e.lane) &&
        e.start < model.view.end &&
        Math.max(e.end, e.start) >= model.view.start &&
        (!focusKey || (e.record && recordKey(e.record) === focusKey))
    )
    .sort((a, b) => a.start - b.start)
  const toggle = (k: LaneKey) =>
    setShown((s) => {
      const n = new Set(s)
      if (n.has(k)) n.delete(k)
      else n.add(k)
      return n
    })
  if (present.length === 0) return null
  return (
    <section className='mt-4 border-t border-slate-100 pt-3 dark:border-border/60' data-day-events>
      <div className='mb-2 flex flex-wrap items-center gap-1.5'>
        <h4 className='mr-1 text-[12px] font-semibold text-slate-800 dark:text-slate-100'>
          {focus ? model.recordName(focus) : 'What they did'}
          <span className='ml-1.5 font-normal tabular-nums text-slate-400'>
            {fmtTime(model.view.start)}–{fmtTime(model.view.end)} · {rows.length.toLocaleString()}
          </span>
        </h4>
        {present.map((k) => (
          <button
            key={k}
            type='button'
            aria-pressed={shown.has(k)}
            data-day-list-lane={k}
            onClick={() => toggle(k)}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px]',
              shown.has(k)
                ? 'border-slate-300 bg-slate-50 text-slate-800 dark:border-border dark:bg-muted dark:text-slate-100'
                : 'border-slate-200 text-slate-400 hover:text-slate-700 dark:border-border dark:text-slate-500 dark:hover:text-slate-300'
            )}
          >
            <span
              className={cn('h-1.5 w-1.5 rounded-full', DOT[k], !shown.has(k) && 'opacity-40')}
            />
            {LANE_LABEL[k]}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <EmptyLine>Nothing of these kinds in this range.</EmptyLine>
      ) : (
        <ol className='divide-y divide-slate-100 dark:divide-border/60'>
          {rows.slice(0, limit).map((e) => {
            const href = hrefOf(e)
            const focused = !!focusKey && !!e.record && recordKey(e.record) === focusKey
            return (
              <li
                key={e.id}
                className='group flex items-start gap-3 py-1.5'
                data-day-event={e.lane}
              >
                <span className='w-[64px] shrink-0 pt-px text-right text-[11px] tabular-nums text-slate-500 dark:text-slate-400'>
                  {fmtTime(e.start)}
                </span>
                <span className={cn('mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full', DOT[e.lane])} />
                <span className='min-w-0 flex-1'>
                  {href ? (
                    <a
                      href={href}
                      onClick={routed(() => onGo(e))}
                      className={cn(
                        'block truncate text-[12px] text-slate-800 underline-offset-2 hover:underline dark:text-slate-100',
                        e.tone === 'bad' && 'text-red-700 dark:text-red-300'
                      )}
                    >
                      {e.title}
                    </a>
                  ) : (
                    <span
                      className={cn(
                        'block truncate text-[12px] text-slate-800 dark:text-slate-100',
                        e.tone === 'bad' && 'text-red-700 dark:text-red-300'
                      )}
                    >
                      {e.title}
                    </span>
                  )}
                  {e.detail && (
                    <span className='block truncate text-[11px] text-slate-500 dark:text-slate-400'>
                      {e.detail}
                    </span>
                  )}
                </span>
                {e.record && (
                  <button
                    type='button'
                    aria-pressed={focused}
                    onClick={() => onFocus(focused ? null : (e.record ?? null))}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-slate-500 hover:bg-slate-50 hover:text-slate-800 focus-visible:opacity-100 dark:text-slate-400 dark:hover:bg-muted dark:hover:text-slate-200',
                      focused
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100'
                    )}
                  >
                    <Crosshair className='h-3 w-3' />
                    {focused ? 'Following' : 'Follow'}
                  </button>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {rows.length > limit && (
        <button
          type='button'
          onClick={() => setLimit((n) => n + LIST_PAGE)}
          className='mt-2 h-7 rounded-md border border-slate-200 px-2.5 text-[11.5px] text-slate-600 hover:bg-slate-50 dark:border-border dark:text-slate-300 dark:hover:bg-muted'
        >
          Show {Math.min(LIST_PAGE, rows.length - limit).toLocaleString()} more
        </button>
      )}
    </section>
  )
}

// ─── The week ────────────────────────────────────────────────────────────────

function WeekView({
  userId,
  endDate,
  onOpen
}: {
  userId: string
  endDate: string
  onOpen: (date: string, hour: number | null) => void
}) {
  const client = useNivaroClient()
  const tzOffset = localDayOffset(endDate)
  const { data, isLoading, isError } = useQuery<WeekDay[]>({
    queryKey: ['nvr-person-week', userId, endDate, tzOffset],
    queryFn: () =>
      client
        .request<{ data: WeekDay[] }>(
          get(`/journeys/week/${userId}`, { end: endDate, tz_offset: tzOffset })
        )
        .then((r) => r.data),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false
  })
  const [tip, setTip] = useState<string | null>(null)
  if (isLoading) return <TimelineSkeleton />
  if (isError || !data) return <EmptyLine>This week could not be loaded.</EmptyLine>
  const max = Math.max(1, ...data.flatMap((d) => d.hours.map((n, h) => n + (d.activity?.[h] ?? 0))))
  // Darker = busier; four steps read better than a smooth ramp at this size.
  const level = (n: number) => (n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)))
  const CELL = [
    'bg-slate-50 dark:bg-white/[0.07]',
    'bg-nvr-navy/15 dark:bg-nvr-cyan/20',
    'bg-nvr-navy/35 dark:bg-nvr-cyan/40',
    'bg-nvr-navy/60 dark:bg-nvr-cyan/65',
    'bg-nvr-navy/85 dark:bg-nvr-cyan/90'
  ]
  const rows = [...data].reverse()
  return (
    <div data-day-week>
      <div className='overflow-x-auto'>
        <table className='w-full min-w-[720px] table-fixed border-separate border-spacing-[2px]'>
          <thead>
            <tr>
              <th className='sticky left-0 z-10 w-[104px] bg-white dark:bg-card' />
              {Array.from({ length: 24 }, (_, h) => (
                <th
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed hour columns
                  key={h}
                  scope='col'
                  className='overflow-visible whitespace-nowrap text-left text-[10px] font-normal tabular-nums text-slate-400'
                >
                  {h % 3 === 0 ? fmtTick(new Date(2000, 0, 1, h).getTime()) : ''}
                </th>
              ))}
              <th className='w-[208px]' />
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.date} data-day-week-row={d.date}>
                <th scope='row' className='sticky left-0 z-10 bg-white pr-2 text-left dark:bg-card'>
                  <button
                    type='button'
                    onClick={() => onOpen(d.date, null)}
                    className='text-[11.5px] font-medium tabular-nums text-slate-700 underline-offset-2 hover:underline dark:text-slate-200'
                  >
                    {weekdayDay(d.date)}
                  </button>
                </th>
                {d.hours.map((reqN, h) => {
                  const did = d.activity?.[h] ?? 0
                  const n = reqN + did
                  const label = `${weekdayDay(d.date)}, ${fmtTick(new Date(2000, 0, 1, h).getTime())}: ${
                    n
                      ? [reqN && plural(reqN, 'request'), did && `${plural(did, 'thing')} done`]
                          .filter(Boolean)
                          .join(' · ')
                      : 'nothing'
                  }`
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed hour columns
                    <td key={h} className='p-0'>
                      <button
                        type='button'
                        aria-label={n ? `Open ${label}` : label}
                        data-tip={label}
                        disabled={n === 0}
                        onClick={() => onOpen(d.date, h)}
                        onPointerEnter={() => setTip(label)}
                        onPointerLeave={() => setTip(null)}
                        onFocus={() => setTip(label)}
                        onBlur={() => setTip(null)}
                        className={cn(
                          'block h-5 w-full rounded-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan enabled:hover:ring-1 enabled:hover:ring-slate-400 dark:enabled:hover:ring-slate-500',
                          CELL[level(n)]
                        )}
                      />
                    </td>
                  )
                })}
                <td className='truncate pl-2 text-[11px] tabular-nums text-slate-500 dark:text-slate-400'>
                  {d.requests || d.actions || d.moves || d.pages ? (
                    <>
                      {plural(d.actions ?? 0, 'action')} · {plural(d.moves, 'move')} ·{' '}
                      {plural(d.pages, 'page')}
                    </>
                  ) : (
                    <span className='text-slate-300 dark:text-slate-600'>Nothing</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p
        className='mt-2 h-4 text-[11px] tabular-nums text-slate-500 dark:text-slate-400'
        aria-live='polite'
      >
        {tip ?? 'Stronger colour = more going on. ← → move a week.'}
      </p>
    </div>
  )
}
