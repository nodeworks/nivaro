import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { idParam, isAppOwner, readApp } from '../services/hub/apps.js'
import { likelyCause } from '../services/hub/incident/copilot.js'
import { CopilotAiError, summarizeCause } from '../services/hub/incident/copilot-ai.js'
import { onCallAt } from '../services/hub/incident/rota.js'
import {
  activeAdminIds,
  activeOwnerIds,
  listOverrides,
  readIncident,
  readRota
} from '../services/hub/incident/store.js'
import { hubModeEnabled } from '../services/hub/mode.js'
import { deliverHubNotice } from '../services/hub/notify-events.js'
import { personNames } from '../services/hub/releases/person.js'
import { ACTIONS, type HubCall } from '../services/hub/runbooks/actions.js'
import {
  CACHE_STATE_WORDS,
  type CacheCallDeps,
  clearAppCaches
} from '../services/hub/runbooks/cache-call.js'
import { defaultRunbookLock, type RunbookLock } from '../services/hub/runbooks/lock.js'
import {
  audienceOf,
  type PlanDeps,
  planRunbook,
  RunbookError,
  type RunbookPlan,
  type Viewer
} from '../services/hub/runbooks/plan.js'
import { claimRun, executeRun, healInterrupted } from '../services/hub/runbooks/run.js'
import {
  deleteRunbook,
  insertRun,
  insertRunbook,
  listRunbooks,
  listRuns,
  patchRun,
  RUNBOOKS,
  RUNS,
  type RunRow,
  readRun,
  readRunbook,
  updateRunbook
} from '../services/hub/runbooks/store.js'
import { BUILTIN_PREFIX, validateRunbook } from '../services/hub/runbooks/validate.js'

/**
 * Hub runbooks (Hub program 2, idea #18) and the incident copilot (idea #19), mounted at /api/hub
 * beside routes/hub.ts, only with HUB=on (never in cloud mode).
 *
 * Runbooks: a library of built-ins plus runbooks administrators define (CRUD admin-only). A
 * person plans a runbook on one environment (optionally from an incident), types the environment
 * key and starts it; every step runs through its action's own Hub route AS THAT PERSON
 * (services/hub/runbooks/run.ts), so each step meets the gates the button meets. Who may plan /
 * start: the runbook's audience (admins / the app's owners / the person on call for the app now);
 * each step still needs its action's own permission (the plan says which ones the person cannot
 * run). Optional approval: a different person in the audience who may run every step approves the
 * exact plan; the requester starts it within APPROVAL_TTL_MS. Every start / approval / decision /
 * cancel / step is audited (hub-runbook-*).
 *
 * Copilot: GET /incidents/:id/likely-cause (deterministic, owners + admins), POST
 * /incidents/:id/likely-cause/summary (the optional AI words, own browser session only).
 *
 * The app side of the one new action (clear caches) is routes/hub-link-caches.ts.
 */

export const APPROVAL_TTL_MS = 60 * 60_000

type Body = Record<string, unknown>

function body(req: FastifyRequest): Body {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {}
}

function fail(reply: FastifyReply, status: number, code: string, error: string, extra = {}) {
  return reply.code(status).send({ error, code, ...extra })
}

const notFound = (reply: FastifyReply) => fail(reply, 404, 'NOT_FOUND', 'Not found')
const userId = (req: FastifyRequest) => String(req.user?.id ?? '')
const viewerOf = (req: FastifyRequest): Viewer => ({ userId: userId(req), isAdmin: !!req.isAdmin })

export interface RunbookRouteOpts {
  /** The person's in-process fetch to Hub routes (tests replace it). */
  callAs?: (req: FastifyRequest) => HubCall
  /** Tests: the run is awaited before the route answers. */
  awaitRuns?: boolean
  sleep?: (ms: number) => Promise<void>
  /** Tests: the runner's clock (a fake one their sleep moves). */
  now?: () => number
  pollMs?: number
  lock?: RunbookLock
  planDeps?: PlanDeps
  cacheDeps?: CacheCallDeps
  /** Tests: the AI client for the copilot summary (null = AI off). */
  copilotAi?: Parameters<typeof summarizeCause>[2]
}

/** The default `callAs`: the real Hub route in-process, as the caller, never as an assistant. */
function injectCall(app: FastifyInstance, req: FastifyRequest): HubCall {
  const prefix = app.prefix || '/api/hub'
  let fetcher: typeof fetch | null = null
  return async (method, path, payload) => {
    if (!fetcher) {
      const { injectFetch } = await import('./mcp.js')
      // The person, as they came: a browser session or key acts as itself; an assistant's call
      // (MCP inner marker) keeps the marker, so the Hub's gate refuses every write it reaches.
      fetcher = injectFetch(app, req, {
        cookie: true,
        inner: req.mcpInner === true,
        app: 'hub-runbook'
      })
    }
    const res = await fetcher(`http://hub.internal${prefix}${path}`, {
      method,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload)
    })
    let json: Record<string, unknown> | null = null
    try {
      json = (await res.json()) as Record<string, unknown>
    } catch {
      json = null
    }
    return { status: res.status, json }
  }
}

/** Is the person on call for the app now (rota + overrides)? */
async function onCallNow(appId: number, uid: string): Promise<boolean> {
  const rota = await readRota(appId)
  if (!rota) return false
  const who = onCallAt(rota, await listOverrides(appId), Date.now()).user_id
  return !!who && who.toLowerCase() === uid.toLowerCase()
}

/** The environment row when the caller may see runbooks for it: admin, owner or on call now. */
async function reachableEnv(
  req: FastifyRequest
): Promise<{ id: number; app_id: number; key: string } | null> {
  const id = idParam((req.params as { envId?: string }).envId)
  if (id === null) return null
  const row = (await db('nivaro_hub_environments').where({ id }).first('id', 'app_id', 'key')) as
    | { id: number; app_id: number; key: string }
    | undefined
  if (!row) return null
  const appId = Number(row.app_id)
  if (
    req.isAdmin ||
    (await isAppOwner(appId, userId(req))) ||
    (await onCallNow(appId, userId(req)))
  )
    return { id: Number(row.id), app_id: appId, key: String(row.key) }
  return null
}

/** A run the caller may read: admin, owner of its app, or the person who asked for it. */
async function readableRun(req: FastifyRequest): Promise<RunRow | null> {
  const id = idParam((req.params as { id?: string }).id)
  const run = id === null ? null : await readRun(id)
  if (!run) return null
  if (req.isAdmin) return run
  if (run.requested_by && run.requested_by.toLowerCase() === userId(req).toLowerCase()) return run
  if (await isAppOwner(run.app_id, userId(req))) return run
  if (await onCallNow(run.app_id, userId(req))) return run
  return null
}

function refusal(reply: FastifyReply, err: unknown) {
  if (err instanceof RunbookError)
    return fail(reply, err.status, err.code, err.message, err.extra ?? {})
  throw err
}

function incidentIdOf(b: Body): number | null | 'bad' {
  if (b.incident_id == null || b.incident_id === '') return null
  const n = Number(b.incident_id)
  return Number.isSafeInteger(n) && n > 0 ? n : 'bad'
}

async function withNames(runs: RunRow[]) {
  const names = await personNames(
    runs.flatMap((r) => [r.requested_by, r.approved_by, r.declined_by, r.started_by])
  )
  const n = (id: string | null) => (id ? (names.get(id.toLowerCase()) ?? null) : null)
  const envs = (await db('nivaro_hub_environments')
    .whereIn('id', runs.length ? [...new Set(runs.map((r) => r.environment_id))] : [-1])
    .select('id', 'key')) as Array<{ id: number; key: string }>
  const keyOf = new Map(envs.map((e) => [Number(e.id), String(e.key)]))
  return runs.map((r) => ({
    ...r,
    environment_key: keyOf.get(r.environment_id) ?? null,
    requested_by_name: n(r.requested_by),
    approved_by_name: n(r.approved_by),
    declined_by_name: n(r.declined_by),
    started_by_name: n(r.started_by),
    approval_expires_at:
      r.status === 'approved' && r.approved_at
        ? new Date(Date.parse(r.approved_at) + APPROVAL_TTL_MS).toISOString()
        : null
  }))
}

/** The actions catalog as the editor shows it (no functions). */
function actionsCatalog() {
  return Object.values(ACTIONS).map((a) => ({
    key: a.key,
    label: a.label,
    access: a.access,
    docker: !!a.docker,
    incident: a.incident ?? null,
    args: a.args
  }))
}

export async function hubRunbookRoutes(
  app: FastifyInstance,
  opts: RunbookRouteOpts = {}
): Promise<void> {
  if (!hubModeEnabled()) return
  const lock = () => opts.lock ?? defaultRunbookLock()
  const callAs = (req: FastifyRequest) => (opts.callAs ? opts.callAs(req) : injectCall(app, req))

  /** Runs `executeRun` in the background (or awaited, tests); a failure never reaches a request. */
  const launch = async (
    run: RunRow,
    token: string,
    req: FastifyRequest,
    envKey: string
  ): Promise<void> => {
    const p = executeRun(run.id, token, userId(req), envKey, {
      call: callAs(req),
      lock: lock(),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.pollMs != null ? { pollMs: opts.pollMs } : {})
    }).catch((err) => {
      req.log.warn({ err, run: run.id }, 'hub runbook run failed')
      return null
    })
    if (opts.awaitRuns) await p
  }

  const audit = (req: FastifyRequest, action: string, item: number | string, comment: string) =>
    logActivity({
      action,
      user: userId(req),
      collection: RUNS,
      item: String(item),
      comment: comment.slice(0, 1000),
      req
    })

  // ─── Library and editor ──────────────────────────────────────────────────

  app.get('/runbooks', { preHandler: requireAdmin }, async () => ({
    data: { runbooks: await listRunbooks(), actions: actionsCatalog() }
  }))

  app.get('/runbooks/actions', { preHandler: requireAuth }, async () => ({
    data: actionsCatalog()
  }))

  app.post('/runbooks', { preHandler: requireAdmin }, async (req, reply) => {
    const v = validateRunbook(body(req))
    if ('error' in v) return fail(reply, 400, 'BAD_RUNBOOK', v.error)
    if (v.app_id != null && !(await readApp(v.app_id)))
      return fail(reply, 400, 'BAD_RUNBOOK', 'app_id names no app')
    if (v.environment_id != null) {
      const env = (await db('nivaro_hub_environments')
        .where({ id: v.environment_id })
        .first('app_id')) as { app_id: number } | undefined
      if (!env || Number(env.app_id) !== v.app_id)
        return fail(reply, 400, 'BAD_RUNBOOK', 'environment_id is not an environment of that app')
    }
    if (await readRunbook(v.key))
      return fail(reply, 409, 'RUNBOOK_EXISTS', `A runbook with key ${v.key} exists`)
    const id = await insertRunbook(v, userId(req))
    await logActivity({
      action: 'hub-runbook-create',
      user: userId(req),
      collection: RUNBOOKS,
      item: String(id),
      comment: `${v.key}: ${v.name}`,
      req
    })
    return reply.code(201).send({ data: await readRunbook(v.key) })
  })

  app.put('/runbooks/:key', { preHandler: requireAdmin }, async (req, reply) => {
    const key = String((req.params as { key: string }).key)
    if (key.startsWith(BUILTIN_PREFIX))
      return fail(reply, 409, 'RUNBOOK_BUILTIN', 'A built-in runbook cannot be changed; copy it.')
    const cur = await readRunbook(key)
    if (!cur || cur.id == null) return notFound(reply)
    const b = body(req)
    const v = validateRunbook({ ...b, key })
    if ('error' in v) return fail(reply, 400, 'BAD_RUNBOOK', v.error)
    if (v.app_id != null && !(await readApp(v.app_id)))
      return fail(reply, 400, 'BAD_RUNBOOK', 'app_id names no app')
    const rev = Number(b.rev)
    if (!Number.isInteger(rev))
      return fail(reply, 400, 'BAD_RUNBOOK', 'rev (the revision you edited) is required')
    if (!(await updateRunbook(cur.id, rev, v, userId(req))))
      return fail(
        reply,
        409,
        'RUNBOOK_STALE',
        'Someone saved this runbook since you opened it; open it again.'
      )
    await logActivity({
      action: 'hub-runbook-update',
      user: userId(req),
      collection: RUNBOOKS,
      item: String(cur.id),
      comment: `${v.key}: ${v.name}`,
      req
    })
    return { data: await readRunbook(key) }
  })

  app.delete('/runbooks/:key', { preHandler: requireAdmin }, async (req, reply) => {
    const key = String((req.params as { key: string }).key)
    if (key.startsWith(BUILTIN_PREFIX))
      return fail(reply, 409, 'RUNBOOK_BUILTIN', 'A built-in runbook cannot be deleted.')
    const cur = await readRunbook(key)
    if (!cur || cur.id == null) return notFound(reply)
    await deleteRunbook(cur.id)
    await logActivity({
      action: 'hub-runbook-delete',
      user: userId(req),
      collection: RUNBOOKS,
      item: String(cur.id),
      comment: key,
      req
    })
    return { data: { key } }
  })

  // ─── Per environment ─────────────────────────────────────────────────────

  /** The runbooks that apply to one environment, each with whether the caller is its audience. */
  app.get('/environments/:envId/runbooks', { preHandler: requireAuth }, async (req, reply) => {
    const env = await reachableEnv(req)
    if (!env) return notFound(reply)
    const v = viewerOf(req)
    const all = await listRunbooks({ appId: env.app_id, environmentId: env.id })
    const out = []
    for (const rb of all) {
      const as = await audienceOf(rb, env.app_id, v, opts.planDeps)
      if (!as.length && !v.isAdmin) continue
      out.push({
        key: rb.key,
        name: rb.name,
        description: rb.description,
        builtin: rb.builtin,
        enabled: rb.enabled,
        approval: rb.approval,
        audience: rb.audience,
        params: rb.params,
        steps: rb.steps.map((s) => ({ action: s.action, label: ACTIONS[s.action].label })),
        can_run: as.length > 0,
        // Admin-only steps an owner cannot run (the plan says it too).
        admin_steps: rb.steps.filter((s) => ACTIONS[s.action].access === 'admin').length
      })
    }
    return { data: out }
  })

  const planFor = async (req: FastifyRequest, envId: number, key: string, b: Body) => {
    const rb = await readRunbook(key)
    if (!rb) throw new RunbookError(404, 'NOT_FOUND', 'Not found')
    const inc = incidentIdOf(b)
    if (inc === 'bad') throw new RunbookError(400, 'BAD_INCIDENT', 'incident_id is an incident id')
    return planRunbook(
      { runbook: rb, environmentId: envId, incidentId: inc, params: b.params },
      viewerOf(req),
      callAs(req),
      opts.planDeps
    )
  }

  app.post(
    '/environments/:envId/runbooks/:key/plan',
    { preHandler: requireAuth },
    async (req, reply) => {
      const env = await reachableEnv(req)
      if (!env) return notFound(reply)
      try {
        return {
          data: await planFor(req, env.id, String((req.params as { key: string }).key), body(req))
        }
      } catch (err) {
        return refusal(reply, err)
      }
    }
  )

  /** Approvers to tell: the audience's people who may run every step, never the requester. */
  const approversFor = async (plan: RunbookPlan, requester: string, audience: string[]) => {
    const ids = new Set<string>()
    const needsAdmin = plan.steps.some((s) => s.access === 'admin')
    if (audience.includes('admins')) for (const a of await activeAdminIds()) ids.add(a)
    if (audience.includes('owners') && !needsAdmin)
      for (const o of await activeOwnerIds(plan.app_id)) ids.add(o)
    return [...ids].filter((x) => x.toLowerCase() !== requester.toLowerCase())
  }

  app.post(
    '/environments/:envId/runbooks/:key/runs',
    { preHandler: requireAuth },
    async (req, reply) => {
      const env = await reachableEnv(req)
      if (!env) return notFound(reply)
      const key = String((req.params as { key: string }).key)
      const b = body(req)
      try {
        const plan = await planFor(req, env.id, key, b)
        if (b.confirm !== plan.confirm)
          return fail(
            reply,
            400,
            'CONFIRM_REQUIRED',
            `Type the environment key (${plan.confirm}) to start`
          )
        if (typeof b.plan_hash !== 'string' || b.plan_hash !== plan.plan_hash)
          return fail(
            reply,
            409,
            'STALE_PLAN',
            'Something changed since you planned this; plan it again.',
            {
              plan
            }
          )
        if (plan.blockers.length)
          return fail(reply, 409, plan.blockers[0].code, plan.blockers[0].text, {
            blockers: plan.blockers
          })
        const rb = await readRunbook(key)
        const base = {
          runbook_key: plan.runbook.key,
          runbook_name: plan.runbook.name,
          runbook_rev: plan.runbook.rev,
          app_id: plan.app_id,
          environment_id: plan.environment.id,
          incident_id: plan.incident_id,
          params: plan.params,
          plan: plan.steps.map(({ allowed: _a, why: _w, ...s }) => s),
          plan_hash: plan.plan_hash,
          steps: [],
          step_index: 0,
          requested_by: userId(req) || null,
          requested_at: new Date()
        }
        if (plan.approval) {
          const id = await insertRun({ ...base, status: 'awaiting_approval' })
          await audit(req, 'hub-runbook-approval-request', id, `${plan.runbook.name} · ${env.key}`)
          const to = await approversFor(plan, userId(req), rb?.audience ?? [])
          await deliverHubNotice(to, {
            subject: `Approve a runbook: ${plan.runbook.name} on ${env.key}`,
            message: plan.steps
              .map((s) => `${s.index + 1}. ${s.text}`)
              .join('\n')
              .slice(0, 900),
            path: `/hub/runbooks?run=${id}`,
            urgent: plan.incident_id != null,
            source: { kind: 'hub-runbook', label: 'approval', id },
            why: 'You may approve runbooks for this app.',
            action: 'review'
          }).catch(() => 0)
          return reply
            .code(202)
            .send({ data: (await withNames([(await readRun(id)) as RunRow]))[0] })
        }
        const id = await insertRun({ ...base, status: 'approved' })
        const run = (await readRun(id)) as RunRow
        let token: string
        try {
          token = await claimRun(run, ['approved'], userId(req), lock())
        } catch (err) {
          // Never started (another run holds the environment): no row is left behind.
          await db(RUNS).where({ id }).delete()
          throw err
        }
        await audit(
          req,
          'hub-runbook-start',
          id,
          `${plan.runbook.name} · ${env.key}${plan.incident_id ? ` · incident #${plan.incident_id}` : ''}`
        )
        await launch(run, token, req, env.key)
        return reply.code(202).send({ data: (await withNames([(await readRun(id)) as RunRow]))[0] })
      } catch (err) {
        return refusal(reply, err)
      }
    }
  )

  app.get('/environments/:envId/runbook-runs', { preHandler: requireAuth }, async (req, reply) => {
    const env = await reachableEnv(req)
    if (!env) return notFound(reply)
    const runs = await listRuns({ environmentId: env.id, limit: 50 })
    if (await healInterrupted(runs, lock()))
      return { data: await withNames(await listRuns({ environmentId: env.id, limit: 50 })) }
    return { data: await withNames(runs) }
  })

  /** Runs an owner / admin may see (the Runbooks page's "Recent runs" + approvals). */
  app.get('/runbook-runs', { preHandler: requireAuth }, async (req) => {
    const q = (req.query ?? {}) as { status?: string }
    let appIds: number[] | null = null
    if (!req.isAdmin) {
      const rows = (await db('nivaro_hub_app_owners')
        .where({ user_id: userId(req) })
        .select('app_id')) as Array<{ app_id: number }>
      appIds = rows.map((r) => Number(r.app_id))
    }
    let runs = await listRuns({ appIds, limit: 100 })
    if (await healInterrupted(runs, lock())) runs = await listRuns({ appIds, limit: 100 })
    if (q.status) runs = runs.filter((r) => r.status === q.status)
    return { data: await withNames(runs) }
  })

  app.get('/runbook-runs/:id', { preHandler: requireAuth }, async (req, reply) => {
    let run = await readableRun(req)
    if (!run) return notFound(reply)
    if (await healInterrupted([run], lock())) run = (await readRun(run.id)) as RunRow
    return { data: (await withNames([run]))[0] }
  })

  app.get('/incidents/:id/runbook-runs', { preHandler: requireAuth }, async (req, reply) => {
    const id = idParam((req.params as { id?: string }).id)
    const inc = id === null ? null : await readIncident(id)
    if (!inc) return notFound(reply)
    if (
      !req.isAdmin &&
      !(await isAppOwner(inc.app_id, userId(req))) &&
      !(await onCallNow(inc.app_id, userId(req)))
    )
      return notFound(reply)
    return { data: await withNames(await listRuns({ incidentId: inc.id, limit: 50 })) }
  })

  /** Re-plans a stored run as `req`'s person; refuses when the plan moved. */
  const replanStored = async (req: FastifyRequest, run: RunRow): Promise<RunbookPlan> => {
    const rb = await readRunbook(run.runbook_key)
    if (!rb) throw new RunbookError(409, 'RUNBOOK_GONE', 'That runbook was deleted.')
    const plan = await planRunbook(
      {
        runbook: rb,
        environmentId: run.environment_id,
        incidentId: run.incident_id,
        params: run.params
      },
      viewerOf(req),
      callAs(req),
      opts.planDeps
    )
    if (plan.plan_hash !== run.plan_hash)
      throw new RunbookError(
        409,
        'APPROVAL_STALE',
        'Something changed since this was approved (a version, the runbook); ask again.'
      )
    return plan
  }

  app.post('/runbook-runs/:id/approve', { preHandler: requireAuth }, async (req, reply) => {
    const run = await readableRun(req)
    if (!run) return notFound(reply)
    if (run.status !== 'awaiting_approval')
      return fail(reply, 409, 'NOT_AWAITING_APPROVAL', 'This run is not waiting for an approval.')
    if (run.requested_by && run.requested_by.toLowerCase() === userId(req).toLowerCase())
      return fail(reply, 403, 'APPROVE_OWN', 'Someone else approves your request.')
    try {
      // The approver must be in the audience and allowed to run every step of THIS plan.
      const plan = await replanStored(req, run)
      const notAllowed = plan.steps.filter((s) => !s.allowed)
      if (notAllowed.length)
        return fail(
          reply,
          403,
          'APPROVER_MAY_NOT_RUN',
          'You may not run every step of this runbook, so you cannot approve it.'
        )
    } catch (err) {
      return refusal(reply, err)
    }
    const note =
      typeof body(req).note === 'string' ? String(body(req).note).trim().slice(0, 500) : null
    const ok = await patchRun(
      run.id,
      {
        status: 'approved',
        approved_by: userId(req),
        approved_at: new Date(),
        decision_note: note || null
      },
      ['awaiting_approval']
    )
    if (!ok) return fail(reply, 409, 'RUN_CHANGED', 'The run changed meanwhile; look at it again.')
    await audit(
      req,
      'hub-runbook-approve',
      run.id,
      `${run.runbook_name}${note ? ` — ${note}` : ''}`
    )
    await deliverHubNotice([run.requested_by], {
      subject: `Approved: ${run.runbook_name}`,
      message: `Your runbook was approved. Start it within ${APPROVAL_TTL_MS / 60_000} minutes.`,
      path: `/hub/runbooks?run=${run.id}`,
      urgent: run.incident_id != null,
      source: { kind: 'hub-runbook', label: 'approved', id: run.id },
      why: 'You asked for this runbook.'
    }).catch(() => 0)
    return { data: (await withNames([(await readRun(run.id)) as RunRow]))[0] }
  })

  app.post('/runbook-runs/:id/decline', { preHandler: requireAuth }, async (req, reply) => {
    const run = await readableRun(req)
    if (!run) return notFound(reply)
    if (run.status !== 'awaiting_approval')
      return fail(reply, 409, 'NOT_AWAITING_APPROVAL', 'This run is not waiting for an approval.')
    const mine = run.requested_by?.toLowerCase() === userId(req).toLowerCase()
    const rb = await readRunbook(run.runbook_key)
    if (!mine && !(rb && (await audienceOf(rb, run.app_id, viewerOf(req), opts.planDeps)).length))
      return fail(
        reply,
        403,
        'NOT_AN_APPROVER',
        'You are not one of the people who decide on this runbook.'
      )
    const note =
      typeof body(req).note === 'string' ? String(body(req).note).trim().slice(0, 500) : null
    const ok = await patchRun(
      run.id,
      {
        status: mine ? 'cancelled' : 'declined',
        declined_by: mine ? null : userId(req),
        decision_note: note || null,
        finished_at: new Date()
      },
      ['awaiting_approval']
    )
    if (!ok) return fail(reply, 409, 'RUN_CHANGED', 'The run changed meanwhile; look at it again.')
    await audit(
      req,
      mine ? 'hub-runbook-cancel' : 'hub-runbook-decline',
      run.id,
      `${run.runbook_name}${note ? ` — ${note}` : ''}`
    )
    if (!mine)
      await deliverHubNotice([run.requested_by], {
        subject: `Declined: ${run.runbook_name}`,
        message: note || 'Your runbook request was declined.',
        path: `/hub/runbooks?run=${run.id}`,
        source: { kind: 'hub-runbook', label: 'declined', id: run.id },
        why: 'You asked for this runbook.'
      }).catch(() => 0)
    return { data: (await withNames([(await readRun(run.id)) as RunRow]))[0] }
  })

  /** The requester starts an approved run (as themselves) within APPROVAL_TTL_MS. */
  app.post('/runbook-runs/:id/start', { preHandler: requireAuth }, async (req, reply) => {
    const run = await readableRun(req)
    if (!run) return notFound(reply)
    if (run.status !== 'approved')
      return fail(reply, 409, 'NOT_APPROVED', 'Only an approved run can be started here.')
    if (run.requested_by?.toLowerCase() !== userId(req).toLowerCase())
      return fail(reply, 403, 'NOT_REQUESTER', 'The person who asked for this run starts it.')
    if (!run.approved_at || Date.now() - Date.parse(run.approved_at) > APPROVAL_TTL_MS) {
      await patchRun(run.id, { status: 'expired', finished_at: new Date() }, ['approved'])
      return fail(reply, 409, 'APPROVAL_EXPIRED', 'The approval ran out; ask again.')
    }
    try {
      const plan = await replanStored(req, run)
      if (body(req).confirm !== plan.confirm)
        return fail(
          reply,
          400,
          'CONFIRM_REQUIRED',
          `Type the environment key (${plan.confirm}) to start`
        )
      const blockers = plan.blockers
      if (blockers.length) return fail(reply, 409, blockers[0].code, blockers[0].text, { blockers })
      const token = await claimRun(run, ['approved'], userId(req), lock())
      await audit(
        req,
        'hub-runbook-start',
        run.id,
        `${run.runbook_name} · ${plan.environment.key} (approved by another person)`
      )
      await launch(run, token, req, plan.environment.key)
      return reply
        .code(202)
        .send({ data: (await withNames([(await readRun(run.id)) as RunRow]))[0] })
    } catch (err) {
      return refusal(reply, err)
    }
  })

  /** Resumes an interrupted or failed run at its unfinished step, as whoever resumes it. */
  app.post('/runbook-runs/:id/resume', { preHandler: requireAuth }, async (req, reply) => {
    let run = await readableRun(req)
    if (!run) return notFound(reply)
    if (await healInterrupted([run], lock())) run = (await readRun(run.id)) as RunRow
    if (run.status !== 'interrupted' && run.status !== 'failed')
      return fail(reply, 409, 'NOT_RESUMABLE', 'Only an interrupted or failed run can be resumed.')
    const rb = await readRunbook(run.runbook_key)
    if (!rb) return fail(reply, 409, 'RUNBOOK_GONE', 'That runbook was deleted.')
    const v = viewerOf(req)
    if (!(await audienceOf(rb, run.app_id, v, opts.planDeps)).length)
      return fail(reply, 403, 'RUNBOOK_NOT_FOR_YOU', `${rb.name} is not one you may run.`)
    // Every step left must be one this person may run (the step routes would refuse anyway).
    const left = run.plan.slice(run.step_index)
    const owner = v.isAdmin || (await isAppOwner(run.app_id, v.userId))
    if (left.some((s) => (s.access === 'admin' ? !v.isAdmin : !owner)))
      return fail(
        reply,
        403,
        'RUNBOOK_STEP_NOT_ALLOWED',
        'You may not run every step that is left.'
      )
    const env = (await db('nivaro_hub_environments')
      .where({ id: run.environment_id })
      .first('key')) as { key: string } | undefined
    if (!env) return notFound(reply)
    if (body(req).confirm !== env.key)
      return fail(reply, 400, 'CONFIRM_REQUIRED', `Type the environment key (${env.key}) to resume`)
    if (run.incident_id != null) {
      const inc = await readIncident(run.incident_id)
      if (inc?.status !== 'open')
        return fail(reply, 409, 'INCIDENT_RESOLVED', 'That incident is resolved.')
    }
    try {
      const token = await claimRun(run, ['interrupted', 'failed'], userId(req), lock())
      await audit(
        req,
        'hub-runbook-resume',
        run.id,
        `${run.runbook_name} · ${env.key} at step ${run.step_index + 1}`
      )
      await launch(run, token, req, env.key)
      return reply
        .code(202)
        .send({ data: (await withNames([(await readRun(run.id)) as RunRow]))[0] })
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.post('/runbook-runs/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
    const run = await readableRun(req)
    if (!run) return notFound(reply)
    const mine =
      run.requested_by?.toLowerCase() === userId(req).toLowerCase() ||
      run.started_by?.toLowerCase() === userId(req).toLowerCase()
    if (!mine && !req.isAdmin && !(await isAppOwner(run.app_id, userId(req))))
      return fail(
        reply,
        403,
        'NOT_YOURS',
        'Only the person who started it, an owner or an administrator cancels a run.'
      )
    let ok = false
    if (run.status === 'running') ok = await patchRun(run.id, { status: 'cancelling' }, ['running'])
    else if (
      run.status === 'awaiting_approval' ||
      run.status === 'approved' ||
      run.status === 'interrupted'
    )
      ok = await patchRun(run.id, { status: 'cancelled', finished_at: new Date() }, [run.status])
    if (!ok) return fail(reply, 409, 'NOT_CANCELLABLE', 'This run is not running or waiting.')
    await audit(req, 'hub-runbook-cancel', run.id, run.runbook_name)
    return { data: (await withNames([(await readRun(run.id)) as RunRow]))[0] }
  })

  // ─── The one new action's Hub route ───────────────────────────────────────

  /** Asks the environment to drop its cached configuration (owners + admins). */
  app.post('/environments/:envId/caches/clear', { preHandler: requireAuth }, async (req, reply) => {
    const id = idParam((req.params as { envId?: string }).envId)
    const env =
      id === null
        ? null
        : ((await db('nivaro_hub_environments').where({ id }).first()) as
            | Record<string, unknown>
            | undefined)
    if (!env || (!req.isAdmin && !(await isAppOwner(Number(env.app_id), userId(req)))))
      return notFound(reply)
    const state = await clearAppCaches(
      {
        id: Number(env.id),
        app_id: Number(env.app_id),
        base_url: String(env.base_url ?? ''),
        hub_token: (env.hub_token as string | null) ?? null,
        placement_id: env.placement_id == null ? null : Number(env.placement_id)
      },
      opts.cacheDeps
    )
    await logActivity({
      action: 'hub-caches-clear',
      user: userId(req),
      collection: 'nivaro_hub_environments',
      item: String(env.id),
      comment: `${String(env.key)}: ${state}`,
      req
    })
    if (state !== 'cleared')
      return fail(
        reply,
        state === 'no_link' || state === 'too_old' ? 409 : 502,
        `CACHES_${state.toUpperCase()}`,
        `${String(env.key)} ${CACHE_STATE_WORDS[state]}.`
      )
    return { data: { state } }
  })

  // ─── Incident copilot ─────────────────────────────────────────────────────

  const readableIncident = async (req: FastifyRequest) => {
    const id = idParam((req.params as { id?: string }).id)
    const inc = id === null ? null : await readIncident(id)
    if (!inc) return null
    if (req.isAdmin || (await isAppOwner(inc.app_id, userId(req)))) return inc
    return null
  }

  app.get('/incidents/:id/likely-cause', { preHandler: requireAuth }, async (req, reply) => {
    const inc = await readableIncident(req)
    if (!inc) return notFound(reply)
    return { data: { ...(await likelyCause(inc)), ai_available: await aiAvailable() } }
  })

  const aiAvailable = async (): Promise<boolean> => {
    if (opts.copilotAi) return opts.copilotAi.ai != null
    try {
      const { getAiClient } = await import('../services/ai-client.js')
      return (await getAiClient()) != null
    } catch {
      return false
    }
  }

  app.post(
    '/incidents/:id/likely-cause/summary',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { askOwnSession } = await import('./hub-insight.js')
      // Spends the person's AI allowance: only their own browser session (as Ask the Hub).
      if (!opts.copilotAi && !askOwnSession(req))
        return fail(
          reply,
          403,
          'ASK_OWN_SESSION',
          'The AI summary works only in your own signed-in session in the Hub.'
        )
      const inc = await readableIncident(req)
      if (!inc) return notFound(reply)
      const cause = await likelyCause(inc)
      const envKey =
        inc.environment_id != null
          ? ((
              (await db('nivaro_hub_environments')
                .where({ id: inc.environment_id })
                .first('key')) as { key: string } | undefined
            )?.key ?? null)
          : null
      let adminBase = ''
      try {
        adminBase = (await import('../admin-base.js')).adminBaseUrl() ?? ''
      } catch {
        adminBase = ''
      }
      try {
        const out = await summarizeCause({ ...inc, environment_key: envKey }, cause, {
          adminBase,
          ...(opts.copilotAi ?? {})
        })
        await logActivity({
          action: 'hub-incident-copilot',
          user: userId(req),
          collection: 'nivaro_hub_incidents',
          item: String(inc.id),
          comment: `${cause.candidates.length} candidates`,
          req
        })
        return {
          data: {
            summary: out.summary,
            model: out.model,
            label: 'AI summary — check it against the evidence',
            candidates: cause.candidates.length
          }
        }
      } catch (err) {
        if (err instanceof CopilotAiError) return fail(reply, err.statusCode, err.code, err.message)
        const e = err as { statusCode?: number; code?: string; message?: string }
        if (e.statusCode === 429 || e.statusCode === 503)
          return fail(
            reply,
            e.statusCode,
            String(e.code ?? 'AI_UNAVAILABLE'),
            String(e.message ?? '')
          )
        req.log.warn({ code: e.code ?? null }, 'incident copilot summary failed')
        return fail(
          reply,
          502,
          'COPILOT_FAILED',
          'The AI summary could not be made right now. The list above stands on its own.'
        )
      }
    }
  )
}
