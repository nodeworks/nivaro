import type { FastifyInstance } from 'fastify'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { partnerPresenceDisconnect, partnerPresencePing } from '../../services/partner/presence.js'
import { partnerChatChain } from './chat.js'

/**
 * Partner presence (/api/partner/presence/*): the portal's heartbeat (every 30 s while signed
 * in; idle after 5 minutes without input) and its goodbye. Both answer 204. The goodbye accepts a
 * `text/plain` JSON body too (navigator.sendBeacon). Spends the partner chat budget, never the
 * shared partner API budget.
 */
export async function partnerPresenceRoutes(app: FastifyInstance): Promise<void> {
  // sendBeacon posts text/plain: read it as JSON in this scope only (empty = no body).
  if (app.hasContentTypeParser('text/plain')) app.removeContentTypeParser('text/plain')
  app.addContentTypeParser(
    'text/plain',
    { parseAs: 'string', bodyLimit: 1024 },
    (_req, body, done) => {
      const text = String(body ?? '').trim()
      if (!text) return done(null, {})
      try {
        done(null, JSON.parse(text))
      } catch {
        done(new PartnerRefusal('INVALID'), undefined)
      }
    }
  )

  app.post<{ Body: { idle: boolean; last_input_at?: string | null } }>(
    '/presence/ping',
    {
      preHandler: partnerChatChain
    },
    async (req, reply) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const b = req.body as Record<string, unknown> | null
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new PartnerRefusal('INVALID')
      if (Object.keys(b).some((k) => k !== 'idle' && k !== 'last_input_at'))
        throw new PartnerRefusal('INVALID')
      if (typeof b.idle !== 'boolean') throw new PartnerRefusal('INVALID')
      const input = b.last_input_at
      if (input != null && !(typeof input === 'string' && input.length <= 40))
        throw new PartnerRefusal('INVALID')
      await partnerPresencePing(caller, {
        idle: b.idle,
        last_input_at: (input as string | null) ?? null
      })
      return reply.code(204).send()
    }
  )

  app.post('/presence/disconnect', { preHandler: partnerChatChain }, async (req, reply) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    await partnerPresenceDisconnect(caller)
    return reply.code(204).send()
  })
}
