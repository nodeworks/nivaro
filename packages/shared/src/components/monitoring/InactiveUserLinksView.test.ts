import { describe, expect, it } from 'vitest'
import { sortInactivePeople } from './InactiveUserLinksView'

const p = (id: string, total: number, suspended_at?: string | null) => ({
  id,
  total,
  user: { suspended_at }
})

const people = [
  p('old', 3, '2026-01-05T10:00:00.000Z'),
  p('none', 50, null),
  p('new', 1, '2026-11-30T10:00:00.000Z'),
  p('older-server', 20),
  p('mid', 8, '2026-06-01T10:00:00.000Z')
]

describe('sortInactivePeople', () => {
  it('most to hand on first by default', () => {
    expect(sortInactivePeople(people, 'work').map((x) => x.id)).toEqual([
      'none',
      'older-server',
      'mid',
      'old',
      'new'
    ])
  })

  it('suspended date, newest first; no date sorts last (most work first among them)', () => {
    expect(sortInactivePeople(people, 'suspended', 'desc').map((x) => x.id)).toEqual([
      'new',
      'mid',
      'old',
      'none',
      'older-server'
    ])
  })

  it('suspended date, oldest first; no date still last', () => {
    expect(sortInactivePeople(people, 'suspended', 'asc').map((x) => x.id)).toEqual([
      'old',
      'mid',
      'new',
      'none',
      'older-server'
    ])
  })

  it('never reorders the list it was given', () => {
    const copy = [...people]
    sortInactivePeople(people, 'suspended', 'asc')
    expect(people).toEqual(copy)
  })
})
