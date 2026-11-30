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
export const STARTING_MESSAGE =
  'This Hub has not read its recovery role yet (standby, fenced or primary): it accepts no changes until it has. Try again in a moment.'
export const FENCED_MESSAGE =
  'This Hub was replaced by another Hub (fenced): it accepts no changes and runs no jobs. See Hub recovery.'

/** The refusal for this request on a standby / fenced Hub, or null to let it through. */
/**
 * The path a check judges: query and fragment dropped, percent-escapes decoded (repeatedly, so
 * `%252F` cannot hide a slash), backslashes as slashes, runs of slashes collapsed, `.` / `..`
 * segments resolved, trailing dots and slashes dropped, lower case. A path that cannot be
 * decoded is answered as itself lower-cased — it never matches an allow-list entry it should not.
 */
export function normalizePath(url: string): string {
  let p = url.split('#')[0].split('?')[0]
  for (let i = 0; i < 3; i++) {
    try {
      const d = decodeURIComponent(p)
      if (d === p) break
      p = d
    } catch {
      break
    }
  }
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const out: string[] = []
  for (const seg of p.split('/')) {
    const s = seg.replace(/\.+$/, (m) => (seg === m ? m : ''))
    if (s === '' || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  return `/${out.join('/')}`.toLowerCase()
}

export type DrRefusalCode = 'HUB_STANDBY' | 'HUB_FENCED' | 'HUB_STARTING'

/** The code and sentence a non-primary role answers. */
export function refusalOf(role: string): { code: DrRefusalCode; message: string } {
  if (role === 'standby') return { code: 'HUB_STANDBY', message: STANDBY_MESSAGE }
  if (role === 'fenced') return { code: 'HUB_FENCED', message: FENCED_MESSAGE }
  return { code: 'HUB_STARTING', message: STARTING_MESSAGE }
}

const isMachine = (p: string) => MACHINE.some((re) => re.test(p))

/**
 * The refusal on a standby / fenced Hub, or null. Judged on the decoded, normalised path AND the
 * routed template when one matched (`routeUrl`): a machine endpoint is refused when EITHER names
 * it; a write passes only when every path it can be read as is on WRITE_OPEN.
 */
export function drRefusal(
  method: string,
  url: string,
  routeUrl?: string | null
): { status: 503; code: DrRefusalCode; message: string } | null {
  const role = hubDrRoleSync()
  if (role === 'primary') return null
  const { code, message } = refusalOf(role)
  const paths = [normalizePath(url), ...(routeUrl ? [normalizePath(routeUrl)] : [])]
  if (paths.some(isMachine)) return { status: 503, code, message }
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  if (paths.every((p) => WRITE_OPEN.some((re) => re.test(p)))) return null
  return { status: 503, code, message }
}

/** The refusal body every DR refusal sends. */
function send(reply: FastifyReply, r: NonNullable<ReturnType<typeof drRefusal>>) {
  reply.code(r.status).header('Retry-After', '60').header('Cache-Control', 'no-store')
  void reply.send({ statusCode: r.status, error: r.message, message: r.message, code: r.code })
}

/**
 * onRequest hook for a Hub MACHINE route plugin (OpenID provider, app links, shared tenant list):
 * fails closed on its own on a standby or fenced Hub, whatever path spelling reached it.
 */
export async function drMachineGate(_req: FastifyRequest, reply: FastifyReply) {
  const role = hubDrRoleSync()
  if (role === 'primary') return
  send(reply, { status: 503, ...refusalOf(role) })
  return reply
}

/** Root preHandler helper: true when it answered (the caller must stop). */
export function hubDrRefusal(req: FastifyRequest, reply: FastifyReply): boolean {
  const r = drRefusal(req.method, req.url, req.routeOptions?.url)
  if (!r) return false
  send(reply, r)
  return true
}
