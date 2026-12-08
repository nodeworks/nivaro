import { describe, expect, it, vi } from 'vitest'

// Partner chat Task 6: the bus shapes for chat, typing and presence, and announceOutsideChat on
// an internal room.

const emitted = vi.hoisted(() => [] as unknown[])
vi.mock('../../../services/chat-outside.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/chat-outside.js')>()),
  outsideRoomOf: vi.fn(async (room: string) =>
    room === 'ch:out-0123456789ab'
      ? { room, channelId: 1, orgId: 'ORG-A', kind: 'outside_group', createdBy: null }
      : null
  )
}))

const bus = await import('../../../services/partner/bus.js')
const live = await import('../../../services/partner/chat-live.js')

const ROOM = 'ch:out-0123456789ab'

describe('partner bus chat shapes', () => {
  it('parseEvent accepts the chat, chat_typing and presence shapes', () => {
    expect(bus.parseEvent({ kind: 'chat', orgId: 'ORG-A', room: ROOM, what: 'message' })).toEqual({
      kind: 'chat',
      orgId: 'ORG-A',
      room: ROOM,
      what: 'message'
    })
    expect(
      bus.parseEvent({
        kind: 'chat_typing',
        orgId: 'ORG-A',
        room: ROOM,
        userId: 'U-1',
        state: 'stop'
      })
    ).toEqual({ kind: 'chat_typing', orgId: 'ORG-A', room: ROOM, userId: 'U-1', state: 'stop' })
    expect(bus.parseEvent({ kind: 'presence', userIds: ['U-1', 'U-2'] })).toEqual({
      kind: 'presence',
      userIds: ['U-1', 'U-2']
    })
  })

  it('refuses a room that is not an outside key, a bad state or kind, and drops extra keys', () => {
    expect(bus.parseEvent({ kind: 'chat', orgId: 'O', room: 'dm:A:B', what: 'message' })).toBeNull()
    expect(bus.parseEvent({ kind: 'chat', orgId: 'O', room: ROOM, what: 'text' })).toBeNull()
    expect(
      bus.parseEvent({ kind: 'chat_typing', orgId: 'O', room: ROOM, userId: 'U', state: 'go' })
    ).toBeNull()
    expect(bus.parseEvent({ kind: 'presence', userIds: ['ok', { x: 1 }] })).toBeNull()
    expect(
      bus.parseEvent({ kind: 'presence', userIds: Array.from({ length: 201 }, (_, i) => `U${i}`) })
    ).toBeNull()
    expect(
      bus.parseEvent({
        kind: 'chat',
        orgId: 'O',
        room: ROOM,
        what: 'read',
        message: 'secret margin',
        sender_name: 'Sam'
      })
    ).toEqual({ kind: 'chat', orgId: 'O', room: ROOM, what: 'read' })
  })

  it('announceOutsideChat on an internal room emits nothing', async () => {
    const off = bus.onPartnerEvent((e) => emitted.push(e))
    await live.announceOutsideChat('ch:general', 'message')
    await live.announceOutsideChat('dm:A:B', 'message')
    await live.announceOutsideTyping('global', 'U', 'start')
    expect(emitted).toEqual([])
    await live.announceOutsideChat(ROOM, 'message')
    expect(emitted).toEqual([{ kind: 'chat', orgId: 'ORG-A', room: ROOM, what: 'message' }])
    off()
  })
})

// Vendor chat part 2 (Task 5): huddle and ring events.
describe('partner bus huddle + ring shapes', () => {
  it('parseEvent accepts chat what huddle', () => {
    expect(bus.parseEvent({ kind: 'chat', orgId: 'ORG-A', room: ROOM, what: 'huddle' })).toEqual({
      kind: 'chat',
      orgId: 'ORG-A',
      room: ROOM,
      what: 'huddle'
    })
  })

  it('parseEvent accepts chat_ring exactly and refuses extra keys or a non-outside room', () => {
    expect(
      bus.parseEvent({ kind: 'chat_ring', orgId: 'ORG-A', room: ROOM, userId: 'U-1' })
    ).toEqual({ kind: 'chat_ring', orgId: 'ORG-A', room: ROOM, userId: 'U-1' })
    expect(
      bus.parseEvent({ kind: 'chat_ring', orgId: 'ORG-A', room: ROOM, userId: 'U-1', name: 'Sam' })
    ).toBeNull()
    expect(
      bus.parseEvent({ kind: 'chat_ring', orgId: 'ORG-A', room: 'ch:general', userId: 'U-1' })
    ).toBeNull()
    expect(bus.parseEvent({ kind: 'chat_ring', orgId: 'ORG-A', room: ROOM })).toBeNull()
    expect(
      bus.parseEvent({ kind: 'chat_ring', orgId: 'ORG A!', room: ROOM, userId: 'U-1' })
    ).toBeNull()
  })

  it('announceOutsideRing tells the bus for an outside room only, and never throws', async () => {
    const got: unknown[] = []
    const off = bus.onPartnerEvent((e) => got.push(e))
    await live.announceOutsideRing('ch:general', 'u-1')
    await live.announceOutsideRing(ROOM, 'not an id!')
    expect(got).toEqual([])
    await live.announceOutsideRing(ROOM, 'u-1')
    expect(got).toEqual([{ kind: 'chat_ring', orgId: 'ORG-A', room: ROOM, userId: 'U-1' }])
    await live.announceOutsideChat(ROOM, 'huddle', 'u-1')
    expect(got.at(-1)).toEqual({ kind: 'chat', orgId: 'ORG-A', room: ROOM, what: 'huddle' })
    off()
  })
})
