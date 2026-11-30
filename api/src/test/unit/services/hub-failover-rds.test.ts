import { describe, expect, it, vi } from 'vitest'

// hubx failover: the RDS adapter ops a standby and a failover add, against recorded (fake-valued)
// answers — CreateDBInstanceReadReplica (same region, and across regions with the source's ARN,
// a KMS key and a presigned request for an encrypted source) and PromoteReadReplica (turning
// `read_replica` off), plus the SigV4 presign itself.

vi.mock('../../../services/hub/providers/pricing/cache.js', () => ({
  PRICE_CACHE_MS: 7 * 24 * 3600 * 1000,
  readCachedPrice: vi.fn(async () => null),
  writeCachedPrice: vi.fn(async () => undefined)
}))

const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { rdsInstanceDef } = await import('../../../services/hub/providers/aws/rds.js')
const { presignAwsUrl } = await import('../../../services/hub/providers/aws/sigv4.js')
const { desired, harness } = await import('./hub-aws-harness.js')

import type { Observed, PlannedOp } from '../../../services/hub/providers/types.js'

const base = {
  name: 'shop-db-sb7',
  engine: 'postgres',
  instance_class: 'db.t3.medium',
  allocated_storage_gb: 100,
  storage_type: 'gp3',
  master_username: 'shopadmin',
  master_password: { fingerprint: 'f', changed: true, plain: 'test-secret-master-1' },
  replica_of: { resourceId: 5 },
  read_replica: true
}
const refs = {
  subnet_group: 'loc-b-rds',
  security_groups: ['sg-0ddd4444'],
  replica_of: 'shop-db'
}
const create: PlannedOp = {
  kind: 'create',
  type: 'aws.rds_instance',
  resourceId: 41,
  externalId: null,
  reason: '',
  changes: [],
  preconditions: {},
  risk: []
}
const regionOf = (auth: string | undefined) =>
  /Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(auth ?? '')?.[1]

describe('aws: RDS read replica (failover standby)', () => {
  it('same region: CreateDBInstanceReadReplica from the identifier, never CreateDBInstance', async () => {
    const h = harness({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-instances.xml'
      ],
      'rds:ListTagsForResource': 'rds-list-tags-app.xml',
      'rds:CreateDBInstanceReadReplica': 'rds-create-replica.xml'
    })
    const r = await awsProvider.apply(h.ctx, create, desired('aws.rds_instance', base, { refs }))
    expect(r.externalId).toBe('shop-db-sb7')
    expect(h.of('CreateDBInstance')).toHaveLength(0)
    const [call] = h.of('CreateDBInstanceReadReplica')
    expect(call.params).toMatchObject({
      DBInstanceIdentifier: 'shop-db-sb7',
      SourceDBInstanceIdentifier: 'shop-db',
      DBInstanceClass: 'db.t3.medium',
      DBSubnetGroupName: 'loc-b-rds',
      'VpcSecurityGroupIds.member.1': 'sg-0ddd4444',
      DeletionProtection: 'true'
    })
    // Same region: no presigned request, no KMS key; the master password is never sent.
    expect(call.params.PreSignedUrl).toBeUndefined()
    expect(call.params.KmsKeyId).toBeUndefined()
    expect(call.body).not.toContain('test-secret-master-1')
  })

  it('another region: the source ARN, a KMS key and a presigned request signed for the SOURCE region', async () => {
    let made = false
    const h = harness({
      'rds:DescribeDBInstances': (c) =>
        c.params.DBInstanceIdentifier === 'shop-db'
          ? { file: 'rds-describe-instances.xml' }
          : made
            ? { file: 'rds-describe-replica.xml' }
            : { status: 404, file: 'rds-error-notfound.xml' },
      'rds:ListTagsForResource': 'rds-list-tags-app.xml',
      'rds:CreateDBInstanceReadReplica': () => {
        made = true
        return 'rds-create-replica.xml'
      }
    })
    await awsProvider.apply(
      h.ctx,
      create,
      desired(
        'aws.rds_instance',
        { ...base, region: 'eu-west-1', replica_source_region: 'us-east-1' },
        { refs }
      )
    )
    const [call] = h.of('CreateDBInstanceReadReplica')
    expect(regionOf(call.headers.authorization)).toBe('eu-west-1')
    expect(call.params.SourceDBInstanceIdentifier).toBe(
      'arn:aws:rds:us-east-1:123456789012:db:shop-db'
    )
    expect(call.params.KmsKeyId).toBe('alias/aws/rds')
    const url = new URL(call.params.PreSignedUrl)
    expect(url.hostname).toBe('rds.us-east-1.amazonaws.com')
    expect(url.searchParams.get('Action')).toBe('CreateDBInstanceReadReplica')
    expect(url.searchParams.get('DestinationRegion')).toBe('eu-west-1')
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/us-east-1/rds/aws4_request')
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    // The source was read in ITS region before anything was written.
    const reads = h.of('DescribeDBInstances')
    expect(reads.some((r) => regionOf(r.headers.authorization) === 'us-east-1')).toBe(true)
  })

  it('refuses a source of another app (AWS’s own tags), writing nothing', async () => {
    const h = harness({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-instances.xml'
      ],
      'rds:ListTagsForResource': 'rds-list-tags-other-app.xml',
      'rds:CreateDBInstanceReadReplica': 'rds-create-replica.xml'
    })
    await expect(
      awsProvider.apply(h.ctx, create, desired('aws.rds_instance', base, { refs }))
    ).rejects.toMatchObject({ code: 'REPLICA_SOURCE_NOT_OWNED' })
    expect(h.of('CreateDBInstanceReadReplica')).toHaveLength(0)
  })

  // Security review: fail closed before ANY write.
  const refused = async (
    handlers: Record<string, unknown>,
    fields: Record<string, unknown> = {}
  ) => {
    const h = harness({
      'rds:CreateDBInstanceReadReplica': 'rds-create-replica.xml',
      ...(handlers as Record<string, any>)
    })
    await expect(
      awsProvider.apply(
        h.ctx,
        create,
        desired('aws.rds_instance', { ...base, ...fields }, { refs })
      )
    ).rejects.toMatchObject({ code: 'REPLICA_SOURCE_NOT_OWNED' })
    expect(h.of('CreateDBInstanceReadReplica')).toHaveLength(0)
  }

  it('refuses an untagged source (Hub identity but no app / environment tag)', async () => {
    await refused({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-instances.xml'
      ],
      'rds:ListTagsForResource': 'rds-list-tags.xml'
    })
  })

  it('refuses when the described instance is not the one named (ARN mismatch)', async () => {
    await refused({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-replica.xml'
      ],
      'rds:ListTagsForResource': 'rds-list-tags-app.xml'
    })
  })

  it('refuses a source whose ARN names another region than the one asked', async () => {
    await refused(
      {
        'rds:DescribeDBInstances': (c: { params: Record<string, string> }) =>
          c.params.DBInstanceIdentifier === 'shop-db'
            ? { file: 'rds-describe-instances.xml' }
            : { status: 404, file: 'rds-error-notfound.xml' },
        'rds:ListTagsForResource': 'rds-list-tags-app.xml'
      },
      { region: 'us-east-1', replica_source_region: 'eu-west-1' }
    )
  })

  it('observes a replica: read_replica true, its source named', async () => {
    const h = harness({
      'rds:DescribeDBInstances': 'rds-describe-replica.xml',
      'rds:ListTagsForResource': 'rds-list-tags.xml'
    })
    const o = (await rdsInstanceDef.observe(h.ctx, 'shop-db-sb7', 'eu-west-1')) as Observed
    expect(o.fields.read_replica).toBe(true)
    expect(o.fields.replica_source).toBe('arn:aws:rds:us-east-1:123456789012:db:shop-db')
  })
})

describe('aws: promoting a replica', () => {
  const replicaObs = (fields: Record<string, unknown>): Observed => ({
    type: 'aws.rds_instance',
    externalId: 'shop-db-sb7',
    name: 'shop-db-sb7',
    fields: { region: 'eu-west-1', read_replica: true, backup_retention_days: 7, ...fields },
    tags: {},
    status: 'available',
    url: 'arn:aws:rds:eu-west-1:123456789012:db:shop-db-sb7'
  })

  it('read_replica true → false is PromoteReadReplica (and no ModifyDBInstance when nothing else changed)', async () => {
    const h = harness({
      'rds:PromoteReadReplica': 'rds-promote.xml',
      'rds:AddTagsToResource': 'rds-ok.xml'
    })
    await rdsInstanceDef.update?.(
      h.ctx,
      'shop-db-sb7',
      'eu-west-1',
      desired('aws.rds_instance', { ...base, region: 'eu-west-1', read_replica: false }, { refs }),
      replicaObs({}),
      new Set(['read_replica']),
      null as never
    )
    const [call] = h.of('PromoteReadReplica')
    expect(call.params).toMatchObject({
      DBInstanceIdentifier: 'shop-db-sb7',
      BackupRetentionPeriod: '7'
    })
    expect(regionOf(call.headers.authorization)).toBe('eu-west-1')
    expect(h.of('ModifyDBInstance')).toHaveLength(0)
  })

  it('a standalone instance never becomes a replica again (REPLICA_ONE_WAY), and risk says downtime', () => {
    expect(() =>
      rdsInstanceDef.checkPlan?.(
        desired('aws.rds_instance', { ...base, read_replica: true }),
        replicaObs({ read_replica: false }),
        null as never
      )
    ).toThrow(/cannot become a read replica/)
    const risk = rdsInstanceDef.spec.risk?.(
      {
        kind: 'update',
        type: 'aws.rds_instance',
        resourceId: 41,
        externalId: 'shop-db-sb7',
        reason: '',
        changes: [{ field: 'read_replica', from: true, to: false }],
        preconditions: {},
        risk: []
      } as never,
      null as never
    )
    expect(risk).toContain('downtime')
  })
})

describe('sigv4: presigned URL', () => {
  it('signs the query (host only, empty payload) and is stable for the same inputs', () => {
    const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-key-0001' }
    const now = new Date('2026-11-30T12:00:00Z')
    const a = presignAwsUrl(
      {
        url: 'https://rds.us-east-1.amazonaws.com/?Action=X&Version=2014-10-31',
        service: 'rds',
        region: 'us-east-1'
      },
      creds,
      now
    )
    const b = presignAwsUrl(
      {
        url: 'https://rds.us-east-1.amazonaws.com/?Action=X&Version=2014-10-31',
        service: 'rds',
        region: 'us-east-1'
      },
      creds,
      now
    )
    expect(a).toBe(b)
    const u = new URL(a)
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256')
    expect(u.searchParams.get('X-Amz-Date')).toBe('20261130T120000Z')
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
    expect(u.searchParams.get('X-Amz-Expires')).toBe('3600')
    expect(a).not.toContain('test-secret-key-0001')
  })
})
