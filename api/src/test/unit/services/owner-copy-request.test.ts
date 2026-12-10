import { describe, expect, it } from 'vitest'
import { readCopyRequest } from '../../../routes/owner-copy-project.js'

// POST /pipelines/:id/owner-groups/copy-project: the request, checked against the template's
// dimensions — including the target context (#1403).

const ctx = {
  dimensions: [
    { field: 'regions.short_name', is_row_axis: true },
    { field: 'divisions.short_name', is_row_axis: false },
    { field: 'project.project_type.name', is_row_axis: false },
    { field: 'project.project_id', is_row_axis: false }
  ]
} as unknown as Parameters<typeof readCopyRequest>[1]

const base = { field: 'project.project_id', from: '128797', to: '203417', to_id_value: 9 }

describe('readCopyRequest context', () => {
  it('keeps the other column filters picked with the target', () => {
    const r = readCopyRequest(
      {
        ...base,
        context: [
          { field: 'divisions.short_name', value: 'EAST', id_value: 8 },
          { field: 'project.project_type.name', value: 'BUILDINGS/LAND', id_value: null }
        ]
      },
      ctx
    )
    expect('error' in r).toBe(false)
    if ('error' in r) return
    expect(r.context).toEqual([
      { field: 'divisions.short_name', op: 'eq', value: 'EAST', id_value: 8 },
      { field: 'project.project_type.name', op: 'eq', value: 'BUILDINGS/LAND', id_value: null }
    ])
  })

  it('no context = none (older clients keep the old behaviour)', () => {
    const r = readCopyRequest(base, ctx)
    expect('error' in r ? r : r.context).toEqual([])
  })

  it.each([
    ['the copied field', { field: 'project.project_id', value: 'X' }],
    ['the row axis', { field: 'regions.short_name', value: 'NED' }],
    ['a field outside the pipeline', { field: 'secret.column', value: 'x' }]
  ])('refuses %s', (_why, c) => {
    const r = readCopyRequest({ ...base, context: [c] }, ctx)
    expect(r).toMatchObject({ code: 'BAD_FIELD' })
  })

  it('refuses a field twice, an empty value and a non-list', () => {
    expect(
      readCopyRequest(
        {
          ...base,
          context: [
            { field: 'divisions.short_name', value: 'EAST' },
            { field: 'divisions.short_name', value: 'WEST' }
          ]
        },
        ctx
      )
    ).toMatchObject({ code: 'BAD_FIELD' })
    expect(
      readCopyRequest({ ...base, context: [{ field: 'divisions.short_name', value: '' }] }, ctx)
    ).toMatchObject({ code: 'BAD_REQUEST' })
    expect(readCopyRequest({ ...base, context: 'EAST' }, ctx)).toMatchObject({
      code: 'BAD_REQUEST'
    })
  })
})
