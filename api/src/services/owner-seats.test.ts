import { describe, expect, it } from 'vitest'
import { fieldLabel, planReplace, seatColumns, seatValues } from './owner-seats.js'

const labels: Record<string, string> = {
  'regions.short_name': 'Region',
  'divisions.short_name': 'Zone',
  'project.project_type.name': 'Project Type'
}
const labelOf = (f: string) => labels[f] ?? fieldLabel(f)

describe('seatValues', () => {
  it('reads the condition list with the binding labels', () => {
    const raw = JSON.stringify([
      { field: 'regions.short_name', op: 'eq', value: 'PNR', id_value: 24 },
      { field: 'divisions.short_name', op: 'eq', value: 'WEST', id_value: 9 },
      { field: 'project.project_type.name', op: 'in', value: ['CRAN', 'CMTS'] },
      { field: 'project.project_id', op: 'neq', value: 'WEST CRAN INVENTORY' }
    ])
    expect(seatValues(raw, labelOf)).toEqual({
      Region: 'PNR',
      Zone: 'WEST',
      'Project Type': 'CRAN, CMTS',
      Project: 'not WEST CRAN INVENTORY'
    })
  })

  it('reads the plain map shape and skips empty values', () => {
    expect(
      seatValues({ 'regions.short_name': 'HRT', 'divisions.short_name': '' }, labelOf)
    ).toEqual({ Region: 'HRT' })
  })

  it('answers nothing for bad JSON', () => {
    expect(seatValues('{nope', labelOf)).toEqual({})
    expect(seatValues(null, labelOf)).toEqual({})
  })
})

describe('seatColumns', () => {
  it('keeps matrix order, one label per name, and drops columns no seat narrows', () => {
    const dims = [
      { field: 'region.short_name', label: 'Region', sort: 0 },
      { field: 'project.project_id', label: 'Project', sort: 3 },
      { field: 'division.short_name', label: 'Zone', sort: 1 },
      { field: 'regions.short_name', label: 'Region', sort: 0 },
      { field: 'project.project_type.name', label: 'Project Type', sort: 2 }
    ]
    const rows = [{ values: { Region: 'PNR', Zone: 'WEST', 'Project Type': 'CRAN', Vendor: 'X' } }]
    expect(seatColumns(dims, rows)).toEqual(['Region', 'Zone', 'Project Type', 'Vendor'])
  })
})

describe('planReplace', () => {
  const seats = [
    { id: 1, group: 'g-a' },
    { id: 2, group: 'G-B' }
  ]
  it('adds each successor where they do not sit and removes the person', () => {
    const plan = planReplace(seats, [{ group: 'G-A', user: 'u2' }], ['U1', 'U2'], false)
    expect(plan.add).toEqual([
      { group: 'g-a', user: 'U1' },
      { group: 'G-B', user: 'U1' },
      { group: 'G-B', user: 'U2' }
    ])
    expect(plan.already).toBe(1)
    expect(plan.remove).toEqual([1, 2])
  })

  it('keeps the person on when asked', () => {
    expect(planReplace(seats, [], ['U1'], true).remove).toEqual([])
  })
})
