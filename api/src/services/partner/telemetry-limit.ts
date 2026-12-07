import { currentTenantKey } from '../tenant-rooms.js'

/**
 * The partner telemetry budget (/api/partner/telemetry/*): its OWN per-person count, apart from
 * the shared partner API budget (services/partner/rate-limit.ts). A render loop's crash reports or
 * a burst of replay chunks spends this one only, so the person's real work keeps answering; and
 * the API budget never counts a beacon.
 */
export const PARTNER_TELEMETRY_RATE_MAX = 600
export const PARTNER_TELEMETRY_RATE_WINDOW_S = 5 * 60

type RateRedis = {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  ttl(key: string): Promise<number>
}

/**
 * Counts one partner telemetry call for `userId`: PARTNER_TELEMETRY_RATE_MAX per
 * PARTNER_TELEMETRY_RATE_WINDOW_S (Redis fixed window, the same shape as countPartnerApiCall; the
 * key carries the tenant). Answers null (counted, under the limit), 'RATE_LIMITED', or 'BUSY' (no
 * Redis, or a Redis error: fail closed).
 */
export async function countPartnerTelemetry(
  redis: RateRedis | null | undefined,
  userId: string
): Promise<null | 'RATE_LIMITED' | 'BUSY'> {
  if (!redis) return 'BUSY'
  const key = `nvr:partner-telemetry:${currentTenantKey()}:${String(userId).toLowerCase()}`
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_TELEMETRY_RATE_WINDOW_S)
    else if (n > PARTNER_TELEMETRY_RATE_MAX) {
      if ((await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_TELEMETRY_RATE_WINDOW_S)
      return 'RATE_LIMITED'
    }
    return null
  } catch {
    return 'BUSY'
  }
}
