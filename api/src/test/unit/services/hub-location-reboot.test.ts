import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// OS patch reboots of an AWS deploy location (Hub agent 0.2.8): the plan (host status, the
// environments on the box, the window, refusals), the run (notify → banner → reboot → a new boot
// over the same pinned certificate → stacks → smoke → banner cleared) and the automatic reboot.
// The agent, banners, notices and smoke runs are fakes; the store is the in-memory SQLite harness.

const h = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('../../../db/index.js', () => ({
  get db() {
    return h.db
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))

const { up: up542 } = await import('../../../db/migrations/542_hub_tables.js')
const { up: up543 } = await import('../../../db/migrations/543_hub_promotions.js')
const { up: up574 } = await import('../../../db/migrations/574_hub_verify.js')
const { up: up587 } = await import('../../../db/migrations/587_hub_location_builds.js')
const { up: up591 } = await import('../../../db/migrations/591_hub_upkeep_registries.js')
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { logActivity } = await import('../../../services/activity.js')
const { AgentError } = await import('../../../services/hub/docker/agent-client.js')
const reboot = await import('../../../services/hub/location/reboot.js')
const upkeep = await import('../../../services/hub/location/upkeep.js')
const { insertLocationBuild, readLocationBuild, listLocationBuilds } = await import(
  '../../../services/hub/location/store.js'
)

sqliteCompat()
process.env.ENCRYPTION_KEY = 'c'.repeat(64)

const ACTOR = '11111111-1111-4111-8111-111111111111'
const BOOT_A = 'aaaaaaaa-0000-4000-8000-000000000001'
const BOOT_B = 'bbbbbbbb-0000-4000-8000-000000000002'
const NOW = Date.parse('2026-11-30T12:00:00Z') // a Monday

const host = (over: Record<string, unknown> = {}) => ({
  state: 'ok',
  reboot_required: true,
  reboot_required_since: '2026-11-28T03:10:00Z',
  running_kernel: '6.1.150',
  installed_kernel: '6.1.155',
  boot_id: BOOT_A,
  booted_at: '2026-11-01T00:00:00Z',
  checked_at: '2026-11-30T11:30:00Z',
  reboot_requested_at: null,
  ...over
})
const health = (over: Record<string, unknown> = {}) =>
  ({ api: 1, agent_version: '0.2.8', images: ['nodeworks/nivaro'], host: host(), ...over }) as never

let db: Knex
let buildId = 0
let driverId = 0
let envIds: number[] = []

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
  await up587(db)
  await up591(db)
})
afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  vi.mocked(logActivity).mockClear()
  for (const t of [
    'nivaro_hub_location_builds',
    'nivaro_hub_location_upkeep',
    'nivaro_hub_drivers',
    'nivaro_hub_placements',
    'nivaro_hub_environments',
    'nivaro_hub_apps'
  ])
    await db(t).del()
  buildId = await insertLocationBuild({
    key: 'loc-a',
    connection_id: 4,
    kind: 'build',
    driver_id: null,
    status: 'ready',
    plan: { input: { name: 'East box' } },
    plan_hash: 'h'.repeat(64),
    made: { resources: {}, adopted: [], change_ids: {} },
    steps: [],
    created_by: null
  })
  ;[driverId] = (await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'east',
    config: JSON.stringify({ agent_url: 'https://10.0.0.5:7480' }),
    secret: null,
    location_build_id: buildId
  })) as number[]
  await db('nivaro_hub_location_builds').where({ id: buildId }).update({ driver_id: driverId })
  const [appA] = (await db('nivaro_hub_apps').insert({ key: 'acme', name: 'Acme' })) as number[]
  const [appB] = (await db('nivaro_hub_apps').insert({ key: 'beta', name: 'Beta' })) as number[]
  const [placement] = (await db('nivaro_hub_placements').insert({
    kind: 'docker',
    driver_id: driverId,
    target: JSON.stringify({ stack: 'acme-prod' })
  })) as number[]
  const [p2] = (await db('nivaro_hub_placements').insert({
    kind: 'docker',
    driver_id: driverId,
    target: JSON.stringify({ stack: 'beta-prod' })
  })) as number[]
  const [e1] = (await db('nivaro_hub_environments').insert({
    app_id: appA,
    key: 'prod',
    base_url: 'https://acme.example.com',
    placement_id: placement
  })) as number[]
  const [e2] = (await db('nivaro_hub_environments').insert({
    app_id: appB,
    key: 'prod',
    base_url: 'https://beta.example.com',
    placement_id: p2
  })) as number[]
  envIds = [e1, e2]
})

type Calls = { banners: Array<[number, unknown]>; notices: string[]; reboots: string[] }

function fakes(
  healthSeq: Array<unknown | Error>,
  over: Partial<import('../../../services/hub/location/reboot.js').RebootDeps> = {}
) {
  const calls: Calls = { banners: [], notices: [], reboots: [] }
  let i = 0
  let t = NOW
  const defaults: import('../../../services/hub/location/reboot.js').RebootDeps = {
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
    pollMs: 10_000,
    bootTimeoutMs: 60_000,
    stacksTimeoutMs: 60_000,
    agent: {
      health: async () => {
        const v = healthSeq[Math.min(i++, healthSeq.length - 1)]
        if (v instanceof Error) throw v
        return v as never
      },
      reboot: async (_d, boot) => {
        calls.reboots.push(boot)
        return { rebooting: true, boot_id: boot }
      },
      listStacks: async () => [{ name: 'acme-prod' }, { name: 'beta-prod' }] as never,
      stack: async (_d, name) =>
        ({
          name,
          state: 'converged',
          services: [{ name: `${name}_web`, replicas: { desired: 1, running: 1 } }]
        }) as never
    },
    banner: async (env, b) => {
      calls.banners.push([env.id, b])
      return 'clear' in b ? 'cleared' : 'shown'
    },
    notify: async (_people, n) => {
      calls.notices.push(n.subject)
      return 1
    },
    smoke: async () => null,
    freeze: async () => null,
    windows: async () => null,
    openIncidentApps: async () => new Set()
  }
  const deps = { ...defaults, ...over }
  deps.agent = { ...defaults.agent, ...over.agent }
  return { deps, calls }
}

describe('reboot plan', () => {
  it('lists the environments and apps on the box, the downtime and the host status', async () => {
    const { deps } = fakes([health()])
    const plan = await reboot.planReboot(buildId, deps)
    expect(plan.location).toEqual({ id: buildId, key: 'loc-a', name: 'East box' })
    expect(plan.environments.map((e) => `${e.app}/${e.key}`)).toEqual(['acme/prod', 'beta/prod'])
    expect(plan.apps.map((a) => a.key)).toEqual(['acme', 'beta'])
    expect(plan.boot_id).toBe(BOOT_A)
    expect(plan.downtime).toEqual({ min_minutes: 3, max_minutes: 5 })
    expect(plan.window).toMatchObject({ source: 'apps', open: true })
    expect(plan.needs_reason).toBe(false)
    expect(plan.blockers).toEqual([])
    expect(plan.plan_hash).toMatch(/^[0-9a-f]{64}$/)
    // The host status is kept with the location: "reboot needed since".
    const u = await upkeep.readUpkeep(driverId)
    expect(u.reboot_needed_since).toBe('2026-11-28T03:10:00.000Z')
    expect(u.host?.installed_kernel).toBe('6.1.155')
  })

  it('refuses an agent before 0.2.8 and a machine built before host reboots', async () => {
    let plan = await reboot.planReboot(buildId, fakes([health({ agent_version: '0.2.7' })]).deps)
    expect(plan.blockers.map((b) => b.code)).toEqual(['AGENT_TOO_OLD'])
    plan = await reboot.planReboot(buildId, fakes([health({ host: null })]).deps)
    expect(plan.blockers.map((b) => b.code)).toEqual(['HOST_STATUS_UNSUPPORTED'])
  })

  it('a freeze or an open incident on an app on the box refuses it, never overridable', async () => {
    const frozen = fakes([health()], {
      freeze: async () => ({
        status: 409,
        code: 'FROZEN',
        message: 'Host reboots are frozen for acme until …',
        freeze: { id: 1, name: 'x', app_id: 1, ends_at: '' }
      })
    })
    let plan = await reboot.planReboot(buildId, frozen.deps)
    expect(plan.blockers.map((b) => b.code)).toEqual(['FROZEN'])
    await expect(
      reboot.startReboot(
        buildId,
        plan.plan_hash,
        ACTOR,
        { reason: 'urgent kernel fix now' },
        frozen.deps
      )
    ).rejects.toMatchObject({ code: 'FROZEN', status: 409 })

    const apps = (await db('nivaro_hub_apps').select('id', 'key')) as Array<{
      id: number
      key: string
    }>
    const beta = apps.find((a) => a.key === 'beta')?.id as number
    const incident = fakes([health()], { openIncidentApps: async () => new Set([beta]) })
    plan = await reboot.planReboot(buildId, incident.deps)
    expect(plan.blockers).toEqual([
      { code: 'INCIDENT_OPEN', message: expect.stringContaining('beta') }
    ])
  })

  it("the location's own closed window needs a typed reason; open it runs", async () => {
    // Sundays 02:00–04:00 New York: closed on a Monday at noon UTC.
    await upkeep.saveUpkeepSettings(
      driverId,
      {
        window: {
          ranges: [{ days: [7], from: '02:00', to: '04:00' }],
          time_zone: 'America/New_York'
        }
      },
      ACTOR
    )
    const { deps } = fakes([health()])
    const plan = await reboot.planReboot(buildId, deps)
    expect(plan.window).toMatchObject({ source: 'location', open: false })
    expect(plan.window.next_opening).toBe('2026-12-06T07:00:00.000Z')
    expect(plan.needs_reason).toBe(true)
    await expect(
      reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, deps)
    ).rejects.toMatchObject({
      code: 'OUTSIDE_WINDOW'
    })
    const started = await reboot.startReboot(
      buildId,
      plan.plan_hash,
      ACTOR,
      { reason: 'security fix cannot wait' },
      fakes([
        health(),
        health(),
        health({ host: host({ boot_id: BOOT_B, reboot_required: false }) })
      ]).deps
    )
    await started.done
    expect((await readLocationBuild(started.id))?.status).toBe('ready')
    const actions = vi
      .mocked(logActivity)
      .mock.calls.map((c) => (c[0] as { action: string }).action)
    expect(actions).toContain('hub-outside-window-start')
  })

  it('a plan made before the box rebooted is stale', async () => {
    const plan = await reboot.planReboot(buildId, fakes([health()]).deps)
    const later = fakes([health({ host: host({ boot_id: BOOT_B }) })])
    await expect(
      reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, later.deps)
    ).rejects.toMatchObject({
      code: 'STALE_PLAN'
    })
  })
})

describe('reboot run', () => {
  async function run(seq: Array<unknown | Error>, over = {}) {
    const f = fakes(seq, over)
    const plan = await reboot.planReboot(buildId, f.deps)
    const started = await reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    await started.done
    return { row: await readLocationBuild(started.id), calls: f.calls, id: started.id }
  }

  it('tells people, shows the banner, reboots, waits for a new boot, checks the stacks, clears', async () => {
    const back = health({
      host: host({ boot_id: BOOT_B, reboot_required: false, running_kernel: '6.1.155' })
    })
    const down = new AgentError('AGENT_UNREACHABLE', 0, 'down')
    const { row, calls, id } = await run([health(), health(), health(), down, down, back])
    expect(row?.status).toBe('ready')
    expect(row?.kind).toBe('reboot')
    expect(row?.steps.map((s) => `${s.key}:${s.status}`)).toEqual([
      'notify:done',
      'banner:done',
      'reboot:done',
      'wait:done',
      'stacks:done',
      'smoke:skipped',
      'banner_clear:done'
    ])
    expect(calls.reboots).toEqual([BOOT_A])
    const bannerId = reboot.REBOOT_BANNER_BASE + id
    expect(
      calls.banners
        .filter(([, b]) => !('clear' in (b as object)))
        .map(([e]) => e)
        .sort()
    ).toEqual([...envIds].sort())
    expect(
      calls.banners.every(([, b]) => (b as { incident_id: number }).incident_id === bannerId)
    ).toBe(true)
    expect(calls.banners.filter(([, b]) => 'clear' in (b as object))).toHaveLength(2)
    expect(calls.notices).toEqual([
      'Deploy location East box restarts for updates',
      'Deploy location East box is back after its reboot'
    ])
    // The new reading clears "reboot needed".
    expect((await upkeep.readUpkeep(driverId)).reboot_needed_since).toBeNull()
    const actions = vi
      .mocked(logActivity)
      .mock.calls.map((c) => (c[0] as { action: string }).action)
    expect(actions).toEqual(['hub-location-reboot-start', 'hub-location-reboot-end'])
  })

  it('a different certificate after the reboot suspends the location', async () => {
    const pin = new AgentError('PIN_MISMATCH', 0, 'pin')
    const { row, calls } = await run([health(), health(), pin])
    expect(row).toMatchObject({ status: 'failed', error_code: 'AGENT_FINGERPRINT_CHANGED' })
    const cfg = JSON.parse(
      String((await db('nivaro_hub_drivers').where({ id: driverId }).first('config')).config)
    )
    expect(cfg.suspended).toBe(true)
    // The banner still comes down.
    expect(calls.banners.filter(([, b]) => 'clear' in (b as object))).toHaveLength(2)
    expect(calls.notices.at(-1)).toContain('needs a look')
  })

  it('no new boot within the time: REBOOT_TIMEOUT', async () => {
    const { row } = await run([health(), health(), health()])
    expect(row).toMatchObject({ status: 'failed', error_code: 'REBOOT_TIMEOUT' })
  })

  it('stacks that do not come back: STACKS_UNHEALTHY', async () => {
    const back = health({ host: host({ boot_id: BOOT_B }) })
    // Healthy when planned, down after the reboot.
    let after = false
    const { row } = await run([health(), health(), back], {
      agent: {
        reboot: async (_d: unknown, boot: string) => {
          after = true
          return { rebooting: true, boot_id: boot }
        },
        stack: async (_d: unknown, name: string) => {
          const down = after && name === 'beta-prod'
          return {
            name,
            state: down ? 'degraded' : 'converged',
            services: [{ name, replicas: { desired: 1, running: down ? 0 : 1 } }]
          } as never
        }
      }
    })
    expect(row).toMatchObject({ status: 'failed', error_code: 'STACKS_UNHEALTHY' })
    expect(row?.error_text).toContain('beta-prod')
  })

  it('smoke checks run where an environment has them; a failure fails the reboot', async () => {
    await up574(db)
    await db('nivaro_hub_smoke_suites').del()
    await db('nivaro_hub_smoke_suites').insert({
      environment_id: envIds[0],
      enabled: true,
      checks: JSON.stringify([{ id: 'abcdef12', kind: 'http', name: 'home', path: '/' }])
    })
    const back = health({ host: host({ boot_id: BOOT_B }) })
    const ran: number[] = []
    const smoke = async (envId: number) => {
      ran.push(envId)
      return 'failed'
    }
    const { row } = await run([health(), health(), back], { smoke })
    expect(ran).toEqual([envIds[0]])
    expect(row).toMatchObject({ status: 'failed', error_code: 'SMOKE_FAILED' })
    expect(row?.error_text).toContain('acme/prod')
    // An unverified run does not fail the reboot.
    await db('nivaro_hub_location_builds').where({ kind: 'reboot' }).del()
    const ok = await run([health(), health(), back], { smoke: async () => 'unverified' })
    expect(ok.row?.status).toBe('ready')
    await db('nivaro_hub_smoke_suites').del()
  })

  it('one reboot per box at a time', async () => {
    const f = fakes([health()])
    const plan = await reboot.planReboot(buildId, f.deps)
    await insertLocationBuild({
      key: 'loc-a-reboot-1',
      connection_id: 4,
      kind: 'reboot',
      driver_id: driverId,
      status: 'running',
      plan: {},
      plan_hash: 'x'.repeat(64),
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: [],
      created_by: null,
      heartbeat_at: new Date()
    })
    const again = await reboot.planReboot(
      buildId,
      fakes([health()], { now: () => Date.now() }).deps
    )
    expect(again.blockers.map((b) => b.code)).toContain('ALREADY_RUNNING')
    await expect(
      reboot.startReboot(
        buildId,
        plan.plan_hash,
        ACTOR,
        {},
        fakes([health()], { now: () => Date.now() }).deps
      )
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe('review fixes', () => {
  async function run(seq: Array<unknown | Error>, over = {}) {
    const f = fakes(seq, over)
    const plan = await reboot.planReboot(buildId, f.deps)
    const started = await reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    await started.done
    return { row: await readLocationBuild(started.id), calls: f.calls, id: started.id }
  }
  const back = () => health({ host: host({ boot_id: BOOT_B, reboot_required: false }) })

  it('a lost answer to the reboot call is waited out: the box rebooting makes it ready', async () => {
    const lost = async () => {
      throw new AgentError('AGENT_UNREACHABLE', 0, 'timed out')
    }
    const { row } = await run([health(), health(), back()], { agent: { reboot: lost } })
    expect(row?.status).toBe('ready')
    expect(row?.steps.find((s) => s.key === 'reboot')?.note).toContain('lost')
    // A 5xx is no answer either; with no new boot the deadline decides.
    const err = async () => {
      throw new AgentError('ENGINE_ERROR', 502, 'x')
    }
    await db('nivaro_hub_location_builds').where({ kind: 'reboot' }).del()
    const never = await run([health(), health(), health()], { agent: { reboot: err } })
    expect(never.row).toMatchObject({ status: 'failed', error_code: 'REBOOT_TIMEOUT' })
  })

  it('a definite refusal (the agent is busy) fails at once and takes the banner down', async () => {
    const busy = async () => {
      throw new AgentError('AGENT_BUSY', 409, 'busy')
    }
    const { row, calls } = await run([health(), health()], { agent: { reboot: busy } })
    expect(row).toMatchObject({ status: 'failed', error_code: 'AGENT_BUSY' })
    expect(calls.banners.filter(([, b]) => 'clear' in (b as object))).toHaveLength(2)
  })

  it('never while a deploy runs on the machine; nothing writes to a machine that is rebooting', async () => {
    await db('nivaro_hub_deploys').insert({
      app_id: 1,
      environment_id: envIds[1],
      kind: 'promote',
      version: '0.3.230',
      status: 'running',
      heartbeat_at: new Date()
    })
    const plan = await reboot.planReboot(buildId, fakes([health()], { now: () => Date.now() }).deps)
    expect(plan.blockers).toEqual([
      { code: 'RUN_IN_PROGRESS', message: expect.stringContaining('a deploy') }
    ])
    await db('nivaro_hub_deploys').del()
    const { rebootLiveOn } = await import('../../../services/hub/location/reboot-live.js')
    expect(await rebootLiveOn(driverId)).toBeNull()
    const [id] = (await db('nivaro_hub_location_builds').insert({
      key: 'loc-a-reboot-live',
      connection_id: 4,
      kind: 'reboot',
      driver_id: driverId,
      status: 'running',
      plan: '{}',
      plan_hash: 'x'.repeat(64),
      made: '{}',
      steps: '[]',
      heartbeat_at: new Date()
    })) as number[]
    expect(await rebootLiveOn(driverId)).toBe(id)
  })

  it('a reboot whose Hub process died is closed: banner down, audit, administrators told', async () => {
    const [id] = (await db('nivaro_hub_location_builds').insert({
      key: 'loc-a-reboot-dead',
      connection_id: 4,
      kind: 'reboot',
      driver_id: driverId,
      status: 'running',
      plan: JSON.stringify({
        location: { id: buildId, name: 'East box' },
        environments: [{ id: envIds[0] }]
      }),
      plan_hash: 'x'.repeat(64),
      made: '{}',
      steps: '[]',
      heartbeat_at: new Date(NOW - 10 * 60_000)
    })) as number[]
    const paths: string[] = []
    const f = fakes([health()], {
      notify: async (_p, n) => {
        paths.push(n.path)
        return 1
      }
    })
    // Its agent lock is still held (a live run, or an agent update): left alone.
    const { defaultKeyedLock } = await import('../../../services/hub/create/store.js')
    const { locationAgentLockKey } = await import('../../../services/hub/location/store.js')
    const token = (await defaultKeyedLock().take(locationAgentLockKey(driverId))) as string
    expect(await reboot.interruptStaleReboots(driverId, f.deps)).toBe(0)
    expect((await readLocationBuild(id))?.status).toBe('running')
    await defaultKeyedLock().release(locationAgentLockKey(driverId), token)
    expect(await reboot.interruptStaleReboots(driverId, f.deps)).toBe(1)
    // The notice opens the location's own page (its build), not the reboot row.
    expect(paths).toEqual([`/hub/drivers/aws/${buildId}`])
    expect(await readLocationBuild(id)).toMatchObject({
      status: 'interrupted',
      error_code: 'INTERRUPTED'
    })
    expect(f.calls.banners).toEqual([
      [envIds[0], { clear: true, incident_id: reboot.REBOOT_BANNER_BASE + id }]
    ])
    const actions = vi
      .mocked(logActivity)
      .mock.calls.map((c) => (c[0] as { action: string }).action)
    expect(actions).toContain('hub-location-reboot-end')
    // Nothing left to close; a beating row is never touched.
    expect(await reboot.interruptStaleReboots(driverId, f.deps)).toBe(0)
  })

  it('a smoke step of 6+ minutes is never taken for a dead run', async () => {
    await up574(db)
    await db('nivaro_hub_smoke_suites').del()
    await db('nivaro_hub_smoke_suites').insert({
      environment_id: envIds[0],
      enabled: true,
      checks: JSON.stringify([{ id: 'abcdef12', kind: 'http', name: 'home', path: '/' }])
    })
    let clock = NOW
    const swept: number[] = []
    const f = fakes([health(), health(), back()], {
      now: () => clock,
      heartbeatMs: 5,
      smoke: async (_env: number, rowId: number) => {
        // Seven minutes of checks with no beat from the step itself.
        clock += 7 * 60_000
        await new Promise((r) => setTimeout(r, 40))
        // The background heartbeat kept the row current through it.
        expect((await readLocationBuild(rowId))?.heartbeat_at?.getTime()).toBe(clock)
        // Even a row that looks quiet is left alone while its run holds the agent lock.
        await db('nivaro_hub_location_builds')
          .where({ id: rowId })
          .update({ heartbeat_at: new Date(clock - 10 * 60_000) })
        swept.push(await reboot.interruptStaleReboots(undefined, f.deps))
        return 'passed'
      }
    })
    const plan = await reboot.planReboot(buildId, f.deps)
    const started = await reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    await started.done
    expect(swept).toEqual([0])
    expect(await readLocationBuild(started.id)).toMatchObject({ status: 'ready', error_code: null })
    await db('nivaro_hub_smoke_suites').del()
  })

  it('the row keeps beating through a long smoke step', async () => {
    await up574(db)
    await db('nivaro_hub_smoke_suites').del()
    for (const env of envIds)
      await db('nivaro_hub_smoke_suites').insert({
        environment_id: env,
        enabled: true,
        checks: JSON.stringify([{ id: 'abcdef12', kind: 'http', name: 'home', path: '/' }])
      })
    const beats: boolean[] = []
    let clock = NOW
    const f = fakes([health(), health(), back()], {
      now: () => clock,
      smoke: async (
        _env: number,
        rowId: number,
        _a: string | null,
        beat: () => Promise<boolean>
      ) => {
        // Four minutes of checks: the run says it is alive while it waits.
        clock += 4 * 60_000
        beats.push(await beat())
        const row = await readLocationBuild(rowId)
        expect(row?.heartbeat_at?.getTime()).toBe(clock)
        return 'passed'
      }
    })
    const plan = await reboot.planReboot(buildId, f.deps)
    const started = await reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    await started.done
    expect(beats).toEqual([true, true])
    expect((await readLocationBuild(started.id))?.status).toBe('ready')
    await db('nivaro_hub_smoke_suites').del()
  })

  it('a stack already degraded before the reboot is not held against it', async () => {
    let rebooted = false
    const stack = async (_d: unknown, name: string) =>
      ({
        name,
        state: name === 'beta-prod' ? 'degraded' : 'converged',
        services: [{ name, replicas: { desired: 1, running: name === 'beta-prod' ? 0 : 1 } }]
      }) as never
    const f = fakes([health(), health(), back()], {
      agent: {
        stack,
        reboot: async (_d: unknown, boot: string) => {
          rebooted = true
          return { rebooting: true, boot_id: boot }
        }
      }
    })
    const plan = await reboot.planReboot(buildId, f.deps)
    expect(plan.stacks_before).toEqual(['acme-prod'])
    const started = await reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    await started.done
    expect(rebooted).toBe(true)
    expect((await readLocationBuild(started.id))?.status).toBe('ready')
  })

  it('an unreadable window answers WINDOW_INVALID; a reason with the window open is ignored', async () => {
    await db('nivaro_hub_location_upkeep').insert({
      driver_id: driverId,
      window_ranges: JSON.stringify([{ days: [1], from: '01:00', to: '02:00' }]),
      window_tz: 'Mars/Olympus'
    })
    const f = fakes([health()])
    const plan = await reboot.planReboot(buildId, f.deps)
    expect(plan.window).toMatchObject({ open: false, invalid: true })
    await expect(
      reboot.startReboot(buildId, plan.plan_hash, ACTOR, {}, f.deps)
    ).rejects.toMatchObject({ code: 'WINDOW_INVALID' })
    await db('nivaro_hub_location_upkeep').del()
    vi.mocked(logActivity).mockClear()
    const g = fakes([health(), health(), back()])
    const open = await reboot.planReboot(buildId, g.deps)
    const started = await reboot.startReboot(
      buildId,
      open.plan_hash,
      ACTOR,
      { reason: 'not needed at all here' },
      g.deps
    )
    await started.done
    const actions = vi
      .mocked(logActivity)
      .mock.calls.map((c) => (c[0] as { action: string }).action)
    expect(actions).not.toContain('hub-outside-window-start')
    expect((await readLocationBuild(started.id))?.plan).toMatchObject({ reason: null })
  })
})

describe('upkeep settings', () => {
  it('automatic reboots need the location’s own window', async () => {
    await expect(
      upkeep.saveUpkeepSettings(driverId, { auto_reboot: true }, ACTOR)
    ).rejects.toMatchObject({
      code: 'WINDOW_REQUIRED'
    })
    await expect(
      upkeep.saveUpkeepSettings(driverId, { window: { ranges: [], time_zone: 'UTC' } }, ACTOR)
    ).rejects.toMatchObject({ code: 'BAD_WINDOW' })
    await expect(
      upkeep.saveUpkeepSettings(
        driverId,
        { window: { ranges: [{ days: [1], from: '01:00', to: '02:00' }], time_zone: 'Mars/Base' } },
        ACTOR
      )
    ).rejects.toMatchObject({ code: 'BAD_WINDOW' })
    const saved = await upkeep.saveUpkeepSettings(
      driverId,
      {
        auto_reboot: true,
        window: {
          ranges: [{ days: [1], from: '06:00', to: '08:00' }],
          time_zone: 'America/New_York'
        }
      },
      ACTOR
    )
    expect(saved).toMatchObject({ auto_reboot: true, window: { time_zone: 'America/New_York' } })
    // Clearing the window while automatic reboots are on is refused.
    await expect(
      upkeep.saveUpkeepSettings(driverId, { window: null }, ACTOR)
    ).rejects.toMatchObject({
      code: 'WINDOW_REQUIRED'
    })
    const off = await upkeep.saveUpkeepSettings(
      driverId,
      { auto_reboot: false, window: null },
      ACTOR
    )
    expect(off).toMatchObject({ auto_reboot: false, window: null })
  })

  it('remembers since when a reboot is needed; an unknown reading keeps it', async () => {
    await upkeep.noteHostStatus(
      driverId,
      host({ reboot_required_since: null }) as never,
      new Date(NOW)
    )
    expect((await upkeep.readUpkeep(driverId)).reboot_needed_since).toBe(
      new Date(NOW).toISOString()
    )
    await upkeep.noteHostStatus(driverId, host({ state: 'stale', reboot_required: null }) as never)
    expect((await upkeep.readUpkeep(driverId)).reboot_needed_since).toBe(
      new Date(NOW).toISOString()
    )
    await upkeep.noteHostStatus(driverId, host({ reboot_required: false }) as never)
    expect((await upkeep.readUpkeep(driverId)).reboot_needed_since).toBeNull()
  })
})

describe('automatic reboot', () => {
  // Mondays 11:00–13:00 UTC: open at NOW.
  const open = { ranges: [{ days: [1], from: '11:00', to: '13:00' }], time_zone: 'UTC' }

  it('reboots inside the location’s own window when the machine needs it', async () => {
    await upkeep.saveUpkeepSettings(driverId, { auto_reboot: true, window: open }, ACTOR)
    const back = health({ host: host({ boot_id: BOOT_B, reboot_required: false }) })
    const f = fakes([health(), health(), back])
    const r = await reboot.autoRebootTick(f.deps)
    expect(r.started).toHaveLength(1)
    const row = (await listLocationBuilds()).find((x) => x.kind === 'reboot')
    expect(row?.created_by).toBeNull()
    expect((row?.plan as { auto?: boolean }).auto).toBe(true)
  })

  it('never outside the window, never when no reboot is needed, never twice in 6 hours', async () => {
    await upkeep.saveUpkeepSettings(
      driverId,
      {
        auto_reboot: true,
        window: { ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' }
      },
      ACTOR
    )
    let r = await reboot.autoRebootTick(fakes([health()]).deps)
    expect(r).toEqual({ started: [], skipped: [{ driver_id: driverId, reason: 'window closed' }] })
    await upkeep.saveUpkeepSettings(driverId, { window: open }, ACTOR)
    r = await reboot.autoRebootTick(
      fakes([health({ host: host({ reboot_required: false }) })]).deps
    )
    expect(r.skipped).toEqual([{ driver_id: driverId, reason: 'no reboot needed' }])
    await insertLocationBuild({
      key: 'loc-a-reboot-old',
      connection_id: 4,
      kind: 'reboot',
      driver_id: driverId,
      status: 'ready',
      plan: {},
      plan_hash: 'x'.repeat(64),
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: [],
      created_by: null
    })
    await db('nivaro_hub_location_builds')
      .where({ key: 'loc-a-reboot-old' })
      .update({ created_at: new Date(NOW - 60 * 60_000) })
    r = await reboot.autoRebootTick(fakes([health()]).deps)
    expect(r).toEqual({
      started: [],
      skipped: [{ driver_id: driverId, reason: 'rebooted recently' }]
    })
  })
})
