import type { FastifyInstance, onRequestHookHandler } from 'fastify'
import { activityRoutes } from './activity.js'
import { authenticatorRoutes } from './authenticator.js'
import { partnerChatRoutes } from './chat.js'
import { partnerChatHuddleRoutes } from './chat-huddle.js'
import { commentsRoutes } from './comments.js'
import { eventsRoutes } from './events.js'
import { filesRoutes } from './files.js'
import { partnerErrorHandler, partnerHostOnly, partnerNotFound } from './guard.js'
import { insightsRoutes } from './insights.js'
import { invitesRoutes } from './invites.js'
import { meRoutes } from './me.js'
import { markPartnerApiScope } from './namespace.js'
import { notificationsRoutes } from './notifications.js'
import { partnerPresenceRoutes } from './presence.js'
import { recordsRoutes } from './records.js'
import { teamRoutes } from './team.js'
import { telemetryRoutes } from './telemetry.js'

/**
 * The partner API (/api/partner/*): the only data routes that answer on a partner host. Every
 * route reads and writes as the partner caller, and every refusal is the fixed partner envelope.
 *
 * Installed here for the whole prefix: the partner error handler, a NOT_FOUND for any path no
 * route claims, and `partnerHostOnly` as the FIRST onRequest hook of every route (moved there when
 * a route lists it elsewhere). onRequest runs before the body is read, so off a partner host
 * nothing else runs — no body parse, no validation, no auth: every route under this prefix answers
 * NOT_FOUND on an internal host, whatever the body. Routes a signed-in partner uses add
 * `authenticate` then `requirePartnerCaller` themselves (preHandlers).
 */
export async function partnerApiRoutes(app: FastifyInstance): Promise<void> {
  // Core owns /api/partner/: only routes registered in this scope may use it (namespace.ts).
  markPartnerApiScope(app)
  app.setErrorHandler(partnerErrorHandler)
  app.setNotFoundHandler(partnerNotFound)
  app.addHook('onRoute', (route) => {
    const first = partnerHostOnly as onRequestHookHandler
    const asList = <T>(v: T | T[] | undefined | null): T[] =>
      v == null ? [] : Array.isArray(v) ? [...v] : [v]
    const onRequest = asList(route.onRequest)
    route.onRequest = [first, ...onRequest.filter((h) => h !== first)]
    const pre = asList(route.preHandler)
    if (pre.includes(first as never)) route.preHandler = pre.filter((h) => h !== (first as never))
  })

  await app.register(recordsRoutes)
  await app.register(meRoutes)
  await app.register(authenticatorRoutes)
  await app.register(filesRoutes)
  await app.register(commentsRoutes)
  await app.register(notificationsRoutes)
  await app.register(teamRoutes)
  await app.register(activityRoutes)
  await app.register(invitesRoutes)
  await app.register(eventsRoutes)
  await app.register(telemetryRoutes)
  await app.register(insightsRoutes)
  // Partner chat + presence: their own budget (services/partner/chat-limit.ts).
  await app.register(partnerChatRoutes)
  await app.register(partnerPresenceRoutes)
  // Vendor chat part 2: calls in outside rooms (the chat budget + its own huddle limiter).
  await app.register(partnerChatHuddleRoutes)
}
