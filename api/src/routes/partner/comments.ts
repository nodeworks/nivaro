import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { authenticate } from '../../middleware/authenticate.js'
import { stripHtmlToText } from '../../services/latest-comment.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { partnerItemKey } from '../../services/partner/shares.js'
import { partnerMayOn } from '../../services/partner/wall.js'
import { announceRecordAspect } from '../../services/record-events.js'
import { requirePartnerCaller } from './guard.js'

export const PARTNER_COMMENT_MAX = 10_000

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Plain text in; the stored form is escaped HTML (the thread everyone reads is HTML), so what a
 *  partner types can never become markup on the staff side. */
function storedForm(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

/**
 * The organisation's comment thread on a record (nivaro_comments.partner_org_id). A partner sees
 * only its own organisation's thread, never an internal comment and never another organisation's.
 * Staff who write in the thread read as "Staff".
 */
export async function commentsRoutes(app: FastifyInstance): Promise<void> {
  const pre = [authenticate, requirePartnerCaller]

  app.get<{ Params: { collection: string; id: string } }>(
    '/records/:collection/:id/comments',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const { collection } = req.params
      const key = await partnerItemKey(collection, req.params.id)
      if (key === null || !(await partnerMayOn(caller, collection, key)))
        throw new PartnerRefusal('NOT_FOUND')
      const rows = (await db('nivaro_comments')
        .where({ collection, item: key, partner_org_id: caller.orgId })
        .whereNull('deleted_at')
        .orderBy('created_at', 'asc')
        .select('id', 'user', 'text', 'created_at')) as Array<Record<string, unknown>>
      const members = (await db('nivaro_partner_members')
        .where('org_id', caller.orgId)
        .select('user_id')) as Array<{ user_id: string }>
      const own = new Set(members.map((m) => String(m.user_id).toLowerCase()))
      const names = new Map<string, string>()
      const ids = [...own]
      if (ids.length) {
        const users = (await db('nivaro_users')
          .whereIn('id', ids)
          .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
        for (const u of users) {
          const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
          names.set(String(u.id).toLowerCase(), full || String(u.email ?? 'Partner'))
        }
      }
      return {
        data: rows.map((r) => {
          const uid = String(r.user ?? '').toLowerCase()
          const isOwn = own.has(uid)
          return {
            id: String(r.id),
            text: stripHtmlToText(String(r.text ?? '')),
            author: isOwn ? (names.get(uid) ?? 'Partner') : 'Staff',
            mine: uid === String(caller.userId).toLowerCase(),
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
      const { collection } = req.params
      const key = await partnerItemKey(collection, req.params.id)
      if (key === null) throw new PartnerRefusal('NOT_FOUND')
      const may = await partnerMayOn(caller, collection, key)
      if (!may) throw new PartnerRefusal('NOT_FOUND')
      if (may === 'read') throw new PartnerRefusal('NOT_ALLOWED')
      const raw = (req.body as { text?: unknown } | null)?.text
      if (typeof raw !== 'string' || raw.length > PARTNER_COMMENT_MAX * 4)
        throw new PartnerRefusal('INVALID')
      const text = stripHtmlToText(raw)
      if (!text || text.length > PARTNER_COMMENT_MAX) throw new PartnerRefusal('INVALID')
      const id = randomUUID()
      const now = new Date()
      await db('nivaro_comments').insert({
        id,
        collection,
        item: key,
        user: caller.userId,
        text: storedForm(text),
        partner_org_id: caller.orgId,
        created_at: now,
        updated_at: now
      })
      announceRecordAspect(collection, key, '$comments')
      await partnerAudit(app, req, caller, 'comment', { collection, item: key })
      return { data: { id, text, created_at: now } }
    }
  )
}
