import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: updating the agent and Traefik on a location's box. The plan shows
// the running versions next to this Hub release's pins; the run calls the agent's self update and
// then waits, over the pinned connection, for the new version. The agent is a mock here; the
// client's own 404 -> AGENT_TOO_OLD mapping is checked against a fetch stub.

const h = vi.hoisted(() => ({
  db: null as unknown,
  health: vi.fn(),
  update: vi.fn(),
  // images.ts pins are placeholders until release: the guard is off here unless a test sets it.
  unreleased: vi.fn((_refs: readonly string[]) => [] as string[])
}))

vi.mock('../../../db/index.js', () => ({
  get db() {
    return h.db
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/hub/location/images.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/location/images.js')>()),
  unreleasedLocationImages: h.unreleased
}))
// The agent is reached through agent-pinned.js's pinnedFetch (the driver carries a fingerprint);
// mocking that seam keeps the real client (error codes, the 404 -> AGENT_TOO_OLD mapping) under
// test. Mocking agent-client itself loses AgentError to the two modules' import cycle.
vi.mock('../../../services/hub/docker/agent-pinned.js', () => ({
  pinHex: (raw: string) => raw.replace(/^sha256:/, ''),
  pinnedFetch: async (url: URL, init: { body?: string }) => {
    const r = (await (url.pathname === '/v1/health'
      ? h.health()
      : h.update(init.body ? JSON.parse(init.body) : undefined))) as {
      __status?: number
    }
    const status = r.__status ?? (url.pathname === '/v1/self/update' ? 202 : 200)
    const text = JSON.stringify(r)
    return {
      status,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: new Response(text).body
    }
  }
}))

const { up } = await import('../../../db/migrations/587_hub_location_builds.js')
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { logActivity } = await import('../../../services/activity.js')
const { AgentError, describeAgentError } = await import(
  '../../../services/hub/docker/agent-client.js'
)
const { defaultKeyedLock } = await import('../../../services/hub/create/store.js')
const { checkDockerConfig } = await import('../../../services/hub/docker/driver-config.js')
const { sealSecret } = await import('../../../services/hub/secrets.js')
const {
  agentUpdateBody,
  canonicalImage,
  clearSuspension,
  planAgentUpdate,
  runAgentUpdate,
  sameImage,
  TARGET_AGENT_IMAGE,
  TARGET_TRAEFIK_IMAGE
} = await import('../../../services/hub/location/agent-update.js')
const { LOCATION_AGENT_IMAGE, LOCATION_AGENT_VERSION, LOCATION_TRAEFIK_IMAGE } = await import(
  '../../../services/hub/location/images.js'
)
const {
  insertLocationBuild,
  listLocationBuilds,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} = await import('../../../services/hub/location/store.js')

sqliteCompat()
process.env.ENCRYPTION_KEY = 'c'.repeat(64)

const FP = `sha256:${'ab'.repeat(32)}`
const ACTOR = '11111111-1111-4111-8111-111111111111'
const fast = { sleep: async () => {}, pollMs: 1, timeoutMs: 50, confirmMs: 1 }
const OLD_TRAEFIK = `traefik:v3.4@sha256:${'1'.repeat(64)}`

const health = (over: Record<string, unknown> = {}) => ({
  api: 1,
  agent_version: '0.2.5',
  traefik_image: OLD_TRAEFIK,
  ...over
})
const current = () =>
  health({ agent_version: LOCATION_AGENT_VERSION, traefik_image: LOCATION_TRAEFIK_IMAGE })

let db: Knex
let driverId = 0

beforeAll(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.db = db
  await db.schema.createTable('nivaro_hub_drivers', (t) => {
    t.increments('id').primary()
    t.string('kind')
    t.string('name')
    t.text('config')
    t.text('secret')
    t.integer('location_build_id').nullable()
    t.dateTime('created_at')
    t.dateTime('updated_at')
  })
  await up(db)
})
afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  h.health.mockReset()
  h.update.mockReset()
  vi.mocked(logActivity).mockClear()
  await db('nivaro_hub_location_builds').del()
  await db('nivaro_hub_drivers').del()
  const buildId = await insertLocationBuild({
    key: 'loc-a',
    connection_id: 4,
    kind: 'build',
    driver_id: null,
    status: 'ready',
    plan: {},
    plan_hash: 'h'.repeat(64),
    made: { resources: {}, adopted: [], change_ids: {} },
    steps: [],
    created_by: null
  })
  const [id] = await db('nivaro_hub_drivers').insert({
    kind: 'docker',
    name: 'aws',
    config: JSON.stringify({
      agent_url: 'https://203.0.113.9:7480',
      dns_mode: 'manual',
      edge_target: 'e.example.com',
      agent_fingerprint: FP
    }),
    secret: sealSecret('agent-token-abcdefghijkl'),
    location_build_id: buildId,
    created_at: new Date(),
    updated_at: new Date()
  })
  driverId = Number(id)
})

/** The plan hash for the current mock health (one read). */
async function planHash(): Promise<string> {
  h.health.mockResolvedValueOnce(health())
  return (await planAgentUpdate(driverId)).plan_hash
}

describe('planAgentUpdate', () => {
  it('plan shows before -> after', async () => {
    h.health.mockResolvedValue(health())
    const p = await planAgentUpdate(driverId)
    // Both sides canonical (`<repo>@sha256:<hex>`): the tag is dropped.
    expect(p.from).toEqual({ agent: '0.2.5', traefik: `traefik@sha256:${'1'.repeat(64)}` })
    expect(p.to).toEqual({ agent: LOCATION_AGENT_VERSION, traefik: TARGET_TRAEFIK_IMAGE })
    expect(p.plan_hash).toMatch(/^[0-9a-f]{64}$/)
    expect((await planAgentUpdate(driverId)).plan_hash).toBe(p.plan_hash)
  })

  it('refuses IMAGES_NOT_RELEASED while the agent or Traefik pin is a placeholder', async () => {
    h.health.mockResolvedValue(health())
    h.unreleased.mockImplementationOnce((refs) => [refs[1]])
    await expect(planAgentUpdate(driverId)).rejects.toMatchObject({ code: 'IMAGES_NOT_RELEASED' })
    expect(h.unreleased).toHaveBeenLastCalledWith([LOCATION_AGENT_IMAGE, LOCATION_TRAEFIK_IMAGE])
    // refused before the box is asked anything
    expect(h.health).not.toHaveBeenCalled()
  })

  it('a box naming the tagged spelling of the target is up to date (plain equality holds)', async () => {
    h.health.mockResolvedValue(current())
    const p = await planAgentUpdate(driverId)
    expect(p.from).toEqual(p.to)
    const canonical = health({
      agent_version: LOCATION_AGENT_VERSION,
      traefik_image: TARGET_TRAEFIK_IMAGE
    })
    h.health.mockResolvedValue(canonical)
    expect((await planAgentUpdate(driverId)).from).toEqual(p.to)
  })
})

describe('image comparison', () => {
  it('sends the canonical form of this release pins', () => {
    expect(TARGET_AGENT_IMAGE).toBe(canonicalImage(LOCATION_AGENT_IMAGE))
    expect(TARGET_TRAEFIK_IMAGE).toBe(canonicalImage(LOCATION_TRAEFIK_IMAGE))
    expect(TARGET_AGENT_IMAGE).toMatch(/^nodeworks\/nivaro-hub-agent@sha256:[0-9a-f]{64}$/)
    expect(TARGET_TRAEFIK_IMAGE).toMatch(/^traefik@sha256:[0-9a-f]{64}$/)
    expect(agentUpdateBody({ agent: '0.0.1', traefik: null })).toEqual({
      agent_image: TARGET_AGENT_IMAGE,
      traefik_image: TARGET_TRAEFIK_IMAGE
    })
  })

  it('compares by repo and digest, never by text', () => {
    const hex = 'c'.repeat(64)
    expect(canonicalImage(`registry.corp:5000/team/app:1.2@sha256:${hex}`)).toBe(
      `registry.corp:5000/team/app@sha256:${hex}`
    )
    expect(sameImage(`traefik:v3.5@sha256:${hex}`, `traefik@sha256:${hex}`)).toBe(true)
    expect(sameImage(`traefik@sha256:${hex}`, `traefik@sha256:${'d'.repeat(64)}`)).toBe(false)
    expect(sameImage(`traefik@sha256:${hex}`, `other/traefik@sha256:${hex}`)).toBe(false)
    expect(sameImage('traefik:v3.5', 'traefik:v3.5')).toBe(false)
    expect(sameImage(null, null)).toBe(false)
    expect(
      agentUpdateBody({ agent: LOCATION_AGENT_VERSION, traefik: LOCATION_TRAEFIK_IMAGE })
    ).toEqual({})
  })
})

describe('runAgentUpdate', () => {
  it('run waits for the new version, then confirms once more', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent', 'traefik'] })
    h.health
      .mockResolvedValueOnce(health()) // the run's own re-plan
      .mockRejectedValueOnce(new AgentError('AGENT_UNREACHABLE', 0, 'restarting'))
      .mockResolvedValueOnce(health()) // old agent still answering
      .mockResolvedValueOnce(current()) // new version
      .mockResolvedValueOnce(current()) // still answering after the confirm gap
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    const row = await readLocationBuild(id)
    expect(row?.kind).toBe('agent_update')
    expect(row?.key).toMatch(/^loc-a-agent-\d+$/)
    expect(row?.status).toBe('ready')
    expect(row?.driver_id).toBe(driverId)
    expect(h.update).toHaveBeenCalledWith({
      agent_image: TARGET_AGENT_IMAGE,
      traefik_image: TARGET_TRAEFIK_IMAGE
    })
    // the plan's read, the run's re-plan, then the three polls and the confirm
    expect(h.health).toHaveBeenCalledTimes(6)
    expect(logActivity).toHaveBeenCalled()
  })

  it('changed fingerprint suspends the location', async () => {
    const hash = await planHash()
    h.health.mockResolvedValueOnce(health())
    h.update.mockRejectedValue(new AgentError('PIN_MISMATCH', 0, 'other certificate'))
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    const row = await readLocationBuild(id)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AGENT_FINGERPRINT_CHANGED')
    const r = (await db('nivaro_hub_drivers').where({ id: driverId }).first('config')) as {
      config: string
    }
    expect(JSON.parse(r.config).suspended).toBe(true)
  })

  it('a pin mismatch while waiting also suspends', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent'] })
    h.health
      .mockResolvedValueOnce(health())
      .mockRejectedValue(new AgentError('PIN_MISMATCH', 0, 'other certificate'))
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect((await readLocationBuild(id))?.error_code).toBe('AGENT_FINGERPRINT_CHANGED')
  })

  it('agent 0.2.5 (no self/update) -> AGENT_TOO_OLD with the manual hint', async () => {
    const hash = await planHash()
    h.health.mockResolvedValueOnce(health())
    h.update.mockResolvedValue({ __status: 404, code: 'NOT_FOUND' })
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    const row = await readLocationBuild(id)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AGENT_TOO_OLD')
    expect(row?.error_text).toContain('Update the agent on this AWS location')
  })

  it('refuses a plan that no longer matches', async () => {
    h.health.mockResolvedValue(health())
    await expect(runAgentUpdate(driverId, 'f'.repeat(64), ACTOR, fast)).rejects.toMatchObject({
      code: 'STALE_PLAN'
    })
  })

  it('fails when the new version never shows up', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent'] })
    h.health.mockResolvedValue(health())
    const id = await runAgentUpdate(driverId, hash, ACTOR, { ...fast, timeoutMs: 5, pollMs: 2 })
    expect((await readLocationBuild(id))?.error_code).toBe('AGENT_UPDATE_TIMEOUT')
  })
})

const storedConfig = async () =>
  JSON.parse(
    ((await db('nivaro_hub_drivers').where({ id: driverId }).first('config')) as { config: string })
      .config
  )

describe('hardening', () => {
  it('confirm read that fails keeps waiting, then succeeds', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent'] })
    h.health
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(current())
      .mockRejectedValueOnce(new AgentError('AGENT_UNREACHABLE', 0, 'restarting'))
      .mockResolvedValueOnce(current())
      .mockResolvedValueOnce(current())
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect((await readLocationBuild(id))?.status).toBe('ready')
  })

  it('does not finish while Traefik is not at the target', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent'] })
    h.health.mockResolvedValueOnce(health())
    h.health.mockResolvedValue(health({ agent_version: LOCATION_AGENT_VERSION }))
    const id = await runAgentUpdate(driverId, hash, ACTOR, { ...fast, timeoutMs: 5, pollMs: 2 })
    expect((await readLocationBuild(id))?.error_code).toBe('AGENT_UPDATE_TIMEOUT')
  })

  it('sends only the images that differ', async () => {
    h.health.mockResolvedValueOnce(health({ agent_version: LOCATION_AGENT_VERSION }))
    const hash = (await planAgentUpdate(driverId)).plan_hash
    h.update.mockResolvedValue({ updating: ['traefik'] })
    h.health
      .mockResolvedValueOnce(health({ agent_version: LOCATION_AGENT_VERSION }))
      .mockResolvedValue(current())
    await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect(h.update).toHaveBeenCalledWith({ traefik_image: TARGET_TRAEFIK_IMAGE })
  })

  it('finishes when the box reports the canonical form it was moved to', async () => {
    const hash = await planHash()
    h.update.mockResolvedValue({ updating: ['agent', 'traefik'] })
    h.health
      .mockResolvedValueOnce(health())
      .mockResolvedValue(
        health({ agent_version: LOCATION_AGENT_VERSION, traefik_image: TARGET_TRAEFIK_IMAGE })
      )
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect((await readLocationBuild(id))?.status).toBe('ready')
  })

  it('refuses with NOTHING_TO_DO, and writes no row, when already current', async () => {
    h.health.mockResolvedValue(current())
    const hash = (await planAgentUpdate(driverId)).plan_hash
    await expect(runAgentUpdate(driverId, hash, ACTOR, fast)).rejects.toMatchObject({
      code: 'NOTHING_TO_DO'
    })
    expect((await listLocationBuilds()).filter((b) => b.kind === 'agent_update')).toHaveLength(0)
    expect(h.update).not.toHaveBeenCalled()
  })

  it('NOT_A_LOCATION for a driver without a build, and for an unknown driver', async () => {
    await db('nivaro_hub_drivers').where({ id: driverId }).update({ location_build_id: null })
    await expect(planAgentUpdate(driverId)).rejects.toMatchObject({ code: 'NOT_A_LOCATION' })
    await expect(planAgentUpdate(99999)).rejects.toMatchObject({ code: 'NOT_A_LOCATION' })
  })

  it('ALREADY_RUNNING while the lock is held', async () => {
    const hash = await planHash()
    const locks = defaultKeyedLock()
    const t = await locks.take(locationAgentLockKey(driverId))
    h.health.mockResolvedValue(health())
    try {
      await expect(runAgentUpdate(driverId, hash, ACTOR, fast)).rejects.toMatchObject({
        code: 'ALREADY_RUNNING'
      })
    } finally {
      await locks.release(locationAgentLockKey(driverId), t as string)
    }
  })

  it('ALREADY_RUNNING for a fresh running row; a dead one is marked interrupted', async () => {
    const hash = await planHash()
    const location = (await listLocationBuilds())[0]
    const mk = (heartbeat: Date) =>
      insertLocationBuild({
        key: `loc-a-agent-old${heartbeat.getTime()}`,
        connection_id: 4,
        kind: 'agent_update',
        driver_id: driverId,
        status: 'running',
        plan: {},
        plan_hash: 'h'.repeat(64),
        made: { resources: {}, adopted: [], change_ids: {} },
        steps: [],
        created_by: null,
        heartbeat_at: heartbeat
      })
    expect(location).toBeTruthy()
    const fresh = await mk(new Date())
    h.health.mockResolvedValue(health())
    await expect(
      runAgentUpdate(driverId, hash, ACTOR, { ...fast, pollMs: 60_000 })
    ).rejects.toMatchObject({ code: 'ALREADY_RUNNING' })
    await patchLocationBuild(fresh, { heartbeat_at: new Date(Date.now() - 600_000) })
    h.health.mockReset()
    h.health.mockResolvedValueOnce(health()).mockResolvedValue(current())
    h.update.mockResolvedValue({ updating: ['agent'] })
    await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect((await readLocationBuild(fresh))?.status).toBe('interrupted')
  })

  it('a pin mismatch on the plan read suspends and records a failed row', async () => {
    const hash = await planHash()
    h.health.mockRejectedValueOnce(new AgentError('PIN_MISMATCH', 0, 'other certificate'))
    const id = await runAgentUpdate(driverId, hash, ACTOR, fast)
    expect((await readLocationBuild(id))?.error_code).toBe('AGENT_FINGERPRINT_CHANGED')
    expect((await storedConfig()).suspended).toBe(true)
  })

  it('suspending keeps a change made to the config meanwhile', async () => {
    const hash = await planHash()
    h.health.mockResolvedValueOnce(health())
    h.update.mockImplementationOnce(async () => {
      const cfg = await storedConfig()
      await db('nivaro_hub_drivers')
        .where({ id: driverId })
        .update({ config: JSON.stringify({ ...cfg, edge_target: 'new.example.com' }) })
      throw new AgentError('PIN_MISMATCH', 0, 'x')
    })
    await runAgentUpdate(driverId, hash, ACTOR, fast)
    const cfg = await storedConfig()
    expect(cfg.suspended).toBe(true)
    expect(cfg.edge_target).toBe('new.example.com')
  })
})

describe('suspension', () => {
  const stored = {
    agent_url: 'https://203.0.113.9:7480',
    dns_mode: 'manual',
    edge_target: 'e.example.com',
    agent_fingerprint: FP,
    suspended: true
  } as never

  it('an ordinary edit keeps it, and it must be a boolean', () => {
    const r = checkDockerConfig({ edge_target: 'x.example.com' }, stored)
    expect(r.ok && r.config.suspended).toBe(true)
    expect(checkDockerConfig({ suspended: 'yes' }, stored).ok).toBe(false)
    const plain = checkDockerConfig({ edge_target: 'x.example.com' }, {
      ...(stored as object),
      suspended: undefined
    } as never)
    expect(plain.ok && 'suspended' in plain.config).toBe(false)
  })

  it('an edit cannot clear or set it; an echo of the stored value is accepted', () => {
    const clear = checkDockerConfig({ suspended: false }, stored)
    expect(clear.ok).toBe(false)
    expect(!clear.ok && clear.message).toContain('Lift suspension')
    const echo = checkDockerConfig({ suspended: true }, stored)
    expect(echo.ok && echo.config.suspended).toBe(true)
    const set = checkDockerConfig({ suspended: true }, {
      ...(stored as object),
      suspended: false
    } as never)
    expect(set.ok).toBe(false)
  })

  it('a create refuses suspended: true', () => {
    const r = checkDockerConfig({
      agent_url: 'https://agent.example.com',
      dns_mode: 'manual',
      edge_target: 'e.example.com',
      suspended: true
    })
    expect(r.ok).toBe(false)
  })

  it('a malformed plan hash is refused before any row is written', async () => {
    await expect(runAgentUpdate(driverId, 'nope', ACTOR, fast)).rejects.toMatchObject({
      code: 'STALE_PLAN'
    })
    expect((await listLocationBuilds()).filter((b) => b.kind === 'agent_update')).toHaveLength(0)
  })

  it('a suspended driver is refused before any connection', async () => {
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify(stored) })
    await expect(planAgentUpdate(driverId)).rejects.toMatchObject({ code: 'LOCATION_SUSPENDED' })
    expect(h.health).not.toHaveBeenCalled()
  })

  it('clearSuspension lifts it and records an audit row', async () => {
    await db('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify(stored) })
    await clearSuspension(driverId, ACTOR)
    expect((await storedConfig()).suspended).toBeUndefined()
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'hub-location-suspension-clear' })
    )
    h.health.mockResolvedValue(health())
    await expect(planAgentUpdate(driverId)).resolves.toBeTruthy()
  })
})

describe('describeAgentError', () => {
  it('names the manual step on an AWS location', () => {
    const e = new AgentError('AGENT_TOO_OLD', 404, 'old')
    expect(describeAgentError(e, { location: true })).toContain(
      'Update the agent on this AWS location'
    )
  })
})
