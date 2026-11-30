import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// hubx failover (idea 13), end to end against real SQLite rows. The provider side is a fake change
// engine (every write the runs ask for is recorded with its origin; resource rows are made,
// updated and deleted as the engine would), the Hub agents and the app's hub link are fakes that
// record every call in ONE event log, and Apply now is a fake that runs the start hooks — so the
// tests prove what the Hub asks for and IN WHICH ORDER: the primary is fenced before anything is
// promoted or switched, the “primary is gone” path is explicit, a failback re-seeds the old side.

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
  return { db }
})

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/544_hub_databases.js'),
  await import('../../../db/migrations/552_hub_shared_deployments.js'),
  await import('../../../db/migrations/553_hub_moves.js'),
  await import('../../../db/migrations/569_hub_data.js'),
  await import('../../../db/migrations/582_hub_providers.js'),
  await import('../../../db/migrations/583_hub_provider_hooks.js'),
  await import('../../../db/migrations/587_hub_location_builds.js'),
  await import('../../../db/migrations/590_hub_db_held_by_run.js'),
  await import('../../../db/migrations/597_hub_failover.js')
]
const { sealSecret } = await import('../../../services/hub/secrets.js')
const { memoryDataLock, _resetDataLocksForTests } = await import(
  '../../../services/hub/data/lock.js'
)
const { readRun } = await import('../../../services/hub/data/runs.js')
const { hubIdentity } = await import('../../../services/hub/providers/hub-identity.js')
const { copySourceRefusal, judgeOrigin } = await import(
  '../../../services/hub/providers/engine/gates.js'
)
const store = await import('../../../services/hub/providers/store.js')
const { createConnection, insertResource, readResource } = store
const plan = await import('../../../services/hub/failover/plan.js')
const standby = await import('../../../services/hub/failover/standby.js')
const run = await import('../../../services/hub/failover/run.js')
const watch = await import('../../../services/hub/failover/watch.js')
const { readStandby } = await import('../../../services/hub/failover/store.js')

const KEY = 'e'.repeat(64)
const ADMIN = '11111111-1111-4111-8111-111111111111'
const HASH = 'a'.repeat(64)

// ─── the event log + fakes ───────────────────────────────────────────────────

const events: string[] = []
const changes = new Map<number, any>()
let nextChange = 100
const carriedCalls: any[] = []

function obs(type: string, externalId: string, fields: Record<string, unknown>, extra = {}) {
  return { type, externalId, name: externalId, fields, tags: {}, status: 'available', ...extra }
}

async function fakeCarried(o: any) {
  carriedCalls.push({ req: o.req, origin: o.origin })
  if (o.changeId && changes.has(o.changeId)) return { status: 'applied', changeId: o.changeId }
  // The real engine judges the origin before any write: so does the fake.
  await judgeOrigin(o.origin, {
    scope: 'app',
    appId: o.req.appId,
    environmentId: o.req.environmentId,
    actions: o.req.ops.map((x: any) => x.action),
    resourceIds: o.req.ops.map((x: any) => x.resourceId ?? null),
    fieldKeys: o.req.ops.map((x: any) => Object.keys(x.fields ?? {}))
  } as any)
  const id = nextChange++
  await o.onPlanned?.(id)
  const rows: Array<number | null> = []
  for (const op of o.req.ops) {
    const base = {
      connection_id: o.req.connectionId,
      provider: String(op.type ?? 'aws').split('.')[0],
      scope: 'app' as const,
      app_id: o.req.appId ?? null,
      environment_id: o.req.environmentId ?? null
    }
    if (op.action === 'create' && op.type === 'aws.rds_instance') {
      events.push(`create-replica:${op.fields.name}:${op.fields.region}`)
      const r = await insertResource({
        ...base,
        type: 'aws.rds_instance',
        external_id: op.fields.name,
        desired: op.fields,
        observed: obs(
          'aws.rds_instance',
          op.fields.name,
          {
            region: op.fields.region,
            read_replica: true,
            engine: 'postgres',
            instance_class: op.fields.instance_class,
            allocated_storage_gb: op.fields.allocated_storage_gb,
            master_username: op.fields.master_username,
            storage_encrypted: true,
            deletion_protection: true
          },
          // The engine tags every part it makes with this Hub's identity.
          { status: 'creating', tags: { 'nivaro-hub:hub': String(hubIdentity()) } }
        ) as any
      })
      rows.push(r.id)
    } else if (op.action === 'create' && op.type === 'neon.endpoint') {
      events.push('create-neon-replica')
      const r = await insertResource({
        ...base,
        provider: 'neon',
        type: 'neon.endpoint',
        external_id: 'prj-1/ep-ro-1',
        observed: obs('neon.endpoint', 'prj-1/ep-ro-1', { type: 'read_only' }) as any,
        refs: [{ field: 'branch', resourceId: op.fields.branch.resourceId }]
      })
      rows.push(r.id)
    } else if (op.action === 'adopt') {
      events.push(`adopt:${op.type}`)
      const r = await insertResource({
        ...base,
        provider: 'neon',
        type: op.type,
        external_id: op.externalId,
        adopted: true,
        observed: obs(op.type, op.externalId, {}) as any
      })
      rows.push(r.id)
    } else if (op.action === 'update') {
      const r = await readResource(op.resourceId)
      const keys = Object.keys(op.fields)
      events.push(`update:${r?.type}:${keys.join(',')}`)
      const fields = { ...(r?.observed?.fields ?? {}) }
      if (op.fields.read_replica === false) {
        fields.read_replica = false
        fields.endpoint = `${r?.external_id}.promoted.rds.test`
        fields.port = 5432
      }
      if (op.fields.ttl !== undefined) fields.ttl = op.fields.ttl
      if (op.fields.values !== undefined) fields.values = op.fields.values
      await db('nivaro_hub_resources')
        .where({ id: op.resourceId })
        .update({ observed: JSON.stringify({ ...r?.observed, fields }) })
      rows.push(op.resourceId)
    } else if (op.action === 'delete') {
      events.push(`delete:${op.resourceId}`)
      await db('nivaro_hub_resources')
        .where({ id: op.resourceId })
        .update({ deleted_at: new Date() })
      rows.push(op.resourceId)
    } else rows.push(op.resourceId ?? null)
  }
  changes.set(id, {
    id,
    status: 'applied',
    plan: { ops: o.req.ops, resourceIds: rows },
    steps: rows.map((r, index) => ({ index, resourceId: r }))
  })
  return { status: 'applied', changeId: id }
}

/** Which agents answer (by driver id). */
const down = new Set<number>()
const stacks = new Map<string, { replicas: number[]; hostnames: string[] }>()
const agent = {
  async agentHealth(d: any) {
    if (down.has(d.id))
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'AGENT_UNREACHABLE' })
    return {} as any
  },
  async agentStack(d: any, name: string) {
    if (down.has(d.id))
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'AGENT_UNREACHABLE' })
    return stacks.has(`${d.id}/${name}`) ? { state: 'converged' } : null
  },
  async agentApply(d: any, name: string, spec: any) {
    if (down.has(d.id))
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'AGENT_UNREACHABLE' })
    events.push(`apply-idle:${d.id}/${name}`)
    stacks.set(`${d.id}/${name}`, {
      replicas: spec.roles.map((r: any) => r.replicas),
      hostnames: spec.hostnames
    })
    return { spec_hash: HASH }
  },
  async agentRemove(d: any, name: string) {
    if (down.has(d.id))
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'AGENT_UNREACHABLE' })
    events.push(`stop:${d.id}/${name}`)
    stacks.delete(`${d.id}/${name}`)
    return {}
  }
}

const appDown = new Set<number>()
const channel = async (envId: number) => ({
  kind: 'dedicated' as const,
  tenantId: null,
  shared: null,
  async call(_m: string, sub: string, body?: any) {
    if (appDown.has(envId)) throw new Error('fetch failed')
    if (sub === 'maintenance') events.push(`maintenance:${body?.on ? 'on' : 'off'}`)
    return { ok: true }
  },
  async version() {
    return '0.3.230'
  }
})

let applySeen: Array<{ placement: unknown; db_ref: unknown }> = []
async function fakeApply(envId: number, req: any) {
  events.push('apply-now')
  await req.hooks.onLocked?.()
  const e = (await db('nivaro_hub_environments').where({ id: envId }).first()) as any
  applySeen.push({ placement: e.placement_id, db_ref: e.db_ref })
  await req.hooks.onEnd?.(true, 77)
  return { deployId: 77 }
}

let lags: Array<number | null> = []
const deps = (over: Record<string, unknown> = {}): any => ({
  background: false,
  lock: memoryDataLock,
  gate: async () => ({
    refresh_enabled: false,
    drill_enabled: false,
    rehearsal_enabled: false,
    restore_enabled: false,
    failover_enabled: true
  }),
  sleep: async () => {},
  carried: fakeCarried,
  readChange: async (id: number) => changes.get(id) ?? null,
  actorFor: async (id: string | null) =>
    id ? { id, isAdmin: true, via: 'session' as const } : null,
  openOutput: async (_row: number, e: { key: string }) =>
    e.key === 'password' ? 'n3w-pass' : null,
  rereadOutputs: async () => {},
  apply: fakeApply,
  waitDeploy: async () => 'success',
  checkCopy: async () => {},
  openRecord: async (id: number) => ({
    engine: 'pg' as const,
    host: `host-${id}`,
    port: 5432,
    database: 'shop',
    user: 'shop_app',
    password: 'old-pass',
    ssl_mode: 'require' as const,
    trust_server_cert: false
  }),
  observe: async (row: number) => {
    const r = await readResource(row)
    if (r?.type === 'aws.rds_instance' && r.observed?.status === 'creating')
      await db('nivaro_hub_resources')
        .where({ id: row })
        .update({ observed: JSON.stringify({ ...r.observed, status: 'available' }) })
  },
  estimate: async () => ({ monthlyCents: 4200, currency: 'USD' }),
  agent,
  channel,
  prepare: async (_envId: number, want: any) => ({
    driver: {
      id: want.driverId,
      kind: 'docker',
      name: `driver-${want.driverId}`,
      config: {},
      secret: null
    },
    spec: {
      owner: { app: 'shop' },
      environment: 'x',
      image: 'nodeworks/nivaro@sha256:x',
      roles: [{ role: 'all', replicas: 2 }],
      env: {},
      secrets: {},
      hostnames: ['staging.shop.test'],
      redis: 'bundled',
      extensions: {}
    },
    pullAuth: null
  }),
  deployed: async () => ({
    version: '0.3.230',
    image: 'nodeworks/nivaro@sha256:x',
    extensions: {}
  }),
  lag: async () => (lags.length ? (lags.shift() as number | null) : 0),
  smoke: async () => 'passed' as const,
  reachable: async (side: any) =>
    side.driver && !down.has(side.driver.id)
      ? { ok: true, why: null }
      : { ok: false, why: 'its agent does not answer' },
  ...over
})

// ─── seed ────────────────────────────────────────────────────────────────────

let aws: number
let neon: number
let rdsRow: number
let subnetB: number
let sgB: number
let subnetA: number
let sgA: number
let recordRow: number
let branchRow: number
let roleRow: number
let qaRdsRow: number

const DRIVER_A = 1
const DRIVER_B = 2
const STG = 31 // staging on its own RDS instance (us-east-1)
const PROD = 32 // production on a Neon branch
const QA = 33 // qa: the “primary is gone” path

const dockerConfig = (edge: string) =>
  JSON.stringify({
    agent_url: 'https://agent.test:8443',
    dns_mode: 'manual',
    wildcard_domain: null,
    edge_target: edge
  })

let prevKey: string | undefined
beforeAll(async () => {
  prevKey = process.env.ENCRYPTION_KEY
  process.env.ENCRYPTION_KEY = KEY
  for (const m of migrations) await m.up(db)
  if (!(await db.schema.hasTable('nivaro_users')))
    await db.schema.createTable('nivaro_users', (t) => {
      t.string('id').primary()
      t.string('status')
      t.string('role')
    })
  await db('nivaro_hub_apps').insert({ id: 2, key: 'shop', name: 'Shop' })
  await db('nivaro_hub_drivers').insert([
    { id: DRIVER_A, kind: 'docker', name: 'loc-a', config: dockerConfig('198.51.100.10') },
    { id: DRIVER_B, kind: 'docker', name: 'loc-b', config: dockerConfig('203.0.113.20') }
  ])
  aws = (await createConnection({ provider: 'aws', name: 'aws', config: {}, secrets: {} })).id
  neon = (await createConnection({ provider: 'neon', name: 'neon', config: {}, secrets: {} })).id
  const res = async (o: Record<string, unknown>) => (await insertResource(o as any)).id
  subnetA = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.rds_subnet_group',
    external_id: 'loc-a-rds',
    scope: 'shared',
    observed: obs('aws.rds_subnet_group', 'loc-a-rds', {})
  })
  sgA = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.security_group',
    external_id: 'sg-a',
    scope: 'shared',
    observed: obs('aws.security_group', 'sg-a', {})
  })
  subnetB = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.rds_subnet_group',
    external_id: 'loc-b-rds',
    scope: 'shared',
    observed: obs('aws.rds_subnet_group', 'loc-b-rds', {})
  })
  sgB = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.security_group',
    external_id: 'sg-b',
    scope: 'shared',
    observed: obs('aws.security_group', 'sg-b', {})
  })
  for (const [id, driver, region, subnet, sg] of [
    [501, DRIVER_A, 'us-east-1', subnetA, sgA],
    [502, DRIVER_B, 'eu-west-1', subnetB, sgB]
  ] as const)
    await db('nivaro_hub_location_builds').insert({
      id,
      key: `loc-${driver}`,
      connection_id: aws,
      kind: 'build',
      driver_id: driver,
      status: 'ready',
      plan: JSON.stringify({ input: { region } }),
      plan_hash: 'x',
      made: JSON.stringify({
        resources: { rds_subnet_group: subnet, db_sg: sg },
        adopted: [],
        change_ids: {}
      }),
      steps: '[]'
    })
  rdsRow = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.rds_instance',
    external_id: 'shop-stg-db',
    scope: 'app',
    app_id: 2,
    environment_id: STG,
    observed: {
      ...obs('aws.rds_instance', 'shop-stg-db', {
        region: 'us-east-1',
        engine: 'postgres',
        instance_class: 'db.t4g.micro',
        allocated_storage_gb: 20,
        master_username: 'nivaro',
        backup_retention_days: 7,
        deletion_protection: true,
        storage_encrypted: true,
        read_replica: false,
        endpoint: 'shop-stg-db.rds.test',
        port: 5432
      }),
      tags: { 'nivaro-hub:hub': String(hubIdentity()), 'nivaro-hub:app': 'shop' }
    }
  })
  const qaRds = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.rds_instance',
    external_id: 'shop-qa-db',
    scope: 'app',
    app_id: 2,
    environment_id: QA,
    observed: {
      ...obs('aws.rds_instance', 'shop-qa-db', {
        region: 'us-east-1',
        engine: 'postgres',
        instance_class: 'db.t4g.micro',
        allocated_storage_gb: 20,
        master_username: 'nivaro',
        storage_encrypted: true,
        read_replica: false
      }),
      tags: { 'nivaro-hub:hub': String(hubIdentity()), 'nivaro-hub:app': 'shop' }
    }
  })
  qaRdsRow = qaRds
  recordRow = await res({
    connection_id: aws,
    provider: 'aws',
    type: 'aws.route53_record',
    external_id: 'Z1|staging.shop.test|A',
    scope: 'app',
    app_id: 2,
    environment_id: STG,
    observed: obs('aws.route53_record', 'Z1|staging.shop.test|A', {
      name: 'staging.shop.test',
      record_type: 'A',
      ttl: 300,
      values: ['198.51.100.10']
    })
  })
  const project = await res({
    connection_id: neon,
    provider: 'neon',
    type: 'neon.project',
    external_id: 'prj-1',
    scope: 'app',
    app_id: 2,
    observed: obs('neon.project', 'prj-1', { name: 'shop' })
  })
  for (const [env] of [[PROD], [QA]] as const) void env
  branchRow = await res({
    connection_id: neon,
    provider: 'neon',
    type: 'neon.branch',
    external_id: 'prj-1/br-prod',
    scope: 'app',
    app_id: 2,
    environment_id: PROD,
    observed: obs('neon.branch', 'prj-1/br-prod', { name: 'production', default: true }),
    refs: [{ field: 'project', resourceId: project }]
  })
  roleRow = await res({
    connection_id: neon,
    provider: 'neon',
    type: 'neon.role',
    external_id: 'prj-1/br-prod/shop_app',
    scope: 'app',
    app_id: 2,
    environment_id: PROD,
    observed: obs('neon.role', 'prj-1/br-prod/shop_app', { name: 'shop_app' })
  })
  await db('nivaro_hub_db_servers').insert([
    {
      id: 10,
      name: 'rds-stg',
      engine: 'pg',
      host: 'shop-stg-db.rds.test',
      provision_mode: 'automatic',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: rdsRow,
      admin_secret: sealSecret(JSON.stringify({ user: 'nivaro', password: 'm4ster' }))
    },
    {
      id: 11,
      name: 'neon-prod',
      engine: 'pg',
      host: 'ep-prod.neon.test',
      provision_mode: 'manual',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: branchRow
    },
    {
      id: 12,
      name: 'rds-qa',
      engine: 'pg',
      host: 'shop-qa-db.rds.test',
      provision_mode: 'manual',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: qaRdsRow
    }
  ])
  await db('nivaro_hub_databases').insert([
    {
      id: 10,
      server_id: 10,
      engine: 'pg',
      host: 'shop-stg-db.rds.test',
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    },
    {
      id: 11,
      server_id: 11,
      engine: 'pg',
      host: 'ep-prod.neon.test',
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    },
    {
      id: 12,
      server_id: 12,
      engine: 'pg',
      host: 'shop-qa-db.rds.test',
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    }
  ])
})

afterAll(async () => {
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
  await db.destroy()
})

/** Every story starts from the same shape: primaries on loc-a, no standby, agents up. */
async function reset() {
  _resetDataLocksForTests()
  events.length = 0
  carriedCalls.length = 0
  applySeen = []
  lags = []
  down.clear()
  appDown.clear()
  stacks.clear()
  await db('nivaro_hub_standbys').del()
  await db('nivaro_hub_data_runs').update({ status: 'done' })
  await db('nivaro_hub_environments').del()
  await db('nivaro_hub_placements').del()
  await db('nivaro_hub_placements').insert([
    {
      id: 101,
      kind: 'dedicated',
      driver_id: DRIVER_A,
      target: JSON.stringify({ stack: 'shop-staging' })
    },
    {
      id: 102,
      kind: 'dedicated',
      driver_id: DRIVER_A,
      target: JSON.stringify({ stack: 'shop-production' })
    },
    {
      id: 103,
      kind: 'dedicated',
      driver_id: DRIVER_A,
      target: JSON.stringify({ stack: 'shop-qa' })
    }
  ])
  for (const [id, key, position, placement, ref] of [
    [STG, 'staging', 2, 101, 10],
    [PROD, 'production', 3, 102, 11],
    [QA, 'qa', 1, 103, 12]
  ] as const)
    await db('nivaro_hub_environments').insert({
      id,
      app_id: 2,
      key,
      position,
      status: 'active',
      base_url: `https://${key}.shop.test`,
      hostnames: JSON.stringify([`${key}.shop.test`]),
      placement_id: placement,
      db_ref: `hub-db:${ref}`
    })
  for (const s of ['shop-staging', 'shop-production', 'shop-qa'])
    stacks.set(`${DRIVER_A}/${s}`, { replicas: [2], hostnames: [] })
  await db('nivaro_hub_resources').where({ id: rdsRow }).update({ deleted_at: null })
}

async function setUpStandby(envId: number, over: Record<string, unknown> = {}) {
  const p = await plan.planStandby(envId, { driver_id: DRIVER_B, ...over }, deps())
  expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
  const runId = await standby.startStandby(
    envId,
    { driver_id: DRIVER_B, ...over, plan_hash: p.plan_hash, confirm: p.confirm },
    ADMIN,
    deps()
  )
  const r = await readRun(runId)
  expect(r?.status, JSON.stringify(r?.steps)).toBe('done')
  return runId
}

const idx = (e: string) => events.findIndex((x) => x.startsWith(e))

// ─── pure ────────────────────────────────────────────────────────────────────

describe('pure helpers', () => {
  it('replica identifiers follow the RDS rules', () => {
    expect(plan.replicaIdentifier('shop-db', 7)).toBe('shop-db-sb7')
    expect(plan.replicaIdentifier('shop-db-sb7', 9)).toBe('shop-db-sb9')
    expect(plan.replicaIdentifier('9lives', 1)).toBe('r9lives-sb1')
    expect(plan.replicaIdentifier('a'.repeat(80), 12).length).toBeLessThanOrEqual(63)
  })
  it('a drill is due once per period after the cadence', () => {
    const base: any = {
      status: 'ready',
      drill_every_days: 30,
      last_drill_at: '2026-10-01T00:00:00Z',
      created_at: '2026-09-01T00:00:00Z',
      drill_reminded_at: null
    }
    const now = Date.parse('2026-11-30T00:00:00Z')
    expect(watch.drillDue(base, now)).toBe(true)
    expect(watch.drillDue({ ...base, drill_reminded_at: '2026-11-29T00:00:00Z' }, now)).toBe(false)
    expect(watch.drillDue({ ...base, last_drill_at: '2026-11-15T00:00:00Z' }, now)).toBe(false)
    expect(watch.drillDue({ ...base, drill_every_days: null }, now)).toBe(false)
    expect(watch.drillDue({ ...base, status: 'failed_over' }, now)).toBe(false)
  })
})

// ─── the change engine’s gates ───────────────────────────────────────────────

describe('change engine: what a failover run may touch', () => {
  beforeEach(reset)
  it('updates only resources it made or Hub code listed in touch; never deletes a touched one', async () => {
    const [id] = (await db('nivaro_hub_data_runs').insert({
      kind: 'failover',
      environment_id: STG,
      status: 'running',
      steps: '[]',
      started_via: 'person',
      artifact: JSON.stringify({ touch: { resources: [recordRow] } })
    })) as number[]
    const judge = (c: Record<string, unknown>) =>
      judgeOrigin({ kind: 'data', runId: id }, {
        scope: 'app',
        appId: 2,
        environmentId: STG,
        actions: ['update'],
        ...c
      } as any)
    await expect(judge({ resourceIds: [recordRow] })).resolves.toBeUndefined()
    await expect(judge({ resourceIds: [rdsRow] })).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(judge({ actions: ['delete'], resourceIds: [recordRow] })).rejects.toMatchObject({
      code: 'ORIGIN_INVALID'
    })
  })
  it('a replica copies only this environment’s own instance', async () => {
    const rows = new Map((await store.listResources({})).map((r) => [r.id, r] as const))
    const peers = await store.listResources({ type: 'aws.rds_instance' })
    const ask = (envId: number) =>
      copySourceRefusal({
        type: 'aws.rds_instance',
        fields: { replica_of: { resourceId: rdsRow }, region: 'us-east-1' },
        rowsById: rows,
        peers,
        appId: 2,
        envId,
        origin: null
      })
    expect(await ask(STG)).toBeNull()
    expect((await ask(PROD))?.field).toBe('replica_of')
    // The source region is the judged row's: another one, or none for a cross-region copy, is refused.
    const askRegion = (fields: Record<string, unknown>) =>
      copySourceRefusal({
        type: 'aws.rds_instance',
        fields: { replica_of: { resourceId: rdsRow }, ...fields },
        rowsById: rows,
        peers,
        appId: 2,
        envId: STG,
        origin: null
      })
    expect(await askRegion({ region: 'eu-west-1', replica_source_region: 'us-east-1' })).toBeNull()
    expect(await askRegion({ region: 'us-east-1' })).toBeNull()
    expect(
      (await askRegion({ region: 'eu-west-1', replica_source_region: 'ap-south-1' }))?.message
    ).toMatch(/must be us-east-1/)
    expect((await askRegion({ region: 'eu-west-1' }))?.field).toBe('replica_source_region')
  })
})

// ─── standby ─────────────────────────────────────────────────────────────────

describe('standby: plan', () => {
  beforeEach(reset)
  it('RDS across regions: a replica in the standby location’s network, cost, short TTL', async () => {
    const p = await plan.planStandby(STG, { driver_id: DRIVER_B }, deps())
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    expect(p.database).toMatchObject({
      kind: 'rds_replica',
      source_row: rdsRow,
      cross_region: true,
      encrypted: true
    })
    expect(p.standby).toMatchObject({
      driver_id: DRIVER_B,
      region: 'eu-west-1',
      stack: 'shop-staging'
    })
    expect(p.cost.monthly_cents).toBe(4200)
    expect(p.cost.text).toMatch(/per GB copied between regions/)
    expect(p.names.lower_ttl_to).toBe(60)
    expect(p.changes.join(' ')).toMatch(/0 replicas and no names/)
    expect(p.checks.find((c) => c.id === 'files')?.state).toBe('warn')
  })
  it('refuses the same location, a switched-off Hub and a location with no database network', async () => {
    const same = await plan.planStandby(STG, { driver_id: DRIVER_A }, deps())
    expect(same.checks.map((c) => c.id)).toContain('same_driver')
    const off = await plan.planStandby(
      STG,
      { driver_id: DRIVER_B },
      deps({ gate: async () => ({ failover_enabled: false }) })
    )
    expect(off.checks.map((c) => c.id)).toContain('feature_off')
    await db('nivaro_hub_location_builds')
      .where({ id: 502 })
      .update({ made: JSON.stringify({ resources: {}, adopted: [], change_ids: {} }) })
    try {
      const bare = await plan.planStandby(STG, { driver_id: DRIVER_B }, deps())
      expect(bare.checks.map((c) => c.id)).toContain('no_db_network')
    } finally {
      await db('nivaro_hub_location_builds')
        .where({ id: 502 })
        .update({
          made: JSON.stringify({
            resources: { rds_subnet_group: subnetB, db_sg: sgB },
            adopted: [],
            change_ids: {}
          })
        })
    }
  })
})

// ─── the RDS story: set up → failover → re-seed (failback) → remove ─────────

describe('RDS: standby, failover with the primary fenced first, failback', () => {
  beforeAll(reset)

  it('sets the standby up: idle stack, cross-region replica, short TTL — through carried changes', async () => {
    await setUpStandby(STG)
    const sb = await readStandby(STG)
    expect(sb).toMatchObject({
      status: 'ready',
      driver_id: DRIVER_B,
      stack: 'shop-staging',
      db_kind: 'rds_replica',
      dns_ttl: 60
    })
    // The standby stack runs nothing and serves no name.
    expect(stacks.get(`${DRIVER_B}/shop-staging`)).toEqual({ replicas: [0], hostnames: [] })
    const create = carriedCalls.find((c) => c.req.ops[0].type === 'aws.rds_instance')
    expect(create.origin).toMatchObject({ kind: 'data' })
    expect(create.req.ops[0].fields).toMatchObject({
      region: 'eu-west-1',
      replica_of: { resourceId: rdsRow },
      replica_source_region: 'us-east-1',
      subnet_group: { resourceId: subnetB },
      security_groups: [{ resourceId: sgB }],
      read_replica: true
    })
    expect(events).toContain(`update:aws.route53_record:ttl`)
  })

  it('a failover with an unreachable primary and no “gone” is blocked at plan time', async () => {
    down.add(DRIVER_A)
    try {
      const p = await plan.planFailover(STG, {}, deps())
      expect(p.checks.find((c) => c.id === 'fence')?.state).toBe('fail')
      const gone = await plan.planFailover(STG, { primary_gone: true }, deps())
      expect(gone.blocked).toBe(false)
      expect(gone.risks.join(' ')).toMatch(/writing to the OLD database/)
    } finally {
      down.delete(DRIVER_A)
    }
  })

  it('fails over: fence (maintenance, stack stopped, proven) BEFORE promote, switch, names', async () => {
    lags = [4, 0]
    const p = await plan.planFailover(STG, {}, deps())
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    expect(p.data_loss).toMatch(/None expected/)
    expect(p.dns_ttl).toBe(60)
    const runId = await run.startFailover(
      STG,
      { plan_hash: p.plan_hash, confirm: 'staging' },
      ADMIN,
      deps()
    )
    const r = await readRun(runId)
    expect(r?.status, JSON.stringify(r?.steps)).toBe('done')
    // The order the invariants demand.
    expect(idx('maintenance:on')).toBeLessThan(idx(`stop:${DRIVER_A}/shop-staging`))
    expect(idx(`stop:${DRIVER_A}/shop-staging`)).toBeLessThan(
      idx('update:aws.rds_instance:read_replica')
    )
    expect(idx('update:aws.rds_instance:read_replica')).toBeLessThan(idx('apply-now'))
    expect(idx('apply-now')).toBeLessThan(idx('update:aws.route53_record:values'))
    // Inside Apply now's lock the environment already names the standby placement and the
    // promoted replica's record.
    const sb0 = await readStandby(STG)
    expect(applySeen[0].placement).toBe(sb0?.primary_placement_id)
    expect(applySeen[0].db_ref).toBe(`hub-db:${r?.artifact?.new_record_id}`)
    const env = (await db('nivaro_hub_environments').where({ id: STG }).first()) as any
    expect(env.db_ref).toBe(`hub-db:${r?.artifact?.new_record_id}`)
    const rec = await readResource(recordRow)
    expect(rec?.observed?.fields.values).toEqual(['203.0.113.20'])
    // The standby row swapped sides: it now names the side the environment left.
    expect(sb0).toMatchObject({ status: 'failed_over', placement_id: 101, driver_id: DRIVER_A })
    expect(r?.result).toMatchObject({
      rpo_seconds: 4,
      lost_seconds: 0,
      smoke: 'passed',
      drill: false
    })
    expect(typeof r?.result?.rto_seconds).toBe('number')
  })

  it('a second failover is refused until the old side is re-seeded', async () => {
    const p = await plan.planFailover(STG, {}, deps())
    expect(p.checks.find((c) => c.id === 'standby_not_ready')?.text).toMatch(/re-seed/)
  })

  it('failback: the old side becomes the standby again, replicating the promoted instance', async () => {
    const before = await readStandby(STG)
    // After a failover the row names the database left on the old side.
    expect(before?.db_source_resource_id).toBe(rdsRow)
    const p = await plan.planStandby(STG, { reseed: true }, deps())
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    expect(p.standby).toMatchObject({ driver_id: DRIVER_A, region: 'us-east-1' })
    expect(p.kept.join(' ')).toMatch(/shop-stg-db/)
    const runId = await standby.startStandby(
      STG,
      { reseed: true, plan_hash: p.plan_hash, confirm: 'staging' },
      ADMIN,
      deps()
    )
    expect((await readRun(runId))?.status).toBe('done')
    const sb = await readStandby(STG)
    expect(sb).toMatchObject({ status: 'ready', placement_id: 101, driver_id: DRIVER_A })
    expect(sb?.db_source_resource_id).not.toBe(rdsRow)
    const create = carriedCalls.filter((c) => c.req.ops[0].type === 'aws.rds_instance').pop()
    expect(create.req.ops[0].fields).toMatchObject({
      region: 'us-east-1',
      replica_of: { resourceId: sb?.db_source_resource_id },
      replica_source_region: 'eu-west-1'
    })
    // The old side's stack is back, idle: it fences a primary that ever came back.
    expect(stacks.get(`${DRIVER_A}/shop-staging`)).toEqual({ replicas: [0], hostnames: [] })
    // The old primary instance is never deleted.
    expect((await readResource(rdsRow))?.deleted_at).toBeNull()
  })

  it('switch back: a planned failover in a window starts from the tick', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    await db('nivaro_hub_standbys')
      .where({ environment_id: STG })
      .update({ switch_back_at: new Date(past), switch_back_by: ADMIN })
    lags = [0, 0]
    const out = await watch.failoverTick(deps())
    expect(
      out.started.map((s) => s.env),
      JSON.stringify(out.skipped)
    ).toEqual([STG])
    const env = (await db('nivaro_hub_environments').where({ id: STG }).first()) as any
    expect(env.placement_id).toBe(101)
    expect((await readStandby(STG))?.switch_back_at).toBeNull()
  })

  it('removes the standby: stack gone, replica deleted (protection off first), row removed', async () => {
    const reseed = await plan.planStandby(STG, { reseed: true }, deps())
    await standby.startStandby(
      STG,
      { reseed: true, plan_hash: reseed.plan_hash, confirm: 'staging' },
      ADMIN,
      deps()
    )
    const sb = await readStandby(STG)
    events.length = 0
    const p = await plan.planRemove(STG, deps())
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    const runId = await standby.startRemove(
      STG,
      { plan_hash: p.plan_hash, confirm: 'staging' },
      ADMIN,
      deps()
    )
    expect((await readRun(runId))?.status, JSON.stringify((await readRun(runId))?.steps)).toBe(
      'done'
    )
    expect(events).toContain(`stop:${sb?.driver_id}/${sb?.stack}`)
    expect(events).toContain(`update:aws.rds_instance:deletion_protection`)
    expect(events).toContain(`delete:${sb?.db_resource_id}`)
    expect((await readStandby(STG))?.status).toBe('removed')
  })
})

// ─── the “primary is gone” path ─────────────────────────────────────────────

describe('primary gone (RDS)', () => {
  beforeAll(reset)

  it('an unfenceable primary stops the run (FENCE_UNPROVEN) with nothing promoted; resume “gone” goes on', async () => {
    await setUpStandby(QA)
    await db('nivaro_hub_standbys')
      .where({ environment_id: QA })
      .update({ lag_seconds: 12, lag_at: new Date() })
    // The plan saw it answering; then the location is lost.
    const p = await plan.planFailover(QA, {}, deps())
    expect(p.blocked).toBe(false)
    down.add(DRIVER_A)
    appDown.add(QA)
    events.length = 0
    const runId = await run.startFailover(
      QA,
      { plan_hash: p.plan_hash, confirm: 'qa' },
      ADMIN,
      deps({ reachable: async () => ({ ok: true, why: null }) })
    )
    const failed = await readRun(runId)
    expect(failed?.status).toBe('failed')
    expect(failed?.error).toMatch(/could not be fenced/)
    expect(events.some((e) => e.startsWith('update:aws.rds_instance'))).toBe(false)
    expect(events).not.toContain('apply-now')
    expect(
      ((await db('nivaro_hub_environments').where({ id: QA }).first()) as any).placement_id
    ).toBe(103)
    // Resuming needs the typed phrase.
    await expect(
      run.resumeFailover(runId, { primary_gone: true, gone_confirm: 'yes' }, deps())
    ).rejects.toMatchObject({ code: 'GONE_CONFIRM' })
    await run.resumeFailover(
      runId,
      { primary_gone: true, gone_confirm: 'The primary is gone' },
      deps()
    )
    const done = await readRun(runId)
    expect(done?.status, JSON.stringify(done?.steps)).toBe('done')
    expect(done?.steps.find((s) => s.key === 'fence')?.state).toBe('warn')
    expect(done?.steps.find((s) => s.key === 'catch_up')?.note).toMatch(/12 s/)
    expect(done?.result).toMatchObject({ primary_gone: true, rpo_seconds: 12 })
  })

  it('a start with primary_gone needs the typed phrase', async () => {
    await reset()
    await setUpStandby(QA)
    const p = await plan.planFailover(QA, { primary_gone: true }, deps())
    await expect(
      run.startFailover(
        QA,
        { primary_gone: true, plan_hash: p.plan_hash, confirm: 'qa' },
        ADMIN,
        deps()
      )
    ).rejects.toMatchObject({ code: 'GONE_CONFIRM' })
  })
})

// ─── Neon: same storage, fence at the database when the primary is gone ─────

describe('Neon: a read-only compute stands by; a lost primary is locked out at the database', () => {
  beforeAll(reset)

  it('sets up a read-only compute on the branch (no copy, nothing to promote)', async () => {
    await setUpStandby(PROD)
    expect(events).toContain('create-neon-replica')
    expect((await readStandby(PROD))?.db_kind).toBe('neon_replica')
  })

  it('a drill is refused on production', async () => {
    const p = await plan.planFailover(PROD, { drill: true }, deps())
    expect(p.checks.map((c) => c.id)).toContain('drill_production')
  })

  it('gone: the login gets a new password BEFORE the standby side starts on a new record', async () => {
    down.add(DRIVER_A)
    appDown.add(PROD)
    events.length = 0
    const p = await plan.planFailover(PROD, { primary_gone: true }, deps())
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    expect(p.risks.join(' ')).toMatch(/locks it out at the database/)
    appDown.delete(PROD) // the new side answers once it runs
    const runId = await run.startFailover(
      PROD,
      {
        primary_gone: true,
        gone_confirm: 'the primary is gone',
        plan_hash: p.plan_hash,
        confirm: 'production'
      },
      ADMIN,
      deps({
        channel: async (envId: number) =>
          applySeen.length
            ? channel(envId)
            : {
                ...(await channel(envId)),
                call: async () => {
                  throw new Error('down')
                }
              }
      })
    )
    const r = await readRun(runId)
    expect(r?.status, JSON.stringify(r?.steps)).toBe('done')
    expect(idx('update:neon.role:resetPassword')).toBeGreaterThanOrEqual(0)
    expect(idx('update:neon.role:resetPassword')).toBeLessThan(idx('apply-now'))
    expect(applySeen[0].db_ref).toBe(`hub-db:${r?.artifact?.new_record_id}`)
    expect(r?.artifact?.new_role_row).toBe(roleRow)
  })
})

describe('drill on a non-production environment', () => {
  beforeAll(reset)
  it('runs the whole failover and records the measured RTO / RPO on the standby', async () => {
    await setUpStandby(STG)
    lags = [3, 0]
    const p = await plan.planFailover(STG, { drill: true }, deps())
    expect(p.kind).toBe('failover_drill')
    expect(p.blocked, JSON.stringify(p.checks)).toBe(false)
    const runId = await run.startFailover(
      STG,
      { drill: true, plan_hash: p.plan_hash, confirm: 'staging' },
      ADMIN,
      deps()
    )
    const r = await readRun(runId)
    expect(r?.kind).toBe('failover_drill')
    expect(r?.status).toBe('done')
    const sb = await readStandby(STG)
    expect(sb?.last_drill_run_id).toBe(runId)
    expect(sb?.last_rpo_seconds).toBe(3)
    expect(sb?.last_rto_seconds).not.toBeNull()
  })
})

describe('lag watch', () => {
  beforeAll(reset)
  it('marks a standby behind (once) and ready again when it catches up', async () => {
    await setUpStandby(STG)
    const read = async () => (await readStandby(STG))?.status
    const t1 = await watch.failoverTick(deps({ lag: async () => 900, observeOne: async () => {} }))
    expect(t1.degraded).toEqual([STG])
    expect(await read()).toBe('degraded')
    const t2 = await watch.failoverTick(deps({ lag: async () => 900, observeOne: async () => {} }))
    expect(t2.degraded).toEqual([])
    const t3 = await watch.failoverTick(deps({ lag: async () => 2, observeOne: async () => {} }))
    expect(t3.recovered).toEqual([STG])
    expect((await readStandby(STG))?.lag_seconds).toBe(2)
  })
})
