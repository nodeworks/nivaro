import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { likeCi, likeEscape } from '../db/sql-dialect.js'
import { requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { internalTelemetryOnly } from '../services/partner/telemetry-scope.js'
import { reloadStats } from '../services/reload-stats.js'
import { deadClickReport } from '../services/rum-dead-clicks.js'
import { rumSummary } from '../services/rum-summary.js'
import { ingestRum } from '../services/telemetry-ingest.js'

/**
 * Real-user monitoring intake + summary. Intake accepts small batches from
 * the browser collector (authenticated — RUM is an internal console, not a
 * public beacon endpoint); the summary powers the /api-analytics section.
 */

const ROLE_ID = /^[0-9A-F-]{36}$/

export async function rumRoutes(app: FastifyInstance): Promise<void> {
  app.post('/', { preHandler: requireAuth }, async (req) => {
    const b = req.body as { events?: Array<Record<string, unknown>> }
    // One writer for the store (services/telemetry-ingest.ts, shared with the partner doorway).
    const { accepted, frustrated } = await ingestRum(b?.events, {
      userAgent: req.headers['user-agent'],
      stamp: { userId: req.user?.id ?? '' }
    })
    // #1371 — a rage click or a dead-click burst asks this person's browser
    // to record the next three minutes (when replay_auto_signals is on).
    if (frustrated && req.user?.id) {
      const { fireReplaySignal } = await import('../services/replay-auto-signals.js')
      void fireReplaySignal(frustrated === 'rage' ? 'rage-click' : 'dead-click', {
        userIds: [req.user.id]
      })
    }
    return { data: { accepted } }
  })

  /** Per-route p75s for a window (services/rum-summary.ts — also the Overview's slowest page). */
  app.get('/summary', { preHandler: requireAdmin }, async (req) => {
    const days = Math.min(14, Math.max(1, Number((req.query as { days?: string }).days) || 1))
    return rumSummary(days)
  })

  /** Realtime idea 15 — most reloaded screens and Back-and-forth pairs, per release. `?days=`
   *  1–14 (default 7). Route patterns and counts only. */
  app.get('/reloads', { preHandler: requireAdmin }, async (req) => {
    const days = Math.min(14, Math.max(1, Number((req.query as { days?: string }).days) || 7))
    return { data: await reloadStats({ days }) }
  })

  /** Worst dead-click / rage-click elements per route (#1314), with a sample replay link where a
   *  recording covers the latest click. Counts only. `?days=` 1–14 (default 7). */
  app.get('/dead-clicks', { preHandler: requireAdmin }, async (req) => {
    const days = Math.min(14, Math.max(1, Number((req.query as { days?: string }).days) || 7))
    return { data: await deadClickReport(days), days }
  })

  /** Slowest dashboard widgets (#1353): p75 fetch / paint / total per catalog key, for one role
   *  (`?role=<uuid>`) or across all, over `days` (default 7, max 14). Counts only; no people. */
  app.get('/widgets', { preHandler: requireAdmin }, async (req) => {
    const q = req.query as { role?: string; days?: string; limit?: string }
    const days = Math.min(14, Math.max(1, Number(q.days) || 7))
    const limit = Math.min(50, Math.max(1, Number(q.limit) || 10))
    const role =
      typeof q.role === 'string' && ROLE_ID.test(q.role.toUpperCase()) ? q.role.toUpperCase() : null
    const since = new Date(Date.now() - days * 86_400_000)
    const qb = db('nivaro_rum_events')
      .where('kind', 'widget')
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .limit(20_000)
      .select('route', 'ttfb_ms', 'fcp_ms', 'duration_ms')
    if (role) qb.whereRaw(`route ${likeCi(db)} ? ${likeEscape(db)}`, [`widget:%@${role}`])
    await internalTelemetryOnly(qb, 'nivaro_rum_events')
    const rows = (await qb) as Array<{
      route: string
      ttfb_ms: number | null
      fcp_ms: number | null
      duration_ms: number | null
    }>
    return { data: summarizeWidgets(rows, limit), days, role, total_events: rows.length }
  })
}

type WidgetRow = {
  route: string
  ttfb_ms: number | null
  fcp_ms: number | null
  duration_ms: number | null
}

const p75Of = (vals: number[]): number | null => {
  if (vals.length === 0) return null
  const sorted = [...vals].sort((a, z) => a - z)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))]
}

/** Group widget rows by catalog key and rank by p75 total (fetch + paint), slowest first. */
export function summarizeWidgets(rows: WidgetRow[], limit = 10) {
  const by = new Map<string, { fetch: number[]; paint: number[]; total: number[] }>()
  for (const r of rows) {
    const m = /^widget:(.+)@[^@]*$/.exec(r.route)
    if (!m) continue
    const b = by.get(m[1]) ?? { fetch: [], paint: [], total: [] }
    if (r.ttfb_ms != null) b.fetch.push(r.ttfb_ms)
    if (r.fcp_ms != null) b.paint.push(r.fcp_ms)
    if (r.duration_ms != null) b.total.push(r.duration_ms)
    by.set(m[1], b)
  }
  return [...by.entries()]
    .map(([key, b]) => ({
      key,
      samples: b.total.length,
      fetch_p75: p75Of(b.fetch),
      paint_p75: p75Of(b.paint),
      total_p75: p75Of(b.total)
    }))
    .sort((a, z) => (z.total_p75 ?? 0) - (a.total_p75 ?? 0))
    .slice(0, limit)
}
