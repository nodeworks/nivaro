import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { OPS_VIEW_HEALTH } from '../services/core-permissions/integrations-people-ops.js'
import { evaluateMonitor, type MonitorRow } from '../services/ops-monitors.js'

/**
 * Ops monitors CRUD + on-demand checks. Admin-only: monitor configs name
 * internal collections/URLs, and failures carry operational detail.
 */

const TYPES = [
  'freshness',
  'deploy_regression',
  'synthetic',
  'journey',
  'ssl_cert',
  'traffic',
  'realtime',
  'event_loop',
  'route_spike',
  'delivery_node'
] as const

function parseJsonSafe<T>(raw: unknown): T | null {
  if (raw == null || raw === '') return null
  if (typeof raw === 'object') return raw as T
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return null
  }
}

/** What core.ops.view_health opens here: reading monitors and their runs. */
const HOLDER_ROUTES = [/^GET \S*\/monitors\/?$/, /^GET \S*\/monitors\/:id\/runs$/]

/** A monitor's config as a holder (not an administrator) sees it: a journey's token masked. */
function holderConfig(config: unknown): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config
  const c = config as Record<string, unknown>
  return 'token' in c ? { ...c, token: c.token ? '••••••' : c.token } : c
}

export async function monitorRoutes(app: FastifyInstance): Promise<void> {
  // Administrators; holders of core.ops.view_health read monitors and runs (HOLDER_ROUTES).
  const viewHealth = requireAdminOrPermission(OPS_VIEW_HEALTH)
  app.addHook('preHandler', async function monitorsGate(req, reply) {
    const route = `${req.method} ${req.routeOptions.url ?? ''}`
    if (HOLDER_ROUTES.some((r) => r.test(route))) return viewHealth.call(this, req, reply)
    return requireAdmin(req, reply)
  })

  app.get('/', async (req) => {
    const rows = (await db('nivaro_monitors').orderBy('id', 'asc')) as MonitorRow[]
    return {
      data: rows.map((r) => ({
        ...r,
        config: req.isAdmin ? parseJsonSafe(r.config) : holderConfig(parseJsonSafe(r.config)),
        // The freeze cause (event_loop, while failing) — the rest of the state is evaluator memory.
        ...(r.type === 'event_loop'
          ? { causes: parseJsonSafe<{ causes?: unknown }>(r.state)?.causes ?? null }
          : {}),
        state: undefined
      }))
    }
  })

  /** Recent evaluations for one monitor (latency trend for synthetics). */
  app.get<{ Params: { id: string } }>('/:id/runs', async (req, reply) => {
    const row = (await db('nivaro_monitors').where('id', req.params.id).first()) as
      | MonitorRow
      | undefined
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const runs = await db('nivaro_job_runs')
      .where('kind', 'monitor')
      .where('job_id', `${row.type}:${row.name}`.slice(0, 200))
      .orderBy('id', 'desc')
      .limit(50)
      .select('id', 'status', 'started_at', 'duration_ms', 'outcome', 'error')
    return { data: runs }
  })

  app.post('/', async (req, reply) => {
    const b = req.body as { type?: string; name?: string; config?: unknown; is_active?: boolean }
    if (!TYPES.includes(b.type as (typeof TYPES)[number])) {
      return reply.code(400).send({ error: `type must be one of ${TYPES.join(', ')}` })
    }
    const name = String(b.name ?? '').trim()
    if (!name) return reply.code(400).send({ error: 'name is required' })
    const [inserted] = await db('nivaro_monitors')
      .insert({
        type: b.type,
        name: name.slice(0, 200),
        config: b.config ? JSON.stringify(b.config) : null,
        is_active: b.is_active !== false,
        created_by: req.user?.id ?? null,
        created_at: new Date(),
        updated_at: new Date()
      })
      .returning('id')
    const id = typeof inserted === 'object' ? (inserted as { id: number }).id : inserted
    await logActivity({
      action: 'monitor-create',
      user: req.user?.id,
      item: String(id),
      comment: `${b.type}: ${name}`,
      req
    })
    return reply.code(201).send({ data: { id } })
  })

  app.patch<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const row = await db('nivaro_monitors').where('id', req.params.id).first()
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const b = req.body as Record<string, unknown>
    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (typeof b.name === 'string' && b.name.trim()) patch.name = b.name.trim().slice(0, 200)
    if (b.config !== undefined) patch.config = b.config ? JSON.stringify(b.config) : null
    if (b.is_active !== undefined) patch.is_active = !!b.is_active
    // Config edits reset evaluator memory — a deploy-regression baseline
    // captured under the old thresholds must not judge the new ones.
    if (b.config !== undefined) patch.state = null
    await db('nivaro_monitors').where('id', row.id).update(patch)
    await logActivity({ action: 'monitor-update', user: req.user?.id, item: String(row.id), req })
    return { data: { id: row.id } }
  })

  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const row = await db('nivaro_monitors').where('id', req.params.id).first('id', 'name')
    if (!row) return reply.code(404).send({ error: 'Not found' })
    await db('nivaro_monitors').where('id', row.id).del()
    await logActivity({
      action: 'monitor-delete',
      user: req.user?.id,
      item: String(row.id),
      comment: String(row.name),
      req
    })
    return { data: { deleted: true } }
  })

  /** Extra failing-flip recipients beyond the creator. */
  app.get<{ Params: { id: string } }>('/:id/subscribers', async (req, reply) => {
    const row = await db('nivaro_monitors').where('id', req.params.id).first('id')
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const subs = await db('nivaro_monitor_subscribers as s')
      .leftJoin('nivaro_users as u', 'u.id', 's.user')
      .where('s.monitor_id', row.id)
      .orderBy('u.first_name', 'asc')
      .select('s.id', 's.user', 'u.first_name', 'u.last_name', 'u.email')
    return { data: subs }
  })

  app.post<{ Params: { id: string } }>('/:id/subscribers', async (req, reply) => {
    const row = await db('nivaro_monitors').where('id', req.params.id).first('id', 'name')
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const userId = String((req.body as { user?: string })?.user ?? '').trim()
    if (!userId) return reply.code(400).send({ error: 'user is required' })
    const exists = await db('nivaro_monitor_subscribers')
      .where({ monitor_id: row.id, user: userId })
      .first('id')
    if (!exists) {
      await db('nivaro_monitor_subscribers').insert({
        monitor_id: row.id,
        user: userId,
        created_at: new Date()
      })
      await logActivity({
        action: 'monitor-subscribe',
        user: req.user?.id,
        item: String(row.id),
        comment: `${row.name} → ${userId}`,
        req
      })
    }
    return reply.code(201).send({ data: { subscribed: true } })
  })

  app.delete<{ Params: { id: string; userId: string } }>(
    '/:id/subscribers/:userId',
    async (req, reply) => {
      const row = await db('nivaro_monitors').where('id', req.params.id).first('id', 'name')
      if (!row) return reply.code(404).send({ error: 'Not found' })
      await db('nivaro_monitor_subscribers')
        .where({ monitor_id: row.id, user: req.params.userId })
        .del()
      await logActivity({
        action: 'monitor-unsubscribe',
        user: req.user?.id,
        item: String(row.id),
        comment: `${row.name} → ${req.params.userId}`,
        req
      })
      return { data: { deleted: true } }
    }
  )

  /** Evaluate now — the create-form's "test this" and the row's refresh. */
  app.post<{ Params: { id: string } }>('/:id/check', async (req, reply) => {
    const row = (await db('nivaro_monitors').where('id', req.params.id).first()) as
      | MonitorRow
      | undefined
    if (!row) return reply.code(404).send({ error: 'Not found' })
    const result = await evaluateMonitor(row, app)
    return { data: result }
  })
}
