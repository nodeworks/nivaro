// Hub deploy location (AWS): the build run (spec 5.3), modelled on Create app's creation run.
//
// Starting: a Hub administrator starts the plan they saw. Under the location-start lock the plan is
// made again from its input; a different hash (the AMI moved, a zone or subnet changed) is refused
// STALE_PLAN and nothing is written. The row is written `planned` with a fresh one-time enrol code
// (32 random bytes) and a fresh agent token, both sealed in `made` — made ONCE per build: a resume
// reuses them, because the boot script carries the code's hash and is create-only. The picked
// Route 53 zone and an existing VPC / subnets go in `made.adopted` (a removal leaves them alone).
//
// One leg walks the build (steps.ts) from its first unfinished step. It holds the build's lock
// (nvr:hub:location:<id>; create/store.ts keyed lock), renews it and the row's heartbeat_at every
// minute, and claims the row `running` only from a resumable status or from a `running` row whose
// heartbeat is stale — a leg alive elsewhere is never taken over. Boot recovery marks a `running`
// row no leg vouches for `interrupted`; Retry (resumeLocationBuild) walks it again from there.
//
// A failure keeps everything made (`made`) for Retry or Remove; error_code is the step's code and
// error_text its message, scrubbed of the build's secrets and clipped to the column's 500.
//
// Azure locations (Hub program 2, idea #11) run here too: the plan's `provider: 'azure'` picks the
// Azure reads (the VM's boot diagnostics log), an Azure PostgreSQL admin password (Azure's rules:
// three kinds of character) and, when the person gave no SSH key, a throwaway RSA public key the
// VM needs (the private half is never kept).

import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { db } from '../../../db/index.js'
import { runInBackgroundPool } from '../../../db/pool-context.js'
import { getApp } from '../../io-holder.js'
import { CREATE_LOCK_RENEW_MS, defaultKeyedLock, type KeyedLock } from '../create/store.js'
import { scrubDbErrorFull } from '../db/connection.js'
import { agentHealth } from '../docker/agent-client.js'
import { agentEnrol, agentEnrolHealth } from '../docker/agent-pinned.js'
import { HEARTBEAT_FRESH_MS, withoutFreshHeartbeat } from '../promote-heal.js'
import {
  awsCtxForConnection,
  certificateStatus,
  consoleTail,
  instanceFingerprint
} from '../providers/aws/reads.js'
import type { HubActor } from '../providers/engine/contract.js'
import { runCarriedChange } from '../providers/hooks/carried.js'
import { openSecret, sealSecret } from '../secrets.js'
import {
  isAzureDb,
  isRdsDb,
  keyTakenMessage,
  type LocationPlan,
  type LocationPlanDeps,
  LocationPlanError,
  planLocation
} from './plan.js'
import { defaultLocationPlanDeps } from './plan-deps.js'
import { LOCATION_STEPS, type LocationStepContext, LocationStepError } from './steps.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  LOCATION_START_LOCK_KEY,
  locationLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type {
  LocationBuildRow,
  LocationMade,
  LocationStatus,
  LocationStepKey,
  LocationStepState
} from './types.js'

/** A refusal with its HTTP status. */
export class LocationRunError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409
  ) {
    super(message)
    this.name = 'LocationRunError'
  }
}

export interface LocationDeps {
  carried: typeof runCarriedChange
  reads: {
    /**
     * The agent's fingerprint from the instance console; null while it has printed none. Azure:
     * `instanceId` is the VM's ARM id and the log is its boot diagnostics serial log.
     */
    fingerprint(
      connectionId: number,
      region: string,
      instanceId: string,
      provider?: 'aws' | 'azure'
    ): Promise<string | null>
    /** The console's last lines, scrubbed and clipped. */
    consoleTail(
      connectionId: number,
      region: string,
      instanceId: string,
      provider?: 'aws' | 'azure'
    ): Promise<string>
    /** An ACM certificate's status as DescribeCertificate answers it (ISSUED, PENDING_VALIDATION…). */
    certificateStatus(connectionId: number, region: string, arn: string): Promise<string | null>
  }
  agent: {
    enrolHealth: typeof agentEnrolHealth
    enrol: typeof agentEnrol
    health: typeof agentHealth
  }
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** How long `wait` waits for the agent (default 15 minutes). */
  waitDeadlineMs: number
  /** How long `edge` waits for ACM to issue the certificate (default 30 minutes). */
  certDeadlineMs: number
  /** The plan's reads, for the re-plan at start and the zone at register (default: the Hub's). */
  plan: LocationPlanDeps
  /** The build's lock and the start lock (default: Redis, else in-process). */
  lock: KeyedLock
  startLock: KeyedLock
  /** How often a leg renews its lock and heartbeat. */
  renewMs: number
}

const WAIT_DEADLINE_MS = 15 * 60_000
// ACM's DNS validation is usually done in minutes; it may take up to about half an hour.
const CERT_DEADLINE_MS = 30 * 60_000
const START_LOCK_POLL_MS = 250
const START_LOCK_TRIES = 120
const ERROR_TEXT_MAX = 500
const NOTE_MAX = 4500

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })

function resolve(actor: HubActor, d: Partial<LocationDeps> = {}): LocationDeps {
  return {
    carried: d.carried ?? runCarriedChange,
    reads: d.reads ?? {
      async fingerprint(connectionId, region, instanceId, provider) {
        if (provider === 'azure') {
          const az = await import('../providers/azure/reads.js')
          return az.vmFingerprint(await az.azureCtxForConnection(connectionId), instanceId)
        }
        const { ctx } = await awsCtxForConnection(connectionId)
        return instanceFingerprint(ctx, region, instanceId)
      },
      async consoleTail(connectionId, region, instanceId, provider) {
        if (provider === 'azure') {
          const az = await import('../providers/azure/reads.js')
          return az.vmConsoleTail(await az.azureCtxForConnection(connectionId), instanceId)
        }
        const { ctx } = await awsCtxForConnection(connectionId)
        return consoleTail(ctx, region, instanceId)
      },
      async certificateStatus(connectionId, region, arn) {
        const { ctx } = await awsCtxForConnection(connectionId)
        return certificateStatus(ctx, region, arn)
      }
    },
    agent: d.agent ?? { enrolHealth: agentEnrolHealth, enrol: agentEnrol, health: agentHealth },
    sleep: d.sleep ?? defaultSleep,
    now: d.now ?? Date.now,
    waitDeadlineMs: d.waitDeadlineMs ?? WAIT_DEADLINE_MS,
    certDeadlineMs: d.certDeadlineMs ?? CERT_DEADLINE_MS,
    plan: d.plan ?? defaultLocationPlanDeps(actor),
    lock: d.lock ?? defaultKeyedLock(),
    startLock: d.startLock ?? defaultKeyedLock(),
    renewMs: d.renewMs ?? CREATE_LOCK_RENEW_MS
  }
}

/** Every plain secret of the build (and its base64 form), for scrubbing stored text. */
function secretsOf(made: LocationMade): string[] {
  const out: string[] = []
  for (const sealed of [made.enrol_code_sealed, made.token_sealed, made.db_password_sealed]) {
    try {
      const plain = openSecret(sealed ?? null)
      if (plain) out.push(plain, Buffer.from(plain).toString('base64'))
    } catch {
      // unreadable: nothing of it can reach a text either
    }
  }
  return out
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text)
const scrub = (text: unknown, secrets: string[], max: number) =>
  clip(scrubDbErrorFull(text, secrets), max)

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'STEP_FAILED'
}

// ── start ────────────────────────────────────────────────────────────────────

async function withStartLock<T>(r: LocationDeps, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    const token = await r.startLock.take(LOCATION_START_LOCK_KEY)
    if (token) {
      try {
        return await fn()
      } finally {
        await r.startLock.release(LOCATION_START_LOCK_KEY, token)
      }
    }
    if (i >= START_LOCK_TRIES)
      throw new LocationRunError(
        'LOCATION_STARTING',
        'Another deploy location is being started right now — try again in a moment.'
      )
    await r.sleep(START_LOCK_POLL_MS)
    await new Promise<void>((done) => setImmediate(done))
  }
}

const token32 = () => randomBytes(32).toString('base64url')

/**
 * An Azure PostgreSQL admin password: Azure wants 8–128 characters of at least three kinds
 * (upper, lower, digits, others); base64url gives all four, and the tail makes sure.
 */
const azureDbPassword = () => `${randomBytes(18).toString('base64url')}aA1`

/** "ssh-rsa AAAA…": an OpenSSH public key from an RSA key's JWK (n, e). */
export function opensshRsaPublicKey(jwk: { n?: string; e?: string }, comment: string): string {
  const mpint = (b64u: string) => {
    let b = Buffer.from(b64u, 'base64url')
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
  }
  const text = (t: string) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(t.length)
    return Buffer.concat([len, Buffer.from(t)])
  }
  const blob = Buffer.concat([text('ssh-rsa'), mpint(jwk.e ?? ''), mpint(jwk.n ?? '')])
  return `ssh-rsa ${blob.toString('base64')} ${comment}`
}

/**
 * The throwaway SSH key an Azure VM needs when the person gave none (Azure refuses a Linux VM
 * with password sign-in off and no key): the public half only; the private half is dropped here
 * and nobody can sign in with it. Port 22 is never opened anyway.
 */
function throwawaySshKey(): string {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  return opensshRsaPublicKey(
    publicKey.export({ format: 'jwk' }) as { n?: string; e?: string },
    'nivaro-hub-throwaway'
  )
}

/**
 * Starts the build of `plan` as the person saw it (`planHash`): admin only; re-planned under the
 * start lock (STALE_PLAN on any difference); the row written with a fresh sealed enrol code and
 * agent token; the leg started in the background. Answers the build id.
 */
export async function startLocationBuild(
  plan: LocationPlan,
  planHash: string,
  actor: HubActor,
  deps?: Partial<LocationDeps>
): Promise<number> {
  // Every location opens ports to the world (plan.exposure is never empty): only a Hub
  // administrator's own start may make it, whatever the engine's per-op risk flags say.
  if (!actor?.isAdmin)
    throw new LocationRunError(
      'ADMIN_ONLY',
      'Only a Hub administrator can build a deploy location.',
      403
    )
  const r = resolve(actor, deps)
  const id = await withStartLock(r, async () => {
    let fresh: LocationPlan
    try {
      fresh = await planLocation(plan.input, r.plan)
    } catch (e) {
      if (e instanceof LocationPlanError)
        throw new LocationRunError(e.code, e.message, e.code === 'KEY_TAKEN' ? 409 : 400)
      throw e
    }
    // A plan that was priced but cannot be built yet (unreleased images): nothing is made.
    const blocker = fresh.blockers?.[0]
    if (blocker) throw new LocationRunError(blocker.code, blocker.message, 409)
    if (fresh.plan_hash !== planHash || plan.plan_hash !== planHash)
      throw new LocationRunError(
        'STALE_PLAN',
        'The plan changed since it was shown (a newer machine image, the zone or the network). Look at the new plan and start it again.'
      )
    const input = fresh.input
    const adopted = [
      input.zone_resource_id,
      ...(input.network.vpc_id != null ? [input.network.vpc_id] : []),
      ...(input.network.subnet_ids ?? [])
    ]
    const made: LocationMade = {
      resources: {},
      adopted: [...new Set(adopted)],
      change_ids: {},
      change_roles: {},
      enrol_code_sealed: sealSecret(token32()),
      token_sealed: sealSecret(token32()),
      // RDS takes 8–41 printable characters; hex has none it refuses.
      ...(isRdsDb(input.shared_database)
        ? { db_password_sealed: sealSecret(randomBytes(16).toString('hex')) }
        : {}),
      ...(isAzureDb(input.shared_database)
        ? { db_password_sealed: sealSecret(azureDbPassword()) }
        : {}),
      ...(input.provider === 'azure' && !input.ssh_public_key
        ? { ssh_public_key: throwawaySshKey() }
        : {})
    }
    try {
      return await insertLocationBuild({
        key: input.key,
        connection_id: input.connection_id,
        kind: 'build',
        driver_id: null,
        status: 'planned',
        plan: fresh,
        plan_hash: fresh.plan_hash,
        made,
        steps: fresh.steps.map((s) => ({ key: s.key, status: 'pending', at: null, note: null })),
        created_by: actor.id
      })
    } catch (e) {
      const taken = await r.plan.keyTaken(input.key).catch(() => false as const)
      if (taken) throw new LocationRunError('KEY_TAKEN', keyTakenMessage(input.key, taken))
      throw e
    }
  })
  launchLeg(id, actor, r, ['planned'])
  return id
}

// ── the leg ──────────────────────────────────────────────────────────────────

/** Builds a leg in this process walks now. */
const live = new Set<number>()
/** Every leg this process started, by build id (tests and shutdown wait on it). */
const launched = new Map<number, Promise<unknown>>()

/** Resolves when every leg this process started for the build has ended. */
export async function awaitLocationBuild(id: number): Promise<void> {
  for (;;) {
    const p = launched.get(id)
    if (!p) return
    await p
    if (launched.get(id) === p) return
  }
}

function launchLeg(
  id: number,
  actor: HubActor,
  r: LocationDeps,
  from: readonly LocationStatus[]
): void {
  const p = runInBackgroundPool(() => runLeg(id, actor, r, from)).catch((err) =>
    getApp()?.log?.error?.(
      { id, err: (err as Error | null)?.name ?? 'Error' },
      'hub location build bookkeeping failed'
    )
  )
  const prev = launched.get(id)
  const chained = prev ? Promise.all([prev, p]) : p
  launched.set(id, chained)
  void chained.finally(() => {
    if (launched.get(id) === chained) launched.delete(id)
  })
}

/** Moves the row to `running` for this leg (from `from`, or a running row nobody vouches for). */
async function claim(id: number, from: readonly LocationStatus[], now: number): Promise<number> {
  return Number(
    await db(LOCATION_BUILDS)
      .where({ id })
      .where((w) =>
        w
          .whereIn('status', from as LocationStatus[])
          .orWhere((x) => withoutFreshHeartbeat(x.where({ status: 'running' }), now))
      )
      .update({
        status: 'running',
        error_code: null,
        error_text: null,
        heartbeat_at: new Date(now),
        updated_at: new Date(now)
      })
  )
}

async function runLeg(
  id: number,
  actor: HubActor,
  r: LocationDeps,
  from: readonly LocationStatus[]
): Promise<LocationStatus | 'busy'> {
  const key = locationLockKey(id)
  const token = await r.lock.take(key)
  if (!token) return 'busy'
  const ac = new AbortController()
  let claimed = 0
  const heartbeat = () =>
    claimed
      ? db(LOCATION_BUILDS)
          .where({ id, status: 'running' })
          .update({ heartbeat_at: new Date() })
          .catch(() => undefined)
      : Promise.resolve()
  const renew = setInterval(() => {
    void r.lock
      .renew(key, token)
      .then((held) => {
        if (!held) ac.abort()
      })
      .catch(() => undefined)
    void heartbeat()
  }, r.renewMs)
  renew.unref?.()
  try {
    // A row still `running` here may belong to a leg that lost its lock and runs on: only one
    // whose heartbeat is stale is taken over.
    claimed = await claim(id, from, Date.now())
    if (!claimed) return 'busy'
    live.add(id)
    return await walk(id, actor, r, ac.signal)
  } finally {
    clearInterval(renew)
    live.delete(id)
    if (claimed)
      await db(LOCATION_BUILDS)
        .where({ id })
        .update({ heartbeat_at: null })
        .catch(() => undefined)
    await r.lock.release(key, token)
  }
}

async function walk(
  id: number,
  actor: HubActor,
  r: LocationDeps,
  signal: AbortSignal
): Promise<LocationStatus> {
  const row = (await readLocationBuild(id)) as LocationBuildRow
  const plan = row.plan as LocationPlan
  const made: LocationMade = { ...row.made, change_roles: { ...(row.made.change_roles ?? {}) } }
  const secrets = secretsOf(made)
  const order = plan.steps.map((s) => s.key)
  const steps: LocationStepState[] = order.map(
    (key) =>
      row.steps.find((s) => s.key === key) ?? { key, status: 'pending', at: null, note: null }
  )
  const persist = () => patchLocationBuild(id, { steps, made })
  const ctx: LocationStepContext = {
    buildId: id,
    plan,
    made,
    saveMade: () => patchLocationBuild(id, { made }),
    actor,
    deps: r,
    signal
  }
  const finish = async (status: LocationStatus, code: string | null, text: string | null) =>
    Number(
      await db(LOCATION_BUILDS)
        .where({ id, status: 'running' })
        .update({
          status,
          steps: JSON.stringify(steps),
          made: JSON.stringify(made),
          error_code: code,
          error_text: text == null ? null : scrub(text, secrets, ERROR_TEXT_MAX),
          updated_at: new Date()
        })
    )

  let current: LocationStepState | null = null
  try {
    for (const key of order as LocationStepKey[]) {
      const state = steps.find((s) => s.key === key) as LocationStepState
      if (state.status === 'done' || state.status === 'skipped') continue
      if (signal.aborted) throw new LocationStepError('INTERRUPTED', 'The build lock was lost.')
      current = state
      Object.assign(state, { status: 'running', at: new Date(r.now()).toISOString(), note: null })
      await persist()
      const note = await LOCATION_STEPS[key](ctx)
      Object.assign(state, {
        status: 'done',
        at: new Date(r.now()).toISOString(),
        note: scrub(note, secrets, NOTE_MAX)
      })
      await persist()
      current = null
    }
    await finish('ready', null, null)
    return 'ready'
  } catch (err) {
    const lost = signal.aborted
    const code = lost ? 'INTERRUPTED' : errorCode(err)
    const message = lost
      ? 'The build lock was lost during this step; retry.'
      : err instanceof Error
        ? err.message
        : String(err)
    const note = err instanceof LocationStepError && err.note ? err.note : `${code}: ${message}`
    if (current)
      Object.assign(current, {
        status: 'failed',
        at: new Date(r.now()).toISOString(),
        note: scrub(note, secrets, NOTE_MAX)
      })
    const status: LocationStatus = lost || code === 'INTERRUPTED' ? 'interrupted' : 'failed'
    await finish(status, code, message).catch(() => undefined)
    return status
  }
}

// ── resume, recover ──────────────────────────────────────────────────────────

/** A `running` build a live leg still vouches for (heartbeat within HEARTBEAT_FRESH_MS). */
export function locationHeartbeatFresh(row: LocationBuildRow, now = Date.now()): boolean {
  if (row.status !== 'running' || !row.heartbeat_at) return false
  const at = row.heartbeat_at.getTime()
  return Number.isFinite(at) && at >= now - HEARTBEAT_FRESH_MS
}

/** Marks a `running` row no leg vouches for `interrupted` (its running step failed). */
async function interrupt(row: LocationBuildRow, note: string, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString()
  const steps = row.steps.map((s) =>
    s.status === 'running' ? { ...s, status: 'failed' as const, at, note } : s
  )
  const step = row.steps.find((s) => s.status === 'running')?.key
  const n = await withoutFreshHeartbeat(
    db(LOCATION_BUILDS).where({ id: row.id, status: 'running' }),
    now
  ).update({
    status: 'interrupted',
    steps: JSON.stringify(steps),
    error_code: 'INTERRUPTED',
    error_text: clip(`${note}${step ? ` (${step})` : ''}`, ERROR_TEXT_MAX),
    heartbeat_at: null,
    updated_at: new Date(now)
  })
  return Number(n) > 0
}

/** Every `running` build no leg vouches for becomes `interrupted`. Answers how many. */
export async function recoverInterruptedLocationBuilds(): Promise<number> {
  const rows = (await db(LOCATION_BUILDS).where({ status: 'running' }).select('id')) as Array<{
    id: number
  }>
  let n = 0
  for (const { id } of rows) {
    if (live.has(Number(id))) continue
    const row = await readLocationBuild(Number(id))
    if (row?.status === 'running' && (await interrupt(row, 'The Hub restarted during this step')))
      n++
  }
  return n
}

/** When boot recovery runs again: once a heartbeat fresh at boot has had time to go stale. */
const BOOT_RECOVERY_AGAIN_MS = HEARTBEAT_FRESH_MS + 30_000

/**
 * Boot: recovery now, and once more BOOT_RECOVERY_AGAIN_MS later (a process killed just before
 * this boot may still have a fresh heartbeat now). Answers a cancel for the second pass.
 */
export function recoverLocationBuildsAtBoot(
  o: { later?: (fn: () => void, ms: number) => () => void; onError?: (err: unknown) => void } = {}
): () => void {
  const pass = () => recoverInterruptedLocationBuilds().catch((err) => o.onError?.(err))
  void pass()
  const later =
    o.later ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return () => clearTimeout(t)
    })
  return later(() => void pass(), BOOT_RECOVERY_AGAIN_MS)
}

/**
 * Retry: a failed, interrupted (or never started) build walks again from its first unfinished
 * step, with what it already made and the same enrol code and token. Admin only.
 */
export async function resumeLocationBuild(
  id: number,
  actor: HubActor,
  deps?: Partial<LocationDeps>
): Promise<void> {
  if (!actor?.isAdmin)
    throw new LocationRunError(
      'ADMIN_ONLY',
      'Only a Hub administrator can retry a deploy location build.',
      403
    )
  let row = await readLocationBuild(id)
  if (!row) throw new LocationRunError('NOT_FOUND', 'No such deploy location build.', 404)
  if (row.kind !== 'build')
    throw new LocationRunError('NOT_RESUMABLE', 'Only a build is retried here.')
  if (row.status === 'running' && !live.has(id) && !locationHeartbeatFresh(row)) {
    await interrupt(row, 'The runner stopped during this step')
    row = (await readLocationBuild(id)) as LocationBuildRow
  }
  const from: LocationStatus[] = ['planned', 'failed', 'interrupted']
  if (!from.includes(row.status))
    throw new LocationRunError(
      'NOT_RESUMABLE',
      `The build is ${row.status}: only a failed or interrupted one is retried.`
    )
  launchLeg(id, actor, resolve(actor, deps), from)
}

/** The run deps with every default filled (machine-replace.ts reuses the wait / pin / enrol steps). */
export { resolve as resolveLocationDeps }
