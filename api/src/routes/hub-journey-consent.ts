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
 * Hub browser journeys, APP side: this app's own consent (an administrator of the app, on their
 * own session). On a Hub shared deployment the Hub may mint a browser-journey key for an app only
 * after its administrator turned this on (services/hub-link/verify.ts mintBrowserKey, 403
 * JOURNEYS_NOT_ALLOWED); a dedicated app does not need it (its operator gave the Hub its token).
 *
 *   GET /api/hub-journeys/consent   → {enabled, by, at, required}
 *   PUT /api/hub-journeys/consent   {enabled: boolean}
 *
 * Never mounted in cloud mode. Logged as `hub-journeys-consent`.
 */
export async function hubJourneyConsentRoutes(app: FastifyInstance): Promise<void> {
  if (isNivaroCloud()) return
  app.addHook('preHandler', requireAdmin)
  const required = () => tenantSource() === 'hub'

  app.get('/consent', async () => ({
    data: { ...(await browserJourneysAllowed()), required: required() }
  }))

  app.put('/consent', async (req: FastifyRequest, reply) => {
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
