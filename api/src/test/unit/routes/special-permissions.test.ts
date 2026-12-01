import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// /api/special-permissions (migration 600): the admin routes over services/special-permissions.ts,
// run against an in-memory SQLite database with the real migration. Who is asking comes from
// test headers: x-user (id), x-admin ('1' = administrator).

const h = vi.hoisted(() => ({ knex: null as unknown }))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const k = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.knex = k
  return { db: k }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const who = (req: Record<string, unknown>) => {
    const hd = req.headers as Record<string, string>
    req.user = hd['x-user'] ? { id: hd['x-user'], role: hd['x-role'] ?? null } : undefined
    req.isAdmin = hd['x-admin'] === '1'
  }
  return {
    requireAuth: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.user) throw Object.assign(new Error('Sign in'), { statusCode: 401 })
    }),
    requireAdmin: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.isAdmin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    }),
    adminRefusal: (req: Record<string, unknown>) =>
      req.isAdmin ? null : { error: 'Forbidden', code: 'ADMIN_ONLY' }
  }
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
vi.mock('../../../lib/column-probe.js', async () => {
  const { db } = await import('../../../db/index.js')
  return { hasColumn: (t: string, c: string) => db.schema.hasColumn(t, c) }
})

const { db } = await import('../../../db/index.js')
const { up } = await import('../../../db/migrations/600_special_permissions.js')
const sp = await import('../../../services/special-permissions.js')
const { specialPermissionRoutes } = await import('../../../routes/special-permissions.js')

const ADMIN_ROLE = 'aaaaaaaa-0000-0000-0000-000000000001'
const CREATOR_ROLE = 'cccccccc-0000-0000-0000-000000000002'
const VIEWER_ROLE = 'eeeeeeee-0000-0000-0000-000000000004'
const ADMIN = '10000000-0000-0000-0000-000000000001'
const C1 = '20000000-0000-0000-0000-000000000001'
const C2 = '20000000-0000-0000-0000-000000000002'
const C3 = '20000000-0000-0000-0000-000000000003'
const VIEWER = '30000000-0000-0000-0000-000000000001'
const PUB = 'efp.create_pub_request'
// Well-formed uuids that name nobody / no role.
const ABSENT_USER = '99999999-0000-4000-8000-000000000009'
const ABSENT_ROLE = '88888888-0000-4000-8000-000000000008'

const asAdmin = { 'x-user': ADMIN, 'x-role': ADMIN_ROLE, 'x-admin': '1' }
const asViewer = { 'x-user': VIEWER, 'x-role': VIEWER_ROLE }

let app: FastifyInstance

async function freshSchema(): Promise<void> {
  for (const t of [
    'nivaro_permission_grants',
    'nivaro_permissions',
    'nivaro_roles',
    'nivaro_users'
  ])
    await db.schema.dropTableIfExists(t)
  await up(db as unknown as Knex)
  await db.schema.createTable('nivaro_roles', (t) => {
    t.string('id', 36).primary()
    t.string('name', 100)
    t.boolean('admin_access').notNullable().defaultTo(false)
    t.boolean('app_access').notNullable().defaultTo(true)
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id', 36).primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
    t.string('role', 36)
    t.string('account_kind')
  })
  await db('nivaro_roles').insert([
    { id: ADMIN_ROLE, name: 'Admin', admin_access: true },
    { id: CREATOR_ROLE, name: 'Workflow Creator', admin_access: false },
    { id: VIEWER_ROLE, name: 'Viewer', admin_access: false }
  ])
  await db('nivaro_users').insert([
    { id: ADMIN, first_name: 'Ada', last_name: 'Admin', email: 'a@x', role: ADMIN_ROLE },
    { id: C1, first_name: 'Cy', last_name: 'One', email: 'c1@x', role: CREATOR_ROLE },
    { id: C2, first_name: 'Cy', last_name: 'Two', email: 'c2@x', role: CREATOR_ROLE },
    { id: C3, first_name: 'Cyd', last_name: 'Three', email: 'c3@x', role: CREATOR_ROLE },
    { id: VIEWER, first_name: 'Vi', last_name: 'Ewer', email: 'v@x', role: VIEWER_ROLE }
  ])
}

beforeAll(async () => {
  app = Fastify()
  await app.register(specialPermissionRoutes, { prefix: '/api/special-permissions' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await (h.knex as Knex).destroy()
})

beforeEach(async () => {
  await freshSchema()
  sp.dropPermissionCache()
  await sp.registerPermission(
    { key: PUB, label: 'Create PUB Request', defaultRoles: ['Workflow Creator'] },
    { kind: 'extension', extensionId: 'efp-ops' }
  )
})

const future = () => new Date(Date.now() + 86_400_000).toISOString()
const call = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  headers: Record<string, string> = asAdmin,
  payload?: unknown
) =>
  app.inject({
    method,
    url: `/api/special-permissions${url}`,
    headers,
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {})
  })

describe('admin only', () => {
  it('a non-admin gets 403 on every admin route', async () => {
    for (const [m, u] of [
      ['GET', ''],
      ['GET', `/${PUB}`],
      ['GET', `/${PUB}/holders`],
      ['POST', ''],
      ['PATCH', '/custom.x'],
      ['DELETE', '/custom.x'],
      ['PUT', `/${PUB}/roles/${VIEWER_ROLE}`],
      ['DELETE', `/${PUB}/roles/${CREATOR_ROLE}`],
      ['PUT', `/${PUB}/users/${VIEWER}`],
      ['DELETE', `/${PUB}/users/${C1}`],
      ['GET', `/users/${C1}`]
    ] as const) {
      const res = await call(m, u, asViewer, m === 'GET' || m === 'DELETE' ? undefined : {})
      expect(res.statusCode, `${m} ${u}`).toBe(403)
    }
    // Nothing changed behind the refusals.
    expect(await db('nivaro_permission_grants').count({ n: '*' }).first()).toEqual({ n: 1 })
  })
})

describe('list and detail', () => {
  it('GET / lists every permission with counts and the sensitive flag', async () => {
    await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, { effect: 'allow' })
    await call('PUT', `/${PUB}/users/${C2}`, asAdmin, { effect: 'deny' })
    const res = await call('GET', '')
    expect(res.statusCode).toBe(200)
    const [p] = res.json().data
    expect(p).toMatchObject({
      key: PUB,
      label: 'Create PUB Request',
      source: 'extension',
      extension_id: 'efp-ops',
      retired_at: null,
      sensitive: false,
      role_count: 1,
      allow_count: 1,
      deny_count: 1
    })
  })

  it('GET /:key answers roles, people, head count and used_by; 404 for an unknown key', async () => {
    await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, {
      effect: 'allow',
      expires_at: future(),
      note: 'cover'
    })
    await call('PUT', `/${PUB}/users/${C2}`, asAdmin, { effect: 'deny' })
    const res = await call('GET', `/${PUB}`)
    expect(res.statusCode).toBe(200)
    const d = res.json().data
    expect(d.roles).toEqual([{ id: CREATOR_ROLE, name: 'Workflow Creator' }])
    expect(d.people.map((p: { user_id: string; effect: string }) => [p.user_id, p.effect])).toEqual(
      [
        [C2, 'deny'],
        [VIEWER, 'allow']
      ]
    )
    const vi = d.people.find((p: { user_id: string }) => p.user_id === VIEWER)
    expect(vi).toMatchObject({ name: 'Vi Ewer', note: 'cover', granted_by: ADMIN, expired: false })
    expect(typeof vi.expires_at).toBe('string')
    // Creators C1 + C3 (C2 removed) + Viewer added.
    expect(d.holders_total).toBe(3)
    expect(d.used_by).toEqual([])
    expect(d.sensitive).toBe(false)

    const missing = await call('GET', '/nope.nothing')
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe('PERMISSION_NOT_FOUND')
  })

  it('an expired person grant is shown as expired and no longer counts', async () => {
    await call('PUT', `/${PUB}/users/${C2}`, asAdmin, { effect: 'deny' })
    await db('nivaro_permission_grants')
      .where({ subject_kind: 'user' })
      .update({ expires_at: new Date(Date.now() - 60_000) })
    const d = (await call('GET', `/${PUB}`)).json().data
    expect(d.people[0]).toMatchObject({ user_id: C2, expired: true })
    expect(d.deny_count).toBe(0)
    expect(d.holders_total).toBe(3)
  })
})

describe('holders', () => {
  beforeEach(async () => {
    await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, { effect: 'allow' })
    await call('PUT', `/${PUB}/users/${C2}`, asAdmin, { effect: 'deny' })
  })

  it('lists everyone with their state and role name, paged', async () => {
    const res = await call('GET', `/${PUB}/holders`)
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.total).toBe(4)
    expect(body.data).toEqual([
      { user_id: VIEWER, name: 'Vi Ewer', role_name: 'Viewer', state: 'added' },
      { user_id: C1, name: 'Cy One', role_name: 'Workflow Creator', state: 'role' },
      { user_id: C3, name: 'Cyd Three', role_name: 'Workflow Creator', state: 'role' },
      { user_id: C2, name: 'Cy Two', role_name: 'Workflow Creator', state: 'removed' }
    ])
    const page = (await call('GET', `/${PUB}/holders?offset=1&limit=2`)).json()
    expect(page.total).toBe(4)
    expect(page.data.map((r: { user_id: string }) => r.user_id)).toEqual([C1, C3])
  })

  it('filters by state and searches names and email', async () => {
    const role = (await call('GET', `/${PUB}/holders?state=role`)).json()
    expect(role.data.map((r: { user_id: string }) => r.user_id)).toEqual([C1, C3])
    const removed = (await call('GET', `/${PUB}/holders?state=removed`)).json()
    expect(removed.data.map((r: { user_id: string }) => r.user_id)).toEqual([C2])
    const added = (await call('GET', `/${PUB}/holders?state=added`)).json()
    expect(added.total).toBe(1)
    const search = (await call('GET', `/${PUB}/holders?q=cy%20thr`)).json()
    expect(search.data.map((r: { user_id: string }) => r.user_id)).toEqual([C3])
    const email = (await call('GET', `/${PUB}/holders?q=C1@`)).json()
    expect(email.data.map((r: { user_id: string }) => r.user_id)).toEqual([C1])
    // A LIKE wildcard in the search is literal.
    expect((await call('GET', `/${PUB}/holders?q=%25`)).json().total).toBe(0)
    expect((await call('GET', `/${PUB}/holders?state=bogus`)).statusCode).toBe(400)
    expect((await call('GET', '/nope/holders')).statusCode).toBe(404)
  })
})

describe('custom permissions', () => {
  it('POST makes custom.<slug> and answers the row; PATCH changes it; DELETE removes it', async () => {
    const res = await call('POST', '', asAdmin, { label: 'PUB Reviewers', description: 'Look' })
    expect(res.statusCode).toBe(201)
    expect(res.json().data).toMatchObject({
      key: 'custom.pub_reviewers',
      label: 'PUB Reviewers',
      description: 'Look',
      source: 'custom',
      sensitive: false,
      role_count: 0
    })
    const patched = await call('PATCH', '/custom.pub_reviewers', asAdmin, { unlocks: 'The button' })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().data).toMatchObject({ label: 'PUB Reviewers', unlocks: 'The button' })
    const del = await call('DELETE', '/custom.pub_reviewers')
    expect(del.statusCode).toBe(200)
    expect((await call('GET', '/custom.pub_reviewers')).statusCode).toBe(404)
  })

  it('refuses a missing label, and changing or deleting a code-defined permission', async () => {
    const noLabel = await call('POST', '', asAdmin, { label: '  ' })
    expect(noLabel.statusCode).toBe(400)
    expect(noLabel.json().code).toBe('LABEL_REQUIRED')
    const patch = await call('PATCH', `/${PUB}`, asAdmin, { label: 'X' })
    expect(patch.statusCode).toBe(409)
    expect(patch.json().code).toBe('NOT_CUSTOM')
    const del = await call('DELETE', `/${PUB}`)
    expect(del.statusCode).toBe(409)
    expect(del.json().code).toBe('NOT_CUSTOM')
    expect((await call('PATCH', '/custom.none', asAdmin, { label: 'X' })).statusCode).toBe(404)
  })

  it('DELETE of a permission a role list names is 409 PERMISSION_IN_USE with used_by', async () => {
    await call('POST', '', asAdmin, { label: 'Reviewers' })
    await db.schema.createTable('nivaro_feature_flags', (t) => {
      t.increments('id')
      t.string('key')
      t.string('label')
      t.text('role_ids')
    })
    await db('nivaro_feature_flags').insert({
      key: 'beta',
      label: 'Beta',
      role_ids: JSON.stringify(['perm:custom.reviewers'])
    })
    try {
      const res = await call('DELETE', '/custom.reviewers')
      expect(res.statusCode).toBe(409)
      const body = res.json()
      expect(body.code).toBe('PERMISSION_IN_USE')
      expect(body.used_by.length).toBe(1)
      expect(body.used_by[0].kind).toBe('feature_flag')
      expect((await call('GET', '/custom.reviewers')).json().data.used_by.length).toBe(1)
    } finally {
      await db.schema.dropTableIfExists('nivaro_feature_flags')
    }
  })
})

describe('grants', () => {
  it('PUT/DELETE a role grant; 404 for an unknown role', async () => {
    expect((await call('PUT', `/${PUB}/roles/${VIEWER_ROLE}`)).statusCode).toBe(200)
    expect((await call('GET', `/${PUB}`)).json().data.roles.length).toBe(2)
    expect((await call('DELETE', `/${PUB}/roles/${CREATOR_ROLE}`)).statusCode).toBe(200)
    expect((await call('GET', `/${PUB}`)).json().data.roles).toEqual([
      { id: VIEWER_ROLE, name: 'Viewer' }
    ])
    const r = await call('PUT', `/${PUB}/roles/${ABSENT_ROLE}`)
    expect(r.statusCode).toBe(404)
    expect(r.json().code).toBe('ROLE_NOT_FOUND')
    expect((await call('PUT', `/nope/roles/${VIEWER_ROLE}`)).statusCode).toBe(404)
  })

  it('PUT a person grant validates effect and end date; DELETE clears it', async () => {
    const noEffect = await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, { effect: 'maybe' })
    expect(noEffect.statusCode).toBe(400)
    expect(noEffect.json().code).toBe('INVALID_EFFECT')
    const past = await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, {
      effect: 'allow',
      expires_at: new Date(Date.now() - 60_000).toISOString()
    })
    expect(past.statusCode).toBe(400)
    expect(past.json().code).toBe('EXPIRES_IN_PAST')
    const notDate = await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, {
      effect: 'allow',
      expires_at: 'soon'
    })
    expect(notDate.json().code).toBe('INVALID_EXPIRES_AT')
    const unknown = await call('PUT', `/${PUB}/users/${ABSENT_USER}`, asAdmin, { effect: 'allow' })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().code).toBe('USER_NOT_FOUND')

    // End of a local day, as the UI sends it.
    const end = new Date(Date.now() + 2 * 86_400_000)
    end.setHours(23, 59, 59, 0)
    const ok = await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, {
      effect: 'allow',
      expires_at: end.toISOString(),
      note: 'temp'
    })
    expect(ok.statusCode).toBe(200)
    expect(await sp.hasPermission({ id: VIEWER, role: VIEWER_ROLE } as never, PUB)).toBe(true)
    expect((await call('DELETE', `/${PUB}/users/${VIEWER}`)).statusCode).toBe(200)
    sp.dropPermissionCache()
    expect(await sp.hasPermission({ id: VIEWER, role: VIEWER_ROLE } as never, PUB)).toBe(false)
  })
})

describe('malformed ids', () => {
  it('a role or user id that is not a uuid is 404 with a code; no user/role/grant SQL runs', async () => {
    const seen: string[] = []
    const onQuery = (q: { sql: string }) => seen.push(q.sql)
    ;(h.knex as Knex).on('query', onQuery)
    const cases = [
      ['GET', '/users/123', 'USER_NOT_FOUND'],
      ['PUT', `/${PUB}/users/123`, 'USER_NOT_FOUND'],
      ['DELETE', `/${PUB}/users/not-a-uuid`, 'USER_NOT_FOUND'],
      ['PUT', `/${PUB}/roles/123`, 'ROLE_NOT_FOUND'],
      ['DELETE', `/${PUB}/roles/abc`, 'ROLE_NOT_FOUND'],
      ['PUT', `/nope.key/roles/123`, 'PERMISSION_NOT_FOUND'],
      ['PUT', `/nope.key/users/123`, 'PERMISSION_NOT_FOUND']
    ] as const
    for (const [m, u, code] of cases) {
      const res = await call(m, u, asAdmin, m === 'PUT' ? { effect: 'allow' } : undefined)
      expect(res.statusCode, `${m} ${u}`).toBe(404)
      expect(res.json().code, `${m} ${u}`).toBe(code)
    }
    ;(h.knex as Knex).removeListener('query', onQuery)
    // Only the permission row is read (for the key's own 404): never the id columns.
    expect(seen.length).toBeGreaterThan(0)
    expect(
      seen.filter((sql) => /nivaro_users|nivaro_roles|nivaro_permission_grants/.test(sql))
    ).toEqual([])
    // Nothing was written behind the refusals.
    expect(await db('nivaro_permission_grants').count({ n: '*' }).first()).toEqual({ n: 1 })
  })

  it('a non-admin asking for a malformed id is still 403, not 404', async () => {
    expect((await call('GET', '/users/123', asViewer)).statusCode).toBe(403)
  })
})

describe('detail with many person grants', () => {
  it('names every person and granter (ids read in chunks, one spelling)', async () => {
    const ids = Array.from(
      { length: 600 },
      (_, i) => `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    )
    await db.batchInsert(
      'nivaro_users',
      ids.map((id, i) => ({
        id,
        first_name: 'P',
        last_name: `N${i}`,
        email: `p${i}@x`,
        role: VIEWER_ROLE
      })),
      200
    )
    await db.batchInsert(
      'nivaro_permission_grants',
      ids.map((id) => ({
        permission_key: PUB,
        subject_kind: 'user',
        subject_id: id,
        effect: 'allow',
        granted_by: ADMIN,
        granted_at: new Date()
      })),
      200
    )
    const d = (await call('GET', `/${PUB}`)).json().data
    expect(d.people.length).toBe(600)
    expect(d.people.every((p: { name: string }) => p.name.startsWith('P N'))).toBe(true)
    expect(
      d.people.every((p: { granted_by_name: string }) => p.granted_by_name === 'Ada Admin')
    ).toBe(true)
    expect(d.allow_count).toBe(600)
    expect(d.holders_total).toBe(603)
  })
})

describe('one person', () => {
  it('admin sees every permission with state, why and note', async () => {
    await call('POST', '', asAdmin, { label: 'Other' })
    await call('PUT', `/${PUB}/users/${C2}`, asAdmin, { effect: 'deny', note: 'audit' })
    const res = await call('GET', `/users/${C2}`)
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([
      {
        key: PUB,
        label: 'Create PUB Request',
        source: 'extension',
        sensitive: false,
        default_all_roles: false,
        state: 'removed',
        effect_by_role: true,
        expires_at: null,
        note: 'audit',
        has: false
      },
      {
        key: 'custom.other',
        label: 'Other',
        source: 'custom',
        sensitive: false,
        default_all_roles: false,
        state: 'none',
        effect_by_role: false,
        expires_at: null,
        note: null,
        has: false
      }
    ])
    const c1 = (await call('GET', `/users/${C1}`)).json().data[0]
    expect(c1).toMatchObject({ state: 'role', has: true })
    expect((await call('GET', `/users/${ABSENT_USER}`)).statusCode).toBe(404)
  })

  it('a person reads their own list (no notes), never someone else’s', async () => {
    await call('PUT', `/${PUB}/users/${VIEWER}`, asAdmin, { effect: 'allow', note: 'secret' })
    const own = await call('GET', `/users/${VIEWER}`, asViewer)
    expect(own.statusCode).toBe(200)
    expect(own.json().data[0]).toMatchObject({ state: 'added', has: true, note: null })
    const other = await call('GET', `/users/${C1}`, asViewer)
    expect(other.statusCode).toBe(403)
    expect(other.json().code).toBe('ADMIN_ONLY')
  })
})

describe('every role (default_all_roles)', () => {
  const ASK = 'core.ask_ai'
  beforeEach(async () => {
    // Sign-in off for Viewer: an every-role key does not reach it.
    await db('nivaro_roles').where({ id: VIEWER_ROLE }).update({ app_access: false })
    await sp.registerPermission({ key: ASK, label: 'Ask AI', defaultRoles: '*' }, { kind: 'core' })
  })

  it('list and detail carry default_all_roles; holders show the roles that may sign in', async () => {
    const list = (await call('GET', '/')).json().data
    expect(list.find((p: { key: string }) => p.key === ASK)).toMatchObject({
      default_all_roles: true,
      role_count: 0
    })
    expect(list.find((p: { key: string }) => p.key === PUB).default_all_roles).toBe(false)
    const detail = (await call('GET', `/${ASK}`)).json().data
    expect(detail.default_all_roles).toBe(true)
    // Three creators; the viewer's role cannot sign in; administrators are never counted.
    expect(detail.holders_total).toBe(3)
    const holders = (await call('GET', `/${ASK}/holders?state=role`)).json()
    expect(holders.total).toBe(3)
    expect(holders.data.every((r: { state: string }) => r.state === 'role')).toBe(true)
    expect(holders.data.map((r: { user_id: string }) => r.user_id).sort()).toEqual(
      [C1, C2, C3].sort()
    )
  })

  it('a person Removed is listed as removed and not counted', async () => {
    expect((await call('PUT', `/${ASK}/users/${C1}`, asAdmin, { effect: 'deny' })).statusCode).toBe(
      200
    )
    const detail = (await call('GET', `/${ASK}`)).json().data
    expect(detail.holders_total).toBe(2)
    const removed = (await call('GET', `/${ASK}/holders?state=removed`)).json()
    expect(removed.data.map((r: { user_id: string }) => r.user_id)).toEqual([C1])
  })

  it('GET /users/:id shows an every-role key as from the role', async () => {
    const data = (await call('GET', `/users/${C2}`)).json().data
    expect(data.find((p: { key: string }) => p.key === ASK)).toMatchObject({
      default_all_roles: true,
      state: 'role',
      effect_by_role: true,
      has: true
    })
    const viewer = (await call('GET', `/users/${VIEWER}`)).json().data
    expect(viewer.find((p: { key: string }) => p.key === ASK)).toMatchObject({
      state: 'none',
      has: false
    })
  })

  it('holders follow the sign-in rule: no role and a machine account on a sign-in-off role count', async () => {
    const NOROLE = '40000000-0000-0000-0000-000000000001'
    const BOT = '40000000-0000-0000-0000-000000000002'
    const SMOKE = '40000000-0000-0000-0000-000000000003'
    await db('nivaro_users').insert([
      { id: NOROLE, first_name: 'No', last_name: 'Role', email: 'n@x', role: null },
      {
        id: BOT,
        first_name: 'Bot',
        last_name: 'Feed',
        email: 'b@x',
        role: VIEWER_ROLE,
        account_kind: 'integration'
      },
      {
        id: SMOKE,
        first_name: 'Hub',
        last_name: 'Smoke',
        email: 's@x',
        role: CREATOR_ROLE,
        account_kind: 'hub_smoke'
      }
    ])
    const detail = (await call('GET', `/${ASK}`)).json().data
    // Three creators + no-role person + the machine account; the viewer person and the Hub smoke
    // identity never sign in, so they do not hold it.
    expect(detail.holders_total).toBe(5)
    const holders = (await call('GET', `/${ASK}/holders?state=role`)).json()
    expect(holders.data.map((r: { user_id: string }) => r.user_id).sort()).toEqual(
      [C1, C2, C3, NOROLE, BOT].sort()
    )
    for (const id of [NOROLE, BOT]) {
      const data = (await call('GET', `/users/${id}`)).json().data
      expect(data.find((p: { key: string }) => p.key === ASK)).toMatchObject({
        effect_by_role: true,
        has: true
      })
    }
  })

  it('PATCH default_all_roles works on a code-defined key; text fields there stay refused', async () => {
    const off = await call('PATCH', `/${ASK}`, asAdmin, { default_all_roles: false })
    expect(off.statusCode).toBe(200)
    expect(off.json().data.default_all_roles).toBe(false)
    // Nobody holds it through a role any more (admins are not counted: they hold every key).
    expect((await call('GET', `/${ASK}`)).json().data.holders_total).toBe(0)
    expect(
      (await call('PATCH', `/${ASK}`, asAdmin, { default_all_roles: 'yes' })).json().code
    ).toBe('INVALID_BODY')
    expect((await call('PATCH', `/${ASK}`, asAdmin, { label: 'X' })).json().code).toBe('NOT_CUSTOM')
    expect((await call('PATCH', `/${ASK}`, asViewer, { default_all_roles: true })).statusCode).toBe(
      403
    )
  })

  it('admins are left out of holders the same way with every-role off (a role grant to Admin)', async () => {
    await call('PATCH', `/${ASK}`, asAdmin, { default_all_roles: false })
    await call('PUT', `/${ASK}/roles/${ADMIN_ROLE}`)
    await call('PUT', `/${ASK}/roles/${CREATOR_ROLE}`)
    expect((await call('GET', `/${ASK}`)).json().data.holders_total).toBe(3)
    const holders = (await call('GET', `/${ASK}/holders?state=role`)).json()
    expect(holders.data.map((r: { user_id: string }) => r.user_id)).not.toContain(ADMIN)
  })

  it('PATCH text + default_all_roles is one write: both change, or neither', async () => {
    const made = (await call('POST', '/', asAdmin, { label: 'Night shift' })).json().data
    const both = await call('PATCH', `/${made.key}`, asAdmin, {
      label: 'Night crew',
      default_all_roles: true
    })
    expect(both.statusCode).toBe(200)
    expect(both.json().data).toMatchObject({ label: 'Night crew', default_all_roles: true })
    // A code-defined key refuses the text, and the rule does not move either.
    const refused = await call('PATCH', `/${ASK}`, asAdmin, {
      label: 'Ask',
      default_all_roles: false
    })
    expect(refused.json().code).toBe('NOT_CUSTOM')
    expect((await call('GET', `/${ASK}`)).json().data).toMatchObject({
      label: 'Ask AI',
      default_all_roles: true
    })
  })
})
