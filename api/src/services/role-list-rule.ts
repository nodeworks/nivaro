// Twin of packages/shared/src/lib/role-list-rule.ts - keep the bodies identical (guard test).
// The one rule for "may this person pass a role list": role ids and `perm:<key>` entries.
export const PERM_PREFIX = 'perm:'

/** A permission key's shape (letters, digits, `.`, `_`, `-`; up to 160). */
export const PERM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/

/** A whole role-list entry naming a special permission: `perm:<key>`. */
export const PERM_ENTRY_RE = /^perm:[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/

export function isPermEntry(entry: string): boolean {
  return typeof entry === 'string' && entry.startsWith(PERM_PREFIX)
}

export function permKeyOf(entry: string): string | null {
  if (!isPermEntry(entry)) return null
  const key = entry.slice(PERM_PREFIX.length)
  return key.length > 0 ? key : null
}

/**
 * A stored role list as its entries, BEFORE blanks are dropped (the empty check counts them: a
 * list of only blank entries is not empty and lets nobody through). An array as it is; text — a
 * JSON array or a comma list, as some rows store it — parsed, each entry trimmed.
 */
export function roleListEntries(list: unknown): readonly unknown[] {
  if (Array.isArray(list)) return list
  if (typeof list !== 'string') return []
  const t = list.trim()
  if (t === '') return []
  let v: unknown
  try {
    v = JSON.parse(t)
  } catch {
    v = t.split(',')
  }
  if (!Array.isArray(v)) return []
  return v.map((x) => (typeof x === 'string' ? x.trim() : x))
}

export function listAllows(
  list: readonly string[] | string | null | undefined,
  who: { roleId: string | null; isAdmin: boolean; permissions: ReadonlySet<string> },
  emptyMeans: boolean
): boolean {
  if (who.isAdmin) return true
  const entries = roleListEntries(list)
  if (entries.length === 0) return emptyMeans
  const role = who.roleId ? who.roleId.toLowerCase() : null
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry === '') continue
    if (isPermEntry(entry)) {
      const key = permKeyOf(entry)
      if (key && who.permissions.has(key)) return true
    } else if (role && entry.toLowerCase() === role) {
      return true
    }
  }
  return false
}
