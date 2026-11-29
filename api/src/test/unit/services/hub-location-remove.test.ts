import type { Knex } from 'knex'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Remove an AWS deploy location (spec 5.9): the plan lists every part the build made with its
// monthly cost and refuses while apps or databases still live on the location; the run deletes
// in reverse order through carried changes (each judged by the REAL origin gates against the
// build's `removing` status), never touches what the build adopted or the Route 53 zone, and a
// part that is already gone counts as removed. Real SQLite tables (migrations 542–587); the
// change engine is a fake that does what the engine does for a delete (row deleted_at set).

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

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/544_hub_databases.js'),
  await import('../../../db/migrations/582_hub_providers.js'),
  await import('../../../db/migrations/585_hub_cost_live.js'),
  await import('../../../db/migrations/587_hub_location_builds.js')
]
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const { assertLocationOps, judgeOrigin } = await import(
  '../../../services/hub/providers/engine/gates.js'
)
const { memoryKeyedLock } = await import('../../../services/hub/create/store.js')
const {
  locationPartsLeft,
  planLocationRemoval,
  startLocationRemoval,
  runLocationRemoval,
  LocationRemovalError
} = await import('../../../services/hub/location/remove.js')

import type { LocationMade, LocationStatus } from '../../../services/hub/location/types.js'
import type { CarriedOutcome, CarriedRun } from '../../../services/hub/providers/hooks/carried.js'

const ADMIN = { id: '00000000-0000-4000-8000-000000000001', isAdmin: true, via: 'session' as const }
const CONN = 5

async function resource(
  type: string,
  name: string,
  over: { deleted?: boolean; observed?: Record<string, unknown> } = {}
): Promise<number> {
  const [row] = await db('nivaro_hub_resources')
    .insert({
      connection_id: CONN,
      provider: 'aws',
      type,
      external_id: `ext-${name}`,
      name,
      scope: 'shared',
      desired: JSON.stringify({}),
      observed: over.observed
        ? JSON.stringify({ type, externalId: `ext-${name}`, name, fields: over.observed, tags: {} })
        : null,
      tags: '{}',
      refs: '[]',
      deleted_at: over.deleted ? new Date() : null
    })
    .returning('id')
  return Number(typeof row === 'object' ? (row as { id: number }).id : row)
}

async function driver(): Promise<number> {
  const [row] = await db('nivaro_hub_drivers')
    .insert({ kind: 'docker', name: `aws-${Math.random()}`, config: '{}' })
    .returning('id')
  return Number(typeof row === 'object' ? (row as { id: number }).id : row)
}

let seq = 0
async function build(
  made: Pick<LocationMade, 'resources' | 'adopted'>,
  o: { status?: LocationStatus; driverId?: number | null } = {}
): Promise<number> {
  seq += 1
  const id = await insertLocationBuild({
    key: `loc-${seq}`,
    connection_id: CONN,
    kind: 'build',
    driver_id: o.driverId ?? null,
    status: o.status ?? 'ready',
    plan: { region: 'us-east-1' },
    plan_hash: 'h'.repeat(64),
    made: { ...made, change_ids: {} },
    steps: [],
    created_by: null
  })
  if (o.driverId)
    await db('nivaro_hub_drivers').where({ id: o.driverId }).update({ location_build_id: id })
  return id
}

/** A whole load-balancer location with a shared database, every part made by the build. */
async function fullLocation(): Promise<{ id: number; ids: Record<string, number>; d: number }> {
  const types: Record<string, string> = {
    vpc: 'aws.vpc',
    subnet_a: 'aws.subnet',
    subnet_b: 'aws.subnet',
    internet_gateway: 'aws.internet_gateway',
    route_table: 'aws.route_table',
    agent_sg: 'aws.security_group',
    lb_sg: 'aws.security_group',
    certificate: 'aws.acm_certificate',
    target_group: 'aws.target_group',
    load_balancer: 'aws.load_balancer',
    listener_https: 'aws.listener',
    listener_http: 'aws.listener',
    edge_sg: 'aws.security_group',
    db_sg: 'aws.security_group',
    rds_subnet_group: 'aws.rds_subnet_group',
    rds_instance: 'aws.rds_instance',
    instance: 'aws.ec2_instance',
    elastic_ip: 'aws.elastic_ip'
  }
  const ids: Record<string, number> = {}
  for (const [role, type] of Object.entries(types))
    ids[role] = await resource(
      type,
      `${role}-${seq}`,
      role === 'rds_instance' ? { observed: { deletion_protection: true } } : {}
    )
  const d = await driver()
  const id = await build({ resources: ids, adopted: [] }, { driverId: d })
  return { id, ids, d }
}

interface Call {
  action: string
  resourceId: number
  fields?: Record<string, unknown>
}

/**
 * The change engine as the removal sees it: judged by the real origin gates (request and planned
 * ops), then a delete marks the row deleted_at and an update records the new observed value.
 */
type Over = (c: Call) => CarriedOutcome | null | Promise<CarriedOutcome | null>

function fakeEngine(calls: Call[], over: Over = () => null) {
  let next = 100
  return async (o: CarriedRun): Promise<CarriedOutcome> => {
    const changeId = next++
    const ops = o.req.ops
    const call: Call = {
      action: ops[0].action,
      resourceId: Number(ops[0].resourceId),
      ...(ops[0].fields ? { fields: ops[0].fields } : {})
    }
    const forced = await over(call)
    if (forced) return forced
    await judgeOrigin(o.origin, {
      scope: o.req.scope,
      appId: null,
      environmentId: null,
      actions: ops.map((x) => x.action),
      resourceIds: ops.map((x) => x.resourceId ?? null),
      fieldKeys: ops.map((x) => Object.keys(x.fields ?? {}))
    })
    const planned = await Promise.all(
      ops.map(async (x) => {
        const row = (await db('nivaro_hub_resources').where({ id: x.resourceId }).first()) as {
          type: string
        }
        return {
          kind: x.action,
          resourceId: x.resourceId ?? null,
          type: row.type,
          changes: Object.entries(x.fields ?? {}).map(([field, to]) => ({ field, from: true, to }))
        }
      })
    )
    await assertLocationOps(o.origin, planned)
    calls.push(call)
    for (const x of ops) {
      if (x.action === 'delete')
        await db('nivaro_hub_resources')
          .where({ id: x.resourceId })
          .update({ deleted_at: new Date() })
      else
        await db('nivaro_hub_resources')
          .where({ id: x.resourceId })
          .update({
            observed: JSON.stringify({ type: 'aws.rds_instance', fields: x.fields, tags: {} })
          })
    }
    return { status: 'applied', changeId }
  }
}

const lock = memoryKeyedLock()
const deps = (calls: Call[], over?: Over) => ({
  runCarried: fakeEngine(calls, over),
  lock,
  schedule: () => undefined
})

async function removeAll(buildId: number, calls: Call[], over?: Over): Promise<number> {
  const plan = await planLocationRemoval(buildId)
  const d = deps(calls, over)
  const removalId = await startLocationRemoval(buildId, plan.plan_hash, ADMIN, d)
  await runLocationRemoval(removalId, d, ADMIN)
  return removalId
}

const code = async (p: Promise<unknown>) =>
  (
    (await p.then(
      () => null,
      (e: unknown) => e
    )) as { code?: string } | null
  )?.code ?? null

describe('remove an AWS deploy location', () => {
  beforeAll(async () => {
    for (const m of migrations) await m.up(db)
  })
  beforeEach(() => {
    seq += 1
  })

  it('refuses while an environment is placed (LOCATION_IN_USE lists them)', async () => {
    const { id, d } = await fullLocation()
    const [app] = await db('nivaro_hub_apps')
      .insert({ key: `shop${seq}`, name: 'Shop' })
      .returning('id')
    const appId = Number(typeof app === 'object' ? (app as { id: number }).id : app)
    const [pl] = await db('nivaro_hub_placements')
      .insert({ kind: 'dedicated', driver_id: d, target: '{}' })
      .returning('id')
    const placementId = Number(typeof pl === 'object' ? (pl as { id: number }).id : pl)
    await db('nivaro_hub_environments').insert({
      app_id: appId,
      key: 'prod',
      base_url: 'https://shop.example.com',
      placement_id: placementId
    })
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toEqual({
      code: 'LOCATION_IN_USE',
      environments: [{ app: `shop${seq}`, env: 'prod' }]
    })
    const calls: Call[] = []
    expect(await code(startLocationRemoval(id, plan.plan_hash, ADMIN, deps(calls)))).toBe(
      'LOCATION_IN_USE'
    )
    expect(calls).toEqual([])
    expect((await readLocationBuild(id))?.status).toBe('ready')
    expect(await db('nivaro_hub_drivers').where({ id: d }).first()).toBeTruthy()
  })

  it('refuses while databases live on the shared server', async () => {
    const { id } = await fullLocation()
    const [srv] = await db('nivaro_hub_db_servers')
      .insert({
        name: `loc-db-${seq}`,
        engine: 'postgres',
        host: 'db.internal',
        location_build_id: id
      })
      .returning('id')
    const serverId = Number(typeof srv === 'object' ? (srv as { id: number }).id : srv)
    await db('nivaro_hub_databases').insert({
      server_id: serverId,
      engine: 'postgres',
      host: 'db.internal',
      database_name: 'shop_prod'
    })
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toEqual({ code: 'DATABASES_ON_LOCATION', databases: ['shop_prod'] })
    expect(await code(startLocationRemoval(id, plan.plan_hash, ADMIN, deps([])))).toBe(
      'DATABASES_ON_LOCATION'
    )
  })

  it('deletes in reverse order', async () => {
    const { id, ids, d } = await fullLocation()
    await db('nivaro_hub_cost_runrate').insert({
      sampled_at: new Date(),
      provider: 'aws',
      resource_id: ids.instance,
      kind: 'resource',
      monthly_cents: 3037,
      basis: 'estimate',
      confidence: 'high'
    })
    // An empty database server the build linked goes with the location.
    await db('nivaro_hub_db_servers').insert({
      name: `loc-db-${seq}`,
      engine: 'postgres',
      host: 'db.internal',
      location_build_id: id
    })
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toBeUndefined()
    expect(plan.parts.find((p) => p.resource_id === ids.instance)?.monthly_cents).toBe(3037)
    expect(plan.parts.find((p) => p.resource_id === ids.vpc)?.monthly_cents).toBeNull()

    const calls: Call[] = []
    const removalId = await removeAll(id, calls)
    const role = (rid: number) => Object.entries(ids).find(([, v]) => v === rid)?.[0]
    expect(calls.map((c) => `${c.action}:${role(c.resourceId)}`)).toEqual([
      'delete:instance',
      'delete:elastic_ip',
      'delete:listener_https',
      'delete:listener_http',
      'delete:load_balancer',
      'delete:target_group',
      'delete:certificate',
      'update:rds_instance',
      'delete:rds_instance',
      'delete:rds_subnet_group',
      'delete:db_sg',
      'delete:edge_sg',
      'delete:lb_sg',
      'delete:agent_sg',
      'delete:route_table',
      'delete:internet_gateway',
      'delete:subnet_b',
      'delete:subnet_a',
      'delete:vpc'
    ])
    expect(calls[7].fields).toEqual({ deletion_protection: false })
    // The plan lists the same parts, in the same order (the confirm screen).
    expect(plan.parts.map((p) => role(p.resource_id))).toEqual(
      calls.filter((c) => c.action === 'delete').map((c) => role(c.resourceId))
    )
    // Driver row first, then nothing billed remains.
    expect(await db('nivaro_hub_drivers').where({ id: d }).first()).toBeUndefined()
    expect(
      await db('nivaro_hub_db_servers').where({ location_build_id: id }).first()
    ).toBeUndefined()
    const live = await db('nivaro_hub_resources')
      .whereIn('id', Object.values(ids))
      .whereNull('deleted_at')
    expect(live).toEqual([])
    expect((await readLocationBuild(id))?.status).toBe('removed')
    const removal = await readLocationBuild(removalId)
    expect(removal?.kind).toBe('removal')
    expect(removal?.status).toBe('removed')
    expect(removal?.key).toBe(`loc-${seq}-removal-1`)
    expect(removal?.steps.every((s) => s.status === 'done')).toBe(true)
  })

  it('never deletes adopted network or the zone', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const subA = await resource('aws.subnet', `a-${seq}`)
    const subB = await resource('aws.subnet', `b-${seq}`)
    // Listed under `resources` but not adopted: a zone is never the build's to delete anyway.
    const zone = await resource('aws.route53_zone', `zone-${seq}`)
    const agent = await resource('aws.security_group', `agent-${seq}`)
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    const id = await build({
      resources: { vpc, subnet_a: subA, subnet_b: subB, zone, agent_sg: agent, instance: box },
      adopted: [vpc, subA, subB]
    })
    const plan = await planLocationRemoval(id)
    expect(plan.parts.map((p) => p.resource_id)).toEqual([box, agent])
    const calls: Call[] = []
    await removeAll(id, calls)
    expect(calls.map((c) => c.resourceId)).toEqual([box, agent])
    const kept = await db('nivaro_hub_resources')
      .whereIn('id', [vpc, subA, subB, zone])
      .whereNull('deleted_at')
    expect(kept).toHaveLength(4)
    expect((await readLocationBuild(id))?.status).toBe('removed')
    // The gates refuse it too, should anything ask.
    await db('nivaro_hub_location_builds').where({ id }).update({ status: 'removing' })
    const origin = { kind: 'location' as const, buildId: id }
    expect(await code(assertLocationOps(origin, [{ kind: 'delete', resourceId: vpc }]))).toBe(
      'ORIGIN_INVALID'
    )
  })

  it('a part deleted by hand counts as removed', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const agent = await resource('aws.security_group', `agent-${seq}`)
    // Deleted through the Hub by hand before the removal: its row is already gone.
    const ip = await resource('aws.elastic_ip', `ip-${seq}`, { deleted: true })
    // Deleted at AWS by hand: the engine plans "already gone" and forgets it (applied).
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    const id = await build({
      resources: { vpc, agent_sg: agent, elastic_ip: ip, instance: box },
      adopted: []
    })
    const plan = await planLocationRemoval(id)
    expect(plan.parts.map((p) => p.resource_id)).toEqual([box, agent, vpc])
    const calls: Call[] = []
    // While the run goes, someone deletes the security group by hand: the engine refuses
    // NOT_FOUND for a row already gone, and that counts as removed too.
    await removeAll(id, calls, async (c) => {
      if (c.resourceId !== agent) return null
      await db('nivaro_hub_resources').where({ id: agent }).update({ deleted_at: new Date() })
      return { status: 'blocked', changeId: 0, code: 'NOT_FOUND', message: 'No such resource.' }
    })
    expect(calls.map((c) => c.resourceId)).toEqual([box, vpc])
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })

  it('removal of a failed half-built location removes only what was made', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const subA = await resource('aws.subnet', `a-${seq}`)
    const agent = await resource('aws.security_group', `agent-${seq}`)
    // Another location's (or a person's) part on the same connection: never touched.
    const other = await resource('aws.ec2_instance', `other-${seq}`)
    const id = await build(
      { resources: { vpc, subnet_a: subA, agent_sg: agent }, adopted: [] },
      { status: 'failed' }
    )
    const plan = await planLocationRemoval(id)
    expect(plan.parts.map((p) => p.type)).toEqual(['aws.security_group', 'aws.subnet', 'aws.vpc'])
    const calls: Call[] = []
    await removeAll(id, calls)
    expect(calls.map((c) => c.resourceId)).toEqual([agent, subA, vpc])
    expect(
      (await db('nivaro_hub_resources').where({ id: other }).first()) as { deleted_at: unknown }
    ).toMatchObject({ deleted_at: null })
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })

  it('a failed delete stops the run, keeps the build removing, and a retry resumes the row', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const agent = await resource('aws.security_group', `agent-${seq}`)
    const id = await build({ resources: { vpc, agent_sg: agent }, adopted: [] })
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({ updated_at: new Date('2026-01-01T00:00:00Z') })
    const calls: Call[] = []
    const long = 'DependencyViolation '.repeat(60)
    const removalId = await removeAll(id, calls, (c) =>
      c.resourceId === agent
        ? { status: 'failed', changeId: 7, code: 'PROVIDER_ERROR', message: long }
        : null
    )
    expect(calls).toEqual([])
    const removal = await readLocationBuild(removalId)
    expect(removal?.status).toBe('failed')
    expect(removal?.error_code).toBe('PROVIDER_ERROR')
    expect(removal?.error_text?.length).toBeLessThanOrEqual(500)
    expect(removal?.steps.map((s) => s.status)).toEqual(['done', 'failed', 'pending'])
    // The build stays `removing`, touched by every step; what is left reads from its made ids.
    const b = await readLocationBuild(id)
    expect(b?.status).toBe('removing')
    expect(b?.updated_at.getTime()).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'))
    expect((await locationPartsLeft(id)).map((r) => r.id).sort()).toEqual([vpc, agent].sort())

    // Retry: the same removal row, its done step kept.
    const plan = await planLocationRemoval(id)
    const d = deps(calls)
    expect(await startLocationRemoval(id, plan.plan_hash, ADMIN, d)).toBe(removalId)
    // Busy while that retry is open.
    expect(await code(startLocationRemoval(id, plan.plan_hash, ADMIN, deps([])))).toBe(
      'LOCATION_BUSY'
    )
    await runLocationRemoval(removalId, d, ADMIN)
    expect(calls.map((c) => c.resourceId)).toEqual([agent, vpc])
    expect((await readLocationBuild(removalId))?.status).toBe('removed')
    expect((await readLocationBuild(id))?.status).toBe('removed')
    expect(await locationPartsLeft(id)).toEqual([])
    const rows = await db('nivaro_hub_location_builds')
      .where({ kind: 'removal' })
      .andWhere('key', 'like', `loc-${seq}-removal-%`)
    expect(rows).toHaveLength(1)
  })

  it('refuses a stale plan, a non-admin and a running build', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const id = await build({ resources: { vpc }, adopted: [] })
    const plan = await planLocationRemoval(id)
    expect(await code(startLocationRemoval(id, 'x'.repeat(64), ADMIN, deps([])))).toBe('STALE_PLAN')
    expect(
      await code(startLocationRemoval(id, plan.plan_hash, { ...ADMIN, isAdmin: false }, deps([])))
    ).toBe('ADMIN_ONLY')
    const running = await build({ resources: {}, adopted: [] }, { status: 'running' })
    const p2 = await planLocationRemoval(running)
    expect(await code(startLocationRemoval(running, p2.plan_hash, ADMIN, deps([])))).toBe(
      'LOCATION_BUSY'
    )
    expect(await code(planLocationRemoval(987_654))).toBe('NOT_FOUND')
    expect(LocationRemovalError).toBeTypeOf('function')
  })
})

describe('removing: turning off RDS deletion protection', () => {
  const op = (
    kind: string,
    resourceId: number | null,
    type: string,
    changes: Array<{ field: string; to: unknown }>
  ) => ({ kind, resourceId, type, changes })

  it('allows only deletion_protection → false on an own RDS instance', async () => {
    const rds = await resource('aws.rds_instance', `rds-${seq}-g`)
    const sg = await resource('aws.security_group', `sg-${seq}-g`)
    const adoptedRds = await resource('aws.rds_instance', `rds2-${seq}-g`)
    const id = await build(
      { resources: { rds_instance: rds, db_sg: sg, other: adoptedRds }, adopted: [adoptedRds] },
      { status: 'removing' }
    )
    const origin = { kind: 'location' as const, buildId: id }
    const req = (rid: number, keys: string[]) => ({
      scope: 'shared' as const,
      appId: null,
      environmentId: null,
      actions: ['update' as const],
      resourceIds: [rid],
      fieldKeys: [keys]
    })
    await expect(judgeOrigin(origin, req(rds, ['deletion_protection']))).resolves.toBeUndefined()
    await expect(
      assertLocationOps(origin, [
        op('update', rds, 'aws.rds_instance', [{ field: 'deletion_protection', to: false }])
      ])
    ).resolves.toBeUndefined()

    // Any other field, any other type, an adopted instance, or turning it ON: refused.
    expect(await code(judgeOrigin(origin, req(rds, ['deletion_protection', 'multi_az'])))).toBe(
      'ORIGIN_INVALID'
    )
    expect(await code(judgeOrigin(origin, req(rds, ['multi_az'])))).toBe('ORIGIN_INVALID')
    expect(await code(judgeOrigin(origin, req(sg, ['deletion_protection'])))).toBe('ORIGIN_INVALID')
    expect(await code(judgeOrigin(origin, req(adoptedRds, ['deletion_protection'])))).toBe(
      'ORIGIN_INVALID'
    )
    const refusedOps = [
      op('update', rds, 'aws.rds_instance', [{ field: 'deletion_protection', to: true }]),
      op('update', rds, 'aws.rds_instance', [
        { field: 'deletion_protection', to: false },
        { field: 'multi_az', to: true }
      ]),
      op('update', rds, 'aws.rds_instance', []),
      op('update', sg, 'aws.security_group', [{ field: 'deletion_protection', to: false }]),
      op('update', adoptedRds, 'aws.rds_instance', [{ field: 'deletion_protection', to: false }]),
      op('replace', rds, 'aws.rds_instance', [{ field: 'deletion_protection', to: false }])
    ]
    for (const o of refusedOps)
      expect(await code(assertLocationOps(origin, [o]))).toBe('ORIGIN_INVALID')

    // A running build never gets this exception's delete side, and a ready one nothing.
    await db('nivaro_hub_location_builds').where({ id }).update({ status: 'ready' })
    expect(await code(judgeOrigin(origin, req(rds, ['deletion_protection'])))).toBe(
      'ORIGIN_INVALID'
    )
  })
})
