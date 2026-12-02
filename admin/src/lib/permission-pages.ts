import { EVERY_ROLE_KEYS } from '@nivaro/shared'
import { type HubDef, hubForPath, hubTabPath, isPathDisabled } from './hubs'

/**
 * Admin pages a special permission decides (spec 2026-12-01 "Admin UI", Task 19).
 *
 * The browser never judges access: every route behind these pages checks the permission on the
 * server. This table only decides what the navigation, the hub strips, the command palette and
 * the page guard offer a person who is not an administrator, so a holder is offered the page
 * their permission opens and nobody is offered a page that would only refuse them.
 *
 * Two kinds of entry:
 *  - `gate`: the page exists only for the ability (its routes answer 403 to everyone else, or
 *    the page is the ability itself, like Ask AI). A person who is not an administrator sees it
 *    exactly when they hold one of its keys — even when their role's UI settings hide it, since a
 *    permission given to them is the more deliberate choice — and never without one.
 *  - `opens`: others reach the page some other way too (a role list, their own rows). A holder
 *    sees it even when their role's UI settings hide it; everyone else is judged as before.
 *
 * EXCEPT every-role keys (EVERY_ROLE_KEYS: Ask AI, the Command Center): every role holds them,
 * so holding one says nothing new — a role whose UI settings hide the page keeps it hidden, as
 * before 0.3.231 (hidden when the role hides it OR the key is not held).
 *
 * Paths are hub tab paths (matched exactly, see lib/hubs.ts) or page prefixes ('/imports' also
 * covers '/imports/12'). Keys that are not registered open nothing and are not listed here.
 * Administrators are never judged by this table.
 */
export type PermissionPage = {
  path: string
  keys: readonly string[]
  kind: 'gate' | 'opens'
}

export const PERMISSION_PAGES: readonly PermissionPage[] = [
  // Home
  { path: '/ask', keys: ['core.ai.ask'], kind: 'gate' },
  { path: '/command', keys: ['core.command_center.view'], kind: 'gate' },
  // Data
  { path: '/imports', keys: ['core.imports.run'], kind: 'gate' },
  { path: '/submission-forms', keys: ['core.forms.create_public'], kind: 'gate' },
  { path: '/data-integrity/people', keys: ['core.people.handoff_inactive'], kind: 'gate' },
  // People and access
  // Teams read for everyone (GET /user-groups is requireAuth); a holder also manages them.
  { path: '/user-groups', keys: ['core.teams.manage'], kind: 'opens' },
  { path: '/access', keys: ['core.access_requests.approve'], kind: 'gate' },
  // Communication
  { path: '/announcements', keys: ['core.announcements.post'], kind: 'gate' },
  { path: '/delivery', keys: ['core.mail.resend'], kind: 'gate' },
  // Reports and activity
  { path: '/reports/scheduled', keys: ['core.reports.schedule'], kind: 'gate' },
  // The Log tab (its Table; the Timeline and /activity/:id answer 403 to anyone else). The
  // Audit report tab stays as it was: its list is an administrator's, and the Table exports
  // the same audit CSV.
  { path: '/activity', keys: ['core.activity.read_all'], kind: 'gate' },
  { path: '/analytics/replays', keys: ['core.replays.watch'], kind: 'gate' },
  // Connections
  { path: '/connections/webhooks', keys: ['core.webhooks.manage'], kind: 'gate' },
  // A webhook's own page (/webhooks/:id; '/webhooks' itself redirects to the tab above).
  { path: '/webhooks', keys: ['core.webhooks.manage'], kind: 'gate' },
  { path: '/connections/sync-jobs', keys: ['core.sync_jobs.run'], kind: 'gate' },
  // Operations
  { path: '/health', keys: ['core.ops.view_health'], kind: 'gate' },
  { path: '/health/monitors', keys: ['core.ops.view_health'], kind: 'gate' },
  { path: '/jobs', keys: ['core.ops.view_health', 'core.jobs.run_now'], kind: 'gate' },
  { path: '/jobs/timeline', keys: ['core.ops.view_health'], kind: 'gate' },
  { path: '/traffic-map', keys: ['core.traffic_map.view'], kind: 'gate' },
  { path: '/chaos', keys: ['core.chaos.operate'], kind: 'opens' },
  // Developer
  { path: '/api-keys', keys: ['core.api_keys.create_own'], kind: 'gate' }
]

/** What the browser knows about the person (useMyAccess). */
export type PageAccess = {
  isAdmin: boolean
  permissions: ReadonlySet<string>
}

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

/**
 * The entry that decides this pathname, or null. A hub tab is matched only by its own tab path
 * (so '/health' never decides '/health/telemetry'); any other path by its longest prefix.
 */
export function permissionPageFor(pathname: string): PermissionPage | null {
  const path = trimSlash(pathname)
  const hub = hubForPath(path)
  if (hub) {
    const tabPath = hubTabPath(hub.hub, hub.tab)
    return PERMISSION_PAGES.find((p) => p.path === tabPath) ?? null
  }
  let best: PermissionPage | null = null
  for (const p of PERMISSION_PAGES) {
    if (path !== p.path && !path.startsWith(`${p.path}/`)) continue
    // A prefix entry never reaches into another hub's tabs ('/health' is a hub tab, matched
    // above); here it covers detail routes like '/imports/12' and '/pipelines/<id>'.
    if (!best || p.path.length > best.path.length) best = p
  }
  return best
}

/**
 * The table's verdict for a person who is not an administrator: 'open' (they hold a key that
 * opens the page), 'closed' (a gate page they hold no key for) or null (the table has no say;
 * the role's UI settings decide as before). Administrators: always null.
 */
export function pagePermissionVerdict(
  pathname: string,
  access: PageAccess | null | undefined
): 'open' | 'closed' | null {
  if (!access || access.isAdmin) return null
  const page = permissionPageFor(pathname)
  if (!page) return null
  if (page.keys.some((k) => access.permissions.has(k))) return 'open'
  return page.kind === 'gate' ? 'closed' : null
}

/**
 * Whether this pathname is hidden from the person: the permission table first, then their
 * role's disabled paths (lib/hubs.ts isPathDisabled, unchanged).
 */
export function isPageHidden(
  pathname: string,
  disabled: Set<string>,
  access?: PageAccess | null
): boolean {
  const verdict = pagePermissionVerdict(pathname, access)
  if (verdict === 'closed') return true
  if (verdict === 'open' && !everyRolePage(pathname)) return false
  return isPathDisabled(pathname, disabled)
}

/** The page's keys are all every-role keys: holding one never beats the role's UI settings. */
function everyRolePage(pathname: string): boolean {
  const page = permissionPageFor(pathname)
  return !!page && page.keys.every((k) => EVERY_ROLE_KEYS.has(k))
}

/** The tabs of a hub the person may open (role settings and special permissions). */
export function visibleHubTabs(hub: HubDef, disabled: Set<string>, access?: PageAccess | null) {
  return hub.tabs.filter((t) => !isPageHidden(hubTabPath(hub, t), disabled, access))
}
