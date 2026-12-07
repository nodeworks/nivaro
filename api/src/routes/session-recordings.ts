import { gunzipSync } from 'node:zlib'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { castBigint } from '../db/dialect/users-ai-config.js'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { dateAdd, nowUtc, qi } from '../db/sql-dialect.js'
import { requireAdmin, requireAdminOrPermission, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { REPLAYS_WATCH } from '../services/core-permissions/admin-abilities.js'
import { hasPartnerTelemetry } from '../services/partner/telemetry-scope.js'
import {
  chainChunks,
  chainMetaOf,
  chainParts,
  chainSummary,
  chunkPlan,
  ensureChainHot,
  laterPartIds,
  readPlannedChunks
} from '../services/session-recording-chain.js'
import { eventsBodyStream, parsedChunks, primeFirst } from '../services/session-replay-chunks.js'
import { replayClientPolicy } from '../services/session-replay-policy.js'
import { buildEventRail, type RailRecording } from '../services/session-replay-rail.js'
import { buildReplayPlan, renderPlaywrightScript } from '../services/session-replay-script.js'
import {
  deleteColdObject,
  ensureRecordingHot,
  purgeColdObjects
} from '../services/session-replay-storage.js'
import {
  appendRecordingEvents,
  CHUNK_BODY_LIMIT,
  endRecording,
  startRecording
} from '../services/telemetry-ingest.js'

type RrwebEventLike = { type: number; timestamp: number; data?: Record<string, unknown> }

/**
 * Session recording (rrweb) — opt-in, privacy-conscious screen replay.
 *
 * Recording only happens when nivaro_settings.session_recording_enabled is
 * on; the admin recorder masks all inputs client-side. Events arrive as
 * ordered JSON chunks (10s cadence) and replay by concatenation. Recordings
 * cap at MAX_BYTES (then mark truncated and refuse further chunks) and purge
 * after RETENTION_DAYS via the daily retention pass.
 */

/** Fallback when the setting is unset or nonsense — the historic value. */

/**
 * Attach restrict-mode scope labels ("Zone 1", "BLT") to recording rows so an
 * admin can see WHO a replay belongs to in access terms, not just by name.
 * One batched resolve per request; decoration only — never fails the list.
 */
async function attachUserScopes(rows: Array<Record<string, unknown>>): Promise<void> {
  try {
    const ids = [...new Set(rows.map((r) => String(r.user ?? '')).filter(Boolean))]
    if (ids.length === 0) return
    const { listScopeDimensions, resolveScopeLabelsForUsers } = await import(
      '../services/user-scopes.js'
    )
    const dims = (await listScopeDimensions()).map((d) => d.name)
    if (dims.length === 0) return
    const resolved = await resolveScopeLabelsForUsers(ids, dims)
    const byUpper = new Map<string, Map<string, string[]>>()
    for (const [uid, perDim] of resolved) byUpper.set(uid.toUpperCase(), perDim)
    for (const r of rows) {
      const perDim = byUpper.get(String(r.user ?? '').toUpperCase())
      if (!perDim) continue
      const labels: string[] = []
      for (const vals of perDim.values()) labels.push(...vals)
      if (labels.length > 0) r.scopes = labels
    }
  } catch {
    // Scope labels are decoration — never fail the recordings list over them.
  }
}

export const RECORDING_RETENTION_DAYS = 7

/**
 * Days to keep recordings, from settings.
 *
 * Clamped to 1–365: zero would delete a recording the moment it was made, and
 * an unbounded value turns a debugging aid into an archive of people working,
 * which is the thing a retention setting exists to prevent.
 */
export async function recordingRetentionDays(): Promise<number> {
  try {
    const row = await db('nivaro_settings')
      .where({ id: 1 })
      .first('session_recording_retention_days')
    const n = Number(row?.session_recording_retention_days)
    if (!Number.isFinite(n) || n <= 0) return RECORDING_RETENTION_DAYS
    return Math.min(Math.max(Math.trunc(n), 1), 365)
  } catch {
    return RECORDING_RETENTION_DAYS
  }
}
// The write path (start, events, end) lives in services/telemetry-ingest.ts — one writer per
// store, shared with the partner telemetry doorway. Re-exported for this file's old importers.
export { clipAppLabel, encodeChunk } from '../services/telemetry-ingest.js'

/** Chunks written before gzip storage are plain JSON — both shapes read. */
export function decodeChunk(stored: string): string {
  if (stored.startsWith('gz:')) {
    return gunzipSync(Buffer.from(stored.slice(3), 'base64')).toString('utf8')
  }
  return stored
}

/** '__none__' in the comma list means rows with no recorded origin. */
function parseOrigins(raw: string | undefined): { list: string[]; includeNull: boolean } {
  const parts = String(raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 20)
  return { list: parts.filter((v) => v !== '__none__'), includeNull: parts.includes('__none__') }
}

function originsClause(raw: string | undefined): { clause: string; binds: string[] } {
  if (!raw) return { clause: '', binds: [] }
  const { list, includeNull } = parseOrigins(raw)
  const parts: string[] = []
  if (list.length > 0) parts.push(`r.origin IN (${list.map(() => '?').join(',')})`)
  if (includeNull) parts.push('r.origin IS NULL')
  if (parts.length === 0) return { clause: '', binds: [] }
  return { clause: `WHERE ${parts.join(' OR ')}`, binds: list }
}

export async function purgeExpiredRecordings(): Promise<void> {
  const days = await recordingRetentionDays()
  const cutoff = new Date(Date.now() - days * 86_400_000)
  // #1411 — cold recordings' objects in the storage driver go with them.
  await purgeColdObjects(cutoff)
  // A rolled-over session goes with its first part: later parts started
  // after the cutoff would otherwise linger, listed nowhere.
  try {
    const heads = (await db('nivaro_session_recordings')
      .where('started_at', '<', cutoff)
      .andWhere('meta', 'like', '%"parts":%')
      .whereNotIn('id', db('nivaro_replay_clips').select('recording'))
      .select('id', 'user')) as Array<{ id: string; user: string }>
    const later = await laterPartIds(heads)
    for (const id of later) await deleteColdObject(id).catch(() => {})
    for (let i = 0; i < later.length; i += 500) {
      await db('nivaro_session_recordings')
        .whereIn('id', later.slice(i, i + 500))
        .whereNotIn('id', db('nivaro_replay_clips').select('recording'))
        .del()
    }
  } catch {
    /* the parts' own started_at retires them in a later pass */
  }
  // A saved library clip (#1415) is its own cut recording, kept until someone
  // deletes the clip — retention purges everything else, its source included.
  await db('nivaro_session_recordings')
    .where('started_at', '<', cutoff)
    .whereNotIn('id', db('nivaro_replay_clips').select('recording'))
    .del()
}

/**
 * List rows of sessions that rolled over get the chain's totals (start of the
 * first part, end and last activity of the newest, summed counts and bytes).
 */
async function withChainTotals(rows: Array<Record<string, unknown>>): Promise<void> {
  for (const row of rows) {
    if (!chainMetaOf(row.meta).parts) continue
    try {
      const parts = await chainParts(String(row.id))
      if (parts.length > 1) Object.assign(row, chainSummary(parts))
    } catch {
      /* the first part's own figures stand */
    }
  }
}

async function recordingEnabled(): Promise<boolean> {
  try {
    const row = await db('nivaro_settings').where({ id: 1 }).first('session_recording_enabled')
    return !!row?.session_recording_enabled
  } catch {
    return false
  }
}

/** Ids of people whose role is an administrator's (their sessions are administrators' only). */
const adminUserIds = () =>
  db('nivaro_users as au')
    .join('nivaro_roles as ar', 'ar.id', 'au.role')
    .where('ar.admin_access', true)
    .select('au.id')

/**
 * What a holder of "Watch session replays" (not an administrator) may watch: never a session
 * recorded under View-as, never an administrator's own session, never a partner portal session
 * (`partner_org_id` set, migration 607: administrators only). A condition on recordings `r`;
 * `partnerColumn` = the column exists (hasPartnerTelemetry).
 */
function holderRecordings(qb: Knex.QueryBuilder, partnerColumn: boolean, alias = 'r'): void {
  qb.whereNull(`${alias}.masquerade_admin`).where((w) =>
    w.whereNull(`${alias}.user`).orWhereNotIn(`${alias}.user`, adminUserIds())
  )
  if (partnerColumn) qb.whereNull(`${alias}.partner_org_id`)
}

/** One recording (any part of a session): may this request watch it? Administrators always. */
export async function mayWatchRecording(req: FastifyRequest, id: string): Promise<boolean> {
  if (req.isAdmin) return true
  const parts = await chainParts(id).catch(() => [])
  const ids = parts.length ? parts.map((p) => String(p.id)) : [id]
  const q = db('nivaro_session_recordings as r').whereIn('r.id', ids).count({ n: '*' })
  holderRecordings(q, await hasPartnerTelemetry('nivaro_session_recordings'))
  const row = (await q.first()) as { n?: number | string } | undefined
  // Every part must pass (a session is watched whole).
  return Number(row?.n ?? 0) === ids.length
}

/**
 * Only administrators see that an administrator was viewing as the person (gotchas: View-as):
 * a holder of "Watch session replays" reads the recording as the person's own.
 */
function withoutViewAsAdmin(req: FastifyRequest, rec: Record<string, unknown>): void {
  if (req.isAdmin) return
  delete rec.masquerade_admin
  delete rec.masquerade_admin_name
}

export async function sessionRecordingRoutes(app: FastifyInstance) {
  // The reads (list, people, one recording, its events and rail) open to holders of "Watch
  // session replays"; delete, the Playwright export, clips, shares and settings stay with
  // administrators.
  const watchReplays = requireAdminOrPermission(REPLAYS_WATCH)
  // Recorder asks whether it should run at all
  app.get('/enabled', { preHandler: requireAuth }, async (_req, reply) => {
    const row = await db('nivaro_settings')
      .where({ id: 1 })
      .first('session_recording_enabled', 'error_replay_enabled')
    return reply.send({
      data: {
        enabled: !!row?.session_recording_enabled,
        // Error-clip buffer mode: record into a rolling in-memory buffer,
        // upload only when an error is reported (see migration 210).
        error_replay: !!(row as { error_replay_enabled?: unknown } | undefined)
          ?.error_replay_enabled,
        // #1361 masking rules (and the cost policy) the recorders apply.
        ...(await replayClientPolicy())
      }
    })
  })

  app.post<{
    Body: {
      app?: string
      origin?: string
      clip?: boolean
      /** #1377 — why the clip was cut: 'error' (default) or 'support'. */
      clip_kind?: string
      /** #1371 — the single-use token a `replay:record` signal carried. */
      auto_token?: string
      meta?: Record<string, unknown>
    }
  }>('/start', { preHandler: requireAuth }, async (req, reply) => {
    const started = await startRecording(req.body, {
      referer: typeof req.headers.referer === 'string' ? req.headers.referer : '',
      stamp: { userId: req.user!.id, masqueradeAdminId: req.masqueradeAdminId ?? null },
      allowFull: recordingEnabled,
      allowClip: async () => {
        const row = await db('nivaro_settings').where({ id: 1 }).first('error_replay_enabled')
        return !!(row as { error_replay_enabled?: unknown } | undefined)?.error_replay_enabled
      }
    })
    if ('refused' in started)
      return reply
        .code(409)
        .send(
          started.refused === 'cap'
            ? { error: started.error, reason: 'daily_cap' }
            : { error: started.error }
        )
    return reply.send({ data: { id: started.id } })
  })

  app.post<{
    Params: { id: string }
    // route / build / retries: #1368 cost attribution and failure counts.
    Body: { seq?: number; events?: unknown[]; route?: string; build?: string; retries?: number }
  }>(
    '/:id/events',
    { preHandler: requireAuth, bodyLimit: CHUNK_BODY_LIMIT },
    async (req, reply) => {
      const done = await appendRecordingEvents(req.params.id, req.body, {
        stamp: { userId: req.user!.id, masqueradeAdminId: req.masqueradeAdminId ?? null },
        onRollOverError: (err, recording) =>
          req.log.warn({ err, recording }, 'session recording roll-over failed')
      })
      if (!('refused' in done)) return reply.send({ data: done })
      switch (done.refused) {
        case 'bad_request':
          return reply.code(400).send({ error: 'seq and events[] are required' })
        case 'not_found':
          return reply.code(404).send({ error: 'Recording not found' })
        // army6 M54: a tab that switched to View-as keeps uploading to the admin's recording:
        // nothing stored, not a failure either (never shows on Integrations › Inbound).
        case 'view_as':
          return reply.code(204).send()
        case 'forbidden':
          return reply.code(403).send({ error: 'Forbidden' })
        case 'closed':
          return reply.code(409).send({ error: 'Recording is closed' })
        // #1368 — the instance's daily byte cap: the recorder stops on this 409.
        case 'daily_cap':
          return reply.code(409).send({ error: 'Daily recording cap reached', reason: 'daily_cap' })
        case 'too_large':
          return reply.code(413).send({ error: 'Chunk too large' })
        case 'size_cap':
          return reply.code(409).send({ error: 'Recording size cap reached', reason: 'size_cap' })
      }
    }
  )

  app.post<{ Params: { id: string } }>(
    '/:id/end',
    { preHandler: requireAuth },
    async (req, reply) => {
      // The recorder names the id it started with; a rolled-over session ends in its newest part.
      const done = await endRecording(req.params.id, {
        stamp: { userId: req.user!.id },
        mayEndAny: !!req.isAdmin
      })
      if ('refused' in done)
        return done.refused === 'not_found'
          ? reply.code(404).send({ error: 'Recording not found' })
          : reply.code(403).send({ error: 'Forbidden' })
      return reply.send({ data: { ended: true } })
    }
  )

  // ── Admin: list + replay + delete ──────────────────────────────────────────

  /**
   * People aggregate — the rail must reflect EVERYONE with recordings, not
   * whoever owns the newest 50 rows: one heavy recorder (dev automation, a
   * power user) previously flooded the first page and every other person
   * "disappeared" from the list.
   */
  app.get<{ Querystring: { origins?: string } }>(
    '/people',
    { preHandler: watchReplays },
    async (req, reply) => {
      const origins = originsClause(req.query.origins)
      const U = qi(db, 'user')
      // A holder: no View-as session, no administrator's session (holderRecordings, in SQL).
      // Partner portal sessions are administrators' only (migration 607).
      const partnerSql =
        !req.isAdmin && (await hasPartnerTelemetry('nivaro_session_recordings'))
          ? ' AND r.partner_org_id IS NULL'
          : ''
      const holderSql = req.isAdmin
        ? ''
        : `r.masquerade_admin IS NULL AND (r.${U} IS NULL OR r.${U} NOT IN (SELECT au.id FROM nivaro_users au JOIN nivaro_roles ar ON ar.id = au.role WHERE ar.admin_access = ?))${partnerSql}`
      const clause = holderSql
        ? origins.clause
          ? `${origins.clause.replace(/^WHERE /, 'WHERE (')}) AND ${holderSql}`
          : `WHERE ${holderSql}`
        : origins.clause
      const binds: Array<string | boolean> = holderSql ? [...origins.binds, true] : origins.binds
      const rows = rawRows<Record<string, unknown>>(
        await db.raw(
          `SELECT r.${U} AS ${U},
                LTRIM(RTRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) AS user_name,
                SUM(CASE WHEN r.meta LIKE '%"chain":"%' THEN 0 ELSE 1 END) AS recording_count,
                SUM(${castBigint(db, 'r.byte_size')}) AS total_bytes,
                MAX(COALESCE(r.last_event_at, r.started_at)) AS last_active,
                MAX(CASE WHEN r.ended_at IS NULL AND r.last_event_at > ${dateAdd(db, 'minute', -2, nowUtc(db))} THEN 1 ELSE 0 END) AS live
         FROM nivaro_session_recordings r
         LEFT JOIN nivaro_users u ON u.id = r.${U}
         ${clause}
         GROUP BY r.${U}, u.first_name, u.last_name
         ORDER BY last_active DESC`,
          binds
        )
      )
      return reply.send({
        data: rows.map((r) => ({
          ...r,
          recording_count: Number(r.recording_count ?? 0),
          total_bytes: Number(r.total_bytes ?? 0),
          live: Number(r.live ?? 0)
        }))
      })
    }
  )

  /** Distinct recording origins with counts — feeds the environment filter. */
  app.get('/origins', { preHandler: watchReplays }, async (req, reply) => {
    const partnerColumn = await hasPartnerTelemetry('nivaro_session_recordings')
    const rows = await db('nivaro_session_recordings as r')
      .modify((qb) => {
        if (!req.isAdmin) holderRecordings(qb, partnerColumn)
      })
      .groupBy('r.origin')
      .count({ c: '*' })
      .select('r.origin as origin')
    return reply.send({ data: rows })
  })

  app.get<{ Querystring: { user?: string; page?: string; origins?: string; sort?: string } }>(
    '/',
    { preHandler: watchReplays },
    async (req, reply) => {
      const page = Math.max(1, Number(req.query.page) || 1)
      const limit = 50
      const q = db('nivaro_session_recordings as r')
        .leftJoin('nivaro_users as u', 'r.user', 'u.id')
        .leftJoin('nivaro_users as ma', 'r.masquerade_admin', 'ma.id')
        // ?sort=active (#1358): most active time first; unmeasured rows last.
        .modify((qb) => {
          if (req.query.sort === 'active') qb.orderByRaw('COALESCE(r.active_ms, -1) DESC')
        })
        .orderBy('r.started_at', 'desc')
        .select(
          'r.id',
          'r.user',
          'r.app',
          'r.origin',
          'r.meta',
          'r.masquerade_admin',
          'r.started_at',
          'r.ended_at',
          'r.last_event_at',
          'r.event_count',
          'r.byte_size',
          'r.truncated',
          'r.active_ms',
          'r.chapter_count',
          db.raw(
            "LTRIM(RTRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) as user_name"
          ),
          db.raw(
            "LTRIM(RTRIM(CONCAT(COALESCE(ma.first_name, ''), ' ', COALESCE(ma.last_name, '')))) as masquerade_admin_name"
          )
        )
      if (req.query.user) q.where('r.user', req.query.user)
      if (!req.isAdmin) holderRecordings(q, await hasPartnerTelemetry('nivaro_session_recordings'))
      // A rolled-over session lists once, as its first part with the chain's totals.
      q.where((qb) => {
        qb.whereNull('r.meta').orWhere('r.meta', 'not like', '%"chain":"%')
      })
      if (req.query.origins) {
        const { list, includeNull } = parseOrigins(req.query.origins)
        q.where((qb) => {
          if (list.length > 0) qb.whereIn('r.origin', list)
          if (includeNull) {
            if (list.length > 0) qb.orWhereNull('r.origin')
            else qb.whereNull('r.origin')
          }
        })
      }
      const rows = await q.offset((page - 1) * limit).limit(limit)
      await withChainTotals(rows)
      await attachUserScopes(rows)
      for (const r of rows) withoutViewAsAdmin(req, r)
      return reply.send({ data: rows, page })
    }
  )

  /**
   * One recording's header row, list-shape. The deep link ("Watch replay of
   * this error", the chat online list) must play a recording even when it is
   * off the first page or hidden by the list's filters — matching only
   * against loaded rows silently landed on the bare list.
   */
  app.get<{ Params: { id: string } }>('/:id', { preHandler: watchReplays }, async (req, reply) => {
    if (!(await mayWatchRecording(req, req.params.id)))
      return reply.code(404).send({ error: 'Not found' })
    // Any part of a rolled-over session opens the session (its first part).
    const parts = await chainParts(req.params.id)
    const headId = parts[0]?.id ?? req.params.id
    const rec = (await db('nivaro_session_recordings as r')
      .leftJoin('nivaro_users as u', 'r.user', 'u.id')
      .leftJoin('nivaro_users as ma', 'r.masquerade_admin', 'ma.id')
      .where('r.id', headId)
      .first(
        'r.id',
        'r.user',
        'r.app',
        'r.origin',
        'r.masquerade_admin',
        'r.started_at',
        'r.ended_at',
        'r.last_event_at',
        'r.event_count',
        'r.byte_size',
        'r.truncated',
        'r.active_ms',
        'r.chapter_count',
        db.raw(
          "LTRIM(RTRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) as user_name"
        ),
        db.raw(
          "LTRIM(RTRIM(CONCAT(COALESCE(ma.first_name, ''), ' ', COALESCE(ma.last_name, '')))) as masquerade_admin_name"
        )
      )) as Record<string, unknown> | undefined
    if (!rec) return reply.code(404).send({ error: 'Not found' })
    if (parts.length > 1) Object.assign(rec, chainSummary(parts))
    await attachUserScopes([rec])
    withoutViewAsAdmin(req, rec)
    return reply.send({ data: rec })
  })

  /**
   * The same recording as a runnable Playwright script — watch a reported
   * problem happen in a real browser instead of reading a description of it.
   * Admin-only, like every other read here: a recording is someone's session.
   */
  app.get<{ Params: { id: string } }>(
    '/:id/playwright',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const rec = (await db('nivaro_session_recordings as r')
        .leftJoin('nivaro_users as u', 'u.id', 'r.user')
        .where('r.id', req.params.id)
        .first('r.id', 'r.started_at', 'u.first_name', 'u.last_name', 'u.email')) as
        | Record<string, unknown>
        | undefined
      if (!rec) return reply.code(404).send({ error: 'Not found' })
      // #1411 — a cold recording is loaded back from storage first. A
      // rolled-over session is read whole, every part in order.
      const parts = await chainParts(req.params.id)
      const hot = await ensureChainHot(parts, { wait: true })
      if (hot.state === 'failed') {
        return reply.code(502).send({ error: 'Could not load this recording from storage' })
      }

      const chunks = await chainChunks(parts)
      const events: RrwebEventLike[] = []
      // The script is built from the events themselves, so they are parsed — one chunk at
      // a time, the event loop free in between; a corrupt chunk is skipped (a partial
      // replay beats none).
      for await (const parsed of parsedChunks(chunks)) {
        if (!Array.isArray(parsed)) continue
        for (const e of parsed) events.push(e as RrwebEventLike)
      }
      if (events.length === 0) return reply.code(404).send({ error: 'No events' })

      const plan = buildReplayPlan(events)
      const who =
        [rec.first_name, rec.last_name].filter(Boolean).join(' ') || (rec.email as string) || null
      const script = renderPlaywrightScript(plan, {
        id: String(rec.id),
        user: who,
        startedAt: rec.started_at ? new Date(rec.started_at as string).toISOString() : null
      })
      await logActivity({
        action: 'session-recording-export',
        collection: 'nivaro_session_recordings',
        item: String(rec.id),
        user: req.user?.id,
        comment: `playwright script: ${plan.steps.length} step(s), ${plan.maskedInputs} masked input(s)`,
        req
      })
      return reply
        .header('content-type', 'text/plain; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="replay-${String(rec.id).slice(0, 8)}.spec.ts"`
        )
        .send(script)
    }
  )

  app.get<{ Params: { id: string }; Querystring: { after_seq?: string } }>(
    '/:id/events',
    { preHandler: watchReplays },
    async (req, reply) => {
      if (!(await mayWatchRecording(req, req.params.id)))
        return reply.code(404).send({ error: 'Not found' })
      // ?after_seq= powers live-follow: the player fetches only chunks newer
      // than what it already holds and feeds them into a liveMode Replayer.
      const afterSeq = Number(req.query?.after_seq)
      const incremental = Number.isFinite(afterSeq)
      // #1411 — a cold recording answers 202 while it loads from storage;
      // the player polls and says "Loading from storage…". A rolled-over
      // session (any part's id) is read whole, as one recording: its parts in
      // order, their copied openings skipped, its seqs continuing across parts.
      const parts = await chainParts(req.params.id)
      const hot =
        parts.length > 1 ? await ensureChainHot(parts) : await ensureRecordingHot(req.params.id)
      if (hot.state === 'loading') {
        return reply.code(202).send({ data: { status: 'loading_from_storage' } })
      }
      if (hot.state === 'failed') {
        return reply.code(502).send({ error: 'Could not load this recording from storage' })
      }
      // Which chunks, and how big: their text is not read yet. A big recording is 75–100 MB
      // of JSON; parsing and re-stringifying it here held the whole process for a second or
      // more (2026-11-12, services/session-replay-chunks.ts). The answer is the same JSON,
      // written as a stream: each chunk's text joined as stored, read from the database a
      // batch at a time and only as fast as the caller takes it.
      const plan = await chunkPlan(
        parts.length > 1 ? parts.map((p) => p.id) : [req.params.id],
        incremental ? { afterSeq } : {}
      )
      if (plan.length === 0) {
        // Incremental polls with nothing new are a normal empty answer.
        if (incremental) return reply.send({ data: { events: [], last_seq: afterSeq } })
        return reply.code(404).send({ error: 'No events' })
      }
      // The first batch is read before the answer starts, so a database failure is still an
      // ordinary error answer. No heavy-read slot: nothing is held between batches, and a
      // slot kept for as long as a slow caller reads would starve the reads the gate is for.
      const chunks = await primeFirst(readPlannedChunks(plan))
      // A stream, so the compression plugin compresses it as it goes (brotli or gzip, as
      // before) and Fastify ends the read when the caller leaves.
      return reply
        .type('application/json; charset=utf-8')
        .send(eventsBodyStream(chunks, plan[plan.length - 1].seq))
    }
  )

  /**
   * #1356 — what else this person's tab did while the recording ran: API
   * requests (with status), client errors, admin route changes and workflow
   * transitions, as markers for the player's event rail. Admin-only like
   * every read here; no activity row, like /:id/events.
   */
  app.get<{ Params: { id: string } }>(
    '/:id/events-rail',
    { preHandler: watchReplays },
    async (req, reply) => {
      if (!(await mayWatchRecording(req, req.params.id)))
        return reply.code(404).send({ error: 'Not found' })
      const rec = (await db('nivaro_session_recordings')
        .where({ id: req.params.id })
        .first('id', 'user', 'app', 'started_at', 'ended_at', 'last_event_at')) as
        | RailRecording
        | undefined
      if (!rec) return reply.code(404).send({ error: 'Not found' })
      // A rolled-over session's rail spans every part.
      const parts = await chainParts(req.params.id)
      if (parts.length > 1) {
        const s = chainSummary(parts)
        Object.assign(rec, {
          started_at: s.started_at,
          ended_at: s.ended_at,
          last_event_at: s.last_event_at
        })
      }
      return reply.send({ data: await buildEventRail(rec) })
    }
  )

  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      // A rolled-over session goes whole: every part, each part's object.
      const parts = await chainParts(req.params.id)
      const ids = parts.length > 1 ? parts.map((p) => p.id) : [req.params.id]
      for (const id of ids) await deleteColdObject(id) // #1411 — its object in storage, if cold
      if (ids.length > 1) await db('nivaro_session_recordings').whereIn('id', ids).del()
      else await db('nivaro_session_recordings').where({ id: req.params.id }).del()
      await logActivity({
        action: 'session-recording-delete',
        collection: 'nivaro_session_recordings',
        item: req.params.id,
        user: req.user?.id,
        req
      })
      return reply.send({ data: { deleted: true } })
    }
  )
}
