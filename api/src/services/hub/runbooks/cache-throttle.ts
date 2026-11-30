import { appPromoteRedis, type PromoteRedis } from '../promote-lock.js'

/**
 * "Clear the app's caches" at most once a minute per environment, whoever asks (a runbook step,
 * a person on the route, a script with a hub:write key): every call moves the app's
 * configuration number, so every process of the app drops its cached configuration and reads it
 * again — a loop of them would keep a whole app cold. nvr:hub:caches-clear:<envId> (SET NX PX);
 * without Redis (a single-process dev Hub, tests) the same rule in this process. Hub mode is
 * refused in cloud mode, so the key carries no tenant.
 */
export const CACHE_CLEAR_EVERY_MS = 60_000

export function cacheClearKey(envId: number | string): string {
  return `nvr:hub:caches-clear:${envId}`
}

/** Takes the environment's slot; answers false when it was cleared less than a minute ago. */
export type CacheClearThrottle = (envId: number) => Promise<boolean>

const memSlots = new Map<number, number>()

export function memoryCacheThrottle(now: () => number = Date.now): CacheClearThrottle {
  return async (envId) => {
    const until = memSlots.get(envId) ?? 0
    if (until > now()) return false
    memSlots.set(envId, now() + CACHE_CLEAR_EVERY_MS)
    return true
  }
}

export function redisCacheThrottle(redis: PromoteRedis): CacheClearThrottle {
  return async (envId) => {
    try {
      return (await redis.set(cacheClearKey(envId), '1', 'PX', CACHE_CLEAR_EVERY_MS, 'NX')) === 'OK'
    } catch {
      // Redis down: fall back to this process's own minute (never unthrottled).
      return memoryCacheThrottle()(envId)
    }
  }
}

export function defaultCacheThrottle(): CacheClearThrottle {
  const redis = appPromoteRedis()
  return redis ? redisCacheThrottle(redis) : memoryCacheThrottle()
}
