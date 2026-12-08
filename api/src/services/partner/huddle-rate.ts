import { currentTenantKey } from '../tenant-rooms.js'

/**
 * The partner huddle limiter (vendor chat part 2): at most PARTNER_HUDDLE_RATE_MAX huddle calls
 * (join, ping, state, token, ring answer) per person per minute, on top of the partner chat
 * budget. The presence read and the leave spend the chat budget only (a roster read must not
 * starve state changes; a goodbye must always land). A call heartbeats every 15 s and refreshes its token every ~2 minutes, so
 * 60 a minute leaves a wide margin for one person and still stops a loop.
 */
export const PARTNER_HUDDLE_RATE_MAX = 60
export const PARTNER_HUDDLE_RATE_WINDOW_S = 60

type RateRedis = {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  ttl(key: string): Promise<number>
}

/**
 * Counts one partner huddle call. Answers null (counted, under the limit), 'RATE_LIMITED', or
 * 'BUSY' (no Redis, or a Redis error: fail closed). Key `nvr:phud:<tenant>:<user>` — a counter,
 * not a credential (not listed in credential-binding.guard.test.ts, like the partner chat
 * counter: its INCR write is outside the guard's scan); it carries the tenant all the same.
 */
export async function partnerHuddleRate(
  redis: RateRedis | null | undefined,
  tenant: string,
  userId: string
): Promise<null | 'RATE_LIMITED' | 'BUSY'> {
  if (!redis) return 'BUSY'
  const key = `nvr:phud:${tenant}:${String(userId).toLowerCase()}`
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_HUDDLE_RATE_WINDOW_S)
    else if (n > PARTNER_HUDDLE_RATE_MAX) {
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
