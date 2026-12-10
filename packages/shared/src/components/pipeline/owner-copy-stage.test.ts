import { describe, expect, it } from 'vitest'
import {
  type CopyPlan,
  copySourceOptions,
  planPersonName,
  stagedCellKey,
  stagedGroupsMap
} from './owner-copy-stage'
import type { PipelineOwnerGroup, PipelineOwnerGroupsMap, PipelineState } from './types'

const states = [
  { id: 's-review', key: 'review', label: 'Review' },
  { id: 's-approve', key: 'approve', label: 'Approve' }
] as unknown as PipelineState[]

function grp(id: string, state: string, zone: string, project: string | null): PipelineOwnerGroup {
  return {
    id,
    template: 't',
    state,
    name: null,
    filters: [
      { field: 'zone', op: 'eq', value: zone },
      ...(project ? [{ field: 'project', op: 'eq', value: project }] : [])
    ],
    sort: 0,
    is_default: false,
    priority: 0,
    max_wip: null,
    users: [
      {
        id: 1,
        link_id: 1,
        group: id,
        user: 'u-cat',
        first_name: 'Cat',
        last_name: 'Kim',
        email: 'c@x'
      }
    ],
    teams: []
  }
}

const saved: PipelineOwnerGroupsMap = {
  's-review': [grp('base', 's-review', 'East', null), grp('p100', 's-review', 'East', 'P-100')],
  's-approve': [
    grp('tgt', 's-approve', 'East', 'P-200'),
    grp('p100b', 's-approve', 'West', 'P-100')
  ]
}

const plan = {
  field: 'project',
  from: 'P-100',
  to: 'P-200',
  mode: 'replace',
  row_field: 'zone',
  items: [
    {
      action: 'create',
      state: 'S-REVIEW',
      row_value: 'East',
      source_group_id: 'P100',
      target_group_id: null,
      filters: [
        { field: 'zone', op: 'eq', value: 'East' },
        { field: 'project', op: 'eq', value: 'P-200' }
      ],
      name: null,
      sort: 0,
      priority: 1,
      users: ['U-ANN'],
      teams: [3],
      current_users: [],
      current_teams: [],
      current_priority: null
    },
    {
      action: 'replace',
      state: 'S-APPROVE',
      row_value: 'East',
      source_group_id: 'X',
      target_group_id: 'TGT',
      filters: [],
      name: null,
      sort: 0,
      priority: 2,
      users: ['U-ANN'],
      teams: [],
      current_users: ['U-CAT'],
      current_teams: [],
      current_priority: 0
    },
    {
      action: 'skip',
      state: 'S-APPROVE',
      row_value: 'West',
      source_group_id: 'Y',
      target_group_id: 'Z',
      filters: [],
      name: null,
      sort: 0,
      priority: 0,
      users: [],
      teams: [],
      current_users: [],
      current_teams: [],
      current_priority: 0
    }
  ],
  duplicates: 0,
  counts: { create: 1, replace: 1, skip: 1, same: 0, multiple: 0, source_groups: 3 },
  people: [{ id: 'U-ANN', first_name: 'Ann', last_name: 'Lee', email: 'a@x', inactive: false }],
  teams: [{ id: 3, name: 'Field crew', member_count: 4 }],
  states: [],
  plan_hash: 'h',
  nothing_to_do: false
} as CopyPlan

describe('owner copy stage', () => {
  it('lists the other projects that carry overrides, with counts', () => {
    expect(copySourceOptions(saved, 'project', 'P-200')).toEqual([{ value: 'P-100', groups: 2 }])
    expect(copySourceOptions(saved, 'project', 'P-100')).toEqual([{ value: 'P-200', groups: 1 }])
  })

  it('lays the plan over a copy of the saved matrix, never the saved one', () => {
    const { map, cells } = stagedGroupsMap(saved, plan, states, 't')
    // create: a new group in the right (original-case) state key
    const created = map['s-review'].find((g) => g.id.startsWith('copy:'))
    expect(created?.filters?.[1].value).toBe('P-200')
    expect(created?.users.map((u) => u.first_name)).toEqual(['Ann'])
    expect(created?.teams?.[0]).toMatchObject({ id: 3, name: 'Field crew', member_count: 4 })
    // replace: the target group's owners swapped, its own priority kept
    const tgt = map['s-approve'].find((g) => g.id === 'tgt')
    expect(tgt?.users.map((u) => u.user)).toEqual(['U-ANN'])
    expect(tgt?.priority).toBe(saved['s-approve'][0].priority)
    // the saved map is untouched
    expect(saved['s-review']).toHaveLength(2)
    expect(saved['s-approve'][0].users[0].user).toBe('u-cat')
    expect(cells.get(stagedCellKey('s-review', 'East'))).toBe('create')
    expect(cells.get(stagedCellKey('s-approve', 'West'))).toBe('skip')
  })

  it('names people from the plan', () => {
    expect(planPersonName(plan, 'u-ann')).toBe('Ann Lee')
    expect(planPersonName(plan, 'nobody')).toBe('Unknown person')
  })
})
