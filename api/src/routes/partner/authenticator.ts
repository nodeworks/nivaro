import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  AuthenticatorRefusal,
  confirmPartnerAuthenticator,
  endOtherPartnerSessions,
  startPartnerAuthenticator
} from '../../services/partner/authenticator.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { partnerCallerChain } from './guard.js'

/**
 * A signed-in partner adds an authenticator app later (services/partner/authenticator.ts):
 *
 *   POST /me/authenticator          {password}  → {data:{qr, uri, secret}}
 *   POST /me/authenticator/confirm  {token}     → {data:{second_factor:'totp'}}
 *   POST /me/sessions/end-others    {}          → {data:{ended:true}}
 *
 * Confirm answers 409 SESSIONS_NOT_ENDED when the app is ON but the caller's other sessions could
 * not all be ended: do not retry confirm, call /me/sessions/end-others (5 per 15 minutes; 503 BUSY
 * when it fails again; 429 RATE_LIMITED).
 *
 * Full partner sessions only: a setup-only session is refused by `authenticate` with
 * PARTNER_SETUP_INCOMPLETE (these paths are not in its allow list). Every answer is no-store.
 * Refusals use the partner envelope `{error:{code,message}}` with the codes the portal reads:
 * AUTHENTICATOR_ALREADY_ON 409, REAUTH_FAILED 403, AUTHENTICATOR_NOT_STARTED 409, CODE_INVALID
 * 400; the rest are the fixed partner codes (INVALID, RATE_LIMITED, BUSY, NOT_FOUND).
 */

function callerOf(req: FastifyRequest): PartnerCaller {
  const caller = req.partnerCaller
  if (!caller || !req.user?.id) throw new PartnerRefusal('NOT_FOUND')
  return caller
}

const text = (v: unknown, max: number): string => {
  if (typeof v !== 'string' || v === '' || v.length > max) throw new PartnerRefusal('INVALID')
  return v
}

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new PartnerRefusal('INVALID')
  return b as Record<string, unknown>
}

/** Sends an AuthenticatorRefusal as the partner envelope; anything else goes on to the handler. */
function refused(reply: FastifyReply, err: unknown): FastifyReply {
  if (!(err instanceof AuthenticatorRefusal)) throw err
  if (err.retryAfter) void reply.header('Retry-After', String(err.retryAfter))
  return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } })
}

export async function authenticatorRoutes(app: FastifyInstance): Promise<void> {
  const pre = { preHandler: partnerCallerChain }

  app.post('/me/authenticator', pre, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store')
    const caller = callerOf(req)
    const password = text(body(req).password, 1024)
    try {
      return { data: await startPartnerAuthenticator(app, req, caller, password) }
    } catch (err) {
      return refused(reply, err)
    }
  })

  app.post('/me/authenticator/confirm', pre, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store')
    const caller = callerOf(req)
    // Spaces in a typed code are fine ("123 456"); a long value is not a code.
    const token = text(body(req).token, 32).replace(/\s+/g, '')
    try {
      return { data: await confirmPartnerAuthenticator(app, req, caller, token) }
    } catch (err) {
      return refused(reply, err)
    }
  })

  app.post('/me/sessions/end-others', pre, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store')
    const caller = callerOf(req)
    try {
      return { data: await endOtherPartnerSessions(app, req, caller) }
    } catch (err) {
      return refused(reply, err)
    }
  })
}
