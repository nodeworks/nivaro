import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { PERM_PREFIX } from './role-list-rule.js'

/**
 * "Used by": every stored role list that names `perm:<key>` (special permissions, migration
 * 600). An admin-made permission can't be deleted while one does (deleteCustom), and the
 * permission page lists them.
 *
 * Each store is read with a LIKE prefilter on the bound entry text, then parsed: the entry must
 * be an exact string inside the stored JSON (or comma list), so a key that is only a prefix of
 * another (`custom.a` vs `custom.ab`) or a LIKE wildcard in the key never counts. A store whose
 * table or column is not there (an app behind that migration) is skipped; any other failure
 * throws, so a delete is never let through on a scan that did not run.
 */

export interface UsedBy {
  kind: string
  label: string
  href: string
}

/** Does this stored value (JSON text, parsed JSON or a comma list) hold `entry` anywhere? */
export function holdsEntry(value: unknown, entry: string): boolean {
  let v = value
  if (typeof v === 'string') {
    const t = v.trim()
    if (t === '') return false
    try {
      v = JSON.parse(t)
    } catch {
      return t.split(',').some((x) => x.trim() === entry)
    }
  }
  return deepHas(v, entry, 0)
}

/** A string that is itself JSON (a settings column kept as text inside an override). */
function nested(s: string): unknown {
  const t = s.trim()
  if (!t.startsWith('[') && !t.startsWith('{')) return undefined
  try {
    return JSON.parse(t)
  } catch {
    return undefined
  }
}

function deepHas(v: unknown, entry: string, depth: number): boolean {
  if (depth > 12 || v == null) return false
  if (typeof v === 'string') {
    if (v.trim() === entry) return true
    const inner = nested(v)
    return inner !== undefined && deepHas(inner, entry, depth + 1)
  }
  if (Array.isArray(v)) return v.some((x) => deepHas(x, entry, depth + 1))
  if (typeof v === 'object')
    return Object.values(v as Record<string, unknown>).some((x) => deepHas(x, entry, depth + 1))
  return false
}

/** Paths (object keys) under which `entry` sits — used to name what an override names it. */
function pathsTo(v: unknown, entry: string, path: string[] = [], depth = 0): string[][] {
  if (depth > 12 || v == null) return []
  if (typeof v === 'string') {
    if (v.trim() === entry) return [path]
    const inner = nested(v)
    return inner === undefined ? [] : pathsTo(inner, entry, path, depth + 1)
  }
  if (Array.isArray(v)) return v.flatMap((x) => pathsTo(x, entry, path, depth + 1))
  if (typeof v === 'object')
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) =>
      pathsTo(x, entry, [...path, k], depth + 1)
    )
  return []
}

function likeOf(entry: string): string {
  return `%${entry}%`
}

/** The rows of `table` whose `column` mentions the entry (null when the store is not there). */
async function candidates<T extends Record<string, unknown>>(
  table: string,
  column: string,
  cols: string[],
  entry: string
): Promise<T[] | null> {
  if (!(await hasColumn(table, column))) return null
  return (await db(table)
    .where(column, 'like', likeOf(entry))
    .select([...new Set([...cols, column])])) as T[]
}

function quoted(s: unknown): string {
  return `"${String(s ?? '')}"`
}

const enc = encodeURIComponent

export async function usedBy(key: string): Promise<UsedBy[]> {
  if (typeof key !== 'string' || key === '') return []
  const entry = `${PERM_PREFIX}${key}`
  const out: UsedBy[] = []

  // Form layouts: conditions.role_ids (which form a person gets).
  const layouts = await candidates<{
    id: number
    collection: string
    name: string
    conditions: unknown
  }>('nivaro_collection_layouts', 'conditions', ['id', 'collection', 'name'], entry)
  for (const r of layouts ?? []) {
    if (!holdsEntry(r.conditions, entry)) continue
    out.push({
      kind: 'layout',
      label: `Form ${quoted(r.name)} on ${r.collection}`,
      href: `/data-model/${enc(r.collection)}?tab=groups&layout=${r.id}`
    })
  }

  // Pipeline transitions: required_roles.
  const transitions = await candidates<{
    id: string
    template: string
    label: string
    required_roles: unknown
  }>('nivaro_workflow_transitions', 'required_roles', ['id', 'template', 'label'], entry)
  for (const r of transitions ?? []) {
    if (!holdsEntry(r.required_roles, entry)) continue
    out.push({
      kind: 'transition',
      label: `Transition ${quoted(r.label)}`,
      href: `/pipelines/${enc(String(r.template))}`
    })
  }

  // Pipeline bindings: start_state_roles (create a record in a chosen step).
  const bindings = await candidates<{
    id: number
    template: string
    collection: string
    start_state_roles: unknown
  }>('nivaro_workflow_bindings', 'start_state_roles', ['id', 'template', 'collection'], entry)
  for (const r of bindings ?? []) {
    if (!holdsEntry(r.start_state_roles, entry)) continue
    out.push({
      kind: 'start_state',
      label: `Start-in-step roles on ${r.collection}`,
      href: `/pipelines/${enc(String(r.template))}`
    })
  }

  // Bulk actions: access.role_ids.
  const bulk = await candidates<{ id: number; collection: string; label: string; access: unknown }>(
    'nivaro_bulk_actions',
    'access',
    ['id', 'collection', 'label'],
    entry
  )
  for (const r of bulk ?? []) {
    if (!holdsEntry(r.access, entry)) continue
    out.push({
      kind: 'bulk_action',
      label: `Bulk action ${quoted(r.label)} on ${r.collection}`,
      href: `/data-model/${enc(r.collection)}`
    })
  }

  // Collections: addendum_allowed_roles.
  const addenda = await candidates<{ collection: string; addendum_allowed_roles: unknown }>(
    'nivaro_collections',
    'addendum_allowed_roles',
    ['collection'],
    entry
  )
  for (const r of addenda ?? []) {
    if (!holdsEntry(r.addendum_allowed_roles, entry)) continue
    out.push({
      kind: 'addendum',
      label: `Addendum roles on ${r.collection}`,
      href: `/data-model/${enc(r.collection)}`
    })
  }

  // Settings (the shared row): lock takeover, help-video authors, AI "Let AI do it" roles.
  const settingStores: Array<{ column: string; kind: string; label: string; href: string }> = [
    {
      column: 'lock_takeover_roles',
      kind: 'lock_takeover',
      label: 'Edit lock takeover roles',
      href: '/settings'
    },
    {
      column: 'help_video_author_roles',
      kind: 'help_video_authors',
      label: 'Help video authors',
      href: '/help-videos'
    },
    { column: 'ai_models', kind: 'ai_task_do', label: 'Let AI do it roles', href: '/settings' }
  ]
  for (const s of settingStores) {
    const rows = await candidates<Record<string, unknown>>('nivaro_settings', s.column, [], entry)
    if ((rows ?? []).some((r) => holdsEntry(r[s.column], entry)))
      out.push({ kind: s.kind, label: s.label, href: s.href })
  }

  // Per-instance settings layer (nivaro_settings_overrides.data): chaos operators and any
  // settings column overridden for this instance.
  const overrides = await candidates<{ instance_key: string; data: unknown }>(
    'nivaro_settings_overrides',
    'data',
    ['instance_key'],
    entry
  )
  const seen = new Set<string>()
  for (const r of overrides ?? []) {
    let data: unknown = r.data
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data)
      } catch {
        continue
      }
    }
    for (const path of pathsTo(data, entry)) {
      const top = path[0] ?? ''
      const hit =
        top === 'chaos'
          ? { kind: 'chaos_operators', label: 'Chaos operators', href: '/chaos' }
          : (settingStores.find((s) => s.column === top) ?? {
              kind: 'instance_setting',
              label: `Instance setting ${quoted(top)}`,
              href: '/settings'
            })
      const once = `${hit.kind}\u0000${r.instance_key}`
      if (seen.has(once)) continue
      seen.add(once)
      out.push({
        kind: hit.kind,
        label: `${hit.label} (${r.instance_key})`,
        href: hit.href
      })
    }
  }

  // Issue trackers: sync.create_roles.
  const trackers = await candidates<{ id: number; name: string; sync: unknown }>(
    'nivaro_tracker_connections',
    'sync',
    ['id', 'name'],
    entry
  )
  for (const r of trackers ?? []) {
    if (!holdsEntry(r.sync, entry)) continue
    out.push({
      kind: 'tracker',
      label: `Issue tracker ${quoted(r.name)} create roles`,
      href: '/connections/trackers'
    })
  }

  // Feature flags: role_ids.
  const flags = await candidates<{
    id: number
    key: string
    label: string | null
    role_ids: unknown
  }>('nivaro_feature_flags', 'role_ids', ['id', 'key', 'label'], entry)
  for (const r of flags ?? []) {
    if (!holdsEntry(r.role_ids, entry)) continue
    out.push({
      kind: 'feature_flag',
      label: `Feature flag ${quoted(r.label || r.key)}`,
      href: '/feature-flags'
    })
  }

  // Pages: allowed_roles.
  const pages = await candidates<{ id: number; name: string; allowed_roles: unknown }>(
    'nivaro_pages',
    'allowed_roles',
    ['id', 'name'],
    entry
  )
  for (const r of pages ?? []) {
    if (!holdsEntry(r.allowed_roles, entry)) continue
    out.push({ kind: 'page', label: `Page ${quoted(r.name)}`, href: `/pages-admin/${r.id}/edit` })
  }

  // Retention policies: exclusion_roles.
  const retention = await candidates<{ id: number; name: string; exclusion_roles: unknown }>(
    'nivaro_retention_policies',
    'exclusion_roles',
    ['id', 'name'],
    entry
  )
  for (const r of retention ?? []) {
    if (!holdsEntry(r.exclusion_roles, entry)) continue
    out.push({
      kind: 'retention',
      label: `Retention policy ${quoted(r.name)} exclusions`,
      href: '/security-center/retention'
    })
  }

  return out
}
