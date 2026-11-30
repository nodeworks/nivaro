import type { HubApp } from '../apps.js'
import type { HubEnvironmentRow } from '../promote-types.js'
import { applyScaleShape, type ScaleShape } from '../scale/shape.js'
import type { StackSpec } from './agent-types.js'
import type { DockerDriverConfig } from './driver-config.js'
import {
  EDGE_TLS_CERT_KEY,
  EDGE_TLS_KEY_KEY,
  edgeTlsAgentProblem,
  edgeTlsCertProblem,
  isEdgeTlsKey
} from './edge-tls.js'
import { type DatabaseRecordEnv, databaseEnvFor, databaseKey } from './stack-env.js'
import { DEFAULT_STACK_FILES, type StackSettingsRow, stackFilesSet } from './stack-settings.js'
import { agentVersionAtLeast, STACK_FILES_AGENT_MIN_VERSION, stackRoles } from './templates.js'

/**
 * The Hub-side StackSpec renderer (Hub phase 4): one environment's stored settings + the version
 * being deployed → the exact spec PUT to the Hub agent. Pure: the caller opens the secrets and the
 * hub token inside the call that sends the spec, and the answer is never logged or stored (it
 * carries those secrets in plain text).
 *
 * The renderer never emits a spec the agent would refuse for its own shape: where the stored
 * settings cannot make one (a hostname the agent cannot route, too many names, a publish edge with
 * no port, a key that is both env and secret) it throws StackRenderError with a code instead.
 * hub-render-agent.test.ts runs the agent's own validator over its output.
 */

export type StackEdge = 'traefik' | 'publish'

export interface RenderStackInput {
  app: HubApp
  env: HubEnvironmentRow
  driver: DockerDriverConfig
  /** The agent's edge mode (GET /v1/health `edge`). */
  edge: StackEdge
  row: StackSettingsRow
  /** The opened settings secrets (openStackSecrets). */
  secrets: Record<string, string>
  /** The environment's opened hub token. */
  hubToken: string
  version: string
  /** <repo>@sha256:<64 hex> */
  image: string
  /** Extension id → <repo>@sha256:<64 hex>. */
  extensions: Record<string, string>
  /** The Hub's own origin (HUB_URL), when it has one. */
  hubPublicUrl: string | null
  /** The environment's phase 3 database record, opened by the run only (never by a plan). */
  database?: DatabaseRecordEnv | null
  /** The target agent's version (GET /v1/health `agent_version`); unknown = no exporter role. */
  agentVersion?: string | null
  /** The target agent keeps uploads on an NFS export (GET /v1/health `volume_nfs`, 0.2.3). */
  agentVolumeNfs?: boolean | null
  /** The target agent sees that export (GET /v1/health `export_mount`); false = cannot deploy. */
  agentExportMount?: boolean | null
  /** Hub scaling: the replicas and limits kept on top of the size template (scale/shape.ts). */
  scale?: ScaleShape | null
  /** The target agent serves stack certificates (GET /v1/health `edge_tls`, 0.2.5). */
  agentEdgeTls?: boolean | null
  /**
   * The secrets are masks (a plan's dry render): the stack certificate's content is not judged,
   * only that both keys are there and the agent can serve one.
   */
  maskedSecrets?: boolean
}

export type StackRenderCode =
  | 'HOSTNAME_INVALID'
  | 'TOO_MANY_HOSTNAMES'
  | 'PUBLISH_PORT_REQUIRED'
  | 'ENV_SECRET_CLASH'
  | 'AGENT_TOO_OLD'
  | 'UPLOADS_FOLDER_NEEDS_NFS'
  | 'EXPORT_MOUNT_MISSING'
  | 'EDGE_TLS_INCOMPLETE'
  | 'EDGE_TLS_INVALID'
  | 'EDGE_TLS_KEY_MISMATCH'
  | 'EDGE_TLS_NAME_NOT_COVERED'
  | 'EDGE_TLS_NAME_OUTSIDE_STACK'
  | 'EDGE_TLS_NEEDS_TRAEFIK'
  | 'EDGE_TLS_NOT_CONFIGURED'
  | 'BUNDLED_DB_PASSWORD_MISSING'
  | 'EXTRA_NAMES_UNSUPPORTED'

export class StackRenderError extends Error {
  code: StackRenderCode
  constructor(code: StackRenderCode, message: string) {
    super(message)
    this.name = 'StackRenderError'
    this.code = code
  }
}

/** Full domains: the first Hub agent that renders `redirect_hostnames` (and takes zones). */
export const REDIRECT_AGENT_MIN_VERSION = '0.2.7'

/** Spec 5.10 C: the first Hub agent that runs a stack's own Postgres (`database: 'bundled'`). */
export const BUNDLED_DB_AGENT_MIN_VERSION = '0.2.6'

/** The agent's cap on hostnames per stack. */
export const MAX_STACK_HOSTNAMES = 10

const NIVARO_ENVIRONMENTS = ['production', 'staging', 'development', 'test']

const noTrailingSlash = (url: string) => url.replace(/\/+$/, '')

/** The agent's DNS-name rule (packages/hub-agent/src/spec.ts isDnsName): ≥ 2 labels, ≤ 253. */
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export function isAgentDnsName(h: string): boolean {
  if (h.length > 253) return false
  const labels = h.split('.')
  return labels.length >= 2 && labels.every((l) => DNS_LABEL_RE.test(l))
}

function baseHost(env: Pick<HubEnvironmentRow, 'base_url'>): string | null {
  try {
    return new URL(env.base_url).hostname.toLowerCase() || null
  } catch {
    return null
  }
}

function addName(out: string[], h: string | null) {
  const name = (h ?? '').trim().toLowerCase()
  if (name && !out.includes(name)) out.push(name)
}

/**
 * Every name an environment claims: its base_url host, its own hostnames and its extra names
 * (full domains: they redirect to the main name), lower-case, each once. Another environment may
 * not route any of them (HOSTNAME_TAKEN).
 */
export function environmentNames(
  env: Pick<HubEnvironmentRow, 'base_url' | 'hostnames'> & { extra_hostnames?: string[] }
): string[] {
  const out: string[] = []
  addName(out, baseHost(env))
  for (const h of env.hostnames) addName(out, h)
  for (const h of env.extra_hostnames ?? []) addName(out, h)
  return out
}

/**
 * The names a stack asks the agent to route: with the traefik edge, base_url's host first then
 * the environment's own names; with the publish edge (ruling P4-14) the base host is left out —
 * hostnames only drive Traefik routing, and a published port has no name.
 */
export function stackHostnames(
  env: Pick<HubEnvironmentRow, 'base_url' | 'hostnames'>,
  edge: StackEdge = 'traefik'
): string[] {
  const out: string[] = []
  if (edge === 'traefik') addName(out, baseHost(env))
  for (const h of env.hostnames) addName(out, h)
  return out
}

/**
 * Full domains: the extra names a stack redirects to its main name (the environment's extra
 * names, lower-case, each once, none of the names the stack serves).
 */
export function redirectHostnames(
  env: Pick<HubEnvironmentRow, 'base_url' | 'hostnames'> & { extra_hostnames?: string[] },
  edge: StackEdge = 'traefik'
): string[] {
  const served = stackHostnames(env, edge)
  const out: string[] = []
  for (const h of env.extra_hostnames ?? []) {
    const name = h.trim().toLowerCase()
    if (name && !served.includes(name) && !out.includes(name)) out.push(name)
  }
  return out
}

export function renderStackSpec(input: RenderStackInput): StackSpec {
  const { env: environment, row, edge } = input
  const roles = applyScaleShape(
    stackRoles(input.version, row.size, input.agentVersion),
    input.scale
  )
  const base = noTrailingSlash(environment.base_url)

  const hostnames = stackHostnames(environment, edge)
  const badName = hostnames.find((h) => !isAgentDnsName(h))
  if (badName !== undefined) {
    throw new StackRenderError(
      'HOSTNAME_INVALID',
      `${badName} is not a DNS name the agent can route (at least two labels: a–z, 0–9, -).`
    )
  }
  if (hostnames.length > MAX_STACK_HOSTNAMES) {
    throw new StackRenderError(
      'TOO_MANY_HOSTNAMES',
      `A stack routes at most ${MAX_STACK_HOSTNAMES} names (the base URL's host included).`
    )
  }
  if (edge === 'publish' && row.publish_port == null) {
    throw new StackRenderError(
      'PUBLISH_PORT_REQUIRED',
      'The agent publishes stacks on a port: set publish_port in the stack settings.'
    )
  }

  const database = databaseEnvFor(environment, row.settings, input.secrets, input.database ?? null)
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(row.settings)) if (!databaseKey(k)) env[k] = v
  Object.assign(env, database.env)
  if (env.TRUST_PROXY === undefined) env.TRUST_PROXY = '1'
  env.PUBLIC_URL = base
  env.ADMIN_URL = base
  env.NIVARO_ENVIRONMENT = NIVARO_ENVIRONMENTS.includes(environment.key) ? environment.key : 'other'
  env.MIGRATION_SAFE_MODE = 'true'
  env.NODE_ENV = 'production'
  if (input.hubPublicUrl) env.HUB_URL = noTrailingSlash(input.hubPublicUrl)

  const secrets: Record<string, string> = {}
  for (const [k, v] of Object.entries(input.secrets))
    if (!databaseKey(k) && !isEdgeTlsKey(k)) secrets[k] = v
  Object.assign(secrets, database.secrets)
  secrets.HUB_TOKEN = input.hubToken

  const clash = Object.keys(secrets).find((k) => Object.hasOwn(env, k))
  if (clash !== undefined) {
    throw new StackRenderError(
      'ENV_SECRET_CLASH',
      `${clash} is both an env value and a secret: remove the secret (the Hub sets ${clash}).`
    )
  }

  const spec: StackSpec = {
    owner: { app: input.app.key },
    environment: environment.key,
    image: input.image,
    roles,
    env,
    secrets,
    hostnames,
    redis: row.redis,
    extensions: { ...input.extensions }
  }
  // Spec 5.10 C: the stack's own Postgres. Sent only for a bundled record, so every other stack
  // gets exactly the spec (and hash) it had.
  if (input.database?.bundled) {
    if (!agentVersionAtLeast(input.agentVersion, BUNDLED_DB_AGENT_MIN_VERSION))
      throw new StackRenderError(
        'AGENT_TOO_OLD',
        `A database on the box needs Hub agent ${BUNDLED_DB_AGENT_MIN_VERSION} or later.`
      )
    if (!secrets.DB_PASSWORD)
      throw new StackRenderError(
        'BUNDLED_DB_PASSWORD_MISSING',
        'A database on the box needs the stack secret DB_PASSWORD.'
      )
    spec.database = 'bundled'
  }
  // Full domains (agent 0.2.7): the environment's extra names answer 301 to the main name over
  // https. Sent only when there are some, so every other stack keeps its spec (and hash).
  const redirects = redirectHostnames(environment, edge)
  if (redirects.length) {
    const badExtra = redirects.find((h) => !isAgentDnsName(h))
    if (badExtra !== undefined)
      throw new StackRenderError(
        'HOSTNAME_INVALID',
        `${badExtra} is not a DNS name the agent can route (at least two labels: a–z, 0–9, -).`
      )
    if (hostnames.length + redirects.length > MAX_STACK_HOSTNAMES)
      throw new StackRenderError(
        'TOO_MANY_HOSTNAMES',
        `A stack routes at most ${MAX_STACK_HOSTNAMES} names (extra names included).`
      )
    const why = extraNamesProblem(environment.base_url, edge)
    if (why) throw new StackRenderError('EXTRA_NAMES_UNSUPPORTED', why)
    if (!agentVersionAtLeast(input.agentVersion, REDIRECT_AGENT_MIN_VERSION))
      throw new StackRenderError(
        'AGENT_TOO_OLD',
        `Extra names that redirect to the main name need Hub agent ${REDIRECT_AGENT_MIN_VERSION} or later (this one runs ${input.agentVersion ?? 'an unknown version'}): update the agent first.`
      )
    spec.redirect_hostnames = redirects
  }
  // The agent takes a published port only on the publish edge.
  if (edge === 'publish' && row.publish_port != null) spec.publish_port = row.publish_port

  // Gap G-D (agent 0.2.5): the stack's own certificate (an ACME certificate bound to the stack
  // secrets EDGE_TLS_CERT + EDGE_TLS_KEY) goes as `edge_tls`, never as app secrets. Sent only when
  // bound, so every other stack gets exactly the spec (and hash) it had.
  const cert = input.secrets[EDGE_TLS_CERT_KEY]
  const key = input.secrets[EDGE_TLS_KEY_KEY]
  if (cert !== undefined || key !== undefined) {
    if (!cert || !key)
      throw new StackRenderError(
        'EDGE_TLS_INCOMPLETE',
        `A stack certificate needs both ${EDGE_TLS_CERT_KEY} and ${EDGE_TLS_KEY_KEY}: bind the certificate's fullchain and private_key, or remove the one that is set.`
      )
    const agent = edgeTlsAgentProblem({
      agent_version: input.agentVersion ?? null,
      edge,
      ...(input.agentEdgeTls != null ? { edge_tls: input.agentEdgeTls } : {})
    })
    if (agent) throw new StackRenderError(agent.code, agent.message)
    const bad = input.maskedSecrets ? null : edgeTlsCertProblem(cert, key, hostnames)
    if (bad) throw new StackRenderError(bad.code, bad.message)
    if (spec.redirect_hostnames)
      throw new StackRenderError(
        'EXTRA_NAMES_UNSUPPORTED',
        "Extra names redirect through the edge's own certificates: a stack certificate (EDGE_TLS_CERT) does not cover them. Remove the extra names or the stack certificate."
      )
    spec.edge_tls = { cert, key }
  }

  // L3: an agent with uploads on an NFS export that cannot see the export refuses every stack
  // (EXPORT_MOUNT_MISSING): say so in the plan, not only when the run reaches the agent.
  if (input.agentVolumeNfs === true && input.agentExportMount === false) {
    throw new StackRenderError(
      'EXPORT_MOUNT_MISSING',
      'The Hub agent keeps uploads on an NFS export but does not see the export (HUB_AGENT_VOLUME_EXPORT_MOUNT): mount it into the agent first.'
    )
  }

  // Where the files sit (agent 0.2.3): sent only when set, so an older agent and every stack
  // that uses none get exactly the spec (and hash) they had.
  const files = row.files ?? DEFAULT_STACK_FILES
  if (stackFilesSet(files)) {
    if (!agentVersionAtLeast(input.agentVersion, STACK_FILES_AGENT_MIN_VERSION)) {
      throw new StackRenderError(
        'AGENT_TOO_OLD',
        `The stack's file settings (uploads folder, files sub-folder, run as uid 1000) need Hub agent ${STACK_FILES_AGENT_MIN_VERSION} or later.`
      )
    }
    if (files.uploads_folder !== null && input.agentVolumeNfs !== true) {
      throw new StackRenderError(
        'UPLOADS_FOLDER_NEEDS_NFS',
        `The uploads folder ${files.uploads_folder} is a folder on an NFS export, but the agent keeps no uploads on one (set an NFS device in HUB_AGENT_VOLUME_OPTS_FILE).`
      )
    }
    if (files.uploads_folder !== null) spec.uploads_folder = files.uploads_folder
    if (files.files_subfolder !== null) spec.files_subfolder = files.files_subfolder
    if (files.run_as === 'app') spec.run_as = 'app'
  }
  return spec
}

export type HostnameProblemCode =
  | 'HOSTNAME_INVALID'
  | 'HOSTNAME_NOT_UNDER_WILDCARD'
  | 'HOSTNAME_NOT_ALLOWED'
  | 'TOO_MANY_HOSTNAMES'
  | 'HOSTNAME_TAKEN'

export interface HostnameProblem {
  code: HostnameProblemCode
  /** null for a problem with the whole list (TOO_MANY_HOSTNAMES). */
  hostname: string | null
  message: string
}

export interface HostnameCheckOptions {
  /** Names every OTHER Hub environment claims (environmentNames of each). */
  taken?: Iterable<string>
  /** The agent's host_suffixes (GET /v1/health), traefik edge only. */
  hostSuffixes?: readonly string[]
  edge?: StackEdge
  /**
   * Full domains, an AWS deploy location whose agent takes the Hub's zones (0.2.7): a name equal
   * to one of these or under it passes the wildcard and host-suffix rules (the Hub tells the
   * agent the zone before it deploys).
   */
  zones?: readonly string[]
}

/** Full domains: why extra names cannot redirect here (null = they can). */
export function extraNamesProblem(baseUrl: string, edge: StackEdge): string | null {
  if (edge !== 'traefik')
    return 'Extra names need the traefik edge: a published port has no names to redirect.'
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return 'The environment has no base URL to redirect extra names to.'
  }
  if (u.protocol !== 'https:' || (u.port && u.port !== '443'))
    return `Extra names redirect to https://<main name> on port 443: ${u.origin} is not that.`
  return null
}

function inZone(name: string, zones: readonly string[] | undefined): boolean {
  return !!zones?.some((z) => name === z || name.endsWith(`.${z}`))
}

function underSuffix(h: string, suffix: string): boolean {
  const s = suffix.startsWith('.') ? suffix.toLowerCase() : `.${suffix.toLowerCase()}`
  return s.length > 1 && h.length > s.length && h.endsWith(s)
}

/**
 * Why a stack's names cannot be routed, with codes: the agent's DNS-name rule
 * (HOSTNAME_INVALID: `a_b.x`, trailing dots, one label), at most 10 names, automatic DNS only
 * under `.<wildcard_domain>`, the agent's host_suffixes on the traefik edge, and no name another
 * Hub environment already claims (HOSTNAME_TAKEN).
 */
export function hostnameRefusals(
  hostnames: string[],
  driver: DockerDriverConfig,
  opts: HostnameCheckOptions = {}
): HostnameProblem[] {
  const edge = opts.edge ?? 'traefik'
  const taken = new Set([...(opts.taken ?? [])].map((h) => h.trim().toLowerCase()))
  const out: HostnameProblem[] = []
  const names: string[] = []
  for (const h of hostnames) addName(names, h)
  if (names.length > MAX_STACK_HOSTNAMES) {
    out.push({
      code: 'TOO_MANY_HOSTNAMES',
      hostname: null,
      message: `A stack routes at most ${MAX_STACK_HOSTNAMES} names (the base URL's host included).`
    })
  }
  const wildcard =
    (driver.dns_mode === 'automatic' ||
      driver.dns_mode === 'route53' ||
      driver.dns_mode === 'cloudflare' ||
      driver.dns_mode === 'azure_dns') &&
    driver.wildcard_domain
      ? driver.wildcard_domain.toLowerCase()
      : null
  for (const name of names) {
    if (!isAgentDnsName(name)) {
      out.push({
        code: 'HOSTNAME_INVALID',
        hostname: name,
        message: `${name} is not a DNS name the agent can route (at least two labels: a–z, 0–9, -).`
      })
      continue
    }
    const zoned = inZone(name, opts.zones)
    if (wildcard && !zoned && !underSuffix(name, wildcard)) {
      out.push({
        code: 'HOSTNAME_NOT_UNDER_WILDCARD',
        hostname: name,
        message: `${name} is not under ${wildcard}: automatic DNS only serves names ending in .${wildcard}`
      })
    }
    if (
      edge === 'traefik' &&
      opts.hostSuffixes &&
      !zoned &&
      !opts.hostSuffixes.some((s) => underSuffix(name, s))
    ) {
      out.push({
        code: 'HOSTNAME_NOT_ALLOWED',
        hostname: name,
        message: `${name} is outside the agent's allowed domains (${opts.hostSuffixes.join(', ')}).`
      })
    }
    if (taken.has(name)) {
      out.push({
        code: 'HOSTNAME_TAKEN',
        hostname: name,
        message: `${name} already belongs to another Hub environment.`
      })
    }
  }
  return out
}

/** hostnameRefusals as readable lines (the planner's `hostnameProblems: string[]`). */
export function hostnameProblems(
  hostnames: string[],
  driver: DockerDriverConfig,
  opts: HostnameCheckOptions = {}
): string[] {
  return hostnameRefusals(hostnames, driver, opts).map((p) => p.message)
}
