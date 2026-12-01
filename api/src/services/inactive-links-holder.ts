import type { User } from '../types.js'
import type { InactiveUserLinks, LinkSource } from './inactive-user-links.js'
import { can, getAllowedFields } from './permissions.js'
import { compileAccessGates, visibleIds } from './record-access.js'
import { isSystemCollection } from './system-collections.js'

/**
 * Data Integrity → People for a holder of core.people.handoff_inactive (not an administrator):
 * the scan and the hand-on judged as them. Never a 'builtin:' source (seats, teams, owner rows,
 * tasks), never a collection or link field they cannot read (to hand on: update), and counts are
 * of the records they can see.
 */

async function fieldAllowed(
  user: User,
  action: 'read' | 'update',
  collection: string,
  field: string
): Promise<boolean> {
  const allowed = await getAllowedFields(user, action, collection).catch(() => [] as string[])
  return allowed === null || allowed.includes('*') || allowed.includes(field)
}

/** May this holder use this source at all — see it ('read') or hand records on ('update')? */
export async function holderMayUseSource(
  user: User,
  source: Pick<LinkSource, 'kind' | 'collection' | 'field' | 'junction'>,
  action: 'read' | 'update'
): Promise<boolean> {
  if (source.kind === 'builtin') return false
  if (!source.collection || isSystemCollection(source.collection)) return false
  if (!(await can(user, 'read', source.collection).catch(() => false))) return false
  if (source.junction) {
    // The link field lives on the junction: the holder reads (and writes) the link rows there.
    if (isSystemCollection(source.junction)) return false
    if (!(await can(user, action, source.junction).catch(() => false))) return false
    return fieldAllowed(user, action, source.junction, source.field)
  }
  if (action === 'update' && !(await can(user, 'update', source.collection).catch(() => false)))
    return false
  return fieldAllowed(user, action, source.collection, source.field)
}

/** Ids of these records the holder can see. */
export async function holderVisible(
  user: User,
  collection: string,
  ids: readonly string[]
): Promise<Set<string>> {
  if (ids.length === 0 || isSystemCollection(collection)) return new Set()
  const seen = await visibleIds(await compileAccessGates(user, collection), [...ids])
  return new Set([...seen].map((i) => String(i).toUpperCase()))
}

type Scan = { sources: LinkSource[]; users: InactiveUserLinks[]; failed: string[] }

/**
 * The scan as a holder sees it: only sources they may read, each count = the records of that
 * person they can see (read again as them, up to 500 per person and source), people with nothing
 * left dropped, nothing about which sources failed.
 */
export async function holderScan(
  user: User,
  scan: Scan,
  recordsOf: (
    userId: string,
    sourceKey: string
  ) => Promise<{ records: Array<{ id: string }> } | null>
): Promise<Scan> {
  const sources: LinkSource[] = []
  for (const s of scan.sources) if (await holderMayUseSource(user, s, 'read')) sources.push(s)
  const byKey = new Map(sources.map((s) => [s.key, s]))
  const users: InactiveUserLinks[] = []
  for (const u of scan.users) {
    const links: Array<{ source: string; count: number }> = []
    for (const l of u.links) {
      const source = byKey.get(l.source)
      if (!source) continue
      const listed = await recordsOf(u.user.id, l.source).catch(() => null)
      const ids = (listed?.records ?? []).map((r) => String(r.id))
      const count = (await holderVisible(user, source.collection, ids)).size
      if (count > 0) links.push({ source: l.source, count })
    }
    if (links.length > 0) users.push({ ...u, links, total: links.reduce((a, l) => a + l.count, 0) })
  }
  const used = new Set(users.flatMap((u) => u.links.map((l) => l.source)))
  return { sources: sources.filter((s) => used.has(s.key)), users, failed: [] }
}
