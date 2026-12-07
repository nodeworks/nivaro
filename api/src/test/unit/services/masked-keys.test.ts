import { describe, expect, it } from 'vitest'
import { copyableValues } from '../../../services/copy-rules.js'
import { undoSnapshot } from '../../../services/integrity-proposals.js'
import {
  MASKED_KEY,
  maskedKeysOf,
  stripMaskedMark,
  withoutMasked
} from '../../../services/masked-keys.js'

const masked = () => ({
  id: 1,
  name: 'n',
  total: null,
  net_total: null,
  [MASKED_KEY]: ['total', 'net_total']
})

describe('masked keys (read-hook masking contract)', () => {
  it('reads the list, drops the keys and the mark for a write', () => {
    expect(maskedKeysOf(masked())).toEqual(['total', 'net_total'])
    expect(maskedKeysOf({ $masked: 'total' })).toEqual([])
    expect(withoutMasked(masked())).toEqual({ id: 1, name: 'n' })
  })

  it('strips the mark from answers, nested rows too', () => {
    const r: Record<string, unknown> = { ...masked(), lines: [{ id: 2, $masked: ['ext_total'] }] }
    stripMaskedMark(r)
    expect(r).not.toHaveProperty(MASKED_KEY)
    expect((r.lines as Array<Record<string, unknown>>)[0]).not.toHaveProperty(MASKED_KEY)
  })

  it('clone: copyableValues never copies a masked key (the database default applies)', () => {
    expect(copyableValues(masked(), new Map())).toEqual({ id: 1, name: 'n' })
  })

  it('integrity undo: the snapshot of a masked row never replays a masked null', () => {
    expect(undoSnapshot(withoutMasked(masked()), null)).not.toHaveProperty('total')
  })
})
