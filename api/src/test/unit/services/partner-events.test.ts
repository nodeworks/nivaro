import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emitPartnerEvent } from '../../../services/partner/bus.js'
import {
  closeAllPartnerStreams,
  HEARTBEAT_CHECK_TIMEOUT_MS,
  MAX_PENDING_EVENTS,
  MAX_PENDING_TOUCHES,
  MAX_STREAMS_PER_USER,
  openPartnerStream,
  PARTNER_HEARTBEAT_MS
} from '../../../services/partner/events.js'
import type { PartnerCaller } from '../../../services/partner/types.js'

// The partner event stream: ids and kinds only, each judged against the caller's organisation at
// send time; ends on a disable, a revoked session, or a caller who is no longer a partner.

const h = vi.hoisted(() => ({
  may: vi.fn(),
  wall: vi.fn(),
  bind: vi.fn(),
  view: vi.fn()
}))
vi.mock('../../../services/partner/wall.js', () => ({
  partnerMayOn: h.may,
  partnerWallOf: h.wall
}))
vi.mock('../../../services/partner/config.js', () => ({
  partnerViewFor: h.view,
  partnerConfig: vi.fn(async () => ({ workspaces: new Map(), hosts: [], views: new Map() })),
  partnerTablesPresent: vi.fn(async () => true)
}))
vi.mock('../../../services/socket-access.js', () => ({
  bindFromRequest: vi.fn(() => ({ kind: 'session', sid: 's1' })),
  checkBind: h.bind
}))
vi.mock('../../../services/traffic-taps/realtime.js', () => ({ trackSse: vi.fn() }))

const A: PartnerCaller = {
  userId: 'user-a',
  orgId: 'org-a',
  orgItemId: '1',
  workspaceId: 'ws1',
  isOrgAdmin: false
}

function open(caller: PartnerCaller = A) {
  const raw = Object.assign(new EventEmitter(), {
    chunks: [] as string[],
    ended: false,
    writableLength: 0,
    writeHead: vi.fn(),
    write(c: string) {
      this.chunks.push(c)
      return true
    },
    end() {
      this.ended = true
      ;(this as unknown as EventEmitter).emit('close')
    }
  })
  const reqRaw = new EventEmitter()
  const req = { raw: reqRaw, user: { id: caller.userId }, headers: {} }
  const reply = { hijack: vi.fn(), raw }
  openPartnerStream({ redis: {} } as never, req as never, reply as never, caller)
  const events = () =>
    raw.chunks
      .filter((c) => c.startsWith('event:'))
      .map((c) => ({
        name: /^event: (.*)$/m.exec(c)?.[1],
        data: JSON.parse(/^data: (.*)$/m.exec(c)?.[1] ?? 'null') as Record<string, unknown>
      }))
  return { raw, events, reqRaw }
}
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  h.may.mockReset()
  h.wall.mockReset()
  h.bind.mockReset()
  h.view.mockReset()
  h.bind.mockResolvedValue(null)
  h.wall.mockResolvedValue({ kind: 'partner', caller: A })
  h.view.mockResolvedValue({ collection: 'quotes', readable: ['title', 'Status'] })
})
afterEach(() => {
  closeAllPartnerStreams()
  vi.useRealTimers()
})

describe('partner event stream', () => {
  it("sends an own-org record change with ids only and never another org's", async () => {
    h.may.mockImplementation(async (c: PartnerCaller, _col: string, id: string) =>
      c.orgId === 'org-a' && id === '7' ? 'read' : null
    )
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '7',
      changedFields: ['title']
    })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '99',
      changedFields: ['title']
    })
    await settle()
    expect(s.events()).toEqual([
      { name: 'record_changed', data: { kind: 'record_changed', collection: 'quotes', id: '7' } }
    ])
    s.raw.end()
  })

  it('sends nothing for a change to hidden fields, an aspect, or no field names', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      changedFields: ['secret']
    })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '2',
      changedFields: ['$comments']
    })
    emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: '3' })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '*',
      changedFields: ['title']
    })
    await settle()
    expect(s.events()).toEqual([])
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '4',
      changedFields: ['STATUS']
    })
    await settle()
    expect(s.events().map((e) => e.data.id)).toEqual(['4'])
  })

  it('sends share events only for the caller org, a removal without a visibility check', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    emitPartnerEvent({ kind: 'share_added', orgId: 'org-b', collection: 'quotes', item: '1' })
    emitPartnerEvent({ kind: 'share_added', orgId: 'org-a', collection: 'quotes', item: '2' })
    await settle()
    h.may.mockResolvedValue(null)
    emitPartnerEvent({ kind: 'share_removed', orgId: 'org-a', collection: 'quotes', item: '2' })
    emitPartnerEvent({ kind: 'share_removed', orgId: 'org-b', collection: 'quotes', item: '3' })
    await settle()
    expect(s.events().map((e) => e.data)).toEqual([
      { kind: 'share_added', collection: 'quotes', id: '2' },
      { kind: 'share_removed', collection: 'quotes', id: '2' }
    ])
    expect(s.raw.ended).toBe(false)
    s.raw.end()
  })

  it("sends an extension touch (no field names) to an org that sees the row, never another org's", async () => {
    h.may.mockImplementation(async (c: PartnerCaller, _col: string, id: string) =>
      c.orgId === 'org-a' && id === '7' ? 'read' : null
    )
    const a = open()
    const b = open({ ...A, userId: 'user-b', orgId: 'org-b', orgItemId: '2' })
    emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: '7', touch: true })
    await settle()
    const sent = [
      { name: 'record_changed', data: { kind: 'record_changed', collection: 'quotes', id: '7' } }
    ]
    expect(a.events()).toEqual(sent)
    expect(b.events()).toEqual([])
    // No field names anywhere on the wire, and no extra keys.
    expect(a.raw.chunks.join('')).not.toMatch(/touch|changedFields|title/)
    // A touch for a row the org does not see is not sent.
    emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: '8', touch: true })
    await settle()
    expect(a.events()).toEqual(sent)
    a.raw.end()
    b.raw.end()
  })

  it('sends a workspace-scoped touch only to streams of that workspace; no view = nothing', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      touch: true,
      workspace: 'other-ws'
    })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '2',
      touch: true,
      workspace: 'WS1'
    })
    await settle()
    expect(s.events().map((e) => e.data.id)).toEqual(['2'])
    h.view.mockResolvedValue(null)
    emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: '3', touch: true })
    await settle()
    expect(s.events().map((e) => e.data.id)).toEqual(['2'])
    s.raw.end()
  })

  it('sends a touch naming an organisation only to that organisation', async () => {
    h.may.mockResolvedValue('read')
    const a = open()
    const b = open({ ...A, userId: 'user-b', orgId: 'org-b', orgItemId: '2' })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '7',
      touch: true,
      orgId: 'ORG-A'
    })
    await settle()
    expect(a.events().map((e) => e.data.id)).toEqual(['7'])
    expect(b.events()).toEqual([])
    a.raw.end()
    b.raw.end()
  })

  it("sends a touch only when the org's level at send time is at least minMay", async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      touch: true,
      minMay: 'reply'
    })
    await settle()
    expect(s.events()).toEqual([])
    h.may.mockResolvedValue('edit')
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '2',
      touch: true,
      minMay: 'reply'
    })
    await settle()
    expect(s.events().map((e) => e.data)).toEqual([
      { kind: 'record_changed', collection: 'quotes', id: '2' }
    ])
    s.raw.end()
  })

  it('a flood of touches never closes the stream: extras past the touch cap are dropped', async () => {
    h.may.mockImplementation(() => new Promise(() => {})) // judge never answers
    const s = open()
    for (let i = 0; i < MAX_PENDING_EVENTS + 200; i++)
      emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: `t${i}`, touch: true })
    // Repeats of a waiting record merge (no new slot).
    for (let i = 0; i < 50; i++)
      emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: 't1', touch: true })
    await settle()
    expect(s.raw.ended).toBe(false)
    // At most the cap waits (plus the one being judged).
    expect(h.may.mock.calls.length).toBe(1)
    // Other events still have their own room.
    for (let i = 0; i < 10; i++)
      emitPartnerEvent({
        kind: 'record_changed',
        collection: 'quotes',
        item: `r${i}`,
        changedFields: ['title']
      })
    await settle()
    expect(s.raw.ended).toBe(false)
    s.raw.end()
  })

  it('drops touches past the cap but sends the ones that waited', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    for (let i = 0; i < MAX_PENDING_TOUCHES + 50; i++)
      emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: `t${i}`, touch: true })
    for (let i = 0; i < 40; i++) await settle()
    expect(s.raw.ended).toBe(false)
    const n = s.events().length
    expect(n).toBeGreaterThan(0)
    expect(n).toBeLessThanOrEqual(MAX_PENDING_TOUCHES + 1)
    s.raw.end()
  })

  it('a touch merged with a hidden-field change still goes out once', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '5',
      changedFields: ['secret']
    })
    emitPartnerEvent({ kind: 'record_changed', collection: 'quotes', item: '5', touch: true })
    await settle()
    expect(s.events().map((e) => e.data)).toEqual([
      { kind: 'record_changed', collection: 'quotes', id: '5' }
    ])
    s.raw.end()
  })

  it('sends a notification only to its person, with no ids', async () => {
    const s = open()
    emitPartnerEvent({ kind: 'notification', userId: 'user-b' })
    emitPartnerEvent({ kind: 'notification', userId: 'user-a' })
    await settle()
    expect(s.events().map((e) => e.data)).toEqual([{ kind: 'notification' }])
    s.raw.end()
  })

  it('keeps every payload key inside {kind, collection, id}', async () => {
    h.may.mockResolvedValue('edit')
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      changedFields: ['title']
    })
    emitPartnerEvent({ kind: 'share_added', orgId: 'org-a', collection: 'quotes', item: '1' })
    emitPartnerEvent({ kind: 'share_removed', orgId: 'org-a', collection: 'quotes', item: '1' })
    emitPartnerEvent({ kind: 'notification', userId: 'user-a' })
    await settle()
    expect(s.events().length).toBe(4)
    for (const e of s.events())
      for (const k of Object.keys(e.data)) expect(['kind', 'collection', 'id']).toContain(k)
    s.raw.end()
  })

  it('ends when its member or its org is disabled, not for another', async () => {
    const other = open()
    emitPartnerEvent({ kind: 'member_disabled', userId: 'someone-else' })
    emitPartnerEvent({ kind: 'org_disabled', orgId: 'org-z' })
    await settle()
    expect(other.raw.ended).toBe(false)
    emitPartnerEvent({ kind: 'member_disabled', userId: 'user-a' })
    await settle()
    expect(other.raw.ended).toBe(true)
    const s = open()
    emitPartnerEvent({ kind: 'org_disabled', orgId: 'org-a' })
    await settle()
    expect(s.raw.ended).toBe(true)
  })

  it('a disable naming the id in another letter case still ends the stream at once', async () => {
    const m = open()
    emitPartnerEvent({ kind: 'member_disabled', userId: 'USER-A' })
    await settle()
    expect(m.raw.ended).toBe(true)
    const o = open()
    emitPartnerEvent({ kind: 'org_disabled', orgId: 'ORG-A' })
    await settle()
    expect(o.raw.ended).toBe(true)
  })

  it('sends a heartbeat comment and ends within one heartbeat of a revoked session', async () => {
    const s = open()
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(s.raw.chunks).toContain(': hb\n\n')
    expect(s.raw.ended).toBe(false)
    h.bind.mockResolvedValue('session_ended')
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(s.raw.ended).toBe(true)
  })

  it('ends at the heartbeat when the caller is no longer an active partner', async () => {
    const s = open()
    h.wall.mockResolvedValue({ kind: 'deny' })
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(s.raw.ended).toBe(true)
  })

  it('ends at the heartbeat when any check cannot be made', async () => {
    const s = open()
    h.bind.mockRejectedValue(new Error('redis away'))
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(s.raw.ended).toBe(true)
    const t = open()
    h.bind.mockResolvedValue(null)
    h.wall.mockRejectedValue(new Error('db away'))
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(t.raw.ended).toBe(true)
  })

  it('checks the wall even when the session check throws', async () => {
    const s = open()
    h.bind.mockRejectedValue(new Error('redis away'))
    h.wall.mockResolvedValue({ kind: 'deny' })
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS)
    expect(h.wall).toHaveBeenCalled()
    expect(s.raw.ended).toBe(true)
  })

  it('ends a disable at once, past a judge that is still waiting', async () => {
    let release: (v: string) => void = () => {}
    h.may.mockImplementation(
      () =>
        new Promise((r) => {
          release = r as never
        })
    )
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      changedFields: ['title']
    })
    await settle()
    emitPartnerEvent({ kind: 'member_disabled', userId: 'user-a' })
    expect(s.raw.ended).toBe(true)
    release('read')
    await settle()
    expect(s.events()).toEqual([])
  })

  it('merges repeated changes to one record and closes a stream too far behind', async () => {
    h.may.mockImplementation(() => new Promise(() => {})) // judge never answers
    const s = open()
    for (let i = 0; i < 50; i++)
      emitPartnerEvent({
        kind: 'record_changed',
        collection: 'quotes',
        item: '1',
        changedFields: ['title']
      })
    await settle()
    expect(s.raw.ended).toBe(false)
    for (let i = 0; i < MAX_PENDING_EVENTS + 5; i++)
      emitPartnerEvent({
        kind: 'record_changed',
        collection: 'quotes',
        item: `r${i}`,
        changedFields: ['title']
      })
    expect(s.raw.ended).toBe(true)
  })

  it("sends a create the caller may see (no field rule), not another org's", async () => {
    h.may.mockImplementation(async (_c: PartnerCaller, _col: string, id: string) =>
      id === '5' ? 'read' : null
    )
    const s = open()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '5',
      changedFields: [],
      action: 'create'
    })
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '6',
      changedFields: [],
      action: 'create'
    })
    await settle()
    expect(s.events().map((e) => e.data)).toEqual([
      { kind: 'record_changed', collection: 'quotes', id: '5' }
    ])
  })

  it('closes when a heartbeat check never answers', async () => {
    const s = open()
    h.bind.mockImplementation(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(PARTNER_HEARTBEAT_MS + HEARTBEAT_CHECK_TIMEOUT_MS + 10)
    expect(s.raw.ended).toBe(true)
  })

  it('closeAllPartnerStreams ends every open stream', () => {
    const a = open()
    const b = open({ ...A, userId: 'user-b' })
    closeAllPartnerStreams()
    expect(a.raw.ended && b.raw.ended).toBe(true)
  })

  it('closes the oldest stream when a person opens one past the limit', () => {
    const streams = Array.from({ length: MAX_STREAMS_PER_USER }, () => open())
    expect(streams.every((s) => !s.raw.ended)).toBe(true)
    const fourth = open()
    expect(streams[0]?.raw.ended).toBe(true)
    expect(streams[1]?.raw.ended).toBe(false)
    expect(fourth.raw.ended).toBe(false)
    for (const s of [...streams, fourth]) s.raw.end()
  })

  it('stops listening when the client goes away', async () => {
    h.may.mockResolvedValue('read')
    const s = open()
    s.reqRaw.emit('close')
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '1',
      changedFields: ['title']
    })
    await settle()
    expect(s.events()).toEqual([])
    expect(h.may).not.toHaveBeenCalled()
  })
})
