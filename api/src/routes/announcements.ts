import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { checkAudienceConfirm, logAudienceConfirm } from '../services/audience-gate.js'
import { ANNOUNCEMENTS_POST } from '../services/core-permissions/ai-comms-reports.js'
import {
  type MomentCard,
  momentCard,
  momentEmailHtml,
  momentLine,
  parseMomentMs
} from '../services/help-video-moments.js'
import { isUuid, type VideoRow, viewerMaySee } from '../services/help-videos.js'
import { sendRawMail } from '../services/mail.js'
import { notifyUser } from '../services/notification-channels.js'
import { partnerAccountIdsOrNull } from '../services/partner-accounts.js'
import { announceToTenant } from '../services/record-events.js'
import { sendSms } from '../services/sms.js'
import { emitToUserRoom } from '../services/user-sync.js'

/**
 * Broadcasts — admin-authored messages to a chosen audience over any mix of
 * channels: an in-app BANNER (persistent until dismissed/expired), an in-app
 * inbox MESSAGE, EMAIL, and SMS (offered only when a provider is configured).
 * The audience is roles, scope-dimension values (the Bulk Message zones
 * model), explicit users, or everyone. Delivery channels resolve recipients
 * at SEND time; the banner filters its viewers at READ time with the same
 * audience rules, so someone who joins Zone 1 tomorrow still sees a live
 * Zone-1 banner.
 */

const CHANNELS = ['banner', 'message', 'email', 'sms', 'login'] as const
type Channel = (typeof CHANNELS)[number]

/** One audience group: ANDed scope conditions ({region: [2], category: [35]}
 *  = "Region 2 AND Category 35"). Multiple groups OR together. */
type AudienceGroup = Record<string, Array<string | number>>

interface Audience {
  roles?: string[]
  groups?: AudienceGroup[]
  /** Legacy single-dimension form — normalized into one group. */
  dimension?: string
  values?: Array<string | number>
  user_ids?: string[]
}

function normalizeGroups(aud: Audience): AudienceGroup[] {
  const groups = (Array.isArray(aud.groups) ? aud.groups : [])
    .map((g) => {
      const out: AudienceGroup = {}
      for (const [k, v] of Object.entries(g ?? {})) {
        if (typeof k === 'string' && k && Array.isArray(v) && v.length > 0) out[k] = v
      }
      return out
    })
    .filter((g) => Object.keys(g).length > 0)
  if (groups.length === 0 && aud.dimension && aud.values?.length) {
    groups.push({ [aud.dimension]: aud.values })
  }
  return groups
}

function parseJsonSafe<T>(raw: unknown): T | null {
  if (raw == null || raw === '') return null
  if (typeof raw === 'object') return raw as T
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return null
  }
}

/** Resolve the concrete users an audience means, for send-time channels.
 *  Empty audience = every active user. */
// ── A video moment in a broadcast (#1528a) ───────────────────────────────────
// The composer picks a published video and a start time; every surface shows
// the card only to people who may watch that video (the same check as the
// library), and omits it for the rest — the message itself still arrives.

const publicOrigin = () => (process.env.PUBLIC_URL || config.PUBLIC_URL || '').replace(/\/$/, '')

/** The video fields of a compose body: a published video (any visibility —
 *  the administrator may see every video) and a moment. Null when none; a
 *  string when the id is not a published video. */
async function parseBroadcastVideo(b: {
  help_video_id?: unknown
  help_video_t_ms?: unknown
}): Promise<{ help_video_id: string | null; help_video_t_ms: number | null } | string> {
  if (b.help_video_id == null || b.help_video_id === '') {
    return { help_video_id: null, help_video_t_ms: null }
  }
  if (!isUuid(b.help_video_id)) return 'That video does not exist'
  const video = (await db('nivaro_help_videos')
    .where({ id: b.help_video_id })
    .first('id', 'status')
    .catch(() => undefined)) as { id: string; status: string } | undefined
  if (video?.status !== 'published') return 'Only a published video can be attached'
  return {
    help_video_id: String(video.id).toLowerCase(),
    help_video_t_ms: parseMomentMs(b.help_video_t_ms)
  }
}

/** The broadcast's video row when it is still published, else null. */
async function broadcastVideo(row: Record<string, unknown>): Promise<VideoRow | null> {
  if (!isUuid(row.help_video_id)) return null
  const video = (await db('nivaro_help_videos')
    .where({ id: row.help_video_id })
    .first()
    .catch(() => undefined)) as VideoRow | undefined
  return video && video.status === 'published' ? video : null
}

/** The in-app message (500 characters at most) with the video line under it. */
export function withMomentLine(message: string, card: MomentCard, origin: string): string {
  const line = momentLine(card, origin)
  const room = Math.max(0, 500 - line.length - 2)
  const head = message.slice(0, room).trimEnd()
  return `${head}${head ? '\n\n' : ''}${line}`.slice(0, 500)
}

/** Whether the broadcast columns of migration 416 exist (an older database
 *  still sends broadcasts, just without a video). */
async function canCarryVideo(): Promise<boolean> {
  try {
    return await db.schema.hasColumn('nivaro_announcements', 'help_video_id')
  } catch {
    return false
  }
}

/** The card for one reader, or null when they may not watch the video. */
function broadcastCardFor(
  video: VideoRow | null,
  tMs: unknown,
  role: string | null | undefined
): MomentCard | null {
  if (!video || !viewerMaySee(video, role ?? null, false)) return null
  return momentCard(video, parseMomentMs(tMs))
}

export async function resolveAudienceUsers(aud: Audience): Promise<
  Array<{
    id: string
    email: string | null
    phone: string | null
    first_name: string | null
    last_name: string | null
    role: string | null
  }>
> {
  const explicit = new Set<string>((aud.user_ids ?? []).map(String))
  const groups = normalizeGroups(aud)

  // The referenced dimensions' restrict scopes, loaded once: user -> dim -> ids.
  let scopeByUser: Map<string, Map<string, Set<string>>> | null = null
  if (groups.length > 0) {
    scopeByUser = new Map()
    const dims = [...new Set(groups.flatMap((g) => Object.keys(g)))]
    const rows = (await db('nivaro_user_scopes')
      .whereIn('dimension', dims)
      .where('mode', 'restrict')
      .select('user', 'dimension', 'values')) as Array<{
      user: string
      dimension: string
      values: string | null
    }>
    for (const row of rows) {
      const uid = String(row.user)
      const byDim = scopeByUser.get(uid) ?? new Map<string, Set<string>>()
      byDim.set(
        row.dimension,
        new Set((parseJsonSafe<Array<string | number>>(row.values) ?? []).map(String))
      )
      scopeByUser.set(uid, byDim)
    }
  }
  // A group matches when EVERY condition in it intersects the user's scope;
  // groups OR. Send channels require actual scope membership on each named
  // dimension (an unrestricted user is out -- same as the old single-dim form).
  const matchesGroups = (id: string): boolean =>
    groups.some((g) =>
      Object.entries(g).every(([dim, vals]) => {
        const mine = scopeByUser?.get(id)?.get(dim)
        if (!mine) return false
        return vals.some((v) => mine.has(String(v)))
      })
    )

  let roleUsers: Set<string> | null = null
  if (aud.roles?.length) {
    roleUsers = new Set(
      (
        (await db('nivaro_users').whereIn('role', aud.roles).select('id')) as Array<{ id: string }>
      ).map((r) => String(r.id))
    )
  }

  // Partner accounts (people outside the organisation, services/partner-accounts.ts) are never in
  // an announcement's audience — by role, scope, everyone, or picked by hand.
  const partners = await partnerAccountIdsOrNull()
  // No good partner list: sending could mail or text internal content to an outside person.
  if (!partners)
    throw Object.assign(new Error('Announcements are paused for a moment — try again shortly.'), {
      statusCode: 503,
      code: 'PARTNER_LIST_UNAVAILABLE'
    })
  const everyone = (await db('nivaro_users')
    .where({ status: 'active', is_redacted: false })
    .select('id', 'email', 'phone', 'first_name', 'last_name', 'role')) as Array<{
    id: string
    email: string | null
    phone: string | null
    first_name: string | null
    last_name: string | null
    role: string | null
  }>
  const all = everyone.filter((u) => !partners.has(String(u.id).toUpperCase()))
  // One pass over the unique user list: a user matching several groups still
  // appears exactly once, so multi-group audiences never double-send.
  return all.filter((u) => {
    const id = String(u.id)
    if (explicit.has(id)) return true
    if (groups.length === 0 && roleUsers === null && explicit.size > 0) return false
    if (groups.length > 0 && !matchesGroups(id)) return false
    if (roleUsers !== null && !roleUsers.has(id)) return false
    return true
  })
}

async function smsConfigured(): Promise<boolean> {
  try {
    const row = (await db('nivaro_settings').where({ id: 1 }).first('sms_provider')) as
      | { sms_provider?: string | null }
      | undefined
    return !!row?.sms_provider
  } catch {
    return false
  }
}

/** Human-readable "who this went to" per broadcast, labels resolved in batch:
 *  scope values via each dimension's target collection, roles via nivaro_roles,
 *  explicit users by name. */
async function buildAudienceSummaries(
  rows: Array<Record<string, unknown>>
): Promise<Map<number, string>> {
  const parsed = rows.map((r) => ({
    id: Number(r.id),
    aud: parseJsonSafe<Audience>(r.audience) ?? {},
    roles: parseJsonSafe<string[]>(r.roles) ?? []
  }))

  // Collect every referenced dimension value, role id, and user id.
  const valueIdsByDim = new Map<string, Set<string>>()
  const roleIds = new Set<string>()
  const userIds = new Set<string>()
  for (const p of parsed) {
    for (const g of normalizeGroups(p.aud)) {
      for (const [dim, vals] of Object.entries(g)) {
        const set = valueIdsByDim.get(dim) ?? new Set<string>()
        for (const v of vals) set.add(String(v))
        valueIdsByDim.set(dim, set)
      }
    }
    for (const rid of p.roles) roleIds.add(String(rid))
    for (const uid of p.aud.user_ids ?? []) userIds.add(String(uid))
  }

  const dims = valueIdsByDim.size
    ? ((await db('nivaro_scope_dimensions')
        .whereIn('name', [...valueIdsByDim.keys()])
        .select('name', 'label', 'target_collection', 'display_field')) as Array<{
        name: string
        label: string
        target_collection: string
        display_field: string | null
      }>)
    : []
  const valueLabels = new Map<string, string>() // `${dim}:${id}` -> label
  for (const d of dims) {
    const ids = [...(valueIdsByDim.get(d.name) ?? [])]
    if (ids.length === 0) continue
    try {
      const opts = (await db(d.target_collection)
        .whereIn('id', ids)
        .select('id', `${d.display_field || 'name'} as label`)) as Array<{
        id: unknown
        label: unknown
      }>
      for (const o of opts) valueLabels.set(`${d.name}:${String(o.id)}`, String(o.label ?? o.id))
    } catch {
      // renamed collection/column — raw ids still render
    }
  }
  const dimLabel = new Map(dims.map((d) => [d.name, d.label]))

  const roleNames = new Map<string, string>()
  if (roleIds.size) {
    const rs = (await db('nivaro_roles')
      .whereIn('id', [...roleIds])
      .select('id', 'name')) as Array<{ id: string; name: string }>
    for (const r of rs) roleNames.set(String(r.id).toLowerCase(), r.name)
  }
  const userNames = new Map<string, string>()
  if (userIds.size) {
    const us = (await db('nivaro_users')
      .whereIn('id', [...userIds])
      .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
    for (const u of us) {
      userNames.set(
        String(u.id),
        `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || String(u.email ?? 'A person')
      )
    }
  }

  const out = new Map<number, string>()
  for (const p of parsed) {
    const parts: string[] = []
    const groups = normalizeGroups(p.aud)
    if (groups.length > 0) {
      parts.push(
        groups
          .map((g) =>
            Object.entries(g)
              .map(([dim, vals]) => {
                const labels = vals.map((v) => valueLabels.get(`${dim}:${String(v)}`) ?? String(v))
                return `${dimLabel.get(dim) ?? dim}: ${labels.join(', ')}`
              })
              .join(' + ')
          )
          .join('  —or—  ')
      )
    }
    if (p.roles.length > 0) {
      parts.push(
        p.roles.map((rid) => `${roleNames.get(String(rid).toLowerCase()) ?? rid} role`).join(', ')
      )
    }
    const uids = p.aud.user_ids ?? []
    if (uids.length > 0) {
      const names = uids.slice(0, 3).map((uid) => userNames.get(String(uid)) ?? 'A person')
      parts.push(
        uids.length > 3 ? `${names.join(', ')} +${uids.length - 3} more` : names.join(', ')
      )
    }
    out.set(p.id, parts.length > 0 ? parts.join(' · ') : 'Everyone')
  }
  return out
}

/**
 * The send fan-out (#94: shared by immediate sends and the scheduler). Reads
 * the row, resolves the audience, delivers every send channel with per-user
 * receipts, stamps delivered_count + sent_at, and activates banner rows.
 * Returns how many people were reached. Idempotence: rows with sent_at set
 * are never re-delivered.
 */
export async function deliverAnnouncement(app: FastifyInstance, id: number): Promise<number> {
  const row = (await db('nivaro_announcements').where('id', id).first()) as
    | Record<string, unknown>
    | undefined
  if (!row || row.sent_at) return 0
  const channels = parseJsonSafe<Channel[]>(row.channels) ?? ['banner']
  const aud = parseJsonSafe<Audience>(row.audience) ?? {}
  const subject = String(row.subject ?? '').slice(0, 500) || String(row.message ?? '').slice(0, 120)
  const message = String(row.message ?? '')
  const senderId = (row.created_by as string | null) ?? null
  // The attached video moment (#1528a), resolved per recipient below.
  const video = await broadcastVideo(row)
  const origin = publicOrigin()

  let delivered = 0
  const needsSend = channels.some((c) => c !== 'banner')
  if (needsSend) {
    const users = await resolveAudienceUsers(aud)
    // Personalization (#245): {{first_name}} / {{name}} tokens render per
    // recipient; unknown tokens render empty rather than leaking braces.
    const personalize = (
      text: string,
      u: { first_name: string | null; last_name?: string | null }
    ) =>
      text
        .replace(/\{\{\s*first_name\s*\}\}/g, u.first_name ?? '')
        .replace(
          /\{\{\s*name\s*\}\}/g,
          [u.first_name, (u as { last_name?: string | null }).last_name].filter(Boolean).join(' ')
        )
    // Link tracking (#222): email links route through the click redirect so
    // receipts can show engagement. https links only.
    const wrapLinks = (text: string) =>
      text.replace(/https:\/\/[^\s<>"']+/g, (url) => {
        const base = process.env.PUBLIC_URL || ''
        return base ? `${base}/api/announcements/${id}/click?url=${encodeURIComponent(url)}` : url
      })
    const receipts: Array<{
      announcement: number
      user: string
      channel: string
      status: 'sent' | 'failed' | 'skipped'
      delivered_at: Date
      notification_id: number | null
    }> = []
    const record = (
      userId: string,
      channel: string,
      status: 'sent' | 'failed' | 'skipped',
      notificationId: number | null = null
    ) =>
      receipts.push({
        announcement: id,
        user: userId,
        channel,
        status,
        delivered_at: new Date(),
        notification_id: notificationId
      })
    for (const u of users) {
      let reached = false
      const pSubject = personalize(subject, u)
      const pMessage = personalize(message, u)
      // The video card only for people who may watch it; the message is the
      // same for everyone else.
      const card = broadcastCardFor(video, row.help_video_t_ms, u.role)
      const pHtml = `<p style="margin:0 0 12px;white-space:pre-wrap;">${wrapLinks(
        pMessage.replace(/&/g, '&amp;').replace(/</g, '&lt;')
      )}</p>${card ? momentEmailHtml(card, origin) : ''}`
      const inApp = card ? withMomentLine(pMessage, card, origin) : pMessage.slice(0, 500)
      if (channels.includes('message')) {
        await notifyUser(app, u.id, {
          subject: pSubject,
          message: inApp.slice(0, 500),
          sender: senderId,
          category: 'system',
          always_inbox: true,
          ...(card ? { target: { kind: 'external', url: `${origin}${card.path}` } } : {})
        })
          .then((r) => {
            reached = true
            // The inbox row id is what turns a delivery into an "opened"
            // receipt later (the row's read state).
            record(u.id, 'message', 'sent', r.id)
          })
          .catch(() => record(u.id, 'message', 'failed'))
      }
      if (channels.includes('email')) {
        if (!u.email) record(u.id, 'email', 'skipped')
        else {
          await sendRawMail({
            to: u.email,
            subject: pSubject,
            html: pHtml,
            // No retry of its own: a temporary SMTP failure resends by itself (536).
            autoRetry: true
          })
            .then(() => {
              reached = true
              record(u.id, 'email', 'sent')
            })
            .catch(() => record(u.id, 'email', 'failed'))
        }
      }
      if (channels.includes('sms')) {
        if (!u.phone) record(u.id, 'sms', 'skipped')
        else {
          await sendSms(String(u.phone), `${pSubject}: ${pMessage}`.slice(0, 500))
            .then(() => {
              reached = true
              record(u.id, 'sms', 'sent')
            })
            .catch(() => record(u.id, 'sms', 'failed'))
        }
      }
      if (reached) delivered++
    }
    for (let i = 0; i < receipts.length; i += 300) {
      await db('nivaro_announcement_deliveries')
        .insert(receipts.slice(i, i + 300))
        .catch(() => {})
    }
  }
  await db('nivaro_announcements')
    .where('id', id)
    .update({
      delivered_count: delivered,
      sent_at: new Date(),
      // Banner rows become visible AT delivery, not at compose.
      is_active: channels.includes('banner') || channels.includes('login'),
      updated_at: new Date()
    })
  // #1744 — a banner that just went live reaches open tabs now, not on the next poll.
  if (channels.includes('banner') || channels.includes('login')) announceBannersChanged()
  return delivered
}

/** Ack chasers (#385): must-ack banners older than 24h re-remind non-ackers
 *  ONCE (in-app), and at 48h escalate ONCE to the sender with the laggard
 *  count. State rides chased_at / escalated_at so a chaser can never repeat. */
export async function runAckChasers(
  app: FastifyInstance
): Promise<{ chased: number; escalated: number }> {
  const rows = (await db('nivaro_announcements')
    .where('require_ack', 1)
    .where('is_active', 1)
    .whereNotNull('sent_at')
    .select(
      'id',
      'subject',
      'message',
      'audience',
      'created_by',
      'sent_at',
      'chased_at',
      'escalated_at'
    )) as Array<Record<string, unknown>>
  let chased = 0
  let escalated = 0
  const now = Date.now()
  for (const row of rows) {
    const sentAt = new Date(row.sent_at as string).getTime()
    const ageH = (now - sentAt) / 3600e3
    try {
      if (!row.chased_at && ageH >= 24) {
        const aud = parseJsonSafe<Audience>(row.audience) ?? {}
        const users = await resolveAudienceUsers(aud)
        const acked = new Set(
          (
            (await db('nivaro_announcement_acks')
              .where('announcement', Number(row.id))
              .select('user')) as Array<{ user: string }>
          ).map((a) => a.user)
        )
        const laggards = users.filter((u) => !acked.has(u.id))
        for (const u of laggards.slice(0, 500)) {
          await notifyUser(app, u.id, {
            subject: `Reminder: acknowledge "${String(row.subject ?? '').slice(0, 120)}"`,
            category: 'system',
            message: 'This announcement requires your acknowledgement.',
            sender: (row.created_by as string) ?? null
          }).catch(() => {})
        }
        await db('nivaro_announcements')
          .where('id', Number(row.id))
          .update({ chased_at: new Date() })
        chased++
      } else if (row.chased_at && !row.escalated_at && ageH >= 48) {
        const aud = parseJsonSafe<Audience>(row.audience) ?? {}
        const users = await resolveAudienceUsers(aud)
        const ackCount = Number(
          (
            (await db('nivaro_announcement_acks')
              .where('announcement', Number(row.id))
              .count({ n: '*' })
              .first()) as { n?: number | string } | undefined
          )?.n ?? 0
        )
        const missing = Math.max(0, users.length - ackCount)
        if (missing > 0 && row.created_by) {
          await notifyUser(app, String(row.created_by), {
            subject: `${missing} of ${users.length} still haven't acknowledged "${String(row.subject ?? '').slice(0, 100)}"`,
            category: 'system',
            message: 'Open the broadcast receipts to see who is outstanding.'
          }).catch(() => {})
        }
        await db('nivaro_announcements')
          .where('id', Number(row.id))
          .update({ escalated_at: new Date() })
        escalated++
      }
    } catch {
      // one broken broadcast never blocks the sweep
    }
  }
  return { chased, escalated }
}

/** Scheduler tick (#94): deliver every due scheduled broadcast. Called by the
 *  scheduled-broadcasts cron every minute. */
export async function deliverScheduledAnnouncements(app: FastifyInstance): Promise<number> {
  const due = (await db('nivaro_announcements')
    .whereNotNull('scheduled_send_at')
    .whereNull('sent_at')
    .where('scheduled_send_at', '<=', new Date())
    .limit(20)
    .pluck('id')) as number[]
  let total = 0
  for (const id of due) {
    total += await deliverAnnouncement(app, Number(id)).catch(() => 0)
    await logActivity({
      action: 'announcement-scheduled-send',
      user: null,
      collection: 'nivaro_announcements',
      item: String(id)
    }).catch(() => {})
  }
  return total
}

/**
 * #1744 — banners and broadcasts changed (went live, edited, ended, deleted): a payload-free
 * `announcements:changed` to the tenant's sockets. Each open tab re-reads GET /announcements/active,
 * where the viewer's audience rules still apply server-side — the notice carries nothing about who
 * the banner is for.
 */
function announceBannersChanged(): void {
  announceToTenant('announcements:changed')
}

/**
 * How many people opened each broadcast: distinct people whose in-app (`message`) delivery row
 * is no longer `inbox` (read, archived, snoozed). The same rule as the receipts summary's
 * "opened", counted in one grouped read for the sender's list. A missing table reads as zero.
 */
export async function openedCounts(ids: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  if (ids.length === 0) return out
  try {
    const rows = (await db('nivaro_announcement_deliveries as d')
      .join('nivaro_notifications as n', 'n.id', 'd.notification_id')
      .whereIn('d.announcement', ids.slice(0, 500))
      .where('d.channel', 'message')
      .whereNot('n.status', 'inbox')
      .groupBy('d.announcement')
      .select('d.announcement')
      .countDistinct({ c: 'd.user' })) as Array<{ announcement: number; c: number | string }>
    for (const r of rows) out.set(Number(r.announcement), Number(r.c))
  } catch {
    /* mid-migration: the list simply shows no opened figure */
  }
  return out
}

/**
 * Special permission `core.announcements.post`: an administrator, or a holder who may compose,
 * send and manage the announcements THEY sent (another person's stay with administrators).
 */
const mayPost = requireAdminOrPermission(ANNOUNCEMENTS_POST)

/** Narrows an announcements read to the caller's own rows unless they are an administrator. */
function ownUnlessAdmin(req: FastifyRequest) {
  return (q: Knex.QueryBuilder) => {
    if (!req.isAdmin) q.where('created_by', String(req.user?.id ?? ''))
  }
}

export async function announcementRoutes(app: FastifyInstance): Promise<void> {
  /** What the compose form can offer on this instance. */
  app.get('/config', { preHandler: mayPost }, async () => {
    return { data: { sms_enabled: await smsConfigured() } }
  })

  /** Active banners for the current user — window, role, scope-dimension and
   *  explicit-user filtered, minus anything they already dismissed. */
  app.get('/active', { preHandler: requireAuth }, async (req) => {
    const now = new Date()
    const rows = (await db('nivaro_announcements')
      .where('is_active', true)
      .where((qb) => qb.whereNull('starts_at').orWhere('starts_at', '<=', now))
      .where((qb) => qb.whereNull('ends_at').orWhere('ends_at', '>=', now))
      .orderBy('id', 'desc')) as Array<Record<string, unknown>>
    const acked = new Set(
      (
        (await db('nivaro_announcement_acks')
          .where('user', req.user?.id ?? '')
          .select('announcement')) as Array<{ announcement: number }>
      ).map((a) => a.announcement)
    )
    const userId = String(req.user?.id ?? '')
    const userRole = String(req.user?.role ?? '').toLowerCase()
    // The viewer's restrict scopes, loaded once, for dimension-targeted banners.
    const myScopes = (await db('nivaro_user_scopes')
      .where({ user: userId, mode: 'restrict' })
      .select('dimension', 'values')) as Array<{ dimension: string; values: string | null }>
    const myScopeValues = new Map<string, Set<string>>()
    for (const s of myScopes) {
      myScopeValues.set(
        s.dimension,
        new Set((parseJsonSafe<Array<string | number>>(s.values) ?? []).map(String))
      )
    }

    const visible = rows.filter((r) => {
      if (acked.has(Number(r.id))) return false
      const channels = parseJsonSafe<Channel[]>(r.channels)
      // Rows sent without the banner channel are inbox/email history only.
      if (channels && !channels.includes('banner')) return false
      const roles = parseJsonSafe<string[]>(r.roles)
      const aud = parseJsonSafe<Audience>(r.audience) ?? {}
      if (aud.user_ids?.length && aud.user_ids.map(String).includes(userId)) return true
      const groups = normalizeGroups(aud)
      // An audience of named people only (no roles, no groups) is exactly those people — the
      // same rule the send path applies (resolveAudienceUsers). Without it such a banner showed
      // to everyone (found with the Traffic Map's "Tell affected people", #2274).
      if (aud.user_ids?.length && !roles?.length && !aud.roles?.length && groups.length === 0)
        return false
      if (roles && !roles.some((x) => x.toLowerCase() === userRole)) return false
      if (groups.length > 0) {
        // A group admits the viewer when every condition passes; a viewer
        // UNRESTRICTED on a dimension passes that condition (they can see the
        // data, so they should see the notice about it).
        const passes = groups.some((g) =>
          Object.entries(g).every(([dim, vals]) => {
            const mine = myScopeValues.get(dim)
            if (!mine) return true
            return vals.some((v) => mine.has(String(v)))
          })
        )
        if (!passes) return false
      }
      return true
    })
    // A banner's video card (#1528a), for the viewers who may watch it.
    const videoRows = visible.filter((r) => isUuid(r.help_video_id))
    const videoById = new Map<string, VideoRow>()
    if (videoRows.length) {
      const vids = (await db('nivaro_help_videos')
        .whereIn('id', [...new Set(videoRows.map((r) => String(r.help_video_id).toUpperCase()))])
        .catch(() => [])) as VideoRow[]
      for (const v of vids)
        if (v.status === 'published') videoById.set(String(v.id).toUpperCase(), v)
    }
    const data = visible.map((r) => {
      const card = isUuid(r.help_video_id)
        ? broadcastCardFor(
            videoById.get(String(r.help_video_id).toUpperCase()) ?? null,
            r.help_video_t_ms,
            req.user?.role
          )
        : null
      return {
        id: r.id as number,
        message: r.message,
        subject: r.subject,
        severity: r.severity,
        ends_at: r.ends_at,
        dismissable: true,
        require_ack: !!r.require_ack,
        ...(card ? { help_video: card } : {})
      }
    })
    // Maintenance mode rides the same banner surface — synthetic row, not
    // dismissable (acking it would make the freeze invisible while it holds).
    const { maintenanceState, maintenanceBlock, MAINTENANCE_EXPLAINER } = await import(
      '../services/security.js'
    )
    const maint = await maintenanceState()
    if (maint.on) {
      // `display`/`until` ride beside the strip fields: a host that knows the
      // full-page mode replaces its app for non-exempt viewers; an older host
      // just renders the strip as before. Admins are exempt from the freeze,
      // so hosts show THEM the strip whatever `display` says — except under
      // `strict` (a Hub move), where nobody is exempt and everyone gets the page.
      const block = maintenanceBlock(maint)
      const { headline } = block
      data.unshift({
        id: -1,
        // The strip gets the whole story in one line: the admin's headline,
        // then what the freeze means for whoever reads the STRIP — exempt
        // admins, or a client that only knows the banner and can still
        // browse. The full page says something else: nothing can be browsed
        // there, so its explainer rides in the block below.
        message: `${headline} ${MAINTENANCE_EXPLAINER}`,
        subject: 'Maintenance',
        severity: 'critical',
        ends_at: maint.until,
        dismissable: false,
        require_ack: false,
        ...({ maintenance: block } as object)
      })
    } else {
      // Upcoming-window countdown (#218): a scheduled window starting within
      // 24h pre-announces on the same surface, dismissable until it actually
      // starts. The countdown is baked into the text — the banner polls 60s.
      try {
        const next = (await db('nivaro_maintenance_windows')
          .where('status', 'scheduled')
          .where('starts_at', '>', new Date())
          .where('starts_at', '<', new Date(Date.now() + 24 * 3600_000))
          .orderBy('starts_at', 'asc')
          .first()) as
          | { id: number; title: string; message: string | null; starts_at: Date; ends_at: Date }
          | undefined
        if (next) {
          const mins = Math.max(
            1,
            Math.round((new Date(next.starts_at).getTime() - Date.now()) / 60_000)
          )
          const when =
            mins >= 120
              ? `in ${Math.round(mins / 60)} hours`
              : mins >= 60
                ? 'in about an hour'
                : `in ${mins} minutes`
          data.unshift({
            id: -2,
            message: `${next.message ?? 'The system will be briefly unavailable for maintenance.'} Starts ${when} (${new Date(next.starts_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} – ${new Date(next.ends_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}).`,
            subject: `Scheduled maintenance: ${next.title}`,
            severity: 'warning',
            ends_at: null,
            dismissable: true,
            require_ack: false
          })
        }
      } catch {
        /* table mid-migration */
      }
    }
    // A Nivaro Hub incident's status banner (services/hub-link/status-banner.ts): plain text set
    // over the hub link, shown to every viewer, never dismissable; first in the strip.
    const { readStatusBanner, bannerAnnouncement } = await import(
      '../services/hub-link/status-banner.js'
    )
    const hub = await readStatusBanner(
      (app as unknown as { redis?: Parameters<typeof readStatusBanner>[0] }).redis
    )
    if (hub) data.unshift(bannerAnnouncement(hub))
    return { data }
  })

  app.post<{ Params: { id: string } }>(
    '/:id/ack',
    { preHandler: requireAuth },
    async (req, reply) => {
      const row = await db('nivaro_announcements').where('id', req.params.id).first('id')
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const exists = await db('nivaro_announcement_acks')
        .where({ announcement: row.id, user: req.user!.id })
        .first('id')
      if (!exists) {
        await db('nivaro_announcement_acks')
          .insert({ announcement: row.id, user: req.user!.id, acked_at: new Date() })
          .catch(() => {}) // ack races are harmless
      }
      // The person's OTHER tabs and devices drop the banner now, not on their next poll. Payload
      // names nothing: each tab re-reads GET /announcements/active as itself.
      emitToUserRoom(req.user!.id, 'announcements:changed', { dismissed: true })
      return { data: { acked: true } }
    }
  )

  // ── Admin: list / send / manage ───────────────────────────────────────────
  app.get('/', { preHandler: mayPost }, async (req) => {
    const rows = await db('nivaro_announcements')
      .modify(ownUnlessAdmin(req))
      .orderBy('id', 'desc')
      .limit(100)
    const ackCounts = (await db('nivaro_announcement_acks')
      .groupBy('announcement')
      .count({ c: '*' })
      .select('announcement')) as Array<{ announcement: number; c: number }>
    const ackMap = new Map(ackCounts.map((a) => [Number(a.announcement), Number(a.c)]))
    // Opened = the person's in-app inbox row was read (receipts/summary counts the same way).
    // Table-level read-only counts: the sender's list shows them tick up as people read.
    const openedMap = await openedCounts(rows.map((r: Record<string, unknown>) => Number(r.id)))
    const summaries = await buildAudienceSummaries(rows as Array<Record<string, unknown>>)
    return {
      data: rows.map((r: Record<string, unknown>) => ({
        ...r,
        opened_count: openedMap.get(Number(r.id)) ?? 0,
        roles: parseJsonSafe<string[]>(r.roles),
        channels: parseJsonSafe<Channel[]>(r.channels) ?? ['banner'],
        audience: parseJsonSafe<Audience>(r.audience),
        audience_summary: summaries.get(Number(r.id)) ?? 'Everyone',
        ack_count: ackMap.get(Number(r.id)) ?? 0
      }))
    }
  })

  app.post('/', { preHandler: mayPost }, async (req, reply) => {
    const b = req.body as {
      subject?: string
      message?: string
      severity?: string
      channels?: Channel[]
      audience?: Audience
      starts_at?: string
      ends_at?: string
      require_ack?: boolean
      scheduled_send_at?: string
      help_video_id?: string | null
      help_video_t_ms?: number | null
    }
    const message = String(b.message ?? '').trim()
    if (!message) return reply.code(400).send({ error: 'message is required' })
    // A video moment (#1528a): checked now, shown per reader at delivery.
    const videoRef = await parseBroadcastVideo(b)
    if (typeof videoRef === 'string') return reply.code(400).send({ error: videoRef })
    if (videoRef.help_video_id && !(await canCarryVideo())) {
      return reply.code(409).send({
        error: 'Attaching a video needs the latest database migration (416).',
        code: 'HELP_VIDEO_SETTINGS_MIGRATION_PENDING'
      })
    }
    const channels = (Array.isArray(b.channels) ? b.channels : ['banner']).filter(
      (c): c is Channel => (CHANNELS as readonly string[]).includes(String(c))
    )
    if (channels.length === 0) {
      return reply.code(400).send({ error: 'Pick at least one channel' })
    }
    if (channels.includes('sms') && !(await smsConfigured())) {
      return reply.code(400).send({ error: 'SMS is not configured on this instance' })
    }
    const subject = String(b.subject ?? '').trim() || message.slice(0, 120)
    // Scheduled send (#94): a future timestamp parks the row for the
    // scheduler. A past/invalid one just sends now — never silently drops.
    const scheduledAt = (() => {
      if (!b.scheduled_send_at) return null
      const d = new Date(String(b.scheduled_send_at))
      return !Number.isNaN(d.getTime()) && d.getTime() > Date.now() ? d : null
    })()
    const aud: Audience = {
      roles: Array.isArray(b.audience?.roles) ? b.audience?.roles : undefined,
      groups: Array.isArray(b.audience?.groups) ? b.audience?.groups : undefined,
      dimension: b.audience?.dimension || undefined,
      values: Array.isArray(b.audience?.values) ? b.audience?.values : undefined,
      user_ids: Array.isArray(b.audience?.user_ids) ? b.audience?.user_ids : undefined
    }
    // #3080 — a broadcast to more than the threshold, a whole role or everyone asks first.
    const gate = await checkAudienceConfirm(req, reply, 'broadcast', { audience: aud }, null)
    if (gate.blocked) return reply

    const [inserted] = await db('nivaro_announcements')
      .insert({
        subject: subject.slice(0, 500),
        message,
        severity: ['info', 'warn', 'critical'].includes(String(b.severity)) ? b.severity : 'info',
        roles: aud.roles?.length ? JSON.stringify(aud.roles) : null,
        channels: JSON.stringify(channels),
        audience: JSON.stringify(aud),
        starts_at: b.starts_at ? new Date(String(b.starts_at)) : null,
        ends_at: b.ends_at ? new Date(String(b.ends_at)) : null,
        // Must-acknowledge (#90): only meaningful on banner rows — the ack IS
        // the dismissal, it just can't be ignored.
        require_ack: !!b.require_ack && channels.includes('banner'),
        // Only banner rows stay "active" — send-only broadcasts are history.
        // A scheduled row stays INACTIVE until delivery flips it, so a banner
        // scheduled for Monday cannot show up Friday.
        is_active: (channels.includes('banner') || channels.includes('login')) && !scheduledAt,
        scheduled_send_at: scheduledAt,
        // deliverAnnouncement stamps sent_at itself — and refuses rows that
        // already carry one, so stamping it here meant immediate sends never
        // fanned out (delivered 0, no receipts).
        sent_at: null,
        created_by: req.user?.id ?? null,
        created_at: new Date(),
        updated_at: new Date(),
        // Only written when a video was picked, so an older database (no
        // migration 416) keeps taking plain broadcasts.
        ...(videoRef.help_video_id ? videoRef : {})
      })
      .returning('id')
    const id = typeof inserted === 'object' ? (inserted as { id: number }).id : inserted

    // Scheduled sends (#94) wait for the scheduler; immediate sends deliver
    // through the SAME fan-out the scheduler uses (one code path, no drift).
    let delivered = 0
    if (!scheduledAt) {
      delivered = await deliverAnnouncement(app, Number(id))
    }

    if (gate.confirmed) await logAudienceConfirm(req, 'broadcast', id, gate.confirmed)
    await logActivity({
      action: 'announcement-create',
      user: req.user?.id,
      collection: 'nivaro_announcements',
      item: String(id),
      comment: `${channels.join('+')} · ${subject.slice(0, 100)}`,
      req
    })
    return reply
      .code(201)
      .send({ data: { id, delivered, scheduled_for: scheduledAt?.toISOString() ?? null } })
  })

  /** Live audience resolution for the compose form: how many unique people a
   *  (partial or full) audience reaches, and who they are. Same resolver as
   *  the real send, so the number can't lie. */
  // Link tracking redirect (#222): counts the click, bounces to the real URL.
  // Auth'd (links land in employee email; the redirect target is validated
  // https so this can't become an open redirector for arbitrary schemes).
  app.get<{ Params: { id: string }; Querystring: { url?: string } }>(
    '/:id/click',
    { preHandler: requireAuth },
    async (req, reply) => {
      const url = String(req.query.url ?? '')
      if (!/^https:\/\//.test(url)) return reply.code(400).send({ error: 'Invalid link' })
      // Open-redirect guard: only links that actually appear in THIS
      // announcement's message may be bounced through — a crafted url param
      // against a real announcement id must not become a redirector.
      const row = (await db('nivaro_announcements')
        .where('id', Number(req.params.id))
        .first('message')) as { message?: string | null } | undefined
      if (!row?.message?.includes(url)) {
        return reply.code(400).send({ error: 'Link is not part of this announcement' })
      }
      await db('nivaro_announcements')
        .where('id', Number(req.params.id))
        .increment('click_count', 1)
        .catch(() => {})
      return reply.redirect(url)
    }
  )

  // Test-send (#429): the compose payload delivered to the CALLER only, over
  // the chosen channels — nothing persisted, no announcement row.
  app.post('/test-send', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body as {
      subject?: string
      message?: string
      channels?: Channel[]
      help_video_id?: string | null
      help_video_t_ms?: number | null
    }
    const subject = String(b?.subject ?? '').slice(0, 500)
    const message = String(b?.message ?? '')
    if (!subject && !message) return reply.code(400).send({ error: 'subject or message required' })
    const channels = (Array.isArray(b?.channels) ? b.channels : ['message']).filter((c) =>
      ['message', 'email', 'sms'].includes(c)
    )
    const me = (await db('nivaro_users')
      .where({ id: req.user!.id })
      .first('id', 'email', 'phone', 'first_name', 'last_name', 'role')) as {
      id: string
      email: string | null
      phone: string | null
      first_name: string | null
      last_name: string | null
      role: string | null
    }
    const personalize = (text: string) =>
      text
        .replace(/\{\{\s*first_name\s*\}\}/g, me.first_name ?? '')
        .replace(/\{\{\s*name\s*\}\}/g, [me.first_name, me.last_name].filter(Boolean).join(' '))
    const results: Record<string, string> = {}
    const ps = personalize(subject || message.slice(0, 120))
    const pm = personalize(message)
    // The video card as the administrator themselves would get it (#1528a).
    const videoRef = await parseBroadcastVideo(b ?? {})
    const origin = publicOrigin()
    const card =
      typeof videoRef !== 'string' && videoRef.help_video_id
        ? broadcastCardFor(
            await broadcastVideo({ help_video_id: videoRef.help_video_id }),
            videoRef.help_video_t_ms,
            me.role
          )
        : null
    if (channels.includes('message')) {
      await notifyUser(app, me.id, {
        subject: `[TEST] ${ps}`,
        message: card ? withMomentLine(pm, card, origin) : pm.slice(0, 500),
        ...(card ? { target: { kind: 'external', url: `${origin}${card.path}` } } : {})
      })
        .then(() => {
          results.message = 'sent'
        })
        .catch(() => {
          results.message = 'failed'
        })
    }
    if (channels.includes('email')) {
      if (!me.email) results.email = 'no address'
      else
        await sendRawMail({
          to: me.email,
          subject: `[TEST] ${ps}`,
          html:
            `<p style="margin:0 0 12px;white-space:pre-wrap;">${pm.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>` +
            (card ? momentEmailHtml(card, origin) : '')
        })
          .then(() => {
            results.email = 'sent'
          })
          .catch(() => {
            results.email = 'failed'
          })
    }
    if (channels.includes('sms')) {
      if (!me.phone) results.sms = 'no number'
      else
        await sendSms(String(me.phone), `[TEST] ${ps}: ${pm}`.slice(0, 500))
          .then(() => {
            results.sms = 'sent'
          })
          .catch(() => {
            results.sms = 'failed'
          })
    }
    return reply.send({ data: results })
  })

  // Broadcast templates (#104): reusable compose snapshots.
  app.get('/templates', { preHandler: requireAdmin }, async () => {
    const rows = await db('nivaro_broadcast_templates').orderBy('name').select('*')
    return { data: rows.map((r) => ({ ...r, snapshot: parseJsonSafe(r.snapshot) })) }
  })
  app.post('/templates', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body as { name?: string; snapshot?: unknown }
    if (!b?.name?.trim() || !b.snapshot) {
      return reply.code(400).send({ error: 'name and snapshot are required' })
    }
    await db('nivaro_broadcast_templates').insert({
      name: b.name.trim().slice(0, 200),
      snapshot: JSON.stringify(b.snapshot),
      created_by: req.user!.id,
      created_at: new Date()
    })
    await logActivity({
      action: 'broadcast-template-create',
      user: req.user!.id,
      comment: b.name,
      req
    })
    return reply.send({ data: { ok: true } })
  })
  app.delete<{ Params: { tid: string } }>(
    '/templates/:tid',
    { preHandler: requireAdmin },
    async (req, reply) => {
      await db('nivaro_broadcast_templates').where('id', Number(req.params.tid)).del()
      await logActivity({
        action: 'broadcast-template-delete',
        user: req.user!.id,
        comment: `#${req.params.tid}`,
        req
      })
      return reply.send({ data: { ok: true } })
    }
  )

  app.post('/preview-audience', { preHandler: mayPost }, async (req) => {
    const b = req.body as { audience?: Audience }
    const users = await resolveAudienceUsers(b.audience ?? {})
    const named = users
      .map((u) => ({
        id: u.id,
        name: `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || u.id,
        email: u.email
      }))
      .sort((a, z) => a.name.localeCompare(z.name))
    return {
      data: {
        count: users.length,
        users: named.slice(0, 2000),
        truncated: users.length > 2000
      }
    }
  })

  // #2379 — Draft a broadcast: bullets → a banner line, a fuller email and an
  // SMS (≤160), for the sender to edit. Nothing is sent or saved. Same gate as
  // sending (POST /). The provider gets the scrubbed bullets and an audience
  // description (role names, dimension labels, counts) — never a recipient.
  app.post('/draft', { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as {
      bullets?: unknown
      audience?: Audience
      channels?: unknown
      severity?: string
    }
    const { cleanBullets, cleanDraft, DRAFT_TOOL, draftSystemPrompt, draftUserPrompt } =
      await import('../services/broadcast-draft.js')
    const bullets = cleanBullets(b.bullets)
    if (bullets.length === 0)
      return reply.code(400).send({ error: 'Write a few points to draft from first' })
    const { getAiClient, getAiModelSettings } = await import('../services/ai-client.js')
    const { generateModel } = await getAiModelSettings()
    const client = await getAiClient({ model: generateModel })
    if (!client)
      return reply.code(503).send({
        error: 'No AI provider is set up. An administrator can add one in Settings → AI Features.',
        code: 'AI_NOT_CONFIGURED'
      })
    const aud: Audience = b.audience ?? {}
    const groups = normalizeGroups(aud)
    const roleIds = (Array.isArray(aud.roles) ? aud.roles : []).map(String)
    const roleNames = roleIds.length
      ? ((await db('nivaro_roles').whereIn('id', roleIds).pluck('name')) as string[])
      : []
    const dimCounts = new Map<string, number>()
    for (const g of groups)
      for (const [dim, vals] of Object.entries(g))
        dimCounts.set(dim, (dimCounts.get(dim) ?? 0) + vals.length)
    const dimLabels = dimCounts.size
      ? ((await db('nivaro_scope_dimensions')
          .whereIn('name', [...dimCounts.keys()])
          .select('name', 'label')) as Array<{ name: string; label: string | null }>)
      : []
    const label = new Map(dimLabels.map((d) => [d.name, d.label || d.name]))
    const recipients = (await resolveAudienceUsers(aud)).length
    const channels = (Array.isArray(b.channels) ? b.channels : [])
      .map(String)
      .filter((c) => (CHANNELS as readonly string[]).includes(c))
    const severity = ['info', 'warn', 'critical'].includes(String(b.severity))
      ? String(b.severity)
      : 'info'
    let input: unknown
    try {
      const res = await client.messages.create({
        model: generateModel,
        max_tokens: 900,
        system: draftSystemPrompt(),
        tools: [DRAFT_TOOL as never],
        tool_choice: { type: 'tool', name: DRAFT_TOOL.name },
        messages: [
          {
            role: 'user',
            content: draftUserPrompt(
              bullets,
              {
                everyone: roleIds.length === 0 && groups.length === 0 && !aud.user_ids?.length,
                roles: roleNames,
                dimensions: [...dimCounts].map(([dim, n]) => ({
                  label: label.get(dim) ?? dim,
                  values: n
                })),
                explicit_people: aud.user_ids?.length ?? 0,
                recipients
              },
              channels,
              severity
            )
          }
        ]
      })
      input = (res.content.find((c) => c.type === 'tool_use') as { input?: unknown } | undefined)
        ?.input
    } catch (err) {
      req.log.warn({ err }, 'broadcast draft failed')
      return reply.code(502).send({ error: 'The AI call failed. Try again in a moment.' })
    }
    if (!input) return reply.code(502).send({ error: 'The AI did not return a draft. Try again.' })
    await logActivity({
      action: 'broadcast-draft',
      user: req.user?.id,
      comment: `${bullets.length} point${bullets.length === 1 ? '' : 's'} · ${recipients} recipients`,
      req
    })
    return { data: cleanDraft(input) }
  })

  /** Who saw / received what, and when: banner dismissals (acks) + every
   *  send-channel outcome per user. */
  app.get<{ Params: { id: string } }>(
    '/:id/receipts',
    { preHandler: mayPost },
    async (req, reply) => {
      const row = await db('nivaro_announcements')
        .where('id', req.params.id)
        .modify(ownUnlessAdmin(req))
        .first('id')
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const [acks, deliveries] = await Promise.all([
        db('nivaro_announcement_acks as a')
          .leftJoin('nivaro_users as u', 'u.id', 'a.user')
          .where('a.announcement', row.id)
          .orderBy('a.acked_at', 'desc')
          .select(
            'a.acked_at',
            db.raw(
              "LTRIM(RTRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) as user_name"
            ),
            'u.email as user_email'
          ),
        db('nivaro_announcement_deliveries as d')
          .leftJoin('nivaro_users as u', 'u.id', 'd.user')
          .where('d.announcement', row.id)
          .orderBy('d.id', 'asc')
          .select(
            'd.channel',
            'd.status',
            'd.delivered_at',
            db.raw(
              "LTRIM(RTRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) as user_name"
            ),
            'u.email as user_email'
          )
      ])
      return { data: { acks, deliveries } }
    }
  )

  /**
   * Receipts rolled up per AUDIENCE: by role and by every scope dimension
   * (zone, region…) — delivered / opened (the inbox row was read) / acked
   * (banner dismissed) — plus who is still unread, so the sender can nudge
   * exactly them. Opened is known only for the in-app 'message' channel
   * (email opens are not tracked; link clicks are counted on the row).
   */
  app.get<{ Params: { id: string } }>(
    '/:id/receipts/summary',
    { preHandler: mayPost },
    async (req, reply) => {
      const id = Number(req.params.id)
      const row = (await db('nivaro_announcements')
        .where('id', id)
        .modify(ownUnlessAdmin(req))
        .first('id', 'channels')) as { id: number; channels: string | null } | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const deliveries = (await db('nivaro_announcement_deliveries as d')
        .leftJoin('nivaro_notifications as n', 'n.id', 'd.notification_id')
        .where('d.announcement', id)
        .select(
          'd.user',
          'd.channel',
          'd.status',
          'd.notification_id',
          'n.status as n_status'
        )) as Array<{
        user: string
        channel: string
        status: string
        notification_id: number | null
        n_status: string | null
      }>
      const acks = (await db('nivaro_announcement_acks')
        .where('announcement', id)
        .select('user')) as Array<{ user: string }>
      const acked = new Set(acks.map((a) => String(a.user).toUpperCase()))

      // Per user: delivered on any channel, opened (in-app row read), acked.
      const perUser = new Map<string, { delivered: boolean; opened: boolean; acked: boolean }>()
      for (const d of deliveries) {
        const u = String(d.user).toUpperCase()
        const cur = perUser.get(u) ?? { delivered: false, opened: false, acked: acked.has(u) }
        if (d.status === 'sent') cur.delivered = true
        if (d.channel === 'message' && d.n_status && d.n_status !== 'inbox') cur.opened = true
        perUser.set(u, cur)
      }
      for (const u of acked)
        if (!perUser.has(u)) perUser.set(u, { delivered: false, opened: false, acked: true })
      const userIds = [...perUser.keys()]
      if (userIds.length === 0)
        return {
          data: {
            totals: { delivered: 0, opened: 0, acked: 0, unread: 0 },
            by_role: [],
            by_dimension: {},
            unread_users: []
          }
        }

      const users = (await db('nivaro_users as u')
        .leftJoin('nivaro_roles as r', 'r.id', 'u.role')
        .whereIn('u.id', userIds)
        .select('u.id', 'u.first_name', 'u.last_name', 'u.email', 'r.name as role_name')) as Array<{
        id: string
        first_name: string | null
        last_name: string | null
        email: string | null
        role_name: string | null
      }>
      const { listScopeDimensions, resolveScopeLabelsForUsers } = await import(
        '../services/user-scopes.js'
      )
      const dims = await listScopeDimensions().catch(() => [])
      const scopeLabels = await resolveScopeLabelsForUsers(
        userIds,
        dims.map((d) => d.name)
      ).catch(() => new Map<string, Map<string, string[]>>())

      type Bucket = {
        label: string
        delivered: number
        opened: number
        acked: number
        unread: number
      }
      const bucketInto = (
        m: Map<string, Bucket>,
        label: string,
        s: { delivered: boolean; opened: boolean; acked: boolean }
      ) => {
        const b = m.get(label) ?? { label, delivered: 0, opened: 0, acked: 0, unread: 0 }
        if (s.delivered) b.delivered++
        if (s.opened) b.opened++
        if (s.acked) b.acked++
        if (s.delivered && !s.opened && !s.acked) b.unread++
        m.set(label, b)
      }
      const byRole = new Map<string, Bucket>()
      const byDim = new Map<string, Map<string, Bucket>>()
      const totals = { delivered: 0, opened: 0, acked: 0, unread: 0 }
      const unreadUsers: Array<{ id: string; name: string }> = []
      for (const u of users) {
        const key = String(u.id).toUpperCase()
        const s = perUser.get(key)
        if (!s) continue
        if (s.delivered) totals.delivered++
        if (s.opened) totals.opened++
        if (s.acked) totals.acked++
        const name = `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || key
        if (s.delivered && !s.opened && !s.acked) {
          totals.unread++
          unreadUsers.push({ id: u.id, name })
        }
        bucketInto(byRole, u.role_name ?? '(no role)', s)
        const mine = scopeLabels.get(key) ?? scopeLabels.get(String(u.id))
        for (const d of dims) {
          const labels = mine?.get(d.name) ?? []
          const m = byDim.get(d.label) ?? new Map<string, Bucket>()
          if (labels.length === 0) bucketInto(m, '(unrestricted)', s)
          for (const l of labels) bucketInto(m, l, s)
          byDim.set(d.label, m)
        }
      }
      const sortB = (m: Map<string, Bucket>) =>
        [...m.values()].sort((a, b) => b.delivered - a.delivered)
      return {
        data: {
          totals,
          by_role: sortB(byRole),
          by_dimension: Object.fromEntries([...byDim.entries()].map(([k, v]) => [k, sortB(v)])),
          unread_users: unreadUsers.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 500)
        }
      }
    }
  )

  /** Nudge everyone the broadcast reached who has neither read the inbox
   *  row nor dismissed the banner: a fresh in-app "Reminder:" row (+ push
   *  via the normal channel rules). Recorded as a 'nudge' delivery so the
   *  receipts show it happened; an already-nudged person is not nudged
   *  again by the same click unless `again` is set. */
  app.post<{ Params: { id: string }; Body: { again?: boolean } }>(
    '/:id/nudge',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      const row = (await db('nivaro_announcements').where('id', id).first()) as
        | Record<string, unknown>
        | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const deliveries = (await db('nivaro_announcement_deliveries as d')
        .leftJoin('nivaro_notifications as n', 'n.id', 'd.notification_id')
        .where('d.announcement', id)
        .select('d.user', 'd.channel', 'd.status', 'n.status as n_status')) as Array<{
        user: string
        channel: string
        status: string
        n_status: string | null
      }>
      const acked = new Set(
        (
          (await db('nivaro_announcement_acks').where('announcement', id).select('user')) as Array<{
            user: string
          }>
        ).map((a) => String(a.user).toUpperCase())
      )
      const nudged = new Set(
        deliveries.filter((d) => d.channel === 'nudge').map((d) => String(d.user).toUpperCase())
      )
      const targets = new Map<string, boolean>()
      for (const d of deliveries) {
        if (d.status !== 'sent' || d.channel === 'nudge') continue
        const u = String(d.user).toUpperCase()
        const opened = d.channel === 'message' && !!d.n_status && d.n_status !== 'inbox'
        if (acked.has(u) || opened) {
          targets.set(u, false)
          continue
        }
        if (nudged.has(u) && !req.body?.again) continue
        if (!targets.has(u)) targets.set(u, true)
      }
      const toNudge = [...targets.entries()].filter(([, v]) => v).map(([u]) => u)
      const subject = `Reminder: ${String(row.subject ?? row.message ?? '').slice(0, 240)}`
      const message = String(row.message ?? '').slice(0, 500)
      let sent = 0
      const receipts: Array<Record<string, unknown>> = []
      for (const u of toNudge) {
        const r = await notifyUser(app, u, {
          subject,
          message,
          sender: req.user!.id,
          category: 'system',
          always_inbox: true
        }).catch(() => null)
        receipts.push({
          announcement: id,
          user: u,
          channel: 'nudge',
          status: r ? 'sent' : 'failed',
          delivered_at: new Date(),
          notification_id: r?.id ?? null
        })
        if (r) sent++
      }
      for (let i = 0; i < receipts.length; i += 300)
        await db('nivaro_announcement_deliveries')
          .insert(receipts.slice(i, i + 300))
          .catch(() => {})
      await logActivity({
        action: 'broadcast-nudge',
        user: req.user!.id,
        collection: 'nivaro_announcements',
        item: String(id),
        comment: `${sent} nudged`,
        req
      })
      return { data: { nudged: sent, eligible: toNudge.length } }
    }
  )

  app.patch<{ Params: { id: string } }>('/:id', { preHandler: mayPost }, async (req, reply) => {
    const row = await db('nivaro_announcements')
      .where('id', req.params.id)
      .modify(ownUnlessAdmin(req))
      .first()
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const b = req.body as Record<string, unknown>
    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (b.message !== undefined) patch.message = String(b.message)
    if (b.severity !== undefined && ['info', 'warn', 'critical'].includes(String(b.severity))) {
      patch.severity = b.severity
    }
    if (b.ends_at !== undefined) patch.ends_at = b.ends_at ? new Date(String(b.ends_at)) : null
    if (b.is_active !== undefined) patch.is_active = !!b.is_active
    // The attached video (#1528a): null clears it; a new id is checked.
    if (b.help_video_id !== undefined || b.help_video_t_ms !== undefined) {
      const videoRef = await parseBroadcastVideo({
        help_video_id: b.help_video_id === undefined ? row.help_video_id : b.help_video_id,
        help_video_t_ms: b.help_video_t_ms === undefined ? row.help_video_t_ms : b.help_video_t_ms
      })
      if (typeof videoRef === 'string') return reply.code(400).send({ error: videoRef })
      if (!(await canCarryVideo())) {
        return reply.code(409).send({
          error: 'Attaching a video needs the latest database migration (416).',
          code: 'HELP_VIDEO_SETTINGS_MIGRATION_PENDING'
        })
      }
      Object.assign(patch, videoRef)
    }
    await db('nivaro_announcements').where('id', row.id).update(patch)
    announceBannersChanged()
    await logActivity({
      action: 'announcement-update',
      user: req.user?.id,
      collection: 'nivaro_announcements',
      item: String(row.id),
      req
    })
    return { data: { id: row.id } }
  })

  app.delete<{ Params: { id: string } }>('/:id', { preHandler: mayPost }, async (req, reply) => {
    const row = await db('nivaro_announcements')
      .where('id', req.params.id)
      .modify(ownUnlessAdmin(req))
      .first('id')
    if (!row) return reply.code(404).send({ error: 'Not found' })
    await db('nivaro_announcements').where('id', row.id).del()
    announceBannersChanged()
    await logActivity({
      action: 'announcement-delete',
      user: req.user?.id,
      collection: 'nivaro_announcements',
      item: String(row.id),
      req
    })
    return { data: { deleted: true } }
  })
}
