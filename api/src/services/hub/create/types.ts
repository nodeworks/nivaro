// Shapes of an app creation (phase 3): what the Create app panel sends, the facts the Hub
// gathers about it (gather.ts), the preview the planner builds from both (plan.ts) and the
// per-environment step list the creation runner walks (Task 9). Types only, plus STEP_ORDER.
//
// Nothing here holds a secret except CreateAppInput.signin.client_secret, which the planner
// never copies into the plan: a CreationPlan carries names only (no passwords, tokens or CI
// variable values) and may be answered as it is.
import type { ChecklistItem } from '../db/checklist.js'
import type { HubDbEngine } from '../db/connection.js'
import type { HubDatabase } from '../db/databases.js'
import type { HubDbServerRow } from '../db/servers.js'
import type { AgentHealth } from '../docker/agent-types.js'
import type { StackSettingsInput } from '../docker/stack-settings.js'
import type { DockerDriverRow } from '../drivers.js'
import type { SharedDeployment } from '../shared/store.js'
import type { HubTargetRow } from './targets.js'

/**
 * Where a created app goes (gap `create`, 0.3.215): a GitLab target (the deploy repository and its
 * pipeline, phase 3), a Docker driver (the Hub agent deploys the stack itself, phase 4's stack
 * path) or a shared deployment (the app is placed on it, phase 6's place-shared).
 */
export type CreationKind = 'gitlab' | 'docker' | 'shared' | 'github'

/** A Docker creation's stack settings, the same for every environment (publish port aside). */
export interface DockerStackInput {
  size?: string
  redis?: string
  /** Plain settings (KEY: value). The creation sets OIDC_* and the database itself. */
  settings?: Record<string, string>
  /** Secrets (KEY: value); a preview sends the mask. SESSION_SECRET / ENCRYPTION_KEY: generated. */
  secrets?: Record<string, string>
  /** Extension id → <repo>@sha256:<64 hex>: the images must be in the agent's allow-list. */
  extension_pins?: Record<string, string>
  /**
   * `bundled` = every environment that names no database of its own gets a Postgres service in its
   * stack (DatabaseChoice `bundled`; AWS deploy locations only, agent 0.2.6).
   */
  database?: 'bundled'
  /**
   * #15 (Hub agent 0.2.8): a private image repository the stacks run instead of the Hub image,
   * such as `registry.example.com/group/app`. Must be on the driver's private-registry list; the
   * version's digest is read from that registry. Absent = the Hub image.
   */
  image_repository?: string
}

/**
 * Where an environment's database lives (spec 5.10). On an AWS deploy location: the app's own RDS
 * instance in the location's network (A), the location's shared RDS (B) or a Postgres service in
 * the stack on the box (C). `server` = a database server the Hub records, anywhere (the old
 * `database: { server_id }` shape means the same).
 */
export type DatabaseChoice =
  | { kind: 'rds_own'; instance_class: string; storage_gb: number }
  | { kind: 'rds_shared' }
  | { kind: 'bundled' }
  | { kind: 'server'; db_server_id: number }

/**
 * An environment's database choice: its own `database_choice`, else the stack's `database:
 * 'bundled'` when the environment names no database either; null = the `database` field decides
 * (the shape before choices). Shape only (the planner checks the values): an unknown kind is
 * answered as `{ kind: 'bad' }`.
 */
export function databaseChoiceOf(
  env: unknown,
  input?: unknown
): DatabaseChoice | { kind: 'bad' } | null {
  const e = (env && typeof env === 'object' ? env : {}) as {
    database_choice?: unknown
    database?: unknown
  }
  const raw = e.database_choice
  if (raw === undefined || raw === null) {
    const t = (input as { target?: { kind?: unknown; stack?: { database?: unknown } } } | null)
      ?.target
    if (
      t &&
      typeof t === 'object' &&
      t.kind === 'docker' &&
      t.stack?.database === 'bundled' &&
      (e.database === undefined || e.database === null)
    )
      return { kind: 'bundled' }
    return null
  }
  const c = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  switch (c.kind) {
    case 'rds_own':
      return {
        kind: 'rds_own',
        instance_class: typeof c.instance_class === 'string' ? c.instance_class.trim() : '',
        storage_gb: typeof c.storage_gb === 'number' ? c.storage_gb : Number.NaN
      }
    case 'rds_shared':
      return { kind: 'rds_shared' }
    case 'bundled':
      return { kind: 'bundled' }
    case 'server':
      return { kind: 'server', db_server_id: Number(c.db_server_id) }
    default:
      return { kind: 'bad' }
  }
}

export type CreateTargetInput =
  | { kind: 'gitlab'; id: number }
  /** Task 11a: a GitHub target (github-target.ts); its repository is a provider resource. */
  | { kind: 'github'; id: number }
  | { kind: 'docker'; driver_id: number; stack?: DockerStackInput }
  | { kind: 'shared'; shared_id: number; pool_max?: number }

export interface CreateAppInput {
  key: string
  name: string
  owners: string[]
  first_admin: { email: string; first_name?: string; last_name?: string }
  /** A GitLab target (the phase-3 form); `target` names any kind and wins. */
  target_id?: number
  target?: CreateTargetInput
  /** Shared: the deployment's version (blank = it); GitLab / Docker: the release installed. */
  version: string
  /** Shared: extension ids the deployment loads. GitLab / Docker: none (Docker pins them). */
  extensions?: string[]
  /** Hub enhancement 24: a template from the library to install after the first admin. */
  template_id?: number | null
  /** Shared: optional (an app on a shared deployment signs in with the deployment's OIDC). */
  signin?: { issuer: string; client_id: string; client_secret: string }
  environments: Array<{
    key: string
    hostname?: string | null
    /**
     * Full domains: up to 4 extra names that answer 301 to the main name over https (Docker
     * deploy locations, agent 0.2.7). On an AWS location each sits in a zone the Hub manages.
     */
    extra_hostnames?: string[] | null
    /** Docker, published-port edge: the port this environment's stack is published on. */
    publish_port?: number | null
    /**
     * The server (and the names) or existing row the database is on. With a `database_choice`
     * other than `server` it is optional and only its names are read (database_name, login_name).
     */
    database?:
      | { server_id: number; database_name?: string; login_name?: string }
      | { database_id: number }
      | { database_name?: string; login_name?: string }
    /** Spec 5.10: where the database lives (absent = `database` decides). */
    database_choice?: DatabaseChoice
    /**
     * loccost: the admin's production flag written with the environment (true / false; absent =
     * automatic). `false` is how an app is created on a spot deploy location, which never
     * carries production.
     */
    production?: boolean | null
    /**
     * Task 11a: parts the Hub makes for this environment through a provider connection (a Vercel
     * project, an Auth0 application, a Route 53 record, an RDS instance) — provider-step.ts.
     * Field values may hold a secret: the list is sealed at the start, never answered.
     */
    providers?: Array<{ connection_id: number; type: string; fields?: Record<string, unknown> }>
  }>
}

export interface CreationFacts {
  /** An app with this key exists already. */
  keyTaken: boolean
  /** Owner ids that name no person (malformed ids included). */
  unknownOwners: string[]
  target: HubTargetRow | null
  servers: Record<number, HubDbServerRow>
  /** Database rows named by `{ database_id }` (masked answers). */
  existing: Record<number, HubDatabase>
  /** Every database the Hub records: host + name. */
  recordedNames: Array<{ host: string; database_name: string }>
  /**
   * Every hostname and base_url host of every existing environment, plus the Hub's own
   * hostnames (hubOwnHostnames). Lower case.
   */
  takenHostnames: string[]
  /** stackName() of every existing environment whose keys are creatable keys. */
  takenStackNames: string[]
  /** `${server_id}:${database}` → databaseExists on an automatic server ('unreachable' on failure). */
  serverHas: Record<string, boolean | 'unreachable'>
  projectExists: boolean | 'unreachable'
  digest: string | 'present' | null
  slimDigest: string | 'present' | null
  /** ENCRYPTION_KEY is usable (the creation seals tokens, the OIDC secret and connections). */
  encryptionKey: boolean
  /** The origin apps are told as HUB_URL: deployment-mode.ts hubPublicOrigin() (ruling X-5). */
  hubUrl: string | null
  /** Full domains: the person planning is a Hub administrator; absent = not known. */
  actorIsAdmin?: boolean
  /** Where the input sends the app (creationKindOf; the planner reads the input itself). */
  kind?: CreationKind
  docker?: DockerCreationFacts
  shared?: SharedCreationFacts
  /**
   * Task 11a: the hosted zone of a route53 target / Docker driver (dns-route53.ts route53Zone);
   * absent when the names are not made in Route 53.
   */
  dnsZone?: { ok: boolean; message?: string }
  /** Task 11a: a GitHub creation's target and what stops it (github-target.ts). */
  github?: {
    target: import('./github-target.js').HubGithubTargetRow | null
    problem: string | null
  }
}

/** What the Hub agent and the Hub say about a Docker creation (gather.ts, bounded looks). */
export interface DockerCreationFacts {
  driver: DockerDriverRow | null
  /** GET /v1/health; null when the agent did not answer (agentState says how). */
  health: AgentHealth | null
  agentState: 'ok' | 'unreachable' | 'refused' | 'incompatible' | 'not_asked'
  /** The repository the stack runs (hubImage(), or #15 the request's private repository). */
  imageRepo: string
  /** #15: whether the agent takes imageRepo (its own list, or the driver's on a box the Hub built). */
  imageAllowed?: boolean
  /** #15: the private repository is not on the driver's private-registry list (the sentence). */
  registryProblem?: string | null
  /** #15: the agent is older than 0.2.8 and these private images need it (the sentence). */
  pullAgentProblem?: string | null
  /** Planned stack name → what the agent holds under it ('none' = free). */
  stacks: Record<string, 'none' | 'hub' | 'other' | 'unknown'>
  /** Stack names other placements of this driver deploy. */
  placementStacks: string[]
  /** Publish ports the stack settings of this driver's other environments hold (review L3). */
  takenPorts?: number[]
  /** AWS deploy location rules (location-rules.ts); null/absent = a plain Docker driver. */
  location?: import('./location-rules.js').LocationRules | null
  /** The stack settings, checked like a Stack panel save (values sealed; never answered). */
  settings: { ok: true; row: StackSettingsInput } | { ok: false; code: string; message: string }
  /** Secret keys the input carries a value for (a preview's masks count). */
  secretKeys: string[]
}

export interface SharedCreationFacts {
  deployment: SharedDeployment | null
  /** Σ pool_max the deployment's placements in use take. */
  poolUsed: number
  /** Explicit names the deployment's newest successful run routed (beside its pattern). */
  routed: string[]
  /** loccost: the deployment's stack runs on this spot location (no production there). */
  spotLocation?: string
}

export interface CreationBlocker {
  code: string
  text: string
  env?: string
}

export interface CreationPlanDatabase {
  /**
   * automatic / manual: on a recorded server (the location's shared RDS included); `rds` = on the
   * app's own RDS instance the providers step makes first; `bundled` = a Postgres service in the
   * stack on the box (no managed backups).
   */
  mode: 'automatic' | 'manual' | 'existing' | 'rds' | 'bundled'
  server_name: string | null
  database_name: string
  login_name: string | null
  engine: HubDbEngine
  checklist: ChecklistItem[] | null
  /** An existing database whose last check found a Nivaro install (its ledger). */
  holds_nivaro?: { migrations: number | null; last_migration: string | null }
  /** Mode `rds`: the app's own instance the providers step makes. */
  rds?: { instance_class: string; storage_gb: number }
}

export interface CreationPlanEnvironment {
  key: string
  position: number
  hostname: string | null
  base_url: string | null
  dns_mode: 'automatic' | 'manual'
  ticket: string | null
  redirect_uri: string | null
  branch: string
  source_branch: string
  /** The swarm stack (`<app>--<env>`, hashed past 40 characters); null when the keys are bad. */
  stack_name: string | null
  /** loccost: the production flag the environment is created with (absent = automatic). */
  production?: boolean
  /** Docker: the stack's size and Redis mode, and its published port on a publish edge. */
  stack?: { size: string; redis: string; publish_port: number | null }
  /** Task 11a: the provider parts the providers step makes (types and connections only). */
  providers?: Array<{ type: string; connection_id: number }>
  /** Task 11a: the name is a Route 53 record the providers step makes (DNS mode route53). */
  dns_record?: boolean
  /** Full domains: the extra names that redirect to `hostname` (each gets its record too). */
  extra_hostnames?: string[]
  /** Shared: the database connections this environment may hold on the deployment. */
  pool_max?: number
  database: CreationPlanDatabase
}

export interface CreationPlan {
  ok: boolean
  blockers: CreationBlocker[]
  lines: string[]
  /**
   * Things to know that do not stop the creation (ruling P3-32): an existing database that
   * already holds a Nivaro install.
   */
  warnings: string[]
  /** The codes of the warnings that have one (DB_MAY_NOT_REACH), once each. */
  warning_codes?: string[]
  app: { key: string; name: string; project_path: string }
  /** Where the app goes, by name (gap `create`). */
  target: { kind: CreationKind; name: string | null }
  environments: CreationPlanEnvironment[]
  /**
   * Full domains, an AWS location in load balancer mode: the ACM certificates (one per other
   * domain, `*.d` + `d`) the providers step asks for and adds to the location's HTTPS listener.
   * Shared parts of the location (Hub administrators only), free, kept for later apps.
   */
  location_certs?: Array<{ domain: string; zone_resource_id: number }>
}

export type CreationStepKey =
  | 'database'
  | 'repository'
  | 'variables'
  | 'config'
  | 'deploy'
  | 'name'
  | 'link'
  | 'admin'
  | 'template'
  | 'stack'
  | 'place'
  /** Task 11a: provider parts (provider-step.ts), right after the database. */
  | 'providers'

export const STEP_ORDER: readonly CreationStepKey[] = Object.freeze([
  'database',
  'providers',
  'repository',
  'variables',
  'config',
  'deploy',
  'name',
  'link',
  'admin',
  // Hub enhancement 24: the picked App Blueprint template (create/template-step.ts)
  'template'
])

/** A Docker creation: the stack (placement, component, settings), then phase 4's agent deploy. */
export const DOCKER_STEP_ORDER: readonly CreationStepKey[] = Object.freeze([
  'database',
  'providers',
  'stack',
  'deploy',
  'name',
  'link',
  'admin',
  // Hub enhancement 24: the picked template, after the first administrator (template-step.ts)
  'template'
])

/** A shared creation: the database, then place-shared (list, schema, first administrator). */
export const SHARED_STEP_ORDER: readonly CreationStepKey[] = Object.freeze([
  'database',
  'providers',
  'place'
])

/** Task 11a: a GitHub creation (github-steps.ts): no config commit, the workflow deploys. */
export const GITHUB_STEP_ORDER: readonly CreationStepKey[] = Object.freeze([
  'database',
  'providers',
  'repository',
  'variables',
  'deploy',
  'name',
  'link',
  'admin',
  'template'
])

/**
 * The steps of a creation of this kind, in order. `providersFirst` (the app's own RDS on an AWS
 * deploy location): the providers step makes the instance the database step then links and
 * creates the database on, so it runs first.
 */
export function stepOrderFor(
  kind: CreationKind | undefined,
  opts: { providersFirst?: boolean } = {}
): readonly CreationStepKey[] {
  const order = baseStepOrder(kind)
  if (!opts.providersFirst) return order
  const out: CreationStepKey[] = order.filter((k) => k !== 'providers')
  out.splice(Math.max(0, out.indexOf('database')), 0, 'providers')
  return Object.freeze(out)
}

function baseStepOrder(kind: CreationKind | undefined): readonly CreationStepKey[] {
  return kind === 'docker'
    ? DOCKER_STEP_ORDER
    : kind === 'shared'
      ? SHARED_STEP_ORDER
      : kind === 'github'
        ? GITHUB_STEP_ORDER
        : STEP_ORDER
}

/** The kind a request asks for: `target.kind`, else GitLab (the phase-3 `target_id`). */
export function creationKindOf(input: unknown): CreationKind {
  const t = (input as { target?: { kind?: unknown } } | null)?.target
  const k = t && typeof t === 'object' ? t.kind : undefined
  return k === 'docker' || k === 'shared' || k === 'github' ? k : 'gitlab'
}

/** Task 11a: the GitHub target id a request names (`target.id` of kind github), else NaN. */
export function githubTargetIdOf(input: unknown): number {
  const t = (input as { target?: { kind?: unknown; id?: unknown } } | null)?.target
  return t && typeof t === 'object' && t.kind === 'github' ? Number(t.id) : Number.NaN
}

/** The GitLab target id a request names (`target.id`, else `target_id`). */
export function gitlabTargetIdOf(input: unknown): number {
  const i = (input ?? {}) as { target?: { kind?: unknown; id?: unknown }; target_id?: unknown }
  if (i.target && typeof i.target === 'object' && i.target.kind === 'gitlab')
    return Number(i.target.id)
  return Number(i.target_id)
}

export interface CreationStepState {
  key: CreationStepKey
  status: 'pending' | 'running' | 'done' | 'waiting' | 'failed'
  at: string | null
  note: string | null
  sha?: string
}
