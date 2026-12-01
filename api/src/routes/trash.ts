import type { FastifyInstance, FastifyRequest } from 'fastify'
import { whereLikeCi } from '../db/dialect/items-query.js'
import { db } from '../db/index.js'
import { likeContains } from '../lib/filter-like.js'
import { requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { RECORDS_PURGE, RECORDS_RESTORE } from '../services/core-permissions/records-workflow.js'
import { can, getAllowedFields } from '../services/permissions.js'
import { compileAccessGates } from '../services/record-access.js'
import { hasPermission } from '../services/special-permissions.js'
import { restoreTrashRow, type TrashRow } from '../services/trash.js'
import { seesAllRecords } from '../services/user-scopes.js'

/**
 * Trash bin.
 *  GET    /trash              — list (admin: everything; others: own deletions); ?collection= filter
 *  POST   /trash/:id/restore  — re-insert with original id (create permission required)
 *  DELETE /trash/:id          — permanent purge (admin, or owner of the deletion)
 *  GET    /trash/record       — ?collection=&item= the latest deletion of one record
 *
 * Special permissions (records + workflow group): a holder of core.records.purge /
 * core.records.restore may also purge / see and restore OTHER people's deletions, but only in
 * collections where nothing narrows what they read (no row filter, no User Scope reaching it) and
 * their role may delete / create there — a trash snapshot cannot be checked against a filter or a
 * scope, so anything narrower stays their own deletions only. A holder never becomes admin.
 */

type OthersAbility = 'purge' | 'restore'

/** May this person act on OTHER people's trash entries of `collection` (special permission)? */
async function othersTrashOpen(
  req: FastifyRequest,
  collection: string,
  ability: OthersAbility
): Promise<boolean> {
  const user = req.user
  if (!user?.id) return false
  // A key narrowed to collections or actions stays with its own deletions.
  if ((user.api_key_scope_restrictions?.length ?? 0) > 0 || (user.api_key_scopes?.length ?? 0) > 0)
    return false
  if (!(await hasPermission(user, ability === 'purge' ? RECORDS_PURGE : RECORDS_RESTORE, req)))
    return false
  if (!(await can(user, ability === 'purge' ? 'delete' : 'create', collection))) return false
  // Judged as them as if the record were still live: they could have read and changed it.
  if (!(await can(user, 'update', collection))) return false
  const g = await compileAccessGates(user, collection)
  return g.permitted && !g.rowFilter && g.scopes.length === 0 && !g.strict
}

/** The collections whose others' entries this (non-admin) person may see in the trash list. */
async function othersTrashCollections(req: FastifyRequest): Promise<string[]> {
  const user = req.user
  if (!user?.id) return []
  const [purge, restore] = await Promise.all([
    hasPermission(user, RECORDS_PURGE, req),
    hasPermission(user, RECORDS_RESTORE, req)
  ])
  if (!purge && !restore) return []
  const rows = (await db('nivaro_trash').distinct('collection')) as Array<{ collection: string }>
  const out: string[] = []
  for (const c of [...new Set(rows.map((r) => String(r.collection)))]) {
    if (
      (purge && (await othersTrashOpen(req, c, 'purge'))) ||
      (restore && (await othersTrashOpen(req, c, 'restore')))
    )
      out.push(c)
  }
  return out
}

function rowLabel(data: Record<string, unknown>): string {
  return String(
    data.title ?? data.name ?? data.label ?? data.subject ?? `#${String(data.id)}`
  ).slice(0, 120)
}

export async function trashRoutes(app: FastifyInstance) {
  app.get<{
    Querystring: {
      collection?: string
      search?: string
      days?: string
      page?: string
      limit?: string
    }
  }>('/', { preHandler: requireAuth }, async (req, reply) => {
    const page = Math.max(1, Number(req.query.page) || 1)
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))

    // A restricted administrator (User Scope, 2026-11-08) sees only their own
    // deletions, like anyone: a trash snapshot cannot be checked against a scope.
    const fullAdmin = await seesAllRecords(req.isAdmin, req.user)
    const others = fullAdmin ? [] : await othersTrashCollections(req)
    const mineOrOthers = (qb: import('knex').Knex.QueryBuilder) =>
      qb.where((w) => {
        w.where({ deleted_by: req.user!.id })
        if (others.length > 0) w.orWhereIn('collection', others)
      })
    const q = db('nivaro_trash').orderBy('deleted_at', 'desc')
    if (!fullAdmin) mineOrOthers(q)
    if (req.query.collection) q.where({ collection: req.query.collection })
    const days = Number(req.query.days)
    if (Number.isFinite(days) && days > 0) {
      q.where('deleted_at', '>=', new Date(Date.now() - Math.min(3650, days) * 86_400_000))
    }
    const search = String(req.query.search ?? '').trim()
    if (search) {
      // The snapshot is JSON text — a cautious LIKE over it (and the item
      // id) is the honest cheap filter; wildcards escaped so a typed % can't
      // match everything.
      // Case-insensitive on every database (lib/filter-like.ts, db/dialect/items-query.ts).
      const like = likeContains(search)
      if (fullAdmin) {
        q.where((qb) => {
          whereLikeCi(qb, 'data', like)
          whereLikeCi(qb, 'item_id', like, { or: true })
        })
      } else {
        // Their own deletions: the whole snapshot. Someone else's (special permission): the
        // record id only, so a search never probes the values of fields they may not read.
        q.where((qb) => {
          qb.where((mine) => {
            mine.where({ deleted_by: req.user!.id }).where((w) => {
              whereLikeCi(w, 'data', like)
              whereLikeCi(w, 'item_id', like, { or: true })
            })
          })
          if (others.length > 0)
            qb.orWhere((o) => {
              o.whereIn('collection', others).whereNot({ deleted_by: req.user!.id })
              whereLikeCi(o, 'item_id', like)
            })
        })
      }
    }

    const countQ = q.clone().clearOrder().count<{ c: number }[]>('id as c')
    const rows = (await q.offset((page - 1) * limit).limit(limit)) as TrashRow[]
    const total = Number((await countQ)[0]?.c ?? 0)

    const userIds = [...new Set(rows.map((r) => r.deleted_by).filter(Boolean))] as string[]
    const users = userIds.length
      ? ((await db('nivaro_users')
          .whereIn('id', userIds)
          .select('id', 'first_name', 'last_name')) as Array<{
          id: string
          first_name: string | null
          last_name: string | null
        }>)
      : []
    const nameById = new Map(
      users.map((u) => [u.id, `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim()])
    )

    // Full dropdown option list for the viewer's scope — the page can't
    // derive it from the current (filtered) page of rows. NOTE: never
    // .distinct(col).pluck(col) on mssql — nested-array trap.
    const colQ = db('nivaro_trash').distinct('collection')
    if (!fullAdmin) mineOrOthers(colQ)
    const colRows = (await colQ) as Array<{ collection: string }>
    const collections = [...new Set(colRows.map((r) => String(r.collection)))].sort()

    // Someone else's deletion (special permission) is labelled from fields this person may read.
    const readable = new Map<string, Set<string> | '*'>()
    if (!fullAdmin) {
      for (const c of new Set(
        rows.filter((r) => r.deleted_by !== req.user!.id).map((r) => String(r.collection))
      )) {
        const list = (await getAllowedFields(req.user!, 'read', c).catch(() => [])) as string[]
        readable.set(c, list.includes('*') ? '*' : new Set(list))
      }
    }

    return reply.send({
      collections,
      data: rows.map((r) => {
        let data: Record<string, unknown> = {}
        try {
          data = JSON.parse(r.data) as Record<string, unknown>
        } catch {
          /* unreadable snapshot — label falls back to item_id */
        }
        const may = readable.get(String(r.collection))
        if (!fullAdmin && r.deleted_by !== req.user!.id && may !== '*')
          data = Object.fromEntries(Object.entries(data).filter(([k]) => may?.has(k)))
        return {
          id: r.id,
          collection: r.collection,
          item_id: r.item_id,
          label: rowLabel({ ...data, id: r.item_id }),
          deleted_by: r.deleted_by,
          deleted_by_name: r.deleted_by ? (nameById.get(r.deleted_by) ?? null) : null,
          deleted_at: r.deleted_at
        }
      }),
      total,
      page,
      limit
    })
  })

  // #1871: an open record deleted by someone else says who and when, and
  // offers Restore only to people the restore route would let through. The
  // trash snapshot cannot be checked against the viewer's row filter or User
  // Scopes, so a deletion is only described to an unrestricted administrator
  // or to the person who made it; everyone else gets `null` — the same
  // answer as "not deleted", so the route never confirms a hidden id exists.
  app.get<{ Querystring: { collection?: string; item?: string } }>(
    '/record',
    { preHandler: requireAuth },
    async (req, reply) => {
      const collection = String(req.query.collection ?? '')
      const item = String(req.query.item ?? '')
      if (!collection || !item)
        return reply.code(400).send({ error: 'collection and item are required' })
      const user = req.user!
      if (!(await can(user, 'read', collection))) return reply.send({ data: null })
      const restricted =
        (user.api_key_scope_restrictions?.length ?? 0) > 0 || (user.api_key_scopes?.length ?? 0) > 0
      const fullAdmin = !restricted && (await seesAllRecords(req.isAdmin, user))
      const q = db('nivaro_trash')
        .where({ collection, item_id: item })
        .orderBy('deleted_at', 'desc')
      if (!fullAdmin && !(await othersTrashOpen(req, collection, 'restore')))
        q.where({ deleted_by: user.id })
      const row = (await q.first('id', 'deleted_by', 'deleted_at')) as
        | Pick<TrashRow, 'id' | 'deleted_by' | 'deleted_at'>
        | undefined
      if (!row) return reply.send({ data: null })
      const by = row.deleted_by
        ? ((await db('nivaro_users')
            .where({ id: row.deleted_by })
            .first('first_name', 'last_name', 'email')) as
            | { first_name: string | null; last_name: string | null; email: string | null }
            | undefined)
        : undefined
      const canRestore = await can(user, 'create', collection)
      return reply.send({
        data: {
          deleted_at: row.deleted_at,
          deleted_by_name: by
            ? `${by.first_name ?? ''} ${by.last_name ?? ''}`.trim() || by.email || null
            : null,
          can_restore: canRestore,
          trash_id: canRestore ? row.id : null
        }
      })
    }
  )

  // Bulk restore (#668): up to 100 entries, each through the SAME single-row
  // restore service (permissions, id-occupied 409s, IDENTITY_INSERT all
  // apply); per-id result list, never all-or-nothing.
  app.post<{ Body: { ids?: unknown } }>(
    '/bulk-restore',
    { preHandler: requireAuth },
    async (req, reply) => {
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : []
      const ids = [...new Set(raw.map(Number).filter((n) => Number.isFinite(n)))]
      if (ids.length === 0) return reply.code(400).send({ error: 'ids is required' })
      if (ids.length > 100) {
        return reply.code(400).send({ error: 'Up to 100 entries per bulk restore' })
      }

      const fullAdmin = await seesAllRecords(req.isAdmin, req.user)
      const results: Array<{
        id: number
        ok: boolean
        collection?: string
        item_id?: string
        label?: string
        error?: string
      }> = []
      for (const trashId of ids) {
        const row = (await db('nivaro_trash').where({ id: trashId }).first()) as
          | TrashRow
          | undefined
        if (!row) {
          results.push({ id: trashId, ok: false, error: 'Trash entry not found' })
          continue
        }
        if (
          !fullAdmin &&
          row.deleted_by !== req.user!.id &&
          !(await othersTrashOpen(req, row.collection, 'restore'))
        ) {
          results.push({ id: trashId, ok: false, error: 'Forbidden' })
          continue
        }
        try {
          const result = await restoreTrashRow(req.user!, trashId, req)
          results.push({
            id: trashId,
            ok: true,
            collection: row.collection,
            item_id: result.item_id
          })
        } catch (err) {
          results.push({
            id: trashId,
            ok: false,
            collection: row.collection,
            item_id: row.item_id,
            error: err instanceof Error ? err.message : 'Restore failed'
          })
        }
      }

      const restored = results.filter((r) => r.ok).length
      await logActivity({
        action: 'trash-bulk-restore',
        user: req.user!.id,
        req,
        comment: `${restored} restored, ${results.length - restored} failed (${results.length} attempted)`
      })
      return reply.send({
        data: { results, restored, failed: results.length - restored }
      })
    }
  )

  app.post<{ Params: { id: string } }>(
    '/:id/restore',
    { preHandler: requireAuth },
    async (req, reply) => {
      const trashId = Number(req.params.id)
      const row = (await db('nivaro_trash').where({ id: trashId }).first()) as TrashRow | undefined
      if (!row) return reply.code(404).send({ error: 'Trash entry not found' })
      if (
        row.deleted_by !== req.user!.id &&
        !(await seesAllRecords(req.isAdmin, req.user)) &&
        !(await othersTrashOpen(req, row.collection, 'restore'))
      ) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      try {
        // The restore writes its own `restore` activity row + revision (#837).
        const result = await restoreTrashRow(req.user!, trashId, req)
        return reply.send({ data: { restored: true, collection: row.collection, ...result } })
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 500
        return reply
          .code(status)
          .send({ error: err instanceof Error ? err.message : 'Restore failed' })
      }
    }
  )

  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requireAuth },
    async (req, reply) => {
      const trashId = Number(req.params.id)
      const row = (await db('nivaro_trash').where({ id: trashId }).first()) as TrashRow | undefined
      if (!row) return reply.code(404).send({ error: 'Trash entry not found' })
      if (
        row.deleted_by !== req.user!.id &&
        !(await seesAllRecords(req.isAdmin, req.user)) &&
        !(await othersTrashOpen(req, row.collection, 'purge'))
      ) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      const hold = await db('nivaro_legal_holds')
        .where({ collection: row.collection, item_id: String(row.item_id) })
        .whereNull('released_at')
        .first('id', 'reason')
      if (hold) {
        return reply.code(423).send({
          error: `This record is under legal hold (${String(hold.reason).slice(0, 200)}) — release the hold before purging.`
        })
      }
      await db('nivaro_trash').where({ id: trashId }).del()
      // Permanent purge — the last chance to recover this row is gone, so the
      // audit entry records what was destroyed.
      await logActivity({
        action: 'trash-purge',
        collection: row.collection,
        item: String(row.item_id),
        user: req.user!.id,
        req,
        comment: `purged trash entry ${trashId}`
      })
      return reply.send({ data: { purged: true } })
    }
  )
}
