import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'
import type { PartnerErrorCode } from '../../services/partner/errors.js'
import {
  PARTNER_ERROR_STATUS,
  PartnerRefusal,
  partnerErrorBody
} from '../../services/partner/errors.js'
import { partnerWallOf } from '../../services/partner/wall.js'
import { partnerHostOf } from '../../services/partner-hosts.js'

/**
 * The partner API's gates (/api/partner/*). Every route runs `partnerHostOnly` first; every route
 * a signed-in partner uses runs `authenticate` then `requirePartnerCaller`. Every answer that is
 * not a success is the fixed partner envelope (services/partner/errors.ts) — never driver text,
 * a stack or a field name.
 */

function refuse(reply: FastifyReply, code: PartnerErrorCode) {
  return reply.code(PARTNER_ERROR_STATUS[code]).send(partnerErrorBody(code))
}

/** preHandler: 404 NOT_FOUND unless the request came in on a (non-strict) partner host. */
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

/** Fastify's own client-side errors (schema validation, unreadable / unsupported / oversized body). */
function isClientRequestError(err: FastifyError): boolean {
  if (err.validation) return true
  const code = typeof err.code === 'string' ? err.code : ''
  return code === 'FST_ERR_VALIDATION' || code.startsWith('FST_ERR_CTP_')
}

/**
 * Plugin-scope error handler: a PartnerRefusal answers its envelope; a validation error INVALID;
 * a 429 RATE_LIMITED; anything else BUSY, logged here with the request id. Never echoes the
 * error's message.
 */
export function partnerErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof PartnerRefusal) return refuse(reply, err.code)
  if (isClientRequestError(err)) return refuse(reply, 'INVALID')
  if (err.statusCode === 429) return refuse(reply, 'RATE_LIMITED')
  req.log.error({ err, requestId: req.requestId ?? req.id }, 'partner api: request failed')
  return refuse(reply, 'BUSY')
}

/** Not-found handler for the partner prefix: the same NOT_FOUND as a walled record. */
export async function partnerNotFound(_req: FastifyRequest, reply: FastifyReply) {
  return refuse(reply, 'NOT_FOUND')
}
