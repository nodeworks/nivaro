import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { likeEscape, notLikeCi } from '../../db/sql-dialect.js'
import { hasColumn } from '../../lib/column-probe.js'
import { apiLogSource } from '../api-log-source.js'
import { selectInChunks, whereInList } from '../db-batch.js'
import { isContinuationPart } from '../session-recording-chain.js'
import { routeTemplate } from '../traffic-entities.js'
import {
  activityRowWords,
  jsonObject,
  looksRaw,
  partnerRowWords,
  recordWords
} from './trail-words.js'

/**
 * Partner workspace insights for ADMINISTRATORS (routes/admin-partner-insights.ts, the Traffic
 * Map "Partner portals" lens): every organisation of a workspace — traffic from the request log,
 * a summary, a per-organisation trail and its replays / crashes. Admin readers only; nothing here
 * is ever answered to a partner (their own view is services/partner/insights.ts, which reads only
 * rows tagged with their organisation).
 *
 * People are the workspace's partner members (nivaro_partner_members ⨝ nivaro_partner_orgs of
 * the workspace), read once per call; request-log rows are read for those ids only, so staff rows
 * never appear. The request log carries no organisation: a person's requests count for the
 * organisation they belong to now. Telemetry rows (page views, recordings, issue occurrences)
 * carry `partner_org_id` (migration 607) and count for the organisation they were written under.
 * Every request-log read starts from apiLogSource (NOLOCK on SQL Server); id lists go through
 * whereInList inside selectInChunks.
 */

const CHUNK = 500
/** Request-log rows read for one traffic answer (newest first); past it the answer says so. */
const TRAFFIC_ROW_CAP = 50_000
/** Latency samples behind a summary's p50 / p95 (newest first). */
const SUMMARY_SAMPLE_CAP = 20_000
const LIST_CAP = 200

export type PartnerTrafficOrg = {
  org_id: string
  org_name: string
  people: number
  requests: number
  p50_ms: number | null
  p95_ms: number | null
  errors_4xx: number
  errors_5xx: number
  top_routes: Array<{ route: string; n: number; p95_ms: number | null }>
  persons: Array<{
    user_id: string
    name: string
    requests: number
    errors: number
    last_at: string
  }>
}

export type PartnerTraffic = {
  orgs: PartnerTrafficOrg[]
  /** The window held more rows than one answer reads (the newest TRAFFIC_ROW_CAP were counted). */
  truncated?: boolean
}

export type PartnerWorkspaceSummaryOrg = {
  org_id: string
  org_name: string
  status: string
  active_people: number
  sessions: number
  page_views: number
  requests: number
  p50_ms: number | null
  p95_ms: number | null
  errors_4xx: number
  errors_5xx: number
  crashes: number
  replays: number
  last_active_at: string | null
}

export type PartnerTrailRow = {
  at: string
  source: 'partner' | 'activity'
  action: string
  user_id: string | null
  user_name: string
  collection: string | null
  item: string | null
  /** The row in plain words, said after the person's name (services/partner/trail-words.ts). */
  summary: string
  /** A stored sentence that adds to `summary` (never a code or JSON); usually null. */
  text: string | null
}

export type PartnerSessions = {
  replays: Array<{
    id: string
    user_id: string
    user_name: string
    started_at: string | null
    ended_at: string | null
    event_count: number
    clip: boolean
  }>
  crashes: Array<{
    issue_id: number
    at: string | null
    user_id: string | null
    user_name: string
    screen: string
    title: string
  }>
}

type Member = {
  userId: string
  orgId: string
  orgName: string
  name: string
  status: string
  isOrgAdmin: boolean
}

const up = (v: unknown) => String(v ?? '').toUpperCase()
/** Epoch ms of a stored time (Date, epoch number, or text); NaN when it is none. */
const timeOf = (v: unknown): number =>
  v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v ?? ''))
const iso = (v: unknown): string | null => {
  if (v == null) return null
  const t = timeOf(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
const personName = (first: unknown, last: unknown, email: unknown): string =>
  [first, last]
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' ')
    .trim() || String(email ?? '')

/** The value at `q` (0–1) of `values` (nearest rank); null for none. */
export function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
}

/** Every partner member of the workspace with their organisation and name. */
async function workspaceMembers(workspaceId: string): Promise<Member[]> {
  const rows = (await db('nivaro_partner_members as m')
    .join('nivaro_partner_orgs as o', 'o.id', 'm.org_id')
    .leftJoin('nivaro_users as u', 'u.id', 'm.user_id')
    .where('o.workspace_id', workspaceId)
    .select(
      'm.user_id as user_id',
      'm.status as status',
      'm.is_org_admin as is_org_admin',
      'o.id as org_id',
      'o.name as org_name',
      'u.first_name as first_name',
      'u.last_name as last_name',
      'u.email as email'
    )) as Array<Record<string, unknown>>
  return rows.map((r) => ({
    userId: String(r.user_id),
    orgId: String(r.org_id),
    orgName: String(r.org_name ?? ''),
    name: personName(r.first_name, r.last_name, r.email),
    status: String(r.status ?? ''),
    isOrgAdmin: truthy(r.is_org_admin)
  }))
}

/** The organisations of the workspace (every status). */
async function workspaceOrgs(
  workspaceId: string
): Promise<Array<{ id: string; name: string; status: string }>> {
  const rows = (await db('nivaro_partner_orgs')
    .where('workspace_id', workspaceId)
    .orderBy('name')
    .select('id', 'name', 'status')) as Array<Record<string, unknown>>
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name ?? ''),
    status: String(r.status ?? '')
  }))
}

type LogRow = {
  user: unknown
  method: unknown
  path: unknown
  status: unknown
  latency_ms: unknown
  created_at: unknown
}

/** Request-log rows of `userIds` in [from, to), newest first, at most `cap` in all. */
async function logRows(
  userIds: string[],
  from: Date,
  to: Date,
  cap: number,
  columns: string[]
): Promise<{ rows: LogRow[]; truncated: boolean }> {
  // Chunks run one after another and the kept set is trimmed to `cap` after each, so one answer
  // never holds more than about 2 × cap rows however many members the workspace has.
  let kept: LogRow[] = []
  let truncated = false
  for (let i = 0; i < userIds.length; i += CHUNK) {
    const chunk = userIds.slice(i, i + CHUNK)
    const q = apiLogSource(db, 'l')
      .where('l.created_at', '>=', from)
      .where('l.created_at', '<', to)
      .orderBy('l.created_at', 'desc')
      .limit(cap + 1)
      .select(columns.map((c) => `l.${c}`))
    const rows = (await whereInList(q, 'l.user', chunk)) as LogRow[]
    kept = kept.concat(rows).sort((a, b) => timeOf(b.created_at) - timeOf(a.created_at))
    if (kept.length > cap) {
      truncated = true
      kept = kept.slice(0, cap)
    }
  }
  return { rows: kept, truncated }
}

/**
 * Request-log traffic of the workspace's partner people in [from, to), grouped by their
 * organisation: people, requests, p50 / p95 latency, 4xx / 5xx, top routes (method + path
 * template) and per person. Organisations with no request in the window are left out.
 */
export async function partnerTraffic(
  workspaceId: string,
  from: Date,
  to: Date
): Promise<PartnerTraffic> {
  const members = await workspaceMembers(workspaceId)
  if (members.length === 0) return { orgs: [] }
  const byUser = new Map(members.map((m) => [up(m.userId), m]))
  const { rows, truncated } = await logRows(
    members.map((m) => m.userId),
    from,
    to,
    TRAFFIC_ROW_CAP,
    ['user', 'method', 'path', 'status', 'latency_ms', 'created_at']
  )
  type Acc = {
    org: Member
    latencies: number[]
    e4: number
    e5: number
    routes: Map<string, number[]>
    persons: Map<string, { requests: number; errors: number; last: number }>
  }
  const orgs = new Map<string, Acc>()
  for (const r of rows) {
    const m = byUser.get(up(r.user))
    if (!m) continue
    let acc = orgs.get(m.orgId)
    if (!acc) {
      acc = { org: m, latencies: [], e4: 0, e5: 0, routes: new Map(), persons: new Map() }
      orgs.set(m.orgId, acc)
    }
    const status = Number(r.status)
    const ms = Number(r.latency_ms)
    const latency = Number.isFinite(ms) && ms >= 0 ? ms : null
    if (latency !== null) acc.latencies.push(latency)
    if (status >= 400 && status < 500) acc.e4++
    if (status >= 500) acc.e5++
    const route = routeTemplate(String(r.method ?? 'GET'), String(r.path ?? ''))
    const list = acc.routes.get(route) ?? []
    list.push(latency ?? 0)
    acc.routes.set(route, list)
    const at = timeOf(r.created_at)
    const p = acc.persons.get(m.userId) ?? { requests: 0, errors: 0, last: 0 }
    p.requests++
    if (status >= 400) p.errors++
    if (Number.isFinite(at) && at > p.last) p.last = at
    acc.persons.set(m.userId, p)
  }
  const out: PartnerTrafficOrg[] = [...orgs.values()].map((acc) => ({
    org_id: acc.org.orgId,
    org_name: acc.org.orgName,
    people: acc.persons.size,
    requests: [...acc.persons.values()].reduce((n, p) => n + p.requests, 0),
    p50_ms: percentile(acc.latencies, 0.5),
    p95_ms: percentile(acc.latencies, 0.95),
    errors_4xx: acc.e4,
    errors_5xx: acc.e5,
    top_routes: [...acc.routes.entries()]
      .map(([route, ms]) => ({ route, n: ms.length, p95_ms: percentile(ms, 0.95) }))
      .sort((a, b) => b.n - a.n || a.route.localeCompare(b.route))
      .slice(0, 10),
    persons: [...acc.persons.entries()]
      .map(([userId, p]) => ({
        user_id: userId,
        name: byUser.get(up(userId))?.name ?? '',
        requests: p.requests,
        errors: p.errors,
        last_at: new Date(p.last).toISOString()
      }))
      .sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name))
  }))
  out.sort((a, b) => b.requests - a.requests || a.org_name.localeCompare(b.org_name))
  return truncated ? { orgs: out, truncated } : { orgs: out }
}

/** `{ <org id upper>: value }` from rows grouped by partner_org_id. */
async function countByOrg(
  table: string,
  timeColumn: string,
  orgIds: string[],
  from: Date,
  extra: (q: Knex.QueryBuilder) => void,
  select: Record<string, string>
): Promise<Map<string, Record<string, number>>> {
  const out = new Map<string, Record<string, number>>()
  if (orgIds.length === 0 || !(await hasColumn(table, 'partner_org_id'))) return out
  const rows = await selectInChunks(orgIds, CHUNK, async (chunk) => {
    const q = db(table).where(timeColumn, '>=', from).groupBy('partner_org_id')
    extra(q)
    q.select('partner_org_id')
    for (const [alias, expr] of Object.entries(select)) q.select(db.raw(`${expr} as ${alias}`))
    return (await whereInList(q, 'partner_org_id', chunk)) as Array<Record<string, unknown>>
  })
  for (const r of rows) {
    const vals: Record<string, number> = {}
    for (const alias of Object.keys(select)) vals[alias] = Number(r[alias] ?? 0) || 0
    out.set(up(r.partner_org_id), vals)
  }
  return out
}

/**
 * One row per organisation of the workspace over the last `days`: active people (anyone with a
 * request), sessions (distinct page-view sessions) and page views, requests with p50 / p95 and
 * 4xx / 5xx, crashes (issue occurrences) and replays tagged with the organisation, last active.
 */
export async function workspaceSummary(
  workspaceId: string,
  days: 1 | 7 | 14
): Promise<{ window: { from: string; to: string }; orgs: PartnerWorkspaceSummaryOrg[] }> {
  const to = new Date()
  const from = new Date(to.getTime() - days * 86_400_000)
  const [orgs, members] = await Promise.all([
    workspaceOrgs(workspaceId),
    workspaceMembers(workspaceId)
  ])
  const orgIds = orgs.map((o) => o.id)
  const byUser = new Map(members.map((m) => [up(m.userId), m]))
  const ids = members.map((m) => m.userId)

  // Requests: exact counts per person in SQL; latency percentiles from the newest samples.
  const counts = await selectInChunks(ids, CHUNK, async (chunk) => {
    const q = apiLogSource(db, 'l')
      .where('l.created_at', '>=', from)
      .where('l.created_at', '<', to)
      .groupBy('l.user')
      .select(
        'l.user as user',
        db.raw('COUNT(*) as n'),
        db.raw('SUM(CASE WHEN l.status >= 400 AND l.status < 500 THEN 1 ELSE 0 END) as e4'),
        db.raw('SUM(CASE WHEN l.status >= 500 THEN 1 ELSE 0 END) as e5'),
        db.raw('MAX(l.created_at) as last_at')
      )
    return (await whereInList(q, 'l.user', chunk)) as Array<Record<string, unknown>>
  })
  const { rows: samples } = await logRows(ids, from, to, SUMMARY_SAMPLE_CAP, [
    'user',
    'latency_ms',
    'created_at'
  ])
  const [views, recordings, crashes] = await Promise.all([
    countByOrg('nivaro_page_views', 'viewed_at', orgIds, from, () => {}, {
      page_views: 'COUNT(*)',
      sessions: 'COUNT(DISTINCT session_id)'
    }),
    countByOrg('nivaro_session_recordings', 'started_at', orgIds, from, () => {}, {
      replays: 'COUNT(*)'
    }),
    countByOrg(
      'nivaro_issue_occurrences',
      'occurred_at',
      orgIds,
      from,
      (q) => {
        q.where('source', 'client')
      },
      { crashes: 'COUNT(*)' }
    )
  ])

  type Acc = { people: Set<string>; n: number; e4: number; e5: number; last: number; ms: number[] }
  const acc = new Map<string, Acc>()
  const accOf = (orgId: string) => {
    let a = acc.get(up(orgId))
    if (!a) {
      a = { people: new Set(), n: 0, e4: 0, e5: 0, last: 0, ms: [] }
      acc.set(up(orgId), a)
    }
    return a
  }
  for (const r of counts) {
    const m = byUser.get(up(r.user))
    if (!m) continue
    const a = accOf(m.orgId)
    const n = Number(r.n) || 0
    if (n > 0) a.people.add(up(m.userId))
    a.n += n
    a.e4 += Number(r.e4) || 0
    a.e5 += Number(r.e5) || 0
    const last = timeOf(r.last_at)
    if (Number.isFinite(last) && last > a.last) a.last = last
  }
  for (const r of samples) {
    const m = byUser.get(up(r.user))
    const ms = Number(r.latency_ms)
    if (m && Number.isFinite(ms) && ms >= 0) accOf(m.orgId).ms.push(ms)
  }
  return {
    window: { from: from.toISOString(), to: to.toISOString() },
    orgs: orgs.map((o) => {
      const a = acc.get(up(o.id))
      const v = views.get(up(o.id))
      return {
        org_id: o.id,
        org_name: o.name,
        status: o.status,
        active_people: a?.people.size ?? 0,
        sessions: v?.sessions ?? 0,
        page_views: v?.page_views ?? 0,
        requests: a?.n ?? 0,
        p50_ms: percentile(a?.ms ?? [], 0.5),
        p95_ms: percentile(a?.ms ?? [], 0.95),
        errors_4xx: a?.e4 ?? 0,
        errors_5xx: a?.e5 ?? 0,
        crashes: crashes.get(up(o.id))?.crashes ?? 0,
        replays: recordings.get(up(o.id))?.replays ?? 0,
        last_active_at: a?.last ? new Date(a.last).toISOString() : null
      }
    })
  }
}

/** Names of `ids` (first + last, else email), keyed upper case. */
async function namesOf(ids: Iterable<unknown>): Promise<Map<string, string>> {
  const list = [...new Set([...ids].map((v) => String(v ?? '')).filter(Boolean))]
  const out = new Map<string, string>()
  const rows = await selectInChunks(
    list,
    CHUNK,
    async (chunk) =>
      (await whereInList(
        db('nivaro_users').select('id', 'first_name', 'last_name', 'email'),
        'id',
        chunk
      )) as Array<Record<string, unknown>>
  )
  for (const r of rows) out.set(up(r.id), personName(r.first_name, r.last_name, r.email))
  return out
}

const TRAIL_DAYS = 30
/** An activity-log 'login' this close to a partner 'sign_in' of the same person is the same one. */
const SIGN_IN_FOLD_MS = 120_000

/**
 * Who each partner 'invite' row invited: the organisation's invite made by the same person
 * nearest in time (within two minutes; the audit row is written right after the invite). Keyed
 * `<inviter upper>|<row at>`. Admin readers only (the trail is never answered to a partner).
 */
async function inviteesOf(
  orgId: string,
  rows: Array<{ user_id: string | null; at: string }>
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const by = [...new Set(rows.map((r) => r.user_id).filter((v): v is string => !!v))]
  if (by.length === 0) return out
  const times = rows.map((r) => Date.parse(r.at)).filter((t) => !Number.isNaN(t))
  if (times.length === 0) return out
  let invites: Array<Record<string, unknown>> = []
  try {
    invites = (await db('nivaro_partner_invites')
      .where('org_id', orgId)
      .whereIn('invited_by', by.slice(0, CHUNK))
      .where('created_at', '>=', new Date(Math.min(...times) - SIGN_IN_FOLD_MS))
      .where('created_at', '<=', new Date(Math.max(...times) + SIGN_IN_FOLD_MS))
      .select('email', 'invited_by', 'created_at')) as Array<Record<string, unknown>>
  } catch {
    return out
  }
  for (const r of rows) {
    const t = Date.parse(r.at)
    let best: { email: string; gap: number } | null = null
    for (const inv of invites) {
      if (up(inv.invited_by) !== up(r.user_id)) continue
      const gap = Math.abs(timeOf(inv.created_at) - t)
      if (gap <= SIGN_IN_FOLD_MS && (!best || gap < best.gap))
        best = { email: String(inv.email ?? ''), gap }
    }
    if (best?.email) out.set(`${up(r.user_id)}|${r.at}`, best.email)
  }
  return out
}

/**
 * One organisation's trail, newest first: its partner activity rows (nivaro_partner_activity)
 * and the internal activity log rows of its current members — except `partner_*` actions, which
 * duplicate the partner rows. At most `limit` rows, older than `before` (default now), within
 * TRAIL_DAYS before it. `user` narrows to one member.
 */
export async function partnerTrail(
  workspaceId: string,
  opts: { org: string; user?: string; before?: Date; limit: number }
): Promise<PartnerTrailRow[]> {
  return (await partnerTrailPage(workspaceId, opts)).rows
}

/**
 * One page of the trail plus where the next page starts (`next_before`, null = nothing older).
 * Each source is read `limit` rows deep; a source that filled its read may hold older rows, so
 * the page shows only rows down to the oldest row such a source returned, and the next page
 * starts there even when the sign-in fold left this page short.
 */
export async function partnerTrailPage(
  workspaceId: string,
  opts: { org: string; user?: string; before?: Date; limit: number }
): Promise<{ rows: PartnerTrailRow[]; next_before: string | null }> {
  const to = opts.before ?? new Date()
  const from = new Date(to.getTime() - TRAIL_DAYS * 86_400_000)
  const limit = Math.max(1, Math.min(LIST_CAP, Math.trunc(opts.limit) || 50))
  const members = (await workspaceMembers(workspaceId)).filter(
    (m) => up(m.orgId) === up(opts.org) && (!opts.user || up(m.userId) === up(opts.user))
  )
  const pq = db('nivaro_partner_activity')
    .where('org_id', opts.org)
    .where('created_at', '>=', from)
    .where('created_at', '<', to)
    .orderBy([
      { column: 'created_at', order: 'desc' },
      { column: 'id', order: 'desc' }
    ])
    .limit(limit)
    .select('created_at', 'action', 'user_id', 'collection', 'item', 'detail')
  if (opts.user) pq.where('user_id', opts.user)
  const partnerRows = (await pq) as Array<Record<string, unknown>>
  const activityRows = await selectInChunks(
    members.map((m) => m.userId),
    CHUNK,
    async (chunk) => {
      const q = db('nivaro_activity as a')
        .where('a.timestamp', '>=', from)
        .where('a.timestamp', '<', to)
        .whereRaw(`a.action ${notLikeCi(db)} ? ${likeEscape(db)}`, ['partner\\_%'])
        .orderBy([
          { column: 'a.timestamp', order: 'desc' },
          { column: 'a.id', order: 'desc' }
        ])
        .limit(limit)
        .select('a.timestamp', 'a.action', 'a.user', 'a.collection', 'a.item', 'a.comment')
      return (await whereInList(q, 'a.user', chunk)) as Array<Record<string, unknown>>
    }
  )
  const clip = (v: unknown) => (v == null || v === '' ? null : String(v).slice(0, 500))
  type Raw = Omit<PartnerTrailRow, 'summary' | 'text'> & { raw: unknown }
  const raws: Raw[] = [
    ...partnerRows.map((r) => ({
      at: iso(r.created_at) ?? '',
      source: 'partner' as const,
      action: String(r.action ?? ''),
      user_id: r.user_id == null ? null : String(r.user_id),
      user_name: '',
      collection: r.collection == null ? null : String(r.collection),
      item: r.item == null ? null : String(r.item),
      raw: r.detail
    })),
    ...activityRows.map((r) => ({
      at: iso(r.timestamp) ?? '',
      source: 'activity' as const,
      action: String(r.action ?? ''),
      user_id: r.user == null ? null : String(r.user),
      user_name: '',
      collection: r.collection == null ? null : String(r.collection),
      item: r.item == null ? null : String(r.item),
      raw: r.comment
    }))
  ]
  // One sign-in is one row: the activity log's 'login' beside the partner 'sign_in' (which says
  // how) of the same person within two minutes is dropped — a sign-in just above this page's
  // start (shown on the page before) included.
  const aboveQ = db('nivaro_partner_activity')
    .where('org_id', opts.org)
    .where('action', 'sign_in')
    .where('created_at', '>=', to)
    .where('created_at', '<', new Date(to.getTime() + SIGN_IN_FOLD_MS))
    .select('created_at', 'user_id')
  if (opts.user) aboveQ.where('user_id', opts.user)
  const above = opts.before ? ((await aboveQ) as Array<Record<string, unknown>>) : []
  const signIns = [
    ...raws.filter((r) => r.source === 'partner' && r.action === 'sign_in'),
    ...above.map((r) => ({
      at: iso(r.created_at) ?? '',
      user_id: r.user_id == null ? null : String(r.user_id)
    }))
  ]
  // The oldest time this page can vouch for: a source that filled its read stops there.
  const newestFirst = (a: { at: string }, b: { at: string }) =>
    a.at < b.at ? 1 : a.at > b.at ? -1 : 0
  const floors: string[] = []
  if (partnerRows.length >= limit)
    floors.push(raws.filter((r) => r.source === 'partner').sort(newestFirst)[limit - 1].at)
  const acts = raws.filter((r) => r.source === 'activity')
  if (acts.length >= limit) floors.push(acts.sort(newestFirst)[limit - 1].at)
  const floor = floors.length ? (floors.sort().at(-1) ?? null) : null
  const folded = raws.filter(
    (r) =>
      !(
        r.source === 'activity' &&
        r.action === 'login' &&
        signIns.some(
          (p) =>
            up(p.user_id) === up(r.user_id) &&
            Math.abs(Date.parse(p.at) - Date.parse(r.at)) <= SIGN_IN_FOLD_MS
        )
      )
  )
  const picked = folded
    .filter((r) => floor == null || r.at >= floor)
    .sort(newestFirst)
    .slice(0, limit)
  const next_before = picked.length === limit ? (picked[limit - 1]?.at ?? null) : floor
  const details = picked.map((r) => (r.source === 'partner' ? jsonObject(r.raw) : null))
  const memberIds = details.map((d) => (typeof d?.member === 'string' ? d.member : null))
  const names = await namesOf([...picked.map((r) => r.user_id), ...memberIds.filter(Boolean)])
  const invitees = await inviteesOf(
    opts.org,
    picked.filter((r) => r.source === 'partner' && r.action === 'invite')
  )
  const rows: PartnerTrailRow[] = picked.map((r, i) => {
    const record = recordWords(r.collection, r.item)
    let summary: string
    let text: string | null = null
    if (r.source === 'partner') {
      summary = partnerRowWords(r.action, record, details[i], {
        member: memberIds[i] ? (names.get(up(memberIds[i])) ?? null) : null,
        invitee: invitees.get(`${up(r.user_id)}|${r.at}`) ?? null
      })
    } else {
      const words = activityRowWords(r.action, record)
      summary = words.words
      const said = clip(r.raw)
      // A stored sentence is shown only beside an action nobody named.
      if (!words.known && !looksRaw(said)) text = said
    }
    const { raw: _raw, ...row } = r
    return {
      ...row,
      user_name: r.user_id ? (names.get(up(r.user_id)) ?? '') : '',
      summary,
      text
    }
  })
  return { rows, next_before }
}

/**
 * One organisation's replays (one row per session: continuation parts left out) and crash
 * occurrences over the last `days`, newest first, at most 200 each. Only rows tagged with the
 * organisation (migration 607); none on a database behind it.
 */
export async function partnerSessions(
  _workspaceId: string,
  opts: { org: string; user?: string; days: 1 | 7 }
): Promise<PartnerSessions> {
  const from = new Date(Date.now() - opts.days * 86_400_000)
  const out: PartnerSessions = { replays: [], crashes: [] }
  if (await hasColumn('nivaro_session_recordings', 'partner_org_id')) {
    const q = db('nivaro_session_recordings')
      .where('partner_org_id', opts.org)
      .where('started_at', '>=', from)
      .orderBy('started_at', 'desc')
      .limit(LIST_CAP * 2)
      .select('id', 'user', 'app', 'meta', 'started_at', 'ended_at', 'event_count')
    if (opts.user) q.where('user', opts.user)
    const rows = (await q) as Array<Record<string, unknown>>
    out.replays = rows
      .filter((r) => !isContinuationPart(r.meta))
      .slice(0, LIST_CAP)
      .map((r) => ({
        id: String(r.id),
        user_id: String(r.user ?? ''),
        user_name: '',
        started_at: iso(r.started_at),
        ended_at: iso(r.ended_at),
        event_count: Number(r.event_count) || 0,
        clip: /clip$/.test(String(r.app ?? ''))
      }))
  }
  if (await hasColumn('nivaro_issue_occurrences', 'partner_org_id')) {
    const q = db('nivaro_issue_occurrences as o')
      .join('nivaro_issues as i', 'i.id', 'o.issue')
      .where('o.partner_org_id', opts.org)
      .where('o.occurred_at', '>=', from)
      .orderBy([
        { column: 'o.occurred_at', order: 'desc' },
        { column: 'o.id', order: 'desc' }
      ])
      .limit(LIST_CAP)
      .select(
        'o.issue as issue',
        'o.occurred_at as at',
        'o.user_id as user_id',
        'o.route as route',
        'i.title as title'
      )
    if (opts.user) q.where('o.user_id', opts.user)
    const rows = (await q) as Array<Record<string, unknown>>
    out.crashes = rows.map((r) => ({
      issue_id: Number(r.issue),
      at: iso(r.at),
      user_id: r.user_id == null ? null : String(r.user_id),
      user_name: '',
      screen: String(r.route ?? ''),
      title: String(r.title ?? '')
    }))
  }
  const names = await namesOf([
    ...out.replays.map((r) => r.user_id),
    ...out.crashes.map((r) => r.user_id)
  ])
  for (const r of out.replays) r.user_name = names.get(up(r.user_id)) ?? ''
  for (const r of out.crashes) r.user_name = r.user_id ? (names.get(up(r.user_id)) ?? '') : ''
  return out
}

/** The organisation `orgId` of workspace `workspaceId`, or null. */
export async function workspaceOrg(
  workspaceId: string,
  orgId: string
): Promise<{ id: string; name: string } | null> {
  const row = (await db('nivaro_partner_orgs')
    .where({ id: orgId, workspace_id: workspaceId })
    .first('id', 'name')) as { id: unknown; name: unknown } | undefined
  return row ? { id: String(row.id), name: String(row.name ?? '') } : null
}

/** Whether `userId` is a member of organisation `orgId`. */
export async function isOrgMember(orgId: string, userId: string): Promise<boolean> {
  return !!(await db('nivaro_partner_members')
    .where({ org_id: orgId, user_id: userId })
    .first('user_id'))
}
