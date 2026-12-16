import { describe, expect, it } from 'vitest'
import { formatDisplayValue } from './GroupSection'
import type { CMSField } from './types'

const field = (options: unknown) =>
  ({ field: 'x', interface: 'relation-path', options }) as unknown as CMSField

describe('formatDisplayValue display_format', () => {
  it('reads display_format from object options (the field-config route sends objects)', () => {
    expect(formatDisplayValue(1234.5, field({ display_format: 'currency' }))).toBe(
      (1234.5).toLocaleString(undefined, { style: 'currency', currency: 'USD' })
    )
  })
  it('still reads it from options stored as text', () => {
    expect(formatDisplayValue(0, field('{"display_format":"currency"}'))).toBe(
      (0).toLocaleString(undefined, { style: 'currency', currency: 'USD' })
    )
  })
  it('a field with no options keeps the plain value', () => {
    expect(formatDisplayValue(7, field(null))).toBe('7')
  })
})
