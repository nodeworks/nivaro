import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { activityRoutes } from './activity.js'
import { commentsRoutes } from './comments.js'
import { eventsRoutes } from './events.js'
import { filesRoutes } from './files.js'
import { partnerErrorHandler, partnerHostOnly, partnerNotFound } from './guard.js'
import { invitesRoutes } from './invites.js'
import { meRoutes } from './me.js'
import { notificationsRoutes } from './notifications.js'
import { recordsRoutes } from './records.js'
import { teamRoutes } from './team.js'

/**
 * The partner API (/api/partner/*): the only data routes that answer on a partner host. Every
 * route reads and writes as the partner caller, and every refusal is the fixed partner envelope.
 *
 * Installed here for the whole prefix: the partner error handler, a NOT_FOUND for any path no
 * route claims, and `partnerHostOnly` as the FIRST preHandler of every route (added when a route
 * does not already start with it), so no route under this prefix ever answers on an internal host.
 * Routes a signed-in partner uses add `authenticate` then `requirePartnerCaller` themselves.
 */
export async function partnerApiRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler(partnerErrorHandler)
  app.setNotFoundHandler(partnerNotFound)
  app.addHook('onRoute', (route) => {
    const first = partnerHostOnly as preHandlerHookHandler
    const given = route.preHandler
    const list = given == null ? [] : Array.isArray(given) ? [...given] : [given]
    if (list[0] !== first) route.preHandler = [first, ...list.filter((h) => h !== first)]
  })

  await app.register(recordsRoutes)
  await app.register(meRoutes)
  await app.register(filesRoutes)
  await app.register(commentsRoutes)
  await app.register(notificationsRoutes)
  await app.register(teamRoutes)
  await app.register(activityRoutes)
  await app.register(invitesRoutes)
  await app.register(eventsRoutes)
}
