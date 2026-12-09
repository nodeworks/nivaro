import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { adminRefusal, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { PEOPLE_HANDOFF_INACTIVE } from '../services/core-permissions/integrations-people-ops.js'
import { holderMayUseSource, holderScan, holderVisible } from '../services/inactive-links-holder.js'
import { loadOffloadReport, parseOffloadSort } from '../services/inactive-people-offload.js'
import {
  actOnPlatformEntries,
  discoverLinkSources,
  listInactiveUserRecords,
  listPlatformEntries,
  reassignInactiveUserRecords,
  scanInactiveUserLinks
} from '../services/inactive-user-links.js'
import { deleteOne, updateOne } from '../services/items.js'

// Data Integrity → People: accounts that can no longer act (suspended,
// redacted, anonymised, placeholders) and the live work that still names them.
export async function inactiveUserLinkRoutes(app: FastifyInstance) {
  // Administrators; holders of core.people.handoff_inactive (not administrators) see the scan and
  // hand on RECORDS only — each write goes through the items service as them, and the records
  // list shows only records they can see. Seats, teams, owner rows and tasks ('builtin:'
  // sources), removing and the offload report stay administrators'.
  app.addHook('preHandler', requireAdminOrPermission(PEOPLE_HANDOFF_INACTIVE))
  const BUILTIN_REFUSED = {
    error: 'Only an administrator can hand on seats, teams, owner rows and tasks',
    code: 'ADMIN_ONLY'
  }

  const SOURCE_REFUSED = {
    error: 'You cannot see or change the records this link is on',
    code: 'FORBIDDEN_SOURCE'
  }

  app.get('/', async (req) => {
    const q = req.query as { fresh?: string }
    const scan = await scanInactiveUserLinks({ fresh: q.fresh === '1' })
    if (req.isAdmin) return { data: scan }
    // A holder: only sources they may read, counted over the records they can see.
    return {
      data: await holderScan(req.user!, scan, (userId, key) =>
        listInactiveUserRecords(userId, key, 500)
      )
    }
  })

  // "People to offload" (dashboard widget + Overview section): suspended/redacted people who
  // still hold work, most first (or ?sort=suspended_desc|suspended_asc: by when they were
  // suspended, undated last), with counts per kind. Admin only (the hook above).
  app.get('/offload', async (req, reply) => {
    const refused = adminRefusal(req)
    if (refused) return reply.code(403).send(refused)
    const q = req.query as { fresh?: string; sort?: string }
    return {
      data: await loadOffloadReport({ fresh: q.fresh === '1', sort: parseOffloadSort(q.sort) })
    }
  })

  app.get('/:userId/records', async (req, reply) => {
    const { userId } = req.params as { userId: string }
    const q = req.query as { source?: string; limit?: string }
    if (!q.source) return reply.code(400).send({ error: 'source is required' })
    if (!req.isAdmin && q.source.startsWith('builtin:'))
      return reply.code(403).send(BUILTIN_REFUSED)
    const data = await listInactiveUserRecords(userId, q.source, Number(q.limit) || 100)
    if (!data) return reply.code(404).send({ error: 'Unknown source' })
    if (!req.isAdmin) {
      // Only a source this holder may read, and only the records they can see (User Scopes,
      // row filters), judged as them.
      if (!(await holderMayUseSource(req.user!, data.source, 'read')))
        return reply.code(403).send(SOURCE_REFUSED)
      const seen = await holderVisible(
        req.user!,
        data.source.collection,
        data.records.map((r) => String(r.id))
      )
      return {
        data: {
          ...data,
          records: data.records.filter((r) => seen.has(String(r.id).toUpperCase())),
          entries: null
        }
      }
    }
    // Seats, team places, manual owners and tasks are described row by row.
    const entries = q.source.startsWith('builtin:')
      ? await listPlatformEntries(userId, q.source)
      : null
    return { data: { ...data, entries } }
  })

  app.post('/:userId/reassign', async (req, reply) => {
    const { userId } = req.params as { userId: string }
    const body = (req.body ?? {}) as { source?: string; to?: string; ids?: string[] }
    if (!body.source || !body.to)
      return reply.code(400).send({ error: 'source and to are required' })
    if (String(body.to).toLowerCase() === userId.toLowerCase())
      return reply.code(400).send({ error: 'Pick someone else' })
    if (!req.isAdmin && body.source.startsWith('builtin:'))
      return reply.code(403).send(BUILTIN_REFUSED)
    if (!req.isAdmin) {
      // The source must be one the holder may change; each record is then written as them
      // (updateOne / deleteOne below judge scopes, row filters and edit locks).
      const source = (await discoverLinkSources()).find((x) => x.key === body.source)
      if (!source)
        return reply.code(422).send({ error: 'This link cannot be reassigned from here' })
      if (!(await holderMayUseSource(req.user!, source, 'update')))
        return reply.code(403).send(SOURCE_REFUSED)
    }
    const [from, to] = await Promise.all([
      db('nivaro_users').where('id', userId).first('first_name', 'last_name', 'email'),
      db('nivaro_users')
        .where('id', body.to)
        .first('id', 'status', 'is_redacted', 'first_name', 'last_name')
    ])
    if (!to || to.status !== 'active' || to.is_redacted)
      return reply.code(422).send({ error: 'The successor must be an active account' })
    const fromName =
      [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.email || userId
    const user = req.user!
    if (body.source.startsWith('builtin:')) {
      const acted = await actOnPlatformEntries({
        userId,
        sourceKey: body.source,
        action: 'replace',
        to: body.to,
        ids: body.ids
      })
      if (!acted)
        return reply.code(422).send({ error: 'This assignment cannot be handed on from here' })
      await logActivity({
        action: 'inactive-user-reassign',
        user: user.id,
        collection: acted.table,
        item: userId,
        comment: `${body.source} from ${fromName}: ${acted.moved} moved, ${acted.removed} already held, ${acted.failed.length} failed → ${[to.first_name, to.last_name].filter(Boolean).join(' ')}`
      })
      return { data: acted }
    }
    const result = await reassignInactiveUserRecords(
      {
        userId,
        sourceKey: body.source,
        to: body.to,
        ids: body.ids,
        reason: `Reassigned from ${fromName} (account no longer active)`
      },
      {
        update: (collection, id, data) => updateOne(user, collection, id, data, req),
        remove: (collection, id) => deleteOne(user, collection, id, req)
      }
    )
    if (!result) return reply.code(422).send({ error: 'This link cannot be reassigned from here' })
    await logActivity({
      action: 'inactive-user-reassign',
      user: user.id,
      collection: result.source.collection,
      item: userId,
      comment: `${result.source.label}: ${result.moved} moved, ${result.removed} duplicate links removed, ${result.failed.length} failed → ${[to.first_name, to.last_name].filter(Boolean).join(' ')}`
    })
    if (req.isAdmin) return { data: result }
    // A holder hears only about records they can see: a refusal on a hidden record names nothing.
    const seen = await holderVisible(
      user,
      result.source.collection,
      result.failed.map((f) => String(f.id))
    )
    const failed = result.failed.filter((f) => seen.has(String(f.id).toUpperCase()))
    return { data: { ...result, failed } }
  })

  // Take the account OFF a seat, team, or manual owner row without a successor.
  app.post('/:userId/remove', async (req, reply) => {
    const refused = adminRefusal(req)
    if (refused) return reply.code(403).send(refused)
    const { userId } = req.params as { userId: string }
    const body = (req.body ?? {}) as { source?: string; ids?: string[] }
    if (!body.source?.startsWith('builtin:'))
      return reply
        .code(400)
        .send({ error: 'Only seats, team places and manual owner rows can be removed here' })
    if (!body.ids?.length) return reply.code(400).send({ error: 'ids are required' })
    const acted = await actOnPlatformEntries({
      userId,
      sourceKey: body.source,
      action: 'remove',
      ids: body.ids
    })
    if (!acted)
      return reply.code(422).send({ error: 'This assignment cannot be removed from here' })
    await logActivity({
      action: 'inactive-user-remove',
      user: req.user!.id,
      collection: acted.table,
      item: userId,
      comment: `${body.source}: ${acted.removed} removed, ${acted.failed.length} failed`
    })
    return { data: acted }
  })
}
