import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { parseStoredTarget } from '../../services/notification-target.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { partnerCallerChain } from './guard.js'

const LIST_LIMIT = 50
const READ_MAX_IDS = 200

/** The kind a partner row was raised for (`partner:<kind>` in the stored "why"), else null. */
function kindOf(detail: unknown): string | null {
  if (typeof detail !== 'string' || !detail) return null
  try {
    const kind = (JSON.parse(detail) as { why?: { kind?: unknown } } | null)?.why?.kind
    if (typeof kind !== 'string' || !kind.startsWith('partner:')) return null
    const k = kind.slice('partner:'.length)
    return /^[a-z][a-z0-9_]{0,31}$/.test(k) ? k : null
  } catch {
    return null
  }
}

/**
 * The caller's partner notifications (category 'partner' only; every other kind is internal),
 * newest first, LIST_LIMIT at a time. `?before=<id>` pages: rows older than that id.
 */
export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  const pre = partnerCallerChain

  app.get<{ Querystring: { before?: unknown } }>(
    '/notifications',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const rawBefore = (req.query as { before?: unknown } | null)?.before
      let before: number | null = null
      if (rawBefore !== undefined && rawBefore !== '') {
        const n =
          typeof rawBefore === 'string' && /^\d{1,15}$/.test(rawBefore) ? Number(rawBefore) : NaN
        if (!Number.isSafeInteger(n) || n < 1) throw new PartnerRefusal('INVALID')
        before = n
      }
      const q = db('nivaro_notifications')
        .where({ recipient: caller.userId, category: 'partner' })
        .orderBy('id', 'desc')
        .limit(LIST_LIMIT)
      if (before !== null) q.where('id', '<', before)
      const rows = (await q.select(
        'id',
        'status',
        'subject',
        'message',
        'timestamp',
        'target',
        'detail'
      )) as Array<Record<string, unknown>>
      return {
        data: rows.map((r) => {
          const target = parseStoredTarget(r.target)
          return {
            id: Number(r.id),
            subject: String(r.subject ?? ''),
            message: (r.message as string | null) ?? null,
            read: r.status === 'read',
            created_at: r.timestamp ?? null,
            link: target && target.kind === 'external' ? (target.url ?? null) : null,
            kind: kindOf(r.detail)
          }
        })
      }
    }
  )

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
