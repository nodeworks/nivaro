import { likeOp } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { castText } from '../db/sql-dialect.js'
import type { User } from '../types.js'
import { registerAppKeyed } from './app-forget.js'
import { autoJoinDue, markAutoJoinChecked } from './chat-default-joins.js'
import {
  chatPartnerOf,
  forgetOutsideRooms,
  OUTSIDE_ROOM_RE,
  type OutsideRoom,
  outsideRoomOf,
  outsideRoomsOf
} from './chat-outside.js'
import { selectInChunks, whereInList } from './db-batch.js'
import { readItems } from './items.js'
import { can } from './permissions.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Chat room visibility.
 *
 * `canSeeRoom` is the single gate — the room list, message reads, sends and the
 * socket join all call it, so a new endpoint cannot reintroduce the leak this
 * replaced (policies on chat_messages are table-level, so `read` on the
 * collection previously meant read on every room).
 */

export type RoomKind = 'global' | 'dm' | 'channel' | 'entity' | 'unknown'

export interface ParsedRoom {
  kind: RoomKind
  room: string
  /** dm: the two participant ids, uppercased. */
  participants?: string[]
  /** channel: the `ch:` key. */
  channelKey?: string
  /** entity: prefix + the token that identifies the record. */
  prefix?: string
  token?: string
}

export const GLOBAL_ROOM = 'global'

export function parseRoom(room: string): ParsedRoom {
  const key = String(room ?? '').trim()
  if (!key) return { kind: 'unknown', room: key }
  if (key === GLOBAL_ROOM) return { kind: 'global', room: key }
  if (key.startsWith('dm:')) {
    // Uppercased because MSSQL returns uuids uppercased — a casing mismatch
    // forks a second room (see chat-core).
    const participants = key
      .slice(3)
      .split(':')
      .map((p) => p.toUpperCase())
      .filter(Boolean)
    return { kind: participants.length === 2 ? 'dm' : 'unknown', room: key, participants }
  }
  if (key.startsWith('ch:')) {
    const channelKey = key.slice(3)
    return { kind: channelKey ? 'channel' : 'unknown', room: key, channelKey }
  }
  const idx = key.indexOf(':')
  if (idx > 0) {
    return { kind: 'entity', room: key, prefix: key.slice(0, idx), token: key.slice(idx + 1) }
  }
  return { kind: 'unknown', room: key }
}

/**
 * A direct-message key in its stored spelling: participant ids uppercased (what the clients
 * build, chat-core dmRoom). SQL Server compares room keys case-insensitively, so a lower-case
 * `dm:a:b` from an API caller lands in the same room there; Postgres, MySQL binary columns and
 * SQLite compare exactly and would open a second room. Other keys are returned unchanged.
 */
export function canonicalDmRoom(room: string): string {
  if (typeof room !== 'string' || !room.startsWith('dm:')) return room
  return `dm:${room.slice(3).toUpperCase()}`
}

// ── Registry cache (entity prefixes + channels) ─────────────────────────────
// Both are small and change rarely; a short TTL keeps the sidebar from
// re-reading them on every message.

interface RoomType {
  prefix: string
  collection: string
  match_field: string
  label: string | null
}
export interface ChatChannel {
  id: number
  key: string
  name: string
  topic: string | null
  visibility: 'open' | 'role' | 'private'
  role: string | null
  created_by: string | null
  is_archived: boolean
  /** Group DM — a private channel rendered like a conversation, not a #channel. */
  is_direct: boolean
  /** One of CHANNEL_ICONS; null = the plain "#" tile. */
  icon?: string | null
  /** #rrggbb from CHANNEL_COLORS; null = neutral. */
  color?: string | null
  /** Announcement channel (#935): only the owner and admins post. */
  announce?: boolean
  /** Optional longer purpose shown at the top of the room (#936). */
  description?: string | null
  /** Pinned links at the top of the room (#936). */
  links?: Array<{ label: string; url: string }>
  /** Shown once to each new member (#961). */
  welcome_note?: string | null
  /** Roles whose members join automatically (#960). */
  default_roles?: string[]
  /** Who may use @channel / @here (#2483): the owner and admins (default), every member, or admins only. */
  mention_policy?: MentionPolicy | null
  /** Idle-channel archive suggestion (#2485): when it was sent / when the owner chose to keep it. */
  archive_suggested_at?: string | Date | null
  archive_kept_at?: string | Date | null
}

export type MentionPolicy = 'owner' | 'members' | 'admins'
export const MENTION_POLICIES: readonly MentionPolicy[] = ['owner', 'members', 'admins']

/** Can this person use @channel / @here in the channel? Owner-or-admin unless the channel says otherwise. */
export function mayBroadcastMention(
  ch: Pick<ChatChannel, 'created_by' | 'mention_policy'> | null | undefined,
  actor: { id: string; isAdmin?: boolean }
): boolean {
  if (actor.isAdmin) return true
  const policy = ch?.mention_policy ?? 'owner'
  if (policy === 'admins') return false
  if (policy === 'members') return true
  return String(ch?.created_by ?? '').toUpperCase() === String(actor.id).toUpperCase()
}

function jsonList<T>(raw: unknown): T[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw as T[]
  try {
    const v = JSON.parse(String(raw))
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

/** Validate a channel's pinned links: ≤ 8, http(s) only, short labels. */
export function cleanChannelLinks(raw: unknown): Array<{ label: string; url: string }> | null {
  if (raw == null) return []
  if (!Array.isArray(raw)) return null
  const out: Array<{ label: string; url: string }> = []
  for (const l of raw.slice(0, 8)) {
    const url = String((l as { url?: unknown })?.url ?? '').trim()
    // An in-app path starts with ONE slash: `//host` is a scheme-relative link
    // to another site (security audit 2026-10-27).
    if (!/^https?:\/\/\S+$/i.test(url) && !/^\/(?!\/)[\w\-/?=&%.#]*$/.test(url)) return null
    const label =
      String((l as { label?: unknown })?.label ?? '')
        .trim()
        .slice(0, 60) || url
    out.push({ label, url: url.slice(0, 500) })
  }
  return out
}

/** The icons a channel may carry — the client draws exactly these names. */
export const CHANNEL_ICONS = [
  'hash',
  'megaphone',
  'users',
  'briefcase',
  'wrench',
  'truck',
  'package',
  'dollar',
  'building',
  'map',
  'zap',
  'shield',
  'bug',
  'lightbulb',
  'calendar',
  'star'
] as const

/** Mid-tone colours that read on both light and dark surfaces. */
export const CHANNEL_COLORS = [
  '#0ea5e9',
  '#14b8a6',
  '#10b981',
  '#f59e0b',
  '#f97316',
  '#ef4444',
  '#ec4899',
  '#8b5cf6',
  '#6366f1',
  '#64748b'
] as const

/**
 * Validate an icon/colour pair from a request body. Returns the columns to
 * write (only the keys that were sent), or an error sentence.
 */
export function channelLookPatch(
  b: Record<string, unknown>
): { patch: Record<string, string | null> } | { error: string } {
  const patch: Record<string, string | null> = {}
  if (b.icon !== undefined) {
    if (b.icon === null || b.icon === '') patch.icon = null
    else if ((CHANNEL_ICONS as readonly string[]).includes(String(b.icon)))
      patch.icon = String(b.icon)
    else return { error: `icon must be one of: ${CHANNEL_ICONS.join(', ')}` }
  }
  if (b.color !== undefined) {
    if (b.color === null || b.color === '') patch.color = null
    else if ((CHANNEL_COLORS as readonly string[]).includes(String(b.color).toLowerCase()))
      patch.color = String(b.color).toLowerCase()
    else return { error: `color must be one of: ${CHANNEL_COLORS.join(', ')}` }
  }
  return { patch }
}

const TTL_MS = 30_000
/** How long "no channel has this key" is believed before the row is looked up again. */
const MISS_TTL_MS = 3_000

/**
 * The registry caches, per tenant (module state is shared by every cloud tenant). `gen` moves on
 * every clear, so a load that started before a clear never stores what it read.
 *
 * Other replicas hear a clear over the record-event channel (wireChatRegistryRelay), and a
 * channel key the cache does not know is read through from the database (`channelsWith`) — a
 * group DM or channel made on another replica is usable at once, not after the TTL (2026-10-26:
 * the first message to a new group failed with "not available to you" for up to 30 s).
 */
interface ChatRegistryCache {
  gen: number
  types: { at: number; byPrefix: Map<string, RoomType> } | null
  chans: { at: number; byKey: Map<string, ChatChannel> } | null
  general: { at: number; channel: ChatChannel; customName: boolean } | null
  /** Keys read through and not found, with when. */
  misses: Map<string, number>
}
const registry = registerAppKeyed(new Map<string, ChatRegistryCache>())

function registryFor(tenant = currentTenantKey()): ChatRegistryCache {
  let c = registry.get(tenant)
  if (!c) {
    c = { gen: 0, types: null, chans: null, general: null, misses: new Map() }
    registry.set(tenant, c)
  }
  return c
}

function dropRegistry(tenant: string): void {
  const c = registry.get(tenant)
  if (!c) return
  c.gen++
  c.types = null
  c.chans = null
  c.general = null
  c.misses.clear()
}

const REGISTRY_TABLES = new Set(['nivaro_chat_channels', 'nivaro_chat_room_types'])
let relayClear: (() => void) | null = null

/**
 * Boot (web processes and the realtime tier, after initItemEvents): hear the registry clears of
 * other replicas, and tell them about ours. Wired at boot rather than imported here so this
 * module stays light for the many places (and tests) that load it.
 */
export async function wireChatRegistryRelay(): Promise<void> {
  if (relayClear) return
  const events = await import('./item-events.js')
  events.onCollectionTouched((collection, tenant) => {
    if (REGISTRY_TABLES.has(collection)) dropRegistry(tenant)
  })
  relayClear = () => events.publishCollectionTouched('nivaro_chat_channels')
}

/** A channel, room type or General changed: forget them here and on every other replica. */
export function clearChatCaches(): void {
  dropRegistry(currentTenantKey())
  forgetOutsideRooms()
  relayClear?.()
}

// ── General (the `global` room) ─────────────────────────────────────────────
// General has no nivaro_chat_channels row — its dressing lives on
// nivaro_settings.chat_general (migration 373). It is presented as a channel
// with id 0 so the same settings panel, intro, welcome note and announce rule
// apply. Visibility is fixed (everyone), there is no owner — admins edit it.

export const GENERAL_CHANNEL_ID = 0
const GENERAL_DEFAULT_NAME = 'General'

/** The stored General settings, parsed. Empty object when unset or unreadable. */
async function readGeneralSettings(): Promise<Record<string, unknown>> {
  try {
    const row = (await db('nivaro_settings').where('id', 1).first('chat_general')) as
      | { chat_general?: string | null }
      | undefined
    if (!row?.chat_general) return {}
    const v = JSON.parse(String(row.chat_general))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    // A database behind migration 373 has no column — General stays plain.
    return {}
  }
}

async function loadGeneral(): Promise<{ channel: ChatChannel; customName: boolean }> {
  const cache = registryFor()
  if (cache.general && Date.now() - cache.general.at < TTL_MS) return cache.general
  const gen = cache.gen
  const s = await readGeneralSettings()
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
  const name = str(s.name)
  const channel: ChatChannel = {
    id: GENERAL_CHANNEL_ID,
    key: 'general',
    name: name ?? GENERAL_DEFAULT_NAME,
    topic: str(s.topic),
    visibility: 'open',
    role: null,
    created_by: null,
    is_archived: false,
    is_direct: false,
    icon: str(s.icon),
    color: str(s.color),
    announce: !!s.announce,
    description: str(s.description),
    links: jsonList<{ label: string; url: string }>(s.links),
    welcome_note: str(s.welcome_note),
    default_roles: jsonList<string>(s.default_roles).map((x) => String(x).toUpperCase())
  }
  const entry = { at: Date.now(), channel, customName: !!name }
  if (cache.gen === gen) cache.general = entry
  return entry
}

/** General as a channel (id 0). */
export async function generalChannel(): Promise<ChatChannel> {
  return (await loadGeneral()).channel
}

/**
 * Save General's settings. `patch` holds validated values (see the route);
 * keys set to null/empty drop back to the default.
 */
export async function saveGeneralSettings(patch: Record<string, unknown>): Promise<ChatChannel> {
  const current = await readGeneralSettings()
  const next: Record<string, unknown> = { ...current }
  for (const [k, v] of Object.entries(patch)) {
    const empty = v == null || v === '' || v === false || (Array.isArray(v) && v.length === 0)
    if (empty) delete next[k]
    else next[k] = v
  }
  await db('nivaro_settings')
    .where('id', 1)
    .update({ chat_general: Object.keys(next).length ? JSON.stringify(next) : null })
  clearChatCaches()
  return generalChannel()
}

async function roomTypes(): Promise<Map<string, RoomType>> {
  const cache = registryFor()
  if (cache.types && Date.now() - cache.types.at < TTL_MS) return cache.types.byPrefix
  const gen = cache.gen
  const rows = (await db('nivaro_chat_room_types').where('is_active', true)) as RoomType[]
  const byPrefix = new Map(rows.map((r) => [r.prefix, r]))
  if (cache.gen === gen) cache.types = { at: Date.now(), byPrefix }
  return byPrefix
}

/**
 * The active room-type rows (every column) from the per-tenant registry above — the one cache
 * of nivaro_chat_room_types, cleared on every replica by clearChatCaches(). chat-records.ts
 * reads its typed list from here instead of keeping a cache of its own.
 */
export async function activeRoomTypeRows(): Promise<Array<Record<string, unknown>>> {
  return [...(await roomTypes()).values()] as unknown as Array<Record<string, unknown>>
}

function channelFromRow(r: Record<string, unknown>): ChatChannel {
  return {
    ...r,
    is_archived: !!r.is_archived,
    is_direct: !!r.is_direct,
    announce: !!r.announce,
    links: jsonList<{ label: string; url: string }>(r.links),
    default_roles: jsonList<string>(r.default_roles).map((x) => String(x).toUpperCase())
  } as unknown as ChatChannel
}

/** Every channel, by key. A key you are about to look up goes through `channelByKey` /
 *  `channelsWith`, which also find a channel made on another replica since the last load. */
export async function channels(): Promise<Map<string, ChatChannel>> {
  const cache = registryFor()
  if (cache.chans && Date.now() - cache.chans.at < TTL_MS) return cache.chans.byKey
  const gen = cache.gen
  const rows = (await db('nivaro_chat_channels')) as Array<Record<string, unknown>>
  const byKey = new Map(rows.map((r) => [String(r.key), channelFromRow(r)]))
  if (cache.gen === gen) {
    cache.chans = { at: Date.now(), byKey }
    cache.misses.clear()
  }
  return byKey
}

/**
 * The channel map, with every key in `keys` the cache does not hold read from the database
 * first (one statement; a key that is not there either is believed absent for MISS_TTL_MS).
 */
export async function channelsWith(keys: Iterable<string>): Promise<Map<string, ChatChannel>> {
  const byKey = await channels()
  const cache = registryFor()
  const now = Date.now()
  const wanted = [...new Set([...keys].filter(Boolean))].filter((k) => {
    if (byKey.has(k)) return false
    const missAt = cache.misses.get(k)
    return missAt == null || now - missAt >= MISS_TTL_MS
  })
  if (wanted.length === 0) return byKey
  const gen = cache.gen
  const rows: Array<Record<string, unknown>> = []
  for (let i = 0; i < wanted.length; i += 500) {
    rows.push(
      ...((await db('nivaro_chat_channels').whereIn('key', wanted.slice(i, i + 500))) as Array<
        Record<string, unknown>
      >)
    )
  }
  const found = new Set<string>()
  for (const r of rows) {
    const ch = channelFromRow(r)
    found.add(String(ch.key))
    byKey.set(String(ch.key), ch)
  }
  if (cache.gen === gen) {
    for (const k of wanted) if (!found.has(k)) cache.misses.set(k, now)
    if (cache.misses.size > 5000) cache.misses.clear()
  }
  return byKey
}

/** One channel by key, read through when this replica has not seen it yet. */
export async function channelByKey(key: string): Promise<ChatChannel | undefined> {
  if (!key) return undefined
  return (await channelsWith([key])).get(key)
}

/** Largest value an `int` id column holds. */
const INT_MAX = 2_147_483_647
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHANNEL_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/

/** A positive whole number that fits an int id column. */
export function isIntId(v: unknown): boolean {
  const s = String(v ?? '')
  return /^\d{1,10}$/.test(s) && Number(s) <= INT_MAX
}

export function isUuidLike(v: unknown): boolean {
  return UUID_RE.test(String(v ?? ''))
}

/**
 * Why a chat route's `:id` / `:userId` param cannot name anything (null = fine). Channel routes
 * take an id or a key, the bot-stream route a stream id; every other `:id` is an int column and
 * `:userId` a uuid one — a malformed value is a 404, never a conversion error from the database.
 */
export function chatParamRefusal(routeUrl: string, params: unknown): string | null {
  const p = (params ?? {}) as { id?: unknown; userId?: unknown }
  if (p.userId !== undefined && !isUuidLike(p.userId)) return 'Not found'
  if (p.id === undefined) return null
  if (/\/channels\/:id(\/|$)/.test(routeUrl)) {
    const ref = String(p.id).replace(/^ch:/, '')
    return isIntId(ref) || CHANNEL_KEY_RE.test(ref) ? null : 'Not found'
  }
  if (/\/bot\/streams\/:id(\/|$)/.test(routeUrl)) return null
  return isIntId(p.id) ? null : 'Not found'
}

/**
 * A channel row by numeric id, or by key (`key` or `ch:key`) — an all-digit key is tried after
 * the id. Null when nothing matches or the reference cannot name a channel.
 */
export async function findChannelRow(ref: string): Promise<Record<string, any> | null> {
  const s = String(ref ?? '').trim()
  if (isIntId(s)) {
    const row = await db('nivaro_chat_channels').where('id', Number(s)).first()
    if (row) return row as Record<string, any>
  }
  const key = s.startsWith('ch:') ? s.slice(3) : s
  if (!CHANNEL_KEY_RE.test(key)) return null
  const row = await db('nivaro_chat_channels').where('key', key).first()
  return (row ?? null) as Record<string, any> | null
}

// ── Visibility ──────────────────────────────────────────────────────────────

/** Per-request memo: the room list checks many rooms, often hitting the same
 *  collection repeatedly, and an entity check costs a scoped read. */
export type RoomVisibilityCache = Map<string, boolean>

export function newRoomVisibilityCache(): RoomVisibilityCache {
  return new Map()
}

/**
 * Can this user see this room at all?
 *
 * Deliberately NOT admin-bypassed for DMs and private channels: admin_access
 * grants data access, not other people's conversations. Open/role channels and
 * entity rooms follow the normal permission model, so an admin sees those the
 * same way they see any record.
 */
export async function canSeeRoom(
  user: User,
  room: string,
  cache?: RoomVisibilityCache
): Promise<boolean> {
  const cacheKey = `${user.id}|${room}`
  const hit = cache?.get(cacheKey)
  if (hit !== undefined) return hit

  const verdict = await computeVisibility(user, room)
  cache?.set(cacheKey, verdict)
  return verdict
}

async function computeVisibility(user: User, room: string): Promise<boolean> {
  // Partner chat (services/chat-outside.ts): a partner account sees only the outside rooms of
  // its own organisation, as a member, while it and the organisation are active — no other room
  // kind, ever. Staff see an outside room only as a member (no open / role path, no admin
  // bypass: admins read outside rooms through the logged compliance view). A lookup that fails
  // answers "no".
  let outside: Awaited<ReturnType<typeof outsideRoomOf>>
  let partner: Awaited<ReturnType<typeof chatPartnerOf>>
  try {
    partner = await chatPartnerOf(String(user.id))
    outside = OUTSIDE_ROOM_RE.test(room) ? await outsideRoomOf(room) : null
  } catch {
    return false
  }
  if (partner) {
    if (partner.state !== 'active' || !partner.orgActive || !partner.orgId) return false
    if (!outside || outside.orgId !== partner.orgId) return false
    const ch = await channelByKey(room.slice(3)).catch(() => undefined)
    if (!ch || ch.is_archived) return false
    return isRoomMember(user.id, room)
  }
  if (outside) {
    const channel = await channelByKey(room.slice(3))
    if (!channel || channel.is_archived) return false
    return isRoomMember(user.id, room)
  }
  const parsed = parseRoom(room)
  switch (parsed.kind) {
    case 'global':
      return true

    case 'dm':
      return (parsed.participants ?? []).includes(String(user.id).toUpperCase())

    case 'channel': {
      const channel = await channelByKey(parsed.channelKey ?? '')
      if (!channel || channel.is_archived) return false
      if (channel.visibility === 'open') return true
      // A membership row admits you to ANY channel kind. That matters for
      // role-scoped ones: the creator gets a membership, and without this an
      // admin who made a channel for another role could not see the channel
      // they had just created.
      const member = !!(await db('nivaro_chat_memberships').where({ user: user.id, room }).first())
      if (channel.visibility === 'role') {
        return member || (!!user.role && String(channel.role ?? '') === String(user.role))
      }
      // private — explicit membership only
      return member
    }

    case 'entity': {
      const type = (await roomTypes()).get(parsed.prefix ?? '')
      // An unregistered prefix is not a room anyone can see. Fail closed: the
      // alternative is that inventing a key grants a private side-channel.
      if (!type || !parsed.token) return false
      if (!(await can(user, 'read', type.collection))) return false
      try {
        // Read AS THE USER so row-level filters and user scopes apply — this is
        // what makes "you see the room if you can see the record" true rather
        // than merely intended.
        const res = (await readItems(user, type.collection, {
          filter: { [type.match_field]: { _eq: parsed.token } },
          fields: ['id'],
          limit: 1
        })) as { data?: unknown[] }
        return (res.data?.length ?? 0) > 0
      } catch {
        // A missing collection or a broken filter must not read as "visible".
        return false
      }
    }

    default:
      return false
  }
}

async function isRoomMember(userId: unknown, room: string): Promise<boolean> {
  try {
    return !!(await db('nivaro_chat_memberships').where({ user: userId, room }).first())
  } catch {
    return false
  }
}

/** Filter a room list down to what the user may see, memoised across the set. */
export async function visibleRooms(user: User, rooms: string[]): Promise<Set<string>> {
  const cache = newRoomVisibilityCache()
  const out = new Set<string>()
  for (const room of rooms) {
    if (await canSeeRoom(user, room, cache)) out.add(room)
  }
  return out
}

// ── Room list ───────────────────────────────────────────────────────────────

export interface RoomSummary {
  room: string
  kind: RoomKind
  label: string | null
  unread: number
  muted: boolean
  notify_mode: 'all' | 'mentions'
  archived: boolean
  joined: boolean
  /** Channel rooms only — what the settings panel needs without a second fetch. */
  channel: {
    id: number
    visibility: 'open' | 'role' | 'private'
    role: string | null
    topic: string | null
    created_by: string | null
    is_direct: boolean
    icon: string | null
    color: string | null
    announce: boolean
    description: string | null
    links: Array<{ label: string; url: string }>
    welcome_note: string | null
    default_roles: string[]
    mention_policy: MentionPolicy | null
    archive_suggested_at: string | null
  } | null
  /** Pinned to the top of this person's list (#957). */
  starred: boolean
  /** When this person dismissed the channel's welcome note (#961). */
  welcome_seen_at: string | null
  /** Unread messages that name this person (@mention, @channel, @here). */
  mentions: number
  last_message: {
    id: number
    message: string
    sender: string | null
    sender_name: string | null
    date_created: string
  } | null
  /** A room shared with a partner organisation (partner chat), else null. `read_only`: this
   *  person may read but not send now, `read_only_reason` why (services/chat-outside-rules.ts),
   *  so the note can be worded from the viewer's side. */
  outside: {
    kind: import('./chat-outside.js').OutsideRoomKind
    org_id: string
    org_name: string
    noun: string
    noun_plural: string
    read_only: boolean
    read_only_reason: import('./chat-outside-rules.js').OutsideReadOnlyReason | null
  } | null
}

/**
 * The rooms that belong in this user's sidebar: everything they have joined,
 * plus the ones that are theirs by nature (global, their DMs). Open channels
 * they have NOT joined are deliberately excluded — they belong to the
 * directory, which is what keeps the sidebar usable at hundreds of channels.
 */
export async function listRooms(
  user: User,
  opts: { archived?: boolean; outsideOnly?: boolean } = {}
): Promise<RoomSummary[]> {
  const uid = String(user.id)
  const wantArchived = opts.archived === true
  // outsideOnly (the partner doorway): only rooms shared with a partner organisation, no default
  // channel joins, no implicit DMs.
  if (!opts.outsideOnly) await autoJoinDefaultChannels(user).catch(() => {})
  const [memberships, dmRooms] = await Promise.all([
    db('nivaro_chat_memberships').where('user', uid) as Promise<
      Array<{
        room: string
        last_read_at: Date | null
        is_muted: boolean
        notify_mode: string | null
        archived_at?: Date | null
        starred?: boolean | null
        welcome_seen_at?: Date | null
      }>
    >,
    // DMs are implicit: a message addressed to you creates the room.
    // NOTE: .distinct().pluck() is BROKEN on knex/mssql — it returns one
    // nested array instead of strings, which silently killed implicit-DM
    // discovery (a DM someone STARTS with you never appeared until you had a
    // membership row). Map the rows explicitly.
    db('chat_messages')
      .distinct('room')
      .where('room', likeOp(db), 'dm:%')
      .andWhere((qb) => {
        qb.where('room', likeOp(db), `dm:${uid.toUpperCase()}:%`).orWhere(
          'room',
          likeOp(db),
          `dm:%:${uid.toUpperCase()}`
        )
      })
      .then((rows) => [
        ...new Set((rows as Array<{ room: string }>).map((r) => String(r.room)))
      ]) as Promise<string[]>,
    channels()
  ])
  // A channel or group this person was just added to on another replica is read through.
  const chans = await channelsWith(
    memberships.filter((m) => m.room.startsWith('ch:')).map((m) => m.room.slice(3))
  )
  const general = await loadGeneral()

  const byRoom = new Map(memberships.map((m) => [m.room, m]))
  // Archive is personal: an archived room lives only in the Archived list, so
  // it never counts toward the badge, the sound or the toast. Without the
  // column (a database behind migration 368) nothing is archived.
  const archived = new Set(memberships.filter((m) => m.archived_at).map((m) => m.room))
  // General is OPT-IN like any open channel (2026-09-22): it lists only once
  // the person has joined it from the directory. Every open room would
  // otherwise page the whole company on every message.
  const candidates = new Set<string>(
    [...byRoom.keys(), ...(opts.outsideOnly ? [] : dmRooms)].filter(
      (room) =>
        archived.has(room) === wantArchived && (!opts.outsideOnly || OUTSIDE_ROOM_RE.test(room))
    )
  )

  // Archived channels drop out of the sidebar even for members.
  for (const room of [...candidates]) {
    const parsed = parseRoom(room)
    if (parsed.kind === 'channel') {
      const c = chans.get(parsed.channelKey ?? '')
      if (!c || c.is_archived) candidates.delete(room)
    }
  }

  const allowed = await visibleRooms(user, [...candidates])
  if (allowed.size === 0) return []

  const rooms = [...allowed]
  const [lastMessages, unreadRows, dmNames, mentionRows, outsideInfo] = await Promise.all([
    lastMessagePerRoom(rooms),
    unreadPerRoom(uid, rooms),
    dmPeerNames(uid, rooms),
    unreadMentionsPerRoom(uid, rooms),
    outsideSummaries(uid, rooms)
  ])
  const shown = opts.outsideOnly ? rooms.filter((r) => outsideInfo.has(r)) : rooms

  // A 1:1 DM lists once it holds a message. Opening a conversation writes a
  // membership row (the read watermark), so every person someone ever clicked
  // on would otherwise sit in the sidebar forever as an empty "direct message".
  const listed = shown.filter((room) => !room.startsWith('dm:') || lastMessages.has(room))

  const out: RoomSummary[] = listed.map((room) => {
    const parsed = parseRoom(room)
    const membership = byRoom.get(room)
    const channel =
      parsed.kind === 'channel'
        ? chans.get(parsed.channelKey ?? '')
        : parsed.kind === 'global'
          ? general.channel
          : undefined
    return {
      room,
      kind: parsed.kind,
      // General's label is the host's own unless an admin renamed it.
      label:
        parsed.kind === 'global'
          ? general.customName
            ? general.channel.name
            : null
          : (outsideInfo.get(room)?.label ?? channel?.name ?? dmNames.get(room) ?? null),
      channel: channel
        ? {
            id: channel.id,
            visibility: channel.visibility,
            role: channel.role,
            topic: channel.topic,
            created_by: channel.created_by,
            is_direct: channel.is_direct,
            icon: channel.icon ?? null,
            color: channel.color ?? null,
            announce: !!channel.announce,
            description: channel.description ?? null,
            links: channel.links ?? [],
            welcome_note: channel.welcome_note ?? null,
            default_roles: channel.default_roles ?? [],
            mention_policy: channel.mention_policy ?? null,
            archive_suggested_at: channel.archive_suggested_at
              ? new Date(channel.archive_suggested_at).toISOString()
              : null
          }
        : null,
      starred: !!membership?.starred,
      welcome_seen_at: membership?.welcome_seen_at
        ? new Date(membership.welcome_seen_at).toISOString()
        : null,
      mentions: mentionRows.get(room) ?? 0,
      unread: unreadRows.get(room) ?? 0,
      muted: !!membership?.is_muted,
      notify_mode: (membership?.notify_mode === 'mentions' ? 'mentions' : 'all') as
        | 'all'
        | 'mentions',
      joined: !!membership,
      archived: archived.has(room),
      last_message: lastMessages.get(room) ?? null,
      outside: outsideInfo.get(room)?.outside ?? null
    }
  })
  // Busiest first, but a room that has never been used still ranks above
  // nothing — an empty channel you just joined must not vanish.
  out.sort((a, b) => {
    const at = a.last_message ? new Date(a.last_message.date_created).getTime() : 0
    const bt = b.last_message ? new Date(b.last_message.date_created).getTime() : 0
    return bt - at
  })
  return out
}

/**
 * Partner chat: the outside-room facts of each room in `rooms` that is one (organisation,
 * kind, read-only for this person) and, for an outside DM, the other person's name as the
 * label. A lookup that fails leaves the room out of the map (the caller lists it as a plain
 * channel only when it is not outside-shaped).
 */
async function outsideSummaries(
  userId: string,
  rooms: string[]
): Promise<Map<string, { outside: NonNullable<RoomSummary['outside']>; label: string | null }>> {
  const out = new Map<
    string,
    { outside: NonNullable<RoomSummary['outside']>; label: string | null }
  >()
  const shaped = rooms.filter((r) => OUTSIDE_ROOM_RE.test(r))
  if (shaped.length === 0) return out
  // One read for every outside room (review I-1); a failed read leaves them all out.
  const found = [
    ...(await outsideRoomsOf(shaped).catch(() => new Map<string, OutsideRoom>())).values()
  ]
  if (found.length === 0) return out
  const [{ partnerOrgNamesById }, { partnerNouns }, rules] = await Promise.all([
    import('./partner/org-labels.js'),
    import('./partner/nouns.js'),
    import('./chat-outside-rules.js')
  ])
  const names = await partnerOrgNamesById(found.map((o) => o.orgId))
  const nouns = await partnerNouns()
  const dms = found.filter((o) => o.kind === 'outside_dm').map((o) => o.room)
  const peerNames = new Map<string, string>()
  if (dms.length) {
    const rows = (await db('nivaro_chat_memberships as m')
      .join('nivaro_users as u', 'u.id', 'm.user')
      .whereIn('m.room', dms)
      .select('m.room', 'm.user', 'u.first_name', 'u.last_name')) as Array<Record<string, unknown>>
    for (const r of rows) {
      if (String(r.user).toUpperCase() === userId.toUpperCase()) continue
      const name = [r.first_name, r.last_name].filter(Boolean).join(' ').trim()
      if (name) peerNames.set(String(r.room), name)
    }
  }
  // Read-only for this viewer, every room at once: shared reads, a reach hook at most once per
  // organisation and a few at a time (review I-1).
  const states = await rules.outsideReadOnlyStates(found, userId)
  for (const o of found) {
    const ro = states.get(o.room) ?? { read_only: true, reason: 'no_reach' as const }
    out.set(o.room, {
      outside: {
        kind: o.kind,
        org_id: o.orgId,
        org_name: names.get(o.orgId) ?? '',
        noun: nouns.one,
        noun_plural: nouns.many,
        read_only: ro.read_only,
        read_only_reason: ro.reason
      },
      label: o.kind === 'outside_dm' ? (peerNames.get(o.room) ?? null) : null
    })
  }
  return out
}

/** One row per room — the newest message. Replaces "fetch 500 and group". */
async function lastMessagePerRoom(
  rooms: string[]
): Promise<Map<string, RoomSummary['last_message']>> {
  const out = new Map<string, RoomSummary['last_message']>()
  if (rooms.length === 0) return out
  for (const chunk of chunked(rooms)) {
    // Tombstones (deleted_at set) are skipped — a deleted message must not be
    // the sidebar preview, so the newest SURVIVING message represents the room.
    const rows = (await db('chat_messages as m')
      .whereIn('m.room', chunk)
      .whereNull('m.deleted_at')
      .whereRaw(
        'm.id = (SELECT MAX(m2.id) FROM chat_messages m2 WHERE m2.room = m.room AND m2.deleted_at IS NULL)'
      )
      .select(
        'm.id',
        'm.room',
        'm.message',
        'm.sender',
        'm.sender_name',
        'm.date_created'
      )) as Array<Record<string, unknown>>
    for (const r of rows) {
      out.set(String(r.room), {
        id: Number(r.id),
        message: String(r.message ?? ''),
        sender: r.sender ? String(r.sender) : null,
        sender_name: r.sender_name ? String(r.sender_name) : null,
        date_created: new Date(String(r.date_created)).toISOString()
      })
    }
  }
  return out
}

/** Unread counted in SQL against the watermark, not by scanning messages
 *  client-side — the old count was only ever right within the last 500. */
async function unreadPerRoom(userId: string, rooms: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (rooms.length === 0) return out
  for (const chunk of chunked(rooms)) {
    const rows = (await db('chat_messages as m')
      .leftJoin('nivaro_chat_memberships as w', (j) =>
        j.on('w.room', '=', 'm.room').andOn(db.raw('?? = ?', ['w.user', userId]))
      )
      .whereIn('m.room', chunk)
      // A deleted message is not something to catch up on — no unread credit.
      .whereNull('m.deleted_at')
      .andWhere((qb) =>
        qb
          .whereNull('m.sender')
          .orWhereRaw(`UPPER(${castText(db, 'm.sender', 36)}) <> ?`, [userId.toUpperCase()])
      )
      .andWhere((qb) =>
        qb.whereNull('w.last_read_at').orWhereRaw('m.date_created > w.last_read_at')
      )
      .groupBy('m.room')
      .select('m.room')
      .count({ n: 'm.id' })) as Array<{ room: string; n: number }>
    for (const r of rows) out.set(String(r.room), Number(r.n))
  }
  return out
}

/**
 * Peer display names for DM rooms. Resolved from the user table rather than
 * from the last message's sender_name, which is empty until the other person
 * has actually said something — a DM you opened first showed as "User 075372A3".
 */
async function dmPeerNames(userId: string, rooms: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const peers = new Map<string, string>()
  for (const room of rooms) {
    const parsed = parseRoom(room)
    if (parsed.kind !== 'dm') continue
    const peer = (parsed.participants ?? []).find((p) => p !== userId.toUpperCase())
    if (peer) peers.set(room, peer)
  }
  if (peers.size === 0) return out
  const rows = (await db('nivaro_users')
    .whereIn('id', [...new Set(peers.values())])
    .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
  const byId = new Map(
    rows.map((r) => [
      String(r.id).toUpperCase(),
      [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || String(r.email ?? '')
    ])
  )
  for (const [room, peer] of peers) {
    const name = byId.get(peer)
    if (name) out.set(room, name)
  }
  return out
}

/**
 * Unread messages per room that name this person: an explicit @mention
 * (stored ids, migration 370) or a room-wide @channel / @here.
 */
async function unreadMentionsPerRoom(
  userId: string,
  rooms: string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (rooms.length === 0) return out
  const hasMentions = await hasColumnCached('chat_messages', 'mentions')
  const me = userId.toUpperCase()
  for (const chunk of chunked(rooms)) {
    const rows = (await db('chat_messages as m')
      .leftJoin('nivaro_chat_memberships as w', (j) =>
        j.on('w.room', '=', 'm.room').andOn(db.raw('?? = ?', ['w.user', userId]))
      )
      .whereIn('m.room', chunk)
      .whereNull('m.deleted_at')
      .andWhere((qb) =>
        qb.whereNull('m.sender').orWhereRaw(`UPPER(${castText(db, 'm.sender', 36)}) <> ?`, [me])
      )
      .andWhere((qb) =>
        qb.whereNull('w.last_read_at').orWhereRaw('m.date_created > w.last_read_at')
      )
      .andWhere((qb) => {
        if (hasMentions) qb.where('m.mentions', likeOp(db), `%${me}%`)
        qb.orWhere('m.message', likeOp(db), '%@channel%').orWhere(
          'm.message',
          likeOp(db),
          '%@here%'
        )
      })
      .groupBy('m.room')
      .select('m.room')
      .count({ n: 'm.id' })
      .catch(() => [])) as Array<{ room: string; n: number }>
    for (const r of rows) out.set(String(r.room), Number(r.n))
  }
  return out
}

const columnMemo = registerAppKeyed(new Map<string, { at: number; v: boolean }>())
async function hasColumnCached(table: string, col: string): Promise<boolean> {
  const k = `${currentTenantKey()}|${table}.${col}`
  const hit = columnMemo.get(k)
  if (hit && (hit.v || Date.now() - hit.at < 60_000)) return hit.v
  const { hasColumn } = await import('../lib/column-probe.js')
  const v = await hasColumn(table, col).catch(() => false)
  columnMemo.set(k, { at: Date.now(), v })
  return v
}

/**
 * Default channels per role (#960): a person joins every channel whose
 * default roles include theirs — once. The auto-join is recorded, so leaving
 * a default channel sticks; being moved into a new role joins that role's.
 *
 * When it runs (services/chat-default-joins.ts): when a person is given a
 * role (new account, role change, reactivation), when an admin saves a
 * channel's default roles (everyone active in them), and on a signed-in
 * person's request and from the room list — those two memoised per person
 * and role for ten minutes.
 */
export async function autoJoinDefaultChannels(
  user: User,
  opts: { force?: boolean } = {}
): Promise<void> {
  if (!user.role) return
  if (!opts.force) {
    if (!autoJoinDue(user.id, user.role)) return
    markAutoJoinChecked(user.id, user.role)
  }
  if (!(await hasColumnCached('nivaro_chat_channels', 'default_roles'))) return
  const role = String(user.role).toUpperCase()
  const byRole = await defaultRoomsByRole([role])
  for (const target of byRole.get(role) ?? []) {
    await joinRoomByDefault(target, [String(user.id)])
  }
}

type UserRoleRow = {
  id: string
  role: string | null
  status: string | null
  account_kind?: string | null
}

/**
 * Join these people to their role's default channels now (a role was just
 * given to them). Only active, human accounts with a role; the memo is
 * bypassed here and set afterwards. Set-based: one read per room per chunk.
 */
export async function joinDefaultChannelsForUsers(
  userIds: string[]
): Promise<{ people: number; joined: number }> {
  const none = { people: 0, joined: 0 }
  const ids = [...new Set(userIds.map((u) => String(u)).filter(Boolean))]
  if (ids.length === 0) return none
  if (!(await hasColumnCached('nivaro_chat_channels', 'default_roles'))) return none
  const cols = (await hasColumnCached('nivaro_users', 'account_kind'))
    ? ['id', 'role', 'status', 'account_kind']
    : ['id', 'role', 'status']
  const rows = await selectInChunks<UserRoleRow>(
    ids,
    1000,
    (chunk) =>
      whereInList(db('nivaro_users'), 'id', chunk).select(cols) as unknown as Promise<UserRoleRow[]>
  )
  const byRolePeople = new Map<string, string[]>()
  for (const r of rows) {
    // Suspended, inactive and machine accounts (bot, integration, service) never join.
    if (!r.role || r.status !== 'active' || r.account_kind) continue
    const role = String(r.role).toUpperCase()
    const list = byRolePeople.get(role) ?? []
    list.push(String(r.id))
    byRolePeople.set(role, list)
  }
  if (byRolePeople.size === 0) return none
  const rooms = await defaultRoomsByRole([...byRolePeople.keys()])
  let people = 0
  let joined = 0
  for (const [role, members] of byRolePeople) {
    people += members.length
    for (const target of rooms.get(role) ?? []) joined += await joinRoomByDefault(target, members)
    for (const id of members) markAutoJoinChecked(id, role)
  }
  return { people, joined }
}

/**
 * A channel's (or General's) default roles were saved: everyone active in
 * those roles joins their role's default channels. Leaving still sticks.
 */
export async function backfillDefaultRoles(
  roleIds: string[]
): Promise<{ people: number; joined: number }> {
  const roles = [...new Set(roleIds.map((r) => String(r).toUpperCase()).filter(Boolean))]
  if (roles.length === 0) return { people: 0, joined: 0 }
  const ids = (await db('nivaro_users')
    .whereIn('role', roles.slice(0, 50))
    .where('status', 'active')
    .pluck('id')) as string[]
  return joinDefaultChannelsForUsers(ids.map(String))
}

interface DefaultRoom {
  room: string
  /** The channel key for the history row; null for General, which keeps none. */
  key: string | null
}

/** Per role (upper-cased), the default rooms that role joins (archived and group DMs never). */
async function defaultRoomsByRole(roles: string[]): Promise<Map<string, DefaultRoom[]>> {
  const out = new Map<string, DefaultRoom[]>()
  const wanted = new Set(roles.map((r) => String(r).toUpperCase()))
  const general = await generalChannel()
  for (const c of [general, ...(await channels()).values()]) {
    if (c.is_archived || c.is_direct) continue
    const isGeneral = c === general
    for (const role of c.default_roles ?? []) {
      if (!wanted.has(role)) continue
      const list = out.get(role) ?? []
      if (list.some((t) => t.room === (isGeneral ? GLOBAL_ROOM : `ch:${c.key}`))) continue
      list.push({ room: isGeneral ? GLOBAL_ROOM : `ch:${c.key}`, key: isGeneral ? null : c.key })
      out.set(role, list)
    }
  }
  return out
}

/**
 * Join these people to one default room: record the auto-join first (a later
 * leave then sticks, and a join the ops-room guard refused is not retried),
 * then add the membership for each person not already in the room whom the
 * guard admits. Returns how many people were added.
 */
async function joinRoomByDefault(target: DefaultRoom, userIds: string[]): Promise<number> {
  const { room } = target
  const up = (v: unknown) => String(v).toUpperCase()
  let joined = 0
  for (const chunk of chunked(userIds, 400)) {
    const doneRows = (await whereInList(
      db('nivaro_chat_auto_joins').where('room', room),
      'user',
      chunk
    ).pluck('user')) as string[]
    const done = new Set(doneRows.map(up))
    const fresh = chunk.filter((id) => !done.has(up(id)))
    if (fresh.length === 0) continue
    const recorded = (
      await insertEach(
        'nivaro_chat_auto_joins',
        fresh.map((user) => ({ user, room, joined_at: new Date() }))
      )
    ).map((r) => r.user)
    if (recorded.length === 0) continue
    const memberRows = (await whereInList(
      db('nivaro_chat_memberships').where('room', room),
      'user',
      recorded
    ).pluck('user')) as string[]
    const members = new Set(memberRows.map(up))
    const candidates = recorded.filter((id) => !members.has(up(id)))
    // A channel holding the assistant's ops posts only gains administrators (#1967).
    const { nonAdminsFor } = await import('./ops-room-guard.js')
    const refused = new Set((await nonAdminsFor(room, candidates)).map(up))
    const joining = candidates.filter((id) => !refused.has(up(id)))
    if (joining.length === 0) continue
    const now = new Date()
    const added = await insertEach(
      'nivaro_chat_memberships',
      joining.map((user) => ({ user, room, joined_at: now, last_read_at: now }))
    )
    joined += added.length
    // History (#2784): a default-role join has no human actor.
    if (target.key && added.length) {
      const { logActivity } = await import('./activity.js')
      for (const a of added) {
        await Promise.resolve(
          logActivity({
            action: 'chat-channel-member-add',
            user: null,
            collection: 'nivaro_chat_channels',
            item: target.key,
            comment: `${a.user} joined #${target.key} by default role`
          })
        ).catch(() => {})
      }
    }
  }
  return joined
}

/**
 * Insert rows in one statement; when that fails (a concurrent request wrote
 * one of them — auto-joins are unique per person and room), row by row.
 * Returns the rows that went in.
 */
async function insertEach<T extends Record<string, unknown>>(
  table: string,
  rows: T[]
): Promise<T[]> {
  if (rows.length === 0) return []
  try {
    await db(table).insert(rows)
    return rows
  } catch {
    const ok: T[] = []
    for (const r of rows) {
      try {
        await db(table).insert(r)
        ok.push(r)
      } catch {
        // already there
      }
    }
    return ok
  }
}

/** MSSQL caps bound parameters at ~2100. */
function* chunked<T>(items: T[], size = 500): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size)
}

// ── Channel directory ───────────────────────────────────────────────────────

export interface DirectoryChannel extends ChatChannel {
  /** The room key a client joins/opens — `ch:<key>`, or `global` for General. */
  room: string
  joined: boolean
  members: number
}

/**
 * Channels the user could join. Private ones appear only to members, so the
 * directory never advertises a room's existence to someone who cannot enter.
 */
export async function listDirectory(user: User, search?: string): Promise<DirectoryChannel[]> {
  // Group DMs are conversations, not channels — the directory never lists
  // them (members see them in the sidebar via their membership rows).
  // General rides the directory as id 0 (never a nivaro_chat_channels row).
  const generalBase = await generalChannel()
  const general: ChatChannel = {
    ...generalBase,
    topic: generalBase.topic ?? 'Everyone — join to see it in your sidebar'
  }
  const all = [
    general,
    ...[...(await channels()).values()].filter((c) => !c.is_archived && !c.is_direct)
  ]
  const roomOf = (c: ChatChannel) => (c === general ? GLOBAL_ROOM : `ch:${c.key}`)
  const mine = new Set(
    (await db('nivaro_chat_memberships').where('user', user.id).pluck('room')) as string[]
  )
  const term = search?.trim().toLowerCase()
  const visible = all.filter((c) => {
    if (c.visibility === 'open') return true
    // Same rule as canSeeRoom: membership admits you regardless of kind.
    if (mine.has(roomOf(c))) return true
    if (c.visibility === 'role') return !!user.role && String(c.role ?? '') === String(user.role)
    return false
  })
  const filtered = term
    ? visible.filter(
        (c) =>
          c.name.toLowerCase().includes(term) ||
          c.key.toLowerCase().includes(term) ||
          (c.topic ?? '').toLowerCase().includes(term)
      )
    : visible

  const counts = new Map<string, number>()
  if (filtered.length > 0) {
    const rows = (await db('nivaro_chat_memberships')
      .whereIn('room', filtered.map(roomOf))
      .groupBy('room')
      .select('room')
      .count({ n: 'id' })) as Array<{ room: string; n: number }>
    for (const r of rows) counts.set(String(r.room), Number(r.n))
  }

  return filtered
    .map((c) => ({
      ...c,
      room: roomOf(c),
      joined: mine.has(roomOf(c)),
      members: counts.get(roomOf(c)) ?? 0
    }))
    .sort((a, b) => {
      // General leads; the rest alphabetical.
      if (a.room === GLOBAL_ROOM) return -1
      if (b.room === GLOBAL_ROOM) return 1
      return a.name.localeCompare(b.name)
    })
}
