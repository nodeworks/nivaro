import { createHmac } from 'node:crypto'
import { config } from '../config.js'
import { OUTSIDE_ROOM_RE } from './chat-outside.js'
import { isMultiTenant } from './deployment-mode.js'
import {
  getHuddleSettings,
  type HuddleSettings,
  outsideServerFingerprint,
  outsideSfuServer,
  retireOutsideServer,
  sameOutsideServer,
  sfuConfigured
} from './huddle-settings.js'
import { outsideRoomPrefix, type SfuServer, sfuCloseAllRooms } from './huddle-sfu.js'
import { instanceKey } from './instance-key.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Huddles in outside rooms (vendor chat part 2, Task 4). A room shared with an outside
 * organisation (services/chat-outside.ts) carries its huddle only on the OUTSIDE media server
 * (Settings → Huddles → Outside rooms), from the first person, relay only — never peer to peer
 * (a vendor's browser must not learn a staff member's network address) and never the internal
 * LiveKit or TURN. Not configured = no calls with vendors (`outside-media-off`).
 */

/**
 * This instance's tag in the LiveKit room names of outside huddles (huddle-sfu.ts
 * outsideSfuRoomName): a keyed hash of the deployment's own SESSION_SECRET and instance key, so
 * two environments sharing one vendor media server never name — or close — each other's rooms,
 * and the tag says nothing about either. The deployment's own addresses (ADMIN_URL, PUBLIC_URL)
 * are folded in too (review N-3). On a multi-tenant deployment (a Hub shared deployment
 * serves many apps from one process; cloud) the app's tenant key is folded in too (review M-2):
 * one app clearing or changing its outside server closes only its own calls.
 */
export function outsideRoomTag(): string {
  const app = isMultiTenant() ? `\u0000${currentTenantKey()}` : ''
  // Review N-3: the deployment's own addresses too, so two environments that share a vendor
  // media server AND a SESSION_SECRET and instance name still get different tags (each closes
  // only its own rooms). Case and trailing slashes do not count.
  const at = (u: unknown) =>
    String(u ?? '')
      .trim()
      .toLowerCase()
      .replace(/\/+$/, '')
  const where = `\u0000${at(config.ADMIN_URL)}\u0000${at(config.PUBLIC_URL)}`
  return createHmac('sha256', String(config.SESSION_SECRET ?? ''))
    .update(`outside-sfu\u0000${instanceKey()}${where}${app}`)
    .digest('hex')
    .slice(0, 10)
}

/** Calls with vendors refused: nothing set up (join reason, route copy). */
export const OUTSIDE_MEDIA_OFF_ERROR = 'Calls with vendors are not set up on this instance'

/**
 * Whether `room` is an outside room — decided by the key's shape alone (review M-5): outside
 * keys (`ch:out-<12 hex>`) are reserved (routes/chat.ts refuses them for any other channel), so
 * every outside-shaped key takes the stricter rules even when its row is missing or the lookup
 * fails. One answer for every caller (/ice, signal, seat, token): an outside room never falls
 * back to mesh or the internal media server. Async for the callers that already await it.
 */
export async function isOutsideRoom(room: string): Promise<boolean> {
  return OUTSIDE_ROOM_RE.test(String(room ?? ''))
}

/**
 * The media server a huddle in `room` uses, or null when it has none: an outside room → the
 * outside server only (null when not set, or set to the internal one); any other room → the
 * internal server when configured.
 */
export async function sfuServerFor(
  room: string,
  s: HuddleSettings
): Promise<{ server: SfuServer; outside: boolean } | null> {
  if (await isOutsideRoom(room)) {
    const server = outsideSfuServer(s)
    return server ? { server, outside: true } : null
  }
  if (!sfuConfigured(s)) return null
  return {
    server: {
      livekit_url: s.livekit_url as string,
      livekit_api_key: s.livekit_api_key as string,
      livekit_api_secret: s.livekit_api_secret as string
    },
    outside: false
  }
}

/** How often the old outside server's rooms are closed again after a change. */
export const OUTSIDE_CLOSE_EVERY_MS = 30_000
/**
 * How long a replaced outside server is treated as live for closing (review N-2): a stale
 * replica's settings copy (30 s, HUDDLE_SETTINGS_CACHE_MS) can mint a token for it until the
 * last moment, and anyone connected to it at the change holds a token LiveKit itself refreshed,
 * good for up to 10 minutes (LIVEKIT_REFRESHED_TOKEN_TTL_S; longer than our own 120 s token) —
 * with it they could reconnect to the old server; plus a margin. 30 s + 600 s + 60 s.
 * Spelled out so this module loads without reading other modules' values
 * (huddle-outside-close.test.ts checks the sum).
 */
export const OUTSIDE_RETIRE_WINDOW_MS = 690_000

/**
 * The outside media server was cleared or changed (`before` → `next`): fail closed against
 * anyone still reaching the OLD server through this instance (per app on a Hub shared
 * deployment), with its old credentials — afterwards nothing could evict them.
 *  - every other replica is told at once (`announce`, huddle-settings-bus.ts) and drops its
 *    cached settings, so it stops minting for the old server now, not when its copy expires;
 *  - this instance's rooms on the old server are closed now and again every
 *    OUTSIDE_CLOSE_EVERY_MS until OUTSIDE_RETIRE_WINDOW_MS has passed (cache TTL + refreshed token +
 *    margin), bounded — a token minted by a stale replica just before it heard the change can
 *    still connect late; a switch back to the old server stops the closes;
 *  - the old server is retired in this process for the window: the reconcile sweep closes our
 *    rooms there too (huddle-outside-reconcile.ts).
 * Best-effort per close: a failed close warns and the next one tries again. Answers whether the
 * server changed. The prefix is computed now, in the caller's app.
 */
export function closeOldOutsideCalls(
  before: HuddleSettings,
  next: HuddleSettings,
  warn: (obj: Record<string, unknown>, msg: string) => void,
  opts: {
    later?: (fn: () => void, ms: number) => void
    /** Tell the other replicas (fingerprint of the old server). */
    announce?: (oldServer: string) => void
    /** The settings as they stand when a repeated close is due (default: getHuddleSettings). */
    current?: () => Promise<HuddleSettings>
    /** This app's recorded room names and extra prefixes (a previous tag), read at each close
     *  (huddle-outside-rooms.ts): rooms made before a tag change are closed too. */
    known?: () => Promise<{ prefixes?: string[]; names?: string[] }>
    now?: () => number
  } = {}
): boolean {
  const was = outsideSfuServer(before)
  const now = outsideSfuServer(next)
  if (!was || sameOutsideServer(was, now)) return false
  const later =
    opts.later ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref?.()
    })
  const clock = opts.now ?? Date.now
  const current = opts.current ?? getHuddleSettings
  retireOutsideServer(was, clock() + OUTSIDE_RETIRE_WINDOW_MS)
  opts.announce?.(outsideServerFingerprint(was))
  const prefix = outsideRoomPrefix(outsideRoomTag())
  const close = async () => {
    const k = (await opts.known?.().catch(() => null)) ?? {}
    return sfuCloseAllRooms(was, { prefix, prefixes: k.prefixes, names: k.names }).catch((err) => {
      warn({ err }, 'huddle: closing calls on the old outside media server failed')
      return 0
    })
  }
  void close()
  let stopped = false
  const again = async () => {
    if (stopped) return
    // Switched back to the old server meanwhile: its calls are live again, never closed.
    const s = await current().catch(() => null)
    if (s && sameOutsideServer(outsideSfuServer(s), was)) {
      stopped = true
      return
    }
    await close()
  }
  for (
    let at = OUTSIDE_CLOSE_EVERY_MS;
    at <= OUTSIDE_RETIRE_WINDOW_MS;
    at += OUTSIDE_CLOSE_EVERY_MS
  )
    later(() => void again(), at)
  return true
}
