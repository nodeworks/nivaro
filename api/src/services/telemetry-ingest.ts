import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { NIVARO_VERSION } from '../version.js'
import { CLIENT_HEADER, parseClientHeader } from './client-version.js'
import { crashKind, fromBrowserExtension } from './crash-signature.js'
import { recordCrash } from './crash-tracking.js'
import { navColumns } from './reload-stats.js'
import {
  chainHasSeq,
  chainParts,
  endChain,
  newestPart,
  type PartRow,
  rollOver,
  rollsOver
} from './session-recording-chain.js'
import { chunkMeta, dailyCapStatus, noteChunk } from './session-replay-cost.js'
import { scheduleReplayIndex } from './session-replay-index.js'
import { recordChunkStats } from './session-replay-stats.js'
import { normalizeApp, normalizeScreenPath } from './traffic-client-facts.js'
import { parseBrowser, screenClass } from './traffic-inspect/people-ux-logic.js'
import { overWindowLimit } from './windowed-limit.js'

/**
 * One writer per telemetry store. The browser collectors (RUM, crash reports, session replay,
 * page views) reach these stores through two doorways — the internal routes (routes/rum.ts,
 * session-recordings.ts, analytics.ts, issues.ts) and the partner telemetry doorway
 * (routes/partner/telemetry.ts) — and both call the functions here, so the filtering, caps and
 * columns are written once.
 *
 * Every function takes a `stamp`: who the row is written for. An internal stamp (no
 * `partnerOrgId`) writes exactly what the internal routes always wrote. A partner stamp
 * (`partnerOrgId` = the signed-in partner caller's organisation, set by the partner doorway from
 * `req.partnerCaller`, never from a body):
 *  - writes `partner_org_id` on the row (migration 607; skipped while the column is missing, so an
 *    unmigrated database keeps writing, untagged);
 *  - forces the app label to PARTNER_TELEMETRY_APP whatever the body says (a recording CLIP keeps
 *    its allowlisted clip label, which decides whether it rolls over);
 *  - for anything addressed by id (a recording, a page view), requires the row to be the same
 *    person's AND the same organisation's, else it is "not found".
 */

/** The app label every partner telemetry row carries. */
export const PARTNER_TELEMETRY_APP = 'partner-portal'

export type TelemetryStamp = {
  userId: string
  app?: string | null
  /** The partner organisation the row belongs to (partner doorway only). */
  partnerOrgId?: string | null
  /** View-as: the administrator driving the session. */
  masqueradeAdminId?: string | null
}

const ORG_COLUMN = 'partner_org_id'

/** The `partner_org_id` value to write on `table` for this stamp, or null (internal, or the
 *  column is missing on this database). */
async function orgTag(table: string, stamp: TelemetryStamp | undefined): Promise<string | null> {
  const org = stamp?.partnerOrgId
  if (!org) return null
  return (await hasColumn(table, ORG_COLUMN)) ? String(org) : null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const orgColumns = (tag: string | null): Record<string, string> =>
  tag ? { [ORG_COLUMN]: tag } : {}

// ─── RUM ─────────────────────────────────────────────────────────────────────

const RUM_MAX_EVENTS = 20
/** Widget rows (#1353) ride existing columns — no migration. route = `widget:<catalog key>@<ROLE UUID>`
 *  (`@-` with no role), ttfb_ms = fetch, fcp_ms = paint, duration_ms = fetch + paint. */
const WIDGET_KEY = /^[A-Za-z0-9._:-]{1,80}$/
const ROLE_ID = /^[0-9A-F-]{36}$/
const widgetRoute = (e: Record<string, unknown>): string | null => {
  if (typeof e.widget !== 'string' || !WIDGET_KEY.test(e.widget)) return null
  const role =
    typeof e.role === 'string' && ROLE_ID.test(e.role.toUpperCase()) ? e.role.toUpperCase() : '-'
  return `widget:${e.widget}@${role}`
}
const NUM = (v: unknown, cap = 600_000): number | null => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= cap ? Math.round(n) : null
}

/**
 * Store one batch of browser timings (at most 20). Answers how many rows were kept and whether
 * the batch held a frustration signal (a rage click, else a dead-click burst) — the CALLER decides
 * whether that asks the person's browser to record (the internal route does; partners never).
 */
export async function ingestRum(
  events: unknown,
  ctx: { userAgent?: string; stamp: TelemetryStamp }
): Promise<{ accepted: number; frustrated: 'rage' | 'dead' | null }> {
  const partner = !!ctx.stamp.partnerOrgId
  const first = (Array.isArray(events) ? (events as Array<Record<string, unknown>>) : []).slice(
    0,
    RUM_MAX_EVENTS
  )
  // A partner batch drops entries that are not objects (the partner doorway answers its fixed
  // envelope, never a 500 for junk); the internal route keeps its behaviour as it was.
  const list = partner ? first.filter((e) => !!e && typeof e === 'object') : first
  // #2191 — browser, OS and a width class ride each row (migration 453; skipped until it lands).
  const device = (await hasColumn('nivaro_rum_events', 'browser'))
    ? parseBrowser(ctx.userAgent)
    : null
  // Realtime idea 15 — how the page was reached (migration 530; skipped until it lands).
  const navOn = await hasColumn('nivaro_rum_events', 'nav_type')
  const tag = await orgTag('nivaro_rum_events', ctx.stamp)
  const rows = list
    .filter(
      (e) =>
        (e.kind === 'widget' && widgetRoute(e) !== null && NUM(e.fetch_ms) !== null) ||
        (typeof e.route === 'string' &&
          (e.kind === 'load' || e.kind === 'route' || e.kind === 'rage' || e.kind === 'dead'))
    )
    .map((e) => {
      if (e.kind !== 'widget') return e
      const fetch = NUM(e.fetch_ms) ?? 0
      const paint = NUM(e.paint_ms) ?? 0
      return {
        ...e,
        route: widgetRoute(e) as string,
        ttfb_ms: fetch,
        fcp_ms: paint,
        lcp_ms: null,
        duration_ms: fetch + paint
      }
    })
    .map((e) => ({
      route: String(e.route).slice(0, 300),
      kind: e.kind,
      ttfb_ms: NUM(e.ttfb_ms),
      fcp_ms: NUM(e.fcp_ms),
      lcp_ms: NUM(e.lcp_ms),
      duration_ms: NUM(e.duration_ms),
      app: partner ? PARTNER_TELEMETRY_APP : typeof e.app === 'string' ? e.app.slice(0, 100) : null,
      user: ctx.stamp.userId || null,
      created_at: new Date(),
      ...(device
        ? {
            browser: device.browser.slice(0, 40),
            os: device.os.slice(0, 30),
            screen: screenClass(e.vw)
          }
        : {}),
      ...(navOn ? navColumns(e, NIVARO_VERSION) : {}),
      ...orgColumns(tag)
    }))
  if (rows.length > 0)
    await db('nivaro_rum_events')
      .insert(rows)
      .catch(() => {})
  const frustrated = rows.some((r) => r.kind === 'rage')
    ? 'rage'
    : rows.some((r) => r.kind === 'dead')
      ? 'dead'
      : null
  return { accepted: rows.length, frustrated }
}

// ─── Session replay ──────────────────────────────────────────────────────────

const MAX_BYTES = 15_000_000 // 15MB STORED (gzip) per recording ≈ 100MB+ of raw events
/**
 * Raw (decoded) size of one chunk. An rrweb full snapshot of a heavy page (a record form with
 * grids, a queue table) runs 2–6MB on its own, and the old 1.5MB cap — plus Fastify's 2MB body
 * limit in front of it — 413'd the snapshot, which the client read as fatal and stopped
 * recording for the rest of the session. Chunks are gzip-stored (`gz:` + base64), so the
 * per-recording cap counts compressed bytes.
 */
export const MAX_CHUNK = 8_000_000
/** The events routes' body limit (internal and partner). */
export const CHUNK_BODY_LIMIT = 9_000_000

export function encodeChunk(json: string): string {
  return `gz:${gzipSync(Buffer.from(json, 'utf8')).toString('base64')}`
}

/** A clip's app label, from an allowlist — never the caller's free text. */
export function clipAppLabel(kind: unknown): 'error-clip' | 'support-clip' {
  return kind === 'support' ? 'support-clip' : 'error-clip'
}

/** #1371 — the signal an auto-record token was minted for (consumed), or null. */
async function autoStartSignal(token: unknown, userId: string): Promise<string | null> {
  const { autoTokenStore, consumeAutoToken } = await import('./replay-auto-signals.js')
  return consumeAutoToken(await autoTokenStore(), token, userId)
}

type StartBody = {
  app?: string
  origin?: string
  clip?: boolean
  /** #1377 — why the clip was cut: 'error' (default) or 'support'. */
  clip_kind?: string
  /** #1371 — the single-use token a `replay:record` signal carried. */
  auto_token?: string
  meta?: Record<string, unknown>
}

/** Client environment keys a recording keeps (OS/browser via UA, screen, viewport, dpr, locale,
 *  timezone) — allowlisted, each value capped; junk shapes drop. */
const META_KEYS = [
  'user_agent',
  'platform',
  'screen',
  'viewport',
  'dpr',
  'language',
  'timezone'
] as const

/**
 * Start a recording. `allowFull` / `allowClip` say whether continuous recording / an error clip
 * may start now (asked only for the kind requested); an auto recording (#1371) needs the server's
 * own single-use token instead. Refusals carry the internal route's exact text.
 */
export async function startRecording(
  body: unknown,
  ctx: {
    referer?: string
    stamp: TelemetryStamp
    allowFull: () => Promise<boolean>
    allowClip: () => Promise<boolean>
  }
): Promise<{ id: string } | { refused: 'off' | 'cap' | 'token'; error: string }> {
  const b = (body && typeof body === 'object' ? body : {}) as StartBody
  // A clip start is gated by the error-replay bit, not the full-recording bit — clips exist
  // precisely so operators can keep continuous recording OFF and still get the last minute
  // before an error.
  const isClip = b.clip === true
  // #1371 — an auto recording (rage click, dead clicks, monitor, breaker) runs while recording
  // is off, but only with the server's own token.
  const autoSignal =
    b.auto_token != null ? await autoStartSignal(b.auto_token, ctx.stamp.userId) : null
  if (b.auto_token != null && !autoSignal)
    return { refused: 'token', error: 'Auto-record token is invalid or used' }
  if (autoSignal) {
    // allowed: the token was minted for this person and this signal
  } else if (isClip) {
    if (!(await ctx.allowClip())) return { refused: 'off', error: 'Error replay is disabled' }
  } else if (!(await ctx.allowFull())) {
    return { refused: 'off', error: 'Session recording is disabled' }
  }
  // #1368 — today's byte cap reached: nothing new starts until tomorrow (UTC).
  if ((await dailyCapStatus()).reached)
    return { refused: 'cap', error: 'Daily recording cap reached' }
  const id = randomUUID()
  const partner = !!ctx.stamp.partnerOrgId
  const appLabel = autoSignal
    ? `auto:${autoSignal}`
    : isClip
      ? clipAppLabel(b.clip_kind)
      : partner
        ? PARTNER_TELEMETRY_APP
        : typeof b.app === 'string'
          ? b.app.slice(0, 100)
          : null
  // Where this happened. Taken from the client's own origin, falling back to the request's host
  // — a recording whose environment is unknown is hard to act on, and the referer is the closest
  // thing we have.
  const claimed = typeof b.origin === 'string' ? b.origin.slice(0, 255) : ''
  const referer = ctx.referer ?? ''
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
  let meta: string | null = null
  if (b.meta && typeof b.meta === 'object') {
    const clean: Record<string, string> = {}
    for (const k of META_KEYS) {
      const v = (b.meta as Record<string, unknown>)[k]
      if (v != null && (typeof v === 'string' || typeof v === 'number')) {
        clean[k] = String(v).slice(0, k === 'user_agent' ? 400 : 80)
      }
    }
    if (Object.keys(clean).length > 0) meta = JSON.stringify(clean)
  }
  const tag = await orgTag('nivaro_session_recordings', ctx.stamp)
  await db('nivaro_session_recordings').insert({
    id,
    user: ctx.stamp.userId,
    app: appLabel,
    origin,
    meta,
    // Masquerade context: this recording shows the ADMIN driving, not the account it's
    // attributed to — the list must say so.
    masquerade_admin: ctx.stamp.masqueradeAdminId ?? null,
    started_at: new Date(),
    last_event_at: new Date(),
    ...orgColumns(tag)
  })
  return { id }
}

type RecordingRow = PartRow & {
  byte_size: number
  truncated: boolean
  ended_at: Date | null
  partner_org_id?: string | null
}

/** A recording row a partner stamp may address: the same person and (where the column exists)
 *  the same organisation. An internal stamp is judged by the caller's own rules. */
async function partnerOwns(rec: RecordingRow, stamp: TelemetryStamp): Promise<boolean> {
  if (String(rec.user) !== String(stamp.userId)) return false
  const tag = await orgTag('nivaro_session_recordings', stamp)
  if (tag === null) return true
  return String(rec.partner_org_id ?? '').toLowerCase() === tag.toLowerCase()
}

export type AppendRefusal =
  | 'bad_request'
  | 'not_found'
  | 'forbidden'
  | 'view_as'
  | 'closed'
  | 'daily_cap'
  | 'too_large'
  | 'size_cap'

/**
 * Append one chunk of rrweb events to a recording (the newest part of a rolled-over session).
 * Refusals: bad_request (no seq/events), not_found, forbidden (another person's — internal only;
 * a partner stamp answers not_found for another person's or another organisation's), view_as (a
 * tab that switched to View-as keeps posting to the admin's recording: nothing stored, not a
 * failure), closed, daily_cap, too_large, size_cap.
 */
export async function appendRecordingEvents(
  id: string,
  body: unknown,
  ctx: { stamp: TelemetryStamp; onRollOverError?: (err: unknown, recording: string) => void }
): Promise<{ ok: true; duplicate?: boolean } | { refused: AppendRefusal }> {
  const b = (body && typeof body === 'object' ? body : {}) as {
    seq?: unknown
    events?: unknown
  }
  const { seq, events } = b
  const meta = chunkMeta(body as never)
  if (!Array.isArray(events) || events.length === 0 || typeof seq !== 'number')
    return { refused: 'bad_request' }
  let rec = (await db('nivaro_session_recordings').where({ id }).first()) as
    | RecordingRow
    | undefined
  if (!rec) return { refused: 'not_found' }
  const partner = !!ctx.stamp.partnerOrgId
  if (partner) {
    if (!(await partnerOwns(rec, ctx.stamp))) return { refused: 'not_found' }
  } else {
    // army6 M54: a tab that started recording as the admin and then switched to View-as keeps
    // uploading to the admin's recording. Nothing is stored (the recording belongs to someone
    // else), but it is not a failure either.
    if (rec.user !== ctx.stamp.userId && ctx.stamp.masqueradeAdminId) return { refused: 'view_as' }
    // Only the recording's own user appends to it
    if (rec.user !== ctx.stamp.userId) return { refused: 'forbidden' }
  }
  // A recording that rolled over (./session-recording-chain): the recorder still posts to the id
  // it knows; its chunks go to the newest part.
  const chain = rec.ended_at ? await chainParts(rec.id) : [rec]
  const newest = chain[chain.length - 1]
  if (newest && newest.id !== rec.id && !newest.ended_at && !newest.truncated) {
    rec = newest as RecordingRow
  }
  if (rec.truncated || rec.ended_at) {
    noteChunk('closed', meta)
    return { refused: 'closed' }
  }

  // Recorders retry a chunk under the SAME seq (#1369) — after a timeout whose request actually
  // landed, or a pagehide keepalive copy the next page sends again. A seq this recording already
  // holds is a success that adds nothing: no second row, no bytes counted twice. After a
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
    return { ok: true, duplicate: true }
  }
  // #1368 — the instance's daily byte cap: the recorder stops on it.
  if ((await dailyCapStatus()).reached) {
    noteChunk('daily_cap', meta)
    return { refused: 'daily_cap' }
  }

  const payload = JSON.stringify(events)
  if (payload.length > MAX_CHUNK) {
    noteChunk('too_large', meta)
    return { refused: 'too_large' }
  }
  const stored = encodeChunk(payload)
  if (rec.byte_size + stored.length > MAX_BYTES) {
    // Full: the session goes on in the chain's next part, nothing lost and nothing for the
    // recorder to notice. A one-shot clip still stops here. A partner session's next part keeps
    // its organisation.
    const tag = await orgTag('nivaro_session_recordings', ctx.stamp)
    const current = rec
    const next = rollsOver(current.app)
      ? await rollOver(current, {
          maxRawBytes: MAX_CHUNK,
          ...(tag ? { partnerOrgId: tag } : {})
        }).catch((err) => {
          ctx.onRollOverError?.(err, current.id)
          return null
        })
      : null
    if (next) {
      rec = { ...rec, id: next.id, byte_size: next.byte_size, ended_at: null, truncated: false }
    } else {
      // Another request rolled it over (or ended it) first.
      const newestNow = rollsOver(rec.app) ? await newestPart(rec.id) : null
      if (newestNow && newestNow.id !== rec.id && !newestNow.ended_at) {
        rec = newestNow as RecordingRow
      } else {
        await db('nivaro_session_recordings')
          .where({ id: rec.id })
          .update({ truncated: true, ended_at: new Date() })
        noteChunk('size_cap', meta)
        return { refused: 'size_cap' }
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
  // #1374 / #1372 — routes, records, field names and selectors touched; queued, so the upload
  // never waits on it (./session-replay-index.ts).
  scheduleReplayIndex(rec.id, seq, events)
  await recordChunkStats(rec.id, events)
  noteChunk('accepted', meta, stored.length)
  return { ok: true }
}

/**
 * End a recording (a rolled-over session ends in its newest part). The recording's own person
 * ends it; `mayEndAny` (an internal administrator) ends anyone's. A partner stamp needs the same
 * person AND organisation, and answers not_found otherwise.
 */
export async function endRecording(
  id: string,
  ctx: { stamp: TelemetryStamp; mayEndAny?: boolean }
): Promise<{ ended: true } | { refused: 'not_found' | 'forbidden' }> {
  const rec = (await db('nivaro_session_recordings').where({ id }).first()) as
    | RecordingRow
    | undefined
  if (!rec) return { refused: 'not_found' }
  if (ctx.stamp.partnerOrgId) {
    if (!(await partnerOwns(rec, ctx.stamp))) return { refused: 'not_found' }
  } else if (rec.user !== ctx.stamp.userId && !ctx.mayEndAny) {
    return { refused: 'forbidden' }
  }
  await endChain(id)
  return { ended: true }
}

// ─── Page views ──────────────────────────────────────────────────────────────

export type PageViewBody = {
  sessionId: string
  userId?: string | null
  userEmail?: string | null
  userName?: string | null
  pageUrl: string
  pageTitle?: string | null
  referrer?: string | null
  deviceType?: string | null
  previousViewId?: number | null
  previousDuration?: number | null
}

/** A beacon string trimmed to what is stored (never refuse the beacon for a long value). */
function clip(v: string | null | undefined, max: number): string | null {
  if (v == null) return null
  const s = String(v)
  return s.length > max ? s.slice(0, max) : s
}

/**
 * Store one page view (and close the previous one's duration). Without a stamp the body's
 * user fields are stored as sent (the public tracker: self-reported). With a stamp the person is
 * the stamp's (user id) and `who`'s (email, name) — the body's user fields are never read — and
 * the previous view is closed only when it is the same session, person and organisation.
 */
export async function insertPageView(
  body: PageViewBody,
  ctx: {
    ip?: string | null
    userAgent?: string | null
    stamp?: TelemetryStamp
    who?: { email: string | null; name: string | null }
  }
): Promise<{ id: number }> {
  const b = body
  const stamp = ctx.stamp
  const tag = await orgTag('nivaro_page_views', stamp)
  // Only a whole-number id reaches the integer id column (the routes refuse anything else).
  if (b.previousViewId && Number.isInteger(b.previousViewId) && b.previousDuration != null) {
    const q = db('nivaro_page_views').where({ id: b.previousViewId }).whereNull('duration_seconds')
    if (stamp) {
      q.where({ session_id: b.sessionId, user_id: stamp.userId })
      if (tag) q.where(ORG_COLUMN, tag)
    }
    await q.update({
      duration_seconds: Math.min(Math.max(0, Math.round(b.previousDuration)), 86400)
    })
  }

  // Without a stamp, user_id / user_email / user_name are client-asserted — same pattern as
  // presence ping. They cannot be verified for public tracker requests. Surface as
  // "self-reported" in the admin UI rather than treating as authoritative.
  const person = stamp
    ? {
        user_id: stamp.userId,
        user_email: ctx.who?.email ?? null,
        user_name: ctx.who?.name ?? null
      }
    : { user_id: b.userId ?? null, user_email: b.userEmail ?? null, user_name: b.userName ?? null }
  const [idRow] = await db('nivaro_page_views')
    .insert({
      session_id: b.sessionId.slice(0, 64),
      ...person,
      page_url: clip(b.pageUrl, 2048) ?? '',
      page_title: b.pageTitle ?? null,
      referrer: clip(b.referrer, 2048),
      device_type: b.deviceType ?? null,
      ip: ctx.ip ?? null,
      user_agent: (ctx.userAgent ?? '').slice(0, 500) || null,
      viewed_at: new Date(),
      ...orgColumns(tag)
      // MSSQL/tedious returns row count on bare insert — OUTPUT the identity
    })
    .returning('id')
  const id = typeof idRow === 'object' ? (idRow as { id: number }).id : idRow
  return { id: id as number }
}

/**
 * Record how long a page was open. The session id must match the stored row (a random caller
 * knowing an id cannot change another session's duration); with a stamp the person and
 * organisation must match too. True when a row was updated.
 */
export async function closePageView(
  id: number,
  body: { sessionId: string; duration: number },
  ctx: { stamp?: TelemetryStamp } = {}
): Promise<boolean> {
  const q = db('nivaro_page_views')
    .where({ id: Number(id), session_id: body.sessionId })
    .whereNull('duration_seconds')
  if (ctx.stamp) {
    q.where({ user_id: ctx.stamp.userId })
    const tag = await orgTag('nivaro_page_views', ctx.stamp)
    if (tag) q.where(ORG_COLUMN, tag)
  }
  const n = await q.update({ duration_seconds: Math.round(body.duration) })
  return Number(n) > 0
}

// ─── Front-end crashes ───────────────────────────────────────────────────────

function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name])
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** True when this person has sent too many crash reports (a minute window, then a day). */
export async function crashReportsOverLimit(
  redis: Parameters<typeof overWindowLimit>[0],
  userId: string
): Promise<boolean> {
  const who = userId.toLowerCase() || '-'
  if (
    await overWindowLimit(
      redis,
      `crash-report:m:${who}`,
      envLimit('CRASH_REPORTS_PER_MINUTE', 20),
      60
    )
  )
    return true
  return overWindowLimit(
    redis,
    `crash-report:d:${who}`,
    envLimit('CRASH_REPORTS_PER_DAY', 200),
    86_400
  )
}

type CrashBody = {
  message?: string
  name?: string
  stack?: string
  url?: string
  kind?: string
  app?: string
  screen?: string
  release?: string
  recording_id?: string
  recording_offset_ms?: number
}

/** What a filed crash puts on the Traffic Map ticker (#1181). */
export type FiledCrash = {
  issue_id: number | null
  recording_id: string | null
  offset_ms: number | null
  message: string
}

/**
 * File one front-end crash report (error boundaries, window errors, unhandled rejections;
 * packages/shared lib/crash-report.ts), grouped by signature + screen + release into one issue
 * (./crash-tracking.ts). Answers the status the route sends: 400 (no message), 429 (over the
 * person's report limit, bare), 204 (filed, or quietly dropped: a browser extension's own error,
 * a tab in browser chaos mode). `filed` is set only when a report reached the issue log.
 */
export async function ingestClientCrash(
  body: unknown,
  ctx: { headers: Record<string, unknown>; stamp: TelemetryStamp; redis: unknown }
): Promise<{ status: 204 | 400 | 429; error?: string; filed?: FiledCrash }> {
  const b = (body && typeof body === 'object' ? body : {}) as CrashBody
  if (typeof b.message !== 'string' || !b.message.trim())
    return { status: 400, error: 'message is required' }
  // A replay link that is not a recording id is refused before any read (a malformed value
  // must never reach a uuid column: Postgres would fail the statement).
  if (
    b.recording_id != null &&
    !(typeof b.recording_id === 'string' && UUID_RE.test(b.recording_id))
  )
    return { status: 400, error: 'recording_id must be a recording id' }
  // A browser extension's own script failing is not the app's crash.
  if (fromBrowserExtension(b.stack)) return { status: 204 }
  // #2840 — a crash in a tab running browser chaos mode was provoked on purpose (the client marks
  // its error reports while chaos is on): not a bug to file.
  if (ctx.headers['x-nivaro-client-chaos']) return { status: 204 }
  // Reports are untrusted: per person at most CRASH_REPORTS_PER_MINUTE a minute and
  // CRASH_REPORTS_PER_DAY a day reach the issue log (and so the source mapping and the alert).
  // Over the limit answers a bare 429 — the browser reporter drops failures quietly.
  if (
    await crashReportsOverLimit(
      ctx.redis as Parameters<typeof overWindowLimit>[0],
      String(ctx.stamp.userId ?? '')
    )
  )
    return { status: 429 }
  // The replay link is caller-supplied — accept only a uuid-shaped id, and only one that exists
  // AND belongs to the reporting user (and, for a partner, their organisation), or a client could
  // attach someone else's recording to an issue.
  let recordingId: string | null = null
  if (typeof b.recording_id === 'string') {
    const q = db('nivaro_session_recordings').where({
      id: b.recording_id,
      user: ctx.stamp.userId ?? ''
    })
    if (ctx.stamp.partnerOrgId) {
      const tag = await orgTag('nivaro_session_recordings', ctx.stamp)
      if (tag) q.where(ORG_COLUMN, tag)
    }
    const rec = await q.first('id')
    if (rec) recordingId = b.recording_id
  }
  // Explicit null must STAY null (a clip has no offset — the whole clip is the context);
  // Number(null) is 0, which would claim precision the link does not have.
  const recordingOffsetMs =
    recordingId && b.recording_offset_ms != null && Number.isFinite(Number(b.recording_offset_ms))
      ? Math.max(0, Math.floor(Number(b.recording_offset_ms)))
      : null
  // Which front end, screen and build: the report's own fields first (the tab may have moved
  // on), the page-context headers every request carries next. All untrusted, all normalised.
  const header = (name: string) => {
    const v = ctx.headers[name]
    return Array.isArray(v) ? v[0] : v
  }
  const partner = !!ctx.stamp.partnerOrgId
  const appName = partner
    ? PARTNER_TELEMETRY_APP
    : (normalizeApp(b.app) ?? normalizeApp(header('x-nivaro-app')) ?? 'app')
  const screen =
    normalizeScreenPath(b.screen) ??
    normalizeScreenPath(header('x-nivaro-page')) ??
    normalizeScreenPath(b.url) ??
    'unknown'
  const bodyRelease =
    typeof b.release === 'string' ? b.release.replace(/[^\w.+@-]/g, '').slice(0, 60) : ''
  const release =
    parseClientHeader(ctx.headers[CLIENT_HEADER] as never)?.build ?? (bodyRelease || 'unknown')
  const { issueId } = await recordCrash({
    app: appName,
    release,
    kind: crashKind(b.kind),
    screen,
    name: typeof b.name === 'string' ? b.name : null,
    message: b.message,
    stack: typeof b.stack === 'string' ? b.stack : null,
    userId: ctx.stamp.userId ?? null,
    recordingId,
    recordingOffsetMs,
    ...(partner ? { partnerOrgId: String(ctx.stamp.partnerOrgId) } : {})
  })
  return {
    status: 204,
    filed: {
      issue_id: issueId,
      recording_id: recordingId,
      offset_ms: recordingOffsetMs,
      message: b.message.trim().slice(0, 160)
    }
  }
}
