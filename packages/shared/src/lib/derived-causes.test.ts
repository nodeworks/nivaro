import { describe, expect, it } from 'vitest'
import { midSentence } from './derived-causes'

describe('midSentence keeps acronyms (PlanGrid labels)', () => {
  it('lowercases plain words only', () => {
    expect(midSentence('FA plan')).toBe('FA plan')
    expect(midSentence('Forecast')).toBe('forecast')
    expect(midSentence('PO Actuals')).toBe('PO actuals')
  })
})
