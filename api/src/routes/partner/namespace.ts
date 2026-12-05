import type { FastifyInstance, RouteOptions } from 'fastify'

/**
 * Core owns the /api/partner/ namespace. The partner host gate lets every /api/partner/* path
 * through (services/partner-hosts.ts), trusting partnerApiRoutes to put partnerHostOnly,
 * authenticate and requirePartnerCaller on each route. A route there that partnerApiRoutes did not
 * register — an extension's `f.get('/partner/x')` under `/api` — would answer on a partner host
 * with none of those gates. `partnerNamespaceGuard` (a root onRoute hook, installed in server.ts
 * before any route registers) refuses such a route at registration. Extensions use their own
 * prefixes and open them with ctx.partnerHosts.allowRoutes.
 */

/** Set (as a decoration) on the partnerApiRoutes scope; its child plugins inherit it. */
const PARTNER_API_SCOPE = Symbol('nivaro.partnerApiScope')

/** Called by partnerApiRoutes on its own scope: routes registered in it (or its children) may
 *  use /api/partner/. */
export function markPartnerApiScope(app: FastifyInstance): void {
  app.decorate(PARTNER_API_SCOPE as unknown as string, true)
}

/** /api/partner, /api/partner/…, /api/partner* — any case. Not /api/partners or /api/partner-x. */
const PARTNER_NAMESPACE = /^\/api\/partner(?:$|[/*:?(])/i

export function isPartnerNamespace(url: string): boolean {
  return PARTNER_NAMESPACE.test(url.replace(/\/{2,}/g, '/'))
}

/** Root onRoute hook: `this` is the instance registering the route. */
export function partnerNamespaceGuard(this: FastifyInstance, route: RouteOptions): void {
  if (!isPartnerNamespace(route.url)) return
  if ((this as unknown as Record<symbol, unknown>)[PARTNER_API_SCOPE] === true) return
  throw new Error(
    `Route ${String(route.method)} ${route.url}: /api/partner/ belongs to core's partner API ` +
      '(routes/partner). Register the route under your own prefix and open it on partner hosts ' +
      'with ctx.partnerHosts.allowRoutes.'
  )
}
