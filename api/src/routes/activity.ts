import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isMssql } from '../db/dialect.js'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { authenticate, requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import {
  cachedFeedScope,
  FEED_IDS_PER_SOURCE,
  narrowToTypes,
  parseFeedBody,
  resolveFeedScope
} from '../services/activity-feed.js'
import { feedPageIdsSql } from '../services/activity-feed-ids.js'
import { guardFieldFilter } from '../services/activity-field-guard.js'
import {
  activityListSource,
  activityWindow,
  applyActivityFilters,
  hasActivityFilter,
  normalizeActivityFilters
} from '../services/activity-filters.js'
import {
  activityLabelsFor,
  approvalsForRows,
  enrichActivityRow,
  type LabelsRequest,
  optionalActivityColumns
} from '../services/activity-readable.js'
import { markConfigRead } from '../services/config-live.js'
import { whereInList } from '../services/db-batch.js'
import { agentBadgesForActivity } from '../services/mcp-attribution.js'
import {
  agentBadgeLabel,
  agentDisplayName,
  cleanBadge,
  readMcpSettings
} from '../services/mcp-calls.js'
import { myRecordSet, whereInRecordSet } from '../services/overview/my-records.js'
import { getAllowedFields } from '../services/permissions.js'
import { withReadGate } from '../services/read-gate.js'
import { isStatementTimeout } from '../services/request-trace.js'
import { recordVisibleTo } from '../services/revision-access.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { hideViewAsActor } from '../services/view-as-attribution.js'
import type { User } from '../types.js'
import { registerActivityUndoRoutes } from './activity-undo.js'

const countOf = (rows: unknown[]) => Number((rows[0] as { count?: string | number })?.count ?? 0)

/**
 * The unfiltered total. COUNT(*) over nivaro_activity scans every row — 12.7M on EFP staging,
 * part of the 8–10 s the dashboard's Recent activity took (2026-10-24) — so on SQL Server it
 * comes from the partition row counts instead (the same figure, without reading the table).
 */
async function wholeTableCount(fallback: PromiseLike<unknown[]>): Promise<number> {
  if (isMssql(db)) {
    try {
      const rows = rawRows<{ n: string | number | null }>(
        await db.raw(
          `SELECT SUM(row_count) AS n FROM sys.dm_db_partition_stats
           WHERE object_id = OBJECT_ID('nivaro_activity') AND index_id IN (0, 1)`
        )
      )
      const n = Number(rows[0]?.n)
      if (Number.isFinite(n)) return n
    } catch {
      // No VIEW DATABASE STATE: count the rows instead.
    }
  }
  return countOf(await fallback)
}

/**
 * The select for listed rows: the base columns, the user, and (column-probed) the readable
 * trail's inputs — origin, chain step, credential, MCP connection, burst, actor — plus the
 * API key's name and an update's revision delta, both joined (no extra round trip).
 */
async function readableSelect(q: ReturnType<typeof db>) {
  const cols = await optionalActivityColumns()
  q.leftJoin('nivaro_users as u', 'a.user', 'u.id')
    .leftJoin('nivaro_revisions as r', function () {
      this.on('r.activity', '=', 'a.id').andOnVal('a.action', '=', 'update')
    })
    .select(
      'a.id',
      'a.action',
      'a.user',
      'a.timestamp',
      'a.ip',
      'a.collection',
      'a.item',
      'a.comment',
      ...[...cols].map((c) => `a.${c}`),
      'u.first_name',
      'u.last_name',
      'u.email as user_email',
      'r.delta'
    )
  if (cols.has('api_key_id'))
    q.leftJoin('nivaro_api_keys as k', 'a.api_key_id', 'k.id').select('k.name as api_key_name')
  return { q, hasVia: cols.has('via_app') }
}

/** Rows -> what the page shows: changes, actor, why (one approvals read), agent badge. */
async function enrichRows(rows: Array<Record<string, unknown>>, hasVia: boolean) {
  // A revision per activity row is the rule; a duplicate join row is dropped.
  const seen = new Set<string>()
  const unique = rows.filter((r) => {
    const k = String(r.id)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  const [approvals, settings] = await Promise.all([
    approvalsForRows(unique as never).catch(() => new Map()),
    hasVia ? readMcpSettings().catch(() => null) : Promise.resolve(null)
  ])
  const badge = settings
    ? (via: string | null, conn?: string | null) => agentBadgeLabel(via, settings, conn)
    : undefined
  // The name stored at write time wins; the connection's current name only fills a row that
  // stored none (a rename never relabels history).
  const agentName = settings
    ? (conn: string, stored: string | null) =>
        (stored ? cleanBadge(stored) : '') || agentDisplayName(conn, null, settings)
    : undefined
  return unique.map((r) =>
    enrichActivityRow(r as never, {
      badge,
      agentName,
      approval: approvals.get(String(r.id)) ?? null
    })
  )
}

/** The listed rows with their user, in the order of `ids` (also the Audit report's CSV). */
export async function pageRows(ids: number[]): Promise<Array<Record<string, unknown>>> {
  return pageRowsImpl(ids)
}

/** Same as pageRows; the Overview's config changes import it by this name. */
export const activityPageRows = pageRows

async function pageRowsImpl(ids: number[]): Promise<Array<Record<string, unknown>>> {
  if (ids.length === 0) return []
  const { q, hasVia } = await readableSelect(db('nivaro_activity as a'))
  const rows = (await q.whereIn('a.id', ids)) as Array<Record<string, unknown>>
  const enriched = (await enrichRows(rows, hasVia)) as Array<Record<string, unknown>>
  // #3213: rows an agent wrote through MCP carry its badge ("via Claude") — before migration
  // 512 there is no via_app column, and the badge reader finds nothing either.
  if (!hasVia) {
    const badges = await agentBadgesForActivity(ids).catch(() => new Map<number, string>())
    for (const r of enriched) r.via_agent = badges.get(Number(r.id)) ?? null
  }
  const byId = new Map<number, Record<string, unknown>>(
    enriched.map((r) => [Number(r.id), { ...r, via_agent: r.via_agent ?? null }])
  )
  return ids.map((id) => byId.get(Number(id))).filter((r): r is Record<string, unknown> => !!r)
}

export async function activityRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // Reading the audit log is for administrators: every row carries who did it (name, email,
  // IP) and on which record, across all collections and outside any User Scope. Writes below
  // (export-log, a manual entry) record the caller's own action and stay open to anyone signed in.

  app.get('/', { preHandler: activityListGate }, async (req, reply) => {
    const q = req.query as Record<string, string>
    // The Overview's scopes (`scope=mine` | `scope=my_records`) are open to anyone signed in;
    // the whole log stays with administrators (activityListGate).
    const scope = personalScope(q.scope)
    // Negative, fractional or non-numeric paging reads the first page (never a knex 500).
    const asked = Math.floor(Number(q.limit))
    const limit = Math.min(Number.isFinite(asked) && asked > 0 ? asked : 25, 200)
    const from = Math.floor(Number(q.offset))
    const offset = Number.isFinite(from) && from > 0 ? from : 0

    // The page in two steps: the ids by a narrow (timestamp, id) sort, then those rows with
    // their user. Sorting the whole joined row (comment text and all) over every match took
    // 8–11 s for the dashboard's ten newest on 11–12M rows (staging/dev, 2026-10-24).
    const mssql = isMssql(db)
    // Read without shared locks: a slow filter must never hold up the saves that log here.
    const pageIds = activityListSource(db, mssql)
      .select('a.id')
      .orderBy([
        { column: 'a.timestamp', order: 'desc' },
        { column: 'a.id', order: 'desc' }
      ])
      .limit(limit)
      .offset(offset)

    // The count needs no join (a left join on the users key never adds or drops a row).
    const countQuery = activityListSource(db, mssql).count('* as count')

    // #10 — one filter shape (user, action[], collection[], item, from/to/range, q), every
    // value bound (services/activity-filters.ts). Text search without a window reads 90 days.
    const parsed = normalizeActivityFilters(q)
    if (parsed.errors.length) return reply.code(400).send({ error: parsed.errors.join('; ') })
    // A field-changed filter is an oracle on a field the caller may not read (non-admins only).
    const guard = await guardFieldFilter(req.user as User, !!req.isAdmin, parsed.filters, 'refuse')
    if (guard.refusal)
      return reply
        .code(guard.refusal.status)
        .send({ error: guard.refusal.error, code: guard.refusal.code })
    const columns = await optionalActivityColumns()
    applyActivityFilters(pageIds, parsed.filters, { mssql, columns })
    applyActivityFilters(countQuery, parsed.filters, { mssql, columns })
    // Migration 516: one burst's rows (the Activity page's expanded group past the page).
    const groupKey =
      q.group_key && (await optionalActivityColumns()).has('group_key')
        ? String(q.group_key).slice(0, 64)
        : null
    if (groupKey) {
      pageIds.where('a.group_key', groupKey)
      countQuery.where('a.group_key', groupKey)
    }
    const window = activityWindow(parsed.filters)

    if (scope === 'mine') {
      // Own entries only, whatever `user` asked for.
      pageIds.where('a.user', req.user!.id)
      countQuery.where('a.user', req.user!.id)
    } else if (scope === 'my_records') {
      // Records the caller owns, created or starred — each judged AS THE CALLER first, so the
      // scope never names a record they cannot read (services/overview/my-records.ts).
      const set = await myRecordSet(req.user as User, { isAdmin: !!req.isAdmin })
      whereInRecordSet(pageIds, set)
      whereInRecordSet(countQuery, set)
    }

    const filtered = hasActivityFilter(parsed.filters) || !!groupKey || !!scope
    let rows: Array<Record<string, unknown>>
    let total: number
    try {
      ;[rows, total] = await Promise.all([
        pageIds.then((rows) => pageRows((rows as Array<{ id: number }>).map((r) => r.id))),
        filtered ? countQuery.then(countOf) : wholeTableCount(countQuery)
      ])
    } catch (err) {
      // A filter no index serves (an action or person alone, no date range, over 12M rows)
      // can outrun the statement timeout: that is "too broad right now", not a server
      // fault (army 4 L-2: `action=access-request&limit=5` → 500 after 15 s).
      if (!isStatementTimeout(err)) throw err
      req.log.warn({ err, query: q }, 'activity list: statement timed out')
      return reply.code(503).send({
        error: 'The activity log took too long to search with these filters.',
        hint: 'Add a date range or a collection to narrow it, then try again.',
        code: 'ACTIVITY_BUSY'
      })
    }
    const data = req.isAdmin ? rows : await forNonAdmin(req.user as User, rows)
    return reply.send({
      data,
      total,
      limit,
      offset,
      ...(window.defaulted ? { window_from: window.from?.toISOString() ?? null } : {})
    })
  })

  /** Data-egress audit: clients report each CSV/xlsx/PDF export here.
   *  Client-driven (the export happens in the browser), so it's coverage,
   *  not enforcement — but a row per export beats the nothing we had. */
  app.post('/export-log', async (req, reply) => {
    const b = req.body as {
      collection?: string
      row_count?: number
      format?: string
      filters?: unknown
    }
    const collection = String(b.collection ?? '').slice(0, 255)
    if (!collection) return reply.code(400).send({ error: 'collection is required' })
    await logActivity({
      action: 'export',
      user: req.user?.id,
      collection,
      comment: `${String(b.format ?? 'csv').slice(0, 10)} · ${Number(b.row_count) || 0} rows${
        b.filters ? ` · filters: ${JSON.stringify(b.filters).slice(0, 300)}` : ''
      }`,
      req
    })
    return { data: { logged: true } }
  })

  // #22 — Undo from the log: POST /undoable + POST /:id/undo (own changes; admins any).
  registerActivityUndoRoutes(app)

  app.get('/actions', { preHandler: requireAdmin }, async (_req, reply) => {
    const rows = await db('nivaro_activity').distinct('action').orderBy('action')
    return reply.send({ data: rows.map((r: { action: string }) => r.action) })
  })

  app.get('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!/^[0-9]+$/.test(id)) return reply.code(404).send({ error: 'Not found' })
    const [rows, ua] = await Promise.all([
      pageRows([Number(id)]),
      db('nivaro_activity').where('id', Number(id)).first('user_agent') as Promise<
        { user_agent?: string | null } | undefined
      >
    ])
    if (!rows.length) return reply.code(404).send({ error: 'Not found' })
    return reply.send({ data: { ...rows[0], user_agent: ua?.user_agent ?? null } })
  })

  /**
   * What changed across a set of related records, newest first (the Project 360 stream).
   * The caller names sources (`{collection, filter}`: "the workflows of project 12") and single
   * records; every one is resolved to ids AS THE CALLER (read policy, row filter, User Scopes —
   * services/activity-feed.ts), so a record they cannot open contributes nothing. Rows then read
   * exactly like `scope=my_records`: no IP / agent, no administrator behind a View-as write,
   * changed fields cut to what the role may read. Open to anyone signed in; a scoped API key or
   * a connected app gets nothing (the feed crosses collections). A read: never a config write.
   * Body: `{sources, records, collections?, before?, limit?}`. Answer: `{data, next, types}`.
   */
  app.post('/feed', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' })
    const user = req.user as User
    if (user.api_key_scopes || (req as FastifyRequest & { mcpInner?: unknown }).mcpInner) {
      return reply
        .code(403)
        .send({ error: 'This key or connected app cannot read activity trails', code: 'FORBIDDEN' })
    }
    markConfigRead(req)
    const parsed = parseFeedBody(req.body)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    const feed = parsed.value
    const workspaceId = req.workspaceId ?? undefined
    let badFilter: string | null = null
    // The ids are resolved once per person per minute (their read policy, row filter and User
    // Scopes decide them, so the key carries the person); the stream refetches on live events,
    // so a repeat read of the same sources reuses them. A bad filter is never cached.
    const scopeKey = [
      currentTenantKey(),
      user.id,
      workspaceId ?? '',
      JSON.stringify([feed.sources, feed.records])
    ].join('|')
    const loadScope = () =>
      withReadGate(user.id, async () => {
        const { readItems, ForbiddenError, CollectionNotFoundError } = await import(
          '../services/items.js'
        )
        const resolved = await resolveFeedScope(feed, {
          sourceIds: async (collection, filter) => {
            try {
              const res = (await readItems(
                user,
                collection,
                {
                  fields: ['id'],
                  ...(filter ? { filter } : {}),
                  sort: ['-id'],
                  limit: FEED_IDS_PER_SOURCE + 1,
                  count: false
                },
                req,
                workspaceId
              )) as { data?: Array<{ id?: unknown }> }
              const rows = res.data ?? []
              return {
                ids: rows.slice(0, FEED_IDS_PER_SOURCE).map((r) => String(r.id)),
                truncated: rows.length > FEED_IDS_PER_SOURCE
              }
            } catch (err) {
              if (err instanceof ForbiddenError || err instanceof CollectionNotFoundError)
                return null
              const status = (err as { statusCode?: number }).statusCode
              if (status === 400 || status === 422) {
                badFilter = (err as Error).message
                return null
              }
              throw err
            }
          },
          recordVisible: (collection, id) => recordVisibleTo(req, collection, id)
        })
        if (badFilter) throw Object.assign(new Error(badFilter), { feedBadFilter: true })
        return resolved
      })
    let scope: Awaited<ReturnType<typeof loadScope>>
    try {
      scope = await cachedFeedScope(scopeKey, loadScope)
    } catch (err) {
      if ((err as { feedBadFilter?: boolean }).feedBadFilter)
        return reply.code(400).send({ error: (err as Error).message, code: 'BAD_FEED_FILTER' })
      throw err
    }

    const groups = narrowToTypes(scope.groups, feed.collections)
    if (groups.size === 0) return reply.send({ data: [], next: null, types: scope.types })

    // The ids first (a narrow (id) sort over the activity index), then those rows in full.
    const mssql = isMssql(db)
    const pageIds = activityListSource(db, mssql)
      .select('a.id')
      .whereNot('a.action', 'read')
      .where((w) => {
        for (const [collection, ids] of groups) {
          w.orWhere((s) => {
            s.where('a.collection', collection)
            whereInList(s, 'a.item', ids)
          })
        }
      })
      .orderBy('a.id', 'desc')
      .limit(feed.limit)
    if (feed.before) pageIds.where('a.id', '<', feed.before)
    // SQL Server: one seek per collection instead of OR'd lists under a row goal
    // (services/activity-feed-ids.ts — a Project 360 feed timed out at 15 s, prod 2026-11-19).
    const branched = mssql
      ? feedPageIdsSql(groups, { limit: feed.limit, before: feed.before })
      : null
    let ids: number[]
    try {
      ids = (
        (await withReadGate(
          user.id,
          () =>
            branched
              ? db.raw(branched.sql, branched.bindings as never).then((r) => rawRows(r))
              : Promise.resolve(pageIds),
          { label: 'activity-feed' }
        )) as Array<{
          id: number
        }>
      ).map((r) => Number(r.id))
    } catch (err) {
      if (!isStatementTimeout(err)) throw err
      req.log.warn({ err }, 'activity feed: statement timed out')
      return reply.code(503).send({
        error: 'The activity feed took too long to read.',
        hint: 'Narrow it to one type of record, then try again.',
        code: 'ACTIVITY_BUSY'
      })
    }
    const rows = await pageRows(ids)
    const data = req.isAdmin ? rows : await forNonAdmin(user, rows)
    return reply.send({
      data,
      // A full page may have older rows behind it: the cursor for "Show earlier".
      next: ids.length >= feed.limit ? ids[ids.length - 1] : null,
      types: scope.types
    })
  })

  /**
   * Labels for a page of activity entries, read AS THE CALLER (migration 516's readable
   * trail): records the caller cannot see come back null ("a record you can't see"), people
   * by name (directory columns only), collection / field / choice labels for collections the
   * caller may read. Open to anyone signed in: the record history panels use it too, and it
   * reveals nothing a caller could not read themselves.
   */
  app.post('/labels', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' })
    // A read: never a config write (services/config-live.ts).
    markConfigRead(req)
    const body = (req.body ?? {}) as LabelsRequest
    const data = await activityLabelsFor(req.user, body, { isAdmin: !!req.isAdmin })
    return reply.send({ data })
  })

  /**
   * Client-written activity rows (M3, security audit 2026-10-27). The audit
   * log is evidence: a signed-in person must not be able to plant a
   * "delete" / "transition" / "login" row on any record. Only the actions in
   * CLIENT_ACTIVITY_ACTIONS may be written by non-admins — neither the admin
   * app nor the shared components post here today (exports report through
   * /export-log), so the list is empty and the route is administrators-only
   * in practice. Text is capped; a named record must be visible to a
   * non-admin writer.
   */
  app.post('/', async (req, reply) => {
    const body = (req.body ?? {}) as {
      action?: unknown
      collection?: unknown
      item?: unknown
      comment?: unknown
    }
    const action = typeof body.action === 'string' ? body.action.trim() : ''
    if (!ACTION_RE.test(action)) {
      return reply.code(400).send({ error: 'action is required (letters, digits, - _ : .)' })
    }
    if (!req.isAdmin && !CLIENT_ACTIVITY_ACTIONS.has(action)) {
      return reply
        .code(403)
        .send({ error: 'Activity entries are written by the server for this action' })
    }
    const collection = optText(body.collection, 255)
    const item = optText(body.item, 255)
    if (!req.isAdmin && collection && item) {
      const { recordVisibleTo } = await import('../services/revision-access.js')
      if (!(await recordVisibleTo(req, collection, item))) {
        return reply.code(404).send({ error: 'Not found' })
      }
    }
    await logActivity({
      action,
      user: req.user!.id,
      collection,
      item,
      comment: optText(body.comment, ACTIVITY_COMMENT_MAX),
      req
    })
    return reply.code(201).send({ ok: true })
  })
}

type PersonalScope = 'mine' | 'my_records'

function personalScope(v: unknown): PersonalScope | null {
  return v === 'mine' || v === 'my_records' ? v : null
}

/**
 * GET /activity: administrators read the whole log; anyone signed in may read their own entries
 * (`scope=mine`) or the entries on their own records (`scope=my_records`). A scoped API key or a
 * connected app (MCP / OAuth) gets neither personal path: those cross every collection.
 */
async function activityListGate(req: FastifyRequest, reply: FastifyReply) {
  const scope = personalScope((req.query as Record<string, unknown> | undefined)?.scope)
  if (!scope) return requireAdmin(req, reply)
  await requireAuth(req, reply)
  const user = req.user as User | undefined
  const delegated =
    !!user?.api_key_scopes || !!(req as FastifyRequest & { mcpInner?: unknown }).mcpInner
  if (delegated) {
    return reply
      .code(403)
      .send({ error: 'This key or connected app cannot read activity trails', code: 'FORBIDDEN' })
  }
}

/**
 * What a non-administrator sees of a page: no IP address or user agent, no administrator behind
 * a View-as write (it reads as the person's own), and an update's changed fields only where their
 * role may read the field (a value they could not open on the record never shows in its history
 * either).
 */
export async function forNonAdmin(
  user: User,
  rows: Array<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  const allowed = new Map<string, string[] | null>()
  for (const c of new Set(rows.map((r) => String(r.collection ?? '')))) {
    if (!c) continue
    allowed.set(c, await getAllowedFields(user, 'read', c).catch(() => []))
  }
  return rows.map((r) => {
    // A View-as write reads exactly like the person's own (only administrators see the admin).
    const { ip: _ip, user_agent: _ua, ...rest } = hideViewAsActor(r)
    const fields = allowed.get(String(r.collection ?? ''))
    if (Array.isArray(rest.changes) && fields !== null) {
      const ok = new Set(fields ?? [])
      const all = ok.has('*')
      rest.changes = (rest.changes as Array<{ field?: string }>).filter(
        (ch) => all || (!!ch.field && ok.has(ch.field))
      )
    }
    return rest
  })
}

/** Actions a non-admin client may record through POST /activity. */
export const CLIENT_ACTIVITY_ACTIONS: ReadonlySet<string> = new Set<string>([])
/** Longest comment a client-written activity row keeps. */
export const ACTIVITY_COMMENT_MAX = 2000
const ACTION_RE = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,49}$/

function optText(v: unknown, max: number): string | undefined {
  if (v == null) return undefined
  const s = String(v).trim()
  return s ? s.slice(0, max) : undefined
}
