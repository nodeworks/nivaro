import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { selectInChunks } from '../services/db-batch.js'
import { idParam } from '../services/hub/apps.js'
import { AgentError, describeAgentError } from '../services/hub/docker/agent-client.js'
import {
  AgentUpdateError,
  clearSuspension,
  planAgentUpdate,
  runAgentUpdate
} from '../services/hub/location/agent-update.js'
import { detectHubAddress } from '../services/hub/location/hub-address.js'
import {
  type LocationInput,
  type LocationPlan,
  LocationPlanError,
  planLocation
} from '../services/hub/location/plan.js'
import { defaultLocationPlanDeps } from '../services/hub/location/plan-deps.js'
import {
  LocationRemovalError,
  planLocationRemoval,
  startLocationRemoval
} from '../services/hub/location/remove.js'
import {
  LocationRunError,
  resumeLocationBuild,
  startLocationBuild
} from '../services/hub/location/run.js'
import {
  LOCATION_BUILDS,
  listLocationBuilds,
  readLocationBuild
} from '../services/hub/location/store.js'
import type { LocationBuildRow, LocationMade } from '../services/hub/location/types.js'
import { planHubAddressUpdate, settleAddressUpdate } from '../services/hub/location/watch.js'
import {
  type HubActor,
  ResourceChangeError,
  startResourceChange
} from '../services/hub/providers/engine/contract.js'
import {
  HubProviderStoreError,
  type HubResourceChangeRow,
  listResources,
  readChange
} from '../services/hub/providers/store.js'
import { ProviderError } from '../services/hub/providers/types.js'
import { actorOf } from './hub-providers.js'

/**
 * Hub deploy locations on AWS (HUB=on only, mounted by hubRoutes under /api/hub, admin only):
 *
 *   GET  /locations                            builds: region, TLS mode, shared database, driver,
 *                                              current hub_cidrs, status, suspension, run-rate,
 *                                              latest removal and agent update
 *   GET  /locations/hub-address                the Hub's outgoing address ({address} or null)
 *   POST /locations/plan                       LocationInput → LocationPlan (reads only)
 *   POST /locations                            {input, plan_hash} → 202 {id} (re-planned at start)
 *   GET  /locations/:id                        one row, sealed fields stripped, steps, parts + cost
 *   POST /locations/:id/resume                 202: retry a failed or interrupted build
 *   POST /locations/:id/remove/plan            the parts a removal deletes (DRIVER_IN_USE while a
 *                                              shared deployment deploys through the driver)
 *   POST /locations/:id/remove                 {plan_hash, confirm = the location key} → 202
 *   POST /locations/:id/agent-update/plan      agent + Traefik now vs this release
 *   POST /locations/:id/agent-update           {plan_hash} → 202 (runs in the background)
 *   POST /locations/:id/hub-address/plan       {cidrs} → {changes: [{id, plan_hash, …}], skipped}:
 *                                              the location's shared change + one app-scope change
 *                                              per app environment whose database lets the Hub in
 *   POST /locations/:id/hub-address/start      {changes: [{id, plan_hash, confirm?}]} → 202: starts
 *                                              every one through the engine, then settles
 *   POST /locations/:id/hub-address/settle     copies the new list into the driver once every change
 *                                              is applied (else the hourly job does)
 *   POST /locations/:id/lift-suspension        after a person checked the machine (audited)
 *
 * Every refusal is a code and the service's own text; a provider's or the agent's raw text is never
 * answered (the agent's goes through describeAgentError, a provider failure answers its code only).
 * Sealed values (`*_sealed` in `made`) never leave the server.
 */
export function hubLocationRoutes(app: FastifyInstance) {
  app.get('/locations', { preHandler: requireAdmin }, async () => {
    return { data: await listLocations() }
  })

  app.get('/locations/hub-address', { preHandler: requireAdmin }, async () => {
    return { data: { address: await detectHubAddress() } }
  })

  app.post('/locations/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const input = plainObject(req.body)
      if (!input) return fail(reply, 400, 'BAD_INPUT', 'Send the location to plan.')
      const plan = await planLocation(
        input as unknown as LocationInput,
        defaultLocationPlanDeps(actorOf(req))
      )
      return { data: plan }
    })
  )

  app.post('/locations', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const b = plainObject(req.body) ?? {}
      const input = plainObject(b.input)
      const planHash = hashOf(b.plan_hash)
      if (!input || !planHash)
        return fail(reply, 400, 'BAD_INPUT', 'Send the planned location and its plan_hash.')
      // startLocationBuild re-plans under its start lock and reads only the input and the hash
      // the person saw, so the plan is not asked of AWS twice here.
      const seen = { input, plan_hash: planHash } as unknown as LocationPlan
      const id = await startLocationBuild(seen, planHash, actorOf(req))
      await audit(req, 'hub-location-build-start', id, { key: input.key })
      return reply.code(202).send({ data: { id } })
    })
  )

  app.get('/locations/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const row = await rowOf(req)
    if (!row) return notFound(reply)
    return { data: await detailOf(row) }
  })

  app.post('/locations/:id/resume', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const id = idOf(req)
      if (id === null) return notFound(reply)
      await resumeLocationBuild(id, actorOf(req))
      await audit(req, 'hub-location-build-resume', id, {})
      return reply.code(202).send({ data: { id } })
    })
  )

  app.post('/locations/:id/remove/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      const shared = await sharedUsersOf(build.driver_id)
      if (shared.length) return driverInUse(reply, shared)
      return { data: await planLocationRemoval(build.id) }
    })
  )

  app.post('/locations/:id/remove', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      const b = plainObject(req.body) ?? {}
      // The typed key stands in for the engine's data-loss confirm: the removal's carried changes
      // run confirmed, so this is the one place a person says yes to deleting the parts.
      if (typeof b.confirm !== 'string' || b.confirm !== build.key)
        return fail(
          reply,
          400,
          'CONFIRM_REQUIRED',
          `Type the location key (${build.key}) to remove it.`
        )
      const planHash = hashOf(b.plan_hash)
      if (!planHash) return fail(reply, 400, 'BAD_INPUT', 'Send the removal plan_hash.')
      const shared = await sharedUsersOf(build.driver_id)
      if (shared.length) return driverInUse(reply, shared)
      const removalId = await startRemoval(build.id, planHash, actorOf(req), b.confirm)
      await audit(req, 'hub-location-removal-start', build.id, { removal_id: removalId })
      return reply.code(202).send({ data: { id: removalId } })
    })
  )

  app.post('/locations/:id/agent-update/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      return { data: await planAgentUpdate(build.driver_id) }
    })
  )

  app.post('/locations/:id/agent-update', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const planHash = hashOf(plainObject(req.body)?.plan_hash)
      if (!planHash) return fail(reply, 400, 'BAD_INPUT', 'Send the update plan_hash.')
      // The run takes minutes (the agent restarts itself), so it goes on in the background. Its
      // refusals that need no row are judged here first, so the person hears them now; the run
      // judges them again (a refusal there is only logged, and the location page shows the row).
      const plan = await planAgentUpdate(build.driver_id)
      if (plan.plan_hash !== planHash)
        return fail(
          reply,
          409,
          'STALE_PLAN',
          'The agent changed since this plan was made; plan again'
        )
      if (plan.from.agent === plan.to.agent && plan.from.traefik === plan.to.traefik)
        return fail(reply, 409, 'NOTHING_TO_DO', 'The agent and Traefik are already up to date')
      const driverId = build.driver_id
      void runAgentUpdate(driverId, planHash, userId(req)).catch((err) =>
        req.log.warn(
          { err: (err as Error | null)?.name ?? 'Error', code: (err as { code?: unknown })?.code },
          'hub location agent update did not start'
        )
      )
      return reply.code(202).send({ data: { driver_id: driverId, started: true } })
    })
  )

  app.post('/locations/:id/hub-address/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const cidrs = plainObject(req.body)?.cidrs
      if (!Array.isArray(cidrs) || !cidrs.every((c) => typeof c === 'string'))
        return fail(reply, 400, 'BAD_CIDR', 'Send the list of IPv4 addresses (cidrs).')
      // One shared change for the location's own groups, plus one app-scope change per app
      // environment whose database group lets the Hub in; every one must be started.
      const planned = (await planHubAddressUpdate(build.driver_id, cidrs as string[], {
        actor: actorOf(req)
      })) as AddressPlanned
      const ids = planned.changeIds ?? { address: planned.changeId }
      const changes = []
      for (const [part, id] of Object.entries(ids)) {
        const row = await readChange(Number(id))
        if (row) changes.push(changeOut(part, row))
      }
      await audit(req, 'hub-location-address-plan', build.id, {
        change_ids: changes.map((c) => c.id)
      })
      return { data: { changes, skipped: planned.skipped ?? [] } }
    })
  )

  app.post('/locations/:id/hub-address/start', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const list = plainObject(req.body)?.changes
      const wanted = Array.isArray(list)
        ? list.map((c) => {
            const o = plainObject(c) ?? {}
            return {
              id: idParam(o.id),
              planHash: typeof o.plan_hash === 'string' ? o.plan_hash : '',
              confirm: typeof o.confirm === 'string' ? o.confirm : undefined
            }
          })
        : []
      if (!wanted.length || wanted.some((c) => c.id === null || !c.planHash))
        return fail(reply, 400, 'BAD_INPUT', 'Send every planned change as {id, plan_hash}.')
      // Only the changes this location's open address updates planned start here.
      const rows = await openAddressUpdates(build.driver_id)
      const rowOfChange = new Map<number, number>()
      for (const r of rows)
        for (const id of Object.values(r.made.change_ids)) rowOfChange.set(Number(id), r.id)
      const foreign = wanted.filter((c) => !rowOfChange.has(c.id as number))
      if (foreign.length)
        return fail(
          reply,
          400,
          'BAD_INPUT',
          `Change ${foreign.map((c) => c.id).join(', ')} is not part of this location's address update.`
        )
      const actor = actorOf(req)
      const started: Array<{ id: number; status: string }> = []
      for (const c of wanted) {
        try {
          const plan = await startResourceChange(
            c.id as number,
            { planHash: c.planHash, ...(c.confirm !== undefined ? { confirm: c.confirm } : {}) },
            actor
          )
          started.push({ id: c.id as number, status: plan.status })
        } catch (err) {
          // Some parts may already run: say which, beside the refusal of the one that did not.
          if (started.length && err instanceof ResourceChangeError)
            return fail(reply, err.status, err.code, err.message, {
              ...(err.details ?? {}),
              started
            })
          throw err
        }
      }
      await audit(req, 'hub-location-address-start', build.id, {
        change_ids: started.map((c) => c.id)
      })
      let closed = 0
      for (const rowId of new Set(wanted.map((c) => rowOfChange.get(c.id as number) as number)))
        if (await settleAddressUpdate(rowId)) closed++
      return reply.code(202).send({ data: { started, closed } })
    })
  )

  app.post('/locations/:id/hub-address/settle', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const open = await openAddressUpdates(build.driver_id)
      let closed = 0
      for (const r of open) if (await settleAddressUpdate(r.id)) closed++
      const driver = (await driversById([build.driver_id])).get(build.driver_id)
      return { data: { closed, open: open.length - closed, hub_cidrs: driver?.hub_cidrs ?? [] } }
    })
  )

  app.post('/locations/:id/lift-suspension', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      // clearSuspension records its own audit row (hub-location-suspension-clear).
      await clearSuspension(build.driver_id, userId(req))
      return { data: { suspended: false } }
    })
  )
}

// ── Helpers ──

type Body = Record<string, unknown>

/**
 * startLocationRemoval takes the typed key as its own 4th argument (the service checks it too);
 * typed here so this route compiles against either signature while the branches meet.
 */
const startRemoval = startLocationRemoval as unknown as (
  buildId: number,
  planHash: string,
  actor: HubActor,
  confirm: string
) => Promise<number>

function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  error: string,
  details?: Record<string, unknown>
) {
  return reply.code(status).send({ error, code, ...(details ? { details } : {}) })
}

/**
 * What planHubAddressUpdate answers. `changeIds` / `skipped` came with the app database groups;
 * read loosely so this route also runs against the first shape (one change, nothing skipped).
 */
type AddressPlanned = {
  changeId: number
  planHash: string
  changeIds?: Record<string, number>
  skipped?: number[]
}

/** One planned change as the person sees it before starting it: never the sealed envelope. */
function changeOut(part: string, row: HubResourceChangeRow) {
  const plan = row.plan
  return {
    part,
    id: row.id,
    scope: row.scope,
    app_id: row.app_id,
    environment_id: row.environment_id,
    status: row.status,
    plan_hash: row.plan_hash,
    plan: plan
      ? {
          ops: plan.ops,
          gates: plan.gates,
          needsConfirm: plan.needsConfirm,
          needsApproval: plan.needsApproval,
          blockers: plan.blockers
        }
      : null
  }
}

/** The driver's address updates still waiting on their changes. */
async function openAddressUpdates(driverId: number): Promise<LocationBuildRow[]> {
  return (await listLocationBuilds()).filter(
    (r) =>
      r.kind === 'address_update' &&
      r.driver_id === driverId &&
      (r.status === 'planned' || r.status === 'running')
  )
}

const notFound = (reply: FastifyReply) => fail(reply, 404, 'NOT_FOUND', 'Not found')
const notALocation = (reply: FastifyReply) =>
  fail(reply, 409, 'NOT_A_LOCATION', 'This location has no deploy driver yet.')
const driverInUse = (reply: FastifyReply, shared: string[]) =>
  fail(
    reply,
    409,
    'DRIVER_IN_USE',
    `The shared deployment ${shared.join(', ')} deploys through this location — point it at another driver, or retire it, first.`,
    { shared }
  )

const userId = (req: FastifyRequest) => String(req.user?.id ?? '')
const idOf = (req: FastifyRequest) => idParam((req.params as { id?: string }).id)

function plainObject(v: unknown): Body | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Body) : null
}

const hashOf = (v: unknown): string | null =>
  typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * The answer for what the location services throw. Their messages are their own (already
 * scrubbed); a provider failure answers its code only, an agent failure describeAgentError's text.
 * Anything else is a fixed 500 HUB_ERROR whose message is never answered (only its name logged).
 */
function refusal(reply: FastifyReply, err: unknown) {
  if (err instanceof LocationRunError) return fail(reply, err.status, err.code, err.message)
  if (err instanceof LocationPlanError)
    return fail(reply, err.code === 'KEY_TAKEN' ? 409 : 400, err.code, err.message)
  if (err instanceof LocationRemovalError) {
    const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'ADMIN_ONLY' ? 403 : 409
    return fail(reply, status, err.code, err.message, err.details)
  }
  if (err instanceof AgentUpdateError) return fail(reply, 409, err.code, err.message)
  if (err instanceof AgentError) {
    const status = err.code === 'AGENT_UNREACHABLE' || err.status >= 500 ? 502 : 409
    return fail(reply, status, err.code, describeAgentError(err, { location: true }))
  }
  if (err instanceof ResourceChangeError)
    return fail(reply, err.status, err.code, err.message, err.details)
  if (err instanceof HubProviderStoreError) return fail(reply, 404, err.code, err.message)
  if (err instanceof ProviderError)
    return fail(
      reply,
      502,
      CODE.test(err.code) ? err.code : 'PROVIDER_ERROR',
      'AWS refused or did not answer; check the connection and try again.'
    )
  reply.log.error({ err: (err as Error | null)?.name ?? typeof err }, 'hub location route failed')
  return fail(reply, 500, 'HUB_ERROR', 'The Hub could not do that; see the server log.')
}

async function guarded(reply: FastifyReply, run: () => Promise<unknown>) {
  try {
    return await run()
  } catch (err) {
    return refusal(reply, err)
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

async function rowOf(req: FastifyRequest): Promise<LocationBuildRow | null> {
  const id = idOf(req)
  return id === null ? null : readLocationBuild(id)
}

/** The location itself (a build row); a removal or update row is not a location. */
async function buildOf(req: FastifyRequest): Promise<LocationBuildRow | null> {
  const row = await rowOf(req)
  return row?.kind === 'build' ? row : null
}

/** Keys of the shared deployments (not retired) that deploy through the driver. */
async function sharedUsersOf(driverId: number | null): Promise<string[]> {
  if (driverId == null || !(await db.schema.hasTable('nivaro_hub_shared_deployments'))) return []
  const rows = (await db('nivaro_hub_shared_deployments')
    .where({ driver_id: driverId })
    .whereNot({ status: 'retired' })
    .orderBy('key')
    .select('key')) as Array<{ key: string }>
  return rows.map((r) => String(r.key))
}

/** Any object with every `*_sealed` key left out, at any depth. */
function withoutSealed<T>(v: T): T {
  if (Array.isArray(v)) return v.map(withoutSealed) as T
  if (!v || typeof v !== 'object' || v instanceof Date) return v
  const out: Body = {}
  for (const [k, x] of Object.entries(v as Body)) {
    if (k.endsWith('_sealed')) continue
    out[k] = withoutSealed(x)
  }
  return out as T
}

type DriverInfo = { id: number; name: string; suspended: boolean; hub_cidrs: string[] }

async function driversById(ids: number[]): Promise<Map<number, DriverInfo>> {
  const out = new Map<number, DriverInfo>()
  const rows = (await selectInChunks([...new Set(ids)], 500, (chunk) =>
    db('nivaro_hub_drivers').whereIn('id', chunk).select('id', 'name', 'config')
  )) as Array<{ id: number; name: string; config: unknown }>
  for (const r of rows) {
    let cfg: Body = {}
    try {
      cfg = (typeof r.config === 'string' ? JSON.parse(r.config) : (r.config ?? {})) as Body
    } catch {
      cfg = {}
    }
    out.set(Number(r.id), {
      id: Number(r.id),
      name: String(r.name),
      suspended: cfg.suspended === true,
      hub_cidrs: Array.isArray(cfg.hub_cidrs) ? (cfg.hub_cidrs as string[]) : []
    })
  }
  return out
}

/** The newest run-rate sample per resource, in cents a month (no feed yet = no entry). */
async function monthlyCents(ids: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  if (!ids.length) return out
  try {
    if (!(await db.schema.hasTable('nivaro_hub_cost_runrate'))) return out
    const rows = (await selectInChunks(ids, 500, (chunk) => {
      const latest = db('nivaro_hub_cost_runrate')
        .where('kind', 'resource')
        .whereIn('resource_id', chunk)
        .groupBy('resource_id')
        .select('resource_id')
        .max({ at: 'sampled_at' })
      return db('nivaro_hub_cost_runrate as r')
        .join(latest.as('m'), function () {
          this.on('m.resource_id', '=', 'r.resource_id').andOn('m.at', '=', 'r.sampled_at')
        })
        .where('r.kind', 'resource')
        .select('r.resource_id', 'r.monthly_cents')
    })) as Array<{ resource_id: number; monthly_cents: number | string }>
    for (const r of rows) out.set(Number(r.resource_id), Number(r.monthly_cents))
  } catch {
    // The cost is shown, never judged: an unreadable feed shows no figure.
  }
  return out
}

/** The parts the row made (never what it adopted), by role. */
function ownParts(made: LocationMade): Array<{ role: string; resourceId: number }> {
  const adopted = new Set(made.adopted.map(Number))
  return Object.entries(made.resources)
    .map(([role, id]) => ({ role, resourceId: Number(id) }))
    .filter((p) => Number.isInteger(p.resourceId) && !adopted.has(p.resourceId))
}

type Part = {
  role: string
  resource_id: number
  type: string | null
  name: string | null
  deleted: boolean
  monthly_cents: number | null
}

async function partsOf(rows: LocationBuildRow[]): Promise<Map<number, Part[]>> {
  const own = new Map(rows.map((r) => [r.id, ownParts(r.made)]))
  const ids = [...new Set([...own.values()].flat().map((p) => p.resourceId))]
  const resources = ids.length
    ? await selectInChunks(ids, 500, (chunk) => listResources({ ids: chunk, includeDeleted: true }))
    : []
  const byId = new Map(resources.map((r) => [r.id, r]))
  const cents = await monthlyCents(ids)
  const out = new Map<number, Part[]>()
  for (const [rowId, parts] of own)
    out.set(
      rowId,
      parts.map((p) => {
        const r = byId.get(p.resourceId)
        return {
          role: p.role,
          resource_id: p.resourceId,
          type: r?.type ?? null,
          name: r?.name ?? null,
          deleted: !r || r.deleted_at != null,
          monthly_cents: cents.get(p.resourceId) ?? null
        }
      })
    )
  return out
}

/** Live parts' run-rate summed; null when none of them has a figure yet. */
function runRate(parts: Part[]): number | null {
  const known = parts.filter((p) => !p.deleted && p.monthly_cents != null)
  return known.length ? known.reduce((n, p) => n + (p.monthly_cents as number), 0) : null
}

const inputOf = (row: LocationBuildRow): Partial<LocationInput> =>
  ((row.plan as { input?: Partial<LocationInput> } | null)?.input ?? {}) as Partial<LocationInput>

const removalBuildId = (row: LocationBuildRow): number | null => {
  const id = Number((row.plan as { build_id?: unknown } | null)?.build_id)
  return Number.isInteger(id) ? id : null
}

/** The rows that act on a build: its removals and its driver's agent and address updates. */
function runsOf(build: LocationBuildRow, all: LocationBuildRow[]): LocationBuildRow[] {
  return all.filter(
    (r) =>
      r.id !== build.id &&
      ((r.kind === 'removal' && removalBuildId(r) === build.id) ||
        (build.driver_id != null &&
          r.driver_id === build.driver_id &&
          (r.kind === 'agent_update' || r.kind === 'address_update')))
  )
}

const runSummary = (r: LocationBuildRow | undefined) =>
  r
    ? {
        id: r.id,
        kind: r.kind,
        status: r.status,
        error_code: r.error_code,
        created_at: r.created_at,
        updated_at: r.updated_at
      }
    : null

async function listLocations() {
  // Newest first (listLocationBuilds orders by id desc), so the first run of a kind is the latest.
  const all = await listLocationBuilds()
  const builds = all.filter((r) => r.kind === 'build')
  const drivers = await driversById(
    builds.map((b) => b.driver_id).filter((d): d is number => d != null)
  )
  const parts = await partsOf(builds)
  return builds.map((b) => {
    const input = inputOf(b)
    const runs = runsOf(b, all)
    const driver = b.driver_id == null ? null : (drivers.get(b.driver_id) ?? null)
    return {
      id: b.id,
      key: b.key,
      name: input.name ?? b.key,
      region: input.region ?? null,
      tls_mode: input.tls_mode ?? null,
      shared_database: input.shared_database != null,
      connection_id: b.connection_id,
      status: b.status,
      error_code: b.error_code,
      suspended: driver?.suspended ?? false,
      driver: driver ? { id: driver.id, name: driver.name, suspended: driver.suspended } : null,
      // The list the agent port is open to NOW (the driver's), not the one the build planned.
      hub_cidrs: driver?.hub_cidrs ?? [],
      monthly_cents: runRate(parts.get(b.id) ?? []),
      removal: runSummary(runs.find((r) => r.kind === 'removal')),
      agent_update: runSummary(runs.find((r) => r.kind === 'agent_update')),
      created_by: b.created_by,
      created_at: b.created_at,
      updated_at: b.updated_at
    }
  })
}

async function detailOf(row: LocationBuildRow) {
  const all = row.kind === 'build' ? await listLocationBuilds() : []
  const driver =
    row.driver_id == null ? null : ((await driversById([row.driver_id])).get(row.driver_id) ?? null)
  const parts = (await partsOf([row])).get(row.id) ?? []
  return withoutSealed({
    ...row,
    suspended: driver?.suspended ?? false,
    driver,
    parts,
    monthly_cents: runRate(parts),
    runs: row.kind === 'build' ? runsOf(row, all).map(runSummary) : []
  })
}
