import { currentTenantKey } from '../tenant-rooms.js'

/**
 * The partner chat budget (/api/partner/chat/* and /api/partner/presence/*): its OWN per-person
 * count, apart from the shared partner API budget (services/partner/rate-limit.ts, 300 / 5 min,
 * which bid replies and record work spend). A busy conversation, a typing burst or the presence
 * heartbeat spends this one only, so chat can never starve a bid reply; and the API budget never
 * counts a chat call. Same shape as the telemetry budget.
 */
export const PARTNER_CHAT_RATE_MAX = 600
export const PARTNER_CHAT_RATE_WINDOW_S = 5 * 60

type RateRedis = {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  ttl(key: string): Promise<number>
}

/**
 * Counts one partner chat / presence call for `userId`: PARTNER_CHAT_RATE_MAX per
 * PARTNER_CHAT_RATE_WINDOW_S (Redis fixed window; the key carries the tenant). Answers null
 * (counted, under the limit), 'RATE_LIMITED', or 'BUSY' (no Redis, or a Redis error: fail closed).
 */
export async function countPartnerChatCall(
  redis: RateRedis | null | undefined,
  userId: string
): Promise<null | 'RATE_LIMITED' | 'BUSY'> {
  if (!redis) return 'BUSY'
  // Not listed in credential-binding.guard.test.ts on purpose: a rate counter is not a
  // credential and its INCR write is outside the guard's scan (an entry it cannot find fails
  // as stale). The key carries the tenant all the same.
  const key = `nvr:partner-chat:${currentTenantKey()}:${String(userId).toLowerCase()}`
  try {
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, PARTNER_CHAT_RATE_WINDOW_S)
    else if (n > PARTNER_CHAT_RATE_MAX) {
      if ((await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_CHAT_RATE_WINDOW_S)
      return 'RATE_LIMITED'
    }
    return null
  } catch {
    return 'BUSY'
  }
}
