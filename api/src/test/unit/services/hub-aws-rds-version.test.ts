// An RDS instance the Hub pins to a major version (engine_version '17', so its TLS parameter
// group's family matches) runs AWS's 17.x: neither the drift check nor a re-plan may count that
// as a change (a Re-apply would ask ModifyDBInstance for '17').
import { describe, expect, it } from 'vitest'
import { planFor } from '../../../services/hub/providers/aws/kit.js'
import { rdsInstanceDef } from '../../../services/hub/providers/aws/rds.js'
import { driftFields } from '../../../services/hub/providers/observe.js'
import type {
  DesiredResource,
  Observed,
  ProviderContext
} from '../../../services/hub/providers/types.js'
import { versionPrefixMatches } from '../../../services/hub/providers/types.js'

const fields = {
  region: 'us-east-1',
  name: 'nvr-east-db',
  engine: 'postgres',
  instance_class: 'db.t4g.micro',
  allocated_storage_gb: 20,
  storage_type: 'gp3',
  multi_az: false,
  master_username: 'nivaro',
  backup_retention_days: 7,
  publicly_accessible: true,
  deletion_protection: true,
  storage_encrypted: true
}

const desired = (engine_version: string): DesiredResource =>
  ({
    resourceId: 5,
    type: 'aws.rds_instance',
    externalId: 'nvr-east-db',
    scope: 'shared',
    appId: null,
    environmentId: null,
    fields: { ...fields, engine_version },
    refs: { subnet_group: 'nvr-east-rds', parameter_group: 'nvr-east-db-tls', security_groups: [] },
    tags: {}
  }) as unknown as DesiredResource

const observed = (engine_version: string): Observed => ({
  type: 'aws.rds_instance',
  externalId: 'nvr-east-db',
  name: 'nvr-east-db',
  fields: {
    ...fields,
    engine_version,
    subnet_group: 'nvr-east-rds',
    parameter_group: 'nvr-east-db-tls',
    security_groups: []
  },
  tags: {},
  status: 'available'
})

const ctx = {} as ProviderContext

describe('a major-only engine_version', () => {
  it('matches the running major.minor', () => {
    expect(versionPrefixMatches('17', '17.4')).toBe(true)
    expect(versionPrefixMatches('17', '17')).toBe(true)
    expect(versionPrefixMatches('8.0', '8.0.39')).toBe(true)
    expect(versionPrefixMatches('17', '16.4')).toBe(false)
    expect(versionPrefixMatches('1', '17.4')).toBe(false)
    expect(versionPrefixMatches('17.2', '17.4')).toBe(false)
    expect(versionPrefixMatches('', '17.4')).toBe(false)
  })

  it('is no drift', () => {
    expect(
      driftFields(rdsInstanceDef.spec, desired('17').fields, observed('17.4'), () => null)
    ).toEqual([])
    expect(
      driftFields(rdsInstanceDef.spec, desired('17').fields, observed('16.8'), () => null)
    ).toEqual(['engine_version'])
  })

  it('plans no change (no ModifyDBInstance for it)', () => {
    const [same] = planFor(ctx, rdsInstanceDef, desired('17'), observed('17.4'))
    expect(same.kind).toBe('noop')
    const [other] = planFor(ctx, rdsInstanceDef, desired('18'), observed('17.4'))
    expect(other.kind).toBe('update')
    expect(other.changes.map((c) => c.field)).toEqual(['engine_version'])
  })
})
