import { db } from '../db/index.js'
import { suspensionReason } from './account-status.js'
import { tenantState } from './ai-tenant-state.js'
import {
  type InactiveUserLinks,
  type LinkSource,
  scanInactiveUserLinks
} from './inactive-user-links.js'
import { sharedGatedRead } from './read-gate.js'
import { listScopeDimensions, resolveScopeLabelsForUsers } from './user-scopes.js'

/**
 * "People to offload" — suspended or redacted people who still hold work that has to be handed
 * on, ranked by how much. Built ON the Inactive people scan (services/inactive-user-links.ts),
 * counted with the tool's own default rules so the figure here equals the figure after the
 * click: seats and team places always count, record links only on OPEN work, audit stamps and
 * a person's own saved sets never do. Placeholders (import stand-ins) are not people to offload.
 *
 * Admin data: the route and the widget callers authorise first.
 */

export type OffloadBucket = 'seats' | 'teams' | 'tasks' | 'approvals' | 'records'

export interface OffloadPerson {
  id: string
  name: string
  email: string | null
  status: string | null
  reason: 'suspended' | 'redacted' | 'anonymised'
  /** The one word every screen uses for the state: 'Suspended' or 'Redacted' (anonymised = redacted). */
  state_label: 'Suspended' | 'Redacted'
  /** When the account stopped being able to act — only a date something actually recorded
   *  (an activity row, redacted_at), never the last directory check. */
  since: string | null
  /** Last sign-in — tells two "Former user" rows apart. */
  last_access: string | null
  /** Role the account still holds (name, never an id). */
  role: string | null
  /** Zones / regions the account was restricted to (User Scope labels). */
  zones: string[]
  /** Why, in a sentence (the same text the user page shows). */
  why: string | null
  why_source: string | null
  total: number
  counts: Record<OffloadBucket, number>
  /** The biggest places the work sits, for the row's second line. */
  top: Array<{ source: string; label: string; collection_label: string; count: number }>
  /** The Inactive people tool, filtered to this person. */
  tool_path: string
}

export interface OffloadReport {
  people: OffloadPerson[]
  total_people: number
  total_items: number
  truncated: boolean
  generated_at: string
}

const MAX_PEOPLE = 50

/** Which column of the widget a source feeds; null = not work to hand on (audit stamps, own sets). */
export function bucketOf(s: Pick<LinkSource, 'key' | 'role' | 'scope'>): OffloadBucket | null {
  if (s.role === 'audit' || s.role === 'own') return null
  if (s.key === 'builtin:owner_seats') return 'seats'
  if (s.key === 'builtin:teams') return 'teams'
  if (s.key === 'builtin:tasks') return 'tasks'
  if (s.key === 'builtin:approvals') return 'approvals'
  return s.scope === 'open' ? 'records' : null
}

const emptyCounts = (): Record<OffloadBucket, number> => ({
  seats: 0,
  teams: 0,
  tasks: 0,
  approvals: 0,
  records: 0
})

/** Pure: the people with work to hand on, most work first (`since` from the scan, no `why` yet). */
export function offloadFromScan(scan: {
  sources: LinkSource[]
  users: InactiveUserLinks[]
}): OffloadPerson[] {
  const sources = new Map(scan.sources.map((s) => [s.key, s]))
  const out: OffloadPerson[] = []
  for (const u of scan.users) {
    if (u.user.reason === 'placeholder') continue
    const counts = emptyCounts()
    const top: OffloadPerson['top'] = []
    for (const l of u.links) {
      const s = sources.get(l.source)
      const bucket = s ? bucketOf(s) : null
      if (!s || !bucket) continue
      counts[bucket] += l.count
      top.push({
        source: s.key,
        label: s.label,
        collection_label: s.collection_label,
        count: l.count
      })
    }
    const total = Object.values(counts).reduce((a, n) => a + n, 0)
    if (total === 0) continue
    out.push({
      id: u.user.id,
      name: u.user.name,
      email: u.user.email,
      status: u.user.status,
      reason: u.user.reason as OffloadPerson['reason'],
      state_label: u.user.reason === 'suspended' ? 'Suspended' : 'Redacted',
      since: u.user.suspended_at ?? null,
      last_access: u.user.last_access ?? null,
      role: null,
      zones: [],
      why: null,
      why_source: null,
      total,
      counts,
      top: top.sort((a, b) => b.count - a.count).slice(0, 3),
      tool_path: `/data-integrity?tab=people&person=${encodeURIComponent(u.user.id)}`
    })
  }
  return out.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

/** How the card orders people: most work first (default), or by when they were suspended. */
export type OffloadSort = 'work' | 'suspended_desc' | 'suspended_asc'
export const OFFLOAD_SORTS: readonly OffloadSort[] = ['work', 'suspended_desc', 'suspended_asc']

export function parseOffloadSort(v: unknown): OffloadSort {
  return OFFLOAD_SORTS.includes(v as OffloadSort) ? (v as OffloadSort) : 'work'
}

/**
 * Pure: the people in the chosen order. By suspended date, newest or oldest first — people
 * with no recorded date always last (either direction), ties by most work then name.
 */
export function sortOffload(people: OffloadPerson[], sort: OffloadSort): OffloadPerson[] {
  const byWork = (a: OffloadPerson, b: OffloadPerson) =>
    b.total - a.total || a.name.localeCompare(b.name)
  if (sort === 'work') return [...people].sort(byWork)
  const dir = sort === 'suspended_asc' ? 1 : -1
  return [...people].sort((a, b) => {
    if (!a.since || !b.since) return a.since ? -1 : b.since ? 1 : byWork(a, b)
    return a.since === b.since ? byWork(a, b) : (a.since < b.since ? -1 : 1) * dir
  })
}

const cacheState = tenantState<Map<OffloadSort, { at: number; value: Promise<OffloadReport> }>>(
  () => new Map()
)
const TTL_MS = 60_000

export function bustOffloadCache() {
  cacheState().clear()
}

/** The widget's data: one scan (cached 2 min underneath), `why` for the people shown. The
 *  order is applied BEFORE the cut to 50, so "oldest suspended" means oldest of everyone. */
export async function loadOffloadReport(
  opts: { fresh?: boolean; sort?: OffloadSort } = {}
): Promise<OffloadReport> {
  const sort = opts.sort ?? 'work'
  const cache = cacheState()
  const hit = cache.get(sort)
  if (!opts.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value
  const run = sharedGatedRead(`inactive-offload:${sort}`, 'overview', async () => {
    const scan = await scanInactiveUserLinks({ fresh: opts.fresh })
    const all = sortOffload(offloadFromScan(scan), sort)
    const shown = all.slice(0, MAX_PEOPLE)
    // Why/when is read per person (activity + revisions): only for the rows on screen.
    for (let i = 0; i < shown.length; i += 5) {
      await Promise.all(
        shown.slice(i, i + 5).map(async (p) => {
          const r = await suspensionReason(p.id).catch(() => null)
          if (!r) return
          // The scan's batch read is the same evidence; keep its date so the order holds.
          p.since = p.since ?? r.at
          p.why = r.text
          p.why_source = r.source
        })
      )
    }
    await addRolesAndZones(shown).catch(() => {})
    return {
      people: shown,
      total_people: all.length,
      total_items: all.reduce((a, p) => a + p.total, 0),
      truncated: all.length > shown.length,
      generated_at: new Date().toISOString()
    } satisfies OffloadReport
  }).then((r) => r.value)
  cache.set(sort, { at: Date.now(), value: run })
  run.catch(() => {
    if (cache.get(sort)?.value === run) cache.delete(sort)
  })
  return run
}

const ID_LIKE = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** Role name + restricted zones for the rows on screen: what tells two "Former user" rows apart. */
async function addRolesAndZones(people: OffloadPerson[]): Promise<void> {
  if (people.length === 0) return
  const ids = people.map((p) => p.id)
  const roles = (await db('nivaro_users as u')
    .leftJoin('nivaro_roles as r', 'r.id', 'u.role')
    .whereIn('u.id', ids)
    .select('u.id', 'r.name as role_name')) as Array<{ id: string; role_name: string | null }>
  const roleOf = new Map(roles.map((r) => [String(r.id).toUpperCase(), r.role_name ?? null]))
  let zonesOf = new Map<string, Map<string, string[]>>()
  try {
    const dims = (await listScopeDimensions()).filter((d) => d.is_active !== false)
    zonesOf = await resolveScopeLabelsForUsers(
      ids,
      dims.map((d) => d.name)
    )
  } catch {
    // scopes are a nicety on this card
  }
  for (const p of people) {
    p.role = roleOf.get(p.id.toUpperCase()) ?? null
    const perDim = zonesOf.get(p.id) ?? zonesOf.get(p.id.toUpperCase())
    const labels = perDim ? [...perDim.values()].flat() : []
    // A label the lookup could not resolve falls back to its id there — never show those.
    p.zones = [...new Set(labels.filter((l) => l && !ID_LIKE.test(l)))].slice(0, 4)
  }
}

/** Upper-cased ids of people who still hold work, with their totals — the notifier's "still own work". */
export async function offloadTotalsByUser(
  opts: { fresh?: boolean } = {}
): Promise<Map<string, number>> {
  const scan = await scanInactiveUserLinks({ fresh: opts.fresh })
  return new Map(offloadFromScan(scan).map((p) => [p.id.toUpperCase(), p.total]))
}
