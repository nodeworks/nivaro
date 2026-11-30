import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub AWS creates and the change engine's plan hash (2026-11-29): the idempotency token a create
// sends (EC2 RunInstances / CreateVolume / CreateNatGateway ClientToken, ACM IdempotencyToken)
// used to be built from the clock at plan time and stored on the op, so the re-plan START makes
// never matched the stored hash (every plan → start refused STALE_PLAN) and a retried create
// could launch a second instance. The token is now derived from the resource's own row and its
// desired fields at apply time: same on a re-plan, same on a resume, different per resource.
// These run the real AWS adapter through the real engine (SQLite rows, recorded fixtures) on a
// clock that keeps moving.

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

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const registry = await import('../../../services/hub/providers/registry.js')
const store = await import('../../../services/hub/providers/store.js')
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const engine = await import('../../../services/hub/providers/engine/contract.js')
const deps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const H = await import('./hub-aws-harness.js')

import type { HubActor, PlanRequest } from '../../../services/hub/providers/engine/contract.js'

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
  '586_hub_provider_costs'
]

const ADMIN: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-000000000001',
  isAdmin: true,
  via: 'session'
}

const SUBNET = 'subnet-0fff6666'

/** One running instance as EC2 describes it, tagged with the Hub row that made it. */
const instanceXml = (id: string, row: string, name: string) =>
  `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet><item><instanceId>${id}</instanceId><imageId>ami-0abc0001</imageId><instanceState><code>16</code><name>running</name></instanceState><privateIpAddress>10.0.1.10</privateIpAddress><instanceType>t3.small</instanceType><subnetId>${SUBNET}</subnetId><vpcId>vpc-0aaa1111</vpcId><groupSet/><tagSet><item><key>Name</key><value>${name}</value></item><item><key>nivaro-hub:resource</key><value>${row}</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`
const EMPTY = 'ec2-describe-instances-empty.xml'

/**
 * A small EC2: RunInstances makes an instance (or, while `down`, answers a 503 without
 * making one), DescribeInstances answers by id or by the Hub's resource tag.
 */
function fakeEc2() {
  const made = new Map<string, { row: string; name: string }>()
  const tokens = new Map<string, string>()
  const state = { down: false, n: 0 }
  const h = H.harness({
    'ec2:RunInstances': (call) => {
      if (state.down) {
        return {
          status: 503,
          body: '<Response><Errors><Error><Code>ServiceUnavailable</Code><Message>try later</Message></Error></Errors></Response>'
        }
      }
      const token = call.params.ClientToken ?? ''
      // EC2's own idempotency: the same token answers the instance it already made.
      let id = token ? tokens.get(token) : undefined
      if (!id) {
        id = `i-0fake${String(++state.n).padStart(4, '0')}`
        if (token) tokens.set(token, id)
        const tags: Record<string, string> = {}
        for (let n = 1; call.params[`TagSpecification.1.Tag.${n}.Key`]; n++)
          tags[call.params[`TagSpecification.1.Tag.${n}.Key`]] =
            call.params[`TagSpecification.1.Tag.${n}.Value`]
        made.set(id, { row: tags['nivaro-hub:resource'] ?? '', name: tags.Name ?? '' })
      }
      return {
        body: `<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>${id}</instanceId></item></instancesSet></RunInstancesResponse>`
      }
    },
    'ec2:DescribeInstances': (call) => {
      const byId = call.params['InstanceId.1']
      if (byId) {
        const m = made.get(byId)
        return m ? { body: instanceXml(byId, m.row, m.name) } : EMPTY
      }
      const tag = call.params['Filter.1.Value.1']
      for (const [id, m] of made)
        if (tag && m.row === tag) return { body: instanceXml(id, m.row, m.name) }
      return EMPTY
    },
    'pricing:GetProducts': 'pricing-empty.json'
  })
  const runTokens = () => h.of('RunInstances').map((c) => c.params.ClientToken)
  return { h, made, state, runTokens }
}

let appId: number
let envId: number
let connId: number
let subnetRow: number
let clock: number

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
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

function useEngine(fetchImpl: (...args: any[]) => Promise<unknown>) {
  // A clock that keeps moving: every read is a second later (never frozen).
  clock = Date.parse('2026-11-29T10:00:00Z')
  deps.configureResourceEngine({
    lock: () => locks.memoryResourceLock(),
    inline: true,
    now: () => (clock += 1000),
    fetch: { fetchImpl: fetchImpl as never },
    notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
  })
}

beforeEach(async () => {
  registry.resetProvidersForTest()
  registry.registerProvider(awsProvider)
  locks.resetMemoryResourceLocksForTest()
  deps.resetResourceEngineForTest()
  for (const t of ['nivaro_hub_resources', 'nivaro_hub_resource_changes']) await db(t).del()
  subnetRow = (
    await store.insertResource({
      connection_id: connId,
      provider: 'aws',
      type: 'aws.subnet',
      external_id: SUBNET,
      name: 'app',
      scope: 'app',
      app_id: appId,
      environment_id: envId,
      desired: { region: 'us-east-1', name: 'app', cidr: '10.0.1.0/24' },
      adopted: true
    })
  ).id
})

const instance = (name: string): PlanRequest['ops'][number] => ({
  action: 'create',
  type: 'aws.ec2_instance',
  fields: {
    region: 'us-east-1',
    name,
    instance_type: 't3.small',
    image_id: 'ami-0abc0001',
    subnet: { resourceId: subnetRow }
  }
})

const req = (ops: PlanRequest['ops']): PlanRequest => ({
  connectionId: connId,
  scope: 'app',
  appId,
  environmentId: envId,
  ops
})

const needsConfirm = (p: { needsConfirm?: string | null }) =>
  p.needsConfirm ? { confirm: p.needsConfirm } : {}

describe('AWS create tokens through the change engine', () => {
  it('plan → start of an EC2 instance create applies on a moving clock (no STALE_PLAN)', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const p = await engine.planResourceChange(req([instance('app-1')]), ADMIN)
    expect(p.ops[0]?.data?.clientToken).toBeUndefined()
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...needsConfirm(p) },
      ADMIN
    )
    expect(out.status).toBe('applied')
    expect(ec2.made.size).toBe(1)
    const [token] = ec2.runTokens()
    expect(token).toMatch(/^nivaro-i-\d+-[0-9a-f]{16}$/)
    expect(token?.length).toBeLessThanOrEqual(64)
  })

  it('the same request planned again gives the same hash', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const a = await engine.planResourceChange(req([instance('app-1')]), ADMIN)
    const b = await engine.planResourceChange(req([instance('app-1')]), ADMIN)
    expect(b.planHash).toBe(a.planHash)
  })

  it('a resumed create sends the same token as the first attempt', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    ec2.state.down = true
    const p = await engine.planResourceChange(req([instance('app-1')]), ADMIN)
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...needsConfirm(p) },
      ADMIN
    )
    expect(out.status).toBe('failed')
    ec2.state.down = false
    const done = await engine.resumeResourceChange(p.changeId, ADMIN)
    expect(done.status).toBe('applied')
    const tokens = ec2.runTokens()
    expect(tokens.length).toBeGreaterThanOrEqual(2)
    expect(tokens[0]).toBeTruthy()
    expect(new Set(tokens).size).toBe(1)
    expect(ec2.made.size).toBe(1)
  })

  it('two instances in one change get different tokens', async () => {
    const ec2 = fakeEc2()
    useEngine(ec2.h.fetchImpl)
    const p = await engine.planResourceChange(req([instance('app-1'), instance('app-2')]), ADMIN)
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...needsConfirm(p) },
      ADMIN
    )
    expect(out.status).toBe('applied')
    const tokens = ec2.runTokens()
    expect(tokens).toHaveLength(2)
    expect(tokens[0]).not.toBe(tokens[1])
    expect(ec2.made.size).toBe(2)
  })
})

describe('AWS create tokens in the adapter', () => {
  const ctxOf = (handlers: Parameters<typeof H.harness>[0]) => H.harness(handlers)
  const runAnswer = {
    body: '<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>i-0eee5555</instanceId></item></instancesSet></RunInstancesResponse>'
  }
  const fields = { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0fake0001' }
  const refs = { subnet: SUBNET, security_groups: [] as string[] }

  async function runToken(extra: Parameters<typeof H.desired>[2] = {}, f = fields) {
    const h = ctxOf({
      'ec2:DescribeInstances': [{ file: EMPTY }, 'ec2-describe-instances.xml'],
      'ec2:RunInstances': runAnswer
    })
    const d = H.desired('aws.ec2_instance', f, { refs, ...extra })
    const [op] = awsProvider.plan(h.ctx, d, null)
    expect(op.data?.clientToken).toBeUndefined()
    await awsProvider.apply(h.ctx, op, d)
    return h.of('RunInstances')[0].params.ClientToken
  }

  it('is the same for the same resource and fields, different per resource and per fields', async () => {
    const a = await runToken()
    expect(await runToken()).toBe(a)
    const other = await runToken({
      resourceId: 42,
      tags: { 'nivaro-hub:resource': '42' }
    })
    expect(other).not.toBe(a)
    expect(await runToken({}, { ...fields, instance_type: 't3.medium' })).not.toBe(a)
  })

  it('a re-create of a resource that vanished does not reuse the first create token', async () => {
    const h = ctxOf({
      'ec2:DescribeInstances': [{ file: EMPTY }, 'ec2-describe-instances.xml'],
      'ec2:RunInstances': runAnswer
    })
    const first = await runToken()
    // The row still names the instance that is gone (drift → reapply plans a create).
    const d = H.desired('aws.ec2_instance', fields, { refs, externalId: 'i-0gone0001' })
    const [op] = awsProvider.plan(h.ctx, d, null)
    await awsProvider.apply(h.ctx, op, d)
    const again = h.of('RunInstances')[0].params.ClientToken
    expect(again).toBeTruthy()
    expect(again).not.toBe(first)
  })

  it('sends no token rather than a shared one when the resource row is unknown', async () => {
    expect(await runToken({ resourceId: null })).toBeUndefined()
  })

  it('a token stored by an older plan is still honoured on resume', async () => {
    const h = ctxOf({
      'ec2:DescribeInstances': [{ file: EMPTY }, 'ec2-describe-instances.xml'],
      'ec2:RunInstances': runAnswer
    })
    const d = H.desired('aws.ec2_instance', fields, { refs })
    const [op] = awsProvider.plan(h.ctx, d, null)
    await awsProvider.apply(
      h.ctx,
      { ...op, data: { ...op.data, clientToken: 'nivaro-i-41-old' } },
      d
    )
    expect(h.of('RunInstances')[0].params.ClientToken).toBe('nivaro-i-41-old')
  })

  it('no AWS type puts a clock value on a planned op', () => {
    const h = ctxOf({})
    const first = new Map<string, unknown>()
    for (const t of awsProvider.types) {
      const d = H.desired(t.key, { name: 'x' })
      for (const obs of [null, H.observedOf({ type: t.key, externalId: 'x-1' })]) {
        let ops: ReturnType<typeof awsProvider.plan>
        try {
          ops = awsProvider.plan(h.ctx, d, obs)
        } catch {
          continue
        }
        const key = `${t.key}|${obs ? 'seen' : 'new'}`
        first.set(key, JSON.stringify(ops.map((o) => o.data ?? {})))
      }
      for (const obs of [null, H.observedOf({ type: t.key, externalId: 'x-1' })]) {
        const del = (() => {
          try {
            return awsProvider.plan(h.ctx, null, obs)
          } catch {
            return []
          }
        })()
        first.set(
          `${t.key}|del|${obs ? 'seen' : 'new'}`,
          JSON.stringify(del.map((o) => o.data ?? {}))
        )
      }
    }
    // The same plans an hour later carry exactly the same op data.
    const later = H.harness({})
    const shifted = { ...later.ctx, now: () => new Date('2026-11-26T13:00:00Z') }
    for (const t of awsProvider.types) {
      const d = H.desired(t.key, { name: 'x' })
      for (const obs of [null, H.observedOf({ type: t.key, externalId: 'x-1' })]) {
        let ops: ReturnType<typeof awsProvider.plan>
        try {
          ops = awsProvider.plan(shifted, d, obs)
        } catch {
          continue
        }
        expect(JSON.stringify(ops.map((o) => o.data ?? {})), `${t.key}`).toBe(
          first.get(`${t.key}|${obs ? 'seen' : 'new'}`)
        )
      }
      for (const obs of [null, H.observedOf({ type: t.key, externalId: 'x-1' })]) {
        const del = (() => {
          try {
            return awsProvider.plan(shifted, null, obs)
          } catch {
            return []
          }
        })()
        expect(JSON.stringify(del.map((o) => o.data ?? {})), `${t.key} delete`).toBe(
          first.get(`${t.key}|del|${obs ? 'seen' : 'new'}`)
        )
      }
    }
  })
})
