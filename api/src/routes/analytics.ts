import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { likeCi } from '../db/sql-dialect.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { hasPartnerTelemetry } from '../services/partner/telemetry-scope.js'
import { closePageView, insertPageView } from '../services/telemetry-ingest.js'

function periodStart(period: string): Date {
  const ms = period === '1d' ? 86_400_000 : period === '30d' ? 30 * 86_400_000 : 7 * 86_400_000
  return new Date(Date.now() - ms)
}

export async function analyticsRoutes(app: FastifyInstance) {
  // ── POST /pageview ─────────────────────────────────────────────────────────
  // Public — called from external sites via the embedded tracker script.
  app.post<{
    Body: {
      sessionId: string
      userId?: string | null
      userEmail?: string | null
      userName?: string | null
      pageUrl: string
      pageTitle?: string | null
      referrer?: string | null
      deviceType?: string | null
      previousViewId?: number | null
      previousDuration?: number | null
    }
  }>(
    '/pageview',
    {
      schema: {
        body: {
          type: 'object',
          required: ['sessionId', 'pageUrl'],
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', maxLength: 64 },
            userId: { type: ['string', 'null'], maxLength: 128 },
            userEmail: { type: ['string', 'null'], maxLength: 254 },
            userName: { type: ['string', 'null'], maxLength: 128 },
            // Accepted long and clipped below: a beacon is never refused for a long URL (list
            // filters live in the query string).
            pageUrl: { type: 'string', maxLength: 32768 },
            pageTitle: { type: ['string', 'null'], maxLength: 4096 },
            referrer: { type: ['string', 'null'], maxLength: 32768 },
            deviceType: { type: ['string', 'null'], maxLength: 16 },
            // A whole number: it is matched against the integer id column.
            previousViewId: { type: ['integer', 'null'] },
            previousDuration: { type: ['number', 'null'] }
          }
        }
      }
    },
    async (req, reply) => {
      // One writer for the store (services/telemetry-ingest.ts, shared with the partner doorway):
      // user_id / user_email / user_name are client-asserted here — self-reported.
      const { id } = await insertPageView(req.body, {
        ip: req.ip ?? null,
        userAgent: (req.headers['user-agent'] as string) ?? ''
      })
      return reply.code(201).send({ id })
    }
  )

  // ── PATCH /pageview/:id ────────────────────────────────────────────────────
  // Public — tracker calls this to record how long the user was on the page.
  // sessionId is required and matched against the stored row to prevent IDOR
  // (a random caller knowing an ID cannot mutate another session's duration).
  app.patch<{ Params: { id: string }; Body: { duration: number; sessionId: string } }>(
    '/pageview/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['duration', 'sessionId'],
          properties: {
            duration: { type: 'number', minimum: 0, maximum: 86400 },
            sessionId: { type: 'string', maxLength: 64 }
          }
        }
      }
    },
    async (req, reply) => {
      await closePageView(Number(req.params.id), req.body)
      return reply.code(204).send()
    }
  )

  // ── GET /pageviews/stats ────────────────────────────────────────────────────
  app.get<{ Querystring: { period?: string } }>(
    '/pageviews/stats',
    { preHandler: requireAdmin },
    async (req, _reply) => {
      const since = periodStart(req.query.period ?? '7d')

      // The staff app's own figures: partner portal page views left out (migration 607).
      const partnerColumn = await hasPartnerTelemetry('nivaro_page_views')
      const internal = () => {
        const q = db('nivaro_page_views').where('viewed_at', '>=', since)
        if (partnerColumn) q.whereNull('partner_org_id')
        return q
      }
      const [totals] = await internal()
        .count({ total_views: '*' })
        .countDistinct({ unique_sessions: 'session_id', unique_pages: 'page_url' })

      const topPages = await (internal()
        .groupBy('page_url')
        .select('page_url')
        .count({ views: '*' })
        .countDistinct({ unique_sessions: 'session_id' })
        .orderBy('views', 'desc')
        .limit(10) as unknown as Promise<
        Array<{ page_url: string; views: string | number; unique_sessions: string | number }>
      >)

      return {
        total_views: Number(totals.total_views),
        unique_sessions: Number(totals.unique_sessions),
        unique_pages: Number(totals.unique_pages),
        top_pages: topPages.map((p) => ({
          page_url: p.page_url as string,
          views: Number(p.views),
          unique_sessions: Number(p.unique_sessions)
        }))
      }
    }
  )

  // ── GET /pageviews ──────────────────────────────────────────────────────────
  app.get<{
    Querystring: {
      period?: string
      page?: string
      limit?: string
      search?: string
      session_id?: string
    }
  }>('/pageviews', { preHandler: requireAdmin }, async (req, _reply) => {
    const since = periodStart(req.query.period ?? '7d')
    const page = Math.max(1, parseInt(req.query.page ?? '1', 10))
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit ?? '50', 10)))
    const offset = (page - 1) * limit

    let q = db('nivaro_page_views').where('viewed_at', '>=', since)

    if (req.query.search) {
      const s = `%${req.query.search}%`
      q = q.where((b) =>
        b
          .whereRaw(`page_url ${likeCi(db)} ?`, [s])
          .orWhereRaw(`user_email ${likeCi(db)} ?`, [s])
          .orWhereRaw(`user_name ${likeCi(db)} ?`, [s])
      )
    }
    if (req.query.session_id) {
      q = q.where('session_id', req.query.session_id)
    }

    const [{ total }] = await q.clone().count({ total: '*' })
    const rows = await q
      .orderBy('viewed_at', 'desc')
      .offset(offset)
      .limit(limit)
      .select(
        'id',
        'session_id',
        'user_email',
        'user_name',
        'page_url',
        'page_title',
        'device_type',
        'ip',
        'viewed_at',
        'duration_seconds'
      )

    return { data: rows, total: Number(total), page, limit }
  })
}
