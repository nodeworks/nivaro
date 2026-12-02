import type { FastifyRequest } from 'fastify'
import type { User } from '../types.js'
import { listAllows, permKeyOf, roleListEntries } from './role-list-rule.js'

/**
 * Helpers for the role-list sites (special permissions, migration 600): a stored role list is an
 * array of strings where a role id matches the person's role (case-insensitive) and
 * `perm:<key>` asks whether they hold that permission. Sync sites read the person's keys once
 * (permissionsForLists) and judge each list with roleListMatches; async sites can use
 * roleListAllows in special-permissions.ts directly.
 *
 * The person's keys are read only when a list names a permission, so a site whose lists hold
 * role ids alone does no extra read and answers exactly as before.
 */

const NONE: ReadonlySet<string> = new Set()

/** A stored role list (array, JSON array text or comma text) as its non-empty string entries. */
export function roleListOf(raw: unknown): string[] {
  return roleListEntries(raw)
    .map((x) => (typeof x === 'string' ? x.trim() : x == null ? '' : String(x)))
    .filter(Boolean)
}

/** Does any of these stored lists name a `perm:` entry? */
export function mentionsPermission(lists: Iterable<unknown>): boolean {
  for (const raw of lists) {
    if (raw == null) continue
    if (typeof raw === 'string' && !raw.includes('perm:')) continue
    if (roleListOf(raw).some((e) => permKeyOf(e) !== null)) return true
  }
  return false
}

/**
 * The person's permission keys when one of `lists` names a permission; otherwise (or with no
 * person) an empty set without any read. A failed read holds nothing (fails closed).
 */
export async function permissionsForLists(
  user: Pick<User, 'id' | 'role'> | null | undefined,
  lists: Iterable<unknown>,
  req?: FastifyRequest
): Promise<ReadonlySet<string>> {
  if (!user?.id) return NONE
  if (!mentionsPermission(lists)) return NONE
  try {
    // Loaded only when a list names a permission: a site whose lists hold role ids alone pulls
    // in nothing more.
    const { permissionsOf } = await import('./special-permissions.js')
    return await permissionsOf(user as User, req)
  } catch {
    return NONE
  }
}

/**
 * Sync: does this person pass the stored list? `emptyMeans` = the site's own meaning of an empty
 * list. `permissions` = the set read by permissionsForLists (absent = holds nothing).
 */
export function roleListMatches(
  raw: unknown,
  who: { role: unknown; isAdmin: boolean; permissions?: ReadonlySet<string> | null },
  emptyMeans: boolean
): boolean {
  // Empty is judged on the STORED list, blanks counted (as listAllows does): `[""]` or `[null]`
  // is not empty and lets no one but an admin through, exactly as before special permissions.
  const empty = roleListEntries(raw).length === 0
  return listAllows(
    roleListOf(raw),
    {
      roleId: who.role == null || who.role === '' ? null : String(who.role),
      isAdmin: who.isAdmin,
      permissions: who.permissions ?? NONE
    },
    empty ? emptyMeans : false
  )
}

/**
 * hasPermission (special-permissions.ts), loaded on first use so a site that names a key beside
 * its role list does not pull the evaluator into its import graph. Fails closed.
 */
export async function holdsPermission(
  user: Pick<User, 'id' | 'role'> | null | undefined,
  key: string,
  req?: FastifyRequest
): Promise<boolean> {
  if (!user?.id) return false
  try {
    const { hasPermission } = await import('./special-permissions.js')
    return await hasPermission(user as User, key, req)
  } catch {
    return false
  }
}
