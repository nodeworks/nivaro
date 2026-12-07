import type { NivaroClient } from '@nivaro/sdk'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useNivaroClient } from '../../context'
import { del, get, patch as patch2, post } from '../../lib/commands'
import { isDndActive } from '../../lib/dnd'
import { playNotificationSound } from '../../lib/notification-sound'
import { useOptionalRealtime } from '../../lib/realtime'
import { useTabAttention } from '../../lib/tab-attention'
import { announceLocalPrefs } from '../../lib/user-sync'
import { dismissChatCard, showChatMessageCard } from './ChatMessageToast'
import { bindChatOutbox, enqueueChatOutbox } from './chat-outbox'
import { applyTypingEvent, TYPING_REPEAT_MS, type TypingPeer, typingSentence } from './chat-typing'
import { holdNotification, huddleHolds } from './huddle/huddle-hold'

/**
 * Nivaro chat — data layer.
 *
 * Messages, rooms and watermarks go through /api/chat, NOT plain /items: room
 * visibility (your DMs, the channels you belong to, entity rooms for records
 * you can read) cannot be expressed as a table-level policy, and the items API
 * now refuses these collections outright. Presence/typing stay on /items,
 * which is per-user by nature. Live delivery comes from a host-provided
 * realtime adapter, with polling fallbacks baked into every query.
 *
 * Ported from the original host implementation with its semantics preserved:
 * - DM room keys are 'dm:<A>:<B>' with UPPERCASED sorted uuids (MSSQL returns
 *   uuids uppercased — a casing mismatch forks a second room).
 * - Read watermarks are serialized per room (markInFlight) because the reads
 *   table has UNIQUE(user, room) and the room view marks on entry AND on each
 *   new message — concurrent select-then-insert would 500 on duplicate key.
 * - Mentions store '@[Display Name]' with no id; notifications fire only for
 *   users picked from the autocomplete.
 */

export interface ChatReaction {
  emoji: string
  user: string
  user_name: string | null
}

/** A poll posted into a room (#2337); counts are server-side, anonymous polls carry no voters. */
export interface ChatPoll {
  id: number
  message_id: number
  question: string
  multiple: boolean
  anonymous: boolean
  closes_at: string | null
  closed_at: string | null
  closed: boolean
  options: Array<{
    index: number
    label: string
    count: number
    voters?: Array<{ id: string; name: string | null }>
  }>
  mine: number[]
  total_voters: number
  can_close: boolean
}

export interface ChatMessage {
  id: number
  sender: string
  sender_name: string | null
  room: string
  message: string
  date_created: string
  edited_at?: string | null
  deleted_at?: string | null
  attachments?: string[]
  reactions?: ChatReaction[]
  /** The admin who was masquerading as the sender when it was sent. */
  masquerade_admin_name?: string | null
  /** The connected app (an AI assistant over MCP) that posted it for the sender (#2492). */
  via_app?: string | null
  /** Thread reply (#927): the root it answers. Null on the timeline. */
  parent_id?: number | null
  /** Quoted message (#928). */
  quote_id?: number | null
  quote?: {
    id: number
    sender_name: string | null
    message: string
    deleted: boolean
    has_attachments: boolean
  } | null
  /** Replies under this message (roots only). */
  thread?: {
    count: number
    last_reply_at: string | null
    people: Array<{ id: string; name: string | null }>
  } | null
  urgent?: boolean
  /** A platform line (record activity, flows) rather than a person. */
  is_system?: boolean
  /** The sender removed the link preview. */
  no_preview?: boolean
  client_id?: string | null
  mentions?: string[]
  /** Times written in the message, as stored instants (#962). */
  time_refs?: Array<{ text: string; at: string }>
  poll?: ChatPoll | null
}

/** Where a room view opens: the newest messages, or around a message / day. */
export type ChatAnchor = { around: number } | { date: string } | null

/** The reaction palette — mirrored server-side; anything else is rejected. */
export const REACTION_EMOJI = ['👍', '✅', '👀', '🎉', '❤️', '😂'] as const

/** Partner chat: the outside organisation a person or room belongs to ("Vendor · Acme"). */
export interface PartnerMark {
  org_id: string
  org_name: string
  /** What the workspace calls its people ("Vendor"; default "Partner"). */
  noun: string
  /** Its plural ("vendors"; default "partners"); absent from older servers. */
  noun_plural?: string
}

/** Partner chat: a room shared with one outside organisation (server RoomSummary.outside). */
export interface OutsideRoomInfo extends PartnerMark {
  kind: 'outside_dm' | 'outside_group' | 'outside_team' | 'org_team'
  /** This person may read but not send now. */
  read_only: boolean
  /** Why (server words the note from the viewer's side): the organisation is turned off, the
   *  other person of a DM no longer has access, or the viewer no longer reaches it. */
  read_only_reason?: 'org_off' | 'peer_off' | 'no_reach' | null
}

export interface ChatOnlineUser {
  user_id: string
  display_name: string | null
  /** A person of an outside organisation (partner chat); null / absent for staff. */
  partner?: PartnerMark | null
  role_name?: string | null
  current_path?: string | null
  /** Reported by the client: a tab left open is not the same as being here. */
  is_idle?: boolean
  last_active?: string | null
}

export interface ChatConfig {
  collections: { messages: string; reads: string; presence: string }
  globalRoom: string
  globalLabel: string
  /** Entity-id pattern rendered as record links (RegExp source, global flags applied). */
  entityPattern: string
  /** URL for an entity token (null = plain text). */
  entityUrl: (token: string) => string | null
  /** Label for a non-global, non-dm room key (null = uppercased key). */
  roomLabel?: (room: string) => string | null
  /** Host route for a resolved record (entity rooms' "Open record" action) —
   *  admin passes /collections/:c/:id, a portal its own record route. Absent = the
   *  admin shape; return null = hide the action. */
  recordUrl?: (collection: string, id: string | number) => string | null
  /** Host route for a session replay (the online list's admin-only "watch
   *  session" action). Absent = admin's /session-replays shape; return null =
   *  hide the action, which is what a host without a replay page wants. */
  sessionUrl?: (recordingId: string, userId: string) => string | null
  /** Live updates: subscribe to a collection's change feed; return unsubscribe.
   *  Still used for presence/typing, which remain plain /items collections. */
  realtime?: (collection: string, cb: () => void) => () => void
  /**
   * Live chat delivery: join the given rooms' socket rooms and call back on a
   * `chat:message` event. Replaces invalidating on every chat_messages write
   * anywhere — at channel scale that fan-out is a broadcast storm, and the
   * server only emits to `chat:<room>` now. Without it the queries still poll.
   */
  subscribeRooms?: (rooms: string[], cb: (msg: ChatMessage) => void) => () => void
  me: { id: string; name: string } | null
  /** Online users (presence) — drives the Online tab + mention autocomplete. */
  onlineUsers: ChatOnlineUser[]
  /** @deprecated Unused since 2026-11-17 (realtime gaps P2): chat typing rides the realtime
   *  adapter as `chat:typing`, never the presence row. Kept so hosts still compile. */
  setTypingRoom?: (userId: string, room: string | null) => void | Promise<void>
  navigate?: (url: string) => void
  sound: boolean
}

export const ChatConfigContext = createContext<ChatConfig | null>(null)

export function useChatConfig(): ChatConfig {
  const cfg = useContext(ChatConfigContext)
  if (!cfg) throw new Error('Chat components must be wrapped in <ChatProvider>')
  return cfg
}

/** General (the `global` room) presents as channel id 0 — its settings live on
 *  the instance, edited by admins through PATCH /chat/channels/0. */
export const GENERAL_CHANNEL_ID = 0

export const CHAT_DEFAULTS = {
  collections: { messages: 'chat_messages', reads: 'chat_last_read', presence: 'user_presence' },
  globalRoom: 'global',
  globalLabel: 'General',
  entityPattern: String.raw`\b([A-Za-z]{2,4}\d{2}(?:INV)?-\d+)\b`,
  sound: true
}

// ── Room keys ─────────────────────────────────────────────────────────────────

export function dmRoom(a: string, b: string): string {
  return `dm:${[a.toUpperCase(), b.toUpperCase()].sort().join(':')}`
}

export function dmPeer(room: string, self: string): string | null {
  if (!room.startsWith('dm:')) return null
  const rest = room.slice(3)
  const ids = [rest.slice(0, 36), rest.slice(37)]
  return ids.find((i) => i.toLowerCase() !== self.toLowerCase()) ?? null
}

// ── Sound (inline WebAudio chirp — no asset) ─────────────────────────────────

let audioCtx: AudioContext | null = null
let lastChirp = 0
export function playChirp() {
  if (typeof window === 'undefined') return
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const now = Date.now()
  if (now - lastChirp < 1500) return
  lastChirp = now
  try {
    audioCtx ??= new AudioContext()
    const ctx = audioCtx
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.setValueAtTime(880, ctx.currentTime)
    osc.frequency.exponentialRampToValueAtTime(1318.5, ctx.currentTime + 0.18)
    gain.gain.setValueAtTime(0.06, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.36)
  } catch {
    /* audio locked — fine */
  }
}

// ── Messages ─────────────────────────────────────────────────────────────────

/** Query heads whose key holds the room at index 1 (narrowed to the message's room). */
const ROOM_KEYED_HEADS = new Set([
  'nvr-chat',
  'nvr-chat-thread',
  'nvr-chat-peer-read',
  'nvr-chat-pins'
])
/** Burst window: one refetch for a burst, and a DM that arrives twice (its room and the
 *  person's own room) is one read (realtime fixes 2026-11-19). */
export const CHAT_REFETCH_DEBOUNCE_MS = 300

/**
 * The keys a burst of chat messages should re-read: room-keyed heads narrowed to the rooms the
 * burst named (every room when one message named none), the rest as given. Exported for tests.
 */
export function chatInvalidationKeys(keys: string[][], rooms: Set<string> | null): unknown[][] {
  const out: unknown[][] = []
  for (const k of keys) {
    if (rooms && k.length === 1 && ROOM_KEYED_HEADS.has(k[0]))
      for (const r of rooms) out.push([k[0], r])
    else out.push(k)
  }
  return out
}

/**
 * Invalidate on a chat message in any of `rooms`. Falls back to the generic
 * collection feed when the host has not wired per-room sockets, so an older
 * host keeps working (just noisier). A socket-wide listener hears every room this tab holds,
 * so a message naming another room is skipped when `rooms` is given; a burst is one refetch
 * of only the rooms it named.
 */
function useChatRealtime(keys: string[][], rooms?: string[]) {
  const cfg = useChatConfig()
  const qc = useQueryClient()
  const roomKey = (rooms ?? []).join('|')
  const keysJson = JSON.stringify(keys)
  const messages = cfg.collections.messages
  useEffect(() => {
    const want = roomKey ? new Set(roomKey.split('|')) : null
    const heads = JSON.parse(keysJson) as string[][]
    let timer: ReturnType<typeof setTimeout> | null = null
    let named: Set<string> | null = new Set()
    const seen = new Set<string | number>()
    const flush = () => {
      timer = null
      const burst = named
      named = new Set()
      seen.clear()
      for (const k of chatInvalidationKeys(heads, burst)) void qc.invalidateQueries({ queryKey: k })
    }
    const onMessage = (msg?: Partial<ChatMessage> | null) => {
      const room = typeof msg?.room === 'string' ? msg.room : null
      if (want && room && !want.has(room)) return
      if (msg?.id != null) {
        if (seen.has(msg.id)) return
        seen.add(msg.id)
      }
      if (room && named) named.add(room)
      else named = null // a message that names no room: re-read every room
      if (!timer) timer = setTimeout(flush, CHAT_REFETCH_DEBOUNCE_MS)
    }
    const off = cfg.subscribeRooms
      ? cfg.subscribeRooms(want ? [...want] : [], onMessage)
      : cfg.realtime
        ? cfg.realtime(messages, () => onMessage(null))
        : undefined
    return () => {
      off?.()
      if (timer) clearTimeout(timer)
    }
  }, [cfg.subscribeRooms, cfg.realtime, messages, roomKey, keysJson, qc])
}

export interface MessagesPage {
  data: ChatMessage[]
  meta?: { has_older: boolean; has_newer: boolean; anchor: number | null }
}

/**
 * A room's timeline (thread replies excluded). Opens on the newest messages,
 * or around a message / a day when `anchor` is given (#976, #977); older and
 * newer history loads on demand.
 */
export function useChatMessages(room: string | null, anchor: ChatAnchor = null) {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const anchorKey = anchor
    ? 'around' in anchor
      ? `around:${anchor.around}`
      : `date:${anchor.date}`
    : 'latest'
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat', room, anchorKey],
    queryFn: async () => {
      const params: Record<string, unknown> = { room, limit: anchor ? 80 : 80 }
      if (anchor && 'around' in anchor) params.around = anchor.around
      if (anchor && 'date' in anchor) params.date = anchor.date
      const res = (await client.request(
        get<MessagesPage>('/chat/messages', params)
      )) as MessagesPage
      return res
    },
    enabled: !!room,
    staleTime: 5_000,
    refetchInterval: cfg.realtime || cfg.subscribeRooms ? undefined : 10_000
  })
  useChatRealtime([['nvr-chat'], ['nvr-chat-rooms'], ['nvr-chat-thread']], room ? [room] : [])

  // Older pages loaded by scrolling up, kept per room + anchor.
  const [older, setOlder] = useState<ChatMessage[]>([])
  const [hasOlder, setHasOlder] = useState<boolean | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  useEffect(() => {
    setOlder([])
    setHasOlder(null)
  }, [room, anchorKey])
  const base = data?.data ?? []
  const messages = useMemo(() => {
    if (older.length === 0) return base
    const seen = new Set(base.map((m) => m.id))
    return [...older.filter((m) => !seen.has(m.id)), ...base]
  }, [older, base])
  const loadOlder = useCallback(async () => {
    if (!room || loadingOlder) return
    const first = messages[0]
    if (!first) return
    setLoadingOlder(true)
    try {
      const res = (await client.request(
        get<MessagesPage>('/chat/messages', { room, limit: 60, before: first.id })
      )) as MessagesPage
      setOlder((prev) => [...(res.data ?? []), ...prev])
      setHasOlder(!!res.meta?.has_older)
    } finally {
      setLoadingOlder(false)
    }
  }, [room, messages, client, loadingOlder])
  return {
    messages,
    loading: isLoading,
    hasOlder: hasOlder ?? !!data?.meta?.has_older,
    hasNewer: !!data?.meta?.has_newer,
    anchorId: data?.meta?.anchor ?? null,
    loadOlder,
    loadingOlder
  }
}

/** One thread: the root and its replies, oldest first (#927). */
export function useChatThread(room: string | null, rootId: number | null) {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat-thread', room, rootId],
    queryFn: async () => {
      const res = (await client.request(
        get<MessagesPage>('/chat/messages', { room, thread: rootId, limit: 300 })
      )) as MessagesPage
      return res.data ?? []
    },
    enabled: !!room && !!rootId,
    staleTime: 5_000,
    refetchInterval: cfg.realtime || cfg.subscribeRooms ? undefined : 10_000
  })
  useChatRealtime([['nvr-chat-thread']], room ? [room] : [])
  const all = data ?? []
  return {
    root: all.find((m) => m.id === rootId) ?? null,
    replies: all.filter((m) => m.id !== rootId),
    loading: isLoading
  }
}

export interface SendInput {
  text: string
  mentions?: string[]
  attachments?: string[]
  parentId?: number | null
  quoteId?: number | null
  urgent?: boolean
}

/**
 * Send through the outbox (#983, #984): the message shows at once as
 * "Sending…", a network failure keeps it queued and retries in order when the
 * connection is back, a refusal marks it failed with Retry. The client id rides
 * the request, so a retry of a send that actually landed is not posted twice.
 */
export function useSendChatMessage(room: string) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const cfg = useChatConfig()
  bindChatOutbox(client, qc, cfg.me?.id ?? null)
  const send = useCallback(
    (input: string | SendInput) => {
      const i: SendInput = typeof input === 'string' ? { text: input } : input
      enqueueChatOutbox({
        client_id: newClientId(),
        room,
        text: i.text,
        mentions: i.mentions ?? [],
        attachments: i.attachments ?? [],
        parent_id: i.parentId ?? null,
        quote_id: i.quoteId ?? null,
        urgent: !!i.urgent,
        created_at: new Date().toISOString(),
        sender: cfg.me?.id ?? '',
        sender_name: cfg.me?.name ?? null
      })
    },
    [room, cfg.me?.id, cfg.me?.name]
  )
  return { mutate: send, isPending: false }
}

// ── Outbox (#983, #984, #2782) — chat-outbox.ts ─────────────────────────────

export {
  discardOutbox,
  editOutbox,
  holdOutbox,
  nudgeChatOutbox,
  type OutboxItem,
  retryOutbox,
  useOutbox
} from './chat-outbox'

function newClientId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return c?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

// ── Rooms + unread ───────────────────────────────────────────────────────────

export interface RoomInfo {
  room: string
  label: string
  kind: 'global' | 'dm' | 'channel' | 'entity'
  lastMessage: ChatMessage | null
  unread: number
  muted: boolean
  notify_mode: 'all' | 'mentions'
  joined: boolean
  channel: ChannelMeta | null
  /** Put away by this person — lives in the Archived tab, never alerts. */
  archived?: boolean
  /** Pinned to the top of this person's list (#957). */
  starred?: boolean
  /** Unread messages that name this person. */
  mentions?: number
  welcome_seen_at?: string | null
  /** Shared with an outside organisation (partner chat); null for every internal room. */
  outside?: OutsideRoomInfo | null
}

export interface ChannelMeta {
  id: number
  visibility: 'open' | 'role' | 'private'
  role: string | null
  topic: string | null
  created_by: string | null
  is_direct?: boolean
  /** One of the fixed channel icons (ChannelLook.tsx); null = plain "#". */
  icon?: string | null
  /** #rrggbb from the fixed palette; null = neutral tile. */
  color?: string | null
  announce?: boolean
  description?: string | null
  links?: Array<{ label: string; url: string }>
  welcome_note?: string | null
  default_roles?: string[]
  /** Who may use @channel / @here (#2483); null = the owner and admins. */
  mention_policy?: 'owner' | 'members' | 'admins' | null
  /** Set while the owner has an unanswered idle-archive suggestion (#2485). */
  archive_suggested_at?: string | null
}

interface ServerRoom {
  room: string
  kind: RoomInfo['kind'] | 'unknown'
  label: string | null
  unread: number
  muted: boolean
  notify_mode?: 'all' | 'mentions'
  joined: boolean
  archived?: boolean
  starred?: boolean
  mentions?: number
  welcome_seen_at?: string | null
  channel: ChannelMeta | null
  last_message: ChatMessage | null
  outside?: OutsideRoomInfo | null
}

function toRoomInfos(data: ServerRoom[], meId: string | undefined, cfg: ChatConfig): RoomInfo[] {
  const myId = meId?.toLowerCase() ?? ''
  const out = data.map((r) => {
    const kind: RoomInfo['kind'] = r.kind === 'unknown' ? 'entity' : r.kind
    const label =
      kind === 'global'
        ? // The server names General only when an admin renamed it.
          (r.label ?? cfg.globalLabel)
        : kind === 'dm'
          ? // The server resolves the peer's name from the user table; the
            // message sender is only a fallback for hosts that don't send one.
            (r.label ??
            (r.last_message?.sender?.toLowerCase() !== myId
              ? (r.last_message?.sender_name ?? null)
              : null) ??
            `User ${dmPeer(r.room, myId)?.slice(0, 8) ?? ''}`)
          : (r.label ?? cfg.roomLabel?.(r.room) ?? r.room.toUpperCase())
    return {
      room: r.room,
      label,
      kind,
      lastMessage: r.last_message,
      unread: r.unread,
      muted: r.muted,
      notify_mode: r.notify_mode ?? 'all',
      joined: r.joined,
      channel: r.channel ?? null,
      archived: !!r.archived,
      starred: !!r.starred,
      mentions: r.mentions ?? 0,
      welcome_seen_at: r.welcome_seen_at ?? null,
      outside: r.outside ?? null
    }
  })
  // General is opt-in (joined from the directory) — no synthetic row when
  // the server left it out.
  return out.sort((a, b) => {
    if (a.kind === 'global') return -1
    if (b.kind === 'global') return 1
    const ta = a.lastMessage ? new Date(a.lastMessage.date_created).getTime() : 0
    const tb = b.lastMessage ? new Date(b.lastMessage.date_created).getTime() : 0
    return tb - ta
  })
}

/**
 * The sidebar. The server decides WHICH rooms (visibility) and computes unread
 * in SQL against the watermark; the client only labels them. The old version
 * pulled the last 500 messages globally and grouped them here, which both
 * leaked other people's rooms and silently dropped quiet ones once a busy room
 * filled the window.
 */
export function useChatRooms() {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const me = cfg.me
  const query = useQuery({
    queryKey: ['nvr-chat-rooms', me?.id],
    queryFn: async () => {
      const res = (await client.request(get<{ data: ServerRoom[] }>('/chat/rooms'))) as {
        data: ServerRoom[]
      }
      return res.data ?? []
    },
    enabled: !!me,
    refetchInterval: 45_000,
    staleTime: 10_000
  })
  useChatRoomsLive(query.data, me?.id)

  const rooms: RoomInfo[] = useMemo(
    () => toRoomInfos(query.data ?? [], me?.id, cfg),
    [query.data, me?.id, cfg]
  )

  // Muted rooms still show their count in the row, but they must not drive the
  // badge or the chirp. With "Conversations and mentions" (#966) channel
  // chatter drops out of the badge: only DMs, group DMs and mentions count.
  const badgeMode = useMyPreferences().chat_badge_mode
  const totalUnread = rooms.reduce((s, r) => {
    if (r.muted) return s
    if (badgeMode === 'conversations') {
      const convo = r.kind === 'dm' || (r.kind === 'channel' && !!r.channel?.is_direct)
      return s + (convo ? r.unread : (r.mentions ?? 0))
    }
    return s + r.unread
  }, 0)
  return { rooms, totalUnread, loading: query.isLoading }
}

/** At most this many channels the rooms list listens to (realtime fixes 2026-11-19). */
export const CHAT_LIST_LISTEN_MAX = 40

/** The channel rooms the list listens to: joined, not archived, General and channels. */
export function chatListListenRooms(data: ServerRoom[] | undefined): string[] {
  return (data ?? [])
    .filter((r) => r.joined && !r.archived && (r.kind === 'channel' || r.kind === 'global'))
    .slice(0, CHAT_LIST_LISTEN_MAX)
    .map((r) => r.room)
    .sort()
}

/** A new top-level message from someone else in a listed room: count it and show it as the
 *  room's latest, in place (no read). Returns the rows unchanged when it does not apply. */
export function patchRoomsForMessage(
  rows: ServerRoom[] | undefined,
  msg: Partial<ChatMessage>,
  meId: string | undefined
): ServerRoom[] | undefined {
  if (!rows || !msg.room || msg.parent_id) return rows
  if (meId && String(msg.sender ?? '').toLowerCase() === meId.toLowerCase()) return rows
  let hit = false
  const next = rows.map((r) => {
    if (r.room !== msg.room) return r
    hit = true
    return { ...r, unread: (r.unread ?? 0) + 1, last_message: msg as ChatMessage }
  })
  return hit ? next : rows
}

/**
 * The rooms list follows channels nobody has open (realtime fixes 2026-11-19): it listens to
 * the channels it lists (bounded) and counts a new message in place — no read per message, so
 * a busy channel costs every open tab nothing but the event. Anything else it hears (a DM via
 * the person's own room, a room it does not list) re-reads the list once per second at most;
 * the 45 s poll still corrects counts (mentions, threads, read elsewhere).
 */
/** Message ids already counted into a client's rooms list: several mounted lists (the dock and
 *  the Chat page) all hear the same message and must count it once. */
const countedMessages = new WeakMap<object, Set<string | number>>()

function useChatRoomsLive(data: ServerRoom[] | undefined, meId: string | undefined) {
  const cfg = useChatConfig()
  const qc = useQueryClient()
  const listen = chatListListenRooms(data).join('|')
  useEffect(() => {
    const listed = new Set(listen ? listen.split('|') : [])
    let timer: ReturnType<typeof setTimeout> | null = null
    const reread = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        // Several mounted lists join one read instead of restarting it.
        void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] }, { cancelRefetch: false })
      }, 1000)
    }
    let seen = countedMessages.get(qc)
    if (!seen) {
      seen = new Set()
      countedMessages.set(qc, seen)
    }
    const counted = seen
    const onMessage = (msg?: Partial<ChatMessage> | null) => {
      if (msg?.room && listed.has(msg.room)) {
        if (msg.id != null) {
          if (counted.has(msg.id)) return
          if (counted.size > 500) counted.clear()
          counted.add(msg.id)
        }
        qc.setQueryData<ServerRoom[]>(['nvr-chat-rooms', meId], (rows) =>
          patchRoomsForMessage(rows, msg, meId)
        )
        return
      }
      reread()
    }
    const off = cfg.subscribeRooms
      ? cfg.subscribeRooms([...listed], onMessage)
      : cfg.realtime
        ? cfg.realtime(cfg.collections.messages, () => reread())
        : undefined
    return () => {
      off?.()
      if (timer) clearTimeout(timer)
    }
  }, [cfg.subscribeRooms, cfg.realtime, cfg.collections.messages, listen, meId, qc])
}

/** Rooms this person archived — the Archived tab. Fetched only while shown. */
export function useArchivedRooms(enabled: boolean) {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const me = cfg.me
  const query = useQuery({
    queryKey: ['nvr-chat-rooms', me?.id, 'archived'],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: ServerRoom[] }>('/chat/rooms', { archived: '1' })
      )) as { data: ServerRoom[] }
      return res.data ?? []
    },
    enabled: !!me && enabled,
    staleTime: 10_000
  })
  const rooms = useMemo(() => toRoomInfos(query.data ?? [], me?.id, cfg), [query.data, me?.id, cfg])
  return { rooms, loading: query.isLoading }
}

// ── Channel directory + membership ───────────────────────────────────────────

export interface DirectoryChannel {
  id: number
  key: string
  /** Room key to join/open — `ch:<key>`, or `global` for General. */
  room: string
  name: string
  topic: string | null
  visibility: 'open' | 'role' | 'private'
  role: string | null
  joined: boolean
  members: number
  icon?: string | null
  color?: string | null
}

/** Browsable channels — what keeps the sidebar to joined rooms only. */
export function useChannelDirectory(search: string) {
  const client = useNivaroClient()
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat-directory', search],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: DirectoryChannel[] }>('/chat/directory', search ? { search } : undefined)
      )) as { data: DirectoryChannel[] }
      return res.data ?? []
    },
    staleTime: 15_000
  })
  return { channels: data ?? [], loading: isLoading }
}

export function useRoomMembership() {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
    void qc.invalidateQueries({ queryKey: ['nvr-chat-directory'] })
  }
  const join = useMutation({
    mutationFn: (room: string) =>
      client.request(post(`/chat/rooms/${encodeURIComponent(room)}/join`)),
    onSuccess: refresh
  })
  const leave = useMutation({
    mutationFn: (room: string) =>
      client.request(del(`/chat/rooms/${encodeURIComponent(room)}/join`)),
    onSuccess: refresh
  })
  const setMuted = useMutation({
    mutationFn: ({ room, muted }: { room: string; muted: boolean }) =>
      client.request(patch2(`/chat/rooms/${encodeURIComponent(room)}`, { muted })),
    onSuccess: refresh
  })
  const setNotifyMode = useMutation({
    mutationFn: ({ room, mode }: { room: string; mode: 'all' | 'mentions' }) =>
      client.request(
        patch2(`/chat/rooms/${encodeURIComponent(room)}`, {
          notify_mode: mode === 'mentions' ? 'mentions' : null
        })
      ),
    onSuccess: refresh
  })
  const setArchived = useMutation({
    mutationFn: ({ room, archived }: { room: string; archived: boolean }) =>
      client.request(patch2(`/chat/rooms/${encodeURIComponent(room)}`, { archived })),
    onSuccess: refresh
  })
  const setStarred = useMutation({
    mutationFn: ({ room, starred }: { room: string; starred: boolean }) =>
      client.request(patch2(`/chat/rooms/${encodeURIComponent(room)}`, { starred })),
    onSuccess: refresh
  })
  const dismissWelcome = useMutation({
    mutationFn: (room: string) =>
      client.request(patch2(`/chat/rooms/${encodeURIComponent(room)}`, { welcome_seen: true })),
    onSuccess: refresh
  })
  return { join, leave, setMuted, setNotifyMode, setArchived, setStarred, dismissWelcome }
}

export interface ChannelMember {
  user: string
  first_name: string | null
  last_name: string | null
  email: string | null
  joined_at: string
}

/** Members of a channel — the owner-facing list for private channels. */
export function useChannelMembers(channelId: number | null) {
  const client = useNivaroClient()
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat-members', channelId],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: ChannelMember[] }>(`/chat/channels/${channelId}/members`)
      )) as { data: ChannelMember[] }
      return res.data ?? []
    },
    enabled: channelId != null,
    staleTime: 10_000
  })
  return { members: data ?? [], loading: isLoading }
}

export const MEMBER_PAGE_SIZE = 50

export interface PagedMember {
  id: string
  name: string
  title: string | null
  online: boolean
  first_name?: string | null
  last_name?: string | null
  email?: string | null
}

interface PagedMembersResponse {
  data: Array<Record<string, unknown>>
  total?: number
  has_more?: boolean
}

/** Debounce so a member search does not fire per keystroke (#3082). */
export function useDebouncedMemberQuery<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** Normalises both paged member endpoints (channel members + room members) to one row shape. */
export function toPagedMember(r: Record<string, unknown>): PagedMember {
  const id = String(r.id ?? r.user ?? '')
  const first = (r.first_name as string | null | undefined) ?? null
  const last = (r.last_name as string | null | undefined) ?? null
  const email = (r.email as string | null | undefined) ?? null
  return {
    id,
    name: String(r.name ?? ([first, last].filter(Boolean).join(' ') || email || id)),
    title: (r.title as string | null | undefined) ?? null,
    online: r.online === true,
    first_name: first,
    last_name: last,
    email
  }
}

/**
 * Pages a room's members from the server (online first, searchable, with a
 * true total) — for rooms with hundreds or thousands of people (#3082).
 * `path` is the endpoint without a query string; `q` should already be debounced.
 */
export function usePagedMembers(keyBase: string, path: string | null, q: string, enabled: boolean) {
  const client = useNivaroClient()
  const query = useInfiniteQuery({
    queryKey: ['nvr-chat-members-page', keyBase, path, q],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: String(MEMBER_PAGE_SIZE), offset: String(pageParam) })
      if (q.trim()) qs.set('q', q.trim())
      return (await client.request(
        get<PagedMembersResponse>(`${path}?${qs.toString()}`)
      )) as PagedMembersResponse
    },
    getNextPageParam: (last, all) =>
      last.has_more ? all.reduce((n, p) => n + (p.data?.length ?? 0), 0) : undefined,
    enabled: enabled && !!path,
    staleTime: 10_000
  })
  const members = (query.data?.pages ?? []).flatMap((p) => (p.data ?? []).map(toPagedMember))
  const total = query.data?.pages[0]?.total ?? members.length
  return {
    members,
    total,
    loading: query.isLoading,
    hasMore: !!query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage()
    }
  }
}

export function useChannelAdmin(channelId: number | null) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['nvr-chat-members', channelId] })
    void qc.invalidateQueries({ queryKey: ['nvr-chat-members-page'] })
    void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
    void qc.invalidateQueries({ queryKey: ['nvr-chat-directory'] })
  }
  const update = useMutation({
    mutationFn: (patch: {
      name?: string
      topic?: string | null
      visibility?: 'open' | 'role' | 'private'
      role?: string | null
      is_archived?: boolean
      icon?: string | null
      color?: string | null
      announce?: boolean
      description?: string | null
      links?: Array<{ label: string; url: string }>
      welcome_note?: string | null
      default_roles?: string[]
      mention_policy?: 'owner' | 'members' | 'admins' | null
    }) => client.request(patch2(`/chat/channels/${channelId}`, patch)),
    onSuccess: refresh
  })
  const addMember = useMutation({
    mutationFn: (userId: string) =>
      client.request(post(`/chat/channels/${channelId}/members`, { user_id: userId })),
    onSuccess: refresh
  })
  const removeMember = useMutation({
    mutationFn: (userId: string) =>
      client.request(del(`/chat/channels/${channelId}/members/${userId}`)),
    onSuccess: refresh
  })
  return { update, addMember, removeMember }
}

/** Id + name only — /api/roles is admin-gated, so the channel picker reads the
 *  chat route's own lightweight list. */
export function useChatRoles() {
  const client = useNivaroClient()
  const { data } = useQuery({
    queryKey: ['nvr-chat-roles'],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: Array<{ id: string; name: string }> }>('/chat/roles')
      )) as { data: Array<{ id: string; name: string }> }
      return res.data ?? []
    },
    staleTime: 5 * 60_000
  })
  return data ?? []
}

/** Directory of users to add to a private channel. */
export function useUserSearch(search: string, enabled: boolean) {
  const client = useNivaroClient()
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat-user-search', search],
    queryFn: async () => {
      const res = (await client.request(
        get<{
          data: Array<{
            id: string
            first_name: string | null
            last_name: string | null
            email: string | null
          }>
        }>('/users', { limit: 20, ...(search.trim() ? { search: search.trim() } : {}) })
      )) as {
        data: Array<{
          id: string
          first_name: string | null
          last_name: string | null
          email: string | null
        }>
      }
      return res.data ?? []
    },
    enabled,
    staleTime: 30_000
  })
  return { users: data ?? [], loading: isLoading }
}

export function useCreateChannel() {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      name: string
      key?: string
      topic?: string
      visibility?: 'open' | 'role' | 'private'
      role?: string | null
      icon?: string | null
      color?: string | null
    }) => client.request(post('/chat/channels', input)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
      void qc.invalidateQueries({ queryKey: ['nvr-chat-directory'] })
    }
  })
}

/**
 * Chirp and toast when unread grows (module-level watermarks — mount once).
 *
 * A sound alone says only "something happened": the person still has to open
 * the panel to learn what, which is the same work as not being told. Passing
 * the rooms lets the toast name the sender or channel, so it can be ignored on
 * sight when it does not matter.
 *
 * Per-room watermarks rather than a total, because two rooms each gaining one
 * message is indistinguishable from one gaining two if you only track the sum —
 * and the toast has to name a room. Muted rooms are excluded here exactly as
 * they are from the badge.
 */
let prevUnread = 0
const prevByRoom = new Map<string, number>()
/**
 * A room whose messages are addressed to ME: a DM, or a group DM (a private
 * channel rendered as a conversation). Channels and General never chirp or
 * toast per message — the bell counter is their only signal; @mentions there
 * arrive as notifications through notifyUser like everything else.
 */
function isConversation(r: RoomInfo): boolean {
  return r.kind === 'dm' || (r.kind === 'channel' && !!r.channel?.is_direct)
}

/**
 * Rooms a ChatRoomView is showing right now (refcounted — the dock and the
 * /chat page can both mount one). A message landing in a room the person is
 * already reading needs neither a toast nor a sound: they are looking at it,
 * and a toast there sits right on top of the composer.
 */
const openRooms = new Map<string, number>()

export function useOpenRoomRegistration(room: string | null | undefined) {
  useEffect(() => {
    if (!room) return
    openRooms.set(room, (openRooms.get(room) ?? 0) + 1)
    return () => {
      const n = (openRooms.get(room) ?? 1) - 1
      if (n <= 0) openRooms.delete(room)
      else openRooms.set(room, n)
    }
  }, [room])
}

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

function isReading(room: string): boolean {
  return openRooms.has(room) && pageVisible()
}

/**
 * The person's own sound preference — `preferences.notification_sound`
 * ('off' | 'subtle' | 'chime'), the same setting the notification bell plays.
 * Shares the profile card's query key and shape, so changing it there applies
 * to chat at once. Unset reads as off, which is what the profile shows.
 */
export function useNotificationSoundPreference(): string {
  const raw = useMyPreferences().notification_sound
  return typeof raw === 'string' ? raw : 'off'
}

/**
 * The signed-in person's own preferences (`/users/me`), on the same query key
 * and shape the profile page uses, so a change in either place shows in both.
 */
export function useMyPreferences(): Record<string, unknown> {
  const client = useNivaroClient()
  const { data } = useQuery({
    queryKey: ['nvr-profile-prefs'],
    queryFn: () =>
      client
        .request<{ data: { preferences?: Record<string, unknown> | null } }>(get('/users/me'))
        .then((r) => (r.data?.preferences ?? {}) as Record<string, unknown>),
    staleTime: 60_000
  })
  return data ?? {}
}

/** Write one or more preference keys; the cached copy updates at once. */
export function useSetMyPreferences() {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      client.request(patch2('/users/me/preferences', patch)),
    onMutate: (patch) => {
      const prev = qc.getQueryData<Record<string, unknown>>(['nvr-profile-prefs'])
      qc.setQueryData(['nvr-profile-prefs'], { ...(prev ?? {}), ...patch })
      return { prev }
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.prev) qc.setQueryData(['nvr-profile-prefs'], ctx.prev)
    },
    onSuccess: (_d, patch) => announceLocalPrefs(Object.keys(patch)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['nvr-profile-prefs'] })
      void qc.invalidateQueries({ queryKey: ['presence-online'] })
    }
  })
}

/**
 * Record the browser's time zone on the person's preferences once per tab
 * session (#2484): the fallback for the local-time hint in someone's DM header
 * when they never chose a profile zone. Written only when it differs.
 */
export function useRecordBrowserTimezone(): void {
  const prefs = useMyPreferences()
  const setPrefs = useSetMyPreferences()
  const loaded = Object.keys(prefs).length > 0
  // biome-ignore lint/correctness/useExhaustiveDependencies: write once per change of the stored value
  useEffect(() => {
    if (!loaded) return
    let zone = ''
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    } catch {
      return
    }
    if (!zone || prefs.browser_timezone === zone) return
    try {
      if (sessionStorage.getItem('nvr-browser-tz') === zone) return
      sessionStorage.setItem('nvr-browser-tz', zone)
    } catch {
      /* storage blocked — the equality check above still stops repeat writes */
    }
    setPrefs.mutate({ browser_timezone: zone })
  }, [loaded, prefs.browser_timezone])
}

export function useUnreadChirp(totalUnread: number, rooms?: RoomInfo[]) {
  const cfg = useChatConfig()
  const soundPref = useNotificationSoundPreference()
  // Do not disturb (#2114) holds the chirp and the toast; the unread counts still move.
  const prefs = useMyPreferences()
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const client = useNivaroClient()
  const qc = useQueryClient()
  // The card's Reply / Mark read run after this render, from a toast that lives
  // outside the provider tree: they read the client through a ref.
  const actionsRef = useRef({
    client,
    qc,
    me: cfg.me,
    markRead: (_room: string) => {}
  })
  actionsRef.current = {
    client,
    qc,
    me: cfg.me,
    markRead: (room: string) => {
      void client
        .request(post(`/chat/rooms/${encodeURIComponent(room)}/read`))
        .then(() => qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] }))
        .catch(() => {})
    }
  }
  // Unread conversations show in the tab title too — "(2) Nivaro" — for a
  // person working in another tab. Muted rooms do not count.
  useTabAttention(
    rooms
      ? rooms
          .filter((r) => isConversation(r) && !r.muted && !isReading(r.room))
          .reduce((n, r) => n + r.unread, 0)
      : 0
  )
  useEffect(() => {
    // Without rooms the hook only knows the total — keep the old behaviour.
    // Rooms the person is reading are left out of both the sound and the toast.
    const conversationUnread = rooms
      ? rooms
          .filter((r) => isConversation(r) && !isReading(r.room))
          .reduce((n, r) => n + r.unread, 0)
      : totalUnread
    const grew = conversationUnread > prevUnread
    // Do not disturb, or a huddle I am in (#2852): the sound and the toast wait.
    const inHuddle = huddleHolds(prefsRef.current)
    const held = isDndActive(prefsRef.current) || inHuddle
    if (cfg.sound && grew && !held) playNotificationSound(soundPref)
    if (cfg.sound && grew && inHuddle) holdNotification({ kind: 'chat', title: 'New message' })

    if (rooms) {
      // First pass seeds the watermarks; toasting then would announce every
      // unread that already existed when the app loaded.
      const seeded = prevByRoom.size > 0
      for (const r of rooms) {
        const before = prevByRoom.get(r.room) ?? 0
        if (
          seeded &&
          !held &&
          !r.muted &&
          isConversation(r) &&
          r.unread > before &&
          !isReading(r.room)
        ) {
          const last = r.lastMessage
          if (last) {
            const room = r.room
            // One card per conversation: the whole message, a reply box and
            // Open / Mark read (ChatMessageToast.tsx).
            showChatMessageCard(
              {
                room,
                label: r.label,
                kind: r.kind,
                mentioned: (r.mentions ?? 0) > 0
              },
              last,
              {
                reply: (text) => {
                  const ctx = actionsRef.current
                  bindChatOutbox(ctx.client, ctx.qc, ctx.me?.id ?? null)
                  enqueueChatOutbox({
                    client_id: newClientId(),
                    room,
                    text,
                    mentions: [],
                    attachments: [],
                    parent_id: null,
                    quote_id: null,
                    urgent: false,
                    created_at: new Date().toISOString(),
                    sender: ctx.me?.id ?? '',
                    sender_name: ctx.me?.name ?? null
                  })
                  ctx.markRead(room)
                },
                markRead: () => actionsRef.current.markRead(room),
                // Only when the host has somewhere to open it.
                ...(canOpenChatRoom() ? { open: () => openChatRoom(room, r.label) } : {})
              }
            )
          }
        }
        // Read here or anywhere: its card goes.
        if (r.unread === 0 || isReading(r.room)) dismissChatCard(r.room)
        prevByRoom.set(r.room, r.unread)
      }
    }

    prevUnread = conversationUnread
  }, [totalUnread, cfg.sound, rooms, soundPref])
}

// ── Read watermarks ──────────────────────────────────────────────────────────

/**
 * Mark read. The server upserts against UNIQUE(user, room), so the old
 * select-then-insert dance (and the per-room promise chain that stopped it
 * 500ing on duplicate key) is gone.
 */
export function useMarkRoomRead() {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (room: string) =>
      client.request(post(`/chat/rooms/${encodeURIComponent(room)}/read`)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
  })
}

// ── Entity-room record link ──────────────────────────────────────────────────

/** One registered entity-room type, as `GET /chat/room-types` lists it. */
export interface ChatRoomTypeRow {
  id?: number
  prefix: string
  collection: string
  match_field: string
  is_active: boolean
  label?: string | null
}

export const CHAT_ROOM_TYPES_KEY = ['nvr-chat-room-types'] as const

/**
 * THE room-type registry read — the ACTIVE types, one cache entry for every
 * reader (record links in text, the composer's # picker, room cards, the
 * record header's chat button). Readers that each wrote their own queryFn —
 * one under its own key — fetched the list twice per record page. Hosts
 * reading the registry themselves should use this too (efp-new's tab strip).
 */
export function chatRoomTypesQuery(client: Pick<NivaroClient, 'request'>) {
  return {
    queryKey: CHAT_ROOM_TYPES_KEY,
    queryFn: async (): Promise<ChatRoomTypeRow[]> => {
      const res = await client.request(get<{ data?: ChatRoomTypeRow[] }>('/chat/room-types'))
      return (res?.data ?? []).filter((t) => t.is_active)
    },
    staleTime: 5 * 60_000
  }
}

/**
 * Resolves an entity room ('<prefix>:<token>') to the record's URL, host-routed
 * via cfg.recordUrl. The room-type registry maps the prefix to a collection +
 * match field; when the match field isn't the PK the record is looked up by
 * it (readable by construction — room visibility already required record
 * read). Null for non-entity rooms, unregistered prefixes, or when the record
 * doesn't resolve.
 */
export function useEntityRoomLink(room: string | null): string | null {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const idx = room?.indexOf(':') ?? -1
  const prefix = room && idx > 0 ? room.slice(0, idx) : null
  const token = room && idx > 0 ? room.slice(idx + 1) : null
  const isEntity =
    !!room && !!prefix && !!token && room !== cfg.globalRoom && prefix !== 'dm' && prefix !== 'ch'

  const { data: types } = useQuery({ ...chatRoomTypesQuery(client), enabled: isEntity })
  const type = isEntity ? types?.find((t) => t.is_active && t.prefix === prefix) : undefined

  const { data: recordId } = useQuery({
    queryKey: ['nvr-chat-entity-record', type?.collection, type?.match_field, token],
    queryFn: async () => {
      if (type!.match_field === 'id') return token as string
      const res = (await client.request(
        get<{ data: Array<{ id: string | number }> }>(`/items/${type!.collection}`, {
          limit: 1,
          fields: 'id',
          filter: JSON.stringify({ [type!.match_field]: { _eq: token } })
        })
      )) as { data: Array<{ id: string | number }> }
      return res.data?.[0]?.id ?? null
    },
    enabled: !!type && !!token,
    staleTime: 5 * 60_000
  })

  if (!type || recordId == null) return null
  const build = cfg.recordUrl ?? ((c: string, id: string | number) => `/collections/${c}/${id}`)
  return build(type.collection, recordId)
}

// ── Message tokens (entities + mentions) ─────────────────────────────────────

const MENTION_RE = /@\[([^\]]+)\](?:\([^)]*\))?/g

export interface MessageToken {
  text: string
  entity?: string
  mention?: string
}

export function splitMessageTokens(text: string, entityPattern: string): MessageToken[] {
  const entityRe = new RegExp(entityPattern, 'gi')
  const marks: Array<{ start: number; end: number; token: MessageToken }> = []
  for (const m of text.matchAll(MENTION_RE)) {
    marks.push({
      start: m.index,
      end: m.index + m[0].length,
      token: { text: `@${m[1]}`, mention: m[1] }
    })
  }
  for (const m of text.matchAll(entityRe)) {
    if (marks.some((k) => m.index >= k.start && m.index < k.end)) continue
    marks.push({
      start: m.index,
      end: m.index + m[0].length,
      token: { text: m[0], entity: m[0].toUpperCase() }
    })
  }
  marks.sort((a, b) => a.start - b.start)
  const parts: MessageToken[] = []
  let last = 0
  for (const k of marks) {
    if (k.start > last) parts.push({ text: text.slice(last, k.start) })
    parts.push(k.token)
    last = k.end
  }
  if (last < text.length) parts.push({ text: text.slice(last) })
  return parts
}

export function getMentionQuery(text: string, cursorPos: number): string | null {
  const before = text.slice(0, cursorPos)
  const match = before.match(/@([^@\n\r]*)$/)
  return match ? match[1] : null
}

// ── Typing indicator ─────────────────────────────────────────────────────────
//
// A socket signal (realtime gaps P2 / P10, 2026-11-17): `chat:typing {room, state}` to the
// server, which passes it on only to the room's typing audience — sockets that joined the chat
// room under canSeeRoom, never a machine account or API key. It used to be a column on the
// person's presence row, readable by anyone who could read presence (who was writing to whom,
// DMs included), stuck while another tab kept the row fresh, and every start/stop made every
// open composer refetch. Nothing is stored now: a name lapses TYPING_TTL_MS after its last start.

const TYPING_IDLE_MS = 3_000

export function useTypingIndicator(room: string | null) {
  const cfg = useChatConfig()
  const realtime = useOptionalRealtime()
  const me = cfg.me
  const isTypingRef = useRef(false)
  const lastStartRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [peers, setPeers] = useState<Map<string, TypingPeer>>(() => new Map())
  const [, setTick] = useState(0)

  const send = useCallback(
    (r: string, state: 'start' | 'stop') => realtime?.emit('chat:typing', { room: r, state }),
    [realtime]
  )

  const clearTyping = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    if (isTypingRef.current && room) send(room, 'stop')
    isTypingRef.current = false
    lastStartRef.current = 0
  }, [room, send])

  const onType = useCallback(() => {
    if (!me || !room || !realtime) return
    const now = Date.now()
    if (!isTypingRef.current || now - lastStartRef.current >= TYPING_REPEAT_MS) {
      isTypingRef.current = true
      lastStartRef.current = now
      send(room, 'start')
    }
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(clearTyping, TYPING_IDLE_MS)
  }, [me, room, realtime, send, clearTyping])

  useEffect(() => clearTyping, [clearTyping])

  // biome-ignore lint/correctness/useExhaustiveDependencies: another room starts empty
  useEffect(() => setPeers(new Map()), [room])
  useEffect(() => {
    if (!realtime || !room) return
    return realtime.on('chat:typing', (ev: Parameters<typeof applyTypingEvent>[1]) => {
      setPeers((prev) => applyTypingEvent(prev, ev, room, me?.id) ?? prev)
    })
  }, [realtime, room, me?.id])
  // Expire names whose `start` stopped coming (one timer while anyone is listed).
  useEffect(() => {
    if (peers.size === 0) return
    const t = setInterval(() => {
      const now = Date.now()
      setPeers((prev) => {
        let changed = false
        const next = new Map(prev)
        for (const [id, p] of next)
          if (p.until <= now) {
            next.delete(id)
            changed = true
          }
        return changed ? next : prev
      })
      setTick((n) => n + 1)
    }, 1_000)
    return () => clearInterval(t)
  }, [peers.size])

  const typingText = typingSentence(peers)
  return { onType, clearTyping, typingText }
}

// ── DM read receipt ──────────────────────────────────────────────────────────

export function usePeerReadAt(room: string | null): string | null {
  const cfg = useChatConfig()
  const client = useNivaroClient()
  const me = cfg.me
  const peerId = room && me ? dmPeer(room, me.id) : null
  const { data } = useQuery({
    queryKey: ['nvr-chat-peer-read', room],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: { last_read_at: string | null } }>(
          `/chat/rooms/${encodeURIComponent(room as string)}/peer-read`
        )
      )) as { data: { last_read_at: string | null } }
      return res.data?.last_read_at ?? null
    },
    enabled: !!peerId && !!room,
    refetchInterval: 30_000,
    staleTime: 5_000
  })
  useChatRealtime([['nvr-chat-peer-read']], room ? [room] : [])
  return data ?? null
}

// ── Message actions ──────────────────────────────────────────────────────────

export function useToggleReaction(room: string) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ messageId, emoji }: { messageId: number; emoji: string }) =>
      client.request(post(`/chat/messages/${messageId}/reactions`, { emoji })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nvr-chat', room] })
  })
}

export function useEditMessage(room: string) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ messageId, text }: { messageId: number; text: string }) =>
      client.request(patch2(`/chat/messages/${messageId}`, { message: text })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nvr-chat', room] })
  })
}

export function useDeleteMessage(room: string) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (messageId: number) => client.request(del(`/chat/messages/${messageId}`)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['nvr-chat', room] })
      void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
    }
  })
}

// ── Cross-room message search ────────────────────────────────────────────────

export interface ChatSearchHit {
  id: number
  parent_id?: number | null
  room: string
  sender: string | null
  sender_name: string | null
  message: string
  date_created: string
}

/** Search every room in MY sidebar (server enforces visibility by
 *  construction — the room set is the user's own). */
export interface ChatSearchFilters {
  sender?: string | null
  room?: string | null
  from?: string | null
  to?: string | null
  has_attachment?: boolean
  mentions_me?: boolean
}

export function useChatSearch(q: string, filters: ChatSearchFilters = {}) {
  const client = useNivaroClient()
  const params: Record<string, string> = { q }
  if (filters.sender) params.sender = filters.sender
  if (filters.room) params.room = filters.room
  if (filters.from) params.from = filters.from
  if (filters.to) params.to = filters.to
  if (filters.has_attachment) params.has_attachment = '1'
  if (filters.mentions_me) params.mentions_me = '1'
  const filtered = Object.keys(params).length > 1
  const { data, isLoading } = useQuery({
    queryKey: ['nvr-chat-search', params],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: ChatSearchHit[] }>('/chat/search', params)
      )) as {
        data: ChatSearchHit[]
        meta?: { meaning?: ChatSearchMeaning }
      }
      return { hits: res.data ?? [], meaning: res.meta?.meaning ?? null }
    },
    enabled: q.trim().length >= 2 || filtered,
    staleTime: 15_000
  })
  return { hits: data?.hits ?? [], meaning: data?.meaning ?? null, loading: isLoading }
}

/**
 * How the server's "same meaning" step matched: `model` = an embedding model, `words` = the
 * local hash fallback (no embed model configured), which finds only shared words. Null when the
 * step did not run (short or filtered query, older server).
 */
export type ChatSearchMeaning = 'model' | 'words' | null

// ── Group DMs ────────────────────────────────────────────────────────────────

export function useCreateGroupDm() {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: { user_ids: string[]; name?: string }) => {
      const res = (await client.request(post('/chat/group-dm', input))) as {
        data: { room: string; name: string }
      }
      return res.data
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nvr-chat-rooms'] })
  })
}

// ── Instance chat config (AI bot name) ───────────────────────────────────────

export interface ChatBotInfo {
  bot_name: string | null
  bot_user_id: string | null
}

export function useChatBotInfo(): ChatBotInfo {
  const client = useNivaroClient()
  const { data } = useQuery({
    queryKey: ['nvr-chat-config'],
    queryFn: async () => {
      const res = (await client.request(get<{ data: ChatBotInfo }>('/chat/config'))) as {
        data: ChatBotInfo
      }
      return res.data ?? { bot_name: null, bot_user_id: null }
    },
    staleTime: 5 * 60_000
  })
  return data ?? { bot_name: null, bot_user_id: null }
}

export function useChatBotName(): string | null {
  return useChatBotInfo().bot_name
}

// ── Pinned messages ──────────────────────────────────────────────────────────

export interface PinnedMessage {
  pin_id: number
  id: number
  sender_name: string | null
  message: string
  date_created: string
}

export function useRoomPins(room: string | null) {
  const client = useNivaroClient()
  const { data } = useQuery({
    queryKey: ['nvr-chat-pins', room],
    queryFn: async () => {
      const res = (await client.request(
        get<{ data: PinnedMessage[] }>(`/chat/rooms/${encodeURIComponent(room as string)}/pins`)
      )) as { data: PinnedMessage[] }
      return res.data ?? []
    },
    enabled: !!room,
    staleTime: 15_000
  })
  useChatRealtime([['nvr-chat-pins']], room ? [room] : [])
  return data ?? []
}

export function useTogglePin(room: string) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (messageId: number) => client.request(post(`/chat/messages/${messageId}/pin`)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nvr-chat-pins', room] })
  })
}

// ── Avatar helpers ───────────────────────────────────────────────────────────

const AVATAR_COLORS = [
  '#7dd3fc',
  '#86efac',
  '#fcd34d',
  '#f9a8d4',
  '#c4b5fd',
  '#fdba74',
  '#99f6e4',
  '#00ceff'
]

export function chatAvatarColor(id: string): string {
  return AVATAR_COLORS[chatAvatarColorIndex(id)]
}

/** The palette slot behind chatAvatarColor (#2856: huddle marks carry the slot, not the hex). */
export function chatAvatarColorIndex(id: string): number {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0
  return Math.abs(h) % AVATAR_COLORS.length
}

/** The palette colour in slot `i`, or null for a slot that does not exist. */
export function chatAvatarColorAt(i: number): string | null {
  return Number.isInteger(i) && i >= 0 && i < AVATAR_COLORS.length ? AVATAR_COLORS[i] : null
}

/**
 * The Online list's order: by name (case-insensitive), then id; people without a name last.
 * Never by `last_seen` — every live tab rewrites it about every 25 s, so a list sorted on it
 * reshuffled itself constantly.
 */
export function sortOnlineUsers<
  T extends { user_id: string | number; display_name?: string | null }
>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => {
    const an = (a.display_name ?? '').trim()
    const bn = (b.display_name ?? '').trim()
    if (!an !== !bn) return an ? -1 : 1
    return (
      an.localeCompare(bn, undefined, { sensitivity: 'base' }) ||
      String(a.user_id).localeCompare(String(b.user_id))
    )
  })
}

export function chatInitials(name: string | null): string {
  if (!name) return '?'
  const parts = name.trim().split(/\s+/)
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase() || '?'
}

// ─── DM launcher registry ────────────────────────────────────────────────────
// Lets components OUTSIDE the chat provider tree (UserChip's contact card,
// rosters…) open a direct-message conversation. The host's chat dock
// registers an opener on mount; UserChip shows its "Send message" action only
// while one is registered, so hosts without chat simply don't offer it.
type DmOpener = (userId: string, displayName?: string) => void
let dmOpener: DmOpener | null = null

/** Register the host's DM opener. Returns an unregister function. */
export function registerDmOpener(fn: DmOpener): () => void {
  dmOpener = fn
  return () => {
    if (dmOpener === fn) dmOpener = null
  }
}

export function canOpenDm(): boolean {
  return dmOpener !== null
}

export function openDmWith(userId: string, displayName?: string): void {
  dmOpener?.(userId, displayName)
}

/**
 * Same idea for a ROOM rather than a person: a new-message toast has to be able
 * to open the conversation it is about, and that may be a channel or an entity
 * room, not only a DM. The host's dock registers this; without one the toast
 * stays a notification instead of pretending to be clickable.
 */
type RoomOpener = (room: string, label?: string) => void
let roomOpener: RoomOpener | null = null

export function registerRoomOpener(fn: RoomOpener): () => void {
  roomOpener = fn
  return () => {
    if (roomOpener === fn) roomOpener = null
  }
}

export function canOpenChatRoom(): boolean {
  return roomOpener !== null
}

export function openChatRoom(room: string, label?: string): void {
  roomOpener?.(room, label)
}

/**
 * Partner chat: open (or make) the one conversation with a person of an outside organisation
 * (POST /chat/outside/dm). Throws the server's refusal (409 with `code`, e.g.
 * TURN_ON_VISIBILITY) for the caller to show.
 */
export async function startOutsideDm(
  client: NivaroClient,
  userId: string
): Promise<{ room: string; created: boolean }> {
  const res = (await client.request(
    post<{ data: { room: string; created: boolean } }>('/chat/outside/dm', { user_id: userId })
  )) as { data: { room: string; created: boolean } }
  return res.data
}

// ── Record rooms outside the chat tree ───────────────────────────────────────

export interface RecordRoomType {
  prefix: string
  collection: string
  match_field: string
  is_active: boolean
}

/** Active entity-room registrations. Shared cache key + shape with the record
 *  header's chat button, so a list and a record form ask once between them. */
export function useRecordRoomTypes(enabled = true): RecordRoomType[] | undefined {
  const client = useNivaroClient()
  const { data } = useQuery({ ...chatRoomTypesQuery(client), enabled })
  return data
}

/** Open a record's chat room from anywhere a record id is known (#968): the
 *  server resolves the room (and says no when the viewer may not see it). */
export async function discussRecord(
  client: ReturnType<typeof useNivaroClient>,
  collection: string,
  item: string
): Promise<boolean> {
  const res = (await client.request(
    get<{ data: { room: string } | null }>('/chat/record-room', { collection, item })
  )) as { data: { room: string } | null }
  if (!res.data?.room) return false
  const token = res.data.room.slice(res.data.room.indexOf(':') + 1)
  openChatRoom(res.data.room, token)
  return true
}
