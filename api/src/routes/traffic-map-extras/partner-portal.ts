import type { FastifyInstance } from 'fastify'
import { partnerTraffic } from '../../services/partner/admin-insights.js'
import { partnerConfig } from '../../services/partner/config.js'
import { partnerNouns } from '../../services/partner/nouns.js'

/**
 * Traffic Map "Partner portals" lens: request-log traffic of every configured partner workspace
 * over the map's window, grouped by organisation and person (services/partner/admin-insights.ts
 * partnerTraffic). Admin only and 404 in cloud mode through the parent plugin (traffic-map.ts).
 * Partner people only: staff requests never appear here.
 *
 * GET /partner-portal?window=60|300|900 → { data: [{ workspace_id, workspace_name, noun:
 * {one, many}, traffic }] }, workspaces by name.
 */

const WINDOWS = new Set([60, 300, 900])

export async function partnerPortalRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { window?: string } }>('/partner-portal', async (req, reply) => {
    const windowS = Number(req.query.window ?? 300)
    if (!WINDOWS.has(windowS))
      return reply
        .code(400)
        .send({ error: 'window must be 60, 300 or 900', code: 'WINDOW_INVALID' })
    const to = new Date()
    const from = new Date(to.getTime() - windowS * 1000)
    const cfg = await partnerConfig()
    const workspaces = [...cfg.workspaces.values()].sort((a, b) => a.name.localeCompare(b.name))
    const data = []
    for (const ws of workspaces)
      data.push({
        workspace_id: ws.workspaceId,
        workspace_name: ws.name,
        noun: await partnerNouns(ws.workspaceId),
        traffic: await partnerTraffic(ws.workspaceId, from, to)
      })
    return { data, window_s: windowS }
  })
}
