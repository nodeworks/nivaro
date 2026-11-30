import { randomUUID } from 'node:crypto'
import { runInBackgroundPool } from '../../../db/pool-context.js'
import { appPromoteRedis, type PromoteRedis } from '../promote-lock.js'
import { createRun, HEARTBEAT_MS, patchRun } from './runs.js'
import { DrError, type DrRun, type DrRunKind } from './types.js'

/**
 * One Hub recovery run at a time (backup, drill, standby restore share it): the Redis lock
 * nvr:hub:dr:run (SET NX PX 5 min, renewed with the heartbeat, compare-and-delete on release) —
 * the data lock's pattern; in-process only when the Hub has no Redis. Hub mode is refused in
 * cloud mode and on a shared deployment, so the key carries no tenant.
 */

export const DR_LOCK_KEY = 'nvr:hub:dr:run'
const LOCK_TTL_MS = 5 * 60_000

const RENEW =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end"
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

export interface DrLock {
  take(): Promise<string | null>
  renew(token: string): Promise<void>
  release(token: string): Promise<void>
}

function redisLock(redis: PromoteRedis): DrLock {
  return {
    async take() {
      const token = randomUUID()
      try {
        return (await redis.set(DR_LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX')) === 'OK'
          ? token
          : null
      } catch {
        throw new DrError('DR_BUSY', 'The Hub cannot reach Redis to hold its recovery lock.', 503)
      }
    },
    async renew(token) {
      await Promise.resolve(redis.eval(RENEW, 1, DR_LOCK_KEY, token, LOCK_TTL_MS)).catch(
        () => undefined
      )
    },
    async release(token) {
      await Promise.resolve(redis.eval(RELEASE, 1, DR_LOCK_KEY, token)).catch(() => undefined)
    }
  }
}

// In-process fallback (a Redis-less dev Hub, tests): one holder per process.
let memHolder: { token: string; until: number } | null = null
export const memoryDrLock: DrLock = {
  async take() {
    if (memHolder && memHolder.until > Date.now()) return null
    const token = randomUUID()
    memHolder = { token, until: Date.now() + LOCK_TTL_MS }
    return token
  },
  async renew(token) {
    if (memHolder?.token === token) memHolder.until = Date.now() + LOCK_TTL_MS
  },
  async release(token) {
    if (memHolder?.token === token) memHolder = null
  }
}

export function _resetDrLockForTests(): void {
  memHolder = null
}

export function defaultDrLock(): DrLock {
  const redis = appPromoteRedis()
  return redis ? redisLock(redis) : memoryDrLock
}

export interface RunCtx {
  id: number
  beat(): Promise<void>
}

export interface StartedRun {
  id: number
  done: Promise<DrRun['status']>
}

/**
 * Takes the lock (DR_BUSY when held), records the run and runs `body` in the background pool
 * with a heartbeat. The body answers the run's final fields; a throw records `failed` (a
 * DrError's message, never driver text).
 */
export async function startDrRun(
  o: { kind: DrRunKind; via: DrRun['started_via']; by?: string | null; source?: string | null },
  body: (ctx: RunCtx) => Promise<Parameters<typeof patchRun>[1]>,
  deps: { lock?: DrLock } = {}
): Promise<StartedRun> {
  const lock = deps.lock ?? defaultDrLock()
  const token = await lock.take()
  if (!token)
    throw new DrError(
      'DR_BUSY',
      'Another Hub recovery run (a backup, drill or standby restore) is going: try again when it ends.'
    )
  let id: number
  try {
    id = await createRun({ kind: o.kind, via: o.via, by: o.by, source: o.source })
  } catch (e) {
    await lock.release(token)
    throw e
  }
  const beat = async () => {
    await patchRun(id, { beat: true }).catch(() => undefined)
    await lock.renew(token)
  }
  const timer = setInterval(() => void beat(), HEARTBEAT_MS)
  timer.unref?.()
  const done = runInBackgroundPool(async () => {
    try {
      const out = await body({ id, beat })
      await patchRun(id, { status: 'done', ...out, finished: true })
      return 'done' as const
    } catch (e) {
      const message =
        e instanceof DrError
          ? e.message
          : 'The run failed unexpectedly. The Hub log has the details.'
      // Never the error itself: a database error's message carries every bound value (password
      // hashes, tokens, sealed blobs). The kind, the run and the driver's code only.
      if (!(e instanceof DrError)) {
        const x = (e ?? {}) as { code?: unknown; number?: unknown; name?: unknown }
        const code = [x.code, x.number, x.name].find(
          (v) => typeof v === 'number' || (typeof v === 'string' && v.length <= 40)
        )
        console.error('[hub-dr] run failed', o.kind, id, code ?? 'unknown')
      }
      await patchRun(id, {
        status: 'failed',
        error: message,
        ...(e instanceof DrError ? { result: { code: e.code, ...(e.extra ?? {}) } } : {}),
        finished: true
      }).catch(() => undefined)
      return 'failed' as const
    } finally {
      clearInterval(timer)
      await lock.release(token)
    }
  })
  return { id, done }
}
