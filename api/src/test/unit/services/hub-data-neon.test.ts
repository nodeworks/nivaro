import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// hubx neon (idea #7): instant refresh on Neon and point-in-time restore (Neon + RDS), end to end
// against real SQLite rows. The provider side is a fake change engine (every write the run asks
// for is recorded with its origin, and resource rows are made / deleted as the engine would), the
// Apply now is a fake that runs the start hooks, and the app's own database is a fake exec that
// records every statement — so the test proves what the Hub asks for, in which order, and that it
// switches, rolls back and retires through Hub records only.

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
  await import('../../../db/migrations/590_hub_db_held_by_run.js')
]
const { sealSecret } = await import('../../../services/hub/secrets.js')
const { memoryPromoteLock } = await import('../../../services/hub/promote-lock.js')
const { memoryDataLock, _resetDataLocksForTests } = await import(
  '../../../services/hub/data/lock.js'
)
const { readRun, patchRun } = await import('../../../services/hub/data/runs.js')
const refresh = await import('../../../services/hub/data/refresh.js')
const instant = await import('../../../services/hub/data/instant-refresh.js')
const pitr = await import('../../../services/hub/data/pitr.js')
const { copySourceRefusal, judgeOrigin } = await import(
  '../../../services/hub/providers/engine/gates.js'
)
const { hubIdentity } = await import('../../../services/hub/providers/hub-identity.js')
const store = await import('../../../services/hub/providers/store.js')
const { createConnection, insertResource, readResource } = store

const KEY = 'e'.repeat(64)
const ADMIN = '11111111-1111-4111-8111-111111111111'

// ─── fakes ───────────────────────────────────────────────────────────────────

interface Carried {
  req: { connectionId: number; scope: string; appId?: number; environmentId?: number; ops: any[] }
  origin: any
  confirmed?: boolean
}
const carriedCalls: Carried[] = []
const changes = new Map<number, any>()
let nextChange = 100
let branchSeq = 0
let failNext: string | null = null

async function fakeCarried(o: any) {
  carriedCalls.push({ req: o.req, origin: o.origin, confirmed: o.confirmed })
  if (failNext) {
    const code = failNext
    failNext = null
    return { status: 'failed', changeId: 999, code, message: 'Neon said no.' }
  }
  if (o.changeId && changes.has(o.changeId)) return { status: 'applied', changeId: o.changeId }
  const id = nextChange++
  await o.onPlanned?.(id)
  const rows: number[] = []
  for (const op of o.req.ops) {
    const base = {
      connection_id: o.req.connectionId,
      provider: String(op.type ?? '').split('.')[0] || 'neon',
      scope: 'app' as const,
      app_id: o.req.appId ?? null,
      environment_id: o.req.environmentId ?? null
    }
    if (op.action === 'create' && op.type === 'neon.branch') {
      const b = `br-new-${++branchSeq}`
      const r = await insertResource({
        ...base,
        type: 'neon.branch',
        external_id: `prj-1/${b}`,
        name: op.fields.name,
        desired: op.fields,
        observed: obs('neon.branch', `prj-1/${b}`, {
          name: op.fields.name,
          parent: op.fields.parent ?? null,
          default: false,
          children: 0
        }),
        refs: [{ field: 'project', resourceId: op.fields.project.resourceId }]
      })
      rows.push(r.id)
    } else if (op.action === 'create' && op.type === 'neon.endpoint') {
      const r = await insertResource({
        ...base,
        type: 'neon.endpoint',
        external_id: `prj-1/ep-new-${branchSeq}`,
        observed: obs('neon.endpoint', `prj-1/ep-new-${branchSeq}`, {
          host: `ep-new-${branchSeq}.us-east-1.aws.neon.tech`
        }),
        refs: [{ field: 'branch', resourceId: rows[0] }]
      })
      rows.push(r.id)
    } else if (op.action === 'create' && op.type === 'aws.rds_instance') {
      const r = await insertResource({
        ...base,
        provider: 'aws',
        type: 'aws.rds_instance',
        external_id: op.fields.name,
        desired: op.fields,
        observed: { ...obs('aws.rds_instance', op.fields.name, {}), status: 'creating' }
      })
      rows.push(r.id)
    } else if (op.action === 'adopt') {
      const r = await insertResource({
        ...base,
        type: op.type,
        external_id: op.externalId,
        adopted: true,
        observed: obs(op.type, op.externalId, { name: String(op.externalId).split('/').pop() })
      })
      rows.push(r.id)
    } else if (op.action === 'delete') {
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

function obs(type: string, externalId: string, fields: Record<string, unknown>) {
  return { type, externalId, name: null, fields, tags: {}, status: 'ready' }
}

const appliedCalls: Array<{ envId: number; freezeExempt: unknown; confirm: string }> = []
let applyFails = false
async function fakeApply(envId: number, req: any) {
  appliedCalls.push({ envId, freezeExempt: req.freezeExempt, confirm: req.confirm })
  if (applyFails) {
    await req.hooks.onLocked?.()
    await req.hooks.onEnd?.(false, null)
    throw new Error('PROMOTION_RUNNING: a promotion of staging is already running')
  }
  await req.hooks.onLocked?.()
  await req.hooks.onEnd?.(true, 77)
  return { deployId: 77 }
}

const sqlSeen: string[] = []
const dbOpener = async <T>(_c: unknown, fn: (exec: any) => Promise<T>) =>
  fn(async (sql: string) => {
    sqlSeen.push(sql)
    return []
  })

const maintenance: Array<{ env: number; on: unknown }> = []
const channel =
  (envSays: Record<number, string> = { 21: 'development', 22: 'staging', 23: 'production' }) =>
  async (envId: number) => ({
    kind: 'dedicated' as const,
    tenantId: null,
    shared: null,
    async call(_m: string, sub: string, body?: unknown) {
      if (sub.endsWith('refresh-keeps'))
        return { version: '0.3.230', environment: envSays[envId], keeps: [] }
      if (sub === 'status') return { maintenance: false }
      if (sub === 'maintenance') maintenance.push({ env: envId, on: (body as any)?.on })
      return { ok: true }
    },
    async version() {
      return '0.3.230'
    }
  })

const gateOn = async () => ({
  refresh_enabled: true,
  drill_enabled: true,
  rehearsal_enabled: true,
  restore_enabled: true
})

const deps = (over: Record<string, unknown> = {}) => ({
  background: false,
  lock: memoryDataLock,
  promoteLock: memoryPromoteLock,
  channel: channel(),
  gate: gateOn,
  sleep: async () => {},
  carried: fakeCarried,
  readChange: async (id: number) => changes.get(id) ?? null,
  actorFor: async (id: string | null) =>
    id ? { id, isAdmin: true, via: 'session' as const } : null,
  openOutput: async (row: number, e: { key: string }) =>
    e.key === 'password'
      ? `n3w-pass-${row}`
      : e.key === 'host'
        ? `ep-new-${branchSeq}-pooler.us-east-1.aws.neon.tech`
        : null,
  rereadOutputs: async () => {},
  apply: fakeApply,
  waitDeploy: async () => 'success',
  checkCopy: async () => {},
  dbOpener,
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
  switchable: async () => null,
  observe: async (row: number) => {
    const r = await readResource(row)
    if (r?.type === 'aws.rds_instance' && r.observed?.status === 'creating')
      await db('nivaro_hub_resources')
        .where({ id: row })
        .update({
          observed: JSON.stringify({
            ...r.observed,
            status: 'available',
            fields: { ...r.observed.fields, endpoint: `${r.external_id}.rds.test`, port: 5432 }
          })
        })
  },
  estimate: async () => ({ monthlyCents: 4200, currency: 'USD' }),
  ...over
})

// ─── seed ────────────────────────────────────────────────────────────────────

let conn: number
let project: number
let prodBranch: number
let stgBranch: number
let stgEndpoint: number
let rdsRow: number
let subnetRow: number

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
  for (const [id, key, position, ref] of [
    [21, 'development', 1, 12],
    [22, 'staging', 2, 11],
    [23, 'production', 3, 10]
  ] as const)
    await db('nivaro_hub_environments').insert({
      id,
      app_id: 2,
      key,
      position,
      status: 'active',
      base_url: `https://${key}.shop.test`,
      db_ref: `hub-db:${ref}`,
      refresh_target: id === 22
    })
  conn = (
    await createConnection({
      provider: 'neon',
      name: 'neon',
      config: { orgId: 'org-x-1' },
      secrets: {}
    })
  ).id
  const aws = (await createConnection({ provider: 'aws', name: 'aws', config: {}, secrets: {} })).id
  project = (
    await insertResource({
      connection_id: conn,
      provider: 'neon',
      type: 'neon.project',
      external_id: 'prj-1',
      scope: 'app',
      app_id: 2,
      observed: obs('neon.project', 'prj-1', { name: 'shop', historyRetentionSeconds: 7 * 86400 })
    })
  ).id
  prodBranch = (
    await insertResource({
      connection_id: conn,
      provider: 'neon',
      type: 'neon.branch',
      external_id: 'prj-1/br-prod',
      scope: 'app',
      app_id: 2,
      environment_id: 23,
      observed: obs('neon.branch', 'prj-1/br-prod', {
        name: 'production',
        default: true,
        children: 1
      }),
      refs: [{ field: 'project', resourceId: project }]
    })
  ).id
  stgBranch = (
    await insertResource({
      connection_id: conn,
      provider: 'neon',
      type: 'neon.branch',
      external_id: 'prj-1/br-stg',
      scope: 'app',
      app_id: 2,
      environment_id: 22,
      observed: obs('neon.branch', 'prj-1/br-stg', {
        name: 'staging',
        default: false,
        children: 0,
        createdAt: '2026-11-01T00:00:00Z'
      }),
      refs: [{ field: 'project', resourceId: project }]
    })
  ).id
  stgEndpoint = (
    await insertResource({
      connection_id: conn,
      provider: 'neon',
      type: 'neon.endpoint',
      external_id: 'prj-1/ep-stg',
      scope: 'app',
      app_id: 2,
      environment_id: 22,
      observed: obs('neon.endpoint', 'prj-1/ep-stg', {
        minCu: 0.5,
        maxCu: 2,
        branch: 'prj-1/br-stg'
      }),
      refs: [
        { field: 'project', resourceId: project },
        { field: 'branch', resourceId: stgBranch }
      ]
    })
  ).id
  subnetRow = (
    await insertResource({
      connection_id: aws,
      provider: 'aws',
      type: 'aws.rds_subnet_group',
      external_id: 'shop-subnets',
      scope: 'app',
      app_id: 2,
      observed: obs('aws.rds_subnet_group', 'shop-subnets', {})
    })
  ).id
  rdsRow = (
    await insertResource({
      connection_id: aws,
      provider: 'aws',
      type: 'aws.rds_instance',
      external_id: 'shop-dev-db',
      scope: 'app',
      app_id: 2,
      environment_id: 21,
      observed: {
        ...obs('aws.rds_instance', 'shop-dev-db', {
          region: 'us-east-1',
          engine: 'postgres',
          instance_class: 'db.t4g.micro',
          allocated_storage_gb: 20,
          master_username: 'nivaro',
          subnet_group: 'shop-subnets',
          backup_retention_days: 7,
          deletion_protection: true,
          latest_restorable_time: new Date(Date.now() - 5 * 60_000).toISOString(),
          created_time: '2026-10-01T00:00:00Z',
          endpoint: 'shop-dev-db.rds.test',
          port: 5432
        }),
        // This Hub's own part (the restore refuses any other).
        tags: { 'nivaro-hub:hub': String(hubIdentity()), 'nivaro-hub:app': 'shop' },
        status: 'available'
      }
    })
  ).id
  const server = (id: number, name: string, resource: number, admin = false) =>
    db('nivaro_hub_db_servers').insert({
      id,
      name,
      engine: 'pg',
      host: `${name}.test`,
      provision_mode: admin ? 'automatic' : 'manual',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: resource,
      ...(admin
        ? { admin_secret: sealSecret(JSON.stringify({ user: 'nivaro', password: 'm4ster' })) }
        : {})
    })
  await server(10, 'neon-prod', prodBranch)
  await server(11, 'neon-stg', stgBranch)
  await server(12, 'rds-dev', rdsRow, true)
  for (const [id, sid, host] of [
    [10, 10, 'ep-prod-pooler.us-east-1.aws.neon.tech'],
    [11, 11, 'ep-stg-pooler.us-east-1.aws.neon.tech'],
    [12, 12, 'shop-dev-db.rds.test']
  ] as const)
    await db('nivaro_hub_databases').insert({
      id,
      server_id: sid,
      engine: 'pg',
      host,
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    })
})
afterAll(async () => {
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
  await db.destroy()
})
beforeEach(async () => {
  _resetDataLocksForTests()
  carriedCalls.length = 0
  appliedCalls.length = 0
  maintenance.length = 0
  sqlSeen.length = 0
  failNext = null
  applyFails = false
  // Every test starts from the seeded shape: environments on their own databases, nothing held.
  for (const [env, rec] of [
    [21, 12],
    [22, 11],
    [23, 10]
  ])
    await db('nivaro_hub_environments')
      .where({ id: env })
      .update({ db_ref: `hub-db:${rec}` })
  await db('nivaro_hub_databases').update({ held_by_run: null })
  // Earlier tests' runs never keep a window open for the next one.
  await db('nivaro_hub_data_runs').update({ status: 'done', artifact: null, expires_at: null })
  await db('nivaro_hub_resources')
    .whereIn('id', [stgBranch, stgEndpoint, rdsRow])
    .update({ deleted_at: null })
})

// ─── pure ────────────────────────────────────────────────────────────────────

describe('instantFit: which shapes get an instant refresh, and why not', () => {
  const neon = (over: Record<string, unknown> = {}): any => ({
    kind: 'neon',
    connection_id: 1,
    record_id: 1,
    server_id: 1,
    database: 'shop',
    login: 'shop_app',
    host: 'h',
    pooled: false,
    ssl_mode: null,
    project: {
      row_id: 5,
      neon_id: 'prj-1',
      scope: 'app',
      app_id: 2,
      environment_id: null,
      retention_s: 86400
    },
    branch: {
      row_id: 6,
      neon_id: 'br-a',
      name: 'a',
      created_at: null,
      primary: false,
      children: 0,
      environment_id: 23
    },
    endpoint: null,
    others: 0,
    ...over
  })
  it('fits two branches of one project on one connection', () => {
    expect(instant.instantFit(neon(), neon(), 22, 2).fits).toBe(true)
    // A source branch that also holds other databases never fits (it would copy them).
    expect((instant.instantFit(neon({ others: 2 }), neon(), 22, 2) as { why: string }).why).toMatch(
      /2 other Hub databases/
    )
  })
  it('falls back with a reason for every other shape', () => {
    const why = (s: any, t: any) => (instant.instantFit(s, t, 22, 2) as { why: string }).why
    expect(why({ kind: 'none', why: 'no record' }, neon())).toMatch(
      /source is not on a Neon branch/
    )
    expect(why(neon(), { kind: 'rds' })).toMatch(/target is not on a Neon branch.*RDS/)
    expect(why(neon({ connection_id: 2 }), neon())).toMatch(/different Neon connections/)
    expect(why(neon({ project: { ...neon().project, neon_id: 'prj-2' } }), neon())).toMatch(
      /different Neon projects/
    )
    expect(why(neon({ project: { ...neon().project, environment_id: 23 } }), neon())).toMatch(
      /belongs to one environment only/
    )
    expect(why(neon({ login: null }), neon())).toMatch(/names no login/)
  })
})

describe('restore window and time', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  it('Neon: the project history, not before the branch was made', () => {
    const w = pitr.restoreWindow(
      {
        kind: 'neon',
        project: { retention_s: 86400 },
        branch: { created_at: '2026-11-30T06:00:00Z' }
      } as any,
      now
    ) as { earliest: number; latest: number }
    expect(new Date(w.earliest).toISOString()).toBe('2026-11-30T06:00:00.000Z')
    expect(w.latest).toBe(now)
    expect(pitr.restoreTime('2026-11-30T05:00:00Z', w).problem).toMatch(/oldest time/)
    expect(pitr.restoreTime('2026-11-30T13:00:00Z', w).problem).toMatch(/newest time/)
    expect(pitr.restoreTime('2026-11-30T07:00:00.250Z', w)).toEqual({
      at: '2026-11-30T07:00:00Z',
      problem: null
    })
    expect(pitr.restoreTime('', w).problem).toMatch(/Pick the date/)
  })
  it('RDS: backup retention up to the latest restorable time; none without backups', () => {
    const w = pitr.restoreWindow(
      {
        kind: 'rds',
        instance: {
          retention_days: 1,
          created: null,
          latest_restorable: '2026-11-30T11:55:00Z'
        }
      } as any,
      now
    ) as { earliest: number; latest: number }
    expect(new Date(w.earliest).toISOString()).toBe('2026-11-29T12:00:00.000Z')
    expect(new Date(w.latest).toISOString()).toBe('2026-11-30T11:55:00.000Z')
    expect(
      pitr.restoreWindow({ kind: 'rds', instance: { retention_days: 0 } } as any, now)
    ).toMatchObject({ problem: expect.stringMatching(/no automated backups/) })
    expect(pitr.restoreWindow({ kind: 'none', why: 'nope' } as any, now)).toEqual({
      problem: 'nope'
    })
  })
  it('restored RDS identifiers follow the RDS rules', () => {
    expect(pitr.restoredIdentifier('shop-dev-db', 42)).toBe('shop-dev-db-r42')
    const long = pitr.restoredIdentifier('a'.repeat(70), 7)
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long.endsWith('-r7')).toBe(true)
    expect(pitr.restoredIdentifier('9db', 1)).toMatch(/^r9db-r1$/)
  })
  it('a production restore needs a reason', () => {
    expect(() => pitr.restoreReason('', true)).toThrow(/Say why/)
    expect(() => pitr.restoreReason('short', false)).toThrow(/at least 8/)
    expect(pitr.restoreReason('  bad import at 9  ', true)).toBe('bad import at 9')
    expect(pitr.restoreReason(undefined, false)).toBeNull()
  })
  it('a branch time must be in the past and inside the history', () => {
    const now2 = Date.parse('2026-11-30T12:00:00Z')
    expect(instant.parseBranchTime(undefined, 3600, now2)).toEqual({ at: null, problem: null })
    expect(instant.parseBranchTime('2026-11-30T13:00:00Z', 3600, now2).problem).toMatch(/future/)
    expect(instant.parseBranchTime('2026-11-30T10:00:00Z', 3600, now2).problem).toMatch(
      /keeps this project/
    )
    expect(instant.parseBranchTime('2026-11-30T11:30:00Z', 3600, now2)).toEqual({
      at: '2026-11-30T11:30:00Z',
      problem: null
    })
  })
})

describe('retire rules (window end)', () => {
  const branch = {
    id: 9,
    type: 'neon.branch',
    deleted: false,
    primary: false,
    children: 0,
    environment_id: 22,
    app_id: 2
  }
  it('deletes the old branch and what hangs off it only when it is safe', () => {
    expect(
      instant.retirableBranch({ branch, envId: 22, appId: 2, otherRecords: 0, dependents: [3] })
    ).toEqual({
      ids: [3, 9],
      kept: null
    })
    expect(
      instant.retirableBranch({
        branch: { ...branch, primary: true },
        envId: 22,
        appId: 2,
        otherRecords: 0,
        dependents: []
      }).kept
    ).toMatch(/primary/)
    expect(
      instant.retirableBranch({
        branch: { ...branch, children: 1 },
        envId: 22,
        appId: 2,
        otherRecords: 0,
        dependents: []
      }).kept
    ).toMatch(/child/)
    expect(
      instant.retirableBranch({ branch, envId: 22, appId: 2, otherRecords: 2, dependents: [] }).kept
    ).toMatch(/2 other Hub/)
    expect(
      instant.retirableBranch({
        branch: { ...branch, environment_id: 23 },
        envId: 22,
        appId: 2,
        otherRecords: 0,
        dependents: []
      }).kept
    ).toMatch(/another environment/)
  })
  it('deletes an old RDS instance only when it was this environment’s alone', () => {
    const row = { id: 4, deleted: false, environment_id: 21, app_id: 2 }
    expect(pitr.retirableInstance({ row, envId: 21, appId: 2, otherRecords: 0 })).toEqual({
      ids: [4],
      kept: null
    })
    expect(
      pitr.retirableInstance({
        row: { ...row, environment_id: null },
        envId: 21,
        appId: 2,
        otherRecords: 0
      }).kept
    ).toMatch(/not this environment/)
    expect(pitr.retirableInstance({ row, envId: 21, appId: 2, otherRecords: 1 }).kept).toMatch(
      /1 other Hub/
    )
  })
})

// ─── engine: the `data` origin ───────────────────────────────────────────────

describe('change engine: a data run carries only its own changes', () => {
  const judge = (runId: number, c: Record<string, unknown>) =>
    judgeOrigin({ kind: 'data', runId }, {
      scope: 'app',
      appId: 2,
      environmentId: 22,
      actions: ['create'],
      ...c
    } as any)
  it('writes while running, deletes only what it listed, also after it ended', async () => {
    const [id] = (await db('nivaro_hub_data_runs').insert({
      kind: 'pitr',
      environment_id: 22,
      status: 'running',
      steps: '[]',
      started_via: 'person',
      artifact: JSON.stringify({ made: { resources: [501] }, retire: { resources: [502, 503] } })
    })) as number[]
    await expect(judge(id, {})).resolves.toBeUndefined()
    await expect(judge(id, { actions: ['update'], resourceIds: [501] })).resolves.toBeUndefined()
    await expect(judge(id, { actions: ['update'], resourceIds: [502] })).rejects.toMatchObject({
      code: 'ORIGIN_INVALID'
    })
    await expect(judge(id, { actions: ['delete'], resourceIds: [777] })).rejects.toMatchObject({
      code: 'ORIGIN_INVALID'
    })
    await expect(judge(id, { environmentId: 23 })).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(judge(id, { appId: 9 })).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await db('nivaro_hub_data_runs').where({ id }).update({ status: 'done' })
    await expect(judge(id, {})).rejects.toThrow(/not running/)
    await expect(
      judge(id, { actions: ['delete', 'delete'], resourceIds: [501, 503], environmentId: null })
    ).resolves.toBeUndefined()
    // Deletion protection off before a delete: allowed after the run ended, nothing else is.
    await expect(
      judge(id, { actions: ['update'], resourceIds: [502], fieldKeys: [['deletion_protection']] })
    ).resolves.toBeUndefined()
    await expect(
      judge(id, { actions: ['update'], resourceIds: [502], fieldKeys: [['instance_class']] })
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
  })
  it('a copy reads only this environment’s own database, or the source a data run declared', async () => {
    const rows = new Map((await store.listResources({})).map((r) => [r.id, r] as const))
    const neonPeers = await store.listResources({ connectionId: conn })
    const awsPeers = await store.listResources({ type: 'aws.rds_instance' })
    const rds = (envId: number, appId = 2, origin: any = null, source = rdsRow) =>
      copySourceRefusal({
        type: 'aws.rds_instance',
        fields: { restore_from: { resourceId: source } },
        rowsById: rows,
        peers: awsPeers,
        appId,
        envId,
        origin
      })
    const branch = (parent: string, envId: number, origin: any = null) =>
      copySourceRefusal({
        type: 'neon.branch',
        fields: { project: { resourceId: project }, name: 'x', ...(parent ? { parent } : {}) },
        rowsById: rows,
        peers: neonPeers,
        appId: 2,
        envId,
        origin
      })
    // Own instance: fine. Another environment's, another app's, an unmanaged one: refused.
    expect(await rds(21)).toBeNull()
    expect((await rds(22))?.message).toMatch(/another app or environment/)
    expect((await rds(21, 9))?.message).toMatch(/another app or environment/)
    expect((await rds(21, 2, null, 99999))?.message).toMatch(/RDS instance the Hub manages/)
    expect((await rds(21, 2, null, subnetRow))?.message).toMatch(/RDS instance the Hub manages/)
    // Neon: a parent of this environment is fine; production's branch from staging is not;
    // an unmanaged parent never; empty = the primary (production's here).
    expect(await branch('br-stg', 22)).toBeNull()
    expect((await branch('br-prod', 22))?.message).toMatch(/another app or environment/)
    expect((await branch('br-nobody', 22))?.message).toMatch(/branch the Hub manages/)
    expect((await branch('', 22))?.message).toMatch(/another app or environment/)
    // A data run of this environment that declared production's branch as its source may copy it.
    const [runId] = (await db('nivaro_hub_data_runs').insert({
      kind: 'refresh',
      environment_id: 22,
      status: 'running',
      steps: '[]',
      started_via: 'person',
      plan: JSON.stringify({ copy_source_row: prodBranch })
    })) as number[]
    expect(await branch('br-prod', 22, { kind: 'data', runId })).toBeNull()
    expect((await branch('br-prod', 21, { kind: 'data', runId }))?.message).toMatch(/another/)
    // …but not some other source than the one it declared.
    expect((await rds(22, 2, { kind: 'data', runId }))?.message).toMatch(/another/)
  })

  it('refuses a run kind that carries no provider changes', async () => {
    const [id] = (await db('nivaro_hub_data_runs').insert({
      kind: 'db_backup',
      environment_id: 22,
      status: 'running',
      steps: '[]',
      started_via: 'person'
    })) as number[]
    await expect(judge(id, {})).rejects.toThrow(/gone/)
  })
})

// ─── instant refresh ─────────────────────────────────────────────────────────

async function planInstant(over: Record<string, unknown> = {}) {
  return refresh.planRefresh(22, { source_env_id: 23, ...over }, deps() as any)
}

describe('instant refresh on Neon', () => {
  it('plans a Neon branch when both sides live in one Neon project', async () => {
    const plan = (await planInstant()) as any
    expect(plan.method).toBe('neon_branch')
    expect(plan.blocked).toBe(false)
    expect(plan.neon).toMatchObject({
      project: 'prj-1',
      source_branch: 'br-prod',
      target_branch: 'br-stg',
      at: null,
      target_record: 11
    })
    expect(plan.confirm).toBe('shop')
    // The keep set preview runs on the target's own database, in Postgres.
    expect(sqlSeen.some((s) => s.includes('information_schema.columns'))).toBe(true)
    expect(sqlSeen.some((s) => s.includes('[') || /\bTOP\b/.test(s))).toBe(false)
  })

  it('falls back to the normal refresh and says why', async () => {
    await db('nivaro_hub_db_servers').where({ id: 11 }).update({ resource_id: null })
    try {
      const plan = await planInstant()
      expect(plan.method).toBe('copy')
      expect(plan.method_reason).toMatch(/target is not on a Neon branch/)
      // The copy path only runs on SQL Server: refused, with the reason beside it.
      expect(plan.checks.some((c) => /SQL Server/.test(c.text))).toBe(true)
    } finally {
      await db('nivaro_hub_db_servers').where({ id: 11 }).update({ resource_id: stgBranch })
    }
  })

  it('refuses a time outside the project’s history and a target it cannot switch', async () => {
    const old = (await planInstant({ at: '2020-01-01T00:00:00Z' })) as any
    expect(old.checks.find((c: any) => c.id === 'time')?.text).toMatch(/keeps this project/)
    const shared = (await refresh.planRefresh(
      22,
      { source_env_id: 23 },
      deps({ switchable: async () => 'The environment runs on a shared deployment.' }) as any
    )) as any
    expect(shared.blocked).toBe(true)
    expect(shared.checks.find((c: any) => c.id === 'switch')?.text).toMatch(/shared deployment/)
  })

  it('branches, resets the password, records, keeps, switches — through the engine only', async () => {
    const at = new Date(Date.now() - 3600_000).toISOString().replace(/\.\d+Z$/, 'Z')
    const plan = await planInstant({ at })
    const runId = await refresh.startRefresh(
      22,
      { source_env_id: 23, at, plan_hash: plan.plan_hash, confirm: 'shop' },
      ADMIN,
      deps() as any
    )
    const run = await readRun(runId)
    expect(run?.status).toBe('done')
    // keep_apply warns: the fake database has none of the kept tables.
    expect(run?.steps.map((s) => s.state)).toEqual([
      ...Array(5).fill('done'),
      'warn',
      ...Array(4).fill('done')
    ])
    // One carried change per provider write, all with the run as their origin.
    expect(
      carriedCalls.map((c) => c.req.ops.map((o) => `${o.action}:${o.type ?? o.resourceId}`))
    ).toEqual([
      ['create:neon.branch', 'create:neon.endpoint'],
      ['adopt:neon.role'],
      [expect.stringMatching(/^update:\d+$/)]
    ])
    expect(carriedCalls.every((c) => c.origin?.kind === 'data' && c.origin.runId === runId)).toBe(
      true
    )
    const [branch, endpoint] = carriedCalls[0].req.ops
    expect(branch.fields).toMatchObject({
      parent: 'br-prod',
      parentTimestamp: at,
      name: `shop-staging-refresh-${runId}`
    })
    // The target keeps its own compute size.
    expect(endpoint.fields).toMatchObject({ minCu: 0.5, maxCu: 2, branch: { resourceId: -1 } })
    expect(carriedCalls[1].req.ops[0].externalId).toMatch(/^prj-1\/br-new-\d+\/shop_app$/)
    expect(carriedCalls[2].req.ops[0].fields).toEqual({ resetPassword: true })
    expect(carriedCalls.every((c) => c.req.environmentId === 22 && c.req.appId === 2)).toBe(true)
    // The environment runs on the new record; the old one is held for the window.
    const env = await db('nivaro_hub_environments').where({ id: 22 }).first('db_ref')
    const newRecord = Number(run?.artifact?.new_record_id)
    expect(env.db_ref).toBe(`hub-db:${newRecord}`)
    const rec = await db('nivaro_hub_databases').where({ id: newRecord }).first()
    expect(rec).toMatchObject({
      engine: 'pg',
      database_name: 'shop',
      login_name: 'shop_app',
      // Confirmed (the app answered on it): the live copy is not held, a next run plans cleanly.
      held_by_run: null
    })
    expect(rec.host).toMatch(/-pooler\./)
    expect(String(rec.connection)).not.toContain('n3w-pass')
    expect((await db('nivaro_hub_databases').where({ id: 11 }).first()).held_by_run).toBe(runId)
    // The switch is an Apply now, freeze-exempt like a rollback.
    // An instant refresh's Apply now is ordinary: freezes and deploy windows apply to it.
    expect(appliedCalls).toEqual([{ envId: 22, freezeExempt: undefined, confirm: 'staging' }])
    expect(maintenance).toEqual([
      { env: 22, on: true },
      { env: 22, on: false }
    ])
    expect(run?.expires_at).not.toBeNull()
    expect(run?.holds_keep_set).toBe(true)
    // Keep set and safety pass ran in Postgres on the copy.
    expect(
      sqlSeen.some((s) => s.includes('"nivaro_settings"') || s.includes('information_schema'))
    ).toBe(true)
    // A held record is never attached elsewhere nor deleted.
    const { attachDatabase, deleteDatabase } = await import('../../../services/hub/db/databases.js')
    await expect(attachDatabase(11, 21)).rejects.toMatchObject({ code: 'HELD_FOR_ROLLBACK' })
    await expect(deleteDatabase(11, { confirm: 'shop', drop: false })).rejects.toMatchObject({
      code: 'HELD_FOR_ROLLBACK'
    })

    // Roll back: switch back, delete the copy (records first, then the provider resources).
    expect(refresh.rollbackRefusal(run as any, new Date(), run)).toBeNull()
    await expect(
      refresh.startRefreshRollback(runId, { confirm: 'nope' }, ADMIN, deps() as any)
    ).rejects.toMatchObject({ code: 'CONFIRM_MISMATCH' })
    carriedCalls.length = 0
    const rbId = await refresh.startRefreshRollback(
      runId,
      { confirm: 'shop' },
      ADMIN,
      deps() as any
    )
    const rb = await readRun(rbId)
    expect(rb?.status).toBe('done')
    expect((await db('nivaro_hub_environments').where({ id: 22 }).first('db_ref')).db_ref).toBe(
      'hub-db:11'
    )
    expect(await db('nivaro_hub_databases').where({ id: newRecord }).first()).toBeUndefined()
    expect((await db('nivaro_hub_databases').where({ id: 11 }).first()).held_by_run).toBeNull()
    expect(carriedCalls).toHaveLength(1)
    expect(carriedCalls[0].origin).toEqual({ kind: 'data', runId: rbId })
    expect(carriedCalls[0].req.ops.every((o) => o.action === 'delete')).toBe(true)
    const after = await readRun(runId)
    expect(after?.artifact?.rolled_back_at).toBeTruthy()
    expect(refresh.rollbackRefusal(after as any)).toMatch(/already rolled back/)
  })

  it('refuses a stale plan, a wrong confirm and a switched-off feature', async () => {
    const plan = await planInstant()
    await expect(
      refresh.startRefresh(
        22,
        { source_env_id: 23, plan_hash: 'x', confirm: 'shop' },
        ADMIN,
        deps() as any
      )
    ).rejects.toMatchObject({ code: 'PLAN_CHANGED' })
    await expect(
      refresh.startRefresh(
        22,
        { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'staging' },
        ADMIN,
        deps() as any
      )
    ).rejects.toMatchObject({ code: 'CONFIRM_MISMATCH' })
    await expect(
      refresh.startRefresh(
        22,
        { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'shop' },
        ADMIN,
        deps({ gate: async () => ({ ...(await gateOn()), refresh_enabled: false }) }) as any
      )
    ).rejects.toMatchObject({ code: 'FEATURE_OFF' })
  })

  it('a failed provider change stops the run before the switch and lifts maintenance', async () => {
    const plan = await planInstant()
    failNext = 'QUOTA_EXCEEDED'
    const runId = await refresh.startRefresh(
      22,
      { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'shop' },
      ADMIN,
      deps() as any
    )
    const run = await readRun(runId)
    expect(run?.status).toBe('failed')
    expect(run?.steps.find((s) => s.key === 'branch')?.state).toBe('failed')
    expect(run?.error).toMatch(/QUOTA_EXCEEDED/)
    expect(maintenance.at(-1)).toEqual({ env: 22, on: false })
    expect((await db('nivaro_hub_environments').where({ id: 22 }).first('db_ref')).db_ref).toBe(
      'hub-db:11'
    )
    expect(refresh.rollbackRefusal(run as any)).toMatch(/never switched/)
    // Resume picks it up again and finishes.
    await refresh.resumeRefresh(runId, deps() as any)
    expect((await readRun(runId))?.status).toBe('done')
  })

  it('a switch whose Apply now is refused puts the old record back', async () => {
    const plan = await planInstant()
    applyFails = true
    const runId = await refresh.startRefresh(
      22,
      { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'shop' },
      ADMIN,
      deps() as any
    )
    const run = await readRun(runId)
    expect(run?.status).toBe('failed')
    expect(run?.error).toMatch(/could not be switched/)
    expect((await db('nivaro_hub_environments').where({ id: 22 }).first('db_ref')).db_ref).toBe(
      'hub-db:11'
    )
    // Abandon: the copy goes (records, then the branch through the engine).
    carriedCalls.length = 0
    await refresh.abandonRun(runId, 'shop', deps() as any)
    expect(
      await db('nivaro_hub_databases')
        .where({ id: Number(run?.artifact?.new_record_id) })
        .first()
    ).toBeUndefined()
    expect(carriedCalls[0]?.req.ops.every((o) => o.action === 'delete')).toBe(true)
  })

  it('at the window end the old branch, its compute and records go', async () => {
    const plan = await planInstant()
    const runId = await refresh.startRefresh(
      22,
      { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'shop' },
      ADMIN,
      deps() as any
    )
    await patchRun(runId, { expiresAt: new Date(Date.now() - 1000) })
    carriedCalls.length = 0
    await refresh.expireRefresh((await readRun(runId)) as any, deps() as any)
    const run = await readRun(runId)
    expect(run?.artifact?.retired_at).toBeTruthy()
    expect(run?.holds_keep_set).toBe(false)
    expect(run?.expires_at).toBeNull()
    expect(await db('nivaro_hub_databases').where({ id: 11 }).first()).toBeUndefined()
    expect(await db('nivaro_hub_db_servers').where({ id: 11 }).first()).toBeUndefined()
    expect(carriedCalls[0].req.ops.map((o) => o.resourceId).sort()).toEqual(
      [stgBranch, stgEndpoint].sort()
    )
    expect((await readResource(stgBranch))?.deleted_at).toBeTruthy()
    const newRecord = Number(run?.artifact?.new_record_id)
    expect(
      (await db('nivaro_hub_databases').where({ id: newRecord }).first()).held_by_run
    ).toBeNull()
    // Restore the seed for the next tests.
    await db('nivaro_hub_db_servers').insert({
      id: 11,
      name: 'neon-stg',
      engine: 'pg',
      host: 'neon-stg.test',
      provision_mode: 'manual',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: stgBranch
    })
    await db('nivaro_hub_databases').insert({
      id: 11,
      server_id: 11,
      engine: 'pg',
      host: 'ep-stg-pooler.us-east-1.aws.neon.tech',
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    })
  })
})

// ─── point-in-time restore ───────────────────────────────────────────────────

describe('point-in-time restore', () => {
  it('Neon production: plan, reason, branch at the time, switch, roll back', async () => {
    const at = new Date(Date.now() - 2 * 3600_000).toISOString()
    const plan = await pitr.planRestore(23, { at }, deps() as any)
    expect(plan).toMatchObject({
      provider: 'neon',
      blocked: false,
      confirm: 'production',
      reason_required: true
    })
    expect(plan.data_loss).toMatch(/after .* is lost/)
    expect(plan.downtime).toMatch(/maintenance/)
    await expect(
      pitr.startRestore(
        23,
        { at, plan_hash: plan.plan_hash, confirm: 'production' },
        ADMIN,
        deps() as any
      )
    ).rejects.toMatchObject({ code: 'REASON_REQUIRED' })
    const runId = await pitr.startRestore(
      23,
      { at, plan_hash: plan.plan_hash, confirm: 'production', reason: 'bad import at 10:02' },
      ADMIN,
      deps() as any
    )
    const run = await readRun(runId)
    expect(run?.status).toBe('done')
    expect(run?.kind).toBe('pitr')
    expect(run?.plan?.reason).toBe('bad import at 10:02')
    expect(carriedCalls[0].req.ops[0].fields).toMatchObject({
      parent: 'br-prod',
      parentTimestamp: plan.at,
      name: `shop-production-restore-${runId}`
    })
    expect(carriedCalls[0].req.environmentId).toBe(23)
    const newRecord = Number(run?.artifact?.new_record_id)
    expect((await db('nivaro_hub_environments').where({ id: 23 }).first('db_ref')).db_ref).toBe(
      `hub-db:${newRecord}`
    )
    expect(appliedCalls.at(-1)).toMatchObject({ envId: 23, freezeExempt: 'data' })
    // Roll back inside the window, confirmed by the environment key.
    expect(pitr.restoreRollbackRefusal(run as any, new Date(), run)).toBeNull()
    const rbId = await pitr.startRestoreRollback(
      run as any,
      { confirm: 'production' },
      ADMIN,
      deps() as any
    )
    expect((await readRun(rbId))?.status).toBe('done')
    expect((await db('nivaro_hub_environments').where({ id: 23 }).first('db_ref')).db_ref).toBe(
      'hub-db:10'
    )
  })

  it('refuses when switched off, outside the window or with a stale plan', async () => {
    const off = await pitr.planRestore(
      23,
      { at: new Date().toISOString() },
      deps({ gate: async () => ({ ...(await gateOn()), restore_enabled: false }) }) as any
    )
    expect(off.checks.find((c) => c.id === 'feature_off')).toBeTruthy()
    const old = await pitr.planRestore(23, { at: '2020-01-01T00:00:00Z' }, deps() as any)
    expect(old.blocked).toBe(true)
    expect(old.checks.find((c) => c.id === 'time')?.text).toMatch(/oldest time/)
    await expect(
      pitr.startRestore(
        23,
        {
          at: '2020-01-01T00:00:00Z',
          plan_hash: old.plan_hash,
          confirm: 'production',
          reason: 'x'.repeat(10)
        },
        ADMIN,
        deps() as any
      )
    ).rejects.toMatchObject({ code: 'PLAN_BLOCKED' })
    await expect(
      pitr.startRestore(
        23,
        {
          at: new Date(Date.now() - 60_000).toISOString(),
          plan_hash: 'stale',
          confirm: 'production',
          reason: 'x'.repeat(10)
        },
        ADMIN,
        deps() as any
      )
    ).rejects.toMatchObject({ code: 'PLAN_CHANGED' })
  })

  it('RDS: restore into a new instance, wait, switch; the old one goes at the window end', async () => {
    const at = new Date(Date.now() - 3 * 3600_000).toISOString()
    const plan = await pitr.planRestore(21, { at }, deps() as any)
    expect(plan.provider).toBe('rds')
    expect(plan.blocked).toBe(false)
    expect(plan.cost).toMatchObject({ monthly_cents: 4200, currency: 'USD' })
    expect(plan.reason_required).toBe(false)
    const runId = await pitr.startRestore(
      21,
      { at, plan_hash: plan.plan_hash, confirm: 'development' },
      ADMIN,
      deps() as any
    )
    const run = await readRun(runId)
    expect(run?.status).toBe('done')
    expect(run?.steps.map((s) => s.key)).toEqual(pitr.PITR_RDS_STEPS.map((s) => s.key))
    const create = carriedCalls[0].req.ops[0]
    expect(create).toMatchObject({ action: 'create', type: 'aws.rds_instance' })
    expect(create.fields).toMatchObject({
      name: `shop-dev-db-r${runId}`,
      restore_from: { resourceId: rdsRow },
      restore_time: plan.at,
      subnet_group: { resourceId: subnetRow },
      deletion_protection: true,
      master_password: 'm4ster'
    })
    const newRecord = Number(run?.artifact?.new_record_id)
    const rec = await db('nivaro_hub_databases').where({ id: newRecord }).first()
    expect(rec.host).toBe(`shop-dev-db-r${runId}.rds.test`)
    // The new server carries the master login (RDS restored it with the data).
    const srv = await db('nivaro_hub_db_servers').where({ id: rec.server_id }).first()
    expect(srv.admin_secret).toBeTruthy()
    expect(String(srv.admin_secret)).not.toContain('m4ster')
    // Window end: the old instance was this environment's alone → protection off, then delete.
    await patchRun(runId, { expiresAt: new Date(Date.now() - 1000) })
    carriedCalls.length = 0
    await pitr.retireRestore((await readRun(runId)) as any, ADMIN, deps() as any)
    const ops = carriedCalls.map((c) => c.req.ops.map((o) => `${o.action}:${o.resourceId}`))
    expect(ops).toContainEqual([`update:${rdsRow}`])
    expect(ops).toContainEqual([`delete:${rdsRow}`])
    expect(carriedCalls.find((c) => c.req.ops[0].action === 'update')?.req.ops[0].fields).toEqual({
      deletion_protection: false
    })
    expect(await db('nivaro_hub_databases').where({ id: 12 }).first()).toBeUndefined()
    // Put the seed back for the next tests.
    await db('nivaro_hub_db_servers').insert({
      id: 12,
      name: 'rds-dev',
      engine: 'pg',
      host: 'rds-dev.test',
      provision_mode: 'automatic',
      ssl_mode: 'require',
      trust_server_cert: false,
      resource_id: rdsRow,
      admin_secret: sealSecret(JSON.stringify({ user: 'nivaro', password: 'm4ster' }))
    })
    await db('nivaro_hub_databases').insert({
      id: 12,
      server_id: 12,
      engine: 'pg',
      host: 'shop-dev-db.rds.test',
      port: 5432,
      database_name: 'shop',
      login_name: 'shop_app',
      status: 'ready'
    })
  })
})

// ─── review: the live database is never deleted ──────────────────────────────

async function instantRun(over: Record<string, unknown> = {}) {
  const plan = await planInstant()
  expect(plan.blocked).toBe(false)
  return refresh.startRefresh(
    22,
    { source_env_id: 23, plan_hash: plan.plan_hash, confirm: 'shop' },
    ADMIN,
    deps(over) as any
  )
}
const stagingRef = async () =>
  (await db('nivaro_hub_environments').where({ id: 22 }).first('db_ref')).db_ref
const expire = async (runId: number) => {
  await patchRun(runId, { expiresAt: new Date(Date.now() - 1000) })
  carriedCalls.length = 0
  await refresh.expireRefresh((await readRun(runId)) as any, deps() as any)
  return readRun(runId)
}

describe('review: window-end clean-up only removes a database proven not live', () => {
  it('a run that failed at its switch never opens a window; a forced expiry deletes nothing', async () => {
    applyFails = true
    const runId = await instantRun()
    const run = await readRun(runId)
    expect(run?.status).toBe('failed')
    expect(run?.expires_at).toBeNull()
    const after = await expire(runId)
    expect(carriedCalls).toHaveLength(0)
    expect(after?.artifact?.retire_refused).toMatch(/ended failed/)
    expect(after?.artifact?.window_closed_at).toBeTruthy()
    expect(await stagingRef()).toBe('hub-db:11')
    expect((await readResource(stgBranch))?.deleted_at).toBeFalsy()
    expect(await db('nivaro_hub_databases').where({ id: 11 }).first()).toBeTruthy()
  })

  it('an abandoned run clears its window; a forced expiry deletes nothing', async () => {
    applyFails = true
    const runId = await instantRun()
    await refresh.abandonRun(runId, 'shop', deps() as any)
    expect((await readRun(runId))?.expires_at).toBeNull()
    const after = await expire(runId)
    expect(carriedCalls).toHaveLength(0)
    expect(after?.artifact?.retire_refused).toMatch(/ended cancelled|abandoned/)
    expect((await readResource(stgBranch))?.deleted_at).toBeFalsy()
  })

  it('a second refresh inside the first one’s window is refused at its plan', async () => {
    const first = await instantRun()
    expect((await readRun(first))?.status).toBe('done')
    const second = await planInstant()
    expect(second.blocked).toBe(true)
    expect(second.checks.find((c) => c.id === 'window_open')?.text).toMatch(
      new RegExp(`Refresh run ${first} still keeps`)
    )
    // The live copy is free (confirmed), the old record still held by the first run.
    const live = Number((await readRun(first))?.artifact?.new_record_id)
    expect((await db('nivaro_hub_databases').where({ id: live }).first()).held_by_run).toBeNull()
    expect((await db('nivaro_hub_databases').where({ id: 11 }).first()).held_by_run).toBe(first)
    await refresh.startRefreshRollback(first, { confirm: 'shop' }, ADMIN, deps() as any)
  })

  it('after a rollback the window end deletes nothing (the old database is live again)', async () => {
    const runId = await instantRun()
    await refresh.startRefreshRollback(runId, { confirm: 'shop' }, ADMIN, deps() as any)
    expect(await stagingRef()).toBe('hub-db:11')
    const after = await expire(runId)
    expect(carriedCalls).toHaveLength(0)
    expect(after?.artifact?.retire_refused).toMatch(/rolled back/)
    expect((await readResource(stgBranch))?.deleted_at).toBeFalsy()
  })

  it('an environment switched away from the copy since: refused, nothing deleted', async () => {
    const runId = await instantRun()
    await db('nivaro_hub_environments').where({ id: 22 }).update({ db_ref: 'hub-db:11' })
    // A person asking to remove it now is refused outright.
    await expect(
      instant.retireInstant((await readRun(runId)) as any, ADMIN, deps() as any)
    ).rejects.toMatchObject({ code: 'NO_ROLLBACK' })
    const after = await expire(runId)
    expect(carriedCalls).toHaveLength(0)
    expect(after?.artifact?.retire_refused).toMatch(/does not run on this run’s copy/)
    expect((await readResource(stgBranch))?.deleted_at).toBeFalsy()
  })

  const quietRun = async () => {
    const state = { answers: true }
    const quiet = channel()
    const over = {
      channel: async (envId: number) => {
        const ch = await quiet(envId)
        return {
          ...ch,
          async version() {
            // Answers for the plan and the source; the target goes quiet after its switch.
            return envId === 22 && !state.answers ? null : '0.3.230'
          }
        }
      },
      apply: async (envId: number, req: any) => {
        const r = await fakeApply(envId, req)
        state.answers = false
        return r
      }
    }
    return { runId: await instantRun(over), state, over }
  }

  it('an unconfirmed switch FAILS verify; a later resume confirms it and opens the window', async () => {
    const { runId, state, over } = await quietRun()
    const run = await readRun(runId)
    expect(run?.status).toBe('failed')
    expect(run?.error).toMatch(/does not answer on the copy yet/)
    expect(run?.steps.find((s) => s.key === 'verify')?.state).toBe('failed')
    expect(run?.expires_at).toBeNull()
    // Nothing is removed, the environment stays blocked for other runs, rollback stays open.
    await expect(instant.retireInstant(run as any, ADMIN, deps() as any)).rejects.toMatchObject({
      code: 'NO_ROLLBACK'
    })
    expect((await planInstant()).checks.find((c) => c.id === 'window_open')).toBeTruthy()
    expect(refresh.rollbackRefusal(run as any, new Date(), run)).toBeNull()
    // Resume while still quiet: fails the same way (bounded retries), no window.
    await refresh.resumeRefresh(runId, deps(over) as any)
    expect((await readRun(runId))?.status).toBe('failed')
    // The app answers now: resume confirms, the run ends done and the window opens.
    state.answers = true
    await refresh.resumeRefresh(runId, deps(over) as any)
    const done = await readRun(runId)
    expect(done?.status).toBe('done')
    expect(done?.expires_at).not.toBeNull()
    expect((done?.artifact?.switch as any)?.confirmed_at).toBeTruthy()
    const live = Number(done?.artifact?.new_record_id)
    expect((await db('nivaro_hub_databases').where({ id: live }).first()).held_by_run).toBeNull()
    await refresh.startRefreshRollback(runId, { confirm: 'shop' }, ADMIN, deps() as any)
  })

  it('an unconfirmed switch rolled back: the old database is live again and the copy is cleaned', async () => {
    const { runId } = await quietRun()
    const run = await readRun(runId)
    expect(run?.status).toBe('failed')
    const copy = Number(run?.artifact?.new_record_id)
    const made = (run?.artifact?.made as any)?.resources as number[]
    carriedCalls.length = 0
    const rb = await refresh.startRefreshRollback(runId, { confirm: 'shop' }, ADMIN, deps() as any)
    expect((await readRun(rb))?.status).toBe('done')
    expect(await stagingRef()).toBe('hub-db:11')
    expect(await db('nivaro_hub_databases').where({ id: copy }).first()).toBeUndefined()
    expect(carriedCalls).toHaveLength(1)
    expect(carriedCalls[0].req.ops.map((o) => o.resourceId).sort()).toEqual([...made].sort())
    // The old (live) branch is untouched and no longer held.
    expect((await readResource(stgBranch))?.deleted_at).toBeFalsy()
    expect((await db('nivaro_hub_databases').where({ id: 11 }).first()).held_by_run).toBeNull()
    expect((await readRun(runId))?.status).toBe('cancelled')
  })

  it('the last guard: a listed resource an environment’s database lives on is never deleted', async () => {
    const { deleteListed } = await import('../../../services/hub/data/copy-switch.js')
    const [runId] = (await db('nivaro_hub_data_runs').insert({
      kind: 'refresh',
      environment_id: 22,
      status: 'done',
      steps: '[]',
      started_via: 'person',
      artifact: JSON.stringify({ retire: { resources: [stgBranch, stgEndpoint] } })
    })) as number[]
    carriedCalls.length = 0
    const note = await deleteListed(
      { id: runId },
      {},
      async () => {},
      'retire',
      [stgBranch, stgEndpoint],
      { id: ADMIN, isAdmin: true, via: 'session' },
      deps() as any
    )
    expect(carriedCalls).toHaveLength(0)
    expect(note).toMatch(/Kept resources .*an environment’s database lives there now/)
  })
})

describe('review: copies never carry other tenants, nor bypass freezes', () => {
  it('an RDS restore of an app-wide or shared instance, or one with other databases, is refused', async () => {
    const at = new Date(Date.now() - 3600_000).toISOString()
    await db('nivaro_hub_resources').where({ id: rdsRow }).update({ environment_id: null })
    try {
      const plan = await pitr.planRestore(21, { at }, deps() as any)
      expect(plan.blocked).toBe(true)
      expect(plan.checks.find((c) => c.id === 'shared_source')?.text).toMatch(
        /not development’s own instance/
      )
    } finally {
      await db('nivaro_hub_resources').where({ id: rdsRow }).update({ environment_id: 21 })
    }
    await db('nivaro_hub_databases').insert({
      id: 99,
      server_id: 12,
      engine: 'pg',
      host: 'x',
      database_name: 'billing',
      status: 'ready'
    })
    try {
      const plan = await pitr.planRestore(21, { at }, deps() as any)
      expect(plan.checks.find((c) => c.id === 'shared_source')?.text).toMatch(
        /1 other Hub database/
      )
    } finally {
      await db('nivaro_hub_databases').where({ id: 99 }).del()
    }
    // The engine never lets a run declare an RDS source either.
    const [runId] = (await db('nivaro_hub_data_runs').insert({
      kind: 'pitr',
      environment_id: 22,
      status: 'running',
      steps: '[]',
      started_via: 'person',
      plan: JSON.stringify({ copy_source_row: rdsRow })
    })) as number[]
    const rows = new Map((await store.listResources({})).map((r) => [r.id, r] as const))
    expect(
      (
        await copySourceRefusal({
          type: 'aws.rds_instance',
          fields: { restore_from: { resourceId: rdsRow } },
          rowsById: rows,
          peers: [],
          appId: 2,
          envId: 22,
          origin: { kind: 'data', runId }
        })
      )?.message
    ).toMatch(/another app or environment/)
  })

  it('resetting a branch from another environment’s branch is refused; from its own, allowed', async () => {
    const peers = await store.listResources({ connectionId: conn })
    const branchRow = (parent: string) =>
      ({
        ...(peers.find((r) => r.id === stgBranch) as any),
        observed: obs('neon.branch', 'prj-1/br-stg', { name: 'staging', parent })
      }) as any
    const judge = (parent: string) =>
      copySourceRefusal({
        type: 'neon.branch',
        fields: { resetFromParent: true },
        rowsById: new Map(),
        peers,
        appId: 2,
        envId: 22,
        origin: null,
        resetOf: branchRow(parent)
      })
    expect((await judge('br-prod'))?.message).toMatch(/another app or environment/)
    expect((await judge('br-unknown'))?.message).toMatch(/branch the Hub manages/)
    expect(await judge('br-stg')).toBeNull()
    // An update that copies nothing (no reset) is never judged; an RDS update neither.
    expect(
      await copySourceRefusal({
        type: 'neon.branch',
        fields: { name: 'x' },
        rowsById: new Map(),
        peers,
        appId: 2,
        envId: 22,
        origin: null,
        resetOf: branchRow('br-prod')
      })
    ).toBeNull()
  })

  it('an instant refresh respects a freeze; a restore does not', async () => {
    const m565 = await import('../../../db/migrations/565_hub_release_ops.js')
    await m565.up(db)
    if (!(await db.schema.hasColumn('nivaro_hub_freezes', 'source')))
      await db.schema.alterTable('nivaro_hub_freezes', (t) => t.string('source', 64).nullable())
    await db('nivaro_hub_freezes').insert({
      app_id: 2,
      name: 'Month end',
      recurrence: 'none',
      starts_at: new Date(Date.now() - 3600_000),
      ends_at: new Date(Date.now() + 3600_000)
    })
    try {
      const plan = await planInstant()
      expect(plan.blocked).toBe(true)
      expect(plan.checks.find((c) => c.id === 'frozen')).toBeTruthy()
      const restore = await pitr.planRestore(
        23,
        { at: new Date(Date.now() - 3600_000).toISOString() },
        deps() as any
      )
      expect(restore.checks.find((c) => c.id === 'frozen')).toBeUndefined()
    } finally {
      await db('nivaro_hub_freezes').del()
    }
  })
})
