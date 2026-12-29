import { beforeEach, describe, expect, it, vi } from 'vitest'

const { tables, overlay } = vi.hoisted(() => ({
  tables: {} as Record<string, any>,
  overlay: vi.fn<(...args: any[]) => any>()
}))
vi.mock('../../../db/index.js', () => ({
  db: (table: string) => {
    const name = table.split(' ')[0]
    const q: any = {}
    for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'join']) q[m] = () => q
    q.select = async () => tables[name] ?? []
    q.first = async () => (tables[name] ?? [])[0]
    return q
  }
}))
vi.mock('../../../services/addendum-render.js', () => ({ buildAddendumRenderOverlay: overlay }))
vi.mock('../../../services/addendum-approve.js', () => ({
  addendumApplyKeys: async () => new Set(['workflow_lines'])
}))

import { pendingAddendumIncrease, proposedIncrease } from '../../../services/addendum-caps.js'

const def = {
  computed_type: 'rollup',
  computed_formula: JSON.stringify({
    sources: [
      {
        related_collection: 'workflow_line_items',
        fk_field: 'workflow',
        aggregate: 'sum',
        value_field: 'amount'
      }
    ],
    parent_filter: { workflow_type: { _neq: 2 } }
  })
}
const parent = { id: 373603, workflow_type: 1, requisition_amount: 79100 }
const base = {
  field: 'requisition_amount',
  parent,
  def,
  aliases: { workflow_line_items: ['workflow_lines'] }
}
const lines = { workflow_lines: [{ amount: 299100 }] }
const over = (amount: unknown, childRowsOverride: Record<string, unknown[]> = lines) => ({
  item: { ...parent, requisition_amount: amount },
  childRowsOverride
})

describe('proposedIncrease', () => {
  it('counts an increase on the lines the figure sums, never a reduction', () => {
    expect(proposedIncrease({ ...base, overlay: over(299100) })).toBe(220000)
    expect(proposedIncrease({ ...base, overlay: over(10) })).toBe(0)
  })
  it('never trusts a value typed for a figure the lines own', () => {
    expect(proposedIncrease({ ...base, overlay: over(9e9, {}) })).toBe(0)
  })
  it('reads the proposed value where the figure is entered by hand (a CAR)', () => {
    const car = { ...parent, workflow_type: 2 }
    expect(proposedIncrease({ ...base, parent: car, overlay: over(100000, {}) })).toBe(20900)
  })
})

describe('pendingAddendumIncrease', () => {
  const ask = () => pendingAddendumIncrease('workflows', 373603, 'requisition_amount')
  const run = (is_initial: boolean, completed_at: unknown = null) => {
    tables.nivaro_workflow_instances = [{ item: 'A1', is_initial, completed_at }]
  }
  beforeEach(() => {
    overlay.mockReset().mockResolvedValue(over(299100))
    tables.nivaro_addendums = [{ id: 'a1', status: 'draft' }]
    tables.nivaro_workflow_instances = []
    tables.workflows = [parent]
    tables.nivaro_fields = [def]
    tables.nivaro_relations = [
      { many_collection: 'workflow_line_items', one_field: 'workflow_lines' }
    ]
  })

  it('counts a submitted addendum, judged on what approval would apply', async () => {
    run(false)
    expect(await ask()).toBe(220000)
    expect(overlay).toHaveBeenCalledWith('workflows', parent, 'a1', new Set(['workflow_lines']))
  })
  it('ignores a draft: no run, or still on its first step', async () => {
    expect(await ask()).toBe(0)
    run(true)
    expect(await ask()).toBe(0)
  })
  it('ignores one whose run has ended (canceled, completed)', async () => {
    run(false, '2026-12-01')
    expect(await ask()).toBe(0)
  })
  it('counts one in review without a pipeline', async () => {
    tables.nivaro_addendums = [{ id: 'a1', status: 'review' }]
    expect(await ask()).toBe(220000)
  })
})
