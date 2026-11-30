import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub providers: unadopt ("Stop managing") through the change engine against real SQLite rows
// (Hub migrations up to 587) and a fake adapter that counts every call. Unadopt plans and runs
// with NO provider call (not even a read), soft-deletes the adopted row and drops its outputs,
// bindings and domain watch; it is refused for a row the Hub made (NOT_ADOPTED), while another
// row points at it (HAS_DEPENDENTS), while an app / environment / Hub record uses it (IN_USE) and
// while a deploy location's build lists it (LOCATION_USES_IT); who may do it is who may adopt.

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
const { logActivity } = await import('../../../services/activity.js')
const registry = await import('../../../services/hub/providers/registry.js')
const store = await import('../../../services/hub/providers/store.js')
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const engine = await import('../../../services/hub/providers/engine/contract.js')
const deps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
const { insertLocationBuild } = await import('../../../services/hub/location/store.js')

import type { LocationStatus } from '../../../services/hub/location/types.js'
import type { HubActor, PlanRequest } from '../../../services/hub/providers/engine/contract.js'
import type { ProviderAdapter, ResourceTypeSpec } from '../../../services/hub/providers/types.js'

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
  '582_hub_providers',
  '583_hub_provider_hooks',
  '584_hub_provider_bindings',
  '586_hub_provider_costs',
  '587_hub_location_builds'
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
const STRANGER: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-000000000003',
  isAdmin: false,
  via: 'session'
}

// ── A fake provider that only counts ──

const calls = { observe: 0, list: 0, plan: 0, apply: 0, findOwn: 0 }

function boxType(key: string, scope: 'app' | 'shared'): ResourceTypeSpec {
  return {
    key,
    label: key === 'fake.net' ? 'Network' : 'Box',
    scope,
    fields: [
      { key: 'name', label: 'Name', kind: 'string', required: true },
      { key: 'parent', label: 'Parent', kind: 'ref', refType: 'fake.box' },
      { key: 'net', label: 'Network', kind: 'ref', refType: 'fake.net' }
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
      { field: 'parent', type: 'fake.box' },
      { field: 'net', type: 'fake.net' }
    ],
    risk: () => []
  }
}

const fakeAdapter: ProviderAdapter = {
  key: 'fake',
  label: 'Fake',
  connection: { fields: [], hosts: () => ['api.fake.example'], describe: () => 'Fake' },
  types: [boxType('fake.box', 'app'), boxType('fake.net', 'shared')],
  testConnection: async () => ({ ok: true, identity: 'fake', permissions: [], missing: [] }),
  observe: async () => {
    calls.observe++
    return null
  },
  list: async () => {
    calls.list++
    return { items: [], cursor: null }
  },
  plan: () => {
    calls.plan++
    return []
  },
  apply: async () => {
    calls.apply++
    return { ok: true, externalId: null, observed: null }
  },
  findOwn: async () => {
    calls.findOwn++
    return []
  }
}

const providerCalls = () => calls.observe + calls.list + calls.plan + calls.apply + calls.findOwn

// ── A provider that writes: a key whose zone change is a replace and whose rotation mints a new
// once-only secret (as firebase.fcm_service_account does) ──

const keys = new Map<string, { zone: string; version: number }>()
let keyN = 0
const keyObserved = (id: string) => {
  const k = keys.get(id)
  return k
    ? {
        type: 'fakew.key',
        externalId: id,
        name: id,
        fields: { name: id, zone: k.zone },
        tags: {},
        version: String(k.version)
      }
    : null
}
const writer: ProviderAdapter = {
  key: 'fakew',
  label: 'Fake writer',
  connection: { fields: [], hosts: () => ['api.fakew.example'], describe: () => 'Fake writer' },
  types: [
    {
      key: 'fakew.key',
      label: 'Key',
      scope: 'app',
      fields: [
        { key: 'name', label: 'Name', kind: 'string', required: true },
        { key: 'zone', label: 'Zone', kind: 'string', replaceOnChange: true },
        { key: 'rotate_outputs', label: 'Make a new key', kind: 'boolean', trigger: true }
      ],
      capabilities: {
        create: true,
        update: true,
        delete: true,
        adopt: true,
        snapshot: false,
        tag: false
      },
      reversible: false,
      refs: [],
      outputs: [{ key: 'private_key', label: 'Key', secret: true, onceOnly: true }],
      risk: () => []
    }
  ],
  testConnection: async () => ({ ok: true, identity: 'w', permissions: [], missing: [] }),
  observe: async (_c, _t, id) => keyObserved(id),
  list: async () => ({ items: [], cursor: null }),
  plan: (_c, desired, observed) => {
    if (!desired || !observed) return []
    const base = {
      type: 'fakew.key',
      resourceId: desired.resourceId,
      externalId: observed.externalId,
      preconditions: { $version: observed.version },
      risk: []
    }
    if (desired.fields.rotate_outputs === true)
      return [
        {
          ...base,
          kind: 'update' as const,
          action: 'rotate',
          reason: 'Make a new key.',
          changes: [{ field: 'rotate_outputs', to: true }]
        }
      ]
    if (desired.fields.zone !== undefined && desired.fields.zone !== observed.fields.zone)
      return [
        {
          ...base,
          kind: 'replace' as const,
          reason: 'Replace the key in another zone.',
          changes: [{ field: 'zone', from: observed.fields.zone, to: desired.fields.zone }]
        }
      ]
    return []
  },
  apply: async (_c, op, desired) => {
    if (op.kind === 'replace') {
      keys.delete(op.externalId as string)
      const id = `key-new-${++keyN}`
      keys.set(id, { zone: String(desired?.fields.zone), version: 1 })
      return { ok: true, externalId: id, observed: keyObserved(id), outputs: { private_key: 'k1' } }
    }
    const id = op.externalId as string
    const k = keys.get(id)
    if (k) k.version++
    return { ok: true, externalId: id, observed: keyObserved(id), outputs: { private_key: 'k2' } }
  }
}

// ── Fixtures ──

let appId: number
let devEnv: number
let prodEnv: number
let connId: number
let writerConn: number
let expoConn: number
let n = 0

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  const [a] = await db('nivaro_hub_apps').insert({ key: 'shop', name: 'Shop' })
  appId = Number(a)
  const [d] = await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'dev',
    position: 0,
    base_url: 'https://dev.example.com',
    hub_token: 'sealed-dev',
    production: false
  })
  devEnv = Number(d)
  const [p] = await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'production',
    position: 1,
    base_url: 'https://prod.example.com',
    hub_token: 'sealed-prod',
    production: true
  })
  prodEnv = Number(p)
  await db('nivaro_hub_app_owners').insert({ app_id: appId, user_id: OWNER.id })
  connId = (
    await store.createConnection({ provider: 'fake', name: 'Fake', config: {}, secrets: {} })
  ).id
  writerConn = (
    await store.createConnection({ provider: 'fakew', name: 'Writer', config: {}, secrets: {} })
  ).id
  expoConn = (
    await store.createConnection({ provider: 'expo', name: 'Expo', config: {}, secrets: {} })
  ).id
  await store.setAppAllowedConnections(appId, [connId, writerConn])
})

afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  registry.resetProvidersForTest()
  registry.registerProvider(fakeAdapter)
  registry.registerProvider(writer)
  keys.clear()
  locks.resetMemoryResourceLocksForTest()
  deps.resetResourceEngineForTest()
  deps.configureResourceEngine({
    lock: () => locks.memoryResourceLock(),
    inline: true,
    notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
  })
  Object.assign(calls, { observe: 0, list: 0, plan: 0, apply: 0, findOwn: 0 })
  vi.mocked(logActivity).mockClear()
  for (const t of [
    'nivaro_hub_resources',
    'nivaro_hub_resource_changes',
    'nivaro_hub_resource_outputs',
    'nivaro_hub_resource_bindings',
    'nivaro_hub_notify_routes',
    'nivaro_hub_domain_checks',
    'nivaro_hub_db_servers',
    'nivaro_hub_components',
    'nivaro_hub_drivers',
    'nivaro_hub_targets',
    'nivaro_hub_location_builds',
    'nivaro_hub_freezes'
  ])
    await db(t).del()
})

async function row(
  o: {
    name?: string
    adopted?: boolean
    scope?: 'app' | 'shared'
    env?: number | null
    type?: string
    refs?: Array<{ field: string; resourceId: number }>
  } = {}
) {
  const scope = o.scope ?? 'app'
  const name = o.name ?? `box-${++n}`
  return store.insertResource({
    connection_id: connId,
    provider: 'fake',
    type: o.type ?? (scope === 'shared' ? 'fake.net' : 'fake.box'),
    external_id: `ext-${name}`,
    name,
    scope,
    app_id: scope === 'app' ? appId : null,
    environment_id: scope === 'app' ? (o.env === undefined ? devEnv : o.env) : null,
    desired: { name },
    observed: { type: 'fake.box', externalId: `ext-${name}`, name, fields: { name }, tags: {} },
    refs: o.refs ?? [],
    adopted: o.adopted ?? true
  })
}

const appReq = (ops: PlanRequest['ops'], env = devEnv): PlanRequest => ({
  connectionId: connId,
  scope: 'app',
  appId,
  environmentId: env,
  ops
})
const sharedReq = (ops: PlanRequest['ops']): PlanRequest => ({
  connectionId: connId,
  scope: 'shared',
  ops
})

const codeOf = async (p: Promise<unknown>) =>
  (
    (await p.then(
      () => null,
      (e: unknown) => e
    )) as { code?: string } | null
  )?.code ?? null

async function build(status: LocationStatus, made: Record<string, unknown>): Promise<number> {
  return insertLocationBuild({
    key: `loc-${status}-${++n}`,
    connection_id: connId,
    kind: 'build',
    driver_id: null,
    status,
    plan: {},
    plan_hash: 'h'.repeat(64),
    made: { resources: {}, adopted: [], change_ids: {}, ...made } as never,
    steps: [],
    created_by: null
  })
}

describe('plan', () => {
  it('plans one engine op that says nothing changes at the provider, with no provider call', async () => {
    const r = await row({ name: 'legacy-box' })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    expect(p.status).toBe('planned')
    expect(p.ops).toHaveLength(1)
    expect(p.ops[0]).toMatchObject({
      kind: 'noop',
      action: 'unadopt',
      resourceId: r.id,
      externalId: 'ext-legacy-box',
      changes: [],
      risk: []
    })
    expect(p.ops[0].reason).toContain('Stop managing Box legacy-box')
    expect(p.ops[0].reason).toContain('Nothing changes at the provider')
    expect(p.ops[0].reason).toContain('no longer watch, cost-track or change it')
    expect(p.blockers).toEqual([])
    expect(p.needsConfirm).toBeNull()
    expect(p.needsApproval).toBe(false)
    expect(providerCalls()).toBe(0)
  })

  it('refuses fields, a missing row and an unadopt beside a write', async () => {
    const r = await row()
    expect(
      await codeOf(
        engine.planResourceChange(
          appReq([{ action: 'unadopt', resourceId: r.id, fields: { name: 'x' } }]),
          ADMIN
        )
      )
    ).toBe('INVALID_FIELDS')
    expect(
      await codeOf(
        engine.planResourceChange(appReq([{ action: 'unadopt', resourceId: 99999 }]), ADMIN)
      )
    ).toBe('NOT_FOUND')
    const other = await row()
    expect(
      await codeOf(
        engine.planResourceChange(
          appReq([
            { action: 'unadopt', resourceId: r.id },
            { action: 'delete', resourceId: other.id }
          ]),
          ADMIN
        )
      )
    ).toBe('INVALID_FIELDS')
    expect(providerCalls()).toBe(0)
  })

  it('STALE_PLAN when the row changed since the plan', async () => {
    const r = await row({ name: 'renamed-later' })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    await store.updateResource(r.id, { name: 'renamed-now' })
    expect(
      await codeOf(engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN))
    ).toBe('STALE_PLAN')
    expect((await store.readChange(p.changeId))?.status).toBe('stale')
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
  })
})

describe('run', () => {
  it('forgets the row, its outputs, bindings and watch; audits; never calls the provider', async () => {
    const r = await row({ name: 'adopted-box' })
    await store.updateResource(r.id, { drift: true })
    await db('nivaro_hub_resource_outputs').insert({
      resource_id: r.id,
      key: 'dsn',
      value: 'sealed',
      fingerprint: 'f'.repeat(32)
    })
    await db('nivaro_hub_domain_checks').insert({
      resource_id: r.id,
      connection_id: connId,
      domain: 'example.com',
      state: 'ok'
    })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    const out = await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
    expect(out.status).toBe('applied')
    const after = await store.readResource(r.id)
    expect(after?.deleted_at).not.toBeNull()
    expect(after?.drift).toBe(false)
    // Still the provider's: the row keeps its id and what was last seen (history).
    expect(after?.external_id).toBe('ext-adopted-box')
    expect(await db('nivaro_hub_resource_outputs').where({ resource_id: r.id })).toHaveLength(0)
    expect(await db('nivaro_hub_domain_checks').where({ resource_id: r.id })).toHaveLength(0)
    expect(await store.listResources({ connectionId: connId })).toEqual([])
    const change = await store.readChange(p.changeId)
    expect(change?.steps[0]).toMatchObject({
      status: 'done',
      resourceId: r.id,
      result: { ok: true, answer: { forgotten: true } }
    })
    expect(change?.steps[0].beforeDesired).toEqual({ name: 'adopted-box' })
    expect(providerCalls()).toBe(0)
    const actions = vi
      .mocked(logActivity)
      .mock.calls.map((c) => (c[0] as { action: string }).action)
    expect(actions).toEqual(
      expect.arrayContaining([
        'hub-resource-change-start',
        'hub-resource-unadopt',
        'hub-resource-change-end'
      ])
    )
    // The Hub may adopt it again later: nothing else manages that id now.
    expect(await store.listResources({ externalId: 'ext-adopted-box' })).toEqual([])
  })

  it('judges the blockers again when the run begins (a binding made after the start)', async () => {
    const r = await row({ name: 'raced' })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    // The start's own audit row is written after the re-plan and before the run: bind it there.
    vi.mocked(logActivity).mockImplementation(async (entry) => {
      if ((entry as { action: string }).action === 'hub-resource-change-start')
        await db('nivaro_hub_resource_bindings').insert({
          resource_id: r.id,
          output_key: 'dsn',
          environment_id: devEnv,
          target: 'app_setting',
          target_key: 'db_url'
        })
      return 1
    })
    try {
      const out = await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
      expect(out.status).toBe('failed')
    } finally {
      vi.mocked(logActivity).mockImplementation(async () => 1)
    }
    const change = await store.readChange(p.changeId)
    expect(change?.error_code).toBe('IN_USE')
    expect(change?.steps[0]?.error).toMatchObject({ code: 'IN_USE', retryable: false })
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
    expect(await db('nivaro_hub_resource_bindings').where({ resource_id: r.id })).toHaveLength(1)
    expect(providerCalls()).toBe(0)
  })

  it('is not undone (nothing happened at the provider)', async () => {
    const r = await row()
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
    expect(await codeOf(engine.undoResourceChange(p.changeId, ADMIN))).toBe('NOT_REVERSIBLE')
  })
})

describe('refusals', () => {
  it('NOT_ADOPTED: a row the Hub made is a delete, never an unadopt', async () => {
    const r = await row({ adopted: false, name: 'hub-made' })
    const e = (await engine
      .planResourceChange(appReq([{ action: 'unadopt', resourceId: r.id }]), ADMIN)
      .catch((x: unknown) => x)) as { code: string; status: number; message: string }
    expect(e.code).toBe('NOT_ADOPTED')
    expect(e.status).toBe(409)
    expect(e.message).toContain('Delete it instead')
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
    expect(providerCalls()).toBe(0)
  })

  it('HAS_DEPENDENTS names the rows that point at it; unadopting them together is fine', async () => {
    const parent = await row({ name: 'parent-box' })
    const child = await row({
      name: 'child-box',
      refs: [{ field: 'parent', resourceId: parent.id }]
    })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: parent.id }]),
      ADMIN
    )
    expect(p.blockers).toEqual([
      expect.objectContaining({
        code: 'HAS_DEPENDENTS',
        message: expect.stringContaining('child-box (Box)')
      })
    ])
    expect(
      await codeOf(engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN))
    ).toBe('HAS_DEPENDENTS')
    expect((await store.readResource(parent.id))?.deleted_at).toBeNull()

    // A dependent that has gone away does not count; both together are fine too.
    const both = await engine.planResourceChange(
      appReq([
        { action: 'unadopt', resourceId: parent.id },
        { action: 'unadopt', resourceId: child.id }
      ]),
      ADMIN
    )
    expect(both.blockers).toEqual([])
    // Children first.
    expect(both.ops.map((o) => o.resourceId)).toEqual([child.id, parent.id])
    const out = await engine.startResourceChange(both.changeId, { planHash: both.planHash }, ADMIN)
    expect(out.status).toBe('applied')
    expect(await store.listResources({ connectionId: connId })).toEqual([])
    expect(providerCalls()).toBe(0)
  })

  it('a dependent that appears after the plan stops the start', async () => {
    const parent = await row({ name: 'late-parent' })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: parent.id }]),
      ADMIN
    )
    expect(p.blockers).toEqual([])
    await row({ name: 'late-child', refs: [{ field: 'parent', resourceId: parent.id }] })
    expect(
      await codeOf(engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN))
    ).toBe('HAS_DEPENDENTS')
    expect((await store.readResource(parent.id))?.deleted_at).toBeNull()
  })

  it('IN_USE: a binding, a database server, a component, a notify route, a driver zone', async () => {
    const plan = async (id: number) =>
      engine.planResourceChange(appReq([{ action: 'unadopt', resourceId: id }]), ADMIN)

    const bound = await row({ name: 'bound' })
    await db('nivaro_hub_resource_bindings').insert({
      resource_id: bound.id,
      output_key: 'dsn',
      environment_id: devEnv,
      target: 'stack_secret',
      target_key: 'DATABASE_URL'
    })
    const a = await plan(bound.id)
    expect(a.blockers).toEqual([
      { code: 'IN_USE', message: expect.stringContaining('the binding DATABASE_URL on dev') }
    ])
    expect(
      await codeOf(engine.startResourceChange(a.changeId, { planHash: a.planHash }, ADMIN))
    ).toBe('IN_USE')

    const server = await row({ name: 'server' })
    await db('nivaro_hub_db_servers').insert({
      name: 'main-db',
      engine: 'postgres',
      host: 'db.example.com',
      resource_id: server.id
    })
    expect((await plan(server.id)).blockers[0]?.message).toContain('the database server main-db')

    const routed = await row({ name: 'routed' })
    await db('nivaro_hub_notify_routes').insert({ name: 'ops alerts', resource_id: routed.id })
    expect((await plan(routed.id)).blockers[0]?.message).toContain('the notify route ops alerts')

    const deployed = await row({ name: 'deployed' })
    await db('nivaro_hub_components').insert({
      placement_id: 1,
      position: 0,
      name: 'api',
      kind: 'github_actions',
      driver_id: 1,
      resource_id: deployed.id
    })
    expect((await plan(deployed.id)).blockers[0]?.message).toContain('the deploy component api')

    const zone = await row({ name: 'zone', scope: 'shared' })
    await db('nivaro_hub_drivers').insert({
      kind: 'docker',
      name: 'edge-1',
      config: JSON.stringify({ dns_mode: 'route53', dns_zone_resource_id: zone.id })
    })
    const z = await engine.planResourceChange(
      sharedReq([{ action: 'unadopt', resourceId: zone.id }]),
      ADMIN
    )
    expect(z.blockers).toEqual([
      { code: 'IN_USE', message: expect.stringContaining('the deploy location edge-1') }
    ])
    expect(providerCalls()).toBe(0)
  })

  it('LOCATION_USES_IT: a deploy location build that is not removed lists it', async () => {
    const net = await row({ name: 'vpc-main', scope: 'shared' })
    await build('ready', { adopted: [net.id], resources: { vpc: net.id } })
    const p = await engine.planResourceChange(
      sharedReq([{ action: 'unadopt', resourceId: net.id }]),
      ADMIN
    )
    expect(p.blockers).toEqual([
      {
        code: 'LOCATION_USES_IT',
        message: expect.stringMatching(
          /Network vpc-main is part of the deploy location loc-ready-\d+/
        )
      }
    ])
    expect(
      await codeOf(engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN))
    ).toBe('LOCATION_USES_IT')
    // A build that is still running, or a resource it only had pending, counts too.
    await db('nivaro_hub_location_builds').del()
    const pending = await row({ name: 'pending-part', scope: 'shared' })
    await build('running', { pending: { machine: pending.id } })
    expect(
      (
        await engine.planResourceChange(
          sharedReq([{ action: 'unadopt', resourceId: pending.id }]),
          ADMIN
        )
      ).blockers[0]?.code
    ).toBe('LOCATION_USES_IT')

    // Once the location is removed, its adopted parts may be let go.
    await db('nivaro_hub_location_builds').del()
    await build('removed', { adopted: [net.id] })
    const free = await engine.planResourceChange(
      sharedReq([{ action: 'unadopt', resourceId: net.id }]),
      ADMIN
    )
    expect(free.blockers).toEqual([])
    const out = await engine.startResourceChange(free.changeId, { planHash: free.planHash }, ADMIN)
    expect(out.status).toBe('applied')
    expect((await store.readResource(net.id))?.deleted_at).not.toBeNull()
    expect(providerCalls()).toBe(0)
  })
})

describe('who may', () => {
  it('an owner unadopts their own app row; a stranger may not', async () => {
    const r = await row({ name: 'owners-box' })
    expect(
      await codeOf(
        engine.planResourceChange(appReq([{ action: 'unadopt', resourceId: r.id }]), STRANGER)
      )
    ).toBe('ADMIN_ONLY')
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      OWNER
    )
    const out = await engine.startResourceChange(p.changeId, { planHash: p.planHash }, OWNER)
    expect(out.status).toBe('applied')
  })

  it('a shared row is admin only', async () => {
    const net = await row({ name: 'shared-net', scope: 'shared' })
    expect(
      await codeOf(
        engine.planResourceChange(sharedReq([{ action: 'unadopt', resourceId: net.id }]), OWNER)
      )
    ).toBe('SHARED_ADMIN_ONLY')
  })

  it('production follows the production owner rule; a connection not allowed is refused', async () => {
    const prod = await row({ name: 'prod-box', env: prodEnv })
    expect(
      await codeOf(
        engine.planResourceChange(
          appReq([{ action: 'unadopt', resourceId: prod.id }], prodEnv),
          OWNER
        )
      )
    ).toBe('PRODUCTION_ADMIN_ONLY')
    await store.setAppAllowedConnections(appId, [])
    try {
      const r = await row()
      expect(
        await codeOf(
          engine.planResourceChange(appReq([{ action: 'unadopt', resourceId: r.id }]), OWNER)
        )
      ).toBe('CONNECTION_NOT_ALLOWED')
    } finally {
      await store.setAppAllowedConnections(appId, [connId])
    }
  })

  it('an agent plans, a person starts', async () => {
    const r = await row()
    const p = await engine.planResourceChange(appReq([{ action: 'unadopt', resourceId: r.id }]), {
      ...ADMIN,
      via: 'mcp'
    })
    expect(
      await codeOf(
        engine.startResourceChange(p.changeId, { planHash: p.planHash }, { ...ADMIN, via: 'mcp' })
      )
    ).toBe('HUB_WRITE_NOT_FOR_AGENTS')
    expect((await store.readResource(r.id))?.deleted_at).toBeNull()
  })

  it('a freeze stops it like any change', async () => {
    const r = await row()
    await db('nivaro_hub_freezes').insert({
      app_id: appId,
      name: 'Quiet week',
      recurrence: 'none',
      starts_at: new Date(Date.now() - 3600_000),
      ends_at: new Date(Date.now() + 3600_000)
    })
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    expect(p.gates.find((g) => g.code === 'FROZEN')?.passed).toBe(false)
    expect(
      await codeOf(engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN))
    ).toBe('FROZEN')
  })
})

describe('a part the Hub made since it was adopted', () => {
  async function adoptedKey(zone = 'a') {
    const id = `key-old-${++keyN}`
    keys.set(id, { zone, version: 1 })
    return store.insertResource({
      connection_id: writerConn,
      provider: 'fakew',
      type: 'fakew.key',
      external_id: id,
      name: id,
      scope: 'app',
      app_id: appId,
      environment_id: devEnv,
      desired: null,
      observed: keyObserved(id),
      adopted: true
    })
  }
  const writerReq = (ops: PlanRequest['ops']): PlanRequest => ({
    connectionId: writerConn,
    scope: 'app',
    appId,
    environmentId: devEnv,
    ops
  })
  const apply = async (req: PlanRequest) => {
    const p = await engine.planResourceChange(req, ADMIN)
    return engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...(p.needsConfirm ? { confirm: p.needsConfirm } : {}) },
      ADMIN
    )
  }

  it('a replace makes the row the Hub’s own: Stop managing is then refused NOT_ADOPTED', async () => {
    const key = await adoptedKey('a')
    const out = await apply(
      writerReq([{ action: 'update', resourceId: key.id, fields: { zone: 'b' } }])
    )
    expect(out.status).toBe('applied')
    const after = await store.readResource(key.id)
    expect(after?.external_id).toMatch(/^key-new-/)
    expect(after?.adopted).toBe(false)
    expect(
      await codeOf(
        engine.planResourceChange(writerReq([{ action: 'unadopt', resourceId: key.id }]), ADMIN)
      )
    ).toBe('NOT_ADOPTED')
  })

  it('a rotation that mints a new key does too', async () => {
    const key = await adoptedKey()
    const out = await apply(
      writerReq([{ action: 'update', resourceId: key.id, fields: { rotate_outputs: true } }])
    )
    expect(out.status).toBe('applied')
    expect((await store.readResource(key.id))?.adopted).toBe(false)
    expect(
      await codeOf(
        engine.planResourceChange(writerReq([{ action: 'unadopt', resourceId: key.id }]), ADMIN)
      )
    ).toBe('NOT_ADOPTED')
  })

  it('a row replaced before this fix (still marked adopted) is caught by its history', async () => {
    const key = await adoptedKey()
    await store.insertChange({
      connection_id: writerConn,
      app_id: appId,
      environment_id: devEnv,
      scope: 'app',
      status: 'applied',
      plan: {
        ops: [{ kind: 'replace', type: 'fakew.key', resourceId: key.id, externalId: 'x' }]
      } as never,
      plan_hash: 'h',
      steps: [{ index: 0, status: 'done', resourceId: key.id } as never],
      requested_by: ADMIN.id
    })
    const e = (await engine
      .planResourceChange(writerReq([{ action: 'unadopt', resourceId: key.id }]), ADMIN)
      .catch((x: unknown) => x)) as { code: string; message: string }
    expect(e.code).toBe('NOT_ADOPTED')
    expect(e.message).toContain('replaced it with one it made')
    // A change that only adopted it does not count.
    const other = await adoptedKey()
    await store.insertChange({
      connection_id: writerConn,
      app_id: appId,
      environment_id: devEnv,
      scope: 'app',
      status: 'applied',
      plan: {
        ops: [{ kind: 'noop', action: 'adopt', type: 'fakew.key', resourceId: other.id }]
      } as never,
      plan_hash: 'h',
      steps: [{ index: 0, status: 'done', resourceId: other.id } as never],
      requested_by: ADMIN.id
    })
    const ok = await engine.planResourceChange(
      writerReq([{ action: 'unadopt', resourceId: other.id }]),
      ADMIN
    )
    expect(ok.blockers).toEqual([])
  })

  it('a stored once-only output (a key only its maker sees) is caught too', async () => {
    const key = await adoptedKey()
    await db('nivaro_hub_resource_outputs').insert({
      resource_id: key.id,
      key: 'private_key',
      value: 'sealed',
      fingerprint: 'f'.repeat(32)
    })
    expect(
      await codeOf(
        engine.planResourceChange(writerReq([{ action: 'unadopt', resourceId: key.id }]), ADMIN)
      )
    ).toBe('NOT_ADOPTED')
  })

  it('Expo push credentials naming the key by fcm_key_resource_id are dependents', async () => {
    const key = await adoptedKey()
    await store.insertResource({
      connection_id: expoConn,
      provider: 'expo',
      type: 'expo.android_push_credentials',
      external_id: 'cred-1',
      name: 'com.example.field',
      scope: 'app',
      app_id: appId,
      environment_id: devEnv,
      desired: { application_id: 'com.example.field', fcm_key_resource_id: key.id }
    })
    const p = await engine.planResourceChange(
      writerReq([{ action: 'unadopt', resourceId: key.id }]),
      ADMIN
    )
    expect(p.blockers).toEqual([
      {
        code: 'HAS_DEPENDENTS',
        message: expect.stringContaining('com.example.field (Android push credentials)')
      }
    ])
  })
})

describe('bindings and the resource lock', () => {
  it('a binding is not saved while a change holds the resource; after Stop managing it is refused', async () => {
    const { setBindings } = await import('../../../services/hub/providers/engine/bindings.js')
    const r = await row({ name: 'locked' })
    const hold = await locks.holdResourceLocks(locks.memoryResourceLock(), [
      locks.hubResourceLockKey(r.id)
    ])
    const busy = (await setBindings(r, [], ADMIN).catch((e: unknown) => e)) as {
      code: string
      status: number
    }
    expect(busy).toMatchObject({ code: 'RESOURCE_BUSY', status: 409 })
    await hold.release()
    const p = await engine.planResourceChange(
      appReq([{ action: 'unadopt', resourceId: r.id }]),
      ADMIN
    )
    await engine.startResourceChange(p.changeId, { planHash: p.planHash }, ADMIN)
    // The caller still holds the row it read before the forget: it is read again under the lock.
    const gone = (await setBindings(r, [], ADMIN).catch((e: unknown) => e)) as { code: string }
    expect(gone.code).toBe('NOT_FOUND')
  })
})
