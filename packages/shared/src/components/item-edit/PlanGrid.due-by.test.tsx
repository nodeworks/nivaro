// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { dueDates } from './PlanGrid'

describe('PlanGrid "Invoice by" line', () => {
  const dates = { january: '01/01', february: '01/29', march: '03/01' }
  const plan: Record<string, number> = { january: 100, february: 50, march: 0 }
  const actual: Record<string, number> = { january: 0, february: 50, march: 0 }
  const at = (closed: string[]) =>
    dueDates(['january', 'february', 'march', 'april'], dates, {
      plan: (c) => plan[c] ?? 0,
      actual: (c) => actual[c] ?? 0,
      closed: (c) => closed.includes(c)
    })
  it('dates open months whose forecast is not invoiced yet, and only those', () => {
    expect(at([])).toEqual({ january: '01/01' })
    expect(at(['january'])).toEqual({})
  })
})
