import { afterEach, describe, expect, it } from 'vitest'
import {
  _resetTrailLabels,
  activityRowWords,
  registerTrailLabels
} from '../../../services/partner/trail-words.js'

// services/partner/trail-words.ts: the words of one trail row.

afterEach(() => _resetTrailLabels())

describe('trail words', () => {
  it('a record id with $ patterns is put in as written', () => {
    registerTrailLabels('efp-ops', { 'vendor-portal-view': 'opened {record}' })
    for (const item of ['$&', '$`', "$'", '$1', '$$']) {
      expect(activityRowWords('efp-ops:vendor-portal-view', `Vendor bid #${item}`).words).toBe(
        `opened Vendor bid #${item}`
      )
    }
  })

  it('a label object that throws while read registers nothing', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('boom')
        }
      }
    )
    expect(() => registerTrailLabels('efp-ops', hostile)).toThrow('boom')
    expect(activityRowWords('efp-ops:vendor-portal-view', null).known).toBe(false)
  })
})
