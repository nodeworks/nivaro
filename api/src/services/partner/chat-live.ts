import { OUTSIDE_ROOM_RE, outsideRoomOf } from '../chat-outside.js'
import { isMultiTenant } from '../deployment-mode.js'
import { emitPartnerEvent } from './bus.js'

/**
 * Partner chat on the partner event stream (GET /api/partner/events): the socket side's
 * `chat:message` / `chat:typing` / presence signals, told to partner streams as kinds and ids
 * only (services/partner/events.ts judges each one per stream). Never throws; an internal room
 * (or one whose lookup fails) tells nobody. Every `emit('chat:message'` site calls
 * announceOutsideChat too (guard test outside-chat-emit.guard.test.ts).
 */

const PRESENCE_MAX = 200

async function orgOf(room: string): Promise<string | null> {
  if (!OUTSIDE_ROOM_RE.test(String(room ?? ''))) return null
  try {
    return (await outsideRoomOf(room))?.orgId ?? null
  } catch {
    return null
  }
}

/** Something changed in an outside room: a message (sent, edited, removed, reacted to), a read
 *  mark, who is in it ('rooms'), or its huddle ('huddle': who is in the call — the stream sends
 *  `chat_huddle {kind, room}` and the client reads the roster). */
export async function announceOutsideChat(
  room: string,
  what: 'message' | 'read' | 'rooms' | 'huddle',
  userId?: string | null
): Promise<void> {
  try {
    const orgId = await orgOf(room)
    const user = userId ? String(userId).toUpperCase() : ''
    if (orgId)
      emitPartnerEvent({
        kind: 'chat',
        orgId,
        room,
        what,
        ...(user && (what === 'message' || what === 'read') && /^[0-9A-Z-]{1,64}$/.test(user)
          ? { userId: user }
          : {})
      })
  } catch {
    /* best-effort */
  }
}

/**
 * `userId` is being rung into the huddle of an outside room (vendor chat part 2): only that
 * person's partner streams hear it (`chat_ring {kind, room}`), and only while they are a member.
 * No-op for any room that is not an outside room; never throws.
 */
export async function announceOutsideRing(room: string, userId: string): Promise<void> {
  try {
    const user = String(userId ?? '').toUpperCase()
    if (!/^[0-9A-Z-]{1,64}$/.test(user)) return
    const orgId = await orgOf(room)
    if (orgId) emitPartnerEvent({ kind: 'chat_ring', orgId, room, userId: user })
  } catch {
    /* best-effort */
  }
}

/** Someone is typing (or stopped) in an outside room. */
export async function announceOutsideTyping(
  room: string,
  userId: string,
  state: 'start' | 'stop'
): Promise<void> {
  try {
    if (state !== 'start' && state !== 'stop') return
    const orgId = await orgOf(room)
    if (orgId)
      emitPartnerEvent({
        kind: 'chat_typing',
        orgId,
        room,
        userId: String(userId).toUpperCase(),
        state
      })
  } catch {
    /* best-effort */
  }
}

/**
 * These people's online / idle state changed: each partner stream keeps the ids its
 * organisation may see. Partner hosts never run on a multi-tenant deployment, so nothing is
 * told there (the presence coalescer calls this outside any app).
 */
export function announcePresenceToPartners(userIds: string[]): void {
  try {
    if (isMultiTenant()) return
    const ids = [
      ...new Set(
        (Array.isArray(userIds) ? userIds : [])
          .map((v) => String(v ?? '').toUpperCase())
          .filter((v) => /^[0-9A-Z-]{1,64}$/.test(v))
      )
    ].slice(0, PRESENCE_MAX)
    if (ids.length) emitPartnerEvent({ kind: 'presence', userIds: ids })
  } catch {
    /* best-effort */
  }
}
