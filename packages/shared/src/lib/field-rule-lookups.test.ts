import { describe, expect, it } from 'vitest'
import { fieldRuleDraftFields } from './field-rule-lookups'

const step = { collection: 'projects', filter_field: 'id', filter_op: 'eq', select: 'd' }

describe('fieldRuleDraftFields', () => {
  it('names every from_field of the lookup and its fallbacks', () => {
    expect(
      fieldRuleDraftFields({
        target_type: 'set_lookup',
        dynamic_config: JSON.stringify({
          ...step,
          fallback: { ...step, from_field: 'project_type' }
        })
      })
    ).toEqual(['project_type'])
    expect(
      fieldRuleDraftFields({
        target_type: 'set_lookup',
        dynamic_config: {
          ...step,
          from_field: 'project',
          fallback: [step, { ...step, from_field: 'b' }]
        }
      })
    ).toEqual(['project', 'b'])
  })

  it('gives nothing for plain lookups, other rule types and bad config', () => {
    expect(fieldRuleDraftFields({ target_type: 'set_lookup', dynamic_config: step })).toEqual([])
    expect(
      fieldRuleDraftFields({ target_type: 'set_from_trigger', dynamic_config: { from_field: 'x' } })
    ).toEqual([])
    expect(fieldRuleDraftFields({ target_type: 'set_lookup', dynamic_config: '{nope' })).toEqual([])
    expect(
      fieldRuleDraftFields({ target_type: 'set_lookup', dynamic_config: { from_field: 'a b' } })
    ).toEqual([])
  })
})
