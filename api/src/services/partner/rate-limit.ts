import { currentTenantKey } from '../tenant-rooms.js'

/** Requests per partner user per window, across the signed-in partner routes (core
 *  /api/partner/* and extension routes that ask for the partner caller, ctx.partners.caller). */
export const PARTNER_API_RATE_MAX = 300
export const PARTNER_API_RATE_WINDOW_S = 5 * 60

type RateRedis = {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  ttl(key: string): Promise<number>
}

/**
 * Counts one partner API request for `userId`: PARTNER_API_RATE_MAX per PARTNER_API_RATE_WINDOW_S
 * (Redis fixed window; the key carries the tenant). One INCR per request; the window is set on
 * the first count, and re-set only on the over-limit path when a key somehow has none (so a lost
 * EXPIRE never locks a person out for good). Answers null (counted, under the limit),
 * 'RATE_LIMITED', or 'BUSY' (no Redis, or a Redis error: fail closed).
 */
export async function countPartnerApiCall(
  redis: RateRedis | null | undefined,
  userId: string
): Promise<null | 'RATE_LIMITED' | 'BUSY'> {
  if (!redis) return 'BUSY'
  const key = `nvr:partner-api:${currentTenantKey()}:${String(userId).toLowerCase()}`
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_API_RATE_WINDOW_S)
    else if (n > PARTNER_API_RATE_MAX) {
      if ((await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_API_RATE_WINDOW_S)
      return 'RATE_LIMITED'
    }
    return null
  } catch {
    return 'BUSY'
  }
}
