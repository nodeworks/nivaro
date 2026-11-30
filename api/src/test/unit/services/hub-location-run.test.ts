import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: the build run (network → edge → database → machine → wait → pin →
// enrol → register) against real SQLite rows. The carried changes, the console reads and the agent
// are fakes, except in the crash test, where the machine step's change runs through the real
// engine and the real AWS adapter, answered by recorded fixtures (hub-aws-harness.ts).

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
const run = await import('../../../services/hub/location/run.js')
const { planLocation } = await import('../../../services/hub/location/plan.js')
const { readLocationBuild, insertLocationBuild } = await import(
  '../../../services/hub/location/store.js'
)
const store = await import('../../../services/hub/providers/store.js')
const registry = await import('../../../services/hub/providers/registry.js')
const engineDeps = await import('../../../services/hub/providers/engine/deps.js')
const locks = await import('../../../services/hub/providers/engine/locks.js')
await import('../../../services/hub/providers/engine/plan.js')
await import('../../../services/hub/providers/engine/run.js')
const { runCarriedChange } = await import('../../../services/hub/providers/hooks/carried.js')
const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { openSecret } = await import('../../../services/hub/secrets.js')
const { storeOutputs } = await import('../../../services/hub/providers/engine/bindings.js')
const { neonAdapter } = await import('../../../services/hub/providers/neon/index.js')
const { memoryKeyedLock } = await import('../../../services/hub/create/store.js')
const { AgentError } = await import('../../../services/hub/docker/agent-client.js')
const { harness, CONFIG, SECRETS, HUB_ID } = await import('./hub-aws-harness.js')

import type { LocationInput, LocationPlanDeps } from '../../../services/hub/location/plan.js'
import type { LocationDeps } from '../../../services/hub/location/run.js'
import type { HubActor } from '../../../services/hub/providers/engine/contract.js'
import type { CarriedRun } from '../../../services/hub/providers/hooks/carried.js'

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
  '576_hub_incidents',
  '579_hub_lifecycle',
  '582_hub_providers',
  '583_hub_provider_hooks',
  '584_hub_provider_bindings',
  '585_hub_cost_live',
  '586_hub_provider_costs',
  '587_hub_location_builds'
]

const ADMIN: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-0000000000a1',
  isAdmin: true,
  via: 'session'
}
const OWNER: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-0000000000b2',
  isAdmin: false,
  via: 'session'
}
const FP = `sha256:${'ab'.repeat(32)}`
const IP = '203.0.113.30'
const TAIL = 'cloud-init: docker installed\nagent: listening on 7480'

let conn: number
let zone: number

const planDeps = (over: Partial<LocationPlanDeps> = {}): LocationPlanDeps => ({
  resolveAmi: vi.fn(async () => 'ami-0b2b2b2b'),
  readZone: vi.fn(async (id: number) =>
    id === zone ? { connectionId: conn, domain: 'apps.example.com', private: false } : null
  ),
  readNetwork: vi.fn(async () => ({
    zones: [
      { name: 'us-east-1a', type: 'availability-zone' },
      { name: 'us-east-1b', type: 'availability-zone' }
    ],
    subnets: []
  })),
  rdsCaReady: vi.fn(() => true),
  // images.ts pins are placeholders until release (the guard's own tests are in the plan tests)
  unreleasedImages: vi.fn(() => []),
  estimate: vi.fn(async () => ({ monthly_cents: 4200, lines: [] })),
  keyTaken: vi.fn(
    async (key: string) => !!(await db('nivaro_hub_location_builds').where({ key }).first('id'))
  ),
  ...over
})

const input = (over: Partial<LocationInput> = {}): LocationInput => ({
  key: `east${Math.random().toString(36).slice(2, 7)}`,
  name: 'East',
  connection_id: conn,
  region: 'us-east-1',
  network: { cidr: '10.40.0.0/16' },
  instance_type: 't3.medium',
  root_volume_gb: 40,
  key_name: null,
  zone_resource_id: zone,
  tls_mode: 'letsencrypt',
  acme_email: 'ops@example.com',
  hub_cidrs: ['198.51.100.7/32'],
  shared_database: null,
  ...over
})

/** Observed provider fields a fake create answers, by type. */
const OBSERVED: Record<string, Record<string, unknown>> = {
  'aws.elastic_ip': { public_ip: IP },
  'aws.load_balancer': { dns_name: 'nvr-east-lb-1.us-east-1.elb.amazonaws.com' },
  'aws.rds_instance': {
    engine: 'postgres',
    endpoint: 'nvr-east-db.abc.rds.amazonaws.com',
    port: 5432
  }
}
let extN = 0

/**
 * A fake carried change: every create becomes a managed resource row, the change row records the
 * op → resource mapping the way the engine does, and it ends applied. `failOn(type)` makes that
 * type's create (and everything after it) fail for good, after the earlier creates were made.
 */
function fakeCarried(o: { failOn?: string | null } = {}) {
  const calls: CarriedRun[] = []
  const fn = vi.fn(async (c: CarriedRun) => {
    calls.push(c)
    if (c.changeId) {
      const old = await store.readChange(c.changeId)
      if (old?.status === 'applied') return { status: 'applied' as const, changeId: old.id }
    }
    const ids: Array<number | null> = []
    const steps: unknown[] = []
    let failed = false
    for (const [i, op] of c.req.ops.entries()) {
      if (failed) {
        ids.push(null)
        steps.push({ index: i, status: 'skipped', resourceId: null })
        continue
      }
      if (op.action === 'create' && op.type === o.failOn) {
        failed = true
        o.failOn = null
        ids.push(null)
        steps.push({ index: i, status: 'failed', resourceId: null })
        continue
      }
      if (op.action === 'create') {
        const ext = `x-${++extN}`
        const row = await store.insertResource({
          connection_id: c.req.connectionId,
          provider: String(op.type).split('.')[0],
          type: String(op.type),
          external_id: ext,
          name: String(op.fields?.name ?? ''),
          scope: 'shared',
          desired: op.fields ?? {},
          observed: {
            type: String(op.type),
            externalId: ext,
            name: String(op.fields?.name ?? ''),
            fields: OBSERVED[String(op.type)] ?? {},
            tags: {}
          } as never
        })
        // A Neon project hands out its primary branch's login, as the adapter does.
        if (op.type === 'neon.project')
          await storeOutputs(row.id, {
            host: 'ep-east-1-pooler.us-east-1.aws.neon.tech',
            database: 'neondb',
            user: 'neondb_owner',
            password: 'test-secret-neon-owner-pass'
          })
        ids.push(row.id)
      } else ids.push(op.resourceId ?? null)
      steps.push({ index: i, status: 'done', resourceId: ids[i] })
    }
    const ch = await store.insertChange({
      connection_id: c.req.connectionId,
      scope: 'shared',
      status: 'applying',
      plan: {
        request: c.req,
        ops: [],
        gates: [],
        needsConfirm: null,
        needsApproval: false,
        blockers: [],
        preconditionFingerprint: '',
        resourceIds: ids,
        sources: c.req.ops.map((_, i) => i),
        origin: c.origin
      } as never,
      plan_hash: 'h'.repeat(64),
      steps: steps as never
    })
    await c.onPlanned?.(ch.id)
    await store.updateChange(ch.id, { status: failed ? 'failed' : 'applied' })
    return failed
      ? {
          status: 'failed' as const,
          changeId: ch.id,
          code: 'AWS_REFUSED',
          message: 'AddressLimitExceeded'
        }
      : { status: 'applied' as const, changeId: ch.id }
  })
  return { fn, calls }
}

let clock = Date.parse('2026-11-29T12:00:00Z')

function fakes(over: Partial<LocationDeps> = {}, failOn: string | null = null) {
  const carried = fakeCarried({ failOn })
  const deps: Partial<LocationDeps> = {
    carried: carried.fn as never,
    reads: {
      fingerprint: vi.fn(async () => FP),
      consoleTail: vi.fn(async () => TAIL),
      certificateStatus: vi.fn(async () => 'ISSUED')
    },
    agent: {
      enrolHealth: vi.fn(async () => ({ mode: 'enrol' as const, agent_version: '0.2.6' })),
      enrol: vi.fn(async () => undefined),
      health: vi.fn(async () => ({ api: 1, agent_version: '0.2.6' }) as never)
    },
    sleep: vi.fn(async (ms: number) => {
      clock += ms
    }),
    now: () => clock,
    plan: planDeps(),
    lock: memoryKeyedLock(),
    startLock: memoryKeyedLock(),
    ...over
  }
  return { deps, carried }
}

async function started(i: LocationInput, deps: Partial<LocationDeps>) {
  const plan = await planLocation(i, deps.plan as LocationPlanDeps)
  const id = await run.startLocationBuild(plan, plan.plan_hash, ADMIN, deps)
  await run.awaitLocationBuild(id)
  return { id, plan, row: await readLocationBuild(id) }
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  conn = (
    await store.createConnection({
      provider: 'aws',
      name: 'AWS',
      config: CONFIG,
      secrets: SECRETS
    })
  ).id
  zone = (
    await store.insertResource({
      connection_id: conn,
      provider: 'aws',
      type: 'aws.route53_zone',
      external_id: 'Z0AAA1111FAKE',
      name: 'apps.example.com',
      scope: 'shared',
      adopted: true
    })
  ).id
})

afterAll(async () => {
  await db.destroy()
})

beforeEach(() => {
  clock = Date.parse('2026-11-29T12:00:00Z')
})

describe('location build run', () => {
  it('happy path reaches ready and writes the driver with the fingerprint', async () => {
    const { deps, carried } = fakes()
    const { id, row } = await started(input(), deps)
    expect(row?.status).toBe('ready')
    expect(row?.steps.map((s) => [s.key, s.status])).toEqual([
      ['network', 'done'],
      ['database', 'done'],
      ['machine', 'done'],
      ['wait', 'done'],
      ['pin', 'done'],
      ['enrol', 'done'],
      ['register', 'done']
    ])
    // Each AWS step is one carried change on shared scope, carried by this build (every location
    // keeps an RDS subnet group in its database step, shared database or not).
    expect(carried.calls).toHaveLength(3)
    for (const c of carried.calls) {
      expect(c.origin).toEqual({ kind: 'location', buildId: id })
      expect(c.req.scope).toBe('shared')
      expect(c.confirmed).toBe(true)
    }
    const made = row!.made
    expect(Object.keys(made.change_ids).sort()).toEqual(['database', 'machine', 'network'])
    expect(made.resources).toMatchObject({
      vpc: expect.any(Number),
      rds_subnet_group: expect.any(Number),
      subnet_a: expect.any(Number),
      agent_sg: expect.any(Number),
      edge_sg: expect.any(Number),
      instance: expect.any(Number),
      elastic_ip: expect.any(Number)
    })
    // The picked zone is adopted, never made.
    expect(made.adopted).toContain(zone)
    expect(Object.values(made.resources)).not.toContain(zone)
    expect(made.fingerprint).toBe(FP)
    expect(made.elastic_ip).toBe(IP)
    // The box boots with the hash of the code the enrol step sends, and the token is the driver's.
    const code = openSecret(made.enrol_code_sealed as string) as string
    const token = openSecret(made.token_sealed as string) as string
    expect(code.length).toBeGreaterThanOrEqual(43)
    const box = carried.calls[2].req.ops[0]
    expect(String(box.fields?.user_data)).toContain(`HUB_AGENT_ENROL_HASH: "${sha256(code)}"`)
    expect(box.fields?.subnet).toEqual({ resourceId: made.resources.subnet_a })
    expect(deps.agent?.enrol).toHaveBeenCalledWith(`https://${IP}:7480`, FP, { code, token })
    const driver = await db('nivaro_hub_drivers').where({ location_build_id: id }).first()
    expect(driver).toBeTruthy()
    expect(row?.driver_id).toBe(Number(driver.id))
    expect(driver.kind).toBe('docker')
    expect(driver.name).toBe('East')
    expect(JSON.parse(driver.config)).toMatchObject({
      agent_url: `https://${IP}:7480`,
      agent_fingerprint: FP,
      dns_mode: 'route53',
      dns_zone_resource_id: zone,
      wildcard_domain: 'apps.example.com',
      edge_target: IP,
      edge_scheme: 'https',
      hub_cidrs: ['198.51.100.7/32']
    })
    expect(openSecret(driver.secret)).toBe(token)
    // Nothing secret in the stored text.
    const raw = JSON.stringify(await db('nivaro_hub_location_builds').where({ id }).first())
    expect(raw).not.toContain(code)
    expect(raw).not.toContain(token)
  })

  it('load balancer mode points the names at the load balancer', async () => {
    const { deps } = fakes()
    const { id, row } = await started(input({ tls_mode: 'load_balancer', acme_email: null }), deps)
    expect(row?.status).toBe('ready')
    expect(row?.steps.map((s) => s.key)).toContain('edge')
    const driver = await db('nivaro_hub_drivers').where({ location_build_id: id }).first()
    expect(JSON.parse(driver.config).edge_target).toBe('nvr-east-lb-1.us-east-1.elb.amazonaws.com')
  })

  it('load balancer mode waits for the certificate to be ISSUED before the listener is made', async () => {
    const order: string[] = []
    const { deps, carried } = fakes()
    const statuses = ['PENDING_VALIDATION', 'PENDING_VALIDATION', 'ISSUED']
    const certificateStatus = vi.fn(async () => {
      order.push('read')
      return statuses.shift() as string
    })
    deps.reads = { ...(deps.reads as LocationDeps['reads']), certificateStatus }
    const inner = deps.carried as unknown as (c: CarriedRun) => Promise<unknown>
    deps.carried = (async (c: CarriedRun) => {
      order.push(c.req.ops.some((o) => o.type === 'aws.listener') ? 'edge' : 'change')
      return inner(c)
    }) as never
    const { row } = await started(input({ tls_mode: 'load_balancer', acme_email: null }), deps)
    expect(row?.status).toBe('ready')
    // the network change asked for the certificate; the edge change came only after ISSUED
    expect(order.slice(0, 5)).toEqual(['change', 'read', 'read', 'read', 'edge'])
    const cert = await store.readResource(row!.made.resources.certificate)
    expect(cert?.type).toBe('aws.acm_certificate')
    expect(certificateStatus).toHaveBeenCalledWith(conn, 'us-east-1', cert?.external_id)
    expect(deps.sleep).toHaveBeenCalledWith(15_000)
    const edge = carried.calls.find((c) => c.req.ops.some((o) => o.type === 'aws.listener'))!
    expect(edge.req.ops.some((o) => o.type === 'aws.acm_certificate')).toBe(false)
    const https = edge.req.ops.find((o) => o.type === 'aws.listener' && o.fields?.port === 443)
    expect(https?.fields?.certificate).toEqual({ resourceId: row!.made.resources.certificate })
    expect(row?.steps.find((s) => s.key === 'edge')?.note).toMatch(
      /^Certificate \*\.apps\.example\.com issued\./
    )
  })

  it('a certificate not issued in time fails retryably with CERTIFICATE_NOT_ISSUED; Retry waits again', async () => {
    const { deps, carried } = fakes({ certDeadlineMs: 60_000 })
    let status = 'PENDING_VALIDATION'
    const certificateStatus = vi.fn(async () => status)
    deps.reads = { ...(deps.reads as LocationDeps['reads']), certificateStatus }
    const { id, row } = await started(input({ tls_mode: 'load_balancer', acme_email: null }), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('CERTIFICATE_NOT_ISSUED')
    expect(row?.error_text).toMatch(/still PENDING_VALIDATION after 1 minutes/)
    expect(row?.steps.find((s) => s.key === 'edge')?.status).toBe('failed')
    // bounded: about deadline / poll reads, and no edge change, no listener
    expect(certificateStatus.mock.calls.length).toBeGreaterThan(2)
    expect(certificateStatus.mock.calls.length).toBeLessThanOrEqual(6)
    expect(carried.calls).toHaveLength(1)
    expect(row?.made.resources.listener_https).toBeUndefined()
    // ACM issues it later: Retry picks the build up at the edge step and finishes it
    status = 'ISSUED'
    await run.resumeLocationBuild(id, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const after = await readLocationBuild(id)
    expect(after?.status).toBe('ready')
    // the network step is not made again: the same certificate is used
    expect(after?.made.resources.certificate).toBe(row?.made.resources.certificate)
    expect(
      carried.calls.filter((c) => c.req.ops.some((o) => o.type === 'aws.acm_certificate'))
    ).toHaveLength(1)
  })

  it('a certificate ACM gave up on fails at once with CERTIFICATE_FAILED', async () => {
    const { deps, carried } = fakes()
    const certificateStatus = vi.fn(async () => 'VALIDATION_TIMED_OUT')
    deps.reads = { ...(deps.reads as LocationDeps['reads']), certificateStatus }
    const { row } = await started(input({ tls_mode: 'load_balancer', acme_email: null }), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('CERTIFICATE_FAILED')
    expect(certificateStatus).toHaveBeenCalledTimes(1)
    expect(deps.sleep).not.toHaveBeenCalledWith(15_000)
    expect(carried.calls).toHaveLength(1)
  })

  it('a key a removed location used is refused with its own words', async () => {
    const { deps } = fakes()
    const i = input()
    await insertLocationBuild({
      key: i.key,
      connection_id: conn,
      kind: 'build',
      driver_id: null,
      status: 'removed',
      plan: {},
      plan_hash: 'h'.repeat(64),
      made: { resources: {}, adopted: [], change_ids: {} },
      steps: [],
      created_by: ADMIN.id
    })
    const { defaultLocationPlanDeps } = await import('../../../services/hub/location/plan-deps.js')
    const { keyTaken } = defaultLocationPlanDeps(ADMIN)
    expect(await keyTaken(i.key)).toBe('removed')
    expect(await keyTaken('nobody-uses-this')).toBe(false)
    const withReal = { ...(deps.plan as LocationPlanDeps), keyTaken }
    await expect(planLocation(i, withReal)).rejects.toMatchObject({
      code: 'KEY_TAKEN',
      message: expect.stringMatching(/used by a removed location/)
    })
  })

  it('a shared database is registered as a database server of the location', async () => {
    const { deps, carried } = fakes()
    const { id, row } = await started(
      input({
        shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
      }),
      deps
    )
    expect(row?.status).toBe('ready')
    const pw = openSecret(row!.made.db_password_sealed as string) as string
    const dbStep = carried.calls.find((c) => c.req.ops.some((o) => o.type === 'aws.rds_instance'))!
    const rds = dbStep.req.ops.find((o) => o.type === 'aws.rds_instance')!
    expect(rds.fields?.master_password).toBe(pw)
    const srv = await db('nivaro_hub_db_servers').where({ location_build_id: id }).first()
    expect(srv.name).toContain(row!.key)
    expect(srv).toMatchObject({
      engine: 'pg',
      host: 'nvr-east-db.abc.rds.amazonaws.com',
      provision_mode: 'automatic',
      // The Hub checks the RDS certificate (HUB_RDS_CA_FILE) before it sends the master login.
      ssl_mode: 'verify-full',
      resource_id: row!.made.resources.rds_instance
    })
    expect(Boolean(srv.trust_server_cert)).toBe(false)
    // The database refuses plain connections: the instance runs the force_ssl parameter group.
    const params = dbStep.req.ops.find((o) => o.type === 'aws.rds_parameter_group')!
    expect(params.fields?.parameters).toEqual([
      { name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }
    ])
    expect(rds.fields?.parameter_group).toBeTruthy()
    expect(JSON.parse(openSecret(srv.admin_secret) as string)).toEqual({
      user: 'nivaro',
      password: pw
    })
  })

  it('a Neon shared database: its project is made on the Neon connection and registered', async () => {
    registry.resetProvidersForTest()
    registry.registerProvider(awsProvider)
    registry.registerProvider(neonAdapter)
    const neonConn = 77
    const { deps, carried } = fakes({
      plan: planDeps({
        readNeonConnection: vi.fn(async (cid: number) => ({ id: cid, name: 'Neon' }))
      })
    })
    const { id, row } = await started(
      input({
        shared_database: {
          engine: 'postgres',
          provider: 'neon',
          connection_id: neonConn,
          pg_version: '17'
        }
      }),
      deps
    )
    expect(row?.status).toBe('ready')
    // No RDS master password for a Neon build.
    expect(row!.made.db_password_sealed).toBeUndefined()
    const neonStep = carried.calls.find((c) => c.req.ops.some((o) => o.type === 'neon.project'))!
    expect(neonStep.req.connectionId).toBe(neonConn)
    expect(neonStep.req.scope).toBe('shared')
    expect(neonStep.origin).toEqual({ kind: 'location', buildId: id })
    // Every other step stays on the AWS connection.
    expect(
      carried.calls.filter((c) => c !== neonStep).every((c) => c.req.connectionId === conn)
    ).toBe(true)
    const projectId = row!.made.resources.neon_project
    expect(projectId).toBeTruthy()
    const srv = await db('nivaro_hub_db_servers').where({ location_build_id: id }).first()
    expect(srv).toMatchObject({
      engine: 'pg',
      host: 'ep-east-1-pooler.us-east-1.aws.neon.tech',
      port: 5432,
      provision_mode: 'automatic',
      ssl_mode: 'verify-full',
      resource_id: projectId
    })
    expect(JSON.parse(openSecret(srv.admin_secret) as string)).toEqual({
      user: 'neondb_owner',
      password: 'test-secret-neon-owner-pass'
    })
    // Nothing secret in the steps' notes.
    expect(JSON.stringify(row!.steps)).not.toContain('test-secret-neon-owner-pass')
    registry.resetProvidersForTest()
  })

  it('a machine step that applied before its address was read is noted on the retry', async () => {
    // The elastic IP's address is not read back on the first try (AWS answered it late).
    OBSERVED['aws.elastic_ip'] = {}
    const { deps, carried } = fakes()
    let first: Awaited<ReturnType<typeof started>>
    try {
      first = await started(input(), deps)
    } finally {
      OBSERVED['aws.elastic_ip'] = { public_ip: IP }
    }
    expect(first.row?.status).toBe('failed')
    expect(first.row?.error_code).toBe('MACHINE_INCOMPLETE')
    // The observer reads the address meanwhile.
    const eip = first.row!.made.resources.elastic_ip
    const r = await store.readResource(eip)
    await store.updateResource(eip, {
      observed: { ...(r?.observed as object), fields: { public_ip: IP } } as never
    })
    carried.calls.length = 0
    await run.resumeLocationBuild(first.id, ADMIN, deps)
    await run.awaitLocationBuild(first.id)
    const after = await readLocationBuild(first.id)
    expect(after?.status).toBe('ready')
    expect(after?.made.elastic_ip).toBe(IP)
    expect(after?.made.instance_id).toBeTruthy()
    // Every part was there: nothing planned again.
    expect(carried.calls).toHaveLength(0)
  })

  it('a refused console read fails the wait at once with its code', async () => {
    const { deps } = fakes({
      reads: {
        fingerprint: vi.fn(async () => {
          throw Object.assign(new Error('not authorized to GetConsoleOutput'), {
            code: 'AUTH_FAILED',
            retryable: false
          })
        }),
        consoleTail: vi.fn(async () => TAIL),
        certificateStatus: vi.fn(async () => 'ISSUED')
      }
    })
    const { row } = await started(input(), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AUTH_FAILED')
    expect(clock).toBe(Date.parse('2026-11-29T12:00:00Z'))
    expect(deps.agent?.enrolHealth).not.toHaveBeenCalled()
  })

  it('agent never answers → failed AGENT_NEVER_ANSWERED with console tail and made parts listed', async () => {
    const { deps } = fakes({
      agent: {
        enrolHealth: vi.fn(async () => {
          throw new AgentError('AGENT_UNREACHABLE', 0, 'no answer')
        }),
        enrol: vi.fn(),
        health: vi.fn()
      }
    })
    const i = input()
    const { row } = await started(i, deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AGENT_NEVER_ANSWERED')
    expect(row!.error_text!.length).toBeLessThanOrEqual(500)
    // The newest (and costliest) parts first: the box and its address.
    expect(row?.error_text).toContain(
      `Made so far: Elastic IP nvr-${i.key}-ip, EC2 instance nvr-${i.key}, RDS subnet group`
    )
    const wait = row!.steps.find((s) => s.key === 'wait')!
    expect(wait.status).toBe('failed')
    expect(wait.note).toContain(TAIL)
    // It waited the whole 15 minutes, every 10 s, and kept what it made for Retry / Remove.
    expect(clock - Date.parse('2026-11-29T12:00:00Z')).toBeGreaterThanOrEqual(15 * 60_000)
    expect(row?.made.resources.instance).toBeTruthy()
    expect(deps.agent?.enrol).not.toHaveBeenCalled()
  })

  it('console fingerprint differs from presented cert → PIN_MISMATCH, enrol never called', async () => {
    const { deps } = fakes({
      agent: {
        enrolHealth: vi.fn(async () => {
          throw new AgentError('PIN_MISMATCH', 0, 'another certificate')
        }),
        enrol: vi.fn(),
        health: vi.fn()
      }
    })
    const { id, row } = await started(input(), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('PIN_MISMATCH')
    expect(row?.steps.find((s) => s.key === 'pin')?.status).toBe('failed')
    expect(deps.agent?.enrol).not.toHaveBeenCalled()
    expect(await db('nivaro_hub_drivers').where({ location_build_id: id }).first()).toBeFalsy()
    // The fingerprint read from the console was only ever used as the pin.
    expect(deps.agent?.enrolHealth).toHaveBeenCalledWith(`https://${IP}:7480`, FP)
  })

  it('health already normal → AGENT_ALREADY_ENROLLED', async () => {
    const { deps } = fakes({
      agent: {
        enrolHealth: vi.fn(async () => ({ mode: 'normal' as const, agent_version: '' })),
        enrol: vi.fn(),
        health: vi.fn()
      }
    })
    const { row } = await started(input(), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AGENT_ALREADY_ENROLLED')
    expect(deps.agent?.enrol).not.toHaveBeenCalled()
  })

  it('stale plan → STALE_PLAN, nothing made', async () => {
    const { deps, carried } = fakes()
    const i = input()
    const plan = await planLocation(i, deps.plan as LocationPlanDeps)
    await expect(run.startLocationBuild(plan, 'f'.repeat(64), ADMIN, deps)).rejects.toMatchObject({
      code: 'STALE_PLAN'
    })
    // A newer AMI since the plan was shown changes the hash too.
    const newer = { ...deps, plan: planDeps({ resolveAmi: vi.fn(async () => 'ami-0c3c3c3c') }) }
    await expect(run.startLocationBuild(plan, plan.plan_hash, ADMIN, newer)).rejects.toMatchObject({
      code: 'STALE_PLAN'
    })
    expect(await db('nivaro_hub_location_builds').where({ key: i.key }).first()).toBeFalsy()
    expect(carried.fn).not.toHaveBeenCalled()
  })

  it('a priced plan with unreleased images → IMAGES_NOT_RELEASED at start, nothing made', async () => {
    const { deps, carried } = fakes()
    const i = input()
    const blocked = {
      ...deps,
      plan: planDeps({ unreleasedImages: vi.fn((refs: readonly string[]) => [refs[0]]) })
    }
    const plan = await planLocation(i, blocked.plan)
    expect(plan.estimate.monthly_cents).toBe(4200)
    await expect(
      run.startLocationBuild(plan, plan.plan_hash, ADMIN, blocked)
    ).rejects.toMatchObject({ code: 'IMAGES_NOT_RELEASED', status: 409 })
    expect(await db('nivaro_hub_location_builds').where({ key: i.key }).first()).toBeFalsy()
    expect(carried.fn).not.toHaveBeenCalled()
  })

  it('only a Hub administrator starts a build', async () => {
    const { deps } = fakes()
    const plan = await planLocation(input(), deps.plan as LocationPlanDeps)
    await expect(run.startLocationBuild(plan, plan.plan_hash, OWNER, deps)).rejects.toMatchObject({
      code: 'ADMIN_ONLY'
    })
  })

  it('two starts at once → one runs (lock)', async () => {
    const { deps, carried } = fakes()
    const i = input()
    const plan = await planLocation(i, deps.plan as LocationPlanDeps)
    const out = await Promise.allSettled([
      run.startLocationBuild(plan, plan.plan_hash, ADMIN, deps),
      run.startLocationBuild(plan, plan.plan_hash, ADMIN, deps)
    ])
    const ok = out.filter((o) => o.status === 'fulfilled') as PromiseFulfilledResult<number>[]
    const no = out.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
    expect(ok).toHaveLength(1)
    expect(no[0].reason).toMatchObject({ code: 'KEY_TAKEN' })
    await run.awaitLocationBuild(ok[0].value)
    expect(await db('nivaro_hub_location_builds').where({ key: i.key })).toHaveLength(1)

    // Two retries of one failed build at once: one leg walks it, the other finds it taken.
    const failing = fakes({}, 'aws.elastic_ip')
    const { id } = await started(input(), failing.deps)
    expect((await readLocationBuild(id))?.status).toBe('failed')
    failing.carried.calls.length = 0
    await Promise.allSettled([
      run.resumeLocationBuild(id, ADMIN, failing.deps),
      run.resumeLocationBuild(id, ADMIN, failing.deps)
    ])
    await run.awaitLocationBuild(id)
    expect((await readLocationBuild(id))?.status).toBe('ready')
    expect(failing.carried.calls).toHaveLength(1)
    expect(carried.calls.length).toBeGreaterThan(0)
  })

  it('a retry after a failed machine step makes only what is missing', async () => {
    const { deps, carried } = fakes({}, 'aws.elastic_ip')
    const { id, row } = await started(input(), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('AWS_REFUSED')
    const instance = row!.made.resources.instance
    expect(instance).toBeTruthy()
    carried.calls.length = 0
    await run.resumeLocationBuild(id, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const after = await readLocationBuild(id)
    expect(after?.status).toBe('ready')
    // The machine step planned again (its change failed for good) with the instance it already
    // has: one op, the elastic IP pointing at that instance — never a second instance.
    expect(carried.calls).toHaveLength(1)
    expect(carried.calls[0].req.ops).toEqual([
      expect.objectContaining({
        action: 'create',
        type: 'aws.elastic_ip',
        fields: expect.objectContaining({ instance: { resourceId: instance } })
      })
    ])
    expect(after?.made.resources.instance).toBe(instance)
    // The same enrol code: the box's boot script never changes on a retry.
    expect(after?.made.enrol_code_sealed).toBe(row?.made.enrol_code_sealed)
  })

  it('boot recovery marks a dead leg interrupted', async () => {
    const steps = ['network', 'machine', 'wait', 'pin', 'enrol', 'register'].map((key) => ({
      key,
      status: key === 'network' ? 'done' : key === 'machine' ? 'running' : 'pending',
      at: null,
      note: null
    }))
    const row = (key: string, heartbeat: Date) =>
      insertLocationBuild({
        key,
        connection_id: conn,
        kind: 'build',
        driver_id: null,
        status: 'running',
        plan: { input: {}, steps: [] },
        plan_hash: 'h'.repeat(64),
        made: { resources: {}, adopted: [], change_ids: {} },
        steps: steps as never,
        heartbeat_at: heartbeat,
        created_by: ADMIN.id
      })
    const dead = await row('dead', new Date(Date.now() - 10 * 60_000))
    const alive = await row('alive', new Date())
    const later = vi.fn(() => () => undefined)
    run.recoverLocationBuildsAtBoot({ later })
    await vi.waitFor(async () =>
      expect((await readLocationBuild(dead))?.status).toBe('interrupted')
    )
    const d = await readLocationBuild(dead)
    expect(d?.error_code).toBe('INTERRUPTED')
    expect(d?.heartbeat_at).toBeNull()
    expect(d?.steps.find((s) => s.key === 'machine')?.status).toBe('failed')
    expect(d?.steps.find((s) => s.key === 'network')?.status).toBe('done')
    // A leg with a fresh heartbeat is alive somewhere: left alone; a second pass is scheduled.
    expect((await readLocationBuild(alive))?.status).toBe('running')
    expect(run.locationHeartbeatFresh((await readLocationBuild(alive))!)).toBe(true)
    expect(run.locationHeartbeatFresh(d!)).toBe(false)
    expect(later).toHaveBeenCalledTimes(1)
  })
})

describe('location build run through the engine', () => {
  beforeEach(() => {
    registry.resetProvidersForTest()
    registry.registerProvider(awsProvider)
    locks.resetMemoryResourceLocksForTest()
    engineDeps.resetResourceEngineForTest()
  })

  it('retry after crash in machine step does not start a second instance', async () => {
    let instanceMade = false
    let crashed = false
    let tagged = ''
    const instanceXml = (rid: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet><item><instanceId>i-0box0001</instanceId><imageId>ami-0b2b2b2b</imageId><instanceState><code>16</code><name>running</name></instanceState><ipAddress>${IP}</ipAddress><instanceType>t3.medium</instanceType><subnetId>subnet-0aaa</subnetId><vpcId>vpc-0aaa</vpcId><groupSet><item><groupId>sg-0agent</groupId></item><item><groupId>sg-0edge</groupId></item></groupSet><tagSet><item><key>Name</key><value>nvr-east</value></item><item><key>nivaro-hub:resource</key><value>${rid}</value></item><item><key>nivaro-hub:hub</key><value>${HUB_ID}</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`
    const empty =
      '<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet/></DescribeInstancesResponse>'
    const h = harness({
      'ec2:DescribeImages': 'ec2-describe-images.xml',
      'ec2:RunInstances': () => {
        instanceMade = true
        return {
          body: '<?xml version="1.0" encoding="UTF-8"?><RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>i-0box0001</instanceId></item></instancesSet></RunInstancesResponse>'
        }
      },
      'ec2:DescribeInstances': (call) => {
        const byTag = call.params['Filter.1.Name'] === 'tag:nivaro-hub:resource'
        if (byTag) {
          if (!tagged) tagged = call.params['Filter.1.Value.1']
          return { body: instanceMade ? instanceXml(tagged) : empty }
        }
        // The Hub dies while it waits for the new instance to run: the request never answers.
        if (!crashed) {
          crashed = true
          throw new Error('the Hub process stopped')
        }
        return { body: instanceXml(tagged) }
      },
      'ec2:DescribeAddresses': (call) =>
        call.params['Filter.1.Name']
          ? {
              body: '<?xml version="1.0" encoding="UTF-8"?><DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet/></DescribeAddressesResponse>'
            }
          : 'ec2-describe-addresses.xml',
      'ec2:AllocateAddress': {
        body: `<?xml version="1.0" encoding="UTF-8"?><AllocateAddressResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><publicIp>${IP}</publicIp><allocationId>eipalloc-0ccc2020</allocationId><domain>vpc</domain></AllocateAddressResponse>`
      },
      'ec2:AssociateAddress': {
        body: '<?xml version="1.0" encoding="UTF-8"?><AssociateAddressResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><return>true</return><associationId>eipassoc-0fake01</associationId></AssociateAddressResponse>'
      },
      'ec2:CreateTags': 'ec2-ok.xml',
      'pricing:GetProducts': 'pricing-empty.json'
    })
    engineDeps.configureResourceEngine({
      lock: () => locks.memoryResourceLock(),
      inline: true,
      // A still clock: the instance's EC2 client token is made from the clock at plan time and is
      // part of the plan hash, so a moving clock refuses the start STALE_PLAN (reported).
      now: () => Date.parse('2026-11-29T12:00:00Z'),
      fetch: { fetchImpl: h.fetchImpl as never },
      notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
    })
    // The network step's parts exist already (made by a fake); the machine step is real (on a
    // retry its instance op may name the earlier row instead of a type: the elastic IP marks it).
    const fake = fakeCarried()
    const carried = vi.fn(async (c: CarriedRun) =>
      c.req.ops.some((o) => o.type === 'aws.ec2_instance' || o.type === 'aws.elastic_ip')
        ? runCarriedChange({ ...c, pollMs: 1 })
        : fake.fn(c)
    )
    const { deps } = fakes({ carried: carried as never })
    const i = input()
    const plan = await planLocation(i, deps.plan as LocationPlanDeps)
    // The fake network parts need provider ids the real adapter can send.
    const id = await run.startLocationBuild(plan, plan.plan_hash, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const first = await readLocationBuild(id)
    expect(instanceMade).toBe(true)
    // RunInstances went through; the wait for the instance never came back.
    expect(crashed).toBe(true)
    expect(first?.status).not.toBe('ready')
    const changeId = first!.made.change_ids.machine
    expect(changeId).toBeTruthy()
    // What a killed process leaves: the build still `running` with a stale heartbeat, the change
    // still applying. Boot recovery and the engine's own healing mark both interrupted.
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({ status: 'running', heartbeat_at: new Date(Date.now() - 10 * 60_000) })
    await store.updateChange(changeId, { status: 'interrupted' })
    run.recoverLocationBuildsAtBoot({ later: () => () => undefined })
    await vi.waitFor(async () => expect((await readLocationBuild(id))?.status).toBe('interrupted'))
    await run.resumeLocationBuild(id, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const after = await readLocationBuild(id)
    expect(after?.error_text ?? null).toBeNull()
    expect(after?.status).toBe('ready')
    // One RunInstances in all: the resumed change found the instance by its Hub resource tag.
    expect(h.of('RunInstances')).toHaveLength(1)
    const byTag = h
      .of('DescribeInstances')
      .filter((c) => c.params['Filter.1.Name'] === 'tag:nivaro-hub:resource')
    expect(byTag.length).toBeGreaterThanOrEqual(2)
    expect(after?.made.change_ids.machine).toBe(changeId)
    expect(after?.made.instance_id).toBe('i-0box0001')
  })

  it('a machine change that failed for good after RunInstances is retried on the same row (one instance)', async () => {
    // EC2 with a lag: the tag lookup never finds the new instance, so only the instance's client
    // token can (EC2 answers the same instance for the same token). The first wait for the
    // instance fails on something a resume will not retry, so the build plans the step again.
    const tokens = new Map<string, string>()
    const rows = new Map<string, string>()
    let refused = false
    const instanceXml = (id: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet><item><instanceId>${id}</instanceId><imageId>ami-0b2b2b2b</imageId><instanceState><code>16</code><name>running</name></instanceState><ipAddress>${IP}</ipAddress><instanceType>t3.medium</instanceType><subnetId>subnet-0aaa</subnetId><vpcId>vpc-0aaa</vpcId><groupSet/><tagSet><item><key>nivaro-hub:resource</key><value>${rows.get(id) ?? ''}</value></item><item><key>nivaro-hub:hub</key><value>${HUB_ID}</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`
    const h = harness({
      'ec2:DescribeImages': 'ec2-describe-images.xml',
      'ec2:RunInstances': (call) => {
        const token = call.params.ClientToken ?? ''
        let id = token ? tokens.get(token) : undefined
        if (!id) {
          id = `i-0rty${String(tokens.size + 1).padStart(4, '0')}`
          if (token) tokens.set(token, id)
          for (let n = 1; call.params[`TagSpecification.1.Tag.${n}.Key`]; n++)
            if (call.params[`TagSpecification.1.Tag.${n}.Key`] === 'nivaro-hub:resource')
              rows.set(id, call.params[`TagSpecification.1.Tag.${n}.Value`])
        }
        return {
          body: `<?xml version="1.0" encoding="UTF-8"?><RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>${id}</instanceId></item></instancesSet></RunInstancesResponse>`
        }
      },
      'ec2:DescribeInstances': (call) => {
        const byId = call.params['InstanceId.1']
        if (!byId)
          return {
            body: '<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet/></DescribeInstancesResponse>'
          }
        if (!refused) {
          refused = true
          return {
            status: 400,
            body: '<Response><Errors><Error><Code>InvalidParameterValue</Code><Message>no</Message></Error></Errors></Response>'
          }
        }
        return { body: instanceXml(byId) }
      },
      'ec2:DescribeAddresses': (call) =>
        call.params['Filter.1.Name']
          ? {
              body: '<?xml version="1.0" encoding="UTF-8"?><DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet/></DescribeAddressesResponse>'
            }
          : {
              body: `<?xml version="1.0" encoding="UTF-8"?><DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet><item><publicIp>${IP}</publicIp><allocationId>eipalloc-0ddd3030</allocationId><domain>vpc</domain><instanceId>i-0rty0001</instanceId><associationId>eipassoc-0fake02</associationId><tagSet/></item></addressesSet></DescribeAddressesResponse>`
            },
      'ec2:AllocateAddress': {
        body: `<?xml version="1.0" encoding="UTF-8"?><AllocateAddressResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><publicIp>${IP}</publicIp><allocationId>eipalloc-0ddd3030</allocationId><domain>vpc</domain></AllocateAddressResponse>`
      },
      'ec2:AssociateAddress': {
        body: '<?xml version="1.0" encoding="UTF-8"?><AssociateAddressResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><return>true</return><associationId>eipassoc-0fake02</associationId></AssociateAddressResponse>'
      },
      'ec2:CreateTags': 'ec2-ok.xml',
      'pricing:GetProducts': 'pricing-empty.json'
    })
    engineDeps.configureResourceEngine({
      lock: () => locks.memoryResourceLock(),
      inline: true,
      now: () => Date.parse('2026-11-29T12:00:00Z'),
      fetch: { fetchImpl: h.fetchImpl as never },
      notify: { notify: vi.fn(async () => null), adminBase: () => '', page: null }
    })
    // The machine step (instance + elastic IP; on the retry the instance op names its row, no
    // type) runs through the real engine; the steps before it are fakes.
    const fake = fakeCarried()
    const carried = vi.fn(async (c: CarriedRun) =>
      c.req.ops.some((o) => o.type === 'aws.ec2_instance' || o.type === 'aws.elastic_ip')
        ? runCarriedChange({ ...c, pollMs: 1 })
        : fake.fn(c)
    )
    const { deps } = fakes({ carried: carried as never })
    const plan = await planLocation(input(), deps.plan as LocationPlanDeps)
    const id = await run.startLocationBuild(plan, plan.plan_hash, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const first = await readLocationBuild(id)
    expect(first?.status).toBe('failed')
    expect(h.of('RunInstances')).toHaveLength(1)
    const firstChange = first!.made.change_ids.machine
    const firstRow = (await store.readChange(firstChange))?.steps.find(
      (s) => s.status === 'failed'
    )?.resourceId
    expect(firstRow).toBeTruthy()

    await run.resumeLocationBuild(id, ADMIN, deps)
    await run.awaitLocationBuild(id)
    const after = await readLocationBuild(id)
    expect([after?.error_code, after?.error_text]).toEqual([null, null])
    expect(after?.status).toBe('ready')
    // The step was planned again (its first change ended for good) on the first try's row: the
    // same tag and the same client token, so EC2 answered the instance it already made.
    expect(after?.made.change_ids.machine).not.toBe(firstChange)
    const sent = h.of('RunInstances').map((c) => c.params.ClientToken)
    expect(new Set(sent).size).toBe(1)
    expect(tokens.size).toBe(1)
    expect(after?.made.resources.instance).toBe(firstRow)
    expect(after?.made.instance_id).toBe('i-0rty0001')
    expect(after?.made.pending ?? {}).toEqual({})
  })
})

describe('withoutMade', () => {
  it('drops made parts, re-applies a pending row as a bare update, and points refs at it', async () => {
    const { withoutMade } = await import('../../../services/hub/location/steps.js')
    const ops = [
      { action: 'create' as const, type: 'aws.security_group', fields: { name: 'sg' } },
      {
        action: 'create' as const,
        type: 'aws.ec2_instance',
        fields: { name: 'box', security_groups: [{ resourceId: -1 }] }
      },
      {
        action: 'create' as const,
        type: 'aws.elastic_ip',
        fields: { instance: { resourceId: -2 } }
      }
    ]
    const out = withoutMade(ops, ['sg', 'instance', 'elastic_ip'], { sg: 7 }, { instance: 10 })
    expect(out.roles).toEqual(['instance', 'elastic_ip'])
    expect(out.ops).toEqual([
      { action: 'update', resourceId: 10 },
      { action: 'create', type: 'aws.elastic_ip', fields: { instance: { resourceId: 10 } } }
    ])
    // Without a pending row it stays a create, and the in-change ref is renumbered.
    expect(withoutMade(ops, ['sg', 'instance', 'elastic_ip'], { sg: 7 }).ops).toEqual([
      {
        action: 'create',
        type: 'aws.ec2_instance',
        fields: { name: 'box', security_groups: [{ resourceId: 7 }] }
      },
      { action: 'create', type: 'aws.elastic_ip', fields: { instance: { resourceId: -1 } } }
    ])
  })
})
