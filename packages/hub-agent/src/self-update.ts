/**
 * Self-update (0.2.6): the Hub keeps a machine it built current without SSH by asking the agent
 * to move its own swarm service, and Traefik's, to new images. Only with HUB_AGENT_SELF_UPDATE=1;
 * only `<repo>@sha256:<64 hex>` images whose repo is in HUB_AGENT_SELF_IMAGES, so a stolen token
 * cannot install an arbitrary image.
 *
 * The new image must also stay in the repo the service runs now: one allow-list serves both
 * services, and this keeps the agent's image off Traefik's service and the other way round.
 *
 * Each update keeps the live service spec and changes only the image and the UpdateConfig:
 * `FailureAction: rollback`, `MaxFailureRatio: 0` and a 60 s monitor, so a new task that does not
 * stay up (the image's healthcheck fails, the process exits) is rolled back by swarm. A private
 * registry gets the same X-Registry-Auth a stack's update sends (HUB_AGENT_REGISTRY_AUTH_FILE). Traefik goes first; the agent
 * goes last and only after its answer has been sent, since that update restarts this process.
 *
 * A service is found by its exact name in the service list and then addressed by its full id:
 * the Engine's name filter matches a name's start, and an unknown name falls back to an id prefix.
 */
import type { AgentConfig } from './config.js'
import {
  type Engine,
  SELF_UPDATE_MONITOR_NS,
  SELF_UPDATE_PATH_RE,
  selfImageAllowed
} from './engine.js'
import { engineFailed, StackError } from './errors.js'
import { registryAuthHeader } from './extensions.js'
import { imageRepo, parsePinned } from './image-ref.js'

export type SelfTarget = 'agent' | 'traefik'
export type SelfUpdateRequest = Partial<Record<SelfTarget, string>>

export { SELF_UPDATE_MONITOR_NS }

/** Health's read of Traefik's service: a slow Engine must not hold the health answer. */
export const HEALTH_READ_TIMEOUT_MS = 3_000

const BODY_KEYS: Record<string, SelfTarget> = { agent_image: 'agent', traefik_image: 'traefik' }

type LiveService = {
  ID: string
  Version: { Index: number }
  Spec: Record<string, any>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Body checks, in the order the codes are documented. Throws StackError 400. The repo of the image
 * a service runs now is checked where the services are read (sameRepo), before any write.
 */
export function validateSelfUpdate(cfg: AgentConfig, body: unknown): SelfUpdateRequest {
  const invalid = () =>
    new StackError(400, 'SELF_UPDATE_INVALID', 'Name agent_image and/or traefik_image only')
  if (!isPlainObject(body)) throw invalid()
  const keys = Object.keys(body)
  if (keys.length === 0 || keys.some((k) => !Object.hasOwn(BODY_KEYS, k))) throw invalid()
  const out: SelfUpdateRequest = {}
  for (const key of keys) {
    const image = body[key]
    if (typeof image !== 'string') throw invalid()
    const pinned = parsePinned(image)
    if (!pinned || pinned.tag !== null || pinned.canonical !== image)
      throw new StackError(400, 'IMAGE_NOT_PINNED', 'The image must be <repo>@sha256:<digest>')
    if (!selfImageAllowed(cfg, image))
      throw new StackError(400, 'IMAGE_NOT_ALLOWED', 'The image is not in HUB_AGENT_SELF_IMAGES')
    out[BODY_KEYS[key]] = image
  }
  if (out.traefik !== undefined && cfg.traefikService === null)
    throw new StackError(400, 'TRAEFIK_NOT_CONFIGURED', 'HUB_AGENT_TRAEFIK_SERVICE is not set')
  return out
}

/** The service named exactly `name`, or null. Never a prefix or id-prefix match. */
export async function findService(
  engine: Engine,
  name: string,
  timeoutMs?: number
): Promise<LiveService | null> {
  const r = await engine.call<unknown>('GET', '/services', {
    query: { filters: JSON.stringify({ name: [name] }) },
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  })
  if (r.status !== 200 || !Array.isArray(r.body)) throw engineFailed()
  const hits = r.body.filter(
    (s): s is LiveService =>
      isPlainObject(s) &&
      isPlainObject(s.Spec) &&
      s.Spec.Name === name &&
      typeof s.ID === 'string' &&
      isPlainObject(s.Version) &&
      typeof s.Version.Index === 'number'
  )
  if (hits.length !== 1) return null
  // The id is what the update path carries; one that is not a full swarm id is not used.
  if (!SELF_UPDATE_PATH_RE.test(`/services/${hits[0].ID}/update`)) throw engineFailed()
  return hits[0]
}

function imageOf(svc: LiveService): string | null {
  const image = svc.Spec.TaskTemplate?.ContainerSpec?.Image
  return typeof image === 'string' ? image : null
}

/**
 * Health: the image Traefik's service spec names (the one last asked for, not proof it runs), or
 * null (not configured, not found, unreadable, or no answer within HEALTH_READ_TIMEOUT_MS).
 */
export async function serviceImage(engine: Engine, name: string | null): Promise<string | null> {
  if (name === null) return null
  try {
    const svc = await findService(engine, name, HEALTH_READ_TIMEOUT_MS)
    return svc ? imageOf(svc) : null
  } catch {
    return null
  }
}

/** The live spec with only the image and UpdateConfig changed. */
export function selfUpdateSpec(spec: Record<string, any>, image: string): Record<string, any> {
  const next = structuredClone(spec)
  next.TaskTemplate.ContainerSpec.Image = image
  next.UpdateConfig = {
    ...(isPlainObject(spec.UpdateConfig) ? spec.UpdateConfig : {}),
    FailureAction: 'rollback',
    MaxFailureRatio: 0,
    Monitor: SELF_UPDATE_MONITOR_NS
  }
  return next
}

function serviceFor(cfg: AgentConfig, target: SelfTarget): string {
  const name = target === 'agent' ? cfg.selfService : cfg.traefikService
  if (name === null) throw new Error('self-update: service not configured')
  return name
}

/** The service, checked that `image` stays in the repo it runs now (IMAGE_NOT_ALLOWED). */
async function found(
  engine: Engine,
  cfg: AgentConfig,
  target: SelfTarget,
  image: string
): Promise<LiveService> {
  const svc = await findService(engine, serviceFor(cfg, target))
  const live = svc ? imageOf(svc) : null
  if (!svc || live === null)
    throw new StackError(409, 'SELF_SERVICE_NOT_FOUND', 'The service to update was not found')
  const liveRepo = imageRepo(live)
  if (liveRepo === null || liveRepo !== parsePinned(image)?.repo)
    throw new StackError(
      400,
      'IMAGE_NOT_ALLOWED',
      'The image must be from the repository the service runs now'
    )
  return svc
}

/**
 * Which of the asked updates change anything (Traefik first, the agent last). Both services are
 * read before anything is written, so a missing one refuses the whole request.
 */
export async function planSelfUpdate(
  engine: Engine,
  cfg: AgentConfig,
  req: SelfUpdateRequest
): Promise<SelfTarget[]> {
  const out: SelfTarget[] = []
  for (const target of ['traefik', 'agent'] as const) {
    const image = req[target]
    if (image === undefined) continue
    const svc = await found(engine, cfg, target, image)
    // Compared by repo and digest: the boot script names `<repo>:<tag>@sha256:…` and the Hub sends
    // the canonical `<repo>@sha256:…` of the same image, which must not restart the service.
    if (parsePinned(imageOf(svc))?.canonical !== image) out.push(target)
  }
  return out
}

/** Reads the service fresh and posts its update at the version it was read at. */
export async function applySelfUpdate(
  engine: Engine,
  cfg: AgentConfig,
  target: SelfTarget,
  image: string
): Promise<void> {
  const svc = await found(engine, cfg, target, image)
  const repo = parsePinned(image)?.repo
  const auth = repo ? registryAuthHeader(cfg, repo) : undefined
  const r = await engine.call('POST', `/services/${svc.ID}/update`, {
    body: selfUpdateSpec(svc.Spec, image),
    query: { version: svc.Version.Index },
    ...(auth ? { headers: { 'X-Registry-Auth': auth } } : {})
  })
  if (r.status < 200 || r.status >= 300) throw engineFailed()
}
