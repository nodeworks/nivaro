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
const { up: up552 } = await import('../../../db/migrations/552_hub_shared_deployments.js')
const { up: up553 } = await import('../../../db/migrations/553_hub_moves.js')
const { rebootLiveOn } = await import('../../../services/hub/location/reboot-live.js')
const { assertLocationOps, judgeOrigin } = await import(
  '../../../services/hub/providers/engine/gates.js'
)
const { planFor } = await import('../../../services/hub/move/run.js')
const { placeEnvironment } = await import('../../../services/hub/placement/regions.js')
const { placeOnShared } = await import('../../../services/hub/shared/place.js')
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
  await up552(db)
  await up553(db)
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
        agent_version: '0.2.6',
        connection_id: 4,
        tls_mode: 'letsencrypt',
        acme_email: 'ops@example.com',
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
      wildcard_domain: 'apps.example.com',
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

describe('spot watch', () => {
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
})

describe('spot refusals: the one check, from every service entry', () => {
  beforeEach(() => seed('spot'))

  const prodId = async () =>
    (await db('nivaro_hub_environments').where({ key: 'prod' }).first('id')).id as number

  it('a spot location is known by its driver (and while a spot machine replaces it)', async () => {
    expect(await spot.spotLocationOfDriver(driverId)).toMatchObject({ buildId, name: 'East box' })
    await db('nivaro_hub_location_builds')
      .where({ id: buildId })
      .update({ plan: JSON.stringify({ input: { name: 'East box' } }) })
    expect(await spot.spotLocationOfDriver(driverId)).toBeNull()
    await insertLocationBuild({
      key: 'east-machine-1',
      connection_id: 4,
      kind: 'machine_replace',
      driver_id: driverId,
      status: 'running',
      plan: { to: { instance_type: 't3.medium', market: 'spot' } },
      plan_hash: 'h'.repeat(64),
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: [],
      created_by: null
    })
    expect(await spot.spotLocationOfDriver(driverId)).toMatchObject({ buildId })
  })

  it('judges the whole app: the written one, a sibling flag, a delete', async () => {
    const prod = await prodId()
    expect(await spot.spotEnvironmentRefusal(prod, driverId)).toMatchObject({
      status: 409,
      code: 'SPOT_PRODUCTION'
    })
    expect(await spot.spotEnvironmentRefusal(devEnv, driverId)).toBeNull()
    // dev flag back to automatic, prod still after it: dev is not production; deleting prod
    // makes dev the last one: production on spot.
    await db('nivaro_hub_environments').where({ id: devEnv }).update({ production: null })
    expect(await spot.spotProductionRefusal(appId, [])).toBeNull()
    expect(await spot.spotProductionRefusal(appId, [{ remove: prod }])).toMatchObject({
      code: 'SPOT_PRODUCTION'
    })
    // A new environment flagged production placed BEFORE dev makes dev "onward".
    expect(
      await spot.spotProductionRefusal(appId, [
        { env: { id: -1, key: 'live-eu', position: -1, production: true } }
      ])
    ).toMatchObject({ code: 'SPOT_PRODUCTION' })
    // An archived environment never counts.
    await db('nivaro_hub_environments').where({ id: devEnv }).update({ status: 'archived' })
    expect(await spot.spotProductionRefusal(appId, [{ remove: prod }])).toBeNull()
  })

  it('the move service refuses (the route, rebalance and every caller go through it)', async () => {
    const placement = (await db('nivaro_hub_placements').first('id')).id
    await expect(
      planFor(await prodId(), { kind: 'dedicated', placement_id: placement })
    ).rejects.toMatchObject({ code: 'SPOT_PRODUCTION' })
  })

  it('a host placement and a shared placement refuse', async () => {
    await expect(placeEnvironment(await prodId(), driverId, 'acme-prod')).rejects.toMatchObject({
      code: 'SPOT_PRODUCTION'
    })
    const [sharedId] = (await db('nivaro_hub_shared_deployments').insert({
      key: 'pool-a',
      name: 'Pool A',
      mode: 'docker',
      driver_id: driverId,
      link_url: 'https://pool-a.example.com',
      status: 'active'
    })) as number[]
    await expect(
      placeOnShared(
        await prodId(),
        { shared_id: sharedId, database_id: 1, first_admin: { email: 'ada@example.com' } },
        ACTOR
      )
    ).rejects.toMatchObject({ code: 'SPOT_PRODUCTION' })
  })

  it('an on-demand location never refuses', async () => {
    await seed(null)
    expect(await spot.spotEnvironmentRefusal(await prodId(), driverId)).toBeNull()
  })
})

// ── Retry machine ──

type Seen = {
  status: string
  reason: string | null
  spot_request: string | null
  public_ip: string | null
}

function replaceDeps(o: {
  boxes: Record<string, Seen | null>
  requests?: Record<string, string | null>
  carried?: (run: { req: { ops: unknown[] }; origin: unknown }, n: number) => unknown
  deployStatus?: string
  notices?: string[]
  applied?: Array<{ envId: number; liveRow: number | null }>
  calls?: Array<{ ops: unknown[]; origin: unknown }>
  newBox?: () => number
  enrol?: () => Promise<unknown>
}) {
  let t = NOW
  let n = 0
  return {
    ...frameFakes,
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
    pollMs: 1000,
    planDeps: { resolveAmi: async () => 'ami-0new', spotPrice: async () => 0.0125 },
    price: async () => 3037,
    unreleasedImages: () => [],
    actorFor: async () => ({ id: ACTOR, isAdmin: true, via: 'session' as const }),
    readInstance: async (_c: number, _r: string, ext: string) => o.boxes[ext] ?? null,
    spotRequest: async (_c: number, _r: string, id: string) => o.requests?.[id] ?? null,
    carried: async (run: { req: { ops: unknown[] }; origin: unknown }) => {
      n++
      o.calls?.push({ ops: run.req.ops, origin: run.origin })
      return (o.carried?.(run, n) as never) ?? { status: 'applied' as const, changeId: n }
    },
    createdBy: async () => (o.newBox ? o.newBox() : null),
    banner: async (_e: unknown, b: Record<string, unknown>) =>
      'clear' in b ? ('cleared' as const) : ('shown' as const),
    notify: (async (_p: unknown, x: { subject: string }) => {
      o.notices?.push(x.subject)
      return 1
    }) as never,
    // The real gate a stack write meets (docker/run-step.ts): this run must not hold it back.
    applyStack: async (envId: number) => {
      o.applied?.push({ envId, liveRow: await rebootLiveOn(driverId) })
      return 99
    },
    deployStatus: async () => o.deployStatus ?? 'success',
    location: {
      reads: {
        fingerprint: async () => FP_NEW,
        consoleTail: async () => '',
        certificateStatus: async () => null
      },
      agent: {
        enrolHealth: async () => ({ mode: 'enrol', agent_version: '0.2.8' }),
        enrol: async () => (o.enrol ? o.enrol() : { ok: true }),
        health: async () => ({ agent_version: '0.2.8' })
      } as never
    }
  }
}

describe('Retry machine', () => {
  beforeEach(() => seed('spot'))

  async function interrupted() {
    // The watch's row alone proves nothing: the plan reads the box live.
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
  }

  it('recovery comes from the live box only, never from the watch row or a manual stop', async () => {
    await interrupted()
    const byHand = await replace.planReplaceMachine(
      buildId,
      {},
      replaceDeps({
        boxes: {
          'i-old': {
            status: 'stopped',
            reason: 'Client.UserInitiatedShutdown',
            spot_request: 'sir-1',
            public_ip: null
          }
        }
      }) as never
    )
    expect(byHand.recovery).toBe(false)
    expect(byHand.blockers.map((b) => b.code)).toContain('OUTSIDE_WINDOW')
    const back = await replace.planReplaceMachine(
      buildId,
      {},
      replaceDeps({
        boxes: {
          'i-old': { status: 'running', reason: null, spot_request: 'sir-1', public_ip: null }
        }
      }) as never
    )
    expect(back.recovery).toBe(false)
    const aws = await replace.planReplaceMachine(
      buildId,
      {},
      replaceDeps({
        boxes: {
          'i-old': {
            status: 'stopped',
            reason: 'Server.SpotInstanceShutdown',
            spot_request: 'sir-1',
            public_ip: null
          }
        }
      }) as never
    )
    expect(aws.recovery).toBe(true)
    expect(aws.blockers).toEqual([])
    // The new box boots this release's agent; the location was built with 0.2.6.
    expect(aws.agent_version).not.toBe('0.2.6')
    expect(aws.agent_was).toBe('0.2.6')
    expect(aws.plan_hash).not.toBe(byHand.plan_hash)
  })

  it('proves the new box first, moves the address, proves the old one gone, applies the stacks', async () => {
    await interrupted()
    const newBox = await resource('aws.ec2_instance', 'i-new', 'nvr-east')
    const calls: Array<{ ops: unknown[]; origin: unknown }> = []
    const applied: Array<{ envId: number; liveRow: number | null }> = []
    const notices: string[] = []
    const boxes: Record<string, Seen | null> = {
      'i-old': {
        status: 'stopped',
        reason: 'Server.SpotInstanceShutdown',
        spot_request: 'sir-1',
        public_ip: null
      },
      'i-new': { status: 'running', reason: null, spot_request: null, public_ip: '203.0.113.9' }
    }
    const deps = replaceDeps({
      boxes,
      requests: { 'sir-1': 'cancelled' },
      calls,
      applied,
      notices,
      newBox: () => newBox,
      carried: (_run, n) => {
        // The retire change terminates the old box.
        if (n === 3) boxes['i-old'] = null
        return undefined
      }
    })
    const plan = await replace.planReplaceMachine(buildId, { market: 'on_demand' }, deps as never)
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
    // Change the box between plan and start: the live read moves the hash (STALE_PLAN).
    boxes['i-old'] = { status: 'running', reason: null, spot_request: 'sir-1', public_ip: null }
    await expect(
      replace.startReplaceMachine(
        buildId,
        { market: 'on_demand' },
        plan.plan_hash,
        'east',
        ACTOR,
        deps as never
      )
    ).rejects.toMatchObject({ code: 'STALE_PLAN' })
    boxes['i-old'] = {
      status: 'stopped',
      reason: 'Server.SpotInstanceShutdown',
      spot_request: 'sir-1',
      public_ip: null
    }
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
    expect(row?.error_code).toBeNull()
    expect(row?.status).toBe('ready')
    expect(row?.steps.map((s) => `${s.key}:${s.status}`)).toEqual([
      'notify:done',
      'banner:done',
      'machine:done',
      'wait:done',
      'pin:done',
      'enrol:done',
      'move:done',
      'retire:done',
      'repin:done',
      'stacks:done',
      'banner_clear:done'
    ])
    // Every write is carried with the location origin on the run's own row.
    expect(calls.map((c) => c.origin)).toEqual([
      { kind: 'location', buildId: started.id },
      { kind: 'location', buildId: started.id },
      { kind: 'location', buildId: started.id }
    ])
    const [machineOps, moveOps, retireOps] = calls.map((c) => c.ops) as Array<
      Array<Record<string, unknown>>
    >
    const f = machineOps[0].fields as Record<string, unknown>
    expect(machineOps[0]).toMatchObject({ action: 'create', type: 'aws.ec2_instance' })
    expect(f).toMatchObject({
      instance_type: 't3.medium',
      image_id: 'ami-0new',
      subnet: { resourceId: 21 }
    })
    expect(f.market).toBeUndefined()
    // The new box boots this release's agent with a real enrol hash, not the build's own script.
    expect(String(f.user_data)).not.toContain('0'.repeat(64))
    expect(String(f.user_data)).toMatch(/HUB_AGENT_ENROL_HASH: "[0-9a-f]{64}"/)
    expect(moveOps).toEqual([
      { action: 'update', resourceId: eipId, fields: { instance: { resourceId: newBox } } }
    ])
    expect(retireOps).toEqual([{ action: 'delete', resourceId: instanceId }])
    // Apply now ran with no live machine run holding stack writes back (H1).
    expect(applied).toEqual([{ envId: devEnv, liveRow: null }])
    const drv = await db('nivaro_hub_drivers').where({ id: driverId }).first()
    expect(JSON.parse(drv.config)).toMatchObject({ agent_fingerprint: FP_NEW, suspended: false })
    const build = await readLocationBuild(buildId)
    expect(build?.made.resources.instance).toBe(newBox)
    expect(build?.made.instance_id).toBe('i-new')
    expect((build?.plan as { input: { agent_version: string } }).input.agent_version).not.toBe(
      '0.2.6'
    )
    expect(notices).toContain('Deploy location East box has a new machine')
  })

  it('an old box that cannot be proven gone stops the run before any stack (never two writers)', async () => {
    const newBox = await resource('aws.ec2_instance', 'i-new', 'nvr-east')
    const applied: Array<{ envId: number; liveRow: number | null }> = []
    const deps = replaceDeps({
      boxes: {
        'i-old': { status: 'running', reason: null, spot_request: 'sir-1', public_ip: null },
        'i-new': { status: 'running', reason: null, spot_request: null, public_ip: '203.0.113.9' }
      },
      applied,
      newBox: () => newBox,
      carried: (_run, n) =>
        n === 3
          ? { status: 'failed', changeId: 3, code: 'THROTTLED', message: 'slow down' }
          : undefined
    })
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({
        config: JSON.stringify({ agent_fingerprint: FP_OLD, wildcard_domain: 'apps.example.com' })
      })
    const plan = await replace.planReplaceMachine(buildId, { market: 'on_demand' }, deps as never)
    expect(plan.blockers).toEqual([])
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
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('OLD_MACHINE_LIVE')
    expect(applied).toEqual([])
    // The driver still pins the old box: nothing was handed to the new one.
    const drv = await db('nivaro_hub_drivers').where({ id: driverId }).first()
    expect(JSON.parse(drv.config).agent_fingerprint).toBe(FP_OLD)
  })

  it('a planned replacement whose new box never enrols leaves the old box serving', async () => {
    const newBox = await resource('aws.ec2_instance', 'i-new', 'nvr-east')
    const calls: Array<{ ops: unknown[]; origin: unknown }> = []
    const deps = replaceDeps({
      boxes: {
        'i-old': { status: 'running', reason: null, spot_request: 'sir-1', public_ip: null },
        'i-new': { status: 'running', reason: null, spot_request: null, public_ip: '203.0.113.9' }
      },
      calls,
      newBox: () => newBox,
      enrol: async () => {
        throw Object.assign(new Error('refused'), { code: 'ENROL_FAILED' })
      }
    })
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({
        config: JSON.stringify({ agent_fingerprint: FP_OLD, wildcard_domain: 'apps.example.com' })
      })
    const plan = await replace.planReplaceMachine(
      buildId,
      { instance_type: 't3.large' },
      deps as never
    )
    const started = await replace.startReplaceMachine(
      buildId,
      { instance_type: 't3.large' },
      plan.plan_hash,
      'east',
      ACTOR,
      deps as never
    )
    await started.done
    expect((await readLocationBuild(started.id))?.error_code).toBe('ENROL_FAILED')
    // Only the new box was made: no address move, no retire.
    expect(calls).toHaveLength(1)
  })

  it('a stack whose Apply now fails ends the run failed, not ready', async () => {
    await interrupted()
    const newBox = await resource('aws.ec2_instance', 'i-new', 'nvr-east')
    const boxes: Record<string, Seen | null> = {
      'i-old': null,
      'i-new': { status: 'running', reason: null, spot_request: null, public_ip: '203.0.113.9' }
    }
    const deps = replaceDeps({ boxes, newBox: () => newBox, deployStatus: 'failed' })
    const plan = await replace.planReplaceMachine(buildId, {}, deps as never)
    const started = await replace.startReplaceMachine(
      buildId,
      {},
      plan.plan_hash,
      'east',
      ACTOR,
      deps as never
    )
    await started.done
    const row = await readLocationBuild(started.id)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('STACKS_FAILED')
  })
})

describe('the location gate for machine runs', () => {
  beforeEach(() => seed(null))

  it('a machine run changes only its own parts, the way its kind may', async () => {
    const id = await insertLocationBuild({
      key: 'east-machine-9',
      connection_id: 4,
      kind: 'machine_replace',
      driver_id: driverId,
      status: 'running',
      plan: {},
      plan_hash: 'h'.repeat(64),
      made: { resources: { elastic_ip: eipId, retire_1: instanceId }, adopted: [], change_ids: {} },
      steps: [],
      created_by: null
    })
    const origin = { kind: 'location' as const, buildId: id }
    const base = { scope: 'shared' as const, appId: null, environmentId: null }
    await expect(
      judgeOrigin(origin, {
        ...base,
        actions: ['update'],
        resourceIds: [eipId],
        fieldKeys: [['instance']]
      })
    ).resolves.toBeUndefined()
    await expect(
      judgeOrigin(origin, {
        ...base,
        actions: ['update'],
        resourceIds: [eipId],
        fieldKeys: [['name']]
      })
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(
      judgeOrigin(origin, { ...base, actions: ['delete'], resourceIds: [999], fieldKeys: [[]] })
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(
      assertLocationOps(origin, [{ kind: 'create', resourceId: null, type: 'aws.vpc' }])
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(
      assertLocationOps(origin, [{ kind: 'replace', resourceId: eipId, type: 'aws.elastic_ip' }])
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
    await expect(
      assertLocationOps(origin, [
        { kind: 'delete', resourceId: instanceId, type: 'aws.ec2_instance' },
        {
          kind: 'update',
          resourceId: eipId,
          type: 'aws.elastic_ip',
          changes: [{ field: 'instance' }]
        }
      ])
    ).resolves.toBeUndefined()
    // A resize row may never delete.
    const r = await insertLocationBuild({
      key: 'east-resize-9',
      connection_id: 4,
      kind: 'resize',
      driver_id: driverId,
      status: 'running',
      plan: {},
      plan_hash: 'h'.repeat(64),
      made: { resources: { instance: instanceId }, adopted: [], change_ids: {} },
      steps: [],
      created_by: null
    })
    await expect(
      judgeOrigin(
        { kind: 'location', buildId: r },
        { ...base, actions: ['delete'], resourceIds: [instanceId], fieldKeys: [[]] }
      )
    ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' })
  })
})

describe('resize: the plan gates and the run', () => {
  beforeEach(() => seed(null))
  const base = (over: Record<string, unknown> = {}) => ({
    ...frameFakes,
    price: async (_k: string, type: string) => (type === 't3.small' ? 1518 : 3037),
    healthyStacks: async () => ['acme-dev'],
    readInstance: async () => ({
      status: 'running',
      reason: null,
      spot_request: null,
      public_ip: null
    }),
    ...over
  })
  const unsuspend = () =>
    db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify({ agent_fingerprint: FP_OLD }) })

  it('only inside the window, never during a freeze or an incident', async () => {
    await unsuspend()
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

  it('refuses a spot machine, another CPU kind and the same type of a running box', async () => {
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

  const runDeps = (over: Record<string, unknown> = {}) => {
    let t = NOW
    return base({
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
      actorFor: async () => ({ id: ACTOR, isAdmin: true, via: 'session' as const }),
      listStacks: async () => [{ name: 'acme-dev' }],
      stack: async (_d: unknown, name: string) => ({
        name,
        state: 'converged',
        services: [{ name: 'web', replicas: { desired: 1, running: 1 } }]
      }),
      smoke: async () => null,
      banner: async (_e: unknown, b: Record<string, unknown>) =>
        'clear' in b ? 'cleared' : 'shown',
      notify: async () => 1,
      ...over
    })
  }

  it('carries the type change on the location gate, asks for a running box, follows the type', async () => {
    await unsuspend()
    const changes: Array<{ ops: unknown[]; origin: unknown }> = []
    let calls = 0
    const deps = runDeps({
      carried: async (run: { req: { ops: unknown[] }; origin: unknown }) => {
        changes.push({ ops: run.req.ops, origin: run.origin })
        return { status: 'applied' as const, changeId: 7 }
      },
      health: async () => {
        calls++
        if (calls < 3) throw new AgentError('AGENT_UNREACHABLE', 0, 'down')
        return {}
      }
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
    expect((await readLocationBuild(started.id))?.status).toBe('ready')
    expect(changes).toEqual([
      {
        ops: [
          {
            action: 'update',
            resourceId: instanceId,
            fields: { instance_type: 't3.small', running: true }
          }
        ],
        origin: { kind: 'location', buildId: started.id }
      }
    ])
    const build = await readLocationBuild(buildId)
    expect((build?.plan as { input: { instance_type: string } }).input.instance_type).toBe(
      't3.small'
    )
  })

  it('a box left stopped fails MACHINE_STOPPED at once; planning the same type then only starts it', async () => {
    await unsuspend()
    const stopped = async () => ({
      status: 'stopped',
      reason: 'Client.UserInitiatedShutdown',
      spot_request: null,
      public_ip: null
    })
    const deps = runDeps({
      carried: async () => ({ status: 'applied' as const, changeId: 8 }),
      readInstance: stopped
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
    expect((await readLocationBuild(started.id))?.error_code).toBe('MACHINE_STOPPED')
    // The type followed; planning it again is the Start action.
    const again = await resize.planResize(
      buildId,
      { target: 'machine', to_type: 't3.small' },
      deps as never
    )
    expect(again.start_only).toBe(true)
  })

  it('another certificate after the restart suspends the location', async () => {
    await unsuspend()
    const deps = runDeps({
      carried: async () => ({ status: 'applied' as const, changeId: 8 }),
      health: async () => {
        throw new AgentError('PIN_MISMATCH', 0, 'pin')
      }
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

describe('an Azure location (AWS-only features refuse cleanly)', () => {
  beforeEach(() => seed(null))

  it('resize and Retry machine refuse NOT_AWS; right-sizing has nothing to say', async () => {
    const b = await readLocationBuild(buildId)
    const plan = b?.plan as { input: Record<string, unknown> }
    await db('nivaro_hub_location_builds')
      .where({ id: buildId })
      .update({ plan: JSON.stringify({ ...plan, input: { ...plan.input, provider: 'azure' } }) })
    await expect(
      resize.planResize(buildId, { target: 'machine', to_type: 't3.small' }, frameFakes as never)
    ).rejects.toMatchObject({ code: 'NOT_AWS' })
    await expect(
      replace.planReplaceMachine(buildId, {}, frameFakes as never)
    ).rejects.toMatchObject({
      code: 'NOT_AWS'
    })
    expect(
      await rightsize.locationRightsizing(buildId, { machinePoints: async () => [] })
    ).toBeNull()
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
