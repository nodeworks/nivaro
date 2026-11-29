import { describe, expect, it } from 'vitest'

import { parseConditionsParam } from './conditions-param.js'

describe('parseConditionsParam', () => {
  it('answers the list as sent', () => {
    const list = [
      { path: ['$state'], op: '_in', value: ['started'] },
      { or: [{ path: ['status'], op: '_eq', value: 'open' }] }
    ]
    expect(parseConditionsParam(JSON.stringify(list))).toEqual(list)
  })

  it('no param, an empty one or JSON it cannot read: no conditions, as before', () => {
    expect(parseConditionsParam(undefined)).toBeUndefined()
    expect(parseConditionsParam('')).toBeUndefined()
    expect(parseConditionsParam('[{"path":')).toBeUndefined()
  })

  // GitLab efp-front-end#1360 (prod 2026-11-25): a bare object crashed the list read with
  // "(conditions ?? []) is not iterable" — a 500 for a malformed request.
  it('refuses a bare object with a 400, never a 500', () => {
    const raw = JSON.stringify({ or: [{ $state: { _in: ['waiting_on_manager_approval'] } }] })
    expect(() => parseConditionsParam(raw)).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'INVALID_CONDITIONS' })
    )
  })

  it('refuses a list holding something that is not a condition object', () => {
    for (const raw of ['[null]', '[1]', '["x"]', '[[]]', '42', '"x"', 'null'])
      expect(() => parseConditionsParam(raw)).toThrow(
        expect.objectContaining({ statusCode: 400, code: 'INVALID_CONDITIONS' })
      )
  })
})
