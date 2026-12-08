import { currentTenantKey } from '../tenant-rooms.js'

/**
 * The partner huddle budgets (vendor chat part 2; review M-1). A call never spends the partner
 * CHAT budget: in a lively call with an active conversation that budget could run out, the
 * heartbeat would be refused and the vendor would drop out of their own call. Calls have budgets
 * of their own instead, per person:
 *  - calls (join, ping, state, token, ring answer): PARTNER_HUDDLE_RATE_MAX a minute. A call
 *    heartbeats every 15 s and fetches a token on each connect, so 60 a minute leaves a wide
 *    margin for one person and still stops a loop.
 *  - roster reads and leaves (presence, leave): PARTNER_HUDDLE_READ_MAX a minute — a busy call's
 *    roster reads never starve its state changes, a goodbye always lands, and a loop still stops.
 * Chat, in turn, never counts a call.
 */
export const PARTNER_HUDDLE_RATE_MAX = 60
export const PARTNER_HUDDLE_READ_MAX = 180
export const PARTNER_HUDDLE_RATE_WINDOW_S = 60

type RateRedis = {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  ttl(key: string): Promise<number>
}

/**
 * Counts one partner huddle call (`kind` 'call') or roster read / leave ('read'). Answers null
 * (counted, under the limit), 'RATE_LIMITED', or 'BUSY' (no Redis, or a Redis error: fail
 * closed). Keys `nvr:phud:<tenant>:<user>` / `nvr:phud-r:<tenant>:<user>` — counters, not
 * credentials (not listed in credential-binding.guard.test.ts, like the partner chat counter:
 * their INCR write is outside the guard's scan); they carry the tenant all the same.
 */
export async function partnerHuddleRate(
  redis: RateRedis | null | undefined,
  tenant: string,
  userId: string,
  kind: 'call' | 'read' = 'call'
): Promise<null | 'RATE_LIMITED' | 'BUSY'> {
  if (!redis) return 'BUSY'
  const user = String(userId).toLowerCase()
  const key = kind === 'read' ? `nvr:phud-r:${tenant}:${user}` : `nvr:phud:${tenant}:${user}`
  const max = kind === 'read' ? PARTNER_HUDDLE_READ_MAX : PARTNER_HUDDLE_RATE_MAX
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_HUDDLE_RATE_WINDOW_S)
    else if (n > max) {
      if ((await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_HUDDLE_RATE_WINDOW_S)
      return 'RATE_LIMITED'
    }
    return null
  } catch {
    return 'BUSY'
  }
}

/** true = under the limit (the plan's shape); a Redis failure counts as over (fail closed). */
export async function checkPartnerHuddleRate(
  redis: RateRedis | null | undefined,
  tenant: string = currentTenantKey(),
  userId: string
): Promise<boolean> {
  return (await partnerHuddleRate(redis, tenant, userId)) === null
}
