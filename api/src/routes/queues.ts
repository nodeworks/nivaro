import type { FastifyInstance, FastifyRequest } from 'fastify'
import { insertReturningRow } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { castText } from '../db/sql-dialect.js'
import { enqueueQueueMaterializationBackfill } from '../functions/queue-materialization-jobs.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { findRecordInstance } from '../services/branch-instances.js'
import { builtinAllowed } from '../services/bulk-actions.js'
import { parseJson, toJsonStr } from '../services/pipeline-engine.js'
import { canUserReadQueue } from '../services/queue-access.js'
import {
  breachedCountsByQueue,
  fetchMaterializedBadgeCounts
} from '../services/queue-materialization-read.js'
import { markInactiveOwners } from '../services/queue-owner-status.js'
import {
  accessSigFor,
  queueDefSources,
  snapshotsFitViewer
} from '../services/queue-snapshot-access.js'
import {
  buildTeam,
  loadTeamUsers,
  queueCollections,
  seatedUserIds
} from '../services/queue-team.js'
import {
  publicByState,
  queueDefinitionHash,
  snapshotMatchesDefinition
} from '../services/queue-trend-guard.js'
import { liveBadgeForViewer } from '../services/queue-viewer-badge.js'
import type {
  QueueItemsQuery,
  QueueRow,
  QueueSourceRow,
  QueueSourceType
} from '../services/queues.js'
import {
  computeAvailableExtraFields,
  computeExtraFieldMeta,
  fetchQueueItems,
  fetchQueueWorkload,
  isDisplayOnlySourceChange,
  normalizeDisplayConfig,
  parseQueueItemsQuery,
  validateAggregates,
  validateColumnFormats
} from '../services/queues.js'
import { clientGoneSignal, gateServerTiming } from '../services/read-gate.js'
import { broadcastCollectionUpdate } from '../services/realtime.js'
import { checkTransitionOwner } from '../services/record-access.js'
import { singleFlight } from '../services/single-flight.js'
import { currentTenantKey } from '../services/tenant-rooms.js'

// Format-only validation for extra_fields entries used as SQL column identifiers in
// resolveCollectionSource's .select(['id', ...extraFieldNames]) — mirrors
// api/src/routes/widget.ts's FIELD_NAME_RE/validateFields exactly. Declared locally
// rather than imported from widget.ts to avoid a circular import (widget.ts already
// imports canReadQueue from this file).
const FIELD_NAME_RE = /^[a-zA-Z0-9_]+$/

/** Who may publish a saved queue view to everyone / a role: the queue's owner
 *  or an administrator (army 6 L41). Anyone may keep a private view. */
export function mayShareQueueView(
  isAdmin: boolean,
  queueOwner: string | null | undefined,
  userId: string
): boolean {
  if (isAdmin) return true
  return queueOwner != null && String(queueOwner).toUpperCase() === String(userId).toUpperCase()
}

/**
 * The queue-wide default view is layout only (CBV parity, 2026-11-16): columns, pins,
 * totals, sort, group and view type. Filters and the scope tab stay each person's own,
 * so saving or updating the default never pushes the saver's filters onto everyone.
 * Named views keep their filters; the client ignores a default view's stored filters.
 */
export function queueDefaultViewState(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state
  const { filters: _filters, scope: _scope, ...layout } = state as Record<string, unknown>
  return layout
}

/**
 * May a queue claim make the caller an owner of the record's current step?
 * Admins and the step's existing owners only — the Owners panel's rule. A
 * finished pipeline has no step to own.
 */
export async function claimMayOwnStep(
  req: Pick<FastifyRequest, 'user' | 'isAdmin'>,
  instance: {
    id: string
    collection: string
    item: string
    current_state: string | null
    completed_at: Date | null
  }
): Promise<boolean> {
  if (!instance.current_state || instance.completed_at || !req.user) return false
  if (req.isAdmin) return true
  const owner = await checkTransitionOwner({
    user: req.user,
    isAdmin: false,
    collection: instance.collection,
    item: String(instance.item),
    instanceId: String(instance.id)
  })
  return owner.allowed
}

function formatQueue(row: QueueRow) {
  return {
    ...row,
    is_shared: !!row.is_shared,
    is_active: !!row.is_active,
    materialized: !!row.materialized,
    claims_enabled: !!row.claims_enabled,
    column_aliases: parseJson(row.column_aliases) ?? {},
    display_config: normalizeDisplayConfig(parseJson(row.display_config))
  }
}

function formatSource(row: QueueSourceRow) {
  return {
    ...row,
    filters: parseJson(row.filters),
    state_values: parseJson(row.state_values),
    extra_fields: parseJson(row.extra_fields),
    drilldown: parseJson(row.drilldown) ?? {},
    column_formats: parseJson(row.column_formats) ?? {},
    aggregates: parseJson(row.aggregates) ?? {}
  }
}

/**
 * Read visibility for a single queue: admin, owner, or a shared queue whose
 * role_id is either unset (shared with everyone) or matches the viewer's
 * role. Mirrors the GET / list query's WHERE clause exactly — GET /:id and
 * GET /:id/items must never be reachable for a queue the list endpoint
 * would have excluded (role-scoped shared queues are not "public to any
 * authenticated user" just because is_shared=true).
 */
export function canReadQueue(queue: QueueRow, req: FastifyRequest): boolean {
  return canUserReadQueue(queue, req.user!, !!req.isAdmin)
}

const SOURCE_TYPES: QueueSourceType[] = [
  'collection',
  'tasks',
  'approvals',
  'owned_by_me',
  'addendums'
]
const MAX_SOURCES_PER_QUEUE = 10

export interface QueueBadge {
  total: number
  sla_breached: number
  unowned: number
  /** 'live' = the viewer's own count of the owner's shared live set (queue-viewer-badge.ts). */
  source: 'cache' | 'snapshot' | 'live'
  as_of: string | null
  /** Per-state counts + SLA warnings when the source has them (snapshot / live), so a
   *  dashboard's "Your worklists" needs no live read of its own. */
  by_state?: Record<string, number>
  sla_warning?: number
  /**
   * No figure exists (a live queue before its first daily stat snapshot —
   * production until the snapshot cron runs after cutover, staging after
   * every nightly restore). The zeros are placeholders for old clients;
   * readers must show "unknown" or read the queue's own stats, never 0
   * (army 4 a08-14: the dashboard said "Past SLA 0" over 340 live records).
   */
  unknown?: true
}

/** A live queue's badge from its newest stat snapshot, or the explicit "no figure". */
export function badgeFromSnapshot(
  snap:
    | {
        snapshot_date: string | Date
        total: number | null
        sla_breached: number | null
        unowned: number | null
      }
    | undefined
): QueueBadge {
  if (!snap)
    return { total: 0, sla_breached: 0, unowned: 0, source: 'snapshot', as_of: null, unknown: true }
  return {
    total: Number(snap.total ?? 0),
    sla_breached: Number(snap.sla_breached ?? 0),
    unowned: Number(snap.unowned ?? 0),
    source: 'snapshot',
    // snapshot_date is a DATE column: the day, not a Date's toString().
    as_of:
      snap.snapshot_date instanceof Date
        ? snap.snapshot_date.toISOString().slice(0, 10)
        : String(snap.snapshot_date).slice(0, 10)
  }
}

export async function queuesRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)
  // Queue ids are uuids and view ids integers: anything else (a mistyped
  // /queues/999999) is a queue that does not exist — never a uuid
  // conversion error from SQL Server answered as a 500.
  app.addHook('preHandler', async (req, reply) => {
    const { id, viewId } = (req.params ?? {}) as { id?: string; viewId?: string }
    if ((id != null && !UUID_RE.test(id)) || (viewId != null && !/^\d{1,9}$/.test(viewId))) {
      return reply.code(404).send({ error: 'Not found' })
    }
  })

  // GET / — own queues + shared queues (optionally role-matched)
  app.get('/', async (req, reply) => {
    const userId = req.user!.id
    const userRole = req.user!.role ?? null

    const rows = (await db<QueueRow>('nivaro_queues')
      .where({ is_active: true })
      .andWhere((qb) => {
        qb.where({ owner: userId }).orWhere((shared) => {
          shared.where('is_shared', true).andWhere((roleQb) => {
            roleQb.whereNull('role_id')
            if (userRole) roleQb.orWhere('role_id', userRole)
          })
        })
      })
      .orderBy('created_at', 'asc')) as QueueRow[]

    // Which collections each queue reads — lets a caller pick "a queue that
    // holds these records" (the profile's Working on → Open in queue, #638).
    const sourceRows = rows.length
      ? ((await db('nivaro_queue_sources')
          .whereIn(
            'queue_id',
            rows.map((r) => r.id)
          )
          .where('type', 'collection')
          .select('queue_id', 'collection')) as Array<{ queue_id: string; collection: string }>)
      : []
    const byQueue = new Map<string, Set<string>>()
    for (const r of sourceRows) {
      const k = String(r.queue_id).toUpperCase()
      if (!byQueue.has(k)) byQueue.set(k, new Set())
      byQueue.get(k)!.add(r.collection)
    }
    return reply.send({
      data: rows.map((r) => ({
        ...formatQueue(r),
        source_collections: [...(byQueue.get(String(r.id).toUpperCase()) ?? [])]
      }))
    })
  })

  // GET /:id — single queue + its sources
  // ── Sidebar badges (#172): cheap live-ish counts per readable queue ──────
  // Materialized queues count their cache (exact, cheap); live queues serve
  // the newest daily stat snapshot (honest about its age via `as_of`).
  app.get('/badges', async (req, reply) => {
    const queues = (await db<QueueRow>('nivaro_queues').select('*')) as QueueRow[]
    const readable = queues.filter((q) => canReadQueue(q, req))
    const out: Record<string, QueueBadge> = {}
    const matIds = readable.filter((q) => q.materialized).map((q) => q.id)
    if (matIds.length > 0) {
      const counts = (await db('nivaro_queue_items')
        .whereIn('queue_id', matIds)
        .groupBy('queue_id')
        .select('queue_id')
        .count('* as total')) as Array<{ queue_id: string; total: number | string }>
      // Unowned straight off the owner-mirror table — one LEFT JOIN count.
      const unownedRows = (await db('nivaro_queue_items as qi')
        .leftJoin('nivaro_queue_item_owners as o', 'o.queue_item_id', 'qi.id')
        .whereIn('qi.queue_id', matIds)
        .whereNull('o.id')
        .whereNull('qi.claimed_by')
        .groupBy('qi.queue_id')
        .select('qi.queue_id')
        .count('* as c')
        .catch(() => [])) as Array<{ queue_id: string; c: number | string }>
      const breached = await breachedCountsByQueue(matIds).catch(
        () => ({}) as Record<string, number>
      )
      // The cache holds every row; a viewer whom a User Scope narrows gets the cache
      // counted through their own access gates (army 11 Q2-7, rev11-api #5) — never the
      // tenant-wide count (a leak), never "unknown" (a live resolve per worklist).
      const viewerNarrowed = (await accessSigFor(req.user)) !== '[]'
      for (const q of readable.filter((x) => x.materialized)) {
        if (viewerNarrowed) {
          const c = await fetchMaterializedBadgeCounts(q.id, req.user!).catch(() => null)
          out[q.id] = c ? { ...c, source: 'cache', as_of: null } : badgeFromSnapshot(undefined)
          continue
        }
        const row = counts.find((c) => c.queue_id === q.id)
        out[q.id] = {
          total: Number(row?.total ?? 0),
          sla_breached: breached[q.id] ?? 0,
          unowned: Number(unownedRows.find((u) => u.queue_id === q.id)?.c ?? 0),
          source: 'cache',
          as_of: null
        }
      }
    }
    const liveIds = readable.filter((q) => !q.materialized).map((q) => q.id)
    if (liveIds.length > 0) {
      const snaps = (await db('nivaro_queue_stat_snapshots')
        .whereIn('queue_id', liveIds)
        .orderBy('snapshot_date', 'desc')
        .limit(liveIds.length * 3)) as Array<{
        queue_id: string
        snapshot_date: string | Date
        total: number
        sla_breached: number
        unowned: number
        by_state?: string | null
      }>
      const ownerSigs = new Map<string, Promise<string>>()
      // Each queue on its own, side by side: one slow live resolve no longer adds to the
      // others (p95 2.3 s for 3 queues on EFP production, 2026-11-09).
      await Promise.all(
        liveIds.map(async (qid) => {
          const q = readable.find((x) => x.id === qid)!
          const snap = snaps.find((sn) => sn.queue_id === qid)
          // A snapshot of another definition, or one counted under other access than the
          // viewer's, is no answer (army 11 Q1-1 / Q2-7): unknown → the caller reads live.
          let fits = !!snap && (await snapshotsFitViewer(q, req.user, ownerSigs))
          if (fits && snap) {
            const defSources = await queueDefSources(qid)
            fits = snapshotMatchesDefinition(
              parseJson(snap.by_state ?? null) as Record<string, unknown> | null,
              defSources,
              queueDefinitionHash(defSources)
            )
          }
          if (fits && snap) {
            out[qid] = {
              ...badgeFromSnapshot(snap),
              by_state: publicByState(
                parseJson(snap.by_state ?? null) as Record<string, unknown> | null
              ),
              sla_warning: Number((snap as { sla_warning?: number }).sla_warning ?? 0)
            }
            return
          }
          // No usable snapshot for THIS viewer: count the owner's shared live set (one
          // resolve per queue a minute, all viewers) through the viewer's own access —
          // never a live resolve per viewer (coordinator, army 11). Null → unknown.
          const live = await liveBadgeForViewer(q, req.user!, !!req.isAdmin, (queueId, owner) =>
            fetchQueueItems(queueId, owner, 'all', {}).then((r) => r.items)
          ).catch(() => null)
          out[qid] = live
            ? { ...live, source: 'live', as_of: new Date().toISOString() }
            : badgeFromSnapshot(undefined)
        })
      )
    }
    return reply.send({ data: out })
  })

  app.get('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const sources = (await db<QueueSourceRow>('nivaro_queue_sources')
      .where({ queue_id: id })
      .orderBy('sort')) as QueueSourceRow[]

    return reply.send({
      data: {
        ...formatQueue(queue),
        sources: sources.map(formatSource),
        available_extra_fields: computeAvailableExtraFields(sources),
        extra_field_meta: await computeExtraFieldMeta(sources)
      }
    })
  })

  // POST / — create a queue owned by the current user, seeded with an owned_by_me source
  app.post('/', async (req, reply) => {
    const body = (req.body ?? {}) as {
      name?: string
      description?: string
      icon?: string
      color?: string
      is_shared?: boolean
      role_id?: string | null
    }

    if (!body.name?.trim()) return reply.code(400).send({ error: 'name is required' })

    const queue = await insertReturningRow<QueueRow>(db, 'nivaro_queues', {
      name: body.name.trim(),
      description: body.description ?? null,
      icon: body.icon ?? null,
      color: body.color ?? null,
      owner: req.user!.id,
      is_shared: !!body.is_shared,
      role_id: body.role_id ?? null,
      is_active: true,
      created_at: new Date()
    })

    await db('nivaro_queue_sources').insert({
      queue_id: queue.id,
      type: 'owned_by_me',
      collection: null,
      filters: toJsonStr(null),
      state_values: toJsonStr(null),
      sort: 0
    })

    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_queues',
      item: String(queue.id),
      comment: queue.name,
      req
    })

    return reply.code(201).send({ data: formatQueue(queue) })
  })

  // PATCH /:id — update queue metadata (owner or admin)
  app.patch('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && queue.owner !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const body = (req.body ?? {}) as {
      name?: string
      description?: string | null
      icon?: string | null
      color?: string | null
      is_shared?: boolean
      role_id?: string | null
      is_active?: boolean
      claims_enabled?: boolean
      column_aliases?: Record<string, string> | null
      display_config?: unknown
    }

    const update: Record<string, unknown> = { updated_at: new Date() }
    if (body.name !== undefined) {
      if (!body.name.trim()) return reply.code(400).send({ error: 'name cannot be empty' })
      update.name = body.name.trim()
    }
    if (body.description !== undefined) update.description = body.description
    if (body.icon !== undefined) update.icon = body.icon
    if (body.color !== undefined) update.color = body.color
    if (body.is_shared !== undefined) update.is_shared = !!body.is_shared
    if (body.role_id !== undefined) update.role_id = body.role_id
    if (body.is_active !== undefined) update.is_active = !!body.is_active
    if (body.claims_enabled !== undefined) update.claims_enabled = !!body.claims_enabled
    if (body.column_aliases !== undefined) {
      // Keep only non-empty string labels; empty map stores as null.
      const cleaned: Record<string, string> = {}
      for (const [k, v] of Object.entries(body.column_aliases ?? {})) {
        if (typeof v === 'string' && v.trim()) cleaned[k] = v.trim().slice(0, 100)
      }
      update.column_aliases = Object.keys(cleaned).length > 0 ? toJsonStr(cleaned) : null
    }
    if (body.display_config !== undefined) {
      // Normalize before write so the stored JSON is always valid/complete.
      if (body.display_config === null) {
        update.display_config = null
      } else {
        const next = normalizeDisplayConfig(body.display_config)
        // #3224 — which columns a queue edits in place is an administrator's call:
        // an owner's save keeps whatever is stored.
        if (!req.isAdmin) {
          next.inline_edit = normalizeDisplayConfig(parseJson(queue.display_config)).inline_edit
        }
        update.display_config = toJsonStr(next)
      }
    }

    await db('nivaro_queues').where({ id }).update(update)
    const updated = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as QueueRow

    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_queues',
      item: String(id),
      req
    })

    return reply.send({ data: formatQueue(updated) })
  })

  // DELETE /:id — delete queue (owner or admin); sources cascade via FK
  app.delete('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && queue.owner !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    await db('nivaro_queues').where({ id }).delete()
    await logActivity({
      action: 'delete',
      user: req.user?.id,
      collection: 'nivaro_queues',
      item: String(id),
      req
    })
    return reply.code(204).send()
  })

  // PATCH /:id/sources — bulk-replace all sources for this queue
  app.patch('/:id/sources', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && queue.owner !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const body = req.body as {
      sources?: Array<{
        type?: string
        collection?: string | null
        filters?: unknown
        state_values?: unknown
        state_mode?: string | null
        label_template?: string | null
        sla_filter?: string | null
        extra_fields?: unknown
        drilldown?: unknown
        column_formats?: unknown
        aggregates?: unknown
        sort?: number
      }>
    }
    if (!Array.isArray(body.sources) || body.sources.length === 0) {
      return reply.code(400).send({ error: 'sources[] is required and cannot be empty' })
    }
    if (body.sources.length > MAX_SOURCES_PER_QUEUE) {
      return reply
        .code(400)
        .send({ error: `A queue can have at most ${MAX_SOURCES_PER_QUEUE} sources` })
    }
    for (const s of body.sources) {
      if (!s.type || !SOURCE_TYPES.includes(s.type as QueueSourceType)) {
        return reply.code(400).send({ error: `invalid source type: ${s.type}` })
      }
      if (s.type === 'collection' && !s.collection) {
        return reply.code(400).send({ error: 'collection is required for type=collection sources' })
      }
      if (s.type === 'addendums') {
        // #742: `collection` is the PARENT collection whose addendums are listed.
        if (!s.collection) {
          return reply
            .code(400)
            .send({ error: 'collection (the parent collection) is required for addendums sources' })
        }
        const parent = (await db('nivaro_collections')
          .where({ collection: s.collection })
          .first('addendums_enabled')) as { addendums_enabled?: boolean | number } | undefined
        if (!parent?.addendums_enabled) {
          return reply.code(400).send({
            error: `${s.collection} does not have addendums turned on (Table Editor → Settings)`
          })
        }
      }
      if (s.sla_filter && s.sla_filter !== 'warning' && s.sla_filter !== 'breached') {
        return reply.code(400).send({ error: `invalid sla_filter: ${s.sla_filter}` })
      }
      if (s.state_mode && s.state_mode !== 'include' && s.state_mode !== 'exclude') {
        return reply.code(400).send({ error: `invalid state_mode: ${s.state_mode}` })
      }
      if (s.extra_fields !== undefined) {
        // No count cap: extra-field values are cached by materialization and
        // resolved in batched queries on the live path, so column count scales —
        // the path shape/segment validation below is the real guard.
        if (!Array.isArray(s.extra_fields)) {
          return reply.code(400).send({ error: 'extra_fields must be an array of field names' })
        }
        for (const f of s.extra_fields) {
          if (typeof f !== 'string') {
            return reply.code(400).send({
              error:
                'extra_fields must contain only valid field names (letters, numbers, underscore)'
            })
          }
          const segments = f.split('.')
          if (segments.length === 0 || segments.length > 3) {
            return reply.code(400).send({ error: `extra_fields path must have 1-3 segments: ${f}` })
          }
          if (segments.some((seg) => !FIELD_NAME_RE.test(seg))) {
            return reply.code(400).send({
              error: `extra_fields must contain only valid field names (letters, numbers, underscore): ${f}`
            })
          }
        }
      }
      const cfError = validateColumnFormats(s.column_formats)
      if (cfError) {
        return reply.code(400).send({ error: cfError })
      }
      const aggError = validateAggregates(s.aggregates)
      if (aggError) {
        return reply.code(400).send({ error: aggError })
      }
    }

    // Display-only edits (drilldown, column_formats — both applied client-side
    // at render, never stored in cached rows) update source rows in place and
    // keep the materialized cache. The teardown path below costs a demote +
    // full rebuild: minutes of live-resolve reads on a large queue, for
    // changes that never touched cached data.
    const existingSources = (await db<QueueSourceRow>('nivaro_queue_sources')
      .where({ queue_id: id })
      .orderBy('sort')) as QueueSourceRow[]
    const displayJson = (v: unknown): string | null =>
      v && typeof v === 'object' && Object.keys(v).length > 0 ? toJsonStr(v) : null

    if (isDisplayOnlySourceChange(existingSources, body.sources)) {
      const ordered = body.sources
        .map((raw, i) => ({ raw, sort: raw.sort ?? i }))
        .sort((a, b) => a.sort - b.sort)
      await db.transaction(async (trx) => {
        for (let i = 0; i < existingSources.length; i++) {
          await trx('nivaro_queue_sources')
            .where({ id: existingSources[i].id })
            .update({
              drilldown: displayJson(ordered[i].raw.drilldown),
              column_formats: displayJson(ordered[i].raw.column_formats)
            })
        }
      })
    } else {
      await db.transaction(async (trx) => {
        // nivaro_queue_items.source_id is a NO ACTION FK to nivaro_queue_sources.id
        // (deliberately, to avoid a different MSSQL multi-cascade-path error) — cached
        // rows must be cleared before their source rows or the DELETE throws an FK
        // violation. This also cascades nivaro_queue_item_owners via its own CASCADE FK
        // to nivaro_queue_items.
        await trx('nivaro_queue_items').where({ queue_id: id }).delete()
        await trx('nivaro_queue_sources').where({ queue_id: id }).delete()
        await trx('nivaro_queue_sources').insert(
          body.sources!.map((s, i) => ({
            queue_id: id,
            type: s.type,
            collection: s.collection ?? null,
            filters: toJsonStr(s.filters),
            state_values: toJsonStr(s.state_values),
            state_mode: s.state_mode === 'exclude' ? 'exclude' : 'include',
            label_template: s.label_template?.trim().slice(0, 500) || null,
            sla_filter: s.sla_filter ?? null,
            extra_fields: toJsonStr(s.extra_fields ?? []),
            drilldown: displayJson(s.drilldown),
            column_formats: displayJson(s.column_formats),
            aggregates: displayJson(s.aggregates),
            sort: s.sort ?? i
          }))
        )
        // Demote materialized to false so reads live-resolve (zero cache rows) until the
        // backfill enqueued below completes and flips it back to true — avoids ever
        // serving an empty/stale materialized cache mid-rebuild.
        if (queue.materialized) {
          await trx('nivaro_queues').where({ id }).update({ materialized: false })
        }
      })

      if (queue.materialized) {
        await enqueueQueueMaterializationBackfill(id)
      }
    }

    const sources = (await db<QueueSourceRow>('nivaro_queue_sources')
      .where({ queue_id: id })
      .orderBy('sort')) as QueueSourceRow[]

    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_queues',
      item: String(id),
      comment: 'sources',
      req
    })

    return reply.send({ data: sources.map(formatSource) })
  })

  // GET /collection-states/:collection — workflow states for a collection's binding
  // (builder state include/exclude picker; authenticated, non-admin — personal queues).
  app.get('/collection-states/:collection', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    // ?addendums=1 (#742): the states an addendum of this collection moves
    // through — the templates its addendum layouts start, plus any template an
    // existing addendum instance already runs.
    if ((req.query as { addendums?: string }).addendums === '1') {
      const [layoutTemplates, instanceTemplates] = await Promise.all([
        db('nivaro_collection_layouts')
          .where({ collection, layout_type: 'addendum' })
          .whereNotNull('workflow_template_id')
          .distinct('workflow_template_id as t')
          .catch(() => []) as Promise<Array<{ t: string }>>,
        db('nivaro_addendums as a')
          .join('nivaro_workflow_instances as wi', function () {
            this.on('wi.collection', db.raw('?', ['nivaro_addendums'])).andOn(
              'wi.item',
              db.raw(castText(db, 'a.id', 36))
            )
          })
          .where('a.parent_collection', collection)
          .distinct('wi.template as t')
          .catch(() => []) as Promise<Array<{ t: string }>>
      ])
      const templates = [
        ...new Set([...layoutTemplates, ...instanceTemplates].map((r) => String(r.t).toUpperCase()))
      ]
      if (templates.length === 0) return reply.send({ data: [] })
      const rows = (await db('nivaro_workflow_states')
        .whereIn('template', templates)
        .orderBy(['template', 'sort'])
        .select('key', 'label', 'color')) as Array<{ key: string; label: string; color: string }>
      const seen = new Set<string>()
      return reply.send({
        data: rows.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)))
      })
    }
    const binding = (await db('nivaro_workflow_bindings').where({ collection }).first()) as
      | { template: string }
      | undefined
    if (!binding) return reply.send({ data: [] })
    const states = await db('nivaro_workflow_states')
      .where({ template: binding.template })
      .orderBy('sort')
      .select('key', 'label', 'color', 'stage_visibility')
    return reply.send({ data: states })
  })

  // GET /:id/label-suggest?q= — Item-column autocomplete. Materialized queues
  // suggest via SQL DISTINCT/LIKE on the cached label column; small live queues
  // resolve and filter in memory (their reads do that anyway).
  app.get('/:id/label-suggest', async (req, reply) => {
    const { id } = req.params as { id: string }
    const { q } = req.query as { q?: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const needle = (q ?? '').trim().toLowerCase()
    if (queue.materialized) {
      const query = db('nivaro_queue_items')
        .where({ queue_id: id })
        .whereNotNull('label')
        .distinct('label')
        .orderBy('label')
        .limit(20)
      if (needle) query.whereRaw('LOWER(label) LIKE ?', [`%${needle}%`])
      const rows = (await query) as Array<{ label: string }>
      return reply.send({ data: rows.map((r) => r.label) })
    }

    const { items } = await fetchQueueItems(id, req.user!, 'all')
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of items) {
      if (!item.label) continue
      if (needle && !item.label.toLowerCase().includes(needle)) continue
      if (seen.has(item.label)) continue
      seen.add(item.label)
      out.push(item.label)
      if (out.length >= 20) break
    }
    return reply.send({ data: out.sort() })
  })

  // ── Triage labels (#109) ──────────────────────────────────────────────────
  // Queue-local ad-hoc tags on items ("needs info", "vendor waiting") — claims
  // say WHOSE, labels say WHAT triage state. Toggle semantics; any queue
  // reader may label.
  app.get('/:id/triage-labels', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const rows = (await db('nivaro_queue_labels')
      .where({ queue_id: id })
      .distinct('label')
      .orderBy('label')) as Array<{ label: string }>
    return reply.send({ data: rows.map((r) => r.label) })
  })

  app.post('/:id/triage-labels/toggle', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { collection?: string; item_id?: string; label?: string }
    const label = String(body?.label ?? '')
      .trim()
      .slice(0, 60)
    const collection = String(body?.collection ?? '')
    const itemId = String(body?.item_id ?? '')
    if (!label || !collection || !itemId)
      return reply.code(400).send({ error: 'collection, item_id and label are required' })
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const existing = await db('nivaro_queue_labels')
      .where({ queue_id: id, collection, item_id: itemId, label })
      .first('id')
    if (existing) {
      await db('nivaro_queue_labels').where({ id: existing.id }).del()
      // Realtime gaps 2026-11-17 (minor): other readers' worklist rows re-read, as for claims.
      broadcastCollectionUpdate(app.io, collection, itemId)
      return reply.send({ data: { labeled: false } })
    }
    // Cap runaway taxonomies: 30 distinct labels per queue.
    const distinctCount = (await db('nivaro_queue_labels')
      .where({ queue_id: id })
      .countDistinct('label as c')
      .first()) as { c?: number | string } | undefined
    const isNewLabel = !(await db('nivaro_queue_labels').where({ queue_id: id, label }).first('id'))
    if (isNewLabel && Number(distinctCount?.c ?? 0) >= 30)
      return reply
        .code(422)
        .send({ error: 'This queue already has 30 distinct labels — reuse one.' })
    await db('nivaro_queue_labels').insert({
      queue_id: id,
      collection,
      item_id: itemId,
      label,
      created_by: req.user?.id ?? null,
      created_at: new Date()
    })
    broadcastCollectionUpdate(app.io, collection, itemId)
    return reply.send({ data: { labeled: true } })
  })

  // ── Drillable aggregates (#394) ──────────────────────────────────────────
  // An aggregate cell's contributing rows: re-resolve the SAME path for one
  // item WITHOUT the aggregate, which yields the related entities' ids +
  // per-row leaf values. Read-gated by canReadQueue like every queue read.
  app.get('/:id/aggregate-rows', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as { collection?: string; item_id?: string; path?: string }
    const collection = String(q.collection ?? '')
    const itemId = String(q.item_id ?? '')
    const path = String(q.path ?? '')
    if (!collection || !itemId || !path)
      return reply.code(400).send({ error: 'collection, item_id and path are required' })
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const { resolveExtraPathValues } = await import('../services/queues.js')
    const relationsCache = new Map()
    const resolved = await resolveExtraPathValues(collection, [itemId], path, relationsCache, null)
    const entry = resolved.get(itemId)
    const relIds = (entry?.ids ?? []).slice(0, 200)
    const segments = path.split('.')
    const leaf = segments[segments.length - 1]
    // Target collection: walk the first hop's relation for the related table.
    let target: string | null = null
    try {
      const rels = (await db('nivaro_relations')
        .where({ many_collection: collection })
        .orWhere({ one_collection: collection })) as Array<Record<string, unknown>>
      const first = segments[0]
      for (const r of rels) {
        if (r.many_collection === collection && r.many_field === first) {
          target = String(r.one_collection ?? '') || null
          break
        }
        if (r.one_collection === collection && r.one_field === first) {
          const junction = String(r.many_collection ?? '')
          const jf = r.junction_field
          if (jf) {
            const companion = rels.find(
              (c) => c.many_collection === junction && c.many_field === jf && c.id !== r.id
            )
            target = companion ? String(companion.one_collection ?? '') || junction : junction
          } else {
            target = junction
          }
          break
        }
      }
    } catch {
      target = null
    }
    if (!target || relIds.length === 0)
      return reply.send({ data: { rows: [], target, value: entry?.value ?? null } })
    const rows = (await db(target)
      .whereIn('id', relIds)
      .limit(200)
      .select('*')
      .catch(() => [])) as Array<Record<string, unknown>>
    const slim = rows.map((r) => ({
      id: r.id,
      leaf_value: leaf in r ? r[leaf] : null,
      label: String(
        r.name ?? r.title ?? r.label ?? r.subject ?? r.number ?? r[`${target}_id`] ?? r.id
      )
    }))
    return reply.send({ data: { rows: slim, target, value: entry?.value ?? null } })
  })

  // ── Builder count preview (#194) ─────────────────────────────────────────
  // Live matched-row count for ONE source config as the builder edits it.
  app.post('/preview-count', async (req, reply) => {
    const body = req.body as { source?: Record<string, unknown> }
    const src = body?.source
    if (!src || typeof src !== 'object')
      return reply.code(400).send({ error: 'source config is required' })
    try {
      const sourceRow = {
        id: 0,
        queue_id: 'preview',
        type: String(src.type ?? 'collection'),
        collection: src.collection == null ? null : String(src.collection),
        filters: src.filters ? JSON.stringify(src.filters) : null,
        state_values: src.state_values ? JSON.stringify(src.state_values) : null,
        state_mode: src.state_mode === 'exclude' ? 'exclude' : 'include',
        sla_filter: null,
        label_template: null,
        extra_fields: null,
        drilldown: null,
        column_formats: null,
        aggregates: null,
        sort: 0
      } as never
      if (sourceRow == null) return reply.code(400).send({ error: 'bad source' })
      const { resolveCollectionSource } = await import('../services/queues.js')
      const result = await resolveCollectionSource(sourceRow, req.user!, 2000)
      const count = result.idMeta?.length ?? result.items.length
      return reply.send({
        data: { count, truncated: (result.matchedCount ?? count) > count || count >= 2000 }
      })
    } catch (err) {
      // The driver's text names tables and columns — log it, never send it.
      req.log.warn({ err }, 'queue preview-count failed')
      return reply
        .code(422)
        .send({ error: 'Could not count this source — check its collection and filters.' })
    }
  })

  // ── Outflow (#216): what LEFT this queue recently ────────────────────────
  // For state-scoped collection sources: workflow history rows whose
  // from_state was one of the queue's states and whose to_state is not.
  app.get('/:id/outflow', async (req, reply) => {
    const { id } = req.params as { id: string }
    const days = Math.min(30, Math.max(1, Number((req.query as { days?: string }).days) || 7))
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const sources = (await db('nivaro_queue_sources')
      .where({ queue_id: id, type: 'collection' })
      .select('collection', 'state_values', 'state_mode')) as Array<{
      collection: string | null
      state_values: string | null
      state_mode: string | null
    }>
    const out: Array<Record<string, unknown>> = []
    const since = new Date(Date.now() - days * 86_400_000)
    for (const src of sources) {
      if (!src.collection) continue
      let states: string[] = []
      try {
        const parsed = JSON.parse(src.state_values ?? '[]')
        states = Array.isArray(parsed) ? parsed.map(String).filter((v) => v !== '__none__') : []
      } catch {
        states = []
      }
      if (states.length === 0 || src.state_mode === 'exclude') continue
      const rows = (await db('nivaro_workflow_history as h')
        .join('nivaro_workflow_instances as i', 'i.id', 'h.instance')
        .join('nivaro_workflow_states as fs', 'fs.id', 'h.from_state')
        .join('nivaro_workflow_states as ts', 'ts.id', 'h.to_state')
        .leftJoin('nivaro_users as u', 'u.id', 'h.user')
        .where('i.collection', src.collection)
        .where('h.timestamp', '>=', since)
        .whereIn('fs.key', states)
        .whereNotIn('ts.key', states)
        .orderBy('h.timestamp', 'desc')
        .limit(200)
        .select(
          'i.collection',
          'i.item',
          'h.timestamp',
          'ts.label as to_label',
          'ts.color as to_color',
          db.raw("CONCAT(u.first_name, ' ', u.last_name) as by_name")
        )) as Array<Record<string, unknown>>
      out.push(...rows)
    }
    out.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    const trimmed = out.slice(0, 200)
    // Labels via getLabels-style lookup are heavy — item ids are enough for
    // the panel, which links through to the record.
    return reply.send({ data: { days, count: out.length, rows: trimmed } })
  })

  // GET /:id/trends?days=14 — daily stat snapshots for sparklines/deltas (1–90 days)
  app.get('/:id/trends', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const daysRaw = Number((req.query as { days?: string }).days)
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.floor(daysRaw), 1), 90) : 14
    const since = new Date(Date.now() - days * 86_400_000)

    const scope = (req.query as { scope?: string }).scope === 'mine' ? 'mine' : 'all'
    // Army 11 Q1-1: only snapshots taken under the queue's CURRENT definition are points
    // on the line; a day counted under another one (a state the queue no longer lists)
    // is dropped, for both the queue-wide and the per-owner series.
    const defSources = await queueDefSources(id)
    const defHash = queueDefinitionHash(defSources)
    const queueSnaps = (await db('nivaro_queue_stat_snapshots')
      .where({ queue_id: id })
      .where('snapshot_date', '>=', since)
      .orderBy('snapshot_date', 'asc')
      .select(
        'snapshot_date',
        'total',
        'unowned',
        'sla_warning',
        'sla_breached',
        'at_risk',
        'by_state'
      )) as Array<Record<string, unknown>>
    const dayOf = (d: unknown) =>
      d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10)
    const brokenDays = new Set<string>()
    const fitting = queueSnaps.filter((r) => {
      const ok = snapshotMatchesDefinition(
        parseJson(r.by_state as string) as Record<string, unknown> | null,
        defSources,
        defHash
      )
      if (!ok) brokenDays.add(dayOf(r.snapshot_date))
      return ok
    })

    if (scope === 'mine') {
      // Per-owner series for the REQUESTING user (nivaro_queue_owner_snapshots
      // accumulates from deploy — no retroactive backlog history exists).
      const mineRows = (await db('nivaro_queue_owner_snapshots')
        .where({ queue_id: id, user: req.user!.id })
        .where('snapshot_date', '>=', since)
        .orderBy('snapshot_date', 'asc')
        .select('snapshot_date', 'owned', 'sla_warning', 'sla_breached', 'at_risk')) as Array<
        Record<string, unknown>
      >
      return reply.send({
        data: mineRows
          .filter((r) => !brokenDays.has(dayOf(r.snapshot_date)))
          .map((r) => ({
            snapshot_date: r.snapshot_date,
            total: r.owned,
            unowned: 0,
            sla_warning: r.sla_warning,
            sla_breached: r.sla_breached,
            at_risk: r.at_risk,
            by_state: {}
          }))
      })
    }

    // Army 11 Q2-7: the queue-wide series is resolved as the queue's owner. A viewer
    // whose User Scope narrows it otherwise gets no series (the client then shows no
    // arrows / sparkline) — a delta would be the slice one of them cannot see, and it
    // would hand a scoped person counts of work outside their access.
    if (!(await snapshotsFitViewer(queue, req.user))) {
      return reply.send({ data: [], withheld: 'scope' })
    }
    return reply.send({
      data: fitting.map((r) => ({
        ...r,
        by_state: publicByState(parseJson(r.by_state as string) as Record<string, unknown> | null)
      })),
      ...(brokenDays.size > 0 ? { definition_changed: true } : {})
    })
  })

  // ── Saved queue views ──
  // Visibility mirrors nivaro_saved_views: own views + shared views (role null or
  // matching), all behind canReadQueue for the parent queue.

  // GET /:id/views
  app.get('/:id/views', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const userId = req.user!.id
    const userRole = req.user!.role ?? null
    const rows = (await db('nivaro_queue_views')
      .where({ queue_id: id })
      .where((qb) => {
        qb.where({ user: userId }).orWhere((shared) => {
          shared.where('is_shared', true).andWhere((roleQb) => {
            roleQb.whereNull('role')
            if (userRole) roleQb.orWhere('role', userRole)
          })
        })
      })
      .orderBy('created_at', 'asc')) as Array<Record<string, unknown>>

    return reply.send({
      data: rows.map((r) => ({
        ...r,
        is_shared: !!r.is_shared,
        is_default: !!r.is_default,
        state: parseJson(r.state as string)
      }))
    })
  })

  // POST /:id/views
  app.post('/:id/views', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const body = (req.body ?? {}) as {
      name?: string
      state?: unknown
      is_shared?: boolean
      role?: string | null
      is_default?: boolean
    }
    if (!body.name?.trim()) return reply.code(400).send({ error: 'name is required' })

    // Queue-wide default: owner/admin only, forced shared, single per queue
    const wantsDefault = !!body.is_default
    if (wantsDefault && !req.isAdmin && queue.owner !== req.user!.id) {
      return reply.code(403).send({ error: 'Only the queue owner can set the default view' })
    }
    // Publishing a view to everyone (or to a role) is the queue owner's or an
    // administrator's call, like the default (army 6 L41).
    if (
      (body.is_shared || (body.role != null && body.role !== '')) &&
      !mayShareQueueView(!!req.isAdmin, queue.owner, req.user!.id)
    ) {
      return reply
        .code(403)
        .send({ error: 'Only the queue owner or an administrator can share a view' })
    }
    if (wantsDefault) {
      await db('nivaro_queue_views')
        .where({ queue_id: id, is_default: true })
        .update({ is_default: false })
    }

    const row = await insertReturningRow<Record<string, unknown>>(db, 'nivaro_queue_views', {
      queue_id: id,
      name: body.name.trim(),
      user: req.user!.id,
      is_shared: wantsDefault || !!body.is_shared,
      role: body.role ?? null,
      is_default: wantsDefault,
      state: toJsonStr(wantsDefault ? queueDefaultViewState(body.state) : body.state),
      created_at: new Date()
    })

    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_queue_views',
      item: String(row.id),
      comment: queue.name,
      req
    })

    return reply.code(201).send({
      data: {
        ...row,
        is_shared: !!row.is_shared,
        is_default: !!row.is_default,
        state: parseJson(row.state as string)
      }
    })
  })

  // PATCH /views/:viewId — overwrite a view's state/name/sharing (owner or admin).
  // Lets a viewer save current filters/sort back onto their existing view.
  app.patch('/views/:viewId', async (req, reply) => {
    const { viewId } = req.params as { viewId: string }
    const view = (await db('nivaro_queue_views')
      .where({ id: Number(viewId) })
      .first()) as
      | { id: number; user: string; queue_id: string; is_default?: boolean | number }
      | undefined
    if (!view) return reply.code(404).send({ error: 'Not found' })

    const body = req.body as {
      name?: string
      is_shared?: boolean
      state?: unknown
      is_default?: boolean
    }
    const queueForDefault =
      body.is_default !== undefined
        ? ((await db<QueueRow>('nivaro_queues').where({ id: view.queue_id }).first()) as
            | QueueRow
            | undefined)
        : undefined
    const canEditView = req.isAdmin || view.user === req.user!.id
    const canSetDefault = req.isAdmin || (queueForDefault && queueForDefault.owner === req.user!.id)
    // Setting the queue default on a SHARED view someone else authored is a
    // queue-owner action, not a view edit — allow either authority.
    if (body.is_default !== undefined) {
      if (!canSetDefault)
        return reply.code(403).send({ error: 'Only the queue owner can set the default view' })
    } else if (!canEditView) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const patch: Record<string, unknown> = {}
    if (body.name !== undefined) {
      if (!canEditView) return reply.code(403).send({ error: 'Forbidden' })
      if (!body.name.trim()) return reply.code(400).send({ error: 'name cannot be empty' })
      patch.name = body.name.trim()
    }
    if (body.is_shared !== undefined) {
      if (!canEditView) return reply.code(403).send({ error: 'Forbidden' })
      if (body.is_shared) {
        const q = (queueForDefault ??
          ((await db<QueueRow>('nivaro_queues').where({ id: view.queue_id }).first()) as
            | QueueRow
            | undefined)) as QueueRow | undefined
        if (!mayShareQueueView(!!req.isAdmin, q?.owner ?? null, req.user!.id))
          return reply
            .code(403)
            .send({ error: 'Only the queue owner or an administrator can share a view' })
      }
      patch.is_shared = !!body.is_shared
    }
    if (body.state !== undefined) {
      if (!canEditView) return reply.code(403).send({ error: 'Forbidden' })
      // Writing the state of the queue default (or making it the default in the same
      // call) stores layout only — never the saver's filters or scope tab.
      const isDefault = body.is_default ?? !!view.is_default
      patch.state = toJsonStr(isDefault ? queueDefaultViewState(body.state) : body.state)
    }
    if (body.is_default !== undefined) {
      patch.is_default = !!body.is_default
      if (body.is_default) {
        patch.is_shared = true
        await db('nivaro_queue_views')
          .where({ queue_id: view.queue_id, is_default: true })
          .whereNot({ id: Number(viewId) })
          .update({ is_default: false })
      }
    }
    if (Object.keys(patch).length === 0) {
      return reply.code(400).send({ error: 'nothing to update' })
    }

    await db('nivaro_queue_views')
      .where({ id: Number(viewId) })
      .update(patch)
    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_queue_views',
      item: String(viewId),
      req
    })

    const updated = (await db('nivaro_queue_views')
      .where({ id: Number(viewId) })
      .first()) as {
      id: number
      name: string
      is_shared: boolean
      is_default?: boolean
      state: string | null
    }
    return reply.send({
      data: {
        ...updated,
        is_shared: !!updated.is_shared,
        is_default: !!updated.is_default,
        state: parseJson(updated.state)
      }
    })
  })

  // DELETE /views/:viewId — owner or admin
  app.delete('/views/:viewId', async (req, reply) => {
    const { viewId } = req.params as { viewId: string }
    const view = (await db('nivaro_queue_views')
      .where({ id: Number(viewId) })
      .first()) as { id: number; user: string } | undefined
    if (!view) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && view.user !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    await db('nivaro_queue_views')
      .where({ id: Number(viewId) })
      .delete()
    // Clear any viewers' default-view pref pointing at the deleted view (no FK,
    // so this is a manual cleanup — a stale id would otherwise just never apply).
    await db('nivaro_queue_column_prefs')
      .where({ default_view_id: Number(viewId) })
      .update({ default_view_id: null })
    // Saved-view queue subscriptions (#379): fall back to the whole queue
    // rather than dangling on a deleted view.
    await db('nivaro_notification_subscriptions')
      .where({ queue_view_id: Number(viewId) })
      .update({ queue_view_id: null })
      .catch(() => {})
    await logActivity({
      action: 'delete',
      user: req.user?.id,
      collection: 'nivaro_queue_views',
      item: String(viewId),
      req
    })
    return reply.code(204).send()
  })

  // POST /:id/rematerialize — force a full cache rebuild for an already-materialized
  // queue (owner or admin). Needed to refresh caches built before a ceiling/logic
  // change (e.g. the 20k backfill cap) — nothing else re-enqueues a backfill for a
  // queue that is already materialized. Idempotent: chunks delete-then-insert, and
  // the final step re-marks materialized.
  app.post('/:id/rematerialize', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && queue.owner !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    await enqueueQueueMaterializationBackfill(id)
    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_queues',
      item: String(id),
      comment: 'rematerialize',
      req
    })
    return reply.send({ data: { enqueued: true } })
  })

  // GET /:id/column-prefs — current user's saved visible-columns for this queue
  app.get('/:id/column-prefs', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const pref = await db('nivaro_queue_column_prefs')
      .where({ queue_id: id, user: req.user!.id })
      .first()

    return reply.send({
      data: {
        visible_columns: pref ? (parseJson(pref.visible_columns) as string[]) : null,
        default_view_id: pref?.default_view_id ?? null
      }
    })
  })

  // PUT /:id/default-view — set (or clear, view_id=null) the current user's
  // default saved view for this queue. Applied on load; null = general default.
  app.put('/:id/default-view', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const body = req.body as { view_id?: unknown }
    let viewId: number | null = null
    if (body.view_id != null) {
      if (typeof body.view_id !== 'number' || !Number.isInteger(body.view_id)) {
        return reply.code(400).send({ error: 'view_id must be an integer or null' })
      }
      // The view must exist, belong to this queue, and be readable by the user
      // (own, or shared to everyone / their role) — same visibility as the list.
      const userRole = req.user!.role ?? null
      const view = (await db('nivaro_queue_views')
        .where({ id: body.view_id, queue_id: id })
        .andWhere((qb) => {
          qb.where({ user: req.user!.id }).orWhere((shared) => {
            shared.where('is_shared', true).andWhere((roleQb) => {
              roleQb.whereNull('role')
              if (userRole) roleQb.orWhere('role', userRole)
            })
          })
        })
        .first('id')) as { id: number } | undefined
      if (!view) return reply.code(404).send({ error: 'View not found' })
      viewId = body.view_id
    }

    const existing = await db('nivaro_queue_column_prefs')
      .where({ queue_id: id, user: req.user!.id })
      .first('id')
    if (existing) {
      await db('nivaro_queue_column_prefs')
        .where({ id: existing.id })
        .update({ default_view_id: viewId })
    } else {
      await db('nivaro_queue_column_prefs').insert({
        queue_id: id,
        user: req.user!.id,
        // Legacy NOT NULL column (unread since 2026-07-10) — '[]' placeholder
        visible_columns: '[]',
        default_view_id: viewId
      })
    }

    return reply.send({ data: { default_view_id: viewId } })
  })

  // PUT /:id/column-prefs — upsert current user's visible-columns for this queue
  app.put('/:id/column-prefs', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const body = req.body as { visible_columns?: unknown }
    if (
      !Array.isArray(body.visible_columns) ||
      body.visible_columns.some((c) => typeof c !== 'string')
    ) {
      return reply.code(400).send({ error: 'visible_columns must be an array of strings' })
    }

    const existing = await db('nivaro_queue_column_prefs')
      .where({ queue_id: id, user: req.user!.id })
      .first('id')

    if (existing) {
      await db('nivaro_queue_column_prefs')
        .where({ id: existing.id })
        .update({ visible_columns: toJsonStr(body.visible_columns) })
    } else {
      await db('nivaro_queue_column_prefs').insert({
        queue_id: id,
        user: req.user!.id,
        visible_columns: toJsonStr(body.visible_columns)
      })
    }

    return reply.send({ data: { visible_columns: body.visible_columns } })
  })

  // GET /:id/items?scope=mine|unowned|all|claimed&sort=&filters=&page=&limit= — fan-out worklist
  //   &group_by=<attr>[&group_key=<key>][&group_sums=extra.a,extra.b] — #741: the
  //   response carries `groups` (headers, counts, per-group sums); rows come back
  //   only for group_key, paged like any other request.
  app.get('/:id/items', async (req, reply) => {
    const { id } = req.params as { id: string }
    // One parser for the route and the cache warm's replayed first pages.
    const parsed = parseQueueItemsQuery(req.query as QueueItemsQuery)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    const {
      scope,
      sort,
      filters: parsedFilters,
      group,
      page,
      limit,
      after,
      tail,
      totals
    } = parsed.value

    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    // The same person asking for the same page while it is still being read
    // (two tabs, several dashboard widgets on one poke) shares that one read.
    // Never reused once it has answered, so a refetch after a write is fresh.
    const signal = clientGoneSignal(reply.raw)
    const flightKey = [
      'queue-items',
      currentTenantKey(),
      id,
      req.user!.id,
      req.isAdmin ? 1 : 0,
      JSON.stringify(parsed.value)
    ].join('|')
    const { promise } = singleFlight(
      flightKey,
      ({ signal: shared }) =>
        fetchQueueItems(id, req.user!, scope, {
          sort,
          filters: parsedFilters,
          withUnseen: true,
          group,
          ...(totals ? { totals } : {}),
          ...(page !== undefined ? { page, limit } : {}),
          ...(after !== undefined ? { after } : {}),
          ...(tail ? { tail } : {}),
          readGate: {
            signal: shared,
            onWait: (ms) => gateServerTiming(reply, { waitedMs: ms })
          }
        }),
      { signal }
    )
    const result = await promise
    // Owners who cannot act are marked, so a "No Owners" row naming a
    // suspended person explains itself (army 8 b08-N4). The live path already
    // judged its rows (same rule, no second read); a materialized page is read
    // here. The single-flight result is shared: marking is idempotent.
    await markInactiveOwners(result.items as never)
    // #502: an empty view says WHY — nothing yours vs filtered out vs a
    // source this role cannot read looked identical before.
    const empty =
      result.total === 0
        ? await import('../services/queue-empty.js')
            .then((m) =>
              m.explainEmptyQueue(
                id,
                req.user!,
                !!req.isAdmin,
                scope,
                parsedFilters as Record<string, unknown> | undefined,
                // Scope-only total (stats are never column-filtered): 0 on
                // My Items = the person owns nothing, whatever the filters.
                result.stats?.total ?? null
              )
            )
            .catch(() => null)
        : null
    return reply.send({
      data: result.items,
      ...(result.tail ? { tail: result.tail } : {}),
      ...(result.groups ? { groups: result.groups } : {}),
      // Totals row: over every row of this scope + filters; partial = the live read
      // stopped at the sanity ceiling, so the figures cover the rows it read.
      ...(result.totals ? { totals: result.totals, totals_partial: result.truncated } : {}),
      stats: result.stats,
      filtered_stats: result.filteredStats,
      state_counts: result.stateCounts,
      available_values: result.availableValues,
      truncated: result.truncated,
      total: result.total,
      // #2447 — only when the page was read by cursor; otherwise the client keeps paging by number.
      ...(result.nextCursor !== undefined ? { next_cursor: result.nextCursor } : {}),
      ...(empty ? { empty } : {})
    })
  })

  // GET /:id/totals?scope=&filters=&totals=extra.a,extra.b — the totals row on its own
  // (2026-11-14): the same gated read as /items (canReadQueue, every source read as the
  // viewer through the heavy-read gate, a materialized queue from its cache) with the same
  // scope + column filters, answering sum / count / min / max / avg per column over the
  // whole result, combined across sources, plus the same per collection. The worklist asks
  // for these on its /items read (`totals=`), which costs no second fan-out.
  app.get('/:id/totals', async (req, reply) => {
    const { id } = req.params as { id: string }
    const parsed = parseQueueItemsQuery(req.query as QueueItemsQuery)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    const { scope, filters: parsedFilters, totals } = parsed.value
    if (!totals?.length)
      return reply
        .code(400)
        .send({ error: 'totals must name at least one column (extra.<path>, comma separated)' })
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const signal = clientGoneSignal(reply.raw)
    const flightKey = [
      'queue-totals',
      currentTenantKey(),
      id,
      req.user!.id,
      req.isAdmin ? 1 : 0,
      JSON.stringify({ scope, parsedFilters, totals })
    ].join('|')
    const { promise } = singleFlight(
      flightKey,
      ({ signal: shared }) =>
        fetchQueueItems(id, req.user!, scope, {
          filters: parsedFilters,
          totals,
          page: 1,
          limit: 1,
          readGate: {
            signal: shared,
            onWait: (ms) => gateServerTiming(reply, { waitedMs: ms })
          }
        }),
      { signal }
    )
    const result = await promise
    return reply.send({
      data: result.totals ?? {},
      total: result.total,
      partial: result.truncated
    })
  })

  // GET /:id/workload — items grouped by owner, with each owner's most
  // restrictive max_wip (MIN across every owner-group they belong to that sets one)
  app.get('/:id/workload', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })

    const workload = await fetchQueueWorkload(id, req.user!)
    return reply.send({ data: workload })
  })

  // GET /:id/team — who is on this queue's team (owner-group seats of the workflows its
  // collections are bound to), trimmed to the people the viewer may see in presence, with
  // out-of-office and who covers. Online/away comes from the shared presence read on the client.
  app.get('/:id/team', async (req, reply) => {
    const { id } = req.params as { id: string }
    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    const seated = await seatedUserIds(await queueCollections(id))
    const { visibleToViewer } = await import('./presence.js')
    const visible = await visibleToViewer(req.user!, !!req.isAdmin, seated)
    const { users, delegates } = await loadTeamUsers([...visible])
    const delegateIds = [...delegates.keys()]
    const visibleDelegates = await visibleToViewer(req.user!, !!req.isAdmin, delegateIds)
    return reply.send({
      data: buildTeam(users, delegates, visible, Date.now(), visibleDelegates)
    })
  })

  // POST /:id/claim — self-assign an item within this queue; write-through to the
  // real pipeline instance-owner table when the item has a live workflow instance.
  app.post('/:id/claim', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { source_collection?: string; item_id?: string }
    if (!body.source_collection || !body.item_id) {
      return reply.code(400).send({ error: 'source_collection and item_id are required' })
    }
    if (
      body.source_collection !== 'tasks' &&
      !(await builtinAllowed(body.source_collection, 'claim', req))
    ) {
      return reply.code(403).send({ error: 'Bulk claim is not available to you here' })
    }

    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    if (!queue.claims_enabled) {
      return reply.code(403).send({ error: 'Claiming is disabled for this queue' })
    }

    const { items } = await fetchQueueItems(id, req.user!, 'all')
    const targetKey = `${body.source_collection}:${body.item_id}`
    const found = items.some((i) => `${i.collection}:${i.item_id}` === targetKey)
    if (!found) {
      return reply.code(404).send({ error: 'Item not found in this queue' })
    }

    const existing = await db('nivaro_queue_claims')
      .where({ queue_id: id, source_collection: body.source_collection, item_id: body.item_id })
      .first()
    if (!existing) {
      await db('nivaro_queue_claims').insert({
        queue_id: id,
        source_collection: body.source_collection,
        item_id: body.item_id,
        claimed_by: req.user!.id,
        claimed_at: new Date()
      })
    }

    // Write-through: for sources pointing at a real collection record (everything
    // except 'tasks', whose item_id is a task's own PK, not a business record id),
    // also add the caller as an owner of the record's CURRENT step — under the
    // Pipeline Owners panel's own rule (POST /pipelines/instance/:c/:i/owners):
    // only admins and people who already own that step. Anyone else's claim
    // stays a queue marker; it never makes them an approver.
    if (body.source_collection !== 'tasks') {
      const instance = await findRecordInstance<{
        id: string
        collection: string
        item: string
        template: string
        current_state: string | null
        completed_at: Date | null
      }>(body.source_collection, body.item_id)
      if (instance && (await claimMayOwnStep(req, instance))) {
        const alreadyOwner = await db('nivaro_pipeline_instance_owners')
          .where({ instance: instance.id, user: req.user!.id })
          .where((q) => q.whereNull('state').orWhere('state', instance.current_state))
          .first()
        if (!alreadyOwner) {
          await db('nivaro_pipeline_instance_owners').insert({
            instance: instance.id,
            state: instance.current_state,
            user: req.user!.id,
            added_by: req.user!.id,
            added_at: new Date()
          })
        }
      }
    }

    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_queue_claims',
      item: `${body.source_collection}:${body.item_id}`,
      comment: id,
      req
    })

    broadcastCollectionUpdate(app.io, body.source_collection, body.item_id)

    return reply.code(201).send({ data: { claimed: true } })
  })

  // POST /:id/release — undo a claim, removing the write-through owner grant too
  // (only the grant this claim itself added — added_by=self guards against removing
  // ownership that came from an owner group).
  app.post('/:id/release', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { source_collection?: string; item_id?: string }
    if (!body.source_collection || !body.item_id) {
      return reply.code(400).send({ error: 'source_collection and item_id are required' })
    }
    if (
      body.source_collection !== 'tasks' &&
      !(await builtinAllowed(body.source_collection, 'release', req))
    ) {
      return reply.code(403).send({ error: 'Bulk release is not available to you here' })
    }

    const queue = (await db<QueueRow>('nivaro_queues').where({ id }).first()) as
      | QueueRow
      | undefined
    if (!queue) return reply.code(404).send({ error: 'Not found' })
    if (!canReadQueue(queue, req)) return reply.code(403).send({ error: 'Forbidden' })
    // Deliberately NOT gated on claims_enabled: releasing must stay possible
    // after claiming is turned off, or existing claims (and their
    // pipeline-instance-owner write-through grants) would be stuck forever.

    const { items } = await fetchQueueItems(id, req.user!, 'all')
    const targetKey = `${body.source_collection}:${body.item_id}`
    const found = items.some((i) => `${i.collection}:${i.item_id}` === targetKey)
    if (!found) {
      return reply.code(404).send({ error: 'Item not found in this queue' })
    }

    await db('nivaro_queue_claims')
      .where({
        queue_id: id,
        source_collection: body.source_collection,
        item_id: body.item_id,
        claimed_by: req.user!.id
      })
      .delete()

    // Write-through: remove the write-through owner grant for sources pointing at a
    // real collection record (everything except 'tasks', whose item_id is a task's
    // own PK, not a business record id) — same self-remove rule the Pipeline Owners
    // panel already uses (DELETE /pipelines/instance/:collection/:item/owners).
    // Approvals sources point at a real collection+item just like collection sources
    // do, so they get the same treatment, not an exclusion.
    if (body.source_collection !== 'tasks') {
      const instance = await db('nivaro_workflow_instances')
        .where({ collection: body.source_collection, item: body.item_id })
        .first()
      if (instance) {
        await db('nivaro_pipeline_instance_owners')
          .where({ instance: instance.id, user: req.user!.id, added_by: req.user!.id })
          .delete()
      }
    }

    await logActivity({
      action: 'delete',
      user: req.user?.id,
      collection: 'nivaro_queue_claims',
      item: `${body.source_collection}:${body.item_id}`,
      comment: id,
      req
    })

    broadcastCollectionUpdate(app.io, body.source_collection, body.item_id)

    return reply.code(204).send()
  })
}
