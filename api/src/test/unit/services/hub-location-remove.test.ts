import type { Knex } from 'knex'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangeOrigin } from '../../../services/hub/providers/engine/contract.js'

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
  await import('../../../db/migrations/552_hub_shared_deployments.js'),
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
  over: { deleted?: boolean; observed?: Record<string, unknown>; connection?: number } = {}
): Promise<number> {
  const [row] = await db('nivaro_hub_resources')
    .insert({
      connection_id: over.connection ?? CONN,
      provider: type.split('.')[0],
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
  made: Pick<LocationMade, 'resources' | 'adopted' | 'pending'>,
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

/** The connection each carried change ran on, by resource id (the last one wins). */
const connectionOf = new Map<number, number>()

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
    await judgeOrigin(o.origin as ChangeOrigin, {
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
    connectionOf.set(call.resourceId, o.req.connectionId)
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
type Deps = NonNullable<Parameters<typeof runLocationRemoval>[1]>
/** Every AWS read answers "gone"; nothing sleeps. */
const deps = (calls: Call[], over?: Over, extra: Partial<Deps> = {}): Deps => ({
  runCarried: fakeEngine(calls, over),
  lock,
  schedule: () => undefined,
  partState: async () => ({ gone: true, status: null }),
  failureCode: async () => null,
  sleep: async () => undefined,
  ...extra
})

/** Starts a removal with the build's key typed as the confirmation. */
async function start(id: number, hash: string, actor = ADMIN, d: Deps = deps([])) {
  const key = (await readLocationBuild(id))?.key ?? ''
  return startLocationRemoval(id, hash, actor, key, d)
}

async function removeAll(
  buildId: number,
  calls: Call[],
  over?: Over,
  extra: Partial<Deps> = {}
): Promise<number> {
  const plan = await planLocationRemoval(buildId)
  const d = deps(calls, over, extra)
  const removalId = await start(buildId, plan.plan_hash, ADMIN, d)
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
    expect(await code(start(id, plan.plan_hash, ADMIN, deps(calls)))).toBe('LOCATION_IN_USE')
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
    expect(await code(start(id, plan.plan_hash, ADMIN, deps([])))).toBe('DATABASES_ON_LOCATION')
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

  it('a Neon shared database: the project is deleted on its own connection, never asked of AWS', async () => {
    const NEON_CONN = 9
    const ids: Record<string, number> = {
      agent_sg: await resource('aws.security_group', `agent-n-${seq}`),
      rds_subnet_group: await resource('aws.rds_subnet_group', `rsg-n-${seq}`),
      neon_project: await resource('neon.project', `nvr-n-${seq}-db`, { connection: NEON_CONN }),
      instance: await resource('aws.ec2_instance', `box-n-${seq}`)
    }
    const d = await driver()
    const id = await build({ resources: ids, adopted: [] }, { driverId: d })
    // The database server record of the project goes in the driver step, before the project.
    await db('nivaro_hub_db_servers').insert({
      name: `loc-neon-${seq}`,
      engine: 'postgres',
      host: 'ep-x-pooler.us-east-1.aws.neon.tech',
      location_build_id: id
    })
    const asked: string[] = []
    const calls: Call[] = []
    await removeAll(id, calls, undefined, {
      partState: async ({ type }) => {
        asked.push(type)
        return { gone: true, status: null }
      }
    })
    const role = (rid: number) => Object.entries(ids).find(([, v]) => v === rid)?.[0]
    expect(
      calls.map((c) => `${c.action}:${role(c.resourceId)}@${connectionOf.get(c.resourceId)}`)
    ).toEqual([
      `delete:neon_project@${NEON_CONN}`,
      `delete:instance@${CONN}`,
      `delete:rds_subnet_group@${CONN}`,
      `delete:agent_sg@${CONN}`
    ])
    expect(asked).not.toContain('neon.project')
    expect((await readLocationBuild(id))?.status).toBe('removed')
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

  it('a pending part (a create whose id was never recorded) is planned, hashed and removed', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    // RunInstances may have made it: the row exists with no provider id, under made.pending.
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    await db('nivaro_hub_resources').where({ id: box }).update({ external_id: null })
    // A pending role made since (harvest normally clears it) is not listed twice.
    const id = await build(
      { resources: { vpc }, adopted: [], pending: { instance: box, vpc } },
      { status: 'failed' }
    )
    const before = await planLocationRemoval(id)
    expect(before.parts.map((p) => p.resource_id)).toEqual([box, vpc])
    expect((await locationPartsLeft(id)).map((r) => r.id)).toEqual([box, vpc])
    // The pending part is in the plan hash: once it is gone the old plan is stale.
    await db('nivaro_hub_resources').where({ id: box }).update({ deleted_at: new Date() })
    expect((await planLocationRemoval(id)).plan_hash).not.toBe(before.plan_hash)
    await db('nivaro_hub_resources').where({ id: box }).update({ deleted_at: null })

    const calls: Call[] = []
    const removalId = await removeAll(id, calls)
    // Deleted like any part, before the network, with its own step.
    expect(calls).toEqual([
      { action: 'delete', resourceId: box },
      { action: 'delete', resourceId: vpc }
    ])
    const removal = await readLocationBuild(removalId)
    expect(removal?.steps.map((s) => s.key)).toEqual([
      'driver',
      'part:pending-instance',
      'part:vpc'
    ])
    expect((await readLocationBuild(id))?.status).toBe('removed')
    expect(await locationPartsLeft(id)).toEqual([])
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
    expect(await start(id, plan.plan_hash, ADMIN, d)).toBe(removalId)
    // Busy while that retry is open.
    expect(await code(start(id, plan.plan_hash, ADMIN, deps([])))).toBe('LOCATION_BUSY')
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
    expect(await code(start(id, 'x'.repeat(64), ADMIN, deps([])))).toBe('STALE_PLAN')
    expect(await code(start(id, plan.plan_hash, { ...ADMIN, isAdmin: false }, deps([])))).toBe(
      'ADMIN_ONLY'
    )
    const running = await build({ resources: {}, adopted: [] }, { status: 'running' })
    const p2 = await planLocationRemoval(running)
    expect(await code(start(running, p2.plan_hash, ADMIN, deps([])))).toBe('LOCATION_BUSY')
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
    // Drift planned beside the protection update is named, so a person can settle it.
    await expect(assertLocationOps(origin, [refusedOps[1]])).rejects.toThrow(/multi_az/)

    // A running build never gets this exception's delete side, and a ready one nothing.
    await db('nivaro_hub_location_builds').where({ id }).update({ status: 'ready' })
    expect(await code(judgeOrigin(origin, req(rds, ['deletion_protection'])))).toBe(
      'ORIGIN_INVALID'
    )
  })
})

describe('remove: waits, retries, locks and in-flight changes', () => {
  const insertId = async (table: string, row: Record<string, unknown>) => {
    const [r] = await db(table).insert(row).returning('id')
    return Number(typeof r === 'object' ? (r as { id: number }).id : r)
  }

  it('refuses while a shared deployment is on the location, with or without apps', async () => {
    const { id, d } = await fullLocation()
    const sharedId = await insertId('nivaro_hub_shared_deployments', {
      key: `pool${seq}`,
      name: 'Pool',
      driver_id: d,
      link_url: 'https://pool.example.com',
      status: 'active'
    })
    // No app on it yet: it still holds the driver.
    expect((await planLocationRemoval(id)).refusal).toEqual({
      code: 'LOCATION_IN_USE',
      environments: [],
      shared_deployments: [`pool${seq}`]
    })
    // An app placed through a `shared` placement (no driver_id on the placement).
    const appId = await insertId('nivaro_hub_apps', { key: `crm${seq}`, name: 'CRM' })
    const placementId = await insertId('nivaro_hub_placements', {
      kind: 'shared',
      driver_id: null,
      shared_deployment_id: sharedId,
      target: '{}'
    })
    await db('nivaro_hub_environments').insert({
      app_id: appId,
      key: 'test',
      base_url: 'https://crm.example.com',
      placement_id: placementId
    })
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toEqual({
      code: 'LOCATION_IN_USE',
      environments: [{ app: `crm${seq}`, env: 'test' }],
      shared_deployments: [`pool${seq}`]
    })
    expect(await code(start(id, plan.plan_hash))).toBe('LOCATION_IN_USE')
    // A retired shared deployment holds nothing.
    await db('nivaro_hub_shared_deployments').where({ id: sharedId }).update({ status: 'retired' })
    expect((await planLocationRemoval(id)).refusal).toBeUndefined()
  })

  it('waits until each part is gone at AWS before the next delete', async () => {
    const t = seq
    const vpc = await resource('aws.vpc', `vpc-${t}`)
    const agent = await resource('aws.security_group', `agent-${t}`)
    const box = await resource('aws.ec2_instance', `box-${t}`)
    const id = await build({ resources: { vpc, agent_sg: agent, instance: box }, adopted: [] })
    const events: string[] = []
    let boxReads = 0
    const sleeps: number[] = []
    await removeAll(
      id,
      [],
      (c) => {
        events.push(`${c.action}:${c.resourceId}`)
        return null
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        partState: async ({ externalId, region }) => {
          events.push(`read:${externalId}`)
          expect(region).toBe('us-east-1')
          if (externalId === `ext-box-${t}` && ++boxReads < 3)
            return { gone: false, status: 'shutting-down' }
          return { gone: true, status: null }
        }
      }
    )
    expect(events).toEqual([
      `delete:${box}`,
      `read:ext-box-${t}`,
      `read:ext-box-${t}`,
      `read:ext-box-${t}`,
      `delete:${agent}`,
      `read:ext-agent-${t}`,
      `delete:${vpc}`,
      `read:ext-vpc-${t}`
    ])
    expect(sleeps).toEqual([15_000, 15_000])
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })

  it('tries a delete again while AWS says something still depends on the part', async () => {
    const agent = await resource('aws.security_group', `agent-${seq}`)
    const id = await build({ resources: { agent_sg: agent }, adopted: [] })
    let tries = 0
    const sleeps: number[] = []
    const calls: Call[] = []
    await removeAll(
      id,
      calls,
      () =>
        ++tries === 1
          ? {
              status: 'failed',
              changeId: 501,
              code: 'PROVIDER_ERROR',
              message: 'resource has a dependent object'
            }
          : null,
      {
        failureCode: async (changeId) => (changeId === 501 ? 'DependencyViolation' : null),
        sleep: async (ms) => {
          sleeps.push(ms)
        }
      }
    )
    expect(tries).toBe(2)
    expect(calls.map((c) => c.resourceId)).toEqual([agent])
    expect(sleeps).toEqual([15_000])
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })

  it('stops retrying a dependency refusal at the part deadline', async () => {
    const agent = await resource('aws.security_group', `agent-${seq}`)
    const id = await build({ resources: { agent_sg: agent }, adopted: [] })
    let clock = 0
    const removalId = await removeAll(
      id,
      [],
      () => ({ status: 'failed', changeId: 502, code: 'PROVIDER_ERROR', message: 'in use' }),
      {
        failureCode: async () => 'DependencyViolation',
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        }
      }
    )
    const removal = await readLocationBuild(removalId)
    expect(removal?.status).toBe('failed')
    expect(removal?.error_code).toBe('PROVIDER_ERROR')
    // 20 minutes of 15-second waits, then the refusal stands.
    expect(clock).toBeGreaterThanOrEqual(20 * 60_000)
    expect((await readLocationBuild(id))?.status).toBe('removing')
  })

  it('waits for the RDS instance to be available again after turning protection off', async () => {
    const rds = await resource('aws.rds_instance', `rds-${seq}`, {
      observed: { deletion_protection: true }
    })
    const id = await build({ resources: { rds_instance: rds }, adopted: [] })
    const events: string[] = []
    const states: Array<{ gone: boolean; status: string | null }> = [
      { gone: false, status: 'modifying' },
      { gone: false, status: 'available' },
      { gone: false, status: 'deleting' },
      { gone: true, status: null }
    ]
    await removeAll(
      id,
      [],
      (c) => {
        events.push(c.action)
        return null
      },
      {
        partState: async () => {
          const s = states.shift() ?? { gone: true, status: null }
          events.push(`read:${s.status ?? 'gone'}`)
          return s
        }
      }
    )
    expect(events).toEqual([
      'update',
      'read:modifying',
      'read:available',
      'delete',
      'read:deleting',
      'read:gone'
    ])
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })

  it('gives up waiting for a part after its deadline (PART_WAIT_TIMEOUT)', async () => {
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    const id = await build({ resources: { instance: box }, adopted: [] })
    let clock = 0
    const removalId = await removeAll(id, [], undefined, {
      partState: async () => ({ gone: false, status: 'shutting-down' }),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      }
    })
    const removal = await readLocationBuild(removalId)
    expect(removal?.status).toBe('failed')
    expect(removal?.error_code).toBe('PART_WAIT_TIMEOUT')
    expect((await readLocationBuild(id))?.status).toBe('removing')
  })

  it('asks for the location key typed', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const id = await build({ resources: { vpc }, adopted: [] })
    const plan = await planLocationRemoval(id)
    expect(await code(startLocationRemoval(id, plan.plan_hash, ADMIN, 'nope', deps([])))).toBe(
      'CONFIRM_REQUIRED'
    )
    expect((await readLocationBuild(id))?.status).toBe('ready')
  })

  it('refuses while a build change is in flight, and removes what a build change made', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    // A subnet a build change made, never recorded under a role.
    const sub = await resource('aws.subnet', `sub-${seq}`)
    const changeId = await insertId('nivaro_hub_resource_changes', {
      connection_id: CONN,
      scope: 'shared',
      status: 'applying',
      run_key: 'run-1',
      plan: JSON.stringify({ ops: [{ kind: 'create', type: 'aws.subnet' }] }),
      steps: JSON.stringify([{ index: 0, status: 'done', resourceId: sub }])
    })
    const id = await build({ resources: { vpc }, adopted: [] })
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({
        made: JSON.stringify({ resources: { vpc }, adopted: [], change_ids: { network: changeId } })
      })
    const busy = await planLocationRemoval(id)
    expect(busy.refusal).toEqual({ code: 'LOCATION_BUSY', changes: [changeId] })
    expect(await code(start(id, busy.plan_hash))).toBe('LOCATION_BUSY')
    // A planned change a run already took counts too.
    await db('nivaro_hub_resource_changes').where({ id: changeId }).update({ status: 'planned' })
    expect((await planLocationRemoval(id)).refusal?.code).toBe('LOCATION_BUSY')

    await db('nivaro_hub_resource_changes')
      .where({ id: changeId })
      .update({ status: 'applied', run_key: null })
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toBeUndefined()
    expect(plan.parts.map((p) => p.resource_id)).toEqual([sub, vpc])
    const calls: Call[] = []
    await removeAll(id, calls)
    expect(calls.map((c) => c.resourceId)).toEqual([sub, vpc])
    const b = await readLocationBuild(id)
    expect(b?.status).toBe('removed')
    expect(b?.made.resources[`extra-${sub}`]).toBe(sub)
  })

  it('a removal left removing with a stale heartbeat is resumed by a start, a fresh one is busy', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    const id = await build({ resources: { vpc, instance: box }, adopted: [] })
    const plan = await planLocationRemoval(id)
    const calls: Call[] = []
    // Started, never run (as after a process died or lost its lock): the row is `removing`.
    const removalId = await start(id, plan.plan_hash)
    expect((await readLocationBuild(removalId))?.status).toBe('removing')
    // Fresh: busy, for the plan and a start.
    const busy = await planLocationRemoval(id)
    expect(busy.refusal?.code).toBe('LOCATION_BUSY')
    expect(await code(start(id, busy.plan_hash))).toBe('LOCATION_BUSY')

    // Its first step done, then nothing for 11 minutes.
    const row = await readLocationBuild(removalId)
    const old = new Date(Date.now() - 11 * 60_000)
    await db('nivaro_hub_location_builds')
      .where({ id: removalId })
      .update({
        heartbeat_at: old,
        updated_at: old,
        steps: JSON.stringify(
          (row?.steps ?? []).map((s, i) => (i === 0 ? { ...s, status: 'done' } : s))
        )
      })
    const stale = await planLocationRemoval(id)
    expect(stale.refusal).toBeUndefined()
    const d = deps(calls)
    expect(await start(id, stale.plan_hash, ADMIN, d)).toBe(removalId)
    await runLocationRemoval(removalId, d, ADMIN)
    expect(calls.map((c) => c.resourceId)).toEqual([box, vpc])
    const done = await readLocationBuild(removalId)
    expect(done?.status).toBe('removed')
    expect(done?.steps.map((s) => s.status)).toEqual(['done', 'done', 'done'])
    expect((await readLocationBuild(id))?.status).toBe('removed')
    expect(
      await db('nivaro_hub_location_builds')
        .where({ kind: 'removal' })
        .andWhere('key', 'like', `${(await readLocationBuild(id))?.key}-removal-%`)
    ).toHaveLength(1)
  })

  it('a lost lock stops the run without writing, and a second run resumes it', async () => {
    const vpc = await resource('aws.vpc', `vpc-${seq}`)
    const box = await resource('aws.ec2_instance', `box-${seq}`)
    const id = await build({ resources: { vpc, instance: box }, adopted: [] })
    const base = memoryKeyedLock()
    const losing = { ...base, renew: async () => false }
    const plan = await planLocationRemoval(id)
    const calls: Call[] = []
    const d = deps(calls, undefined, {
      lock: losing,
      heartbeatMs: 1,
      sleep: () => new Promise<void>((r) => setTimeout(r, 5)),
      partState: async () => ({ gone: false, status: 'shutting-down' })
    })
    const removalId = await start(id, plan.plan_hash, ADMIN, d)
    await runLocationRemoval(removalId, d, ADMIN)
    // Nothing written after the lock went: the row stays `removing` with its last heartbeat (for
    // the watcher), the step it was on still `running`.
    const removal = await readLocationBuild(removalId)
    expect(removal?.status).toBe('removing')
    expect(removal?.error_code).toBeNull()
    expect(removal?.steps.map((s) => s.status)).toEqual(['done', 'running', 'pending'])
    expect((await readLocationBuild(id))?.status).toBe('removing')
    // A person cannot start a second one while its heartbeat is fresh (the plan says so too).
    const fresh = await planLocationRemoval(id)
    expect(fresh.refusal).toEqual({ code: 'LOCATION_BUSY', changes: [] })
    expect(await code(start(id, fresh.plan_hash))).toBe('LOCATION_BUSY')

    // A second run (the watcher's) resumes the same row, done steps kept.
    const d2 = deps(calls)
    await runLocationRemoval(removalId, d2, ADMIN)
    expect((await readLocationBuild(removalId))?.status).toBe('removed')
    expect((await readLocationBuild(id))?.status).toBe('removed')
  })
})
