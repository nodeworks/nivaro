import { describe, expect, it } from 'vitest'
import { navCategories } from '@/layouts/nav-config'
import { permittedCategories } from '@/layouts/nav-layout'
import { HEALTH_HUB, HUB_PATHS, HUBS, hubTabPath, JOBS_HUB } from './hubs'
import {
  isPageHidden,
  type PageAccess,
  PERMISSION_PAGES,
  pagePermissionVerdict,
  permissionPageFor,
  visibleHubTabs
} from './permission-pages'

const admin: PageAccess = { isAdmin: true, permissions: new Set() }
const member = (...keys: string[]): PageAccess => ({ isAdmin: false, permissions: new Set(keys) })
const none = new Set<string>()

/** Every nav path a person gets, flattened (hub entries as the tab they open). */
const navPaths = (disabled: Set<string>, access?: PageAccess) =>
  permittedCategories(navCategories, disabled, new Set(), access).flatMap((c) =>
    c.items.map((i) => i.to)
  )

/** Every path the regular sidebar can show, so a role can hide them all. */
const everyNavPath = new Set(navCategories.flatMap((c) => c.items.map((i) => i.to)))
const everyHubTab = new Set(HUBS.flatMap((h) => h.tabs.map((t) => t.legacy ?? hubTabPath(h, t))))
const hideEverything = new Set([...everyNavPath, ...everyHubTab])

/**
 * The pages a signed-in person who is not an administrator and holds no key may no longer be
 * offered. Each names what answered them before special permissions (base a6cc48895): a page is
 * listed only because its own read refused them there, or (`'*'` keys) because a person without
 * the key exists only once an administrator took it away, and the route now refuses them.
 */
const MAY_DISAPPEAR_FOR_NON_HOLDERS: Record<string, string> = {
  '/ask': "'*' core.ai.ask: open to all at base; refused once taken away (Ask AI routes)",
  '/command': "'*' core.command_center.view: open at base; ccReadAuth refuses once taken away",
  '/imports': 'imports.ts addHook(preHandler, requireAdmin)',
  '/submission-forms': "submission-forms.ts GET '/' requireAdmin",
  '/data-integrity/people': 'inactive-user-links.ts addHook(preHandler, requireAdmin)',
  '/access': 'access-requests.ts GET /access-requests requireAdmin',
  '/announcements': "announcements.ts GET '/' requireAdmin",
  '/delivery': 'mail-log.ts addHook(preHandler, requireAdmin)',
  '/reports/scheduled': 'scheduled-reports.ts addHook(preHandler, requireAdmin)',
  '/activity':
    "activity.ts GET '/' activityListGate (whole log admin-only), activity-table.ts /table requireAdmin",
  '/analytics/replays': "session-recordings.ts GET '/' and /people requireAdmin",
  '/connections/webhooks': 'webhooks.ts addHook(preHandler, requireAdmin)',
  '/webhooks': 'webhooks.ts addHook(preHandler, requireAdmin)',
  '/connections/sync-jobs': 'sync-jobs.ts addHook(preHandler, requireAdmin)',
  '/health': 'health.ts GET /health/detailed requireAdmin',
  '/health/monitors': 'monitors.ts addHook(preHandler, requireAdmin)',
  '/jobs': "job-runs.ts addHook(preHandler, requireAdmin), cron.ts GET '/' requireAdmin",
  '/jobs/timeline': "cron-timeline.ts GET '/' requireAdmin",
  '/traffic-map': 'traffic-map.ts addHook(preHandler, requireAdmin)',
  '/api-keys': 'api-keys.ts addHook(preHandler, requireAdmin)',
  '/special-permissions':
    "special-permissions.ts GET '/' requireAdmin (nav adminOnly, not on 0.3.230)"
}

describe('permission page table', () => {
  it('names only registered keys and real pages', () => {
    const unregistered = [
      'core.pipelines.edit',
      'core.layouts.edit',
      'core.mail.edit_templates',
      'core.exports.unlimited',
      'core.records.reopen',
      'core.workflow.change_pipeline',
      'core.workflow.delegate_others'
    ]
    for (const p of PERMISSION_PAGES) {
      for (const k of p.keys) expect(unregistered, `${p.path} ${k}`).not.toContain(k)
      // A hub path in the table must be a real tab (else it would silently match nothing).
      const hubBase = HUBS.find((h) => p.path === h.base || p.path.startsWith(`${h.base}/`))
      if (hubBase) expect(HUB_PATHS.has(p.path), p.path).toBe(true)
    }
  })

  it('matches a hub tab exactly and other pages by prefix', () => {
    expect(permissionPageFor('/health')?.keys).toEqual(['core.ops.view_health'])
    expect(permissionPageFor('/health/telemetry')).toBeNull()
    expect(permissionPageFor('/imports/12')?.path).toBe('/imports')
    // The owner matrix is administrators' again this release (key dropped): no page entry.
    expect(permissionPageFor('/pipelines/abc')).toBeNull()
    expect(permissionPageFor('/traffic-map/')?.path).toBe('/traffic-map')
    expect(permissionPageFor('/collections')).toBeNull()
  })

  it('administrators are never judged by it', () => {
    for (const p of PERMISSION_PAGES) expect(pagePermissionVerdict(p.path, admin)).toBeNull()
    expect(isPageHidden('/health', none, admin)).toBe(false)
  })

  it('a gate page is open to holders and closed to everyone else', () => {
    expect(pagePermissionVerdict('/traffic-map', member('core.traffic_map.view'))).toBe('open')
    expect(pagePermissionVerdict('/traffic-map', member())).toBe('closed')
    expect(pagePermissionVerdict('/jobs', member('core.jobs.run_now'))).toBe('open')
    expect(pagePermissionVerdict('/jobs/calendar', member('core.jobs.run_now'))).toBeNull()
  })

  it('an opens page is additive: holders always, others as their role says', () => {
    expect(isPageHidden('/chaos', new Set(['/chaos']), member('core.chaos.operate'))).toBe(false)
    expect(isPageHidden('/chaos', new Set(['/chaos']), member())).toBe(true)
    expect(isPageHidden('/chaos', none, member())).toBe(false)
    expect(isPageHidden('/activity', none, member('core.activity.read_all'))).toBe(false)
  })
})

describe('nav filter with special permissions', () => {
  it('administrators: unchanged', () => {
    expect(navPaths(none, admin)).toEqual(navPaths(none))
  })

  it('a non-holder loses only the pages on the allow-list, and still sees Teams', () => {
    const keys = (access?: PageAccess) =>
      permittedCategories(navCategories, none, new Set(), access).flatMap((c) =>
        c.items.map((i) => i.key)
      )
    const before = keys()
    const after = keys(member())
    const gone = before.filter((k) => !after.includes(k))
    for (const k of gone) expect(MAY_DISAPPEAR_FOR_NON_HOLDERS, k).toHaveProperty(k)
    expect(after).toContain('/user-groups')
    expect(after).toContain('/collections')
    expect(after).not.toContain('/traffic-map')
  })

  it('every gate page is on the allow-list (a new one must say what answered 403)', () => {
    for (const p of PERMISSION_PAGES)
      if (p.kind === 'gate') expect(MAY_DISAPPEAR_FOR_NON_HOLDERS, p.path).toHaveProperty(p.path)
  })

  it('a holder whose role hides everything sees exactly their pages', () => {
    expect(navPaths(hideEverything, member())).toEqual([])
    expect(navPaths(hideEverything, member('core.traffic_map.view'))).toEqual(['/traffic-map'])
    expect(navPaths(hideEverything, member('core.ops.view_health')).sort()).toEqual(
      ['/health', '/jobs'].sort()
    )
    expect(
      navPaths(hideEverything, member('core.imports.run', 'core.api_keys.create_own')).sort()
    ).toEqual(['/api-keys', '/imports'])
  })

  it('a hub shows a holder only the tabs their permission opens', () => {
    expect(
      visibleHubTabs(HEALTH_HUB, hideEverything, member('core.ops.view_health')).map((t) => t.path)
    ).toEqual(['', 'monitors'])
    expect(
      visibleHubTabs(JOBS_HUB, hideEverything, member('core.jobs.run_now')).map((t) => t.path)
    ).toEqual([''])
    // Without the role hiding them, a holder keeps the hub's other tabs as before.
    expect(visibleHubTabs(HEALTH_HUB, none, member('core.ops.view_health')).length).toBe(
      HEALTH_HUB.tabs.length
    )
  })
})

describe('every-role pages (Ask AI, Command Center): role UI settings still hide them', () => {
  it('a role that hides /ask or /command keeps them hidden, as on 0.3.230', () => {
    const everyone = member('core.ai.ask', 'core.command_center.view')
    expect(isPageHidden('/ask', new Set(['/ask']), everyone)).toBe(true)
    expect(isPageHidden('/command', new Set(['/command']), everyone)).toBe(true)
    expect(navPaths(new Set(['/ask', '/command']), everyone)).not.toContain('/ask')
    expect(navPaths(new Set(['/ask', '/command']), everyone)).not.toContain('/command')
    // Not hidden by the role: shown to a holder, hidden once the key is taken away.
    expect(isPageHidden('/ask', none, everyone)).toBe(false)
    expect(isPageHidden('/ask', none, member())).toBe(true)
    // Unknown access (a failed read): role settings alone, as before.
    expect(isPageHidden('/ask', none, null)).toBe(false)
    expect(isPageHidden('/ask', new Set(['/ask']), null)).toBe(true)
  })
})

describe('Special permissions nav entry', () => {
  it('only administrators see it (every read behind it is admin-only)', () => {
    expect(navPaths(none, admin)).toContain('/special-permissions')
    expect(navPaths(none, member())).not.toContain('/special-permissions')
    // Unknown access for a non-admin (null): not offered either.
    expect(
      permittedCategories(navCategories, none, new Set(), null).flatMap((c) =>
        c.items.map((i) => i.to)
      )
    ).not.toContain('/special-permissions')
  })
})

describe('page guard', () => {
  it('lets a holder through to exactly their pages', () => {
    const holder = member('core.traffic_map.view')
    expect(isPageHidden('/traffic-map', hideEverything, holder)).toBe(false)
    expect(isPageHidden('/health', hideEverything, holder)).toBe(true)
    expect(isPageHidden('/settings', hideEverything, holder)).toBe(true)
  })

  it('sends a non-holder away from a permission-only page; role settings decide the rest', () => {
    expect(isPageHidden('/traffic-map', none, member())).toBe(true)
    expect(isPageHidden('/settings', none, member())).toBe(false)
    expect(isPageHidden('/settings', new Set(['/settings']), member())).toBe(true)
  })
})
