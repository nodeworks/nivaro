import { describe, expect, it } from 'vitest'
import { isMultipliable, multiplied, parseFactor, rowValues } from './bulk-multiply'

describe('bulk multiply', () => {
  it('number fields only', () => {
    expect(isMultipliable('decimal')).toBe(true)
    expect(isMultipliable('integer')).toBe(true)
    expect(isMultipliable('string')).toBe(false)
    expect(isMultipliable(null)).toBe(false)
  })
  it('reads a factor as typed', () => {
    expect(parseFactor('1.5')).toBe(1.5)
    expect(parseFactor('×2')).toBe(2)
    expect(parseFactor('x 3')).toBe(3)
    expect(parseFactor('.5')).toBe(0.5)
    expect(parseFactor('0')).toBeNull()
    expect(parseFactor('-2')).toBeNull()
    expect(parseFactor('abc')).toBeNull()
    expect(parseFactor('')).toBeNull()
  })
  it('rounds per field type, skips an empty figure', () => {
    expect(multiplied(3, 1.5, 'decimal')).toBe(4.5)
    expect(multiplied('0.3333', 3, 'decimal')).toBe(0.9999)
    expect(multiplied(3, 1.5, 'integer')).toBe(5)
    expect(multiplied(null, 2, 'decimal')).toBeNull()
    expect(multiplied('', 2, 'decimal')).toBeNull()
  })
  it('each row keeps its own figure scaled; a row with none is left alone', () => {
    const t = (f: string) => (f === 'quantity' ? 'decimal' : 'string')
    expect(rowValues({ note: 'x' }, { quantity: 2 }, { quantity: 4 }, t)).toEqual({
      note: 'x',
      quantity: 8
    })
    expect(rowValues({}, { quantity: 2 }, { quantity: null }, t)).toEqual({})
    expect(rowValues({ a: 1 }, undefined, {}, t)).toEqual({ a: 1 })
  })
})
