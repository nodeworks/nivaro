import type { FastifyInstance } from 'fastify'
import { markEndlessStream } from '../lib/drain-streams.js'
import { authenticate, requireAuth } from '../middleware/authenticate.js'
import { partnerWallOf } from '../services/partner/wall.js'
import { can } from '../services/permissions.js'
import { bindFromRequest, type SocketBind } from '../services/socket-access.js'
import { type SseEvent, sseEventForTenant, subscribeSse } from '../services/sse-hub.js'
import {
  loadStreamIdentity,
  mintStreamTicket,
  recheckStreamIdentity,
  redeemStreamTicket,
  type StreamIdentity
} from '../services/stream-ticket.js'
import { captureTenant } from '../services/tenant-capture.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { trackSse } from '../services/traffic-taps/realtime.js'

// ─── SSE event stream (#602) ─────────────────────────────────────────────────
// GET /events/stream — server-sent events of collection changes, fed by the
// same broadcastCollectionUpdate every Socket.io consumer rides. Payloads are
// minimal by the documented RLS rule (names, never values): a consumer that
// wants the new data fetches the row through /items, where RBAC applies.
//
// Auth: normal Bearer/session via `authenticate`. EventSource cannot set
// headers, so header-less consumers first call the authenticated
// GET /events/ticket and connect with `?ticket=` — a one-shot Redis token
// (60s TTL, deleted on first use, ws-token precedent). A long-lived
// credential NEVER rides the query string, where the api logger would
// persist it.

const HEARTBEAT_MS = 25_000
const MAX_FILTER_COLLECTIONS = 50

/**
 * Backpressure (review 2026-10-27): a consumer that reads slower than events arrive (a stalled
 * proxy, a sleeping laptop on a slow link) used to grow this process's write buffer without
 * limit. Past SSE_BUFFER_SOFT_BYTES (default 256 KB unwritten) events are no longer queued —
 * the collections they named are remembered and, once the buffer drains, each goes out as ONE
 * "refetch this collection" message (the coalesced `many` shape every client already reads).
 * Past SSE_BUFFER_HARD_BYTES (default 4 MB) the stream is closed; EventSource reconnects.
 */
export function sseBufferLimits(env: NodeJS.ProcessEnv = process.env): {
  soft: number
  hard: number
} {
  const num = (raw: string | undefined, dflt: number) => {
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt
  }
  const soft = num(env.SSE_BUFFER_SOFT_BYTES, 256 * 1024)
  const hard = Math.max(soft, num(env.SSE_BUFFER_HARD_BYTES, 4 * 1024 * 1024))
  return { soft, hard }
}

/** The message that tells a consumer to refetch a whole collection it fell behind on. */
export function staleCollectionFrame(collection: string): string {
  const payload = { collection, item: null, items: null, many: true, count: 0, coalesced: true }
  return `event: collection.update\ndata: ${JSON.stringify(payload)}\n\n`
}

/** The collections of `wanted` the user may read (unreadable ones dropped silently). */
async function readableOf(
  user: NonNullable<import('fastify').FastifyRequest['user']>,
  wanted: string[]
): Promise<Set<string>> {
  const checks = await Promise.all(
    wanted.map(async (c) => ((await can(user, 'read', c).catch(() => false)) ? c : null))
  )
  return new Set(checks.filter((c): c is string => c != null))
}

/** Partner workspaces: this stream is internal. A partner caller (or a denied wall) is answered
 *  like a missing route; partners have their own event stream on the partner API. */
async function partnerRefused(
  user: Parameters<typeof partnerWallOf>[0],
  req: object
): Promise<boolean> {
  try {
    return (await partnerWallOf(user, req)).kind !== 'internal'
  } catch {
    return true
  }
}

export async function eventsStreamRoutes(app: FastifyInstance) {
  /** Mint a one-shot connect ticket (ws-token precedent) — the ONLY way a
   *  credential-less EventSource may authenticate; 60s TTL, single use. */
  app.get('/ticket', { preHandler: [authenticate, requireAuth] }, async (req, reply) => {
    if (await partnerRefused(req.user, req)) return reply.code(404).send({ error: 'Not found' })
    // The ticket remembers what signed this request in (#1719, H1): the stream it opens ends
    // with that session, View-as, token or API key, and acts as the key when it is one.
    // The same ticket opens /events/stream, /graphql/stream and a graphql-ws connection (#1749).
    const ticket = await mintStreamTicket(app.redis, req)
    if (!ticket)
      throw Object.assign(new Error('This sign-in cannot open a stream'), { statusCode: 403 })
    return { data: { ticket, expires_in: 60 } }
  })

  app.get('/stream', async (req, reply) => {
    const q = req.query as { ticket?: string; collections?: string }

    // One-shot ticket exchange for header-less EventSource consumers: GETDEL
    // makes replay impossible, the 60s TTL bounds exposure, and the resolved
    // identity is the ticket minter's own.
    let bind: SocketBind | null = null
    if (q.ticket && !req.headers.authorization) {
      // A ticket with no bind (an older API's bare user id) or from another tenant opens nothing.
      const minted = await redeemStreamTicket(app.redis, q.ticket)
      const identity = minted ? await loadStreamIdentity(minted.userId, minted.bind) : null
      if (minted && identity) {
        req.user = identity.user as never
        bind = minted.bind
      }
    }
    if (!req.user) {
      await authenticate(req, reply)
      bind = bindFromRequest(req)
    }
    const signedIn = req.user
    // #1719 — the stream is the read-only fallback for a blocked websocket, so it ends with the
    // sign-in like a socket does (session gone or revoked, View-as ended, token rotated, API key
    // revoked or expired, account no longer active) at the next heartbeat. A sign-in with
    // nothing to bind to opens no stream.
    if (!signedIn || !bind) return reply.code(401).send({ error: 'Unauthorized' })
    if (await partnerRefused(signedIn, req)) return reply.code(404).send({ error: 'Not found' })
    let user = signedIn

    // Per-connection collection filter. Unauthorized collections are dropped
    // SILENTLY (a 403 here would let a caller probe which collections exist).
    // No filter = all collections, permission-checked lazily per collection
    // on first event and cached for the connection's lifetime.
    let allowed: Set<string> | null = null
    let wanted: string[] = []
    if (q.collections?.trim()) {
      wanted = [
        ...new Set(
          q.collections
            .split(',')
            .map((c) => c.trim())
            .filter(Boolean)
        )
      ].slice(0, MAX_FILTER_COLLECTIONS)
      allowed = await readableOf(user, wanted)
    }

    reply.hijack()
    const raw = reply.raw
    // A shutdown ends this subscription at once; real requests finish (lib/drain-streams.ts).
    markEndlessStream(raw)
    raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    })
    trackSse(raw, 'events-sse')
    raw.write(': connected\n\n')

    let closed = false
    const lazyCan = new Map<string, Promise<boolean>>()

    // Cloud: the hub is process-global and serves several tenants — this stream takes only the
    // events of the tenant it was opened under (the request's tenant context, captured here).
    const tenant = currentTenantKey()
    // Deliveries fire in the WRITER's context — a local write's request, or no app at all for a
    // change another process made (the event stream, the journal fallback: every change on a
    // realtime process). The permission reads run in this stream's own app.
    const inTenant = captureTenant()

    const deliver = async (ev: SseEvent): Promise<void> => {
      if (closed) return
      const payload = sseEventForTenant(ev, tenant)
      if (!payload) return
      if (allowed) {
        if (!allowed.has(ev.collection)) return
      } else {
        let check = lazyCan.get(ev.collection)
        if (check === undefined) {
          const reader = user
          check = inTenant(() => can(reader, 'read', ev.collection)).catch(() => false)
          lazyCan.set(ev.collection, check)
        }
        if (!(await check)) return
        if (closed) return
      }
      write(`event: collection.update\ndata: ${JSON.stringify(payload)}\n\n`, ev.collection)
    }

    // Backpressure: hold back while the socket's unwritten buffer is over the soft limit, then
    // send one refetch per collection that was skipped; close past the hard limit.
    const limits = sseBufferLimits()
    const behind = new Set<string>()
    let waitingDrain = false
    const flushBehind = () => {
      waitingDrain = false
      if (closed) return
      const cols = [...behind]
      behind.clear()
      for (const c of cols) write(staleCollectionFrame(c), c)
    }
    function write(frame: string, collection: string): void {
      if (closed) return
      const pending = raw.writableLength ?? 0
      if (pending > limits.hard) {
        cleanup()
        return
      }
      if (pending > limits.soft || waitingDrain) {
        behind.add(collection)
        if (!waitingDrain) {
          waitingDrain = true
          raw.once('drain', flushBehind)
        }
        return
      }
      try {
        raw.write(frame)
      } catch {
        cleanup()
      }
    }

    const unsubscribe = subscribeSse((ev) => {
      void deliver(ev)
    })

    const streamBind = bind
    const userId = String(user.id)
    let last: StreamIdentity = { user, isAdmin: req.isAdmin ?? false }
    // Every heartbeat re-reads the identity (sign-in, account, role, API key narrowing); the
    // per-collection read answers are dropped then, so a role or policy change applies to this
    // stream within one heartbeat instead of lasting as long as the connection.
    const stillSignedIn = async (): Promise<boolean> => {
      // The partner wall first, OUTSIDE the fail-open catch below (partnerWallOf never throws):
      // a sign-in the wall no longer reads as internal (a partner caller, a denied wall) never
      // keeps the internal stream past this heartbeat.
      const wall = await inTenant(() => partnerWallOf(user)).catch(() => ({
        kind: 'deny' as const
      }))
      if (wall.kind !== 'internal') return false
      try {
        const r = await inTenant(() => recheckStreamIdentity(app.redis, userId, streamBind, last))
        if (!r.identity) return false
        if (r.identity !== last) {
          last = r.identity
          user = r.identity.user
          lazyCan.clear()
          if (allowed) {
            const reader = user
            allowed = await inTenant(() => readableOf(reader, wanted))
          }
        }
        return true
      } catch {
        return true // a failed check never ends a stream; the next heartbeat asks again
      }
    }

    const heartbeat = setInterval(() => {
      if (closed) return
      void stillSignedIn().then((ok) => {
        if (closed) return
        try {
          if (ok) raw.write(': hb\n\n')
          else {
            raw.write('event: session.ended\ndata: {"reason":"signed_out"}\n\n')
            cleanup()
          }
        } catch {
          cleanup()
        }
      })
    }, HEARTBEAT_MS)
    heartbeat.unref()

    function cleanup(): void {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      try {
        raw.end()
      } catch {
        /* already gone */
      }
    }

    req.raw.on('close', cleanup)
    req.raw.on('error', cleanup)
  })
}
