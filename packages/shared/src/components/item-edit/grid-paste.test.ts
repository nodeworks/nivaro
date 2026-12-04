import { describe, expect, it } from 'vitest'
import {
  parsePastedRows,
  pastedNumber,
  pasteKindOf,
  pasteRowsConfig,
  planPastedRows,
  textsToMatch
} from './grid-paste'

const config = pasteRowsConfig({
  label: 'Paste from Excel',
  columns: ['sow_item', 'quantity'],
  match: { sow_item: 'sow_code' }
})!
const kinds = { sow_item: 'match', quantity: 'number' } as const
const labels = { sow_item: 'SOW item', quantity: 'Qty' }

describe('pasteRowsConfig', () => {
  it('needs at least one column; drops bad match entries', () => {
    expect(pasteRowsConfig(null)).toBeNull()
    expect(pasteRowsConfig({ columns: [] })).toBeNull()
    expect(pasteRowsConfig({ columns: ['a'], match: { a: 3 } })).toEqual({
      columns: ['a'],
      match: {},
      label: undefined,
      hint: undefined
    })
    expect(config.match).toEqual({ sow_item: 'sow_code' })
  })
})

describe('pastedNumber', () => {
  it('reads figures as people paste them', () => {
    expect(pastedNumber(' 1,250 ')).toBe(1250)
    expect(pastedNumber('$3.50')).toBe(3.5)
    expect(pastedNumber('.5')).toBe(0.5)
    expect(pastedNumber('')).toBeNull()
    expect(pastedNumber('Qty')).toBeNull()
    expect(pastedNumber('1e9')).toBeNull()
  })
})

describe('parsePastedRows', () => {
  it('splits an Excel block, skips a heading row and blank lines', () => {
    const p = parsePastedRows(
      'SOW code\tQty\r\n1001b\t2\r\n\r\n3001A\t1,5\n',
      config.columns,
      kinds,
      labels
    )
    expect(p.headerSkipped).toBe(true)
    expect(p.lines.map((l) => [l.line, l.cells.sow_item, l.cells.quantity, l.problem])).toEqual([
      [2, '1001b', '2', null],
      [4, '3001A', '1,5', null]
    ])
  })

  it('says why a line cannot be a row; falls back to commas or spaces', () => {
    const p = parsePastedRows('1001b,2\n2002b,two\n3003c\n,4', config.columns, kinds, labels)
    expect(p.headerSkipped).toBe(false)
    expect(p.lines.map((l) => l.problem)).toEqual([
      null,
      '“two” is not a number',
      'No qty',
      'Nothing in the first column'
    ])
    const s = parsePastedRows('1001b   2\n2002b 3', config.columns, kinds)
    expect(s.lines.map((l) => [l.cells.sow_item, l.cells.quantity])).toEqual([
      ['1001b', '2'],
      ['2002b', '3']
    ])
  })
})

describe('planPastedRows', () => {
  it('matches codes case-blind, lists unknown and ambiguous codes, never guesses', () => {
    const parsed = parsePastedRows(
      '1001b\t2\nNOPE\t1\ndup\t1\n3001a\t$4\nx\ty',
      config.columns,
      kinds,
      labels
    )
    expect(textsToMatch(parsed, config.match!)).toEqual({
      sow_item: ['1001b', 'NOPE', 'dup', '3001a']
    })
    const plan = planPastedRows(
      parsed,
      config,
      kinds,
      {
        sow_item: [
          { id: 10, sow_code: '1001B' },
          { id: 11, sow_code: '3001a' },
          { id: 12, sow_code: 'DUP' },
          { id: 13, sow_code: 'dup' }
        ]
      },
      labels
    )
    expect(plan.ready).toEqual([
      { line: 1, label: '1001b · 2', row: { sow_item: 10, quantity: 2 } },
      { line: 4, label: '3001a · $4', row: { sow_item: 11, quantity: 4 } }
    ])
    expect(plan.left).toEqual([
      { line: 2, label: 'NOPE · 1', reason: 'No SOW item “NOPE” on this list' },
      { line: 3, label: 'dup · 1', reason: '“dup” names 2 rows — pick it by hand' },
      { line: 5, label: 'x · y', reason: '“y” is not a number' }
    ])
  })
})

describe('pasteKindOf', () => {
  it('numbers by field type, match wins', () => {
    expect(pasteKindOf('decimal', false)).toBe('number')
    expect(pasteKindOf('integer', true)).toBe('match')
    expect(pasteKindOf('string', false)).toBe('text')
  })
})
