import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))

import { pendingIncreaseOf } from '../../../services/addendum-caps.js'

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
const aliases = { workflow_line_items: ['workflow_lines'] }
const add = (data: unknown, previous_amount: unknown, new_amount: unknown) => ({
  data: JSON.stringify(data),
  previous_amount,
  new_amount
})
const base = {
  field: 'requisition_amount',
  parent: { id: 373603, workflow_type: 1, requisition_amount: 79100 },
  def,
  aliases
}

describe('pendingIncreaseOf', () => {
  it('counts an increase proposed on the lines the figure sums', () => {
    const addendums = [add({ workflow_lines: [{ amount: 299100 }] }, 79100, 299100)]
    expect(pendingIncreaseOf({ ...base, addendums })).toBe(220000)
  })

  it('adds several open increases and ignores a pending reduction', () => {
    const addendums = [
      add({ workflow_lines: [{}] }, 100, 150),
      add({ workflow_lines: [{}] }, '100', '125.5'),
      add({ workflow_lines: [{}] }, 100, 0)
    ]
    expect(pendingIncreaseOf({ ...base, addendums })).toBe(75.5)
  })

  it('ignores addendums that change something else, hold no amounts or bad JSON', () => {
    const addendums = [
      add({ name: 'x' }, 100, 900),
      add({ workflow_lines: [{}] }, null, null),
      { data: '{', previous_amount: 1, new_amount: 9 }
    ]
    expect(pendingIncreaseOf({ ...base, addendums })).toBe(0)
  })

  it('never trusts a typed value for a figure the lines own', () => {
    expect(
      pendingIncreaseOf({ ...base, addendums: [add({ requisition_amount: 9e9 }, null, null)] })
    ).toBe(0)
  })

  it('reads the proposed value where the figure is entered by hand (a CAR)', () => {
    const parent = { ...base.parent, workflow_type: 2 }
    const addendums = [add({ requisition_amount: 100000 }, null, null)]
    expect(pendingIncreaseOf({ ...base, parent, addendums })).toBe(20900)
  })
})
