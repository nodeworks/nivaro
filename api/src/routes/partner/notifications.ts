import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { authenticate } from '../../middleware/authenticate.js'
import { parseStoredTarget } from '../../services/notification-target.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { requirePartnerCaller } from './guard.js'

const LIST_LIMIT = 50
const READ_MAX_IDS = 200

/** The caller's partner notifications (category 'partner' only; every other kind is internal). */
export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  const pre = [authenticate, requirePartnerCaller]

  app.get('/notifications', { preHandler: pre }, async (req) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    const rows = (await db('nivaro_notifications')
      .where({ recipient: caller.userId, category: 'partner' })
      .orderBy('id', 'desc')
      .limit(LIST_LIMIT)
      .select('id', 'status', 'subject', 'message', 'timestamp', 'target')) as Array<
      Record<string, unknown>
    >
    return {
      data: rows.map((r) => {
        const target = parseStoredTarget(r.target)
        return {
          id: Number(r.id),
          subject: String(r.subject ?? ''),
          message: (r.message as string | null) ?? null,
          read: r.status === 'read',
          created_at: r.timestamp ?? null,
          link: target && target.kind === 'external' ? (target.url ?? null) : null
        }
      })
    }
  })

  app.post<{ Body: { ids?: unknown } }>('/notifications/read', { preHandler: pre }, async (req) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    const raw = (req.body as { ids?: unknown } | null)?.ids
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > READ_MAX_IDS)
      throw new PartnerRefusal('INVALID')
    const ids = raw.map((n) => (typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : NaN))
    if (ids.some((n) => Number.isNaN(n))) throw new PartnerRefusal('INVALID')
    const updated = await db('nivaro_notifications')
      .whereIn('id', ids)
      .where({ recipient: caller.userId, category: 'partner' })
      .update({ status: 'read', read_at: new Date() })
    return { data: { updated: Number(updated) || 0 } }
  })
}
