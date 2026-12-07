import { randomBytes } from 'node:crypto'
import { insertReturningId } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { onAccessStampBump } from './access-stamp.js'
import { appBox, appMap } from './app-state.js'
import { partnerTablesPresent } from './partner/config.js'
import { partnerMemberState } from './partner/membership.js'
import { onPermissionCacheReset } from './permission-cache.js'

/**
 * Outside rooms: chat rooms shared with ONE partner organisation (partner chat, migration 606;
 * docs/superpowers/specs/2026-12-07-vendor-portal-chat-insights-design.md part A).
 *
 * An outside room is an ordinary private nivaro_chat_channels row whose key is `out-<12 hex>`
 * (room `ch:out-<12 hex>`), tagged in nivaro_chat_outside_rooms with its organisation and kind:
 *
 *   outside_dm     one staff person or org member and one org member (one per pair per org)
 *   outside_group  a group of org members and reachable staff
 *   outside_team   the organisation's one shared room with staff ("<project> team")
 *   org_team       the organisation's own team room (its members only)
 *
 * Membership rows are the only way in (canSeeRoom, services/chat.ts): never open, never
 * role-scoped, no admin bypass. Admins read every outside room only through the logged
 * compliance view. A key matching OUTSIDE_ROOM_RE with no side row is an ordinary channel.
 */

export type OutsideRoomKind = 'outside_dm' | 'outside_group' | 'outside_team' | 'org_team'
export const OUTSIDE_ROOM_KINDS: readonly OutsideRoomKind[] = [
  'outside_dm',
  'outside_group',
  'outside_team',
  'org_team'
]
export const OUTSIDE_ROOM_RE = /^ch:out-[0-9a-f]{12}$/
/** The channel key half of an outside room key (`out-<12 hex>`). */
export const OUTSIDE_CHANNEL_KEY_RE = /^out-[0-9a-f]{12}$/

export interface OutsideRoom {
  room: string
  channelId: number
  orgId: string
  kind: OutsideRoomKind
  createdBy: string | null
}

const ROOM_TTL_MS = 30_000
const PARTNER_TTL_MS = 10_000
const CACHE_MAX = 20_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const up = (v: unknown) => String(v ?? '').toUpperCase()

/** Per app: room key → its side row (null = an ordinary channel), with when it was read. */
const rooms = appMap<string, { v: OutsideRoom | null; at: number }>()
/** Per app: user id (upper case) → chatPartnerOf answer, with when it was read. */
const partners = appMap<string, { v: ChatPartner | null; at: number }>()

function rowToRoom(r: Record<string, unknown>): OutsideRoom | null {
  const kind = String(r.kind ?? '') as OutsideRoomKind
  if (!OUTSIDE_ROOM_KINDS.includes(kind)) return null
  return {
    room: String(r.room),
    channelId: Number(r.channel_id),
    orgId: up(r.partner_org_id),
    kind,
    createdBy: r.created_by == null ? null : up(r.created_by)
  }
}

function remember<V>(m: Map<string, { v: V; at: number }>, key: string, v: V): void {
  if (m.size >= CACHE_MAX && !m.has(key)) m.clear()
  m.set(key, { v, at: Date.now() })
}

/**
 * The outside room behind `room`, or null (not an outside key — answered without a read — or an
 * ordinary channel that happens to have such a key). Cached per app for 30 s. THROWS when the
 * read fails (callers that judge access read that as "no").
 */
export async function outsideRoomOf(room: string): Promise<OutsideRoom | null> {
  const key = String(room ?? '')
  if (!OUTSIDE_ROOM_RE.test(key)) return null
  const hit = rooms.get(key)
  if (hit && Date.now() - hit.at < ROOM_TTL_MS) return hit.v
  if (!(await outsideTablesPresent())) return null
  const row = (await db('nivaro_chat_outside_rooms').where({ room: key }).first()) as
    | Record<string, unknown>
    | undefined
  const v = row ? rowToRoom(row) : null
  remember(rooms, key, v)
  return v
}

/**
 * outsideRoomOf for many rooms: cached ones answered from the cache, the rest in one read per
 * 500 rooms (the room list, review I-1). Rooms not outside are left out. THROWS when the read
 * fails.
 */
export async function outsideRoomsOf(roomKeys: string[]): Promise<Map<string, OutsideRoom>> {
  const out = new Map<string, OutsideRoom>()
  const keys = [...new Set(roomKeys.map((r) => String(r ?? '')))].filter((k) =>
    OUTSIDE_ROOM_RE.test(k)
  )
  const cold: string[] = []
  for (const key of keys) {
    const hit = rooms.get(key)
    if (hit && Date.now() - hit.at < ROOM_TTL_MS) {
      if (hit.v) out.set(key, hit.v)
    } else cold.push(key)
  }
  if (cold.length === 0 || !(await outsideTablesPresent())) return out
  const found = new Map<string, OutsideRoom | null>(cold.map((k) => [k, null]))
  for (let i = 0; i < cold.length; i += 500) {
    const rows = (await db('nivaro_chat_outside_rooms').whereIn(
      'room',
      cold.slice(i, i + 500)
    )) as Array<Record<string, unknown>>
    for (const row of rows) found.set(String(row.room), rowToRoom(row))
  }
  for (const [key, v] of found) {
    remember(rooms, key, v)
    if (v) out.set(key, v)
  }
  return out
}

/** Every outside room of one organisation (no cache). */
export async function outsideRoomsOfOrg(orgId: string): Promise<OutsideRoom[]> {
  if (!UUID_RE.test(String(orgId ?? ''))) return []
  if (!(await outsideTablesPresent())) return []
  const rows = (await db('nivaro_chat_outside_rooms')
    .where({ partner_org_id: orgId })
    .orderBy('id')) as Array<Record<string, unknown>>
  return rows.map(rowToRoom).filter((r): r is OutsideRoom => r != null)
}

/** The unique key of the one outside DM between `a` and `b` in `orgId` (order-free). */
export function outsideDmKey(orgId: string, a: string, b: string): string {
  const [x, y] = [up(a), up(b)].sort()
  return `dm:${up(orgId)}:${x}:${y}`
}

/** The unique key of an organisation's team room (`outside_team`) / own-team room (`org_team`). */
export function outsideTeamKey(orgId: string, kind: 'outside_team' | 'org_team'): string {
  return `${kind === 'outside_team' ? 'team' : 'orgteam'}:${up(orgId)}`
}

/** Per app: whether this database has migration 606 (true kept 5 min; false re-checked after 30 s). */
const tables = appBox<{ has: boolean; at: number } | null>(() => null)
async function outsideTablesPresent(): Promise<boolean> {
  const hit = tables.value
  if (hit && Date.now() - hit.at < (hit.has ? 300_000 : ROOM_TTL_MS)) return hit.has
  const has = await db.schema.hasTable('nivaro_chat_outside_rooms')
  tables.value = { has, at: Date.now() }
  return has
}

/**
 * Make an outside room: the private channel row (`out-<12 hex>`, is_direct for dm / group), the
 * side row and the memberships, in one transaction. When `uniqueKey` (default: the room key) is
 * already taken the existing room is answered with `created: false` and nothing is written.
 */
export async function createOutsideRoom(input: {
  orgId: string
  kind: OutsideRoomKind
  name: string
  memberIds: string[]
  createdBy: string | null
  uniqueKey?: string
}): Promise<{ room: string; created: boolean }> {
  if (!UUID_RE.test(String(input.orgId ?? ''))) throw new Error('an outside room needs an org id')
  if (!OUTSIDE_ROOM_KINDS.includes(input.kind)) throw new Error('unknown outside room kind')
  if (input.uniqueKey) {
    const existing = await roomByUniqueKey(input.uniqueKey)
    if (existing) return { room: existing, created: false }
  }
  const members = [...new Set(input.memberIds.map(up).filter((v) => UUID_RE.test(v)))]
  for (let attempt = 0; attempt < 3; attempt++) {
    const key = `out-${randomBytes(6).toString('hex')}`
    const room = `ch:${key}`
    try {
      await db.transaction(async (trx) => {
        const channelId = await insertReturningId(trx, 'nivaro_chat_channels', {
          key,
          name: String(input.name ?? '').slice(0, 100) || 'Conversation',
          visibility: 'private',
          is_direct: input.kind === 'outside_dm' || input.kind === 'outside_group',
          created_by: input.createdBy
        })
        await trx('nivaro_chat_outside_rooms').insert({
          room,
          channel_id: Number(channelId),
          partner_org_id: input.orgId,
          kind: input.kind,
          unique_key: input.uniqueKey ?? room,
          created_by: input.createdBy,
          created_at: new Date()
        })
        for (const user of members)
          await trx('nivaro_chat_memberships').insert({ user, room, joined_at: new Date() })
      })
    } catch (err) {
      // Lost a race for the same unique key: the other writer's room is the room.
      if (input.uniqueKey) {
        const existing = await roomByUniqueKey(input.uniqueKey)
        if (existing) return { room: existing, created: false }
      }
      // A random key that collided with an existing channel key: try another one.
      if (attempt < 2 && (await db('nivaro_chat_channels').where({ key }).first())) continue
      throw err
    }
    rooms.delete(room)
    const { clearChatCaches } = await import('./chat.js')
    clearChatCaches()
    // The organisation's open partner streams refetch their room list.
    void import('./partner/chat-live.js')
      .then((m) => m.announceOutsideChat(room, 'rooms'))
      .catch(() => {})
    return { room, created: true }
  }
  throw new Error('could not make an outside room key')
}

async function roomByUniqueKey(uniqueKey: string): Promise<string | null> {
  const row = (await db('nivaro_chat_outside_rooms').where({ unique_key: uniqueKey }).first()) as
    | { room?: unknown }
    | undefined
  return row?.room ? String(row.room) : null
}

export interface ChatPartner {
  state: 'active' | 'pending' | 'disabled'
  /** The organisation (upper case); null only when the member row names none. */
  orgId: string | null
  orgActive: boolean
}

/**
 * Whether `userId` is a partner account for chat, and of which organisation: null = not a partner
 * account (no member row, or no partner tables here). The member-status rule is the partner
 * account check's own (partnerMemberState). Cached per app for 10 s, dropped when access changes.
 * THROWS when it cannot tell (canSeeRoom reads that as "no").
 */
export async function chatPartnerOf(userId: string): Promise<ChatPartner | null> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return null
  const key = up(id)
  const hit = partners.get(key)
  if (hit && Date.now() - hit.at < PARTNER_TTL_MS) return hit.v
  let v: ChatPartner | null = null
  if (await partnerTablesPresent()) {
    const row = (await db('nivaro_partner_members as m')
      .leftJoin('nivaro_partner_orgs as o', 'o.id', 'm.org_id')
      .where('m.user_id', id)
      .first(
        'm.org_id as org_id',
        'm.status as status',
        'o.id as org_found',
        'o.status as org_status'
      )) as Record<string, unknown> | undefined
    if (row)
      v = {
        state: partnerMemberState(row as Parameters<typeof partnerMemberState>[0]),
        orgId: row.org_id == null ? null : up(row.org_id),
        orgActive: row.org_found != null && row.org_status === 'active'
      }
  }
  remember(partners, key, v)
  return v
}

/** Drop the outside-room and partner caches (chat caches cleared, access changed). */
export function forgetOutsideRooms(): void {
  rooms.clear()
  partners.clear()
  tables.reset()
}

onAccessStampBump(() => partners.clear())
onPermissionCacheReset(() => partners.clear())
