import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { idParam } from '../services/hub/apps.js'
import { AgentError, agentHealth, describeAgentError } from '../services/hub/docker/agent-client.js'
import { dockerTargetOf } from '../services/hub/docker/stack-guards.js'
import {
  publicStackSettings,
  readStackSettings,
  setStackImageRepository
} from '../services/hub/docker/stack-settings.js'
import { getDriver } from '../services/hub/drivers.js'
import { isRepositoryEntry, registryRefusal } from '../services/hub/registries/allow.js'
import { checkRegistry } from '../services/hub/registries/digest.js'
import {
  credentialOf,
  PullAuthError,
  syncAgentImages
} from '../services/hub/registries/pull-auth.js'
import {
  createRegistry,
  deleteRegistry,
  listRegistries,
  noteRegistryCheck,
  publicRegistry,
  REGISTRIES,
  RegistryError,
  readRegistry,
  updateRegistry
} from '../services/hub/registries/store.js'
import { hubImage } from '../services/hub/registry.js'

/**
 * Private registry images (#15, Hub agent 0.2.8; HUB=on only, mounted by hubRoutes under
 * /api/hub, admin only):
 *
 *   GET    /drivers/:id/registries               the Docker driver's registries (secrets as
 *                                                `secret_set` only, never a value)
 *   POST   /drivers/:id/registries               {registry, kind basic|ecr|none, username?,
 *                                                secret?, repositories[], connection_id?}
 *   PATCH  /drivers/:id/registries/:rid          same fields; an empty secret keeps the stored one
 *   DELETE /drivers/:id/registries/:rid
 *   POST   /drivers/:id/registries/:rid/check    signs in to the registry now → ok | refused |
 *                                                unreachable | bad_answer (ECR: a fresh token)
 *   PUT    /environments/:envId/stack/image      {image_repository: string | null}: the repository
 *                                                the environment's stack runs instead of the Hub
 *                                                image; must be on the driver's list
 *                                                (IMAGE_NOT_IN_REGISTRY_LIST). Nothing is deployed.
 *
 * Every change to a driver's list is sent at once to a box the Hub built (agent 0.2.8 PUT
 * /v1/self/images, best effort: the next apply sends it again); the answer says `agent_synced`.
 */
export function hubRegistryRoutes(app: FastifyInstance) {
  app.get('/drivers/:id/registries', { preHandler: requireAdmin }, async (req, reply) => {
    const driver = await dockerDriverOf(req)
    if (!driver) return notFound(reply)
    return { data: (await listRegistries(driver.id)).map(publicRegistry) }
  })

  app.post('/drivers/:id/registries', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const driver = await dockerDriverOf(req)
      if (!driver) return notFound(reply)
      const row = await createRegistry(driver.id, body(req), userId(req) || null)
      await audit(req, 'hub-registry-create', row.id, {
        driver_id: driver.id,
        registry: row.registry,
        kind: row.kind,
        repositories: row.repositories
      })
      return reply
        .code(201)
        .send({ data: { ...publicRegistry(row), agent_synced: await syncDriver(driver.id) } })
    })
  )

  app.patch('/drivers/:id/registries/:rid', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const driver = await dockerDriverOf(req)
      const rid = idParam((req.params as { rid?: string }).rid)
      const before = rid === null ? null : await readRegistry(rid)
      if (!driver || !before || before.driver_id !== driver.id) return notFound(reply)
      const b = body(req)
      const row = await updateRegistry(before.id, b)
      await audit(req, 'hub-registry-update', row.id, {
        driver_id: driver.id,
        registry: row.registry,
        kind: row.kind,
        repositories: row.repositories,
        secret_changed: typeof b.secret === 'string' && b.secret !== ''
      })
      return { data: { ...publicRegistry(row), agent_synced: await syncDriver(driver.id) } }
    })
  )

  app.delete('/drivers/:id/registries/:rid', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const driver = await dockerDriverOf(req)
      const rid = idParam((req.params as { rid?: string }).rid)
      const before = rid === null ? null : await readRegistry(rid)
      if (!driver || !before || before.driver_id !== driver.id) return notFound(reply)
      await deleteRegistry(before.id)
      await audit(req, 'hub-registry-delete', before.id, {
        driver_id: driver.id,
        registry: before.registry
      })
      return { data: { deleted: true, agent_synced: await syncDriver(driver.id) } }
    })
  )

  app.post('/drivers/:id/registries/:rid/check', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const driver = await dockerDriverOf(req)
      const rid = idParam((req.params as { rid?: string }).rid)
      const row = rid === null ? null : await readRegistry(rid)
      if (!driver || !row || row.driver_id !== driver.id) return notFound(reply)
      let result: string
      try {
        result = await checkRegistry(row.registry, await credentialOf(row))
      } catch (err) {
        if (!(err instanceof PullAuthError)) throw err
        result = 'refused'
      }
      await noteRegistryCheck(row.id, result)
      return { data: { result } }
    })
  )

  app.put('/environments/:envId/stack/image', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const envId = idParam((req.params as { envId?: string }).envId)
      if (envId === null) return notFound(reply)
      const target = await dockerTargetOf(envId)
      if (!target)
        return fail(
          reply,
          409,
          'NOT_DOCKER',
          'This environment does not run its own stack on a Docker driver.'
        )
      const raw = body(req).image_repository
      const repo =
        raw === null || raw === '' ? null : typeof raw === 'string' ? raw.trim().toLowerCase() : 0
      if (repo === 0 || (repo !== null && (repo.endsWith('/') || !isRepositoryEntry(repo))))
        return fail(
          reply,
          400,
          'BAD_REPOSITORY',
          'Name one image repository, such as registry.example.com/group/app (no tag, no digest).'
        )
      const stored = repo === hubImage() ? null : repo
      if (stored) {
        const refused = registryRefusal(await listRegistries(target.driver.id), stored, hubImage())
        if (refused) return fail(reply, 409, refused.code, refused.message)
      }
      if (!(await readStackSettings(envId)))
        return fail(
          reply,
          409,
          'STACK_SETTINGS_MISSING',
          'Save the stack settings once before choosing its image.'
        )
      await setStackImageRepository(envId, stored)
      await audit(
        req,
        'hub-stack-image',
        envId,
        { image_repository: stored },
        'nivaro_hub_environments'
      )
      return { data: publicStackSettings(await readStackSettings(envId)) }
    })
  )
}

// ── helpers ──

type Body = Record<string, unknown>

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ error, code })
}

const notFound = (reply: FastifyReply) => fail(reply, 404, 'NOT_FOUND', 'Not found')
const userId = (req: FastifyRequest) => String(req.user?.id ?? '')

function body(req: FastifyRequest): Body {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {}
}

async function dockerDriverOf(req: FastifyRequest) {
  const id = idParam((req.params as { id?: string }).id)
  const driver = id === null ? null : await getDriver(id)
  return driver?.kind === 'docker' ? driver : null
}

async function guarded(reply: FastifyReply, run: () => Promise<unknown>) {
  try {
    return await run()
  } catch (err) {
    if (err instanceof RegistryError) return fail(reply, err.status, err.code, err.message)
    if (err instanceof AgentError)
      return fail(reply, 502, err.code, describeAgentError(err, { location: true }))
    const code = (err as { code?: unknown } | null)?.code
    if (typeof code === 'string' && code.startsWith('HUB_SECRET'))
      return fail(reply, 503, code, 'The Hub cannot seal or open the secret (ENCRYPTION_KEY).')
    reply.log.error({ err: (err as Error | null)?.name ?? typeof err }, 'hub registry route failed')
    return fail(reply, 500, 'HUB_ERROR', 'The Hub could not do that; see the server log.')
  }
}

async function audit(
  req: FastifyRequest,
  action: string,
  id: number,
  extra: Body,
  collection = REGISTRIES
) {
  await logActivity({
    action,
    user: userId(req),
    collection,
    item: String(id),
    req,
    comment: JSON.stringify(extra)
  }).catch(() => null)
}

/**
 * Sends the driver's list to a box the Hub built (agent 0.2.8); null = not such an agent (or it
 * did not answer: the next apply sends it). Never throws.
 */
async function syncDriver(driverId: number): Promise<boolean | null> {
  try {
    const driver = await getDriver(driverId)
    if (driver?.kind !== 'docker') return null
    const health = await agentHealth(driver)
    if (!Array.isArray(health.hub_images)) return null
    await syncAgentImages(driver, health)
    return true
  } catch {
    return null
  }
}
