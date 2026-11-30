import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { adminBaseUrl } from '../admin-base.js'
import { db } from '../db/index.js'
import { runInBackgroundPool } from '../db/pool-context.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { hubScopeLevel } from '../services/hub/api/scopes.js'
import { executeApply, healInterrupted } from '../services/hub/code/apply.js'
import { exportFiles, objectId, parseFiles } from '../services/hub/code/files.js'
import {
  type CodeGit,
  codeGitCtx,
  commitActions,
  gitlabCodeGit,
  MAX_FILE_BYTES
} from '../services/hub/code/git.js'
import { type CodeLock, CodeLockError, defaultCodeLock } from '../services/hub/code/lock.js'
import { buildPlan, markRecreations, planMarkdown } from '../services/hub/code/plan.js'
import { kindsCatalog } from '../services/hub/code/registry.js'
import {
  autoApplyKey,
  type CodeSettings,
  configured,
  patchState,
  publicSettings,
  readSettings,
  readState,
  rotateWebhookSecret,
  saveSettings,
  webhookTokenOk
} from '../services/hub/code/settings.js'
import {
  type CodeRun,
  casRun,
  dropEvent,
  insertRun,
  listRuns,
  noteEvent,
  readRun,
  recentEvents,
  setEventOutcome
} from '../services/hub/code/store.js'
import { CodeError, type CodePlan, type HubCaller } from '../services/hub/code/types.js'
import { GitlabWriteError } from '../services/hub/gitlab-write.js'
import { hubModeEnabled } from '../services/hub/mode.js'
import { deliverHubNotice } from '../services/hub/notify-events.js'
import { hubAdminIds } from '../services/hub/releases/notify.js'

/**
 * Hub as code (Hub program 2, idea #21), mounted at /api/hub beside routes/hub.ts, only with
 * HUB=on (never in cloud mode). Every route is a Hub administrator's, except the GitLab webhook
 * (a bearer the route checks itself: X-Gitlab-Token against the stored SHA-256).
 *
 *   settings      where the repository is, deletes allowed per kind, auto-apply, webhook secret
 *   export        the live setup as YAML (GET /code/files) and Export to Git (one commit on a new
 *                 branch + a merge request; straight to the branch when the repository is empty)
 *   plan          the repository's branch (or a commit) against the live Hub → a stored run;
 *                 preview = pasted files, nothing stored; drift = the branch head now
 *   apply         POST /code/runs/:id/start with the typed short sha and the plan hash: re-planned
 *                 at start (STALE_PLAN), one apply at a time (Redis lock), every change made
 *                 through the Hub's own routes as the confirming admin (services/hub/code/apply.ts)
 *   webhook       a merge request into the branch gets the plan as a comment; a push to the branch
 *                 records a pending apply (and auto-applies when allowed)
 *
 * Audit: hub-code-settings, hub-code-webhook-secret, hub-code-export, hub-code-plan,
 * hub-code-apply-start / -end (commit sha in every one), hub-code-cancel, hub-code-comment.
 */

type Body = Record<string, unknown>

function body(req: FastifyRequest): Body {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {}
}

function fail(reply: FastifyReply, status: number, code: string, error: string, extra = {}) {
  return reply.code(status).send({ error, code, ...extra })
}

const userId = (req: FastifyRequest) => String(req.user?.id ?? '')
const SHA_RE = /^[0-9a-f]{40}$/i
const SHORT = 7

export interface CodeRouteOpts {
  /** Tests: the repository (default GitLab through the settings' connection or target). */
  git?: (s: CodeSettings) => Promise<CodeGit>
  /** Tests: the person's in-process caller of Hub routes. */
  callAs?: (req: FastifyRequest) => HubCaller
  /** Tests: the auto-apply key's caller. */
  keyCaller?: (key: string) => HubCaller
  /** Tests: background work is awaited before the route answers. */
  awaitRuns?: boolean
  lock?: CodeLock
  /** Tests: notices to admins. */
  notify?: typeof deliverHubNotice
  /** Tests: handed the poll tick (the cron's body) so it can be run on demand. */
  pollRef?: { run?: () => Promise<void> }
}

/** The webhook's failed-token budget per address, and accepted deliveries per minute. */
export const HOOK_FAILURES_MAX = 20
export const HOOK_FAILURE_WINDOW_S = 600
export const HOOK_ACCEPTED_PER_MINUTE = 60

interface CountRedis {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
}

async function overBudget(
  redis: CountRedis | undefined,
  key: string,
  max: number,
  windowS: number
): Promise<boolean> {
  if (!redis?.incr) return false
  try {
    const n = Number(await redis.incr(key))
    if (n === 1) await redis.expire(key, windowS)
    return n > max
  } catch {
    return false
  }
}

/** Settings + verdicts read in onRequest, handed to the handler. */
const verified = new WeakMap<object, CodeSettings>()

function hubUrl(): string | null {
  try {
    return adminBaseUrl()?.replace(/\/+$/, '') ?? null
  } catch {
    return null
  }
}

export async function hubCodeRoutes(app: FastifyInstance, opts: CodeRouteOpts = {}): Promise<void> {
  if (!hubModeEnabled()) return
  const prefix = app.prefix || '/api/hub'
  const lock = () => opts.lock ?? defaultCodeLock()
  const notify = opts.notify ?? deliverHubNotice
  const redis = () => (app as unknown as { redis?: CountRedis }).redis

  const gitOf = async (s: CodeSettings): Promise<CodeGit> =>
    opts.git ? opts.git(s) : gitlabCodeGit(await codeGitCtx(s))

  /** The person, in-process, as they came (the runbook pattern). */
  const callAs = (req: FastifyRequest): HubCaller => {
    if (opts.callAs) return opts.callAs(req)
    let fetcher: typeof fetch | null = null
    return async (method, path, payload) => {
      if (!fetcher) {
        const { injectFetch } = await import('./mcp.js')
        fetcher = injectFetch(app, req, {
          cookie: true,
          inner: req.mcpInner === true,
          app: 'hub-code'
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

  /** The auto-apply key, in-process: the credential gate and every route judge it as a key. */
  const keyCaller = (key: string): HubCaller => {
    if (opts.keyCaller) return opts.keyCaller(key)
    return async (method, path, payload) => {
      const res = await app.inject({
        method,
        url: `${prefix}${path}`,
        headers: {
          authorization: `Bearer ${key}`,
          'x-nivaro-app': 'hub-code',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' })
        },
        payload: payload === undefined ? undefined : JSON.stringify(payload)
      })
      let json: Record<string, unknown> | null = null
      try {
        json = res.json() as Record<string, unknown>
      } catch {
        json = null
      }
      return { status: res.statusCode, json }
    }
  }

  const audit = (
    user: string | null,
    action: string,
    item: number | string | null,
    comment: Record<string, unknown>,
    req?: FastifyRequest
  ) =>
    logActivity({
      action,
      user: user && /^[0-9a-f-]{36}$/i.test(user) ? user : null,
      collection: 'nivaro_hub_code_runs',
      item: item == null ? undefined : String(item),
      comment: JSON.stringify(comment).slice(0, 1000),
      req
    }).catch(() => null)

  function refusal(reply: FastifyReply, err: unknown) {
    if (err instanceof CodeError)
      return fail(reply, err.status, err.code, err.message, err.extra ?? {})
    if (err instanceof CodeLockError) return fail(reply, 503, err.code, err.message)
    if (err instanceof GitlabWriteError)
      return fail(reply, 502, err.code, `GitLab: ${err.message}`, { step: err.step })
    throw err
  }

  /** Plan the files at one commit of the configured folder. */
  async function planAt(s: CodeSettings, git: CodeGit, sha: string, ref: string | null) {
    const files = await git.files(s.folder, sha)
    return buildPlan(files, { allowDelete: s.allow_delete, ref, sha })
  }

  const driftCounts = (plan: CodePlan) => ({
    only_in_repo: plan.counts.create,
    different: plan.counts.update,
    only_in_hub: plan.counts.not_in_repo + plan.counts.delete,
    read_only: plan.counts.read_only,
    refused: plan.refusals.length
  })

  // ─── Applying ──────────────────────────────────────────────────────────────

  /**
   * Starts a planned run: re-plans the commit (STALE_PLAN when the plan moved), takes the lock,
   * marks it applying and runs it in the background with `caller`.
   */
  async function startApply(
    run: CodeRun,
    s: CodeSettings,
    caller: HubCaller,
    who: { user: string; acted_as: string; auto?: boolean },
    req?: FastifyRequest
  ): Promise<CodeRun> {
    if (!run.source_sha) throw new CodeError('NO_COMMIT', 'This plan names no commit.', 409)
    const git = await gitOf(s)
    const fresh = await planAt(s, git, run.source_sha, run.source_ref)
    if (fresh.hash !== run.plan_hash) {
      await casRun(run.id, ['planned'], {
        status: 'stale',
        error_code: 'STALE_PLAN',
        error: 'The Hub or the settings changed since this plan was made.',
        finished_at: new Date()
      })
      throw new CodeError(
        'STALE_PLAN',
        'The Hub changed since this plan was made. Plan again and check the new plan.',
        409,
        { plan: fresh }
      )
    }
    if (fresh.refusals.length)
      throw new CodeError(
        'PLAN_REFUSED',
        `The plan has ${fresh.refusals.length} refusal${fresh.refusals.length === 1 ? '' : 's'}: fix them in the repository first.`,
        409
      )
    const l = lock()
    const token = await l.take()
    if (!token)
      throw new CodeError('APPLY_RUNNING', 'Another apply is running. Wait for it to finish.', 409)
    const moved = await casRun(run.id, ['planned'], {
      status: 'applying',
      confirmed_by: /^[0-9a-f-]{36}$/i.test(who.user) ? who.user : null,
      acted_as: who.acted_as.slice(0, 120),
      started_at: new Date(),
      heartbeat_at: new Date()
    })
    if (!moved) {
      await l.release(token)
      throw new CodeError(
        'NOT_PLANNED',
        'This plan was started, cancelled or replaced meanwhile.',
        409
      )
    }
    const started = (await readRun(run.id)) as CodeRun
    await audit(
      who.user,
      'hub-code-apply-start',
      run.id,
      {
        run_id: run.id,
        sha: run.source_sha,
        ref: run.source_ref,
        add: fresh.counts.create,
        change: fresh.counts.update,
        delete: fresh.counts.delete,
        acted_as: who.acted_as,
        ...(who.auto ? { auto: true, key_hint: s.auto_apply_key_hint } : {})
      },
      req
    )
    const job = executeApply(started, fresh, token, {
      call: caller,
      lock: l,
      log: (err, where) => app.log.warn({ err }, `hub code apply: ${where}`)
    })
      .then(async (out) => {
        await audit(who.user, 'hub-code-apply-end', run.id, {
          run_id: run.id,
          sha: run.source_sha,
          result: out.status,
          steps: out.steps.length,
          acted_as: who.acted_as,
          ...(out.error_code ? { code: out.error_code, reason: out.error } : {})
        })
        if (out.status === 'failed')
          await notify(await hubAdminIds(), {
            subject: `Hub as code: the apply of ${String(run.source_sha).slice(0, SHORT)} stopped`,
            message: `${out.error ?? 'A step was refused.'}`.slice(0, 900),
            path: `/hub/as-code?run=${run.id}`,
            source: { kind: 'hub-code', label: 'apply', id: run.id },
            why: 'You administer the Hub.'
          }).catch(() => 0)
      })
      .catch((err) => app.log.warn({ err, run: run.id }, 'hub code apply failed'))
    if (opts.awaitRuns) await job
    return (await readRun(run.id)) as CodeRun
  }

  /**
   * The branch moved to `sha` (a merge, a push): plan it, keep the drift, record a pending apply
   * (one per commit), tell the admins, and auto-apply when every change is of a kind allowed.
   */
  async function onBranchMoved(s: CodeSettings, sha: string, trigger: 'webhook' | 'poll') {
    const previous = (await readState()).main_sha
    await patchState({ main_sha: sha, main_seen_at: new Date().toISOString() })
    // One claim per commit (unique row): a webhook and the poll seeing the same merge, or two
    // deliveries at once, make one pending apply and one notice. Released when planning fails, so
    // the next delivery or poll tries again.
    const claim = `branch:${sha}`
    if (!(await noteEvent({ kind: 'branch', uuid: claim, sha }))) return
    try {
      await planBranchCommit(s, sha, trigger, previous)
    } catch (err) {
      await dropEvent(claim).catch(() => undefined)
      throw err
    }
  }

  async function planBranchCommit(
    s: CodeSettings,
    sha: string,
    trigger: 'webhook' | 'poll',
    previous: string | null
  ) {
    const git = await gitOf(s)
    const plan = await planAt(s, git, sha, s.branch)
    // Auto-apply never re-creates something that was already in the repository at the branch's
    // previous head and is not in the Hub (an admin removed it there), nor creates anything when
    // the Hub has no previous head to compare with.
    let prevIds: Set<string> | null = null
    if (previous && previous !== sha) {
      try {
        prevIds = new Set(parseFiles(await git.files(s.folder, previous)).objects.map(objectId))
      } catch {
        prevIds = null
      }
    }
    markRecreations(plan, prevIds)
    await patchState({
      drift: { sha, checked_at: new Date().toISOString(), counts: driftCounts(plan) }
    })
    const changes = plan.counts.create + plan.counts.update + plan.counts.delete
    const id = await insertRun({
      kind: 'apply',
      status: changes ? 'planned' : 'unchanged',
      trigger,
      source_ref: s.branch,
      source_sha: sha,
      plan
    })
    if (!changes) return
    const key = autoApplyKey(s)
    const auto =
      s.auto_apply &&
      !!key &&
      !plan.refusals.length &&
      plan.kinds.length > 0 &&
      plan.kinds.every((k) => s.auto_apply_kinds.includes(k)) &&
      // Each change judged on its own diff: one that loosens a control (or deletes) always
      // waits for a person's typed confirm.
      plan.ops.every(
        (o) => !(o.action === 'create' || o.action === 'update' || o.action === 'delete') || o.safe
      )
    if (auto && key) {
      const run = (await readRun(id)) as CodeRun
      try {
        await startApply(run, s, keyCaller(key), {
          user: s.auto_apply_by ?? '',
          acted_as: `auto-apply key …${s.auto_apply_key_hint ?? ''} (saved by ${s.auto_apply_by ?? 'unknown'})`,
          auto: true
        })
        return
      } catch (err) {
        app.log.warn({ err, run: id }, 'hub code auto-apply did not start')
      }
    }
    await notify(await hubAdminIds(), {
      subject: `Hub as code: ${String(sha).slice(0, SHORT)} is waiting to be applied`,
      message: `${plan.counts.create} to add, ${plan.counts.update} to change, ${plan.counts.delete} to delete${
        plan.refusals.length ? ` — ${plan.refusals.length} refused` : ''
      }.`,
      path: `/hub/as-code?run=${id}`,
      source: { kind: 'hub-code', label: 'pending apply', id },
      why: 'You administer the Hub.',
      action: 'review'
    }).catch(() => 0)
  }

  // ─── Settings ──────────────────────────────────────────────────────────────

  app.get('/code/settings', { preHandler: requireAdmin }, async () => {
    const s = await readSettings()
    const [connections, targets] = await Promise.all([
      db('nivaro_hub_connections')
        .where({ provider: 'gitlab' })
        .select('id', 'name', 'status')
        .orderBy('name')
        .catch(() => []),
      db('nivaro_hub_targets')
        .where({ kind: 'gitlab' })
        .select('id', 'name')
        .orderBy('name')
        .catch(() => [])
    ])
    const base = hubUrl()
    return {
      data: {
        settings: publicSettings(s),
        kinds: kindsCatalog(),
        sources: {
          connections: (connections as Array<Record<string, unknown>>).map((c) => ({
            id: Number(c.id),
            name: String(c.name),
            status: String(c.status ?? '')
          })),
          targets: (targets as Array<Record<string, unknown>>).map((t) => ({
            id: Number(t.id),
            name: String(t.name)
          }))
        },
        webhook_url: base ? `${base}/api/hub/code/webhook` : null
      }
    }
  })

  // Who is calling (the settings form proves an auto-apply key with it).
  app.get('/code/whoami', { preHandler: requireAdmin }, async (req) => ({
    data: {
      admin: req.isAdmin === true,
      auth: req.authMethod ?? null,
      hub_scope: hubScopeLevel(req.apiKeyScopes)
    }
  }))

  app.put('/code/settings', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const b = body(req)
      const saved = await saveSettings(b, userId(req), async (key) => {
        const res = await keyCaller(key)('GET', '/code/whoami')
        if (res.status === 401) return 'That API key is not valid.'
        if (res.status === 403)
          return 'That API key does not belong to a Hub administrator, or lacks hub:read.'
        const d = (res.json?.data ?? {}) as Record<string, unknown>
        if (res.status !== 200 || d.admin !== true)
          return 'That API key does not belong to a Hub administrator.'
        if (d.hub_scope !== 'write') return 'That API key needs the hub:write scope.'
        return null
      })
      await audit(
        userId(req),
        'hub-code-settings',
        null,
        {
          fields: Object.keys(b).filter((k) => k !== 'auto_apply_key'),
          key_changed: 'auto_apply_key' in b
        },
        req
      )
      return { data: { settings: publicSettings(saved) } }
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.post('/code/webhook-secret', { preHandler: requireAdmin }, async (req) => {
    const secret = await rotateWebhookSecret(userId(req))
    await audit(userId(req), 'hub-code-webhook-secret', null, { hint: secret.slice(-4) }, req)
    const base = hubUrl()
    return {
      data: { secret, webhook_url: base ? `${base}/api/hub/code/webhook` : null }
    }
  })

  // ─── Export ────────────────────────────────────────────────────────────────

  app.get('/code/files', { preHandler: requireAdmin }, async () => {
    const s = await readSettings()
    const files = await exportFiles()
    return {
      data: {
        folder: s.folder,
        files: [...files].map(([path, content]) => ({ path, content }))
      }
    }
  })

  app.post('/code/export', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const s = await readSettings()
      const git = await gitOf(s)
      const want = await exportFiles()
      const head = await git.head(s.branch)
      const have = head ? await git.files(s.folder, head) : new Map<string, string>()
      const actions = commitActions(s.folder, have, want)
      if (!actions.length) {
        const id = await insertRun({
          kind: 'export',
          status: 'unchanged',
          trigger: 'manual',
          source_ref: s.branch,
          source_sha: head || null,
          requested_by: userId(req)
        })
        return { data: { run: await readRun(id), changed: 0, mr: null } }
      }
      const stamp = new Date()
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\..*$/, '')
        .replace('T', '-')
      const message = `Hub setup exported from the Hub (${actions.length} file${actions.length === 1 ? '' : 's'})`
      let branch = s.branch
      let mr: { iid: number; web_url: string | null } | null = null
      let sha: string
      if (!head) {
        // An empty repository (no branch yet): nothing to review against — the first export is
        // the branch's first commit.
        sha = await git.commit({ branch, message, actions })
      } else {
        branch = `hub/export-${stamp}`
        sha = await git.commit({ branch, startBranch: s.branch, message, actions })
        mr = await git.openMergeRequest({
          source: branch,
          target: s.branch,
          title: 'Hub setup: export from the Hub',
          description: `The Hub's live setup, exported by ${
            req.user?.email ?? 'a Hub administrator'
          } at ${new Date().toISOString()} (Hub-side commit ${sha.slice(0, 7)}). At that moment, merging it changes nothing in the Hub. If the Hub changes before this is merged, the merge is planned like any other: the plan shows what it would undo.`
        })
      }
      const id = await insertRun({
        kind: 'export',
        status: 'exported',
        trigger: 'manual',
        source_ref: branch,
        source_sha: sha,
        mr_iid: mr?.iid ?? null,
        branch,
        requested_by: userId(req)
      })
      await audit(
        userId(req),
        'hub-code-export',
        id,
        { run_id: id, sha, branch, mr_iid: mr?.iid ?? null, files: actions.length },
        req
      )
      return { data: { run: await readRun(id), changed: actions.length, mr } }
    } catch (err) {
      return refusal(reply, err)
    }
  })

  // ─── Plan, preview, drift ──────────────────────────────────────────────────

  app.post('/code/plan', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const s = await readSettings()
      const git = await gitOf(s)
      const raw = typeof body(req).ref === 'string' ? String(body(req).ref).trim() : ''
      const ref = raw || s.branch
      const sha = SHA_RE.test(ref) ? ref.toLowerCase() : await git.head(ref)
      if (!sha) return fail(reply, 404, 'NO_SUCH_REF', `The repository has no branch ${ref}.`)
      const plan = await planAt(s, git, sha, ref)
      const id = await insertRun({
        kind: 'apply',
        status:
          plan.counts.create + plan.counts.update + plan.counts.delete ? 'planned' : 'unchanged',
        trigger: 'manual',
        source_ref: ref,
        source_sha: sha,
        plan,
        requested_by: userId(req)
      })
      if (ref === s.branch)
        await patchState({
          main_sha: sha,
          main_seen_at: new Date().toISOString(),
          drift: { sha, checked_at: new Date().toISOString(), counts: driftCounts(plan) }
        })
      return { data: { run: await readRun(id) } }
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.post('/code/preview/plan', { preHandler: requireAdmin }, async (req, reply) => {
    const s = await readSettings()
    const list = body(req).files
    if (!Array.isArray(list) || list.length === 0 || list.length > 200)
      return fail(reply, 400, 'BAD_FILES', 'files is a list of 1–200 {path, content}.')
    const files = new Map<string, string>()
    for (const f of list as Array<Record<string, unknown>>) {
      const path = typeof f?.path === 'string' ? f.path.trim().replace(/^\/+/, '') : ''
      const content = typeof f?.content === 'string' ? f.content : null
      if (!path || path.length > 300 || path.includes('..') || content == null)
        return fail(
          reply,
          400,
          'BAD_FILES',
          'Each file has a path (inside the folder) and content.'
        )
      if (Buffer.byteLength(content) > MAX_FILE_BYTES)
        return fail(reply, 400, 'FILE_TOO_BIG', `${path} is larger than 1 MB.`)
      files.set(path, content)
    }
    const plan = await buildPlan(files, { allowDelete: s.allow_delete, ref: null, sha: null })
    return { data: { plan, markdown: planMarkdown(plan, { hubUrl: hubUrl() }) } }
  })

  app.post('/code/drift/plan', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      const s = await readSettings()
      const git = await gitOf(s)
      const sha = await git.head(s.branch)
      if (!sha)
        return {
          data: { sha: null, plan: null, note: 'The repository has no branch yet: export first.' }
        }
      const plan = await planAt(s, git, sha, s.branch)
      await patchState({
        drift: { sha, checked_at: new Date().toISOString(), counts: driftCounts(plan) }
      })
      return { data: { sha, plan } }
    } catch (err) {
      return refusal(reply, err)
    }
  })

  // ─── Status and runs ───────────────────────────────────────────────────────

  app.get('/code/status', { preHandler: requireAdmin }, async () => {
    const s = await readSettings()
    const runs = await listRuns({ limit: 20 })
    await healInterrupted(runs)
    return {
      data: {
        settings: publicSettings(s),
        state: await readState(),
        runs: await listRuns({ limit: 20 }),
        events: await recentEvents(10)
      }
    }
  })

  app.get('/code/runs', { preHandler: requireAdmin }, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    const kind = q.kind === 'export' || q.kind === 'apply' ? q.kind : undefined
    const runs = await listRuns({ limit: Number(q.limit) || 30, kind })
    await healInterrupted(runs)
    return { data: await listRuns({ limit: Number(q.limit) || 30, kind }) }
  })

  app.get('/code/runs/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const run = Number.isSafeInteger(id) && id > 0 ? await readRun(id) : null
    if (!run) return fail(reply, 404, 'NOT_FOUND', 'Not found')
    await healInterrupted([run])
    const fresh = (await readRun(id)) as CodeRun
    return {
      data: {
        ...fresh,
        markdown: fresh.plan ? planMarkdown(fresh.plan, { hubUrl: hubUrl() }) : null
      }
    }
  })

  app.post('/code/runs/:id/start', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const run = Number.isSafeInteger(id) && id > 0 ? await readRun(id) : null
    if (!run || run.kind !== 'apply') return fail(reply, 404, 'NOT_FOUND', 'Not found')
    if (run.status !== 'planned')
      return fail(reply, 409, 'NOT_PLANNED', `This plan is ${run.status}; plan again.`)
    const b = body(req)
    const short = String(run.source_sha ?? '')
      .slice(0, SHORT)
      .toLowerCase()
    if (typeof b.confirm !== 'string' || b.confirm.trim().toLowerCase() !== short)
      return fail(reply, 400, 'CONFIRM_REQUIRED', `Type ${short} (the commit) to apply it.`)
    if (typeof b.plan_hash !== 'string' || b.plan_hash !== run.plan_hash)
      return fail(reply, 409, 'STALE_PLAN', 'This is not the plan you looked at. Open it again.')
    try {
      const s = await readSettings()
      const started = await startApply(
        run,
        s,
        callAs(req),
        { user: userId(req), acted_as: req.user?.email ? String(req.user.email) : userId(req) },
        req
      )
      return reply.code(202).send({ data: started })
    } catch (err) {
      return refusal(reply, err)
    }
  })

  app.post('/code/runs/:id/cancel', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const run = Number.isSafeInteger(id) && id > 0 ? await readRun(id) : null
    if (!run) return fail(reply, 404, 'NOT_FOUND', 'Not found')
    if (!(await casRun(id, ['planned'], { status: 'cancelled', finished_at: new Date() })))
      return fail(reply, 409, 'NOT_PLANNED', `This plan is ${run.status}.`)
    await audit(userId(req), 'hub-code-cancel', id, { run_id: id, sha: run.source_sha }, req)
    return { data: await readRun(id) }
  })

  // ─── Merge requests ────────────────────────────────────────────────────────

  async function commentPlan(s: CodeSettings, git: CodeGit, iid: number, sha: string) {
    // The sha is GitLab's own answer for the merge request (mergeRequest), never a payload's.
    if (!(await noteEvent({ kind: 'comment', uuid: `comment:${iid}:${sha}`, mr_iid: iid, sha })))
      return { posted: false, duplicate: true, plan: null as CodePlan | null }
    let plan: CodePlan
    try {
      plan = await planAt(s, git, sha, `!${iid}`)
      await git.comment(iid, planMarkdown(plan, { hubUrl: hubUrl() }))
    } catch (err) {
      await dropEvent(`comment:${iid}:${sha}`).catch(() => undefined)
      throw err
    }
    await setEventOutcome(`comment:${iid}:${sha}`, 'posted', `${plan.ops.length} ops`)
    return { posted: true, duplicate: false, plan }
  }

  app.post(
    '/code/merge-requests/:iid/comment',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const iid = Number((req.params as { iid: string }).iid)
      if (!Number.isSafeInteger(iid) || iid < 1) return fail(reply, 404, 'NOT_FOUND', 'Not found')
      try {
        const s = await readSettings()
        const git = await gitOf(s)
        const mr = await git.mergeRequest(iid)
        if (!mr || !mr.sha) return fail(reply, 404, 'NOT_FOUND', `No merge request !${iid}.`)
        const out = await commentPlan(s, git, iid, mr.sha)
        await audit(
          userId(req),
          'hub-code-comment',
          iid,
          { mr_iid: iid, sha: mr.sha, posted: out.posted },
          req
        )
        return {
          data: { posted: out.posted, duplicate: out.duplicate, counts: out.plan?.counts ?? null }
        }
      } catch (err) {
        return refusal(reply, err)
      }
    }
  )

  // ─── GitLab webhook ────────────────────────────────────────────────────────

  app.post(
    '/code/webhook',
    {
      bodyLimit: 2 * 1024 * 1024,
      onRequest: async (req, reply) => {
        const s = await readSettings()
        const raw = req.headers['x-gitlab-token']
        const token = (Array.isArray(raw) ? raw[0] : raw)?.trim() || undefined
        if (!configured(s) || !webhookTokenOk(s, token)) {
          if (
            await overBudget(
              redis(),
              `rl:hook:hub-code:${req.ip}`,
              HOOK_FAILURES_MAX,
              HOOK_FAILURE_WINDOW_S
            )
          ) {
            reply.header('Retry-After', String(HOOK_FAILURE_WINDOW_S))
            return reply.code(429).send({ error: 'Too Many Requests' })
          }
          return reply.code(401).send({ error: 'Unauthorized' })
        }
        if (await overBudget(redis(), 'rl:hook:hub-code:accepted', HOOK_ACCEPTED_PER_MINUTE, 60)) {
          reply.header('Retry-After', '60')
          return reply.code(429).send({ error: 'Too Many Requests' })
        }
        verified.set(req, s)
      }
    },
    async (req, reply) => {
      const s = verified.get(req)
      if (!s) return reply.code(401).send({ error: 'Unauthorized' })
      const b = body(req)
      const head = (h: string) => {
        const v = req.headers[h]
        return ((Array.isArray(v) ? v[0] : v) ?? '').trim()
      }
      const kind = (head('x-gitlab-event') || String(b.object_kind ?? '')).slice(0, 32)
      const attrs = (b.object_attributes ?? {}) as Record<string, unknown>
      const lastCommit = (attrs.last_commit ?? {}) as Record<string, unknown>
      const sha = String(b.object_kind === 'push' ? (b.after ?? '') : (lastCommit.id ?? ''))
      const uuid =
        head('x-gitlab-event-uuid').slice(0, 80) ||
        createHash('sha256')
          .update(`${kind}|${String(attrs.iid ?? '')}|${sha}|${String(attrs.action ?? '')}`)
          .digest('hex')
      if (
        !(await noteEvent({
          kind: 'webhook',
          uuid: `hook:${uuid}`,
          sha: SHA_RE.test(sha) ? sha : null,
          mr_iid: Number(attrs.iid) || null
        }))
      )
        return reply.send({ ok: true, duplicate: true })
      await patchState({ last_webhook_at: new Date().toISOString() })
      const work = async () => {
        let outcome = 'ignored'
        try {
          if (b.object_kind === 'merge_request') {
            const iid = Number(attrs.iid)
            const action = String(attrs.action ?? '')
            if (
              ['open', 'reopen', 'update'].includes(action) &&
              Number.isSafeInteger(iid) &&
              iid > 0
            ) {
              // The payload only says which merge request to look at: its target, state and head
              // commit are read from GitLab (a forged delivery cannot pick what gets planned).
              const git = await gitOf(s)
              const mr = await git.mergeRequest(iid)
              if (
                mr &&
                mr.state === 'opened' &&
                mr.target_branch === s.branch &&
                SHA_RE.test(mr.sha)
              ) {
                const out = await commentPlan(s, git, iid, mr.sha.toLowerCase())
                outcome = out.posted ? 'commented' : 'duplicate'
              }
            }
          } else if (b.object_kind === 'push') {
            if (String(b.ref ?? '') === `refs/heads/${s.branch}`) {
              // The branch head is read from GitLab; the payload's `after` is never trusted.
              const head = (await (await gitOf(s)).head(s.branch)).toLowerCase()
              if (SHA_RE.test(head)) {
                await onBranchMoved(s, head, 'webhook')
                outcome = head === sha.toLowerCase() ? 'planned' : 'planned-head'
              }
            }
          }
        } catch (err) {
          outcome = 'failed'
          app.log.warn({ err: (err as Error)?.name ?? 'Error' }, 'hub code webhook')
        }
        await setEventOutcome(`hook:${uuid}`, outcome).catch(() => undefined)
      }
      // Tests: the work is done before the answer (an inject resolves once the answer is sent).
      if (opts.awaitRuns) {
        await runInBackgroundPool(work).catch(() => undefined)
        return reply.send({ ok: true })
      }
      await reply.send({ ok: true })
      void runInBackgroundPool(work).catch(() => undefined)
      return reply
    }
  )

  // ─── Poll: a merge the webhook did not report, and drift ───────────────────

  /** One poll tick: a merge the webhook did not report becomes a pending apply; else drift. */
  const pollOnce = async () => {
    const s = await readSettings()
    if (!configured(s)) return
    const git = await gitOf(s)
    const sha = await git.head(s.branch)
    if (!sha) return
    const state = await readState()
    if (sha !== state.main_sha) await onBranchMoved(s, sha, 'poll')
    else {
      const plan = await planAt(s, git, sha, s.branch)
      await patchState({
        drift: { sha, checked_at: new Date().toISOString(), counts: driftCounts(plan) }
      })
    }
  }
  if (opts.pollRef) opts.pollRef.run = pollOnce

  if (app.cron) {
    app.cron.schedule('hub-code-poll', '*/10 * * * *', pollOnce, {
      quiet: true,
      idempotent: 'safe',
      description:
        'Every 10 minutes (Hub only, when Hub as code is set up) — reads the repository branch head: a new commit the webhook did not report becomes a pending apply (one per commit; auto-applied when allowed), otherwise the drift between the branch and the live Hub is refreshed.'
    })
  }
}
