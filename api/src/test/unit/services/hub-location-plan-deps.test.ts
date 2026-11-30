import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: the plan's default network read (plan-deps.ts readNetwork) over
// real SQLite resource rows and recorded AWS answers — zones with their EC2 zone type, and per
// picked subnet its zone, zone type and whether its route table reaches an internet gateway.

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

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const store = await import('../../../services/hub/providers/store.js')
const { defaultLocationPlanDeps } = await import('../../../services/hub/location/plan-deps.js')
const H = await import('./hub-aws-harness.js')

const ADMIN = { id: '0a1b2c3d-0000-4000-8000-0000000000a1', isAdmin: true, via: 'session' as const }
const CONN = 7

let vpc: number
let pub: number
let local: number

const subnet = (ext: string, zone: string, cidr: string) =>
  store.insertResource({
    connection_id: CONN,
    provider: 'aws',
    type: 'aws.subnet',
    external_id: ext,
    name: ext,
    scope: 'shared',
    refs: [{ field: 'vpc', resourceId: vpc }],
    observed: {
      type: 'aws.subnet',
      externalId: ext,
      name: ext,
      fields: { availability_zone: zone, cidr },
      tags: {}
    } as never
  })

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of ['582_hub_providers', '587_hub_location_builds'])
    await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  vpc = (
    await store.insertResource({
      connection_id: CONN,
      provider: 'aws',
      type: 'aws.vpc',
      external_id: 'vpc-0aaa1111',
      name: 'core',
      scope: 'shared',
      observed: {
        type: 'aws.vpc',
        externalId: 'vpc-0aaa1111',
        name: 'core',
        fields: { cidr: '10.0.0.0/16' },
        tags: {}
      } as never
    })
  ).id
  // subnet-0fff6666 has its own public route table in the recorded answer; the other one falls
  // back to the VPC's main table, which has none.
  pub = (await subnet('subnet-0fff6666', 'us-east-1a', '10.0.1.0/24')).id
  local = (await subnet('subnet-0bos0001', 'us-east-1-bos-1a', '10.0.9.0/24')).id
})

afterAll(async () => {
  await db.destroy()
})

describe('default readNetwork', () => {
  it('answers zones with their type and each picked subnet with zone, zone type and public', async () => {
    const h = H.harness({
      'ec2:DescribeAvailabilityZones': 'ec2-describe-availability-zones.xml',
      'ec2:DescribeRouteTables': 'ec2-describe-route-tables.xml'
    })
    const deps = defaultLocationPlanDeps(ADMIN, { ctxFor: async () => h.ctx })
    const out = await deps.readNetwork({
      connectionId: CONN,
      region: 'us-east-1',
      vpcId: vpc,
      subnetIds: [pub, local]
    })
    // Only zones that are up (us-east-1c is impaired); the plan keeps the standard ones.
    expect(out.zones).toEqual([
      { name: 'us-east-1-bos-1a', type: 'local-zone' },
      { name: 'us-east-1a', type: 'availability-zone' },
      { name: 'us-east-1b', type: 'availability-zone' }
    ])
    expect(out.subnets).toEqual([
      {
        resourceId: pub,
        zone: 'us-east-1a',
        zoneType: 'availability-zone',
        public: true,
        cidr: '10.0.1.0/24'
      },
      {
        resourceId: local,
        zone: 'us-east-1-bos-1a',
        zoneType: 'local-zone',
        public: false,
        cidr: '10.0.9.0/24'
      }
    ])
    expect(h.of('DescribeRouteTables')[0].params['Filter.1.Value.1']).toBe('vpc-0aaa1111')
    // the VPC's block, for load balancer mode's trusted forwarded headers
    expect(out.vpcCidr).toBe('10.0.0.0/16')
  })

  it('a subnet without its own table takes the main table, and a new network reads zones only', async () => {
    const h = H.harness({
      'ec2:DescribeAvailabilityZones': 'ec2-describe-availability-zones.xml',
      'ec2:DescribeRouteTables': {
        body: '<DescribeRouteTablesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><routeTableSet><item><routeSet><item><destinationCidrBlock>0.0.0.0/0</destinationCidrBlock><gatewayId>igw-01</gatewayId><state>active</state></item></routeSet><associationSet><item><main>true</main></item></associationSet></item></routeTableSet></DescribeRouteTablesResponse>'
      }
    })
    const deps = defaultLocationPlanDeps(ADMIN, { ctxFor: async () => h.ctx })
    const out = await deps.readNetwork({
      connectionId: CONN,
      region: 'us-east-1',
      vpcId: vpc,
      subnetIds: [local]
    })
    expect(out.subnets).toEqual([
      {
        resourceId: local,
        zone: 'us-east-1-bos-1a',
        zoneType: 'local-zone',
        public: true,
        cidr: '10.0.9.0/24'
      }
    ])
    const fresh = H.harness({
      'ec2:DescribeAvailabilityZones': 'ec2-describe-availability-zones.xml'
    })
    const none = await defaultLocationPlanDeps(ADMIN, {
      ctxFor: async () => fresh.ctx
    }).readNetwork({ connectionId: CONN, region: 'us-east-1', vpcId: null, subnetIds: [] })
    expect(none.subnets).toEqual([])
    expect(none.zones.map((z) => z.name)).toEqual(['us-east-1-bos-1a', 'us-east-1a', 'us-east-1b'])
    expect(fresh.of('DescribeRouteTables')).toHaveLength(0)
  })
})
