import type { FastifyInstance, FastifyRequest } from 'fastify'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { insightsAllowed, orgInsights } from '../../services/partner/insights.js'
import { partnerTelemetryFor } from '../../services/partner/telemetry-settings.js'
import { partnerCallerChain } from './guard.js'

/**
 * Team insights (GET /api/partner/insights?days=7|30): the caller's OWN organisation only —
 * people and their presence, activity, page speed, the problems the team hit and extension
 * figures (services/partner/insights.ts). The organisation is always req.partnerCaller's: any
 * query key besides `days` (an `org`, a `user`) is INVALID, never honoured. Who of the
 * organisation may read it is the workspace's `insights_audience` (org admins by default):
 * anyone else gets NOT_ALLOWED.
 */
export async function insightsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/insights', { preHandler: partnerCallerChain }, async (req: FastifyRequest) => {
    const caller = req.partnerCaller
    if (!caller || !req.user?.id) throw new PartnerRefusal('NOT_FOUND')
    const query = (req.query ?? {}) as Record<string, unknown>
    for (const k of Object.keys(query)) if (k !== 'days') throw new PartnerRefusal('INVALID')
    const raw = query.days
    if (raw !== undefined && raw !== '7' && raw !== '30') throw new PartnerRefusal('INVALID')
    const days: 7 | 30 = raw === '30' ? 30 : 7
    let settings: Awaited<ReturnType<typeof partnerTelemetryFor>>
    try {
      settings = await partnerTelemetryFor(caller.workspaceId)
    } catch {
      throw new PartnerRefusal('BUSY')
    }
    if (!insightsAllowed(caller, settings)) throw new PartnerRefusal('NOT_ALLOWED')
    return { data: await orgInsights(caller.orgId, days) }
  })
}
