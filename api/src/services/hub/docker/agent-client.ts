import { type DockerDriverRow, DriverMisconfiguredError, STACK_NAME_RE } from '../drivers.js'
import { openSecret } from '../secrets.js'
import { type PinnedAnswer, pinHex, pinnedFetch } from './agent-pinned.js'
import {
  AGENT_API_VERSION,
  type AgentFieldError,
  type AgentHealth,
  type StackApplyResult,
  type StackLeftovers,
  type StackRemoveResult,
  type StackRestartResult,
  type StackScaleChange,
  type StackScaleResult,
  type StackSpec,
  type StackStatus,
  type StackSummary
} from './agent-types.js'
import { agentOrigin } from './driver-config.js'

/**
 * The Hub's client for the Hub agent (phase 4, plan "Wire contract"). The agent is the only
 * process that writes to a Docker engine; the API only ever talks to it over this client.
 *
 * Every call: the driver's agent token, opened here for that one call and sent only in the
 * Authorization header; `redirect: 'error'`; a bounded timeout. Errors are AgentError with a
 * code, the HTTP status and the agent's field list — never the token, the URL's query or the
 * agent's body text.
 *
 * A driver with an `agent_fingerprint` (an agent on a machine the Hub built, with a self-signed
 * certificate) is reached through agent-pinned.ts instead of fetch: same answer handling, but
 * the connection trusts exactly the pinned certificate.
 */

export const AGENT_TIMEOUTS = {
  health: 5_000,
  stack: 10_000,
  apply: 300_000,
  restart: 30_000,
  scale: 60_000,
  remove: 120_000
} as const

/** POST /v1/self/update answers at once (202); the agent restarts itself after answering. */
export const SELF_UPDATE_TIMEOUT_MS = 30_000

/** Longest answer body the client reads (a status of a large stack stays far below it). */
const MAX_BODY_BYTES = 4 * 1024 * 1024

const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

export type AgentErrorCode =
  | 'AGENT_UNREACHABLE'
  | 'AGENT_REFUSED'
  | 'AGENT_REDIRECT'
  | 'AGENT_INCOMPATIBLE'
  | 'BAD_STACK_NAME'
  | (string & {})

export class AgentError extends Error {
  code: AgentErrorCode
  /** HTTP status of the agent's answer; 0 when there was none. */
  status: number
  fields?: AgentFieldError[]
  constructor(code: AgentErrorCode, status: number, message: string, fields?: AgentFieldError[]) {
    super(message)
    this.name = 'AgentError'
    this.code = code
    this.status = status
    if (fields?.length) this.fields = fields
  }
  toJSON() {
    return { code: this.code, status: this.status, message: this.message, fields: this.fields }
  }
}

/** What the client needs of a driver: its config and sealed token. */
export type AgentDriver = Pick<DockerDriverRow, 'config' | 'secret'>

export type AgentCall = {
  /** For messages: what was asked ("health", "apply efp-prod"). */
  what: string
  method: 'GET' | 'PUT' | 'POST' | 'DELETE'
  path: string
  query?: Record<string, string>
  body?: unknown
  timeoutMs: number
  /**
   * Agent 0.2.8: the X-Hub-Pull-Auth value of a stack write (private-registry credentials for
   * that request only, services/hub/registries/pull-auth.ts). Never logged or put in a message.
   */
  pullAuth?: string
}

/** Agent 0.2.8: the request header that carries pull credentials (see AgentCall.pullAuth). */
export const PULL_AUTH_HEADER = 'x-hub-pull-auth'

/** Options of a stack write (apply, restart, scale). */
export type StackWriteOptions = { pullAuth?: string | null }

function stackPath(name: string): string {
  if (typeof name !== 'string' || !STACK_NAME_RE.test(name))
    throw new AgentError('BAD_STACK_NAME', 0, 'The stack name is not one the Hub agent accepts')
  return `/v1/stacks/${name}`
}

/** Only `{ field, code }` text pairs survive, at most 50 — no other agent text. */
function cleanFields(raw: unknown): AgentFieldError[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentFieldError[] = []
  for (const f of raw.slice(0, 50)) {
    const field = (f as { field?: unknown } | null)?.field
    const code = (f as { code?: unknown } | null)?.code
    if (typeof field === 'string' && typeof code === 'string')
      out.push({ field: field.slice(0, 200), code: code.slice(0, 64) })
  }
  return out.length ? out : undefined
}

function isRedirectError(err: unknown): boolean {
  const seen = new Set<unknown>()
  let e: unknown = err
  while (e && typeof e === 'object' && !seen.has(e)) {
    seen.add(e)
    const msg = (e as { message?: unknown }).message
    if (typeof msg === 'string' && /redirect/i.test(msg)) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

const isAbort = (err: unknown): boolean => {
  const name = (err as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

/**
 * The answer's JSON, read with a byte count: past MAX_BODY_BYTES the read stops and the body
 * counts as unreadable (undefined), as does a body that is not JSON. A timeout while reading
 * throws (the caller turns it into AGENT_UNREACHABLE).
 */
async function readBody(res: Response | PinnedAnswer): Promise<unknown> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
    await res.body?.cancel().catch(() => undefined)
    return undefined
  }
  if (!res.body) return undefined
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return undefined
      }
      chunks.push(value)
    }
  } catch (err) {
    if (isAbort(err)) throw err
    return undefined
  }
  if (!bytes) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * The driver's pinned certificate fingerprint (64 lower-case hex), or null when it has none. A
 * value that is there but not a `sha256:<64 hex>` fingerprint is refused rather than ignored, so
 * a damaged pin never quietly falls back to another kind of trust.
 */
function driverPin(driver: AgentDriver): string | null {
  const raw = (driver?.config as { agent_fingerprint?: unknown } | undefined)?.agent_fingerprint
  if (raw === undefined || raw === null || raw === '') return null
  const pin = typeof raw === 'string' && /^sha256:[0-9a-f]{64}$/.test(raw) ? pinHex(raw) : null
  if (!pin)
    throw new DriverMisconfiguredError(
      "The Docker driver's agent fingerprint is not a sha256:<64 hex> fingerprint."
    )
  return pin
}

/** One agent call; resolves the parsed 2xx body, or null for a 404 when `notFoundNull`. */
async function call<T>(driver: AgentDriver, c: AgentCall, notFoundNull = false): Promise<T | null> {
  const origin = agentOrigin(driver?.config?.agent_url)
  if (!origin) throw new DriverMisconfiguredError('The Docker driver has no usable agent address.')
  // A location whose certificate stopped matching its pin: nothing is sent until a person has
  // looked (clearSuspension). Refused before any connection, so no token leaves the Hub.
  if ((driver?.config as { suspended?: unknown } | undefined)?.suspended === true)
    throw new AgentError(
      'LOCATION_SUSPENDED',
      0,
      'This AWS location is suspended: its agent certificate changed. Check the machine, then lift the suspension.'
    )
  const pin = driverPin(driver)
  const bearer = () => {
    const token = openSecret(driver.secret)
    if (!token) throw new DriverMisconfiguredError('The Docker driver has no agent token.')
    return token
  }
  return agentRequest<T>({ origin, pin, bearer }, c, notFoundNull)
}

/**
 * Where an agent call goes: the checked origin, the pinned fingerprint (null = plain fetch with
 * normal certificate checks) and the bearer (null only for enrol-mode calls, which have none yet).
 */
export type AgentTarget = {
  origin: string
  pin: string | null
  bearer: (() => string) | null
}

/**
 * One agent call to a target; resolves the parsed 2xx body, or null for a 404 when
 * `notFoundNull`. 401 and 429 read as the Hub's token being refused only when a token was sent;
 * without one the agent's own code stands (enrol mode).
 */
export async function agentRequest<T>(
  target: AgentTarget,
  c: AgentCall,
  notFoundNull = false
): Promise<T | null> {
  const { origin } = target
  const url = new URL(c.path, `${origin}/`)
  for (const [k, v] of Object.entries(c.query ?? {})) url.searchParams.set(k, v)
  const at = `the Hub agent at ${origin}`
  const unreachable = (err: unknown, status: number) =>
    new AgentError(
      'AGENT_UNREACHABLE',
      status,
      isAbort(err)
        ? `${at} did not answer ${c.what} within ${Math.round(c.timeoutMs / 1000)} s`
        : `${at} could not be reached for ${c.what}`
    )

  let res: Response | PinnedAnswer
  try {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (target.bearer) headers.authorization = `Bearer ${target.bearer()}`
    if (c.body !== undefined) headers['content-type'] = 'application/json'
    if (c.pullAuth) headers[PULL_AUTH_HEADER] = c.pullAuth
    const body = c.body === undefined ? undefined : JSON.stringify(c.body)
    res = target.pin
      ? await pinnedFetch(
          url,
          { method: c.method, headers, body, timeoutMs: c.timeoutMs },
          target.pin
        )
      : await fetch(url, {
          method: c.method,
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(c.timeoutMs)
        })
  } catch (err) {
    // Our own refusals (no token, unreadable seal, a pin refusal) pass through; they carry no
    // token either.
    const code = (err as { code?: unknown } | null)?.code
    if (
      err instanceof DriverMisconfiguredError ||
      err instanceof AgentError ||
      (typeof code === 'string' && code.startsWith('HUB_SECRET')) ||
      code === 'HUB_NEEDS_ENCRYPTION_KEY'
    )
      throw err
    if (isRedirectError(err))
      throw new AgentError('AGENT_REDIRECT', 0, `${at} answered ${c.what} with a redirect`)
    throw unreachable(err, 0)
  }

  const status = res.status
  if (status >= 300 && status < 400) {
    await res.body?.cancel().catch(() => undefined)
    throw new AgentError('AGENT_REDIRECT', status, `${at} answered ${c.what} with a redirect`)
  }
  let body: unknown
  try {
    body = await readBody(res)
  } catch (err) {
    throw unreachable(err, status)
  }
  if (target.bearer && (status === 401 || status === 429))
    throw new AgentError(
      'AGENT_REFUSED',
      status,
      status === 401
        ? `${at} refused the Hub's token (${c.what})`
        : `${at} is refusing the Hub for now: too many bad tokens (${c.what})`
    )
  if (status === 404 && notFoundNull) return null
  if (status < 200 || status >= 300) {
    const raw = (body as { code?: unknown } | null)?.code
    const code = typeof raw === 'string' && CODE_RE.test(raw) ? raw : 'AGENT_ERROR'
    const fields = cleanFields((body as { fields?: unknown } | null)?.fields)
    throw new AgentError(code, status, `${at} refused ${c.what}: ${code} (${status})`, fields)
  }
  if (body === undefined || body === null || typeof body !== 'object')
    throw new AgentError(
      'AGENT_INCOMPATIBLE',
      status,
      `${at} answered ${c.what} with something other than the agent's JSON`
    )
  return body as T
}

/** `GET /v1/health` (5 s). Refuses an agent speaking another API version. */
export async function agentHealth(
  driver: AgentDriver,
  opts: { timeoutMs?: number } = {}
): Promise<AgentHealth> {
  const h = (await call<AgentHealth>(driver, {
    what: 'health',
    method: 'GET',
    path: '/v1/health',
    timeoutMs: opts.timeoutMs ?? AGENT_TIMEOUTS.health
  })) as AgentHealth
  if (h.api !== AGENT_API_VERSION) {
    const api = typeof h.api === 'number' || typeof h.api === 'string' ? String(h.api) : 'none'
    throw new AgentError(
      'AGENT_INCOMPATIBLE',
      200,
      `The Hub agent speaks API ${api.slice(0, 16)}; this Hub needs API ${AGENT_API_VERSION}`
    )
  }
  return h
}

/** `GET /v1/stacks/:name` (10 s); null when the agent has no such stack (404). */
export async function agentStack(
  driver: AgentDriver,
  name: string,
  expect?: string
): Promise<StackStatus | null> {
  return call<StackStatus>(
    driver,
    {
      what: `the status of ${name}`,
      method: 'GET',
      path: stackPath(name),
      query: expect ? { expect } : undefined,
      timeoutMs: AGENT_TIMEOUTS.stack
    },
    true
  )
}

/**
 * `GET /v1/stacks/:name/leftovers?app=&environment=` (10 s): every managed object of the stack
 * still there, its services gone or not (a status read answers 404 once no service is left).
 * The agent answers 409 STACK_OWNER_MISMATCH when anything there belongs to another owner.
 */
export async function agentLeftovers(
  driver: AgentDriver,
  name: string,
  owner: { app: string; environment: string }
): Promise<StackLeftovers> {
  return (await call<StackLeftovers>(driver, {
    what: `the leftovers of ${name}`,
    method: 'GET',
    path: `${stackPath(name)}/leftovers`,
    query: { app: owner.app, environment: owner.environment },
    timeoutMs: AGENT_TIMEOUTS.stack
  })) as StackLeftovers
}

/** `PUT /v1/stacks/:name` (300 s): the agent pulls, validates and applies; answers at once (202). */
export async function agentApply(
  driver: AgentDriver,
  name: string,
  spec: StackSpec,
  opts: StackWriteOptions = {}
): Promise<StackApplyResult> {
  return (await call<StackApplyResult>(driver, {
    what: `apply ${name}`,
    method: 'PUT',
    path: stackPath(name),
    body: spec,
    timeoutMs: AGENT_TIMEOUTS.apply,
    ...(opts.pullAuth ? { pullAuth: opts.pullAuth } : {})
  })) as StackApplyResult
}

/**
 * `POST /v1/stacks/:name/restart` (30 s) with the StackSpec the stack runs, freshly rendered
 * (ruling P4-16): the agent renders every service body from it — never from an inspect — and
 * answers 409 SPEC_MISMATCH when the stack does not run that spec (apply it instead).
 */
export async function agentRestart(
  driver: AgentDriver,
  name: string,
  spec: StackSpec,
  opts: StackWriteOptions = {}
): Promise<StackRestartResult> {
  return (await call<StackRestartResult>(driver, {
    what: `restart ${name}`,
    method: 'POST',
    path: `${stackPath(name)}/restart`,
    body: spec,
    timeoutMs: AGENT_TIMEOUTS.restart,
    ...(opts.pullAuth ? { pullAuth: opts.pullAuth } : {})
  })) as StackRestartResult
}

/**
 * `POST /v1/stacks/:name/scale` (60 s, agent 0.2.4) with the StackSpec the stack runs, freshly
 * rendered like a restart's, and the roles to change (replicas and limits only). The agent builds
 * the next spec itself and answers 409 SPEC_MISMATCH when the stack runs neither; the same
 * request again, once applied, answers `already` and writes nothing.
 */
export async function agentScale(
  driver: AgentDriver,
  name: string,
  spec: StackSpec,
  roles: StackScaleChange[],
  opts: StackWriteOptions = {}
): Promise<StackScaleResult> {
  return (await call<StackScaleResult>(driver, {
    what: `scale ${name}`,
    method: 'POST',
    path: `${stackPath(name)}/scale`,
    body: { spec, roles },
    timeoutMs: AGENT_TIMEOUTS.scale,
    ...(opts.pullAuth ? { pullAuth: opts.pullAuth } : {})
  })) as StackScaleResult
}

/** `GET /v1/stacks` (10 s): every stack the agent manages on the swarm. */
export async function agentListStacks(driver: AgentDriver): Promise<StackSummary[]> {
  const r = (await call<{ data?: unknown }>(driver, {
    what: 'the stack list',
    method: 'GET',
    path: '/v1/stacks',
    timeoutMs: AGENT_TIMEOUTS.stack
  })) as { data?: unknown }
  if (!Array.isArray(r.data))
    throw new AgentError('AGENT_INCOMPATIBLE', 200, 'The Hub agent answered no stack list')
  return r.data as StackSummary[]
}

/**
 * `POST /v1/host/reboot` (30 s, agent 0.2.8 with HUB_AGENT_HOST_DIR): asks the host to reboot,
 * compare-and-set on the boot id health reported. Answers 202 at once; the box goes away a moment
 * later. A 404 (an older agent, or no host folder) reads as AGENT_TOO_OLD.
 */
export async function agentHostReboot(
  driver: AgentDriver,
  bootId: string
): Promise<{ rebooting: true; boot_id: string }> {
  try {
    return (await call<{ rebooting: true; boot_id: string }>(driver, {
      what: 'the host reboot',
      method: 'POST',
      path: '/v1/host/reboot',
      body: { confirm: 'reboot', boot_id: bootId },
      timeoutMs: SELF_UPDATE_TIMEOUT_MS
    })) as { rebooting: true; boot_id: string }
  } catch (err) {
    if (err instanceof AgentError && err.status === 404)
      throw new AgentError(
        'AGENT_TOO_OLD',
        404,
        'The Hub agent cannot reboot its host (agent 0.2.8 or newer on a box built with host reboots is needed)'
      )
    throw err
  }
}

/**
 * `PUT /v1/self/images` (agent 0.2.8, a box the Hub built): replaces the image repositories the
 * Hub adds beside the agent's own HUB_AGENT_IMAGES. A 404 reads as AGENT_TOO_OLD.
 */
export async function agentSetImages(
  driver: AgentDriver,
  images: string[]
): Promise<{ images: string[] }> {
  try {
    return (await call<{ images: string[] }>(driver, {
      what: 'the agent image list',
      method: 'PUT',
      path: '/v1/self/images',
      body: { images },
      timeoutMs: SELF_UPDATE_TIMEOUT_MS
    })) as { images: string[] }
  } catch (err) {
    if (err instanceof AgentError && err.status === 404)
      throw new AgentError(
        'AGENT_TOO_OLD',
        404,
        'The Hub agent cannot take a private image list (agent 0.2.8 or newer on a box the Hub built is needed)'
      )
    throw err
  }
}

/**
 * `DELETE /v1/stacks/:name?confirm=<name>&app=<app>&environment=<env>` (120 s); volumes only
 * with `removeVolumes`. The agent refuses 409 STACK_OWNER_MISMATCH unless the stack's labels name
 * this app and environment, so a check-then-delete on the Hub side can never remove another
 * environment's stack.
 */
export async function agentRemove(
  driver: AgentDriver,
  name: string,
  opts: { removeVolumes: boolean; owner: { app: string; environment: string } }
): Promise<StackRemoveResult> {
  const query: Record<string, string> = {
    confirm: name,
    app: opts.owner.app,
    environment: opts.owner.environment
  }
  if (opts.removeVolumes) query.remove_volumes = '1'
  return (await call<StackRemoveResult>(driver, {
    what: `remove ${name}`,
    method: 'DELETE',
    path: stackPath(name),
    query,
    timeoutMs: AGENT_TIMEOUTS.remove
  })) as StackRemoveResult
}

/**
 * `POST /v1/self/update` (30 s, agent 0.2.6): the agent moves its own swarm service, and/or
 * Traefik, to the given `<repo>@sha256:<64 hex>` images and answers 202 `{updating}` at once; it
 * restarts itself a moment later. An agent before 0.2.6 has no such route and answers 404, which
 * reads as AGENT_TOO_OLD (the person updates that box by hand).
 */
export async function agentSelfUpdate(
  driver: AgentDriver,
  body: { agent_image?: string; traefik_image?: string }
): Promise<{ updating: string[] }> {
  try {
    return (await call<{ updating: string[] }>(driver, {
      what: 'the agent update',
      method: 'POST',
      path: '/v1/self/update',
      body,
      timeoutMs: SELF_UPDATE_TIMEOUT_MS
    })) as { updating: string[] }
  } catch (err) {
    if (err instanceof AgentError && err.status === 404)
      throw new AgentError(
        'AGENT_TOO_OLD',
        404,
        'The Hub agent has no self update (agent 0.2.6 or newer is needed)'
      )
    throw err
  }
}

/**
 * `PUT /v1/self/zones` (agent 0.2.7, a box the Hub built): replaces the DNS zones whose apex and
 * names the agent may route beside its host suffixes. A 404 (an older agent, or a hand-run one
 * with self-update off) reads as AGENT_TOO_OLD.
 */
export async function agentSetZones(
  driver: AgentDriver,
  zones: string[]
): Promise<{ zones: string[] }> {
  try {
    return (await call<{ zones: string[] }>(driver, {
      what: 'the agent zones',
      method: 'PUT',
      path: '/v1/self/zones',
      body: { zones },
      timeoutMs: SELF_UPDATE_TIMEOUT_MS
    })) as { zones: string[] }
  } catch (err) {
    if (err instanceof AgentError && err.status === 404)
      throw new AgentError(
        'AGENT_TOO_OLD',
        404,
        'The Hub agent cannot take zones (agent 0.2.7 or newer on a box the Hub built is needed)'
      )
    throw err
  }
}

/** The names a `hostnames[i]` field list points at, from the spec that was sent. */
function fieldHostnames(fields: AgentFieldError[] | undefined, hostnames: string[]): string[] {
  const out: string[] = []
  for (const f of fields ?? []) {
    const m = /^hostnames\[(\d+)\]$/.exec(f.field)
    const h = m ? hostnames[Number(m[1])] : undefined
    if (h && !out.includes(h)) out.push(h)
  }
  return out
}

/**
 * An agent refusal in plain words, for a log line, a deploy row or an answer. Built only from the
 * code, the field list (`{ field, code }` names, never a value) and what the Hub itself sent —
 * never the agent's body text or a token.
 */
export function describeAgentError(
  err: AgentError,
  ctx: { stack?: string; hostnames?: string[]; location?: boolean } = {}
): string {
  const stack = ctx.stack ?? 'the stack'
  const fieldList = () =>
    err.fields?.length ? err.fields.map((f) => `${f.field} (${f.code})`).join(', ') : null
  switch (err.code) {
    case 'HOSTNAME_TAKEN': {
      const names = fieldHostnames(err.fields, ctx.hostnames ?? [])
      return names.length
        ? `another stack on the swarm already routes ${names.join(', ')} — the agent never takes a name from another stack`
        : 'another stack on the swarm already routes one of these names — the agent never takes a name from another stack'
    }
    case 'AGENT_TOO_OLD':
      return ctx.location
        ? 'Update the agent on this AWS location by hand: its agent is older than 0.2.6 and cannot update itself'
        : err.message
    case 'EXPECT_INVALID':
      return 'the agent refused the status check: the spec hash the Hub sent is not one it accepts'
    case 'ENGINE_FORBIDDEN':
      return "the agent's own guard refused the Docker Engine call it built, so nothing was sent to Docker — see the agent's log"
    case 'STACK_NAME_INVALID':
      return `the agent does not accept ${stack} as a stack name`
    case 'STACK_NOT_HUB':
      return `the swarm already runs a stack named ${stack} that the Hub did not create — the agent never changes it`
    case 'STACK_OWNER_MISMATCH':
      return `the stack ${stack} belongs to another Hub app or environment`
    case 'STACK_NOT_FOUND':
      return `the swarm has no stack named ${stack}`
    case 'SPEC_MISMATCH':
      return `${stack} does not run the spec the Hub has on record — the saved settings or pins changed since its last deploy; use Apply now to deploy them`
    case 'SCALE_INVALID': {
      const list = fieldList()
      return `the agent refused the scale${list ? `: ${list}` : ''}`
    }
    case 'SPEC_INVALID': {
      const list = fieldList()
      return `the agent refused the stack spec${list ? `: ${list}` : ''}`
    }
    case 'IMAGE_PULL_FAILED':
      return 'the agent could not pull an image of the stack (the Nivaro image or an extension)'
    case 'EXTENSION_INVALID':
      return 'an extension image does not hold a usable /extension folder — the agent refused it'
    case 'REDIS_NOT_CONFIGURED':
      return 'the stack asks for bundled Redis but the agent has no Redis image configured'
    case 'ENGINE_ERROR':
      return "the Docker engine refused a call the agent made — see the agent's log"
    default:
      return err.message
  }
}
