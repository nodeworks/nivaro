import type { FastifyInstance } from 'fastify'
import type { Server, Socket } from 'socket.io'
import type { User } from '../types.js'
import { canSeeRoom as canSeeRoomReal, parseRoom } from './chat.js'
import { notePostReason, settleCollabWrites, touchCollab } from './huddle-collab.js'
import { pokeHuddleLive, registerHuddleLive } from './huddle-live.js'
import { invalidateHuddleMarks, registerHuddleMarks } from './huddle-marks.js'
import { markHuddling, unmarkHuddling } from './huddle-presence.js'
import {
  answerRing,
  cancelRing,
  defaultRingDeps,
  type RingDeps,
  ringTargets,
  ringUsers
} from './huddle-ring.js'
import { createSeatOps, huddleRoomIsOutside, type SeatStatePatch } from './huddle-seat.js'
import {
  clampQuality,
  defaultSessionRecorder,
  type HuddleSessionRecorder,
  type SessionRedis
} from './huddle-sessions.js'
import { getHuddleSettings, outsideSfuConfigured, sfuConfigured } from './huddle-settings.js'
import {
  type HuddleMode,
  sfuDeleteRoom,
  sfuIdentity,
  sfuRemoveParticipant,
  sfuRoomName
} from './huddle-sfu.js'
import { registerHuddleStage, type StageFields, stageFieldsFrom } from './huddle-stage.js'
import { inSocketTenant } from './socket-tenant.js'

/**
 * Huddles (#2457): WebRTC audio, with an optional screen share, in a channel
 * or a record's room. The server never carries media — it relays the
 * offer/answer/candidate signals between the browsers in a room and keeps the
 * participant list.
 *
 * Signals ride the chat socket and are gated by the SAME canSeeRoom the chat
 * routes use, checked again on EVERY signal (a membership revoked mid-call
 * stops the next offer). Who is in a huddle lives in Redis with a TTL, so a
 * second replica sees the same list and a crashed browser falls out within
 * STALE_MS. Joining the first person and leaving the last one post a system
 * line through chat-send.ts, the one send path.
 *
 * Events (client → server): huddle:join {room, relay?} (relay: true = the client connects relay
 * only; required in an outside room, review I-2), huddle:leave {room},
 * huddle:signal {room, to, data}, huddle:state {room, muted?, screen?},
 * huddle:ping {room}. Server → client: huddle:joined {room, self, peers},
 * huddle:peers {room, peers, mode} (to the huddle AND everyone with the room open),
 * huddle:signal {room, from, user, data}, huddle:denied {room, reason},
 * huddle:mode {room, mode} (#2859: the huddle outgrew the mesh — move to the SFU).
 * Payloads carry ids, names and SDP only — never message text.
 */

/** A participant who has not pinged for this long is gone (a browser that crashed). */
export const STALE_MS = 45_000
const KEY_TTL_S = 120
/** Roster key lifetime (huddle-seat.ts refreshes on every heartbeat). */
export const HUDDLE_KEY_TTL_S = KEY_TTL_S
const MAX_SIGNAL_BYTES = 64 * 1024
const ROOM_MAX = 200

export interface HuddlePeer extends StageFields {
  socket: string
  user: string
  name: string | null
  muted: boolean
  screen: boolean
  since: number
}

/** The slice of ioredis the presence set uses (typed small so tests can fake it). */
export interface HuddleRedis {
  zadd(key: string, score: number, member: string): Promise<unknown>
  zrem(key: string, member: string): Promise<unknown>
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>
  zrange(key: string, start: number, stop: number): Promise<string[]>
  zcard(key: string): Promise<number>
  hset(key: string, field: string, value: string): Promise<unknown>
  hget(key: string, field: string): Promise<string | null>
  hdel(key: string, field: string): Promise<unknown>
  hgetall(key: string): Promise<Record<string, string>>
  expire(key: string, seconds: number): Promise<unknown>
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>
  get(key: string): Promise<string | null>
  del(...keys: string[]): Promise<unknown>
  /** Optional: one round trip for the "in a huddle" presence marks (#2852). */
  mget?(...keys: string[]): Promise<Array<string | null>>
}

/** The roster keys of one room's huddle (huddle-seat.ts shares them). */
export function huddleKeys(tenant: string | null, room: string) {
  return keys(tenant, room)
}

function keys(tenant: string | null, room: string) {
  const base = `nvr:huddle:${tenant || '-'}:${room}`
  return {
    set: base,
    meta: `${base}:m`,
    start: `${base}:start`,
    mode: `${base}:mode`,
    session: `${base}:s`
  }
}

/** Rooms a huddle may run in: channels, General, record rooms and, since #2843, direct messages. */
export function huddleRoomKind(room: string): 'ok' | 'dm' | 'bad' {
  if (typeof room !== 'string' || !room || room.length > ROOM_MAX) return 'bad'
  const kind = parseRoom(room).kind
  return kind === 'unknown' ? 'bad' : 'ok'
}

/** The name a huddle shows for a person. */
export function huddleNameOf(u: User): string | null {
  return nameOf(u)
}

function nameOf(u: User): string | null {
  return [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || null
}

type StaleEvictor = (
  tenant: string | null,
  room: string,
  stale: Array<{ socket: string; user: string }>
) => void

/** Whoever prunes a stale browser also drops it from the SFU (#2859): one evictor for every
 *  caller of huddlePeers (socket handlers, REST presence, token route), installed by
 *  registerHuddle and the SFU routes; null = mesh-only, nothing to tell. */
let staleEvictor: StaleEvictor | null = null

export function setHuddleStaleEvictor(fn: StaleEvictor | null): void {
  staleEvictor = fn
}

/** The evictor built from a deps set: on an SFU huddle, each stale browser's identity is
 *  removed from the LiveKit room; fire-and-forget, failures only warn. */
export function staleEvictorFor(
  deps: Pick<HuddleDeps, 'redis' | 'sfuEvict' | 'warn' | 'outside'>
): StaleEvictor {
  return (tenant, room, stale) => {
    if (!deps.sfuEvict) return
    void (async () => {
      // An outside room is always on the SFU (review M-6), whatever its mode key says.
      const sfu =
        (await huddleMode(deps.redis, tenant, room)) === 'sfu' ||
        (await huddleRoomIsOutside(deps, room))
      if (!sfu) return
      const session = await huddleSession(deps.redis, tenant, room)
      if (!session) return
      for (const s of stale) {
        if (!s.user) continue
        const identity = sfuIdentity(s.user, s.socket)
        try {
          await deps.sfuEvict?.({ tenant, room, session, identity })
        } catch (err) {
          deps.warn({ err, room, identity }, 'huddle: SFU eviction failed')
        }
      }
    })().catch((err) => deps.warn({ err, room }, 'huddle: SFU eviction failed'))
  }
}

/** Everyone in the room's huddle right now (stale entries pruned as a side effect, and on an
 *  SFU huddle evicted from LiveKit through the installed stale evictor). */
export async function huddlePeers(
  redis: HuddleRedis,
  tenant: string | null,
  room: string,
  now = Date.now()
): Promise<HuddlePeer[]> {
  const k = keys(tenant, room)
  await redis.zremrangebyscore(k.set, '-inf', now - STALE_MS)
  const ids = await redis.zrange(k.set, 0, -1)
  if (!ids.length) return []
  const meta = await redis.hgetall(k.meta)
  const out: HuddlePeer[] = []
  for (const socket of ids) {
    const raw = meta[socket]
    if (!raw) continue
    try {
      const m = JSON.parse(raw) as Partial<HuddlePeer>
      out.push({
        socket,
        user: String(m.user ?? ''),
        name: m.name ?? null,
        muted: !!m.muted,
        screen: !!m.screen,
        since: Number(m.since) || now,
        // #2857/#2858 — raised hand + camera (huddle-stage.ts).
        ...stageFieldsFrom(m)
      })
    } catch {
      /* a torn meta row: skip it, the next ping rewrites it */
    }
  }
  // Drop meta rows whose set member expired.
  const stale: Array<{ socket: string; user: string }> = []
  for (const socket of Object.keys(meta)) {
    if (ids.includes(socket)) continue
    void redis.hdel(k.meta, socket)
    try {
      stale.push({
        socket,
        user: String((JSON.parse(meta[socket]) as { user?: unknown }).user ?? '')
      })
    } catch {
      stale.push({ socket, user: '' })
    }
  }
  if (stale.length) {
    staleEvictor?.(tenant, room, stale)
    invalidateHuddleMarks(tenant, room) // #2856 — pruned browsers stop getting marks now
    // Realtime audit L14: a crashed / sleeping browser's "In a huddle" goes with its seat (it
    // outlived it by up to 75 s). Not while another socket of theirs is still seated here.
    const seated = new Set(out.map((p) => p.user.toUpperCase()))
    for (const gone of new Set(stale.map((x) => x.user).filter(Boolean)))
      if (!seated.has(gone.toUpperCase()))
        await unmarkHuddling(redis, tenant, gone, room).catch(() => undefined)
  }
  return out
}

/** One heartbeat for a seat (huddle-seat.ts). */
export async function touchHuddleSeat(
  redis: HuddleRedis,
  tenant: string | null,
  room: string,
  seat: string,
  userId?: string
): Promise<void> {
  await touch(redis, tenant, room, seat, userId)
}

async function touch(
  redis: HuddleRedis,
  tenant: string | null,
  room: string,
  socketId: string,
  userId?: string
) {
  const k = keys(tenant, room)
  await redis.zadd(k.set, Date.now(), socketId)
  await redis.expire(k.set, KEY_TTL_S)
  await redis.expire(k.meta, KEY_TTL_S)
  await redis.expire(k.start, KEY_TTL_S)
  await redis.expire(k.mode, KEY_TTL_S)
  await redis.expire(k.session, KEY_TTL_S)
  // #2852 — the person reads "In a huddle" wherever presence is shown.
  if (userId) await markHuddling(redis, tenant, userId, room).catch(() => undefined)
  await touchCollab(redis, tenant, room, KEY_TTL_S)
}

/** The huddle's session id (#2859): random per huddle, names its LiveKit room; null = no huddle. */
export async function huddleSession(
  redis: HuddleRedis,
  tenant: string | null,
  room: string
): Promise<string | null> {
  return redis.get(keys(tenant, room).session)
}

/** How the room's huddle carries media right now (#2859); mesh until it outgrew it. */
export async function huddleMode(
  redis: HuddleRedis,
  tenant: string | null,
  room: string
): Promise<HuddleMode> {
  return (await redis.get(keys(tenant, room).mode)) === 'sfu' ? 'sfu' : 'mesh'
}

export interface HuddleDeps {
  redis: HuddleRedis
  canSeeRoom(user: User, room: string): Promise<boolean>
  settings(): Promise<{
    enabled: boolean
    max_participants: number
    /** #2859: an SFU is configured, and the size above which a huddle moves to it. */
    sfu?: boolean
    switch_at?: number
    /** Vendor chat part 2: an outside media server is configured (outsideSfuServer). */
    outside_sfu?: boolean
  }>
  /** Vendor chat part 2: is `room` an outside room (huddle-outside.ts isOutsideRoom; absent = that
   *  lookup). A failed lookup must answer true. */
  outside?(room: string): Promise<boolean>
  /** Vendor chat part 2: a room's huddle changed — tell the partner stream (value-free frame). */
  outsideNotify?(room: string): void
  /** Review I-1: register an outside room's call (before the seat is written) so the reconcile
   *  sweep can see it. Throws = the join is refused (no call the reconcile cannot see). */
  outsideRegister?(room: string): Promise<void>
  /** Security review: record the LiveKit room name of an outside call's new session (join,
   *  rotation) — huddle-outside-rooms.ts. Throws = the join is refused. */
  outsideRecord?(tenant: string | null, room: string, session: string): Promise<void>
  /** Is this person held off the outside call (their seatless media forced a move a moment
   *  ago)? A failed read must answer true. */
  outsideHeld?(tenant: string | null, room: string, userId: string): Promise<boolean>
  /** Review I-C: a seat in an outside room dropped without a goodbye (socket disconnect): start
   *  the person's reconnect grace, so the reconcile leaves their media alone while they rejoin. */
  outsideReconnecting?(tenant: string | null, room: string, userId: string): Promise<void>
  /** Keep an outside call's registry and room records alive (every ping of a live seat). */
  outsideKeep?(tenant: string | null): Promise<void>
  /** Review I-1: an outside room's roster changed — reconcile its media room soon (coalesced;
   *  never awaited). */
  outsideReconcile?(room: string): void
  /** Vendor chat part 2: is the outside room read-only for this person (tests; absent = the
   *  outside rules' own check, chat-outside-rules.ts outsideReadOnlyFor)? */
  readOnly?(room: string, userId: string): Promise<boolean>
  /** Post a platform line in the room (chat-send.ts). Fixed server text only. */
  postLine(room: string, text: string): Promise<void>
  /**
   * #2854 — may this writer of the notes post a top-level message in the room under the normal
   * rules (active account, canSeeRoom, announce channels)? null = yes, else the plain reason.
   */
  noteWriterRefusal(room: string, writer: { id: string; name: string }): Promise<string | null>
  /**
   * #2854 — post the notes AS A PERSON (their last editor), through postChatMessage's normal
   * visibility and posting rules. Resolves null when posted, or the plain reason it was not.
   */
  postNote(room: string, authorId: string, text: string): Promise<string | null>
  warn(obj: Record<string, unknown>, msg: string): void
  /** #2849 — per-session tallies written to the admin analytics when a huddle ends. */
  sessions?: HuddleSessionRecorder
  /** #2851 — tell everyone watching for live huddles that the set of rooms or counts changed. */
  livePoke?(io: Pick<Server, 'to'>, room: string): void
  /** #2859: tell the SFU to drop one participant (`identity`) or, with null, close the whole
   *  LiveKit room of that huddle session. Rejections are the caller's to log, never to rethrow. */
  sfuEvict?(args: {
    tenant: string | null
    room: string
    session: string
    identity: string | null
  }): Promise<void>
  /**
   * #2843 — the other members of a direct conversation (a `dm:` room or a
   * group DM channel), rung when its huddle starts; null for any other room.
   */
  directMembers?(room: string): Promise<string[] | null>
  /** #2843/#2844 — ringing; absent = huddles never ring (tests, hosts without io). */
  ring?: RingDeps
  /**
   * Special permission `core.chat.record_huddle`: may this person START a huddle in a record's
   * room (joining one already running needs nothing)? Absent = yes (tests, older hosts).
   */
  mayStartRecordHuddle?(user: User): Promise<boolean>
}

export function defaultHuddleDeps(app: FastifyInstance): HuddleDeps {
  return {
    redis: app.redis as unknown as HuddleRedis,
    canSeeRoom: (user, room) => canSeeRoomReal(user, room),
    async mayStartRecordHuddle(user) {
      const { hasPermission } = await import('./special-permissions.js')
      const { CHAT_RECORD_HUDDLE } = await import('./core-permissions/ai-comms-reports.js')
      return hasPermission(user, CHAT_RECORD_HUDDLE)
    },
    settings: async () => {
      const s = await getHuddleSettings()
      return { ...s, sfu: sfuConfigured(s), outside_sfu: outsideSfuConfigured(s) }
    },
    async outside(room) {
      const { isOutsideRoom } = await import('./huddle-outside.js')
      return isOutsideRoom(room)
    },
    // Vendor chat part 2: a value-free `chat_huddle` frame for the room's vendors (no-op for any
    // other room); best-effort, never awaited by the roster broadcast.
    outsideNotify(room) {
      void import('./partner/chat-live.js')
        .then(({ announceOutsideChat }) => announceOutsideChat(room, 'huddle'))
        .catch(() => undefined)
    },
    // Review I-1: the outside media server follows the roster (huddle-outside-reconcile.ts).
    async outsideRegister(room) {
      const { outsideReconcileRegistry } = await import('./huddle-outside-reconcile.js')
      await outsideReconcileRegistry(app).add(room)
    },
    async outsideRecord(tenant, room, session) {
      const { outsideRoomNameFor } = await import('./huddle-outside-rooms.js')
      await outsideRoomNameFor(app.redis as unknown as HuddleRedis, tenant, room, session)
    },
    async outsideHeld(tenant, room, userId) {
      const { outsideCallerHeld } = await import('./huddle-outside-rooms.js')
      return outsideCallerHeld(app.redis as unknown as HuddleRedis, tenant, room, userId)
    },
    async outsideReconnecting(tenant, room, userId) {
      const { markOutsideReconnecting } = await import('./huddle-outside-rooms.js')
      await markOutsideReconnecting(app.redis as unknown as HuddleRedis, tenant, room, userId)
    },
    async outsideKeep(tenant) {
      const [{ keepOutsideRooms }, { outsideReconcileRegistry }] = await Promise.all([
        import('./huddle-outside-rooms.js'),
        import('./huddle-outside-reconcile.js')
      ])
      await keepOutsideRooms(app.redis as unknown as HuddleRedis, tenant)
      await outsideReconcileRegistry(app).keep()
    },
    outsideReconcile(room) {
      void import('./huddle-outside-reconcile.js')
        .then(({ outsideReconcilerFor }) => outsideReconcilerFor(app).soon(room))
        .catch(() => undefined)
    },
    async postLine(room, text) {
      // No platform line ever posts into an outside room (part 1's rule; the send path would
      // refuse it and fail the join): calls there stay silent in the history.
      const { isOutsideRoom } = await import('./huddle-outside.js')
      if (await isOutsideRoom(room)) return
      const { postChatMessage } = await import('./chat-send.js')
      await postChatMessage(
        app,
        { user: null, senderId: null, senderName: 'Nivaro', system: true, skipVisibility: true },
        { room, message: text }
      )
    },
    warn: (obj, msg) => app.log.warn(obj, msg),
    sessions: defaultSessionRecorder(app.redis as unknown as SessionRedis),
    livePoke: pokeHuddleLive,
    async sfuEvict({ tenant, room, session, identity }) {
      // The server the room's huddle is on: an outside room only ever the outside one.
      const { sfuServerFor } = await import('./huddle-outside.js')
      const picked = await sfuServerFor(room, await getHuddleSettings())
      if (!picked) {
        // An outside room whose media server was cleared: its calls were closed when the
        // setting changed (routes/chat-huddle.ts PATCH); nothing is left to tell here.
        const { isOutsideRoom } = await import('./huddle-outside.js')
        if (await isOutsideRoom(room))
          app.log.warn({ room }, 'huddle: no outside media server to evict from')
        return
      }
      const server = picked.server
      // An outside call: its RECORDED room (a tag change since never hides it); with no record,
      // every name it could have (current and previous tag) — never a guess.
      let names = [sfuRoomName(tenant, room, session)]
      if (picked.outside) {
        const { outsideRoomNamesOf } = await import('./huddle-outside-rooms.js')
        names = (
          await outsideRoomNamesOf(app.redis as unknown as HuddleRedis, tenant, room, session)
        ).names
      }
      for (const name of names) {
        if (identity) await sfuRemoveParticipant(server, name, identity)
        else await sfuDeleteRoom(server, name)
      }
    },
    async noteWriterRefusal(room, writer) {
      const { getUser } = await import('./users.js')
      const u = await getUser(writer.id).catch(() => undefined)
      if (u?.status !== 'active') return `${writer.name} can no longer post here`
      const { chatPostRefusal } = await import('./chat-send.js')
      const { isAdminRole } = await import('./permissions.js')
      const refused = await chatPostRefusal(u, room, await isAdminRole(u).catch(() => false))
      if (!refused) return null
      return refused.code === 'ANNOUNCE_ONLY'
        ? `${writer.name} cannot post in this announcement channel`
        : `${writer.name} cannot post in this room`
    },
    async postNote(room, authorId, text) {
      const { getUser } = await import('./users.js')
      const author = await getUser(authorId).catch(() => undefined)
      if (author?.status !== 'active') return 'their writer can no longer post here'
      try {
        const { postChatMessage } = await import('./chat-send.js')
        const { isAdminRole } = await import('./permissions.js')
        await postChatMessage(
          app,
          { user: author, isAdmin: await isAdminRole(author).catch(() => false) },
          { room, message: text }
        )
        return null
      } catch (err) {
        const status = (err as { statusCode?: number })?.statusCode
        if (!status || status >= 500) app.log.warn({ err, room }, 'huddle notes post failed')
        return notePostReason(err)
      }
    }
  }
}

/** The members of a direct conversation, or null when the room is not one. */
export async function directMembersOf(room: string): Promise<string[] | null> {
  const parsed = parseRoom(room)
  if (parsed.kind === 'dm') return parsed.participants ?? []
  if (parsed.kind !== 'channel') return null
  const { channelByKey } = await import('./chat.js')
  const ch = await channelByKey(parsed.channelKey ?? '')
  if (!ch?.is_direct) return null
  const { db } = await import('../db/index.js')
  const ids = (await db('nivaro_chat_memberships').where({ room }).pluck('user')) as string[]
  return ids.map((u) => String(u).toUpperCase())
}

/** The deps with ringing wired in (socketio.ts); defaultHuddleDeps alone never rings. */
export function fullHuddleDeps(app: FastifyInstance): HuddleDeps {
  const base = defaultHuddleDeps(app)
  return {
    ...base,
    directMembers: directMembersOf,
    ring: defaultRingDeps(app, {
      ...base,
      // Vendor chat part 2: nobody is rung into an outside room that is read-only for them.
      async canSeeRoom(user, room) {
        if (!(await base.canSeeRoom(user, room))) return false
        const { outsideReadOnlyFor } = await import('./chat-outside-rules.js')
        return !(await outsideReadOnlyFor(room, String(user.id)))
      }
    })
  }
}

export interface HuddleScope {
  /** The tenant-scoped socket room name (null = no tenant yet; join nothing). */
  scopedRoom(room: string): Promise<string | null>
  scopedRoomNow(room: string): string | null
  /** '' self-hosted; the tenant key in cloud; null before it resolved. */
  tenantNow(): string | null
}

type HuddleData = { room: string }

export function formatHuddleDuration(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 1) return 'under a minute'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

/**
 * Why this connection may not take part in a huddle, or null (realtime audit H2, 2026-11-18). A
 * huddle seat, a ring answer and a call are a person at a screen: never a machine account
 * (integration, bot, service) nor a socket signed in with an API key. View-as is unchanged
 * (Rob, 2026-11-18). Unknown bind kinds (an older ws-token) are left as before.
 */
export function huddleIdentityRefusal(
  bindKind: string | null | undefined,
  user: { account_kind?: string | null } | null | undefined
): 'machine' | 'api-key' | null {
  const kind = user?.account_kind
  if (typeof kind === 'string' && kind !== '' && kind !== 'placeholder') return 'machine'
  if (bindKind === 'apikey') return 'api-key'
  return null
}

/** Wire the huddle:* events onto one connection. */
export function registerHuddle(
  io: Pick<Server, 'to'>,
  socket: Socket,
  getUser: () => User | null,
  scope: HuddleScope,
  deps: HuddleDeps
): void {
  const data = () => (socket.data as { huddle?: HuddleData }).huddle
  const setData = (d: HuddleData | undefined) => {
    ;(socket.data as { huddle?: HuddleData }).huddle = d
  }
  const deny = (room: unknown, reason: string): void => {
    socket.emit('huddle:denied', { room: typeof room === 'string' ? room : null, reason })
  }
  const refusal = (user: User) =>
    huddleIdentityRefusal(
      (socket.data as { nvrBind?: { kind?: string } } | undefined)?.nvrBind?.kind,
      user as { account_kind?: string | null }
    )
  /** The signed-in person, when this connection may call, ring or answer (audit H2). */
  const callerUser = (): User | null => {
    const u = getUser()
    return u && !refusal(u) ? u : null
  }

  /** The newest quality write, so a leave right behind it tallies the report first. */
  let qualityWrite: Promise<unknown> = Promise.resolve()

  /** Session tallies are best-effort: a Redis hiccup never breaks the call. */
  async function record(fn: () => Promise<unknown> | undefined, room: string): Promise<void> {
    try {
      await fn()
    } catch (err) {
      deps.warn({ err, room }, 'huddle session tally failed')
    }
  }

  // The roster logic lives in huddle-seat.ts (shared with the partner doorway); this socket is
  // one seat, its id the seat id. What reaches one seat is an emit, the huddle group a socket room.
  const ops = createSeatOps(io, scope, deps, {
    toSeat(seat, event, payload) {
      if (seat === socket.id) socket.emit(event, payload)
      else io.to(seat).emit(event, payload)
    },
    async enterGroup(_seat, room) {
      setData({ room })
      const name = await scope.scopedRoom(`huddle:${room}`)
      if (name) socket.join(name)
    },
    leaveGroup(_seat, room) {
      if (data()?.room === room) setData(undefined)
      const name = scope.scopedRoomNow(`huddle:${room}`)
      if (name) socket.leave(name)
    },
    settle: () => settleCollabWrites(socket),
    beforeLeave: () => qualityWrite.then(() => undefined),
    toCaller: (event, payload) => {
      socket.emit(event, payload)
    }
  })
  const peersOf = (room: string) => huddlePeers(deps.redis, scope.tenantNow(), room)
  const broadcast = (room: string) => ops.broadcast(room)

  async function join(payload: { room?: unknown; relay?: unknown }): Promise<void> {
    const room = payload?.room
    const user = getUser()
    if (!user) return deny(room, 'not-signed-in')
    const refused = refusal(user)
    if (refused) return deny(room, refused)
    const kind = huddleRoomKind(room as string)
    if (kind !== 'ok') return deny(room, 'bad-room')
    const r = room as string
    // Outside rooms: partner accounts never take a seat over Socket.io (they use the partner
    // doorway); defensive — the main socket is closed to them. A lookup that fails refuses.
    try {
      if (await huddleRoomIsOutside(deps, r)) {
        const { chatPartnerOf } = await import('./chat-outside.js')
        if ((await chatPartnerOf(String(user.id))) !== null) return deny(r, 'partner')
        // Review I-2: outside calls are relay only for staff too, so only a client that connects
        // relay only may join one. The new shared client says so (`relay: true`); an older one
        // (an app not updated yet) is told to update instead of joining without relay.
        if (payload?.relay !== true) return deny(r, 'update-needed')
      }
    } catch {
      return deny(r, 'partner')
    }
    const result = await ops.join(socket.id, user, r, {
      async beforeSeat() {
        const prev = data()
        if (prev && prev.room !== r) await leave(prev.room)
      }
    })
    if (!result.ok) deny(r, result.reason)
  }

  async function leave(room: string) {
    await ops.leave(socket.id, getUser(), room)
  }

  /** Every heartbeat, state change and signal re-asks canSeeRoom: access revoked mid-call
   *  removes the person (peers drop the link on the next huddle:peers broadcast). */
  async function stillAllowed(user: User, room: string): Promise<boolean> {
    return ops.stillAllowed(socket.id, user, room)
  }

  socket.on('huddle:join', inSocketTenant(socket, join))

  socket.on(
    'huddle:leave',
    inSocketTenant(socket, async (payload: { room?: unknown }) => {
      const room = typeof payload?.room === 'string' ? payload.room : data()?.room
      if (room && data()?.room === room) await leave(room)
    })
  )

  socket.on(
    'huddle:signal',
    inSocketTenant(socket, async (payload: { room?: unknown; to?: unknown; data?: unknown }) => {
      const user = getUser()
      const room = payload?.room
      const to = payload?.to
      if (!user || typeof room !== 'string' || typeof to !== 'string' || !to) return
      if (data()?.room !== room) return
      if (!payload.data || JSON.stringify(payload.data).length > MAX_SIGNAL_BYTES) return
      try {
        // Outside rooms are SFU + relay only: no browser-to-browser offer is ever relayed.
        if (await huddleRoomIsOutside(deps, room)) {
          deny(room, 'relay-only')
          return
        }
        // Re-checked on every signal: a membership revoked mid-call stops here.
        if (!(await deps.canSeeRoom(user, room))) {
          deny(room, 'no-access')
          await leave(room)
          return
        }
        const peers = await peersOf(room)
        if (!peers.some((p) => p.socket === to)) return
        io.to(to).emit('huddle:signal', {
          room,
          from: socket.id,
          user: { id: user.id, name: nameOf(user) },
          data: payload.data
        })
      } catch (err) {
        deps.warn({ err, room }, 'huddle:signal failed')
      }
    })
  )

  socket.on(
    'huddle:state',
    inSocketTenant(
      socket,
      async (payload: {
        room?: unknown
        muted?: unknown
        screen?: unknown
        hand?: unknown
        camera?: unknown
      }) => {
        const room = payload?.room
        if (typeof room !== 'string' || data()?.room !== room) return
        const user = getUser()
        if (!user) return
        // Every value is checked inside (typeof / stagePatch), as before.
        await ops.state(socket.id, user, room, payload as SeatStatePatch)
      }
    )
  )

  socket.on(
    'huddle:ping',
    inSocketTenant(socket, async (payload: { room?: unknown }) => {
      const room = payload?.room
      if (typeof room !== 'string' || data()?.room !== room) return
      const user = getUser()
      if (!user) {
        await leave(room)
        return
      }
      await ops.ping(socket.id, user, room)
    })
  )

  // #2849 — a leaving browser reports how its calls went (clamped; counts only, no media).
  // Acked so the client can send it just before huddle:leave and be sure it landed first.
  socket.on(
    'huddle:quality',
    inSocketTenant(
      socket,
      async (payload: { room?: unknown } & Record<string, unknown>, ack?: (r: unknown) => void) => {
        const done = (): void => {
          if (typeof ack === 'function') ack({ ok: true })
        }
        const room = payload?.room
        const q = clampQuality(payload)
        if (typeof room !== 'string' || data()?.room !== room || !q || !getUser()) {
          done()
          return
        }
        qualityWrite = record(() => deps.sessions?.quality(scope.tenantNow(), room, q), room)
        await qualityWrite
        done()
      }
    )
  )

  // #2851 — live huddle badges (watch/poke/snapshot live in huddle-live.ts).
  registerHuddleLive(socket, getUser, scope, {
    peers: (room) => huddlePeers(deps.redis, scope.tenantNow(), room),
    sessions: deps.sessions,
    canSeeRoom: deps.canSeeRoom,
    warn: deps.warn
  })

  // ── Calls (#2843 invite #2844) — the ring state machine lives in huddle-ring.ts ──
  socket.on(
    'huddle:invite',
    inSocketTenant(socket, async (payload: { room?: unknown; users?: unknown }) => {
      const room = payload?.room
      const user = callerUser()
      if (!user || !deps.ring || typeof room !== 'string' || data()?.room !== room) return
      const users = ringTargets(user.id, payload?.users)
      if (!users.length) return
      try {
        if (!(await stillAllowed(user, room))) return
        await ringUsers(deps.ring, { tenant: scope.tenantNow(), room, from: user, users })
      } catch (err) {
        deps.warn({ err, room }, 'huddle:invite failed')
      }
    })
  )

  socket.on(
    'huddle:ring-answer',
    inSocketTenant(socket, async (payload: { room?: unknown; accept?: unknown }) => {
      const room = payload?.room
      const user = callerUser()
      if (!user || !deps.ring || typeof room !== 'string' || huddleRoomKind(room) !== 'ok') return
      try {
        await answerRing(deps.ring, {
          tenant: scope.tenantNow(),
          room,
          user,
          accept: payload?.accept === true
        })
      } catch (err) {
        deps.warn({ err, room }, 'huddle:ring-answer failed')
      }
    })
  )

  socket.on(
    'huddle:ring-cancel',
    inSocketTenant(socket, async (payload: { room?: unknown }) => {
      const room = payload?.room
      const user = callerUser()
      if (!user || !deps.ring || typeof room !== 'string') return
      try {
        await cancelRing(deps.ring, { tenant: scope.tenantNow(), room, by: user })
      } catch (err) {
        deps.warn({ err, room }, 'huddle:ring-cancel failed')
      }
    })
  )

  socket.on(
    'disconnect',
    inSocketTenant(socket, async () => {
      const d = data()
      if (!d) return
      // Review I-C: a dropped socket is not a goodbye — in an outside room the person's media is
      // left alone for a short grace while they reconnect (no call move, no rejoin hold).
      const user = getUser()
      if (user && deps.outsideReconnecting && (await huddleRoomIsOutside(deps, d.room)))
        await deps
          .outsideReconnecting(scope.tenantNow(), d.room, String(user.id))
          .catch(() => undefined)
      await leave(d.room)
    })
  )

  // #2856 — point and draw on the SFU, where there is no mesh data channel (huddle-marks.ts).
  registerHuddleMarks(io, socket, getUser, {
    room: () => data()?.room,
    tenant: () => scope.tenantNow(),
    stillAllowed,
    peers: peersOf,
    warn: deps.warn
  })

  // #2857 — reactions + lower all hands (huddle-stage.ts).
  registerHuddleStage(io, socket, getUser, {
    room: () => data()?.room,
    stillAllowed,
    broadcast,
    scopedRoomNow: (r) => scope.scopedRoomNow(r),
    metaKey: (r) => keys(scope.tenantNow(), r).meta,
    redis: deps.redis,
    warn: deps.warn
  })
}
