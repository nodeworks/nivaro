import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { selectInChunks } from '../services/db-batch.js'
import { idParam } from '../services/hub/apps.js'
import { OutsideWindowError, outsideWindowOf } from '../services/hub/changes/emergency.js'
import {
  AgentError,
  describeAgentError,
  SELF_UPDATE_TIMEOUT_MS
} from '../services/hub/docker/agent-client.js'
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
import { planReboot, RebootError, startReboot } from '../services/hub/location/reboot.js'
import {
  LocationRemovalError,
  planLocationRemoval,
  refusalError,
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
  locationMonthlyCents,
  readLocationBuild
} from '../services/hub/location/store.js'
import type { LocationBuildRow, LocationMade } from '../services/hub/location/types.js'
import {
  type LocationUpkeep,
  listUpkeep,
  noteHostStatus,
  readUpkeep,
  saveUpkeepSettings,
  UpkeepError
} from '../services/hub/location/upkeep.js'
import { planHubAddressUpdate, settleAddressUpdate } from '../services/hub/location/watch.js'
import {
  ResourceChangeError,
  startResourceChange
} from '../services/hub/providers/engine/contract.js'
import {
  HubProviderStoreError,
  type HubResourceChangeRow,
  listResources,
  RESOURCE_CHANGES,
  readChange
} from '../services/hub/providers/store.js'
import { ProviderError } from '../services/hub/providers/types.js'
import { actorOf } from './hub-providers.js'

/**
 * Hub deploy locations on AWS and Azure (HUB=on only, mounted by hubRoutes under /api/hub, admin
 * only). An Azure location is the same routes with `provider: 'azure'` in the planned input (Hub
 * program 2, idea #11); every row answers its `provider`:
 *
 *   GET  /locations                            builds: region, TLS mode, shared database, driver,
 *                                              current hub_cidrs, status, suspension, run-rate,
 *                                              latest removal and agent update
 *   GET  /locations/hub-address                the Hub's outgoing address ({address} or null)
 *   POST /locations/plan                       LocationInput → LocationPlan (reads only)
 *   POST /locations                            {input, plan_hash} → 202 {id} (re-planned at start)
 *   GET  /locations/:id                        one row, sealed fields stripped, steps, parts + cost
 *   POST /locations/:id/resume                 202: retry a failed or interrupted build
 *   POST /locations/:id/remove/plan            the parts a removal deletes; the plan's refusal
 *                                              (LOCATION_IN_USE incl. shared deployments,
 *                                              DATABASES_ON_LOCATION, LOCATION_BUSY) answers 409
 *   POST /locations/:id/remove                 {plan_hash, confirm = the location key} → 202
 *   POST /locations/:id/agent-update/plan      agent + Traefik now vs this release
 *   POST /locations/:id/agent-update           {plan_hash} → 202 (runs in the background)
 *   POST /locations/:id/hub-address/plan       {cidrs} → {changes: [{id, plan_hash, …}], skipped}:
 *                                              the location's shared change + one app-scope change
 *                                              per app environment whose database lets the Hub in
 *   POST /locations/:id/hub-address/start      {changes: [{id, plan_hash, confirm?}]} → 202: every
 *                                              change of the update (all or none: 400
 *                                              ADDRESS_CHANGES_INCOMPLETE) through the engine,
 *                                              then settles
 *   POST /locations/:id/hub-address/settle     copies the new list into the driver once every change
 *                                              is applied (else the hourly job does)
 *   POST /locations/:id/lift-suspension        after a person checked the machine (audited)
 *   POST /locations/:id/host/check             reads the machine's reboot status now (agent 0.2.8)
 *   PUT  /locations/:id/upkeep                 {auto_reboot?, window?: {ranges, time_zone} | null}
 *                                              (WINDOW_REQUIRED: automatic reboots need a window)
 *   POST /locations/:id/reboot/plan            affected apps, owners told, downtime, window, refusals
 *   POST /locations/:id/reboot                 {plan_hash, outside_window_reason?} → 202 {id}; a
 *                                              closed window needs the reason (an administrator on
 *                                              their own session, 10–500 characters); FROZEN and
 *                                              INCIDENT_OPEN are never overridable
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
      // One refusal shape for the plan and the start: the service's own (code + details), 409.
      const plan = await planLocationRemoval(build.id)
      if (plan.refusal) throw refusalError(plan.refusal)
      return { data: plan }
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
      const removalId = await startLocationRemoval(build.id, planHash, actorOf(req), b.confirm)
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
      if (await agentUpdateRunning(build.driver_id))
        return fail(reply, 409, 'ALREADY_RUNNING', 'An update is already running on this location')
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
      const planned = await planHubAddressUpdate(build.driver_id, cidrs as string[], {
        actor: actorOf(req)
      })
      const changes = []
      for (const [part, id] of Object.entries(planned.changeIds)) {
        const row = await readChange(Number(id))
        if (row) changes.push(changeOut(part, row))
      }
      await audit(req, 'hub-location-address-plan', build.id, {
        change_ids: changes.map((c) => c.id)
      })
      return { data: { changes, skipped: planned.skipped } }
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
      // Only the changes this location's open address updates planned start here, and all of
      // them: settleAddressUpdate waits for every change of a row, so a row started in part
      // would never settle or fail.
      const rows = await openAddressUpdates(build.driver_id)
      const rowOfChange = new Map<number, LocationBuildRow>()
      for (const r of rows)
        for (const id of Object.values(r.made.change_ids)) rowOfChange.set(Number(id), r)
      const ids = new Set(wanted.map((c) => c.id as number))
      const foreign = [...ids].filter((id) => !rowOfChange.has(id))
      if (foreign.length)
        return fail(
          reply,
          400,
          'BAD_INPUT',
          `Change ${foreign.join(', ')} is not part of this location's address update.`
        )
      const touched = [...new Set([...ids].map((id) => rowOfChange.get(id) as LocationBuildRow))]
      // Where each change of those rows stands. A change that already left `planned` (started
      // earlier, now running or done) needs nothing more: it is neither missing nor started again,
      // so a retry after a partial start can finish the rest.
      const all = touched.flatMap((r) => Object.values(r.made.change_ids).map(Number))
      const statusOf = new Map(
        (
          (await db(RESOURCE_CHANGES).whereIn('id', all).select('id', 'status')) as Array<{
            id: number
            status: string
          }>
        ).map((r) => [Number(r.id), String(r.status)])
      )
      const waiting = (id: number) => statusOf.get(id) === 'planned'
      const missing = all.filter((id) => !ids.has(id) && waiting(id))
      if (missing.length)
        return fail(
          reply,
          400,
          'ADDRESS_CHANGES_INCOMPLETE',
          'Start every change of the address update together: the database groups follow the Hub address with the agent port.',
          { missing }
        )
      const actor = actorOf(req)
      const started: Array<{ id: number; status: string }> = []
      const already: Array<{ id: number; status: string | null }> = []
      let refused = false
      let refusal: unknown = null
      for (const c of wanted) {
        const id = c.id as number
        if (!waiting(id)) {
          already.push({ id, status: statusOf.get(id) ?? null })
          continue
        }
        try {
          const plan = await startResourceChange(
            id,
            { planHash: c.planHash, ...(c.confirm !== undefined ? { confirm: c.confirm } : {}) },
            actor
          )
          started.push({ id, status: plan.status })
        } catch (err) {
          // A flag of its own: whatever was thrown (even a falsy value) is a refusal.
          refused = true
          refusal = err
          break
        }
      }
      if (started.length)
        await audit(req, 'hub-location-address-start', build.id, {
          change_ids: started.map((c) => c.id)
        })
      if (refused) {
        // Some parts may already run: the answer keeps which, beside the refusal of the one that
        // did not. The refused change stays `planned`, so the row stays open: retrying it (alone
        // or with the rest; started ones are skipped) finishes the update. Only a stale re-plan
        // fails the row on its own (settleAddressUpdate counts `stale` as failed).
        if (!started.length && !already.length) throw refusal
        if (refusal instanceof ResourceChangeError)
          return fail(reply, refusal.status, refusal.code, refusal.message, {
            ...(refusal.details ?? {}),
            started,
            already
          })
        reply.log.error(
          { err: (refusal as Error | null)?.name ?? typeof refusal },
          'hub location address start failed'
        )
        return fail(reply, 500, 'HUB_ERROR', 'The Hub could not start every change.', {
          started,
          already
        })
      }
      let closed = 0
      for (const r of touched) if (await settleAddressUpdate(r.id)) closed++
      return reply.code(202).send({ data: { started, already, closed } })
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

  app.post('/locations/:id/host/check', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const { getDriver } = await import('../services/hub/drivers.js')
      const { agentHealth } = await import('../services/hub/docker/agent-client.js')
      const driver = await getDriver(build.driver_id)
      if (driver?.kind !== 'docker') return notALocation(reply)
      const health = await agentHealth(driver)
      await noteHostStatus(driver.id, health.host ?? null)
      return { data: upkeepOut(await readUpkeep(driver.id)) }
    })
  )

  app.put('/locations/:id/upkeep', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const b = plainObject(req.body) ?? {}
      const saved = await saveUpkeepSettings(
        build.driver_id,
        { auto_reboot: b.auto_reboot, window: b.window },
        userId(req) || null
      )
      await audit(req, 'hub-location-upkeep', build.id, {
        auto_reboot: saved.auto_reboot,
        window: saved.window
      })
      return { data: upkeepOut(saved) }
    })
  )

  app.post('/locations/:id/reboot/plan', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      return { data: await planReboot(build.id) }
    })
  )

  app.post('/locations/:id/reboot', { preHandler: requireAdmin }, async (req, reply) =>
    guarded(reply, async () => {
      const build = await buildOf(req)
      if (!build) return notFound(reply)
      if (build.driver_id == null) return notALocation(reply)
      const b = plainObject(req.body) ?? {}
      const planHash = hashOf(b.plan_hash)
      if (!planHash) return fail(reply, 400, 'BAD_INPUT', 'Send the reboot plan_hash.')
      // A closed window: only an administrator on their own session, with a typed reason. The
      // freezes and open incidents still refuse (startReboot).
      const outside = outsideWindowOf(req, b)
      const started = await startReboot(build.id, planHash, userId(req) || null, {
        reason: outside?.reason ?? null
      })
      void started.done.catch((err) =>
        req.log.warn({ err: (err as Error | null)?.name ?? 'Error' }, 'hub location reboot run')
      )
      return reply.code(202).send({ data: { id: started.id } })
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

function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  error: string,
  details?: Record<string, unknown>
) {
  return reply.code(status).send({ error, code, ...(details ? { details } : {}) })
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
    return fail(
      reply,
      err.code === 'KEY_TAKEN' || err.code === 'ADDRESS_UPDATE_OPEN' ? 409 : 400,
      err.code,
      err.message
    )
  if (err instanceof LocationRemovalError) {
    const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'ADMIN_ONLY' ? 403 : 409
    return fail(reply, status, err.code, err.message, err.details)
  }
  if (err instanceof AgentUpdateError) return fail(reply, 409, err.code, err.message)
  if (err instanceof RebootError) return fail(reply, err.status, err.code, err.message, err.details)
  if (err instanceof UpkeepError) return fail(reply, 400, err.code, err.message)
  if (err instanceof OutsideWindowError) return fail(reply, err.status, err.code, err.message)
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
      'The cloud provider refused or did not answer; check the connection and try again.'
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

/**
 * A running agent update whose run still beats on this driver. The run writes its heartbeat
 * every poll, with quiet gaps of at most the self-update call plus the confirm wait (30 s each,
 * agent-update.ts), so older than that is a run that died (the run itself then retires it).
 */
const AGENT_UPDATE_FRESH_MS = SELF_UPDATE_TIMEOUT_MS + 30_000 + 5_000

async function agentUpdateRunning(driverId: number): Promise<boolean> {
  const now = Date.now()
  return (await listLocationBuilds()).some(
    (r) =>
      r.kind === 'agent_update' &&
      r.driver_id === driverId &&
      r.status === 'running' &&
      now - (r.heartbeat_at ?? r.updated_at).getTime() <= AGENT_UPDATE_FRESH_MS
  )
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

type DriverInfo = {
  id: number
  name: string
  suspended: boolean
  hub_cidrs: string[]
  /** The domain app names default under (wildcard_domain); full domains read it. */
  domain: string | null
}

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
      hub_cidrs: Array.isArray(cfg.hub_cidrs) ? (cfg.hub_cidrs as string[]) : [],
      domain:
        typeof cfg.wildcard_domain === 'string' && cfg.wildcard_domain.trim()
          ? cfg.wildcard_domain.trim().toLowerCase().replace(/^\*\./, '')
          : null
    })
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
  const cents = await locationMonthlyCents(ids)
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

/** The cloud a build is on (its plan's `provider`; absent = aws). */
const providerOfRow = (row: LocationBuildRow): 'aws' | 'azure' =>
  (row.plan as { provider?: unknown } | null)?.provider === 'azure' ? 'azure' : 'aws'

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
          (r.kind === 'agent_update' ||
            r.kind === 'address_update' ||
            r.kind === 'reboot' ||
            r.kind === 'resize' ||
            r.kind === 'machine_replace')))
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
  const upkeepBy = new Map((await listUpkeep()).map((u) => [u.driver_id, u]))
  // Full domains: the managed public zones of each connection (Create app's zone-aware hint).
  const { managedPublicZones } = await import('../services/hub/create/location-rules.js')
  const zonesBy = new Map<number, string[]>()
  for (const b of builds)
    if (!zonesBy.has(b.connection_id))
      zonesBy.set(
        b.connection_id,
        (
          await managedPublicZones(
            b.connection_id,
            providerOfRow(b) === 'azure' ? 'azure.dns_zone' : 'aws.route53_zone'
          )
        ).map((z) => z.name)
      )
  return builds.map((b) => {
    const input = inputOf(b)
    const runs = runsOf(b, all)
    const driver = b.driver_id == null ? null : (drivers.get(b.driver_id) ?? null)
    return {
      id: b.id,
      key: b.key,
      provider: providerOfRow(b),
      name: input.name ?? b.key,
      region: input.region ?? null,
      tls_mode: input.tls_mode ?? null,
      shared_database: input.shared_database != null,
      // Which kind: an RDS server in the location's network, or a Neon project.
      shared_database_provider:
        input.shared_database == null
          ? null
          : input.shared_database.provider === 'neon'
            ? 'neon'
            : input.shared_database.provider === 'azure'
              ? 'azure'
              : 'rds',
      connection_id: b.connection_id,
      status: b.status,
      error_code: b.error_code,
      suspended: driver?.suspended ?? false,
      driver: driver ? { id: driver.id, name: driver.name, suspended: driver.suspended } : null,
      // The list the agent port is open to NOW (the driver's), not the one the build planned.
      hub_cidrs: driver?.hub_cidrs ?? [],
      // Full domains: names may sit under `domain` (the bare domain too) or in any of `zones`.
      domain: driver?.domain ?? null,
      zones: zonesBy.get(b.connection_id) ?? [],
      monthly_cents: runRate(parts.get(b.id) ?? []),
      removal: runSummary(runs.find((r) => r.kind === 'removal')),
      agent_update: runSummary(runs.find((r) => r.kind === 'agent_update')),
      reboot: runSummary(runs.find((r) => r.kind === 'reboot')),
      upkeep:
        b.driver_id == null ? null : upkeepOut(upkeepBy.get(b.driver_id) ?? null, b.driver_id),
      created_by: b.created_by,
      created_at: b.created_at,
      updated_at: b.updated_at
    }
  })
}

/** A location's upkeep as the page reads it (cached host status, window, switch). */
function upkeepOut(u: LocationUpkeep | null, driverId?: number) {
  return {
    driver_id: u?.driver_id ?? driverId ?? null,
    auto_reboot: u?.auto_reboot ?? false,
    window: u?.window ?? null,
    window_invalid: u?.window_invalid ?? null,
    host: u?.host ?? null,
    host_checked_at: u?.host_checked_at ?? null,
    reboot_needed_since: u?.reboot_needed_since ?? null
  }
}

async function detailOf(row: LocationBuildRow) {
  const all = row.kind === 'build' ? await listLocationBuilds() : []
  const driver =
    row.driver_id == null ? null : ((await driversById([row.driver_id])).get(row.driver_id) ?? null)
  const parts = (await partsOf([row])).get(row.id) ?? []
  return withoutSealed({
    ...row,
    provider: providerOfRow(row),
    suspended: driver?.suspended ?? false,
    driver,
    parts,
    monthly_cents: runRate(parts),
    runs: row.kind === 'build' ? runsOf(row, all).map(runSummary) : [],
    upkeep:
      row.kind === 'build' && row.driver_id != null
        ? upkeepOut(await readUpkeep(row.driver_id))
        : null
  })
}
