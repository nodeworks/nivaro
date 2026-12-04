import type { FastifyInstance } from 'fastify'
import { authenticate } from '../../middleware/authenticate.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { closeAllPartnerStreams, openPartnerStream } from '../../services/partner/events.js'
import { requirePartnerCaller } from './guard.js'

/**
 * GET /api/partner/events: the partner event stream (SSE) — kinds and ids only, each judged
 * against the caller's organisation at send time (services/partner/events.ts). Not compressed
 * (a compressing proxy buffers an event stream); the streams close in preClose, before the HTTP
 * server waits on them.
 */
export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preClose', async () => closeAllPartnerStreams())
  app.get(
    '/events',
    { compress: false, preHandler: [authenticate, requirePartnerCaller] } as never,
    async (req, reply) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      openPartnerStream(app, req, reply, caller)
    }
  )
}
