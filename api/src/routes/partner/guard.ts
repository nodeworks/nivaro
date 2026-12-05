import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'
import { errorText } from '../../lib/db-refusal.js'
import { authenticate } from '../../middleware/authenticate.js'
import { logRouteError } from '../../services/error-log-level.js'
import { trackError } from '../../services/error-tracking.js'
import type { PartnerErrorCode } from '../../services/partner/errors.js'
import {
  PARTNER_ERROR_STATUS,
  PartnerRefusal,
  partnerErrorBody
} from '../../services/partner/errors.js'
import { partnerWallOf } from '../../services/partner/wall.js'
import { partnerHostOf } from '../../services/partner-hosts.js'
import { maskUrlQuery } from '../../services/secret-mask.js'
import { currentTenantKey } from '../../services/tenant-rooms.js'

/**
 * The partner API's gates (/api/partner/*). Every route runs `partnerHostOnly` as its first onRequest
 * hook (index.ts places it, before the body is read); every route
 * a signed-in partner uses runs `authenticate` then `requirePartnerCaller`. Every answer that is
 * not a success is the fixed partner envelope (services/partner/errors.ts) — never driver text,
 * a stack or a field name.
 */

function refuse(reply: FastifyReply, code: PartnerErrorCode) {
  return reply.code(PARTNER_ERROR_STATUS[code]).send(partnerErrorBody(code))
}

/** onRequest (index.ts adds it to every route): 404 NOT_FOUND unless the request came in on a
 *  (non-strict) partner host. Runs before the body is parsed, so nothing else runs off one. */
export async function partnerHostOnly(req: FastifyRequest, reply: FastifyReply) {
  const host = partnerHostOf(req)
  if (!host || host.strict) return refuse(reply, 'NOT_FOUND')
}

/**
 * preHandler (after `authenticate`): sets `req.partnerCaller` when the wall says the caller is a
 * partner whose workspace is the one the host pins; anything else answers 404 NOT_FOUND.
 */
export async function requirePartnerCaller(req: FastifyRequest, reply: FastifyReply) {
  const host = partnerHostOf(req)
  if (!host || host.strict || !host.workspace) return refuse(reply, 'NOT_FOUND')
  const wall = await partnerWallOf(req.user, req)
  if (
    wall.kind !== 'partner' ||
    wall.caller.workspaceId.toLowerCase() !== host.workspace.toLowerCase()
  )
    return refuse(reply, 'NOT_FOUND')
  req.partnerCaller = wall.caller
}

/** Requests per partner user per window, across the signed-in partner routes. */
export const PARTNER_API_RATE_MAX = 300
export const PARTNER_API_RATE_WINDOW_S = 5 * 60

/**
 * preHandler (after requirePartnerCaller): PARTNER_API_RATE_MAX requests per user per
 * PARTNER_API_RATE_WINDOW_S (Redis fixed window; the key carries the tenant). One INCR per
 * request; the window is set on the first count, and re-set only on the over-limit path when a
 * key somehow has none (so a lost EXPIRE never locks a person out for good). Fails closed: no
 * Redis or a Redis error answers BUSY.
 */
export async function partnerApiRateLimit(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.partnerCaller?.userId ?? req.user?.id
  if (!userId) return refuse(reply, 'NOT_FOUND')
  const redis = (req.server as { redis?: FastifyRequest['server']['redis'] }).redis
  if (!redis) return refuse(reply, 'BUSY')
  const key = `nvr:partner-api:${currentTenantKey()}:${String(userId).toLowerCase()}`
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_API_RATE_WINDOW_S)
    else if (n > PARTNER_API_RATE_MAX) {
      if ((await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_API_RATE_WINDOW_S)
      return refuse(reply, 'RATE_LIMITED')
    }
  } catch {
    return refuse(reply, 'BUSY')
  }
}

/** The preHandlers every signed-in partner route runs (`partnerHostOnly` already ran as the
 *  route's onRequest hook, index.ts): authenticate, the partner caller, the per-user limit. */
export const partnerCallerChain = [authenticate, requirePartnerCaller, partnerApiRateLimit]

/** Fastify's own client-side errors (schema validation, unreadable / unsupported / oversized body). */
function isClientRequestError(err: FastifyError): boolean {
  if (err.validation) return true
  const code = typeof err.code === 'string' ? err.code : ''
  return code === 'FST_ERR_VALIDATION' || code.startsWith('FST_ERR_CTP_')
}

/**
 * Plugin-scope error handler. Every answer is the fixed envelope — never the error's message or
 * code text. A PartnerRefusal answers its own; anything else maps by status:
 *   401 → NOT_ALLOWED with HTTP 401 (signed out: the front end signs in again; authenticate
 *         refuses that way), 403 → NOT_ALLOWED, 404 → NOT_FOUND, 429 → RATE_LIMITED, any other
 *         4xx (validation, unreadable body) → INVALID 400;
 *   5xx or no status → BUSY 503, and only those are filed (trackError) and logged as errors,
 *   the way the root error handler in server.ts does.
 */
export function partnerErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof PartnerRefusal) return refuse(reply, err.code)
  const status = typeof err.statusCode === 'number' ? err.statusCode : null
  if (status !== null && status >= 400 && status < 500) {
    logRouteError(req.log, err, status, maskUrlQuery(req.url))
    if (status === 401) return reply.code(401).send(partnerErrorBody('NOT_ALLOWED'))
    if (status === 403) return refuse(reply, 'NOT_ALLOWED')
    if (status === 404) return refuse(reply, 'NOT_FOUND')
    if (status === 429) return refuse(reply, 'RATE_LIMITED')
    return refuse(reply, 'INVALID')
  }
  if (status === null && isClientRequestError(err)) return refuse(reply, 'INVALID')
  const routeKey = `${req.method} ${req.routeOptions?.url ?? maskUrlQuery(req.url)}`
  trackError({
    source: 'server',
    route: routeKey,
    message: errorText(err, 400),
    stack: err.stack,
    userId: req.user?.id ?? null
  }).catch(() => {})
  logRouteError(req.log, err, status ?? 500, maskUrlQuery(req.url))
  return refuse(reply, 'BUSY')
}

/** Not-found handler for the partner prefix: the same NOT_FOUND as a walled record. */
export async function partnerNotFound(_req: FastifyRequest, reply: FastifyReply) {
  return refuse(reply, 'NOT_FOUND')
}
