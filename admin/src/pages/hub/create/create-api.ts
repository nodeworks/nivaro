import {
  describeError,
  type ErrorDescription,
  errorToastOptions,
  isRawErrorText
} from '@nivaro/shared'
import type { DataTag } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  type ChecklistItem,
  DB_CODE_COPY,
  type DbEngine,
  type DbServerTls,
  type HubDatabaseRow,
  SSL_LABEL
} from '../databases/db-api'
import type { DnsMode } from '../dns-modes'
import { hubError } from '../hub-api'

/**
 * Nivaro Hub (phase 3) — what the Apps hub reads and sends to create a new app: targets (where
 * new apps go), the creation plan and start, and one environment's creation progress. Types,
 * query keys, fetchers and the copy for every refusal these routes answer.
 */

// ─── Targets ──────────────────────────────────────────────────────────────────

export interface HubTargetConfig {
  api: string
  namespace: string
  template_project: string
  template_ref: string
  pin_file: string
  deploy_job: string
  deploy_host: string
  manager_known_hosts: string
  proxy_network: string
  /** route53 (Task 11) / cloudflare (Task 33): the Hub makes each name's record in a zone it manages. */
  dns_mode: DnsMode
  /** route53 / cloudflare: the managed zone resource names go in. */
  dns_zone_resource_id?: number | null
  wildcard_domain: string | null
  edge_address: string | null
  scheme: 'https' | 'http'
  port: number | null
  cert_note: string | null
  /** P6-35: the Traefik on that swarm; a created app gets one network label from it. Absent = 3. */
  traefik_version?: 2 | 3
}

export interface HubTarget {
  id: number
  kind: 'gitlab'
  name: string
  config: HubTargetConfig
  /** '••••••' when a token is stored (never the token itself), else null. */
  secret: string | null
  /**
   * G-A: the `gitlab` provider connection whose address and token the target uses instead of
   * its own (then `secret` is null and `config.api` is the connection's address).
   */
  connection_id?: number | null
  connection?: { id: number; name: string; problem: string | null } | null
}

/** Task 11: a GitHub target — repositories made through a GitHub provider connection. */
export interface HubGithubTargetConfig {
  /** owner/repo of the template repository. */
  template: string
  visibility: 'private' | 'internal'
  /** The workflow file under .github/workflows that deploys an environment. */
  deploy_workflow: string
  source_branch: string
  dns_mode: DnsMode
  dns_zone_resource_id?: number | null
  wildcard_domain: string | null
  edge_address: string | null
  scheme: 'https' | 'http'
  port: number | null
  cert_note: string | null
}

export interface HubGithubTarget {
  id: number
  kind: 'github'
  name: string
  connection_id: number
  config: HubGithubTargetConfig
}

/** What GET /targets answers: GitLab and GitHub targets. */
export type AnyHubTarget = HubTarget | HubGithubTarget

export const isGithubTarget = (t: AnyHubTarget | null | undefined): t is HubGithubTarget =>
  t?.kind === 'github'

export interface TargetCheck {
  id: 'token' | 'namespace' | 'template' | 'connection'
  ok: boolean
  text: string
}

/** One app's sync after a target change; `pending` = still finishing in the background. */
export interface TargetSyncResult {
  app_id: number
  ok: boolean
  code?: string
  pending?: true
}

export interface TargetSaveAnswer {
  data: AnyHubTarget
  /** PATCH only: one entry per app made on this target; null when the sync could not start. */
  sync?: TargetSyncResult[] | null
  sync_error?: string
}

// ─── Databases ────────────────────────────────────────────────────────────────
// The servers, databases, checklist and connection form are the Databases tab's (databases/
// db-api.ts): same types, same query keys, same refusal copy. Only what the creation view adds
// lives here.

/** The TLS settings of a database's server, as the creation view carries them (no login). */
export type CreationServerTls = DbServerTls

/** The server's TLS in words, for an owner's read-only field (ruling P3-24). */
export function serverTlsWords(tls: CreationServerTls | null | undefined): string | undefined {
  // null = the database has no server (an owner cannot connect it); undefined = not sent.
  if (tls === null) return 'No server is recorded for this database'
  if (!tls) return undefined
  const mode = tls.ssl_mode ? SSL_LABEL[tls.ssl_mode] : 'Engine default'
  return tls.trust_server_cert ? `${mode}, server certificate trusted` : mode
}

// ─── Creation ─────────────────────────────────────────────────────────────────

/** Where a created app goes: a GitLab target, a Docker driver (the Hub agent), a shared deployment. */
export type CreationKind = 'gitlab' | 'docker' | 'shared' | 'github'

export interface DockerStackInput {
  size?: string
  redis?: string
  settings?: Record<string, string>
  secrets?: Record<string, string>
  extension_pins?: Record<string, string>
  /** Hub agent 0.2.8: a private image repository on the driver's list (absent = the Hub image). */
  image_repository?: string
}

export type CreateTargetInput =
  | { kind: 'gitlab'; id: number }
  | { kind: 'docker'; driver_id: number; stack?: DockerStackInput }
  | { kind: 'shared'; shared_id: number; pool_max?: number }
  | { kind: 'github'; id: number }

/** Where an environment's database lives on an AWS deploy location (api create/types.ts). */
export type DatabaseChoice =
  | { kind: 'rds_own'; instance_class: string; storage_gb: number }
  | { kind: 'rds_shared' }
  | { kind: 'bundled' }
  | { kind: 'server'; db_server_id: number }

export interface CreateAppInput {
  key: string
  name: string
  owners: string[]
  first_admin: { email: string; first_name?: string; last_name?: string }
  /** The phase-3 GitLab form; `target` names any kind and wins. */
  target_id?: number
  target?: CreateTargetInput
  /** Shared: blank = the deployment's version. */
  version: string
  /** Hub enhancement 24: a template from the library, installed after the first admin. */
  template_id?: number | null
  /** Shared only: extension ids the deployment loads. */
  extensions?: string[]
  /** Optional on a shared deployment (it signs its apps in with its own OIDC). */
  signin?: { issuer: string; client_id: string; client_secret: string }
  environments: Array<{
    key: string
    hostname?: string | null
    /** Full domains (Docker only): up to 4 names that answer 301 to the main name over https. */
    extra_hostnames?: string[]
    /** Docker, published-port edge only. */
    publish_port?: number | null
    /**
     * The server (and the names) or recorded database it goes on. With a `database_choice` other
     * than a server it is optional and only names are read.
     */
    database?:
      | { server_id: number; database_name?: string; login_name?: string }
      | { database_id: number }
      | { database_name?: string; login_name?: string }
    /** AWS deploy location only (spec 5.10): where the database lives; absent = `database`. */
    database_choice?: DatabaseChoice
    /** Task 11: provider parts made for this environment (≤ 6). */
    providers?: Array<{ connection_id: number; type: string; fields?: Record<string, unknown> }>
  }>
}

export interface CreationBlocker {
  code: string
  text: string
  /** The environment key the blocker is about — or "environment N" when its key is not valid. */
  env?: string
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
  stack_name: string | null
  stack?: { size: string; redis: string; publish_port: number | null }
  pool_max?: number
  /** Full domains: the names that redirect to `hostname`. */
  extra_hostnames?: string[]
  database: {
    /** rds = an RDS server on an AWS location; bundled = a database container on the box. */
    mode: 'automatic' | 'manual' | 'existing' | 'rds' | 'bundled'
    server_name: string | null
    database_name: string
    login_name: string | null
    engine: DbEngine
    checklist: ChecklistItem[] | null
  }
}

export interface CreationPlan {
  ok: boolean
  blockers: CreationBlocker[]
  lines: string[]
  /** Things to know that do not stop the creation (an existing database with a Nivaro install). */
  warnings?: string[]
  /** The codes of the warnings that have one (DB_MAY_NOT_REACH, DB_OPEN_TO_HUB), once each. */
  warning_codes?: string[]
  app: { key: string; name: string; project_path: string }
  target?: { kind: CreationKind; name: string | null }
  environments: CreationPlanEnvironment[]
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
  | 'providers'
  | 'stack'
  | 'place'

/** The GitLab kind's steps. A creation view lists its own kind's steps in order (`steps`). */
export const STEP_ORDER: readonly CreationStepKey[] = [
  'database',
  'providers',
  'repository',
  'variables',
  'config',
  'deploy',
  'name',
  'link',
  'admin',
  'template'
]

export interface CreationStepState {
  key: CreationStepKey
  status: 'pending' | 'running' | 'done' | 'waiting' | 'failed'
  at: string | null
  note: string | null
  sha?: string
}

export type CreationStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'interrupted'
  | 'cancelled'

export type CreationWait = 'database' | 'name' | 'operator'

export interface CreationLogLine {
  seq: number
  at: string
  level: 'info' | 'warn' | 'error' | string
  line: string
}

export interface CreationView {
  id: number
  app_id: number
  app_key: string
  /** Where the app goes (absent from a Hub older than 0.3.215: GitLab). */
  target?: { kind: CreationKind; name: string | null }
  environment_id: number
  env_key: string
  status: CreationStatus
  step: string | null
  waiting_for: CreationWait | null
  operator_installed_at: string | null
  steps: CreationStepState[]
  error: string | null
  version: string
  first_admin: { email: string; first_name?: string; last_name?: string } | null
  job_run_id: number | null
  started_by: string | null
  created_at: string | null
  updated_at: string | null
  finished_at: string | null
  hostname: string | null
  base_url: string | null
  redirect_uri: string | null
  log: CreationLogLine[]
  checklist: ChecklistItem[] | null
  ticket: string | null
  /** The environment's database (masked) with its server's TLS; null server_tls = no server. */
  database: HubDatabaseRow | null
  deploy_key: {
    keyid: string
    public_key: string
    authorized_keys: string
    key_conf: string
    key_conf_path: string
  } | null
}

// ─── Query keys (creation-only endpoints; database reads use dbKeys) ───────────

type Tagged<K extends readonly unknown[], T> = DataTag<K, T>
const tag = <T, K extends readonly unknown[]>(k: K) => k as unknown as Tagged<K, T>

export const createKeys: {
  targets: () => Tagged<readonly ['hub-create-targets'], HubTarget[]>
  creation: (envId: number) => Tagged<readonly ['hub-creation', number], CreationView>
} = {
  targets: () => tag<HubTarget[], readonly ['hub-create-targets']>(['hub-create-targets'] as const),
  creation: (envId) =>
    tag<CreationView, readonly ['hub-creation', number]>(['hub-creation', envId] as const)
}

// ─── Fetchers ─────────────────────────────────────────────────────────────────

export const fetchTargets = () =>
  api.get<{ data: AnyHubTarget[] }>('/hub/targets').then((r) => r.data.data ?? [])

export const saveTarget = (id: number | null, body: Record<string, unknown>) =>
  (id == null
    ? api.post<TargetSaveAnswer>('/hub/targets', { kind: 'gitlab', ...body })
    : api.patch<TargetSaveAnswer>(`/hub/targets/${id}`, body)
  ).then((r) => r.data)

export const testTarget = (id: number) =>
  api
    .post<{ data: { ok: boolean; checks: TargetCheck[] } }>(`/hub/targets/${id}/test`, {})
    .then((r) => r.data.data)

export const deleteTarget = (id: number) => api.delete(`/hub/targets/${id}`)

export const previewPlan = (input: CreateAppInput) =>
  api.post<{ data: CreationPlan }>('/hub/apps/create/plan', input).then((r) => r.data.data)

export const startCreate = (input: CreateAppInput) =>
  api
    .post<{ data: { app_id: number; environments: Array<{ id: number; key: string }> } }>(
      '/hub/apps/create',
      input
    )
    .then((r) => r.data.data)

export const fetchCreation = (envId: number) =>
  api.get<{ data: CreationView }>(`/hub/environments/${envId}/creation`).then((r) => r.data.data)

export const retryCreation = (envId: number) =>
  api.post(`/hub/environments/${envId}/creation/retry`, {})

export const checkCreation = (envId: number) =>
  api
    .post<{ data: { status: string } }>(`/hub/environments/${envId}/creation/check`, {})
    .then((r) => r.data.data)

export const cancelCreation = (envId: number) =>
  api.post(`/hub/environments/${envId}/creation/cancel`, {})

export const confirmInstalled = (envId: number) =>
  api.post(`/hub/environments/${envId}/creation/installed`, {})

/** The blockers a refused start (409) carried, if any. */
export function createBlockersOf(err: unknown): CreationBlocker[] {
  const body = (err as { response?: { data?: { blockers?: unknown } } })?.response?.data
  return Array.isArray(body?.blockers) ? (body.blockers as CreationBlocker[]) : []
}

// ─── Rules mirrored from the API (names only; the API decides) ────────────────

/** Version x.y.z (plan.ts VERSION_RE). */
export const VERSION_RE = /^\d+\.\d+\.\d+$/

/** A key an app or environment may be created with (app-config.ts isCreatableKey). */
export const isCreatableKey = (v: string) =>
  /^[a-z][a-z0-9-]{1,62}$/.test(v) && !v.endsWith('-') && !v.includes('--')

/**
 * A pinned template ref: a full commit sha or a version tag whose major number has at most 9
 * digits (targets.ts validTemplateRef — the deploy job reads it the same way).
 */
export const TEMPLATE_REF_RE = /^([0-9a-f]{40}|v?\d{1,9}(\.\d+){0,3}([-.][a-z0-9]+)?)$/

/** The automatic name: production = `<app>.<wildcard>`, others `<app>--<env>.<wildcard>`. */
export function automaticHostname(
  wildcard: string | null,
  appKey: string,
  envKey: string
): string | null {
  const suffix = (wildcard ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '')
  if (!suffix || !isCreatableKey(appKey) || !isCreatableKey(envKey)) return null
  return `${envKey === 'production' ? appKey : `${appKey}--${envKey}`}.${suffix}`
}

/** The default database / login names (plan.ts): nivaro_<app>_<env> and <app>_<env>. */
export function defaultDbNames(appKey: string, envKey: string) {
  const a = appKey.replace(/-/g, '_')
  const e = envKey.replace(/-/g, '_')
  return { database: `nivaro_${a}_${e}`, login: `${a}_${e}` }
}

/**
 * Blockers about one environment row (by the planner's `env` label: its key, or "environment N"
 * when the key is not valid). Matched by env, never by code — codes repeat across fields.
 */
export function blockersForEnv(blockers: CreationBlocker[], envKey: string, index: number) {
  const key = envKey.trim()
  const label = `environment ${index + 1}`
  return blockers.filter((b) => b.env && (b.env === label || (key !== '' && b.env === key)))
}

/** Blockers that name no environment row on screen. */
export function appBlockers(blockers: CreationBlocker[], envKeys: string[]) {
  const labels = new Set<string>()
  envKeys.forEach((k, i) => {
    labels.add(`environment ${i + 1}`)
    if (k.trim()) labels.add(k.trim())
  })
  return blockers.filter((b) => !b.env || !labels.has(b.env))
}

/** Poll every 3 s while a leg moves, every 30 s while it waits, else not at all. */
export function creationPollMs(status: CreationStatus | undefined): number | false {
  if (status === 'running' || status === 'queued') return 3_000
  if (status === 'waiting') return 30_000
  return false
}

// ─── Words ────────────────────────────────────────────────────────────────────

export const STEP_LABELS: Record<CreationStepKey, string> = {
  database: 'Database',
  repository: 'Deploy repository',
  variables: 'Settings and secrets',
  config: 'App settings and version',
  deploy: 'First deploy',
  name: 'Hostname',
  link: 'Hub link',
  admin: 'First administrator',
  template: 'Template',
  providers: 'Provider parts',
  stack: 'Stack and settings',
  place: 'Place on the shared deployment'
}

/** The deploy step reads differently on Docker (the Hub agent deploys the stack). */
export function stepLabel(key: CreationStepKey, kind: CreationKind | undefined): string {
  if (key === 'deploy' && kind === 'docker') return 'First deploy (Hub agent)'
  return STEP_LABELS[key] ?? key
}

export const KIND_WORDS: Record<CreationKind, { label: string; hint: string }> = {
  gitlab: {
    label: 'GitLab',
    hint: 'A deploy repository made from the target’s template; its pipeline deploys each environment.'
  },
  docker: {
    label: 'Docker',
    hint: 'The Hub agent deploys each environment as a swarm stack. No repository.'
  },
  shared: {
    label: 'Shared deployment',
    hint: 'Each environment is placed on a shared deployment that runs many apps.'
  },
  github: {
    label: 'GitHub',
    hint: 'A repository made from the target’s template on GitHub; its Actions workflow deploys each environment.'
  }
}

export const STEP_STATE_WORDS: Record<CreationStepState['status'], string> = {
  pending: 'not started',
  running: 'in progress',
  done: 'done',
  waiting: 'waiting',
  failed: 'failed'
}

const CREATION_STATUS_WORDS: Record<CreationStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  done: 'Created',
  failed: 'Failed',
  interrupted: 'Interrupted',
  cancelled: 'Cancelled'
}

export const creationStatusWords = (s: string) =>
  (CREATION_STATUS_WORDS as Record<string, string>)[s] ?? (s || 'Unknown')

export const WAIT_WORDS: Record<CreationWait, string> = {
  database: 'Waiting for the database',
  name: 'Waiting for the hostname',
  operator: 'Waiting for the deploy key to be installed'
}

/**
 * A runner text stored as `CODE: sentence` (run.ts: failed steps and creation errors), split.
 * Anything else has no code.
 */
export function splitCoded(raw: string): { code: string | null; text: string } {
  const m = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*):\s*([\s\S]*)$/.exec(raw.trim())
  return m ? { code: m[1], text: m[2].trim() } : { code: null, text: raw.trim() }
}

/**
 * A step note in plain words: the server's sentence without its code, first letter up — unless
 * it starts with a name (a hostname, a database or login name), which keeps its own spelling.
 */
export const noteWords = (note: string | null) => {
  if (!note) return null
  const { text } = splitCoded(note)
  if (!text) return null
  return /^[a-z]+(\s|[,:;]|$)/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text
}

/** A target save's sync result in one short line, or null when there was nothing to update. */
export function syncSummary(a: Pick<TargetSaveAnswer, 'sync' | 'sync_error'>): {
  text: string
  tone: 'ok' | 'warn'
} | null {
  if (a.sync_error || a.sync === null)
    return {
      text: 'Saved. The apps made on this target could not be updated; save again to retry.',
      tone: 'warn'
    }
  const list = a.sync ?? []
  if (!list.length) return null
  const ok = list.filter((s) => s.ok).length
  const pending = list.filter((s) => !s.ok && s.pending).length
  const failed = list.filter((s) => !s.ok && !s.pending)
  const parts: string[] = []
  if (ok) parts.push(`${ok} ${ok === 1 ? 'app' : 'apps'} updated`)
  if (pending) parts.push(`${pending} finishing in the background`)
  if (failed.length)
    parts.push(
      `${failed.length} could not be updated (${[
        ...new Set(failed.map((f) => copyFor(f.code ?? '')?.title ?? f.code ?? 'error'))
      ].join(', ')})`
    )
  return { text: `Saved. ${parts.join(', ')}.`, tone: failed.length ? 'warn' : 'ok' }
}

// ─── Refusal copy ─────────────────────────────────────────────────────────────

type Copy = {
  title: string
  hint?: string
  /** The server's own sentence says exactly what is wrong: keep it as the hint. */
  detail?: boolean
}

/**
 * Every refusal code the creation and target routes (and the services behind them) answer, in
 * plain words. The database routes' codes read with DB_CODE_COPY (databases/db-api.ts) through
 * copyFor; a code here wins where both name it. A guard test reads the API sources and
 * services/hub/db/codes.ts and fails on a code with no copy in either table.
 */
export const CREATE_COPY: Record<string, Copy> = {
  // loccost: a spot deploy location takes no production environment.
  SPOT_PRODUCTION: {
    title: 'A spot location never carries production',
    hint: 'AWS may stop a spot machine at any time. Use an on-demand location, or mark the environment “not production” if it is not.',
    detail: true
  },
  // Plan blockers (the plan's own text is shown with them)
  BAD_KEY: {
    title: 'The app key is not valid',
    hint: 'Lower-case letters, digits and single dashes, starting with a letter.'
  },
  KEY_TAKEN: { title: 'Another app already uses this key', hint: 'Pick a different key.' },
  // Task 11a (Hub providers): provider parts, Route 53 names and GitHub targets
  BAD_PROVIDER_PART: { title: 'A provider part is not complete', detail: true },
  DNS_ZONE_MISSING: {
    title: 'The DNS zone cannot be used',
    hint: 'Adopt the Route 53 or Cloudflare zone on Shared infrastructure and name it on the driver or target; names must be under it.'
  },
  PROVIDER_ACTOR: {
    title: 'The person who started this can no longer act',
    hint: 'Retry it yourself.'
  },
  BINDING_PUSH_FAILED: {
    title: 'A provider value could not be written to the stack',
    hint: 'Check the connection of the provider part named in Details, then resume the creation.',
    detail: true
  },
  PROVIDER_CHANGE_FAILED: {
    title: 'A resource change did not apply',
    hint: 'Open it on Connections to see why, then retry.',
    detail: true
  },
  REPOSITORY_MISSING: {
    title: 'The app has no GitHub repository yet',
    hint: 'Retry: the repository step makes it.'
  },
  WORKFLOW_MISSING: {
    title: 'The repository has no deploy workflow yet',
    hint: 'Check the template has the workflow the target names, then retry.',
    detail: true
  },
  BAD_NAME: { title: 'The name is not valid', detail: true },
  BAD_OWNER: { title: 'An owner is not a person here', hint: 'Pick the owners again.' },
  BAD_EMAIL: { title: 'The first administrator is not complete', detail: true },
  BAD_TARGET: { title: 'Pick where the app is created', detail: true },
  BAD_VERSION: { title: 'That is not a version number', hint: 'Versions look like 0.3.210.' },
  IMAGE_MISSING: {
    title: 'The image for this version is not published',
    hint: 'Publish the release first, then try again.'
  },
  IMAGE_NO_DIGEST: {
    title: 'The image for this version has no digest to pin',
    hint: 'Publish the release again so the registry records its digest.'
  },
  BAD_SIGNIN: { title: 'The sign-in settings are not complete', detail: true },
  EXTENSIONS_UNSUPPORTED: {
    title: 'New apps start without extensions',
    hint: 'Add extensions later in the deploy repository.'
  },
  NEEDS_ENCRYPTION_KEY: {
    title: 'The Hub cannot store secrets yet',
    hint: 'Set ENCRYPTION_KEY on the Hub server, restart it, then try again.'
  },
  NO_ENVIRONMENTS: { title: 'Add at least one environment' },
  TOO_MANY_ENVIRONMENTS: { title: 'Too many environments', hint: 'An app has at most six.' },
  BAD_ENV_KEY: {
    title: 'An environment key is not valid',
    hint: 'Lower-case letters, digits and single dashes, starting with a letter.'
  },
  DUPLICATE_ENV: { title: 'An environment is listed twice' },
  BAD_SERVER: { title: 'Pick a database server', detail: true },
  SERVER_UNREACHABLE: {
    title: 'The database server did not answer',
    hint: 'Check the server on the Databases tab, then try again.'
  },
  DATABASE_NAME_INVALID: { title: 'A database or login name is not valid', detail: true },
  DATABASE_RECORDED: { title: 'That database or login is already recorded', detail: true },
  DATABASE_EXISTS: {
    title: 'That database already exists on the server',
    hint: 'Pick another name, or adopt the database on the Databases tab.'
  },
  DATABASE_IN_USE: { title: 'That database is already in use', detail: true },
  DATABASE_NOT_READY: { title: 'That database is not ready yet', detail: true },
  SQLITE_PLACE_ONLY: { title: 'A SQLite record is not for a new app of its own', detail: true },
  HOSTNAME_REQUIRED: {
    title: 'Enter the hostname',
    hint: 'This target makes names by hand: enter the name you will request.'
  },
  HOSTNAME_INVALID: { title: 'The hostname is not valid', detail: true },
  HOSTNAME_OUTSIDE_WILDCARD: { title: "The hostname is outside the target's domain", detail: true },
  HOSTNAME_TAKEN: { title: 'That hostname is already in use', detail: true },
  STACK_NAME_TAKEN: { title: 'Another environment already uses that stack name', detail: true },
  PROJECT_EXISTS: {
    title: 'The deploy repository already exists in GitLab',
    hint: 'Pick a different app key, or remove the old repository in GitLab.'
  },
  GITLAB_UNREACHABLE: {
    title: 'GitLab did not answer',
    hint: "Check the target's GitLab address and token, then try again."
  },
  NO_HUB_URL: { title: 'The Hub has no address to give the apps', detail: true },

  // Creation routes
  CREATION_RUNNING: {
    title: 'A creation is running here',
    hint: 'Wait for it to finish, or cancel it first.'
  },
  CREATION_STARTING: {
    title: 'Another creation is starting',
    hint: 'Wait a few seconds, then try again.'
  },
  ENVIRONMENT_BUSY: {
    title: 'A promotion or a creation step holds this environment',
    hint: 'Try again shortly.'
  },
  NOT_RESUMABLE: { title: 'This creation cannot do that now', detail: true },
  NOT_RUNNING: { title: 'That creation is not running or waiting' },
  NOT_WAITING_FOR_OPERATOR: {
    title: 'This creation is not waiting for the deploy key',
    hint: 'Someone may have pressed Installed already. The page shows where it is now.'
  },
  NOT_FOUND: { title: 'Not found', hint: 'It may have been removed. Reload the page.' },
  LOCK_UNAVAILABLE: {
    title: 'The Hub could not take its lock',
    hint: 'Redis may be down. Try again shortly.'
  },
  LOCK_LOST: {
    title: 'This Hub is no longer the primary',
    hint: 'Another Hub took over (or this one is not yet sure of its role), so the step stopped. See Hub recovery.'
  },
  STEP_FAILED: { title: 'A creation step failed', hint: 'Open Details for what happened.' },
  HUB_ERROR: {
    title: 'The Hub could not do that',
    hint: 'Try again. If it keeps happening, the server log says why.'
  },

  // Step failures (shown as a creation's error)
  PROJECT_MISSING: { title: 'The deploy repository is not recorded yet', hint: 'Retry.' },
  PLAN_MISSING: {
    title: 'This creation lost its plan',
    hint: 'Delete the app and create it again.'
  },
  DATABASE_MISSING: { title: 'The environment has no database recorded' },
  DATABASE_DROPPING: { title: 'That database is being dropped' },
  DRIVER_MISSING: { title: 'The app has no driver recorded yet', hint: 'Retry.' },
  COMMIT_MISSING: { title: 'The settings commit is missing', hint: 'Retry.' },
  REPOSITORY_BUSY: {
    title: 'Another environment is making the deploy repository',
    hint: 'Retry in a minute.'
  },
  HUB_TOKEN_MISSING: { title: 'The environment has no Hub link token' },
  OIDC_SECRET_MISSING: { title: 'The app has no sign-in client secret' },
  DEPLOY_FAILED: {
    title: 'The deploy failed',
    hint: 'Open the pipeline in GitLab for the log, fix it, then Retry.'
  },
  NAME_NOT_SERVING: {
    title: 'The hostname does not serve the new version',
    hint: 'Check the DNS name and the proxy, then Retry.'
  },
  LINK_REFUSED: {
    title: 'The app refused the Hub link',
    hint: "The app's HUB_TOKEN does not match. Retry after the deploy finishes."
  },
  LINK_UNREACHABLE: { title: "The app's Hub link did not answer", hint: 'Retry in a minute.' },
  READ_FAILED: { title: 'The Hub could not read that app', hint: 'Save the target again.' },
  BAD_APP_SETTING: { title: 'An app setting is not allowed', detail: true },
  BAD_ANSWER: { title: 'The app answered something unexpected' },
  BAD_BASE_URL: { title: "The environment's address is not valid" },
  HUB_LINK_MISSING: { title: 'The app has no Hub link token yet', hint: 'Retry after it deploys.' },
  HUB_LINK_REDIRECT: {
    title: 'The address redirects',
    hint: 'Use the final https address.'
  },
  HUB_LINK_REFUSED: {
    title: "The token does not match the app's Hub link token",
    hint: 'Check HUB_TOKEN on the app.'
  },

  // GitLab
  GITLAB_BAD_ANSWER: { title: 'GitLab answered something unexpected', hint: 'Retry.' },
  GITLAB_BAD_NAME: { title: 'GitLab refused a name', detail: true },
  GITLAB_REFUSED: {
    title: 'GitLab refused the change',
    hint: 'Check that the token is a Maintainer on the namespace.'
  },
  GITLAB_NO_TOKEN: { title: 'The target has no GitLab token', hint: 'Add one on the target.' },
  CI_CONFIG_REFUSED: {
    title: 'GitLab refused the CI settings',
    hint: 'Check the template project and its ref.'
  },
  FORK_UNFINISHED: { title: 'GitLab did not finish copying the template', hint: 'Retry.' },
  IMPORT_FAILED: { title: 'GitLab could not copy the template', hint: 'Retry.' },
  IMPORT_TIMEOUT: { title: 'GitLab took too long to copy the template', hint: 'Retry.' },
  VARIABLE_REFUSED: {
    title: 'GitLab refused a CI variable',
    hint: 'Check the token can change CI settings.'
  },
  FETCH_REDIRECT: { title: 'GitLab redirected the request', hint: 'Use the final API address.' },
  BEFORE_JOB_FAILED: { title: 'A pipeline job before the deploy failed', hint: 'Retry.' },
  DEPLOY_JOB_UNEXPECTED: { title: 'The deploy job ran something unexpected', hint: 'Retry.' },
  DEPLOY_VARIABLES_REFUSED: { title: 'GitLab refused the deploy variables' },
  JOB_MISSING: { title: 'The pipeline has no deploy job', hint: "Check the target's deploy job." },
  JOB_RETRY_REFUSED: { title: 'GitLab would not run the job again' },
  JOB_TIMEOUT: { title: 'The deploy job took too long', hint: 'Retry.' },
  MERGE_REFUSED: { title: 'GitLab refused the merge', detail: true },
  MERGE_SHA_UNKNOWN: { title: 'GitLab named no merged commit', hint: 'Retry.' },
  MR_NO_SHA: { title: 'The merge request never got a commit', hint: 'Retry.' },
  PIPELINE_NOT_CREATED: { title: 'GitLab did not start a pipeline', hint: 'Retry.' },

  // Targets
  BAD_KIND: { title: 'A target is a GitLab target' },
  BAD_CONFIG: { title: 'A target setting is not valid', detail: true },
  BAD_WILDCARD: { title: 'The wildcard domain is not valid', detail: true },
  BAD_SCHEME: {
    title: 'Plain http is only for test names',
    hint: 'Use https, or a wildcard domain that is localhost or ends in .test.'
  },
  BAD_SECRET: { title: 'The token was not taken', detail: true },
  SECRET_REQUIRED: {
    title: 'Enter the token again',
    hint: 'The GitLab address, the namespace or where the token comes from changed, so the saved token is not used.'
  },
  // G-A: a GitLab target that uses a gitlab provider connection.
  BAD_TARGET_CONNECTION: { title: 'Pick a usable GitLab connection', detail: true },
  TARGET_MISCONFIGURED: { title: 'The target is not set up completely', detail: true },
  IN_USE: { title: 'It is still in use', detail: true },
  PROJECT_NOT_OURS: {
    title: 'The deploy repository was not made by the Hub',
    hint: 'The Hub only updates repositories it made. Check the app in GitLab.'
  },
  SYNC_READ_FAILED: {
    title: 'Saved, but the apps on this target were not updated',
    hint: 'Save again to retry.'
  },
  HUB_NEEDS_ENCRYPTION_KEY: {
    title: 'The Hub cannot store tokens yet',
    hint: 'Set ENCRYPTION_KEY on the Hub server, restart it, then try again.'
  },
  HUB_SECRET_NOT_SEALED: { title: "A saved secret can't be read", hint: 'Enter it again.' },
  HUB_SECRET_UNREADABLE: { title: "A saved secret can't be read", hint: 'Enter it again.' },
  // Review M2: keeping a template role's administrator access is an own-session decision.
  OWN_SESSION_REQUIRED: {
    title: 'Only on your own session',
    hint: 'Keeping a role’s administrator access needs an administrator signed in themselves.'
  },
  // Hub enhancement 24: templates on Create app and the creation's Template step.
  TEMPLATE_UNKNOWN: {
    title: 'The picked template is not in the library',
    hint: 'It was archived or deleted. Pick another template, or none.'
  },
  TEMPLATE_APP_TOO_OLD: { title: 'This version cannot take a template', detail: true },
  TEMPLATE_GONE: {
    title: 'The template was deleted',
    hint: 'Upload it again on the Templates tab, or install it by hand from Promotion → Blueprints in the app.'
  },
  TEMPLATE_UNANSWERED: {
    title: 'The app did not answer the template install',
    hint: 'Retry: the app skips what it already made.'
  },
  TEMPLATE_FAILED: {
    title: 'The app could not install the template',
    hint: "Check the app's server log, then Retry."
  },
  APP_NOT_EMPTY: { title: 'The app already has collections of its own', detail: true },
  BAD_DIGEST: {
    title: 'The app received a different template than the Hub sent',
    hint: 'Retry; if it happens again, check what sits between the Hub and the app.'
  },
  BAD_BUNDLE: { title: 'That is not an App Blueprint', detail: true },
  TEMPLATE_PARTIAL: { title: 'The template was installed in part', detail: true },
  TEMPLATE_NOT_FOR_SHARED: {
    title: 'An app on a shared deployment takes no template',
    hint: 'Pick No template, or create the app on its own stack.'
  },
  TEMPLATE_INSTALLING: {
    title: 'A template install is already running in this app',
    hint: 'Wait for it to end, then Retry.'
  },
  BAD_SHAPE: { title: 'The template is not a well-formed blueprint', detail: true },
  TOO_MANY_PARTS: { title: 'The template is larger than an app takes', detail: true },
  APP_MOVED: {
    title: 'The app has moved to another home',
    hint: 'Nothing was installed there. Install the template from the app’s new home by hand (Promotion → Blueprints).'
  },
  UNKNOWN_INSTALL: {
    title: 'The app lost track of the template install',
    hint: 'Retry starts it again; the app skips what it already made.'
  },
  // Docker and shared creations (gap `create`, 0.3.215)
  AGENT_UNREACHABLE: {
    title: 'The Hub agent did not answer',
    hint: "Check that the agent runs and the driver's address, then try again."
  },
  AGENT_REFUSED: {
    title: 'The Hub agent refused the Hub',
    hint: "Check the driver's agent token and address."
  },
  AGENT_INCOMPATIBLE: {
    title: 'The Hub agent speaks another version',
    hint: 'Upgrade the Hub agent, then try again.'
  },
  IMAGE_NOT_ALLOWED: {
    title: "The agent's image list does not allow Nivaro",
    hint: 'Add the image repository to HUB_AGENT_IMAGES on the agent.'
  },
  IMAGE_NOT_IN_REGISTRY_LIST: {
    title: 'That image is not on the driver’s private registries',
    hint: 'Add the repository under Private registries on the Docker driver, or leave Image repository empty for the Hub image.'
  },
  BAD_IMAGE_REPOSITORY: {
    title: 'The image repository is not valid',
    hint: 'One repository such as registry.example.com/group/app, without a tag or digest.'
  },
  EXTENSION_NOT_ALLOWED: { title: 'An extension is not allowed there', detail: true },
  BAD_EXTENSIONS: { title: 'The extensions are not a list of ids' },
  BAD_EXTENSION_PIN: { title: 'An extension pin is not valid', detail: true },
  HOSTNAME_NOT_ALLOWED: { title: "The hostname is outside the agent's names", detail: true },
  STACK_EXISTS: {
    title: 'The swarm already runs a stack with that name',
    detail: true
  },
  REDIS_NOT_OFFERED: {
    title: 'The agent offers no bundled Redis',
    hint: 'Pick external Redis and give REDIS_URL.'
  },
  STACK_SETTINGS_MISSING: { title: 'A stack setting is missing', detail: true },
  PUBLISH_PORT_NOT_ALLOWED: { title: 'The publish port is not allowed', detail: true },
  BAD_PUBLISH_PORT: { title: 'The publish port is not a port number' },
  TEMPLATE_NONE: { title: 'This version has no stack template', detail: true },
  RESERVED_SETTING: { title: 'That setting is set by the Hub', detail: true },
  SETTING_INVALID: { title: 'A stack setting is not allowed', detail: true },
  SECRET_IN_SETTINGS: { title: 'A credential is in the plain settings', detail: true },
  BAD_VALUE: { title: 'A stack setting value is not valid', detail: true },
  BAD_SIZE: { title: 'Pick a size: small, medium or large' },
  BAD_REDIS: { title: 'Pick bundled or external Redis' },
  BAD_DB_CLIENT: { title: 'The database client is not valid', detail: true },
  SQLITE_ONE_PROCESS: { title: 'SQLite runs in one process only', detail: true },
  SHARED_RETIRED: { title: 'That shared deployment is retired' },
  SHARED_BUSY: {
    title: 'The shared deployment is being upgraded',
    hint: 'Wait for the upgrade or rollback to end.'
  },
  NOT_DEPLOYED: {
    title: 'The shared deployment has not been deployed yet',
    hint: 'Upgrade it to a version first.'
  },
  VERSION_NOT_SHARED: {
    title: 'An app on a shared deployment runs its version',
    hint: 'Leave the version empty.'
  },
  BAD_POOL: { title: 'The connection pool is not valid', detail: true },
  POOL_TOO_SMALL: { title: 'The connection pool is too small', detail: true },
  POOL_BUDGET: { title: 'The shared deployment has too few connections left', detail: true },
  NAME_NOT_ROUTED: { title: 'The shared deployment does not route that name', detail: true },
  DATABASE_HOLDS_NIVARO: {
    title: 'That database already holds a Nivaro install',
    hint: 'An app that has served moves to a shared deployment instead.'
  },
  USE_MOVE: { title: 'This environment has served: move it instead', detail: true },
  APP_KEY_UNKNOWN: { title: "The Hub does not know the app's key", detail: true },
  SERVING_UNKNOWN: { title: 'The Hub cannot tell whether the app still runs', detail: true },
  REPLICAS_BEHIND: { title: 'The shared deployment did not take the new list', detail: true },
  SCHEMA_FAILED: { title: 'The app could not be migrated on the shared deployment', detail: true },
  SCHEMA_TIMEOUT: { title: 'Migrating the app took too long', hint: 'Retry.' },
  SWARM_ROLLED_BACK: {
    title: 'Swarm rolled the stack back',
    hint: 'The new tasks did not become healthy. Check the logs, then Retry.'
  },
  SWARM_UPDATE_PAUSED: { title: 'Swarm paused the stack update', detail: true },
  STACK_DEPLOY_TIMEOUT: { title: 'The stack did not start in time', hint: 'Retry.' },
  EXTENSION_UNPINNED: { title: "The environment's extension pins cannot be read" },
  INTERRUPTED: { title: 'The Hub stopped while this ran', hint: 'Retry.' },
  NO_GITLAB: { title: 'A Docker stack reads no GitLab', hint: 'Retry.' },
  CREATION_OPEN: {
    title: 'This environment is still being created',
    hint: 'Let the creation finish, or cancel it, then try again.'
  },

  // An AWS deploy location (spec 5.4, 5.10): what Create app checks on one.
  LOCATION_NOT_READY: {
    title: 'That AWS deploy location is not ready',
    hint: 'Its build has not finished. Open it under Deploy locations to retry or remove it.'
  },
  TLS_BY_LOCATION: {
    title: 'The AWS location already gives every name a certificate',
    hint: 'Remove the TLS certificate part: Traefik or the location’s load balancer looks after certificates there.'
  },
  NAME_OUTSIDE_LOCATION_CERT: {
    title: 'The hostname is outside the location’s certificate',
    detail: true
  },
  // Full domains: extra names that redirect to the main name, and other domains' certificates.
  BAD_EXTRA_NAMES: { title: 'An extra name is not one the Hub takes', detail: true },
  EXTRA_NAMES_UNSUPPORTED: { title: 'Extra names cannot redirect here', detail: true },
  SHARED_ADMIN_ONLY: {
    title: 'Only a Hub administrator can add that domain’s certificate',
    detail: true
  },
  DOMAIN_NEEDS_CERT: {
    title: 'That domain has no certificate on the location’s load balancer yet',
    hint: 'Add the first name in this domain through Create app, which makes its certificate.'
  },
  ZONES_TOO_MANY: {
    title: 'The location’s agent would need more than 20 DNS zones',
    hint: 'Use a name in a zone already in use on this location, or under its own domain.'
  },
  ZONES_UNKNOWN: {
    title: 'The Hub could not work out the location’s DNS zones',
    hint: 'Nothing was sent to the agent. Check that every name sits in a Route 53 zone the Hub manages, then try again.'
  },
  CERTIFICATE_NOT_ISSUED: {
    title: 'AWS has not issued the certificate for that domain yet',
    detail: true
  },
  NO_SHARED_DATABASE: {
    title: 'This location has no shared database',
    hint: 'Pick its own RDS, on the box, or a database server.'
  },
  DB_MAY_NOT_REACH: {
    title: 'This location may not be able to reach that database server',
    hint: 'The creation’s database check fails clearly if it cannot.'
  },
  DB_OPEN_TO_HUB: { title: 'The database port is open to the Hub’s address only' },
  DB_NEEDS_HUB_ADDRESS: {
    title: 'Set the Hub’s address on this location before using a database on AWS',
    hint: 'Open the location under Deploy locations and set who may reach the agent.'
  },
  BUNDLED_DATABASE: {
    title: 'This app’s database is on the box; copy and backup features don’t apply'
  },
  AGENT_TOO_OLD: {
    title: 'The agent on that location is too old for this',
    hint: 'Update the agent on this AWS location (its page under Deploy locations), then plan again.'
  },
  BAD_DATABASE_CHOICE: { title: 'That database choice is not valid', detail: true },
  DATABASE_CHOICE_NOT_OFFERED: {
    title: 'That database choice is only for AWS deploy locations',
    detail: true
  },
  POSTGRES_NOT_OFFERED: {
    title: 'The agent offers no database on the box',
    hint: 'Update the agent on this AWS location, or pick another database.'
  },
  RDS_NOT_FOUND: { title: 'The app’s RDS server is not on record', detail: true },
  RDS_NO_LOGIN: {
    title: 'The Hub cannot open the planned database password',
    hint: 'Plan the creation again so a new password is made.'
  },
  RDS_CA_MISSING: {
    title: 'Give the Hub AWS’s RDS certificate bundle before using RDS on an AWS location',
    hint: 'Set the Hub’s RDS certificate file setting to that bundle.'
  },
  DATABASE_RDS_CA_MISSING: { title: 'The Hub has no RDS certificate bundle to give this app' },
  DATABASE_RDS_CA_TOO_LARGE: {
    title: 'The RDS certificate bundle is too large to hand to the app; use the region bundle'
  },
  RDS_CA_TOO_LARGE: {
    title: 'The RDS certificate bundle is too large to hand to the app',
    hint: 'Point the Hub’s RDS certificate file setting at the bundle for the database’s region, then try again.'
  },
  RDS_NOT_OFFERED: { title: 'Its own RDS server cannot be made here', detail: true },

  // Phase 6 (Task 4): creation refuses an environment placed on a shared deployment.
  SHARED_PLACEMENT: {
    title: 'This environment runs on a shared deployment',
    hint: 'A shared deployment runs the app for it, so there is nothing to create. Place it with Place on shared deployment… instead.'
  }
}

/** A plan warning code in plain words (the warnings list under the preview). */
export const warningWords = (code: string): string | null => copyFor(code)?.title ?? null

/**
 * Plain-words copy for a code, or undefined when no screen knows it. A database code a creation
 * passes on reads with the Databases tab's copy; a creation code keeps its own words.
 */
export const copyFor = (code: string): Copy | undefined =>
  /^[A-Z][A-Z0-9_]*$/.test(code) ? (CREATE_COPY[code] ?? DB_CODE_COPY[code]) : undefined

/**
 * describeError with the creation refusals in plain words. A `detail` code keeps the server's
 * own sentence (already plain, never raw) as the hint under the copy's title.
 */
export function createError(err: unknown, fallback: string): ErrorDescription {
  const d = describeError(err, fallback)
  const copy = d.code ? copyFor(d.code) : undefined
  if (!copy) return hubError(err, fallback)
  const said = d.title !== fallback && d.title !== copy.title ? d.title : undefined
  const out: ErrorDescription = { ...d, title: copy.title }
  const hint = copy.detail ? (said ?? copy.hint) : copy.hint
  if (hint) out.hint = hint
  else delete out.hint
  return out
}

export function createToast(err: unknown, fallback: string) {
  const d = createError(err, fallback)
  toast.error(d.title, errorToastOptions(d))
}

/**
 * A creation's stored error (`CODE: sentence`, or `INTERRUPTED: note (step)`) for an ErrorNotice:
 * the code's copy as the title, the server's sentence as the hint, the raw text only in
 * "Details for support".
 */
export function creationErrorDescription(
  raw: string,
  opts: { owner?: boolean } = {}
): ErrorDescription {
  const { code, text } = splitCoded(raw)
  // An owner has no Retry and no Databases tab: their next step is to ask.
  const ownerNext = 'Ask whoever runs the Hub to retry it.'
  if (code === 'INTERRUPTED') {
    const m = /^([\s\S]*?)\s*\((\w+)\)$/.exec(text)
    const note = (m ? m[1] : text) || 'The Hub stopped'
    const step = m ? (STEP_LABELS as Record<string, string>)[m[2]] : undefined
    return {
      title: 'The Hub stopped while this ran',
      hint: `${note.replace(/\.$/, '')}${step ? ` (at ${step})` : ''}. ${opts.owner ? ownerNext : 'Retry picks up at the unfinished step.'}`,
      code,
      technical: raw
    }
  }
  const copy = code ? copyFor(code) : undefined
  const said = text && !isRawErrorText(text) ? text : undefined
  const next = opts.owner ? ownerNext : copy && !copy.detail ? copy.hint : undefined
  const hint = [said, next].filter(Boolean).join(' ')
  const d: ErrorDescription = {
    ...describeError(
      code ? { response: { data: { code } } } : null,
      copy?.title ?? 'A step failed'
    ),
    title: copy?.title ?? 'A step failed',
    technical: raw
  }
  if (code) d.code = code
  if (hint) d.hint = hint
  else delete d.hint
  return d
}

/** Full domains: at most this many extra names per environment (the Hub's own cap). */
export const MAX_EXTRA_NAMES = 4
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** The extra names as typed: lower case, each once, blanks dropped. */
export function extraNamesList(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\s,]+/)) {
    const h = raw.trim().toLowerCase().replace(/\.$/, '')
    if (h && !out.includes(h)) out.push(h)
  }
  return out
}

/** What is wrong with the extra names as typed ('' = nothing). */
export function extraNamesProblem(text: string): string {
  const list = extraNamesList(text)
  if (list.length > MAX_EXTRA_NAMES) return `At most ${MAX_EXTRA_NAMES} extra names`
  const bad = list.find((h) => !HOST_RE.test(h))
  return bad ? `${bad} is not a host name like www.example.com` : ''
}

/**
 * Where the names of a Docker environment may sit, in words: on an AWS location its domain (the
 * bare domain too) and the managed public zones of its connection; else the driver's wildcard.
 */
export function namesHint(
  location: { domain?: string | null; zones?: string[]; tls_mode?: string | null } | null,
  wildcard: string | null
): string {
  if (location) {
    const where = [
      ...new Set([...(location.domain ? [location.domain] : []), ...(location.zones ?? [])])
    ]
    const lb =
      location.tls_mode === 'load_balancer'
        ? ' Another domain gets its own certificate on the load balancer, made once (Hub administrators).'
        : ''
    return where.length
      ? `Under ${where.join(', ')} (each bare domain works too).${lb}`
      : `In a public Route 53 hosted zone the Hub manages on this location's AWS connection.${lb}`
  }
  return wildcard ? `One label under ${wildcard}.` : 'Names the agent routes.'
}
