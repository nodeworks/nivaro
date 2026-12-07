import type { FastifyInstance } from 'fastify'
import { insertReturningRow } from '../../db/dialect/ef.js'
import { db } from '../../db/index.js'
import { getCollection } from '../collections.js'
import { detailColumn, notifyUser } from '../notification-channels.js'
import { emitPartnerEvent } from './bus.js'
import { partnerConfig } from './config.js'
import { PartnerRefusal } from './errors.js'
import { PARTNER_MAY_RANK, type PartnerCaller, type PartnerMay } from './types.js'
import { partnerMayOn } from './wall.js'

/**
 * Notifications to an organisation's people. The text is fixed per kind: it never carries a
 * comment, a field value or anything an internal note held. The one thing taken from the record
 * is a title, and only from fields the collection's partner view lists as readable (else the
 * record's id). The link points at the partner host, never at the request that raised the event.
 * Only active members of an active organisation hear anything, and only about records they can
 * see; the category is 'partner'.
 */

export type PartnerNotifyKind = 'share_added' | 'comment_reply' | 'record_moved' | 'invite_approved'

/**
 * An extension's kind (ctx.partners.notify) is a short lower-case word; the stored source kind is
 * `partner:<kind>`. An extension's text is stored as given (`text` is then required): the
 * EXTENSION owns that content and must hold nothing in it that its organisation may not read.
 */
export const PARTNER_NOTIFY_KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
export const PARTNER_NOTIFY_SUBJECT_MAX = 200
export const PARTNER_NOTIFY_MESSAGE_MAX = 1000
/** A link on the partner host: one path, no scheme, no host, no `//`. */
// `%` lets a query carry an encoded value (partner chat: `/chat?room=ch%3Aout-…`).
export const PARTNER_NOTIFY_PATH_RE = /^\/[A-Za-z0-9/_\-.#?=&%]{0,200}$/
export const partnerNotifyPathOk = (path: unknown): path is string => {
  if (typeof path !== 'string' || !PARTNER_NOTIFY_PATH_RE.test(path) || path.includes('//'))
    return false
  if (!path.includes('%')) return true
  // Only well-formed escapes, never an encoded slash, backslash or nul (a client that decodes
  // before routing must not be walked to `//host` or out of the path).
  if (/%(?![0-9A-Fa-f]{2})/.test(path) || /%(2f|5c|00)/i.test(path)) return false
  try {
    const decoded = decodeURIComponent(path)
    return !decoded.includes('//') && !decoded.includes('\\') && !decoded.includes('\0')
  } catch {
    return false
  }
}

export type PartnerNotifyEvent = {
  /** A core kind (fixed text) or an extension's kind (then `text` is required). */
  kind: PartnerNotifyKind | (string & {})
  collection?: string
  item?: string
  /** Tell this member only (and only when they are an active member of the organisation). */
  userId?: string
  /** An extension's own words (plain text; capped). Absent = the core kind's fixed text. */
  text?: { subject: string; message: string }
  /** The link's path on the partner host. Default `/records/<collection>/<item>`. */
  path?: string
  /** With a record: tell only members whose level on it is at least this. Default 'read'. */
  minMay?: PartnerMay
}

const TEXT: Record<PartnerNotifyKind, { subject: string; message: string }> = {
  share_added: {
    subject: 'A record was shared with your organisation',
    message: 'A new record is now available to your organisation.'
  },
  comment_reply: {
    subject: 'New reply on a shared record',
    message: 'There is a new reply on a record shared with your organisation.'
  },
  record_moved: {
    subject: 'A shared record moved to a new stage',
    message: 'A record shared with your organisation moved to a new stage.'
  },
  invite_approved: {
    subject: 'Your invitation was approved',
    message: 'Your organisation invitation was approved. You can now sign in.'
  }
}

const TITLE_MAX = 120

/** Field names in a "{{a}} {{b.c}}" display template (plain names only). */
function templateFields(template: unknown): string[] {
  if (typeof template !== 'string') return []
  const out: string[] = []
  for (const m of template.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) out.push(m[1])
  return out
}

/** The record's title from readable fields only: title, name, or the display template's fields. */
export async function partnerRecordTitle(
  collection: string,
  item: string,
  readable: readonly string[]
): Promise<string> {
  const fallback = `#${item}`
  // Each field is selected as the view spells it (the live column), never a literal 'title'.
  const spelled = new Map(readable.map((f) => [f.toLowerCase(), f]))
  const ok = new Set(spelled.keys())
  const pick: string[] = []
  const direct = ['title', 'name'].find((f) => ok.has(f))
  if (direct) pick.push(spelled.get(direct) as string)
  else {
    const tpl = templateFields(
      (await getCollection(collection).catch(() => undefined))?.display_template
    )
    // A template is used only whole: one hidden field and it is not used at all.
    if (tpl.length && tpl.every((f) => ok.has(f.toLowerCase())))
      pick.push(...tpl.map((f) => spelled.get(f.toLowerCase()) as string))
  }
  if (!pick.length) return fallback
  const row = (await db(collection).where('id', item).first(pick)) as
    | Record<string, unknown>
    | undefined
  const text = pick
    .map((f) => (row?.[f] == null ? '' : String(row[f]).trim()))
    .filter(Boolean)
    .join(' ')
  if (!text) return fallback
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text
}

/** The public origin of the organisation's partner host (no trailing slash); null when none. */
async function hostOrigin(workspaceId: string): Promise<string | null> {
  const cfg = await partnerConfig()
  const ws = String(workspaceId).toLowerCase()
  const hosts = cfg.hosts.filter((h) => h.workspaceId.toLowerCase() === ws && h.status === 'active')
  const withOrigin = hosts.find((h) => h.origin)
  const raw = withOrigin?.origin ?? (hosts[0] ? `https://${hosts[0].hostname}` : null)
  const fallback = cfg.workspaces.get(ws)?.frontendOrigin ?? null
  const origin = raw ?? fallback
  return origin ? origin.replace(/\/+$/, '') : null
}

/**
 * Tells an organisation's people about one event. Never throws: a failure tells nobody. Answers
 * how many people were told (0 on any failure; one person's failed delivery is not counted).
 */
export async function notifyPartnerOrg(
  app: FastifyInstance,
  orgId: string,
  ev: PartnerNotifyEvent
): Promise<number> {
  try {
    const own = ev.text
    const core = Object.hasOwn(TEXT, ev.kind) ? TEXT[ev.kind as PartnerNotifyKind] : null
    if (!own && !core) return 0
    if (own && (typeof own.subject !== 'string' || typeof own.message !== 'string')) return 0
    if (ev.path !== undefined && !partnerNotifyPathOk(ev.path)) return 0
    const org = (await db('nivaro_partner_orgs').where('id', orgId).first()) as
      | { id: string; workspace_id: string; linked_item: string; status: string }
      | undefined
    if (!org || org.status !== 'active') return 0
    const q = db('nivaro_partner_members').where({ org_id: org.id, status: 'active' })
    if (ev.userId) q.where('user_id', ev.userId)
    const members = (await q) as Array<{ user_id: string; is_org_admin: unknown }>
    if (!members.length) return 0
    const cfg = await partnerConfig()
    const ws = String(org.workspace_id).toLowerCase()
    const view = ev.collection ? cfg.views.get(ws)?.get(ev.collection.toLowerCase()) : undefined
    if (ev.collection && !view) return 0
    const origin = await hostOrigin(org.workspace_id)
    // An extension's text is its own: no title is added to it.
    const title =
      !own && view && ev.item
        ? await partnerRecordTitle(view.collection, String(ev.item), view.readable)
        : null
    const subject = own ? own.subject.slice(0, PARTNER_NOTIFY_SUBJECT_MAX) : (core?.subject ?? '')
    const base = own ? own.message.slice(0, PARTNER_NOTIFY_MESSAGE_MAX) : (core?.message ?? '')
    const message = title ? `${base} ${title}` : base
    const path =
      ev.path ??
      (ev.collection && ev.item
        ? `/records/${encodeURIComponent(ev.collection)}/${encodeURIComponent(String(ev.item))}`
        : null)
    const target = origin && path ? { kind: 'external' as const, url: `${origin}${path}` } : null
    const minRank = PARTNER_MAY_RANK[ev.minMay ?? 'read'] ?? PARTNER_MAY_RANK.read
    let told = 0
    for (const m of members) {
      if (ev.collection && ev.item) {
        const caller: PartnerCaller = {
          userId: String(m.user_id),
          orgId: String(org.id),
          orgItemId: String(org.linked_item),
          workspaceId: String(org.workspace_id),
          isOrgAdmin: !!m.is_org_admin
        }
        const may = await partnerMayOn(caller, ev.collection, String(ev.item))
        if (!may || PARTNER_MAY_RANK[may] < minRank) continue
      }
      try {
        // No collection / item here: those would make an internal record link out of it.
        const res = (await notifyUser(app, String(m.user_id), {
          subject,
          message,
          category: 'partner',
          channels: { inapp: true },
          source: { kind: `partner:${ev.kind}` },
          ...(target ? { target } : {})
        })) as { decision?: { dropped?: boolean } } | undefined
        emitPartnerEvent({ kind: 'notification', userId: String(m.user_id) })
        if (!res?.decision?.dropped) told++
      } catch {
        /* one person's failure never stops the rest */
      }
    }
    return told
  } catch {
    /* fail quiet: a notification is never worth failing the share that raised it */
    return 0
  }
}

/**
 * Script-only (the vendor portal's backfill of its old notices): stores one partner notification
 * with the same row shape notifyPartnerOrg makes (category 'partner', lane 'fyi', an external
 * target), WITHOUT fan-out, delivery rules, events or push. `userId` must be a member of the
 * organisation. Answers the notification's id; throws a PartnerRefusal (INVALID / NOT_FOUND) on
 * bad input.
 */
export async function importPartnerNotification(input: {
  userId: string
  orgId: string
  kind: string
  subject: string
  message: string
  path?: string | null
  createdAt: Date | string
  readAt?: Date | string | null
}): Promise<number> {
  const { userId, orgId, kind } = input
  if (typeof userId !== 'string' || !userId || typeof orgId !== 'string' || !orgId)
    throw new PartnerRefusal('INVALID')
  if (typeof kind !== 'string' || !PARTNER_NOTIFY_KIND_RE.test(kind))
    throw new PartnerRefusal('INVALID')
  if (typeof input.subject !== 'string' || !input.subject.trim())
    throw new PartnerRefusal('INVALID')
  if (typeof input.message !== 'string') throw new PartnerRefusal('INVALID')
  const path = input.path ?? null
  if (path !== null && !partnerNotifyPathOk(path)) throw new PartnerRefusal('INVALID')
  const at = input.createdAt instanceof Date ? input.createdAt : new Date(input.createdAt)
  if (Number.isNaN(at.getTime())) throw new PartnerRefusal('INVALID')
  const readAt =
    input.readAt == null
      ? null
      : input.readAt instanceof Date
        ? input.readAt
        : new Date(input.readAt)
  if (readAt && Number.isNaN(readAt.getTime())) throw new PartnerRefusal('INVALID')
  const org = (await db('nivaro_partner_orgs').where('id', orgId).first('id', 'workspace_id')) as
    | { id: string; workspace_id: string }
    | undefined
  if (!org) throw new PartnerRefusal('NOT_FOUND')
  const member = await db('nivaro_partner_members')
    .where({ user_id: userId, org_id: org.id })
    .first('user_id')
  if (!member) throw new PartnerRefusal('NOT_FOUND')
  const origin = path ? await hostOrigin(org.workspace_id) : null
  const target = origin && path ? { kind: 'external' as const, url: `${origin}${path}` } : null
  const row = (await insertReturningRow(db, 'nivaro_notifications', {
    recipient: userId,
    subject: input.subject.slice(0, PARTNER_NOTIFY_SUBJECT_MAX),
    status: readAt ? 'read' : 'inbox',
    timestamp: at,
    ...(readAt ? { read_at: readAt } : {}),
    message: input.message.slice(0, 500),
    target: target ? JSON.stringify(target) : null,
    kind: target ? 'external' : null,
    category: 'partner',
    lane: 'fyi',
    detail: detailColumn({
      why: { kind: `partner:${kind}`, text: 'Imported from the old vendor portal notices.' }
    })
  })) as { id?: unknown } | undefined
  const id = Number(row?.id)
  if (!Number.isFinite(id)) throw new PartnerRefusal('BUSY')
  return id
}
