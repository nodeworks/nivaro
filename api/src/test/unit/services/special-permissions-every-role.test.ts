import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../../../types.js'

// Special permissions "every role" (default_all_roles): code's `defaultRoles: '*'` is a standing
// rule, not grant rows — every role that may sign in holds it, now and later, unless the person is
// Removed or an admin switches the rule off. A key the app's catalog lacks (a tenant not synced)
// falls back to what code declares; a read error keeps '*' keys open and the rest closed. Plus the
// strict reader keysHeldByOrThrow (retention): same rules, throws on a read error, no fallback.

const h = vi.hoisted(() => ({ knex: null as unknown }))

vi.mock('../../../db/index.js', async (orig) => {
  const real = await orig<typeof import('../../../db/index.js')>()
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { ...real, db: h.knex }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/io-holder.js', () => ({ getIo: () => null }))
vi.mock('../../../services/permissions.js', async () => {
  const { db } = await import('../../../db/index.js')
  return {
    isAdminRole: async (user: { role?: string | null }) => {
      if (!user?.role) return false
      const row = await db('nivaro_roles').where({ id: user.role }).first('admin_access')
      return !!row?.admin_access
    }
  }
})

const { up, down } = await import('../../../db/migrations/600_special_permissions.js')
const sp = await import('../../../services/special-permissions.js')
const { logActivity } = await import('../../../services/activity.js')

const k = () => h.knex as Knex

const ADMIN_ROLE = 'a0000000-0000-4000-8000-000000000001'
const STAFF = 'a0000000-0000-4000-8000-000000000002'
const LATER = 'a0000000-0000-4000-8000-000000000003'
const WAITING = 'a0000000-0000-4000-8000-000000000004'
const U_ADMIN = 'b0000000-0000-4000-8000-000000000001'
const U_STAFF = 'b0000000-0000-4000-8000-000000000002'
const U_LATER = 'b0000000-0000-4000-8000-000000000003'
const U_WAIT = 'b0000000-0000-4000-8000-000000000004'
const U_NOROLE = 'b0000000-0000-4000-8000-000000000005'
const U_BOT = 'b0000000-0000-4000-8000-000000000006'
const U_SMOKE = 'b0000000-0000-4000-8000-000000000007'

const person = (id: string, role: string | null) => ({ id, role }) as unknown as User
const admin = person(U_ADMIN, ADMIN_ROLE)
const staff = person(U_STAFF, STAFF)
const later = person(U_LATER, LATER)
const waiting = person(U_WAIT, WAITING)
const noRole = person(U_NOROLE, null)
// A machine account on a role that keeps people out (signs in with its own credential); the
// kind is NOT on the object, so the evaluator reads it.
const bot = person(U_BOT, WAITING)
const smoke = person(U_SMOKE, STAFF)

const STAR = 't21.ask_ai'
const PLAIN = 't21.export'

beforeEach(async () => {
  vi.mocked(logActivity).mockClear()
  for (const ext of ['t21']) sp.forgetDeclaredPermissions(ext)
  sp.dropPermissionCache()
  await down(k())
  for (const t of ['nivaro_roles', 'nivaro_users']) await k().schema.dropTableIfExists(t)
  await up(k())
  await k().schema.createTable('nivaro_roles', (t) => {
    t.uuid('id')
    t.string('name')
    t.boolean('admin_access').notNullable().defaultTo(false)
    t.boolean('app_access').notNullable().defaultTo(true)
  })
  await k().schema.createTable('nivaro_users', (t) => {
    t.uuid('id')
    t.uuid('role')
    t.string('first_name')
    t.string('last_name')
    t.string('email')
    t.string('account_kind')
  })
  await k()('nivaro_roles').insert([
    { id: ADMIN_ROLE, name: 'Administrator', admin_access: true, app_access: true },
    { id: STAFF, name: 'Staff', admin_access: false, app_access: true },
    { id: WAITING, name: 'Needs Authorization', admin_access: false, app_access: false }
  ])
  await k()('nivaro_users').insert([
    { id: U_ADMIN, role: ADMIN_ROLE },
    { id: U_STAFF, role: STAFF },
    { id: U_WAIT, role: WAITING },
    { id: U_NOROLE, role: null },
    { id: U_BOT, role: WAITING, account_kind: 'integration' },
    { id: U_SMOKE, role: STAFF, account_kind: 'hub_smoke' }
  ])
  // A good read for each person resets what this process last knew about them (memos are per
  // app and outlive a test's fresh tables).
  for (const p of [staff, waiting, noRole]) await sp.permissionsOf(p)
  sp.dropPermissionCache()
})
afterAll(async () => {
  sp.forgetDeclaredPermissions('t21')
  await k().destroy()
})

const ext = { kind: 'extension' as const, extensionId: 't21' }
const registerStar = () =>
  sp.registerPermission({ key: STAR, label: 'Ask AI', defaultRoles: '*' }, ext)
const registerPlain = () =>
  sp.registerPermission({ key: PLAIN, label: 'Export', defaultRoles: ['Staff'] }, ext)

describe('every role (default_all_roles)', () => {
  it("'*' sets the rule, writes no grant rows, and a role made later holds it", async () => {
    await registerStar()
    const row = await k()('nivaro_permissions').where({ key: STAR }).first()
    expect(Boolean(row.default_all_roles)).toBe(true)
    expect(await k()('nivaro_permission_grants').where({ permission_key: STAR })).toHaveLength(0)
    expect(vi.mocked(logActivity).mock.calls.map((c) => c[0].action)).toContain(
      'permission-every-role-on'
    )
    // A role made after the registration.
    await k()('nivaro_roles').insert({ id: LATER, name: 'Later', app_access: true })
    await k()('nivaro_users').insert({ id: U_LATER, role: LATER })
    sp.dropPermissionCache()
    expect(await sp.hasPermission(later, STAR)).toBe(true)
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    // Exactly "may sign in" (auth/role-sign-in.ts): a person on a role with sign-in off is not
    // reached; a person with no role and a machine account on that role are; the Hub smoke
    // identity holds the plain (not sensitive) every-role keys only (0.3.230: its reads passed).
    expect(await sp.hasPermission(waiting, STAR)).toBe(false)
    expect(await sp.hasPermission(noRole, STAR)).toBe(true)
    expect(await sp.hasPermission(bot, STAR)).toBe(true)
    expect(
      await sp.hasPermission({ ...smoke, account_kind: 'hub_smoke' } as unknown as User, STAR)
    ).toBe(true)
    expect(await sp.hasPermission(admin, STAR)).toBe(true)
  })

  it('a person Removed still loses it', async () => {
    await registerStar()
    await sp.setUserGrant(STAR, U_STAFF, 'deny', {}, admin)
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
    // A role id with no row: the sign-in gate lets such a person in, so they hold it too.
    expect(await sp.hasPermission(later, STAR)).toBe(true)
  })

  it('an admin switching "every role" off leaves only granted roles; it sticks on re-register', async () => {
    await registerStar()
    await sp.setRoleGrant(STAR, LATER, true, admin).catch(() => undefined) // unknown role: refused
    await k()('nivaro_roles').insert({ id: LATER, name: 'Later', app_access: true })
    await k()('nivaro_users').insert({ id: U_LATER, role: LATER })
    await sp.setRoleGrant(STAR, LATER, true, admin)
    const row = await sp.setDefaultAllRoles(STAR, false, admin)
    expect(row.default_all_roles).toBe(false)
    expect(vi.mocked(logActivity).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'permission-every-role-off',
      item: STAR
    })
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
    expect(await sp.hasPermission(later, STAR)).toBe(true)
    // A later boot does not turn it back on (seeded once).
    await registerStar()
    sp.dropPermissionCache()
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
    // Back on: everyone who may sign in again.
    await sp.setDefaultAllRoles(STAR, true, admin)
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    // No-op: no activity row.
    vi.mocked(logActivity).mockClear()
    await sp.setDefaultAllRoles(STAR, true, admin)
    expect(vi.mocked(logActivity)).not.toHaveBeenCalled()
  })

  it('works for any key source (core included)', async () => {
    await sp.registerPermission({ key: 'core.plain', label: 'Plain' }, { kind: 'core' })
    await sp.setDefaultAllRoles('core.plain', true, admin)
    expect(await sp.hasPermission(staff, 'core.plain')).toBe(true)
    await expect(sp.setDefaultAllRoles('no.such', true, admin)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_FOUND'
    })
  })

  it('a key the catalog lacks: a declared "*" key is held, any other is not', async () => {
    sp.declarePermission({ key: STAR, label: 'Ask AI', defaultRoles: '*' }, ext)
    sp.declarePermission({ key: PLAIN, label: 'Export', defaultRoles: ['Staff'] }, ext)
    expect(await k()('nivaro_permissions')).toHaveLength(0)
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    expect(await sp.hasPermission(staff, PLAIN)).toBe(false)
    expect(await sp.hasPermission(waiting, STAR)).toBe(false)
    expect([...(await sp.permissionsOf(staff))]).toEqual([STAR])
    // Admins hold every key, declared-only ones included (core keys from other tests too).
    expect([...(await sp.permissionsOf(admin))]).toEqual(expect.arrayContaining([PLAIN, STAR]))
  })

  it('a read error with no last answer: non-sensitive "*" keys stay open, the rest fail closed', async () => {
    await registerStar()
    await registerPlain()
    expect(await sp.hasPermission(staff, PLAIN)).toBe(true)
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_permission_grants')
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    expect(await sp.hasPermission(staff, PLAIN)).toBe(false)
  })

  it('a read error and the role read fails too: nothing', async () => {
    await registerStar()
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_roles')
    expect([...(await sp.permissionsOf(staff))]).toEqual([])
  })

  it('a read error for a person whose role cannot sign in: nothing', async () => {
    await registerStar()
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_permission_grants')
    expect([...(await sp.permissionsOf(waiting))]).toEqual([])
    expect([...(await sp.permissionsOf(noRole))]).toEqual([STAR])
    expect([...(await sp.permissionsOf(staff))]).toEqual([STAR])
  })

  it('a read error never reopens a key switched off (this read, or the last good one)', async () => {
    await registerStar()
    await sp.setDefaultAllRoles(STAR, false, admin)
    await k().schema.dropTable('nivaro_permission_grants')
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
    // The catalog cannot be read either: the app's last good catalog read still says closed.
    await k().schema.dropTable('nivaro_permissions')
    sp.dropPermissionCache()
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
  })

  it('a read error never reopens a key for a person known Removed (no last answer)', async () => {
    await registerStar()
    await sp.setUserGrant(STAR, U_STAFF, 'deny', {}, admin) // drops the cache; this process knows
    await k().schema.dropTable('nivaro_permission_grants')
    expect(await sp.hasPermission(staff, STAR)).toBe(false)
  })

  it('a read error keeps sensitive "*" keys closed', async () => {
    await registerStar()
    await sp.registerPermission(
      { key: 't21.share_public', label: 'Share publicly', defaultRoles: '*', sensitive: true },
      ext
    )
    expect(await sp.hasPermission(staff, 't21.share_public')).toBe(true)
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_permission_grants')
    expect(await sp.hasPermission(staff, 't21.share_public')).toBe(false)
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
  })

  it("a read error serves this person's last good answer within ~60 s, sensitive keys included", async () => {
    await registerStar()
    await registerPlain()
    await sp.registerPermission(
      { key: 't21.share_public', label: 'Share publicly', defaultRoles: '*', sensitive: true },
      ext
    )
    expect([...(await sp.permissionsOf(staff))].sort()).toEqual(
      [PLAIN, STAR, 't21.share_public'].sort()
    ) // good answer, cached
    const real = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 45_000) // stale, inside the window
    try {
      await k().schema.dropTable('nivaro_permission_grants')
      // PLAIN comes only from the role grant: the last answer is what serves it.
      expect(await sp.hasPermission(staff, PLAIN)).toBe(true)
      expect(await sp.hasPermission(staff, STAR)).toBe(true)
      // 0.3.230 had no such check: a sensitive '*' key (mcp.connect) stays held on a fresh answer.
      expect(await sp.hasPermission(staff, 't21.share_public')).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it('the last answer never keeps a timed Added past its end', async () => {
    await registerPlain()
    await sp.registerPermission({ key: 't21.timed', label: 'Timed' }, ext)
    await sp.setUserGrant(
      't21.timed',
      U_STAFF,
      'allow',
      { expiresAt: new Date(Date.now() + 40_000).toISOString() },
      admin
    )
    expect([...(await sp.permissionsOf(staff))].sort()).toEqual([PLAIN, 't21.timed'].sort())
    const real = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 45_000) // the Added has ended
    try {
      await k().schema.dropTable('nivaro_permission_grants')
      expect(await sp.hasPermission(staff, 't21.timed')).toBe(false)
      expect(await sp.hasPermission(staff, PLAIN)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it('a last answer older than the window is not used (the "*" rule answers instead)', async () => {
    await registerStar()
    await registerPlain()
    expect(await sp.hasPermission(staff, PLAIN)).toBe(true) // good answer, cached
    const real = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 90_000) // past 2 × TTL
    try {
      await k().schema.dropTable('nivaro_permission_grants')
      expect(await sp.hasPermission(staff, PLAIN)).toBe(false)
      expect(await sp.hasPermission(staff, STAR)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it("a read error never reopens a key this person's last good answer lacked (Removed)", async () => {
    await registerStar()
    await sp.setUserGrant(STAR, U_STAFF, 'deny', {}, admin)
    expect(await sp.hasPermission(staff, STAR)).toBe(false) // good answer, cached
    const real = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 45_000) // stale, inside the window
    try {
      await k().schema.dropTable('nivaro_permission_grants')
      expect(await sp.hasPermission(staff, STAR)).toBe(false)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('0.3.230 parity (no new grant changes nothing)', () => {
  const SHARE = 't21.share_public'
  const registerShare = () =>
    sp.registerPermission(
      { key: SHARE, label: 'Share publicly', defaultRoles: '*', sensitive: true },
      ext
    )

  it('the Hub smoke identity holds plain every-role keys, never sensitive or role-granted ones', async () => {
    await registerStar()
    await registerPlain()
    await registerShare()
    const smokeUser = { ...smoke, account_kind: 'hub_smoke' } as unknown as User
    expect(await sp.hasPermission(smokeUser, STAR)).toBe(true)
    expect(await sp.hasPermission(smokeUser, SHARE)).toBe(false)
    // Its role (Staff) holds PLAIN through a role grant: the smoke identity does not.
    expect(await sp.hasPermission(smokeUser, PLAIN)).toBe(false)
    // A read error: the same plain every-role keys.
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_permission_grants')
    expect([...(await sp.permissionsOf(smokeUser))]).toEqual([STAR])
  })

  it('an app behind migration 600 (no tables): every-role keys are held, sensitive ones too', async () => {
    await registerStar()
    await registerShare()
    sp.dropPermissionCache()
    await down(k())
    // What 0.3.230 did: anyone signed in could connect AI apps and share dashboards.
    expect(await sp.hasPermission(staff, SHARE)).toBe(true)
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    expect(await sp.hasPermission(noRole, SHARE)).toBe(true)
    // A role that keeps people out still holds nothing; admins hold every declared key.
    expect(await sp.hasPermission(waiting, SHARE)).toBe(false)
    expect([...(await sp.permissionsOf(admin))]).toEqual(expect.arrayContaining([STAR, SHARE]))
    // The smoke identity: plain ones only.
    const smokeUser = { ...smoke, account_kind: 'hub_smoke' } as unknown as User
    expect(await sp.hasPermission(smokeUser, STAR)).toBe(true)
    expect(await sp.hasPermission(smokeUser, SHARE)).toBe(false)
  })

  it('a read-error answer is kept a few seconds: the database is not asked on every call', async () => {
    await registerStar()
    sp.dropPermissionCache()
    await k().schema.dropTable('nivaro_permission_grants')
    expect(await sp.hasPermission(staff, STAR)).toBe(true)
    const queries: string[] = []
    const onQuery = (q: { sql: string }) => queries.push(q.sql)
    k().on('query', onQuery)
    try {
      for (let i = 0; i < 5; i++) expect(await sp.hasPermission(staff, STAR)).toBe(true)
    } finally {
      k().off('query', onQuery)
    }
    // Only the admin check reads (permissions.ts is mocked to read the role); nothing on the
    // permission tables.
    expect(queries.filter((q) => /nivaro_permission/.test(q))).toEqual([])
    // ...and it ends after a few seconds.
    const real = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 6_000)
    try {
      k().on('query', onQuery)
      await sp.hasPermission(staff, STAR)
      k().off('query', onQuery)
      expect(queries.some((q) => /nivaro_permission/.test(q))).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('keysHeldByOrThrow', () => {
  it('answers each person by the same rules, in three reads (catalog, roles, grants)', async () => {
    await registerStar()
    await registerPlain()
    await sp.registerPermission({ key: 'core.old', label: 'Old' }, { kind: 'core' })
    await sp.setUserGrant('core.old', U_STAFF, 'allow', {}, admin)
    await sp.retireUnregistered(new Set([STAR, PLAIN]), { version: '999.0.0' })
    await sp.setUserGrant(PLAIN, U_WAIT, 'allow', {}, admin)
    sp.declarePermission({ key: 't21.unsynced_star', label: 'U', defaultRoles: '*' }, ext)
    const queries: string[] = []
    const onQuery = (q: { sql: string }) => queries.push(q.sql)
    k().on('query', onQuery)
    const held = await sp
      .keysHeldByOrThrow(
        [
          { id: U_ADMIN, role: ADMIN_ROLE },
          { id: U_STAFF.toUpperCase(), role: STAFF.toUpperCase() },
          { id: U_WAIT, role: WAITING, account_kind: null },
          { id: U_NOROLE, role: null }
        ],
        [STAR, PLAIN, 'core.old', 't21.unsynced_star', 'never.declared']
      )
      .finally(() => k().off('query', onQuery))
    expect(queries).toHaveLength(3)
    expect([...(held.get(U_ADMIN) ?? [])].sort()).toEqual(
      [STAR, PLAIN, 'core.old', 't21.unsynced_star', 'never.declared'].sort()
    )
    expect([...(held.get(U_STAFF) ?? [])].sort()).toEqual([STAR, PLAIN, 't21.unsynced_star'].sort())
    expect([...(held.get(U_WAIT) ?? [])]).toEqual([PLAIN])
    // No role: may sign in, so every-role keys (catalog and declared-only).
    expect([...(held.get(U_NOROLE) ?? [])].sort()).toEqual([STAR, 't21.unsynced_star'].sort())
  })

  it('a machine account on a role that keeps people out holds every-role keys (kind read once)', async () => {
    await registerStar()
    const queries: string[] = []
    const onQuery = (q: { sql: string }) => queries.push(q.sql)
    k().on('query', onQuery)
    const held = await sp
      .keysHeldByOrThrow(
        [
          { id: U_BOT, role: WAITING },
          { id: U_WAIT, role: WAITING }
        ],
        [STAR]
      )
      .finally(() => k().off('query', onQuery))
    expect(held.get(U_BOT)?.has(STAR)).toBe(true)
    expect(held.get(U_WAIT)?.has(STAR)).toBe(false)
    // catalog, roles, account kinds, grants
    expect(queries).toHaveLength(4)
    expect(
      (
        await sp.keysHeldByOrThrow(
          [{ id: U_SMOKE, role: STAFF, account_kind: 'hub_smoke' }],
          [STAR]
        )
      )
        .get(U_SMOKE)
        ?.has(STAR)
    ).toBe(false)
  })

  it('a person Removed is out of an every-role key; an expired Remove is ignored', async () => {
    await registerStar()
    await sp.setUserGrant(STAR, U_STAFF, 'deny', {}, admin)
    let held = await sp.keysHeldByOrThrow([{ id: U_STAFF, role: STAFF }], [STAR])
    expect(held.get(U_STAFF)?.has(STAR)).toBe(false)
    await k()('nivaro_permission_grants')
      .where({ permission_key: STAR })
      .update({ expires_at: new Date(Date.now() - 60_000) })
    held = await sp.keysHeldByOrThrow([{ id: U_STAFF, role: STAFF }], [STAR])
    expect(held.get(U_STAFF)?.has(STAR)).toBe(true)
  })

  it('throws on a read error — no "open before" fallback', async () => {
    await registerStar()
    await k().schema.dropTable('nivaro_permissions')
    await expect(sp.keysHeldByOrThrow([{ id: U_STAFF, role: STAFF }], [STAR])).rejects.toThrow()
  })

  it('no people or no keys: one empty entry per person, no reads', async () => {
    const queries: string[] = []
    const onQuery = (q: { sql: string }) => queries.push(q.sql)
    k().on('query', onQuery)
    try {
      expect(await sp.keysHeldByOrThrow([], [STAR])).toEqual(new Map())
      expect(await sp.keysHeldByOrThrow([{ id: U_STAFF, role: STAFF }], [])).toEqual(
        new Map([[U_STAFF, new Set()]])
      )
    } finally {
      k().off('query', onQuery)
    }
    expect(queries).toHaveLength(0)
  })
})
