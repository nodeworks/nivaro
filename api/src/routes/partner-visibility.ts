/**
 * "Visible to <partners>" (partner chat, migration 606): GET|PUT /api/users/:id/partner-visibility
 * (administrators). Only a person whose role is an admin role may be switched on (409
 * NOT_AN_ADMIN otherwise); off is always allowed. A visible admin shows to partner people
 * (presence, people list) and joins each organisation's team room. Every change is logged
 * (`partner-visibility`, on/off) and forgets the cached reach answers.
 */
import type { FastifyInstance } from 'fastify'
import { runInBackgroundPool } from '../db/pool-context.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { partnerConfig } from '../services/partner/config.js'
import { partnerNouns } from '../services/partner/nouns.js'
import {
  hasAdminRole,
  partnerVisibilityOf,
  setPartnerVisibility
} from '../services/partner/reach.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What runs after a change: the outside-room membership sync, forced, in the background
 *  (team rooms gain or lose the admin at once, not at the next cron). Replaced in tests. */
let afterChange: (app: FastifyInstance) => void = (app) => {
  void runInBackgroundPool(async () => {
    const { syncAllOutsideRooms } = await import('../services/chat-outside-sync.js')
    await syncAllOutsideRooms(app, { force: true })
  }).catch((err) => app.log.warn({ err }, 'partner chat: sync after a visibility change failed'))
}
export function _setPartnerVisibilityAfterChange(fn: typeof afterChange): void {
  afterChange = fn
}

async function answer(id: string) {
  const [visible, eligible, nouns, cfg] = await Promise.all([
    partnerVisibilityOf(id),
    hasAdminRole(id),
    partnerNouns(),
    partnerConfig()
  ])
  return {
    data: {
      visible_to_partners: visible && eligible,
      eligible,
      // No partner workspace on this app: the switch changes nothing, so clients hide it.
      in_use: cfg.workspaces.size > 0,
      label: `Visible to ${nouns.many}`
    }
  }
}

export async function partnerVisibilityRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    '/:id/partner-visibility',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const id = String(req.params.id)
      if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
      return answer(id)
    }
  )

  app.put<{ Params: { id: string }; Body: { visible_to_partners?: unknown } }>(
    '/:id/partner-visibility',
    {
      preHandler: requireAdmin,
      schema: {
        body: {
          type: 'object',
          required: ['visible_to_partners'],
          additionalProperties: false,
          properties: { visible_to_partners: { type: 'boolean' } }
        }
      }
    },
    async (req, reply) => {
      const id = String(req.params.id)
      if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
      const visible = req.body.visible_to_partners === true
      const before = await partnerVisibilityOf(id)
      try {
        await setPartnerVisibility(id, visible, String(req.user!.id))
      } catch (err) {
        const e = err as { code?: string; statusCode?: number; message?: string }
        if (e.code === 'NOT_AN_ADMIN' || e.code === 'NOT_FOUND')
          return reply.code(e.statusCode ?? 409).send({ error: e.message, code: e.code })
        throw err
      }
      if (before !== visible) {
        await logActivity({
          action: 'partner-visibility',
          user: req.user?.id ?? null,
          collection: 'nivaro_users',
          item: id,
          comment: visible ? 'on' : 'off',
          req
        })
        afterChange(app)
      }
      return answer(id)
    }
  )
}
