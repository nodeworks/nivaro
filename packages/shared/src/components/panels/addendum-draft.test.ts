import { describe, expect, it } from 'vitest'
import { isDerivedForRecord } from '../item-edit/live-rollups'
import {
  draftHasWork,
  draftProposes,
  missingRequiredChanges,
  proposedFieldChanges,
  proposedLineChanges
} from './addendum-draft'

const line = {
  id: 446143,
  workflow: 368943,
  quantity: 50000,
  price: 1,
  amount: 50000,
  item_description: 'Labor',
  changed: '2026-05-14T10:31:03.722Z'
}

describe('proposedLineChanges', () => {
  it('pre-filled lines left alone change nothing (workflow 368943)', () => {
    expect(
      proposedLineChanges(
        [{ __prefilled: true, ...line }],
        [{ __prefilled: true, ...line }],
        'workflow'
      )
    ).toBe(0)
  })
  it('Close Out Lines (quantity down) is a change', () => {
    expect(
      proposedLineChanges(
        [{ __prefilled: true, ...line, quantity: 0, amount: 0 }],
        [line],
        'workflow'
      )
    ).toBe(1)
  })
  it('an added and a removed line both count', () => {
    expect(
      proposedLineChanges([{ item_description: 'New', quantity: 1 }], [line], 'workflow')
    ).toBe(2)
  })
  it('a number sent back as text is not a change', () => {
    expect(proposedLineChanges([{ ...line, quantity: '50000' }], [line], 'workflow')).toBe(0)
  })
})

describe('proposedFieldChanges', () => {
  it('skips values equal to the parent and derived fields', () => {
    expect(
      proposedFieldChanges(
        { requisition_amount: 50000, title: 'x', total: 9 },
        { requisition_amount: '50000', title: 'y', total: 1 },
        (f) => f === 'total'
      )
    ).toEqual(['title'])
  })

  // prod 2026-11-25 CR27-81387: Requisition Amount is a rollup of the lines EXCEPT on PUB
  // records (parent_filter workflow_type _neq 2), where it is typed. The sheet judged
  // computed_type alone, dropped it, and 17 PUB addendums stored data {}.
  const requisitionAmount = {
    computed_type: 'rollup',
    computed_formula: JSON.stringify({
      sources: [
        {
          related_collection: 'workflow_line_items',
          fk_field: 'workflow',
          aggregate: 'sum',
          value_field: 'amount',
          filter: { line_type: { _neq: 4 } }
        }
      ],
      parent_filter: { workflow_type: { _neq: 2 } }
    })
  }
  const derivedOn = (parent: Record<string, unknown>) => (f: string) =>
    f === 'requisition_amount' && isDerivedForRecord(requisitionAmount, parent)

  it('keeps a typed amount on a record the rollup does not apply to (PUB)', () => {
    const pub = { workflow_type: 2, requisition_amount: 10000000 }
    expect(proposedFieldChanges({ requisition_amount: 16858265.51 }, pub, derivedOn(pub))).toEqual([
      'requisition_amount'
    ])
  })

  it('still drops the amount where it is summed from the lines (PO)', () => {
    const po = { workflow_type: 1, requisition_amount: 500 }
    expect(proposedFieldChanges({ requisition_amount: 900 }, po, derivedOn(po))).toEqual([])
  })
})

describe('draft verdicts', () => {
  it('typed notes are work but not a proposal', () => {
    const c = { fields: 0, changedFields: [], lines: 0, typed: true }
    expect(draftHasWork(c)).toBe(true)
    expect(draftProposes(c)).toBe(false)
  })
  it('an untouched sheet has neither', () => {
    const c = { fields: 0, changedFields: [], lines: 0, typed: false }
    expect(draftHasWork(c)).toBe(false)
    expect(draftProposes(c)).toBe(false)
  })
})

describe('missingRequiredChanges', () => {
  const label = (f: string) => f.toUpperCase()
  const assignments = [
    { field: 'workflow_lines', overrides: '{"require_change":true}' },
    { field: 'requisition_amount', overrides: { prefill_from_parent: true } },
    { field: 'notes', overrides: { require_change: true }, label_override: 'Why' }
  ]
  it('lists required fields the draft leaves alone, with their labels', () => {
    expect(missingRequiredChanges(assignments, [], label)).toEqual([
      { field: 'workflow_lines', label: 'WORKFLOW_LINES' },
      { field: 'notes', label: 'Why' }
    ])
  })
  it('a changed required field drops off', () => {
    expect(missingRequiredChanges(assignments, ['workflow_lines', 'notes'], label)).toEqual([])
  })
})
