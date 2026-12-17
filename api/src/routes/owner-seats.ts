import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { isMachineAccount } from '../services/machine-accounts.js'
import { listOwnerSeats, replaceOwnerSeats } from '../services/owner-seats.js'

/** Most successors one replace may name. */
export const MAX_SUCCESSORS = 10

const nameOf = (u: {
  first_name?: string | null
  last_name?: string | null
  email?: string | null
}) => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || 'someone'

// People → a person → Responsibilities → Replace owner (admins): every owner-matrix seat the
// person holds, and a bulk hand-over of chosen seats to one or more successors.
export async function ownerSeatRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin)

  app.get('/:userId', async (req, reply) => {
    const { userId } = req.params as { userId: string }
    if (!UUID_RE.test(userId)) return reply.code(404).send({ error: 'Not found' })
    return { data: await listOwnerSeats(userId) }
  })

  app.post('/:userId/replace', async (req, reply) => {
    const { userId } = req.params as { userId: string }
    if (!UUID_RE.test(userId)) return reply.code(404).send({ error: 'Not found' })
    const body = (req.body ?? {}) as {
      ids?: unknown
      all?: unknown
      to?: unknown
      keep?: unknown
    }
    const all = body.all === true
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
      : []
    if (!all && ids.length === 0)
      return reply.code(400).send({ error: 'Pick at least one seat', code: 'NO_SEATS' })
    const to = Array.isArray(body.to)
      ? [...new Set(body.to.map((x) => String(x).toUpperCase()).filter((x) => UUID_RE.test(x)))]
      : []
    if (to.length === 0)
      return reply.code(400).send({ error: 'Pick who takes the seats', code: 'NO_SUCCESSOR' })
    if (to.length > MAX_SUCCESSORS)
      return reply
        .code(400)
        .send({ error: `Pick at most ${MAX_SUCCESSORS} people`, code: 'TOO_MANY_SUCCESSORS' })
    if (to.includes(userId.toUpperCase()))
      return reply
        .code(400)
        .send({ error: 'Pick someone other than the current owner', code: 'SAME_PERSON' })

    const [from, people] = await Promise.all([
      db('nivaro_users').where('id', userId).first('first_name', 'last_name', 'email'),
      db('nivaro_users')
        .whereIn('id', to)
        .select('id', 'status', 'is_redacted', 'account_kind', 'first_name', 'last_name', 'email')
    ])
    if (!from) return reply.code(404).send({ error: 'Person not found' })
    const usable = people.filter(
      (p: any) => p.status === 'active' && !p.is_redacted && !isMachineAccount(p)
    )
    if (usable.length !== to.length)
      return reply.code(422).send({
        error: 'Every new owner must be an active person (not a service account)',
        code: 'SUCCESSOR_NOT_ACTIVE'
      })

    const result = await replaceOwnerSeats({
      userId,
      ids: all ? 'all' : ids,
      to,
      keep: body.keep === true,
      by: req.user?.id ?? null
    })
    if (result.seats > 0)
      await logActivity({
        action: 'owner-seats-replace',
        user: req.user?.id,
        collection: 'nivaro_pipeline_owner_group_users',
        item: userId,
        req,
        comment: `${result.seats} owner seat${result.seats === 1 ? '' : 's'} of ${nameOf(from)} → ${usable.map(nameOf).join(', ')}${body.keep === true ? ` (${nameOf(from)} kept on)` : ''}: ${result.added} added, ${result.already} already held, ${result.removed} removed`
      })
    return { data: result }
  })
}
