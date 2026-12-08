import type { FastifyInstance } from 'fastify'
import type { User } from '../types.js'
import { appBox, appMap } from './app-state.js'
import { OUTSIDE_ROOM_RE } from './chat-outside.js'
import { type HuddleRedis, huddlePeers, huddleSession } from './huddle.js'
import { outsideRoomTag } from './huddle-outside.js'
import {
  forgetOutsideRoom,
  holdOutsideCaller,
  noteForcedMove,
  OUTSIDE_ROOM_RECORD_KEEP_MS,
  outsidePrefixes,
  outsideReconnecting,
  outsideRoomNamesOf,
  recordedOutsideRooms,
  touchOutsideRoom
} from './huddle-outside-rooms.js'
import type { CallRefusal } from './huddle-seat.js'
import { getHuddleSettings, outsideSfuServer, retiredOutsideServers } from './huddle-settings.js'
import {
  outsideRoomPrefix,
  outsideSfuRoomName,
  type SfuServer,
  sfuDeleteRoom,
  sfuListParticipants,
  sfuListRooms,
  sfuRemoveParticipant
} from './huddle-sfu.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Outside-room reconcile (vendor chat part 2, review I-1). LiveKit hands every connected
 * participant a refreshed join token (livekit-server sends one about every 5 minutes, good for
 * about 10), and the browser keeps it. So a vendor Nivaro evicted (access lost, room read-only,
 * organisation or member off) could reconnect with that refreshed token and sit in the media room
 * with no roster seat, and an eviction that failed or raced a reconnect left the same leftover.
 * Released LiveKit has no switch to stop the refresh or revoke a removed participant's tokens
 * (`token_revocation` exists only on the unreleased master branch at the time of writing).
 *
 * So the roster is made the truth on the outside media server:
 *  - on every roster change of an outside room (coalesced, `soon`), and
 *  - on a sweep every 15 s (the cron leader only; per app on a Hub shared deployment),
 * every identity in a room this instance owns must be `<user>#<seat>` of a LIVE seat of that
 * user whose person still passes canSeeRoom and the read-only rule. Anyone else is removed. Rooms
 * of ours (the instance tag prefix) that no live outside huddle names — a replayed token re-making
 * an ended huddle's room — are closed once they are older than a short grace.
 *
 * Fail closed: a check that throws removes the participant; a failed list removes nobody, logs,
 * and the next tick tries again — it is never read as "everyone allowed". Bounded per tick.
 */

/** Rooms one sweep reconciles at most (the rest are reached on the next ticks, in turn). */
export const OUTSIDE_RECONCILE_MAX_ROOMS = 50
/** Unknown rooms of ours one sweep closes at most. */
export const OUTSIDE_RECONCILE_MAX_CLOSE = 20
/** Registered calls one sweep reads at most (in turn when there are more, review N-1); a tick
 *  that did not read them all leaves unknown rooms alone. */
export const OUTSIDE_RECONCILE_MAX_KNOWN = 500
/** An unknown room of ours younger than this is left alone (a huddle starting this instant). */
export const OUTSIDE_UNKNOWN_ROOM_GRACE_S = 30
/** A recorded room younger than this is never treated as superseded (review I-B). */
export const OUTSIDE_SUPERSEDED_SPARE_MS = 5_000
/** A registered call with no session and no seat is forgotten only after this long. */
export const OUTSIDE_REGISTRY_FORGET_MS = 2 * 60_000
/** Roster changes in one room within this window run one reconcile. */
export const OUTSIDE_RECONCILE_COALESCE_MS = 1500

/** The registry of outside rooms that have (or just had) a call. */
export interface OutsideCallRegistry {
  members(): Promise<string[]>
  add(room: string): Promise<void>
  /** Forget `room` (its call ended and it is older than OUTSIDE_REGISTRY_FORGET_MS). */
  remove(room: string): Promise<void>
  /** Keep the registry alive while calls run. */
  keep(): Promise<void>
  /** When `room` was registered (ms), or null. */
  since?(room: string): Promise<number | null>
}

export interface OutsideReconcileDeps {
  server(): Promise<SfuServer | null>
  tag(): string
  tenant(): string | null
  now?(): number
  session(room: string): Promise<string | null>
  peers(room: string): Promise<Array<{ socket: string; user: string }>>
  registry: OutsideCallRegistry
  listRooms(s: SfuServer): Promise<Array<{ name: string; created_s: number | null }>>
  listParticipants(s: SfuServer, room: string): Promise<string[]>
  removeParticipant(s: SfuServer, room: string, identity: string): Promise<void>
  deleteRoom(s: SfuServer, room: string): Promise<void>
  /** The call's recorded LiveKit room (huddle-outside-rooms.ts): `recorded: false` = no record
   *  for a live session — unknown, every name it could have (absent dep = the current tag's
   *  name, tests). Throws on a failed read. */
  roomNames?(room: string, session: string): Promise<{ names: string[]; recorded: boolean }>
  /** A live call's record was seen in use now (its keep window counts from the last time). */
  touch?(name: string, room: string, session: string): Promise<void>
  /** Every recorded room of this app, any tag (absent = none). */
  recorded?(): Promise<Array<{ name: string; room: string; session: string; at: number }>>
  /** The prefixes that are ours: the current tag's, and a previous tag's for its window. */
  prefixes?(): Promise<string[]>
  /** Forget a recorded room that is gone and past its keep window. */
  forget?(name: string): Promise<void>
  /** Move the call to a fresh media room (huddle-seat.ts rotateOutsideCall): anyone removed
   *  here could otherwise reconnect with the token LiveKit refreshed for them (review I-A). */
  rotate?(room: string): Promise<unknown>
  /** Hold `user` off rejoining `room`'s call for a while (access lost, or a repeat forced move). */
  hold?(user: string, room: string): Promise<void>
  /** Is `user`'s seat in `room` inside its reconnect grace (dropped by a socket blip)? (I-C) */
  graceOf?(user: string, room: string): Promise<boolean>
  /** Count a forced move by `user` in `room`: the first in the window, or a repeat. (I-C) */
  forced?(user: string, room: string): Promise<'first' | 'repeat'>
  /** Outside servers this process stopped using that are still inside their window (never the
   *  current one): our rooms on them are closed on every sweep (security review of M-3). */
  retired?(current: SfuServer | null): SfuServer[]
  /** Why this person may not be in a call in `room` (null = allowed). May throw (= refused). */
  callRefusal(userId: string, room: string): Promise<CallRefusal | null>
  warn(obj: Record<string, unknown>, msg: string): void
}

export type ReconcileResult = { ok: true; removed: number } | { ok: false }

export interface OutsideReconciler {
  reconcileRoom(room: string): Promise<ReconcileResult>
  sweep(): Promise<{ rooms: number; removed: number; closed: number }>
  /** A roster changed in `room`: reconcile it shortly (coalesced; outside rooms only). */
  soon(room: string): void
}

const up = (v: string) => v.toUpperCase()

export function createOutsideReconciler(deps: OutsideReconcileDeps): OutsideReconciler {
  const now = () => (deps.now ? deps.now() : Date.now())
  // Per app (appMap/appBox): one process of a Hub shared deployment serves many apps.
  const timers = appMap<string, ReturnType<typeof setTimeout>>()
  const cursor = appBox(() => 0)
  const knownCursor = appBox(() => 0)

  /** The call's room: its recorded name (a tag change since never hides it), or — no record —
   *  unknown (`recorded: false`), never a guess. */
  const namesOf = (room: string, session: string) =>
    deps.roomNames
      ? deps.roomNames(room, session)
      : Promise.resolve({
          names: [outsideSfuRoomName(deps.tag(), deps.tenant(), room, session)],
          recorded: true
        })

  /** A live call whose room has no record: fail closed — close every room it could be in and
   *  move it to a fresh, recorded one (the rotation does both). */
  async function moveUnrecorded(room: string): Promise<void> {
    deps.warn({ room }, 'huddle: an outside call had no room record; moved to a fresh room')
    await deps.rotate?.(room)
  }

  /** Which rooms on a server are ours: a prefix of ours (current tag, previous tag in its
   *  window), or a recorded name. A failed read of either falls back to the current prefix. */
  async function oursRule(): Promise<{
    ours: (name: string) => boolean
    recorded: Array<{ name: string; room: string; session: string; at: number }>
  }> {
    const prefixes = deps.prefixes
      ? await deps.prefixes().catch(() => [outsideRoomPrefix(deps.tag())])
      : [outsideRoomPrefix(deps.tag())]
    const recorded = deps.recorded ? await deps.recorded().catch(() => null) : []
    const names = new Set((recorded ?? []).map((r) => r.name))
    return {
      ours: (name) => names.has(name) || prefixes.some((p) => name.startsWith(p)),
      recorded: recorded ?? []
    }
  }

  async function reconcileOn(
    server: SfuServer,
    room: string,
    memo: Map<string, Promise<boolean>>
  ): Promise<ReconcileResult> {
    const session = await deps.session(room)
    // No huddle: its LiveKit room was closed when it ended (an unknown room left behind is the
    // sweep's to close).
    if (!session) return { ok: true, removed: 0 }
    const rn = await namesOf(room, session)
    if (!rn.recorded) {
      await moveUnrecorded(room)
      return { ok: true, removed: 0 }
    }
    const name = rn.names[0]
    let identities: string[]
    try {
      identities = await deps.listParticipants(server, name)
    } catch (err) {
      deps.warn({ err, room }, 'huddle: could not list the outside call participants; next tick')
      return { ok: false }
    }
    if (!identities.length) return { ok: true, removed: 0 }
    const seats = await deps.peers(room)
    /** May this person still call in `room`? Asked once per person per pass; a throw = no. */
    const allowed = (user: string): Promise<boolean> => {
      const key = `${up(user)}\u0000${room}`
      let p = memo.get(key)
      if (!p) {
        p = deps
          .callRefusal(user, room)
          .then((why) => why === null)
          .catch((err) => {
            deps.warn({ err, room }, 'huddle: outside call check failed; participant removed')
            return false
          })
        memo.set(key, p)
      }
      return p
    }
    let removed = 0
    // Anyone removed here held a token for this room. The call moves when someone who may NOT
    // call there was found, or someone with no seat at all (an invisible listener, review I-A).
    // Review I-C — honest reconnects are not offenders:
    //  - a person whose seat dropped a moment ago (socket blip, deploy) is inside a reconnect
    //    grace: their old identity is left alone until the grace ends;
    //  - a person who already re-seated (a new socket) has their old identity removed quietly;
    //  - the 60 s rejoin hold is only for someone who lost access, or a person forcing a SECOND
    //    move within the window — never a first, honest drop.
    let mustMove = false
    const holdFor = new Set<string>()
    // Review M-c: one answer per PERSON per pass — two stale identities of one person (a
    // takeover leftover whose quiet removal failed) are one forced move, never first + repeat.
    const forcedOnce = new Map<string, Promise<'first' | 'repeat'>>()
    const forcedOf = (user: string): Promise<'first' | 'repeat'> => {
      const key = up(user)
      let p = forcedOnce.get(key)
      if (!p) {
        p = (deps.forced?.(user, room) ?? Promise.resolve('repeat' as const)).catch(
          () => 'repeat' as const
        )
        forcedOnce.set(key, p)
      }
      return p
    }
    for (const identity of identities) {
      const at = identity.indexOf('#')
      const user = at > 0 ? identity.slice(0, at) : ''
      const seat = at > 0 ? identity.slice(at + 1) : ''
      const seated =
        !!user && !!seat && seats.some((p) => p.socket === seat && up(p.user) === up(user))
      const mayCall = !!user && (await allowed(user))
      if (seated && mayCall) continue
      if (mayCall) {
        const reseated = seats.some((p) => up(p.user) === up(user))
        if (!reseated) {
          if (await (deps.graceOf?.(user, room) ?? Promise.resolve(false)).catch(() => false))
            continue
          mustMove = true
          if ((await forcedOf(user)) === 'repeat') holdFor.add(user)
        }
      } else {
        mustMove = true
        if (user) holdFor.add(user)
      }
      try {
        await deps.removeParticipant(server, name, identity)
        removed++
      } catch (err) {
        deps.warn({ err, room }, 'huddle: removing an outside call participant failed; next tick')
      }
    }
    // Review I-A: a removed person still holds the token LiveKit refreshed for them and could
    // reconnect at once; the call moves to a fresh room their token does not name.
    for (const user of holdFor)
      await deps
        .hold?.(user, room)
        .catch((err) => deps.warn({ err, room }, 'huddle: holding off an unseated caller failed'))
    if (mustMove && deps.rotate) {
      await deps
        .rotate(room)
        .catch((err) =>
          deps.warn({ err, room }, 'huddle: moving the outside call to a fresh room failed')
        )
    }
    return { ok: true, removed }
  }

  async function reconcileRoom(room: string): Promise<ReconcileResult> {
    if (!OUTSIDE_ROOM_RE.test(String(room ?? ''))) return { ok: true, removed: 0 }
    const server = await deps.server()
    if (!server) return { ok: true, removed: 0 }
    return reconcileOn(server, room, new Map())
  }

  /** Close every room of ours on a replaced outside server (nobody may still be there). */
  async function closeOnRetired(
    old: SfuServer,
    out: { closed: number },
    ours: (name: string) => boolean
  ): Promise<void> {
    let rooms: Array<{ name: string; created_s: number | null }>
    try {
      rooms = await deps.listRooms(old)
    } catch (err) {
      deps.warn({ err }, 'huddle: could not list rooms on a replaced outside server; next tick')
      return
    }
    for (const r of rooms) {
      if (!ours(r.name)) continue
      if (out.closed >= OUTSIDE_RECONCILE_MAX_CLOSE) return
      try {
        await deps.deleteRoom(old, r.name)
        out.closed++
      } catch (err) {
        deps.warn({ err }, 'huddle: closing a room on a replaced outside server failed')
      }
    }
  }

  async function sweep() {
    const out = { rooms: 0, removed: 0, closed: 0 }
    const server = await deps.server()
    // A replaced outside server: a stale replica may have minted for it until it heard the
    // change, so our rooms there are closed on every tick of its window, whatever is set now.
    const rule = await oursRule()
    for (const old of deps.retired?.(server) ?? []) await closeOnRetired(old, out, rule.ours)
    if (!server) return out
    const members = [...new Set(await deps.registry.members())].sort()
    // Review N-1: past the cap, each tick reads the next calls in turn (never the same first
    // ones); such a tick never judges unknown rooms (it did not read every call).
    let complete = members.length <= OUTSIDE_RECONCILE_MAX_KNOWN
    const from = complete ? 0 : knownCursor.value % members.length
    const window = complete
      ? members
      : [...members.slice(from), ...members.slice(0, from)].slice(0, OUTSIDE_RECONCILE_MAX_KNOWN)
    knownCursor.value = complete ? 0 : from + window.length
    const expected = new Set<string>()
    const live: string[] = []
    const unrecorded: string[] = []
    for (const room of window) {
      try {
        if (!OUTSIDE_ROOM_RE.test(room)) {
          await deps.registry.remove(room)
          continue
        }
        const session = await deps.session(room)
        if (session) {
          const rn = await namesOf(room, session)
          if (!rn.recorded) {
            unrecorded.push(room)
            continue
          }
          expected.add(rn.names[0])
          await deps.touch?.(rn.names[0], room, session)
          live.push(room)
          continue
        }
        if ((await deps.peers(room)).length) continue
        // Registered a moment ago (a join between its registry write and its session): kept.
        const since = (await deps.registry.since?.(room)) ?? null
        if (since !== null && now() - since < OUTSIDE_REGISTRY_FORGET_MS) continue
        await deps.registry.remove(room)
      } catch (err) {
        // One call that cannot be read never stops the rest; it may own a room that would look
        // unknown, so none is closed this tick.
        complete = false
        deps.warn({ err, room }, 'huddle: could not read an outside call; next tick')
      }
    }
    if (live.length) await deps.registry.keep()
    // Live calls with no room record: moved to fresh, recorded rooms (bounded per tick).
    for (const room of unrecorded.slice(0, OUTSIDE_RECONCILE_MAX_ROOMS)) {
      await moveUnrecorded(room).catch((err) =>
        deps.warn({ err, room }, 'huddle: moving the outside call to a fresh room failed')
      )
    }
    // In turn: each tick starts where the last one stopped.
    const start = live.length ? cursor.value % live.length : 0
    const batch = [...live.slice(start), ...live.slice(0, start)].slice(
      0,
      OUTSIDE_RECONCILE_MAX_ROOMS
    )
    cursor.value = start + batch.length
    const memo = new Map<string, Promise<boolean>>()
    for (const room of batch) {
      out.rooms++
      try {
        const r = await reconcileOn(server, room, memo)
        if (r.ok) out.removed += r.removed
      } catch (err) {
        deps.warn({ err, room }, 'huddle: could not read an outside call; next tick')
      }
    }
    let rooms: Array<{ name: string; created_s: number | null }>
    try {
      rooms = await deps.listRooms(server)
    } catch (err) {
      deps.warn({ err }, 'huddle: could not list rooms on the outside media server; next tick')
      return out
    }
    const nowS = now() / 1000
    // A recorded room that is gone from the server and past its keep window is forgotten (a
    // token LiveKit refreshed for someone in it has run out by then).
    // Only a COMPLETE tick forgets, and only a record whose session that call no longer runs,
    // gone from the server and unused for a whole keep window.
    const listed = new Set(rooms.map((r) => r.name))
    for (const rec of complete ? rule.recorded : []) {
      if (expected.has(rec.name) || listed.has(rec.name)) continue
      if (now() - rec.at < OUTSIDE_ROOM_RECORD_KEEP_MS) continue
      try {
        if ((await deps.session(rec.room)) === rec.session) continue
        await deps.forget?.(rec.name)
      } catch {
        /* next tick */
      }
    }
    // Review I-B: a recorded room whose call has moved on (its session is not the call's current
    // one) is closed at once, with no grace — a client that raced the move or a replay re-made
    // it. A record only a few seconds old is spared (a move records the new room just before it
    // writes the session).
    const byName = new Map(rule.recorded.map((r) => [r.name, r]))
    for (const r of rooms) {
      const rec = byName.get(r.name)
      if (!rec || expected.has(r.name) || now() - rec.at < OUTSIDE_SUPERSEDED_SPARE_MS) continue
      let current: string | null
      try {
        current = await deps.session(rec.room)
      } catch {
        continue
      }
      if (current === rec.session) continue
      if (out.closed >= OUTSIDE_RECONCILE_MAX_CLOSE) break
      try {
        await deps.deleteRoom(server, r.name)
        out.closed++
        expected.add(r.name) // handled: not judged again below
      } catch (err) {
        deps.warn({ err }, 'huddle: closing a superseded outside room failed; next tick')
      }
    }
    for (const r of rooms) {
      if (!rule.ours(r.name) || expected.has(r.name)) continue
      if (!complete) {
        deps.warn(
          { calls: members.length },
          'huddle: too many outside calls to judge unknown rooms'
        )
        break
      }
      if (r.created_s !== null && nowS - r.created_s < OUTSIDE_UNKNOWN_ROOM_GRACE_S) continue
      if (out.closed >= OUTSIDE_RECONCILE_MAX_CLOSE) break
      try {
        await deps.deleteRoom(server, r.name)
        out.closed++
      } catch (err) {
        deps.warn({ err }, 'huddle: closing an unknown outside room failed; next tick')
      }
    }
    return out
  }

  function soon(room: string): void {
    if (!OUTSIDE_ROOM_RE.test(String(room ?? '')) || timers.has(room)) return
    const t = setTimeout(() => {
      timers.delete(room)
      reconcileRoom(room).catch((err) => deps.warn({ err, room }, 'huddle: reconcile failed'))
    }, OUTSIDE_RECONCILE_COALESCE_MS)
    t.unref?.()
    timers.set(room, t)
  }

  return { reconcileRoom, sweep, soon }
}

/** The Redis slice of the call registry (ioredis). */
interface RegistryRedis {
  zadd(key: string, score: number, member: string): Promise<unknown>
  zrange(key: string, start: number, stop: number): Promise<string[]>
  zrem(key: string, member: string): Promise<unknown>
  zscore(key: string, member: string): Promise<string | null>
  expire(key: string, seconds: number): Promise<unknown>
}

/** How long the registry key lives without a sweep or a join (it is refreshed by both). */
const REGISTRY_TTL_S = 6 * 3600

/** The outside call registry of the current app: `nvr:huddle:<tenant>:outside-calls`, a sorted
 *  set of room keys scored by when the call was registered. Throws on a Redis failure (a join
 *  that cannot register is refused: no call the reconcile cannot see). */
export function outsideCallRegistry(redis: RegistryRedis): OutsideCallRegistry {
  const key = () => `nvr:huddle:${currentTenantKey() || '-'}:outside-calls`
  return {
    members: () => redis.zrange(key(), 0, -1),
    async add(room) {
      await redis.zadd(key(), Date.now(), room)
      await redis.expire(key(), REGISTRY_TTL_S)
    },
    async remove(room) {
      await redis.zrem(key(), room)
    },
    async keep() {
      await redis.expire(key(), REGISTRY_TTL_S)
    },
    async since(room) {
      const s = await redis.zscore(key(), room)
      return s == null ? null : Number(s)
    }
  }
}

/** The production deps: the outside server from the huddle settings, the shared roster, the
 *  real RoomService, and the same call rule as the seat ops (canSeeRoom + read-only). */
export function defaultOutsideReconcileDeps(app: FastifyInstance): OutsideReconcileDeps {
  const redis = app.redis as unknown as HuddleRedis & RegistryRedis
  const tenant = () => currentTenantKey() || null
  return {
    server: async () => outsideSfuServer(await getHuddleSettings()),
    tag: outsideRoomTag,
    tenant,
    session: (room) => huddleSession(redis, tenant(), room),
    peers: (room) => huddlePeers(redis, tenant(), room),
    registry: outsideCallRegistry(redis),
    roomNames: (room, session) => outsideRoomNamesOf(redis, tenant(), room, session),
    touch: (name, room, session) => touchOutsideRoom(redis, tenant(), name, room, session),
    recorded: () => recordedOutsideRooms(redis, tenant()),
    prefixes: () => outsidePrefixes(redis, tenant()),
    forget: (name) => forgetOutsideRoom(redis, tenant(), name),
    listRooms: (s) => sfuListRooms(s),
    listParticipants: (s, room) => sfuListParticipants(s, room),
    removeParticipant: (s, room, identity) => sfuRemoveParticipant(s, room, identity),
    deleteRoom: (s, room) => sfuDeleteRoom(s, room),
    retired: (current) => retiredOutsideServers(current),
    hold: (user, room) => holdOutsideCaller(redis, tenant(), room, user),
    graceOf: (user, room) => outsideReconnecting(redis, tenant(), room, user),
    forced: (user, room) => noteForcedMove(redis, tenant(), room, user),
    async rotate(room) {
      const [{ defaultHuddleDeps }, { rotateOutsideCall }, { getIo }, { tenantScopedRoom }] =
        await Promise.all([
          import('./huddle.js'),
          import('./huddle-seat.js'),
          import('./io-holder.js'),
          import('./tenant-rooms.js')
        ])
      // The socket server is read at the moment of the move (null = staff are told by the
      // ROOM_DELETED disconnect alone).
      const live = (getIo() ?? (app as { io?: unknown }).io) as
        | Pick<import('socket.io').Server, 'to'>
        | undefined
      const io = { to: (r: string) => (live ? live.to(r) : { emit: () => true }) } as never
      return rotateOutsideCall(
        io,
        {
          scopedRoom: async (r) => tenantScopedRoom(r),
          scopedRoomNow: (r) => tenantScopedRoom(r),
          tenantNow: () => currentTenantKey()
        },
        defaultHuddleDeps(app),
        room
      )
    },
    async callRefusal(userId, room) {
      const { getUser } = await import('./users.js')
      const user = (await getUser(userId)) as User | undefined
      if (!user) return 'no-access'
      const { canSeeRoom } = await import('./chat.js')
      if (!(await canSeeRoom(user, room))) return 'no-access'
      const { outsideReadOnlyFor } = await import('./chat-outside-rules.js')
      return (await outsideReadOnlyFor(room, String(user.id))) ? 'read-only' : null
    },
    warn: (obj, msg) => app.log.warn(obj, msg)
  }
}

/** The current app's outside call registry on the app's Redis. */
export function outsideReconcileRegistry(app: FastifyInstance): OutsideCallRegistry {
  return outsideCallRegistry(app.redis as unknown as RegistryRedis)
}

/** One reconciler per app of this process (its coalescing timers and sweep cursor). */
const reconcilers = appBox<OutsideReconciler | null>(() => null)

export function outsideReconcilerFor(app: FastifyInstance): OutsideReconciler {
  if (!reconcilers.value)
    reconcilers.value = createOutsideReconciler(defaultOutsideReconcileDeps(app))
  return reconcilers.value
}
