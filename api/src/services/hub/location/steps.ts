// Hub deploy location (AWS): the build's steps (spec 5.3, 5.7, 5.10 B). run.ts walks them in the
// plan's order; each is idempotent, so a retry or a resume after a crash runs the unfinished one
// again:
//
//   network, edge, database, neon_database, machine
//            one carried change each (origin `location`, shared scope, the build's own typed start
//            covers its confirmation; a step that names its own `connection_id` — the Neon project
//            of a Neon shared database — runs on that connection, every other on the AWS one).
//            The change id is kept in `made.change_ids` BEFORE the change
//            starts, so a retry picks the same change up (runCarriedChange: resume an interrupted
//            or retryably failed one — the engine's create then finds a half-made part by its Hub
//            resource tag instead of making it twice). A change that ended for good is planned
//            again with only the parts still missing: the parts its earlier try made are taken
//            from that change's done steps and handed to the new ops as their resource ids. A
//            create that inserted its row but did not finish (EC2 made the instance, then the
//            wait failed) is re-applied on THAT row (`made.pending`), never planned as a new
//            create: a new row means a new tag and a new client token, so a second instance.
//            Load balancer mode: `edge` first waits, up to 30 minutes, until ACM has ISSUED the
//            certificate the network step asked for (ELB refuses a listener on a certificate still
//            pending validation): CERTIFICATE_NOT_ISSUED when it is not by then (Retry waits
//            again), CERTIFICATE_FAILED at once when ACM gave up on it.
//   wait     reads the agent's certificate fingerprint from the instance console, then asks the
//            agent's health, pinned to it, every 10 s, up to 15 minutes (AGENT_NEVER_ANSWERED,
//            with the console's last lines and the parts made so far).
//   pin      trust on first use, checked: the agent must present exactly the certificate its
//            console printed (PIN_MISMATCH) and still be in enrol mode (AGENT_ALREADY_ENROLLED).
//   enrol    hands the agent the build's token with the one-time code; done once the agent
//            answers the token (ENROL_NOT_TAKEN after 3 minutes).
//   register the Docker driver (pinned, its token sealed) and, with the shared database, its
//            database server record — both tied to the build (location_build_id). An RDS server
//            signs in with the run's master login; a Neon project with its owner login, read from
//            the project's sealed outputs.
//
// Nothing here writes a secret in the clear: the enrol code, the token and the database password
// are opened only for the call that needs them, and run.ts scrubs every text it stores.
//
// Azure locations (Hub program 2, idea #11) walk the same steps: the plan says `provider: 'azure'`,
// the box's address is its public IP's (role `public_ip`), its fingerprint is read from the VM's
// boot diagnostics serial log, its names are `azure_dns`, and its shared database is an Azure
// Database for PostgreSQL server signing in with the run's admin login.

import { createHash } from 'node:crypto'
import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { createServer, HubDbError, validateServerInput } from '../db/servers.js'
import { type AgentDriver, AgentError } from '../docker/agent-client.js'
import { checkDockerConfig, type DockerDriverConfig } from '../docker/driver-config.js'
import { openOutputForCredentialLink, rereadOutputs } from '../providers/engine/bindings.js'
import type { ChangeOrigin, HubActor, PlanRequestOp } from '../providers/engine/contract.js'
import type { CarriedRun } from '../providers/hooks/carried.js'
import { readChange, readResource } from '../providers/store.js'
import { openSecret } from '../secrets.js'
import {
  AGENT_PORT,
  isAzureDb,
  isNeonDb,
  LABELS,
  type LocationPlan,
  type LocationPlanStep,
  resolveStepRefs
} from './plan.js'
import type { LocationDeps } from './run.js'
import { patchLocationBuild } from './store.js'
import type { LocationMade, LocationStepKey } from './types.js'

/** A step's refusal: a stable code, a plain message, and an optional longer note for the step. */
export class LocationStepError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly note?: string
  ) {
    super(message)
    this.name = 'LocationStepError'
  }
}

export interface LocationStepContext {
  buildId: number
  plan: LocationPlan
  made: LocationMade
  /** Writes `made` to the row now (before a change starts, after a part is known). */
  saveMade(): Promise<void>
  actor: HubActor
  deps: LocationDeps
  signal: AbortSignal
}

const POLL_MS = 10_000
const CERT_POLL_MS = 15_000
/** ACM states the certificate never leaves for ISSUED: waiting longer cannot help. */
const CERT_DEAD: ReadonlySet<string> = new Set([
  'FAILED',
  'VALIDATION_TIMED_OUT',
  'REVOKED',
  'EXPIRED',
  'INACTIVE'
])
const ENROL_TAKE_MS = 3 * 60_000
const ENROL_POLL_MS = 5_000
/** An RDS instance can take a while; the change is waited for this long before the step stops. */
const CHANGE_DEADLINE_MS = 60 * 60_000

/** The location's cloud: 'azure' when its plan says so, else AWS. */
export const providerOf = (plan: Pick<LocationPlan, 'provider'> | null | undefined) =>
  plan?.provider === 'azure' ? ('azure' as const) : ('aws' as const)

/**
 * "Elastic IP nvr-east-ip, EC2 instance nvr-east, …": the parts the build has made so far, newest
 * first (the box and its address lead, so a clipped message still names what costs most).
 */
export function madeParts(plan: LocationPlan, made: LocationMade): string[] {
  const out: string[] = []
  for (const s of plan.steps)
    s.ops.forEach((op, i) => {
      const role = s.roles[i]
      if (!role || !made.resources[role] || !op.type) return
      const f = op.fields ?? {}
      const name =
        op.type === 'aws.listener'
          ? `port ${String(f.port)}`
          : op.type === 'aws.acm_certificate'
            ? String(f.domain)
            : String(f.name)
      out.push(`${LABELS[op.type] ?? op.type} ${name}`)
    })
  return out.reverse()
}

const stepOf = (plan: LocationPlan, key: LocationStepKey): LocationPlanStep | undefined =>
  plan.steps.find((s) => s.key === key)

/** SHA-256 (hex) of the build's enrol code: what the boot script carries. */
function enrolHashOf(made: LocationMade): string {
  const code = openSecret(made.enrol_code_sealed ?? null)
  if (!code) throw new LocationStepError('ENROL_CODE_MISSING', 'The build lost its enrol code.')
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

/**
 * The values the plan's cross-step placeholders take: made parts, their provider ids, and the
 * secrets only the step that sends them opens (the database password, the enrol hash).
 */
async function stepValues(ctx: LocationStepContext, key: LocationStepKey) {
  const externalIds: Record<string, string> = {}
  for (const [role, id] of Object.entries(ctx.made.resources)) {
    const row = await readResource(Number(id))
    if (row?.external_id && !row.deleted_at) externalIds[role] = row.external_id
  }
  const secrets: Record<string, string> = {}
  if (key === 'database') {
    const pw = openSecret(ctx.made.db_password_sealed ?? null)
    if (pw) secrets.db_master_password = pw
  }
  // Azure: the throwaway SSH public key the run made (public; never planned, so never hashed).
  if (key === 'machine' && ctx.made.ssh_public_key) secrets.ssh_public_key = ctx.made.ssh_public_key
  // Public addresses by role (an Azure database firewall names the box's public IP).
  const addresses: Record<string, string> = {}
  for (const [role, id] of Object.entries(ctx.made.resources)) {
    if (role !== 'public_ip' && role !== 'elastic_ip') continue
    const row = await readResource(Number(id))
    const f = (row?.observed?.fields ?? {}) as Record<string, unknown>
    const ip = f.ip_address ?? f.public_ip
    if (typeof ip === 'string' && ip) addresses[role] = ip
  }
  return {
    resources: ctx.made.resources,
    externalIds,
    secrets,
    addresses,
    ...(key === 'machine' ? { enrolHash: enrolHashOf(ctx.made) } : {})
  }
}

/**
 * Records the parts change `changeId` made (its done creates) under their roles, and the rows of
 * the creates that did not finish under `made.pending` (the step re-applies those rows).
 */
async function harvest(ctx: LocationStepContext, changeId: number, fallback: Array<string | null>) {
  const row = await readChange(changeId)
  const plan = row?.plan
  if (!row || !plan) return
  const roles = ctx.made.change_roles?.[String(changeId)] ?? fallback
  let changed = false
  row.steps.forEach((st, i) => {
    const src = plan.sources?.[i] ?? i
    const role = roles[src]
    const rid = st?.resourceId ?? plan.resourceIds?.[i] ?? null
    if (!role || !rid || ctx.made.resources[role]) return
    if (st?.status === 'done') {
      ctx.made.resources[role] = Number(rid)
      if (ctx.made.pending?.[role] != null) delete ctx.made.pending[role]
    } else if (ctx.made.pending?.[role] !== Number(rid)) {
      ctx.made.pending = { ...(ctx.made.pending ?? {}), [role]: Number(rid) }
    } else return
    changed = true
  })
  // A role made (by this change or an earlier one) is never pending as well: a stale pending row
  // would be re-applied by a retry and listed as a part by a removal.
  for (const role of Object.keys(ctx.made.pending ?? {}))
    if (ctx.made.resources[role] && ctx.made.pending) {
      delete ctx.made.pending[role]
      changed = true
    }
  if (changed) await ctx.saveMade()
}

/**
 * The pending rows (made.pending) a re-planned step may re-apply, by role: still there, not
 * discarded, of the type the step's op makes. A row a person discarded is planned anew.
 */
async function retryRows(ctx: LocationStepContext, step: LocationPlanStep) {
  const out: Record<string, number> = {}
  for (const [j, role] of step.roles.entries()) {
    const rid = role ? ctx.made.pending?.[role] : undefined
    if (!role || rid == null || ctx.made.resources[role]) continue
    const row = await readResource(Number(rid))
    if (row && !row.deleted_at && row.type === step.ops[j]?.type) out[role] = Number(rid)
  }
  return out
}

/** Refusals a re-applied pending row can hit when something it points at is gone or moved. */
const STALE_REF_CODES: ReadonlySet<string> = new Set([
  'INVALID_FIELDS',
  'PRECONDITION_CHANGED',
  'NOT_FOUND'
])

/**
 * The step error's tail when the re-plan re-applied pending rows and was refused for a ref: the
 * row keeps what its first try was asked for, so a part it points at that is gone blocks every
 * retry. The way out is the row itself: delete it in the Hub (AWS has it), or discard it (AWS
 * never made it; the discard checks), then retry and the step plans a fresh create.
 */
function retryHint(retry: Record<string, number>, code: string): string {
  const ids = Object.values(retry)
  if (!ids.length || !STALE_REF_CODES.has(code)) return ''
  const list = ids.map((id) => `#${id}`).join(', ')
  return ` This retry re-applies what an earlier try started (resource ${list}). If something it points at is gone, delete or discard resource ${list} in the Hub (a discard is refused while AWS has it), then retry.`
}

const isNegRef = (v: unknown): v is { resourceId: number } =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === 1 &&
  typeof (v as { resourceId?: unknown }).resourceId === 'number' &&
  (v as { resourceId: number }).resourceId < 0

/**
 * The step's ops without the creates whose role is already made: a ref to a dropped create
 * becomes the made resource id; the other in-change refs are renumbered.
 *
 * A create whose role has a `retry` row (an earlier try's create that did not finish) becomes a
 * bare update of that row: the engine plans it as a create from the row's own stored fields, on
 * the same row, so the provider call carries the same Hub resource tag and the same client token
 * as the first try (a create here would insert a new row: a second instance while the first one
 * bills). Refs to it become that row's id.
 */
export function withoutMade(
  ops: PlanRequestOp[],
  roles: Array<string | null>,
  made: Record<string, number>,
  retry: Record<string, number> = {}
): { ops: PlanRequestOp[]; roles: Array<string | null> } {
  const map = new Map<number, number>()
  const keep: number[] = []
  ops.forEach((_, j) => {
    const role = roles[j]
    if (role && made[role]) map.set(-(j + 1), made[role])
    else if (role && retry[role] && ops[j].action === 'create') {
      keep.push(j)
      map.set(-(j + 1), retry[role])
    } else {
      keep.push(j)
      map.set(-(j + 1), -keep.length)
    }
  })
  const swap = (v: unknown): unknown => {
    if (isNegRef(v)) return { resourceId: map.get(v.resourceId) ?? v.resourceId }
    if (Array.isArray(v)) return v.map(swap)
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]))
    return v
  }
  return {
    ops: keep.map((j) => {
      const op = ops[j]
      const again = roles[j] ? retry[roles[j] as string] : undefined
      if (again && op.action === 'create') return { action: 'update' as const, resourceId: again }
      return op.fields ? { ...op, fields: swap(op.fields) as Record<string, unknown> } : op
    }),
    roles: keep.map((j) => roles[j])
  }
}

/**
 * One provider step: its carried change on the step's connection (the location's AWS one unless
 * the step names its own), planned (or picked up), started and waited for.
 */
async function awsStep(ctx: LocationStepContext, key: LocationStepKey): Promise<string> {
  const step = stepOf(ctx.plan, key)
  if (!step?.ops.length) return 'Nothing to make in this step.'
  const prior = ctx.made.change_ids[key] ?? null
  // Parts an earlier try made stay; a re-planned change makes only the rest.
  if (prior) await harvest(ctx, prior, step.roles)
  const resolved = resolveStepRefs(step.ops, await stepValues(ctx, key))
  const retry = await retryRows(ctx, step)
  const left = withoutMade(resolved, step.roles, ctx.made.resources, retry)
  if (!left.ops.length) {
    // An earlier try made every part but stopped before it noted the box (its address was not
    // read yet, or the Hub died): note it now, or the later steps would have no machine.
    if (key === 'machine') await noteMachine(ctx)
    return 'Every part of this step is already made.'
  }
  const origin: ChangeOrigin = { kind: 'location', buildId: ctx.buildId }
  const run: CarriedRun = {
    req: {
      connectionId: step.connection_id ?? ctx.plan.input.connection_id,
      scope: 'shared',
      ops: left.ops
    },
    actor: ctx.actor,
    origin,
    changeId: prior,
    onPlanned: async (id) => {
      ctx.made.change_ids[key] = id
      ctx.made.change_roles = { ...(ctx.made.change_roles ?? {}), [String(id)]: left.roles }
      await ctx.saveMade()
    },
    // The person started the build with its plan (every exposure listed); that start is the
    // confirmation of each change it carries.
    confirmed: true,
    signal: ctx.signal,
    sleep: ctx.deps.sleep,
    now: ctx.deps.now,
    deadlineMs: CHANGE_DEADLINE_MS
  }
  const out = await ctx.deps.carried(run)
  if (out.changeId) await harvest(ctx, out.changeId, step.roles)
  if (out.status === 'pending_approval')
    throw new LocationStepError(
      'APPROVAL_PENDING',
      `Resource change #${out.changeId} waits for a Hub administrator's approval; retry once it is approved.`
    )
  if (out.status !== 'applied')
    throw new LocationStepError(
      out.status === 'interrupted' ? 'INTERRUPTED' : out.code,
      `Resource change${out.changeId ? ` #${out.changeId}` : ''} did not apply: ${out.message}${retryHint(retry, out.code)}`
    )
  const missing = step.roles.filter((r): r is string => !!r && !ctx.made.resources[r])
  if (missing.length)
    throw new LocationStepError(
      'PART_MISSING',
      `Resource change #${out.changeId} applied without making: ${missing.join(', ')}.`
    )
  if (key === 'machine') await noteMachine(ctx)
  return `Change #${out.changeId} applied (${left.ops.length} part${left.ops.length === 1 ? '' : 's'}).`
}

/**
 * The instance id and its public address, from the parts the machine step made (AWS: the elastic
 * IP's `public_ip`; Azure: the public IP's `ip_address`, and the VM's ARM id as the instance id).
 */
async function noteMachine(ctx: LocationStepContext): Promise<void> {
  const azure = providerOf(ctx.plan) === 'azure'
  const box = await readResource(Number(ctx.made.resources.instance))
  const eip = await readResource(Number(ctx.made.resources[azure ? 'public_ip' : 'elastic_ip']))
  const ipFields = eip?.observed?.fields as Record<string, unknown> | undefined
  const ip = azure ? ipFields?.ip_address : ipFields?.public_ip
  if (!box?.external_id || typeof ip !== 'string' || !ip)
    throw new LocationStepError(
      'MACHINE_INCOMPLETE',
      azure
        ? 'The virtual machine or its public IP has no address yet; retry the build.'
        : 'The instance or its elastic IP has no address yet; retry the build.'
    )
  ctx.made.instance_id = box.external_id
  ctx.made.elastic_ip = ip
  await ctx.saveMade()
}

const agentOriginOf = (made: LocationMade) => `https://${made.elastic_ip}:${AGENT_PORT}`

/**
 * The box: as the machine step noted it, else read again from the parts it made (a step that
 * finished before the box was noted must never leave the build stuck).
 */
async function machineOf(ctx: LocationStepContext): Promise<{ instanceId: string; ip: string }> {
  if (!ctx.made.instance_id || !ctx.made.elastic_ip) await noteMachine(ctx)
  return { instanceId: ctx.made.instance_id as string, ip: ctx.made.elastic_ip as string }
}

const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code

/** A step's sleep: stops at once when the build's lock is lost (the leg's signal). */
async function pause(ctx: LocationStepContext, ms: number): Promise<void> {
  const stop = () => new LocationStepError('INTERRUPTED', 'The build lock was lost.')
  if (ctx.signal.aborted) throw stop()
  await ctx.deps.sleep(ms)
  if (ctx.signal.aborted) throw stop()
}

/**
 * Load balancer mode, before the edge change: waits until ACM has issued the certificate the
 * network step asked for. Read with DescribeCertificate every 15 s, up to `certDeadlineMs`; a
 * passing read error (retryable) waits on, a refusal fails with its code. Skipped once the HTTPS
 * listener is made (a resumed edge step past it has nothing to wait for).
 */
async function waitCertificate(ctx: LocationStepContext): Promise<string | null> {
  if (ctx.plan.input.tls_mode !== 'load_balancer' || ctx.made.resources.listener_https) return null
  const row = await readResource(Number(ctx.made.resources.certificate))
  const arn = row && !row.deleted_at ? row.external_id : null
  if (!arn)
    throw new LocationStepError(
      'PART_MISSING',
      'The network step made no certificate for the load balancer; retry the build.'
    )
  const { region, connection_id: conn } = ctx.plan.input
  const asked = ctx.plan.steps.flatMap((s) => s.ops).find((o) => o.type === 'aws.acm_certificate')
    ?.fields?.domain
  const domain = typeof asked === 'string' && asked ? asked : 'the location'
  const deadline = ctx.deps.now() + ctx.deps.certDeadlineMs
  for (;;) {
    let status: string | null = null
    try {
      status = await ctx.deps.reads.certificateStatus(conn, region, arn)
    } catch (e) {
      if ((e as { retryable?: unknown } | null)?.retryable !== true) {
        const c = codeOf(e)
        throw new LocationStepError(
          typeof c === 'string' ? c : 'CERTIFICATE_READ_FAILED',
          `The certificate's status could not be read: ${e instanceof Error ? e.message : String(e)}`
        )
      }
    }
    if (status === 'ISSUED') return `Certificate ${domain} issued.`
    if (status && CERT_DEAD.has(status))
      throw new LocationStepError(
        'CERTIFICATE_FAILED',
        `AWS Certificate Manager did not issue the certificate for ${domain} (${status}). Check its validation records in the hosted zone, then remove what was made and build again.`
      )
    if (ctx.deps.now() >= deadline) {
      const minutes = Math.round(ctx.deps.certDeadlineMs / 60_000)
      throw new LocationStepError(
        'CERTIFICATE_NOT_ISSUED',
        `The certificate for ${domain} was still ${status ?? 'not issued'} after ${minutes} minutes. Check its validation records in the hosted zone, then retry: the build waits for it again.`
      )
    }
    await pause(ctx, CERT_POLL_MS)
  }
}

/** The edge step: the certificate's wait, then the step's carried change. */
async function stepEdge(ctx: LocationStepContext): Promise<string> {
  const issued = await waitCertificate(ctx)
  const note = await awsStep(ctx, 'edge')
  return issued ? `${issued} ${note}` : note
}

async function stepWait(ctx: LocationStepContext): Promise<string> {
  const { instanceId } = await machineOf(ctx)
  const { region, connection_id: conn } = ctx.plan.input
  const origin = agentOriginOf(ctx.made)
  const deadline = ctx.deps.now() + ctx.deps.waitDeadlineMs
  const never = async (): Promise<never> => {
    const tail = await ctx.deps.reads
      .consoleTail(conn, region, instanceId, providerOf(ctx.plan))
      .catch(() => '')
    const minutes = Math.round(ctx.deps.waitDeadlineMs / 60_000)
    const parts = madeParts(ctx.plan, ctx.made)
    throw new LocationStepError(
      'AGENT_NEVER_ANSWERED',
      `The agent at ${origin} did not answer within ${minutes} minutes. Made so far: ${parts.join(', ') || 'nothing'}. Retry, or remove what was made.`,
      `The agent at ${origin} did not answer within ${minutes} minutes.${tail ? `\nInstance console (last lines):\n${tail}` : ' The instance console is empty.'}`
    )
  }
  // The certificate the agent made on first boot, as the console printed it.
  while (!ctx.made.fingerprint) {
    let fp: string | null = null
    try {
      fp = await ctx.deps.reads.fingerprint(conn, region, instanceId, providerOf(ctx.plan))
    } catch (e) {
      // Only "nothing printed yet" (and a passing hiccup AWS marks retryable) waits on; a refusal
      // (keys, permissions, two fingerprints) fails at once with its code. run.ts scrubs the text.
      if ((e as { retryable?: unknown } | null)?.retryable !== true) {
        const c = codeOf(e)
        // The boot script printed its failure marker (Azure): stop now, with the console tail.
        if (c === 'BOOT_SCRIPT_FAILED') {
          const tail = await ctx.deps.reads
            .consoleTail(conn, region, instanceId, providerOf(ctx.plan))
            .catch(() => '')
          const parts = madeParts(ctx.plan, ctx.made)
          throw new LocationStepError(
            'BOOT_SCRIPT_FAILED',
            `${e instanceof Error ? e.message : 'The boot script failed.'} Made so far: ${parts.join(', ') || 'nothing'}. Check the console below, then remove what was made and build again.`,
            `${e instanceof Error ? e.message : 'The boot script failed.'}${tail ? `\nMachine console (last lines):\n${tail}` : ''}`
          )
        }
        throw new LocationStepError(
          typeof c === 'string' ? c : 'CONSOLE_READ_FAILED',
          `The instance console could not be read: ${e instanceof Error ? e.message : String(e)}`
        )
      }
    }
    if (fp) {
      ctx.made.fingerprint = fp
      await ctx.saveMade()
      break
    }
    if (ctx.deps.now() >= deadline) await never()
    await pause(ctx, POLL_MS)
  }
  const fp = ctx.made.fingerprint as string
  for (;;) {
    try {
      const h = await ctx.deps.agent.enrolHealth(origin, fp)
      return `The agent answers (${h.mode} mode).`
    } catch (e) {
      // An answer with another certificate is still an answer: the pin step judges it.
      if (codeOf(e) === 'PIN_MISMATCH') return 'The agent answers; its certificate is checked next.'
    }
    if (ctx.deps.now() >= deadline) await never()
    await pause(ctx, POLL_MS)
  }
}

async function stepPin(ctx: LocationStepContext): Promise<string> {
  await machineOf(ctx)
  const fp = ctx.made.fingerprint
  if (!fp) throw new LocationStepError('PIN_MISSING', 'No agent fingerprint was read; retry.')
  const origin = agentOriginOf(ctx.made)
  let h: { mode: 'enrol' | 'normal'; agent_version: string }
  try {
    // Answering at all over the pinned connection proves the agent presents that certificate.
    h = await ctx.deps.agent.enrolHealth(origin, fp)
  } catch (e) {
    if (codeOf(e) === 'PIN_MISMATCH')
      throw new LocationStepError(
        'PIN_MISMATCH',
        `The agent at ${origin} presented a certificate other than the one its console printed (${fp}); nothing was sent to it. Remove this location and build it again.`
      )
    const code = codeOf(e)
    throw new LocationStepError(
      typeof code === 'string' ? code : 'AGENT_UNREACHABLE',
      `The agent at ${origin} did not answer the pinned health check.`
    )
  }
  if (h.mode !== 'enrol')
    throw new LocationStepError(
      'AGENT_ALREADY_ENROLLED',
      `The agent at ${origin} is already enrolled with a token this build never gave it. Remove this location and build it again.`
    )
  return `Pinned ${fp} (agent ${h.agent_version || 'unknown version'}).`
}

/** The driver the build registers (also the pinned, bearer-carrying agent target of enrol). */
async function driverConfig(ctx: LocationStepContext): Promise<DockerDriverConfig> {
  const azure = providerOf(ctx.plan) === 'azure'
  const readZone = azure ? ctx.deps.plan.readAzureZone : ctx.deps.plan.readZone
  const zone = readZone ? await readZone(ctx.plan.input.zone_resource_id) : null
  if (!zone)
    throw new LocationStepError('ZONE_NOT_MANAGED', 'The hosted zone is no longer managed.')
  const domain = zone.domain.trim().toLowerCase().replace(/\.$/, '')
  let edge = ctx.made.elastic_ip ?? null
  if (ctx.plan.input.tls_mode === 'load_balancer') {
    const lb = await readResource(Number(ctx.made.resources.load_balancer))
    const name = (lb?.observed?.fields as Record<string, unknown> | undefined)?.dns_name
    edge = typeof name === 'string' && name ? name : null
    if (!edge)
      throw new LocationStepError('EDGE_MISSING', 'The load balancer has no DNS name yet; retry.')
  }
  const checked = checkDockerConfig({
    agent_url: agentOriginOf(ctx.made),
    dns_mode: azure ? 'azure_dns' : 'route53',
    dns_zone_resource_id: ctx.plan.input.zone_resource_id,
    wildcard_domain: domain,
    edge_target: edge,
    edge_scheme: 'https',
    agent_fingerprint: ctx.made.fingerprint,
    hub_cidrs: ctx.plan.input.hub_cidrs
  })
  if (!checked.ok) throw new LocationStepError(checked.code, checked.message)
  return checked.config
}

async function stepEnrol(ctx: LocationStepContext): Promise<string> {
  await machineOf(ctx)
  const fp = ctx.made.fingerprint as string
  const origin = agentOriginOf(ctx.made)
  const code = openSecret(ctx.made.enrol_code_sealed ?? null)
  const token = openSecret(ctx.made.token_sealed ?? null)
  if (!code || !token)
    throw new LocationStepError('ENROL_CODE_MISSING', 'The build lost its enrol code or token.')
  try {
    // No `files`: the Hub keeps no registry auth or company CA for agents today (only its own RDS
    // CA), so there is nothing to hand over. When it does, send it here; the agent stores it in
    // its state folder and reads it from there after the restart.
    await ctx.deps.agent.enrol(origin, fp, { code, token })
  } catch (e) {
    // A crash after a taken enrol: the agent now refuses a second one; the token check below
    // tells whether it holds ours.
    if (codeOf(e) !== 'ALREADY_ENROLLED') {
      const c = codeOf(e)
      throw new LocationStepError(
        typeof c === 'string' ? c : 'ENROL_FAILED',
        `The agent at ${origin} refused the enrolment${typeof c === 'string' ? ` (${c})` : ''}.`
      )
    }
  }
  const driver: AgentDriver = {
    config: {
      agent_url: origin,
      dns_mode: 'manual',
      wildcard_domain: null,
      edge_target: ctx.made.elastic_ip ?? null,
      agent_fingerprint: fp
    },
    secret: ctx.made.token_sealed ?? null
  }
  const until = ctx.deps.now() + ENROL_TAKE_MS
  for (;;) {
    try {
      const h = await ctx.deps.agent.health(driver)
      return `Enrolled; the agent answers the Hub's token (agent ${h.agent_version}).`
    } catch (e) {
      if (!(e instanceof AgentError) && codeOf(e) === undefined) throw e
    }
    if (ctx.deps.now() >= until)
      throw new LocationStepError(
        'ENROL_NOT_TAKEN',
        `The agent at ${origin} did not take the Hub's token within 3 minutes.`
      )
    await pause(ctx, ENROL_POLL_MS)
  }
}

async function stepRegister(ctx: LocationStepContext): Promise<string> {
  await machineOf(ctx)
  const input = ctx.plan.input
  const config = await driverConfig(ctx)
  const notes: string[] = []
  let driver = (await db('nivaro_hub_drivers')
    .where({ location_build_id: ctx.buildId })
    .first('id')) as { id: number } | undefined
  if (!driver) {
    // One insert with the build id in it: a crash can never leave a driver the retry misses.
    const now = new Date()
    const id = Number(
      await insertReturningId(db, 'nivaro_hub_drivers', {
        kind: 'docker',
        name: input.name,
        config: JSON.stringify(config),
        secret: ctx.made.token_sealed ?? null,
        location_build_id: ctx.buildId,
        created_at: now,
        updated_at: now
      })
    )
    driver = { id }
    notes.push(`Docker driver #${id} "${input.name}"`)
  }
  await patchLocationBuild(ctx.buildId, { driver_id: Number(driver.id) })

  if (isNeonDb(input.shared_database)) notes.push(...(await registerNeonServer(ctx)))
  else if (isAzureDb(input.shared_database)) notes.push(...(await registerAzureServer(ctx)))
  else if (input.shared_database) {
    const rdsId = ctx.made.resources.rds_instance ?? null
    let have = await db('nivaro_hub_db_servers')
      .where({ location_build_id: ctx.buildId })
      .first('id')
    // A server an earlier try made but did not tie to the build yet (it died in between).
    if (!have && rdsId) {
      const loose = await db('nivaro_hub_db_servers')
        .where({ resource_id: rdsId })
        .whereNull('location_build_id')
        .first('id')
      if (loose) {
        await db('nivaro_hub_db_servers')
          .where({ id: loose.id })
          .update({ location_build_id: ctx.buildId })
        have = loose
      }
    }
    if (!have) {
      const rds = stepOf(ctx.plan, 'database')?.ops.find((o) => o.type === 'aws.rds_instance')
      const user = String(rds?.fields?.master_username ?? 'nivaro')
      const password = openSecret(ctx.made.db_password_sealed ?? null)
      if (!password)
        throw new LocationStepError('DB_PASSWORD_MISSING', 'The build lost its database password.')
      try {
        // Through the Databases page's own checks: the login is sealed there, and the name
        // carries the build key, so a rebuilt location of the same display name never collides.
        const checked = validateServerInput({
          name: `${input.name} shared database (${input.key})`,
          engine: 'pg',
          host: '',
          port: null,
          // Provisioned with the RDS master login (spec 5.10 B: "provision mode admin").
          provision_mode: 'automatic',
          // The master login crosses the internet to a public endpoint: the Hub checks the
          // endpoint's certificate against AWS's RDS bundle (HUB_RDS_CA_FILE, db/rds-ca.ts), and
          // apps get verify-full too, with that bundle as DB_SSL_CA (db/connection.ts
          // connectionUrl, stackCaFor).
          ssl_mode: 'verify-full',
          trust_server_cert: false,
          notes: `Shared database of the AWS deploy location ${input.key}.`,
          admin_secret: { user, password },
          resource_id: rdsId
        })
        if (!checked.ok) throw new LocationStepError(checked.code, checked.message)
        const srv = await createServer(checked.row)
        await db('nivaro_hub_db_servers')
          .where({ id: srv.id })
          .update({ location_build_id: ctx.buildId })
        notes.push(`database server #${srv.id}`)
      } catch (e) {
        if (e instanceof HubDbError) throw new LocationStepError(e.code, e.message)
        throw e
      }
    }
  }
  return notes.length ? `Registered ${notes.join(' and ')}.` : 'Already registered.'
}

/**
 * The location's Azure Database for PostgreSQL server record: the server the build made, signing
 * in with the run's admin login (sealed in `made`), verify-full (Azure's certificates chain to
 * public roots). Tied to the build like the RDS one.
 */
async function registerAzureServer(ctx: LocationStepContext): Promise<string[]> {
  const input = ctx.plan.input
  const serverId = ctx.made.resources.postgres_server ?? null
  if (!serverId)
    throw new LocationStepError('DB_SERVER_MISSING', 'The build has no PostgreSQL server yet.')
  let have = await db('nivaro_hub_db_servers').where({ location_build_id: ctx.buildId }).first('id')
  if (!have) {
    const loose = await db('nivaro_hub_db_servers')
      .where({ resource_id: serverId })
      .whereNull('location_build_id')
      .first('id')
    if (loose) {
      await db('nivaro_hub_db_servers')
        .where({ id: loose.id })
        .update({ location_build_id: ctx.buildId })
      have = loose
    }
  }
  if (have) return []
  const pgOp = stepOf(ctx.plan, 'database')?.ops.find((o) => o.type === 'azure.postgres_server')
  const user = String(pgOp?.fields?.admin_login ?? 'nivaro')
  const password = openSecret(ctx.made.db_password_sealed ?? null)
  if (!password)
    throw new LocationStepError('DB_PASSWORD_MISSING', 'The build lost its database password.')
  try {
    const checked = validateServerInput({
      name: `${input.name} shared database (${input.key})`,
      engine: 'pg',
      // Filled from the server's observed address (db/servers.ts, azure.postgres_server).
      host: '',
      port: null,
      provision_mode: 'automatic',
      ssl_mode: 'verify-full',
      trust_server_cert: false,
      notes: `Shared database of the Azure deploy location ${input.key}.`,
      admin_secret: { user, password },
      resource_id: Number(serverId)
    })
    if (!checked.ok) throw new LocationStepError(checked.code, checked.message)
    const srv = await createServer(checked.row)
    await db('nivaro_hub_db_servers')
      .where({ id: srv.id })
      .update({ location_build_id: ctx.buildId })
    return [`database server #${srv.id}`]
  } catch (e) {
    if (e instanceof HubDbError) throw new LocationStepError(e.code, e.message)
    throw e
  }
}

/** The Neon project's owner login (its sealed `user` / `password` outputs); null when unknown. */
async function neonLogin(projectId: number): Promise<{ user: string; password: string } | null> {
  const read = async () => {
    const want = { provider: 'neon', type: 'neon.project' }
    const user = await openOutputForCredentialLink(projectId, { ...want, key: 'user' })
    const password = await openOutputForCredentialLink(projectId, { ...want, key: 'password' })
    return user && password ? { user, password } : null
  }
  const first = await read()
  if (first) return first
  // The create's own output read can miss (Neon still finishing): ask Neon again once.
  const row = await readResource(projectId)
  if (!row || row.deleted_at) return null
  await rereadOutputs(row).catch(() => [])
  return read()
}

/**
 * The location's Neon database server record: the Neon project the build made, signing in with
 * the project's owner login (Neon grants it CREATEDB and CREATEROLE), verify-full (Neon's
 * certificates chain to public roots). Tied to the build in the same way as the RDS server.
 */
async function registerNeonServer(ctx: LocationStepContext): Promise<string[]> {
  const input = ctx.plan.input
  const projectId = ctx.made.resources.neon_project ?? null
  if (!projectId)
    throw new LocationStepError('NEON_PROJECT_MISSING', 'The build has no Neon project yet.')
  let have = await db('nivaro_hub_db_servers').where({ location_build_id: ctx.buildId }).first('id')
  // A server an earlier try made but did not tie to the build yet (it died in between).
  if (!have) {
    const loose = await db('nivaro_hub_db_servers')
      .where({ resource_id: projectId })
      .whereNull('location_build_id')
      .first('id')
    if (loose) {
      await db('nivaro_hub_db_servers')
        .where({ id: loose.id })
        .update({ location_build_id: ctx.buildId })
      have = loose
    }
  }
  if (have) return []
  const login = await neonLogin(Number(projectId))
  if (!login)
    throw new LocationStepError(
      'NEON_LOGIN_MISSING',
      'Neon has not handed out the project’s login yet; retry in a minute.'
    )
  try {
    const checked = validateServerInput({
      name: `${input.name} shared database (${input.key})`,
      engine: 'pg',
      // Filled from the project's `host` output (db/servers.ts resolveNeonBranch).
      host: '',
      port: null,
      provision_mode: 'automatic',
      ssl_mode: 'verify-full',
      trust_server_cert: false,
      notes: `Shared Neon database of the AWS deploy location ${input.key}.`,
      admin_secret: login,
      resource_id: Number(projectId)
    })
    if (!checked.ok) throw new LocationStepError(checked.code, checked.message)
    const srv = await createServer(checked.row)
    await db('nivaro_hub_db_servers')
      .where({ id: srv.id })
      .update({ location_build_id: ctx.buildId })
    return [`database server #${srv.id}`]
  } catch (e) {
    if (e instanceof HubDbError) throw new LocationStepError(e.code, e.message)
    throw e
  }
}

export const LOCATION_STEPS: Record<
  LocationStepKey,
  (ctx: LocationStepContext) => Promise<string>
> = {
  network: (ctx) => awsStep(ctx, 'network'),
  edge: stepEdge,
  database: (ctx) => awsStep(ctx, 'database'),
  neon_database: (ctx) => awsStep(ctx, 'neon_database'),
  machine: (ctx) => awsStep(ctx, 'machine'),
  wait: stepWait,
  pin: stepPin,
  enrol: stepEnrol,
  register: stepRegister
}
