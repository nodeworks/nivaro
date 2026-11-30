import type { FastifyInstance, FastifyReply } from 'fastify'
import { bumpConfigEpoch } from '../db/config-epoch.js'
import { withTenant } from '../db/tenant-context.js'
import { failedAuthLimiter } from '../lib/auth-fail-limiter.js'
import { hubSharedConfig, isMultiTenant, tenantSource } from '../services/deployment-mode.js'
import { hubLinkToken } from '../services/hub/mode.js'
import { bearerMatches } from '../services/render-peer.js'
import { deploymentLinkBearer } from '../services/tenancy/hub-contract.js'
import { getTenantRegistry } from '../services/tenancy/registry.js'
import type { TenantRecord, TenantRegistry } from '../services/tenancy/types.js'

/**
 * Hub runbook action "clear the app's caches", app side (Hub program 2, idea #18). The one thing
 * reachable here: move this app's configuration number (bumpConfigEpoch) — every process of the
 * app drops its cached configuration (collections, fields, relations, layouts, permissions) and
 * reads it again, exactly as after a configuration change. No record, setting or file is read or
 * written; nothing is answered beyond the new number.
 *
 * Dedicated app (under /api/hub-link, mounted only where HUB_TOKEN ≥ 32 characters is set and
 * never on a deployment that serves many apps):
 *   POST /api/hub-link/caches/clear                  → {cleared: true, epoch}
 *
 * Hub shared deployment (under /api/hub-deployment, only where the tenant list comes from the
 * Hub; bearer = deploymentLinkBearer(HUB_DEPLOYMENT_TOKEN)), inside that app:
 *   POST /api/hub-deployment/apps/:id/caches/clear
 *
 * Both: EVERY request this plugin serves needs `Authorization: Bearer …` (plugin-scoped
 * onRequest hook), compared timing-safe, 401 / 429 after 20 failures a minute from one address,
 * `Cache-Control: no-store`.
 */

const REFUSED = 'HUB_LINK_REFUSED'
const DEPLOYMENT_REFUSED = 'DEPLOYMENT_LINK_REFUSED'

function refuse(reply: FastifyReply, status: number, message: string, code: string) {
  return reply.code(status).send({ statusCode: status, error: message, message, code })
}

async function clear(reply: FastifyReply) {
  try {
    const epoch = await bumpConfigEpoch()
    return reply.send({ cleared: true, epoch })
  } catch {
    return refuse(reply, 503, 'The caches could not be cleared', 'CACHE_CLEAR_FAILED')
  }
}

/** POST /api/hub-link/caches/clear on a dedicated app (HUB_TOKEN). */
export async function hubLinkCacheRoutes(app: FastifyInstance): Promise<void> {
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
  app.post('/caches/clear', async (_req, reply) => clear(reply))
}

async function tenantById(registry: TenantRegistry, id: string): Promise<TenantRecord | null> {
  if (registry.byId) return registry.byId(id)
  const all = registry.listAll ? await registry.listAll() : await registry.listActive()
  return all.find((t) => t.id === id) ?? null
}

/** POST /api/hub-deployment/apps/:id/caches/clear on a Hub shared deployment. */
export async function hubDeploymentCacheRoutes(app: FastifyInstance): Promise<void> {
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
  app.post<{ Params: { id: string } }>('/apps/:id/caches/clear', async (req, reply) => {
    const registry = getTenantRegistry()
    if (!registry)
      return refuse(reply, 503, 'The tenant list is not loaded yet', 'REGISTRY_NOT_READY')
    const t = await tenantById(registry, req.params.id)
    if (!t) return refuse(reply, 404, 'This deployment does not serve that app', 'UNKNOWN_APP')
    return withTenant(t, () => clear(reply), t.origin)
  })
}
