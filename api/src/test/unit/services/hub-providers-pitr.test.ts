import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// hubx neon: the adapter ops a point-in-time restore and an instant refresh add, against recorded
// (fake-valued) answers — a Neon branch made from its parent as it was at a time, a Neon role's
// password reset, and an RDS RestoreDBInstanceToPointInTime into a new instance.

vi.mock('../../../services/hub/providers/pricing/cache.js', () => ({
  PRICE_CACHE_MS: 7 * 24 * 3600 * 1000,
  readCachedPrice: vi.fn(async () => null),
  writeCachedPrice: vi.fn(async () => undefined)
}))

const { makeProviderContext } = await import('../../../services/hub/providers/context.js')
const { neonAdapter } = await import('../../../services/hub/providers/neon/index.js')
const { awsProvider } = await import('../../../services/hub/providers/aws/adapter.js')
const { desired: awsDesired, harness: awsHarness } = await import('./hub-aws-harness.js')

import type { DesiredResource, PlannedOp } from '../../../services/hub/providers/types.js'

const FIX = join(import.meta.dirname, '../../../services/hub/providers/neon/__fixtures__')
const fx = (name: string): any => JSON.parse(readFileSync(join(FIX, `${name}.json`), 'utf8'))

const ORG = 'org-test-acme-0001'
const PRJ = 'prj-test-cool-0001'
const MAIN = 'br-test-main-0001'
const STAGE = 'br-test-stage-0002'

interface Route {
  method: string
  path: RegExp
  status?: number
  body?: unknown
}

function neon(routes: Route[]) {
  const calls: Array<{ method: string; path: string; body: any }> = []
  const fetchImpl = async (url: string, init: any) => {
    const u = new URL(url)
    const call = {
      method: String(init?.method ?? 'GET'),
      path: u.pathname.replace(/^\/api\/v2/, ''),
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    }
    calls.push(call)
    const hit = routes.find((r) => r.method === call.method && r.path.test(call.path))
    if (!hit) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
    return new Response(JSON.stringify(hit.body ?? {}), { status: hit.status ?? 200 })
  }
  const ctx = makeProviderContext({
    adapter: neonAdapter,
    connectionId: 16,
    config: { orgId: ORG },
    secrets: { apiKey: 'test-secret-neon-key-0001' },
    now: () => new Date('2026-11-30T12:00:00Z'),
    fetch: { fetchImpl: fetchImpl as any, timeoutMs: 500 }
  })
  return { ctx, calls }
}

const desired = (
  type: string,
  fields: Record<string, unknown>,
  refs: Record<string, string | string[] | null> = {},
  externalId: string | null = null
): DesiredResource => ({
  resourceId: 7,
  type,
  externalId,
  scope: 'app',
  appId: 1,
  environmentId: 2,
  fields,
  refs,
  tags: {}
})

const BASE = [
  { method: 'GET', path: new RegExp(`^/projects/${PRJ}$`), body: fx('project') },
  { method: 'GET', path: new RegExp(`^/projects/${PRJ}/branches$`), body: fx('branches') }
]

describe('neon: a branch made from its parent as it was at a time', () => {
  const create: PlannedOp = {
    kind: 'create',
    type: 'neon.branch',
    resourceId: 7,
    externalId: null,
    reason: '',
    changes: [],
    preconditions: {},
    risk: []
  }

  it('sends parent_timestamp with the parent id and records the made branch', async () => {
    const { ctx, calls } = neon([
      ...BASE,
      {
        method: 'POST',
        path: new RegExp(`^/projects/${PRJ}/branches$`),
        body: fx('branch-created-at-time')
      }
    ])
    const r = await neonAdapter.apply(
      ctx,
      create,
      desired(
        'neon.branch',
        {
          name: 'acme-production-restore-41',
          parent: MAIN,
          parentTimestamp: '2026-11-30T09:30:00Z'
        },
        { project: PRJ }
      )
    )
    expect(r.externalId).toBe(`${PRJ}/br-test-restore-0009`)
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.body).toEqual({
      branch: {
        name: 'acme-production-restore-41',
        parent_id: MAIN,
        parent_timestamp: '2026-11-30T09:30:00Z'
      }
    })
    // When it was made is a read-only field of the branch (the restore window starts there).
    expect(r.observed?.fields.createdAt).toBe('2026-11-30T12:00:00Z')
  })

  it('refuses a time that is not a UTC instant before calling Neon', async () => {
    const { ctx, calls } = neon(BASE)
    const err = await neonAdapter
      .apply(
        ctx,
        create,
        desired('neon.branch', { name: 'x', parentTimestamp: '30/11/2026 09:30' }, { project: PRJ })
      )
      .catch((e) => e)
    expect(err.code).toBe('INVALID_FIELDS')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('declares the time create-only and plans it on a create', () => {
    const t = neonAdapter.types.find((x) => x.key === 'neon.branch')!
    expect(t.fields.find((f) => f.key === 'parentTimestamp')).toMatchObject({ createOnly: true })
    const [op] = neonAdapter.plan(
      {} as any,
      desired(
        'neon.branch',
        { name: 'x', parent: MAIN, parentTimestamp: '2026-11-30T09:30:00Z' },
        { project: PRJ }
      ),
      null
    )
    expect(op.changes.map((c) => c.field)).toEqual(['name', 'parent', 'parentTimestamp'])
  })
})

describe('neon: a role password reset (named op)', () => {
  const roleId = `${PRJ}/${STAGE}/staging_app`
  const observed = {
    type: 'neon.role',
    externalId: roleId,
    name: 'staging_app',
    fields: { project: PRJ, branch: `${PRJ}/${STAGE}`, name: 'staging_app', protected: false },
    tags: {},
    status: null
  }
  const refs = { project: PRJ, branch: `${PRJ}/${STAGE}` }

  it('plans the reset only on an existing role, flagged as downtime', () => {
    const ops = neonAdapter.plan(
      {} as any,
      desired('neon.role', { name: 'staging_app', resetPassword: true }, refs, roleId),
      observed as any
    )
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: 'update', action: 'reset_password' })
    const t = neonAdapter.types.find((x) => x.key === 'neon.role')!
    expect(t.risk(ops[0], null)).toContain('downtime')
    expect(t.capabilities.update).toBe(true)
    // A create never resets (a new role has a new password anyway).
    expect(
      neonAdapter
        .plan({} as any, desired('neon.role', { name: 'x', resetPassword: true }, refs), null)
        .map((o) => o.action ?? o.kind)
    ).toEqual(['create'])
  })

  it('asks Neon for a new password and hands it out as the role’s outputs only', async () => {
    const { ctx, calls } = neon([
      ...BASE,
      {
        method: 'GET',
        path: new RegExp(`^/projects/${PRJ}/branches/${STAGE}/roles/staging_app$`),
        body: { role: { name: 'staging_app', protected: false } }
      },
      {
        method: 'POST',
        path: new RegExp(`^/projects/${PRJ}/branches/${STAGE}/roles/staging_app/reset_password$`),
        body: fx('role-reset-password')
      }
    ])
    const op: PlannedOp = {
      kind: 'update',
      type: 'neon.role',
      resourceId: 7,
      externalId: roleId,
      reason: '',
      changes: [{ field: 'resetPassword', from: false, to: true }],
      preconditions: {},
      risk: [],
      action: 'reset_password'
    }
    const r = await neonAdapter.apply(
      ctx,
      op,
      desired('neon.role', { name: 'staging_app', resetPassword: true }, refs, roleId)
    )
    expect(r.answer).toEqual({ reset: true })
    expect(r.outputs).toEqual({ user: 'staging_app', password: 'test-secret-reset-pass-3311' })
    expect(JSON.stringify(r.observed)).not.toContain('test-secret-reset-pass-3311')
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('refuses a role that is gone and a change aimed at another role', async () => {
    const { ctx } = neon(BASE)
    const op: PlannedOp = {
      kind: 'update',
      type: 'neon.role',
      resourceId: 7,
      externalId: roleId,
      reason: '',
      changes: [],
      preconditions: {},
      risk: [],
      action: 'reset_password'
    }
    const gone = await neonAdapter
      .apply(
        ctx,
        op,
        desired('neon.role', { name: 'staging_app', resetPassword: true }, refs, roleId)
      )
      .catch((e) => e)
    expect(gone.code).toBe('NOT_FOUND')
    const other = await neonAdapter
      .apply(ctx, op, desired('neon.role', { name: 'x' }, refs, `${PRJ}/${STAGE}/other`))
      .catch((e) => e)
    expect(other.code).toBe('TARGET_MISMATCH')
  })
})

describe('aws: RDS restore to a point in time into a new instance', () => {
  const base = {
    name: 'shop-db-r41',
    engine: 'postgres',
    instance_class: 'db.t3.medium',
    allocated_storage_gb: 100,
    storage_type: 'gp3',
    master_username: 'shopadmin',
    master_password: { fingerprint: 'f', changed: true, plain: 'test-secret-master-1' },
    restore_from: { resourceId: 5 }
  }
  const refs = {
    subnet_group: 'shop-subnets',
    security_groups: ['sg-0ccc3333'],
    parameter_group: 'shop-pg',
    restore_from: 'shop-db'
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

  it('asks RDS for RestoreDBInstanceToPointInTime (never CreateDBInstance), with the network and the time', async () => {
    const h = awsHarness({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-instances.xml'
      ],
      'rds:RestoreDBInstanceToPointInTime': 'rds-restore-pitr.xml',
      'rds:ListTagsForResource': 'rds-list-tags.xml'
    })
    const r = await awsProvider.apply(
      h.ctx,
      create,
      awsDesired('aws.rds_instance', { ...base, restore_time: '2026-11-30T09:30:00Z' }, { refs })
    )
    expect(r.externalId).toBe('shop-db-r41')
    expect(h.of('CreateDBInstance')).toHaveLength(0)
    const [call] = h.of('RestoreDBInstanceToPointInTime')
    expect(call.params).toMatchObject({
      SourceDBInstanceIdentifier: 'shop-db',
      TargetDBInstanceIdentifier: 'shop-db-r41',
      RestoreTime: '2026-11-30T09:30:00Z',
      DBInstanceClass: 'db.t3.medium',
      DBSubnetGroupName: 'shop-subnets',
      DBParameterGroupName: 'shop-pg',
      'VpcSecurityGroupIds.member.1': 'sg-0ccc3333',
      DeletionProtection: 'true'
    })
    expect(call.params.UseLatestRestorableTime).toBeUndefined()
    // RDS restores the master login with the data: the password is never sent.
    expect(call.body).not.toContain('test-secret-master-1')
  })

  it('no time = the latest restorable time; a bad time or a restore over itself is refused', async () => {
    const h = awsHarness({
      'rds:DescribeDBInstances': [
        { status: 404, file: 'rds-error-notfound.xml' },
        'rds-describe-instances.xml'
      ],
      'rds:RestoreDBInstanceToPointInTime': 'rds-restore-pitr.xml',
      'rds:ListTagsForResource': 'rds-list-tags.xml'
    })
    await awsProvider.apply(h.ctx, create, awsDesired('aws.rds_instance', base, { refs }))
    const [call] = h.of('RestoreDBInstanceToPointInTime')
    expect(call.params.UseLatestRestorableTime).toBe('true')
    expect(call.params.RestoreTime).toBeUndefined()
    const bad = awsHarness({
      'rds:DescribeDBInstances': { status: 404, file: 'rds-error-notfound.xml' }
    })
    const e1 = await awsProvider
      .apply(
        bad.ctx,
        create,
        awsDesired('aws.rds_instance', { ...base, restore_time: 'yesterday' }, { refs })
      )
      .catch((e) => e)
    expect(e1.code).toBe('INVALID_FIELDS')
    const e2 = await awsProvider
      .apply(
        bad.ctx,
        create,
        awsDesired('aws.rds_instance', base, { refs: { ...refs, restore_from: 'shop-db-r41' } })
      )
      .catch((e) => e)
    expect(e2.code).toBe('INVALID_FIELDS')
    expect(bad.of('RestoreDBInstanceToPointInTime')).toHaveLength(0)
  })

  it('refuses a source that is missing, not this Hub’s, or another app’s — before any AWS write', async () => {
    const tries: Array<[unknown, string]> = [
      [{ status: 404, file: 'rds-error-notfound.xml' }, 'does not exist'],
      ['rds-describe-instances.xml', 'not made by this Hub'],
      ['rds-describe-instances.xml', 'another app']
    ]
    for (const [i, [describe, words]] of tries.entries()) {
      const h = awsHarness({
        'rds:DescribeDBInstances': [
          { status: 404, file: 'rds-error-notfound.xml' },
          describe as never
        ],
        'rds:ListTagsForResource':
          i === 1 ? 'rds-list-tags-empty.xml' : 'rds-list-tags-other-app.xml',
        'rds:RestoreDBInstanceToPointInTime': 'rds-restore-pitr.xml'
      })
      const err = await awsProvider
        .apply(h.ctx, create, awsDesired('aws.rds_instance', base, { refs }))
        .catch((e) => e)
      expect(err.code).toBe('RESTORE_SOURCE_NOT_OWNED')
      expect(err.message).toContain(words)
      expect(h.of('RestoreDBInstanceToPointInTime')).toHaveLength(0)
    }
  })

  it('declares the source a ref to a managed instance (never free text)', () => {
    const t = awsProvider.types.find((x) => x.key === 'aws.rds_instance')!
    expect(t.fields.find((f) => f.key === 'restore_from')).toMatchObject({
      kind: 'ref',
      refType: 'aws.rds_instance',
      createOnly: true
    })
    expect(t.refs.find((r) => r.field === 'restore_from')?.required).toBe(false)
  })

  it('an instance’s observed restore window: its latest restorable time and when it was made', async () => {
    const xml = readFileSync(
      join(
        import.meta.dirname,
        '../../../services/hub/providers/aws/__fixtures__/rds-describe-instances.xml'
      ),
      'utf8'
    ).replace(
      '<DeletionProtection>',
      '<LatestRestorableTime>2026-11-30T11:55:00Z</LatestRestorableTime><InstanceCreateTime>2026-10-01T00:00:00Z</InstanceCreateTime><DeletionProtection>'
    )
    const h = awsHarness({
      'rds:DescribeDBInstances': { body: xml },
      'rds:ListTagsForResource': 'rds-list-tags.xml'
    })
    const o = await awsProvider.observe(h.ctx, 'aws.rds_instance', 'shop-db')
    expect(o?.fields).toMatchObject({
      latest_restorable_time: '2026-11-30T11:55:00Z',
      created_time: '2026-10-01T00:00:00Z'
    })
    const t = awsProvider.types.find((x) => x.key === 'aws.rds_instance')!
    for (const k of ['latest_restorable_time', 'created_time'])
      expect(t.fields.find((f) => f.key === k)?.readOnly).toBe(true)
    for (const k of ['restore_from', 'restore_time'])
      expect(t.fields.find((f) => f.key === k)?.createOnly).toBe(true)
  })
})
