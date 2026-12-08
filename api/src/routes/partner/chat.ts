import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import mime from 'mime-types'
import { db } from '../../db/index.js'
import { authenticate } from '../../middleware/authenticate.js'
import { appMap } from '../../services/app-state.js'
import { canSeeRoom, listRooms } from '../../services/chat.js'
import { customEmojiExists } from '../../services/chat-emoji.js'
import { createOutsideRoom, OUTSIDE_ROOM_RE, outsideDmKey } from '../../services/chat-outside.js'
import { outsideSendRefusal } from '../../services/chat-outside-rules.js'
import { ChatReadError, readChatPage } from '../../services/chat-read.js'
import {
  ChatSendError,
  changeChatMessage,
  postChatMessage,
  touchWatermark,
  upsertMembership
} from '../../services/chat-send.js'
import { chatTypingRoomName } from '../../services/chat-typing.js'
import { normalizeStoredType } from '../../services/file-serving-safety.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { countPartnerChatCall } from '../../services/partner/chat-limit.js'
import { announceOutsideChat, announceOutsideTyping } from '../../services/partner/chat-live.js'
import {
  orgPeopleOf,
  toPartnerMessages,
  toPartnerPeople,
  toPartnerRooms
} from '../../services/partner/chat-view.js'
import { partnerClipTags } from '../../services/partner/clip-tags.js'
import {
  PARTNER_ERROR_STATUS,
  PartnerRefusal,
  partnerErrorBody
} from '../../services/partner/errors.js'
import { reachableStaff } from '../../services/partner/reach.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { sendPartnerFile, storePartnerFile } from '../../services/partner-files.js'
import { tenantScopedRoom } from '../../services/tenant-rooms.js'
import { announceChatRead } from '../../services/user-sync.js'
import type { User } from '../../types.js'
import { requirePartnerCaller } from './guard.js'

/**
 * The partner chat doorway (/api/partner/chat/*): the ONLY way a partner account reaches chat.
 * Outside rooms of the caller's own organisation only, judged by canSeeRoom (the one chat gate)
 * on every route; sends, edits and reactions go through the shared send path and the outside
 * rules (services/chat-send.ts, chat-outside-rules.ts), so history, notifications and search
 * stay one. Every refusal is the partner envelope: a room or message the caller may not see is
 * NOT_FOUND, a send the rules refuse NOT_ALLOWED. Never a card, a link preview, a poll or a
 * command. Its own budget (PARTNER_CHAT_RATE_MAX, services/partner/chat-limit.ts): chat never
 * spends the shared partner API budget bid replies use, and the other way round.
 */

/** Largest chat upload (the partner file limit). */
export const PARTNER_CHAT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024
/** Longest message (the shared send path keeps 8000 characters). */
export const PARTNER_CHAT_MESSAGE_MAX = 8000
export const PARTNER_CHAT_GROUP_MAX = 20
export const PARTNER_CHAT_PAGE_MAX = 200
/** A typing `start` sooner than this after the last one (same person and room) is dropped. */
export const PARTNER_TYPING_GAP_MS = 2_000
const EDIT_WINDOW_MS = 15 * 60_000
const REACTION_EMOJI = new Set(['👍', '✅', '👀', '🎉', '❤️', '😂'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const up = (v: unknown) => String(v ?? '').toUpperCase()
const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

/** preHandler (after requirePartnerCaller): the per-person chat budget, fail closed. */
export async function partnerChatRateLimit(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.partnerCaller?.userId ?? req.user?.id
  if (!userId) return reply.code(PARTNER_ERROR_STATUS.NOT_FOUND).send(partnerErrorBody('NOT_FOUND'))
  const redis = (req.server as { redis?: FastifyRequest['server']['redis'] }).redis
  const over = await countPartnerChatCall(redis, String(userId))
  if (over) return reply.code(PARTNER_ERROR_STATUS[over]).send(partnerErrorBody(over))
}

/** The preHandlers of every partner chat and presence route. NOT partnerCallerChain: chat has
 *  its own budget. */
export const partnerChatChain = [authenticate, requirePartnerCaller, partnerChatRateLimit]

/** The request body as a plain object (read after the caller is judged), or INVALID. */
function bodyOf(req: FastifyRequest, keys: readonly string[]): Record<string, unknown> {
  const b = req.body
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw refuse('INVALID')
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw refuse('INVALID')
  return b as Record<string, unknown>
}
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isIdList = (v: unknown, max: number): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => isStr(x, 64))
const isIntOrNull = (v: unknown) => v == null || (Number.isInteger(v) && Number(v) > 0)

/** The clip tags of an upload (the `tags` field before the file), or INVALID — nothing stored. */
async function clipTagsOf(
  caller: PartnerCaller,
  part: { fields?: Record<string, unknown>; filename: string; mimetype: string },
  buffer: Buffer
): Promise<string[]> {
  const field = part.fields?.tags as { value?: unknown } | Array<unknown> | undefined
  if (Array.isArray(field)) throw refuse('INVALID')
  const raw = field?.value
  if (raw == null || raw === '') return []
  // The type the file will be stored as: its name and bytes decide, never the claim.
  const type = normalizeStoredType(part.mimetype || null, () => mime.lookup(part.filename), buffer)
  const judged = await partnerClipTags(raw, {
    userId: caller.userId,
    type: String(type),
    async posterUploadedByCaller(id) {
      const row = (await db('nivaro_files').where({ id }).select('uploaded_by', 'type').first()) as
        | { uploaded_by?: unknown; type?: unknown }
        | undefined
      return (
        !!row &&
        up(row.uploaded_by) === up(caller.userId) &&
        String(row.type ?? '').startsWith('image/')
      )
    }
  })
  if (!judged.ok) throw refuse('INVALID')
  return judged.tags
}

/** Per app: `${user}|${room}` → when the last typing start went out. */
const lastTyping = appMap<string, number>()

function who(req: FastifyRequest): { caller: PartnerCaller; user: User } {
  const caller = req.partnerCaller
  if (!caller || !req.user?.id) throw refuse('NOT_FOUND')
  return { caller, user: req.user as User }
}

/** An outside room the caller may see, or NOT_FOUND. */
async function roomFor(user: User, raw: unknown): Promise<string> {
  let room = String(raw ?? '')
  try {
    room = decodeURIComponent(room)
  } catch {
    throw refuse('NOT_FOUND')
  }
  if (!OUTSIDE_ROOM_RE.test(room) || !(await canSeeRoom(user, room))) throw refuse('NOT_FOUND')
  return room
}

/** Whom the caller may start a conversation with — and whose presence, read times and typing
 *  it may see: reachable staff and its organisation's active people (never itself). Upper case. */
async function startable(caller: PartnerCaller): Promise<Set<string>> {
  const team = (await db('nivaro_partner_members')
    .where({ org_id: caller.orgId, status: 'active' })
    .select('user_id')) as Array<{ user_id: unknown }>
  const out = new Set([...(await reachableStaff(caller.orgId)), ...team.map((t) => up(t.user_id))])
  out.delete(up(caller.userId))
  return out
}

/** A chat message by id in an outside room the caller may see, or NOT_FOUND. */
async function messageFor(user: User, raw: unknown): Promise<Record<string, unknown>> {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw refuse('NOT_FOUND')
  const { loadVisibleMessage } = await import('../../services/ops-room-guard.js')
  const msg = await loadVisibleMessage(id, false)
  if (!msg) throw refuse('NOT_FOUND')
  await roomFor(user, msg.room)
  return msg
}

/** The send path's refusal in partner words. */
function fromSendError(err: unknown): never {
  if (err instanceof PartnerRefusal) throw err
  if (err instanceof ChatSendError) {
    if (err.statusCode === 403 && err.code === 'CHAT_SEND_REFUSED') throw refuse('NOT_FOUND')
    if (err.statusCode === 400 && err.code === 'CHAT_SEND_REFUSED') throw refuse('INVALID')
    if (err.statusCode === 429) throw refuse('RATE_LIMITED')
    if (err.statusCode >= 500) throw refuse('BUSY')
    throw refuse('NOT_ALLOWED')
  }
  throw err
}

function touchStaff(app: FastifyInstance, room: string, userId: string): void {
  app.io?.to(tenantScopedRoom(`chat:${room}`)).emit('chat:message', { room, touch: true })
  void announceOutsideChat(room, 'message', userId)
}

export async function partnerChatRoutes(app: FastifyInstance): Promise<void> {
  const pre = partnerChatChain

  app.get('/chat/rooms', { preHandler: pre }, async (req) => {
    const { user } = who(req)
    return { data: await toPartnerRooms(await listRooms(user, { outsideOnly: true })) }
  })

  app.post<{ Body: { user_id?: unknown } }>(
    '/chat/rooms/dm',
    {
      preHandler: pre
    },
    async (req, reply) => {
      const { caller } = who(req)
      const b = bodyOf(req, ['user_id'])
      if (!isStr(b.user_id, 64)) throw refuse('INVALID')
      const target = up(b.user_id)
      if (!UUID_RE.test(target) || !(await startable(caller)).has(target)) throw refuse('NOT_FOUND')
      const me = up(caller.userId)
      const made = await createOutsideRoom({
        orgId: caller.orgId,
        kind: 'outside_dm',
        name: 'Conversation',
        memberIds: [me, target],
        createdBy: me,
        uniqueKey: outsideDmKey(caller.orgId, me, target)
      })
      if (!made.created) for (const id of [me, target]) await upsertMembership(id, made.room, {})
      return reply.code(201).send({ data: { room: made.room } })
    }
  )

  app.post<{ Body: { user_ids?: unknown; name?: unknown } }>(
    '/chat/rooms/group',
    {
      preHandler: pre
    },
    async (req, reply) => {
      const { caller } = who(req)
      const b = bodyOf(req, ['user_ids', 'name'])
      if (!isIdList(b.user_ids, PARTNER_CHAT_GROUP_MAX) || (b.name != null && !isStr(b.name, 100)))
        throw refuse('INVALID')
      const me = up(caller.userId)
      const ids = [...new Set(b.user_ids.map(up))].filter((v) => v !== me)
      if (ids.length < 1 || ids.length > PARTNER_CHAT_GROUP_MAX) throw refuse('INVALID')
      const allowed = await startable(caller)
      if (ids.some((id) => !UUID_RE.test(id) || !allowed.has(id))) throw refuse('NOT_FOUND')
      const people = (await db('nivaro_users')
        .whereIn('id', [me, ...ids])
        .select('first_name')) as Array<{ first_name?: unknown }>
      const fallback = people
        .map((p) => String(p.first_name ?? '').trim())
        .filter(Boolean)
        .slice(0, 4)
        .join(', ')
      const name =
        String(b.name ?? '')
          .trim()
          .slice(0, 100) ||
        fallback ||
        'Group'
      const made = await createOutsideRoom({
        orgId: caller.orgId,
        kind: 'outside_group',
        name,
        memberIds: [me, ...ids],
        createdBy: me
      })
      return reply.code(201).send({ data: { room: made.room } })
    }
  )

  app.get<{ Params: { room: string } }>(
    '/chat/rooms/:room/members',
    { preHandler: pre },
    async (req) => {
      const { caller, user } = who(req)
      const room = await roomFor(user, req.params.room)
      const rows = (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
        user: unknown
      }>
      const live = await startable(caller)
      live.add(up(caller.userId))
      return {
        data: await toPartnerPeople(
          rows.map((r) => String(r.user)),
          await orgPeopleOf(caller.orgId),
          live
        )
      }
    }
  )

  app.get<{ Params: { room: string } }>(
    '/chat/rooms/:room/read-marks',
    { preHandler: pre },
    async (req) => {
      const { caller, user } = who(req)
      const room = await roomFor(user, req.params.room)
      // Read times only of people the caller may reach now (and its own).
      const live = await startable(caller)
      live.add(up(caller.userId))
      const marks = (await db('nivaro_chat_memberships as ms')
        .join('nivaro_users as u', 'ms.user', 'u.id')
        .where('ms.room', room)
        .whereNotNull('ms.last_read_at')
        .select('ms.user', 'ms.last_read_at', 'u.first_name', 'u.last_name')) as Array<
        Record<string, unknown>
      >
      return {
        data: marks
          .filter((m) => live.has(up(m.user)))
          .map((m) => ({
            user: up(m.user),
            last_read_at: new Date(m.last_read_at as string).toISOString(),
            name: [m.first_name, m.last_name].filter(Boolean).join(' ')
          }))
      }
    }
  )

  app.post<{ Params: { room: string } }>(
    '/chat/rooms/:room/read',
    { preHandler: pre },
    async (req) => {
      const { user } = who(req)
      const room = await roomFor(user, req.params.room)
      await touchWatermark(String(user.id), room)
      announceChatRead(String(user.id), room)
      void announceOutsideChat(room, 'read', String(user.id))
      return { data: { room, read: true } }
    }
  )

  app.get<{
    Querystring: {
      room?: string
      limit?: string
      before?: string
      after?: string
      around?: string
      thread?: string
    }
  }>('/chat/messages', { preHandler: pre }, async (req) => {
    const { caller, user } = who(req)
    const q = req.query
    const room = await roomFor(user, q.room)
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), PARTNER_CHAT_PAGE_MAX)
    let page: Awaited<ReturnType<typeof readChatPage>>
    try {
      page = await readChatPage(user, false, {
        room,
        limit,
        before: q.before,
        after: q.after,
        around: q.around,
        thread: q.thread
      })
    } catch (err) {
      if (err instanceof ChatReadError)
        throw refuse(err.statusCode === 403 ? 'NOT_FOUND' : 'INVALID')
      throw err
    }
    return {
      data: await toPartnerMessages(page.data, caller.userId, await orgPeopleOf(caller.orgId)),
      meta: page.meta
    }
  })

  app.post<{
    Body: {
      room: string
      message?: string
      attachments?: string[]
      mentions?: string[]
      parent_id?: number | null
      quote_id?: number | null
    }
  }>(
    '/chat/messages',
    {
      preHandler: pre
    },
    async (req, reply) => {
      const { caller, user } = who(req)
      const b = bodyOf(req, ['room', 'message', 'attachments', 'mentions', 'parent_id', 'quote_id'])
      if (
        !isStr(b.room, 200) ||
        (b.message != null && !isStr(b.message, PARTNER_CHAT_MESSAGE_MAX)) ||
        (b.attachments != null && !isIdList(b.attachments, 10)) ||
        (b.mentions != null && !isIdList(b.mentions, 20)) ||
        !isIntOrNull(b.parent_id) ||
        !isIntOrNull(b.quote_id)
      )
        throw refuse('INVALID')
      const room = await roomFor(user, b.room)
      const attachments = (b.attachments as string[] | undefined) ?? []
      if (attachments.some((a) => !UUID_RE.test(a))) throw refuse('INVALID')
      const message = String(b.message ?? '')
      if (!message.trim() && attachments.length === 0) throw refuse('INVALID')
      let row: Awaited<ReturnType<typeof postChatMessage>>
      try {
        row = await postChatMessage(
          app,
          { user, isAdmin: false, partner: { orgId: caller.orgId } },
          {
            room,
            message,
            attachments,
            mentions: b.mentions as string[] | undefined,
            parentId: (b.parent_id as number | null | undefined) ?? null,
            quoteId: (b.quote_id as number | null | undefined) ?? null
          }
        )
      } catch (err) {
        fromSendError(err)
      }
      await partnerAudit(app, req, caller, 'chat_send', undefined, { room })
      const [view] = await toPartnerMessages(
        [{ ...row, reactions: [], thread: null }] as Array<Record<string, unknown>>,
        caller.userId,
        await orgPeopleOf(caller.orgId)
      )
      return reply.code(201).send({ data: view })
    }
  )

  app.patch<{ Params: { id: string }; Body: { message: string } }>(
    '/chat/messages/:id',
    {
      preHandler: pre
    },
    async (req) => {
      const { user } = who(req)
      const msg = await messageFor(user, req.params.id)
      if (msg.deleted_at) throw refuse('NOT_FOUND')
      if (up(msg.sender) !== up(user.id)) throw refuse('NOT_ALLOWED')
      if (Date.now() - new Date(msg.date_created as string).getTime() > EDIT_WINDOW_MS)
        throw refuse('NOT_ALLOWED')
      if (await outsideSendRefusal(String(msg.room), String(user.id))) throw refuse('NOT_ALLOWED')
      const b = bodyOf(req, ['message'])
      if (!isStr(b.message, PARTNER_CHAT_MESSAGE_MAX)) throw refuse('INVALID')
      const text = b.message.trim()
      if (!text) throw refuse('INVALID')
      const edited = await changeChatMessage(
        Number(msg.id),
        'edit',
        String(user.id),
        async (trx) => {
          await trx('chat_messages')
            .where('id', Number(msg.id))
            .update({ message: text, edited_at: new Date() })
          return true
        }
      )
      if (!edited) throw refuse('NOT_FOUND')
      touchStaff(app, String(msg.room), String(user.id))
      return { data: { id: Number(msg.id), message: text } }
    }
  )

  app.delete<{ Params: { id: string } }>('/chat/messages/:id', { preHandler: pre }, async (req) => {
    const { user } = who(req)
    const msg = await messageFor(user, req.params.id)
    if (up(msg.sender) !== up(user.id)) throw refuse('NOT_ALLOWED')
    // A read-only room keeps its history: a delete follows the send rules like an edit (final
    // review M-2).
    if (await outsideSendRefusal(String(msg.room), String(user.id))) throw refuse('NOT_ALLOWED')
    await changeChatMessage(Number(msg.id), 'delete', String(user.id), async (trx) => {
      await trx('chat_messages')
        .where('id', Number(msg.id))
        .update({ message: '', attachments: null, deleted_at: new Date() })
      await trx('nivaro_chat_reactions')
        .where({ message_id: Number(msg.id) })
        .del()
      return true
    })
    touchStaff(app, String(msg.room), String(user.id))
    return { data: { id: Number(msg.id), deleted: true } }
  })

  app.post<{ Params: { id: string }; Body: { emoji: string } }>(
    '/chat/messages/:id/reactions',
    {
      preHandler: pre
    },
    async (req) => {
      const { user } = who(req)
      const msg = await messageFor(user, req.params.id)
      if (msg.deleted_at) throw refuse('NOT_FOUND')
      const b = bodyOf(req, ['emoji'])
      if (!isStr(b.emoji, 64)) throw refuse('INVALID')
      const emoji = b.emoji
      if (!REACTION_EMOJI.has(emoji) && !(await customEmojiExists(emoji))) throw refuse('INVALID')
      if (await outsideSendRefusal(String(msg.room), String(user.id))) throw refuse('NOT_ALLOWED')
      const existing = await db('nivaro_chat_reactions')
        .where({ message_id: msg.id, user: user.id, emoji })
        .first()
      if (existing) await db('nivaro_chat_reactions').where('id', existing.id).del()
      else
        await db('nivaro_chat_reactions')
          .insert({ message_id: msg.id, user: user.id, emoji })
          .catch(() => {})
      touchStaff(app, String(msg.room), String(user.id))
      return { data: { toggled: emoji, on: !existing } }
    }
  )

  app.post<{ Body: { room: string; state: 'start' | 'stop' } }>(
    '/chat/typing',
    {
      preHandler: pre
    },
    async (req, reply) => {
      const { user } = who(req)
      const b = bodyOf(req, ['room', 'state'])
      if (!isStr(b.room, 200) || (b.state !== 'start' && b.state !== 'stop'))
        throw refuse('INVALID')
      const room = await roomFor(user, b.room)
      const state = b.state
      const key = `${up(user.id)}|${room}`
      if (state === 'start') {
        const last = lastTyping.get(key)
        if (last != null && Date.now() - last < PARTNER_TYPING_GAP_MS) return reply.code(204).send()
        if (lastTyping.size > 10_000) lastTyping.clear()
        lastTyping.set(key, Date.now())
      } else lastTyping.delete(key)
      const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim().slice(0, 80)
      app.io
        ?.to(tenantScopedRoom(chatTypingRoomName(room)))
        .emit('chat:typing', { room, state, user: { id: user.id, name } })
      void announceOutsideTyping(room, String(user.id), state)
      return reply.code(204).send()
    }
  )

  app.post('/chat/files', { preHandler: pre }, async (req) => {
    const { caller } = who(req)
    const part = await req.file({ limits: { fileSize: PARTNER_CHAT_UPLOAD_MAX_BYTES, files: 1 } })
    if (!part) throw refuse('INVALID')
    let buffer: Buffer
    try {
      buffer = await part.toBuffer()
    } catch {
      throw refuse('INVALID')
    }
    if (part.file.truncated || buffer.length > PARTNER_CHAT_UPLOAD_MAX_BYTES)
      throw refuse('INVALID')
    // Vendor chat part 2 (Task 8): a screen clip's tags, sent as a multipart field BEFORE the
    // file. Judged before anything is stored: a refused tag list stores nothing.
    const tags = await clipTagsOf(caller, part, buffer)
    let stored: { id: string; name: string; size: number }
    try {
      stored = await storePartnerFile(
        {
          buffer,
          filename: part.filename,
          mime: part.mimetype,
          maxBytes: PARTNER_CHAT_UPLOAD_MAX_BYTES
        },
        caller.userId
      )
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'FILE_TOO_LARGE' || code === 'FILE_REFUSED') throw refuse('INVALID')
      if (code === 'NOT_A_PARTNER_ACCOUNT') throw refuse('NOT_ALLOWED')
      throw err
    }
    if (tags.length) {
      await db('nivaro_files')
        .where({ id: stored.id })
        .update({ tags: JSON.stringify(tags) })
    }
    await partnerAudit(app, req, caller, 'chat_upload', undefined, { size: stored.size })
    const type = String(part.mimetype || 'application/octet-stream').slice(0, 100)
    return { data: { id: stored.id, name: stored.name, size: stored.size, type } }
  })

  app.get<{ Params: { id: string } }>(
    '/chat/files/:id',
    { preHandler: pre, compress: false } as never,
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const { user } = who(req)
      const id = String(req.params.id)
      if (!UUID_RE.test(id)) throw refuse('NOT_FOUND')
      // Never by id alone: only a file a chat message in a room the caller sees carries.
      const { partnerChatFilesRefused } = await import('../../services/partner/chat-files.js')
      if ((await partnerChatFilesRefused(user, [id])).length) throw refuse('NOT_FOUND')
      return sendPartnerFile(reply, id)
    }
  )

  app.get('/chat/people', { preHandler: pre }, async (req) => {
    const { caller } = who(req)
    const ids = [...(await startable(caller))]
    return { data: await toPartnerPeople(ids, await orgPeopleOf(caller.orgId), new Set(ids)) }
  })
}
