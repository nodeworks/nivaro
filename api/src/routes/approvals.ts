import type { FastifyInstance } from 'fastify'
import { insertReturningRow } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { WORKFLOW_APPROVE_ON_BEHALF } from '../services/core-permissions/records-workflow.js'
import { notifyUser } from '../services/notification-channels.js'
import { can } from '../services/permissions.js'
import { checkTransitionOwner, compileAccessGates, visibleIds } from '../services/record-access.js'
import { recordDisplayRef } from '../services/record-display-ref.js'
import { announceRecordAspect } from '../services/record-events.js'
import { hasPermission } from '../services/special-permissions.js'
import type { User } from '../types.js'

interface ApprovalChain {
  id: number
  name: string
  collection: string | null
  workflow_template: string | null
  state_key: string | null
  is_active: boolean
  created_at: Date
}

export interface ApprovalChainStep {
  id: number
  chain: number
  step_order: number
  approver: string | null
  approver_role: string | null
  label: string | null
}

interface ApprovalInstance {
  id: number
  chain: number
  collection: string
  item: string
  current_step: number
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  started_by: string
  created_at: Date
}

interface StepInput {
  step_order?: number
  approver?: string | null
  approver_role?: string | null
  label?: string | null
}

function formatChain(chain: ApprovalChain, steps: ApprovalChainStep[]) {
  return {
    ...chain,
    is_active: !!chain.is_active,
    steps: steps.filter((s) => s.chain === chain.id).sort((a, b) => a.step_order - b.step_order)
  }
}

async function getOrderedSteps(chainId: number): Promise<ApprovalChainStep[]> {
  return (await db('nivaro_approval_chain_steps')
    .where({ chain: chainId })
    .orderBy('step_order', 'asc')) as ApprovalChainStep[]
}

/** Resolve the users who may decide a step: direct approver, or everyone holding the role. */
/** The ids (of `ids`) of `collection` the caller can open (row filter, User Scopes). */
async function visibleRecordIds(
  req: import('fastify').FastifyRequest,
  collection: string,
  ids: string[]
): Promise<Set<string>> {
  const gates = await compileAccessGates(req.user!, collection, { actingAdmin: req.isAdmin })
  const seen = await visibleIds(gates, [...new Set(ids)])
  const lower = new Set([...seen].map((v) => v.toLowerCase()))
  return new Set(ids.filter((v) => lower.has(v.toLowerCase())))
}

export async function resolveStepApprovers(step: ApprovalChainStep): Promise<string[]> {
  if (step.approver) return [step.approver]
  if (step.approver_role) {
    const users = (await db('nivaro_users')
      .where({ role: step.approver_role, status: 'active' })
      .select('id')) as Array<{ id: string }>
    return users.map((u) => u.id)
  }
  return []
}

async function isStepApprover(step: ApprovalChainStep, user: User, isAdmin: boolean) {
  if (isAdmin) return true
  if (step.approver && step.approver === user.id) return true
  if (step.approver_role && user.role === step.approver_role) return true
  return false
}

const sameId = (a: unknown, b: unknown) =>
  a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase()

/**
 * Special permission core.workflow.approve_on_behalf: its holder decides a step they are not an
 * approver of — only on a record they can open (judged as them: role policy, row filter, User
 * Scopes) and never their own work (separation of duties): not on a request they started, not
 * on a record they created or own the current pipeline step of, not when they already decided an
 * earlier step of the same request, and only while it is pending. The decision is recorded under
 * their own name and logged as on behalf of the step's approver. Never makes them an admin.
 * Exported for tests.
 */
export async function mayDecideOnBehalf(
  user: User,
  instance: Pick<ApprovalInstance, 'id' | 'collection' | 'item' | 'status' | 'started_by'> & {
    current_step?: number
  }
): Promise<boolean> {
  if (!user?.id) return false
  if (instance.status !== 'pending') return false
  if (!(await hasPermission(user, WORKFLOW_APPROVE_ON_BEHALF).catch(() => false))) return false
  if (sameId(instance.started_by, user.id)) return false
  const collection = String(instance.collection)
  const item = String(instance.item)
  try {
    const gates = await compileAccessGates(user, collection)
    if (!gates.permitted) return false
    const seen = await visibleIds(gates, [item])
    if (![...seen].some((v) => sameId(v, item))) return false
    // An earlier step of this same request decided by them.
    const earlier = (await db('nivaro_approval_decisions')
      .where({ instance: instance.id })
      .select('user', 'step_order')) as Array<{ user: string; step_order: number }>
    if (earlier.some((d) => sameId(d.user, user.id))) return false
    // The record's creator. Every read here fails closed: a throw refuses (the catch below).
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) return false
    const row = (await db(collection).where({ id: item }).first()) as
      | Record<string, unknown>
      | undefined
    for (const col of ['user_created', 'created_by', 'creator'])
      if (row && sameId(row[col], user.id)) return false
    // An owner of the record's current pipeline step.
    const wi = (await db('nivaro_workflow_instances')
      .where({ collection, item })
      .whereNull('completed_at')
      .first('id')) as { id: string } | undefined
    if (wi) {
      const owner = await checkTransitionOwner({
        user,
        isAdmin: false,
        collection,
        item,
        instanceId: String(wi.id)
      })
      if (owner.allowed && (owner as { is_owner?: boolean }).is_owner === true) return false
    }
    return true
  } catch {
    return false
  }
}

/** Who a step waits on, in words: the named approver, or the role's name. */
async function stepApproverWords(step: ApprovalChainStep): Promise<string> {
  if (step.approver) {
    const u = (await db('nivaro_users')
      .where({ id: step.approver })
      .first('first_name', 'last_name', 'email')
      .catch(() => null)) as
      | { first_name: string | null; last_name: string | null; email: string | null }
      | null
      | undefined
    const n = `${u?.first_name ?? ''} ${u?.last_name ?? ''}`.trim()
    return n || u?.email || 'the approver'
  }
  if (step.approver_role) {
    const r = (await db('nivaro_roles')
      .where({ id: step.approver_role })
      .first('name')
      .catch(() => null)) as { name: string | null } | null | undefined
    return r?.name ? `the ${r.name} role` : 'the approver role'
  }
  return 'the approver'
}

/** Notify all approvers of a step (in-app + email) and post a Teams action card when configured. */
async function notifyStepApprovers(
  app: FastifyInstance,
  instance: ApprovalInstance,
  chain: ApprovalChain,
  step: ApprovalChainStep,
  actorId: string | null
): Promise<void> {
  const approvers = await resolveStepApprovers(step)
  const stepLabel = step.label ?? `Step ${step.step_order + 1}`
  const { buildApprovalMail } = await import('../services/mail-builders.js')
  const built = await buildApprovalMail(instance.id, 'requested', { stepLabel, actorId }).catch(
    () => null
  )
  // Realtime round 9 (#21): Approve / Reject links in the email, signed for each approver, when
  // the instance has it switched on. The link opens a page that shows where the approval stands
  // (live while open) and decides only for that approver, signed in, once.
  const { coreSwitchOn } = await import('../services/core-switches.js')
  const withLinks = !!built && (await coreSwitchOn('approval_email_links'))
  const { emailDecisionLinks } = withLinks
    ? await import('./message-actions.js')
    : { emailDecisionLinks: null }
  for (const userId of approvers) {
    // The record by its readable id, read as this approver (#776).
    const ref = await recordDisplayRef(instance.collection, instance.item, { recipient: userId })
    const decision = emailDecisionLinks ? emailDecisionLinks({ instance, userId }) : null
    await notifyUser(app, userId, {
      subject: `Approval requested: ${chain.name}`,
      message: `Your approval (${stepLabel}) is requested for ${instance.collection} ${ref}.`,
      collection: instance.collection,
      item: instance.item,
      target: {
        kind: 'approval',
        collection: instance.collection,
        id: instance.item,
        instance_id: instance.id,
        action: 'review'
      },
      sender: actorId,
      channels: { inapp: true, email: true },
      ...(built
        ? {
            template: built.template,
            template_data: decision ? { ...built.data, decision } : built.data
          }
        : {})
    })
  }

  // Teams action card — only when an incoming webhook is configured in settings.
  // Lazy import breaks the approvals ↔ message-actions circular dependency.
  try {
    const { sendApprovalCard } = await import('./message-actions.js')
    await sendApprovalCard({
      instance,
      chainName: chain.name,
      stepLabel,
      // Approve/Reject buttons can only be signed for a known user (direct approver)
      approverUserId: step.approver ?? null
    })
  } catch (err) {
    console.warn('[approvals] Teams card failed:', err)
  }
}

export interface DecideResult {
  ok: boolean
  status?: number
  error?: string
  instance?: ApprovalInstance
}

/**
 * Shared approve/reject logic — used by POST /approvals/instances/:id/decide and
 * by the signed Teams/Slack message-action callback.
 */
export async function applyApprovalDecision(opts: {
  app: FastifyInstance
  instanceId: number
  user: User
  isAdmin: boolean
  decision: 'approved' | 'rejected'
  comment?: string | null
}): Promise<DecideResult> {
  const { app, instanceId, user, isAdmin, decision, comment } = opts

  const instance = (await db('nivaro_approval_instances').where({ id: instanceId }).first()) as
    | ApprovalInstance
    | undefined
  if (!instance) return { ok: false, status: 404, error: 'Instance not found' }
  if (instance.status !== 'pending') {
    return { ok: false, status: 409, error: `Instance is already ${instance.status}` }
  }

  const chain = (await db('nivaro_approval_chains').where({ id: instance.chain }).first()) as
    | ApprovalChain
    | undefined
  if (!chain) return { ok: false, status: 404, error: 'Chain not found' }

  const steps = await getOrderedSteps(chain.id)
  const currentStep = steps.find((s) => s.step_order === instance.current_step)
  if (!currentStep) return { ok: false, status: 409, error: 'Current step not found' }

  let onBehalf = false
  if (!(await isStepApprover(currentStep, user, isAdmin))) {
    if (!(await mayDecideOnBehalf(user, instance)))
      return { ok: false, status: 403, error: 'You are not an approver for the current step' }
    onBehalf = true
  }

  // Guard against double-deciding the same step by the same user
  const already = await db('nivaro_approval_decisions')
    .where({ instance: instance.id, step_order: instance.current_step, user: user.id })
    .first()
  if (already) return { ok: false, status: 409, error: 'You already decided this step' }

  const decidedAt = new Date()
  await db('nivaro_approval_decisions').insert({
    instance: instance.id,
    step_order: instance.current_step,
    user: user.id,
    decision,
    comment: comment ?? null,
    decided_at: decidedAt
  })
  if (onBehalf) {
    // core.workflow.approve_on_behalf: the decision says whose step it was.
    const who = await stepApproverWords(currentStep)
    await logActivity({
      action: 'approval-on-behalf',
      user: user.id,
      collection: 'nivaro_approval_instances',
      item: String(instance.id),
      comment: `${decision === 'approved' ? 'Approved' : 'Rejected'} ${currentStep.label ?? `step ${currentStep.step_order + 1}`} on behalf of ${who} (${instance.collection} ${instance.item})`
    })
  }

  // The step's other approval requests read "Approved by <who>" / "Rejected by
  // <who>" and count as read — before the next step's approvers are asked.
  const { resolveNotifications } = await import('../services/notification-resolve.js')
  await resolveNotifications({
    on: 'approval',
    id: instance.id,
    at: decidedAt,
    actorId: user.id,
    decision,
    collection: instance.collection,
    item: instance.item != null ? String(instance.item) : null
  })

  const itemRef = `${instance.collection}/${instance.item}`

  if (decision === 'rejected') {
    await db('nivaro_approval_instances').where({ id: instance.id }).update({ status: 'rejected' })
    const { buildApprovalMail } = await import('../services/mail-builders.js')
    const built = await buildApprovalMail(instance.id, 'rejected', {
      comment,
      actorId: user.id
    }).catch(() => null)
    await notifyUser(app, instance.started_by, {
      subject: `Approval rejected: ${chain.name}`,
      message: `Your approval request for ${itemRef} was rejected${comment ? `: ${comment}` : '.'}`,
      collection: instance.collection,
      item: instance.item,
      target: {
        kind: 'record',
        collection: instance.collection,
        id: instance.item,
        action: 'open'
      },
      sender: user.id,
      channels: { inapp: true, email: true },
      ...(built ? { template: built.template, template_data: built.data } : {})
    })
    const updated = (await db('nivaro_approval_instances')
      .where({ id: instance.id })
      .first()) as ApprovalInstance
    // rt4 #8 — everyone with the record open sees the step change (ids + aspect only).
    announceRecordAspect(instance.collection, instance.item, '$approvals')
    return { ok: true, instance: updated }
  }

  // Approved — advance sequentially or finish
  const idx = steps.findIndex((s) => s.step_order === instance.current_step)
  const nextStep = steps[idx + 1]

  if (!nextStep) {
    await db('nivaro_approval_instances').where({ id: instance.id }).update({ status: 'approved' })
    const { buildApprovalMail } = await import('../services/mail-builders.js')
    const builtDone = await buildApprovalMail(instance.id, 'completed', { actorId: user.id }).catch(
      () => null
    )
    await notifyUser(app, instance.started_by, {
      subject: `Approval completed: ${chain.name}`,
      message: `Your approval request for ${itemRef} was fully approved.`,
      collection: instance.collection,
      item: instance.item,
      target: {
        kind: 'record',
        collection: instance.collection,
        id: instance.item,
        action: 'open'
      },
      sender: user.id,
      channels: { inapp: true, email: true },
      ...(builtDone ? { template: builtDone.template, template_data: builtDone.data } : {})
    })
  } else {
    await db('nivaro_approval_instances')
      .where({ id: instance.id })
      .update({ current_step: nextStep.step_order })
    const advanced = (await db('nivaro_approval_instances')
      .where({ id: instance.id })
      .first()) as ApprovalInstance
    // Sequential strictly: the next approver is only notified now
    await notifyStepApprovers(app, advanced, chain, nextStep, user.id)
  }

  const updated = (await db('nivaro_approval_instances')
    .where({ id: instance.id })
    .first()) as ApprovalInstance
  announceRecordAspect(instance.collection, instance.item, '$approvals')
  return { ok: true, instance: updated }
}

export async function approvalsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  // ── Settings (admin) — realtime round 9 (#21) ──────────────────────────────
  // email_links: approval request emails carry Approve / Reject decision links (default off).
  app.get('/settings', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const { coreSwitchOn } = await import('../services/core-switches.js')
    return reply.send({ data: { email_links: await coreSwitchOn('approval_email_links') } })
  })
  app.put<{ Body: { email_links?: unknown } }>('/settings', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    if (typeof req.body?.email_links !== 'boolean')
      return reply.code(400).send({ error: 'email_links must be true or false' })
    const { setCoreSwitch } = await import('../services/core-switches.js')
    await setCoreSwitch('approval_email_links', req.body.email_links)
    await logActivity({
      action: 'update',
      user: req.user!.id,
      collection: 'nivaro_extension_settings',
      item: 'approval_email_links',
      comment: `Approval email decision links ${req.body.email_links ? 'on' : 'off'}`,
      req
    })
    return reply.send({ data: { email_links: req.body.email_links } })
  })

  // ── Chains CRUD (admin) ────────────────────────────────────────────────────

  app.get('/chains', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const chains = (await db('nivaro_approval_chains').orderBy('name')) as ApprovalChain[]
    const steps = (await db('nivaro_approval_chain_steps').orderBy(
      'step_order'
    )) as ApprovalChainStep[]
    return reply.send({ data: chains.map((c) => formatChain(c, steps)) })
  })

  app.get<{ Params: { id: string } }>('/chains/:id', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const chain = (await db('nivaro_approval_chains')
      .where({ id: Number(req.params.id) })
      .first()) as ApprovalChain | undefined
    if (!chain) return reply.code(404).send({ error: 'Not found' })
    const steps = await getOrderedSteps(chain.id)
    return reply.send({ data: formatChain(chain, steps) })
  })

  app.post<{
    Body: {
      name?: string
      collection?: string | null
      workflow_template?: string | null
      state_key?: string | null
      is_active?: boolean
      steps?: StepInput[]
    }
  }>('/chains', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const {
      name,
      collection,
      workflow_template,
      state_key,
      is_active = true,
      steps = []
    } = req.body ?? {}
    if (!name) return reply.code(400).send({ error: 'name is required' })
    for (const s of steps) {
      if (!s.approver && !s.approver_role) {
        return reply.code(400).send({ error: 'Each step needs an approver or approver_role' })
      }
    }

    const chain = await insertReturningRow<ApprovalChain>(db, 'nivaro_approval_chains', {
      name,
      collection: collection ?? null,
      workflow_template: workflow_template ?? null,
      state_key: state_key ?? null,
      is_active,
      created_at: new Date()
    })

    if (steps.length) {
      await db('nivaro_approval_chain_steps').insert(
        steps.map((s, i) => ({
          chain: chain.id,
          step_order: s.step_order ?? i,
          approver: s.approver ?? null,
          approver_role: s.approver_role ?? null,
          label: s.label ?? null
        }))
      )
    }

    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_approval_chains',
      item: String(chain.id),
      req
    })

    return reply.code(201).send({ data: formatChain(chain, await getOrderedSteps(chain.id)) })
  })

  app.patch<{
    Params: { id: string }
    Body: {
      name?: string
      collection?: string | null
      workflow_template?: string | null
      state_key?: string | null
      is_active?: boolean
      steps?: StepInput[]
    }
  }>('/chains/:id', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const id = Number(req.params.id)
    const existing = (await db('nivaro_approval_chains').where({ id }).first()) as
      | ApprovalChain
      | undefined
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const body = req.body ?? {}
    const allowed = ['name', 'collection', 'workflow_template', 'state_key', 'is_active']
    const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)))
    if (Object.keys(patch).length) {
      await db('nivaro_approval_chains').where({ id }).update(patch)
    }

    // Replace-all steps strategy
    if (Array.isArray(body.steps)) {
      for (const s of body.steps) {
        if (!s.approver && !s.approver_role) {
          return reply.code(400).send({ error: 'Each step needs an approver or approver_role' })
        }
      }
      await db('nivaro_approval_chain_steps').where({ chain: id }).delete()
      if (body.steps.length) {
        await db('nivaro_approval_chain_steps').insert(
          body.steps.map((s, i) => ({
            chain: id,
            step_order: s.step_order ?? i,
            approver: s.approver ?? null,
            approver_role: s.approver_role ?? null,
            label: s.label ?? null
          }))
        )
      }
    }

    await logActivity({
      action: 'update',
      user: req.user?.id,
      collection: 'nivaro_approval_chains',
      item: String(id),
      req
    })

    const updated = (await db('nivaro_approval_chains').where({ id }).first()) as ApprovalChain
    return reply.send({ data: formatChain(updated, await getOrderedSteps(id)) })
  })

  app.delete<{ Params: { id: string } }>('/chains/:id', async (req, reply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const id = Number(req.params.id)
    const existing = (await db('nivaro_approval_chains').where({ id }).first()) as
      | ApprovalChain
      | undefined
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const instanceCount = await db('nivaro_approval_instances')
      .where({ chain: id })
      .count<{ count: string | number }>({ count: '*' })
      .first()
    if (Number(instanceCount?.count ?? 0) > 0) {
      return reply.code(409).send({ error: 'Chain has approval instances and cannot be deleted' })
    }

    await db('nivaro_approval_chain_steps').where({ chain: id }).delete()
    await db('nivaro_approval_chains').where({ id }).delete()

    await logActivity({
      action: 'delete',
      user: req.user?.id,
      collection: 'nivaro_approval_chains',
      item: String(id),
      req
    })

    return reply.code(204).send()
  })

  // ── Instances ─────────────────────────────────────────────────────────────

  // POST /start — begin an approval on a record
  app.post<{ Body: { chain_id?: number; collection?: string; item?: string } }>(
    '/start',
    async (req, reply) => {
      const { chain_id, collection, item } = req.body ?? {}
      if (!chain_id || !collection || item == null || item === '') {
        return reply.code(400).send({ error: 'chain_id, collection, and item are required' })
      }
      if (!(await can(req.user!, 'read', collection))) {
        return reply.code(403).send({ error: 'Forbidden' })
      }
      // The record itself must be one the caller can open.
      if (!(await visibleRecordIds(req, collection, [String(item)])).has(String(item))) {
        return reply.code(404).send({ error: 'Not found' })
      }

      const chain = (await db('nivaro_approval_chains')
        .where({ id: Number(chain_id) })
        .first()) as ApprovalChain | undefined
      if (!chain) return reply.code(404).send({ error: 'Chain not found' })
      if (!chain.is_active) return reply.code(400).send({ error: 'Chain is not active' })
      if (chain.collection && chain.collection !== collection) {
        return reply.code(400).send({ error: `Chain is configured for ${chain.collection}` })
      }

      const steps = await getOrderedSteps(chain.id)
      if (!steps.length) return reply.code(400).send({ error: 'Chain has no steps' })

      const existing = await db('nivaro_approval_instances')
        .where({ chain: chain.id, collection, item: String(item), status: 'pending' })
        .first()
      if (existing) {
        return reply.code(409).send({ error: 'A pending approval already exists for this item' })
      }

      const instance = await insertReturningRow<ApprovalInstance>(db, 'nivaro_approval_instances', {
        chain: chain.id,
        collection,
        item: String(item),
        current_step: steps[0].step_order,
        status: 'pending',
        started_by: req.user!.id,
        created_at: new Date()
      })

      await logActivity({
        action: 'create',
        user: req.user?.id,
        collection: 'nivaro_approval_instances',
        item: String(instance.id),
        req
      })

      // Only the first step's approver(s) are notified — strictly sequential
      await notifyStepApprovers(app, instance, chain, steps[0], req.user!.id)
      announceRecordAspect(collection, String(item), '$approvals')

      return reply.code(201).send({ data: instance })
    }
  )

  // POST /instances/:id/decide — approve or reject the current step
  app.post<{ Params: { id: string }; Body: { decision?: string; comment?: string | null } }>(
    '/instances/:id/decide',
    async (req, reply) => {
      const { decision, comment } = req.body ?? {}
      if (decision !== 'approved' && decision !== 'rejected') {
        return reply.code(400).send({ error: "decision must be 'approved' or 'rejected'" })
      }

      const result = await applyApprovalDecision({
        app,
        instanceId: Number(req.params.id),
        user: req.user!,
        isAdmin: !!req.isAdmin,
        decision,
        comment
      })

      if (!result.ok) {
        return reply.code(result.status ?? 400).send({ error: result.error })
      }

      await logActivity({
        action: 'update',
        user: req.user?.id,
        collection: 'nivaro_approval_instances',
        item: req.params.id,
        req
      })

      return reply.send({ data: result.instance })
    }
  )

  // GET /instances?collection=&item= — instances + decisions + chain/step labels
  app.get<{ Querystring: { collection?: string; item?: string; status?: string } }>(
    '/instances',
    async (req, reply) => {
      const { collection, item, status } = req.query

      let query = db('nivaro_approval_instances as i')
        .join('nivaro_approval_chains as ch', 'i.chain', 'ch.id')
        .leftJoin('nivaro_users as su', 'i.started_by', 'su.id')
        .select(
          'i.*',
          'ch.name as chain_name',
          'su.first_name as starter_first',
          'su.last_name as starter_last'
        )
        .orderBy('i.created_at', 'desc')
      if (collection) query = query.where('i.collection', collection)
      if (item) query = query.where('i.item', String(item))
      if (status) query = query.where('i.status', status)

      const found = (await query) as Array<ApprovalInstance & Record<string, unknown>>
      // Non-admins see the chains on records they can open, nothing else.
      let instances = found
      if (!req.isAdmin) {
        const byCollection = new Map<string, string[]>()
        for (const i of found)
          byCollection.set(i.collection, [
            ...(byCollection.get(i.collection) ?? []),
            String(i.item)
          ])
        const seen = new Set<string>()
        for (const [c, ids] of byCollection) {
          if (!(await can(req.user!, 'read', c))) continue
          for (const id of await visibleRecordIds(req, c, ids)) seen.add(`${c}\u0000${id}`)
        }
        instances = found.filter((i) => seen.has(`${i.collection}\u0000${String(i.item)}`))
      }
      if (!instances.length) return reply.send({ data: [] })

      const instanceIds = instances.map((i) => i.id)
      const chainIds = [...new Set(instances.map((i) => i.chain))]

      const decisions = (await db('nivaro_approval_decisions as d')
        .leftJoin('nivaro_users as u', 'd.user', 'u.id')
        .whereIn('d.instance', instanceIds)
        .select('d.*', 'u.first_name', 'u.last_name')
        .orderBy('d.decided_at', 'asc')) as Array<Record<string, unknown>>

      const steps = (await db('nivaro_approval_chain_steps as s')
        .leftJoin('nivaro_users as u', 's.approver', 'u.id')
        .leftJoin('nivaro_roles as r', 's.approver_role', 'r.id')
        .whereIn('s.chain', chainIds)
        .select(
          's.*',
          'u.first_name as approver_first',
          'u.last_name as approver_last',
          'r.name as approver_role_name'
        )
        .orderBy('s.step_order', 'asc')) as Array<ApprovalChainStep & Record<string, unknown>>

      // can_decide: the decide route's own rule, so Approve / Reject show only where the decision
      // would land — pending, a current step, approver / admin / core.workflow.approve_on_behalf,
      // and not already decided by this person (the route's 409). At most 4 checks at once.
      const canDecide = new Map<unknown, boolean>()
      const pending = instances.filter((i) => i.status === 'pending')
      const decideOne = async (inst: (typeof instances)[number]) => {
        const step = steps.find((s) => s.chain === inst.chain && s.step_order === inst.current_step)
        if (!step) return false
        const decided = decisions.some(
          (d) =>
            d.instance === inst.id &&
            Number(d.step_order) === Number(inst.current_step) &&
            sameId(d.user, req.user!.id)
        )
        if (decided) return false
        if (await isStepApprover(step, req.user!, !!req.isAdmin)) return true
        return mayDecideOnBehalf(req.user!, inst).catch(() => false)
      }
      let next = 0
      await Promise.all(
        Array.from({ length: Math.min(4, pending.length) }, async () => {
          while (next < pending.length) {
            const inst = pending[next++]
            // One instance that cannot be judged shows no buttons; the list still answers.
            canDecide.set(inst.id, await decideOne(inst).catch(() => false))
          }
        })
      )

      const data = instances.map((inst) => ({
        ...inst,
        can_decide: canDecide.get(inst.id) ?? false,
        started_by_name: [inst.starter_first, inst.starter_last].filter(Boolean).join(' ') || null,
        starter_first: undefined,
        starter_last: undefined,
        steps: steps
          .filter((s) => s.chain === inst.chain)
          .map((s) => ({
            ...s,
            approver_name: [s.approver_first, s.approver_last].filter(Boolean).join(' ') || null,
            approver_first: undefined,
            approver_last: undefined
          })),
        decisions: decisions
          .filter((d) => d.instance === inst.id)
          .map((d) => ({
            ...d,
            user_name: [d.first_name, d.last_name].filter(Boolean).join(' ') || null,
            first_name: undefined,
            last_name: undefined
          }))
      }))

      return reply.send({ data })
    }
  )
}
