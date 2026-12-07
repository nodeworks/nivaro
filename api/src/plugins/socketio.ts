import { createServer } from 'node:http'
import { createAdapter } from '@socket.io/redis-adapter'
import type { FastifyInstance } from 'fastify'
import fp from 'fastify-plugin'
import { Redis } from 'ioredis'
import type { Knex } from 'knex'
import { Server as SocketIOServer } from 'socket.io'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { issuingAdminStillAdmin } from '../middleware/authenticate.js'
import { accessPendingSignIn } from '../services/access-pending.js'
import { accessStamp } from '../services/access-stamp.js'
import { agentSnapshot } from '../services/agent-presence.js'
import { userHasSocket } from '../services/ai-stream-delivery.js'
import { chaosRedisClient, chaosRedisSubscriber } from '../services/chaos/redis-hook.js'
import { canSeeRoom } from '../services/chat.js'
import {
  chatTypingRoomName,
  createChatTypingThrottle,
  parseChatTyping
} from '../services/chat-typing.js'
import { type ClientVersion, clientVersionFromHello } from '../services/client-version.js'
import {
  CLIENT_DATA_KEY,
  type ClientData,
  type ClusterClient,
  groupClientVersions,
  listClusterClients,
  listClusterClientsCached,
  makeBuildJudge,
  olderClientIds,
  type StaleBuild,
  staleBuildsByUser,
  type VersionGroup
} from '../services/client-versions-cluster.js'
import { ownUserRoom, scopeUserRoomsPerTenant } from '../services/cloud-user-rooms.js'
import { defaultCoeditDeps, registerCoedit } from '../services/coedit-socket.js'
import { createDragThrottle, parseDragMessage } from '../services/drag-relay.js'
import {
  fieldChangeDelivery,
  fieldNameDelivery,
  isMachineViewer,
  relayableValue,
  relayViewers,
  uploadNameDelivery
} from '../services/field-change-relay.js'
import { fieldFocusTracker } from '../services/field-focus.js'
import {
  cleanPointTarget,
  createPointLimiter,
  type PointRefusal,
  pointTargetSockets
} from '../services/field-point.js'
import {
  cleanSignalField,
  fieldSignalSockets,
  mayReadSignalField
} from '../services/field-signal-gate.js'
import { registerGridPresence } from '../services/grid-presence.js'
import { APP_MOVED, isRetiredSync, onRetired } from '../services/hub-link/retire.js'
import { fullHuddleDeps, registerHuddle } from '../services/huddle.js'
import { defaultHuddleCollabDeps, registerHuddleCollab } from '../services/huddle-collab.js'
import { INSTANCE_ID } from '../services/instance-roster.js'
import { mayReadListTopic } from '../services/list-viewer-access.js'
import { listViewerJoinPlan } from '../services/list-viewer-topics.js'
import { liveCollectionsFrom } from '../services/live-collections.js'
import { noteHolderSeen, setLockPresenceProbe } from '../services/lock-presence.js'
import { touchMasqueradeMarker } from '../services/masquerade-marker.js'
import { opsRoom, opsTopicGate } from '../services/ops-live.js'
import { parsePageAt } from '../services/page-at.js'
import { directTokenSignInRefused, partnerSignInRefusal } from '../services/partner-accounts.js'
import { partnerRawRequest } from '../services/partner-hosts.js'
import { createPresenceChangedCoalescer } from '../services/presence-changed.js'
import {
  distinctViewerIds,
  PRESENCE_WATCH_MAX,
  parseWatchItems,
  rowsRoomName
} from '../services/presence-rows.js'
import {
  addPresenceSocket,
  hasPresenceSocket,
  isPresenceRefreshOwner,
  PRESENCE_OFFLINE_GRACE_MS,
  PRESENCE_ONLINE_WINDOW_MS,
  PRESENCE_REFRESH_MS,
  presenceIdleChangedWhen,
  removePresenceSocket
} from '../services/presence-sockets.js'
import {
  addTopicViewer,
  cleanSelectionKey,
  cleanSignalState,
  isPresenceTopic,
  isSelectionTopic,
  localTopicViewerEntries,
  RECORD_SIGNAL_KINDS,
  removeSocketFromTopics,
  removeTopicViewer,
  setTopicViewerSelection,
  TOPIC_SIGNAL_KINDS,
  topicViewers
} from '../services/presence-topics.js'
import { emitterOnlyAdapter, socketsServed } from '../services/process-role.js'
import {
  type BoardCollector,
  boardAnswersUsers,
  boardConcurrency,
  boardHasUser,
  boardIsViewing,
  boardKnowsEveryone,
  boardLive,
  boardMergeOn,
  boardPeerPages,
  boardPeerViewers,
  boardPeerViewersNow,
  boardReaderOn,
  boardRealtimeStats,
  boardRecordViewers,
  boardSocketUser,
  boardStats,
  boardUsersOnPath,
  boardUsersOnPathPrefix,
  boardViewerEntry,
  isGateRoom,
  type LocalBoard,
  onPeerBoardChange,
  PAGE_AT_KEY,
  type PageAtData
} from '../services/realtime-board.js'
import { emitToSignedIn, TENANT_ALL_ROOM } from '../services/record-events.js'
import {
  activeViewers,
  NOTIFY_SKIP_GRACE_MS,
  parseRecordVisibility,
  presenceRole,
  type RecordViewerEntry,
  RecordVisibilityBook,
  viewersRoomName,
  viewingNow
} from '../services/record-viewing.js'
import { registerReplayWatch } from '../services/replay-watch.js'
import { noteRealtimeEmit } from '../services/request-trace.js'
import type { ShareRedis } from '../services/screen-share.js'
import { defaultScreenShareDeps, registerScreenShare } from '../services/screen-share-socket.js'
import {
  canJoinIssueTopic,
  canJoinTicketTopic,
  canSeeRecordRoom,
  collectionJoinAllowed,
  isKnownCollection,
  masqRoom,
  parseWsTokenValue,
  RECHECK_EVENT,
  type RecheckTarget,
  requestAccessRecheck,
  runLocalRecheck,
  type SocketAccessHooks,
  type SocketBind,
  sessionRoom,
  sha,
  sweepSockets,
  userWithApiKey,
  visibleRecordIds
} from '../services/socket-access.js'
import { handshakeSessionUser } from '../services/socket-handshake-session.js'
import {
  type EngineConnLike,
  instrumentHandlers,
  markResync,
  noteRoomGap,
  type SocketBuffer,
  startSocketHealth,
  takeResync,
  trackSocket
} from '../services/socket-health.js'
import { joinsSettled, trackJoins } from '../services/socket-join-tracker.js'
import { createSocketLimiter, socketRateLimitOn } from '../services/socket-rate-limit.js'
import { inSocketTenant, socketTenant, socketTrafficStore } from '../services/socket-tenant.js'
import {
  type Coalescer,
  collectionUpdateOf,
  createCoalescer,
  encodeEvent,
  eventNameOf,
  isCredentialRoom,
  isInspected,
  noteCoalesced,
  noteInspected,
  noteInspectedHandler,
  noteTenantSocket,
  recordOutbound,
  splitTenantRoom
} from '../services/socket-transport.js'
import { attachSocketVerification } from '../services/socket-verify.js'
import { type RefreshPayload, refreshOwedOnConnect } from '../services/sticky-refresh.js'
import { logTicketEvent } from '../services/support-tickets.js'
import { currentTenantKey, tenantScopedRoom } from '../services/tenant-rooms.js'
import {
  parseUploadReport,
  type UploadReport,
  uploadEvent,
  uploadTracker
} from '../services/upload-presence.js'
import { registerWidgetLive } from '../services/widget-live.js'

let pagePresenceReader:
  | ((path: string) => Array<{ id: string; name: string; since: number }>)
  | null = null
/** Users whose latest page ping is `path` (this replica's sockets). */
export function usersOnPath(path: string): Array<{ id: string; name: string; since: number }> {
  const local = pagePresenceReader ? pagePresenceReader(path) : []
  // Post-mortem 3.3 — the other processes' page pings (services/realtime-board.ts).
  if (!boardMergeOn()) return local
  const seen = new Map(local.map((u) => [u.id, u]))
  for (const u of boardUsersOnPath(path, currentTenantKey())) {
    const cur = seen.get(u.id)
    if (!cur || u.since < cur.since) seen.set(u.id, u)
  }
  return [...seen.values()]
}

let pageSnapshotReader: ((tenant: string) => Array<PageAtData & { socket: string }>) | null = null
/**
 * rt5 team board — every open tab's latest page ping in the caller's tenant (this process's
 * sockets plus, with several processes, the others' from the realtime board). One entry per
 * socket; ids, names, paths and times only.
 */
export function getPagePresenceSnapshot(): Array<PageAtData & { socket: string }> {
  const tenant = currentTenantKey()
  const local = pageSnapshotReader ? pageSnapshotReader(tenant) : []
  if (!boardMergeOn()) return local
  const seen = new Set(local.map((p) => p.socket))
  return [...local, ...boardPeerPages(tenant).filter((p) => !seen.has(p.socket))]
}

let pagePrefixReader: ((prefixes: string[]) => string[]) | null = null

let presenceNoter: ((tenant: string, userId: string) => void) | null = null
/** Tell every open Online list that these people changed (role, name, zones) — the coalesced
 *  presence:changed. A no-op on a process without the socket plugin. */
export function notePresenceChanged(tenant: string, userIds: string[]): void {
  if (!presenceNoter) return
  for (const id of userIds) presenceNoter(tenant, id)
}
/**
 * #1371 — users whose latest page ping sits under any of `prefixes` (this
 * replica's sockets): who an auto-record signal about a route reaches.
 */
export function usersOnPathPrefix(prefixes: string[]): string[] {
  const local = pagePrefixReader ? pagePrefixReader(prefixes) : []
  if (!boardMergeOn()) return local
  return [...new Set([...local, ...boardUsersOnPathPrefix(prefixes, currentTenantKey())])]
}

import { isMultiTenant, isNivaroCloud, tenantSource } from '../services/deployment-mode.js'
import { noteSocket } from '../services/traffic-map.js'
import {
  noteRoomBroadcast,
  noteRoomDelivery,
  noteSocketApp,
  noteSocketClose,
  noteSocketOpen,
  noteSocketTransport
} from '../services/traffic-taps/realtime.js'
import type { User } from '../types.js'

declare module 'fastify' {
  interface FastifyInstance {
    io: SocketIOServer
  }
}

/**
 * Emit a real-time notification to a specific user's room.
 * Producers (routes, hooks, extensions) call this with the Fastify `app.io` server.
 */
export function emitNotification(io: SocketIOServer, userId: string, notification: object): void {
  noteRealtimeEmit('notification:new')
  io.to(`user:${userId}`).emit('notification:new', notification)
}

// record room → socketId → viewer (presence v2). Module scope so services
// (notification suppression #269) can ask "is this user viewing this record"
// without a plugin reference. Per-node, same accepted Redis-adapter limitation.
// Only people at a screen are here (services/record-viewing.ts presenceRole): never a View-as
// socket (P3), a machine account or an API key (P9). `hiddenAt` = the tab is away (P1).
const recordViewers = new Map<string, Map<string, RecordViewerEntry>>()

/** Presence-aware suppression (#269): is the user actively viewing the record
 *  RIGHT NOW (joined its record room on this node, with the tab in front — a tab away longer
 *  than HIDDEN_GRACE_MS is not viewing, P1)? */
export function isUserViewing(collection: string, item: string, userId: string): boolean {
  // Cloud: record rooms are per tenant — the caller's tenant (its request context).
  const room = tenantScopedRoom(`record:${collection}:${item}`)
  const map = recordViewers.get(room)
  const now = Date.now()
  // Realtime audit L10: a tab away for more than a few seconds did not watch it happen.
  for (const v of map?.values() ?? [])
    if (v.id === userId && viewingNow(v, now, NOTIFY_SKIP_GRACE_MS)) return true
  // Post-mortem 3.3 — viewing on another process (the board, entries younger than 3 s).
  return boardMergeOn() && boardIsViewing(room, userId)
}

/**
 * rt8 #21: has anyone this record's room open (`room` tenant-scoped)? This process's sockets,
 * plus the other processes' from the board when it is merged. Lets agent presence skip the emit
 * for a record nobody is looking at.
 */
export function recordRoomHasViewers(room: string): boolean {
  if ((recordViewers.get(room)?.size ?? 0) > 0) return true
  return boardMergeOn() && boardPeerViewers(room).length > 0
}

/**
 * Has `userId` a signed-in socket anywhere in the deployment? null = this process cannot tell
 * (it does not see every process's sockets right now). The edit-lock presence check
 * (services/lock-presence.ts) voids a lock only on a definite false.
 */
export function isUserConnected(userId: string): boolean | null {
  // Hub phase 6 final review (rest) Minor 4: on a Hub shared deployment copied apps share user
  // ids, so only the asking app's sockets count; the realtime board is not per app there, so a
  // miss on this process is "cannot tell" whenever the board would have to answer.
  if (tenantSource() === 'hub') {
    const app = currentTenantKey()
    if (!app) return null
    if (userConnectedLocally(socketMeta, userId, app, socketTenantKey)) return true
    if (!boardKnowsEveryone()) return null
    return boardMergeOn() ? null : false
  }
  if (userConnectedLocally(socketMeta, userId, null, socketTenantKey)) return true
  if (!boardKnowsEveryone()) return null
  return boardMergeOn() ? boardHasUser(userId, true) : false
}

/** Has `userId` a signed-in socket on this process — of the app `app` when it is given (the
 *  socket's tenant, `tenantOf(socketId)`), of any app when null. Pure, for tests. */
export function userConnectedLocally(
  sockets: Iterable<[string, { user: { id: string } | null }]>,
  userId: string,
  app: string | null,
  tenantOf: (socketId: string) => string | null
): boolean {
  const want = String(userId).toUpperCase()
  for (const [sid, m] of sockets)
    if (m.user && m.user.id.toUpperCase() === want && (app === null || tenantOf(sid) === app))
      return true
  return false
}
setLockPresenceProbe(isUserConnected)

/** Per-socket connection metadata for the realtime diagnostics page (#270). */
export interface SocketMeta {
  user: { id: string; name: string } | null
  connectedAt: number
  rtt: number | null
  reconnects: number
  app: string | null
  /** #1048 — the build this tab runs (from client:hello); null = not reported. */
  version: ClientVersion | null
  /** #1672 — the engine transport right now: 'websocket' or 'polling' (the fallback). */
  transport: string | null
  /** #1681 — the client said it understands coalesced collection:update messages. */
  coalesce: boolean
  /** #2475 — the connection is a browser's shared worker, carrying every tab of that app. */
  shared_worker: boolean
}
const socketMeta = new Map<string, SocketMeta>()
let _ioRef: SocketIOServer | null = null

/** The person a socket authenticated as on THIS node (null before auth or elsewhere). */
export function socketUserOf(socketId: string): { id: string; name: string } | null {
  const own = socketMeta.get(socketId)
  if (own) return own.user ?? null
  return boardMergeOn() ? boardSocketUser(socketId) : null
}

/**
 * Remote client reload (#285, targeted 2026-09-25): tell every connected
 * client — or only the named people, or only one app's clients, or only tabs
 * on an older build — to show a countdown and reload. Unfiltered and
 * people-only sends ride rooms (`user:<id>`, the tenant's all-room), which the
 * Redis adapter fans out across nodes. App and version filters read each
 * socket's client:hello report, which every replica publishes on socket.data,
 * so those reach matching sockets on every replica too (#1048 follow-up);
 * `partial` says another replica did not answer and only this one's were
 * reached.
 */
export async function emitForceRefresh(
  target: {
    userIds?: string[]
    app?: string | null
    older?: boolean
    /** Sticky refresh: only tabs this says yes to (minimum build). Sends per socket. */
    match?: (c: ClusterClient) => boolean
  },
  payload: RefreshPayload
): Promise<{
  sockets: number
  /** Distinct browser tabs among those sockets (one tab can hold two connections). */
  tabs: number
  users: number
  nodes: number
  partial: boolean
  settling: Record<string, string>
  /** Sticky refresh: app → the build judged current, and the API version, when sent. */
  builds: Record<string, string>
  api: string | null
}> {
  const io = _ioRef
  if (!io)
    return {
      sockets: 0,
      tabs: 0,
      users: 0,
      nodes: 0,
      partial: false,
      settling: {},
      builds: {},
      api: null
    }
  const userIds = (target.userIds ?? []).map((u) => String(u).toUpperCase())
  const app = target.app ? String(target.app).slice(0, 50) : null
  const older = target.older === true
  const wanted = new Set(userIds)
  // Cloud: an administrator refreshes their own tenant's tabs only (the caller's context).
  const tenant = isMultiTenant() ? currentTenantKey() || '-' : null
  const cluster = await listClusterClients(io, tenant)
  // #1048 — "older" is judged across the whole cluster, deploy-aware (makeBuildJudge): an app
  // whose deploy is still rolling is settling and none of its tabs are reloaded.
  const judge = makeBuildJudge(cluster.clients, { roster: cluster.roster })
  const olderIds = older ? olderClientIds(cluster.clients, judge) : null
  const filtered = !!app || older || !!target.match
  let sockets = 0
  // A tab's id rides its hello (client-version.ts); a socket without one counts as its own tab.
  const tabs = new Set<string>()
  const users = new Set<string>()
  for (const c of cluster.clients) {
    const uid = String(c.user!.id).toUpperCase()
    if (wanted.size && !wanted.has(uid)) continue
    if (app && c.app !== app) continue
    if (olderIds && !olderIds.has(c.id)) continue
    if (target.match && !target.match(c)) continue
    sockets++
    tabs.add(c.version?.tab ? `${uid}\u0000${c.version.tab}` : `socket\u0000${c.id}`)
    users.add(uid)
    // Filtered sends go to each matching socket (local or remote); the others use rooms
    // below, so skip the direct emit to avoid double delivery.
    if (filtered) c.emit('client:force-refresh', payload)
  }
  if (!filtered) {
    if (wanted.size)
      for (const u of userIds) io.to(`user:${u}`).emit('client:force-refresh', payload)
    else if (tenant != null) io.to(tenantSocketsRoom(tenant)).emit('client:force-refresh', payload)
    else io.emit('client:force-refresh', payload)
  }
  return {
    sockets,
    tabs: tabs.size,
    users: users.size,
    nodes: cluster.nodes,
    partial: cluster.partial,
    settling: older ? Object.fromEntries(judge.settling) : {},
    builds: Object.fromEntries(judge.current),
    api: judge.api
  }
}

/** Cloud: every signed-in socket of a tenant sits in this room (record-events.ts
 *  TENANT_ALL_ROOM, joined at sign-in), on every replica — force refresh rides it. */
function tenantSocketsRoom(tenant: string): string {
  return tenantScopedRoom('all', tenant)
}

export function getRealtimeStats(): ReturnType<typeof localRealtimeStats> {
  // Post-mortem 3.3 — SOCKETS=off: every realtime process's sockets (the board).
  // A Hub shared deployment: the caller's app only (boardRealtimeStats).
  if (boardReaderOn())
    return boardRealtimeStats(currentTenantKey()) as unknown as ReturnType<
      typeof localRealtimeStats
    >
  return localRealtimeStats()
}

/**
 * This process's own sockets, never the board — for per-node figures another process merges
 * (Traffic Map cluster snapshots), which would otherwise count a realtime process's sockets
 * once on it and again on every SOCKETS=off process.
 */
export function getLocalRealtimeStats(): ReturnType<typeof localRealtimeStats> {
  return localRealtimeStats()
}

function localRealtimeStats(io: SocketIOServer | null = _ioRef): {
  sockets: Array<SocketMeta & { id: string; tenant: string | null; rooms: string[] }>
  rooms: Array<{ room: string; size: number }>
} {
  const sockets: Array<SocketMeta & { id: string; tenant: string | null; rooms: string[] }> = []
  if (io) {
    for (const [id, sock] of io.sockets.sockets) {
      const meta = socketMeta.get(id) ?? {
        user: null,
        connectedAt: Date.now(),
        rtt: null,
        reconnects: 0,
        app: null,
        version: null,
        transport: null,
        coalesce: false,
        shared_worker: false
      }
      sockets.push({
        id,
        ...meta,
        tenant: (sock.data?.nvrTenantKey as string | undefined) ?? null,
        rooms: [...sock.rooms].filter((r) => r !== id && !isCredentialRoom(r))
      })
    }
  }
  const rooms: Array<{ room: string; size: number }> = []
  if (io) {
    for (const [room, set] of io.sockets.adapter.rooms) {
      if (!io.sockets.sockets.has(room) && !isCredentialRoom(room))
        rooms.push({ room, size: set.size })
    }
    rooms.sort((a, b) => b.size - a.size)
  }
  return { sockets, rooms: rooms.slice(0, 100) }
}

/**
 * #1048 — this node's open tabs grouped by the build they run (services/client-versions-cluster
 * groupClientVersions). /realtime reads getClusterClientVersionGroups instead; this stays for a
 * caller that wants one process only.
 */
export function getClientVersionGroups(
  tenant: string | null = null,
  // Test seam: the node's socket metadata and how a socket id maps to its tenant.
  deps: {
    metas: Map<string, SocketMeta>
    tenantOf: (socketId: string) => string | null
  } = { metas: socketMeta, tenantOf: socketTenantKey }
): VersionGroup[] {
  // Cloud: only the caller's tenant's tabs. The "current build" is judged from those tabs too.
  const metas = [...deps.metas.entries()]
    .filter(([id]) => tenant == null || deps.tenantOf(id) === tenant)
    .map(([, m]) => m)
  return groupClientVersions(metas)
}

/**
 * #1048 — open tabs by build on EVERY replica (socket.data via the Redis adapter). `nodes` =
 * API processes with signed-in sockets; `partial` = another replica did not answer, so only
 * this process's tabs are counted.
 */
export async function getClusterClientVersionGroups(tenant: string | null): Promise<{
  groups: VersionGroup[]
  nodes: number
  partial: boolean
  roster: string[]
  settling: Record<string, string>
}> {
  const cluster = await listClusterClients(_ioRef, tenant)
  const judge = makeBuildJudge(cluster.clients, { roster: cluster.roster })
  return {
    groups: groupClientVersions(cluster.clients, judge),
    nodes: cluster.nodes,
    partial: cluster.partial,
    roster: cluster.roster,
    settling: Object.fromEntries(judge.settling)
  }
}

/**
 * Per person (upper-cased id), the apps they have open on an old build, across the cluster.
 * For the admin-only presence badge; cached a few seconds per tenant.
 */
export async function getClusterStaleBuilds(
  tenant: string | null
): Promise<Map<string, StaleBuild[]>> {
  const cluster = await listClusterClientsCached(_ioRef, tenant)
  return staleBuildsByUser(
    cluster.clients,
    makeBuildJudge(cluster.clients, { roster: cluster.roster })
  )
}

/**
 * #2937 — the cluster's build judgement for "reload old tabs when idle" (cached a few seconds per
 * tenant, shared with the presence badge). `clients` lets the caller find its own socket by tab id.
 */
export async function getClusterBuildJudge(tenant: string | null): Promise<{
  judge: ReturnType<typeof makeBuildJudge>
  partial: boolean
  clients: Array<{ app: string | null; version: ClientVersion | null }>
}> {
  const cluster = await listClusterClientsCached(_ioRef, tenant)
  return {
    judge: makeBuildJudge(cluster.clients, { roster: cluster.roster }),
    partial: cluster.partial,
    clients: cluster.clients
  }
}

/** The tenant key a socket on this node resolved to (cloud), or null. */
function socketTenantKey(socketId: string): string | null {
  const key = _ioRef?.sockets.sockets.get(socketId)?.data?.nvrTenantKey
  return typeof key === 'string' ? key : null
}

/**
 * Realtime round 2 — the collections a list, queue or open record is watching right now, across
 * every process this one can see (its own socket rooms + the realtime board). Null when this
 * process cannot see every socket (no board, Redis away, cloud mode): callers then treat every
 * collection as watched rather than skip one somebody has open. With `tenantKey` (a Hub shared
 * deployment) only that app's rooms count.
 */
export function getLiveCollectionNames(tenantKey?: string): Set<string> | null {
  if (!boardKnowsEveryone()) return null
  // A Hub shared deployment with no app named: the board holds every app's rooms, so "cannot tell".
  if (!tenantKey && tenantSource() === 'hub') return null
  const rooms: string[] = []
  for (const [room] of _ioRef?.sockets.adapter.rooms ?? []) rooms.push(room)
  for (const b of boardLive()) rooms.push(...Object.keys(b.viewers ?? {}))
  for (const s of boardStats()) for (const r of s.rooms ?? []) rooms.push(r.room)
  return liveCollectionsFrom(rooms, tenantKey)
}

/** Local concurrency snapshot for the sampling cron (#275). */
export function getLocalConcurrency(): { sockets: number; users: number } {
  const users = new Set<string>()
  for (const m of socketMeta.values()) if (m.user) users.add(m.user.id)
  const sockets = _ioRef?.engine?.clientsCount ?? socketMeta.size
  // Post-mortem 3.3 — every process's sockets (the board), people counted once.
  if (boardMergeOn()) return boardConcurrency({ sockets, users })
  return { sockets, users: users.size }
}

/**
 * Post-mortem 3.3 — this process's share of the realtime board (services/realtime-board.ts),
 * published by a realtime process for the SOCKETS=off processes.
 */
export function localBoardCollector(io: SocketIOServer | null = _ioRef): BoardCollector {
  return { live: () => collectLocalLive(io), stats: () => collectLocalStats(io) }
}

/** What signed a local socket in (SocketBind kind), or undefined when not known. */
function socketBindKind(io: SocketIOServer | null, socketId: string): string | undefined {
  const kind = (io?.sockets.sockets.get(socketId)?.data?.nvrBind as { kind?: unknown } | undefined)
    ?.kind
  return typeof kind === 'string' ? kind : undefined
}

/** The live part (every second): counts, viewers, page pings, gate rooms, topic viewers. */
function collectLocalLive(io: SocketIOServer | null): LocalBoard['live'] {
  const users = new Set<string>()
  for (const m of socketMeta.values()) if (m.user) users.add(m.user.id)
  const viewers: LocalBoard['live']['viewers'] = {}
  // The bind kind lets another process's keystroke relay keep values from API-key sockets;
  // `away` (P1) keeps a background tab out of the other processes' lists and suppression.
  const now = Date.now()
  for (const [room, map] of recordViewers)
    viewers[room] = [...map].map(([socket, v]) =>
      boardViewerEntry(
        socket,
        v,
        socketBindKind(io, socket),
        !viewingNow(v, now),
        !viewingNow(v, now, NOTIFY_SKIP_GRACE_MS)
      )
    )
  const rooms: Record<string, number> = {}
  for (const [room, set] of io?.sockets.adapter.rooms ?? [])
    if (isGateRoom(room)) rooms[room] = set.size
  const pages: LocalBoard['live']['pages'] = []
  for (const [id, sock] of io?.sockets.sockets ?? []) {
    const at = sock.data?.[PAGE_AT_KEY] as PageAtData | undefined
    if (at) pages.push({ ...at, socket: id })
  }
  return {
    sockets: io?.engine?.clientsCount ?? socketMeta.size,
    // Bare user ids name no app: none on a Hub shared deployment (boardAnswersUsers).
    users: boardAnswersUsers() ? [...users] : [],
    viewers,
    pages,
    rooms,
    topics: localTopicViewerEntries()
  }
}

/** The socket list and room sizes (every 10 s): the expensive part, built only then. */
function collectLocalStats(io: SocketIOServer | null): LocalBoard['stats'] {
  const stats = localRealtimeStats(io)
  return {
    sockets: stats.sockets as unknown as LocalBoard['stats']['sockets'],
    rooms: stats.rooms
  }
}

/**
 * `record:viewers` (and `presence:rows` for lists watching the row) for one record room: this
 * process's viewers, current, plus — with several realtime processes — the others' from the
 * board (a second or two old). `local`: to this process's sockets only.
 */
function emitRecordViewers(io: SocketIOServer, room: string, local: boolean): void {
  // Looking at it now only (P1): a tab away past the grace is not listed, here or elsewhere.
  const viewers = [
    ...activeViewers(recordViewers.get(room)?.values()),
    ...boardPeerViewersNow(room).map(({ id, name }) => ({ id, name }))
  ]
  const m = /^record:(.+):([^:]+)$/.exec(splitTenantRoom(room).room)
  const to = (r: string) => (local ? io.local.to(r) : io.to(r))
  // The presence audience only (P9): machine accounts and API-key sockets sit in the record
  // room for its notices but never hear who is there.
  to(viewersRoomName(room)).emit('record:viewers', {
    collection: m?.[1] ?? null,
    item: m?.[2] ?? null,
    viewers
  })
  // #2486 — lists watching this row (ids only; names come from /presence/people).
  if (m)
    to(rowsRoomName(room)).emit('presence:rows', {
      collection: m[1],
      item: m[2],
      user_ids: distinctViewerIds(viewers)
    })
}

/**
 * Exported for tests: which rooms a board change re-tells on this process — a record room with
 * members here, or with list pages here watching that row (`presence:rows`); an ops topic room
 * with members here.
 */
export function peerChangeTargets(
  rooms: string[],
  here: (room: string) => boolean
): Array<{ kind: 'record'; room: string } | { kind: 'ops'; room: string; topic: string }> {
  const out: Array<
    { kind: 'record'; room: string } | { kind: 'ops'; room: string; topic: string }
  > = []
  for (const room of rooms) {
    const name = splitTenantRoom(room).room
    if (name.startsWith('record:')) {
      if (here(viewersRoomName(room)) || here(rowsRoomName(room)))
        out.push({ kind: 'record', room })
    } else if (name.startsWith('ops:') && here(room)) {
      out.push({ kind: 'ops', room, topic: name.slice(4) })
    }
  }
  return out
}

/** Now-editing pulse (#273): per-node record-room viewers snapshot. */
export function getRecordViewerSnapshot(): Array<{
  collection: string
  item: string
  viewers: Array<{ id: string; name: string }>
}> {
  const out: Array<{
    collection: string
    item: string
    viewers: Array<{ id: string; name: string }>
  }> = []
  // Cloud: only the caller's tenant's record rooms (viewer names must not cross tenants).
  const tenant = currentTenantKey()
  for (const [scoped, map] of recordViewers) {
    const { tenant: roomTenant, room } = splitTenantRoom(scoped)
    if (roomTenant !== tenant) continue
    const m = room.match(/^record:([^:]+):(.+)$/)
    const viewers = activeViewers(map.values())
    if (m && viewers.length) out.push({ collection: m[1], item: m[2], viewers })
  }
  if (!boardMergeOn()) return out
  // Post-mortem 3.3 — viewers on the other processes (the board).
  for (const r of boardRecordViewers(tenant)) {
    const hit = out.find((o) => o.collection === r.collection && o.item === r.item)
    if (hit) hit.viewers.push(...r.viewers)
    else out.push(r)
  }
  return out
}

/** A field mark ("X is editing this field") lapses after this long with no focus or keystroke. */
const FIELD_FOCUS_TTL_MS = 5 * 60_000
/** How long a sender's field:change update permission is reused (same access stamp only). */
const SENDER_WRITE_TTL_MS = 5_000
const FIELD_FOCUS_MAX = 64

// Watch rooms admins may join via admin:join (traffic feed, job progress,
// monitor flips). Allowlisted — a socket can't invent a privileged room name.
const WATCH_ROOMS = new Set([
  'traffic',
  'jobs',
  'monitors',
  'firehose',
  'flows',
  'traffic-map',
  'conformance',
  'imports',
  // #2016 — incident mode on/off (payload-free; the banner re-reads the admin route)
  'ops',
  'ai-calls',
  // #2827 — chaos runs and their events (the console's cockpit)
  'chaos'
])

/**
 * Per-socket join/leave ordering for watch rooms. `admin:join` awaits a role lookup while
 * `admin:leave` is synchronous, so a quick join + leave would otherwise land the join AFTER
 * the leave and keep the socket in the room forever. Every join/leave bumps the room's
 * generation; a join whose generation moved during its await is dropped.
 */
export function createWatchRoomGate(): {
  join(room: string, allowed: () => Promise<boolean>, doJoin: () => void): Promise<boolean>
  leave(room: string, doLeave: () => void): void
} {
  const gen = new Map<string, number>()
  const bump = (room: string) => {
    const g = (gen.get(room) ?? 0) + 1
    gen.set(room, g)
    return g
  }
  return {
    async join(room, allowed, doJoin) {
      const g = bump(room)
      let ok = false
      try {
        ok = await allowed()
      } catch {
        ok = false
      }
      if (!ok || gen.get(room) !== g) return false
      doJoin()
      return true
    },
    leave(room, doLeave) {
      bump(room)
      doLeave()
    }
  }
}

/** How often a socket signed in to its own rooms only (access pending, army 4 B1) asks
 *  whether access came through. */
const ACCESS_PENDING_RECHECK_MS = 20_000

/**
 * #1672 — whether clients may fall back to HTTP long-polling when the websocket upgrade is
 * blocked. Polling needs sticky sessions behind a load balancer (each poll must reach the
 * process holding the session); `SOCKET_POLLING=off` turns it off where the balancer is not
 * sticky, and clients then fall back to the read-only SSE stream instead.
 */
/** How long a socket that has asked for nothing (no `auth`, no `tenant:join`) may stay
 *  (SOCKET_AUTH_TIMEOUT_MS, default 5000, 1000–120000). */
export function socketAuthTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SOCKET_AUTH_TIMEOUT_MS)
  if (!Number.isFinite(n) || n <= 0) return 5000
  return Math.min(120_000, Math.max(1000, Math.floor(n)))
}

export function socketPollingAllowed(): boolean {
  return (process.env.SOCKET_POLLING ?? 'on').toLowerCase() !== 'off'
}

/** #1730 — per-message deflate for frames over 1 KB; `SOCKET_COMPRESSION=off` disables it. */
export function socketCompressionOn(): boolean {
  return (process.env.SOCKET_COMPRESSION ?? 'on').toLowerCase() !== 'off'
}

/** The room a broadcast is being written for (set around adapter.apply; null = direct emit). */
let broadcastRoom: string | null = null

function roomsLabel(rooms: unknown): string | null {
  if (!(rooms instanceof Set) || rooms.size === 0) return 'all'
  return String([...rooms][0])
}

export const socketioPlugin = fp(async (app: FastifyInstance) => {
  // Post-mortem 3.3 — SOCKETS=off (a web process beside a realtime tier): bound to an HTTP
  // server that never listens, so this process serves no /socket.io, while what it emits still
  // reaches the realtime processes' clients through the Redis adapter and the event stream.
  // CORS_ORIGINS (the same allowlist server.ts applies to HTTP) narrows the long-polling CORS
  // answer to those origins; unset keeps the historic wildcard.
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
  const io = new SocketIOServer(socketsServed() ? app.server : createServer(), {
    cors: { origin: corsOrigins.length > 0 ? corsOrigins : '*', credentials: true },
    transports: socketPollingAllowed() ? ['websocket', 'polling'] : ['websocket'],
    perMessageDeflate: socketCompressionOn() ? { threshold: 1024 } : false,
    // Partner hosts (services/partner-hosts.ts): a request carrying the partner proof gets no
    // socket, whatever its host — the handshake (polling and websocket) is refused.
    allowRequest: (req, done) => done(null, !partnerRawRequest(req))
  })
  _ioRef = io
  // Hub phase 6 (ruling M17): a retired app (moved away by the Hub) takes no new socket; its
  // clients reach the app at its new home after a reload.
  io.use((_socket, next) => (isRetiredSync() ? next(new Error(APP_MOVED)) : next()))
  // …and the ones already open are closed on retire, at the transport (an ordinary drop, like the
  // drain below): their reconnect meets the refusal above, so presence heartbeats stop too.
  const stopRetireClose = onRetired(() => {
    for (const s of io.sockets.sockets.values()) {
      try {
        s.conn.close()
      } catch {
        /* already gone */
      }
    }
  })
  app.addHook('onClose', async () => {
    stopRetireClose()
  })
  // Special permissions: when what someone holds changes (permissions:changed), their sockets'
  // rooms are re-gated at once — a Traffic Map holder who lost core.traffic_map.view leaves
  // watch:traffic-map (services/socket-access.ts roomStillAllowed) instead of watching on.
  let stopPermissionRecheck: (() => void) | null = null
  void import('../services/special-permissions.js')
    .then(({ onPermissionsChanged }) => {
      stopPermissionRecheck = onPermissionsChanged((userIds) => requestAccessRecheck({ userIds }))
    })
    .catch(() => undefined)
  app.addHook('onClose', async () => {
    stopPermissionRecheck?.()
  })
  // Cloud: personal `user:<id>` rooms are per tenant (services/cloud-user-rooms.ts).
  scopeUserRoomsPerTenant(io)
  // #2460 / #2488 / #2779 / #2462 — buffer growth samples and this process's figures for the
  // Realtime console, published to Redis every 10 s so every replica's view merges.
  startSocketHealth(app.redis ?? null)

  const pubClient = new Redis(app.redis.options)
  const subClient = new Redis(app.redis.options)
  // Without listeners ioredis prints "missing 'error' handler" on every reconnect attempt
  // while Redis is away (seen during a staging deploy); log once a minute per client.
  for (const [name, client] of [
    ['pub', pubClient],
    ['sub', subClient]
  ] as const) {
    let lastLog = 0
    client.on('error', (err: Error) => {
      if (Date.now() - lastLog < 60_000) return
      lastLog = Date.now()
      app.log.warn({ err, client: name }, 'Socket.io Redis adapter client error')
    })
  }
  // #2832 / #2838 — the Redis fault seam: latency on the publisher, a partition cuts both.
  chaosRedisClient(pubClient)
  chaosRedisSubscriber(subClient)

  // Redis pub/sub channels ignore the db index, so two APIs on one Redis
  // (pnpm dev:db beside the dev API) would deliver each other's room events.
  // REDIS_CHANNEL_PREFIX keeps them apart; unset = the historic channel names.
  io.adapter(
    createAdapter(pubClient, subClient, {
      key: `${process.env.REDIS_CHANNEL_PREFIX ?? ''}socket.io`,
      // Answers to a fetchSockets go to the asker's own channel, not to every process.
      publishOnSpecificResponseChannel: true
    })
  )
  // Post-mortem 3.3 — SOCKETS=off: publish only. This process decodes no broadcasts and stays
  // out of the request quorum, so a busy request thread never slows another's fetchSockets.
  if (!socketsServed())
    void emitterOnlyAdapter(io.of('/').adapter, subClient, (msg, err) => app.log.warn({ err }, msg))
  // #1730 — byte accounting per room: every broadcast (local or relayed from another replica)
  // writes to its sockets inside adapter.apply, so the room in flight is known there.
  {
    const adapter = io.of('/').adapter as unknown as {
      apply(opts: { rooms?: unknown }, cb: (s: unknown) => void): unknown
    }
    const origApply = adapter.apply.bind(adapter)
    adapter.apply = (opts, cb) => {
      const prev = broadcastRoom
      broadcastRoom = roomsLabel(opts?.rooms)
      noteRoomBroadcast(broadcastRoom)
      try {
        return origApply(opts, cb)
      } finally {
        broadcastRoom = prev
      }
    }
  }
  // presence:changed goes out at most once per window per tenant, carrying every changed id
  // (services/presence-changed.ts; adaptive 2–3 s); the first change of a quiet tenant still
  // goes out at once.
  const presenceChanged = createPresenceChangedCoalescer((tenant, payload) => {
    // Staff sockets never hear partner ids (final review M-5); the event itself still goes out.
    void import('../services/partner/presence.js')
      .then((m) => m.staffPresencePayload(payload))
      .catch(() => ({ user_ids: [] as string[] }))
      .then((p) =>
        emitToSignedIn(tenant, 'presence:changed', p as unknown as Record<string, unknown>)
      )
    // Partner chat: the partner streams keep the ids their organisation may see.
    void import('../services/partner/chat-live.js')
      .then((m) => m.announcePresenceToPartners(payload.user_ids))
      .catch(() => {})
  })
  presenceNoter = (tenant, userId) => presenceChanged.note(tenant, userId)

  // socketId → where in the admin that user is right now (presence map;
  // per-node like recordViewers — same accepted Redis-adapter limitation)
  // Cloud: each entry carries its socket's tenant ('' self-hosted); every reader and every
  // presence-map broadcast sees one tenant's people only.
  const pagePresence = new Map<
    string,
    {
      user: { id: string; name: string }
      path: string
      since: number
      app?: string | null
      tenant: string
    }
  >()

  function presenceSnapshot(tenant: string) {
    return [...pagePresence.values()]
      .filter((p) => p.tenant === tenant)
      .map(({ tenant: _tenant, ...p }) => p)
  }
  /** The tenant's presence-map room, with that tenant's snapshot. */
  function broadcastPresenceMap(tenant: string) {
    io.to(tenantScopedRoom('presence-map', tenant)).emit(
      'presence-map:update',
      presenceSnapshot(tenant)
    )
  }
  // #42 — who else is on this admin page right now (per replica; the caller's tenant).
  pagePresenceReader = (path: string) => {
    const tenant = currentTenantKey()
    const seen = new Map<string, { id: string; name: string; since: number }>()
    for (const p of pagePresence.values()) {
      if (p.path !== path || p.tenant !== tenant) continue
      const cur = seen.get(p.user.id)
      if (!cur || p.since < cur.since) seen.set(p.user.id, { ...p.user, since: p.since })
    }
    return [...seen.values()]
  }

  pageSnapshotReader = (tenant: string) => {
    const out: Array<PageAtData & { socket: string }> = []
    for (const [socket, p] of pagePresence)
      if (p.tenant === tenant) out.push({ ...p, app: p.app ?? null, socket })
    return out
  }

  pagePrefixReader = (prefixes: string[]) => {
    const tenant = currentTenantKey()
    const ids = new Set<string>()
    for (const p of pagePresence.values()) {
      if (p.tenant !== tenant) continue
      if (
        prefixes.some(
          (x) => p.path === x || p.path.startsWith(`${x}/`) || p.path.startsWith(`${x}?`)
        )
      )
        ids.add(p.user.id)
    }
    return [...ids]
  }

  // Journey trail — last persisted journey row per socket, so the next ping
  // (or disconnect) can stamp how long the user stayed on the page.
  const journeyTail = new Map<string, { rowId: number; enteredAt: number }>()

  async function closeJourneyRow(socketId: string) {
    const tail = journeyTail.get(socketId)
    if (!tail) return
    journeyTail.delete(socketId)
    const seconds = Math.round((Date.now() - tail.enteredAt) / 1000)
    try {
      await db('nivaro_admin_journeys')
        .where({ id: tail.rowId })
        .update({ duration_seconds: Math.min(seconds, 8 * 3600) })
    } catch {
      /* journey bookkeeping never breaks sockets */
    }
  }

  async function openJourneyRow(
    socketId: string,
    userId: string,
    path: string,
    app: string | null
  ) {
    try {
      // #1391 — which front end (admin / a portal); skipped until migration 425 lands.
      const withApp = app && (await hasColumn('nivaro_admin_journeys', 'app')) ? { app } : {}
      const [row] = await db('nivaro_admin_journeys')
        .insert({
          user: userId,
          session_id: socketId,
          path,
          entered_at: new Date(),
          ...withApp
        })
        .returning('id')
      const rowId = typeof row === 'object' ? (row as { id: number }).id : row
      journeyTail.set(socketId, { rowId: Number(rowId), enteredAt: Date.now() })
    } catch {
      /* table may not exist mid-migration — skip silently */
    }
  }

  // One co-edit store for every socket of this process (Redis-backed: every replica shares it).
  const coeditDeps = defaultCoeditDeps(app)

  io.on('connection', (socket) => {
    app.log.debug({ socketId: socket.id }, 'Socket connected')
    // Joins still in flight when `catchup` arrives are awaited first (socket-join-tracker.ts).
    const pendingJoins = trackJoins(socket as never)
    // #1104: every inbound event is a counter bump on the Traffic Map's socket lane (no event
    // object, no emit) — the map stays free while nobody watches it.
    noteSocket('connect')
    // M10 — per-socket token buckets (services/socket-rate-limit.ts): generous enough that normal
    // use never meets them; an event over its bucket is dropped, logged at most once a minute.
    const limiter = socketRateLimitOn() ? createSocketLimiter() : null
    let limitLoggedAt = 0
    socket.use((packet, next) => {
      const event = typeof packet?.[0] === 'string' ? packet[0] : 'other'
      noteSocket(event)
      if (limiter && !limiter.allow(event)) {
        if (Date.now() - limitLoggedAt > 60_000) {
          limitLoggedAt = Date.now()
          app.log.warn(
            { socketId: socket.id, event, dropped: limiter.dropped },
            'Socket events over the per-socket rate limit were dropped'
          )
        }
        return
      }
      next()
    })
    socketMeta.set(socket.id, {
      user: null,
      connectedAt: Date.now(),
      rtt: null,
      reconnects: 0,
      app: null,
      version: null,
      transport: socket.conn?.transport?.name ?? null,
      coalesce: false,
      shared_worker: false
    })
    // #1048 — the build report on socket.data too, which fetchSockets() returns from every
    // replica (services/client-versions-cluster.ts): the versions list and "Old versions"
    // refresh read the whole cluster, not this process's tabs only.
    const publishClient = () => {
      const m = socketMeta.get(socket.id)
      if (!m) return
      const data: ClientData = { app: m.app, version: m.version, user: m.user, node: INSTANCE_ID }
      socket.data[CLIENT_DATA_KEY] = data
    }
    // Sticky force refresh (services/sticky-refresh.ts): once signed in AND the tab said which
    // build it runs (either order), send a reload it still owes — a remembered instruction it was
    // not connected for, or a minimum build it is below. Once per socket.
    let obeyed: string[] = []
    let stickyChecked = false
    const checkStickyRefresh = () => {
      const m = socketMeta.get(socket.id)
      if (stickyChecked || !m?.user || !m.version) return
      stickyChecked = true
      const client = { user_id: m.user.id, app: m.app, version: m.version, obeyed }
      void (async () => {
        const t = isMultiTenant() ? await socketTenant(socket) : null
        if (isMultiTenant() && !t) return
        const owed = await refreshOwedOnConnect(
          app.redis ?? null,
          t ? String(t.tenantId || t.slug) : null,
          client
        )
        if (owed && socket.connected) socket.emit('client:force-refresh', owed)
      })().catch((err) => app.log.debug({ err }, 'sticky refresh check failed'))
    }
    socket.conn?.on?.('upgrade', (t: { name?: string }) => {
      const meta = socketMeta.get(socket.id)
      if (meta) meta.transport = t?.name ?? meta.transport
      noteSocketTransport(socket.id, t?.name)
    })
    // Traffic Map (#2263): what the server can see of this connection, for the long-polling list.
    noteSocketOpen(
      socket.id,
      socket.handshake?.headers as Record<string, unknown> | undefined,
      socket.handshake?.address,
      socket.conn?.transport?.name
    )
    socket.once('disconnect', () => noteSocketClose(socket.id))

    // #1732 — which tenant this socket belongs to (cloud), for per-tenant counters.
    let tenantKey: string | null = null
    if (isMultiTenant()) {
      void socketTenant(socket).then((t) => {
        if (!t || !socket.connected) return
        tenantKey = String(t.tenantId || t.slug)
        socket.data.nvrTenantKey = tenantKey
        socket.data.nvrTenantNames = [t.tenantId, t.slug].filter(Boolean).map(String)
        noteTenantSocket(tenantKey, 1, t.slug)
      })
    }
    // #2779 — every inbound event handler registered on this socket from here on is timed
    // (total and event-loop time); an inspected socket also records each call in its ring.
    instrumentHandlers(
      socket,
      () => tenantKey,
      (handler, ms) => {
        if (isInspected(socket.id)) noteInspectedHandler(socket.id, handler, ms)
      }
    )

    // Cloud: shared room names (chat, pulse, presence, watch) are per tenant (tenant-rooms.ts,
    // `t:<tenant>:`). `scopedRoom` resolves the socket's tenant first (null = none: join
    // nothing); `scopedRoomNow` is for leaves and broadcasts after a join resolved it.
    const cloud = isMultiTenant()
    const scopedRoom = async (room: string): Promise<string | null> => {
      if (!cloud) return room
      const t = await socketTenant(socket)
      return t ? tenantScopedRoom(room, String(t.tenantId || t.slug)) : null
    }
    // Before the tenant resolves (cloud) these are null: nothing was joined under a tenant yet,
    // so there is nothing to leave or broadcast — never a shared placeholder room (N6).
    const tenantNow = (): string | null => {
      if (!cloud) return ''
      const key = socket.data.nvrTenantKey
      return typeof key === 'string' && key ? key : null
    }
    const scopedRoomNow = (room: string): string | null => {
      const tenant = tenantNow()
      return tenant == null ? null : tenantScopedRoom(room, tenant)
    }
    const leaveScoped = (room: string) => {
      const name = scopedRoomNow(room)
      if (name) socket.leave(name)
    }

    // #1730 byte accounting + #1681 burst coalescing, at the one place every packet to this
    // socket passes: the client's writeToEngine (broadcasts and direct emits alike).
    const client = socket.client as unknown as {
      writeToEngine(encoded: unknown, opts: Record<string, unknown>): void
    }
    // #2463 chaos, #2760 leak audit, #2477 acks, #2478 replay rooms (services/socket-verify.ts).
    const origWrite = attachSocketVerification(socket, client.writeToEngine.bind(client), {
      rtt: () => socketMeta.get(socket.id)?.rtt ?? null,
      room: () => broadcastRoom
    })
    const sizeOf = (p: unknown) =>
      typeof p === 'string'
        ? Buffer.byteLength(p)
        : p instanceof Uint8Array || p instanceof ArrayBuffer
          ? p.byteLength
          : 0
    let coalescer: Coalescer | null = null
    // #2460 — slow-consumer handling: over the soft limit this socket's room broadcasts are held
    // (one `realtime:stale` names the rooms once it caught up); past the hard limit it is closed
    // with its backlog dropped and its tab reloads on reconnect instead of replaying.
    const buffer: SocketBuffer = trackSocket({
      id: socket.id,
      conn: socket.conn as unknown as EngineConnLike,
      tenant: () => tenantKey,
      info: () => {
        const meta = socketMeta.get(socket.id)
        return {
          user: meta?.user?.name ?? null,
          app: meta?.app ?? null,
          transport: meta?.transport ?? null,
          rooms: socket.rooms
        }
      },
      sendRaw: (encoded) => origWrite(encoded, {}),
      drop: () => {
        try {
          const transport = (
            socket.conn as unknown as {
              transport?: { name?: string; socket?: { terminate?: () => void } }
            }
          ).transport
          if (transport?.name === 'websocket' && transport.socket?.terminate)
            transport.socket.terminate()
          else (socket.conn as unknown as { close(discard?: boolean): void }).close(true)
        } catch {
          socket.disconnect(true)
        }
      },
      onHardLimit: (waiting) => {
        const meta = socketMeta.get(socket.id)
        app.log.warn(
          { socketId: socket.id, waiting, app: meta?.app ?? null },
          'Socket closed: too far behind (slow consumer)'
        )
        void markResync(meta?.user?.id ?? null, meta?.version?.tab ?? null)
      }
    })
    const sendCoalesced = (payload: Record<string, unknown>) => {
      const encoded = encodeEvent('collection:update', payload)
      if (buffer.intercept(encoded, `collection:${String(payload.collection ?? '')}`, false)) return
      recordOutbound(
        'collection:update',
        `collection:${String(payload.collection ?? '')}`,
        sizeOf(encoded),
        tenantKey
      )
      noteRoomDelivery(
        `collection:${String(payload.collection ?? '')}`,
        'collection:update',
        sizeOf(encoded)
      )
      if (isInspected(socket.id))
        noteInspected(
          socket.id,
          'collection:update',
          `collection:${String(payload.collection ?? '')}`,
          sizeOf(encoded)
        )
      origWrite(encoded, {})
      buffer.check()
    }
    client.writeToEngine = (encoded, opts) => {
      const list = Array.isArray(encoded) ? encoded : [encoded]
      const room = broadcastRoom
      for (const p of list) {
        if (buffer.intercept(p, room, !!opts?.volatile)) continue
        if (typeof p === 'string') {
          if (coalescer && !opts?.volatile) {
            const payload = collectionUpdateOf(p)
            if (payload) {
              coalescer.push(payload)
              continue
            }
          }
          recordOutbound(eventNameOf(p) ?? `packet:${p[0] ?? '?'}`, room, sizeOf(p), tenantKey)
          noteRoomDelivery(room, eventNameOf(p) ?? `packet:${p[0] ?? '?'}`, sizeOf(p))
          if (isInspected(socket.id))
            noteInspected(socket.id, eventNameOf(p) ?? `packet:${p[0] ?? '?'}`, room, sizeOf(p))
        } else {
          recordOutbound('binary', room, sizeOf(p), tenantKey)
          noteRoomDelivery(room, 'binary', sizeOf(p))
          if (isInspected(socket.id)) noteInspected(socket.id, 'binary', room, sizeOf(p))
        }
        origWrite(p, opts)
      }
      buffer.check()
    }

    // Zombie socket reaper (#310): a connection that never authenticates is holding a slot for
    // nothing. One that has said nothing at all (no `auth`, no `tenant:join`) goes after
    // SOCKET_AUTH_TIMEOUT_MS (default 5 s — legit clients ask within the first second); one
    // whose sign-in is still on its way (a ws-token mint on a busy API) keeps the old 45 s, so
    // a slow sign-in is never dropped and retried into a loop. A socket admitted to its tenant
    // room by its session cookie (tenant:join, A2) is not a zombie.
    let signInAsked = false
    const isZombie = () =>
      socket.connected && !socketMeta.get(socket.id)?.user && !socket.data.nvrTenantSession
    const quietTimer = setTimeout(() => {
      if (!signInAsked && isZombie()) {
        app.log.debug({ socketId: socket.id }, 'Dropping silent unauthenticated socket')
        socket.disconnect(true)
      }
    }, socketAuthTimeoutMs())
    quietTimer.unref?.()
    const zombieTimer = setTimeout(() => {
      if (isZombie()) {
        app.log.debug({ socketId: socket.id }, 'Dropping unauthenticated socket')
        socket.disconnect(true)
      }
    }, 45_000)
    zombieTimer.unref?.()
    socket.once('disconnect', () => {
      clearTimeout(quietTimer)
      clearTimeout(zombieTimer)
    })

    // RTT sampling for the diagnostics page (#270): app-level ping so we
    // measure the full path our own events travel.
    const rttTimer = setInterval(() => {
      socket.emit('nvr:ping', { t: Date.now() })
    }, 25_000)
    socket.emit('nvr:ping', { t: Date.now() })
    socket.on('nvr:pong', (payload: { t?: number }) => {
      const meta = socketMeta.get(socket.id)
      if (meta && typeof payload?.t === 'number') meta.rtt = Date.now() - payload.t
    })
    // Client self-report: reconnect count + which app (admin/headless host).
    // #1048 — and which build the tab runs (build / api / tab / loaded, see client-version).
    socket.on(
      'client:hello',
      (payload: {
        reconnects?: number
        app?: string
        features?: unknown
        transport?: string
        shared_worker?: boolean
      }) => {
        const meta = socketMeta.get(socket.id)
        if (!meta) return
        if (typeof payload?.reconnects === 'number') meta.reconnects = payload.reconnects
        if (payload?.shared_worker === true) meta.shared_worker = true
        if (typeof payload?.app === 'string') meta.app = payload.app.slice(0, 50)
        noteSocketApp(socket.id, payload?.app)
        // #1681 — opt-in: only a client that understands merged messages gets them, so an older
        // client (a portal on a pinned package) keeps one message per change.
        if (
          Array.isArray(payload?.features) &&
          payload.features.includes('coalesce') &&
          !coalescer
        ) {
          meta.coalesce = true
          coalescer = createCoalescer({
            send: sendCoalesced,
            onCollapse: (n) => noteCoalesced(n, tenantKey)
          })
        }
        const version = clientVersionFromHello(payload)
        if (version.build || version.api || version.tab) meta.version = version
        publishClient()
        const said = (payload as { obeyed?: unknown })?.obeyed
        if (Array.isArray(said))
          obeyed = said
            .slice(0, 30)
            .map((v) => String(v).slice(0, 80))
            .filter(Boolean)
        checkStickyRefresh()
        // #2460 — this tab was closed for falling too far behind: reload, never replay.
        if (meta.user && version.tab) {
          void takeResync(meta.user.id, version.tab).then((owed) => {
            if (!owed || !socket.connected) return
            socket.data.nvrResync = true
            socket.emit('catchup:full', { reason: 'slow-consumer' })
          })
        }
      }
    )

    // #2132 — clock sync: the client stamps its send time, the server answers with its own
    // clock, and the client takes the offset from the midpoint of the round trip.
    socket.on(
      'time:sync',
      (payload: { c?: number }, ack?: (r: { s: number; c: number | null }) => void) => {
        if (typeof ack !== 'function') return
        ack({ s: Date.now(), c: typeof payload?.c === 'number' ? payload.c : null })
      }
    )

    // Missed-event catch-up (#266): client sends its last-seen sequence after
    // (re)joining its rooms; we replay what it missed, or tell it honestly
    // that the window is gone and it should refetch.
    // Cloud: replay runs in the socket's tenant (its journal table), and the
    // socket's rooms are tenant-prefixed, so only its tenant's events return.
    socket.on(
      'catchup',
      inSocketTenant(socket, async (payload: { cursor?: number }) => {
        const cursor = Number(payload?.cursor)
        if (!Number.isFinite(cursor) || cursor < 0) return
        // #2460 — already told to reload (closed as a slow consumer): no replay on top.
        if (socket.data.nvrResync) {
          socket.data.nvrResync = false
          socket.emit('catchup:full', { reason: 'slow-consumer' })
          return
        }
        try {
          // A reconnect re-sends its joins and then this at once: replay once they have landed.
          await joinsSettled(pendingJoins)
          const { replaySince } = await import('../services/event-journal.js')
          const rooms = new Set([...socket.rooms].filter((r) => r !== socket.id))
          const result = await replaySince(cursor, rooms)
          if (result.full) socket.emit('catchup:full', {})
          else socket.emit('catchup:events', { events: result.events })
        } catch (err) {
          app.log.debug({ err }, 'catchup failed')
          socket.emit('catchup:full', {})
        }
      })
    )

    // #2462 — a connected client saw one room's sequence skip: replay that room alone from the
    // last position it had there. Only a room this socket is in; a few per 10 s per socket.
    let roomCatchups = { since: Date.now(), n: 0 }
    socket.on(
      'catchup:room',
      inSocketTenant(
        socket,
        async (payload: { room?: unknown; cursor?: unknown; missed?: unknown }) => {
          const room = typeof payload?.room === 'string' ? payload.room.slice(0, 300) : ''
          const cursor = Number(payload?.cursor)
          if (!room || !Number.isFinite(cursor) || cursor < 0) return
          const now = Date.now()
          if (now - roomCatchups.since > 10_000) roomCatchups = { since: now, n: 0 }
          if (++roomCatchups.n > 10) return
          const scoped = cloud ? scopedRoomNow(room) : room
          if (!scoped || !socket.rooms.has(scoped)) return
          try {
            const { replaySince } = await import('../services/event-journal.js')
            const result = await replaySince(cursor, new Set([scoped]))
            noteRoomGap(
              tenantKey,
              scoped,
              Number(payload?.missed),
              result.full ? 'full' : 'replayed'
            )
            socket.emit('catchup:room:events', { room, full: result.full, events: result.events })
          } catch (err) {
            app.log.debug({ err }, 'room catch-up failed')
            noteRoomGap(tenantKey, scoped, Number(payload?.missed), 'full')
            socket.emit('catchup:room:events', { room, full: true, events: [] })
          }
        }
      )
    )

    // Admin watch rooms (#271 jobs, #276 traffic, #279 monitors).
    const watchGate = createWatchRoomGate()
    // Cloud: every watch room is per tenant. The Traffic Map keeps its store-keyed name
    // (#1132, `watch:traffic-map:<store>`); the others are `t:<tenant>:watch:<room>`
    // (tenant-rooms.ts), the name their emitters use from the tenant's context.
    const watchRoomName = async (room: string): Promise<string | null> => {
      if (!cloud) return `watch:${room}`
      if (room === 'traffic-map') {
        const store = await socketTrafficStore(socket)
        return store ? `watch:traffic-map:${store}` : null
      }
      return scopedRoom(`watch:${room}`)
    }
    const onAdminJoin = async (payload: { room?: string; frames?: unknown }) => {
      const room = payload?.room
      const user = authenticatedUser
      if (!user?.role || typeof room !== 'string' || !WATCH_ROOMS.has(room)) return
      // Self-hosted: no await before the gate, so a quick join + leave keeps its order.
      const name = !cloud ? `watch:${room}` : await watchRoomName(room)
      if (!name) return
      await watchGate.join(
        room,
        async () => {
          // A key limited to named collections never watches the Traffic Map (as its routes).
          if (room === 'traffic-map' && (user as { api_key_scopes?: unknown }).api_key_scopes)
            return false
          const role = await db('nivaro_roles').where({ id: user.role }).first()
          if (role?.admin_access) {
            if (room === 'traffic-map') socket.data.trafficMapHolder = false
            return true
          }
          // Special permission `core.traffic_map.view`: the Traffic Map's live feed only, as a
          // holder (per-frame copies without View-as or the people/security taps).
          if (room !== 'traffic-map') return false
          const { hasPermission } = await import('../services/special-permissions.js')
          const { TRAFFIC_MAP_VIEW } = await import(
            '../services/core-permissions/ai-comms-reports.js'
          )
          const holds = await hasPermission(user, TRAFFIC_MAP_VIEW)
          if (holds) socket.data.trafficMapHolder = true
          return holds
        },
        () => {
          // Post-mortem 3.1: a Traffic Map page that reads `traffic-map:batch` says so on join
          // (traffic-map-batch.ts); one without the flag keeps per-frame events.
          if (room === 'traffic-map')
            socket.data.trafficMapBatch =
              payload?.frames === 'batch' && socket.data.trafficMapHolder !== true
          socket.join(name)
        }
      )
    }
    socket.on('admin:join', inSocketTenant(socket, onAdminJoin))
    const onAdminLeave = (payload: { room?: string }) => {
      const room = payload?.room
      if (typeof room !== 'string' || !WATCH_ROOMS.has(room)) return
      if (!cloud) {
        watchGate.leave(room, () => socket.leave(`watch:${room}`))
        return
      }
      void watchRoomName(room).then((name) => {
        if (name) watchGate.leave(room, () => socket.leave(name))
      })
    }
    // In the socket's tenant: a tenant-prefixed watch room is named from the tenant context.
    socket.on('admin:leave', inSocketTenant(socket, onAdminLeave))

    // Set once `auth` succeeds below; gates authenticated-only handlers
    // (e.g. collection:join) for the lifetime of this socket connection.
    let authenticatedUser: User | null = null
    /** Cloud: an authenticated socket joins its tenant's `all` room, where
     *  tenant-wide notices (owners:changed, access:changed — record-events.ts)
     *  go instead of io.emit (TENANT_ALL_ROOM there). Self-hosted: the plain `all` room, which
     *  carries only signals for fully signed-in sockets (emitToSignedIn: presence:changed) —
     *  an anonymous or access-pending socket never joins it. */
    const joinTenantAllRoom = async () => {
      if (!isMultiTenant()) {
        socket.join(TENANT_ALL_ROOM)
        return
      }
      const t = await socketTenant(socket).catch(() => null)
      if (t) socket.join(tenantScopedRoom('all', t.tenantId || t.slug))
    }

    /**
     * Army 4 B1 — a person still in the new-user flow (services/access-pending.ts) signs a
     * socket in to their OWN rooms only (personal, session / View-as, so notices and sign-out
     * reach it): `authenticatedUser` stays null, so every room join (collection, record, chat,
     * presence, watch, widgets, huddles) is refused as for an anonymous socket, and no presence
     * is written. An API-key socket never stands in the flow.
     */
    const accessPendingSocket = (user: User, bind: SocketBind): Promise<boolean> =>
      accessPendingSignIn(user, bind.kind)
    /** While pending, the socket asks now and then whether access came through, and then signs
     *  in fully — the tab that waited on the Request-access screen keeps this connection. */
    let pendingTimer: ReturnType<typeof setInterval> | null = null
    const stopPendingTimer = () => {
      if (pendingTimer) clearInterval(pendingTimer)
      pendingTimer = null
    }
    socket.once('disconnect', stopPendingTimer)
    /** Sign in, or (access pending) sign in to own rooms only; true = fully signed in. */
    const signInJudged = async (user: User, bind: SocketBind): Promise<boolean> => {
      // Partner hosts: sockets never answer on one (partnerRawRequest), so a socket is always an
      // internal path — a partner account signs no socket in, by any token
      // (services/partner-accounts.ts partnerSignInRefusal).
      if (await partnerSignInRefusal({ host: null, userId: user.id, session: null })) return false
      if (!(await accessPendingSocket(user, bind))) {
        stopPendingTimer()
        signIn(user, bind)
        return true
      }
      signIn(user, bind, true)
      if (!pendingTimer) {
        pendingTimer = setInterval(
          inSocketTenant(socket, async () => {
            if (!socket.connected) return stopPendingTimer()
            const fresh = (await db<User>('nivaro_users')
              .where({ id: user.id, status: 'active' })
              .first()
              .catch(() => undefined)) as User | undefined
            if (!fresh || (await accessPendingSocket(fresh, bind).catch(() => true))) return
            // The partner rule again before a full sign-in (it may have changed meanwhile).
            if (
              await partnerSignInRefusal({ host: null, userId: fresh.id, session: null }).catch(
                () => true
              )
            )
              return stopPendingTimer()
            stopPendingTimer()
            signIn(fresh, bind)
            void markOnline(fresh.id, socket.id)
          }),
          ACCESS_PENDING_RECHECK_MS
        )
        pendingTimer.unref?.()
      }
      return false
    }

    /** Sign the socket in as `user`, bound to what signed it in (#1719). `pending` = own rooms
     *  only (accessPendingSocket). */
    const signIn = (user: User, bind: SocketBind, pending = false) => {
      authenticatedUser = pending ? null : user
      socket.data.nvrBind = bind
      // Who this socket is, for a mark another replica judges per socket (grid presence field
      // readers, fetchSockets). A machine account is never named a reader (review L6).
      socket.data.nvrUserId =
        pending || isMachineViewer(user as { account_kind?: string | null }) ? null : user.id
      const meta = socketMeta.get(socket.id)
      if (meta)
        meta.user = {
          id: user.id,
          name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email
        }
      publishClient()
      checkStickyRefresh()
      // An edit-lock holder whose socket just signed in here is here (audit H1: absence must last).
      noteHolderSeen(String(user.id))
      // Cloud: the tenant's own personal room (sign-in runs inside the socket's tenant context).
      socket.join(ownUserRoom(String(user.id), currentTenantKey()))
      // A revoke publishes to these rooms, which reach the socket on every replica.
      if (bind.kind === 'session') socket.join(sessionRoom(bind.sid))
      else if (bind.kind === 'masq') socket.join(masqRoom(bind.token))
      if (pending) {
        socket.emit('auth:ok', { userId: user.id, access_pending: true })
        return
      }
      void joinTenantAllRoom()
      socket.emit('auth:ok', { userId: user.id })
      // #2450 — the journal position now, so the client's first reconnect can replay from it
      // even when no journaled event reached this socket (a quiet tab had no cursor and missed
      // the gap). The client adopts it only while it holds no cursor of its own.
      void import('../services/event-journal.js')
        .then(({ currentSeq }) => currentSeq())
        .then((seq) => {
          if (seq != null && seq > 0 && socket.connected) socket.emit('catchup:cursor', { seq })
        })
        .catch(() => {})
    }

    // Authenticate the socket via the user's static token, or a short-lived
    // one-time WS token minted by GET /api/auth/ws-token (session-cookie users
    // whose cookie can't ride the cross-origin WS connection). Joins their
    // personal room so real-time notifications can be targeted to them.

    /**
     * Live connections per user. Presence is derived from these rather than from
     * a heartbeat timestamp: the socket knows exactly when someone arrives and
     * leaves, where a timestamp can only be compared against a window — which is
     * why closing a tab used to leave someone "online" for a minute and a
     * backgrounded tab (whose timers the browser throttles) dropped off while
     * still open.
     *
     * A SET of socket ids, not a count, because multiple tabs are normal and one
     * closing must not report the person gone. The set is process-wide
     * (services/presence-sockets.ts); another replica's sockets are asked for on
     * the way out (userHasSocket).
     */

    /**
     * Presence writes must never take down a socket.
     *
     * `changedWhen` narrows the first update to rows whose visible state this write changes;
     * when it matches nothing the row already said so (a second tab, a reconnect inside the
     * online window) — the write still lands (last_seen) but nobody is told.
     * `onInsert` is written only when this write creates the row (the client's beats own those
     * columns afterwards).
     */
    const writePresence = async (
      userId: string,
      patch: Record<string, unknown>,
      changedWhen?: (qb: Knex.QueryBuilder) => void,
      onInsert?: Record<string, unknown>
    ) => {
      // Hub phase 6: a retired app writes no presence (its database is the app's new home's).
      if (isRetiredSync()) return
      try {
        let changed = true
        let updated = 0
        if (changedWhen) {
          updated = await db('user_presence')
            .where({ user_id: userId })
            .where((qb) => void changedWhen(qb))
            .update(patch)
          if (updated === 0) {
            changed = false
            updated = await db('user_presence').where({ user_id: userId }).update(patch)
          }
        } else {
          updated = await db('user_presence').where({ user_id: userId }).update(patch)
        }
        if (updated === 0) {
          changed = true
          await db('user_presence')
            .insert({ user_id: userId, ...onInsert, ...patch })
            .catch(() => {
              // UNIQUE(user_id): another tab won the insert, so update instead.
              return db('user_presence').where({ user_id: userId }).update(patch)
            })
        }
        if (!changed) return
        // Tell every viewer rather than making them poll. This is the whole
        // reason the list can feel instant instead of up to a minute stale.
        // Cloud: the socket's own tenant only (its `all` room); self-hosted: everyone.
        // Coalesced per tenant: a burst of connects is one event with every id.
        const tenant = tenantNow()
        if (tenant != null) presenceChanged.note(tenant, userId)
      } catch (err) {
        app.log.debug({ err, userId }, 'presence write failed')
      }
    }

    /**
     * Realtime audit L9: a socket marks its person online only when it is a person at a screen
     * (or View-as, unchanged). An API-key socket (a script on the SDK realtime client) kept its
     * owner "Online" around the clock, and a machine account's socket listed it as a person.
     */
    const socketMarksPresence = (): boolean =>
      !!authenticatedUser &&
      presenceRole((socket.data.nvrBind as SocketBind | undefined)?.kind, authenticatedUser) !==
        'none'

    const markOnline = async (userId: string, socketId: string) => {
      if (!socketMarksPresence()) return
      addPresenceSocket(userId, socketId)
      const now = new Date()
      // A connection asserts ONLINE-ness only. It must not stamp activity: the
      // socket reconnects on its own (network blips, laptop wake), and treating
      // each reconnect as input reset the idle clock — people flipped from
      // "Idle · 12m" back to bare "Idle" every reconnect. The client's own
      // beats carry is_idle/last_active, the actual input claims.
      // Announced only when the row did not already read as online (offline, or outside the
      // window /presence/online uses) — a reconnect blip inside it tells nobody.
      const onlineSince = new Date(now.getTime() - PRESENCE_ONLINE_WINDOW_MS)
      await writePresence(
        userId,
        {
          is_online: true,
          last_seen: now
        },
        (qb) =>
          void qb
            .where('is_online', false)
            .orWhereNull('last_seen')
            .orWhere('last_seen', '<', onlineSince),
        // A first connection creates the row before the browser's first beat names it: every
        // viewer was told, refetched, and showed "Unknown user" until that beat landed (or
        // for good when it failed). Staging starts every day with an empty table.
        authenticatedUser
          ? {
              display_name:
                [authenticatedUser.first_name, authenticatedUser.last_name]
                  .filter(Boolean)
                  .join(' ') ||
                authenticatedUser.email ||
                null
            }
          : undefined
      )
    }

    const markOffline = async (userId: string, socketId: string) => {
      if (!removePresenceSocket(userId, socketId)) return // other tabs still open here
      // A reconnect (network blip, laptop wake, deploy) usually lands within a few seconds:
      // wait that long before saying they left, so a blip writes nothing and tells nobody —
      // otherwise every reconnect cost an offline AND an online presence:changed.
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, PRESENCE_OFFLINE_GRACE_MS)
        ;(t as { unref?: () => void }).unref?.()
      })
      if (hasPresenceSocket(userId)) return // back on this process
      // A tab on another replica still counts (this socket already left its rooms).
      if (await userHasSocket(io, userId)) return
      await writePresence(userId, { is_online: false, last_seen: new Date() })
    }

    // A live socket keeps last_seen fresh itself. The tab's own beat runs on a
    // page timer, and a hidden idle tab's timers are throttled to about one wake a
    // minute — staging logged 72-73 s gaps against the 70 s online window, so idle
    // people dropped off and came back every minute or two. Server timers are not
    // throttled, and a frozen or closed tab loses its socket (ping timeout), which
    // stops this. Quiet on purpose: last_seen moving changes nobody's list, so no
    // presence:changed broadcast; is_idle/last_active stay the tab's own claims.
    const presenceRefreshTimer = setInterval(
      inSocketTenant(socket, async () => {
        const user = authenticatedUser
        if (!user || !socket.connected || !isPresenceRefreshOwner(user.id, socket.id)) return
        try {
          await db('user_presence')
            .where({ user_id: user.id })
            .update({ is_online: true, last_seen: new Date() })
        } catch (err) {
          app.log.debug({ err, userId: user.id }, 'presence refresh failed')
        }
      }),
      PRESENCE_REFRESH_MS
    )
    presenceRefreshTimer.unref?.()

    const onAuth = async (payload: { token?: string }) => {
      const token = payload?.token?.trim()
      if (!token) return
      try {
        // One-time use, atomically: GETDEL, so two sockets racing one token cannot both sign in.
        const wsValue = (await app.redis.getdel(`ws:token:${token}`)) as string | null
        if (wsValue) {
          // Cloud: a token minted under another tenant signs nothing in here.
          if (!(await mintedForThisTenant(wsValue))) return
          // Bound to what signed in the request that minted it: the session, the View-as, the
          // static token or the named API key. A token with no bind (an older API's bare user
          // id) signs nothing in — the client asks for a new one on its next connect.
          const minted = parseWsTokenValue(wsValue)
          if (!minted.userId || !minted.bind) return
          const bind = minted.bind
          let user = (await db<User>('nivaro_users')
            .where({ id: minted.userId, status: 'active' })
            .first()) as User | undefined
          // An API-key socket carries the key's scopes and row restrictions, like its requests.
          if (user && bind.kind === 'apikey')
            user = (await userWithApiKey(user, bind.id)) ?? undefined
          if (user && (await signInJudged(user, bind))) void markOnline(user.id, socket.id)
          return
        }

        // The realtime tier (no partner account check) with partner hosts configured: no direct
        // View-as or static token sign-in (services/partner-accounts.ts directTokenSignInRefused;
        // onAuth runs inside the socket's app, inSocketTenant).
        if (await directTokenSignInRefused()) return

        // Masquerade token (nvm_) — resolves to the target user; NOT one-time,
        // lives as long as the Redis masq:<token> entry the auth route minted.
        if (token.startsWith('nvm_')) {
          const raw = await app.redis.get(`masq:${token}`)
          if (!raw) return
          const payloadIds = JSON.parse(raw) as { user_id?: string; admin_id?: string }
          if (!(await mintedForThisTenant(raw))) return
          // Same rule as HTTP: the admin who started the View-as must still be an active admin.
          if (!(await issuingAdminStillAdmin(payloadIds.admin_id))) return
          const user = await db<User>('nivaro_users')
            .where({ id: payloadIds.user_id, status: 'active' })
            .first()
          if (user) {
            touchMasqueradeMarker(app.redis, String(user.id), payloadIds.admin_id)
            if (await signInJudged(user, { kind: 'masq', token }))
              void markOnline(user.id, socket.id)
          }
          return
        }

        const user = await db<User>('nivaro_users')
          .where({ static_token: token, status: 'active' })
          .first()
        if (user) await signInJudged(user, { kind: 'token', tokenHash: sha(token) })
      } catch (err) {
        app.log.warn({ err }, 'Socket auth failed')
      }
    }
    // A ws-token / View-as entry signs this socket in only on the tenant it was minted under
    // (wsEntryMintedForTenant, below the plugin).
    const mintedForThisTenant = (raw: string): Promise<boolean> =>
      wsEntryMintedForTenant(raw, cloud, () => socketTenant(socket))

    // Cloud: auth runs in the socket's tenant context (#1132); self-hosted: unchanged.
    socket.on('auth', (payload: { token?: string }) => {
      signInAsked = true
      return inSocketTenant(socket, onAuth)(payload)
    })

    // Cloud: only the tenant this socket's host resolved to (any other tenant's room would
    // hand this socket that tenant's broadcasts); self-hosted there are no tenants to cross.
    // Signed-in sockets, or (A2) a same-origin socket whose handshake carries a live session
    // cookie — a UI bundle that only listens to its tenant room (the cloud billing bundle) has
    // no ws token to sign in with. Such a socket gets this room and nothing else, and sits in
    // its session's room so a sign-out closes it like any other.
    socket.on(
      'tenant:join',
      inSocketTenant(socket, async (tenantId: string) => {
        if (typeof tenantId !== 'string' || tenantId.length === 0) return
        signInAsked = true
        if (isMultiTenant()) {
          const t = await socketTenant(socket)
          if (!t || ![t.tenantId, t.slug].map(String).includes(tenantId)) return
        }
        if (!authenticatedUser) {
          const viaCookie = await handshakeSessionUser(socket, app.redis ?? null)
          if (!viaCookie || !socket.connected) return
          socket.data.nvrTenantSession = true
          socket.join(sessionRoom(viaCookie.sid))
        }
        socket.join(`tenant:${tenantId}`)
        socket.emit('tenant:joined', { tenantId })
      })
    )

    /**
     * Idle flips arrive as they happen instead of riding the next heartbeat,
     * so going idle and coming back are both seen within a second rather than
     * up to half a minute later — the lag is most of what made this feel
     * inconsistent. Gated on auth: presence is an identity claim.
     */
    socket.on('presence:idle', (payload: { idle?: boolean }) => {
      if (!authenticatedUser || !socketMarksPresence()) return
      const idle = payload?.idle === true
      const now = new Date()
      void writePresence(
        authenticatedUser.id,
        {
          is_idle: idle,
          last_seen: now,
          // Coming back IS the activity; going idle must not stamp it, or the
          // server's own staleness check would read the person as just-active.
          ...(idle ? {} : { last_active: now })
        },
        // Realtime audit L12: tell the Online lists only when what they show moves
        // (presenceRowIdle) — every tab hide/show used to poke every list in the tenant.
        presenceIdleChangedWhen(idle, now)
      )
    })

    // Signed-in sockets only: an anonymous connection must not sit in any room.
    // `presence:admin` carries every session row (IP, device) — administrators only.
    socket.on(
      'presence:join',
      inSocketTenant(socket, async (roomId: string) => {
        const user = authenticatedUser
        if (!user || typeof roomId !== 'string' || !roomId) return
        if (roomId === 'admin') {
          const role = user.role
            ? await db('nivaro_roles')
                .where({ id: user.role })
                .first('admin_access')
                .catch(() => null)
            : null
          if (!role?.admin_access || authenticatedUser !== user) return
        }
        const name = await scopedRoom(`presence:${roomId.slice(0, 200)}`)
        if (name) socket.join(name)
      })
    )
    socket.on('presence:leave', (roomId: string) => {
      if (typeof roomId === 'string') leaveScoped(`presence:${roomId}`)
    })
    // Requires an authenticated socket (via `auth` above) AND read access to
    // the specific collection — mirrors the `can(user, 'read', collection)`
    // check every REST/GraphQL/items read path already enforces. Rejects
    // silently (no error emit) to match this handler's existing minimal-
    // feedback style; the client just never receives collection:update events.
    // Chat rooms are joined individually and gated by the SAME canSeeRoom the
    // REST routes use — a socket must not become a way to observe a room you
    // cannot read. Rejects silently, matching collection:join's posture.
    // Cloud: in the socket's tenant (its chat tables), into the tenant's room name.
    socket.on(
      'chat:join',
      inSocketTenant(socket, async (payload: { room?: string }) => {
        const room = payload?.room
        if (typeof room !== 'string' || room.length === 0) return
        const user = authenticatedUser
        if (!user) return
        try {
          if (!(await canSeeRoom(user, room))) return
          const name = await scopedRoom(`chat:${room}`)
          if (name) socket.join(name)
          // The typing audience (services/chat-typing.ts): people at a screen only, never a
          // machine account or an API-key socket (realtime gaps P2/P9/P10).
          const typing = await scopedRoom(chatTypingRoomName(room))
          if (
            typing &&
            presenceRole((socket.data.nvrBind as SocketBind | undefined)?.kind, user) !== 'none'
          )
            socket.join(typing)
        } catch (err) {
          app.log.warn({ err, room }, 'chat:join visibility check failed')
        }
      })
    )

    socket.on('chat:leave', (payload: { room?: string }) => {
      const room = payload?.room
      if (typeof room !== 'string' || !room) return
      leaveScoped(`chat:${room}`)
      leaveScoped(chatTypingRoomName(room))
    })

    // "X is typing…" (services/chat-typing.ts): to the room's typing audience, from a person on
    // their own sign-in who sits in it (canSeeRoom at chat:join, re-checked on access changes).
    const chatTypingThrottle = createChatTypingThrottle()
    socket.on('chat:typing', (payload: unknown) => {
      const user = authenticatedUser
      const signal = parseChatTyping(payload)
      if (!user || !signal) return
      if (presenceRole((socket.data.nvrBind as SocketBind | undefined)?.kind, user) !== 'viewer')
        return
      const name = scopedRoomNow(chatTypingRoomName(signal.room))
      if (!name || !socket.rooms.has(name) || !chatTypingThrottle(signal)) return
      socket.to(name).emit('chat:typing', {
        room: signal.room,
        state: signal.state,
        user: { id: user.id, name: displayName(user).slice(0, 80) }
      })
      // Partner chat: staff typing in an outside room reaches the organisation's streams.
      if (signal.room.startsWith('ch:out-'))
        void import('../services/partner/chat-live.js')
          .then((m) => m.announceOutsideTyping(signal.room, String(user.id), signal.state))
          .catch(() => {})
    })

    // #2457 — huddles: WebRTC signalling in a chat room, gated by canSeeRoom on every signal.
    registerHuddle(
      io,
      socket,
      () => authenticatedUser,
      { scopedRoom, scopedRoomNow, tenantNow },
      fullHuddleDeps(app)
    )
    // #2854 #2855 — huddle notes and Follow me, beside the signalling.
    registerHuddleCollab(
      io,
      socket,
      () => authenticatedUser,
      { scopedRoom, scopedRoomNow, tenantNow },
      defaultHuddleCollabDeps(app)
    )
    // Realtime round 3 item 8 — co-editing long text: live merged typing + cursors per field,
    // gated by the record read gate and the field's read / write permission.
    registerCoedit(io, socket, () => authenticatedUser, { scopedRoom, tenantNow }, coeditDeps)
    // #1399 — watch a session replay together (admin-only replay:<key> rooms).
    registerReplayWatch(io, socket, () => authenticatedUser)
    // Realtime idea 24 — a support ticket's live screen share: frames judged per watcher socket.
    registerScreenShare(
      io,
      socket,
      () => authenticatedUser,
      { tenantNow },
      defaultScreenShareDeps(app.redis as unknown as ShareRedis, (ticket, user, text, action) =>
        logTicketEvent(ticket, user, text, undefined, action)
      )
    )
    // Who is editing on a budget / planning grid (realtime round 8, item 22).
    registerGridPresence(io, socket, () => authenticatedUser)
    // #1675 — pushed dashboard/report widgets, computed as this socket's sign-in, sent to it alone.
    registerWidgetLive(socket, () => authenticatedUser)

    /** Cloud: collection rooms are per tenant (tenant-rooms.ts) — journaled
     *  events from a tenant's context go to `t:<tenant>:collection:<c>`. A cloud
     *  socket with no resolvable tenant joins nothing. Self-hosted: unchanged. */
    const collectionRoom = async (collection: string): Promise<string | null> => {
      if (!isMultiTenant()) return `collection:${collection}`
      const t = await socketTenant(socket)
      return t ? tenantScopedRoom(`collection:${collection}`, t.tenantId || t.slug) : null
    }
    socket.on(
      'collection:join',
      inSocketTenant(socket, async (payload: { collection?: string }) => {
        const collection = payload?.collection
        if (typeof collection !== 'string' || collection.length === 0) return
        const user = authenticatedUser
        if (!user) return
        // A real collection name only: `orders:5` would name another room kind.
        if (!(await isKnownCollection(collection))) return
        try {
          // can(read), shared for a few seconds across this person's tabs (reconnect burst).
          const allowed = await collectionJoinAllowed(
            user,
            collection,
            (socket.data.nvrBind as SocketBind | undefined) ?? null
          )
          const room = allowed ? await collectionRoom(collection) : null
          if (room) socket.join(room)
        } catch (err) {
          app.log.warn({ err, collection }, 'collection:join permission check failed')
        }
      })
    )
    socket.on('collection:leave', async (payload: { collection?: string }) => {
      const collection = payload?.collection
      if (typeof collection !== 'string' || collection.length === 0) return
      // Self-hosted: leave at once (no await), as before.
      if (!isMultiTenant()) socket.leave(`collection:${collection}`)
      else {
        const room = await collectionRoom(collection)
        if (room) socket.leave(room)
      }
    })
    // ── Live operations pages (services/ops-live.ts) ────────────────────────
    // `ops:join {topic}` — an allowlisted topic, gated like the route that serves the
    // same page (admin topics check the role at join, through the same ordered gate the
    // watch rooms use so a quick join + leave cannot leave a socket behind).
    const opsRoomOf = async (topic: string): Promise<string | null> => {
      if (!isMultiTenant()) return opsRoom(topic, '')
      const t = await socketTenant(socket)
      return t ? opsRoom(topic, t.tenantId || t.slug) : null
    }
    const displayName = (u: User) =>
      [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
    const broadcastTopicViewers = (topic: string, room: string) => {
      io.to(room).emit('ops:changed', { topic, viewers: topicViewers(room), at: Date.now() })
    }
    /**
     * Realtime audit M5: ticket / issue / layout / list presence lists only a person at a screen.
     * A machine account or an API-key socket still joins the room to hear, but is never listed
     * and sends no signals. View-as is unchanged (Rob, 2026-11-18).
     */
    const topicListsSocket = (): boolean =>
      presenceRole((socket.data.nvrBind as SocketBind | undefined)?.kind, authenticatedUser) !==
      'none'
    socket.on(
      'ops:join',
      inSocketTenant(socket, async (payload: { topic?: string }) => {
        const spec = opsTopicGate(payload?.topic)
        const user = authenticatedUser
        if (!spec || !user) return
        try {
          const room = await opsRoomOf(spec.topic)
          if (!room) return
          // "Who else has this list open" (list-viewer-topics.ts): readers announce, only
          // administrators join the room — the names reach administrators and nobody else.
          if (spec.gate === 'viewers') {
            let plan = { listen: false, announce: false }
            await watchGate.join(
              `ops:${spec.topic}`,
              async () => {
                const role = user.role
                  ? await db('nivaro_roles').where({ id: user.role }).first('admin_access')
                  : null
                const isAdmin = !!role?.admin_access
                plan = listViewerJoinPlan({
                  isAdmin,
                  viewAs: (socket.data.nvrBind as SocketBind | undefined)?.kind === 'masq',
                  mayRead: await mayReadListTopic(user, spec.topic, isAdmin)
                })
                return plan.listen || plan.announce
              },
              () => {
                if (plan.listen) socket.join(room)
                if (plan.announce && topicListsSocket())
                  addTopicViewer(room, socket.id, { id: user.id, name: displayName(user) })
                broadcastTopicViewers(spec.topic, room)
              }
            )
            return
          }
          await watchGate.join(
            `ops:${spec.topic}`,
            async () => {
              if (spec.gate === 'auth') return true
              if (spec.gate === 'issue')
                return await canJoinIssueTopic(user, Number(spec.topic.split(':')[1]))
              // rt4 #18 — a dashboard / report the person may open (owner, shared, admin).
              if (spec.gate === 'dashboard' || spec.gate === 'report') {
                const role = user.role
                  ? await db('nivaro_roles').where({ id: user.role }).first('admin_access')
                  : null
                const { canFollowSharedView } = await import('../services/config-watch.js')
                return await canFollowSharedView(
                  spec.gate,
                  spec.topic.slice(spec.topic.indexOf(':') + 1),
                  { id: String(user.id), role: user.role ?? null },
                  !!role?.admin_access
                )
              }
              if (!user.role) return false
              const role = await db('nivaro_roles').where({ id: user.role }).first()
              const isAdmin = !!role?.admin_access
              if (spec.gate === 'ticket')
                return await canJoinTicketTopic(user, Number(spec.topic.split(':')[1]), isAdmin)
              return isAdmin
            },
            () => {
              socket.join(room)
              if (isPresenceTopic(spec.topic) && topicListsSocket()) {
                addTopicViewer(room, socket.id, { id: user.id, name: displayName(user) })
                broadcastTopicViewers(spec.topic, room)
              }
            }
          )
        } catch (err) {
          app.log.warn({ err, topic: spec.topic }, 'ops:join check failed')
        }
      })
    )
    socket.on('ops:leave', (payload: { topic?: string }) => {
      const spec = opsTopicGate(payload?.topic)
      if (!spec) return
      const leaveTopic = (room: string) => {
        socket.leave(room)
        if (removeTopicViewer(room, socket.id)) broadcastTopicViewers(spec.topic, room)
      }
      if (!isMultiTenant()) {
        // Self-hosted: no await, so a quick join + leave keeps its order.
        watchGate.leave(`ops:${spec.topic}`, () => leaveTopic(opsRoom(spec.topic, '')))
        return
      }
      void opsRoomOf(spec.topic).then((room) => {
        if (room) watchGate.leave(`ops:${spec.topic}`, () => leaveTopic(room))
      })
    })
    // Who is on a ticket or issue page (names only), and who is replying. The sender must
    // already sit in the topic's room, so a signal reaches only people who passed its gate.
    type OpsSignalPayload = { topic?: string; kind?: string; state?: string; target?: unknown }
    socket.on(
      'ops:signal',
      inSocketTenant(socket, async (payload: OpsSignalPayload) => {
        const spec = opsTopicGate(payload?.topic)
        const user = authenticatedUser
        const state = cleanSignalState(payload?.state)
        if (!spec || !user || !state || !isPresenceTopic(spec.topic)) return
        // Realtime audit M5: a machine account or API-key socket sends no "replying" / selection.
        if (!topicListsSocket()) return
        // Layout editor (#2651): what this person has selected rides their viewer entry,
        // so a late joiner gets everyone's selection with the viewer list.
        if (payload?.kind === 'select' && isSelectionTopic(spec.topic)) {
          const room = await opsRoomOf(spec.topic)
          if (!room || !socket.rooms.has(room)) return
          const target = state === 'start' ? cleanSelectionKey(payload.target) : null
          if (setTopicViewerSelection(room, socket.id, target))
            broadcastTopicViewers(spec.topic, room)
          return
        }
        if (!TOPIC_SIGNAL_KINDS.has(String(payload?.kind))) return
        const room = await opsRoomOf(spec.topic)
        if (!room || !socket.rooms.has(room)) return
        socket.to(room).emit('ops:changed', {
          topic: spec.topic,
          signal: { kind: payload.kind, state, user: { id: user.id, name: displayName(user) } },
          at: Date.now()
        })
      })
    )
    // ── Record presence v2 — viewer avatars + field editing indicators ──────
    // Room per record; viewer lists live in a module-level map (single-node
    // fidelity — with the Redis adapter, cross-node lists degrade gracefully
    // to per-node views, same accepted limitation as presence:join rooms).
    // A socket may sit in SEVERAL record rooms at once (a frontend with a
    // record tab strip keeps every open record mounted). `joinedRecordRoom`
    // is the most recent join — the fallback target for clients that don't
    // say which record an event belongs to; `joinedRecordRooms` is the full
    // set, and events that name their record route to that room.
    let joinedRecordRoom: string | null = null
    const joinedRecordRooms = new Set<string>()
    // Cloud: record rooms are `t:<tenant>:record:<c>:<id>` (tenant-rooms.ts) — record ids
    // repeat across tenants' databases. Set by the first record:join (its tenant resolved);
    // '' self-hosted, where room names are unchanged.
    let recordTenant = ''
    const recordRoom = (collection: string, item: unknown) =>
      tenantScopedRoom(`record:${collection}:${String(item)}`, recordTenant)
    /** The room an event targets: the named record when the socket is in it,
     *  else the last joined room. Null = not in any record room. */
    const roomFor = (payload?: { collection?: string; item?: unknown }): string | null => {
      if (payload && typeof payload.collection === 'string' && payload.item != null) {
        const named = recordRoom(payload.collection, payload.item)
        if (joinedRecordRooms.has(named)) return named
      }
      return joinedRecordRoom
    }

    // The payload names its record: a client with several record tabs mounted
    // (a host that keeps every open tab alive) sits in several rooms at once,
    // and a bare `{viewers}` was applied by EVERY tab's hook — two people
    // sharing one background tab each saw the other "also viewing" the record
    // they actually had open (2026-09-14).
    const broadcastViewers = (room: string) => emitRecordViewers(io, room, false)
    /** `{collection, item}` of a record room, so a record-room event names its record and a
     *  client holding several records on one socket (#2475) can route it. */
    const recordOf = (room: string | null): { collection: string | null; item: string | null } => {
      const m = room ? /^record:(.+):([^:]+)$/.exec(splitTenantRoom(room).room) : null
      return { collection: m?.[1] ?? null, item: m?.[2] ?? null }
    }
    /** What this socket is to record rooms (services/record-viewing.ts): a listed viewer, a
     *  View-as audience (P3) or nothing at all (machine account / API key, P9). */
    const roleOf = (user: User | null) =>
      presenceRole((socket.data.nvrBind as SocketBind | undefined)?.kind, user)
    /** Is this socket a listed viewer of the room? Only a viewer may say it is in a field,
     *  typing, uploading or pointing — never a View-as, machine or API-key socket. */
    const isViewerIn = (room: string) => recordViewers.get(room)?.has(socket.id) === true
    // P1 — this socket's tabs away (hidden / idle) per record, and the timers that take a
    // viewer off the lists when the grace runs out.
    const visibility = new RecordVisibilityBook()
    /** Apply an away-state to this socket's entry in a joined room; re-tell the room when the
     *  person drops off the list or comes back onto it. */
    const applyVisibility = (room: string, hiddenAt: number | undefined) => {
      const entry = recordViewers.get(room)?.get(socket.id)
      const { collection, item } = recordOf(room)
      if (!entry || !collection || item == null) return
      const was = viewingNow(entry)
      entry.hiddenAt = hiddenAt
      if (hiddenAt == null) {
        visibility.disarm(collection, item)
        if (!was) broadcastViewers(room)
        return
      }
      armLapse(room, collection, item, hiddenAt)
      if (was && !viewingNow(entry)) broadcastViewers(room)
    }
    /** Re-tell the room when this socket's grace after `hiddenAt` runs out (if still away). */
    const armLapse = (room: string, collection: string, item: string, hiddenAt: number) =>
      visibility.arm(collection, item, hiddenAt, () => {
        const cur = recordViewers.get(room)?.get(socket.id)
        if (cur && cur.hiddenAt === hiddenAt && joinedRecordRooms.has(room)) broadcastViewers(room)
      })
    /** The other sockets viewing a record room (this process + the realtime board). */
    const otherViewers = (room: string) =>
      relayViewers(
        recordViewers.get(room)?.entries() ?? [],
        (sid) => socketBindKind(io, sid),
        boardPeerViewers(room)
      ).filter((v) => v.socket !== socket.id)
    /** "X is editing <field>" (user) / "stopped" (null) — to the readers of that field among the
     *  record's viewers only, per socket (review 2026-11-14 L4: a field name is for its readers;
     *  services/field-change-relay.ts fieldNameDelivery). */
    const emitFieldMark = inSocketTenant(
      socket,
      async (room: string, field: string, who: { id: string; name: string } | null) => {
        const record = recordOf(room)
        if (!record.collection) return
        const viewers = otherViewers(room)
        if (viewers.length === 0) return
        const to = await fieldNameDelivery(viewers, record.collection, field).catch(
          () => [] as string[]
        )
        if (to.length) io.to(to).emit('field:editing', { ...record, field, user: who })
      }
    )
    // "X is editing this field" marks this socket holds (services/field-focus.ts): cleared
    // for co-viewers on leave and disconnect (via leaveOneRoom) and when they lapse.
    const announceBlur = (room: string, field: string) => void emitFieldMark(room, field, null)
    const uploads = uploadTracker()
    const relayUpload = inSocketTenant(socket, (r: UploadReport) => {
      const user = authenticatedUser
      if (!user) return
      const record = recordOf(r.room)
      const me = String(user.id).toLowerCase()
      const viewers = otherViewers(r.room).filter((v) => v.id.toLowerCase() !== me)
      if (viewers.length === 0 || !record.collection) return
      const who = { id: user.id, name: displayName(user) }
      // The event names the field: its readers only (L4); a failure tells nobody.
      void uploadNameDelivery(viewers, record.collection, r.field)
        .catch(() => ({ valueTo: [] as string[], nameTo: [] as string[] }))
        .then((d) => {
          if (d.valueTo.length)
            io.to(d.valueTo).emit('record:uploading', uploadEvent(r, record, who, true))
          if (d.nameTo.length)
            io.to(d.nameTo).emit('record:uploading', uploadEvent(r, record, who, false))
        })
    })
    const focusMarks = fieldFocusTracker({
      ttlMs: FIELD_FOCUS_TTL_MS,
      max: FIELD_FOCUS_MAX,
      onLapse: announceBlur
    })
    const leaveOneRoom = (room: string) => {
      for (const field of focusMarks.releaseRoom(room)) announceBlur(room, field)
      // rt9 #9: an upload still running here ends for the others (no chip left spinning).
      for (const r of uploads.drop(room)) void relayUpload(r)
      joinedRecordRooms.delete(room)
      if (joinedRecordRoom === room) joinedRecordRoom = [...joinedRecordRooms].pop() ?? null
      socket.leave(room)
      socket.leave(viewersRoomName(room))
      const left = recordOf(room)
      if (left.collection && left.item != null) visibility.forget(left.collection, left.item)
      const map = recordViewers.get(room)
      if (map) {
        map.delete(socket.id)
        if (map.size === 0) recordViewers.delete(room)
      }
      broadcastViewers(room)
    }
    /** No payload (legacy clients, disconnect) = leave every record room. A
     *  named record leaves only that one, so a closed tab doesn't drop the
     *  tabs still open. */
    const leaveRecordRoom = (payload?: { collection?: string; item?: unknown }) => {
      if (payload && typeof payload.collection === 'string' && payload.item != null) {
        const named = recordRoom(payload.collection, payload.item)
        if (joinedRecordRooms.has(named)) leaveOneRoom(named)
        return
      }
      for (const room of [...joinedRecordRooms]) leaveOneRoom(room)
    }

    // Comment typing (#263): "X is writing a note…" relayed to co-viewers of
    // the same record. Ephemeral — no persistence, room members only. The name is the
    // signed-in person's own, never the client's claim. Older clients send this; newer ones
    // send `record:signal` kind 'note', which the same relay serves.
    socket.on('comment:typing', (payload: { collection?: string; item?: string }) => {
      const { collection, item } = payload ?? {}
      if (!collection || !item || !authenticatedUser) return
      // Only a co-viewer may say they are typing: the sender must sit in the record's room.
      const room = recordRoom(collection, item)
      // A listed viewer only (never View-as / machine / API key), to the presence audience.
      if (!joinedRecordRooms.has(room) || !isViewerIn(room)) return
      const name = displayName(authenticatedUser).slice(0, 80)
      const audience = viewersRoomName(room)
      socket.to(audience).emit('record:comment-typing', { collection, item, user_name: name })
      socket.to(audience).emit('record:signal', {
        collection,
        item: String(item),
        kind: 'note',
        state: 'start',
        user: { id: authenticatedUser.id, name }
      })
    })
    // Signals on a record (a note being written #1721, a transition dialog open #1722):
    // names only, to sockets already admitted to the record's room by the read gate.
    // Realtime round 2: a note typed on ONE field's comment thread carries `field`, and goes
    // only to the room's people who may read that field (services/field-signal-gate.ts).
    const fieldSignalAt = new Map<string, number>()
    const relayFieldSignal = inSocketTenant(
      socket,
      async (room: string, field: string, collection: string, out: Record<string, unknown>) => {
        const sender = authenticatedUser
        if (!sender) return
        // A typist repeats `start` every few seconds; more often than once a second is noise.
        const key = `${room}\u0001${field}`
        const now = Date.now()
        if (out.state === 'start' && now - (fieldSignalAt.get(key) ?? 0) < 1000) return
        fieldSignalAt.set(key, now)
        if (fieldSignalAt.size > 50) fieldSignalAt.clear()
        if (!(await mayReadSignalField(String(sender.id), collection, field))) return
        const viewers = [
          ...[...(recordViewers.get(room) ?? new Map()).entries()].map(([sid, v]) => ({
            socket: sid,
            id: v.id
          })),
          ...boardPeerViewers(room).map((v) => ({ socket: v.socket, id: v.id }))
        ]
        const targets = await fieldSignalSockets(viewers, socket.id, (uid) =>
          mayReadSignalField(uid, collection, field)
        )
        for (const sid of targets) io.to(sid).emit('record:signal', { ...out, field })
      }
    )
    socket.on(
      'record:signal',
      (payload: {
        collection?: string
        item?: unknown
        kind?: string
        state?: string
        field?: unknown
      }) => {
        const { collection, item } = payload ?? {}
        const state = cleanSignalState(payload?.state)
        if (!collection || item == null || !authenticatedUser || !state) return
        if (!RECORD_SIGNAL_KINDS.has(String(payload?.kind))) return
        const room = recordRoom(collection, item)
        if (!joinedRecordRooms.has(room) || !isViewerIn(room)) return
        const out = {
          collection,
          item: String(item),
          kind: payload.kind,
          state,
          user: { id: authenticatedUser.id, name: displayName(authenticatedUser).slice(0, 80) }
        }
        if (payload?.field != null) {
          const field = payload.kind === 'note' ? cleanSignalField(payload.field) : null
          if (field) void relayFieldSignal(room, field, collection, out)
          return
        }
        socket.to(viewersRoomName(room)).emit('record:signal', out)
      }
    )
    const onRecordJoin = async (payload: { collection?: string; item?: string }) => {
      const { collection, item } = payload ?? {}
      const user = authenticatedUser
      if (!user || typeof collection !== 'string' || !collection || item == null) return
      // The record read gate (role, row filter, user scopes) — the same answer GET /items gives:
      // a record the person cannot open is not a room they may sit in (#1720).
      if (!(await canSeeRecordRoom(user, collection, String(item)))) return
      if (isMultiTenant()) {
        const t = await socketTenant(socket)
        if (!t) return
        recordTenant = t.tenantId || t.slug
      }
      const room = recordRoom(collection, item)
      joinedRecordRoom = room
      joinedRecordRooms.add(room)
      socket.join(room)
      // A machine account (integration, bot, service) or an API-key socket is never a
      // co-viewer: not listed, and never sent anyone's presence, typing or field marks
      // (review 2026-11-14 L6, P9) — it stays out of the audience room. A View-as socket (P3)
      // hears the room's presence but is never listed as the person.
      const role = roleOf(user)
      if (role !== 'none') socket.join(viewersRoomName(room))
      if (role === 'viewer') {
        let map = recordViewers.get(room)
        if (!map) {
          map = new Map()
          recordViewers.set(room, map)
        }
        // P1 — an away-state reported before this (async, gated) join finished still counts.
        const hiddenAt = visibility.hiddenAtOf(collection, String(item))
        map.set(socket.id, { id: user.id, name: displayName(user), hiddenAt })
        // Still inside the grace: re-tell the room when it runs out. Already past it: the one
        // broadcast below already leaves this socket off the list.
        if (hiddenAt != null && viewingNow({ hiddenAt }))
          armLapse(room, collection, String(item), hiddenAt)
        broadcastViewers(room)
      } else if (role === 'audience') {
        // The current list for a View-as socket (its join is never a change anyone hears).
        const m = recordViewers.get(room)
        socket.emit('record:viewers', {
          collection,
          item: String(item),
          viewers: [
            ...activeViewers(m?.values()),
            ...boardPeerViewersNow(room).map(({ id, name }) => ({ id, name }))
          ]
        })
      }
      // rt8 #21 — agents working on the record right now (their marks outlive no one's join).
      void agentSnapshot(app.redis, room)
        .then((agents) => {
          if (agents.length && joinedRecordRooms.has(room) && role !== 'none')
            socket.emit('record:agents', { collection, item: String(item), agents })
        })
        .catch(() => {})
    }
    // Cloud: in the socket's tenant, so the gate reads that tenant's database.
    socket.on('record:join', inSocketTenant(socket, onRecordJoin))
    // P1 — the tab holding a record went away (hidden / idle) or came back.
    socket.on('record:visibility', (payload: unknown) => {
      const v = parseRecordVisibility(payload)
      if (!v || !authenticatedUser) return
      const hiddenAt = visibility.note(v)
      const room = recordRoom(v.collection, v.item)
      if (joinedRecordRooms.has(room)) applyVisibility(room, hiddenAt)
    })
    socket.on('record:leave', (payload?: { collection?: string; item?: unknown }) =>
      leaveRecordRoom(payload)
    )

    // ── Presence on list rows (#2486) ───────────────────────────────────────
    // A list watches the rows on its page; viewer changes arrive as `presence:rows` instead
    // of a 30 s count poll. Gated per RECORD by the record read gate (role, row filter, user
    // scopes — the record:join answer, one batched read per message), so guessed ids of rows
    // the person cannot open are never watched; capped per socket; ids only.
    const watchedRows = new Set<string>()
    let watcherIsAdmin: Promise<boolean> | null = null
    const onPresenceWatch = async (payload: { collection?: string; items?: unknown }) => {
      const user = authenticatedUser
      const collection = payload?.collection
      if (!user || typeof collection !== 'string' || !collection) return
      // Machine accounts and API-key sockets never receive presence (P9).
      if (roleOf(user) === 'none') return
      const asked = parseWatchItems(payload?.items)
      if (asked.length === 0 || watchedRows.size + asked.length > PRESENCE_WATCH_MAX) return
      watcherIsAdmin ??= db('nivaro_roles')
        .where({ id: user.role })
        .first('admin_access')
        .then((role) => !!role?.admin_access)
        .catch(() => false)
      const items = await visibleRecordIds(user, collection, asked, await watcherIsAdmin)
      if (items.length === 0) return
      if (isMultiTenant() && !recordTenant) {
        const t = await socketTenant(socket)
        if (!t) return
        recordTenant = t.tenantId || t.slug
      }
      // The current state, so a page shows who is there without waiting for a change — an
      // empty list too (P4): after a reconnect the page may still show people who left while
      // it was away, and only this answer clears them. One message for the whole watch
      // (`rows`: item → user ids); changes later still arrive one row at a time.
      const rows: Record<string, string[]> = {}
      for (const item of items) {
        const room = recordRoom(collection, item)
        const watch = rowsRoomName(room)
        if (!watchedRows.has(watch)) {
          watchedRows.add(watch)
          socket.join(watch)
        }
        rows[item] = distinctViewerIds([
          ...activeViewers(recordViewers.get(room)?.values()),
          ...boardPeerViewersNow(room)
        ])
      }
      socket.emit('presence:rows', { collection, rows })
    }
    socket.on('presence:watch', inSocketTenant(socket, onPresenceWatch))

    // Round 9 #17 — a calendar entry / Gantt bar being dragged: passed on to the sockets that
    // watch that record's row (services/drag-relay.ts). The dragger must watch the row itself
    // (read gate) and may update the collection; ids, view and days only.
    const dragThrottle = createDragThrottle()
    // The "may update" answer per collection, reused only under the same access stamp: an
    // access re-check (role / policy change) drops it (review 2026-11-14 L5).
    const dragMayUpdate = new Map<string, { stamp: string; ok: Promise<boolean> }>()
    socket.on(
      'record:drag',
      inSocketTenant(socket, async (raw: unknown) => {
        const user = authenticatedUser
        const msg = parseDragMessage(raw)
        if (!user || !msg) return
        const watch = rowsRoomName(recordRoom(msg.collection, msg.item))
        if (!watchedRows.has(watch)) return
        if (!dragThrottle(`${msg.collection}:${msg.item}`, msg.phase, Date.now())) return
        const stamp = accessStamp()
        let allowed = dragMayUpdate.get(msg.collection)
        if (!allowed || allowed.stamp !== stamp) {
          allowed = {
            stamp,
            ok: import('../services/permissions.js')
              .then((m) => m.can(user, 'update', msg.collection))
              .catch(() => false)
          }
          if (dragMayUpdate.size >= 50) dragMayUpdate.clear()
          dragMayUpdate.set(msg.collection, allowed)
        }
        if (!(await allowed.ok)) return
        socket.to(watch).emit('record:drag', { ...msg, user_id: user.id })
      })
    )
    socket.on('presence:unwatch', (payload?: { collection?: string; items?: unknown }) => {
      const collection = payload?.collection
      if (typeof collection !== 'string' || !collection) {
        for (const watch of watchedRows) socket.leave(watch)
        watchedRows.clear()
        return
      }
      const items = parseWatchItems(payload?.items)
      for (const item of items) {
        const watch = rowsRoomName(recordRoom(collection, item))
        if (watchedRows.delete(watch)) socket.leave(watch)
      }
    })

    // Mission-control pulse — admin-only live activity stream
    socket.on(
      'pulse:join',
      inSocketTenant(socket, async () => {
        const user = authenticatedUser
        if (!user?.role) return
        try {
          const role = await db('nivaro_roles').where({ id: user.role }).first()
          if (!role?.admin_access) return
          const name = await scopedRoom('pulse')
          if (name) socket.join(name)
        } catch {
          /* silent, same style as other joins */
        }
      })
    )
    socket.on('pulse:leave', () => leaveScoped('pulse'))

    // ── Presence map — who's on which admin page right now ──────────────────
    // #1391 — the portal (@nivaro/react usePageAt) pings too, labelled with its app.
    // Cloud: in the socket's tenant (journey rows are its tables); a ping before the tenant
    // resolves is ignored — the client pings again on its next page.
    const onPageAt = (payload: { path?: string; app?: string }) => {
      const user = authenticatedUser
      const tenant = tenantNow()
      if (!user || tenant == null) return
      const ping = parsePageAt(payload, socketMeta.get(socket.id)?.app)
      if (!ping) return
      const { path, app: pageApp } = ping
      const existing = pagePresence.get(socket.id)
      const changed = existing?.path !== path
      const at: PageAtData = {
        user: { id: user.id, name: displayName(user) },
        path,
        since: changed ? Date.now() : existing.since,
        app: pageApp,
        tenant
      }
      pagePresence.set(socket.id, at)
      // Post-mortem 3.3 — on socket.data too, so a SOCKETS=off process can ask across the
      // adapter who is on a page (services/socket-cluster-presence.ts).
      socket.data[PAGE_AT_KEY] = at
      // A View-as tab is an administrator looking, not the person's own journey: no journey
      // rows for it (realtime gaps 2026-11-17, presence minor).
      if (changed && (socket.data.nvrBind as SocketBind | undefined)?.kind !== 'masq') {
        void closeJourneyRow(socket.id).then(() =>
          openJourneyRow(socket.id, user.id, path, pageApp)
        )
      }
      broadcastPresenceMap(tenant)
    }
    socket.on('page:at', inSocketTenant(socket, onPageAt))
    socket.on(
      'presence-map:join',
      inSocketTenant(socket, async () => {
        const user = authenticatedUser
        if (!user?.role) return
        try {
          const role = await db('nivaro_roles').where({ id: user.role }).first()
          if (!role?.admin_access) return
          const name = await scopedRoom('presence-map')
          if (!name) return
          socket.join(name)
          socket.emit('presence-map:update', presenceSnapshot(tenantNow() ?? ''))
        } catch {
          /* silent */
        }
      })
    )
    socket.on('presence-map:leave', () => leaveScoped('presence-map'))

    // Field editing indicator — to the field's readers among the record's viewers only.
    socket.on('field:focus', (payload: { field?: string; collection?: string; item?: unknown }) => {
      const user = authenticatedUser
      const room = roomFor(payload)
      if (!user || !room || typeof payload?.field !== 'string') return
      if (!payload.field || payload.field.length > 300) return
      // Never a View-as, machine or API-key socket (P3/P9): "X is editing" is the person's own.
      if (!isViewerIn(room)) return
      focusMarks.hold(room, payload.field)
      void emitFieldMark(room, payload.field, { id: user.id, name: displayName(user) })
    })
    /** May the sender change `field` of `collection` (its role's update field list)? A
     *  keystroke relay for a field they cannot write is never passed on (L4). The list is
     *  reused briefly, only under the same access stamp (any access re-check drops it, L5). */
    const senderLists = new Map<
      string,
      { stamp: string; at: number; list: Promise<string[] | null> }
    >()
    const senderMayWrite = async (user: User, collection: string, field: string) => {
      const stamp = accessStamp()
      const now = Date.now()
      const key = `${collection}\u0001${user.role ?? ''}`
      let hit = senderLists.get(key)
      if (!hit || hit.stamp !== stamp || now - hit.at > SENDER_WRITE_TTL_MS) {
        const list = import('../services/permissions.js')
          .then(async (m) =>
            (await m.can(user, 'update', collection))
              ? m.getAllowedFields(user, 'update', collection)
              : []
          )
          .catch(() => [] as string[])
        hit = { stamp, at: now, list }
        if (senderLists.size > 50) senderLists.clear()
        senderLists.set(key, hit)
      }
      const l = await hit.list
      return l === null || l.includes('*') || l.includes(field)
    }
    // Live co-editing v3 — relay value keystrokes inside the record room.
    // Preview-only on the receiving side; persistence still goes through the
    // normal save path with all its validation.
    // The typed value goes only to the SOCKETS in the room whose person may read that field
    // (the record read's field list) — never for system collections, encrypted, credential or
    // concealed fields, to-many aliases or names the collection lacks, never to API-key sockets
    // (services/field-change-relay.ts). Everyone else gets the same event without `value` (who
    // is editing which field). Same event and shape as before; `value` is simply absent.
    socket.on(
      'field:change',
      inSocketTenant(
        socket,
        async (payload: {
          field?: string
          value?: unknown
          collection?: string
          item?: unknown
        }) => {
          const user = authenticatedUser
          const room = roomFor(payload)
          if (!user || !room || typeof payload?.field !== 'string') return
          // Keystrokes from a listed viewer only (never View-as / machine / API key, P3/P9).
          if (!isViewerIn(room)) return
          const field = payload.field
          if (!field || field.length > 128) return
          const record = recordOf(room)
          if (!record.collection) return
          // Only someone who may change the field types into it (L4): anyone else's
          // "keystrokes" are not passed on, not even the field's name.
          if (!(await senderMayWrite(user, record.collection, field))) return
          // Typing keeps the "editing this field" mark alive.
          focusMarks.touch(room, field)
          const base = { ...record, field, user: { id: user.id, name: displayName(user) } }
          const me = String(user.id).toLowerCase()
          const viewers = otherViewers(room).filter((v) => v.id.toLowerCase() !== me)
          if (viewers.length === 0) return
          // The field's readers only, with or without the value (fieldChangeDelivery).
          const nobody = { valueTo: [] as string[], nameTo: [] as string[] }
          let delivery = nobody
          try {
            delivery = await fieldChangeDelivery(viewers, record.collection, field)
          } catch {
            delivery = nobody
          }
          // A value that may not travel (not a scalar) goes to the field's readers as a name.
          if (!relayableValue(payload.value))
            delivery = { valueTo: [], nameTo: [...delivery.valueTo, ...delivery.nameTo] }
          const value =
            typeof payload.value === 'string' ? payload.value.slice(0, 300) : payload.value
          // Socket ids reach a socket on any replica (adapter); a person's other tabs and
          // devices that are not on this record get nothing.
          if (delivery.valueTo.length)
            io.to(delivery.valueTo).emit('field:changed', { ...base, value })
          if (delivery.nameTo.length) io.to(delivery.nameTo).emit('field:changed', base)
        }
      )
    )

    // Realtime round 7 #4 — "Point Beth to this field": a transient nudge to one person who has
    // this record open right now (services/field-point.ts). Nothing stored, no notification;
    // both people must be able to read the field. The sender hears `field:point-result`.
    const pointLimiter = createPointLimiter()
    socket.on(
      'field:point',
      inSocketTenant(
        socket,
        async (payload: {
          field?: unknown
          collection?: string
          item?: unknown
          to?: unknown
          ref?: unknown
        }) => {
          const user = authenticatedUser
          const collection = payload?.collection
          if (!user || typeof collection !== 'string' || payload?.item == null) return
          const room = recordRoom(collection, payload.item)
          if (!joinedRecordRooms.has(room) || !isViewerIn(room)) return
          const field = cleanSignalField(payload.field)
          const to = cleanPointTarget(payload.to)
          if (!field || !to) return
          // The asking tab's own id for the request, echoed so only that tab says how it went
          // (a shared socket hands record events to every tab holding the record).
          const ref =
            typeof payload.ref === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(payload.ref)
              ? payload.ref
              : null
          const record = { collection, item: String(payload.item), field, to, ref }
          const answer = (ok: boolean, reason?: PointRefusal): void => {
            socket.emit('field:point-result', { ...record, ok, ...(reason ? { reason } : {}) })
          }
          if (String(user.id).toUpperCase() === to.toUpperCase()) return answer(false, 'self')
          if (!pointLimiter.allow(to)) return answer(false, 'rate')
          const viewers = [
            ...[...(recordViewers.get(room) ?? new Map()).entries()].map(([sid, v]) => ({
              socket: sid,
              id: String(v.id)
            })),
            ...boardPeerViewers(room).map((v) => ({ socket: v.socket, id: String(v.id) }))
          ]
          const targets = pointTargetSockets(viewers, to, socket.id)
          if (targets.length === 0) return answer(false, 'gone')
          const readable =
            (await mayReadSignalField(String(user.id), collection, field)) &&
            (await mayReadSignalField(to, collection, field))
          if (!readable) return answer(false, 'field')
          io.to(targets).emit('field:pointed', {
            collection,
            item: String(payload.item),
            field,
            user: { id: user.id, name: displayName(user).slice(0, 80) },
            at: Date.now()
          })
          answer(true)
        }
      )
    )

    socket.on('field:blur', (payload: { field?: string; collection?: string; item?: unknown }) => {
      const user = authenticatedUser
      const room = roomFor(payload)
      if (!user || !room || typeof payload?.field !== 'string') return
      focusMarks.release(room, payload.field)
      announceBlur(room, payload.field)
    })

    // Upload presence (#282, rt9 #9): "Beth is uploading quote.pdf (60%)" for co-viewers.
    // Start, progress (at most ~1.4 a second per upload), finish and cancel. The file NAME goes
    // only to viewers who may read the field it is going into (uploadNameDelivery); everyone
    // else sees "Beth is uploading a file". Socket ids only — a person's other tabs that are not
    // on the record get nothing.
    socket.on(
      'record:uploading',
      inSocketTenant(socket, (payload: unknown) => {
        const user = authenticatedUser
        const room = roomFor(payload as { collection?: string; item?: unknown })
        if (!user || !room || !isViewerIn(room)) return
        const report = parseUploadReport(room, payload, `s${socket.id.slice(0, 12)}`)
        if (!report || !uploads.accept(report)) return
        void relayUpload(report)
      })
    )

    // #1720 — what socket-access needs from this closure: the signed-in user, a way to swap
    // in a fresh row (role changed), and a room leave that keeps the record viewer list right.
    const accessHooks: SocketAccessHooks = {
      user: () => authenticatedUser,
      applyUser: (u) => {
        authenticatedUser = u
      },
      leaveRoom: (room) => {
        if (joinedRecordRooms.has(room)) leaveOneRoom(room)
        else if (room.startsWith('viewers:') && joinedRecordRooms.has(room.slice(8)))
          leaveOneRoom(room.slice(8))
        else if (room.startsWith('rows:')) {
          // P5 — forgotten too, so watching the row again (access back) joins it again.
          watchedRows.delete(room)
          socket.leave(room)
        } else {
          socket.leave(room)
          // A chat room taken away takes its typing audience with it (chat-typing.ts).
          const { tenant, room: bare } = splitTenantRoom(room)
          if (bare.startsWith('chat:'))
            socket.leave(tenantScopedRoom(chatTypingRoomName(bare.slice(5)), tenant))
          if (removeTopicViewer(room, socket.id))
            io.to(room).emit('ops:changed', {
              topic: splitTenantRoom(room).room.slice(4),
              viewers: topicViewers(room),
              at: Date.now()
            })
        }
      }
    }
    socket.data.nvrAccess = accessHooks

    socket.on('disconnect', () => {
      noteSocket('disconnect')
      coalescer?.dispose()
      buffer.dispose()
      if (tenantKey) noteTenantSocket(tenantKey, -1)
      clearInterval(rttTimer)
      clearInterval(presenceRefreshTimer)
      visibility.dispose()
      socketMeta.delete(socket.id)
      // Inside the socket's tenant (cloud): presence rows and the personal room it asks about.
      const leaving = authenticatedUser
      if (leaving) void inSocketTenant(socket, () => markOffline(leaving.id, socket.id))()
      leaveRecordRoom()
      for (const room of removeSocketFromTopics(socket.id)) {
        const topic = splitTenantRoom(room).room.slice(4)
        io.to(room).emit('ops:changed', { topic, viewers: topicViewers(room), at: Date.now() })
      }
      void closeJourneyRow(socket.id)
      const gone = pagePresence.get(socket.id)
      if (gone && pagePresence.delete(socket.id)) broadcastPresenceMap(gone.tenant)
      app.log.debug({ socketId: socket.id }, 'Socket disconnected')
    })
  })

  // Post-mortem 3.3 — the other realtime processes' viewers changed on the board: tell this
  // process's own sockets in those rooms the current list (a join or leave elsewhere, or two
  // joins at the same moment, otherwise never converge). Local emit: every process tells its own.
  onPeerBoardChange((rooms) => {
    const here = (r: string) => (io.sockets.adapter.rooms.get(r)?.size ?? 0) > 0
    for (const t of peerChangeTargets(rooms, here)) {
      if (t.kind === 'record') emitRecordViewers(io, t.room, true)
      else
        io.local
          .to(t.room)
          .emit('ops:changed', { topic: t.topic, viewers: topicViewers(t.room), at: Date.now() })
    }
  })

  // #1720 — another replica asked for a room re-check; run this node's share.
  io.on(RECHECK_EVENT, (target: RecheckTarget) => {
    void runLocalRecheck(io, target ?? { all: true })
  })

  // #1719 — sweep this node's signed-in sockets: an ended session, masquerade or token, or an
  // account no longer active, closes the socket even when nothing announced it.
  const sweepMs = Math.max(5_000, Number(process.env.SOCKET_SWEEP_MS) || 30_000)
  const sweepTimer = setInterval(() => {
    void sweepSockets(io, {
      redis: app.redis,
      judge: async (role, stamps) => {
        const { getSessionPolicy, limitsFor, judgeSession } = await import(
          '../services/session-policy.js'
        )
        const policy = await getSessionPolicy()
        if (!policy) return 'ok'
        return judgeSession(limitsFor(policy, role), stamps, Date.now()).ok ? 'ok' : 'expired'
      }
    }).catch((err) => app.log.debug({ err }, 'socket sweep failed'))
  }, sweepMs)
  sweepTimer.unref?.()

  app.decorate('io', io)
  // Fastify closes the HTTP server BEFORE it runs onClose hooks, and the
  // server closes only once every connection has ended. An open websocket
  // never ends on its own, so io.close() below waited on the very close that
  // was waiting on it: every deploy sat out the shutdown deadline, then
  // Docker's SIGKILL (10 s). End the clients first.
  //
  // Close the TRANSPORTS only — never io.disconnectSockets(): that sends each
  // client socket.io's disconnect packet ("41"), which clients treat as "the
  // server kicked you" and never reconnect from. With the graceful drain
  // (SHUTDOWN_DRAIN_DELAY_MS) the packet always arrived, and every open tab sat
  // on "Live updates paused" after a rolling deploy. A transport close is an
  // ordinary drop: clients reconnect straight away, to a task that is serving.
  app.addHook('preClose', async () => {
    io.engine.close()
  })
  app.addHook('onClose', async () => {
    clearInterval(sweepTimer)
    io.close()
  })
})

/**
 * The ws-token / View-as entry reader's tenant rule (the socket `auth` handler above).
 * Cloud: an entry that names the tenant it was minted under (`t` or `tenant` in its JSON) signs a
 * socket in only on that tenant's host. One that names none (older minting code) is judged by the
 * socket's own tenant database alone, as before. A Hub shared deployment (ruling P5-16) refuses
 * one that names no app: its apps are copies of each other, so their databases cannot tell one
 * app's user from another's. Self-hosted (`multiTenant` false): always true.
 * `tenant` = the socket's own resolved tenant (socketTenant); read only when the entry names one.
 */
export async function wsEntryMintedForTenant(
  raw: string,
  multiTenant: boolean,
  tenant: () => Promise<{ tenantId: string; slug: string } | null>
): Promise<boolean> {
  if (!multiTenant) return true
  // Untagged: accepted in Nivaro Cloud (as before), refused on a Hub shared deployment.
  const untaggedOk = isNivaroCloud()
  let named: unknown = null
  try {
    const v = JSON.parse(raw) as { t?: unknown; tenant?: unknown }
    named = v?.t ?? v?.tenant ?? null
  } catch {
    return untaggedOk
  }
  if (named == null || named === '') return untaggedOk
  const t = await tenant()
  return !!t && [t.tenantId, t.slug].map(String).includes(String(named))
}
