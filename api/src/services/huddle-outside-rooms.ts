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
 *  - a call's room is recorded when its session is born (join, rotation) and before any token
 *    names it; the record is renewed on every token, ping and reconcile of a live call, and
 *    forgotten only when a complete sweep finds that session gone (plus a keep window);
 *  - eviction, rotation, reconcile and server-change cleanup act on the recorded names (plus
 *    the current and previous tags' prefixes), never on a recomputed prefix alone; a live
 *    session with NO record is unknown — every name it could have is closed and the call moves
 *    to a fresh, recorded room (fail closed), never a guess from the current tag;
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
 * This app's instance tags: the current one, and the previous one for one keep window after it
 * changed. Notes a change as it goes (the stored tag moves to `prev`) and renews the stored
 * state. A Redis failure answers the current tag only.
 */
export async function outsideTags(
  redis: RoomsRedis,
  tenant: string | null,
  now = Date.now()
): Promise<{ current: string; prev: string | null }> {
  const tag = outsideRoomTag()
  try {
    const raw = await redis.get(tagKey(tenant))
    const stored = raw ? (JSON.parse(raw) as { tag?: string; prev?: string; until?: number }) : {}
    if (stored.tag !== tag) {
      const next = stored.tag
        ? { tag, prev: stored.tag, until: now + OUTSIDE_ROOM_RECORD_KEEP_MS }
        : { tag }
      await redis.set(tagKey(tenant), JSON.stringify(next), 'EX', RECORD_TTL_S)
      return { current: tag, prev: next.prev ?? null }
    }
    await redis.expire(tagKey(tenant), RECORD_TTL_S)
    return { current: tag, prev: stored.prev && Number(stored.until) > now ? stored.prev : null }
  } catch {
    return { current: tag, prev: null }
  }
}

/** The name prefixes that are this app's (current tag; previous tag inside its window). */
export async function outsidePrefixes(
  redis: RoomsRedis,
  tenant: string | null,
  now = Date.now()
): Promise<string[]> {
  const t = await outsideTags(redis, tenant, now)
  return t.prev
    ? [outsideRoomPrefix(t.current), outsideRoomPrefix(t.prev)]
    : [outsideRoomPrefix(t.current)]
}

/** Keep the records alive while calls run (token, ping, reconcile renew it). */
export async function keepOutsideRooms(redis: RoomsRedis, tenant: string | null): Promise<void> {
  await redis.expire(roomsKey(tenant), RECORD_TTL_S)
}

/**
 * Record the LiveKit name of `room`'s call in `session` (made from the current tag) unless it
 * already has one, and answer it. A call keeps its recorded name whatever the tag does
 * meanwhile. Called when a session is born (join, rotation) and before any token names the
 * room. Throws when it cannot be recorded (the caller refuses: no room it cannot track).
 */
export async function outsideRoomNameFor(
  redis: RoomsRedis,
  tenant: string | null,
  room: string,
  session: string,
  now = Date.now()
): Promise<string> {
  const known = await recordedRoomName(redis, tenant, room, session)
  if (known) {
    await keepOutsideRooms(redis, tenant)
    return known
  }
  const { current } = await outsideTags(redis, tenant, now)
  const name = outsideSfuRoomName(current, tenant, room, session)
  await redis.hset(roomsKey(tenant), name, JSON.stringify({ room, session, at: now }))
  await keepOutsideRooms(redis, tenant)
  return name
}

/**
 * The LiveKit room(s) `room`'s call in `session` may be in, for eviction, rotation and the
 * reconcile — never recording anything. `recorded: true` = its one recorded name (renewed). No
 * record = UNKNOWN (lost, expired): never a guess from the current tag alone; the answer is every
 * name the call could have under the current and the previous tag, and `recorded: false` tells
 * the caller to fail closed (close them all and move the call to a fresh, recorded room).
 */
export async function outsideRoomNamesOf(
  redis: RoomsRedis,
  tenant: string | null,
  room: string,
  session: string,
  now = Date.now()
): Promise<{ names: string[]; recorded: boolean }> {
  const known = await recordedRoomName(redis, tenant, room, session)
  if (known) {
    await keepOutsideRooms(redis, tenant).catch(() => undefined)
    return { names: [known], recorded: true }
  }
  const t = await outsideTags(redis, tenant, now)
  const names = [outsideSfuRoomName(t.current, tenant, room, session)]
  if (t.prev) names.push(outsideSfuRoomName(t.prev, tenant, room, session))
  return { names, recorded: false }
}

export async function forgetOutsideRoom(
  redis: RoomsRedis,
  tenant: string | null,
  name: string
): Promise<void> {
  await redis.hdel(roomsKey(tenant), name)
}

/** A live call's record was used now: its keep window counts from here (reconcile). */
export async function touchOutsideRoom(
  redis: RoomsRedis,
  tenant: string | null,
  name: string,
  room: string,
  session: string,
  now = Date.now()
): Promise<void> {
  await redis.hset(roomsKey(tenant), name, JSON.stringify({ room, session, at: now }))
  await keepOutsideRooms(redis, tenant)
}

/** How long a person whose seatless media forced a call move is held off rejoining it. */
export const OUTSIDE_CALLER_HOLD_S = 60

const holdKey = (tenant: string | null, room: string, user: string) =>
  `nvr:huddle:${tenant || '-'}:${room}:hold:${String(user).toUpperCase()}`

/** Hold `user` off rejoining `room`'s call (review I-B security: no forced-move loop). */
export async function holdOutsideCaller(
  redis: Pick<HuddleRedis, 'set'>,
  tenant: string | null,
  room: string,
  user: string
): Promise<void> {
  await redis.set(holdKey(tenant, room, user), '1', 'EX', OUTSIDE_CALLER_HOLD_S)
}

/** Is `user` held off `room`'s call right now? A failed read = held (fail closed). */
export async function outsideCallerHeld(
  redis: Pick<HuddleRedis, 'get'>,
  tenant: string | null,
  room: string,
  user: string
): Promise<boolean> {
  try {
    return (await redis.get(holdKey(tenant, room, user))) != null
  } catch {
    return true
  }
}

/** How long a seat dropped by a socket blip (disconnect, deploy) keeps its media untouched while
 *  the person reconnects (review I-C): a ping cycle (15 s) plus a margin. */
export const OUTSIDE_RECONNECT_GRACE_S = 20
/** A second forced move by the same person within this window is a repeat (held). */
export const OUTSIDE_FORCED_WINDOW_S = 300

const graceKey = (tenant: string | null, room: string, user: string) =>
  `nvr:huddle:${tenant || '-'}:${room}:reconnecting:${String(user).toUpperCase()}`
const forcedKey = (tenant: string | null, room: string, user: string) =>
  `nvr:huddle:${tenant || '-'}:${room}:forced:${String(user).toUpperCase()}`

/** A seat of `user` in `room` dropped without a goodbye: start the reconnect grace. */
export async function markOutsideReconnecting(
  redis: Pick<HuddleRedis, 'set'>,
  tenant: string | null,
  room: string,
  user: string
): Promise<void> {
  await redis.set(graceKey(tenant, room, user), '1', 'EX', OUTSIDE_RECONNECT_GRACE_S)
}

/** Is `user` inside the reconnect grace in `room`? A failed read = no grace (the media is
 *  judged as usual: fail closed for access, at worst one extra move). */
export async function outsideReconnecting(
  redis: Pick<HuddleRedis, 'get'>,
  tenant: string | null,
  room: string,
  user: string
): Promise<boolean> {
  try {
    return (await redis.get(graceKey(tenant, room, user))) != null
  } catch {
    return false
  }
}

/** Count a forced move by `user` in `room`: 'first' in the window, else 'repeat'. A failed read
 *  counts as a repeat (fail closed: held). */
export async function noteForcedMove(
  redis: Pick<HuddleRedis, 'get' | 'set'>,
  tenant: string | null,
  room: string,
  user: string
): Promise<'first' | 'repeat'> {
  try {
    if ((await redis.get(forcedKey(tenant, room, user))) != null) return 'repeat'
    await redis.set(forcedKey(tenant, room, user), '1', 'EX', OUTSIDE_FORCED_WINDOW_S)
    return 'first'
  } catch {
    return 'repeat'
  }
}
