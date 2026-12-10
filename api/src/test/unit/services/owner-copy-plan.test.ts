import { describe, expect, it } from 'vitest'
import {
  type CopyGroup,
  type CopyRequest,
  copyPlanEmpty,
  copyPlanHash,
  filterKey,
  planOwnerCopy,
  retarget
} from '../../../services/owner-copy-plan.js'

// Copy a project's owner overrides to another project: the plan (pure).

const ZONE = 'zone.name'
const PROJ = 'project.number'
const S1 = 'STATE-1'
const S2 = 'STATE-2'

function g(
  id: string,
  state: string,
  zone: string,
  project: string | null,
  users: string[],
  extra: Partial<CopyGroup> = {}
): CopyGroup {
  return {
    id,
    state,
    name: null,
    filters: [
      { field: ZONE, op: 'eq', value: zone, id_value: 1 },
      ...(project ? [{ field: PROJ, op: 'eq', value: project, id_value: 10 }] : [])
    ],
    is_default: false,
    sort: 0,
    priority: 0,
    max_wip: null,
    users,
    teams: [],
    ...extra
  }
}

const req = (over: Partial<CopyRequest> = {}): CopyRequest => ({
  field: PROJ,
  rowField: ZONE,
  from: 'P-100',
  to: 'P-200',
  toIdValue: 20,
  mode: 'skip',
  ...over
})

describe('planOwnerCopy', () => {
  it('creates one target override per source override, project value swapped', () => {
    const groups = [
      g('base-east', S1, 'East', null, ['u-base']),
      g('src-east-1', S1, 'East', 'P-100', ['u-ann', 'u-bob'], { priority: 2, max_wip: 5 }),
      g('src-west-2', S2, 'West', 'P-100', [], { teams: [7] }),
      g('other', S1, 'East', 'P-300', ['u-zed'])
    ]
    const plan = planOwnerCopy(groups, req())
    expect(plan.counts).toMatchObject({
      create: 2,
      replace: 0,
      skip: 0,
      same: 0,
      multiple: 0,
      source_groups: 2
    })
    const east = plan.items.find((i) => i.row_value === 'East')
    expect(east).toMatchObject({
      action: 'create',
      state: S1,
      source_group_id: 'SRC-EAST-1',
      target_group_id: null,
      priority: 2,
      max_wip: 5,
      users: ['U-ANN', 'U-BOB']
    })
    expect(east?.filters).toEqual([
      { field: ZONE, op: 'eq', value: 'East', id_value: 1 },
      { field: PROJ, op: 'eq', value: 'P-200', id_value: 20 }
    ])
    expect(plan.items.find((i) => i.row_value === 'West')).toMatchObject({ teams: [7], users: [] })
    expect(copyPlanEmpty(plan)).toBe(false)
  })

  it('never reads base groups or other projects as source', () => {
    const plan = planOwnerCopy(
      [g('base', S1, 'East', null, ['u']), g('o', S1, 'East', 'P-9', ['u'])],
      req()
    )
    expect(plan.items).toEqual([])
    expect(copyPlanEmpty(plan)).toBe(true)
  })

  it('skip (default): a cell the target already overrides keeps its owners', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann']),
      g('tgt', S1, 'East', 'P-200', ['u-cat'])
    ]
    const plan = planOwnerCopy(groups, req())
    expect(plan.items).toHaveLength(1)
    expect(plan.items[0]).toMatchObject({
      action: 'skip',
      target_group_id: 'TGT',
      current_users: ['U-CAT'],
      users: ['U-ANN']
    })
    expect(copyPlanEmpty(plan)).toBe(true)
  })

  it('replace: the target group gets the source owners and keeps its own priority', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann'], { priority: 1 }),
      g('tgt', S1, 'East', 'P-200', ['u-cat'], { priority: 6 })
    ]
    const plan = planOwnerCopy(groups, req({ mode: 'replace' }))
    expect(plan.items[0]).toMatchObject({
      action: 'replace',
      target_group_id: 'TGT',
      target_groups: 1,
      users: ['U-ANN'],
      current_priority: 6,
      priority: 6
    })
    expect(plan.counts.replace).toBe(1)
  })

  it('a different priority alone is no change: same owners = same', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann'], { priority: 1 }),
      g('tgt', S1, 'East', 'P-200', ['u-ann'], { priority: 6 })
    ]
    const plan = planOwnerCopy(groups, req({ mode: 'replace' }))
    expect(plan.items[0].action).toBe('same')
    expect(copyPlanEmpty(plan)).toBe(true)
  })

  it('a target cell with two groups for the same filters: multiple, left alone in either mode', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann']),
      g('tgt-a', S1, 'East', 'P-200', ['u-ann'], { priority: 2 }),
      g('tgt-b', S1, 'East', 'P-200', ['u-cat'], { priority: 1 })
    ]
    for (const mode of ['skip', 'replace'] as const) {
      const plan = planOwnerCopy(groups, req({ mode }))
      expect(plan.items[0]).toMatchObject({
        action: 'multiple',
        target_group_id: 'TGT-B',
        target_groups: 2
      })
      expect(plan.counts.multiple).toBe(1)
      expect(copyPlanEmpty(plan)).toBe(true)
    }
  })

  it('same owners on the target = nothing to do, in either mode', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann']),
      g('tgt', S1, 'East', 'P-200', ['U-ANN'])
    ]
    for (const mode of ['skip', 'replace'] as const) {
      const plan = planOwnerCopy(groups, req({ mode }))
      expect(plan.items[0].action).toBe('same')
      expect(copyPlanEmpty(plan)).toBe(true)
    }
  })

  it('a target override in another cell (other step or other filters) is no conflict', () => {
    const groups = [
      g('src', S1, 'East', 'P-100', ['u-ann']),
      g('tgt-other-step', S2, 'East', 'P-200', ['u-cat']),
      g('tgt-other-zone', S1, 'West', 'P-200', ['u-cat'])
    ]
    const plan = planOwnerCopy(groups, req())
    expect(plan.items.map((i) => i.action)).toEqual(['create'])
  })

  it('two source groups on one cell: the winner (lowest priority) is copied once', () => {
    const groups = [
      g('src-b', S1, 'East', 'P-100', ['u-b'], { priority: 3 }),
      g('src-a', S1, 'East', 'P-100', ['u-a'], { priority: 1 })
    ]
    const plan = planOwnerCopy(groups, req())
    expect(plan.items).toHaveLength(1)
    expect(plan.items[0].source_group_id).toBe('SRC-A')
    expect(plan.duplicates).toEqual(['SRC-B'])
  })

  it('keeps other context filters as they are', () => {
    const src = g('src', S1, 'East', 'P-100', ['u'])
    src.filters.push({ field: 'project.type', op: 'eq', value: 'Retail' })
    const out = retarget(src.filters, PROJ, 'P-100', 'P-200', 20)
    expect(out.find((f) => f.field === 'project.type')?.value).toBe('Retail')
    expect(filterKey(out)).toBe(
      filterKey([...out].reverse()) // order-free
    )
  })

  it('the hash moves with the matrix, the mode and the target', () => {
    const groups = [g('src', S1, 'East', 'P-100', ['u'])]
    const r = req()
    const plan = planOwnerCopy(groups, r)
    const h = copyPlanHash('m1', r, plan)
    expect(h).toMatch(/^[a-f0-9]{64}$/)
    expect(copyPlanHash('m1', r, plan)).toBe(h)
    expect(copyPlanHash('m2', r, plan)).not.toBe(h)
    expect(copyPlanHash('m1', { ...r, mode: 'replace' }, plan)).not.toBe(h)
    expect(copyPlanHash('m1', { ...r, to: 'P-201' }, plan)).not.toBe(h)
  })
})
