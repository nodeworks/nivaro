import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db/index.js', () => ({ db: () => ({}) }))

import { cascadeAlternatives } from '../../../services/layout-cascades.js'
import {
  cascadeParentFields,
  effectiveCascadeFilters,
  hasPlacementCascades,
  placementCascadeOverride,
  withPlacementCascades
} from '../../../services/placement-cascades.js'

// Per-form cascade rules: a placement's overrides.cascade_filters replaces the
// field's dependency_config.cascade_filters on that form only.

const SHARED_TWIN = new URL(
  '../../../../../packages/shared/src/lib/placement-cascades.ts',
  import.meta.url
)
const API_TWIN = new URL('../../../services/placement-cascades.ts', import.meta.url)

const FIELD_RULE = {
  parent_field: 'project',
  filter_column: 'project',
  show_all_if_no_parent: false
}
const PUB_RULE = { ...FIELD_RULE, show_all_if_no_parent: true }
const fieldDep = { cascade_filters: [FIELD_RULE], other: 1 }

describe('placement cascades twin', () => {
  it('is byte-identical to the packages/shared twin', () => {
    expect(readFileSync(API_TWIN, 'utf8')).toBe(readFileSync(SHARED_TWIN, 'utf8'))
  })
})

describe('placement cascade resolution', () => {
  it('uses the field’s rules when the placement has none of its own', () => {
    expect(placementCascadeOverride(null)).toBeUndefined()
    expect(placementCascadeOverride({ required: true })).toBeUndefined()
    // Not a list = not an override (never a half-read rule set).
    expect(placementCascadeOverride({ cascade_filters: null })).toBeUndefined()
    expect(placementCascadeOverride('{"cascade_filters":{"a":1}}')).toBeUndefined()
    expect(withPlacementCascades(fieldDep, { label: 'X' })).toBe(fieldDep)
    expect(withPlacementCascades('{"cascade_filters":[]}', null)).toBe('{"cascade_filters":[]}')
    expect(effectiveCascadeFilters(JSON.stringify(fieldDep), null)).toEqual([FIELD_RULE])
    expect(effectiveCascadeFilters(null, null)).toEqual([])
  })

  it('replaces the whole list with the placement’s own (object or JSON text)', () => {
    const ov = JSON.stringify({ cascade_filters: [PUB_RULE] })
    expect(hasPlacementCascades(ov)).toBe(true)
    expect(effectiveCascadeFilters(fieldDep, ov)).toEqual([PUB_RULE])
    // Other dependency_config keys stay.
    expect(withPlacementCascades(JSON.stringify(fieldDep), ov)).toEqual({
      cascade_filters: [PUB_RULE],
      other: 1
    })
    expect(withPlacementCascades(null, { cascade_filters: [PUB_RULE] })).toEqual({
      cascade_filters: [PUB_RULE]
    })
  })

  it('an empty list means no cascade on this form', () => {
    expect(hasPlacementCascades({ cascade_filters: [] })).toBe(true)
    expect(effectiveCascadeFilters(fieldDep, { cascade_filters: [] })).toEqual([])
    expect(withPlacementCascades(fieldDep, { cascade_filters: [] })).toEqual({
      cascade_filters: [],
      other: 1
    })
  })

  it('names each parent once', () => {
    expect(
      cascadeParentFields([FIELD_RULE, PUB_RULE, { parent_field: 'zone' }, null, { x: 1 }])
    ).toEqual(['project', 'zone'])
  })
})

describe('cascadeAlternatives', () => {
  it('is the field’s rules alone while no form has its own', () => {
    expect(cascadeAlternatives([FIELD_RULE], undefined, 3)).toEqual([[FIELD_RULE]])
    expect(cascadeAlternatives([FIELD_RULE], [], 0)).toEqual([[FIELD_RULE]])
  })

  it('adds each form’s own list, distinct', () => {
    const forms = [
      { layoutId: 21, rules: [PUB_RULE] },
      { layoutId: 22, rules: [PUB_RULE] }
    ]
    expect(cascadeAlternatives([FIELD_RULE], forms, 5)).toEqual([[FIELD_RULE], [PUB_RULE]])
  })

  it('drops the field’s rules when every reachable form has its own', () => {
    expect(cascadeAlternatives([FIELD_RULE], [{ layoutId: 21, rules: [] }], 1)).toEqual([[]])
  })
})
