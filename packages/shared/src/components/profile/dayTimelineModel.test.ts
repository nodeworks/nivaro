import { describe, expect, it } from 'vitest'
import {
  activityBands,
  atOn,
  bandTotals,
  clusterPoints,
  type DayEvent,
  eventsAt,
  fmtSpan,
  foldEdits,
  hhmm,
  readDayLink,
  timeTicks,
  writeDayLink
} from './dayTimelineModel'

const M = 60_000
const T0 = Date.UTC(2026, 11, 10, 14, 0)
const at = (min: number) => T0 + min * M
const point = (lane: DayEvent['lane'], min: number, id = `${lane}-${min}`): DayEvent => ({
  id,
  lane,
  start: at(min),
  end: at(min),
  title: id
})

describe('clusterPoints', () => {
  it('merges marks closer than the gap and keeps the rest apart, left to right', () => {
    const xs = [10, 50, 10.4, 10.8, 90]
    const c = clusterPoints(xs, (x) => x, 0.5)
    expect(c.map((k) => k.items)).toEqual([[10, 10.4, 10.8], [50], [90]])
    expect(c[0].x).toBeCloseTo(10.4)
  })
})

describe('activityBands', () => {
  const view = { start: at(0), end: at(240) }

  it('their own actions make active stretches; an open page with nothing done is idle', () => {
    const page: DayEvent = { ...point('pages', 0), end: at(120) }
    const bands = activityBands([page, point('transitions', 10), point('edits', 12)], [], view)
    expect(bands[0]).toMatchObject({ kind: 'active' })
    // The page opened at 0 is a sign too (active 0–2); the move + edit at 10–12 join into 8–14.
    const idle = bands.filter((b) => b.kind === 'idle')
    expect(idle.length).toBeGreaterThan(0)
    expect(idle[idle.length - 1].end).toBe(at(120))
    const t = bandTotals(bands)
    expect(t.active + t.idle).toBe(at(120) - at(0))
  })

  it('a tab’s background calls alone are not activity; a busy minute is', () => {
    const quiet = activityBands(
      [],
      [{ minute: new Date(at(30)).toISOString(), count: 3, errors: 0 }],
      view
    )
    expect(quiet).toEqual([])
    const busy = activityBands(
      [],
      [{ minute: new Date(at(30)).toISOString(), count: 40, errors: 0 }],
      view
    )
    expect(busy).toEqual([{ kind: 'active', start: at(28), end: at(32) }])
  })
})

describe('eventsAt', () => {
  it('spans covering the minute and point marks within the tolerance, nearest first', () => {
    const page: DayEvent = { ...point('pages', 0), end: at(30) }
    const r = eventsAt(
      [page, point('transitions', 9), point('transitions', 11), point('edits', 40)],
      at(10),
      2 * M
    )
    expect(r.get('pages')?.map((e) => e.id)).toEqual(['pages-0'])
    expect(r.get('transitions')?.length).toBe(2)
    expect(r.has('edits')).toBe(false)
  })
})

describe('foldEdits', () => {
  const edit = (id: number, o: { chain?: string; group?: string } = {}) => ({
    id,
    at: new Date(at(id)).toISOString(),
    action: 'update' as const,
    collection: 'workflow_line_items',
    item: String(id),
    group: o.group ?? null,
    chain: o.chain ?? null
  })

  it('a move’s own writes fold into the move; a bulk run folds into one edit', () => {
    const { edits, perChain } = foldEdits(
      [
        edit(1, { chain: 'c-move' }),
        edit(2, { chain: 'c-move' }),
        edit(3, { group: 'g' }),
        edit(4, { group: 'g' }),
        edit(5)
      ],
      new Set(['c-move'])
    )
    expect(perChain.get('c-move')).toBe(2)
    expect(edits.map((e) => [e.id, e.folded])).toEqual([
      [3, 1],
      [5, 0]
    ])
  })
})

describe('deep links', () => {
  it('reads a valid day and minute, ignores junk', () => {
    expect(readDayLink('?tab=activity&day=2026-12-10&at=13:05')).toEqual({
      date: '2026-12-10',
      at: '13:05'
    })
    expect(readDayLink('?day=tomorrow&at=25:00')).toEqual({ date: null, at: null })
  })

  it('writes day/at and keeps every other param', () => {
    expect(writeDayLink('?tab=activity', '2026-12-10', '09:30')).toBe(
      '?tab=activity&day=2026-12-10&at=09%3A30'
    )
    expect(writeDayLink('?tab=activity&day=2026-12-09&at=09:30', '2026-12-10', null)).toBe(
      '?tab=activity&day=2026-12-10'
    )
  })

  it('HH:MM round-trips through a local instant', () => {
    expect(hhmm(atOn('2026-12-10', '07:45'))).toBe('07:45')
  })
})

describe('timeTicks', () => {
  const dayStart = new Date(2026, 11, 10).getTime()
  it('hours across a working day, minutes when zoomed in', () => {
    const wide = timeTicks({ start: dayStart + 7 * 60 * M, end: dayStart + 18 * 60 * M }, dayStart)
    expect(wide.length).toBeLessThanOrEqual(12)
    expect((wide[1] - wide[0]) % (60 * M)).toBe(0)
    const narrow = timeTicks(
      { start: dayStart + 13 * 60 * M, end: dayStart + 13 * 60 * M + 30 * M },
      dayStart
    )
    expect(narrow[1] - narrow[0]).toBe(5 * M)
  })
})

describe('fmtSpan', () => {
  it('reads like a person would say it', () => {
    expect(fmtSpan(30_000)).toBe('under a minute')
    expect(fmtSpan(40 * M)).toBe('40m')
    expect(fmtSpan(312 * M)).toBe('5h 12m')
    expect(fmtSpan(120 * M)).toBe('2h')
  })
})
