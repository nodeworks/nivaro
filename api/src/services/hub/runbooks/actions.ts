import { plainBannerText } from '../../hub-link/status-banner.js'

/**
 * The fixed action registry runbooks are built from (Hub program 2, idea #18). Every action is
 * something the Hub already does from a button, and runs ONLY by calling that button's own Hub
 * route in-process as the person who started the runbook (see run.ts: the person's own session
 * or bearer through injectFetch, never the MCP inner marker). So each step meets every gate the
 * button meets — owner/admin, freeze, deploy window, open move, creation, checklist, archived app,
 * the typed confirm — and writes the action's own audit row. Nothing here reaches Docker, a
 * provider, a database or a shell; `run` only speaks HTTP to /api/hub routes through `call`.
 *
 * `access` says who the underlying route lets do it (`admin` = Hub administrators only, `owner` =
 * administrators and the app's owners); the plan uses it to tell a person which steps they may
 * not run BEFORE anything starts (the route would refuse anyway).
 */

export const ACTION_KEYS = [
  'restart_stack',
  'apply_now',
  'rollback',
  'scale_role',
  'freeze',
  'unfreeze',
  'banner_on',
  'banner_off',
  'smoke',
  'rotate_hub_token',
  'clear_caches',
  'resume_data_run',
  'wait'
] as const
export type ActionKey = (typeof ACTION_KEYS)[number]
export const isActionKey = (v: unknown): v is ActionKey =>
  typeof v === 'string' && (ACTION_KEYS as readonly string[]).includes(v)

export type ArgType = 'int' | 'text' | 'choice' | 'version'

export interface ArgSpec {
  name: string
  label: string
  type: ArgType
  required: boolean
  min?: number
  max?: number
  max_length?: number
  options?: readonly string[]
  /** Used when the step gives no value (and no parameter fills it). */
  default?: string | number
  help?: string
}

export type ArgValue = string | number
export type Args = Record<string, ArgValue>

/** What one step runs against: the environment, the incident (if any), the typed key. */
export interface ActionContext {
  env: { id: number; key: string; app_id: number; docker: boolean }
  incidentId: number | null
  /** The environment key the person typed for the whole runbook (each action's own confirm). */
  confirm: string
}

export interface CallAnswer {
  status: number
  json: Record<string, unknown> | null
}
/** One request to a Hub route as the person: `path` is under /api/hub. */
export type HubCall = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown
) => Promise<CallAnswer>

export interface StepOutcome {
  ok: boolean
  code?: string
  message: string
  /** The run the step started (deploy, scale run, smoke run, data run, freeze). */
  ref?: { kind: string; id: number }
  /** A Hub page to look at what happened. */
  link?: string
}

export interface RunOpts {
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** True once the runbook was cancelled: waits stop at once. */
  cancelled: () => Promise<boolean>
  /** Poll interval for waits (tests: 0). */
  pollMs: number
}

export interface Refusal {
  refused: true
  code: string
  message: string
}

const refuse = (code: string, message: string): Refusal => ({ refused: true, code, message })
export const isRefusal = (v: unknown): v is Refusal =>
  !!v && typeof v === 'object' && (v as { refused?: unknown }).refused === true

export interface ActionDef {
  key: ActionKey
  label: string
  /** Who the underlying route allows: administrators only, or owners too. */
  access: 'admin' | 'owner'
  /** The environment must have a Docker stack (the route answers NOT_DOCKER otherwise). */
  docker?: boolean
  /** `required`: only from an incident. */
  incident?: 'required'
  args: readonly ArgSpec[]
  /** Plain words for the plan ("Roll back to 0.3.224"). */
  describe(args: Args, ctx: Pick<ActionContext, 'env' | 'incidentId'>): string
  /** Plan-time resolution (as the person): turns "previous" into a concrete value. */
  resolve?(args: Args, ctx: ActionContext, call: HubCall): Promise<Args | Refusal>
  run(args: Args, ctx: ActionContext, call: HubCall, o: RunOpts): Promise<StepOutcome>
}

/** How long a step waits for the run it started before it says so and stops. */
export const WAIT_BUDGET_MS = 45 * 60_000
export const POLL_MS = 5_000

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v))
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v))

/** The route's refusal in plain words: `{error, code}` (Hub routes) or `message`. */
export function refusalOf(a: CallAnswer, fallback: string): StepOutcome {
  const j = a.json ?? {}
  const code = str(j.code) || (a.status === 404 ? 'NOT_FOUND' : `HTTP_${a.status}`)
  const message =
    str(j.error) && str(j.error) !== 'Forbidden'
      ? str(j.error)
      : str(j.message) ||
        (a.status === 403
          ? 'You may not do this here.'
          : a.status === 404
            ? 'Not found (or not yours to change).'
            : fallback)
  return { ok: false, code, message: message.slice(0, 500) }
}

const okStatus = (s: number) => s >= 200 && s < 300
const dataOf = (a: CallAnswer) => (a.json?.data ?? {}) as Record<string, unknown>

/**
 * Polls `path` until `judge` says the run ended. A cancelled runbook stops waiting at once (the
 * run it started goes on by itself — say so).
 */
export async function waitFor(
  call: HubCall,
  path: string,
  judge: (d: Record<string, unknown>) => StepOutcome | null,
  o: RunOpts,
  what: string,
  ref: StepOutcome['ref'],
  link?: string
): Promise<StepOutcome> {
  const until = o.now() + WAIT_BUDGET_MS
  for (;;) {
    const a = await call('GET', path)
    if (okStatus(a.status)) {
      const out = judge(dataOf(a))
      if (out) return { ...out, ref, ...(link ? { link } : {}) }
    } else if (a.status === 401)
      // The person's sign-in ended (or was revoked) mid-run: stop at once, never poll to the end.
      return {
        ok: false,
        code: 'SIGNED_OUT',
        message: `Your sign-in ended while waiting; ${what} goes on by itself. Sign in and resume or cancel.`,
        ref,
        ...(link ? { link } : {})
      }
    else if (a.status === 404 || a.status === 403) return { ...refusalOf(a, what), ref }
    if (await o.cancelled())
      return {
        ok: false,
        code: 'RUNBOOK_CANCELLED',
        message: `Stopped waiting — ${what} goes on by itself.`,
        ref,
        ...(link ? { link } : {})
      }
    if (o.now() >= until)
      return {
        ok: false,
        code: 'STEP_TIMEOUT',
        message: `${what} has not finished after ${WAIT_BUDGET_MS / 60_000} minutes; look at it in the Hub.`,
        ref,
        ...(link ? { link } : {})
      }
    await o.sleep(o.pollMs)
  }
}

/** A Hub deploy row (GET /promotions/:id): planned/running → wait; success → ok. */
const deployJudge =
  (what: string) =>
  (d: Record<string, unknown>): StepOutcome | null => {
    const s = str(d.status)
    if (s === 'planned' || s === 'running' || s === '') return null
    if (s === 'success') return { ok: true, message: `${what} finished.` }
    return {
      ok: false,
      code: `DEPLOY_${s.toUpperCase()}`,
      message: `${what} ${s}${d.error ? `: ${str(d.error).slice(0, 300)}` : ''}.`
    }
  }

async function startedDeploy(
  a: CallAnswer,
  what: string,
  call: HubCall,
  ctx: ActionContext,
  o: RunOpts
): Promise<StepOutcome> {
  if (!okStatus(a.status)) return refusalOf(a, `${what} was refused.`)
  const id = num(dataOf(a).deploy_id)
  if (!Number.isSafeInteger(id)) return { ok: true, message: `${what} started.` }
  return waitFor(
    call,
    `/promotions/${id}`,
    deployJudge(what),
    o,
    what,
    { kind: 'deploy', id },
    `/hub?app=${ctx.env.app_id}`
  )
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/

const ROLE_OPTIONS = ['web', 'worker', 'realtime', 'importer', 'exporter', 'all'] as const

function def(d: ActionDef): ActionDef {
  return d
}

export const ACTIONS: Record<ActionKey, ActionDef> = {
  restart_stack: def({
    key: 'restart_stack',
    label: 'Restart the stack',
    access: 'owner',
    docker: true,
    args: [],
    describe: (_a, c) => `Restart ${c.env.key}'s stack (same version, same settings)`,
    async run(_a, ctx, call) {
      const a = await call('POST', `/environments/${ctx.env.id}/stack/restart`, {
        confirm: ctx.confirm
      })
      if (!okStatus(a.status)) return refusalOf(a, 'The restart was refused.')
      return {
        ok: true,
        message: `${ctx.env.key} restarted.`,
        link: `/hub?app=${ctx.env.app_id}`
      }
    }
  }),

  apply_now: def({
    key: 'apply_now',
    label: 'Apply now',
    access: 'owner',
    docker: true,
    args: [],
    describe: (_a, c) => `Apply ${c.env.key}'s saved settings now (same version)`,
    async run(_a, ctx, call, o) {
      const a = await call('POST', `/environments/${ctx.env.id}/stack/apply`, {
        confirm: ctx.confirm
      })
      return startedDeploy(a, 'Apply now', call, ctx, o)
    }
  }),

  rollback: def({
    key: 'rollback',
    label: 'Roll back',
    access: 'owner',
    args: [
      {
        name: 'version',
        label: 'Version',
        type: 'version',
        required: false,
        default: 'previous',
        help: '"previous" = the newest version older than the one running (resolved when you plan)'
      }
    ],
    describe: (a, c) => `Roll ${c.env.key} back to ${str(a.version) || 'the previous version'}`,
    async resolve(args, ctx, call) {
      const want = str(args.version) || 'previous'
      const a = await call('GET', `/environments/${ctx.env.id}/promotable`)
      if (!okStatus(a.status)) {
        const r = refusalOf(a, 'The versions could not be read.')
        return refuse(r.code ?? 'NOT_FOUND', r.message)
      }
      const offered = Array.isArray(dataOf(a).rollback)
        ? (dataOf(a).rollback as unknown[]).map(str)
        : []
      if (want === 'previous') {
        if (!offered[0])
          return refuse(
            'NO_ROLLBACK_VERSION',
            `${ctx.env.key} has no older version the Hub recorded to roll back to.`
          )
        return { ...args, version: offered[0] }
      }
      if (!offered.includes(want))
        return refuse(
          'NO_ROLLBACK_VERSION',
          `${want} is not a version ${ctx.env.key} can roll back to (offered: ${offered.slice(0, 5).join(', ') || 'none'}).`
        )
      return { ...args, version: want }
    },
    async run(args, ctx, call, o) {
      const version = str(args.version)
      const p = await call('POST', `/environments/${ctx.env.id}/promote/plan`, {
        kind: 'rollback',
        version
      })
      if (!okStatus(p.status)) return refusalOf(p, 'The rollback could not be planned.')
      const plan = dataOf(p)
      if (plan.ok === false) {
        const b = Array.isArray(plan.blockers) ? (plan.blockers as Array<{ text?: string }>) : []
        return {
          ok: false,
          code: 'PLAN_BLOCKED',
          message: `The rollback is blocked: ${b
            .map((x) => str(x.text))
            .join('; ')
            .slice(0, 400)}`
        }
      }
      const a = await call('POST', `/environments/${ctx.env.id}/promote`, {
        kind: 'rollback',
        version,
        confirm: ctx.confirm,
        plan_hash: plan.plan_hash
      })
      return startedDeploy(a, `Rollback to ${version}`, call, ctx, o)
    }
  }),

  scale_role: def({
    key: 'scale_role',
    label: 'Scale a role',
    access: 'admin',
    docker: true,
    args: [
      { name: 'role', label: 'Role', type: 'choice', required: true, options: ROLE_OPTIONS },
      { name: 'replicas', label: 'Replicas', type: 'int', required: true, min: 0, max: 20 }
    ],
    describe: (a, c) => `Scale ${c.env.key}'s ${str(a.role)} to ${num(a.replicas)} replicas`,
    async run(args, ctx, call, o) {
      const roles = [{ role: str(args.role), replicas: num(args.replicas) }]
      const base = `/scale/targets/environment/${ctx.env.id}`
      const p = await call('POST', `${base}/plan`, { roles })
      if (!okStatus(p.status)) return refusalOf(p, 'The scale change could not be planned.')
      const plan = dataOf(p)
      const blockers = Array.isArray(plan.blockers) ? (plan.blockers as unknown[]) : []
      if (blockers.length)
        return {
          ok: false,
          code: 'PLAN_BLOCKED',
          message: `The scale change is blocked: ${blockers
            .map((b) =>
              str(
                (b as { text?: unknown; message?: unknown }).text ??
                  (b as { message?: unknown }).message ??
                  b
              )
            )
            .join('; ')
            .slice(0, 400)}`
        }
      const warnings = (Array.isArray(plan.warnings) ? (plan.warnings as unknown[]) : [])
        .map((w) =>
          str(
            (w as { text?: unknown; message?: unknown }).text ??
              (w as { message?: unknown }).message
          )
        )
        .filter(Boolean)
      const a = await call('POST', `${base}/runs`, {
        roles,
        plan_hash: plan.plan_hash,
        // The key the person typed for the runbook, never the value the server expects back.
        ...(plan.confirm ? { confirm: ctx.confirm } : {})
      })
      if (!okStatus(a.status)) return refusalOf(a, 'The scale change was refused.')
      const id = num(dataOf(a).run_id)
      if (!Number.isSafeInteger(id)) return { ok: true, message: 'Scale change started.' }
      return waitFor(
        call,
        `/scale/runs/${id}`,
        (d) => {
          const s = str(d.status)
          if (s === 'running' || s === '') return null
          if (s === 'success')
            return {
              ok: true,
              message: warnings.length
                ? `Scale change finished. Notes: ${warnings.join('; ').slice(0, 400)}`
                : 'Scale change finished.'
            }
          return {
            ok: false,
            code: `SCALE_${s.toUpperCase()}`,
            message: `The scale change ${s}${d.error ? `: ${str(d.error).slice(0, 300)}` : ''}.`
          }
        },
        o,
        'The scale change',
        { kind: 'scale_run', id },
        `/hub/scale`
      )
    }
  }),

  freeze: def({
    key: 'freeze',
    label: 'Freeze deploys',
    access: 'admin',
    args: [
      {
        name: 'hours',
        label: 'Hours (outside an incident)',
        type: 'int',
        required: false,
        min: 1,
        max: 72,
        default: 4,
        help: 'From an incident the freeze lasts until the incident is resolved.'
      }
    ],
    describe: (a, c) =>
      c.incidentId != null
        ? `Freeze deploys for the app until incident #${c.incidentId} is resolved`
        : `Freeze deploys for the app for ${num(a.hours) || 4} hours (rollbacks stay allowed)`,
    async run(args, ctx, call, o) {
      if (ctx.incidentId != null) {
        const a = await call('POST', `/incidents/${ctx.incidentId}/freeze`, { on: true })
        if (!okStatus(a.status)) return refusalOf(a, 'The freeze was refused.')
        return { ok: true, message: 'Deploys frozen until the incident is resolved.' }
      }
      const hours = num(args.hours) || 4
      const now = o.now()
      const a = await call('POST', '/freezes', {
        app_id: ctx.env.app_id,
        name: `Runbook freeze (${ctx.env.key})`,
        recurrence: 'none',
        starts_at: new Date(now).toISOString(),
        ends_at: new Date(now + hours * 3_600_000).toISOString()
      })
      if (!okStatus(a.status)) return refusalOf(a, 'The freeze was refused.')
      const id = num(dataOf(a).id)
      return {
        ok: true,
        message: `Deploys frozen for ${hours} hours.`,
        ...(Number.isSafeInteger(id) ? { ref: { kind: 'freeze', id } } : {}),
        link: '/hub/releases'
      }
    }
  }),

  unfreeze: def({
    key: 'unfreeze',
    label: 'Lift the incident freeze',
    access: 'admin',
    incident: 'required',
    args: [],
    describe: (_a, c) => `Lift incident #${c.incidentId}'s deploy freeze (a fix must ship)`,
    async run(_a, ctx, call) {
      const a = await call('POST', `/incidents/${ctx.incidentId}/freeze`, { on: false })
      if (!okStatus(a.status)) return refusalOf(a, 'Lifting the freeze was refused.')
      return { ok: true, message: 'Deploy freeze lifted.' }
    }
  }),

  banner_on: def({
    key: 'banner_on',
    label: 'Show the status banner',
    access: 'admin',
    incident: 'required',
    args: [
      {
        name: 'text',
        label: 'Banner text',
        type: 'text',
        required: true,
        max_length: 280,
        help: 'Plain text every signed-in person of the app sees.'
      }
    ],
    describe: (a) => `Show the banner “${str(a.text)}” in the app`,
    async run(args, ctx, call) {
      const a = await call('PUT', `/incidents/${ctx.incidentId}/banner`, { text: str(args.text) })
      if (!okStatus(a.status)) return refusalOf(a, 'The banner was refused.')
      return {
        ok: true,
        message: 'Banner shown (or queued for retry where the app did not answer).'
      }
    }
  }),

  banner_off: def({
    key: 'banner_off',
    label: 'Remove the status banner',
    access: 'admin',
    incident: 'required',
    args: [],
    describe: () => 'Remove the status banner from the app',
    async run(_a, ctx, call) {
      const a = await call('PUT', `/incidents/${ctx.incidentId}/banner`, { text: null })
      if (!okStatus(a.status)) return refusalOf(a, 'Removing the banner was refused.')
      return { ok: true, message: 'Banner removed.' }
    }
  }),

  smoke: def({
    key: 'smoke',
    label: 'Run the smoke checks',
    access: 'admin',
    args: [],
    describe: (_a, c) => `Run ${c.env.key}'s smoke checks and wait for the answer`,
    async run(_a, ctx, call, o) {
      const a = await call('POST', `/environments/${ctx.env.id}/smoke/run`)
      if (!okStatus(a.status)) return refusalOf(a, 'The smoke checks were refused.')
      const id = num(dataOf(a).run_id)
      if (!Number.isSafeInteger(id)) return { ok: true, message: 'Smoke checks started.' }
      return waitFor(
        call,
        `/smoke-runs/${id}`,
        (d) => {
          const s = str(d.status)
          if (s === 'queued' || s === 'running' || s === '') return null
          if (s === 'passed')
            return { ok: true, message: `Smoke checks passed (${num(d.passed) || 0}).` }
          return {
            ok: false,
            code: s === 'unverified' ? 'SMOKE_UNVERIFIED' : 'SMOKE_FAILED',
            message:
              s === 'unverified'
                ? `The smoke checks could not tell${d.reason ? `: ${str(d.reason).slice(0, 300)}` : ''}.`
                : `${num(d.failed) || 0} smoke check(s) failed${d.reason ? `: ${str(d.reason).slice(0, 300)}` : ''}.`
          }
        },
        o,
        'The smoke checks',
        { kind: 'smoke_run', id },
        '/hub/smoke'
      )
    }
  }),

  rotate_hub_token: def({
    key: 'rotate_hub_token',
    label: 'Rotate the hub token',
    access: 'admin',
    docker: true,
    args: [],
    describe: (_a, c) =>
      `Rotate ${c.env.key}'s hub token (the old one keeps working 24 h) and apply the stack`,
    async run(_a, ctx, call, o) {
      const a = await call('POST', '/secrets/rotate', {
        ref: `hub_token:${ctx.env.id}`,
        confirm: ctx.confirm
      })
      return startedDeploy(a, 'The hub token rotation', call, ctx, o)
    }
  }),

  clear_caches: def({
    key: 'clear_caches',
    label: 'Clear the app’s caches',
    access: 'owner',
    args: [],
    describe: (_a, c) =>
      `Tell every process of ${c.env.key} to drop its cached configuration (as a config change does)`,
    async run(_a, ctx, call) {
      const a = await call('POST', `/environments/${ctx.env.id}/caches/clear`)
      if (!okStatus(a.status)) return refusalOf(a, 'Clearing the caches was refused.')
      return { ok: true, message: `${ctx.env.key} dropped its cached configuration.` }
    }
  }),

  resume_data_run: def({
    key: 'resume_data_run',
    label: 'Resume the interrupted data run',
    access: 'admin',
    args: [],
    describe: (a, c) =>
      a.run_id
        ? `Resume ${c.env.key}'s interrupted refresh (run #${num(a.run_id)})`
        : `Resume ${c.env.key}'s interrupted refresh`,
    async resolve(args, ctx, call) {
      const a = await call(
        'GET',
        `/environments/${ctx.env.id}/data/runs?kind=refresh,refresh_rollback&limit=10`
      )
      if (!okStatus(a.status)) {
        const r = refusalOf(a, 'The data runs could not be read.')
        return refuse(r.code ?? 'NOT_FOUND', r.message)
      }
      const runs = Array.isArray(a.json?.data)
        ? (a.json?.data as Array<Record<string, unknown>>)
        : []
      const r = runs.find(
        (x) => x.status === 'interrupted' || (x.kind === 'refresh' && x.status === 'failed')
      )
      if (!r) return refuse('NO_DATA_RUN', `${ctx.env.key} has no interrupted refresh to resume.`)
      return { ...args, run_id: num(r.id) }
    },
    async run(args, ctx, call, o) {
      const id = num(args.run_id)
      const a = await call('POST', `/data/runs/${id}/resume`)
      if (!okStatus(a.status)) return refusalOf(a, 'Resuming was refused.')
      return waitFor(
        call,
        `/data/runs/${id}`,
        (d) => {
          const s = str(d.status)
          if (s === 'running' || s === '') return null
          if (s === 'done') return { ok: true, message: 'The data run finished.' }
          if (s === 'waiting')
            return {
              ok: true,
              message: 'The data run waits for a manual step; finish it on Backups & data.'
            }
          return { ok: false, code: `DATA_${s.toUpperCase()}`, message: `The data run ${s}.` }
        },
        o,
        'The data run',
        { kind: 'data_run', id },
        `/hub/data?environment=${ctx.env.id}`
      )
    }
  }),

  wait: def({
    key: 'wait',
    label: 'Wait',
    access: 'owner',
    args: [{ name: 'minutes', label: 'Minutes', type: 'int', required: true, min: 1, max: 30 }],
    describe: (a) => `Wait ${num(a.minutes)} minute${num(a.minutes) === 1 ? '' : 's'}`,
    async run(args, _ctx, _call, o) {
      const until = o.now() + num(args.minutes) * 60_000
      while (o.now() < until) {
        if (await o.cancelled())
          return { ok: false, code: 'RUNBOOK_CANCELLED', message: 'Stopped waiting.' }
        await o.sleep(Math.min(15_000, until - o.now()))
      }
      return { ok: true, message: `Waited ${num(args.minutes)} minutes.` }
    }
  })
}

/** Checks one argument value against its spec; answers the normalized value or an error. */
export function checkArg(spec: ArgSpec, raw: unknown): { value: ArgValue } | { error: string } {
  if (spec.type === 'int') {
    const n =
      typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
    if (!Number.isInteger(n)) return { error: `${spec.label} is a whole number` }
    if (spec.min != null && n < spec.min) return { error: `${spec.label} is at least ${spec.min}` }
    if (spec.max != null && n > spec.max) return { error: `${spec.label} is at most ${spec.max}` }
    return { value: n }
  }
  if (typeof raw !== 'string') return { error: `${spec.label} is text` }
  const s = raw.trim()
  if (spec.type === 'choice') {
    if (!(spec.options ?? []).includes(s))
      return { error: `${spec.label} is one of ${(spec.options ?? []).join(', ')}` }
    return { value: s }
  }
  if (spec.type === 'version') {
    if (s === 'previous' || VERSION_RE.test(s)) return { value: s }
    return { error: `${spec.label} is a version (like 0.3.224) or "previous"` }
  }
  // The banner text: the app shows plain text only (the same rule the incident banner keeps).
  if (spec.name === 'text') {
    const plain = s.length > (spec.max_length ?? 280) ? null : plainBannerText(s)
    if (!plain) return { error: `${spec.label} is plain text, at most 280 characters` }
    return { value: plain }
  }
  if (!s || s.length > (spec.max_length ?? 200))
    return { error: `${spec.label} is 1 to ${spec.max_length ?? 200} characters` }
  return { value: s }
}
