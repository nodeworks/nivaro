import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { markEndlessStream } from '../../lib/drain-streams.js'
import { appMap } from '../app-state.js'
import { bindFromRequest, checkBind } from '../socket-access.js'
import { captureTenant } from '../tenant-capture.js'
import { trackSse } from '../traffic-taps/realtime.js'
import { onPartnerEvent } from './bus.js'
import { partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import { PARTNER_MAY_RANK as MAY_RANK, type PartnerBusEvent, type PartnerCaller } from './types.js'
import { partnerMayOn, partnerWallOf } from './wall.js'

/**
 * The partner event stream (GET /api/partner/events): server-sent events of KINDS and IDS only
 * (`{kind, collection?, id?}`), never a value, a writer id or an organisation name. Each event
 * is judged against the caller's organisation at send time:
 *  - `record_changed`: only when a field the caller's view can read changed AND the row is
 *    visible to the caller's organisation (bulk notices and aspect-only changes never reach a
 *    stream); an extension's explicit signal (`touch`, ctx.partners.touch) skips the field rule
 *    but not the wall: it is sent only when the organisation's level on the row at send time is
 *    at least the touch's `minMay`, and never to another workspace or organisation than the one
 *    it names. Touches wait apart from other events (one per record, at most
 *    MAX_PENDING_TOUCHES; more are dropped) and never close a stream that falls behind;
 *  - `share_added` / `share_removed`: only for the caller's organisation (a removal is still sent,
 *    its row no longer being visible);
 *  - `notification`: only for the caller;
 *  - `replay_record` (`{signal, minutes}`): only for the caller, never the token.
 * The stream ends on `member_disabled` (the caller), `org_disabled` (the caller's organisation),
 * and at the next heartbeat when the session ended or the caller is no longer an active partner.
 * Up to MAX_STREAMS_PER_USER open per person (the oldest is closed).
 */

const sameId = (a: unknown, b: unknown) =>
  String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()

export const PARTNER_HEARTBEAT_MS = 15_000
export const MAX_STREAMS_PER_USER = 3
/** A client reading slower than this many unwritten bytes is closed (it reconnects). */
const MAX_BUFFERED_BYTES = 1024 * 1024
/** Events waiting to be judged, per stream; past this the stream closes (it reconnects). */
export const MAX_PENDING_EVENTS = 500
/** Touches waiting to be judged, per stream (one per record); past this new ones are dropped —
 *  never a reason to close the stream. */
export const MAX_PENDING_TOUCHES = 100
/** A heartbeat check that has not answered by then counts as failed (the stream closes). */
export const HEARTBEAT_CHECK_TIMEOUT_MS = 10_000

function withTimeout(p: Promise<boolean>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      () => {
        clearTimeout(t)
        resolve(false)
      }
    )
  })
}

type Closer = () => void
/** Open streams per person, oldest first. */
const byUser = appMap<string, Closer[]>()

/** Closes every open stream of this process's default app (preClose; a shutdown also ends them). */
export function closeAllPartnerStreams(): void {
  for (const list of [...byUser.values()]) for (const close of [...list]) close()
}

/** The keys a frame may carry (never a value, a name or a text). */
export const PARTNER_FRAME_KEYS: readonly string[] = [
  'kind',
  'collection',
  'id',
  'room',
  'user',
  'state',
  'users',
  'signal',
  'minutes'
]

/** The wire frame of one event; the keys are always a subset of PARTNER_FRAME_KEYS. */
function frame(
  kind: string,
  collection?: string,
  id?: string,
  chat: {
    room?: string
    user?: string
    state?: string
    users?: string[]
    signal?: string
    minutes?: number
  } = {}
): string {
  const data: Record<string, unknown> = { kind }
  if (collection !== undefined) data.collection = collection
  if (id !== undefined) data.id = id
  if (chat.room !== undefined) data.room = chat.room
  if (chat.user !== undefined) data.user = chat.user
  if (chat.state !== undefined) data.state = chat.state
  if (chat.users !== undefined) data.users = chat.users
  if (chat.signal !== undefined) data.signal = chat.signal
  if (chat.minutes !== undefined) data.minutes = chat.minutes
  return `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`
}

/** How long a stream trusts "the caller is a member of this outside room". */
export const CHAT_MEMBER_MEMO_MS = 15_000

export function openPartnerStream(
  app: FastifyInstance,
  req: FastifyRequest,
  reply: FastifyReply,
  caller: PartnerCaller
): void {
  const bind = bindFromRequest(req)
  if (!bind) throw new PartnerRefusal('NOT_ALLOWED')
  const inTenant = captureTenant()
  const userId = caller.userId
  const sessionUser = req.user

  reply.hijack()
  const raw = reply.raw
  markEndlessStream(raw)
  raw.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  })
  trackSse(raw, 'events-sse')
  raw.write(': connected\n\n')

  let closed = false
  let stopListening: () => void = () => {}
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let list: Closer[] = []

  function cleanup(): void {
    if (closed) return
    closed = true
    if (heartbeat) clearInterval(heartbeat)
    stopListening()
    const at = list.indexOf(cleanup)
    if (at >= 0) list.splice(at, 1)
    if (list.length === 0) {
      const mine = list
      void inTenant(async () => {
        if (byUser.get(userId) === mine && mine.length === 0) byUser.delete(userId)
      }).catch(() => {})
    }
    try {
      raw.end()
    } catch {
      /* already gone */
    }
  }

  // One person, at most MAX_STREAMS_PER_USER streams: the oldest ones close.
  list = byUser.get(userId) ?? []
  byUser.set(userId, list)
  list.push(cleanup)
  while (list.length > MAX_STREAMS_PER_USER) list[0]?.()

  function send(text: string): void {
    if (closed) return
    if ((raw.writableLength ?? 0) > MAX_BUFFERED_BYTES) {
      cleanup()
      return
    }
    try {
      raw.write(text)
    } catch {
      cleanup()
    }
  }

  // Partner chat: "may this caller see this outside room" per room, for CHAT_MEMBER_MEMO_MS
  // (cleared when the room list changes); who of the organisation's people are active.
  const roomMemo = new Map<string, { ok: boolean; at: number }>()
  let teamMemo: { ids: Set<string>; at: number } | null = null
  async function inRoom(room: string): Promise<boolean> {
    const hit = roomMemo.get(room)
    if (hit && Date.now() - hit.at < CHAT_MEMBER_MEMO_MS) return hit.ok
    const { canSeeRoom } = await import('../chat.js')
    const ok = await canSeeRoom({ id: userId } as never, room).catch(() => false)
    if (roomMemo.size > 500) roomMemo.clear()
    roomMemo.set(room, { ok, at: Date.now() })
    return ok
  }
  async function mayWatch(): Promise<Set<string>> {
    const { reachableStaff } = await import('./reach.js')
    if (!teamMemo || Date.now() - teamMemo.at >= CHAT_MEMBER_MEMO_MS) {
      const { db } = await import('../../db/index.js')
      const rows = (await db('nivaro_partner_members')
        .where({ org_id: caller.orgId, status: 'active' })
        .select('user_id')) as Array<{ user_id: unknown }>
      teamMemo = { ids: new Set(rows.map((r) => String(r.user_id).toUpperCase())), at: Date.now() }
    }
    return new Set([...(await reachableStaff(caller.orgId)), ...teamMemo.ids])
  }

  /** What this event means for this caller: a frame to send, or nothing. */
  async function judge(e: PartnerBusEvent): Promise<void> {
    switch (e.kind) {
      case 'chat': {
        if (!sameId(e.orgId, caller.orgId)) return
        if (e.what === 'rooms') {
          roomMemo.clear()
          send(frame('chat_rooms'))
          return
        }
        if (!(await inRoom(e.room))) return
        // Vendor chat part 2: the room's huddle changed — the client reads the roster itself.
        if (e.what === 'huddle') {
          send(frame('chat_huddle', undefined, undefined, { room: e.room }))
          return
        }
        // Who did it is named only when the caller may see that person now (reachable staff,
        // its own active people, itself); a read by anyone else sends nothing at all.
        const who = e.userId ? e.userId.toUpperCase() : null
        const named = who != null && (sameId(who, userId) || (await mayWatch()).has(who))
        if (e.what === 'read' && who != null && !named) return
        send(
          frame(e.what === 'read' ? 'chat_read' : 'chat_message', undefined, undefined, {
            room: e.room,
            ...(named ? { user: who } : {})
          })
        )
        return
      }
      case 'chat_ring': {
        // Vendor chat part 2: only the person rung, and only while they may see the room.
        if (!sameId(e.orgId, caller.orgId) || !sameId(e.userId, userId)) return
        if (!(await inRoom(e.room))) return
        send(frame('chat_ring', undefined, undefined, { room: e.room }))
        return
      }
      case 'chat_typing': {
        if (!sameId(e.orgId, caller.orgId) || sameId(e.userId, userId)) return
        if (!(await mayWatch()).has(e.userId.toUpperCase())) return
        if (!(await inRoom(e.room))) return
        send(
          frame('chat_typing', undefined, undefined, {
            room: e.room,
            user: e.userId.toUpperCase(),
            state: e.state
          })
        )
        return
      }
      case 'presence': {
        // An id-less presence event (too many changed while this stream waited): refetch all.
        if (e.userIds.length === 0) {
          send(frame('presence'))
          return
        }
        const allowed = await mayWatch()
        const me = userId.toUpperCase()
        const users = [...new Set(e.userIds.map((v) => v.toUpperCase()))]
          .filter((v) => v !== me && allowed.has(v))
          .sort()
        if (users.length) send(frame('presence', undefined, undefined, { users }))
        return
      }
      case 'notification':
        if (e.userId === userId) send(frame('notification'))
        return
      case 'replay_record':
        // Only the person asked: the signal and length, never the token.
        if (sameId(e.userId, userId))
          send(
            frame('replay_record', undefined, undefined, { signal: e.signal, minutes: e.minutes })
          )
        return
      case 'share_removed':
        if (e.orgId === caller.orgId) send(frame(e.kind, e.collection, e.item))
        return
      case 'share_added':
        if (e.orgId !== caller.orgId) return
        if ((await partnerMayOn(caller, e.collection, e.item)) !== null)
          send(frame(e.kind, e.collection, e.item))
        return
      case 'record_changed': {
        if (e.item === '*') return // a bulk notice is never sent (an older replica may relay one)
        // Only a change to a field the caller's view can read is news; the names stay here.
        const view = await partnerViewFor(caller.workspaceId, e.collection)
        if (!view) return
        if (e.touch === true) {
          // An extension's explicit touch names no fields: the wall alone, at the asked level.
          const may = await partnerMayOn(caller, e.collection, e.item)
          if (may !== null && MAY_RANK[may] >= MAY_RANK[e.minMay ?? 'read'])
            send(frame(e.kind, e.collection, e.item))
          return
        }
        if (e.action !== 'create') {
          // Only a change to a field the caller's view can read is news; a create is news.
          if (!e.changedFields?.length) return
          const readable = new Set(view.readable.map((f) => f.toLowerCase()))
          if (!e.changedFields.some((f) => readable.has(f.toLowerCase()))) return
        }
        if ((await partnerMayOn(caller, e.collection, e.item)) !== null)
          send(frame(e.kind, e.collection, e.item))
        return
      }
      default:
        return
    }
  }

  // Events wait in order, one record change per record (merged), and are judged one at a time.
  // A disable never waits behind them; a stream that falls too far behind closes (it reconnects).
  const pending = new Map<string, PartnerBusEvent>()
  /** How many of `pending` are touches (keys `rt:`). */
  let pendingTouches = 0
  let seq = 0
  let draining = false
  async function drain(): Promise<void> {
    if (draining) return
    draining = true
    try {
      while (!closed && pending.size > 0) {
        const [key, e] = pending.entries().next().value as [string, PartnerBusEvent]
        pending.delete(key)
        if (key.startsWith('rt:')) pendingTouches--
        try {
          await inTenant(() => judge(e))
        } catch {
          /* a judge that fails sends nothing (never a guess) */
        }
      }
    } finally {
      draining = false
    }
  }
  stopListening = onPartnerEvent((e) => {
    if (closed) return
    if (
      // Ids as the admin URL spelled them vs as the database prints them (upper case on SQL
      // Server): compared case-insensitively.
      (e.kind === 'member_disabled' && sameId(e.userId, userId)) ||
      (e.kind === 'org_disabled' && sameId(e.orgId, caller.orgId))
    ) {
      pending.clear()
      pendingTouches = 0
      cleanup()
      return
    }
    if (e.kind === 'member_disabled' || e.kind === 'org_disabled') return
    if (e.kind === 'record_changed' && e.touch === true) {
      // A touch for another partner workspace or organisation is not for this stream.
      if (e.workspace != null && !sameId(e.workspace, caller.workspaceId)) return
      if (e.orgId != null && !sameId(e.orgId, caller.orgId)) return
      // One waiting touch per record (the lowest level asked wins); past the cap, dropped.
      const key = `rt:${e.collection}:${e.item}`
      const before = pending.get(key)
      const minMay = e.minMay ?? 'read'
      if (before && before.kind === 'record_changed') {
        const had = before.minMay ?? 'read'
        if (MAY_RANK[minMay] < MAY_RANK[had]) pending.set(key, { ...before, minMay })
      } else {
        if (pendingTouches >= MAX_PENDING_TOUCHES) return
        pending.set(key, {
          kind: 'record_changed',
          collection: e.collection,
          item: e.item,
          touch: true,
          minMay
        })
        pendingTouches++
      }
      void drain()
      return
    }
    if (e.kind === 'record_changed') {
      const key = `rc:${e.collection}:${e.item}`
      const before = pending.get(key)
      if (before && before.kind === 'record_changed') {
        const names = new Set([...(before.changedFields ?? []), ...(e.changedFields ?? [])])
        pending.set(key, {
          ...e,
          changedFields: [...names],
          action: e.action === 'create' || before.action === 'create' ? 'create' : e.action
        })
      } else pending.set(key, e)
    } else if (e.kind === 'chat') {
      // One waiting chat event per room and kind of change. Changes by different people merged
      // into one carry no `user` (a client must never read another person's message as its own
      // echo); the same person's keep it.
      if (!sameId(e.orgId, caller.orgId)) return
      const key = `ch:${e.room}:${e.what}`
      const before = pending.get(key)
      if (before && before.kind === 'chat' && !sameId(before.userId, e.userId)) {
        const { userId: _drop, ...merged } = e
        pending.set(key, merged)
      } else pending.set(key, e)
    } else if (e.kind === 'chat_ring') {
      // A ring for someone else is dropped here; one waiting ring per room.
      if (!sameId(e.orgId, caller.orgId) || !sameId(e.userId, userId)) return
      pending.set(`ring:${e.room}`, e)
    } else if (e.kind === 'chat_typing') {
      // Only the newest typing state per room and person.
      if (!sameId(e.orgId, caller.orgId)) return
      const key = `ty:${e.room}:${e.userId.toUpperCase()}`
      pending.delete(key)
      pending.set(key, e)
    } else if (e.kind === 'presence') {
      // One waiting presence event: the changed ids merged. Past 200 ids (or once it already
      // means "everyone") it becomes an id-less event: the client refetches all.
      const before = pending.get('pr')
      const everyone = before?.kind === 'presence' && before.userIds.length === 0
      const ids = new Set([...(before?.kind === 'presence' ? before.userIds : []), ...e.userIds])
      pending.set('pr', {
        kind: 'presence',
        userIds: everyone || ids.size > 200 ? [] : [...ids]
      })
    } else pending.set(`o:${seq++}`, e)
    // Touches never count toward closing a stream that falls behind.
    if (pending.size - pendingTouches > MAX_PENDING_EVENTS) {
      pending.clear()
      pendingTouches = 0
      cleanup()
      return
    }
    void drain()
  })

  // Every heartbeat: the session is still good and the caller is still an active partner of the
  // same organisation. Any check that fails closes the stream: the client reconnects and is
  // judged again from the start.
  async function stillAllowed(): Promise<boolean> {
    let ok = true
    try {
      if (await inTenant(() => checkBind(app.redis, userId, bind))) ok = false
    } catch {
      ok = false
    }
    try {
      const wall = await inTenant(() => partnerWallOf(sessionUser))
      if (
        wall.kind !== 'partner' ||
        wall.caller.userId !== userId ||
        wall.caller.orgId !== caller.orgId ||
        wall.caller.workspaceId.toLowerCase() !== caller.workspaceId.toLowerCase()
      )
        ok = false
    } catch {
      ok = false
    }
    return ok
  }
  let checking = false
  heartbeat = setInterval(() => {
    if (closed || checking) return
    checking = true
    void withTimeout(stillAllowed(), HEARTBEAT_CHECK_TIMEOUT_MS).then((ok) => {
      checking = false
      if (closed) return
      if (ok) send(': hb\n\n')
      else cleanup()
    })
  }, PARTNER_HEARTBEAT_MS)
  heartbeat.unref()

  req.raw.on('close', cleanup)
  req.raw.on('error', cleanup)
}
