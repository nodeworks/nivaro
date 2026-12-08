import { randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'
import { appBox, appSet } from '../app-state.js'
import { chaosRedisSubscriber } from '../chaos/redis-hook.js'
import { getApp } from '../io-holder.js'
import { captureTenant } from '../tenant-capture.js'
import { currentTenantKey } from '../tenant-rooms.js'
import type { PartnerBusEvent } from './types.js'

/**
 * The partner event bus: record changes, shares, notifications and disables, as ids only, heard
 * by the partner event streams. Listeners are kept per app (appSet), so an event raised inside
 * one app never reaches another app's streams; an event raised outside any app reaches the
 * listeners registered outside any app only. A listener that throws is skipped (the others
 * still hear the event).
 *
 * Cross-replica relay: an event is also published on this app's own Redis channel (the tenant is
 * part of the channel name), and a process that has a stream open in the app listens on it, so a
 * stream hears a change whichever replica served the write. Without Redis (or when it is down)
 * events stay in this process. The relay carries ids and kinds only, never a value.
 */

type Listener = (e: PartnerBusEvent) => void

const listeners = appSet<Listener>()
/** This app's relay subscription in this process (null = none yet). */
const relay = appBox<Promise<Redis | null> | null>(() => null)

const NODE = randomUUID()
const CHANNEL_PREFIX = process.env.REDIS_CHANNEL_PREFIX ?? ''
const channel = (tenant: string): string => `${CHANNEL_PREFIX}nvr:partner-events:${tenant}`

const KINDS = new Set([
  'record_changed',
  'share_added',
  'share_removed',
  'notification',
  'member_disabled',
  'org_disabled',
  'chat',
  'chat_typing',
  'chat_ring',
  'presence',
  'replay_record'
])
/** An outside room key (services/chat-outside.ts OUTSIDE_ROOM_RE; repeated here so the bus
 *  stays a light module). */
const OUTSIDE_ROOM_RE = /^ch:out-[0-9a-f]{12}$/
const ID_RE = /^[0-9A-Za-z-]{1,64}$/
const PRESENCE_MAX = 200

/** A relayed message is an event only when it has the exact shape of one (never trust the wire). */
export function parseEvent(v: unknown): PartnerBusEvent | null {
  if (!v || typeof v !== 'object') return null
  const e = v as Record<string, unknown>
  if (typeof e.kind !== 'string' || !KINDS.has(e.kind)) return null
  const s = (k: string) => (typeof e[k] === 'string' && e[k] !== '' ? (e[k] as string) : null)
  switch (e.kind) {
    case 'record_changed': {
      const collection = s('collection')
      const item = s('item')
      if (!collection || !item) return null
      const fields = Array.isArray(e.changedFields)
        ? e.changedFields.filter((f): f is string => typeof f === 'string').slice(0, 50)
        : undefined
      const touch = e.touch === true
      const workspace = touch ? s('workspace') : null
      const orgId = touch ? s('orgId') : null
      const minMay =
        touch && (e.minMay === 'read' || e.minMay === 'reply' || e.minMay === 'edit')
          ? e.minMay
          : null
      return {
        kind: 'record_changed',
        collection,
        item,
        ...(fields ? { changedFields: fields } : {}),
        ...(e.action === 'create' || e.action === 'update' ? { action: e.action } : {}),
        ...(touch ? { touch: true as const } : {}),
        ...(workspace && workspace.length <= 64 ? { workspace } : {}),
        ...(orgId && orgId.length <= 64 ? { orgId } : {}),
        ...(minMay ? { minMay } : {})
      }
    }
    case 'share_added':
    case 'share_removed': {
      const orgId = s('orgId')
      const collection = s('collection')
      const item = s('item')
      return orgId && collection && item ? { kind: e.kind, orgId, collection, item } : null
    }
    case 'chat': {
      const orgId = s('orgId')
      const room = s('room')
      const what = e.what
      if (!orgId || !ID_RE.test(orgId) || !room || room.length > 200 || !OUTSIDE_ROOM_RE.test(room))
        return null
      if (what !== 'message' && what !== 'read' && what !== 'rooms' && what !== 'huddle')
        return null
      const userId = s('userId')
      if (userId !== null && !ID_RE.test(userId)) return null
      return { kind: 'chat', orgId, room, what, ...(userId ? { userId } : {}) }
    }
    case 'chat_ring': {
      // Exactly these keys (vendor chat part 2): a ring is addressed to one person.
      const allowed = new Set(['kind', 'orgId', 'room', 'userId'])
      if (Object.keys(e).some((k) => !allowed.has(k))) return null
      const orgId = s('orgId')
      const room = s('room')
      const userId = s('userId')
      if (!orgId || !ID_RE.test(orgId) || !room || room.length > 200 || !OUTSIDE_ROOM_RE.test(room))
        return null
      if (!userId || !ID_RE.test(userId)) return null
      return { kind: 'chat_ring', orgId, room, userId }
    }
    case 'chat_typing': {
      const orgId = s('orgId')
      const room = s('room')
      const userId = s('userId')
      if (!orgId || !ID_RE.test(orgId) || !room || room.length > 200 || !OUTSIDE_ROOM_RE.test(room))
        return null
      if (!userId || !ID_RE.test(userId)) return null
      if (e.state !== 'start' && e.state !== 'stop') return null
      return { kind: 'chat_typing', orgId, room, userId, state: e.state }
    }
    case 'presence': {
      if (!Array.isArray(e.userIds) || e.userIds.length > PRESENCE_MAX) return null
      const userIds = e.userIds.filter((v): v is string => typeof v === 'string' && ID_RE.test(v))
      if (userIds.length !== e.userIds.length || userIds.length === 0) return null
      return { kind: 'presence', userIds }
    }
    case 'replay_record': {
      const userId = s('userId')
      const signal = s('signal')
      const minutes = Number(e.minutes)
      if (!userId || !ID_RE.test(userId) || !signal || !/^[a-z-]{1,24}$/.test(signal)) return null
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 10) return null
      return { kind: 'replay_record', userId, signal, minutes }
    }
    case 'notification':
    case 'member_disabled': {
      const userId = s('userId')
      return userId ? ({ kind: e.kind, userId } as PartnerBusEvent) : null
    }
    default: {
      const orgId = s('orgId')
      return orgId ? { kind: 'org_disabled', orgId } : null
    }
  }
}

function deliverLocal(e: PartnerBusEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(e)
    } catch {
      /* one listener's failure never stops the others */
    }
  }
}

/** Tells this app's listeners, and the other replicas over Redis. Never throws. */
export function emitPartnerEvent(e: PartnerBusEvent): void {
  deliverLocal(e)
  try {
    const redis = getApp()?.redis as Redis | undefined
    if (!redis) return
    const p = redis.publish(channel(currentTenantKey()), JSON.stringify({ node: NODE, e }))
    Promise.resolve(p).catch(() => {})
  } catch {
    /* Redis away: this process's streams already heard it */
  }
}

/** Never rejects (onPartnerEvent does not wait on it): no app, no Redis, an unreadable tenant
 *  or a failed subscribe = null, and the events stay within this process. Everything it reads —
 *  the tenant included — is inside the try. */
async function startRelay(): Promise<Redis | null> {
  let conn: Redis | null = null
  try {
    const tenant = currentTenantKey()
    const inTenant = captureTenant()
    const redis = getApp()?.redis as Redis | undefined
    if (!redis || typeof redis.duplicate !== 'function') return null
    conn = redis.duplicate()
    conn.on('error', () => {})
    chaosRedisSubscriber(conn)
    await conn.subscribe(channel(tenant))
    conn.on('message', (_c: string, raw: string) => {
      try {
        const msg = JSON.parse(raw) as { node?: unknown; e?: unknown }
        if (msg.node === NODE) return
        const e = parseEvent(msg.e)
        if (e) void inTenant(async () => deliverLocal(e)).catch(() => {})
      } catch {
        /* malformed message */
      }
    })
    return conn
  } catch {
    // Redis unavailable: events stay within this process; the next listener tries again.
    try {
      conn?.disconnect()
    } catch {
      /* already gone */
    }
    return null
  }
}

function stopRelay(): void {
  const running = relay.value
  relay.value = null
  void running?.then((c) => c?.quit().catch(() => {}))
}

/** Listens in the current app; answers the function that stops listening. */
export function onPartnerEvent(fn: Listener): () => void {
  const inTenant = captureTenant()
  listeners.add(fn)
  if (!relay.value) {
    const started: Promise<Redis | null> = startRelay()
    relay.value = started
    void started.then((c) => {
      if (!c && relay.value === started) relay.value = null
    })
  }
  return () => {
    void inTenant(async () => {
      listeners.delete(fn)
      if (listeners.size === 0) stopRelay()
    }).catch(() => {})
  }
}

/**
 * A record in `collection` changed, with the NAMES of the fields written: tells the streams when
 * the collection has a field view in any partner workspace. A bulk notice (`*`), one with no
 * field names and one naming only record aspects (`$comments`, `$state`, ...) is never sent: a
 * stream judges the names against its own view. One cached config read; never throws.
 */
export function noteRecordChanged(
  collection: string,
  item: string | number,
  changedFields?: readonly string[] | null,
  action?: string | null
): void {
  const id = String(item)
  if (!id || id === '*') return
  const fields = (changedFields ?? []).filter(
    (f) => typeof f === 'string' && f && !f.startsWith('$')
  )
  const created = action === 'create'
  // A create is news whatever it names; any other change needs a real (non-aspect) field name.
  if (fields.length === 0 && !created) return
  void (async () => {
    try {
      const { partnerConfig, partnerTablesPresent } = await import('./config.js')
      if (!(await partnerTablesPresent())) return
      const want = String(collection).toLowerCase()
      const cfg = await partnerConfig()
      for (const byCollection of cfg.views.values())
        if (byCollection.has(want)) {
          emitPartnerEvent({
            kind: 'record_changed',
            collection,
            item: id,
            changedFields: fields.slice(0, 50),
            ...(created ? { action: 'create' as const } : {})
          })
          return
        }
    } catch {
      /* a failed config read never reaches the writer */
    }
  })()
}
