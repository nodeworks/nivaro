import type { FastifyInstance, FastifyRequest } from 'fastify'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { isNivaroCloud, tenantSource } from '../services/deployment-mode.js'
import {
  browserJourneysAllowed,
  JOURNEY_CONSENT,
  setBrowserJourneysAllowed
} from '../services/hub-link/verify.js'

/**
 * Hub browser journeys, APP side: this app's own consent. On a Hub shared deployment the Hub may
 * mint a browser-journey key for an app only after its administrator turned this on
 * (services/hub-link/verify.ts mintBrowserKey, 403 JOURNEYS_NOT_ALLOWED); a dedicated app does not
 * need it (its operator gave the Hub its token).
 *
 *   GET /api/hub-journeys/consent   → {enabled, by, at, required}        (an administrator)
 *   PUT /api/hub-journeys/consent   {enabled: boolean}                   (an administrator on their
 *                                   OWN browser session: never an API key, a run-as key, View-as,
 *                                   an MCP call or a connected app — 403 OWN_SESSION_ONLY; the
 *                                   path is also in mcp-config OAUTH_NO_WRITE)
 *
 * Consent lets the Hub mint keys into this app, so it is a person's decision. Never mounted in
 * cloud mode. Logged as `hub-journeys-consent`.
 */

/** The person, signed in on their own browser session — nothing acting for them. */
export function consentOwnSession(req: FastifyRequest): boolean {
  if (req.authMethod !== 'session') return false
  if (req.masqueradeAdminId || req.mcpInner) return false
  const r = req as FastifyRequest & { apiKeyId?: unknown; apiKeySimulatedId?: unknown }
  if (r.apiKeyId != null || r.apiKeySimulatedId != null) return false
  return !(req.user as { account_kind?: string | null } | undefined)?.account_kind
}

export async function hubJourneyConsentRoutes(app: FastifyInstance): Promise<void> {
  if (isNivaroCloud()) return
  app.addHook('preHandler', requireAdmin)
  const required = () => tenantSource() === 'hub'

  app.get('/consent', async () => ({
    data: { ...(await browserJourneysAllowed()), required: required() }
  }))

  app.put('/consent', async (req: FastifyRequest, reply) => {
    if (!consentOwnSession(req))
      return reply.code(403).send({
        error:
          'Only an administrator signed in on their own browser session may allow Hub browser journeys',
        code: 'OWN_SESSION_ONLY'
      })
    const b = (req.body ?? {}) as { enabled?: unknown }
    if (typeof b.enabled !== 'boolean')
      return reply.code(400).send({ error: 'enabled is true or false', code: 'BAD_CONSENT' })
    const userId = String(req.user?.id ?? '')
    await setBrowserJourneysAllowed(b.enabled, userId)
    await logActivity({
      action: 'hub-journeys-consent',
      user: userId,
      collection: 'nivaro_extension_settings',
      item: `${JOURNEY_CONSENT.extension_id}/${JOURNEY_CONSENT.key}`,
      comment: b.enabled ? 'Hub browser journeys allowed' : 'Hub browser journeys turned off',
      req
    })
    return { data: { ...(await browserJourneysAllowed()), required: required() } }
  })
}
