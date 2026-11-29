import { describe, expect, it } from 'vitest'
import { selectAllToggle, stateFilterStates } from './multi-filter-options'

describe('selectAllToggle', () => {
  it('selects every shown option when some are missing', () => {
    expect(selectAllToggle(['a', 'b', 'c'], ['b'])).toEqual({
      allSelected: false,
      next: ['b', 'a', 'c']
    })
  })

  it('clears the shown options once all are picked, keeping picks outside the search', () => {
    expect(selectAllToggle(['a', 'b'], ['x', 'a', 'b'])).toEqual({
      allSelected: true,
      next: ['x']
    })
  })

  it('compares numbers and strings by text', () => {
    expect(selectAllToggle([1, 2], ['1', '2'] as never).allSelected).toBe(true)
  })

  it('never reads an empty list as all selected', () => {
    expect(selectAllToggle([], ['a'])).toEqual({ allSelected: false, next: ['a'] })
  })
})

describe('stateFilterStates', () => {
  const states = [
    { key: 'open', stage_visibility: 'always' },
    { key: 'retired', stage_visibility: 'hide' },
    { key: 'canceled', stage_visibility: 'hide_unless_active' },
    { key: 'legacy' }
  ]

  it('leaves out steps hidden from stages', () => {
    expect(stateFilterStates(states).map((s) => s.key)).toEqual(['open', 'canceled', 'legacy'])
  })

  it('keeps a hidden step that is already picked', () => {
    expect(stateFilterStates(states, ['retired']).map((s) => s.key)).toContain('retired')
  })
})
