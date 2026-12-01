import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdminOrPermission } from '../middleware/authenticate.js'
import {
  activitySourceOf,
  normalizeActivityFilters,
  VIEW_AS_MOVE_ACTION
} from '../services/activity-filters.js'
import {
  activityFilterRefusal,
  foldViewAsBucket,
  holderActivityRows,
  holderActivityScope,
  readableFieldNames
} from '../services/activity-holder-gate.js'
import {
  changedFieldsFor,
  fieldChanges,
  parseTableQuery,
  readableSnapshot,
  readFacets,
  readTablePage,
  relatedIds,
  requestsFor,
  revisionFor
} from '../services/activity-table.js'
import { ACTIVITY_READ_ALL } from '../services/core-permissions/admin-abilities.js'
import { getAllowedFields } from '../services/permissions.js'
import { withReadGate } from '../services/read-gate.js'
import { isStatementTimeout } from '../services/request-trace.js'
import type { User } from '../types.js'
import { pageRows } from './activity.js'

/**
 * The Activity log's Table view (administrators — the same audience as GET /api/activity):
 *
 *   GET /activity/table?<filters>&sort=&limit=&offset=&fold=&group_key=
 *        one row per entry (bursts folded to their newest entry unless fold=0), each with its
 *        changed field names, actor kind, source and the request that wrote it.
 *        → {data, total, has_more, limit, offset, sort, window_from?}
 *   GET /activity/table/facets?<filters>
 *        counts per action / collection / person / actor kind / source, each over the OTHER
 *        filters. → {data: {facets, from, defaulted}}
 *   GET /activity/:id/detail
 *        one entry to the last leaf: every field change old → new, the record snapshot, the
 *        request, the person, and the related entries (same request, same burst, the record's
 *        entry before and after).
 *
 * The filters are GET /api/activity's (services/activity-filters.ts) — saved views, the
 * natural-language search and the audit CSV speak the same shape. Reads go through the read
 * gate; a statement timeout is "too broad right now" (503 ACTIVITY_BUSY), never a 500.
 */
export async function activityTableRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authenticate)
  // Administrators, and holders of "Read the full activity log" (special permission). A holder
  // reads every entry, but as a non-administrator: no IP / user agent, no administrator behind
  // a View-as (and no View-as filter or facet that would tell), field names and values only
  // where their role may read the field.
  const readAll = requireAdminOrPermission(ACTIVITY_READ_ALL)

  app.get('/table', { preHandler: readAll }, async (req, reply) => {
    const raw = req.query as Record<string, unknown>
    const { query, errors } = parseTableQuery(raw)
    if (errors.length) return reply.code(400).send({ error: errors.join('; ') })
    const refusal = await activityFilterRefusal(req.user as User, !!req.isAdmin, query.filters)
    if (refusal)
      return reply.code(refusal.status).send({ error: refusal.error, code: refusal.code })
    try {
      // A holder: their reach is one more condition on the page, the count and the bursts.
      const restrict = req.isAdmin
        ? undefined
        : await holderActivityScope(req.user as User, query.filters, { cacheOn: req })
      const page = await withReadGate(
        req.user?.id,
        () => readTablePage(query, new Date(), restrict),
        {
          label: 'activity-table'
        }
      )
      const [rows, fields, requests] = await Promise.all([
        pageRows(page.ids),
        changedFieldsFor(page.ids),
        requestsFor(page.ids)
      ])
      const data = rows.map((r) => {
        const id = Number(r.id)
        const gk = r.group_key ? String(r.group_key) : null
        return {
          ...r,
          source: activitySourceOf(r),
          fields_changed: fields.get(id) ?? [],
          group_count: gk ? (page.groupCounts.get(gk) ?? null) : null,
          request: requests.get(id) ?? null
        }
      })
      return reply.send({
        data: req.isAdmin ? data : await holderActivityRows(req.user as User, data),
        total: page.total,
        has_more: page.hasMore,
        limit: query.limit,
        offset: query.offset,
        sort: `${query.sort.dir === 'desc' ? '-' : ''}${query.sort.key}`,
        ...(page.defaultedFrom ? { window_from: page.defaultedFrom.toISOString() } : {})
      })
    } catch (err) {
      if (!isStatementTimeout(err)) throw err
      req.log.warn({ err }, 'activity table: statement timed out')
      return reply.code(503).send({
        error: 'The activity log took too long to read with these filters.',
        hint: 'Add a date range, a person or a collection to narrow it, then try again.',
        code: 'ACTIVITY_BUSY'
      })
    }
  })

  app.get('/table/facets', { preHandler: readAll }, async (req, reply) => {
    const parsed = normalizeActivityFilters(req.query)
    if (parsed.errors.length) return reply.code(400).send({ error: parsed.errors.join('; ') })
    const refusal = await activityFilterRefusal(req.user as User, !!req.isAdmin, parsed.filters)
    if (refusal)
      return reply.code(refusal.status).send({ error: refusal.error, code: refusal.code })
    const restrict = req.isAdmin
      ? undefined
      : await holderActivityScope(req.user as User, parsed.filters, { cacheOn: req })
    const data = await withReadGate(
      req.user?.id,
      () => readFacets(parsed.filters, new Date(), restrict),
      { label: 'activity-facets' }
    )
    // A holder: a View-as write reads as the person's own (only administrators see that an
    // admin viewed as someone), so its count joins the person bucket — the buckets still add up
    // to the total.
    if (!req.isAdmin) data.facets.actor_kind = foldViewAsBucket(data.facets.actor_kind)
    return reply.send({ data })
  })

  app.get('/:id/detail', { preHandler: readAll }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!/^[0-9]{1,15}$/.test(id)) return reply.code(404).send({ error: 'Not found' })
    const n = Number(id)
    const [rows, ua] = await Promise.all([
      pageRows([n]),
      db('nivaro_activity').where('id', n).first('user_agent') as Promise<
        { user_agent?: string | null } | undefined
      >
    ])
    const asAdmin = !!req.isAdmin
    // A View-as move's attribution row names the administrator: administrators only.
    const hidden = (r: Record<string, unknown> | undefined) =>
      !asAdmin && !!r && r.action === VIEW_AS_MOVE_ACTION
    // A holder reaches an entry only inside their reach (holderActivityScope).
    // Built for the entry's own collection only (its related rows elsewhere show when they are
    // the holder's own).
    const own = rows[0]?.collection ? [String(rows[0].collection)] : []
    const reach = asAdmin
      ? null
      : await holderActivityScope(req.user as User, {}, { cacheOn: req, only: own })
    const inReach = async (list: number[]): Promise<Set<number>> => {
      if (!reach || list.length === 0) return new Set(list)
      const q = db('nivaro_activity as a').whereIn('a.id', list).select('a.id')
      reach(q)
      return new Set(((await q) as Array<{ id: unknown }>).map((r) => Number(r.id)))
    }
    const entry =
      hidden(rows[0]) || !rows[0] || !(await inReach([n])).has(n)
        ? undefined
        : asAdmin
          ? rows[0]
          : (await holderActivityRows(req.user as User, rows))[0]
    if (!entry) return reply.code(404).send({ error: 'Not found' })
    const collection = entry.collection ? String(entry.collection) : null
    const item = entry.item != null ? String(entry.item) : null
    const [revision, related, requests, fields] = await Promise.all([
      revisionFor(n, collection, item).catch(() => null),
      relatedIds({
        id: n,
        collection,
        item,
        group_key: entry.group_key ? String(entry.group_key) : null
      }).catch(() => null),
      requestsFor([n]),
      changedFieldsFor([n])
    ])
    // Administrators read every field (the route is theirs); a holder of "Read the full activity
    // log" only the fields their role may read. Secrets are withheld regardless.
    const allowed: string[] | null = asAdmin
      ? null
      : collection
        ? await getAllowedFields(req.user as User, 'read', collection).catch(() => [])
        : []
    const ids = related
      ? [
          ...related.sameRequest,
          ...related.sameGroup.ids,
          ...(related.before ? [related.before] : []),
          ...(related.after ? [related.after] : [])
        ]
      : []
    const reachable = await inReach([...new Set(ids)])
    const relatedPage = (await pageRows([...reachable])).filter((r) => !hidden(r))
    const relatedRows = new Map(
      (asAdmin ? relatedPage : await holderActivityRows(req.user as User, relatedPage)).map((r) => [
        Number(r.id),
        r
      ])
    )
    // A holder: the burst's size counts only the rows inside their reach.
    const groupCountInReach = async (whole: number): Promise<number> => {
      if (!reach || !entry.group_key) return whole
      const q = db('nivaro_activity as a').where('a.group_key', String(entry.group_key))
      reach(q)
      const row = (await q.count({ n: '*' }).first()) as { n?: number | string } | undefined
      return Number(row?.n ?? 0)
    }
    const pick = (list: number[]) =>
      list.map((x) => relatedRows.get(x)).filter((r): r is Record<string, unknown> => !!r)
    let person: Record<string, unknown> | null = null
    if (entry.user) {
      const u = (await db('nivaro_users as u')
        .leftJoin('nivaro_roles as r', 'r.id', 'u.role')
        .where('u.id', String(entry.user))
        .first('u.id', 'u.first_name', 'u.last_name', 'u.email', 'u.status', 'r.name as role')) as
        | Record<string, unknown>
        | undefined
      // The words: a name, or what the account is (deleted, redacted, placeholder, service).
      const { resolvePeople, personLabel } = await import('../services/person-names.js')
      const who = (await resolvePeople([String(entry.user)])).get(
        String(entry.user).toUpperCase()
      ) ?? { id: String(entry.user), name: null, kind: 'deleted' as const }
      person = asAdmin
        ? {
            id: String(entry.user),
            name: personLabel(who, { revealDeletedName: true }),
            kind: who.kind,
            email: who.kind === 'redacted' ? null : (u?.email ?? null),
            status: u?.status ?? null,
            role: u?.role ?? null
          }
        : // A holder: the name only.
          { id: String(entry.user), name: personLabel(who, { revealDeletedName: true }) }
    }
    return reply.send({
      data: {
        entry: {
          ...entry,
          user_agent: asAdmin ? (ua?.user_agent ?? null) : null,
          source: activitySourceOf(entry),
          fields_changed: readableFieldNames(fields.get(n) ?? [], allowed),
          request: requests.get(n) ?? null
        },
        changes: revision ? fieldChanges(revision.delta, revision.previous_data, allowed) : [],
        revision: revision ? { id: revision.id, previous_id: revision.previous_id } : null,
        snapshot: revision ? readableSnapshot(revision.data, allowed) : null,
        person,
        related: related
          ? {
              same_request: pick(related.sameRequest),
              same_group: {
                count: await groupCountInReach(related.sameGroup.count),
                rows: pick(related.sameGroup.ids)
              },
              before: related.before ? (relatedRows.get(related.before) ?? null) : null,
              after: related.after ? (relatedRows.get(related.after) ?? null) : null,
              on_record: asAdmin ? related.onRecord : null
            }
          : null
      }
    })
  })
}
