import { db } from '../db/index.js'
import { parseRoom } from './chat.js'
import {
  type ChatPartner,
  chatPartnerOf,
  OUTSIDE_ROOM_RE,
  type OutsideRoom,
  type OutsideRoomKind,
  outsideRoomOf
} from './chat-outside.js'
import { ChatSendError } from './chat-send.js'
import { partnerTablesPresent } from './partner/config.js'
import {
  mapLimit,
  REACH_BATCH_CONCURRENCY,
  type ReachBatch,
  reachableStaff,
  reachBatch
} from './partner/reach.js'

/**
 * The outside-room rules every staff chat path asks (partner chat, migration 606):
 *
 *  - partner accounts never join or get named in an internal room (DM, group DM, channel,
 *    General, record room): PARTNER_NOT_IN_INTERNAL_ROOMS / PARTNER_USE_OUTSIDE_ROOM;
 *  - an outside room admits only its organisation's active members and the staff that
 *    organisation may reach (services/partner/reach.ts); an `org_team` room its members only;
 *  - a send is judged at send time: the organisation disabled freezes every outside room, a
 *    staff sender no longer reachable cannot send, and an outside DM whose staff side is no
 *    longer reachable (or whose partner side is no longer active) is read-only both ways.
 *
 * A lookup that fails refuses (fail closed, 503 OUTSIDE_CHECK_FAILED).
 */

export type OutsideRefusalCode =
  | 'OUTSIDE_READ_ONLY'
  | 'OUTSIDE_ORG_DISABLED'
  | 'OUTSIDE_NOT_REACHABLE'
  | 'OUTSIDE_PEER_INACTIVE'
  | 'PARTNER_USE_OUTSIDE_ROOM'
  | 'PARTNER_NOT_IN_INTERNAL_ROOMS'
  | 'OUTSIDE_MEMBER_NOT_ALLOWED'
  | 'OUTSIDE_ROOM_LOCKED'
  | 'OUTSIDE_HUDDLE_NOT_YET'
  | 'OUTSIDE_CHECK_FAILED'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const up = (v: unknown) => String(v ?? '').toUpperCase()

const MESSAGES: Record<OutsideRefusalCode, string> = {
  OUTSIDE_READ_ONLY:
    'You can read this conversation, but new messages are off: one of you no longer works with the other here.',
  OUTSIDE_ORG_DISABLED: 'This organisation is switched off, so its conversations are read-only.',
  OUTSIDE_NOT_REACHABLE: 'You are not set up to message this organisation.',
  OUTSIDE_PEER_INACTIVE: 'The other person can no longer use this conversation.',
  PARTNER_USE_OUTSIDE_ROOM:
    'Message people from outside organisations in their own conversations, not in a direct message.',
  PARTNER_NOT_IN_INTERNAL_ROOMS: 'People from outside organisations cannot join internal rooms.',
  OUTSIDE_MEMBER_NOT_ALLOWED: 'Some of those people cannot be added to this conversation.',
  OUTSIDE_ROOM_LOCKED: 'That cannot be changed in a conversation with an outside organisation.',
  OUTSIDE_HUDDLE_NOT_YET:
    'Huddles are not available yet in conversations with outside organisations.',
  OUTSIDE_CHECK_FAILED: 'Could not check this conversation. Try again.'
}

const STATUS: Record<OutsideRefusalCode, number> = {
  OUTSIDE_READ_ONLY: 409,
  OUTSIDE_ORG_DISABLED: 409,
  OUTSIDE_NOT_REACHABLE: 409,
  OUTSIDE_PEER_INACTIVE: 409,
  PARTNER_USE_OUTSIDE_ROOM: 409,
  PARTNER_NOT_IN_INTERNAL_ROOMS: 403,
  OUTSIDE_MEMBER_NOT_ALLOWED: 403,
  OUTSIDE_ROOM_LOCKED: 409,
  OUTSIDE_HUDDLE_NOT_YET: 409,
  OUTSIDE_CHECK_FAILED: 503
}

/** The refusal as a ChatSendError (status, plain words, code). */
export function outsideError(code: OutsideRefusalCode): ChatSendError {
  return new ChatSendError(STATUS[code], MESSAGES[code], code)
}

/** The refusal as a route answer body. */
export function outsideBody(code: OutsideRefusalCode): { error: string; code: string } {
  return { error: MESSAGES[code], code }
}

export function outsideStatus(code: OutsideRefusalCode): number {
  return STATUS[code]
}

/** Of `userIds`, the partner accounts (a member row, any state). Upper case. THROWS on a failed
 *  read; no partner tables here = none. */
export async function partnerIdsAmong(userIds: string[]): Promise<string[]> {
  const ids = [...new Set(userIds.map(up).filter((v) => UUID_RE.test(v)))]
  if (ids.length === 0) return []
  if (!(await partnerTablesPresent())) return []
  const out: string[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const rows = (await db('nivaro_partner_members')
      .whereIn('user_id', ids.slice(i, i + 500))
      .select('user_id')) as Array<{ user_id: unknown }>
    for (const r of rows) out.push(up(r.user_id))
  }
  return out
}

/** A partner person who may take part in `orgId`'s rooms now. */
function activeIn(p: ChatPartner | null, orgId: string): boolean {
  return !!p && p.state === 'active' && p.orgActive && p.orgId === up(orgId)
}

async function roomMembers(room: string): Promise<string[]> {
  const rows = (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
    user: unknown
  }>
  return rows.map((r) => up(r.user))
}

/**
 * What the send rule reads, so a room list can answer many rooms with shared reads (review I-1):
 * one reachBatch (organisation status, the cheap reach sources, a hook at most once per
 * organisation), and for outside DMs their members and partner ids read once.
 */
interface SendFacts {
  reach: ReachBatch
  members(room: string): Promise<string[]>
  partnerIds(ids: string[]): Promise<string[]>
}

function singleFacts(): SendFacts {
  return { reach: reachBatch(), members: roomMembers, partnerIds: partnerIdsAmong }
}

async function sendRefusalCode(
  room: string,
  senderId: string | null,
  facts: SendFacts = singleFacts(),
  known?: OutsideRoom | null
): Promise<OutsideRefusalCode | null> {
  const parsed = parseRoom(room)
  const sender = senderId ? await chatPartnerOf(senderId) : null
  const outside =
    known !== undefined ? known : OUTSIDE_ROOM_RE.test(room) ? await outsideRoomOf(room) : null

  if (!outside) {
    // Internal rooms: a partner never writes here, and a DM never pairs staff with a partner.
    if (sender) return 'PARTNER_NOT_IN_INTERNAL_ROOMS'
    if (parsed.kind === 'dm') {
      const partners = await partnerIdsAmong(parsed.participants ?? [])
      if (partners.length > 0) return 'PARTNER_USE_OUTSIDE_ROOM'
    }
    return null
  }

  // Outside rooms. A platform line (no sender) never posts into one.
  if (!senderId) return 'OUTSIDE_NOT_REACHABLE'
  if (!(await facts.reach.orgActive(outside.orgId))) return 'OUTSIDE_ORG_DISABLED'
  if (sender && !activeIn(sender, outside.orgId)) return 'OUTSIDE_NOT_REACHABLE'
  if (outside.kind === 'org_team' && !sender) return 'OUTSIDE_NOT_REACHABLE'

  if (outside.kind === 'outside_dm') {
    const parties = [...(await facts.members(room))]
    if (!parties.includes(up(senderId))) parties.push(up(senderId))
    const partners = new Set(await facts.partnerIds(parties))
    const reach = await facts.reach.reachableAmong(
      outside.orgId,
      parties.filter((id) => !partners.has(id))
    )
    for (const id of parties) {
      if (partners.has(id)) {
        if (id === up(senderId)) continue
        if (!activeIn(await chatPartnerOf(id), outside.orgId)) return 'OUTSIDE_PEER_INACTIVE'
      } else if (!reach.has(id)) return 'OUTSIDE_READ_ONLY'
    }
    return null
  }
  if (!sender && !(await facts.reach.reachableAmong(outside.orgId, [senderId])).has(up(senderId)))
    return 'OUTSIDE_NOT_REACHABLE'
  return null
}

/**
 * Why `senderId` may not post into `room` now (null = may). Every send asks it (postInner:
 * people, scheduled sends, push replies, the assistant, the partner doorway). A failed lookup
 * answers OUTSIDE_CHECK_FAILED.
 */
export async function outsideSendRefusal(
  room: string,
  senderId: string | null
): Promise<ChatSendError | null> {
  try {
    const code = await sendRefusalCode(String(room ?? ''), senderId)
    return code ? outsideError(code) : null
  } catch {
    return outsideError('OUTSIDE_CHECK_FAILED')
  }
}

/** Whether `room` is read-only for `userId` (an outside room they may not send into now). Never
 *  true for an internal room; a failed lookup = read-only. */
export async function outsideReadOnlyFor(room: string, userId: string): Promise<boolean> {
  return (await outsideReadOnlyState(room, userId)).read_only
}

/** Why an outside room is read-only for its viewer, for words written from the viewer's side:
 *  `org_off` the organisation is turned off; `peer_off` the other person of a DM no longer has
 *  access; `no_reach` anything else (the viewer, or someone in the DM, may no longer reach the
 *  organisation, or the check failed). */
export type OutsideReadOnlyReason = 'org_off' | 'peer_off' | 'no_reach'

/** outsideReadOnlyFor with its reason (null when the viewer may send). */
export async function outsideReadOnlyState(
  room: string,
  userId: string
): Promise<{ read_only: boolean; reason: OutsideReadOnlyReason | null }> {
  if (!OUTSIDE_ROOM_RE.test(String(room ?? ''))) return { read_only: false, reason: null }
  try {
    if (!(await outsideRoomOf(room))) return { read_only: false, reason: null }
    return readOnlyFrom(await sendRefusalCode(room, userId))
  } catch {
    return { read_only: true, reason: 'no_reach' }
  }
}

function readOnlyFrom(code: OutsideRefusalCode | null): {
  read_only: boolean
  reason: OutsideReadOnlyReason | null
} {
  if (code == null) return { read_only: false, reason: null }
  const reason: OutsideReadOnlyReason =
    code === 'OUTSIDE_ORG_DISABLED'
      ? 'org_off'
      : code === 'OUTSIDE_PEER_INACTIVE'
        ? 'peer_off'
        : 'no_reach'
  return { read_only: true, reason }
}

/**
 * outsideReadOnlyState for many outside rooms of one viewer (the staff room list, review I-1):
 * organisation status and team staff read once for all rooms, outside DM members and partner
 * ids read once, the cheap reach sources (visible admin, team staff, not active staff) before
 * any hook, a hook at most once per organisation and REACH_BATCH_CONCURRENCY at once. A failed
 * read makes the rooms it touches read-only (`no_reach`), never sendable.
 */
export async function outsideReadOnlyStates(
  rooms: OutsideRoom[],
  userId: string,
  opts: { concurrency?: number } = {}
): Promise<Map<string, { read_only: boolean; reason: OutsideReadOnlyReason | null }>> {
  const out = new Map<string, { read_only: boolean; reason: OutsideReadOnlyReason | null }>()
  if (rooms.length === 0) return out
  const failed = { read_only: true, reason: 'no_reach' as OutsideReadOnlyReason }
  const concurrency = opts.concurrency ?? REACH_BATCH_CONCURRENCY
  const reach = reachBatch({ concurrency })
  const dms = rooms.filter((r) => r.kind === 'outside_dm').map((r) => r.room)
  const members = new Map<string, string[]>()
  let partnerSet: Set<string>
  let seen: Set<string>
  try {
    await reach.preload(rooms.map((r) => r.orgId))
    for (const r of dms) members.set(r, [])
    for (let i = 0; i < dms.length; i += 500) {
      const rows = (await db('nivaro_chat_memberships')
        .whereIn('room', dms.slice(i, i + 500))
        .select('room', 'user')) as Array<{ room: unknown; user: unknown }>
      for (const row of rows) members.get(String(row.room))?.push(up(row.user))
    }
    seen = new Set([...members.values()].flat())
    partnerSet = new Set(await partnerIdsAmong([...seen]))
  } catch {
    for (const r of rooms) out.set(r.room, failed)
    return out
  }
  const facts: SendFacts = {
    reach,
    members: async (room) => members.get(room) ?? roomMembers(room),
    // Anyone not among the members read above (the viewer is added as a party when they hold
    // no member row) is read on its own.
    partnerIds: async (ids) => {
      const unknown = ids.filter((id) => !seen.has(id))
      const extra = unknown.length ? await partnerIdsAmong(unknown) : []
      return [...ids.filter((id) => partnerSet.has(id)), ...extra]
    }
  }
  await mapLimit(rooms, concurrency, async (r) => {
    try {
      out.set(r.room, readOnlyFrom(await sendRefusalCode(r.room, userId, facts, r)))
    } catch {
      out.set(r.room, failed)
    }
  })
  return out
}

/**
 * Who may NOT be added to `room` (null = all may): an internal room never takes a partner
 * account (PARTNER_NOT_IN_INTERNAL_ROOMS); an outside room takes its organisation's active
 * members and staff the organisation may reach, an `org_team` room its members only
 * (OUTSIDE_MEMBER_NOT_ALLOWED). A failed lookup refuses everyone (OUTSIDE_CHECK_FAILED).
 */
export async function outsideMemberRefusal(
  room: string,
  userIds: string[]
): Promise<{ code: OutsideRefusalCode; userIds: string[] } | null> {
  const ids = [...new Set(userIds.map(up).filter(Boolean))]
  if (ids.length === 0) return null
  try {
    const outside = OUTSIDE_ROOM_RE.test(String(room ?? '')) ? await outsideRoomOf(room) : null
    const partners = new Set(await partnerIdsAmong(ids))
    if (!outside) {
      const refused = ids.filter((id) => partners.has(id))
      return refused.length ? { code: 'PARTNER_NOT_IN_INTERNAL_ROOMS', userIds: refused } : null
    }
    return await candidateRefusal(outside.orgId, outside.kind, ids, partners)
  } catch {
    return { code: 'OUTSIDE_CHECK_FAILED', userIds: ids }
  }
}

async function candidateRefusal(
  orgId: string,
  kind: OutsideRoomKind,
  ids: string[],
  partners: Set<string>
): Promise<{ code: OutsideRefusalCode; userIds: string[] } | null> {
  const reach = kind === 'org_team' ? new Set<string>() : await reachableStaff(orgId)
  const refused: string[] = []
  for (const id of ids) {
    if (partners.has(id)) {
      if (!activeIn(await chatPartnerOf(id), orgId)) refused.push(id)
    } else if (!reach.has(id)) refused.push(id)
  }
  return refused.length ? { code: 'OUTSIDE_MEMBER_NOT_ALLOWED', userIds: refused } : null
}

/**
 * Who may NOT be in a new outside room of `orgId` of this kind (the same rule as
 * outsideMemberRefusal, for a room not made yet). A failed lookup refuses everyone.
 */
export async function outsideCandidateRefusal(
  orgId: string,
  kind: OutsideRoomKind,
  userIds: string[]
): Promise<{ code: OutsideRefusalCode; userIds: string[] } | null> {
  const ids = [...new Set(userIds.map(up).filter(Boolean))]
  if (ids.length === 0) return null
  try {
    return await candidateRefusal(orgId, kind, ids, new Set(await partnerIdsAmong(ids)))
  } catch {
    return { code: 'OUTSIDE_CHECK_FAILED', userIds: ids }
  }
}

/**
 * Huddles stay off in outside rooms until their own media servers exist (part B): true for an
 * outside room (and for an outside-shaped key whose lookup fails).
 */
export async function outsideHuddleRefused(room: string): Promise<boolean> {
  if (!OUTSIDE_ROOM_RE.test(String(room ?? ''))) return false
  try {
    return !!(await outsideRoomOf(room))
  } catch {
    return true
  }
}

/** The outside room's kind, or null (internal room, or a failed lookup on a non-outside key). */
export async function outsideKindOf(room: string): Promise<string | null> {
  try {
    return (await outsideRoomOf(room))?.kind ?? null
  } catch {
    return OUTSIDE_ROOM_RE.test(String(room ?? '')) ? 'unknown' : null
  }
}
