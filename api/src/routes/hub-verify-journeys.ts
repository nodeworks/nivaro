import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { logActivity } from '../services/activity.js'
import { hubRequireAdmin, hubRequireAuth } from '../services/hub/api/gate.js'
import { idParam } from '../services/hub/apps.js'
import { hubModeEnabled } from '../services/hub/mode.js'
import {
  MAX_JOURNEYS_PER_ENV,
  validateJourney,
  writeSteps
} from '../services/hub/verify/journey-steps.js'
import {
  createJourney,
  deleteJourney,
  envIsProduction,
  executeJourneyRun,
  type Journey,
  JourneyError,
  journeyTick,
  journeyTrends,
  listJourneyRuns,
  listJourneys,
  queueManualJourneyRun,
  readJourney,
  readJourneyRun,
  runShotKey,
  updateJourney
} from '../services/hub/verify/journeys.js'

/**
 * Hub browser journeys (mounted under /api/hub, hub mode only; services/hub/verify/journeys.ts):
 *
 *   GET    /verify/journeys                          every journey the caller may see + its trend
 *   GET    /environments/:envId/journeys             an environment's journeys, trends, recent runs
 *   POST   /environments/:envId/journeys             admin: add a journey (≤ 5 per environment)
 *   PUT    /journeys/:id                             admin: save a journey
 *   DELETE /journeys/:id                             admin: remove it (with its runs and pictures)
 *   POST   /journeys/:id/run                         admin: run it now (202 {run_id})
 *   GET    /journeys/:id/runs                        its recent runs
 *   GET    /journey-runs/:id                         one run, step by step
 *   GET    /journey-runs/:id/screenshots/:n          one of its pictures (image/jpeg)
 *
 * Reads: administrators see every app, an app's owners their own (anything else answers 404 —
 * the pictures too). Every write is admin-only and logged. A journey with a fill or submit step on
 * a production environment is refused (409 JOURNEY_WRITES_ON_PRODUCTION) unless it is marked
 * writes allowed with a reason.
 */

type Body = Record<string, unknown>

const body = (req: FastifyRequest): Body => {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {}
}

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ error, code })
}

const notFound = (reply: FastifyReply) => fail(reply, 404, 'NOT_FOUND', 'Not found')
const userId = (req: FastifyRequest) => String(req.user?.id ?? '')

async function readableAppIds(req: FastifyRequest): Promise<number[] | null> {
  if (req.isAdmin) return null
  const rows = (await db('nivaro_hub_app_owners')
    .where({ user_id: userId(req) })
    .select('app_id')) as Array<{ app_id: number }>
  return rows.map((r) => Number(r.app_id))
}

async function canRead(req: FastifyRequest, appId: number): Promise<boolean> {
  const ids = await readableAppIds(req)
  return !ids || ids.includes(appId)
}

async function readableEnv(req: FastifyRequest): Promise<Record<string, unknown> | null> {
  const id = idParam((req.params as { envId?: string }).envId)
  if (id === null) return null
  const row = (await db('nivaro_hub_environments').where({ id }).first()) as
    | Record<string, unknown>
    | undefined
  if (!row || !(await canRead(req, Number(row.app_id)))) return null
  return row
}

async function readableJourney(req: FastifyRequest): Promise<Journey | null> {
  const id = idParam((req.params as { id?: string }).id)
  const j = id === null ? null : await readJourney(id)
  if (!j || !(await canRead(req, j.app_id))) return null
  return j
}

function refusal(reply: FastifyReply, err: unknown) {
  if (err instanceof JourneyError) return fail(reply, err.status, err.code, err.message)
  throw err
}

function summary(j: Journey): string {
  const when = [
    j.after_deploys ? 'after deploys' : null,
    j.schedule_minutes ? `every ${j.schedule_minutes} min` : null
  ]
    .filter(Boolean)
    .join(' and ')
  return `${j.name}: ${j.steps.length} steps, ${when}${j.enabled ? '' : ' (off)'}${
    j.writes_allowed ? `, writes allowed (${j.writes_reason ?? ''})` : ''
  }`.slice(0, 1000)
}

/**
 * Whether journeys can run on this Hub and how: no Chromium here, the sandbox required and
 * available, refused (no sandbox, no opt-in), or running with reduced isolation (opt-in).
 */
async function browserState(): Promise<{
  available: boolean
  sandbox: 'required' | 'refused' | 'unsandboxed_allowed'
  runs_as: 'nobody' | 'hub' | null
  /** namespace = Chromium's own; suid = the image's SUID helper; null = none here. */
  kind: 'namespace' | 'suid' | null
}> {
  try {
    const { journeyIsolation } = await import('../services/hub/verify/journey-child.js')
    const iso = await journeyIsolation()
    if (!iso) return { available: false, sandbox: 'required', runs_as: null, kind: null }
    return {
      available: true,
      sandbox: !iso.sandbox
        ? 'refused'
        : iso.unsandboxedAllowed
          ? 'unsandboxed_allowed'
          : 'required',
      runs_as: iso.runsAs,
      kind: iso.kind
    }
  } catch {
    return { available: false, sandbox: 'required', runs_as: null, kind: null }
  }
}

export async function hubVerifyJourneyRoutes(app: FastifyInstance): Promise<void> {
  if (!hubModeEnabled()) return

  if (app.cron) {
    app.cron.schedule(
      'hub-verify-journeys',
      '* * * * *',
      async () => {
        const r = await journeyTick()
        if (r.errors.length) throw new Error(`hub-verify-journeys: ${r.errors.join('; ')}`)
      },
      {
        quiet: true,
        idempotent: 'unsafe',
        description:
          'Every minute (Hub only) — queues browser journey runs after each deploy, move and shared upgrade and on each journey’s schedule, runs the due ones in a headless browser where this Hub has Chromium (nivaro_hub_journey_runs), alerts on failure, and removes runs older than 30 days.'
      }
    )
  }

  app.get('/verify/journeys', { preHandler: hubRequireAuth }, async (req) => {
    const ids = await readableAppIds(req)
    const q = db('nivaro_hub_journeys').select('environment_id')
    if (ids) q.whereIn('app_id', ids.length ? ids : [-1])
    const envIds = [
      ...new Set(
        ((await q) as Array<{ environment_id: number }>).map((r) => Number(r.environment_id))
      )
    ]
    const journeys = await listJourneys(envIds)
    return {
      data: {
        journeys,
        trends: await journeyTrends(journeys.map((j) => j.id))
      }
    }
  })

  app.get('/environments/:envId/journeys', { preHandler: hubRequireAuth }, async (req, reply) => {
    const env = await readableEnv(req)
    if (!env) return notFound(reply)
    const envId = Number(env.id)
    const journeys = await listJourneys([envId])
    return {
      data: {
        production: await envIsProduction(envId),
        max_journeys: MAX_JOURNEYS_PER_ENV,
        browser: await browserState(),
        journeys,
        trends: await journeyTrends(journeys.map((j) => j.id)),
        runs: await listJourneyRuns({ envIds: [envId], limit: 30 })
      }
    }
  })

  app.post('/environments/:envId/journeys', { preHandler: hubRequireAdmin }, async (req, reply) => {
    const env = await readableEnv(req)
    if (!env) return notFound(reply)
    const input = validateJourney(body(req))
    if ('error' in input) return fail(reply, 400, 'BAD_JOURNEY', input.error)
    try {
      const j = await createJourney(
        { id: Number(env.id), app_id: Number(env.app_id) },
        input,
        userId(req)
      )
      await logActivity({
        action: 'hub-journey-create',
        user: userId(req),
        collection: 'nivaro_hub_journeys',
        item: String(j.id),
        comment: `${env.key}: ${summary(j)}`,
        req
      })
      return reply.code(201).send({ data: j })
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.put('/journeys/:id', { preHandler: hubRequireAdmin }, async (req, reply) => {
    const prev = await readableJourney(req)
    if (!prev) return notFound(reply)
    const input = validateJourney(body(req))
    if ('error' in input) return fail(reply, 400, 'BAD_JOURNEY', input.error)
    try {
      const j = await updateJourney(prev, input, userId(req))
      await logActivity({
        action: 'hub-journey-save',
        user: userId(req),
        collection: 'nivaro_hub_journeys',
        item: String(j.id),
        comment: summary(j),
        req
      })
      if (j.writes_allowed && !(prev.writes_allowed && prev.writes_reason === j.writes_reason))
        await logActivity({
          action: 'hub-journey-writes-allowed',
          user: userId(req),
          collection: 'nivaro_hub_journeys',
          item: String(j.id),
          comment:
            `${j.name}: ${writeSteps(j.steps)} typing/submit steps allowed — ${j.writes_reason ?? ''}`.slice(
              0,
              1000
            ),
          req
        })
      return { data: j }
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.delete('/journeys/:id', { preHandler: hubRequireAdmin }, async (req, reply) => {
    const j = await readableJourney(req)
    if (!j) return notFound(reply)
    await deleteJourney(j.id)
    await logActivity({
      action: 'hub-journey-delete',
      user: userId(req),
      collection: 'nivaro_hub_journeys',
      item: String(j.id),
      comment: j.name,
      req
    })
    return { data: { deleted: true } }
  })

  app.post('/journeys/:id/run', { preHandler: hubRequireAdmin }, async (req, reply) => {
    const j = await readableJourney(req)
    if (!j) return notFound(reply)
    // One waiting or running run per journey: each is a whole browser.
    const busy = await db('nivaro_hub_journey_runs')
      .where({ journey_id: j.id })
      .whereIn('status', ['queued', 'running'])
      .first('id')
    if (busy)
      return fail(reply, 409, 'JOURNEY_RUN_BUSY', 'This journey is already waiting or running')
    const runId = await queueManualJourneyRun(j, userId(req))
    await logActivity({
      action: 'hub-journey-run',
      user: userId(req),
      collection: 'nivaro_hub_journey_runs',
      item: String(runId),
      comment: `${j.name}: run by hand`,
      req
    })
    // Runs now in the background when this process has a browser and a free slot; otherwise the
    // minute tick picks it up (one claim wins).
    setImmediate(() => {
      void executeJourneyRun(runId, { now: () => Date.now() }).catch((err) =>
        req.log.warn({ err, runId }, 'hub journey run failed to start')
      )
    })
    return reply.code(202).send({ data: { run_id: runId } })
  })

  app.get('/journeys/:id/runs', { preHandler: hubRequireAuth }, async (req, reply) => {
    const j = await readableJourney(req)
    if (!j) return notFound(reply)
    const limit = Number((req.query as { limit?: string } | undefined)?.limit ?? 30)
    return {
      data: await listJourneyRuns({
        journeyIds: [j.id],
        limit: Number.isFinite(limit) ? limit : 30
      })
    }
  })

  app.get('/journey-runs/:id', { preHandler: hubRequireAuth }, async (req, reply) => {
    const id = idParam((req.params as { id: string }).id)
    const run = id === null ? null : await readJourneyRun(id)
    if (!run || !(await canRead(req, run.app_id))) return notFound(reply)
    return { data: run }
  })

  app.get(
    '/journey-runs/:id/screenshots/:n',
    { preHandler: hubRequireAuth, compress: false },
    async (req, reply) => {
      const p = req.params as { id: string; n: string }
      const id = idParam(p.id)
      const n = /^\d{1,3}$/.test(p.n) ? Number(p.n) : -1
      const run = id === null ? null : await readJourneyRun(id)
      if (!run || !(await canRead(req, run.app_id))) return notFound(reply)
      const key = await runShotKey(run.id, n)
      if (!key) return notFound(reply)
      let buf: Buffer
      try {
        buf = await (await import('../services/storage/index.js')).getStorage().get(key)
      } catch {
        return notFound(reply)
      }
      return reply
        .header('Content-Type', 'image/jpeg')
        .header('Content-Disposition', 'inline')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', 'sandbox')
        .header('Cache-Control', 'private, no-store')
        .send(buf)
    }
  )
}
