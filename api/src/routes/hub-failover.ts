import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { idParam } from '../services/hub/apps.js'
import { ownSession } from '../services/hub/changes/emergency.js'
import { readGate } from '../services/hub/data/gate.js'
import { listRuns } from '../services/hub/data/runs.js'
import { DataError, type DataRunKind } from '../services/hub/data/types.js'
import { locationOf, managedNames, sideOf } from '../services/hub/failover/facts.js'
import { planFailover, planRemove, planStandby } from '../services/hub/failover/plan.js'
import { abandonFailover, resumeFailover, startFailover } from '../services/hub/failover/run.js'
import {
  planOldDbRemove,
  resumeRemove,
  resumeStandby,
  startOldDbRemove,
  startRemove,
  startStandby
} from '../services/hub/failover/standby.js'
import { patchStandby, readStandby } from '../services/hub/failover/store.js'
import { FAILOVER_TICK_CRON, failoverTick } from '../services/hub/failover/watch.js'

/**
 * hubx failover (idea 13), mounted under /api/hub by hub.ts (HUB=on only). Every route is a Hub
 * administrator's; every write is logged (collection nivaro_hub_data_runs with the run id, or
 * nivaro_hub_standbys with the environment id). Runs are data runs (Backups & data).
 *
 *   GET  /environments/:envId/failover                     the standby, its runs, usable locations
 *   POST /environments/:envId/failover/standby/plan        {driver_id, stack?, lower_ttl?, drill_every_days?, reseed?}
 *   POST /environments/:envId/failover/standby             {…, plan_hash, confirm}          → 202 {run_id}
 *   POST /environments/:envId/failover/standby/remove/plan
 *   POST /environments/:envId/failover/standby/remove      {plan_hash, confirm}             → 202
 *   PUT  /environments/:envId/failover/drill-schedule      {drill_every_days | null}
 *   POST /environments/:envId/failover/plan                {primary_gone?, drill?}
 *   POST /environments/:envId/failover                     {plan_hash, confirm, primary_gone?, gone_confirm?, drill?} → 202
 *   PUT  /environments/:envId/failover/schedule            {at, confirm} a planned failover in a window
 *   DELETE /environments/:envId/failover/schedule
 *   POST /failover/runs/:id/resume                         {primary_gone?, gone_confirm?}   → 202
 */

const RUNS = 'nivaro_hub_data_runs'
const KINDS: DataRunKind[] = ['standby', 'standby_remove', 'failover', 'failover_drill']

function refuse(reply: FastifyReply, status: number, code: string, message: string, extra = {}) {
  return reply.code(status).send({ statusCode: status, error: message, message, code, ...extra })
}

const userId = (req: FastifyRequest) => String(req.user?.id ?? '') || null

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
}

async function guarded(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof DataError) return refuse(reply, e.status, e.code, e.message, e.extra ?? {})
    throw e
  }
}

async function log(
  req: FastifyRequest,
  action: string,
  o: { run?: number; envId: number; reason?: unknown }
): Promise<void> {
  const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null
  await logActivity({
    action: `hub-failover-${action}`,
    user: userId(req),
    collection: o.run ? RUNS : 'nivaro_hub_standbys',
    item: String(o.run ?? o.envId),
    comment: `environment ${o.envId}${reason ? ` — reason: ${reason.slice(0, 300)}` : ''}`,
    req
  })
}

/** Docker drivers a standby may run on (not the primary's), with their location's region. */
async function candidates(primaryDriverId: number | null) {
  const rows = (await db('nivaro_hub_drivers')
    .where({ kind: 'docker' })
    .select('id', 'name')
    .orderBy('name')) as Array<{ id: number; name: string }>
  const out = []
  for (const r of rows) {
    if (Number(r.id) === primaryDriverId) continue
    const loc = await locationOf(Number(r.id))
    out.push({
      id: Number(r.id),
      name: String(r.name),
      region: loc?.region ?? null,
      location: loc?.key ?? null,
      database_network: !!(loc?.rds_subnet_group && loc.db_sg)
    })
  }
  return out
}

export function hubFailoverRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireAdmin }
  const envOf = (req: FastifyRequest<{ Params: { envId: string } }>) => idParam(req.params.envId)

  app.get<{ Params: { envId: string } }>(
    '/environments/:envId/failover',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      const env = (await db('nivaro_hub_environments')
        .where({ id: envId })
        .first('placement_id', 'key')) as { placement_id: number | null; key: string } | undefined
      if (!env) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      const standby = await readStandby(envId)
      const primary = await sideOf(env.placement_id)
      const side =
        standby && standby.status !== 'removed' ? await sideOf(standby.placement_id) : null
      const names = await managedNames(envId)
      const gate = await readGate()
      return {
        data: {
          enabled: gate.failover_enabled === true,
          env_key: String(env.key),
          standby,
          primary: {
            driver_id: primary.driver?.id ?? null,
            driver_name: primary.driver?.name ?? null,
            stack: primary.stack,
            region: primary.location?.region ?? null
          },
          standby_side: side
            ? {
                driver_id: side.driver?.id ?? null,
                driver_name: side.driver?.name ?? null,
                stack: side.stack,
                region: side.location?.region ?? null,
                edge: side.edge
              }
            : null,
          names: {
            managed: names.managed.map((m) => ({ name: m.name, ttl: m.ttl })),
            unmanaged: names.unmanaged
          },
          candidates: await candidates(primary.driver?.id ?? null),
          runs: (await listRuns({ environmentId: envId, kinds: KINDS, limit: 20 })).map((r) => ({
            ...r,
            plan: null
          }))
        }
      }
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/standby/plan',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => ({ data: await planStandby(envId, body(req)) }))
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/standby',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => {
        const run = await startStandby(envId, body(req), userId(req))
        await log(req, body(req).reseed === true ? 'reseed' : 'standby', { run, envId })
        return reply.code(202).send({ data: { run_id: run } })
      })
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/standby/remove/plan',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => ({ data: await planRemove(envId) }))
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/standby/remove',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => {
        const run = await startRemove(envId, body(req), userId(req))
        await log(req, 'standby-remove', { run, envId })
        return reply.code(202).send({ data: { run_id: run } })
      })
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/old-database/remove/plan',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => ({ data: await planOldDbRemove(envId) }))
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/old-database/remove',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => {
        const run = await startOldDbRemove(envId, body(req), userId(req))
        await log(req, 'old-database-remove', { run, envId })
        return reply.code(202).send({ data: { run_id: run } })
      })
    }
  )

  app.put<{ Params: { envId: string } }>(
    '/environments/:envId/failover/drill-schedule',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      const raw = body(req).drill_every_days
      const days = raw === null ? null : Number(raw)
      if (days !== null && (!Number.isInteger(days) || days < 7 || days > 365))
        return refuse(reply, 400, 'BAD_SCHEDULE', 'A drill every 7 to 365 days, or null for none.')
      if (!(await readStandby(envId))) return refuse(reply, 404, 'NO_STANDBY', 'No standby.')
      await patchStandby(envId, { drill_every_days: days, drill_reminded_at: null })
      await log(req, 'drill-schedule', { envId })
      return { data: { drill_every_days: days } }
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover/plan',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => ({ data: await planFailover(envId, body(req)) }))
    }
  )

  app.post<{ Params: { envId: string } }>(
    '/environments/:envId/failover',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => {
        const b = body(req)
        const run = await startFailover(envId, b, userId(req), {}, { ownSession: ownSession(req) })
        await log(req, b.drill === true ? 'drill' : b.primary_gone === true ? 'gone' : 'start', {
          run,
          envId,
          reason: b.primary_gone === true ? b.reason : null
        })
        return reply.code(202).send({ data: { run_id: run } })
      })
    }
  )

  app.put<{ Params: { envId: string } }>(
    '/environments/:envId/failover/schedule',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      return guarded(reply, async () => {
        const b = body(req)
        const plan = await planFailover(envId, {})
        if (String(b.confirm ?? '').trim() !== plan.confirm)
          throw new DataError('CONFIRM_MISMATCH', `Type the environment key (${plan.confirm}).`)
        const at = typeof b.at === 'string' ? Date.parse(b.at) : Number.NaN
        if (!Number.isFinite(at) || at < Date.now() + 60_000 || at > Date.now() + 90 * 86_400_000)
          throw new DataError(
            'BAD_SCHEDULE',
            'Pick a time between a minute and 90 days from now.',
            400
          )
        const sb = await readStandby(envId)
        if (!sb || !['ready', 'degraded'].includes(sb.status))
          throw new DataError('STANDBY_NOT_READY', 'Only a ready standby can be failed over to.')
        const iso = new Date(at).toISOString()
        await patchStandby(envId, { switch_back_at: iso, switch_back_by: userId(req) })
        await log(req, 'schedule', { envId })
        return { data: { at: iso } }
      })
    }
  )

  app.delete<{ Params: { envId: string } }>(
    '/environments/:envId/failover/schedule',
    admin,
    async (req, reply) => {
      const envId = envOf(req)
      if (!envId) return refuse(reply, 404, 'NOT_FOUND', 'No such environment.')
      await patchStandby(envId, { switch_back_at: null, switch_back_by: null })
      await log(req, 'unschedule', { envId })
      return { data: { at: null } }
    }
  )

  app.post<{ Params: { id: string } }>('/failover/runs/:id/resume', admin, async (req, reply) => {
    const id = idParam(req.params.id)
    if (!id) return refuse(reply, 404, 'NOT_FOUND', 'No such run.')
    return guarded(reply, async () => {
      const { readRun } = await import('../services/hub/data/runs.js')
      const run = await readRun(id)
      if (!run) throw new DataError('NOT_FOUND', 'No such run.', 404)
      if (run.kind === 'standby') await resumeStandby(id)
      else if (run.kind === 'standby_remove') await resumeRemove(id)
      else if (run.kind === 'failover' || run.kind === 'failover_drill')
        await resumeFailover(id, body(req), {}, { ownSession: ownSession(req) })
      else throw new DataError('NOT_RESUMABLE', 'Not a standby or failover run.')
      const b = body(req)
      await log(
        req,
        b.primary_gone === true
          ? 'resume-gone'
          : b.accept_loss === true
            ? 'resume-accept-loss'
            : 'resume',
        {
          run: id,
          envId: run.environment_id,
          reason:
            b.primary_gone === true
              ? b.reason
              : b.accept_loss === true
                ? `accepted losing up to ${Number(b.accept_loss_minutes)} minutes of writes`
                : null
        }
      )
      return reply.code(202).send({ data: { run_id: id } })
    })
  })

  app.post<{ Params: { id: string } }>('/failover/runs/:id/abandon', admin, async (req, reply) => {
    const id = idParam(req.params.id)
    if (!id) return refuse(reply, 404, 'NOT_FOUND', 'No such run.')
    return guarded(reply, async () => {
      const { readRun } = await import('../services/hub/data/runs.js')
      const run = await readRun(id)
      if (!run) throw new DataError('NOT_FOUND', 'No such run.', 404)
      await abandonFailover(id, body(req), userId(req))
      await log(req, 'abandon', { run: id, envId: run.environment_id })
      return reply.code(202).send({ data: { run_id: id } })
    })
  })

  if (app.cron) {
    app.cron.schedule(
      'hub-failover-tick',
      FAILOVER_TICK_CRON,
      async () => {
        const r = await failoverTick()
        if (r.degraded.length || r.started.length || r.reminded.length)
          app.log.info(
            `hub-failover-tick: ${r.degraded.length} standbys behind, ${r.reminded.length} drill reminders, ${r.started.length} scheduled failovers started`
          )
      },
      {
        quiet: true,
        idempotent: 'safe',
        description:
          'Every 5 minutes (Hub only) — reads each standby’s replication lag, marks standbys that fell behind, reminds when a failover drill is due and starts a scheduled failover.'
      }
    )
  }
}
