import { createHmac } from 'node:crypto'
import { config } from '../config.js'
import { OUTSIDE_ROOM_RE } from './chat-outside.js'
import { isMultiTenant } from './deployment-mode.js'
import { type HuddleSettings, outsideSfuServer, sfuConfigured } from './huddle-settings.js'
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
 * and the tag says nothing about either. On a multi-tenant deployment (a Hub shared deployment
 * serves many apps from one process; cloud) the app's tenant key is folded in too (review M-2):
 * one app clearing or changing its outside server closes only its own calls. Self-hosted tags
 * are unchanged.
 */
export function outsideRoomTag(): string {
  const app = isMultiTenant() ? `\u0000${currentTenantKey()}` : ''
  return createHmac('sha256', String(config.SESSION_SECRET ?? ''))
    .update(`outside-sfu\u0000${instanceKey()}${app}`)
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

/** Longer than the huddle settings cache (30 s per replica, huddle-settings.ts): by then no
 *  replica can still mint a token for the old outside server. */
export const OUTSIDE_CLOSE_AGAIN_MS = 35_000

/**
 * The outside media server was cleared or changed (`before` → `next`): close every room of this
 * instance (per app on a Hub shared deployment) on the OLD server with its old credentials —
 * afterwards nothing could evict anyone there. Once now, and once more after
 * OUTSIDE_CLOSE_AGAIN_MS (review M-3): another replica's settings cache may still hand out
 * old-server tokens for up to 30 s after the first close. Best-effort: a failed close warns.
 * Answers whether anything was scheduled. The prefix is computed now, in the caller's app.
 */
export function closeOldOutsideCalls(
  before: HuddleSettings,
  next: HuddleSettings,
  warn: (obj: Record<string, unknown>, msg: string) => void,
  later: (fn: () => void, ms: number) => void = (fn, ms) => {
    setTimeout(fn, ms).unref?.()
  }
): boolean {
  const was = outsideSfuServer(before)
  const now = outsideSfuServer(next)
  if (
    !was ||
    (now &&
      now.livekit_url === was.livekit_url &&
      now.livekit_api_key === was.livekit_api_key &&
      now.livekit_api_secret === was.livekit_api_secret)
  )
    return false
  const prefix = outsideRoomPrefix(outsideRoomTag())
  const close = () =>
    void sfuCloseAllRooms(was, { prefix }).catch((err) =>
      warn({ err }, 'huddle: closing calls on the old outside media server failed')
    )
  close()
  later(close, OUTSIDE_CLOSE_AGAIN_MS)
  return true
}
