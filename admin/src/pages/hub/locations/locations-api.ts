import {
  describeError,
  type ErrorDescription,
  errorToastOptions,
  isRawErrorText
} from '@nivaro/shared'
import { type DataTag, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cents } from '../costs/cost-api'
import { hubError, RUN_ERROR_COPY } from '../hub-api'
import { PROVIDER_CODE_COPY } from '../providers/providers-api'

/**
 * AWS deploy locations (Hosting → Deploy locations): every call the admin makes to
 * /api/hub/locations, the shapes it reads back, and the words for statuses, steps and refusals.
 * All calls live here, so a change on the server side is a change in this one file. Readers are
 * tolerant: a field the server leaves out reads as empty, never as a crash.
 */

// ─── Shapes ───────────────────────────────────────────────────────────────────

export type LocationStatus =
  | 'planned'
  | 'running'
  | 'ready'
  | 'failed'
  | 'removing'
  | 'removed'
  | 'interrupted'

export type LocationKind =
  | 'build'
  | 'removal'
  | 'agent_update'
  | 'address_update'
  | 'reboot'
  | 'resize'
  | 'machine_replace'

export type LocationStepKey =
  | 'network'
  | 'edge'
  | 'database'
  | 'neon_database'
  | 'machine'
  | 'wait'
  | 'pin'
  | 'enrol'
  | 'register'
  // A reboot's steps (Hub agent 0.2.8); `wait` is shared with the build.
  | 'notify'
  | 'banner'
  | 'reboot'
  | 'stacks'
  | 'smoke'
  | 'banner_clear'
  // A resize's and a new machine's steps (loccost).
  | 'resize'
  | 'retire'
  | 'move'
  | 'repin'

/** A reboot row's steps in run order. */
export const REBOOT_STEP_ORDER: LocationStepKey[] = [
  'notify',
  'banner',
  'reboot',
  'wait',
  'stacks',
  'smoke',
  'banner_clear'
]

export const LOCATION_STEP_ORDER: LocationStepKey[] = [
  'network',
  'edge',
  'database',
  'machine',
  'wait',
  'pin',
  'enrol',
  'register'
]

export interface LocationStepState {
  key: LocationStepKey
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  at: string | null
  note: string | null
}

/** What the person picks (api services/hub/location/plan.ts `LocationInput`). */
export interface LocationInput {
  /** The cloud; absent = AWS. */
  provider?: 'azure'
  key: string
  name: string
  connection_id: number
  /** Azure: the subscription the parts are made in. */
  subscription_id?: string
  region: string
  /** Existing: vpc_id + subnet_ids (managed resource ids). New: cidr of the VPC to make. */
  network: { vpc_id?: number; subnet_ids?: number[]; cidr?: string }
  instance_type: string
  root_volume_gb: number
  key_name?: string | null
  /** Azure: an OpenSSH public key for break-glass sign-in (null = a throwaway one). */
  ssh_public_key?: string | null
  zone_resource_id: number
  tls_mode: 'letsencrypt' | 'load_balancer'
  acme_email?: string | null
  /** IPv4 ranges the agent port is open to; ['0.0.0.0/0'] = anywhere. */
  hub_cidrs: string[]
  shared_database?: SharedDatabaseInput | null
  agent_version?: string
  /** loccost: 'spot' = the machine runs on spot capacity; absent = on demand. */
  market?: 'spot'
}

/** The shared database: an RDS server in the location's network, or a Neon project. */
export type SharedDatabaseInput =
  | { engine: 'postgres'; instance_class: string; storage_gb: number }
  | { engine: 'postgres'; provider: 'neon'; connection_id: number; pg_version: string }
  /** An Azure location's Azure Database for PostgreSQL flexible server. */
  | {
      engine: 'postgres'
      provider: 'azure'
      sku_name: string
      storage_gb: number
      pg_version: string
    }

export interface LocationPlanOp {
  action: string
  type?: string
  fields?: Record<string, unknown>
  resourceId?: unknown
}

export interface LocationPlan {
  /** The cloud; absent = AWS. */
  provider?: 'azure'
  input: LocationInput
  ami: string
  steps: Array<{ key: LocationStepKey; ops: LocationPlanOp[]; roles?: Array<string | null> }>
  /** Server sentences: each a part open to the whole internet. */
  exposure: string[]
  estimate: {
    monthly_cents: number | null
    lines: Array<{ label: string; monthly_cents: number | null }>
  }
  /** What Remove would delete, in words. */
  removes: string[]
  /**
   * Why the plan cannot be started yet though it was priced (IMAGES_NOT_RELEASED until the
   * release sets its image digests). Start is refused while there is one.
   */
  blockers?: Array<{ code: string; message: string }>
  /** A spot machine: the expected price against on demand (loccost). */
  spot?: SpotSaving
  plan_hash: string
}

/** What a spot machine is expected to cost against the same machine on demand. */
export interface SpotSaving {
  spot_hourly_usd: number | null
  on_demand_monthly_cents: number | null
  spot_monthly_cents: number | null
  saving_monthly_cents: number | null
  saving_pct: number | null
  words: string
}

/** A part a build made (or would remove), with what it costs a month. */
export interface LocationPart {
  resource_id: number
  /** What the part is to the location (vpc, instance, agent_sg…); null when not said. */
  role: string | null
  type: string
  name: string
  monthly_cents: number | null
  /** Already gone (removed, or deleted at AWS by hand). */
  removed: boolean
  /** Picked, not made: Remove never deletes it. */
  adopted: boolean
}

export interface LocationSummary {
  id: number
  key: string
  /** The cloud the location runs on. */
  provider: LocationProvider
  name: string
  kind: LocationKind
  status: LocationStatus
  driver_id: number | null
  driver_name: string | null
  region: string | null
  tls_mode: 'letsencrypt' | 'load_balancer' | null
  /** The build made a shared database for its apps (database choice B). */
  shared_database: boolean
  /** Which kind of shared database: an RDS server, or a Neon project; null = none. */
  shared_database_provider: 'rds' | 'neon' | 'azure' | null
  /**
   * The Hub stopped trusting the agent (its certificate changed after an update): nothing deploys
   * there until a person checked the machine and lifts it.
   */
  suspended: boolean
  /** The ranges the agent port is open to now (the driver's list, not the planned one). */
  hub_cidrs: string[]
  /** Full domains: app names sit under this domain (the bare domain too)… */
  domain?: string | null
  /** …or in one of these public Route 53 zones the Hub manages on the same AWS connection. */
  zones?: string[]
  monthly_cents: number | null
  error_code: string | null
  created_at: string | null
  updated_at: string | null
  /** Hub agent 0.2.8: the machine's reboot status and the location's reboot settings. */
  upkeep: LocationUpkeep | null
}

/** One weekly range of a maintenance window: ISO weekdays (1 = Monday) and HH:MM. */
export interface UpkeepRange {
  days: number[]
  from: string
  to: string
}

export interface UpkeepWindow {
  ranges: UpkeepRange[]
  time_zone: string
}

/** What the agent last said about the machine (packages/hub-agent host.ts). */
export interface HostStatus {
  state: 'ok' | 'pending' | 'unreadable' | 'stale'
  reboot_required: boolean | null
  running_kernel: string
  installed_kernel: string | null
  boot_id: string | null
  booted_at: string | null
  checked_at: string | null
  reboot_requested_at: string | null
}

export interface LocationUpkeep {
  auto_reboot: boolean
  window: UpkeepWindow | null
  window_invalid: string | null
  host: HostStatus | null
  host_checked_at: string | null
  reboot_needed_since: string | null
}

export interface RebootPlan {
  location: { id: number; key: string; name: string }
  agent_version: string
  host: HostStatus | null
  reboot_needed_since: string | null
  environments: Array<{
    id: number
    key: string
    app: string
    production: boolean
    shared: string | null
    smoke: boolean
  }>
  apps: Array<{ id: number; key: string }>
  notify_people: number
  downtime: { min_minutes: number; max_minutes: number }
  window: {
    source: 'location' | 'apps' | 'none'
    open: boolean
    words: string | null
    next_opening: string | null
    message: string | null
    /** The location's own window cannot be read. */
    invalid?: boolean
  }
  /** The stacks that were healthy when planned (judged after the reboot); null = every one. */
  stacks_before?: string[] | null
  needs_reason: boolean
  smoke_suites: number
  blockers: Array<{ code: string; message: string }>
  plan_hash: string
}

export interface LocationDetail extends LocationSummary {
  plan: LocationPlan | null
  steps: LocationStepState[]
  parts: LocationPart[]
  error_text: string | null
  instance_id: string | null
  elastic_ip: string | null
  fingerprint: string | null
  agent_url: string | null
  heartbeat_at: string | null
  /** The runs that acted on this location: removals, agent and address updates (newest first). */
  runs: LocationRun[]
}

export interface LocationRun {
  id: number
  kind: LocationKind
  status: LocationStatus
  error_code: string | null
  created_at: string | null
  updated_at: string | null
}

/** One planned change of a Hub-address update (the location's own, or an app database's). */
export interface AddressChange {
  /** 'address' = the location's agent group; 'app_<n>' = one app environment's database group. */
  part: string
  id: number
  environment_id: number | null
  plan_hash: string
  /** The name to type before it starts, when the engine asks for one. */
  needs_confirm: string | null
  needs_approval: boolean
  blockers: Array<{ code: string; message: string }>
  ops: number
}

export interface AddressPlan {
  changes: AddressChange[]
  /** App environments whose database group could not be planned (their ids). */
  skipped: number[]
}

export interface RemovalPlan {
  parts: LocationPart[]
  refusal: RemovalRefusal | null
  plan_hash: string
}

/** Why a location cannot be removed yet (the remove plan's 409, or a refusal in its body). */
export interface RemovalRefusal {
  code: 'LOCATION_IN_USE' | 'DATABASES_ON_LOCATION' | 'LOCATION_BUSY' | string
  environments: Array<{ app: string; env: string }>
  shared_deployments: string[]
  databases: string[]
  /** LOCATION_BUSY: how many of its changes still run. */
  changes: number
}

export interface AgentUpdatePlan {
  from: { agent: string; traefik: string | null }
  to: { agent: string; traefik: string }
  plan_hash: string
}

/** The driver agent check: health, or the Hub's address left the agent port's list. */
export type LocationAgentCheck =
  | { state: 'ok'; agent_version: string | null; traefik_version: string | null }
  | { state: 'address_changed'; current_address: string }

// ─── Readers (tolerant) ───────────────────────────────────────────────────────

type Raw = Record<string, unknown>
const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() && Number.isFinite(Number(v))
      ? Number(v)
      : null
const strings = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => !!str(x)) : null
const unwrap = (body: unknown): unknown => (isObj(body) && 'data' in body ? body.data : body)

/** The shared database's kind from the row (or, older rows, the planned input). */
function sharedDbProvider(fromRow: unknown, planned: unknown): 'rds' | 'neon' | 'azure' | null {
  if (fromRow === 'rds' || fromRow === 'neon' || fromRow === 'azure') return fromRow
  if (!planned || typeof planned !== 'object') return null
  const p = (planned as { provider?: unknown }).provider
  return p === 'neon' ? 'neon' : p === 'azure' ? 'azure' : 'rds'
}

export type LocationProvider = 'aws' | 'azure'

/** The cloud of a row: the server's `provider`, else its plan's (absent = AWS). */
function providerOfRaw(r: Raw): LocationProvider {
  if (r.provider === 'azure') return 'azure'
  return isObj(r.plan) && r.plan.provider === 'azure' ? 'azure' : 'aws'
}

/** A location's own page (its build id): /hub/drivers/aws/:id or /hub/drivers/azure/:id. */
export const locationPath = (id: number, provider: LocationProvider = 'aws') =>
  `/hub/drivers/${provider}/${id}`

/** "AWS" / "Azure". */
export const providerWords = (p: LocationProvider) => (p === 'azure' ? 'Azure' : 'AWS')

/** The plan's input, wherever the row carries it (`input`, or `plan.input`). */
function inputOf(r: Raw): Partial<LocationInput> {
  if (isObj(r.input)) return r.input as Partial<LocationInput>
  if (isObj(r.plan) && isObj(r.plan.input)) return r.plan.input as Partial<LocationInput>
  return {}
}

function readPart(v: unknown): LocationPart | null {
  if (!isObj(v)) return null
  const id = num(v.resource_id ?? v.id)
  if (id == null) return null
  return {
    resource_id: id,
    role: str(v.role),
    type: str(v.type) ?? '',
    name:
      str(v.name) ?? str(v.external_id) ?? (str(v.role) ? roleWords(v.role as string) : `#${id}`),
    monthly_cents: num(v.monthly_cents),
    removed: !!(v.deleted || v.removed || v.deleted_at || v.gone),
    adopted: !!v.adopted
  }
}

const readParts = (v: unknown): LocationPart[] =>
  Array.isArray(v) ? v.map(readPart).filter((p): p is LocationPart => !!p) : []

export function readSummary(v: unknown): LocationSummary {
  const r = isObj(v) ? v : {}
  const input = inputOf(r)
  const driver = isObj(r.driver) ? r.driver : null
  const driverId = num(r.driver_id) ?? (driver ? num(driver.id) : null)
  const key = str(r.key) ?? str(input.key) ?? ''
  return {
    id: num(r.id) ?? 0,
    key,
    provider: providerOfRaw(r),
    name:
      str(r.name) ??
      str(input.name) ??
      // A reboot row names its location in its plan.
      (isObj(r.plan) && isObj(r.plan.location) ? str(r.plan.location.name) : null) ??
      str(driver?.name) ??
      key,
    kind: (str(r.kind) as LocationKind | null) ?? 'build',
    status: (str(r.status) as LocationStatus | null) ?? 'planned',
    driver_id: driverId,
    driver_name: str(driver?.name),
    region: str(r.region) ?? str(input.region),
    tls_mode:
      (str(r.tls_mode) ?? str(input.tls_mode)) === 'load_balancer'
        ? 'load_balancer'
        : (str(r.tls_mode) ?? str(input.tls_mode))
          ? 'letsencrypt'
          : null,
    shared_database: !!(r.shared_database ?? input.shared_database),
    shared_database_provider: sharedDbProvider(r.shared_database_provider, input.shared_database),
    suspended: !!(r.suspended ?? driver?.suspended),
    hub_cidrs: strings(r.hub_cidrs) ?? strings(driver?.hub_cidrs) ?? strings(input.hub_cidrs) ?? [],
    monthly_cents: num(r.monthly_cents ?? r.run_rate_cents),
    error_code: str(r.error_code),
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
    upkeep: readUpkeep(r.upkeep)
  }
}

const HOST_STATES = new Set(['ok', 'pending', 'unreadable', 'stale'])

function readHost(v: unknown): HostStatus | null {
  if (!isObj(v) || !HOST_STATES.has(String(v.state))) return null
  return {
    state: v.state as HostStatus['state'],
    reboot_required: v.reboot_required === true ? true : v.reboot_required === false ? false : null,
    running_kernel: str(v.running_kernel) ?? 'unknown',
    installed_kernel: str(v.installed_kernel),
    boot_id: str(v.boot_id),
    booted_at: str(v.booted_at),
    checked_at: str(v.checked_at),
    reboot_requested_at: str(v.reboot_requested_at)
  }
}

export function readUpkeep(v: unknown): LocationUpkeep | null {
  if (!isObj(v)) return null
  const w = isObj(v.window) ? v.window : null
  return {
    auto_reboot: v.auto_reboot === true,
    window:
      w && Array.isArray(w.ranges) && str(w.time_zone)
        ? { ranges: w.ranges as UpkeepRange[], time_zone: w.time_zone as string }
        : null,
    window_invalid: str(v.window_invalid),
    host: readHost(v.host),
    host_checked_at: str(v.host_checked_at),
    reboot_needed_since: str(v.reboot_needed_since)
  }
}

export function readDetail(v: unknown): LocationDetail {
  const r = isObj(v) ? v : {}
  const made = isObj(r.made) ? r.made : {}
  const plan = isObj(r.plan) ? (r.plan as unknown as LocationPlan) : null
  const parts = readParts(r.parts)
  const summary = readSummary(r)
  const sum = parts.filter((p) => !p.removed)
  return {
    ...summary,
    // The run-rate: the server's own figure, else the sum of the parts still there.
    monthly_cents:
      summary.monthly_cents ??
      (sum.length && sum.every((p) => p.monthly_cents != null)
        ? sum.reduce((n, p) => n + (p.monthly_cents as number), 0)
        : null),
    plan,
    steps: Array.isArray(r.steps) ? (r.steps as LocationStepState[]) : [],
    parts,
    error_text: str(r.error_text),
    instance_id: str(made.instance_id),
    elastic_ip: str(made.elastic_ip),
    fingerprint: str(made.fingerprint),
    agent_url: str(r.agent_url) ?? str(isObj(r.driver) ? r.driver.agent_url : null),
    heartbeat_at: str(r.heartbeat_at),
    runs: Array.isArray(r.runs)
      ? r.runs.filter(isObj).map((x) => ({
          id: num(x.id) ?? 0,
          kind: (str(x.kind) as LocationKind | null) ?? 'build',
          status: (str(x.status) as LocationStatus | null) ?? 'planned',
          error_code: str(x.error_code),
          created_at: str(x.created_at),
          updated_at: str(x.updated_at)
        }))
      : []
  }
}

function readAddressPlan(v: unknown): AddressPlan {
  const r = isObj(v) ? v : {}
  const changes = Array.isArray(r.changes) ? r.changes.filter(isObj) : []
  return {
    changes: changes.map((c) => {
      const plan = isObj(c.plan) ? c.plan : {}
      return {
        part: str(c.part) ?? 'address',
        id: num(c.id) ?? 0,
        environment_id: num(c.environment_id),
        plan_hash: str(c.plan_hash) ?? '',
        needs_confirm: str(plan.needsConfirm),
        needs_approval: !!plan.needsApproval,
        blockers: Array.isArray(plan.blockers)
          ? plan.blockers.filter(isObj).map((b) => ({
              code: str(b.code) ?? '',
              message: str(b.message) ?? ''
            }))
          : [],
        ops: Array.isArray(plan.ops) ? plan.ops.length : 0
      }
    }),
    skipped: Array.isArray(r.skipped)
      ? r.skipped.map(num).filter((n): n is number => n != null)
      : []
  }
}

function readRefusal(code: string, v: unknown): RemovalRefusal {
  const r = isObj(v) ? v : {}
  return {
    code,
    environments: Array.isArray(r.environments)
      ? r.environments.filter(isObj).map((e) => ({ app: str(e.app) ?? '', env: str(e.env) ?? '' }))
      : [],
    shared_deployments: strings(r.shared_deployments) ?? [],
    databases: strings(r.databases) ?? [],
    changes: Array.isArray(r.changes) ? r.changes.length : 0
  }
}

const REMOVAL_REFUSALS = new Set(['LOCATION_IN_USE', 'DATABASES_ON_LOCATION', 'LOCATION_BUSY'])

/** The remove plan's refusal: answered as a 409 with the code and its `details`. */
export function removalRefusalOf(err: unknown): RemovalRefusal | null {
  const body = (err as { response?: { data?: { code?: unknown; details?: unknown } } })?.response
    ?.data
  const code = typeof body?.code === 'string' ? body.code : ''
  return REMOVAL_REFUSALS.has(code) ? readRefusal(code, body?.details) : null
}

function readRemovalPlan(v: unknown): RemovalPlan {
  const r = isObj(v) ? v : {}
  const ref = isObj(r.refusal) ? r.refusal : null
  return {
    parts: readParts(r.parts),
    refusal: ref ? readRefusal(str(ref.code) ?? 'LOCATION_IN_USE', ref) : null,
    plan_hash: str(r.plan_hash) ?? ''
  }
}

// ─── Query keys (own roots: no other screen caches these shapes) ──────────────

type Tagged<K extends readonly unknown[], T> = DataTag<K, T>
const tag = <T, K extends readonly unknown[]>(k: K) => k as unknown as Tagged<K, T>

export const locationKeys: {
  all: () => readonly ['hub-locations']
  list: () => Tagged<readonly ['hub-locations', 'list'], LocationSummary[]>
  detail: (id: number) => Tagged<readonly ['hub-locations', 'detail', number], LocationDetail>
  hubAddress: () => Tagged<readonly ['hub-locations', 'hub-address'], { address: string | null }>
  agent: (
    driverId: number
  ) => Tagged<readonly ['hub-locations', 'agent', number], LocationAgentCheck>
} = {
  all: () => ['hub-locations'] as const,
  list: () => tag<LocationSummary[], readonly ['hub-locations', 'list']>(['hub-locations', 'list']),
  detail: (id: number) =>
    tag<LocationDetail, readonly ['hub-locations', 'detail', number]>([
      'hub-locations',
      'detail',
      id
    ]),
  hubAddress: () =>
    tag<{ address: string | null }, readonly ['hub-locations', 'hub-address']>([
      'hub-locations',
      'hub-address'
    ]),
  agent: (driverId: number) =>
    tag<LocationAgentCheck, readonly ['hub-locations', 'agent', number]>([
      'hub-locations',
      'agent',
      driverId
    ])
}

// ─── Calls ────────────────────────────────────────────────────────────────────

export const fetchLocations = () =>
  api.get('/hub/locations').then((r) => {
    const rows = unwrap(r.data)
    return Array.isArray(rows) ? rows.map(readSummary) : []
  })

export const fetchLocation = (id: number) =>
  api.get(`/hub/locations/${id}`).then((r) => readDetail(unwrap(r.data)))

export const fetchHubAddress = () =>
  api.get('/hub/locations/hub-address').then((r) => {
    const d = unwrap(r.data)
    return { address: isObj(d) ? str(d.address) : null }
  })

export const planLocation = (input: LocationInput) =>
  api.post('/hub/locations/plan', input).then((r) => unwrap(r.data) as LocationPlan)

export const startLocation = (input: LocationInput, planHash: string) =>
  api
    .post('/hub/locations', { input, plan_hash: planHash })
    .then((r) => ({ id: num((unwrap(r.data) as Raw | null)?.id) ?? 0 }))

export const resumeLocation = (id: number) => api.post(`/hub/locations/${id}/resume`, {})

export const planRemoval = (id: number) =>
  api.post(`/hub/locations/${id}/remove/plan`, {}).then((r) => readRemovalPlan(unwrap(r.data)))

export const startRemoval = (id: number, planHash: string, confirm: string) =>
  api
    .post(`/hub/locations/${id}/remove`, { plan_hash: planHash, confirm })
    .then((r) => ({ id: num((unwrap(r.data) as Raw | null)?.id) ?? id }))

export const planAgentUpdate = (id: number) =>
  api
    .post(`/hub/locations/${id}/agent-update/plan`, {})
    .then((r) => unwrap(r.data) as AgentUpdatePlan)

export const startAgentUpdate = (id: number, planHash: string) =>
  api.post(`/hub/locations/${id}/agent-update`, { plan_hash: planHash })

/** Hub agent 0.2.8: asks the machine for its reboot status now. */
export const checkHost = (id: number) =>
  api.post(`/hub/locations/${id}/host/check`, {}).then((r) => readUpkeep(unwrap(r.data)))

export const saveUpkeep = (
  id: number,
  body: { auto_reboot?: boolean; window?: UpkeepWindow | null }
) => api.put(`/hub/locations/${id}/upkeep`, body).then((r) => readUpkeep(unwrap(r.data)))

export const planReboot = (id: number) =>
  api.post(`/hub/locations/${id}/reboot/plan`, {}).then((r) => unwrap(r.data) as RebootPlan)

export const startReboot = (id: number, planHash: string, reason: string | null) =>
  api
    .post(`/hub/locations/${id}/reboot`, {
      plan_hash: planHash,
      ...(reason ? { outside_window_reason: reason } : {})
    })
    .then((r) => ({ id: num((unwrap(r.data) as Raw | null)?.id) ?? 0 }))

/**
 * Plans the new agent port list: the location's own change plus one per app environment whose
 * database lets the Hub in. Every one must be started (`startHubAddressUpdate`).
 */
export const planHubAddressUpdate = (id: number, cidrs: string[]) =>
  api
    .post(`/hub/locations/${id}/hub-address/plan`, { cidrs })
    .then((r) => readAddressPlan(unwrap(r.data)))

/**
 * Starts every change of the address update. Resending the whole list after a partial start is
 * safe: changes that already left `planned` are skipped (`already`).
 */
export const startHubAddressUpdate = (
  id: number,
  changes: Array<{ id: number; plan_hash: string; confirm?: string }>
) =>
  api.post(`/hub/locations/${id}/hub-address/start`, { changes }).then((r) => {
    const d = unwrap(r.data) as Raw | null
    return {
      started: Array.isArray(d?.started) ? d.started.length : 0,
      already: Array.isArray(d?.already) ? d.already.length : 0
    }
  })

/** "2 changes started, 1 was already started". */
export function startedWords(started: number, already: number): string {
  return `${started} ${started === 1 ? 'change' : 'changes'} started, ${already} ${already === 1 ? 'was' : 'were'} already started`
}

/** The counts a refused start carries in its details (some changes may have started first). */
export function partialStartOf(err: unknown): { started: number; already: number } | null {
  const det = (
    err as { response?: { data?: { details?: { started?: unknown; already?: unknown } } } }
  )?.response?.data?.details
  const started = Array.isArray(det?.started) ? det.started.length : 0
  const already = Array.isArray(det?.already) ? det.already.length : 0
  return started || already ? { started, already } : null
}

/** Copies the new list into the location once every change is applied. */
export const settleHubAddressUpdate = (id: number) =>
  api.post(`/hub/locations/${id}/hub-address/settle`, {}).then((r) => {
    const d = unwrap(r.data) as Raw | null
    return { closed: num(d?.closed) ?? 0, open: num(d?.open) ?? 0 }
  })

/** After a person checked the machine: trust the agent again. */
export const liftSuspension = (id: number) => api.post(`/hub/locations/${id}/lift-suspension`, {})

/**
 * The driver's agent check, read as a location's: the agent's versions, or that the Hub's own
 * address left the agent port's list (the agent then cannot be reached).
 */
export const fetchLocationAgent = (driverId: number): Promise<LocationAgentCheck> =>
  api.get(`/hub/drivers/${driverId}/agent`).then((r) => {
    const d = unwrap(r.data)
    const o = isObj(d) ? d : {}
    if (o.agent === 'HUB_ADDRESS_CHANGED' && str(o.current_address))
      return { state: 'address_changed', current_address: str(o.current_address) as string }
    return {
      state: 'ok',
      agent_version: str(o.agent_version),
      // Agent health says the Traefik major as a number (2 | 3); an image when it pins one.
      traefik_version:
        str(o.traefik_image) ??
        (typeof o.traefik_version === 'number'
          ? `Traefik v${o.traefik_version}`
          : str(o.traefik_version))
    }
  })

export function useLocations(enabled = true) {
  return useQuery({ queryKey: locationKeys.list(), queryFn: fetchLocations, enabled })
}

/** The ready-or-not AWS build behind a Docker driver; null for a plain Docker driver. */
export function locationForDriver(
  rows: LocationSummary[] | undefined,
  driverId: number | null | undefined
): LocationSummary | null {
  if (!rows || driverId == null) return null
  return rows.find((r) => r.kind === 'build' && r.driver_id === driverId) ?? null
}

// ─── Words ────────────────────────────────────────────────────────────────────

export const LOCATION_STEP_LABELS: Record<LocationStepKey, string> = {
  network: 'Network',
  edge: 'Load balancer and certificate',
  database: 'Shared database',
  neon_database: 'Neon database',
  machine: 'Machine',
  wait: 'Wait for the agent',
  pin: "Pin the agent's certificate",
  enrol: 'Enrol the agent',
  register: 'Save the deploy location',
  notify: 'Tell the owners',
  banner: 'Show the maintenance banner',
  reboot: 'Ask the machine to reboot',
  stacks: 'Check the stacks',
  smoke: 'Run smoke checks',
  banner_clear: 'Take the banner down',
  resize: 'Change the type',
  retire: 'Remove the old machine',
  move: 'Move the address to the new machine',
  repin: 'Pin the new machine'
}

/** A part by its role in the location ("the machine", "the agent's security group"). */
const ROLE_WORDS: Record<string, string> = {
  vpc: 'the VPC',
  subnet_a: 'the first subnet',
  subnet_b: 'the second subnet',
  internet_gateway: 'the internet gateway',
  route_table: 'the route table',
  agent_sg: 'the agent’s security group',
  edge_sg: 'the edge security group',
  lb_sg: 'the load balancer’s security group',
  db_sg: 'the database’s security group',
  certificate: 'the certificate',
  target_group: 'the target group',
  load_balancer: 'the load balancer',
  listener_https: 'the HTTPS listener',
  listener_http: 'the HTTP listener',
  rds_subnet_group: 'the RDS subnet group',
  rds_instance: 'the shared RDS server',
  neon_project: 'the Neon project',
  instance: 'the machine',
  elastic_ip: 'the elastic IP',
  resource_group: 'the resource group',
  vnet: 'the virtual network',
  subnet: 'the subnet',
  public_ip: 'the public IP',
  nic: 'the network interface',
  postgres_server: 'the shared PostgreSQL server'
}

export const roleWords = (role: string) => {
  // Full domains: another domain's certificate on the load balancer, and its place on the listener.
  const m = /^(domain_cert|listener_cert):(.+)$/.exec(role)
  if (m)
    return m[1] === 'domain_cert'
      ? `the certificate for ${m[2]}`
      : `the certificate for ${m[2]} on the HTTPS listener`
  return ROLE_WORDS[role] ?? role.replace(/_/g, ' ')
}

/** A step's label: build steps, and a removal's `driver` and `part:<role>` steps. */
export function locationStepLabel(k: string): string {
  if (k === 'driver') return 'Retire the deploy location'
  if (k.startsWith('part:')) {
    const w = roleWords(k.slice(5))
    return `Delete ${w}`
  }
  return (LOCATION_STEP_LABELS as Record<string, string>)[k] ?? k
}

export const RUN_KIND_WORDS: Record<LocationKind, string> = {
  build: 'Build',
  removal: 'Removal',
  agent_update: 'Agent update',
  address_update: 'Hub address update',
  reboot: 'Reboot',
  resize: 'Resize',
  machine_replace: 'New machine'
}

/** An address-update change's part, in words. */
export const addressPartWords = (c: Pick<AddressChange, 'part' | 'environment_id'>) =>
  c.part === 'address'
    ? 'The location’s agent port'
    : `An app’s database access${c.environment_id != null ? ` (environment ${c.environment_id})` : ''}`

/**
 * The new agent port list: every range kept except the ones being replaced, plus the Hub's
 * current address (never twice).
 */
export function replacedCidrs(list: string[], replace: string[], current: string): string[] {
  const drop = new Set(replace)
  return [...new Set([...list.filter((c) => !drop.has(c)), current])]
}

/**
 * Which of the listed ranges was the Hub's own address: the first range the build planned (the
 * form pre-fills the Hub's address there) when it is still listed, else the only /32. Null = the
 * page cannot tell, and the person picks.
 */
export function guessOldHubAddress(list: string[], planned: string[]): string | null {
  if (planned[0] && list.includes(planned[0]) && planned[0] !== '0.0.0.0/0') return planned[0]
  const singles = list.filter((c) => c.endsWith('/32'))
  return singles.length === 1 ? singles[0] : null
}

export function locationStatusWords(s: LocationStatus, kind: LocationKind = 'build'): string {
  if (kind === 'removal')
    return s === 'removed' || s === 'ready'
      ? 'Removed'
      : s === 'failed'
        ? 'Removal stopped'
        : s === 'interrupted'
          ? 'Removal interrupted'
          : 'Removing'
  if (kind === 'agent_update')
    return s === 'ready' ? 'Agent updated' : s === 'failed' ? 'Update failed' : 'Updating the agent'
  if (kind === 'resize')
    return s === 'ready'
      ? 'Resized'
      : s === 'failed'
        ? 'Resize needs a look'
        : s === 'interrupted'
          ? 'Resize interrupted'
          : 'Resizing'
  if (kind === 'machine_replace')
    return s === 'ready'
      ? 'New machine running'
      : s === 'failed'
        ? 'New machine needs a look'
        : s === 'interrupted'
          ? 'New machine interrupted'
          : 'Making a new machine'
  if (kind === 'reboot')
    return s === 'ready'
      ? 'Rebooted'
      : s === 'failed'
        ? 'Reboot needs a look'
        : s === 'interrupted'
          ? 'Reboot interrupted'
          : 'Rebooting'
  return {
    planned: 'Planned',
    running: 'Building',
    ready: 'Ready',
    failed: 'Stopped',
    removing: 'Removing',
    removed: 'Removed',
    interrupted: 'Interrupted'
  }[s]
}

export type LocationTone = 'neutral' | 'ok' | 'warn' | 'down' | 'live'

export const LOCATION_STATUS_TONE: Record<LocationStatus, LocationTone> = {
  planned: 'neutral',
  running: 'live',
  ready: 'ok',
  failed: 'down',
  removing: 'live',
  removed: 'neutral',
  interrupted: 'warn'
}

/** A status the page polls (something is moving). */
export const isLiveLocation = (s: LocationStatus) => s === 'running' || s === 'removing'

/** Half made: stopped with parts still billed. */
export const isHalfMade = (d: Pick<LocationDetail, 'status' | 'kind' | 'parts'>) =>
  d.kind === 'build' &&
  (d.status === 'failed' || d.status === 'interrupted') &&
  d.parts.some((p) => !p.removed && !p.adopted)

/** What still holds a location, in words ("orders / prod", "shared deployment acme"). */
export function refusalNames(r: RemovalRefusal): string[] {
  return [
    ...r.environments.map((e) => `${e.app} / ${e.env}`),
    ...r.shared_deployments.map((k) => `shared deployment ${k}`),
    ...r.databases.map((n) => `database ${n}`)
  ]
}

/** A part's kind, by engine type. */
export const PART_LABELS: Record<string, string> = {
  'aws.vpc': 'VPC',
  'aws.subnet': 'Subnet',
  'aws.internet_gateway': 'Internet gateway',
  'aws.route_table': 'Route table',
  'aws.security_group': 'Security group',
  'aws.security_group_rule': 'Security group rule',
  'aws.acm_certificate': 'Certificate',
  'aws.target_group': 'Target group',
  'aws.load_balancer': 'Load balancer',
  'aws.listener': 'Listener',
  'aws.listener_certificate': 'Listener certificate',
  'aws.rds_subnet_group': 'RDS subnet group',
  'aws.rds_instance': 'RDS database server',
  'aws.ec2_instance': 'EC2 machine',
  'aws.elastic_ip': 'Elastic IP',
  'azure.resource_group': 'Resource group',
  'azure.virtual_network': 'Virtual network',
  'azure.subnet': 'Subnet',
  'azure.network_security_group': 'Network security group',
  'azure.public_ip': 'Public IP',
  'azure.network_interface': 'Network interface',
  'azure.virtual_machine': 'Virtual machine',
  'azure.postgres_server': 'PostgreSQL database server',
  'neon.project': 'Neon project'
}

export const partLabel = (type: string) => PART_LABELS[type] ?? type

/** "$12.40", or words when the price is not known. */
export const monthly = (c: number | null) => (c == null ? 'Price not known' : cents(c))

/** The stale banner (spec 5.3; copy fixed by the plan). */
export function halfMadeWords(monthlyCents: number | null): string {
  return monthlyCents == null
    ? 'This location is half made and still costs money every month'
    : `This location is half made and costs about ${cents(monthlyCents)} a month`
}

export const ADDRESS_BANNER = 'Unreachable — the Hub’s address changed'

/** An exposure sentence from the plan, in the page's words (unknown ones as sent). */
export function exposureWords(line: string): string {
  const t = line.trim().toLowerCase()
  if (t.startsWith('edge 80/443'))
    return 'The machine’s web ports, 80 and 443: Let’s Encrypt needs them open.'
  if (t.startsWith('load balancer 80/443'))
    return 'The load balancer’s web ports, 80 and 443. The machine itself takes traffic only from the load balancer.'
  if (t.startsWith('agent port'))
    return 'The Hub agent’s port. Only its token and pinned certificate guard it.'
  return line.charAt(0).toUpperCase() + line.slice(1)
}

type Copy = { title: string; hint?: string; detail?: boolean }

/** Refusals and run errors of AWS and Azure deploy locations, in plain words. */
export const LOCATION_CODE_COPY: Record<string, Copy> = {
  // Cheaper machines (loccost): spot, resize, new machine.
  SPOT_PRODUCTION: {
    title: 'A spot location never carries production',
    hint: 'AWS may stop a spot machine at any time. Use an on-demand location, or mark the environment “not production” if it is not.',
    detail: true
  },
  SPOT_TYPE_FIXED: {
    title: 'AWS cannot change the type of a spot machine',
    hint: 'Make a new machine with the type you want instead (New machine…).'
  },
  SAME_MACHINE: { title: 'It already runs that type' },
  BAD_TYPE: {
    title: 'That type cannot be used here',
    hint: 'Another kind of CPU needs a new machine (New machine…); an older Xen type is not supported.',
    detail: true
  },
  NO_DATABASE: { title: 'This location has nothing of that kind to resize', detail: true },
  RESIZE_TIMEOUT: {
    title: 'The machine did not come back after its type change',
    hint: 'Check it in the AWS console.'
  },
  STACKS_NOT_STARTED: {
    title: 'Apply now did not start on every stack',
    hint: 'Press Apply now on the environments named here.',
    detail: true
  },
  NOT_AWS: { title: 'This is for AWS deploy locations only' },
  OLD_MACHINE_LIVE: {
    title: 'The old machine could not be proven gone',
    hint: 'No stack was put on the new machine. Delete the old instance, then Retry machine.',
    detail: true
  },
  STACKS_FAILED: {
    title: 'Some stacks did not come back on the new machine',
    hint: 'Press Apply now on the environments named here.',
    detail: true
  },
  MACHINE_STOPPED: {
    title: 'The machine is stopped after its type change',
    hint: 'Plan the resize to the same type again: it only starts the machine.'
  },
  NEW_MACHINE_NO_ADDRESS: {
    title: 'The new machine has no public address of its own',
    hint: 'The old machine still serves. Remove the new one; a new machine needs a subnet that gives public addresses.',
    detail: true
  },
  LOCK_LOST: {
    title: 'The run lost its lock',
    hint: 'Check the machine and its apps; plan again if it is still needed.'
  },
  SUBSCRIPTION_NOT_ALLOWED: {
    title: 'That subscription is not on the connection’s list',
    hint: 'Add it to the Azure connection under Outside accounts, or pick one it lists.'
  },
  BOOT_SCRIPT_FAILED: {
    title: 'The machine’s setup stopped before the agent started',
    hint: 'The step shows the machine console’s last lines. Remove what was made, then build again.'
  },
  IMAGE_NOT_FOUND: {
    title: 'No Ubuntu 24.04 image was found in that region',
    hint: 'Check the region name (like westeurope), or pick another region.'
  },
  LB_NEEDS_TWO_ZONES: {
    title: 'This needs public subnets in two availability zones',
    hint: 'A load balancer and a shared database both do. Pick a second subnet in another zone, or let the Hub make a new network (it always gets two).'
  },
  ZONE_NOT_MANAGED: {
    title: 'Pick a public hosted zone the Hub manages',
    hint: 'Add or adopt the Route 53 zone on the same AWS connection under Domains.'
  },
  BAD_INSTANCE_TYPE: {
    title: 'That is not an EC2 instance type',
    hint: 'For example t3.medium or m7g.large.'
  },
  BAD_CIDR: {
    title: 'An address range is not a valid IPv4 range',
    hint: 'Write each one as a.b.c.d/nn, for example 203.0.113.7/32.'
  },
  // detail: the server says whether a live location holds the key or a removed one did (a key is
  // never reused).
  KEY_TAKEN: { title: 'That key is already taken', hint: 'Pick another key.', detail: true },
  AGENT_VERSION_UNKNOWN: {
    title: 'This Hub does not know that agent version',
    hint: 'Leave the agent version as this Hub ships it.'
  },
  IMAGES_NOT_RELEASED: {
    title: 'This Hub release cannot build or update AWS locations yet',
    hint: 'Its agent and Traefik images are not published. Nothing was made; update the Hub to a release that ships them.'
  },
  INSTANCE_NOT_NITRO: {
    title: 'That instance type is too old for a location',
    hint: 'The Hub reads a new machine’s console the way only current (Nitro) types allow. Pick one such as t3.medium or m7g.large.'
  },
  ADDRESS_POOL_OVERLAP: {
    title: 'That network overlaps the addresses a location keeps for Docker',
    hint: 'A location keeps 100.64.0.0/15 for Docker’s own networks on the machine. Pick a network, or subnets, outside it.'
  },
  AMI_NOT_FOUND: {
    title: 'No Amazon Linux 2023 image was found in that region',
    hint: 'Check the region, and that the connection may read AWS’s public parameters.'
  },
  BAD_INPUT: { title: 'Something in the form is not valid', detail: true },
  STALE_PLAN: {
    title: 'The plan changed since you read it',
    hint: 'Plan again, check it, then start.'
  },
  AGENT_NEVER_ANSWERED: {
    title: 'The new machine never answered',
    hint: 'Its Hub agent did not come up within 15 minutes. Read the end of its console, then Retry or remove what was made.'
  },
  PIN_MISMATCH: {
    title: 'The agent showed another certificate than the machine reported',
    hint: 'The Hub did not enrol it. Remove what was made and build again; if it happens twice, tell whoever looks after security.'
  },
  PIN_NOT_FOUND: {
    title: 'The machine did not report its agent certificate',
    hint: 'Retry in a few minutes. If it stays, remove what was made and build again.'
  },
  AGENT_ALREADY_ENROLLED: {
    title: 'Someone already enrolled this agent',
    hint: 'The Hub did not trust it. Remove what was made and build again.'
  },
  ENROL_NOT_TAKEN: { title: 'The agent did not take the enrolment', hint: 'Retry.' },
  LOCATION_IN_USE: {
    title: 'Apps still run on this location',
    hint: 'Move or remove their environments first.'
  },
  DATABASES_ON_LOCATION: {
    title: 'Databases still live on its shared database server',
    hint: 'Move or remove those databases first.'
  },
  CONFIRM_REQUIRED: { title: 'Type the location’s key to confirm' },
  AGENT_FINGERPRINT_CHANGED: {
    title: 'The agent came back with another certificate',
    hint: 'The Hub stopped trusting this location. Check the machine, then remove and build it again.'
  },
  AGENT_TOO_OLD: {
    title: 'The agent on this location is too old',
    hint: 'Update the agent on this AWS location.'
  },
  HUB_ADDRESS_CHANGED: {
    title: ADDRESS_BANNER,
    hint: 'Update the Hub address: the agent port then opens to the new one.'
  },
  LOCATION_BUSY: {
    title: 'Something else is running on this location',
    hint: 'Wait for it to end, then try again.'
  },
  DB_NEEDS_HUB_ADDRESS: {
    title: 'Set the Hub’s address on this location before using a database on AWS'
  },
  ADDRESS_CHANGES_INCOMPLETE: {
    title: 'Not every change of the address update was sent',
    hint: 'Plan the update again and start all of its changes together.'
  },
  ADDRESS_UPDATE_OPEN: {
    title: 'An address update for this location is already open — finish or wait for it'
  },
  NOTHING_TO_DO: { title: 'The agent and Traefik are already up to date' },
  DRIVER_IN_USE: {
    title: 'A shared deployment deploys through this location',
    hint: 'Point it at another deploy location, or retire it, first.'
  },
  ALREADY_REMOVED: { title: 'This location is already removed' },
  ALREADY_RUNNING: { title: 'This already runs', hint: 'Wait for it to end.' },
  NOT_A_LOCATION: {
    title: 'This location has no deploy driver yet',
    hint: 'Let the build finish first.'
  },
  NOT_RESUMABLE: {
    title: 'This run cannot be retried',
    hint: 'Only a stopped or interrupted run picks up again.'
  },
  PIN_AMBIGUOUS: {
    title: 'The machine reported more than one agent certificate',
    hint: 'The Hub did not enrol it. Remove what was made and build again.'
  },
  PIN_MISSING: {
    title: 'The agent’s certificate was not pinned',
    hint: 'Retry; if it stays, remove what was made and build again.'
  },
  CERTIFICATE_NOT_ISSUED: {
    title: 'The load balancer’s certificate is not issued yet',
    hint: 'AWS validates it through records in the hosted zone, usually within minutes. Check that the zone answers for the domain, then Retry: the build waits for it again.'
  },
  CERTIFICATE_FAILED: {
    title: 'AWS did not issue the load balancer’s certificate',
    hint: 'Check its validation records in the hosted zone, then remove what was made and build again.'
  },
  CERTIFICATE_READ_FAILED: {
    title: 'The certificate’s status could not be read',
    hint: 'Check that the AWS key may describe ACM certificates, then Retry.'
  },
  PART_MISSING: {
    title: 'A part this build needs was not made',
    hint: 'Retry: the step makes what is missing.'
  },
  EDGE_MISSING: {
    title: 'The location’s edge address is missing',
    hint: 'Retry: the step reads it again from what was made.'
  },
  DB_PASSWORD_MISSING: {
    title: 'The shared database’s password is missing',
    hint: 'Remove what was made and build again.'
  },
  ENROL_CODE_MISSING: {
    title: 'The enrolment code is missing',
    hint: 'Remove what was made and build again.'
  },
  // Reboots (Hub agent 0.2.8)
  OUTSIDE_WINDOW: {
    title: 'The maintenance window is closed',
    hint: 'Wait for it, or say why this cannot wait and reboot now.',
    detail: true
  },
  WINDOW_INVALID: {
    title: 'The maintenance window cannot be read',
    hint: 'Set the window again under Machine updates.'
  },
  FROZEN: { title: 'An app on this machine is frozen', detail: true },
  INCIDENT_OPEN: { title: 'An incident is open on an app on this machine', detail: true },
  FREEZE_UNKNOWN: {
    title: 'The Hub could not read its freezes or incidents',
    hint: 'Try again in a moment.'
  },
  HOST_STATUS_UNSUPPORTED: {
    title: 'This machine cannot be rebooted from the Hub',
    hint: 'It was built before the Hub could reboot machines. Replace the location to get reboots.'
  },
  REBOOT_TIMEOUT: {
    title: 'The machine did not come back',
    hint: 'No new boot within 15 minutes. Check it in the cloud console (AWS or Azure).'
  },
  STACKS_UNHEALTHY: { title: 'The machine is back, but some apps are not', detail: true },
  SMOKE_FAILED: { title: 'Smoke checks failed after the reboot', detail: true },
  WINDOW_REQUIRED: {
    title: 'Set a maintenance window first',
    hint: 'Automatic reboots only happen inside this location’s own window.'
  },
  BAD_WINDOW: { title: 'That window is not complete', detail: true },
  REASON_REQUIRED: {
    title: 'Say why this cannot wait',
    hint: 'Between 10 and 500 characters; the owners see it.'
  },
  RUN_IN_PROGRESS: {
    title: 'Something is changing an app on this machine',
    hint: 'A deploy, move, scale run or upgrade is running there. Reboot once it has finished.',
    detail: true
  },
  AGENT_BUSY: {
    title: 'The agent was changing a stack when asked to reboot',
    hint: 'Nothing restarted. Try again in a few minutes.'
  },
  INTERRUPTED: {
    title: 'The Hub stopped while this reboot ran',
    hint: 'Check that the machine and its apps are back; plan a new reboot if it is still needed.'
  },
  OUTSIDE_WINDOW_ADMIN_ONLY: {
    title: 'Only an administrator on their own session can do this',
    hint: 'Sign in as yourself (not through a key or View as) to start outside the window.'
  }
}

const copyOf = (code: string | null | undefined): Copy | undefined =>
  code
    ? (LOCATION_CODE_COPY[code] ??
      (PROVIDER_CODE_COPY[code] as Copy | undefined) ??
      (RUN_ERROR_COPY[code] as Copy | undefined))
    : undefined

/** describeError with the location's refusals in plain words (then the Hub's own). */
export function locationError(err: unknown, fallback: string): ErrorDescription {
  const d = describeError(err, fallback)
  const copy =
    LOCATION_CODE_COPY[d.code ?? ''] ?? (PROVIDER_CODE_COPY[d.code ?? ''] as Copy | undefined)
  if (!copy) return hubError(err, fallback)
  const out: ErrorDescription = { ...d, title: copy.title }
  const said = d.title !== fallback && d.title !== copy.title ? d.title : undefined
  // A removal refusal names what still holds the location (apps, shared deployments, databases).
  const held = removalRefusalOf(err)
  const names = held ? refusalNames(held) : []
  const hint = names.length
    ? `Still there: ${names.join(', ')}. ${copy.hint ?? ''}`.trim()
    : copy.detail
      ? (said ?? copy.hint)
      : copy.hint
  if (hint) out.hint = hint
  else delete out.hint
  return out
}

export function locationToast(err: unknown, fallback: string) {
  const d = locationError(err, fallback)
  toast.error(d.title, errorToastOptions(d))
}

/**
 * A stored run error (`error_code` + scrubbed `error_text`) for an ErrorNotice: the code's words
 * as the title, the server's sentence under them when it is plain, the raw text only in
 * "Details for support".
 */
export function locationRunError(code: string | null, text: string | null): ErrorDescription {
  const copy = copyOf(code)
  const title = copy?.title ?? 'The build stopped'
  const said = text && !isRawErrorText(text) && !code?.startsWith('AGENT_NEVER') ? text : null
  const hint = [said, copy?.hint].filter(Boolean).join(' ')
  const d: ErrorDescription = {
    ...describeError(code ? { response: { data: { code } } } : null, title),
    title,
    ...(text ? { technical: text } : {})
  }
  if (code) d.code = code
  if (hint) d.hint = hint
  else delete d.hint
  return d
}
