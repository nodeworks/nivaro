import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { SYNC_JOBS_RUN } from '../services/core-permissions/integrations-people-ops.js'
import { perAppJobs } from '../services/deployment-mode.js'
import { readsCollectionsInFull } from '../services/ops-permission-gates.js'
import {
  announceScheduleChange,
  type DesiredSchedule,
  reconcile,
  registerScheduleResync
} from '../services/row-schedules.js'
import { runSyncJob, type SyncJobRow, type SyncStats } from '../services/sync-engine.js'

// ─── Helpers ────────────────────────────────────────────────────────────────

const DIRECTIONS = new Set(['pull', 'push'])
const CONFLICT_STRATEGIES = new Set(['newest-wins', 'source-wins', 'manual'])

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

function toJsonStr(v: unknown): string | null {
  if (v == null) return null
  return typeof v === 'string' ? v : JSON.stringify(v)
}

function serialize(row: SyncJobRow) {
  return {
    id: row.id,
    name: row.name,
    direction: row.direction,
    external_api: row.external_api,
    collection: row.collection,
    endpoint_path: row.endpoint_path,
    field_mapping: parseJson<Record<string, unknown>>(row.field_mapping),
    conflict_strategy: row.conflict_strategy,
    schedule: row.schedule,
    id_field: row.id_field,
    external_id_field: row.external_id_field,
    is_active: !!row.is_active,
    last_run_at: row.last_run_at,
    last_run_status: row.last_run_status,
    last_run_stats: parseJson<SyncStats>(row.last_run_stats),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
}

function validateBody(body: Record<string, unknown>, partial: boolean): string | null {
  if (!partial) {
    for (const f of ['name', 'direction', 'external_api', 'collection', 'endpoint_path']) {
      if (body[f] == null || body[f] === '') return `${f} is required`
    }
  }
  if (body.direction !== undefined && !DIRECTIONS.has(String(body.direction))) {
    return 'direction must be "pull" or "push"'
  }
  if (
    body.conflict_strategy !== undefined &&
    !CONFLICT_STRATEGIES.has(String(body.conflict_strategy))
  ) {
    return 'conflict_strategy must be newest-wins, source-wins or manual'
  }
  if (body.collection !== undefined && /^nivaro_/i.test(String(body.collection))) {
    return 'System collections (nivaro_*) cannot be synced'
  }
  return null
}

// ─── Cron wiring ────────────────────────────────────────────────────────────

const cronId = (jobId: number) => `sync-job-${jobId}`

function scheduleJob(app: FastifyInstance, job: Pick<SyncJobRow, 'id' | 'schedule' | 'is_active'>) {
  if (!app.cron) return
  app.cron.unschedule(cronId(job.id))
  if (!job.schedule || !job.is_active) return
  try {
    app.cron.schedule(cronId(job.id), job.schedule, async () => {
      try {
        await runSyncJob(job.id)
      } catch (err) {
        app.log.error({ err, syncJobId: job.id }, 'Scheduled sync job failed')
      }
    })
  } catch (err) {
    app.log.warn({ err, syncJobId: job.id }, 'Invalid cron expression for sync job')
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

registerScheduleResync('sync-jobs', async (app) => {
  const jobs = (await db('nivaro_sync_jobs')
    .whereNotNull('schedule')
    .where({ is_active: true })
    .select('id', 'schedule')) as Array<{ id: number; schedule: string }>
  const desired = new Map<string, DesiredSchedule>()
  for (const job of jobs) {
    if (!String(job.schedule ?? '').trim()) continue
    desired.set(cronId(job.id), {
      expression: job.schedule,
      run: async () => {
        try {
          await runSyncJob(job.id)
        } catch (err) {
          app.log.error({ err, syncJobId: job.id }, 'Scheduled sync job failed')
        }
      }
    })
  }
  return reconcile(app, 'sync-job-', desired)
})

/** A job a holder of core.sync_jobs.run may start: a push that never writes back. */
export function holderMayRun(
  row: Pick<SyncJobRow, 'direction' | 'id_field' | 'external_id_field'>
) {
  const set = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  return (
    String(row.direction ?? '').toLowerCase() === 'push' &&
    !set(row.id_field) &&
    !set(row.external_id_field)
  )
}

/** What core.sync_jobs.run opens: the list, one job, and Run now. The rest stays admin-only. */
const HOLDER_ROUTES = [
  /^GET \S*\/sync-jobs\/?$/,
  /^GET \S*\/sync-jobs\/:id$/,
  /^POST \S*\/sync-jobs\/:id\/run$/
]

export async function syncJobsRoutes(app: FastifyInstance) {
  // Administrators; holders of core.sync_jobs.run reach HOLDER_ROUTES for jobs whose collection
  // they read in full — every row, every field: a push job sends whole records to the partner
  // (a holder is not an administrator).
  const holderGate = requireAdminOrPermission(SYNC_JOBS_RUN)
  app.addHook('preHandler', async function syncJobsGate(req, reply) {
    const route = `${req.method} ${req.routeOptions.url ?? ''}`
    if (HOLDER_ROUTES.some((r) => r.test(route))) return holderGate.call(this, req, reply)
    return requireAdmin(req, reply)
  })
  const reaches = async (req: FastifyRequest, row: SyncJobRow | undefined): Promise<boolean> =>
    !!row && (req.isAdmin === true || readsCollectionsInFull(req.user, [row.collection]))
  // Other processes on this database follow a schedule change.
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'GET' && reply.statusCode < 400 && !/\/run(\/|$|\?)/.test(req.url))
      announceScheduleChange('sync-jobs')
  })

  // Register schedules for existing active jobs at startup. Not on a Hub shared deployment:
  // there is no database outside an app, and each app's jobs are bound to it by the sync-jobs
  // resync when the app becomes ready (services/row-schedules.ts registerRowScheduleLifecycle).
  app.addHook('onReady', async () => {
    if (perAppJobs()) return
    try {
      const jobs = (await db('nivaro_sync_jobs')
        .whereNotNull('schedule')
        .where({ is_active: true })) as SyncJobRow[]
      for (const job of jobs) scheduleJob(app, job)
      if (jobs.length) app.log.info(`Scheduled ${jobs.length} sync job(s)`)
    } catch (err) {
      app.log.warn({ err }, 'Could not register sync job schedules')
    }
  })

  // List
  app.get('/', async (req) => {
    const rows = (await db('nivaro_sync_jobs').orderBy('name', 'asc')) as SyncJobRow[]
    if (req.isAdmin) return { data: rows.map(serialize) }
    const mine: SyncJobRow[] = []
    for (const row of rows) if (await reaches(req, row)) mine.push(row)
    return { data: mine.map(serialize) }
  })

  // Single (includes parsed last_run_stats)
  app.get<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const row = (await db('nivaro_sync_jobs')
      .where({ id: Number(req.params.id) })
      .first()) as SyncJobRow | undefined
    if (!row || !(await reaches(req, row))) return reply.code(404).send({ error: 'Not found' })
    return { data: serialize(row) }
  })

  // Create
  app.post<{
    Body: {
      name: string
      direction: 'pull' | 'push'
      external_api: number
      collection: string
      endpoint_path: string
      field_mapping?: Record<string, unknown> | null
      conflict_strategy?: string
      schedule?: string | null
      id_field?: string | null
      external_id_field?: string | null
      is_active?: boolean
    }
  }>('/', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const err = validateBody(body, false)
    if (err) return reply.code(400).send({ error: err })

    const now = new Date()
    const [inserted] = await db('nivaro_sync_jobs')
      .insert({
        name: req.body.name,
        direction: req.body.direction,
        external_api: req.body.external_api,
        collection: req.body.collection,
        endpoint_path: req.body.endpoint_path,
        field_mapping: toJsonStr(req.body.field_mapping ?? null),
        conflict_strategy: req.body.conflict_strategy ?? 'newest-wins',
        schedule: req.body.schedule || null,
        id_field: req.body.id_field || null,
        external_id_field: req.body.external_id_field || null,
        is_active: req.body.is_active ?? true,
        created_by: req.user?.id ?? null,
        created_at: now,
        updated_at: now
      })
      .returning('*')

    const row =
      inserted && typeof inserted === 'object'
        ? (inserted as SyncJobRow)
        : ((await db('nivaro_sync_jobs')
            .where({ id: inserted as number })
            .first()) as SyncJobRow)

    scheduleJob(app, row)

    await logActivity({
      action: 'create',
      collection: 'nivaro_sync_jobs',
      item: String(row.id),
      user: req.user?.id,
      req
    })
    return reply.code(201).send({ data: serialize(row) })
  })

  // Update
  app.patch<{
    Params: { id: string }
    Body: Partial<{
      name: string
      direction: 'pull' | 'push'
      external_api: number
      collection: string
      endpoint_path: string
      field_mapping: Record<string, unknown> | null
      conflict_strategy: string
      schedule: string | null
      id_field: string | null
      external_id_field: string | null
      is_active: boolean
    }>
  }>('/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const existing = (await db('nivaro_sync_jobs').where({ id }).first()) as SyncJobRow | undefined
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const b = req.body ?? {}
    const err = validateBody(b as Record<string, unknown>, true)
    if (err) return reply.code(400).send({ error: err })

    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (b.name !== undefined) patch.name = b.name
    if (b.direction !== undefined) patch.direction = b.direction
    if (b.external_api !== undefined) patch.external_api = b.external_api
    if (b.collection !== undefined) patch.collection = b.collection
    if (b.endpoint_path !== undefined) patch.endpoint_path = b.endpoint_path
    if (b.field_mapping !== undefined) patch.field_mapping = toJsonStr(b.field_mapping)
    if (b.conflict_strategy !== undefined) patch.conflict_strategy = b.conflict_strategy
    if (b.schedule !== undefined) patch.schedule = b.schedule || null
    if (b.id_field !== undefined) patch.id_field = b.id_field || null
    if (b.external_id_field !== undefined) patch.external_id_field = b.external_id_field || null
    if (b.is_active !== undefined) patch.is_active = b.is_active

    await db('nivaro_sync_jobs').where({ id }).update(patch)
    const row = (await db('nivaro_sync_jobs').where({ id }).first()) as SyncJobRow

    scheduleJob(app, row)

    await logActivity({
      action: 'update',
      collection: 'nivaro_sync_jobs',
      item: String(id),
      user: req.user?.id,
      req
    })
    return { data: serialize(row) }
  })

  // Delete
  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const deleted = await db('nivaro_sync_jobs').where({ id }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })

    if (app.cron) app.cron.unschedule(cronId(id))

    await logActivity({
      action: 'delete',
      collection: 'nivaro_sync_jobs',
      item: String(id),
      user: req.user?.id,
      req
    })
    return { data: { success: true } }
  })

  // Run now — fire-and-forget
  app.post<{ Params: { id: string } }>('/:id/run', async (req, reply) => {
    const id = Number(req.params.id)
    const row = (await db('nivaro_sync_jobs').where({ id }).first()) as SyncJobRow | undefined
    if (!row || !(await reaches(req, row))) return reply.code(404).send({ error: 'Not found' })
    // A holder of core.sync_jobs.run (not an administrator) runs only jobs that never write: a
    // push with no write-back (neither id_field nor external_id_field set — a push with both
    // stores the partner's id back on each record). A pull, a both-ways job or a write-back push
    // writes records as the system, past the holder's row filters and field lists: admin only.
    if (req.isAdmin !== true && !holderMayRun(row))
      return reply.code(403).send({
        error: 'This job writes records here, so only an administrator can run it.',
        code: 'SYNC_JOB_ADMIN_ONLY'
      })

    runSyncJob(id).catch((err) => {
      app.log.error({ err, syncJobId: id }, 'Manual sync job run failed')
    })

    await logActivity({
      action: 'run',
      collection: 'nivaro_sync_jobs',
      item: String(id),
      user: req.user?.id,
      req
    })
    return reply.code(202).send({ data: { started: true } })
  })
}
