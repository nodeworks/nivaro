import { isMssql } from '../db/dialect.js'
import { db } from '../db/index.js'

/**
 * Idle or stuck (#1394) — presence has three states, not two:
 *
 *   active  — input recently, and things are moving
 *   idle    — no input (the existing rule: the client's is_idle flag weighed
 *             against last_active, /presence/online's classifier)
 *   stuck   — input in the last five minutes, but the same route and nothing
 *             that changed anything (a save, a transition, any write request)
 *             for ten minutes: the person is at the keyboard and not getting
 *             anywhere — the moment someone could help. Only on a record page
 *             or a new-record form: on a list, reading and filtering without
 *             saving is the work. A new search or filter (a GET whose query
 *             the page had not asked before) counts as progress too.
 *
 * Computed from what the server already has, no new state:
 *   route since   — the newest nivaro_admin_journeys row (page:at, admin AND
 *                   portal since #1391): the last time they changed route
 *   last change   — the newest non-GET, non-failed request of theirs in
 *                   nivaro_api_logs, minus the writes a page makes on its own
 *                   (presence beats, recording uploads, telemetry)
 * Two grouped reads, and only for people who are active right now.
 */

/** Matches the client's own threshold (packages/shared/src/lib/idle.ts). */
const IDLE_AFTER_MS = 5 * 60_000

/**
 * The idle half of the classifier (/presence/online's rule). The flag is a
 * client's claim; last_active is when it last saw real input. Trusting the
 * flag alone left people idle forever whenever a client wrote presence
 * without reporting it. Idle when the client says so OR its last real input
 * is stale — recent activity wins in both directions. "Appear away" beats
 * activity.
 */
export function presenceRowIdle(
  r: Record<string, unknown>,
  away: boolean,
  now = Date.now()
): boolean {
  if (away) return true
  const flag = r.is_idle === true || r.is_idle === 1
  const active = r.last_active ? new Date(r.last_active as string).getTime() : 0
  if (active && now - active > IDLE_AFTER_MS) return true
  if (!flag) return false
  if (!active) return true
  return now - active > IDLE_AFTER_MS
}

/** "Appear away" (preferences.presence_override) — the same rule /online applies. */
export function presenceOverrideAway(prefs: Record<string, unknown>): boolean {
  const po = prefs.presence_override as { mode?: string; until?: string | null } | null | undefined
  if (!po || po.mode !== 'away') return false
  return !(po.until && new Date(po.until).getTime() < Date.now())
}

/** Do not disturb (preferences.dnd, #2114): on until `until`, or until switched off. */
export function dndActive(prefs: Record<string, unknown>, now = Date.now()): boolean {
  const d = prefs.dnd as { until?: string | null } | null | undefined
  if (!d || typeof d !== 'object') return false
  return !(d.until && new Date(d.until).getTime() <= now)
}

/** Stuck needs a deliberate input (a key, click or tap) this recent. */
export const STUCK_INPUT_MS = 5 * 60_000
/** Same page, nothing changed, this long → stuck. */
export const STUCK_AFTER_MS = 10 * 60_000
/**
 * …and no longer than this. Stuck is "at the keyboard and not getting anywhere, right now" — a
 * moment someone could help. Three hours on one record with nothing saved is a page left open,
 * not a person struggling (EFP prod 2026-12-03: "stuck for 3h 20m" on a tab open since 2:43 PM).
 * Past the cap the person reads as active, or idle by the idle rule.
 */
export const STUCK_MAX_MS = 45 * 60_000

export type PresenceState = 'active' | 'idle' | 'stuck'

export interface StuckInput {
  now: number
  /** The existing idle verdict (flag + last_active + "appear away"). */
  idle: boolean
  /** Last real input of any kind (mousemove and scroll included), epoch ms. */
  lastActive: number | null
  /**
   * Last deliberate input (key, click, tap — user_presence.last_input), epoch ms. Undefined or
   * null when the client does not report it (older builds): lastActive stands in, the old rule.
   */
  lastInput?: number | null
  /** Last route change, epoch ms. */
  routeSince: number | null
  /** Last request that changed something, epoch ms. */
  lastChangeAt: number | null
}

/** The input time the stuck rule weighs: the deliberate one when the client reports it. */
export function stuckInputAt(p: { lastActive: number | null; lastInput?: number | null }) {
  return p.lastInput ?? p.lastActive
}

export function classifyPresence(i: StuckInput): {
  state: PresenceState
  stuck_minutes: number | null
} {
  if (i.idle) return { state: 'idle', stuck_minutes: null }
  const input = stuckInputAt(i)
  if (input == null || i.now - input > STUCK_INPUT_MS) {
    return { state: 'active', stuck_minutes: null }
  }
  if (i.routeSince == null) return { state: 'active', stuck_minutes: null }
  const since = Math.max(i.routeSince, i.lastChangeAt ?? 0)
  const on = i.now - since
  if (on < STUCK_AFTER_MS || on > STUCK_MAX_MS) return { state: 'active', stuck_minutes: null }
  return { state: 'stuck', stuck_minutes: Math.floor(on / 60_000) }
}

/** Writes a page makes on its own — none of them is the person getting anywhere. */
export const BACKGROUND_WRITE_PATHS = [
  '/api/items/user_presence',
  '/api/presence/',
  '/api/session-recordings/',
  '/api/rum',
  '/api/issues/client',
  '/api/auth/',
  '/api/notifications/',
  '/api/chat/typing',
  '/api/users/me/preferences'
]

/** True when a request (method + path) counts as changing something. */
export function isChangeRequest(method: string, path: string, status: number): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) return false
  if (status >= 400) return false
  return !BACKGROUND_WRITE_PATHS.some((p) => path.startsWith(p))
}

const ms = (v: unknown): number | null => {
  if (v == null) return null
  const t = new Date(v as string).getTime()
  return Number.isFinite(t) ? t : null
}

/** A record page or a new-record form (`/records|collections/<collection>/<id|new>`). */
export function isRecordPagePath(path: string | null | undefined): boolean {
  if (!path) return false
  return /^\/(?:records|collections)\/[A-Za-z0-9_]+\/[^/?#]+/.test(path)
}

/** How long after arriving a page's own reads count as loading it, not as a search. */
export const SEARCH_SETTLE_MS = 60_000
/** How far back the search read looks for what a page already asked. */
const SEARCH_LOOKBACK_MS = 2 * 3_600_000

/**
 * The newest search or filter change among one person's reads (rows oldest
 * first): a GET whose path + query was not asked before since they arrived.
 * A page re-polling the same filter is not progress; the reads it makes while
 * loading (the first minute of the window) are its baseline, not a change.
 */
export function lastSearchChange(
  rows: ReadonlyArray<{ path: string; query: string | null; at: number }>,
  windowStart: number
): number | null {
  const seen = new Set<string>()
  let last: number | null = null
  for (const r of rows) {
    if (r.at < windowStart) continue
    const key = `${r.path}?${r.query ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    if (r.at > windowStart + SEARCH_SETTLE_MS) last = r.at
  }
  return last
}

/** Upper-cased ids of the people whose current page (newest journey row) is a record page. */
async function currentRecordPages(
  ids: string[],
  routeSince: Map<string, number | null>
): Promise<Set<string>> {
  const out = new Set<string>()
  const times = ids
    .map((id) => routeSince.get(id.toUpperCase()))
    .filter((t): t is number => t != null)
  if (times.length === 0) return out
  // Rows from the oldest newest-arrival on: for each person that is their newest row (and,
  // for people who moved since, a few later ones — the newest per person wins below).
  const rows = (await db('nivaro_admin_journeys')
    .whereIn('user', ids)
    .where('entered_at', '>=', new Date(Math.min(...times) - 1000))
    .select('user', 'path', 'entered_at')) as Array<{
    user: string
    path: string
    entered_at: unknown
  }>
  const newest = new Map<string, { at: number; path: string }>()
  for (const r of rows) {
    const key = String(r.user).toUpperCase()
    const at = ms(r.entered_at) ?? 0
    const cur = newest.get(key)
    if (!cur || at >= cur.at) newest.set(key, { at, path: String(r.path ?? '') })
  }
  for (const [key, v] of newest) if (isRecordPagePath(v.path)) out.add(key)
  return out
}

/** Upper-cased id → the newest search/filter change since they arrived on the page. */
async function lastSearchChanges(
  ids: string[],
  routeSince: Map<string, number | null>,
  now: number
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  try {
    const start = (id: string) =>
      Math.max(routeSince.get(id.toUpperCase()) ?? now, now - SEARCH_LOOKBACK_MS)
    const from = Math.min(...ids.map(start))
    const rows = (await db('nivaro_api_logs')
      .whereIn('user', ids)
      .where('created_at', '>=', new Date(from))
      .where('method', 'GET')
      .where('status', '<', 400)
      .where(
        (q) => void q.where('query', 'like', '%search=%').orWhere('query', 'like', '%filter=%')
      )
      .orderBy('created_at', 'asc')
      .limit(5000)
      .select('user', 'path', 'query', 'created_at')) as Array<{
      user: string
      path: string
      query: string | null
      created_at: unknown
    }>
    const byUser = new Map<string, Array<{ path: string; query: string | null; at: number }>>()
    for (const r of rows) {
      const key = String(r.user).toUpperCase()
      const list = byUser.get(key) ?? []
      list.push({ path: String(r.path ?? ''), query: r.query ?? null, at: ms(r.created_at) ?? 0 })
      byUser.set(key, list)
    }
    for (const id of ids) {
      const key = id.toUpperCase()
      const at = lastSearchChange(byUser.get(key) ?? [], start(id))
      if (at != null) out.set(key, at)
    }
  } catch {
    /* no search signal — writes alone decide */
  }
  return out
}

/** One person for stuckMinutes: the idle verdict and both input times, epoch ms. */
export interface StuckPerson {
  id: string
  idle: boolean
  lastActive: number | null
  /** user_presence.last_input; null when the client does not report it. */
  lastInput?: number | null
}

/** A presence row's input times, epoch ms (last_input is null on rows older clients wrote). */
export function presenceRowInputs(r: Record<string, unknown>): {
  lastActive: number | null
  lastInput: number | null
} {
  return { lastActive: ms(r.last_active), lastInput: ms(r.last_input) }
}

/**
 * The stuck verdict for people already classified active/idle. Returns
 * upper-cased id → minutes stuck, for the stuck ones only. Never throws: a
 * missing table or a failed read just means nobody reads as stuck.
 */
export async function stuckMinutes(
  people: ReadonlyArray<StuckPerson>,
  now = Date.now()
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const active = people.filter((p) => {
    const input = stuckInputAt(p)
    return !p.idle && input != null && now - input <= STUCK_INPUT_MS
  })
  if (active.length === 0) return out
  try {
    const ids = active.map((p) => p.id).slice(0, 500)
    const routeRows = (await db('nivaro_admin_journeys')
      .whereIn('user', ids)
      .where('entered_at', '>', new Date(now - 8 * 3_600_000))
      .groupBy('user')
      .select('user')
      .max({ since: 'entered_at' })) as Array<{ user: string; since: unknown }>
    const routeSince = new Map(routeRows.map((r) => [String(r.user).toUpperCase(), ms(r.since)]))
    // Only people on one route for ten minutes need the request read.
    const candidates = ids.filter((id) => {
      const t = routeSince.get(id.toUpperCase())
      return t != null && now - t >= STUCK_AFTER_MS
    })
    if (candidates.length === 0) return out
    // Only a record or form page can read as stuck: on a list, reading and
    // filtering without saving is the work, not being blocked.
    const recordPage = await currentRecordPages(candidates, routeSince)
    const onRecord = candidates.filter((id) => recordPage.has(id.toUpperCase()))
    if (onRecord.length === 0) return out
    // WITH (NOLOCK) on SQL Server: the request log is the hottest append table there is, and
    // this read's page S locks deadlocked with its inserts on prod (2026-11-10 11:42 AM, 2:09 PM:
    // two victims, 76 presence answers at 2–10 s). A dirty read can at most see a write a moment
    // early — fine for "when did this person last save".
    const changeRows = (await db
      .from(isMssql(db) ? db.raw('?? WITH (NOLOCK)', ['nivaro_api_logs']) : 'nivaro_api_logs')
      .whereIn('user', onRecord)
      // Back as far as the cap: a save 30 minutes ago on a page open for three hours is stuck
      // for 30 minutes, and without that save in view the page would read as open three hours.
      .where('created_at', '>', new Date(now - STUCK_MAX_MS - 60_000))
      .whereIn('method', ['POST', 'PUT', 'PATCH', 'DELETE'])
      .where('status', '<', 400)
      .where((q) => {
        for (const p of BACKGROUND_WRITE_PATHS) q.whereNot('path', 'like', `${p}%`)
      })
      .groupBy('user')
      .select('user')
      .max({ at: 'created_at' })) as Array<{ user: string; at: unknown }>
    const lastChange = new Map(changeRows.map((r) => [String(r.user).toUpperCase(), ms(r.at)]))
    const lastSearch = await lastSearchChanges(onRecord, routeSince, now)
    for (const p of active) {
      const key = p.id.toUpperCase()
      if (!onRecord.some((c) => c.toUpperCase() === key)) continue
      const v = classifyPresence({
        now,
        idle: false,
        lastActive: p.lastActive,
        lastInput: p.lastInput ?? null,
        routeSince: routeSince.get(key) ?? null,
        lastChangeAt: Math.max(lastChange.get(key) ?? 0, lastSearch.get(key) ?? 0) || null
      })
      if (v.state === 'stuck' && v.stuck_minutes != null) out.set(key, v.stuck_minutes)
    }
  } catch {
    /* presence decoration — never fail the caller over it */
  }
  return out
}

/** collection name → a heading a person would recognise. */
function titleCase(s: string): string {
  return s.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/**
 * The page text for a presence row. A record page reads "Requests › REQ-1234" when the viewer
 * could read that record, and just "Requests" when not — never the raw id. A new-record form
 * reads "Requests › New". Other routes read as their first segment ("Sla Rules"), with the rest
 * of the path dropped.
 */
export function presencePageLabel(
  path: string | null | undefined,
  labels: Map<string, string>
): string | null {
  if (!path) return null
  const m = /^\/(?:records|collections)\/([A-Za-z0-9_]+)(?:\/([^/?#]+))?/.exec(path)
  if (m) {
    if (m[2] === 'new') return `${titleCase(m[1])} › New`
    const label = m[2] ? labels.get(`${m[1]}:${m[2]}`) : undefined
    return label ? `${titleCase(m[1])} › ${label}` : titleCase(m[1])
  }
  const q = /^\/(?:admin\/)?queues\/([^/?#]+)/.exec(path)
  if (q) {
    const name = labels.get(`queue:${q[1].toUpperCase()}`)
    if (name) return `Queues › ${name}`
  }
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean)
  const first = parts[0]
  if (!first) return 'Home'
  const section = titleCase(first.replace(/[-_]/g, ' '))
  // "/admin/imports" reads "Admin › Imports", not just "Admin" (2026-11-09). A second segment that
  // is an id (number, uuid, long token) stays out — it names a record, not a page.
  const sub = parts[1]
  if (!sub || isIdLikeSegment(sub)) return section
  return `${section} › ${titleCase(decodeSegment(sub).replace(/[-_]/g, ' '))}`
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

/** A path segment that names a record rather than a page. */
export function isIdLikeSegment(seg: string): boolean {
  return (
    /^\d+$/.test(seg) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
    /^[A-Za-z0-9_-]{20,}$/.test(seg) ||
    (/\d/.test(seg) && /^[A-Z0-9-]+$/.test(seg)) // friendly ids like CM26-80332
  )
}

/**
 * "CM26-80332" for a record page whose label resolved, else the same page text the presence
 * line shows ("Workflows", "Workflows › New") — never the raw route, which read as a different
 * place from the page line under the person's name.
 */
export function stuckLabel(
  path: string | null | undefined,
  recordLabels: Map<string, string>
): string | null {
  if (!path) return null
  const m = /^\/(?:records|collections)\/([A-Za-z0-9_]+)\/([^/?#]+)/.exec(path)
  if (m) {
    const label = recordLabels.get(`${m[1]}:${m[2]}`)
    if (label) return label
  }
  return presencePageLabel(path, recordLabels)
}

/**
 * One person's stuck state for a viewer (the people page, the team view):
 * null unless the viewer may know it — an admin, or the person's manager —
 * and the person is online and stuck. The label resolves a record page to
 * its friendly id as the viewer may read it.
 */
export async function stuckForViewer(
  person: { id: string; manager_id?: string | null },
  presenceRow: Record<string, unknown> | undefined,
  viewer: { id: string; isAdmin: boolean },
  opts: { away?: boolean; online: boolean }
): Promise<{ minutes: number; label: string | null } | null> {
  if (!opts.online || !presenceRow) return null
  const isManager =
    !!person.manager_id && String(person.manager_id).toUpperCase() === viewer.id.toUpperCase()
  if (!viewer.isAdmin && !isManager) return null
  const idle = presenceRowIdle(presenceRow, !!opts.away)
  const minutes = (
    await stuckMinutes([{ id: person.id, idle, ...presenceRowInputs(presenceRow) }])
  ).get(person.id.toUpperCase())
  if (minutes == null) return null
  const path = (presenceRow.current_path as string | null) ?? null
  let labels = new Map<string, string>()
  try {
    const viewerUser = await db('nivaro_users').where({ id: viewer.id }).first()
    if (viewerUser && path) {
      const { resolveRecordLabels } = await import('../routes/presence.js')
      labels = await resolveRecordLabels([path], viewerUser)
    }
  } catch {
    /* the raw path still says where */
  }
  return { minutes, label: stuckLabel(path, labels) }
}

/**
 * The team view (#1394): who among these people is stuck right now. Online
 * means the /online window (last beat within 70s, not flagged offline).
 * The caller decides who may see it (the manager of these people, or an admin).
 */
export async function stuckForPeople(
  ids: string[],
  viewerId: string
): Promise<Map<string, { minutes: number; label: string | null }>> {
  const out = new Map<string, { minutes: number; label: string | null }>()
  if (ids.length === 0) return out
  try {
    const [rows, prefRows] = await Promise.all([
      db('user_presence')
        .whereIn('user_id', ids.slice(0, 500))
        .where('last_seen', '>=', new Date(Date.now() - 70_000))
        .where((q) => void q.where('is_online', true).orWhereNull('is_online')) as Promise<
        Array<Record<string, unknown>>
      >,
      db('nivaro_users').whereIn('id', ids.slice(0, 500)).select('id', 'preferences') as Promise<
        Array<{ id: string; preferences: unknown }>
      >
    ])
    const away = new Set<string>()
    for (const p of prefRows) {
      let prefs: Record<string, unknown> = {}
      try {
        prefs =
          typeof p.preferences === 'string'
            ? (JSON.parse(p.preferences) as Record<string, unknown>)
            : ((p.preferences as Record<string, unknown> | null) ?? {})
      } catch {
        prefs = {}
      }
      if (presenceOverrideAway(prefs)) away.add(String(p.id).toUpperCase())
    }
    const stuck = await stuckMinutes(
      rows.map((r) => ({
        id: String(r.user_id),
        idle: presenceRowIdle(r, away.has(String(r.user_id).toUpperCase())),
        ...presenceRowInputs(r)
      }))
    )
    if (stuck.size === 0) return out
    const stuckRows = rows.filter((r) => stuck.has(String(r.user_id).toUpperCase()))
    let labels = new Map<string, string>()
    try {
      const viewerUser = await db('nivaro_users').where({ id: viewerId }).first()
      if (viewerUser) {
        const { resolveRecordLabels } = await import('../routes/presence.js')
        labels = await resolveRecordLabels(
          stuckRows.map((r) => (r.current_path as string | null) ?? null),
          viewerUser
        )
      }
    } catch {
      /* raw paths still say where */
    }
    for (const r of stuckRows) {
      const key = String(r.user_id).toUpperCase()
      out.set(key, {
        minutes: stuck.get(key) as number,
        label: stuckLabel(r.current_path as string | null, labels)
      })
    }
  } catch {
    /* decoration only */
  }
  return out
}
