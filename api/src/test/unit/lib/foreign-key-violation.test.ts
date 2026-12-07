import { describe, expect, it } from 'vitest'
import { isForeignKeyViolation } from '../../../lib/foreign-key-violation.js'

describe('isForeignKeyViolation', () => {
  it('knows each database', () => {
    expect(isForeignKeyViolation({ number: 547 })).toBe(true)
    expect(isForeignKeyViolation({ originalError: { info: { number: 547 } } })).toBe(true)
    expect(isForeignKeyViolation({ code: '23503' })).toBe(true)
    expect(isForeignKeyViolation({ errno: 1451 })).toBe(true)
    expect(isForeignKeyViolation({ code: 'ER_ROW_IS_REFERENCED_2' })).toBe(true)
    expect(isForeignKeyViolation({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })).toBe(true)
    expect(isForeignKeyViolation({ errors: [{ number: 547 }] })).toBe(true)
    expect(isForeignKeyViolation({ cause: { code: '23503' } })).toBe(true)
  })

  it('is false for anything else', () => {
    expect(isForeignKeyViolation(null)).toBe(false)
    expect(isForeignKeyViolation(new Error('boom'))).toBe(false)
    expect(isForeignKeyViolation({ number: 2627 })).toBe(false)
    expect(isForeignKeyViolation({ code: '23505' })).toBe(false)
  })
})
