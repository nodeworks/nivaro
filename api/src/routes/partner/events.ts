import type { FastifyInstance } from 'fastify'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { closeAllPartnerStreams, openPartnerStream } from '../../services/partner/events.js'
import { partnerCallerChain } from './guard.js'

/**
 * GET /api/partner/events: the partner event stream (SSE) — kinds and ids only, each judged
 * against the caller's organisation at send time (services/partner/events.ts). Not compressed
 * (a compressing proxy buffers an event stream); the streams close in preClose, before the HTTP
 * server waits on them. No HEAD twin (exposeHeadRoute: false): a HEAD would run the GET handler
 * and open a stream with no body to read it, so HEAD answers the partner NOT_FOUND instead.
 */
export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preClose', async () => closeAllPartnerStreams())
  app.get(
    '/events',
    { compress: false, exposeHeadRoute: false, preHandler: partnerCallerChain } as never,
    async (req, reply) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      openPartnerStream(app, req, reply, caller)
    }
  )
}
