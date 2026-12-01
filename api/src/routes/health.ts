import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { getTenantId } from '../db/tenant-context.js'
import { describeTls, type TlsSettings } from '../db/tls-options.js'
import { authenticate, requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { bootState } from '../services/boot-phases.js'
import { OPS_VIEW_HEALTH } from '../services/core-permissions/integrations-people-ops.js'
import {
  hubSharedConfig,
  isMultiTenant,
  isNivaroCloud,
  tenantSource
} from '../services/deployment-mode.js'
import { requestDevRestart } from '../services/dev-extension-watch.js'
import { devStaleness, startDevStalenessScan } from '../services/dev-staleness.js'
import { hubBootMoveId } from '../services/hub-boot-move.js'
import { readGateStats } from '../services/read-gate.js'
import {
  DB_BUDGET_MS,
  judgeReady,
  REDIS_BUDGET_MS,
  type ReadyCheck,
  type ReadyReport,
  timedCheck
} from '../services/ready-probe.js'
import { instanceKey } from '../services/settings-overrides.js'
import { refuseOnSharedDeployment } from '../services/shared-operator.js'
import { singleFlightStats } from '../services/single-flight.js'
import { NIVARO_REACT_VERSION, NIVARO_VERSION } from '../version.js'
import { checkExtensions, checkMigrations, runningAsRoot } from './preflight.js'

let changelogCache: { generated_at?: string | null; releases: unknown[] } | null = null

/** /api/ready for an anonymous caller: ready + each check's id and verdict, no summaries. */
export function publicReadyReport(report: ReadyReport): ReadyReport {
  return {
    ready: report.ready,
    checks: report.checks.map((c) => ({
      id: c.id,
      ok: c.ok,
      summary: c.ok ? 'ok' : 'not ok'
    }))
  }
}

/** Full /api/ready detail: an administrator, or a probe on loopback no proxy forwarded. */
export async function readyDetailAllowed(req: FastifyRequest): Promise<boolean> {
  const peer = req.socket?.remoteAddress ?? ''
  const loopback = peer === '::1' || peer.startsWith('127.') || peer.startsWith('::ffff:127.')
  if (loopback && !req.headers['x-forwarded-for']) return true
  if (!req.headers.authorization && !req.headers.cookie) return false
  // Identity only: authenticate gets a reply that swallows everything (review A12, 2026-10-27),
  // so a refused or rate-limited credential can never put headers or a second answer on the
  // readiness response — this route always answers itself.
  return authenticate(req, silentReply())
    .then(() => !!req.isAdmin)
    .catch(() => false)
}

/** A stand-in reply for an identity check: every call is a no-op that chains. */
export function silentReply(): FastifyReply {
  const sink: Record<string, unknown> = {}
  for (const m of ['header', 'headers', 'code', 'status', 'type', 'send', 'removeHeader']) {
    sink[m] = () => sink
  }
  sink.sent = false
  sink.getHeader = () => undefined
  return sink as unknown as FastifyReply
}

export async function healthRoutes(app: FastifyInstance) {
  // GET /version — the cheapest possible "what build is running" probe: no DB,
  // no Redis, no auth. Clients poll this to notice a deploy (see the shared
  // api-version watcher); /health does I/O on every call and must not be used
  // for that. `environment` lets a client name which environment moved.
  // `instance` is the per-instance settings key (NIVARO_INSTANCE, else NODE_ENV)
  // — what mock rules, instance overrides and settings overrides are keyed by.
  // The Environments registry reads it off every registered API so a picker can
  // offer real keys instead of a free-text guess. Not a secret: it names a
  // deployment slot, never a host or credential.
  // Development only: a 30s background scan of the source tree, reported as
  // `dev` so the admin can say "the API is running code older than disk".
  startDevStalenessScan(config.NODE_ENV)
  app.get('/version', async (_req, reply) => {
    const dev = devStaleness()
    // A Hub shared deployment (phase 6): which deployment serves this app, and which app the
    // address resolved to (ruling B3: a move or an upgrade verifies both). Never in cloud mode
    // or self-hosted.
    const shared = tenantSource() === 'hub' ? hubSharedConfig() : null
    // Hub placement (review C1): the move whose NEW stack this is (HUB_BOOT_MAINTENANCE), so a
    // move between two stacks of one environment proves the name reaches the new one. Only the
    // Hub sets it, and only on a dedicated target stack (never cloud or a shared deployment). Not
    // a secret: a Hub move's number.
    const moveTarget = hubBootMoveId()
    // Review 2 L6: never kept by a proxy (a move judges its routing by this answer).
    reply.header('Cache-Control', 'no-store')
    return reply.send({
      version: NIVARO_VERSION,
      // The shared-code (@nivaro/react) version the admin SPA carries — a
      // headless frontend's version.json reports its own as `nivaro_react`.
      react: NIVARO_REACT_VERSION,
      environment: config.NODE_ENV,
      instance: instanceKey(),
      cloud: isNivaroCloud(),
      multi_tenant: isMultiTenant(),
      ...(shared ? { shared_deployment: shared.deployment, tenant: getTenantId() ?? null } : {}),
      ...(moveTarget ? { move_target: moveTarget } : {}),
      ...(dev ? { dev } : {})
    })
  })

  // POST /dev/restart — the stale-code banner's button. Development only:
  // touches api/src/index.ts so tsx watch kills and respawns this process
  // (tsx never respawns a child that exits on its own). 404 everywhere else,
  // like every dev-only route. The reply carries the CURRENT started_at so the
  // client can poll /version until a different one answers.
  app.post('/dev/restart', { preHandler: requireAdmin }, async (req, reply) => {
    const dev = devStaleness()
    const res = await requestDevRestart(config.NODE_ENV, (m) => req.log.info(m))
    if (!res.ok) return reply.code(404).send({ error: res.reason ?? 'not available' })
    return reply.send({ ok: true, started_at: dev?.started_at ?? null })
  })

  /**
   * GET /changelog — what shipped in each release.
   *
   * Read from changelog.json, generated from git TAGS at build time and copied
   * into the image: the running container has no git repository, and asking it
   * to grow one to answer a page would be absurd. Cached after the first read
   * since the file cannot change while the process lives.
   *
   * Public, like /version: it lists release notes for the software itself, and
   * gating it would only stop people knowing what they are running.
   */
  app.get('/changelog', async (_req, reply) => {
    if (!changelogCache) {
      const here = dirname(fileURLToPath(import.meta.url))
      // dev: api/src/routes → repo root. image: /app/api/dist/routes → /app.
      const candidates = [
        resolve(here, '../../../changelog.json'),
        resolve(here, '../../changelog.json'),
        resolve(process.cwd(), 'changelog.json')
      ]
      changelogCache = { generated_at: null, releases: [] }
      for (const file of candidates) {
        try {
          changelogCache = JSON.parse(readFileSync(file, 'utf8'))
          break
        } catch {
          // try the next location
        }
      }
    }
    return reply.send({
      data: { ...changelogCache, running: NIVARO_VERSION }
    })
  })

  // GET /ready (#1081) — may the proxy route traffic here? Public, no auth
  // (the proxy and deploy gate call it), and it names no host or credential.
  // Migrations are checked until they read clean once: they cannot become
  // pending again without a new image, so a clean answer is cached.
  let migrationsClean = isMultiTenant()
  app.get('/ready', async (req, reply) => {
    const state = bootState()
    const checks: ReadyCheck[] = []
    if (state.shutting_down) {
      checks.push({
        id: 'boot',
        ok: false,
        summary: 'Shutting down — draining in-flight requests.'
      })
      return reply.code(503).send(judgeReady(checks))
    }
    checks.push({
      id: 'boot',
      ok: state.ready,
      summary: state.ready ? 'Boot finished.' : 'Still booting.'
    })
    const [migrations, database, redis] = await Promise.all([
      migrationsClean
        ? Promise.resolve<ReadyCheck>({
            id: 'migrations',
            ok: true,
            summary: 'No migrations pending.'
          })
        : checkMigrations().then<ReadyCheck>((c) => {
            if (c.status === 'ok') migrationsClean = true
            // Ledger AHEAD of the image (status fail, missing files) still
            // serves fine until a restart — only PENDING files mean not ready.
            const pending = Array.isArray(c.detail?.pending) ? c.detail.pending.length : 0
            const unreadable = c.status === 'fail' && !Array.isArray(c.detail?.missing_files)
            return {
              id: 'migrations',
              ok: pending === 0 && !unreadable,
              summary: c.summary
            }
          }),
      timedCheck('database', 'Database', DB_BUDGET_MS, () => db.raw('SELECT 1')),
      timedCheck('redis', 'Redis', REDIS_BUDGET_MS, () => app.redis.ping())
    ])
    const ext = checkExtensions()
    checks.push(migrations, { id: 'extensions', ok: ext.status !== 'fail', summary: ext.summary })
    checks.push(database, redis)
    const report = judgeReady(checks)
    // The verdict per check is public (proxies, deploy gates); the summaries name missing
    // extensions, environment variables and driver errors — administrators and probes from
    // inside the container only.
    const full = await readyDetailAllowed(req)
    // Running as root is a warning, never "not ready": the flag for everyone, the reason
    // only with the full detail.
    const asRoot = runningAsRoot()
    return reply.code(report.ready ? 200 : 503).send({
      ...(full ? report : publicReadyReport(report)),
      running_as_root: asRoot.root,
      ...(full && asRoot.root ? { root_reason: asRoot.reason } : {})
    })
  })

  app.get('/health', async (req, reply) => {
    const [dbOk, redisOk] = await Promise.all([
      db
        .raw('SELECT 1')
        .then(() => true)
        .catch(() => false),
      app.redis
        .ping()
        .then((r) => r === 'PONG')
        .catch(() => false)
    ])

    const status = dbOk && redisOk ? 'ok' : 'degraded'
    const code = status === 'ok' ? 200 : 503

    // Unauthenticated callers (load balancers, the app's DB-down probe) get the
    // verdict only. Where the database and Redis live is for administrators — a
    // hosted Redis URL carries its password — and even they never see that.
    const admin = await authenticate(req, reply)
      .then(() => !!req.isAdmin)
      .catch(() => false)
    return reply.code(code).send({
      status,
      version: NIVARO_VERSION,
      environment: config.NODE_ENV,
      cloud: isNivaroCloud(),
      multi_tenant: isMultiTenant(),
      db: {
        status: dbOk ? 'connected' : 'disconnected',
        ...(admin
          ? {
              database: config.DB_DATABASE,
              host: config.DB_HOST,
              // disable | require | verify-ca | verify-full (docs/databases.md); never a secret
              tls: describeTls(config.DB_CLIENT, config as TlsSettings)
            }
          : {})
      },
      redis: {
        status: redisOk ? 'connected' : 'disconnected',
        ...(admin ? { url: redactUrlCredentials(config.REDIS_URL) } : {})
      },
      ts: new Date().toISOString()
    })
  })

  // GET /health/detailed — admin-only subsystem diagnostics
  // #666 — availability, p95 and error-budget burn per instance vs targets.
  app.get(
    '/health/slo',
    { preHandler: [requireAdminOrPermission(OPS_VIEW_HEALTH), refuseOnSharedDeployment] },
    async (_req, reply) => {
      const { computeSlo } = await import('../services/slo.js')
      return reply.send({ data: await computeSlo() })
    }
  )

  app.get(
    '/health/detailed',
    { preHandler: [requireAdminOrPermission(OPS_VIEW_HEALTH), refuseOnSharedDeployment] },
    async (_req, reply) => {
      // DB latency
      const dbStart = Date.now()
      const dbOk = await db
        .raw('SELECT 1')
        .then(() => true)
        .catch(() => false)
      const dbLatency = Date.now() - dbStart

      // Redis latency
      const redisStart = Date.now()
      const redisOk = await app.redis
        .ping()
        .then((r) => r === 'PONG')
        .catch(() => false)
      const redisLatency = Date.now() - redisStart

      // Migrations
      let migrations: { latest: string | null; count: number } = { latest: null, count: 0 }
      try {
        const [latestRow, countRow] = await Promise.all([
          db('nivaro_migrations').orderBy('id', 'desc').first('name'),
          db('nivaro_migrations').count('* as c').first()
        ])
        migrations = {
          latest: latestRow?.name ?? null,
          count: Number(countRow?.c ?? 0)
        }
      } catch {
        // table missing or unreadable — leave defaults
      }

      // Socket.io connections
      let connections: number | null = null
      try {
        connections = app.io?.engine?.clientsCount ?? null
      } catch {
        connections = null
      }

      return reply.send({
        data: {
          db: { ok: dbOk, latency_ms: dbLatency },
          redis: { ok: redisOk, latency_ms: redisLatency },
          migrations,
          sockets: { connections },
          // #2452 — heavy-read gate + single-flight, since boot, this replica.
          read_gate: { ...readGateStats(), single_flight: singleFlightStats() },
          // Redis degradation map (#330): what each consumer does when Redis is
          // gone. 'open' = the feature degrades but requests keep working;
          // 'closed' = the feature genuinely stops. Audited posture, served
          // beside live status so an outage can be reasoned about at a glance.
          redis_degradation: {
            redis_ok: redisOk,
            consumers: [
              {
                name: 'sessions',
                posture: 'closed',
                note: 'cookie sessions live in Redis — logins stop until it returns (static tokens unaffected)'
              },
              {
                name: 'ws-token',
                posture: 'closed',
                note: 'session-cookie users cannot mint new socket tokens; existing sockets keep working'
              },
              { name: 'rate-limit', posture: 'open', note: 'requests pass unthrottled' },
              {
                name: 'event-journal',
                posture: 'open',
                note: 'emits fall back to plain (unjournaled) broadcasts; catch-up degrades to full refresh'
              },
              { name: 'custom-query-cache', posture: 'open', note: 'queries execute uncached' },
              {
                name: 'activity-throttle',
                posture: 'open',
                note: 'repeats log normally (duplicate rows beat lost audit)'
              },
              { name: 'masquerade', posture: 'closed', note: 'masquerade tokens cannot resolve' },
              {
                name: 'socket-adapter',
                posture: 'open',
                note: 'events stay node-local; single-node deployments unaffected'
              }
            ]
          },
          db_posture: (await import('../services/db-health.js')).dbHealthState(),
          uptime_s: Math.round(process.uptime()),
          version: NIVARO_VERSION,
          node_version: process.version,
          memory_mb: Math.round(process.memoryUsage().rss / (1024 * 1024))
        }
      })
    }
  )
}

/** `redis://user:secret@host:6379/0` → `redis://***@host:6379/0`. */
export function redactUrlCredentials(raw: string): string {
  try {
    const u = new URL(raw)
    if (!u.username && !u.password) return raw
    return `${u.protocol}//***@${u.host}${u.pathname}${u.search}`
  } catch {
    return raw.replace(/\/\/[^@/]*@/, '//***@')
  }
}
