import type { FastifyInstance } from 'fastify'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { acceptPartnerInvite } from '../../services/partner/invites.js'

/** Accepting an invite: no session yet (only the partner-host gate runs, added for the prefix). */
export async function invitesRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: { code?: unknown; name?: unknown; password?: unknown } }>(
    '/invites/accept',
    async (req) => {
      const b = req.body as { code?: unknown; name?: unknown; password?: unknown } | null
      if (
        !b ||
        typeof b !== 'object' ||
        typeof b.code !== 'string' ||
        typeof b.name !== 'string' ||
        typeof b.password !== 'string'
      )
        throw new PartnerRefusal('INVALID')
      await acceptPartnerInvite(app, req, { code: b.code, name: b.name, password: b.password })
      return { data: { status: 'accepted' } }
    }
  )
}
