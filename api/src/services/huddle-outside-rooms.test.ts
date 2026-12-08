import { describe, expect, it, vi } from 'vitest'

// Security review of the room-tag change: the full LiveKit name of every outside room is recorded
// when its first token is minted, so a tag change mid-call never splits the call or hides its
// room from eviction, rotation and cleanup; the previous tag's prefix stays ours for a window.

const tag = vi.hoisted(() => ({ v: 'aaaaaaaaaa' }))
vi.mock('./huddle-outside.js', () => ({ outsideRoomTag: () => tag.v }))

const rooms = await import('./huddle-outside-rooms.js')
const { outsideSfuRoomName } = await import('./huddle-sfu.js')

function fakeRedis() {
  const h = new Map<string, Map<string, string>>()
  const kv = new Map<string, string>()
  return {
    h,
    kv,
    async hset(k: string, f: string, v: string) {
      const m = h.get(k) ?? new Map()
      m.set(f, v)
      h.set(k, m)
    },
    async hgetall(k: string) {
      return Object.fromEntries(h.get(k) ?? [])
    },
    async hdel(k: string, f: string) {
      h.get(k)?.delete(f)
    },
    async expire(_key: string, _ttl?: number) {},
    async get(k: string) {
      return kv.get(k) ?? null
    },
    async set(k: string, v: string) {
      kv.set(k, v)
    }
  }
}

const R = 'ch:out-0123456789ab'

describe('recorded outside rooms', () => {
  it('a call keeps its recorded room name when the tag changes mid-call', async () => {
    const redis = fakeRedis()
    tag.v = 'aaaaaaaaaa'
    const first = await rooms.outsideRoomNameFor(redis as never, null, R, 'S1', 1)
    expect(first).toBe(outsideSfuRoomName('aaaaaaaaaa', null, R, 'S1'))
    tag.v = 'bbbbbbbbbb'
    expect(await rooms.outsideRoomNameFor(redis as never, null, R, 'S1', 2)).toBe(first)
    expect(await rooms.outsideRoomNamesOf(redis as never, null, R, 'S1')).toEqual({
      names: [first],
      recorded: true
    })
    // A new session (a rotation) gets a room under the new tag.
    const next = await rooms.outsideRoomNameFor(redis as never, null, R, 'S2', 3)
    expect(next.startsWith('nvr-obbbbbbbbbb-')).toBe(true)
    expect(
      (await rooms.recordedOutsideRooms(redis as never, null)).map((r) => r.name).sort()
    ).toEqual([first, next].sort())
  })

  it('no record for a live session is UNKNOWN: every name it could have, never a guess', async () => {
    const redis = fakeRedis()
    tag.v = 'aaaaaaaaaa'
    await rooms.outsidePrefixes(redis as never, null, 1_000) // the tag in force is noted
    tag.v = 'bbbbbbbbbb'
    // The record expired / was lost while the call ran.
    const got = await rooms.outsideRoomNamesOf(redis as never, null, R, 'S1', 2_000)
    expect(got.recorded).toBe(false)
    expect(got.names.sort()).toEqual(
      [
        outsideSfuRoomName('bbbbbbbbbb', null, R, 'S1'),
        outsideSfuRoomName('aaaaaaaaaa', null, R, 'S1')
      ].sort()
    )
  })

  it('every use of a live record renews it (no expiry mid-call)', async () => {
    const redis = fakeRedis()
    const expire = vi.fn(async (_key: string, _ttl?: number) => {})
    redis.expire = expire
    await rooms.outsideRoomNameFor(redis as never, null, R, 'S1')
    expire.mockClear()
    await rooms.outsideRoomNameFor(redis as never, null, R, 'S1')
    await rooms.outsideRoomNamesOf(redis as never, null, R, 'S1')
    await rooms.keepOutsideRooms(redis as never, null)
    expect(expire.mock.calls.filter((c) => String(c[0]).endsWith(':outside-rooms'))).toHaveLength(3)
  })

  it('a name that cannot be recorded throws (the token is refused)', async () => {
    const redis = fakeRedis()
    redis.hset = async () => {
      throw new Error('down')
    }
    await expect(rooms.outsideRoomNameFor(redis as never, null, R, 'S1')).rejects.toThrow()
  })

  it('the previous tag stays ours for one keep window after a change', async () => {
    const redis = fakeRedis()
    tag.v = 'aaaaaaaaaa'
    expect(await rooms.outsidePrefixes(redis as never, null, 1_000)).toEqual(['nvr-oaaaaaaaaaa-'])
    tag.v = 'bbbbbbbbbb'
    expect(await rooms.outsidePrefixes(redis as never, null, 2_000)).toEqual([
      'nvr-obbbbbbbbbb-',
      'nvr-oaaaaaaaaaa-'
    ])
    expect(
      await rooms.outsidePrefixes(
        redis as never,
        null,
        2_000 + rooms.OUTSIDE_ROOM_RECORD_KEEP_MS - 1
      )
    ).toHaveLength(2)
    expect(
      await rooms.outsidePrefixes(redis as never, null, 2_001 + rooms.OUTSIDE_ROOM_RECORD_KEEP_MS)
    ).toEqual(['nvr-obbbbbbbbbb-'])
    expect(rooms.OUTSIDE_ROOM_RECORD_KEEP_MS).toBeGreaterThanOrEqual(600_000)
  })
})

describe('holding off a caller', () => {
  it('held for a minute; a failed read counts as held', async () => {
    const redis = fakeRedis()
    expect(await rooms.outsideCallerHeld(redis as never, null, R, 'u1')).toBe(false)
    await rooms.holdOutsideCaller(redis as never, null, R, 'u1')
    expect(await rooms.outsideCallerHeld(redis as never, null, R, 'U1')).toBe(true)
    expect(rooms.OUTSIDE_CALLER_HOLD_S).toBe(60)
    const broken = {
      get: async () => {
        throw new Error('down')
      }
    }
    expect(await rooms.outsideCallerHeld(broken as never, null, R, 'u2')).toBe(true)
  })
})

describe('reconnect grace and forced-move count (review I-C)', () => {
  it('a dropped seat is in grace for 20 s; a failed read is no grace', async () => {
    const redis = fakeRedis()
    expect(await rooms.outsideReconnecting(redis as never, null, R, 'u1')).toBe(false)
    await rooms.markOutsideReconnecting(redis as never, null, R, 'u1')
    expect(await rooms.outsideReconnecting(redis as never, null, R, 'U1')).toBe(true)
    expect(rooms.OUTSIDE_RECONNECT_GRACE_S).toBeLessThanOrEqual(30)
    const broken = { get: async () => Promise.reject(new Error('down')) }
    expect(await rooms.outsideReconnecting(broken as never, null, R, 'u1')).toBe(false)
  })

  it('the first forced move is free, the second in the window a repeat; a failed read = repeat', async () => {
    const redis = fakeRedis()
    expect(await rooms.noteForcedMove(redis as never, null, R, 'u1')).toBe('first')
    expect(await rooms.noteForcedMove(redis as never, null, R, 'U1')).toBe('repeat')
    expect(await rooms.noteForcedMove(redis as never, null, R, 'u2')).toBe('first')
    const broken = { get: async () => Promise.reject(new Error('down')), set: async () => {} }
    expect(await rooms.noteForcedMove(broken as never, null, R, 'u3')).toBe('repeat')
  })
})
