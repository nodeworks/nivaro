import { randomUUID } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { castBigint } from '../db/dialect/users-ai-config.js'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { dateAdd, nowUtc, qi } from '../db/sql-dialect.js'
import { requireAdmin, requireAdminOrPermission, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { REPLAYS_WATCH } from '../services/core-permissions/admin-abilities.js'
import {
  chainChunks,
  chainHasSeq,
  chainMetaOf,
  chainParts,
  chainSummary,
  chunkPlan,
  endChain,
  ensureChainHot,
  laterPartIds,
  newestPart,
  type PartRow,
  readPlannedChunks,
  rollOver,
  rollsOver
} from '../services/session-recording-chain.js'
import { eventsBodyStream, parsedChunks, primeFirst } from '../services/session-replay-chunks.js'
import { chunkMeta, dailyCapStatus, noteChunk } from '../services/session-replay-cost.js'
import { scheduleReplayIndex } from '../services/session-replay-index.js'
import { replayClientPolicy } from '../services/session-replay-policy.js'
import { buildEventRail, type RailRecording } from '../services/session-replay-rail.js'
import { buildReplayPlan, renderPlaywrightScript } from '../services/session-replay-script.js'
import { recordChunkStats } from '../services/session-replay-stats.js'
import {
  deleteColdObject,
  ensureRecordingHot,
  purgeColdObjects
} from '../services/session-replay-storage.js'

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
const MAX_BYTES = 15_000_000 // 15MB STORED (gzip) per recording ≈ 100MB+ of raw events
/**
 * Raw (decoded) size of one chunk. An rrweb full snapshot of a heavy page (a
 * record form with grids, a queue table) runs 2–6MB on its own, and the old
 * 1.5MB cap — plus Fastify's 2MB body limit in front of it — 413'd the
 * snapshot, which the client read as fatal and stopped recording for the rest
 * of the session. Chunks are gzip-stored (`gz:` + base64), so the per-recording
 * cap counts compressed bytes.
 */
const MAX_CHUNK = 8_000_000
const CHUNK_BODY_LIMIT = 9_000_000

export function encodeChunk(json: string): string {
  return `gz:${gzipSync(Buffer.from(json, 'utf8')).toString('base64')}`
}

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

/** #1371 — the signal an auto-record token was minted for (consumed), or null. */
async function autoStartSignal(token: unknown, userId: string): Promise<string | null> {
  const { autoTokenStore, consumeAutoToken } = await import('../services/replay-auto-signals.js')
  return consumeAutoToken(await autoTokenStore(), token, userId)
}

/** A clip's app label, from an allowlist — never the caller's free text. */
export function clipAppLabel(kind: unknown): 'error-clip' | 'support-clip' {
  return kind === 'support' ? 'support-clip' : 'error-clip'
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
 * recorded under View-as, never an administrator's own session. A condition on recordings `r`.
 */
function holderRecordings(qb: Knex.QueryBuilder, alias = 'r'): void {
  qb.whereNull(`${alias}.masquerade_admin`).where((w) =>
    w.whereNull(`${alias}.user`).orWhereNotIn(`${alias}.user`, adminUserIds())
  )
}

/** One recording (any part of a session): may this request watch it? Administrators always. */
export async function mayWatchRecording(req: FastifyRequest, id: string): Promise<boolean> {
  if (req.isAdmin) return true
  const parts = await chainParts(id).catch(() => [])
  const ids = parts.length ? parts.map((p) => String(p.id)) : [id]
  const q = db('nivaro_session_recordings as r').whereIn('r.id', ids).count({ n: '*' })
  holderRecordings(q)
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
    // A clip start is gated by the error-replay bit, not the full-recording
    // bit — clips exist precisely so operators can keep continuous
    // recording OFF and still get the last minute before an error.
    const isClip = req.body?.clip === true
    // #1371 — an auto recording (rage click, dead clicks, monitor, breaker)
    // runs while recording is off, but only with the server's own token.
    const autoSignal =
      req.body?.auto_token != null ? await autoStartSignal(req.body.auto_token, req.user!.id) : null
    if (req.body?.auto_token != null && !autoSignal) {
      return reply.code(409).send({ error: 'Auto-record token is invalid or used' })
    }
    if (autoSignal) {
      // allowed: the token was minted for this person and this signal
    } else if (isClip) {
      const row = await db('nivaro_settings').where({ id: 1 }).first('error_replay_enabled')
      if (!(row as { error_replay_enabled?: unknown } | undefined)?.error_replay_enabled) {
        return reply.code(409).send({ error: 'Error replay is disabled' })
      }
    } else if (!(await recordingEnabled())) {
      return reply.code(409).send({ error: 'Session recording is disabled' })
    }
    // #1368 — today's byte cap reached: nothing new starts until tomorrow (UTC).
    if ((await dailyCapStatus()).reached) {
      return reply.code(409).send({ error: 'Daily recording cap reached', reason: 'daily_cap' })
    }
    const id = randomUUID()
    const appLabel = autoSignal
      ? `auto:${autoSignal}`
      : isClip
        ? clipAppLabel(req.body?.clip_kind)
        : typeof req.body?.app === 'string'
          ? req.body.app.slice(0, 100)
          : null
    // Where this happened. Taken from the client's own origin, falling back
    // to the request's host — a recording whose environment is unknown is
    // hard to act on, and the referer is the closest thing we have.
    const claimed = typeof req.body?.origin === 'string' ? req.body.origin.slice(0, 255) : ''
    const referer = typeof req.headers.referer === 'string' ? req.headers.referer : ''
    const origin =
      claimed ||
      (() => {
        try {
          return referer ? new URL(referer).origin : ''
        } catch {
          return ''
        }
      })() ||
      null
    // Client environment (OS/browser via UA, screen, viewport, dpr, locale,
    // timezone) — allowlisted keys, each value capped; junk shapes drop.
    const META_KEYS = [
      'user_agent',
      'platform',
      'screen',
      'viewport',
      'dpr',
      'language',
      'timezone'
    ] as const
    let meta: string | null = null
    if (req.body?.meta && typeof req.body.meta === 'object') {
      const clean: Record<string, string> = {}
      for (const k of META_KEYS) {
        const v = (req.body.meta as Record<string, unknown>)[k]
        if (v != null && (typeof v === 'string' || typeof v === 'number')) {
          clean[k] = String(v).slice(0, k === 'user_agent' ? 400 : 80)
        }
      }
      if (Object.keys(clean).length > 0) meta = JSON.stringify(clean)
    }
    await db('nivaro_session_recordings').insert({
      id,
      user: req.user!.id,
      app: appLabel,
      origin,
      meta,
      // Masquerade context: this recording shows the ADMIN driving, not the
      // account it's attributed to — the list must say so.
      masquerade_admin: req.masqueradeAdminId ?? null,
      started_at: new Date(),
      last_event_at: new Date()
    })
    return reply.send({ data: { id } })
  })

  app.post<{
    Params: { id: string }
    // route / build / retries: #1368 cost attribution and failure counts.
    Body: { seq?: number; events?: unknown[]; route?: string; build?: string; retries?: number }
  }>(
    '/:id/events',
    { preHandler: requireAuth, bodyLimit: CHUNK_BODY_LIMIT },
    async (req, reply) => {
      const { seq, events } = req.body ?? {}
      const meta = chunkMeta(req.body)
      if (!Array.isArray(events) || events.length === 0 || typeof seq !== 'number') {
        return reply.code(400).send({ error: 'seq and events[] are required' })
      }
      let rec = (await db('nivaro_session_recordings').where({ id: req.params.id }).first()) as
        | (PartRow & { byte_size: number; truncated: boolean; ended_at: Date | null })
        | undefined
      if (!rec) return reply.code(404).send({ error: 'Recording not found' })
      // army6 M54: a tab that started recording as the admin and then switched to
      // View-as keeps uploading to the admin's recording. Nothing is stored (the
      // recording belongs to someone else), but it is not a failure either: 204,
      // so it never shows on Integrations › Inbound as a refused call.
      if (rec.user !== req.user!.id && req.masqueradeAdminId) return reply.code(204).send()
      // Only the recording's own user appends to it
      if (rec.user !== req.user!.id) return reply.code(403).send({ error: 'Forbidden' })
      // A recording that rolled over (./services/session-recording-chain): the
      // recorder still posts to the id it knows; its chunks go to the newest part.
      const chain = rec.ended_at ? await chainParts(rec.id) : [rec]
      const newest = chain[chain.length - 1]
      if (newest && newest.id !== rec.id && !newest.ended_at && !newest.truncated) {
        rec = newest as typeof rec
      }
      if (rec.truncated || rec.ended_at) {
        noteChunk('closed', meta)
        return reply.code(409).send({ error: 'Recording is closed' })
      }

      // Recorders retry a chunk under the SAME seq (#1369) — after a timeout
      // whose request actually landed, or a pagehide keepalive copy the next
      // page sends again. A seq this recording already holds is a success
      // that adds nothing: no second row, no bytes counted twice. After a
      // roll-over the first copy may sit in an earlier part.
      const existing =
        chain.length > 1
          ? await chainHasSeq(
              chain.map((p) => p.id),
              seq
            )
          : await db('nivaro_session_events').where({ recording: rec.id, seq }).first('id')
      if (existing) {
        noteChunk('duplicate', meta)
        return reply.send({ data: { ok: true, duplicate: true } })
      }
      // #1368 — the instance's daily byte cap: the recorder stops on this 409.
      if ((await dailyCapStatus()).reached) {
        noteChunk('daily_cap', meta)
        return reply.code(409).send({ error: 'Daily recording cap reached', reason: 'daily_cap' })
      }

      const payload = JSON.stringify(events)
      if (payload.length > MAX_CHUNK) {
        noteChunk('too_large', meta)
        return reply.code(413).send({ error: 'Chunk too large' })
      }
      const stored = encodeChunk(payload)
      if (rec.byte_size + stored.length > MAX_BYTES) {
        // Full: the session goes on in the chain's next part, nothing lost and
        // nothing for the recorder to notice. A one-shot clip still stops here.
        const next = rollsOver(rec.app)
          ? await rollOver(rec, { maxRawBytes: MAX_CHUNK }).catch((err) => {
              req.log.warn({ err, recording: rec?.id }, 'session recording roll-over failed')
              return null
            })
          : null
        if (next) {
          rec = { ...rec, id: next.id, byte_size: next.byte_size, ended_at: null, truncated: false }
        } else {
          // Another request rolled it over (or ended it) first.
          const newestNow = rollsOver(rec.app) ? await newestPart(rec.id) : null
          if (newestNow && newestNow.id !== rec.id && !newestNow.ended_at) {
            rec = newestNow as typeof rec
          } else {
            await db('nivaro_session_recordings')
              .where({ id: rec.id })
              .update({ truncated: true, ended_at: new Date() })
            noteChunk('size_cap', meta)
            return reply.code(409).send({ error: 'Recording size cap reached', reason: 'size_cap' })
          }
        }
      }

      await db('nivaro_session_events').insert({
        recording: rec.id,
        seq,
        events: stored,
        created_at: new Date()
      })
      await db('nivaro_session_recordings')
        .where({ id: rec.id })
        .update({
          last_event_at: new Date(),
          event_count: db.raw('event_count + ?', [events.length]),
          byte_size: db.raw('byte_size + ?', [stored.length])
        })
      // #1374 / #1372 — routes, records, field names and selectors touched;
      // queued, so the upload never waits on it (services/session-replay-index.ts).
      scheduleReplayIndex(rec.id, seq, events)
      await recordChunkStats(rec.id, events)
      noteChunk('accepted', meta, stored.length)
      return reply.send({ data: { ok: true } })
    }
  )

  app.post<{ Params: { id: string } }>(
    '/:id/end',
    { preHandler: requireAuth },
    async (req, reply) => {
      const rec = await db('nivaro_session_recordings').where({ id: req.params.id }).first()
      if (!rec) return reply.code(404).send({ error: 'Recording not found' })
      if (rec.user !== req.user!.id && !req.isAdmin) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      // The recorder names the id it started with; a rolled-over session ends
      // in its newest part.
      await endChain(req.params.id)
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
      const holderSql = req.isAdmin
        ? ''
        : `r.masquerade_admin IS NULL AND (r.${U} IS NULL OR r.${U} NOT IN (SELECT au.id FROM nivaro_users au JOIN nivaro_roles ar ON ar.id = au.role WHERE ar.admin_access = ?))`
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
    const rows = await db('nivaro_session_recordings as r')
      .modify((qb) => {
        if (!req.isAdmin) holderRecordings(qb)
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
      if (!req.isAdmin) holderRecordings(q)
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
