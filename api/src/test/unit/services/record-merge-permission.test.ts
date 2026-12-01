import type { FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.records.merge (every role on day one): taken away from a person, they can no longer
// merge — the plan (and so the apply, which builds it first) refuses MERGE_NOT_ALLOWED.

const s = vi.hoisted(() => ({ holds: new Set<string>() }))

vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && s.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/collections.js', () => ({
  getCollection: vi.fn(async () => ({ collection: 'vendors', display_name: 'Vendors' })),
  getFields: vi.fn(async () => []),
  getRelations: vi.fn(async () => [])
}))
vi.mock('../../../services/permissions.js', () => ({
  can: vi.fn(async () => true),
  getAllowedFields: vi.fn(async () => ['*']),
  isAdminRole: vi.fn(async () => false)
}))

import { buildMergePlan, MergeRefusal } from '../../../services/record-merge/plan.js'

const req = { user: { id: 'p', role: 'r1' }, isAdmin: false } as unknown as FastifyRequest

beforeEach(() => s.holds.clear())

describe('core.records.merge', () => {
  it('refuses a person the permission was taken from', async () => {
    const err = await buildMergePlan(req, 'vendors', 'a,b').catch((e) => e)
    expect(err).toBeInstanceOf(MergeRefusal)
    expect((err as MergeRefusal).code).toBe('MERGE_NOT_ALLOWED')
    expect((err as MergeRefusal).statusCode).toBe(403)
  })

  it('lets a holder past the permission (the records are then judged as them)', async () => {
    s.holds.add('p:core.records.merge')
    const err = await buildMergePlan(req, 'vendors', 'a,b').catch((e) => e)
    expect((err as MergeRefusal | undefined)?.code).not.toBe('MERGE_NOT_ALLOWED')
  })
})
