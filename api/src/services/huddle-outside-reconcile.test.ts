import { describe, expect, it, vi } from 'vitest'

// Review I-1: LiveKit refreshes a connected participant's token, so a vendor evicted for access
// loss could reconnect with the refreshed token and sit in the call with no roster seat. The
// reconcile makes the roster the truth on the outside media server: every identity in a room
// this instance owns must be a live seat whose person may still call there.

vi.mock('../db/index.js', () => ({ db: () => ({}) }))

const {
  createOutsideReconciler,
  OUTSIDE_RECONCILE_MAX_KNOWN,
  OUTSIDE_RECONCILE_MAX_ROOMS,
  OUTSIDE_UNKNOWN_ROOM_GRACE_S
} = await import('./huddle-outside-reconcile.js')
const { outsideSfuRoomName } = await import('./huddle-sfu.js')

const A = 'ch:out-aaaaaaaaaaaa'
const B = 'ch:out-bbbbbbbbbbbb'
const TAG = 'tag0000001'
const NOW_S = 1_800_000_000
const SERVER = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 's' }
const nameOf = (room: string, session: string) => outsideSfuRoomName(TAG, null, room, session)

/** A fake RoomService + roster: rooms → identities; Nivaro rooms → session + seats. */
function world() {
  const lk = new Map<string, { created_s: number; ids: Set<string> }>()
  const sessions = new Map<string, string>()
  const seats = new Map<string, Array<{ socket: string; user: string }>>()
  const registry = new Set<string>()
  const refused = new Map<string, 'no-access' | 'read-only'>()
  const removed: string[] = []
  const deleted: string[] = []
  const warns: string[] = []
  const fail = { list: false, listRooms: false, check: false, remove: false }
  let server: typeof SERVER | null = SERVER
  const deps = {
    server: async () => server,
    tag: () => TAG,
    tenant: () => null,
    now: () => NOW_S * 1000,
    session: async (room: string) => sessions.get(room) ?? null,
    peers: async (room: string) => seats.get(room) ?? [],
    registry: {
      members: async () => [...registry],
      add: async (room: string) => {
        registry.add(room)
      },
      remove: async (room: string) => {
        registry.delete(room)
      },
      keep: async () => undefined
    },
    listRooms: async () => {
      if (fail.listRooms) throw new Error('down')
      return [...lk.entries()].map(([name, r]) => ({ name, created_s: r.created_s }))
    },
    listParticipants: async (_s: unknown, room: string) => {
      if (fail.list) throw new Error('down')
      return [...(lk.get(room)?.ids ?? [])]
    },
    removeParticipant: async (_s: unknown, room: string, identity: string) => {
      if (fail.remove) throw new Error('down')
      removed.push(identity)
      lk.get(room)?.ids.delete(identity)
    },
    deleteRoom: async (_s: unknown, room: string) => {
      deleted.push(room)
      lk.delete(room)
    },
    callRefusal: async (userId: string, _room: string) => {
      if (fail.check) throw new Error('db down')
      return refused.get(userId) ?? null
    },
    warn: (_o: Record<string, unknown>, msg: string) => {
      warns.push(msg)
    }
  }
  /** A running outside huddle in `room`: session, registry, seats, and LiveKit participants. */
  function call(
    room: string,
    session: string,
    people: Array<[string, string]>,
    extra: string[] = []
  ) {
    sessions.set(room, session)
    registry.add(room)
    seats.set(
      room,
      people.map(([user, socket]) => ({ socket, user }))
    )
    lk.set(nameOf(room, session), {
      created_s: NOW_S - 600,
      ids: new Set([...people.map(([u, s]) => `${u}#${s}`), ...extra])
    })
  }
  return {
    deps,
    lk,
    sessions,
    seats,
    registry,
    refused,
    removed,
    deleted,
    warns,
    fail,
    setServer: (s: typeof SERVER | null) => {
      server = s
    },
    call
  }
}

describe('reconcileRoom (one room, on every roster change)', () => {
  it('removes an identity with no live seat (a replayed refreshed token)', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:old-seat'])
    const r = createOutsideReconciler(w.deps)
    await r.reconcileRoom(A)
    expect(w.removed).toEqual(['U-VENDOR#partner:old-seat'])
  })

  it('a removal moves the call to a fresh media room; nothing removed, nothing moved (I-A)', async () => {
    const w = world()
    const rotated: string[] = []
    const deps = { ...w.deps, rotate: async (room: string) => void rotated.push(room) }
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:replayed'])
    w.refused.set('U-VENDOR', 'no-access') // evicted for lost access
    w.call(B, 'S2', [['U-STAFF', 'sock2']])
    const r = createOutsideReconciler(deps)
    await r.reconcileRoom(A)
    await r.reconcileRoom(B)
    expect(rotated).toEqual([A])
  })

  it('removes a seated person who may no longer call there (no access / read-only)', async () => {
    const w = world()
    w.call(A, 'S1', [
      ['U-STAFF', 'sock1'],
      ['U-VENDOR', 'partner:v1'],
      ['U-OTHER', 'partner:v2']
    ])
    w.refused.set('U-VENDOR', 'no-access')
    w.refused.set('U-OTHER', 'read-only')
    await createOutsideReconciler(w.deps).reconcileRoom(A)
    expect(w.removed.sort()).toEqual(['U-OTHER#partner:v2', 'U-VENDOR#partner:v1'])
  })

  it('a seat taken by the same person on another socket does not cover the old identity', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock2']], ['U-STAFF#sock1'])
    await createOutsideReconciler(w.deps).reconcileRoom(A)
    expect(w.removed).toEqual(['U-STAFF#sock1'])
  })

  it('matches the seat owner case-insensitively and keeps the allowed', async () => {
    const w = world()
    w.call(A, 'S1', [['u-staff', 'sock1']], [])
    w.lk.get(nameOf(A, 'S1'))?.ids.add('U-STAFF#sock1')
    w.lk.get(nameOf(A, 'S1'))?.ids.delete('u-staff#sock1')
    await createOutsideReconciler(w.deps).reconcileRoom(A)
    expect(w.removed).toEqual([])
  })

  it('fails closed: a check that throws removes; a failed list removes nobody and logs', async () => {
    const w = world()
    w.call(A, 'S1', [['U-VENDOR', 'partner:v1']])
    w.fail.check = true
    await createOutsideReconciler(w.deps).reconcileRoom(A)
    expect(w.removed).toEqual(['U-VENDOR#partner:v1'])
    const w2 = world()
    w2.call(A, 'S1', [['U-VENDOR', 'partner:v1']], ['U-GHOST#x'])
    w2.fail.list = true
    const out = await createOutsideReconciler(w2.deps).reconcileRoom(A)
    expect(out).toEqual({ ok: false })
    expect(w2.removed).toEqual([])
    expect(w2.warns.join(' ')).toMatch(/list/i)
  })

  it('an unparsable identity is removed; nothing happens without a server or a huddle', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['nohash'])
    await createOutsideReconciler(w.deps).reconcileRoom(A)
    expect(w.removed).toEqual(['nohash'])
    const w2 = world()
    w2.call(A, 'S1', [], ['U-X#y'])
    w2.setServer(null)
    await createOutsideReconciler(w2.deps).reconcileRoom(A)
    w2.sessions.delete(A)
    w2.setServer(SERVER)
    await createOutsideReconciler(w2.deps).reconcileRoom(A)
    expect(w2.removed).toEqual([])
  })

  it('never touches an internal room', async () => {
    const w = world()
    const r = createOutsideReconciler(w.deps)
    expect(await r.reconcileRoom('ch:ops')).toEqual({ ok: true, removed: 0 })
  })
})

describe('sweep (every 15 s, the leader only)', () => {
  it('reconciles every registered room and closes rooms of ours no live huddle names', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:gone'])
    // B's huddle ended; a replayed token re-created its old LiveKit room.
    w.lk.set(nameOf(B, 'OLD'), { created_s: NOW_S - 120, ids: new Set(['U-VENDOR#partner:b']) })
    // Another environment's room on the same server, and a room of ours made seconds ago.
    w.lk.set(outsideSfuRoomName('othertag00', null, B, 'X'), { created_s: 1, ids: new Set() })
    w.lk.set(nameOf(B, 'NEW'), { created_s: NOW_S - 2, ids: new Set() })
    const out = await createOutsideReconciler(w.deps).sweep()
    expect(w.removed).toEqual(['U-VENDOR#partner:gone'])
    expect(w.deleted).toEqual([nameOf(B, 'OLD')])
    expect(out).toMatchObject({ rooms: 1, removed: 1, closed: 1 })
    expect(OUTSIDE_UNKNOWN_ROOM_GRACE_S).toBeGreaterThan(2)
  })

  it('forgets registered rooms whose huddle ended', async () => {
    const w = world()
    w.registry.add(A)
    await createOutsideReconciler(w.deps).sweep()
    expect(w.registry.has(A)).toBe(false)
  })

  it('is bounded per tick and reaches every room over successive ticks', async () => {
    const w = world()
    const n = OUTSIDE_RECONCILE_MAX_ROOMS + 7
    const rooms: string[] = []
    for (let i = 0; i < n; i++) {
      const room = `ch:out-${i.toString(16).padStart(12, '0')}`
      rooms.push(room)
      w.call(room, `S${i}`, [['U-STAFF', `sock${i}`]], [`U-GHOST#${i}`])
    }
    const r = createOutsideReconciler(w.deps)
    const first = await r.sweep()
    expect(first.rooms).toBe(OUTSIDE_RECONCILE_MAX_ROOMS)
    await r.sweep()
    expect(new Set(w.removed).size).toBe(n)
  })

  it('past the per-tick read cap, each tick reads the next registered calls in turn (N-1)', async () => {
    const w = world()
    const n = OUTSIDE_RECONCILE_MAX_KNOWN + 10
    const rooms = Array.from({ length: n }, (_, i) => `ch:out-${i.toString(16).padStart(12, '0')}`)
    // The first ones are registered calls just starting (no session yet, kept); the last ten run,
    // each with someone on the server who has no seat.
    for (const room of rooms.slice(0, OUTSIDE_RECONCILE_MAX_KNOWN)) w.registry.add(room)
    for (const room of rooms.slice(OUTSIDE_RECONCILE_MAX_KNOWN))
      w.call(room, `S-${room}`, [['U-STAFF', `sock-${room}`]], [`U-GHOST#${room}`])
    w.lk.set(nameOf(A, 'OLD'), { created_s: 1, ids: new Set() })
    const deps = { ...w.deps, registry: { ...w.deps.registry, since: async () => NOW_S * 1000 } }
    const r = createOutsideReconciler(deps)
    await r.sweep()
    await r.sweep()
    expect(new Set(w.removed).size).toBe(10)
    // Never judged whole: unknown rooms are left alone those ticks.
    expect(w.deleted).toEqual([])
  })

  it('a Redis failure on one call is logged and the rest of the tick goes on (N-1)', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-GHOST#a'])
    w.call(B, 'S2', [['U-STAFF', 'sock2']], ['U-GHOST#b'])
    w.lk.set(nameOf(B, 'OLD'), { created_s: 1, ids: new Set() })
    const deps = {
      ...w.deps,
      session: async (room: string) => {
        if (room === A) throw new Error('redis down')
        return w.sessions.get(room) ?? null
      }
    }
    await createOutsideReconciler(deps).sweep()
    expect(w.removed).toEqual(['U-GHOST#b'])
    expect(w.warns.join(' ')).toMatch(/could not read/)
    // A call it could not read might own an unknown-looking room: none is closed that tick.
    expect(w.deleted).toEqual([])
  })

  it('a failed room list logs and closes nothing; no server = nothing at all', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']])
    w.lk.set(nameOf(B, 'OLD'), { created_s: 1, ids: new Set() })
    w.fail.listRooms = true
    await createOutsideReconciler(w.deps).sweep()
    expect(w.deleted).toEqual([])
    expect(w.warns.join(' ')).toMatch(/list/i)
    const w2 = world()
    w2.setServer(null)
    expect(await createOutsideReconciler(w2.deps).sweep()).toEqual({
      rooms: 0,
      removed: 0,
      closed: 0
    })
  })
})

describe('sweep on a replaced outside server (security review of M-3)', () => {
  it('closes our rooms on a retired server every tick of its window, even with none set now', async () => {
    const w = world()
    const OLD = { livekit_url: 'wss://old.example', livekit_api_key: 'k', livekit_api_secret: 's' }
    const oldRooms = new Map([
      [nameOf(A, 'S1'), NOW_S - 1],
      [outsideSfuRoomName('othertag00', null, A, 'S1'), NOW_S - 1]
    ])
    const deleted: string[] = []
    const deps = {
      ...w.deps,
      retired: () => [OLD],
      listRooms: async (srv: typeof SERVER) =>
        srv === OLD
          ? [...oldRooms].map(([name, created_s]) => ({ name, created_s }))
          : w.deps.listRooms(),
      deleteRoom: async (srv: typeof SERVER, room: string) => {
        if (srv === OLD) deleted.push(room)
        else await w.deps.deleteRoom(srv, room)
      }
    }
    w.setServer(null)
    const out = await createOutsideReconciler(deps).sweep()
    // Ours only, however young (nobody may be on the old server at all).
    expect(deleted).toEqual([nameOf(A, 'S1')])
    expect(out.closed).toBe(1)
  })

  it('a failed list on the retired server logs and the sweep goes on', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-GHOST#x'])
    const OLD = { livekit_url: 'wss://old.example', livekit_api_key: 'k', livekit_api_secret: 's' }
    const deps = {
      ...w.deps,
      retired: () => [OLD],
      listRooms: async (srv: typeof SERVER) => {
        if (srv === OLD) throw new Error('down')
        return w.deps.listRooms()
      }
    }
    await createOutsideReconciler(deps).sweep()
    expect(w.warns.join(' ')).toMatch(/replaced outside server/)
    expect(w.removed).toEqual(['U-GHOST#x'])
  })
})

describe('the instance tag changed mid-call (security review of the tag change)', () => {
  it('a running call keeps being reconciled in its recorded old-tag room', async () => {
    const w = world()
    const OLD = 'oldtag0000'
    const oldName = outsideSfuRoomName(OLD, null, A, 'S1')
    w.call(A, 'S1', [['U-STAFF', 'sock1']])
    // The call's room was made (and recorded) under the old tag.
    const lkRoom = w.lk.get(nameOf(A, 'S1'))
    w.lk.delete(nameOf(A, 'S1'))
    w.lk.set(oldName, {
      created_s: NOW_S - 600,
      ids: new Set([...(lkRoom?.ids ?? []), 'U-VENDOR#gone'])
    })
    w.refused.set('U-VENDOR', 'no-access')
    const rotated: string[] = []
    const deps = {
      ...w.deps,
      roomNames: async (room: string, session: string) => ({
        names: [room === A && session === 'S1' ? oldName : nameOf(room, session)],
        recorded: true
      }),
      recorded: async () => [{ name: oldName, room: A, session: 'S1', at: NOW_S * 1000 - 600_000 }],
      prefixes: async () => [outsideSfuRoomName(TAG, null, A, 'x').slice(0, 16)],
      rotate: async (room: string) => void rotated.push(room)
    }
    const out = await createOutsideReconciler(deps).sweep()
    expect(w.removed).toEqual(['U-VENDOR#gone'])
    expect(rotated).toEqual([A])
    // Live and recorded: never closed as unknown.
    expect(w.deleted).toEqual([])
    expect(out.removed).toBe(1)
  })

  it("an ended call's recorded room and a previous tag's rooms are closed; records age out", async () => {
    const w = world()
    const OLD = 'oldtag0000'
    const endedName = outsideSfuRoomName('othertag99', null, B, 'GONE') // recorded, any tag
    const prevName = outsideSfuRoomName(OLD, null, A, 'X') // previous tag, not recorded
    const strangers = outsideSfuRoomName('zzzzzzzzzz', null, A, 'X')
    w.lk.set(endedName, { created_s: NOW_S - 120, ids: new Set(['U-VENDOR#replay']) })
    w.lk.set(prevName, { created_s: NOW_S - 120, ids: new Set() })
    w.lk.set(strangers, { created_s: NOW_S - 120, ids: new Set() })
    const forgotten: string[] = []
    const deps = {
      ...w.deps,
      recorded: async () => [
        { name: endedName, room: B, session: 'GONE', at: NOW_S * 1000 - 120_000 },
        { name: 'nvr-oold-long-gone', room: B, session: 'G2', at: 1 }
      ],
      prefixes: async () => [`nvr-o${TAG}-`, `nvr-o${OLD}-`],
      forget: async (name: string) => void forgotten.push(name)
    }
    await createOutsideReconciler(deps).sweep()
    expect(w.deleted.sort()).toEqual([endedName, prevName].sort())
    // Not listed any more and past the keep window: forgotten.
    expect(forgotten).toEqual(['nvr-oold-long-gone'])
  })
})

describe('a live call without a room record (security review: no current-tag guess)', () => {
  it('record lost mid-call (expired, tag changed): the call is moved, never guessed', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#replay'])
    const rotated: string[] = []
    const deps = {
      ...w.deps,
      roomNames: async (room: string, session: string) => ({
        names: [outsideSfuRoomName('newtag0000', null, room, session), nameOf(room, session)],
        recorded: false
      }),
      rotate: async (room: string) => void rotated.push(room)
    }
    const r = createOutsideReconciler(deps)
    await r.reconcileRoom(A)
    expect(rotated).toEqual([A])
    // Nobody is listed or removed from a guessed room.
    expect(w.removed).toEqual([])
    rotated.length = 0
    await r.sweep()
    expect(rotated).toEqual([A])
    expect(w.warns.join(' ')).toMatch(/no room record/)
  })

  it('records are forgotten only by a complete tick, for a session that is gone', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']])
    const forgotten: string[] = []
    const old = NOW_S * 1000 - 3_600_000
    const deps = {
      ...w.deps,
      recorded: async () => [
        // live call, record not touched for an hour: kept (its session still runs)
        { name: 'nvr-o-unlisted-live', room: A, session: 'S1', at: old },
        // ended call
        { name: 'nvr-o-ended', room: B, session: 'GONE', at: old }
      ],
      forget: async (name: string) => void forgotten.push(name)
    }
    await createOutsideReconciler(deps).sweep()
    expect(forgotten).toEqual(['nvr-o-ended'])
    // A tick that could not read every call forgets nothing.
    forgotten.length = 0
    const broken = {
      ...deps,
      session: async (room: string) => {
        if (room === A) throw new Error('down')
        return w.sessions.get(room) ?? null
      }
    }
    await createOutsideReconciler(broken).sweep()
    expect(forgotten).toEqual([])
  })

  it('a live recorded call is touched every tick (its keep window starts again)', async () => {
    const w = world()
    w.call(A, 'S1', [['U-STAFF', 'sock1']])
    const touched: string[] = []
    const deps = { ...w.deps, touch: async (name: string) => void touched.push(name) }
    await createOutsideReconciler(deps).sweep()
    expect(touched).toEqual([nameOf(A, 'S1')])
  })
})

describe('superseded rooms and who moves a call (review I-B)', () => {
  it('a superseded recorded room is closed at once (no grace); a just-recorded one is left', async () => {
    const w = world()
    w.call(A, 'S2', [['U-STAFF', 'sock1']])
    const oldName = nameOf(A, 'S1') // A's previous session, re-made by a replay a second ago
    const born = nameOf(B, 'NEW') // a room recorded a moment ago, before its session is written
    w.lk.set(oldName, { created_s: NOW_S - 1, ids: new Set(['U-VENDOR#replay', 'U-STAFF#sock1']) })
    w.lk.set(born, { created_s: NOW_S - 1, ids: new Set() })
    w.registry.add(B)
    const deps = {
      ...w.deps,
      registry: { ...w.deps.registry, since: async () => NOW_S * 1000 },
      recorded: async () => [
        { name: oldName, room: A, session: 'S1', at: NOW_S * 1000 - 20_000 },
        { name: nameOf(A, 'S2'), room: A, session: 'S2', at: NOW_S * 1000 },
        { name: born, room: B, session: 'NEW', at: NOW_S * 1000 - 1_000 }
      ]
    }
    await createOutsideReconciler(deps).sweep()
    expect(w.deleted).toEqual([oldName])
  })

  /** Deps with spies for moves, holds, the reconnect grace and the forced-move count (I-C). */
  function spied(
    w: ReturnType<typeof world>,
    opts: { grace?: string[]; forcedBefore?: string[] } = {}
  ) {
    const rotated: string[] = []
    const held: Array<[string, string]> = []
    const forced = new Set(opts.forcedBefore ?? [])
    const deps = {
      ...w.deps,
      rotate: async (room: string) => void rotated.push(room),
      hold: async (user: string, room: string) => void held.push([user, room]),
      graceOf: async (user: string) => (opts.grace ?? []).includes(user),
      forced: async (user: string) => {
        if (forced.has(user)) return 'repeat' as const
        forced.add(user)
        return 'first' as const
      }
    }
    return { deps, rotated, held }
  }

  it('an unseated identity removed moves the call; a FIRST forced move holds nobody (I-C)', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w)
    // A vendor WITH access whose media stayed on without a seat (past any reconnect grace).
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:left'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect(w.removed).toEqual(['U-VENDOR#partner:left'])
    expect(rotated).toEqual([A])
    expect(held).toEqual([])
  })

  it('two stale identities of one person in one pass count as ONE forced move (review M-c)', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w)
    // A takeover leftover whose quiet removal failed, plus the newer identity, both unseated.
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:old', 'U-VENDOR#partner:new'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect(w.removed.sort()).toEqual(['U-VENDOR#partner:new', 'U-VENDOR#partner:old'])
    expect(rotated).toEqual([A])
    expect(held).toEqual([])
  })

  it('a repeat offender (second forced move in the window) is held off rejoining', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w, { forcedBefore: ['U-VENDOR'] })
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:left'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect(rotated).toEqual([A])
    expect(held).toEqual([['U-VENDOR', A]])
  })

  it('a socket blip: inside the reconnect grace the old identity is left alone, no move', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w, { grace: ['U-STAFF'] })
    w.call(A, 'S1', [['U-OTHER', 'sock9']], ['U-STAFF#old-socket'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect([w.removed, rotated, held]).toEqual([[], [], []])
  })

  it('rejoined on a new socket: the old identity is removed with no move and no hold', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w)
    w.call(A, 'S1', [['U-STAFF', 'new-socket']], ['U-STAFF#old-socket'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect(w.removed).toEqual(['U-STAFF#old-socket'])
    expect([rotated, held]).toEqual([[], []])
  })

  it('access lost: removed, the call moves and they are held, grace or not', async () => {
    const w = world()
    const { deps, rotated, held } = spied(w, { grace: ['U-VENDOR'] })
    w.refused.set('U-VENDOR', 'no-access')
    w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-VENDOR#partner:v1'])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect(w.removed).toEqual(['U-VENDOR#partner:v1'])
    expect(rotated).toEqual([A])
    expect(held).toEqual([['U-VENDOR', A]])
  })

  it('a seated person who may call there is never removed nor held', async () => {
    const w = world()
    const rotated: string[] = []
    const held: unknown[] = []
    const deps = {
      ...w.deps,
      rotate: async (room: string) => void rotated.push(room),
      hold: async (...a: unknown[]) => void held.push(a)
    }
    w.call(A, 'S1', [
      ['U-STAFF', 'sock1'],
      ['U-VENDOR', 'partner:v1']
    ])
    await createOutsideReconciler(deps).reconcileRoom(A)
    expect([w.removed, rotated, held]).toEqual([[], [], []])
  })
})

describe('coalescing (roster changes)', () => {
  it('many roster changes in one room run one reconcile shortly after', async () => {
    vi.useFakeTimers()
    try {
      const w = world()
      w.call(A, 'S1', [['U-STAFF', 'sock1']], ['U-GHOST#1'])
      const r = createOutsideReconciler(w.deps)
      const spy = vi.spyOn(w.deps, 'listParticipants')
      r.soon(A)
      r.soon(A)
      r.soon(A)
      r.soon('ch:ops')
      expect(spy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(3000)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(w.removed).toEqual(['U-GHOST#1'])
    } finally {
      vi.useRealTimers()
    }
  })
})
