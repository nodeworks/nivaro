import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Cheaper location machines (Hub program 2, loccost) on the in-memory SQLite harness: spot
// refusals both directions, the spot watch (interrupted → degraded → told → back), Retry machine
// (a new machine, re-pinned and re-enrolled, the stacks applied again), the resize plan's gates
// and run, and right-size dismissals. AWS, the agent, the change engine, banners and notices are
// fakes.

const h = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('../../../db/index.js', () => ({
  get db() {
    return h.db
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))

const { up: up542 } = await import('../../../db/migrations/542_hub_tables.js')
const { up: up543 } = await import('../../../db/migrations/543_hub_promotions.js')
const { up: up570 } = await import('../../../db/migrations/570_hub_people_owner_policy.js')
const { up: up582 } = await import('../../../db/migrations/582_hub_providers.js')
const { up: up583 } = await import('../../../db/migrations/583_hub_provider_hooks.js')
const { up: up587 } = await import('../../../db/migrations/587_hub_location_builds.js')
const { up: up591 } = await import('../../../db/migrations/591_hub_upkeep_registries.js')
const { up: up596, down: down596 } = await import('../../../db/migrations/596_hub_location_cost.js')
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { AgentError } = await import('../../../services/hub/docker/agent-client.js')
const spot = await import('../../../services/hub/location/spot.js')
const watch = await import('../../../services/hub/location/spot-watch.js')
const replace = await import('../../../services/hub/location/machine-replace.js')
const resize = await import('../../../services/hub/location/resize.js')
const rightsize = await import('../../../services/hub/location/rightsize.js')
const upkeep = await import('../../../services/hub/location/upkeep.js')
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const { sealSecret } = await import('../../../services/hub/secrets.js')

sqliteCompat()
process.env.ENCRYPTION_KEY = 'c'.repeat(64)

const ACTOR = '11111111-1111-4111-8111-111111111111'
const NOW = Date.parse('2026-11-30T12:00:00Z') // a Monday
const FP_OLD = `sha256:${'a'.repeat(64)}`
const FP_NEW = `sha256:${'b'.repeat(64)}`

let db: Knex
let buildId = 0
let driverId = 0
let appId = 0
let devEnv = 0
let instanceId = 0
let eipId = 0

beforeAll(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.db = db
  await up542(db)
  await up543(db)
  await up570(db)
  await up582(db)
  await up583(db)
  await up587(db)
  await up591(db)
  await up596(db)
})
afterAll(async () => {
  await db.destroy()
})

async function resource(type: string, externalId: string, name: string): Promise<number> {
  const [id] = (await db('nivaro_hub_resources').insert({
    connection_id: 4,
    provider: 'aws',
    type,
    external_id: externalId,
    name,
    scope: 'shared',
    desired: JSON.stringify({ name }),
    observed: JSON.stringify({ fields: {} }),
    refs: '[]',
    tags: '{}'
  })) as number[]
  return id
}

async function seed(market: 'spot' | null) {
  for (const t of [
    'nivaro_hub_location_builds',
    'nivaro_hub_location_upkeep',
    'nivaro_hub_location_spot',
    'nivaro_hub_rightsize_dismissals',
    'nivaro_hub_drivers',
    'nivaro_hub_placements',
    'nivaro_hub_environments',
    'nivaro_hub_apps',
    'nivaro_hub_resources'
  ])
    await db(t).del()
  instanceId = await resource('aws.ec2_instance', 'i-old', 'nvr-east')
  eipId = await resource('aws.elastic_ip', 'eipalloc-1', 'nvr-east-ip')
  buildId = await insertLocationBuild({
    key: 'east',
    connection_id: 4,
    kind: 'build',
    driver_id: null,
    status: 'ready',
    plan: {
      input: {
        name: 'East box',
        region: 'us-east-1',
        instance_type: 't3.medium',
        agent_version: '0.2.8',
        connection_id: 4,
        ...(market ? { market } : {})
      },
      steps: [
        {
          key: 'machine',
          roles: ['instance', 'elastic_ip'],
          ops: [
            {
              action: 'create',
              type: 'aws.ec2_instance',
              fields: {
                region: 'us-east-1',
                name: 'nvr-east',
                instance_type: 't3.medium',
                image_id: 'ami-0old',
                subnet: { resourceId: 21 },
                ...(market ? { market } : {})
              }
            },
            {
              action: 'create',
              type: 'aws.elastic_ip',
              fields: { name: 'nvr-east-ip', instance: { resourceId: -1 } }
            }
          ]
        }
      ]
    },
    plan_hash: 'h'.repeat(64),
    made: {
      resources: { instance: instanceId, elastic_ip: eipId },
      adopted: [],
      change_ids: {},
      instance_id: 'i-old',
      elastic_ip: '198.51.100.7',
      fingerprint: FP_OLD,
      token_sealed: sealSecret('old-token') as string
    },
    steps: [],
    created_by: null
  })
  ;[driverId] = (await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'east',
    config: JSON.stringify({
      agent_url: 'https://198.51.100.7:7480',
      agent_fingerprint: FP_OLD,
      suspended: true
    }),
    secret: null,
    location_build_id: buildId
  })) as number[]
  await db('nivaro_hub_location_builds').where({ id: buildId }).update({ driver_id: driverId })
  ;[appId] = (await db('nivaro_hub_apps').insert({ key: 'acme', name: 'Acme' })) as number[]
  const [placement] = (await db('nivaro_hub_placements').insert({
    kind: 'dedicated',
    driver_id: driverId,
    target: JSON.stringify({ stack: 'acme-dev' })
  })) as number[]
  // A dev environment marked "not production", then production elsewhere (no placement).
  ;[devEnv] = (await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'dev',
    position: 0,
    production: false,
    base_url: 'https://dev.acme.example.com',
    placement_id: placement
  })) as number[]
  await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'prod',
    position: 1,
    base_url: 'https://acme.example.com'
  })
}

const frameFakes = {
  freeze: async () => null,
  windows: async () => null,
  openIncidentApps: async () => new Set<number>(),
  runsInProgress: async () => [] as string[]
}

describe('migration 596', () => {
  it('creates both tables once, safe to run twice; down drops them', async () => {
    await up596(db)
    expect(await db.schema.hasTable('nivaro_hub_location_spot')).toBe(true)
    expect(await db.schema.hasTable('nivaro_hub_rightsize_dismissals')).toBe(true)
    await down596(db)
    expect(await db.schema.hasTable('nivaro_hub_location_spot')).toBe(false)
    await up596(db)
    await up596(db)
    expect(await db.schema.hasTable('nivaro_hub_rightsize_dismissals')).toBe(true)
  })
})

describe('spot refusals, both directions', () => {
  beforeEach(() => seed('spot'))

  it('a spot location is known by its driver', async () => {
    expect(await spot.spotLocationOfDriver(driverId)).toMatchObject({
      buildId,
      name: 'East box'
    })
    await db('nivaro_hub_location_builds')
      .where({ id: buildId })
      .update({ plan: JSON.stringify({ input: { name: 'East box' } }) })
    expect(await spot.spotLocationOfDriver(driverId)).toBeNull()
  })

  it('placing production on a spot location is refused; "not production" is allowed', async () => {
    const prod = (await db('nivaro_hub_environments').where({ key: 'prod' }).first('id')).id
    const refused = await spot.spotEnvironmentRefusal(prod, driverId)
    expect(refused).toMatchObject({ status: 409, code: 'SPOT_PRODUCTION' })
    expect(refused?.message).toContain('prod')
    expect(await spot.spotEnvironmentRefusal(devEnv, driverId)).toBeNull()
    // Turning the dev environment's flag to production (or back to automatic) is refused too.
    expect(
      await spot.spotPlacementRefusal(driverId, [
        { id: devEnv, app_id: appId, key: 'dev', position: 0, production: true }
      ])
    ).toMatchObject({ code: 'SPOT_PRODUCTION' })
    // A move onto the spot placement.
    const placement = (await db('nivaro_hub_placements').first('id')).id
    expect(
      await spot.spotMoveRefusal(prod, { kind: 'dedicated', placement_id: placement })
    ).toMatchObject({
      code: 'SPOT_PRODUCTION'
    })
  })

  it('an on-demand location never refuses', async () => {
    await seed(null)
    const prod = (await db('nivaro_hub_environments').where({ key: 'prod' }).first('id')).id
    expect(await spot.spotEnvironmentRefusal(prod, driverId)).toBeNull()
  })

  it('planning a spot machine for a location that carries production is refused', async () => {
    await seed(null)
    // Make the dev environment count as production (flag back to automatic, last of its own).
    await db('nivaro_hub_environments').where({ key: 'prod' }).del()
    await db('nivaro_hub_environments').where({ id: devEnv }).update({ production: null })
    const plan = await replace.planReplaceMachine(
      buildId,
      { market: 'spot' },
      {
        ...frameFakes,
        planDeps: { resolveAmi: async () => 'ami-0new', spotPrice: async () => 0.0125 },
        price: async () => 3037,
        unreleasedImages: () => []
      }
    )
    expect(plan.blockers[0]).toMatchObject({ code: 'SPOT_PRODUCTION' })
    expect(plan.blockers[0].message).toContain('acme/dev')
    // On demand, the same location plans fine (the suspension aside).
    const od = await replace.planReplaceMachine(
      buildId,
      {},
      {
        ...frameFakes,
        planDeps: { resolveAmi: async () => 'ami-0new' },
        price: async () => 3037,
        unreleasedImages: () => []
      }
    )
    expect(od.blockers.map((b) => b.code)).toEqual(['LOCATION_SUSPENDED'])
  })
})

describe('spot watch → degraded → Retry machine', () => {
  beforeEach(() => seed('spot'))

  it('an interruption marks the location degraded and tells people once; back tells again', async () => {
    const notices: string[] = []
    let seen: { status: string; reason: string | null } | null = { status: 'running', reason: null }
    const deps = {
      now: () => new Date(NOW),
      readInstance: async () => seen,
      productionOn: async () => [] as string[],
      appsOn: async () => [appId],
      machineRunLive: async () => false,
      notify: (async (_p: unknown, n: { subject: string }) => {
        notices.push(n.subject)
        return 1
      }) as never
    }
    let r = await watch.spotWatchTick(deps)
    expect(r).toMatchObject({ checked: 1, interrupted: [] })
    expect((await watch.readSpotRow(buildId))?.state).toBe('running')

    seen = { status: 'stopped', reason: 'Server.SpotInstanceShutdown' }
    r = await watch.spotWatchTick(deps)
    expect(r.interrupted).toEqual([buildId])
    const row = await watch.readSpotRow(buildId)
    expect(row).toMatchObject({
      state: 'interrupted',
      instance_state: 'stopped',
      reason: 'Server.SpotInstanceShutdown',
      interruptions: 1
    })
    expect(notices).toEqual(['Deploy location East box was stopped by AWS (spot)'])
    // Still stopped: no second notice.
    await watch.spotWatchTick(deps)
    expect(notices).toHaveLength(1)

    seen = { status: 'running', reason: null }
    r = await watch.spotWatchTick(deps)
    expect(r.back).toEqual([buildId])
    expect(notices[1]).toBe('Deploy location East box is running again')
  })

  it('flags production on a spot location once (the backstop)', async () => {
    const notices: string[] = []
    const deps = {
      now: () => new Date(NOW),
      readInstance: async () => ({ status: 'running', reason: null }),
      productionOn: async () => ['acme/dev'],
      appsOn: async () => [appId],
      machineRunLive: async () => false,
      notify: (async (_p: unknown, n: { subject: string }) => {
        notices.push(n.subject)
        return 1
      }) as never
    }
    expect((await watch.spotWatchTick(deps)).production).toEqual([buildId])
    expect((await watch.spotWatchTick(deps)).production).toEqual([])
    expect(notices).toEqual(['Production on spot deploy location East box'])
    expect((await watch.readSpotRow(buildId))?.production_on_spot).toBe(true)
  })

  it('Retry machine on an interrupted location: a new machine, re-pinned, stacks applied', async () => {
    // The spot watch said interrupted: the closed window and the suspension do not hold it back.
    await db('nivaro_hub_location_spot').insert({
      build_id: buildId,
      driver_id: driverId,
      state: 'interrupted',
      instance_state: 'stopped',
      interruptions: 1
    })
    await upkeep.saveUpkeepSettings(
      driverId,
      { window: { ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' } },
      ACTOR
    )
    const carriedCalls: Array<{ ops: unknown[] }> = []
    const newBox = await resource('aws.ec2_instance', 'i-new', 'nvr-east')
    const applied: number[] = []
    const notices: string[] = []
    let t = NOW
    const deps = {
      ...frameFakes,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
      planDeps: { resolveAmi: async () => 'ami-0new', spotPrice: async () => 0.0125 },
      price: async () => 3037,
      unreleasedImages: () => [],
      actorFor: async () => ({ id: ACTOR, isAdmin: true, via: 'session' as const }),
      carried: async (run: { req: { ops: unknown[] } }) => {
        carriedCalls.push({ ops: run.req.ops })
        return { status: 'applied' as const, changeId: carriedCalls.length }
      },
      createdBy: async () => newBox,
      banner: async (_e: unknown, b: Record<string, unknown>) =>
        'clear' in b ? ('cleared' as const) : ('shown' as const),
      notify: (async (_p: unknown, n: { subject: string }) => {
        notices.push(n.subject)
        return 1
      }) as never,
      applyStack: async (envId: number) => {
        applied.push(envId)
        return 99
      },
      location: {
        reads: {
          fingerprint: async () => FP_NEW,
          consoleTail: async () => '',
          certificateStatus: async () => null
        },
        agent: {
          enrolHealth: async () => ({ mode: 'enrol', agent_version: '0.2.8' }),
          enrol: async () => ({ ok: true }),
          health: async () => ({ agent_version: '0.2.8' })
        } as never
      }
    }
    const plan = await replace.planReplaceMachine(buildId, { market: 'on_demand' }, deps as never)
    expect(plan.recovery).toBe(true)
    expect(plan.blockers).toEqual([])
    expect(plan.to).toEqual({ instance_type: 't3.medium', market: 'on_demand' })
    await expect(
      replace.startReplaceMachine(
        buildId,
        { market: 'on_demand' },
        plan.plan_hash,
        'nope',
        ACTOR,
        deps as never
      )
    ).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' })
    const started = await replace.startReplaceMachine(
      buildId,
      { market: 'on_demand' },
      plan.plan_hash,
      'east',
      ACTOR,
      deps as never
    )
    await started.done
    const row = await readLocationBuild(started.id)
    expect(row?.status).toBe('ready')
    expect(row?.error_code).toBeNull()
    expect(row?.steps.map((s) => `${s.key}:${s.status}`)).toEqual([
      'notify:done',
      'banner:done',
      'machine:done',
      'retire:done',
      'wait:done',
      'pin:done',
      'enrol:done',
      'repin:done',
      'stacks:done',
      'banner_clear:done'
    ])
    // The machine change: a new on-demand instance from the build's own op, the address moved.
    const [machineOps, retireOps] = carriedCalls.map((c) => c.ops) as Array<
      Array<Record<string, unknown>>
    >
    expect(machineOps[0]).toMatchObject({
      action: 'create',
      type: 'aws.ec2_instance',
      fields: { instance_type: 't3.medium', image_id: 'ami-0new', subnet: { resourceId: 21 } }
    })
    expect((machineOps[0].fields as Record<string, unknown>).market).toBeUndefined()
    expect(machineOps[1]).toEqual({
      action: 'update',
      resourceId: eipId,
      fields: { instance: { resourceId: -1 } }
    })
    expect(retireOps).toEqual([{ action: 'delete', resourceId: instanceId }])
    // The driver pins the new machine, the suspension is lifted, the build follows it.
    const drv = await db('nivaro_hub_drivers').where({ id: driverId }).first()
    expect(JSON.parse(drv.config)).toMatchObject({ agent_fingerprint: FP_NEW, suspended: false })
    expect(drv.secret).toBe(row?.made.token_sealed)
    const build = await readLocationBuild(buildId)
    expect(build?.made.resources.instance).toBe(newBox)
    expect(build?.made.instance_id).toBe('i-new')
    expect(build?.made.fingerprint).toBe(FP_NEW)
    expect((build?.plan as { input: { market?: string } }).input.market).toBeUndefined()
    expect((await watch.readSpotRow(buildId))?.state).toBe('running')
    expect(applied).toEqual([devEnv])
    expect(notices).toContain('Deploy location East box has a new machine')
  })
})

describe('resize: the plan gates and the run', () => {
  beforeEach(() => seed(null))
  const base = (over: Record<string, unknown> = {}) => ({
    ...frameFakes,
    price: async (_k: string, type: string) => (type === 't3.small' ? 1518 : 3037),
    healthyStacks: async () => ['acme-dev'],
    ...over
  })

  it('only inside the window, never during a freeze or an incident', async () => {
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify({ agent_fingerprint: FP_OLD }) })
    let plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      base() as never
    )
    expect(plan).toMatchObject({
      from_type: 't3.medium',
      to_type: 't3.small',
      monthly_cents_now: 3037,
      monthly_cents_after: 1518,
      downtime: { min_minutes: 3, max_minutes: 6 },
      blockers: []
    })
    // Sundays 02:00–04:00 UTC: closed on a Monday at noon — no override exists.
    await upkeep.saveUpkeepSettings(
      driverId,
      { window: { ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' } },
      ACTOR
    )
    plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      base({ now: () => NOW }) as never
    )
    expect(plan.blockers.map((b) => b.code)).toEqual(['OUTSIDE_WINDOW'])
    await expect(
      resize.startResize(
        buildId,
        { target: 'machine', to_type: 't3.small' },
        plan.plan_hash,
        ACTOR,
        base({ now: () => NOW }) as never
      )
    ).rejects.toMatchObject({ code: 'OUTSIDE_WINDOW', status: 409 })
    await upkeep.saveUpkeepSettings(driverId, { window: null }, ACTOR)
    plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      base({
        freeze: async () => ({ status: 409, code: 'FROZEN', message: 'frozen', freeze: {} }),
        openIncidentApps: async () => new Set([appId])
      }) as never
    )
    expect(plan.blockers.map((b) => b.code)).toEqual(['FROZEN', 'INCIDENT_OPEN'])
  })

  it('refuses a spot machine, another CPU kind and the same type', async () => {
    await seed('spot')
    let plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      base() as never
    )
    expect(plan.blockers[0].code).toBe('SPOT_TYPE_FIXED')
    await seed(null)
    plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't4g.medium' },
      base() as never
    )
    expect(plan.blockers[0]).toMatchObject({ code: 'BAD_TYPE' })
    await expect(
      resize.planResize(buildId, { target: 'machine', to_type: 't3.medium' }, base() as never)
    ).rejects.toMatchObject({ code: 'SAME_MACHINE' })
    await expect(
      resize.planResize(buildId, { target: 'database', to_type: 'db.t3.small' }, base() as never)
    ).rejects.toMatchObject({ code: 'NO_DATABASE' })
  })

  it('runs the type change, waits for the same pinned agent and follows the new type', async () => {
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify({ agent_fingerprint: FP_OLD }) })
    let t = NOW
    const ops: unknown[] = []
    let calls = 0
    const deps = base({
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
      actorFor: async () => ({ id: ACTOR, isAdmin: true, via: 'session' as const }),
      carried: async (run: { req: { ops: unknown[] }; origin: unknown }) => {
        ops.push(...run.req.ops)
        expect(run.origin).toBeNull()
        return { status: 'applied' as const, changeId: 7 }
      },
      // Down twice while it restarts, then it answers over the pinned certificate.
      health: async () => {
        calls++
        if (calls < 3) throw new AgentError('AGENT_UNREACHABLE', 0, 'down')
        return {}
      },
      listStacks: async () => [{ name: 'acme-dev' }],
      stack: async (_d: unknown, name: string) => ({
        name,
        state: 'converged',
        services: [{ name: 'web', replicas: { desired: 1, running: 1 } }]
      }),
      smoke: async () => null,
      banner: async (_e: unknown, b: Record<string, unknown>) =>
        'clear' in b ? 'cleared' : 'shown',
      notify: async () => 1
    })
    const plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      deps as never
    )
    const started = await resize.startResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      plan.plan_hash,
      ACTOR,
      deps as never
    )
    await started.done
    const row = await readLocationBuild(started.id)
    expect(row?.status).toBe('ready')
    expect(ops).toEqual([
      { action: 'update', resourceId: instanceId, fields: { instance_type: 't3.small' } }
    ])
    const build = await readLocationBuild(buildId)
    expect((build?.plan as { input: { instance_type: string } }).input.instance_type).toBe(
      't3.small'
    )
  })

  it('another certificate after the restart suspends the location', async () => {
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify({ agent_fingerprint: FP_OLD }) })
    const deps = base({
      actorFor: async () => ({ id: ACTOR, isAdmin: true, via: 'session' as const }),
      carried: async () => ({ status: 'applied' as const, changeId: 8 }),
      health: async () => {
        throw new AgentError('PIN_MISMATCH', 0, 'pin')
      },
      banner: async () => 'shown',
      notify: async () => 1
    })
    const plan = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      deps as never
    )
    const started = await resize.startResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      plan.plan_hash,
      ACTOR,
      deps as never
    )
    await started.done
    expect((await readLocationBuild(started.id))?.error_code).toBe('AGENT_FINGERPRINT_CHANGED')
    const drv = await db('nivaro_hub_drivers').where({ id: driverId }).first('config')
    expect(JSON.parse(drv.config).suspended).toBe(true)
  })
})

describe('right-sizing with fixture samples and dismissals', () => {
  beforeEach(() => seed(null))

  const points = (days: number, cores: number, mb: number) => {
    const out: Array<{ at: Date; cores: number; memory_mb: number }> = []
    for (let t = NOW - days * 86_400_000; t < NOW; t += 15 * 60_000)
      out.push({ at: new Date(t), cores, memory_mb: mb })
    return out
  }

  it('suggests from 14+ days, says why not before, and hides a dismissed suggestion', async () => {
    const deps = (days: number) => ({
      now: () => new Date(NOW),
      machinePoints: async () => points(days, 0.2, 600),
      price: async (_k: string, t: string) =>
        ({ 't3.medium': 3037, 't3.small': 1518, 't4g.medium': 2453, 't3.large': 6074 })[t] ?? null,
      images: async () => 'check' as const
    })
    const short = await rightsize.locationRightsizing(buildId, deps(10))
    expect(short?.targets[0]).toMatchObject({
      kind: 'machine',
      enough_data: false,
      suggestions: []
    })
    expect(short?.targets[0].note).toMatch(/at least 14/)

    const full = await rightsize.locationRightsizing(buildId, deps(20))
    expect(full?.targets[0].suggestions.map((s) => s.id)).toEqual([
      'smaller:t3.small',
      'graviton:t4g.medium'
    ])
    await rightsize.dismissSuggestion({
      target_kind: 'machine',
      target_id: instanceId,
      suggestion: 'smaller:t3.small',
      days: 30,
      by: ACTOR,
      now: new Date(NOW)
    })
    const after = await rightsize.locationRightsizing(buildId, deps(20))
    expect(after?.targets[0].suggestions.map((s) => s.id)).toEqual(['graviton:t4g.medium'])
    expect(after?.targets[0].dismissed).toEqual([
      { id: 'smaller:t3.small', until: new Date(NOW + 30 * 86_400_000).toISOString() }
    ])
    await expect(
      rightsize.dismissSuggestion({
        target_kind: 'machine',
        target_id: instanceId,
        suggestion: 'bogus',
        by: ACTOR
      })
    ).rejects.toMatchObject({ code: 'BAD_INPUT' })
    expect(
      await rightsize.restoreSuggestion({
        target_kind: 'machine',
        target_id: instanceId,
        suggestion: 'smaller:t3.small'
      })
    ).toBe(true)
  })
})
