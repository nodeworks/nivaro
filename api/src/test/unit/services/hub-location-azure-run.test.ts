import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Add an Azure deploy location (Hub program 2, idea #11): the build run (network → machine →
// database → wait → pin → enrol → register) and its removal against real SQLite rows, with the
// carried changes, the boot diagnostics reads and the agent as fakes. The removal's changes are
// judged by the real origin gates (judgeOrigin + assertLocationOps).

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
const { readLocationBuild } = await import('../../../services/hub/location/store.js')
const { planLocationRemoval, startLocationRemoval, runLocationRemoval } = await import(
  '../../../services/hub/location/remove.js'
)
const { planHubAddressUpdate } = await import('../../../services/hub/location/watch.js')
const store = await import('../../../services/hub/providers/store.js')
const { judgeOrigin, assertLocationOps } = await import(
  '../../../services/hub/providers/engine/gates.js'
)
const { openSecret } = await import('../../../services/hub/secrets.js')
const { memoryKeyedLock } = await import('../../../services/hub/create/store.js')
const { locationRulesFor } = await import('../../../services/hub/create/location-rules.js')
const { getDriver } = await import('../../../services/hub/drivers.js')

import type { LocationInput, LocationPlanDeps } from '../../../services/hub/location/plan.js'
import type { LocationDeps } from '../../../services/hub/location/run.js'
import type { ChangeOrigin, HubActor } from '../../../services/hub/providers/engine/contract.js'
import type { CarriedOutcome, CarriedRun } from '../../../services/hub/providers/hooks/carried.js'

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
  '587_hub_location_builds',
  '588_hub_extra_hostnames'
]

const ADMIN: HubActor = {
  id: '0a1b2c3d-0000-4000-8000-0000000000a1',
  isAdmin: true,
  via: 'session'
}
const SUB = '00000000-0000-4000-8000-000000000001'
const FP = `sha256:${'cd'.repeat(32)}`
const IP = '203.0.113.44'
const IMAGE = 'Canonical:ubuntu-24_04-lts:server:24.04.202411050'

let conn: number
let zone: number
let clock = Date.parse('2026-11-30T12:00:00Z')
let extN = 0

const planDeps = (over: Partial<LocationPlanDeps> = {}): LocationPlanDeps => ({
  resolveAmi: vi.fn(async () => 'ami-unused'),
  readZone: vi.fn(async () => null),
  readNetwork: vi.fn(async () => ({ zones: [], subnets: [] })),
  resolveImage: vi.fn(async () => IMAGE),
  readAzureConnection: vi.fn(async () => ({ subscriptions: [SUB] })),
  readAzureZone: vi.fn(async (id: number) =>
    id === zone ? { connectionId: conn, domain: 'apps.example.org', private: false } : null
  ),
  unreleasedImages: vi.fn(() => []),
  estimate: vi.fn(async () => ({ monthly_cents: 4100, lines: [] })),
  keyTaken: vi.fn(
    async (key: string) => !!(await db('nivaro_hub_location_builds').where({ key }).first('id'))
  ),
  ...over
})

const input = (over: Partial<LocationInput> = {}): LocationInput => ({
  provider: 'azure',
  key: `west${Math.random().toString(36).slice(2, 7)}`,
  name: 'West',
  connection_id: conn,
  subscription_id: SUB,
  region: 'westeurope',
  network: { cidr: '10.40.0.0/16' },
  instance_type: 'Standard_B2s',
  root_volume_gb: 64,
  zone_resource_id: zone,
  tls_mode: 'letsencrypt',
  acme_email: 'ops@example.org',
  hub_cidrs: ['198.51.100.7/32'],
  shared_database: null,
  ...over
})

const OBSERVED: Record<string, Record<string, unknown>> = {
  'azure.public_ip': { ip_address: IP },
  'azure.postgres_server': { fqdn: 'nvr-west-db-1a2b3c.postgres.database.azure.com' }
}

/** A fake carried change: every create becomes a managed row; the change ends applied. */
function fakeCarried() {
  const calls: CarriedRun[] = []
  const fn = vi.fn(async (c: CarriedRun) => {
    calls.push(c)
    const ids: Array<number | null> = []
    const steps: unknown[] = []
    for (const [i, op] of c.req.ops.entries()) {
      if (op.action === 'create') {
        const ext = `/subscriptions/${SUB}/resourceGroups/nvr/x-${++extN}`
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
    await store.updateChange(ch.id, { status: 'applied' })
    return { status: 'applied' as const, changeId: ch.id }
  })
  return { fn, calls }
}

function fakes(over: Partial<LocationDeps> = {}) {
  const carried = fakeCarried()
  const deps: Partial<LocationDeps> = {
    carried: carried.fn as never,
    reads: {
      fingerprint: vi.fn(async () => FP),
      consoleTail: vi.fn(async () => 'cloud-init: done'),
      certificateStatus: vi.fn(async () => {
        throw new Error('an Azure location has no certificate to wait for')
      })
    },
    agent: {
      enrolHealth: vi.fn(async () => ({ mode: 'enrol' as const, agent_version: '0.2.8' })),
      enrol: vi.fn(async () => undefined),
      health: vi.fn(async () => ({ api: 1, agent_version: '0.2.8' }) as never)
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
      provider: 'azure',
      name: 'Azure',
      config: {
        tenant_id: '00000000-0000-4000-8000-0000000000aa',
        client_id: '00000000-0000-4000-8000-0000000000bb',
        subscription_ids: [SUB]
      },
      secrets: { client_secret: 'test-secret-azure-client-0001' }
    })
  ).id
  zone = (
    await store.insertResource({
      connection_id: conn,
      provider: 'azure',
      type: 'azure.dns_zone',
      external_id: `/subscriptions/${SUB}/resourceGroups/dns/providers/Microsoft.Network/dnsZones/apps.example.org`,
      name: 'apps.example.org',
      scope: 'shared',
      adopted: true,
      observed: {
        type: 'azure.dns_zone',
        externalId: 'z',
        name: 'apps.example.org',
        fields: { name: 'apps.example.org', private: false },
        tags: {}
      } as never
    })
  ).id
})

afterAll(async () => {
  await db.destroy()
})

beforeEach(() => {
  clock = Date.parse('2026-11-30T12:00:00Z')
})

describe('Azure location build run', () => {
  it('reaches ready: Azure DNS names on the box’s public IP, the VM’s console read as Azure, a throwaway SSH key', async () => {
    const { deps, carried } = fakes()
    const { id, row } = await started(input(), deps)
    expect(row?.status).toBe('ready')
    expect(row?.steps.map((s) => [s.key, s.status])).toEqual([
      ['network', 'done'],
      ['machine', 'done'],
      ['wait', 'done'],
      ['pin', 'done'],
      ['enrol', 'done'],
      ['register', 'done']
    ])
    expect(carried.calls).toHaveLength(2)
    for (const c of carried.calls) {
      expect(c.origin).toEqual({ kind: 'location', buildId: id })
      expect(c.req.scope).toBe('shared')
      expect(c.req.connectionId).toBe(conn)
    }
    const made = row!.made
    expect(made.resources).toMatchObject({
      resource_group: expect.any(Number),
      vnet: expect.any(Number),
      subnet: expect.any(Number),
      agent_sg: expect.any(Number),
      public_ip: expect.any(Number),
      nic: expect.any(Number),
      instance: expect.any(Number)
    })
    expect(made.adopted).toEqual([zone])
    expect(made.elastic_ip).toBe(IP)
    expect(made.instance_id).toMatch(/^\/subscriptions\//)
    // The VM got the throwaway public key (and the real enrol hash), never a private key.
    expect(made.ssh_public_key).toMatch(/^ssh-rsa AAAA[A-Za-z0-9+/=]+ nivaro-hub-throwaway$/)
    const vm = carried.calls[1].req.ops.find((o) => o.type === 'azure.virtual_machine')!
    expect(vm.fields?.ssh_public_key).toBe(made.ssh_public_key)
    const code = openSecret(made.enrol_code_sealed as string) as string
    expect(String(vm.fields?.user_data)).toContain(`HUB_AGENT_ENROL_HASH: "${sha256(code)}"`)
    expect(vm.fields?.network_interface).toEqual({ resourceId: -2 })
    expect(JSON.stringify(row)).not.toMatch(/PRIVATE KEY/)
    // The fingerprint and the console are read the Azure way, from the VM's id.
    expect(deps.reads?.fingerprint).toHaveBeenCalledWith(
      conn,
      'westeurope',
      made.instance_id,
      'azure'
    )
    const driver = await db('nivaro_hub_drivers').where({ location_build_id: id }).first()
    expect(JSON.parse(driver.config)).toMatchObject({
      agent_url: `https://${IP}:7480`,
      agent_fingerprint: FP,
      dns_mode: 'azure_dns',
      dns_zone_resource_id: zone,
      wildcard_domain: 'apps.example.org',
      edge_target: IP,
      edge_scheme: 'https',
      hub_cidrs: ['198.51.100.7/32']
    })
    // Create app reads it as an Azure location: its zones are Azure DNS zones on its connection.
    const rules = await locationRulesFor((await getDriver(Number(driver.id))) as never)
    expect(rules).toMatchObject({
      provider: 'azure',
      buildStatus: 'ready',
      tlsMode: 'letsencrypt',
      domain: 'apps.example.org',
      zones: [{ resourceId: zone, name: 'apps.example.org' }],
      rdsSubnetGroup: false,
      elasticIp: IP
    })
  })

  it('with an Azure shared database: the database step fills the box’s address in its firewall and registers the server', async () => {
    const { deps, carried } = fakes()
    const { id, row } = await started(
      input({
        shared_database: {
          engine: 'postgres',
          provider: 'azure',
          sku_name: 'Standard_B1ms',
          storage_gb: 32,
          pg_version: '16'
        }
      }),
      deps
    )
    expect(row?.status).toBe('ready')
    expect(row?.steps.map((s) => s.key)).toEqual([
      'network',
      'machine',
      'database',
      'wait',
      'pin',
      'enrol',
      'register'
    ])
    const pg = carried.calls[2].req.ops[0]
    expect(pg.type).toBe('azure.postgres_server')
    const password = openSecret(row!.made.db_password_sealed as string) as string
    expect(pg.fields?.admin_password).toBe(password)
    // Azure's rule: 8–128 characters of at least three kinds.
    expect(password.length).toBeGreaterThanOrEqual(8)
    expect([/[a-z]/, /[A-Z]/, /\d/].every((r) => r.test(password))).toBe(true)
    expect((pg.fields?.firewall_rules as unknown[])[0]).toEqual({
      name: 'box',
      start_ip: IP,
      end_ip: IP
    })
    const srv = await db('nivaro_hub_db_servers').where({ location_build_id: id }).first()
    expect(srv).toMatchObject({
      engine: 'pg',
      host: 'nvr-west-db-1a2b3c.postgres.database.azure.com',
      port: 5432,
      ssl_mode: 'verify-full',
      resource_id: row!.made.resources.postgres_server
    })
    const driver = await db('nivaro_hub_drivers').where({ location_build_id: id }).first()
    const rules = await locationRulesFor((await getDriver(Number(driver.id))) as never)
    expect(rules?.sharedDbServerId).toBe(Number(srv.id))
    expect(rules?.sharedDbPublicTls).toBe(true)
    // Nothing secret in the stored rows.
    const raw = JSON.stringify(await db('nivaro_hub_location_builds').where({ id }).first())
    expect(raw).not.toContain(password)
  })

  it('a boot script that stopped fails the wait step at once, with the console tail', async () => {
    const { ProviderError } = await import('../../../services/hub/providers/types.js')
    const { deps } = fakes()
    deps.reads = {
      ...(deps.reads as LocationDeps['reads']),
      fingerprint: vi.fn(async () => {
        throw new ProviderError(
          'BOOT_SCRIPT_FAILED',
          "The machine's boot script stopped at line 6 before the agent started."
        )
      }),
      consoleTail: vi.fn(async () => 'E: Could not get lock\nNIVARO_BOOT_FAILED=line 6')
    }
    const before = clock
    const { row } = await started(input(), deps)
    expect(row?.status).toBe('failed')
    expect(row?.error_code).toBe('BOOT_SCRIPT_FAILED')
    const wait = row?.steps.find((s) => s.key === 'wait')
    expect(wait?.status).toBe('failed')
    expect(wait?.note).toContain('NIVARO_BOOT_FAILED=line 6')
    // No waiting out the 15-minute deadline.
    expect(clock - before).toBeLessThan(60_000)
  })

  it('a key the person gave is used as is, and no throwaway one is made', async () => {
    const SSH =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl ops@example'
    const { deps, carried } = fakes()
    const { row } = await started(input({ ssh_public_key: SSH }), deps)
    expect(row?.made.ssh_public_key).toBeUndefined()
    const vm = carried.calls[1].req.ops.find((o) => o.type === 'azure.virtual_machine')!
    expect(vm.fields?.ssh_public_key).toBe(SSH)
  })
})

describe('Azure location removal', () => {
  type Call = { action: string; resourceId: number }
  function engine(calls: Call[], failFirst?: { resourceId: number; code: string }) {
    let next = 900
    let failed = false
    return async (o: CarriedRun): Promise<CarriedOutcome> => {
      const changeId = next++
      const ops = o.req.ops
      if (failFirst && !failed && Number(ops[0].resourceId) === failFirst.resourceId) {
        failed = true
        return { status: 'failed', changeId: 777, code: 'PROVIDER_ERROR', message: 'in use' }
      }
      await judgeOrigin(o.origin as ChangeOrigin, {
        scope: o.req.scope,
        appId: null,
        environmentId: null,
        actions: ops.map((x) => x.action),
        resourceIds: ops.map((x) => x.resourceId ?? null),
        fieldKeys: ops.map((x) => Object.keys(x.fields ?? {}))
      })
      const planned = await Promise.all(
        ops.map(async (x) => ({
          kind: x.action,
          resourceId: x.resourceId ?? null,
          type: (await store.readResource(Number(x.resourceId)))?.type,
          changes: []
        }))
      )
      await assertLocationOps(o.origin, planned)
      calls.push({ action: ops[0].action, resourceId: Number(ops[0].resourceId) })
      for (const x of ops)
        await db('nivaro_hub_resources')
          .where({ id: x.resourceId })
          .update({ deleted_at: new Date() })
      return { status: 'applied', changeId }
    }
  }

  it('deletes in reverse (VM, interface, IP, database, security group, subnet, network, group), keeps the zone, and waits out IN_USE', async () => {
    const { deps } = fakes()
    const { id, row } = await started(
      input({
        shared_database: {
          engine: 'postgres',
          provider: 'azure',
          sku_name: 'Standard_B1ms',
          storage_gb: 32,
          pg_version: '16'
        }
      }),
      deps
    )
    const r = row!.made.resources
    const plan = await planLocationRemoval(id)
    expect(plan.refusal).toBeUndefined()
    expect(plan.parts.map((p) => p.type)).toEqual([
      'azure.virtual_machine',
      'azure.network_interface',
      'azure.public_ip',
      'azure.postgres_server',
      'azure.network_security_group',
      'azure.subnet',
      'azure.virtual_network',
      'azure.resource_group'
    ])
    const calls: Call[] = []
    const sleeps: number[] = []
    const lock = memoryKeyedLock()
    const d = {
      runCarried: engine(calls, { resourceId: r.nic, code: 'IN_USE' }),
      lock,
      schedule: () => undefined,
      failureCode: async (changeId: number) => (changeId === 777 ? 'IN_USE' : null),
      sleep: async (ms: number) => {
        sleeps.push(ms)
      }
    }
    await expect(startLocationRemoval(id, plan.plan_hash, ADMIN, 'wrong', d)).rejects.toMatchObject(
      {
        code: 'CONFIRM_REQUIRED',
        message: expect.stringContaining('at Azure')
      }
    )
    const removalId = await startLocationRemoval(id, plan.plan_hash, ADMIN, row!.key, d)
    await runLocationRemoval(removalId, d, ADMIN)
    expect((await readLocationBuild(removalId))?.status).toBe('removed')
    expect((await readLocationBuild(id))?.status).toBe('removed')
    expect(calls.map((c) => c.resourceId)).toEqual([
      r.instance,
      r.nic,
      r.public_ip,
      r.postgres_server,
      r.agent_sg,
      r.subnet,
      r.vnet,
      r.resource_group
    ])
    expect(sleeps).toEqual([15_000])
    // The zone is never deleted; the Hub records went first.
    expect((await store.readResource(zone))?.deleted_at).toBeFalsy()
    expect(await db('nivaro_hub_drivers').where({ location_build_id: id }).first()).toBeFalsy()
    expect(await db('nivaro_hub_db_servers').where({ location_build_id: id }).first()).toBeFalsy()
  })
})

describe('Azure Hub address update', () => {
  it('replaces only the agent-port rules and the database’s Hub firewall rules, in one shared change', async () => {
    const { deps } = fakes()
    const { row } = await started(
      input({
        shared_database: {
          engine: 'postgres',
          provider: 'azure',
          sku_name: 'Standard_B1ms',
          storage_gb: 32,
          pg_version: '16'
        }
      }),
      deps
    )
    const planned: unknown[] = []
    const contract = await import('../../../services/hub/providers/engine/contract.js')
    const spy = vi.spyOn(contract, 'planResourceChange').mockImplementation((async (
      req: unknown
    ) => {
      planned.push(req)
      return { changeId: 4242, planHash: 'a'.repeat(64) }
    }) as never)
    try {
      const out = await planHubAddressUpdate(row!.driver_id as number, ['192.0.2.10/32'], {
        actor: ADMIN
      })
      expect(out.changeId).toBe(4242)
      expect(planned).toHaveLength(1)
      const req = planned[0] as { scope: string; ops: Array<{ resourceId: number; fields: any }> }
      expect(req.scope).toBe('shared')
      const nsg = req.ops.find((o) => o.resourceId === row!.made.resources.agent_sg)!
      expect(nsg.fields.ingress).toEqual([
        { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '192.0.2.10/32' },
        { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' },
        { protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' }
      ])
      const pg = req.ops.find((o) => o.resourceId === row!.made.resources.postgres_server)!
      expect(pg.fields.firewall_rules).toEqual([
        { name: 'box', start_ip: IP, end_ip: IP },
        { name: 'hub-1', start_ip: '192.0.2.10', end_ip: '192.0.2.10' }
      ])
    } finally {
      spy.mockRestore()
    }
  })
})
