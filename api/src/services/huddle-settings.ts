import { createHmac } from 'node:crypto'
import { config } from '../config.js'
import { registerAppKeyed } from './app-forget.js'
import { perAppJobs } from './deployment-mode.js'
import { decryptValue, encryptValue, isEncrypted } from './encryption.js'
import { validIceUrl, validLiveKitUrl, withPlatformDestinations } from './huddle-destinations.js'
import type { SfuServer } from './huddle-sfu.js'
import { instanceValue, saveInstanceValue } from './instance-row.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Huddle (#2457) ICE configuration — the STUN/TURN servers browsers use to
 * find each other. TURN is infrastructure that differs per environment (a
 * laptop needs none, staging and production each run their own coturn), so it
 * lives under the `huddle` key of THIS instance's `nivaro_settings_overrides`
 * row, next to the Traffic Map detectors (#2223) — never in the shared
 * nivaro_settings row and never a migration.
 *
 * Secrets never reach a browser. With a coturn shared secret
 * (`use-auth-secret` / `static-auth-secret`) every signed-in person gets their
 * own time-limited credential (username `<expiry>:<user id>`, password
 * HMAC-SHA1 of that username), minted per request by `iceServersFor`. A plain
 * static TURN username/password is handed out as is — it is already the thing
 * the browser must send.
 *
 * Hub shared deployment (0.3.215): each app uses the huddle settings it saved itself (Nivaro Cloud
 * still replaces the addresses with the platform's: huddle-destinations.ts). They live in the
 * app's own database, under the deployment's instance key (a move to shared carries the app's
 * row there: services/move-carry.ts). There the three secrets are stored sealed with the app's own
 * key (enc:v1, services/encryption.ts); a value that does not open reads as not set.
 */

export const HUDDLE_OVERRIDE_KEY = 'huddle'
export const HUDDLE_MASK = '••••••'
/** Mesh audio: every extra person costs every browser a stream, so the cap is low. */
const MAX_PARTICIPANTS_CAP = 16
/** With an SFU (#2859) each browser uploads once, so the cap can be a real room. */
const SFU_MAX_PARTICIPANTS_CAP = 100
const SFU_DEFAULT_MAX = 25
const DEFAULT_SWITCH_AT = 5
const DEFAULT_TTL_S = 3600
/** Calls in rooms shared with a vendor (vendor chat part 2): always on the outside SFU. */
export const OUTSIDE_MAX_PARTICIPANTS = 25

export interface HuddleSettings {
  /** Huddles may be started on this instance (default on). */
  enabled: boolean
  /** STUN urls; empty = none (host candidates only — one network). Never a third party by default:
   *  browsers on an internal network must not contact anyone nobody opted in to. */
  stun_urls: string[]
  /** TURN(S) urls; empty = no relay (same network / direct only). */
  turn_urls: string[]
  /** Static TURN credential (long-term credential mode). */
  turn_username: string | null
  turn_credential: string | null
  /** coturn shared secret (`use-auth-secret`) — wins over the static pair. */
  turn_secret: string | null
  /** Lifetime of a minted credential, seconds. */
  turn_ttl_s: number
  /** Soft cap on people in one huddle (mesh 2–16, default 8; with an SFU 2–100, default 25). */
  max_participants: number
  /** Large huddles (#2859): a LiveKit SFU browsers move to above `switch_at` people.
   *  `wss://` url; null = mesh only. */
  livekit_url: string | null
  livekit_api_key: string | null
  /** Signs the per-person LiveKit access tokens; never leaves the server. */
  livekit_api_secret: string | null
  /** A huddle whose participant count would EXCEED this moves to the SFU. */
  switch_at: number
  /** Vendor chat part 2: the media server for huddles in rooms shared with a vendor (outside
   *  rooms). Public-facing and never the internal one (`livekit_url`); every such huddle is on it
   *  from the first person, relay only. null = calls with vendors are off. Never in cloud mode. */
  outside_livekit_url: string | null
  outside_livekit_api_key: string | null
  /** Signs the outside LiveKit tokens; never leaves the server. */
  outside_livekit_api_secret: string | null
}

export const HUDDLE_DEFAULTS: HuddleSettings = {
  enabled: true,
  stun_urls: [],
  turn_urls: [],
  turn_username: null,
  turn_credential: null,
  turn_secret: null,
  turn_ttl_s: DEFAULT_TTL_S,
  max_participants: 8,
  livekit_url: null,
  livekit_api_key: null,
  livekit_api_secret: null,
  switch_at: DEFAULT_SWITCH_AT,
  outside_livekit_url: null,
  outside_livekit_api_key: null,
  outside_livekit_api_secret: null
}

const SECRET_KEYS: ReadonlySet<keyof HuddleSettings> = new Set<keyof HuddleSettings>([
  'turn_credential',
  'turn_secret',
  'livekit_api_secret',
  'outside_livekit_api_secret'
])

/** The SFU path exists only with a url, a key and a secret. */
export function sfuConfigured(
  s: Pick<HuddleSettings, 'livekit_url' | 'livekit_api_key' | 'livekit_api_secret'>
): boolean {
  return !!(s.livekit_url && s.livekit_api_key && s.livekit_api_secret)
}

/** Same LiveKit server? Compared on the address with case and trailing slashes ignored. */
function sameServer(a: string | null, b: string | null): boolean {
  if (!a || !b) return false
  const n = (u: string) => u.trim().toLowerCase().replace(/\/+$/, '')
  return n(a) === n(b)
}

/** The outside media server address is the internal one (a save must be refused). */
export function outsideSameServer(
  s: Pick<HuddleSettings, 'livekit_url' | 'outside_livekit_url'>
): boolean {
  return sameServer(s.outside_livekit_url, s.livekit_url)
}

/** The outside media server (vendor rooms), or null: not fully set, or the internal one. */
export function outsideSfuServer(
  s: Pick<
    HuddleSettings,
    'livekit_url' | 'outside_livekit_url' | 'outside_livekit_api_key' | 'outside_livekit_api_secret'
  >
): SfuServer | null {
  if (!s.outside_livekit_url || !s.outside_livekit_api_key || !s.outside_livekit_api_secret) {
    return null
  }
  // Never the internal server: vendor browsers must not reach the one staff use inside.
  if (sameServer(s.outside_livekit_url, s.livekit_url)) return null
  return {
    livekit_url: s.outside_livekit_url,
    livekit_api_key: s.outside_livekit_api_key,
    livekit_api_secret: s.outside_livekit_api_secret
  }
}

/** Calls with vendors are possible on this instance (an outside media server is set). */
export function outsideSfuConfigured(s: Parameters<typeof outsideSfuServer>[0]): boolean {
  return outsideSfuServer(s) !== null
}

function urlList(raw: unknown, scheme: RegExp): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]/) : []
  const out: string[] = []
  for (const v of list) {
    const s = String(v ?? '').trim()
    // No user info, transport query only (finding 3): the probe dials these addresses.
    if (!s || !validIceUrl(s, scheme)) continue
    if (!out.includes(s)) out.push(s)
    if (out.length >= 8) break
  }
  return out
}

function text(raw: unknown, max = 500): string | null {
  if (raw == null) return null
  const s = String(raw).trim()
  return s ? s.slice(0, max) : null
}

/** Stored JSON → settings (pure; anything unreadable falls back to the default). */
export function normalizeHuddleSettings(raw: unknown): HuddleSettings {
  const src =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const ttl = Number(src.turn_ttl_s)
  const max = Number(src.max_participants)
  const switchAt = Number(src.switch_at)
  const livekitUrl = text(src.livekit_url, 300)
  const sfu = {
    livekit_url: validLiveKitUrl(livekitUrl),
    livekit_api_key: text(src.livekit_api_key, 200),
    livekit_api_secret: text(src.livekit_api_secret)
  }
  // The participant cap depends on how media travels: mesh or SFU.
  const cap = sfuConfigured(sfu) ? SFU_MAX_PARTICIPANTS_CAP : MAX_PARTICIPANTS_CAP
  const defaultMax = sfuConfigured(sfu) ? SFU_DEFAULT_MAX : HUDDLE_DEFAULTS.max_participants
  return {
    enabled: src.enabled !== false,
    stun_urls: urlList(src.stun_urls, /^stuns?:/i),
    turn_urls: urlList(src.turn_urls, /^turns?:/i),
    turn_username: text(src.turn_username, 200),
    turn_credential: text(src.turn_credential),
    turn_secret: text(src.turn_secret),
    turn_ttl_s:
      Number.isFinite(ttl) && ttl > 0
        ? Math.min(86_400, Math.max(60, Math.round(ttl)))
        : DEFAULT_TTL_S,
    max_participants:
      Number.isFinite(max) && max > 0 ? Math.min(cap, Math.max(2, Math.round(max))) : defaultMax,
    ...sfu,
    switch_at:
      Number.isFinite(switchAt) && switchAt > 0
        ? Math.min(SFU_MAX_PARTICIPANTS_CAP, Math.max(2, Math.round(switchAt)))
        : DEFAULT_SWITCH_AT,
    outside_livekit_url: validLiveKitUrl(text(src.outside_livekit_url, 300)),
    outside_livekit_api_key: text(src.outside_livekit_api_key, 200),
    outside_livekit_api_secret: text(src.outside_livekit_api_secret)
  }
}

/** What the Settings page sees: secrets replaced by the mask. */
export function maskHuddleSettings(s: HuddleSettings): HuddleSettings {
  return {
    ...s,
    turn_credential: s.turn_credential ? HUDDLE_MASK : null,
    turn_secret: s.turn_secret ? HUDDLE_MASK : null,
    livekit_api_secret: s.livekit_api_secret ? HUDDLE_MASK : null,
    outside_livekit_api_secret: s.outside_livekit_api_secret ? HUDDLE_MASK : null
  }
}

/**
 * Merge an admin's patch over what is stored. A secret field carrying the mask
 * keeps the stored value; null or '' clears it. A patch that configures the SFU
 * for the first time without naming a cap lets the cap re-default (8 → 25):
 * the mesh default was never a choice about an SFU.
 */
export function mergeHuddlePatch(stored: HuddleSettings, patch: unknown): HuddleSettings {
  const p =
    patch && typeof patch === 'object' && !Array.isArray(patch)
      ? (patch as Record<string, unknown>)
      : {}
  const next: Record<string, unknown> = { ...stored }
  for (const k of Object.keys(HUDDLE_DEFAULTS) as Array<keyof HuddleSettings>) {
    if (!(k in p)) continue
    if (SECRET_KEYS.has(k) && p[k] === HUDDLE_MASK) continue
    next[k] = p[k]
  }
  if (
    !sfuConfigured(stored) &&
    sfuConfigured(next as unknown as HuddleSettings) &&
    !('max_participants' in p) &&
    stored.max_participants === HUDDLE_DEFAULTS.max_participants
  ) {
    next.max_participants = undefined
  }
  return normalizeHuddleSettings(next)
}

// ── Storage (30 s cache per tenant; the PATCH route busts it) ─────────────────
// Keyed by tenant: in cloud mode one process serves many tenants, each with its own row.
/** How long a replica serves its cached huddle settings without reading them again. */
export const HUDDLE_SETTINGS_CACHE_MS = 30_000
const cache = registerAppKeyed(new Map<string, { at: number; value: HuddleSettings }>())

export function bustHuddleSettingsCache(): void {
  cache.clear()
}

/**
 * A short, non-reversible name for an outside media server (address + key, keyed by this
 * deployment's SESSION_SECRET): what a settings-change announcement carries between replicas
 * instead of anything secret (huddle-settings-bus.ts).
 */
export function outsideServerFingerprint(s: SfuServer): string {
  const n = s.livekit_url.trim().toLowerCase().replace(/\/+$/, '')
  return createHmac('sha256', String(config.SESSION_SECRET ?? ''))
    .update(`outside-server\u0000${n}\u0000${s.livekit_api_key}`)
    .digest('hex')
    .slice(0, 16)
}

/** Same outside media server (address with case and trailing slashes ignored, same key)? */
export function sameOutsideServer(a: SfuServer | null, b: SfuServer | null): boolean {
  return !!a && !!b && outsideServerFingerprint(a) === outsideServerFingerprint(b)
}

/**
 * Outside media servers this process stopped using, per app, each until a time (security
 * review of M-3): while a retired server may still hold a connection a stale replica minted for
 * it, the reconcile sweep closes this instance's rooms on it (huddle-outside-reconcile.ts).
 * Process memory only: the credentials never leave the settings row and this process.
 */
const retired = registerAppKeyed(new Map<string, Array<{ server: SfuServer; until: number }>>())

/** Remember `server` as retired for the current app until `until` (ms). */
export function retireOutsideServer(
  server: SfuServer,
  until: number,
  tenant: string = currentTenantKey()
): void {
  const list = (retired.get(tenant) ?? []).filter((r) => !sameOutsideServer(r.server, server))
  list.push({ server, until })
  retired.set(tenant, list.slice(-8))
}

/** The current app's retired outside servers still inside their window (expired ones dropped);
 *  never `current` (an admin who switched back to a server un-retires it). */
export function retiredOutsideServers(
  current: SfuServer | null,
  now = Date.now(),
  tenant: string = currentTenantKey()
): SfuServer[] {
  const live = (retired.get(tenant) ?? []).filter((r) => r.until > now)
  if (live.length) retired.set(tenant, live)
  else retired.delete(tenant)
  return live.map((r) => r.server).filter((srv) => !sameOutsideServer(srv, current))
}

/**
 * Another replica changed the huddle settings of `tenant` (huddle-settings-bus.ts): drop this
 * process's cached copy at once, so it stops minting tokens for an old outside server now rather
 * than when its cache expires. When the copy it held named the outside server that was replaced
 * (`oldServer` fingerprint), that server is retired here too for `windowMs`: this process may
 * have minted for it, and its own reconcile sweep then closes our rooms there.
 */
export function heardHuddleSettingsChange(
  tenant: string,
  oldServer: string | null,
  windowMs: number,
  now = Date.now()
): void {
  const held = cache.get(tenant)
  cache.delete(tenant)
  const server = held ? outsideSfuServer(held.value) : null
  if (server && oldServer && outsideServerFingerprint(server) === oldServer)
    retireOutsideServer(server, now + windowMs, tenant)
}

/** Stored secrets opened (sealed on a shared deployment, plain elsewhere); one that does not
 *  open is dropped (read as not set) rather than handed out as cipher text. */
export function openHuddleSecrets(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  for (const k of SECRET_KEYS) {
    const v = out[k]
    if (!isEncrypted(v)) continue
    try {
      out[k] = decryptValue(v as string)
    } catch {
      out[k] = null
    }
  }
  return out
}

/** What is stored: on a shared deployment the secrets sealed with the app's key. */
export function sealHuddleSecrets(s: HuddleSettings): HuddleSettings {
  if (!perAppJobs()) return s
  const out = { ...s } as Record<string, unknown>
  for (const k of SECRET_KEYS) {
    const v = out[k]
    if (typeof v === 'string' && v && !isEncrypted(v)) out[k] = encryptValue(v)
  }
  return out as unknown as HuddleSettings
}

async function readStored(): Promise<{
  row: Awaited<ReturnType<typeof instanceValue>>['row']
  value: HuddleSettings
}> {
  const { row, value } = await instanceValue(HUDDLE_OVERRIDE_KEY)
  return { row, value: normalizeHuddleSettings(openHuddleSecrets(value)) }
}

/** This instance's huddle settings (defaults when the table is missing or unreadable). */
export async function getHuddleSettings(): Promise<HuddleSettings> {
  const tenant = currentTenantKey()
  const hit = cache.get(tenant)
  if (hit && Date.now() - hit.at < HUDDLE_SETTINGS_CACHE_MS) return hit.value
  let value = HUDDLE_DEFAULTS
  try {
    // Cloud mode: the platform's media servers, never a tenant's (huddle-destinations.ts).
    value = withPlatformDestinations((await readStored()).value)
  } catch {
    /* table absent / DB not ready — defaults */
    value = withPlatformDestinations(HUDDLE_DEFAULTS)
  }
  cache.set(tenant, { at: Date.now(), value })
  return value
}

export async function saveHuddleSettings(patch: unknown): Promise<HuddleSettings> {
  const { row, value: stored } = await readStored()
  const next = mergeHuddlePatch(stored, patch)
  await saveInstanceValue(row, HUDDLE_OVERRIDE_KEY, sealHuddleSecrets(next))
  bustHuddleSettingsCache()
  return withPlatformDestinations(next)
}

export interface IceServer {
  urls: string[]
  username?: string
  credential?: string
}

/** coturn `use-auth-secret` credential: username `<expiry>:<id>`, password = HMAC-SHA1(secret, username) base64. */
export function turnRestCredential(
  secret: string,
  userId: string,
  ttlS: number,
  now = Date.now()
): { username: string; credential: string } {
  const username = `${Math.floor(now / 1000) + ttlS}:${userId}`
  const credential = createHmac('sha1', secret).update(username).digest('base64')
  return { username, credential }
}

/**
 * The ICE servers a signed-in person's browser gets (pure given the settings). Nothing
 * configured = an empty list: host candidates reach people on the same network. TURN
 * entries (a relay anyone holding the credential can push traffic through) go out only
 * with `turn: true` — the caller has proven the person is about to talk in a room they
 * can see; a plain lookup gets STUN at most.
 */
export function iceServersFrom(
  s: HuddleSettings,
  userId: string,
  now = Date.now(),
  turn = true
): IceServer[] {
  const out: IceServer[] = []
  if (s.stun_urls.length) out.push({ urls: s.stun_urls })
  if (turn && s.turn_urls.length) {
    if (s.turn_secret) {
      out.push({
        urls: s.turn_urls,
        ...turnRestCredential(s.turn_secret, userId, s.turn_ttl_s, now)
      })
    } else if (s.turn_username && s.turn_credential) {
      out.push({ urls: s.turn_urls, username: s.turn_username, credential: s.turn_credential })
    } else {
      out.push({ urls: s.turn_urls })
    }
  }
  return out
}

export interface IceResponse {
  enabled: boolean
  iceServers: IceServer[]
  ttl_s: number
  max_participants: number
}

/**
 * The /ice answer (pure given the settings): nothing at all while huddles are off, STUN only
 * for a lookup without a room, TURN credentials only for a room the person can see (checked
 * by the caller-supplied `canSee`).
 */
export async function iceResponseFor(
  s: HuddleSettings,
  userId: string,
  room: string | null,
  canSee: (room: string) => Promise<boolean>,
  now = Date.now()
): Promise<IceResponse> {
  const base = {
    ttl_s: s.turn_secret ? s.turn_ttl_s : 86_400,
    max_participants: s.max_participants
  }
  if (!s.enabled) return { enabled: false, iceServers: [], ...base }
  const turn = !!room && (await canSee(room))
  return { enabled: true, iceServers: iceServersFrom(s, userId, now, turn), ...base }
}

export async function iceServersFor(
  userId: string,
  room: string | null,
  canSee: (room: string) => Promise<boolean>
): Promise<IceResponse> {
  return iceResponseFor(await getHuddleSettings(), userId, room, canSee)
}
