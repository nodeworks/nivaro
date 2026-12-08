import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { huddleFetch, sfuDestinationAllowed } from './huddle-destinations.js'

/**
 * Large huddles (#2859): above a size the mesh (one upload per peer) stops
 * scaling, so browsers move to a LiveKit SFU — each uploads once and the
 * server fans out. This module is the pure part: the mode decision, the
 * opaque room name LiveKit sees, and the per-person access token.
 *
 * LiveKit access tokens are HS256 JWTs signed with the API secret: `iss` is
 * the API key, `sub` the participant identity, `video` the grant. The claims
 * are small and the algorithm fixed, so it is hand-rolled on node:crypto
 * rather than pulling a JWT library into the API. The secret is read from the
 * huddle settings and never logged or sent anywhere.
 */

export type HuddleMode = 'mesh' | 'sfu'

/** Lifetime of a minted token: long enough to connect, short enough to be useless later. */
export const SFU_TOKEN_TTL_S = 300
/** Outside rooms (vendor chat part 2): a join token is good for two minutes to connect. Once
 *  connected LiveKit refreshes it itself, so removal is the roster's job (review I-1,
 *  huddle-outside-reconcile.ts), never the token's expiry. */
export const OUTSIDE_SFU_TOKEN_TTL_S = 120
/** How long a token LiveKit itself refreshes for a connected participant stays good
 *  (livekit-server tokenDefaultTTL, 10 minutes; it never shortens a longer original). */
export const LIVEKIT_REFRESHED_TOKEN_TTL_S = 600

/**
 * Which way media travels once `count` people are in the huddle. A huddle that
 * moved to the SFU never goes back mid-call (a second migration would drop
 * audio for everyone); the mode resets when the huddle ends.
 */
export function decideHuddleMode(
  current: HuddleMode,
  count: number,
  s: { sfu: boolean; switch_at: number; force_sfu?: boolean }
): HuddleMode {
  if (current === 'sfu') return 'sfu'
  // Outside rooms (vendor chat part 2): on the SFU from the first person, never peer to peer.
  if (s.force_sfu) return 'sfu'
  if (!s.sfu) return 'mesh'
  return count > s.switch_at ? 'sfu' : 'mesh'
}

/**
 * The room name LiveKit sees: a hash of tenant + room key + the huddle SESSION
 * (a random id minted when the huddle starts, gone when it ends), so the SFU
 * (and anyone reading its logs or API) never learns the raw key — which names
 * a channel or a record — and a later huddle in the same room is a different
 * LiveKit room: a token or connection from the last one opens nothing.
 */
export function sfuRoomName(tenant: string | null, room: string, session: string): string {
  const digest = createHash('sha256')
    .update(`${tenant || '-'}\u0000${room}\u0000${session}`)
    .digest('hex')
  return `nvr-${digest.slice(0, 32)}`
}

/**
 * The LiveKit room name of an OUTSIDE room's huddle (vendor chat part 2): `nvr-o<tag>-<hash>`,
 * where `tag` names this instance (huddle-outside.ts outsideRoomTag). Two environments may share
 * one vendor media server; the tag lets each close only its own rooms (sfuCloseAllRooms).
 */
export function outsideSfuRoomName(
  tag: string,
  tenant: string | null,
  room: string,
  session: string
): string {
  return `${outsideRoomPrefix(tag)}${sfuRoomName(tenant, room, session).slice(4)}`
}

/** The name prefix of every outside room this instance makes on a media server. */
export function outsideRoomPrefix(tag: string): string {
  return `nvr-o${tag}-`
}

/** Participant identity: the person AND their socket, so two tabs are two participants. */
export function sfuIdentity(userId: string, socket: string): string {
  return `${userId}#${socket}`
}

export interface LiveKitGrant {
  room: string
  roomJoin: boolean
  canPublish: boolean
  canSubscribe: boolean
  /** Data channel messages: never — chat stays in Nivaro where it is gated and logged. */
  canPublishData?: boolean
  roomList?: boolean
  /** Which tracks the participant may publish (outside rooms: no other source). */
  canPublishSources?: Array<'microphone' | 'camera' | 'screen_share'>
  /** Server-side only (evictions, room teardown); never in a browser's token. */
  roomAdmin?: boolean
  /** Server-side only: create a room (outside rooms, the vendor LiveKit never auto-creates). */
  roomCreate?: boolean
}

export interface LiveKitClaims {
  iss: string
  sub: string
  jti: string
  name?: string
  nbf: number
  exp: number
  video: LiveKitGrant
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function sign(signingInput: string, secret: string): string {
  return createHmac('sha256', secret).update(signingInput).digest('base64url')
}

/** Mint a LiveKit access token (HS256). `now` in ms; `ttlS` defaults to 10 minutes. */
export function mintLiveKitToken(opts: {
  apiKey: string
  apiSecret: string
  identity: string
  name?: string | null
  grant: LiveKitGrant
  ttlS?: number
  now?: number
}): string {
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000)
  const claims: LiveKitClaims = {
    iss: opts.apiKey,
    sub: opts.identity,
    jti: opts.identity,
    ...(opts.name ? { name: opts.name } : {}),
    nbf: nowS,
    exp: nowS + (opts.ttlS ?? SFU_TOKEN_TTL_S),
    video: opts.grant
  }
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify(claims))
  const signingInput = `${header}.${payload}`
  return `${signingInput}.${sign(signingInput, opts.apiSecret)}`
}

/** Decode + verify one of our tokens (tests and the settings probe); null when it does not check out. */
export function verifyLiveKitToken(
  token: string,
  apiSecret: string,
  now = Date.now()
): LiveKitClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`, apiSecret))
  const given = Buffer.from(parts[2])
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    if (header?.alg !== 'HS256') return null
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as LiveKitClaims
    const nowS = Math.floor(now / 1000)
    if (typeof claims.exp !== 'number' || claims.exp <= nowS) return null
    if (typeof claims.nbf === 'number' && claims.nbf > nowS + 60) return null
    return claims
  } catch {
    return null
  }
}

/** The token a person gets to join one huddle's LiveKit room: publish + subscribe, 5 minutes. */
export function mintJoinToken(opts: {
  apiKey: string
  apiSecret: string
  tenant: string | null
  room: string
  session: string
  userId: string
  socket: string
  name: string | null
  now?: number
}): { token: string; room: string; identity: string; ttl_s: number } {
  const room = sfuRoomName(opts.tenant, opts.room, opts.session)
  const identity = sfuIdentity(opts.userId, opts.socket)
  const token = mintLiveKitToken({
    apiKey: opts.apiKey,
    apiSecret: opts.apiSecret,
    identity,
    name: opts.name,
    grant: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false },
    now: opts.now
  })
  return { token, room, identity, ttl_s: SFU_TOKEN_TTL_S }
}

/**
 * The token for a huddle in an outside room (vendor chat part 2) — staff and vendors alike: one
 * LiveKit room on the outside media server, two minutes, publish microphone/camera/screen only,
 * no data channel and never an admin, list or record grant. The grant is spelled out here in full
 * (no spread), so nothing added to another grant can leak into it. `seat` = the socket id (staff)
 * or the partner seat (`partner:<uuid>`); the browser must connect relay only.
 */
export function mintOutsideJoinToken(opts: {
  server: SfuServer
  tenant: string | null
  room: string
  session: string
  userId: string
  seat: string
  name: string | null
  /** The call's RECORDED LiveKit room name (huddle-outside-rooms.ts) — required: a token never
   *  names a room made from the tag here (review I-B nit). */
  roomName: string
  now?: number
}): {
  url: string
  token: string
  room: string
  identity: string
  ttl_s: number
  relay_only: true
} {
  const room = opts.roomName
  const identity = sfuIdentity(opts.userId, opts.seat)
  const token = mintLiveKitToken({
    apiKey: opts.server.livekit_api_key,
    apiSecret: opts.server.livekit_api_secret,
    identity,
    name: opts.name,
    grant: {
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ['microphone', 'camera', 'screen_share']
    },
    ttlS: OUTSIDE_SFU_TOKEN_TTL_S,
    now: opts.now
  })
  return {
    url: opts.server.livekit_url,
    token,
    room,
    identity,
    ttl_s: OUTSIDE_SFU_TOKEN_TTL_S,
    relay_only: true
  }
}

export interface SfuTokenInput {
  enabled: boolean
  sfu: boolean
  mode: HuddleMode
  session: string | null
  peers: Array<{ socket: string; user: string; name: string | null }>
  userId: string
  socket: string
}

export type SfuTokenDecision =
  | { ok: true; me: { socket: string; user: string; name: string | null }; session: string }
  | { ok: false; status: 404 | 409; error: string }

/**
 * Whether a person may have a token right now (pure; the route adds canSeeRoom
 * before it). Only a huddle that IS on the SFU hands out tokens — a mesh huddle
 * has no LiveKit room, and minting ahead would let a token outlive the switch —
 * and only to a socket the server lists in that huddle as this person.
 */
export function sfuTokenDecision(i: SfuTokenInput): SfuTokenDecision {
  if (!i.enabled || !i.sfu) {
    return { ok: false, status: 404, error: 'Large huddles are not configured on this instance' }
  }
  if (i.mode !== 'sfu' || !i.session) {
    return { ok: false, status: 409, error: 'This huddle is not on the media server' }
  }
  const me = i.peers.find((p) => p.socket === i.socket && p.user === i.userId)
  if (!me) return { ok: false, status: 409, error: 'Join the huddle first' }
  return { ok: true, me, session: i.session }
}

/** `wss://host[:port]` → `https://host[:port]` for LiveKit's HTTP (twirp) API. */
export function livekitHttpBase(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return null
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
    u.pathname = u.pathname.replace(/\/+$/, '')
    u.search = ''
    u.hash = ''
    return u.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export interface SfuServer {
  livekit_url: string
  livekit_api_key: string
  livekit_api_secret: string
}

/** One RoomService call with a server-side (roomAdmin) token; resolves to the HTTP status. */
async function twirp(
  s: SfuServer,
  method: string,
  body: Record<string, unknown>,
  grant: LiveKitGrant,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<Response> {
  const base = sfuDestinationAllowed(s.livekit_url) ? livekitHttpBase(s.livekit_url) : null
  if (!base) throw new Error('bad livekit url')
  const token = mintLiveKitToken({
    apiKey: s.livekit_api_key,
    apiSecret: s.livekit_api_secret,
    identity: 'nivaro-api',
    grant,
    ttlS: 60
  })
  return fetchImpl(`${base}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    // A redirect is a failure, never followed (finding 3): the address is the only destination.
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  })
}

const ADMIN = { roomJoin: false, canPublish: false, canSubscribe: false, roomAdmin: true }

/**
 * Drop one participant from a LiveKit room — the server-side half of every gate
 * the mesh already has: a leave, a stale presence, a membership revoked. A
 * LiveKit connection outlives its token, so the SFU must be told. Throws on a
 * failure (the caller logs; a participant LiveKit no longer knows is a success).
 */
export async function sfuRemoveParticipant(
  s: SfuServer,
  room: string,
  identity: string,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<void> {
  const res = await twirp(
    s,
    'RemoveParticipant',
    { room, identity },
    { ...ADMIN, room },
    fetchImpl,
    timeoutMs
  )
  if (!res.ok && res.status !== 404) throw new Error(`RemoveParticipant: HTTP ${res.status}`)
}

/**
 * Create one outside room on the vendor media server (review I-B). That server runs with
 * `auto_create: false`, so a join token alone never makes a room: Nivaro creates exactly the
 * call's CURRENT recorded room right before it hands out a token for it — a token kept for a
 * closed or superseded room can then never bring it back. Idempotent (an existing room is
 * answered as is). Short timeouts: nobody joining within 60 s, or everyone gone for 20 s, closes
 * it. Throws on a refusal: no token for a room that could not be made.
 */
export async function sfuCreateRoom(
  s: SfuServer,
  room: string,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<void> {
  const res = await twirp(
    s,
    'CreateRoom',
    { name: room, empty_timeout: 60, departure_timeout: 20, max_participants: 25 },
    { room, roomJoin: false, canPublish: false, canSubscribe: false, roomCreate: true },
    fetchImpl,
    timeoutMs
  )
  if (!res.ok) throw new Error(`CreateRoom: HTTP ${res.status}`)
}

/** Close a huddle's LiveKit room (everyone still connected is disconnected). */
export async function sfuDeleteRoom(
  s: SfuServer,
  room: string,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<void> {
  const res = await twirp(s, 'DeleteRoom', { room }, { ...ADMIN, room }, fetchImpl, timeoutMs)
  if (!res.ok && res.status !== 404) throw new Error(`DeleteRoom: HTTP ${res.status}`)
}

/** Every room on a media server, with its creation time in seconds (null when not given). */
export async function sfuListRooms(
  s: SfuServer,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<Array<{ name: string; created_s: number | null }>> {
  const list = { room: '', roomJoin: false, canPublish: false, canSubscribe: false, roomList: true }
  const res = await twirp(s, 'ListRooms', {}, list, fetchImpl, timeoutMs)
  if (!res.ok) throw new Error(`ListRooms: HTTP ${res.status}`)
  const body = (await res.json().catch(() => ({}))) as {
    rooms?: Array<{ name?: unknown; creation_time?: unknown }>
  }
  const out: Array<{ name: string; created_s: number | null }> = []
  for (const r of body.rooms ?? []) {
    if (typeof r?.name !== 'string' || !r.name) continue
    // int64 travels as a string in twirp JSON.
    const c = Number(r.creation_time)
    out.push({ name: r.name, created_s: Number.isFinite(c) && c > 0 ? c : null })
  }
  return out
}

/**
 * The identities connected to one room (outside-room reconcile, review I-1). A room the server
 * does not know (404) has nobody in it; any other failure throws, so a caller never reads an
 * unknown answer as "nobody there".
 */
export async function sfuListParticipants(
  s: SfuServer,
  room: string,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<string[]> {
  const res = await twirp(s, 'ListParticipants', { room }, { ...ADMIN, room }, fetchImpl, timeoutMs)
  if (res.status === 404) return []
  if (!res.ok) throw new Error(`ListParticipants: HTTP ${res.status}`)
  const body = (await res.json().catch(() => null)) as {
    participants?: Array<{ identity?: unknown }>
  } | null
  if (!body || typeof body !== 'object') throw new Error('ListParticipants: unreadable answer')
  return (body.participants ?? [])
    .map((p) => p?.identity)
    .filter((id): id is string => typeof id === 'string' && id !== '')
}

/**
 * Close this instance's rooms on a media server (vendor chat part 2): when an admin clears or
 * changes the outside server, everyone still connected there through THIS instance is dropped
 * with the OLD credentials (afterwards nothing could evict them). Only rooms whose name starts
 * with `opts.prefix` (outsideRoomPrefix) — another environment sharing the server keeps its
 * calls. Lists the rooms, then deletes each match; answers how many were closed. Throws when the
 * list fails or no prefix is given.
 */
export async function sfuCloseAllRooms(
  s: SfuServer,
  opts: {
    prefix: string
    /** More prefixes that are ours (a previous tag, for its window). */
    prefixes?: string[]
    /** Recorded full room names of ours (huddle-outside-rooms.ts), whatever their prefix. */
    names?: Iterable<string>
  },
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<number> {
  if (!opts?.prefix || !opts.prefix.startsWith('nvr-o'))
    throw new Error('A room prefix is required')
  const prefixes = [opts.prefix, ...(opts.prefixes ?? []).filter((p) => p.startsWith('nvr-o'))]
  const names = new Set(opts.names ?? [])
  let closed = 0
  for (const r of await sfuListRooms(s, fetchImpl, timeoutMs)) {
    if (!names.has(r.name) && !prefixes.some((p) => r.name.startsWith(p))) continue
    await sfuDeleteRoom(s, r.name, fetchImpl, timeoutMs)
    closed++
  }
  return closed
}

export type SfuProbe =
  | { ok: true; ms: number; rooms: number }
  | { ok: false; reason: 'bad-url' | 'unreachable' | 'unauthorized' | 'error'; detail?: string }

/**
 * The Settings → Huddles "Test media server" probe: lists rooms through
 * LiveKit's RoomService with a freshly minted token — a 200 proves the server
 * is reachable AND the key/secret pair is the one it was started with. Nothing
 * is created and nobody is called.
 */
export async function probeLiveKit(
  s: SfuServer,
  fetchImpl: typeof fetch = huddleFetch,
  timeoutMs = 5000
): Promise<SfuProbe> {
  const base = sfuDestinationAllowed(s.livekit_url) ? livekitHttpBase(s.livekit_url) : null
  if (!base) return { ok: false, reason: 'bad-url' }
  const token = mintLiveKitToken({
    apiKey: s.livekit_api_key,
    apiSecret: s.livekit_api_secret,
    identity: 'nivaro-settings-probe',
    grant: { room: '', roomJoin: false, canPublish: false, canSubscribe: false, roomList: true },
    ttlS: 60
  })
  const started = Date.now()
  try {
    const res = await fetchImpl(`${base}/twirp/livekit.RoomService/ListRooms`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized' }
    // Only a short status ever comes back; a redirect is refused, not followed.
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return { ok: false, reason: 'error', detail: 'Redirect refused' }
    }
    if (!res.ok) return { ok: false, reason: 'error', detail: `HTTP ${res.status}` }
    const body = (await res.json().catch(() => ({}))) as { rooms?: unknown[] }
    return { ok: true, ms: Date.now() - started, rooms: body.rooms?.length ?? 0 }
  } catch (err) {
    const name = (err as { name?: string })?.name
    return {
      ok: false,
      reason: 'unreachable',
      detail: name === 'TimeoutError' ? `No answer in ${timeoutMs} ms` : undefined
    }
  }
}
