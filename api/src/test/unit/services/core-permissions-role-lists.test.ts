import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Special permissions, Task 13 (core group 1): seven keys stand beside today's role-list
// settings. At each site: a holder passes where the list alone refuses; a person Removed from
// the key (they no longer hold it) is refused when only the key let them in; a member of a
// listed role is unaffected either way. A `perm:` entry in the list itself works too (Task 6).

type Row = Record<string, unknown>
const tables = vi.hoisted(() => ({ first: {} as Record<string, Row | undefined> }))
function chain(table: string): Record<string, unknown> {
  const name = table.replace(/ as \w+$/, '')
  const c: Record<string, unknown> = {}
  for (const m of ['where', 'whereIn', 'whereNull', 'select', 'orderBy', 'leftJoin']) c[m] = () => c
  c.first = () => Promise.resolve(tables.first[name])
  return c
}
vi.mock('../../../db/index.js', () => ({ db: vi.fn((t: string) => chain(t)) }))
vi.mock('../../../services/help-video-render.js', () => ({ queueRender: vi.fn() }))

const perms = vi.hoisted(() => ({ held: new Map<string, Set<string>>() }))
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async (u: { id: string }) => perms.held.get(String(u.id)) ?? new Set()),
  hasPermission: vi.fn(
    async (u: { id: string } | null, key: string) =>
      !!u && (perms.held.get(String(u.id))?.has(key) ?? false)
  )
}))

import { mayTakeOver } from '../../../routes/item-locks.js'
import { canCreateAddendum } from '../../../services/addendum-approve.js'
import { isChaosOperator } from '../../../services/chaos/operator.js'
import {
  _setChaosSettingsForTests,
  normalizeChaosSettings
} from '../../../services/chaos/settings.js'
import {
  ADDENDUMS_CREATE,
  AI_TASK_DO,
  CHAOS_OPERATE,
  HELP_VIDEOS_AUTHOR,
  PERMISSIONS,
  RECORDS_CREATE_IN_STEP,
  RECORDS_TAKE_OVER_LOCK,
  TRACKERS_CREATE_ISSUE
} from '../../../services/core-permissions/role-lists.js'
import {
  authorRoleIds,
  bustAuthorRoleCache,
  isAuthor,
  parseVisibility
} from '../../../services/help-videos.js'
import { passesCreateRoles } from '../../../services/trackers/create-access.js'

const LISTED = 'aaaaaaaa-1111-4111-8111-111111111111'
const OTHER = 'bbbbbbbb-2222-4222-8222-222222222222'
const holder = { id: 'h1', role: OTHER }
const removed = { id: 'r1', role: OTHER }
const member = { id: 'm1', role: LISTED.toUpperCase() }
const memberRemoved = { id: 'm2', role: LISTED }

function grant(key: string) {
  perms.held.set('h1', new Set([key]))
  // r1 and m2 were Removed from the key: they hold nothing.
}

beforeEach(() => {
  perms.held.clear()
  tables.first = {}
  bustAuthorRoleCache()
})
afterEach(() => _setChaosSettingsForTests(null))

describe('the seven group-1 keys', () => {
  it('are registered with labels and no default roles (day one unchanged)', () => {
    expect(PERMISSIONS.map((p) => p.key)).toEqual([
      HELP_VIDEOS_AUTHOR,
      RECORDS_TAKE_OVER_LOCK,
      RECORDS_CREATE_IN_STEP,
      ADDENDUMS_CREATE,
      TRACKERS_CREATE_ISSUE,
      CHAOS_OPERATE,
      AI_TASK_DO
    ])
    for (const p of PERMISSIONS) {
      expect(p.label.length).toBeGreaterThan(3)
      expect(p.defaultRoles).toBeUndefined()
    }
  })
})

describe('core.help_videos.author', () => {
  it('holder authors beside the author roles; Removed refused; members unaffected', async () => {
    tables.first.nivaro_settings = { help_video_author_roles: JSON.stringify([LISTED]) }
    grant(HELP_VIDEOS_AUTHOR)
    expect(await isAuthor(holder as never, false)).toBe(true)
    expect(await isAuthor(removed as never, false)).toBe(false)
    expect(await isAuthor(member as never, false)).toBe(true)
    expect(await isAuthor(memberRemoved as never, false)).toBe(true)
  })

  it('a perm: entry in the author roles stays verbatim and admits its holders', async () => {
    tables.first.nivaro_settings = {
      help_video_author_roles: JSON.stringify([LISTED.toLowerCase(), 'perm:custom.Video_Crew'])
    }
    expect(await authorRoleIds()).toEqual([LISTED.toUpperCase(), 'perm:custom.Video_Crew'])
    perms.held.set('h1', new Set(['custom.Video_Crew']))
    expect(await isAuthor(holder as never, false)).toBe(true)
    expect(await isAuthor(removed as never, false)).toBe(false)
  })

  it('video visibility keeps a perm: entry verbatim (role ids upper-cased as before)', () => {
    const vis = parseVisibility(
      JSON.stringify({ mode: 'roles', role_ids: [LISTED.toLowerCase(), 'perm:custom.Video_Crew'] })
    )
    expect(vis.role_ids).toEqual([LISTED.toUpperCase(), 'perm:custom.Video_Crew'])
  })
})

describe('core.records.take_over_lock', () => {
  it('holder takes over beside lock_takeover_roles; Removed refused; members unaffected', async () => {
    tables.first.nivaro_settings = { lock_takeover_roles: JSON.stringify([LISTED]) }
    grant(RECORDS_TAKE_OVER_LOCK)
    expect(await mayTakeOver(holder, false)).toBe(true)
    expect(await mayTakeOver(removed, false)).toBe(false)
    expect(await mayTakeOver(member, false)).toBe(true)
    expect(await mayTakeOver(memberRemoved, false)).toBe(true)
    expect(await mayTakeOver(undefined, true)).toBe(true)
  })

  it('a perm: entry in the list admits its holders', async () => {
    tables.first.nivaro_settings = { lock_takeover_roles: JSON.stringify(['perm:custom.fixers']) }
    perms.held.set('h1', new Set(['custom.fixers']))
    expect(await mayTakeOver(holder, false)).toBe(true)
    expect(await mayTakeOver(removed, false)).toBe(false)
  })
})

describe('core.addendums.create', () => {
  const enabled = (roles: unknown) => {
    tables.first.nivaro_collections = {
      addendums_enabled: 1,
      addendum_allowed_roles: JSON.stringify(roles),
      addendum_allowed_states: null
    }
  }
  const ask = (u: { id: string; role: string }) =>
    canCreateAddendum('workflows', 1, { roleId: u.role, isAdmin: false, user: u as never })

  it('holder creates beside the allowed roles; Removed refused; members unaffected', async () => {
    enabled([LISTED])
    grant(ADDENDUMS_CREATE)
    expect((await ask(holder)).ok).toBe(true)
    expect((await ask(removed)).ok).toBe(false)
    expect((await ask(member)).ok).toBe(true)
    expect((await ask(memberRemoved)).ok).toBe(true)
  })

  it('role ids now match case-blind; a perm: entry admits its holders', async () => {
    enabled([LISTED.toLowerCase(), 'perm:custom.addenda'])
    expect((await ask({ id: 'x', role: LISTED.toUpperCase() })).ok).toBe(true)
    perms.held.set('h1', new Set(['custom.addenda']))
    expect((await ask(holder)).ok).toBe(true)
    expect((await ask(removed)).ok).toBe(false)
  })

  it('a collection with addendums off stays off for a holder', async () => {
    tables.first.nivaro_collections = { addendums_enabled: 0 }
    grant(ADDENDUMS_CREATE)
    expect((await ask(holder)).ok).toBe(false)
  })
})

describe('core.trackers.create_issue', () => {
  const req = (u: { id: string; role: string }) => ({ user: u, isAdmin: false }) as never

  it('holder passes the create roles; Removed refused; members unaffected', async () => {
    grant(TRACKERS_CREATE_ISSUE)
    expect(await passesCreateRoles(req(holder), [LISTED])).toBe(true)
    expect(await passesCreateRoles(req(removed), [LISTED])).toBe(false)
    expect(await passesCreateRoles(req(member), [LISTED])).toBe(true)
    expect(await passesCreateRoles(req(memberRemoved), [LISTED])).toBe(true)
  })

  it('a perm: entry in create_roles admits its holders', async () => {
    perms.held.set('h1', new Set(['custom.reporters']))
    expect(await passesCreateRoles(req(holder), ['perm:custom.reporters'])).toBe(true)
    expect(await passesCreateRoles(req(removed), ['perm:custom.reporters'])).toBe(false)
  })
})

describe('core.chaos.operate', () => {
  it('holder operates beside operator_roles; Removed refused; members unaffected', async () => {
    _setChaosSettingsForTests(normalizeChaosSettings({ operator_roles: [LISTED] }))
    grant(CHAOS_OPERATE)
    expect(await isChaosOperator(holder, false)).toBe(true)
    expect(await isChaosOperator(removed, false)).toBe(false)
    expect(await isChaosOperator(member, false)).toBe(true)
    expect(await isChaosOperator(memberRemoved, false)).toBe(true)
  })

  it('a perm: entry in operator_roles admits its holders', async () => {
    _setChaosSettingsForTests(normalizeChaosSettings({ operator_roles: ['perm:custom.chaos'] }))
    perms.held.set('h1', new Set(['custom.chaos']))
    expect(await isChaosOperator(holder, false)).toBe(true)
    expect(await isChaosOperator(removed, false)).toBe(false)
  })
})
