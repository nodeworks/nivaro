import { describe, expect, it } from 'vitest'
import {
  CURRENT_USER_TOKEN,
  NO_USER_ID,
  resolveConditionTokens
} from '../../../services/condition-tokens.js'

const ME = '8f6e2b1a-1111-4222-8333-944455556666'

describe('resolveConditionTokens', () => {
  it('swaps a whole value and list items for the reader', () => {
    const out = resolveConditionTokens(
      [
        { path: ['internal_contact'], op: '_in', value: [CURRENT_USER_TOKEN, 'x'] },
        { path: ['user_created'], op: '_eq', value: CURRENT_USER_TOKEN }
      ],
      ME
    )
    expect(out).toEqual([
      { path: ['internal_contact'], op: '_in', value: [ME, 'x'] },
      { path: ['user_created'], op: '_eq', value: ME }
    ])
  })

  it('reaches inside OR groups', () => {
    const out = resolveConditionTokens(
      [
        {
          or: [
            { path: ['engineer'], op: '_eq', value: CURRENT_USER_TOKEN },
            { path: ['name'], op: '_contains', value: 'a' }
          ]
        }
      ],
      ME
    )
    expect(out[0]).toEqual({
      or: [
        { path: ['engineer'], op: '_eq', value: ME },
        { path: ['name'], op: '_contains', value: 'a' }
      ]
    })
  })

  it('a read with no person matches nobody (nil uuid), never everybody', () => {
    const out = resolveConditionTokens(
      [{ path: ['internal_contact'], op: '_eq', value: CURRENT_USER_TOKEN }],
      null
    )
    expect(out[0]).toEqual({ path: ['internal_contact'], op: '_eq', value: NO_USER_ID })
  })

  it('leaves text that only contains the token, and returns the same list when nothing to swap', () => {
    const list = [{ path: ['name'], op: '_contains', value: `x${CURRENT_USER_TOKEN}` }]
    expect(resolveConditionTokens(list, ME)).toBe(list)
  })

  it('never changes its input', () => {
    const list = [{ path: ['a'], op: '_in', value: [CURRENT_USER_TOKEN] }]
    resolveConditionTokens(list, ME)
    expect(list[0].value).toEqual([CURRENT_USER_TOKEN])
  })
})
