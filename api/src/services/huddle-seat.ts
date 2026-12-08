import { randomBytes } from 'node:crypto'
import type { Server } from 'socket.io'
import type { User } from '../types.js'
import { parseRoom } from './chat.js'
import {
  formatHuddleDuration,
  HUDDLE_KEY_TTL_S,
  type HuddleDeps,
  type HuddlePeer,
  type HuddleScope,
  huddleKeys,
  huddleMode,
  huddleNameOf,
  huddlePeers,
  huddleSession,
  setHuddleStaleEvictor,
  staleEvictorFor,
  touchHuddleSeat
} from './huddle.js'
import {
  collabLeft,
  finishHuddleEnd,
  huddleEndLine,
  huddleNotesMessage,
  readHuddleEnd,
  recordAttendee
} from './huddle-collab.js'
import { noteHuddleEnded, resumeRecentHuddle, roomLineAllowed } from './huddle-flood-guard.js'
import { LIVE_ROOM } from './huddle-live.js'
import { invalidateHuddleMarks } from './huddle-marks.js'
import { unmarkHuddling } from './huddle-presence.js'
import { answerRing, cancelRing, ringUsers } from './huddle-ring.js'
import { OUTSIDE_MAX_PARTICIPANTS } from './huddle-settings.js'
import { decideHuddleMode, type HuddleMode, sfuIdentity } from './huddle-sfu.js'
import { stagePatch } from './huddle-stage.js'

/**
 * Huddle seat ops (vendor chat part 2, Task 3): the roster logic of a huddle — join, leave, ping,
 * state, broadcast, one seat per person — with no transport in it. A "seat" is the roster member
 * id: the socket id for staff (Socket.io, services/huddle.ts registerHuddle, unchanged
 * behaviour) or `partner:<uuid>` for a vendor on the REST doorway (routes/partner/chat-huddle.ts).
 * Whatever must reach one seat goes through the sink: the socket sink emits, the partner sink
 * drops it (a vendor reads presence instead — they have no socket).
 *
 * The rules are the socket path's, word for word: canSeeRoom on join and on every ping/state,
 * the participant cap, the record-room start permission, the SFU switch, ringing, the "started"
 * line, and the end of the huddle when the last seat leaves.
 */

export interface HuddleSeatSink {
  /** Tell one seat something (socket: io.to(seat).emit; partner seats: no-op — the client reads
   *  presence). */
  toSeat(seat: string, event: string, payload: unknown): void
  enterGroup(seat: string, room: string): Promise<void>
  leaveGroup(seat: string, room: string): void
  /** Socket path: the caller's pending huddle-notes write lands before the notes are read. */
  settle?(): Promise<void>
  /** Socket path: tell the connection that acted (the notes could not be posted). */
  toCaller?(event: string, payload: unknown): void
  /** Socket path: a leave waits for the caller's last call-quality report to be tallied. */
  beforeLeave?(): Promise<void>
}

export type SeatJoin =
  | { ok: true; self: string; peers: HuddlePeer[]; mode: HuddleMode }
  | { ok: false; reason: string }

/** A seat's state change. hand/camera are read by stagePatch (huddle-stage.ts): hand true/false,
 *  camera = a MediaStream id or null/false; anything else is ignored, as on the socket path. */
export type SeatStatePatch = {
  muted?: boolean
  screen?: boolean
  hand?: boolean
  camera?: string | null | false
}

export interface HuddleSeatOps {
  /** `opts.beforeSeat` runs once every check passed, right before the seat is written (the socket
   *  path leaves the huddle it was in before). */
  join(
    seat: string,
    user: User,
    room: string,
    opts?: { beforeSeat?(): Promise<void> }
  ): Promise<SeatJoin>
  leave(seat: string, user: User | null, room: string): Promise<void>
  /** false = seat gone or access lost (the seat left) */
  ping(seat: string, user: User, room: string): Promise<boolean>
  state(seat: string, user: User, room: string, patch: SeatStatePatch): Promise<boolean>
  broadcast(room: string): Promise<HuddlePeer[]>
  /** The seat's owner per the roster meta row, or null. */
  ownerOf(room: string, seat: string): Promise<string | null>
  /** Re-ask canSeeRoom and the read-only rule; refused = the seat is told why (`no-access` or
   *  `read-only`) and leaves. */
  stillAllowed(seat: string, user: User, room: string): Promise<boolean>
  /** The seat leaves for lost access / read-only; an outside call moves to a fresh media room. */
  dropForAccess(seat: string, user: User, room: string): Promise<void>
  /** canSeeRoom, and in an outside room not read-only for the person (join, ring, token). */
  mayCall(user: User, room: string): Promise<boolean>
  /** Why not (`no-access` | `read-only`), or null — mayCall with its reason. */
  callRefusal(user: User, room: string): Promise<CallRefusal | null>
}

/** Why a person may not be in a call: cannot see the room, or an outside room went read-only. */
export type CallRefusal = 'no-access' | 'read-only'

/** Is `room` an outside room (fail closed: a failed lookup says yes)? Loaded lazily so this
 *  module stays light. */
async function isOutsideRoomLazy(room: string): Promise<boolean> {
  const { isOutsideRoom } = await import('./huddle-outside.js')
  return isOutsideRoom(room)
}

/** Is `room` an outside room, per the deps (tests) or the lookup. */
export async function huddleRoomIsOutside(deps: Pick<HuddleDeps, 'outside'>, room: string) {
  return deps.outside ? deps.outside(room) : isOutsideRoomLazy(room)
}

/**
 * Move a running outside call onto a fresh LiveKit room (review I-A). LiveKit refreshes a
 * connected participant's token, and that token stays good for its whole life, so a person the
 * media server removed could reconnect with it again and again. The room name is bound to the
 * huddle SESSION: a new session id gives the call a new room, the old room is closed for
 * everyone in it, and the remaining seats are told to fetch a token for the new one (staff: a
 * value-free `huddle:session` socket event; vendors: their value-free `chat_huddle` frame — both
 * clients also follow a ROOM_DELETED disconnect by asking for a fresh token). A kept token names
 * only the closed room; the token routes hand the new room only to a live seat. Answers the new
 * session id, or null when the room has no running call.
 */
/** After a move the old room is closed again this much later (review I-B): a client that raced
 *  the move cannot keep it alive. */
export const OUTSIDE_RECLOSE_AFTER_MS = [5_000, 30_000] as const

export async function rotateOutsideCall(
  io: Pick<Server, 'to'>,
  scope: HuddleScope,
  deps: HuddleDeps,
  room: string,
  opts: { later?: (fn: () => void, ms: number) => void } = {}
): Promise<string | null> {
  const tenant = scope.tenantNow()
  const old = await huddleSession(deps.redis, tenant, room)
  if (!old) return null
  if ((await huddlePeers(deps.redis, tenant, room)).length === 0) return null
  const next = randomBytes(12).toString('base64url')
  // The new session first: a token asked for from now on names the new room.
  const k = huddleKeys(tenant, room)
  // The new room is recorded before the session moves (a token for it can only name a recorded
  // room); a record that cannot be written still moves the call — the old room is closed either
  // way, and a token is refused until the new one can be recorded.
  await deps
    .outsideRecord?.(tenant, room, next)
    .catch((err) => deps.warn({ err, room }, 'huddle: recording the new outside room failed'))
  await deps.redis.set(k.session, next, 'EX', HUDDLE_KEY_TTL_S)
  const h = scope.scopedRoomNow(`huddle:${room}`)
  if (h) io.to(h).emit('huddle:session', { room })
  deps.outsideNotify?.(room)
  if (deps.sfuEvict) {
    const close = async () => {
      try {
        await deps.sfuEvict?.({ tenant, room, session: old, identity: null })
      } catch (err) {
        deps.warn({ err, room }, 'huddle: closing the old outside media room failed')
      }
    }
    await close()
    // Review I-B: closed again shortly after, in case anyone re-made it meanwhile.
    const later =
      opts.later ??
      ((fn: () => void, ms: number) => {
        setTimeout(fn, ms).unref?.()
      })
    for (const ms of OUTSIDE_RECLOSE_AFTER_MS) later(() => void close(), ms)
  }
  return next
}

/** What a token for an outside call may name: its current recorded room, or why not —
 *  `moved` (the call moved while this was resolved: ask again), `refused` (no call, or the
 *  caller does not pass for the session it would name) or `busy` (the room could not be
 *  recorded or made). */
export type OutsideTokenRoom =
  | { ok: true; session: string; name: string }
  | { ok: false; why: 'moved' | 'refused' | 'busy' }

/**
 * The recorded room a token for `room`'s call may name (security review: never a guess, never a
 * room the checks did not judge, never a superseded one).
 *  - Only the call's CURRENT session (review I-B); a live call with NO record is moved to a
 *    fresh, recorded room first (every name it could have is closed).
 *  - `session` is the one the route judged the caller for: a token for any other session is
 *    judged again (`rejudge`) — absent or no = `refused`.
 *  - The room is made on the media server (`create`, which runs with auto_create off) BEFORE the
 *    final session check (review M-a): a move that lands in between deletes it after it was
 *    made, so a token can never revive a closed room; that case answers `moved` (M-b: the
 *    client asks again).
 */
export async function outsideTokenRoom(
  io: Pick<Server, 'to'>,
  scope: HuddleScope,
  deps: HuddleDeps,
  room: string,
  session: string,
  opts: {
    /** Judge the caller again (seat, canSeeRoom, read-only) for a session other than the one
     *  the route judged; absent = such a token is refused. */
    rejudge?: (session: string) => Promise<boolean>
    /** Make the room on the media server (throws = busy). */
    create?: (name: string) => Promise<void>
    /** Close a room this call made but may not hand out (it moved meanwhile). */
    destroy?: (name: string) => Promise<void>
    later?: (fn: () => void, ms: number) => void
  } = {}
): Promise<OutsideTokenRoom> {
  const { outsideRoomNamesOf, recordedRoomName } = await import('./huddle-outside-rooms.js')
  const tenant = scope.tenantNow()
  const current = await huddleSession(deps.redis, tenant, room)
  if (!current) return { ok: false, why: 'refused' }
  const rn = await outsideRoomNamesOf(deps.redis, tenant, room, current)
  let target: { session: string; name: string }
  if (rn.recorded) target = { session: current, name: rn.names[0] }
  else {
    deps.warn({ room }, 'huddle: an outside call had no room record; moved to a fresh room')
    const next = await rotateOutsideCall(io, scope, deps, room)
    if (!next) return { ok: false, why: 'refused' }
    const name = await recordedRoomName(deps.redis, tenant, room, next)
    if (!name) return { ok: false, why: 'busy' }
    target = { session: next, name }
  }
  if (target.session !== session) {
    if (!opts.rejudge || !(await opts.rejudge(target.session).catch(() => false)))
      return { ok: false, why: 'refused' }
  }
  // Moved while it was judged: nothing is made.
  if ((await huddleSession(deps.redis, tenant, room)) !== target.session)
    return { ok: false, why: 'moved' }
  if (opts.create) {
    try {
      await opts.create(target.name)
    } catch {
      return { ok: false, why: 'busy' }
    }
  }
  // Moved after the room was made: the room just made is closed at once (security review), and
  // tried again 5 s later if that close failed — never left for the sweep.
  if ((await huddleSession(deps.redis, tenant, room)) !== target.session) {
    const destroy = opts.destroy
    if (destroy) {
      await destroy(target.name).catch(() => {
        const later =
          opts.later ??
          ((fn: () => void, ms: number) => {
            setTimeout(fn, ms).unref?.()
          })
        later(() => {
          destroy(target.name).catch((err) =>
            deps.warn({ err, room }, 'huddle: closing a superseded outside room failed')
          )
        }, 5_000)
      })
    }
    return { ok: false, why: 'moved' }
  }
  return { ok: true, ...target }
}

export function createSeatOps(
  io: Pick<Server, 'to'>,
  scope: HuddleScope,
  deps: HuddleDeps,
  sink: HuddleSeatSink
): HuddleSeatOps {
  /** Session tallies are best-effort: a Redis hiccup never breaks the call. */
  async function record(fn: () => Promise<unknown> | undefined, room: string): Promise<void> {
    try {
      await fn()
    } catch (err) {
      deps.warn({ err, room }, 'huddle session tally failed')
    }
  }

  /** Drop people from the SFU: one identity, or (identity null) the session's whole room. */
  async function evict(room: string, session: string | null, identity: string | null) {
    if (!session || !deps.sfuEvict) return
    const tenant = scope.tenantNow()
    try {
      await deps.sfuEvict({ tenant, room, session, identity })
    } catch (err) {
      deps.warn({ err, room, identity }, 'huddle: SFU eviction failed')
    }
  }

  /** Is the room's huddle on the SFU? An outside room always is (review M-6): its eviction never
   *  depends on a mode key that may have expired or been deleted. */
  async function onSfu(room: string): Promise<boolean> {
    if ((await huddleMode(deps.redis, scope.tenantNow(), room)) === 'sfu') return true
    return huddleRoomIsOutside(deps, room)
  }

  /** An outside room the person may no longer send into is read-only: no call there either.
   *  Never true for an internal room (no read); a failed check = read-only. */
  async function readOnly(room: string, user: User): Promise<boolean> {
    if (deps.readOnly) return deps.readOnly(room, String(user.id))
    const { outsideReadOnlyFor } = await import('./chat-outside-rules.js')
    return outsideReadOnlyFor(room, String(user.id))
  }

  /** Why this person may not be in a call in `room` now, or null: `no-access` (cannot see the
   *  room) or `read-only` (an outside room they may no longer send into — still readable). */
  async function callRefusal(user: User, room: string): Promise<CallRefusal | null> {
    if (!(await deps.canSeeRoom(user, room))) return 'no-access'
    return (await readOnly(room, user)) ? 'read-only' : null
  }

  /** canSeeRoom, and in an outside room also not read-only for this person. */
  async function mayCall(user: User, room: string): Promise<boolean> {
    return (await callRefusal(user, room)) === null
  }

  // Every roster read on this process now evicts the stale browsers it prunes (#2859).
  setHuddleStaleEvictor(staleEvictorFor(deps))
  const peersOf = (room: string) => huddlePeers(deps.redis, scope.tenantNow(), room)

  /**
   * Nobody left: close the SFU room, forget the keys, record the session, post the notes as a
   * person (#2854) and say how long it ran. The start key is the claim: a second caller finds
   * it gone and returns.
   */
  async function endHuddle(room: string) {
    const tenant = scope.tenantNow()
    const k = huddleKeys(tenant, room)
    const start = await deps.redis.get(k.start)
    if (start == null) return
    // #2854 — a last note edit on this socket lands before the notes are read.
    await sink.settle?.()
    const [mode, session, end] = await Promise.all([
      huddleMode(deps.redis, tenant, room),
      huddleSession(deps.redis, tenant, room),
      readHuddleEnd(deps.redis, tenant, room)
    ])
    await deps.redis.del(k.start, k.meta, k.set, k.mode, k.session)
    if (mode === 'sfu' || (await huddleRoomIsOutside(deps, room))) await evict(room, session, null)
    const ms = Date.now() - Number(start)
    await record(() => deps.sessions?.end(tenant, room), room)
    const duration = formatHuddleDuration(ms)
    // The notes are people's words: they post as a person (never the system line), and
    // only when EVERY writer may post here — nobody's words go out under another's rights.
    // Refused = not posted, frozen for the attendees instead.
    let unposted: string | null = null
    const writers = end.writers.length
      ? end.writers
      : end.noteBy
        ? [{ id: end.noteBy, name: 'Someone' }]
        : []
    if (end.note) {
      if (!writers.length) unposted = 'nobody from the huddle could post them'
      for (const w of writers) {
        if (unposted) break
        unposted = await deps.noteWriterRefusal(room, w)
      }
      const author = end.noteBy ?? writers.at(-1)?.id
      if (!unposted && author) {
        const names = writers.map((w) => w.name)
        unposted = await deps.postNote(room, author, huddleNotesMessage(duration, names, end.note))
      }
    }
    await finishHuddleEnd(
      deps.redis,
      tenant,
      room,
      unposted && end.note
        ? { text: end.note, attendees: end.attendees, writers: writers.map((w) => w.id) }
        : null,
      HUDDLE_KEY_TTL_S
    )
    const line = huddleEndLine(duration, end.names)
    // Finding 1 — join/leave churn: a restart that ended again at once, or a room past its
    // line budget, gets no "ended" line (unposted notes always say so).
    const quiet = await noteHuddleEnded(deps.redis, tenant, room, Number(start)).catch(() => false)
    if (unposted) await deps.postLine(room, `${line} · notes were not posted: ${unposted}`)
    else if (!quiet && (await roomLineAllowed(deps.redis, tenant, room).catch(() => true))) {
      await deps.postLine(room, line)
    }
    if (unposted) sink.toCaller?.('huddle:note:unposted', { room, reason: unposted })
  }

  async function broadcast(room: string): Promise<HuddlePeer[]> {
    const tenant = scope.tenantNow()
    const peers = await peersOf(room)
    if (peers.length === 0) await endHuddle(room)
    const mode = peers.length ? await huddleMode(deps.redis, tenant, room) : 'mesh'
    const payload = { room, peers, mode }
    const chat = scope.scopedRoomNow(`chat:${room}`)
    if (chat) io.to(chat).emit('huddle:peers', payload)
    // People in the huddle with the room closed still need the list.
    const h = scope.scopedRoomNow(`huddle:${room}`)
    if (h) io.to(h).emit('huddle:peers', payload)
    const watchers = scope.scopedRoomNow(LIVE_ROOM)
    if (watchers) deps.livePoke?.(io, watchers)
    // Vendor chat part 2: vendors have no socket — a value-free frame on their stream says the
    // room's huddle changed (no-op for any room that is not an outside room).
    deps.outsideNotify?.(room)
    // Review I-1: the outside media server follows the roster (no-op for any other room).
    if (await huddleRoomIsOutside(deps, room)) deps.outsideReconcile?.(room)
    return peers
  }

  /**
   * Take a seat away from another seat of the joining person (one seat per person). That seat —
   * on any replica — is told `moved` so its window hangs up instead of lingering as a second,
   * never-connecting copy of them in everyone's call. Its own later leave or disconnect finds
   * nothing to remove and, while the person still has a seat, neither clears their "In a huddle"
   * mark nor hangs up their calls (leave below).
   */
  async function displace(room: string, peer: HuddlePeer) {
    const tenant = scope.tenantNow()
    const k = huddleKeys(tenant, room)
    const sfu = await onSfu(room)
    const session = sfu ? await huddleSession(deps.redis, tenant, room) : null
    // The seat goes first and the room is told (a vendor tab learns from its chat_huddle frame
    // that its seat moved), then the media server drops the old connection.
    await deps.redis.zrem(k.set, peer.socket)
    await deps.redis.hdel(k.meta, peer.socket)
    invalidateHuddleMarks(tenant, room)
    deps.outsideNotify?.(room)
    if (sfu && peer.user) await evict(room, session, sfuIdentity(peer.user, peer.socket))
    await collabLeft(io, scope, deps.redis, tenant, room, peer.socket)
    sink.toSeat(peer.socket, 'huddle:denied', { room, reason: 'moved' })
  }

  async function join(
    seat: string,
    user: User,
    r: string,
    opts?: { beforeSeat?(): Promise<void> }
  ): Promise<SeatJoin> {
    try {
      const settings = await deps.settings()
      if (!settings.enabled) return { ok: false, reason: 'off' }
      if (!(await deps.canSeeRoom(user, r))) return { ok: false, reason: 'no-access' }
      // Outside rooms (vendor chat part 2): only on the outside media server, from the first
      // person, relay only. Not set up = refused — never mesh, never the internal LiveKit.
      const outside = await huddleRoomIsOutside(deps, r)
      // A read-only outside room (reach lost, organisation or person off): no calls either.
      if (outside && (await readOnly(r, user))) return { ok: false, reason: 'read-only' }
      if (outside && !settings.outside_sfu) return { ok: false, reason: 'outside-media-off' }
      // Their seatless media forced a call move a moment ago: not straight back in (no loop).
      const tenantNow = scope.tenantNow()
      if (outside && deps.outsideHeld && (await deps.outsideHeld(tenantNow, r, String(user.id))))
        return { ok: false, reason: 'wait' }
      const cap = outside ? OUTSIDE_MAX_PARTICIPANTS : settings.max_participants
      const tenant = scope.tenantNow()
      const peers = await peersOf(r)
      const already = peers.some((p) => p.socket === seat)
      // One seat per person: their other seats in this huddle (another window or app, or a
      // reconnect whose old socket the server has not noticed yet) give the seat up to this one.
      const me = String(user.id).toUpperCase()
      const displaced = peers.filter((p) => p.socket !== seat && p.user.toUpperCase() === me)
      const others = peers.filter((p) => !displaced.includes(p))
      if (!already && others.length >= cap) return { ok: false, reason: 'full' }
      // Starting (nobody else in it) a huddle in a record's room is a special permission.
      if (
        others.length === 0 &&
        !already &&
        deps.mayStartRecordHuddle &&
        parseRoom(r).kind === 'entity' &&
        !(await deps.mayStartRecordHuddle(user))
      )
        return { ok: false, reason: 'no-permission' }
      // Review I-1: the call is registered before any seat exists, so the reconcile sweep sees
      // every outside call (a registry that cannot be written refuses the join).
      if (outside) await deps.outsideRegister?.(r)
      await opts?.beforeSeat?.()
      for (const p of displaced) await displace(r, p)
      const k = huddleKeys(tenant, r)
      const since = Date.now()
      await deps.redis.hset(
        k.meta,
        seat,
        JSON.stringify({
          user: user.id,
          name: huddleNameOf(user),
          muted: false,
          screen: false,
          since
        })
      )
      await touchHuddleSeat(deps.redis, tenant, r, seat, user.id)
      await recordAttendee(deps.redis, tenant, r, user.id, huddleNameOf(user))
      await sink.enterGroup(seat, r)
      // A seat that moved here from another socket is the same huddle carrying on.
      const first = peers.length === 0
      // Finding 1 — the same huddle restarting within seconds keeps its start and posts no
      // "started" line. It still rings: the ring guards (cooldown, caps) stop a join/leave loop.
      const resumed = first
        ? await resumeRecentHuddle(deps.redis, tenant, r, since).catch(() => null)
        : null
      if (first) {
        // A fresh session: a new id (so a new LiveKit room), no leftover mode. Whatever the
        // previous session's SFU room still holds is closed first.
        const stale = await huddleSession(deps.redis, tenant, r)
        if (stale && (await onSfu(r))) {
          await evict(r, stale, null)
        }
        await deps.redis.del(k.mode)
        const session = randomBytes(12).toString('base64url')
        // An outside call's room is recorded from its birth (huddle-outside-rooms.ts): a live
        // session with no record is treated as unknown and moved (fail closed).
        if (outside) await deps.outsideRecord?.(tenant, r, session)
        await deps.redis.set(k.session, session, 'EX', HUDDLE_KEY_TTL_S)
        await deps.redis.set(k.start, String(resumed?.start ?? since), 'EX', HUDDLE_KEY_TTL_S)
      }
      // #2859: one more person than the mesh comfortably carries → everyone moves to the SFU.
      const before = first ? 'mesh' : await huddleMode(deps.redis, tenant, r)
      const count = others.length + (already ? 0 : 1)
      const mode = decideHuddleMode(before, count, {
        sfu: !!settings.sfu,
        switch_at: settings.switch_at ?? Number.POSITIVE_INFINITY,
        force_sfu: outside
      })
      if (mode !== before) await deps.redis.set(k.mode, mode, 'EX', HUDDLE_KEY_TTL_S)
      const seen = others.filter((p) => p.socket !== seat)
      // Told before the roster broadcast, exactly as the socket path always did.
      sink.toSeat(seat, 'huddle:joined', { room: r, self: seat, peers: seen, mode })
      // The first seat of a forced-SFU huddle has nothing to move from: no huddle:mode.
      if (mode !== before && !first) {
        const h = scope.scopedRoomNow(`huddle:${r}`)
        if (h) io.to(h).emit('huddle:mode', { room: r, mode })
      }
      await broadcast(r)
      await record(() => deps.sessions?.joined(tenant, r, String(user.id), count), r)
      if (first && !resumed && (await roomLineAllowed(deps.redis, tenant, r).catch(() => true))) {
        await deps.postLine(r, `${huddleNameOf(user) ?? 'Someone'} started a huddle`)
      }
      // Joining a huddle I am being rung into answers the call (the Join button, another
      // window): the caller hears it, my other windows close the card, no "No answer" line.
      if (!first && deps.ring) {
        await answerRing(deps.ring, { tenant, room: r, user, accept: true }).catch(() => false)
      }
      // #2843 — the first person in a direct conversation's huddle calls the others.
      if (first && deps.ring && deps.directMembers) {
        const members = await deps.directMembers(r).catch(() => null)
        if (members?.length) {
          await ringUsers(deps.ring, { tenant, room: r, from: user, users: members })
        }
      }
      return { ok: true, self: seat, peers: seen, mode }
    } catch (err) {
      deps.warn({ err, room: r }, 'huddle:join failed')
      return { ok: false, reason: 'unavailable' }
    }
  }

  async function leave(seat: string, user: User | null, room: string): Promise<void> {
    await sink.beforeLeave?.()
    const tenant = scope.tenantNow()
    const k = huddleKeys(tenant, room)
    try {
      // #2859: on the SFU, the server drops the connection too — a token outlives nothing. Read
      // before the seat goes; the eviction runs after the roster changed and the room was told.
      const sfu = await onSfu(room)
      let identity: string | null = null
      let session: string | null = null
      if (sfu) {
        const raw = await deps.redis.hget(k.meta, seat)
        const owner = raw ? String((JSON.parse(raw) as { user?: unknown }).user ?? '') : ''
        const id = owner || (user ? String(user.id) : '')
        if (id) {
          identity = sfuIdentity(id, seat)
          session = await huddleSession(deps.redis, tenant, room)
        }
      }
      await deps.redis.zrem(k.set, seat)
      await deps.redis.hdel(k.meta, seat)
      // #2856 — nobody's cached recipient list may name this seat any more.
      invalidateHuddleMarks(tenant, room)
      if (identity) {
        deps.outsideNotify?.(room)
        await evict(room, session, identity)
      }
      // A seat that moved elsewhere leaving: the person is still in the call.
      const me = user ? String(user.id).toUpperCase() : ''
      const seated = user && (await peersOf(room)).some((p) => p.user.toUpperCase() === me)
      if (user && !seated) {
        await unmarkHuddling(deps.redis, tenant, user.id, room).catch(() => undefined)
        // Leaving while people are still ringing hangs up on them.
        if (deps.ring) await cancelRing(deps.ring, { tenant, room, by: user }).catch(() => false)
      }
      sink.leaveGroup(seat, room)
      // #2855 — the presenter leaving ends Follow me (before the roster read that may end it all).
      await collabLeft(io, scope, deps.redis, tenant, room, seat)
      // The broadcast's roster read ends the huddle when nobody is left.
      await broadcast(room)
    } catch (err) {
      deps.warn({ err, room }, 'huddle:leave failed')
    }
  }

  /** Every heartbeat, state change and signal re-asks canSeeRoom: access revoked mid-call
   *  removes the person (peers drop the link on the next huddle:peers broadcast). */
  async function stillAllowed(seat: string, user: User, room: string): Promise<boolean> {
    const refused = await callRefusal(user, room)
    if (!refused) return true
    sink.toSeat(seat, 'huddle:denied', { room, reason: refused })
    await dropForAccess(seat, user, room)
    return false
  }

  /** A seat whose person may no longer call there leaves; in an outside room the call then moves
   *  to a fresh media room, so a token the person kept opens nothing (review I-A). */
  async function dropForAccess(seat: string, user: User, room: string): Promise<void> {
    await leave(seat, user, room)
    if (await huddleRoomIsOutside(deps, room)) {
      await rotateOutsideCall(io, scope, deps, room).catch((err) =>
        deps.warn({ err, room }, 'huddle: moving the outside call failed')
      )
    }
  }

  async function ownerOf(room: string, seat: string): Promise<string | null> {
    const raw = await deps.redis.hget(huddleKeys(scope.tenantNow(), room).meta, seat)
    if (!raw) return null
    try {
      const owner = (JSON.parse(raw) as { user?: unknown }).user
      return owner == null || owner === '' ? null : String(owner)
    } catch {
      return null
    }
  }

  async function ping(seat: string, user: User, room: string): Promise<boolean> {
    try {
      // A ping is what keeps a member listed: no access, no heartbeat.
      if (!(await stillAllowed(seat, user, room))) return false
      // A seat displaced or pruned has no meta row: a heartbeat never brings it back.
      if ((await ownerOf(room, seat)) == null) return false
      await touchHuddleSeat(deps.redis, scope.tenantNow(), room, seat, user.id)
      // A live outside call's registry and room records never expire under it.
      if (deps.outsideKeep && (await huddleRoomIsOutside(deps, room)))
        await deps.outsideKeep(scope.tenantNow()).catch(() => undefined)
      return true
    } catch {
      /* the next ping tries again */
      return true
    }
  }

  async function state(
    seat: string,
    user: User,
    room: string,
    patch: SeatStatePatch
  ): Promise<boolean> {
    try {
      if (!(await stillAllowed(seat, user, room))) return false
      const tenant = scope.tenantNow()
      const k = huddleKeys(tenant, room)
      const raw = await deps.redis.hget(k.meta, seat)
      // A seat displaced or pruned has no meta row: its state never writes it back (no ghost).
      if (!raw) return false
      const prev = JSON.parse(raw) as Partial<HuddlePeer>
      const next = {
        user: prev.user ?? user.id,
        name: prev.name ?? huddleNameOf(user),
        since: prev.since ?? Date.now(),
        muted: typeof patch.muted === 'boolean' ? patch.muted : !!prev.muted,
        screen: typeof patch.screen === 'boolean' ? patch.screen : !!prev.screen,
        ...stagePatch(patch, prev)
      }
      await deps.redis.hset(k.meta, seat, JSON.stringify(next))
      await touchHuddleSeat(deps.redis, tenant, room, seat, user.id)
      if (next.screen) await record(() => deps.sessions?.screenShared(tenant, room), room)
      await broadcast(room)
      return true
    } catch (err) {
      deps.warn({ err, room }, 'huddle:state failed')
      return true
    }
  }

  return {
    join,
    leave,
    ping,
    state,
    broadcast,
    ownerOf,
    stillAllowed,
    dropForAccess,
    mayCall,
    callRefusal
  }
}
