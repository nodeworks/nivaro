/**
 * Which purpose group a special permission sits in on the list — one pure mapping by key
 * prefix (no server field). Core keys group by their second segment (`core.<area>.<name>`),
 * extension keys by their extension, `custom.*` under Custom, anything else under Other.
 */

export interface PermissionGroup {
  id: string
  label: string
  /** Sort position: core purposes first, then extensions (A–Z), Custom, Other. */
  order: number
}

const CORE_GROUPS: Array<{ id: string; label: string; areas: string[] }> = [
  {
    id: 'records',
    label: 'Records & data',
    areas: ['records', 'fields', 'layouts', 'templates', 'views', 'activity', 'exports', 'imports']
  },
  {
    id: 'workflow',
    label: 'Workflow & approvals',
    areas: ['workflow', 'sla', 'addendums', 'pipelines']
  },
  { id: 'ai', label: 'AI', areas: ['ai'] },
  {
    id: 'communication',
    label: 'Communication',
    areas: ['chat', 'announcements', 'notifications', 'mail', 'forms']
  },
  {
    id: 'reports',
    label: 'Reports & dashboards',
    areas: ['dashboards', 'reports', 'command_center', 'traffic_map', 'queries']
  },
  {
    id: 'integrations',
    label: 'Integrations',
    areas: ['integrations', 'webhooks', 'sync_jobs', 'mcp', 'api_keys', 'trackers']
  },
  {
    id: 'people',
    label: 'People & access',
    areas: ['people', 'teams', 'access_requests', 'support']
  },
  {
    id: 'operations',
    label: 'Operations',
    areas: ['ops', 'jobs', 'chaos', 'replays', 'help_videos']
  }
]

const BY_AREA = new Map<string, PermissionGroup>()
CORE_GROUPS.forEach((g, i) => {
  for (const area of g.areas) BY_AREA.set(area, { id: g.id, label: g.label, order: i + 1 })
})

const EXTENSION_ORDER = 100
export const CUSTOM_GROUP: PermissionGroup = { id: 'custom', label: 'Custom', order: 200 }
export const OTHER_GROUP: PermissionGroup = { id: 'other', label: 'Other', order: 300 }

/** Words an extension id carries that say nothing about what it is ("efp-ops" → "EFP"). */
const FILLER = new Set(['ops', 'ext', 'extension', 'plugin', 'nivaro'])

/** An extension id in plain words: "efp-ops" → "EFP", "cloud-billing-portal" → "Cloud Billing Portal". */
export function extensionLabel(id: string): string {
  const words = id.split(/[-_.\s]+/).filter(Boolean)
  const kept = words.filter((w) => !FILLER.has(w.toLowerCase()))
  const use = kept.length ? kept : words
  if (!use.length) return 'Extension'
  return use
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

export function permissionGroupOf(p: {
  key: string
  source?: string | null
  extension_id?: string | null
}): PermissionGroup {
  const key = p.key ?? ''
  if (key.startsWith('core.')) return BY_AREA.get(key.split('.')[1] ?? '') ?? OTHER_GROUP
  if (key.startsWith('custom.')) return CUSTOM_GROUP
  if (p.source === 'extension') {
    const ext = p.extension_id || (key.includes('.') ? key.split('.')[0] : '')
    if (ext) return { id: `ext:${ext}`, label: extensionLabel(ext), order: EXTENSION_ORDER }
  }
  if (p.source === 'custom') return CUSTOM_GROUP
  return OTHER_GROUP
}

/** Groups in display order: by `order`, then label (extensions A–Z). */
export function compareGroups(a: PermissionGroup, b: PermissionGroup): number {
  return a.order - b.order || a.label.localeCompare(b.label)
}
