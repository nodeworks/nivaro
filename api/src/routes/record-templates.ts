import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { authenticate } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { TEMPLATES_SHARE } from '../services/core-permissions/records-workflow.js'
import { can } from '../services/permissions.js'
import { hasPermission } from '../services/special-permissions.js'

function parseJsonSafe(val: unknown): unknown {
  if (typeof val !== 'string') return val
  try {
    return JSON.parse(val)
  } catch {
    return val
  }
}

function formatTemplate(row: Record<string, unknown>) {
  return {
    ...row,
    data: parseJsonSafe(row.data),
    is_shared: !!row.is_shared
  }
}

/**
 * Templates a person may list and apply: their own, shared ones (to every role
 * when `role_id` is empty, else to that role), and ones aimed at their role.
 * An unshared template with no role is its creator's alone.
 */
export function visibleTemplates(userId: string, userRole: string | null | undefined) {
  return (qb: Knex.QueryBuilder) => {
    void qb.where({ created_by: userId }).orWhere((shared) => {
      void shared.where({ is_shared: 1 }).where((r) => {
        void r.whereNull('role_id')
        if (userRole) void r.orWhere({ role_id: userRole })
      })
    })
    if (userRole) void qb.orWhere({ role_id: userRole })
  }
}

/**
 * Who a non-admin may aim a template at (Low, security audit 2026-10-27):
 * themselves, or the people of their OWN role. Pushing pre-filled values
 * onto another role's forms, or onto every role, is an administrator's call.
 * Null = allowed.
 */
export function audienceRefusal(
  isAdmin: boolean,
  userRole: string | null | undefined,
  roleId: string | null | undefined,
  isShared: boolean
): string | null {
  if (isAdmin) return null
  const own = String(userRole ?? '').toUpperCase()
  if (roleId != null && roleId !== '' && String(roleId).toUpperCase() !== own) {
    return 'Only administrators can aim a template at another role'
  }
  if (isShared && (roleId == null || roleId === '')) {
    return 'Only administrators can share a template with every role — share it with your own role'
  }
  return null
}

/**
 * May aim a template at any role or every role: an administrator, or a holder of
 * core.templates.share (special permission; never made admin — the template's own collection
 * rules still apply to them).
 */
async function mayShareWidely(req: FastifyRequest): Promise<boolean> {
  if (req.isAdmin) return true
  return hasPermission(req.user, TEMPLATES_SHARE, req).catch(() => false)
}

export async function recordTemplatesRoutes(app: FastifyInstance) {
  // GET /record-templates?collection= — list templates across collections (own + shared + role-scoped)
  app.get('/', { preHandler: authenticate }, async (req, reply) => {
    const { collection } = req.query as { collection?: string }
    const userId = req.user!.id
    const userRole = req.user!.role

    const query = db('nivaro_record_templates')
      .where(visibleTemplates(userId, userRole))
      .orderBy('created_at', 'desc')

    if (collection) query.where({ collection })

    const rows = (await query) as Record<string, unknown>[]
    return reply.send({ data: rows.map(formatTemplate) })
  })

  // GET /record-templates/:collection — list templates for collection (own + shared + role-scoped)
  app.get('/:collection', { preHandler: authenticate }, async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const userId = req.user!.id
    const userRole = req.user!.role

    const rows = (await db('nivaro_record_templates')
      .where({ collection })
      .where(visibleTemplates(userId, userRole))
      .orderBy('created_at', 'desc')) as Record<string, unknown>[]

    return reply.send({ data: rows.map(formatTemplate) })
  })

  // POST /record-templates — create a template
  app.post('/', { preHandler: authenticate }, async (req, reply) => {
    const body = req.body as {
      collection: string
      name: string
      description?: string
      data: Record<string, unknown>
      role_id?: string | null
      is_shared?: boolean
    }

    if (!body.collection || !body.name || !body.data) {
      return reply.code(400).send({ error: 'collection, name, and data are required' })
    }
    const isAdmin = req.isAdmin ?? false
    if (!isAdmin) {
      if (/^(nivaro_|directus_)/i.test(body.collection)) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      if (!(await can(req.user!, 'create', body.collection))) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
    }
    const refused = audienceRefusal(
      await mayShareWidely(req),
      req.user!.role,
      body.role_id,
      !!body.is_shared
    )
    if (refused) return reply.code(403).send({ error: refused })

    const now = new Date()
    const [row] = await db('nivaro_record_templates')
      .insert({
        collection: body.collection,
        name: body.name,
        description: body.description ?? null,
        data: JSON.stringify(body.data),
        role_id: body.role_id ?? null,
        is_shared: body.is_shared ? 1 : 0,
        created_by: req.user!.id,
        created_at: now,
        updated_at: now
      })
      .returning('id')

    const insertedId = typeof row === 'object' ? row.id : row
    const created = (await db('nivaro_record_templates')
      .where({ id: insertedId })
      .first()) as Record<string, unknown>

    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_record_templates',
      item: String(insertedId),
      req
    })

    return reply.code(201).send({ data: formatTemplate(created) })
  })

  // PATCH /record-templates/:id — update (own or admin)
  app.patch('/:id', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }

    const existing = (await db('nivaro_record_templates').where({ id }).first()) as
      | Record<string, unknown>
      | undefined
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const isAdmin = req.isAdmin ?? false
    if (!isAdmin && existing.created_by !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const body = req.body as Partial<{
      name: string
      description: string | null
      data: Record<string, unknown>
      role_id: string | null
      is_shared: boolean
    }>

    const refused = audienceRefusal(
      await mayShareWidely(req),
      req.user!.role,
      'role_id' in body ? body.role_id : (existing.role_id as string | null),
      body.is_shared !== undefined ? body.is_shared : !!existing.is_shared
    )
    if (refused) return reply.code(403).send({ error: refused })

    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (body.name !== undefined) patch.name = body.name
    if ('description' in body) patch.description = body.description ?? null
    if (body.data !== undefined) patch.data = JSON.stringify(body.data)
    if ('role_id' in body) patch.role_id = body.role_id ?? null
    if (body.is_shared !== undefined) patch.is_shared = body.is_shared ? 1 : 0

    await db('nivaro_record_templates').where({ id }).update(patch)
    const updated = (await db('nivaro_record_templates').where({ id }).first()) as Record<
      string,
      unknown
    >

    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_record_templates',
      item: id,
      req
    })

    return reply.send({ data: formatTemplate(updated) })
  })

  // DELETE /record-templates/:id — delete (own or admin)
  app.delete('/:id', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }

    const existing = (await db('nivaro_record_templates').where({ id }).first()) as
      | Record<string, unknown>
      | undefined
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const isAdmin = req.isAdmin ?? false
    if (!isAdmin && existing.created_by !== req.user!.id) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    await db('nivaro_record_templates').where({ id }).delete()

    await logActivity({
      action: 'delete',
      user: req.user?.id,
      collection: 'nivaro_record_templates',
      item: id,
      req
    })

    return reply.code(204).send()
  })

  // POST /record-templates/:id/apply — return template data for merging into form state
  app.post('/:id/apply', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const userId = req.user!.id
    const userRole = req.user!.role

    const template = (await db('nivaro_record_templates')
      .where({ id })
      .where(visibleTemplates(userId, userRole))
      .first()) as Record<string, unknown> | undefined
    if (!template) return reply.code(404).send({ error: 'Not found' })

    const data = parseJsonSafe(template.data)
    return reply.send({ data })
  })
}
