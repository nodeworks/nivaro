import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { commentCreated } from '../../services/comment-listeners.js'
import { partnerAudit, partnerOrgNames } from '../../services/partner/audit.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import {
  cleanCommentText,
  commentReplyToOn,
  PARTNER_COMMENT_MAX,
  plainOf,
  postPartnerThreadComment
} from '../../services/partner/thread.js'
import { announceRecordAspect } from '../../services/record-events.js'
import { partnerCallerChain } from './guard.js'
import { partnerRecordTarget } from './target.js'

export { PARTNER_COMMENT_MAX }

/** The organisation's streams hear the thread changed (loaded on demand: the extension API is
 *  heavy and a comment never waits for it). Never throws. */
function touchOrgThread(
  app: FastifyInstance,
  orgId: string,
  collection: string,
  item: string
): Promise<unknown> {
  return import('../../services/partner/extension-api.js')
    .then((m) => m.partnerTouchOrgThread(app, orgId, collection, item))
    .catch(() => 0)
}

/**
 * The organisation's comment thread on a record (nivaro_comments.partner_org_id). A partner sees
 * only its own organisation's thread, never an internal comment and never another organisation's.
 * Staff who write in the thread read as "Staff".
 */
export async function commentsRoutes(app: FastifyInstance): Promise<void> {
  const pre = partnerCallerChain

  app.get<{ Params: { collection: string; id: string } }>(
    '/records/:collection/:id/comments',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      // View first, then the wall on the id as typed, then the stored key (target.ts).
      const { view, key } = await partnerRecordTarget(caller, req.params.collection, req.params.id)
      const collection = view.collection
      const withReply = await commentReplyToOn()
      const rows = (await db('nivaro_comments')
        .where({ collection, item: key, partner_org_id: caller.orgId })
        .whereNull('deleted_at')
        .orderBy('created_at', 'asc')
        .select('id', 'user', 'text', 'created_at', ...(withReply ? ['reply_to'] : []))) as Array<
        Record<string, unknown>
      >
      const { own, names } = await partnerOrgNames(caller.orgId)
      return {
        data: rows.map((r) => {
          const uid = String(r.user ?? '').toLowerCase()
          const isOwn = own.has(uid)
          return {
            id: String(r.id).toLowerCase(),
            text: plainOf(String(r.text ?? '')),
            author: isOwn ? (names.get(uid) ?? 'Partner') : 'Staff',
            mine: uid === String(caller.userId).toLowerCase(),
            // Who wrote it, as a flag: a client must never tell staff from a coworker by name.
            from_partner: isOwn,
            reply_to:
              r.reply_to == null || r.reply_to === '' ? null : String(r.reply_to).toLowerCase(),
            created_at: r.created_at ?? null
          }
        })
      }
    }
  )

  app.post<{ Params: { collection: string; id: string }; Body: { text?: unknown } }>(
    '/records/:collection/:id/comments',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const { view, key, may } = await partnerRecordTarget(
        caller,
        req.params.collection,
        req.params.id
      )
      const collection = view.collection
      if (may === 'read') throw new PartnerRefusal('NOT_ALLOWED')
      const text = cleanCommentText((req.body as { text?: unknown } | null)?.text)
      const posted = await postPartnerThreadComment({
        collection,
        item: key,
        orgId: caller.orgId,
        userId: caller.userId,
        text
      })
      const { id } = posted
      const now = posted.createdAt
      announceRecordAspect(collection, key, '$comments')
      // The organisation's other people (only theirs) re-read the thread.
      void touchOrgThread(app, caller.orgId, collection, key)
      // Extensions listening for comments (ctx.comments.onCreated): off the request, never
      // fails it. `text` is the plain text the person typed.
      void commentCreated({
        id,
        collection,
        item: key,
        field: null,
        text,
        author: caller.userId,
        writtenBy: caller.userId,
        source: 'comment',
        partnerOrgId: caller.orgId,
        partnerOrgItem: caller.orgItemId
      })
      await partnerAudit(app, req, caller, 'comment', { collection, item: key })
      return { data: { id, text, created_at: now } }
    }
  )
}
