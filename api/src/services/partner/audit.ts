import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../../db/index.js'
import { logActivity, logActivityThrottled } from '../activity.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { partnerViewFor } from './config.js'
import type { PartnerCaller } from './types.js'

/**
 * Partner audit: what partner people do is written to the organisation's partner activity
 * (nivaro_partner_activity) and, for a record, to the record's own activity log with origin
 * 'partner'. A record read is folded: one row per person per record per day (the throttle key
 * below), so a list page or a refresh adds nothing. Detail is cut down before it is stored: never
 * a value or a field name outside the collection's partner view (a field the view lists may
 * appear by name and a short scalar value).
 */

export type PartnerAuditAction =
  | 'sign_in'
  | 'read'
  | 'download'
  | 'create'
  | 'update'
  | 'move'
  | 'comment'
  | 'upload'
  | 'share'
  | 'unshare'
  | 'invite'
  | 'team_change'
  | 'profile'
  | 'factor_change'
  | 'chat_send'
  | 'chat_upload'
  | 'huddle_join'
  | 'huddle_leave'

/** One read per person per record per day. */
const READ_FOLD_SECONDS = 86400

/** Detail keys that never name a field: fixed words about the event itself. */
const SAFE_DETAIL_KEYS = new Set([
  'count',
  'may',
  'kind',
  'role',
  'reason',
  'size',
  'status',
  'source',
  'filename',
  'email_domain',
  'method',
  'member',
  // Partner chat: the room key (an id, never text).
  'room'
])
/** Detail keys whose value is a list of field names (cut to the view's readable fields). */
const FIELD_LIST_KEYS = new Set(['fields', 'changed', 'changed_fields'])

function scalar(v: unknown): string | number | boolean | null | undefined {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v as never
  if (typeof v === 'string') return v.length > 200 ? v.slice(0, 200) : v
  return undefined
}

/**
 * The detail that may be stored: scalar values only, keys from the fixed set, the view's own
 * readable field names, and field lists cut to the readable fields. Anything else is dropped.
 */
export function cleanPartnerDetail(
  detail: Record<string, unknown> | undefined,
  readable: readonly string[]
): Record<string, unknown> | null {
  if (!detail || typeof detail !== 'object') return null
  const mine = new Set(readable.map((f) => f.toLowerCase()))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    const k = key.toLowerCase()
    if (FIELD_LIST_KEYS.has(k)) {
      if (Array.isArray(value))
        out[k] = value.filter(
          (f): f is string => typeof f === 'string' && mine.has(f.toLowerCase())
        )
      continue
    }
    if (!SAFE_DETAIL_KEYS.has(k) && !mine.has(k)) continue
    const s = scalar(value)
    if (s !== undefined) out[k] = s
  }
  return Object.keys(out).length ? out : null
}

/** One partner activity row; never throws (an audit write that fails is logged by the caller). */
export async function recordPartnerActivity(row: {
  orgId: string
  userId: string | null
  action: string
  collection?: string | null
  item?: string | null
  detail?: Record<string, unknown> | null
}): Promise<void> {
  await db('nivaro_partner_activity').insert({
    org_id: row.orgId,
    user_id: row.userId,
    action: row.action,
    collection: row.collection ?? null,
    item: row.item ?? null,
    detail: row.detail ? JSON.stringify(row.detail) : null,
    created_at: new Date()
  })
}

const ACTION_TEXT: Record<PartnerAuditAction, string> = {
  sign_in: 'Partner signed in',
  read: 'Partner viewed this record',
  download: 'Partner downloaded a file',
  create: 'Partner created this record',
  update: 'Partner updated this record',
  move: 'Partner moved this record',
  comment: 'Partner commented',
  upload: 'Partner uploaded a file',
  share: 'Partner shared this record',
  unshare: 'Partner unshared this record',
  invite: 'Partner invited a colleague',
  team_change: 'Partner changed their team',
  profile: 'Partner changed their profile',
  factor_change: 'Partner changed their sign-in step',
  chat_send: 'Partner sent a chat message',
  chat_upload: 'Partner uploaded a chat file',
  huddle_join: 'Partner joined a call',
  huddle_leave: 'Partner left a call'
}

/**
 * Audits one partner action. `read` is folded to one row per person per record per day (the
 * record activity and the partner row are written only when the fold lets it through); every
 * other action writes both rows (the record row only when a record is named). Never throws: a
 * failed audit write is logged and the request goes on.
 */
export async function partnerAudit(
  app: FastifyInstance,
  req: FastifyRequest | undefined,
  caller: PartnerCaller,
  action: PartnerAuditAction,
  target?: { collection: string; item: string },
  detail?: Record<string, unknown>
): Promise<void> {
  try {
    let clean: Record<string, unknown> | null = null
    if (detail) {
      const view = target
        ? await partnerViewFor(caller.workspaceId, target.collection).catch(() => null)
        : null
      clean = cleanPartnerDetail(detail, view?.readable ?? [])
    }
    const activity = {
      action: `partner_${action}`,
      user: caller.userId,
      collection: target?.collection,
      item: target?.item,
      comment: ACTION_TEXT[action],
      req,
      origin: 'partner' as const
    }
    if (action === 'read') {
      if (!target) return
      const key = `partner-read:${currentTenantKey()}:${caller.userId}:${target.collection}:${target.item}`
      const redis = (app as { redis?: Parameters<typeof logActivityThrottled>[0] }).redis
      const id = await logActivityThrottled(redis, key, READ_FOLD_SECONDS, activity)
      // null = already read today (or the write failed): no second row either way.
      if (id === null) return
    } else if (target) {
      await logActivity(activity)
    }
    await recordPartnerActivity({
      orgId: caller.orgId,
      userId: caller.userId,
      action,
      collection: target?.collection,
      item: target?.item,
      detail: clean
    })
  } catch (err) {
    app.log?.warn?.({ err, action }, 'partner audit write failed')
  }
}

/**
 * A full sign-in on a partner host (password and second factor both done) by a core partner
 * member: one 'sign_in' row in its organisation's partner activity (the admin Activity tab and
 * its per-organisation export). Staff and extension-owned accounts (no core partner caller) write
 * nothing here. Never throws.
 */
export async function auditPartnerSignIn(
  app: FastifyInstance,
  req: FastifyRequest | undefined,
  userId: string,
  method: 'totp' | 'email' | 'setup'
): Promise<void> {
  try {
    const { partnerCallerOf } = await import('./membership.js')
    const caller = await partnerCallerOf(String(userId))
    if (!caller) return
    await partnerAudit(app, req, caller, 'sign_in', undefined, { method })
  } catch (err) {
    app.log?.warn?.({ err }, 'partner sign-in audit failed')
  }
}

export type PartnerActivityRow = {
  id: number
  action: string
  collection: string | null
  item: string | null
  userId: string | null
  userName: string
  createdAt: Date | string | null
  detail: Record<string, unknown> | null
}

function parseDetail(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object') return v as Record<string, unknown>
  if (typeof v !== 'string' || !v) return null
  try {
    const j = JSON.parse(v)
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * One organisation's own people: the ids (lower case) and their display names. Anyone else
 * (staff, a removed member) is not in either, and reads "Staff" wherever names are shown.
 */
export async function partnerOrgNames(
  orgId: string
): Promise<{ own: Set<string>; names: Map<string, string> }> {
  const members = (await db('nivaro_partner_members')
    .where('org_id', orgId)
    .select('user_id')) as Array<{ user_id: string }>
  const own = new Set(members.map((m) => String(m.user_id).toLowerCase()))
  const names = new Map<string, string>()
  if (own.size) {
    const users = (await db('nivaro_users')
      .whereIn('id', [...own])
      .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
    for (const u of users) {
      const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
      names.set(String(u.id).toLowerCase(), full || String(u.email ?? 'Partner'))
    }
  }
  return { own, names }
}

/**
 * One organisation's partner activity, newest first. Names come only for the organisation's own
 * people; anyone else (staff, a removed member) reads "Staff".
 */
export async function listPartnerActivity(where: {
  orgId: string
  since?: Date
  limit?: number
  collection?: string
  item?: string
}): Promise<PartnerActivityRow[]> {
  const limit = Math.min(Math.max(Math.trunc(where.limit ?? 100) || 100, 1), 500)
  const q = db('nivaro_partner_activity').where('org_id', where.orgId)
  if (where.since) q.where('created_at', '>=', where.since)
  if (where.collection) q.where('collection', where.collection)
  if (where.item) q.where('item', where.item)
  const rows = (await q.orderBy('id', 'desc').limit(limit)) as Array<Record<string, unknown>>
  const { own, names } = await partnerOrgNames(where.orgId)
  return rows.map((r) => {
    const uid = r.user_id == null ? null : String(r.user_id)
    const key = uid?.toLowerCase() ?? ''
    return {
      id: Number(r.id),
      action: String(r.action),
      collection: (r.collection as string | null) ?? null,
      item: (r.item as string | null) ?? null,
      userId: uid && own.has(key) ? uid : null,
      userName: uid && own.has(key) ? (names.get(key) ?? 'Partner') : 'Staff',
      createdAt: (r.created_at as Date | string | null) ?? null,
      detail: parseDetail(r.detail)
    }
  })
}
