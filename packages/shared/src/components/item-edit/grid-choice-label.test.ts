import { describe, expect, it } from 'vitest'
import { fieldChoiceLabel } from './helpers'
import { summaryChoiceLabel } from './SummaryPanel'

// Bids walk L2: the line grid's "All columns" view showed a select field's stored value
// (`matrix`) instead of its choice label ("Matrix pricing").
const options = {
  choices: [
    { text: 'Matrix pricing', value: 'matrix' },
    { text: '$t:fixed-price', value: 'fixed' },
    { text: 'One', value: 1 }
  ]
}

describe('fieldChoiceLabel', () => {
  it('names a stored choice by its label', () => {
    expect(fieldChoiceLabel(options, 'matrix')).toBe('Matrix pricing')
    expect(fieldChoiceLabel(JSON.stringify(options), 'matrix')).toBe('Matrix pricing')
    expect(fieldChoiceLabel(options, 'fixed')).toBe('Fixed Price')
    expect(fieldChoiceLabel(options, '1')).toBe('One')
  })
  it('labels each value of a multi-select', () => {
    expect(fieldChoiceLabel(options, ['matrix', 'fixed'])).toBe('Matrix pricing, Fixed Price')
    expect(fieldChoiceLabel(options, '["matrix","nope"]')).toBe('Matrix pricing, nope')
  })
  it('is null when there is nothing to name', () => {
    expect(fieldChoiceLabel(options, 'other')).toBe(null)
    expect(fieldChoiceLabel({}, 'matrix')).toBe(null)
    expect(fieldChoiceLabel(null, 'matrix')).toBe(null)
    expect(fieldChoiceLabel(options, null)).toBe(null)
    expect(fieldChoiceLabel(options, '')).toBe(null)
  })
  it('the Summary twin reads the same', () => {
    expect(summaryChoiceLabel(options, 'matrix')).toBe('Matrix pricing')
    expect(summaryChoiceLabel(options, 'other')).toBe(null)
  })
})
