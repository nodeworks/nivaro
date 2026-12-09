import { describe, expect, it } from 'vitest'
import {
  groupSplitRows,
  junctionKeys,
  splitDefOf,
  splitSuffix
} from '../../../services/erp-split.js'

describe('splitDefOf', () => {
  it('reads a junction split and a field split', () => {
    expect(
      splitDefOf({
        split: {
          list: 'materials',
          record_field: 'supporting_warehouse',
          junction: { table: 'j', row_fk: 'row_id', value: 'warehouses_id' }
        }
      })
    ).toEqual({
      list: 'materials',
      record_field: 'supporting_warehouse',
      field: undefined,
      junction: { table: 'j', row_fk: 'row_id', value: 'warehouses_id' }
    })
    expect(
      splitDefOf({ split: { list: 'lines', record_field: 'wh', field: 'warehouse' } })
    ).toEqual({ list: 'lines', record_field: 'wh', field: 'warehouse', junction: undefined })
  })
  it('is null without a list, a record field or a way to group', () => {
    expect(splitDefOf({})).toBeNull()
    expect(splitDefOf({ split: { list: 'materials', field: 'w' } })).toBeNull()
    expect(splitDefOf({ split: { record_field: 'w', field: 'w' } })).toBeNull()
    expect(splitDefOf({ split: { list: 'materials', record_field: 'w' } })).toBeNull()
  })
})

describe('groupSplitRows — the record’s own warehouse first, then the others', () => {
  const rows = [
    { id: 1, wh: 9 },
    { id: 2, wh: 8 },
    { id: 3, wh: null },
    { id: 4, wh: 9 },
    { id: 5, wh: 10 }
  ]
  it('IR on ILJOL (9) with an ININD (8) line: 9 keeps the reference, 8 and 10 follow', () => {
    const g = groupSplitRows(rows, (r) => r.wh, 9)
    expect(g.map((x) => x.key)).toEqual(['9', '8', '10'])
    expect(g[0].rows.map((r) => r.id)).toEqual([1, 3, 4])
    expect(g[1].rows.map((r) => r.id)).toEqual([2])
  })
  it('one warehouse is one group', () => {
    const g = groupSplitRows(
      [
        { id: 1, wh: 9 },
        { id: 2, wh: null }
      ],
      (r) => r.wh,
      9
    )
    expect(g).toHaveLength(1)
    expect(g[0].rows).toHaveLength(2)
  })
  it('a record warehouse no line uses: the lines’ warehouses only', () => {
    const g = groupSplitRows([{ id: 1, wh: 8 }], (r) => r.wh, 9)
    expect(g.map((x) => x.key)).toEqual(['8'])
  })
  it('no rows, no groups', () => {
    expect(groupSplitRows([], () => 1, 9)).toEqual([])
  })
})

describe('splitSuffix', () => {
  it("'' for the record's own, then 1, 2 — MM27INV-12345 then MM27INV-123451", () => {
    expect(splitSuffix(0)).toBe('')
    expect(splitSuffix(1)).toBe('1')
    expect(splitSuffix(2)).toBe('2')
    expect(`MM27INV-12345${splitSuffix(1)}`).toBe('MM27INV-123451')
  })
})

describe('junctionKeys', () => {
  it('a row with several junction rows belongs to the lowest value', () => {
    const k = junctionKeys([
      { row: 1, value: 9 },
      { row: 2, value: 8 },
      { row: 2, value: 6 },
      { row: 3, value: null }
    ])
    expect(k.get('1')).toBe('9')
    expect(k.get('2')).toBe('6')
    expect(k.has('3')).toBe(false)
  })
})
