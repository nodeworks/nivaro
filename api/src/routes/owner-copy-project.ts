import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { markConfigRead } from '../services/config-live.js'
import { PIPELINES_EDIT_OWNER_MATRIX } from '../services/core-permissions/records-workflow.js'
import { announceOwnerChange, ownerChangeBaseline } from '../services/owner-change-live.js'
import {
  type CopyFilter,
  type CopyMode,
  type CopyPlan,
  type CopyRequest,
  copyPlanEmpty,
  copyPlanHash,
  planOwnerCopy
} from '../services/owner-copy-plan.js'
import {
  applyOwnerCopy,
  loadOwnerCopyContext,
  namesForPlan,
  type OwnerCopyContext,
  OwnerCopyStaleError
} from '../services/owner-copy-project-db.js'
import { snapshotOwnerMatrixVersion } from '../services/owner-matrix-versions.js'
import { ownGroupEditRefusal, selfAssignRefusal } from '../services/owner-self-assign.js'
import { bustOwnerGroupCache } from '../services/pipeline-engine.js'

/** Admins, or holders of core.pipelines.edit_owner_matrix (special permission; never made admin). */
// core.pipelines.edit_owner_matrix is NOT REGISTERED in this release (controller ruling
// 2026-12-01): plain requireAdmin, as every other owner-matrix write.
const OWNER_MATRIX_SHIPS = false as boolean
const ownerMxGuard = OWNER_MATRIX_SHIPS
  ? requireAdminOrPermission(PIPELINES_EDIT_OWNER_MATRIX)
  : requireAdmin

/**
 * Copy one project's owner overrides to another project (Owner Matrix → "Copy from another
 * project…"), admin only:
 *   POST /api/pipelines/:id/owner-groups/copy-project
 *     { field, from, to, to_id_value?, mode: 'skip'|'replace', dry_run, plan_hash? }
 * dry_run (default true) writes nothing and answers the staged plan + plan_hash. dry_run false
 * recomputes the plan against the live matrix and writes only when its hash is the previewed
 * one (409 OWNER_COPY_STALE with the fresh plan otherwise), in one transaction, after storing
 * an owner-matrix version (the undo). The source project is never written.
 */

const MAX_VALUE = 500
const MAX_ACTIVITY_ROWS = 300

async function boundCollections(templateId: string): Promise<string[] | null> {
  try {
    const rows = (await db('nivaro_workflow_bindings')
      .where({ template: templateId })
      .select('collection')) as Array<{ collection: string | null }>
    const out = [...new Set(rows.map((r) => r.collection).filter((c): c is string => !!c))]
    return out.length ? out : null
  } catch {
    return null
  }
}

type Body = {
  field?: unknown
  from?: unknown
  to?: unknown
  to_id_value?: unknown
  mode?: unknown
  dry_run?: unknown
  plan_hash?: unknown
  context?: unknown
}

/** The request, checked against the template's dimensions; or the refusal. */
export function readCopyRequest(
  body: Body,
  ctx: Pick<OwnerCopyContext, 'dimensions'>
): CopyRequest | { error: string; code: string } {
  const field = typeof body.field === 'string' ? body.field.trim() : ''
  const from = typeof body.from === 'string' ? body.from.trim() : ''
  const to = typeof body.to === 'string' ? body.to.trim() : ''
  if (!field || !from || !to)
    return { error: 'Pick the project to copy from and the one to copy to.', code: 'BAD_REQUEST' }
  if (from.length > MAX_VALUE || to.length > MAX_VALUE || field.length > MAX_VALUE)
    return { error: 'That value is too long.', code: 'BAD_REQUEST' }
  if (from === to) return { error: 'Pick a different project to copy from.', code: 'SAME_PROJECT' }
  const dims = ctx.dimensions.filter((d) => d.field === field)
  if (dims.length === 0 || dims.every((d) => d.is_row_axis))
    return {
      error: 'Owners can only be copied between values of a context filter of this pipeline.',
      code: 'BAD_FIELD'
    }
  const mode: CopyMode = body.mode === 'replace' ? 'replace' : 'skip'
  if (body.mode !== undefined && body.mode !== 'skip' && body.mode !== 'replace')
    return { error: 'mode must be skip or replace.', code: 'BAD_REQUEST' }
  const toIdValue = readIdValue(body.to_id_value)
  if (toIdValue === undefined) return { error: 'to_id_value is not an id.', code: 'BAD_REQUEST' }
  const rowField = ctx.dimensions.find((d) => d.is_row_axis)?.field ?? null
  // The target's context: the other context filters picked with it. Only this pipeline's own
  // column dimensions, each once, never the copied field or the row axis.
  const context: CopyFilter[] = []
  if (body.context != null) {
    if (!Array.isArray(body.context) || body.context.length > 20)
      return { error: 'context must be a list of filters.', code: 'BAD_REQUEST' }
    const colFields = new Set(ctx.dimensions.filter((d) => !d.is_row_axis).map((d) => d.field))
    for (const c of body.context as unknown[]) {
      const o = (c ?? {}) as Record<string, unknown>
      const f = typeof o.field === 'string' ? o.field.trim() : ''
      const v = typeof o.value === 'string' ? o.value.trim() : ''
      const id = readIdValue(o.id_value)
      if (!f || !v || v.length > MAX_VALUE || id === undefined)
        return { error: 'Each context filter needs a field and a value.', code: 'BAD_REQUEST' }
      if (f === field || f === rowField || !colFields.has(f) || context.some((x) => x.field === f))
        return {
          error: 'Context filters must be other context filters of this pipeline, each once.',
          code: 'BAD_FIELD'
        }
      context.push({ field: f, op: 'eq', value: v, id_value: id })
    }
  }
  return { field, rowField, from, to, toIdValue, mode, context }
}

/** An id value as filters store it: null, a safe integer or a short string; undefined = refused. */
function readIdValue(raw: unknown): string | number | null | undefined {
  return raw == null || raw === ''
    ? null
    : typeof raw === 'number' && Number.isSafeInteger(raw)
      ? raw
      : typeof raw === 'string' && raw.length <= 64
        ? raw
        : undefined
}

async function previewBody(ctx: OwnerCopyContext, req: CopyRequest, plan: CopyPlan) {
  const names = await namesForPlan(plan)
  return {
    field: req.field,
    from: req.from,
    to: req.to,
    mode: req.mode,
    context: req.context ?? [],
    row_field: req.rowField,
    items: plan.items,
    duplicates: plan.duplicates.length,
    counts: plan.counts,
    people: names.people,
    teams: names.teams,
    states: ctx.states.map(({ raw_id: _r, ...s }) => s),
    plan_hash: copyPlanHash(ctx.matrixHash, req, plan),
    nothing_to_do: copyPlanEmpty(plan)
  }
}

export async function ownerCopyProjectRoutes(app: FastifyInstance): Promise<void> {
  app.post('/:id/owner-groups/copy-project', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as Body
    const dryRun = body.dry_run !== false
    if (dryRun) markConfigRead(req)
    const ctx = await loadOwnerCopyContext(id)
    if (!ctx) return reply.code(404).send({ error: 'Pipeline not found', code: 'NOT_FOUND' })
    const parsed = readCopyRequest(body, ctx)
    if ('error' in parsed) return reply.code(400).send(parsed)
    const plan = planOwnerCopy(ctx.groups, parsed)
    const hash = copyPlanHash(ctx.matrixHash, parsed, plan)
    if (dryRun) return reply.send({ data: await previewBody(ctx, parsed, plan) })

    if (typeof body.plan_hash !== 'string' || !/^[a-f0-9]{64}$/.test(body.plan_hash))
      return reply.code(400).send({ error: 'Review the copy first.', code: 'NO_PREVIEW' })
    if (body.plan_hash !== hash)
      return reply.code(409).send({
        error: 'The owner matrix changed since this review. Check the copy again before saving.',
        code: 'OWNER_COPY_STALE',
        data: await previewBody(ctx, parsed, plan)
      })
    if (copyPlanEmpty(plan))
      return reply.send({ data: { applied: false, version: null, counts: plan.counts } })

    const writes = plan.items.filter((i) => i.action === 'create' || i.action === 'replace')
    // A non-admin holder of the owner matrix never makes themselves an owner through a copy.
    if (!req.isAdmin) {
      const refusal =
        (await selfAssignRefusal(req, {
          users: writes.flatMap((i) => i.users),
          teams: writes.flatMap((i) => i.teams)
        })) ??
        (await ownGroupEditRefusal(
          req,
          writes.flatMap((i) =>
            i.action === 'replace' && i.target_group_id ? [i.target_group_id] : []
          )
        ))
      if (refusal) return reply.code(403).send(refusal)
    }

    // The undo: the matrix as it is now, stored as an owner-matrix version.
    const version = await snapshotOwnerMatrixVersion(
      id,
      req.user?.id,
      `before copying owners from "${parsed.from}" to "${parsed.to}"`,
      { force: true, logger: req.log }
    )
    const collections = await boundCollections(id)
    await ownerChangeBaseline().catch(() => 0)
    let result: Awaited<ReturnType<typeof applyOwnerCopy>>
    try {
      result = await applyOwnerCopy(
        id,
        ctx.matrixHash,
        plan,
        new Map(ctx.states.map((s) => [s.id, s.raw_id]))
      )
    } catch (err) {
      if (err instanceof OwnerCopyStaleError)
        return reply.code(409).send({
          error:
            'The owner matrix changed while saving. Nothing was changed — check the copy again.',
          code: 'OWNER_COPY_STALE'
        })
      throw err
    } finally {
      bustOwnerGroupCache()
    }
    announceOwnerChange({ collections: collections ?? undefined, reason: 'owner-copy-project' })

    const c = plan.counts
    await logActivity({
      action: 'owner-copy-project',
      collection: 'nivaro_workflow_templates',
      item: id,
      user: req.user?.id,
      req,
      comment: `Copied owners from "${parsed.from}" to "${parsed.to}" (${parsed.mode}): ${c.create} override(s) added, ${c.replace} replaced, ${c.skip} kept as they were, ${c.same} already the same, ${c.multiple} left alone (more than one override in the cell)`
    })
    const stateLabel = new Map(ctx.states.map((s) => [s.id, s.label]))
    // Activity names each group by the id its row stores (the plan's ids are upper-cased).
    const newId = new Map(result.inserted.map((x) => [x.source, x.id]))
    const replacedId = new Map(result.replaced.map((x) => [x.source, x.id]))
    let logged = 0
    for (const it of writes) {
      if (logged++ >= MAX_ACTIVITY_ROWS) break
      await logActivity({
        action: it.action === 'create' ? 'create' : 'update',
        collection: 'nivaro_pipeline_owner_groups',
        item: (it.action === 'create' ? newId : replacedId).get(it.source_group_id),
        user: req.user?.id,
        req,
        comment: `copied from "${parsed.from}" · ${stateLabel.get(it.state) ?? it.state}${it.row_value ? ` · ${it.row_value}` : ''}`
      })
    }
    return reply.send({ data: { applied: true, version, ...result, counts: plan.counts } })
  })
}
