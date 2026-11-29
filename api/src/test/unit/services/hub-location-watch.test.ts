// Watchers for AWS deploy locations: the hourly stale-build issue (one per build, raised again
// each tick but grouped by its stable key, notified once), and Hub address drift with its
// address-update plan. Real SQLite build rows (migration 587); the engine and the issue tracker
// are fakes, so no AWS call and no Redis.
import type { Knex } from 'knex'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

const planResourceChange = vi.fn()
const planCarriedResourceChange = vi.fn()
vi.mock('../../../services/hub/providers/engine/contract.js', async (orig) => ({
  ...(await orig<object>()),
  planResourceChange,
  planCarriedResourceChange
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { up } = await import('../../../db/migrations/587_hub_location_builds.js')
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const { hubAddressDrift, planHubAddressUpdate, staleLocationTick, agentAddressAnswer } =
  await import('../../../services/hub/location/watch.js')

import type { DockerDriverRow } from '../../../services/hub/drivers.js'
import type { LocationStatus } from '../../../services/hub/location/types.js'

const HOUR = 3_600_000
const NOW = new Date('2026-11-29T12:00:00Z')
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR)

async function build(
  status: LocationStatus,
  o: {
    key: string
    hoursOld: number
    made?: boolean | Record<string, number>
    driver?: number | null
  }
): Promise<number> {
  const id = await insertLocationBuild(
    {
      key: o.key,
      connection_id: 1,
      kind: 'build',
      driver_id: o.driver ?? null,
      status,
      plan: {},
      plan_hash: 'h'.repeat(64),
      made: {
        resources:
          o.made === false
            ? {}
            : { vpc: 11, agent_sg: 12, ...(typeof o.made === 'object' ? o.made : {}) },
        adopted: [],
        change_ids: {}
      },
      steps: [],
      created_by: null
    },
    db
  )
  await db('nivaro_hub_location_builds')
    .where({ id })
    .update({ updated_at: ago(o.hoursOld) })
  return id
}

const gone = new Set<number>()

function deps() {
  const raised: Array<Record<string, unknown>> = []
  const notices: Array<{ subject: string; message: string }> = []
  const claimed = new Set<number>()
  return {
    raised,
    notices,
    d: {
      now: () => NOW,
      liveParts: async (ids: number[]) => ids.filter((i) => !gone.has(i)),
      monthlyCents: async () => 4200,
      raise: async (o: Record<string, unknown>) => {
        raised.push(o)
        return 1
      },
      claimNotice: async (id: number) => {
        if (claimed.has(id)) return false
        claimed.add(id)
        return true
      },
      notify: async (n: { subject: string; message: string }) => {
        notices.push(n)
      }
    }
  }
}

const driver = (config: Record<string, unknown>): DockerDriverRow =>
  ({ id: 5, kind: 'docker', name: 'East', config, secret: null }) as unknown as DockerDriverRow

describe('stale location builds', () => {
  beforeAll(async () => {
    await up(db)
  })
  beforeEach(async () => {
    await db('nivaro_hub_location_builds').delete()
    gone.clear()
  })

  it('a removal stuck in removing for over 2 hours raises the still-billing issue', async () => {
    await build('removing', { key: 'east', hoursOld: 3 })
    await build('removing', { key: 'fresh', hoursOld: 1 })
    const { raised, d } = deps()
    await staleLocationTick(d)
    expect(raised).toHaveLength(1)
    expect(raised[0].message).toBe('AWS location east removal stopped: $42/month still billing')
    expect(raised[0].refreshDetails).toBe(true)
  })

  it('a failed removal row flags its build, even when the build row reads removed', async () => {
    await build('removed', { key: 'east', hoursOld: 1 })
    const rid = await build('failed', { key: 'east-removal-1', hoursOld: 1 })
    await db('nivaro_hub_location_builds').where({ id: rid }).update({ kind: 'removal' })
    const { raised, d } = deps()
    await staleLocationTick(d)
    expect(raised).toHaveLength(1)
    expect(raised[0].message).toContain('removal stopped')
  })

  it('a build whose made parts are all deleted is not flagged', async () => {
    await build('failed', { key: 'east', hoursOld: 30 })
    await build('removing', { key: 'west', hoursOld: 5 })
    gone.add(11)
    gone.add(12)
    const { raised, d } = deps()
    await staleLocationTick(d)
    expect(raised).toHaveLength(0)
  })

  it('stale build raises one issue per build, not one per tick', async () => {
    await build('failed', { key: 'east', hoursOld: 30 })
    await build('interrupted', { key: 'west', hoursOld: 48 })
    const { raised, notices, d } = deps()
    await staleLocationTick(d)
    await staleLocationTick(d)
    // Two builds, two ticks: the same stable key each time (the tracker keeps one open issue)...
    expect(new Set(raised.map((r) => r.fingerprint)).size).toBe(2)
    expect(raised.every((r) => r.refreshDetails === true)).toBe(true)
    expect(raised.map((r) => r.message)).toContain('AWS location east left half made: $42/month')
    // ...and the person is told once per build.
    expect(notices).toHaveLength(2)
  })

  it('ready build never raised', async () => {
    await build('ready', { key: 'ok', hoursOld: 500 })
    await build('running', { key: 'busy', hoursOld: 500 })
    await build('failed', { key: 'fresh', hoursOld: 2 })
    await build('failed', { key: 'nothing-made', hoursOld: 50, made: false })
    const { raised, d } = deps()
    await staleLocationTick(d)
    expect(raised).toHaveLength(0)
  })

  it('a planned build that already made parts is stale too', async () => {
    await build('planned', { key: 'half', hoursOld: 26 })
    const { raised, d } = deps()
    await staleLocationTick(d)
    expect(raised).toHaveLength(1)
  })
})

describe('Hub address drift', () => {
  it('drift detected only when unreachable and outside the cidrs', async () => {
    const d = driver({ hub_cidrs: ['203.0.113.7/32'] })
    expect(hubAddressDrift(d, '198.51.100.4/32')).toEqual({
      drift: true,
      current: '198.51.100.4/32'
    })
    expect(hubAddressDrift(d, '203.0.113.7/32').drift).toBe(false)
    expect(hubAddressDrift(d, null)).toEqual({ drift: false, current: null })
    const detect = async () => '198.51.100.4/32'
    // Unreachable agent: the answer names the new address.
    expect(await agentAddressAnswer(d, { unreachable: true }, detect)).toEqual({
      agent: 'HUB_ADDRESS_CHANGED',
      current_address: '198.51.100.4/32'
    })
    // A reachable agent is never asked about the address.
    expect(await agentAddressAnswer(d, { unreachable: false }, detect)).toBeNull()
  })

  it('anywhere never drifts', async () => {
    expect(hubAddressDrift(driver({ hub_cidrs: ['0.0.0.0/0'] }), '198.51.100.4/32').drift).toBe(
      false
    )
    expect(hubAddressDrift(driver({}), '198.51.100.4/32').drift).toBe(false)
    expect(hubAddressDrift(driver({ hub_cidrs: [] }), '198.51.100.4/32').drift).toBe(false)
  })
})

describe('address update plan', () => {
  beforeEach(async () => {
    await db('nivaro_hub_location_builds').delete()
    planResourceChange.mockReset()
    planCarriedResourceChange.mockReset()
    planResourceChange.mockResolvedValue({ changeId: 77, planHash: 'p'.repeat(64) })
  })

  it("address update plan changes only the agent group's ingress", async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    const r = await planHubAddressUpdate(5, ['198.51.100.4/32'], {
      getDriver: async () => driver({ hub_cidrs: ['203.0.113.7/32'] }),
      readResource: (async () => null) as never,
      appDatabaseGroups: async () => []
    })
    expect(r).toEqual({ changeId: 77, planHash: 'p'.repeat(64) })
    expect(planCarriedResourceChange).not.toHaveBeenCalled()
    const [req, actor] = planResourceChange.mock.calls[0]
    expect(actor.isAdmin).toBe(true)
    expect(req.scope).toBe('shared')
    expect(req.connectionId).toBe(1)
    expect(req.ops).toHaveLength(1)
    expect(req.ops[0].action).toBe('update')
    expect(req.ops[0].resourceId).toBe(12)
    expect(Object.keys(req.ops[0].fields)).toEqual(['ingress'])
    expect(req.ops[0].fields.ingress).toEqual([
      { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.4/32' }
    ])
    // Recorded as its own row; the driver config waits for the change to be applied.
    const rows = (await db('nivaro_hub_location_builds').where({
      kind: 'address_update'
    })) as Array<{ id: number; key: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].key).toBe('east-address-1')
    const row = await readLocationBuild(rows[0].id, db)
    expect(row?.made.change_ids).toEqual({ address: 77 })
    expect(row?.status).toBe('planned')
    expect(row?.driver_id).toBe(5)
  })

  it("also rewrites the location database group's address rules, keeping the agent-group rule", async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5, made: { db_sg: 13 } })
    const agentRule = { protocol: 'tcp', from_port: 5432, to_port: 5432, source_group: 'sg-0agent' }
    const readResource = vi.fn(async (id: number) =>
      id === 13
        ? {
            id: 13,
            desired: {
              ingress: [
                agentRule,
                { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '203.0.113.7/32' }
              ]
            }
          }
        : null
    )
    await planHubAddressUpdate(5, ['198.51.100.4/32'], {
      getDriver: async () => driver({}),
      readResource: readResource as never,
      appDatabaseGroups: async () => []
    })
    const [req] = planResourceChange.mock.calls[0]
    expect(req.ops).toHaveLength(2)
    expect(req.ops[1]).toEqual({
      action: 'update',
      resourceId: 13,
      fields: {
        ingress: [
          agentRule,
          { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '198.51.100.4/32' }
        ]
      }
    })
  })

  it('refuses 0.0.0.0/0 when a database group would be widened', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5, made: { db_sg: 13 } })
    await expect(
      planHubAddressUpdate(5, ['0.0.0.0/0'], {
        getDriver: async () => driver({}),
        readResource: (async () => ({ id: 13, desired: { ingress: [] } })) as never,
        appDatabaseGroups: async () => []
      })
    ).rejects.toMatchObject({ code: 'DB_NEEDS_HUB_ADDRESS' })
    expect(planResourceChange).not.toHaveBeenCalled()
  })

  it('refuses a bad cidr list', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    await expect(
      planHubAddressUpdate(5, ['not-an-address'], { getDriver: async () => driver({}) })
    ).rejects.toThrow(/IPv4/)
    expect(planResourceChange).not.toHaveBeenCalled()
  })
})
