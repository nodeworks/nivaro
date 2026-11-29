import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: updating the agent and Traefik on a location's box. The plan shows
// the running versions next to this Hub release's pins; the run calls the agent's self update and
// then waits, over the pinned connection, for the new version. The agent is a mock here; the
// client's own 404 -> AGENT_TOO_OLD mapping is checked against a fetch stub.

const h = vi.hoisted(() => ({ db: null as unknown, health: vi.fn(), update: vi.fn() }))

vi.mock('../../../db/index.js', () => ({
  get db() {
    return h.db
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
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
const { sealSecret } = await import('../../../services/hub/secrets.js')
const { planAgentUpdate, runAgentUpdate } = await import(
  '../../../services/hub/location/agent-update.js'
)
const { LOCATION_AGENT_IMAGE, LOCATION_AGENT_VERSION, LOCATION_TRAEFIK_IMAGE } = await import(
  '../../../services/hub/location/images.js'
)
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)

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
    expect(p.from).toEqual({ agent: '0.2.5', traefik: OLD_TRAEFIK })
    expect(p.to).toEqual({ agent: LOCATION_AGENT_IMAGE, traefik: LOCATION_TRAEFIK_IMAGE })
    expect(p.plan_hash).toMatch(/^[0-9a-f]{64}$/)
    expect((await planAgentUpdate(driverId)).plan_hash).toBe(p.plan_hash)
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
    expect(row?.key).toBe('loc-a-agent-1')
    expect(row?.status).toBe('ready')
    expect(row?.driver_id).toBe(driverId)
    expect(h.update).toHaveBeenCalledWith({
      agent_image: LOCATION_AGENT_IMAGE,
      traefik_image: LOCATION_TRAEFIK_IMAGE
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

describe('describeAgentError', () => {
  it('names the manual step on an AWS location', () => {
    const e = new AgentError('AGENT_TOO_OLD', 404, 'old')
    expect(describeAgentError(e, { location: true })).toContain(
      'Update the agent on this AWS location'
    )
  })
})
