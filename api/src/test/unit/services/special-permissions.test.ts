import type { FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../../../types.js'

// Special permissions (migration 600): the evaluator, the code registry, the grant writers and
// the "used by" scan. Each app (tenant) gets its own in-memory SQLite database; `db` resolves to
// the current app's, the way the real proxy does.

const h = vi.hoisted(() => ({
  dbs: new Map<string, unknown>(),
  emits: [] as Array<{ room: string; event: string; payload: unknown }>
}))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  const { getTenantId } = await import('../../../db/tenant-context.js')
  sqliteCompat()
  const pick = (): Knex => {
    const tenant = getTenantId() ?? ''
    let k = h.dbs.get(tenant) as Knex | undefined
    if (!k) {
      k = knex({
        client: 'better-sqlite3',
        connection: { filename: ':memory:' },
        useNullAsDefault: true,
        pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
      })
      h.dbs.set(tenant, k)
    }
    return k
  }
  const db = new Proxy(() => undefined, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const k = pick() as unknown as Record<string | symbol, unknown>
      const v = k[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(k) : v
    }
  })
  return { db }
})
vi.mock('../../../db/tenant-context.js', async (orig) => {
  const real = await orig<typeof import('../../../db/tenant-context.js')>()
  return {
    ...real,
    withTenant: <T>(t: { id: string; slug: string }, fn: () => Promise<T>) =>
      new Promise<T>((res, rej) => {
        real.runWithTenantDb({} as Knex, t.slug, () => void fn().then(res, rej), t.id)
      })
  }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/io-holder.js', () => ({
  getIo: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        h.emits.push({ room, event, payload })
      }
    })
  })
}))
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
vi.mock('../../../lib/column-probe.js', async () => {
  const { db } = await import('../../../db/index.js')
  return { hasColumn: (t: string, c: string) => db.schema.hasColumn(t, c) }
})

const { db } = await import('../../../db/index.js')
const { up } = await import('../../../db/migrations/600_special_permissions.js')
const { withTenant } = await import('../../../db/tenant-context.js')
const { logActivity } = await import('../../../services/activity.js')
const sp = await import('../../../services/special-permissions.js')
const { usedBy, holdsEntry } = await import('../../../services/permission-usage.js')

const ADMIN_ROLE = 'aaaaaaaa-0000-0000-0000-000000000001'
const CREATOR_ROLE = 'cccccccc-0000-0000-0000-000000000002'
const APPROVER_ROLE = 'dddddddd-0000-0000-0000-000000000003'
const VIEWER_ROLE = 'eeeeeeee-0000-0000-0000-000000000004'

const ADMIN = '10000000-0000-0000-0000-000000000001'
const CREATOR_1 = '20000000-0000-0000-0000-000000000001'
const CREATOR_2 = '20000000-0000-0000-0000-000000000002'
const VIEWER = '30000000-0000-0000-0000-000000000001'

const user = (id: string, role: string | null): User =>
  ({ id, role, email: `${id}@x`, first_name: 'P', last_name: id.slice(-2) }) as unknown as User

const admin = user(ADMIN, ADMIN_ROLE)
const creator1 = user(CREATOR_1, CREATOR_ROLE)
const creator2 = user(CREATOR_2, CREATOR_ROLE)
const viewer = user(VIEWER, VIEWER_ROLE)

async function freshSchema(): Promise<void> {
  for (const t of [
    'nivaro_permission_grants',
    'nivaro_permissions',
    'nivaro_roles',
    'nivaro_users',
    'nivaro_collection_layouts',
    'nivaro_feature_flags',
    'nivaro_settings',
    'nivaro_settings_overrides'
  ])
    await db.schema.dropTableIfExists(t)
  await up(db as unknown as Knex)
  await db.schema.createTable('nivaro_roles', (t) => {
    t.string('id', 36).primary()
    t.string('name', 100)
    t.boolean('admin_access').notNullable().defaultTo(false)
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id', 36).primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
    t.string('role', 36)
  })
  await db.schema.createTable('nivaro_collection_layouts', (t) => {
    t.increments('id')
    t.string('collection')
    t.string('name')
    t.text('conditions')
  })
  await db.schema.createTable('nivaro_feature_flags', (t) => {
    t.increments('id')
    t.string('key')
    t.string('label')
    t.text('role_ids')
  })
  await db.schema.createTable('nivaro_settings', (t) => {
    t.increments('id')
    t.text('lock_takeover_roles')
  })
  await db.schema.createTable('nivaro_settings_overrides', (t) => {
    t.increments('id')
    t.string('instance_key')
    t.text('data')
  })
  await db('nivaro_roles').insert([
    { id: ADMIN_ROLE, name: 'Admin', admin_access: true },
    { id: CREATOR_ROLE, name: 'Workflow Creator', admin_access: false },
    { id: APPROVER_ROLE, name: 'Workflow Approver', admin_access: false },
    { id: VIEWER_ROLE, name: 'Viewer', admin_access: false }
  ])
  await db('nivaro_users').insert([
    { id: ADMIN, first_name: 'Ada', last_name: 'Admin', email: 'a@x', role: ADMIN_ROLE },
    { id: CREATOR_1, first_name: 'Cy', last_name: 'One', email: 'c1@x', role: CREATOR_ROLE },
    { id: CREATOR_2, first_name: 'Cy', last_name: 'Two', email: 'c2@x', role: CREATOR_ROLE },
    { id: VIEWER, first_name: 'Vi', last_name: 'Ewer', email: 'v@x', role: VIEWER_ROLE }
  ])
}

const PUB = 'efp.create_pub_request'

beforeEach(async () => {
  await freshSchema()
  sp.dropPermissionCache()
  h.emits.length = 0
  vi.mocked(logActivity).mockClear()
})

afterAll(async () => {
  for (const k of h.dbs.values()) await (k as Knex).destroy()
})

async function registerPub(defaultRoles = ['Workflow Creator', 'Workflow Approver']) {
  await sp.registerPermission(
    { key: PUB, label: 'Create PUB Request', defaultRoles },
    { kind: 'extension', extensionId: 'efp-ops' }
  )
  // As the loader does once efp-ops' register() finished: its stale keys may retire.
  sp.markExtensionLoaded('efp-ops')
}

const future = () => new Date(Date.now() + 86_400_000).toISOString()
const past = () => new Date(Date.now() - 60_000)

describe('the check', () => {
  it('no user → false; admins hold every key, retired and unknown ones included', async () => {
    await registerPub()
    expect(await sp.hasPermission(null, PUB)).toBe(false)
    expect(await sp.hasPermission(undefined, PUB)).toBe(false)
    expect(await sp.hasPermission(admin, PUB)).toBe(true)
    expect(await sp.hasPermission(admin, 'never.registered')).toBe(true)
    await sp.retireUnregistered(new Set())
    expect(await sp.hasPermission(admin, PUB)).toBe(true)
  })

  it('a role grant gives it to the role; others do not have it', async () => {
    await registerPub()
    expect(await sp.hasPermission(creator1, PUB)).toBe(true)
    expect(await sp.hasPermission(viewer, PUB)).toBe(false)
  })

  it('Review Focus 1: a person Removed beats the role; a role id named directly still passes', async () => {
    await registerPub()
    await sp.setUserGrant(PUB, CREATOR_1, 'deny', {}, admin)
    expect(await sp.hasPermission(creator1, PUB)).toBe(false)
    expect(await sp.hasPermission(creator2, PUB)).toBe(true)
    const opts = { isAdmin: false, emptyMeans: false }
    expect(await sp.roleListAllows(creator1, [`perm:${PUB}`], opts)).toBe(false)
    expect(await sp.roleListAllows(creator1, [CREATOR_ROLE], opts)).toBe(true)
    expect(await sp.roleListAllows(creator1, [`perm:${PUB}`, CREATOR_ROLE], opts)).toBe(true)
  })

  it('a person Added holds it without the role', async () => {
    await registerPub()
    await sp.setUserGrant(PUB, VIEWER, 'allow', { expiresAt: future(), note: 'pilot' }, admin)
    expect(await sp.hasPermission(viewer, PUB)).toBe(true)
  })

  it('Review Focus 2: an expired person grant behaves as if absent (falls back to the role)', async () => {
    await registerPub()
    await db('nivaro_permission_grants').insert([
      {
        permission_key: PUB,
        subject_kind: 'user',
        subject_id: VIEWER,
        effect: 'allow',
        expires_at: past()
      },
      {
        permission_key: PUB,
        subject_kind: 'user',
        subject_id: CREATOR_1,
        effect: 'deny',
        expires_at: past()
      }
    ])
    expect(await sp.hasPermission(viewer, PUB)).toBe(false)
    expect(await sp.hasPermission(creator1, PUB)).toBe(true)
    // the row stays for history
    expect(await db('nivaro_permission_grants').where({ subject_kind: 'user' })).toHaveLength(2)
  })

  it('a retired key fails closed for everyone but admins (grants kept)', async () => {
    await registerPub()
    await sp.setUserGrant(PUB, VIEWER, 'allow', {}, admin)
    await sp.retireUnregistered(new Set(['something.else']))
    expect(await sp.hasPermission(creator1, PUB)).toBe(false)
    expect(await sp.hasPermission(viewer, PUB)).toBe(false)
    expect(await db('nivaro_permission_grants').where({ permission_key: PUB })).toHaveLength(3)
    // registering again brings it back
    await registerPub()
    expect(await sp.hasPermission(creator1, PUB)).toBe(true)
  })

  it('permissionsOf: admins get every non-retired key; others their effective keys', async () => {
    await registerPub()
    await sp.registerPermission(
      { key: 'efp.set_priority', label: 'Set priority' },
      { kind: 'core' }
    )
    await sp.registerPermission({ key: 'old.key', label: 'Old' }, { kind: 'core' })
    await sp.retireUnregistered(new Set([PUB, 'efp.set_priority']))
    expect([...(await sp.permissionsOf(admin))].sort()).toEqual([PUB, 'efp.set_priority'])
    expect([...(await sp.permissionsOf(creator1))]).toEqual([PUB])
    expect([...(await sp.permissionsOf(viewer))]).toEqual([])
  })

  it('Review Focus 5: role ids match whatever their case', async () => {
    await registerPub()
    const upper = user(CREATOR_1, CREATOR_ROLE.toUpperCase())
    expect(await sp.hasPermission(upper, PUB)).toBe(true)
    const opts = { isAdmin: false, emptyMeans: false }
    expect(await sp.roleListAllows(upper, [CREATOR_ROLE], opts)).toBe(true)
    expect(await sp.roleListAllows(creator1, [CREATOR_ROLE.toUpperCase()], opts)).toBe(true)
  })

  it('roleListAllows keeps each site’s empty meaning and admin pass', async () => {
    expect(await sp.roleListAllows(viewer, [], { isAdmin: false, emptyMeans: true })).toBe(true)
    expect(await sp.roleListAllows(viewer, null, { isAdmin: false, emptyMeans: false })).toBe(false)
    expect(await sp.roleListAllows(viewer, ['x'], { isAdmin: true, emptyMeans: false })).toBe(true)
    expect(
      await sp.roleListAllows(null, [`perm:${PUB}`], { isAdmin: false, emptyMeans: true })
    ).toBe(false)
  })
})

describe('cache', () => {
  it('a write is seen at once (the cache is dropped), and a request reads once', async () => {
    await registerPub()
    expect(await sp.hasPermission(creator1, PUB)).toBe(true)
    await sp.setUserGrant(PUB, CREATOR_1, 'deny', {}, admin)
    expect(await sp.hasPermission(creator1, PUB)).toBe(false)

    const req = {} as FastifyRequest
    const a = await sp.permissionsOf(creator2, req)
    const b = await sp.permissionsOf(creator2, req)
    expect([...a]).toEqual([...b])
    expect(a.has(PUB)).toBe(true)
    // Each caller gets its own copy: changing it changes nothing cached (Task 3 review).
    expect(a).not.toBe(b)
    a.delete(PUB)
    a.add('injected.key')
    expect((await sp.permissionsOf(creator2, req)).has(PUB)).toBe(true)
    expect(await sp.hasPermission(creator2, PUB, req)).toBe(true)
    expect(await sp.hasPermission(creator2, 'injected.key', req)).toBe(false)
    expect(await sp.hasPermission(creator2, 'injected.key')).toBe(false)
  })

  it('Review Focus 4: two apps with the same user id and key never see each other’s answers', async () => {
    const a = { id: 'app-a', slug: 'app-a', dbClient: 'sqlite', dbConnection: '', poolMax: null }
    const b = { id: 'app-b', slug: 'app-b', dbClient: 'sqlite', dbConnection: '', poolMax: null }
    await withTenant(a, async () => {
      await freshSchema()
      await registerPub()
    })
    await withTenant(b, async () => {
      await freshSchema()
      await registerPub([])
    })
    // A answers (and caches) first; B must not reuse it.
    expect(await withTenant(a, () => sp.hasPermission(creator1, PUB))).toBe(true)
    expect(await withTenant(b, () => sp.hasPermission(creator1, PUB))).toBe(false)
    await withTenant(b, () => sp.setUserGrant(PUB, CREATOR_1, 'allow', {}, admin))
    expect(await withTenant(b, () => sp.hasPermission(creator1, PUB))).toBe(true)
    await withTenant(a, () => sp.setUserGrant(PUB, CREATOR_1, 'deny', {}, admin))
    expect(await withTenant(a, () => sp.hasPermission(creator1, PUB))).toBe(false)
    expect(await withTenant(b, () => sp.hasPermission(creator1, PUB))).toBe(true)
  })
})

describe('registry', () => {
  it('seeds default roles once; a later registration with other defaults changes nothing', async () => {
    await registerPub()
    const roleGrants = async () =>
      (
        await db('nivaro_permission_grants')
          .where({ permission_key: PUB, subject_kind: 'role' })
          .orderBy('subject_id')
      ).map((r: { subject_id: string }) => r.subject_id)
    expect(await roleGrants()).toEqual([CREATOR_ROLE, APPROVER_ROLE].sort())
    const row = await db('nivaro_permissions').where({ key: PUB }).first()
    expect(row.seeded_at).toBeTruthy()
    expect(row.source).toBe('extension')
    expect(row.extension_id).toBe('efp-ops')

    // an admin takes it from Approvers; the next boot registers with other defaults
    await sp.setRoleGrant(PUB, APPROVER_ROLE, false, admin)
    await registerPub(['Viewer'])
    expect(await roleGrants()).toEqual([CREATOR_ROLE])
  })

  it('a default role name that does not exist is skipped with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await registerPub(['Workflow Creator', 'No Such Role'])
    expect(
      await db('nivaro_permission_grants').where({ permission_key: PUB, subject_kind: 'role' })
    ).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('No Such Role')
    warn.mockRestore()
  })

  it('bringing a retired key back is logged and announced to its holders', async () => {
    await registerPub()
    await sp.setUserGrant(PUB, VIEWER, 'allow', {}, admin)
    await sp.retireUnregistered(new Set())
    vi.mocked(logActivity).mockClear()
    h.emits.length = 0

    await registerPub()
    const calls = vi.mocked(logActivity).mock.calls.map((c) => c[0])
    expect(calls).toEqual([
      expect.objectContaining({
        action: 'permission-unretire',
        collection: 'nivaro_permissions',
        item: PUB
      })
    ])
    expect(h.emits.map((e) => e.room).sort()).toEqual(
      [`user:${CREATOR_1}`, `user:${CREATOR_2}`, `user:${VIEWER}`].sort()
    )
    expect(await sp.hasPermission(viewer, PUB)).toBe(true)

    // a plain re-registration of a live key logs and announces nothing
    vi.mocked(logActivity).mockClear()
    h.emits.length = 0
    await registerPub()
    expect(vi.mocked(logActivity)).not.toHaveBeenCalled()
    expect(h.emits).toHaveLength(0)
  })

  it('code cannot register a custom.* key or take over an admin-made one', async () => {
    await expect(
      sp.registerPermission({ key: 'custom.x', label: 'X' }, { kind: 'core' })
    ).rejects.toMatchObject({ code: 'INVALID_KEY' })
    await expect(
      sp.registerPermission({ key: 'bad key!', label: 'X' }, { kind: 'core' })
    ).rejects.toMatchObject({ code: 'INVALID_KEY' })
  })

  it('retireUnregistered leaves admin-made permissions alone', async () => {
    await registerPub()
    await sp.createCustom({ label: 'PUB requesters' }, admin)
    await sp.retireUnregistered(new Set())
    const rows = await db('nivaro_permissions').select('key', 'retired_at').orderBy('key')
    expect(
      rows.find((r: { key: string }) => r.key === 'custom.pub_requesters').retired_at
    ).toBeNull()
    expect(rows.find((r: { key: string }) => r.key === PUB).retired_at).toBeTruthy()
  })
})

describe('grant writers', () => {
  it('setUserGrant(null) clears the row and the person falls back to the role', async () => {
    await registerPub()
    await sp.setUserGrant(PUB, CREATOR_1, 'deny', { note: 'on leave' }, admin)
    expect(await db('nivaro_permission_grants').where({ subject_kind: 'user' })).toHaveLength(1)
    await sp.setUserGrant(PUB, CREATOR_1, null, {}, admin)
    expect(await db('nivaro_permission_grants').where({ subject_kind: 'user' })).toHaveLength(0)
    expect(await sp.hasPermission(creator1, PUB)).toBe(true)
  })

  it('refuses an end date in the past, an unknown key, person or role', async () => {
    await registerPub()
    await expect(
      sp.setUserGrant(PUB, VIEWER, 'allow', { expiresAt: past().toISOString() }, admin)
    ).rejects.toMatchObject({ code: 'EXPIRES_IN_PAST', statusCode: 400 })
    await expect(sp.setUserGrant('nope', VIEWER, 'allow', {}, admin)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_FOUND',
      statusCode: 404
    })
    await expect(
      sp.setUserGrant(PUB, '99999999-0000-0000-0000-000000000000', 'allow', {}, admin)
    ).rejects.toMatchObject({ code: 'USER_NOT_FOUND' })
    await expect(
      sp.setRoleGrant(PUB, '99999999-0000-0000-0000-000000000000', true, admin)
    ).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND' })
  })

  it('writes are logged and announce permissions:changed to exactly the people affected', async () => {
    await registerPub([])
    vi.mocked(logActivity).mockClear()
    h.emits.length = 0

    await sp.setRoleGrant(PUB, CREATOR_ROLE, true, admin)
    expect(h.emits.map((e) => e.room).sort()).toEqual([`user:${CREATOR_1}`, `user:${CREATOR_2}`])
    expect(h.emits.every((e) => e.event === 'permissions:changed')).toBe(true)
    expect(h.emits.find((e) => e.room === `user:${CREATOR_1}`)?.payload).toEqual({
      user_ids: [CREATOR_1]
    })
    expect(vi.mocked(logActivity).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'permission-grant-role',
      collection: 'nivaro_permission_grants',
      item: PUB,
      user: ADMIN
    })

    h.emits.length = 0
    await sp.setUserGrant(PUB, VIEWER, 'allow', {}, admin)
    expect(h.emits.map((e) => e.room)).toEqual([`user:${VIEWER}`])
    expect(vi.mocked(logActivity).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'permission-allow-user',
      collection: 'nivaro_permission_grants'
    })

    // a no-op write logs and announces nothing
    h.emits.length = 0
    const calls = vi.mocked(logActivity).mock.calls.length
    await sp.setRoleGrant(PUB, CREATOR_ROLE, true, admin)
    expect(h.emits).toHaveLength(0)
    expect(vi.mocked(logActivity).mock.calls.length).toBe(calls)

    const heard: string[][] = []
    const off = sp.onPermissionsChanged((ids) => heard.push(ids))
    await sp.setRoleGrant(PUB, CREATOR_ROLE, false, admin)
    off()
    expect(heard).toEqual([[CREATOR_1, CREATOR_2]])
  })
})

describe('custom permissions', () => {
  it('createCustom makes custom.<slug> and numbers a taken one', async () => {
    const a = await sp.createCustom({ label: 'PUB requesters', description: 'Who may' }, admin)
    const b = await sp.createCustom({ label: 'PUB Requesters!' }, admin)
    expect(a.key).toBe('custom.pub_requesters')
    expect(b.key).toBe('custom.pub_requesters_2')
    expect(a.source).toBe('custom')
    expect(vi.mocked(logActivity).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'permission-create',
      collection: 'nivaro_permissions'
    })
    const c = await sp.updateCustom(a.key, { label: 'Requesters', unlocks: 'PUB entry' }, admin)
    expect(c.label).toBe('Requesters')
    expect(c.unlocks).toBe('PUB entry')
  })

  it('deleteCustom / updateCustom on a code key → NOT_CUSTOM', async () => {
    await registerPub()
    await expect(sp.deleteCustom(PUB, admin)).rejects.toMatchObject({ code: 'NOT_CUSTOM' })
    await expect(sp.updateCustom(PUB, { label: 'x' }, admin)).rejects.toMatchObject({
      code: 'NOT_CUSTOM'
    })
  })

  it('deleteCustom is refused while a role list names it, then removes it and its grants', async () => {
    const p = await sp.createCustom({ label: 'PUB requesters' }, admin)
    await sp.setUserGrant(p.key, VIEWER, 'allow', {}, admin)
    await db('nivaro_collection_layouts').insert({
      collection: 'workflows',
      name: 'PUB Request',
      conditions: JSON.stringify({ role_ids: [`perm:${p.key}`] })
    })
    const err = await sp.deleteCustom(p.key, admin).catch((e) => e)
    expect(err).toMatchObject({ code: 'PERMISSION_IN_USE', statusCode: 409 })
    expect(err.extras.used_by).toEqual([
      expect.objectContaining({ kind: 'layout', label: 'Form "PUB Request" on workflows' })
    ])

    await db('nivaro_collection_layouts').delete()
    h.emits.length = 0
    await sp.deleteCustom(p.key, admin)
    expect(await db('nivaro_permissions').where({ key: p.key })).toHaveLength(0)
    expect(await db('nivaro_permission_grants').where({ permission_key: p.key })).toHaveLength(0)
    expect(h.emits.map((e) => e.room)).toEqual([`user:${VIEWER}`])
  })
})

describe('usedBy', () => {
  it('finds exact entries in each store and never a key that is only a prefix', async () => {
    const entry = 'perm:custom.a'
    await db('nivaro_collection_layouts').insert([
      { collection: 'w', name: 'Exact', conditions: JSON.stringify({ role_ids: [entry, 'r1'] }) },
      {
        collection: 'w',
        name: 'Longer',
        conditions: JSON.stringify({ role_ids: ['perm:custom.ab'] })
      }
    ])
    await db('nivaro_feature_flags').insert({
      key: 'f',
      label: 'Flag',
      role_ids: JSON.stringify([entry])
    })
    await db('nivaro_settings').insert({ lock_takeover_roles: JSON.stringify([entry]) })
    await db('nivaro_settings_overrides').insert({
      instance_key: 'prod',
      data: JSON.stringify({ chaos: { operator_roles: [entry] } })
    })
    const uses = await usedBy('custom.a')
    expect(uses.map((u) => u.kind).sort()).toEqual(
      ['chaos_operators', 'feature_flag', 'layout', 'lock_takeover'].sort()
    )
    expect(uses.find((u) => u.kind === 'layout')?.label).toBe('Form "Exact" on w')
    expect(await usedBy('custom.zz')).toEqual([])
  })

  it('holdsEntry reads JSON, nested JSON text and comma lists exactly', () => {
    expect(holdsEntry('["perm:k"]', 'perm:k')).toBe(true)
    expect(holdsEntry('a, perm:k', 'perm:k')).toBe(true)
    expect(holdsEntry({ x: '["perm:k"]' }, 'perm:k')).toBe(true)
    expect(holdsEntry('["perm:kk"]', 'perm:k')).toBe(false)
    expect(holdsEntry(null, 'perm:k')).toBe(false)
  })
})
