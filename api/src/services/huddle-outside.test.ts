import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../types.js'

// Vendor chat part 2 (Task 4): huddles in outside rooms — SFU + relay only, on their own media
// server, never peer to peer and never the internal LiveKit/TURN.

const outsideRooms = vi.hoisted(() => ({ set: new Set<string>(), fail: false }))
vi.mock('../db/index.js', () => ({ db: () => ({}) }))
vi.mock('./chat-outside.js', async (orig) => ({
  ...(await orig<typeof import('./chat-outside.js')>()),
  outsideRoomOf: async (room: string) => {
    if (outsideRooms.fail) throw new Error('db down')
    return outsideRooms.set.has(room)
      ? { room, channelId: 1, orgId: 'ORG', kind: 'outside_group', createdBy: null }
      : null
  },
  chatPartnerOf: async (id: string) =>
    id === 'U-VENDOR' ? { state: 'active', orgId: 'ORG', orgActive: true } : null
}))
vi.mock('./chat.js', () => ({
  canSeeRoom: async () => true,
  parseRoom: (room: string) => {
    if (room.startsWith('dm:')) return { kind: 'dm', room }
    if (room.startsWith('ch:')) return { kind: 'channel', room }
    if (room.includes(':')) return { kind: 'entity', room }
    return { kind: 'unknown', room }
  }
}))
vi.mock('./huddle-settings.js', async (orig) => ({
  ...(await orig<typeof import('./huddle-settings.js')>()),
  getHuddleSettings: async () => ({})
}))
vi.mock('./socket-tenant.js', () => ({
  inSocketTenant: (_s: unknown, h: (...a: unknown[]) => unknown) => h
}))

import {
  type HuddleDeps,
  type HuddleRedis,
  huddleMode,
  huddlePeers,
  registerHuddle
} from './huddle.js'
import { isOutsideRoom, sfuServerFor } from './huddle-outside.js'
import { outsideRoomNameFor } from './huddle-outside-rooms.js'
import { createSeatOps, outsideTokenRoom, rotateOutsideCall } from './huddle-seat.js'
import { normalizeHuddleSettings } from './huddle-settings.js'
import { sfuTokenDecision } from './huddle-sfu.js'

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

type Handler = (...args: any[]) => Promise<void> | void

function fakeSocket(id: string) {
  const handlers = new Map<string, Handler>()
  const emitted: Array<{ event: string; payload: unknown }> = []
  const joined = new Set<string>()
  const socket = {
    id,
    data: {} as Record<string, unknown>,
    on: (ev: string, h: Handler) => {
      handlers.set(ev, h)
    },
    emit: (event: string, payload: unknown) => {
      emitted.push({ event, payload })
    },
    join: (r: string) => {
      joined.add(r)
    },
    leave: (r: string) => {
      joined.delete(r)
    }
  }
  const fire = (ev: string, ...args: unknown[]) => handlers.get(ev)?.(...args)
  return { socket, emitted, joined, fire }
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

const OUT = 'ch:out-0123456789ab'
const staff = { id: 'U-STAFF', first_name: 'Sam', last_name: null, email: 's@x' } as User
const staff2 = { id: 'U-STAFF2', first_name: 'Tia', last_name: null, email: 't@x' } as User
const vendor = { id: 'U-VENDOR', first_name: 'Val', last_name: null, email: 'v@x' } as User

const scope = {
  scopedRoom: async (r: string) => r,
  scopedRoomNow: (r: string) => r,
  tenantNow: () => ''
}
const sink = { toSeat: vi.fn(), enterGroup: vi.fn(async () => {}), leaveGroup: vi.fn() }

const internal = {
  livekit_url: 'wss://inside.example',
  livekit_api_key: 'ik',
  livekit_api_secret: 'is'
}
const outsideServer = {
  livekit_url: 'wss://vendors.example',
  livekit_api_key: 'ok',
  livekit_api_secret: 'os'
}
const settingsWithBoth = normalizeHuddleSettings({
  ...internal,
  outside_livekit_url: outsideServer.livekit_url,
  outside_livekit_api_key: outsideServer.livekit_api_key,
  outside_livekit_api_secret: outsideServer.livekit_api_secret
})
const settingsInternalOnly = normalizeHuddleSettings(internal)

let redis: ReturnType<typeof fakeRedis>
const huddlePeersOf = (room: string) => huddlePeers(redis, null, room)
let deps: HuddleDeps
beforeEach(() => {
  outsideRooms.set = new Set([OUT])
  outsideRooms.fail = false
  redis = fakeRedis()
  deps = {
    redis,
    canSeeRoom: async () => true,
    settings: async () => ({ enabled: true, max_participants: 8, sfu: true, outside_sfu: true }),
    postLine: async () => {},
    noteWriterRefusal: async () => null,
    postNote: async () => null,
    warn: () => {},
    readOnly: async () => false
  }
  sink.toSeat.mockClear()
})

describe('isOutsideRoom / sfuServerFor', () => {
  it('decides by key shape alone (fail closed): any outside-shaped key is outside', async () => {
    expect(await isOutsideRoom(OUT)).toBe(true)
    // Review M-5: an outside-shaped key whose row is missing is still outside (never mesh).
    expect(await isOutsideRoom('ch:out-bbbbbbbbbbbb')).toBe(true)
    expect(await isOutsideRoom('ch:ops')).toBe(false)
    outsideRooms.fail = true
    expect(await isOutsideRoom(OUT)).toBe(true)
    expect(await isOutsideRoom('ch:ops')).toBe(false)
  })

  it('never mints an outside token against the internal server', async () => {
    expect(await sfuServerFor(OUT, settingsWithBoth)).toEqual({
      server: outsideServer,
      outside: true
    })
    expect(await sfuServerFor(OUT, settingsInternalOnly)).toBeNull()
    expect(await sfuServerFor('ch:ops', settingsWithBoth)).toEqual({
      server: internal,
      outside: false
    })
    // a lookup that fails is an outside room: never the internal server
    outsideRooms.fail = true
    expect(await sfuServerFor(OUT, settingsInternalOnly)).toBeNull()
  })
})

describe('seat join in an outside room', () => {
  it('forces an outside huddle onto the SFU from the first person', async () => {
    deps.outside = async () => true
    deps.settings = async () => ({
      enabled: true,
      max_participants: 8,
      sfu: false,
      outside_sfu: true
    })
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect(await ops.join('s1', staff, OUT)).toMatchObject({ ok: true, mode: 'sfu' })
    expect(await huddleMode(redis, null, OUT)).toBe('sfu')
    // a second person stays on the SFU (and is not told to migrate)
    expect(await ops.join('s2', staff2, OUT)).toMatchObject({ ok: true, mode: 'sfu' })
  })

  it('refuses an outside huddle when no outside media server is set', async () => {
    deps.outside = async () => true
    deps.settings = async () => ({
      enabled: true,
      max_participants: 8,
      sfu: true,
      outside_sfu: false
    })
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect(await ops.join('s1', staff, OUT)).toEqual({ ok: false, reason: 'outside-media-off' })
  })

  it('caps an outside huddle at 25, whatever the internal cap', async () => {
    deps.outside = async () => true
    deps.settings = async () => ({ enabled: true, max_participants: 2, outside_sfu: true })
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    for (let i = 0; i < 25; i++) {
      const u = { ...staff, id: `U-${i}` } as User
      expect((await ops.join(`s${i}`, u, OUT)).ok).toBe(true)
    }
    expect(await ops.join('s99', staff2, OUT)).toEqual({ ok: false, reason: 'full' })
  })

  it('without deps.outside the room is looked up, and an internal room is unchanged', async () => {
    deps.settings = async () => ({ enabled: true, max_participants: 8, outside_sfu: false })
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect(await ops.join('s1', staff, OUT)).toEqual({ ok: false, reason: 'outside-media-off' })
    expect(await ops.join('s1', staff, 'ch:ops')).toMatchObject({ ok: true, mode: 'mesh' })
  })
})

describe('a read-only outside room takes no call (Task 6)', () => {
  it('join is refused read-only and a running seat leaves on its next ping', async () => {
    let ro = false
    deps.outside = async () => true
    deps.readOnly = async () => ro
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect((await ops.join('s1', staff, OUT)).ok).toBe(true)
    ro = true
    expect(await ops.join('s2', staff2, OUT)).toEqual({ ok: false, reason: 'read-only' })
    expect(await ops.callRefusal(staff, OUT)).toBe('read-only')
    expect(await ops.ping('s1', staff, OUT)).toBe(false)
    expect(sink.toSeat).toHaveBeenCalledWith('s1', 'huddle:denied', {
      room: OUT,
      reason: 'read-only'
    })
    expect(await ops.mayCall(staff, OUT)).toBe(false)
    expect(await huddleMode(redis, null, OUT)).toBe('mesh') // huddle ended
  })

  it('state from a displaced seat never writes it back', async () => {
    deps.outside = async () => true
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('s2', staff, OUT)
    expect(await ops.state('s1', staff, OUT, { muted: true })).toBe(false)
    expect(await ops.ownerOf(OUT, 's1')).toBeNull()
  })
})

describe('eviction in an outside room never depends on the mode key (review M-6)', () => {
  it('leave and displace evict even when the mode key is gone', async () => {
    deps.outside = async () => true
    const evicted: Array<string | null> = []
    deps.sfuEvict = async ({ identity }) => {
      evicted.push(identity)
    }
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('t1', staff2, OUT)
    // The mode key expired or was deleted: an outside huddle is on the SFU all the same.
    await redis.del(`nvr:huddle:-:${OUT}:mode`)
    await ops.join('s2', staff, OUT) // displaces s1
    expect(evicted).toContain('U-STAFF#s1')
    await redis.del(`nvr:huddle:-:${OUT}:mode`)
    await ops.leave('t1', staff2, OUT)
    expect(evicted).toContain('U-STAFF2#t1')
  })
})

describe('outside calls are registered and reconciled (review I-1)', () => {
  it('a join registers the call before the seat; every roster change asks for a reconcile', async () => {
    deps.outside = async () => true
    const order: string[] = []
    deps.outsideRegister = async (room) => {
      order.push(
        `register:${room}:${(await redis.hgetall(`nvr:huddle:-:${OUT}:m`)).s1 ? 'seated' : 'empty'}`
      )
    }
    deps.outsideReconcile = (room) => {
      order.push(`reconcile:${room}`)
    }
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    expect(order[0]).toBe(`register:${OUT}:empty`)
    expect(order).toContain(`reconcile:${OUT}`)
  })

  it('a call that cannot be registered is refused (fail closed)', async () => {
    deps.outside = async () => true
    deps.outsideRegister = async () => {
      throw new Error('redis down')
    }
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect(await ops.join('s1', staff, OUT)).toEqual({ ok: false, reason: 'unavailable' })
    expect(await ops.ownerOf(OUT, 's1')).toBeNull()
  })
})

describe('an access-loss eviction rotates the call onto a fresh media room (review I-A)', () => {
  it('old room closed, new session, remaining seats told; the evicted seat gets no token', async () => {
    deps.outside = async () => true
    const evicted: Array<{ session: string; identity: string | null }> = []
    deps.sfuEvict = async ({ session, identity }) => {
      evicted.push({ session, identity })
    }
    const told: string[] = []
    deps.outsideNotify = (room) => {
      told.push(room)
    }
    const sent: Array<{ to: string; event: string; payload: unknown }> = []
    const io = {
      to: (to: string) => ({
        emit: (event: string, payload: unknown) => sent.push({ to, event, payload })
      })
    }
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('partner:v1', vendor, OUT)
    const before = await redis.get(`nvr:huddle:-:${OUT}:s`)
    expect(before).toBeTruthy()
    // The vendor loses access: their next ping drops the seat AND moves the call.
    deps.canSeeRoom = async (u) => u.id !== vendor.id
    told.length = 0
    expect(await ops.ping('partner:v1', vendor, OUT)).toBe(false)
    const after = await redis.get(`nvr:huddle:-:${OUT}:s`)
    expect(after).toBeTruthy()
    expect(after).not.toBe(before)
    // The old LiveKit room (named by the old session) is closed for everyone in it.
    expect(evicted).toContainEqual({ session: before, identity: null })
    // Staff in the call are told (value-free) to fetch a token for the new room; vendors too.
    expect(sent).toContainEqual({
      to: `huddle:${OUT}`,
      event: 'huddle:session',
      payload: { room: OUT }
    })
    expect(told).toContain(OUT)
    // The staff seat gets a token for the new room; the evicted seat gets none.
    const peers = await huddlePeersOf(OUT)
    const base = { enabled: true, sfu: true, mode: 'sfu' as const, session: after, peers }
    expect(sfuTokenDecision({ ...base, userId: staff.id, socket: 's1' })).toMatchObject({
      ok: true,
      session: after
    })
    expect(sfuTokenDecision({ ...base, userId: vendor.id, socket: 'partner:v1' }).ok).toBe(false)
  })

  it('an ordinary leave or a second tab never rotates the call', async () => {
    deps.outside = async () => true
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('t1', staff2, OUT)
    const before = await redis.get(`nvr:huddle:-:${OUT}:s`)
    await ops.join('s2', staff, OUT) // displaces s1
    await ops.leave('t1', staff2, OUT)
    expect(await redis.get(`nvr:huddle:-:${OUT}:s`)).toBe(before)
  })

  it('rotateOutsideCall on a call nobody is in does nothing', async () => {
    deps.outside = async () => true
    const io = { to: () => ({ emit: () => {} }) }
    expect(await rotateOutsideCall(io as never, scope, deps, OUT)).toBeNull()
  })
})

describe('a token never names a superseded room (review I-B)', () => {
  it('a token request that raced a move gets the CURRENT room, never the old one', async () => {
    deps.outside = async () => true
    deps.outsideRecord = async (t, room, session) => {
      await outsideRoomNameFor(redis as never, t, room, session)
    }
    const io = { to: () => ({ emit: () => {} }) }
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('s2', staff2, OUT)
    const stale = (await redis.get(`nvr:huddle:-:${OUT}:s`)) as string
    const first = await outsideTokenRoom(io as never, scope, deps, OUT, stale)
    const oldName = first.ok ? first.name : null
    // The call moves (someone was removed) while this request was on its way.
    const moved = await rotateOutsideCall(io as never, scope, deps, OUT, { later: () => {} })
    // The token was judged for the old session: it is judged again for the new one (security
    // review: never a room the checks did not judge) …
    const judged: string[] = []
    const got = await outsideTokenRoom(io as never, scope, deps, OUT, stale, {
      rejudge: async (session) => {
        judged.push(session)
        return true
      }
    })
    expect(judged).toEqual([moved])
    expect(got).toMatchObject({ ok: true, session: moved })
    expect(got.ok && got.name).not.toBe(oldName)
    // … refused when that judgement says no, or when nothing can re-judge it.
    expect(
      await outsideTokenRoom(io as never, scope, deps, OUT, stale, { rejudge: async () => false })
    ).toEqual({ ok: false, why: 'refused' })
    expect(await outsideTokenRoom(io as never, scope, deps, OUT, stale)).toEqual({
      ok: false,
      why: 'refused'
    })
    // The current session needs no second judgement.
    expect(await outsideTokenRoom(io as never, scope, deps, OUT, moved as string)).toMatchObject({
      ok: true,
      session: moved
    })
  })

  it('the room is made BEFORE the final session check; a move landing between says moved (M-a/M-b)', async () => {
    deps.outside = async () => true
    deps.outsideRecord = async (t, room, session) => {
      await outsideRoomNameFor(redis as never, t, room, session)
    }
    const io = { to: () => ({ emit: () => {} }) }
    const ops = createSeatOps(io as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('s2', staff2, OUT)
    const session = (await redis.get(`nvr:huddle:-:${OUT}:s`)) as string
    const order: string[] = []
    const ok = await outsideTokenRoom(io as never, scope, deps, OUT, session, {
      create: async (name) => void order.push(`create:${name}`)
    })
    expect(ok.ok).toBe(true)
    expect(order).toEqual([`create:${ok.ok ? ok.name : ''}`])
    // A move lands right after the room was made: the token is refused as `moved` (the client
    // asks again), and the room just made is the one the move closes.
    const destroyed: string[] = []
    const made: string[] = []
    const raced = await outsideTokenRoom(io as never, scope, deps, OUT, session, {
      create: async (name) => {
        made.push(name)
        await rotateOutsideCall(io as never, scope, deps, OUT, { later: () => {} })
      },
      destroy: async (name) => void destroyed.push(name),
      rejudge: async () => true
    })
    expect(raced).toEqual({ ok: false, why: 'moved' })
    // The room it just made is closed at once (security review), not left to the sweep.
    expect(destroyed).toEqual(made)
    // A failed close is tried again 5 s later.
    const later: Array<{ fn: () => void; ms: number }> = []
    const again: string[] = []
    let failed = false
    const raced2 = await outsideTokenRoom(
      io as never,
      scope,
      deps,
      OUT,
      (await redis.get(`nvr:huddle:-:${OUT}:s`)) as string,
      {
        create: async () => {
          await rotateOutsideCall(io as never, scope, deps, OUT, { later: () => {} })
        },
        destroy: async (name) => {
          if (!failed) {
            failed = true
            throw new Error('down')
          }
          again.push(name)
        },
        rejudge: async () => true,
        later: (fn, ms) => void later.push({ fn, ms })
      }
    )
    expect(raced2).toEqual({ ok: false, why: 'moved' })
    expect(later.map((l) => l.ms)).toEqual([5_000])
    later[0].fn()
    await vi.waitFor(() => expect(again).toHaveLength(1))
    // A call that already moved before the room would be made: nothing is made at all.
    const made2: string[] = []
    // (judged for an older session, so it is judged again — and the call moves meanwhile)
    const early = await outsideTokenRoom(io as never, scope, deps, OUT, session, {
      rejudge: async () => {
        await rotateOutsideCall(io as never, scope, deps, OUT, { later: () => {} })
        return true
      },
      create: async (name) => void made2.push(name)
    })
    expect(early).toEqual({ ok: false, why: 'moved' })
    expect(made2).toEqual([])
    // A room that cannot be made: busy, no token.
    const now = (await redis.get(`nvr:huddle:-:${OUT}:s`)) as string
    expect(
      await outsideTokenRoom(io as never, scope, deps, OUT, now, {
        create: async () => {
          throw new Error('refused')
        }
      })
    ).toEqual({ ok: false, why: 'busy' })
  })

  it('a move closes the old room now and again 5 s and 30 s later', async () => {
    deps.outside = async () => true
    const evicted: Array<string | null> = []
    deps.sfuEvict = async ({ session, identity }) => {
      if (identity === null) evicted.push(session)
    }
    const timers: Array<{ fn: () => void; ms: number }> = []
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.join('s2', staff2, OUT)
    const old = await redis.get(`nvr:huddle:-:${OUT}:s`)
    await rotateOutsideCall({ to: () => ({ emit: () => {} }) } as never, scope, deps, OUT, {
      later: (fn, ms) => void timers.push({ fn, ms })
    })
    expect(evicted).toEqual([old])
    expect(timers.map((t) => t.ms)).toEqual([5_000, 30_000])
    for (const t of timers) t.fn()
    await vi.waitFor(() => expect(evicted).toEqual([old, old, old]))
  })
})

describe('a caller held off after forcing a move (review I-B security)', () => {
  it('cannot rejoin the outside call while held; others can', async () => {
    deps.outside = async () => true
    deps.outsideHeld = async (_t, _room, userId) => userId === vendor.id
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    expect(await ops.join('partner:v1', vendor, OUT)).toEqual({ ok: false, reason: 'wait' })
    expect((await ops.join('s1', staff, OUT)).ok).toBe(true)
  })
})

describe('vendors hear roster changes (Task 5)', () => {
  it('every roster broadcast tells the partner stream through outsideNotify', async () => {
    const told: string[] = []
    deps.outside = async () => true
    deps.outsideNotify = (room) => {
      told.push(room)
    }
    const ops = createSeatOps({ to: () => ({ emit: () => {} }) } as never, scope, deps, sink)
    await ops.join('s1', staff, OUT)
    await ops.leave('s1', staff, OUT)
    // join, the leave's early notice (before the media server drops the seat), the broadcast
    expect(told).toEqual([OUT, OUT, OUT])
  })
})

describe('the socket path in an outside room', () => {
  it('drops huddle:signal in an outside room', async () => {
    const sent: Array<{ to: string; event: string }> = []
    const io = { to: (to: string) => ({ emit: (event: string) => sent.push({ to, event }) }) }
    const a = fakeSocket('S1')
    const b = fakeSocket('S2')
    registerHuddle(io as never, a.socket as never, () => staff, scope, deps)
    registerHuddle(io as never, b.socket as never, () => staff2, scope, deps)
    await a.fire('huddle:join', { room: OUT, relay: true })
    await b.fire('huddle:join', { room: OUT, relay: true })
    sent.length = 0
    await a.fire('huddle:signal', { room: OUT, to: 'S2', data: { sdp: 'x' } })
    expect(sent.filter((s) => s.event === 'huddle:signal')).toEqual([])
    expect(a.emitted.at(-1)).toEqual({
      event: 'huddle:denied',
      payload: { room: OUT, reason: 'relay-only' }
    })
  })

  it('an old client (no relay signal) is refused update-needed in an outside room only', async () => {
    const a = fakeSocket('S1')
    registerHuddle(
      { to: () => ({ emit: () => {} }) } as never,
      a.socket as never,
      () => staff,
      scope,
      deps
    )
    await a.fire('huddle:join', { room: OUT })
    expect(a.emitted.at(-1)).toEqual({
      event: 'huddle:denied',
      payload: { room: OUT, reason: 'update-needed' }
    })
    expect(await huddlePeersOf(OUT)).toEqual([])
    // An internal room is unchanged for old clients.
    await a.fire('huddle:join', { room: 'ch:ops' })
    expect(a.emitted.some((e) => e.event === 'huddle:joined')).toBe(true)
  })

  it('a socket drop starts the reconnect grace; an explicit leave does not (review I-C)', async () => {
    const marked: Array<[string, string]> = []
    deps.outside = async () => true
    deps.outsideReconnecting = async (_t, room, userId) => void marked.push([room, userId])
    const a = fakeSocket('S1')
    registerHuddle(
      { to: () => ({ emit: () => {} }) } as never,
      a.socket as never,
      () => staff,
      scope,
      deps
    )
    await a.fire('huddle:join', { room: OUT, relay: true })
    await a.fire('huddle:leave', { room: OUT })
    expect(marked).toEqual([])
    await a.fire('huddle:join', { room: OUT, relay: true })
    await a.fire('disconnect')
    expect(marked).toEqual([[OUT, staff.id]])
    // The rejoin from a new socket within the grace is a plain join (never `wait`).
    const b = fakeSocket('S2')
    registerHuddle(
      { to: () => ({ emit: () => {} }) } as never,
      b.socket as never,
      () => staff,
      scope,
      deps
    )
    await b.fire('huddle:join', { room: OUT, relay: true })
    expect(b.emitted.some((e) => e.event === 'huddle:joined')).toBe(true)
  })

  it('a partner account is refused on the socket path (defensive)', async () => {
    const a = fakeSocket('S1')
    registerHuddle(
      { to: () => ({ emit: () => {} }) } as never,
      a.socket as never,
      () => vendor,
      scope,
      deps
    )
    await a.fire('huddle:join', { room: OUT })
    expect(a.emitted.at(-1)).toEqual({
      event: 'huddle:denied',
      payload: { room: OUT, reason: 'partner' }
    })
  })
})
