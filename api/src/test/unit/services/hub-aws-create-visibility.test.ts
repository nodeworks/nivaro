import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub AWS creates and EC2's eventual consistency (2026-11-29): right after RunInstances (or
// CreateVolume) a Describe by the new id can answer InvalidInstanceID.NotFound for a while. The
// create's wait used to read that as "the instance is gone" and fail NOT retryable, before the
// engine had recorded the id: the change could not be resumed, the location build planned a new
// change with a new resource row (new tag, new client token) and launched a second instance while
// the first kept billing. Now "not found" in the first two minutes after the create is "not yet",
// and after that a RETRYABLE failure, so a resume (same row, same token) finds the same instance.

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
const { changeResumable } = await import('../../../services/hub/providers/engine/resume-rule.js')
const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { ProviderError } = await import('../../../services/hub/providers/types.js')
const H = await import('./hub-aws-harness.js')

import type { HubActor, PlanRequest } from '../../../services/hub/providers/engine/contract.js'
import type { ProviderContext } from '../../../services/hub/providers/types.js'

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
const NS = 'xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"'
const EMPTY = 'ec2-describe-instances-empty.xml'
const NOT_FOUND = (code: string, id: string) => ({
  status: 400,
  body: `<Response><Errors><Error><Code>${code}</Code><Message>The ID '${id}' does not exist</Message></Error></Errors><RequestID>req-1</RequestID></Response>`
})

const instanceXml = (id: string, row: string) =>
  `<DescribeInstancesResponse ${NS}><reservationSet><item><instancesSet><item><instanceId>${id}</instanceId><imageId>ami-0abc0001</imageId><instanceState><code>16</code><name>running</name></instanceState><instanceType>t3.small</instanceType><subnetId>${SUBNET}</subnetId><groupSet/><tagSet><item><key>nivaro-hub:resource</key><value>${row}</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`
const runAnswer = (id: string) => ({
  body: `<RunInstancesResponse ${NS}><instancesSet><item><instanceId>${id}</instanceId></item></instancesSet></RunInstancesResponse>`
})
const volumeXml = (id: string, status: string) =>
  `<DescribeVolumesResponse ${NS}><volumeSet><item><volumeId>${id}</volumeId><size>20</size><availabilityZone>us-east-1a</availabilityZone><status>${status}</status><volumeType>gp3</volumeType><encrypted>true</encrypted><attachmentSet/><tagSet/></item></volumeSet></DescribeVolumesResponse>`
const EMPTY_VOLUMES = `<DescribeVolumesResponse ${NS}><volumeSet/></DescribeVolumesResponse>`

/** A context whose clock the test moves (the window is judged on `ctx.now()`). */
const onClock = (ctx: ProviderContext, clock: { t: number }): ProviderContext => ({
  ...ctx,
  now: () => new Date(clock.t)
})

/** Runs `p` while the fake timers move, so every 3 s poll of the create's wait passes. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false
  const out = p.finally(() => {
    done = true
  })
  // Seen by the caller's await below; this only keeps the rejection from counting as unhandled.
  out.catch(() => undefined)
  for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(1000)
  return out
}

describe('the create wait in the adapter', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const instanceDesired = () =>
    H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0abc0001' },
      { refs: { subnet: SUBNET, security_groups: [] } }
    )

  it('an instance EC2 does not list yet is waited for, not called gone (one RunInstances)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let byId = 0
    const h = H.harness({
      'ec2:RunInstances': runAnswer('i-0new0001'),
      'ec2:DescribeInstances': (call) => {
        if (!call.params['InstanceId.1']) return EMPTY
        byId++
        return byId <= 2
          ? NOT_FOUND('InvalidInstanceID.NotFound', 'i-0new0001')
          : { body: instanceXml('i-0new0001', '41') }
      }
    })
    const d = instanceDesired()
    const [op] = awsProvider.plan(h.ctx, d, null)
    const res = await settle(awsProvider.apply(h.ctx, op, d))
    expect(res.ok).toBe(true)
    expect(res.externalId).toBe('i-0new0001')
    expect(h.of('RunInstances')).toHaveLength(1)
    // Two "not found" answers were waited through (the adapter reads it once more when done).
    expect(byId).toBeGreaterThanOrEqual(3)
  })

  it('still not listed two minutes after RunInstances → a RETRYABLE failure', async () => {
    const clock = { t: Date.parse('2026-11-29T10:00:00Z') }
    const h = H.harness({
      'ec2:RunInstances': runAnswer('i-0new0001'),
      'ec2:DescribeInstances': (call) => {
        if (!call.params['InstanceId.1']) return EMPTY
        clock.t += 3 * 60_000
        return NOT_FOUND('InvalidInstanceID.NotFound', 'i-0new0001')
      }
    })
    const ctx = onClock(h.ctx, clock)
    const d = instanceDesired()
    const [op] = awsProvider.plan(ctx, d, null)
    const err = await awsProvider.apply(ctx, op, d).catch((e) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.code).toBe('NOT_FOUND')
    expect(err.retryable).toBe(true)
    expect(h.of('RunInstances')).toHaveLength(1)
  })

  it('an instance that vanishes when nothing was just made stays a plain NOT_FOUND', async () => {
    const h = H.harness({
      'ec2:DescribeInstances': (call) =>
        call.params['InstanceId.1']
          ? NOT_FOUND('InvalidInstanceID.NotFound', 'i-0old0001')
          : { body: instanceXml('i-0old0001', '41') },
      'ec2:StopInstances': 'ec2-ok.xml'
    })
    const d = H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.medium', image_id: 'ami-0abc0001' },
      { refs: { subnet: SUBNET, security_groups: [] }, externalId: 'i-0old0001' }
    )
    const obs = H.observedOf({
      type: 'aws.ec2_instance',
      externalId: 'i-0old0001',
      status: 'running',
      fields: {
        region: 'us-east-1',
        instance_type: 't3.small',
        image_id: 'ami-0abc0001',
        subnet: SUBNET,
        security_groups: []
      }
    })
    const { ec2InstanceDef } = await import('../../../services/hub/providers/aws/compute.js')
    const err = await ec2InstanceDef
      .update?.(h.ctx, 'i-0old0001', 'us-east-1', d, obs, new Set(['instance_type']), {
        kind: 'update'
      } as never)
      .catch((e) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.code).toBe('NOT_FOUND')
    expect(err.retryable).toBe(false)
  })

  const volumeDesired = () =>
    H.desired(
      'aws.ebs_volume',
      { name: 'data', availability_zone: 'us-east-1a', size_gb: 20 },
      { refs: { instance: 'i-0eee5555' } }
    )

  it('a new volume EC2 does not list yet is waited for before it is attached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let byId = 0
    const h = H.harness({
      'ec2:CreateVolume': {
        body: `<CreateVolumeResponse ${NS}><volumeId>vol-0new0001</volumeId></CreateVolumeResponse>`
      },
      'ec2:DescribeVolumes': (call) => {
        if (!call.params['VolumeId.1']) return { body: EMPTY_VOLUMES }
        byId++
        return byId <= 2
          ? NOT_FOUND('InvalidVolume.NotFound', 'vol-0new0001')
          : { body: volumeXml('vol-0new0001', 'available') }
      },
      'ec2:AttachVolume': 'ec2-ok.xml'
    })
    const d = volumeDesired()
    const [op] = awsProvider.plan(h.ctx, d, null)
    const res = await settle(awsProvider.apply(h.ctx, op, d))
    expect(res.ok).toBe(true)
    expect(res.externalId).toBe('vol-0new0001')
    expect(h.of('CreateVolume')).toHaveLength(1)
    expect(h.of('AttachVolume')).toHaveLength(1)
  })

  it('a new volume still not listed after the window → a RETRYABLE failure', async () => {
    const clock = { t: Date.parse('2026-11-29T10:00:00Z') }
    const h = H.harness({
      'ec2:CreateVolume': {
        body: `<CreateVolumeResponse ${NS}><volumeId>vol-0new0001</volumeId></CreateVolumeResponse>`
      },
      'ec2:DescribeVolumes': (call) => {
        if (!call.params['VolumeId.1']) return { body: EMPTY_VOLUMES }
        clock.t += 3 * 60_000
        return NOT_FOUND('InvalidVolume.NotFound', 'vol-0new0001')
      }
    })
    const ctx = onClock(h.ctx, clock)
    const d = volumeDesired()
    const [op] = awsProvider.plan(ctx, d, null)
    const err = await awsProvider.apply(ctx, op, d).catch((e) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.retryable).toBe(true)
    expect(h.of('AttachVolume')).toHaveLength(0)
  })
})

// ── Through the engine ──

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

/**
 * A small EC2 with a lag: RunInstances makes an instance (the same one again for the same client
 * token); while `lagging`, a Describe by its id answers NotFound and the tag lookup answers
 * nothing — and the clock jumps three minutes, past the create's window.
 */
function laggingEc2() {
  const made = new Map<string, string>()
  const tokens = new Map<string, string>()
  const state = { lagging: true, tagLag: true, n: 0 }
  const h = H.harness({
    'ec2:RunInstances': (call) => {
      const token = call.params.ClientToken ?? ''
      let id = token ? tokens.get(token) : undefined
      if (!id) {
        id = `i-0fake${String(++state.n).padStart(4, '0')}`
        if (token) tokens.set(token, id)
        let row = ''
        for (let n = 1; call.params[`TagSpecification.1.Tag.${n}.Key`]; n++)
          if (call.params[`TagSpecification.1.Tag.${n}.Key`] === 'nivaro-hub:resource')
            row = call.params[`TagSpecification.1.Tag.${n}.Value`]
        made.set(id, row)
      }
      return runAnswer(id)
    },
    'ec2:DescribeInstances': (call) => {
      const byId = call.params['InstanceId.1']
      if (byId) {
        if (state.lagging || !made.has(byId)) {
          clock += 3 * 60_000
          return NOT_FOUND('InvalidInstanceID.NotFound', byId)
        }
        return { body: instanceXml(byId, made.get(byId) ?? '') }
      }
      const tag = call.params['Filter.1.Value.1']
      if (!state.tagLag)
        for (const [id, row] of made) if (row === tag) return { body: instanceXml(id, row) }
      return EMPTY
    },
    'pricing:GetProducts': 'pricing-empty.json'
  })
  return { h, made, state, runTokens: () => h.of('RunInstances').map((c) => c.params.ClientToken) }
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

const req = (ops: PlanRequest['ops']): PlanRequest => ({
  connectionId: connId,
  scope: 'app',
  appId,
  environmentId: envId,
  ops
})

describe('the create wait through the change engine', () => {
  it('an instance not listed past the window fails retryably; resume finds the same instance', async () => {
    const ec2 = laggingEc2()
    useEngine(ec2.h.fetchImpl)
    const p = await engine.planResourceChange(
      req([
        {
          action: 'create',
          type: 'aws.ec2_instance',
          fields: {
            region: 'us-east-1',
            name: 'app-1',
            instance_type: 't3.small',
            image_id: 'ami-0abc0001',
            subnet: { resourceId: subnetRow }
          }
        }
      ]),
      ADMIN
    )
    const out = await engine.startResourceChange(
      p.changeId,
      { planHash: p.planHash, ...(p.needsConfirm ? { confirm: p.needsConfirm } : {}) },
      ADMIN
    )
    expect(out.status).toBe('failed')
    const failed = await store.readChange(p.changeId)
    const step = failed?.steps.find((s) => s.status === 'failed')
    expect(step?.error?.retryable).toBe(true)
    expect(changeResumable(failed!)).toBe(true)
    // EC2 catches up by id; its tag lookup still lags, so only the token can find the instance.
    ec2.state.lagging = false
    const done = await engine.resumeResourceChange(p.changeId, ADMIN)
    expect(done.status).toBe('applied')
    const tokens = ec2.runTokens()
    expect(tokens).toHaveLength(2)
    expect(new Set(tokens).size).toBe(1)
    expect(ec2.made.size).toBe(1)
    const row = await store.readResource(Number(step?.resourceId))
    expect(row?.external_id).toBe('i-0fake0001')
  })
})
