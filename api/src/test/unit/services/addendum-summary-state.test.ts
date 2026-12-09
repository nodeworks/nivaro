import { describe, expect, it, vi } from 'vitest'

// Every addendum still in its approvals is stored as status 'draft'; lists
// must name where its PIPELINE stands ("Waiting on PO"), never "draft".

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))
vi.mock('../../../services/db-batch.js', () => ({
  selectInChunks: async (ids: string[], _n: number, fn: (c: string[]) => unknown) => fn(ids),
  whereInList: (qb: unknown) => qb
}))

import { addendumSummaryBatch } from '../../../services/addendum-summary.js'

function fakeDb() {
  return ((table: string) => {
    const q: Record<string, any> = {}
    for (const m of ['where', 'modify', 'orderBy', 'join']) q[m] = () => q
    q.select = () =>
      table === 'nivaro_addendums'
        ? q
        : Promise.resolve([{ item: 'a2edfaaf', key: 'waiting_on_po', label: 'Waiting on PO' }])
    q.then = (res: (v: unknown) => unknown) =>
      Promise.resolve([
        {
          id: 'A2EDFAAF',
          parent_id: '371403',
          title: 'Requested wrong vendor',
          status: 'draft',
          cost_impact: -2595,
          created_at: '2026-11-10T18:42:52Z'
        },
        {
          id: 'OLD',
          parent_id: '9',
          title: 'x',
          status: 'approved',
          cost_impact: null,
          created_at: null
        }
      ]).then(res)
    return q
  }) as never
}

describe('addendumSummaryBatch — pipeline state', () => {
  it("names the latest addendum's pipeline state", async () => {
    const m = await addendumSummaryBatch('workflows', ['371403', '9'], fakeDb())
    expect(m.get('371403')?.latest).toMatchObject({
      status: 'draft',
      workflow_state: { key: 'waiting_on_po', label: 'Waiting on PO' }
    })
    expect(m.get('371403')?.active).toBe(1)
    expect(m.get('9')?.latest?.workflow_state).toBeNull()
  })
})

describe('addendumSummaryBatch — completed addendums', () => {
  function rowsDb(rows: Array<Record<string, unknown>>) {
    return ((table: string) => {
      const q: Record<string, any> = {}
      for (const m of ['where', 'modify', 'orderBy', 'join']) q[m] = () => q
      q.select = () => (table === 'nivaro_addendums' ? q : Promise.resolve([]))
      q.then = (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res)
      return q
    }) as never
  }

  it('counts only approved addendums and nets their amounts', async () => {
    const m = await addendumSummaryBatch(
      'workflows',
      ['1'],
      rowsDb([
        {
          id: 'c',
          parent_id: '1',
          status: 'draft',
          previous_amount: 80,
          new_amount: 500,
          created_at: '2026-12-03T00:00:00Z'
        },
        {
          id: 'b',
          parent_id: '1',
          status: 'approved',
          previous_amount: 100,
          new_amount: 80,
          created_at: '2026-12-02T00:00:00Z'
        },
        {
          id: 'a',
          parent_id: '1',
          status: 'approved',
          previous_amount: 0,
          new_amount: 100,
          created_at: '2026-12-01T00:00:00Z'
        },
        {
          id: 'r',
          parent_id: '1',
          status: 'rejected',
          previous_amount: 80,
          new_amount: 1,
          created_at: '2026-11-30T00:00:00Z'
        }
      ])
    )
    expect(m.get('1')).toMatchObject({ total: 4, active: 1, completed: 2, completed_net: 80 })
  })

  it('reads a missing amount as 0 and keeps cents exact', async () => {
    const m = await addendumSummaryBatch(
      'workflows',
      ['2', '3'],
      rowsDb([
        {
          id: 'x',
          parent_id: '2',
          status: 'approved',
          previous_amount: null,
          new_amount: null,
          created_at: null
        },
        {
          id: 'y',
          parent_id: '3',
          status: 'approved',
          previous_amount: '0.1',
          new_amount: '0.3',
          created_at: null
        },
        {
          id: 'z',
          parent_id: '3',
          status: 'approved',
          previous_amount: '0.3',
          new_amount: '0.2',
          created_at: null
        }
      ])
    )
    expect(m.get('2')).toMatchObject({ completed: 1, completed_net: 0 })
    expect(m.get('3')?.completed_net).toBe(0.1)
  })

  it('a record with only in-flight addendums has none completed', async () => {
    const m = await addendumSummaryBatch(
      'workflows',
      ['4'],
      rowsDb([
        {
          id: 'w',
          parent_id: '4',
          status: 'draft',
          previous_amount: 1,
          new_amount: 2,
          created_at: null
        }
      ])
    )
    expect(m.get('4')).toMatchObject({ completed: 0, completed_net: 0, active: 1 })
  })
})
