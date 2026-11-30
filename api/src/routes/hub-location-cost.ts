import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { idParam } from '../services/hub/apps.js'
import {
  planReplaceMachine,
  startReplaceMachine
} from '../services/hub/location/machine-replace.js'
import { MachineRunError } from '../services/hub/location/machine-run.js'
import { planResize, startResize } from '../services/hub/location/resize.js'
import {
  allRightsizing,
  dismissSuggestion,
  locationRightsizing,
  RightsizeError,
  restoreSuggestion
} from '../services/hub/location/rightsize.js'
import { planIsSpot } from '../services/hub/location/spot.js'
import { listSpotRows, readSpotRow } from '../services/hub/location/spot-watch.js'
import {
  LOCATION_BUILDS,
  listLocationBuilds,
  readLocationBuild
} from '../services/hub/location/store.js'
import type { LocationBuildRow } from '../services/hub/location/types.js'
import { ProviderError } from '../services/hub/providers/types.js'

/**
 * Cheaper location machines (Hub program 2, loccost; HUB=on only, mounted by hubRoutes under
 * /api/hub, admin only):
 *
 *   GET  /locations/cost                      every location: spot or not, spot state (degraded),
 *                                             production on spot, right-size suggestions + saving
 *   GET  /locations/:id/cost                  one location: spot state, right-sizing (evidence,
 *                                             suggestions, dismissed), its last resize / new machine
 *   POST /locations/:id/rightsizing/dismiss   {target_kind, target_id, suggestion, days?, note?}
 *   POST /locations/:id/rightsizing/restore   {target_kind, target_id, suggestion}
 *   POST /locations/:id/resize/plan           {target: machine | database, to_type} → the plan
 *   POST /locations/:id/resize                {target, to_type, plan_hash} → 202 {id}; only inside
 *                                             the window, never during a freeze or an incident
 *   POST /locations/:id/machine/plan          {instance_type?, market?: spot | on_demand} → plan
 *   POST /locations/:id/machine               {instance_type?, market?, plan_hash, confirm = the
 *                                             location key} → 202 {id} (Retry machine)
 *
 * Every refusal is a code and the service's own sentence; sealed values never leave the server.
 */
export function hubLocationCostRoutes(app: FastifyInstance) {
  app.get('/locations/cost', { preHandler: requireAdmin }, async (_req, reply) =>
    guarded(reply, async () => {
      const builds = (await listLocationBuilds()).filter(
        (b) => b.kind === 'build' && b.status !== 'removed'
      )
      const spot = new Map((await listSpotRows()).map((r) => [r.build_id, r]))
      const sizing = new Map((await allRightsizing()).map((r) => [r.build_id, r]))
      return {
        data: builds.map((b) => {
          const s = spot.get(b.id)
          const r = sizing.get(b.id)
          const suggestions = (r?.targets ?? []).flatMap((t) => t.suggestions)
          return {
            build_id: b.id,
            key: b.key,
            name: nameOf(b),
            spot: planIsSpot(b.plan),
            spot_state: s?.state ?? null,
            production_on_spot: s?.production_on_spot ?? false,
            suggestions: suggestions.length,
            saving_monthly_cents: suggestions.reduce(
              (n, x) => n + Math.max(0, x.saving_monthly_cents ?? 0),
              0
            )
          }
        })
      }
    })
  )

  app.get('/locations/:id/cost', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      const runs = (await listLocationBuilds()).filter(
        (r) =>
          build.driver_id != null &&
          r.driver_id === build.driver_id &&
          (r.kind === 'resize' || r.kind === 'machine_replace')
      )
      const latest = (kind: string) => {
        const r = runs.find((x) => x.kind === kind)
        return r ? runOut(r) : null
      }
      return {
        data: {
          build_id: build.id,
          spot: planIsSpot(build.plan),
          spot_state: await readSpotRow(build.id),
          rightsizing: await locationRightsizing(build.id),
          last_resize: latest('resize'),
          last_machine: latest('machine_replace')
        }
      }
    })
  )

  app.post('/locations/:id/rightsizing/dismiss', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      const b = body(req)
      if (!ownTarget(build, b)) return notFound(reply)
      const row = await dismissSuggestion({
        target_kind: b.target_kind,
        target_id: b.target_id,
        suggestion: b.suggestion,
        days: b.days,
        note: b.note,
        by: userId(req) || null
      })
      await audit(req, 'hub-rightsize-dismiss', build.id, {
        target_kind: row.target_kind,
        target_id: row.target_id,
        suggestion: row.suggestion,
        until: row.until?.toISOString() ?? null
      })
      return { data: { ...row, until: row.until?.toISOString() ?? null } }
    })
  )

  app.post('/locations/:id/rightsizing/restore', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      const b = body(req)
      if (!ownTarget(build, b)) return notFound(reply)
      const restored = await restoreSuggestion({
        target_kind: b.target_kind,
        target_id: b.target_id,
        suggestion: b.suggestion
      })
      await audit(req, 'hub-rightsize-restore', build.id, { suggestion: b.suggestion })
      return { data: { restored } }
    })
  )

  app.post('/locations/:id/resize/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const id = idOf(req)
      if (id === null) return notFound(reply)
      return { data: await planResize(id, body(req)) }
    })
  )

  app.post('/locations/:id/resize', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const id = idOf(req)
      if (id === null) return notFound(reply)
      const b = body(req)
      const hash = typeof b.plan_hash === 'string' ? b.plan_hash : ''
      const started = await startResize(id, b, hash, userId(req) || null)
      void started.done.catch((err) =>
        req.log.warn({ err: (err as Error | null)?.name ?? 'Error' }, 'hub location resize run')
      )
      return reply.code(202).send({ data: { id: started.id } })
    })
  )

  app.post('/locations/:id/machine/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const id = idOf(req)
      if (id === null) return notFound(reply)
      return { data: await planReplaceMachine(id, body(req)) }
    })
  )

  app.post('/locations/:id/machine', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const id = idOf(req)
      if (id === null) return notFound(reply)
      const b = body(req)
      const hash = typeof b.plan_hash === 'string' ? b.plan_hash : ''
      const started = await startReplaceMachine(id, b, hash, b.confirm, userId(req) || null)
      void started.done.catch((err) =>
        req.log.warn({ err: (err as Error | null)?.name ?? 'Error' }, 'hub location machine run')
      )
      return reply.code(202).send({ data: { id: started.id } })
    })
  )
}

// ── helpers ──

type Body = Record<string, unknown>

const body = (req: FastifyRequest): Body =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Body) : {}

const userId = (req: FastifyRequest) => String(req.user?.id ?? '')
const idOf = (req: FastifyRequest) => idParam((req.params as { id?: string }).id)

const nameOf = (b: LocationBuildRow) =>
  String((b.plan as { input?: { name?: unknown } } | null)?.input?.name ?? b.key)

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ error, code })
}

const notFound = (reply: FastifyReply) => fail(reply, 404, 'NOT_FOUND', 'Not found')

async function buildOf(req: FastifyRequest): Promise<LocationBuildRow | null> {
  const id = idOf(req)
  if (id === null) return null
  const b = await readLocationBuild(id)
  return b && b.kind === 'build' ? b : null
}

/** The suggestion's target is this location's own machine or shared RDS. */
function ownTarget(build: LocationBuildRow, b: Body): boolean {
  const id = Number(b.target_id)
  const want =
    b.target_kind === 'machine'
      ? build.made.resources.instance
      : b.target_kind === 'database'
        ? build.made.resources.rds_instance
        : undefined
  return Number.isInteger(id) && want != null && Number(want) === id
}

/** A resize / machine replacement row as answered: no sealed value, no plan internals. */
function runOut(r: LocationBuildRow) {
  const plan = (r.plan ?? {}) as Record<string, unknown>
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    steps: r.steps,
    error_code: r.error_code,
    error_text: r.error_text,
    from:
      plan.from_type ??
      (plan.from as { instance_type?: string } | undefined)?.instance_type ??
      null,
    to: plan.to_type ?? (plan.to as { instance_type?: string } | undefined)?.instance_type ?? null,
    target: plan.target ?? 'machine',
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.updated_at
  }
}

async function audit(req: FastifyRequest, action: string, id: number, extra: Body) {
  await logActivity({
    action,
    user: userId(req),
    collection: LOCATION_BUILDS,
    item: String(id),
    req,
    comment: JSON.stringify(extra)
  }).catch(() => null)
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/

async function guarded(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof MachineRunError) return fail(reply, err.status, err.code, err.message)
    if (err instanceof RightsizeError) return fail(reply, err.status, err.code, err.message)
    if (err instanceof ProviderError)
      return fail(
        reply,
        502,
        CODE.test(err.code) ? err.code : 'PROVIDER_ERROR',
        'AWS refused or did not answer; check the connection and try again.'
      )
    reply.log.error({ err: (err as Error | null)?.name ?? 'Error' }, 'hub location cost route')
    return fail(reply, 500, 'HUB_ERROR', 'The Hub could not do that.')
  }
}
