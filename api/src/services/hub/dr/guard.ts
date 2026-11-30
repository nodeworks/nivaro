import type { FastifyReply, FastifyRequest } from 'fastify'
import { hubDrRoleSync } from './role-cache.js'

/**
 * Hub disaster recovery — what a STANDBY or a FENCED Hub refuses (the root preHandler,
 * services/maintenance-freeze.ts, before any route): two Hubs must never drive the same apps.
 *
 *  1. The Hub's machine endpoints, every method: its OpenID provider (`/api/hub/oidc/*`), the
 *     app links (`/api/hub/app-link/*`) and a shared deployment's tenant list
 *     (`/api/hub/shared/<key>/tenants`) → 503 HUB_STANDBY / HUB_FENCED. Apps then do exactly
 *     what they do when the Hub is down: sign in directly, keep their sealed tenant list.
 *  2. Every write except signing in, the recovery routes (`/api/hub/dr/*`, which judge the role
 *     themselves) and quiet telemetry that never touches Hub data.
 *
 * Reads stay open: people look at the copy (and the banner says it is one).
 */

const MACHINE = [
  /^\/api\/hub\/oidc\//,
  /^\/api\/hub\/app-link\//,
  /^\/api\/hub\/shared\/[^/?]+\/tenants(\?|$)/
]

const WRITE_OPEN = [
  /^\/api\/auth\//,
  /^\/api\/hub\/dr\//,
  /^\/api\/rum(\/|\?|$)/,
  /^\/api\/presence\/(ping|disconnect)(\?|$)/,
  /^\/api\/items\/user_presence(\/|\?|$)/,
  /^\/api\/analytics\/pageview(\/[^/?]+)?(\?|$)/,
  /^\/api\/session-recordings(\/[^/?]+\/(events|end))?(\?|$)/,
  /^\/api\/batch-get(\?|$)/,
  /^\/api\/items\/batch-read(\?|$)/,
  /^\/api\/users\/cards(\?|$)/,
  /^\/api\/activity\/labels(\?|$)/,
  /^\/socket\.io\//
]

export const STANDBY_MESSAGE =
  'This Hub is a standby copy of the primary Hub: it accepts no changes. Make changes on the primary, or promote this Hub under Hub recovery if the primary is lost.'
export const FENCED_MESSAGE =
  'This Hub was replaced by another Hub (fenced): it accepts no changes and runs no jobs. See Hub recovery.'

/** The refusal for this request on a standby / fenced Hub, or null to let it through. */
export function drRefusal(
  method: string,
  url: string
): { status: 503; code: 'HUB_STANDBY' | 'HUB_FENCED'; message: string } | null {
  const role = hubDrRoleSync()
  if (role === 'primary') return null
  const path = url.split('#')[0]
  const code = role === 'standby' ? ('HUB_STANDBY' as const) : ('HUB_FENCED' as const)
  const message = role === 'standby' ? STANDBY_MESSAGE : FENCED_MESSAGE
  if (MACHINE.some((re) => re.test(path))) return { status: 503, code, message }
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  if (WRITE_OPEN.some((re) => re.test(path))) return null
  return { status: 503, code, message }
}

/** Root preHandler helper: true when it answered (the caller must stop). */
export function hubDrRefusal(req: FastifyRequest, reply: FastifyReply): boolean {
  const r = drRefusal(req.method, req.url)
  if (!r) return false
  reply.code(r.status).header('Retry-After', '60').header('Cache-Control', 'no-store')
  void reply.send({ statusCode: r.status, error: r.message, message: r.message, code: r.code })
  return true
}
