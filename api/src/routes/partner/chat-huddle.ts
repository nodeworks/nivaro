import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Server } from 'socket.io'
import { authenticate } from '../../middleware/authenticate.js'
import { canSeeRoom } from '../../services/chat.js'
import { OUTSIDE_ROOM_RE } from '../../services/chat-outside.js'
import {
  fullHuddleDeps,
  type HuddleDeps,
  type HuddleRedis,
  type HuddleScope,
  huddleMode,
  huddlePeers,
  huddleSession
} from '../../services/huddle.js'
import { sfuServerFor } from '../../services/huddle-outside.js'
import { outsideRoomNamesOf } from '../../services/huddle-outside-rooms.js'
import { answerRing } from '../../services/huddle-ring.js'
import {
  createSeatOps,
  type HuddleSeatOps,
  outsideTokenRoom,
  type SeatStatePatch
} from '../../services/huddle-seat.js'
import { getHuddleSettings } from '../../services/huddle-settings.js'
import {
  mintOutsideJoinToken,
  sfuCreateRoom,
  sfuDeleteRoom,
  sfuTokenDecision
} from '../../services/huddle-sfu.js'
import { getIo } from '../../services/io-holder.js'
import { partnerAudit } from '../../services/partner/audit.js'
import {
  PARTNER_ERROR_MESSAGE,
  PARTNER_ERROR_STATUS,
  PartnerRefusal,
  partnerErrorBody
} from '../../services/partner/errors.js'
import { partnerHuddleRate } from '../../services/partner/huddle-rate.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { currentTenantKey, tenantScopedRoom } from '../../services/tenant-rooms.js'
import type { User } from '../../types.js'
import { requirePartnerCaller } from './guard.js'

/**
 * The partner huddle doorway (vendor chat part 2): /api/partner/chat/huddle/*, the ONLY way a
 * partner account takes part in a huddle. Outside rooms of the caller's own organisation only
 * (OUTSIDE_ROOM_RE, then canSeeRoom — the one chat gate — on every route); the roster is the one
 * Redis roster staff use (services/huddle-seat.ts), so staff see the vendor in the call and the
 * vendor sees staff. A vendor's seat is `partner:<uuid>`; every call on a seat proves the seat is
 * the caller's own (a guessed or someone else's seat is NOT_FOUND and stays untouched). Outside
 * rooms are always on the outside media server, relay only (huddle-outside.ts).
 *
 *   POST /join {room, relay: true}        → {data: {self, peers, mode: 'sfu'}} (no relay: true =
 *                                            409 update-needed, review I-2)
 *   POST /ping {room, seat}               → 204 (404 = seat gone or access lost; the seat left
 *                                            and the media server dropped it)
 *   POST /state {room, seat, muted?, screen?, camera?, hand?} → 204
 *   POST /leave {room, seat}              → 204 (also sent as fetch keepalive on page close)
 *   GET  /presence?room=                  → {data: {room, peers, media_room}} (media_room = the
 *                                            call's current LiveKit room; a move changes it)
 *   POST /ring/answer {room, accept}      → 204 (answers a ring; the room is judged again)
 *   GET  /token?room=&seat=&relay=1       → {data: {url, token, room, identity, ttl_s: 120,
 *                                            relay_only: true}}
 *
 * Preconditions on every route: the partner host, a signed-in partner caller and a huddle budget
 * of its own (review M-1: never the partner chat budget, which a lively conversation could spend
 * and so drop the vendor from their own call, nor the shared partner API budget bid replies use):
 * 60 a minute on join, ping, state, token and ring answer; 180 a minute on presence reads and the
 * leave (429 HUDDLE_RATE_LIMITED). A read-only
 * outside room (reach lost, organisation or person off) takes no call. A refused join is 409
 * `{error: {code: 'HUDDLE_REFUSED', message: 'Not available.', reason}}`.
 */

const SEAT_RE = /^partner:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CAM_ID = /^[A-Za-z0-9{}_-]{1,64}$/
const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

/** The answer to a refused join (and a token the media server can no longer give). */
export function huddleRefusedBody(reason: string): {
  error: { code: 'HUDDLE_REFUSED'; message: string; reason: string }
} {
  return { error: { code: 'HUDDLE_REFUSED', message: 'Not available.', reason } }
}

/** preHandler (after requirePartnerCaller): one of the huddle budgets, fail closed. */
function huddleBudget(kind: 'call' | 'read') {
  return async function partnerHuddleRateLimit(req: FastifyRequest, reply: FastifyReply) {
    const userId = req.partnerCaller?.userId ?? req.user?.id
    if (!userId) return reply.code(404).send(partnerErrorBody('NOT_FOUND'))
    const redis = (req.server as { redis?: FastifyRequest['server']['redis'] }).redis
    const over = await partnerHuddleRate(redis as never, currentTenantKey(), String(userId), kind)
    if (over === 'RATE_LIMITED')
      return reply.code(PARTNER_ERROR_STATUS.RATE_LIMITED).send({
        error: { code: 'HUDDLE_RATE_LIMITED', message: PARTNER_ERROR_MESSAGE.RATE_LIMITED }
      })
    if (over) return reply.code(PARTNER_ERROR_STATUS[over]).send(partnerErrorBody(over))
  }
}

// Review M-1: a call never spends the partner CHAT budget (a busy conversation could otherwise
// starve the heartbeat and drop the vendor from their own call); calls have their own budgets.
/** The call budget (join, ping, state, token, ring answer). */
export const partnerHuddleCallLimit = huddleBudget('call')
/** The roster-read budget (presence reads and the leave). */
export const partnerHuddleReadLimit = huddleBudget('read')
const chain = [authenticate, requirePartnerCaller, partnerHuddleCallLimit]
const readChain = [authenticate, requirePartnerCaller, partnerHuddleReadLimit]

function bodyOf(req: FastifyRequest, keys: readonly string[]): Record<string, unknown> {
  const b = req.body
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw refuse('INVALID')
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw refuse('INVALID')
  return b as Record<string, unknown>
}

function who(req: FastifyRequest): { caller: PartnerCaller; user: User } {
  const caller = req.partnerCaller
  if (!caller || !req.user?.id) throw refuse('NOT_FOUND')
  return { caller, user: req.user as User }
}

/** The room key, shaped like an outside room (else NOT_FOUND). Visibility is judged after. */
function roomKey(raw: unknown): string {
  if (typeof raw !== 'string') throw refuse('INVALID')
  if (!OUTSIDE_ROOM_RE.test(raw)) throw refuse('NOT_FOUND')
  return raw
}

/** An outside room the caller may see, or NOT_FOUND. */
async function visibleRoom(user: User, raw: unknown): Promise<string> {
  const room = roomKey(raw)
  if (!(await canSeeRoom(user, room).catch(() => false))) throw refuse('NOT_FOUND')
  return room
}

export async function partnerChatHuddleRoutes(app: FastifyInstance): Promise<void> {
  let deps: HuddleDeps | null = null
  let ops: HuddleSeatOps | null = null
  let liveIo: Pick<Server, 'to'> | null = null
  let liveScope: HuddleScope | null = null
  /** Built on the first call (the socket server and Redis are decorated by then). */
  function seatOps(): {
    deps: HuddleDeps
    ops: HuddleSeatOps
    io: Pick<Server, 'to'>
    scope: HuddleScope
  } {
    if (!deps || !ops || !liveIo || !liveScope) {
      deps = fullHuddleDeps(app)
      // The socket server is resolved on EVERY emit (it may come up after the first call here);
      // nothing is pushed to staff only while there is none.
      const io = {
        to: (r: string | string[]) => {
          const live = (getIo() ?? (app as { io?: unknown }).io) as Pick<Server, 'to'> | undefined
          return live ? live.to(r) : { emit: () => true }
        }
      } as unknown as Pick<Server, 'to'>
      // The tenant is read per request (partner hosts also run on a Hub shared deployment, where
      // one process serves many apps): every key and room below carries the caller's app.
      const scope: HuddleScope = {
        scopedRoom: async (r) => tenantScopedRoom(r),
        scopedRoomNow: (r) => tenantScopedRoom(r),
        tenantNow: () => currentTenantKey()
      }
      // A partner seat has no socket: nothing is pushed to it (it reads presence, told by the
      // value-free chat_huddle frame) and it is in no socket room.
      ops = createSeatOps(io, scope, deps, {
        toSeat: () => undefined,
        enterGroup: async () => undefined,
        leaveGroup: () => undefined
      })
      liveIo = io
      liveScope = scope
    }
    return { deps, ops, io: liveIo as Pick<Server, 'to'>, scope: liveScope as HuddleScope }
  }

  /** The caller's own seat in `room`, or NOT_FOUND (a guessed or someone else's seat). */
  async function ownSeat(user: User, room: string, raw: unknown): Promise<string> {
    if (typeof raw !== 'string' || !SEAT_RE.test(raw)) throw refuse('NOT_FOUND')
    const owner = await seatOps().ops.ownerOf(room, raw)
    if (!owner || owner.toUpperCase() !== String(user.id).toUpperCase()) throw refuse('NOT_FOUND')
    return raw
  }

  const roster = () => app.redis as unknown as HuddleRedis
  const tenant = () => currentTenantKey() || null

  app.post('/chat/huddle/join', { preHandler: chain }, async (req, reply) => {
    const { caller, user } = who(req)
    const b = bodyOf(req, ['room', 'relay'])
    const room = await visibleRoom(user, b.room)
    // Review I-2: only a client that connects relay only may take part (the portal sends it).
    if (b.relay !== true) return reply.code(409).send(huddleRefusedBody('update-needed'))
    const seat = `partner:${randomUUID()}`
    const r = await seatOps().ops.join(seat, user, room)
    if (!r.ok) {
      if (r.reason === 'unavailable') throw refuse('BUSY')
      return reply.code(409).send(huddleRefusedBody(r.reason))
    }
    await partnerAudit(app, req, caller, 'huddle_join', undefined, { room })
    return reply.send({ data: { self: r.self, peers: r.peers, mode: r.mode } })
  })

  /**
   * The seat's call is still allowed, or the seat leaves (and the media server drops it) and the
   * answer says why: a room gone read-only is 409 HUDDLE_REFUSED `read-only` (the portal words it),
   * real access loss is NOT_FOUND. null = allowed.
   */
  async function callGone(
    reply: FastifyReply,
    seat: string,
    user: User,
    room: string
  ): Promise<FastifyReply | null> {
    const { ops } = seatOps()
    const why = await ops.callRefusal(user, room)
    if (!why) return null
    // The seat leaves and the call moves to a fresh media room (review I-A).
    await ops.dropForAccess(seat, user, room)
    if (why === 'read-only') return reply.code(409).send(huddleRefusedBody('read-only'))
    throw refuse('NOT_FOUND')
  }

  app.post('/chat/huddle/ping', { preHandler: chain }, async (req, reply) => {
    const { user } = who(req)
    const b = bodyOf(req, ['room', 'seat'])
    const room = roomKey(b.room)
    const seat = await ownSeat(user, room, b.seat)
    const gone = await callGone(reply, seat, user, room)
    if (gone) return gone
    // ping re-asks too (a change between the two reads still leaves the seat).
    if (!(await seatOps().ops.ping(seat, user, room))) throw refuse('NOT_FOUND')
    return reply.code(204).send()
  })

  app.post('/chat/huddle/state', { preHandler: chain }, async (req, reply) => {
    const { user } = who(req)
    const b = bodyOf(req, ['room', 'seat', 'muted', 'screen', 'camera', 'hand'])
    const room = roomKey(b.room)
    for (const k of ['muted', 'screen', 'hand'] as const)
      if (b[k] !== undefined && typeof b[k] !== 'boolean') throw refuse('INVALID')
    const cam = b.camera
    if (
      cam !== undefined &&
      cam !== null &&
      typeof cam !== 'boolean' &&
      !(typeof cam === 'string' && CAM_ID.test(cam))
    )
      throw refuse('INVALID')
    const seat = await ownSeat(user, room, b.seat)
    const gone = await callGone(reply, seat, user, room)
    if (gone) return gone
    const patch: SeatStatePatch = {}
    if (typeof b.muted === 'boolean') patch.muted = b.muted
    if (typeof b.screen === 'boolean') patch.screen = b.screen
    if (typeof b.hand === 'boolean') patch.hand = b.hand
    // camera: true = on (the seat's own id names it in the roster), false/null = off.
    if (cam === true) patch.camera = seat.slice('partner:'.length)
    else if (cam === false || cam === null) patch.camera = null
    else if (typeof cam === 'string') patch.camera = cam
    if (!(await seatOps().ops.state(seat, user, room, patch))) throw refuse('NOT_FOUND')
    return reply.code(204).send()
  })

  // A goodbye always lands: the leave (also the page-close keepalive) never spends the call
  // budget — refusing it would leave the seat in everyone's call for up to 45 s.
  app.post('/chat/huddle/leave', { preHandler: readChain }, async (req, reply) => {
    const { caller, user } = who(req)
    const b = bodyOf(req, ['room', 'seat'])
    const room = roomKey(b.room)
    const seat = await ownSeat(user, room, b.seat)
    // Leaving is always allowed (it also ends a seat whose room access is already gone).
    await seatOps().ops.leave(seat, user, room)
    await partnerAudit(app, req, caller, 'huddle_leave', undefined, { room })
    return reply.code(204).send()
  })

  // A roster read spends the read budget, never the call budget: a busy call's reads must not
  // starve its state changes.
  app.get('/chat/huddle/presence', { preHandler: readChain }, async (req, reply) => {
    const { user } = who(req)
    const room = await visibleRoom(user, (req.query as { room?: unknown }).room)
    const peers = await huddlePeers(roster(), tenant(), room)
    // Review I-B: the call's CURRENT media room (opaque hash; the vendor's own token names it
    // too), so a client follows a move as soon as its roster read says so — not only on
    // ROOM_DELETED. null = no call, or no recorded room.
    let media_room: string | null = null
    const session = peers.length ? await huddleSession(roster(), tenant(), room) : null
    if (session) {
      const rn = await outsideRoomNamesOf(roster(), tenant(), room, session).catch(() => null)
      media_room = rn?.recorded ? rn.names[0] : null
    }
    return reply.send({ data: { room, peers, media_room } })
  })

  // Vendor chat part 2 (Task 7): answer a ring (accept or decline). The room is judged again.
  app.post('/chat/huddle/ring/answer', { preHandler: chain }, async (req, reply) => {
    const { user } = who(req)
    const b = bodyOf(req, ['room', 'accept'])
    if (typeof b.accept !== 'boolean') throw refuse('INVALID')
    const room = await visibleRoom(user, b.room)
    const { deps } = seatOps()
    if (deps.ring) await answerRing(deps.ring, { tenant: tenant(), room, user, accept: b.accept })
    return reply.code(204).send()
  })

  app.get('/chat/huddle/token', { preHandler: chain }, async (req, reply) => {
    const { user } = who(req)
    const q = req.query as { room?: unknown; seat?: unknown; relay?: unknown }
    const room = roomKey(q.room)
    const seat = await ownSeat(user, room, q.seat)
    const gone = await callGone(reply, seat, user, room)
    if (gone) return gone
    if (q.relay !== '1') return reply.code(409).send(huddleRefusedBody('update-needed'))
    const s = await getHuddleSettings()
    const picked = await sfuServerFor(room, s)
    // An outside room only ever gets the outside server's token; none set = no call.
    if (!picked?.outside) return reply.code(409).send(huddleRefusedBody('outside-media-off'))
    const t = tenant()
    const [mode, session, peers] = await Promise.all([
      huddleMode(roster(), t, room),
      huddleSession(roster(), t, room),
      huddlePeers(roster(), t, room)
    ])
    const d = sfuTokenDecision({
      enabled: s.enabled,
      sfu: true,
      mode,
      session,
      peers,
      userId: String(user.id),
      socket: seat
    })
    if (!d.ok) {
      if (!s.enabled) return reply.code(409).send(huddleRefusedBody('off'))
      throw refuse('NOT_FOUND')
    }
    // A token names only the call's RECORDED room; a live call with no record is moved to a
    // fresh, recorded room first (never a guess); nothing recorded = no token (fail closed).
    const { io, scope, deps: hd, ops } = seatOps()
    // A token for a session other than the one judged above is judged again (seat, access,
    // read-only) for that session before any room is made or named.
    const rejudge = async (next: string) => {
      if (await ops.callRefusal(user, room)) return false
      const now = await huddlePeers(roster(), t, room)
      return sfuTokenDecision({
        enabled: s.enabled,
        sfu: true,
        mode: 'sfu',
        session: next,
        peers: now,
        userId: String(user.id),
        socket: seat
      }).ok
    }
    // The room is made on the media server (auto_create is off there) before the final session
    // check, so a move landing in between can never revive a closed room (review M-a).
    const target = await outsideTokenRoom(io, scope, hd, room, d.session, {
      rejudge,
      create: (name) => sfuCreateRoom(picked.server, name),
      destroy: (name) => sfuDeleteRoom(picked.server, name)
    }).catch(() => ({ ok: false as const, why: 'busy' as const }))
    if (!target.ok) {
      // M-b: a request that lost a move race asks again (the portal retries once, quietly).
      if (target.why === 'moved') return reply.code(409).send(huddleRefusedBody('moved'))
      throw refuse(target.why === 'refused' ? 'NOT_FOUND' : 'BUSY')
    }
    const roomName = target.name
    return reply.send({
      data: mintOutsideJoinToken({
        server: picked.server,
        tenant: t,
        room,
        session: target.session,
        userId: String(user.id),
        seat,
        name: d.me.name,
        roomName
      })
    })
  })
}
