import type { NivaroClient } from '@nivaro/sdk'
import { get } from '../../lib/commands'

/**
 * Reads behind PartnerInsightsView: the admin partner insights routes
 * (/api/admin/partner/workspaces/:id/insights*) and the staff presence list. Administrators only;
 * every answer is about the workspace's partner organisations.
 */

export interface InsightsSummaryOrg {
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
export interface InsightsSummary {
  window: { from: string; to: string }
  orgs: InsightsSummaryOrg[]
}

export interface TrafficPerson {
  user_id: string
  name: string
  requests: number
  errors: number
  last_at: string
}
export interface TrafficOrg {
  org_id: string
  org_name: string
  people: number
  requests: number
  p95_ms: number | null
  errors_4xx: number
  errors_5xx: number
  persons: TrafficPerson[]
}
export interface InsightsTraffic {
  window: { from: string; to: string }
  orgs: TrafficOrg[]
  truncated?: boolean
}

export interface TrailRow {
  at: string
  source: 'partner' | 'activity'
  action: string
  user_id: string | null
  user_name: string
  collection: string | null
  item: string | null
  /** The row in plain words, said after the person's name (older APIs: absent). */
  summary?: string
  /** A stored sentence that adds to `summary`; never a code or JSON. */
  text: string | null
}

export interface SessionsAnswer {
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

export interface InsightMetric {
  key: string
  label: string
  value: number | null
  unit?: 'count' | 'hours' | 'percent'
}
export interface OrgInsightsAnswer {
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
    /** Administrators only (older APIs: absent). */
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

/** A presence row of a partner person (GET /presence/online, staff view). */
export interface PartnerPresenceRow {
  user_id: string
  display_name: string | null
  is_idle: boolean
  away?: boolean
  last_active: string | null
  last_seen: string | null
  partner: { org_id: string; org_name: string; noun: string } | null
}

const base = (ws: string) => `/admin/partner/workspaces/${encodeURIComponent(ws)}/insights`

export async function fetchSummary(client: NivaroClient, ws: string, days: 1 | 7 | 14) {
  return (await client.request(get<{ data: InsightsSummary }>(base(ws), { days }))).data
}

export async function fetchTraffic(client: NivaroClient, ws: string, minutes: 15 | 60 | 240) {
  return (await client.request(get<{ data: InsightsTraffic }>(`${base(ws)}/traffic`, { minutes })))
    .data
}

export async function fetchOrgView(client: NivaroClient, ws: string, org: string, days: 7 | 30) {
  return (await client.request(get<{ data: OrgInsightsAnswer }>(`${base(ws)}/org`, { org, days })))
    .data
}

export async function fetchTrail(
  client: NivaroClient,
  ws: string,
  opts: { org: string; user?: string; before?: string; limit?: number }
) {
  const params: Record<string, unknown> = { org: opts.org, limit: opts.limit ?? 50 }
  if (opts.user) params.user = opts.user
  if (opts.before) params.before = opts.before
  const res = await client.request(
    get<{ data: TrailRow[]; meta?: { next_before?: string | null } }>(`${base(ws)}/trail`, params)
  )
  // An older API answers rows only: a full page then means there may be more.
  const next =
    res.meta && 'next_before' in res.meta
      ? (res.meta.next_before ?? null)
      : res.data.length >= (opts.limit ?? 50)
        ? (res.data[res.data.length - 1]?.at ?? null)
        : null
  return { rows: res.data, next }
}

export async function fetchSessions(
  client: NivaroClient,
  ws: string,
  opts: { org: string; user?: string; days: 1 | 7 }
) {
  const params: Record<string, unknown> = { org: opts.org, days: opts.days }
  if (opts.user) params.user = opts.user
  return (await client.request(get<{ data: SessionsAnswer }>(`${base(ws)}/sessions`, params))).data
}

/** Partner people online now, from the staff presence list (partner rows only). */
export async function fetchPartnerOnline(client: NivaroClient): Promise<PartnerPresenceRow[]> {
  const answer = await client.request(get<{ data: PartnerPresenceRow[] }>('/presence/online'))
  return (answer.data ?? []).filter((r) => !!r.partner)
}
