import { describe, expect, it, vi } from 'vitest'

// core.traffic_map.view: a holder's live frames, snapshots and tap details never show that an
// administrator is viewing as someone, nor the people/security taps. Administrators unchanged.

vi.mock('../../../db/index.js', () => ({ db: () => ({}) }))

const { forTrafficHolder, holderExt } = await import('../../../services/traffic-holder-view.js')
const { emitFrameToLegacy } = await import('../../../services/traffic-map.js')

const frame = () =>
  ({
    v: 1,
    frame: 7,
    entities: { 'items/workflows': [1, 0, 0, 0, 0, 0] },
    events: [
      {
        t: 1,
        lane: 'items',
        entity: 'workflows',
        caller: 'uBETH',
        tags: ['masquerade', 'slow'],
        extra: { as_admin: 'uADMIN' }
      }
    ],
    ext: { masquerade: { edges: { 'uBETH>items': 1 } }, roles: { r: 1 } }
  }) as never

describe('forTrafficHolder', () => {
  it('cuts View-as and people/security taps at every depth; the input is left alone', () => {
    const snap = {
      ext: { masquerade: { sessions: [{ admin: 'uADMIN' }] }, 'session-guard': {}, roles: {} },
      entities: [{ key: 'items/workflows', ext: { 'caller-geo': {}, sources: { n: 1 } } }],
      events: [{ tags: ['masquerade'], extra: { as_admin: 'uADMIN' } }]
    }
    const out = forTrafficHolder(snap)
    expect(out.ext).toEqual({ roles: {} })
    expect(out.entities[0].ext).toEqual({ sources: { n: 1 } })
    expect(out.events).toEqual([{ tags: [] }])
    expect(JSON.stringify(out)).not.toContain('uADMIN')
    expect(snap.ext).toHaveProperty('masquerade')
  })
  it('holderExt keeps only holder taps', () => {
    expect(holderExt({ masquerade: 1, 'auth-mix': 2, 'person-trail': 3, sources: 4 })).toEqual({
      sources: 4
    })
  })
})

describe('live frames (emitFrameToLegacy)', () => {
  function fakeIo(data: Record<string, { trafficMapHolder?: boolean }>) {
    const sent: Array<{ to: string | string[]; payload: unknown }> = []
    const to = (target: string | string[]) => ({
      emit: (_ev: string, payload: unknown) => sent.push({ to: target, payload })
    })
    return {
      sent,
      io: {
        sockets: {
          adapter: { rooms: new Map([['watch:traffic-map', new Set(Object.keys(data))]]) },
          sockets: new Map(Object.entries(data).map(([id, d]) => [id, { data: d }]))
        },
        to
      }
    }
  }

  it('administrators alone: one broadcast to the room, frame untouched', () => {
    const { io, sent } = fakeIo({ A: {}, B: { trafficMapHolder: false } })
    const f = frame()
    emitFrameToLegacy(io as never, 'watch:traffic-map', { all: 2, legacy: ['A', 'B'] }, f)
    expect(sent).toEqual([{ to: 'watch:traffic-map', payload: f }])
  })

  it('a holder gets a copy without the View-as chip, as_admin or the masquerade tap', () => {
    const { io, sent } = fakeIo({ A: {}, H: { trafficMapHolder: true } })
    const f = frame()
    emitFrameToLegacy(io as never, 'watch:traffic-map', { all: 2, legacy: ['A', 'H'] }, f)
    expect(sent).toHaveLength(2)
    const admin = sent.find((s) => JSON.stringify(s.to) === '["A"]')
    const holder = sent.find((s) => JSON.stringify(s.to) === '["H"]')
    expect(admin?.payload).toBe(f)
    const h = holder?.payload as { ext: object; events: Array<Record<string, unknown>> }
    expect(h.ext).toEqual({ roles: { r: 1 } })
    expect(h.events[0].tags).toEqual(['slow'])
    expect(h.events[0]).not.toHaveProperty('extra')
    expect(JSON.stringify(h)).not.toContain('uADMIN')
  })
})
