import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../../db/index.js'
import { authenticate } from '../../middleware/authenticate.js'
import {
  PARTNER_ERROR_STATUS,
  PartnerRefusal,
  partnerErrorBody
} from '../../services/partner/errors.js'
import {
  firePartnerReplaySignal,
  takePartnerAutoToken
} from '../../services/partner/replay-auto.js'
import { countPartnerTelemetry } from '../../services/partner/telemetry-limit.js'
import {
  type PartnerTelemetrySettings,
  partnerTelemetryFor
} from '../../services/partner/telemetry-settings.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { replayClientPolicy } from '../../services/session-replay-policy.js'
import {
  appendRecordingEvents,
  CHUNK_BODY_LIMIT,
  closePageView,
  endRecording,
  ingestClientCrash,
  ingestRum,
  insertPageView,
  PARTNER_TELEMETRY_APP,
  type PageViewBody,
  startRecording,
  type TelemetryStamp
} from '../../services/telemetry-ingest.js'
import { requirePartnerCaller } from './guard.js'

/**
 * The partner telemetry doorway (/api/partner/telemetry/*): what the partner portal's collectors
 * send — RUM timings, crash reports, session replay and page views — written through the same
 * ingest functions the internal routes use (services/telemetry-ingest.ts), so there is one writer
 * per store.
 *
 * Every row is written for the signed-in partner caller: user = the caller, partner_org_id = the
 * caller's organisation (req.partnerCaller.orgId) and app = PARTNER_TELEMETRY_APP. No body or
 * query key can name another person, organisation or app. A recording or page view addressed by
 * id must be the caller's own, in their organisation, else NOT_FOUND.
 *
 * The workspace's telemetry switches (nivaro_partner_workspaces.telemetry) decide what is kept;
 * a switch that is off answers quietly (accepted 0 / 204 / enabled false), never an error the
 * portal would show.
 *
 * Its own budget: authenticate → requirePartnerCaller → partnerTelemetryRateLimit (600 per 5 min
 * per person), never the shared partner API budget (partnerCallerChain), in either direction.
 */

const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

/** preHandler (after requirePartnerCaller): the per-person telemetry budget, fail closed. */
export async function partnerTelemetryRateLimit(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.partnerCaller?.userId ?? req.user?.id
  if (!userId) return reply.code(PARTNER_ERROR_STATUS.NOT_FOUND).send(partnerErrorBody('NOT_FOUND'))
  const redis = (req.server as { redis?: FastifyRequest['server']['redis'] }).redis
  const over = await countPartnerTelemetry(redis, String(userId))
  if (over) return reply.code(PARTNER_ERROR_STATUS[over]).send(partnerErrorBody(over))
}

/** The preHandlers of every telemetry route (`partnerHostOnly` already ran as the route's
 *  onRequest hook, index.ts). NOT partnerCallerChain: telemetry has its own budget. */
export const partnerTelemetryChain = [authenticate, requirePartnerCaller, partnerTelemetryRateLimit]

function callerOf(req: FastifyRequest): PartnerCaller {
  const caller = req.partnerCaller
  if (!caller || !req.user?.id) throw refuse('NOT_FOUND')
  return caller
}

/** The stamp every row of this request is written with: the caller, their org, the fixed app. */
const stampOf = (caller: PartnerCaller): TelemetryStamp => ({
  userId: caller.userId,
  partnerOrgId: caller.orgId,
  app: PARTNER_TELEMETRY_APP
})

const settingsOf = (caller: PartnerCaller): Promise<PartnerTelemetrySettings> =>
  partnerTelemetryFor(caller.workspaceId)

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** A body that is an object whose keys are all in `allowed`; INVALID otherwise. */
function strictBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body == null) return {}
  if (!isObject(body)) throw refuse('INVALID')
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw refuse('INVALID')
  return body
}

const optString = (v: unknown, max: number): boolean =>
  v === undefined || v === null || (typeof v === 'string' && v.length <= max)
const optNumber = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v))

const RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function recordingIdOf(req: FastifyRequest): string {
  const id = String((req.params as { id?: unknown }).id ?? '')
  if (!RECORDING_ID.test(id)) throw refuse('NOT_FOUND')
  return id
}

/** The instance's own replay switches (nivaro_settings), as /session-recordings/enabled reads. */
async function instanceReplay(): Promise<{ full: boolean; clip: boolean }> {
  const row = (await db('nivaro_settings')
    .where({ id: 1 })
    .first('session_recording_enabled', 'error_replay_enabled')) as
    | { session_recording_enabled?: unknown; error_replay_enabled?: unknown }
    | undefined
  return { full: !!row?.session_recording_enabled, clip: !!row?.error_replay_enabled }
}

/** Whether the workspace lets a signal start an auto recording (#1371): follow (the instance's
 *  replay_auto_signals still decides) or full. `errors` keeps error clips only and `off` nothing,
 *  so neither takes a multi-minute auto recording (final review M-3). */
function autoRecordAllowed(s: PartnerTelemetrySettings): boolean {
  return s.replay === 'follow' || s.replay === 'full'
}

/** What the workspace's `replay` setting allows: follow = the instance's switches. */
async function replayAllowed(
  s: PartnerTelemetrySettings
): Promise<{ full: boolean; clip: boolean }> {
  switch (s.replay) {
    case 'off':
      return { full: false, clip: false }
    case 'errors':
      return { full: false, clip: true }
    case 'full':
      return { full: true, clip: true }
    default:
      return instanceReplay()
  }
}

const START_KEYS = ['app', 'origin', 'clip', 'clip_kind', 'meta', 'auto'] as const
const EVENT_KEYS = ['seq', 'events', 'route', 'build', 'retries'] as const
const PAGEVIEW_KEYS = [
  'sessionId',
  'pageUrl',
  'pageTitle',
  'referrer',
  'deviceType',
  'previousViewId',
  'previousDuration'
] as const
const PAGEVIEW_CLOSE_KEYS = ['sessionId', 'duration'] as const

export async function telemetryRoutes(app: FastifyInstance): Promise<void> {
  const pre = partnerTelemetryChain

  // ─── RUM ──────────────────────────────────────────────────────────────────

  app.post('/telemetry/rum', { preHandler: pre }, async (req) => {
    const caller = callerOf(req)
    if (!(await settingsOf(caller)).rum) return { data: { accepted: 0 } }
    const body = isObject(req.body) ? req.body : {}
    const { accepted, frustrated } = await ingestRum(body.events, {
      userAgent: req.headers['user-agent'],
      stamp: stampOf(caller)
    })
    // #1371 for partners: a rage click or a dead-click burst asks THIS person's portal to record
    // the next minutes (instance rules: replay_auto_signals, cooldown, hourly cap), unless the
    // workspace switched replay off or to error clips only (services/partner/replay-auto.ts).
    if (frustrated && autoRecordAllowed(await settingsOf(caller)))
      void firePartnerReplaySignal(caller, frustrated === 'rage' ? 'rage-click' : 'dead-click')
    return { data: { accepted } }
  })

  // The shared collector also sends these two; the portal has no live record forms, so they are
  // accepted and dropped.
  app.post('/telemetry/rum/screen-timing', { preHandler: pre }, async (req, reply) => {
    callerOf(req)
    return reply.code(204).send()
  })
  app.post('/telemetry/realtime/missed-updates', { preHandler: pre }, async (req, reply) => {
    callerOf(req)
    return reply.code(204).send()
  })

  // ─── Crash reports ───────────────────────────────────────────────────────

  app.post('/telemetry/crash', { preHandler: pre }, async (req, reply) => {
    const caller = callerOf(req)
    if (!isObject(req.body)) throw refuse('INVALID')
    if (typeof req.body.message !== 'string' || !req.body.message.trim()) throw refuse('INVALID')
    if (!(await settingsOf(caller)).crash) return reply.code(204).send()
    const done = await ingestClientCrash(req.body, {
      headers: req.headers as Record<string, unknown>,
      stamp: stampOf(caller),
      redis: app.redis
    })
    if (done.status === 400) throw refuse('INVALID')
    // Over the person's crash report limit: a bare 429 the reporter drops quietly.
    if (done.status === 429) return reply.code(429).send()
    if (done.filed) (req as unknown as { __nvrClientCrash?: unknown }).__nvrClientCrash = done.filed
    return reply.code(204).send()
  })

  // ─── Session replay ──────────────────────────────────────────────────────

  app.get('/telemetry/replay/enabled', { preHandler: pre }, async (req) => {
    const caller = callerOf(req)
    const [allowed, policy] = await Promise.all([
      settingsOf(caller).then(replayAllowed),
      replayClientPolicy()
    ])
    // Today's byte cap reached: nothing would start, so the recorder is told to stay off.
    const on = !policy.cap_reached
    return {
      data: {
        enabled: on && allowed.full,
        error_replay: on && allowed.clip,
        masking: policy.masking,
        sampling: policy.sampling,
        cap_reached: policy.cap_reached
      }
    }
  })

  app.post('/telemetry/replay/start', { preHandler: pre }, async (req) => {
    const caller = callerOf(req)
    // No auto-record token (or any other key) from a partner: INVALID. `auto: true` asks for the
    // auto recording the server signalled (its token waits on the server, replay-auto.ts).
    const { auto, ...body } = strictBody(req.body, START_KEYS)
    if (
      (auto !== undefined && typeof auto !== 'boolean') ||
      !optString(body.app, 100) ||
      !optString(body.origin, 255) ||
      !optString(body.clip_kind, 20) ||
      (body.clip !== undefined && typeof body.clip !== 'boolean') ||
      (body.meta !== undefined && body.meta !== null && !isObject(body.meta))
    )
      throw refuse('INVALID')
    const settings = await settingsOf(caller)
    if (auto === true) {
      if (!autoRecordAllowed(settings)) throw refuse('NOT_ALLOWED')
      const token = await takePartnerAutoToken(caller)
      if (!token) throw refuse('NOT_ALLOWED')
      const started = await startRecording(
        { ...body, auto_token: token },
        {
          referer: typeof req.headers.referer === 'string' ? req.headers.referer : '',
          stamp: stampOf(caller),
          allowFull: async () => false,
          allowClip: async () => false
        }
      )
      if ('refused' in started) throw refuse('NOT_ALLOWED')
      return { data: { id: started.id } }
    }
    let allowed: Promise<{ full: boolean; clip: boolean }> | null = null
    const allow = () => {
      allowed ??= replayAllowed(settings)
      return allowed
    }
    const started = await startRecording(body, {
      referer: typeof req.headers.referer === 'string' ? req.headers.referer : '',
      stamp: stampOf(caller),
      allowFull: async () => (await allow()).full,
      allowClip: async () => (await allow()).clip
    })
    if ('refused' in started) throw refuse('NOT_ALLOWED')
    return { data: { id: started.id } }
  })

  app.post(
    '/telemetry/replay/:id/events',
    { preHandler: pre, bodyLimit: CHUNK_BODY_LIMIT },
    async (req) => {
      const caller = callerOf(req)
      const id = recordingIdOf(req)
      if (!isObject(req.body)) throw refuse('INVALID')
      // Only the keys the recorder sends reach the writer; others are ignored.
      const body: Record<string, unknown> = {}
      for (const k of EVENT_KEYS) if (req.body[k] !== undefined) body[k] = req.body[k]
      // The workspace turned replay off mid-session: nothing more is kept; the recorder stops.
      if ((await settingsOf(caller)).replay === 'off') return { data: { ok: false, reason: 'off' } }
      const done = await appendRecordingEvents(id, body, {
        stamp: stampOf(caller),
        onRollOverError: (err, recording) =>
          req.log.warn({ err, recording }, 'partner session recording roll-over failed')
      })
      if (!('refused' in done)) return { data: done }
      switch (done.refused) {
        case 'bad_request':
        case 'too_large':
          throw refuse('INVALID')
        // The partner envelope has no 409: the recorder reads ok:false and stops quietly.
        case 'daily_cap':
        case 'size_cap':
          return { data: { ok: false, reason: done.refused } }
        default:
          throw refuse('NOT_FOUND')
      }
    }
  )

  app.post('/telemetry/replay/:id/end', { preHandler: pre }, async (req) => {
    const caller = callerOf(req)
    const id = recordingIdOf(req)
    const done = await endRecording(id, { stamp: stampOf(caller) })
    if ('refused' in done) throw refuse('NOT_FOUND')
    return { data: { ended: true } }
  })

  // ─── Page views ──────────────────────────────────────────────────────────

  app.post('/telemetry/pageview', { preHandler: pre }, async (req, reply) => {
    const caller = callerOf(req)
    // The internal tracker's body minus the person: userId / userEmail / userName are INVALID.
    const b = strictBody(req.body, PAGEVIEW_KEYS)
    if (
      typeof b.sessionId !== 'string' ||
      !b.sessionId ||
      b.sessionId.length > 64 ||
      typeof b.pageUrl !== 'string' ||
      b.pageUrl.length > 32768 ||
      !optString(b.pageTitle, 4096) ||
      !optString(b.referrer, 32768) ||
      !optString(b.deviceType, 16) ||
      !(b.previousViewId == null || Number.isInteger(b.previousViewId)) ||
      !optNumber(b.previousDuration)
    )
      throw refuse('INVALID')
    if (!(await settingsOf(caller)).pageviews) return reply.code(200).send({ id: null })
    const u = req.user as { email?: unknown; first_name?: unknown; last_name?: unknown }
    const name = [u.first_name, u.last_name]
      .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      .join(' ')
      .slice(0, 128)
    const { id } = await insertPageView(b as unknown as PageViewBody, {
      ip: req.ip ?? null,
      userAgent: (req.headers['user-agent'] as string) ?? '',
      stamp: stampOf(caller),
      who: {
        email: typeof u.email === 'string' && u.email ? u.email.slice(0, 254) : null,
        name: name || null
      }
    })
    return reply.code(201).send({ id })
  })

  app.patch('/telemetry/pageview/:id', { preHandler: pre }, async (req, reply) => {
    const caller = callerOf(req)
    const raw = String((req.params as { id?: unknown }).id ?? '')
    if (!/^\d{1,15}$/.test(raw)) throw refuse('NOT_FOUND')
    const b = strictBody(req.body, PAGEVIEW_CLOSE_KEYS)
    if (
      typeof b.sessionId !== 'string' ||
      !b.sessionId ||
      b.sessionId.length > 64 ||
      typeof b.duration !== 'number' ||
      !Number.isFinite(b.duration) ||
      b.duration < 0 ||
      b.duration > 86400
    )
      throw refuse('INVALID')
    if ((await settingsOf(caller)).pageviews)
      await closePageView(
        Number(raw),
        { sessionId: b.sessionId, duration: b.duration },
        { stamp: stampOf(caller) }
      )
    return reply.code(204).send()
  })
}
