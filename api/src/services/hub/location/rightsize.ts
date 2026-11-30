// Hub deploy location (AWS), right-sizing (Hub program 2, loccost): the evidence and the
// suggestions per location (rightsize-math.ts holds the rules), and dismissals.
//
//   machine   from nivaro_hub_capacity_samples (every 15 minutes, 31 days): per sample time, the
//             sum over every dedicated environment on the location's driver and every shared
//             deployment whose stack runs there — cpu_pct / 100 = vCPUs busy, memory_mb + a fixed
//             768 MB for what runs on the box unsampled (agent, Traefik, bundled Redis, the OS).
//   database  the location's shared RDS, from CloudWatch: CPUUtilization (hourly maximum) and
//             FreeableMemory (hourly average) over the last 15 days, one GetMetricData call.
//
// Dismissals (nivaro_hub_rightsize_dismissals) hide one suggestion of one target until a date or
// for good. Every read here is a read: "Apply" lives in resize.ts / machine-replace.ts.
import { db } from '../../../db/index.js'
import type { HubActor } from '../providers/engine/contract.js'
import { hubImage } from '../registry.js'
import { environmentsOn, sharedIdsOn } from './reboot.js'
import {
  type Evidence,
  evidenceOf,
  type Suggestion,
  shapeOf,
  suggest,
  type TargetKind,
  UNSAMPLED_MEMORY_MB
} from './rightsize-math.js'
import { planIsSpot } from './spot.js'
import { readLocationBuild } from './store.js'
import type { LocationBuildRow } from './types.js'

export const DISMISSALS = 'nivaro_hub_rightsize_dismissals'
const SAMPLES = 'nivaro_hub_capacity_samples'
const WINDOW_DAYS = 31
const RDS_WINDOW_DAYS = 15

export interface RightsizeTarget {
  kind: TargetKind
  resource_id: number | null
  type: string
  /** vCPUs and memory of the current type (null when the Hub does not know the type). */
  vcpu: number | null
  memory_mb: number | null
  evidence: Evidence
  enough_data: boolean
  suggestions: Array<Suggestion & { dismissed_until?: string | null }>
  /** Suggestions a person dismissed (shown folded). */
  dismissed: Array<{ id: string; until: string | null }>
  /** Why there is nothing to judge, in a sentence (no samples, unknown type …). */
  note: string | null
}

export interface LocationRightsizing {
  build_id: number
  key: string
  name: string
  spot: boolean
  targets: RightsizeTarget[]
}

export interface RightsizeDeps {
  now?: () => Date
  /** Machine load points of a driver since a date. */
  machinePoints?: (
    driverId: number,
    since: Date
  ) => Promise<Array<{ at: Date; cores: number | null; memory_mb: number | null }>>
  /** RDS load points (CPU as % of the instance → cores, memory used in MB) of the location. */
  databasePoints?: (
    build: LocationBuildRow,
    shape: { vcpu: number; memory_mb: number }
  ) => Promise<Array<{ at: Date; cores: number | null; memory_mb: number | null }>>
  /** On-demand monthly cents of a type (null = unknown). */
  price?: (kind: TargetKind, type: string, build: LocationBuildRow) => Promise<number | null>
  /** Whether every image on the driver is known to be multi-arch. */
  images?: (driverId: number) => Promise<'ready' | 'check'>
  actor?: HubActor
}

// ── samples ──

const num = (v: unknown): number | null =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)

/**
 * The machine's load per sample time: the dedicated environments on the driver plus the shared
 * deployments whose stack runs there. A sample time where nothing answered is left out.
 */
export async function defaultMachinePoints(driverId: number, since: Date) {
  const envs = (await environmentsOn(driverId)).filter((e) => e.shared == null).map((e) => e.id)
  const shared = await sharedIdsOn(driverId)
  if (!envs.length && !shared.length) return []
  if (!(await db.schema.hasTable(SAMPLES))) return []
  const rows = (await db(SAMPLES)
    .where('sampled_at', '>=', since)
    .whereNull('error')
    .where((q) => {
      if (envs.length)
        q.orWhere((w) =>
          w
            .where('scope', 'environment')
            .whereNull('shared_deployment_id')
            .whereIn('environment_id', envs)
        )
      if (shared.length)
        q.orWhere((w) => w.where('scope', 'shared').whereIn('shared_deployment_id', shared))
    })
    .select('sampled_at', 'cpu_pct', 'memory_mb')) as Array<Record<string, unknown>>
  const by = new Map<number, { at: Date; cores: number | null; memory_mb: number | null }>()
  for (const r of rows) {
    const at = r.sampled_at instanceof Date ? r.sampled_at : new Date(String(r.sampled_at))
    // One run of the capacity job writes every row with the same time; a minute bucket joins
    // rows a slow run spread over seconds.
    const key = Math.floor(at.getTime() / 60_000)
    const p = by.get(key) ?? { at, cores: null, memory_mb: null }
    const cpu = num(r.cpu_pct)
    const mem = num(r.memory_mb)
    if (cpu != null) p.cores = (p.cores ?? 0) + cpu / 100
    if (mem != null) p.memory_mb = (p.memory_mb ?? 0) + mem
    by.set(key, p)
  }
  return [...by.values()].filter((p) => p.cores != null || p.memory_mb != null)
}

/** The shared RDS's hourly load from CloudWatch (hourly points; timestamps spread by the hour). */
async function defaultDatabasePoints(
  build: LocationBuildRow,
  shape: { vcpu: number; memory_mb: number }
) {
  const rid = build.made.resources.rds_instance
  if (!rid) return []
  const { readResource } = await import('../providers/store.js')
  const row = await readResource(Number(rid))
  if (!row?.external_id || row.deleted_at) return []
  const region = String((build.plan as { input?: { region?: string } } | null)?.input?.region ?? '')
  const { awsCtxForConnection } = await import('../providers/aws/reads.js')
  const { getMetricData } = await import('../providers/aws/cloudwatch.js')
  const { ctx } = await awsCtxForConnection(build.connection_id)
  const end = new Date()
  const start = new Date(end.getTime() - RDS_WINDOW_DAYS * 86_400_000)
  const dim = [{ name: 'DBInstanceIdentifier', value: row.external_id }]
  const answer = await getMetricData(
    ctx,
    region,
    [
      {
        id: 'cpu',
        namespace: 'AWS/RDS',
        metric: 'CPUUtilization',
        dimensions: dim,
        stat: 'Maximum',
        periodSeconds: 3600
      },
      {
        id: 'free',
        namespace: 'AWS/RDS',
        metric: 'FreeableMemory',
        dimensions: dim,
        stat: 'Average',
        periodSeconds: 3600
      }
    ],
    start,
    end
  )
  const cpu = answer.get('cpu') ?? []
  const free = answer.get('free') ?? []
  const n = Math.max(cpu.length, free.length)
  // GetMetricData answers the values oldest first (ScanBy TimestampAscending), one per hour.
  return Array.from({ length: n }, (_, i) => ({
    at: new Date(end.getTime() - (n - 1 - i) * 3_600_000),
    cores: cpu[i] == null ? null : (cpu[i] / 100) * shape.vcpu,
    memory_mb: free[i] == null ? null : Math.max(0, shape.memory_mb - free[i] / 1024 ** 2)
  }))
}

// ── prices ──

export async function onDemandMonthlyCents(
  kind: TargetKind,
  type: string,
  build: LocationBuildRow,
  actor: HubActor
): Promise<number | null> {
  const input = ((build.plan as { input?: Record<string, unknown> } | null)?.input ?? {}) as Record<
    string,
    unknown
  >
  const { defaultLocationPlanDeps } = await import('./plan-deps.js')
  const deps = defaultLocationPlanDeps(actor)
  const at = { connectionId: build.connection_id, region: String(input.region ?? '') }
  const db0 = (input.shared_database ?? {}) as Record<string, unknown>
  const e = await deps.estimate(
    kind === 'machine'
      ? [{ action: 'create', type: 'aws.ec2_instance', fields: { name: 'x', instance_type: type } }]
      : [
          {
            action: 'create',
            type: 'aws.rds_instance',
            fields: {
              name: 'x',
              engine: 'postgres',
              instance_class: type,
              allocated_storage_gb: Number(db0.storage_gb ?? 20),
              storage_type: 'gp3',
              multi_az: false
            }
          }
        ],
    at
  )
  return e.monthly_cents
}

// ── images (Graviton) ──

/**
 * Whether every image on the driver is known to be built for Arm too. The location's own images
 * (agent, Traefik, Redis, Postgres) are multi-arch index digests by release rule (images.ts); the
 * Nivaro image (nodeworks/nivaro) is published for amd64 and arm64. Anything else — a private
 * image repository on a stack, an extension image, a Hub image repository set by HUB_IMAGE — is
 * not known: "check".
 */
export async function defaultImages(driverId: number): Promise<'ready' | 'check'> {
  if (hubImage() !== 'nodeworks/nivaro') return 'check'
  const pinned = (v: unknown) => {
    try {
      const o = typeof v === 'string' ? JSON.parse(v) : v
      return !!o && typeof o === 'object' && Object.keys(o).length > 0
    } catch {
      return true
    }
  }
  const { readStackSettings } = await import('../docker/stack-settings.js')
  for (const e of await environmentsOn(driverId)) {
    if (e.shared != null) continue
    const st = await readStackSettings(e.id).catch(() => null)
    if (st?.image_repository) return 'check'
    const row = (await db('nivaro_hub_environments').where({ id: e.id }).first('extension_pins')) as
      | { extension_pins?: unknown }
      | undefined
    if (pinned(row?.extension_pins)) return 'check'
  }
  for (const id of await sharedIdsOn(driverId)) {
    const row = (await db('nivaro_hub_shared_deployments').where({ id }).first('extension_pins')) as
      | { extension_pins?: unknown }
      | undefined
    if (pinned(row?.extension_pins)) return 'check'
  }
  return 'ready'
}

// ── dismissals ──

export interface Dismissal {
  target_kind: TargetKind
  target_id: number
  suggestion: string
  until: Date | null
}

export async function activeDismissals(now = new Date()): Promise<Dismissal[]> {
  if (!(await db.schema.hasTable(DISMISSALS))) return []
  const rows = (await db(DISMISSALS)
    .where((q) => q.whereNull('until').orWhere('until', '>', now))
    .select('target_kind', 'target_id', 'suggestion', 'until')) as Array<Record<string, unknown>>
  return rows.map((r) => ({
    target_kind: r.target_kind === 'database' ? 'database' : 'machine',
    target_id: Number(r.target_id),
    suggestion: String(r.suggestion),
    until: r.until == null ? null : new Date(r.until as string | Date)
  }))
}

export class RightsizeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message)
    this.name = 'RightsizeError'
  }
}

/** Dismisses one suggestion of one target: `days` (1–365) or null for good. Answers the row. */
export async function dismissSuggestion(o: {
  target_kind: unknown
  target_id: unknown
  suggestion: unknown
  days?: unknown
  note?: unknown
  by: string | null
  now?: Date
}): Promise<Dismissal> {
  const kind =
    o.target_kind === 'database' ? 'database' : o.target_kind === 'machine' ? 'machine' : null
  const id = Number(o.target_id)
  const suggestion = typeof o.suggestion === 'string' ? o.suggestion.trim() : ''
  if (!kind || !Number.isInteger(id) || id <= 0)
    throw new RightsizeError('BAD_INPUT', 'Name the machine or database the suggestion is for.')
  if (!/^(smaller|larger|graviton):[a-z0-9.-]{3,48}$/.test(suggestion))
    throw new RightsizeError('BAD_INPUT', 'Name the suggestion to dismiss.')
  let until: Date | null = null
  if (o.days !== undefined && o.days !== null) {
    const d = Number(o.days)
    if (!Number.isInteger(d) || d < 1 || d > 365)
      throw new RightsizeError('BAD_INPUT', 'Dismiss for 1 to 365 days, or for good.')
    until = new Date((o.now ?? new Date()).getTime() + d * 86_400_000)
  }
  const note = typeof o.note === 'string' && o.note.trim() ? o.note.trim().slice(0, 500) : null
  const cols = {
    until,
    note,
    dismissed_by: o.by,
    dismissed_at: o.now ?? new Date()
  }
  const where = { target_kind: kind, target_id: id, suggestion }
  const n = await db(DISMISSALS).where(where).update(cols)
  if (!n) await db(DISMISSALS).insert({ ...where, ...cols })
  return { target_kind: kind, target_id: id, suggestion, until }
}

/** Brings a dismissed suggestion back. */
export async function restoreSuggestion(o: {
  target_kind: unknown
  target_id: unknown
  suggestion: unknown
}): Promise<boolean> {
  const n = await db(DISMISSALS)
    .where({
      target_kind: String(o.target_kind),
      target_id: Number(o.target_id),
      suggestion: String(o.suggestion)
    })
    .del()
  return n > 0
}

// ── the suggestions ──

const inputOf = (b: LocationBuildRow) =>
  ((b.plan as { input?: Record<string, unknown> } | null)?.input ?? {}) as Record<string, unknown>

async function targetOf(
  kind: TargetKind,
  type: string,
  resourceId: number | null,
  points: Array<{ at: Date; cores: number | null; memory_mb: number | null }>,
  o: {
    basis: string
    unsampledMb: number
    price: (t: string) => Promise<number | null>
    images?: 'ready' | 'check'
    dismissals: Dismissal[]
    spot: boolean
  }
): Promise<RightsizeTarget> {
  const shape = shapeOf(kind, type)
  const evidence = evidenceOf(points, shape, { unsampledMb: o.unsampledMb, basis: o.basis })
  // Prices are read only for the types the rules may name (the current one and its neighbours).
  const prices = new Map<string, number | null>()
  const { neighbour, gravitonTwin } = await import('./rightsize-math.js')
  for (const t of [
    type,
    neighbour(kind, type, -1),
    neighbour(kind, type, 1),
    kind === 'machine' ? gravitonTwin(type) : null
  ])
    if (t && !prices.has(t)) prices.set(t, await o.price(t).catch(() => null))
  const all = shape
    ? suggest({
        kind,
        type,
        evidence,
        price: (t) => prices.get(t) ?? null,
        images: o.images,
        spot: o.spot
      })
    : []
  const mine = o.dismissals.filter((d) => d.target_kind === kind && d.target_id === resourceId)
  const hidden = new Set(mine.map((d) => d.suggestion))
  const enough = evidence.days >= 14 && evidence.span_days >= 14
  return {
    kind,
    resource_id: resourceId,
    type,
    vcpu: shape?.vcpu ?? null,
    memory_mb: shape?.memory_mb ?? null,
    evidence,
    enough_data: enough,
    suggestions: all.filter((s) => !hidden.has(s.id)),
    dismissed: mine.map((d) => ({ id: d.suggestion, until: d.until?.toISOString() ?? null })),
    note: !shape
      ? `The Hub does not know the size of ${type}, so it makes no suggestion for it.`
      : !evidence.samples
        ? 'No usage figures yet.'
        : !enough
          ? `Only ${evidence.days} day${evidence.days === 1 ? '' : 's'} of figures so far: a suggestion needs at least 14.`
          : null
  }
}

/** The right-size picture of one ready location (machine, and its shared RDS when it has one). */
export async function locationRightsizing(
  buildId: number,
  deps: RightsizeDeps = {}
): Promise<LocationRightsizing | null> {
  const build = await readLocationBuild(buildId)
  if (build?.kind !== 'build' || build.status !== 'ready' || build.driver_id == null) return null
  // AWS-only: the prices, the type catalog and CloudWatch are EC2's and RDS's.
  if ((build.plan as { input?: { provider?: unknown } } | null)?.input?.provider === 'azure')
    return null
  const now = (deps.now ?? (() => new Date()))()
  const input = inputOf(build)
  const actor: HubActor = deps.actor ?? { id: '', isAdmin: true, via: 'session' }
  const price = (kind: TargetKind) => (t: string) =>
    deps.price ? deps.price(kind, t, build) : onDemandMonthlyCents(kind, t, build, actor)
  const dismissals = await activeDismissals(now)
  const spot = planIsSpot(build.plan)
  const targets: RightsizeTarget[] = []
  const machineType = String(input.instance_type ?? '')
  if (machineType) {
    const points = await (deps.machinePoints ?? defaultMachinePoints)(
      build.driver_id,
      new Date(now.getTime() - WINDOW_DAYS * 86_400_000)
    ).catch(() => [])
    targets.push(
      await targetOf('machine', machineType, build.made.resources.instance ?? null, points, {
        basis: `The apps' own processes on this machine, every 15 minutes, plus ${UNSAMPLED_MEMORY_MB} MB for the agent, Traefik, Redis and the operating system (not measured).`,
        unsampledMb: UNSAMPLED_MEMORY_MB,
        price: price('machine'),
        images: await (deps.images ?? defaultImages)(build.driver_id).catch(() => 'check' as const),
        dismissals,
        spot
      })
    )
  }
  const sharedDb = input.shared_database as Record<string, unknown> | null | undefined
  const rdsClass =
    sharedDb && sharedDb.provider !== 'neon' ? String(sharedDb.instance_class ?? '') : ''
  if (rdsClass) {
    const shape = shapeOf('database', rdsClass)
    const points = shape
      ? await (deps.databasePoints ?? defaultDatabasePoints)(build, shape).catch(() => [])
      : []
    targets.push(
      await targetOf('database', rdsClass, build.made.resources.rds_instance ?? null, points, {
        basis:
          'AWS CloudWatch: the highest CPU of each hour and the average free memory of each hour.',
        unsampledMb: 0,
        price: price('database'),
        dismissals,
        spot: false
      })
    )
  }
  return {
    build_id: build.id,
    key: build.key,
    name: String(input.name ?? build.key),
    spot,
    targets
  }
}

/** Every ready location's picture (the Costs page's link counts the suggestions). */
export async function allRightsizing(deps: RightsizeDeps = {}): Promise<LocationRightsizing[]> {
  const { listLocationBuilds } = await import('./store.js')
  const out: LocationRightsizing[] = []
  for (const b of await listLocationBuilds()) {
    if (b.kind !== 'build' || b.status !== 'ready') continue
    const r = await locationRightsizing(b.id, deps).catch(() => null)
    if (r) out.push(r)
  }
  return out
}
