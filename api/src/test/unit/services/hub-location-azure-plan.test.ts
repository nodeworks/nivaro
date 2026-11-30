// Planning an Azure deploy location (Hub program 2, idea #11): validation, the Ubuntu image, the
// per-step engine ops, exposure, the estimate (never hashed) and the plan hash. Every Azure read is
// a fake dep: no live call.
import { describe, expect, it, vi } from 'vitest'
import {
  azureArchOf,
  neonRegionForAzure,
  pgServerName,
  pgTierOf
} from '../../../services/hub/location/azure-plan.js'
import {
  type LocationInput,
  type LocationPlanDeps,
  LocationPlanError,
  PLAN_ENROL_HASH,
  planLocation,
  resolveStepRefs
} from '../../../services/hub/location/plan.js'

const SUB = '00000000-0000-4000-8000-000000000001'
const ZONE = 17
const IMAGE = 'Canonical:ubuntu-24_04-lts:server:24.04.202411050'
const SSH =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl ops@example'

function fakeDeps(over: Partial<LocationPlanDeps> = {}): LocationPlanDeps {
  return {
    resolveAmi: vi.fn(async () => {
      throw new Error('an Azure plan never asks for an AMI')
    }),
    readZone: vi.fn(async () => null),
    readNetwork: vi.fn(async () => ({ zones: [], subnets: [] })),
    resolveImage: vi.fn(async ({ arch }) =>
      arch === 'arm64' ? IMAGE.replace(':server:', ':server-arm64:') : IMAGE
    ),
    readAzureConnection: vi.fn(async (id: number) => (id === 3 ? { subscriptions: [SUB] } : null)),
    readAzureZone: vi.fn(async (id: number) =>
      id === ZONE ? { connectionId: 3, domain: 'apps.example.org', private: false } : null
    ),
    readNeonConnection: vi.fn(async (id: number) => (id === 8 ? { id, name: 'neon' } : null)),
    estimate: vi.fn(async () => ({
      monthly_cents: 3800,
      lines: [{ label: 'azure.virtual_machine nvr-west', monthly_cents: 3328 }]
    })),
    keyTaken: vi.fn(async () => false),
    unreleasedImages: vi.fn(() => []),
    ...over
  }
}

const base: LocationInput = {
  provider: 'azure',
  key: 'west',
  name: 'West',
  connection_id: 3,
  subscription_id: SUB,
  region: 'westeurope',
  network: { cidr: '10.40.0.0/16' },
  instance_type: 'Standard_B2s',
  root_volume_gb: 64,
  zone_resource_id: ZONE,
  tls_mode: 'letsencrypt',
  acme_email: 'ops@example.org',
  hub_cidrs: ['198.51.100.7/32'],
  shared_database: null
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(LocationPlanError)
    return (e as LocationPlanError).code
  }
  throw new Error('expected a refusal')
}

const stepOf = (plan: Awaited<ReturnType<typeof planLocation>>, key: string) =>
  plan.steps.find((s) => s.key === key)
const types = (ops: Array<{ type?: string; action: string }>) =>
  ops.filter((o) => o.action === 'create').map((o) => o.type)

describe('planLocation (Azure)', () => {
  it('makes a resource group, network, subnet and security group, then the public IP, interface and VM', async () => {
    const deps = fakeDeps()
    const plan = await planLocation(base, deps)
    expect(plan.provider).toBe('azure')
    expect(plan.ami).toBe(IMAGE)
    expect(plan.steps.map((s) => s.key)).toEqual([
      'network',
      'machine',
      'wait',
      'pin',
      'enrol',
      'register'
    ])
    expect(types(stepOf(plan, 'network')!.ops)).toEqual([
      'azure.resource_group',
      'azure.virtual_network',
      'azure.subnet',
      'azure.network_security_group'
    ])
    expect(stepOf(plan, 'network')!.roles).toEqual(['resource_group', 'vnet', 'subnet', 'agent_sg'])
    expect(types(stepOf(plan, 'machine')!.ops)).toEqual([
      'azure.public_ip',
      'azure.network_interface',
      'azure.virtual_machine'
    ])
    expect(stepOf(plan, 'machine')!.roles).toEqual(['public_ip', 'nic', 'instance'])
    const nsg = stepOf(plan, 'network')!.ops[3].fields as Record<string, any>
    expect(nsg.ingress).toEqual([
      { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.7/32' },
      { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' },
      { protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' }
    ])
    // The subnet is the network's first /24.
    expect(stepOf(plan, 'network')!.ops[2].fields?.cidr).toBe('10.40.0.0/24')
    const vm = stepOf(plan, 'machine')!.ops[2].fields as Record<string, any>
    expect(vm).toMatchObject({ size: 'Standard_B2s', image: IMAGE, os_disk_gb: 64 })
    // No key given: the run makes a throwaway one (never planned).
    expect(vm.ssh_public_key).toEqual({ runSecret: 'ssh_public_key' })
    // Ubuntu: apt, the reboot marker, the fingerprint to the serial port.
    expect(vm.user_data).toContain('apt-get -o DPkg::Lock::Timeout=600 install -y docker.io')
    // A failing command prints the marker the wait step stops on.
    expect(vm.user_data).toContain(`trap 'echo "NIVARO_BOOT_FAILED=line $LINENO" > /dev/console`)
    expect(vm.user_data).toContain('/var/run/reboot-required')
    expect(vm.user_data).toContain('/dev/ttyS0')
    expect(vm.user_data).toContain(`HUB_AGENT_ENROL_HASH: "${PLAN_ENROL_HASH}"`)
    expect(vm.user_data).toContain('HUB_AGENT_HOST_SUFFIXES: ".apps.example.org"')
    expect(vm.user_data).not.toContain('dnf ')
    expect(plan.exposure).toEqual(['edge 80/443 open to the world'])
    expect(plan.removes).toContain('Virtual machine nvr-west')
    expect(plan.removes).not.toContain('apps.example.org')
    expect(deps.resolveImage).toHaveBeenCalledWith({
      connectionId: 3,
      subscriptionId: SUB,
      region: 'westeurope',
      arch: 'x64'
    })
    expect(deps.resolveAmi).not.toHaveBeenCalled()
  })

  it('a key the person gave is the VM’s key; an Arm64 size boots the arm64 image', async () => {
    const plan = await planLocation(
      { ...base, ssh_public_key: SSH, instance_type: 'Standard_D2ps_v5' },
      fakeDeps()
    )
    const vm = stepOf(plan, 'machine')!.ops[2].fields as Record<string, any>
    expect(vm.ssh_public_key).toBe(SSH)
    expect(vm.image).toContain(':server-arm64:')
    expect(azureArchOf('Standard_B2pls_v2')).toBe('arm64')
    expect(azureArchOf('Standard_D4s_v5')).toBe('x64')
  })

  it('an Azure shared database comes after the machine, its firewall naming the box by address and the Hub', async () => {
    const plan = await planLocation(
      {
        ...base,
        hub_cidrs: ['198.51.100.0/30'],
        shared_database: {
          engine: 'postgres',
          provider: 'azure',
          sku_name: 'Standard_B1ms',
          storage_gb: 32,
          pg_version: ''
        }
      },
      fakeDeps()
    )
    expect(plan.steps.map((s) => s.key).slice(0, 3)).toEqual(['network', 'machine', 'database'])
    const pg = stepOf(plan, 'database')!.ops[0].fields as Record<string, any>
    expect(stepOf(plan, 'database')!.roles).toEqual(['postgres_server'])
    expect(pg).toMatchObject({
      name: pgServerName(SUB, 'west'),
      version: '16',
      sku_name: 'Standard_B1ms',
      tier: 'Burstable',
      admin_password: { runSecret: 'db_master_password' }
    })
    expect(pg.firewall_rules).toEqual([
      {
        name: 'box',
        start_ip: { fromStep: 'machine', key: 'public_ip', as: 'address' },
        end_ip: { fromStep: 'machine', key: 'public_ip', as: 'address' }
      },
      { name: 'hub-1', start_ip: '198.51.100.0', end_ip: '198.51.100.3' }
    ])
    expect(plan.exposure.some((e) => e.includes('database port 5432'))).toBe(true)
    // The run fills the box's address in.
    const [resolved] = resolveStepRefs(stepOf(plan, 'database')!.ops, {
      resources: { resource_group: 1, public_ip: 5 },
      secrets: { db_master_password: 'test-secret-pw-1aA' },
      addresses: { public_ip: '203.0.113.44' }
    })
    const rules = (resolved.fields as Record<string, any>).firewall_rules
    expect(rules[0]).toEqual({ name: 'box', start_ip: '203.0.113.44', end_ip: '203.0.113.44' })
    expect(() =>
      resolveStepRefs(stepOf(plan, 'database')!.ops, {
        resources: { resource_group: 1 },
        secrets: { db_master_password: 'x' }
      })
    ).toThrow(/address/)
    expect(pgTierOf('Standard_D2ds_v5')).toBe('GeneralPurpose')
    expect(pgServerName(SUB, 'west')).toMatch(/^nvr-west-db-[0-9a-f]{6}$/)
  })

  it('a Neon shared database is made in the Neon region of the Azure region, or refused where Neon has none', async () => {
    const plan = await planLocation(
      {
        ...base,
        region: 'eastus2',
        shared_database: { engine: 'postgres', provider: 'neon', connection_id: 8, pg_version: '' }
      },
      fakeDeps()
    )
    const neon = stepOf(plan, 'neon_database')!
    expect(neon.connection_id).toBe(8)
    expect(neon.region).toBe('azure-eastus2')
    expect(neon.ops[0].fields).toMatchObject({ region: 'azure-eastus2', pgVersion: '17' })
    expect(neonRegionForAzure('germanywestcentral')).toBe('azure-gwc')
    expect(
      await refusal(
        planLocation(
          {
            ...base,
            shared_database: {
              engine: 'postgres',
              provider: 'neon',
              connection_id: 8,
              pg_version: ''
            }
          },
          fakeDeps()
        )
      )
    ).toBe('NEON_REGION_UNAVAILABLE')
  })

  it('refuses what an Azure location cannot be', async () => {
    const deps = fakeDeps()
    const cases: Array<[Partial<LocationInput>, string]> = [
      [{ tls_mode: 'load_balancer' }, 'BAD_INPUT'],
      [{ network: { vpc_id: 4, subnet_ids: [5] } }, 'BAD_INPUT'],
      [{ network: { cidr: '10.40.0.0/28' } }, 'BAD_CIDR'],
      [{ subscription_id: 'nope' }, 'BAD_INPUT'],
      [{ subscription_id: '00000000-0000-4000-8000-000000000002' }, 'SUBSCRIPTION_NOT_ALLOWED'],
      [{ instance_type: 't3.medium' }, 'BAD_INSTANCE_TYPE'],
      [{ root_volume_gb: 20 }, 'BAD_INPUT'],
      [{ ssh_public_key: 'not a key' }, 'BAD_INPUT'],
      [{ key_name: 'aws-pair' }, 'BAD_INPUT'],
      [{ acme_email: null }, 'BAD_INPUT'],
      [{ zone_resource_id: 99 }, 'ZONE_NOT_MANAGED'],
      [{ connection_id: 4 }, 'BAD_INPUT'],
      [{ network: { cidr: '100.64.0.0/16' } }, 'ADDRESS_POOL_OVERLAP'],
      // Only Azure's fixed storage sizes, and the versions the API takes.
      [
        {
          shared_database: {
            engine: 'postgres',
            provider: 'azure',
            sku_name: 'Standard_B1ms',
            storage_gb: 50,
            pg_version: '16'
          }
        },
        'BAD_INPUT'
      ],
      [
        {
          shared_database: {
            engine: 'postgres',
            provider: 'azure',
            sku_name: 'Standard_B1ms',
            storage_gb: 64,
            pg_version: '17'
          }
        },
        'BAD_INPUT'
      ],
      // A Hub range starting at 0.0.0.0 would be Azure's "every Azure service" rule.
      [
        {
          hub_cidrs: ['0.0.0.0/32'],
          shared_database: {
            engine: 'postgres',
            provider: 'azure',
            sku_name: 'Standard_B1ms',
            storage_gb: 32,
            pg_version: '16'
          }
        },
        'DB_NEEDS_HUB_ADDRESS'
      ],
      [
        {
          hub_cidrs: ['0.0.0.0/0'],
          shared_database: {
            engine: 'postgres',
            provider: 'azure',
            sku_name: 'Standard_B1ms',
            storage_gb: 32,
            pg_version: '16'
          }
        },
        'DB_NEEDS_HUB_ADDRESS'
      ],
      [
        {
          shared_database: {
            engine: 'postgres',
            instance_class: 'db.t4g.micro',
            storage_gb: 20
          }
        },
        'BAD_INPUT'
      ]
    ]
    for (const [over, code] of cases)
      expect(await refusal(planLocation({ ...base, ...over } as LocationInput, deps))).toBe(code)
    // A zone on another connection.
    expect(
      await refusal(
        planLocation(
          base,
          fakeDeps({
            readAzureZone: vi.fn(async () => ({
              connectionId: 9,
              domain: 'apps.example.org',
              private: false
            }))
          })
        )
      )
    ).toBe('ZONE_NOT_MANAGED')
    expect(
      await refusal(
        planLocation(base, fakeDeps({ resolveImage: vi.fn(async () => 'ubuntu:latest') }))
      )
    ).toBe('IMAGE_NOT_FOUND')
    expect(await refusal(planLocation(base, fakeDeps({ keyTaken: vi.fn(async () => true) })))).toBe(
      'KEY_TAKEN'
    )
  })

  it('the agent port open to everyone is shown as exposure', async () => {
    const plan = await planLocation({ ...base, hub_cidrs: ['0.0.0.0/0'] }, fakeDeps())
    expect(plan.exposure).toContain('agent port open to the world')
  })

  it('the hash is stable, moves with a newer image, and never covers the estimate', async () => {
    const a = await planLocation(base, fakeDeps())
    const b = await planLocation(
      base,
      fakeDeps({ estimate: vi.fn(async () => ({ monthly_cents: 1, lines: [] })) })
    )
    expect(a.plan_hash).toBe(b.plan_hash)
    const newer = await planLocation(
      base,
      fakeDeps({ resolveImage: vi.fn(async () => IMAGE.replace('202411050', '202412010')) })
    )
    expect(newer.plan_hash).not.toBe(a.plan_hash)
    expect(a.estimate.monthly_cents).toBe(3800)
  })

  it('a plan with unreleased images is planned and priced but carries the blocker', async () => {
    const plan = await planLocation(
      base,
      fakeDeps({ unreleasedImages: vi.fn(() => ['nodeworks/nivaro-hub-agent:0.2.8@sha256:00']) })
    )
    expect(plan.blockers[0]?.code).toBe('IMAGES_NOT_RELEASED')
  })
})
