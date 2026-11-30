import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { idParam } from '../services/hub/apps.js'
import type { InsightRedis } from '../services/hub/insight/lock.js'
import {
  AnomalyDecisionError,
  type AnomalyStatus,
  checkDecision,
  type DecisionInput,
  decideAnomaly,
  listAnomalies,
  MAX_SNOOZE_DAYS,
  OWNER_MAX_SNOOZE_DAYS,
  readAnomaly,
  runCostWatchLocked
} from '../services/hub/providers/cost-anomalies.js'
import { listSentAlerts } from '../services/hub/providers/cost-budget-alerts.js'
import { costForecast } from '../services/hub/providers/cost-forecast.js'

/**
 * Nivaro Hub cost watch (idea 16), mounted under /api/hub by hub.ts (HUB=on only). Reads are for
 * administrators and app owners (owners see their own apps; shared and unassigned spend is for
 * administrators); every decision is logged (Hub audit, collection nivaro_hub_cost_anomalies).
 *
 *   GET  /costs/forecast?app_id=                   month-end forecast: totals + by app, environment,
 *                                                  department, provider, connection (basis, confidence)
 *   GET  /costs/anomalies?app_id=&status=          active (open + snoozed, default) | open |
 *                                                  dismissed | snoozed | ended | all
 *   POST /costs/anomalies/:id/dismiss  {note}       admins, or owners of the anomaly's app
 *   POST /costs/anomalies/:id/snooze   {days, note} no new anomaly for that subject for 1–90 days
 *                                                  (owners: 1–14, their snooze quiets the admins' notices too)
 *   POST /costs/anomalies/:id/reopen   {note?}
 *   POST /costs/anomalies/check                    admin: run the daily check now (409 RUNNING)
 *   GET  /costs/alerts?app_id=&month=YYYY-MM       budget alerts sent (default this month)
 */

function refuse(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ statusCode: status, error: message, message, code })
}

const userId = (req: FastifyRequest) => String(req.user?.id ?? '')
const query = (req: FastifyRequest) => (req.query ?? {}) as Record<string, string | undefined>

async function ownedApps(req: FastifyRequest): Promise<number[]> {
  return (
    (await db('nivaro_hub_app_owners')
      .where({ user_id: userId(req) })
      .select('app_id')) as Array<{
      app_id: number
    }>
  ).map((r) => Number(r.app_id))
}

/**
 * The apps a read may cover: the one asked for (when the caller may see it), else every app for
 * an administrator (null) or the caller's own. Answers a refusal reply on a bad or foreign app.
 */
async function scope(
  req: FastifyRequest,
  reply: FastifyReply
): Promise<{ appIds: number[] | null } | FastifyReply> {
  const q = query(req)
  const appId = q.app_id ? idParam(q.app_id) : null
  if (q.app_id && appId === null) return refuse(reply, 400, 'BAD_FILTER', 'app_id is an id.')
  if (req.isAdmin === true) return { appIds: appId === null ? null : [appId] }
  const owned = await ownedApps(req)
  if (appId !== null && !owned.includes(appId))
    return refuse(reply, 404, 'NOT_FOUND', 'No such app.')
  return { appIds: appId === null ? owned : [appId] }
}

const STATUSES = new Set(['active', 'open', 'dismissed', 'snoozed', 'ended', 'all'])
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export function hubCostWatchRoutes(app: FastifyInstance): void {
  app.get('/costs/forecast', { preHandler: requireAuth }, async (req, reply) => {
    const s = await scope(req, reply)
    if (!('appIds' in s)) return s
    return reply.send({
      data: await costForecast({ appIds: s.appIds, admin: req.isAdmin === true })
    })
  })

  app.get('/costs/anomalies', { preHandler: requireAuth }, async (req, reply) => {
    const s = await scope(req, reply)
    if (!('appIds' in s)) return s
    const status = query(req).status ?? 'active'
    if (!STATUSES.has(status))
      return refuse(
        reply,
        400,
        'BAD_FILTER',
        'status is active, open, dismissed, snoozed, ended or all.'
      )
    return reply.send({
      data: await listAnomalies({
        appIds: s.appIds,
        status: status as AnomalyStatus | 'active' | 'all'
      })
    })
  })

  /** Dismiss / snooze / reopen: administrators, or owners of the anomaly's app; logged. */
  const decide =
    (action: DecisionInput['action']) => async (req: FastifyRequest, reply: FastifyReply) => {
      const id = idParam((req.params as { id?: string }).id)
      const a = id === null ? null : await readAnomaly(id)
      const owner =
        a?.app_id != null && req.isAdmin !== true && (await ownedApps(req)).includes(a.app_id)
      if (!a || (req.isAdmin !== true && !owner))
        return refuse(reply, 404, 'NOT_FOUND', 'No such anomaly.')
      // An owner's snooze also quiets the administrators' notices: two weeks at most.
      const input = checkDecision(
        action,
        req.body,
        req.isAdmin === true ? MAX_SNOOZE_DAYS : OWNER_MAX_SNOOZE_DAYS
      )
      if (typeof input === 'string') return refuse(reply, 400, 'BAD_DECISION', input)
      try {
        const out = await decideAnomaly(a.id, input, userId(req) || null)
        await logActivity({
          action: `hub-cost-anomaly-${action}`,
          user: userId(req),
          collection: 'nivaro_hub_cost_anomalies',
          item: String(a.id),
          req,
          comment: JSON.stringify({
            note: input.note,
            ...(input.days ? { days: input.days } : {}),
            app_id: a.app_id,
            label: a.label
          }).slice(0, 2000)
        })
        return reply.send({ data: out })
      } catch (e) {
        if (e instanceof AnomalyDecisionError) return refuse(reply, e.status, e.code, e.message)
        throw e
      }
    }
  app.post('/costs/anomalies/:id/dismiss', { preHandler: requireAuth }, decide('dismiss'))
  app.post('/costs/anomalies/:id/snooze', { preHandler: requireAuth }, decide('snooze'))
  app.post('/costs/anomalies/:id/reopen', { preHandler: requireAuth }, decide('reopen'))

  app.post('/costs/anomalies/check', { preHandler: requireAdmin }, async (req, reply) => {
    const redis = (app as unknown as { redis?: InsightRedis }).redis ?? null
    const r = await runCostWatchLocked(redis)
    if (!r.ran)
      return refuse(reply, 409, 'RUNNING', 'A cost check is running now. Try again in a minute.')
    await logActivity({
      action: 'hub-cost-watch-run',
      user: userId(req),
      collection: 'nivaro_hub_cost_anomalies',
      req,
      comment: JSON.stringify(r.value)
    })
    return reply.send({ data: r.value })
  })

  app.get('/costs/alerts', { preHandler: requireAuth }, async (req, reply) => {
    const s = await scope(req, reply)
    if (!('appIds' in s)) return s
    const month = query(req).month ?? new Date().toISOString().slice(0, 7)
    if (!MONTH_RE.test(month)) return refuse(reply, 400, 'BAD_FILTER', 'month is YYYY-MM.')
    return reply.send({ data: await listSentAlerts(s.appIds, month) })
  })
}
