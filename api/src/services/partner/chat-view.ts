import { db } from '../../db/index.js'
import type { RoomSummary } from '../chat.js'
import type { OutsideRoomKind } from '../chat-outside.js'
import { presenceOf } from './presence.js'

/**
 * What a partner person sees of chat (partner chat doorway, routes/partner/chat.ts): rooms,
 * people and messages projected to fixed shapes. Never a masquerade admin, a connected app
 * (`via_app`), a client id, an ops-only row, a poll or card payload, a role, a page or a scope.
 * The vendor portal copies these types (efp-vendor-portal src/lib/chat.ts).
 */

export interface PartnerChatRoom {
  room: string
  kind: OutsideRoomKind
  name: string
  unread: number
  mentions: number
  read_only: boolean
  muted: boolean
  member_count: number
  last_message: {
    id: number
    /** The sender's id (upper case), so a client can say "You: …" without matching names. */
    sender: string | null
    sender_name: string | null
    preview: string
    date_created: string
  } | null
}

export interface PartnerChatPerson {
  user_id: string
  first_name: string | null
  last_name: string | null
  side: 'staff' | 'team'
  presence: { state: 'online' | 'idle' | 'offline'; last_active: string | null }
}

export interface PartnerChatMessage {
  id: number
  room: string
  message: string
  sender: string | null
  sender_name: string | null
  side: 'staff' | 'team' | 'system'
  date_created: string
  edited_at: string | null
  deleted: boolean
  attachments: Array<{ id: string; name: string; size: number; type: string }>
  reactions: Array<{ emoji: string; count: number; mine: boolean }>
  parent_id: number | null
  quote_id: number | null
  reply_count: number
  mentions: string[]
}

const up = (v: unknown) => String(v ?? '').toUpperCase()
const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = new Date(v as string)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** Plain-text preview: tags and runs of space folded, at most 140 characters. */
export function chatPreview(text: unknown, max = 140): string {
  const plain = String(text ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

/** Rooms of the staff room list (listRooms outsideOnly) as the partner sees them. */
export async function toPartnerRooms(rooms: RoomSummary[]): Promise<PartnerChatRoom[]> {
  const list = rooms.filter((r) => r.outside)
  if (list.length === 0) return []
  const counts = new Map<string, number>()
  for (let i = 0; i < list.length; i += 500) {
    const rows = (await db('nivaro_chat_memberships')
      .whereIn(
        'room',
        list.slice(i, i + 500).map((r) => r.room)
      )
      .groupBy('room')
      .select('room')
      .count({ n: 'id' })) as Array<{ room: string; n: number | string }>
    for (const r of rows) counts.set(String(r.room), Number(r.n))
  }
  return list.map((r) => ({
    room: r.room,
    kind: r.outside!.kind,
    name: r.label ?? r.room,
    unread: r.unread,
    mentions: r.mentions,
    read_only: r.outside!.read_only,
    muted: r.muted,
    member_count: counts.get(r.room) ?? 0,
    last_message: r.last_message
      ? {
          id: r.last_message.id,
          sender: r.last_message.sender ? up(r.last_message.sender) : null,
          sender_name: r.last_message.sender_name,
          preview: chatPreview(r.last_message.message),
          date_created: r.last_message.date_created
        }
      : null
  }))
}

/**
 * People rows: `staff` for anyone who is not a person of the caller's organisation, `team` for
 * its people. Names and presence only — and presence only for `live` (the people the caller may
 * reach now); anyone else (staff who lost reach, still in an old conversation) is a name with
 * presence offline and no last-active time.
 */
export async function toPartnerPeople(
  userIds: string[],
  orgPeople: Set<string>,
  live?: Set<string>
): Promise<PartnerChatPerson[]> {
  const ids = [...new Set(userIds.map(up))]
  if (ids.length === 0) return []
  const rows: Array<Record<string, unknown>> = []
  for (let i = 0; i < ids.length; i += 500)
    rows.push(
      ...((await db('nivaro_users')
        .whereIn('id', ids.slice(i, i + 500))
        .select('id', 'first_name', 'last_name')) as Array<Record<string, unknown>>)
    )
  const presence = await presenceOf(live ? ids.filter((id) => live.has(id)) : ids)
  return rows
    .map((r) => {
      const id = up(r.id)
      return {
        user_id: id,
        first_name: (r.first_name as string | null) ?? null,
        last_name: (r.last_name as string | null) ?? null,
        side: orgPeople.has(id) ? ('team' as const) : ('staff' as const),
        presence: presence.get(id) ?? { state: 'offline' as const, last_active: null }
      }
    })
    .sort((a, b) =>
      `${a.first_name ?? ''} ${a.last_name ?? ''}`.localeCompare(
        `${b.first_name ?? ''} ${b.last_name ?? ''}`
      )
    )
}

/**
 * Message rows of readChatPage (services/chat-read.ts) as the partner sees them. `orgPeople` =
 * the caller's organisation's people (upper case): their messages are `team`, a platform line
 * `system`, everyone else `staff`.
 */
export async function toPartnerMessages(
  rows: Array<Record<string, unknown>>,
  viewerId: string,
  orgPeople: Set<string>
): Promise<PartnerChatMessage[]> {
  const fileIds = [
    ...new Set(rows.flatMap((r) => (Array.isArray(r.attachments) ? r.attachments : []).map(String)))
  ]
  const files = new Map<string, { id: string; name: string; size: number; type: string }>()
  for (let i = 0; i < fileIds.length; i += 500) {
    const found = (await db('nivaro_files')
      .whereIn('id', fileIds.slice(i, i + 500))
      .select('id', 'filename_download', 'filesize', 'type')) as Array<Record<string, unknown>>
    for (const f of found)
      files.set(up(f.id), {
        id: String(f.id),
        name: String(f.filename_download ?? 'file'),
        size: Number(f.filesize ?? 0),
        type: String(f.type ?? 'application/octet-stream')
      })
  }
  const me = up(viewerId)
  return rows.map((r) => {
    const sender = r.sender ? up(r.sender) : null
    const deleted = !!r.deleted_at
    const reactions = new Map<string, { emoji: string; count: number; mine: boolean }>()
    for (const x of (Array.isArray(r.reactions) ? r.reactions : []) as Array<
      Record<string, unknown>
    >) {
      const emoji = String(x.emoji ?? '')
      if (!emoji) continue
      const have = reactions.get(emoji) ?? { emoji, count: 0, mine: false }
      have.count++
      if (up(x.user) === me) have.mine = true
      reactions.set(emoji, have)
    }
    const thread = r.thread as { count?: unknown } | null | undefined
    return {
      id: Number(r.id),
      room: String(r.room),
      message: deleted ? '' : String(r.message ?? ''),
      sender,
      sender_name: (r.sender_name as string | null) ?? null,
      side: r.is_system || !sender ? 'system' : orgPeople.has(sender) ? 'team' : 'staff',
      date_created: iso(r.date_created) ?? '',
      edited_at: iso(r.edited_at),
      deleted,
      attachments: deleted
        ? []
        : ((Array.isArray(r.attachments) ? r.attachments : [])
            .map((id) => files.get(up(id)))
            .filter(Boolean) as PartnerChatMessage['attachments']),
      reactions: [...reactions.values()],
      parent_id: r.parent_id ? Number(r.parent_id) : null,
      quote_id: r.quote_id ? Number(r.quote_id) : null,
      reply_count: thread?.count ? Number(thread.count) : 0,
      mentions: (Array.isArray(r.mentions) ? r.mentions : []).map((m) => up(m))
    }
  })
}

/** The caller's organisation's people (any state), upper case. */
export async function orgPeopleOf(orgId: string): Promise<Set<string>> {
  const rows = (await db('nivaro_partner_members')
    .where({ org_id: orgId })
    .select('user_id')) as Array<{ user_id: unknown }>
  return new Set(rows.map((r) => up(r.user_id)))
}
