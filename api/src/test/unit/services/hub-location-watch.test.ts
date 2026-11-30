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

const listResources = vi.fn()
const readResourceMock = vi.fn()
vi.mock('../../../services/hub/providers/store.js', async (orig) => ({
  ...(await orig<object>()),
  listResources,
  readResource: readResourceMock
}))
const getDriverMock = vi.fn()
const updateDriverMock = vi.fn()
vi.mock('../../../services/hub/drivers.js', async (orig) => ({
  ...(await orig<object>()),
  getDriver: getDriverMock,
  updateDriver: updateDriverMock
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { up } = await import('../../../db/migrations/587_hub_location_builds.js')
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const {
  hubAddressDrift,
  planHubAddressUpdate,
  staleLocationTick,
  agentAddressAnswer,
  settleAddressUpdate
} = await import('../../../services/hub/location/watch.js')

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

  it('a failed build whose only part is a pending instance (no id recorded) still bills', async () => {
    // RunInstances made the instance, then the wait failed: the row has no provider id and lives
    // only under made.pending. AWS may bill for it, so the watcher must count it.
    const id = await build('failed', { key: 'pending-only', hoursOld: 30, made: false })
    const row = await readLocationBuild(id)
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({
        made: JSON.stringify({ ...row?.made, pending: { instance: 77 } }),
        updated_at: ago(30)
      })
    const asked: number[][] = []
    const { raised, d } = deps()
    await staleLocationTick({
      ...d,
      liveParts: async (ids: number[]) => {
        asked.push(ids)
        return ids
      }
    })
    expect(asked).toEqual([[77]])
    expect(raised).toHaveLength(1)
    expect(String(raised[0].message)).toContain('pending-only left half made')
    // Once the pending row is gone (deleted at AWS, or discarded) nothing is raised.
    gone.add(77)
    const again = deps()
    await staleLocationTick(again.d)
    expect(again.raised).toHaveLength(0)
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
    listResources.mockReset()
    readResourceMock.mockReset()
    planResourceChange.mockResolvedValue({ changeId: 77, planHash: 'p'.repeat(64) })
  })

  it('refuses ADDRESS_UPDATE_OPEN while an address update is open; a day-old one is failed and replaced', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    const deps = {
      getDriver: async () => driver({ hub_cidrs: ['203.0.113.7/32'] }),
      readResource: (async () => null) as never,
      appDatabaseGroups: async () => []
    }
    await planHubAddressUpdate(5, ['198.51.100.4/32'], deps)
    await expect(planHubAddressUpdate(5, ['198.51.100.5/32'], deps)).rejects.toMatchObject({
      code: 'ADDRESS_UPDATE_OPEN'
    })
    expect(planResourceChange).toHaveBeenCalledTimes(1)
    // The open one is a day old: abandoned (failed), and the new plan goes ahead.
    const [open] = (await db('nivaro_hub_location_builds').where({
      kind: 'address_update'
    })) as Array<{ id: number }>
    await db('nivaro_hub_location_builds')
      .where({ id: open.id })
      .update({ created_at: ago(25) })
    await planHubAddressUpdate(5, ['198.51.100.5/32'], deps)
    expect((await readLocationBuild(open.id, db))?.status).toBe('failed')
    const rows = (await db('nivaro_hub_location_builds')
      .where({ kind: 'address_update' })
      .orderBy('id')) as Array<{ key: string; status: string }>
    expect(rows.map((r) => [r.key, r.status])).toEqual([
      ['east-address-1', 'failed'],
      ['east-address-2', 'planned']
    ])
  })

  it("address update plan changes only the agent group's ingress", async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    const r = await planHubAddressUpdate(5, ['198.51.100.4/32'], {
      getDriver: async () => driver({ hub_cidrs: ['203.0.113.7/32'] }),
      readResource: (async () => null) as never,
      appDatabaseGroups: async () => []
    })
    expect(r).toMatchObject({ changeId: 77, planHash: 'p'.repeat(64) })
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

  const AGENT = 'sg-0agent'
  const rule = (extra: Record<string, unknown>) => ({
    protocol: 'tcp',
    from_port: 5432,
    to_port: 5432,
    ...extra
  })
  const appSg = (id: number, ingress: unknown[], app = 7, env = 8) => ({
    id,
    app_id: app,
    environment_id: env,
    desired: { ingress }
  })

  it('an app database group gets its own app-scope change; the location change stays shared', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    readResourceMock.mockImplementation(async (id: number) =>
      id === 12 ? { id: 12, external_id: AGENT, desired: null } : null
    )
    // sg 31 is attached to an RDS instance and has the agent rule; sg 32 has no 5432 rule from the
    // agent group; sg 33 has the rule but no RDS instance attaches it; sg 34 has another source.
    listResources.mockImplementation(async (f: { type: string }) =>
      f.type === 'aws.rds_instance'
        ? [
            { id: 90, refs: [{ field: 'security_groups', resourceId: 31 }] },
            { id: 91, refs: [{ field: 'security_groups', resourceId: 32 }] },
            { id: 92, refs: [{ field: 'security_groups', resourceId: 34 }] }
          ]
        : [
            appSg(31, [rule({ source_group: AGENT }), rule({ cidr: '203.0.113.7/32' })]),
            appSg(32, [rule({ cidr: '203.0.113.7/32' })]),
            appSg(33, [rule({ source_group: AGENT })]),
            appSg(34, [rule({ source_group: 'sg-other' })])
          ]
    )
    planResourceChange
      .mockResolvedValueOnce({ changeId: 77, planHash: 'p'.repeat(64) })
      .mockResolvedValueOnce({ changeId: 78, planHash: 'q'.repeat(64) })
    const r = await planHubAddressUpdate(5, ['198.51.100.4/32'], {
      getDriver: async () => driver({})
    })
    expect(planResourceChange).toHaveBeenCalledTimes(2)
    const [shared] = planResourceChange.mock.calls[0]
    expect(shared.scope).toBe('shared')
    expect(shared.ops).toHaveLength(1)
    const [appReq, actor] = planResourceChange.mock.calls[1]
    expect(actor.isAdmin).toBe(true)
    expect(appReq).toMatchObject({ scope: 'app', appId: 7, environmentId: 8 })
    expect(appReq.ops).toEqual([
      {
        action: 'update',
        resourceId: 31,
        fields: {
          ingress: [rule({ source_group: AGENT }), rule({ cidr: '198.51.100.4/32' })]
        }
      }
    ])
    expect(r.changeIds).toEqual({ address: 77, app_7_8: 78 })
    const row = (await db('nivaro_hub_location_builds')
      .where({ kind: 'address_update' })
      .first()) as {
      id: number
    }
    expect((await readLocationBuild(row.id, db))?.made.change_ids).toEqual({
      address: 77,
      app_7_8: 78
    })
  })

  it('one app-scope change per app environment', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    readResourceMock.mockImplementation(async (id: number) =>
      id === 12 ? { id: 12, external_id: AGENT, desired: null } : null
    )
    listResources.mockImplementation(async (f: { type: string }) =>
      f.type === 'aws.rds_instance'
        ? [
            { id: 90, refs: [{ field: 'security_groups', resourceId: 31 }] },
            { id: 91, refs: [{ field: 'security_groups', resourceId: 32 }] }
          ]
        : [
            appSg(31, [rule({ source_group: AGENT })], 7, 8),
            appSg(32, [rule({ source_group: AGENT })], 7, 9)
          ]
    )
    planResourceChange.mockResolvedValue({ changeId: 5, planHash: 'p'.repeat(64) })
    await planHubAddressUpdate(5, ['198.51.100.4/32'], { getDriver: async () => driver({}) })
    expect(planResourceChange).toHaveBeenCalledTimes(3)
  })

  it('refuses 0.0.0.0/0 when only an app group would widen', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    readResourceMock.mockImplementation(async (id: number) =>
      id === 12 ? { id: 12, external_id: AGENT, desired: null } : null
    )
    listResources.mockImplementation(async (f: { type: string }) =>
      f.type === 'aws.rds_instance'
        ? [{ id: 90, refs: [{ field: 'security_groups', resourceId: 31 }] }]
        : [appSg(31, [rule({ source_group: AGENT })])]
    )
    await expect(
      planHubAddressUpdate(5, ['0.0.0.0/0'], { getDriver: async () => driver({}) })
    ).rejects.toMatchObject({ code: 'DB_NEEDS_HUB_ADDRESS' })
    expect(planResourceChange).not.toHaveBeenCalled()
  })

  it('skips a group with no stored ingress and lists it; cidr6 rules count as address rules', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5, made: { db_sg: 13 } })
    readResourceMock.mockImplementation(async (id: number) =>
      id === 13
        ? { id: 13, external_id: 'sg-db', desired: { ingress: [] } }
        : id === 12
          ? { id: 12, external_id: AGENT, desired: null }
          : null
    )
    const r = await planHubAddressUpdate(5, ['198.51.100.4/32'], {
      getDriver: async () => driver({}),
      appDatabaseGroups: async () => [
        appSg(41, [rule({ source_group: AGENT }), rule({ cidr6: '2001:db8::/64' })]) as never,
        { id: 42, app_id: 7, environment_id: 8, desired: null } as never
      ]
    })
    expect(r.skipped).toEqual([13, 42])
    const [appReq] = planResourceChange.mock.calls[1]
    expect(appReq.ops[0].fields.ingress).toEqual([
      rule({ source_group: AGENT }),
      rule({ cidr: '198.51.100.4/32' })
    ])
  })

  it('refuses a bad cidr list', async () => {
    await build('ready', { key: 'east', hoursOld: 100, driver: 5 })
    await expect(
      planHubAddressUpdate(5, ['not-an-address'], { getDriver: async () => driver({}) })
    ).rejects.toThrow(/IPv4/)
    expect(planResourceChange).not.toHaveBeenCalled()
  })
})

describe('address update settle', () => {
  beforeEach(async () => {
    await db('nivaro_hub_location_builds').delete()
    await db.schema.dropTableIfExists('nivaro_hub_resource_changes')
    await db.schema.createTable('nivaro_hub_resource_changes', (t) => {
      t.integer('id').primary()
      t.string('status')
    })
    getDriverMock.mockReset()
    updateDriverMock.mockReset()
    getDriverMock.mockResolvedValue(driver({ hub_cidrs: ['203.0.113.7/32'] }))
  })

  async function row(changeIds: Record<string, number>): Promise<number> {
    return insertLocationBuild(
      {
        key: 'east-address-1',
        connection_id: 1,
        kind: 'address_update',
        driver_id: 5,
        status: 'planned',
        plan: { hub_cidrs: ['198.51.100.4/32'] },
        plan_hash: 'h'.repeat(64),
        made: { resources: {}, adopted: [], change_ids: changeIds },
        steps: [],
        created_by: null
      },
      db
    )
  }
  const changes = (rows: Array<[number, string]>) =>
    db('nivaro_hub_resource_changes').insert(rows.map(([id, status]) => ({ id, status })))

  it('waits for every change before the driver list moves', async () => {
    const id = await row({ address: 1, app_7_8: 2 })
    await changes([
      [1, 'applied'],
      [2, 'applying']
    ])
    expect(await settleAddressUpdate(id)).toBe(false)
    expect(updateDriverMock).not.toHaveBeenCalled()
    await db('nivaro_hub_resource_changes').where({ id: 2 }).update({ status: 'applied' })
    expect(await settleAddressUpdate(id)).toBe(true)
    expect(updateDriverMock).toHaveBeenCalledTimes(1)
    expect((await readLocationBuild(id, db))?.status).toBe('ready')
  })

  it('fails the row when any change fails, leaving the driver list alone', async () => {
    const id = await row({ address: 1, app_7_8: 2 })
    await changes([
      [1, 'applied'],
      [2, 'failed']
    ])
    expect(await settleAddressUpdate(id)).toBe(true)
    expect(updateDriverMock).not.toHaveBeenCalled()
    expect((await readLocationBuild(id, db))?.status).toBe('failed')
  })
})
