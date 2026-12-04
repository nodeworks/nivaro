import { beforeEach, describe, expect, it } from 'vitest'
import {
  changedSince,
  duplicateValues,
  gridToolsConfig,
  groupNameOf,
  offeredGroupViews,
  peekUndo,
  popUndo,
  pushUndo,
  resetUndo,
  rowLimitErrors,
  undoKey
} from './grid-tools'

describe('gridToolsConfig', () => {
  it('is all off for a grid that names none of the options', () => {
    expect(gridToolsConfig({ paste_rows: {} })).toEqual({
      groupViews: [],
      duplicate: null,
      limits: [],
      undo: false
    })
  })

  it('reads group views, dropping unusable ones', () => {
    const t = gridToolsConfig({
      group_views: [
        { label: 'By site', by: 'site.name', empty_label: 'Bid site' },
        { label: 'By zone', by: 'zone_name', min_groups: 2 },
        { label: 'Bad', by: 'x; drop table' },
        { by: 'no_label' },
        'nonsense'
      ]
    })
    expect(t.groupViews).toEqual([
      { label: 'By site', by: 'site.name', empty_label: 'Bid site' },
      { label: 'By zone', by: 'zone_name', min_groups: 2 }
    ])
  })

  it('reads duplicate, limits and undo', () => {
    const t = gridToolsConfig({
      row_duplicate: { omit: ['line_number'] },
      row_limits: [
        { field: 'quantity', from: 'sow_item', min: 'qty_min', whole: 'qty_whole' },
        { field: 'quantity', from: 'sow_item' }
      ],
      undo_last: true
    })
    expect(t.duplicate).toEqual({ label: 'Duplicate', omit: ['line_number'] })
    expect(t.limits).toEqual([
      { field: 'quantity', from: 'sow_item', min: 'qty_min', whole: 'qty_whole' }
    ])
    expect(t.undo).toBe(true)
    expect(gridToolsConfig({ row_duplicate: true }).duplicate?.label).toBe('Duplicate')
  })
})

describe('group views', () => {
  it('names a row by its plain value, its resolved path, or the empty label', () => {
    expect(groupNameOf({ zone_name: ' Zone 3 ' }, { by: 'zone_name' })).toBe('Zone 3')
    expect(groupNameOf({}, { by: 'site.name' }, { 'site.name': 'Philly' })).toBe('Philly')
    expect(groupNameOf({}, { by: 'site.name', empty_label: 'Bid site' }, {})).toBe('Bid site')
    expect(groupNameOf({ zone_name: null }, { by: 'zone_name' })).toBe('Uncategorized')
  })

  it('offers a min_groups view only when the rows make that many groups', () => {
    const views = [
      { label: 'By zone', by: 'zone_name', min_groups: 2 },
      { label: 'By category', by: 'core_category.name' }
    ]
    const one = [{ zone_name: 'A' }, { zone_name: 'A' }]
    const two = [{ zone_name: 'A' }, { zone_name: 'B' }]
    expect(offeredGroupViews(views, one, () => null, true).map((v) => v.label)).toEqual([
      'By category'
    ])
    expect(offeredGroupViews(views, two, () => null, true)).toHaveLength(2)
  })

  it('holds back a dotted min_groups view until its paths are resolved', () => {
    const views = [{ label: 'By site', by: 'site.name', min_groups: 2 }]
    expect(offeredGroupViews(views, [{}], () => null, false)).toEqual([])
  })
})

describe('duplicateValues', () => {
  it('copies typed values, never ids, locked or omitted columns', () => {
    const row = {
      id: 9,
      sow_item: { id: 4, sow_code: '1002a' },
      quantity: 3,
      ext_total: 120,
      line_number: 2,
      device_name: 'R1'
    }
    const cols = [
      { field: 'sow_item', locked: false },
      { field: 'quantity', locked: false },
      { field: 'ext_total', locked: true },
      { field: 'line_number', locked: false },
      { field: 'device_name', locked: false }
    ]
    expect(duplicateValues(row, cols, ['line_number'])).toEqual({
      sow_item: 4,
      quantity: 3,
      device_name: 'R1'
    })
  })
})

describe('rowLimitErrors', () => {
  const limits = [
    {
      field: 'quantity',
      from: 'sow_item',
      min: 'qty_min',
      max: 'qty_max',
      whole: 'qty_whole',
      name: 'sow_code'
    }
  ]
  const sows: Record<string, Record<string, unknown>> = {
    '4': { sow_code: '1002a', qty_min: 2, qty_max: 10, qty_whole: true },
    '5': { sow_code: '2001', qty_min: null, qty_max: null, qty_whole: false }
  }
  const related = (_f: string, id: string) => sows[id]
  const label = (f: string) => (f === 'quantity' ? 'Qty' : 'SOW item')

  it('passes a value inside the limits and a row with no limits', () => {
    expect(rowLimitErrors({ sow_item: 4, quantity: 3 }, limits, related, label)).toEqual([])
    expect(rowLimitErrors({ sow_item: 5, quantity: 0.5 }, limits, related, label)).toEqual([])
  })

  it('names the related row and the rule it breaks', () => {
    expect(rowLimitErrors({ sow_item: { id: 4 }, quantity: 1 }, limits, related, label)).toEqual([
      { field: 'quantity', message: '1002a takes a qty of a whole number between 2 and 10.' }
    ])
    expect(rowLimitErrors({ sow_item: 4, quantity: 2.5 }, limits, related, label)).toHaveLength(1)
    expect(rowLimitErrors({ sow_item: 4, quantity: 11 }, limits, related, label)).toHaveLength(1)
  })

  it('does not judge a row whose related row is not read, or an empty value', () => {
    expect(rowLimitErrors({ sow_item: 99, quantity: 1 }, limits, related, label)).toEqual([])
    expect(rowLimitErrors({ sow_item: 4, quantity: '' }, limits, related, label)).toEqual([])
  })
})

describe('undo list', () => {
  beforeEach(() => resetUndo())

  it('keeps the newest change on top, per grid', () => {
    const k = undoKey('lines', 'bid', '7')
    pushUndo(k, { kind: 'add', id: '1', label: 'Added line 1' })
    pushUndo(k, { kind: 'delete', values: { quantity: 2 }, label: 'Removed line 2' })
    expect(peekUndo(k)?.label).toBe('Removed line 2')
    expect(peekUndo(undoKey('lines', 'bid', '8'))).toBeNull()
    popUndo(k)
    expect(peekUndo(k)?.label).toBe('Added line 1')
  })

  it('finds the fields someone changed since the change was made', () => {
    expect(changedSince({ quantity: '5.0000', sow_item: 4 }, { quantity: 5, sow_item: 4 })).toEqual(
      []
    )
    expect(changedSince({ quantity: 6 }, { quantity: 5 })).toEqual(['quantity'])
    expect(changedSince({ sow_item: { id: 4 } }, { sow_item: 4 })).toEqual([])
  })
})
