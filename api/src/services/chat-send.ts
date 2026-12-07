import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { likeOp } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { castText } from '../db/sql-dialect.js'
import { hasColumn } from '../lib/column-probe.js'
import type { User } from '../types.js'
import { logActivity } from './activity.js'
import { linkTo } from './app-links.js'
import {
  canSeeRoom,
  channelByKey,
  generalChannel,
  type MentionPolicy,
  mayBroadcastMention,
  parseRoom
} from './chat.js'
import { recordChatSend, recordChatSendFailure } from './chat-health.js'
import { OUTSIDE_ROOM_RE, outsideRoomOf } from './chat-outside.js'
import {
  outsideError,
  outsideMemberRefusal,
  outsideSendRefusal,
  partnerIdsAmong
} from './chat-outside-rules.js'
import { parseTimeRefs, type TimeRef } from './chat-time-refs.js'
import { announceOutsideChat } from './partner/chat-live.js'
import { reachBatch } from './partner/reach.js'
import { appCredentialRefused, appCredentialTag, appKeyPart } from './tenancy/credential-binding.js'
import { tenantScopedRoom } from './tenant-rooms.js'

/**
 * The one way a chat message is posted (#927–#989).
 *
 * People (the send route), the assistant, flows ("chat-post"), extensions
 * (ctx.chat.post), scheduled sends and record-activity lines all come through
 * here, so a message gets the same checks and the same fan-out whoever wrote
 * it: visibility, announce channels, thread and quote validation, the mention
 * notifications, DM push + out-of-office auto-reply, @channel / @here,
 * urgent, the email fallback for unread DMs and the chat-message flow trigger.
 */

export class ChatSendError extends Error {
  statusCode: number
  code: string
  constructor(statusCode: number, message: string, code = 'CHAT_SEND_REFUSED') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

export interface PostChatInput {
  room: string
  message: string
  attachments?: string[]
  /** User ids picked from the @ list. */
  mentions?: string[]
  /** Reply in the thread under this message. */
  parentId?: number | null
  /** Quote this message above the new one. */
  quoteId?: number | null
  urgent?: boolean
  /** The sender's own id for this message (retries never send twice). */
  clientId?: string | null
  noPreview?: boolean
}

export interface PostChatActor {
  /** The person sending. Null for a platform line (record activity, flows). */
  user: User | null
  /** Override the sender row (the assistant posts as its own user). */
  senderId?: string | null
  senderName?: string | null
  isAdmin?: boolean
  masqueradeAdminId?: string | null
  /** A platform line: stored with is_system, never pages anyone. */
  system?: boolean
  /** Already checked by the caller (flows validate their own room). */
  skipVisibility?: boolean
  /**
   * The connected app (an AI assistant over MCP, #2492) that wrote it for the
   * person: stored in `via_app` and shown beside the message.
   */
  viaApp?: string | null
  /** The credential behind viaApp ("oauth client nvc_…", "api key 12") — kept on the activity row. */
  viaRef?: string | null
  /**
   * A partner account writing through the partner doorway (partner chat): never urgent, never a
   * link preview, never the assistant; mentions only of the room's members.
   */
  partner?: { orgId: string }
}

export interface ChatRow {
  id: number
  room: string
  message: string
  sender: string | null
  sender_name: string | null
  date_created: string
  attachments: string[]
  reactions: unknown[]
  parent_id: number | null
  quote_id: number | null
  urgent: boolean
  is_system: boolean
  no_preview: boolean
  client_id: string | null
  mentions: string[]
  time_refs: TimeRef[]
  masquerade_admin?: string | null
  masquerade_admin_name?: string | null
  /** The connected app that posted it for the sender (#2492). */
  via_app?: string | null
  /** A retry that matched an earlier send — nothing was re-sent. */
  duplicate?: boolean
}

/** Optional columns written only where migration 370 has run. */
const OPTIONAL = [
  'parent_id',
  'quote_id',
  'urgent',
  'is_system',
  'no_preview',
  'client_id',
  'mentions',
  'time_refs',
  'masquerade_admin',
  // migration 478 (#2492)
  'via_app'
] as const
type OptionalCol = (typeof OPTIONAL)[number]

export async function chatColumns(): Promise<Set<OptionalCol>> {
  const out = new Set<OptionalCol>()
  const found = await Promise.all(OPTIONAL.map((c) => hasColumn('chat_messages', c)))
  OPTIONAL.forEach((c, i) => {
    if (found[i]) out.add(c)
  })
  return out
}

/** Urgent messages a person may send per hour — a bullhorn, not a habit. */
const URGENT_PER_HOUR = 5

function nameOf(u: Record<string, unknown> | null | undefined): string | null {
  if (!u) return null
  return (
    [u.first_name, u.last_name].filter(Boolean).join(' ').trim() ||
    (u.email ? String(u.email) : null)
  )
}

export function parseJsonList<T = string>(raw: unknown): T[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw as T[]
  try {
    const v = JSON.parse(String(raw))
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

// ── Memberships ─────────────────────────────────────────────────────────────

export interface MembershipPatch {
  is_muted?: boolean
  last_read_at?: Date
  notify_mode?: string | null
  archived_at?: Date | null
  starred?: boolean
  welcome_seen_at?: Date | null
  dm_emailed_at?: Date | null
}

export async function upsertMembership(
  user: string,
  room: string,
  patch: MembershipPatch
): Promise<void> {
  const existing = await db('nivaro_chat_memberships').where({ user, room }).first()
  if (existing) {
    if (Object.keys(patch).length > 0) {
      await db('nivaro_chat_memberships').where('id', existing.id).update(patch)
    }
    return
  }
  // A channel holding the assistant's ops posts only gains administrators —
  // the backstop under every join / add path (services/ops-room-guard.ts).
  const { nonAdminsFor, OPS_ONLY_CODE, OPS_ONLY_MESSAGE } = await import('./ops-room-guard.js')
  if ((await nonAdminsFor(room, [user])).length > 0)
    throw new ChatSendError(403, OPS_ONLY_MESSAGE, OPS_ONLY_CODE)
  // Partner chat: a partner account never gets a membership in an internal room, nor in another
  // organisation's outside room (services/chat-outside-rules.ts) — the backstop under every add.
  const asPartner = await partnerIdsAmong([user]).catch(() => null)
  if (asPartner === null) throw outsideError('OUTSIDE_CHECK_FAILED')
  if (asPartner.length > 0) {
    const refusedMember = await outsideMemberRefusal(room, [user])
    if (refusedMember) throw outsideError(refusedMember.code)
  }
  try {
    await db('nivaro_chat_memberships').insert({ user, room, joined_at: new Date(), ...patch })
  } catch {
    // UNIQUE(user, room) — a concurrent join raced us, which is not an error.
    if (Object.keys(patch).length > 0) {
      await db('nivaro_chat_memberships').where({ user, room }).update(patch)
    }
  }
}

export async function touchWatermark(user: string, room: string): Promise<void> {
  await upsertMembership(user, room, { last_read_at: new Date() })
}

/** Muted OR archived — either way the person asked not to be told. */
export async function isMuted(user: string, room: string): Promise<boolean> {
  const row = await db('nivaro_chat_memberships').where({ user, room }).first()
  return !!row?.is_muted || !!row?.archived_at
}

// ── Reading a message back ──────────────────────────────────────────────────

export async function loadMessage(id: number): Promise<Record<string, unknown> | undefined> {
  if (!Number.isFinite(id) || id <= 0) return undefined
  return (await db('chat_messages').where({ id }).first()) as Record<string, unknown> | undefined
}

// ── Post ────────────────────────────────────────────────────────────────────

export async function postChatMessage(
  app: FastifyInstance,
  actor: PostChatActor,
  input: PostChatInput
): Promise<ChatRow> {
  const started = Date.now()
  try {
    const row = await withClientIdClaim(app, actor, input, () => postInner(app, actor, input))
    recordChatSend(Date.now() - started)
    return row
  } catch (err) {
    if (!(err instanceof ChatSendError) || err.statusCode >= 500) {
      recordChatSendFailure(err instanceof Error ? err.message : String(err))
    }
    throw err
  }
}

// ── One send per client id (#2782) ──────────────────────────────────────────
//
// The outbox resends a message whose answer was lost, and a resend can arrive
// while the first send is still being stored. The stored-row check in
// postInner catches a retry after the first landed; this claim catches the
// overlap: the second waits for the first to finish (it then finds the row)
// instead of inserting beside it. In-process first, Redis across replicas;
// fail-open after CLAIM_WAIT_MS so a lost claim never blocks a send.

const CLAIM_TTL_MS = 30_000
const CLAIM_WAIT_MS = 10_000
const claimed = new Set<string>()

type ClaimRedis = {
  set: (...a: unknown[]) => Promise<unknown>
  del: (k: string) => Promise<unknown>
}

/** Pure: the claim key of a send, or null when it carries no client id. */
export function clientIdClaimKey(
  senderId: string | null | undefined,
  room: string,
  clientId: string | null | undefined
): string | null {
  if (!senderId || !clientId || !room) return null
  return `nvr:chatcid:${appKeyPart()}${String(senderId).toUpperCase()}:${room}:${String(clientId).slice(0, 64)}`
}

async function tryClaim(redis: ClaimRedis | undefined, key: string): Promise<boolean> {
  if (claimed.has(key)) return false
  claimed.add(key)
  if (!redis) return true
  try {
    const ok = await redis.set(key, '1', 'PX', CLAIM_TTL_MS, 'NX')
    if (ok === 'OK' || ok === true) return true
    claimed.delete(key)
    return false
  } catch {
    // Redis down: the in-process claim still covers this replica.
    return true
  }
}

export async function withClientIdClaim<T>(
  app: FastifyInstance,
  actor: PostChatActor,
  input: PostChatInput,
  fn: () => Promise<T>
): Promise<T> {
  const senderId = actor.senderId !== undefined ? actor.senderId : (actor.user?.id ?? null)
  const key = clientIdClaimKey(senderId, String(input.room ?? '').trim(), input.clientId)
  if (!key) return fn()
  const redis = (app as unknown as { redis?: ClaimRedis }).redis
  const until = Date.now() + CLAIM_WAIT_MS
  let held = await tryClaim(redis, key)
  while (!held && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200))
    held = await tryClaim(redis, key)
  }
  try {
    return await fn()
  } finally {
    if (held) {
      claimed.delete(key)
      await redis?.del(key).catch(() => {})
    }
  }
}

/** Announcement channels: only the owner and admins start a top-level message. */
async function announceRefusal(
  room: string,
  senderId: string | null,
  isAdmin: boolean
): Promise<ChatSendError | null> {
  const parsedRoom = parseRoom(room)
  if (parsedRoom.kind !== 'channel' && parsedRoom.kind !== 'global') return null
  const ch = (
    parsedRoom.kind === 'global'
      ? await generalChannel()
      : await channelByKey(parsedRoom.channelKey ?? '')
  ) as (Record<string, unknown> & { created_by?: string | null }) | undefined
  if (!ch?.announce) return null
  const owner = String(ch.created_by ?? '').toUpperCase() === String(senderId).toUpperCase()
  if (owner || isAdmin) return null
  return new ChatSendError(
    403,
    'Only the channel owner and admins post here. Reply in a thread instead.',
    'ANNOUNCE_ONLY'
  )
}

/**
 * Would postChatMessage accept a top-level message from this person in this room? The same
 * visibility and announce rules, without sending (huddle notes check every writer, #2854).
 */
export async function chatPostRefusal(
  user: User,
  room: string,
  isAdmin: boolean
): Promise<ChatSendError | null> {
  if (!(await canSeeRoom(user, room))) {
    return new ChatSendError(403, 'That conversation is not available to you')
  }
  return announceRefusal(room, user.id, isAdmin)
}

async function postInner(
  app: FastifyInstance,
  actor: PostChatActor,
  input: PostChatInput
): Promise<ChatRow> {
  const room = String(input.room ?? '').trim()
  const message = String(input.message ?? '')
    .replace(/\s+$/, '')
    .replace(/^\n+/, '')
    .slice(0, 8000)
  const attachments = (Array.isArray(input.attachments) ? input.attachments : [])
    .map(String)
    .filter((a) => /^[0-9a-f-]{36}$/i.test(a))
    .slice(0, 10)
  if (!room || (!message.trim() && attachments.length === 0)) {
    throw new ChatSendError(400, 'room and message are required')
  }
  // Attach only files the sender can open: a stored id must never name someone
  // else's file (file-access.ts — admins and the uploader pass).
  if (attachments.length > 0 && actor.user && !actor.system) {
    if (actor.partner) {
      // Partner chat: the person's own upload, or a file a message in one of their outside rooms
      // already carries (services/partner/chat-files.ts) — never any other file.
      const { partnerChatFilesRefused } = await import('./partner/chat-files.js')
      if ((await partnerChatFilesRefused(actor.user, attachments, { ownUploads: true })).length)
        throw new ChatSendError(400, 'An attachment is a file you cannot open')
    } else {
      const { unreadableFileIds } = await import('./file-access.js')
      const caller = { user: actor.user, isAdmin: !!actor.isAdmin, workspaceId: null }
      if ((await unreadableFileIds(attachments, caller as never)).length > 0)
        throw new ChatSendError(400, 'An attachment is a file you cannot open')
    }
  }
  const user = actor.user
  if (!actor.skipVisibility) {
    if (!user) throw new ChatSendError(403, 'That conversation is not available to you')
    if (!(await canSeeRoom(user, room))) {
      throw new ChatSendError(403, 'That conversation is not available to you')
    }
  }
  const cols = await chatColumns()
  const senderId = actor.senderId !== undefined ? actor.senderId : (user?.id ?? null)
  const viaApp = actor.viaApp ? String(actor.viaApp).trim().slice(0, 60) || null : null
  const baseSenderName =
    actor.senderName !== undefined
      ? actor.senderName
      : nameOf(user as unknown as Record<string, unknown>)
  // Where migration 478 has not run, the app's name rides the sender name so the
  // message still says who wrote it.
  const senderName =
    viaApp && !cols.has('via_app')
      ? `${baseSenderName ?? 'Someone'} (via app · ${viaApp})`
      : baseSenderName
  const system = !!actor.system
  const clientId = input.clientId ? String(input.clientId).slice(0, 64) : null

  // A retry of a send that already landed returns the stored row.
  if (clientId && cols.has('client_id') && senderId) {
    const prior = (await db('chat_messages')
      .where({ client_id: clientId, room })
      .whereRaw(`UPPER(${castText(db, 'sender', 36)}) = ?`, [String(senderId).toUpperCase()])
      .first()) as Record<string, unknown> | undefined
    if (prior) return { ...toRow(prior), duplicate: true }
  }

  // Partner chat: outside-room rules at send time (reach lost, organisation off, a partner in an
  // internal room or DM) — for every writer, the doorway included.
  const outsideRefused = await outsideSendRefusal(room, senderId)
  if (outsideRefused) throw outsideRefused
  const outside = OUTSIDE_ROOM_RE.test(room) ? await outsideRoomOf(room).catch(() => null) : null
  if (actor.partner && input.urgent)
    throw new ChatSendError(400, 'Urgent messages are not available here.', 'URGENT_NOT_ALLOWED')

  // Thread and quote targets load as the sender may see them: an assistant
  // ops post does not exist for a sender who is not an administrator
  // (services/ops-room-guard.ts). A platform line (no user) sees everything.
  const { loadVisibleMessage } = await import('./ops-room-guard.js')
  const senderMaySeeOps = async () => {
    if (!user) return true
    const { isActiveAdmin } = await import('./ops-assistant.js')
    return isActiveAdmin(String(user.id))
  }

  // Thread replies always hang off the root, never off another reply.
  let parentId: number | null = null
  if (input.parentId != null && cols.has('parent_id')) {
    const parent = await loadVisibleMessage(Number(input.parentId), await senderMaySeeOps())
    if (!parent || String(parent.room) !== room) {
      throw new ChatSendError(400, 'That thread is not in this conversation')
    }
    if (parent.deleted_at && !parent.parent_id) {
      // A removed root still holds its thread together — replies may continue.
    }
    parentId = parent.parent_id ? Number(parent.parent_id) : Number(parent.id)
  }
  let quoteId: number | null = null
  if (input.quoteId != null && cols.has('quote_id')) {
    const quoted = await loadVisibleMessage(Number(input.quoteId), await senderMaySeeOps())
    if (!quoted || String(quoted.room) !== room) {
      throw new ChatSendError(400, 'You can only quote a message from this conversation')
    }
    quoteId = Number(quoted.id)
  }

  // Announcement channels: members read, react and reply in threads.
  const parsedRoom = parseRoom(room)
  if (!system && !parentId) {
    const refused = await announceRefusal(room, senderId, !!actor.isAdmin)
    if (refused) throw refused
  }

  // Urgent: rate-limited per sender, and never from a platform line.
  let urgent = !!input.urgent && !system && cols.has('urgent')
  if (urgent && senderId) {
    const recent = (await db('chat_messages')
      .where({ urgent: true })
      .whereRaw(`UPPER(${castText(db, 'sender', 36)}) = ?`, [String(senderId).toUpperCase()])
      .where('date_created', '>=', new Date(Date.now() - 3600_000))
      .count({ n: 'id' })
      .first()) as { n?: number | string } | undefined
    if (Number(recent?.n ?? 0) >= URGENT_PER_HOUR) {
      throw new ChatSendError(
        429,
        `You have sent ${URGENT_PER_HOUR} urgent messages in the last hour. Send it as a normal message, or wait a little.`,
        'URGENT_RATE_LIMITED'
      )
    }
  }
  if (!senderId) urgent = false

  // Mentions: only ids that are real people, capped.
  let mentionIds = [
    ...new Set((input.mentions ?? []).map((m) => String(m).toUpperCase()).filter(Boolean))
  ].slice(0, 20)
  if (mentionIds.length > 0) {
    if (outside) {
      // An outside room: only its members can be named.
      const members = new Set(
        (
          (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
            user: unknown
          }>
        ).map((m) => String(m.user).toUpperCase())
      )
      mentionIds = mentionIds.filter((m) => members.has(m))
    } else {
      let partners: string[]
      try {
        partners = await partnerIdsAmong(mentionIds)
      } catch {
        throw outsideError('OUTSIDE_CHECK_FAILED')
      }
      if (partners.length > 0) throw outsideError('PARTNER_NOT_IN_INTERNAL_ROOMS')
    }
  }
  const noPreview = !!input.noPreview || !!actor.partner

  // Times, read in the sender's own zone.
  let timeRefs: TimeRef[] = []
  if (cols.has('time_refs') && message && !system) {
    try {
      const { userTimeZone } = await import('./user-time.js')
      timeRefs = parseTimeRefs(message, await userTimeZone(user))
    } catch {
      timeRefs = []
    }
  }

  const masq = actor.masqueradeAdminId ?? null
  const now = new Date()
  const insert: Record<string, unknown> = {
    room,
    message,
    sender: senderId,
    sender_name: senderName,
    date_created: now,
    attachments: attachments.length ? JSON.stringify(attachments) : null
  }
  if (cols.has('masquerade_admin') && masq) insert.masquerade_admin = masq
  if (cols.has('parent_id') && parentId) insert.parent_id = parentId
  if (cols.has('quote_id') && quoteId) insert.quote_id = quoteId
  if (cols.has('urgent') && urgent) insert.urgent = true
  if (cols.has('is_system') && system) insert.is_system = true
  if (cols.has('no_preview') && noPreview) insert.no_preview = true
  if (cols.has('client_id') && clientId) insert.client_id = clientId
  if (cols.has('mentions') && mentionIds.length) insert.mentions = JSON.stringify(mentionIds)
  if (cols.has('time_refs') && timeRefs.length) insert.time_refs = JSON.stringify(timeRefs)
  if (cols.has('via_app') && viaApp) insert.via_app = viaApp

  const [inserted] = await db('chat_messages').insert(insert).returning('id')
  const id = Number(
    typeof inserted === 'object' && inserted !== null ? (inserted as { id: number }).id : inserted
  )

  let masqName: string | null = null
  if (masq) {
    const a = (await db('nivaro_users')
      .where({ id: masq })
      .first('first_name', 'last_name', 'email')) as Record<string, unknown> | undefined
    masqName = nameOf(a)
  }

  const row: ChatRow = {
    id,
    room,
    message,
    sender: senderId,
    sender_name: senderName,
    date_created: now.toISOString(),
    attachments,
    reactions: [],
    parent_id: parentId,
    quote_id: quoteId,
    urgent,
    is_system: system,
    no_preview: noPreview,
    client_id: clientId,
    mentions: mentionIds,
    time_refs: timeRefs,
    masquerade_admin: masq,
    masquerade_admin_name: masqName,
    via_app: viaApp
  }

  // chat_messages is accountability='activity'; this raw insert bypasses the
  // items hooks, so write the activity row it would have produced.
  void logActivity({
    action: 'create',
    user: senderId,
    collection: 'chat_messages',
    item: String(id),
    comment: `room ${room}${parentId ? ` · thread ${parentId}` : ''}${urgent ? ' · urgent' : ''}${viaApp ? ` · via app ${viaApp}${actor.viaRef ? ` (${actor.viaRef})` : ''}` : ''}`
  })
  if (urgent) {
    void logActivity({
      action: 'chat-urgent',
      user: senderId,
      collection: 'chat_messages',
      item: String(id),
      comment: `room ${room}`
    })
  }

  // Live delivery: the room, plus both DM participants' own rooms (the
  // recipient of a brand-new DM has not joined a room they don't know of).
  app.io?.to(tenantScopedRoom(`chat:${room}`)).emit('chat:message', row)
  // Partner chat: the partner streams of an outside room's organisation (ids only).
  void announceOutsideChat(room, 'message', senderId)
  if (parsedRoom.kind === 'dm') {
    for (const p of parsedRoom.participants ?? []) app.io?.to(`user:${p}`).emit('chat:message', row)
  }
  // rt5 #9: a record's room — its open record pages re-read their unread count (ids only).
  if (parsedRoom.kind === 'entity') {
    void import('./record-chat-live.js').then((m) => m.announceRecordChat(room)).catch(() => {})
  }

  // rt7 #18: a message naming a record by its token pings that record's open pages (ids only).
  if (!system) {
    void import('./record-chat-mentions.js').then((m) => m.announceRecordMentions(message))
  }

  // Search by meaning (#2354): index the words, never blocking the send.
  if (!system) {
    void import('./chat-semantic.js').then((m) => m.indexChatMessage(id, room, message, system))
  }

  if (!system && senderId) {
    void fanOut(app, actor, row, parsedRoom, outside).catch((err) =>
      app.log.warn({ err, room }, 'chat fan-out failed')
    )
    // Sending is also reading; writing in an archived room brings it back.
    if (user && String(user.id).toUpperCase() === String(senderId).toUpperCase()) {
      await touchWatermark(String(senderId), room)
      // The unsent text is now a message (#2474) — drop the synced draft everywhere.
      if (!row.parent_id) {
        void import('./chat-drafts.js')
          .then((m) => m.clearDraft(String(senderId), room))
          .catch(() => {})
      }
      await db('nivaro_chat_memberships')
        .where({ user: String(senderId), room })
        .whereNotNull('archived_at')
        .update({ archived_at: null })
        .catch(() => {})
    }
  }
  return row
}

export function toRow(r: Record<string, unknown>): ChatRow {
  return {
    id: Number(r.id),
    room: String(r.room),
    message: r.deleted_at ? '' : String(r.message ?? ''),
    sender: r.sender ? String(r.sender) : null,
    sender_name: r.sender_name ? String(r.sender_name) : null,
    date_created: new Date(String(r.date_created)).toISOString(),
    attachments: r.deleted_at ? [] : parseJsonList(r.attachments),
    reactions: [],
    parent_id: r.parent_id ? Number(r.parent_id) : null,
    quote_id: r.quote_id ? Number(r.quote_id) : null,
    urgent: !!r.urgent,
    is_system: !!r.is_system,
    no_preview: !!r.no_preview,
    client_id: r.client_id ? String(r.client_id) : null,
    mentions: parseJsonList(r.mentions),
    time_refs: parseJsonList<TimeRef>(r.time_refs),
    via_app: r.via_app ? String(r.via_app) : null
  }
}

// ── Fan-out (after the row is stored; never fails the send) ─────────────────

async function fanOut(
  app: FastifyInstance,
  actor: PostChatActor,
  row: ChatRow,
  parsedRoom: ReturnType<typeof parseRoom>,
  outside: import('./chat-outside.js').OutsideRoom | null = null
): Promise<void> {
  const { notifyUser } = await import('./notification-channels.js')
  const room = row.room
  const senderId = String(row.sender)
  const senderName = row.sender_name
  const text = row.message
  const told = new Set<string>([senderId.toUpperCase()])
  // Partner accounts get only partner-category notices (services/partner/chat-notify.ts tells
  // them about outside-room messages): the staff notices below never name one.
  const { partnerAccountIdsOrNull } = await import('./partner-accounts.js')
  for (const p of (await partnerAccountIdsOrNull()) ?? []) told.add(p)
  let outsideMembers: string[] = []
  if (outside) {
    // Partner people of the room hear about it as partner notices (never the staff ones below).
    void import('./partner/chat-notify.js')
      .then((m) => m.notifyPartnersOfChat(app, row, outside))
      .catch(() => {})
    // The list may be stale or unread: an outside room's own partner people are read here, and
    // when even that fails nobody in the room gets a staff notice.
    outsideMembers = (
      (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
        user: unknown
      }>
    ).map((m) => String(m.user).toUpperCase())
    try {
      for (const p of await partnerIdsAmong(outsideMembers)) told.add(p)
    } catch {
      for (const m of outsideMembers) told.add(m)
    }
  }

  // ── DMs: push (grouped per room, inline reply), OOO auto-reply, email fallback. An outside DM
  // (partner chat, review I-2) does the same for its STAFF side: `told` already holds every
  // partner account, so a partner peer is never picked (partners hear as partners, above).
  const dmPeer =
    parsedRoom.kind === 'dm'
      ? (parsedRoom.participants ?? []).find((p) => p !== senderId.toUpperCase())
      : outside?.kind === 'outside_dm'
        ? outsideMembers.find((m) => !told.has(m))
        : undefined
  if (dmPeer) {
    const peer = dmPeer
    if (row.urgent) {
      told.add(peer)
      await notifyUser(app, peer, {
        subject: `Critical: urgent message from ${senderName ?? 'someone'}`,
        message: text.slice(0, 300) || 'Sent an attachment',
        category: 'mentions',
        always_inbox: true,
        sender: senderId,
        collection: '__chat__',
        item: room
      }).catch(() => {})
    } else if (!(await isMuted(peer, room))) {
      const { sendWebPush } = await import('./web-push.js')
      void sendWebPush(peer, {
        title: senderName ?? 'New message',
        body: text.slice(0, 200) || 'Sent an attachment',
        tag: `chat-${room}`,
        room,
        url: await linkTo('chat', { room }, { recipientUserId: peer }).catch(() => null),
        reply_token: await mintReplyToken(app, peer, room)
      })
    }
    void outOfOfficeReply(app, room, peer, outside)
    scheduleEmailFallback(app, peer, room)
  }

  // ── Group DMs: urgent reaches every member
  if (parsedRoom.kind === 'channel' && row.urgent) {
    const ch = await channelByKey(parsedRoom.channelKey ?? '')
    if (ch?.is_direct) {
      const members = (await db('nivaro_chat_memberships')
        .where({ room })
        .select('user')) as Array<{ user: string }>
      for (const m of members.slice(0, 50)) {
        const uid = String(m.user).toUpperCase()
        if (told.has(uid)) continue
        told.add(uid)
        await notifyUser(app, m.user, {
          subject: `Critical: urgent message from ${senderName ?? 'someone'}`,
          message: text.slice(0, 300),
          category: 'mentions',
          always_inbox: true,
          sender: senderId,
          collection: '__chat__',
          item: room
        }).catch(() => {})
      }
    }
  }

  // ── @channel / @here: channel rooms only, owner or admin
  const bullhorn = /(^|\s)@channel\b/.test(text)
    ? 'channel'
    : /(^|\s)@here\b/.test(text)
      ? 'here'
      : null
  if (bullhorn && parsedRoom.kind === 'channel') {
    const ch = (await db('nivaro_chat_channels').where({ key: parsedRoom.channelKey }).first()) as
      | { created_by?: string | null; name?: string; mention_policy?: string | null }
      | undefined
    const allowed = mayBroadcastMention(
      { created_by: ch?.created_by ?? null, mention_policy: ch?.mention_policy as MentionPolicy },
      { id: senderId, isAdmin: actor.isAdmin }
    )
    if (allowed) {
      let members = (
        (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
          user: string
        }>
      ).map((m) => String(m.user))
      if (bullhorn === 'here') {
        const online = await onlineUserIds(members)
        members = members.filter((m) => online.has(m.toUpperCase()))
      }
      const { buildMentionMail } = await import('./mail-builders.js')
      const built = await buildMentionMail({
        senderId,
        senderName,
        room,
        message: text,
        channelWide: true
      }).catch(() => null)
      for (const m of members.slice(0, 300)) {
        const uid = m.toUpperCase()
        if (told.has(uid)) continue
        if (await isMuted(m, room)) continue
        told.add(uid)
        await notifyUser(app, m, {
          subject: `@${bullhorn} in ${ch?.name ?? parsedRoom.channelKey}`,
          category: 'mentions',
          message: `${senderName ?? 'Someone'}: ${text.slice(0, 300)}`,
          sender: senderId,
          collection: '__chat__',
          item: room,
          ...(built ? { template: built.template, template_data: built.data } : {})
        }).catch(() => {})
      }
    }
  }

  // ── Explicit mentions: only people who can see the room and haven't muted it
  for (const target of row.mentions) {
    if (told.has(target.toUpperCase())) continue
    const targetUser = (await db('nivaro_users').where('id', target).first()) as User | undefined
    if (!targetUser) continue
    if (!(await canSeeRoom(targetUser, room))) continue
    if (!row.urgent && (await isMuted(target, room))) continue
    told.add(target.toUpperCase())
    const { buildMentionMail } = await import('./mail-builders.js')
    const built = await buildMentionMail({ senderId, senderName, room, message: text }).catch(
      () => null
    )
    const { renderNotificationTemplate } = await import('./notification-templates.js')
    const templated = await renderNotificationTemplate('chat_mention', {
      actor: senderName ?? 'Someone',
      room,
      text: text.slice(0, 300)
    }).catch(() => null)
    await notifyUser(app, target, {
      subject: row.urgent
        ? `Critical: urgent mention from ${senderName ?? 'someone'}`
        : (templated?.subject ?? `${senderName ?? 'Someone'} mentioned you in chat`),
      message: templated?.message || text.slice(0, 300),
      category: 'mentions',
      always_inbox: true,
      sender: senderId,
      collection: '__chat__',
      item: room,
      ...(built ? { template: built.template, template_data: built.data } : {})
    }).catch(() => {})
  }

  // ── Thread replies tell the root's author and everyone who replied before
  if (row.parent_id) {
    const root = await loadMessage(row.parent_id)
    const repliers = (await db('chat_messages')
      .where({ parent_id: row.parent_id })
      .whereNotNull('sender')
      .distinct('sender')) as Array<{ sender: string }>
    const followers = [
      ...new Set(
        [root?.sender, ...repliers.map((r) => r.sender)]
          .filter(Boolean)
          .map((s) => String(s).toUpperCase())
      )
    ]
    for (const f of followers.slice(0, 30)) {
      if (told.has(f)) continue
      const u = (await db('nivaro_users').where('id', f).first()) as User | undefined
      if (!u || !(await canSeeRoom(u, room)) || (await isMuted(f, room))) continue
      told.add(f)
      const mine = String(root?.sender ?? '').toUpperCase() === f
      await notifyUser(app, f, {
        subject: mine
          ? `${senderName ?? 'Someone'} replied to your message`
          : `${senderName ?? 'Someone'} replied in a thread you are in`,
        message: text.slice(0, 300),
        category: 'mentions',
        sender: senderId,
        collection: '__chat__',
        item: room
      }).catch(() => {})
    }
  }

  // ── The assistant
  const { botUserId, chatBotName, handleBotMention, mentionsBot } = await import('./chat-bot.js')
  const botName = await chatBotName()
  const bot = botName ? (await botUserId().catch(() => null))?.toUpperCase() : null
  if (
    botName &&
    text &&
    actor.user &&
    !actor.partner &&
    !outside &&
    senderId.toUpperCase() !== bot
  ) {
    if (mentionsBot(text, botName)) {
      void handleBotMention(app, actor.user, room, text)
    } else if (parsedRoom.kind === 'dm' && bot && (parsedRoom.participants ?? []).includes(bot)) {
      void handleBotMention(app, actor.user, room, text)
    }
  }

  // ── Flow trigger (#971): people's messages only — never the bot's, which
  // would let a flow that posts into a room trigger itself.
  if (senderId.toUpperCase() !== bot) {
    const { emitTrigger } = await import('../flows/registry.js')
    emitTrigger(
      'chat-message',
      {
        room,
        room_kind: parsedRoom.kind,
        room_prefix: parsedRoom.kind === 'entity' ? (parsedRoom.prefix ?? null) : null,
        room_token: parsedRoom.kind === 'entity' ? (parsedRoom.token ?? null) : null,
        // Partner chat: a room shared with an outside organisation says so (and which one).
        outside: !!outside,
        partner_org_id: outside?.orgId ?? null,
        message_id: row.id,
        parent_id: row.parent_id,
        sender: senderId,
        sender_name: senderName,
        text,
        has_attachments: row.attachments.length > 0,
        urgent: row.urgent
      },
      app.log,
      senderId
    )
  }
}

/**
 * People online right now among `ids` — the Online list's rules (services/online-now.ts): a
 * closing tab no longer hides someone whose other tabs are open, and machine accounts and
 * "Appear away" never count (realtime audit M8).
 */
async function onlineUserIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { onlineNow } = await import('./online-now.js')
  return onlineNow(ids.slice(0, 500))
}

/** How long a push notification's Reply token works (security audit Low: was 3 days, reusable). */
export const REPLY_TOKEN_TTL_S = 24 * 3600

/** One-time token a push notification's inline Reply posts with (#956). */
export async function mintReplyToken(
  app: FastifyInstance,
  user: string,
  room: string
): Promise<string | null> {
  const redis = (app as unknown as { redis?: { set: (...a: unknown[]) => Promise<unknown> } }).redis
  if (!redis) return null
  const token = randomUUID()
  // On a Hub shared deployment the token names its app (`t`): one Redis serves every app there,
  // and a copied app has the same people and rooms (Hub phase 6 Task 12).
  const t = appCredentialTag()
  try {
    await redis.set(
      `nvr:chatreply:${token}`,
      JSON.stringify({ user, room, ...(t !== undefined ? { t } : {}) }),
      'EX',
      REPLY_TOKEN_TTL_S
    )
    return token
  } catch {
    return null
  }
}

export async function redeemReplyToken(
  app: FastifyInstance,
  token: string
): Promise<{ user: string; room: string } | null> {
  const redis = (
    app as unknown as {
      redis?: {
        get: (k: string) => Promise<string | null>
        getdel: (k: string) => Promise<string | null>
      }
    }
  ).redis
  if (!redis || !/^[0-9a-f-]{36}$/i.test(token)) return null
  try {
    // One reply per notification: the token is spent as it is read (a copied or intercepted
    // notification payload cannot post again as its recipient).
    // On a Hub shared deployment another app's token (or one naming no app) is refused before
    // it is spent, so a request that reached the wrong app's host cannot burn it.
    const key = `nvr:chatreply:${token}`
    if (appCredentialTag() !== undefined) {
      const peek = await redis.get(key)
      if (!peek) return null
      if (appCredentialRefused((JSON.parse(peek) as { t?: unknown }).t)) return null
    }
    const raw = await redis.getdel(key)
    if (!raw) return null
    const { t, ...claim } = JSON.parse(raw) as { user: string; room: string; t?: unknown }
    if (appCredentialRefused(t)) return null
    return claim
  } catch {
    return null
  }
}

// ── Out-of-office auto-reply ────────────────────────────────────────────────

async function outOfOfficeReply(
  app: FastifyInstance,
  room: string,
  peer: string,
  outside: import('./chat-outside.js').OutsideRoom | null = null
): Promise<void> {
  try {
    const p = (await db('nivaro_users')
      .where({ id: peer })
      .first('id', 'first_name', 'last_name', 'is_out_of_office', 'ooo_end', 'delegate_id')) as
      | Record<string, unknown>
      | undefined
    if (!p?.is_out_of_office) return
    const recent = await db('chat_messages')
      .where({ room, sender: peer })
      .where('message', likeOp(db), '%(automatic out-of-office reply)%')
      .where('date_created', '>=', new Date(Date.now() - 24 * 3600e3))
      .first('id')
    if (recent) return
    let delegateName = ''
    // An outside DM (review I-2): the reply is read by a partner person, so a delegate is named
    // only when that organisation may reach them (an unknown answer names nobody).
    const mayName =
      !outside ||
      (p.delegate_id != null &&
        (await reachBatch()
          .reachableAmong(outside.orgId, [String(p.delegate_id)])
          .then((s) => s.has(String(p.delegate_id).toUpperCase()))
          .catch(() => false)))
    if (p.delegate_id && mayName) {
      const d = (await db('nivaro_users')
        .where({ id: p.delegate_id })
        .first('first_name', 'last_name', 'email')) as Record<string, unknown> | undefined
      delegateName = nameOf(d) ?? ''
    }
    const pName = nameOf(p) || 'This person'
    const until = p.ooo_end ? ` until ${String(p.ooo_end).slice(0, 10)}` : ''
    const autoText = `${pName} is out of office${until}.${
      delegateName ? ` Reach out to ${delegateName} in the meantime.` : ''
    } (automatic out-of-office reply)`
    const [ins] = await db('chat_messages')
      .insert({
        room,
        message: autoText,
        sender: peer,
        sender_name: pName,
        date_created: new Date()
      })
      .returning('id')
    const autoId = typeof ins === 'object' && ins !== null ? (ins as { id: number }).id : ins
    app.io?.to(tenantScopedRoom(`chat:${room}`)).emit('chat:message', {
      id: autoId,
      room,
      message: autoText,
      sender: peer,
      sender_name: pName,
      date_created: new Date().toISOString(),
      attachments: [],
      reactions: []
    })
    // The organisation's partner streams (ids only), like any message in an outside room.
    if (outside) void announceOutsideChat(room, 'message', peer)
  } catch {
    /* auto-reply is best-effort */
  }
}

// ── Email fallback for unread DMs (#965) ────────────────────────────────────

export const DM_EMAIL_AFTER_MS = 30 * 60_000

function scheduleEmailFallback(app: FastifyInstance, user: string, room: string): void {
  const t = setTimeout(() => {
    void emailUnreadDm(app, user, room).catch(() => {})
  }, DM_EMAIL_AFTER_MS + 5_000)
  t.unref?.()
}

function prefsOf(raw: unknown): Record<string, unknown> {
  if (!raw) return {}
  if (typeof raw === 'object') return raw as Record<string, unknown>
  try {
    return JSON.parse(String(raw)) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * Email one person about a DM they have not read for 30 minutes — once per
 * unread stretch (the claim is `dm_emailed_at` older than the first unread
 * message). Opt-in per person; quiet hours and mail test mode apply.
 */
export async function emailUnreadDm(
  _app: FastifyInstance,
  user: string,
  room: string
): Promise<boolean> {
  if (!(await hasColumn('nivaro_chat_memberships', 'dm_emailed_at'))) return false
  const u = (await db('nivaro_users')
    .where({ id: user })
    .first('id', 'email', 'first_name', 'status', 'preferences')) as
    | Record<string, unknown>
    | undefined
  if (!u?.email || u.status === 'suspended') return false
  if (prefsOf(u.preferences).chat_email_fallback !== true) return false
  const membership = (await db('nivaro_chat_memberships').where({ user, room }).first()) as
    | Record<string, unknown>
    | undefined
  if (membership?.is_muted || membership?.archived_at) return false
  const readAt = membership?.last_read_at ? new Date(String(membership.last_read_at)) : null
  const unread = (await db('chat_messages')
    .where({ room })
    .whereNull('deleted_at')
    .whereRaw(`UPPER(${castText(db, 'sender', 36)}) <> ?`, [String(user).toUpperCase()])
    .modify((q) => {
      if (readAt) q.where('date_created', '>', readAt)
    })
    .where('date_created', '>=', new Date(Date.now() - 24 * 3600_000))
    .orderBy('id', 'asc')
    .limit(20)
    .select('id', 'sender_name', 'message', 'date_created')) as Array<Record<string, unknown>>
  if (unread.length === 0) return false
  const first = new Date(String(unread[0].date_created))
  if (Date.now() - first.getTime() < DM_EMAIL_AFTER_MS) return false
  const emailedAt = membership?.dm_emailed_at ? new Date(String(membership.dm_emailed_at)) : null
  if (emailedAt && emailedAt >= first) return false

  // Claim: only one deliverer (timer or sweep) wins the stretch.
  await upsertMembership(user, room, {})
  const claimed = Number(
    await db('nivaro_chat_memberships')
      .where({ user, room })
      .andWhere((q) => q.whereNull('dm_emailed_at').orWhere('dm_emailed_at', '<', first))
      .update({ dm_emailed_at: new Date() })
  )
  if (!claimed) return false

  const who = String(unread[unread.length - 1].sender_name ?? 'Someone')
  const esc = (s: string) =>
    s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  const lines = unread
    .slice(-8)
    .map(
      (m) =>
        `<p style="margin:0 0 8px"><strong>${esc(String(m.sender_name ?? 'Someone'))}</strong>: ${esc(
          String(m.message ?? '').slice(0, 400)
        )}</p>`
    )
    .join('')
  const { linkTo } = await import('./app-links.js').catch(() => ({ linkTo: null }))
  let url: string | null = null
  try {
    url = linkTo ? await linkTo('chat', { room }, { recipientUserId: user }) : null
  } catch {
    url = null
  }
  const { sendRawMail } = await import('./mail.js')
  await sendRawMail({
    // No retry of its own: a temporary SMTP failure resends by itself (536).
    autoRetry: true,
    to: String(u.email),
    subject: `${who} sent you ${unread.length === 1 ? 'a message' : `${unread.length} messages`}`,
    title: 'Unread messages',
    html: `${lines}${url ? `<p style="margin:16px 0 0"><a href="${esc(url)}">Open the conversation</a></p>` : ''}`,
    category: 'mentions',
    why: 'You turned on email for direct messages you have not read for 30 minutes.',
    // Tagged as chat mail: its body quotes a DM, so the mail log and delivery
    // analytics withhold it outside the logged compliance view.
    collection: '__chat__',
    item: room,
    template: 'chat_dm_fallback'
  })
  void logActivity({
    action: 'chat-dm-email-fallback',
    user,
    collection: 'chat_messages',
    item: String(unread[unread.length - 1].id),
    comment: `room ${room}`
  })
  return true
}

/** The sweep: DMs whose recipient opted in and has unread for 30+ minutes. */
export async function sweepDmEmailFallback(app: FastifyInstance): Promise<number> {
  const people = (await db('nivaro_users')
    .where('preferences', likeOp(db), '%"chat_email_fallback":true%')
    .whereNot('status', 'suspended')
    .select('id')
    .catch(() => [])) as Array<{ id: string }>
  let sent = 0
  const since = new Date(Date.now() - 24 * 3600_000)
  const until = new Date(Date.now() - DM_EMAIL_AFTER_MS)
  for (const p of people.slice(0, 500)) {
    const uid = String(p.id).toUpperCase()
    const rooms = (await db('chat_messages')
      .distinct('room')
      .where('room', likeOp(db), 'dm:%')
      .andWhere((q) =>
        q.where('room', likeOp(db), `dm:${uid}:%`).orWhere('room', likeOp(db), `dm:%:${uid}`)
      )
      .where('date_created', '>=', since)
      .where('date_created', '<=', until)
      .then((rows) => (rows as Array<{ room: string }>).map((r) => String(r.room)))) as string[]
    for (const room of [...new Set(rooms)]) {
      if (await emailUnreadDm(app, p.id, room).catch(() => false)) sent++
    }
  }
  return sent
}

// ── Message history ──────────────────────────────────────────────────────────

/**
 * Keep the text and attachments of a message as they were BEFORE an edit or
 * delete. version = max(version) + 1 for that message; the first change stores
 * the original send as version 1. Admin-only — never read by room endpoints.
 */
export async function recordMessageVersion(
  msg: Record<string, unknown>,
  reason: 'edit' | 'delete',
  changedBy: string | null,
  conn: Knex | Knex.Transaction = db
): Promise<void> {
  const messageId = Number(msg.id)
  const last = (await conn('nivaro_chat_message_history')
    .where({ message_id: messageId })
    .max({ v: 'version' })
    .first()) as { v?: number | string | null } | undefined
  await conn('nivaro_chat_message_history').insert({
    message_id: messageId,
    version: Number(last?.v ?? 0) + 1,
    text: String(msg.message ?? ''),
    attachments: msg.attachments == null ? null : String(msg.attachments),
    changed_at: new Date(),
    changed_by: changedBy,
    reason
  })
}

/**
 * Serialise a change to one message: lock the row, version what is stored NOW
 * (not what the request loaded earlier), and apply the update — all in one
 * transaction so concurrent edits/deletes each record the text they replaced.
 * `apply` returns false to skip the change (nothing is versioned then).
 */
export async function changeChatMessage(
  messageId: number,
  reason: 'edit' | 'delete',
  changedBy: string | null,
  apply: (trx: Knex.Transaction, current: Record<string, unknown>) => Promise<boolean>
): Promise<boolean> {
  return db.transaction(async (trx) => {
    const current = (await trx('chat_messages').where('id', messageId).forUpdate().first()) as
      | Record<string, unknown>
      | undefined
    if (!current) return false
    if (reason === 'edit' && current.deleted_at) return false
    if (reason === 'delete' && current.deleted_at) return apply(trx, current)
    await recordMessageVersion(current, reason, changedBy, trx)
    return apply(trx, current)
  })
}

/**
 * Delete history older than nivaro_settings.chat_history_retention_days
 * (NULL = 90, 0 = keep forever). Returns the number of rows deleted.
 */
export async function pruneChatMessageHistory(): Promise<number> {
  const s = (await db('nivaro_settings')
    .where({ id: 1 })
    .first('chat_history_retention_days')
    .catch(() => null)) as { chat_history_retention_days?: number | null } | null
  if (!s) return 0
  const raw = s.chat_history_retention_days
  const days = raw == null ? 90 : Number(raw)
  if (!Number.isFinite(days) || days <= 0) return 0
  const cutoff = new Date(Date.now() - days * 86_400_000)
  return (await db('nivaro_chat_message_history').where('changed_at', '<', cutoff).del()) as number
}
