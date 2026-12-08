import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../types.js'

vi.mock('../db/index.js', () => ({ db: () => ({}) }))
vi.mock('./chat.js', () => ({
  canSeeRoom: async () => true,
  parseRoom: (room: string) => {
    if (room === 'global') return { kind: 'global', room }
    if (room.startsWith('dm:')) return { kind: 'dm', room }
    if (room.startsWith('ch:')) return { kind: 'channel', room }
    if (room.includes(':')) return { kind: 'entity', room }
    return { kind: 'unknown', room }
  }
}))
vi.mock('./huddle-settings.js', () => ({ getHuddleSettings: async () => ({}) }))

import { type HuddleDeps, type HuddleRedis, huddlePeers } from './huddle.js'
import { createSeatOps, type HuddleSeatSink } from './huddle-seat.js'

type AnyMock = ReturnType<typeof vi.fn<(...args: any[]) => any>>

// Vendor chat part 2 (Task 3): the huddle roster without a socket — the rules huddle.test.ts
// pins for the socket path hold for any seat (a vendor's `partner:<uuid>` seat on REST).

/** An in-memory ioredis slice: sorted sets, hashes, strings. */
function fakeRedis(): HuddleRedis & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>()
  const z = (k: string) => (store.get(k) as Map<string, number>) ?? new Map<string, number>()
  const h = (k: string) => (store.get(k) as Map<string, string>) ?? new Map<string, string>()
  return {
    store,
    async zadd(k, score, m) {
      const s = z(k)
      s.set(m, score)
      store.set(k, s)
    },
    async zrem(k, m) {
      z(k).delete(m)
    },
    async zremrangebyscore(k, _min, max) {
      const s = z(k)
      for (const [m, sc] of s) if (sc <= Number(max)) s.delete(m)
    },
    async zrange(k) {
      return [...z(k).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m)
    },
    async zcard(k) {
      return z(k).size
    },
    async hset(k, f, v) {
      const m = h(k)
      m.set(f, v)
      store.set(k, m)
    },
    async hget(k, f) {
      return h(k).get(f) ?? null
    },
    async hdel(k, f) {
      h(k).delete(f)
    },
    async hgetall(k) {
      return Object.fromEntries(h(k))
    },
    async expire() {},
    async set(k, v) {
      store.set(k, v)
    },
    async get(k) {
      const v = store.get(k)
      return typeof v === 'string' ? v : null
    },
    async del(...ks) {
      for (const k of ks) store.delete(k)
    }
  }
}

const userA = { id: 'U-A', first_name: 'Ann', last_name: null, email: 'a@x' } as User
const userB = { id: 'U-B', first_name: 'Bo', last_name: null, email: 'b@x' } as User

const scope = {
  scopedRoom: async (r: string) => r,
  scopedRoomNow: (r: string) => r,
  tenantNow: () => ''
}

function fakeIo() {
  const sent: Array<{ to: string; event: string; payload: unknown }> = []
  return {
    sent,
    to: (to: string) => ({
      emit: (event: string, payload: unknown) => {
        sent.push({ to, event, payload })
      }
    })
  }
}

describe('createSeatOps', () => {
  let redis: ReturnType<typeof fakeRedis>
  let deps: HuddleDeps
  let sink: HuddleSeatSink & {
    toSeat: AnyMock
    enterGroup: AnyMock
    leaveGroup: AnyMock
  }
  let lines: string[]
  let io: ReturnType<typeof fakeIo>
  beforeEach(() => {
    redis = fakeRedis()
    lines = []
    io = fakeIo()
    deps = {
      redis,
      canSeeRoom: async () => true,
      settings: async () => ({ enabled: true, max_participants: 8 }),
      postLine: async (_room, text) => {
        lines.push(text)
      },
      noteWriterRefusal: async () => null,
      postNote: async () => null,
      warn: () => {}
    }
    sink = {
      toSeat: vi.fn<(...args: any[]) => any>(),
      enterGroup: vi.fn<(...args: any[]) => any>(async () => {}),
      leaveGroup: vi.fn<(...args: any[]) => any>()
    }
  })

  it('joins, pings and leaves a non-socket seat with the socket rules', async () => {
    const ops = createSeatOps(io as never, scope, deps, sink)
    expect(await ops.join('partner:a', userA, 'ch:x')).toMatchObject({
      ok: true,
      self: 'partner:a',
      peers: [],
      mode: 'mesh'
    })
    expect(sink.enterGroup).toHaveBeenCalledWith('partner:a', 'ch:x')
    expect(sink.toSeat).toHaveBeenCalledWith('partner:a', 'huddle:joined', {
      room: 'ch:x',
      self: 'partner:a',
      peers: [],
      mode: 'mesh'
    })
    expect(lines).toEqual(['Ann started a huddle'])
    expect(io.sent.some((s) => s.to === 'chat:ch:x' && s.event === 'huddle:peers')).toBe(true)
    expect(await ops.ownerOf('ch:x', 'partner:a')).toBe(String(userA.id))
    expect(await ops.ownerOf('ch:x', 'partner:nobody')).toBeNull()
    expect(await ops.ping('partner:a', userA, 'ch:x')).toBe(true)
    expect(await ops.state('partner:a', userA, 'ch:x', { muted: true, hand: true })).toBe(true)
    const [me] = await huddlePeers(redis, null, 'ch:x')
    expect(me).toMatchObject({ socket: 'partner:a', muted: true })
    expect(me.hand_at).not.toBeNull()
    await ops.leave('partner:a', userA, 'ch:x')
    expect(sink.leaveGroup).toHaveBeenCalledWith('partner:a', 'ch:x')
    expect(await huddlePeers(redis, null, 'ch:x')).toEqual([])
    expect(lines.at(-1)).toMatch(/ended/)
  })

  it('one seat per person: a second seat of the same person displaces the first', async () => {
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('partner:a', userA, 'ch:x')
    await ops.join('partner:b', userA, 'ch:x')
    expect((await huddlePeers(redis, null, 'ch:x')).map((p) => p.socket)).toEqual(['partner:b'])
    expect(sink.toSeat).toHaveBeenCalledWith('partner:a', 'huddle:denied', {
      room: 'ch:x',
      reason: 'moved'
    })
    // The displaced seat's heartbeat never brings it back.
    expect(await ops.ping('partner:a', userA, 'ch:x')).toBe(false)
    expect((await huddlePeers(redis, null, 'ch:x')).map((p) => p.socket)).toEqual(['partner:b'])
  })

  it('ping re-checks canSeeRoom and leaves on refusal', async () => {
    let allowed = true
    deps.canSeeRoom = async () => allowed
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('partner:a', userA, 'ch:x')
    await ops.join('partner:b', userB, 'ch:x')
    allowed = false
    expect(await ops.ping('partner:a', userA, 'ch:x')).toBe(false)
    expect(sink.toSeat).toHaveBeenCalledWith('partner:a', 'huddle:denied', {
      room: 'ch:x',
      reason: 'no-access'
    })
    expect((await huddlePeers(redis, null, 'ch:x')).map((p) => p.socket)).toEqual(['partner:b'])
    expect(await ops.state('partner:b', userB, 'ch:x', { muted: true })).toBe(false)
    expect(await huddlePeers(redis, null, 'ch:x')).toEqual([])
  })

  it('refusals come back as reasons, nothing written', async () => {
    deps.settings = async () => ({ enabled: true, max_participants: 1 })
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('partner:a', userA, 'ch:x')
    expect(await ops.join('partner:b', userB, 'ch:x')).toEqual({ ok: false, reason: 'full' })
    deps.canSeeRoom = async () => false
    expect(await ops.join('partner:c', userB, 'ch:y')).toEqual({ ok: false, reason: 'no-access' })
    deps.settings = async () => ({ enabled: false, max_participants: 8 })
    expect(await ops.join('partner:d', userB, 'ch:z')).toEqual({ ok: false, reason: 'off' })
    expect(await huddlePeers(redis, null, 'ch:y')).toEqual([])
    expect(await huddlePeers(redis, null, 'ch:z')).toEqual([])
  })
})
