import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream'
import fastifyCors from '@fastify/cors'
import fastifyMultipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import fastify from 'fastify'
import { registerSession } from './auth/session.js'
import { config } from './config.js'
import { db } from './db/index.js'
import { runInBackgroundPool } from './db/pool-context.js'
import { getTenantId, getTenantSlug } from './db/tenant-context.js'
import { loadCloudExtensions, loadExtensions, setApp } from './extensions/loader.js'
import { registerFileCleanup } from './hooks/file-cleanup.js'
import { isMalformedIdRefusal } from './lib/bad-id-param.js'
import {
  anonymousBodyTooLarge,
  capStream,
  defaultBodyLimit,
  largeBodyLimit,
  needsStreamingCap,
  routeBodyLimit
} from './lib/body-limits.js'
import { clientLeft } from './lib/client-left.js'
import { describeDbRefusal, errorText, serverFaultMessage } from './lib/db-refusal.js'
import { applyEarlyHints, loadEarlyHints } from './lib/early-hints.js'
import { registerJsonBodyParser } from './lib/json-body.js'
import { applySecurityHeaders } from './lib/security-headers.js'
import { isSourceMapPath, sourceMapsPublic } from './lib/source-maps.js'
import { adminAssetCacheControl } from './lib/static-cache.js'
import { fastifyTrustProxy, trustProxyFromEnv } from './lib/trust-proxy.js'
import { scopeRefusalBody } from './middleware/authenticate.js'
import { getMetaDb, tenantHook } from './middleware/tenant.js'
import { resolveWorkspace } from './middleware/workspace.js'
import { apiLoggerPlugin } from './plugins/api-logger.js'
import { chainPlugin } from './plugins/chain.js'
import { cronPlugin } from './plugins/cron.js'
import { registerEtags } from './plugins/etag.js'
import { graphqlPlugin } from './plugins/graphql.js'
import { legacyCompatRoutes } from './plugins/legacy-compat.js'
import { metricsPlugin } from './plugins/metrics.js'
import { callerRateLimitPlugin, rateLimitPlugin } from './plugins/rate-limit.js'
import { redisPlugin } from './plugins/redis.js'
import { REQUEST_ID_HEADER, requestTracePlugin } from './plugins/request-trace.js'
import { recordRoomHasViewers, socketioPlugin } from './plugins/socketio.js'
import { trafficActionsPlugin } from './plugins/traffic-actions.js'
import { adminProvisionRoutes } from './routes/admin/provision.js'
import { adminTrafficTenantRoutes } from './routes/admin/traffic-tenants.js'
import { loadScheduledFlows } from './routes/flows.js'
import { formRendererRoutes } from './routes/form-renderer.js'
import { formStatusPublicRoutes } from './routes/form-status.js'
import { registerRoutes } from './routes/index.js'
import { oauthPublicRoutes } from './routes/oauth.js'
import { partnerNamespaceGuard } from './routes/partner/namespace.js'
import { presencePublicRoutes } from './routes/presence.js'
import { sharePublicRoutes } from './routes/share-links.js'
import { statusPublicRoutes } from './routes/status.js'
import { setPulseApp } from './services/activity.js'
import { registerAgentPresence } from './services/agent-presence.js'
import type { BootPhaseRunner } from './services/app-boot-passes.js'
import { installAppInject } from './services/app-inject-host.js'
import { bootPhase } from './services/boot-phases.js'
import { registerAppUsage } from './services/capacity/app-usage.js'
import { registerAppRateLimit } from './services/capacity/enforce.js'
import { CRON_DESCRIPTIONS } from './services/cron-descriptions.js'
import { registerMissedCronProbe } from './services/cron-misses.js'
import {
  answerDbUnavailable,
  noteCutStatement,
  requestDbFailure,
  sendDbUnavailable
} from './services/db-outage.js'
import {
  isMultiTenant,
  isNivaroCloud,
  perAppJobs,
  tenantSource
} from './services/deployment-mode.js'
import { enrichErrorPayload, noteDbRefusal } from './services/error-enrich.js'
import { logRouteError } from './services/error-log-level.js'
import { stableIssueKey, trackError } from './services/error-tracking.js'
import { callExternalApi } from './services/external-apis.js'
import { hubIndexFor } from './services/hub/brand.js'
import { hubLinkToken } from './services/hub/mode.js'
import { importerServes } from './services/import-handoff.js'
import { maintenanceFreezeHook, retiredRequestHook } from './services/maintenance-freeze.js'
import { markMcpInnerRequest } from './services/mcp-config.js'
import { registerCorePartnerAccounts } from './services/partner/membership.js'
import {
  partnerHostEarlyGate,
  partnerHostLateGate,
  partnerHostsEnvWarning
} from './services/partner-hosts.js'
import { processRole } from './services/process-role.js'
import { registerQueueSnapshotCron } from './services/queue-snapshots.js'
import {
  RETENTION_PASS_CRON,
  runAppRetentionPass,
  runSelfHostedRetentionPass,
  startStaleImportSweep
} from './services/retention-pass.js'
import { maskUrlQuery } from './services/secret-mask.js'
import { noteAccessDenied } from './services/security-alerts.js'
import { registerStagedImportWorker } from './services/staged-import-worker.js'
import {
  getHubTenantSource,
  startHubTenantSource,
  stopHubTenantSource
} from './services/tenancy/hub-source.js'
import { registerTrackerCrons } from './services/trackers/crons.js'
import { registerTrackerFlows } from './services/trackers/flow-ops.js'
import { registerTrackerHealthReadiness } from './services/trackers/health-readiness.js'
import { NIVARO_VERSION } from './version.js'

export async function buildServer() {
  // File-size ceiling from settings, read BEFORE the server exists because it
  // feeds fastify's GLOBAL bodyLimit too (the large ceiling = file ceiling +
  // headroom for big JSON bodies; a BID template re-import once died on a 1MB
  // global). Core routes are lowered to BODY_LIMIT_MB (default 1MB) by the
  // onRoute hook below unless their group receives large bodies — see
  // lib/body-limits.ts (M20, security audit 2026-10-27).
  const _fsMb = isMultiTenant()
    ? null
    : await db('nivaro_settings')
        .first('file_max_size_mb')
        .catch(() => null)
  const _fileSizeMb = (_fsMb?.file_max_size_mb as number | null) ?? 50
  const smallBodyLimit = defaultBodyLimit()
  const trustProxy = trustProxyFromEnv()

  const app = fastify({
    bodyLimit: largeBodyLimit(_fileSizeMb),
    // TRUST_PROXY: true | false | hop count | IP/CIDR list (M14) — lib/trust-proxy.ts.
    trustProxy: fastifyTrustProxy(trustProxy.value),
    // A uuid request id (never a client-supplied one: requestIdHeader stays off). The request
    // trace adopts it, so the reqId on every req.log line is the same id as the api_logs row,
    // the x-nivaro-request-id header and the trace — one id joins a server error to its request.
    genReqId: () => randomUUID(),
    logger: {
      level: config.LOG_LEVEL,
      // Request lines never carry the query string: tokens and tickets ride some URLs
      // (?st=, ?token=, ?code=), and log lines are shipped to the long-history store.
      serializers: {
        req: (req: {
          method?: string
          url?: string
          host?: string
          ip?: string
          socket?: { remotePort?: number }
        }) => ({
          method: req.method,
          // The path can carry a credential too (/command/kiosk/<token>): masked.
          url: maskUrlQuery(String(req.url ?? '').split('?')[0]),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort
        })
      },
      // Log viewer (#156): tee every line into the in-process ring buffer.
      hooks: {
        logMethod(args: unknown[], method: (...a: unknown[]) => void, level: number) {
          try {
            const parts = args.map((a) =>
              typeof a === 'string' ? a : a instanceof Error ? a.message : JSON.stringify(a)
            )
            void import('./services/log-ring.js').then(({ pushLog }) =>
              pushLog(level, parts.join(' '))
            )
          } catch {
            /* the log line itself must never fail */
          }
          method.apply(this, args)
        }
      },
      ...(config.NODE_ENV === 'development'
        ? {
            transport: {
              target: 'pino-pretty',
              options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' }
            }
          }
        : {})
    },
    ajv: { customOptions: { strict: false } },
    pluginTimeout: 30000
  })

  if (trustProxy.warning) app.log.warn(`[boot] ${trustProxy.warning}`)
  {
    // The retired PARTNER_HOSTS / PARTNER_HOST_PROOF settings: ignored, said once.
    const partnerProblem = partnerHostsEnvWarning()
    if (partnerProblem) app.log.warn(`[boot] ${partnerProblem}`)
    // Partner workspaces: core answers the partner account check and lister from its own tables.
    registerCorePartnerAccounts()
  }
  // A Hub shared deployment: an in-process call made inside an app (an extension's inject, core's
  // callAsCaller through req.server) reaches that app, never localhost's (services/app-inject-host.ts).
  installAppInject(app)

  // M20 — core routes get the small body ceiling unless their group receives large bodies or
  // they declare their own; routes registered after `coreRoutes` closes (extensions, often
  // lazily) keep the large global one. lib/body-limits.ts.
  let coreRoutes = true
  // Core owns /api/partner/: a route there not registered by routes/partner (an extension's)
  // fails at registration — it would skip the partner gates (routes/partner/namespace.ts).
  app.addHook('onRoute', partnerNamespaceGuard)
  app.addHook('onRoute', (route) => {
    const limit = routeBodyLimit(route, { core: coreRoutes, small: smallBodyLimit })
    if (limit !== undefined) route.bodyLimit = limit
  })

  // Every response to a signed-in caller names the running build — clients use it to notice a
  // deploy (client-version.ts). Anonymous answers leave it out; GET /api/version stays the
  // public "what is running" probe.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.user || req.headers.authorization || req.session?.userId) {
      reply.header('X-Nivaro-Version', NIVARO_VERSION)
    }
    // M21 — nosniff, referrer policy, framing (SAMEORIGIN / frame-ancestors), base-uri,
    // object-src, HSTS over https. A route's own header wins. lib/security-headers.ts.
    applySecurityHeaders(req, reply)
    return payload
  })

  // ─── Partner hosts (nivaro_partner_hosts: Partner workspaces → Hosts) ──
  // The FIRST onRequest hook of the process: a request carrying the edge proxy's proof (in cloud,
  // the Worker's partner header) is a partner request, and only what may answer on a partner host
  // passes — everything else 404s here, before CORS preflights, rate limits, the session, every
  // plugin's hooks and every route (services/partner-hosts.ts; the source-order test in
  // routes/partner-host-routes.guard.test.ts keeps it first). Synchronous: a database host is
  // provisional (strict) until the late gate reads its row — right after this hook self-hosted,
  // right after the tenant hook in a multi-tenant process (a tenant's tables are readable only
  // then). Refused partner requests skip the anonymous rate limit by design: the gate is cheap
  // and answers before it.
  app.addHook('onRequest', partnerHostEarlyGate)
  if (!isMultiTenant()) app.addHook('onRequest', partnerHostLateGate)

  // An importer (NIVARO_ROLE=importer) runs staged imports and nothing else: it answers health,
  // readiness, version and metrics, and 404s every other path with a sentence (a misrouted
  // proxy should be obvious). services/import-handoff.ts.
  // An exporter (NIVARO_ROLE=exporter) is the same shape for background exports
  // (services/export-handoff.ts).
  if (processRole() === 'importer' || processRole() === 'exporter') {
    const role = processRole()
    app.addHook('onRequest', async (req, reply) => {
      if (importerServes(req.url)) return
      return reply.code(404).send({
        error: 'Not found',
        message: `${req.method} ${req.url.split('?')[0]} is not served by an ${role} process (NIVARO_ROLE=${role}): route it to the web processes.`
      })
    })
  }

  // ─── Cloud multi-tenant: resolve tenant DB per request ────────────────────
  // Only active in a multi-tenant process. Self-hosted: this hook is never
  // registered — behaviour is identical to before for self-hosted users.
  if (isMultiTenant()) {
    app.addHook('onRequest', tenantHook)
    // Partner hosts: a candidate's host row is read in its tenant (services/partner-hosts.ts).
    app.addHook('onRequest', partnerHostLateGate)
  }
  // Nivaro Cloud operator routes (not on a Hub shared deployment).
  if (isNivaroCloud()) {
    // Internal provisioning endpoint — not tenant-scoped, no tenant hook needed
    await app.register(adminProvisionRoutes)
    // #1185 — the operator's noisy-tenant ranking (same provision secret, tenant-free path)
    await app.register(adminTrafficTenantRoutes)
  }

  // application/json: empty body = undefined (the SDK sends the header on bodyless writes),
  // __proto__ / constructor.prototype keys stripped, raw text kept only for signed webhooks.
  registerJsonBodyParser(app)

  // ─── CORS ──────────────────────────────────────────────────────────────────
  // Default: open to all origins, no credentials — tracker runs on external
  // sites, token (Bearer) clients work cross-origin, and the admin UI is
  // same-origin in prod (Vite proxy makes it same-origin in dev).
  // CORS_ORIGINS (comma-separated) switches to an explicit allowlist WITH
  // credentials, for external frontends that need cookie-session auth.
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
  await app.register(
    fastifyCors,
    // Browser callers on another origin may read the request id (SDK NivaroError.requestId).
    corsOrigins.length > 0
      ? { origin: corsOrigins, credentials: true, exposedHeaders: [REQUEST_ID_HEADER] }
      : { origin: '*', credentials: false, exposedHeaders: [REQUEST_ID_HEADER] }
  )

  // ─── Multipart (file uploads) ──────────────────────────────────────────────
  // File ceiling read above (it also sets the global bodyLimit).
  await app.register(fastifyMultipart, {
    limits: { fileSize: _fileSizeMb * 1024 * 1024 }
  })

  // ─── Redis ─────────────────────────────────────────────────────────────────
  await app.register(redisPlugin)

  // Hub phase 6 final review (core) M4: a hub-linked dedicated app (HUB_TOKEN, one app in this
  // process) reads its retired flag (moved away by the Hub) before the scheduler lease election
  // (cron plugin) and the drainers below start, so a retired app that restarts never ticks or
  // drains into the moved app's database, not even for the moment before index.ts read it. An
  // unanswered read leaves the state unknown, which acts retired (services/hub-link/retire.ts).
  if (hubLinkToken() && tenantSource() === null && app.redis) {
    const { startRetiredWatch } = await import('./services/hub-link/retire.js')
    await startRetiredWatch(app.redis)
  }

  // A Hub shared deployment's tenant list (the tenant hook above reads it): sealed Redis copy
  // first, then the Hub. Started here because it needs Redis; it never throws on a Hub outage.
  if (tenantSource() === 'hub') {
    await startHubTenantSource({ redis: app.redis ?? null })
    app.addHook('preClose', async () => stopHubTenantSource())
  }
  // Hub capacity (services/capacity/*): per-app limits as every later route's last preHandler,
  // after its own authentication (shared only), and
  // per-app request counts + process figures for the Hub's capacity view (shared or hub-linked).
  if (tenantSource() === 'hub') registerAppRateLimit(app)
  if (tenantSource() === 'hub' || (hubLinkToken() && tenantSource() === null)) registerAppUsage(app)

  // ─── Rate limiting + API analytics logging ────────────────────────────────
  // Tracing goes first so its onRequest hook opens the phase context before
  // anything downstream can want to record a span into it.
  // Integration event chain per request (or adopted from an in-process
  // app.inject caller) — the API log row and every write it causes carry it.
  await app.register(chainPlugin)
  await app.register(requestTracePlugin)
  // Before anything reads headers: an in-process MCP tool call's marker becomes a request flag.
  app.addHook('onRequest', markMcpInnerRequest)
  // rt8 #21 — an agent's tool call that read or wrote one record shows on that record.
  registerAgentPresence(app, recordRoomHasViewers)
  await app.register(rateLimitPlugin)
  // Traffic Map debug windows + temporary caches (#2215 / #2273) — timed rules every replica honours.
  await app.register(trafficActionsPlugin)
  // Ahead of the request log, so the log keeps the answer the caller received.
  app.addHook('onSend', async (req, reply, payload) => {
    const body = scopeRefusalBody(req, reply.statusCode, payload)
    if (body === null) return payload
    void reply.header('content-length', Buffer.byteLength(body))
    return body
  })
  // Error answers that say what to do: hint / fields / request_id on 4xx-5xx JSON bodies, and
  // database refusals in field labels (services/error-enrich.ts). After the scope rewrite, ahead
  // of the request log.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode < 400) return payload
    const body = await enrichErrorPayload(req, reply, payload)
    if (body === null) return payload
    void reply.header('content-length', Buffer.byteLength(body))
    return body
  })
  // SOC 2 CC7 — a refused request (403) counts against its caller; a burst alerts the
  // administrators once (services/security-alerts.ts: Redis counter shared by every replica).
  // onSend, not onResponse: it still runs inside the tenant's context in cloud mode.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode === 403) noteAccessDenied(req)
    return payload
  })
  // #2439 — per-viewer ETag + 304 on record / metadata / layout reads; ahead of the request log.
  registerEtags(app)
  await app.register(apiLoggerPlugin)
  // #1088 — Prometheus /api/metrics + per-route request histograms.
  await app.register(metricsPlugin)

  // ─── Sessions ─────────────────────────────────────────────────────────────
  await registerSession(app)

  // Hub phase 6 (ruling M17): a retired app answers APP_MOVED before routing has a say — paths
  // with no route and routes whose own onRequest answers first included (maintenance-freeze.ts).
  app.addHook('onRequest', retiredRequestHook)

  // ─── Abuse limits that need to know who is signed in (M15 / M20) ──────────
  // After the session plugin: a verified session is known here, a cookie alone is not.
  // A body over the small ceiling needs a credential before it is read at all.
  app.addHook('onRequest', async (req, reply) => {
    if (anonymousBodyTooLarge(req, smallBodyLimit)) {
      return reply.code(413).send({
        statusCode: 413,
        error: 'Payload Too Large',
        message: 'Sign in to send a request this large.',
        code: 'FST_ERR_CTP_BODY_TOO_LARGE'
      })
    }
  })
  // A body with no declared size (chunked) from a caller with no credential is counted while
  // it streams and cut off with 413 past the small ceiling.
  app.addHook('preParsing', async (req, _reply, payload) => {
    if (!needsStreamingCap(req, smallBodyLimit)) return payload
    const capped = capStream(smallBodyLimit)
    pipeline(payload, capped, () => {})
    return capped
  })
  await app.register(callerRateLimitPlugin)

  // ─── Socket.io ────────────────────────────────────────────────────────────
  const collectedRoutes: string[] = []
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const m of methods) {
      if (m === 'HEAD' || m === 'OPTIONS') continue
      collectedRoutes.push(`${m} ${route.url}`)
    }
  })

  await app.register(socketioPlugin)
  // Global io + journal wiring (realtime sprint): services with no app in
  // scope emit through the holder; the event journal (#266) shares the
  // app Redis connection. realtime-server.ts (NIVARO_ROLE=realtime) mirrors the parts the
  // socket handlers need — a new one goes in both.
  {
    const { setAppRef, setIo } = await import('./services/io-holder.js')
    setIo(app.io)
    setAppRef(app)
    const { wireOpsLive } = await import('./services/ops-live.js')
    wireOpsLive()
    // rt2 #17 / #19 — owner changes announce per open record; the people directory goes live.
    const { wireOwnerChangeLive } = await import('./services/owner-change-live.js')
    wireOwnerChangeLive()
    const { wirePeopleLive } = await import('./services/people-live.js')
    wirePeopleLive()
    const { setJournalRedis } = await import('./services/event-journal.js')
    setJournalRedis(app.redis)
    const { setExtensionRoutes, startTrafficMapEmitter } = await import('./services/traffic-map.js')
    const { extensionRoutes } = await import('./extensions/loader.js')
    setExtensionRoutes(extensionRoutes) // live Map: routes registered later are seen
    // One store per process self-hosted; per tenant in cloud mode, each tenant's frames going to
    // its own room (#1132). Frames carry the process id so pages can merge nodes (#1098).
    {
      const { INSTANCE_ID } = await import('./services/instance-roster.js')
      const stopTrafficMap = startTrafficMapEmitter({ node: INSTANCE_ID })
      app.addHook('onClose', async () => stopTrafficMap())
    }
    const { initItemEvents, closeItemEvents } = await import('./services/item-events.js')
    await initItemEvents(app.redis)
    app.addHook('onClose', async () => {
      await closeItemEvents()
    })
    // Chat channel registry clears reach every replica (a new group is usable at once).
    await (await import('./services/chat.js')).wireChatRegistryRelay()
    // Slim parity: the media worker (a full-image process that ticks crons,
    // or MEDIA_WORKER=on) drains clips, captions, upload extras and replay
    // videos that slim processes handed off (services/media-handoff.ts).
    {
      const { startMediaWorker, stopMediaWorker } = await import('./services/media-handoff.js')
      const { INSTANCE_ID } = await import('./services/instance-roster.js')
      const { NIVARO_VERSION } = await import('./version.js')
      void startMediaWorker({
        redis: app.redis,
        log: app.log,
        instance: INSTANCE_ID,
        name: process.env.NIVARO_INSTANCE?.trim() || null,
        version: NIVARO_VERSION
      }).catch((err) => app.log.warn({ err }, '[media-worker] did not start'))
      app.addHook('onClose', async () => stopMediaWorker())
    }
    // Staged imports run on the importer (NIVARO_ROLE=importer); the cron worker drains only
    // while no importer beats; a single process drains itself (services/import-handoff.ts).
    // A Hub shared deployment drains per app (each app's `staged-imports` tick); here it starts
    // only the deployment's kick subscriber, once, outside any app. Nivaro Cloud: neither.
    if (!isMultiTenant() || perAppJobs()) {
      const { startImportDrainer } = await import('./services/staged-import-worker.js')
      void startImportDrainer(app).catch((err) =>
        app.log.warn({ err }, '[import-worker] did not start')
      )
      // Background exports handed off by web processes run on the exporter, else the same
      // drainers (services/export-handoff.ts; EXPORT_HANDOFF=off keeps every export where it
      // started). A Hub shared deployment drains per app: a pass over every app plus the
      // deployment's kicks, started once here, outside any app (services/export-worker.ts).
      {
        const { startExportDrainer } = await import('./services/export-worker.js')
        void startExportDrainer(app).catch((err) =>
          app.log.warn({ err }, '[export-worker] did not start')
        )
      }
    }
    // Export temp files a stopped process left behind: swept at boot and every hour
    // (services/export-files.ts).
    {
      const { setExportProcessTag, startExportTempSweeper } = await import(
        './services/export-files.js'
      )
      const { INSTANCE_ID, listInstances } = await import('./services/instance-roster.js')
      // Each process writes in its own sub-directory (p-<instance id>); the dirs of processes
      // that left the roster are swept with their leftovers.
      setExportProcessTag(INSTANCE_ID)
      const stopSweeper = startExportTempSweeper(3_600_000, async () => {
        const list = await listInstances().catch(() => [])
        return list.length ? new Set(list.map((r) => String(r.id ?? ''))) : null
      })
      app.addHook('onClose', async () => stopSweeper())
    }
    // Realtime event pipeline: journaled events cross replicas on a Redis
    // stream (#1737); the durable journal (#1673) keeps the sequence ahead of
    // a Redis that lost its keys. Both fail open — events still flow without.
    {
      const { initEventStream, closeEventStream } = await import('./services/event-stream.js')
      await initEventStream(app.redis)
      const { alignJournalSequence, flushJournal } = await import('./services/event-journal.js')
      void alignJournalSequence()
      // Post-mortem 3.3 — /events/stream hears other replicas' record changes too.
      const { startSseRemoteBridge } = await import('./services/sse-hub.js')
      startSseRemoteBridge()
      const { wireJournalFallback } = await import('./services/event-journal.js')
      const stopFallback = wireJournalFallback(app.redis)
      app.addHook('onClose', async () => stopFallback())
      // Post-mortem 3.3 — the realtime board: what every process's sockets know (viewers, page
      // pings, socket lists), shared once a second process is around (services/realtime-board.ts):
      // replicas that all serve sockets, a realtime tier, SOCKETS=off readers. A lone process
      // only registers itself every 5 s. Self-hosted and a Hub shared deployment (app-scoped
      // rooms; no answers by user id alone); never Nivaro Cloud (per-process answers).
      const { realtimeBoardRuns, socketsServed } = await import('./services/process-role.js')
      if (realtimeBoardRuns() && app.redis) {
        const { startBoard } = await import('./services/realtime-board.js')
        const { localBoardCollector } = await import('./plugins/socketio.js')
        const stopBoard = startBoard(app.redis, {
          serves: socketsServed(),
          collect: localBoardCollector(app.io)
        })
        // Off the board as soon as the drain starts, so nobody trusts this process's viewers.
        app.addHook('preClose', async () => stopBoard())
      }
      const { flushRawWriteQueue } = await import('./services/raw-write-announcer.js')
      app.addHook('onClose', async () => {
        flushRawWriteQueue()
        await flushJournal().catch(() => {})
        await closeEventStream()
      })
    }
    const { setTransitionGuardRedis } = await import('./services/transition-guard.js')
    setTransitionGuardRedis(app.redis)
    // Readiness results are shared by every replica (and refreshed by one).
    const { setReadinessRedis } = await import('./services/readiness.js')
    setReadinessRedis(app.redis)
    // Phone alerts drop rows whose static token / API key stopped working (services/phone-push.ts).
    const { setPhonePushRedis } = await import('./services/phone-push.js')
    setPhonePushRedis(app.redis)
    // #2441 — configuration reads shared across processes (a fresh replica starts warm).
    const { setMetadataL2Redis } = await import('./db/metadata-l2.js')
    setMetadataL2Redis(app.redis)
    // Predictive SLA percentiles: one shared copy for every process (services/predictive-sla.ts).
    const { setPredictiveSlaRedis } = await import('./services/predictive-sla.js')
    setPredictiveSlaRedis(app.redis)
    // Compiled permission cache (#2442, PERMISSION_CACHE=on): access versions live in Redis;
    // every pool that writes moves them on an access-table write, a procedure that may
    // touch one, and when a transaction that wrote one settles. Off: nothing is attached.
    {
      const pc = await import('./services/permission-cache.js')
      if (pc.permissionCacheEnabled()) {
        const { _backgroundDb, _staticDb } = await import('./db/index.js')
        pc.setPermissionCacheRedis(app.redis)
        for (const k of [_staticDb, _backgroundDb]) {
          const client = (k as unknown as { client?: object } | null)?.client
          pc.attachPermissionCacheSeam(client as Parameters<typeof pc.attachPermissionCacheSeam>[0])
          pc.attachPermissionCacheCommitHook(client)
        }
        if (config.DB_CLIENT === 'mssql') {
          pc.setPermissionCacheProcLookup(async (name) => {
            const rows = (await _staticDb.raw('SELECT OBJECT_DEFINITION(OBJECT_ID(?)) AS body', [
              name
            ])) as Array<{ body: string | null }>
            return rows?.[0]?.body ?? null
          })
        }
        app.log.info('Permission cache on')
      }
    }
    // Idempotency keys: one store hook for the whole app (no-op without a claim).
    const { registerIdempotencyStore } = await import('./services/idempotency.js')
    registerIdempotencyStore(app)
  }

  // ── Ops observability wiring (batch A) ───────────────────────────────────
  {
    const { startRuntimeMonitor } = await import('./services/runtime-monitor.js')
    startRuntimeMonitor()
    // Short freezes (a 10 s main-loop block, a backed-up helper-thread pool, every connection
    // taken) the runtime monitor's 30 s rule never sees: one issue each, naming what was in flight.
    const { startStallWatchdog } = await import('./services/stall-watchdog.js')
    void startStallWatchdog().catch(() => {})
    const { registerKnownCaches } = await import('./services/cache-registrations.js')
    registerKnownCaches()
    // Another process wrote configuration: clear what this one holds.
    const { CONFIG_EPOCH, SCHEDULES_EPOCH, onEpoch, startEpochWatch, stopEpochWatch } =
      await import('./db/config-epoch.js')
    const { bustAllCaches } = await import('./services/cache-registry.js')
    onEpoch(CONFIG_EPOCH, (epoch) => {
      const names = bustAllCaches()
      app.log.info(
        { epoch, caches: names.length },
        'Configuration changed elsewhere — caches cleared'
      )
    })
    // A schedule was created, edited or removed by another process. Self-hosted only: the epoch
    // is off on a multi-tenant deployment, and a shared one announces each app's changes on its
    // own channel (services/row-schedules.ts registerRowScheduleLifecycle).
    onEpoch(SCHEDULES_EPOCH, async () => {
      if (isMultiTenant() || !app.cron) return
      const { resyncAllSchedules } = await import('./services/row-schedules.js')
      await resyncAllSchedules(app)
    })
    // #2441 — a restore underneath this process (the number went backwards, or the database's
    // incarnation changed): every in-process cache came from the old database.
    const { onEpochReset } = await import('./db/config-epoch.js')
    const { onMetadataL2IdentityChange } = await import('./db/metadata-l2.js')
    const restored = (why: string) => {
      const names = bustAllCaches()
      app.log.warn({ caches: names.length, why }, 'Database restored underneath — caches cleared')
    }
    onEpochReset((e) => {
      if (e.backwards) restored('configuration number went backwards')
    })
    onMetadataL2IdentityChange(() => restored('database incarnation changed'))
    startEpochWatch(Number(process.env.CACHE_EPOCH_POLL_MS ?? 5000))
    app.addHook('onClose', async () => stopEpochWatch())
    // Hub shared deployment: the number is off there; each app's configuration writes are
    // announced on Redis instead and the other processes clear that app's caches at once.
    {
      const { startAppConfigEpochs } = await import('./services/app-config-epoch.js')
      const { INSTANCE_ID } = await import('./services/instance-roster.js')
      const stopAppEpochs = startAppConfigEpochs({
        redis: app.redis ?? null,
        instance: INSTANCE_ID,
        bust: bustAllCaches,
        log: app.log
      })
      if (stopAppEpochs) app.addHook('onClose', stopAppEpochs)
    }
    // Huddle settings changes reach every replica at once: a replica stops minting tokens for a
    // replaced outside (vendor) media server now, not when its 30 s copy expires.
    {
      const { startHuddleSettingsBus } = await import('./services/huddle-settings-bus.js')
      const { OUTSIDE_RETIRE_WINDOW_MS } = await import('./services/huddle-outside.js')
      const { INSTANCE_ID } = await import('./services/instance-roster.js')
      // Never holds boot or shutdown (a Redis that is slow to answer only delays the listening).
      let stopHuddleBus: (() => void) | null = null
      void startHuddleSettingsBus({
        redis: app.redis as never,
        instance: INSTANCE_ID,
        windowMs: OUTSIDE_RETIRE_WINDOW_MS,
        warn: (obj, msg) => app.log.warn(obj, msg)
      })
        .then((stop) => {
          stopHuddleBus = stop
        })
        .catch(() => {})
      app.addHook('onClose', async () => {
        stopHuddleBus?.()
      })
    }
    const { startInstanceRoster } = await import('./services/instance-roster.js')
    startInstanceRoster(app.redis)
    // Post-mortem 2026-10-23 4.3: per-minute lag peaks + route rates for the event-loop and
    // route-rate monitors, published to Redis so the cron process can judge every node.
    const { startOpsSignals } = await import('./services/ops-signals.js')
    // Never holds or fails boot: the monitors answer unknown without it.
    void startOpsSignals(app.redis ?? null).catch(() => {})
    const { startPoolAttribution } = await import('./services/pool-attribution.js')
    startPoolAttribution()
    // Database → Connections (#pool-holders): hog watch + the cross-process board.
    const { startPoolHolders } = await import('./services/pool-holders.js')
    const stopPoolHolders = startPoolHolders(app.redis ?? null)
    app.addHook('onClose', async () => stopPoolHolders())
    // Connection history for the long-history log store: one line every 10 s while anything
    // is held (pool-history.ts; only where TELEMETRY_ACCESS_LOG=on).
    const { startPoolHistory } = await import('./services/pool-history.js')
    const stopPoolHistory = startPoolHistory(app.log)
    app.addHook('onClose', async () => stopPoolHistory())
  }

  // ── Resiliency sprint wiring ─────────────────────────────────────────────
  {
    // DB outage posture (#329): probe loop + fast honest 503s while down.
    const { startDbHealthProbe, isDbHealthy } = await import('./services/db-health.js')
    startDbHealthProbe()
    // The render peer (#2789) never reads the database.
    const DB_EXEMPT = /^\/api\/(version|health|changelog|internal\/render\/)/
    app.addHook('onRequest', async (req, reply) => {
      if (!isDbHealthy() && /^\/api([/?]|$)/.test(req.url) && !DB_EXEMPT.test(req.url)) {
        // The one answer for a database that cannot be reached: a request that fails
        // opening a connection before this probe has noticed gets the same status, code,
        // Retry-After and body from the error handler (services/db-outage.ts).
        return sendDbUnavailable(reply)
      }
    })

    // Chaos slow-request fault (#333 → registry #2827) — one map lookup unless a drill is armed.
    const { chaosNumber } = await import('./services/chaos/registry.js')
    app.addHook('onRequest', async (req) => {
      const delay = chaosNumber('http.request', 'delay_ms', { route: req.url, key: req.id })
      if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    })

    // Outbox worker (#326/#335) + the notification redelivery handler.
    const { registerOutboxHandler } = await import('./services/outbox.js')
    const { notifyUser } = await import('./services/notification-channels.js')
    registerOutboxHandler('notification', async (payload) => {
      const p = payload as { userId?: string; opts?: Record<string, unknown> }
      if (!p.userId || !p.opts) return
      await notifyUser(app, p.userId, p.opts as never)
    })

    // Action-journal boot recovery (#327): chains still 'running' from a dead
    // process are REPORTED (actions are not idempotent — never auto-re-run).
    void (async () => {
      try {
        const stuck = (await db('nivaro_action_journal')
          .where({ status: 'running' })
          .where('started_at', '<', new Date(Date.now() - 5 * 60_000))
          .limit(20)) as Array<{
          id: number
          collection: string
          item: string
          transition_label: string | null
          actions_done: number
          actions_total: number
        }>
        for (const row of stuck) {
          await db('nivaro_action_journal')
            .where({ id: row.id })
            .update({ status: 'interrupted', finished_at: new Date() })
          const { trackError } = await import('./services/error-tracking.js')
          void trackError({
            source: 'server',
            route: 'action-journal',
            severity: 'high',
            message: `Transition action chain interrupted mid-run on ${row.collection}/${row.item} ("${row.transition_label ?? '?'}" — ${row.actions_done}/${row.actions_total} actions completed). Verify the record's integrations manually.`
          })
        }
      } catch {
        /* recovery is best-effort */
      }
    })()
  }

  // ─── Cron (self-hosted only) ───────────────────────────────────────────────
  // In cloud mode, background crons use the static DB (no request context).
  // Per-tenant cron scheduling is handled by the cloud provisioning system.
  await app.register(cronPlugin)
  // Schedule overrides hydrate BEFORE anything schedules (core crons below,
  // extensions in loadExtensions) so an admin override binds to every job no
  // matter which code registered it. Pauses hydrate later (checked per tick).
  try {
    const row = (await db('nivaro_settings').orderBy('id', 'asc').first('cron_overrides')) as
      | { cron_overrides?: string | null }
      | undefined
    if (row?.cron_overrides) {
      const parsed = JSON.parse(row.cron_overrides) as Record<
        string,
        { expression?: string; timezone?: string }
      >
      const map: Record<string, string> = {}
      const zones: Record<string, string> = {}
      for (const [id, v] of Object.entries(parsed ?? {})) {
        if (v?.expression) map[id] = String(v.expression)
        if (v?.timezone) zones[id] = String(v.timezone)
      }
      app.cron.setOverrides(map)
      app.cron.setTimezoneOverrides(zones)
    }
  } catch {
    /* column mid-migration or unparseable — no overrides */
  }
  // #831 — schedules are evaluated in the instance time zone (the same
  // nivaro_settings.sla_timezone every other "instance clock" reads, US
  // Eastern when blank), not the container's; hydrated before anything
  // schedules so no job is created on the wrong clock first.
  try {
    const row = (await db('nivaro_settings').orderBy('id', 'asc').first('sla_timezone')) as
      | { sla_timezone?: string | null }
      | undefined
    app.cron.setInstanceTimezone(row?.sla_timezone || 'America/New_York')
  } catch {
    app.cron.setInstanceTimezone('America/New_York')
  }
  // #54 — chains hydrate the same way: a chained job's own ticks are no-ops
  // and it runs right after its parent completes.
  try {
    const row = (await db('nivaro_settings').orderBy('id', 'asc').first('cron_chains')) as
      | { cron_chains?: string | null }
      | undefined
    if (row?.cron_chains) app.cron.setChains(JSON.parse(row.cron_chains) as Record<string, string>)
  } catch {
    /* column mid-migration or unparseable — no chains */
  }
  // Core jobs: self-hosted, and a Hub shared deployment, where each job runs once per app or once
  // for the deployment by its scope (services/cron-scope.ts; Hub phase 5, P5-9). Nivaro Cloud
  // registers none of them. The ones that only make sense self-hosted (SELF_HOSTED_ONLY_CRONS)
  // are left out on a shared deployment by the manager itself.
  if (!isMultiTenant() || perAppJobs()) {
    registerFileCleanup(app.cron)
    // digest-daily/weekly crons retired 2026-09-10 — the notification digest
    // rides the daily action summary (services/daily-digest.ts).
    registerQueueSnapshotCron(app.cron)
    registerStagedImportWorker(app)
    // GitLab sync: rule-engine listener + sweep / outbox / reconcile / prune (no-ops while off).
    registerTrackerCrons(app)
    // GitLab sync in Flows: gitlab.create_issue + gitlab.issue_changed (no-ops while off).
    await registerTrackerFlows(app)
    registerTrackerHealthReadiness()
  }
  // Connected mailboxes (migration 601): readiness `mailbox-read`.
  {
    const { registerMailboxReadiness } = await import('./services/mailboxes/run.js')
    registerMailboxReadiness()
    // Inbound mail (migration 608): replies, bounces and auto-replies to the app's own sends,
    // heard through the same reader (no reader of its own). Does nothing while off.
    const { registerInboundMailListener } = await import('./services/inbound-mail/listener.js')
    registerInboundMailListener(app)
  }

  // ─── Workspace context ────────────────────────────────────────────────────
  app.addHook('preHandler', resolveWorkspace)

  // ─── Dev-only response convention checker ─────────────────────────────────
  if (config.NODE_ENV === 'development') {
    const { registerResponseConventions } = await import('./plugins/response-conventions.js')
    registerResponseConventions(app)
  }

  // ─── Response compression (#2437): after every payload-reading onSend hook,
  // before the routes it should cover (route-level hook; see the plugin note).
  const { registerCompression } = await import('./plugins/compression.js')
  await registerCompression(app)

  // ─── Error tracking: 5xx → nivaro_issues (deduped, fire-and-forget) ───────
  const errorContextCounters = new Map<string, number>()
  const DETAIL_KEYS = [
    'rule',
    'field',
    'fields',
    'parents',
    'value',
    'target',
    'existing_id',
    'max',
    'current',
    'nested',
    'first',
    'scope',
    'keys',
    'meta',
    'missing',
    'current_hash',
    'requirements'
  ] as const
  const refusalDetails = (err: object): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const k of DETAIL_KEYS) {
      const v = (err as Record<string, unknown>)[k]
      if (v !== undefined && typeof v !== 'function') out[k] = v
    }
    return out
  }
  app.setErrorHandler(
    (
      err: Error & {
        statusCode?: number
        code?: string
        violations?: unknown
        conflicts?: unknown
        latest_revision?: number
      },
      req,
      reply
    ) => {
      // The answer is already on the wire: this error is a SECOND reply on an
      // answered request (an async handler that sent and then returned
      // undefined, so Fastify sent again while the first answer's async onSend
      // hooks were still running → ERR_HTTP_HEADERS_SENT). Never rewrite the
      // status — that logged a sent 404 as a 500 (army4 L-1) — and never
      // answer twice. Routes return `reply` after a send.
      if (reply.raw.headersSent || reply.raw.writableEnded) {
        req.log.warn(
          { code: err.code, url: maskUrlQuery(req.url), status: reply.statusCode },
          'error after the response was sent (a handler sent without returning reply)'
        )
        return
      }
      // The browser went away (a navigation, a closed tab) before a streamed answer was
      // written, and the stream closing early is all this error says (lib/client-left.ts).
      // Nothing failed and nobody is left to answer: no issue, no error line, no second send.
      if (clientLeft(err, reply.raw)) {
        req.log.debug({ url: maskUrlQuery(req.url) }, 'client left before the response was written')
        return
      }
      // The request never got a database connection: a login still refused after the
      // retries, a server that is not there, a pool waiting on connections that will not
      // open. Temporary, and nothing of the statement was sent: 503 DB_UNAVAILABLE with
      // Retry-After (the outage posture's answer), and ONE issue for the whole outage
      // instead of one per route. The classes are in lib/db-unavailable.ts.
      if (answerDbUnavailable(err, req, reply)) return
      // A SQL Server-only feature on Postgres / MySQL (db/dialect/sqlserver-features.ts): a
      // plain 501 with its code — not a fault, no issue.
      if (err.code === 'NOT_SUPPORTED_ON_DATABASE' && err.statusCode === 501)
        return reply
          .code(501)
          .send({ statusCode: 501, error: err.message, code: 'NOT_SUPPORTED_ON_DATABASE' })
      // A write the database refused over the caller's data (a link to a
      // record that does not exist, a duplicate) is a 4xx with a reason —
      // not a 500, not an issue, and never the database's own names.
      // No free connection within DB_ACQUIRE_TIMEOUT_MS: busy, not broken. A short
      // honest 503 the client may retry, not an issue and not a 60 s hang.
      if (err.statusCode == null && requestDbFailure(err) === 'busy') {
        req.log.warn(
          { url: maskUrlQuery(req.url) },
          'request pool busy: no connection within the wait limit'
        )
        return reply.code(503).header('Retry-After', '5').send({
          statusCode: 503,
          error: 'Service Unavailable',
          message: 'The server is busy right now. Please try again in a few seconds.',
          code: 'SERVER_BUSY'
        })
      }
      // `/things/abc`: the database refused the malformed id (lib/bad-id-param.ts). No such
      // record — 404 on every engine, not a 500 and an issue.
      if (err.statusCode == null && isMalformedIdRefusal(err, req.params)) {
        req.log.info({ url: maskUrlQuery(req.url) }, 'malformed id in the path')
        return reply.code(404).send({ error: 'Not found' })
      }
      const refusal = err.statusCode == null ? describeDbRefusal(err) : null
      if (refusal) {
        req.log.info({ code: refusal.code, url: maskUrlQuery(req.url) }, refusal.message)
        noteDbRefusal(req, err)
        return reply.code(refusal.status).send({
          statusCode: refusal.status,
          error: STATUS_CODES[refusal.status] ?? 'Error',
          message: refusal.message,
          code: refusal.code
        })
      }
      const status = err.statusCode ?? 500
      // A statement that lost its connection while it ran is counted with the outage's one
      // issue, not filed under its route. Its answer below stays a 500: the write may or
      // may not have been applied, so this is not "try again".
      // APP_KEY_MISSING (services/encryption.ts): a Hub shared deployment has no key for this
      // app — an operator setting the Hub shows, not a route fault: logged, never filed per route.
      if (
        status >= 500 &&
        err.code !== 'APP_KEY_MISSING' &&
        req.url.startsWith('/api/') &&
        !noteCutStatement(err, req)
      ) {
        // #300 — every 5th 500 per route also captures a REDACTED request
        // sketch (query keys + body shape, never values) onto the issue, so a
        // recurring 500 carries a reproducible request without leaking data.
        const routeKey = `${req.method} ${req.routeOptions?.url ?? maskUrlQuery(req.url)}`
        const n = (errorContextCounters.get(routeKey) ?? 0) + 1
        errorContextCounters.set(routeKey, n)
        let requestContext: string | null = null
        if (n % 5 === 1) {
          const shape = (v: unknown, depth: number): unknown => {
            if (v === null || v === undefined) return null
            if (Array.isArray(v)) return depth > 2 ? '[…]' : [shape(v[0], depth + 1)]
            if (typeof v === 'object') {
              if (depth > 2) return '{…}'
              return Object.fromEntries(
                Object.entries(v as Record<string, unknown>)
                  .slice(0, 25)
                  .map(([k, val]) => [k, shape(val, depth + 1)])
              )
            }
            return typeof v
          }
          try {
            requestContext = JSON.stringify({
              url: maskUrlQuery(req.url).slice(0, 300),
              query_keys: Object.keys((req.query as Record<string, unknown>) ?? {}),
              body_shape: shape(req.body, 0)
            })
          } catch {
            requestContext = null
          }
        }
        trackError({
          source: 'server',
          route: routeKey,
          message: errorText(err, 400),
          stack: err.stack,
          userId: req.user?.id ?? null,
          requestContext
        }).catch(() => {})
      }
      logRouteError(req.log, err, status, maskUrlQuery(req.url))
      // LIST_TIMEOUT and APP_KEY_MISSING are ours, not driver codes: clients show "took too
      // long, Retry" on the first and "this app's key is not known here" on the second.
      const coded =
        !!err.code &&
        /^[A-Z][A-Z0-9_]+$/.test(err.code) &&
        (status < 500 || err.code === 'LIST_TIMEOUT' || err.code === 'APP_KEY_MISSING')
      reply.code(status).send({
        statusCode: status,
        error: STATUS_CODES[status] ?? 'Error',
        // A server fault's driver message carries the statement (tables,
        // columns): a database fault gets a plain sentence, anything else the
        // reason only — the log keeps the rest.
        message: status >= 500 ? serverFaultMessage(err) : err.message,
        // A refusal's machine code rides every 4xx; driver codes on a 5xx stay in the log.
        ...(coded ? { code: err.code } : {}),
        ...(err.code && err.violations ? { code: err.code, violations: err.violations } : {}),
        ...(err.code === 'MIDAIR_COLLISION'
          ? { code: err.code, conflicts: err.conflicts, latest_revision: err.latest_revision }
          : {}),
        // The details a coded refusal carries (which rule, which field, the
        // record in the way) — a fixed set, never the error's whole shape.
        ...(coded ? refusalDetails(err) : {})
      })
    }
  )

  // Mission-control pulse — activity broadcasts need the io instance
  setPulseApp(app)

  // ─── Routes ───────────────────────────────────────────────────────────────
  // Maintenance write freeze — on the ROOT, before any route plugin, so it
  // covers registerRoutes, GraphQL mutations (judged in the handler), the
  // legacy compat paths and every extension route (services/maintenance-freeze.ts).
  app.addHook('preHandler', maintenanceFreezeHook)
  await app.register(presencePublicRoutes, { prefix: '/api/presence' })
  await bootPhase('Routes', async () => {
    await app.register(registerRoutes, { prefix: '/api' })
  })
  await app.register(graphqlPlugin, { prefix: '/api' })
  await app.register(legacyCompatRoutes)
  await app.register(formRendererRoutes)
  await app.register(sharePublicRoutes)
  await app.register(formStatusPublicRoutes)
  // OAuth for remote MCP clients — well-known documents must sit at the origin root.
  await app.register(oauthPublicRoutes)
  await app.register(statusPublicRoutes)
  // Routes registered from here on (extensions) keep the large body ceiling.
  coreRoutes = false

  // ─── Serve admin static build (release image) ────────────────────────────
  const adminBuildPath = join(import.meta.dirname, '../../admin/dist')
  if (existsSync(adminBuildPath)) {
    // #2440 — 103 Early Hints + Link for the entry script, stylesheet and fonts (EARLY_HINTS)
    const earlyHints = loadEarlyHints(adminBuildPath)
    if (earlyHints.length) {
      app.addHook('onRequest', async (req, reply) => {
        const path = req.url.split('?')[0]
        if (path === '/' || path === '/index.html') applyEarlyHints(req, reply, earlyHints)
      })
    }
    // A standalone Hub serves its own index.html (Hub icons, manifest, title, data-product) so
    // its tab never shows the Nivaro icon (services/hub/brand.ts); null = everyone else, untouched.
    app.addHook('onRequest', async (req, reply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return
      const path = req.url.split('?')[0]
      if (path !== '/' && path !== '/index.html') return
      const html = await hubIndexFor(adminBuildPath)
      if (html === null) return
      return reply
        .header('Cache-Control', 'no-cache')
        .header('Vary', 'Accept-Encoding')
        .type('text/html; charset=utf-8')
        .send(html)
    })
    await app.register(fastifyStatic, {
      root: adminBuildPath,
      prefix: '/',
      // scripts/precompress-dist.mjs writes .br/.gz beside each asset at build
      preCompressed: true,
      // Source maps never leave the server unless ADMIN_SOURCEMAPS=public — checked on the
      // path @fastify/static is about to resolve, whatever encoding the URL used.
      allowedPath: (pathName) => sourceMapsPublic() || !isSourceMapPath(pathName),
      // Cache-Control is ours (#2438): vite's hashed files under /assets never change, so a
      // browser keeps them a year without asking; everything else (index.html, the service
      // worker, icons) is revalidated on every load so a release is picked up at once.
      cacheControl: false,
      // @fastify/static 9 passes the raw ServerResponse; 10 passes a reply-like object with
      // `header` — support both so the major bump cannot break static serving.
      setHeaders: (res, path) => {
        const out = res as unknown as {
          header?: (k: string, v: string) => unknown
          setHeader?: (k: string, v: string) => unknown
        }
        const set = (k: string, v: string) =>
          typeof out.header === 'function' ? out.header(k, v) : out.setHeader?.(k, v)
        // a cache must key the .br/.gz/raw variants apart
        set('Vary', 'Accept-Encoding')
        set('Cache-Control', adminAssetCacheControl(path))
      }
    })
    // Source maps are built 'hidden' (no sourceMappingURL) and never served unless
    // ADMIN_SOURCEMAPS=public — they would hand anyone the admin's full source.
    if (!sourceMapsPublic()) {
      app.addHook('onRequest', async (req, reply) => {
        const path = req.url.split('?')[0] ?? ''
        if (!path.startsWith('/api/') && isSourceMapPath(path)) {
          return reply.code(404).send({ error: 'Not found' })
        }
      })
    }
    app.setNotFoundHandler(async (req, reply) => {
      // Segment-exact prefix match: '/api/...' is an API miss, but the admin
      // SPA routes /api-analytics, /api-keys and /api-docs also START WITH
      // '/api' — a bare startsWith('/api') served them a JSON 404 on hard
      // reload instead of the app (seen live on /api-analytics).
      if (/^\/api([/?]|$)/.test(req.url) || req.url.startsWith('/socket.io')) {
        return reply.code(404).send({ error: 'Not found' })
      }
      applyEarlyHints(req, reply, earlyHints)
      const hubHtml = await hubIndexFor(adminBuildPath)
      if (hubHtml !== null)
        return reply
          .header('Cache-Control', 'no-cache')
          .type('text/html; charset=utf-8')
          .send(hubHtml)
      return reply.sendFile('index.html')
    })
  }

  // ─── Extensions + Scheduled flows (self-hosted only) ────────────────────
  // These query the static DB at startup — skipped in cloud mode. A Hub shared deployment (phase
  // 6) loads the extensions HUB_SHARED_EXTENSIONS lists (extensions/loader.ts); their schema steps
  // run per app when each app is migrated (below), never on a static database.
  const hubShared = tenantSource() === 'hub'
  const selfHosted = !isMultiTenant()
  // Special permissions (migration 600): core's are declared in EVERY mode, cloud included, so a
  // tenant whose catalog has not been written yet still answers core's every-role keys from code
  // (special-permissions.ts compute). Cloud tenants' catalogs are written by /admin/migrate
  // (routes/admin/provision.ts). A bad definition is a code bug: logged, never fails the boot.
  const corePermissions = await import('./services/core-permissions/index.js')
  try {
    corePermissions.declareCorePermissions()
  } catch (err) {
    app.log.warn({ err }, '[special-permissions] core declaration failed')
  }
  if (selfHosted || hubShared) {
    setApp(app)
    // Core email types must exist before extensions add theirs.
    const { registerCoreMailTypes } = await import('./services/mail-types.js')
    registerCoreMailTypes()
    // Core integration signals (spec 2026-09-23 §3.1) must exist before an
    // extension's own registerIntegrationSignal calls run.
    {
      const { registerCoreIntegrationSignals } = await import(
        './services/integration-signals-core.js'
      )
      registerCoreIntegrationSignals()
    }
    const { connectionHandlerCount, refuseExtensionSocketHandlers } = await import(
      './services/process-role.js'
    )
    // Special permissions (migration 600): core's are declared before any extension adds its own.
    // Written to the catalog only by a process that migrates the one database (self-hosted web /
    // worker, like the migrations: never an importer / exporter, never SKIP_BOOT_MIGRATIONS=1). A
    // Hub shared deployment writes each app's catalog when that app is migrated
    // (services/tenancy/app-migrations.ts). Never fails the boot.
    const writesPermissions =
      selfHosted &&
      processRole() !== 'importer' &&
      processRole() !== 'exporter' &&
      process.env.SKIP_BOOT_MIGRATIONS !== '1'
    if (writesPermissions)
      await bootPhase('Special permissions: core', () =>
        corePermissions
          .registerCorePermissions()
          .catch((err) => app.log.warn({ err }, '[special-permissions] core registration failed'))
      )
    const coreSocketHandlers = connectionHandlerCount(app.io as never)
    await bootPhase('Extensions', () =>
      loadExtensions({
        app,
        database: db,
        logger: app.log,
        callExternalApi
      })
    )
    // Every extension has declared its permissions: write them, then retire the code-defined keys
    // nothing registered this boot (their grants stay).
    if (writesPermissions)
      await bootPhase('Special permissions: extensions + retire', async () => {
        const { syncDeclaredPermissions } = await import('./services/special-permissions.js')
        await syncDeclaredPermissions({ kinds: ['extension'], retire: true }).catch((err) =>
          app.log.warn({ err }, '[special-permissions] extension registration failed')
        )
      })
    // Post-mortem 3.3 — with SOCKETS=off an extension's socket handler would never run.
    refuseExtensionSocketHandlers(coreSocketHandlers, connectionHandlerCount(app.io as never))
  }
  if (hubShared) {
    // Row schedules per app (services/row-schedules.ts): hydrated when an app becomes ready,
    // dropped when it leaves, announced across replicas. Its ready hook must be registered before
    // the app migrations below start: an app that is ready already never fires it again.
    if (perAppJobs()) {
      const { registerRowScheduleLifecycle } = await import('./services/row-schedules.js')
      registerRowScheduleLifecycle(app)
      // The boot passes (warms, db-tuning twin sweep, REST inventory, extension registry
      // versions, portal-URL warning) run per app when it becomes ready — same ordering rule.
      const { registerAppBootPasses } = await import('./services/app-boot-passes.js')
      registerAppBootPasses(app, { restRoutes: collectedRoutes })
      // Each app's own pool is watched from the moment it is ready (app-pool-monitor below).
      const { registerAppPoolTracking } = await import('./services/app-pool-pressure.js')
      registerAppPoolTracking()
    }
    // Each app's database: migrations, default workspace, the loaded extensions' schema steps —
    // after the extensions above declared their steps. In the background: it never holds up the
    // boot, and an app answers "getting ready" until its own run is done (Hub phase 6, Task 8).
    // Like the self-hosted boot: never on an importer / exporter, nor with SKIP_BOOT_MIGRATIONS=1.
    const registry = getHubTenantSource()
    const role = processRole()
    const migrates =
      role !== 'importer' && role !== 'exporter' && process.env.SKIP_BOOT_MIGRATIONS !== '1'
    if (registry && migrates) {
      const { startAppMigrations } = await import('./services/tenancy/app-migrations.js')
      const stop = startAppMigrations(registry, { redis: app.redis ?? null })
      app.addHook('preClose', async () => stop())
    }
  }
  if (selfHosted) {
    await bootPhase('Scheduled flows', () => loadScheduledFlows(app))
    // #530 — fingerprint what each extension registered this boot; a changed
    // ledger becomes a new version so "when did this check appear?" has an answer.
    // (A Hub shared deployment records it per app: services/app-boot-passes.ts.)
    const bootPasses = await import('./services/app-boot-passes.js')
    const versioningFailed = (err: unknown) =>
      app.log.warn({ err }, '[extension-registry] versioning failed')
    void bootPasses.recordExtensionRegistryVersions(app).catch(versioningFailed)
  }

  // ─── Cloud extensions ─────────────────────────────────────────────────────
  // Loaded AFTER the cron plugin so ctx.app.cron is available.
  if (isNivaroCloud()) {
    setApp(app)
    await loadCloudExtensions({
      app,
      database: db,
      logger: app.log,
      callExternalApi,
      cloud: {
        getTenantId,
        getTenantSlug,
        metaDb: getMetaDb()
      }
    })
  }

  // #2445 — the delayed boot cache warm (set in the onReady block below);
  // cleared on close so a short-lived process never starts it.
  let cacheWarmTimer: ReturnType<typeof setTimeout> | null = null
  let readinessWarmTimer: ReturnType<typeof setTimeout> | null = null
  // Hub shared deployment: the daily help-video import sweep (set in the onReady block below).
  let staleImportSweepTimer: ReturnType<typeof setInterval> | null = null
  app.addHook('onClose', async () => {
    if (cacheWarmTimer) clearTimeout(cacheWarmTimer)
    cacheWarmTimer = null
    if (readinessWarmTimer) clearTimeout(readinessWarmTimer)
    readinessWarmTimer = null
    if (staleImportSweepTimer) clearInterval(staleImportSweepTimer)
    staleImportSweepTimer = null
  })

  // ─── Core scheduled jobs + boot passes (self-hosted, and Hub shared deployments) ──
  // Nivaro Cloud registers none of these (retention runs per tenant via its provisioning
  // system). A Hub shared deployment registers the jobs — each one fans out once per app or runs
  // once for the deployment by its scope (services/cron-scope.ts; Hub phase 5, P5-9) — but not
  // the boot passes against the static database, which stay self-hosted only (`!multiTenant`).
  if (!isMultiTenant() || perAppJobs())
    app.addHook('onReady', async () => {
      // A Hub shared deployment has no static database: boot passes that read or write one
      // (retention, row schedules, warms, restart impact…) run inline here self-hosted only. On
      // shared the same named passes run per app when it becomes ready (registerAppBootPasses).
      const multiTenant = isMultiTenant()
      const bootPasses = await import('./services/app-boot-passes.js')
      const warnOn = (msg: string) => (err: unknown) => app.log.warn({ err }, msg)
      // Admin links resolving to the registered portal: said once at boot.
      if (!multiTenant) void bootPasses.warnIfPortalIsAdmin(app).catch(() => {})

      // The daily retention pass (services/retention-pass.ts). Self-hosted: this chain, at boot and
      // every 24 h after, the help-video import sweep in its old place.
      async function runRetentionPurge() {
        const { noteRetentionPassScheduled } = await import('./services/retention-schedule.js')
        await runSelfHostedRetentionPass(app.log)
        noteRetentionPassScheduled(new Date(Date.now() + 24 * 60 * 60 * 1000))
        setTimeout(() => void runInBackgroundPool(runRetentionPurge), 24 * 60 * 60 * 1000)
      }
      // Bookkeeping, not a request: its deletes borrow the background pool (#1321). A Hub shared
      // deployment runs the app part per app (the `retention-pass` job below) and keeps only the
      // process part here: the help-video import sweep (this process's memory + work dir), daily,
      // outside any app.
      if (!multiTenant) void runInBackgroundPool(runRetentionPurge)
      // Nivaro Hub break-glass: open grants a copied database brought (or ones whose time ran out
      // while the process was down) end at boot — on EVERY install, linked or not; unlinked ones
      // keep sweeping hourly while any stay open (services/break-glass-grants.ts). Never fails boot.
      if (!multiTenant)
        void runInBackgroundPool(async () => {
          const bg = await import('./services/break-glass-grants.js')
          const ended = await bg.sweepOpenGrantsAtBoot()
          if (ended.length) app.log.warn(`break-glass: ${ended.length} open grant(s) ended at boot`)
          await bg.startUnlinkedGrantSweep()
        }).catch(warnOn('break-glass boot sweep failed'))
      if (perAppJobs()) staleImportSweepTimer = startStaleImportSweep(app.log)

      // ── Tamper-evident activity trail (#16) ──
      // Sealer: chains new (and, in capped batches, existing) activity rows; never on the
      // write path. Verify: recomputes the chain from the last good checkpoint once a day.
      app.cron.schedule(
        'activity-seal',
        '* * * * *',
        async () => {
          const { sealPending } = await import('./services/activity-trail/sealer.js')
          await sealPending()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Seals new activity log entries into the tamper-evident hash chain (each entry hashed with the one before it); existing entries are sealed in capped batches until the backlog is through.'
        }
      )
      app.cron.schedule(
        'activity-trail-verify',
        '40 2 * * *',
        async () => {
          const { runTrailVerify } = await import('./services/activity-trail/verify.js')
          const r = await runTrailVerify({ kind: 'daily' })
          if (!r.skipped && !r.ok)
            app.log.warn(
              { first: r.mismatches[0], truncated: r.truncated },
              '[activity-trail] verification found a break'
            )
        },
        {
          heavy: true,
          idempotent: 'safe',
          timezone: 'UTC',
          description:
            'Recomputes the activity log hash chain from the last good checkpoint and records whether it is intact (Security & privacy → Log retention, readiness check activity-trail).'
        }
      )

      // ── Schedules that live in rows: retention policies, scheduled reports ──
      // Registered here at boot and again whenever a row changes (the routes
      // and the schedules epoch call the same reconcile).
      // Self-hosted only. Nivaro Cloud has none; a Hub shared deployment hydrates each app when
      // it becomes ready (registerRowScheduleLifecycle, before the app migrations start).
      if (!multiTenant)
        void import('./services/row-schedules.js').then(async (m) => {
          await m.resyncSchedules(app, 'retention')
          await m.resyncSchedules(app, 'scheduled-reports')
          // #11 — saved audit views with a schedule (the module registers its resync on import).
          await import('./services/activity-views.js')
          await m.resyncSchedules(app, 'activity-views')
        })

      // ── Report Studio — hourly alert checks + daily/weekly subscription mail ──
      // Auto-transition sweep: date-based transition conditions (within_days etc.)
      // can become true purely by time passing — re-evaluate hourly.
      // SLA escalation ladders: tiered, ack-aware breach escalation.
      app.cron.schedule('sla-escalations', '*/30 * * * *', async () => {
        const { runSlaEscalations } = await import('./services/sla-escalations.js')
        await runSlaEscalations(app)
      })
      // Realtime round 2: SLA clocks that turned amber / red with no write — announce `$sla`
      // on each so open lists and records recolour (only collections someone has open).
      app.cron.schedule(
        'sla-live-flips',
        '* * * * *',
        async () => {
          const { runSlaFlipPass } = await import('./services/sla-flips.js')
          await runSlaFlipPass()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Tells open pages when a record’s SLA clock passes its warning or breach line, so colours change without a reload. Reads only collections someone has open.'
        }
      )

      // Watch list (rt6): "tell me when it's overdue" rules (only the records that have one),
      // and the opt-in daily email of what changed on a person's pinned records.
      app.cron.schedule(
        'watch-list-overdue',
        '*/5 * * * *',
        async () => {
          const { runOverdueAlerts } = await import('./services/watch-list/alerts.js')
          await runOverdueAlerts(app)
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Tells people who set a “when it’s overdue” alert on a watched record that its step passed its due time — once per breach. Reads only records that have such an alert.'
        }
      )
      app.cron.schedule(
        'watch-list-completed',
        '*/10 * * * *',
        async () => {
          const { runCompletedSweep } = await import('./services/watch-list/completed.js')
          await runCompletedSweep()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Takes completed records off watch lists that remove them (24 hours after completion, or once the person has seen them) and forgets “recently removed” records after 7 days. Notifies nobody.'
        }
      )
      app.cron.schedule(
        'watch-list-digest',
        '0 * * * *',
        async () => {
          const { runWatchDigest } = await import('./services/watch-list/digest.js')
          await runWatchDigest()
        },
        {
          idempotent: 'safe',
          description:
            'Emails each person who turned it on what changed on their pinned records in the last day, read as them, at their own digest hour (else 7 AM Eastern). Days with no change send nothing; one email per person per day.'
        }
      )

      // Scheduled changes apply themselves at their time, as the person who scheduled them
      // (services/scheduled-apply.ts; claimed per row, so a double run never applies twice).
      app.cron.schedule(
        'scheduled-changes-apply',
        '* * * * *',
        async () => {
          const { runScheduledChanges } = await import('./services/scheduled-apply.js')
          await runScheduledChanges(app)
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Applies scheduled field changes when their time comes, as the person who scheduled them; refused or conflicting changes are marked failed and that person is told.'
        }
      )

      // Cumulative flow (#2758): a year of daily state counts per pipeline
      // template + collection, so long ranges read a stored series.
      app.cron.schedule(
        'cumulative-flow-rollup',
        '50 3 * * *',
        async () => {
          const { runCfdRollup } = await import('./services/cumulative-flow.js')
          await runCfdRollup(app.redis)
        },
        {
          description:
            'Stores a year of daily records-per-state counts for the cumulative flow diagram.'
        }
      )

      // Help videos: pick up queued renders after a restart and re-queue any
      // that died mid-render. Request-driven kicks handle the normal case.
      app.cron.schedule('help-video-render-sweep', '*/5 * * * *', async () => {
        const { sweepRenders } = await import('./services/help-video-render.js')
        await sweepRenders()
        // Clips (#1562) whose process died mid-cut are failed so the author
        // can make them again.
        const { failStaleClips } = await import('./services/help-video-clips.js')
        await failStaleClips().catch(() => 0)
      })
      // Phone sign-ins that ended with no action (refresh token lapsed, account not active,
      // past the session policy, MOBILE_SIGNIN=off): end them with their push rows, so a lapsed
      // phone neither stays listed nor keeps getting alerts. Self-hosted only (this block);
      // cloud tenants are swept when their phones are listed.
      app.cron.schedule(
        'device-grants-sweep',
        '17 * * * *',
        async () => {
          if (!app.redis) return
          const { sweepDeviceGrants, sweepEndedCredentialRows } = await import(
            './services/device-grants.js'
          )
          const ended = await sweepDeviceGrants(app.redis)
          if (ended) app.log.info({ ended }, '[device-grants] lapsed phone sign-ins ended')
          // Rows a static token / API key registered, once that credential stopped working.
          const rows = await sweepEndedCredentialRows(app.redis)
          if (rows)
            app.log.info({ rows }, '[device-grants] phone rows of ended tokens/keys removed')
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Ends phone sign-ins that lapsed with no action (refresh token gone, account not active, past the session policy, or phone sign-in turned off), with their push rows, and removes phone rows whose static token or API key stopped working.'
        }
      )
      // Help videos: "watched next" (#1530) — which video people in a role
      // started after each one, recomputed nightly from the view rows. The
      // scheduler records every tick as a job run (Background Jobs).
      app.cron.schedule('help-video-next', '20 3 * * *', async () => {
        const { computeNextTable } = await import('./services/help-video-next.js')
        await computeNextTable()
      })
      // Log alert rules over the request log (#1960): count each rule's
      // filter inside its window, across replicas, and raise an issue past
      // the threshold (outside the cooldown).
      app.cron.schedule(
        'log-alert-requests',
        '*/5 * * * *',
        async () => {
          const { evaluateRequestRules } = await import('./services/log-alert-requests.js')
          await evaluateRequestRules()
        },
        {
          idempotent: 'safe',
          description:
            'Checks the log alert rules saved from "Ask the logs": counts the matching API requests in each rule\'s window and raises an issue when one passes its threshold (once per cooldown).'
        }
      )
      // Incident threads (#2016): critical issues open a thread in the ops
      // channel; open threads get new errors / recoveries; quiet alert
      // threads close with a summary.
      app.cron.schedule(
        'ops-incident-updates',
        '*/2 * * * *',
        async () => {
          const { runIncidentUpdates } = await import('./services/ops-incidents.js')
          await runIncidentUpdates(app)
        },
        {
          idempotent: 'unsafe',
          description:
            'Posts incident-thread updates in the ops chat channel: opens a thread for a new critical issue, reports new errors and recoveries under open threads, and closes alert threads after 30 quiet minutes.'
        }
      )
      // Traffic Map chores (#2173/#2177): a snapshot just after each day's busiest minute, one
      // every N hours when an admin set a schedule, and pruning of snapshots / notebooks by the
      // retention settings. Self-hosted only; reads the map's own in-memory peak.
      app.cron.schedule(
        'traffic-map-snapshots',
        '*/5 * * * *',
        async () => {
          const { runSnapshotSchedule } = await import('./services/traffic-snapshot-schedule.js')
          const r = await runSnapshotSchedule()
          if (r.peak || r.schedule) app.log.info({ run: r }, '[traffic-map-snapshots] captured')
        },
        {
          idempotent: 'safe',
          description:
            "Every 5 minutes — takes a Traffic Map snapshot just after the day's busiest minute (and every N hours when a schedule is set on the map), then removes snapshots, scheduled snapshots and investigation notebooks older than the retention set on the map. Self-hosted only."
        }
      )
      // Session replay heatmaps (#1364): fold settled recordings into
      // per-route click / scroll aggregates (no person in them). Bounded per
      // run with a high-water mark, so a backlog drains over several nights.
      app.cron.schedule(
        'session-replay-heat',
        '5 2 * * *',
        async () => {
          const { runHeatFold } = await import('./services/session-replay-heat.js')
          app.log.info({ summary: await runHeatFold() }, '[session-replay-heat] fold')
        },
        {
          heavy: true,
          idempotent: 'safe',
          timezone: 'UTC',
          description:
            'Folds finished session recordings into per-route click and scroll heatmaps (aggregates only — no person, recording or session is kept with them).'
        }
      )
      // Frustration score (#1388): score each journey session of the last two
      // UTC days from rage / dead clicks, client errors, back-and-forth loops,
      // slow calls and abandoned forms. Weights: settings.frustration_weights.
      app.cron.schedule(
        'session-frustration',
        '25 2 * * *',
        async () => {
          const { runFrustrationScoring } = await import('./services/session-frustration.js')
          app.log.info({ summary: await runFrustrationScoring() }, '[session-frustration] scored')
        },
        {
          idempotent: 'safe',
          timezone: 'UTC',
          description:
            'Scores each working session of the last two days for frustration (rage and dead clicks, client errors, back-and-forth loops, slow calls, abandoned forms) for the Worst sessions tab and the People Day view.'
        }
      )
      // Every process clears its own stale render scratch; only a process
      // that owns the render queue (ticks crons or VIDEO_RENDER=on) drains it.
      if (!multiTenant)
        void import('./services/help-video-render.js')
          .then((m) => {
            void m.cleanRenderScratch()
            m.kickRenderer()
          })
          .catch(() => {})

      // Config health: nightly usage-hygiene + schema-lint sweep.
      // Help videos (#1495): flag published videos whose screen changed since
      // they were published (a layout version, a renamed or removed pipeline
      // step, a click label gone from the page). One notification per flag.
      app.cron.schedule('help-video-stale-check', '30 3 * * *', async () => {
        const { withJobRun } = await import('./services/job-runs.js')
        await withJobRun(
          'cron',
          'help-video-stale-check',
          { label: 'Help videos: may be out of date' },
          async () => {
            const { runStaleCheck } = await import('./services/help-video-stale.js')
            return runStaleCheck()
          }
        )
      })
      // Help videos (#1531): retention removes superseded versions' files
      // after help_video_settings.retention_days (null = keep everything).
      app.cron.schedule('help-video-storage-sweep', '40 3 * * *', async () => {
        const { withJobRun } = await import('./services/job-runs.js')
        await withJobRun(
          'cron',
          'help-video-storage-sweep',
          { label: 'Help videos: storage sweep' },
          async () => {
            const { runStorageSweep } = await import('./services/help-video-storage.js')
            return (await runStorageSweep()).summary
          }
        )
      })

      app.cron.schedule('config-health-sweep', '10 3 * * *', async () => {
        const { runConfigHealthSweep } = await import('./services/config-health.js')
        await runConfigHealthSweep()
      })

      // Form usage per layout (#2597/#2598): keep 180 days.
      app.cron.schedule(
        'layout-usage-prune',
        '25 3 * * *',
        async () => {
          const { pruneLayoutUsage } = await import('./services/layout-usage.js')
          await pruneLayoutUsage()
        },
        { description: 'Deletes form usage counts (per layout and day) older than 180 days.' }
      )

      // Review reminders (#2718): owners of forms left unchanged for their set months.
      app.cron.schedule(
        'layout-review-reminders',
        '30 7 * * 1-5',
        async () => {
          const { withJobRun } = await import('./services/job-runs.js')
          await withJobRun(
            'cron',
            'layout-review-reminders',
            { label: 'Forms: review reminders' },
            async () => {
              const { runReviewReminders } = await import('./services/layout-review.js')
              return runReviewReminders(app)
            }
          )
        },
        {
          description:
            'Reminds the owner of each form that has not changed for its set number of months (default 6) to review it, with its health score and last 30 days of use.'
        }
      )

      // Config review (#1913/#2020/#1999): monthly report of configuration
      // problems, cleanup suggestions and label inconsistencies, with the
      // model re-wording reasons when AI is configured; admins are told.
      app.cron.schedule('config-review-monthly', '20 4 1 * *', async () => {
        const { runMonthlyConfigReview } = await import('./services/config-review/index.js')
        await runMonthlyConfigReview()
      })

      // Idle MCP connections (#2497): flag OAuth connections unused for 60 days to their
      // owner, warn 7 days before 90, then disconnect (services/mcp-idle-review.ts).
      app.cron.schedule(
        'mcp-idle-review',
        '15 5 * * *',
        async () => {
          const { runIdleReview } = await import('./services/mcp-idle-review.js')
          await runIdleReview(app)
        },
        {
          idempotent: 'safe',
          description:
            'Tells people about connected AI apps they have not used for a while, and disconnects ones left unused past the limit after a seven-day notice.'
        }
      )

      // Extension event outbox (#504): deliver pending rows to registered
      // handlers each minute; backoff/dead-letter semantics in the service.
      app.cron.schedule('extension-events-sweep', '* * * * *', async () => {
        const { deliverPendingExtensionEvents } = await import('./services/extension-events.js')
        await deliverPendingExtensionEvents()
      })

      // Ask AI plans scheduled to run later (#1903): each minute, run the due
      // ones (or send them back for approval when their records changed).
      app.cron.schedule(
        'ai-plans-scheduled',
        '* * * * *',
        async () => {
          await import('./services/ai-plan-integrity.js')
          const { runDuePlans } = await import('./services/ai-plan-schedule.js')
          await runDuePlans()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Runs Ask AI plans that were approved to run at a set time; re-checks each step first and holds the plan for approval again when its records changed.'
        }
      )

      // Ask AI undo data (migration 537): kept 30 days after a plan step wrote it — the
      // window the trash keeps the rows an undone delete is restored from.
      app.cron.schedule(
        'ai-undo-prune',
        '40 3 * * *',
        async () => {
          const { pruneUndoRecords } = await import('./services/ai-undo-store.js')
          await pruneUndoRecords()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Removes what Ask AI plans kept to undo their changes once it is 30 days old; after that a plan can no longer be undone.'
        }
      )

      // Scheduled layout changes (#2590): each minute, apply the due ones
      // through the layout ops service (or fail them and tell who scheduled).
      app.cron.schedule(
        'layout-schedules',
        '* * * * *',
        async () => {
          const { runDueSchedules } = await import('./services/layout-schedules.js')
          await runDueSchedules()
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Applies layout changes an admin scheduled in the layout editor; a change that no longer fits the layout is not applied and its scheduler is told.'
        }
      )

      // Ops monitors: freshness / deploy-regression / synthetic checks.
      app.cron.schedule('ops-monitors', '*/5 * * * *', async () => {
        // #365 — alert engines pause during maintenance: a planned freeze must
        // not fire threshold/anomaly noise about itself.
        {
          const { maintenanceState } = await import('./services/security.js')
          if ((await maintenanceState()).on) return
        }
        const { evaluateAllMonitors } = await import('./services/ops-monitors.js')
        await evaluateAllMonitors(app)
      })

      // Hourly at :45 — each user gets theirs at their chosen hour (#75);
      // preferences.digest_hour in America/New_York, default 7 (the historic
      // 07:45 send). A manual run (no hour arg) sends to everyone due.
      app.cron.schedule('daily-action-digest', '45 * * * *', async () => {
        const { runDailyActionDigest } = await import('./services/daily-digest.js')
        const etHour = Number(
          new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York',
            hour: 'numeric',
            hour12: false
          }).format(new Date())
        )
        await runDailyActionDigest(etHour % 24)
      })

      // Channel fallback chain: unread rows climb push → email on the
      // recipient's own per-category schedule; stops when read.
      app.cron.schedule('notification-escalation', '*/5 * * * *', async () => {
        const { runNotificationEscalation } = await import('./services/notification-escalation.js')
        await runNotificationEscalation(app)
      })

      app.cron.schedule('workflow-auto-sweep', '30 * * * *', async () => {
        const { sweepAutoTransitions } = await import('./services/workflow-transitions.js')
        await sweepAutoTransitions()
      })

      // Saved-view subscription digests — "what entered my filtered view".
      // Set-diff per subscription, run as the subscriber; see
      // services/view-subscriptions.ts. 07:35 lands before the 07:45 action digest.
      app.cron.schedule('view-subscriptions-daily', '35 7 * * *', async () => {
        const { runViewSubscriptionDigests } = await import('./services/view-subscriptions.js')
        await runViewSubscriptionDigests('daily', app)
      })
      app.cron.schedule('view-subscriptions-weekly', '35 7 * * 1', async () => {
        const { runViewSubscriptionDigests } = await import('./services/view-subscriptions.js')
        await runViewSubscriptionDigests('weekly', app)
      })

      // Dangling-FK sweep — the relations sibling of rollup drift: business
      // rows whose FK points at a deleted/never-existed parent (blank labels,
      // drill 404s). See services/fk-integrity.ts.
      // Manual: POST /api/cron/fk-integrity-sweep/run.
      // Scheduled out-of-office — flips is_out_of_office ON while inside a
      // user's ooo_start..ooo_end window and OFF (clearing the window) once it
      // passes. Manual toggles carry no window and are never auto-cleared.
      app.cron.schedule('ooo-schedule', '*/15 * * * *', async () => {
        const { db } = await import('./db/index.js')
        const now = new Date()
        const entering = (await db('nivaro_users')
          .where('is_out_of_office', false)
          .whereNotNull('ooo_start')
          .whereNotNull('ooo_end')
          .where('ooo_start', '<=', now)
          .where('ooo_end', '>', now)
          .select('id')) as Array<{ id: string }>
        if (entering.length > 0) {
          await db('nivaro_users')
            .whereIn(
              'id',
              entering.map((u) => u.id)
            )
            .update({ is_out_of_office: true })
          // Their open tasks move to the delegate (#70) — best-effort.
          const { delegateOpenTasks } = await import('./services/task-delegation.js')
          for (const u of entering) await delegateOpenTasks(u.id, app)
        }
        await db('nivaro_users')
          .where('is_out_of_office', true)
          .whereNotNull('ooo_end')
          .where('ooo_end', '<=', now)
          .update({ is_out_of_office: false, ooo_start: null, ooo_end: null })
        // rt2 #17 — a delegation that simply ran out (delegate_expires_at passed) moves owners
        // back without any write: open records, My Work and worklists hear it. The window
        // overlaps the previous tick a little; a repeat announcement is harmless.
        const { sweepEndedDelegations } = await import('./services/owner-change-live.js')
        await sweepEndedDelegations(new Date(now.getTime() - 16 * 60_000), now)
      })

      // Instant queue-entry notifications (#121/#379): */5 diff pass over
      // instant queue subscriptions.
      app.cron.schedule('queue-entry-notify', '*/5 * * * *', async () => {
        const { runQueueEntryNotifyPass } = await import('./services/queue-entry-notify.js')
        await runQueueEntryNotifyPass(app)
      })

      // A materialized worklist with no cache rows (a database restored or
      // promoted without its regenerated tables) reads empty: rebuild it.
      app.cron.schedule('queue-cache-heal', '*/15 * * * *', async () => {
        const { healEmptyMaterializedQueues } = await import('./services/queue-owner-refresh.js')
        await healEmptyMaterializedQueues()
      })

      // Outbox worker (#326/#335): deliver pending rows every minute.
      app.cron.schedule('outbox-worker', '* * * * *', async () => {
        const { runOutboxPass } = await import('./services/outbox.js')
        await runOutboxPass()
      })

      // Automatic mail retry (migration 536): failed sends with a temporary mail-server
      // error are resent from the stored copy ~1, 6, 21 and 81 minutes later (MAIL_RETRY=off).
      app.cron.schedule(
        'mail-retry',
        '* * * * *',
        async () => {
          const { runMailRetryPass } = await import('./services/mail-retry.js')
          const r = await runMailRetryPass({ redis: app.redis ?? null })
          if (r.tried || r.cancelled || r.pushed)
            app.log.info({ run: r }, '[mail-retry] automatic retries')
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Resends emails that failed with a temporary mail-server error (4xx reply, server unreachable) from the stored copy, about 1, 6, 21 and 81 minutes after the failure, as an automatic retry in the Mail log — only for senders that opt in. Stops a tick early while the server is still down. MAIL_RETRY=off turns it off.'
        }
      )

      // Concurrency sampling (#275): sockets + distinct users every 5 min,
      // per instance (multi-replica charts sum by timestamp).
      // Self-hosted only: nowhere to write on a shared deployment (cron-scope.ts NO_DEPLOYMENT_STORE_CRONS).
      if (!multiTenant)
        app.cron.schedule('concurrency-sample', '*/5 * * * *', async () => {
          const { db } = await import('./db/index.js')
          const { getLocalConcurrency } = await import('./plugins/socketio.js')
          // Post-mortem 3.3 — with SOCKETS=off the figures are the realtime processes' (the
          // board); a board nobody refreshed lately would record a false zero, so skip the sample.
          const { boardFresh, boardReaderOn } = await import('./services/realtime-board.js')
          if (boardReaderOn() && !boardFresh()) return
          const { sockets, users } = getLocalConcurrency()
          await db('nivaro_concurrency_samples')
            .insert({
              sampled_at: new Date(),
              instance: process.env.HOSTNAME?.slice(0, 100) ?? null,
              sockets,
              users
            })
            .catch(() => {})
          // 90-day retention, pruned opportunistically on a daily-ish cadence.
          if (new Date().getHours() === 4 && new Date().getMinutes() < 5) {
            await db('nivaro_concurrency_samples')
              .where('sampled_at', '<', new Date(Date.now() - 90 * 86_400_000))
              .del()
              .catch(() => {})
          }
        })

      // A Hub shared deployment: each app's own sockets and people, sampled into that app's own
      // nivaro_concurrency_samples (the Realtime console's chart), once per app.
      if (perAppJobs())
        app.cron.schedule('app-concurrency-sample', '*/5 * * * *', async () => {
          const { boardFresh, boardReaderOn } = await import('./services/realtime-board.js')
          if (boardReaderOn() && !boardFresh()) return
          const { appConcurrency } = await import('./services/app-pool-pressure.js')
          const { getRealtimeStats } = await import('./plugins/socketio.js')
          const { sockets, users } = appConcurrency(getRealtimeStats().sockets)
          const { db } = await import('./db/index.js')
          await db('nivaro_concurrency_samples')
            .insert({
              sampled_at: new Date(),
              instance: process.env.HOSTNAME?.slice(0, 100) ?? null,
              sockets,
              users
            })
            .catch(() => {})
          if (new Date().getHours() === 4 && new Date().getMinutes() < 5) {
            await db('nivaro_concurrency_samples')
              .where('sampled_at', '<', new Date(Date.now() - 90 * 86_400_000))
              .del()
              .catch(() => {})
          }
        })

      // Scheduled broadcasts (#94): deliver every due scheduled announcement.
      app.cron.schedule('scheduled-broadcasts', '* * * * *', async () => {
        const { deliverScheduledAnnouncements } = await import('./routes/announcements.js')
        await deliverScheduledAnnouncements(app)
      })

      // Maintenance windows (#214/#303): per-minute sweep flips maintenance
      // mode at window boundaries; the exit smoke-checks and sends the
      // verified all-clear.
      app.cron.schedule(
        'maintenance-windows',
        '* * * * *',
        async () => {
          const { sweepMaintenanceWindows } = await import('./services/maintenance-windows.js')
          await sweepMaintenanceWindows(app)
        },
        // The one job that must tick DURING a freeze — it is what ends a window.
        { duringMaintenance: true }
      )

      // Post-deploy smoke (#299): a version change gets one health verdict at
      // minute one instead of waiting for the first user report.
      if (!multiTenant)
        setTimeout(() => {
          void import('./services/maintenance-windows.js').then(({ postDeploySmoke }) =>
            postDeploySmoke(app)
          )
        }, 60_000)

      // Session replay storage tiering (#1411): recordings older than
      // replay_cold_after_days move to the storage driver as one object each;
      // rehydrated recordings' 24-hour hot cache is dropped again.
      app.cron.schedule(
        'session-replay-tiering',
        '25 * * * *',
        async () => {
          const { runReplayTiering } = await import('./services/session-replay-storage.js')
          const r = await runReplayTiering()
          if (r.moved || r.evicted || r.failed) app.log.info(`session-replay-tiering: ${r.summary}`)
        },
        {
          idempotent: 'safe',
          heavy: true,
          description:
            'Hourly at :25 — moves session recordings older than replay_cold_after_days (default 3) to the file storage driver as one gzipped object each, marks them cold and deletes their event rows; drops the event rows of cold recordings rehydrated more than 24 hours ago (the object stays). A recording whose upload fails stays hot and is retried next hour.'
        }
      )

      // Storage snapshots (#291/#155): one row per day of DB + uploads size,
      // feeding the runway projection on /db-health.
      app.cron.schedule('storage-snapshot', '45 3 * * *', async () => {
        const { db } = await import('./db/index.js')
        const today = new Date().toISOString().slice(0, 10)
        const exists = await db('nivaro_storage_snapshots')
          .where({ snapshot_date: today })
          .first('id')
          .catch(() => null)
        if (exists) return
        let dbMb: number | null = null
        let topTables: unknown[] = []
        try {
          const { isMssql: onSqlServer } = await import('./db/dialect.js')
          if (!onSqlServer(db)) {
            const { nonMssqlStorage } = await import('./db/dialect/h1.js')
            const st = await nonMssqlStorage(db)
            dbMb = Number(st.used_mb) || null
            topTables = st.top_tables
          } else {
            const size = (await db.raw(`
            SELECT SUM(CAST(FILEPROPERTY(name, 'SpaceUsed') AS bigint)) * 8 / 1024 AS used_mb
            FROM sys.database_files WHERE type = 0
          `)) as Array<{ used_mb: number }>
            dbMb = Number(size[0]?.used_mb) || null
            topTables = (await db.raw(`
            SELECT TOP 20 OBJECT_NAME(object_id) AS table_name,
                   SUM(row_count) AS row_count, SUM(used_page_count) * 8 / 1024 AS mb
            FROM sys.dm_db_partition_stats
            WHERE OBJECTPROPERTY(object_id, 'IsUserTable') = 1
            GROUP BY object_id ORDER BY SUM(used_page_count) DESC
          `)) as unknown[]
          }
        } catch {
          /* no VIEW SERVER STATE — snapshot rows stay null-sized */
        }
        let uploadsMb: number | null = null
        try {
          const { readdir, stat } = await import('node:fs/promises')
          const { join } = await import('node:path')
          const dir = process.env.UPLOAD_DIR || './uploads'
          let total = 0
          const walk = async (d: string, depth: number): Promise<void> => {
            if (depth > 4) return
            for (const e of await readdir(d, { withFileTypes: true })) {
              const p = join(d, e.name)
              if (e.isDirectory()) await walk(p, depth + 1)
              else total += (await stat(p)).size
            }
          }
          await walk(dir, 0)
          uploadsMb = Math.round(total / 1_048_576)
        } catch {
          /* uploads dir absent */
        }
        // #1368 / #1411 — session recordings' stored size (database and
        // storage driver), for the runway.
        const replay = await import('./services/session-replay-cost.js')
          .then((m) => m.replayStorageFigures())
          .catch(() => null)
        await db('nivaro_storage_snapshots')
          .insert({
            snapshot_date: today,
            db_mb: dbMb,
            uploads_mb: uploadsMb,
            top_tables: JSON.stringify(topTables),
            ...(replay
              ? {
                  replay_mb: Math.round(replay.hot_bytes / 1_048_576),
                  replay_cold_mb: Math.round(replay.cold_bytes / 1_048_576)
                }
              : {}),
            created_at: new Date()
          })
          .catch(() => {})
      })

      // Deadlock reporter (#100): hourly sweep of system_health (event file, ring
      // buffer fallback) for this database's deadlocks — a fresh one raises ONE
      // deduped issue naming the victim.
      app.cron.schedule('deadlock-sweep', '35 * * * *', async () => {
        const { isMssql: onSqlServer } = await import('./db/dialect.js')
        const { db: dbNow } = await import('./db/index.js')
        if (!onSqlServer(dbNow)) return // deadlock reports come from SQL Server's system_health
        const { readDeadlockReports } = await import('./services/deadlock-reports.js')
        const { trackError } = await import('./services/error-tracking.js')
        const { deadlockIssue } = await import('./services/system-issues.js')
        try {
          const rows = await readDeadlockReports({
            limit: 3,
            since: new Date(Date.now() - 65 * 60_000),
            thisDatabase: true
          })
          const fresh = rows.filter(
            (r) => Date.now() - new Date(r.occurred_at).getTime() < 65 * 60_000
          )
          // One issue per statement shape, whatever time it happened (services/system-issues.ts).
          for (const r of fresh) await trackError(deadlockIssue(r.occurred_at, r.graph))
        } catch {
          /* no VIEW SERVER STATE — sweep silently inert */
        }
      })

      // Pool monitor (#114 / #493): saturation reads as "randomly slow"
      // everywhere else. Judged over the last five minutes of acquire waits
      // and pool samples, not a point read that lands between bursts.
      // Self-hosted only: nowhere to write on a shared deployment (cron-scope.ts NO_DEPLOYMENT_STORE_CRONS).
      if (!multiTenant)
        app.cron.schedule('pool-monitor', '*/5 * * * *', async () => {
          const { poolPressure } = await import('./services/pool-attribution.js')
          const { trackError, stableIssueKey } = await import('./services/error-tracking.js')
          const p = poolPressure()
          if (p.acquires >= 50 && (p.wait_p95_ms >= 500 || p.saturated_pct >= 25)) {
            await trackError({
              source: 'server',
              route: 'pool-monitor',
              severity: 'high',
              // the figures change every time: one open issue, details = the latest window
              fingerprint: stableIssueKey('pool-pressure'),
              refreshDetails: true,
              message: `DB connection pool under pressure: p95 acquire wait ${p.wait_p95_ms}ms, every connection busy ${p.saturated_pct}% of the last ${p.window_s}s (peak ${p.peak_used}/${p.max} in use, ${p.peak_pending} waiting)`
            })
          }
        })

      // A Hub shared deployment: each app's own pool, judged by the same rule, the issue raised in
      // that app's own issue log (services/app-pool-pressure.ts).
      if (perAppJobs())
        app.cron.schedule('app-pool-monitor', '*/5 * * * *', async () => {
          const { appPoolPressure, trackCurrentAppPool, underPressure } = await import(
            './services/app-pool-pressure.js'
          )
          trackCurrentAppPool()
          const p = appPoolPressure()
          if (!p || !underPressure(p)) return
          const { trackError, stableIssueKey } = await import('./services/error-tracking.js')
          await trackError({
            source: 'server',
            route: 'app-pool-monitor',
            severity: 'high',
            fingerprint: stableIssueKey('app-pool-pressure'),
            refreshDetails: true,
            message: `This app's database connection pool is under pressure: p95 acquire wait ${p.wait_p95_ms}ms, every connection busy ${p.saturated_pct}% of the last ${p.window_s}s (peak ${p.peak_used}/${p.max} in use, ${p.peak_pending} waiting). Its pool size is set on the app's placement in the Hub.`
          })
        })

      // ERP auto-retry (#469): failed pushes on APIs with a retry_policy
      // retry on a backoff schedule instead of waiting for a human.
      app.cron.schedule('erp-auto-retry', '*/10 * * * *', async () => {
        const { runErpAutoRetries } = await import('./routes/erp-submissions.js')
        await runErpAutoRetries()
      })

      // Scheduled DQ runs (#170): every collection's active quality rules,
      // nightly — the runs table becomes a pass-rate trend for free.
      app.cron.schedule('dq-nightly', '50 3 * * *', async () => {
        const { runAllDqRules } = await import('./routes/data-quality.js')
        await runAllDqRules()
      })

      // Subscription integrity (#367): weekly — per-record subscriptions
      // pointing at deleted records, and view subscriptions whose saved view
      // is gone, deactivate with one summary issue.
      app.cron.schedule('subscription-integrity', '10 4 * * 0', async () => {
        const { db } = await import('./db/index.js')
        let cleaned = 0
        try {
          const recSubs = (await db('nivaro_notification_subscriptions')
            .where({ is_active: true, filter_field: 'id' })
            .whereNotNull('collection')
            .select('id', 'collection', 'filter_value')
            .limit(2000)) as Array<{ id: number; collection: string; filter_value: string }>
          const byCol = new Map<string, Array<{ id: number; filter_value: string }>>()
          for (const r of recSubs) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.collection)) continue
            const arr = byCol.get(r.collection) ?? []
            arr.push(r)
            byCol.set(r.collection, arr)
          }
          for (const [col, subs] of byCol) {
            try {
              const ids = subs.map((x) => x.filter_value)
              const existing = new Set(
                ((await db(col).whereIn('id', ids).select('id')) as Array<{ id: unknown }>).map(
                  (x) => String(x.id)
                )
              )
              const dead = subs.filter((x) => !existing.has(String(x.filter_value)))
              if (dead.length > 0) {
                await db('nivaro_notification_subscriptions')
                  .whereIn(
                    'id',
                    dead.map((x) => x.id)
                  )
                  .update({ is_active: false })
                cleaned += dead.length
              }
            } catch {
              /* collection dropped — leave subs, next sweep */
            }
          }
          const viewSubs = (await db('nivaro_view_subscriptions as vs')
            .leftJoin('nivaro_saved_views as v', 'vs.view_id', 'v.id')
            .whereNull('v.id')
            .where('vs.is_active', true)
            .select('vs.id')) as Array<{ id: number }>
          if (viewSubs.length > 0) {
            await db('nivaro_view_subscriptions')
              .whereIn(
                'id',
                viewSubs.map((x) => x.id)
              )
              .update({ is_active: false })
            cleaned += viewSubs.length
          }
          if (cleaned > 0) {
            const { trackError, stableIssueKey } = await import('./services/error-tracking.js')
            await trackError({
              source: 'server',
              route: 'subscription-integrity',
              fingerprint: stableIssueKey('subscription-integrity'),
              refreshDetails: true,
              message: `Deactivated ${cleaned} subscription(s) pointing at deleted views/records`,
              severity: 'low'
            }).catch(() => {})
          }
        } catch {
          /* sweep is best-effort */
        }
      })

      // Dead-link sweep (#406): nivaro_record_links whose either end no longer
      // exists — found nightly, reported as one deduped issue.
      app.cron.schedule('dead-link-sweep', '55 3 * * *', async () => {
        const { db } = await import('./db/index.js')
        try {
          const links = (await db('nivaro_record_links')
            .select('id', 'from_collection', 'from_item', 'to_collection', 'to_item')
            .limit(5000)) as Array<Record<string, unknown>>
          const dead: number[] = []
          const checked = new Map<string, boolean>()
          const exists = async (col: string, id: string) => {
            const key = `${col}:${id}`
            if (checked.has(key)) return checked.get(key) as boolean
            let ok = false
            try {
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) {
                ok = !!(await db(col).where({ id }).first('id'))
              }
            } catch {
              ok = true // unreadable table — never call a link dead on an error
            }
            checked.set(key, ok)
            return ok
          }
          // A deleted record waits in the trash and can be restored with its links, so an end
          // in the trash is not dead (prod 2026-11-17: two CAR → project links whose projects
          // were deleted the same day were reported every night). An end gone for good (never
          // trashed, or purged) leaves a link that can never point anywhere: it is removed.
          const trashed = async (col: string, id: string) =>
            !!(await db('nivaro_trash')
              .where({ collection: col, item_id: id })
              .first('id')
              .catch(() => true))
          const gone: number[] = []
          for (const l of links) {
            const ends: Array<[string, string]> = [
              [String(l.from_collection), String(l.from_item)],
              [String(l.to_collection), String(l.to_item)]
            ]
            let missing = false
            let restorable = false
            for (const [col, id] of ends) {
              if (await exists(col, id)) continue
              missing = true
              if (await trashed(col, id)) restorable = true
            }
            if (!missing || restorable) continue
            gone.push(Number(l.id))
          }
          if (gone.length > 0) {
            try {
              await db('nivaro_record_links').whereIn('id', gone).del()
              const { logActivity } = await import('./services/activity.js')
              await logActivity({
                action: 'dead-link-cleanup',
                user: null,
                collection: 'nivaro_record_links',
                comment: `Removed ${gone.length} link(s) to records deleted for good (ids: ${gone.slice(0, 20).join(', ')}${gone.length > 20 ? '…' : ''})`
              }).catch(() => {})
            } catch {
              dead.push(...gone)
            }
          }
          if (dead.length > 0) {
            const { trackError, stableIssueKey } = await import('./services/error-tracking.js')
            await trackError({
              source: 'server',
              route: 'dead-link-sweep',
              fingerprint: stableIssueKey('dead-links'),
              refreshDetails: true,
              message: `${dead.length} record link(s) point at deleted records and could not be removed (ids: ${dead.slice(0, 20).join(', ')}${dead.length > 20 ? '…' : ''})`,
              severity: 'low'
            }).catch(() => {})
          }
        } catch {
          /* sweep is best-effort */
        }
      })

      // Ack chasers (#385): must-ack broadcasts remind non-ackers at 24h,
      // escalate to the sender at 48h — each exactly once.
      app.cron.schedule('broadcast-ack-chasers', '15 * * * *', async () => {
        const { runAckChasers } = await import('./routes/announcements.js')
        await runAckChasers(app)
      })

      // Blocking-session monitor (#88): DB sessions blocked >15s form chains
      // that read as "everything is slow" with no visible cause. Every 5 min,
      // chains that touch THIS database land as ONE deduped issue naming the
      // head blocker + statement (services/blocking-sessions.ts; other
      // applications' chains on the same server are theirs to report).
      // Needs VIEW SERVER STATE — absent permission degrades to silence.
      app.cron.schedule('blocking-sessions', '*/5 * * * *', async () => {
        const { db } = await import('./db/index.js')
        const { isMssql: onSqlServer } = await import('./db/dialect.js')
        if (!onSqlServer(db)) return // reads SQL Server DMVs
        const { blockingReport } = await import('./services/blocking-sessions.js')
        const report = await blockingReport(db)
        if (!report) return
        const { trackError, stableIssueKey } = await import('./services/error-tracking.js')
        await trackError({
          source: 'server',
          route: 'db/blocking-sessions',
          // counts and seconds change every sweep: one open issue, details = the latest chains
          fingerprint: stableIssueKey('blocking-sessions'),
          refreshDetails: true,
          message: report.message,
          stack: report.stack,
          severity: report.severity
        })
      })

      // Reminders (the chat bot's set_reminder + /reminders): every 20 seconds,
      // so "remind me in a minute" lands within the minute. The request that
      // sets a near-term reminder also arms a timer (services/reminders.ts),
      // which is what delivers on a dev laptop where crons do not tick.
      // Raw writers announce changes (#1875): drain the inbox procedures and
      // scripts write to, and broadcast it. One process drains (scheduler
      // lease); the broadcast reaches every replica through the stream.
      app.cron.schedule(
        'raw-write-announcements',
        '*/5 * * * * *',
        async () => {
          const { drainRawWrites } = await import('./services/raw-write-announcer.js')
          await drainRawWrites()
        },
        { quiet: true }
      )
      // Outside-write watcher: the safety net for writers that never announce. Ticks every 5 s,
      // looks once its interval setting has passed (default 10 s); off in cloud mode.
      app.cron.schedule(
        'outside-write-watch',
        '*/5 * * * * *',
        async () => {
          const { outsideWriteTick } = await import('./services/outside-write-watch.js')
          await outsideWriteTick()
        },
        { quiet: true }
      )
      // Durable event journal (#1673): keep 24 hours.
      app.cron.schedule('event-journal-prune', '17 */1 * * *', async () => {
        const { pruneEventJournal } = await import('./services/event-journal-store.js')
        await pruneEventJournal()
      })

      app.cron.schedule(
        'chat-reminders',
        '*/20 * * * * *',
        async () => {
          const { deliverDueReminders } = await import('./services/reminders.js')
          await deliverDueReminders(app)
        },
        { quiet: true }
      )

      // Scheduled chat messages (#939): every 20 seconds, same claim as the
      // request's own timer (services/chat-scheduled.ts).
      app.cron.schedule(
        'chat-scheduled-send',
        '*/20 * * * * *',
        async () => {
          const { sendDueScheduled } = await import('./services/chat-scheduled.js')
          await sendDueScheduled(app)
        },
        { quiet: true }
      )
      // Scheduled huddles (#2860): reminders five minutes before, rings at the start.
      app.cron.schedule(
        'huddle-schedules',
        '* * * * *',
        async () => {
          const { runDueHuddleSchedules } = await import('./services/huddle-schedule.js')
          await runDueHuddleSchedules(app)
        },
        { quiet: true }
      )
      // Idle channels get an archive suggestion to their owner (#2485); stale composer drafts go (#2474).
      app.cron.schedule('chat-archive-suggestions', '10 4 * * *', async () => {
        const { suggestIdleChannels } = await import('./services/chat-archive.js')
        const n = await suggestIdleChannels(app)
        if (n.length > 0) app.log.info(`chat: ${n.length} archive suggestion(s) sent`)
      })
      app.cron.schedule('chat-drafts-prune', '20 4 * * *', async () => {
        const { pruneDrafts } = await import('./services/chat-drafts.js')
        await pruneDrafts()
      })
      // Record-form drafts kept for a person's other devices live 7 days (rt4 #21).
      app.cron.schedule('record-drafts-prune', '25 4 * * *', async () => {
        const { pruneExpiredDrafts } = await import('./services/record-drafts.js')
        await pruneExpiredDrafts()
      })
      // Close chat polls whose time has passed and post their summary line (#2337).
      app.cron.schedule(
        'chat-polls-close',
        '*/30 * * * * *',
        async () => {
          const { closeDuePolls } = await import('./services/chat-polls.js')
          await closeDuePolls(app)
        },
        { quiet: true }
      )
      // Partner chat (migration 606): outside-room memberships follow who may be in them.
      app.cron.schedule(
        'partner-chat-sync',
        '*/10 * * * *',
        async () => {
          const { syncAllOutsideRooms } = await import('./services/chat-outside-sync.js')
          await syncAllOutsideRooms(app)
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            "Keeps the people of rooms shared with partner organisations in step: each organisation's team rooms, and staff who may no longer reach it leave its group conversations."
        }
      )
      // Email fallback for unread DMs (#965) — opt-in per person.
      app.cron.schedule('chat-dm-email-fallback', '*/5 * * * *', async () => {
        const { sweepDmEmailFallback } = await import('./services/chat-send.js')
        const n = await sweepDmEmailFallback(app)
        if (n > 0) app.log.info(`chat: ${n} unread-DM email(s) sent`)
      })
      // Mention digest (#931): unread chat mentions in the daily summary.
      {
        const { registerChatMentionDigest } = await import('./services/chat-digest.js')
        registerChatMentionDigest()
      }

      app.cron.schedule('fk-integrity-sweep', '40 3 * * *', async () => {
        const { detectDanglingFks } = await import('./services/fk-integrity.js')
        const report = await detectDanglingFks()
        if (report.dangling_relations > 0) {
          app.log.warn(
            `dangling FKs: ${report.total_dangling_rows} rows across ${report.dangling_relations} relation(s)`
          )
        }
      })

      // #81 — a job that skipped its expected window raises an issue.
      const missedCrons = async () => {
        // Hub phase 5: on a shared deployment a 'process' job records no run in any app, and a
        // job this app paused records none in it (plugins/cron.ts missCheckJobs).
        const jobs = await app.cron.missCheckJobs()
        const latest = (await db('nivaro_job_runs')
          .where('kind', 'cron')
          .groupBy('job_id')
          .select('job_id', db.raw('MAX(started_at) as last_at'))) as Array<{
          job_id: string
          last_at: unknown
        }>
        const lastBy = new Map(
          latest.map((r) => [r.job_id, r.last_at ? new Date(r.last_at as string).getTime() : 0])
        )
        const now = Date.now()
        const out: Array<{
          id: string
          expected_at: string
          last_run_at: string | null
          grace_min: number
        }> = []
        for (const j of jobs) {
          // Quiet jobs record only failures — no row is not a miss.
          if (j.quiet) continue
          const expected = app.cron.expectedPreviousRun(j.id)
          if (!expected) continue
          const next = j.nextRun ? new Date(j.nextRun).getTime() : null
          const period = next ? next - expected.getTime() : 0
          const grace = Math.max(5 * 60_000, Math.round(period * 0.1))
          if (expected.getTime() + grace > now) continue // still inside its window
          if (expected.getTime() < bootAt) continue // expected before this process existed
          const last = lastBy.get(j.id) ?? 0
          if (last >= expected.getTime() - 60_000) continue
          // Maintenance held that tick on purpose (nightly rebuild) — not a miss.
          if (await app.cron.heldByMaintenanceAt(j.id, expected)) continue
          out.push({
            id: j.id,
            expected_at: expected.toISOString(),
            last_run_at: last ? new Date(last).toISOString() : null,
            grace_min: Math.round(grace / 60_000)
          })
        }
        return out
      }
      const bootAt = Date.now()
      // #2267: the Traffic Map asks the detector's own question (job nodes show a missed-run badge).
      registerMissedCronProbe(missedCrons)
      app.cron.schedule(
        'cron-miss-detector',
        '*/30 * * * *',
        async () => {
          const { trackError } = await import('./services/error-tracking.js')
          const { cronMissIssue } = await import('./services/system-issues.js')
          // One issue per job, whatever run it missed (services/system-issues.ts).
          for (const m of await missedCrons()) await trackError(cronMissIssue(m))
        },
        { dryRun: missedCrons }
      )

      // #41 — pre-run the heavy custom queries flagged warm_daily. Same
      // service (so the same cq: key and {cached_at, rows} value) as the
      // #2445 cache warm below; this used to write a bare row array.
      app.cron.schedule(
        'query-cache-warmers',
        '0 6 * * *',
        async () => {
          const { runCacheWarm } = await import('./services/cache-warm.js')
          await runCacheWarm({
            redis: app.redis,
            only: 'warm_daily',
            log: (summary, line) => app.log.info(summary, line)
          })
        },
        {
          heavy: true,
          dryRun: async () => {
            const { planCacheWarm } = await import('./services/cache-warm.js')
            return planCacheWarm({ only: 'warm_daily' })
          }
        }
      )

      // #2445 — before business hours, pre-run the cached custom queries people
      // actually opened in the last 7 days (default + top recorded param sets)
      // and the warm_daily ones as an unrestricted caller, plus the owner-load
      // report; then widget renders + scoped execute calls as their viewers
      // (one per scope signature), queue first pages read-only (one per queue
      // + access signature) and extension warmers: after the nightly
      // rebuild the first dashboard met a cold buffer pool (>10 s).
      app.cron.schedule(
        'cache-warm',
        '30 6 * * 1-5',
        async () => {
          const m = await import('./services/cache-warm.js')
          if (m.cacheWarmMode() === 'off') return
          await m.runCacheWarm({
            redis: app.redis,
            log: (summary, line) => app.log.info(summary, line)
          })
        },
        {
          heavy: true,
          idempotent: 'safe',
          description:
            'Pre-runs the most-used CACHED custom queries (cache TTL above 0; default + top param sets) and every Warm daily query as an unrestricted caller, filling the cache key the execute route reads, plus the owner-load report; then the most-used custom-query widgets and the queries people with User Scopes run, AS one recent viewer per scope signature (their own access gate and scope values); then the most-used queue worklist first pages, read-only, as one viewer per queue and access signature (nothing stored; warms the database and the read path caches); then extension warmers. It runs exactly what a viewer cache miss would run; a key cached within the hour is left alone. CACHE_WARM=off disables it.',
          dryRun: async () => {
            const { planCacheWarm } = await import('./services/cache-warm.js')
            return planCacheWarm()
          }
        }
      )

      // #74 — endpoint contract tests, nightly: every enabled API endpoint
      // that declares a contract is called and judged; failures raise one
      // deduped issue per endpoint. Dry run lists what would be called.
      app.cron.schedule(
        'external-api-contracts',
        '20 2 * * *',
        async () => {
          const { runContracts } = await import('./services/external-api-contracts.js')
          const results = await runContracts()
          const failed = results.filter((r) => !r.ok && !r.skipped)
          for (const f of failed) {
            void trackError({
              source: 'server',
              route: `external-api-contract/${f.endpoint_id}`,
              message: `Contract failed for endpoint #${f.endpoint_id}: ${f.detail}`,
              severity: 'medium',
              // the detail carries the call's duration: one open issue per endpoint
              fingerprint: stableIssueKey('external-api-contract', f.endpoint_id),
              refreshDetails: true
            })
          }
          app.log.info(
            { ran: results.length, failed: failed.length },
            'external API contracts checked'
          )
        },
        {
          dryRun: async () => {
            const { contractTargets } = await import('./services/external-api-contracts.js')
            return {
              would_run: (await contractTargets()).map(
                (t) => `${t.api_name} · ${t.name} (${t.method})`
              )
            }
          }
        }
      )

      // #612 / #603 — external API health probes every 5 minutes (token
      // endpoint + health path, side traffic on the flight recorder), then the
      // metric-alert rules that read external-API SLOs, so a "error rate over
      // 5% for 15 minutes" rule reacts within one probe cycle.
      app.cron.schedule(
        'external-api-health-probes',
        '*/5 * * * *',
        async () => {
          const { runHealthProbes } = await import('./services/external-api-health.js')
          const results = await runHealthProbes()
          const { runMetricAlertChecks } = await import('./services/metric-alerts.js')
          const alerts = await runMetricAlertChecks(app, 'all', { sourceType: 'external_api_slo' })
          app.log.info(
            {
              probed: results.length,
              failing: results.filter((r) => !r.ok && !r.skipped).length,
              alerts
            },
            'external API health probed'
          )
        },
        {
          dryRun: async () => {
            const { healthProbeTargets } = await import('./services/external-api-health.js')
            return {
              would_probe: (await healthProbeTargets()).map((t) => `${t.name} ${t.path}`)
            }
          }
        }
      )

      // Headline snapshots (#851): the dashboard's budget headline figures,
      // once for the whole year and once per zone, upserted one row per day
      // into nivaro_dashboard_snapshots. Off until nivaro_settings.dashboard_headline
      // names a query. Heavy: one custom-query run per zone (~7s each on EFP).
      app.cron.schedule(
        'dashboard-headline-snapshot',
        '30 3 * * *',
        async () => {
          const { runHeadlineSnapshot } = await import('./services/headline-snapshots.js')
          await runHeadlineSnapshot(app.log)
        },
        {
          heavy: true,
          dryRun: async () => {
            const { dryRunHeadlineSnapshot } = await import('./services/headline-snapshots.js')
            return dryRunHeadlineSnapshot()
          }
        }
      )

      // Dead-file-link sweep: stat every stored file against the storage
      // provider (oldest verification first) and stamp nivaro_files.missing_at,
      // so file chips and the Files page render dead links honestly.
      // Manual: POST /api/cron/file-integrity-sweep/run.
      app.cron.schedule('file-integrity-sweep', '50 3 * * *', async () => {
        const { fileIntegritySweep } = await import('./services/file-integrity.js')
        const r = await fileIntegritySweep()
        if (r.newly_missing > 0) {
          app.log.warn(
            `file integrity: ${r.newly_missing} file(s) newly missing (${r.missing} missing of ${r.checked} checked)`
          )
        }
      })

      // Boot warms (services/app-boot-passes.ts): owner groups, compiled integrity checks, then
      // metadata + query caches and readiness results a while after listen so they never compete
      // with the boot's first requests. Best-effort, never awaited, never a readiness check.
      // They read the static database: inline self-hosted only (shared: per app when ready).
      if (!multiTenant) {
        const inBootPhase: BootPhaseRunner = (name, fn) => bootPhase(name, fn, { background: true })
        void bootPhase('Warm owner groups', () => bootPasses.warmOwnerGroups(app), {
          background: true
        }).catch(() => {})
        void bootPhase('Warm integrity checks', () => bootPasses.warmIntegrityChecks(app), {
          background: true
        }).catch(() => {})
        cacheWarmTimer = setTimeout(() => {
          cacheWarmTimer = null
          void bootPasses.warmCaches(app, inBootPhase).catch(warnOn('cache warm failed'))
        }, 20_000)
        cacheWarmTimer.unref()
        readinessWarmTimer = setTimeout(() => {
          readinessWarmTimer = null
          void bootPasses.warmReadinessResults(app).catch(warnOn('readiness warm failed'))
        }, 15_000)
        readinessWarmTimer.unref()
      }

      // Nightly config-conformance runs for scheduled collections, with a
      // regression note when a collection's issue count grew since last run.
      // NOTE (2026-09-14): this and the two crons after it used to sit INSIDE
      // the file-integrity-sweep callback — registered only when that sweep
      // fired at 03:50, i.e. absent on any process younger than a day.
      app.cron.schedule('conformance-nightly', '40 2 * * *', async () => {
        const { runConformance } = await import('./services/config-conformance.js')
        const schedules = (await db('nivaro_conformance_schedules').where(
          'is_active',
          true
        )) as Array<{
          collection: string
          row_cap: number
          created_by: string | null
        }>
        for (const sch of schedules) {
          const running = await db('nivaro_conformance_runs')
            .where({ collection: sch.collection, status: 'running' })
            .first('id')
          if (running) continue
          const prev = (await db('nivaro_conformance_runs')
            .where({ collection: sch.collection, status: 'completed' })
            .orderBy('id', 'desc')
            .first('violation_count')) as { violation_count: number } | undefined
          const [inserted] = await db('nivaro_conformance_runs')
            .insert({ collection: sch.collection, status: 'running', started_at: new Date() })
            .returning('id')
          const runId = Number(
            typeof inserted === 'object' ? (inserted as { id: number }).id : inserted
          )
          await runConformance(
            runId,
            sch.collection,
            sch.row_cap > 0 ? sch.row_cap : Number.MAX_SAFE_INTEGER
          )
          const done = (await db('nivaro_conformance_runs').where('id', runId).first()) as
            | { status: string; violation_count: number }
            | undefined
          if (
            done?.status === 'completed' &&
            prev &&
            done.violation_count > prev.violation_count &&
            sch.created_by
          ) {
            const { notifyUser } = await import('./services/notification-channels.js')
            await notifyUser(app, sch.created_by, {
              subject: `Data integrity regression: ${sch.collection}`,
              category: 'system',
              message: `${sch.collection} went from ${prev.violation_count} to ${done.violation_count} issue(s) in last night's sweep.`,
              collection: 'nivaro_conformance_runs',
              item: String(runId)
            }).catch(() => {})
          }
        }
      })

      // Daily readiness score snapshot — the trend line toward cutover.
      // Presence janitor — the socket's disconnect bookkeeping is per-process,
      // so restarts strand is_online=true bits; anything raw /items readers see
      // must self-heal even if no client ever beats again.
      app.cron.schedule('presence-janitor', '*/5 * * * *', async () => {
        const has = await db.schema.hasTable('user_presence')
        if (!has) return
        await db('user_presence')
          .where('is_online', true)
          .where('last_seen', '<', new Date(Date.now() - 10 * 60_000))
          .update({ is_online: false, is_idle: true })
          .catch(() => {})
      })

      // #523 — one stored config snapshot a day, so "what drifted since Friday"
      // is a question the compare page can answer without an uploaded file.
      app.cron.schedule('config-snapshot', '40 4 * * *', async () => {
        const { takeConfigSnapshot } = await import('./services/config-snapshots.js')
        const meta = await takeConfigSnapshot('cron')
        app.log.info(
          { tables: meta.tables, rows: meta.rows, same: meta.same_as_previous },
          '[config-snapshot] stored'
        )
      })
      app.cron.schedule('readiness-snapshot', '50 6 * * *', async () => {
        const { runReadinessChecks } = await import('./services/readiness.js')
        const report = await runReadinessChecks()
        if (report.checks.length === 0) return
        const today = new Date().toISOString().slice(0, 10)
        const exists = await db('nivaro_readiness_snapshots')
          .where('snapshot_date', today)
          .first('id')
        if (exists) {
          await db('nivaro_readiness_snapshots')
            .where('snapshot_date', today)
            .update({ score: report.score, counts: JSON.stringify(report.counts) })
        } else {
          await db('nivaro_readiness_snapshots').insert({
            snapshot_date: today,
            score: report.score,
            counts: JSON.stringify(report.counts),
            created_at: new Date()
          })
        }
      })

      // Rollup drift detection — stored rollups can silently go stale (chained
      // rollups don't cascade; recalc failures are swallowed by design), and
      // nothing ever went back to check. Nightly sample-compare, drift lands as
      // deduped nivaro_issues rows. Manual run: POST /api/cron/rollup-drift-sweep/run.
      // Access requests (#19): admins' daily digest carries the pending queue;
      // requests nobody acted on in 14 days expire with a note to the requester.
      {
        const { registerAccessRequestDigest, expireStaleAccessRequests } = await import(
          './routes/access-requests.js'
        )
        registerAccessRequestDigest()
        app.cron.schedule('access-requests-expire', '10 6 * * *', async () => {
          const n = await expireStaleAccessRequests(app)
          if (n > 0) app.log.info(`access-requests: ${n} stale request(s) expired`)
        })
      }

      // Nivaro Hub break-glass (hub enhancement 45): every grant whose time ran out (or whose end
      // cannot be read) gets its role back. Only where a grant can exist (an app linked to a Hub:
      // HUB_TOKEN, or a Hub shared deployment); a no-op without the table or rows.
      const { breakGlassPossible } = await import('./services/break-glass-grants.js')
      if (breakGlassPossible())
        app.cron.schedule(
          'hub-break-glass-expire',
          '* * * * *',
          async () => {
            const { expireGrants } = await import('./services/break-glass-grants.js')
            const done = await expireGrants()
            if (done.length) app.log.info(`hub-break-glass-expire: ${done.length} grant(s) ended`)
          },
          {
            quiet: true,
            idempotent: 'safe',
            description:
              'Every minute — puts back the role of every Nivaro Hub break-glass grant whose time ran out, even when the Hub cannot be reached.'
          }
        )

      // Directory sync: is every user still with the company? Registered
      // always so Background Jobs lists it; the body skips itself until the
      // Settings switch is on AND the app token carries User.Read.All.
      {
        const { runDirectorySyncCron } = await import('./services/directory-sync.js')
        app.cron.schedule('directory-sync', '15 4 * * *', async () => {
          const outcome = await runDirectorySyncCron(app)
          app.log.info(`directory-sync: ${outcome}`)
        })
      }

      // Connected mailboxes (migration 601): read every connected inbox (read-only, Graph delta)
      // and hand new messages to ctx.mailboxes.onMessage listeners. Registered always so
      // Background Jobs lists it; a tick with nothing connected reads nothing.
      app.cron.schedule(
        'mailbox-read',
        '*/5 * * * *',
        async () => {
          const { runMailboxReadCron } = await import('./services/mailboxes/run.js')
          const outcome = await runMailboxReadCron(app)
          if (outcome !== 'no mailbox connected') app.log.info(`mailbox-read: ${outcome}`)
        },
        {
          quiet: true,
          idempotent: 'safe',
          description:
            'Every 5 minutes — reads new messages in each connected mailbox (Settings → Microsoft → Connected mailboxes) with the Microsoft Graph delta query and hands them to the extensions that listen. Read-only: never marks, moves or deletes mail. A message already handed over is never handed over again. Tells administrators once when a mailbox cannot be read.'
        }
      )

      // Line-level SLA (backlog #16): lines still missing a required id N
      // days after a state — OFF until a grid enables options.line_sla.
      // Notifies owners once a day; the daily digest carries a section.
      {
        const { registerLineSlaDigest, runLineSlaSweep } = await import('./services/line-sla.js')
        registerLineSlaDigest()
        app.cron.schedule('line-sla-sweep', '15 7 * * *', async () => {
          const r = await runLineSlaSweep(app)
          if (r.findings > 0)
            app.log.info(`line-sla: ${r.findings} record(s) overdue, ${r.notified} notified`)
        })
      }

      // Watched numbers (#1892, #1987): re-read each due watch as its owner,
      // alert on a crossing or an unusual move, and list them in the digest.
      {
        const { registerWatchDigest, runWatchChecks } = await import('./services/ai-watches.js')
        registerWatchDigest()
        app.cron.schedule(
          'ai-watch-checks',
          '10 * * * *',
          async () => {
            const r = await runWatchChecks(app)
            if (r.checked) app.log.info(`ai-watches: ${r.checked} checked, ${r.alerts} alert(s)`)
          },
          { dryRun: async () => runWatchChecks(app, { dryRun: true }) }
        )
      }

      // AI spend roll-up + forecast alerts (#2473, #2764) and the model
      // catalogue watch (#2732).
      {
        const { registerAiQualityCrons } = await import('./services/ai-quality-crons.js')
        registerAiQualityCrons(app)
      }

      // Chaos Monkey (#2829): opt-in random small drills inside the configured hours.
      {
        const { registerChaosMonkeyCron } = await import('./services/chaos/monkey.js')
        registerChaosMonkeyCron(app)
      }

      // Huddle TURN probe + session sweep/prune (#2849, #2850).
      {
        const { registerHuddleCrons } = await import('./services/huddle-crons.js')
        registerHuddleCrons(app)
      }

      // Tasks (#1007, #1016): due-tomorrow reminders + overdue escalation
      // once a day, the self-closing check every hour, and a daily-summary
      // section of what is due or overdue.
      {
        const { registerTaskDigest, runTaskReminders, sweepDoneWhen } = await import(
          './services/tasks.js'
        )
        await registerTaskDigest()
        app.cron.schedule(
          'task-reminders',
          '30 7 * * *',
          async () => {
            const r = await runTaskReminders(app)
            if (r.due_tomorrow || r.escalated)
              app.log.info(
                `task-reminders: ${r.due_tomorrow} due tomorrow, ${r.escalated} escalated, ${r.notified} notified`
              )
          },
          { dryRun: async () => runTaskReminders(app, { dryRun: true }) }
        )
        app.cron.schedule('task-done-when-sweep', '40 * * * *', async () => {
          const n = await sweepDoneWhen(app)
          if (n) app.log.info(`task-done-when-sweep: ${n} task(s) closed`)
        })
      }

      // Agents (#3210, #3220): agent-trigger retries that are due (a process that scheduled
      // one may have restarted), and ask_human questions past their expiry.
      app.cron.schedule(
        'agent-trigger-retries',
        '* * * * *',
        async () => {
          const { drainDueDeliveries } = await import('./services/agent-trigger-delivery.js')
          const n = await drainDueDeliveries()
          if (n) app.log.info(`agent-trigger-retries: ${n} delivery attempt(s)`)
        },
        { description: 'Sends agent-trigger wake-ups whose retry is due.' }
      )
      app.cron.schedule(
        'agent-questions-expire',
        '*/15 * * * *',
        async () => {
          const { expireQuestions } = await import('./services/agent-questions.js')
          const n = await expireQuestions()
          if (n) app.log.info(`agent-questions-expire: ${n} question(s) expired`)
        },
        { description: 'Marks agent questions nobody answered in time as expired.' }
      )

      // #1462 — monthly API usage statements, per key that opted in.
      app.cron.schedule(
        'api-key-usage-statements',
        '10 7 1 * *',
        async () => {
          const { runUsageStatements } = await import('./services/api-key-usage-statements.js')
          const r = await runUsageStatements()
          if (r.sent || r.failures.length)
            app.log.info(
              `api-key-usage-statements: ${r.sent} sent for ${r.month}, ${r.failures.length} failed`
            )
        },
        {
          dryRun: async () => {
            const { runUsageStatements } = await import('./services/api-key-usage-statements.js')
            return runUsageStatements({ dryRun: true })
          }
        }
      )

      // Managers (#1034, #1037): the Monday "Your team this week" summary
      // section, and the hourly check of each manager's own team alert lines.
      {
        const { registerTeamDigest, runTeamAlerts } = await import('./services/team.js')
        registerTeamDigest()
        app.cron.schedule(
          'team-alerts',
          '50 * * * *',
          async () => {
            const r = await runTeamAlerts(app)
            if ('sent' in r && r.sent) app.log.info(`team-alerts: ${r.sent} alert(s) sent`)
          },
          { dryRun: async () => runTeamAlerts(app, { dryRun: true }) }
        )
      }

      app.cron.schedule(
        'rollup-drift-sweep',
        '20 3 * * *',
        async () => {
          const { detectRollupDrift } = await import('./services/rollup-drift.js')
          const report = await detectRollupDrift()
          if (report.drifted_rows > 0) {
            app.log.warn(
              `rollup drift: ${report.drifted_rows} stale rows across ${report.fields.length} field(s)`
            )
          }
        },
        {
          // #32 — the same sweep, reported instead of raised.
          dryRun: async () => {
            const { detectRollupDrift } = await import('./services/rollup-drift.js')
            return await detectRollupDrift()
          }
        }
      )

      // #996 — database tuning: nightly observe (proposals + proofs; nothing applies).
      // Registered always; the run returns at once while db_tuning.enabled is off. A killed
      // proof leaves its `<proc>__tune_<hex>` twin behind, so boot sweeps the ones older than any
      // live proof — fire-and-forget: the sweep must never fail or hold up boot.
      if (!multiTenant) {
        void bootPasses.sweepTuningTwins(app).catch(warnOn('db-tuning: twin sweep failed'))
      }
      app.cron.schedule(
        'db-tuning-observe',
        '35 3 * * *',
        async () => {
          const { isMssql: onSqlServer } = await import('./db/dialect.js')
          const { db: dbNow } = await import('./db/index.js')
          if (!onSqlServer(dbNow)) return // database tuning is SQL Server only
          const { observeSummary, runObserve } = await import('./services/db-tuning/observe-run.js')
          const report = await runObserve({ trigger: 'schedule' })
          app.log.info(`db-tuning-observe: ${observeSummary(report)}`)
        },
        {
          heavy: true,
          idempotent: 'safe',
          description:
            'Nightly 03:35 — reads the workload evidence (missing and unused indexes, slow procedures, rollup and query-cache traffic, extension observers), proves the biggest candidates and writes them to Database Tuning as proposals or proof rejections. Nothing applies. Returns at once while db_tuning.enabled is off. Dry run lists what it would prove.',
          dryRun: async () => {
            const { runObserve } = await import('./services/db-tuning/observe-run.js')
            return runObserve({ dryRun: true })
          }
        }
      )
      // #2562 — nightly SQL checks: every module's definition (plus stored import bodies and
      // custom queries) checked for NULL-unsafe MERGE keys, writes without WHERE, transactions
      // without XACT_ABORT, local-time clocks and more; findings tracked across runs.
      app.cron.schedule(
        'sql-checks',
        '30 3 * * *',
        async () => {
          const { isMssql: onSqlServer } = await import('./db/dialect.js')
          const { db: dbNow } = await import('./db/index.js')
          if (!onSqlServer(dbNow)) return // SQL checks read T-SQL module definitions
          const { nightlyEnabled, readSqlCheckSettings } = await import(
            './services/sql-checks/settings.js'
          )
          if (!nightlyEnabled(await readSqlCheckSettings())) return
          const { runSqlChecks, runSummary } = await import('./services/sql-checks/run.js')
          app.log.info(`sql-checks: ${runSummary(await runSqlChecks({ trigger: 'cron' }))}`)
        },
        {
          heavy: true,
          idempotent: 'safe',
          description:
            "Nightly 03:30 — reads every procedure, function, view and trigger definition (plus import definitions' stored procedure bodies and custom queries), checks them for NULL-unsafe MERGE keys (with live NULL and duplicate counts), writes without WHERE, transactions without XACT_ABORT, local-time clocks, NOT IN over nullable columns and SELECT * on wide tables, optionally lints them through the SQLFluff sidecar (SQL_LINT_URL), and records findings on SQL checks. Reads only. Runs when SQL checks are turned on (setting, or SQL_CHECKS=on)."
        }
      )
      // Daily operations report: hourly at :05, runs once the instance day's window has closed
      // (window_end_hour, default 11 PM) and no report for the day exists yet. Off by default.
      app.cron.schedule(
        'ops-daily-report',
        '5 * * * *',
        async () => {
          const [
            { getOpsReportSettings },
            { dayIn, hourIn, instanceZone },
            store,
            { startOpsReport }
          ] = await Promise.all([
            import('./services/ops-report/settings.js'),
            import('./services/ops-report/window.js'),
            import('./services/ops-report/store.js'),
            import('./services/ops-report/run.js')
          ])
          if (!(await store.reportsTableReady())) return
          await store.failStaleRuns()
          const s = await getOpsReportSettings()
          if (!s.enabled) return
          const tz = await instanceZone()
          const now = new Date()
          if (hourIn(now, tz) !== s.window_end_hour % 24) return
          const day = dayIn(new Date(now.getTime() - 30 * 60_000), tz)
          const done = await store.latestPerDay(1)
          if (done[0]?.day === day) return
          const { id } = await startOpsReport(app, { day, trigger: 'cron', wait: true })
          app.log.info(`ops-daily-report: report ${id} for ${day}`)
          await store.pruneReports()
        },
        {
          heavy: true,
          idempotent: 'safe',
          description:
            "Hourly at :05 — once the day's report window has closed (Health → Daily report settings; 6 AM–11 PM by default, so 11:05 PM), builds the daily operations report: the day's numbers from the request log, issues, jobs, partner sends, mail, work and security (read-only SQL), the bug tracker and the comparison with earlier days, then an AI investigation that drills into the rows behind them; stores it and tells administrators (in-app and email). Off until turned on in its settings."
        }
      )
      // Idea 37 — ready-to-send board: every open record whose next manual move pushes to a
      // partner, preflighted in batches; the result is stored on this job's run row.
      app.cron.schedule(
        'ready-to-send',
        '20 4 * * *',
        async () => {
          const { readyToSendTick } = await import('./services/ready-to-send/run.js')
          const r = await readyToSendTick('cron')
          app.log.info(
            `ready-to-send: ${r.checked} of ${r.candidates} checked, ${r.entries.length} moves with problems`
          )
        },
        {
          heavy: true,
          idempotent: 'safe',
          // Every open record is checked however long it takes (chunked, yields between chunks).
          watchdogMs: 6 * 3_600_000,
          description:
            "Nightly 04:20 — finds every open record whose next manual step sends to a partner API and checks that send the way the record's own Push readiness chip does (requirements, conditions, push guards, payload build, partner contract), many records at a time. Stores what would be refused on Integrations → Ready to send. Reads only: nothing is sent or written back. Checks every such record, 100 at a time, letting requests through between chunks; a run cut short (deploy, restart) leaves the last complete board in place and the board says where it stopped."
        }
      )
      // #2801 — nightly restore drill: restores the newest database backup into a scratch
      // database, smoke-checks it, records the restore time, drops the copy. Off by default.
      app.cron.schedule(
        'restore-drill',
        '30 2 * * *',
        async () => {
          const { isMssql: onSqlServer } = await import('./db/dialect.js')
          const { db: dbNow } = await import('./db/index.js')
          if (!onSqlServer(dbNow)) return // the restore drill restores a SQL Server backup
          const [{ restoreDrillTick }, { effectiveRecovery, getRecoverySettings }] =
            await Promise.all([
              import('./services/recovery/drill.js'),
              import('./services/recovery/settings.js')
            ])
          const r = await restoreDrillTick(effectiveRecovery(await getRecoverySettings()))
          if (r) app.log.info(`restore-drill: ${r.verdict} — ${r.reason}`)
        },
        {
          heavy: true,
          idempotent: 'unsafe',
          watchdogMs: 4 * 3_600_000,
          description:
            'Nightly 02:30 — restores the newest full (plus differential) backup of this database from msdb into the scratch database nivaro_restore_drill_…, checks key tables exist and hold rows, records the restore time on Telemetry → Recovery, and always drops the copy. Needs CREATE ANY DATABASE and disk for a full copy. Runs only when the drill is on (setting, or RESTORE_DRILL=on); never on cloud instances. Dry run reads msdb and RESTORE FILELISTONLY only.',
          dryRun: async () => {
            const [{ jobRunLedger, runRestoreDrill }, { effectiveRecovery, getRecoverySettings }] =
              await Promise.all([
                import('./services/recovery/drill.js'),
                import('./services/recovery/settings.js')
              ])
            return runRestoreDrill({
              dryRun: true,
              settings: effectiveRecovery(await getRecoverySettings()),
              ledger: jobRunLedger(null)
            })
          }
        }
      )
      // #2480 — nightly glossary / data-guide conflict check, with an AI read of the definitions
      // when AI is configured. Reads the knowledge tables and writes only its own findings.
      app.cron.schedule(
        'ai-knowledge-check',
        '45 3 * * *',
        async () => {
          const { runKnowledgeCheck } = await import('./services/ai-knowledge-check.js')
          const r = await runKnowledgeCheck({ ai: true })
          app.log.info(`ai-knowledge-check: ${r.open} open, ${r.new} new, ${r.resolved} resolved`)
        },
        {
          idempotent: 'safe',
          description:
            'Nightly 03:45 — checks the AI glossary and data guides for terms that contradict each other, near-duplicate terms with different meanings, and entries naming collections, fields or saved queries that no longer exist (plus an AI read of the definitions when AI is configured). Findings are listed on AI Knowledge; fixed ones resolve by themselves.'
        }
      )
      app.cron.schedule(
        'db-tuning-watch',
        '55 * * * *',
        async () => {
          const { isMssql: onSqlServer } = await import('./db/dialect.js')
          const { db: dbNow } = await import('./db/index.js')
          if (!onSqlServer(dbNow)) return // database tuning is SQL Server only
          const { runWatch, watchSummary } = await import('./services/db-tuning/watch.js')
          app.log.info(`db-tuning-watch: ${watchSummary(await runWatch(app))}`)
        },
        {
          idempotent: 'safe',
          description:
            'Hourly at :55 — re-measures every applied database tuning change against its pre-change baseline. Rolls a change back (and tells whoever applied it) when 20 of the last 24 samples run worse by regression_pct, when a stored rollup drifts from the live figure, or when a rewritten procedure differs on its nightly re-diff; finishes changes past their watch window; marks failed an apply or rollback whose run died (no undo). Returns at once while db_tuning.enabled is off. Dry run reports what it would roll back, finish or mark failed.',
          dryRun: async () => {
            const { runWatch } = await import('./services/db-tuning/watch.js')
            return runWatch(app, { dryRun: true })
          }
        }
      )
      {
        const { registerTuningReadiness } = await import('./services/db-tuning/readiness.js')
        registerTuningReadiness()
      }
      // Realtime: procedures that write without announcing + rows the safety net caught.
      {
        const { registerAnnounceCoverageReadiness } = await import(
          './services/announce-coverage-readiness.js'
        )
        registerAnnounceCoverageReadiness()
      }
      // #1412 — session recording health (upload failures, nothing landing,
      // the daily cap, retention behind).
      {
        const { registerReplayReadiness } = await import('./services/session-replay-health.js')
        registerReplayReadiness()
      }

      // Integration obligation notifications: tell the record's owners and
      // the API's owner when a row the sweep below writes (or a writer
      // stamps directly, e.g. `failed`) is still unmet — module-level app
      // reference, same shape as hooks/sla.ts / hooks/alerts.ts, set once
      // here before the cron that could invoke it ever ticks.
      // registerIntegrationDigest() adds "Integrations waiting on a human"
      // to the daily action digest (services/daily-digest.ts).
      {
        const { registerIntegrationDigest, setApp: setIntegrationAlertsApp } = await import(
          './services/integration-alerts.js'
        )
        setIntegrationAlertsApp(app)
        registerIntegrationDigest()
        // Opt-in integration signal alerts (console → Alerts): real-time
        // rides the signals cycle; the daily summary gets its own section
        // and audience (subscribers who would otherwise get no summary).
        const signalAlerts = await import('./services/integration-signal-alerts.js')
        const { registerDigestAudience, registerDigestSection } = await import(
          './services/daily-digest.js'
        )
        signalAlerts.setApp(app)
        registerDigestSection(signalAlerts.integrationSignalsDigest)
        registerDigestAudience(signalAlerts.integrationSignalsDigestAudience)
      }

      // Integration reconciliation: each registered obligation kind says
      // which records the partner is behind on, derived from data alone —
      // this compares that with the ledger and writes what no trigger can
      // see (missing, overdue, superseded). Never sends. Its own tail calls
      // alertUnmetObligations() once outcomes are written.
      app.cron.schedule(
        'integration-reconcile',
        '*/15 * * * *',
        async () => {
          const { runIntegrationReconcileForCron } = await import(
            './services/integration-reconcile.js'
          )
          await runIntegrationReconcileForCron(app)
        },
        {
          heavy: true,
          idempotent: 'safe',
          description:
            'Derives, from the records themselves, which integrations are behind, and writes the outcomes no trigger can see: missing (the send never fired), overdue (unacknowledged, or skipped while the partner still lacks it) and superseded. Never sends.',
          dryRun: async () => {
            const { dryRunIntegrationReconcile } = await import(
              './services/integration-reconcile.js'
            )
            return dryRunIntegrationReconcile()
          }
        }
      )

      // Integrations console (spec 2026-09-23 §3): evaluates every registered
      // signal and writes the snapshot the console reads. Never sends to a
      // partner — this is entirely a read-side sweep, same posture as the
      // reconcile job above.
      app.cron.schedule(
        'integration-signals',
        '*/5 * * * *',
        async () => {
          const { runSignalsCycle } = await import('./services/integration-signals.js')
          await runSignalsCycle()
        },
        {
          // NOT heavy: heavy jobs serialize through one global slot, and
          // queueing behind an unrelated heavy job would make this 5-minute
          // read-only sweep fall stale for a reason the staleness check has
          // no way to explain (integration-signals-fresh would just say the
          // job "may be stopped").
          heavy: false,
          idempotent: 'safe',
          description:
            'Evaluates every integration signal (partners failing, failed pushes, never-sent and overdue obligations, inbound errors, imports, flow failures, extension signals) and writes the snapshot the Integrations console reads. Never sends to a partner.'
        }
      )

      // Alert definitions sweep — anomaly detections and threshold rules whose
      // data changes outside record writes only fire from a periodic pass.
      app.cron.schedule('alert-definitions-sweep', '15 * * * *', async () => {
        // #365 — alert engines pause during maintenance: a planned freeze must
        // not fire threshold/anomaly noise about itself.
        {
          const { maintenanceState } = await import('./services/security.js')
          if ((await maintenanceState()).on) return
        }
        try {
          const { evaluateAlerts } = await import('./hooks/alerts.js')
          const fired = await evaluateAlerts()
          if (fired) app.log.info({ fired }, '[alerts] sweep pass')
        } catch (err) {
          app.log.warn({ err }, '[alerts] sweep failed')
        }
      })

      app.cron.schedule('report-studio-alerts', '0 * * * *', async () => {
        // #365 — alert engines pause during maintenance: a planned freeze must
        // not fire threshold/anomaly noise about itself.
        {
          const { maintenanceState } = await import('./services/security.js')
          if ((await maintenanceState()).on) return
        }
        try {
          const { runReportAlertChecks } = await import('./services/report-studio-jobs.js')
          const r = await runReportAlertChecks(app)
          if (r.fired || r.resolved) app.log.info(r, '[report-studio] alert pass')
        } catch (err) {
          app.log.warn({ err }, '[report-studio] alert cron failed')
        }
      })
      app.cron.schedule('report-studio-daily', '0 7 * * *', async () => {
        try {
          const { runReportSubscriptions } = await import('./services/report-studio-jobs.js')
          await runReportSubscriptions(app, 'daily')
        } catch (err) {
          app.log.warn({ err }, '[report-studio] daily digest failed')
        }
      })
      app.cron.schedule('report-snapshots-weekly', '50 6 * * 1', async () => {
        try {
          const { runScheduledReportSnapshots } = await import('./services/report-studio-jobs.js')
          const r = await runScheduledReportSnapshots(app, 'weekly')
          if (r.taken > 0) app.log.info(r, '[report-studio] weekly snapshots')
        } catch (err) {
          app.log.warn({ err }, '[report-studio] weekly snapshots failed')
        }
      })
      app.cron.schedule('report-snapshots-monthly', '50 6 1 * *', async () => {
        try {
          const { runScheduledReportSnapshots } = await import('./services/report-studio-jobs.js')
          const r = await runScheduledReportSnapshots(app, 'monthly')
          if (r.taken > 0) app.log.info(r, '[report-studio] monthly snapshots')
        } catch (err) {
          app.log.warn({ err }, '[report-studio] monthly snapshots failed')
        }
      })
      app.cron.schedule('report-studio-weekly', '0 7 * * 1', async () => {
        try {
          const { runReportSubscriptions } = await import('./services/report-studio-jobs.js')
          await runReportSubscriptions(app, 'weekly')
        } catch (err) {
          app.log.warn({ err }, '[report-studio] weekly digest failed')
        }
      })

      // ── Metric alert engine ───────────────────────────────────────────────────
      // Rule checks by check_frequency, immediate notifications inside the check;
      // daily/weekly digests bundle firing alerts per subscriber; anomaly
      // detection runs its own daily/weekly passes.
      const metricAlertPass = async (freq: 'hourly' | 'daily' | 'weekly') => {
        try {
          const { runMetricAlertChecks } = await import('./services/metric-alerts.js')
          const r = await runMetricAlertChecks(app, freq)
          if (r.fired || r.resolved) app.log.info({ ...r, freq }, '[metric-alerts] check pass')
        } catch (err) {
          app.log.warn({ err, freq }, '[metric-alerts] check failed')
        }
      }
      app.cron.schedule('metric-alerts-hourly', '5 * * * *', async () => {
        await metricAlertPass('hourly')
        // A daily / weekly check whose slot was missed runs now, as its own
        // job (army 8 b11) — see overdueMetricCheckJobs. One catch-up per tick
        // (daily first), and a failed one is retried at most every 6 hours.
        try {
          const {
            lastMetricCheckAttempts,
            lastMetricCheckRuns,
            nextMetricCatchUp,
            METRIC_CHECK_JOBS
          } = await import('./services/metric-alerts.js')
          const [completed, attempted] = await Promise.all([
            lastMetricCheckRuns(),
            lastMetricCheckAttempts()
          ])
          const freq = nextMetricCatchUp(completed, attempted)
          if (freq) {
            app.log.info({ freq }, '[metric-alerts] catch-up for a missed check')
            await app.cron.runNow(METRIC_CHECK_JOBS[freq], null, 'catch-up')
          }
        } catch (err) {
          app.log.warn({ err }, '[metric-alerts] catch-up failed')
        }
      })
      app.cron.schedule('metric-alerts-daily', '35 6 * * *', () => metricAlertPass('daily'))
      app.cron.schedule('metric-alerts-weekly', '35 6 * * 1', () => metricAlertPass('weekly'))
      app.cron.schedule('metric-alerts-digest-daily', '0 8 * * *', async () => {
        try {
          const { runMetricAlertDigest } = await import('./services/metric-alerts.js')
          await runMetricAlertDigest(app, 'daily')
        } catch (err) {
          app.log.warn({ err }, '[metric-alerts] daily digest failed')
        }
      })
      app.cron.schedule('metric-alerts-digest-weekly', '0 8 * * 1', async () => {
        try {
          const { runMetricAlertDigest } = await import('./services/metric-alerts.js')
          await runMetricAlertDigest(app, 'weekly')
        } catch (err) {
          app.log.warn({ err }, '[metric-alerts] weekly digest failed')
        }
      })
      const anomalyPass = async (freq: 'daily' | 'weekly') => {
        try {
          const { runAnomalyChecks } = await import('./services/anomaly-detect.js')
          const r = await runAnomalyChecks(app, freq)
          if (r.detected) app.log.info({ ...r, freq }, '[anomaly] detection pass')
        } catch (err) {
          app.log.warn({ err, freq }, '[anomaly] detection failed')
        }
      }
      app.cron.schedule('anomaly-checks-daily', '0 3 * * *', () => anomalyPass('daily'))
      app.cron.schedule('anomaly-checks-weekly', '20 3 * * 1', () => anomalyPass('weekly'))

      // REST API changelog (#315): record this release's route inventory and
      // diff against the previous release (removed routes = breaking).
      if (!multiTenant) {
        setTimeout(() => {
          void bootPasses.recordRestRouteInventory(collectedRoutes).catch(() => {})
        }, 10_000)
      }

      // Missed-cron catch-up (#328): the idempotent nightly detectors run once
      // now if a restart straddled their window. Deliberately NOT flagged:
      // anything that sends mail or mutates business data.
      app.cron.markCatchUp('fk-integrity-sweep', 26)
      app.cron.markCatchUp('rollup-drift-sweep', 26)
      setTimeout(() => void app.cron.runCatchUps(), 30_000)

      // Cron metadata (#136 heavy serialization · #305 re-run safety labels).
      // Heavy = full-table sweeps that would otherwise pile onto the pool in
      // the same 03:00-04:00 band; unsafe = re-running sends mail or mutates.
      for (const id of [
        'rollup-drift-sweep',
        'fk-integrity-sweep',
        'dq-nightly',
        'conformance-nightly',
        'config-health-sweep',
        'config-review-monthly',
        'dead-link-sweep',
        'storage-snapshot',
        'file-integrity-sweep'
      ]) {
        app.cron.annotate(id, { heavy: true, idempotent: 'safe' })
      }
      for (const id of [
        'deadlock-sweep',
        'pool-monitor',
        'app-pool-monitor',
        'app-concurrency-sample',
        'blocking-sessions',
        'presence-janitor',
        'ops-monitors',
        'concurrency-sample',
        'readiness-snapshot',
        'workflow-auto-sweep'
      ]) {
        app.cron.annotate(id, { idempotent: 'safe' })
      }
      for (const id of [
        'daily-action-digest',
        'view-subscriptions-daily',
        'view-subscriptions-weekly',
        'report-studio-daily',
        'report-studio-weekly',
        'metric-alerts-digest-daily',
        'metric-alerts-digest-weekly',
        'scheduled-broadcasts',
        'broadcast-ack-chasers',
        'chat-reminders',
        'chat-scheduled-send',
        'huddle-schedules',
        'chat-dm-email-fallback'
      ]) {
        app.cron.annotate(id, { idempotent: 'unsafe' })
      }
      // Plain-language purpose per core job (Background Jobs page). Extensions
      // describe theirs via the schedule option; a job with no description
      // reads as undescribed on the page — the cue to add one.
      for (const [id, description] of Object.entries(CRON_DESCRIPTIONS)) {
        app.cron.annotate(id, { description })
      }

      // Static-database boot passes: self-hosted only. On a shared deployment each app's pauses
      // are its own settings (app-job-settings.ts); restart impact per app is phase 6.
      if (!multiTenant) {
        // #198 — hydrate the paused set from settings so pauses survive restarts.
        try {
          const row = (await db('nivaro_settings').orderBy('id', 'asc').first('paused_crons')) as
            | { paused_crons?: string | null }
            | undefined
          if (row?.paused_crons) {
            const ids = JSON.parse(row.paused_crons)
            if (Array.isArray(ids)) app.cron.setPaused(ids.map(String))
          }
        } catch {
          /* column mid-migration — nothing paused */
        }

        // Restart clean-ups: stranded job runs and conformance runs (services/restart-cleanups.ts).
        await import('./services/restart-cleanups.js').then((m) =>
          m.runRestartCleanups(m.selfRetryingFrom(() => app.cron.list()))
        )
      }

      // Shared deployment (P5-10): job-run history stays bounded per app. Self-hosted prunes it in
      // the boot retention purge (pruneJobRuns, same rule), which does not run on shared.
      if (multiTenant)
        app.cron.schedule('job-runs-prune', '25 4 * * *', async () => {
          const { pruneJobRuns } = await import('./services/job-runs.js')
          await pruneJobRuns()
        })

      // Shared deployment: the daily retention pass runs per app (fan-out; apps not ready or in
      // Hub maintenance are skipped). Self-hosted runs the same pass from its boot chain above.
      if (perAppJobs()) {
        const runPass = async () => {
          await runAppRetentionPass(app.log)
        }
        const watchdogMs = 2 * 3_600_000 // a first pass over a long-lived app can take a while
        app.cron.schedule('retention-pass', RETENTION_PASS_CRON, runPass, { watchdogMs })
      }

      // Shared deployment (P5-10): the restart clean-ups once per app, through the fan-out, after
      // the app list has loaded. Best-effort: never fails boot.
      if (multiTenant) {
        const cleanups = setTimeout(() => {
          void import('./services/restart-cleanups.js')
            .then((m) => m.runRestartCleanupsPerApp(m.selfRetryingFrom(() => app.cron.list())))
            .catch(() => {})
        }, 30_000)
        cleanups.unref()
      }

      // Hub phase 5 (P5-9/P5-10) — what a shared deployment scheduled: app jobs fan out once per
      // app; the self-hosted-only ones are left out (services/cron-scope.ts). A warn line, so it
      // shows at LOG_LEVEL=warn.
      if (multiTenant) {
        const r = app.cron.sharedRoster()
        app.log.warn(
          { app_jobs: r.app.length, deployment_jobs: r.process.length, left_out: r.leftOut.length },
          '[cron] shared deployment: app jobs run once per app; jobs left out run self-hosted only'
        )
        if (r.unscoped.length)
          app.log.warn(
            { jobs: r.unscoped },
            '[cron] jobs that declare no scope run once per app (add them to services/cron-scope.ts)'
          )
      }
    })

  return app
}
