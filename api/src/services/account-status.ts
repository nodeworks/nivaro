import { db } from '../db/index.js'
import { whereInList } from './db-batch.js'

/**
 * Why an account cannot sign in (#512).
 *
 * Redaction, directory sync, offboarding and a plain admin edit all write
 * the reason somewhere — an activity row, a revision delta, a column — but
 * the person who hits "we couldn't sign you in" never sees it and neither
 * does the admin they ask. This reads every place a suspension leaves a
 * mark and answers with the newest, in one sentence.
 */

export interface SuspensionReason {
  /** Which mechanism suspended the account. */
  source:
    | 'directory'
    | 'retention'
    | 'offboarding'
    | 'merge'
    | 'admin'
    | 'legacy-redaction'
    | 'unknown'
  text: string
  at: string | null
  by: { id: string; name: string } | null
}

const ACTION_SOURCE: Record<string, SuspensionReason['source']> = {
  'directory-suspend': 'directory',
  'user-retention-suspend': 'retention',
  'user-offboard': 'offboarding',
  'user-merge': 'merge',
  'legacy-users-sync': 'legacy-redaction'
}

export async function suspensionReason(userId: string): Promise<SuspensionReason | null> {
  const user = (await db('nivaro_users')
    .where({ id: userId })
    .first(
      'id',
      'status',
      'is_redacted',
      'redacted_at',
      'directory_status',
      'first_name',
      'email'
    )) as Record<string, unknown> | undefined
  if (!user) return null
  const suspended = user.status === 'suspended' || !!user.is_redacted
  if (!suspended) return null

  // The newest activity row that names a suspension mechanism on this user.
  const rows = (await db('nivaro_activity as a')
    .leftJoin('nivaro_users as u', 'u.id', 'a.user')
    .where('a.collection', 'nivaro_users')
    .where('a.item', String(userId))
    .whereIn('a.action', [...Object.keys(ACTION_SOURCE), 'update'])
    .orderBy('a.id', 'desc')
    .limit(40)
    .select(
      'a.id',
      'a.action',
      'a.comment',
      'a.timestamp',
      'a.user',
      'u.first_name',
      'u.last_name'
    )) as Array<Record<string, unknown>>
  const actor = (r: Record<string, unknown>) =>
    r.user
      ? {
          id: String(r.user),
          name: `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || String(r.user)
        }
      : null
  const when = (r: Record<string, unknown>) =>
    r.timestamp instanceof Date ? r.timestamp.toISOString() : null

  for (const r of rows) {
    const action = String(r.action)
    if (ACTION_SOURCE[action]) {
      return {
        source: ACTION_SOURCE[action],
        text: String(r.comment ?? '').trim() || describe(ACTION_SOURCE[action]),
        at: when(r),
        by: actor(r)
      }
    }
    // A plain edit: only counts when its revision delta flipped status.
    if (action === 'update') {
      const rev = (await db('nivaro_revisions').where({ activity: r.id }).first('delta')) as
        | { delta: string | null }
        | undefined
      if (rev?.delta) {
        try {
          const delta = JSON.parse(rev.delta) as Record<string, unknown>
          if (delta.status === 'suspended' || delta.is_redacted === true) {
            const who = actor(r)
            return {
              source: 'admin',
              text: `Suspended by ${who?.name ?? 'an administrator'}${r.comment ? ` — ${String(r.comment)}` : ''}`,
              at: when(r),
              by: who
            }
          }
        } catch {
          /* unreadable delta — keep looking */
        }
      }
    }
  }

  // No row: fall back to what the columns say.
  if (user.is_redacted) {
    return {
      source: 'retention',
      text: 'Redacted by a retention policy (no per-user record was kept at the time)',
      at: user.redacted_at instanceof Date ? user.redacted_at.toISOString() : null,
      by: null
    }
  }
  // An account the legacy system anonymised ("Redacted Redacted · Redacted_<id>@…") is that
  // first, whatever the directory now says about the stand-in address (army 11: these read
  // "Not found in the company directory" with the date of the last directory CHECK).
  if (
    String(user.first_name ?? '') === 'Redacted' ||
    /^Redacted_/i.test(String(user.email ?? ''))
  ) {
    return {
      source: 'legacy-redaction',
      text: 'Redacted by the legacy nightly retention job (36 months without activity) and carried over by the user sync',
      at: null,
      by: null
    }
  }
  if (user.directory_status === 'missing' || user.directory_status === 'disabled') {
    return {
      source: 'directory',
      text:
        user.directory_status === 'missing'
          ? 'Not found in the company directory on the last sync'
          : 'Disabled in the company directory on the last sync',
      // directory_checked_at is when the directory was last READ, not when the account was
      // suspended — no row says when, so no date (a wrong date is worse than none).
      at: null,
      by: null
    }
  }
  return { source: 'unknown', text: 'Suspended — no record says by what', at: null, by: null }
}

function describe(source: SuspensionReason['source']): string {
  switch (source) {
    case 'directory':
      return 'Suspended by directory sync — the account is gone from or disabled in the company directory'
    case 'retention':
      return 'Suspended by a retention policy'
    case 'offboarding':
      return 'Suspended by offboarding'
    case 'merge':
      return 'Merged into another account'
    case 'legacy-redaction':
      return 'Redacted by the legacy retention job'
    default:
      return 'Suspended'
  }
}

const isoOf = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(v as string | number)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** Pure: does this revision delta (JSON text) suspend or redact the account? */
export function deltaSuspends(delta: unknown): boolean {
  if (typeof delta !== 'string' || !delta) return false
  try {
    const d = JSON.parse(delta) as Record<string, unknown>
    return d.status === 'suspended' || d.is_redacted === true
  } catch {
    return false
  }
}

/**
 * Pure: the newest suspension date per account (upper-cased id) from the rows the batch read
 * found — the evidence suspensionReason reads one account at a time: a mechanism activity row,
 * or a plain edit whose revision flipped status / is_redacted; then redacted_at when no row says
 * when. An account with no recorded date is left out (never the last directory check).
 */
export function newestSuspensionDates(input: {
  mechanism: Array<{ item: unknown; at: unknown }>
  edits: Array<{ item: unknown; at: unknown; delta: unknown }>
  redacted: Array<{ id: unknown; redacted_at: unknown }>
}): Map<string, string> {
  const out = new Map<string, string>()
  const keep = (id: unknown, at: unknown) => {
    const iso = isoOf(at)
    if (id == null || !iso) return
    const key = String(id).toUpperCase()
    const was = out.get(key)
    if (!was || iso > was) out.set(key, iso)
  }
  for (const r of input.mechanism) keep(r.item, r.at)
  for (const r of input.edits) if (deltaSuspends(r.delta)) keep(r.item, r.at)
  for (const r of input.redacted) {
    if (!out.has(String(r.id ?? '').toUpperCase())) keep(r.id, r.redacted_at)
  }
  return out
}

/**
 * When each of these accounts was suspended or redacted, read in batches (the Inactive people
 * scan and "People to offload" sort by it). Same evidence as `suspensionReason(id).at`, without
 * one round trip per person. Upper-cased id → ISO date; an account with no recorded date is
 * absent.
 */
export async function suspendedDates(userIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.map((id) => String(id)))]
  if (ids.length === 0) return new Map()
  const mechanism: Array<{ item: unknown; at: unknown }> = []
  const edits: Array<{ item: unknown; at: unknown; delta: unknown }> = []
  const redacted: Array<{ id: unknown; redacted_at: unknown }> = []
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300)
    // nivaro_activity.item is text and an id may have been written in either case (Postgres
    // compares text case-sensitively): ask for every spelling.
    const items = [...new Set(chunk.flatMap((id) => [id, id.toUpperCase(), id.toLowerCase()]))]
    const [m, e, r] = await Promise.all([
      whereInList(
        db('nivaro_activity as a')
          .where('a.collection', 'nivaro_users')
          .whereIn('a.action', Object.keys(ACTION_SOURCE)),
        'a.item',
        items
      )
        .groupBy('a.item')
        .select('a.item')
        .max('a.timestamp as at') as unknown as Promise<Array<{ item: unknown; at: unknown }>>,
      whereInList(
        db('nivaro_activity as a')
          .join('nivaro_revisions as r', 'r.activity', 'a.id')
          .where('a.collection', 'nivaro_users')
          .where('a.action', 'update')
          .where((q) =>
            q
              .where('r.delta', 'like', '%"status":"suspended"%')
              .orWhere('r.delta', 'like', '%"is_redacted":true%')
          ),
        'a.item',
        items
      ).select('a.item', 'a.timestamp as at', 'r.delta') as unknown as Promise<
        Array<{ item: unknown; at: unknown; delta: unknown }>
      >,
      whereInList(db('nivaro_users').where('is_redacted', true), 'id', chunk).select(
        'id',
        'redacted_at'
      ) as unknown as Promise<Array<{ id: unknown; redacted_at: unknown }>>
    ])
    mechanism.push(...m)
    edits.push(...e)
    redacted.push(...r)
  }
  return newestSuspensionDates({ mechanism, edits, redacted })
}
