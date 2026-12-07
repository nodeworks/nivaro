import type { Knex } from 'knex'
import { db } from '../db/index.js'
import type { User } from '../types.js'
import { canSeeRoom } from './chat.js'
import { closeDuePolls, loadPolls } from './chat-polls.js'
import { chatColumns, parseJsonList } from './chat-send.js'
import { getApp } from './io-holder.js'
import { opsOnlyHider } from './ops-room-guard.js'

/**
 * One page of a chat room's messages (GET /api/chat/messages, and the partner chat doorway):
 * the newest page, `before` / `after` an id, `around` an id or a `date`, top level or one
 * `thread`; reactions, quotes, thread summaries, polls and masquerade names decorated. Judged
 * as `user` (canSeeRoom; the assistant's ops posts only for an admin). Throws ChatReadError
 * (400 / 403) for a request it refuses.
 */

export class ChatReadError extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export interface ChatPageQuery {
  room?: string
  limit?: string | number
  before?: string | number
  after?: string | number
  around?: string | number
  date?: string
  thread?: string | number
}

export async function readChatPage(
  user: User,
  isAdmin: boolean,
  q: ChatPageQuery
): Promise<{
  data: Array<Record<string, unknown>>
  meta: { has_older: boolean; has_newer: boolean; anchor: number | null }
}> {
  const room = String(q.room ?? '').trim()
  if (!room) throw new ChatReadError(400, 'room is required')
  if (!(await canSeeRoom(user, room)))
    throw new ChatReadError(403, 'That conversation is not available to you')
  const cols = await chatColumns()
  const limit = Math.min(Number(q.limit ?? 200) || 200, 500)
  const thread = q.thread ? Number(q.thread) : null
  // #1967 — the assistant's ops posts are for administrators only.
  const hideOps = await opsOnlyHider(isAdmin)

  const base = () => {
    const qb = hideOps(db('chat_messages').where({ room }))
    if (cols.has('parent_id')) {
      if (thread) qb.andWhere((w) => w.where('parent_id', thread).orWhere('id', thread))
      else qb.whereNull('parent_id')
    }
    return qb
  }
  const selectCols = [
    'id',
    'sender',
    'sender_name',
    'room',
    'message',
    'date_created',
    'edited_at',
    'deleted_at',
    'attachments',
    ...[...cols]
  ]

  let rows: Array<Record<string, unknown>>
  let hasOlder = false
  let hasNewer = false
  let anchorId: number | null = null
  if (q.around || q.date) {
    if (q.around) anchorId = Number(q.around) || null
    else {
      const day = new Date(String(q.date))
      if (Number.isNaN(day.getTime())) throw new ChatReadError(400, 'Invalid date')
      const first = (await base()
        .where('date_created', '>=', day)
        .orderBy('id', 'asc')
        .first('id')) as { id?: number } | undefined
      const last = first?.id
        ? null
        : ((await base().orderBy('id', 'desc').first('id')) as { id?: number } | undefined)
      anchorId = first?.id ?? last?.id ?? null
    }
    if (!anchorId) return { data: [], meta: { has_older: false, has_newer: false, anchor: null } }
    const half = Math.max(10, Math.floor(limit / 2))
    const older = (await base()
      .where('id', '<', anchorId)
      .orderBy('id', 'desc')
      .limit(half + 1)
      .select(selectCols)) as Array<Record<string, unknown>>
    const newer = (await base()
      .where('id', '>=', anchorId)
      .orderBy('id', 'asc')
      .limit(half + 1)
      .select(selectCols)) as Array<Record<string, unknown>>
    hasOlder = older.length > half
    hasNewer = newer.length > half
    rows = [...older.slice(0, half).reverse(), ...newer.slice(0, half)]
  } else if (q.after) {
    const newer = (await base()
      .where('id', '>', Number(q.after) || 0)
      .orderBy('id', 'asc')
      .limit(limit + 1)
      .select(selectCols)) as Array<Record<string, unknown>>
    hasNewer = newer.length > limit
    rows = newer.slice(0, limit)
  } else {
    const older = (await base()
      .modify((qb) => {
        if (q.before) qb.where('id', '<', Number(q.before) || 0)
      })
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .select(selectCols)) as Array<Record<string, unknown>>
    hasOlder = older.length > limit
    rows = older.slice(0, limit).reverse()
  }

  const data = await decorateMessages(rows, cols, hideOps, String(user.id))
  return { data, meta: { has_older: hasOlder, has_newer: hasNewer, anchor: anchorId } }
}

function closePollsSoon(): void {
  const app = getApp()
  if (app) void closeDuePolls(app)
}

function parseAttachments(raw: unknown): string[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(String(raw))
    return Array.isArray(arr) ? arr.map(String) : []
  } catch {
    return []
  }
}

/** Reactions, masquerade names, quotes and thread summaries for a window. */
async function decorateMessages(
  rows: Array<Record<string, unknown>>,
  cols: Set<string>,
  hideOps: (qb: Knex.QueryBuilder) => Knex.QueryBuilder = (qb) => qb,
  viewerId?: string
): Promise<Array<Record<string, unknown>>> {
  const masqAdmins = [
    ...new Set(
      rows.map((r) => (r.masquerade_admin ? String(r.masquerade_admin) : null)).filter(Boolean)
    )
  ] as string[]
  const masqNames = new Map<string, string>()
  if (masqAdmins.length) {
    const admins = (await db('nivaro_users')
      .whereIn('id', masqAdmins)
      .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
    for (const a of admins)
      masqNames.set(
        String(a.id).toUpperCase(),
        [a.first_name, a.last_name].filter(Boolean).join(' ') || String(a.email ?? '')
      )
  }

  const ids = rows.map((r) => Number(r.id))
  const reactionRows = ids.length
    ? ((await db('nivaro_chat_reactions as r')
        .leftJoin('nivaro_users as u', 'u.id', 'r.user')
        .whereIn('r.message_id', ids)
        .select('r.message_id', 'r.emoji', 'r.user', 'u.first_name', 'u.last_name')) as Array<
        Record<string, unknown>
      >)
    : []
  const reactionsByMsg = new Map<number, Array<Record<string, unknown>>>()
  for (const r of reactionRows) {
    const list = reactionsByMsg.get(Number(r.message_id)) ?? []
    list.push({
      emoji: String(r.emoji),
      user: String(r.user),
      user_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || null
    })
    reactionsByMsg.set(Number(r.message_id), list)
  }

  // Quoted originals (#928), one read.
  const quoteIds = cols.has('quote_id')
    ? [...new Set(rows.map((r) => Number(r.quote_id)).filter((n) => n > 0))]
    : []
  const quotes = new Map<number, Record<string, unknown>>()
  if (quoteIds.length) {
    const qrows = (await hideOps(db('chat_messages'))
      .whereIn('id', quoteIds)
      .select('id', 'sender_name', 'message', 'deleted_at', 'attachments')) as Array<
      Record<string, unknown>
    >
    for (const qr of qrows)
      quotes.set(Number(qr.id), {
        id: Number(qr.id),
        sender_name: qr.sender_name ?? null,
        message: qr.deleted_at ? '' : String(qr.message ?? '').slice(0, 280),
        deleted: !!qr.deleted_at,
        has_attachments: !qr.deleted_at && parseAttachments(qr.attachments).length > 0
      })
  }

  // Thread summaries (#927) for roots in the window, one grouped read.
  const threads = new Map<number, Record<string, unknown>>()
  if (cols.has('parent_id') && ids.length) {
    const trows = (await db('chat_messages')
      .whereIn('parent_id', ids)
      .whereNull('deleted_at')
      .groupBy('parent_id')
      .select('parent_id')
      .count({ n: 'id' })
      .max({ last: 'date_created' })) as Array<Record<string, unknown>>
    if (trows.length) {
      const who = (await db('chat_messages')
        .whereIn(
          'parent_id',
          trows.map((t) => Number(t.parent_id))
        )
        .whereNull('deleted_at')
        .whereNotNull('sender')
        .select('parent_id', 'sender', 'sender_name')) as Array<Record<string, unknown>>
      const people = new Map<number, Map<string, string | null>>()
      for (const w of who) {
        const m = people.get(Number(w.parent_id)) ?? new Map()
        m.set(String(w.sender).toUpperCase(), (w.sender_name as string | null) ?? null)
        people.set(Number(w.parent_id), m)
      }
      for (const t of trows)
        threads.set(Number(t.parent_id), {
          count: Number(t.n),
          last_reply_at: t.last ? new Date(String(t.last)).toISOString() : null,
          people: [...(people.get(Number(t.parent_id)) ?? new Map()).entries()]
            .slice(0, 5)
            .map(([id, name]) => ({ id, name }))
        })
    }
  }

  // Polls (#2337), one batched read; due polls close lazily here too.
  const polls = await loadPolls(ids, String(viewerId ?? ''))
  if ([...polls.values()].some((p) => !p.closed_at && p.closed)) void closePollsSoon()

  return rows.map((r) => ({
    ...r,
    poll: polls.get(Number(r.id)) ?? null,
    message: r.deleted_at ? '' : r.message,
    attachments: r.deleted_at ? [] : parseAttachments(r.attachments),
    reactions: reactionsByMsg.get(Number(r.id)) ?? [],
    parent_id: r.parent_id ? Number(r.parent_id) : null,
    quote_id: r.quote_id ? Number(r.quote_id) : null,
    quote: r.quote_id ? (quotes.get(Number(r.quote_id)) ?? null) : null,
    thread: threads.get(Number(r.id)) ?? null,
    urgent: !!r.urgent,
    is_system: !!r.is_system,
    no_preview: !!r.no_preview,
    mentions: parseJsonList(r.mentions),
    time_refs: r.deleted_at ? [] : parseJsonList(r.time_refs),
    masquerade_admin_name: r.masquerade_admin
      ? (masqNames.get(String(r.masquerade_admin).toUpperCase()) ?? 'an administrator')
      : null
  }))
}
