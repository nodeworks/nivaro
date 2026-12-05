import type { FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { gatesUnrestricted } from './access-gates-open.js'
import { RECORDS_PURGE, RECORDS_RESTORE } from './core-permissions/records-workflow.js'
import { can } from './permissions.js'
import { compileAccessGates } from './record-access.js'
import { hasPermission } from './special-permissions.js'

/**
 * Who may act on OTHER people's trash entries (special permissions core.records.purge /
 * core.records.restore), and the one ruling every path that brings a deleted record back
 * (the trash routes, undo of a delete from the activity log) goes through.
 *
 * A trash snapshot cannot be checked against a row filter or a User Scope, so someone else's
 * entry opens only where nothing narrows what the person reads in that collection (no row
 * filter, no restrict-mode User Scope reaching it, no strict dimension) and they could have read,
 * changed and deleted (purge) / created (restore) that record while it was live. A key narrowed
 * to collections or actions never opens it.
 *
 * Administrators are NOT judged here (0.3.230 parity): an unrestricted one sees every entry on
 * the trash routes' own path; a RESTRICTED one (restrict User Scope) keeps only their OWN
 * deletions in the trash — holding every key gives them nothing here — and undo of someone
 * else's delete stays open to any administrator (activity-undo-deps mayRestoreOthers).
 */
export type OthersTrashAbility = 'purge' | 'restore'

// Per request: the list asks once per collection, a bulk restore once per row.
const perRequest = new WeakMap<object, Map<string, Promise<boolean>>>()

export function othersTrashOpen(
  req: FastifyRequest,
  collection: string,
  ability: OthersTrashAbility
): Promise<boolean> {
  let memo = perRequest.get(req)
  if (!memo) {
    memo = new Map()
    perRequest.set(req, memo)
  }
  const key = `${ability}\u0000${collection}`
  let p = memo.get(key)
  if (!p) {
    p = judge(req, collection, ability).catch(() => false)
    memo.set(key, p)
  }
  return p
}

async function judge(
  req: FastifyRequest,
  collection: string,
  ability: OthersTrashAbility
): Promise<boolean> {
  const user = req.user
  if (!user?.id) return false
  if ((user.api_key_scope_restrictions?.length ?? 0) > 0 || (user.api_key_scopes?.length ?? 0) > 0)
    return false
  // A (restricted) administrator: their own deletions only, as before special permissions.
  if (req.isAdmin === true) return false
  if (!(await hasPermission(user, ability === 'purge' ? RECORDS_PURGE : RECORDS_RESTORE, req)))
    return false
  if (!(await can(user, ability === 'purge' ? 'delete' : 'create', collection))) return false
  if (!(await can(user, 'update', collection))) return false
  const g = await compileAccessGates(user, collection, { actingAdmin: false })
  return gatesUnrestricted(g)
}

/**
 * The collections whose OTHER people's entries this person may see in the trash list. Only the
 * collections the trash actually holds (narrowed to `only` when the list asks for one) are judged.
 */
export async function othersTrashCollections(
  req: FastifyRequest,
  only?: string | null
): Promise<string[]> {
  const user = req.user
  if (!user?.id) return []
  // A (restricted) administrator: their own deletions only (see othersTrashOpen).
  if (req.isAdmin === true) return []
  const [purge, restore] = await Promise.all([
    hasPermission(user, RECORDS_PURGE, req),
    hasPermission(user, RECORDS_RESTORE, req)
  ])
  if (!purge && !restore) return []
  const q = db('nivaro_trash').distinct('collection')
  if (only) q.where({ collection: only })
  const rows = (await q) as Array<{ collection: string }>
  const out: string[] = []
  for (const c of [...new Set(rows.map((r) => String(r.collection)))]) {
    if (
      (purge && (await othersTrashOpen(req, c, 'purge'))) ||
      (restore && (await othersTrashOpen(req, c, 'restore')))
    )
      out.push(c)
  }
  return out
}
