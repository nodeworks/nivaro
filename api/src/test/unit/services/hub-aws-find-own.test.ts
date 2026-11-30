import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A row with no provider id is not proof that nothing was made (2026-11-29). A create inserts its
// resource row before the provider call; when RunInstances answers and the wait then fails, the
// row keeps no id while the instance bills. A deploy-location build tracks such rows under
// `made.pending`. Before this fix a delete of the row was planned as "already gone, the Hub
// forgets it", a location removal skipped it, and a discard said "never reached the provider" —
// each left a billing instance nobody saw. Now the engine asks the provider by the row's resource
// tag (adapter `findOwn`) first and acts only on a part it can prove is THIS Hub's: the row's tag,
// this Hub's identity tag (`nivaro-hub:hub`, row ids repeat across Hubs on one account) and the
// row's app / environment tags. Found → the id goes back on the row and the delete is real (or
// the discard is refused). Another Hub's part is ignored; a part with no identity tag (made before
// it existed) is never deleted but flagged as possibly billing; two of this Hub's own refuse.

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
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
const trackError = vi.fn(async (_o: Record<string, unknown>) => null)
vi.mock('../../../services/error-tracking.js', async (orig) => ({
  ...(await orig<object>()),
  trackError
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const registry = await import('../../../services/hub/providers/registry.js')
const store = await import('../../../services/hub/providers/store.js')
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const engine = await import('../../../services/hub/providers/engine/contract.js')
const deps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
const { discardFailedCreate } = await import('../../../services/hub/providers/engine/discard.js')
const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { hubTags } = await import('../../../services/hub/providers/aws/client.js')
const { partState } = await import('../../../services/hub/providers/aws/reads.js')
const { hubIdentity } = await import('../../../services/hub/providers/hub-identity.js')
const { insertLocationBuild, readLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const { planLocationRemoval, startLocationRemoval, runLocationRemoval } = await import(
  '../../../services/hub/location/remove.js'
)
const { memoryKeyedLock } = await import('../../../services/hub/create/store.js')
const H = await import('./hub-aws-harness.js')

import type { HubActor, PlanRequest } from '../../../services/hub/providers/engine/contract.js'
import type { Observed } from '../../../services/hub/providers/types.js'

const MIGRATIONS = [
  '542_hub_tables',
  '543_hub_promotions',
  '544_hub_databases',
  '545_hub_creations',
  '546_hub_stack_settings',
  '550_hub_oidc',
  '551_hub_signins',
  '552_hub_shared_deployments',
  '553_hub_moves',
  '555_hub_stack_files',
  '565_hub_release_ops',
  '566_hub_fleet',
  '567_hub_capacity',
  '568_hub_ops',
  '569_hub_data',
  '570_hub_people_owner_policy',
  '571_hub_app_templates',
  '573_hub_change_ops',
  '582_hub_providers',
  '583_hub_provider_hooks',
  '584_hub_provider_bindings',
  '585_hub_cost_live',
  '586_hub_provider_costs',
  '587_hub_location_builds'
]

const ADMIN: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-000000000001',
  isAdmin: true,
  via: 'session'
}

/** Another Hub on the same AWS account. */
const OTHER_HUB = 'aaaaaaaaaaaaaaaaaaaaaaaa'

interface Tags {
  /** This Hub's identity by default; null = no identity tag (made before it existed). */
  hub?: string | null
  app?: string
  env?: string
}

const NS = 'xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"'
const SUBNET = 'subnet-0fff6666'
const tagSet = (row: string, t: Tags = {}) => {
  const hub = t.hub === undefined ? H.HUB_ID : t.hub
  const kv: Array<[string, string]> = [['nivaro-hub:resource', row]]
  if (hub) kv.push(['nivaro-hub:hub', hub])
  if (t.app) kv.push(['nivaro-hub:app', t.app])
  if (t.env) kv.push(['nivaro-hub:env', t.env])
  return `<tagSet>${kv.map(([k, v]) => `<item><key>${k}</key><value>${v}</value></item>`).join('')}</tagSet>`
}
const reservation = (id: string, row: string, state: string, t: Tags = {}) =>
  `<item><instancesSet><item><instanceId>${id}</instanceId><imageId>ami-0abc0001</imageId><instanceState><code>16</code><name>${state}</name></instanceState><instanceType>t3.small</instanceType><subnetId>${SUBNET}</subnetId><groupSet/>${tagSet(row, t)}</item></instancesSet></item>`
const instancesXml = (items: string) =>
  `<DescribeInstancesResponse ${NS}><reservationSet>${items}</reservationSet></DescribeInstancesResponse>`
const volumesXml = (items: string) =>
  `<DescribeVolumesResponse ${NS}><volumeSet>${items}</volumeSet></DescribeVolumesResponse>`
const volumeItem = (id: string, row: string, status: string) =>
  `<item><volumeId>${id}</volumeId><size>20</size><availabilityZone>us-east-1a</availabilityZone><status>${status}</status><volumeType>gp3</volumeType><attachmentSet/>${tagSet(row)}</item>`
const addressesXml = (items: string) =>
  `<DescribeAddressesResponse ${NS}><addressesSet>${items}</addressesSet></DescribeAddressesResponse>`
const addressItem = (id: string, row: string) =>
  `<item><publicIp>203.0.113.30</publicIp><allocationId>${id}</allocationId><domain>vpc</domain>${tagSet(row)}</item>`
const natsXml = (items: string) =>
  `<DescribeNatGatewaysResponse ${NS}><natGatewaySet>${items}</natGatewaySet></DescribeNatGatewaysResponse>`
const natItem = (id: string, row: string, state: string) =>
  `<item><natGatewayId>${id}</natGatewayId><subnetId>${SUBNET}</subnetId><state>${state}</state><connectivityType>public</connectivityType><natGatewayAddressSet/>${tagSet(row)}</item>`

/** The tag filter a findOwn call sent: [filter name, value]. */
const filterOf = (c: { params: Record<string, string> }) => [
  c.params['Filter.1.Name'],
  c.params['Filter.1.Value.1']
]
const ids = (xs: Observed[] | undefined) => (xs ?? []).map((x) => x.externalId)

describe('the Hub identity tag', () => {
  it('is derived from ENCRYPTION_KEY, stable, and put on what the Hub makes', () => {
    expect(hubIdentity()).toBe(H.HUB_ID)
    expect(hubTags({ 'nivaro-hub:resource': '5' }, 'box')).toMatchObject({
      'nivaro-hub:managed': 'true',
      'nivaro-hub:hub': H.HUB_ID,
      'nivaro-hub:resource': '5',
      Name: 'box'
    })
  })

  it('RunInstances carries it', async () => {
    const h = H.harness({
      'ec2:DescribeInstances': (call) =>
        call.params['InstanceId.1']
          ? { body: instancesXml(reservation('i-0new0001', '41', 'running')) }
          : 'ec2-describe-instances-empty.xml',
      'ec2:RunInstances': {
        body: `<RunInstancesResponse ${NS}><instancesSet><item><instanceId>i-0new0001</instanceId></item></instancesSet></RunInstancesResponse>`
      }
    })
    const d = H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0abc0001' },
      { refs: { subnet: SUBNET, security_groups: [] } }
    )
    const [op] = awsProvider.plan(h.ctx, d, null)
    await awsProvider.apply(h.ctx, op, d)
    const run = h.of('RunInstances')[0].params
    const tags: Record<string, string> = {}
    for (let n = 1; run[`TagSpecification.1.Tag.${n}.Key`]; n++)
      tags[run[`TagSpecification.1.Tag.${n}.Key`]] = run[`TagSpecification.1.Tag.${n}.Value`]
    expect(tags['nivaro-hub:hub']).toBe(H.HUB_ID)
  })
})

describe('findOwn per type (by the Hub resource tag only)', () => {
  it('EC2 instance: every live one tagged for the row; terminated / shutting-down are gone', async () => {
    const h = H.harness({
      'ec2:DescribeInstances': [
        {
          body: instancesXml(
            reservation('i-0own0001', '41', 'running') +
              reservation('i-0oth0001', '41', 'running', { hub: OTHER_HUB })
          )
        },
        { body: instancesXml(reservation('i-0own0001', '41', 'shutting-down')) },
        { body: instancesXml(reservation('i-0own0001', '41', 'terminated')) },
        'ec2-describe-instances-empty.xml'
      ]
    })
    const found = await awsProvider.findOwn?.(h.ctx, 'aws.ec2_instance', 41)
    expect(ids(found)).toEqual(['i-0own0001', 'i-0oth0001'])
    expect(found?.[0].tags['nivaro-hub:hub']).toBe(H.HUB_ID)
    expect(filterOf(h.calls[0])).toEqual(['tag:nivaro-hub:resource', '41'])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.ec2_instance', 41)).toEqual([])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.ec2_instance', 41)).toEqual([])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.ec2_instance', 41)).toEqual([])
  })

  it('EBS volume: found by its tag; a deleting one is gone', async () => {
    const h = H.harness({
      'ec2:DescribeVolumes': [
        { body: volumesXml(volumeItem('vol-0own0001', '42', 'available')) },
        { body: volumesXml(volumeItem('vol-0own0001', '42', 'deleting')) },
        { body: volumesXml('') }
      ]
    })
    expect(ids(await awsProvider.findOwn?.(h.ctx, 'aws.ebs_volume', 42))).toEqual(['vol-0own0001'])
    expect(filterOf(h.calls[0])).toEqual(['tag:nivaro-hub:resource', '42'])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.ebs_volume', 42)).toEqual([])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.ebs_volume', 42)).toEqual([])
  })

  it('Elastic IP: found by its tag', async () => {
    const h = H.harness({
      'ec2:DescribeAddresses': [
        { body: addressesXml(addressItem('eipalloc-0own01', '43')) },
        { body: addressesXml('') }
      ]
    })
    expect(ids(await awsProvider.findOwn?.(h.ctx, 'aws.elastic_ip', 43))).toEqual([
      'eipalloc-0own01'
    ])
    expect(filterOf(h.calls[0])).toEqual(['tag:nivaro-hub:resource', '43'])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.elastic_ip', 43)).toEqual([])
  })

  it('NAT gateway: found by its tag; a deleting or deleted one is gone', async () => {
    const h = H.harness({
      'ec2:DescribeNatGateways': [
        { body: natsXml(natItem('nat-0own0001', '44', 'available')) },
        { body: natsXml(natItem('nat-0own0001', '44', 'deleting')) },
        { body: natsXml(natItem('nat-0own0001', '44', 'deleted')) }
      ]
    })
    expect(ids(await awsProvider.findOwn?.(h.ctx, 'aws.nat_gateway', 44))).toEqual(['nat-0own0001'])
    expect(filterOf(h.calls[0])).toEqual(['tag:nivaro-hub:resource', '44'])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.nat_gateway', 44)).toEqual([])
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.nat_gateway', 44)).toEqual([])
  })

  it('a type with no tag lookup answers [] without asking AWS', async () => {
    const h = H.harness({})
    expect(await awsProvider.findOwn?.(h.ctx, 'aws.security_group', 45)).toEqual([])
    expect(h.calls).toHaveLength(0)
  })
})

describe('a create that finds a part by its resource tag', () => {
  const d = () =>
    H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0abc0001' },
      { refs: { subnet: SUBNET, security_groups: [] } }
    )

  it("another Hub's #41 is not a collision: a fresh instance is made beside it", async () => {
    const other = H.harness({
      'ec2:DescribeInstances': (call) =>
        call.params['InstanceId.1']
          ? { body: instancesXml(reservation('i-0new0001', '41', 'running')) }
          : { body: instancesXml(reservation('i-0oth0001', '41', 'running', { hub: OTHER_HUB })) },
      'ec2:RunInstances': {
        body: `<RunInstancesResponse ${NS}><instancesSet><item><instanceId>i-0new0001</instanceId></item></instancesSet></RunInstancesResponse>`
      }
    })
    expect(await awsProvider.findExisting?.(other.ctx, 'aws.ec2_instance', d())).toBeNull()
    const [op] = awsProvider.plan(other.ctx, d(), null)
    const made = await awsProvider.apply(other.ctx, op, d())
    expect(made.externalId).toBe('i-0new0001')
    expect(other.of('RunInstances')).toHaveLength(1)
    expect(other.of('CreateTags')).toHaveLength(0)
  })

  it('a part with the row tag but no Hub identity is refused for a person to check', async () => {
    const legacy = H.harness({
      'ec2:DescribeInstances': {
        body: instancesXml(reservation('i-0legacy01', '41', 'running', { hub: null }))
      }
    })
    expect(
      (await awsProvider.findExisting?.(legacy.ctx, 'aws.ec2_instance', d()))?.externalId
    ).toBe('i-0legacy01')
    const [op] = awsProvider.plan(legacy.ctx, d(), null)
    const err = await awsProvider.apply(legacy.ctx, op, d()).catch((e) => e)
    expect(err.code).toBe('ALREADY_EXISTS')
    expect(err.message).toMatch(
      /\(i-0legacy01\) with this Hub row's tag but no Hub identity exists: check it, then adopt or delete it/
    )
    expect(legacy.of('RunInstances')).toHaveLength(0)
  })

  it("re-uses this Hub's own, never another Hub's beside it", async () => {
    const op = awsProvider.plan(H.harness({}).ctx, d(), null)[0]

    const mine = H.harness({
      'ec2:DescribeInstances': {
        body: instancesXml(
          reservation('i-0oth0001', '41', 'running', { hub: OTHER_HUB }) +
            reservation('i-0own0001', '41', 'running')
        )
      },
      // Re-using it brings its tags in line (its Name).
      'ec2:CreateTags': 'ec2-ok.xml'
    })
    const res = await awsProvider.apply(mine.ctx, op, d())
    expect(res.externalId).toBe('i-0own0001')
    expect(mine.of('RunInstances')).toHaveLength(0)
    expect(await awsProvider.findExisting?.(mine.ctx, 'aws.ec2_instance', d())).toBeNull()
  })

  it('two of this Hub own for one row: AMBIGUOUS_OWN, nothing is made or re-used', async () => {
    const h = H.harness({
      'ec2:DescribeInstances': {
        body: instancesXml(
          reservation('i-0own0001', '41', 'running') + reservation('i-0own0002', '41', 'running')
        )
      }
    })
    const [op] = awsProvider.plan(h.ctx, d(), null)
    const err = await awsProvider.apply(h.ctx, op, d()).catch((e) => e)
    expect(err.code).toBe('AMBIGUOUS_OWN')
    expect(err.message).toMatch(/i-0own0001, i-0own0002/)
    expect(h.of('RunInstances')).toHaveLength(0)
  })
})

// ── Through the change engine ──

let connId: number
let subnetRow: number
let appId: number
let envId: number
let clock: number

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = H.TEST_ENCRYPTION_KEY
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  const [a] = await db('nivaro_hub_apps').insert({ key: 'shop', name: 'Shop' })
  appId = Number(a)
  const [e] = await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'dev',
    position: 0,
    base_url: 'https://dev.example.com',
    hub_token: 'sealed-dev'
  })
  envId = Number(e)
  connId = (
    await store.createConnection({
      provider: 'aws',
      name: 'AWS',
      config: H.CONFIG,
      secrets: H.SECRETS
    })
  ).id
})

afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  registry.resetProvidersForTest()
  registry.registerProvider(awsProvider)
  locks.resetMemoryResourceLocksForTest()
  deps.resetResourceEngineForTest()
  trackError.mockClear()
  for (const t of [
    'nivaro_hub_resources',
    'nivaro_hub_resource_changes',
    'nivaro_hub_location_builds'
  ])
    await db(t).del()
  subnetRow = (
    await store.insertResource({
      connection_id: connId,
      provider: 'aws',
      type: 'aws.subnet',
      external_id: SUBNET,
      name: 'east-a',
      scope: 'shared',
      desired: { region: 'us-east-1', name: 'east-a', cidr: '10.0.1.0/24' },
      adopted: true
    })
  ).id
})

/** The row a create left when RunInstances answered but the id was never recorded. */
async function pendingInstance(o: { app?: boolean } = {}): Promise<number> {
  return (
    await store.insertResource({
      connection_id: connId,
      provider: 'aws',
      type: 'aws.ec2_instance',
      external_id: null,
      name: 'east-box',
      scope: o.app ? 'app' : 'shared',
      ...(o.app ? { app_id: appId, environment_id: envId } : {}),
      desired: {
        region: 'us-east-1',
        name: 'east-box',
        instance_type: 't3.small',
        image_id: 'ami-0abc0001',
        subnet: { resourceId: subnetRow }
      },
      refs: [{ field: 'subnet', resourceId: subnetRow }]
    })
  ).id
}

type Box = { row: string; state: string } & Tags

const UNAVAILABLE = {
  status: 503,
  body: '<Response><Errors><Error><Code>Unavailable</Code><Message>try later</Message></Error></Errors></Response>'
}

/**
 * EC2 with instances by id → their tags. The tag lookup answers nothing for its first `tagLag`
 * calls (EC2 lists a new instance late), then refuses from call `failFrom` on; TerminateInstances
 * terminates.
 */
function fakeEc2(o: { tagLag?: number; failFrom?: number } = {}) {
  const live = new Map<string, Box>()
  let tagCalls = 0
  const xml = (id: string, b: Box) => reservation(id, b.row, b.state, b)
  const h = H.harness({
    'ec2:DescribeInstances': (call) => {
      const byId = call.params['InstanceId.1']
      if (byId) {
        const i = live.get(byId)
        return { body: instancesXml(i ? xml(byId, i) : '') }
      }
      tagCalls++
      if (o.failFrom && tagCalls >= o.failFrom) return UNAVAILABLE
      if (tagCalls <= (o.tagLag ?? 0)) return 'ec2-describe-instances-empty.xml'
      const tag = call.params['Filter.1.Value.1']
      const hits = [...live].filter(([, i]) => i.row === tag && i.state !== 'terminated')
      return { body: instancesXml(hits.map(([id, i]) => xml(id, i)).join('')) }
    },
    'ec2:TerminateInstances': (call) => {
      const i = live.get(call.params['InstanceId.1'])
      if (i) i.state = 'terminated'
      return 'ec2-ok.xml'
    },
    'pricing:GetProducts': 'pricing-empty.json'
  })
  return { h, live, tagCalls: () => tagCalls, terminated: () => h.of('TerminateInstances') }
}

function useEngine(fetchImpl: (...args: any[]) => Promise<unknown>) {
  clock = Date.parse('2026-11-29T10:00:00Z')
  deps.configureResourceEngine({
    lock: () => locks.memoryResourceLock(),
    inline: true,
    now: () => (clock += 1000),
    fetch: { fetchImpl: fetchImpl as never },
    notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
  })
}

const deleteReq = (resourceId: number, app = false): PlanRequest => ({
  connectionId: connId,
  scope: app ? 'app' : 'shared',
  ...(app ? { appId, environmentId: envId } : {}),
  ops: [{ action: 'delete', resourceId }]
})

async function planAndStart(resourceId: number, app = false) {
  const p = await engine.planResourceChange(deleteReq(resourceId, app), ADMIN)
  const out = await engine.startResourceChange(
    p.changeId,
    { planHash: p.planHash, ...(p.needsConfirm ? { confirm: p.needsConfirm } : {}) },
    ADMIN
  )
  return { p, out }
}

const flagged = () => trackError.mock.calls.map((c) => String(c[0].message))

describe('a delete of a row with no provider id', () => {
  it("this Hub's part under the tag → the id goes on the row and the instance is terminated", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0own0001', { row: String(row), state: 'running' })
    // Another Hub's part with the same row number is listed too, and left alone.
    ec2.live.set('i-0oth0001', { row: String(row), state: 'running', hub: OTHER_HUB })
    const p = await engine.planResourceChange(deleteReq(row), ADMIN)
    expect(p.ops[0].kind).toBe('delete')
    expect(p.ops[0].externalId).toBe('i-0own0001')
    expect(p.ops[0].reason).not.toMatch(/already gone/)
    // A delete relies only on the part being there, never on its status.
    expect(p.ops[0].preconditions).toEqual({ $exists: true })
    expect((await store.readResource(row))?.external_id).toBe('i-0own0001')
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...(p.needsConfirm ? { confirm: p.needsConfirm } : {}) },
      ADMIN
    )
    expect(out.status).toBe('applied')
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0own0001'])
    expect(ec2.live.get('i-0oth0001')?.state).toBe('running')
    expect((await store.readResource(row))?.deleted_at).toBeTruthy()
    expect(trackError).not.toHaveBeenCalled()
  })

  it('AWS has nothing under the tag → "already gone", the Hub forgets the row', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    // Another row's instance is never taken for this one.
    ec2.live.set('i-0other001', { row: '999999', state: 'running' })
    const row = await pendingInstance()
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].externalId).toBeNull()
    expect(p.ops[0].reason).toMatch(/already gone/)
    expect(out.status).toBe('applied')
    expect(ec2.terminated()).toHaveLength(0)
    const after = await store.readResource(row)
    expect(after?.deleted_at).toBeTruthy()
    expect(after?.external_id).toBeNull()
    expect(trackError).not.toHaveBeenCalled()
  })

  it("another Hub's part with the same row number is never deleted (the row is forgotten)", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0oth0001', { row: String(row), state: 'running', hub: OTHER_HUB })
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].reason).toMatch(/already gone/)
    expect(out.status).toBe('applied')
    expect(ec2.terminated()).toHaveLength(0)
    expect(ec2.live.get('i-0oth0001')?.state).toBe('running')
    expect((await store.readResource(row))?.external_id).toBeNull()
    // A low note names it: this Hub forgot a row while a part with that number lives elsewhere.
    // (plan, the start's re-plan and the run each ask: one issue, its stable key bumped).
    const notes = trackError.mock.calls.map((c) => c[0])
    expect(notes.length).toBeGreaterThan(0)
    expect(new Set(notes.map((n) => n.fingerprint)).size).toBe(1)
    expect(notes.every((n) => n.severity === 'low')).toBe(true)
    expect(String(notes[0].message)).toMatch(/i-0oth0001 .*another Hub's identity/)
  })

  it("an untagged sibling is flagged even when this Hub's own part is found and deleted", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0own0003', { row: String(row), state: 'running' })
    ec2.live.set('i-0legacy03', { row: String(row), state: 'running', hub: null })
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].externalId).toBe('i-0own0003')
    expect(out.status).toBe('applied')
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0own0003'])
    expect(ec2.live.get('i-0legacy03')?.state).toBe('running')
    const notes = trackError.mock.calls.map((c) => c[0])
    expect(
      notes.some((n) => String(n.message).includes('i-0legacy03') && n.severity === 'medium')
    ).toBe(true)
    expect(notes.some((n) => String(n.message).includes('i-0own0003'))).toBe(false)
  })

  it('a part with no Hub identity tag (made before it) is not deleted, but flagged as billing', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0legacy01', { row: String(row), state: 'running', hub: null })
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].reason).toMatch(/already gone/)
    expect(out.status).toBe('applied')
    expect(ec2.terminated()).toHaveLength(0)
    const after = await store.readResource(row)
    expect(after?.deleted_at).toBeTruthy()
    expect(after?.external_id).toBeNull()
    expect(flagged().some((m) => m.includes('i-0legacy01') && /still be billing/.test(m))).toBe(
      true
    )
    const fp = new Set(trackError.mock.calls.map((c) => c[0].fingerprint))
    expect(fp.size).toBe(1)
  })

  it("the row's app and environment tags must match: another app's part is flagged, not deleted", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const wrong = await pendingInstance({ app: true })
    ec2.live.set('i-0wrong001', { row: String(wrong), state: 'running', app: 'blog', env: 'dev' })
    const a = await planAndStart(wrong, true)
    expect(a.p.ops[0].reason).toMatch(/already gone/)
    expect(ec2.terminated()).toHaveLength(0)
    expect(flagged().some((m) => m.includes('i-0wrong001'))).toBe(true)

    const right = await pendingInstance({ app: true })
    ec2.live.set('i-0right001', { row: String(right), state: 'running', app: 'shop', env: 'dev' })
    const b = await planAndStart(right, true)
    expect(b.out.status).toBe('applied')
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0right001'])
  })

  it('two of this Hub own under one row: AMBIGUOUS_OWN, nothing deleted or forgotten', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0own0001', { row: String(row), state: 'running' })
    ec2.live.set('i-0own0002', { row: String(row), state: 'running' })
    const err = await engine.planResourceChange(deleteReq(row), ADMIN).catch((e) => e)
    expect(err).toBeInstanceOf(engine.ResourceChangeError)
    expect(err.code).toBe('AMBIGUOUS_OWN')
    expect(err.message).toMatch(/i-0own0001, i-0own0002/)
    expect(ec2.terminated()).toHaveLength(0)
    const after = await store.readResource(row)
    expect(after?.deleted_at).toBeNull()
    expect(after?.external_id).toBeNull()
  })

  it('the run asks again: an instance EC2 lists only after the plan is still terminated', async () => {
    // The plan and the start's re-plan see nothing; by the time the step runs EC2 lists it.
    const ec2 = fakeEc2({ tagLag: 2 })
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0late001', { row: String(row), state: 'running' })
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].reason).toMatch(/already gone/)
    expect(out.status).toBe('applied')
    expect(ec2.tagCalls()).toBe(3)
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0late001'])
    const after = await store.readResource(row)
    expect(after?.external_id).toBe('i-0late001')
    expect(after?.deleted_at).toBeTruthy()
  })

  it('a tag lookup AWS refuses stops the plan (never read as "gone")', async () => {
    const ec2 = fakeEc2({ failFrom: 1 })
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    await expect(engine.planResourceChange(deleteReq(row), ADMIN)).rejects.toBeInstanceOf(
      engine.ResourceChangeError
    )
    expect((await store.readResource(row))?.deleted_at).toBeNull()
  })

  it('a tag lookup AWS refuses at RUN time fails the step; the row is kept', async () => {
    // Plan and the start's re-plan see nothing; the run's own lookup is refused.
    const ec2 = fakeEc2({ failFrom: 3 })
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    const { p, out } = await planAndStart(row)
    expect(p.ops[0].reason).toMatch(/already gone/)
    expect(out.status).toBe('failed')
    const change = await store.readChange(p.changeId)
    expect(change?.steps[0].status).toBe('failed')
    expect(ec2.terminated()).toHaveLength(0)
    const after = await store.readResource(row)
    expect(after?.deleted_at).toBeNull()
    expect(after?.external_id).toBeNull()
  })

  it('a status flip between plan and run does not block a delete', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0flip001', { row: String(row), state: 'running' })
    const p = await engine.planResourceChange(deleteReq(row), ADMIN)
    // The instance stops between the plan and the start.
    ;(ec2.live.get('i-0flip001') as Box).state = 'stopped'
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...(p.needsConfirm ? { confirm: p.needsConfirm } : {}) },
      ADMIN
    )
    expect(out.status).toBe('applied')
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0flip001'])
  })
})

describe('discard of a failed create', () => {
  it("refused (BAD_STATUS) while AWS has this Hub's part; the id goes on the row so Delete works", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0own0002', { row: String(row), state: 'running' })
    const err = await discardFailedCreate(row, ADMIN).catch((e) => e)
    expect(err).toBeInstanceOf(engine.ResourceChangeError)
    expect(err.code).toBe('BAD_STATUS')
    expect(err.message).toMatch(/has it \(i-0own0002\): delete it instead/)
    const after = await store.readResource(row)
    expect(after?.deleted_at).toBeNull()
    expect(after?.external_id).toBe('i-0own0002')
  })

  it('allowed when AWS has nothing under the tag', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    expect((await discardFailedCreate(row, ADMIN)).resourceId).toBe(row)
    expect((await store.readResource(row))?.deleted_at).toBeTruthy()
    expect(ec2.tagCalls()).toBe(1)
  })

  it('a part with no Hub identity tag: the discard goes ahead and the part is flagged', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0legacy02', { row: String(row), state: 'running', hub: null })
    expect((await discardFailedCreate(row, ADMIN)).resourceId).toBe(row)
    expect(ec2.terminated()).toHaveLength(0)
    expect(flagged().some((m) => m.includes('i-0legacy02'))).toBe(true)
  })

  it('refused when the tag lookup fails; the row is kept', async () => {
    const ec2 = fakeEc2({ failFrom: 1 })
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    const err = await discardFailedCreate(row, ADMIN).catch((e) => e)
    expect(err).toBeInstanceOf(engine.ResourceChangeError)
    expect(err.code).not.toBe('BAD_STATUS')
    expect((await store.readResource(row))?.deleted_at).toBeNull()
  })
})

describe('removing a location whose instance is pending (no id recorded)', () => {
  async function failedBuild(pending: Record<string, number>): Promise<number> {
    return insertLocationBuild({
      key: 'east',
      connection_id: connId,
      kind: 'build',
      driver_id: null,
      status: 'failed',
      plan: { region: 'us-east-1' },
      plan_hash: 'h'.repeat(64),
      made: { resources: {}, adopted: [subnetRow], change_ids: {}, pending },
      steps: [],
      created_by: null
    })
  }

  async function remove(buildId: number, h: ReturnType<typeof H.harness>) {
    const lock = memoryKeyedLock()
    const removalDeps = {
      lock,
      schedule: () => undefined,
      partState: (a: { region: string; type: string; externalId: string }) =>
        partState(h.ctx, a.region, a.type, a.externalId),
      sleep: async () => undefined
    }
    const plan = await planLocationRemoval(buildId)
    expect(plan.refusal).toBeUndefined()
    const removalId = await startLocationRemoval(
      buildId,
      plan.plan_hash,
      ADMIN,
      'east',
      removalDeps
    )
    await runLocationRemoval(removalId, removalDeps, ADMIN)
    return { plan, removal: await readLocationBuild(removalId) }
  }

  it("this Hub's part under the tag → TerminateInstances with that id, the location is removed", async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    ec2.live.set('i-0bill0001', { row: String(row), state: 'running' })
    const id = await failedBuild({ instance: row })
    const { plan, removal } = await remove(id, ec2.h)
    expect(plan.parts.map((p) => p.resource_id)).toEqual([row])
    expect(removal?.status).toBe('removed')
    expect(ec2.terminated().map((c) => c.params['InstanceId.1'])).toEqual(['i-0bill0001'])
    expect(ec2.live.get('i-0bill0001')?.state).toBe('terminated')
    expect((await readLocationBuild(id))?.status).toBe('removed')
    // The adopted subnet is never touched.
    expect((await store.readResource(subnetRow))?.deleted_at).toBeNull()
  })

  it('AWS has nothing under the tag → the row is forgotten and the location removed', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const row = await pendingInstance()
    const id = await failedBuild({ instance: row })
    const { removal } = await remove(id, ec2.h)
    expect(removal?.status).toBe('removed')
    expect(ec2.terminated()).toHaveLength(0)
    expect((await store.readResource(row))?.deleted_at).toBeTruthy()
  })
})
