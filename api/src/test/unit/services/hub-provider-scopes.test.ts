import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A resource type may allow both scopes (`scopes`), so the Hub can make Hub-owned EC2/ELB/ACM/RDS
// resources for an AWS deploy location while per-app use keeps working. The type's `scope` stays
// its default. Real SQLite rows + a tiny fake adapter, like hub-providers-engine.test.ts.

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db, migrationsDir: '/nowhere' }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const registry = await import('../../../services/hub/providers/registry.js')
const store = await import('../../../services/hub/providers/store.js')
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const engine = await import('../../../services/hub/providers/engine/contract.js')
const deps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
const types = await import('../../../services/hub/providers/types.js')

import type { HubActor } from '../../../services/hub/providers/engine/contract.js'
import type {
  DesiredResource,
  Observed,
  ProviderAdapter,
  ResourceScope,
  ResourceTypeSpec
} from '../../../services/hub/providers/types.js'

const MIGRATIONS = [
  '542_hub_tables',
  '543_hub_promotions',
  '544_hub_databases',
  '545_hub_creations',
  '546_hub_stack_settings',
  '550_hub_oidc',
  '551_hub_signins',
  '552_hub_shared_deployments',
  '553_hub_moves',
  '555_hub_stack_files',
  '565_hub_release_ops',
  '566_hub_fleet',
  '567_hub_capacity',
  '568_hub_ops',
  '569_hub_data',
  '570_hub_people_owner_policy',
  '571_hub_app_templates',
  '573_hub_change_ops',
  '582_hub_providers'
]

const ADMIN: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-000000000001',
  isAdmin: true,
  via: 'session'
}
const OWNER: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-000000000002',
  isAdmin: false,
  via: 'session'
}

const field = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  label: key,
  kind: 'string' as const,
  ...extra
})

function spec(
  key: string,
  scope: ResourceScope,
  scopes?: readonly ResourceScope[]
): ResourceTypeSpec {
  return {
    key,
    label: key,
    scope,
    ...(scopes ? { scopes } : {}),
    fields: [
      field('name', { required: true }),
      field('app_ref', { kind: 'ref', refType: 'fake.solo' }),
      field('dual_ref', { kind: 'ref', refType: 'fake.dual' }),
      field('net_ref', { kind: 'ref', refType: 'fake.net' })
    ],
    capabilities: {
      create: true,
      update: true,
      delete: true,
      adopt: true,
      snapshot: false,
      tag: true
    },
    reversible: true,
    refs: [
      { field: 'app_ref', type: 'fake.solo' },
      { field: 'dual_ref', type: 'fake.dual', required: false },
      { field: 'net_ref', type: 'fake.net', required: false }
    ],
    risk: () => []
  }
}

const things = new Map<string, Observed>()
let n = 0

const fakeAdapter: ProviderAdapter = {
  key: 'fake',
  label: 'Fake',
  connection: {
    fields: [{ key: 'org', label: 'Org', kind: 'string' }],
    hosts: () => ['api.fake.example'],
    describe: () => 'Fake'
  },
  // dual: app by default, shared allowed. solo: app only. net: shared only.
  types: [
    spec('fake.dual', 'app', ['app', 'shared']),
    spec('fake.solo', 'app'),
    spec('fake.net', 'shared')
  ],
  testConnection: async () => ({ ok: true, identity: 'fake', permissions: [], missing: [] }),
  observe: async (_ctx, _type, id) => things.get(id) ?? null,
  list: async () => ({ items: [], cursor: null }),
  plan: ((_ctx: unknown, desired: DesiredResource | null) =>
    desired
      ? [
          {
            kind: 'create',
            type: desired.type,
            resourceId: desired.resourceId,
            externalId: null,
            reason: `Create ${String(desired.fields.name)}.`,
            changes: [],
            preconditions: {},
            risk: []
          }
        ]
      : []) as ProviderAdapter['plan'],
  async apply(_ctx, op, desired) {
    const id = `thing-${++n}`
    things.set(id, {
      type: op.type,
      externalId: id,
      name: String(desired?.fields.name),
      fields: {},
      tags: {},
      version: '1'
    })
    return { ok: true, externalId: id, observed: things.get(id) as Observed }
  }
}

let appId: number
let envId: number
let connId: number

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  const [a] = await db('nivaro_hub_apps').insert({ key: 'shop', name: 'Shop' })
  appId = Number(a)
  const [e] = await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'dev',
    position: 0,
    base_url: 'https://dev.example.com',
    hub_token: 'sealed-dev'
  })
  envId = Number(e)
  await db('nivaro_hub_apps').where({ id: appId }).update({ owners_deploy_production: true })
  await db('nivaro_hub_app_owners').insert({ app_id: appId, user_id: OWNER.id })
  connId = (
    await store.createConnection({ provider: 'fake', name: 'Fake', config: {}, secrets: {} })
  ).id
  await store.setAppAllowedConnections(appId, [connId])
})

afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  registry.resetProvidersForTest()
  registry.registerProvider(fakeAdapter)
  locks.resetMemoryResourceLocksForTest()
  deps.resetResourceEngineForTest()
  deps.configureResourceEngine({
    lock: () => locks.memoryResourceLock(),
    inline: true,
    notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
  })
  things.clear()
  for (const t of ['nivaro_hub_resources', 'nivaro_hub_resource_changes', 'nivaro_hub_freezes'])
    await db(t).del()
})

const shared = (type: string, name: string) => ({
  connectionId: connId,
  scope: 'shared' as const,
  ops: [{ action: 'create' as const, type, fields: { name } }]
})
const app = (type: string, name: string) => ({
  connectionId: connId,
  scope: 'app' as const,
  appId,
  environmentId: envId,
  ops: [{ action: 'create' as const, type, fields: { name } }]
})

describe('types that allow both scopes', () => {
  it('typeAllowsScope answers scopes, else the one scope', () => {
    const [dual, solo, net] = fakeAdapter.types
    expect(types.typeAllowsScope(dual, 'app')).toBe(true)
    expect(types.typeAllowsScope(dual, 'shared')).toBe(true)
    expect(types.typeAllowsScope(solo, 'shared')).toBe(false)
    expect(types.typeAllowsScope(net, 'app')).toBe(false)
    expect(types.typeAllowsScope(net, 'shared')).toBe(true)
  })

  it('a shared plan may create a dual type', async () => {
    const p = await engine.planResourceChange(shared('fake.dual', 'hub-box'), ADMIN)
    const run = await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
    expect(run.status).toBe('applied')
    const rows = await db('nivaro_hub_resources').where({ type: 'fake.dual' })
    expect(rows).toHaveLength(1)
    expect(rows[0].scope).toBe('shared')
    expect(rows[0].app_id).toBeNull()
  })

  it('an app plan may still create a dual type', async () => {
    const p = await engine.planResourceChange(app('fake.dual', 'app-box'), ADMIN)
    const run = await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
    expect(run.status).toBe('applied')
    expect((await db('nivaro_hub_resources').where({ type: 'fake.dual' }))[0].scope).toBe('app')
  })

  it('a type without scopes keeps its one scope', async () => {
    await expect(engine.planResourceChange(shared('fake.solo', 'x'), ADMIN)).rejects.toMatchObject({
      code: 'INVALID_FIELDS'
    })
    await expect(engine.planResourceChange(app('fake.net', 'x'), ADMIN)).rejects.toMatchObject({
      code: 'INVALID_FIELDS'
    })
  })

  it('shared scope is admin only (SHARED_ADMIN_ONLY) for an owner, even for a dual type', async () => {
    await expect(engine.planResourceChange(shared('fake.dual', 'x'), OWNER)).rejects.toMatchObject({
      code: 'SHARED_ADMIN_ONLY'
    })
    // The same dual type in the owner's own app scope is fine.
    const p = await engine.planResourceChange(app('fake.dual', 'mine'), OWNER)
    expect(p.changeId).toBeGreaterThan(0)
  })

  it('a shared resource may not ref an app resource', async () => {
    const a = await engine.planResourceChange(app('fake.solo', 'app-res'), ADMIN)
    await engine.startResourceChange(a.changeId, { planHash: a.planHash }, ADMIN)
    const appRes = await db('nivaro_hub_resources').where({ type: 'fake.solo' }).first()
    const req = {
      connectionId: connId,
      scope: 'shared' as const,
      ops: [
        {
          action: 'create' as const,
          type: 'fake.dual',
          fields: { name: 'hub-box', app_ref: { resourceId: appRes.id } }
        }
      ]
    }
    await expect(engine.planResourceChange(req, ADMIN)).rejects.toMatchObject({
      code: 'INVALID_FIELDS',
      message: expect.stringContaining('must point at')
    })
  })

  describe('app plans pointing at shared rows', () => {
    async function sharedRow(type: string, name: string) {
      const p = await engine.planResourceChange(shared(type, name), ADMIN)
      await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
      return (await db('nivaro_hub_resources').where({ type, scope: 'shared' }).first())
        .id as number
    }
    const appWithRef = (field: string, resourceId: number) => ({
      ...app('fake.dual', 'mine'),
      ops: [
        {
          action: 'create' as const,
          type: 'fake.dual',
          fields: { name: 'mine', [field]: { resourceId } }
        }
      ]
    })

    it('an owner may not ref a Hub-owned (dual-scope) shared row', async () => {
      const id = await sharedRow('fake.dual', 'hub-box')
      await expect(
        engine.planResourceChange(appWithRef('dual_ref', id), OWNER)
      ).rejects.toMatchObject({ code: 'SHARED_ADMIN_ONLY' })
    })

    it('an admin may ref a Hub-owned shared row from an app plan', async () => {
      const id = await sharedRow('fake.dual', 'hub-box')
      const p = await engine.planResourceChange(appWithRef('dual_ref', id), ADMIN)
      expect(p.changeId).toBeGreaterThan(0)
    })

    it('an owner may still ref shared-only infrastructure', async () => {
      const id = await sharedRow('fake.net', 'vpc')
      const p = await engine.planResourceChange(appWithRef('net_ref', id), OWNER)
      expect(p.changeId).toBeGreaterThan(0)
    })

    // An app RDS made on an AWS location points at the location's (shared, dual-scope) subnet
    // group. Its owner may still change the RDS itself: a ref carried along unchanged from the
    // row's stored desired value is no new attachment. Only a new or changed ref is judged.
    async function adminAppRowWith(field: string, resourceId: number) {
      const p = await engine.planResourceChange(appWithRef(field, resourceId), ADMIN)
      await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
      return (await db('nivaro_hub_resources').where({ type: 'fake.dual', scope: 'app' }).first())
        .id as number
    }
    const appUpdate = (resourceId: number, fields: Record<string, unknown>) => ({
      ...app('fake.dual', 'mine'),
      ops: [{ action: 'update' as const, resourceId, fields }]
    })

    it('an owner may update an app row whose stored ref is a Hub-owned shared row', async () => {
      const group = await sharedRow('fake.dual', 'location-subnet-group')
      const rds = await adminAppRowWith('dual_ref', group)
      const p = await engine.planResourceChange(appUpdate(rds, { name: 'mine-bigger' }), OWNER)
      expect(p.changeId).toBeGreaterThan(0)
    })

    it('an owner may re-apply an app row whose stored ref is a Hub-owned shared row', async () => {
      const group = await sharedRow('fake.dual', 'location-subnet-group')
      const rds = await adminAppRowWith('dual_ref', group)
      const p = await engine.planResourceChange(
        { ...app('fake.dual', 'mine'), ops: [{ action: 'reapply' as const, resourceId: rds }] },
        OWNER
      )
      expect(p.changeId).toBeGreaterThan(0)
    })

    it('an owner may not move that ref to another Hub-owned shared row', async () => {
      const group = await sharedRow('fake.dual', 'location-subnet-group')
      const rds = await adminAppRowWith('dual_ref', group)
      const p0 = await engine.planResourceChange(shared('fake.dual', 'other-group'), ADMIN)
      await engine.startResourceChange(p0.changeId, { planHash: p0.planHash }, ADMIN)
      const other = (
        await db('nivaro_hub_resources').where({ type: 'fake.dual', name: 'other-group' }).first()
      ).id as number
      await expect(
        engine.planResourceChange(appUpdate(rds, { dual_ref: { resourceId: other } }), OWNER)
      ).rejects.toMatchObject({ code: 'SHARED_ADMIN_ONLY' })
    })
  })
})
