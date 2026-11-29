import { describe, expect, it, vi } from 'vitest'

// Create app, database choice A: the app's own RDS is made unprotected, because app retirement
// only deletes (it has no protection-off step) and RDS takes a final snapshot anyway.

vi.mock('../../../db/index.js', () => ({ db: {} }))
const { ownRdsOps } = await import('../../../services/hub/create/rds-link.js')

describe('ownRdsOps', () => {
  it('plans the app RDS with deletion_protection false', () => {
    const ops = ownRdsOps({
      net: {
        connectionId: 1,
        region: 'us-east-1',
        vpcId: 10,
        subnetGroupId: 11,
        boxGroupExternalId: 'sg-0box',
        hubCidrs: ['203.0.113.5/32']
      },
      identifier: 'app-1-db',
      label: 'App 1',
      instanceClass: 'db.t4g.micro',
      storageGb: 20,
      masterPassword: 'x',
      groupId: null,
      haveInstance: false,
      at: 0
    })
    const rds = ops.find((o) => o.type === 'aws.rds_instance')
    expect(rds?.fields).toMatchObject({ deletion_protection: false })
  })
})
