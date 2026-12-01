import { describe, expect, it } from 'vitest'
import {
  activeIndex,
  appendReplayContext,
  fmtClock,
  fmtWallClock,
  groupTip,
  markerTone,
  parseReplayContext,
  RAIL_COLORS,
  type RailItem,
  railMarkers,
  statusClass,
  thinMarkers
} from './logic'

const FIRST = Date.parse('2026-10-01T12:00:00.000Z')
const at = (ms: number) => new Date(FIRST + ms).toISOString()

describe('fmtWallClock', () => {
  // 2026-12-01 15:43:53 UTC = 10:43:53 AM in New York.
  const at = Date.UTC(2026, 11, 1, 15, 43, 53)
  const ny = { timeZone: 'America/New_York', locale: 'en-US' }
  it('shows the time in the viewer zone, with the zone, on the same day', () => {
    expect(fmtWallClock(at, { ...ny, now: Date.UTC(2026, 11, 1, 20) })).toBe('10:43:53 AM EST')
  })
  it('adds the date on another day and the year in another year', () => {
    expect(fmtWallClock(at, { ...ny, now: Date.UTC(2026, 11, 3, 12) })).toBe(
      'Dec 1, 10:43:53 AM EST'
    )
    expect(fmtWallClock(at, { ...ny, now: Date.UTC(2027, 0, 2, 12) })).toBe(
      'Dec 1, 2026, 10:43:53 AM EST'
    )
  })
  it('follows the zone it is given', () => {
    expect(fmtWallClock(at, { timeZone: 'America/Los_Angeles', locale: 'en-US', now: at })).toBe(
      '7:43:53 AM PST'
    )
  })
  it('answers nothing without a real moment', () => {
    expect(fmtWallClock(0)).toBe('')
    expect(fmtWallClock(Number.NaN)).toBe('')
  })
})

describe('fmtClock', () => {
  it('reads m:ss', () => {
    expect(fmtClock(0)).toBe('0:00')
    expect(fmtClock(65_400)).toBe('1:05')
    expect(fmtClock(-3)).toBe('0:00')
  })
})

describe('railMarkers', () => {
  it('turns timestamps into offsets, clamps the slack and drops the far outside', () => {
    const items: RailItem[] = [
      { kind: 'request', at: at(30_000), label: 'b', status: 200 },
      { kind: 'route', at: at(-3_000), label: 'a' },
      { kind: 'error', at: at(-60_000), label: 'too early' },
      { kind: 'transition', at: at(64_000), label: 'edge' },
      { kind: 'request', at: at(200_000), label: 'too late', status: 200 },
      { kind: 'route', at: 'nonsense', label: 'bad' }
    ]
    const m = railMarkers(items, FIRST, 60_000)
    expect(m.map((x) => [x.label, x.offset])).toEqual([
      ['a', 0],
      ['b', 30_000],
      ['edge', 60_000]
    ])
  })

  it('is empty before the length is known', () => {
    expect(railMarkers([{ kind: 'route', at: at(1), label: 'x' }], FIRST, 0)).toEqual([])
  })
})

describe('markerTone', () => {
  it('colours requests by status, other kinds by kind', () => {
    expect(markerTone({ kind: 'request', status: 204 }).color).toBe(RAIL_COLORS.ok)
    expect(markerTone({ kind: 'request', status: 302 }).color).toBe(RAIL_COLORS.ok)
    expect(markerTone({ kind: 'request', status: 404 }).color).toBe(RAIL_COLORS.clientError)
    expect(markerTone({ kind: 'request', status: 502 }).color).toBe(RAIL_COLORS.serverError)
    expect(markerTone({ kind: 'error' }).color).toBe(RAIL_COLORS.error)
    expect(markerTone({ kind: 'route' }).color).toBe(RAIL_COLORS.route)
    expect(markerTone({ kind: 'transition' }).color).toBe(RAIL_COLORS.transition)
  })
})

describe('thinMarkers', () => {
  it('merges markers that share a pixel bucket; the worst one colours the group', () => {
    const total = 100_000
    const items: RailItem[] = [
      ...Array.from({ length: 500 }, (_, i) => ({
        kind: 'request' as const,
        at: at(i * 10), // all inside the first 5 s
        label: `GET /x/${i}`,
        status: i === 250 ? 500 : 200
      })),
      { kind: 'route', at: at(90_000), label: '/far' }
    ]
    const groups = thinMarkers(railMarkers(items, FIRST, total), total, 600)
    // 600 px / 6 px buckets = 100 slots of 1 s each: the burst spans 5 slots.
    expect(groups.length).toBe(6)
    expect(groups.reduce((n, g) => n + g.markers.length, 0)).toBe(501)
    const withError = groups.find((g) => g.markers.some((m) => m.status === 500))
    expect(withError?.color).toBe(RAIL_COLORS.serverError)
    expect(groups[0].offset).toBe(0)
    expect(groups[groups.length - 1]).toMatchObject({ left: 0.9, color: RAIL_COLORS.route })
  })

  it('keeps separate markers apart on a wide rail', () => {
    const total = 10_000
    const m = railMarkers(
      [
        { kind: 'route', at: at(1_000), label: 'a' },
        { kind: 'route', at: at(5_000), label: 'b' }
      ],
      FIRST,
      total
    )
    expect(thinMarkers(m, total, 800)).toHaveLength(2)
  })
})

describe('groupTip', () => {
  it('a single marker reads as itself; a cluster summarises and lists the first few', () => {
    const total = 10_000
    const m = railMarkers(
      [
        { kind: 'request', at: at(1_000), label: 'GET /a → 200', status: 200 },
        { kind: 'request', at: at(1_001), label: 'GET /b → 404', status: 404 },
        { kind: 'error', at: at(1_002), label: 'boom' }
      ],
      FIRST,
      total
    )
    const [g] = thinMarkers(m, total, 100)
    expect(groupTip(g, 2)).toBe(
      '0:01 · 2 requests, 1 error\n0:01 GET /a → 200\n0:01 GET /b → 404\n… 1 more'
    )
    const [one] = thinMarkers(m.slice(0, 1), total, 100)
    expect(groupTip(one)).toBe('0:01 · GET /a → 200')
  })
})

describe('parseReplayContext (#1357)', () => {
  it('reads route, console (old info lines too) and request custom events, sorted', () => {
    const ev = (ts: number, tag: string, payload: Record<string, unknown>) => ({
      type: 5,
      timestamp: FIRST + ts,
      data: { tag, payload }
    })
    const ctx = parseReplayContext(
      [
        { type: 4, timestamp: FIRST, data: {} },
        ev(3_000, 'request', {
          method: 'GET',
          route: '/api/items/x/:id',
          status: 404,
          duration_ms: 31
        }),
        ev(1_000, 'console', { level: 'info', msg: 'old recording' }),
        ev(2_000, 'console', { level: 'error', msg: 'boom' }),
        ev(500, 'route', { path: '/environments' }),
        ev(4_000, 'request', { method: 'POST', route: '/api/flows', status: 0 }),
        ev(5_000, 'something-else', {}),
        null
      ],
      FIRST
    )
    expect(ctx.routes).toEqual([{ offset: 500, text: '/environments' }])
    expect(ctx.console.map((c) => [c.offset, c.level, c.text])).toEqual([
      [1_000, 'info', 'old recording'],
      [2_000, 'error', 'boom']
    ])
    expect(ctx.network).toEqual([
      { offset: 3_000, method: 'GET', route: '/api/items/x/:id', status: 404, duration_ms: 31 },
      { offset: 4_000, method: 'POST', route: '/api/flows', status: 0, duration_ms: null }
    ])
  })

  it('reads socket events and connection changes (#2476)', () => {
    const ev = (ts: number, payload: Record<string, unknown>) => ({
      type: 5,
      timestamp: FIRST + ts,
      data: { tag: 'socket', payload }
    })
    const ctx = parseReplayContext(
      [
        ev(2_000, { kind: 'connection', name: 'reconnected', detail: 'x' }),
        ev(1_000, { kind: 'event', name: 'items:update', room: 'a', ids: ['1'], fields: ['title'] })
      ],
      FIRST
    )
    expect(ctx.socket.map((s) => [s.offset, s.kind, s.name])).toEqual([
      [1_000, 'event', 'items:update'],
      [2_000, 'connection', 'reconnected']
    ])
    expect(ctx.socket[0].fields).toEqual(['title'])
  })
})

describe('appendReplayContext (live follow)', () => {
  it('adds streamed entries in offset order and returns the same object when nothing is new', () => {
    const base = parseReplayContext(
      [
        {
          type: 5,
          timestamp: FIRST + 1_000,
          data: { tag: 'console', payload: { level: 'warn', msg: 'a' } }
        },
        {
          type: 5,
          timestamp: FIRST + 3_000,
          data: { tag: 'request', payload: { method: 'GET', route: '/api/x', status: 200 } }
        }
      ],
      FIRST
    )
    const more = parseReplayContext(
      [
        {
          type: 5,
          timestamp: FIRST + 2_000,
          data: { tag: 'request', payload: { method: 'POST', route: '/api/y', status: 201 } }
        },
        { type: 5, timestamp: FIRST + 4_000, data: { tag: 'route', payload: { path: '/queues' } } }
      ],
      FIRST
    )
    const next = appendReplayContext(base, more)
    expect(next.network.map((n) => n.route)).toEqual(['/api/y', '/api/x'])
    expect(next.console).toHaveLength(1)
    expect(next.routes).toEqual([{ offset: 4_000, text: '/queues' }])
    expect(base.network).toHaveLength(1)
    expect(appendReplayContext(base, { routes: [], console: [], network: [], socket: [] })).toBe(
      base
    )
  })
})

describe('activeIndex', () => {
  const rows = [{ offset: 100 }, { offset: 200 }, { offset: 200 }, { offset: 900 }]
  it('is the last entry at or before the playhead', () => {
    expect(activeIndex(rows, 0)).toBe(-1)
    expect(activeIndex(rows, 100)).toBe(0)
    expect(activeIndex(rows, 250)).toBe(2)
    expect(activeIndex(rows, 10_000)).toBe(3)
    expect(activeIndex([], 50)).toBe(-1)
  })
})

describe('statusClass', () => {
  it('colours by status band; no answer reads as a failure', () => {
    expect(statusClass(200)).toContain('emerald')
    expect(statusClass(304)).toContain('slate')
    expect(statusClass(422)).toContain('amber')
    expect(statusClass(500)).toContain('red')
    expect(statusClass(0)).toContain('red')
  })
})
