import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { config } from '../config.js'
import { likeOp } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { castText, likeCi, likeEscape } from '../db/sql-dialect.js'
import { hasColumn } from '../lib/column-probe.js'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import {
  type ChatChannel,
  canonicalDmRoom,
  canSeeRoom,
  channelByKey,
  channelLookPatch,
  chatParamRefusal,
  cleanChannelLinks,
  clearChatCaches,
  findChannelRow,
  GENERAL_CHANNEL_ID,
  GLOBAL_ROOM,
  generalChannel,
  isUuidLike,
  listDirectory,
  listRooms,
  MENTION_POLICIES,
  parseRoom,
  saveGeneralSettings
} from '../services/chat.js'
import { botUserId, chatBotName } from '../services/chat-bot.js'
import { backfillDefaultRolesSoon } from '../services/chat-default-joins.js'
import { customEmojiExists } from '../services/chat-emoji.js'
import { recordChatDelivery } from '../services/chat-health.js'
import {
  MEMBER_PAGE_DEFAULT,
  pageRoomMembers,
  parseLimit,
  parseOffset,
  wantsPaging
} from '../services/chat-member-page.js'
import { OUTSIDE_CHANNEL_KEY_RE, outsideRoomOf } from '../services/chat-outside.js'
import {
  outsideBody,
  outsideMemberRefusal,
  outsideSendRefusal,
  outsideStatus,
  partnerIdsAmong
} from '../services/chat-outside-rules.js'
import {
  castVote,
  closeDuePolls,
  closePoll,
  createPoll,
  loadPolls
} from '../services/chat-polls.js'
import { clearRoomTypeCache, roomForRecord, roomRecordFacts } from '../services/chat-records.js'
import { dropEmbedding, indexChatMessage, searchByMeaning } from '../services/chat-semantic.js'
import {
  ChatSendError,
  changeChatMessage,
  chatColumns,
  parseJsonList,
  postChatMessage,
  redeemReplyToken,
  touchWatermark,
  upsertMembership
} from '../services/chat-send.js'
import { parseTimeRefs } from '../services/chat-time-refs.js'
import { commentCreated } from '../services/comment-listeners.js'
import { CHAT_CREATE_PUBLIC_CHANNEL } from '../services/core-permissions/ai-comms-reports.js'
import { embeddingProvider } from '../services/embeddings.js'
import { mcpAppLabel } from '../services/mcp-config.js'
import {
  loadVisibleMessage,
  nonAdminsFor,
  OPS_ONLY_CODE,
  OPS_ONLY_MESSAGE,
  opsOnlyHider,
  patchOpensOpsRoom
} from '../services/ops-room-guard.js'
import { announceOutsideChat } from '../services/partner/chat-live.js'
import { announceRecordAspect, emitRecordEvent } from '../services/record-events.js'
import { hasPermission } from '../services/special-permissions.js'
import { tenantScopedRoom } from '../services/tenant-rooms.js'
import { commentWritten } from '../services/trackers/comment-out-hook.js'
import { announceChatRead } from '../services/user-sync.js'
import { registerChatExtras } from './chat-extras.js'
import { registerChatOutside } from './chat-outside.js'

/**
 * Chat (`/api/chat`).
 *
 * Every read and write goes through `canSeeRoom` — the client no longer reads
 * `chat_messages` directly, because a table-level policy cannot express "only
 * the rooms you belong to". Presence and typing stay on the plain items API.
 */

export async function chatRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  // A malformed `:id` / `:userId` answers 404 here — never a database conversion error (500).
  // `/channels/:id` takes a channel id or key (channelTarget), `/bot/streams/:id` a stream id.
  app.addHook('preHandler', async (req, reply) => {
    const refusal = chatParamRefusal(req.routeOptions.url ?? '', req.params)
    if (refusal) return reply.code(404).send({ error: refusal })
  })
  // A direct-message key given in lower case names the same room on every database (SQL
  // Server already matches it case-insensitively, so it is left as sent there).
  if (config.DB_CLIENT !== 'mssql')
    app.addHook('preHandler', async (req) => {
      for (const bag of [req.body, req.query, req.params] as Array<Record<string, unknown>>) {
        if (bag && typeof bag === 'object' && typeof bag.room === 'string')
          bag.room = canonicalDmRoom(bag.room)
      }
    })

  const forbidden = { error: 'That conversation is not available to you' }

  // Custom emoji, draft sync, archive suggestions, membership history.
  registerChatExtras(app)
  // Rooms shared with partner organisations (partner chat): /outside/*.
  registerChatOutside(app)

  // ── Rooms ─────────────────────────────────────────────────────────────────

  app.get('/rooms', async (req) => {
    const q = req.query as { archived?: string }
    return {
      data: await listRooms(req.user!, { archived: q.archived === '1' || q.archived === 'true' })
    }
  })

  app.get('/directory', async (req) => {
    const q = req.query as { search?: string }
    return { data: await listDirectory(req.user!, q.search) }
  })

  /**
   * Messages for a room. The timeline shows top-level messages only — thread
   * replies (#927) live under their root and come back with `thread=<id>`.
   * Paging: `before` / `after` an id, `around` an id (#977 — a search hit in
   * context) or `date` (#976 — jump to a day, loads the history around it).
   */
  app.get('/messages', async (req, reply) => {
    const q = req.query as {
      room?: string
      limit?: string
      before?: string
      after?: string
      around?: string
      date?: string
      thread?: string
    }
    const room = String(q.room ?? '').trim()
    if (!room) return reply.code(400).send({ error: 'room is required' })
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const cols = await chatColumns()
    const limit = Math.min(Number(q.limit ?? 200) || 200, 500)
    const thread = q.thread ? Number(q.thread) : null
    // #1967 — the assistant's ops posts are for administrators only.
    const hideOps = await opsOnlyHider(!!req.isAdmin)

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
        if (Number.isNaN(day.getTime())) return reply.code(400).send({ error: 'Invalid date' })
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

    const data = await decorateMessages(rows, cols, hideOps, String(req.user!.id))
    return { data, meta: { has_older: hasOlder, has_newer: hasNewer, anchor: anchorId } }
  })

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
    if ([...polls.values()].some((p) => !p.closed_at && p.closed)) void closeDuePolls(app)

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

  app.post('/messages', async (req, reply) => {
    const b = req.body as {
      room?: string
      message?: string
      mentions?: string[]
      attachments?: string[]
      parent_id?: number | null
      quote_id?: number | null
      urgent?: boolean
      client_id?: string | null
      no_preview?: boolean
    }
    const via = mcpAppLabel(req)
    try {
      const row = await postChatMessage(
        app,
        {
          user: req.user!,
          isAdmin: !!req.isAdmin,
          masqueradeAdminId: req.masqueradeAdminId ?? null,
          // Every post made with an OAuth token or an API key names that credential (#2492).
          viaApp: via?.name ?? null,
          viaRef: via?.ref ?? null
        },
        {
          room: String(b.room ?? ''),
          message: String(b.message ?? ''),
          attachments: b.attachments,
          mentions: b.mentions,
          parentId: b.parent_id ?? null,
          quoteId: b.quote_id ?? null,
          urgent: !!b.urgent,
          clientId: b.client_id ?? null,
          noPreview: !!b.no_preview
        }
      )
      return reply.code(row.duplicate ? 200 : 201).send({ data: row })
    } catch (err) {
      if (err instanceof ChatSendError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code })
      }
      throw err
    }
  })

  /** A browser saw a message this long after it was stored (#989 sample). */
  app.post('/health/delivery', async (req) => {
    const ms = Number((req.body as { ms?: unknown })?.ms)
    if (Number.isFinite(ms)) recordChatDelivery(ms)
    return { data: { ok: true } }
  })

  /** Mark a room read up to now. */
  app.post<{ Params: { room: string } }>('/rooms/:room/read', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    await touchWatermark(String(req.user!.id), room)
    announceChatRead(String(req.user!.id), room)
    void announceOutsideChat(room, 'read')
    return { data: { room, read: true } }
  })

  /** Join / mute state. Joining a room you cannot see is refused rather than
   *  silently creating a membership row that never resolves. */
  app.post<{ Params: { room: string } }>('/rooms/:room/join', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    // #1967 — the ops channel (or any channel holding assistant ops posts) only admits admins.
    if ((await nonAdminsFor(room, [String(req.user!.id)])).length)
      return reply.code(403).send({ error: OPS_ONLY_MESSAGE, code: OPS_ONLY_CODE })
    // Joining starts the read watermark NOW — a room's whole history is not
    // something the newcomer has to catch up on (General holds years of it).
    await upsertMembership(String(req.user!.id), room, { last_read_at: new Date() })
    if (room.startsWith('ch:')) {
      void logActivity({
        action: 'chat-channel-join',
        user: req.user?.id ?? null,
        collection: 'nivaro_chat_channels',
        item: room.slice(3),
        comment: `joined #${room.slice(3)}`
      })
    }
    return { data: { room, joined: true } }
  })

  app.delete<{ Params: { room: string } }>('/rooms/:room/join', async (req) => {
    const room = decodeURIComponent(req.params.room)
    await db('nivaro_chat_memberships').where({ user: req.user!.id, room }).del()
    if (room.startsWith('ch:')) {
      void logActivity({
        action: 'chat-channel-leave',
        user: req.user?.id ?? null,
        collection: 'nivaro_chat_channels',
        item: room.slice(3),
        comment: `left #${room.slice(3)}`
      })
    }
    return { data: { room, joined: false } }
  })

  app.patch<{ Params: { room: string } }>('/rooms/:room', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const b = req.body as {
      muted?: boolean
      notify_mode?: string | null
      archived?: boolean
      starred?: boolean
      welcome_seen?: boolean
    }
    const patch: {
      is_muted?: boolean
      notify_mode?: string | null
      archived_at?: Date | null
      starred?: boolean
      welcome_seen_at?: Date | null
    } = {}
    if (b.muted !== undefined) patch.is_muted = !!b.muted
    if (b.archived !== undefined) patch.archived_at = b.archived ? new Date() : null
    if (b.starred !== undefined && (await hasColumn('nivaro_chat_memberships', 'starred')))
      patch.starred = !!b.starred
    if (
      b.welcome_seen !== undefined &&
      (await hasColumn('nivaro_chat_memberships', 'welcome_seen_at'))
    )
      patch.welcome_seen_at = b.welcome_seen ? new Date() : null
    if (b.notify_mode !== undefined) {
      patch.notify_mode = b.notify_mode === 'mentions' ? 'mentions' : null
    }
    if (Object.keys(patch).length === 0) {
      return reply
        .code(400)
        .send({ error: 'muted, notify_mode, archived, starred or welcome_seen is required' })
    }
    await upsertMembership(String(req.user!.id), room, patch)
    return { data: { room, ...patch } }
  })

  /** DM read receipt: when did the other participant last read this room? */
  app.get<{ Params: { room: string } }>('/rooms/:room/peer-read', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const parsed = parseRoom(room)
    if (parsed.kind !== 'dm') return { data: { last_read_at: null } }
    const peer = (parsed.participants ?? []).find((p) => p !== String(req.user!.id).toUpperCase())
    if (!peer) return { data: { last_read_at: null } }
    const row = await db('nivaro_chat_memberships').where({ user: peer, room }).first()
    return { data: { last_read_at: row?.last_read_at ?? null } }
  })

  // ── Message actions (reactions / edit / delete) ───────────────────────────

  const REACTION_EMOJI = new Set(['👍', '✅', '👀', '🎉', '❤️', '😂'])

  /** Toggle a reaction. Same fixed palette client and server. */
  app.post<{ Params: { id: string } }>('/messages/:id/reactions', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg) return reply.code(404).send({ error: 'Not found' })
    if (!(await canSeeRoom(req.user!, String(msg.room)))) return reply.code(403).send(forbidden)
    // Partner chat: a reaction in an outside room follows the send rules (read-only = none).
    const reactRefused = await outsideSendRefusal(String(msg.room), String(req.user!.id))
    if (reactRefused)
      return reply
        .code(reactRefused.statusCode)
        .send({ error: reactRefused.message, code: reactRefused.code })
    const emoji = String((req.body as { emoji?: string })?.emoji ?? '')
    if (!REACTION_EMOJI.has(emoji) && !(await customEmojiExists(emoji)))
      return reply.code(400).send({ error: 'Unknown reaction' })

    const existing = await db('nivaro_chat_reactions')
      .where({ message_id: msg.id, user: req.user!.id, emoji })
      .first()
    if (existing) {
      await db('nivaro_chat_reactions').where('id', existing.id).del()
    } else {
      await db('nivaro_chat_reactions')
        .insert({ message_id: msg.id, user: req.user!.id, emoji })
        .catch(() => {}) // UNIQUE race — the reaction exists, which is the goal
    }
    emitRoomTouch(String(msg.room))
    return { data: { toggled: emoji, on: !existing } }
  })

  /** Edit own message within the window. Mentions are NOT re-processed — an
   *  edit fixes words, it doesn't re-page people. */
  const EDIT_WINDOW_MS = 15 * 60_000
  app.patch<{ Params: { id: string } }>('/messages/:id', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg) return reply.code(404).send({ error: 'Not found' })
    if (String(msg.sender ?? '').toUpperCase() !== String(req.user!.id).toUpperCase()) {
      return reply.code(403).send({ error: 'You can only edit your own messages' })
    }
    if (msg.deleted_at) return reply.code(400).send({ error: 'Message was deleted' })
    // Partner chat: an edit in an outside room follows the send rules (read-only = no edits).
    const editRefused = await outsideSendRefusal(String(msg.room), String(req.user!.id))
    if (editRefused)
      return reply
        .code(editRefused.statusCode)
        .send({ error: editRefused.message, code: editRefused.code })
    const body = req.body as { message?: string; no_preview?: boolean }
    // Removing (or restoring) a link preview is the sender's call at any time
    // and is not an edit of the words.
    if (body.message === undefined && body.no_preview !== undefined) {
      if (await hasColumn('chat_messages', 'no_preview')) {
        await db('chat_messages').where('id', msg.id).update({ no_preview: !!body.no_preview })
      }
      emitRoomTouch(String(msg.room))
      return { data: { id: msg.id, no_preview: !!body.no_preview } }
    }
    if (Date.now() - new Date(msg.date_created).getTime() > EDIT_WINDOW_MS) {
      return reply.code(400).send({ error: 'The edit window has passed' })
    }
    const text = String(body.message ?? '').trim()
    if (!text) return reply.code(400).send({ error: 'message is required' })
    const editPatch: Record<string, unknown> = { message: text, edited_at: new Date() }
    if (await hasColumn('chat_messages', 'time_refs')) {
      const { userTimeZone } = await import('../services/user-time.js')
      const refs = parseTimeRefs(text, await userTimeZone(req.user!), new Date(msg.date_created))
      editPatch.time_refs = refs.length ? JSON.stringify(refs) : null
    }
    const edited = await changeChatMessage(Number(msg.id), 'edit', req.user!.id, async (trx) => {
      await trx('chat_messages').where('id', msg.id).update(editPatch)
      return true
    })
    if (!edited) return reply.code(400).send({ error: 'Message was deleted' })
    void dropEmbedding(Number(msg.id)).then(() =>
      indexChatMessage(Number(msg.id), String(msg.room), text)
    )
    // The send is an accountability record (accountability='activity' on
    // chat_messages) — a rewrite of that record must be too.
    void logActivity({
      action: 'chat-message-edit',
      user: req.user?.id,
      collection: 'chat_messages',
      item: String(msg.id),
      comment: `room ${String(msg.room)}`
    })
    emitPreviewChange(String(msg.room))
    return { data: { id: msg.id, message: text } }
  })

  /** Soft delete — own message, or admin. The row survives as a tombstone so
   *  the conversation's shape (and reply context) stays honest. */
  app.delete<{ Params: { id: string } }>('/messages/:id', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg) return reply.code(404).send({ error: 'Not found' })
    const own = String(msg.sender ?? '').toUpperCase() === String(req.user!.id).toUpperCase()
    if (!own && !req.isAdmin) {
      return reply.code(403).send({ error: 'You can only delete your own messages' })
    }
    // Partner chat: in a room shared with an outside organisation an admin acts as a member,
    // never by id from outside it (the compliance view is the admin's way in).
    if (
      !own &&
      String(msg.room).startsWith('ch:out-') &&
      (await outsideRoomOf(String(msg.room)).catch(() => true)) &&
      !(await canSeeRoom(req.user!, String(msg.room)))
    )
      return reply.code(403).send(forbidden)
    // a repeat delete hits a tombstone: nothing left to version
    // (changeChatMessage skips the version when the locked row is already one)
    await changeChatMessage(Number(msg.id), 'delete', req.user!.id, async (trx) => {
      await trx('chat_messages')
        .where('id', msg.id)
        .update({ message: '', attachments: null, deleted_at: new Date() })
      await trx('nivaro_chat_reactions').where({ message_id: msg.id }).del()
      return true
    })
    void dropEmbedding(Number(msg.id))
    // Admins may delete OTHER people's messages — the log records who did.
    void logActivity({
      action: 'chat-message-delete',
      user: req.user?.id,
      collection: 'chat_messages',
      item: String(msg.id),
      comment: `room ${String(msg.room)}${own ? '' : ` — sender ${String(msg.sender)}`}`
    })
    emitPreviewChange(String(msg.room))
    return { data: { deleted: true } }
  })

  // ── Search across my rooms ────────────────────────────────────────────────

  /** Message search over every room in MY sidebar (visibility enforced by
   *  construction — the room set comes from listRooms). Entity rooms outside
   *  the sidebar are not searchable; they have no enumerable room list. */
  app.get('/search', async (req, reply) => {
    const q = req.query as {
      q?: string
      sender?: string
      room?: string
      from?: string
      to?: string
      has_attachment?: string
      mentions_me?: string
      meaning?: string
    }
    const term = String(q.q ?? '').trim()
    const filtered =
      !!q.sender || !!q.room || !!q.from || !!q.to || !!q.has_attachment || !!q.mentions_me
    if (term.length < 2 && !filtered) return { data: [] }
    let rooms = (await listRooms(req.user!)).map((r) => r.room)
    if (q.room) rooms = rooms.includes(q.room) ? [q.room] : []
    if (rooms.length === 0) return { data: [] }
    const cols = await chatColumns()
    const me = String(req.user!.id).toUpperCase()
    const hideOps = await opsOnlyHider(!!req.isAdmin)
    const rows = await hideOps(db('chat_messages'))
      .whereIn('room', rooms.slice(0, 200))
      .whereNull('deleted_at')
      .modify((qb) => {
        if (term.length >= 2) {
          const like = `%${term.replace(/[\\%_[]/g, (m) => `\\${m}`)}%`
          qb.whereRaw(`message ${likeCi(db)} ? ${likeEscape(db)}`, [like])
        }
        if (q.sender)
          qb.whereRaw(`UPPER(${castText(db, 'sender', 36)}) = ?`, [String(q.sender).toUpperCase()])
        if (q.from) {
          const d = new Date(q.from)
          if (!Number.isNaN(d.getTime())) qb.where('date_created', '>=', d)
        }
        if (q.to) {
          const d = new Date(q.to)
          if (!Number.isNaN(d.getTime())) qb.where('date_created', '<=', d)
        }
        if (q.has_attachment === '1') qb.whereNotNull('attachments').whereNot('attachments', '[]')
        if (q.mentions_me === '1') {
          qb.andWhere((w) => {
            if (cols.has('mentions')) w.where('mentions', likeOp(db), `%${me}%`)
            w.orWhere('message', likeOp(db), '%@channel%').orWhere('message', likeOp(db), '%@here%')
          })
        }
      })
      .orderBy('id', 'desc')
      .limit(80)
      .select(
        'id',
        'room',
        'sender',
        'sender_name',
        'message',
        'date_created',
        ...(cols.has('parent_id') ? ['parent_id'] : [])
      )
    const exact: Array<Record<string, unknown>> = (rows as Array<Record<string, unknown>>).map(
      (r) => ({ ...r, match: 'exact' })
    )

    // By meaning (#2354): after the exact matches, messages that say the same
    // thing in other words. `rooms` is already the asker's own visible set.
    // Only for a plain text query — a sender/date/attachment filter narrows by
    // fact, and meaning hits would not honour it.
    const plain = !q.sender && !q.from && !q.to && !q.has_attachment && !q.mentions_me
    // Which matcher answered the meaning step: 'words' = the local hash embedding (no embed model
    // configured — Settings → AI Features → Model per feature), which only finds shared words.
    let meaning: 'model' | 'words' | null = null
    if (term.length >= 3 && plain && q.meaning !== '0') {
      const provider = await embeddingProvider().catch(() => null)
      meaning = provider && provider.provider !== 'local' ? 'model' : 'words'
      try {
        const hits = await searchByMeaning(term, rooms, {
          limit: 20,
          exclude: new Set(exact.map((r) => Number(r.id)))
        })
        if (hits.length) {
          const ids = hits.map((h) => h.id)
          const found = (await db('chat_messages')
            .whereIn('id', ids)
            .whereIn('room', rooms.slice(0, 200))
            .whereNull('deleted_at')
            .select(
              'id',
              'room',
              'sender',
              'sender_name',
              'message',
              'date_created',
              ...(cols.has('parent_id') ? ['parent_id'] : [])
            )) as Array<Record<string, unknown>>
          const byId = new Map(found.map((r) => [Number(r.id), r]))
          for (const h of hits) {
            const r = byId.get(h.id)
            if (r) exact.push({ ...r, match: 'meaning', score: Math.round(h.score * 100) / 100 })
          }
        }
      } catch (err) {
        app.log.warn({ err }, 'chat meaning search failed')
      }
    }
    return reply.send({ data: exact, meta: { meaning } })
  })

  // ── Slash commands (#2338) ────────────────────────────────────────────────

  /** Extension-registered commands for the composer's `/` list. */
  app.get('/commands', async () => {
    const { listChatCommands } = await import('../services/chat-commands.js')
    return { data: await listChatCommands() }
  })

  /** Run an extension command AS the caller, in a room they can see. */
  app.post<{ Params: { name: string } }>('/commands/:name/run', async (req, reply) => {
    const b = req.body as { room?: string; args?: string }
    const room = String(b.room ?? '')
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const { runChatCommand } = await import('../services/chat-commands.js')
    let out: Awaited<ReturnType<typeof runChatCommand>>
    try {
      out = await runChatCommand(req.params.name, String(b.args ?? ''), {
        userId: String(req.user!.id),
        room
      })
    } catch (err) {
      app.log.warn({ err, command: req.params.name }, 'chat command failed')
      return reply.code(502).send({ error: 'That command failed' })
    }
    if (!out) return reply.code(404).send({ error: 'Unknown command' })
    let posted: number | null = null
    if (out.post) {
      try {
        const via = mcpAppLabel(req)
        const row = await postChatMessage(
          app,
          {
            user: req.user!,
            isAdmin: !!req.isAdmin,
            masqueradeAdminId: req.masqueradeAdminId ?? null,
            viaApp: via?.name ?? null,
            viaRef: via?.ref ?? null
          },
          { room, message: out.post }
        )
        posted = row.id
      } catch (err) {
        if (err instanceof ChatSendError)
          return reply.code(err.statusCode).send({ error: err.message, code: err.code })
        throw err
      }
    }
    return { data: { posted_message_id: posted, reply: out.reply ?? null } }
  })

  // ── Message actions (#2763) ───────────────────────────────────────────────

  /** Extension items for a message's ⋯ menu in a room the caller can see. */
  app.get('/message-actions', async (req, reply) => {
    const room = String((req.query as { room?: string }).room ?? '')
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const { listChatMessageActions } = await import('../services/chat-message-actions.js')
    return { data: await listChatMessageActions(room) }
  })

  /** Run one AS the caller; text it returns is posted through the normal send path. */
  app.post<{ Params: { id: string } }>('/messages/:id/actions', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg || msg.deleted_at) return reply.code(404).send({ error: 'Not found' })
    const room = String(msg.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const key = String((req.body as { action?: string } | null)?.action ?? '')
    const { runChatMessageAction } = await import('../services/chat-message-actions.js')
    let out: Awaited<ReturnType<typeof runChatMessageAction>>
    try {
      out = await runChatMessageAction(
        key,
        {
          id: Number(msg.id),
          room,
          message: String(msg.message ?? ''),
          sender: msg.sender ? String(msg.sender) : null,
          sender_name: msg.sender_name ?? null,
          parent_id: msg.parent_id ?? null,
          attachments: parseAttachments(msg.attachments),
          date_created: new Date(msg.date_created).toISOString()
        },
        String(req.user!.id)
      )
    } catch (err) {
      app.log.warn({ err, action: key }, 'chat message action failed')
      return reply.code(502).send({ error: 'That action failed' })
    }
    if (!out) return reply.code(404).send({ error: 'Unknown action' })
    let posted: number | null = null
    if (out.post) {
      try {
        const row = await postChatMessage(
          app,
          {
            user: req.user!,
            isAdmin: !!req.isAdmin,
            masqueradeAdminId: req.masqueradeAdminId ?? null
          },
          {
            room,
            message: out.post,
            parentId: out.in_thread ? Number(msg.parent_id ?? msg.id) : null
          }
        )
        posted = row.id
      } catch (err) {
        if (err instanceof ChatSendError)
          return reply.code(err.statusCode).send({ error: err.message, code: err.code })
        throw err
      }
    }
    void logActivity({
      action: 'chat-message-action',
      user: req.user!.id,
      collection: 'chat_messages',
      item: String(msg.id),
      comment: key.slice(0, 120),
      req
    })
    return {
      data: { posted_message_id: posted, reply: out.reply ?? null, open_url: out.open_url ?? null }
    }
  })

  // ── Polls (#2337) ─────────────────────────────────────────────────────────

  /** Post a poll into a room. The question is the message; options + votes
   *  live in nivaro_chat_polls / nivaro_chat_poll_votes. */
  app.post('/polls', async (req, reply) => {
    const b = req.body as {
      room?: string
      question?: string
      options?: unknown
      multiple?: boolean
      anonymous?: boolean
      closes_at?: string | null
      parent_id?: number | null
    }
    if (!(await canSeeRoom(req.user!, String(b.room ?? '')))) return reply.code(403).send(forbidden)
    if (await outsideRoomOf(String(b.room ?? '')).catch(() => true))
      return reply.code(409).send(outsideBody('OUTSIDE_ROOM_LOCKED'))
    const via = mcpAppLabel(req)
    try {
      const out = await createPoll(
        app,
        {
          user: req.user!,
          isAdmin: !!req.isAdmin,
          masqueradeAdminId: req.masqueradeAdminId ?? null,
          viaApp: via?.name ?? null,
          viaRef: via?.ref ?? null
        },
        {
          room: String(b.room ?? ''),
          question: String(b.question ?? ''),
          options: b.options,
          multiple: !!b.multiple,
          anonymous: !!b.anonymous,
          closesAt: b.closes_at ?? null,
          parentId: b.parent_id ?? null
        }
      )
      return reply.code(201).send({ data: out })
    } catch (err) {
      if (err instanceof ChatSendError)
        return reply.code(err.statusCode).send({ error: err.message, code: err.code })
      throw err
    }
  })

  /** Vote (or change a vote). `options` = the chosen option indexes; an empty
   *  list withdraws the vote. */
  app.post<{ Params: { id: string } }>('/polls/:id/vote', async (req, reply) => {
    const out = await castVote(
      app,
      req.user!,
      Number(req.params.id),
      (req.body as { options?: unknown })?.options
    )
    if (!out.ok) return reply.code(out.status).send({ error: out.error })
    return { data: { voted: true } }
  })

  /** Close a poll now — its author, or an administrator. */
  app.post<{ Params: { id: string } }>('/polls/:id/close', async (req, reply) => {
    const p = await db('nivaro_chat_polls')
      .where('id', Number(req.params.id))
      .first()
      .catch(() => null)
    if (!p) return reply.code(404).send({ error: 'Not found' })
    if (!(await canSeeRoom(req.user!, String(p.room)))) return reply.code(403).send(forbidden)
    const own = String(p.created_by ?? '').toUpperCase() === String(req.user!.id).toUpperCase()
    if (!own && !req.isAdmin)
      return reply
        .code(403)
        .send({ error: 'Only the poll author or an administrator can close it' })
    const closed = await closePoll(app, Number(p.id))
    return { data: { closed } }
  })

  /**
   * Every message that names me (#943): explicit @mentions (stored ids) plus
   * @channel / @here in rooms I belong to. Unread first.
   */
  app.get('/mentions', async (req) => {
    const rooms = await listRooms(req.user!)
    if (rooms.length === 0) return { data: [] }
    const cols = await chatColumns()
    const me = String(req.user!.id).toUpperCase()
    const hideOps = await opsOnlyHider(!!req.isAdmin)
    const rows = (await hideOps(db('chat_messages'))
      .whereIn('room', rooms.map((r) => r.room).slice(0, 300))
      .whereNull('deleted_at')
      .whereRaw(`(sender IS NULL OR UPPER(${castText(db, 'sender', 36)}) <> ?)`, [me])
      .andWhere((w) => {
        if (cols.has('mentions')) w.where('mentions', likeOp(db), `%${me}%`)
        w.orWhere('message', likeOp(db), '%@channel%').orWhere('message', likeOp(db), '%@here%')
      })
      .orderBy('id', 'desc')
      .limit(100)
      .select(
        'id',
        'room',
        'sender',
        'sender_name',
        'message',
        'date_created',
        ...(cols.has('parent_id') ? ['parent_id'] : [])
      )) as Array<Record<string, unknown>>
    const marks = new Map(
      (
        (await db('nivaro_chat_memberships')
          .where('user', req.user!.id)
          .select('room', 'last_read_at')) as Array<{ room: string; last_read_at: Date | null }>
      ).map((m) => [m.room, m.last_read_at])
    )
    const labels = new Map(rooms.map((r) => [r.room, r.label]))
    const data: Array<Record<string, unknown> & { unread: boolean }> = rows.map((r) => {
      const read = marks.get(String(r.room))
      return {
        ...r,
        room_label: labels.get(String(r.room)) ?? null,
        unread: !read || new Date(String(r.date_created)) > new Date(read)
      }
    })
    data.sort((a, b) => Number(b.unread) - Number(a.unread) || Number(b.id) - Number(a.id))
    return { data }
  })

  /** Files and links shared in a room (#944), newest first. */
  app.get<{ Params: { room: string } }>('/rooms/:room/shared', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const rows = (await db('chat_messages')
      .where({ room })
      .whereNull('deleted_at')
      .andWhere((w) =>
        w
          .where((a) => a.whereNotNull('attachments').whereNot('attachments', '[]'))
          .orWhere('message', likeOp(db), '%http%')
          .orWhere('message', likeOp(db), '%/collections/%')
      )
      .orderBy('id', 'desc')
      .limit(300)
      .select('id', 'sender_name', 'message', 'attachments', 'date_created')) as Array<
      Record<string, unknown>
    >
    const files: Array<Record<string, unknown>> = []
    const links: Array<Record<string, unknown>> = []
    const URL_RE = /\bhttps?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/gi
    for (const r of rows) {
      for (const f of parseAttachments(r.attachments))
        files.push({
          file_id: f,
          message_id: r.id,
          sender_name: r.sender_name,
          date_created: r.date_created
        })
      for (const m of String(r.message ?? '').matchAll(URL_RE))
        links.push({
          url: m[0],
          message_id: r.id,
          sender_name: r.sender_name,
          date_created: r.date_created
        })
    }
    const fileIds = [...new Set(files.map((f) => String(f.file_id)))].slice(0, 200)
    const meta = new Map<string, Record<string, unknown>>()
    if (fileIds.length) {
      const fr = (await db('nivaro_files')
        .whereIn('id', fileIds)
        .select('id', 'filename_download', 'title', 'type', 'filesize')
        .catch(() => [])) as Array<Record<string, unknown>>
      for (const f of fr) meta.set(String(f.id).toLowerCase(), f)
    }
    return {
      data: {
        files: files.slice(0, 200).map((f) => {
          const m = meta.get(String(f.file_id).toLowerCase())
          return {
            ...f,
            name: m ? String(m.title || m.filename_download || 'File') : 'File',
            type: m?.type ?? null,
            size: m?.filesize != null ? Number(m.filesize) : null
          }
        }),
        links: links.slice(0, 200)
      }
    }
  })

  // ── Pinned messages ───────────────────────────────────────────────────────

  /** Toggle a pin. Any room member may pin/unpin — a pin is shared context,
   *  not a moderation act. */
  app.post<{ Params: { id: string } }>('/messages/:id/pin', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg || msg.deleted_at) return reply.code(404).send({ error: 'Not found' })
    if (!(await canSeeRoom(req.user!, String(msg.room)))) return reply.code(403).send(forbidden)
    const existing = await db('nivaro_chat_pins')
      .where({ room: String(msg.room), message_id: msg.id })
      .first()
    if (existing) {
      await db('nivaro_chat_pins').where('id', existing.id).del()
    } else {
      await db('nivaro_chat_pins')
        .insert({ room: String(msg.room), message_id: msg.id, pinned_by: req.user!.id })
        .catch(() => {})
    }
    emitRoomTouch(String(msg.room))
    return { data: { pinned: !existing } }
  })

  app.get<{ Params: { room: string } }>('/rooms/:room/pins', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const hideOps = await opsOnlyHider(!!req.isAdmin)
    const rows = await hideOps(
      db('nivaro_chat_pins as p').join('chat_messages as m', 'm.id', 'p.message_id'),
      'm.ops_only'
    )
      .where('p.room', room)
      .whereNull('m.deleted_at')
      .orderBy('p.id', 'desc')
      .limit(20)
      .select('p.id as pin_id', 'm.id', 'm.sender_name', 'm.message', 'm.date_created')
    return reply.send({ data: rows })
  })

  // ── Group DMs ─────────────────────────────────────────────────────────────

  /** Ad-hoc multi-person conversation: a private channel flagged is_direct,
   *  rendered like a DM (member names as the title). */
  // Saved messages (#148): personal cross-room bookmarks.
  app.post<{ Params: { id: string } }>('/messages/:id/save', async (req, reply) => {
    const mid = Number(req.params.id)
    const msg = (await loadVisibleMessage(mid, !!req.isAdmin)) as
      | { id: number; room: string }
      | undefined
    if (!msg) return reply.code(404).send({ error: 'Message not found' })
    if (!(await canSeeRoom(req.user!, msg.room))) return reply.code(403).send(forbidden)
    const existing = await db('nivaro_chat_saved')
      .where({ user: req.user!.id, message_id: mid })
      .first('id')
    if (existing) {
      await db('nivaro_chat_saved').where({ id: existing.id }).del()
      return reply.send({ data: { saved: false } })
    }
    await db('nivaro_chat_saved')
      .insert({ user: req.user!.id, message_id: mid, room: msg.room, created_at: new Date() })
      .catch(() => {})
    return reply.send({ data: { saved: true } })
  })
  app.get('/saved', async (req, reply) => {
    const hideOps = await opsOnlyHider(!!req.isAdmin)
    const rows = (await hideOps(
      db('nivaro_chat_saved as s').join('chat_messages as m', 's.message_id', 'm.id'),
      'm.ops_only'
    )
      .where('s.user', req.user!.id)
      .orderBy('s.id', 'desc')
      .limit(100)
      .select(
        's.id as saved_id',
        'm.id',
        'm.room',
        'm.message',
        'm.sender_name',
        'm.date_created'
      )) as Array<Record<string, unknown>>
    // Visibility can change after saving — re-check per room (cheap cache).
    const out: typeof rows = []
    const seen = new Map<string, boolean>()
    for (const r of rows) {
      const room = String(r.room)
      if (!seen.has(room)) seen.set(room, await canSeeRoom(req.user!, room))
      if (seen.get(room)) out.push(r)
    }
    return reply.send({ data: out })
  })

  // Group-chat seen-by (#147): members' read watermarks for a room — the
  // client derives "seen by N" per message from them.
  app.get<{ Params: { room: string } }>('/rooms/:room/read-marks', async (req, reply) => {
    const room = req.params.room
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const marks = (await db('nivaro_chat_memberships as ms')
      .join('nivaro_users as u', 'ms.user', 'u.id')
      .where('ms.room', room)
      .whereNotNull('ms.last_read_at')
      .select('ms.user', 'ms.last_read_at', 'u.first_name', 'u.last_name')) as Array<
      Record<string, unknown>
    >
    return reply.send({
      data: marks.map((m) => ({
        user: m.user,
        last_read_at: m.last_read_at,
        name: [m.first_name, m.last_name].filter(Boolean).join(' ')
      }))
    })
  })

  // Chat mentions on records (#132): messages naming this record's token in
  // rooms the VIEWER can see — beyond its own entity room.
  app.get<{ Params: { collection: string; item: string } }>(
    '/record-mentions/:collection/:item',
    async (req, reply) => {
      const { collection, item } = req.params
      const { recordMentionMessages } = await import('../services/record-chat-mentions.js')
      const rows = await recordMentionMessages(req.user!, collection, item)
      if (rows === null) return reply.code(404).send({ error: 'Not found' })
      return reply.send({ data: rows })
    }
  )

  // Room catch-up (#346): AI summary of what happened since your watermark.
  app.post<{ Body: { room?: string; since?: string; until?: string; thread?: number } }>(
    '/rooms/summary',
    async (req, reply) => {
      const room = String(req.body?.room ?? '')
      if (!room || !(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
      const thread = req.body?.thread ? Number(req.body.thread) : null
      let since: Date
      if (req.body?.since) {
        since = new Date(req.body.since)
        if (Number.isNaN(since.getTime())) return reply.code(400).send({ error: 'Invalid date' })
      } else if (thread) {
        since = new Date(0)
      } else {
        const membership = (await db('nivaro_chat_memberships')
          .where({ user: req.user!.id, room })
          .first('last_read_at')) as { last_read_at?: Date | null } | undefined
        since = membership?.last_read_at ?? new Date(Date.now() - 7 * 86400e3)
      }
      const until = req.body?.until ? new Date(req.body.until) : null
      const hasThreads = await hasColumn('chat_messages', 'parent_id')
      const hideOps = await opsOnlyHider(!!req.isAdmin)
      const msgs = (await hideOps(db('chat_messages').where({ room }))
        .where('date_created', '>', since)
        .modify((qb) => {
          if (until && !Number.isNaN(until.getTime())) qb.where('date_created', '<=', until)
          if (thread && hasThreads)
            qb.andWhere((w) => w.where('parent_id', thread).orWhere('id', thread))
        })
        .whereNull('deleted_at')
        .orderBy('id', 'asc')
        .limit(thread ? 200 : 160)
        .select('sender_name', 'message', 'date_created')) as Array<Record<string, unknown>>
      if (msgs.length < (thread ? 2 : 5)) {
        return reply.send({ data: { summary: null, count: msgs.length } })
      }
      const { getAiClient, getAiModelSettings } = await import('../services/ai-client.js')
      const aiClient = await getAiClient()
      if (!aiClient) return reply.code(503).send({ error: 'AI is not configured' })
      // Every other AI invocation is attributed — this one was the odd one out.
      void logActivity({ action: 'ai-room-summary', user: req.user!.id, comment: room, req })
      const { model } = await getAiModelSettings()
      const transcript = msgs
        .map((m) => `${String(m.sender_name ?? 'Someone')}: ${String(m.message).slice(0, 300)}`)
        .join('\n')
        .slice(0, 14000)
      try {
        const resp = await aiClient.messages.create({
          model,
          max_tokens: 350,
          system:
            'Summarize a chat room\u2019s recent messages for someone catching up: 2-4 sentences, decisions and open questions first, names attached. No preamble.',
          messages: [{ role: 'user', content: transcript }]
        })
        const text = resp.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join('')
          .trim()
        return reply.send({ data: { summary: text, count: msgs.length } })
      } catch (err) {
        return reply
          .code(502)
          .send({ error: err instanceof Error ? err.message.slice(0, 200) : 'AI call failed' })
      }
    }
  )

  app.post('/group-dm', async (req, reply) => {
    const b = req.body as { user_ids?: string[]; name?: string }
    const userIds = [...new Set((b.user_ids ?? []).map(String).filter(Boolean))].filter(
      (u) => u.toUpperCase() !== String(req.user!.id).toUpperCase()
    )
    if (userIds.length < 1) return reply.code(400).send({ error: 'Pick at least one person' })
    if (userIds.length > 20) return reply.code(400).send({ error: 'Too many people for a group' })
    // Partner chat: people from an outside organisation are never in an internal group.
    const partnerRefused = await outsideMemberRefusal('', userIds)
    if (partnerRefused)
      return reply.code(outsideStatus(partnerRefused.code)).send(outsideBody(partnerRefused.code))

    const users = (await db('nivaro_users')
      .whereIn('id', userIds)
      .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
    if (users.length !== userIds.length) {
      return reply.code(400).send({ error: 'One of those users does not exist' })
    }
    const firstNames = [
      String(req.user?.first_name ?? '').trim() || 'Me',
      ...users.map((u) => String(u.first_name ?? '').trim() || String(u.email ?? '').split('@')[0])
    ]
    const name = String(b.name ?? '').trim() || firstNames.slice(0, 4).join(', ')
    const key = `grp-${Math.random().toString(16).slice(2, 10)}`

    await db('nivaro_chat_channels').insert({
      key,
      name: name.slice(0, 100),
      visibility: 'private',
      is_direct: true,
      created_by: req.user?.id ?? null
    })
    clearChatCaches()
    const room = `ch:${key}`
    await upsertMembership(String(req.user!.id), room, {})
    for (const u of userIds) await upsertMembership(u, room, {})
    void logActivity({
      action: 'chat-group-create',
      user: req.user?.id ?? null,
      collection: 'nivaro_chat_channels',
      item: key,
      comment: `${userIds.length + 1} members`
    })
    return reply.code(201).send({ data: { room, name } })
  })

  // ── Client config ─────────────────────────────────────────────────────────

  /** What the composer needs to know about this instance's chat. */
  app.get('/config', async () => {
    const name = await chatBotName()
    return {
      data: {
        bot_name: name,
        bot_user_id: name ? await botUserId().catch(() => null) : null
      }
    }
  })

  /** Stop the assistant's streaming answer (#1810) — only the person who asked. */
  app.post<{ Params: { id: string } }>('/bot/streams/:id/stop', async (req, reply) => {
    const { stopBotStream } = await import('../services/chat-bot-stream.js')
    const r = await stopBotStream(app, req.params.id, String(req.user!.id))
    if (r === 'forbidden')
      return reply.code(403).send({ error: 'Only the person who asked can stop this answer' })
    if (r === 'gone') return reply.code(404).send({ error: 'That answer is no longer running' })
    return { data: { status: r } }
  })

  // ── Channels ──────────────────────────────────────────────────────────────

  app.post('/channels', async (req, reply) => {
    const b = req.body as {
      key?: string
      name?: string
      topic?: string
      visibility?: ChatChannel['visibility']
      role?: string | null
      icon?: string | null
      color?: string | null
      announce?: boolean
      description?: string | null
      links?: unknown
      welcome_note?: string | null
      default_roles?: unknown
    }
    const name = String(b.name ?? '').trim()
    if (!name) return reply.code(400).send({ error: 'name is required' })
    const look = channelLookPatch(b as Record<string, unknown>)
    if ('error' in look) return reply.code(400).send({ error: look.error })
    // A database behind migration 369 has no look columns — create without them.
    const lookCols = (await hasColumn('nivaro_chat_channels', 'icon')) ? look.patch : {}
    const key =
      String(b.key ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || slugify(name)
    if (!key) return reply.code(400).send({ error: 'A channel key could not be derived' })
    // `out-<12 hex>` keys belong to rooms shared with outside organisations (partner chat).
    if (OUTSIDE_CHANNEL_KEY_RE.test(key))
      return reply.code(409).send({ error: `The channel key "${key}" is reserved` })
    if (await channelByKey(key)) {
      return reply.code(409).send({ error: `A channel named "${key}" already exists` })
    }
    const visibility: ChatChannel['visibility'] =
      b.visibility === 'role' || b.visibility === 'private' ? b.visibility : 'open'
    if (visibility === 'role' && !b.role) {
      return reply.code(400).send({ error: 'A role-scoped channel needs a role' })
    }
    // Special permission `core.chat.create_public_channel` (every role on day one): an open or
    // role-wide channel needs it; a private one needs nothing.
    if (visibility !== 'private' && !req.isAdmin) {
      if (!(await hasPermission(req.user, CHAT_CREATE_PUBLIC_CHANNEL, req))) {
        return reply.code(403).send({
          error: 'You can create private channels only — ask an administrator for a public one',
          code: 'PERMISSION_REQUIRED'
        })
      }
    }

    const extras = await channelExtrasPatch(b as Record<string, unknown>, !!req.isAdmin)
    if ('error' in extras) return reply.code(400).send({ error: extras.error })
    await db('nivaro_chat_channels').insert({
      key,
      name,
      topic: b.topic ?? null,
      visibility,
      role: visibility === 'role' ? b.role : null,
      created_by: req.user?.id ?? null,
      ...lookCols,
      ...extras.patch
    })
    clearChatCaches()
    // The creator is a member — otherwise a private channel would be invisible
    // to the person who just made it.
    await upsertMembership(String(req.user!.id), `ch:${key}`, {})
    // Default roles (#960): everyone already in them joins now, in the background.
    if (extras.patch.default_roles) {
      const created = await channelByKey(key)
      void backfillDefaultRolesSoon(created?.default_roles ?? [], 'channel created')
    }
    await logActivity({
      action: 'chat-channel-create',
      user: req.user?.id,
      collection: 'nivaro_chat_channels',
      item: key,
      req
    })
    return reply.code(201).send({ data: await channelByKey(key) })
  })

  app.patch<{ Params: { id: string } }>('/channels/:id', async (req, reply) => {
    if (String(req.params.id) === String(GENERAL_CHANNEL_ID)) {
      // General has no owner — admins dress it.
      if (!req.isAdmin) return reply.code(403).send({ error: 'Only an admin can change General' })
      const result = generalSettingsPatch(req.body as Record<string, unknown>)
      if ('error' in result) return reply.code(400).send({ error: result.error })
      const changed = Object.keys(result.patch)
      const data = changed.length ? await saveGeneralSettings(result.patch) : await generalChannel()
      // Everyone already in the listed roles joins now, in the background (#960).
      if ('default_roles' in result.patch)
        void backfillDefaultRolesSoon(data.default_roles ?? [], 'general default roles saved')
      await logActivity({
        action: 'chat-channel-update',
        user: req.user?.id,
        collection: 'nivaro_chat_channels',
        item: GENERAL_AUDIT_ITEM,
        comment: changed.length
          ? `changed ${changed.map((k) => k.replace(/_/g, ' ')).join(', ')}`
          : undefined,
        req
      })
      return { data }
    }
    const row = await findChannelRow(req.params.id)
    if (!row) return reply.code(404).send({ error: 'Not found' })
    // Creator or admin — the same mutation posture queues use.
    if (!req.isAdmin && String(row.created_by ?? '') !== String(req.user?.id)) {
      return reply.code(403).send({ error: 'Only the channel owner or an admin can change it' })
    }
    const b = req.body as Record<string, unknown>
    // Partner chat: a room shared with an outside organisation is changed only by its members,
    // and only its name, topic and look — who sees it is fixed.
    const outsideHere = await outsideGate(`ch:${row.key}`, req)
    if (outsideHere === 'hidden') return reply.code(403).send(forbidden)
    if (outsideHere && Object.keys(b).some((k) => !OUTSIDE_PATCHABLE.has(k)))
      return reply.code(409).send(outsideBody('OUTSIDE_ROOM_LOCKED'))
    const patch: Record<string, unknown> = {}
    for (const f of ['name', 'topic', 'visibility', 'role']) {
      if (b[f] !== undefined) patch[f] = b[f]
    }
    if (b.is_archived !== undefined) {
      patch.is_archived = !!b.is_archived
      // Reopening restarts the idle clock and clears any pending suggestion (#2485).
      if (
        !b.is_archived &&
        row.is_archived &&
        (await hasColumn('nivaro_chat_channels', 'archive_kept_at'))
      ) {
        patch.archive_kept_at = new Date()
        patch.archive_suggested_at = null
      }
      if (b.is_archived && (await hasColumn('nivaro_chat_channels', 'archive_suggested_at')))
        patch.archive_suggested_at = null
    }
    if (b.icon !== undefined || b.color !== undefined) {
      const look = channelLookPatch(b)
      if ('error' in look) return reply.code(400).send({ error: look.error })
      if (await hasColumn('nivaro_chat_channels', 'icon')) Object.assign(patch, look.patch)
    }
    const extras = await channelExtrasPatch(b, !!req.isAdmin)
    if ('error' in extras) return reply.code(400).send({ error: extras.error })
    Object.assign(patch, extras.patch)
    if (patch.visibility === 'role' && !(patch.role ?? row.role)) {
      return reply.code(400).send({ error: 'A role-scoped channel needs a role' })
    }
    // Widening who can see a channel (private → open/role, role → open, or a role channel
    // moved to another role) is making a public one: `core.chat.create_public_channel`.
    if (
      !req.isAdmin &&
      channelPatchWidens(row, patch) &&
      !(await hasPermission(req.user, CHAT_CREATE_PUBLIC_CHANNEL, req))
    ) {
      return reply.code(403).send({
        error: 'You cannot open this channel to everyone — ask an administrator',
        code: 'PERMISSION_REQUIRED'
      })
    }
    if (patch.visibility && patch.visibility !== 'role') patch.role = null
    if (
      await patchOpensOpsRoom(`ch:${row.key}`, {
        visibility: patch.visibility,
        role: patch.visibility === 'role' || patch.role ? (patch.role ?? row.role) : undefined
      })
    )
      return reply.code(403).send({
        error:
          'This channel holds the assistant’s operations posts — it can only be open to administrators.',
        code: OPS_ONLY_CODE
      })
    if (Object.keys(patch).length > 0) {
      await db('nivaro_chat_channels').where('id', row.id).update(patch)
      clearChatCaches()
      if (outsideHere) void announceOutsideChat(`ch:${row.key}`, 'rooms')
    }
    await logActivity({
      action: 'chat-channel-update',
      user: req.user?.id,
      collection: 'nivaro_chat_channels',
      item: String(row.key),
      comment: Object.keys(patch).length
        ? `changed ${Object.keys(patch)
            .map((k) => (k === 'is_archived' ? 'archived' : k.replace(/_/g, ' ')))
            .join(', ')}`
        : undefined,
      req
    })
    const saved = await channelByKey(String(row.key))
    // Default roles saved, or the channel reopened (#960): everyone already in its default
    // roles joins now, in the background. A person who left it before stays out.
    if ('default_roles' in patch || (patch.is_archived === false && row.is_archived))
      void backfillDefaultRolesSoon(saved?.default_roles ?? [], 'channel default roles saved')
    return { data: saved }
  })

  /** Members of a private channel, so an owner can see who is in it. */
  app.get<{ Params: { id: string } }>('/channels/:id/members', async (req, reply) => {
    const row = await channelTarget(req.params.id)
    if (!row) return reply.code(404).send({ error: 'Not found' })
    if (!(await canSeeRoom(req.user!, row.room))) return reply.code(403).send(forbidden)
    // #3082: paging params switch to the paged shape; without them the old full list.
    if (wantsPaging(req.query as Record<string, unknown>)) {
      const qs = req.query as Record<string, unknown>
      const page = await pageRoomMembers(row.room, {
        q: typeof qs.q === 'string' ? qs.q : '',
        limit: parseLimit(qs.limit),
        offset: parseOffset(qs.offset)
      })
      const pageMarks = await partnerMarks(page.rows.map((r) => r.user))
      return {
        data: page.rows.map((r) => ({
          ...r,
          partner: pageMarks.get(String(r.user).toUpperCase()) ?? null
        })),
        total: page.total,
        has_more: page.has_more
      }
    }
    const rows = (await db('nivaro_chat_memberships as m')
      .leftJoin('nivaro_users as u', 'u.id', 'm.user')
      .where('m.room', row.room)
      .select('m.user', 'u.first_name', 'u.last_name', 'u.email', 'm.joined_at')) as Array<
      Record<string, unknown>
    >
    const marks = await partnerMarks(rows.map((r) => String(r.user)))
    return {
      data: rows.map((r) => ({ ...r, partner: marks.get(String(r.user).toUpperCase()) ?? null }))
    }
  })

  /** Add someone to a private channel (owner/admin only). */
  app.post<{ Params: { id: string } }>('/channels/:id/members', async (req, reply) => {
    const row = await channelTarget(req.params.id)
    if (!row) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && String(row.created_by ?? '') !== String(req.user?.id)) {
      return reply.code(403).send({ error: 'Only the channel owner or an admin can add members' })
    }
    const b = req.body as { user_id?: string }
    if (!b.user_id) return reply.code(400).send({ error: 'user_id is required' })
    if (!isUuidLike(b.user_id)) return reply.code(400).send({ error: 'user_id is not a user id' })
    if ((await nonAdminsFor(row.room, [String(b.user_id)])).length)
      return reply.code(403).send({ error: OPS_ONLY_MESSAGE, code: OPS_ONLY_CODE })
    const outsideAdd = await outsideAddRefusal(row.room, [String(b.user_id)], req)
    if (outsideAdd) return reply.code(outsideAdd.status).send(outsideAdd.body)
    await upsertMembership(String(b.user_id), row.room, {})
    await noteTeamStaff(row.room, [String(b.user_id)], true, req)
    void announceOutsideChat(row.room, 'rooms')
    void logActivity({
      action: 'chat-channel-member-add',
      user: req.user?.id ?? null,
      collection: 'nivaro_chat_channels',
      item: row.auditItem,
      comment: `${b.user_id} added to #${row.key}`
    })
    return reply.code(201).send({ data: { room: row.room, user: b.user_id } })
  })

  app.delete<{ Params: { id: string; userId: string } }>(
    '/channels/:id/members/:userId',
    async (req, reply) => {
      const row = await channelTarget(req.params.id)
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const self = String(req.params.userId) === String(req.user?.id)
      if (!self && !req.isAdmin && String(row.created_by ?? '') !== String(req.user?.id)) {
        return reply
          .code(403)
          .send({ error: 'Only the channel owner or an admin can remove members' })
      }
      // Partner chat: only members change an outside room's people; the organisation's own
      // people stay in its team rooms (the membership sync puts them back anyway).
      const outsideRm = self ? null : await outsideGate(row.room, req)
      if (outsideRm === 'hidden') return reply.code(403).send(forbidden)
      if (outsideRm) {
        const isPartner = (await partnerIdsAmong([String(req.params.userId)])).length > 0
        if (
          outsideRm.kind === 'outside_dm' ||
          (isPartner && (outsideRm.kind === 'outside_team' || outsideRm.kind === 'org_team'))
        )
          return reply.code(409).send(outsideBody('OUTSIDE_ROOM_LOCKED'))
      }
      await db('nivaro_chat_memberships').where({ user: req.params.userId, room: row.room }).del()
      if (!self) await noteTeamStaff(row.room, [String(req.params.userId)], false, req)
      void announceOutsideChat(row.room, 'rooms')
      void logActivity({
        action: 'chat-channel-member-remove',
        user: req.user?.id ?? null,
        collection: 'nivaro_chat_channels',
        item: row.auditItem,
        comment: `${req.params.userId} removed from #${row.key}`
      })
      return { data: { removed: true } }
    }
  )

  /**
   * Roles, for the role-scoped channel picker. Id + name only, and readable by
   * any authenticated user: /api/roles is admin-only, but a non-admin creating
   * a channel has to be able to name the role it is for — and role names
   * already reach every user through presence (the Online list shows them).
   */
  app.get('/roles', async () => {
    return { data: await db('nivaro_roles').select('id', 'name').orderBy('name') }
  })

  // ── Entity room registry (admin) ──────────────────────────────────────────

  app.get('/room-types', async () => {
    return { data: await db('nivaro_chat_room_types').orderBy('prefix') }
  })

  app.post('/room-types', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body as {
      prefix?: string
      collection?: string
      match_field?: string
      label?: string
    }
    const prefix = String(b.prefix ?? '').trim()
    if (!prefix || !b.collection) {
      return reply.code(400).send({ error: 'prefix and collection are required' })
    }
    if (await db('nivaro_chat_room_types').where({ prefix }).first()) {
      return reply.code(409).send({ error: `Prefix "${prefix}" is already registered` })
    }
    await db('nivaro_chat_room_types').insert({
      prefix,
      collection: b.collection,
      match_field: b.match_field || 'id',
      label: b.label ?? null
    })
    clearChatCaches()
    clearRoomTypeCache()
    void logActivity({
      action: 'chat-room-type-create',
      user: req.user?.id ?? null,
      collection: 'nivaro_chat_room_types',
      comment: `${prefix} → ${b.collection}.${b.match_field || 'id'}`
    })
    return reply
      .code(201)
      .send({ data: await db('nivaro_chat_room_types').where({ prefix }).first() })
  })

  app.patch<{ Params: { id: string } }>(
    '/room-types/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_chat_room_types').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const b = req.body as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      for (const f of ['collection', 'match_field', 'label'])
        if (b[f] !== undefined) patch[f] = b[f]
      if (b.is_active !== undefined) patch.is_active = !!b.is_active
      for (const f of ['post_activity', 'owners_follow']) {
        if (b[f] !== undefined && (await hasColumn('nivaro_chat_room_types', f))) patch[f] = !!b[f]
      }
      if (Object.keys(patch).length > 0) {
        await db('nivaro_chat_room_types').where('id', row.id).update(patch)
        clearChatCaches()
        clearRoomTypeCache()
        void logActivity({
          action: 'chat-room-type-update',
          user: req.user?.id ?? null,
          collection: 'nivaro_chat_room_types',
          item: String(row.id),
          comment: `${row.prefix}: ${Object.keys(patch).join(', ')}`
        })
      }
      return { data: await db('nivaro_chat_room_types').where('id', row.id).first() }
    }
  )

  // ── Channel extras: bulk invite (#937), audit log (#975) ──────────────────

  /** Add every member of a Team or a role to a channel, skipping people
   *  already in it and suspended/redacted accounts. Owner or admin. */
  app.post<{ Params: { id: string } }>('/channels/:id/members/bulk', async (req, reply) => {
    const row = await channelTarget(req.params.id)
    if (!row) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && String(row.created_by ?? '') !== String(req.user?.id)) {
      return reply.code(403).send({ error: 'Only the channel owner or an admin can add members' })
    }
    const b = req.body as { team_id?: string | number; role_id?: string; dry_run?: boolean }
    let candidates: string[] = []
    let source = ''
    if (b.team_id != null && b.team_id !== '') {
      // A malformed id is "not found", not a conversion error.
      const team = (await db('nivaro_user_groups')
        .where('id', b.team_id)
        .first('id', 'name')
        .catch(() => undefined)) as { id: string; name: string } | undefined
      if (!team) return reply.code(404).send({ error: 'Team not found' })
      candidates = (await db('nivaro_user_group_members')
        .where({ group_id: team.id })
        .pluck('user')) as string[]
      source = `team ${team.name}`
    } else if (b.role_id) {
      const role = (
        isUuidLike(b.role_id)
          ? await db('nivaro_roles').where('id', b.role_id).first('id', 'name')
          : undefined
      ) as { id: string; name: string } | undefined
      if (!role) return reply.code(404).send({ error: 'Role not found' })
      candidates = (await db('nivaro_users').where({ role: role.id }).pluck('id')) as string[]
      source = `role ${role.name}`
    } else {
      return reply.code(400).send({ error: 'team_id or role_id is required' })
    }
    const room = row.room
    const active = new Set(
      (
        (await db('nivaro_users')
          .whereIn('id', candidates.slice(0, 2000))
          .whereNot('status', 'suspended')
          .andWhere((q) => q.whereNull('is_redacted').orWhere('is_redacted', false))
          .pluck('id')) as string[]
      ).map((u) => String(u).toUpperCase())
    )
    const already = new Set(
      ((await db('nivaro_chat_memberships').where({ room }).pluck('user')) as string[]).map((u) =>
        String(u).toUpperCase()
      )
    )
    const toAdd = [...active].filter((u) => !already.has(u))
    const skipped = candidates.length - toAdd.length
    const refused = await nonAdminsFor(room, toAdd)
    if (refused.length)
      return reply.code(403).send({
        error: `${OPS_ONLY_MESSAGE} ${refused.length} of the people in ${source} are not administrators.`,
        code: OPS_ONLY_CODE
      })
    const outsideBulk = await outsideAddRefusal(room, toAdd, req)
    if (outsideBulk) return reply.code(outsideBulk.status).send(outsideBulk.body)
    if (b.dry_run) return { data: { would_add: toAdd.length, skipped, source } }
    for (const u of toAdd) await upsertMembership(u, room, { last_read_at: new Date() })
    await noteTeamStaff(room, toAdd, true, req)
    void announceOutsideChat(room, 'rooms')
    // One history line per person (#2784) while the batch is small; a large batch keeps the single summary line.
    if (toAdd.length > 0 && toAdd.length <= 200) {
      const actorId = req.user?.id ?? null
      void (async () => {
        for (const u of toAdd)
          await logActivity({
            action: 'chat-channel-member-add',
            user: actorId,
            collection: 'nivaro_chat_channels',
            item: row.auditItem,
            comment: `${u} added to #${row.key} from ${source}`
          }).catch(() => {})
      })()
    } else {
      void logActivity({
        action: 'chat-channel-member-add',
        user: req.user?.id ?? null,
        collection: 'nivaro_chat_channels',
        item: row.auditItem,
        comment: `${toAdd.length} added from ${source} to #${row.key}`
      })
    }
    return { data: { added: toAdd.length, skipped, source } }
  })

  /** Joins, leaves, renames and settings changes for a channel (#975). */
  app.get<{ Params: { id: string } }>('/channels/:id/audit', async (req, reply) => {
    const row = await channelTarget(req.params.id)
    if (!row) return reply.code(404).send({ error: 'Not found' })
    if (!(await canSeeRoom(req.user!, row.room))) return reply.code(403).send(forbidden)
    const rows = (await db('nivaro_activity as a')
      .leftJoin('nivaro_users as u', 'u.id', 'a.user')
      .where('a.collection', 'nivaro_chat_channels')
      .whereIn('a.item', row.general ? [row.auditItem] : [row.key, String(row.id)])
      .orderBy('a.timestamp', 'desc')
      .limit(100)
      .select(
        'a.id',
        'a.action',
        'a.comment',
        'a.timestamp',
        'a.user',
        'u.first_name',
        'u.last_name',
        'u.email'
      )) as Array<Record<string, unknown>>
    return {
      data: rows.map((r) => ({
        id: r.id,
        action: r.action,
        comment: r.comment ?? null,
        at: r.timestamp,
        user: r.user,
        user_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.email || null
      }))
    }
  })

  // ── Scheduled send (#939) ─────────────────────────────────────────────────

  app.get('/scheduled', async (req) => {
    if (!(await hasTable('nivaro_chat_scheduled'))) return { data: [] }
    const rows = (await db('nivaro_chat_scheduled')
      .where({ user: req.user!.id })
      .whereIn('status', ['pending', 'failed'])
      .orderBy('send_at', 'asc')
      .limit(100)) as Array<Record<string, unknown>>
    return {
      data: rows.map((r) => ({ ...r, attachments: parseAttachments(r.attachments) }))
    }
  })

  app.post('/scheduled', async (req, reply) => {
    if (!(await hasTable('nivaro_chat_scheduled')))
      return reply.code(503).send({ error: 'Scheduled messages need migration 370' })
    const b = req.body as {
      room?: string
      message?: string
      attachments?: string[]
      parent_id?: number | null
      send_at?: string
    }
    const room = String(b.room ?? '').trim()
    const message = String(b.message ?? '').trim()
    const sendAt = new Date(String(b.send_at ?? ''))
    if (!room || (!message && !(b.attachments ?? []).length))
      return reply.code(400).send({ error: 'room and message are required' })
    if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() < Date.now() + 30_000)
      return reply.code(400).send({ error: 'Pick a time at least a minute from now' })
    if (sendAt.getTime() > Date.now() + 90 * 86_400_000)
      return reply.code(400).send({ error: 'Schedule within the next 90 days' })
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const { scheduleChatMessage } = await import('../services/chat-scheduled.js')
    const id = await scheduleChatMessage(app, {
      user: String(req.user!.id),
      room,
      message,
      attachments: (b.attachments ?? [])
        .filter((a) => /^[0-9a-f-]{36}$/i.test(String(a)))
        .slice(0, 10),
      parentId: b.parent_id ?? null,
      sendAt
    })
    return reply.code(201).send({ data: { id, send_at: sendAt.toISOString() } })
  })

  app.patch<{ Params: { id: string } }>('/scheduled/:id', async (req, reply) => {
    const row = (await db('nivaro_chat_scheduled')
      .where({ id: Number(req.params.id), user: req.user!.id })
      .first()) as Record<string, unknown> | undefined
    if (!row || row.status === 'sent') return reply.code(404).send({ error: 'Not found' })
    const b = req.body as { message?: string; send_at?: string }
    const patch: Record<string, unknown> = { status: 'pending', error: null }
    if (b.message !== undefined) {
      const m = String(b.message).trim()
      if (!m) return reply.code(400).send({ error: 'message is required' })
      patch.message = m
    }
    if (b.send_at !== undefined) {
      const d = new Date(b.send_at)
      if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() + 30_000)
        return reply.code(400).send({ error: 'Pick a time at least a minute from now' })
      patch.send_at = d
    }
    await db('nivaro_chat_scheduled').where({ id: row.id }).update(patch)
    if (patch.send_at) {
      const { armScheduledTimer } = await import('../services/chat-scheduled.js')
      armScheduledTimer(app, Number(row.id), patch.send_at as Date)
    }
    return { data: { id: row.id, ...patch } }
  })

  app.delete<{ Params: { id: string } }>('/scheduled/:id', async (req, reply) => {
    const n = await db('nivaro_chat_scheduled')
      .where({ id: Number(req.params.id), user: req.user!.id })
      .whereNot('status', 'sent')
      .update({ status: 'cancelled' })
    if (!n) return reply.code(404).send({ error: 'Not found' })
    return { data: { cancelled: true } }
  })

  // ── Link previews (#930) ──────────────────────────────────────────────────

  app.get('/link-preview', async (req, reply) => {
    const url = String((req.query as { url?: string }).url ?? '').trim()
    if (!/^https?:\/\//i.test(url) || url.length > 2000)
      return reply.code(400).send({ error: 'A full http(s) URL is required' })
    const { linkPreview } = await import('../services/chat-link-preview.js')
    return { data: await linkPreview(app, url) }
  })

  /** A card for a link to this app (#930 records, #947 queues/reports/
   *  dashboards/saved views), read as the viewer. */
  app.get('/app-card', async (req) => {
    const path = String((req.query as { path?: string }).path ?? '').slice(0, 1000)
    if (!path.startsWith('/')) return { data: null }
    // A link to a moment in a help video (#1501): the card is built for the
    // reader, with the same visibility check as watching.
    const { parseMomentLink, helpVideoCardFor } = await import('../services/help-video-moments.js')
    const moment = parseMomentLink(path)
    if (moment) return { data: await helpVideoCardFor(req, moment).catch(() => null) }
    const { appCardFor } = await import('../services/chat-app-card.js')
    return { data: await appCardFor(req.user!, !!req.isAdmin, path).catch(() => null) }
  })

  /** A request id or trace id pasted into chat (#2762): details for
   *  administrators, "this id was logged" for everyone else, null when it
   *  names no request. */
  app.get('/request-card', async (req) => {
    const id = String((req.query as { id?: string }).id ?? '').slice(0, 64)
    const { requestCardFor } = await import('../services/chat-request-card.js')
    return { data: await requestCardFor(req.user!, !!req.isAdmin, id).catch(() => null) }
  })

  // ── Room info (#978, #980) ────────────────────────────────────────────────

  /** #3082: a page of a room's members (online first, searchable) for the info drawer. */
  app.get<{ Params: { room: string } }>('/rooms/:room/members', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    if (parseRoom(room).kind === 'dm') return { data: [], total: 0, has_more: false }
    const qs = req.query as Record<string, unknown>
    const page = await pageRoomMembers(room, {
      q: typeof qs.q === 'string' ? qs.q : '',
      limit: parseLimit(qs.limit),
      offset: parseOffset(qs.offset)
    })
    const marks = await partnerMarks(page.rows.map((r) => r.user))
    return {
      data: page.rows.map((r) => ({
        id: r.user,
        name: r.name,
        title: r.title,
        online: r.online,
        partner: marks.get(String(r.user).toUpperCase()) ?? null
      })),
      total: page.total,
      has_more: page.has_more,
      online_total: page.online_total
    }
  })

  app.get<{ Params: { room: string } }>('/rooms/:room/info', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    const parsed = parseRoom(room)
    let memberIds: string[] = []
    let createdBy: string | null = null
    let createdAt: string | null = null
    if (parsed.kind === 'dm') memberIds = parsed.participants ?? []
    else
      memberIds = (
        (await db('nivaro_chat_memberships').where({ room }).pluck('user')) as string[]
      ).map((u) => String(u).toUpperCase())
    if (parsed.kind === 'channel') {
      const ch = (await channelByKey(parsed.channelKey ?? '')) as
        | (ChatChannel & { created_at?: unknown })
        | undefined
      createdBy = ch?.created_by ?? null
      const act = (await db('nivaro_activity')
        .where({
          collection: 'nivaro_chat_channels',
          item: parsed.channelKey,
          action: 'chat-channel-create'
        })
        .orderBy('id', 'asc')
        .first('timestamp', 'user')
        .catch(() => undefined)) as { timestamp?: Date; user?: string } | undefined
      createdAt = act?.timestamp ? new Date(act.timestamp).toISOString() : null
      createdBy = createdBy ?? act?.user ?? null
    }
    const first = (await db('chat_messages')
      .where({ room })
      .orderBy('id', 'asc')
      .first('date_created')) as { date_created?: Date } | undefined
    // #3082: a big room answers with its first page (online first) + the true counts;
    // the drawer pages the rest through GET /rooms/:room/members.
    const bigPage =
      parsed.kind !== 'dm' && memberIds.length > MEMBER_PAGE_DEFAULT
        ? await pageRoomMembers(room, { limit: MEMBER_PAGE_DEFAULT })
        : null
    const users =
      memberIds.length && !bigPage
        ? ((await db('nivaro_users')
            .whereIn('id', memberIds.slice(0, 500))
            .select('id', 'first_name', 'last_name', 'email', 'title', 'status')) as Array<
            Record<string, unknown>
          >)
        : []
    // Online = heartbeat within 70s — the Online tab's rule; visibility of
    // people follows the room itself (you can see who shares a room with you).
    const since = new Date(Date.now() - 70_000)
    const online = new Set(
      (
        (await db('user_presence')
          .whereIn('user_id', bigPage ? [] : memberIds.slice(0, 500))
          .where('last_seen', '>=', since)
          .andWhere((q) => q.whereNull('is_online').orWhere('is_online', true))
          .pluck('user_id')
          .catch(() => [])) as string[]
      ).map((u) => String(u).toUpperCase())
    )
    const creator = createdBy
      ? (users.find((u) => String(u.id).toUpperCase() === String(createdBy).toUpperCase()) ??
        ((await db('nivaro_users')
          .where('id', createdBy)
          .first('first_name', 'last_name', 'email')) as Record<string, unknown> | undefined))
      : null
    const fileCount = Number(
      (
        (await db('chat_messages')
          .where({ room })
          .whereNull('deleted_at')
          .whereNotNull('attachments')
          .whereNot('attachments', '[]')
          .count({ n: 'id' })
          .first()) as { n?: number } | undefined
      )?.n ?? 0
    )
    const pinCount = Number(
      (
        (await db('nivaro_chat_pins').where({ room }).count({ n: 'id' }).first()) as
          | { n?: number }
          | undefined
      )?.n ?? 0
    )
    const membership = (await db('nivaro_chat_memberships')
      .where({ user: req.user!.id, room })
      .first()) as Record<string, unknown> | undefined
    return {
      data: {
        room,
        kind: parsed.kind,
        members: bigPage
          ? bigPage.rows.map((r) => ({
              id: r.user,
              name: r.name,
              title: r.title,
              online: r.online
            }))
          : users
              .filter((u) => u.status !== 'suspended')
              .map((u) => ({
                id: String(u.id),
                name:
                  [u.first_name, u.last_name].filter(Boolean).join(' ') || String(u.email ?? ''),
                title: u.title ?? null,
                online: online.has(String(u.id).toUpperCase())
              }))
              .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
        member_count: bigPage
          ? bigPage.total
          : users.filter((u) => u.status !== 'suspended').length,
        online_count: bigPage ? bigPage.online_total : [...online].length,
        created_by: creator
          ? [creator.first_name, creator.last_name].filter(Boolean).join(' ') ||
            String(creator.email ?? '')
          : null,
        created_at:
          createdAt ?? (first?.date_created ? new Date(first.date_created).toISOString() : null),
        file_count: fileCount,
        pin_count: pinCount,
        notify: {
          muted: !!membership?.is_muted,
          mode: membership?.notify_mode === 'mentions' ? 'mentions' : 'all'
        }
      }
    }
  })

  // ── Record rooms (#985, #986, #969, #946, #949) ───────────────────────────

  /** State, SLA and owners for the record a room is about. */
  app.get<{ Params: { room: string } }>('/rooms/:room/record', async (req, reply) => {
    const room = decodeURIComponent(req.params.room)
    if (!(await canSeeRoom(req.user!, room))) return reply.code(403).send(forbidden)
    return { data: await roomRecordFacts(req.user!, room) }
  })

  /** The room for a record + my unread in it — the record header's button. */
  app.get('/record-room', async (req, reply) => {
    const q = req.query as { collection?: string; item?: string }
    if (!q.collection || !q.item)
      return reply.code(400).send({ error: 'collection and item are required' })
    const { can } = await import('../services/permissions.js')
    if (!req.isAdmin && !(await can(req.user!, 'read', q.collection))) return { data: null }
    const target = await roomForRecord(q.collection, q.item)
    if (!target || !(await canSeeRoom(req.user!, target.room))) return { data: null }
    const m = (await db('nivaro_chat_memberships')
      .where({ user: req.user!.id, room: target.room })
      .first('last_read_at')) as { last_read_at?: Date | null } | undefined
    const me = String(req.user!.id).toUpperCase()
    const unread = Number(
      (
        (await db('chat_messages')
          .where({ room: target.room })
          .whereNull('deleted_at')
          .whereRaw(`(sender IS NULL OR UPPER(${castText(db, 'sender', 36)}) <> ?)`, [me])
          .modify((qb) => {
            if (m?.last_read_at) qb.where('date_created', '>', m.last_read_at)
          })
          .count({ n: 'id' })
          .first()) as { n?: number } | undefined
      )?.n ?? 0
    )
    const total = Number(
      (
        (await db('chat_messages').where({ room: target.room }).count({ n: 'id' }).first()) as
          | { n?: number }
          | undefined
      )?.n ?? 0
    )
    return { data: { room: target.room, unread: m ? unread : 0, messages: total, joined: !!m } }
  })

  /**
   * Where else this record is being talked about (rt7 #18): rooms the caller is in and can see
   * whose recent messages name the record. Counts and room names only; nothing when the caller
   * cannot read the record.
   */
  app.get('/record-discussion', async (req, reply) => {
    const q = req.query as { collection?: string; item?: string }
    if (!q.collection || !q.item)
      return reply.code(400).send({ error: 'collection and item are required' })
    const { recordMentionsFor } = await import('../services/record-chat-mentions.js')
    return { data: await recordMentionsFor(req.user!, q.collection, q.item) }
  })

  /** Unread record rooms for records I own or follow (#969 — My Work). */
  app.get('/my-record-rooms', async (req) => {
    const rooms = (await listRooms(req.user!)).filter((r) => r.kind === 'entity' && r.unread > 0)
    return {
      data: rooms.slice(0, 30).map((r) => ({
        room: r.room,
        label: r.label ?? r.room.toUpperCase(),
        unread: r.unread,
        mentions: r.mentions,
        last_message: r.last_message
      }))
    }
  })

  /** The /comments create gate: admin, or create on the collection, and the record visible. */
  async function mayCommentOnRecord(
    req: FastifyRequest,
    collection: string,
    item: string
  ): Promise<boolean> {
    try {
      const { can } = await import('../services/permissions.js')
      if (!req.isAdmin && !(await can(req.user!, 'create', collection))) return false
      const { seesAllRecords } = await import('../services/user-scopes.js')
      if (await seesAllRecords(req.isAdmin, req.user)) return true
      const { canSeeRecordRoom } = await import('../services/socket-access.js')
      return await canSeeRecordRoom(req.user!, collection, item, false)
    } catch {
      return false
    }
  }

  /** Copy a message into the record's Notes thread, credited to its author (#946). */
  app.post<{ Params: { id: string } }>('/messages/:id/to-notes', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg || msg.deleted_at) return reply.code(404).send({ error: 'Not found' })
    const room = String(msg.room)
    const { resolveRoomRecord } = await import('../services/chat-records.js')
    const rec = await resolveRoomRecord(req.user!, room)
    if (!rec) return reply.code(400).send({ error: 'This message is not in a record’s room' })
    const { can } = await import('../services/permissions.js')
    if (
      !req.isAdmin &&
      !(await can(req.user!, 'create', rec.collection)) &&
      !(await can(req.user!, 'read', rec.collection))
    ) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    const author = msg.sender ? String(msg.sender) : String(req.user!.id)
    const when = new Date(String(msg.date_created))
    const esc = (t: string) =>
      t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)
    const text = `<p>${esc(String(msg.message ?? ''))
      .split(/\n+/)
      .join(
        '</p><p>'
      )}</p><p><em>From chat (${esc(room)}), ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC${
      author.toUpperCase() !== String(req.user!.id).toUpperCase()
        ? ` · added by ${esc([req.user?.first_name, req.user?.last_name].filter(Boolean).join(' ') || 'someone')}`
        : ''
    }</em></p>`
    const { randomUUID } = await import('node:crypto')
    const id = randomUUID()
    await db('nivaro_comments').insert({
      id,
      collection: rec.collection,
      item: rec.id,
      user: author,
      text,
      created_at: new Date(),
      updated_at: new Date()
    })
    // GitLab sync: only the message's own author, passing the /comments create gate (admin or
    // create on the collection, and the record visible to them), sends the copy to GitLab — never
    // someone else's message (it would go out under their name) and never a read-only caller.
    if (
      rec.collection === 'nivaro_issues' &&
      author.toUpperCase() === String(req.user!.id).toUpperCase() &&
      (await mayCommentOnRecord(req, rec.collection, rec.id))
    )
      void commentWritten(id, rec.collection, null)
    // Extensions listening for comments (ctx.comments.onCreated): off the request, never fails it.
    // Same gate as the GitLab copy: only the message's own author, passing the /comments create
    // gate — an extension may send the comment out under its author's name (EFP: MWF message with
    // the author's email), so a copy of someone else's message is never announced.
    if (
      author.toUpperCase() === String(req.user!.id).toUpperCase() &&
      (await mayCommentOnRecord(req, rec.collection, rec.id))
    )
      void commentCreated({
        id,
        collection: rec.collection,
        item: String(rec.id),
        field: null,
        text,
        author,
        writtenBy: String(req.user!.id),
        source: 'chat-copy'
      })
    // Ids only — never who wrote it (realtime gaps B4 review).
    emitRecordEvent(rec.collection, rec.id, 'record:comment')
    // Realtime gaps 2026-11-17 (minor): list comment columns and other Notes panels hear it too.
    announceRecordAspect(rec.collection, rec.id, '$comments')
    void logActivity({
      action: 'chat-to-notes',
      user: req.user?.id ?? null,
      collection: rec.collection,
      item: rec.id,
      comment: `chat message ${msg.id} copied to Notes`
    })
    return reply
      .code(201)
      .send({ data: { comment_id: id, collection: rec.collection, item: rec.id } })
  })

  /** The record's file fields a chat attachment can be copied into (#949). */
  app.get<{ Params: { room: string } }>('/rooms/:room/file-targets', async (req) => {
    const room = decodeURIComponent(req.params.room)
    const { resolveRoomRecord } = await import('../services/chat-records.js')
    const rec = await resolveRoomRecord(req.user!, room)
    if (!rec) return { data: [] }
    const { can } = await import('../services/permissions.js')
    if (!req.isAdmin && !(await can(req.user!, 'update', rec.collection))) return { data: [] }
    return { data: await recordFileTargets(rec.collection) }
  })

  app.post<{ Params: { id: string } }>('/messages/:id/attach-to-record', async (req, reply) => {
    const msg = await loadVisibleMessage(Number(req.params.id), !!req.isAdmin)
    if (!msg || msg.deleted_at) return reply.code(404).send({ error: 'Not found' })
    const b = req.body as { file_id?: string; field?: string }
    const fileId = String(b.file_id ?? '')
    if (!parseAttachments(msg.attachments).some((f) => f.toLowerCase() === fileId.toLowerCase()))
      return reply.code(400).send({ error: 'That file is not attached to this message' })
    const { resolveRoomRecord } = await import('../services/chat-records.js')
    const rec = await resolveRoomRecord(req.user!, String(msg.room))
    if (!rec) return reply.code(400).send({ error: 'This message is not in a record’s room' })
    const targets = await recordFileTargets(rec.collection)
    const target =
      targets.find((t) => t.field === b.field) ?? (targets.length === 1 ? targets[0] : null)
    if (!target) return reply.code(400).send({ error: 'Pick the record field to attach it to' })
    // A change to the record (its file field, or a row of its files junction):
    // the caller must be able to change THAT record — visible, updatable, not
    // held by someone else, not edit-locked. A junction row is judged as the
    // record; the write itself then carries the request so the items service
    // judges the row too.
    const { recordWriteRefusal } = await import('../services/edit-lock.js')
    const refusal = await recordWriteRefusal(
      req,
      rec.collection,
      rec.id,
      target.kind === 'm2m' ? {} : { fields: [target.field] }
    )
    if (refusal) return reply.code(refusal.status).send(refusal.body)
    const { createOne, updateOne } = await import('../services/items.js')
    try {
      if (target.kind === 'm2m') {
        const exists = await db(target.junction!)
          .where({ [target.parent_fk!]: rec.id, [target.file_fk!]: fileId })
          .first()
        if (!exists)
          await createOne(
            req.user!,
            target.junction!,
            { [target.parent_fk!]: rec.id, [target.file_fk!]: fileId },
            req
          )
      } else {
        await updateOne(req.user!, rec.collection, rec.id, { [target.field]: fileId }, req)
      }
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500
      return reply
        .code(status)
        .send({ error: err instanceof Error ? err.message : 'Could not attach the file' })
    }
    void logActivity({
      action: 'chat-attach-to-record',
      user: req.user?.id ?? null,
      collection: rec.collection,
      item: rec.id,
      comment: `file ${fileId} from chat message ${msg.id} → ${target.label}`
    })
    return {
      data: { attached: true, field: target.field, collection: rec.collection, item: rec.id }
    }
  })

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Nudge a room's members to refetch after a non-message change (reaction,
   *  edit, delete). Rides the same chat:message event clients already
   *  invalidate on; the payload only needs the room. */
  function emitRoomTouch(room: string): void {
    app.io?.to(tenantScopedRoom(`chat:${room}`)).emit('chat:message', { room, touch: true })
    // Partner chat: the partner streams of an outside room's organisation (ids only).
    void announceOutsideChat(room, 'message')
  }

  /**
   * An edit or a delete can change the room's last-message preview. A DM's new message reaches
   * both participants' own socket rooms (their chat list shows it at once), so its edit and
   * delete must reach them too — otherwise the list kept showing the deleted text while the
   * room said "Message removed" (2026-10-26). Group DMs (≤ 21 people) get the same nudge.
   */
  async function touchConversationLists(room: string): Promise<void> {
    const parsed = parseRoom(room)
    let people: string[] = []
    if (parsed.kind === 'dm') people = parsed.participants ?? []
    else if (parsed.kind === 'channel') {
      const ch = await channelByKey(parsed.channelKey ?? '')
      if (ch?.is_direct)
        people = (await db('nivaro_chat_memberships').where({ room }).pluck('user')) as string[]
    }
    for (const p of people.slice(0, 50))
      app.io?.to(`user:${p}`).emit('chat:message', { room, touch: true })
  }
  function emitPreviewChange(room: string): void {
    emitRoomTouch(room)
    void touchConversationLists(room).catch(() => {})
  }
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

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
}

export { parseRoom }

async function hasTable(t: string): Promise<boolean> {
  return db.schema.hasTable(t).catch(() => false)
}

/**
 * New channel fields (#935/#936/#960/#961) from a request body. Default roles
 * are admin-only: they add people to a channel without asking them.
 */
/** Activity item for General — channel keys are [a-z0-9-], so this never collides. */
const GENERAL_AUDIT_ITEM = '__general__'

interface ChannelTarget {
  id: number
  key: string
  room: string
  created_by: string | null
  general: boolean
  auditItem: string
}

/** A channel by id or key, or General for id 0 (the `global` room, no channel row). */
/**
 * Partner chat: the organisation of each partner person among `userIds` (upper-case keys), with
 * the workspace's noun, for the "Vendor · Acme" marker on member rows. Never throws (a failed
 * read marks nobody).
 */
async function partnerMarks(
  userIds: string[]
): Promise<Map<string, { org_id: string; org_name: string; noun: string }>> {
  const out = new Map<string, { org_id: string; org_name: string; noun: string }>()
  if (userIds.length === 0) return out
  const { partnerOrgsOfUsers } = await import('../services/partner/org-labels.js')
  const orgs = await partnerOrgsOfUsers(userIds)
  if (orgs.size === 0) return out
  const { partnerNouns } = await import('../services/partner/nouns.js')
  const noun = (await partnerNouns()).one
  for (const [id, o] of orgs) out.set(id, { org_id: o.id.toUpperCase(), org_name: o.name, noun })
  return out
}

/** What may change on a channel shared with an outside organisation (PATCH /channels/:id). */
const OUTSIDE_PATCHABLE = new Set(['name', 'topic', 'icon', 'color', 'description'])

/**
 * Partner chat: null for an internal room; for an outside room its side row when the caller is
 * a member (only members change an outside room — no admin bypass), else 'hidden'. A failed
 * lookup on an outside-shaped key answers 'hidden'.
 */
async function outsideGate(
  room: string,
  req: FastifyRequest
): Promise<Awaited<ReturnType<typeof outsideRoomOf>> | 'hidden'> {
  let outside: Awaited<ReturnType<typeof outsideRoomOf>>
  try {
    outside = await outsideRoomOf(room)
  } catch {
    return 'hidden'
  }
  if (!outside) return null
  return (await canSeeRoom(req.user!, room)) ? outside : 'hidden'
}

/** Why these people may not be added to `room` (partner chat), as a route answer; null = may. */
async function outsideAddRefusal(
  room: string,
  userIds: string[],
  req: FastifyRequest
): Promise<{ status: number; body: { error: string; code: string } } | null> {
  if (userIds.length === 0) return null
  const gate = await outsideGate(room, req)
  if (gate === 'hidden')
    return {
      status: 403,
      body: { error: 'That conversation is not available to you', code: 'NOT_A_MEMBER' }
    }
  if (gate?.kind === 'outside_dm') return { status: 409, body: outsideBody('OUTSIDE_ROOM_LOCKED') }
  let ids = userIds
  if (gate?.kind === 'outside_team' && req.isAdmin) {
    // An admin adding staff to the team room puts them on its staff list (noteTeamStaff): any
    // active staff person may be added; partner people still follow the rule below.
    const partners = new Set(await partnerIdsAmong(userIds))
    const staff = userIds.filter((id) => !partners.has(String(id).toUpperCase()))
    const { activeStaffAmong } = await import('../services/partner/reach.js')
    const ok = await activeStaffAmong(staff)
    if (staff.some((id) => !ok.has(String(id).toUpperCase())))
      return { status: 403, body: outsideBody('OUTSIDE_MEMBER_NOT_ALLOWED') }
    ids = userIds.filter((id) => partners.has(String(id).toUpperCase()))
  }
  const refused = await outsideMemberRefusal(room, ids)
  return refused ? { status: outsideStatus(refused.code), body: outsideBody(refused.code) } : null
}

/**
 * The team room's staff list follows an admin's adds and removes of staff there (partner chat:
 * nivaro_partner_team_staff, so the membership sync keeps them). Others' changes are not kept.
 */
async function noteTeamStaff(
  room: string,
  userIds: string[],
  on: boolean,
  req: FastifyRequest
): Promise<void> {
  if (!req.isAdmin || userIds.length === 0) return
  const outside = await outsideRoomOf(room).catch(() => null)
  if (outside?.kind !== 'outside_team') return
  const partners = new Set(await partnerIdsAmong(userIds))
  const { setTeamStaff } = await import('../services/partner/reach.js')
  for (const id of userIds)
    if (!partners.has(String(id).toUpperCase()))
      await setTeamStaff(outside.orgId, String(id), on, String(req.user!.id))
}

async function channelTarget(id: string): Promise<ChannelTarget | null> {
  if (String(id) === String(GENERAL_CHANNEL_ID)) {
    return {
      id: GENERAL_CHANNEL_ID,
      key: 'general',
      room: GLOBAL_ROOM,
      created_by: null,
      general: true,
      auditItem: GENERAL_AUDIT_ITEM
    }
  }
  const row = (await findChannelRow(id)) as {
    id: number
    key: string
    created_by?: string | null
  } | null
  if (!row) return null
  return {
    id: Number(row.id),
    key: String(row.key),
    room: `ch:${row.key}`,
    created_by: row.created_by ?? null,
    general: false,
    auditItem: String(row.key)
  }
}

/**
 * Validate a General settings body. Visibility and archive are fixed for
 * General (everyone, always), so those keys are refused rather than ignored.
 */
function generalSettingsPatch(
  b: Record<string, unknown>
): { patch: Record<string, unknown> } | { error: string } {
  if (b.is_archived) return { error: 'General cannot be archived' }
  if (b.visibility !== undefined && b.visibility !== 'open') {
    return { error: 'General is always open to everyone' }
  }
  const patch: Record<string, unknown> = {}
  const text = (v: unknown, max: number) => (v ? String(v).trim().slice(0, max) || null : null)
  if (b.name !== undefined) {
    const name = text(b.name, 80)
    // Renaming back to the default stores nothing — the host label applies.
    patch.name = name && name !== 'General' ? name : null
  }
  if (b.topic !== undefined) patch.topic = text(b.topic, 250)
  if (b.description !== undefined) patch.description = text(b.description, 2000)
  if (b.welcome_note !== undefined) patch.welcome_note = text(b.welcome_note, 2000)
  if (b.announce !== undefined) patch.announce = !!b.announce
  if (b.icon !== undefined || b.color !== undefined) {
    const look = channelLookPatch(b)
    if ('error' in look) return { error: look.error }
    Object.assign(patch, look.patch)
  }
  if (b.links !== undefined) {
    const links = cleanChannelLinks(b.links)
    if (links === null) return { error: 'Links need a full http(s) address or an app path' }
    patch.links = links
  }
  if (b.default_roles !== undefined) {
    patch.default_roles = Array.isArray(b.default_roles)
      ? [...new Set(b.default_roles.map((r) => String(r).toUpperCase()))].slice(0, 50)
      : []
  }
  return { patch }
}

/**
 * Does this change to a channel reach people it did not reach before? Any change to a
 * non-private visibility that differs from the current one, and any change of the role on a
 * channel that is (or becomes) role-wide. Role ids compare case-insensitively.
 */
export function channelPatchWidens(
  row: { visibility?: unknown; role?: unknown },
  patch: { visibility?: unknown; role?: unknown }
): boolean {
  const before = String(row.visibility ?? '')
  const after = patch.visibility === undefined ? before : String(patch.visibility ?? '')
  if (after !== 'private' && after !== before) return true
  if (after === 'role' && patch.role !== undefined) {
    const was = String(row.role ?? '').toLowerCase()
    const now = String(patch.role ?? '').toLowerCase()
    if (now !== was) return true
  }
  return false
}

async function channelExtrasPatch(
  b: Record<string, unknown>,
  isAdmin: boolean
): Promise<{ patch: Record<string, unknown> } | { error: string }> {
  const patch: Record<string, unknown> = {}
  if (
    b.mention_policy !== undefined &&
    (await hasColumn('nivaro_chat_channels', 'mention_policy'))
  ) {
    // Who may use @channel / @here (#2483). Blank = the default, owner and admins.
    const v = b.mention_policy === null || b.mention_policy === '' ? null : String(b.mention_policy)
    if (v !== null && !(MENTION_POLICIES as readonly string[]).includes(v))
      return { error: 'mention_policy must be owner, members or admins' }
    patch.mention_policy = v === 'owner' ? null : v
  }
  if (!(await hasColumn('nivaro_chat_channels', 'announce'))) return { patch }
  if (b.announce !== undefined) patch.announce = !!b.announce
  if (b.description !== undefined)
    patch.description = b.description ? String(b.description).slice(0, 2000) : null
  if (b.welcome_note !== undefined)
    patch.welcome_note = b.welcome_note ? String(b.welcome_note).slice(0, 2000) : null
  if (b.links !== undefined) {
    const links = cleanChannelLinks(b.links)
    if (links === null) return { error: 'Links need a full http(s) address or an app path' }
    patch.links = links.length ? JSON.stringify(links) : null
  }
  if (b.default_roles !== undefined) {
    if (!isAdmin) return { error: 'Only an admin can set default roles' }
    const ids = Array.isArray(b.default_roles)
      ? [...new Set(b.default_roles.map((r) => String(r).toUpperCase()))].slice(0, 50)
      : []
    patch.default_roles = ids.length ? JSON.stringify(ids) : null
  }
  return { patch }
}

interface FileTarget {
  field: string
  label: string
  kind: 'm2m' | 'm2o'
  junction?: string
  parent_fk?: string
  file_fk?: string
}

/** A collection's file fields: M2M aliases through a junction to the files
 *  table, and plain M2O file columns. */
async function recordFileTargets(collection: string): Promise<FileTarget[]> {
  const FILES = ['nivaro_files', 'directus_files']
  const rels = (await db('nivaro_relations')
    .where((q) => q.where('one_collection', collection).orWhere('many_collection', collection))
    .orWhereIn('one_collection', FILES)
    .select(
      'many_collection',
      'many_field',
      'one_collection',
      'one_field',
      'junction_field'
    )) as Array<Record<string, string | null>>
  const out: FileTarget[] = []
  for (const r of rels) {
    if (r.many_collection === collection && r.one_collection && FILES.includes(r.one_collection)) {
      out.push({ field: String(r.many_field), label: String(r.many_field), kind: 'm2o' })
    }
    if (r.one_collection === collection && r.one_field && r.junction_field && r.many_collection) {
      const companion = rels.find(
        (c) =>
          c.many_collection === r.many_collection &&
          c.many_field === r.junction_field &&
          c.one_collection &&
          FILES.includes(c.one_collection)
      )
      if (companion)
        out.push({
          field: String(r.one_field),
          label: String(r.one_field),
          kind: 'm2m',
          junction: String(r.many_collection),
          parent_fk: String(r.many_field),
          file_fk: String(r.junction_field)
        })
    }
  }
  const labels = (await db('nivaro_fields')
    .where({ collection })
    .whereIn(
      'field',
      out.map((o) => o.field)
    )
    .select('field', 'label')
    .catch(() => [])) as Array<{ field: string; label: string | null }>
  for (const o of out) {
    const l = labels.find((x) => x.field === o.field)?.label
    o.label = l || o.field.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
  }
  return out
}

/**
 * Inline reply from a push notification (#956). Authenticated by the
 * one-time-per-notification token the push carried, not the session — the
 * service worker may be answering while no tab is open.
 */
export async function chatPushReplyRoutes(app: FastifyInstance) {
  app.post('/push-reply', async (req, reply) => {
    const b = req.body as { token?: string; message?: string }
    const text = String(b.message ?? '').trim()
    if (!text) return reply.code(400).send({ error: 'message is required' })
    const claim = await redeemReplyToken(app, String(b.token ?? ''))
    if (!claim) return reply.code(401).send({ error: 'This reply link has expired' })
    const user = (await db('nivaro_users').where({ id: claim.user }).first()) as
      | import('../types.js').User
      | undefined
    // Only an active account may reply (suspended, redacted, placeholder… may not).
    if (!user || (user as unknown as { status?: string }).status !== 'active')
      return reply.code(401).send({ error: 'This reply link has expired' })
    try {
      const row = await postChatMessage(app, { user }, { room: claim.room, message: text })
      await touchWatermark(String(user.id), claim.room)
      return reply.code(201).send({ data: { id: row.id } })
    } catch (err) {
      if (err instanceof ChatSendError)
        return reply.code(err.statusCode).send({ error: err.message })
      throw err
    }
  })
}
