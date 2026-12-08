import { createHash } from 'node:crypto'
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'
import { isHubSmokeAccount, roleAllowsSignIn } from '../auth/role-sign-in.js'
import { regenerateForSignIn, sessionForeign } from '../auth/session.js'
import { db } from '../db/index.js'
import { mobileSignInEnabled } from '../lib/mobile-clients.js'
import { ACCESS_PREFIX, DEVICE_ACCESS_PREFIX, scopeTokens } from '../lib/oauth.js'
import {
  ACCESS_PENDING_MESSAGE,
  accessPendingFor,
  accessPendingRefusals,
  accessPendingRouteAllowed
} from '../services/access-pending.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { rateWindowKey } from '../services/app-redis-keys.js'
import { withAuthDeadline } from '../services/auth-deadline.js'
import { effectiveRole, endLiveGrantsOf } from '../services/break-glass-grants.js'
import { cacheSetting } from '../services/cache-config.js'
import { registerCache } from '../services/cache-registry.js'
import { appNowForAuth } from '../services/chaos/clock.js'
import { autoJoinOnRequest } from '../services/chat-default-joins.js'
import { isMultiTenant } from '../services/deployment-mode.js'
import { BROWSER_KEY_NAME, ipInCidr, journeyKeyRefusal } from '../services/hub-link/journey-key.js'
import { touchMasqueradeMarker } from '../services/masquerade-marker.js'
import {
  mcpOAuthEnabled,
  normalizedPath,
  oauthAudienceRefusal,
  oauthScopeRefusal
} from '../services/mcp-config.js'
import { applyMcpConnectionScope } from '../services/mcp-scope.js'
import { resolveAccessToken } from '../services/oauth-store.js'
import {
  directTokenSignInRefused,
  type PartnerRefusalCode,
  partnerAccountInfo,
  partnerSecondFactor,
  partnerSetupOpen,
  partnerSignInRefusal
} from '../services/partner-accounts.js'
import {
  type PartnerHost,
  partnerHostOf,
  partnerSetupRouteAllowed
} from '../services/partner-hosts.js'
import { notePrincipalKind, onPermissionCacheReset } from '../services/permission-cache.js'
import { scopeAllows, scopesAreOpen } from '../services/permissions.js'
import { setTraceUser, span } from '../services/request-trace.js'
import { hasPermission } from '../services/special-permissions.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { callerBreakerCheck } from '../services/traffic-breaker.js'
import { inflightAuth } from '../services/traffic-inflight.js'
import type { Role, User } from '../types.js'
import { settleWorkspaceHeader } from './workspace.js'

export interface ApiKeyScope {
  collection: string
  actions: string[]
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set when the request authenticated via a named API key (nvk_*). */
    apiKeyScopes?: ApiKeyScope[]
    /** Numeric per-minute rate limit configured on the API key, if any. */
    apiKeyRateLimit?: number | null
    apiKeyId?: number | null
    /** Set when an admin runs a request AS an API key (nvq_*): the key whose
     *  scopes, restrictions, depth cap and sandbox flag bound this request.
     *  Never attributed to the key in the request log or its usage stamps. */
    apiKeySimulatedId?: number | null
    /** Set when the request authenticated via a masquerade token (nvm_*) — the admin who issued it. */
    masqueradeAdminId?: string
    /**
     * How this request authenticated — stamped by `authenticate` so the API
     * logger can tell an integration's token call from a person's session.
     * 'teams' = a Bot Connector call (/api/teams/messages) acting as the linked person.
     * 'device' = a first-party phone app's token (nvd_), the person signed in like a session.
     */
    authMethod?:
      | 'session'
      | 'token'
      | 'api_key'
      | 'masquerade'
      | 'key_sim'
      | 'oauth'
      | 'teams'
      | 'device'
    /** Set when the request authenticated with a phone app's token (nvd_): its sign-in (grant)… */
    deviceGrantId?: string
    /** …and the phone's name as the app gave it, when it did. */
    deviceName?: string
    /** Set when the request authenticated with an OAuth access token (nvo_*) from a connected app. */
    oauthClientId?: string
    oauthGrantId?: string
    /** The connected app's registered name (its grant), for the request log and Traffic Map,
     *  and its grant's scope tokens (#2492). */
    oauthClientName?: string
    oauthScopes?: string[]
    /** The API key's own name — labels chat messages an assistant posts with it (#2492) and
     *  names MCP callers (services/mcp-calls.ts). */
    apiKeyName?: string
    /** An in-process tool call made by POST /api/mcp (services/mcp-config.ts). */
    mcpInner?: boolean
  }
}

/**
 * Every refusal carries a machine code beside its sentence, so a caller can
 * tell an expired key from a blocked address from a missing scope without
 * reading prose — and so the request log can group failures by cause.
 */
function httpError(
  statusCode: number,
  message: string,
  code?: string
): Error & { statusCode: number; code?: string } {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) })
}

const KEY_WINDOW_SECONDS = 60

/**
 * Per-key request limit. `rate_limit_per_minute` was stored on the key and
 * read onto the request, and nothing ever counted against it. A fixed
 * one-minute window in Redis; over the limit the caller gets 429 with
 * Retry-After. Redis trouble lets the request through — a counter that
 * cannot be read must not take an integration down.
 */
async function enforceKeyRateLimit(
  req: FastifyRequest,
  reply: FastifyReply,
  keyId: string | number,
  limit: number
): Promise<void> {
  await enforceRateLimit(req, reply, {
    bucket: String(keyId),
    limit,
    code: 'API_KEY_RATE_LIMITED',
    message: (wait) =>
      `This API key is limited to ${limit} requests per minute. Try again in ${wait} seconds.`
  })
}

/**
 * The fixed one-minute window behind the per-key limit, for any bucket (MCP connections use it
 * too, #2469). Over the limit it throws 429 with Retry-After and `retryAfter` on the error;
 * Redis trouble lets the request through.
 */
export async function enforceRateLimit(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    bucket: string
    limit: number
    code: string
    message: (waitSeconds: number) => string
    /** How many units this request spends (a batch of MCP tool calls spends one each). */
    cost?: number
  }
): Promise<void> {
  const { bucket, limit } = opts
  const cost = Math.max(1, Math.floor(opts.cost ?? 1))
  const nowSec = Math.floor(Date.now() / 1000)
  const windowStart = Math.floor(nowSec / KEY_WINDOW_SECONDS) * KEY_WINDOW_SECONDS
  const resetAt = windowStart + KEY_WINDOW_SECONDS
  let count = 0
  try {
    // A counter that does not answer lets the request through, like one that errors.
    const results = await withAuthDeadline(
      req.server.redis
        .multi()
        .incrby(rateWindowKey(bucket, windowStart), cost)
        .expire(rateWindowKey(bucket, windowStart), KEY_WINDOW_SECONDS + 5)
        .exec(),
      'the rate-limit counter'
    )
    count = Number(results?.[0]?.[1] ?? 0)
  } catch {
    return
  }
  if (!Number.isFinite(count) || count <= 0) return
  void reply.header('X-RateLimit-Limit', String(limit))
  void reply.header('X-RateLimit-Remaining', String(Math.max(limit - count, 0)))
  void reply.header('X-RateLimit-Reset', String(resetAt))
  if (count > limit) {
    const wait = Math.max(resetAt - nowSec, 1)
    void reply.header('Retry-After', String(wait))
    throw Object.assign(httpError(429, opts.message(wait), opts.code), { retryAfter: wait })
  }
}

/** nivaro_users.last_access used to be written ONLY at OIDC login, so a
 *  7-day session or a static-token user read "last active Sep 1" while
 *  working all day. Every authenticated request now touches
 *  it, throttled to once per user per 5 minutes in-process and written
 *  fire-and-forget so auth never waits on it. Masquerade requests never
 *  touch the TARGET (the admin is the one active); API-key requests track
 *  last_used_at on the key instead. */
const LAST_ACCESS_TOUCH_MS = 5 * 60_000
const lastAccessTouched = registerAppKeyed(new Map<string, number>())
function touchLastAccess(userId: string) {
  const now = Date.now()
  const key = `${currentTenantKey()}|${userId}`
  const prev = lastAccessTouched.get(key) ?? 0
  if (now - prev < LAST_ACCESS_TOUCH_MS) return
  lastAccessTouched.set(key, now)
  if (lastAccessTouched.size > 5000) lastAccessTouched.clear()
  void db('nivaro_users')
    .where({ id: userId })
    .update({ last_access: new Date(now) })
    .catch(() => undefined)
}

// ─── Identity rows (#C2, 2026-10-27) ─────────────────────────────────────────
/**
 * The active user row a request signs in with (session, View-as target, OAuth grant owner,
 * API key owner), shared by the requests of the next few seconds: a record page fires ~20
 * calls at once and each read the same row, often twice (the maintenance hook and the
 * route's own authenticate). Only rows FOUND active are kept — an inactive or missing
 * account is always read fresh — and every caller gets its own copy (authenticate
 * decorates the user object per request).
 *
 * Only where attachIdentitySeam ran (the cache-config route plugin, at boot).
 * Keyed by tenant + user id; at most IDENTITY_CACHE_TTL_MS / the instance's cache config
 * (≤ 5 s, Database → Caches; IDENTITY_CACHE=off turns it off). This process forgets rows
 * on any write to nivaro_users it sends (attachIdentitySeam — except the last_access
 * touch), when the permission cache's access versions move, on a configuration epoch move
 * and from the cache console; a write on ANOTHER replica (a suspension, a role change)
 * shows within the TTL. The role row is not kept here: it comes through the driver-seam
 * configuration cache, busted by role writes.
 */
const IDENTITY_MAX = 5_000
type IdentityEntry = { at: number; row: User }
const identityRows = registerAppKeyed(new Map<string, IdentityEntry>())
const identityInflight = registerAppKeyed(new Map<string, Promise<User | undefined>>())
let identityGen = 0
const identityCounters = { hits: 0, misses: 0, busts: 0, stale_served: 0 }

/**
 * How old a kept row may be and still answer when the fresh read TIMES OUT (EFP production's
 * daily replication snapshot locks nivaro_users for ~15 s around 4:35 AM ET: every request's
 * sign-in read timed out and a record page failed 41 calls at once, 2026-11-25). Only a request
 * timeout, never another error, and never a row this process has forgotten (a write to
 * nivaro_users here, an access-version move, a config epoch, the cache console). The price: a
 * suspension or role change made on ANOTHER replica in the last two minutes is not seen while
 * the database cannot answer.
 */
export const IDENTITY_STALE_ON_TIMEOUT_MS = 120_000

/** Exported for tests: is this the driver's request timeout (tedious ETIMEOUT / its message)? */
export function isDbRequestTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; message?: unknown }
  if (e.code === 'ETIMEOUT') return true
  return (
    typeof e.message === 'string' && /Timeout: Request failed to complete in \d+ms/.test(e.message)
  )
}

let staleLoggedAt = 0
/** One warning per 10 s while sign-ins run on kept rows (a lock lasts ~15 s; no flood). */
function noteStaleIdentity(userId: unknown, ageMs: number): void {
  const now = Date.now()
  if (now - staleLoggedAt < 10_000) return
  staleLoggedAt = now
  // biome-ignore lint/suspicious/noConsole: a sign-in on a kept row must be visible in the server log
  console.warn(
    `[auth] sign-in read timed out; answered from a kept identity row (user ${String(userId)}, ${Math.round(ageMs / 1000)} s old; ${identityCounters.stale_served} so far)`
  )
}

/** The kept row a timed-out read may fall back to (a copy), or undefined. */
function staleIdentityRow(key: string, err: unknown): User | undefined {
  if (!isDbRequestTimeout(err)) return undefined
  const hit = identityRows.get(key)
  if (!hit || Date.now() - hit.at > IDENTITY_STALE_ON_TIMEOUT_MS) return undefined
  identityCounters.stale_served++
  noteStaleIdentity(hit.row.id, Date.now() - hit.at)
  return { ...hit.row }
}

function identityTtlMs(): number {
  return cacheSetting('identity.enabled') ? cacheSetting('identity.ttl_ms') : 0
}

function identityKey(id: unknown): string {
  return `${currentTenantKey()}|${String(id).toLowerCase()}`
}

/** Forget kept identity rows: one person's (any tenant), or everyone's. */
export function forgetIdentityRows(userId?: string | number | null): void {
  identityCounters.busts++
  identityGen++
  if (userId == null || userId === '') {
    identityRows.clear()
    return
  }
  const suffix = `|${String(userId).toLowerCase()}`
  for (const k of identityRows.keys()) if (k.endsWith(suffix)) identityRows.delete(k)
}

export function identityCacheStats(): Record<string, number> {
  return { entries: identityRows.size, ttl_ms: identityTtlMs(), ...identityCounters }
}

let identityRegistered = false
function registerIdentityBusts(): void {
  if (identityRegistered) return
  identityRegistered = true
  registerCache('identity-rows', 'Active user rows requests sign in with (≤ 5 s)', () =>
    forgetIdentityRows()
  )
  onPermissionCacheReset((userId) => forgetIdentityRows(userId))
}

/** The one write to nivaro_users that never changes who someone is (touchLastAccess). */
const LAST_ACCESS_TOUCH_RE =
  /^\s*update\s+\[?nivaro_users\]?\s+set\s+\[?last_access\]?\s*=\s*@p0\s+where\s+\[?id\]?\s*=\s*@p1\s*$/i
const USERS_WRITE_RE = /\b(?:insert|update|delete|merge|truncate|drop|alter)\b/i
const USERS_RE = /\bnivaro_users\b/i

/** Exported for tests: does this statement change a kept identity row? */
export function isIdentityWrite(sql: string): boolean {
  if (!sql || !USERS_RE.test(sql) || !USERS_WRITE_RE.test(sql)) return false
  return !LAST_ACCESS_TOUCH_RE.test(sql)
}

type IdentityEmitter = { on: (ev: string, fn: (...a: unknown[]) => void) => unknown }
const identitySeams = new WeakSet<object>()
/** No seam, no cache: a process that cannot hear its own nivaro_users writes keeps nothing. */
let identitySeamAttached = false
/** Forget identity rows when this process writes nivaro_users (a knex client; the
 *  cache-config route plugin attaches the request and background pools). */
export function attachIdentitySeam(client: IdentityEmitter | null | undefined): void {
  if (!client || typeof client.on !== 'function' || identitySeams.has(client)) return
  identitySeams.add(client)
  identitySeamAttached = true
  registerIdentityBusts()
  const seen = (q: unknown) => {
    const sql = (q as { sql?: unknown } | null)?.sql
    if (typeof sql === 'string' && identityRows.size > 0 && isIdentityWrite(sql))
      forgetIdentityRows()
  }
  client.on('query', seen)
  // After the statement too: a read that started before the write must not keep its row.
  client.on('query-response', (_r: unknown, q: unknown) => seen(q))
}

/** The active user row with this id (a copy), through the identity cache. */
async function activeUserById(id: unknown): Promise<User | undefined> {
  const ttl = identityTtlMs()
  if (ttl <= 0 || !identitySeamAttached || id == null || id === '') {
    return db<User>('nivaro_users').where({ id, status: 'active' }).first()
  }
  registerIdentityBusts()
  const key = identityKey(id)
  const now = Date.now()
  const hit = identityRows.get(key)
  if (hit && now - hit.at < ttl) {
    identityCounters.hits++
    return { ...hit.row }
  }
  identityCounters.misses++
  let p = identityInflight.get(key)
  if (!p) {
    const gen = identityGen
    const started = Date.now()
    p = Promise.resolve(db<User>('nivaro_users').where({ id, status: 'active' }).first())
      .then((row) => {
        // The database said no (suspended, deleted): a later timeout must never bring it back.
        if (!row) identityRows.delete(key)
        if (row && gen === identityGen) {
          if (identityRows.size >= IDENTITY_MAX) {
            const oldest = identityRows.keys().next().value
            if (oldest !== undefined) identityRows.delete(oldest)
          }
          identityRows.delete(key)
          identityRows.set(key, { at: started, row: { ...row } })
        }
        return row
      })
      .finally(() => identityInflight.delete(key))
    identityInflight.set(key, p)
  }
  let row: User | undefined
  try {
    row = await p
  } catch (err) {
    const stale = staleIdentityRow(key, err)
    if (stale) return stale
    throw err
  }
  return row ? { ...row } : undefined
}

/** The administrator test every request makes (req.isAdmin): the role grants admin access. */
function roleIsAdmin(role: Pick<Role, 'admin_access'> | null | undefined): boolean {
  return role?.admin_access ?? false
}

async function hydrateRole(
  req: FastifyRequest,
  user: User,
  opts?: { touch?: boolean; session?: boolean; partnerOnHost?: boolean }
) {
  // The role row WITH the account's Nivaro Hub break-glass grant, one statement
  // (services/break-glass-grants.ts): a grant that has ended (or cannot be read) runs as the
  // role it replaced whenever the current role carries admin access, and is ended for real in
  // the background — the request check is the authority whether or not the expiry job ticks.
  const eff = await effectiveRole<Role & Record<string, unknown>>(user)
  if (eff.ended) {
    endLiveGrantsOf(eff.ended)
    if (eff.roleId !== (user.role ?? null)) user = { ...user, role: eff.roleId as User['role'] }
  }
  req.breakGlass = eff.live ? { ref: eff.live.ref, ends_at: eff.live.ends_at } : null
  const role = (eff.role as Role | null) ?? null
  // A role with sign-in turned off (app_access false) admits no person by any
  // credential — the one place every sign-in path passes (services/users.ts
  // roleAllowsSignIn). A session ends here, so the next page asks for sign-in.
  // A partner account's session on its own partner host (judged by sessionPrincipal just before:
  // the host matches and the account is 'active' / 'pending') is admitted whatever the role says.
  if (!roleAllowsSignIn(role, user, { partnerOnHost: opts?.partnerOnHost === true })) {
    if (opts?.session) await req.session.destroy()
    throw httpError(
      401,
      'Sign-in is turned off for your role. Ask an administrator if you need access.',
      'SIGN_IN_DISABLED'
    )
  }
  req.user = user
  setTraceUser(String(user.id))
  if (opts?.touch !== false) touchLastAccess(String(user.id))
  req.userRole = role ?? null
  req.isAdmin = roleIsAdmin(role)
  // An x-workspace header parked before sign-in is honoured only for a workspace the caller
  // belongs to (middleware/workspace.ts).
  settleWorkspaceHeader(req)
}

// ─── IPv4 CIDR matching ───────────────────────────────────────────────────────

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    out = out * 256 + n
  }
  return out >>> 0
}

/** CIDR match, IPv4 and IPv6. A bare IP (no slash) is treated as /32 (/128). */
export function cidrMatch(ip: string, cidr: string): boolean {
  // IPv6 (a range or an address that is not IPv4-mapped): node:net BlockList (journey-key.ts).
  if (cidr.includes(':') || (ip.includes(':') && !/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)))
    return ipInCidr(ip, cidr)
  // Normalize IPv4-mapped IPv6 (::ffff:1.2.3.4) as produced by Node sockets
  const cleanIp = ip.replace(/^::ffff:/i, '')
  const [range, bitsStr] = cidr.trim().split('/')
  const bits = bitsStr === undefined ? 32 : Number(bitsStr)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false

  const ipInt = ipv4ToInt(cleanIp)
  const rangeInt = ipv4ToInt(range)
  if (ipInt === null || rangeInt === null) return false
  if (bits === 0) return true

  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (ipInt & mask) >>> 0 === (rangeInt & mask) >>> 0
}

// ─── API key (nvk_*) authentication ───────────────────────────────────────────

interface ApiKeyRow {
  id: string | number
  name: string
  key_hash: string
  prefix: string
  user: string
  scopes: string | null
  scope_restrictions: string | null
  expires_at: Date | string | null
  rate_limit_per_minute: number | null
  ip_allowlist: string | null
  last_used_at: Date | string | null
  is_active: boolean
  sandbox?: boolean | number
  graphql_max_depth?: number | null
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

const LAST_USED_THROTTLE_MS = 60_000

async function authenticateApiKey(req: FastifyRequest, reply: FastifyReply, token: string) {
  // Stamped before the lookup: a refused key is still an API-key attempt in
  // the request log, even when no key row matches it.
  req.authMethod = 'api_key'
  const hash = createHash('sha256').update(token).digest('hex')
  const key = (await db<ApiKeyRow>('nivaro_api_keys').where({ key_hash: hash }).first()) as
    | ApiKeyRow
    | undefined
  if (!key) throw httpError(401, 'Invalid API key', 'API_KEY_INVALID')
  // From here the failure belongs to a known key — the request log names it.
  req.apiKeyId = Number(key.id)
  await applyApiKey(req, reply, key, false)
}

/**
 * An admin running a request AS a key (#625): the key's own identity, scopes,
 * row restrictions, depth cap and sandbox flag bind the request exactly as
 * they bind the key's holder — so the playground shows the errors that
 * holder sees. Not counted against the key: no IP check (the admin's
 * browser is not the partner's host), no rate-limit tick, no last-used
 * stamp, no attribution in the request log.
 */
async function authenticateSimulatedKey(req: FastifyRequest, reply: FastifyReply, token: string) {
  req.authMethod = 'key_sim'
  const raw = await withAuthDeadline(req.server.redis.get(`keysim:${token}`), 'the key store')
  if (!raw) throw httpError(401, 'The run-as-key session expired', 'KEY_SIM_EXPIRED')
  let payload: { key_id?: string | number; admin_id?: string; t?: unknown }
  try {
    payload = JSON.parse(raw) as { key_id?: string | number; admin_id?: string; t?: unknown }
  } catch {
    throw httpError(401, 'The run-as-key session expired', 'KEY_SIM_EXPIRED')
  }
  if (tenantTagRefused(payload.t))
    throw httpError(401, 'The run-as-key session expired', 'KEY_SIM_EXPIRED')
  const key = (await db<ApiKeyRow>('nivaro_api_keys').where({ id: payload.key_id }).first()) as
    | ApiKeyRow
    | undefined
  if (!key) throw httpError(401, 'That API key no longer exists', 'API_KEY_INVALID')
  // The admin who started the run-as must still be one (a demoted admin's token ends here).
  if (!(await issuingAdminStillAdmin(payload.admin_id)))
    throw httpError(401, 'The run-as-key session expired', 'KEY_SIM_EXPIRED')
  req.apiKeySimulatedId = Number(key.id)
  req.masqueradeAdminId = payload.admin_id
  await applyApiKey(req, reply, key, true)
}

async function applyApiKey(
  req: FastifyRequest,
  reply: FastifyReply,
  key: ApiKeyRow,
  simulated: boolean
) {
  if (!(key.is_active === true || (key.is_active as unknown) === 1)) {
    throw httpError(401, 'This API key has been switched off', 'API_KEY_REVOKED')
  }

  if (key.expires_at && new Date(key.expires_at).getTime() < appNowForAuth()) {
    throw httpError(
      401,
      `This API key expired on ${new Date(key.expires_at).toISOString().slice(0, 10)}`,
      'API_KEY_EXPIRED'
    )
  }

  const allowlist = simulated ? [] : parseJsonArray<string>(key.ip_allowlist)
  if (allowlist.length > 0) {
    const ip = req.ip ?? ''
    if (!allowlist.some((cidr) => cidrMatch(ip, cidr))) {
      throw httpError(
        403,
        `This API key may not be used from ${ip || 'this address'}`,
        'API_KEY_IP_NOT_ALLOWED'
      )
    }
  }

  const limit = Number(key.rate_limit_per_minute)
  if (!simulated && Number.isFinite(limit) && limit > 0)
    await enforceKeyRateLimit(req, reply, key.id, limit)

  const user = await activeUserById(key.user)
  if (!user)
    throw httpError(401, 'The account behind this API key is not active', 'API_KEY_OWNER_INACTIVE')

  await hydrateRole(req, user, { touch: false })
  // A Hub browser journey's temporary key (services/hub-link/journey-key.ts): only the app's
  // screens and their reads — never export, files, GraphQL, MCP, writes or credential routes.
  if (key.name === BROWSER_KEY_NAME && isHubSmokeAccount(user)) {
    const why = journeyKeyRefusal(req.method, req.url ?? '')
    if (why) throw httpError(403, why, 'JOURNEY_KEY_REFUSED')
  }
  // Key-level row scoping: rides the user object so getUserScopeEnforcement
  // (which never sees the request) can merge it with the owner's own scopes.
  const restrictions = parseJsonArray<{ dimension: string; values: Array<string | number> }>(
    key.scope_restrictions
  ).filter((r) => r && typeof r.dimension === 'string' && Array.isArray(r.values))
  if (restrictions.length > 0) user.api_key_scope_restrictions = restrictions
  // Sandbox keys (#166): writes simulate instead of persisting.
  if (key.sandbox === true || key.sandbox === 1) {
    user.api_key_sandbox = true
    // The items API and GraphQL rehearse a sandbox key's writes. Every other
    // route would store them, so a sandbox key may only read there.
    const path = (req.url ?? '').split('?')[0]
    const rehearsed =
      /^\/api\/items(\/|$)/.test(path) ||
      /^(\/api)?\/graphql\/?$/.test(path) ||
      // a read that is a POST only because it carries a body
      path === '/api/users/cards' ||
      path === '/api/batch-get' ||
      path === '/api/activity/labels' ||
      path === '/api/activity/feed' ||
      /^\/api\/partner-needs\/[^/]+$/.test(path) ||
      path === '/api/picker-badges' ||
      path === '/api/cell-locks/read' ||
      /^\/api\/field-config\/[^/]+\/project$/.test(path) ||
      // MCP protocol messages; the tool calls inside are judged one by one
      path === '/api/mcp'
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !rehearsed) {
      throw httpError(
        403,
        'A sandbox key stores nothing. It can read everywhere and rehearse writes through the items API and GraphQL.',
        'SANDBOX_KEY_READ_ONLY'
      )
    }
  }
  // Per-key GraphQL cost cap (#162).
  if (key.graphql_max_depth != null) user.api_key_graphql_max_depth = Number(key.graphql_max_depth)
  req.apiKeyScopes = parseJsonArray<ApiKeyScope>(key.scopes)
  // Scopes narrower than everything ride the user object, where can() reads
  // them: every permission-checked read and write is held to them.
  if (!scopesAreOpen(req.apiKeyScopes)) user.api_key_scopes = req.apiKeyScopes
  req.apiKeyRateLimit = key.rate_limit_per_minute ?? null
  req.apiKeyName = key.name
  if (simulated) return
  req.apiKeyId = Number(key.id)

  // Update last_used_at, throttled to once per 60s to avoid write amplification
  const lastUsed = key.last_used_at ? new Date(key.last_used_at).getTime() : 0
  if (Date.now() - lastUsed > LAST_USED_THROTTLE_MS) {
    db('nivaro_api_keys')
      .where({ id: key.id })
      .update({ last_used_at: new Date() })
      .catch(() => {
        /* non-fatal */
      })
  }
}

/**
 * Scope check for API-key-authenticated requests.
 * Returns true for session / static-token auth (no apiKeyScopes on the request).
 * Route handlers can adopt this incrementally.
 */
export function checkApiKeyScope(req: FastifyRequest, action: string, collection: string): boolean {
  const scopes = req.apiKeyScopes
  if (!scopes) return true
  return scopeAllows(scopes, action, collection)
}

// ─── View-as / run-as-key limits (security audit, auth Lows) ──────────────────

/** Credential routes a View-as (nvm_) or run-as-key (nvq_) request may not write to: what they
 *  minted would belong to — and be logged as — the person or key being viewed. hub/signin: Hub
 *  sign-in client secrets and signing keys (phase 7). mailboxes: connected-mailbox sign-ins
 *  (migration 601; the routes also refuse anything but the admin's own session). */
const DELEGATED_NO_WRITE =
  /^\/api\/(api-keys|oauth|mcp-connections|agent-triggers|command-center\/kiosk-links|hub\/signin|mailboxes)(\/|$)|^\/api\/users\/[^/]+\/(token|devices)(\/|$)|^\/api\/items\/(nivaro_|directus_)|^\/api\/auth\/masquerade\/?$/

export function delegatedWriteRefusal(req: FastifyRequest): string | null {
  const m = String(req.method ?? 'GET').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  const path = normalizedPath(req.url ?? '')
  // Ending the View-as itself stays allowed.
  if (m === 'DELETE' && /^\/api\/auth\/masquerade\/?$/.test(path)) return null
  return DELEGATED_NO_WRITE.test(path) ? 'Not while viewing as someone else' : null
}

/**
 * The admin behind a View-as or run-as-key token must STILL be an active administrator on
 * every request (the token outlives a demotion or suspension otherwise). Cached a few seconds
 * per admin and tenant so a busy View-as tab does not read two rows per request.
 */
const ADMIN_RECHECK_MS = 15_000
const adminRecheck = registerAppKeyed(new Map<string, { ok: boolean; at: number }>())
export async function issuingAdminStillAdmin(adminId: string | null | undefined): Promise<boolean> {
  if (!adminId) return false
  const key = `${currentTenantKey()}|${String(adminId).toUpperCase()}`
  const hit = adminRecheck.get(key)
  if (hit && Date.now() - hit.at < ADMIN_RECHECK_MS) return hit.ok
  const ok = await isActiveAdmin(adminId)
  if (adminRecheck.size > 2000) adminRecheck.clear()
  adminRecheck.set(key, { ok, at: Date.now() })
  return ok
}

/**
 * A View-as / run-as-key record carries `t`, the tenant it was minted in. Cloud tenants share
 * one Redis, so a token minted on one tenant's host must never sign in on another's: refused
 * when `t` names another tenant, and — in cloud mode — when it names none. Self-hosted records
 * without `t` keep working.
 */
export function tenantTagRefused(t: unknown): boolean {
  if (typeof t === 'string' && t) return t !== currentTenantKey()
  return isMultiTenant()
}

/** Test hook: forget cached admin verdicts. */
export function resetAdminRecheckCache(): void {
  adminRecheck.clear()
}

// ─── Main authenticate middleware ─────────────────────────────────────────────

/** Sign-in kind + the credential behind it (key, issuing admin, connected app). A phone is the
 *  person signed in like a session, so it shares the session's entries. */
function principalKind(req: FastifyRequest): string {
  return [
    req.authMethod === 'device' ? 'session' : (req.authMethod ?? '-'),
    req.apiKeyId ?? req.apiKeySimulatedId ?? '',
    req.masqueradeAdminId ?? '',
    req.oauthClientId ?? '',
    req.oauthGrantId ?? ''
  ].join(':')
}

export async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  // Timed as its own phase (Traffic Map latency split, #1151); a pass-through outside a request.
  // The in-flight list reads 'auth' only while this runs (a no-op when nothing is tracked).
  inflightAuth(req, true)
  try {
    return await span('auth', () => authenticateRequest(req, reply))
  } finally {
    inflightAuth(req, false)
  }
}

async function authenticateRequest(req: FastifyRequest, reply: FastifyReply) {
  await authenticateIdentity(req, reply)
  await accessPendingGate(req)
  // #3205 — an MCP connection's own limits (tools, collections, actions), on /api/mcp and the
  // in-process calls its tools make. They only narrow what the credential already allows.
  await applyMcpConnectionScope(req)
  // The compiled permission cache keys every entry by how the request signed in.
  if (req.user) notePrincipalKind(req.user, principalKind(req))
  // Traffic Map circuit breaker (#1157): a caller an admin paused or limited during an incident.
  // No breaker set = a size check; the verdict is kept on the request (authenticate can run twice).
  try {
    await callerBreakerCheck(req)
  } catch (err) {
    const retry = (err as { retryAfter?: number }).retryAfter
    if (retry) void reply.header('Retry-After', String(retry))
    throw err
  }
  // Default chat channels (#960) for a person signed in as themselves (session or phone app):
  // a Map lookup here; at most once per ten minutes per person and role it checks in the
  // background, so a role changed outside the app is noticed. Never awaited, never throws.
  autoJoinOnRequest(req)
}

/**
 * Army 4 B1 — a person still in the new-user flow (First Access / Needs Authorization, judged
 * by the `nivaro_settings` role ids: services/access-pending.ts) may call only what the
 * Request-access screen needs; everything else is 403 ACCESS_PENDING. Covers every route that
 * signs in through here: REST, GraphQL, custom queries, extension routes, the MCP endpoint, SSE.
 *
 * Only a person's sign-in is judged (session, phone, static token, View-as, connected app):
 * API keys and run-as-key carry their own scopes and never stand in the flow. Administrators
 * are never pending. The settings behind the verdict are cached per tenant (30 s), so this
 * adds no database read to a request.
 *
 * The identity is CLEARED before the refusal: routes that sign in optionally (GraphQL, custom
 * query execute, the maintenance hook, legacy forwards) catch authenticate's error and go on
 * as an anonymous caller — never as the pending person.
 */
async function accessPendingGate(req: FastifyRequest): Promise<void> {
  const user = req.user
  if (!user || req.isAdmin || !user.role) return
  if (req.authMethod === 'api_key' || req.authMethod === 'key_sim') return
  const pending = await accessPendingFor(user, false)
  if (!pending) return
  if (accessPendingRouteAllowed(req.method, req.url)) return
  accessPendingRefusals.add(req)
  req.user = undefined
  req.userRole = null
  req.isAdmin = false
  throw httpError(403, ACCESS_PENDING_MESSAGE, 'ACCESS_PENDING')
}

async function authenticateIdentity(req: FastifyRequest, reply: FastifyReply) {
  // Partner hosts (services/partner-hosts.ts): only a browser session signed in on that host.
  // No token of any kind (static, API key, View-as, phone, OAuth/MCP) — nor any other
  // Authorization header — is read there.
  const partner = partnerHostOf(req)
  if (partner && req.headers.authorization !== undefined) {
    req.authMethod = 'token'
    throw httpError(401, 'Sign in on this site to continue.', 'PARTNER_HOST_SESSION_ONLY')
  }
  // The realtime tier runs no partner account check: there, with partner hosts configured, no
  // credential in an Authorization header signs anything in — static, View-as, API key,
  // run-as-key, phone or OAuth alike (partner-accounts.ts directTokenSignInRefused); stream
  // tickets minted on a web process (judged there) stay accepted. Judged inside the request's
  // app (its partner host rows), only when an Authorization header is there at all.
  if ((req.headers.authorization ?? '').trim() !== '' && (await directTokenSignInRefused())) {
    req.authMethod = 'token'
    throw httpError(401, 'Sign in through the app to continue.', 'DIRECT_TOKEN_REFUSED')
  }
  await authenticateCredential(req, reply)
  await partnerPrincipalGate(req, partner)
}

/** A refusal after the identity was hydrated: the identity and how it signed in are cleared
 *  first, so a route that signs in optionally (and catches this) carries on as an anonymous
 *  caller with nothing of the refused credential left on the request. */
function refuseIdentity(
  req: FastifyRequest,
  message: string,
  code: string
): Error & { statusCode: number } {
  req.user = undefined
  req.userRole = null
  req.isAdmin = false
  req.authMethod = undefined
  req.apiKeyId = undefined
  req.apiKeySimulatedId = undefined
  req.masqueradeAdminId = undefined
  req.oauthClientId = undefined
  req.oauthGrantId = undefined
  req.deviceGrantId = undefined
  req.partnerSetupOnly = undefined
  return httpError(401, message, code)
}

async function endSession(req: FastifyRequest): Promise<void> {
  try {
    await req.session?.destroy()
  } catch {
    /* the refusal stands; the session store said no */
  }
}

/** Routes only a SETUP-ONLY partner session may call (partnerPrincipalGate). */
const PARTNER_ENROL_ONLY_IN_SETUP = new Set(['/api/two-factor/setup', '/api/two-factor/verify'])

/** The request path the partner rules judge: the matched route pattern when there is one (no
 *  `..` or `//` trick reaches a route under another name), else the URL without its query. */
function partnerPath(req: FastifyRequest): string {
  const pattern = req.routeOptions?.url
  return typeof pattern === 'string' && pattern ? pattern : String(req.url ?? '').split('?')[0]
}

/** Session fields an upgraded (setup → full) partner session keeps on its new id. */
const PARTNER_UPGRADE_KEEPS = [
  'userId',
  'authAt',
  'loginAt',
  'lastSeenAt',
  'signInIp',
  'signInAgent',
  'tenantId',
  'partnerHost'
] as const

/**
 * Partner sessions and partner accounts (services/partner-accounts.ts), after the credential is
 * known. Sessions were already judged by `sessionPrincipal` (partnerSignInRefusal: host match,
 * account state). Here: every OTHER credential through the same rule (a partner account is
 * refused on internal paths whatever signed it in), and on a partner host the setup-only rules:
 * a setup-only session reaches only partnerSetupRouteAllowed; it is upgraded (on a NEW session
 * id) once the account is 'active' with a second factor that THIS session proved; a factor
 * gained elsewhere ends it.
 */
export async function partnerPrincipalGate(req: FastifyRequest, partner: PartnerHost | null) {
  const user = req.user
  if (!user) return
  if (req.authMethod !== 'session') {
    const refusal = await partnerSignInRefusal({ host: partner, userId: user.id, session: null })
    if (refusal) throw refuseIdentity(req, 'Unauthorized', refusal.code)
    return
  }
  if (!partner) return
  let info = await partnerAccountInfo(user.id)
  let state = info.v
  // A failing check refuses and keeps the session: only a real verdict (or a closed setup
  // window, below) ends one.
  if (state === 'unknown') throw refuseIdentity(req, 'Unauthorized', 'PARTNER_ACCOUNT_UNKNOWN')
  if (state === 'pending' && !req.session.partnerSetup) req.session.partnerSetup = true
  if (req.session.partnerSetup) {
    const factor = await partnerSecondFactor(user)
    if (factor === 'unknown') throw refuseIdentity(req, 'Unauthorized', 'PARTNER_ACCOUNT_UNKNOWN')
    if (factor !== null && !req.session.partnerFactorProven) {
      await endSession(req)
      throw refuseIdentity(req, 'Sign in again.', 'PARTNER_SETUP_SUPERSEDED')
    }
    if (factor !== null && state === 'pending') {
      // A core member still 'pending' although this session proved its factor (the member write
      // at enrolment did not land, or the factor was proven at sign-in): it has set up, so it
      // turns 'active' now and is judged again, fresh. Not a core member = unchanged. A failure
      // refuses and keeps the session (fail closed).
      try {
        const { markPartnerFactorProven } = await import('../services/partner/membership.js')
        if ((await markPartnerFactorProven(String(user.id))) === 'marked') {
          info = await partnerAccountInfo(user.id, { fresh: true })
          state = info.v
        }
      } catch {
        throw refuseIdentity(req, 'Unauthorized', 'PARTNER_ACCOUNT_UNKNOWN')
      }
      if (state === 'unknown') throw refuseIdentity(req, 'Unauthorized', 'PARTNER_ACCOUNT_UNKNOWN')
    }
    if (factor !== null && state === 'active') {
      // Setup → full: a new session id (the setup-era id never becomes a full sign-in).
      const keep = Object.fromEntries(
        PARTNER_UPGRADE_KEEPS.map((k) => [
          k,
          (req.session as unknown as Record<string, unknown>)[k]
        ])
      )
      await regenerateForSignIn(req, req.server.redis)
      Object.assign(req.session, keep)
      req.session.partnerSetup = undefined
      req.session.partnerFactorProven = undefined
      // The setup session became a full sign-in (password + a factor it proved): written to the
      // organisation's partner activity (core members only; never throws).
      const { auditPartnerSignIn } = await import('../services/partner/audit.js')
      await auditPartnerSignIn(req.server, req, String(user.id), 'setup')
    } else if (
      !partnerSetupOpen(state, info.setupUntil, (user as { created_at?: unknown }).created_at)
    ) {
      // An open setup session lives only inside the account's setup window (re-judged on every
      // request, services/partner-accounts.ts partnerSetupOpen): closed = ended.
      await endSession(req)
      throw refuseIdentity(req, 'Sign in again.', 'PARTNER_SETUP_EXPIRED')
    }
  }
  // A full partner session never changes its own second factor (no self-service change: the
  // people who manage partner accounts reset it). TOTP enrolment is for setup-only sessions.
  if (!req.session.partnerSetup && PARTNER_ENROL_ONLY_IN_SETUP.has(partnerPath(req)))
    throw httpError(
      403,
      'Your second sign-in step can be changed only by the people who manage your account.',
      'PARTNER_FACTOR_LOCKED'
    )
  if (req.session.partnerSetup) {
    const pattern = req.routeOptions?.url
    if (
      !partnerSetupRouteAllowed(partner, req.method, req.url) ||
      (pattern != null && !partnerSetupRouteAllowed(partner, req.method, pattern))
    )
      throw refuseIdentity(
        req,
        'Finish setting up your second factor first.',
        'PARTNER_SETUP_INCOMPLETE'
      )
    req.partnerSetupOnly = true
  }
}

async function authenticateCredential(req: FastifyRequest, reply: FastifyReply) {
  // Bearer auth — Authorization: Bearer <token>
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim()
    if (token) {
      // Named API key
      if (token.startsWith('nvk_')) {
        await authenticateApiKey(req, reply, token)
        req.authMethod = 'api_key'
        return
      }
      // Run-as-key token — admin-issued, Redis-backed, resolves to the key's identity
      if (token.startsWith('nvq_')) {
        await authenticateSimulatedKey(req, reply, token)
        const refusal = delegatedWriteRefusal(req)
        if (refusal) throw httpError(403, refusal, 'NOT_WHILE_MASQUERADING')
        return
      }
      // Masquerade token — admin-issued, Redis-backed, resolves to the target user
      if (token.startsWith('nvm_')) {
        req.authMethod = 'masquerade'
        const raw = await withAuthDeadline(
          req.server.redis.get(`masq:${token}`),
          'the masquerade store'
        )
        if (!raw) throw httpError(401, 'Masquerade session expired', 'MASQUERADE_EXPIRED')
        let payload: { user_id?: string; admin_id?: string; t?: unknown }
        try {
          payload = JSON.parse(raw) as { user_id?: string; admin_id?: string; t?: unknown }
        } catch {
          throw httpError(401, 'Masquerade session expired', 'MASQUERADE_EXPIRED')
        }
        // Minted on another tenant's host (cloud): not a View-as here.
        if (tenantTagRefused(payload.t))
          throw httpError(401, 'Masquerade session expired', 'MASQUERADE_EXPIRED')
        const user = await activeUserById(payload.user_id)
        if (!user)
          throw httpError(401, 'Masqueraded user is not active', 'MASQUERADE_TARGET_INACTIVE')
        // The administrator who started it must still be one (cached briefly): a suspended
        // or demoted admin's View-as ends now, not when the 4 h token runs out.
        if (!(await issuingAdminStillAdmin(payload.admin_id))) {
          void Promise.resolve()
            .then(() => req.server.redis.del(`masq:${token}`))
            .catch(() => undefined)
          throw httpError(
            401,
            'The administrator who started this View-as can no longer use it',
            'MASQUERADE_ADMIN_INACTIVE'
          )
        }
        await hydrateRole(req, user, { touch: false })
        req.masqueradeAdminId = payload.admin_id
        req.authMethod = 'masquerade'
        const refusal = delegatedWriteRefusal(req)
        if (refusal) throw httpError(403, refusal, 'NOT_WHILE_MASQUERADING')
        touchMasqueradeMarker(req.server.redis, String(user.id), payload.admin_id)
        return
      }
      // Phone app token (nvd_*) — the official app (or an operator's build) signed in as the
      // person, like a session: none of the OAuth MCP-only gates apply. Checked against its grant,
      // so a phone signed out or removed ends at once; the account must still be active, and the
      // sign-in inside the role's session policy (#665) on every use, as a session is.
      if (token.startsWith(DEVICE_ACCESS_PREFIX)) {
        req.authMethod = 'device'
        const rec = mobileSignInEnabled()
          ? await withAuthDeadline(
              resolveAccessToken(req.server.redis, token, 'device'),
              'the token store'
            )
          : null
        if (!rec) throw httpError(401, 'The access token is invalid or expired', 'TOKEN_INVALID')
        const user = await activeUserById(rec.user_id)
        if (!user)
          throw httpError(401, 'The account behind this token is not active', 'ACCOUNT_NOT_ACTIVE')
        const { getSessionPolicy, judgeDeviceGrant, limitsFor } = await import(
          '../services/session-policy.js'
        )
        const policy = await getSessionPolicy()
        if (policy) {
          const verdict = judgeDeviceGrant(
            limitsFor(policy, user.role as string | null),
            { created_at: rec.grant_created_at, last_used_at: rec.grant_last_used_at },
            appNowForAuth()
          )
          if (!verdict.ok) {
            // The phone's sign-in is over: its grant goes, so its refresh token stops too, and
            // its push rows (services/device-grants.ts). A failure leaves the grant: the next
            // use is judged, and ended, again.
            const { endDeviceGrant } = await import('../services/device-grants.js')
            await endDeviceGrant(req.server.redis, rec.grant_id, 'expired', {
              userId: rec.user_id,
              req
            }).catch(() => null)
            throw httpError(
              401,
              verdict.reason === 'idle'
                ? 'Your sign-in ended after a period of inactivity. Sign in again.'
                : 'Your sign-in has expired. Sign in again.',
              'SESSION_EXPIRED'
            )
          }
        }
        await hydrateRole(req, user)
        req.deviceGrantId = rec.grant_id
        req.deviceName = rec.device_name
        return
      }
      // OAuth access token (nvo_*) — a connected app (ChatGPT, claude.ai, Claude Code, Codex)
      // acting as the person who allowed it. Checked against its grant, so a revoked
      // connection ends at once; the account must still be active.
      if (token.startsWith(ACCESS_PREFIX)) {
        req.authMethod = 'oauth'
        const rec = mcpOAuthEnabled()
          ? await withAuthDeadline(resolveAccessToken(req.server.redis, token), 'the token store')
          : null
        if (!rec) throw httpError(401, 'The access token is invalid or expired', 'TOKEN_INVALID')
        const user = await activeUserById(rec.user_id)
        if (!user)
          throw httpError(401, 'The account behind this token is not active', 'ACCOUNT_NOT_ACTIVE')
        const refusal = oauthAudienceRefusal(req)
        if (refusal) throw httpError(403, refusal, 'OAUTH_TOKEN_AUDIENCE')
        const scopes = scopeTokens(rec.scope)
        const scopeRefusal = oauthScopeRefusal(req, scopes)
        if (scopeRefusal) throw httpError(403, scopeRefusal, 'OAUTH_SCOPE_MISSING')
        await hydrateRole(req, user)
        req.oauthClientId = rec.client_id
        req.oauthGrantId = rec.grant_id
        req.oauthClientName = rec.client_name
        req.oauthScopes = scopes
        return
      }
      // Static user token
      const user = await db<User>('nivaro_users').where({ static_token: token }).first()
      if (user && user.status === 'active') {
        await hydrateRole(req, user)
        req.authMethod = 'token'
        return
      }
      if (user) {
        // The token is real; the account behind it cannot act.
        req.authMethod = 'token'
        throw httpError(401, 'The account behind this token is not active', 'ACCOUNT_NOT_ACTIVE')
      }
    }
    // Token provided but not valid — don't fall through to session
    req.authMethod = 'token'
    throw httpError(401, 'Invalid token', 'TOKEN_INVALID')
  }

  // Session auth — the one session judgement, shared with the Hub's authorize endpoint.
  const signedIn = await sessionPrincipal(req)
  if (!signedIn.ok) {
    if (signedIn.code === 'SESSION_EXPIRED') {
      req.authMethod = 'session'
      throw httpError(
        401,
        signedIn.reason === 'idle'
          ? 'Your session ended after a period of inactivity. Sign in again.'
          : 'Your session reached its time limit. Sign in again.',
        'SESSION_EXPIRED'
      )
    }
    throw httpError(401, 'Unauthorized', signedIn.code)
  }
  req.authMethod = 'session'
  // sessionPrincipal applied the partner rule: on a partner host only a session signed in on THIS
  // host, of an 'active' or 'pending' partner account, gets here.
  const partner = partnerHostOf(req)
  await hydrateRole(req, signedIn.user, {
    session: true,
    partnerOnHost: !!partner && !partner.strict && req.session.partnerHost === partner.host
  })
}

export type SessionPrincipal =
  | { ok: true; user: User }
  | { ok: false; code: 'NOT_SIGNED_IN' | 'ACCOUNT_NOT_ACTIVE' | PartnerRefusalCode }
  | { ok: false; code: 'SESSION_EXPIRED'; reason: 'idle' | 'max_age' }

/**
 * The person behind the browser SESSION COOKIE, judged exactly as every route judges a
 * session: an active account and the session policy (#665: max age + idle timeout, per role).
 * Never looks at an Authorization header. A refused session (account not active, policy
 * expired) is ended (`destroy` = per-sid revoke); an accepted one counts as activity and is
 * stamped (loginAt once, lastSeenAt every time). Used by `authenticate` and by the Hub's
 * OpenID authorize endpoint (routes/hub-oidc.ts), so the two can never drift apart.
 */
export async function sessionPrincipal(req: FastifyRequest): Promise<SessionPrincipal> {
  const userId = req.session?.userId
  if (!userId) return { ok: false, code: 'NOT_SIGNED_IN' }
  // Hub shared deployment (P5-16): a session signed in on another app is not a sign-in here
  // (nor at the Hub's authorize endpoint). The store already reads it as no session; this
  // holds if anything hands one over anyway. Never destroyed or touched: it is the other app's.
  if (sessionForeign(req.session)) return { ok: false, code: 'NOT_SIGNED_IN' }

  const user = await activeUserById(userId)
  // The Hub smoke identity never holds a session, however one came to name it (role-sign-in.ts).
  if (!user || isHubSmokeAccount(user)) {
    await req.session.destroy()
    return { ok: false, code: 'ACCOUNT_NOT_ACTIVE' }
  }
  // Partner hosts (services/partner-accounts.ts partnerSignInRefusal): a session is used only on
  // the host it signed in on, and a partner account never on an internal path.
  const partnerRefusal = await partnerSignInRefusal({
    host: partnerHostOf(req),
    userId: user.id,
    session: req.session
  })
  if (partnerRefusal) {
    if (partnerRefusal.endSession) await endSession(req)
    return { ok: false, code: partnerRefusal.code }
  }

  // Session policy (#665): max age + idle timeout, per role. Only sessions are
  // judged — tokens and API keys carry their own expiry.
  const { getSessionPolicy, limitsFor, judgeSession } = await import(
    '../services/session-policy.js'
  )
  const policy = await getSessionPolicy()
  // #2835 — the application clock (a clock-skew drill moves it on one replica). It may only
  // judge more strictly, and the stamps stay real time: a skewed stamp would stretch the
  // session on every replica after the drill (F3).
  const now = appNowForAuth()
  if (policy) {
    const verdict = judgeSession(
      limitsFor(policy, user.role as string | null),
      { loginAt: req.session.loginAt, lastSeenAt: req.session.lastSeenAt },
      now
    )
    if (!verdict.ok) {
      await req.session.destroy()
      return { ok: false, code: 'SESSION_EXPIRED', reason: verdict.reason }
    }
  }
  const stamp = Date.now()
  if (!req.session.loginAt) req.session.loginAt = stamp
  req.session.lastSeenAt = stamp
  return { ok: true, user }
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  await authenticate(req, reply)
}

/**
 * requireAdmin's test for a person outside a request (work done later in
 * their name, e.g. a scheduled layout change): an active, unredacted account
 * whose role grants admin access — what signing in and requireAdmin would
 * decide for them now.
 */
export async function isActiveAdmin(userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false
  const user = (await db('nivaro_users')
    .where({ id: userId, status: 'active' })
    .first('id', 'role', 'is_redacted')) as
    | { id: string; role: string | null; is_redacted?: boolean | number | null }
    | undefined
  if (!user || user.is_redacted || !user.role) return false
  // The same judgement as a request: an ended break-glass grant is not admin access.
  const eff = await effectiveRole<Pick<Role, 'admin_access'> & Record<string, unknown>>(user)
  if (eff.ended) endLiveGrantsOf(eff.ended)
  return roleIsAdmin(eff.role)
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await authenticate(req, reply)
  if (!req.isAdmin) throw httpError(403, 'Forbidden', 'ADMIN_ONLY')
  // A key limited to named collections stays out of administration, whoever
  // owns it.
  if (req.user?.api_key_scopes)
    throw httpError(
      403,
      'This API key is limited to named collections and cannot use administrator routes',
      'API_KEY_SCOPE_MISSING'
    )
}

/**
 * requireAdmin, plus one special permission: an administrator passes exactly as before, and a
 * non-admin who holds `key` passes too. A holder never becomes an administrator (`req.isAdmin`
 * stays false), so the handler still judges everything they touch as them. A key limited to named
 * collections stays out, holder or not (as requireAdmin). View-as is the person: their holding
 * decides.
 */
export function requireAdminOrPermission(key: string): preHandlerAsyncHookHandler {
  return async function requireAdminOrPermissionHandler(req, reply) {
    await authenticate(req, reply)
    const refusal = await adminOrPermissionRefusal(req, key)
    if (refusal) throw httpError(403, refusal.error, refusal.code)
  }
}

/**
 * requireAdminOrPermission's verdict for a request authenticate already ran on (a plugin that
 * authenticates once in a hook). Same refusals, in the same order, as adminRefusal, so a
 * non-holder sees exactly what they saw before. Null = may go on (an admin or a holder).
 */
export async function adminOrPermissionRefusal(
  req: FastifyRequest,
  key: string
): Promise<{ error: string; code: string } | null> {
  if (!req.isAdmin && !(await hasPermission(req.user, key, req)))
    return { error: 'Forbidden', code: 'ADMIN_ONLY' }
  if (req.user?.api_key_scopes)
    return {
      error: 'This API key is limited to named collections and cannot use administrator routes',
      code: 'API_KEY_SCOPE_MISSING'
    }
  return null
}

/**
 * requireAdmin's verdict for a request authenticate already ran on (no second authenticate,
 * which would count an API key's rate limit twice). Null = an administrator, unrestricted.
 */
export function adminRefusal(req: FastifyRequest): { error: string; code: string } | null {
  if (!req.isAdmin) return { error: 'Forbidden', code: 'ADMIN_ONLY' }
  if (req.user?.api_key_scopes)
    return {
      error: 'This API key is limited to named collections and cannot use administrator routes',
      code: 'API_KEY_SCOPE_MISSING'
    }
  return null
}

/**
 * May this request mint (or hand out) a lasting credential — a static token, an API key, a
 * View-as? Only a person signed in as THEMSELVES: a session or their own static token. Never a
 * named API key (narrow scopes / IP pin), a run-as-key, a View-as (the credential would be the
 * target's, logged as the target) or a connected app (security audit H3 + nested View-as Low).
 */
export function credentialMintRefusal(req: FastifyRequest): { error: string; code: string } | null {
  if (req.authMethod === 'session' || req.authMethod === 'token') {
    if (req.masqueradeAdminId)
      return { error: 'Not while viewing as someone else', code: 'NOT_WHILE_MASQUERADING' }
    return null
  }
  if (req.authMethod === 'masquerade' || req.authMethod === 'key_sim')
    return { error: 'Not while viewing as someone else', code: 'NOT_WHILE_MASQUERADING' }
  return {
    error: 'Sign in as yourself to create a credential — an API key or connected app cannot',
    code: 'CREDENTIAL_MINT_REFUSED'
  }
}

/**
 * Many routes answer a refused permission with a bare `Forbidden`. When the
 * refusal came from the key's own scopes, the caller is told which scope.
 */
export function scopeRefusalBody(
  req: FastifyRequest,
  status: number,
  payload: unknown
): string | null {
  if (status !== 403) return null
  const denied = req.user?.api_key_scope_denied
  if (!denied || typeof payload !== 'string') return null
  try {
    const body = JSON.parse(payload) as Record<string, unknown>
    if (typeof body.code === 'string' && body.code !== 'FORBIDDEN') return null
    return JSON.stringify({
      statusCode: 403,
      error: 'Forbidden',
      message: `This API key has no ${denied.action} scope on ${denied.collection}`,
      code: 'API_KEY_SCOPE_MISSING',
      scope: denied
    })
  } catch {
    return null
  }
}
