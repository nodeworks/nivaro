import { randomUUID } from 'node:crypto'
import { appPromoteRedis, type PromoteRedis } from '../promote-lock.js'

/**
 * One live Hub-as-code apply at a time, Hub-wide: nvr:hub:code:apply (SET NX PX 3 min, renewed
 * every 30 s by the runner beside the DB heartbeat, compare-and-delete on release) — the
 * promote / runbook lock pattern. Each step's own route still takes whatever lock it takes.
 * Hub mode is refused in cloud mode, so the key carries no tenant.
 */
export const CODE_LOCK_TTL_MS = 3 * 60_000
export const CODE_LOCK_RENEW_MS = 30_000
export const CODE_LOCK_KEY = 'nvr:hub:code:apply'

export interface CodeLock {
  /** A token when taken, null when held; throws when the lock store is down. */
  take(): Promise<string | null>
  renew(token: string): Promise<boolean>
  release(token: string): Promise<void>
}

const RENEW_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end"
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

export class CodeLockError extends Error {
  readonly code = 'LOCK_UNAVAILABLE'
}

export function redisCodeLock(redis: PromoteRedis): CodeLock {
  return {
    async take() {
      const token = randomUUID()
      let ok: unknown
      try {
        ok = await redis.set(CODE_LOCK_KEY, token, 'PX', CODE_LOCK_TTL_MS, 'NX')
      } catch {
        throw new CodeLockError(
          'The Hub cannot reach Redis to make sure only one apply runs at a time — try again shortly.'
        )
      }
      return ok === 'OK' ? token : null
    },
    async renew(token) {
      try {
        return (
          Number(await redis.eval(RENEW_SCRIPT, 1, CODE_LOCK_KEY, token, CODE_LOCK_TTL_MS)) === 1
        )
      } catch {
        return true
      }
    },
    async release(token) {
      await Promise.resolve(redis.eval(RELEASE_SCRIPT, 1, CODE_LOCK_KEY, token)).catch(
        () => undefined
      )
    }
  }
}

/** No Redis (a single-process dev Hub, tests): the same lock in this process only. */
const memHeld = { token: '', until: 0 }
export const memoryCodeLock: CodeLock = {
  async take() {
    if (memHeld.token && memHeld.until > Date.now()) return null
    memHeld.token = randomUUID()
    memHeld.until = Date.now() + CODE_LOCK_TTL_MS
    return memHeld.token
  },
  async renew(token) {
    if (memHeld.token !== token) return false
    memHeld.until = Date.now() + CODE_LOCK_TTL_MS
    return true
  },
  async release(token) {
    if (memHeld.token === token) {
      memHeld.token = ''
      memHeld.until = 0
    }
  }
}

export function defaultCodeLock(): CodeLock {
  const redis = appPromoteRedis()
  return redis ? redisCodeLock(redis) : memoryCodeLock
}
