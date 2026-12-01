import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdminOrPermission } from '../middleware/authenticate.js'
import { guardFieldFilter } from '../services/activity-field-guard.js'
import {
  activitySourceOf,
  normalizeActivityFilters,
  VIEW_AS_MOVE_ACTION
} from '../services/activity-filters.js'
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
import { forNonAdmin, pageRows } from './activity.js'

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
/** Only administrators may tell a View-as write apart (filter or facet). */
function viewAsFilterRefusal(isAdmin: boolean, filters: { actor_kinds?: string[] }) {
  if (isAdmin || !filters.actor_kinds?.includes('view_as')) return null
  return { error: 'Filtering by View-as is for administrators', code: 'FILTER_NOT_ALLOWED' }
}

/** A page as a holder of "Read the full activity log" reads it (see readAll below). */
async function holderRows(
  user: User,
  rows: Array<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  const shown = await forNonAdmin(user, rows)
  const allowed = new Map<string, string[] | null>()
  for (const c of new Set(rows.map((r) => String(r.collection ?? '')))) {
    if (c) allowed.set(c, await getAllowedFields(user, 'read', c).catch(() => []))
  }
  return shown.map((r) => {
    const fields = allowed.get(String(r.collection ?? ''))
    if (fields === null || !Array.isArray(r.fields_changed)) return r
    const ok = new Set(fields ?? [])
    if (ok.has('*')) return r
    return { ...r, fields_changed: (r.fields_changed as string[]).filter((f) => ok.has(f)) }
  })
}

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
    const guard = await guardFieldFilter(req.user as User, !!req.isAdmin, query.filters, 'refuse')
    if (guard.refusal)
      return reply
        .code(guard.refusal.status)
        .send({ error: guard.refusal.error, code: guard.refusal.code })
    const viewAs = viewAsFilterRefusal(!!req.isAdmin, query.filters)
    if (viewAs) return reply.code(403).send(viewAs)
    try {
      const page = await withReadGate(req.user?.id, () => readTablePage(query), {
        label: 'activity-table'
      })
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
        data: req.isAdmin ? data : await holderRows(req.user as User, data),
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
    const guard = await guardFieldFilter(req.user as User, !!req.isAdmin, parsed.filters, 'refuse')
    if (guard.refusal)
      return reply
        .code(guard.refusal.status)
        .send({ error: guard.refusal.error, code: guard.refusal.code })
    const viewAs = viewAsFilterRefusal(!!req.isAdmin, parsed.filters)
    if (viewAs) return reply.code(403).send(viewAs)
    const data = await withReadGate(req.user?.id, () => readFacets(parsed.filters), {
      label: 'activity-facets'
    })
    // A holder: no View-as bucket (only administrators see that an admin viewed as someone).
    if (!req.isAdmin)
      data.facets.actor_kind = data.facets.actor_kind.filter((v) => v.value !== 'view_as')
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
    const entry = hidden(rows[0])
      ? undefined
      : asAdmin
        ? rows[0]
        : (await holderRows(req.user as User, rows))[0]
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
    const relatedPage = (await pageRows([...new Set(ids)])).filter((r) => !hidden(r))
    const relatedRows = new Map(
      (asAdmin ? relatedPage : await holderRows(req.user as User, relatedPage)).map((r) => [
        Number(r.id),
        r
      ])
    )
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
      person = {
        id: String(entry.user),
        name: personLabel(who, { revealDeletedName: true }),
        kind: who.kind,
        email: who.kind === 'redacted' ? null : (u?.email ?? null),
        status: u?.status ?? null,
        role: u?.role ?? null
      }
    }
    return reply.send({
      data: {
        entry: {
          ...entry,
          user_agent: asAdmin ? (ua?.user_agent ?? null) : null,
          source: activitySourceOf(entry),
          fields_changed: fields.get(n) ?? [],
          request: requests.get(n) ?? null
        },
        changes: revision ? fieldChanges(revision.delta, revision.previous_data, allowed) : [],
        revision: revision ? { id: revision.id, previous_id: revision.previous_id } : null,
        snapshot: revision ? readableSnapshot(revision.data, allowed) : null,
        person,
        related: related
          ? {
              same_request: pick(related.sameRequest),
              same_group: { count: related.sameGroup.count, rows: pick(related.sameGroup.ids) },
              before: related.before ? (relatedRows.get(related.before) ?? null) : null,
              after: related.after ? (relatedRows.get(related.after) ?? null) : null,
              on_record: related.onRecord
            }
          : null
      }
    })
  })
}
