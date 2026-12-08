import { db } from '../../db/index.js'
import { hasColumn } from '../../lib/column-probe.js'
import { partnerAdminError } from './membership.js'
import { presenceOf } from './presence.js'
import type { PartnerTelemetrySettings } from './telemetry-settings.js'
import type { PartnerCaller } from './types.js'

/**
 * Team insights: what an organisation's own people did, for that organisation (GET
 * /api/partner/insights) and for administrators (GET /api/admin/partner/workspaces/:id/insights/org,
 * the same view). Every telemetry figure reads ONLY rows stamped with the organisation at write
 * time (`partner_org_id`, migration 607): a person who moved organisations leaves their old rows
 * with the old one. Activity reads the organisation's nivaro_partner_activity rows written by
 * partner people (staff rows on the organisation's records are never counted). Never a replay,
 * a server issue, the request log or staff activity text.
 *
 * Extensions add figures about the organisation (`ctx.partners.registerInsightMetrics`): each
 * provider has a 3 s budget; a throw or a timeout adds nothing; keys are deduped (first wins)
 * and at most 12 rows are kept.
 */

export type InsightMetric = {
  key: string
  label: string
  value: number | null
  unit?: 'count' | 'hours' | 'percent'
}

export type InsightProvider = (
  orgItem: string,
  workspace: string,
  window: { from: Date; to: Date }
) => Promise<InsightMetric[]>

export type OrgInsights = {
  window: { from: string; to: string }
  people: Array<{
    user_id: string
    name: string
    status: string
    is_org_admin: boolean
    presence: 'online' | 'idle' | 'offline'
    last_active: string | null
    sessions: number
    page_views: number
    /** Only for administrators (`opts.emails`): tells same-named people apart. */
    email?: string | null
  }>
  activity: Array<{ action: string; count: number }>
  activity_by_day: Array<{ day: string; count: number }>
  speed: {
    load_p75_ms: number | null
    slowest: Array<{ route: string; p75_ms: number; n: number }>
  }
  crashes: Array<{ at: string; user_name: string; screen: string; message: string }>
  extra: InsightMetric[]
}

export const INSIGHT_PROVIDER_TIMEOUT_MS = 3_000
export const INSIGHT_EXTRA_MAX = 12
/** Rows read for one figure (newest first). */
const ROW_CAP = 20_000
const CRASH_CAP = 50
const SLOWEST_MAX = 5
/** A route needs this many timings before it is called slow. */
const SLOW_MIN_SAMPLES = 3

/** Registered by extensions at boot (one function per extension): the same for every app. */
const providers = new Map<string, InsightProvider>()

export function registerInsightMetrics(extId: string, fn: InsightProvider): void {
  if (typeof fn !== 'function') return
  providers.set(String(extId), fn)
}

export function unregisterInsightMetrics(extId: string): void {
  providers.delete(String(extId))
}

/** Tests only. */
export function _resetInsightMetrics(): void {
  providers.clear()
}

/** May this partner caller read their organisation's Team insights? */
export function insightsAllowed(
  caller: PartnerCaller,
  settings: PartnerTelemetrySettings
): boolean {
  return settings.insights_audience === 'members' ? true : caller.isOrgAdmin === true
}

const up = (v: unknown) => String(v ?? '').toUpperCase()
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
const timeOf = (v: unknown): number =>
  v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v ?? ''))
const iso = (v: unknown): string | null => {
  const t = timeOf(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}
const nameOf = (first: unknown, last: unknown, email: unknown) =>
  [first, last]
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' ')
    .trim() || String(email ?? '')

function p75(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(0.75 * s.length) - 1))]
}

async function withBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms)
      })
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The extension figures for an organisation: in registration order, 3 s each, first key wins,
 *  at most 12; a malformed row is dropped. */
export async function insightExtras(
  orgItem: string,
  workspace: string,
  window: { from: Date; to: Date }
): Promise<InsightMetric[]> {
  const out: InsightMetric[] = []
  const seen = new Set<string>()
  const answers = await Promise.all(
    [...providers.values()].map((fn) =>
      withBudget(
        Promise.resolve().then(() => fn(orgItem, workspace, window)),
        INSIGHT_PROVIDER_TIMEOUT_MS
      )
    )
  )
  for (const rows of answers) {
    if (!Array.isArray(rows)) continue
    for (const r of rows) {
      if (out.length >= INSIGHT_EXTRA_MAX) return out
      if (!r || typeof r !== 'object') continue
      const key = typeof r.key === 'string' ? r.key.slice(0, 64) : ''
      const label = typeof r.label === 'string' ? r.label.slice(0, 80) : ''
      if (!key || !label || seen.has(key)) continue
      const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null
      const unit =
        r.unit === 'count' || r.unit === 'hours' || r.unit === 'percent' ? r.unit : undefined
      seen.add(key)
      out.push({ key, label, value, ...(unit ? { unit } : {}) })
    }
  }
  return out
}

/** The organisation (any status); 404 PARTNER_NOT_FOUND when there is none. */
async function orgRow(orgId: string): Promise<{ workspace: string; item: string }> {
  const row = (await db('nivaro_partner_orgs')
    .where({ id: orgId })
    .first('workspace_id', 'linked_item')) as
    | { workspace_id: unknown; linked_item: unknown }
    | undefined
  if (!row) throw partnerAdminError(404, 'PARTNER_NOT_FOUND', 'Organisation not found.')
  return { workspace: String(row.workspace_id), item: String(row.linked_item) }
}

const latest = (a: string | null | undefined, b: string | null | undefined): string | null => {
  const ta = a ? timeOf(a) : Number.NaN
  const tb = b ? timeOf(b) : Number.NaN
  if (Number.isNaN(ta)) return Number.isNaN(tb) ? null : (b as string)
  return Number.isNaN(tb) || ta >= tb ? (a as string) : (b as string)
}

/** How far back a member's "last active" looks in the organisation's partner activity. */
const LAST_ACTIVE_LOOKBACK_DAYS = 90

/**
 * Each member's first and newest partner activity written under THIS organisation within the last
 * LAST_ACTIVE_LOOKBACK_DAYS (sign-ins are partner activity too). Rows are stamped with their
 * organisation when written, so another organisation's rows never count. Keys upper case; ISO
 * strings. One grouped read over the (org_id, created_at) index, bounded by the look-back.
 */
async function orgActivitySpan(
  orgId: string
): Promise<Map<string, { first: string; last: string }>> {
  const since = new Date(Date.now() - LAST_ACTIVE_LOOKBACK_DAYS * 86_400_000)
  const people = db('nivaro_partner_members').where('org_id', orgId).select('user_id')
  const rows = (await db('nivaro_partner_activity')
    .where('org_id', orgId)
    .where('created_at', '>=', since)
    .whereIn('user_id', people)
    .groupBy('user_id')
    .select(
      'user_id',
      db.raw('MIN(created_at) as first_at'),
      db.raw('MAX(created_at) as last_at')
    )) as Array<Record<string, unknown>>
  const out = new Map<string, { first: string; last: string }>()
  for (const r of rows) {
    const first = iso(r.first_at)
    const last = iso(r.last_at)
    if (first && last) out.set(up(r.user_id), { first, last })
  }
  return out
}

/**
 * A member's "last active" in this organisation. The heartbeat is one row per person with no
 * organisation and outlives a move between organisations, so its active time counts only when it
 * is not older than the person's first row in this organisation (a heartbeat needs a sign-in, and
 * sign-ins are stamped). Otherwise: the newest row here. Never the heartbeat's last seen.
 */
function lastActiveHere(
  heartbeat: string | null | undefined,
  span: { first: string; last: string } | undefined
): string | null {
  if (!span) return null
  const hb = heartbeat ? timeOf(heartbeat) : Number.NaN
  const trusted = !Number.isNaN(hb) && hb >= timeOf(span.first) ? heartbeat : null
  return latest(trusted, span.last)
}

/** The organisation's Team insights over the last `days`; `emails` (administrators only) adds
 *  each person's address. */
export async function orgInsights(
  orgId: string,
  days: 7 | 30,
  opts: { emails?: boolean } = {}
): Promise<OrgInsights> {
  const to = new Date()
  const from = new Date(to.getTime() - days * 86_400_000)
  const org = await orgRow(orgId)

  // People: the organisation's members, their presence and their page-view sessions.
  const members = (await db('nivaro_partner_members as m')
    .leftJoin('nivaro_users as u', 'u.id', 'm.user_id')
    .where('m.org_id', orgId)
    .orderBy('m.created_at', 'asc')
    .select(
      'm.user_id as user_id',
      'm.status as status',
      'm.is_org_admin as is_org_admin',
      'u.first_name as first_name',
      'u.last_name as last_name',
      'u.email as email'
    )) as Array<Record<string, unknown>>
  const ids = members.map((m) => String(m.user_id))
  const presence = await presenceOf(ids)
  const names = new Map(
    members.map((m) => [up(m.user_id), nameOf(m.first_name, m.last_name, m.email)])
  )

  const activitySpan = await orgActivitySpan(orgId)

  const tagged = async (table: string) => hasColumn(table, 'partner_org_id')
  const [viewsTagged, rumTagged, crashTagged] = await Promise.all([
    tagged('nivaro_page_views'),
    tagged('nivaro_rum_events'),
    tagged('nivaro_issue_occurrences')
  ])

  const perUser = new Map<string, { sessions: number; views: number }>()
  if (viewsTagged) {
    const rows = (await db('nivaro_page_views')
      .where('partner_org_id', orgId)
      .where('viewed_at', '>=', from)
      .groupBy('user_id')
      .select(
        'user_id',
        db.raw('COUNT(*) as n'),
        db.raw('COUNT(DISTINCT session_id) as s')
      )) as Array<Record<string, unknown>>
    for (const r of rows)
      perUser.set(up(r.user_id), { views: Number(r.n) || 0, sessions: Number(r.s) || 0 })
  }

  // Activity: the organisation's partner activity rows written by partner people. The per-action
  // counts are exact (GROUP BY, no cap); the per-day series reads at most ROW_CAP (newest) stamps,
  // so on an organisation past ROW_CAP rows in the window its oldest days read low and the two no
  // longer add up. Bucketing by day in SQL would need a per-engine date cast and the stamps are UTC
  // instants bucketed by UTC day here; 20,000 actions in 30 days is far past any portal team.
  const partnerPeople = db('nivaro_partner_members').select('user_id')
  const byAction = (await db('nivaro_partner_activity')
    .where('org_id', orgId)
    .where('created_at', '>=', from)
    .whereIn('user_id', partnerPeople)
    .groupBy('action')
    .select('action', db.raw('COUNT(*) as n'))) as Array<Record<string, unknown>>
  const stamps = (await db('nivaro_partner_activity')
    .where('org_id', orgId)
    .where('created_at', '>=', from)
    .whereIn('user_id', partnerPeople)
    .orderBy('id', 'desc')
    .limit(ROW_CAP)
    .select('created_at')) as Array<{ created_at: unknown }>
  const perDay = new Map<string, number>()
  for (let t = from.getTime(); t <= to.getTime(); t += 86_400_000)
    perDay.set(new Date(t).toISOString().slice(0, 10), 0)
  for (const s of stamps) {
    const d = iso(s.created_at)?.slice(0, 10)
    if (d && perDay.has(d)) perDay.set(d, (perDay.get(d) ?? 0) + 1)
  }

  // Page speed: the organisation's own timings.
  let loadP75: number | null = null
  const slowest: OrgInsights['speed']['slowest'] = []
  if (rumTagged) {
    const rows = (await db('nivaro_rum_events')
      .where('partner_org_id', orgId)
      .where('created_at', '>=', from)
      .whereIn('kind', ['load', 'route'])
      .orderBy('id', 'desc')
      .limit(ROW_CAP)
      .select('route', 'kind', 'duration_ms')) as Array<Record<string, unknown>>
    const loads: number[] = []
    const byRoute = new Map<string, number[]>()
    for (const r of rows) {
      const ms = Number(r.duration_ms)
      if (!Number.isFinite(ms) || ms < 0) continue
      if (r.kind === 'load') loads.push(ms)
      const route = String(r.route ?? '').slice(0, 300)
      const list = byRoute.get(route) ?? []
      list.push(ms)
      byRoute.set(route, list)
    }
    loadP75 = p75(loads)
    for (const [route, list] of byRoute)
      if (list.length >= SLOW_MIN_SAMPLES)
        slowest.push({ route, p75_ms: p75(list) as number, n: list.length })
    slowest.sort((a, b) => b.p75_ms - a.p75_ms || a.route.localeCompare(b.route))
    slowest.splice(SLOWEST_MAX)
  }

  // Problems the team hit: crash occurrences stamped with the organisation. The issue's title is
  // shown only when one of this organisation's people raised it AND the raiser has an occurrence
  // of that group stamped with this organisation (a crash group may span organisations, and its
  // first message is someone else's text — or this person's, written under the organisation they
  // were in then; rows stay with the organisation they were written under).
  const crashes: OrgInsights['crashes'] = []
  if (crashTagged) {
    const rows = (await db('nivaro_issue_occurrences as o')
      .leftJoin('nivaro_issues as i', 'i.id', 'o.issue')
      .where('o.partner_org_id', orgId)
      .where('o.occurred_at', '>=', from)
      .orderBy([
        { column: 'o.occurred_at', order: 'desc' },
        { column: 'o.id', order: 'desc' }
      ])
      .limit(CRASH_CAP)
      .select(
        'o.issue as issue',
        'o.occurred_at as at',
        'o.user_id as user_id',
        'o.route as route',
        'i.title as title',
        'i.raised_by as raised_by'
      )) as Array<Record<string, unknown>>
    // (issue, raiser) pairs where the raiser hit the group under THIS organisation.
    const raisedHere = new Set<string>()
    const raisedByMember = [
      ...new Set(
        rows
          .filter((r) => r.issue != null && r.title && names.has(up(r.raised_by)))
          .map((r) => Number(r.issue))
      )
    ]
    if (raisedByMember.length) {
      const own = (await db('nivaro_issue_occurrences')
        .where('partner_org_id', orgId)
        .whereIn('issue', raisedByMember)
        .distinct('issue', 'user_id')) as Array<Record<string, unknown>>
      for (const o of own) raisedHere.add(`${Number(o.issue)}:${up(o.user_id)}`)
    }
    for (const r of rows)
      crashes.push({
        at: iso(r.at) ?? '',
        user_name: names.get(up(r.user_id)) ?? '',
        screen: String(r.route ?? ''),
        message:
          r.title &&
          names.has(up(r.raised_by)) &&
          raisedHere.has(`${Number(r.issue)}:${up(r.raised_by)}`)
            ? String(r.title).slice(0, 300)
            : 'Something went wrong on this screen.'
      })
  }

  const extra = await insightExtras(org.item, org.workspace, { from, to })

  return {
    window: { from: from.toISOString(), to: to.toISOString() },
    people: members.map((m) => {
      const id = up(m.user_id)
      const p = presence.get(id)
      const u = perUser.get(id)
      return {
        user_id: String(m.user_id),
        name: names.get(id) ?? '',
        status: String(m.status ?? ''),
        is_org_admin: truthy(m.is_org_admin),
        presence: p?.state ?? 'offline',
        last_active: lastActiveHere(p?.last_active, activitySpan.get(id)),
        sessions: u?.sessions ?? 0,
        page_views: u?.views ?? 0,
        ...(opts.emails ? { email: m.email == null ? null : String(m.email) } : {})
      }
    }),
    activity: byAction
      .map((r) => ({ action: String(r.action ?? ''), count: Number(r.n) || 0 }))
      .sort((a, b) => b.count - a.count || a.action.localeCompare(b.action)),
    activity_by_day: [...perDay.entries()].map(([day, count]) => ({ day, count })),
    speed: { load_p75_ms: loadP75, slowest },
    crashes,
    extra
  }
}
