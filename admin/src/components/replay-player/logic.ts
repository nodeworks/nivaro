/**
 * Pure pieces of the replay player: clock formatting, the event rail's
 * offsets / thinning / colours (#1356). No React, no DOM — tested on their own.
 */

export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * The wall-clock moment a replay position stands for, in the viewer's own time zone
 * (`10:43:53 AM EST`; `Dec 1, 10:43:53 AM EST` on another day; the year too in
 * another year). `epochMs` = the recording's first event + the playhead.
 */
export function fmtWallClock(
  epochMs: number,
  opts: { now?: number; timeZone?: string; locale?: string } = {}
): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return ''
  const { timeZone, locale } = opts
  const at = new Date(epochMs)
  const now = new Date(opts.now ?? Date.now())
  const ymd = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d)
  const sameDay = ymd(at) === ymd(now)
  const sameYear = ymd(at).slice(0, 4) === ymd(now).slice(0, 4)
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(sameDay ? {} : { month: 'short', day: 'numeric' }),
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short'
  }).format(at)
}

// ── Event rail (#1356) ───────────────────────────────────────────────────────

export type RailKind = 'request' | 'error' | 'route' | 'transition'

/** One row of GET /session-recordings/:id/events-rail. */
export interface RailItem {
  kind: RailKind
  at: string
  label: string
  status?: number
  href?: string
  id?: string | number
}

export interface RailMarker extends RailItem {
  /** ms into the recording. */
  offset: number
}

export interface MarkerGroup {
  /** Earliest offset in the group — where a click seeks. */
  offset: number
  /** 0–1 along the scrubber. */
  left: number
  markers: RailMarker[]
  color: string
}

/**
 * Items further than this outside the recording are dropped; closer ones sit
 * on the edge. The server's window carries a few seconds of clock slack.
 */
export const RAIL_EDGE_MS = 10_000

/** Server timestamps → offsets from the first replay event; out-of-window items skip. */
export function railMarkers(items: RailItem[], firstTs: number, total: number): RailMarker[] {
  const out: RailMarker[] = []
  if (!(total > 0)) return out
  for (const it of items) {
    const ms = Date.parse(it.at)
    if (!Number.isFinite(ms)) continue
    const raw = ms - firstTs
    if (raw < -RAIL_EDGE_MS || raw > total + RAIL_EDGE_MS) continue
    out.push({ ...it, offset: Math.min(total, Math.max(0, raw)) })
  }
  return out.sort((a, b) => a.offset - b.offset)
}

export const RAIL_COLORS = {
  route: '#38bdf8', // sky
  transition: '#8b5cf6', // violet
  error: '#ef4444', // red
  serverError: '#ef4444',
  clientError: '#f59e0b', // amber
  ok: '#94a3b8' // muted slate
} as const

/** Colour + weight of one marker; the heaviest marker colours its group. */
export function markerTone(m: Pick<RailItem, 'kind' | 'status'>): { color: string; rank: number } {
  if (m.kind === 'error') return { color: RAIL_COLORS.error, rank: 6 }
  if (m.kind === 'request') {
    const s = Number(m.status) || 0
    if (s >= 500 || s === 0) return { color: RAIL_COLORS.serverError, rank: 5 }
    if (s >= 400) return { color: RAIL_COLORS.clientError, rank: 4 }
    return { color: RAIL_COLORS.ok, rank: 1 }
  }
  if (m.kind === 'transition') return { color: RAIL_COLORS.transition, rank: 3 }
  return { color: RAIL_COLORS.route, rank: 2 }
}

/**
 * Thin markers to what the scrubber can show: everything that lands in the
 * same `bucketPx`-wide slot becomes one group (500 requests on a 600 px rail
 * stay clickable). Markers must be sorted by offset.
 */
export function thinMarkers(
  markers: RailMarker[],
  total: number,
  widthPx: number,
  bucketPx = 6
): MarkerGroup[] {
  const groups: MarkerGroup[] = []
  if (!(total > 0) || markers.length === 0) return groups
  const slots = Math.max(1, Math.floor(Math.max(widthPx, 1) / bucketPx))
  let slot = -1
  let rank = -1
  for (const m of markers) {
    const s = Math.min(slots - 1, Math.floor((m.offset / total) * slots))
    const tone = markerTone(m)
    const g = groups[groups.length - 1]
    if (g && s === slot) {
      g.markers.push(m)
      if (tone.rank > rank) {
        rank = tone.rank
        g.color = tone.color
      }
      continue
    }
    slot = s
    rank = tone.rank
    groups.push({ offset: m.offset, left: m.offset / total, markers: [m], color: tone.color })
  }
  return groups
}

const KIND_WORD: Record<RailKind, string> = {
  request: 'request',
  error: 'error',
  route: 'page',
  transition: 'transition'
}

/** Hover text for a group: one marker reads as itself; a cluster lists its first few. */
export function groupTip(g: MarkerGroup, max = 6): string {
  if (g.markers.length === 1) return `${fmtClock(g.offset)} · ${g.markers[0].label}`
  const counts = new Map<RailKind, number>()
  for (const m of g.markers) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1)
  const summary = [...counts]
    .map(([k, n]) => `${n} ${KIND_WORD[k]}${n === 1 ? '' : 's'}`)
    .join(', ')
  const lines = g.markers.slice(0, max).map((m) => `${fmtClock(m.offset)} ${m.label}`)
  const more = g.markers.length > max ? [`… ${g.markers.length - max} more`] : []
  return [`${fmtClock(g.offset)} · ${summary}`, ...lines, ...more].join('\n')
}

// ── Replay context: route / console / network custom events (#1357) ─────────

export interface RouteEntry {
  offset: number
  text: string
}

export interface ConsoleEntry {
  offset: number
  /** warn | error — and info on recordings made before #1357. */
  level: string
  text: string
}

export interface NetworkEntry {
  offset: number
  method: string
  route: string
  /** 0 = the request never got an answer (network error, aborted). */
  status: number
  duration_ms: number | null
}

/** A socket event the page received or a connection change (#2476). */
export interface SocketEntry {
  offset: number
  kind: 'event' | 'connection' | 'truncated'
  name: string
  room?: string
  ids?: string[]
  n?: number
  fields?: string[]
  detail?: string
}

export interface ReplayContext {
  routes: RouteEntry[]
  console: ConsoleEntry[]
  network: NetworkEntry[]
  socket: SocketEntry[]
}

type CustomEventLike = {
  type?: number
  timestamp?: number
  data?: { tag?: string; payload?: Record<string, unknown> }
} | null

/**
 * The recorder's custom events (rrweb type 5) → what the player lists:
 * `route`, `console` and `request` tags, each as an offset from `first`.
 */
export function parseReplayContext(events: unknown[], first: number): ReplayContext {
  const ctx: ReplayContext = { routes: [], console: [], network: [], socket: [] }
  for (const e of events as CustomEventLike[]) {
    if (e?.type !== 5 || !e.data?.tag || typeof e.timestamp !== 'number') continue
    const offset = Math.max(0, e.timestamp - first)
    const p = e.data.payload ?? {}
    if (e.data.tag === 'route') {
      ctx.routes.push({ offset, text: String(p.path ?? '') })
    } else if (e.data.tag === 'console') {
      ctx.console.push({ offset, level: String(p.level ?? 'info'), text: String(p.msg ?? '') })
    } else if (e.data.tag === 'request') {
      const d = Number(p.duration_ms)
      ctx.network.push({
        offset,
        method: String(p.method ?? 'GET'),
        route: String(p.route ?? ''),
        status: Number(p.status) || 0,
        duration_ms: p.duration_ms != null && Number.isFinite(d) ? d : null
      })
    } else if (e.data.tag === 'socket') {
      const strs = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
      const kind = p.kind === 'connection' || p.kind === 'truncated' ? p.kind : 'event'
      ctx.socket.push({
        offset,
        kind,
        name: String(p.name ?? ''),
        room: typeof p.room === 'string' ? p.room : undefined,
        ids: strs(p.ids),
        n: typeof p.n === 'number' ? p.n : undefined,
        fields: strs(p.fields),
        detail: typeof p.detail === 'string' ? p.detail : undefined
      })
    }
  }
  const byOffset = (a: { offset: number }, b: { offset: number }) => a.offset - b.offset
  ctx.routes.sort(byOffset)
  ctx.console.sort(byOffset)
  ctx.network.sort(byOffset)
  ctx.socket.sort(byOffset)
  return ctx
}

/**
 * Live follow: add the entries parsed from freshly streamed events. Returns
 * `ctx` itself when nothing is new, so a quiet poll does not re-render the panel.
 */
export function appendReplayContext(ctx: ReplayContext, more: ReplayContext): ReplayContext {
  if (!more.routes.length && !more.console.length && !more.network.length && !more.socket.length)
    return ctx
  const merge = <T extends { offset: number }>(a: T[], b: T[]) =>
    b.length ? [...a, ...b].sort((x, y) => x.offset - y.offset) : a
  return {
    routes: merge(ctx.routes, more.routes),
    console: merge(ctx.console, more.console),
    network: merge(ctx.network, more.network),
    socket: merge(ctx.socket, more.socket)
  }
}

/** Index of the last entry at or before `time` (entries sorted by offset); −1 before the first. */
export function activeIndex(entries: Array<{ offset: number }>, time: number): number {
  let lo = 0
  let hi = entries.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (entries[mid].offset <= time) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}

/** Tailwind text colour for an HTTP status in the network list. */
export function statusClass(status: number): string {
  if (status === 0 || status >= 500) return 'text-red-500'
  if (status >= 400) return 'text-amber-500'
  if (status >= 300) return 'text-slate-400'
  return 'text-emerald-600 dark:text-emerald-400'
}
