import { beforeEach, describe, expect, it, vi } from 'vitest'

// A PUB addendum proposes a typed Requisition Amount (a scalar). Approval wrote it raw, so the
// record got no revision and its project's PUB'd Amount (an efp-ops after-update hook) never
// followed (prod 2026-11-30, CR27-81387). Scalars now go through the items service as the
// approver; a refused write keeps the raw apply so an approval never half-lands.

const rawUpdates: Array<{ table: string; patch: Record<string, unknown> }> = []
const addendum: Record<string, unknown> = {
  id: 'add-1',
  parent_collection: 'workflows',
  parent_id: '372947',
  title: 'Q1, Q2 and long lead items',
  status: 'draft',
  data: JSON.stringify({ requisition_amount: 16858265.51 }),
  addendum_layout_id: 64,
  cost_impact: 6858265.51,
  created_by: 'author'
}

vi.mock('../../../db/index.js', () => {
  const chain = (table: string) => {
    const q: Record<string, unknown> = {}
    q.where = () => q
    q.whereIn = () => q
    q.orderBy = () => q
    const rows = () => {
      if (table === 'nivaro_layout_field_assignments') return [{ field: 'requisition_amount' }]
      if (table === 'nivaro_fields') return [{ field: 'requisition_amount', interface: 'input' }]
      return []
    }
    // select() awaits to the table's rows and still chains into .first().
    q.select = () => Object.assign(Promise.resolve(rows()), { first: q.first })
    q.first = async () => {
      if (table === 'nivaro_addendums') return { ...addendum }
      if (table === 'nivaro_collection_layouts')
        return { id: 64, collection: 'workflows', layout_type: 'addendum' }
      if (table === 'nivaro_users') return { id: 'approver', role: 'r' }
      if (table === 'workflows') return { requisition_amount: 10000000 }
      return undefined
    }
    q.update = async (patch: Record<string, unknown>) => {
      rawUpdates.push({ table, patch })
      return 1
    }
    q.count = async () => [{ cnt: 0 }]
    q.insert = async () => [1]
    return q
  }
  return { db: Object.assign(vi.fn(chain), { raw: () => '' }) }
})

vi.mock('../../../services/addendum-lines.js', () => ({
  addendumLineLinks: async () => [],
  applyAddendumLines: async () => ({ applied: 0, failed: 0, o2m: {} })
}))

const updateOne = vi.fn(async (..._args: unknown[]) => ({}))
vi.mock('../../../services/items.js', () => ({ updateOne: (...a: unknown[]) => updateOne(...a) }))

import { applyAddendumApproval } from '../../../services/addendum-approve.js'

describe('addendum approval — scalar fields', () => {
  beforeEach(() => {
    rawUpdates.length = 0
    updateOne.mockReset()
    updateOne.mockResolvedValue({})
  })

  it('writes the proposed amount through the items service as the approver', async () => {
    const r = await applyAddendumApproval('add-1', 'approver', { allowedFromStatuses: ['draft'] })
    expect(r.ok).toBe(true)
    expect(updateOne).toHaveBeenCalledTimes(1)
    const [user, collection, id, data, , , opts] = updateOne.mock.calls[0] as unknown[]
    expect((user as { id: string }).id).toBe('approver')
    expect(collection).toBe('workflows')
    expect(id).toBe('372947')
    expect(data).toMatchObject({
      requisition_amount: 16858265.51,
      _change_reason: 'Addendum approved: Q1, Q2 and long lead items'
    })
    expect(opts).toEqual({ skipAdminOnlyLock: true })
    expect(rawUpdates.some((u) => u.table === 'workflows')).toBe(false)
  })

  it('falls back to the raw write when the items service refuses', async () => {
    updateOne.mockRejectedValueOnce(new Error('Forbidden'))
    const r = await applyAddendumApproval('add-1', 'approver', { allowedFromStatuses: ['draft'] })
    expect(r.ok).toBe(true)
    const raw = rawUpdates.find((u) => u.table === 'workflows')
    expect(raw?.patch.requisition_amount).toBe(16858265.51)
  })

  it('writes raw when no person approved (machine move)', async () => {
    const r = await applyAddendumApproval('add-1', null, { allowedFromStatuses: ['draft'] })
    expect(r.ok).toBe(true)
    expect(updateOne).not.toHaveBeenCalled()
    expect(rawUpdates.find((u) => u.table === 'workflows')?.patch.requisition_amount).toBe(
      16858265.51
    )
  })
})
