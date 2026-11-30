import { Cron } from 'croner'
import type { FastifyInstance } from 'fastify'
import fp from 'fastify-plugin'
import type { Redis } from 'ioredis'
import { runInBackgroundPool } from '../db/pool-context.js'
import { getTenantId, withTenant } from '../db/tenant-context.js'
import { activityGroupKey, withActivityScope } from '../services/activity-scope.js'
import { appPausedCrons } from '../services/app-job-settings.js'
import {
  type AppFanOutResult,
  type AppSkipWhy,
  appPaused,
  forEachApp,
  listApps
} from '../services/app-jobs.js'
import { withBackgroundWork } from '../services/background-inflight.js'
import { newChainId, startChain } from '../services/chain.js'
import { appDate } from '../services/chaos/clock.js'
import { chaosPoint } from '../services/chaos/registry.js'
import { runWithCronProgress } from '../services/cron-progress.js'
import {
  type CronScope,
  cronScope,
  explicitCronScope,
  selfHostedOnlyCron
} from '../services/cron-scope.js'
import { cronTicksEnabled } from '../services/cron-ticks.js'
import { perAppJobs } from '../services/deployment-mode.js'
import { hubDrJobAllowed } from '../services/hub/dr/role-cache.js'
import { INSTANCE_ID } from '../services/instance-roster.js'
import { stableIssueKey } from '../services/issue-key.js'
import { type JobRunTrigger, startJobRun } from '../services/job-runs.js'
import { appReadyForRequests } from '../services/tenancy/app-migrations.js'
import { getTenantRegistry } from '../services/tenancy/registry.js'
import type { TenantRecord } from '../services/tenancy/types.js'
import { runAsTrafficSource, type TrafficSource } from '../services/traffic-source.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Whether this process ticks — see services/cron-ticks.ts (a leaf, read by job bookkeeping). */
export { cronTicksEnabled }

export interface CronEntry {
  id: string
  /** The EFFECTIVE schedule (override when one is set). */
  expression: string
  /** The schedule the code registered — what revert restores. */
  defaultExpression: string
  /** True when an admin override is in force. */
  overridden: boolean
  extensionId?: string
  nextRun: Date | null
  /** #136 — heavy jobs serialize through one global slot. */
  heavy?: boolean
  /** #305 — declared re-run safety, shown beside the run-now button. */
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  /** Plain-language purpose — what the job does and what it touches. */
  description?: string
  /** #504 — a job that no-ops behind a deployment flag, and whether that flag currently lets it run. */
  gate?: { flag: string; enabled: boolean }
  /** #198 — a paused cron's ticks return immediately. */
  paused?: boolean
  /** Ticks during maintenance mode (only the window sweep itself). */
  duringMaintenance?: boolean
  /** #32 — the job registered a dry-run handler (report, no writes). */
  supports_dry_run?: boolean
  /** #54 — chained: runs right after this job completes instead of on its
   *  own schedule (the schedule stays registered as the revert target). */
  after?: string | null
  /** Records only failed ticks (see ScheduleOpts.quiet). */
  quiet?: boolean
  /** #831 — the IANA zone the expression is evaluated in. */
  timezone?: string
  /** Where that zone came from: an admin override, the job's own code, the
   *  instance setting (nivaro_settings.sla_timezone) or the container. */
  timezone_source?: 'override' | 'job' | 'instance' | 'container'
  /** Hub shared deployment — the app a bound entry runs in (present on bound entries only). */
  tenant?: string
  /** Hub shared deployment — the id the bound entry was scheduled with, which its runs record
   *  and an app's own list() shows (present on bound entries only). */
  baseId?: string
}

type CronFn = () => void | Promise<void>

interface InternalEntry extends CronEntry {
  fn: CronFn
  job: Cron
  catchUpHours?: number
  scheduleOpts?: ScheduleOpts
  dryRun?: () => Promise<unknown>
}

export interface ScheduleOpts {
  extensionId?: string
  watchdogMs?: number
  catchUpHours?: number
  heavy?: boolean
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  /** Plain-language purpose, shown on the Background Jobs page. */
  description?: string
  /** #32 — what a tick WOULD do, with nothing written: returns a report
   *  (string or JSON) the Background Jobs page shows. Optional. */
  dryRun?: () => Promise<unknown>
  /** A high-frequency job (seconds apart) whose ticks mostly find nothing to
   *  do: only FAILED ticks are recorded in nivaro_job_runs, so it neither
   *  floods the run history nor reads as missed. */
  quiet?: boolean
  /** #831 — pin this job to a zone (e.g. 'UTC' for jobs that must follow UTC
   *  days). Absent = the instance time zone. */
  timezone?: string
  /** Keep ticking while maintenance mode is on. Scheduled ticks skip by
   *  default during a freeze — a rebuild that restores the database must not
   *  have partner polls and auto-sweeps writing into the half-converted copy
   *  (2026-10-07: the MDSi shipment poll and the workflow auto-sweep
   *  completed an inventory request mid-rebuild). Only the sweep that ENDS a
   *  maintenance window may opt in; run-now is never gated. */
  duringMaintenance?: boolean
  /** Hub phase 5 — on a shared deployment, whether the job runs once per app ('app', the
   *  default) or once per process ('process'). Core jobs are listed in services/cron-scope.ts,
   *  which wins over this. Self-hosted and cloud ignore it. */
  scope?: CronScope
  /** Hub shared deployment — bind the job to this app (see `boundCronKey`): it runs in that app
   *  only and never fans out. Honoured outside any app only: scheduling inside an app always
   *  binds to that app, whatever this says. Self-hosted and cloud ignore it. */
  tenant?: string
}

/** How one scheduled tick ended (runScheduledTick). */
type TickOutcome = 'ran' | AppSkipWhy | { failed: unknown }

/** How a bound entry's tick ended: as a tick, or 'gone' — its app is not listed any more (it
 *  left the deployment, or is suspended or provisioning) or its entry was dropped meanwhile. */
type BoundTickOutcome = TickOutcome | 'gone'

/** The app a bound entry belongs to and the id it was scheduled with. */
interface Bound {
  baseId: string
  tenant: string
}
const boundOf = (e: { baseId?: string; tenant?: string }): Bound | null =>
  e.baseId && e.tenant ? { baseId: e.baseId, tenant: e.tenant } : null

/** Hub phase 6: the listed apps the fan-out may run; each app whose Hub status is `maintenance`
 *  (the Hub is moving or updating it) is recorded in `skipped` with why 'maintenance', and each
 *  app whose database is not migrated at this version yet (or failed to migrate,
 *  services/tenancy/app-migrations.ts) with why 'not_ready'. */
function withoutHubMaintenance<T extends { id: string; status: string }>(
  apps: T[],
  skipped: AppFanOutResult['skipped']
): T[] {
  return apps.filter((t) => {
    if (t.status === 'maintenance') {
      skipped.push({ tenant: t.id, why: 'maintenance' })
      return false
    }
    if (!appReadyForRequests(t.id)) {
      skipped.push({ tenant: t.id, why: 'not_ready' })
      return false
    }
    return true
  })
}

/** services/security.js, imported lazily as before, through one shared promise. The promise is
 *  there for test determinism: under vitest 4, parallel first-time dynamic imports of a mocked
 *  module (the per-app fan-out's maintenance checks) hand the real module to all but the first.
 *  In Node, ESM caches the module either way, so behaviour is unchanged. A failed import is
 *  forgotten and tried again next time. */
let securityModule: Promise<typeof import('../services/security.js')> | undefined
function loadSecurity(): Promise<typeof import('../services/security.js')> {
  securityModule ??= import('../services/security.js').catch((err) => {
    securityModule = undefined
    throw err
  })
  return securityModule
}

/** A per-app slot: `<id>@<tenant id>`, or the plain id outside the per-app fan-out. */
const slotKey = (id: string, appKey?: string): string => (appKey ? `${id}@${appKey}` : id)

/**
 * Hub shared deployment — the key of a job bound to one app: a row schedule (scheduled report,
 * retention policy, activity view, sync job, flow) registered inside an app runs for that app
 * only. Copied app databases share ids (both apps may have `sync-job-3`), so the app is part of
 * the key: one app's schedule never replaces or runs another's. The same text as that app's
 * slot (`slotKey`), so claims, holds and held slots line up with the per-app fan-out's.
 */
export const boundCronKey = (id: string, tenant: string): string => `${id}@${tenant}`

/** A usable IANA zone name, or null. */
export function validTimeZone(z: unknown): string | null {
  const v = typeof z === 'string' ? z.trim() : ''
  if (!v) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return v
  } catch {
    return null
  }
}

/** The zone this process's clock reads in when nothing else is set. */
export function containerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** Throws with croner's own message when the expression is not valid. */
export function assertCronExpression(expression: string): void {
  const probe = new Cron(expression, { paused: true })
  probe.stop()
}

/** The next N fire times of an expression, for admin previews. */
export function previewCronRuns(expression: string, count = 5, timezone?: string): Date[] {
  const probe = new Cron(expression, {
    paused: true,
    timezone: validTimeZone(timezone) ?? undefined
  })
  const runs = probe.nextRuns(count)
  probe.stop()
  return runs
}

// Cron watchdog (#93): a tick still running when its budget expires raises a
// deduped issue naming the job — a hung cron otherwise reads as "everything is
// fine" while its work silently stops happening. Overlap skips (croner's
// protect) were silent for the same reason; they raise the same way.
const WATCHDOG_DEFAULT_MS = 15 * 60 * 1000
/** A tick skipped because the previous one is still in flight raises an issue only once
 *  that one has been running this long (or the job's whole watchdog budget, if shorter). */
export const SKIP_ISSUE_MS = 5 * 60 * 1000

export function skipWorthAnIssue(
  startedMs: number | null | undefined,
  nowMs: number,
  budgetMs = WATCHDOG_DEFAULT_MS
): boolean {
  if (startedMs == null) return false
  return nowMs - startedMs >= Math.min(SKIP_ISSUE_MS, budgetMs)
}

/** `key` = what the issue groups by (`stableIssueKey`): the job, not the minutes in the message. */
function raiseCronIssue(message: string, severity: 'medium' | 'high', key?: string): void {
  void import('../services/error-tracking.js')
    .then(({ trackError }) =>
      trackError({
        source: 'server',
        route: 'cron/watchdog',
        message,
        severity,
        ...(key ? { fingerprint: key, refreshDetails: true } : {})
      })
    )
    .catch(() => {})
}

type Occupancy = { used: number; max: number; pending: number }

/** #75 — the knex pools' occupancy; null when the driver exposes no pool.
 *  #1321 — `background` is the pool the heavy job itself will run on (the
 *  background pool when DB_POOL_BACKGROUND_MAX > 0, else the shared main
 *  pool); `main` is the pool people's requests use (null when shared). */
async function poolOccupancy(): Promise<{
  background: Occupancy | null
  main: Occupancy | null
} | null> {
  try {
    const { _backgroundDb, _staticDb, db } = await import('../db/index.js')
    const read = (k: unknown): Occupancy | null => {
      const pool = (
        k as {
          client?: {
            pool?: { numUsed: () => number; numPendingAcquires: () => number; max?: number }
          }
        }
      ).client?.pool
      if (!pool) return null
      return { used: pool.numUsed(), max: pool.max ?? 10, pending: pool.numPendingAcquires() }
    }
    return {
      background: read(_backgroundDb ?? db),
      main: _backgroundDb ? read(_staticDb) : null
    }
  } catch {
    return null
  }
}

const HOT_POOL_RATIO = 0.8
const YIELD_STEP_MS = 5_000
const YIELD_MAX_MS = 10 * 60_000

const isHot = (p: Occupancy | null): boolean =>
  !!p && (p.pending > 0 || p.used / Math.max(1, p.max) >= HOT_POOL_RATIO)

/** Wait while the pool is hot (≥ 80% checked out, or acquires queued) —
 *  bounded, so a permanently busy instance still runs its heavy jobs.
 *  #1321 — the background pool must have room for the job, and the job still
 *  yields while people's requests have the main pool hot (they share the
 *  database server, if not the connections). */
async function waitForPoolHeadroom(): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < YIELD_MAX_MS) {
    const p = await poolOccupancy()
    if (!p) return
    if (!isHot(p.background) && !isHot(p.main)) return
    await sleep(YIELD_STEP_MS)
  }
}

// ── Scheduler leader lease (#1080) ───────────────────────────────────────────
//
// With more than one API replica ticking, every scheduled job would run once
// per replica: digests mailed twice, partner polls doubled, nightly procs
// racing each other. Only the process holding the lease fires on the clock.
//
// The lease is a Redis key holding this process's instance id, set with NX
// and a 30s expiry, renewed every 10s with compare-and-pexpire and released
// with compare-and-del on shutdown — a process can only ever renew or release
// its OWN lease. It fails CLOSED: this process stops believing it leads a
// couple of seconds before the key could expire, so a Redis outage ends its
// ticks before anyone else could take over, never after.
//
// A per-tick run lock (`nvr:cron:run:<id>:<fire time>`) backs it up: during a
// start-first deploy the outgoing and incoming worker can briefly overlap, and
// the run lock makes one scheduled fire run exactly once even then.
//
// Run-now needs no lease: it is an explicit request, recorded on the job run.

const LEASE_KEY = 'nvr:cron:leader'
const LEASE_MS = 30_000
const RENEW_MS = 10_000
/** Stop believing we lead this long before the key could expire. */
const LEASE_MARGIN_MS = 2_000
const RUN_LOCK_MS = 10 * 60_000

const RENEW_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end"
const RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

export interface LeaderStatus {
  /** Coordination is on (a Redis client is attached and ticks are enabled). */
  coordinated: boolean
  instance: string
  is_leader: boolean
  /** The instance id holding the lease, as last read (null = nobody). */
  holder: string | null
  held_until: string | null
}

export class CronLeader {
  private redis: Redis | null = null
  /** Read-only handle: a process that does not compete can still say who leads. */
  private observer: Redis | null = null
  private heldUntil = 0
  private holder: string | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    readonly instanceId: string = INSTANCE_ID,
    /** The lease key — only the chaos test scheduler (#2833) uses another. */
    readonly leaseKey: string = LEASE_KEY
  ) {}

  get active(): boolean {
    return this.redis !== null
  }

  /** Any attached Redis (competing or only observing) — for cluster-wide
   *  locks that every process takes, ticking or not. */
  client(): Redis | null {
    return this.redis ?? this.observer
  }

  /** Attach Redis for reading the holder without competing. */
  observe(redis: Redis): void {
    this.observer = redis
  }

  /** The instance id holding the lease right now (null = nobody / unknown). */
  async currentHolder(): Promise<string | null> {
    const r = this.redis ?? this.observer
    if (!r) return null
    try {
      return await r.get(this.leaseKey)
    } catch {
      return this.holder
    }
  }

  start(redis: Redis): void {
    this.redis = redis
    this.observer = redis
    void this.renew()
    if (!this.timer) {
      this.timer = setInterval(() => void this.renew(), RENEW_MS)
      this.timer.unref()
    }
  }

  isLeader(now = Date.now()): boolean {
    return this.heldUntil > now
  }

  /** One renew-or-acquire round. Exposed for tests. */
  async renew(): Promise<void> {
    const r = this.redis
    if (!r) return
    const began = Date.now()
    // #2833 — a lease-split drill aimed at this replica: the lease lapses (or is dropped) and
    // this process neither renews nor competes until the window ends.
    const drill = chaosPoint('cron.lease')
    if (drill) {
      await this.chaosLapse(r, String(drill.params.mode ?? 'expire'), drill.ends_at)
      return
    }
    try {
      if (this.isLeader(began)) {
        const ok = await r.eval(RENEW_LUA, 1, this.leaseKey, this.instanceId, String(LEASE_MS))
        if (Number(ok) === 1) {
          this.heldUntil = began + LEASE_MS - LEASE_MARGIN_MS
        } else {
          this.heldUntil = 0
          console.warn(`[cron] scheduler lease lost by ${this.instanceId} — ticks stop here`)
        }
      }
      if (!this.isLeader()) {
        const res = await r.set(this.leaseKey, this.instanceId, 'PX', LEASE_MS, 'NX')
        if (res === 'OK') {
          this.heldUntil = began + LEASE_MS - LEASE_MARGIN_MS
          console.log(
            `[cron] scheduler lease taken by ${this.instanceId} — scheduled jobs tick here`
          )
        }
      }
      this.holder = await r.get(this.leaseKey)
    } catch {
      // Redis unreachable: keep whatever is left of the current lease (it
      // lapses on its own before the key can), never extend it.
    }
  }

  /**
   * #2833 — the drill's side of one renew round. `expire`: stop renewing; this process stops
   * believing it leads a little before the key lapses, as after a stall. `drop`: delete our own
   * lease now and step down. `split`: delete it but go on believing until the window ends — a
   * paused process whose clock-based belief is wrong, so two replicas think they lead.
   */
  private async chaosLapse(r: Redis, mode: string, endsAt: number): Promise<void> {
    if (mode === 'expire') return
    const held = this.heldUntil > Date.now()
    if (mode === 'split' && held) this.heldUntil = Math.max(this.heldUntil, endsAt)
    else this.heldUntil = 0
    if (!held) return
    try {
      await r.eval(RELEASE_LUA, 1, this.leaseKey, this.instanceId)
    } catch {
      /* the key lapses on its own */
    }
  }

  /** Release the lease if we hold it — the next replica takes over at once. */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    const r = this.redis
    const held = this.isLeader()
    this.heldUntil = 0
    if (!r || !held) return
    try {
      await r.eval(RELEASE_LUA, 1, this.leaseKey, this.instanceId)
    } catch {
      /* the key expires on its own */
    }
  }

  /**
   * Claim one scheduled fire. True = run it. Keyed on the fire time, so two
   * processes that both believe they lead (a start-first overlap) still run a
   * given fire once. Fails closed on a Redis error.
   */
  async claimRun(id: string, fireTime: Date): Promise<boolean> {
    const r = this.redis
    if (!r) return true
    try {
      const res = await r.set(
        `nvr:cron:run:${id}:${fireTime.toISOString()}`,
        this.instanceId,
        'PX',
        RUN_LOCK_MS,
        'NX'
      )
      return res === 'OK'
    } catch {
      return false
    }
  }

  status(): LeaderStatus {
    return {
      coordinated: this.active,
      instance: this.instanceId,
      is_leader: this.active ? this.isLeader() : true,
      holder: this.active ? this.holder : this.instanceId,
      held_until: this.isLeader() ? new Date(this.heldUntil).toISOString() : null
    }
  }
}

// ── Cluster-wide job locks (#1085, #1086) ────────────────────────────────────
//
// Two locks that hold across processes, each a Redis key carrying the holder's
// identity, set with a short expiry and renewed while the work runs, so a
// process that dies mid-job frees it within HOLD_MS:
//
//   nvr:cron:active:<id>  a job labelled idempotent:'unsafe' is running (or
//                         queued for its turn) somewhere. A second start of it
//                         (run-now, a chained run, a catch-up, the clock) is
//                         refused instead of mailing or posting twice.
//   nvr:cron:heavy        the one heavy-job slot. Heavy jobs on every process
//                         take turns, so a run-now on a web replica never runs
//                         alongside the worker's nightly heavy job.
//
// The unsafe marker fails CLOSED (a Redis error refuses the run — doubling an
// unsafe job is the thing it exists to prevent); the heavy slot fails OPEN (it
// protects the pool, and a Redis outage must not stop the nightly work).
//
// Hub phase 5: in the per-app fan-out of a shared deployment, every lock carries the app —
// `nvr:cron:run:<id>@<tenant>:<fire>`, `nvr:cron:active:<id>@<tenant>`, `nvr:cron:heavy:<tenant>`
// (each app has its own database, so its heavy jobs take turns with its own only). The one
// scheduler lease stays deployment-wide. Self-hosted and cloud keep the plain keys.

const ACTIVE_PREFIX = 'nvr:cron:active:'
const HEAVY_KEY = 'nvr:cron:heavy'
// nvr:cron:held:<id>  the latest scheduled slot maintenance mode held (epoch ms),
// read by the miss detector (#81) so a held tick is not reported as missed.
const HELD_PREFIX = 'nvr:cron:held:'
const HELD_TTL_MS = 2 * 24 * 60 * 60_000
const HOLD_MS = 5 * 60_000
const HOLD_RENEW_MS = 60_000
const HEAVY_POLL_MS = 5_000
const HEAVY_MAX_WAIT_MS = 2 * 60 * 60_000

/** A job that may not run twice at once is already running (or queued). */
export class JobBusyError extends Error {
  readonly code = 'JOB_RUNNING'
  constructor(
    readonly jobId: string,
    /** Who holds it: "<instance> (<how>)", or null when Redis could not say. */
    readonly holder: string | null
  ) {
    super(
      holder
        ? `"${jobId}" is already running on ${holder}. It is marked unsafe to run twice, so this run was refused.`
        : `Could not confirm "${jobId}" is not already running (Redis unreachable). It is marked unsafe to run twice, so this run was refused.`
    )
  }
}

/** A held Redis key, renewed until released. */
export class ClusterHold {
  private timer: ReturnType<typeof setInterval> | null = null
  constructor(
    private readonly redis: Redis,
    readonly key: string,
    readonly value: string
  ) {
    this.timer = setInterval(() => {
      void this.redis.eval(RENEW_LUA, 1, key, value, String(HOLD_MS)).catch(() => {})
    }, HOLD_RENEW_MS)
    this.timer.unref?.()
  }

  /** SET NX; null when someone else holds the key. Throws on a Redis error. */
  static async take(redis: Redis, key: string, value: string): Promise<ClusterHold | null> {
    const res = await redis.set(key, value, 'PX', HOLD_MS, 'NX')
    return res === 'OK' ? new ClusterHold(redis, key, value) : null
  }

  async release(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    try {
      await this.redis.eval(RELEASE_LUA, 1, this.key, this.value)
    } catch {
      /* expires on its own */
    }
  }
}

/** "<instance> (<how>)" → the holder text, from a lock value "<instance>|<how>|<nonce>". */
function holderLabel(value: string | null): string | null {
  if (!value) return null
  const [inst, how] = value.split('|')
  return how ? `${inst} (${how})` : inst
}

let holdSeq = 0
function holdValue(how: string): string {
  holdSeq += 1
  return `${INSTANCE_ID}|${how}|${process.pid}.${holdSeq}`
}

/** The scheduled time a tick belongs to: the newest fire at or before now.
 *  Croner hands the callback the actual start time, which differs between
 *  processes by milliseconds; the scheduled time does not. */
export function scheduledFireTime(job: Cron, now = appDate()): Date {
  try {
    const prev = job.previousRuns(1, new Date(now.getTime() + 1000))[0]
    if (prev && now.getTime() - prev.getTime() < 60_000) return prev
  } catch {
    /* fall through */
  }
  return new Date(Math.round(now.getTime() / 1000) * 1000)
}

/**
 * Options for a CronManager other than the app's own — only the chaos test scheduler (#2833)
 * passes any: it ticks on a process whose real ticks are off, records its runs as `manual`
 * (so no "scheduled run on a ticks-off process" issue is raised), keeps its skips in the log
 * and competes for its own lease key, never the real one.
 */
export interface CronManagerOptions {
  ticksEnabled?: () => boolean
  scheduledTrigger?: JobRunTrigger
  onIssue?: (message: string, severity: 'medium' | 'high', key?: string) => void
  leaseKey?: string
}

export class CronManager {
  constructor(private readonly opts: CronManagerOptions = {}) {
    this.leader = new CronLeader(INSTANCE_ID, opts.leaseKey ?? LEASE_KEY)
  }
  private ticksOn(): boolean {
    return (this.opts.ticksEnabled ?? cronTicksEnabled)()
  }
  private issue(message: string, severity: 'medium' | 'high', key?: string): void {
    ;(this.opts.onIssue ?? raiseCronIssue)(message, severity, key)
  }
  private entries = new Map<string, InternalEntry>()
  private runningSince = new Map<string, number>()
  /** When a running tick last reported progress (noteCronProgress). */
  private lastProgress = new Map<string, number>()
  /** Paused cron ids (#198) — hydrated from settings at boot, edited via /cron routes. */
  private pausedIds = new Set<string>()
  /** Hub phase 5 (P5-9) — on a shared deployment: core jobs left out as self-hosted only, and
   *  jobs registered without a scope of their own (they run per app, the default). */
  private sharedLeftOut = new Set<string>()
  private sharedUnscoped = new Set<string>()
  /** Schedule overrides (cron id → expression) — hydrated from settings BEFORE
   *  extensions register, so a job scheduled later still gets its override. */
  private overrides = new Map<string, string>()
  /** Heavy-job serialization (#136): heavy ticks run one at a time, queued in
   *  arrival order — nightly procs/sweeps/backfills stop piling onto the pool. */
  private heavyChain: Promise<void> = Promise.resolve()
  /** Hub phase 5 — the same serialization per app in the per-app fan-out (tenant id → chain). */
  private appHeavyChains = new Map<string, Promise<void>>()
  /** Hub phase 5 — `<id>@<tenant>` slots admitted to a fan-out and not finished yet: the next
   *  fire skips that app ('busy') instead of queueing a second run behind it. */
  private appInFlight = new Set<string>()
  /** #831 — the instance time zone (nivaro_settings.sla_timezone); null = the
   *  container's clock. Hydrated at boot before anything schedules. */
  private instanceTz: string | null = null
  /** #831 — admin per-job zone overrides (cron id → IANA zone). */
  private tzOverrides = new Map<string, string>()
  /** #1080 — the scheduler lease. Inactive (every tick allowed) until a Redis
   *  client is attached, so tests and single-process tools keep working. */
  readonly leader: CronLeader

  /** Start competing for the scheduler lease. Only a process whose ticks are
   *  enabled competes — a replica with ticks off must never hold it, or the
   *  worker would never fire. */
  startLeaderElection(redis: Redis): void {
    this.leader.observe(redis)
    if (!this.ticksOn()) return
    this.leader.start(redis)
  }
  /** Lease status with the holder read fresh — for the admin surfaces. A
   *  replica with ticks off never competes but still names who leads. */
  async schedulerStatus(): Promise<
    LeaderStatus & { ticks_enabled: boolean; development: boolean; heavy_slot: string | null }
  > {
    const st = this.leader.status()
    const ticks = this.ticksOn()
    const holder = await this.leader.currentHolder()
    return {
      ...st,
      is_leader: ticks && this.mayTick(),
      holder: holder ?? (st.coordinated ? null : ticks ? st.instance : null),
      ticks_enabled: ticks,
      development: process.env.NODE_ENV === 'development',
      heavy_slot: await this.heavySlotHolder()
    }
  }
  /** May this process fire scheduled ticks right now? */
  mayTick(): boolean {
    if (!this.ticksOn()) return false
    return this.leader.active ? this.leader.isLeader() : true
  }

  /** Evaluate every job in `tz` (null = container) — re-creates each job
   *  whose effective zone changes. */
  setInstanceTimezone(tz: string | null): void {
    const next = validTimeZone(tz)
    if (next === this.instanceTz) return
    this.instanceTz = next
    for (const id of [...this.entries.keys()]) this.rebuild(id)
  }
  getInstanceTimezone(): string | null {
    return this.instanceTz
  }
  /** Replace the per-job zone overrides (hydrated with cron_overrides). */
  setTimezoneOverrides(map: Record<string, string>): void {
    const next = new Map<string, string>()
    for (const [id, tz] of Object.entries(map)) {
      const v = validTimeZone(tz)
      if (v) next.set(id, v)
    }
    this.tzOverrides = next
    for (const id of [...this.entries.keys()]) this.rebuild(id)
  }
  /** Pin one job to a zone live (null = back to its default). */
  setTimezone(id: string, tz: string | null): void {
    const v = validTimeZone(tz)
    if (tz && !v) throw new Error(`Unknown time zone: ${tz}`)
    const key = this.resolveId(id)
    if (key === null) return
    if (v) this.tzOverrides.set(key, v)
    else this.tzOverrides.delete(key)
    this.rebuild(key)
  }
  private zoneFor(
    id: string,
    opts?: ScheduleOpts
  ): { tz: string | undefined; source: NonNullable<CronEntry['timezone_source']> } {
    const o = this.tzOverrides.get(id)
    if (o) return { tz: o, source: 'override' }
    const j = validTimeZone(opts?.timezone)
    if (j) return { tz: j, source: 'job' }
    if (this.instanceTz) return { tz: this.instanceTz, source: 'instance' }
    return { tz: undefined, source: 'container' }
  }

  setPaused(ids: string[]): void {
    this.pausedIds = new Set(ids)
  }
  pause(id: string): void {
    const key = this.resolveId(id)
    if (key !== null) this.pausedIds.add(key)
  }
  resume(id: string): void {
    const key = this.resolveId(id)
    if (key !== null) this.pausedIds.delete(key)
  }
  isPaused(id: string): boolean {
    const key = this.resolveId(id)
    return key !== null && this.pausedIds.has(key)
  }

  /** Replace the override map and re-create every job whose effective
   *  schedule changed. Safe to call before or after jobs register. */
  setOverrides(map: Record<string, string>): void {
    const next = new Map<string, string>()
    for (const [id, expr] of Object.entries(map)) {
      try {
        assertCronExpression(expr)
        next.set(id, expr)
      } catch (err) {
        console.warn(`[cron] ignoring invalid override for "${id}": ${expr}`, err)
      }
    }
    this.overrides = next
    for (const id of [...this.entries.keys()]) this.rebuild(id)
  }
  getOverride(id: string): string | null {
    const key = this.resolveId(id)
    return key === null ? null : (this.overrides.get(key) ?? null)
  }
  /** Override one job's schedule live. Throws on an invalid expression. */
  override(id: string, expression: string): void {
    assertCronExpression(expression)
    const key = this.resolveId(id)
    if (key === null) return
    this.overrides.set(key, expression)
    this.rebuild(key)
  }
  /** Back to the schedule the code registered. */
  revert(id: string): void {
    const key = this.resolveId(id)
    if (key === null) return
    this.overrides.delete(key)
    this.rebuild(key)
  }
  /** Re-create a job (by its entry key) from its registered fn/opts under the current override.
   *  A bound entry stays bound to its app, whatever context the rebuild runs in. */
  private rebuild(key: string): void {
    const e = this.entries.get(key)
    if (!e) return
    const effective = this.overrides.get(key) ?? e.defaultExpression
    const zone = this.zoneFor(key, e.scheduleOpts).tz ?? containerTimeZone()
    if (effective === e.expression && zone === e.timezone) return
    const { fn, defaultExpression, scheduleOpts, catchUpHours, heavy, idempotent, description } = e
    this.register(key, boundOf(e), defaultExpression, fn, {
      ...scheduleOpts,
      catchUpHours,
      heavy,
      idempotent,
      description
    })
  }

  /**
   * Hub shared deployment — inside an app, the key of that app's bound entry for `id` when one is
   * registered; else `id` itself (a composite `<id>@<tenant>` passed directly, a job not bound,
   * self-hosted, cloud). Every by-id method goes through it, so a route working inside an app
   * reaches that app's own entry under the id its list() shows.
   *
   * null = an entry bound to ANOTHER app, named from inside an app (its composite key, e.g. from
   * request input): unknown there, so no app ever reads, runs or changes another app's entry.
   * Outside any app (internal chains, catch-ups, the Hub's own code) composite keys still work.
   */
  private resolveId(id: string): string | null {
    if (!perAppJobs()) return id
    const t = getTenantId()
    if (!t) return id
    const key = boundCronKey(id, t)
    if (this.entries.has(key)) return key
    const tenant = this.entries.get(id)?.tenant
    return tenant && tenant !== t ? null : id
  }

  /** The entry `id` resolves to (resolveId), or undefined. */
  private entryOf(id: string): InternalEntry | undefined {
    const key = this.resolveId(id)
    return key === null ? undefined : this.entries.get(key)
  }

  /** The app behind `tenantId` as the registry lists it now (byId, else the active list), or
   *  null: not listed (it left the deployment), no registry, or the registry could not answer. */
  private async lookupApp(tenantId: string): Promise<TenantRecord | null> {
    const found = await this.findApp(tenantId)
    return found === 'unknown' ? null : found
  }
  /** lookupApp, telling "not listed" (null) apart from "no registry, or it could not answer"
   *  ('unknown'). */
  private async findApp(tenantId: string): Promise<TenantRecord | null | 'unknown'> {
    try {
      const registry = getTenantRegistry()
      if (!registry) return 'unknown'
      if (registry.byId) return await registry.byId(tenantId)
      return (await registry.listActive()).find((t) => t.id === tenantId) ?? null
    } catch {
      return 'unknown'
    }
  }
  /** Post-registration metadata (#136/#305) — one annotation block in
   *  server.ts marks heaviness and re-run safety without touching each
   *  schedule() call site. */
  annotate(
    id: string,
    meta: {
      heavy?: boolean
      idempotent?: 'safe' | 'unsafe' | 'unknown'
      description?: string
      gate?: { flag: string; enabled: boolean }
    }
  ): void {
    const e = this.entryOf(id)
    if (!e) return
    if (meta.heavy !== undefined) e.heavy = meta.heavy
    if (meta.idempotent) e.idempotent = meta.idempotent
    if (meta.description) e.description = meta.description
    if (meta.gate) e.gate = meta.gate
  }
  private runSerialized(
    heavy: boolean,
    work: () => Promise<void>,
    label = 'scheduled',
    /** Hub phase 5 — the app whose heavy jobs this one takes turns with (per-app fan-out). */
    appKey?: string
  ): Promise<void> {
    if (!heavy) return work()
    // #75 — a heavy job yields to interactive traffic: while the connection
    // pool is hot it waits (5s steps, 10 min cap) before taking its turn.
    // #1086 — then it takes the cluster-wide heavy slot, so heavy jobs on
    // other processes are never running at the same time.
    const yielding = async () => {
      await waitForPoolHeadroom()
      await this.withHeavySlot(label, work, appKey)
    }
    if (appKey) {
      const chain = this.appHeavyChains.get(appKey) ?? Promise.resolve()
      const next = chain.then(yielding, yielding)
      const settled = next.catch(() => {})
      this.appHeavyChains.set(appKey, settled)
      void settled.then(() => {
        if (this.appHeavyChains.get(appKey) === settled) this.appHeavyChains.delete(appKey)
      })
      return next
    }
    const next = this.heavyChain.then(yielding, yielding)
    this.heavyChain = next.catch(() => {})
    return next
  }

  /** #1086 — run `work` holding the cluster-wide heavy-job slot. Waits its turn
   *  (polling, 2 h cap, then runs anyway with a warning); without Redis, or
   *  when Redis fails, it runs at once — the slot protects the pool, not data.
   *  Hub phase 5 — with `appKey` (per-app fan-out) the slot is that app's own. */
  async withHeavySlot(label: string, workFn: () => Promise<void>, appKey?: string): Promise<void> {
    // #1321 — whatever holds the heavy slot is background work: its queries
    // go to the background pool (crons are bound already; this covers the
    // boot cache warm and help-video renders that take the slot directly).
    const work = () => runInBackgroundPool(workFn)
    const redis = this.leader.client()
    if (!redis) return work()
    const heavyKey = appKey ? `${HEAVY_KEY}:${appKey}` : HEAVY_KEY
    const value = holdValue(label)
    const started = Date.now()
    let hold: ClusterHold | null = null
    let warned = false
    while (!hold) {
      try {
        hold = await ClusterHold.take(redis, heavyKey, value)
      } catch {
        return work() // Redis unreachable: fail open
      }
      if (hold) break
      if (Date.now() - started >= HEAVY_MAX_WAIT_MS) {
        console.warn(`[cron] heavy job "${label}" waited 2h for the heavy slot — running anyway`)
        return work()
      }
      if (!warned) {
        warned = true
        const holder = holderLabel(await redis.get(heavyKey).catch(() => null))
        console.log(
          `[cron] heavy job "${label}" waits for the heavy slot (held by ${holder ?? 'another process'})`
        )
      }
      await sleep(HEAVY_POLL_MS)
    }
    try {
      await work()
    } finally {
      await hold.release()
    }
  }

  /** Is this job registered as heavy? One map read: job-runs asks it for every run it starts. */
  isHeavy(id: string): boolean {
    return this.entryOf(id)?.heavy === true
  }

  /** Who holds the heavy slot right now (null = free / unknown). */
  async heavySlotHolder(): Promise<string | null> {
    const redis = this.leader.client()
    if (!redis) return null
    return holderLabel(await redis.get(HEAVY_KEY).catch(() => null))
  }

  /** #1085 — claim the cluster-wide "running" marker for an unsafe job.
   *  Returns the hold (release it when done), null for a job that needs none,
   *  or throws JobBusyError when it is held elsewhere or Redis cannot say. */
  async claimUnsafeRun(
    id: string,
    how: string,
    appKey?: string,
    /** The entry's own key when it differs from `id` (a bound entry: `<id>@<tenant>`). */
    entryKey?: string
  ): Promise<ClusterHold | null> {
    const e = entryKey ? this.entries.get(entryKey) : this.entryOf(id)
    if (e?.idempotent !== 'unsafe') return null
    const redis = this.leader.client()
    if (!redis) return null
    const key = `${ACTIVE_PREFIX}${slotKey(id, appKey)}`
    let hold: ClusterHold | null
    try {
      hold = await ClusterHold.take(redis, key, holdValue(how))
    } catch {
      throw new JobBusyError(id, null)
    }
    if (hold) return hold
    throw new JobBusyError(
      id,
      holderLabel(await redis.get(key).catch(() => null)) ?? 'another process'
    )
  }

  // #54 — chains: childId → the job it runs after. Hydrated from
  // settings.cron_chains at boot (before schedules register) and edited live.
  private chains = new Map<string, string>()
  setChains(map: Record<string, string>): void {
    this.chains = new Map(Object.entries(map).filter(([k, v]) => k && v && k !== v))
  }
  getAfter(id: string): string | null {
    const key = this.resolveId(id)
    return key === null ? null : (this.chains.get(key) ?? null)
  }
  /** Chain `id` after `afterId` (null = unchain). Refuses cycles. */
  setAfter(childId: string, parentId: string | null): void {
    const id = this.resolveId(childId)
    // Another app's entry, named from inside an app: not this app's to chain.
    if (id === null) return
    const afterId = parentId ? this.resolveId(parentId) : null
    if (parentId && afterId === null) throw new Error(`No scheduled job named "${parentId}"`)
    if (!afterId) {
      this.chains.delete(id)
      return
    }
    if (afterId === id) throw new Error('A job cannot run after itself')
    let cur: string | undefined = afterId
    const seen = new Set<string>([id])
    while (cur) {
      if (seen.has(cur)) throw new Error(`Chaining ${id} after ${afterId} would loop`)
      seen.add(cur)
      cur = this.chains.get(cur)
    }
    this.chains.set(id, afterId)
  }
  /** Jobs chained after `id`, in registration order. */
  chainedAfter(id: string): string[] {
    return [...this.entries.keys()].filter((k) => this.chains.get(k) === id)
  }
  private triggerChained(id: string): void {
    const kids = this.chainedAfter(id)
    if (kids.length === 0) return
    void (async () => {
      for (const kid of kids) {
        try {
          await this.runNow(kid, null, 'chained')
        } catch (err) {
          console.error({ err, cronId: kid, after: id }, 'Chained cron job error')
        }
      }
    })()
  }

  /** A job's watchdog budget (ms): how long a run may take before it reads as hung (#2833). */
  budgetMs(id: string): number {
    return this.entryOf(id)?.scheduleOpts?.watchdogMs ?? WATCHDOG_DEFAULT_MS
  }

  /** #32 — run a job's dry-run handler; null when it has none. */
  async dryRun(id: string): Promise<{ supported: boolean; report: unknown }> {
    const e = this.entryOf(id)
    if (!e?.dryRun) return { supported: false, report: null }
    const dry = e.dryRun
    // A dry run reads what the job would touch — background work too (#1321).
    return { supported: true, report: await runInBackgroundPool(() => dry()) }
  }

  /** #81 — when the schedule last SHOULD have fired (null for one-shot or
   *  unparseable expressions). The schedule's real previous fire time: guessing
   *  it from the next two runs' spacing put a weekday job's "expected" run on
   *  Sunday and raised false misses every weekend. */
  expectedPreviousRun(id: string, now = appDate()): Date | null {
    const e = this.entryOf(id)
    if (!e) return null
    try {
      const probe = new Cron(e.expression, { timezone: e.timezone })
      return probe.previousRuns(1, now)[0] ?? null
    } catch {
      return null
    }
  }

  schedule(id: string, expression: string, fn: CronFn, opts?: ScheduleOpts): void {
    // Hub shared deployment — a job scheduled for one app (scheduled inside an app's request or
    // job, or with opts.tenant outside any app) is bound to it: stored under `<id>@<tenant>`,
    // never fanned out. Inside an app the current app always wins: opts.tenant naming another
    // app (an extension passes its opts through) is ignored, so no app schedules into another.
    const tenant = perAppJobs() ? getTenantId() || opts?.tenant || '' : ''
    // Hub phase 5 (P5-9) — a shared deployment leaves out the core jobs that only make sense
    // self-hosted (services/cron-scope.ts SELF_HOSTED_ONLY_CRONS), and notes a job that declares
    // no scope. Self-hosted and cloud register every job exactly as before.
    if (perAppJobs()) {
      if (selfHostedOnlyCron(id)) {
        this.sharedLeftOut.add(id)
        return
      }
      // A bound entry runs in its one app whatever its scope: nothing to note.
      if (!tenant) {
        if (explicitCronScope(id, opts) === null) this.sharedUnscoped.add(id)
        else this.sharedUnscoped.delete(id)
      }
    }
    if (tenant)
      this.register(boundCronKey(id, tenant), { baseId: id, tenant }, expression, fn, opts)
    else this.register(id, null, expression, fn, opts)
  }

  /** Register (or replace) the entry under `key`; `bound` = the app it is bound to, if any. */
  private register(
    key: string,
    bound: Bound | null,
    expression: string,
    fn: CronFn,
    opts?: ScheduleOpts
  ): void {
    const id = key
    // The id messages name: a bound entry's own id (its app is the issue log it lands in).
    const shown = bound?.baseId ?? key
    // Replace any existing job with the same key
    this.drop(key)

    // An admin override (settings.cron_overrides) wins over the registered
    // expression; the registered one is kept as the revert target.
    const effective = this.overrides.get(id) ?? expression
    const budget = opts?.watchdogMs ?? WATCHDOG_DEFAULT_MS
    const zone = this.zoneFor(id, opts)
    const job = new Cron(
      effective,
      {
        // #831 — evaluated in the instance zone, not the container's clock.
        timezone: zone.tz,
        // protect blocks the tick when the previous one is still running —
        // the callback form makes the skip VISIBLE instead of silent.
        protect: (busy) => {
          // Only a tick held for minutes is worth an issue: a frequent job (every
          // 5-10 s) skips a beat whenever one tick waits out a short lock — prod's
          // daily replication snapshot holds tables 16-30 s at ~4:37 AM ET and
          // filed "running for 0 minute(s)" issues every morning (2026-11-17).
          // A tick that is still reporting progress is busy, not stuck: judge from its last report.
          const since =
            this.lastProgress.get(id) ?? busy.currentRun()?.getTime() ?? this.runningSince.get(id)
          if (!skipWorthAnIssue(since, Date.now(), budget)) return
          const mins = since ? Math.round((Date.now() - since) / 60_000) : 0
          const raise = async () =>
            this.issue(
              `Cron "${shown}" tick skipped — the previous tick has been running for ${mins} minute(s)`,
              'medium',
              stableIssueKey('cron-skip', shown)
            )
          if (!bound) return void raise()
          // A bound job's skip is filed in its own app's issue log, as the fan-out's are.
          void this.lookupApp(bound.tenant)
            .then((t) => (t ? withTenant(t, raise, t.origin) : undefined))
            .catch(() => {})
        },
        catch: true
      },
      // The tick body lives in onTick / runScheduledTick (Hub phase 5 extracted it so a shared
      // deployment can run it once per app); self-hosted and cloud run it exactly as before.
      async (cronJob) => {
        await this.onTick(id, () => scheduledFireTime(cronJob), fn, opts, budget)
      }
    )

    const self = this
    this.entries.set(id, {
      id,
      ...(bound ? { baseId: bound.baseId, tenant: bound.tenant } : {}),
      expression: effective,
      defaultExpression: expression,
      overridden: effective !== expression,
      fn,
      scheduleOpts: opts,
      extensionId: opts?.extensionId,
      catchUpHours: opts?.catchUpHours,
      heavy: opts?.heavy,
      idempotent: opts?.idempotent ?? 'unknown',
      description: opts?.description,
      dryRun: opts?.dryRun,
      duringMaintenance: opts?.duringMaintenance === true,
      timezone: zone.tz ?? containerTimeZone(),
      timezone_source: zone.source,
      job,
      get nextRun() {
        return job.nextRun() ?? null
      },
      get paused() {
        return self.pausedIds.has(id)
      },
      get supports_dry_run() {
        return !!self.entries.get(id)?.dryRun
      },
      get after() {
        return self.chains.get(id) ?? null
      }
    })
  }

  /**
   * One croner fire. The process checks first (paused, ticks off, chained, not the lease
   * holder); then, on a shared deployment (Hub phase 5) an app-scoped job fans out once per
   * active app, and everywhere else the tick runs as it always has. The fan-out is not awaited
   * here: croner's overlap guard would otherwise hold every app's next fire behind one slow
   * app. An app whose previous run of the job is still going skips the fire instead ('busy').
   * The returned fan-out promise is for tests.
   */
  private async onTick(
    id: string,
    fireTimeOf: () => Date,
    fn: CronFn,
    opts: ScheduleOpts | undefined,
    budget: number
  ): Promise<{ fanOut: Promise<AppFanOutResult> } | { bound: BoundTickOutcome } | undefined> {
    // Paused (#198): the schedule stays registered (so resume needs no
    // deploy) but ticks return without running or recording anything.
    if (this.pausedIds.has(id)) return
    // Ticks off on this process (development by default, or CRON_TICKS=off):
    // schedules stay registered and run-now still works, but only the
    // deployed instance fires on the clock — see cronTicksEnabled().
    if (!this.ticksOn()) return
    // Hub disaster recovery: a standby or a fenced Hub ticks only hub-dr-tick (its pulls and
    // restores) — every other job runs on the primary alone (services/hub/dr/role-cache.ts).
    if (!hubDrJobAllowed(id)) return
    // Chained (#54): this job runs after another one completes, not on
    // its own clock — the tick is a no-op while the chain stands.
    if (this.chains.has(id)) return
    // #1080 — only the process holding the scheduler lease fires, and a
    // given scheduled fire runs once even when two processes overlap.
    if (!this.mayTick()) return
    // Hub shared deployment — a bound entry runs in its one app, never fanned out.
    const entry = this.entries.get(id)
    const bound = entry ? boundOf(entry) : null
    if (entry && bound)
      return { bound: await this.boundTick(id, entry, bound, fireTimeOf(), fn, opts, budget) }
    if (perAppJobs() && cronScope(id, opts) === 'app') {
      const fanOut = this.fanOutTick(id, fireTimeOf(), fn, opts, budget)
      return { fanOut }
    }
    await this.runScheduledTick(id, fireTimeOf, fn, opts, budget)
  }

  /**
   * Hub phase 5 — one fire of an app-scoped job, once per active app (services/app-jobs.ts).
   *
   * Every app's per-fire claim is taken UP FRONT, before any app is queued: a fan-out can outlast
   * the claim's 10-minute lock, and a claim taken when a late lane reaches the app could then
   * succeed on a second replica that already ran it. Claimed up front, each app's fire belongs
   * to one replica from the start. Each lane re-checks, as it picks an app up, that this process
   * still leads and still has the job (else 'lease-lost', paused → 'paused'), and marks the app
   * in flight only then, so a newer fire may take apps an older, slower fire still has queued.
   */
  private async fanOutTick(
    id: string,
    fireTime: Date,
    fn: CronFn,
    opts: ScheduleOpts | undefined,
    budget: number
  ): Promise<AppFanOutResult> {
    let result: AppFanOutResult
    const claimedElsewhere: AppFanOutResult['skipped'] = []
    try {
      const listed = await listApps()
      if (listed.length === 0) this.warnNoApps(id)
      // Hub phase 6: an app the Hub put in maintenance (being moved or updated) runs nothing.
      const apps = withoutHubMaintenance(listed, claimedElsewhere)
      const mine = this.leader.active
        ? (
            await Promise.all(
              apps.map(async (t) => ({
                t,
                ok: await this.leader.claimRun(slotKey(id, t.id), fireTime)
              }))
            )
          )
            .filter((c) => {
              if (!c.ok) claimedElsewhere.push({ tenant: c.t.id, why: 'claimed' })
              return c.ok
            })
            .map((c) => c.t)
        : apps
      result = await forEachApp(
        async (t) => {
          if (await appPaused(id)) return 'paused'
          const out = await this.runScheduledTick(id, () => fireTime, fn, opts, budget, t.id)
          if (typeof out === 'object') throw out.failed
          return out
        },
        {
          listActive: async () => mine,
          start: (t) => {
            if (!this.mayTick() || !this.entries.has(id)) return 'lease-lost'
            if (this.pausedIds.has(id)) return 'paused'
            const slot = slotKey(id, t.id)
            if (!this.appInFlight.has(slot)) {
              this.appInFlight.add(slot)
              return null
            }
            // The same judgement croner's overlap guard makes for a plain tick: only a run
            // held for minutes is worth an issue, filed in that app's own issue log.
            const since = this.lastProgress.get(slot) ?? this.runningSince.get(slot)
            if (skipWorthAnIssue(since, Date.now(), budget)) {
              const mins = since ? Math.round((Date.now() - since) / 60_000) : 0
              void withTenant(
                t,
                async () =>
                  this.issue(
                    `Cron "${id}" tick skipped — the previous tick has been running for ${mins} minute(s)`,
                    'medium',
                    stableIssueKey('cron-skip', id)
                  ),
                // the app's own origin: the issue's notice links into that app
                t.origin
              ).catch(() => {})
            }
            return 'busy'
          },
          release: (t) => {
            this.appInFlight.delete(slotKey(id, t.id))
          }
        }
      )
    } catch (err) {
      // The tenant list itself could not be read (the registry keeps its last good list, so
      // this is rare): nothing ran on this fire.
      console.warn(`[cron] "${id}" not run per app: ${err instanceof Error ? err.message : err}`)
      return { ran: [], skipped: claimedElsewhere, failed: [] }
    }
    result.skipped.unshift(...claimedElsewhere)
    // Counts only: never a tenant connection.
    if (!opts?.quiet || result.failed.length > 0) {
      const why = new Map<string, number>()
      for (const s of result.skipped) why.set(s.why, (why.get(s.why) ?? 0) + 1)
      const skipped = [...why].map(([w, n]) => `${n} ${w}`).join(', ')
      const line = `[cron] "${id}" per app: ${result.ran.length} ran, ${result.failed.length} failed${skipped ? `, skipped ${skipped}` : ''}`
      if (result.failed.length > 0) console.warn(line)
      else console.log(line)
    }
    return result
  }

  /**
   * Hub shared deployment — one fire of an entry bound to one app. The app is looked up fresh
   * (it may have left the deployment since it scheduled the job); an app not listed, in Hub
   * maintenance, not migrated at this version (`not_ready`) or that paused the job itself runs
   * nothing. Otherwise the fire is claimed under that app's slot and runs inside the app,
   * recorded under the id it was scheduled with. Never throws.
   */
  private async boundTick(
    key: string,
    entry: InternalEntry,
    bound: Bound,
    fireTime: Date,
    fn: CronFn,
    opts: ScheduleOpts | undefined,
    budget: number
  ): Promise<BoundTickOutcome> {
    const found = await this.findApp(bound.tenant)
    // Dropped while the app was looked up (the app left): nothing to run.
    if (this.entries.get(key) !== entry) return 'gone'
    // The registry answered and no longer lists the app: it left the deployment without this
    // process hearing it (onAppLeft drops its entries otherwise). Drop this entry rather than
    // tick for nothing forever; should the app come back, its ready hook schedules it again.
    if (found === null) {
      this.forgetKey(key)
      return 'gone'
    }
    // No registry, or it could not answer: keep the entry for the next fire.
    if (found === 'unknown') return 'gone'
    const t = found
    if (t.status === 'maintenance') return 'maintenance'
    // Listed but suspended or provisioning: it may come back, so the entry stays.
    if (t.status !== 'active') return 'gone'
    if (!appReadyForRequests(t.id)) return 'not_ready'
    try {
      return await withTenant(
        t,
        async (): Promise<BoundTickOutcome> => {
          if (await appPaused(bound.baseId)) return 'paused'
          if (
            this.leader.active &&
            !(await this.leader.claimRun(slotKey(bound.baseId, t.id), fireTime))
          )
            return 'claimed'
          return this.runScheduledTick(bound.baseId, () => fireTime, fn, opts, budget, t.id, key)
        },
        t.origin
      )
    } catch (err) {
      console.warn(
        `[cron] "${bound.baseId}" not run in app ${t.id}: ${err instanceof Error ? err.message : err}`
      )
      return { failed: err }
    }
  }

  /**
   * The body of one scheduled tick: maintenance hold, the per-fire claim, the unsafe hold, the
   * heavy queue, the job run row and the watchdog. With `appKey` (the per-app fan-out, inside
   * that app's tenant context) every key and in-process slot carries the app. `entryKey` is the
   * entry's own key when it differs from `id` (a bound entry; the caller claimed the fire).
   */
  private async runScheduledTick(
    id: string,
    fireTimeOf: () => Date,
    fn: CronFn,
    opts: ScheduleOpts | undefined,
    budget: number,
    appKey?: string,
    entryKey: string = id
  ): Promise<TickOutcome> {
    const slot = slotKey(id, appKey)
    // Maintenance mode freezes scheduled work along with writes: a job
    // that would run now waits for the freeze to lift (run-now, which an
    // admin asks for by hand, is not gated).
    if (await this.heldByMaintenance(id, appKey, entryKey)) {
      await this.noteHeldSlot(slot, fireTimeOf())
      return 'maintenance'
    }
    // The per-app fan-out claimed this app's fire up front (fanOutTick).
    if (!appKey && this.leader.active && !(await this.leader.claimRun(slot, fireTimeOf())))
      return 'claimed'
    // #1085 — an unsafe job already running (a run-now elsewhere) skips this tick.
    let unsafeHold: ClusterHold | null = null
    try {
      unsafeHold = await this.claimUnsafeRun(id, 'scheduled', appKey, entryKey)
    } catch (err) {
      console.warn(`[cron] tick skipped: ${err instanceof Error ? err.message : err}`)
      return 'busy'
    }
    const logged = (err: unknown) =>
      appKey ? { err, cronId: id, tenant: appKey } : { err, cronId: id }
    let outcome: TickOutcome = 'ran'
    try {
      if (opts?.quiet) {
        const chainId = newChainId()
        try {
          await startChain(`cron:${id}`, () => runAsBackground(id, fn, chainId), chainId)
        } catch (err) {
          console.error(logged(err), 'Cron job error')
          outcome = { failed: err }
          const run = await startJobRun('cron', id, {
            extensionId: opts?.extensionId,
            chainId,
            trigger: this.opts.scheduledTrigger ?? 'schedule',
            leaseHolder: this.leaseHolderNow()
          })
          await run.fail(err)
        }
        return outcome
      }
      // Every tick lands in nivaro_job_runs (best-effort) so the Background
      // Jobs console and per-extension health read one source of truth.
      await this.runSerialized(
        this.entries.get(entryKey)?.heavy === true,
        async () => {
          // The run records the chain its tick starts (#707), so the console
          // can open "what it wrote" for exactly this run.
          const chainId = newChainId()
          const run = await startJobRun('cron', id, {
            extensionId: opts?.extensionId,
            chainId,
            trigger: this.opts.scheduledTrigger ?? 'schedule',
            leaseHolder: this.leaseHolderNow()
          })
          this.runningSince.set(slot, Date.now())
          let progressed = false
          let watchdog: ReturnType<typeof setTimeout> | undefined
          const arm = () => {
            if (watchdog) clearTimeout(watchdog)
            watchdog = setTimeout(() => {
              const mins = Math.round(budget / 60_000)
              this.issue(
                progressed
                  ? `Cron "${id}" has made no progress for over ${mins} minutes — likely hung (its work has stopped happening)`
                  : `Cron "${id}" has been running for over ${mins} minutes — likely hung (its work has stopped happening)`,
                'high',
                stableIssueKey('cron-hung', id)
              )
            }, budget)
          }
          arm()
          // noteCronProgress (services/cron-progress.ts) restarts the watchdog: a job that keeps
          // reporting is busy, not hung (issue 1351).
          const onProgress = () => {
            progressed = true
            this.lastProgress.set(slot, Date.now())
            arm()
          }
          try {
            // Every tick is its own integration event chain.
            await runWithCronProgress(onProgress, () =>
              startChain(`cron:${id}`, () => runAsBackground(id, fn, chainId), chainId)
            )
            await run.complete()
            this.triggerChained(entryKey)
          } catch (err) {
            console.error(logged(err), 'Cron job error')
            outcome = { failed: err }
            await run.fail(err)
          } finally {
            if (watchdog) clearTimeout(watchdog)
            this.runningSince.delete(slot)
            this.lastProgress.delete(slot)
          }
        },
        'scheduled',
        appKey
      )
    } finally {
      await unsafeHold?.release()
    }
    return outcome
  }

  /** Last "no apps listed" warning per job (epoch ms): at most one a minute per job. */
  private noAppsWarnedAt = new Map<string, number>()
  private warnNoApps(id: string): void {
    const now = Date.now()
    if (now - (this.noAppsWarnedAt.get(id) ?? 0) < 60_000) return
    this.noAppsWarnedAt.set(id, now)
    console.warn(
      `[cron] "${id}" has no apps to run in: the tenant registry listed none (or this deployment has none yet)`
    )
  }

  /** #1051 — the scheduler lease holder as this process last saw it ('uncoordinated' = no Redis). */
  private leaseHolderNow(): string {
    return this.leader.active ? (this.leader.status().holder ?? INSTANCE_ID) : 'uncoordinated'
  }

  /** Jobs whose skip was already logged this freeze (one line per job, not one per tick). */
  private maintenanceSkipped = new Set<string>()
  /** Latest scheduled slot per job that maintenance held (epoch ms). */
  private heldSlots = new Map<string, number>()

  /**
   * Remember a slot maintenance held, so the miss detector does not report it
   * (the nightly staging rebuild holds ~20 jobs for an hour, and the detector,
   * held too, used to flag every one the moment maintenance ended). Kept in
   * Redis as well, for a detector on another process. Best-effort.
   */
  private async noteHeldSlot(id: string, slot: Date): Promise<void> {
    this.heldSlots.set(id, slot.getTime())
    const redis = this.leader.client()
    if (!redis) return
    try {
      await redis.set(`${HELD_PREFIX}${id}`, String(slot.getTime()), 'PX', HELD_TTL_MS)
    } catch {
      /* the in-process record still covers this process */
    }
  }

  /** True when maintenance held this job's tick at (or after) `slot`. */
  async heldByMaintenanceAt(id: string, slot: Date): Promise<boolean> {
    // Hub phase 5 — the miss detector runs per app on a shared deployment: read that app's slot
    // (a bound entry's slot is its own key).
    if (this.resolveId(id) === null) return false
    const bound = boundOf(this.entryOf(id) ?? {})
    const key = bound ? slotKey(bound.baseId, bound.tenant) : slotKey(id, this.appKeyNow(id))
    const at = slot.getTime() - 60_000
    if ((this.heldSlots.get(key) ?? 0) >= at) return true
    const redis = this.leader.client()
    if (!redis) return false
    try {
      return Number((await redis.get(`${HELD_PREFIX}${key}`)) ?? 0) >= at
    } catch {
      return false
    }
  }

  /**
   * True while maintenance mode is on and this job did not opt in
   * (`duringMaintenance`). Reads the same cached state the write freeze uses
   * (the Redis override a rebuild sets, else the settings row). A failed
   * read never holds a job: a broken maintenance lookup must not silently
   * stop every scheduled job.
   */
  private async heldByMaintenance(
    id: string,
    appKey?: string,
    entryKey: string = id
  ): Promise<boolean> {
    const entry = this.entries.get(entryKey)
    if (entry?.duringMaintenance) return false
    let on = false
    try {
      const { maintenanceState } = await loadSecurity()
      on = (await maintenanceState()).on
    } catch {
      return false
    }
    // Hub phase 5 — in the per-app fan-out the one-line-per-freeze log is per app.
    const slot = slotKey(id, appKey)
    const where = appKey ? ` in app ${appKey}` : ''
    if (!on) {
      if (this.maintenanceSkipped.delete(slot))
        console.log(`[cron] maintenance ended — "${id}" ticks again${where}`)
      return false
    }
    if (!this.maintenanceSkipped.has(slot)) {
      this.maintenanceSkipped.add(slot)
      console.log(`[cron] "${id}" held — maintenance mode is on${where}`)
    }
    return true
  }

  /**
   * Run a scheduled job's handler immediately, out of band. Used by the admin
   * "run now" endpoint to re-run a failed nightly job (or to exercise one in a
   * test window) without waiting for its next tick. Errors propagate to the
   * caller so the endpoint can report them; the scheduled run is unaffected.
   */
  async runNow(
    id: string,
    triggeredBy?: string | null,
    /** #1050 — recorded on the run; defaults to run-now. */
    how: JobRunTrigger = 'run-now'
  ): Promise<boolean> {
    const key = this.resolveId(id)
    const entry = key === null ? undefined : this.entries.get(key)
    if (key === null || !entry) return false
    // Hub shared deployment — a bound entry runs inside its own app, recorded under the id it
    // was scheduled with. Asked from outside any app (a chain, a catch-up): run it in there.
    // Asked from inside ANOTHER app: never (resolveId already refuses that; kept explicit).
    const bound = boundOf(entry)
    if (bound && getTenantId() !== bound.tenant) {
      if (getTenantId()) return false
      const t = await this.lookupApp(bound.tenant)
      if (!t) return false
      return withTenant(t, () => this.runNow(key, triggeredBy, how), t.origin)
    }
    id = bound?.baseId ?? key
    // Hub phase 5 — on a shared deployment an app-scoped job's run-now runs for the caller's
    // app (the request's tenant context) and takes that app's holds.
    const appKey = bound?.tenant ?? this.appKeyNow(key)
    // #1085 — an unsafe job running anywhere refuses a second start (throws
    // JobBusyError before anything is recorded). #1086 — a heavy job waits for
    // the cluster-wide heavy slot.
    const unsafeHold = await this.claimUnsafeRun(
      id,
      triggeredBy ? 'run now' : 'chained or catch-up',
      appKey,
      key
    )
    try {
      const go = async () => {
        const chainId = newChainId()
        const run = await startJobRun('cron', id, {
          extensionId: entry.extensionId,
          triggeredBy: triggeredBy ?? null,
          chainId,
          trigger: how
        })
        try {
          // A NEW chain even when run-now comes from an HTTP request: the job's
          // writes are the cron's, not the admin click's (the click is recorded
          // on nivaro_job_runs.triggered_by).
          await startChain(`cron:${id}`, () => runAsBackground(id, entry.fn, chainId), chainId)
          await run.complete()
          this.triggerChained(key)
        } catch (err) {
          await run.fail(err)
          throw err
        }
      }
      if (entry.heavy) await this.withHeavySlot(`${id} (run now)`, go, appKey)
      else await go()
    } finally {
      await unsafeHold?.release()
    }
    return true
  }

  /** Flag an already-registered job for boot catch-up (#328). */
  markCatchUp(id: string, hours: number): void {
    const entry = this.entryOf(id)
    if (entry) entry.catchUpHours = hours
  }

  /**
   * Missed-cron catch-up (#328): jobs flagged with catchUpHours run once on
   * boot when no completed run exists inside that window — a restart that
   * straddled 3am no longer silently skips a nightly. Only idempotent
   * detectors/cleanups should opt in.
   */
  async runCatchUps(): Promise<void> {
    // #1080 — catch-ups are scheduled work: only the lease holder runs them
    // (every replica booting would otherwise run every overdue nightly).
    if (!this.mayTick()) return
    const { db } = await import('../db/index.js')
    for (const entry of this.entries.values()) {
      const hours = entry.catchUpHours
      if (!hours) continue
      // Hub shared deployment — a bound entry is that one app's job: it catches up there alone.
      const bound = boundOf(entry)
      if (bound) {
        await this.catchUpBound(entry.id, bound, hours, db)
        continue
      }
      // Hub phase 5 — on a shared deployment each app looks at its own runs and catches up alone.
      if (perAppJobs() && cronScope(entry.id, entry.scheduleOpts) === 'app') {
        await this.catchUpPerApp(entry.id, hours, db)
        continue
      }
      if (await this.heldByMaintenance(entry.id)) continue
      try {
        const recent = await db('nivaro_job_runs')
          .where({ job_id: entry.id, status: 'completed' })
          .where('started_at', '>=', new Date(Date.now() - hours * 3_600_000))
          .first('id')
        if (recent) continue
        console.log(`[cron] catch-up run for overdue job "${entry.id}"`)
        await this.runNow(entry.id, null, 'catch-up')
      } catch (err) {
        console.warn(`[cron] catch-up for "${entry.id}" failed:`, err)
      }
    }
  }

  /** Hub shared deployment — a bound entry's catch-up, inside its app, skipped as its ticks are
   *  (app not listed or not active, not ready, paused there, maintenance mode). Rarely reached:
   *  row schedules (the bound entries) set no catchUpHours today, and catch-ups run once, 30 s
   *  after boot; kept so a bound job that opts in catches up in its own app. */
  private async catchUpBound(
    key: string,
    bound: Bound,
    hours: number,
    db: typeof import('../db/index.js')['db']
  ): Promise<void> {
    const t = await this.lookupApp(bound.tenant)
    if (t?.status !== 'active' || !appReadyForRequests(t.id)) return
    try {
      await withTenant(
        t,
        async () => {
          if (await appPaused(bound.baseId)) return
          if (await this.heldByMaintenance(bound.baseId, t.id, key)) return
          const recent = await db('nivaro_job_runs')
            .where({ job_id: bound.baseId, status: 'completed' })
            .where('started_at', '>=', new Date(Date.now() - hours * 3_600_000))
            .first('id')
          if (recent) return
          console.log(`[cron] catch-up run for overdue job "${bound.baseId}" in app ${t.id}`)
          try {
            await this.runNow(key, null, 'catch-up')
          } catch (err) {
            if (!(err instanceof JobBusyError)) throw err
          }
        },
        t.origin
      )
    } catch (err) {
      console.warn(`[cron] catch-up for "${bound.baseId}" in app ${t.id} failed:`, err)
    }
  }

  /** Hub phase 5 — one catch-up per app, each inside its app (services/app-jobs.ts). */
  private async catchUpPerApp(
    id: string,
    hours: number,
    db: typeof import('../db/index.js')['db']
  ): Promise<void> {
    try {
      const r = await forEachApp(async (t) => {
        // Hub phase 6: an app the Hub put in maintenance catches up after it is released.
        if (t.status === 'maintenance') return 'maintenance'
        // Final review M1: nor one whose database is not migrated at this version yet (or failed
        // to migrate), as the ticks (withoutHubMaintenance); its next scheduled run covers it.
        if (!appReadyForRequests(t.id)) return 'not_ready'
        if (await appPaused(id)) return 'paused'
        if (await this.heldByMaintenance(id, t.id)) return 'maintenance'
        const recent = await db('nivaro_job_runs')
          .where({ job_id: id, status: 'completed' })
          .where('started_at', '>=', new Date(Date.now() - hours * 3_600_000))
          .first('id')
        // A completed run inside the window already covers this app.
        if (recent) return 'recent'
        try {
          await this.runNow(id, null, 'catch-up')
        } catch (err) {
          if (err instanceof JobBusyError) return 'busy'
          throw err
        }
        return 'ran'
      })
      if (r.ran.length > 0 || r.failed.length > 0)
        console.log(
          `[cron] catch-up for overdue job "${id}": ${r.ran.length} app(s) ran, ${r.failed.length} failed`
        )
    } catch (err) {
      console.warn(`[cron] catch-up for "${id}" failed:`, err)
    }
  }

  /**
   * Hub phase 5 — the miss detector (server.ts missedCrons, also the Traffic Map's missed-runs
   * probe) runs once per app on a shared deployment and reads that app's nivaro_job_runs. A
   * 'process' job never records a run in an app, so it would read as missed in every app: it is
   * left out there. Self-hosted and cloud check every job, as before.
   */
  skipsMissCheck(id: string): boolean {
    if (!perAppJobs()) return false
    const e = this.entryOf(id)
    // A bound entry records its runs in its own app, like an app job.
    if (e && boundOf(e)) return false
    return cronScope(id, e?.scheduleOpts) === 'process'
  }

  /**
   * The jobs the miss detector checks: not paused, not chained, not left out by
   * `skipsMissCheck`. Hub phase 5 (Task 11) — on a shared deployment a job the current app
   * paused records no run in that app either, so it is left out there too (the process-wide
   * `paused` flag never carries an app's pause). Self-hosted and cloud read no app settings.
   */
  async missCheckJobs(): Promise<CronEntry[]> {
    const appSet = perAppJobs() ? await appPausedCrons() : null
    // Inside an app list() holds that app's bound entries under their own ids; outside any app a
    // bound entry belongs to no run history this check reads, so it is left out.
    const inApp = perAppJobs() && !!getTenantId()
    return this.list().filter(
      (j) =>
        !j.paused &&
        !j.after &&
        !this.skipsMissCheck(j.id) &&
        !appSet?.has(j.id) &&
        (inApp || !j.tenant)
    )
  }

  /**
   * Hub phase 5 (P5-9) — the registered jobs of a shared deployment by scope, the core jobs it
   * left out as self-hosted only, and the jobs that declared no scope (they run per app; the boot
   * log names them and a guard test keeps core free of them). Empty lists off a shared deployment.
   */
  sharedRoster(): { app: string[]; process: string[]; leftOut: string[]; unscoped: string[] } {
    if (!perAppJobs()) return { app: [], process: [], leftOut: [], unscoped: [] }
    const app: string[] = []
    const proc: string[] = []
    for (const e of this.entries.values()) {
      // A bound entry (one app's row schedule) is not part of the deployment's roster.
      if (boundOf(e)) continue
      if (cronScope(e.id, e.scheduleOpts) === 'process') proc.push(e.id)
      else app.push(e.id)
    }
    const live = (s: Set<string>) => [...s].filter((id) => this.entries.has(id))
    return {
      app,
      process: proc,
      leftOut: [...this.sharedLeftOut],
      unscoped: live(this.sharedUnscoped)
    }
  }

  /** Hub phase 5 — whether `id` runs once per app ('app') or once per process ('process'). */
  jobScope(id: string): CronScope {
    const e = this.entryOf(id)
    // A bound entry is its one app's own job.
    if (e && boundOf(e)) return 'app'
    return cronScope(id, e?.scheduleOpts)
  }

  /** Hub phase 5 — the app a run of `id` belongs to right now: the current tenant on a shared
   *  deployment for an app-scoped job, else none (plain keys, exactly as before). */
  private appKeyNow(id: string): string | undefined {
    if (!perAppJobs()) return undefined
    if (cronScope(id, this.entries.get(id)?.scheduleOpts) !== 'app') return undefined
    return getTenantId()
  }

  unschedule(id: string): void {
    const key = this.resolveId(id)
    if (key !== null) this.drop(key)
  }

  /** Stop and forget the entry stored under `key`. */
  private drop(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.job.stop()
    this.entries.delete(key)
  }

  /**
   * Hub shared deployment — stop and drop every entry bound to `tenantId` (the app left the
   * deployment). Any in-process pause, override, zone or chain kept for those keys is cleared
   * too, as is any chain that ran after one of them. Returns how many entries it dropped.
   * Unbound jobs are untouched.
   */
  unscheduleTenant(tenantId: string): number {
    let n = 0
    for (const [key, e] of this.entries) {
      if (e.tenant !== tenantId) continue
      this.forgetKey(key)
      n++
    }
    return n
  }

  /** Stop and drop the entry under `key` with any in-process pause, override, zone or chain kept
   *  for it, and any chain that ran after it. */
  private forgetKey(key: string): void {
    this.entries.get(key)?.job.stop()
    this.entries.delete(key)
    this.pausedIds.delete(key)
    this.overrides.delete(key)
    this.tzOverrides.delete(key)
    this.chains.delete(key)
    for (const [child, parent] of this.chains) if (parent === key) this.chains.delete(child)
  }

  unscheduleByExtension(extensionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.extensionId === extensionId) {
        entry.job.stop()
        this.entries.delete(id)
      }
    }
  }

  setExtensionEnabled(extensionId: string, enabled: boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.extensionId !== extensionId) continue
      if (enabled) {
        entry.job.resume()
      } else {
        entry.job.pause()
      }
    }
  }

  /**
   * The registered jobs. Hub shared deployment, inside an app: the unbound jobs plus that app's
   * bound entries, each under the id it was scheduled with (what routes, row-schedule reconcile
   * and the Background Jobs page work with); an unbound job of the same id is shadowed by the
   * app's own. Outside any app: every entry under its full key. Self-hosted and cloud: as before.
   */
  list(): CronEntry[] {
    const app = perAppJobs() ? getTenantId() || '' : ''
    const mine = new Set<string>()
    if (app)
      for (const e of this.entries.values()) if (e.tenant === app && e.baseId) mine.add(e.baseId)
    const out: CronEntry[] = []
    for (const [key, e] of this.entries) {
      if (app && (e.tenant ? e.tenant !== app : mine.has(key))) continue
      const {
        expression,
        defaultExpression,
        overridden,
        extensionId,
        job,
        heavy,
        idempotent,
        description,
        gate,
        timezone,
        timezone_source
      } = e
      out.push({
        id: app && e.baseId ? e.baseId : key,
        expression,
        defaultExpression,
        overridden,
        extensionId,
        nextRun: job.nextRun() ?? null,
        heavy,
        idempotent,
        description,
        gate,
        paused: this.pausedIds.has(key),
        // list() rebuilds entries — every annotate()/option field must be
        // copied here or the registry silently drops it (the first cron bug).
        supports_dry_run: !!e.dryRun,
        after: this.chains.get(key) ?? null,
        quiet: e.scheduleOpts?.quiet === true,
        timezone,
        timezone_source,
        ...(e.tenant && e.baseId ? { tenant: e.tenant, baseId: e.baseId } : {})
      })
    }
    return out
  }

  stopAll(): void {
    for (const entry of this.entries.values()) {
      entry.job.stop()
    }
    this.entries.clear()
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    cron: CronManager
  }
}

export const cronPlugin = fp(async (app: FastifyInstance) => {
  const manager = new CronManager()

  app.decorate('cron', manager)

  // #1080 — compete for the scheduler lease when Redis is attached (it is
  // registered before this plugin). Release it on close so the next replica
  // takes over at once instead of waiting out the expiry.
  const redis = (app as unknown as { redis?: Redis }).redis
  if (redis) manager.startLeaderElection(redis)

  app.addHook('onClose', async () => {
    await manager.leader.stop()
    manager.stopAll()
  })

  app.log.info(
    cronTicksEnabled()
      ? 'Cron manager ready — scheduled jobs tick on this instance'
      : 'Cron manager ready — scheduled ticks OFF on this instance (development default; CRON_TICKS=on to enable). Run-now still works.'
  )
})

/** A job's handler, attributed to its Traffic Map source and run on the
 *  background pool (#1321): every db call it makes, awaited or not, borrows
 *  from DB_POOL_BACKGROUND_MAX instead of the pool requests wait on. */
function runAsBackground(id: string, fn: CronFn, chainId?: string): Promise<void> {
  // Migration 516: the tick's activity rows are one burst, written by this scheduled job.
  return withActivityScope(
    {
      group_key: activityGroupKey('cron', chainId ?? null),
      actor: { kind: 'cron', id, name: id }
    },
    () =>
      withBackgroundWork('cron', id, () =>
        runInBackgroundPool(() => runAsTrafficSource(cronTrafficSource(id), fn))
      )
  )
}

/** The Traffic Map source a job's run is attributed to (#1105): its writes and partner calls. */
function cronTrafficSource(id: string): TrafficSource {
  return { id: `cron:${id}`, label: id, kind: 'cron' }
}
