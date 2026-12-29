import { describe, expect, it } from 'vitest'
import { evaluateNumeric } from './expression'
import { parentFigure, pendingIncrease } from './pending-increase'

const fu = {
  status: 'draft',
  in_approval: true,
  data: { workflow_lines: [{ amount: 299100 }] },
  previous_amount: 79100,
  new_amount: 299100
}

describe('pendingIncrease', () => {
  it('counts open increases on the summed rows only', () => {
    expect(pendingIncrease([fu], ['workflow_lines'])).toBe(220000)
    expect(pendingIncrease([{ ...fu, in_approval: false }], ['workflow_lines'])).toBe(0)
    expect(pendingIncrease([{ ...fu, status: 'approved' }], ['workflow_lines'])).toBe(0)
    expect(pendingIncrease([{ ...fu, data: { name: 'x' } }], ['workflow_lines'])).toBe(0)
    expect(pendingIncrease([{ ...fu, new_amount: 10 }], ['workflow_lines'])).toBe(0)
  })
})

describe('parentFigure', () => {
  const original = { draft: { amt: 79100 }, increases: { amt: 220000 } }
  const viewing = { draft: { amt: 299100 }, increases: { amt: 220000 }, increasesIncluded: true }
  it('reads the figure, the target and the increase', () => {
    expect(parentFigure(original, '$parent.amt')).toBe(79100)
    expect(parentFigure(original, '$parent.amt', true)).toBe(299100)
    expect(parentFigure(original, '$target.amt')).toBe(299100)
    expect(parentFigure(original, '$increase.amt')).toBe(220000)
    expect(parentFigure(viewing, '$target.amt')).toBe(299100)
    expect(parentFigure(null, '$parent.amt')).toBe(0)
    expect(parentFigure(original, '$sum.total')).toBeUndefined()
  })

  // The EFP "Left to forecast" figure (efp-ops scripts/forecast-left-config.ts).
  const LEFT =
    'if({{$sum.total}} > {{$parent.amt}} && {{$increase.amt}} > 0, {{$target.amt}} - {{$sum.total}}, ' +
    'if({{$parent.po}} > 0 && {{$parent.open}} <= 0.005 && {{$increase.amt}} <= 0 && {{$parent.amt}} > {{$sum.total}}, 0, {{$parent.amt}} - {{$sum.total}}))'
  const left = (ctx: Parameters<typeof parentFigure>[0], sum: number) =>
    evaluateNumeric(LEFT, (p: string) => (p === '$sum.total' ? sum : parentFigure(ctx, p)) as never)
  it('gives the left to forecast in every case', () => {
    const wf = (po: number, open: number) => ({ draft: { amt: 100, po, open } })
    expect(left(wf(100, 50), 60)).toBe(40)
    expect(left(wf(100, 0), 60)).toBe(0)
    expect(left(wf(0, 0), 60)).toBe(40)
    expect(left(wf(100, 0), 130)).toBe(-30)
    expect(left(original, 299100)).toBe(0)
    expect(left(original, 0)).toBe(79100)
    expect(left(viewing, 79100)).toBe(220000)
  })
})
