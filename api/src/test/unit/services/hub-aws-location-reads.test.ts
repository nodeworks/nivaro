import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fixture } from './hub-aws-harness.js'

// Hub AWS deploy location, Task 6: the reads a location build makes (latest AL2023 image from
// SSM, the agent fingerprint and the console tail from GetConsoleOutput), the root volume size on
// aws.ec2_instance, the SSM host in the connection's allowed hosts, and an ACM certificate's
// status (DescribeCertificate). Recorded AWS answers only.

vi.mock('../../../services/hub/providers/pricing/cache.js', () => ({
  PRICE_CACHE_MS: 7 * 24 * 3600 * 1000,
  readCachedPrice: vi.fn(async () => null),
  writeCachedPrice: vi.fn(async () => undefined)
}))

const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { awsConnection } = await import('../../../services/hub/providers/aws/client.js')
const registry = await import('../../../services/hub/providers/registry.js')
const reads = await import('../../../services/hub/providers/aws/reads.js')
const { ec2Estimate } = await import('../../../services/hub/providers/aws/pricing.js')
const H = await import('./hub-aws-harness.js')

registry.resetProvidersForTest()
registry.registerProvider(awsProvider)

const FP = `sha256:${'ab12cd34'.repeat(8)}`
const consoleOf = (text: string) =>
  `<GetConsoleOutputResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId><instanceId>i-1</instanceId><timestamp>2026-11-29T12:00:00.000Z</timestamp><output>${Buffer.from(text).toString('base64')}</output></GetConsoleOutputResponse>`

beforeEach(() => vi.clearAllMocks())

describe('latest AL2023 image', () => {
  it('resolves the AL2023 AMI for x86_64 and arm64 parameter names', async () => {
    const h = H.harness({ 'ssm:GetParameter': 'ssm-get-parameter-al2023.json' })
    await expect(reads.latestAl2023Ami(h.ctx, 'us-east-1', 'x86_64')).resolves.toBe(
      'ami-0a1b2c3d4e5f60718'
    )
    await reads.latestAl2023Ami(h.ctx, 'us-east-1', 'arm64')
    const names = h.of('GetParameter').map((c) => JSON.parse(c.body).Name)
    expect(names).toEqual([
      '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
      '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64'
    ])
    expect(h.of('GetParameter')[0].headers['x-amz-target']).toBe('AmazonSSM.GetParameter')
  })

  it('answers AMI_NOT_FOUND when the value is not an image id', async () => {
    const h = H.harness({ 'ssm:GetParameter': { body: '{"Parameter":{"Value":"nope"}}' } })
    await expect(reads.latestAl2023Ami(h.ctx, 'us-east-1', 'x86_64')).rejects.toMatchObject({
      code: 'AMI_NOT_FOUND'
    })
  })
})

describe('console output', () => {
  it('fingerprint read from console output', async () => {
    const h = H.harness({ 'ec2:GetConsoleOutput': 'ec2-console-output.xml' })
    await expect(
      reads.instanceFingerprint(h.ctx, 'us-east-1', 'i-0123456789abcdef0')
    ).resolves.toBe(FP)
    expect(h.of('GetConsoleOutput')[0].params).toMatchObject({
      InstanceId: 'i-0123456789abcdef0',
      Latest: 'true'
    })
  })

  it('no fingerprint line → null', async () => {
    const h = H.harness({ 'ec2:GetConsoleOutput': 'ec2-console-output-none.xml' })
    await expect(reads.instanceFingerprint(h.ctx, 'us-east-1', 'i-1')).resolves.toBeNull()
  })

  it('two different fingerprints → PIN_AMBIGUOUS, the same one twice is fine', async () => {
    const other = `sha256:${'0f'.repeat(32)}`
    const two = H.harness({
      'ec2:GetConsoleOutput': {
        body: consoleOf(`NIVARO_AGENT_FINGERPRINT=${FP}\nNIVARO_AGENT_FINGERPRINT=${other}\n`)
      }
    })
    await expect(reads.instanceFingerprint(two.ctx, 'us-east-1', 'i-1')).rejects.toMatchObject({
      code: 'PIN_AMBIGUOUS'
    })
    const same = H.harness({
      'ec2:GetConsoleOutput': {
        body: consoleOf(`NIVARO_AGENT_FINGERPRINT=${FP}\nNIVARO_AGENT_FINGERPRINT=${FP}\n`)
      }
    })
    await expect(reads.instanceFingerprint(same.ctx, 'us-east-1', 'i-1')).resolves.toBe(FP)
  })

  it('ignores a malformed fingerprint line', async () => {
    const h = H.harness({
      'ec2:GetConsoleOutput': {
        body: consoleOf('NIVARO_AGENT_FINGERPRINT=sha256:XYZ\nNIVARO_AGENT_FINGERPRINT=md5:ab\n')
      }
    })
    await expect(reads.instanceFingerprint(h.ctx, 'us-east-1', 'i-1')).resolves.toBeNull()
  })

  it('console tail is scrubbed and at most 40 lines', async () => {
    const h = H.harness({ 'ec2:GetConsoleOutput': 'ec2-console-output.xml' })
    const tail = await reads.consoleTail(h.ctx, 'us-east-1', 'i-0123456789abcdef0')
    expect(tail.split('\n').length).toBeLessThanOrEqual(40)
    expect(tail).not.toContain('test-secret-access-key-0001')
    expect(tail).toContain('leaked')
    const short = await reads.consoleTail(h.ctx, 'us-east-1', 'i-0123456789abcdef0', 5)
    expect(short.split('\n')).toHaveLength(5)
  })
})

describe('root volume', () => {
  const instance = () => awsProvider.types.find((t) => t.key === 'aws.ec2_instance') as any

  it('declares root_volume_gb: number 8-1000, create-only, no default (unset sends no mapping)', () => {
    const f = instance().fields.find((x: any) => x.key === 'root_volume_gb')
    expect(f).toMatchObject({ kind: 'number', createOnly: true, min: 8, max: 1000 })
    expect(f.default).toBeUndefined()
  })

  const runInstances = () =>
    H.harness({
      'ec2:DescribeImages': 'ec2-describe-images.xml',
      'ec2:DescribeInstances': [
        { file: 'ec2-describe-instances-empty.xml' },
        'ec2-describe-instances.xml'
      ],
      'ec2:RunInstances': {
        body: '<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>i-0eee5555</instanceId></item></instancesSet></RunInstancesResponse>'
      }
    })

  it('RunInstances sends the root volume mapping, on the image root device', async () => {
    const h = runInstances()
    const d = H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0fake0001', root_volume_gb: 60 },
      { refs: { subnet: 'subnet-0fff6666', security_groups: ['sg-0ccc3333'] } }
    )
    const [op] = awsProvider.plan(h.ctx, d, null)
    await awsProvider.apply(h.ctx, op, d)
    const p = h.of('RunInstances')[0].params
    expect(p['BlockDeviceMapping.1.DeviceName']).toBe('/dev/sda1')
    expect(p['BlockDeviceMapping.1.Ebs.VolumeSize']).toBe('60')
    expect(p['BlockDeviceMapping.1.Ebs.VolumeType']).toBe('gp3')
    expect(p['BlockDeviceMapping.1.Ebs.DeleteOnTermination']).toBe('true')
  })

  it('an instance with no size set sends no block device mapping and reads no image', async () => {
    const h = runInstances()
    const d = H.desired(
      'aws.ec2_instance',
      { name: 'app-1', instance_type: 't3.small', image_id: 'ami-0fake0001' },
      { refs: { subnet: 'subnet-0fff6666' } }
    )
    const [op] = awsProvider.plan(h.ctx, d, null)
    await awsProvider.apply(h.ctx, op, d)
    const p = h.of('RunInstances')[0].params
    expect(Object.keys(p).filter((k) => k.startsWith('BlockDeviceMapping'))).toEqual([])
    expect(h.of('DescribeImages')).toHaveLength(0)
  })

  it('an unset size prices no root disk line', async () => {
    const h = H.harness({
      'pricing:GetProducts': (call) => {
        const f: Record<string, string> = {}
        for (const x of JSON.parse(call.body).Filters ?? []) f[x.Field] = x.Value
        return f.productFamily === 'Storage'
          ? 'pricing-ebs-gp3-storage.json'
          : f.productFamily === 'Compute Instance'
            ? 'pricing-ec2-t3-micro.json'
            : 'pricing-empty.json'
      }
    })
    const e = await ec2Estimate(h.ctx, H.desired('aws.ec2_instance', { instance_type: 't3.micro' }), null)
    expect(e.lines.find((l) => /gp3/.test(l.label))).toBeUndefined()
  })

  it('estimate adds gp3 storage for the root volume; delete stays data_loss', async () => {
    const h = H.harness({
      'pricing:GetProducts': (call) => {
        const f: Record<string, string> = {}
        for (const x of JSON.parse(call.body).Filters ?? []) f[x.Field] = x.Value
        return f.productFamily === 'Storage'
          ? 'pricing-ebs-gp3-storage.json'
          : f.productFamily === 'Compute Instance'
            ? 'pricing-ec2-t3-micro.json'
            : 'pricing-empty.json'
      }
    })
    const e = await ec2Estimate(
      h.ctx,
      H.desired('aws.ec2_instance', { instance_type: 't3.micro', root_volume_gb: 40 }),
      null
    )
    const line = e.lines.find((l) => /gp3/.test(l.label))
    expect(line).toMatchObject({ qty: 40, unit: 'GB-month' })
    expect(e.monthlyCents).toBe(e.lines.reduce((n, l) => n + l.monthlyCents, 0))
    const risk = instance().risk(
      {
        kind: 'delete',
        type: 'aws.ec2_instance',
        resourceId: 41,
        externalId: 'i-1',
        reason: 'x',
        changes: [],
        preconditions: {},
        risk: [],
        data: {}
      },
      null
    )
    expect(risk).toContain('data_loss')
  })
})

describe('ssm host', () => {
  it("ssm host is in the connection's hosts for allowed regions only", () => {
    const hosts = awsConnection.hosts(H.CONFIG)
    expect(hosts).toContain('ssm.us-east-1.amazonaws.com')
    expect(hosts).toContain('ssm.eu-west-1.amazonaws.com')
    expect(hosts.filter((x) => x.startsWith('ssm.'))).toHaveLength(2)
  })
})

describe('part gone at AWS (location removal)', () => {
  const ec2With = (state: string) =>
    fixture('ec2-describe-instances.xml').replace(
      '<code>16</code><name>running</name>',
      `<code>0</code><name>${state}</name>`
    )
  const rdsWith = (status: string) =>
    fixture('rds-describe-instances.xml').replace(
      /<DBInstanceStatus>[a-z-]+</,
      `<DBInstanceStatus>${status}<`
    )

  it('an instance is gone only once terminated or no longer listed', async () => {
    const shutting = H.harness({ 'ec2:DescribeInstances': { body: ec2With('shutting-down') } })
    await expect(
      reads.partState(shutting.ctx, 'eu-west-1', 'aws.ec2_instance', 'i-0eee5555')
    ).resolves.toEqual({ gone: false, status: 'shutting-down' })
    expect(shutting.of('DescribeInstances')[0].params['InstanceId.1']).toBe('i-0eee5555')

    const terminated = H.harness({ 'ec2:DescribeInstances': { body: ec2With('terminated') } })
    await expect(
      reads.partGone(terminated.ctx, 'us-east-1', 'aws.ec2_instance', 'i-0eee5555')
    ).resolves.toBe(true)
    const listedNoMore = H.harness({ 'ec2:DescribeInstances': 'ec2-describe-instances-empty.xml' })
    await expect(
      reads.partGone(listedNoMore.ctx, 'us-east-1', 'aws.ec2_instance', 'i-0eee5555')
    ).resolves.toBe(true)
  })

  it('an RDS instance reports its status while deleting, and gone once not found', async () => {
    const tags = { 'rds:ListTagsForResource': 'rds-list-tags-empty.xml' }
    const available = H.harness({
      'rds:DescribeDBInstances': 'rds-describe-instances.xml',
      ...tags
    })
    await expect(
      reads.partState(available.ctx, 'us-east-1', 'aws.rds_instance', 'shop-db')
    ).resolves.toEqual({ gone: false, status: 'available' })
    const deleting = H.harness({
      'rds:DescribeDBInstances': { body: rdsWith('deleting') },
      ...tags
    })
    await expect(
      reads.partGone(deleting.ctx, 'us-east-1', 'aws.rds_instance', 'shop-db')
    ).resolves.toBe(false)
    const gone = H.harness({
      'rds:DescribeDBInstances': { status: 404, file: 'rds-error-notfound.xml' }
    })
    await expect(
      reads.partState(gone.ctx, 'us-east-1', 'aws.rds_instance', 'shop-db')
    ).resolves.toEqual({ gone: true, status: null })
  })

  it('a read AWS refuses is not taken as gone', async () => {
    const denied = H.harness({
      'rds:DescribeDBInstances': { status: 403, file: 'rds-error-denied.xml' }
    })
    await expect(
      reads.partGone(denied.ctx, 'us-east-1', 'aws.rds_instance', 'shop-db')
    ).rejects.toBeTruthy()
  })
})

it('the AMI fixture is real-shaped JSON', () => {
  expect(JSON.parse(fixture('ssm-get-parameter-al2023.json')).Parameter.Value).toMatch(/^ami-/)
})

describe('network reads for the plan', () => {
  it('lists every zone with its EC2 zone type and whether it is up', async () => {
    const h = H.harness({
      'ec2:DescribeAvailabilityZones': 'ec2-describe-availability-zones.xml'
    })
    await expect(reads.availabilityZones(h.ctx, 'us-east-1')).resolves.toEqual([
      { name: 'us-east-1-bos-1a', type: 'local-zone', available: true },
      { name: 'us-east-1a', type: 'availability-zone', available: true },
      { name: 'us-east-1b', type: 'availability-zone', available: true },
      { name: 'us-east-1c', type: 'availability-zone', available: false }
    ])
    // Opted-in or not, so a picked subnet's zone is always known.
    expect(h.of('DescribeAvailabilityZones')[0].params.AllAvailabilityZones).toBe('true')
  })

  it('a subnet is public when its route table sends 0.0.0.0/0 to an internet gateway', async () => {
    const h = H.harness({
      'ec2:DescribeRouteTables': {
        body: '<DescribeRouteTablesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><routeTableSet><item><routeSet><item><destinationCidrBlock>0.0.0.0/0</destinationCidrBlock><gatewayId>igw-01</gatewayId><state>active</state></item></routeSet><associationSet><item><subnetId>subnet-pub</subnetId><main>false</main></item></associationSet></item><item><routeSet><item><destinationCidrBlock>0.0.0.0/0</destinationCidrBlock><natGatewayId>nat-01</natGatewayId><state>active</state></item></routeSet><associationSet><item><subnetId>subnet-priv</subnetId><main>false</main></item><item><main>true</main></item></associationSet></item></routeTableSet></DescribeRouteTablesResponse>'
      }
    })
    await expect(
      reads.subnetsPublic(h.ctx, 'us-east-1', 'vpc-1', ['subnet-pub', 'subnet-priv', 'subnet-none'])
    ).resolves.toEqual({ 'subnet-pub': true, 'subnet-priv': false, 'subnet-none': false })
    expect(h.of('DescribeRouteTables')[0].params['Filter.1.Value.1']).toBe('vpc-1')
    // the recorded public table answers true too
    const f = H.harness({ 'ec2:DescribeRouteTables': 'ec2-describe-route-tables.xml' })
    await expect(
      reads.subnetsPublic(f.ctx, 'us-east-1', 'vpc-0aaa1111', ['subnet-0fff6666'])
    ).resolves.toEqual({ 'subnet-0fff6666': true })
  })
})

describe('certificate status', () => {
  it('reads it with DescribeCertificate (the edge step waits for ISSUED)', async () => {
    const arn = 'arn:aws:acm:us-east-1:123456789012:certificate/0000'
    const pending = H.harness({ 'acm:DescribeCertificate': 'acm-describe-cert-pending.json' })
    await expect(reads.certificateStatus(pending.ctx, 'us-east-1', arn)).resolves.toBe(
      'PENDING_VALIDATION'
    )
    expect(JSON.parse(pending.of('DescribeCertificate')[0].body)).toEqual({ CertificateArn: arn })
    const issued = H.harness({ 'acm:DescribeCertificate': 'acm-describe-cert.json' })
    await expect(reads.certificateStatus(issued.ctx, 'us-east-1', arn)).resolves.toBe('ISSUED')
  })
})
