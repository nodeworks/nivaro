import { describe, expect, it } from 'vitest'
import { compareByMatch, naturalCompare, pickerMatchTier } from './picker-rank'

describe('picker option ranking', () => {
  it('puts the exact person first while typing', () => {
    const labels = ['Glo Dendy', 'Robert Dowdrick', 'Robert Goldman', 'Robert Lee', 'Robert Sass']
    expect([...labels].sort((a, b) => compareByMatch(a, b, 'Robert Lee'))[0]).toBe('Robert Lee')
  })

  it('tiers: exact, prefix, word prefixes, contains, other', () => {
    expect(pickerMatchTier('Robert Lee', ' robert  lee ')).toBe(0)
    expect(pickerMatchTier('Robert Leeds', 'robert lee')).toBe(1)
    expect(pickerMatchTier('Lee, Robert', 'rob lee')).toBe(2)
    expect(pickerMatchTier('Mr Robert Lee', 'bert lee')).toBe(3)
    expect(pickerMatchTier('Glo Dendy', 'robert lee')).toBe(4)
  })

  it('keeps label order with no query, and honours descending', () => {
    expect(['b', 'a', 'c'].sort((a, b) => compareByMatch(a, b, ''))).toEqual(['a', 'b', 'c'])
    expect(['b', 'a', 'c'].sort((a, b) => compareByMatch(a, b, '', true))).toEqual(['c', 'b', 'a'])
  })
})

describe('naturalCompare', () => {
  it('orders text A→Z case-blind and numbers as numbers', () => {
    const sorted = ['CIFA 10', 'cifa 9', 'Bravo', 'alpha', '100045', '9887', 'CIFA 2'].sort(
      naturalCompare
    )
    expect(sorted).toEqual(['9887', '100045', 'alpha', 'Bravo', 'CIFA 2', 'cifa 9', 'CIFA 10'])
  })
  it('compareByMatch keeps natural order with no query', () => {
    expect(['10', '9', '1'].sort((a, b) => compareByMatch(a, b, ''))).toEqual(['1', '9', '10'])
  })
})
