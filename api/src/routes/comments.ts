import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { SUPPORT_TICKET_COLLECTION } from '../db/ops-signal.js'
import { requireAuth } from '../middleware/authenticate.js'
import { emitNotification } from '../plugins/socketio.js'
import { logActivity } from '../services/activity.js'
import { ensureAutoWatch } from '../services/auto-watch.js'
import { findRecordInstance } from '../services/branch-instances.js'
import { commentTextForPreview } from '../services/comment-images.js'
import { verifiedLineParent } from '../services/comment-line-parent.js'
import { commentCreated } from '../services/comment-listeners.js'
import { commentSeenBy } from '../services/comment-seen.js'
import {
  cleanCommentField,
  fieldCommentGate,
  fieldCommentQuery,
  fieldMayBeCommented,
  hasFieldCommentColumns,
  plainFieldLabel
} from '../services/field-comments.js'
import { idempotencyPreHandler } from '../services/idempotency.js'
import { agentBadgesForComments } from '../services/mcp-attribution.js'
import { mentionDeliveryFor, mentionStatuses } from '../services/mention-delivery.js'
import { mentionReceipts, receiptKey } from '../services/mention-receipts.js'
import { sendTeamsNotification } from '../services/microsoft.js'
import { notifyUser } from '../services/notification-channels.js'
import { renderNotificationTemplate } from '../services/notification-templates.js'
import { partnerTablesPresent } from '../services/partner/config.js'
import { notifyPartnerOrg } from '../services/partner/notify.js'
import { partnerMemberIds } from '../services/partner/org-labels.js'
import { commentReplyToOn, replyTargetOk } from '../services/partner/thread.js'
import { partnerMayOn, partnerPreviewUser, partnerWallOf } from '../services/partner/wall.js'
import { can } from '../services/permissions.js'
import { resolveStateOwners } from '../services/pipeline-engine.js'
import { recordDisplayRef } from '../services/record-display-ref.js'
import { announceRecordAspect, emitRecordEvent } from '../services/record-events.js'
import { loadRecordNotes } from '../services/record-notes.js'
import { canSeeRecordRoom, visibleRecordIds } from '../services/socket-access.js'
import {
  commentViaEmail,
  hasCommentMetaColumn,
  trackerBadgeOf
} from '../services/trackers/comment-badge.js'
import { commentWritten } from '../services/trackers/comment-out-hook.js'
import { seesAllRecords } from '../services/user-scopes.js'
import { viewAsCreators } from '../services/view-as-attribution.js'
import type { User } from '../types.js'

/** A ticket comment's edit / delete / resolve names no collection in SQL, so the route pokes the Support desk (S15). */
function pokeSupportForComment(collection: string): void {
  if (collection === SUPPORT_TICKET_COLLECTION) {
    void import('../services/ops-live.js').then((m) => m.pokeOps('support')).catch(() => {})
  }
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface CommentRow {
  id: string
  collection: string
  item: string
  user: string
  text: string
  created_at: Date
  updated_at: Date
  deleted_at?: Date | null
  deleted_by?: string | null
  /** #3232 (migration 521): the field the comment was left on; null = the whole record. */
  field?: string | null
  resolved_at?: Date | null
  resolved_by?: string | null
  /** Migration 603: the partner organisation's thread this comment belongs to; null = internal. */
  partner_org_id?: string | null
}

interface MentionUserRow {
  id: string
  first_name: string | null
  last_name: string | null
  email: string
}

const MENTION_RE = /(@[a-zA-Z0-9._-]+)/g

/** "@owners" in a comment fans out to whoever CURRENTLY resolves as the
 *  record's pipeline owners — the author doesn't have to know their names. */
const OWNERS_MENTION_RE = /(^|\s)@owners\b/i

async function resolveOwnerMentions(collection: string, item: string): Promise<MentionUserRow[]> {
  // The record's own instance (never a parallel-branch child), open only.
  const instance = await findRecordInstance<{
    id: string
    collection: string
    item: string
    template: string
    current_state: string | null
    completed_at: Date | null
  }>(collection, item)
  if (!instance?.current_state || instance.completed_at) return []
  const owners = await resolveStateOwners(
    instance.current_state,
    instance.id,
    collection,
    String(item)
  )
  return owners.map((o) => ({
    id: o.id,
    first_name: o.first_name,
    last_name: o.last_name,
    email: o.email
  }))
}

// Resolve @mentions in text to nivaro_users by email prefix or first_name match.
async function resolveMentions(text: string): Promise<MentionUserRow[]> {
  const matches = text.match(MENTION_RE)
  if (!matches || matches.length === 0) return []

  const handles = Array.from(new Set(matches.map((m) => m.slice(1).toLowerCase())))
  const found = new Map<string, MentionUserRow>()

  for (const handle of handles) {
    const users = (await db('nivaro_users')
      .where('status', 'active')
      .andWhere((qb) => {
        qb.whereRaw('LOWER(email) LIKE ?', [`${handle}@%`]).orWhereRaw('LOWER(first_name) = ?', [
          handle
        ])
      })
      .select('id', 'first_name', 'last_name', 'email')) as MentionUserRow[]
    for (const u of users) found.set(u.id, u)

    // Role mentions (#441): "@finance-approvers" (role name, spaces as
    // hyphens) fans the mention to every ACTIVE member of that role. The
    // client autocomplete inserts this form; a handle matching both a person
    // and a role notifies both — mentioning is deliberately generous.
    if (users.length === 0 || handle.includes('-')) {
      // User-group mentions (#682): the handle's hyphenated form IS a group
      // slug ("@field-techs"). Groups are tried FIRST — a group is more
      // specific than a role name — and only a miss falls through to roles.
      let groupMatched = false
      const group = (await db('nivaro_user_groups')
        .whereRaw('LOWER(slug) = ?', [handle])
        .first('id')
        .catch(() => undefined)) as { id: number } | undefined
      if (group) {
        const groupMembers = (await db('nivaro_user_group_members as m')
          .join('nivaro_users as u', 'u.id', 'm.user')
          .where('m.group_id', group.id)
          .where('u.status', 'active')
          .where('u.is_redacted', false)
          .limit(100)
          .select('u.id', 'u.first_name', 'u.last_name', 'u.email')) as MentionUserRow[]
        for (const u of groupMembers) found.set(u.id, u)
        groupMatched = true
      }

      if (!groupMatched) {
        const roleName = handle.replace(/-/g, ' ')
        const role = (await db('nivaro_roles')
          .whereRaw('LOWER(name) = ?', [roleName])
          .first('id')) as { id: string } | undefined
        if (role) {
          const members = (await db('nivaro_users')
            .where({ role: role.id, status: 'active' })
            .where('is_redacted', false)
            .limit(100)
            .select('id', 'first_name', 'last_name', 'email')) as MentionUserRow[]
          for (const u of members) found.set(u.id, u)
        }
      }
    }
  }

  return Array.from(found.values())
}

/**
 * May the caller open the record a comment thread hangs on? The record read
 * gate (role read, row filter, User Scopes — canSeeRecordRoom), not just the
 * collection: comments, notes and reactions on a record the caller cannot
 * open answer 404 like the record does. A history annotation (#372) hangs on
 * a revision row — judged by the revision's own record.
 */
async function recordVisible(
  req: Pick<FastifyRequest, 'user' | 'isAdmin'>,
  collection: string,
  item: string | number | null | undefined
): Promise<boolean> {
  if (await seesAllRecords(req.isAdmin, req.user)) return true
  if (item == null || item === '') return false
  if (collection === 'nivaro_revisions') {
    const rev = (await db('nivaro_revisions')
      .where({ id: Number(item) })
      .first('collection', 'item')) as { collection?: string; item?: string | number } | undefined
    if (!rev?.collection || rev.item == null) return false
    return canSeeRecordRoom(req.user!, rev.collection, String(rev.item), false)
  }
  return canSeeRecordRoom(req.user!, collection, String(item), false)
}

/**
 * The two record gates createCommentAs runs first, read-only: create permission on the
 * collection and the record itself visible to the caller. 200 = may comment, 403 / 404 as the
 * route answers. For callers that must know BEFORE writing (inbound-mail dry run).
 */
export async function commentGate(
  caller: CommentCaller,
  collection: string,
  item: string
): Promise<200 | 403 | 404> {
  if (collection === 'nivaro_revisions') return 403
  if (!caller.isAdmin && !(await can(caller.user, 'create', collection))) return 403
  if (!(await recordVisible(caller, collection, item))) return 404
  return 200
}

/**
 * Of the people a field comment mentions, those who may open the record and read the
 * field: the field-watch gate (subscribersWhoMayRead), judged as each recipient.
 * Lower-cased ids.
 */
async function fieldCommentListeners(
  ids: string[],
  collection: string,
  item: string,
  field: string
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  try {
    const users = (await db('nivaro_users')
      .whereIn('id', [...new Set(ids)])
      .select('id', 'email', 'first_name', 'last_name', 'role', 'status')) as User[]
    const { subscribersWhoMayRead } = await import('../hooks/field-watches.js')
    const ok = await subscribersWhoMayRead(users, collection, item, field)
    return new Set(ok.map((u) => String(u.id).toLowerCase()))
  } catch {
    return new Set()
  }
}

// ─── Partner threads (partner workspaces) ───────────────────────────────────

/** Whether this app keeps partner threads (nivaro_comments.partner_org_id arrives with the
 *  partner tables, migration 603). Never throws. */
async function partnerThreadsOn(): Promise<boolean> {
  return partnerTablesPresent().catch(() => false)
}

/** The organisation's own id (as stored) when it is ACTIVE and sees this record right now (a
 *  preview caller for it, at least 'read'); null otherwise. Staff post into an organisation's
 *  thread only then, and the row carries this id, never the one the request spelled. Never
 *  throws: a failure = null. */
async function orgSeesRecord(
  orgId: string,
  collection: string,
  item: string
): Promise<string | null> {
  try {
    const org = (await db('nivaro_partner_orgs').where('id', orgId).first('id', 'status')) as
      | { id: unknown; status: unknown }
      | undefined
    if (!org || org.id == null || org.status !== 'active') return null
    const id = String(org.id)
    const preview = await partnerPreviewUser(id)
    const wall = await partnerWallOf(preview)
    if (wall.kind !== 'partner') return null
    return (await partnerMayOn(wall.caller, collection, item)) != null ? id : null
  } catch {
    return null
  }
}

/** Organisation id (lower case) → name, for the threads a list shows. Never throws. */
async function partnerOrgNames(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (ids.length === 0) return out
  try {
    const rows = (await db('nivaro_partner_orgs')
      .whereIn('id', [...new Set(ids)])
      .select('id', 'name')) as Array<{ id: unknown; name: unknown }>
    for (const r of rows) out.set(String(r.id).toLowerCase(), String(r.name ?? ''))
  } catch {
    /* names are a label: the id still says which thread */
  }
  return out
}

const PARTNER_THREAD_REFUSED = {
  error: 'That organisation cannot see this record, so it has no thread here.',
  code: 'PARTNER_THREAD_REFUSED'
}

// ─── Routes ─────────────────────────────────────────────────────────────────

/** The 400 body when `text` links a file the writer cannot open (new links only). */
async function fileIdsRefused(
  req: Pick<FastifyRequest, 'user' | 'isAdmin'> & { workspaceId?: string | null },
  text: unknown,
  previous?: unknown
): Promise<{ error: string; code: string; field: string } | null> {
  const { assertFileIdsReadable } = await import('../services/file-access.js')
  try {
    await assertFileIdsReadable(
      'text',
      text,
      { user: req.user, isAdmin: req.isAdmin, workspaceId: req.workspaceId ?? null },
      previous
    )
    return null
  } catch (err) {
    const e = err as Error & { code?: string; statusCode?: number }
    if (e.statusCode !== 400) throw err
    return { error: e.message, code: String(e.code), field: 'text' }
  }
}

/** The body of POST /api/comments (and of a comment written for someone by the server, e.g. an
 *  email reply: services/inbound-mail). */
export type CommentPostBody = {
  collection: string
  item: string
  text: string
  field?: string
  field_label?: string
  /** A line comment (grid `row_comments`): the record the line belongs to. A mention then
   *  opens that record, when the line really is one of its lines and the writer may open it. */
  on_parent?: { collection?: string; item?: string | number }
  /** Partner workspaces: post into this organisation's thread (staff only; the organisation
   *  must see the record now, else 422). */
  partner_org_id?: string | null
  /** Partner workspaces: with `partner_org_id`, the comment of that organisation's thread
   *  (on this record) this one answers. */
  reply_to?: string | null
}

/** Who writes the comment: the signed-in request, or a person the server proved (inbound mail
 *  posts AS the sender, with every check below judged as them). */
export interface CommentCaller {
  user: NonNullable<FastifyRequest['user']>
  isAdmin: boolean
  workspaceId?: FastifyRequest['workspaceId']
  /** The request, when there is one (activity log: address, user agent). */
  req?: FastifyRequest
}

export interface CommentPostResult {
  status: number
  body: unknown
}

/**
 * Write one comment as `caller` — the whole of POST /api/comments: create permission, the record
 * judged as the caller (404 when they cannot open it), field and file checks, partner threads,
 * mentions + notifications, live events, activity. `opts.meta` is stored on the comment (migration
 * 532 `meta` column; skipped on a database behind it), e.g. {"via":"email"}.
 */
export async function createCommentAs(
  app: FastifyInstance,
  caller: CommentCaller,
  input: CommentPostBody,
  opts: { meta?: Record<string, unknown> } = {}
): Promise<CommentPostResult> {
  const done = (status: number, body: unknown): CommentPostResult => ({ status, body })
  const body = input
  if (!body?.collection || !body?.item || !body?.text) {
    return done(400, { error: 'collection, item and text are required' })
  }
  const rawOrg = body.partner_org_id
  if (rawOrg != null && rawOrg !== '' && (typeof rawOrg !== 'string' || rawOrg.length > 64)) {
    return done(400, { error: 'partner_org_id must be an organisation id' })
  }
  const askedOrgId = typeof rawOrg === 'string' && rawOrg !== '' ? rawOrg : null
  const rawReply = body.reply_to
  if (
    rawReply != null &&
    rawReply !== '' &&
    (typeof rawReply !== 'string' || rawReply.length > 36)
  ) {
    return done(400, { error: 'reply_to must be a comment id' })
  }
  const askedReplyTo =
    typeof rawReply === 'string' && rawReply !== '' ? rawReply.toLowerCase() : null
  // A reply links to a comment of an organisation's thread: it needs that thread.
  if (askedReplyTo && !askedOrgId) {
    return done(400, { error: 'reply_to needs partner_org_id' })
  }
  // #3232: a comment on one field of the record (`field`), else on the whole record.
  const field = cleanCommentField(body.field)
  if (field === 'invalid') {
    return done(400, { error: 'field must be a field name', code: 'BAD_FIELD' })
  }

  // Gate on create permission for the parent collection. History
  // annotations (#372) comment ON a revision row — gated by READ access
  // to the revision's own record collection instead (you can annotate
  // history you're allowed to see).
  if (body.collection === 'nivaro_revisions') {
    const rev = (await db('nivaro_revisions')
      .where({ id: Number(body.item) })
      .first('collection')) as { collection?: string } | undefined
    if (!rev) return done(404, { error: 'Revision not found' })
    if (!caller.isAdmin && !(await can(caller.user, 'read', rev.collection ?? '')))
      return done(403, { error: 'Forbidden' })
  } else if (!caller.isAdmin && !(await can(caller.user, 'create', body.collection))) {
    return done(403, { error: 'Forbidden' })
  }
  // …and on the record itself: no comment (and no @owners / @watchers
  // fan-out naming its people) on a record the caller cannot open.
  if (!(await recordVisible(caller, body.collection, body.item))) {
    return done(404, { error: 'Not found' })
  }
  if (field) {
    if (body.collection === 'nivaro_revisions' || !(await hasFieldCommentColumns())) {
      return done(409, {
        error: 'Comments on a single field are not available here yet',
        code: 'FIELD_COMMENTS_UNAVAILABLE'
      })
    }
    // Only a field the writer may read (and that exists): a thread never confirms a
    // field the caller cannot see.
    if (!(await fieldMayBeCommented(caller.user, !!caller.isAdmin, body.collection, field))) {
      return done(404, { error: 'Field not found', code: 'FIELD_NOT_FOUND' })
    }
  }
  // A comment may only link files its writer can open.
  const unreadable = await fileIdsRefused(caller, body.text)
  if (unreadable) return done(400, unreadable)
  // An organisation's thread hangs on a whole record an active organisation sees right now.
  let partnerOrgId: string | null = null
  if (askedOrgId) {
    partnerOrgId =
      body.collection === 'nivaro_revisions' || field || !(await partnerThreadsOn())
        ? null
        : await orgSeesRecord(askedOrgId, body.collection, String(body.item))
    if (!partnerOrgId) return done(422, PARTNER_THREAD_REFUSED)
  }
  if (askedReplyTo && partnerOrgId) {
    // The comment answered must be a live comment of THIS organisation's thread on THIS record.
    if (
      !(await commentReplyToOn()) ||
      !(await replyTargetOk(
        db,
        { collection: body.collection, item: String(body.item), orgId: partnerOrgId },
        askedReplyTo
      ))
    )
      return done(422, {
        error: "That comment is not in this organisation's thread",
        code: 'BAD_REPLY_TO'
      })
  }

  const userId = caller.user.id
  const id = randomUUID()
  const now = new Date()

  await db('nivaro_comments').insert({
    id,
    collection: body.collection,
    item: body.item,
    user: userId,
    text: body.text,
    created_at: now,
    updated_at: now,
    ...(field ? { field } : {}),
    ...(partnerOrgId ? { partner_org_id: partnerOrgId } : {}),
    ...(partnerOrgId && askedReplyTo ? { reply_to: askedReplyTo } : {}),
    ...(opts.meta && (await hasCommentMetaColumn()) ? { meta: JSON.stringify(opts.meta) } : {})
  })
  // A staff reply into an organisation's thread tells that organisation (fixed text, never
  // the comment; off the request, never fails it).
  let partnerOrgItem: string | null = null
  if (partnerOrgId) {
    void notifyPartnerOrg(app, partnerOrgId, {
      kind: 'comment_reply',
      collection: body.collection,
      item: String(body.item)
    })
    // The organisation's open pages (only its own) re-read the thread.
    void import('../services/partner/extension-api.js')
      .then((m) => m.partnerTouchOrgThread(app, partnerOrgId, body.collection, String(body.item)))
      .catch(() => 0)
    partnerOrgItem = await db('nivaro_partner_orgs')
      .where('id', partnerOrgId)
      .first('linked_item')
      .then((o: { linked_item?: unknown } | undefined) =>
        o?.linked_item == null ? null : String(o.linked_item)
      )
      .catch(() => null)
  }
  // GitLab sync: a whole-issue comment on a linked issue goes to GitLab (outbox, background
  // pool; never slows or fails this request).
  void commentWritten(id, body.collection, field || null)
  // Extensions listening for comments (ctx.comments.onCreated): off the request, never fails it.
  void commentCreated({
    id,
    collection: body.collection,
    item: String(body.item),
    field: field || null,
    text: body.text,
    author: userId,
    writtenBy: userId,
    source: 'comment',
    partnerOrgId,
    partnerOrgItem
  })
  // Auto-watch (#400): commenting subscribes the commenter when their
  // preference says so — fire-and-forget.
  void ensureAutoWatch(userId, body.collection, body.item, 'commented')
  // #1874: list/queue rows showing a comment count refresh it.
  announceRecordAspect(body.collection, body.item, '$comments')
  // Live comments (#280): co-viewers' threads update the moment this
  // lands — record-room broadcast, clients invalidate the comments query.
  // Cloud: the record room of this request's tenant (tenant-rooms.ts).
  // Ids only — never who wrote it (machine / API-key sockets sit in the record room too).
  emitRecordEvent(body.collection, body.item, 'record:comment')

  // Resolve and persist mentions. "@owners" expands to the record's
  // current pipeline owners (resolved server-side, so the set is always
  // the live one — never a stale name list); resolution failures degrade
  // to no extra recipients rather than blocking the comment.
  const mentioned = await resolveMentions(body.text)
  // @watchers (#374): one token notifying everyone watching the record —
  // field-watch subscribers + notification subscribers on this collection.
  if (/@\[?watchers\]?\b/i.test(body.text)) {
    try {
      const watcherRows = (await db('nivaro_field_watches as w')
        .join('nivaro_field_watch_subscribers as ws', 'ws.watch', 'w.id')
        .where('w.collection', body.collection)
        .where((q) => q.where('w.item_id', body.item).orWhereNull('w.item_id'))
        .distinct('ws.user')) as Array<{ user: string }>
      const subRows = (await db('nivaro_notification_subscriptions')
        .where({ collection: body.collection, is_active: true })
        .where((q) =>
          q
            .whereNull('filter_field')
            .orWhereNot('filter_field', 'id')
            .orWhere('filter_value', String(body.item))
        )
        .distinct('user')) as Array<{ user: string }>
      const seenW = new Set(mentioned.map((u) => u.id))
      for (const r of [...watcherRows, ...subRows]) {
        if (seenW.has(r.user)) continue
        seenW.add(r.user)
        mentioned.push({ id: r.user } as never)
      }
    } catch {
      /* watcher expansion is best-effort */
    }
  }
  if (OWNERS_MENTION_RE.test(body.text)) {
    try {
      const owners = await resolveOwnerMentions(body.collection, body.item)
      const seen = new Set(mentioned.map((u) => u.id))
      for (const o of owners) {
        if (seen.has(o.id)) continue
        seen.add(o.id)
        mentioned.push(o)
      }
    } catch {
      /* owners are extra recipients, never a reason the note fails */
    }
  }
  // #3232: a field comment reaches only people who may open THIS record and read the
  // field (judged as each recipient: row filter, User Scopes, field list). The mention is
  // still stored for the others; they hear nothing about a record they cannot open.
  const mayHear = field
    ? await fieldCommentListeners(
        mentioned.map((u) => u.id),
        body.collection,
        String(body.item),
        field
      )
    : null
  const fieldLabel = field ? plainFieldLabel(field, body.field_label) : null
  // A line comment's mention opens the record the line sits on (its Lines grid), named
  // "a line of <record>" — never a record the line does not belong to.
  const lineParent =
    !field && mentioned.length > 0 && body.on_parent
      ? await verifiedLineParent(db, body.collection, String(body.item), body.on_parent, (c, i) =>
          recordVisible(caller, c, i)
        )
      : null
  for (const u of mentioned) {
    await db('nivaro_comment_mentions').insert({ comment: id, user: u.id })

    // Don't notify yourself.
    if (u.id === userId) continue
    if (mayHear && !mayHear.has(String(u.id).toLowerCase())) continue

    // The record by its readable id, read as the person mentioned (#776).
    const recordRef = lineParent
      ? `a line of ${await recordDisplayRef(lineParent.collection, lineParent.item, { recipient: u.id })}`
      : await recordDisplayRef(body.collection, body.item, { recipient: u.id })
    let subject = `You were mentioned on ${recordRef}`
    const readable = commentTextForPreview(body.text)
    let message = readable.slice(0, 100)
    const actorName =
      [caller.user?.first_name, caller.user?.last_name].filter(Boolean).join(' ').trim() ||
      caller.user?.email ||
      'Someone'
    // Notification templates: `notification:comment_mention` rewrites
    // the wording; the hardcoded line stays the default.
    if (fieldLabel) {
      subject = `You were mentioned on ${fieldLabel} in ${recordRef}`
      message = `On ${fieldLabel}: ${readable}`.slice(0, 100)
    }
    const templated = await renderNotificationTemplate('comment_mention', {
      actor: actorName,
      collection: body.collection,
      record: body.item,
      record_ref: recordRef,
      text: readable.slice(0, 300),
      field: field ?? '',
      field_label: fieldLabel ?? ''
    }).catch(() => null)
    if (templated) {
      subject = templated.subject
      message = templated.message || message
    }
    // A mention is addressed to the person — it always lands (no record
    // mute / presence suppression), and the row offers an inline reply
    // straight back onto the record's thread.
    await notifyUser(app, u.id, {
      subject,
      message,
      sender: userId,
      collection: body.collection,
      item: body.item,
      category: 'mentions',
      always_inbox: true,
      // A field comment opens the record scrolled to and highlighting that field; a line
      // comment opens the record the line belongs to.
      target: lineParent
        ? { kind: 'record', collection: lineParent.collection, id: lineParent.item }
        : {
            kind: 'record',
            collection: body.collection,
            id: body.item,
            action: 'reply',
            ...(field ? { query: fieldCommentQuery(field) } : {})
          }
    }).catch(() => undefined)

    sendTeamsNotification({ title: subject, text: message }).catch(() => {})
  }

  // (No comment-text broadcast here: the record room's `record:comment` above — ids only —
  // is how co-viewers learn of a new comment; they read it through the comments route.)

  const row = (await db('nivaro_comments').where({ id }).first()) as CommentRow
  await logActivity({
    action: 'create',
    collection: 'nivaro_comments',
    item: id,
    user: userId,
    req: caller.req,
    comment: `${body.collection}:${body.item}`
  })
  return done(201, {
    data: {
      ...row,
      mentions: mentioned.map((u) => ({
        id: u.id,
        first_name: u.first_name,
        last_name: u.last_name,
        email: u.email
      }))
    }
  })
}

export async function commentsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)
  // Partner workspaces: these are the INTERNAL comment routes. A partner caller (or a denied
  // wall) is answered like a missing route; partners comment through the partner API.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.user) return
    let internal = false
    try {
      internal = (await partnerWallOf(req.user, req)).kind === 'internal'
    } catch {
      internal = false
    }
    if (!internal) return reply.code(404).send({ error: 'Not found' })
  })
  // Idempotency-Key on a comment write (post, edit, delete, resolve, react): an app's
  // automatic retry after a lost answer gets the first answer, never a second comment or a
  // reaction toggled back off. Runs after authentication.
  app.addHook('preHandler', idempotencyPreHandler('comments'))

  // List comments for a record
  app.get<{ Querystring: { collection?: string; item?: string } }>('/', async (req, reply) => {
    const { collection, item } = req.query
    if (!collection || !item) {
      return reply.code(400).send({ error: 'collection and item are required' })
    }

    if (!(await recordVisible(req, collection, item))) {
      return reply.code(404).send({ error: 'Not found' })
    }

    const fieldCols = await hasFieldCommentColumns()
    const metaCol = await hasCommentMetaColumn()
    const partnerCol = await partnerThreadsOn()
    const allComments = (await db('nivaro_comments as c')
      .leftJoin('nivaro_users as u', 'c.user', 'u.id')
      .where({ 'c.collection': collection, 'c.item': item })
      .orderBy('c.created_at', 'asc')
      .select(
        'c.id',
        'c.collection',
        'c.item',
        'c.user',
        'c.text',
        'c.created_at',
        'c.updated_at',
        'c.deleted_at',
        'c.deleted_by',
        ...(fieldCols ? ['c.field', 'c.resolved_at'] : []),
        ...(metaCol ? ['c.meta'] : []),
        ...(partnerCol ? ['c.partner_org_id'] : []),
        'u.first_name',
        'u.last_name',
        'u.email'
      )) as Array<
      CommentRow & {
        first_name: string | null
        last_name: string | null
        email: string | null
        meta?: unknown
      }
    >
    // A field comment shows only to people who may read that field (#3232).
    const mayReadField = fieldCols
      ? await fieldCommentGate(req.user!, !!req.isAdmin, collection)
      : () => true
    const comments = allComments.filter((c) => mayReadField(c.field))
    // Partner workspaces — the `origin` contract the staff UI codes against (`=== 'partner'`),
    // the same rule as record history and the timeline: a comment whose author has a partner
    // member row reads 'partner', every other one 'person'. One batch read of the member rows,
    // so the UI never guesses from the stored text.
    const partnerAuthors = partnerCol
      ? await partnerMemberIds(comments.map((c) => c.user))
      : new Set<string>()
    // Partner threads: staff see which organisation each thread belongs to, by name.
    const orgNames = await partnerOrgNames(
      comments
        .map((c) => c.partner_org_id)
        .filter((v): v is string => !!v)
        .map(String)
    )

    // Edit history: how many earlier versions each comment has (edited = at least one).
    const ids0 = comments.map((c) => c.id)
    const versionCounts = new Map<string, number>()
    if (ids0.length) {
      const vc = (await db('nivaro_comment_versions')
        .whereIn('comment', ids0)
        .groupBy('comment')
        .select('comment')
        .count({ n: '*' })) as Array<{ comment: string; n: number | string }>
      for (const r of vc) versionCounts.set(String(r.comment).toLowerCase(), Number(r.n))
    }
    const deleterIds = [...new Set(comments.map((c) => c.deleted_by).filter(Boolean))] as string[]
    const deleterNames = new Map<string, string>()
    if (deleterIds.length) {
      const du = (await db('nivaro_users')
        .whereIn('id', deleterIds)
        .select('id', 'first_name', 'last_name', 'email')) as MentionUserRow[]
      for (const d of du) {
        deleterNames.set(
          String(d.id).toLowerCase(),
          [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || d.email
        )
      }
    }

    const ids = comments.map((c) => c.id)
    const mentions = ids.length
      ? ((await db('nivaro_comment_mentions as m')
          .leftJoin('nivaro_users as u', 'm.user', 'u.id')
          .whereIn('m.comment', ids)
          .select(
            'm.id',
            'm.comment',
            'm.user',
            'u.first_name',
            'u.last_name',
            'u.email'
          )) as Array<{
          id: number
          comment: string
          user: string
          first_name: string | null
          last_name: string | null
          email: string | null
        }>)
      : []

    const mentionsByComment = new Map<string, typeof mentions>()
    for (const m of mentions) {
      const arr = mentionsByComment.get(m.comment) ?? []
      arr.push(m)
      mentionsByComment.set(m.comment, arr)
    }

    // Reactions, aggregated per comment: [{emoji, count, mine}].
    const reactionRows = ids.length
      ? ((await db('nivaro_comment_reactions')
          .whereIn('comment', ids)
          .select('comment', 'user', 'emoji')
          .catch(() => [])) as Array<{ comment: string; user: string; emoji: string }>)
      : []
    const reactionsByComment = new Map<
      string,
      Array<{ emoji: string; count: number; mine: boolean }>
    >()
    for (const r of reactionRows) {
      const list = reactionsByComment.get(r.comment) ?? []
      let agg = list.find((a) => a.emoji === r.emoji)
      if (!agg) {
        agg = { emoji: r.emoji, count: 0, mine: false }
        list.push(agg)
      }
      agg.count++
      if (String(r.user).toUpperCase() === String(req.user!.id).toUpperCase()) agg.mine = true
      reactionsByComment.set(r.comment, list)
    }

    // Read receipts (#2117): who has opened the record or read the mention since it was
    // written. Only for a reader who can open this very record (row filter and scopes too).
    const receipts =
      mentions.length > 0 && (await canSeeRecordRoom(req.user!, collection, item, !!req.isAdmin))
        ? await mentionReceipts(
            collection,
            item,
            mentions.map((m) => ({
              comment: m.comment,
              user: m.user,
              at: comments.find((c) => c.id === m.comment)?.created_at ?? new Date()
            }))
          )
        : new Map<string, string>()

    // "Seen by Beth, Mark" (realtime round 7): who opened the record since each comment was
    // written — only people who may open this record (and read a field comment's field), judged
    // as each of them; View-as opens never count (services/comment-seen.ts).
    const seenBy = await commentSeenBy(
      collection,
      String(item),
      comments.filter((c) => !c.deleted_at),
      req.user!.id,
      mentions.map((m) => ({
        comment: m.comment,
        user: m.user,
        name: [m.first_name, m.last_name].filter(Boolean).join(' ').trim() || m.email || 'Someone',
        seen_at: receipts.get(receiptKey(m.comment, m.user)) ?? null
      }))
    ).catch(() => new Map())
    const me = String(req.user!.id).toUpperCase()
    // Each mention's status (seen / in their inbox / won't be told; muted + why for admins) on
    // the comments whose delivery this reader may see — the author's own, or every one for an
    // administrator — so the receipt line says what the Delivery panel says.
    const deliveryVisible = (c: { user?: string | null; deleted_at?: Date | null }) =>
      !c.deleted_at && (!!req.isAdmin || String(c.user ?? '').toUpperCase() === me)
    const statuses = await mentionStatuses(
      collection,
      String(item),
      mentions
        .map((m) => ({ m, c: comments.find((x) => x.id === m.comment) }))
        .filter(({ c }) => c && deliveryVisible(c))
        .map(({ m, c }) => ({
          comment: m.comment,
          user: String(m.user),
          at: c!.created_at,
          author: String(c!.user ?? '')
        })),
      receipts,
      !!req.isAdmin
    ).catch(() => new Map())

    // #3213: comments an agent posted through MCP carry its badge ("via Claude").
    const agentBadges = await agentBadgesForComments(ids).catch(() => new Map<string, string>())
    // View-as (Rob 2026-11-14): a comment written in a View-as tab is the person's; only an
    // administrator reader also learns which administrator wrote it ("Rob Lee as David Pry").
    const viewAs = req.isAdmin
      ? await viewAsCreators('nivaro_comments', ids)
      : new Map<string, { id: string; name: string }>()

    const data = comments.map((c) => ({
      id: c.id,
      collection: c.collection,
      item: c.item,
      via_agent: agentBadges.get(String(c.id).toLowerCase()) ?? null,
      ...(viewAs.size ? { acting_admin: viewAs.get(String(c.id).toUpperCase()) ?? null } : {}),
      user: c.user
        ? {
            id: c.user,
            first_name: c.first_name,
            last_name: c.last_name,
            email: c.email
          }
        : null,
      text: c.deleted_at ? '' : c.text,
      created_at: c.created_at,
      updated_at: c.updated_at,
      edited: !c.deleted_at && (versionCounts.get(String(c.id).toLowerCase()) ?? 0) > 0,
      version_count: versionCounts.get(String(c.id).toLowerCase()) ?? 0,
      deleted: !!c.deleted_at,
      deleted_by_name: c.deleted_at
        ? (deleterNames.get(String(c.deleted_by).toLowerCase()) ?? null)
        : null,
      mentions: (mentionsByComment.get(c.id) ?? []).map((m) => ({
        id: m.user,
        first_name: m.first_name,
        last_name: m.last_name,
        email: m.email,
        seen_at: receipts.get(receiptKey(c.id, m.user)) ?? null,
        ...(statuses.get(receiptKey(c.id, m.user)) ?? {})
      })),
      reactions: reactionsByComment.get(c.id) ?? [],
      seen_by: c.deleted_at ? [] : (seenBy.get(c.id) ?? []),
      // Mention delivery (realtime round 7): the author and administrators may open
      // GET /comments/:id/delivery for a comment that mentions someone.
      delivery_visible: (mentionsByComment.get(c.id) ?? []).length > 0 && deliveryVisible(c),
      // #3232: a comment left on one field ("on Amount") and whether it was resolved.
      field: c.field ?? null,
      resolved_at: c.resolved_at ?? null,
      // Mirrored in from GitLab: badge + the GitLab author's name (never the link / note ids).
      tracker: c.deleted_at ? null : trackerBadgeOf(c.meta),
      // Inbound mail (migration 608): written by replying to an app email ({"via":"email"}).
      via_email: !c.deleted_at && commentViaEmail(c.meta),
      // Partner workspaces: who wrote it ('partner' = someone at a partner organisation).
      origin: c.user && partnerAuthors.has(String(c.user).toUpperCase()) ? 'partner' : 'person',
      // Partner workspaces: the organisation thread this comment belongs to (null = internal).
      partner_org_id: c.partner_org_id ? String(c.partner_org_id) : null,
      partner_org_name: c.partner_org_id
        ? (orgNames.get(String(c.partner_org_id).toLowerCase()) ?? null)
        : null
    }))

    return { data }
  })

  // Create comment
  /**
   * Read-only note-like entries from elsewhere on the record, so the notes
   * thread shows everything anyone wrote about this item in one place rather
   * than scattering it across the pipeline panel, the addendum list and the
   * change history.
   *
   * Three sources, all things a PERSON typed:
   *  - the comment on a workflow transition
   *  - a change reason (migration 189) on this record or on a child row that
   *    requires one — a forecast's justification belongs on the workflow it
   *    is forecasting, not only on the forecast row
   *  - the reason written on an addendum
   *
   * Never editable: these belong to the thing that recorded them. Gated on
   * read permission for the parent collection, same as the comments list.
   */
  // GET /comments/machine-markers — the comment strings machinery writes
  // (core + every extension's ctx.notes.registerMachineMarkers), so row
  // history renders them as provenance instead of quoting them as reasons
  // (#730). Strings only — nothing record-specific.
  app.get('/machine-markers', async (_req, reply) => {
    const { relatedNoteRegistry } = await import('../extensions/related-notes.js')
    return reply.send({ data: relatedNoteRegistry.describeMarkers() })
  })

  app.get<{ Querystring: { collection?: string; item?: string } }>(
    '/related',
    async (req, reply) => {
      const { collection, item } = req.query
      if (!collection || !item) {
        return reply.code(400).send({ error: 'collection and item are required' })
      }
      if (!(await recordVisible(req, collection, item))) {
        return reply.code(404).send({ error: 'Not found' })
      }

      return reply.send({ data: await loadRecordNotes(collection, String(item), req.user!.id) })
    }
  )

  /** Per-row comment counts for a grid's badge column — one call per grid. */
  app.get<{ Querystring: { collection?: string; ids?: string } }>('/counts', async (req, reply) => {
    const { collection } = req.query
    const ids = String(req.query.ids ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 500)
    if (!collection || ids.length === 0) {
      return reply.code(400).send({ error: 'collection and ids are required' })
    }
    if (!req.isAdmin && !(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    // Counts only for the rows the caller can open (row filter, User Scopes).
    const visible = await visibleRecordIds(req.user!, collection, ids, !!req.isAdmin)
    if (visible.length === 0) return { data: {} }
    const rows = (await db('nivaro_comments')
      .where({ collection })
      .whereNull('deleted_at')
      .whereIn('item', visible)
      .groupBy('item')
      .select('item')
      .count({ c: '*' })) as Array<{ item: string; c: number }>
    const data: Record<string, number> = {}
    for (const r of rows) data[String(r.item)] = Number(r.c)
    return { data }
  })

  /** Toggle a reaction (chat's fixed palette). Any reader of the collection. */
  app.post<{ Params: { id: string }; Body: { emoji?: string } }>(
    '/:id/reactions',
    async (req, reply) => {
      const REACTION_EMOJI = new Set(['👍', '✅', '👀', '🎉', '❤️', '😂'])
      const emoji = String(req.body?.emoji ?? '')
      if (!REACTION_EMOJI.has(emoji)) return reply.code(400).send({ error: 'Unknown reaction' })
      const comment = (await db('nivaro_comments')
        .where('id', req.params.id)
        .first('id', 'collection', 'item')) as
        | { id: string; collection: string; item?: string | number | null }
        | undefined
      if (!comment) return reply.code(404).send({ error: 'Comment not found' })
      if (!(await recordVisible(req, comment.collection, comment.item))) {
        return reply.code(404).send({ error: 'Comment not found' })
      }
      const existing = await db('nivaro_comment_reactions')
        .where({ comment: comment.id, user: req.user!.id, emoji })
        .first('id')
      if (existing) {
        await db('nivaro_comment_reactions').where('id', existing.id).del()
        announceRecordAspect(comment.collection, comment.item, '$comments')
        return { data: { reacted: false } }
      }
      await db('nivaro_comment_reactions')
        .insert({ comment: comment.id, user: req.user!.id, emoji, created_at: new Date() })
        .catch(() => {}) // unique race — a double-click is one reaction
      announceRecordAspect(comment.collection, comment.item, '$comments')
      return { data: { reacted: true } }
    }
  )

  /** Toggle a reaction on a RECORDED note (transition comment, change
   *  reason, legacy note) — keyed by the thread entry id. */
  app.post<{ Body: { collection?: string; item?: string; entry_key?: string; emoji?: string } }>(
    '/entry-reactions',
    async (req, reply) => {
      const REACTION_EMOJI = new Set(['👍', '✅', '👀', '🎉', '❤️', '😂'])
      const { collection, item, entry_key } = req.body ?? {}
      const emoji = String(req.body?.emoji ?? '')
      if (!collection || !item || !entry_key) {
        return reply.code(400).send({ error: 'collection, item and entry_key are required' })
      }
      if (!REACTION_EMOJI.has(emoji)) return reply.code(400).send({ error: 'Unknown reaction' })
      if (!(await recordVisible(req, collection, item))) {
        return reply.code(404).send({ error: 'Not found' })
      }
      const existing = await db('nivaro_entry_reactions')
        .where({ entry_key: String(entry_key).slice(0, 200), user: req.user!.id, emoji })
        .first('id')
      if (existing) {
        await db('nivaro_entry_reactions').where('id', existing.id).del()
        announceRecordAspect(collection, item, '$comments')
        return { data: { reacted: false } }
      }
      await db('nivaro_entry_reactions')
        .insert({
          collection,
          item: String(item),
          entry_key: String(entry_key).slice(0, 200),
          user: req.user!.id,
          emoji,
          created_at: new Date()
        })
        .catch(() => {})
      announceRecordAspect(collection, item, '$comments')
      return { data: { reacted: true } }
    }
  )

  app.post<{
    Body: {
      collection: string
      item: string
      text: string
      field?: string
      field_label?: string
      /** A line comment (grid `row_comments`): the record the line belongs to. A mention then
       *  opens that record, when the line really is one of its lines and the writer may open it. */
      on_parent?: { collection?: string; item?: string | number }
      /** Partner workspaces: post into this organisation's thread (staff only; the organisation
       *  must see the record now, else 422). */
      partner_org_id?: string | null
      /** Partner workspaces: with `partner_org_id`, the comment of that organisation's thread
       *  (on this record) this one answers. */
      reply_to?: string | null
    }
  }>('/', async (req, reply) => {
    const r = await createCommentAs(
      app,
      { user: req.user!, isAdmin: !!req.isAdmin, workspaceId: req.workspaceId, req },
      req.body
    )
    return reply.code(r.status).send(r.body)
  })

  // #3232: resolve / reopen a field comment. Anyone who may comment on the record.
  app.post<{ Params: { id: string }; Body: { resolved?: boolean } }>(
    '/:id/resolve',
    async (req, reply) => {
      if (!(await hasFieldCommentColumns())) {
        return reply.code(409).send({
          error: 'Comments on a single field are not available here yet',
          code: 'FIELD_COMMENTS_UNAVAILABLE'
        })
      }
      const comment = (await db('nivaro_comments')
        .where('id', req.params.id)
        .first('id', 'collection', 'item', 'field', 'deleted_at')) as
        | Pick<CommentRow, 'id' | 'collection' | 'item' | 'field' | 'deleted_at'>
        | undefined
      if (!comment || comment.deleted_at) return reply.code(404).send({ error: 'Not found' })
      if (!(await recordVisible(req, comment.collection, comment.item))) {
        return reply.code(404).send({ error: 'Not found' })
      }
      if (!comment.field) {
        return reply.code(400).send({ error: 'Only field comments can be resolved' })
      }
      if (!req.isAdmin && !(await can(req.user!, 'create', comment.collection))) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      const resolved = req.body?.resolved !== false
      await db('nivaro_comments')
        .where('id', comment.id)
        .update(
          resolved
            ? { resolved_at: new Date(), resolved_by: req.user!.id }
            : { resolved_at: null, resolved_by: null }
        )
      announceRecordAspect(comment.collection, comment.item, '$comments')
      pokeSupportForComment(comment.collection)
      emitRecordEvent(comment.collection, comment.item, 'record:comment')
      await logActivity({
        action: 'update',
        collection: 'nivaro_comments',
        item: comment.id,
        user: req.user?.id,
        req,
        comment: resolved ? 'resolved' : 'reopened'
      })
      return { data: { id: comment.id, resolved } }
    }
  )

  /**
   * Mention delivery status (realtime round 7, item 16): per person the comment mentions — seen
   * in app, in their inbox, phone alert sent, emailed, bounced, muted. Only the comment's author
   * and administrators; the record read gate first (a comment on a record the caller cannot
   * open is a 404). A field comment's mention of someone who may not read the field reads
   * "not told" — nothing about the field reaches them.
   */
  app.get<{ Params: { id: string } }>('/:id/delivery', async (req, reply) => {
    const comment = (await db('nivaro_comments')
      .where('id', req.params.id)
      .first('id', 'collection', 'item', 'user', 'created_at', 'deleted_at')) as
      | Pick<CommentRow, 'id' | 'collection' | 'item' | 'user' | 'created_at' | 'deleted_at'>
      | undefined
    if (!comment || comment.deleted_at) return reply.code(404).send({ error: 'Not found' })
    if (!(await recordVisible(req, comment.collection, comment.item))) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const isAuthor = String(comment.user).toUpperCase() === String(req.user!.id).toUpperCase()
    if (!isAuthor && !req.isAdmin) {
      return reply.code(403).send({
        error: 'Only the person who wrote this comment can see who it reached',
        code: 'NOT_COMMENT_AUTHOR'
      })
    }
    const people = (await db('nivaro_comment_mentions as m')
      .leftJoin('nivaro_users as u', 'm.user', 'u.id')
      .where('m.comment', comment.id)
      .select('m.user', 'u.first_name', 'u.last_name', 'u.email')) as Array<{
      user: string
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    const seen = new Set<string>()
    const list = people
      .filter((p) => {
        const k = String(p.user).toUpperCase()
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      .map((p) => ({
        id: String(p.user),
        name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || 'Someone'
      }))
    const data = await mentionDeliveryFor(
      {
        id: comment.id,
        collection: comment.collection,
        item: String(comment.item),
        user: String(comment.user),
        created_at: comment.created_at
      },
      list,
      !!req.isAdmin
    )
    return { data }
  })

  // Edit history: admins, the record's current pipeline owners, and the comment's author.
  app.get<{ Params: { id: string } }>('/:id/history', async (req, reply) => {
    const comment = (await db('nivaro_comments').where('id', req.params.id).first()) as
      | CommentRow
      | undefined
    if (!comment) return reply.code(404).send({ error: 'Not found' })
    if (!(await recordVisible(req, comment.collection, comment.item))) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const me = String(req.user!.id).toLowerCase()
    let allowed = !!req.isAdmin || String(comment.user).toLowerCase() === me
    if (!allowed) {
      const owners = await resolveOwnerMentions(comment.collection, comment.item).catch(() => [])
      allowed = owners.some((o) => String(o.id).toLowerCase() === me)
    }
    if (!allowed) return reply.code(403).send({ error: 'Forbidden' })

    const rows = (await db('nivaro_comment_versions as v')
      .leftJoin('nivaro_users as u', 'v.user', 'u.id')
      .where('v.comment', comment.id)
      .orderBy('v.version', 'asc')
      .select(
        'v.version',
        'v.text',
        'v.user',
        'v.created_at',
        'u.first_name',
        'u.last_name',
        'u.email'
      )) as Array<{
      version: number
      text: string
      user: string | null
      created_at: Date
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    return {
      data: rows.map((r) => ({
        version: r.version,
        text: r.text,
        user: r.user,
        user_name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || r.email || null,
        created_at: r.created_at
      }))
    }
  })

  // Edit own comment (or admin)
  app.patch<{ Params: { id: string }; Body: { text: string } }>('/:id', async (req, reply) => {
    const { id } = req.params
    const text = req.body?.text
    // New file links only for files the writer can open (checked before the
    // row lock: the check reads nivaro_comments).
    const before = (await db('nivaro_comments').where({ id }).first('text', 'user')) as
      | { text?: string; user?: string }
      | undefined
    if (before && text && (before.user === req.user!.id || req.isAdmin)) {
      const unreadable = await fileIdsRefused(req, text, before.text)
      if (unreadable) return reply.code(400).send(unreadable)
    }

    // Lock the comment row so concurrent edits/deletes serialize on it and
    // version allocation + deletion checks see committed state.
    const result = await db.transaction(async (trx) => {
      const existing = (await trx('nivaro_comments').where({ id }).forUpdate().first()) as
        | CommentRow
        | undefined
      if (!existing) return { code: 404, error: 'Not found' } as const
      if (existing.user !== req.user!.id && !req.isAdmin) {
        return { code: 403, error: 'Forbidden' } as const
      }
      if (!text) return { code: 400, error: 'text is required' } as const
      if (existing.deleted_at) return { code: 400, error: 'Comment was deleted' } as const

      const last = (await trx('nivaro_comment_versions')
        .where('comment', id)
        .max({ v: 'version' })
        .first()) as { v: number | null } | undefined
      const next = Number(last?.v ?? 0) + 1
      await trx('nivaro_comment_versions').insert({
        comment: id,
        version: next,
        text: existing.text,
        user: req.user!.id,
        created_at: new Date()
      })
      await trx('nivaro_comments').where({ id }).update({ text, updated_at: new Date() })
      return { code: 200, existing, versionCount: next } as const
    })
    if (result.code !== 200) return reply.code(result.code).send({ error: result.error })
    const { existing, versionCount } = result
    announceRecordAspect(existing.collection, existing.item, '$comments')
    pokeSupportForComment(existing.collection)
    const row = (await db('nivaro_comments').where({ id }).first()) as CommentRow
    await logActivity({
      action: 'update',
      collection: 'nivaro_comments',
      item: id,
      user: req.user?.id,
      req
    })
    return { data: { ...row, edited: true, version_count: versionCount } }
  })

  // Delete own comment (or admin)
  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const { id } = req.params

    const result = await db.transaction(async (trx) => {
      const existing = (await trx('nivaro_comments').where({ id }).forUpdate().first()) as
        | CommentRow
        | undefined
      if (!existing) return { code: 404, error: 'Not found' } as const
      if (existing.user !== req.user!.id && !req.isAdmin) {
        return { code: 403, error: 'Forbidden' } as const
      }
      if (existing.deleted_at) return { code: 204 } as const

      const last = (await trx('nivaro_comment_versions')
        .where('comment', id)
        .max({ v: 'version' })
        .first()) as { v: number | null } | undefined
      await trx('nivaro_comment_versions').insert({
        comment: id,
        version: Number(last?.v ?? 0) + 1,
        text: existing.text,
        user: req.user!.id,
        created_at: new Date()
      })
      await trx('nivaro_comments')
        .where({ id })
        .update({ text: '', deleted_at: new Date(), deleted_by: req.user!.id })
      await trx('nivaro_comment_reactions').where('comment', id).del()
      await trx('nivaro_comment_mentions').where('comment', id).del()
      return { code: 200, existing } as const
    })
    if (result.code === 404 || result.code === 403) {
      return reply.code(result.code).send({ error: result.error })
    }
    if (result.code === 204) return reply.code(204).send()
    announceRecordAspect(result.existing.collection, result.existing.item, '$comments')
    pokeSupportForComment(result.existing.collection)
    await logActivity({
      action: 'delete',
      collection: 'nivaro_comments',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })
}
