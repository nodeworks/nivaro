import { OUTSIDE_ROOM_RE, outsideRoomOf } from './chat-outside.js'
import { type HuddleSettings, outsideSfuServer, sfuConfigured } from './huddle-settings.js'
import type { SfuServer } from './huddle-sfu.js'

/**
 * Huddles in outside rooms (vendor chat part 2, Task 4). A room shared with an outside
 * organisation (services/chat-outside.ts) carries its huddle only on the OUTSIDE media server
 * (Settings → Huddles → Outside rooms), from the first person, relay only — never peer to peer
 * (a vendor's browser must not learn a staff member's network address) and never the internal
 * LiveKit or TURN. Not configured = no calls with vendors (`outside-media-off`).
 */

/** Calls with vendors refused: nothing set up (join reason, route copy). */
export const OUTSIDE_MEDIA_OFF_ERROR = 'Calls with vendors are not set up on this instance'

/**
 * Whether `room` is an outside room. A key that is not outside-shaped is answered without a
 * read; a lookup that FAILS answers true, so the stricter rules apply (fail closed: an outside
 * room never falls back to mesh or the internal media server because a read broke).
 */
export async function isOutsideRoom(room: string): Promise<boolean> {
  const key = String(room ?? '')
  if (!OUTSIDE_ROOM_RE.test(key)) return false
  try {
    return (await outsideRoomOf(key)) !== null
  } catch {
    return true
  }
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
