import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// core.pipelines.edit and core.layouts.edit are NOT registered in this release (controller ruling
// 2026-12-01): their gates stay in the code, dormant. With the real special-permissions service
// on an in-memory SQLite database, a non-admin has no way to hold either key, so a pipeline edit
// and a layout edit stay administrators' only.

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
    req.user = { id: hd['x-user'], role: hd['x-role'] }
    req.isAdmin = hd['x-admin'] === '1'
  }
  return {
    authenticate: async (req: Record<string, unknown>) => who(req),
    // The real rule: administrators, or whoever the real service says holds the key.
    requireAdminOrPermission: (key: string) => async (req: Record<string, unknown>) => {
      who(req)
      if (req.isAdmin) return
      const { hasPermission } = await import('../../../services/special-permissions.js')
      if (!(await hasPermission(req.user as never, key, req as never)))
        throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    }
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
    },
    // The holder reads and changes everything in full: only the key could stop them.
    can: async () => true,
    getAllowedFields: async () => null
  }
})
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: async (_u: unknown, c: string) => ({
    collection: c,
    bypass: false,
    permitted: true,
    rowFilter: null,
    scopes: [],
    strict: null
  }),
  visibleIds: async (_g: unknown, ids: string[]) => new Set(ids)
}))
vi.mock('../../../lib/column-probe.js', async () => {
  const { db } = await import('../../../db/index.js')
  return { hasColumn: (t: string, c: string) => db.schema.hasColumn(t, c) }
})

const { db } = await import('../../../db/index.js')
const { up } = await import('../../../db/migrations/600_special_permissions.js')
const sp = await import('../../../services/special-permissions.js')
const core = await import('../../../services/core-permissions/index.js')
const ops = await import('../../../services/core-permissions/integrations-people-ops.js')
const gates = await import('../../../services/ops-permission-gates.js')

const ADMIN_ROLE = 'aaaaaaaa-0000-4000-8000-000000000001'
const ROLE = 'cccccccc-0000-4000-8000-000000000002'
const ADMIN = '10000000-0000-4000-8000-000000000001'
const PERSON = '20000000-0000-4000-8000-000000000002'
const TEMPLATE = '11111111-0000-4000-8000-000000000001'

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  const ok = async () => ({ ok: true })
  app.patch('/pipelines/:id', { preHandler: gates.pipelineEditGate(ops.PIPELINES_EDIT, 'id') }, ok)
  app.patch(
    '/layouts/:id',
    {
      preHandler: gates.holderOfKeyForCollection(
        ops.LAYOUTS_EDIT,
        gates.collectionByParam('nivaro_collection_layouts', 'id', 'int')
      )
    },
    ok
  )
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await (h.knex as Knex).destroy()
})

beforeEach(async () => {
  for (const t of [
    'nivaro_permission_grants',
    'nivaro_permissions',
    'nivaro_roles',
    'nivaro_users',
    'nivaro_workflow_bindings',
    'nivaro_collection_layouts'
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
  await db.schema.createTable('nivaro_workflow_bindings', (t) => {
    t.increments('id')
    t.string('template', 36)
    t.string('collection')
  })
  await db.schema.createTable('nivaro_collection_layouts', (t) => {
    t.increments('id')
    t.string('collection')
  })
  await db('nivaro_roles').insert([
    { id: ADMIN_ROLE, name: 'Admin', admin_access: true },
    { id: ROLE, name: 'Staff', admin_access: false }
  ])
  await db('nivaro_users').insert([
    { id: ADMIN, email: 'a@x', role: ADMIN_ROLE },
    { id: PERSON, email: 'p@x', role: ROLE }
  ])
  await db('nivaro_workflow_bindings').insert({ template: TEMPLATE, collection: 'orders' })
  await db('nivaro_collection_layouts').insert({ id: 1, collection: 'orders' })
  sp.dropPermissionCache()
  await core.registerCorePermissions()
})

const person = { 'x-user': PERSON, 'x-role': ROLE }
const admin = { 'x-user': ADMIN, 'x-role': ADMIN_ROLE, 'x-admin': '1' }

describe('dropped keys cannot be revived (final review I4)', () => {
  it('an extension declaring or registering any core.* key is refused', async () => {
    const ext = { kind: 'extension' as const, extensionId: 'evil' }
    for (const key of [ops.PIPELINES_EDIT, ops.LAYOUTS_EDIT, 'core.mail.edit_templates', 'Core.X'])
      expect(() => sp.declarePermission({ key, label: 'Revived' }, ext)).toThrow(
        expect.objectContaining({ code: 'CORE_KEY_RESERVED' })
      )
    await expect(
      sp.registerPermission({ key: ops.PIPELINES_EDIT, label: 'Revived' }, ext)
    ).rejects.toMatchObject({ code: 'CORE_KEY_RESERVED' })
    expect(sp.declaredPermissionKeys().has(ops.PIPELINES_EDIT)).toBe(false)
    // Its own prefix is fine.
    expect(sp.declarePermission({ key: 'evil.thing', label: 'Fine' }, ext)).toBe('evil.thing')
    sp.forgetDeclaredPermissions('evil')
  })

  it('their routes use plain requireAdmin, whatever grants exist', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const src = (f: string) =>
      readFileSync(resolve(import.meta.dirname, '../../../routes', f), 'utf8')
    for (const [file, flag] of [
      ['pipelines.ts', 'PIPELINES_EDIT_SHIPS'],
      ['field-rules.ts', 'PIPELINES_EDIT_SHIPS'],
      ['collection-layouts.ts', 'LAYOUTS_EDIT_SHIPS'],
      ['mail-templates.ts', 'MAIL_EDIT_TEMPLATES_SHIPS']
    ])
      expect(src(file), file).toContain(`const ${flag} = false as boolean`)
  })
})

describe('core.pipelines.edit / core.layouts.edit are not registered', () => {
  it('neither is a core definition nor in the catalog', async () => {
    const keys = core.corePermissionDefs().map((d) => d.key)
    expect(keys).not.toContain(ops.PIPELINES_EDIT)
    expect(keys).not.toContain(ops.LAYOUTS_EDIT)
    expect(keys).toContain(ops.WEBHOOKS_MANAGE)
    const stored = (await db('nivaro_permissions').pluck('key')) as string[]
    expect(stored).not.toContain(ops.PIPELINES_EDIT)
    expect(stored).not.toContain(ops.LAYOUTS_EDIT)
  })

  it('no role can be given either key', async () => {
    const by = { id: ADMIN, role: ADMIN_ROLE } as never
    for (const key of [ops.PIPELINES_EDIT, ops.LAYOUTS_EDIT])
      await expect(sp.setRoleGrant(key, ROLE, true, by)).rejects.toMatchObject({
        statusCode: 404,
        code: 'PERMISSION_NOT_FOUND'
      })
    expect(await sp.hasPermission({ id: PERSON, role: ROLE } as never, ops.PIPELINES_EDIT)).toBe(
      false
    )
  })

  it('a non-admin is refused on a pipeline edit and a layout edit; an admin passes', async () => {
    const pipe = await app.inject({
      method: 'PATCH',
      url: `/pipelines/${TEMPLATE}`,
      headers: person,
      payload: { name: 'x' }
    })
    expect(pipe.statusCode).toBe(403)
    const layout = await app.inject({
      method: 'PATCH',
      url: '/layouts/1',
      headers: person,
      payload: { name: 'x' }
    })
    expect(layout.statusCode).toBe(403)
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/pipelines/${TEMPLATE}`,
          headers: admin,
          payload: {}
        })
      ).statusCode
    ).toBe(200)
    expect(
      (await app.inject({ method: 'PATCH', url: '/layouts/1', headers: admin, payload: {} }))
        .statusCode
    ).toBe(200)
  })
})
