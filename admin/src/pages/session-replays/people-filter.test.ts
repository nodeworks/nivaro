import { describe, expect, it } from 'vitest'
import { filterPeople } from './people-filter'

const people = [
  { user: 'a1a3715b-9c9f', name: 'Charles Detwiler' },
  { user: '7a0411f3-c687', name: 'Robert Lee' },
  { user: 'bb00-1', name: 'José Álvarez' }
]

describe('filterPeople', () => {
  it('keeps everyone for an empty box', () => {
    expect(filterPeople(people, '  ')).toHaveLength(3)
  })
  it('matches every word of the name, any order and case', () => {
    expect(filterPeople(people, 'detw char').map((p) => p.name)).toEqual(['Charles Detwiler'])
    expect(filterPeople(people, 'LEE')).toEqual([people[1]])
  })
  it('ignores accents', () => {
    expect(filterPeople(people, 'jose alvarez')).toEqual([people[2]])
  })
  it('matches the start of a user id', () => {
    expect(filterPeople(people, 'A1A3715B')).toEqual([people[0]])
  })
  it('finds nobody for a word that is not in the name', () => {
    expect(filterPeople(people, 'charles lee')).toEqual([])
  })
})
