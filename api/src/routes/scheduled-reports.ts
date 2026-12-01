import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { REPORTS_SCHEDULE } from '../services/core-permissions/admin-abilities.js'
import { can } from '../services/permissions.js'
import { canUserReadQueue } from '../services/queue-access.js'
import { resyncAfterWrites } from '../services/row-schedules.js'
import { runScheduledReport, type ScheduledReport } from '../services/scheduled-reports.js'
import type { User } from '../types.js'

function toJson(v: unknown): string | null {
  if (v == null) return null
  return typeof v === 'string' ? v : JSON.stringify(v)
}

function parse(raw: unknown): unknown {
  if (raw == null || typeof raw !== 'string') return raw ?? null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function format(row: ScheduledReport) {
  return {
    ...row,
    filters: parse(row.filters),
    fields: parse(row.fields),
    recipients: parse(row.recipients) ?? [],
    is_active: !!row.is_active
  }
}

const CRON_RE = /^(\S+\s+){4}\S+$/

const sameId = (a: unknown, b: unknown) =>
  !!a && !!b && String(a).toUpperCase() === String(b).toUpperCase()

/** A holder of "Schedule reports" reaches only the schedules they made. */
function notOwn(req: FastifyRequest, row: { created_by?: unknown } | undefined): boolean {
  return !!row && !req.isAdmin && !sameId(row.created_by, req.user?.id)
}

/**
 * Recipients a holder (not an administrator) may name: themselves and people they can see in
 * the directory (read as them through the items service). Null = every address is fine.
 */
async function recipientRefusal(req: FastifyRequest, list: unknown): Promise<string | null> {
  if (req.isAdmin || !Array.isArray(list)) return null
  const wanted = [...new Set(list.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
  const own = String(req.user?.email ?? '').toLowerCase()
  const others = wanted.filter((e) => e !== own)
  if (others.length === 0) return null
  let seen = new Set<string>()
  try {
    const { readItems } = await import('../services/items.js')
    const res = (await readItems(req.user as User, 'nivaro_users', {
      fields: ['id', 'email'],
      filter: { email: { _in: others } },
      limit: others.length + 1,
      count: false
    })) as { data?: Array<{ email?: string | null }> }
    seen = new Set((res.data ?? []).map((u) => String(u.email ?? '').toLowerCase()))
  } catch {
    // The directory is closed to them: only their own address.
  }
  const unknown = others.filter((e) => !seen.has(e))
  return unknown.length
    ? `You can send reports only to people you can see: ${unknown.slice(0, 5).join(', ')}`
    : null
}

/** What a holder may report on: a collection they can read, a queue they can open; never the
 *  operations brief. Null = fine (administrators always). */
async function subjectRefusal(
  req: FastifyRequest,
  type: string,
  collection: unknown,
  queueId: unknown
): Promise<string | null> {
  if (req.isAdmin) return null
  if (type === 'ops_brief') return 'The operations brief is for administrators'
  if (type === 'queue') {
    const queue = queueId
      ? await db('nivaro_queues')
          .where({ id: String(queueId) })
          .first()
      : null
    return queue && canUserReadQueue(queue, req.user as User, false)
      ? null
      : 'You cannot open this queue'
  }
  const c = String(collection ?? '')
  if (!c || c.startsWith('nivaro_') || !(await can(req.user as User, 'read', c).catch(() => false)))
    return 'You cannot read this collection'
  return null
}

const typeOf = (v: unknown) =>
  v === 'queue' ? 'queue' : v === 'ops_brief' ? 'ops_brief' : 'collection'

export async function scheduledReportsRoutes(app: FastifyInstance) {
  // A saved, edited or removed schedule takes effect at once, on every process.
  resyncAfterWrites(app, 'scheduled-reports')
  // Administrators, and holders of "Schedule reports" for their own schedules (rows read as
  // them when it runs: services/scheduled-reports.ts).
  app.addHook('preHandler', requireAdminOrPermission(REPORTS_SCHEDULE))

  app.get('/', async (req, reply) => {
    const q = db<ScheduledReport>('nivaro_scheduled_reports').orderBy('name')
    if (!req.isAdmin) q.where('created_by', String(req.user?.id ?? '__none__'))
    const rows = (await q) as ScheduledReport[]
    return reply.send({ data: rows.map(format) })
  })

  app.post('/', async (req, reply) => {
    const b = req.body as Record<string, unknown>
    if (!b.name || !b.cron_schedule || !Array.isArray(b.recipients) || b.recipients.length === 0) {
      return reply.code(400).send({ error: 'name, cron_schedule and recipients are required' })
    }
    if (!CRON_RE.test(String(b.cron_schedule))) {
      return reply.code(400).send({ error: 'cron_schedule must be a 5-part cron expression' })
    }
    const type = typeOf(b.report_type)
    if (type === 'collection' && !b.collection) {
      return reply.code(400).send({ error: 'collection is required for collection reports' })
    }
    if (type === 'queue' && !b.queue_id) {
      return reply.code(400).send({ error: 'queue_id is required for queue reports' })
    }
    const refusal =
      (await subjectRefusal(req, type, b.collection, b.queue_id)) ??
      (await recipientRefusal(req, b.recipients))
    if (refusal) return reply.code(403).send({ error: refusal, code: 'FORBIDDEN' })
    const [idRow] = await db('nivaro_scheduled_reports')
      .insert({
        name: b.name,
        report_type: type,
        collection: (b.collection as string) ?? null,
        queue_id: (b.queue_id as string) ?? null,
        filters: toJson(b.filters),
        fields: toJson(b.fields),
        recipients: JSON.stringify(b.recipients),
        cron_schedule: b.cron_schedule,
        orientation: b.orientation === 'landscape' ? 'landscape' : 'portrait',
        row_limit: Math.min(500, Math.max(1, Number(b.row_limit) || 100)),
        is_active: b.is_active !== false,
        created_by: req.user?.id ?? null,
        created_at: new Date(),
        updated_at: new Date()
      })
      .returning('id')
    const id = typeof idRow === 'object' ? (idRow as { id: number }).id : idRow
    const row = (await db<ScheduledReport>('nivaro_scheduled_reports')
      .where({ id })
      .first()) as ScheduledReport
    await logActivity({
      action: 'create',
      collection: 'nivaro_scheduled_reports',
      item: String(id),
      user: req.user?.id,
      req
    })
    return reply.code(201).send({ data: format(row) })
  })

  app.patch('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const b = req.body as Record<string, unknown>
    const before = (await db<ScheduledReport>('nivaro_scheduled_reports').where({ id }).first()) as
      | ScheduledReport
      | undefined
    if (!before || notOwn(req, before)) return reply.code(404).send({ error: 'Not found' })
    const u: Record<string, unknown> = { updated_at: new Date() }
    for (const k of ['name', 'collection', 'queue_id', 'cron_schedule', 'orientation'] as const) {
      if (b[k] !== undefined) u[k] = b[k]
    }
    if (b.cron_schedule !== undefined && !CRON_RE.test(String(b.cron_schedule))) {
      return reply.code(400).send({ error: 'cron_schedule must be a 5-part cron expression' })
    }
    if (b.report_type !== undefined) u.report_type = typeOf(b.report_type)
    if (b.filters !== undefined) u.filters = toJson(b.filters)
    if (b.fields !== undefined) u.fields = toJson(b.fields)
    if (b.recipients !== undefined) u.recipients = JSON.stringify(b.recipients)
    if (b.row_limit !== undefined)
      u.row_limit = Math.min(500, Math.max(1, Number(b.row_limit) || 100))
    if (b.is_active !== undefined) u.is_active = !!b.is_active
    if (!req.isAdmin) {
      // The schedule as it would stand after this change, judged as the holder.
      const after = { ...before, ...u } as ScheduledReport & Record<string, unknown>
      const refusal =
        (await subjectRefusal(req, typeOf(after.report_type), after.collection, after.queue_id)) ??
        (b.recipients !== undefined ? await recipientRefusal(req, b.recipients) : null)
      if (refusal) return reply.code(403).send({ error: refusal, code: 'FORBIDDEN' })
    }
    await db('nivaro_scheduled_reports').where({ id }).update(u)
    const row = (await db<ScheduledReport>('nivaro_scheduled_reports').where({ id }).first()) as
      | ScheduledReport
      | undefined
    if (!row) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'update',
      collection: 'nivaro_scheduled_reports',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.send({ data: format(row) })
  })

  app.delete('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!req.isAdmin) {
      const row = await db('nivaro_scheduled_reports').where({ id }).first('created_by')
      if (!row || notOwn(req, row)) return reply.code(404).send({ error: 'Not found' })
    }
    await db('nivaro_scheduled_reports').where({ id }).delete()
    await logActivity({
      action: 'delete',
      collection: 'nivaro_scheduled_reports',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })

  // Send now — same path the cron takes
  app.post('/:id/run', async (req, reply) => {
    const row = (await db<ScheduledReport>('nivaro_scheduled_reports')
      .where({ id: (req.params as { id: string }).id })
      .first()) as ScheduledReport | undefined
    if (!row || notOwn(req, row)) return reply.code(404).send({ error: 'Not found' })
    try {
      const result = await runScheduledReport(row)
      await logActivity({
        action: 'scheduled-report-run',
        collection: 'nivaro_scheduled_reports',
        item: String(row.id),
        user: req.user?.id,
        comment: result.error ?? `sent to ${result.sent}`,
        req
      })
      if (result.error) return reply.code(400).send({ error: result.error })
      return reply.send({ data: result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Run failed'
      await db('nivaro_scheduled_reports')
        .where({ id: row.id })
        .update({ last_run_at: new Date(), last_run_status: `error: ${msg.slice(0, 400)}` })
      return reply.code(500).send({ error: msg })
    }
  })
}
