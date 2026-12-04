import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { markEndlessStream } from '../../lib/drain-streams.js'
import { appMap } from '../app-state.js'
import { bindFromRequest, checkBind } from '../socket-access.js'
import { captureTenant } from '../tenant-capture.js'
import { trackSse } from '../traffic-taps/realtime.js'
import { onPartnerEvent } from './bus.js'
import { partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import type { PartnerBusEvent, PartnerCaller } from './types.js'
import { partnerMayOn, partnerWallOf } from './wall.js'

/**
 * The partner event stream (GET /api/partner/events): server-sent events of KINDS and IDS only
 * (`{kind, collection?, id?}`), never a value, a writer id or an organisation name. Each event
 * is judged against the caller's organisation at send time:
 *  - `record_changed`: only when the row is visible to the caller's organisation (a bulk notice
 *    names the collection only, when the workspace has a view on it);
 *  - `share_added` / `share_removed`: only for the caller's organisation (a removal is still sent,
 *    its row no longer being visible);
 *  - `notification`: only for the caller.
 * The stream ends on `member_disabled` (the caller), `org_disabled` (the caller's organisation),
 * and at the next heartbeat when the session ended or the caller is no longer an active partner.
 * Up to MAX_STREAMS_PER_USER open per person (the oldest is closed).
 */

export const PARTNER_HEARTBEAT_MS = 15_000
export const MAX_STREAMS_PER_USER = 3
/** A client reading slower than this many unwritten bytes is closed (it reconnects). */
const MAX_BUFFERED_BYTES = 1024 * 1024

type Closer = () => void
/** Open streams per person, oldest first. */
const byUser = appMap<string, Closer[]>()

/** Closes every open stream of this process's default app (preClose; a shutdown also ends them). */
export function closeAllPartnerStreams(): void {
  for (const list of [...byUser.values()]) for (const close of [...list]) close()
}

/** The wire frame of one event; the keys are always a subset of {kind, collection, id}. */
function frame(kind: string, collection?: string, id?: string): string {
  const data: { kind: string; collection?: string; id?: string } = { kind }
  if (collection !== undefined) data.collection = collection
  if (id !== undefined) data.id = id
  return `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`
}

export function openPartnerStream(
  app: FastifyInstance,
  req: FastifyRequest,
  reply: FastifyReply,
  caller: PartnerCaller
): void {
  const bind = bindFromRequest(req)
  if (!bind) throw new PartnerRefusal('NOT_ALLOWED')
  const inTenant = captureTenant()
  const userId = caller.userId
  const sessionUser = req.user

  reply.hijack()
  const raw = reply.raw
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
  let stopListening: () => void = () => {}
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let list: Closer[] = []

  function cleanup(): void {
    if (closed) return
    closed = true
    if (heartbeat) clearInterval(heartbeat)
    stopListening()
    const at = list.indexOf(cleanup)
    if (at >= 0) list.splice(at, 1)
    if (list.length === 0) {
      const mine = list
      void inTenant(async () => {
        if (byUser.get(userId) === mine && mine.length === 0) byUser.delete(userId)
      }).catch(() => {})
    }
    try {
      raw.end()
    } catch {
      /* already gone */
    }
  }

  // One person, at most MAX_STREAMS_PER_USER streams: the oldest ones close.
  list = byUser.get(userId) ?? []
  byUser.set(userId, list)
  list.push(cleanup)
  while (list.length > MAX_STREAMS_PER_USER) list[0]?.()

  function send(text: string): void {
    if (closed) return
    if ((raw.writableLength ?? 0) > MAX_BUFFERED_BYTES) {
      cleanup()
      return
    }
    try {
      raw.write(text)
    } catch {
      cleanup()
    }
  }

  /** What this event means for this caller: a frame to send, an end, or nothing. */
  async function judge(e: PartnerBusEvent): Promise<void> {
    switch (e.kind) {
      case 'member_disabled':
        if (e.userId === userId) cleanup()
        return
      case 'org_disabled':
        if (e.orgId === caller.orgId) cleanup()
        return
      case 'notification':
        if (e.userId === userId) send(frame('notification'))
        return
      case 'share_removed':
        if (e.orgId === caller.orgId) send(frame(e.kind, e.collection, e.item))
        return
      case 'share_added':
        if (e.orgId !== caller.orgId) return
        if ((await partnerMayOn(caller, e.collection, e.item)) !== null)
          send(frame(e.kind, e.collection, e.item))
        return
      case 'record_changed':
        if (e.item === '*') {
          if (await partnerViewFor(caller.workspaceId, e.collection))
            send(frame(e.kind, e.collection))
          return
        }
        if ((await partnerMayOn(caller, e.collection, e.item)) !== null)
          send(frame(e.kind, e.collection, e.item))
        return
    }
  }

  // Events are judged one after the other, so a person hears them in the order they happened.
  let chain: Promise<void> = Promise.resolve()
  stopListening = onPartnerEvent((e) => {
    if (closed) return
    chain = chain
      .then(() => (closed ? undefined : inTenant(() => judge(e))))
      .catch(() => {
        /* a judge that fails sends nothing (never a guess) */
      })
  })

  // Every heartbeat: the session is still good and the caller is still an active partner of the
  // same organisation. A check that cannot be made keeps the stream; the next one asks again.
  async function stillAllowed(): Promise<boolean> {
    try {
      const ended = await inTenant(() => checkBind(app.redis, userId, bind))
      if (ended) return false
      const wall = await inTenant(() => partnerWallOf(sessionUser))
      return (
        wall.kind === 'partner' &&
        wall.caller.userId === userId &&
        wall.caller.orgId === caller.orgId &&
        wall.caller.workspaceId.toLowerCase() === caller.workspaceId.toLowerCase()
      )
    } catch {
      return true
    }
  }
  heartbeat = setInterval(() => {
    if (closed) return
    void stillAllowed().then((ok) => {
      if (closed) return
      if (ok) send(': hb\n\n')
      else cleanup()
    })
  }, PARTNER_HEARTBEAT_MS)
  heartbeat.unref()

  req.raw.on('close', cleanup)
  req.raw.on('error', cleanup)
}
