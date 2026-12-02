import { beforeEach, describe, expect, it, vi } from 'vitest'

// Special permissions, Task 6: every server site that judges a role list takes `perm:<key>`
// entries. A `perm:` entry admits holders of that key and refuses everyone else; a list of role
// ids alone answers exactly as before, whatever the case of the stored ids (Review Focus 5); and
// a `perm:` entry survives each editor's save path verbatim (Review Focus 3).

vi.mock('../../../db/index.js', () => {
  const d = vi.fn()
  return {
    db: Object.assign(d, { transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(d)) })
  }
})
const perms = vi.hoisted(() => ({
  held: new Map<string, Set<string>>(),
  reads: 0,
  /** Ids whose strict read throws (the permission lookup failed). */
  broken: new Set<string>()
}))
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async (u: { id: string }) => {
    perms.reads++
    return perms.held.get(String(u.id)) ?? new Set()
  }),
  hasPermission: vi.fn(
    async (u: { id: string } | null, key: string) =>
      !!u && (perms.held.get(String(u.id))?.has(key) ?? false)
  ),
  keysHeldByOrThrow: vi.fn(async (users: Array<{ id: string }>) => {
    perms.reads++
    if (users.some((u) => perms.broken.has(String(u.id)))) throw new Error('read failed')
    return new Map(
      users.map((u) => [String(u.id).toLowerCase(), perms.held.get(u.id) ?? new Set()])
    )
  })
}))

import { pickBestLayoutTraced } from '../../../routes/collection-layouts.js'
import { roleAllows as moveRoleAllows } from '../../../services/blocked-moves.js'
import { accessAllows, normalizeAccess } from '../../../services/bulk-actions.js'
import { mergeChaosPatch, normalizeChaosSettings } from '../../../services/chaos/settings.js'
import { RECORDS_CREATE_IN_STEP } from '../../../services/core-permissions/role-lists.js'
import {
  listNamesPerson,
  normalizeLayoutPatch,
  parseConditions,
  roleAllows
} from '../../../services/layout-patch.js'
import { roleMayRun } from '../../../services/pipeline-outline.js'
import { withoutPermissionExclusions } from '../../../services/retention.js'
import {
  mentionsPermission,
  permissionsForLists,
  roleListMatches,
  roleListOf
} from '../../../services/role-list-access.js'
import { parseIdList, startStateRefusalFor } from '../../../services/start-state.js'

const ROLE = 'aaaaaaaa-1111-4111-8111-111111111111'
const OTHER = 'bbbbbbbb-2222-4222-8222-222222222222'
const PERM = 'perm:efp.create_pub_request'
const HOLDS = new Set(['efp.create_pub_request'])
const NONE = new Set<string>()

beforeEach(() => {
  perms.held.clear()
  perms.reads = 0
  perms.broken.clear()
})

describe('role-list-access helpers', () => {
  it('reads a stored list as array, JSON text or comma text', () => {
    expect(roleListOf([ROLE, ' ', PERM])).toEqual([ROLE, PERM])
    expect(roleListOf(JSON.stringify([ROLE, PERM]))).toEqual([ROLE, PERM])
    expect(roleListOf(`${ROLE}, ${PERM}`)).toEqual([ROLE, PERM])
    expect(roleListOf(null)).toEqual([])
  })

  it('reads the person only when a list names a permission', async () => {
    perms.held.set('u1', HOLDS)
    expect(mentionsPermission([[ROLE], JSON.stringify([OTHER])])).toBe(false)
    expect(await permissionsForLists({ id: 'u1', role: ROLE }, [[ROLE]])).toEqual(NONE)
    expect(perms.reads).toBe(0)
    expect(await permissionsForLists({ id: 'u1', role: ROLE }, [[OTHER], [PERM]])).toEqual(HOLDS)
    expect(perms.reads).toBe(1)
    expect(await permissionsForLists(null, [[PERM]])).toEqual(NONE)
  })

  it('a role id matches case-blind; a perm: entry only its holders; empty keeps its meaning', () => {
    const who = (role: string | null, permissions: Set<string> = NONE) => ({
      role,
      isAdmin: false,
      permissions
    })
    expect(roleListMatches([ROLE.toUpperCase()], who(ROLE), false)).toBe(true)
    expect(roleListMatches([ROLE], who(ROLE.toUpperCase()), false)).toBe(true)
    expect(roleListMatches([OTHER], who(ROLE), false)).toBe(false)
    expect(roleListMatches([PERM], who(ROLE, HOLDS), false)).toBe(true)
    expect(roleListMatches([PERM], who(ROLE), false)).toBe(false)
    expect(roleListMatches([], who(ROLE), true)).toBe(true)
    expect(roleListMatches([], who(ROLE), false)).toBe(false)
    // A key is case-sensitive: perm:EFP.X is another key.
    expect(roleListMatches(['perm:EFP.CREATE_PUB_REQUEST'], who(ROLE, HOLDS), false)).toBe(false)
  })

  it('a list of only blank / null entries is NOT empty: it refuses non-admins (0.3.230)', () => {
    const who = (isAdmin = false) => ({ role: ROLE, isAdmin, permissions: NONE })
    // Sites where empty = everyone (transitions, feature flags, bulk, denied-explain...).
    for (const blank of [[''], [null], ['  '], '[""]', '[null]', '["  "]', ','])
      expect(roleListMatches(blank, who(), true), JSON.stringify(blank)).toBe(false)
    // Admins pass as before; a truly empty list keeps its meaning.
    expect(roleListMatches([''], who(true), true)).toBe(true)
    expect(roleListMatches([], who(), true)).toBe(true)
    expect(roleListMatches('[]', who(), true)).toBe(true)
    expect(roleListMatches('', who(), true)).toBe(true)
    expect(roleListMatches(null, who(), true)).toBe(true)
    // Blanks beside a real entry change nothing.
    expect(roleListMatches(['', ROLE], who(), true)).toBe(true)
  })
})

describe('form layouts (conditions.role_ids)', () => {
  const row = (role_ids: string[], extra: Record<string, unknown> = {}) => ({
    conditions: JSON.stringify({ role_ids }),
    ...extra
  })

  it('perm: entry admits a holder, refuses a non-holder; admins always pass', () => {
    expect(roleAllows(row([PERM]), OTHER, false, HOLDS)).toBe(true)
    expect(roleAllows(row([PERM]), OTHER, false, NONE)).toBe(false)
    expect(roleAllows(row([PERM]), OTHER, false)).toBe(false)
    expect(roleAllows(row([PERM]), null, true)).toBe(true)
  })

  it('role-id lists match exactly as before, upper or lower case', () => {
    expect(roleAllows(row([ROLE.toUpperCase()]), ROLE, false)).toBe(true)
    expect(roleAllows(row([ROLE]), ROLE.toUpperCase(), false)).toBe(true)
    expect(roleAllows(row([OTHER]), ROLE, false)).toBe(false)
    expect(roleAllows(row([]), ROLE, false)).toBe(true)
    expect(roleAllows({ conditions: null }, null, false)).toBe(true)
    // A person-level deny never blocks a listed role: the role id alone admits them.
    expect(roleAllows(row([ROLE, PERM]), ROLE, false, NONE)).toBe(true)
  })

  it('being listed by a held key wins the role preference like a listed role', () => {
    expect(listNamesPerson([PERM], OTHER, HOLDS)).toBe(true)
    expect(listNamesPerson([PERM], OTHER, NONE)).toBe(false)
    expect(listNamesPerson([ROLE], ROLE, null)).toBe(true)
    // Role ids compare case-insensitively (SQL Server answers uuids in upper case).
    expect(listNamesPerson([ROLE.toUpperCase()], ROLE.toLowerCase(), null)).toBe(true)
    expect(listNamesPerson([ROLE.toLowerCase()], ROLE.toUpperCase(), null)).toBe(true)
  })

  it('resolution: the PUB form opens for a holder and leaves the set for everyone else', () => {
    const layouts = [
      { id: 1, name: 'Default', is_active: 1, conditions: null, record_conditions: null },
      {
        id: 2,
        name: 'PUB',
        is_active: 0,
        conditions: JSON.stringify({ role_ids: [PERM] }),
        record_conditions: null
      }
    ]
    const ctx = (permissions: Set<string>) => ({ today: '2026-12-01', permissions })
    const holder = pickBestLayoutTraced(layouts, OTHER, null, false, ctx(HOLDS))
    expect(holder.row?.id).toBe(2)
    expect(holder.reason?.kind).toBe('role')
    const removed = pickBestLayoutTraced(layouts, OTHER, null, false, ctx(NONE))
    expect(removed.row?.id).toBe(1)
    expect(removed.checked.find((c) => c.layout_id === 2)?.why).toBe('Restricted to other roles')
  })

  it('a perm: entry saved through the layout PATCH comes back verbatim (Review Focus 3)', async () => {
    const res = await normalizeLayoutPatch({} as never, 5, { collection: 'workflows' }, {
      conditions: { role_ids: [ROLE.toUpperCase(), PERM] }
    } as never)
    expect('error' in res && res.error).toBeFalsy()
    const patch = (res as { patch: Record<string, unknown> }).patch
    const stored = parseConditions(patch.conditions)
    expect(stored?.role_ids).toEqual([ROLE.toUpperCase(), PERM])
    expect(roleAllows({ conditions: patch.conditions }, OTHER, false, HOLDS)).toBe(true)
    expect(roleAllows({ conditions: patch.conditions }, ROLE, false, NONE)).toBe(true)
  })
})

describe('bulk actions (access.role_ids)', () => {
  const req = (role: string | null, isAdmin = false) =>
    ({ user: { id: 'u1', role }, isAdmin }) as never

  it('normalizeAccess keeps a perm: entry verbatim (Review Focus 3)', () => {
    const a = normalizeAccess(JSON.stringify({ mode: 'roles', role_ids: [ROLE, PERM] }))
    expect(a).toEqual({ mode: 'roles', role_ids: [ROLE, PERM] })
    expect(normalizeAccess(JSON.stringify(a))).toEqual(a)
  })

  it('perm: entry admits a holder only; role ids as before; empty roles = admins only', () => {
    const access = { mode: 'roles' as const, role_ids: [PERM] }
    expect(accessAllows(access, req(OTHER), HOLDS)).toBe(true)
    expect(accessAllows(access, req(OTHER), NONE)).toBe(false)
    expect(accessAllows(access, req(OTHER))).toBe(false)
    expect(accessAllows({ mode: 'roles', role_ids: ['ABC'] }, req('abc'))).toBe(true)
    expect(accessAllows({ mode: 'roles', role_ids: ['abc'] }, req('ABC'))).toBe(true)
    expect(accessAllows({ mode: 'roles', role_ids: [] }, req('abc'), HOLDS)).toBe(false)
    expect(accessAllows({ mode: 'admin' }, req('abc'), HOLDS)).toBe(false)
  })
})

describe('create in a chosen step (start_state_roles)', () => {
  const policy = (over: Partial<Parameters<typeof startStateRefusalFor>[0]> = {}) => ({
    isAdmin: false,
    viewAs: false,
    role: OTHER,
    roles: [] as string[],
    allowed: [] as string[],
    ...over
  })
  const state = { key: 'review', label: 'Review' }

  it('the binding normaliser keeps a perm: entry verbatim (Review Focus 3)', () => {
    expect(parseIdList(JSON.stringify([ROLE, PERM]))).toEqual([ROLE, PERM])
    expect(parseIdList([` ${PERM} `])).toEqual([PERM])
  })

  it('perm: entry admits a holder, refuses a non-holder', () => {
    expect(startStateRefusalFor(policy({ roles: [PERM], permissions: HOLDS }), 'po', state)).toBe(
      null
    )
    expect(
      startStateRefusalFor(policy({ roles: [PERM], permissions: NONE }), 'po', state)?.code
    ).toBe('START_STATE_FORBIDDEN')
  })

  it('role-id lists as before, any case; empty = administrators only', () => {
    expect(
      startStateRefusalFor(policy({ role: ROLE, roles: [ROLE.toUpperCase()] }), 'po', state)
    ).toBe(null)
    expect(startStateRefusalFor(policy({ roles: [ROLE] }), 'po', state)?.code).toBe(
      'START_STATE_FORBIDDEN'
    )
    expect(startStateRefusalFor(policy(), 'po', state)?.code).toBe('START_STATE_FORBIDDEN')
  })

  it('core.records.create_in_step admits beside the list; the step list still applies', () => {
    const key = new Set([RECORDS_CREATE_IN_STEP])
    expect(startStateRefusalFor(policy({ permissions: key }), 'po', state)).toBe(null)
    expect(
      startStateRefusalFor(policy({ permissions: key, allowed: ['draft'] }), 'po', state)?.code
    ).toBe('START_STATE_STEP_FORBIDDEN')
    // Removed (the key no longer held): refused when only the key admitted them …
    expect(startStateRefusalFor(policy({ permissions: NONE }), 'po', state)?.code).toBe(
      'START_STATE_FORBIDDEN'
    )
    // … while a listed role keeps passing.
    expect(
      startStateRefusalFor(policy({ role: ROLE, roles: [ROLE], permissions: NONE }), 'po', state)
    ).toBe(null)
  })

  it('View-as still refuses a non-admin, key or no key', () => {
    expect(
      startStateRefusalFor(
        policy({ viewAs: true, permissions: new Set([RECORDS_CREATE_IN_STEP]) }),
        'po',
        state
      )?.code
    ).toBe('START_STATE_VIEW_AS')
  })
})

describe('pipeline transitions (required_roles)', () => {
  it('outline: perm: entry for holders; role ids any case; empty = everyone', () => {
    const list = JSON.stringify([PERM])
    expect(roleMayRun(list, { isAdmin: false, role: OTHER, permissions: HOLDS })).toBe(true)
    expect(roleMayRun(list, { isAdmin: false, role: OTHER })).toBe(false)
    expect(roleMayRun(JSON.stringify([ROLE.toUpperCase()]), { isAdmin: false, role: ROLE })).toBe(
      true
    )
    expect(roleMayRun(JSON.stringify([OTHER]), { isAdmin: false, role: ROLE })).toBe(false)
    expect(roleMayRun(null, { isAdmin: false, role: null })).toBe(true)
  })

  it('blocked moves: same rule', () => {
    const move = { required_roles: JSON.stringify([PERM]) }
    expect(moveRoleAllows(move, OTHER, HOLDS)).toBe(true)
    expect(moveRoleAllows(move, OTHER)).toBe(false)
    expect(moveRoleAllows({ required_roles: [ROLE] }, ROLE.toUpperCase())).toBe(true)
  })
})

describe('chaos operator roles', () => {
  it('the settings normaliser keeps a perm: entry verbatim and lower-cases role ids', () => {
    const s = normalizeChaosSettings({ operator_roles: [ROLE.toUpperCase(), 'perm:core.chaos.X'] })
    expect(s.operator_roles).toEqual([ROLE, 'perm:core.chaos.X'])
    const merged = mergeChaosPatch(s, { operator_roles: [ROLE, 'perm:core.chaos.operate'] })
    expect(merged.operator_roles).toEqual([ROLE, 'perm:core.chaos.operate'])
    expect(() => mergeChaosPatch(s, { operator_roles: ['perm:'] })).toThrow()
    expect(() => mergeChaosPatch(s, { operator_roles: ['admins'] })).toThrow()
  })
})

describe('retention exclusion_roles', () => {
  const users = [
    { id: 'u1', role: OTHER },
    { id: 'u2', role: OTHER }
  ] as never
  const cand = (id: string) => ({ id, reasons: [] }) as never

  it('a perm: entry keeps its holders out; without one nothing is read', async () => {
    perms.held.set('u1', new Set(['custom.keep']))
    const kept = await withoutPermissionExclusions(
      [cand('u1'), cand('u2')],
      users,
      JSON.stringify([ROLE, 'perm:custom.keep'])
    )
    expect(kept.kept.map((c: { id: string }) => c.id)).toEqual(['u2'])
    expect(kept.excluded).toBe(1)
    expect(perms.reads).toBe(1) // one batched read for the whole run
    perms.reads = 0
    const all = await withoutPermissionExclusions([cand('u1')], users, JSON.stringify([ROLE]))
    expect(all.kept).toHaveLength(1)
    expect(perms.reads).toBe(0)
  })

  it('fails closed: a person whose keys cannot be read is never redacted, only counted', async () => {
    perms.broken.add('u1')
    const res = await withoutPermissionExclusions(
      [cand('u1'), cand('u2')],
      users,
      JSON.stringify(['perm:custom.keep'])
    )
    // The read failed: nobody it would have judged is redacted on a guess.
    expect(res.kept).toEqual([])
    expect(res.unknown).toBe(2)
    expect(res.excluded).toBe(0)
  })
})

describe('naming a role list (refusals, /explain, AI explain)', () => {
  it('role ids by name, perm: entries by label; a perm: entry never reaches nivaro_roles', async () => {
    const { db } = await import('../../../db/index.js')
    const { roleNames } = await import('../../../services/transition-refusal-words.js')
    const asked: Array<[string, unknown[]]> = []
    vi.mocked(db).mockImplementation(((table: string) => ({
      whereIn: (_c: string, v: unknown[]) => {
        asked.push([table, v])
        return {
          select: async () =>
            table === 'nivaro_roles'
              ? [{ id: ROLE, name: 'Approver' }]
              : [{ key: 'efp.create_pub_request', label: 'Create PUB Request' }]
        }
      }
    })) as never)
    expect(await roleNames([ROLE.toLowerCase(), PERM])).toEqual([
      'Approver',
      'anyone with “Create PUB Request”'
    ])
    expect(asked.find(([t]) => t === 'nivaro_roles')?.[1]).toEqual([ROLE.toLowerCase()])
  })
})
