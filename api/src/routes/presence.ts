import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { adminBaseUrl } from '../admin-base.js'
import { config } from '../config.js'
import { isMssql } from '../db/dialect.js'
import { db } from '../db/index.js'
import { authenticate, requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { withDeadlockRetry } from '../services/deadlock-retry.js'
import { isMultiTenant } from '../services/deployment-mode.js'
import { activeMasquerades } from '../services/masquerade-marker.js'
import { machineAccountIds } from '../services/online-now.js'
import { PRESENCE_ONLINE_WINDOW_MS } from '../services/presence-sockets.js'
import {
  presencePageLabel,
  presenceRowIdle,
  presenceRowInputs,
  stuckLabel,
  stuckMinutes
} from '../services/presence-stuck.js'
import { createShortCache } from '../services/short-cache.js'
import { canSeeRecord } from '../services/sla-visibility.js'
import { currentTenantKey, tenantScopedRoom } from '../services/tenant-rooms.js'
import type { User } from '../types.js'

/** A beacon string trimmed to what is stored (never refuse the beacon for a long value). */
function clip(v: string | null | undefined, max: number): string | null {
  if (v == null) return null
  const s = String(v)
  return s.length > max ? s.slice(0, max) : s
}

const KEY_PREFIX = 'presence:session:'

/**
 * Cloud: one Redis holds every tenant's presence sessions, so keys and the admin room carry
 * the tenant (tenant-rooms.ts, `t:<tenant>:`); self-hosted names are unchanged. Every caller
 * runs in its request's tenant context; the sweep walks tenants itself.
 */
export function sessionKeyPrefix(tenant = currentTenantKey()): string {
  return tenantScopedRoom(KEY_PREFIX, tenant)
}
export function adminRoom(tenant = currentTenantKey()): string {
  return tenantScopedRoom('presence:admin', tenant)
}

// Defaults used when DB columns are null/missing
const DEFAULT_SESSION_TTL = 90
const DEFAULT_SWEEP_INTERVAL = 8_000
const DEFAULT_PING_INTERVAL = 10_000

// Simple 30s in-process cache so every ping doesn't hit the DB. Per tenant: in cloud mode one
// process serves many tenants, each with its own presence settings.
const _cfg = registerAppKeyed(new Map<string, { ttl: number; sweep: number; cachedAt: number }>())

async function getPresenceCfg() {
  const now = Date.now()
  const tenant = currentTenantKey() || '-'
  const hit = _cfg.get(tenant)
  if (hit && now - hit.cachedAt < 30_000) return hit
  const row = await db('nivaro_settings')
    .first('presence_session_ttl', 'presence_sweep_interval')
    .catch(() => null)
  const next = {
    ttl: row?.presence_session_ttl ?? DEFAULT_SESSION_TTL,
    sweep: row?.presence_sweep_interval ?? DEFAULT_SWEEP_INTERVAL,
    cachedAt: now
  }
  _cfg.set(tenant, next)
  return next
}

interface PresencePing {
  sessionId: string
  userId?: string | null
  userEmail?: string | null
  userName?: string | null
  pageUrl: string
  pageTitle?: string | null
  referrer?: string | null
  deviceType?: string | null
  screenWidth?: number | null
  screenHeight?: number | null
  viewportWidth?: number | null
  viewportHeight?: number | null
}

interface PresenceSession extends PresencePing {
  ip: string | null
  userAgent: string | null
  firstSeen: string
  lastSeen: string
}

/** A stored session, or null when there is none or it does not parse. */
function parseSession(raw: string | null | undefined): PresenceSession | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as PresenceSession
  } catch {
    return null
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
}

async function getActiveSessions(
  app: FastifyInstance,
  tenant = currentTenantKey()
): Promise<PresenceSession[]> {
  const sessions: PresenceSession[] = []
  let cursor = '0'
  do {
    const [next, keys] = await app.redis.scan(
      cursor,
      'MATCH',
      `${sessionKeyPrefix(tenant)}*`,
      'COUNT',
      100
    )
    cursor = next
    if (keys.length) {
      const values = await app.redis.mget(...(keys as string[]))
      for (const v of values) {
        if (v) {
          try {
            sessions.push(JSON.parse(v) as PresenceSession)
          } catch {}
        }
      }
    }
  } while (cursor !== '0')
  return sessions.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
}

/** How long pings and disconnects are gathered into one admin-room broadcast. */
export const PRESENCE_BROADCAST_COALESCE_MS = 2000
/** Tenants with a broadcast already scheduled (tenant-keyed: one process serves every tenant). */
const broadcastPending = new Set<string>()

/**
 * Tell the admin room the session list changed — at most once per window per tenant, after the
 * request has answered. Each ping used to SCAN the whole Redis keyspace and broadcast inline, so
 * every client's 10 s ping cost a full scan on the request (staging demo 2026-10-23, under
 * event-loop stalls). The periodic sweep still sends the full list on its own interval.
 */
export function schedulePresenceBroadcast(app: FastifyInstance, tenant = currentTenantKey()): void {
  if (!app.io || !app.redis || broadcastPending.has(tenant)) return
  broadcastPending.add(tenant)
  const timer = setTimeout(() => {
    broadcastPending.delete(tenant)
    getActiveSessions(app, tenant)
      .then((sessions) => app.io?.to(adminRoom(tenant)).emit('presence:update', { sessions }))
      .catch(() => {})
  }, PRESENCE_BROADCAST_COALESCE_MS)
  timer.unref?.()
}

/** Tenants with live presence sessions ('' self-hosted). */
export async function sessionTenants(app: FastifyInstance): Promise<string[]> {
  if (!isMultiTenant()) return ['']
  const tenants = new Set<string>()
  let cursor = '0'
  do {
    const [next, keys] = await app.redis.scan(cursor, 'MATCH', `t:*:${KEY_PREFIX}*`, 'COUNT', 200)
    cursor = next
    for (const k of keys as string[]) {
      const m = /^t:([^:]+):/.exec(k)
      if (m) tenants.add(m[1])
    }
  } while (cursor !== '0')
  return [...tenants]
}

export function buildScript(pingInterval = DEFAULT_PING_INTERVAL): string {
  return embeddableScript(pingInterval)
}

function embeddableScript(pingInterval: number): string {
  return `(function(){
  var script = document.currentScript || (function(){
    var s = document.getElementsByTagName('script');
    return s[s.length - 1];
  })();

  var cfg = window.NivaroPresence || {};
  var apiUrl = (cfg.apiUrl || script.getAttribute('data-api-url') || '').replace(/\\/$/,'');
  var userId = cfg.userId || script.getAttribute('data-user-id') || '';
  var userEmail = cfg.userEmail || script.getAttribute('data-user-email') || '';
  var userName = cfg.userName || script.getAttribute('data-user-name') || '';

  if (!apiUrl) return;

  var STORAGE_KEY = 'nvr_presence_sid';
  var sessionId;
  try {
    sessionId = localStorage.getItem(STORAGE_KEY) || generateId();
    localStorage.setItem(STORAGE_KEY, sessionId);
  } catch(e) { sessionId = generateId(); }

  function generateId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c){
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  function deviceType() {
    var ua = navigator.userAgent;
    if (/tablet|ipad|playbook|silk/i.test(ua)) return 'tablet';
    if (/mobile|iphone|ipod|android|blackberry|mini|windows\\sce|palm/i.test(ua)) return 'mobile';
    return 'desktop';
  }

  function payload() {
    return {
      sessionId: sessionId,
      userId: userId || null,
      userEmail: userEmail || null,
      userName: userName || null,
      pageUrl: String(location.href).slice(0, 2048),
      pageTitle: String(document.title).slice(0, 256),
      referrer: document.referrer ? String(document.referrer).slice(0, 2048) : null,
      deviceType: deviceType(),
      screenWidth: screen.width,
      screenHeight: screen.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  }

  function send(path, data) {
    var url = apiUrl + path;
    var body = JSON.stringify(data);
    // fetch+keepalive is the spec-recommended replacement for sendBeacon.
    // sendBeacon forces credentials:'include' which breaks cross-origin * CORS.
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true });
  }

  // A heartbeat is best-effort: a busy server or proxy (5xx, no answer) gets one quiet retry.
  function ping() {
    var data = payload();
    var retry = function(){ setTimeout(function(){ send('/api/presence/ping', data).catch(function(){}); }, 3000); };
    send('/api/presence/ping', data).then(function(r){ if (r.status >= 500) retry(); }, retry);
  }
  function disconnect() { send('/api/presence/disconnect', { sessionId: sessionId }).catch(function(){}); }

  // ── Page-view analytics ───────────────────────────────────────────────────
  var _vid = null;
  var _vs = 0;

  function trackView(prevDur) {
    var body = JSON.stringify({
      sessionId: sessionId, userId: userId||null, userEmail: userEmail||null,
      userName: userName||null, pageUrl: String(location.href).slice(0, 2048), pageTitle: String(document.title).slice(0, 256),
      referrer: document.referrer ? String(document.referrer).slice(0, 2048) : null, deviceType: deviceType(),
      previousViewId: (prevDur!=null&&_vid)?_vid:null,
      previousDuration: (prevDur!=null)?Math.max(0,prevDur):null,
    });
    _vs = Date.now(); _vid = null;
    fetch(apiUrl+'/api/analytics/pageview',{method:'POST',headers:{'Content-Type':'application/json'},body:body,keepalive:true})
      .then(function(r){return r.json();}).then(function(d){if(d&&d.id)_vid=d.id;}).catch(function(){});
  }

  function closeView() {
    if(!_vid) return;
    var dur = Math.round((Date.now()-_vs)/1000);
    fetch(apiUrl+'/api/analytics/pageview/'+_vid,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({duration:dur,sessionId:sessionId}),keepalive:true}).catch(function(){});
    _vid = null;
  }

  ping();
  trackView(null);
  var iv = setInterval(ping, ${pingInterval});

  document.addEventListener('visibilitychange', function(){
    if (document.visibilityState === 'visible') ping();
  });

  var lastUrl = location.href;
  var origPush = history.pushState;
  history.pushState = function(){
    var prevDur = _vid ? Math.round((Date.now()-_vs)/1000) : null;
    origPush.apply(this, arguments);
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(function(){ ping(); trackView(prevDur); }, 100);
    }
  };
  window.addEventListener('popstate', function(){
    var prevDur = _vid ? Math.round((Date.now()-_vs)/1000) : null;
    setTimeout(function(){ ping(); trackView(prevDur); }, 100);
  });
  window.addEventListener('pagehide', function(){ disconnect(); closeView(); });
  window.addEventListener('beforeunload', function(){ closeView(); });
  window.addEventListener('unload', function(){ clearInterval(iv); });

  window.NivaroPresenceClient = {
    ping: ping,
    disconnect: disconnect,
    trackView: trackView,
    sessionId: sessionId,
    setUser: function(id, email, name){
      userId = id || '';
      userEmail = email || '';
      userName = name || '';
    },
  };
})();`
}

/**
 * The signed-in person behind a public ping, or null. These routes take no
 * auth (external sites call them), so a body `userId` is only a claim: a ping
 * names a person ONLY when its own credential (session cookie / bearer) does.
 */
export async function pingIdentity(req: FastifyRequest, reply: FastifyReply): Promise<User | null> {
  return (await pingIdentityChecked(req, reply)).user
}

/**
 * As pingIdentity, plus whether the answer is sure. A credential that was refused (4xx) makes an
 * anonymous ping; one that could not be CHECKED (session store or database busy or down: 5xx,
 * or an error with no status) is `unsure`, and the ping must not be written as anonymous — that
 * would take a signed-in person off the people list until their next ping.
 */
export async function pingIdentityChecked(
  req: FastifyRequest,
  reply: FastifyReply
): Promise<{ user: User | null; unsure: boolean }> {
  if (!req.headers.authorization && !req.headers.cookie) return { user: null, unsure: false }
  try {
    await authenticate(req, reply)
    return { user: req.user ?? null, unsure: false }
  } catch (err) {
    const status = (err as { statusCode?: number } | null)?.statusCode
    return { user: null, unsure: typeof status !== 'number' || status >= 500 }
  }
}

/** The presence heartbeat routes: best-effort, never answered with a server error. */
export const PRESENCE_HEARTBEAT_ROUTES = new Set(['/api/presence/ping', '/api/presence/disconnect'])
/** '0' on a heartbeat answer that recorded nothing — the next beat tries again. */
export const PRESENCE_RECORDED_HEADER = 'x-presence-recorded'

let lastNotRecordedLog = 0
function logNotRecorded(req: FastifyRequest, detail: Record<string, unknown>) {
  const now = Date.now()
  if (now - lastNotRecordedLog < 60_000) return
  lastNotRecordedLog = now
  req.log.warn({ ...detail, url: req.routeOptions?.url }, 'presence heartbeat not recorded')
}

/**
 * A heartbeat that could not be recorded: 204 + `x-presence-recorded: 0` + Retry-After, logged
 * at most once a minute per process. Presence is a heartbeat — the next beat (10–15 s) records
 * it — so a transient Redis / database / session-store refusal is not a failure the page should
 * see or report (army 10: one 503 on /presence/ping during a reload).
 */
function notRecorded(req: FastifyRequest, reply: FastifyReply, why: string, err?: unknown) {
  logNotRecorded(req, { why, err: err instanceof Error ? err.message : undefined })
  return reply.code(204).header(PRESENCE_RECORDED_HEADER, '0').header('retry-after', '5').send()
}

/** An anonymous visitor's claimed name/email as a label that cannot pass for an account. */
export function unverifiedLabel(
  name: string | null | undefined,
  email: string | null | undefined
): string | null {
  const claimed = String(name ?? '').trim() || String(email ?? '').trim()
  return claimed ? `${claimed.slice(0, 110)} (unverified)` : null
}

// Public routes — no auth, called from external sites under open CORS scope
export async function presencePublicRoutes(app: FastifyInstance) {
  // Anything ABOVE the handler that answers a heartbeat with a server error — the database
  // fast-503 (db-health), the session store's AUTH_BACKEND_TIMEOUT, SERVER_BUSY, a tenant
  // refusal — becomes the same quiet "not recorded" 204: a hook added in this plugin runs for
  // every answer of its routes, wherever that answer was sent from.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode < 500 || !PRESENCE_HEARTBEAT_ROUTES.has(req.routeOptions?.url ?? ''))
      return payload
    logNotRecorded(req, { status: reply.statusCode })
    reply.code(204)
    reply.header(PRESENCE_RECORDED_HEADER, '0')
    reply.header('retry-after', '5')
    reply.removeHeader('content-type')
    reply.removeHeader('content-length')
    return null
  })

  // ── POST /ping ───────────────────────────────────────────────────────────
  app.post<{ Body: PresencePing }>(
    '/ping',
    {
      schema: {
        body: {
          type: 'object',
          required: ['sessionId', 'pageUrl'],
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', maxLength: 64 },
            userId: { type: ['string', 'null'], maxLength: 128 },
            userEmail: { type: ['string', 'null'], maxLength: 254 },
            userName: { type: ['string', 'null'], maxLength: 128 },
            // Accepted long and clipped below: a beacon is never refused for a long URL (list
            // filters live in the query string).
            pageUrl: { type: 'string', maxLength: 32768 },
            pageTitle: { type: ['string', 'null'], maxLength: 4096 },
            referrer: { type: ['string', 'null'], maxLength: 32768 },
            deviceType: { type: ['string', 'null'], maxLength: 16 },
            screenWidth: { type: ['number', 'null'] },
            screenHeight: { type: ['number', 'null'] },
            viewportWidth: { type: ['number', 'null'] },
            viewportHeight: { type: ['number', 'null'] }
          }
        }
      }
    },
    async (req, reply) => {
      if (!app.redis) return notRecorded(req, reply, 'no redis')
      const body = req.body
      const sessionId = sanitizeId(body.sessionId)
      const key = sessionKeyPrefix() + sessionId

      let existing: string | null
      try {
        existing = await app.redis.get(key)
      } catch (err) {
        return notRecorded(req, reply, 'redis read', err)
      }
      const prior = parseSession(existing)
      const firstSeen = prior?.firstSeen ?? new Date().toISOString()

      // The credential could not be checked (session store or database busy): record nothing
      // rather than rewrite a signed-in person's session as anonymous.
      const { user: me, unsure } = await pingIdentityChecked(req, reply)
      if (unsure) return notRecorded(req, reply, 'identity not checked')
      // An existing session that names a person is that person's alone.
      if (
        prior?.userId &&
        String(prior.userId).toUpperCase() !== String(me?.id ?? '').toUpperCase()
      )
        return reply.code(204).send()
      const meName = me ? [me.first_name, me.last_name].filter(Boolean).join(' ').trim() : ''

      const session: PresenceSession = {
        sessionId,
        // Identity comes only from a verified session or token. An anonymous ping's
        // self-description (a tracker on another site may pass its own user) is kept for the
        // admin sessions view as a marked, unverified label — never an email that reads like
        // one of this instance's accounts. People answers skip anonymous sessions.
        userId: me?.id ?? null,
        userEmail: me ? me.email : null,
        userName: me ? meName || me.email : unverifiedLabel(body.userName, body.userEmail),
        pageUrl: clip(body.pageUrl, 2048) ?? '',
        pageTitle: clip(body.pageTitle, 256),
        referrer: clip(body.referrer, 2048),
        deviceType: body.deviceType ?? 'desktop',
        screenWidth: body.screenWidth ?? null,
        screenHeight: body.screenHeight ?? null,
        viewportWidth: body.viewportWidth ?? null,
        viewportHeight: body.viewportHeight ?? null,
        ip: req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        firstSeen,
        lastSeen: new Date().toISOString()
      }

      const { ttl } = await getPresenceCfg()
      try {
        await app.redis.setex(key, ttl, JSON.stringify(session))
      } catch (err) {
        return notRecorded(req, reply, 'redis write', err)
      }
      schedulePresenceBroadcast(app)

      return reply.code(204).send()
    }
  )

  // ── POST /disconnect ─────────────────────────────────────────────────────
  app.post<{ Body: { sessionId?: string } }>('/disconnect', async (req, reply) => {
    if (app.redis && req.body?.sessionId) {
      const sessionId = sanitizeId(req.body.sessionId)
      if (sessionId) {
        const key = sessionKeyPrefix() + sessionId
        try {
          const owner = parseSession(await app.redis.get(key))?.userId ?? null
          // A signed-in person's session ends only by that person (or its TTL).
          if (owner) {
            const me = await pingIdentity(req, reply)
            if (String(me?.id ?? '').toUpperCase() !== String(owner).toUpperCase())
              return reply.code(204).send()
          }
          await app.redis.del(key)
        } catch (err) {
          // The session lives out its TTL instead.
          return notRecorded(req, reply, 'redis disconnect', err)
        }
        schedulePresenceBroadcast(app)
      }
    }
    return reply.code(204).send()
  })

  // Self-rescheduling sweep so interval picks up DB changes within 30s
  app.addHook('onReady', async () => {
    if (!app.redis || !app.io) return
    async function sweep() {
      try {
        const { sweep: ms } = await getPresenceCfg()
        // The sweep runs outside any request: self-hosted one list; cloud one per tenant that
        // has live sessions, each to its own admin room.
        for (const tenant of await sessionTenants(app)) {
          const sessions = await getActiveSessions(app, tenant)
          app.io!.to(adminRoom(tenant)).emit('presence:update', { sessions })
        }
        setTimeout(sweep, ms)
      } catch {
        setTimeout(sweep, DEFAULT_SWEEP_INTERVAL)
      }
    }
    sweep()
  })
}

/** Matches the client's own threshold (packages/shared/src/lib/idle.ts). */
const IDLE_AFTER_MS = 5 * 60_000

/**
 * GET /online — the enriched online list the chat panels render.
 *
 * Presence rows themselves stay dumb (a heartbeat writes name/path); everything
 * shown UNDER a name is resolved here so admin and any headless host
 * agree without each re-implementing it:
 *   role    — the user's role name
 *   scopes  — their RESTRICTED user-scope values per dimension, as labels
 *             ("Zone 1"), which is what "restricted zone/region" means
 *   page    — a human label for current_path, not the raw route
 * Which of those appear is instance config (nivaro_settings.presence_display).
 * `recording_id` is attached for ADMINS only — the live session recording, so
 * an admin can jump from the online list straight into session replay.
 */

// The page text lives with stuckLabel so the stuck chip and the page line name a place the
// same way; re-exported for this route's callers.
export { presencePageLabel } from '../services/presence-stuck.js'

/**
 * "Requests › REQ-1234", not "Requests › 98765".
 *
 * The label has to come from the server: rendering a record's display template
 * needs the template and the row, and the chat panel has neither. Resolved in
 * one query per collection over the whole online list rather than per row.
 */
export async function resolveRecordLabels(
  paths: Array<string | null | undefined>,
  viewer: User
): Promise<Map<string, string>> {
  const wanted = new Map<string, Set<string>>()
  const out = new Map<string, string>()
  // Worklists: "/queues/<id>" (admin and the portal) reads "Queues › <name>" — named only
  // for a viewer who may see that queue (canUserReadQueue, the one queue gate).
  const queueIds = new Set<string>()
  for (const raw of paths) {
    const q = raw ? /^\/(?:admin\/)?queues\/([^/?#]+)/.exec(raw) : null
    if (q && /^[0-9a-f-]{8,64}$/i.test(q[1])) queueIds.add(q[1].toUpperCase())
  }
  if (queueIds.size > 0) {
    try {
      const { canUserReadQueue } = await import('../services/queue-access.js')
      const { isActiveAdmin } = await import('../middleware/authenticate.js')
      const admin = await isActiveAdmin(viewer.id)
      const rows = (await db('nivaro_queues')
        .whereIn('id', [...queueIds])
        .select('id', 'name', 'owner', 'is_shared', 'role_id')) as Array<{
        id: string
        name: string | null
        owner: string | null
        is_shared: boolean | number | null
        role_id: string | null
      }>
      for (const r of rows)
        if (r.name && canUserReadQueue(r, viewer, admin))
          out.set(`queue:${String(r.id).toUpperCase()}`, r.name)
    } catch {
      /* the page still reads "Queues" */
    }
  }
  for (const raw of paths) {
    if (!raw) continue
    // /records/<collection>/<id> and /collections/<collection>/<id>
    const m = /^\/(?:records|collections)\/([A-Za-z0-9_]+)\/([^/?#]+)/.exec(raw)
    if (!m) continue
    const [, collection, id] = m
    if (id === 'new') continue
    if (/^(nivaro_|directus_|staging_)/i.test(collection)) continue
    const set = wanted.get(collection) ?? new Set<string>()
    set.add(id)
    wanted.set(collection, set)
  }
  if (wanted.size === 0) return out

  // Labels come through the caller's own read (role, row filter, User Scopes, field access):
  // only ids the viewer could read get a label. A record they cannot read is not named, and
  // callers show the collection title alone.
  const registered = new Set<string>()
  for (const collection of wanted.keys()) {
    // current_path is written by the CLIENT, so the collection name in it is untrusted.
    // It must be a REGISTERED collection, not an arbitrary table someone names.
    const meta = await db('nivaro_collections')
      .where({ collection })
      .first('collection')
      .catch(() => undefined)
    if (meta) registered.add(collection)
  }
  const byTarget = new Map<string, Set<string>>()
  for (const [collection, ids] of wanted)
    if (registered.has(collection)) byTarget.set(collection, ids)
  const { linkLabelsAsUser } = await import('../services/ai-link-labels.js')
  const labels = await linkLabelsAsUser(viewer, byTarget).catch(
    () => ({}) as Record<string, string>
  )
  for (const [k, v] of Object.entries(labels)) out.set(k, v)
  return out
}

/**
 * Who a viewer may see in presence (the Online list, chat badges, last seen).
 * A restricted user sees only people restricted the SAME way, plus admins
 * (visible to everyone). Each dimension the VIEWER restricts must overlap: a
 * Zone-1 viewer sees Zone-1 people; a Zone-1 + BLT viewer sees only people who
 * are both. Someone with NO restriction on a dimension the viewer restricts is
 * broader than the viewer and is therefore not shown — that is what makes more
 * restrictions mean a narrower view. Returns upper-cased ids.
 *
 * Enforced on the server because it is a visibility boundary. (The raw
 * user_presence collection is still readable through /items for anyone with
 * read permission — sealing that needs a row filter on the collection.)
 */
export async function visibleToViewer(
  viewer: { id: string },
  isAdmin: boolean,
  ids: string[]
): Promise<Set<string>> {
  const all = new Set(ids.map((i) => String(i).toUpperCase()))
  if (isAdmin || all.size === 0) return all
  // Partner chat: partner people only for staff their organisation may reach. A failed read
  // cannot tell partners from staff: only the viewer is answered.
  const me = String(viewer.id).toUpperCase()
  const { partnerByUser, partnerUnknown } = await partnerRowsOf([...all])
  if (partnerUnknown) return new Set(all.has(me) ? [me] : [])
  const partnerOk = await partnerPeopleVisible(viewer, false, partnerByUser, [...all])
  const staff = new Set([...all].filter((u) => !partnerByUser.has(u)))
  const viewerRestrictions = await viewerRestrictionsOf(viewer.id)
  const out =
    viewerRestrictions.size === 0
      ? staff
      : visibleUnderRestrictions(
          viewerRestrictions,
          [...staff],
          await listedRestrictions([...staff])
        )
  // The viewer always sees themself.
  if (all.has(me)) out.add(me)
  for (const u of partnerOk) out.add(u)
  return out
}

/** A viewer's own restrictions: dimension → allowed values (dimensions with no values left out). */
export async function viewerRestrictionsOf(viewerId: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  const own = (await db('nivaro_user_scopes')
    .where({ user: viewerId, mode: 'restrict' })
    .select('dimension', 'values')) as Array<Record<string, unknown>>
  for (const r of own) {
    const vals = parseScopeValues(r.values)
    if (vals.length > 0) out.set(String(r.dimension), new Set(vals))
  }
  return out
}

/** What the visibility rule needs about the LISTED people: who is an admin, their restrictions. */
export interface ListedRestrictions {
  admins: Set<string>
  /** upper-cased user id → dimension → their restricted values */
  theirs: Map<string, Map<string, Set<string>>>
}

async function listedRestrictions(listedIds: string[]): Promise<ListedRestrictions> {
  if (listedIds.length === 0) return { admins: new Set(), theirs: new Map() }
  const [adminRows, scopeRows] = await Promise.all([
    db('nivaro_users as u')
      .join('nivaro_roles as ro', 'ro.id', 'u.role')
      .whereIn('u.id', listedIds)
      .where('ro.admin_access', true)
      .select('u.id') as Promise<Array<{ id: string }>>,
    db('nivaro_user_scopes')
      .whereIn('user', listedIds)
      .where({ mode: 'restrict' })
      .select('user', 'dimension', 'values') as Promise<Array<Record<string, unknown>>>
  ])
  const admins = new Set(adminRows.map((a) => String(a.id).toUpperCase()))
  const theirs = new Map<string, Map<string, Set<string>>>()
  for (const r of scopeRows) {
    const key = String(r.user).toUpperCase()
    const perDim = theirs.get(key) ?? new Map<string, Set<string>>()
    perDim.set(String(r.dimension), new Set(parseScopeValues(r.values)))
    theirs.set(key, perDim)
  }
  return { admins, theirs }
}

/**
 * The visibility rule for a RESTRICTED viewer, given nothing about the viewer but their
 * restrictions — so two viewers restricted the same way get the same set (each viewer's own
 * row is added by the caller). Listed admins are visible to everyone; anyone else must be
 * restricted on every dimension the viewer restricts, overlapping it. Ids upper-cased.
 */
export function visibleUnderRestrictions(
  viewerRestrictions: Map<string, Set<string>>,
  listedIds: string[],
  listed: ListedRestrictions
): Set<string> {
  const out = new Set<string>()
  for (const raw of listedIds) {
    const uid = String(raw).toUpperCase()
    if (listed.admins.has(uid)) {
      out.add(uid)
      continue
    }
    const perDim = listed.theirs.get(uid)
    if (!perDim) continue
    let ok = true
    for (const [dim, allowed] of viewerRestrictions) {
      const mine = perDim.get(dim)
      if (!mine || mine.size === 0 || ![...mine].some((v) => allowed.has(v))) {
        ok = false
        break
      }
    }
    if (ok) out.add(uid)
  }
  return out
}

/**
 * The visibility signature: everything about a viewer that decides WHO they see in presence.
 * Admins see everyone, an unrestricted viewer sees everyone, a restricted viewer sees what their
 * restrictions (dimension → values, order-free) allow. Two viewers with one signature see the
 * same people, apart from each always seeing themself.
 */
export function visibilitySignature(
  isAdmin: boolean,
  restrictions: Map<string, Set<string>>
): string {
  if (isAdmin) return 'admin'
  if (restrictions.size === 0) return 'open'
  const parts = [...restrictions.entries()]
    .map(([dim, vals]) => [dim, [...vals].sort()] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return `r:${JSON.stringify(parts)}`
}

function parseScopeValues(raw: unknown): string[] {
  try {
    const parsed = raw ? JSON.parse(String(raw)) : []
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

/** preferences JSON → object, tolerant of the nvarchar shape and bad blobs. */
function parsePrefs(raw: unknown): Record<string, unknown> {
  try {
    return typeof raw === 'string'
      ? ((JSON.parse(raw) as Record<string, unknown>) ?? {})
      : ((raw as Record<string, unknown>) ?? {})
  } catch {
    return {}
  }
}

/** "Appear away" (preferences.presence_override) in force right now? */
function awayOverride(prefs: Record<string, unknown>): boolean {
  const po = prefs.presence_override as { mode?: string; until?: string | null } | null | undefined
  if (!po || po.mode !== 'away') return false
  if (po.until && new Date(po.until).getTime() < Date.now()) return false
  return true
}

// ── GET /presence/online — shared base, shared signature answer, thin per-person step ────────
//
// Every open browser re-read this on each presence event; with ~45 people that was ~40 req/s
// of a ~250 ms, ~12-query handler and it pegged the event loop (staging 2026-10-23). At 250
// people (≈ 400 tabs) a per-USER answer cache missed almost every time (load test 2026-10-23:
// 170–190 req/s, pool full). The answer is built in three layers:
//   - the BASE: who is online and everything about them that does not depend on who asks
//     (statuses, scopes, huddles, masquerades, stuck minutes, managers, who is an admin and how
//     each person is restricted). One per tenant per ONLINE_TTL_MS, single-flight.
//   - the SIGNATURE answer: the rows a visibility signature may see, built once per signature
//     (visibilitySignature: 'admin', 'open', or the viewer's restrictions). Admin-only fields
//     (current_path, recording_id, stale_build) live only in the 'admin' signature's rows. Same
//     TTL, single-flight — every viewer restricted the same way shares one computation.
//   - the PERSON step, the only work per caller: their own row (a viewer always sees themself),
//     page labels through their OWN read access (row filters can name $CURRENT_USER, so labels
//     are never shared), and stuck only where they may know it (admins, the person's manager —
//     from the base, no query). The whole per-person answer is still cached per viewer for the
//     same short window so one person's tabs share it.
// Visibility is always applied per viewer on top of the base — the base is never sent.
const ONLINE_TTL_MS = 1500
const ONLINE_WINDOW_MS = PRESENCE_ONLINE_WINDOW_MS

interface PresenceBase {
  /** user_presence rows inside the online window, in display order (name, then id). */
  rows: Array<Record<string, unknown>>
  fields: string[]
  dimensions: string[]
  dimensionMeta: Array<{ name: string; label: string }>
  scopesByUser: Map<string, Map<string, string[]>>
  statusByUser: Map<string, { text: string; emoji: string | null }>
  awayByUser: Set<string>
  /** Name and role from the user row: the heartbeat's copy goes stale when an administrator
   *  changes someone's role or name (it lasts until that person's tab reloads). */
  identityByUser: Map<string, { name: string | null; role_name: string | null }>
  huddling: Set<string>
  masqByUser: Map<string, string>
  adminNames: Map<string, string>
  /** Stuck minutes for EVERYONE listed; each viewer sees only the people they may know about. */
  stuckMinutesByUser: Map<string, number>
  /** Listed person → their manager (upper-cased ids), for "stuck is shown to the manager". */
  managerByUser: Map<string, string>
  /** Who is an admin and how each listed person is restricted — read once, on first need. */
  listed: () => Promise<ListedRestrictions>
  /** Partner chat: listed partner people → their organisation (upper-cased ids). */
  partnerByUser: Map<
    string,
    { org_id: string; org_name: string; noun: string; noun_plural: string }
  >
  /** The partner read failed: rows written by the partner heartbeat (app 'partner') reach
   *  administrators only (fail closed). */
  partnerUnknown: boolean
}

interface PresenceAdminExtras {
  recordingByUser: Map<string, string>
  staleBuilds: Map<string, unknown[]>
}

interface OnlineAnswer {
  data: Array<Record<string, unknown>>
  config: {
    fields: string[]
    scope_dimensions: string[]
    dimensions: Array<{ name: string; label: string }>
  }
}

/** One base row, built for a signature; `page`, `state` and `stuck` are filled per person. */
interface BuiltRow {
  uid: string
  row: Record<string, unknown>
  idle: boolean
  out: Record<string, unknown>
}

interface SignatureAnswer {
  base: PresenceBase
  admin: boolean
  /** Every base row, built for this signature (admin fields only when `admin`). */
  built: BuiltRow[]
  /** Upper-cased ids this signature may see; null = everyone. */
  visible: Set<string> | null
}

const baseCache = createShortCache<PresenceBase>('presence-online-base', ONLINE_TTL_MS, {
  max: 200
})
const adminExtrasCache = createShortCache<PresenceAdminExtras>(
  'presence-online-admin',
  ONLINE_TTL_MS,
  { max: 200 }
)
const signatureCache = createShortCache<SignatureAnswer>(
  'presence-online-signature',
  ONLINE_TTL_MS,
  { max: 2000 }
)
const restrictionsCache = createShortCache<Map<string, Set<string>>>(
  'presence-online-restrictions',
  ONLINE_TTL_MS,
  { max: 5000 }
)
const viewerCache = createShortCache<OnlineAnswer>('presence-online-viewer', ONLINE_TTL_MS, {
  max: 2000
})

/** Write routes that may change what the Online list says about a person: their role, name or
 *  zones (an administrator's access writes — see ACCESS_ROUTES — plus a person editing their own
 *  name, and admin writes through /items). */
const IDENTITY_ROUTES =
  /^\/api\/(roles|user-scopes|scope-dimensions|access-requests\/[^/?]+\/resolve|items\/(nivaro_users|nivaro_user_scopes)\b|users\/(bulk|me\/(scopes|preferences)|[^/?]+\/copy-access)|users\/(?!cards(?:[?]|$))[^/?]+(?:[?]|$))/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whose Online-list entry a successful write may have changed: the person's id when the route
 * names one, '*' when it may be anyone (a role, a dimension, a bulk change). null = nothing.
 * Exported for tests.
 */
export function presenceIdentityChange(req: {
  method: string
  url: string
  isAdmin?: boolean
  user?: { id?: string } | null
}): string[] | null {
  if (req.method === 'GET' || req.method === 'HEAD' || !IDENTITY_ROUTES.test(req.url)) return null
  const path = req.url.split('?')[0]
  const self = req.user?.id ? String(req.user.id) : null
  const m =
    /^\/api\/(?:users|user-scopes|items\/nivaro_users)\/([^/]+)(?:\/(?:scopes|preferences)(?:\/.*)?)?$/.exec(
      path
    )
  if (m?.[1] === 'me') return self ? [self] : null
  // Anyone but an administrator changes only themself.
  if (!req.isAdmin) return self && m && m[1].toUpperCase() === self.toUpperCase() ? [self] : null
  if (m && UUID_RE.test(m[1])) return [m[1]]
  return ['*']
}

/**
 * Refresh every open Online list after a person's role, name or zones changed. Each replica keeps
 * its answer for ONLINE_TTL_MS, so the event goes out once those have expired everywhere — a
 * client refetching sooner could read the old answer from another replica.
 */
export function schedulePresenceIdentityRefresh(ids: string[], tenant = currentTenantKey()): void {
  resetPresenceOnlineCache()
  const timer = setTimeout(() => {
    resetPresenceOnlineCache()
    void import('../plugins/socketio.js')
      .then(({ notePresenceChanged }) => notePresenceChanged(tenant, ids))
      .catch(() => {})
  }, ONLINE_TTL_MS + 250)
  timer.unref?.()
}

/** Tests: drop every cached presence answer. */
export function resetPresenceOnlineCache(): void {
  baseCache.forget()
  adminExtrasCache.forget()
  signatureCache.forget()
  restrictionsCache.forget()
  viewerCache.forget()
}

/** Tests / benchmarks: how many signature answers were computed (cache misses). */
export const presenceOnlineCounters = { signatures: 0, persons: 0 }

const upper = (v: unknown) => String(v ?? '').toUpperCase()

/**
 * The online rows. Advisory data read on every presence event, so it must never lose a lock
 * fight against the heartbeat writes it reports on (staging logged 500s as the deadlock victim):
 * SQL Server reads without shared locks (NOLOCK — a row mid-update reads either way, both fine
 * here), and any dialect retries a deadlock once.
 */
function readOnlineRows(): Promise<Array<Record<string, unknown>>> {
  const since = new Date(Date.now() - ONLINE_WINDOW_MS)
  return withDeadlockRetry(
    () =>
      db
        .from(isMssql(db) ? db.raw('?? WITH (NOLOCK)', ['user_presence']) : 'user_presence')
        .where('last_seen', '>=', since)
        // Rows written offline come last, so the cap never drops someone online for them
        // (offline rows are read only for onlineByRowOrSocket's live-socket rescue).
        .orderByRaw('CASE WHEN is_online = ? THEN 1 ELSE 0 END, last_seen DESC', [false])
        .limit(200) as Promise<Array<Record<string, unknown>>>,
    { retries: 1 }
  )
}

/**
 * Online = `is_online` not false, OR a live socket says so. A closing tab writes is_online=false
 * for the whole person (its pagehide beacon) while their other tabs are still open, and those
 * only re-assert it on their next beat — the person read as offline for up to ~25 s (realtime
 * gaps 2026-11-17, presence minor). A live socket is the authority the other way round too; a
 * process that cannot tell (null) leaves the bit as it is. Exported for tests.
 */
export function onlineByRowOrSocket(
  rows: Array<Record<string, unknown>>,
  connected: ((userId: string) => boolean | null) | undefined
): Array<Record<string, unknown>> {
  return rows.filter((r) => {
    const flag = r.is_online
    if (flag !== false && flag !== 0) return true
    try {
      return connected?.(String(r.user_id ?? '')) === true
    } catch {
      return false
    }
  })
}

/**
 * Realtime audit L9: a machine account (integration, bot, service) is never listed as a person
 * online — its socket or a script's beat used to put it in everyone's Online list. Read on its
 * own so an older database without the column keeps every row. Exported for tests.
 */
export async function withoutMachineAccounts(
  rows: Array<Record<string, unknown>>,
  read: (ids: string[]) => Promise<string[]> = machineAccountIds
): Promise<Array<Record<string, unknown>>> {
  const ids = [...new Set(rows.map((r) => String(r.user_id ?? '')).filter(Boolean))]
  if (ids.length === 0) return rows
  let machines: Set<string>
  try {
    machines = new Set((await read(ids)).map(upper))
  } catch {
    return rows
  }
  return machines.size ? rows.filter((r) => !machines.has(upper(r.user_id))) : rows
}

/** A promise memo that forgets a failure, so the next caller retries instead of re-failing. */
function memo<T>(load: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null
  return () => {
    if (!p) {
      p = load()
      p.catch(() => {
        p = null
      })
    }
    return p
  }
}

async function loadPresenceBase(app: FastifyInstance): Promise<PresenceBase> {
  // A live socket is the authoritative signal: it ends the moment the tab
  // closes, where the timestamp window can only expire slowly. The window
  // stays as a fallback for a host with no socket, and covers the seconds
  // between an HTTP heartbeat and a socket connecting.
  // last_seen freshness is the ONLY authority for being online: the socket
  // flips is_online on disconnect, but its bookkeeping is per-process
  // memory, so every API restart stranded is_online=true bits and those
  // rows read as online FOREVER (the reported ghost-online bug). Beats
  // re-assert is_online=true every ~25s, so a false bit self-heals in one
  // beat while a closed tab (socket flip + no more beats) drops instantly.
  const connected = await import('../plugins/socketio.js')
    .then((m) => m.isUserConnected)
    .catch(() => undefined)
  const staffRows = await withoutMachineAccounts(
    onlineByRowOrSocket(await readOnlineRows(), connected)
  )
  // Partner chat: vendor heartbeats live in their own table (services/partner/presence.ts);
  // their rows join here and are filtered per viewer by reach (personAnswer).
  const { partnerPresenceRows } = await import('../services/partner/presence.js')
  const partnerRows = await partnerPresenceRows(new Date(Date.now() - ONLINE_WINDOW_MS))
  const partnerIds = new Set(partnerRows.map((r) => upper(r.user_id)))
  const rows = [...staffRows.filter((r) => !partnerIds.has(upper(r.user_id))), ...partnerRows]
  if (partnerRows.length)
    rows.sort(
      (a, b) =>
        String(a.display_name ?? '').localeCompare(String(b.display_name ?? '')) ||
        upper(a.user_id).localeCompare(upper(b.user_id))
    )

  let cfg: { fields?: string[]; scope_dimensions?: string[] } | null = null
  try {
    const settings = (await db('nivaro_settings').where({ id: 1 }).first()) as
      | Record<string, unknown>
      | undefined
    cfg = settings?.presence_display ? JSON.parse(String(settings.presence_display)) : null
  } catch {
    cfg = null
  }
  const fields = cfg?.fields?.length ? cfg.fields : ['role', 'page']
  const dimensions = cfg?.scope_dimensions ?? []
  let dimensionMeta: Array<{ name: string; label: string }> = []
  if (dimensions.length > 0) {
    try {
      const { listScopeDimensions } = await import('../services/user-scopes.js')
      dimensionMeta = (await listScopeDimensions())
        .filter((d) => dimensions.includes(d.name))
        .map((d) => ({ name: d.name, label: d.label }))
    } catch {
      dimensionMeta = dimensions.map((n) => ({ name: n, label: n }))
    }
  }

  // Everything below is about the listed PERSON, never the viewer, so it is read once for
  // everyone listed; each viewer's answer keeps only the people they may see.
  const userIds = rows.map((r) => String(r.user_id ?? '')).filter(Boolean)

  // Scope labels: one query per dimension for every listed user, not per user.
  const scopesByUser = new Map<string, Map<string, string[]>>()
  if (fields.includes('scopes') && dimensions.length > 0 && userIds.length > 0) {
    try {
      const { resolveScopeLabelsForUsers } = await import('../services/user-scopes.js')
      const resolved = await resolveScopeLabelsForUsers(userIds, dimensions)
      // Natural order ("Zone 1, Zone 2, Zone 3"), not the order the scope rows were written.
      const byName = (a: string, b: string) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
      for (const [uid, perDim] of resolved) {
        for (const [dim, labels] of perDim) perDim.set(dim, [...labels].sort(byName))
        scopesByUser.set(uid.toUpperCase(), perDim)
      }
    } catch {
      // Scope labels are decoration — never fail the online list over them.
    }
  }

  // Custom statuses (#33), "appear away" and managers, from the user rows.
  const statusByUser = new Map<string, { text: string; emoji: string | null }>()
  const awayByUser = new Set<string>()
  const managerByUser = new Map<string, string>()
  const identityByUser = new Map<string, { name: string | null; role_name: string | null }>()
  if (userIds.length > 0) {
    try {
      const prefRows = (await db('nivaro_users')
        .whereIn('id', userIds)
        .select(
          'id',
          'preferences',
          'manager_id',
          'first_name',
          'last_name',
          'email',
          'role'
        )) as Array<{
        id: string
        preferences: unknown
        manager_id?: string | null
        first_name?: string | null
        last_name?: string | null
        email?: string | null
        role?: string | null
      }>
      const roleIds = [...new Set(prefRows.map((pr) => pr.role).filter(Boolean))] as string[]
      const roleNames = new Map<string, string>()
      if (roleIds.length > 0) {
        const roles = (await db('nivaro_roles')
          .whereIn('id', roleIds)
          .select('id', 'name')) as Array<{
          id: string
          name: string | null
        }>
        for (const r of roles) if (r.name) roleNames.set(upper(r.id), r.name)
      }
      for (const pr of prefRows) {
        const uid = String(pr.id).toUpperCase()
        const name = [pr.first_name, pr.last_name].filter(Boolean).join(' ') || pr.email || null
        identityByUser.set(uid, {
          name,
          role_name: pr.role ? (roleNames.get(upper(pr.role)) ?? null) : null
        })
        if (pr.manager_id) managerByUser.set(uid, String(pr.manager_id).toUpperCase())
        const prefs = parsePrefs(pr.preferences)
        if (awayOverride(prefs)) awayByUser.add(uid)
        const cs = prefs.custom_status as
          | { text?: string; emoji?: string | null; expires_at?: string | null }
          | null
          | undefined
        if (!cs?.text) continue
        if (cs.expires_at && new Date(cs.expires_at).getTime() < Date.now()) continue
        statusByUser.set(uid, {
          text: String(cs.text),
          emoji: cs.emoji ? String(cs.emoji) : null
        })
      }
    } catch {
      /* decoration only — no manager known means stuck stays with admins */
    }
  }

  // #2852 — in a huddle right now (a transient mark beside any status they set).
  let huddling = new Set<string>()
  try {
    const { huddlingUsers } = await import('../services/huddle-presence.js')
    huddling = await huddlingUsers(
      app.redis as unknown as Parameters<typeof huddlingUsers>[0],
      currentTenantKey() || null,
      userIds
    )
  } catch {
    /* decoration only */
  }

  // Who is really at the keyboard: an admin masquerading as this user
  // refreshes a short-lived marker on every request (masquerade-marker.ts).
  const masqByUser = await activeMasquerades(app.redis, userIds.map(String))
  const adminNames = new Map<string, string>()
  if (masqByUser.size) {
    try {
      const admins = (await db('nivaro_users')
        .whereIn('id', [...new Set(masqByUser.values())])
        .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
      for (const a of admins)
        adminNames.set(
          String(a.id).toUpperCase(),
          [a.first_name, a.last_name].filter(Boolean).join(' ') || String(a.email ?? '')
        )
    } catch {
      /* decoration only */
    }
  }

  // A row with no name yet (created by a socket connect, or by a client whose beat failed) is
  // named from the account, so the list never shows "Unknown user" (staging 2026-10-24).
  const nameless = [
    ...new Set(
      rows
        .filter((r) => !String(r.display_name ?? '').trim())
        .map((r) => String(r.user_id ?? ''))
        .filter(Boolean)
    )
  ]
  if (nameless.length) {
    try {
      const people = (await db('nivaro_users')
        .whereIn('id', nameless)
        .select('id', 'first_name', 'last_name', 'email')) as Array<Record<string, unknown>>
      const names = new Map(
        people.map((p) => [
          upper(p.id),
          [p.first_name, p.last_name].filter(Boolean).join(' ') || String(p.email ?? '')
        ])
      )
      for (const r of rows)
        if (!String(r.display_name ?? '').trim())
          r.display_name = names.get(upper(r.user_id)) || null
    } catch {
      /* decoration only */
    }
  }

  // #1394 — stuck: at the keyboard, same route, nothing saved for ten minutes. Worked out for
  // everyone listed; shown only to admins and the person's own manager (person step).
  const stuckMinutesByUser = new Map<string, number>()
  try {
    const people = rows.map((r) => ({
      id: String(r.user_id ?? ''),
      idle: presenceRowIdle(r, awayByUser.has(upper(r.user_id))),
      // last_input (a key, click or tap) is what stuck weighs; it never leaves this step —
      // the shared rows below pick their fields by name.
      ...presenceRowInputs(r)
    }))
    if (people.length > 0) {
      const stuck = await stuckMinutes(people)
      for (const [uid, minutes] of stuck) stuckMinutesByUser.set(uid.toUpperCase(), minutes)
    }
  } catch {
    /* decoration only */
  }

  // A stable order (name, then id). The query reads the 200 freshest rows, but last_seen
  // moves on every heartbeat, so an answer in that order reshuffled the list each poll.
  rows.sort((a, b) => {
    const an = String(a.display_name ?? '').trim()
    const bn = String(b.display_name ?? '').trim()
    if (!an !== !bn) return an ? -1 : 1
    return (
      an.localeCompare(bn, undefined, { sensitivity: 'base' }) ||
      String(a.user_id ?? '').localeCompare(String(b.user_id ?? ''))
    )
  })

  return {
    rows,
    fields,
    dimensions,
    dimensionMeta,
    scopesByUser,
    statusByUser,
    awayByUser,
    identityByUser,
    huddling,
    masqByUser,
    adminNames,
    stuckMinutesByUser,
    managerByUser,
    // Only restricted viewers need it; read once per base for all of them.
    listed: memo(() => listedRestrictions([...new Set(userIds.map(upper))])),
    ...(await partnerRowsOf(userIds))
  }
}

/**
 * Partner chat: which listed people are partner accounts, and of which organisation (read once
 * per base). A read that fails marks the base `partnerUnknown` (never "nobody is a partner").
 */
async function partnerRowsOf(userIds: string[]): Promise<{
  partnerByUser: PresenceBase['partnerByUser']
  partnerUnknown: boolean
}> {
  const partnerByUser: PresenceBase['partnerByUser'] = new Map()
  if (userIds.length === 0) return { partnerByUser, partnerUnknown: false }
  try {
    const { partnerTablesPresent } = await import('../services/partner/config.js')
    if (!(await partnerTablesPresent())) return { partnerByUser, partnerUnknown: false }
    const rows: Array<Record<string, unknown>> = []
    for (let i = 0; i < userIds.length; i += 500)
      rows.push(
        ...((await db('nivaro_partner_members as m')
          .leftJoin('nivaro_partner_orgs as o', 'o.id', 'm.org_id')
          .whereIn('m.user_id', userIds.slice(i, i + 500))
          .select('m.user_id', 'm.org_id', 'o.name')) as Array<Record<string, unknown>>)
      )
    if (rows.length === 0) return { partnerByUser, partnerUnknown: false }
    const { partnerNouns } = await import('../services/partner/nouns.js')
    const nouns = await partnerNouns()
    for (const r of rows)
      partnerByUser.set(upper(r.user_id), {
        org_id: upper(r.org_id),
        org_name: String(r.name ?? ''),
        noun: nouns.one,
        noun_plural: nouns.many
      })
    return { partnerByUser, partnerUnknown: false }
  } catch {
    return { partnerByUser, partnerUnknown: true }
  }
}

/** A row the partner heartbeat wrote, or of a known partner person. */
function isPartnerRow(base: PresenceBase, uid: string, row: Record<string, unknown>): boolean {
  return base.partnerByUser.has(uid) || row.app === 'partner'
}

/**
 * Partner chat: of the partner people among `uids`, the ones `viewer` may see — every one for
 * an administrator, else only people of organisations that may reach the viewer
 * (services/partner/reach.ts). Unknown organisation or a failed check = hidden.
 */
async function partnerPeopleVisible(
  viewer: { id: string },
  isAdmin: boolean,
  partnerByUser: Map<string, { org_id: string }>,
  uids: string[]
): Promise<Set<string>> {
  const out = new Set<string>()
  const mine = uids.filter((u) => partnerByUser.has(u))
  if (mine.length === 0) return out
  if (isAdmin) return new Set(mine)
  try {
    const { reachableOrgsFor } = await import('../services/partner/reach.js')
    const orgs = await reachableOrgsFor(String(viewer.id), [
      ...new Set(mine.map((u) => partnerByUser.get(u)!.org_id))
    ])
    for (const u of mine) if (orgs.has(partnerByUser.get(u)!.org_id)) out.add(u)
  } catch {
    /* hidden */
  }
  return out
}

/** Administrator-only decoration, the same for every administrator of a tenant. */
async function loadAdminExtras(base: PresenceBase): Promise<PresenceAdminExtras> {
  const userIds = base.rows.map((r) => String(r.user_id ?? '')).filter(Boolean)
  // Live recordings (replay is an admin surface).
  const recordingByUser = new Map<string, string>()
  if (userIds.length > 0) {
    try {
      const recs = (await db('nivaro_session_recordings')
        .whereIn('user', userIds)
        .whereNull('ended_at')
        .orderBy('last_event_at', 'desc')
        .select('id', 'user')) as Array<{ id: string; user: string }>
      for (const r of recs) {
        const key = String(r.user).toUpperCase()
        if (!recordingByUser.has(key)) recordingByUser.set(key, String(r.id))
      }
    } catch {
      // Recording may be disabled entirely — absence just hides the action.
    }
  }
  // #1048 — which apps each person still has open on an old build (every replica's sockets,
  // judged against each app's newest page load). Absent for people whose every tab is current.
  let staleBuilds = new Map<string, unknown[]>()
  if (userIds.length > 0) {
    try {
      const { getClusterStaleBuilds } = await import('../plugins/socketio.js')
      staleBuilds = await getClusterStaleBuilds(isMultiTenant() ? currentTenantKey() || '-' : null)
    } catch {
      /* decoration only */
    }
  }
  return { recordingByUser, staleBuilds }
}

/** Every base row, built for one signature — nothing in it depends on the individual viewer. */
function buildRows(base: PresenceBase, isAdmin: boolean, extras: PresenceAdminExtras): BuiltRow[] {
  const { awayByUser, statusByUser, huddling, scopesByUser, masqByUser, adminNames } = base
  return base.rows.map((r) => {
    const uid = upper(r.user_id)
    const idle = presenceRowIdle(r, awayByUser.has(uid))
    // The user row wins over the heartbeat's copy; the copy covers a row the read missed.
    const who = base.identityByUser.get(uid)
    const out: Record<string, unknown> = {
      user_id: r.user_id,
      display_name: who?.name ?? r.display_name,
      role_name: who ? who.role_name : r.role_name,
      // The raw route can carry a record id the viewer may not read; everyone gets `page`
      // (labelled only through their own read access). Administrators keep the route.
      current_path: isAdmin ? r.current_path : undefined,
      last_seen: r.last_seen,
      // Reported by the client: the heartbeat alone cannot tell a person
      // at their desk from a tab left open. Older rows (written before the
      // column existed, or by a client that does not report it) read as
      // active rather than guessing at idle.
      // The flag is a client's claim; last_active is when it last saw real
      // input. Trusting the flag alone left people idle forever whenever a
      // client wrote presence without reporting it — the row said idle and
      // nothing ever said otherwise. Recent activity wins.
      // "Appear away" beats activity: the person asked to read as away.
      away: awayByUser.has(uid),
      is_idle: idle,
      // #1394 — 'active' | 'idle' | 'stuck'; stuck only for viewers who
      // may know it (admins, the person's manager), else active/idle. Set per person.
      state: idle ? 'idle' : 'active',
      stuck: null,
      // How long they've been away from the keyboard, for the "Idle · 12m"
      // label — null while active or unknown.
      idle_minutes: (() => {
        if (awayByUser.has(uid)) return null
        const active = r.last_active ? new Date(r.last_active as string).getTime() : 0
        if (!active) return null
        const mins = Math.floor((Date.now() - active) / 60_000)
        return mins >= Math.floor(IDLE_AFTER_MS / 60_000) ? mins : null
      })(),
      last_active: r.last_active ?? null,
      // Rendered per person (labels go through the viewer's own read access): the panel has
      // neither the display template nor the row.
      page: null,
      app: (r.app as string | null) ?? null,
      // No `typing_room` (realtime gaps P2): it named DMs (`dm:<A>:<B>`), private channels and
      // records to every viewer. Chat typing is a socket signal now (`chat:typing`, gated by
      // the chat room's canSeeRoom).
      // Flat list for the subtitle line, keyed map for grouping.
      custom_status: statusByUser.get(uid) ?? null,
      in_huddle: huddling.has(uid),
      scopes: [...(scopesByUser.get(uid)?.values() ?? [])].flat(),
      scopes_by_dimension: Object.fromEntries(scopesByUser.get(uid) ?? []),
      recording_id: extras.recordingByUser.get(uid) ?? null,
      ...(extras.staleBuilds.has(uid) ? { stale_build: extras.staleBuilds.get(uid) } : {}),
      // Set while an admin is masquerading as this user — the row is
      // theirs, the person behind it is someone else. ADMINS ONLY (Rob, army 11): who an
      // administrator is viewing as — and that administrator's id — is never shown to anyone
      // else. The signature step is per isAdmin, so the shared base keeps it untouched.
      masquerade:
        isAdmin && masqByUser.has(uid)
          ? {
              admin_id: masqByUser.get(uid) ?? null,
              admin_name: adminNames.get(masqByUser.get(uid) ?? '') ?? 'an administrator'
            }
          : null
    }
    if (isPartnerRow(base, uid, r)) {
      // Partner chat: a partner person's row says who and which organisation, never a page, a
      // role, scopes, a recording or a build.
      out.role_name = null
      out.current_path = undefined
      out.scopes = []
      out.scopes_by_dimension = {}
      out.recording_id = null
      out.custom_status = null
      out.in_huddle = false
      out.masquerade = null
      delete out.stale_build
      out.partner = base.partnerByUser.get(uid) ?? null
      return { uid, row: { ...r, current_path: null }, idle, out }
    }
    out.partner = null
    return { uid, row: r, idle, out }
  })
}

const NO_EXTRAS: PresenceAdminExtras = { recordingByUser: new Map(), staleBuilds: new Map() }

/** The rows one visibility signature may see, built once and shared by every viewer with it. */
async function signatureAnswer(
  base: PresenceBase,
  isAdmin: boolean,
  restrictions: Map<string, Set<string>>,
  tenant: string
): Promise<SignatureAnswer> {
  presenceOnlineCounters.signatures++
  // ── Who this signature may see ──────────────────────────────────────
  // A restricted user sees only people restricted the SAME way, plus admins
  // (who are visible to everyone). Each dimension the VIEWER restricts must
  // overlap: a Zone-1 viewer sees Zone-1 people; a Zone-1 + BLT viewer sees
  // only people who are both. Someone with NO restriction on a dimension the
  // viewer restricts is broader than the viewer and is therefore not shown —
  // that is what makes more restrictions mean a narrower view.
  //
  // Enforced here rather than in the client: this is a visibility boundary.
  // (The raw user_presence collection is still readable through /items for
  // anyone with read permission — sealing that needs a row filter on the
  // collection, which this does not attempt.)
  const listedIds = base.rows.map((r) => upper(r.user_id)).filter(Boolean)
  const visible =
    isAdmin || restrictions.size === 0 || listedIds.length === 0
      ? null
      : visibleUnderRestrictions(restrictions, listedIds, await base.listed())
  const extras =
    isAdmin && listedIds.length > 0
      ? await adminExtrasCache.get(tenant, () => loadAdminExtras(base))
      : NO_EXTRAS
  return { base, admin: isAdmin, built: buildRows(base, isAdmin, extras), visible }
}

/**
 * Army 11 (o2): a person's zones are not everyone's business. A non-admin sees another
 * person's scope labels only where they SHARE them — per dimension, the labels both hold (so
 * the chat list can still group a Zone 1 viewer's colleagues under Zone 1); a dimension the
 * viewer is not restricted on shows nothing. Their own row and administrators see it all.
 */
export function scopesForViewer(
  row: Map<string, string[]> | undefined,
  viewer: Map<string, string[]> | undefined,
  self: boolean
): Map<string, string[]> {
  if (!row) return new Map()
  if (self) return row
  const out = new Map<string, string[]>()
  for (const [dim, labels] of row) {
    const mine = new Set(viewer?.get(dim) ?? [])
    if (mine.size === 0) continue
    const shared = labels.filter((l) => mine.has(l))
    if (shared.length) out.set(dim, shared)
  }
  return out
}

/** One viewer's answer on top of their signature's: own row, labels, stuck. */
async function personAnswer(sig: SignatureAnswer, viewer: User): Promise<OnlineAnswer> {
  presenceOnlineCounters.persons++
  const { base } = sig
  const me = upper(viewer.id)
  // The viewer always sees themself, whatever their signature shows.
  const visible = sig.visible
  // Partner chat: a partner person is listed only for administrators and staff their
  // organisation may reach; with the partner read failed, partner rows reach admins only.
  const partnerOk = await partnerPeopleVisible(
    viewer,
    sig.admin,
    base.partnerByUser,
    sig.built.map((e) => e.uid)
  )
  const entries = sig.built.filter((e) => {
    if (e.uid === '') return false
    if (isPartnerRow(base, e.uid, e.row))
      return base.partnerByUser.has(e.uid) ? partnerOk.has(e.uid) : sig.admin
    return !visible || visible.has(e.uid) || e.uid === me
  })

  const recordLabels = await resolveRecordLabels(
    entries.map((e) => (e.row.current_path as string | null) ?? null),
    viewer
  )

  // #1394 — stuck reads their request log, which is more than the page they are on: shown to
  // admins and to the person's own manager only.
  const stuckByUser = new Map<string, { minutes: number; label: string | null }>()
  for (const e of entries) {
    const minutes = base.stuckMinutesByUser.get(e.uid)
    if (minutes == null) continue
    if (!sig.admin && base.managerByUser.get(e.uid) !== me) continue
    stuckByUser.set(e.uid, {
      minutes,
      label: stuckLabel(e.row.current_path as string | null, recordLabels)
    })
  }

  return {
    data: entries.map((e) => {
      const stuck = stuckByUser.get(e.uid) ?? null
      const scoped = sig.admin
        ? null
        : scopesForViewer(base.scopesByUser.get(e.uid), base.scopesByUser.get(me), e.uid === me)
      return {
        ...e.out,
        ...(scoped
          ? { scopes: [...scoped.values()].flat(), scopes_by_dimension: Object.fromEntries(scoped) }
          : {}),
        state: e.idle ? 'idle' : stuck ? 'stuck' : 'active',
        stuck,
        page: presencePageLabel(e.row.current_path as string | null, recordLabels)
      }
    }),
    config: {
      fields: base.fields,
      scope_dimensions: base.dimensions,
      // Human labels so a "Group by" control can offer "Zone" not "division".
      dimensions: base.dimensionMeta
    }
  }
}

/**
 * The per-person cache key: everything the person step reads about the caller (labels go
 * through their read access, which follows their id and role).
 * null = do not cache (an API-key caller carries key scopes that change what labels it may
 * read). The signature step is shared either way — visibility never reads key scopes.
 */
function viewerKey(user: User, isAdmin: boolean): string | null {
  if (user.api_key_scopes || user.api_key_scope_restrictions) return null
  return `${upper(user.id)}|${user.role ?? ''}|${isAdmin ? 1 : 0}`
}

/**
 * One person's online state as `viewer` sees it in their Online list: listed and not using
 * "Appear away" = online. Someone the list hides from the viewer reads offline. Exported for tests.
 */
export function userChipPresence(
  entries: ReadonlyArray<Record<string, unknown>>,
  userId: string
): { online: boolean; state: 'active' | 'idle' | 'stuck' | 'away' | 'offline' } {
  const want = upper(userId)
  const e = entries.find((x) => upper(x.user_id) === want)
  if (!e) return { online: false, state: 'offline' }
  if (e.away === true) return { online: false, state: 'away' }
  const st = e.state === 'idle' || e.state === 'stuck' ? e.state : 'active'
  return { online: true, state: st }
}

/** The /presence/online answer for one viewer (cached briefly; see the block comment above). */
export async function presenceOnlineFor(
  app: FastifyInstance,
  viewer: User,
  isAdmin: boolean
): Promise<OnlineAnswer> {
  const tenant = currentTenantKey()
  const compute = async () => {
    const restrictions = isAdmin
      ? new Map<string, Set<string>>()
      : await restrictionsCache.get(`${tenant}|${upper(viewer.id)}`, () =>
          viewerRestrictionsOf(viewer.id)
        )
    const sigKey = visibilitySignature(isAdmin, restrictions)
    const sig = await signatureCache.get(`${tenant}|${sigKey}`, async () =>
      signatureAnswer(
        await baseCache.get(tenant, () => loadPresenceBase(app)),
        isAdmin,
        restrictions,
        tenant
      )
    )
    return personAnswer(sig, viewer)
  }
  const vk = viewerKey(viewer, isAdmin)
  return vk == null ? compute() : viewerCache.get(`${tenant}|${vk}`, compute)
}

export async function presenceOnlineRoutes(app: FastifyInstance) {
  app.get('/online', { preHandler: requireAuth }, async (req, reply) => {
    const answer = await presenceOnlineFor(app, req.user!, !!req.isAdmin)
    return reply.send({
      data: answer.data,
      config: {
        fields: answer.config.fields,
        scope_dimensions: answer.config.scope_dimensions,
        // Where session replay lives. A headless host is served from its own
        // origin, so a relative link would hit ITS router and 404 — the admin
        // SPA is served by the API, so hand back an absolute URL and any host
        // can offer the action without hardcoding an environment.
        admin_url: adminBaseUrl(),
        dimensions: answer.config.dimensions
      }
    })
  })
  /**
   * Last seen + time zone for chosen people (#950, #951), under the same
   * visibility rule as /online — someone the viewer may not see is simply
   * absent from the answer. `timezone` is the person's own setting, else the
   * zone their browser reported at sign-in (`timezone_source` says which); null
   * when neither is known, so a header never claims a zone nobody reported.
   */
  app.get('/people', { preHandler: requireAuth }, async (req, reply) => {
    const raw = String((req.query as { ids?: string }).ids ?? '')
    const ids = [
      ...new Set(
        raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^[0-9a-f-]{36}$/i.test(s))
      )
    ].slice(0, 100)
    if (ids.length === 0) return reply.send({ data: [] })
    const visible = [...(await visibleToViewer(req.user!, !!req.isAdmin, ids))]
    if (visible.length === 0) return reply.send({ data: [] })
    const [presenceRows, userRows] = await Promise.all([
      Promise.all([
        db('user_presence').whereIn('user_id', visible).select('user_id', 'last_seen') as Promise<
          Array<{ user_id: string; last_seen: Date | null }>
        >,
        // Partner chat: a vendor person's last seen is in their own heartbeat table.
        (async () => {
          try {
            return (await db('nivaro_partner_presence')
              .whereIn('user_id', visible)
              .select('user_id', 'last_seen')) as Array<{ user_id: string; last_seen: Date | null }>
          } catch {
            return []
          }
        })()
      ]).then(([staff, partner]) => [...staff, ...partner]),
      db('nivaro_users')
        .whereIn('id', visible)
        .select(
          'id',
          'last_access',
          'preferences',
          'is_out_of_office',
          'ooo_end',
          'delegate_id',
          'delegate_expires_at'
        ) as Promise<
        Array<{
          id: string
          last_access: Date | null
          preferences: unknown
          is_out_of_office: boolean | number | null
          ooo_end: Date | null
          delegate_id: string | null
          delegate_expires_at: Date | null
        }>
      >
    ])
    // Out of office + who covers (#973, #988). A delegate is named only when
    // the delegation is live and the delegate can act — suspended or redacted
    // people are never suggested as the one to ask instead.
    const now = Date.now()
    const delegateIds = [
      ...new Set(
        userRows
          .filter(
            (u) =>
              !!u.is_out_of_office &&
              u.delegate_id &&
              (!u.delegate_expires_at || new Date(u.delegate_expires_at).getTime() > now)
          )
          .map((u) => String(u.delegate_id))
      )
    ]
    const delegates = delegateIds.length
      ? ((await db('nivaro_users')
          .whereIn('id', delegateIds)
          .where((q) => q.whereNull('status').orWhereNot('status', 'suspended'))
          .where((q) => q.whereNull('is_redacted').orWhere('is_redacted', false))
          .select('id', 'first_name', 'last_name', 'email')) as Array<{
          id: string
          first_name: string | null
          last_name: string | null
          email: string | null
        }>)
      : []
    const delegateById = new Map(
      delegates.map((d) => [
        String(d.id).toUpperCase(),
        {
          id: d.id,
          name: [d.first_name, d.last_name].filter(Boolean).join(' ') || d.email || 'their delegate'
        }
      ])
    )
    const seen = new Map<string, number>()
    for (const r of presenceRows) {
      const t = r.last_seen ? new Date(r.last_seen).getTime() : 0
      const k = String(r.user_id).toUpperCase()
      if (t > (seen.get(k) ?? 0)) seen.set(k, t)
    }
    const data = userRows.map((u) => {
      const k = String(u.id).toUpperCase()
      const prefs = parsePrefs(u.preferences)
      const access = u.last_access ? new Date(u.last_access).getTime() : 0
      const last = Math.max(seen.get(k) ?? 0, access)
      const profileTz = typeof prefs.timezone === 'string' && prefs.timezone ? prefs.timezone : null
      // Profile zone first, else the zone their browser reported at sign-in (#2484).
      const browserTz =
        typeof prefs.browser_timezone === 'string' && prefs.browser_timezone
          ? prefs.browser_timezone
          : null
      const tz = profileTz ?? browserTz
      const wh = prefs.working_hours as { start?: unknown; end?: unknown } | null | undefined
      return {
        user_id: u.id,
        last_seen: last ? new Date(last).toISOString() : null,
        timezone: tz,
        timezone_source: profileTz ? 'profile' : browserTz ? 'browser' : null,
        working_hours:
          wh && typeof wh.start === 'string' && typeof wh.end === 'string'
            ? { start: wh.start, end: wh.end }
            : null,
        away: awayOverride(prefs),
        out_of_office: !!u.is_out_of_office,
        ooo_end: u.is_out_of_office && u.ooo_end ? new Date(u.ooo_end).toISOString() : null,
        delegate:
          u.is_out_of_office && u.delegate_id
            ? (delegateById.get(String(u.delegate_id).toUpperCase()) ?? null)
            : null
      }
    })
    return reply.send({ data })
  })
}

// Admin routes — requireAdmin, registered under strict CORS scope
export async function presenceAdminRoutes(app: FastifyInstance) {
  // ── GET /sessions ────────────────────────────────────────────────────────
  app.get('/sessions', { preHandler: requireAdmin }, async (_req, reply) => {
    if (!app.redis) return reply.code(503).send({ error: 'Redis unavailable' })
    const sessions = await getActiveSessions(app)
    return { data: sessions, total: sessions.length }
  })

  // ── DELETE /sessions/:sessionId ──────────────────────────────────────────
  app.delete<{ Params: { sessionId: string } }>(
    '/sessions/:sessionId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (!app.redis) return reply.code(503).send({ error: 'Redis unavailable' })
      const sessionId = sanitizeId(req.params.sessionId)
      await app.redis.del(sessionKeyPrefix() + sessionId)
      if (app.io) {
        const sessions = await getActiveSessions(app)
        app.io.to(adminRoom()).emit('presence:update', { sessions })
      }
      return reply.code(204).send()
    }
  )

  // ── GET /users/:userId ──────────────────────────────────────────────────
  // Online status for a specific CMS user — used by the UserChip contact card. Realtime audit M7
  // (2026-11-18): answered from the caller's own Online list (presenceOnlineFor), so the dot
  // follows the list's visibility rules and "Appear away", and someone working only in the admin
  // app (which sends no tracker pings) reads online. It used to read the embeddable-tracker
  // sessions, open to any id and blind to both rules.
  app.get<{ Params: { userId: string } }>(
    '/users/:userId',
    { preHandler: requireAuth },
    async (req, reply) => {
      let answer: OnlineAnswer
      try {
        answer = await presenceOnlineFor(app, req.user!, !!req.isAdmin)
      } catch {
        return reply.send({ online: false, state: 'offline' })
      }
      return reply.send(userChipPresence(answer.data, req.params.userId))
    }
  )

  // ── GET /:collection/:item ───────────────────────────────────────────────
  // Current viewers of a specific item (for the admin UI item editor).
  // Matches active presence sessions whose pageUrl path is /collections/:collection/:item.
  app.get<{ Params: { collection: string; item: string } }>(
    '/:collection/:item',
    { preHandler: requireAuth },
    async (req, reply) => {
      if (!app.redis) return reply.code(503).send({ error: 'Redis unavailable' })
      const { collection, item } = req.params
      // Who is looking at a record is about that record: hidden → nobody.
      if (!(await canSeeRecord(req.user!, collection, item, { isAdmin: req.isAdmin }))) {
        return reply.send({ data: [] })
      }
      const suffix = `/collections/${collection}/${item}`

      const sessions = await getActiveSessions(app)
      const seen = new Set<string>()
      const viewers: Array<{ user: string | null; name: string | null; since: string }> = []

      for (const s of sessions) {
        let path: string
        try {
          path = new URL(s.pageUrl).pathname
        } catch {
          path = s.pageUrl
        }
        if (path !== suffix && !path.endsWith(suffix)) continue
        // An anonymous ping names nobody (its name is the sender's claim).
        if (!s.userId) continue

        const key = s.userId
        if (seen.has(key)) continue
        seen.add(key)
        viewers.push({
          user: s.userId ?? null,
          name: s.userName ?? s.userEmail ?? null,
          since: s.firstSeen
        })
      }

      return reply.send({ data: viewers })
    }
  )
}
