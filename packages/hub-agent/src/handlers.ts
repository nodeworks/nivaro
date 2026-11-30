/**
 * The agent's route handlers: the wire contract mapped onto the stack
 * operations. Every refusal is `{ error, code, fields? }` with a fixed
 * sentence; an Engine failure is 502 ENGINE_ERROR and never carries the
 * Engine's text. Log lines carry the operation, stack, status and code —
 * never a request body, a secret value or the token.
 *
 * PUT and restart both take the StackSpec (restart: ruling P4-16).
 *
 * Writes (PUT, restart, DELETE) run one at a time: two applies on the same
 * swarm would race on versions, and two stacks claiming one hostname at once
 * would both pass the hostname check.
 */
import type { AgentConfig } from './config.js'
import { type Engine, EngineError, EngineForbiddenError } from './engine.js'
import { StackError } from './errors.js'
import type { ExtensionDeps } from './extensions.js'
import { type HostDeps, HostRebootError, requestReboot } from './host.js'
import { type ImagesFs, MAX_HUB_IMAGES, parseHubImages, writeHubImages } from './hub-images.js'
import type { Log } from './log.js'
import { withPullAuth } from './pull-auth.js'
import { validateScaleRequest } from './scale.js'
import { applySelfUpdate, planSelfUpdate, validateSelfUpdate } from './self-update.js'
import type { HandlerResult, Handlers, OwnerQuery, WriteOptions } from './server.js'
import { OWNER_KEY_RE, validateStackSpec } from './spec.js'
import {
  applyStack,
  listStacks,
  type RemoveOwner,
  removeStack,
  restartStack,
  scaleStack,
  stackLeftovers,
  stackStatus
} from './stacks.js'
import { MAX_HUB_ZONES, parseHubZones, writeHubZones, type ZonesFs } from './zones.js'

export type HandlerDeps = {
  nodeId: string
  /** The swarm's cluster id: names the agent's claim on a stack folder (0.2.3). */
  clusterId?: string
  health: Handlers['health']
  log?: Log
  sleep?: (ms: number) => Promise<void>
  extension?: ExtensionDeps
  /** 0.2.7: where PUT /v1/self/zones writes (tests); default the real file system. */
  zonesFs?: ZonesFs
  /** 0.2.8: where PUT /v1/self/images writes (tests); default the real file system. */
  imagesFs?: ImagesFs
  /** 0.2.8: the host upkeep folder's file access, clock and boot id (tests). */
  host?: HostDeps
}

const EXPECT_RE = /^[a-f0-9]{64}$/

function refusal(status: number, code: string, error: string, fields?: unknown): HandlerResult {
  return { status, body: fields ? { error, code, fields } : { error, code } }
}

/** The owner a query names: exactly one of app / shared, and the environment; else null. */
function ownerOf(q: OwnerQuery): RemoveOwner | null {
  const key = (v: string | null) => typeof v === 'string' && OWNER_KEY_RE.test(v)
  const oneOwner = (q.app !== null) !== (q.shared !== null)
  if (!oneOwner || !(key(q.app) || key(q.shared)) || !key(q.environment)) return null
  return {
    ...(q.app !== null ? { app: q.app } : { shared: q.shared as string }),
    environment: q.environment as string
  }
}

export function makeHandlers(engine: Engine, cfg: AgentConfig, deps: HandlerDeps): Handlers {
  const log: Log = deps.log ?? (() => {})
  let queue: Promise<unknown> = Promise.resolve()
  const stackDeps = () => ({
    nodeId: deps.nodeId,
    clusterId: deps.clusterId,
    log,
    sleep: deps.sleep,
    extension: deps.extension
  })

  /** One write at a time. */
  /** Writes queued or running now (0.2.8: a reboot is refused while any is). */
  let writes = 0
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    writes++
    const run = queue.then(fn, fn)
    queue = run.catch(() => {})
    const done = () => {
      writes--
    }
    void run.then(done, done)
    return run
  }

  async function guarded(
    op: string,
    stack: string | null,
    fn: () => Promise<HandlerResult>
  ): Promise<HandlerResult> {
    try {
      return await fn()
    } catch (err) {
      const t = new Date().toISOString()
      if (err instanceof StackError) {
        log({ t, level: 'info', op, stack, status: err.status, code: err.code })
        return refusal(err.status, err.code, err.message, err.fields)
      }
      if (err instanceof EngineError) {
        log({ t, level: 'error', op, stack, status: 502, code: err.code })
        return refusal(502, 'ENGINE_ERROR', 'The Docker Engine could not be reached')
      }
      if (err instanceof EngineForbiddenError) {
        // The agent built a call its own guard refuses: a bug or tampered state. Nothing was sent.
        // The reason is a fixed label from the guard (for example 'bind mount source'), never a value.
        log({ t, level: 'error', op, stack, status: 500, code: err.code, reason: err.reason })
        return refusal(500, 'ENGINE_FORBIDDEN', 'The agent refused its own Engine call')
      }
      const errno = (err as NodeJS.ErrnoException | null)?.code
      log({
        t,
        level: 'error',
        op,
        stack,
        status: 500,
        code: 'INTERNAL',
        ...(typeof errno === 'string' && /^E[A-Z0-9]{1,30}$/.test(errno) ? { errno } : {})
      })
      return refusal(500, 'INTERNAL', 'Internal error')
    }
  }

  return {
    health: deps.health,

    listStacks: () =>
      guarded('list', null, async () => ({
        status: 200,
        body: { data: await listStacks(engine) }
      })),

    getStack: (name, q) =>
      guarded('status', name, async () => {
        if (q.expect !== null && !EXPECT_RE.test(q.expect)) {
          return refusal(400, 'EXPECT_INVALID', 'expect must be a spec hash')
        }
        return { status: 200, body: await stackStatus(engine, name, q.expect) }
      }),

    putStack: (name, body, opts?: WriteOptions) =>
      guarded('apply', name, async () => {
        const v = validateStackSpec(body, cfg)
        if (!v.ok) return refusal(400, 'SPEC_INVALID', 'The stack spec is not valid', v.fields)
        // 0.2.8: the request's own pull credentials reach every pull and service write it makes.
        const r = await withPullAuth(opts?.pullAuth, () =>
          serial(() => applyStack(engine, cfg, name, v.spec, stackDeps()))
        )
        log({
          t: new Date().toISOString(),
          level: 'info',
          op: 'apply',
          stack: name,
          changed: r.changed.length,
          unchanged: r.unchanged.length,
          // 0.2.5: what happened to the stack's certificate file (a fixed word, never its text).
          ...(r.edge_tls ? { edge_tls: r.edge_tls } : {})
        })
        return { status: 202, body: r }
      }),

    restartStack: (name, body, opts?: WriteOptions) =>
      guarded('restart', name, async () => {
        // Ruling P4-16: the restart carries the StackSpec; bodies are rendered fresh from it.
        const v = validateStackSpec(body, cfg)
        if (!v.ok) return refusal(400, 'SPEC_INVALID', 'The stack spec is not valid', v.fields)
        const r = await withPullAuth(opts?.pullAuth, () =>
          serial(() => restartStack(engine, cfg, name, v.spec, stackDeps()))
        )
        return { status: 202, body: r }
      }),

    scaleStack: (name, body, opts?: WriteOptions) =>
      guarded('scale', name, async () => {
        // 0.2.4: the spec the stack runs + the roles to change; scale.ts builds the next spec.
        const v = validateScaleRequest(body, cfg)
        if (!v.ok)
          return refusal(
            v.status,
            v.code,
            v.code === 'SPEC_INVALID'
              ? 'The stack spec is not valid'
              : 'The scale request is not valid',
            v.fields
          )
        const r = await withPullAuth(opts?.pullAuth, () =>
          serial(() => scaleStack(engine, cfg, name, v.request.spec, v.next, stackDeps()))
        )
        log({
          t: new Date().toISOString(),
          level: 'info',
          op: 'scale',
          stack: name,
          changed: r.changed.length,
          unchanged: r.unchanged.length,
          already: r.already
        })
        return { status: r.already ? 200 : 202, body: r }
      }),

    leftovers: (name, q) =>
      guarded('leftovers', name, async () => {
        const owner = ownerOf(q)
        if (!owner) {
          return refusal(
            400,
            'OWNER_REQUIRED',
            'Name the stack owner (app or shared) and environment to list its leftovers'
          )
        }
        return { status: 200, body: await stackLeftovers(engine, cfg, name, owner) }
      }),

    selfUpdate: (body) =>
      guarded('self-update', null, async () => {
        // 0.2.6: Traefik is updated before the answer (a failure is answered); the agent's own
        // update is posted after it (it restarts this process). Both after the stack writes.
        const req = validateSelfUpdate(cfg, body)
        const updating = await serial(async () => {
          const plan = await planSelfUpdate(engine, cfg, req)
          if (plan.includes('traefik'))
            await applySelfUpdate(engine, cfg, 'traefik', req.traefik as string)
          return plan
        })
        const t = () => new Date().toISOString()
        log({ t: t(), level: 'info', op: 'self-update', stack: null, updating })
        const agentImage = req.agent
        if (!updating.includes('agent') || agentImage === undefined)
          return { status: 202, body: { updating } }
        return {
          status: 202,
          body: { updating },
          after: () =>
            serial(() => applySelfUpdate(engine, cfg, 'agent', agentImage)).catch((err) => {
              // Nobody is waiting for this answer: the Hub sees the version health reports.
              const code = err instanceof StackError ? err.code : 'ENGINE_ERROR'
              log({ t: t(), level: 'error', op: 'self-update', stack: null, target: 'agent', code })
            })
        }
      }),

    setZones: (body) =>
      guarded('zones', null, async () => {
        // 0.2.7: the Hub's zones for a box it built (zones.ts); one write at a time, like the
        // stack writes, so an apply never reads a half-changed list.
        const raw =
          body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null
        const zones =
          raw && Object.keys(raw).length === 1 && Object.hasOwn(raw, 'zones')
            ? parseHubZones(raw.zones)
            : null
        if (!zones || !cfg.hubZonesFile)
          return refusal(
            400,
            'ZONES_INVALID',
            `Name zones: a list of at most ${MAX_HUB_ZONES} DNS names`
          )
        const file = cfg.hubZonesFile
        await serial(async () => {
          writeHubZones(file, zones, deps.zonesFs)
          cfg.hubZones = zones
        })
        log({
          t: new Date().toISOString(),
          level: 'info',
          op: 'zones',
          stack: null,
          zones: zones.length
        })
        return { status: 200, body: { zones } }
      }),

    setImages: (body) =>
      guarded('images', null, async () => {
        // 0.2.8: the Hub's image list for a box it built (hub-images.ts); one write at a time,
        // like the stack writes, so an apply never reads a half-changed list.
        const raw =
          body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null
        const images =
          raw && Object.keys(raw).length === 1 && Object.hasOwn(raw, 'images')
            ? parseHubImages(raw.images)
            : null
        if (!images || !cfg.hubImagesFile)
          return refusal(
            400,
            'IMAGES_INVALID',
            `Name images: at most ${MAX_HUB_IMAGES} repositories or registry prefixes ending in /`
          )
        const file = cfg.hubImagesFile
        await serial(async () => {
          writeHubImages(file, images, deps.imagesFs)
          cfg.hubImages = images
        })
        log({
          t: new Date().toISOString(),
          level: 'info',
          op: 'images',
          stack: null,
          images: images.length
        })
        return { status: 200, body: { images } }
      }),

    rebootHost: (body) =>
      guarded('reboot', null, async () => {
        // 0.2.8: one request file for the host's reboot unit (host.ts). Answered at once, never
        // queued: while any stack write is queued or running it is refused (409 AGENT_BUSY), so
        // a request can never be written minutes after the Hub stopped waiting for it.
        const dir = cfg.hostDir
        if (!dir) return refusal(404, 'NOT_FOUND', 'Not found')
        if (writes > 0)
          return refusal(
            409,
            'AGENT_BUSY',
            'A stack change is running on this machine; ask again once it has finished'
          )
        try {
          const r = requestReboot(dir, body, deps.host)
          log({ t: new Date().toISOString(), level: 'info', op: 'reboot', stack: null })
          return { status: 202, body: r }
        } catch (err) {
          if (err instanceof HostRebootError) return refusal(err.status, err.code, err.message)
          throw err
        }
      }),

    deleteStack: (name, q) =>
      guarded('remove', name, async () => {
        if (q.confirm !== name) {
          return refusal(400, 'CONFIRM_REQUIRED', 'Repeat the stack name in confirm to remove it')
        }
        // The owner the caller believes the stack has: exactly one of app / shared, and the
        // environment. removeStack refuses STACK_OWNER_MISMATCH unless the labels say the same.
        const owner = ownerOf(q)
        if (!owner) {
          return refusal(
            400,
            'OWNER_REQUIRED',
            'Name the stack owner (app or shared) and environment to remove it'
          )
        }
        const r = await serial(() =>
          removeStack(
            engine,
            cfg,
            name,
            { removeVolumes: q.removeVolumes, owner },
            { sleep: deps.sleep, log }
          )
        )
        return { status: 200, body: r }
      })
  }
}
