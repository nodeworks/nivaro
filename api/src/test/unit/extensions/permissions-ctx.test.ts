import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// ctx.permissions (special permissions, migration 600): an extension declares its own keys in
// register() (no database), and the boot / each app's migration run writes them with source
// `extension` + the extension's id. A bad or taken key is logged and skipped, never thrown.

const h = vi.hoisted(() => ({ knex: null as unknown }))

// The test setup mocks db/index.js; here `db` is one in-memory SQLite database.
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
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  isAdminRole: async () => false
}))

const { runWithTenantDb } = await import('../../../db/tenant-context.js')
const { up } = await import('../../../db/migrations/600_special_permissions.js')
const { registrationMembers } = await import('../../../extensions/loader.js')
const sp = await import('../../../services/special-permissions.js')

let k: Knex
const inApp = <T>(fn: () => Promise<T>) =>
  new Promise<T>((res, rej) => {
    runWithTenantDb(k, 'perm-app', () => void fn().then(res, rej), 'perm-app')
  })

beforeAll(async () => {
  k = h.knex as Knex
  await up(k)
  await k.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id')
    t.string('name')
    t.boolean('app_access').notNullable().defaultTo(true)
  })
  await k('nivaro_roles').insert([
    // Sign-in turned off: '*' never reaches it.
    { id: 'cccccccc-0000-4000-8000-00000000000c', name: 'First Access', app_access: false },
    { id: 'aaaaaaaa-0000-4000-8000-00000000000a', name: 'Staff', app_access: true },
    { id: 'bbbbbbbb-0000-4000-8000-00000000000b', name: 'Viewer', app_access: true }
  ])
})
afterAll(async () => {
  sp.forgetDeclaredPermissions('efp')
  sp.forgetDeclaredPermissions('other')
  await k.destroy()
})

const members = (extId: string, owned: string[], noted: string[]) =>
  registrationMembers(
    extId,
    { app: {} as never, logger: {} as never, database: {} as never },
    {
      note: (c) => noted.push(c),
      own: (kind, label) => owned.push(`${kind}: ${label}`),
      cronPrefix: `ext:${extId}:`
    }
  )

describe('ctx.permissions', () => {
  it('declares with source extension + the extension id, stamps the ledger, skips bad keys', async () => {
    const owned: string[] = []
    const noted: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const m = members('efp', owned, noted)
    const perms = m.permissions
    if (!perms) throw new Error('ctx.permissions missing')
    perms.register({
      key: 'efp.budget.override',
      label: 'Override budgets',
      unlocks: 'Saving a budget over its cap',
      defaultRoles: ['staff'],
      sensitive: true
    })
    perms.register({ key: 'efp.everyone', label: 'Everyone', defaultRoles: '*' })
    expect(() => perms.register({ key: 'custom.mine', label: 'Mine' })).not.toThrow()
    expect(() => perms.register({ key: 'bad key!', label: 'Bad' })).not.toThrow()
    expect(() => perms.register({ key: 'efp.nolabel', label: '' })).not.toThrow()
    // Another extension cannot take a key efp declared.
    const other = members('other', [], [])
    expect(() =>
      other.permissions?.register({ key: 'efp.everyone', label: 'Mine now' })
    ).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(4)
    warn.mockRestore()
    expect(owned).toEqual([
      'permissions: efp.budget.override · Override budgets',
      'permissions: efp.everyone · Everyone'
    ])
    expect(noted.every((n) => n === 'permissions')).toBe(true)
    expect(sp.declaredPermissionKeys()).toEqual(new Set(['efp.budget.override', 'efp.everyone']))

    await inApp(() => sp.syncDeclaredPermissions())
    const rows = await k('nivaro_permissions').orderBy('key').select('*')
    expect(
      rows.map((r) => [r.key, r.source, r.extension_id, Boolean(r.sensitive), r.unlocks])
    ).toEqual([
      ['efp.budget.override', 'extension', 'efp', true, 'Saving a budget over its cap'],
      ['efp.everyone', 'extension', 'efp', false, null]
    ])
    const grants = await k('nivaro_permission_grants').orderBy(['permission_key', 'subject_id'])
    // Named roles get grant rows; '*' is the standing every-role rule (no rows).
    expect(grants.map((g) => [g.permission_key, g.subject_id])).toEqual([
      ['efp.budget.override', 'aaaaaaaa-0000-4000-8000-00000000000a']
    ])
    const listed = await inApp(() => sp.listPermissions())
    expect(listed.find((p) => p.key === 'efp.budget.override')?.sensitive).toBe(true)
    expect(listed.find((p) => p.key === 'efp.everyone')?.default_all_roles).toBe(true)
    expect(listed.find((p) => p.key === 'efp.budget.override')?.default_all_roles).toBe(false)
    // Every role that may sign in holds it; the First Access role (app_access false) does not.
    const staff = {
      id: 'dddddddd-0000-4000-8000-00000000000d',
      role: 'bbbbbbbb-0000-4000-8000-00000000000b'
    }
    const first = {
      id: 'eeeeeeee-0000-4000-8000-00000000000e',
      role: 'cccccccc-0000-4000-8000-00000000000c'
    }
    expect(await inApp(() => sp.hasPermission(staff as never, 'efp.everyone'))).toBe(true)
    expect(await inApp(() => sp.hasPermission(first as never, 'efp.everyone'))).toBe(false)
  })

  it('a reload forgets the old declarations; the next sync retires a key nothing declares', async () => {
    sp.forgetDeclaredPermissions('efp')
    members('efp', [], []).permissions?.register({ key: 'efp.everyone', label: 'Everyone' })
    // Not loaded yet (register() still running, or it failed): nothing of efp's retires.
    await inApp(() => sp.syncDeclaredPermissions())
    expect(
      (await k('nivaro_permissions').where({ key: 'efp.budget.override' }).first()).retired_at
    ).toBeNull()
    // The loader marks efp loaded once its register() finished: now the stale key retires.
    sp.markExtensionLoaded('efp')
    await inApp(() => sp.syncDeclaredPermissions())
    const rows = await k('nivaro_permissions').orderBy('key').select('key', 'retired_at')
    expect(rows.map((r) => [r.key, r.retired_at != null])).toEqual([
      ['efp.budget.override', true],
      ['efp.everyone', false]
    ])
    // Grants stay with the retired key.
    expect(
      await k('nivaro_permission_grants').where({ permission_key: 'efp.budget.override' })
    ).toHaveLength(1)
  })

  it('an absent or failed extension keeps its keys', async () => {
    // 'gone' registered on an earlier boot; this process never loaded it.
    await k('nivaro_permissions').insert({
      key: 'gone.feature',
      label: 'Gone feature',
      source: 'extension',
      extension_id: 'gone',
      registered_version: '0.0.1'
    })
    await inApp(() => sp.syncDeclaredPermissions())
    expect(
      (await k('nivaro_permissions').where({ key: 'gone.feature' }).first()).retired_at
    ).toBeNull()
    // Loaded this boot and no longer declaring it: retired.
    await inApp(() =>
      sp.retireUnregistered(sp.declaredPermissionKeys(), {
        loadedExtensions: new Set(['gone']),
        version: '0.0.1'
      })
    )
    expect(
      (await k('nivaro_permissions').where({ key: 'gone.feature' }).first()).retired_at
    ).not.toBeNull()
  })

  it('never retires a key a newer (or unknown) version registered', async () => {
    await k('nivaro_permissions').insert([
      { key: 'core.newer', label: 'Newer', source: 'core', registered_version: '0.4.0' },
      { key: 'core.unknown', label: 'Unknown', source: 'core', registered_version: null },
      { key: 'core.dev', label: 'Dev', source: 'core', registered_version: '0.0.0-dev' },
      { key: 'core.older', label: 'Older', source: 'core', registered_version: '0.3.9' },
      { key: 'core.same', label: 'Same', source: 'core', registered_version: '0.3.10' }
    ])
    await inApp(() => sp.retireUnregistered(sp.declaredPermissionKeys(), { version: '0.3.10' }))
    const rows = await k('nivaro_permissions')
      .whereIn('key', ['core.newer', 'core.unknown', 'core.dev', 'core.older', 'core.same'])
      .orderBy('key')
      .select('key', 'retired_at')
    expect(rows.map((r) => [r.key, r.retired_at != null])).toEqual([
      ['core.dev', false],
      ['core.newer', false],
      ['core.older', true],
      ['core.same', true],
      ['core.unknown', false]
    ])
    // A process of unknown version retires nothing.
    await k('nivaro_permissions').insert({
      key: 'core.x',
      label: 'X',
      source: 'core',
      registered_version: '0.1.0'
    })
    await inApp(() => sp.retireUnregistered(new Set(), { version: '0.0.0-dev' }))
    expect((await k('nivaro_permissions').where({ key: 'core.x' }).first()).retired_at).toBeNull()
  })

  it('mayRetireVersion compares x.y.z numerically; anything else is unknown', () => {
    expect(sp.mayRetireVersion('0.3.9', '0.3.10')).toBe(true)
    expect(sp.mayRetireVersion('0.3.10', '0.3.10')).toBe(true)
    expect(sp.mayRetireVersion('0.3.11', '0.3.10')).toBe(false)
    expect(sp.mayRetireVersion('1.0.0', '0.99.99')).toBe(false)
    expect(sp.mayRetireVersion(null, '0.3.10')).toBe(false)
    expect(sp.mayRetireVersion('0.3.10', '0.0.0-dev')).toBe(false)
    expect(sp.mayRetireVersion('0.3.10-rc.1', '0.3.10')).toBe(false)
  })

  it('a registration stores the version that made it', async () => {
    const { NIVARO_VERSION } = await import('../../../version.js')
    const row = await k('nivaro_permissions').where({ key: 'efp.everyone' }).first()
    expect(row.registered_version).toBe(NIVARO_VERSION)
  })

  it('has() asks the evaluator: no person = false', async () => {
    const perms = members('efp', [], []).permissions
    expect(await perms?.has(null, 'efp.everyone')).toBe(false)
  })
})
