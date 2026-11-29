import { describe, expect, it } from 'vitest'
import { crossTuples, keepWithin, planMembershipRows } from './MembershipSetField'

const row = (id: number, value: string | null, value2: string | null = null) => ({
  id,
  values: [value, value2]
})

describe('planMembershipRows', () => {
  it('first pick re-points the blank row instead of creating one', () => {
    expect(planMembershipRows([row(1, null)], [['z1', null]])).toEqual({
      repoint: [{ id: 1, values: ['z1', null] }],
      create: [],
      remove: []
    })
  })

  it('clearing the last pick blanks the row (key never drops out)', () => {
    expect(planMembershipRows([row(1, 'z1')], [[null, null]])).toEqual({
      repoint: [{ id: 1, values: [null, null] }],
      create: [],
      remove: []
    })
  })

  it('second dimension = cross product; leftovers deleted', () => {
    const plan = planMembershipRows(
      [row(1, 'z1'), row(2, 'z3'), row(3, 'z5')],
      [
        ['z1', 'com'],
        ['z3', 'com'],
        ['z1', 'gen'],
        ['z3', 'gen']
      ]
    )
    expect(plan.repoint).toHaveLength(3)
    expect(plan.create).toHaveLength(1)
    expect(plan.remove).toEqual([])
  })

  it('keeps rows already right and removes duplicates', () => {
    expect(planMembershipRows([row(1, 'z1', 'com'), row(2, 'z1', 'com')], [['z1', 'com']])).toEqual(
      {
        repoint: [],
        create: [],
        remove: [2]
      }
    )
  })

  it('third side: cross product of three picks', () => {
    const t = crossTuples([new Set(['east']), new Set(), new Set(['hrt', 'chi'])])
    expect(t).toEqual([
      ['east', null, 'hrt'],
      ['east', null, 'chi']
    ])
    const plan = planMembershipRows([{ id: 1, values: ['east', null, null] }], t)
    expect(plan.repoint).toHaveLength(1)
    expect(plan.create).toHaveLength(1)
  })
})

describe('keepWithin', () => {
  const parentOf = new Map<string, string | null>([
    ['hrt', 'west'],
    ['blt', 'east']
  ])
  it('drops regions outside the picked zones', () => {
    expect([...keepWithin(new Set(['hrt', 'blt']), parentOf, new Set(['east']))]).toEqual(['blt'])
  })
  it('keeps every region while no zone is picked', () => {
    expect(keepWithin(new Set(['hrt', 'blt']), parentOf, new Set()).size).toBe(2)
  })
})
