import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import type { Socket, Server as SocketIOServer } from 'socket.io'
import { REVOKED_PREFIX } from '../auth/session.js'
import { db } from '../db/index.js'
import type { User } from '../types.js'
import { bumpAccessStamp } from './access-stamp.js'
import { registerAppKeyed } from './app-forget.js'
import { canSeeRoom } from './chat.js'
import { isMultiTenant } from './deployment-mode.js'
import { getIo } from './io-holder.js'
import { grantKey } from './oauth-store.js'
import { opsTopicGate } from './ops-live.js'
import { partnerWallOf } from './partner/wall.js'
import { can, scopesAreOpen } from './permissions.js'
import { compileAccessGates, visibleIds } from './record-access.js'
import { inSocketTenant } from './socket-tenant.js'
import { splitTenantRoom } from './socket-transport.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Socket access over a socket's whole life (#1719, #1720).
 *
 * Rooms used to be checked only at join time, and a socket authenticated once stayed
 * connected until the tab closed — after a logout, a revoked session, an expired session or a
 * suspension it kept receiving events. This module:
 *
 * - binds each socket to what signed it in (a session id, a masquerade token, a static token,
 *   or a named API key) — rooms `session:<sid>` / `masq:<hash>` let a revoke reach the socket
 *   on EVERY replica through the Redis adapter. A socket with no bind is never signed in;
 *   nothing is ever bound to "the account alone";
 * - re-checks every room a socket holds with the SAME gates the HTTP routes use (collection →
 *   can(read); record → can + row filter + user scopes, the record-access gate compiler; chat
 *   → canSeeRoom; watch/pulse/presence-map/replay → the role's admin access), leaving what no
 *   longer passes and telling the client with `access:changed { rooms_left }` (room names,
 *   never values);
 * - sweeps this node's sockets every 30s, so an expired session, a deleted session key, a
 *   rotated token or a status change made by a path that triggered nothing still closes.
 */

/** What signed a socket in. Stored on socket.data.nvrBind. */
export type SocketBind =
  | { kind: 'session'; sid: string }
  | { kind: 'masq'; token: string }
  | { kind: 'token'; tokenHash: string }
  /** A named API key (nvk_), or an admin running AS one (`sim` = the nvq_ run-as token). */
  | { kind: 'apikey'; id: number; sim?: string }
  /** A phone app's sign-in (nvd_): the device grant it lives while. */
  | { kind: 'device'; grant: string }

/** Hooks the socket plugin hangs on socket.data so this module can act on its closure state. */
export interface SocketAccessHooks {
  user(): User | null
  applyUser(u: User): void
  leaveRoom(room: string): void
}

export function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export function sessionRoom(sid: string): string {
  return `session:${sid}`
}
export function masqRoom(token: string): string {
  return `masq:${sha(token)}`
}

/** The request fields a bind is read from (a FastifyRequest has them all). */
export interface BindSource {
  authMethod?: string
  session?: unknown
  headers?: { authorization?: string }
  apiKeyId?: number | null
  apiKeySimulatedId?: number | null
  deviceGrantId?: string
}

/**
 * What signed this request in, as a socket or SSE bind (#1719): the session id, the View-as
 * token, the static token (hashed), or the named API key. Null when there is nothing to bind
 * to — and then nothing may be signed in on it.
 */
export function bindFromRequest(req: BindSource): SocketBind | null {
  const h = req.headers?.authorization
  const bearer = h?.startsWith('Bearer ') ? h.slice(7).trim() : ''
  switch (req.authMethod) {
    case 'session': {
      const sid = (req.session as { sessionId?: string } | undefined)?.sessionId
      return sid ? { kind: 'session', sid } : null
    }
    case 'masquerade':
      return bearer.startsWith('nvm_') ? { kind: 'masq', token: bearer } : null
    case 'api_key':
      return req.apiKeyId != null ? { kind: 'apikey', id: Number(req.apiKeyId) } : null
    case 'key_sim':
      return req.apiKeySimulatedId != null && bearer.startsWith('nvq_')
        ? { kind: 'apikey', id: Number(req.apiKeySimulatedId), sim: bearer }
        : null
    case 'token':
      return bearer ? { kind: 'token', tokenHash: sha(bearer) } : null
    case 'device':
      return req.deviceGrantId ? { kind: 'device', grant: req.deviceGrantId } : null
    default:
      return null
  }
}

function isBind(v: unknown): v is SocketBind {
  const b = v as Record<string, unknown> | null
  if (!b || typeof b !== 'object') return false
  if (b.kind === 'session') return typeof b.sid === 'string' && !!b.sid
  if (b.kind === 'masq') return typeof b.token === 'string' && !!b.token
  if (b.kind === 'token') return typeof b.tokenHash === 'string' && !!b.tokenHash
  if (b.kind === 'apikey')
    return Number.isFinite(Number(b.id)) && (b.sim == null || typeof b.sim === 'string')
  if (b.kind === 'device') return typeof b.grant === 'string' && !!b.grant
  return false
}

/** What a ws-token or SSE ticket stores: `{u, b}` — the user and what signed them in — plus
 *  `t`, the tenant it was minted in, when given (cloud: the socket side refuses another
 *  tenant's token; self-hosted ignores it). */
export function encodeBoundToken(userId: string, bind: SocketBind, tenant?: string): string {
  return JSON.stringify(tenant ? { u: userId, b: bind, t: tenant } : { u: userId, b: bind })
}

/**
 * Read a ws-token / SSE ticket value. A value without a valid bind (a bare user id from an
 * older API) gives `bind: null`, which signs nothing in: the client simply asks for a new one.
 */
export function parseWsTokenValue(raw: string): {
  userId: string | null
  bind: SocketBind | null
  /** The tenant the token was minted in (absent on tokens minted without one). */
  t?: string
} {
  if (raw.startsWith('{')) {
    try {
      const v = JSON.parse(raw) as { u?: string; b?: unknown; t?: unknown }
      if (v.u)
        return {
          userId: v.u,
          bind: isBind(v.b) ? v.b : null,
          ...(typeof v.t === 'string' && v.t ? { t: v.t } : {})
        }
    } catch {
      /* fall through */
    }
  }
  return { userId: null, bind: null }
}

/** Redis keys whose presence a bind depends on. */
export function bindRedisKeys(bind: SocketBind): string[] {
  if (bind.kind === 'session') return [`sess:${bind.sid}`, `${REVOKED_PREFIX}${bind.sid}`]
  if (bind.kind === 'masq') return [`masq:${bind.token}`]
  if (bind.kind === 'apikey' && bind.sim) return [`keysim:${bind.sim}`]
  if (bind.kind === 'device') return [grantKey(bind.grant)]
  return []
}

/** A phone's stored grant (its JSON in Redis), when it is still there and the person's. */
function deviceGrantOf(
  bind: { grant: string },
  userId: unknown,
  redisValues: Map<string, string | null>
): { created_at?: string; last_used_at?: string | null } | null {
  const raw = redisValues.get(grantKey(bind.grant))
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as {
      user_id?: unknown
      kind?: unknown
      created_at?: string
      last_used_at?: string | null
    }
    if (g.kind !== 'device') return null
    return String(g.user_id).toUpperCase() === String(userId).toUpperCase() ? g : null
  } catch {
    return null
  }
}

export interface ApiKeyState {
  id: number | string
  user: string
  is_active: boolean | number
  expires_at: Date | string | null
  scopes?: string | null
  scope_restrictions?: string | null
}

/** API key rows by id (string keys), for the binds of a group of sockets. */
export async function loadApiKeys(ids: number[]): Promise<Map<string, ApiKeyState>> {
  const out = new Map<string, ApiKeyState>()
  const unique = [...new Set(ids.filter((i) => Number.isFinite(i)))]
  for (let i = 0; i < unique.length; i += 500) {
    const rows = (await db('nivaro_api_keys')
      .whereIn('id', unique.slice(i, i + 500))
      .select(
        'id',
        'user',
        'is_active',
        'expires_at',
        'scopes',
        'scope_restrictions'
      )) as ApiKeyState[]
    for (const r of rows) out.set(String(r.id), r)
  }
  return out
}

function keyUsable(key: ApiKeyState | undefined, userId: string, now: number): boolean {
  if (!key) return false
  if (!(key.is_active === true || key.is_active === 1)) return false
  if (key.expires_at && new Date(key.expires_at).getTime() < now) return false
  return String(key.user).toUpperCase() === String(userId).toUpperCase()
}

/**
 * Is the sign-in behind a bind still good? Null = yes; otherwise why it ended. Session policy
 * (idle / max age) is judged separately (it needs the policy). No bind is never good.
 */
export function bindVerdict(
  bind: SocketBind | null | undefined,
  user: Record<string, unknown> | undefined,
  redisValues: Map<string, string | null>,
  apiKeys: Map<string, ApiKeyState>,
  now = Date.now()
): EndReason | null {
  if (!isActive(user)) return 'account_inactive'
  if (!bind || !isBind(bind)) return 'signed_out'
  switch (bind.kind) {
    case 'session':
      return !redisValues.get(`sess:${bind.sid}`) || redisValues.get(`${REVOKED_PREFIX}${bind.sid}`)
        ? 'signed_out'
        : null
    case 'masq':
      return redisValues.get(`masq:${bind.token}`) ? null : 'masquerade_ended'
    case 'token': {
      const current = user?.static_token ? sha(String(user.static_token)) : null
      return current && current === bind.tokenHash ? null : 'signed_out'
    }
    case 'apikey':
      if (!keyUsable(apiKeys.get(String(bind.id)), String(user?.id), now)) return 'key_revoked'
      if (bind.sim && !redisValues.get(`keysim:${bind.sim}`)) return 'signed_out'
      return null
    case 'device':
      return deviceGrantOf(bind, user?.id, redisValues) ? null : 'signed_out'
  }
}

/**
 * One request-free check of a bind (the SSE stream's heartbeat): reads the account, the Redis
 * keys and the API key row itself. Null = still signed in.
 */
export async function checkBind(
  redis: Redis,
  userId: string,
  bind: SocketBind | null
): Promise<EndReason | null> {
  const rows = await freshUsers([userId])
  const keys = bind ? bindRedisKeys(bind) : []
  const values = keys.length ? await redis.mget(...keys) : []
  const byKey = new Map<string, string | null>()
  for (let i = 0; i < keys.length; i++) byKey.set(keys[i], values[i] ?? null)
  const apiKeys = bind?.kind === 'apikey' ? await loadApiKeys([bind.id]) : new Map()
  return bindVerdict(bind, rows.get(String(userId).toUpperCase()), byKey, apiKeys)
}

function parseJsonList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/**
 * A socket signed in through an API key acts with that key's narrowing, as every HTTP request
 * on it does: its scopes and row restrictions ride the user object, where can() and the user
 * scope resolver read them. Null when the key cannot be used.
 */
export async function userWithApiKey(user: User, keyId: number): Promise<User | null> {
  const key = (await loadApiKeys([keyId])).get(String(keyId))
  if (!keyUsable(key, String(user.id), Date.now())) return null
  const out = { ...user } as User & Record<string, unknown>
  const scopes = parseJsonList(key?.scopes) as Array<{ collection: string; actions: string[] }>
  if (scopes.length && !scopesAreOpen(scopes)) out.api_key_scopes = scopes
  const restrictions = parseJsonList(key?.scope_restrictions).filter(
    (r) =>
      !!r &&
      typeof (r as { dimension?: unknown }).dimension === 'string' &&
      Array.isArray((r as { values?: unknown }).values)
  )
  if (restrictions.length)
    out.api_key_scope_restrictions = restrictions as User['api_key_scope_restrictions']
  return out as User
}

// ── Gates ──────────────────────────────────────────────────────────────────

const COLLECTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const knownTables = registerAppKeyed(new Map<string, { ok: boolean; at: number }>())
const KNOWN_TTL_MS = 5 * 60_000

/**
 * Is `name` a collection a socket may ask to watch? A plain identifier (a name with `:` would
 * spell another room kind, `orders:5`) that is registered or is a real table (system tables
 * such as user_presence are not all registered). Cached per name; the read gate still runs.
 */
export async function isKnownCollection(name: string): Promise<boolean> {
  if (!COLLECTION_NAME.test(name) || name.length > 128) return false
  // Per tenant (N4): each tenant has its own collections and tables.
  const cacheKey = `${currentTenantKey()}\u0000${name}`
  const hit = knownTables.get(cacheKey)
  if (hit && Date.now() - hit.at < KNOWN_TTL_MS) return hit.ok
  let ok = false
  try {
    const { getCollection } = await import('./collections.js')
    ok = !!(await getCollection(name)) || (await db.schema.hasTable(name))
  } catch {
    ok = false
  }
  if (knownTables.size > 2000) knownTables.clear()
  knownTables.set(cacheKey, { ok, at: Date.now() })
  return ok
}

const ADMIN_ROOMS = /^(watch:|replay:)|^(pulse|presence-map|presence:admin)$/

async function roleIsAdmin(roleId: string | null | undefined): Promise<boolean> {
  if (!roleId) return false
  const role = await db('nivaro_roles').where({ id: roleId }).first('admin_access')
  return !!role?.admin_access
}

function isSystemCollection(c: string): boolean {
  return /^(nivaro_|directus_)/i.test(c)
}

/**
 * Partner workspaces: partners never use sockets (their live updates are the partner event
 * stream). Every socket gate answers "no" unless the wall reads `user` as internal — a partner
 * caller or a denied wall gets no room, no collection, no record. Never throws.
 */
async function socketCallerInternal(user: User): Promise<boolean> {
  try {
    return (await partnerWallOf(user)).kind === 'internal'
  } catch {
    return false
  }
}

/**
 * May `user` sit in a record's room? The record read gate: role read permission, then the row
 * filter and user scopes (record-access, the gate compiler every per-record route uses).
 * System tables have no row gates — role permission decides, as it always has.
 */
export async function canSeeRecordRoom(
  user: User,
  collection: string,
  item: string,
  isAdmin?: boolean
): Promise<boolean> {
  return (await visibleRecordIds(user, collection, [item], isAdmin)).length > 0
}

/**
 * The records (of `items`) whose room `user` may sit in — `canSeeRecordRoom` for a whole page
 * of rows in one gate compile + one batched read (presence on list rows). Returns the given
 * ids as given; nothing on a gate error.
 */
export async function visibleRecordIds(
  user: User,
  collection: string,
  items: string[],
  isAdmin?: boolean
): Promise<string[]> {
  if (items.length === 0) return []
  try {
    if (!(await socketCallerInternal(user))) return []
    const admin = isAdmin ?? (await roleIsAdmin(user.role))
    if (!admin && !(await can(user, 'read', collection))) return []
    if (isSystemCollection(collection)) return items
    // Admins skip policy + row filters, never their own restrict scopes.
    const gates = await compileAccessGates(user, collection, { actingAdmin: admin })
    if (gates.bypass) return items
    const seen = new Set<string>()
    for (const id of await visibleIds(gates, items.map(String))) seen.add(id.toLowerCase())
    return items.filter((i) => seen.has(String(i).toLowerCase()))
  } catch {
    return []
  }
}

/**
 * The `ticket:<id>` live topic (who is on a support ticket, who is replying): only people who
 * can open that ticket — the requester, the assignee, its team, administrators — the same
 * answer GET /support/tickets/:id gives.
 */
export async function canJoinTicketTopic(
  user: User,
  ticketId: number,
  isAdmin?: boolean
): Promise<boolean> {
  try {
    if (!Number.isInteger(ticketId) || ticketId <= 0) return false
    const { canSeeTicket } = await import('./support-tickets.js')
    const row = await db('nivaro_tasks')
      .where({ id: ticketId, kind: 'support' })
      .first('id', 'created_by', 'assignee', 'team_id')
    if (!row) return false
    const admin = isAdmin ?? (await roleIsAdmin(user.role))
    return await canSeeTicket({ id: String(user.id).toUpperCase(), isAdmin: admin }, row)
  } catch {
    return false
  }
}

/**
 * The `issue-view:<id>` live topic (who has an issue open, who is replying): only people who
 * can open that issue — administrators, the person who raised it or is assigned it, or anyone
 * who can read the record of a manual issue — the same answer GET /issues/:id gives (realtime
 * audit M6: any signed-in person could join any id and hear the admins on it).
 */
export async function canJoinIssueTopic(
  user: User,
  issueId: number,
  isAdmin?: boolean
): Promise<boolean> {
  try {
    if (!Number.isSafeInteger(issueId) || issueId <= 0) return false
    if (isAdmin ?? (await roleIsAdmin(user.role))) return true
    const row = (await db('nivaro_issues')
      .where({ id: issueId })
      .first('id', 'raised_by', 'assigned_to', 'source', 'collection', 'item')) as
      | Record<string, unknown>
      | undefined
    if (!row) return false
    const me = String(user.id).toUpperCase()
    if (
      String(row.raised_by ?? '').toUpperCase() === me ||
      String(row.assigned_to ?? '').toUpperCase() === me
    )
      return true
    const collection = row.collection ? String(row.collection) : ''
    const item = row.item != null ? String(row.item) : ''
    if (row.source !== 'manual' || !collection || !item) return false
    if (/^(nivaro|directus)_/i.test(collection)) return false
    const { readOne } = await import('./items.js')
    return !!(await readOne(user, collection, item, undefined, ['id']))
  } catch {
    return false
  }
}

/** What a room gate knows about the socket besides its person. */
export interface RoomContext {
  /** What signed the socket in — its own `session:` / `masq:` rooms are allowed. */
  bind?: SocketBind | null
  /** Cloud: the tenant id and slug the socket resolved to (its `tenant:` room). */
  tenantNames?: string[]
  /** How the socket joined watch:traffic-map (socketio.ts admin:join sets socket.data): true =
   *  as a holder (cleaned frames), false = as an administrator (full frames). */
  trafficMapHolder?: boolean
}

/**
 * Does `room` still pass for `user`? Each room kind runs the gate its join ran. A room kind
 * this module does not know stays only for administrators (H3) — a room a person is put in
 * must have a gate here.
 */
/**
 * The rooms a channel change (made private, archived, re-roled) re-gates: the channel's chat room
 * and its typing audience (chat-typing.ts) — a socket that lost the channel must not keep hearing
 * who is typing there (realtime gaps B4 review).
 */
export const CHANNEL_ROOM_PREFIXES = ['chat:ch:', 'chat-typing:ch:']

export async function roomStillAllowed(
  user: User,
  scopedRoom: string,
  isAdmin: () => Promise<boolean>,
  ctx: RoomContext = {}
): Promise<boolean> {
  // Cloud rooms carry the tenant prefix (tenant-rooms.ts); the socket only ever joins its own
  // tenant's, so the gate is the room's own.
  const { tenant: roomTenant, room } = splitTenantRoom(scopedRoom)
  try {
    if (!(await socketCallerInternal(user))) return false
    // The tenant-wide notice room (record-events.ts TENANT_ALL_ROOM): own tenant only.
    // Self-hosted the bare `all` room is every fully signed-in socket (emitToSignedIn).
    if (room === 'all')
      return roomTenant ? (ctx.tenantNames ?? []).includes(roomTenant) : !isMultiTenant()
    // Live operations pages (ops-live.ts): the topic's own gate — admin topics (readiness,
    // broadcasts, issue:<id>) for administrators, the rest for anyone signed in.
    if (room.startsWith('ops:')) {
      const spec = opsTopicGate(room.slice(4))
      if (!spec) return await isAdmin()
      if (spec.gate === 'ticket')
        return await canJoinTicketTopic(user, Number(spec.topic.split(':')[1]), await isAdmin())
      if (spec.gate === 'issue')
        return await canJoinIssueTopic(user, Number(spec.topic.split(':')[1]), await isAdmin())
      // A shared dashboard / report a person follows (rt4 #18): the join's own gate (owner,
      // shared — optionally to one role — or admin), never admin-only (review 2026-11-14 F8).
      if (spec.gate === 'dashboard' || spec.gate === 'report') {
        const { canFollowSharedView } = await import('./config-watch.js')
        return await canFollowSharedView(
          spec.gate,
          spec.topic.slice(spec.topic.indexOf(':') + 1),
          { id: String(user.id), role: user.role ?? null },
          await isAdmin()
        )
      }
      return spec.gate === 'auth' ? true : await isAdmin()
    }
    if (room.startsWith('user:'))
      return room.slice(5).toLowerCase() === String(user.id).toLowerCase()
    if (room.startsWith('session:'))
      return ctx.bind?.kind === 'session' && room === sessionRoom(ctx.bind.sid)
    if (room.startsWith('masq:'))
      return ctx.bind?.kind === 'masq' && room === masqRoom(ctx.bind.token)
    if (room.startsWith('tenant:')) {
      // Self-hosted there is no tenant to leak; in cloud only the socket's own.
      if (!isMultiTenant()) return true
      return (ctx.tenantNames ?? []).includes(room.slice(7))
    }
    if (room.startsWith('collection:')) return await can(user, 'read', room.slice(11))
    // A list watching a row's viewers (`rows:<record room>`, presence-rows.ts) and a record
    // room's presence audience (`viewers:<record room>`, record-viewing.ts): the record's own
    // read gate, like record:join / presence:watch (realtime gaps P5 — they fell through to
    // the admin-only default and non-admins lost their row chips for good).
    if (room.startsWith('rows:') || room.startsWith('viewers:')) {
      const inner = splitTenantRoom(room.slice(room.indexOf(':') + 1)).room
      const m = /^record:([^:]+):(.+)$/.exec(inner)
      if (!m) return false
      return await canSeeRecordRoom(user, m[1], m[2], await isAdmin())
    }
    if (room.startsWith('record:') || room.startsWith('item:')) {
      const m = /^(?:record|item):([^:]+):(.+)$/.exec(room)
      if (!m) return false
      return await canSeeRecordRoom(user, m[1], m[2], await isAdmin())
    }
    // Grid presence (grid-presence.ts): the watched record's own read gate.
    if (room.startsWith('grid:')) {
      const m = /^grid:([^:]+):(.+)$/.exec(room)
      if (!m) return false
      return await canSeeRecordRoom(user, m[1], m[2], await isAdmin())
    }
    if (room.startsWith('chat:')) return await canSeeRoom(user, room.slice(5))
    // A chat room's typing audience (chat-typing.ts): the chat room's own gate.
    if (room.startsWith('chat-typing:')) return await canSeeRoom(user, room.slice(12))
    // Co-editing long text (coedit-socket.ts): the record read gate, then the field's read
    // permission (and its write permission for the cursor room).
    if (room.startsWith('coedit:')) {
      const { parseCoeditRoom, coeditGates } = await import('./coedit-socket.js')
      const t = parseCoeditRoom(room)
      if (!t) return false
      if (!(await canSeeRecordRoom(user, t.collection, t.item, await isAdmin()))) return false
      const deps = coeditGates()
      // Asked fresh: the relay's cached field list may predate the change being re-checked.
      if (!(await deps.mayRead(user, t.collection, t.field, ctx.bind?.kind, true))) return false
      if (!t.write) return true
      // The cursor room is for people who may type there now (field + record update gates, no
      // lock refusing them); coedit-socket demotes them on their next step.
      return (
        (await deps.mayWrite(user, t.collection, t.item, t.field)) &&
        !(await deps.writeRefused(user, t.collection, t.item, t.field))
      )
    }
    // The Traffic Map's live feed: administrators, and holders of core.traffic_map.view (never a
    // key limited to named collections) — the join's own rule (socketio.ts admin:join). Re-gated
    // on permissions:changed, so a holder who loses the key leaves it.
    if (room === 'watch:traffic-map' || room.startsWith('watch:traffic-map:')) {
      // What the socket is fed was decided at join (full frames for an administrator, cleaned
      // for a holder): when that no longer matches who they are, the socket leaves and its
      // rejoin is judged afresh — an administrator demoted to holder never keeps full frames.
      const joinedAsHolder = ctx.trafficMapHolder === true
      if (await isAdmin()) return !joinedAsHolder
      if (!joinedAsHolder) return false
      if ((user as { api_key_scopes?: unknown }).api_key_scopes) return false
      const [{ hasPermission }, { TRAFFIC_MAP_VIEW }] = await Promise.all([
        import('./special-permissions.js'),
        import('./core-permissions/ai-comms-reports.js')
      ])
      return await hasPermission(user, TRAFFIC_MAP_VIEW)
    }
    if (ADMIN_ROOMS.test(room)) return await isAdmin()
    // Page presence (who is on which page): any signed-in person, as the join allows.
    if (room.startsWith('presence:')) return true
    return await isAdmin()
  } catch {
    return false
  }
}

function hooksOf(socket: Socket): SocketAccessHooks | null {
  return (socket.data?.nvrAccess as SocketAccessHooks | undefined) ?? null
}

/**
 * Room verdicts shared inside ONE recheck pass (review 2026-10-27): a role or policy change
 * re-gates every socket, and a person's tabs (and their collection rooms) used to run the same
 * permission checks once per socket. Keyed by person, role, API key and room; rooms whose
 * answer depends on the socket's own sign-in or tenant (session:, masq:, tenant:, all) are
 * never shared. A new pass starts a new memo, so nothing outlives the change it judges.
 */
export type RoomVerdictMemo = Map<string, Promise<boolean>>

const SOCKET_SPECIFIC_ROOM = /^(session:|masq:|tenant:|all$|watch:traffic-map(:|$))/

function verdictKey(user: User, bind: SocketBind | null | undefined, room: string): string | null {
  const bare = splitTenantRoom(room).room
  if (SOCKET_SPECIFIC_ROOM.test(bare)) return null
  const key = bind?.kind === 'apikey' ? `k${bind.id}:${bind.sim ?? ''}` : '-'
  return `${String(user.id).toUpperCase()}\u0000${user.role ?? ''}\u0000${key}\u0000${room}`
}

/** Re-run every joined room's gate for one socket (or only rooms `only` accepts). */
export async function recheckSocketRooms(
  socket: Socket,
  user: User,
  only?: (room: string) => boolean,
  memo?: RoomVerdictMemo
): Promise<string[]> {
  const hooks = hooksOf(socket)
  let adminVerdict: Promise<boolean> | null = null
  const isAdmin = () => {
    if (!adminVerdict) adminVerdict = roleIsAdmin(user.role).catch(() => false)
    return adminVerdict
  }
  const left: string[] = []
  const ctx: RoomContext = {
    bind: (socket.data?.nvrBind as SocketBind | undefined) ?? null,
    tenantNames: (socket.data?.nvrTenantNames as string[] | undefined) ?? [],
    trafficMapHolder: socket.data?.trafficMapHolder === true
  }
  for (const room of [...socket.rooms]) {
    if (room === socket.id) continue
    if (only && !only(splitTenantRoom(room).room)) continue
    const key = memo ? verdictKey(user, ctx.bind, room) : null
    let verdict = key ? memo?.get(key) : undefined
    if (!verdict) {
      verdict = roomStillAllowed(user, room, isAdmin, ctx)
      if (key) memo?.set(key, verdict)
    }
    if (await verdict) continue
    if (hooks) hooks.leaveRoom(room)
    else socket.leave(room)
    left.push(room)
  }
  return left
}

// ── Join verdicts for the reconnect burst (review 2026-10-27) ──────────────

/**
 * After a deploy every tab reconnects and re-joins its collection rooms at once; a person with
 * several tabs ran the same `can(read)` once per tab and room. This keeps a collection-room
 * join verdict for JOIN_VERDICT_TTL_MS per person + role + API key + tenant + collection.
 * Any access recheck clears it (forgetJoinVerdicts), and every recheck re-gates the rooms a
 * socket holds with fresh checks — the memo only ever answers a join, never a recheck.
 */
const JOIN_VERDICT_TTL_MS = 10_000
const JOIN_VERDICT_MAX = 20_000
const joinVerdicts = registerAppKeyed(new Map<string, { at: number; ok: Promise<boolean> }>())

/** Drop cached join verdicts — everyone's, or one person's. */
export function forgetJoinVerdicts(userId?: string): void {
  // Every short-lived realtime verdict (keystroke relay field lists, grid presence, cell-lock
  // visibility, drag) is keyed on the access stamp: this makes them all stale (review 2026-11-14).
  bumpAccessStamp()
  if (!userId) {
    joinVerdicts.clear()
    return
  }
  const want = `${String(userId).toUpperCase()}\u0000`
  for (const k of joinVerdicts.keys()) if (k.includes(`\u0001${want}`)) joinVerdicts.delete(k)
}

/** May `user` join `collection:<collection>`? `can(read)`, shared for a short while. */
export function collectionJoinAllowed(
  user: User,
  collection: string,
  bind?: SocketBind | null,
  now: number = Date.now()
): Promise<boolean> {
  const keyPart = bind?.kind === 'apikey' ? `k${bind.id}:${bind.sim ?? ''}` : '-'
  const key = `${currentTenantKey()}\u0001${String(user.id).toUpperCase()}\u0000${user.role ?? ''}\u0000${keyPart}\u0000${collection}`
  const hit = joinVerdicts.get(key)
  if (hit && now - hit.at < JOIN_VERDICT_TTL_MS) return hit.ok
  const ok = socketCallerInternal(user)
    .then((internal) => (internal ? can(user, 'read', collection) : false))
    .then(
      (v) => !!v,
      (err) => {
        joinVerdicts.delete(key)
        throw err
      }
    )
  if (joinVerdicts.size >= JOIN_VERDICT_MAX) joinVerdicts.clear()
  joinVerdicts.set(key, { at: now, ok })
  return ok
}

// ── Ending sockets ─────────────────────────────────────────────────────────

export type EndReason =
  | 'signed_out'
  | 'expired'
  | 'account_inactive'
  | 'masquerade_ended'
  | 'key_revoked'
  /** A partner account check had no verdict (services/partner-accounts.ts): sign in again. */
  | 'account_check_failed'

/** Tell one socket its sign-in is over, then close it (the client goes to sign-in). */
export function endSocket(socket: Socket, reason: EndReason): void {
  try {
    socket.emit('session:ended', { reason })
  } catch {
    /* closing below regardless */
  }
  const t = setTimeout(() => socket.disconnect(true), 250)
  t.unref?.()
}

/** Every socket in `room` on every replica (Redis adapter): told, then closed. */
export function endRoomSockets(room: string, reason: EndReason, io = getIo()): void {
  if (!io) return
  try {
    io.to(room).emit('session:ended', { reason })
    const t = setTimeout(() => {
      try {
        io.in(room).disconnectSockets(true)
      } catch {
        /* best effort */
      }
    }, 300)
    t.unref?.()
  } catch {
    /* best effort — the sweep closes what this missed */
  }
}

export function endSessionSockets(sids: string[], reason: EndReason = 'signed_out'): void {
  for (const sid of sids) if (sid) endRoomSockets(sessionRoom(sid), reason)
}

export function endMasqueradeSockets(token: string): void {
  endRoomSockets(masqRoom(token), 'masquerade_ended')
}

export function endUserSockets(userId: string, reason: EndReason = 'account_inactive'): void {
  endRoomSockets(`user:${userId}`, reason)
}

// ── Recheck requests (#1720) ───────────────────────────────────────────────

export interface RecheckTarget {
  all?: boolean
  userIds?: string[]
  /** Only rooms starting with these (unprefixed) — e.g. `chat:ch:` after a channel change. */
  roomPrefixes?: string[]
}

export const RECHECK_EVENT = 'nvr:access-recheck'
const RECHECK_DEBOUNCE_MS = 1500
let pending: { all: boolean; users: Set<string>; prefixes: Set<string> } | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Ask every replica to re-check the rooms of the named people (no target = everyone — a
 * policy, role or channel change can touch anyone). Debounced: a burst of writes is one pass.
 * A no-op before the socket server exists.
 */
export function requestAccessRecheck(target: RecheckTarget = { all: true }): void {
  forgetJoinVerdicts()
  if (!pending) pending = { all: false, users: new Set(), prefixes: new Set() }
  if (target.roomPrefixes?.length) {
    for (const p of target.roomPrefixes) if (p) pending.prefixes.add(p)
  } else if (target.all || !target.userIds?.length) pending.all = true
  for (const u of target.userIds ?? []) if (u) pending.users.add(String(u).toUpperCase())
  if (pendingTimer) return
  pendingTimer = setTimeout(() => {
    pendingTimer = null
    const p = pending
    pending = null
    const io = getIo()
    if (!io || !p) return
    const payload: RecheckTarget = { all: p.all, userIds: [...p.users] }
    // A full pass covers every room; prefixes only narrow a pass that is not full.
    if (!p.all && p.prefixes.size) payload.roomPrefixes = [...p.prefixes]
    void runLocalRecheck(io, payload)
    try {
      io.serverSideEmit(RECHECK_EVENT, payload)
    } catch {
      /* single node, or the adapter is down — the sweep still catches role changes */
    }
  }, RECHECK_DEBOUNCE_MS)
  pendingTimer.unref?.()
}

/** Authenticated sockets on this node, grouped by tenant (one group self-hosted). */
function authedSocketGroups(
  io: SocketIOServer,
  filter?: (u: User, s: Socket) => boolean
): Socket[][] {
  const groups = new Map<string, Socket[]>()
  for (const socket of io.sockets.sockets.values()) {
    const user = hooksOf(socket)?.user()
    if (!user) continue
    if (filter && !filter(user, socket)) continue
    const key = String(socket.data?.nvrTenantKey ?? '')
    const g = groups.get(key) ?? []
    g.push(socket)
    groups.set(key, g)
  }
  return [...groups.values()]
}

const USER_COLS = [
  'id',
  'first_name',
  'last_name',
  'email',
  'role',
  'status',
  'is_redacted',
  'static_token'
]

async function freshUsers(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>()
  for (let i = 0; i < ids.length; i += 500) {
    const rows = (await db('nivaro_users')
      .whereIn('id', ids.slice(i, i + 500))
      .select(USER_COLS)) as Array<Record<string, unknown>>
    for (const r of rows) out.set(String(r.id).toUpperCase(), r)
  }
  return out
}

function isActive(row: Record<string, unknown> | undefined): boolean {
  if (!row) return false
  if (row.status !== 'active') return false
  return !(row.is_redacted === true || row.is_redacted === 1)
}

/** Run a callback for a group of sockets inside that group's tenant context (cloud). */
function inGroupTenant(group: Socket[], fn: () => Promise<void>): Promise<void> {
  return inSocketTenant(group[0], fn)()
}

/**
 * Single flight per process (review 2026-10-27): a recheck that arrives while a pass runs (this
 * replica's own debounce, or another replica's via serverSideEmit) is merged into ONE pass that
 * starts when the current one ends — never two passes over every socket at once.
 */
let recheckRunning: Promise<void> | null = null
let recheckQueued: { target: RecheckTarget; resolve: () => void; done: Promise<void> } | null = null

function mergeTargets(a: RecheckTarget, b: RecheckTarget): RecheckTarget {
  if (a.all || b.all) return { all: true }
  const out: RecheckTarget = {
    all: false,
    userIds: [...new Set([...(a.userIds ?? []), ...(b.userIds ?? [])])]
  }
  // Named people get all their rooms re-gated either way; prefixes narrow everyone else.
  const prefixes = new Set([...(a.roomPrefixes ?? []), ...(b.roomPrefixes ?? [])])
  if (prefixes.size) out.roomPrefixes = [...prefixes]
  return out
}

/** This node's share of a recheck: fresh user rows, inactive accounts closed, rooms re-gated. */
export function runLocalRecheck(io: SocketIOServer, target: RecheckTarget): Promise<void> {
  // Join verdicts cached for the reconnect burst may predate this change.
  forgetJoinVerdicts()
  if (recheckRunning) {
    if (recheckQueued) {
      recheckQueued.target = mergeTargets(recheckQueued.target, target)
      return recheckQueued.done
    }
    let resolve: () => void = () => {}
    const done = new Promise<void>((r) => {
      resolve = r
    })
    recheckQueued = { target, resolve, done }
    return done
  }
  recheckRunning = (async () => {
    let next: RecheckTarget | null = target
    let finished: (() => void) | null = null
    while (next) {
      await runRecheckPass(io, next).catch(() => {})
      finished?.()
      const queued = recheckQueued
      recheckQueued = null
      next = queued?.target ?? null
      finished = queued?.resolve ?? null
    }
    recheckRunning = null
  })()
  return recheckRunning
}

async function runRecheckPass(io: SocketIOServer, target: RecheckTarget): Promise<void> {
  const wanted = new Set((target.userIds ?? []).map((u) => String(u).toUpperCase()))
  const prefixes = target.all ? [] : (target.roomPrefixes ?? [])
  const inPrefix = (room: string) => prefixes.some((p) => room.startsWith(p))
  // A prefix pass reaches the named people (all their rooms) and every socket holding a
  // matching room (only those rooms); otherwise the named people, or everyone.
  const holdsPrefixRoom = (s: Socket) =>
    [...s.rooms].some((r) => r !== s.id && inPrefix(splitTenantRoom(r).room))
  const filter = target.all
    ? undefined
    : (u: User, s: Socket) =>
        wanted.has(String(u.id).toUpperCase()) || (prefixes.length > 0 && holdsPrefixRoom(s))
  for (const group of authedSocketGroups(io, filter)) {
    await inGroupTenant(group, async () => {
      const ids = [...new Set(group.map((s) => String(hooksOf(s)?.user()?.id)))]
      // A Nivaro Hub break-glass grant of one of these people that has ended is made real here
      // too (role back, their sockets end and reconnect with it) — no cron needed.
      try {
        const { endDueGrantsOf } = await import('./break-glass-grants.js')
        await endDueGrantsOf(ids.filter((x) => x && x !== 'undefined'))
      } catch {
        /* the next sweep, request or job ends it */
      }
      const rows = await freshUsers(ids).catch(() => null)
      if (!rows) return
      // One memo per tenant group: room verdicts are shared by a person's sockets.
      const memo: RoomVerdictMemo = new Map()
      for (const socket of group) {
        const hooks = hooksOf(socket)
        const old = hooks?.user()
        if (!hooks || !old) continue
        const row = rows.get(String(old.id).toUpperCase())
        if (!isActive(row)) {
          endSocket(socket, 'account_inactive')
          continue
        }
        const user = { ...old, ...row } as User
        hooks.applyUser(user)
        // A full pass (policy / role change, `all`) re-gates every room of every socket; it
        // used to fall through to the prefix filter, which with no prefixes matched nothing.
        const named = target.all || wanted.has(String(old.id).toUpperCase())
        const left = await recheckSocketRooms(
          socket,
          user,
          named ? undefined : inPrefix,
          memo
        ).catch(() => [] as string[])
        // Only a socket that lost something hears about it (the client re-reads on it).
        if (left.length) socket.emit('access:changed', { rooms_left: left })
      }
    })
  }
}

// ── Sweep (#1719) ──────────────────────────────────────────────────────────

/**
 * The admin behind a View-as (masq) or run-as-key (apikey + sim) bind, read from the Redis
 * value the bind already depends on: undefined = not a delegated bind, null = unreadable.
 */
export function delegatedAdminId(
  bind: SocketBind | null | undefined,
  redisValues: Map<string, string | null>
): string | null | undefined {
  let raw: string | null | undefined
  if (bind?.kind === 'masq') raw = redisValues.get(`masq:${bind.token}`)
  else if (bind?.kind === 'apikey' && bind.sim) raw = redisValues.get(`keysim:${bind.sim}`)
  else return undefined
  try {
    const v = JSON.parse(String(raw ?? '')) as { admin_id?: unknown }
    return typeof v.admin_id === 'string' && v.admin_id ? v.admin_id : null
  } catch {
    return null
  }
}

/** The default issuing-admin check (middleware/authenticate.ts, cached per admin). */
async function defaultAdminStillAdmin(adminId: string | null): Promise<boolean> {
  const { issuingAdminStillAdmin } = await import('../middleware/authenticate.js')
  return issuingAdminStillAdmin(adminId)
}

export interface SweepDeps {
  redis: Redis
  /** Is the admin behind a View-as / run-as-key socket still an active administrator? */
  adminStillAdmin?: (adminId: string | null) => Promise<boolean>
  /** Session policy judgement (idle / max age) over the stored session stamps. */
  judge?: (
    role: string | null,
    stamps: { loginAt?: number; lastSeenAt?: number }
  ) => Promise<'ok' | 'expired'>
}

/**
 * One pass over this node's authenticated sockets: a session that is gone, revoked or past its
 * policy, a masquerade that ended, a static token that changed, or an account no longer active
 * closes the socket; a changed role re-gates its rooms. Returns how many sockets were closed.
 */
export async function sweepSockets(io: SocketIOServer, sweepDeps: SweepDeps): Promise<number> {
  const deps = {
    ...sweepDeps,
    adminStillAdmin: sweepDeps.adminStillAdmin ?? defaultAdminStillAdmin
  }
  let closed = 0
  for (const group of authedSocketGroups(io)) {
    await inGroupTenant(group, async () => {
      const ids = [...new Set(group.map((s) => String(hooksOf(s)?.user()?.id)))]
      const rows = await freshUsers(ids).catch(() => null)
      if (!rows) return
      // Every bind's Redis keys and API key rows for the whole group, one round trip each.
      const keys: string[] = []
      const keyIds: number[] = []
      for (const s of group) {
        const b = s.data?.nvrBind as SocketBind | undefined
        if (!b) continue
        keys.push(...bindRedisKeys(b))
        if (b.kind === 'apikey') keyIds.push(b.id)
      }
      const values = keys.length ? await deps.redis.mget(...keys).catch(() => null) : []
      if (values === null) return // Redis unreachable: judge nothing rather than close everyone
      const byKey = new Map<string, string | null>()
      for (let i = 0; i < keys.length; i++) byKey.set(keys[i], values[i] ?? null)
      const apiKeys = keyIds.length ? await loadApiKeys(keyIds).catch(() => null) : new Map()
      if (apiKeys === null) return
      const memo: RoomVerdictMemo = new Map()

      for (const socket of group) {
        const hooks = hooksOf(socket)
        const old = hooks?.user()
        if (!hooks || !old) continue
        const row = rows.get(String(old.id).toUpperCase())
        const b = socket.data?.nvrBind as SocketBind | undefined
        const verdict = bindVerdict(b, row, byKey, apiKeys)
        if (verdict) {
          endSocket(socket, verdict)
          closed++
          continue
        }
        // A View-as / run-as-key socket ends when the admin who started it is no longer an
        // active administrator (the HTTP side refuses their token on its next request).
        const issuer = delegatedAdminId(b, byKey)
        // A database blip judges nothing (never closes every View-as at once).
        const issuerOk =
          issuer === undefined || (await deps.adminStillAdmin(issuer).catch(() => true))
        if (!issuerOk) {
          endSocket(socket, b?.kind === 'masq' ? 'masquerade_ended' : 'signed_out')
          closed++
          continue
        }
        if (b?.kind === 'session' && deps.judge) {
          let stamps: { loginAt?: number; lastSeenAt?: number } = {}
          try {
            stamps = JSON.parse(byKey.get(`sess:${b.sid}`) ?? '{}') as typeof stamps
          } catch {
            /* unreadable stamps never expire a session */
          }
          if ((await deps.judge((row?.role as string | null) ?? null, stamps)) === 'expired') {
            endSocket(socket, 'expired')
            closed++
            continue
          }
        }
        // A phone's sign-in is held to the same policy, on its grant's stamps (never used =
        // idle since sign-in). The HTTP side ends the grant on the phone's next request.
        if (b?.kind === 'device' && deps.judge) {
          const g = deviceGrantOf(b, row?.id, byKey)
          const at = (v: string | null | undefined) => {
            const n = v ? Date.parse(v) : Number.NaN
            return Number.isFinite(n) ? n : undefined
          }
          const loginAt = at(g?.created_at)
          const stamps = { loginAt, lastSeenAt: at(g?.last_used_at) ?? loginAt }
          if ((await deps.judge((row?.role as string | null) ?? null, stamps)) === 'expired') {
            endSocket(socket, 'expired')
            closed++
            continue
          }
        }
        const roleChanged = String(row?.role ?? '') !== String(old.role ?? '')
        const user = { ...old, ...row } as User
        hooks.applyUser(user)
        if (roleChanged) {
          forgetJoinVerdicts(String(user.id))
          const left = await recheckSocketRooms(socket, user, undefined, memo).catch(
            () => [] as string[]
          )
          if (left.length) socket.emit('access:changed', { rooms_left: left })
        }
      }
    })
  }
  return closed
}
