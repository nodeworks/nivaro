import type { HuddleRedis } from './huddle.js'
import { outsideRoomTag } from './huddle-outside.js'
import { outsideRoomPrefix, outsideSfuRoomName } from './huddle-sfu.js'

/**
 * The outside media rooms this deployment made, by their FULL LiveKit name (security review of
 * the room-tag change). A room's name carries this instance's tag (huddle-outside.ts
 * outsideRoomTag: a hash of the session secret, instance name and own address). When any of
 * those changes on a running deployment, the tag changes — and a reconcile, eviction or cleanup
 * that only recomputed names from the CURRENT tag would stop seeing the live rooms made under
 * the old one (an evicted vendor's room never closed). So:
 *  - every outside room name is recorded when its first token is minted, per app
 *    (`nvr:huddle:<tenant>:outside-rooms`, field = LiveKit name, value = {room, session, at});
 *    a call keeps its recorded name for its whole session, whatever the tag does meanwhile;
 *  - eviction, rotation, reconcile and server-change cleanup act on the recorded names (plus
 *    the current tag's prefix), never on a recomputed prefix alone;
 *  - the previous tag is kept (`nvr:huddle:<tenant>:outside-tag`) and its prefix swept for one
 *    retire window after a change.
 * Fail closed: a name that cannot be recorded refuses the token.
 */

export interface RecordedOutsideRoom {
  name: string
  room: string
  session: string
  at: number
}

/** How long a recorded room (and a previous tag) is kept after its call is gone: the life of a
 *  token LiveKit refreshed for someone in it (10 min) plus a margin — the same window a replaced
 *  outside server stays retired (huddle-outside.ts OUTSIDE_RETIRE_WINDOW_MS). */
export const OUTSIDE_ROOM_RECORD_KEEP_MS = 690_000
const RECORD_TTL_S = 24 * 3600

const roomsKey = (tenant: string | null) => `nvr:huddle:${tenant || '-'}:outside-rooms`
const tagKey = (tenant: string | null) => `nvr:huddle:${tenant || '-'}:outside-tag`

type RoomsRedis = Pick<HuddleRedis, 'hset' | 'hgetall' | 'hdel' | 'expire' | 'get' | 'set'>

/** Every recorded outside room of the app (torn rows skipped). */
export async function recordedOutsideRooms(
  redis: RoomsRedis,
  tenant: string | null
): Promise<RecordedOutsideRoom[]> {
  const all = await redis.hgetall(roomsKey(tenant))
  const out: RecordedOutsideRoom[] = []
  for (const [name, raw] of Object.entries(all ?? {})) {
    try {
      const v = JSON.parse(raw) as Partial<RecordedOutsideRoom>
      if (typeof v.room === 'string' && typeof v.session === 'string')
        out.push({ name, room: v.room, session: v.session, at: Number(v.at) || 0 })
    } catch {
      /* torn row: the next record rewrites it */
    }
  }
  return out
}

/** The recorded LiveKit name of `room`'s call in `session`, or null. */
export async function recordedRoomName(
  redis: RoomsRedis,
  tenant: string | null,
  room: string,
  session: string
): Promise<string | null> {
  const hit = (await recordedOutsideRooms(redis, tenant)).find(
    (r) => r.room === room && r.session === session
  )
  return hit?.name ?? null
}

/**
 * The LiveKit name of `room`'s call in `session`: the recorded one when this call already has
 * one (a tag change mid-call never splits it), else made from the current tag and recorded now.
 * Throws when it cannot be recorded (the caller refuses the token: no room it cannot track).
 */
export async function outsideRoomNameFor(
  redis: RoomsRedis,
  tenant: string | null,
  room: string,
  session: string,
  now = Date.now()
): Promise<string> {
  const known = await recordedRoomName(redis, tenant, room, session)
  if (known) return known
  const name = outsideSfuRoomName(outsideRoomTag(), tenant, room, session)
  await redis.hset(roomsKey(tenant), name, JSON.stringify({ room, session, at: now }))
  await redis.expire(roomsKey(tenant), RECORD_TTL_S)
  return name
}

/** The recorded name, or the current-tag name WITHOUT recording it (eviction, reconcile). */
export async function outsideRoomNameOf(
  redis: RoomsRedis,
  tenant: string | null,
  room: string,
  session: string
): Promise<string> {
  return (
    (await recordedRoomName(redis, tenant, room, session)) ??
    outsideSfuRoomName(outsideRoomTag(), tenant, room, session)
  )
}

export async function forgetOutsideRoom(
  redis: RoomsRedis,
  tenant: string | null,
  name: string
): Promise<void> {
  await redis.hdel(roomsKey(tenant), name)
}

/**
 * The name prefixes that are this app's: the current tag's, and the previous tag's for one keep
 * window after it changed. Notes a change of tag as it goes (the stored tag moves to `prev`).
 * A Redis failure answers the current prefix only (the recorded names still cover live calls).
 */
export async function outsidePrefixes(
  redis: RoomsRedis,
  tenant: string | null,
  now = Date.now()
): Promise<string[]> {
  const tag = outsideRoomTag()
  const current = outsideRoomPrefix(tag)
  try {
    const raw = await redis.get(tagKey(tenant))
    const stored = raw ? (JSON.parse(raw) as { tag?: string; prev?: string; until?: number }) : {}
    if (stored.tag !== tag) {
      const next = stored.tag
        ? { tag, prev: stored.tag, until: now + OUTSIDE_ROOM_RECORD_KEEP_MS }
        : { tag }
      await redis.set(tagKey(tenant), JSON.stringify(next), 'EX', RECORD_TTL_S)
      return next.prev ? [current, outsideRoomPrefix(next.prev)] : [current]
    }
    await redis.expire(tagKey(tenant), RECORD_TTL_S)
    if (stored.prev && Number(stored.until) > now) return [current, outsideRoomPrefix(stored.prev)]
    return [current]
  } catch {
    return [current]
  }
}
