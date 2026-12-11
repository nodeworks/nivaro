import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { sqlDialect } from '../db/sql-dialect.js'
import { hasColumn } from '../lib/column-probe.js'

/**
 * The People page Day view's extra lanes (#1367 follow-up, 2026-12-10): what the person did
 * besides moving records — edits, comments, files they downloaded, queries they ran and the
 * writes the app refused — plus the week overview. Read for one person over one day window;
 * every lane is capped and names itself in `capped` when it hits the cap. Administrators only
 * (the route is requireAdmin and logs the read).
 */

export const EXTRA_DAY_CAPS = {
  edits: 3000,
  comments: 500,
  downloads: 500,
  queries: 500,
  blocked: 500
} as const

export interface DayEdit {
  id: number
  at: string
  action: 'create' | 'update' | 'delete'
  collection: string
  item: string | null
  /** A bulk run / import / flow writes many rows under one key: the view folds them. */
  group: string | null
  /** The chain of the request that wrote it: a move's own side effects share its chain. */
  chain: string | null
  origin: string | null
}
export interface DayComment {
  id: number
  at: string
  collection: string
  item: string
  field: string | null
  /** The first 140 characters of the comment, tags removed. */
  text: string
}
export interface DayDownload {
  id: number
  at: string
  collection: string | null
  item: string | null
  name: string | null
  file: string | null
}
export interface DayQuery {
  id: number
  at: string
  query: string
  name: string | null
}
export interface DayBlocked {
  at: string
  method: string
  path: string
  status: number
  /** The refusal as the app gave it (first 200 characters). */
  reason: string | null
  collection: string | null
}

const iso = (v: Date | string) => new Date(v).toISOString()
const plain = (html: string | null | undefined) =>
  String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)

type Capped = Set<string>
const mark = <T>(rows: T[], cap: number, name: string, capped: Capped) => {
  if (rows.length >= cap) capped.add(name)
  return rows
}

export async function readDayEdits(
  userId: string,
  start: Date,
  end: Date,
  capped: Capped
): Promise<DayEdit[]> {
  const [withGroup, withChain, withOrigin] = await Promise.all([
    hasColumn('nivaro_activity', 'group_key'),
    hasColumn('nivaro_activity', 'chain_id'),
    hasColumn('nivaro_activity', 'origin')
  ])
  const rows = (await db('nivaro_activity')
    .where('user', userId)
    .where('timestamp', '>=', start)
    .where('timestamp', '<', end)
    .whereIn('action', ['create', 'update', 'delete'])
    .orderBy('timestamp', 'asc')
    .limit(EXTRA_DAY_CAPS.edits)
    .select(
      'id',
      'timestamp',
      'action',
      'collection',
      'item',
      ...(withGroup ? ['group_key'] : []),
      ...(withChain ? ['chain_id'] : []),
      ...(withOrigin ? ['origin'] : [])
    )) as Array<{
    id: number
    timestamp: Date
    action: DayEdit['action']
    collection: string | null
    item: string | null
    group_key?: string | null
    chain_id?: string | null
    origin?: string | null
  }>
  return mark(rows, EXTRA_DAY_CAPS.edits, 'edits', capped)
    .filter((r) => r.collection)
    .map((r) => ({
      id: Number(r.id),
      at: iso(r.timestamp),
      action: r.action,
      collection: String(r.collection),
      item: r.item != null && r.item !== '' ? String(r.item) : null,
      group: r.group_key ?? null,
      chain: r.chain_id ?? null,
      origin: r.origin ?? null
    }))
}

export async function readDayComments(
  userId: string,
  start: Date,
  end: Date,
  capped: Capped
): Promise<DayComment[]> {
  const withField = await hasColumn('nivaro_comments', 'field')
  const withDeleted = await hasColumn('nivaro_comments', 'deleted_at')
  const q = db('nivaro_comments')
    .where('user', userId)
    .where('created_at', '>=', start)
    .where('created_at', '<', end)
    .orderBy('created_at', 'asc')
    .limit(EXTRA_DAY_CAPS.comments)
    .select('id', 'created_at', 'collection', 'item', 'text', ...(withField ? ['field'] : []))
  if (withDeleted) q.whereNull('deleted_at')
  const rows = (await q) as Array<{
    id: number
    created_at: Date
    collection: string
    item: string | number
    text: string | null
    field?: string | null
  }>
  return mark(rows, EXTRA_DAY_CAPS.comments, 'comments', capped).map((r) => ({
    id: Number(r.id),
    at: iso(r.created_at),
    collection: String(r.collection),
    item: String(r.item),
    field: r.field ?? null,
    text: plain(r.text)
  }))
}

export async function readDayDownloads(
  userId: string,
  start: Date,
  end: Date,
  capped: Capped
): Promise<DayDownload[]> {
  const rows = (await db('nivaro_activity')
    .where('user', userId)
    .where('action', 'file-download')
    .where('timestamp', '>=', start)
    .where('timestamp', '<', end)
    .orderBy('timestamp', 'asc')
    .limit(EXTRA_DAY_CAPS.downloads)
    .select('id', 'timestamp', 'collection', 'item', 'comment')) as Array<{
    id: number
    timestamp: Date
    collection: string | null
    item: string | null
    comment: string | null
  }>
  return mark(rows, EXTRA_DAY_CAPS.downloads, 'downloads', capped).map((r) => {
    let meta: { file?: unknown; name?: unknown } = {}
    try {
      meta = JSON.parse(r.comment ?? '{}') ?? {}
    } catch {
      meta = {}
    }
    return {
      id: Number(r.id),
      at: iso(r.timestamp),
      collection: r.collection ?? null,
      item: r.item != null && r.item !== '' ? String(r.item) : null,
      name: typeof meta.name === 'string' ? meta.name.slice(0, 200) : null,
      file: typeof meta.file === 'string' ? meta.file : null
    }
  })
}

export async function readDayQueries(
  userId: string,
  start: Date,
  end: Date,
  capped: Capped
): Promise<DayQuery[]> {
  const rows = (await db('nivaro_activity')
    .where('user', userId)
    .where('action', 'run')
    .where('collection', 'nivaro_custom_queries')
    .where('timestamp', '>=', start)
    .where('timestamp', '<', end)
    .orderBy('timestamp', 'asc')
    .limit(EXTRA_DAY_CAPS.queries)
    .select('id', 'timestamp', 'item')) as Array<{ id: number; timestamp: Date; item: string }>
  mark(rows, EXTRA_DAY_CAPS.queries, 'queries', capped)
  const ids = [...new Set(rows.map((r) => String(r.item)).filter((s) => /^\d+$/.test(s)))]
  const names = new Map<string, string>()
  if (ids.length) {
    const q = (await db('nivaro_custom_queries')
      .whereIn('id', ids.slice(0, 500).map(Number))
      .select('id', 'name')
      .catch(() => [])) as Array<{ id: number; name: string | null }>
    for (const r of q) if (r.name) names.set(String(r.id), r.name)
  }
  return rows.map((r) => ({
    id: Number(r.id),
    at: iso(r.timestamp),
    query: String(r.item),
    name: names.get(String(r.item)) ?? null
  }))
}

/** Writes the app refused the person (not sign-in noise): what they were stopped from doing. */
export async function readDayBlocked(
  userId: string,
  start: Date,
  end: Date,
  capped: Capped
): Promise<DayBlocked[]> {
  const withError = await hasColumn('nivaro_api_logs', 'error')
  const withCollection = await hasColumn('nivaro_api_logs', 'collection')
  const rows = (await db('nivaro_api_logs')
    .where('user', userId)
    .where('created_at', '>=', start)
    .where('created_at', '<', end)
    .whereIn('status', [400, 403, 409, 422, 423, 428])
    .whereNot('method', 'GET')
    // A batch read by POST is a read; a ping that answers 4xx is noise.
    .whereNot('path', 'like', '%/batch-read%')
    .whereNot('path', 'like', '%/presence/%')
    .orderBy('created_at', 'asc')
    .limit(EXTRA_DAY_CAPS.blocked)
    .select(
      'created_at',
      'method',
      'path',
      'status',
      ...(withError ? ['error'] : []),
      ...(withCollection ? ['collection'] : [])
    )) as Array<{
    created_at: Date
    method: string
    path: string
    status: number
    error?: string | null
    collection?: string | null
  }>
  return mark(rows, EXTRA_DAY_CAPS.blocked, 'blocked', capped).map((r) => ({
    at: iso(r.created_at),
    method: String(r.method),
    path: String(r.path).split('?')[0].slice(0, 200),
    status: Number(r.status),
    reason: r.error ? String(r.error).slice(0, 200) : null,
    collection: r.collection ?? null
  }))
}

// ─── Week overview ───────────────────────────────────────────────────────────

export interface WeekDay {
  date: string
  /** Requests per hour of that day (24 numbers, the viewer's hours). */
  hours: number[]
  /** Things they did per hour (logged actions, moves, page visits): the request log is kept for
   *  a short time on some instances, so the grid never goes blank on a busy day. */
  activity: number[]
  requests: number
  /** Logged actions that day (reads left out). */
  actions: number
  moves: number
  pages: number
}

/**
 * Seven days ending on `endDate` (inclusive) in the viewer's zone: requests and things done per
 * hour, plus the day's actions, moves and pages. One grouped statement per source; nothing per row leaves the database.
 */
export async function loadPersonWeek(
  userId: string,
  endDate: string,
  tzOffset: number
): Promise<WeekDay[]> {
  const [y, m, d] = endDate.split('-').map(Number)
  const endUtc = Date.UTC(y, m - 1, d + 1) + tzOffset * 60_000
  const start = new Date(endUtc - 7 * 86_400_000)
  const end = new Date(endUtc)
  const dialect = sqlDialect(db)
  // Hours since the window start, per row: `??` = the timestamp column, `?` = the start.
  const hourOf = (): { sql: string; startFirst: boolean } =>
    dialect === 'mssql'
      ? { sql: 'DATEDIFF(hour, ?, ??)', startFirst: true }
      : dialect === 'pg'
        ? {
            sql: 'FLOOR(EXTRACT(EPOCH FROM (?? - CAST(? AS timestamptz))) / 3600)',
            startFirst: false
          }
        : dialect === 'mysql'
          ? { sql: 'TIMESTAMPDIFF(HOUR, ?, ??)', startFirst: true }
          : { sql: 'CAST((julianday(??) - julianday(?)) * 24 AS INTEGER)', startFirst: false }
  const grouped = async (table: string, col: string, notActions?: string[]) => {
    const h = hourOf()
    const skip = notActions?.length
      ? ` AND action NOT IN (${notActions.map(() => '?').join(', ')})`
      : ''
    const sql = `SELECT h, COUNT(*) AS n FROM (SELECT ${h.sql} AS h FROM ?? WHERE ?? = ? AND ?? >= ? AND ?? < ?${skip}) x GROUP BY h`
    const bind = [
      ...(h.startFirst ? [start, col] : [col, start]),
      table,
      'user',
      userId,
      col,
      start,
      col,
      end,
      ...(notActions ?? [])
    ]
    const rows = rawRows<{ h: number | string; n: number | string }>(await db.raw(sql, bind))
    return rows.map((r) => ({ h: Number(r.h), n: Number(r.n) }))
  }
  const [reqs, acts, moves, pages] = await Promise.all([
    grouped('nivaro_api_logs', 'created_at').catch(() => []),
    grouped('nivaro_activity', 'timestamp', ['read', 'person-day-read']).catch(() => []),
    grouped('nivaro_workflow_history', 'timestamp').catch(() => []),
    grouped('nivaro_admin_journeys', 'entered_at').catch(() => [])
  ])
  const days: WeekDay[] = []
  for (let i = 0; i < 7; i++) {
    const dayStart = new Date(start.getTime() + i * 86_400_000 - tzOffset * 60_000)
    days.push({
      date: dayStart.toISOString().slice(0, 10),
      hours: Array.from({ length: 24 }, () => 0),
      activity: Array.from({ length: 24 }, () => 0),
      requests: 0,
      actions: 0,
      moves: 0,
      pages: 0
    })
  }
  const put = (
    rows: Array<{ h: number; n: number }>,
    fn: (d: WeekDay, h: number, n: number) => void
  ) => {
    for (const r of rows) {
      if (!(r.h >= 0 && r.h < 168)) continue
      fn(days[Math.floor(r.h / 24)], r.h % 24, r.n)
    }
  }
  put(reqs, (day, h, n) => {
    day.hours[h] += n
    day.requests += n
  })
  put(acts, (day, h, n) => {
    day.activity[h] += n
    day.actions += n
  })
  put(moves, (day, h, n) => {
    day.activity[h] += n
    day.moves += n
  })
  put(pages, (day, h, n) => {
    day.activity[h] += n
    day.pages += n
  })
  return days
}
