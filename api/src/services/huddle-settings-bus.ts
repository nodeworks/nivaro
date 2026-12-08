import type { Redis } from 'ioredis'
import { heardHuddleSettingsChange } from './huddle-settings.js'

/**
 * Huddle settings changes reach every replica at once (security review of M-3). The settings are
 * cached per replica for 30 s (huddle-settings.ts); after an admin clears or changes the outside
 * (vendor) media server, a replica still holding the old copy would keep minting tokens for the
 * old server until its copy expired. The process that saved announces the change on the
 * deployment's Redis channel; every other process drops that app's cached copy at once and, when
 * its copy named the replaced outside server, retires that server for the window (its reconcile
 * sweep then closes our rooms there).
 *
 * The message carries the app (tenant key), the announcing process and a fingerprint of the old
 * outside server (huddle-settings.ts outsideServerFingerprint) — never an address, key or secret.
 * Without Redis nothing is announced: copies expire on their TTL and the repeated closes cover it.
 */

/** The deployment's channel (REDIS_CHANNEL_PREFIX keeps two APIs on one Redis apart). */
export const huddleSettingsChannel = (): string =>
  `${process.env.REDIS_CHANNEL_PREFIX ?? ''}nvr:huddle-settings`

export interface HuddleSettingsChange {
  /** The app (tenant key; '' self-hosted). */
  t: string
  /** The announcing process. */
  i: string
  /** Fingerprint of the outside server that was replaced, or null. */
  o: string | null
}

/** Announce a change of the current app's huddle settings. Never throws. */
export function announceHuddleSettingsChange(
  redis: Pick<Redis, 'publish'> | null | undefined,
  change: HuddleSettingsChange
): void {
  try {
    if (!redis) return
    Promise.resolve(redis.publish(huddleSettingsChannel(), JSON.stringify(change))).catch(() => {})
  } catch {
    /* Redis away: the other copies expire on their TTL */
  }
}

/** Parse one announcement (null when malformed). */
export function parseHuddleSettingsChange(raw: string): HuddleSettingsChange | null {
  try {
    const m = JSON.parse(raw) as Partial<HuddleSettingsChange>
    if (typeof m.t !== 'string' || typeof m.i !== 'string' || m.t.length > 200) return null
    const o = typeof m.o === 'string' && /^[0-9a-f]{16}$/.test(m.o) ? m.o : null
    return { t: m.t, i: m.i, o }
  } catch {
    return null
  }
}

/**
 * Listen for other processes' announcements (boot). Answers the function that stops listening,
 * or null without Redis. `windowMs` = how long a replaced outside server stays retired here.
 */
export async function startHuddleSettingsBus(opts: {
  redis: Pick<Redis, 'duplicate'> | null | undefined
  instance: string
  windowMs: number
  warn?: (obj: Record<string, unknown>, msg: string) => void
}): Promise<(() => void) | null> {
  const base = opts.redis
  if (!base || typeof base.duplicate !== 'function') return null
  let conn: Redis | null = null
  try {
    conn = base.duplicate()
    conn.on('error', () => {})
    await conn.subscribe(huddleSettingsChannel())
    conn.on('message', (_c: string, raw: string) => {
      const m = parseHuddleSettingsChange(raw)
      if (!m || m.i === opts.instance) return
      heardHuddleSettingsChange(m.t, m.o, opts.windowMs)
    })
    const live = conn
    return () => {
      void live.quit().catch(() => {})
    }
  } catch (err) {
    opts.warn?.({ err }, 'huddle settings: could not listen for changes from other processes')
    try {
      conn?.disconnect()
    } catch {
      /* already gone */
    }
    return null
  }
}
