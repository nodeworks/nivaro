// The Day view's event model (#1367 build-out, 2026-12-10): every lane's rows as one list of
// events with a time, a lane, words and what it opens — so the hover readout, the event list,
// record focus and the activity bands all read the same thing. Pure: no React, no fetching.

import { MINUTE_MS, type MinuteCount, type TimeView } from './dayTimelineLayout'

export type LaneKey =
  | 'recordings'
  | 'pages'
  | 'requests'
  | 'transitions'
  | 'edits'
  | 'comments'
  | 'downloads'
  | 'queries'
  | 'blocked'
  | 'tasks'

/** Lanes drawn as marks at an instant (the rest are spans or bars). */
export const POINT_LANES: ReadonlySet<LaneKey> = new Set([
  'transitions',
  'edits',
  'comments',
  'downloads',
  'queries',
  'blocked',
  'tasks'
])

export const LANE_LABEL: Record<LaneKey, string> = {
  recordings: 'Recordings',
  pages: 'Pages',
  requests: 'Requests',
  transitions: 'Moves',
  edits: 'Edits',
  comments: 'Comments',
  downloads: 'Downloads',
  queries: 'Queries',
  blocked: 'Blocked',
  tasks: 'Tasks'
}

export interface RecordRef {
  collection: string
  item: string
}
export const recordKey = (r: RecordRef) => `${r.collection}:${r.item}`

export interface DayEvent {
  id: string
  lane: LaneKey
  start: number
  /** Equal to start for a point event. */
  end: number
  /** What happened, in words ("Approve · Waiting on PO → Closed"). */
  title: string
  /** A second line (the record, the file name, the refusal). */
  detail?: string
  record?: RecordRef
  /** A link that is not a record (a replay, a query, an admin page). */
  href?: string | null
  tone?: 'good' | 'bad' | 'warn'
  /** Writes folded into this event (a bulk run, a move's own side effects). */
  folded?: number
}

// ─── Clustering point marks ──────────────────────────────────────────────────

export interface Cluster<T> {
  /** Centre, in % of the track. */
  x: number
  items: T[]
}

/**
 * Marks closer than `gapPct` (of the track) merge into one cluster, so a burst of moves reads as
 * "8" instead of a smear. Input in any order; output left to right.
 */
export function clusterPoints<T>(
  items: ReadonlyArray<T>,
  xOf: (t: T) => number,
  gapPct: number
): Cluster<T>[] {
  const sorted = [...items].sort((a, b) => xOf(a) - xOf(b))
  const out: Array<{ first: number; last: number; items: T[] }> = []
  for (const it of sorted) {
    const x = xOf(it)
    const cur = out[out.length - 1]
    if (cur && x - cur.last <= gapPct) {
      cur.items.push(it)
      cur.last = x
    } else out.push({ first: x, last: x, items: [it] })
  }
  return out.map((c) => ({ x: (c.first + c.last) / 2, items: c.items }))
}

// ─── Active / idle / away ────────────────────────────────────────────────────

export type BandKind = 'active' | 'idle'
export interface Band {
  kind: BandKind
  start: number
  end: number
}

/** A tab sends a few background calls a minute (presence, counts); more than this is the person. */
const BUSY_REQUESTS_PER_MINUTE = 6
/** A gap shorter than this inside an active stretch is still the same stretch. */
const ACTIVE_JOIN_MS = 3 * MINUTE_MS
/** Each sign of the person keeps the minute around it active. */
const ACTIVE_PAD_MS = 2 * MINUTE_MS

/**
 * When the person was working (active), had the app open but did nothing (idle), or neither
 * (away, the gaps). Active = their own actions (a page opened, a move, an edit, a comment, a
 * download, a query, a refusal) or a minute with more requests than a tab makes on its own.
 * Idle = a page or recording was open with no such sign. A reading of the logs, not a clock.
 */
export function activityBands(
  events: ReadonlyArray<DayEvent>,
  requests: ReadonlyArray<MinuteCount>,
  view: TimeView
): Band[] {
  const signs: number[] = []
  for (const e of events) {
    if (e.lane === 'recordings' || e.lane === 'requests') continue
    signs.push(e.start)
  }
  for (const m of requests) if (m.count > BUSY_REQUESTS_PER_MINUTE) signs.push(Date.parse(m.minute))
  signs.sort((a, b) => a - b)

  const active: Array<[number, number]> = []
  for (const t of signs) {
    const s = t - ACTIVE_PAD_MS
    const e = t + ACTIVE_PAD_MS
    const last = active[active.length - 1]
    if (last && s - last[1] <= ACTIVE_JOIN_MS) last[1] = Math.max(last[1], e)
    else active.push([s, e])
  }

  const open: Array<[number, number]> = []
  const spans = events
    .filter((e) => e.lane === 'pages' || e.lane === 'recordings')
    .map((e) => [e.start, e.end] as [number, number])
    .sort((a, b) => a[0] - b[0])
  for (const [s, e] of spans) {
    const last = open[open.length - 1]
    if (last && s <= last[1] + MINUTE_MS) last[1] = Math.max(last[1], e)
    else open.push([s, e])
  }

  const bands: Band[] = []
  const clip = (s: number, e: number) => [Math.max(s, view.start), Math.min(e, view.end)] as const
  for (const [s0, e0] of active) {
    const [s, e] = clip(s0, e0)
    if (e > s) bands.push({ kind: 'active', start: s, end: e })
  }
  // Idle = open minus active.
  for (const [s0, e0] of open) {
    let cur = s0
    for (const [as, ae] of active) {
      if (ae <= cur || as >= e0) continue
      if (as > cur) {
        const [s, e] = clip(cur, as)
        if (e > s) bands.push({ kind: 'idle', start: s, end: e })
      }
      cur = Math.max(cur, ae)
    }
    if (cur < e0) {
      const [s, e] = clip(cur, e0)
      if (e > s) bands.push({ kind: 'idle', start: s, end: e })
    }
  }
  return bands.sort((a, b) => a.start - b.start)
}

export function bandTotals(bands: ReadonlyArray<Band>): { active: number; idle: number } {
  let active = 0
  let idle = 0
  for (const b of bands) {
    if (b.kind === 'active') active += b.end - b.start
    else idle += b.end - b.start
  }
  return { active, idle }
}

/** "5h 12m", "40m", "under a minute". */
export function fmtSpan(ms: number): string {
  if (ms < MINUTE_MS) return 'under a minute'
  const m = Math.round(ms / MINUTE_MS)
  const h = Math.floor(m / 60)
  const r = m % 60
  return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r}m`
}

// ─── Hover readout ───────────────────────────────────────────────────────────

/**
 * What was happening at `t`, per lane: spans covering it, and point events within `tolMs`
 * (nearest first). One line per lane at most `perLane` events.
 */
export function eventsAt(
  events: ReadonlyArray<DayEvent>,
  t: number,
  tolMs: number,
  perLane = 3
): Map<LaneKey, DayEvent[]> {
  const out = new Map<LaneKey, DayEvent[]>()
  for (const e of events) {
    const hit = POINT_LANES.has(e.lane)
      ? Math.abs(e.start - t) <= tolMs
      : e.start <= t && t < Math.max(e.end, e.start + MINUTE_MS)
    if (!hit) continue
    const list = out.get(e.lane) ?? []
    list.push(e)
    out.set(e.lane, list)
  }
  for (const [k, list] of out) {
    list.sort((a, b) => Math.abs(a.start - t) - Math.abs(b.start - t))
    out.set(k, list.slice(0, perLane + 1))
  }
  return out
}

// ─── Folding edits ───────────────────────────────────────────────────────────

export interface FoldableEdit {
  id: number
  at: string
  action: 'create' | 'update' | 'delete'
  collection: string
  item: string | null
  group: string | null
  chain: string | null
}

/**
 * Edits a move made on its own (same request chain as one of the person's moves) are not the
 * person's edits: they fold into that move. Edits sharing a bulk/import group fold into one.
 * Returns the edits that stand on their own, each with how many it folded, and per move chain
 * how many writes it carried.
 */
export function foldEdits<E extends FoldableEdit>(
  edits: ReadonlyArray<E>,
  moveChains: ReadonlySet<string>
): { edits: Array<E & { folded: number }>; perChain: Map<string, number> } {
  const perChain = new Map<string, number>()
  const byGroup = new Map<string, E & { folded: number }>()
  const out: Array<E & { folded: number }> = []
  for (const e of edits) {
    if (e.chain && moveChains.has(e.chain)) {
      perChain.set(e.chain, (perChain.get(e.chain) ?? 0) + 1)
      continue
    }
    if (e.group) {
      const g = byGroup.get(e.group)
      if (g) {
        g.folded++
        continue
      }
      const first = { ...e, folded: 0 }
      byGroup.set(e.group, first)
      out.push(first)
      continue
    }
    out.push({ ...e, folded: 0 })
  }
  return { edits: out, perChain }
}

// ─── Deep links ──────────────────────────────────────────────────────────────

/** `?day=YYYY-MM-DD&at=HH:MM` → the day and the minute (local) to open on. */
export function readDayLink(search: string): { date: string | null; at: string | null } {
  const p = new URLSearchParams(search)
  const date = p.get('day')
  const at = p.get('at')
  return {
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    at: at && /^([01]\d|2[0-3]):[0-5]\d$/.test(at) ? at : null
  }
}

/** The search string with `day`/`at` set (null removes), every other param kept. */
export function writeDayLink(search: string, date: string | null, at: string | null): string {
  const p = new URLSearchParams(search)
  if (date) p.set('day', date)
  else p.delete('day')
  if (at) p.set('at', at)
  else p.delete('at')
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** Local HH:MM of an instant. */
export function hhmm(t: number): string {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The instant of a local HH:MM on a YYYY-MM-DD date. */
export function atOn(date: string, at: string): number {
  const [y, m, d] = date.split('-').map(Number)
  const [h, mi] = at.split(':').map(Number)
  return new Date(y, m - 1, d, h, mi).getTime()
}

// ─── Axis ticks at any zoom ──────────────────────────────────────────────────

const TICK_STEPS_MIN = [5, 10, 15, 30, 60, 120, 180, 240, 360]

/**
 * Clock ticks across the view, on whole steps of the local clock (every 5, 10, 15, 30 minutes or
 * 1–6 hours) so at most `maxTicks` labels fit; `dayStart` anchors the steps (the viewer's
 * midnight). Works for a whole day and for a zoomed half hour alike.
 */
export function timeTicks(view: TimeView, dayStart: number, maxTicks = 12): number[] {
  const spanMin = (view.end - view.start) / MINUTE_MS
  const step = TICK_STEPS_MIN.find((s) => spanMin / s + 1 <= maxTicks) ?? 360
  const size = step * MINUTE_MS
  const out: number[] = []
  for (
    let t = dayStart + Math.ceil((view.start - dayStart) / size) * size;
    t <= view.end;
    t += size
  )
    out.push(t)
  return out
}

/** "1 PM", or "1:15 PM" off the hour. */
export function fmtTick(t: number): string {
  const d = new Date(t)
  return d.getMinutes()
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleTimeString(undefined, { hour: 'numeric' })
}
