import { describe, expect, it } from 'vitest'
import { compareRowValues, sortRowsByField } from './row-sort'

describe('sortRowsByField', () => {
  it('puts addendum lines (stored in id order, numbers as strings) in line order', () => {
    // PW26-75689: line 51 was created right after line 1, so the addendum's
    // proposed set listed it second
    const proposed = [
      { id: 433788, line_number: 1 },
      { id: 433789, line_number: '51' },
      { id: 433790, line_number: '2' },
      { id: 433791, line_number: 52 },
      { id: 433792, line_number: '3' }
    ]
    expect(sortRowsByField(proposed, 'line_number', 'asc').map((r) => r.id)).toEqual([
      433788, 433790, 433792, 433789, 433791
    ])
  })

  it('sorts numeric strings as numbers, not text ("10" after "9")', () => {
    const rows = [{ n: '10' }, { n: '9' }, { n: '100' }]
    expect(sortRowsByField(rows, 'n', 'asc').map((r) => r.n)).toEqual(['9', '10', '100'])
    expect(sortRowsByField(rows, 'n', 'desc').map((r) => r.n)).toEqual(['100', '10', '9'])
  })

  it('keeps rows without a value last and leaves the list alone with no sort field', () => {
    const rows = [{ n: null }, { n: 2 }, { n: undefined }, { n: 1 }]
    expect(sortRowsByField(rows, 'n', 'asc').map((r) => r.n)).toEqual([1, 2, null, undefined])
    expect(sortRowsByField(rows, undefined, 'asc')).toBe(rows)
  })

  it('compares text case-insensitively', () => {
    expect(compareRowValues('abc', 'ABD', 'asc')).toBeLessThan(0)
    expect(compareRowValues('b', 'a', 'desc')).toBeLessThan(0)
  })
})
