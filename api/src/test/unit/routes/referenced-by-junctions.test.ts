import { describe, expect, it } from 'vitest'
import { junctionLinksInto } from '../../../routes/referenced-by.js'

// EFP's relation rows (prod, 2026-12-10): a purchase order's workflows are linked through
// workflow_purchase_orders_junction. Search showed the workflow; the PO page's "Referenced by"
// skipped every junction and showed only the line items.
const ROWS = [
  {
    many_collection: 'workflow_purchase_orders_junction',
    many_field: 'workflow',
    one_collection: 'workflows',
    one_field: 'purchase_orders',
    junction_field: 'purchase_order'
  },
  {
    many_collection: 'workflow_purchase_orders_junction',
    many_field: 'purchase_order',
    one_collection: 'purchase_orders',
    one_field: 'workflows',
    junction_field: 'workflow'
  },
  {
    many_collection: 'line_items',
    many_field: 'purchase_order',
    one_collection: 'purchase_orders',
    one_field: 'line_items',
    junction_field: null
  }
]

describe('referenced-by many-to-many links', () => {
  it('finds a purchase order’s workflows through the junction', () => {
    expect(junctionLinksInto('purchase_orders', ROWS)).toEqual([
      {
        junction: 'workflow_purchase_orders_junction',
        here: 'purchase_order',
        there: 'workflow',
        target: 'workflows',
        via: 'purchase_orders'
      }
    ])
  })

  it('works from the other side too', () => {
    expect(junctionLinksInto('workflows', ROWS).map((l) => [l.target, l.here])).toEqual([
      ['purchase_orders', 'workflow']
    ])
  })

  it('skips a half pair, system tables and unsafe names', () => {
    expect(junctionLinksInto('purchase_orders', [ROWS[1]])).toEqual([])
    const sys = ROWS.slice(0, 2).map((r) => ({
      ...r,
      one_collection: r.one_collection === 'workflows' ? 'nivaro_users' : r.one_collection
    }))
    expect(junctionLinksInto('purchase_orders', sys)).toEqual([])
    const bad = ROWS.slice(0, 2).map((r) => ({ ...r, many_field: `${r.many_field}; drop` }))
    expect(junctionLinksInto('purchase_orders', bad)).toEqual([])
  })
})
