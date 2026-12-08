import { randomUUID } from 'node:crypto'
import { db } from '../../db/index.js'
import { appBox } from '../app-state.js'
import { hasCommentMetaColumn } from '../trackers/comment-badge.js'
import { PartnerRefusal } from './errors.js'

/**
 * An organisation's comment thread on a record (nivaro_comments.partner_org_id): the one place
 * that stores, lists and edits those comments. The partner route, the staff route and
 * ctx.partners (extension-api.ts) all go through here, so a partner's words are always escaped on
 * the way in, read back as plain text, and a reply always belongs to the same thread as the
 * comment it answers (nivaro_comments.reply_to, migration 605).
 *
 * Plain text in (what a person typed), escaped HTML stored (the thread everyone reads is HTML),
 * plain text out. A database behind 605 has no reply_to: comments still work, without links.
 */

export const PARTNER_COMMENT_MAX = 10_000
/** Comment ids are uuids; reply_to is a string(36) column. */
const COMMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** ctx.partners.comments: most items asked at once. */
export const PARTNER_THREAD_ITEMS_MAX = 500
/** Items per query (a driver's parameter cap, with the spelling variants of an id). */
const ITEM_CHUNK = 250
const REPLY_TO_TTL_MS = 30_000

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A stored comment as plain text: tags dropped, entities decoded (&amp; last, so "&amp;lt;" reads
 *  "&lt;", not "<"). */
export function plainOf(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Plain text in; the stored form is escaped HTML (the thread everyone reads is HTML), so what a
 *  partner types can never become markup on the staff side. */
export function storedForm(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

const lower = (v: unknown) => String(v ?? '').toLowerCase()

/** Whether `text` is a postable plain comment: a non-empty string of at most PARTNER_COMMENT_MAX
 *  characters once trimmed. Answers the trimmed text, or throws INVALID. */
export function cleanCommentText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > PARTNER_COMMENT_MAX * 4)
    throw new PartnerRefusal('INVALID')
  const text = raw.trim()
  if (!text || text.length > PARTNER_COMMENT_MAX) throw new PartnerRefusal('INVALID')
  return text
}

// ─── the reply_to column (migration 605) ──────────────────────────────────────

/** Present stays cached; absent is looked at again after the TTL (a migration may run later). */
const replyToProbe = appBox<{ at: number; has: boolean } | null>(() => null)

/** Whether this database has nivaro_comments.reply_to yet. Never throws (a failed check = no). */
export async function commentReplyToOn(): Promise<boolean> {
  const hit = replyToProbe.value
  if (hit && (hit.has || Date.now() - hit.at < REPLY_TO_TTL_MS)) return hit.has
  let has = false
  try {
    has = await db.schema.hasColumn('nivaro_comments', 'reply_to')
  } catch {
    return false
  }
  replyToProbe.value = { at: Date.now(), has }
  return has
}

export function forgetCommentReplyToProbe(): void {
  replyToProbe.reset()
}

type Db = typeof db

/** Whether `replyTo` is a live comment of this very organisation thread (same record, same
 *  organisation). Reads through `k` (a transaction holds the parent's lock). */
export async function replyTargetOk(
  k: Db,
  thread: { collection: string; item: string; orgId: string },
  replyTo: unknown
): Promise<boolean> {
  if (typeof replyTo !== 'string' || !COMMENT_ID_RE.test(replyTo)) return false
  const parent = (await k('nivaro_comments')
    .where('id', replyTo)
    .first('collection', 'item', 'partner_org_id', 'deleted_at')) as
    | Record<string, unknown>
    | undefined
  return !!parent && !parent.deleted_at && sameThread(parent, thread)
}

function sameThread(
  row: Record<string, unknown>,
  thread: { collection: string; item: string; orgId: string }
): boolean {
  return (
    row.partner_org_id != null &&
    lower(row.partner_org_id) === lower(thread.orgId) &&
    String(row.collection) === thread.collection &&
    String(row.item) === String(thread.item)
  )
}

// ─── post ─────────────────────────────────────────────────────────────────────

export type PostedThreadComment = { id: string; created: boolean; createdAt: Date }

/**
 * Stores a comment in an organisation's thread on a record (`item` = the stored record key).
 * `text` is plain (trimmed, within PARTNER_COMMENT_MAX: cleanCommentText). `replyTo` must be a
 * live comment of the same thread (INVALID otherwise; BUSY on a database behind 605). With
 * `firstReplyOnly` (needs `replyTo`) the parent's row is locked and an existing reply to it by
 * anyone who is not one of the organisation's own people ends the call there: `created: false`
 * and that reply's id, so two concurrent answers make one comment. Tells nobody: the caller
 * announces, touches, notifies and audits.
 */
export async function postPartnerThreadComment(input: {
  collection: string
  item: string
  orgId: string
  userId: string
  text: string
  replyTo?: string | null
  firstReplyOnly?: boolean
  /** Stored on the comment (migration 532 `meta`; skipped on a database behind it), e.g. an
   *  emailed reply's {"via":"email","email_key":…}. */
  meta?: Record<string, unknown> | null
}): Promise<PostedThreadComment> {
  const text = cleanCommentText(input.text)
  const thread = { collection: input.collection, item: String(input.item), orgId: input.orgId }
  // Stored lower-cased: nivaro_comments.id reads back UPPER case on SQL Server (uniqueidentifier)
  // while reply_to is plain text kept as written, so one spelling is the only one that pairs.
  const replyTo = input.replyTo == null ? null : lower(input.replyTo)
  if (input.firstReplyOnly && replyTo === null) throw new PartnerRefusal('INVALID')
  if (replyTo !== null && !(await commentReplyToOn())) throw new PartnerRefusal('BUSY')
  const id = randomUUID()
  const now = new Date()
  const row = {
    id,
    collection: thread.collection,
    item: thread.item,
    user: input.userId,
    text: storedForm(text),
    partner_org_id: thread.orgId,
    ...(replyTo !== null ? { reply_to: replyTo } : {}),
    ...(input.meta && (await hasCommentMetaColumn()) ? { meta: JSON.stringify(input.meta) } : {}),
    created_at: now,
    updated_at: now
  }
  if (replyTo === null) {
    await db('nivaro_comments').insert(row)
    return { id, created: true, createdAt: now }
  }
  return db.transaction(async (trx) => {
    // The parent's row is the lock: a second answer waits here, then sees the first one.
    const parent = (await trx('nivaro_comments')
      .where('id', replyTo)
      .forUpdate()
      .first('collection', 'item', 'partner_org_id', 'deleted_at')) as
      | Record<string, unknown>
      | undefined
    if (!parent || parent.deleted_at || !sameThread(parent, thread))
      throw new PartnerRefusal('INVALID')
    if (input.firstReplyOnly) {
      const existing = (await trx('nivaro_comments')
        .whereRaw('LOWER(reply_to) = ?', [replyTo])
        .whereNull('deleted_at')
        .whereNotIn(
          'user',
          trx('nivaro_partner_members').where('org_id', thread.orgId).select('user_id')
        )
        .orderBy('created_at', 'asc')
        .first('id', 'created_at')) as { id: unknown; created_at: unknown } | undefined
      if (existing) {
        const at = existing.created_at instanceof Date ? existing.created_at : now
        return { id: lower(existing.id), created: false, createdAt: at }
      }
    }
    await trx('nivaro_comments').insert(row)
    return { id, created: true, createdAt: now }
  })
}

// ─── list ─────────────────────────────────────────────────────────────────────

export type PartnerThreadRow = {
  id: string
  orgItem: string
  userId: string | null
  fromPartner: boolean
  text: string
  replyTo: string | null
  createdAt: string
  updatedAt: string | null
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(v as string | number)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** An id as asked and its other spellings (a uuid is stored in either case on some engines). */
function spellings(item: string): string[] {
  return /[a-f]/i.test(item) ? [...new Set([item, item.toLowerCase(), item.toUpperCase()])] : [item]
}

/**
 * The organisation threads on `items` of `collection`, oldest first, keyed by the item as asked
 * (an item with no comment has no key). Either `orgs` (organisation id → linked item: only those
 * threads) or `workspaces` (lower-case workspace ids: every organisation of those workspaces) names
 * what is read. `text` is plain. INVALID on more than PARTNER_THREAD_ITEMS_MAX items.
 */
export async function listPartnerThreads(input: {
  collection: string
  items: string[]
  orgs?: Map<string, string>
  workspaces?: Set<string>
}): Promise<Map<string, PartnerThreadRow[]>> {
  const out = new Map<string, PartnerThreadRow[]>()
  if (input.items.length > PARTNER_THREAD_ITEMS_MAX) throw new PartnerRefusal('INVALID')
  if (input.items.length === 0) return out
  if (input.orgs ? input.orgs.size === 0 : !input.workspaces?.size) return out
  const asked = new Map<string, string>() // spelling → item as asked
  for (const it of input.items)
    for (const sp of spellings(it)) if (!asked.has(sp)) asked.set(sp, it)
  const spelled = [...asked.keys()]
  const withReply = await commentReplyToOn()
  const rows: Array<Record<string, unknown>> = []
  for (let i = 0; i < spelled.length; i += ITEM_CHUNK) {
    const q = db('nivaro_comments')
      .where('collection', input.collection)
      .whereIn('item', spelled.slice(i, i + ITEM_CHUNK))
      .whereNull('deleted_at')
    if (input.orgs) q.whereIn('partner_org_id', [...input.orgs.keys()])
    else q.whereNotNull('partner_org_id')
    rows.push(
      ...((await q.select(
        'id',
        'item',
        'user',
        'text',
        'partner_org_id',
        'created_at',
        'updated_at',
        ...(withReply ? ['reply_to'] : [])
      )) as Array<Record<string, unknown>>)
    )
  }
  if (rows.length === 0) return out
  // The organisations the rows belong to: their linked items, and (in workspace mode) their
  // workspace.
  const orgItemOf = new Map<string, string>()
  if (input.orgs) for (const [id, item] of input.orgs) orgItemOf.set(lower(id), item)
  else {
    const ids = [...new Set(rows.map((r) => String(r.partner_org_id)))]
    for (let i = 0; i < ids.length; i += ITEM_CHUNK) {
      const orgs = (await db('nivaro_partner_orgs')
        .whereIn('id', ids.slice(i, i + ITEM_CHUNK))
        .select('id', 'workspace_id', 'linked_item')) as Array<Record<string, unknown>>
      for (const o of orgs)
        if (input.workspaces?.has(lower(o.workspace_id)))
          orgItemOf.set(lower(o.id), String(o.linked_item))
    }
  }
  const orgIds = [...orgItemOf.keys()]
  if (orgIds.length === 0) return out
  const members: Array<{ user_id: unknown; org_id: unknown }> = []
  for (let i = 0; i < orgIds.length; i += ITEM_CHUNK)
    members.push(
      ...((await db('nivaro_partner_members')
        .whereIn('org_id', orgIds.slice(i, i + ITEM_CHUNK))
        .select('user_id', 'org_id')) as Array<{ user_id: unknown; org_id: unknown }>)
    )
  const own = new Set(members.map((m) => `${lower(m.org_id)}:${lower(m.user_id)}`))
  rows.sort((a, b) => {
    const ta = new Date(a.created_at as string).getTime() || 0
    const tb = new Date(b.created_at as string).getTime() || 0
    return ta - tb || String(a.id).localeCompare(String(b.id))
  })
  for (const r of rows) {
    const itemAsked = asked.get(String(r.item))
    const orgItem = orgItemOf.get(lower(r.partner_org_id))
    if (itemAsked === undefined || orgItem === undefined) continue
    const userId = r.user == null || r.user === '' ? null : String(r.user)
    const list = out.get(itemAsked) ?? []
    list.push({
      id: lower(r.id),
      orgItem,
      userId,
      fromPartner: userId !== null && own.has(`${lower(r.partner_org_id)}:${lower(userId)}`),
      text: plainOf(String(r.text ?? '')),
      replyTo: r.reply_to == null || r.reply_to === '' ? null : lower(r.reply_to),
      createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
      updatedAt: iso(r.updated_at)
    })
    out.set(itemAsked, list)
  }
  return out
}

// ─── edit ─────────────────────────────────────────────────────────────────────

/**
 * A staff person changes the text of a staff comment in an organisation's thread. The text the
 * comment had is kept as a version (nivaro_comment_versions, migration 454) in the same
 * transaction. NOT_FOUND for a comment that is missing, deleted, not in an organisation's
 * thread, or written by one of that organisation's own people (a partner's words are never
 * edited from here). Answers the comment's record, so the caller can refresh it.
 */
export async function editPartnerThreadComment(input: {
  id: string
  text: string
  by: string
}): Promise<{ collection: string; item: string; orgId: string }> {
  const text = cleanCommentText(input.text)
  if (typeof input.id !== 'string' || !COMMENT_ID_RE.test(input.id))
    throw new PartnerRefusal('INVALID')
  return db.transaction(async (trx) => {
    const row = (await trx('nivaro_comments').where('id', input.id).forUpdate().first()) as
      | Record<string, unknown>
      | undefined
    if (!row || row.deleted_at || row.partner_org_id == null) throw new PartnerRefusal('NOT_FOUND')
    const author = row.user == null ? null : String(row.user)
    if (author) {
      const isPartner = await trx('nivaro_partner_members')
        .where({ org_id: row.partner_org_id, user_id: author })
        .first('user_id')
      if (isPartner) throw new PartnerRefusal('NOT_FOUND')
    }
    const last = (await trx('nivaro_comment_versions')
      .where('comment', input.id)
      .max({ v: 'version' })
      .first()) as { v: number | null } | undefined
    await trx('nivaro_comment_versions').insert({
      comment: input.id,
      version: Number(last?.v ?? 0) + 1,
      text: row.text,
      user: input.by,
      created_at: new Date()
    })
    await trx('nivaro_comments')
      .where('id', input.id)
      .update({ text: storedForm(text), updated_at: new Date() })
    return {
      collection: String(row.collection),
      item: String(row.item),
      orgId: String(row.partner_org_id)
    }
  })
}

// ─── import (scripts only) ────────────────────────────────────────────────────

/**
 * Script-only (the vendor portal's backfill of its old questions): stores one comment with the
 * id the caller chose, so a re-run finds it again. No notification, no event, no touch, no
 * listener. `text` is plain (escaped here), `userId` is the author as it was (a member or a staff
 * person; not checked), `replyTo` the id of its parent (a second import of the same parent
 * first). 'exists' = a comment with this id is already there (nothing written, not even when its
 * words differ). The organisation must exist (NOT_FOUND).
 */
export async function importPartnerThreadComment(input: {
  id: string
  collection: string
  item: string
  orgId: string
  userId: string | null
  text: string
  createdAt: Date | string
  updatedAt?: Date | string | null
  replyTo?: string | null
}): Promise<'inserted' | 'exists'> {
  if (typeof input.id !== 'string' || !COMMENT_ID_RE.test(input.id))
    throw new PartnerRefusal('INVALID')
  if (typeof input.collection !== 'string' || !input.collection) throw new PartnerRefusal('INVALID')
  if (typeof input.item !== 'string' && typeof input.item !== 'number')
    throw new PartnerRefusal('INVALID')
  const text = cleanCommentText(input.text)
  const at = input.createdAt instanceof Date ? input.createdAt : new Date(input.createdAt)
  if (Number.isNaN(at.getTime())) throw new PartnerRefusal('INVALID')
  const upd = input.updatedAt == null ? at : new Date(input.updatedAt)
  if (Number.isNaN(upd.getTime())) throw new PartnerRefusal('INVALID')
  const replyTo = input.replyTo == null ? null : input.replyTo
  if (replyTo !== null && (typeof replyTo !== 'string' || !COMMENT_ID_RE.test(replyTo)))
    throw new PartnerRefusal('INVALID')
  if (replyTo !== null && !(await commentReplyToOn())) throw new PartnerRefusal('BUSY')
  const org = await db('nivaro_partner_orgs').where('id', input.orgId).first('id')
  if (!org) throw new PartnerRefusal('NOT_FOUND')
  // The comment answered must be a live comment of this very thread (same record, same org).
  if (
    replyTo !== null &&
    !(await replyTargetOk(
      db,
      {
        collection: input.collection,
        item: String(input.item),
        orgId: String(org.id ?? input.orgId)
      },
      replyTo
    ))
  )
    throw new PartnerRefusal('INVALID')
  const exists = await db('nivaro_comments').where('id', input.id).first('id')
  if (exists) return 'exists'
  try {
    await db('nivaro_comments').insert({
      id: input.id,
      collection: input.collection,
      item: String(input.item),
      user: input.userId,
      text: storedForm(text),
      partner_org_id: String(org.id ?? input.orgId),
      ...(replyTo !== null ? { reply_to: lower(replyTo) } : {}),
      created_at: at,
      updated_at: upd
    })
  } catch (err) {
    // A concurrent run stored it first.
    if (await db('nivaro_comments').where('id', input.id).first('id')) return 'exists'
    throw err
  }
  return 'inserted'
}
