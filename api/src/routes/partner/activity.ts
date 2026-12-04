import type { FastifyInstance } from 'fastify'
import { authenticate } from '../../middleware/authenticate.js'
import { listPartnerActivity } from '../../services/partner/audit.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { requirePartnerCaller } from './guard.js'

const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50

/** The organisation's own partner activity (never the record activity log). */
export async function activityRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { since?: string; limit?: string } }>(
    '/activity',
    { preHandler: [authenticate, requirePartnerCaller] },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const q = (req.query ?? {}) as { since?: unknown; limit?: unknown }
      let since: Date | undefined
      if (q.since !== undefined) {
        if (typeof q.since !== 'string') throw new PartnerRefusal('INVALID')
        since = new Date(q.since)
        if (Number.isNaN(since.getTime())) throw new PartnerRefusal('INVALID')
      }
      let limit = DEFAULT_LIMIT
      if (q.limit !== undefined) {
        const n = typeof q.limit === 'string' && /^\d{1,4}$/.test(q.limit) ? Number(q.limit) : NaN
        if (!Number.isInteger(n) || n < 1) throw new PartnerRefusal('INVALID')
        limit = Math.min(n, MAX_LIMIT)
      }
      const rows = await listPartnerActivity({ orgId: caller.orgId, since, limit })
      return {
        data: rows.map((r) => ({
          id: r.id,
          action: r.action,
          collection: r.collection,
          item: r.item,
          user_id: r.userId,
          user_name: r.userName,
          created_at: r.createdAt
        }))
      }
    }
  )
}
