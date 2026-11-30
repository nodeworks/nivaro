// Planning an AWS deploy location: validation, the AMI, the per-step engine ops, exposure, the
// estimate (never hashed) and the plan hash. Every AWS read is a fake dep: no live call.
import { describe, expect, it, vi } from 'vitest'
import { RDS_PG_FAMILY, RDS_PG_MAJOR } from '../../../services/hub/db/rds-ca.js'
import { detectHubAddress } from '../../../services/hub/location/hub-address.js'
import {
  isPlaceholderPin,
  LOCATION_AGENT_IMAGE,
  unreleasedLocationImages
} from '../../../services/hub/location/images.js'
import {
  isNitroType,
  type LocationInput,
  type LocationPlanDeps,
  LocationPlanError,
  PLAN_ENROL_HASH,
  planLocation,
  resolveStepRefs
} from '../../../services/hub/location/plan.js'

const ZONE = 7

// Existing subnets of VPC 11: 21/23 public in 1a, 22 public in 1b, 24 private in 1c,
// 25 public in a Local Zone.
const std = (resourceId: number, zone: string, pub = true) => ({
  resourceId,
  zone,
  zoneType: 'availability-zone',
  public: pub,
  cidr: `10.0.${resourceId}.0/24`
})
const SUBNETS: Record<
  number,
  {
    resourceId: number
    zone: string | null
    zoneType: string | null
    public: boolean
    cidr?: string | null
  }
> = {
  21: std(21, 'us-east-1a'),
  22: std(22, 'us-east-1b'),
  23: std(23, 'us-east-1a'),
  24: std(24, 'us-east-1c', false),
  25: { resourceId: 25, zone: 'us-east-1-bos-1a', zoneType: 'local-zone', public: true }
}

function fakeDeps(over: Partial<LocationPlanDeps> = {}): LocationPlanDeps {
  return {
    resolveAmi: vi.fn(async ({ arch }) => (arch === 'arm64' ? 'ami-0a1a1a1a' : 'ami-0b2b2b2b')),
    readZone: vi.fn(async (id: number) =>
      id === ZONE ? { connectionId: 1, domain: 'apps.example.com', private: false } : null
    ),
    readNetwork: vi.fn(async ({ subnetIds }) => ({
      // A Local Zone sorts first: the plan must skip it for a new network.
      zones: [
        { name: 'us-east-1-bos-1a', type: 'local-zone' },
        { name: 'us-east-1c', type: 'availability-zone' },
        { name: 'us-east-1a', type: 'availability-zone' },
        { name: 'us-east-1b', type: 'availability-zone' }
      ],
      subnets: subnetIds.flatMap((id: number) => (SUBNETS[id] ? [SUBNETS[id]] : [])),
      vpcCidr: '10.0.0.0/16'
    })),
    estimate: vi.fn(async () => ({
      monthly_cents: 4200,
      lines: [{ label: 'EC2 instance nvr-east', monthly_cents: 3000 }]
    })),
    keyTaken: vi.fn(async () => false),
    rdsCaReady: vi.fn(() => true),
    // The images.ts pins are placeholders until release; the release guard has its own tests.
    unreleasedImages: vi.fn(() => []),
    ...over
  }
}

const base: LocationInput = {
  key: 'east',
  name: 'East',
  connection_id: 1,
  region: 'us-east-1',
  network: { cidr: '10.40.0.0/16' },
  instance_type: 't3.medium',
  root_volume_gb: 40,
  key_name: null,
  zone_resource_id: ZONE,
  tls_mode: 'letsencrypt',
  acme_email: 'ops@example.com',
  hub_cidrs: ['203.0.113.7/32'],
  shared_database: null
}

const stepOf = (plan: Awaited<ReturnType<typeof planLocation>>, key: string) =>
  plan.steps.find((s) => s.key === key)
const types = (ops: Array<{ type?: string; action: string }>) =>
  ops.filter((o) => o.action === 'create').map((o) => o.type)

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(LocationPlanError)
    return (e as LocationPlanError).code
  }
  throw new Error('expected a refusal')
}

describe('planLocation', () => {
  it('letsencrypt plan with a new network has vpc, 2 subnets, gateway, 2 security groups, instance, elastic ip', async () => {
    const plan = await planLocation(base, fakeDeps())
    expect(plan.steps.map((s) => s.key)).toEqual([
      'network',
      'database',
      'machine',
      'wait',
      'pin',
      'enrol',
      'register'
    ])
    const net = stepOf(plan, 'network')!
    const made = types(net.ops)
    expect(made.filter((t) => t === 'aws.vpc')).toHaveLength(1)
    expect(made.filter((t) => t === 'aws.subnet')).toHaveLength(2)
    expect(made).toContain('aws.internet_gateway')
    expect(made).toContain('aws.route_table')
    expect(made.filter((t) => t === 'aws.security_group')).toHaveLength(2)
    // two public subnets in two different zones
    const subnets = net.ops.filter((o) => o.type === 'aws.subnet')
    expect(new Set(subnets.map((o) => o.fields?.availability_zone)).size).toBe(2)
    expect(subnets.every((o) => o.fields?.map_public_ip === true)).toBe(true)
    expect(subnets.map((o) => o.fields?.cidr)).toEqual(['10.40.0.0/24', '10.40.1.0/24'])
    // standard zones only (the Local Zone that sorts first is skipped)
    expect(subnets.map((o) => o.fields?.availability_zone)).toEqual(['us-east-1a', 'us-east-1b'])
    // every location has the RDS subnet group over its two subnets (Create app's own RDS uses it)
    const db = stepOf(plan, 'database')!
    expect(types(db.ops)).toEqual(['aws.rds_subnet_group'])
    expect(db.ops[0].fields?.subnets).toEqual([
      { fromStep: 'network', key: 'subnet_a' },
      { fromStep: 'network', key: 'subnet_b' }
    ])
    // the edge group is open to the world on 80/443, the agent group only to the Hub
    const edge = net.ops.find((o) => o.fields?.name === 'nvr-east-edge')!
    expect(edge.fields?.ingress).toEqual([
      { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' },
      { protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' }
    ])
    const agent = net.ops.find((o) => o.fields?.name === 'nvr-east-agent')!
    expect(agent.fields?.ingress).toEqual([
      { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '203.0.113.7/32' }
    ])
    const machine = stepOf(plan, 'machine')!
    expect(types(machine.ops)).toEqual(['aws.ec2_instance', 'aws.elastic_ip'])
    const box = machine.ops[0]
    expect(box.fields).toMatchObject({
      instance_type: 't3.medium',
      image_id: 'ami-0b2b2b2b',
      root_volume_gb: 40,
      subnet: { fromStep: 'network', key: 'subnet_a' }
    })
    expect(box.fields?.security_groups).toEqual([
      { fromStep: 'network', key: 'agent_sg' },
      { fromStep: 'network', key: 'edge_sg' }
    ])
    expect(String(box.fields?.user_data)).toContain(`HUB_AGENT_ENROL_HASH: "${PLAN_ENROL_HASH}"`)
    expect(machine.ops[1].fields?.instance).toEqual({ resourceId: -1 })
    expect(plan.exposure).toEqual(['edge 80/443 open to the world'])
    expect(plan.ami).toBe('ami-0b2b2b2b')
    expect(plan.plan_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.removes).toContain('EC2 instance nvr-east')
    expect(plan.removes.some((r) => /route 53|zone/i.test(r))).toBe(false)
  })

  it('load balancer plan adds certificate (*.domain + domain), target group, load balancer, listener', async () => {
    const plan = await planLocation(
      { ...base, tls_mode: 'load_balancer', acme_email: null },
      fakeDeps()
    )
    const edge = stepOf(plan, 'edge')!
    expect(plan.steps.map((s) => s.key).slice(0, 4)).toEqual([
      'network',
      'edge',
      'database',
      'machine'
    ])
    // the certificate is asked for with the network, so ACM validates it while the rest is made
    // (the edge step waits for ISSUED before its listener uses it)
    const net = stepOf(plan, 'network')!
    const cert = net.ops.find((o) => o.type === 'aws.acm_certificate')!
    expect(net.roles[net.ops.indexOf(cert)]).toBe('certificate')
    expect(cert.fields).toMatchObject({
      domain: '*.apps.example.com',
      alternative_names: ['apps.example.com'],
      zone: { resourceId: ZONE }
    })
    // the target group checks Traefik's ping, not / (a 404 on an unknown host)
    expect(edge.ops[0].fields?.health_check_path).toBe('/ping')
    expect(types(edge.ops)).toEqual([
      'aws.target_group',
      'aws.load_balancer',
      'aws.listener',
      'aws.listener',
      'aws.security_group'
    ])
    expect(edge.ops[1].fields?.subnets).toEqual([
      { fromStep: 'network', key: 'subnet_a' },
      { fromStep: 'network', key: 'subnet_b' }
    ])
    expect(edge.ops[2].fields).toMatchObject({
      port: 443,
      protocol: 'HTTPS',
      certificate: { fromStep: 'network', key: 'certificate' },
      target_group: { resourceId: -1 },
      load_balancer: { resourceId: -2 }
    })
    expect(edge.ops[3].fields).toMatchObject({ port: 80, default_action: 'redirect_https' })
    // the box's edge group takes port 80 from the load balancer's group only
    expect(edge.ops[4].fields?.ingress).toEqual([
      {
        protocol: 'tcp',
        from_port: 80,
        to_port: 80,
        source_group: { fromStep: 'network', key: 'lb_sg', as: 'external_id' }
      }
    ])
    // the load balancer's group is the one open to the world
    const lbSg = stepOf(plan, 'network')!.ops.find((o) => o.fields?.name === 'nvr-east-lb')!
    expect(lbSg.fields?.ingress).toHaveLength(2)
    // the machine step registers the instance in the target group
    const machine = stepOf(plan, 'machine')!
    const reg = machine.ops.find((o) => o.action === 'update')!
    expect(reg.resourceId).toEqual({ fromStep: 'edge', key: 'target_group' })
    expect(reg.fields).toEqual({ targets: [{ resourceId: -1 }] })
    expect(machine.ops[0].fields?.security_groups).toContainEqual({
      fromStep: 'edge',
      key: 'edge_sg'
    })
    expect(plan.exposure).toEqual(['load balancer 80/443 open to the world'])
    // Traefik trusts the load balancer's forwarded headers from the load balancer's own subnets
    // (the two the plan makes), never the whole VPC
    const ud = String(machine.ops[0].fields?.user_data)
    expect(ud).toContain(
      '--entrypoints.web.forwardedHeaders.trustedIPs=10.40.0.0/24,10.40.1.0/24\n'
    )
    expect(ud).not.toContain('trustedIPs=10.40.0.0/16')
    expect(edge.ops[1].fields?.subnets).toEqual([
      { fromStep: 'network', key: 'subnet_a' },
      { fromStep: 'network', key: 'subnet_b' }
    ])
    expect(net.ops.filter((o) => o.type === 'aws.subnet').map((o) => o.fields?.cidr)).toEqual([
      '10.40.0.0/24',
      '10.40.1.0/24'
    ])
  })

  it('load balancer mode on an existing VPC trusts the load balancer’s subnets only; unknown → BAD_INPUT', async () => {
    const lb: LocationInput = {
      ...base,
      tls_mode: 'load_balancer',
      acme_email: null,
      // 23 shares 21's zone: the load balancer takes 21 and 22, so only those are trusted
      network: { vpc_id: 11, subnet_ids: [21, 23, 22] }
    }
    const plan = await planLocation(lb, fakeDeps())
    const ud = String(stepOf(plan, 'machine')!.ops[0].fields?.user_data)
    expect(ud).toContain('forwardedHeaders.trustedIPs=10.0.21.0/24,10.0.22.0/24\n')
    expect(ud).not.toContain('10.0.23.0/24')
    expect(ud).not.toContain('10.0.0.0/16')
    const lbOp = stepOf(plan, 'edge')!.ops.find((o) => o.type === 'aws.load_balancer')!
    expect(lbOp.fields?.subnets).toEqual([{ resourceId: 21 }, { resourceId: 22 }])
    // a load balancer subnet whose range the Hub does not know yet is refused, not guessed
    const unknown = fakeDeps()
    const read = unknown.readNetwork
    unknown.readNetwork = vi.fn(async (a) => {
      const r = await read(a)
      return { ...r, vpcCidr: null, subnets: r.subnets.map((x) => ({ ...x, cidr: null })) }
    })
    expect(await refusal(planLocation(lb, unknown))).toBe('BAD_INPUT')
    // letsencrypt mode needs no subnet range and trusts no forwarded headers
    const le = await planLocation(
      { ...lb, tls_mode: 'letsencrypt', acme_email: 'ops@example.com' },
      unknown
    )
    expect(String(stepOf(le, 'machine')!.ops[0].fields?.user_data)).not.toContain(
      'forwardedHeaders'
    )
  })

  it('a network overlapping Docker’s own address range is refused → ADDRESS_POOL_OVERLAP', async () => {
    // a new network inside the range, in either mode
    for (const tls of [
      { tls_mode: 'letsencrypt' as const, acme_email: 'ops@example.com' },
      { tls_mode: 'load_balancer' as const, acme_email: null }
    ]) {
      const d = fakeDeps()
      expect(
        await refusal(planLocation({ ...base, ...tls, network: { cidr: '100.64.0.0/16' } }, d))
      ).toBe('ADDRESS_POOL_OVERLAP')
      expect(d.resolveAmi).not.toHaveBeenCalled()
    }
    // inside the bridge half of it too
    expect(
      await refusal(planLocation({ ...base, network: { cidr: '100.65.16.0/20' } }, fakeDeps()))
    ).toBe('ADDRESS_POOL_OVERLAP')
    const lb = {
      ...base,
      tls_mode: 'load_balancer' as const,
      acme_email: null,
      network: { vpc_id: 11, subnet_ids: [21, 22] }
    }
    // an existing VPC whose block overlaps it
    const wideVpc = fakeDeps()
    const r1 = wideVpc.readNetwork
    wideVpc.readNetwork = vi.fn(async (a) => ({ ...(await r1(a)), vpcCidr: '100.64.0.0/10' }))
    expect(await refusal(planLocation(lb, wideVpc))).toBe('ADDRESS_POOL_OVERLAP')
    // a trusted load balancer subnet in a secondary block inside it
    const secondary = fakeDeps()
    const r2 = secondary.readNetwork
    secondary.readNetwork = vi.fn(async (a) => {
      const r = await r2(a)
      return {
        ...r,
        subnets: r.subnets.map((x) => (x.resourceId === 22 ? { ...x, cidr: '100.65.200.0/24' } : x))
      }
    })
    const err = await planLocation(lb, secondary).catch((e) => e as LocationPlanError)
    expect((err as LocationPlanError).code).toBe('ADDRESS_POOL_OVERLAP')
    expect((err as LocationPlanError).message).toContain('100.65.200.0/24')
    // next to it is fine
    const beside = await planLocation({ ...base, network: { cidr: '100.66.0.0/16' } }, fakeDeps())
    expect(beside.plan_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('one subnet with load balancer → LB_NEEDS_TWO_ZONES', async () => {
    const input: LocationInput = {
      ...base,
      tls_mode: 'load_balancer',
      network: { vpc_id: 11, subnet_ids: [21] }
    }
    expect(await refusal(planLocation(input, fakeDeps()))).toBe('LB_NEEDS_TWO_ZONES')
    // two subnets in the same zone is still one zone
    expect(
      await refusal(
        planLocation({ ...input, network: { vpc_id: 11, subnet_ids: [21, 23] } }, fakeDeps())
      )
    ).toBe('LB_NEEDS_TWO_ZONES')
    // every location needs two zones, whatever the TLS mode and with or without a database
    expect(
      await refusal(
        planLocation({ ...base, network: { vpc_id: 11, subnet_ids: [21] } }, fakeDeps())
      )
    ).toBe('LB_NEEDS_TWO_ZONES')
    expect(
      await refusal(
        planLocation(
          {
            ...base,
            network: { vpc_id: 11, subnet_ids: [21] },
            shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
          },
          fakeDeps()
        )
      )
    ).toBe('LB_NEEDS_TWO_ZONES')
    // two zones pass, and an existing network makes no network parts (only the location's groups
    // and, in load balancer mode, its certificate)
    const ok = await planLocation(
      { ...input, network: { vpc_id: 11, subnet_ids: [21, 22] } },
      fakeDeps()
    )
    expect(types(stepOf(ok, 'network')!.ops)).toEqual([
      'aws.security_group',
      'aws.security_group',
      'aws.acm_certificate'
    ])
    expect(stepOf(ok, 'network')!.ops[0].fields?.vpc).toEqual({ resourceId: 11 })
    // a load balancer and the subnet group take one subnet per zone; the box the first picked
    const three = await planLocation(
      { ...input, network: { vpc_id: 11, subnet_ids: [21, 23, 22] } },
      fakeDeps()
    )
    const lb = stepOf(three, 'edge')!.ops.find((o) => o.type === 'aws.load_balancer')!
    expect(lb.fields?.subnets).toEqual([{ resourceId: 21 }, { resourceId: 22 }])
    expect(stepOf(three, 'database')!.ops[0].fields?.subnets).toEqual([
      { resourceId: 21 },
      { resourceId: 22 }
    ])
    expect(stepOf(three, 'machine')!.ops[0].fields?.subnet).toEqual({ resourceId: 21 })
  })

  it('a picked subnet that is not public, or not in a standard zone → BAD_INPUT', async () => {
    const at = (subnet_ids: number[]) =>
      planLocation({ ...base, network: { vpc_id: 11, subnet_ids } }, fakeDeps())
    expect(await refusal(at([21, 24]))).toBe('BAD_INPUT')
    expect(await refusal(at([21, 25]))).toBe('BAD_INPUT')
    expect(await refusal(at([21, 99]))).toBe('BAD_INPUT')
    await expect(at([21, 22])).resolves.toBeTruthy()
  })

  it('shared database adds rds subnet group + rds instance in the database step', async () => {
    const plan = await planLocation(
      {
        ...base,
        shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
      },
      fakeDeps()
    )
    expect(plan.steps.map((s) => s.key).slice(0, 3)).toEqual(['network', 'database', 'machine'])
    const db = stepOf(plan, 'database')!
    expect(types(db.ops)).toEqual([
      'aws.rds_subnet_group',
      'aws.security_group',
      'aws.rds_parameter_group',
      'aws.rds_instance'
    ])
    // Server-side TLS: rds.force_ssl on, in the family of the Postgres major the instance pins.
    expect(db.ops[2].fields).toEqual({
      region: 'us-east-1',
      name: 'nvr-east-db-tls',
      family: RDS_PG_FAMILY,
      description: 'Nivaro Hub: TLS connections only',
      parameters: [{ name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }]
    })
    expect(db.ops[1].fields?.ingress).toEqual([
      {
        protocol: 'tcp',
        from_port: 5432,
        to_port: 5432,
        source_group: { fromStep: 'network', key: 'agent_sg', as: 'external_id' }
      },
      { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '203.0.113.7/32' }
    ])
    expect(db.ops[3].fields).toMatchObject({
      engine: 'postgres',
      engine_version: RDS_PG_MAJOR,
      instance_class: 'db.t4g.micro',
      allocated_storage_gb: 20,
      subnet_group: { resourceId: -1 },
      security_groups: [{ resourceId: -2 }],
      parameter_group: { resourceId: -3 },
      publicly_accessible: true,
      master_password: { runSecret: 'db_master_password' }
    })
    expect(plan.removes).toContain('RDS instance nvr-east-db')
    expect(plan.removes).toContain('RDS parameter group nvr-east-db-tls')
  })

  it('a shared database needs the RDS certificate bundle (RDS_CA_MISSING)', async () => {
    const deps = fakeDeps({ rdsCaReady: vi.fn(() => false) })
    const sharedDb = { engine: 'postgres' as const, instance_class: 'db.t4g.micro', storage_gb: 20 }
    let message = ''
    try {
      await planLocation({ ...base, shared_database: sharedDb }, deps)
    } catch (e) {
      expect(e).toBeInstanceOf(LocationPlanError)
      expect((e as LocationPlanError).code).toBe('RDS_CA_MISSING')
      message = (e as Error).message
    }
    expect(message).toMatch(/HUB_RDS_CA_FILE/)
    expect(deps.readNetwork).not.toHaveBeenCalled()
    // A location without a shared database does not need it.
    await expect(planLocation(base, deps)).resolves.toBeTruthy()
  })

  it("the shared database is reachable from the Hub's address only", async () => {
    const plan = await planLocation(
      {
        ...base,
        hub_cidrs: ['198.51.100.4/32', '203.0.113.9/32'],
        shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
      },
      fakeDeps()
    )
    const sg = stepOf(plan, 'database')!.ops[1]
    expect(sg.fields?.ingress).toEqual([
      {
        protocol: 'tcp',
        from_port: 5432,
        to_port: 5432,
        source_group: { fromStep: 'network', key: 'agent_sg', as: 'external_id' }
      },
      { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '198.51.100.4/32' },
      { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '203.0.113.9/32' }
    ])
    expect(plan.exposure).toContain("database port open to the Hub's address")
  })

  it('a shared database with the agent port open to the world → DB_NEEDS_HUB_ADDRESS', async () => {
    const deps = fakeDeps()
    expect(
      await refusal(
        planLocation(
          {
            ...base,
            hub_cidrs: ['0.0.0.0/0'],
            shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
          },
          deps
        )
      )
    ).toBe('DB_NEEDS_HUB_ADDRESS')
    // refused while validating: nothing was looked up, no step built
    expect(deps.resolveAmi).not.toHaveBeenCalled()
    expect(deps.readNetwork).not.toHaveBeenCalled()
    // no shared database: the agent port alone may stay open
    await expect(
      planLocation({ ...base, hub_cidrs: ['0.0.0.0/0'] }, fakeDeps())
    ).resolves.toBeTruthy()
  })

  describe('a Neon shared database', () => {
    const neonDb = {
      engine: 'postgres' as const,
      provider: 'neon' as const,
      connection_id: 9,
      pg_version: ''
    }
    const neonDeps = (over: Partial<LocationPlanDeps> = {}) =>
      fakeDeps({
        readNeonConnection: vi.fn(async (id: number) =>
          id === 9 ? { id: 9, name: 'Neon' } : null
        ),
        ...over
      })

    it('adds a neon_database step: one Neon project on the Neon connection, in the matching region', async () => {
      const plan = await planLocation({ ...base, shared_database: neonDb }, neonDeps())
      expect(plan.steps.map((s) => s.key)).toEqual([
        'network',
        'database',
        'neon_database',
        'machine',
        'wait',
        'pin',
        'enrol',
        'register'
      ])
      const step = stepOf(plan, 'neon_database')
      expect(step?.connection_id).toBe(9)
      expect(step?.region).toBe('aws-us-east-1')
      expect(step?.roles).toEqual(['neon_project'])
      expect(step?.ops).toEqual([
        {
          action: 'create',
          type: 'neon.project',
          fields: { name: 'nvr-east-db', region: 'aws-us-east-1', pgVersion: '17' }
        }
      ])
      // No RDS server, its group or its parameters: only the subnet group every location has.
      expect(types(stepOf(plan, 'database')?.ops ?? [])).toEqual(['aws.rds_subnet_group'])
      expect(plan.input.shared_database).toEqual({ ...neonDb, pg_version: '17' })
      expect(plan.exposure).toContain('Neon database reachable over the internet (password + TLS)')
      expect(plan.exposure).not.toContain("database port open to the Hub's address")
      expect(plan.removes).toContain('Neon project nvr-east-db')
    })

    it('needs no RDS bundle and no Hub-address rule', async () => {
      const plan = await planLocation(
        { ...base, hub_cidrs: ['0.0.0.0/0'], shared_database: neonDb },
        neonDeps({ rdsCaReady: vi.fn(() => false) })
      )
      expect(stepOf(plan, 'neon_database')).toBeDefined()
    })

    it('prices each step on its own connection and region', async () => {
      const estimate = vi.fn(async (_ops: unknown[], at: { connectionId: number }) =>
        at.connectionId === 9
          ? {
              monthly_cents: 1900,
              lines: [{ label: 'neon.project nvr-east-db', monthly_cents: 1900 }]
            }
          : { monthly_cents: 1000, lines: [{ label: 'aws part', monthly_cents: 1000 }] }
      )
      const plan = await planLocation({ ...base, shared_database: neonDb }, neonDeps({ estimate }))
      expect(estimate.mock.calls.map((c) => c[1])).toEqual([
        { connectionId: 1, region: 'us-east-1' },
        { connectionId: 9, region: 'aws-us-east-1' },
        { connectionId: 1, region: 'us-east-1' }
      ])
      expect(plan.estimate.monthly_cents).toBe(2 * 1000 + 1900)
      expect(plan.estimate.lines.map((l) => l.label)).toContain('neon.project nvr-east-db')
    })

    it('a region Neon does not serve → NEON_REGION_UNAVAILABLE', async () => {
      expect(
        await refusal(
          planLocation({ ...base, region: 'ca-central-1', shared_database: neonDb }, neonDeps())
        )
      ).toBe('NEON_REGION_UNAVAILABLE')
    })

    it('a connection that is not a usable Neon one → NEON_CONNECTION_UNUSABLE', async () => {
      expect(
        await refusal(
          planLocation({ ...base, shared_database: { ...neonDb, connection_id: 4 } }, neonDeps())
        )
      ).toBe('NEON_CONNECTION_UNUSABLE')
    })

    it('refuses a bad connection id or Postgres version → BAD_INPUT', async () => {
      for (const bad of [
        { ...neonDb, connection_id: 0 },
        { ...neonDb, pg_version: '12' }
      ])
        expect(await refusal(planLocation({ ...base, shared_database: bad }, neonDeps()))).toBe(
          'BAD_INPUT'
        )
    })

    it('an RDS plan hashes as before (no provider in its input)', async () => {
      const rds = { engine: 'postgres' as const, instance_class: 'db.t4g.micro', storage_gb: 20 }
      const a = await planLocation({ ...base, shared_database: rds }, fakeDeps())
      const b = await planLocation(
        { ...base, shared_database: { ...rds, provider: 'rds' } },
        fakeDeps()
      )
      expect(a.input.shared_database).toEqual(rds)
      expect(b.plan_hash).toBe(a.plan_hash)
      expect(a.steps.some((s) => s.connection_id != null)).toBe(false)
    })
  })

  it('no shared database → no database exposure line', async () => {
    const plan = await planLocation(base, fakeDeps())
    expect(plan.exposure.join()).not.toMatch(/database/)
  })

  it('hub_cidrs 0.0.0.0/0 → agent port exposure listed', async () => {
    const plan = await planLocation({ ...base, hub_cidrs: ['0.0.0.0/0'] }, fakeDeps())
    expect(plan.exposure).toEqual(['edge 80/443 open to the world', 'agent port open to the world'])
  })

  it('estimate change does not change plan_hash', async () => {
    const a = await planLocation(base, fakeDeps())
    const b = await planLocation(
      base,
      fakeDeps({ estimate: vi.fn(async () => ({ monthly_cents: 99_999, lines: [] })) })
    )
    expect(b.estimate.monthly_cents).toBe(99_999)
    expect(a.estimate.monthly_cents).toBe(4200)
    expect(b.plan_hash).toBe(a.plan_hash)
  })

  it('newer AMI changes plan_hash', async () => {
    const a = await planLocation(base, fakeDeps())
    const b = await planLocation(base, fakeDeps({ resolveAmi: vi.fn(async () => 'ami-0c3c3c3c') }))
    expect(b.ami).toBe('ami-0c3c3c3c')
    expect(b.plan_hash).not.toBe(a.plan_hash)
  })

  it('arm64 instance type resolves the arm64 AMI', async () => {
    const deps = fakeDeps()
    const plan = await planLocation({ ...base, instance_type: 't4g.medium' }, deps)
    expect(deps.resolveAmi).toHaveBeenCalledWith({
      connectionId: 1,
      region: 'us-east-1',
      arch: 'arm64'
    })
    expect(plan.ami).toBe('ami-0a1a1a1a')
    for (const t of ['m7gd.large', 'c7gn.xlarge', 'a1.large']) {
      const d = fakeDeps()
      await planLocation({ ...base, instance_type: t }, d)
      expect(d.resolveAmi).toHaveBeenCalledWith(expect.objectContaining({ arch: 'arm64' }))
    }
    for (const t of ['t3.medium', 'g5.xlarge', 'g4dn.xlarge']) {
      const d = fakeDeps()
      await planLocation({ ...base, instance_type: t }, d)
      expect(d.resolveAmi).toHaveBeenCalledWith(expect.objectContaining({ arch: 'x86_64' }))
    }
  })

  it('refuses bad input with its code', async () => {
    expect(await refusal(planLocation({ ...base, instance_type: 'big' }, fakeDeps()))).toBe(
      'BAD_INSTANCE_TYPE'
    )
    expect(await refusal(planLocation({ ...base, hub_cidrs: ['203.0.113.7'] }, fakeDeps()))).toBe(
      'BAD_CIDR'
    )
    expect(await refusal(planLocation({ ...base, hub_cidrs: [] }, fakeDeps()))).toBe('BAD_CIDR')
    expect(
      await refusal(planLocation({ ...base, network: { cidr: '10.40.0.0/8' } }, fakeDeps()))
    ).toBe('BAD_CIDR')
    expect(await refusal(planLocation({ ...base, zone_resource_id: 99 }, fakeDeps()))).toBe(
      'ZONE_NOT_MANAGED'
    )
    expect(
      await refusal(
        planLocation(
          base,
          fakeDeps({
            readZone: vi.fn(async () => ({
              connectionId: 2,
              domain: 'x.example.com',
              private: false
            }))
          })
        )
      )
    ).toBe('ZONE_NOT_MANAGED')
    expect(await refusal(planLocation(base, fakeDeps({ keyTaken: vi.fn(async () => true) })))).toBe(
      'KEY_TAKEN'
    )
    expect(await refusal(planLocation({ ...base, key: 'east--1' }, fakeDeps()))).toBe('BAD_INPUT')
    expect(await refusal(planLocation({ ...base, agent_version: '0.1.0' }, fakeDeps()))).toBe(
      'AGENT_VERSION_UNKNOWN'
    )
  })

  it('a removed location’s key is refused with its own words', async () => {
    const err = await planLocation(
      base,
      fakeDeps({ keyTaken: vi.fn(async () => 'removed' as const) })
    ).catch((e) => e as LocationPlanError)
    expect(err).toBeInstanceOf(LocationPlanError)
    expect((err as LocationPlanError).code).toBe('KEY_TAKEN')
    expect((err as LocationPlanError).message).toMatch(/used by a removed location/)
    const live = await planLocation(base, fakeDeps({ keyTaken: vi.fn(async () => true) })).catch(
      (e) => e as LocationPlanError
    )
    expect((live as LocationPlanError).message).not.toMatch(/removed/)
  })

  it('refuses older Xen instance families (the console read needs Nitro) → INSTANCE_NOT_NITRO', async () => {
    for (const t of ['t2.medium', 'm4.large', 'c4.xlarge', 'r4.large', 'i3.large', 'x1e.xlarge']) {
      expect(isNitroType(t), t).toBe(false)
      const d = fakeDeps()
      expect(await refusal(planLocation({ ...base, instance_type: t }, d)), t).toBe(
        'INSTANCE_NOT_NITRO'
      )
      // refused before any AWS read
      expect(d.resolveAmi).not.toHaveBeenCalled()
    }
    for (const t of [
      't3.medium',
      't3a.small',
      't4g.medium',
      'm5.large',
      'm7g.large',
      'i3en.large',
      'c6i.xlarge'
    ])
      expect(isNitroType(t), t).toBe(true)
  })

  it('plans and prices while a pin it uses is a placeholder, with IMAGES_NOT_RELEASED as a blocker', async () => {
    const d = fakeDeps({ unreleasedImages: vi.fn((refs: readonly string[]) => [refs[0]]) })
    const plan = await planLocation(base, d)
    // the estimate is there, so a person sees what the location would cost
    expect(plan.estimate).toBeTruthy()
    expect(d.estimate).toHaveBeenCalled()
    expect(plan.blockers.map((b) => b.code)).toEqual(['IMAGES_NOT_RELEASED'])
    // names the image without its digest
    expect(plan.blockers[0].message).toContain(LOCATION_AGENT_IMAGE.split('@')[0])
    expect(plan.blockers[0].message).not.toContain('sha256:')
    // asked about every image the box runs or offers apps
    const refs = (d.unreleasedImages as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[]
    expect(refs).toHaveLength(4)
    expect(refs[0]).toBe(LOCATION_AGENT_IMAGE)
    // a blocker never enters the hash: the same plan once the release sets the digests
    const released = await planLocation(base, fakeDeps({ unreleasedImages: vi.fn(() => []) }))
    expect(released.blockers).toEqual([])
    expect(released.plan_hash).toBe(plan.plan_hash)
  })

  it('the default release guard follows images.ts exactly', async () => {
    // Today's pins are placeholders and refuse; once the release sets them this still holds.
    const d = fakeDeps()
    delete d.unreleasedImages
    const pending = unreleasedLocationImages()
    const plan = await planLocation(base, d)
    expect(plan.blockers.map((b) => b.code)).toEqual(pending.length ? ['IMAGES_NOT_RELEASED'] : [])
    // The marker matches the digest exactly: another digest of the same tag is not a placeholder.
    expect(isPlaceholderPin(LOCATION_AGENT_IMAGE)).toBe(pending.includes(LOCATION_AGENT_IMAGE))
    const other = LOCATION_AGENT_IMAGE.replace(/@sha256:[0-9a-f]{64}$/, `@sha256:${'c'.repeat(64)}`)
    expect(isPlaceholderPin(other)).toBe(false)
    expect(unreleasedLocationImages([other])).toEqual([])
  })

  it('the same input plans the same hash (a re-plan at start matches)', async () => {
    const a = await planLocation(base, fakeDeps())
    const b = await planLocation({ ...base }, fakeDeps())
    expect(b.plan_hash).toBe(a.plan_hash)
    const c = await planLocation({ ...base, root_volume_gb: 60 }, fakeDeps())
    expect(c.plan_hash).not.toBe(a.plan_hash)
  })
})

describe('resolveStepRefs', () => {
  it('swaps step refs, provider ids, run secrets and the enrol hash; keeps in-change refs', async () => {
    const plan = await planLocation(
      {
        ...base,
        tls_mode: 'load_balancer',
        acme_email: null,
        shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
      },
      fakeDeps()
    )
    const values = {
      resources: {
        vpc: 1,
        subnet_a: 2,
        subnet_b: 3,
        internet_gateway: 4,
        route_table: 5,
        agent_sg: 6,
        lb_sg: 7,
        certificate: 8,
        target_group: 9,
        edge_sg: 12
      },
      externalIds: { lb_sg: 'sg-0lb', agent_sg: 'sg-0agent' },
      secrets: { db_master_password: 'pw-from-run' },
      enrolHash: 'e'.repeat(64)
    }
    const edge = resolveStepRefs(stepOf(plan, 'edge')!.ops, values)
    expect(edge[1].fields?.subnets).toEqual([{ resourceId: 2 }, { resourceId: 3 }])
    expect(edge[2].fields?.certificate).toEqual({ resourceId: 8 })
    expect(edge[2].fields?.target_group).toEqual({ resourceId: -1 })
    expect((edge[4].fields?.ingress as Array<{ source_group: string }>)[0].source_group).toBe(
      'sg-0lb'
    )
    const db = resolveStepRefs(stepOf(plan, 'database')!.ops, values)
    expect(db[3].fields?.master_password).toBe('pw-from-run')
    expect((db[1].fields?.ingress as Array<{ source_group: string }>)[0].source_group).toBe(
      'sg-0agent'
    )
    const machine = resolveStepRefs(stepOf(plan, 'machine')!.ops, values)
    expect(machine[0].fields?.security_groups).toEqual([{ resourceId: 6 }, { resourceId: 12 }])
    expect(machine.find((o) => o.action === 'update')?.resourceId).toBe(9)
    const ud = String(machine[0].fields?.user_data)
    expect(ud).toContain(`HUB_AGENT_ENROL_HASH: "${'e'.repeat(64)}"`)
    expect(ud).not.toContain(PLAN_ENROL_HASH)
    // the plan itself is untouched
    expect(String(stepOf(plan, 'machine')!.ops[0].fields?.user_data)).toContain(PLAN_ENROL_HASH)
  })

  it('refuses a ref the earlier steps did not make, and a box without its enrol hash', async () => {
    const plan = await planLocation(base, fakeDeps())
    const machine = stepOf(plan, 'machine')!.ops
    expect(() =>
      resolveStepRefs(machine, { resources: { subnet_a: 2 }, enrolHash: 'e'.repeat(64) })
    ).toThrow(/agent_sg/)
    expect(() =>
      resolveStepRefs(machine, { resources: { subnet_a: 2, agent_sg: 6, edge_sg: 7 } })
    ).toThrow(/enrol hash/)
  })

  it('every cross-step ref names a role an earlier step makes', async () => {
    const plan = await planLocation(
      {
        ...base,
        tls_mode: 'load_balancer',
        acme_email: null,
        shared_database: { engine: 'postgres', instance_class: 'db.t4g.micro', storage_gb: 20 }
      },
      fakeDeps()
    )
    const made = new Map<string, string>()
    const seen: Array<{ step: string; ref: { fromStep: string; key: string } }> = []
    const walk = (step: string, v: unknown) => {
      if (Array.isArray(v)) for (const x of v) walk(step, x)
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>
        if (typeof o.fromStep === 'string') seen.push({ step, ref: o as never })
        else for (const x of Object.values(o)) walk(step, x)
      }
    }
    for (const s of plan.steps) {
      for (const op of s.ops) walk(s.key, { r: op.resourceId, f: op.fields })
      s.roles.forEach((r) => {
        if (r) made.set(r, s.key)
      })
    }
    expect(seen.length).toBeGreaterThan(0)
    const order = plan.steps.map((s) => s.key)
    for (const { step, ref } of seen) {
      expect(made.get(ref.key)).toBe(ref.fromStep)
      expect(order.indexOf(ref.fromStep as never)).toBeLessThan(order.indexOf(step as never))
    }
  })
})

describe('detectHubAddress', () => {
  const answer = (body: string, status = 200) =>
    vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch

  it('detectHubAddress parses checkip text and refuses non-IPv4', async () => {
    const f = answer('198.51.100.23\n')
    expect(await detectHubAddress(f as never)).toBe('198.51.100.23/32')
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      'https://checkip.amazonaws.com'
    )
    expect(await detectHubAddress(answer('2001:db8::1') as never)).toBeNull()
    expect(await detectHubAddress(answer('999.1.1.1') as never)).toBeNull()
    expect(await detectHubAddress(answer('<html>hello</html>') as never)).toBeNull()
    expect(await detectHubAddress(answer('198.51.100.23', 503) as never)).toBeNull()
    const broken = vi.fn(async () => {
      throw new Error('offline')
    })
    expect(await detectHubAddress(broken as never)).toBeNull()
  })
})
