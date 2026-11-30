import { db } from '../../../db/index.js'
import type { Incident } from './store.js'

/**
 * Incident copilot, deterministic part (Hub program 2, idea #19): "what changed just before this
 * incident started". Reads the Hub's OWN tables only (never an app's data, never a provider) for
 * the window before the incident opened and scores each change the same way every time:
 *
 *   score = kind weight × proximity × scope × outcome (+ people for new error groups), ≤ 100
 *
 *   proximity  1 when it landed within 15 min of the incident opening (or up to 10 min after),
 *              falling in a straight line to 0.2 at 6 h before
 *   scope      the incident's environment 1 · the shared deployment it runs on 0.8 · a provider
 *              connection the app uses 0.7 · another environment of the same app 0.4
 *   outcome    a run that failed or was interrupted × 1.2
 *
 * Every candidate carries its evidence (what, where, when, who, result) and, where one fits, a
 * suggestion a person may start (a runbook, prefilled) or a page to look at. Nothing here starts
 * anything. A source whose table is missing (an older Hub) is skipped and named in `skipped`.
 */

export const LOOKBACK_MS = 6 * 3_600_000
export const AFTER_MS = 10 * 60_000
export const NEAR_MS = 15 * 60_000
export const MAX_CANDIDATES = 8

export type CandidateKind =
  | 'deploy'
  | 'rollback'
  | 'shared_upgrade'
  | 'config_promotion'
  | 'move'
  | 'scale'
  | 'resource_change'
  | 'drift'
  | 'certificate'
  | 'provider'
  | 'new_errors'
  | 'capacity'
  | 'smoke_failed'

export const KIND_WEIGHT: Record<CandidateKind, number> = {
  deploy: 60,
  shared_upgrade: 55,
  config_promotion: 50,
  move: 50,
  certificate: 45,
  resource_change: 40,
  new_errors: 40,
  rollback: 35,
  provider: 35,
  scale: 30,
  drift: 30,
  capacity: 30,
  smoke_failed: 25
}

export type Scope = 'environment' | 'shared' | 'connection' | 'app'
export const SCOPE_FACTOR: Record<Scope, number> = {
  environment: 1,
  shared: 0.8,
  connection: 0.7,
  app: 0.4
}

export interface Suggestion {
  /** Words for the button. */
  label: string
  /** A runbook to open prefilled (a person still plans + starts it). */
  runbook?: { key: string; environment_id: number; params?: Record<string, string | number> }
  /** Or a Hub page to look at. */
  link?: string
}

export interface Candidate {
  id: string
  kind: CandidateKind
  title: string
  at: string
  environment_id: number | null
  environment_key: string | null
  scope: Scope
  failed: boolean
  people?: number
  score: number
  evidence: string[]
  suggestion: Suggestion | null
}

export interface RawCandidate extends Omit<Candidate, 'score'> {}

/** Proximity factor of a change at `at` to an incident opened at `opened` (ms). Pure. */
export function proximity(at: number, opened: number): number {
  const before = opened - at
  if (before < -AFTER_MS) return 0
  if (before <= NEAR_MS) return 1
  if (before >= LOOKBACK_MS) return 0.2
  return 1 - (0.8 * (before - NEAR_MS)) / (LOOKBACK_MS - NEAR_MS)
}

/** One candidate's score. Pure. */
export function scoreOf(c: RawCandidate, opened: number): number {
  const p = proximity(Date.parse(c.at), opened)
  if (p <= 0) return 0
  let s = KIND_WEIGHT[c.kind] * p * SCOPE_FACTOR[c.scope] * (c.failed ? 1.2 : 1)
  if (c.kind === 'new_errors' && c.people) s += Math.min(15, c.people)
  return Math.min(100, Math.round(s))
}

/** Scores, drops what falls outside the window, newest-first ties, best MAX_CANDIDATES. Pure. */
export function rankCandidates(raw: RawCandidate[], opened: number): Candidate[] {
  return raw
    .map((c) => ({ ...c, score: scoreOf(c, opened) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_CANDIDATES)
}

// ─── Gathering (Hub tables only) ─────────────────────────────────────────────

interface EnvInfo {
  id: number
  key: string
  placement_id: number | null
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}
const str = (v: unknown) => (v == null ? '' : String(v))
const when = (v: string) => v.replace('T', ' ').slice(0, 16)

export interface Gathered {
  candidates: RawCandidate[]
  skipped: string[]
}

export interface LikelyCause {
  incident_id: number
  window: { from: string; to: string }
  candidates: Candidate[]
  /** Sources that could not be read (an older Hub has no such table). */
  skipped: string[]
  /** How many changes were looked at in the window (before ranking). */
  looked_at: number
}

/** The incident's own environments and which of them are "the incident's" (scope 1). */
async function envsOf(inc: Pick<Incident, 'app_id' | 'environment_id'>) {
  const rows = (await db('nivaro_hub_environments')
    .where({ app_id: inc.app_id })
    .select('id', 'key', 'placement_id')) as Array<Record<string, unknown>>
  const envs: EnvInfo[] = rows.map((r) => ({
    id: Number(r.id),
    key: str(r.key),
    placement_id: r.placement_id == null ? null : Number(r.placement_id)
  }))
  let focus: Set<number>
  if (inc.environment_id != null) focus = new Set([inc.environment_id])
  else {
    const { productionEnvIds } = await import('./store.js')
    focus = new Set(await productionEnvIds(inc.app_id).catch(() => [] as number[]))
    if (!focus.size) focus = new Set(envs.map((e) => e.id))
  }
  return { envs, focus }
}

/**
 * Reads every source for the incident's window. `only` limits it to named sources (tests).
 * Each source is its own try/catch: one unreadable table never hides the others.
 */
export async function gatherChanges(
  inc: Pick<Incident, 'id' | 'app_id' | 'environment_id' | 'opened_at'>
): Promise<Gathered> {
  const opened = Date.parse(inc.opened_at)
  const from = new Date(opened - LOOKBACK_MS)
  const to = new Date(opened + AFTER_MS)
  const { envs, focus } = await envsOf(inc)
  const envIds = envs.map((e) => e.id)
  const keyOf = (id: unknown) => envs.find((e) => e.id === Number(id))?.key ?? null
  const scopeOf = (id: unknown): Scope => (focus.has(Number(id)) ? 'environment' : 'app')
  const out: RawCandidate[] = []
  const skipped: string[] = []
  const ids = envIds.length ? envIds : [-1]
  const inWindow = (v: unknown) => {
    const t = iso(v)
    return !!t && Date.parse(t) >= from.getTime() && Date.parse(t) <= to.getTime()
  }

  const source = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch {
      skipped.push(name)
    }
  }

  // Deploys and rollbacks (promotions, Apply now, moves' and shared mirror rows are kind move/shared).
  await source('deploys', async () => {
    const rows = (await db('nivaro_hub_deploys')
      .where({ app_id: inc.app_id })
      .whereIn('kind', ['promote', 'rollback'])
      .where((w) =>
        w.whereBetween('started_at', [from, to]).orWhereBetween('finished_at', [from, to])
      )
      .orderBy('id', 'desc')
      .limit(50)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at) ?? iso(r.started_at)
      if (!at || !inWindow(at)) continue
      const status = str(r.status)
      const rollback = r.kind === 'rollback'
      const failed = status === 'failed' || status === 'interrupted'
      const env = Number(r.environment_id)
      const fromV = str(r.from_version) || null
      out.push({
        id: `deploy:${r.id}`,
        kind: rollback ? 'rollback' : 'deploy',
        title: `${rollback ? 'Rollback' : 'Deploy'} of ${keyOf(env) ?? `environment ${env}`} to ${str(r.version)}`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed,
        evidence: [
          `${fromV ? `${fromV} → ` : ''}${str(r.version)}, ${status} at ${when(at)} UTC`,
          ...(r.error ? [`Error: ${str(r.error).slice(0, 200)}`] : [])
        ],
        suggestion:
          !rollback && fromV && status === 'success'
            ? {
                label: `Roll back ${keyOf(env) ?? 'the environment'} to ${fromV}`,
                runbook: {
                  key: 'builtin-rollback-verify',
                  environment_id: env,
                  params: { version: fromV }
                }
              }
            : { label: 'Look at the deploy', link: `/hub/deploys?environment=${env}` }
      })
    }
  })

  // Shared deployment upgrades under the incident's environments.
  await source('shared_deploys', async () => {
    const placements = envs.map((e) => e.placement_id).filter((x): x is number => x != null)
    if (!placements.length) return
    const prow = (await db('nivaro_hub_placements')
      .whereIn('id', placements)
      .whereNotNull('shared_deployment_id')
      .select('id', 'shared_deployment_id')) as Array<Record<string, unknown>>
    const shared = new Map<number, number[]>()
    for (const p of prow) {
      const sid = Number(p.shared_deployment_id)
      const onIt = envs.filter((e) => e.placement_id === Number(p.id)).map((e) => e.id)
      shared.set(sid, [...(shared.get(sid) ?? []), ...onIt])
    }
    if (!shared.size) return
    const rows = (await db('nivaro_hub_shared_deploys')
      .whereIn('shared_deployment_id', [...shared.keys()])
      .where((w) =>
        w.whereBetween('started_at', [from, to]).orWhereBetween('finished_at', [from, to])
      )
      .orderBy('id', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at) ?? iso(r.started_at)
      if (!at) continue
      const envsOn = shared.get(Number(r.shared_deployment_id)) ?? []
      const status = str(r.status)
      out.push({
        id: `shared:${r.id}`,
        kind: 'shared_upgrade',
        title: `Shared deployment ${str(r.kind)} to ${str(r.version)}`,
        at,
        environment_id: envsOn[0] ?? null,
        environment_key: envsOn[0] != null ? keyOf(envsOn[0]) : null,
        scope: envsOn.some((e) => focus.has(e)) ? 'shared' : 'app',
        failed: status === 'failed' || status === 'interrupted',
        evidence: [
          `${str(r.from_version) ? `${str(r.from_version)} → ` : ''}${str(r.version)}, ${status} at ${when(at)} UTC`,
          `Runs ${envsOn.map((e) => keyOf(e)).join(', ')}`
        ],
        suggestion: { label: 'Look at the shared deployment', link: '/hub/shared' }
      })
    }
  })

  await source('config_promotions', async () => {
    const rows = (await db('nivaro_hub_config_promotions')
      .whereIn('target_environment_id', ids)
      .where((w) =>
        w.whereBetween('applied_at', [from, to]).orWhereBetween('started_at', [from, to])
      )
      .orderBy('id', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.applied_at) ?? iso(r.started_at)
      if (!at) continue
      const env = Number(r.target_environment_id)
      const status = str(r.status)
      out.push({
        id: `config:${r.id}`,
        kind: 'config_promotion',
        title: `Configuration promoted to ${keyOf(env) ?? env} from ${keyOf(r.source_environment_id) ?? 'another environment'}`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: status === 'failed' || status === 'interrupted',
        evidence: [`${status} at ${when(at)} UTC`],
        suggestion: {
          label: status === 'applied' ? 'Look at it (it can be undone)' : 'Look at it',
          link: `/hub/config?app=${inc.app_id}`
        }
      })
    }
  })

  await source('moves', async () => {
    const rows = (await db('nivaro_hub_moves')
      .whereIn('environment_id', ids)
      .where((w) =>
        w.whereBetween('started_at', [from, to]).orWhereBetween('finished_at', [from, to])
      )
      .orderBy('id', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at) ?? iso(r.started_at)
      if (!at) continue
      const env = Number(r.environment_id)
      const status = str(r.status)
      out.push({
        id: `move:${r.id}`,
        kind: 'move',
        title: `${keyOf(env) ?? env} moved (${str(r.kind).replace(/_/g, ' ')})`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: ['failed', 'interrupted', 'rolled_back'].includes(status),
        evidence: [
          `${status} at ${when(at)} UTC`,
          ...(r.error ? [str(r.error).slice(0, 200)] : [])
        ],
        suggestion: { label: 'Look at the move', link: `/hub?app=${inc.app_id}` }
      })
    }
  })

  await source('scale_runs', async () => {
    const rows = (await db('nivaro_hub_scale_runs')
      .where('target_kind', 'environment')
      .whereIn('target_id', ids)
      .where((w) =>
        w.whereBetween('created_at', [from, to]).orWhereBetween('finished_at', [from, to])
      )
      .whereNot('status', 'skipped')
      .orderBy('id', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at) ?? iso(r.created_at)
      if (!at) continue
      const env = Number(r.target_id)
      const status = str(r.status)
      out.push({
        id: `scale:${r.id}`,
        kind: 'scale',
        title: `${keyOf(env) ?? env} scaled (${str(r.source) || 'manual'})`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: status === 'failed' || status === 'interrupted',
        evidence: [
          `${status} at ${when(at)} UTC`,
          ...(r.reason ? [`Why: ${str(r.reason).slice(0, 200)}`] : [])
        ],
        suggestion: { label: 'Look at the scaling', link: '/hub/scale' }
      })
    }
  })

  await source('resource_changes', async () => {
    const rows = (await db('nivaro_hub_resource_changes')
      .where({ app_id: inc.app_id })
      .whereIn('status', ['applied', 'failed', 'interrupted'])
      .where((w) =>
        w.whereBetween('finished_at', [from, to]).orWhereBetween('created_at', [from, to])
      )
      .orderBy('id', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at) ?? iso(r.created_at)
      if (!at) continue
      const env = r.environment_id == null ? null : Number(r.environment_id)
      const status = str(r.status)
      out.push({
        id: `change:${r.id}`,
        kind: 'resource_change',
        title: `Outside resource change #${r.id}${env != null ? ` on ${keyOf(env) ?? env}` : ''}`,
        at,
        environment_id: env,
        environment_key: env != null ? keyOf(env) : null,
        scope: env != null ? scopeOf(env) : 'app',
        failed: status !== 'applied',
        evidence: [
          `${status} at ${when(at)} UTC`,
          ...(r.error ? [str(r.error).slice(0, 200)] : [])
        ],
        suggestion: { label: 'Look at the change', link: `/hub/connections?change=${r.id}` }
      })
    }
  })

  await source('drift', async () => {
    const rows = (await db('nivaro_hub_resources')
      .where({ app_id: inc.app_id })
      .whereNull('deleted_at')
      .where('drift', true)
      .whereBetween('observed_at', [from, to])
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.observed_at)
      if (!at) continue
      const env = r.environment_id == null ? null : Number(r.environment_id)
      out.push({
        id: `drift:${r.id}`,
        kind: 'drift',
        title: `${str(r.name) || str(r.type)} no longer matches what the Hub set`,
        at,
        environment_id: env,
        environment_key: env != null ? keyOf(env) : null,
        scope: env != null ? scopeOf(env) : 'app',
        failed: false,
        evidence: [`${str(r.type)} drift seen at ${when(at)} UTC`],
        suggestion: { label: 'Look at the resource', link: `/hub?app=${inc.app_id}` }
      })
    }
  })

  await source('certificates', async () => {
    const rows = (await db('nivaro_hub_cert_checks')
      .whereIn('environment_id', ids)
      .where((w) => w.whereIn('state', ['expired', 'error']).orWhere('dns_ok', false))
      .whereBetween('checked_at', [from, to])
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.checked_at)
      if (!at) continue
      const env = Number(r.environment_id)
      const dns = r.dns_ok === false || r.dns_ok === 0
      out.push({
        id: `cert:${r.id}`,
        kind: 'certificate',
        title: `${str(r.hostname)}: ${dns ? 'name does not resolve as expected' : `certificate ${str(r.state)}`}`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: true,
        evidence: [
          `Checked ${when(at)} UTC${r.error_code ? ` (${str(r.error_code)})` : ''}`,
          ...(iso(r.expires_at) ? [`Expires ${when(iso(r.expires_at) as string)} UTC`] : [])
        ],
        suggestion: { label: 'Look at certificates and names', link: '/hub/security' }
      })
    }
  })

  await source('connections', async () => {
    const rows = (await db('nivaro_hub_app_connections as ac')
      .join('nivaro_hub_connections as c', 'c.id', 'ac.connection_id')
      .where('ac.app_id', inc.app_id)
      .where('c.status', 'failing')
      .where('c.last_test_at', '>=', from)
      .select('c.id', 'c.name', 'c.provider', 'c.last_test_at')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.last_test_at)
      if (!at) continue
      out.push({
        id: `connection:${r.id}`,
        kind: 'provider',
        title: `${str(r.name)} (${str(r.provider)}) is failing its checks`,
        at,
        environment_id: null,
        environment_key: null,
        scope: 'connection',
        failed: true,
        evidence: [`Last check failed at ${when(at)} UTC`],
        suggestion: { label: 'Look at the connection', link: '/hub/connections' }
      })
    }
  })

  await source('issue_groups', async () => {
    const rows = (await db('nivaro_hub_issue_groups')
      .whereIn('environment_id', ids)
      .whereBetween('first_seen', [from, to])
      .orderBy('people', 'desc')
      .limit(20)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.first_seen)
      if (!at) continue
      const env = Number(r.environment_id)
      out.push({
        id: `issue:${r.id}`,
        kind: 'new_errors',
        title: `New ${str(r.kind) || 'error'}: ${str(r.title).slice(0, 120)}`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: false,
        people: Number(r.people ?? 0) || 0,
        evidence: [
          `First seen ${when(at)} UTC · ${Number(r.occurrences ?? 0)} times · ${Number(r.people ?? 0)} people`,
          ...(r.release ? [`Release ${str(r.release)}`] : [])
        ],
        suggestion: {
          label: `Restart ${keyOf(env) ?? 'the environment'} and check it`,
          runbook: { key: 'builtin-restart', environment_id: env }
        }
      })
    }
  })

  await source('capacity', async () => {
    const baseFrom = new Date(opened - 30 * 3_600_000)
    const rows = (await db('nivaro_hub_capacity_samples')
      .where('scope', 'environment')
      .whereIn('environment_id', ids)
      .whereBetween('sampled_at', [baseFrom, to])
      .whereNull('error')
      .select(
        'environment_id',
        'sampled_at',
        'cpu_pct',
        'errors_per_min',
        'db_waiting',
        'jobs_waiting'
      )
      .limit(5000)) as Array<Record<string, unknown>>
    out.push(...capacitySpikes(rows, opened, keyOf, scopeOf))
  })

  await source('smoke_runs', async () => {
    const rows = (await db('nivaro_hub_smoke_runs')
      .whereIn('environment_id', ids)
      .where('status', 'failed')
      .whereBetween('finished_at', [from, to])
      .orderBy('id', 'desc')
      .limit(10)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const at = iso(r.finished_at)
      if (!at) continue
      const env = Number(r.environment_id)
      out.push({
        id: `smoke:${r.id}`,
        kind: 'smoke_failed',
        title: `Smoke checks failed on ${keyOf(env) ?? env}`,
        at,
        environment_id: env,
        environment_key: keyOf(env),
        scope: scopeOf(env),
        failed: true,
        evidence: [
          `${Number(r.failed ?? 0)} failed at ${when(at)} UTC (${str(r.trigger_kind) || 'run'})`,
          ...(r.reason ? [str(r.reason).slice(0, 200)] : [])
        ],
        suggestion: { label: 'Look at the smoke runs', link: '/hub/smoke' }
      })
    }
  })

  return { candidates: out, skipped }
}

/**
 * Capacity spikes per environment: the window's worst sample against the 24 h before the
 * window. A spike = errors/min ≥ max(5, 3× the baseline mean), CPU ≥ 90 % and 30 points over the
 * baseline mean, or requests waiting for a database connection where the baseline had none. One
 * candidate per environment (its strongest sign), dated at the worst sample. Pure.
 */
export function capacitySpikes(
  rows: Array<Record<string, unknown>>,
  opened: number,
  keyOf: (id: unknown) => string | null,
  scopeOf: (id: unknown) => Scope
): RawCandidate[] {
  const winFrom = opened - LOOKBACK_MS
  const winTo = opened + AFTER_MS
  const byEnv = new Map<number, Array<Record<string, unknown>>>()
  for (const r of rows) {
    const e = Number(r.environment_id)
    byEnv.set(e, [...(byEnv.get(e) ?? []), r])
  }
  const out: RawCandidate[] = []
  const n = (v: unknown) => (v == null || v === '' ? null : Number(v))
  for (const [env, list] of byEnv) {
    const base = list.filter((r) => Date.parse(String(iso(r.sampled_at))) < winFrom)
    const win = list.filter((r) => {
      const t = Date.parse(String(iso(r.sampled_at)))
      return t >= winFrom && t <= winTo
    })
    if (!win.length) continue
    const mean = (k: string) => {
      const xs = base
        .map((r) => n(r[k]))
        .filter((x): x is number => x != null && Number.isFinite(x))
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
    }
    const signs: Array<{ at: string; text: string; weight: number }> = []
    const errBase = mean('errors_per_min')
    const cpuBase = mean('cpu_pct')
    const waitBase = mean('db_waiting')
    for (const r of win) {
      const at = iso(r.sampled_at) as string
      const err = n(r.errors_per_min)
      if (err != null && err >= Math.max(5, 3 * errBase))
        signs.push({
          at,
          text: `${err.toFixed(0)} errors/min (usually ${errBase.toFixed(1)})`,
          weight: err / Math.max(1, errBase)
        })
      const cpu = n(r.cpu_pct)
      if (cpu != null && cpu >= 90 && cpu >= cpuBase + 30)
        signs.push({
          at,
          text: `CPU ${cpu.toFixed(0)} % (usually ${cpuBase.toFixed(0)} %)`,
          weight: 2
        })
      const wait = n(r.db_waiting)
      if (wait != null && wait > 0 && waitBase < 0.5)
        signs.push({ at, text: `${wait} requests waiting for a database connection`, weight: 1.5 })
    }
    if (!signs.length) continue
    signs.sort((a, b) => b.weight - a.weight || Date.parse(a.at) - Date.parse(b.at))
    const first = signs.reduce((m, s) => (Date.parse(s.at) < Date.parse(m.at) ? s : m), signs[0])
    out.push({
      id: `capacity:${env}`,
      kind: 'capacity',
      title: `${keyOf(env) ?? env} under unusual load`,
      at: first.at,
      environment_id: env,
      environment_key: keyOf(env),
      scope: scopeOf(env),
      failed: false,
      evidence: [...new Set(signs.slice(0, 3).map((s) => `${s.text} at ${when(s.at)} UTC`))],
      suggestion: { label: 'Look at capacity', link: '/hub/capacity' }
    })
  }
  return out
}

/** The panel's answer for one incident. */
export async function likelyCause(
  inc: Pick<Incident, 'id' | 'app_id' | 'environment_id' | 'opened_at'>
): Promise<LikelyCause> {
  const opened = Date.parse(inc.opened_at)
  const g = await gatherChanges(inc)
  return {
    incident_id: inc.id,
    window: {
      from: new Date(opened - LOOKBACK_MS).toISOString(),
      to: new Date(opened + AFTER_MS).toISOString()
    },
    candidates: rankCandidates(g.candidates, opened),
    skipped: g.skipped,
    looked_at: g.candidates.length
  }
}
