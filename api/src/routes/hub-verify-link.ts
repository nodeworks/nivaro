import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { withTenant } from '../db/tenant-context.js'
import { failedAuthLimiter } from '../lib/auth-fail-limiter.js'
import { hubSharedConfig, isMultiTenant, tenantSource } from '../services/deployment-mode.js'
import { hubLinkToken } from '../services/hub/mode.js'
import {
  checkSmokeQueries,
  endBrowserKey,
  extensionInventory,
  mintBrowserKey,
  parseReads,
  runVerifyReads,
  SmokeIdentityError,
  SmokeQueryRefusal
} from '../services/hub-link/verify.js'
import { bearerMatches } from '../services/render-peer.js'
import { deploymentLinkBearer } from '../services/tenancy/hub-contract.js'
import { getTenantRegistry } from '../services/tenancy/registry.js'
import type { TenantRecord, TenantRegistry } from '../services/tenancy/types.js'

/**
 * Hub verification, app side (0.3.215+): the post-deploy smoke reads and the extension inventory a
 * Nivaro Hub asks for (services/hub-link/verify.ts).
 *
 * Dedicated app (registered under /api/hub-link; mounted only where HUB_TOKEN ≥ 32 characters is
 * set, never on a deployment that serves many apps):
 *
 *   POST /api/hub-link/verify/run         {reads: [...]} → {version, results: [{status, ms, rows, code}]}
 *   POST /api/hub-link/verify/queries     {slugs: [...]} → {results: [{slug, code, reason}]}  (the
 *                                          Hub asks before it saves query checks)
 *   GET  /api/hub-link/verify/extensions  → {version, extensions: [{id, status, enabled, version, build}]}
 *   POST /api/hub-link/verify/browser-key {ttl_seconds} → {version, key, expires_at}  (0.3.226+:
 *                                          a browser journey's sign-in — a READ-ONLY key for the
 *                                          smoke identity, ≤ 150 s, bound to the caller's address
 *                                          and to journey-key.ts's route guard, at most 10 live)
 *   POST /api/hub-link/verify/browser-key/end {key} → {ended}  (the run is over)
 *
 * Hub shared deployment (registered under /api/hub-deployment; bearer = deploymentLinkBearer of
 * HUB_DEPLOYMENT_TOKEN), inside that app:
 *
 *   POST /api/hub-deployment/verify/apps/:id/run
 *   POST /api/hub-deployment/verify/apps/:id/queries
 *   GET  /api/hub-deployment/verify/apps/:id/extensions
 *   POST /api/hub-deployment/verify/apps/:id/browser-key   (only once that app allowed
 *                                                          journeys: 403 JOURNEYS_NOT_ALLOWED)
 *   POST /api/hub-deployment/verify/apps/:id/browser-key/end
 *
 * Both: timing-safe bearer, 401 / 429 after 20 failures a minute from one address,
 * `Cache-Control: no-store`. /api/hub-link/ and /api/hub-deployment/ are free paths, so the
 * maintenance freeze never stops them (a smoke read is a read; the temporary key it mints is the
 * app's own bookkeeping). Facts only: statuses, milliseconds, row counts, ids and builds.
 */

const REFUSED = 'HUB_LINK_REFUSED'
const DEPLOYMENT_REFUSED = 'DEPLOYMENT_LINK_REFUSED'

function refuse(reply: FastifyReply, status: number, message: string, code: string) {
  return reply.code(status).send({ statusCode: status, error: message, message, code })
}

async function runReads(
  req: FastifyRequest,
  reply: FastifyReply,
  host: string | null
): Promise<FastifyReply> {
  const reads = parseReads(req.body)
  if (!Array.isArray(reads)) return refuse(reply, 400, reads.error, 'BAD_READS')
  try {
    return reply.send(
      await runVerifyReads(reads, { inject: req.server.inject.bind(req.server), host })
    )
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    // The stored identity is no longer what the app made: refused, never repaired (plain words).
    if (err instanceof SmokeIdentityError) return refuse(reply, 409, err.message, err.code)
    if (err instanceof SmokeQueryRefusal) return refuse(reply, err.status, err.message, err.code)
    req.log.warn({ code: code ?? null }, 'hub link: smoke reads failed')
    return refuse(reply, 503, 'The smoke reads could not run', 'VERIFY_FAILED')
  }
}

async function checkQueries(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  try {
    return reply.send(await checkSmokeQueries(req.body))
  } catch (err) {
    if (err instanceof SmokeIdentityError) return refuse(reply, 409, err.message, err.code)
    if (err instanceof SmokeQueryRefusal) return refuse(reply, err.status, err.message, err.code)
    req.log.warn(
      { code: (err as { code?: unknown } | null)?.code ?? null },
      'hub link: smoke query check failed'
    )
    return refuse(reply, 503, 'The smoke queries could not be checked', 'VERIFY_FAILED')
  }
}

/**
 * A browser journey's key: minted, or ended (services/hub-link/verify.ts). The key is bound to the
 * address the Hub called from and to the lifetime it asked for (`ttl_seconds`, ≤ 150); on a Hub
 * shared deployment the app must have allowed journeys first (`shared`).
 */
async function browserKey(
  req: FastifyRequest,
  reply: FastifyReply,
  end: boolean,
  shared: boolean
): Promise<FastifyReply> {
  try {
    const ttl = (req.body as { ttl_seconds?: unknown } | null)?.ttl_seconds
    return reply.send(
      end
        ? await endBrowserKey(req.body)
        : await mintBrowserKey({
            ip: req.ip,
            socketIp: req.socket?.remoteAddress ?? null,
            forwardedFor: req.headers['x-forwarded-for'],
            ttlSeconds: ttl,
            needsConsent: shared
          })
    )
  } catch (err) {
    if (err instanceof SmokeIdentityError) return refuse(reply, 409, err.message, err.code)
    if (err instanceof SmokeQueryRefusal) return refuse(reply, err.status, err.message, err.code)
    req.log.warn(
      { code: (err as { code?: unknown } | null)?.code ?? null },
      'hub link: browser journey key failed'
    )
    return refuse(reply, 503, 'The journey key could not be made', 'VERIFY_FAILED')
  }
}

/** /api/hub-link/verify/* on a dedicated app (HUB_TOKEN). */
export async function hubVerifyLinkRoutes(app: FastifyInstance): Promise<void> {
  const token = hubLinkToken()
  if (!token || isMultiTenant()) return
  const authFails = failedAuthLimiter()
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (authFails.blocked(req.ip)) return refuse(reply, 429, 'Too many attempts', REFUSED)
    if (!bearerMatches(req.headers.authorization, token)) {
      authFails.fail(req.ip)
      return refuse(reply, 401, 'Unauthorized', REFUSED)
    }
  })

  app.post('/verify/run', async (req, reply) => runReads(req, reply, null))
  app.post('/verify/queries', async (req, reply) => checkQueries(req, reply))
  app.get('/verify/extensions', async (_req, reply) => reply.send(extensionInventory()))
  app.post('/verify/browser-key', async (req, reply) => browserKey(req, reply, false, false))
  app.post('/verify/browser-key/end', async (req, reply) => browserKey(req, reply, true, false))
}

async function tenantById(registry: TenantRegistry, id: string): Promise<TenantRecord | null> {
  if (registry.byId) return registry.byId(id)
  const all = registry.listAll ? await registry.listAll() : await registry.listActive()
  return all.find((t) => t.id === id) ?? null
}

function hostOf(origin: string | null | undefined): string | null {
  try {
    return origin ? new URL(origin).host : null
  } catch {
    return null
  }
}

/** /api/hub-deployment/verify/apps/:id/* on a Hub shared deployment, inside that app. */
export async function hubVerifyDeploymentRoutes(app: FastifyInstance): Promise<void> {
  if (tenantSource() !== 'hub') return
  const cfg = hubSharedConfig()
  if (!cfg || cfg.token.length < 32) return
  const bearer = deploymentLinkBearer(cfg.token)
  const authFails = failedAuthLimiter()
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (authFails.blocked(req.ip))
      return refuse(reply, 429, 'Too many attempts', DEPLOYMENT_REFUSED)
    if (!bearerMatches(req.headers.authorization, bearer)) {
      authFails.fail(req.ip)
      return refuse(reply, 401, 'Unauthorized', DEPLOYMENT_REFUSED)
    }
  })

  /** The app `id` names, or the refusal already sent. */
  const tenant = async (
    reply: FastifyReply,
    id: string
  ): Promise<{ t: TenantRecord } | { sent: FastifyReply }> => {
    const registry = getTenantRegistry()
    if (!registry)
      return {
        sent: refuse(reply, 503, 'The tenant list is not loaded yet', 'REGISTRY_NOT_READY')
      }
    const t = await tenantById(registry, id)
    if (!t)
      return { sent: refuse(reply, 404, 'This deployment does not serve that app', 'UNKNOWN_APP') }
    return { t }
  }

  app.post<{ Params: { id: string } }>('/verify/apps/:id/run', async (req, reply) => {
    const found = await tenant(reply, req.params.id)
    if ('sent' in found) return found.sent
    const { t } = found
    return withTenant(t, () => runReads(req, reply, hostOf(t.origin)), t.origin)
  })

  app.post<{ Params: { id: string } }>('/verify/apps/:id/queries', async (req, reply) => {
    const found = await tenant(reply, req.params.id)
    if ('sent' in found) return found.sent
    const { t } = found
    return withTenant(t, () => checkQueries(req, reply), t.origin)
  })

  app.get<{ Params: { id: string } }>('/verify/apps/:id/extensions', async (req, reply) => {
    const found = await tenant(reply, req.params.id)
    if ('sent' in found) return found.sent
    // One process serves every app here: what it loaded is the same for each of them.
    return reply.send(extensionInventory())
  })

  for (const [sub, end] of [
    ['browser-key', false],
    ['browser-key/end', true]
  ] as const)
    app.post<{ Params: { id: string } }>(`/verify/apps/:id/${sub}`, async (req, reply) => {
      const found = await tenant(reply, req.params.id)
      if ('sent' in found) return found.sent
      const { t } = found
      return withTenant(t, () => browserKey(req, reply, end, true), t.origin)
    })
}
