import { describe, expect, it } from 'vitest'
import {
  addDays,
  anomalyExplanation,
  checkThresholdsInput,
  combineLines,
  continuationOf,
  dayWords,
  forecastConfidence,
  judgeDay,
  lineForecast,
  money,
  parseThresholds,
  thresholdsToSend
} from '../../../services/hub/providers/cost-watch-math.js'

// Hub cost watch (idea 16): the pure rules — month-end forecast per line, confidence, rollups,
// the daily anomaly rule (floor, weekday baseline, new spend, since), continuation, thresholds.

// 2026-11-20 12:00 UTC: 19.5 of 30 days gone, 10.5 left (0.35 of the month).
const NOW = new Date('2026-11-20T12:00:00Z')

describe('forecast lines', () => {
  it('estimate only: month to date + the run-rate for what is left', () => {
    const f = lineForecast(
      {
        hasBilled: false,
        billedCents: 0,
        billedThrough: null,
        estimateMtdCents: 6_500,
        estimateThroughBilledCents: 0,
        nowMonthlyCents: 10_000,
        rateConfidence: 'list_price'
      },
      NOW
    )
    expect(f).toMatchObject({
      billedCents: 0,
      estimatedCents: 6_500,
      monthToDateCents: 6_500,
      restCents: 3_500,
      forecastCents: 10_000,
      basis: 'estimate',
      confidence: 'medium',
      restUncounted: false
    })
  })

  it('billed through a day, the estimate after it, the run-rate for the rest', () => {
    const f = lineForecast(
      {
        hasBilled: true,
        billedCents: 5_800,
        billedThrough: '2026-11-17',
        estimateMtdCents: 6_500,
        estimateThroughBilledCents: 5_667,
        nowMonthlyCents: 10_000,
        rateConfidence: 'list_price'
      },
      NOW
    )
    expect(f.billedCents).toBe(5_800)
    expect(f.estimatedCents).toBe(833)
    expect(f.monthToDateCents).toBe(6_633)
    expect(f.restCents).toBe(3_500)
    expect(f.forecastCents).toBe(10_133)
    expect(f.basis).toBe('mixed')
    // Mostly billed, the month well under way.
    expect(f.confidence).toBe('high')
  })

  it('a one-off charge with nothing running behind it is never projected', () => {
    // $300 billed on Nov 1 (a monthly fee, an upfront charge): the month ends near $300, not $600.
    const f = lineForecast(
      {
        hasBilled: true,
        billedCents: 30_000,
        billedThrough: '2026-11-15',
        estimateMtdCents: 0,
        estimateThroughBilledCents: 0,
        nowMonthlyCents: null,
        rateConfidence: null
      },
      NOW
    )
    expect(f).toMatchObject({
      monthToDateCents: 30_000,
      restCents: 0,
      forecastCents: 30_000,
      basis: 'billed',
      restUncounted: true,
      confidence: 'medium'
    })
  })

  it('a deleted resource: billed and estimated to date, nothing for the rest', () => {
    // Ran Nov 1–3 (billed through Nov 3), deleted since: no run-rate now (0 a month).
    const f = lineForecast(
      {
        hasBilled: true,
        billedCents: 9_000,
        billedThrough: '2026-11-03',
        estimateMtdCents: 9_200,
        estimateThroughBilledCents: 9_200,
        nowMonthlyCents: 0,
        rateConfidence: 'list_price'
      },
      NOW
    )
    expect(f).toMatchObject({
      billedCents: 9_000,
      estimatedCents: 0,
      restCents: 0,
      forecastCents: 9_000,
      basis: 'billed'
    })
  })

  it('a credit never makes a negative rest', () => {
    const f = lineForecast(
      {
        hasBilled: true,
        billedCents: -500,
        billedThrough: '2026-11-10',
        estimateMtdCents: 0,
        estimateThroughBilledCents: 0,
        nowMonthlyCents: null,
        rateConfidence: null
      },
      NOW
    )
    expect(f.restCents).toBe(0)
    expect(f.forecastCents).toBe(-500)
  })

  it('confidence rules', () => {
    const base = { elapsed: 0.5, billedShare: 0, rate: 'list_price', restUncounted: false }
    expect(forecastConfidence(base)).toBe('medium')
    expect(forecastConfidence({ ...base, rate: 'exact' })).toBe('high')
    expect(forecastConfidence({ ...base, billedShare: 0.8 })).toBe('high')
    expect(forecastConfidence({ ...base, billedShare: 0.8, rate: 'usage_varies' })).toBe('medium')
    expect(forecastConfidence({ ...base, rate: 'unknown' })).toBe('low')
    expect(forecastConfidence({ ...base, elapsed: 0.05 })).toBe('low')
    expect(forecastConfidence({ ...base, elapsed: 0.05, billedShare: 1 })).toBe('medium')
    expect(forecastConfidence({ ...base, elapsed: 0.2, rate: 'exact' })).toBe('medium')
  })

  it('groups: sums, basis agreement and the weightiest lines’ lowest confidence', () => {
    const line = (forecast: number, basis: 'billed' | 'estimate', confidence: 'high' | 'low') => ({
      billedCents: basis === 'billed' ? forecast : 0,
      estimatedCents: basis === 'estimate' ? forecast : 0,
      monthToDateCents: forecast,
      restCents: 0,
      forecastCents: forecast,
      basis,
      confidence,
      restUncounted: false
    })
    const g = combineLines([line(9_000, 'billed', 'high'), line(500, 'estimate', 'low')])
    expect(g.forecastCents).toBe(9_500)
    expect(g.basis).toBe('mixed')
    // The low line carries under a fifth: the group stays high.
    expect(g.confidence).toBe('high')
    expect(
      combineLines([line(5_000, 'billed', 'high'), line(5_000, 'billed', 'low')])
    ).toMatchObject({ basis: 'billed', confidence: 'low' })
    expect(combineLines([])).toMatchObject({
      forecastCents: 0,
      basis: 'estimate',
      confidence: 'low'
    })
  })
})

describe('anomaly rule', () => {
  const series = (days: Array<[string, number]>) => new Map(days)
  const flat = (from: string, n: number, cents: number): Array<[string, number]> =>
    Array.from({ length: n }, (_, i) => [addDays(from, i), cents])

  it('a spike: 1.5 × the baseline and over the floor, with since', () => {
    const v = series([
      ...flat('2026-11-10', 7, 1_000),
      ['2026-11-17', 4_000],
      ['2026-11-18', 4_400]
    ])
    const out = judgeDay(v, '2026-11-18')
    expect(out).toMatchObject({ kind: 'spike', dayCents: 4_400, since: '2026-11-17' })
    // Baseline = the 7 days before: six at $10 and one at $40.
    expect(out?.baselineCents).toBe(Math.round((6 * 1_000 + 4_000) / 7))
    expect(out?.changePct).toBe(Math.round(((4_400 - 1_429) / 1_429) * 100))
  })

  it('never below the floor: +$4 a day on $2 is not an anomaly', () => {
    const v = series([...flat('2026-11-10', 7, 200), ['2026-11-17', 600]])
    expect(judgeDay(v, '2026-11-17')).toBeNull()
    // But +$5 on a $1-plus baseline of 3× is.
    const w = series([...flat('2026-11-10', 7, 250), ['2026-11-17', 800]])
    expect(judgeDay(w, '2026-11-17')?.kind).toBe('spike')
  })

  it('the same weekday keeps a weekly peak from flagging', () => {
    // Mondays cost $60, other days $10; this Monday $65.
    const days: Array<[string, number]> = []
    for (let i = 0; i < 21; i++) {
      const d = addDays('2026-10-26', i) // a Monday
      days.push([d, i % 7 === 0 ? 6_000 : 1_000])
    }
    days.push(['2026-11-16', 6_500])
    const v = series(days)
    expect(judgeDay(v, '2026-11-16')).toBeNull()
  })

  it('new spend: no baseline to speak of', () => {
    const v = series([...flat('2026-11-10', 7, 20), ['2026-11-17', 1_500]])
    const out = judgeDay(v, '2026-11-17')
    expect(out).toMatchObject({ kind: 'new_spend', changePct: null, since: '2026-11-17' })
    // No history at all is new spend too; a missing day is no figure, not zero.
    expect(judgeDay(series([['2026-11-17', 900]]), '2026-11-17')?.kind).toBe('new_spend')
    expect(judgeDay(series([['2026-11-16', 900]]), '2026-11-17')).toBeNull()
  })

  it('a drop is never an anomaly', () => {
    expect(
      judgeDay(series([...flat('2026-11-10', 7, 9_000), ['2026-11-17', 10]]), '2026-11-17')
    ).toBeNull()
  })

  it('explanations are plain sentences', () => {
    const v = judgeDay(
      series([...flat('2026-11-10', 7, 1_180), ['2026-11-17', 5_210]]),
      '2026-11-17'
    )
    if (!v) throw new Error('expected a spike')
    expect(dayWords('2026-11-17')).toBe('Tuesday 17 November')
    expect(anomalyExplanation('RDS nvr-east-db', v, 'USD', 'storage grew 120 GB')).toBe(
      'RDS nvr-east-db up 342% on Tuesday 17 November (about $52.10 a day, usually $11.80): storage grew 120 GB'
    )
    expect(money(-1234, 'EUR')).toBe('-12.34 EUR')
    expect(anomalyExplanation('x', v, 'USD', null).endsWith('.')).toBe(true)
    expect(anomalyExplanation('x'.repeat(600), v, 'USD', null)).toHaveLength(498)
  })
})

describe('continuation', () => {
  const v = { day: '2026-11-18', dayCents: 4_000 }
  const at = new Date('2026-11-19T07:00:00Z')
  it('decides new / update / reopen / skip', () => {
    expect(continuationOf(null, v, at)).toBe('new')
    const open = { status: 'open', day: '2026-11-17', day_cents: 3_000, snoozed_until: null }
    expect(continuationOf(open, v, at)).toBe('update')
    expect(continuationOf({ ...open, day: '2026-11-18' }, v, at)).toBe('skip')
    expect(continuationOf({ ...open, day: '2026-11-05' }, v, at)).toBe('new')
    expect(continuationOf({ ...open, status: 'ended' }, v, at)).toBe('new')
    const dismissed = { ...open, status: 'dismissed' }
    expect(continuationOf(dismissed, v, at)).toBe('update')
    expect(continuationOf({ ...dismissed, day_cents: 1_900 }, v, at)).toBe('reopen')
    const snoozed = { ...open, status: 'snoozed', snoozed_until: '2026-11-25T00:00:00Z' }
    expect(continuationOf(snoozed, v, at)).toBe('skip')
    expect(continuationOf({ ...snoozed, snoozed_until: '2026-11-18T00:00:00Z' }, v, at)).toBe(
      'reopen'
    )
  })
})

describe('budget thresholds', () => {
  it('parses and checks thresholds', () => {
    expect(parseThresholds(null)).toEqual([80, 100])
    expect(parseThresholds('120, 80,100,80')).toEqual([80, 100, 120])
    expect(parseThresholds('junk')).toEqual([80, 100])
    expect(checkThresholdsInput([120, 80, 100])).toEqual([80, 100, 120])
    expect(checkThresholdsInput([])).toMatch(/1 to 4/)
    expect(checkThresholdsInput([80, 80])).toMatch(/once/)
    expect(checkThresholdsInput([5])).toMatch(/10–500/)
    expect(checkThresholdsInput([50, 60, 70, 80, 90])).toMatch(/1 to 4/)
  })

  it('claims every crossed threshold, sends the highest new one once', () => {
    const t = [80, 100, 120]
    expect(thresholdsToSend(7_900, 10_000, t, new Set())).toEqual({ send: null, claim: [] })
    expect(thresholdsToSend(8_000, 10_000, t, new Set())).toEqual({ send: 80, claim: [80] })
    expect(thresholdsToSend(8_500, 10_000, t, new Set([80]))).toEqual({ send: null, claim: [] })
    // Straight past two: the highest is sent, both are claimed.
    expect(thresholdsToSend(12_500, 10_000, t, new Set([80]))).toEqual({
      send: 120,
      claim: [100, 120]
    })
    // A lower threshold after a higher one (thresholds changed mid-month) is claimed quietly.
    expect(thresholdsToSend(9_000, 10_000, [70, 80, 100], new Set([80, 100]))).toEqual({
      send: null,
      claim: [70]
    })
    expect(thresholdsToSend(99_999, 0, t, new Set())).toEqual({ send: null, claim: [] })
  })
})
