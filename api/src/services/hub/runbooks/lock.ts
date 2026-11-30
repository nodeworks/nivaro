import { randomUUID } from 'node:crypto'
import { appPromoteRedis, type PromoteRedis } from '../promote-lock.js'

/**
 * One live runbook run per environment: nvr:hub:runbook:<envId> (SET NX PX 3 min, renewed every
 * 30 s by its runner beside the DB heartbeat, compare-and-delete on release) — the promote /
 * data lock pattern. Each step's own action still takes its own lock (a promotion's, a scale
 * run's), so a runbook never runs beside a promotion it did not start. Hub mode is refused in
 * cloud mode, so the key carries no tenant.
 */
export const RUNBOOK_LOCK_TTL_MS = 3 * 60_000
export const RUNBOOK_LOCK_RENEW_MS = 30_000

export function hubRunbookLockKey(envId: number | string): string {
  return `nvr:hub:runbook:${envId}`
}

export interface RunbookLock {
  /** A token when taken, null when someone holds it; throws when the lock store is down. */
  take(envId: number): Promise<string | null>
  renew(envId: number, token: string): Promise<boolean>
  release(envId: number, token: string): Promise<void>
  held(envId: number): Promise<boolean>
}

const RENEW_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end"
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

export class RunbookLockError extends Error {
  readonly code = 'LOCK_UNAVAILABLE'
}

export function redisRunbookLock(redis: PromoteRedis): RunbookLock {
  return {
    async take(envId) {
      const token = randomUUID()
      let ok: unknown
      try {
        ok = await redis.set(hubRunbookLockKey(envId), token, 'PX', RUNBOOK_LOCK_TTL_MS, 'NX')
      } catch {
        throw new RunbookLockError(
          'The Hub cannot reach Redis to make sure only one runbook runs on this environment — try again shortly.'
        )
      }
      return ok === 'OK' ? token : null
    },
    async renew(envId, token) {
      try {
        return (
          Number(
            await redis.eval(RENEW_SCRIPT, 1, hubRunbookLockKey(envId), token, RUNBOOK_LOCK_TTL_MS)
          ) === 1
        )
      } catch {
        return true
      }
    },
    async release(envId, token) {
      await Promise.resolve(redis.eval(RELEASE_SCRIPT, 1, hubRunbookLockKey(envId), token)).catch(
        () => undefined
      )
    },
    async held(envId) {
      try {
        return (await redis.get(hubRunbookLockKey(envId))) != null
      } catch {
        return true
      }
    }
  }
}

/** No Redis (a single-process dev Hub, tests): the same lock in this process only. */
const memLocks = new Map<string, { token: string; until: number }>()
export const memoryRunbookLock: RunbookLock = {
  async take(envId) {
    const key = hubRunbookLockKey(envId)
    const held = memLocks.get(key)
    if (held && held.until > Date.now()) return null
    const token = randomUUID()
    memLocks.set(key, { token, until: Date.now() + RUNBOOK_LOCK_TTL_MS })
    return token
  },
  async renew(envId, token) {
    const held = memLocks.get(hubRunbookLockKey(envId))
    if (held?.token !== token) return false
    held.until = Date.now() + RUNBOOK_LOCK_TTL_MS
    return true
  },
  async release(envId, token) {
    const key = hubRunbookLockKey(envId)
    if (memLocks.get(key)?.token === token) memLocks.delete(key)
  },
  async held(envId) {
    const h = memLocks.get(hubRunbookLockKey(envId))
    return !!h && h.until > Date.now()
  }
}

export function defaultRunbookLock(): RunbookLock {
  const redis = appPromoteRedis()
  return redis ? redisRunbookLock(redis) : memoryRunbookLock
}
