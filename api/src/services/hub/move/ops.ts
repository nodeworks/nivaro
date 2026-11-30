import { db } from '../../../db/index.js'
import { keyFingerprint } from '../../app-key-fingerprint.js'
import { type HubApp, readApp } from '../apps.js'
import { componentTargetBranch, listComponents } from '../components.js'
import { connectionUrl } from '../db/connection.js'
import { openDatabaseConnection } from '../db/databases.js'
import {
  AgentError,
  agentApply,
  agentHealth,
  agentLeftovers,
  agentRemove,
  agentStack,
  describeAgentError
} from '../docker/agent-client.js'
import type { StackLeftovers, StackSpec } from '../docker/agent-types.js'
import { agentOrigin } from '../docker/driver-config.js'
import { type DockerOpsDeps, prepareStackSpec } from '../docker/run-step.js'
import { databaseRecordId } from '../docker/stack-env.js'
import { strictPinMap } from '../docker/stack-gather.js'
import { deployedStack } from '../docker/stack-guards.js'
import { readStackSettings, saveStackSettings } from '../docker/stack-settings.js'
import {
  type DockerDriverRow,
  getDriver,
  getPlacement,
  type HubPlacementRow,
  repositoryIdentity,
  STACK_NAME_RE
} from '../drivers.js'
import type {
  playJob as gitlabPlayJob,
  runDeployJob as gitlabRunDeployJob
} from '../gitlab-write.js'
import { sourceSubjectRe } from '../promote-gather.js'
import { driverGitCtx } from '../promote-heal.js'
import {
  type BranchHold,
  type BranchLock,
  defaultBranchLock,
  holdBranches,
  PromotionError
} from '../promote-lock.js'
import { deployComponentAt } from '../promote-run.js'
import type { PromotionStep } from '../promote-types.js'
import { hubImage, imageDigest, pinText } from '../registry.js'
import { HubSecretError, openSecret, sealSecret } from '../secrets.js'
import {
  type DeploymentClient,
  DeploymentLinkError,
  deploymentClient,
  type PullRequest,
  type PullStatus
} from '../shared/deployment-client.js'
import { replicasHolding } from '../shared/sightings.js'
import {
  getShared,
  linkUrlOrigin,
  openAppKey,
  type SharedDeployment,
  tenantIdFor
} from '../shared/store.js'
import { tenantsBody } from '../shared/tenants.js'
import type { MoveAddresses } from './addresses.js'
import {
  DATABASE_COPY_TIMEOUT_MS,
  DATABASE_SUM_TIMEOUT_MS,
  type DatabaseCopied,
  type DatabaseJobStatus,
  type HubLinkClient,
  HubLinkError,
  hubLinkClient,
  hubLinkOrigin,
  type MaintenanceAnswer,
  parseDatabaseCopied,
  parseDatabaseSum
} from './link-client.js'
import type { MovePlan, RouteAction } from './plan-port.js'
import { type HubMoveRow, MOVES, mergeSteps, readMove } from './rows.js'
import { sharedStackRouter as defaultSharedStackRouter } from './shared-route.js'
import { runsStorageCopy } from './storage-floor.js'

/**
 * Nivaro Hub phase 6, Task 16: every side effect of a move, behind one injectable interface. The
 * runner (run.ts) and the rollback (rollback.ts) call only these; tests pass a fake.
 *
 * A move has two sides, each one of (Task 15 PlacementSide):
 *   shared  a shared deployment, reached over its deployment link (deployment-client.ts) with the
 *           app's tenant id (tenantIdFor); listed in its tenants by the Hub (tenants.ts);
 *   docker  a dedicated stack through the Hub agent (Docker driver), its app reached over its hub
 *           link (link-client.ts) with the environment's hub token;
 *   gitlab  a dedicated app deployed by its GitLab pipeline (Decision 9: pin + deploy job,
 *           promote-run.ts deployComponentAt), reached over its hub link.
 * Phase 6 kinds have a shared side: to_shared (dedicated → shared), to_dedicated
 * (shared → dedicated), between_shared (shared → shared). Hub placement (idea 48) adds
 * between_stacks (a Docker stack → another Docker stack, usually on another host): its source is
 * driven as to_shared's dedicated source, its target as to_dedicated's Docker target.
 *
 * Addresses (fix round 1, P6-19 C-2 / P6-18 #1): a dedicated side is reached only on the
 * address addresses.ts resolved and probed at start (steps.addresses): the source on one that
 * does not depend on the public name (or, automatic Docker traefik only, the public name while it
 * still holds it), the target on its per-move name / published port / GitLab check address. The
 * public name reaches the target only at release, after verify proved it serves the target.
 *
 * Secrets: the hub token, deployment token (inside deploymentClient), transfer tickets, the app
 * key and stack secrets are opened inside one call and never logged, stored or put in an error.
 * Every refusal is a MoveStepError (code + plain sentence) or a known safe error type.
 */

const ENVS = 'nivaro_hub_environments'
const DEPLOYS = 'nivaro_hub_deploys'

/** Strict maintenance reaches every replica of a dedicated source within 15 s (R14). */
export const MAINTENANCE_SPREAD_MS = 16_000
/** Every live replica of a shared deployment holds the new list (M10: 3 min). */
export const REPLICAS_WAIT_MS = 3 * 60_000
export const TARGET_READY_MS = 10 * 60_000
export const STACK_CONVERGE_MS = 30 * 60_000
/** A pull whose status cannot be read this long fails the step (the pull's own stall is 10 min). */
export const PULL_STATUS_GIVE_UP_MS = 10 * 60_000
const POLL_MS = 5_000
const STACK_POLL_MS = 10_000
/** P6-45: how long a stopped old Docker stack may take to show nothing running. */
export const SOURCE_STOP_MS = 5 * 60_000
/** P6-27: how long the per-move name may keep answering after the stack dropped it. */
const TEMP_HOST_GONE_MS = 2 * 60_000
const REFRESH_AGAIN_MS = 30_000

/** A step's refusal: a code and a plain sentence (never a value). */
export class MoveStepError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MoveStepError'
    this.code = code
  }
}

export interface MoveOps {
  sourceMaintenance(on: boolean): Promise<void>
  targetMaintenance(on: boolean): Promise<void>
  sourceBusy(): Promise<{ imports: number; exports: number; renders: number }>
  /** Mints the ticket on the source, starts + polls the pull on the target, revokes the ticket. */
  pullFiles(mode: 'full' | 'delta'): Promise<PullStatus>
  /** Hub DB: the move's placed_at (B2) + a list refresh on a shared target. */
  placeOnTarget(): Promise<void>
  unplace(): Promise<void>
  /** refresh() + replicasHolding, ≤ 3 min (M10); no replica seen = keep waiting, never done. */
  waitReplicas(sharedId: number): Promise<void>
  /** Preflight B9: a dedicated target is never left retired from an earlier move away. */
  targetUnretire(): Promise<void>
  /** Schema ok + preflight ok + key fingerprint, ≤ 10 min. */
  targetReady(): Promise<void>
  /**
   * R2-M-7: `stopRequested` is the run's cancel check; a GitLab deploy polls it at every wait
   * and before playing a manual job (a stopped deploy throws ABORTED).
   */
  deployTarget(opts?: { stopRequested?: () => Promise<boolean> }): Promise<void>
  /**
   * P6-26 Rule 1 (dedicated target only): hub-link maintenance on over the target's own address
   * (never the public name), read back; a GitLab target that will not take it is retired, read
   * back. Throws TARGET_NOT_FROZEN when neither is proven.
   */
  freezeTarget(): Promise<void>
  /** Docker: stack removed (volumes kept). GitLab: retired, read back. Shared: nothing. */
  removeTarget(): Promise<void>
  /** R2-M-8: `deadline` (epoch ms) bounds the apply's converge wait (the route step's budget). */
  route(a: RouteAction, opts?: { deadline?: number }): Promise<void>
  unroute(a: RouteAction): Promise<void>
  verifyName(expect: { version: string; shared: string | null }): Promise<boolean>
  retireSource(): Promise<void>
  /**
   * P6-45 "Finish and stop the old home": STOPS the old home, proven, without deleting it (its
   * data and the Hub's settings stay; it comes back only by a move back). Shared: the caller has dropped the app from the
   * deployment's list (step column); every replica must hold that list. Docker: the agent removes
   * the old stack's services (volumes kept; the Hub's stack settings rows are untouched) and the
   * agent's status must show nothing running. Any other kind: CANNOT_STOP_OLD_HOME. Throws
   * OLD_HOME_NOT_STOPPED when the stop cannot be proven.
   */
  stopSource(): Promise<void>
  /**
   * E2E B4 (P6-38): after release, the target reports the app's own key fingerprint (the shared
   * deployment's app status, or the dedicated target's readiness report). Throws APP_KEY_UNKNOWN /
   * APP_KEY_MISMATCH otherwise; the source is not retired then.
   */
  verifyTargetKey(): Promise<void>
  /**
   * The key fingerprint the new home reports for this app (the shared deployment's app status,
   * or the dedicated target's readiness report); null = it reports none. Throws when it cannot
   * be asked. The one reader verifyTargetKey and the App key PUT at retire_source share.
   */
  targetKeyFp(): Promise<string | null>
  /**
   * P6-27: once rollback is no longer possible, a Docker target stack is applied again with only
   * the environment's own names and without its boot maintenance (HUB_BOOT_MAINTENANCE), and the
   * per-move name is proven gone (the agent converged on a spec without it, and the name no
   * longer serves the app). A Docker target with no per-move name (a publish edge) is applied
   * again without the boot maintenance only (review 2 L5). Answers the name removed, or null when
   * the target never had one.
   */
  dropTempHost(): Promise<string | null>
  /** T10 carry: revokes any transfer ticket this move still holds (move end, rollback). */
  revokeTickets(): Promise<void>
  /**
   * R2: `engine|server|port|database` as that side reaches the app's database; null = cannot
   * tell. The run records the source's (hashed) at `check` and compares the target's at
   * `target_ready`: a target on another database never serves the app's name.
   */
  databaseIdentity(side: 'source' | 'target'): Promise<string | null>
  /**
   * Hub gap sqlite: copy the SQLite database file from the frozen source to the target (ticketed,
   * streamed, checksum-checked, read-only check at the target). A shared target puts it in place;
   * a Docker target stages it, restarts and installs it at boot (read back here).
   */
  copyDatabase?(): Promise<{ sha256: string; bytes: number; migrations: number }>
  /** Hub gap sqlite: the source database's checksum now (the check before release). */
  sourceDatabaseSum?(): Promise<string>
}

type DbClientKeys = 'pullDatabase' | 'databaseSum' | 'databaseJob' | 'discardDatabase'

/** Hub gap sqlite: a deployment client that can copy a database (every real one can). */
function dbClient<
  T extends {
    pullDatabase?: unknown
    databaseSum?: unknown
    databaseJob?: unknown
    discardDatabase?: unknown
  }
>(c: T): T & Required<Pick<T, DbClientKeys>> {
  if (!c.pullDatabase || !c.databaseSum || !c.databaseJob || !c.discardDatabase)
    throw new MoveStepError('SQLITE_MOVE', 'This deployment link cannot copy a database.')
  return c as T & Required<Pick<T, DbClientKeys>>
}

type DbLinkKeys = 'pullDatabase' | 'databaseAdopted' | 'databaseSum' | 'databaseJob'

/** Hub gap sqlite: a hub link client that can copy a database (every real one can). */
function dbLink(c: HubLinkClient): HubLinkClient & Required<Pick<HubLinkClient, DbLinkKeys>> {
  if (!c.pullDatabase || !c.databaseAdopted || !c.databaseSum || !c.databaseJob)
    throw new MoveStepError('SQLITE_MOVE', 'This hub link cannot copy a database.')
  return c as HubLinkClient & Required<Pick<HubLinkClient, DbLinkKeys>>
}

/** How often the Hub reads a database job. */
const DATABASE_JOB_POLL_MS = 5_000

/**
 * Hub gap sqlite (review 4, N2/N3): follow a database job a link started until it ends, within
 * `limitMs` (longer than the target's own deadline). A failed job throws its own code; reads that
 * fail are tried again until that limit. `unknown` = the link no longer knows the job
 * (it restarted): answer `onUnknown()`'s value, or throw UNKNOWN_JOB without it. The run's own
 * heartbeat keeps the move alive meanwhile.
 */
export async function followDatabaseJob<T>(
  started: DatabaseJobStatus,
  read: (id: string) => Promise<DatabaseJobStatus | null>,
  parse: (result: unknown) => T | null,
  o: {
    sleep: (ms: number) => Promise<void>
    now: () => number
    limitMs: number
    what: string
    pollMs?: number
    onUnknown?: () => Promise<T | null>
  }
): Promise<T> {
  const by = o.now() + o.limitMs
  let job: DatabaseJobStatus | null = started
  for (;;) {
    if (job?.state === 'done') {
      const r = parse(job.result)
      if (r === null)
        throw new MoveStepError('LINK_BAD_ANSWER', `${o.what}: the answer could not be read.`)
      return r
    }
    if (job?.state === 'failed') {
      const code = job.code ?? 'DATABASE_COPY_FAILED'
      throw new MoveStepError(code, `${o.what} (${code}${job.message ? `: ${job.message}` : ''}).`)
    }
    if (o.now() >= by)
      throw new MoveStepError(
        'DATABASE_JOB_TIMEOUT',
        `${o.what}: it did not end within ${Math.round(o.limitMs / 60_000)} minutes.`
      )
    await o.sleep(o.pollMs ?? DATABASE_JOB_POLL_MS)
    const id: string = job?.id ?? started.id
    try {
      const next = await read(id)
      if (next === null) {
        const alt = o.onUnknown ? await o.onUnknown() : null
        if (alt !== null) return alt
        if (!o.onUnknown)
          throw new MoveStepError('UNKNOWN_JOB', `${o.what}: the link no longer knows the job.`)
        // A restarting target: keep reading until it answers or the limit passes.
        job = { ...started, state: 'running' }
        continue
      }
      job = next
    } catch (err) {
      if (err instanceof MoveStepError) throw err
      // Review 5 L1: a read that failed (a proxy's 404 or 5xx, the link restarting) is tried
      // again until the follow's own limit.
      if (o.now() >= by) throw databaseStepError(err, `${o.what}: it could not be followed`)
    }
  }
}

/** Hub gap sqlite: a transfer refusal's own code (the target's reason), else the link's code. */
function databaseStepError(err: unknown, fallback: string): MoveStepError {
  if (err instanceof DeploymentLinkError && err.reason && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.reason))
    return new MoveStepError(err.reason, `${fallback} (${err.reason}).`)
  if (err instanceof HubLinkError && err.reason && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.reason))
    return new MoveStepError(err.reason, `${fallback} (${err.reason}).`)
  return asStepError(err, fallback)
}

/**
 * A move's name change on a `docker`-mode shared stack (an explicit name added or dropped),
 * through Task 5's renderer (shared-route.ts). Replaceable for tests.
 */
export type SharedStackRouter = (
  shared: SharedDeployment,
  change: { op: 'add_host' | 'drop_host'; host: string; moveId: number; deadline?: number }
) => Promise<void>

let sharedStackRouter: SharedStackRouter = defaultSharedStackRouter()
export function setSharedStackRouter(fn: SharedStackRouter | null): void {
  sharedStackRouter = fn ?? defaultSharedStackRouter()
}

export interface MoveOpsDeps {
  client?: (shared: SharedDeployment) => DeploymentClient
  link?: (baseUrl: string, token: string | null) => HubLinkClient
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  agent?: Partial<{
    agentHealth: typeof agentHealth
    agentStack: typeof agentStack
    agentApply: typeof agentApply
    agentRemove: typeof agentRemove
    agentLeftovers: typeof agentLeftovers
  }>
  docker?: DockerOpsDeps
  imageDigest?: typeof imageDigest
  fetch?: typeof fetch
  /** A run log line (the job run's). */
  log?: (line: string, level?: 'info' | 'warn' | 'error') => void
  sharedStackRouter?: SharedStackRouter
  /** Gitlab target: one component through the promotion's own code (tests replace it). */
  deployComponent?: typeof deployComponentAt
  /** The GitLab calls of the target deploy (tests replace them; the move sends no variables). */
  gitlabWrite?: Partial<{ runDeployJob: typeof gitlabRunDeployJob; playJob: typeof gitlabPlayJob }>
  /** One writer per GitLab branch (promote-lock.ts); default the Hub's Redis lock. */
  branchLock?: BranchLock
}

type Side =
  | { kind: 'shared'; placement: HubPlacementRow; shared: SharedDeployment }
  | { kind: 'docker'; placement: HubPlacementRow; driver: DockerDriverRow; stack: string }
  | { kind: 'gitlab'; placement: HubPlacementRow }

interface Loaded {
  app: HubApp
  envKey: string
  baseUrl: string
  tenantId: string
  from: Side
  to: Side
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })

/** An error's code (for a log line), never its text. */
function codeOf(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code
  return typeof c === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(c) ? c : 'ERROR'
}

/** An error turned into a MoveStepError whose message is safe to store and show. */
export function asStepError(err: unknown, fallback: string): MoveStepError {
  if (err instanceof MoveStepError) return err
  if (err instanceof DeploymentLinkError || err instanceof HubLinkError)
    return new MoveStepError(err.code, err.message)
  if (err instanceof AgentError)
    return new MoveStepError(err.code, describeAgentError(err, { stack: 'the stack' }))
  if (err instanceof PromotionError || err instanceof HubSecretError)
    return new MoveStepError(err.code, err.message)
  return new MoveStepError('STEP_FAILED', fallback)
}

async function sideOf(placementId: number): Promise<Side> {
  const placement = await getPlacement(placementId)
  if (!placement) throw new MoveStepError('PLACEMENT_GONE', 'A placement of this move is gone.')
  if (placement.kind === 'shared') {
    const shared = await getShared(placement.shared_deployment_id)
    if (!shared)
      throw new MoveStepError('SHARED_GONE', 'The shared deployment of this move is gone.')
    return { kind: 'shared', placement, shared }
  }
  const driver = await getDriver(placement.driver_id)
  if (driver?.kind === 'docker') {
    const stack = placement.target.stack
    if (typeof stack !== 'string' || !STACK_NAME_RE.test(stack))
      throw new MoveStepError('NO_STACK_NAME', 'The Docker placement names no stack.')
    return { kind: 'docker', placement, driver, stack }
  }
  if (driver?.kind === 'gitlab') return { kind: 'gitlab', placement }
  throw new MoveStepError('NO_DRIVER', 'The deploy driver of a placement of this move is gone.')
}

/** The env's hub token, opened for one call. */
async function hubToken(envId: number): Promise<string | null> {
  const r = (await db(ENVS).where({ id: envId }).first('hub_token')) as
    | { hub_token: string | null }
    | undefined
  try {
    return openSecret(r?.hub_token ?? null)
  } catch {
    throw new MoveStepError(
      'HUB_TOKEN_UNREADABLE',
      "The environment's hub token cannot be opened (wrong ENCRYPTION_KEY on the Hub, or a damaged value)."
    )
  }
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/**
 * Review R2-2: a stop that did not finish, in plain words: what of the old stack still runs. The
 * stack is named; services are said by what they are (`<stack>_redis` = its Redis).
 */
export function partlyStopped(stack: string, left: StackLeftovers | null): string {
  if (!left)
    return `The Hub agent did not answer for the old Docker stack ${stack}, so its stop could not be proven. Finish again to complete it.`
  const parts = left.services.map((name) => {
    const role = name.startsWith(`${stack}_`) ? name.slice(stack.length + 1) : name
    return role === 'redis' ? 'its Redis' : `its ${role} process`
  })
  const tasks = Number(left.tasks_active) || 0
  if (tasks > 0) parts.push(`${tasks} container${tasks === 1 ? '' : 's'} still shutting down`)
  const still = parts.length ? parts.join(', ') : 'nothing the agent can see'
  return `The old Docker stack ${stack} is partly stopped; still running: ${still}. Finish again to complete the stop.`
}

export function defaultMoveOps(move: HubMoveRow, plan: MovePlan, deps: MoveOpsDeps = {}): MoveOps {
  const sleep = deps.sleep ?? realSleep
  const now = deps.now ?? Date.now
  const clientFor = deps.client ?? ((s: SharedDeployment) => deploymentClient(s))
  const linkFor = deps.link ?? ((b: string, t: string | null) => hubLinkClient(b, t))
  const agent = {
    agentHealth,
    agentStack,
    agentApply,
    agentRemove,
    agentLeftovers,
    ...deps.agent
  }
  const log = (line: string, level: 'info' | 'warn' | 'error' = 'info') => {
    try {
      deps.log?.(line, level)
    } catch {
      // bookkeeping never breaks a step
    }
  }
  const envId = move.environment_id
  /** Tickets minted and not yet revoked: [revoke function]. Kept in memory only. */
  const tickets = new Map<string, () => Promise<unknown>>()
  let ticketSeq = 0

  /** Revokes `ticket` on the source (where it was minted). */
  const revokeAtSource = async (ticket: string): Promise<void> => {
    const l = await load()
    if (l.from.kind === 'shared') await clientFor(l.from.shared).revokeTicket(l.tenantId, ticket)
    else await (await sourceLink()).revokeTicket(ticket)
  }

  /**
   * R2-M-6: every minted ticket is also kept with the move, sealed (never in clear), until it is
   * revoked: a run that dies holding one leaves it to the next run's revokeTickets instead of
   * its 6 h expiry.
   */
  const keepSealed = (sealed: string) =>
    mergeSteps(move.id, (st) => ({ ...st, open_tickets: [...(st.open_tickets ?? []), sealed] }))
  const dropSealed = (sealed: string) =>
    mergeSteps(move.id, (st) =>
      st.open_tickets?.includes(sealed)
        ? { ...st, open_tickets: st.open_tickets.filter((x) => x !== sealed) }
        : null
    )

  let loaded: Promise<Loaded> | null = null
  const load = (): Promise<Loaded> => {
    loaded ??= (async () => {
      const env = (await db(ENVS).where({ id: envId }).first('app_id', 'key', 'base_url')) as
        | { app_id: number; key: string; base_url: string }
        | undefined
      if (!env) throw new MoveStepError('NOT_FOUND', 'The environment no longer exists.')
      const app = await readApp(Number(env.app_id))
      if (!app) throw new MoveStepError('NOT_FOUND', 'The app no longer exists.')
      const [from, to] = await Promise.all([
        sideOf(move.from_placement_id),
        sideOf(move.to_placement_id)
      ])
      return {
        app,
        envKey: String(env.key),
        baseUrl: String(env.base_url),
        tenantId: tenantIdFor(app, { id: envId }),
        from,
        to
      }
    })()
    loaded.catch(() => {
      loaded = null
    })
    return loaded
  }

  /** The addresses resolved and probed at start (addresses.ts), from the stored move. */
  const addresses = async (): Promise<MoveAddresses> => {
    const m = await readMove(move.id)
    const a = (m ?? move).steps.addresses ?? move.steps.addresses
    if (!a)
      throw new MoveStepError(
        'ADDRESSES_MISSING',
        'This move has no recorded addresses for its sides (it started on an older Hub); roll it back and start it again.'
      )
    return a
  }

  /**
   * C-2: the dedicated SOURCE's hub link, on the address recorded at start — never the public
   * name once the source has given it up. A public-name base (automatic Docker traefik only) is
   * refused while any route intent is recorded: the Hub moved the name, and puts it back first on
   * rollback (the undo clears the intents).
   */
  const sourceLink = async (): Promise<HubLinkClient> => {
    const a = await addresses()
    if (!a.source_link_base)
      throw new MoveStepError('SOURCE_UNREACHABLE', 'The move has no address for its source app.')
    if (a.source_link_public) {
      const m = await readMove(move.id)
      if ((m?.steps.routed ?? []).length)
        throw new MoveStepError(
          'SOURCE_UNREACHABLE',
          'The source gave its name up to the target; the Hub does not reach it there.'
        )
    }
    return linkFor(a.source_link_base, await hubToken(envId))
  }

  /** The per-move name a Docker traefik target runs on before its route (recorded at start). */
  const tempHost = async (): Promise<string | null> => (await addresses()).target_temp_host

  /** I-1: the address a dedicated TARGET answers on before its route; never the public name. */
  const targetLinkBase = async (): Promise<string> => {
    const l = await load()
    const a = await addresses()
    if (l.to.kind === 'docker' && a.target_publish_host) {
      const st = await agent.agentStack(l.to.driver, l.to.stack).catch(() => null)
      const base = st?.published_port
        ? `http://${a.target_publish_host}:${st.published_port}`
        : null
      if (base && hubLinkOrigin(base)) return base
      throw new MoveStepError('TARGET_UNREACHABLE', 'The target stack publishes no port yet.')
    }
    if (a.target_link_base) return a.target_link_base
    throw new MoveStepError('TARGET_UNREACHABLE', 'The move has no address for its target app.')
  }

  const targetLink = async (): Promise<HubLinkClient> =>
    linkFor(await targetLinkBase(), await hubToken(envId))

  /** The target over the public name: only once `verify` proved the name serves it (release). */
  const verifiedTargetLink = async (): Promise<HubLinkClient> => {
    const l = await load()
    return linkFor(l.baseUrl, await hubToken(envId))
  }

  /** A best-effort list refresh on a shared deployment (replicas poll every 30 s anyway). */
  const refresh = async (shared: SharedDeployment) => {
    try {
      await clientFor(shared).refresh()
    } catch (err) {
      log(`the shared deployment ${shared.key} did not take the refresh (${codeOf(err)})`, 'warn')
    }
  }

  // ── Docker helpers ───────────────────────────────────────────────────────────────────────

  /** The image of `version` on the registry, pinned. */
  const imageFor = async (version: string): Promise<string> => {
    const digest = await (deps.imageDigest ?? imageDigest)(hubImage(), version)
    if (!digest || digest === 'present')
      throw new MoveStepError(
        'IMAGE_UNKNOWN',
        `The registry has no pinned image for nivaro ${version}.`
      )
    return `${hubImage()}@${digest}`
  }

  /** The app's extension pins (the environment's recorded ones), only those the app uses. */
  /**
   * The extension builds the target installs: what the SOURCE runs, so a move never changes an
   * extension build. A shared source: its deployment's image pins (the move holds its shared
   * lock, so no upgrade changes them meanwhile) — never the environment's own pins or its stack
   * settings. Otherwise the environment's recorded pins (the stack it runs).
   */
  const extensionPins = async (app: HubApp, from: Side): Promise<Record<string, string>> => {
    let pins: Record<string, string>
    let where: string
    if (from.kind === 'shared') {
      const fresh = (await getShared(from.shared.id)) ?? from.shared
      pins = strictPinMap(fresh.extension_pins ?? {}) ?? {}
      where = `the source deployment ${fresh.key}`
    } else {
      const r = (await db(ENVS).where({ id: envId }).first('extension_pins')) as
        | { extension_pins: unknown }
        | undefined
      pins = strictPinMap(r?.extension_pins ?? {}) ?? {}
      where = 'the environment'
    }
    const out: Record<string, string> = {}
    for (const id of app.extensions) {
      if (!pins[id])
        throw new MoveStepError(
          'EXTENSION_PINS_MISSING',
          `${where} has no image pin for extension ${id}; the move cannot install the build the source runs.`
        )
      out[id] = pins[id]
    }
    return out
  }

  /** R9: the stack settings carry the APP's key, never a fresh one; created when there are none. */
  const seedStackKey = async () => {
    const appKey = await openAppKey(envId)
    if (!appKey)
      throw new MoveStepError(
        'APP_KEY_UNKNOWN',
        "The Hub does not know this app's encryption key; enter it before moving."
      )
    const row = await readStackSettings(envId)
    let map: Record<string, string> = {}
    if (row?.secrets) {
      try {
        const raw = openSecret(row.secrets)
        map = raw ? (JSON.parse(raw) as Record<string, string>) : {}
      } catch {
        throw new MoveStepError(
          'STACK_SECRETS_UNREADABLE',
          "The environment's stack secrets cannot be opened on this Hub."
        )
      }
    }
    const stored = map.ENCRYPTION_KEY ? openSecret(map.ENCRYPTION_KEY) : null
    if (stored && stored.toLowerCase() === appKey) return
    if (stored)
      throw new MoveStepError(
        'APP_KEY_MISMATCH',
        "The environment's stack settings hold another ENCRYPTION_KEY than the app's own key; set it to the app's key first."
      )
    map.ENCRYPTION_KEY = sealSecret(appKey)
    await saveStackSettings(envId, {
      size: row?.size ?? 'small',
      redis: row?.redis ?? 'bundled',
      publish_port: row?.publish_port ?? null,
      settings: row?.settings ?? {},
      secrets: sealSecret(JSON.stringify(map))
    })
    log('the stack settings now carry the app’s own encryption key')
  }

  /** Renders the stack of a Docker side and applies it with `hostnames`; waits for converged. */
  const applyStack = async (
    side: Extract<Side, { kind: 'docker' }>,
    want: { version: string; image: string; extensions: Record<string, string> },
    shape: (spec: StackSpec) => void,
    opts: { deadline?: number } = {}
  ): Promise<{ specHash: string; image: string }> => {
    const prepared = await prepareStackSpec(
      envId,
      { name: side.stack, driverId: side.driver.id, ...want },
      { ...deps.docker, placementId: side.placement.id }
    )
    shape(prepared.spec)
    // Review M1: during a move between stacks each stack keeps the published port recorded at
    // start (the settings name one port for the environment; the two stacks need two).
    const ports = (await readMove(move.id))?.steps.publish_ports ?? move.steps.publish_ports
    if (ports && prepared.spec.publish_port != null) {
      if (side.placement.id === move.to_placement_id) prepared.spec.publish_port = ports.target
      else if (side.placement.id === move.from_placement_id && ports.source != null)
        prepared.spec.publish_port = ports.source
    }
    let applied: Awaited<ReturnType<typeof agentApply>>
    try {
      applied = await agent.agentApply(prepared.driver, side.stack, prepared.spec, {
        pullAuth: prepared.pullAuth
      })
    } catch (err) {
      if (err instanceof AgentError)
        throw new MoveStepError(
          err.code,
          describeAgentError(err, { stack: side.stack, hostnames: prepared.spec.hostnames })
        )
      throw err
    }
    const hash = applied?.spec_hash
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
      throw new MoveStepError('AGENT_INCOMPATIBLE', 'The Hub agent answered without a spec hash.')
    // R2-M-8: a route apply waits only for what is left of the route step's budget.
    const capped = opts.deadline !== undefined && opts.deadline < now() + STACK_CONVERGE_MS
    const by = capped ? (opts.deadline as number) : now() + STACK_CONVERGE_MS
    let misses = 0
    for (;;) {
      try {
        const st = await agent.agentStack(prepared.driver, side.stack, hash)
        misses = 0
        if (st?.state === 'converged')
          return {
            specHash: hash,
            image: typeof st.image === 'string' ? st.image : want.image
          }
        if (st?.state === 'rolled_back' || st?.state === 'paused')
          throw new MoveStepError(
            st.state === 'paused' ? 'SWARM_UPDATE_PAUSED' : 'SWARM_ROLLED_BACK',
            `Swarm did not run ${side.stack}: its new tasks did not become healthy.`
          )
      } catch (err) {
        if (err instanceof MoveStepError) throw err
        if (++misses >= 3)
          throw asStepError(err, `The agent stopped answering about ${side.stack}.`)
      }
      if (now() >= by)
        throw capped
          ? new MoveStepError(
              'ROUTE_TIMEOUT',
              `${side.stack} did not run the new names within the route's 10 minutes.`
            )
          : new MoveStepError(
              'STACK_DEPLOY_TIMEOUT',
              `${side.stack} did not converge within 30 minutes.`
            )
      await sleep(STACK_POLL_MS)
    }
  }

  /** What a Docker side's stack runs, by the Hub's own record (a re-apply renders the same). */
  const runningWant = async (side: Extract<Side, { kind: 'docker' }>) => {
    const d = await deployedStack(envId, side.stack)
    if (d.state !== 'ok')
      throw new MoveStepError(
        'STACK_STATE_UNKNOWN',
        `The Hub has no record of what ${side.stack} runs; it cannot re-apply it with other names.`
      )
    return { version: d.version, image: d.image, extensions: d.extensions }
  }

  const removeStack = async (
    side: Extract<Side, { kind: 'docker' }>,
    envKey: string,
    app: HubApp
  ) => {
    try {
      await agent.agentRemove(side.driver, side.stack, {
        removeVolumes: false,
        owner: { app: app.key, environment: envKey }
      })
    } catch (err) {
      if (err instanceof AgentError && err.code === 'STACK_NOT_FOUND') return
      throw asStepError(err, `${side.stack} could not be removed.`)
    }
  }

  /** Records the target stack on the move's deploy row, so Restart / Apply now know what runs. */
  const recordStack = async (
    side: Extract<Side, { kind: 'docker' }>,
    version: string,
    done: { specHash: string; image: string },
    extensions: Record<string, string>
  ) => {
    const row = await readStackSettings(envId)
    const step = {
      position: 0,
      component: 'stack',
      kind: 'stack',
      driver: 'docker',
      driverId: side.driver.id,
      stack: {
        name: side.stack,
        image: done.image,
        size: row?.size ?? 'small',
        extensions,
        agentOrigin: agentOrigin(side.driver.config?.agent_url) ?? ''
      },
      deployedSha: done.specHash,
      deployedSpecHash: done.specHash,
      deployedImage: done.image
    }
    await db(DEPLOYS)
      .where({ move_id: move.id })
      .update({ plan: JSON.stringify({ move_id: move.id, version, steps: [step] }) })
      .catch(() => null)
  }

  // ── Gitlab target: the promotion's own pin + deploy job (Decision 9) ──────────────────────

  /**
   * FW-4 I-1 (ruling P6-37): the move id rides the PIN COMMIT, never a pipeline variable. The Hub
   * template's deploy job runs by itself on every push (no play call), so a variable could never
   * reach it: runDeployJob refused it (DEPLOY_VARIABLES_REFUSED) while the job deployed the target
   * writable anyway. The pin file gets a last line `boot-maintenance=<move id>`, which a template
   * that reads it (BOOT_MAINTENANCE_PROOF) forwards into the app, so the target boots in strict
   * maintenance whether its job runs by itself or is played. A target whose template does not read
   * it is 'unproven' (GITLAB_BOOT_WINDOW): the source is frozen for the deploy (R5-I-1) and the
   * Hub sets the target's maintenance right after it. The deploy waits for the job either way,
   * as a promotion does.
   */
  const write = deps.gitlabWrite
  const bootPinLine = `boot-maintenance=${move.id}\n`

  const deployGitlab = async (
    side: Extract<Side, { kind: 'gitlab' }>,
    l: Loaded,
    stopRequested?: () => Promise<boolean>
  ) => {
    const version = plan.version
    const comps = (await listComponents(side.placement.id)).filter((c) => c.kind === 'api')
    if (!comps.length)
      throw new MoveStepError('NO_API_COMPONENT', 'The GitLab placement has no API component.')
    const [digest, slim] = await Promise.all([
      (deps.imageDigest ?? imageDigest)(hubImage(), version),
      (deps.imageDigest ?? imageDigest)(hubImage(), `${version}-slim`)
    ])
    const deployRow = (await db(DEPLOYS).where({ move_id: move.id }).first('id')) as
      | { id: number }
      | undefined
    for (const c of comps) {
      const driver = await getDriver(c.driver_id)
      if (driver?.kind !== 'gitlab')
        throw new MoveStepError('NO_DRIVER', `${c.name}: its GitLab driver is gone.`)
      const ctx = await driverGitCtx(driver.id)
      const { latestCommitMatching } = await import('../gitlab-write.js')
      const src = await latestCommitMatching(ctx, c.source_branch, sourceSubjectRe(version))
      if (!src)
        throw new MoveStepError(
          'COMMIT_UNKNOWN',
          `${c.name}: ${c.source_branch} has no release commit for nivaro ${version}.`
        )
      const step: PromotionStep = {
        position: c.position,
        component: c.name,
        kind: 'api',
        driverId: driver.id,
        sourceSha: src.sha,
        targetBranch: componentTargetBranch(c, side.placement, driver.config.branch) ?? '',
        pinText: `${pinText(version, digest, slim)}${bootPinLine}`,
        pinFile: driver.config.pin_file ?? null,
        beforeJob: c.before_job,
        deployJob: c.deploy_job ?? driver.config.deploy_job,
        // The move's own verify reads the public name once routed; the target is not yet.
        verifyUrl: null,
        verifyField: c.verify_field
      } as PromotionStep
      // One writer per GitLab branch (review H1): held for this component's deploy.
      let branches: BranchHold
      try {
        branches = await holdBranches(
          deps.branchLock ?? defaultBranchLock(),
          [
            {
              identity: repositoryIdentity(driver.config.api, driver.config.project),
              branch: step.targetBranch
            }
          ],
          'move'
        )
      } catch (err) {
        if (err instanceof PromotionError) throw new MoveStepError(err.code, err.message)
        throw err
      }
      const out = await (deps.deployComponent ?? deployComponentAt)(
        step,
        version,
        {
          deployId: Number(deployRow?.id ?? 0),
          targetKey: l.envKey,
          gitCtx: driverGitCtx,
          envId
        },
        (line, level) => log(line, level),
        {
          deps: { ...(write ? { gitlab: write } : {}), ...(stopRequested ? { stopRequested } : {}) }
        }
      ).finally(() => branches.release())
      if (out.status === 'cancelled')
        throw new MoveStepError(
          'ABORTED',
          `${c.name}: the deploy was stopped (the move was cancelled).`
        )
      if (out.status !== 'success')
        throw new MoveStepError(
          out.code ?? 'DEPLOY_FAILED',
          out.error ?? `${c.name} was not deployed (${out.status}).`
        )
    }
    log(
      'The GitLab target runs the version; its frontends keep what their own pipelines deployed.',
      'info'
    )
  }

  // ── carrying the app's per-instance settings (0.3.215) ───────────────────────────────────

  /** The shared target's NIVARO_INSTANCE, from its deployment status. */
  const targetInstanceKey = async (l: Loaded): Promise<string> => {
    if (l.to.kind !== 'shared')
      throw new MoveStepError('TARGET_INSTANCE_UNKNOWN', 'The target is not a shared deployment.')
    const st = await clientFor(l.to.shared).status()
    const key = typeof st.instance_key === 'string' ? st.instance_key : ''
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(key))
      throw new MoveStepError(
        'TARGET_INSTANCE_UNKNOWN',
        `${l.to.shared.key} does not name its instance, so the app's per-instance settings cannot be carried to it.`
      )
    return key
  }

  /** What the source said it carried, into the run log (names only, never values). */
  const noteCarried = (answer: MaintenanceAnswer | undefined, keepEnvMail: boolean) => {
    const row = answer?.instance_row ?? null
    if (!row)
      log(
        'INSTANCE_SETTINGS_STAY: the source did not say it copied its per-instance settings; enter them on the new home (Settings → This instance, Huddles, Realtime → Outside writes) after the move',
        'warn'
      )
    else {
      log(
        `per-instance settings: ${row.result}${row.keys.length ? ` (${row.keys.join(', ')})` : ''}`
      )
      if (row.differed.length)
        log(
          `per-instance settings the new home already held with other values, kept as they were: ${row.differed.join(', ')}`,
          'warn'
        )
    }
    if (!keepEnvMail) return
    const mail = answer?.env_mail ?? null
    if (mail === 'kept') log('mail settings from the source environment were kept for the new home')
    else if (mail === 'none_needed')
      log('mail settings: nothing to keep (already saved, or no relay)')
    else
      log(
        'ENV_SMTP: the source did not keep the mail settings from its environment; enter them in Settings → Email on the new home (checklist: env_mail_checked)',
        'warn'
      )
  }

  // ── the ops ──────────────────────────────────────────────────────────────────────────────

  /** Hub gap sqlite: the source database's checksum now (frozen again first; a job, followed). */
  const sourceSumNow = async (l: Loaded): Promise<string> => {
    const what = "The source database's checksum could not be read"
    const follow = { sleep, now, limitMs: DATABASE_SUM_TIMEOUT_MS, what }
    try {
      if (l.from.kind === 'shared') {
        const dc = dbClient(clientFor(l.from.shared))
        const started = await dc.databaseSum(l.tenantId)
        return (
          await followDatabaseJob(
            started,
            (id) => dc.databaseJob(l.tenantId, id),
            parseDatabaseSum,
            follow
          )
        ).sha256
      }
      const link = dbLink(await sourceLink())
      const started = await link.databaseSum()
      return (
        await followDatabaseJob(started, (id) => link.databaseJob(id), parseDatabaseSum, follow)
      ).sha256
    } catch (err) {
      if (err instanceof MoveStepError) throw err
      throw databaseStepError(err, what)
    }
  }

  const ops: MoveOps = {
    async sourceMaintenance(on) {
      const l = await load()
      if (l.from.kind === 'shared') {
        // The Hub list carries it (env status, B1); the replicas re-read it.
        await refresh(l.from.shared)
        return
      }
      const link = await sourceLink()
      // 0.3.215: the plan decided the source carries its per-instance settings row to the shared
      // deployment's instance key (INSTANCE_SETTINGS_CARRIED), and its env mail settings into it
      // (ENV_SMTP_KEPT). The target names its key on its deployment status.
      const has = (code: string) => plan.warnings.some((w) => w.code === code)
      if (on && has('INSTANCE_SETTINGS_CARRIED')) {
        const keepEnvMail = has('ENV_SMTP_KEPT')
        const targetInstance = await targetInstanceKey(l)
        const answer = await link.maintenance(on, move.id, undefined, {
          targetInstance,
          keepEnvMail
        })
        noteCarried(answer, keepEnvMail)
      } else await link.maintenance(on, move.id)
      if (on) {
        // Every source replica enforces it within its 15 s cache (R14).
        log('strict maintenance is on at the source; waiting for every replica to take it')
        await sleep(MAINTENANCE_SPREAD_MS)
      }
    },

    async targetMaintenance(on) {
      const l = await load()
      if (l.to.kind === 'shared') {
        await refresh(l.to.shared)
        return
      }
      // A Docker target boots in strict maintenance (HUB_BOOT_MAINTENANCE): `on` is never sent
      // here. A GitLab target is set both ways (M18). A rollback freezes a lifted target through
      // freezeTarget (P6-26 Rule 1), never through this.
      if (l.to.kind === 'docker' && on) return
      // `off` happens at release, after verify saw the name serve the target. Between two stacks
      // (review 2 M1) it goes to the new stack's OWN address once the marker proved the name:
      // a load balancer still holding both stacks never decides where it lands.
      const link =
        !on && plan.kind !== 'between_stacks' ? await verifiedTargetLink() : await targetLink()
      // Hub placement (review C1): between two stacks of one environment the public name may
      // still reach the OLD stack; only the move's new stack takes this release.
      if (!on && plan.kind === 'between_stacks')
        await link.maintenance(on, move.id, undefined, undefined, { onlyTarget: true })
      else await link.maintenance(on, move.id)
    },

    async freezeTarget() {
      const l = await load()
      if (l.to.kind === 'shared')
        throw new MoveStepError('TARGET_NOT_FROZEN', 'A shared target is frozen through its list.')
      let link: HubLinkClient
      try {
        link = await targetLink()
      } catch (err) {
        throw new MoveStepError(
          'TARGET_NOT_FROZEN',
          `The target cannot be reached on its own address (${codeOf(err)}).`
        )
      }
      try {
        await link.maintenance(true, move.id)
        if ((await link.status()).maintenance === true) {
          log('the target is back in maintenance (read back)')
          return
        }
        log('the target did not report maintenance after the freeze', 'warn')
      } catch (err) {
        log(`the target did not take maintenance (${codeOf(err)})`, 'warn')
      }
      if (l.to.kind === 'gitlab') {
        try {
          await link.retire(move.id)
          if ((await link.status()).retired === true) {
            log('the GitLab target is retired (read back)')
            return
          }
        } catch (err) {
          log(`the GitLab target did not take the retire (${codeOf(err)})`, 'warn')
        }
      }
      throw new MoveStepError('TARGET_NOT_FROZEN', 'The target could not be proven frozen.')
    },

    async sourceBusy() {
      const l = await load()
      if (l.from.kind === 'shared')
        return (await clientFor(l.from.shared).appStatus(l.tenantId)).busy
      return (await (await sourceLink()).sharedReadiness()).busy
    },

    async copyDatabase() {
      const l = await load()
      let source: string
      let ticket: string
      let revoke: () => Promise<unknown>
      if (l.from.kind === 'shared') {
        const sharedFrom = l.from.shared
        const origin = linkUrlOrigin(sharedFrom.link_url)
        if (!origin)
          throw new MoveStepError(
            'BAD_LINK_URL',
            "The source deployment's link address is not one the Hub may use."
          )
        source = `${origin}/api/hub-transfer/files`
        ticket = (await clientFor(sharedFrom).fileTicket(l.tenantId)).ticket
        const t = ticket
        revoke = () => clientFor(sharedFrom).revokeTicket(l.tenantId, t)
      } else {
        source = `${(await addresses()).pull_source}/api/hub-transfer/files`
        const link = await sourceLink()
        ticket = (await link.fileTicket()).ticket
        const t = ticket
        revoke = () => link.revokeTicket(t)
      }
      const key = String(++ticketSeq)
      const sealed = sealSecret(ticket)
      await keepSealed(sealed)
      const mintedRevoke = revoke
      revoke = async () => {
        await mintedRevoke()
        await dropSealed(sealed).catch(() => false)
      }
      tickets.set(key, revoke)
      try {
        if (l.to.kind === 'shared') {
          const dc = dbClient(clientFor(l.to.shared))
          const started = await dc
            .pullDatabase(l.tenantId, { source, ticket, move_id: move.id })
            .catch((err) => {
              throw databaseStepError(err, 'The database was not copied')
            })
          // Review 5 M1: a deployment that restarted no longer knows the job. Whether the copy is
          // in place is read from the target's file itself: its checksum equals the frozen
          // source's = the copy (the step records it, so a rollback can discard it); anything else
          // = no copy here (the step fails and nothing is discarded).
          const copiedByChecksum = async (): Promise<DatabaseCopied | null> => {
            const sumFollow = {
              sleep,
              now,
              limitMs: DATABASE_SUM_TIMEOUT_MS,
              what: "The target database's checksum could not be read"
            }
            let target: { sha256: string; bytes: number }
            try {
              target = await followDatabaseJob(
                await dc.databaseSum(l.tenantId),
                (id) => dc.databaseJob(l.tenantId, id),
                parseDatabaseSum,
                sumFollow
              )
            } catch {
              throw new MoveStepError(
                'UNKNOWN_JOB',
                'The target no longer knows the database copy, and holds no copy of it.'
              )
            }
            const src = await sourceSumNow(l)
            if (src !== target.sha256)
              throw new MoveStepError(
                'UNKNOWN_JOB',
                'The target no longer knows the database copy, and its file is not the source’s.'
              )
            log('database: the target restarted; its file is the source’s copy (checksum)')
            return { sha256: target.sha256, bytes: target.bytes, migrations: 0 }
          }
          let c: DatabaseCopied
          try {
            c = await followDatabaseJob<DatabaseCopied>(
              started,
              (id) => dc.databaseJob(l.tenantId, id),
              parseDatabaseCopied,
              {
                sleep,
                now,
                limitMs: DATABASE_COPY_TIMEOUT_MS,
                what: 'The database was not copied',
                onUnknown: copiedByChecksum
              }
            )
          } catch (err) {
            // M1: the Hub gave up — the target aborts the pull and never puts it in place.
            await dc.cancelDatabaseJob?.(l.tenantId, started.id).catch(() => null)
            throw err
          }
          log(
            `database: ${c.bytes} bytes copied, checksum and integrity checked, ${c.migrations} migrations in its ledger`
          )
          return c
        }
        if (l.to.kind !== 'docker')
          throw new MoveStepError('SQLITE_MOVE', 'Only a Docker stack takes a SQLite database.')
        const link = dbLink(await targetLink())
        const started = await link
          .pullDatabase({ source, ticket, move_id: move.id })
          .catch((err) => {
            throw databaseStepError(err, 'The database was not copied')
          })
        const readJob = async (id: string) => dbLink(await targetLink()).databaseJob(id)
        /** Review 5 L6: a boot that refused this move's staged copy fails the step at once. */
        const refusedAtBoot = async (): Promise<void> => {
          const tl = await targetLink()
          const r = await tl.databaseAdoptRefused?.().catch(() => null)
          if (r && r.move_id === move.id)
            throw new MoveStepError(
              r.code,
              `The target refused the database copy at its restart (${r.code}).`
            )
        }
        // A target that restarted before its end was read: what it adopted at boot answers.
        const adoptedNow = async (): Promise<DatabaseCopied | null> => {
          await refusedAtBoot()
          const a = await dbLink(await targetLink())
            .databaseAdopted()
            .catch(() => null)
          return a && a.move_id === move.id ? { sha256: a.sha256, bytes: 0, migrations: 0 } : null
        }
        let c: DatabaseCopied
        try {
          c = await followDatabaseJob<DatabaseCopied>(started, readJob, parseDatabaseCopied, {
            sleep,
            now,
            limitMs: DATABASE_COPY_TIMEOUT_MS,
            what: 'The database was not copied',
            onUnknown: adoptedNow
          })
        } catch (err) {
          // M1: the Hub gave up — the target aborts the pull and stages nothing.
          await (await targetLink().catch(() => null))
            ?.cancelDatabaseJob?.(started.id)
            .catch(() => null)
          throw err
        }
        log(
          c.bytes
            ? `database: ${c.bytes} bytes copied and checked; the target restarts to put it in place`
            : 'database: copied and checked; the target restarted to put it in place'
        )
        // The target restarts and installs the staged copy at boot: read back what it adopted.
        const by = now() + TARGET_READY_MS
        for (;;) {
          await sleep(POLL_MS)
          try {
            await refusedAtBoot()
            const a = await dbLink(await targetLink()).databaseAdopted()
            if (a && a.sha256 === c.sha256 && a.move_id === move.id) {
              log('database: the target put the copy in place at its restart')
              return c
            }
          } catch (err) {
            if (err instanceof MoveStepError) throw err
            // restarting
          }
          if (now() >= by)
            throw new MoveStepError(
              'DATABASE_NOT_ADOPTED',
              'The target did not put the database copy in place within 10 minutes of its restart.'
            )
        }
      } finally {
        try {
          await revoke()
          tickets.delete(key)
        } catch (err) {
          log(
            `the transfer ticket could not be revoked yet (${codeOf(err)}); kept for the move end`,
            'warn'
          )
        }
      }
    },

    async sourceDatabaseSum() {
      return sourceSumNow(await load())
    },

    async pullFiles(mode) {
      const l = await load()
      // The source mints a ticket for its own transfer route.
      let source: string
      let ticket: string
      let revoke: () => Promise<unknown>
      if (l.from.kind === 'shared') {
        const sharedFrom = l.from.shared
        const origin = linkUrlOrigin(sharedFrom.link_url)
        if (!origin)
          throw new MoveStepError(
            'BAD_LINK_URL',
            "The source deployment's link address is not one the Hub may use."
          )
        source = `${origin}/api/hub-transfer/files`
        ticket = (await clientFor(sharedFrom).fileTicket(l.tenantId)).ticket
        const t = ticket
        revoke = () => clientFor(sharedFrom).revokeTicket(l.tenantId, t)
      } else {
        // The address checked pullable at start (addresses.ts), never a later public name.
        source = `${(await addresses()).pull_source}/api/hub-transfer/files`
        const link = await sourceLink()
        ticket = (await link.fileTicket()).ticket
        const t = ticket
        revoke = () => link.revokeTicket(t)
      }
      // Review minor 3: a counter, never the map's size (a kept un-revoked entry would collide).
      const key = String(++ticketSeq)
      const sealed = sealSecret(ticket)
      await keepSealed(sealed)
      const mintedRevoke = revoke
      revoke = async () => {
        await mintedRevoke()
        await dropSealed(sealed).catch(() => false)
      }
      tickets.set(key, revoke)
      // P6-31: to or from a shared deployment the key prefix changes (apps/<tenantId>/ there,
      // the bucket root elsewhere): saved-settings S3/Azure objects are copied too, same bucket
      // or not. Between two shared deployments the prefix is the same (one tenant id).
      const objects = (l.from.kind === 'shared') !== (l.to.kind === 'shared')
      // 0.3.215 (a move keeps the version: the plan's is both sides'): env S3/Azure objects and
      // the cold objects of session replays are copied too. An older side never gets asked: the
      // plan blocks env object storage there (ENV_OBJECT_STORAGE) and warns REPLAYS_NOT_MOVED.
      const everything = runsStorageCopy(plan.version)
      const req: PullRequest = {
        source,
        ticket,
        mode,
        ...(objects ? { objects: true } : {}),
        ...(everything
          ? {
              env_objects: true,
              replays: true,
              // Where the source keeps this app's objects in a bucket (the target rebuilds every
              // server-side copy's source key from it, never from what the source sends).
              source_scope: l.from.kind === 'shared' ? l.tenantId : 'root'
            }
          : {})
      }
      try {
        let start: () => Promise<{ run_id: string }>
        let status: (run: string) => Promise<PullStatus>
        if (l.to.kind === 'shared') {
          const c = clientFor(l.to.shared)
          start = () => c.pullFiles(l.tenantId, req)
          status = (run) => c.pullStatus(l.tenantId, run)
        } else {
          const link = await targetLink()
          start = () => link.pullFiles(req)
          status = (run) => link.pullStatus(run)
        }
        const { run_id } = await start()
        let lastRead = now()
        for (;;) {
          await sleep(POLL_MS)
          try {
            const s = await status(run_id)
            lastRead = now()
            if (s.state !== 'running') return s
          } catch (err) {
            if (now() - lastRead >= PULL_STATUS_GIVE_UP_MS)
              throw asStepError(err, 'The file copy could not be followed.')
          }
        }
      } finally {
        try {
          await revoke()
          tickets.delete(key)
        } catch (err) {
          log(
            `the transfer ticket could not be revoked yet (${codeOf(err)}); kept for the move end`,
            'warn'
          )
        }
      }
    },

    async placeOnTarget() {
      // Hub gap sqlite: a dedicated SQLite app has no database record; the shared target lists it
      // with a SQLite record the move makes (kept in the move until release names it on the
      // environment: a source stack re-applied before release keeps its own DB_* settings).
      if (plan.sqlite) {
        const env = (await db(ENVS).where({ id: envId }).first('db_ref')) as
          | { db_ref: string | null }
          | undefined
        const have = (await readMove(move.id))?.steps.sqlite_record
        if (!databaseRecordId(env?.db_ref) && !have) {
          const { createSqliteDatabase } = await import('../db/databases.js')
          const rec = await createSqliteDatabase(null, undefined, { existing: true })
          await mergeSteps(move.id, (st) => ({ ...st, sqlite_record: rec.id }))
          log(`a SQLite database record (${rec.id}) is made for the app on its new home`)
        }
      }
      await db(MOVES)
        .where({ id: move.id })
        .update({ placed_at: new Date(now()) })
      const l = await load()
      if (l.to.kind === 'shared') await refresh(l.to.shared)
    },

    async unplace() {
      const l = await load()
      // Hub gap sqlite: a rollback before release throws the target's copy away while the app is
      // still listed there (best effort: an unlisted app's folder is never served again).
      const toShared = l.to.kind === 'shared' ? l.to.shared : null
      // L7: only the very file this move installed (its checksum) is discarded.
      const copied = (await readMove(move.id))?.steps.db_copy?.sha256 ?? null
      if (plan.sqlite && toShared && copied)
        await Promise.resolve()
          .then(() => dbClient(clientFor(toShared)).discardDatabase(l.tenantId, copied))
          .then((r) =>
            log(
              r.discarded
                ? "the target's copy of the database is discarded"
                : "the target's database file is not the move's copy; it is kept"
            )
          )
          .catch((err) =>
            log(`the target's copy of the database was not discarded (${codeOf(err)})`, 'warn')
          )
      await db(MOVES).where({ id: move.id }).update({ placed_at: null })
      if (l.to.kind === 'shared') await refresh(l.to.shared)
      const rec = (await readMove(move.id))?.steps.sqlite_record
      if (rec) {
        const used = await db(ENVS)
          .where({ db_ref: `hub-db:${rec}` })
          .first('id')
        if (!used) await db('nivaro_hub_databases').where({ id: rec, engine: 'sqlite' }).del()
        await mergeSteps(move.id, (st) =>
          st.sqlite_record ? { ...st, sqlite_record: undefined } : null
        )
      }
    },

    async waitReplicas(sharedId) {
      const shared = await getShared(sharedId)
      if (!shared) throw new MoveStepError('SHARED_GONE', 'The shared deployment is gone.')
      await refresh(shared)
      const by = now() + REPLICAS_WAIT_MS
      let lastKick = now()
      let seen: { holding: string[]; behind: string[] } = { holding: [], behind: [] }
      let redisDown = false
      for (;;) {
        try {
          const fresh = (await getShared(sharedId)) ?? shared
          const { etag } = await tenantsBody(fresh)
          seen = await replicasHolding(sharedId, etag)
          redisDown = false
          // None seen = nobody polled yet: keep waiting, never "every replica holds it".
          if (seen.holding.length && !seen.behind.length) return
        } catch {
          redisDown = true
        }
        if (now() >= by)
          throw new MoveStepError(
            'REPLICAS_BEHIND',
            redisDown
              ? `The Hub could not read which replicas of ${shared.key} hold the new list (Redis).`
              : seen.behind.length
                ? `${seen.behind.length} replica(s) of ${shared.key} did not take the new list within 3 minutes.`
                : `No replica of ${shared.key} asked the Hub for its list within 3 minutes; check that it runs.`
          )
        if (now() - lastKick >= REFRESH_AGAIN_MS) {
          await refresh(shared)
          lastKick = now()
        }
        await sleep(POLL_MS)
      }
    },

    async targetUnretire() {
      const l = await load()
      if (l.to.kind === 'shared') return
      const by = now() + TARGET_READY_MS
      for (;;) {
        try {
          const link = await targetLink()
          await link.unretire()
          const st = await link.status()
          if (!st.retired) return
        } catch (err) {
          if (now() >= by) throw asStepError(err, 'The target did not answer on its hub link.')
        }
        if (now() >= by)
          throw new MoveStepError(
            'TARGET_RETIRED',
            'The target stays retired from an earlier move.'
          )
        await sleep(POLL_MS)
      }
    },

    async targetReady() {
      const l = await load()
      const fp = (
        (await db(ENVS).where({ id: envId }).first('encryption_key_fp')) as
          | { encryption_key_fp: string | null }
          | undefined
      )?.encryption_key_fp
      const by = now() + TARGET_READY_MS
      let last: MoveStepError = new MoveStepError(
        'TARGET_NOT_READY',
        'The target did not get ready within 10 minutes.'
      )
      for (;;) {
        try {
          if (l.to.kind === 'shared') {
            const c = clientFor(l.to.shared)
            const st = await c.status()
            const mine = st.apps.find((a) => a.id === l.tenantId)
            if (mine?.schema.state === 'failed')
              throw new MoveStepError(
                'SCHEMA_FAILED',
                (
                  mine.schema.error ?? 'The app could not be migrated on the shared deployment.'
                ).slice(0, 500)
              )
            if (mine?.schema.state !== 'ok') {
              last = new MoveStepError(
                'SCHEMA_PENDING',
                `The shared deployment has not finished migrating the app (${mine?.schema.state ?? 'not listed yet'}).`
              )
            } else {
              const app = await c.appStatus(l.tenantId)
              if (!app.key_fp)
                throw new MoveStepError(
                  'APP_KEY_UNKNOWN',
                  'The shared deployment holds no encryption key for this app.'
                )
              if (fp && app.key_fp !== fp)
                throw new MoveStepError(
                  'APP_KEY_MISMATCH',
                  "The shared deployment seals this app's values with another key than the app's own."
                )
              if (app.preflight.status === 'fail')
                last = new MoveStepError(
                  'PREFLIGHT_FAILING',
                  `The app's preflight fails on the target: ${app.preflight.failing.slice(0, 10).join(', ')}.`
                )
              else return
            }
          } else {
            const link = await targetLink()
            const st = await link.status()
            if (st.version !== plan.version)
              last = new MoveStepError(
                'TARGET_VERSION',
                `The target answers nivaro ${st.version}, not ${plan.version}.`
              )
            else if (st.retired)
              last = new MoveStepError('TARGET_RETIRED', 'The target is retired.')
            else if (st.preflight.status === 'fail')
              last = new MoveStepError(
                'PREFLIGHT_FAILING',
                `The app's preflight fails on the target: ${st.preflight.failing.slice(0, 10).join(', ')}.`
              )
            else {
              const r = await link.sharedReadiness()
              const appKey = await openAppKey(envId)
              const want = fp ?? (appKey ? keyFingerprint(appKey) : null)
              if (!r.key_fp || (want && r.key_fp !== want))
                throw new MoveStepError(
                  'APP_KEY_MISMATCH',
                  "The target runs with another ENCRYPTION_KEY than the app's own key."
                )
              return
            }
          }
        } catch (err) {
          if (err instanceof MoveStepError && err.code !== 'TARGET_NOT_READY') {
            if (['SCHEMA_FAILED', 'APP_KEY_MISMATCH', 'APP_KEY_UNKNOWN'].includes(err.code))
              throw err
            last = err
          } else last = asStepError(err, 'The target did not answer.')
        }
        if (now() >= by) throw last
        await sleep(POLL_MS)
      }
    },

    async deployTarget(opts = {}) {
      const l = await load()
      const to = l.to
      if (to.kind === 'shared') return
      if (to.kind === 'gitlab') return deployGitlab(to, l, opts.stopRequested)
      await seedStackKey()
      const image = await imageFor(plan.version)
      const extensions = await extensionPins(l.app, l.from)
      const temp = await tempHost()
      const done = await applyStack(to, { version: plan.version, image, extensions }, (spec) => {
        // B5: no public name before the route; the per-move name (traefik) or nothing.
        spec.hostnames = temp ? [temp] : []
        // Decision 19: boots in strict maintenance until the move releases it.
        spec.env.HUB_BOOT_MAINTENANCE = String(move.id)
        // Hub gap sqlite (H2): the new home's first boot starts on an empty file, held in
        // maintenance; db_copy replaces it before anything serves. Every later render refuses a
        // missing file.
        if (plan.sqlite && spec.env.DB_CLIENT === 'sqlite') spec.env.DB_SQLITE_MISSING = 'create'
      })
      await recordStack(to, plan.version, done, extensions)
      // R2-M-2: keep the pins this replaces with the move, so a rollback puts them back.
      const before = (await db(ENVS).where({ id: envId }).first('extension_pins')) as
        | { extension_pins: unknown }
        | undefined
      const kept = before?.extension_pins == null ? null : String(before.extension_pins)
      await mergeSteps(move.id, (stored) =>
        stored.prev_extension_pins === undefined ? { ...stored, prev_extension_pins: kept } : null
      )
      // What the target runs is now the environment's pin set (Apply now / a later promotion
      // keep these builds; a shared source never read the environment's own pins).
      await db(ENVS)
        .where({ id: envId })
        .update({ extension_pins: JSON.stringify(extensions), updated_at: new Date() })
      log(`the target stack ${to.stack} runs nivaro ${plan.version}`)
    },

    async removeTarget() {
      const l = await load()
      const to = l.to
      if (to.kind === 'shared') return
      if (to.kind === 'docker') {
        await removeStack(to, l.envKey, l.app)
        log(`removed the target stack ${to.stack} (its volumes are kept)`)
        return
      }
      // A GitLab target cannot be removed by the Hub: retire it so it serves and runs nothing.
      // R3-I-1: a retire that fails is never "stopped" — the caller decides (a release undo halts).
      let retired = false
      let why = 'it did not report retired'
      try {
        const link = await targetLink()
        await link.retire(move.id)
        retired = (await link.status()).retired === true
      } catch (err) {
        why = codeOf(err)
      }
      if (!retired)
        throw new MoveStepError(
          'TARGET_NOT_STOPPED',
          `The GitLab target could not be retired (${why}); stop its stack by hand.`
        )
      log('the GitLab target is retired (its pipeline keeps the stack; stop it there)', 'warn')
    },

    async route(a, opts = {}) {
      const l = await load()
      const side = a.side === 'source' ? l.from : l.to
      if (side.kind === 'shared') {
        if (a.op !== 'add_host' && a.op !== 'drop_host')
          throw new MoveStepError('ROUTE_UNSUPPORTED', `A shared deployment does not take ${a.op}.`)
        const router = deps.sharedStackRouter ?? sharedStackRouter
        if (!a.host)
          throw new MoveStepError('ROUTE_UNSUPPORTED', 'A shared route change names no host.')
        await router(side.shared, {
          op: a.op,
          host: a.host,
          moveId: move.id,
          ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {})
        })
        return
      }
      if (side.kind !== 'docker')
        throw new MoveStepError('ROUTE_UNSUPPORTED', 'A GitLab placement is routed by hand.')
      if (a.op === 'remove_stack') return removeStack(side, l.envKey, l.app)
      const want = await runningWant(side)
      // apply_stack (target): the environment's own names plus the per-move name (the Hub keeps
      // reaching it there until release); drop_host (source): none.
      const temp = a.side === 'target' ? await tempHost() : null
      await applyStack(
        side,
        want,
        (spec) => {
          if (a.op === 'drop_host') spec.hostnames = []
          if (a.side === 'target') {
            if (temp && !spec.hostnames.includes(temp)) spec.hostnames = [...spec.hostnames, temp]
            spec.env.HUB_BOOT_MAINTENANCE = String(move.id)
          }
        },
        opts
      )
    },

    async unroute(a) {
      const l = await load()
      const side = a.side === 'source' ? l.from : l.to
      if (side.kind === 'shared') {
        const router = deps.sharedStackRouter ?? sharedStackRouter
        if (!a.host || (a.op !== 'add_host' && a.op !== 'drop_host'))
          throw new MoveStepError('ROUTE_UNSUPPORTED', 'A shared route change names no host.')
        await router(side.shared, {
          op: a.op === 'add_host' ? 'drop_host' : 'add_host',
          host: a.host,
          moveId: move.id
        })
        return
      }
      if (side.kind !== 'docker')
        throw new MoveStepError('ROUTE_UNSUPPORTED', 'A GitLab placement is routed by hand.')
      const want = await runningWant(side)
      if (a.side === 'source') {
        // The source gets its own names back (as before the move).
        await applyStack(side, want, () => undefined)
        return
      }
      // The target goes back to the per-move name only.
      const temp = await tempHost()
      await applyStack(side, want, (spec) => {
        spec.hostnames = temp ? [temp] : []
        spec.env.HUB_BOOT_MAINTENANCE = String(move.id)
      })
    },

    async dropTempHost() {
      const l = await load()
      const temp = await tempHost()
      if (l.to.kind !== 'docker') return null
      const to = l.to
      // Review 2 L5: a target with no per-move name (a publish edge) is applied once more without
      // its boot maintenance, so the released stack never carries this move's marker on.
      if (!temp) {
        await applyStack(to, await runningWant(to), (spec) => {
          delete spec.env.HUB_BOOT_MAINTENANCE
        })
        return null
      }
      const want = await runningWant(to)
      let sent: string[] = []
      await applyStack(to, want, (spec) => {
        // The environment's own names only; the app was released, so no boot maintenance either.
        spec.hostnames = spec.hostnames.filter((h) => h.toLowerCase() !== temp.toLowerCase())
        delete spec.env.HUB_BOOT_MAINTENANCE
        sent = [...spec.hostnames]
      })
      if (sent.some((h) => h.toLowerCase() === temp.toLowerCase()))
        throw new MoveStepError('TEMP_HOST_KEPT', `The stack spec still names ${temp}.`)
      // The edge drops the name once the stack converged; it must stop serving the app there.
      // E2E B3: on the address recorded for it (the public scheme and port kept).
      const probeBase = (await addresses()).target_link_base ?? `https://${temp}`
      const by = now() + TEMP_HOST_GONE_MS
      for (;;) {
        const ctl = new AbortController()
        const timer = setTimeout(() => ctl.abort(), 8_000)
        let served = false
        try {
          const res = await (deps.fetch ?? fetch)(`${probeBase}/api/version`, {
            headers: { Accept: 'application/json' },
            redirect: 'manual',
            signal: ctl.signal
          })
          served = res.status === 200
          void res.body?.cancel().catch(() => {})
        } catch {
          served = false
        } finally {
          clearTimeout(timer)
        }
        if (!served) break
        if (now() >= by)
          throw new MoveStepError(
            'TEMP_HOST_STILL_SERVED',
            `${temp} still serves the app two minutes after the stack dropped it.`
          )
        await sleep(STACK_POLL_MS)
      }
      log(`the per-move name ${temp} is gone from the target stack ${to.stack}`)
      return temp
    },

    async targetKeyFp() {
      const l = await load()
      return l.to.kind === 'shared'
        ? (await clientFor(l.to.shared).appStatus(l.tenantId)).key_fp
        : (await (await targetLink()).sharedReadiness()).key_fp
    },

    async verifyTargetKey() {
      const appKey = await openAppKey(envId)
      if (!appKey)
        throw new MoveStepError('APP_KEY_UNKNOWN', 'The Hub holds no encryption key for this app.')
      const want = keyFingerprint(appKey)
      const got = await ops.targetKeyFp()
      if (!got)
        throw new MoveStepError(
          'APP_KEY_UNKNOWN',
          'The new home holds no encryption key for this app.'
        )
      if (got !== want)
        throw new MoveStepError(
          'APP_KEY_MISMATCH',
          "The new home seals this app's values with another key than the app's own."
        )
      log("the new home seals this app's values with the app's own key")
    },

    async verifyName(expect) {
      const l = await load()
      const origin = originOf(l.baseUrl)
      if (!origin) return false
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 8_000)
      try {
        // Review 2 L6: a cache-buster, so no proxy answers from a copy (the app sends no-store too).
        const bust = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
        const res = await (deps.fetch ?? fetch)(`${origin}/api/version?_=${bust}`, {
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
          redirect: 'manual',
          signal: ctl.signal
        })
        if (res.status !== 200) {
          void res.body?.cancel().catch(() => {})
          return false
        }
        const b = (await res.json().catch(() => null)) as {
          version?: unknown
          shared_deployment?: unknown
          tenant?: unknown
          move_target?: unknown
        } | null
        if (!b || b.version !== expect.version) return false
        // Hub placement (review C1): between two stacks of one environment both answer the
        // same version as a dedicated app. Only the NEW stack reports this move as its own
        // (HUB_BOOT_MAINTENANCE → /api/version move_target): nothing else proves the name moved.
        if (plan.kind === 'between_stacks')
          return b.shared_deployment == null && String(b.move_target ?? '') === String(move.id)
        if (expect.shared === null) return b.shared_deployment == null
        // B3: a shared deployment answers its key and the tenant the name resolved to.
        return b.shared_deployment === expect.shared && b.tenant === l.tenantId
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    },

    async retireSource() {
      const l = await load()
      const from = l.from
      if (from.kind === 'shared') {
        // The list drops the app once the move's step is retire_source (tenants.ts).
        await ops.waitReplicas(from.shared.id)
        return
      }
      // A dedicated source over the address recorded at start (C-2). A Docker source that was
      // reached on its public name has given it up: its stack is removed instead.
      let retired = false
      const a = await addresses()
      if (!a.source_link_public) {
        try {
          await (await sourceLink()).retire(move.id)
          retired = true
        } catch (err) {
          log(`the source could not be retired over its hub link (${codeOf(err)})`, 'warn')
        }
      }
      if (from.kind === 'docker') {
        try {
          await removeStack(from, l.envKey, l.app)
        } catch (err) {
          // Final review moves Minor 4: a source reached on its public name was never retired
          // (it gave that name up); its stack is the only thing left to stop. Say so plainly.
          throw new MoveStepError(
            'SOURCE_NOT_RETIRED',
            `The old Docker stack ${from.stack} could not be removed (${codeOf(err)})${retired ? '' : ' and was never retired'}: remove it now (docker stack rm ${from.stack}); until then a restart of it could run its jobs on the app's database.`
          )
        }
        log(`removed the source stack ${from.stack} (its volumes are kept)`)
        return
      }
      if (!retired)
        throw new MoveStepError(
          'SOURCE_NOT_RETIRED',
          'The GitLab source could not be retired over its hub link; stop it in GitLab.'
        )
    },

    async stopSource() {
      const l = await load()
      const from = l.from
      if (from.kind === 'shared') {
        try {
          await ops.waitReplicas(from.shared.id)
        } catch (err) {
          throw new MoveStepError(
            'OLD_HOME_NOT_STOPPED',
            `Not every replica of the shared deployment ${from.shared.key} has dropped the app yet (${asStepError(err, '').message || 'no answer'}).`
          )
        }
        log(`the shared deployment ${from.shared.key} no longer lists the app`)
        return
      }
      if (from.kind !== 'docker')
        throw new MoveStepError(
          'CANNOT_STOP_OLD_HOME',
          'The Hub cannot stop this old home and prove it stopped (it is not a Docker stack or a shared deployment).'
        )
      // The agent removes the app's services first and the stack's Redis last (0.2.1), so a
      // remove that fails part way never leaves an app process without its freeze.
      let removeFailed = false
      try {
        await removeStack(from, l.envKey, l.app)
      } catch (err) {
        removeFailed = true
        log(`the old Docker stack ${from.stack} was not fully removed (${codeOf(err)})`, 'warn')
      }
      // Review R2-1: proven only when no container of the stack still runs or shuts down,
      // across the swarm (the agent's `tasks_active`, 0.2.1), not only when its services are gone.
      const owner = { app: l.app.key, environment: l.envKey }
      const by = now() + SOURCE_STOP_MS
      for (;;) {
        let left: StackLeftovers | null = null
        try {
          left = await agent.agentLeftovers(from.driver, from.stack, owner)
        } catch {
          left = null
        }
        if (left && typeof left.tasks_active !== 'number')
          throw new MoveStepError(
            'OLD_HOME_NOT_STOPPED',
            `The Hub agent for the old Docker stack ${from.stack} is older than 0.2.1 and cannot report whether its containers have stopped, so the stop is not proven. Update the agent, then Finish again.`
          )
        if (!removeFailed && left && left.services.length === 0 && left.tasks_active === 0) {
          log(`the old Docker stack ${from.stack} is stopped (no container running; volumes kept)`)
          return
        }
        if (removeFailed || now() >= by)
          throw new MoveStepError('OLD_HOME_NOT_STOPPED', partlyStopped(from.stack, left))
        await sleep(STACK_POLL_MS)
      }
    },

    async databaseIdentity(which) {
      const l = await load()
      const side = which === 'source' ? l.from : l.to
      try {
        if (side.kind === 'shared') {
          const r = (await db(ENVS).where({ id: envId }).first('db_ref')) as
            | { db_ref: string | null }
            | undefined
          const id = databaseRecordId(r?.db_ref)
          if (id === null) return null
          const c = await openDatabaseConnection(id)
          const answer = await clientFor(side.shared).dbCheck({
            client: c.engine,
            connection: connectionUrl(c)
          })
          return answer.reachable ? answer.db_identity : null
        }
        const link = which === 'source' ? await sourceLink() : await targetLink()
        return (await link.sharedReadiness()).db_identity
      } catch (err) {
        log(`the ${which}'s database identity could not be read (${codeOf(err)})`, 'warn')
        return null
      }
    },

    async revokeTickets() {
      for (const [key, revoke] of [...tickets]) {
        try {
          await revoke()
          tickets.delete(key)
        } catch (err) {
          log(
            `a transfer ticket could not be revoked (${codeOf(err)}); it expires within 6 h`,
            'warn'
          )
        }
      }
      // R2-M-6: tickets an earlier run of this move minted and never revoked (it died).
      const left = (await readMove(move.id))?.steps.open_tickets ?? []
      for (const sealed of left) {
        let ticket: string | null = null
        try {
          ticket = openSecret(sealed)
        } catch {
          ticket = null
        }
        try {
          if (ticket) await revokeAtSource(ticket)
          await dropSealed(sealed)
        } catch (err) {
          log(
            `an earlier run's transfer ticket could not be revoked (${codeOf(err)}); it expires within 6 h`,
            'warn'
          )
        }
      }
    }
  }
  return ops
}

/** For a run's log: which shared deployments the sides of a move are on (ids), from placements. */
export async function sharedSidesOf(
  move: Pick<HubMoveRow, 'from_placement_id' | 'to_placement_id'>
): Promise<{
  from: number | null
  to: number | null
}> {
  const [from, to] = await Promise.all([
    getPlacement(move.from_placement_id),
    getPlacement(move.to_placement_id)
  ])
  return {
    from: from?.kind === 'shared' ? from.shared_deployment_id : null,
    to: to?.kind === 'shared' ? to.shared_deployment_id : null
  }
}
