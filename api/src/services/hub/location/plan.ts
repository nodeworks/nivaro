// Hub deploy location (AWS): the plan (spec 5.2–5.5, 5.10, 5.11). Checks what the person picked,
// resolves the AMI, and builds, step by step, the engine ops the run (Task 12) carries as one
// change per step:
//
//   network   the VPC, two public subnets in two zones, the internet gateway and the public route
//             table when the network is made new; always the location's own security groups
//             (agent group, and the edge group — or, in load balancer mode, the load balancer's);
//             in load balancer mode also the wildcard certificate, asked for here so its DNS
//             validation runs while the rest of the network is made;
//   edge      load balancer mode only: first waits (steps.ts) until ACM has ISSUED the certificate
//             (CreateListener refuses one still pending validation), then the target group, load
//             balancer, the 443 and 80 → 443 listeners, and the box's edge group (port 80 from the
//             load balancer);
//   database  always the RDS subnet group over the location's two subnets (apps that pick their
//             own RDS, choice A, use it); with a shared RDS database (choice B) also its security
//             group and the RDS instance;
//   neon_database  a shared Neon database (choice B on Neon) only: one Neon project, made on the
//             Neon connection the person picked (the step's own `connection_id`), in the Neon
//             region of the location's AWS region;
//   machine   the instance with its boot script, its elastic IP, and (load balancer mode) the
//             instance registered in the target group;
//   wait, pin, enrol, register   no AWS writes (empty op lists, kept so the run knows its steps).
//
// Refs: inside one step's change an op points at an earlier create with a negative ref
// ({ resourceId: -(index + 1) }), as Create app's provider step does. Across steps the plan cannot
// know resource ids yet, so it writes a placeholder the run swaps with `resolveStepRefs` once the
// earlier steps have made their parts:
//   { fromStep, key }                    → { resourceId } of the part with that role;
//   { fromStep, key, as: 'external_id' } → that part's provider id (a security group rule's
//                                          `source_group` is the AWS group id, not a ref);
//   { runSecret }                        → a value the run makes (the RDS master password), never
//                                          planned, never hashed.
// The boot script carries the enrol hash. The run makes a fresh enrol code per build, so the plan
// renders the script with PLAN_ENROL_HASH (64 zeros) and `resolveStepRefs` puts the real hash in:
// plan_hash covers the script's shape, not the hash.
//
// Every AWS read is a dep (no default here: Task 12 wires them). plan_hash = sha256 of the stable
// JSON of { input, ami, steps }; the estimate never enters it.

import { createHash } from 'node:crypto'
import {
  RDS_CA_MISSING_MESSAGE,
  RDS_PG_MAJOR,
  rdsCaReady,
  rdsTlsParameterGroup
} from '../db/rds-ca.js'
import { coversEveryone } from '../providers/cidr.js'
import type { PlanRequestOp } from '../providers/engine/contract.js'
import { NEON_REGIONS } from '../providers/neon/index.js'
import { hubImage } from '../registry.js'
import {
  LOCATION_AGENT_IMAGES,
  LOCATION_AGENT_VERSION,
  LOCATION_POSTGRES_IMAGE,
  LOCATION_REDIS_IMAGE,
  LOCATION_SELF_IMAGES,
  LOCATION_TRAEFIK_IMAGE,
  unreleasedLocationImages
} from './images.js'
import { type SpotSaving, spotSaving } from './spot-price.js'
import type { LocationStepKey } from './types.js'
import { cidrsOverlap, DOCKER_ADDRESS_RANGE, renderUserData } from './user-data.js'

// ── Input and output ──

export type LocationInput = {
  /** The cloud the location is built on; absent = AWS (every AWS field below as it was). */
  provider?: 'azure'
  key: string
  name: string
  connection_id: number
  /** Azure: the subscription (one of the connection's) the location's parts are made in. */
  subscription_id?: string
  region: string
  /** Existing: vpc_id + subnet_ids (managed resource ids). New: cidr of the VPC to make. */
  network: { vpc_id?: number; subnet_ids?: number[]; cidr?: string }
  instance_type: string
  root_volume_gb: number
  key_name?: string | null
  /**
   * Azure: an OpenSSH public key for break-glass sign-in (port 22 is never opened); null = the
   * build makes a throwaway one and never keeps its private half.
   */
  ssh_public_key?: string | null
  /** The managed aws.route53_zone (Azure: azure.dns_zone) resource the names live in. */
  zone_resource_id: number
  tls_mode: 'letsencrypt' | 'load_balancer'
  acme_email?: string | null
  /** IPv4 CIDRs the agent port is open to; ['0.0.0.0/0'] = anywhere (public_exposure). */
  hub_cidrs: string[]
  shared_database?: SharedDatabase | null
  agent_version?: string
  /**
   * 'spot' = the box runs on EC2 spot capacity (persistent request, stops when interrupted;
   * spot.ts). Absent = on demand, so a plan without it hashes exactly as before. Never for
   * production: refused wherever a production environment would land on it (spot.ts).
   */
  market?: 'spot'
}

/**
 * The location's shared database. RDS (no `provider`, the original form: an RDS PostgreSQL
 * server in the location's own network) or Neon (a Neon project on a Neon connection, in the
 * Neon region of the location's AWS region).
 */
export type SharedDatabase =
  | { engine: 'postgres'; provider?: 'rds'; instance_class: string; storage_gb: number }
  | { engine: 'postgres'; provider: 'neon'; connection_id: number; pg_version: string }
  /** An Azure location's Azure Database for PostgreSQL flexible server. */
  | {
      engine: 'postgres'
      provider: 'azure'
      sku_name: string
      storage_gb: number
      pg_version: string
    }

/** True for the Neon form of a shared database. */
export const isNeonDb = (
  d: SharedDatabase | null | undefined
): d is Extract<SharedDatabase, { provider: 'neon' }> => d?.provider === 'neon'

/** True for the RDS form of a shared database. */
export const isRdsDb = (
  d: SharedDatabase | null | undefined
): d is Extract<SharedDatabase, { instance_class: string }> =>
  !!d && (d.provider == null || d.provider === 'rds')

/** True for an Azure location's PostgreSQL flexible server. */
export const isAzureDb = (
  d: SharedDatabase | null | undefined
): d is Extract<SharedDatabase, { provider: 'azure' }> => d?.provider === 'azure'

/** The Neon region a location in this AWS region uses; null when Neon serves none there. */
export function neonRegionFor(awsRegion: string): string | null {
  const r = `aws-${awsRegion}`
  return NEON_REGIONS.includes(r) ? r : null
}

const NEON_PG_VERSIONS = ['14', '15', '16', '17']
const NEON_PG_DEFAULT = '17'

/**
 * A part an earlier step made, by its role: its resource id; `external_id` = its provider id;
 * `address` = the public IPv4 address it reports (an Azure public IP: the database firewall
 * names the box).
 */
export type StepRef = { fromStep: LocationStepKey; key: string; as?: 'external_id' | 'address' }

/** An engine op whose resourceId may still be a cross-step placeholder. */
export type LocationPlanOp = Omit<PlanRequestOp, 'resourceId'> & {
  resourceId?: number | StepRef
}

export interface LocationPlanStep {
  key: LocationStepKey
  ops: LocationPlanOp[]
  /** Parallel to ops: the role a create makes (what later steps and `made.resources` call it). */
  roles: Array<string | null>
  /** The connection this step's change runs on; unset = the location's AWS connection. */
  connection_id?: number
  /** The region its parts are priced in; unset = the location's AWS region. */
  region?: string
}

export type LocationPlan = {
  /** The cloud; absent = AWS. Never hashed on its own (the input carries it). */
  provider?: 'azure'
  input: LocationInput
  /** The machine image: an AMI id on AWS, `publisher:offer:sku:version` on Azure. */
  ami: string
  steps: LocationPlanStep[]
  exposure: string[]
  estimate: {
    monthly_cents: number | null
    lines: Array<{ label: string; monthly_cents: number | null }>
  }
  removes: string[]
  /**
   * Why this plan cannot be started yet, though it was planned and priced (today only
   * IMAGES_NOT_RELEASED: the release has not set its image digests). Start refuses the first one;
   * the page shows them beside the estimate. Never hashed.
   */
  blockers: Array<{ code: LocationPlanCode; message: string }>
  /** A spot machine: the expected price and the saving against on demand (spot.ts). Never hashed. */
  spot?: SpotSaving
  plan_hash: string
}

export interface LocationPlanDeps {
  /** Latest Amazon Linux 2023 image id for the architecture (SSM public parameter). */
  resolveAmi(a: { connectionId: number; region: string; arch: 'x86_64' | 'arm64' }): Promise<string>
  /**
   * A Neon connection the Hub may make a project on: null when there is no such connection, it
   * is not a Neon one, or it is disabled.
   */
  readNeonConnection?(connectionId: number): Promise<{ id: number; name: string } | null>
  /** A managed aws.route53_zone row; null when there is no such live managed zone. */
  readZone(
    resourceId: number
  ): Promise<{ connectionId: number; domain: string; private: boolean } | null>
  /**
   * The region's zones with their type (for a new network) and, for an existing one, each picked
   * subnet's zone, zone type and whether it is public (its route table sends 0.0.0.0/0 to an
   * internet gateway). A subnet that is not a managed subnet of that VPC on this connection is
   * left out.
   */
  readNetwork(a: {
    connectionId: number
    region: string
    vpcId: number | null
    subnetIds: number[]
  }): Promise<{
    /** `type` as EC2 DescribeAvailabilityZones' ZoneType: availability-zone | local-zone | … */
    zones: Array<{ name: string; type: string }>
    /** An existing VPC's (primary) IPv4 CIDR, as the Hub's row has it; null when unknown. */
    vpcCidr?: string | null
    subnets: Array<{
      resourceId: number
      zone: string | null
      zoneType: string | null
      public: boolean
      /** The subnet's IPv4 CIDR as the Hub's row has it; null when unknown. */
      cidr?: string | null
    }>
  }>
  /** Monthly estimate of the ops (the engine's per-type estimate()); never hashed. */
  estimate(
    ops: LocationPlanOp[],
    at: { connectionId: number; region: string }
  ): Promise<LocationPlan['estimate']>
  /**
   * Whether a location row already uses this key: true for a live one, 'removed' when only a
   * removed location's build holds it (the key stays unique, so it is never reused).
   */
  keyTaken(key: string): Promise<boolean | 'removed'>
  /** True when the Hub holds AWS's RDS certificate bundle (default: HUB_RDS_CA_FILE, rds-ca.ts). */
  rdsCaReady?(): boolean
  /** The image refs still pinned to a placeholder digest (default: images.ts). */
  unreleasedImages?(refs: readonly string[]): string[]
  /**
   * The spot price of an instance type in the region, in US dollars an hour (the newest Linux/UNIX
   * price per zone, averaged); null when AWS gave none. Read only for a spot plan.
   */
  spotPrice?(a: {
    connectionId: number
    region: string
    instanceType: string
  }): Promise<number | null>
  // ── Azure locations (azure-plan.ts); unused for AWS ──
  /** The newest Ubuntu 24.04 LTS image reference in the region (publisher:offer:sku:version). */
  resolveImage?(a: {
    connectionId: number
    subscriptionId: string
    region: string
    arch: 'x64' | 'arm64'
  }): Promise<string>
  /** A live Azure connection and its subscriptions; null when it is not one or is disabled. */
  readAzureConnection?(connectionId: number): Promise<{ subscriptions: string[] } | null>
  /** A managed azure.dns_zone row; null when there is no such live managed zone. */
  readAzureZone?(
    resourceId: number
  ): Promise<{ connectionId: number; domain: string; private: boolean } | null>
}

export type LocationPlanCode =
  | 'LB_NEEDS_TWO_ZONES'
  | 'ZONE_NOT_MANAGED'
  | 'BAD_INSTANCE_TYPE'
  | 'BAD_CIDR'
  | 'KEY_TAKEN'
  | 'AGENT_VERSION_UNKNOWN'
  | 'AMI_NOT_FOUND'
  | 'DB_NEEDS_HUB_ADDRESS'
  | 'ADDRESS_UPDATE_OPEN'
  | 'RDS_CA_MISSING'
  | 'IMAGES_NOT_RELEASED'
  | 'NEON_REGION_UNAVAILABLE'
  | 'NEON_CONNECTION_UNUSABLE'
  | 'INSTANCE_NOT_NITRO'
  | 'ADDRESS_POOL_OVERLAP'
  | 'IMAGE_NOT_FOUND'
  | 'SUBSCRIPTION_NOT_ALLOWED'
  | 'BAD_INPUT'

export class LocationPlanError extends Error {
  constructor(
    readonly code: LocationPlanCode,
    message: string
  ) {
    super(message)
    this.name = 'LocationPlanError'
  }
}

export const AGENT_PORT = 7480
export const POSTGRES_PORT = 5432
const DB_MASTER_USER = 'nivaro'
/** Placeholder enrol hash in a planned boot script; the run swaps in the real one. */
export const PLAN_ENROL_HASH = '0'.repeat(64)
const MAX_HUB_CIDRS = 10
const STANDARD_ZONE = 'availability-zone'

function refuse(code: LocationPlanCode, message: string): never {
  throw new LocationPlanError(code, message)
}

/** The KEY_TAKEN sentence: a removed location's key stays taken (the key column is unique). */
export function keyTakenMessage(key: string, taken: boolean | 'removed'): string {
  return taken === 'removed'
    ? `The key "${key}" was used by a removed location; keys are never reused. Pick another key.`
    : `A deploy location already uses the key "${key}".`
}

// ── Checks ──

const KEY = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/
// Same shape the aws.ec2_instance type accepts.
const INSTANCE_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/
const DB_CLASS = /^db\.[a-z0-9]+\.[a-z0-9]+$/
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const KEY_PAIR = /^[A-Za-z0-9._ -]{1,255}$/
const AMI = /^ami-[0-9a-f]+$/

/**
 * Instance families on the older Xen hypervisor, not Nitro. The wait step reads the new box's
 * console with GetConsoleOutput `Latest`, which only Nitro types answer, so a Xen pick would fail
 * the build at its wait with the box already billing: refused at plan instead.
 */
const XEN_FAMILIES: ReadonlySet<string> = new Set([
  't1',
  't2',
  'm1',
  'm2',
  'm3',
  'm4',
  'c1',
  'c3',
  'c4',
  'cc1',
  'cc2',
  'cg1',
  'cr1',
  'r3',
  'r4',
  'x1',
  'x1e',
  'i2',
  'i3',
  'd2',
  'g2',
  'g3',
  'g3s',
  'p2',
  'p3',
  'f1',
  'h1',
  'hi1',
  'hs1'
])

/** True for an instance type on the Nitro system (any family not in XEN_FAMILIES). */
export function isNitroType(instanceType: string): boolean {
  return !XEN_FAMILIES.has(instanceType.split('.')[0] ?? '')
}

/** IPv4 `a.b.c.d/n` as [network number, prefix]; null when it is not one or has host bits set. */
export function ipv4Cidr(v: unknown): [number, number] | null {
  if (typeof v !== 'string') return null
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v)
  if (!m) return null
  const o = m.slice(1, 5).map(Number)
  const prefix = Number(m[5])
  if (o.some((x) => x > 255) || prefix > 32) return null
  const n = ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]
  const host = prefix === 0 ? 0xffffffff : 2 ** (32 - prefix) - 1
  // A CIDR with host bits ("203.0.113.7/24") is almost always a typo for /32: refuse it.
  if (prefix < 32 && (n & host) >>> 0 !== 0) return null
  return [n, prefix]
}

const ipText = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')

/**
 * A new network's two public subnets: two /24s when the block is that wide, else its two halves
 * (the rest stays free for later).
 */
function newSubnetCidrs(cidr: string): [string, string] {
  const [base, prefix] = ipv4Cidr(cidr) as [number, number]
  const sub = prefix <= 23 ? 24 : prefix + 1
  const size = 2 ** (32 - sub)
  return [`${ipText(base)}/${sub}`, `${ipText(base + size)}/${sub}`]
}

/**
 * Graviton families run the arm64 AMI: an `a1` or any family whose letters after the generation
 * digit include `g` (t4g, m7gd, c7gn, is4gen). `g5` / `g4dn` (GPU) have no such letter: x86_64.
 */
export function archOf(instanceType: string): 'x86_64' | 'arm64' {
  const family = instanceType.split('.')[0] ?? ''
  if (family === 'a1') return 'arm64'
  const m = /^[a-z]+\d+([a-z-]*)$/.exec(family)
  return m?.[1].includes('g') ? 'arm64' : 'x86_64'
}

function check(input: LocationInput): LocationInput {
  // No `--`: AWS refuses consecutive hyphens in an RDS identifier (nvr-<key>-…).
  if (typeof input.key !== 'string' || !KEY.test(input.key) || input.key.includes('--'))
    refuse(
      'BAD_INPUT',
      'The key must be 2–24 lower-case letters, digits and single dashes, starting with a letter.'
    )
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 80)
    refuse('BAD_INPUT', 'Give the location a name (up to 80 characters).')
  if (!Number.isInteger(input.connection_id) || input.connection_id <= 0)
    refuse('BAD_INPUT', 'Pick the AWS connection.')
  if (typeof input.region !== 'string' || !REGION.test(input.region))
    refuse('BAD_INPUT', 'Pick an AWS region (like us-east-1).')
  if (typeof input.instance_type !== 'string' || !INSTANCE_TYPE.test(input.instance_type))
    refuse('BAD_INSTANCE_TYPE', `"${String(input.instance_type)}" is not an EC2 instance type.`)
  if (!isNitroType(input.instance_type))
    refuse(
      'INSTANCE_NOT_NITRO',
      `${input.instance_type} is an older (Xen) instance type. The Hub reads a new machine's console the way only Nitro types allow; pick a current type such as t3.medium or m7g.large.`
    )
  if (
    !Number.isInteger(input.root_volume_gb) ||
    input.root_volume_gb < 8 ||
    input.root_volume_gb > 1000
  )
    refuse('BAD_INPUT', 'The root disk must be 8–1000 GB.')
  const keyName = input.key_name?.trim() || null
  if (keyName && !KEY_PAIR.test(keyName)) refuse('BAD_INPUT', 'That key pair name is not valid.')
  if (!Number.isInteger(input.zone_resource_id) || input.zone_resource_id <= 0)
    refuse('ZONE_NOT_MANAGED', 'Pick a Route 53 hosted zone the Hub manages.')
  if (input.tls_mode !== 'letsencrypt' && input.tls_mode !== 'load_balancer')
    refuse('BAD_INPUT', 'TLS mode is letsencrypt or load_balancer.')
  const acme = input.acme_email?.trim() || null
  if (input.tls_mode === 'letsencrypt' && (!acme || !EMAIL.test(acme) || acme.length > 254))
    refuse('BAD_INPUT', "Let's Encrypt needs a contact email address.")

  if (!Array.isArray(input.hub_cidrs) || input.hub_cidrs.length === 0)
    refuse('BAD_CIDR', 'List the addresses the agent port is open to (the Hub’s address).')
  if (input.hub_cidrs.length > MAX_HUB_CIDRS)
    refuse('BAD_CIDR', `At most ${MAX_HUB_CIDRS} addresses for the agent port.`)
  for (const c of input.hub_cidrs)
    if (!ipv4Cidr(c))
      refuse('BAD_CIDR', `"${String(c)}" is not an IPv4 CIDR (like 203.0.113.7/32).`)

  const net = input.network ?? {}
  let network: LocationInput['network']
  if (net.vpc_id != null) {
    const subnets = Array.isArray(net.subnet_ids) ? [...new Set(net.subnet_ids)] : []
    if (!Number.isInteger(net.vpc_id) || !subnets.length || !subnets.every(Number.isInteger))
      refuse('BAD_INPUT', 'Pick the VPC and at least one of its public subnets.')
    network = { vpc_id: net.vpc_id, subnet_ids: subnets }
  } else {
    const cidr = ipv4Cidr(net.cidr)
    // AWS takes /16 – /28 for a VPC; two subnets of at least /28 need /27 or wider.
    if (!cidr || cidr[1] < 16 || cidr[1] > 27)
      refuse(
        'BAD_CIDR',
        'The new network needs an IPv4 block between /16 and /27 (like 10.40.0.0/16).'
      )
    network = { cidr: net.cidr as string }
  }

  let db: LocationInput['shared_database'] = null
  if (isNeonDb(input.shared_database)) {
    const d = input.shared_database
    if (d.engine !== 'postgres') refuse('BAD_INPUT', 'The shared database engine is PostgreSQL.')
    if (!Number.isInteger(d.connection_id) || d.connection_id < 1)
      refuse('BAD_INPUT', 'Pick the Neon connection the shared database is made on.')
    const pg = d.pg_version == null || d.pg_version === '' ? NEON_PG_DEFAULT : String(d.pg_version)
    if (!NEON_PG_VERSIONS.includes(pg))
      refuse('BAD_INPUT', `Neon runs PostgreSQL ${NEON_PG_VERSIONS.join(', ')}.`)
    // Neon is reached over the internet with a password over TLS: no Hub-address rule here.
    db = { engine: 'postgres', provider: 'neon', connection_id: d.connection_id, pg_version: pg }
  } else if (input.shared_database) {
    const d = input.shared_database
    if (d.provider != null && d.provider !== 'rds')
      refuse('BAD_INPUT', 'The shared database is made on RDS or Neon.')
    if (d.engine !== 'postgres') refuse('BAD_INPUT', 'The shared database engine is PostgreSQL.')
    if (typeof d.instance_class !== 'string' || !DB_CLASS.test(d.instance_class))
      refuse('BAD_INSTANCE_TYPE', `"${String(d.instance_class)}" is not an RDS instance class.`)
    if (!Number.isInteger(d.storage_gb) || d.storage_gb < 20 || d.storage_gb > 65536)
      refuse('BAD_INPUT', 'The shared database needs 20–65536 GB of storage.')
    db = { engine: 'postgres', instance_class: d.instance_class, storage_gb: d.storage_gb }
    // The Hub makes each app's database by connecting to this server, so the server answers the
    // Hub's address only. "Anywhere" would put a database on the open internet.
    if (coversEveryone(input.hub_cidrs))
      refuse(
        'DB_NEEDS_HUB_ADDRESS',
        'The shared database is open to the Hub’s address only. Give the Hub’s own address, not the whole internet.'
      )
  }

  const agentVersion = input.agent_version ?? LOCATION_AGENT_VERSION
  if (!LOCATION_AGENT_IMAGES[agentVersion])
    refuse(
      'AGENT_VERSION_UNKNOWN',
      `This Hub has no pinned image for agent ${agentVersion} (it ships ${LOCATION_AGENT_VERSION}).`
    )

  if (input.market != null && input.market !== 'spot')
    refuse('BAD_INPUT', 'The machine runs on demand (leave the market out) or on spot.')

  // The normalised input: what the plan (and its hash) is made of.
  return {
    key: input.key,
    name,
    connection_id: input.connection_id,
    region: input.region,
    network,
    instance_type: input.instance_type,
    root_volume_gb: input.root_volume_gb,
    key_name: keyName,
    zone_resource_id: input.zone_resource_id,
    tls_mode: input.tls_mode,
    acme_email: input.tls_mode === 'letsencrypt' ? acme : null,
    hub_cidrs: [...input.hub_cidrs],
    shared_database: db,
    agent_version: agentVersion,
    // Only when spot: an on-demand plan's input (and so its hash) is the one it always was.
    ...(input.market === 'spot' ? { market: 'spot' as const } : {})
  }
}

// ── Building the steps ──

type Rule = {
  protocol: 'tcp'
  from_port: number
  to_port: number
  cidr?: string
  source_group?: StepRef
}

const tcp = (port: number, from: string | StepRef): Rule =>
  typeof from === 'string'
    ? { protocol: 'tcp', from_port: port, to_port: port, cidr: from }
    : { protocol: 'tcp', from_port: port, to_port: port, source_group: from }

const WORLD = '0.0.0.0/0'

class StepBuilder {
  readonly ops: LocationPlanOp[] = []
  readonly roles: Array<string | null> = []
  constructor(readonly key: LocationStepKey) {}
  /** Adds a create; answers the in-change ref to it. */
  create(role: string, type: string, fields: Record<string, unknown>): { resourceId: number } {
    this.ops.push({ action: 'create', type, fields })
    this.roles.push(role)
    return { resourceId: -this.ops.length }
  }
  update(resourceId: StepRef, fields: Record<string, unknown>) {
    this.ops.push({ action: 'update', resourceId, fields })
    this.roles.push(null)
  }
  /** A later step's handle on a part this step makes. */
  ref(key: string, as?: 'external_id'): StepRef {
    if (!this.roles.includes(key))
      throw new Error(`location plan: step ${this.key} makes no ${key}`)
    return as ? { fromStep: this.key, key, as } : { fromStep: this.key, key }
  }
  done(): LocationPlanStep {
    return { key: this.key, ops: this.ops, roles: this.roles }
  }
}

/**
 * The input to the boot script for this plan (resolveStepRefs puts the real enrol hash in).
 * `trusted`: in load balancer mode Traefik trusts forwarded headers from these CIDRs only, the
 * load balancer's own subnets.
 */
export function locationUserDataInput(
  input: LocationInput,
  domain: string,
  enrolHash: string,
  trusted: string[] = []
): Parameters<typeof renderUserData>[0] {
  return {
    // Azure boxes run Ubuntu (apt); AWS ones Amazon Linux 2023 (the key is left out for AWS, so
    // the AWS boot script and its plan hash stay exactly as they were).
    ...(input.provider === 'azure' ? { os: 'ubuntu' as const } : {}),
    agentImage: LOCATION_AGENT_IMAGES[input.agent_version ?? LOCATION_AGENT_VERSION] as string,
    traefikImage: LOCATION_TRAEFIK_IMAGE,
    tlsMode: input.tls_mode,
    acmeEmail: input.acme_email ?? null,
    domain,
    hubImageRepo: hubImage(),
    redisImage: LOCATION_REDIS_IMAGE,
    postgresImage: LOCATION_POSTGRES_IMAGE,
    enrolHash,
    agentPort: AGENT_PORT,
    selfImages: [...LOCATION_SELF_IMAGES],
    trustedProxies: input.tls_mode === 'load_balancer' ? [...trusted] : []
  }
}

/** The plan's image refs: what the box boots (agent, Traefik) and what apps on it pull. */
export function planImages(input: LocationInput): string[] {
  return [
    LOCATION_AGENT_IMAGES[input.agent_version ?? LOCATION_AGENT_VERSION] as string,
    LOCATION_TRAEFIK_IMAGE,
    LOCATION_REDIS_IMAGE,
    LOCATION_POSTGRES_IMAGE
  ]
}

function buildSteps(
  input: LocationInput,
  ami: string,
  domain: string,
  zones: string[],
  /** Existing network: one picked subnet per zone (a load balancer takes at most one per zone). */
  perZone: number[],
  /** Load balancer mode: the load balancer's subnet CIDRs (Traefik trusts its headers there). */
  trusted: string[]
): LocationPlanStep[] {
  const region = input.region
  const p = `nvr-${input.key}`
  const lb = input.tls_mode === 'load_balancer'
  const steps: LocationPlanStep[] = []

  // network
  const net = new StepBuilder('network')
  // `vpc` is how this step's ops point at the VPC (an in-change ref when made here); `vpcLater` is
  // how later steps do (a step ref when made here). An existing VPC is its resource id for both.
  let vpc: StepRef | { resourceId: number }
  let vpcLater: StepRef | { resourceId: number }
  let subnets: Array<StepRef | { resourceId: number }>
  let zoneSubnets: Array<StepRef | { resourceId: number }>
  if (input.network.vpc_id != null) {
    vpc = { resourceId: input.network.vpc_id }
    vpcLater = vpc
    subnets = (input.network.subnet_ids ?? []).map((id) => ({ resourceId: id }))
    zoneSubnets = perZone.map((id) => ({ resourceId: id }))
  } else {
    const [cidrA, cidrB] = newSubnetCidrs(input.network.cidr as string)
    const v = net.create('vpc', 'aws.vpc', {
      region,
      name: `${p}-vpc`,
      cidr: input.network.cidr,
      enable_dns_support: true,
      enable_dns_hostnames: true
    })
    const a = net.create('subnet_a', 'aws.subnet', {
      region,
      name: `${p}-a`,
      vpc: v,
      cidr: cidrA,
      availability_zone: zones[0],
      map_public_ip: true
    })
    const b = net.create('subnet_b', 'aws.subnet', {
      region,
      name: `${p}-b`,
      vpc: v,
      cidr: cidrB,
      availability_zone: zones[1],
      map_public_ip: true
    })
    const igw = net.create('internet_gateway', 'aws.internet_gateway', {
      region,
      name: `${p}-igw`,
      vpc: v
    })
    net.create('route_table', 'aws.route_table', {
      region,
      name: `${p}-public`,
      vpc: v,
      internet_gateway: igw,
      subnets: [a, b]
    })
    vpc = v
    vpcLater = net.ref('vpc')
    subnets = [net.ref('subnet_a'), net.ref('subnet_b')]
    zoneSubnets = subnets
  }
  net.create('agent_sg', 'aws.security_group', {
    region,
    name: `${p}-agent`,
    description: 'Nivaro Hub agent port (the Hub only)',
    vpc,
    ingress: input.hub_cidrs.map((c) => tcp(AGENT_PORT, c))
  })
  net.create(lb ? 'lb_sg' : 'edge_sg', 'aws.security_group', {
    region,
    name: lb ? `${p}-lb` : `${p}-edge`,
    description: lb ? 'Nivaro Hub load balancer (web)' : 'Nivaro Hub edge (web)',
    vpc,
    ingress: [tcp(80, WORLD), tcp(443, WORLD)]
  })
  if (lb)
    // Asked for here, not in the edge step: ACM validates it by DNS while the rest is made, and
    // the edge step waits for ISSUED before its listener uses it.
    net.create('certificate', 'aws.acm_certificate', {
      region,
      domain: `*.${domain}`,
      alternative_names: [domain],
      zone: { resourceId: input.zone_resource_id }
    })
  steps.push(net.done())
  const agentSg = net.ref('agent_sg')

  // edge (load balancer mode)
  let edgeSg: StepRef
  let targetGroup: StepRef | null = null
  if (lb) {
    const edge = new StepBuilder('edge')
    const tg = edge.create('target_group', 'aws.target_group', {
      region,
      name: `${p}-tg`,
      protocol: 'HTTP',
      port: 80,
      vpc: vpcLater,
      target_type: 'instance',
      // Traefik's ping (user data): any other path on an unknown host is a 404 = unhealthy.
      health_check_path: '/ping'
    })
    const balancer = edge.create('load_balancer', 'aws.load_balancer', {
      region,
      name: `${p}-lb`,
      type: 'application',
      scheme: 'internet-facing',
      subnets: zoneSubnets,
      security_groups: [net.ref('lb_sg')],
      ip_address_type: 'ipv4'
    })
    edge.create('listener_https', 'aws.listener', {
      region,
      load_balancer: balancer,
      port: 443,
      protocol: 'HTTPS',
      certificate: net.ref('certificate'),
      default_action: 'forward',
      target_group: tg
    })
    edge.create('listener_http', 'aws.listener', {
      region,
      load_balancer: balancer,
      port: 80,
      protocol: 'HTTP',
      default_action: 'redirect_https'
    })
    // The box serves plain HTTP behind the load balancer and takes it from the balancer only.
    edge.create('edge_sg', 'aws.security_group', {
      region,
      name: `${p}-edge`,
      description: 'Nivaro Hub edge (from the load balancer only)',
      vpc: vpcLater,
      ingress: [tcp(80, net.ref('lb_sg', 'external_id'))]
    })
    steps.push(edge.done())
    edgeSg = edge.ref('edge_sg')
    targetGroup = edge.ref('target_group')
  } else edgeSg = net.ref('edge_sg')

  // database: the subnet group every location has (RDS needs subnets in two zones), and the
  // shared database when picked.
  const dbs = new StepBuilder('database')
  const group = dbs.create('rds_subnet_group', 'aws.rds_subnet_group', {
    region,
    name: `${p}-rds`,
    description: 'Nivaro Hub location databases',
    subnets: zoneSubnets
  })
  if (isRdsDb(input.shared_database)) {
    const d = input.shared_database
    // The box reaches the database as a member of its agent group (every box carries it).
    const sg = dbs.create('db_sg', 'aws.security_group', {
      region,
      name: `${p}-db`,
      description: 'Nivaro Hub shared database (from the location box and the Hub)',
      vpc: vpcLater,
      // The box (agent group) and the Hub's address: the Hub creates each app's database here.
      ingress: [
        tcp(POSTGRES_PORT, net.ref('agent_sg', 'external_id')),
        ...input.hub_cidrs.map((c) => tcp(POSTGRES_PORT, c))
      ]
    })
    // rds.force_ssl = 1: the database itself refuses a connection without TLS.
    const params = dbs.create(
      'rds_params',
      'aws.rds_parameter_group',
      rdsTlsParameterGroup({
        region,
        name: `${p}-db-tls`,
        engine: 'postgres',
        major: RDS_PG_MAJOR
      })
    )
    dbs.create('rds_instance', 'aws.rds_instance', {
      region,
      name: `${p}-db`,
      engine: 'postgres',
      // The parameter group's family is this major's.
      engine_version: RDS_PG_MAJOR,
      parameter_group: params,
      instance_class: d.instance_class,
      allocated_storage_gb: d.storage_gb,
      storage_type: 'gp3',
      multi_az: false,
      master_username: DB_MASTER_USER,
      master_password: { runSecret: 'db_master_password' },
      subnet_group: group,
      security_groups: [sg],
      publicly_accessible: true,
      storage_encrypted: true
    })
  }
  steps.push(dbs.done())

  // neon_database: the Neon project, on its own connection, in the matching Neon region.
  if (isNeonDb(input.shared_database)) {
    const d = input.shared_database
    const neonRegion = neonRegionFor(region) as string
    const neon = new StepBuilder('neon_database')
    neon.create('neon_project', 'neon.project', {
      name: `${p}-db`,
      region: neonRegion,
      pgVersion: d.pg_version
    })
    steps.push({ ...neon.done(), connection_id: d.connection_id, region: neonRegion })
  }

  // machine
  const m = new StepBuilder('machine')
  const box = m.create('instance', 'aws.ec2_instance', {
    region,
    name: p,
    instance_type: input.instance_type,
    image_id: ami,
    subnet: subnets[0],
    security_groups: [agentSg, edgeSg],
    ...(input.key_name ? { key_name: input.key_name } : {}),
    root_volume_gb: input.root_volume_gb,
    ...(input.market === 'spot' ? { market: 'spot' } : {}),
    user_data: renderUserData(locationUserDataInput(input, domain, PLAN_ENROL_HASH, trusted))
  })
  m.create('elastic_ip', 'aws.elastic_ip', { region, name: `${p}-ip`, instance: box })
  if (targetGroup) m.update(targetGroup, { targets: [box] })
  steps.push(m.done())

  for (const key of ['wait', 'pin', 'enrol', 'register'] as const)
    steps.push({ key, ops: [], roles: [] })
  return steps
}

// ── Exposure, removal list, hash ──

function exposureOf(input: LocationInput): string[] {
  const out = [
    input.tls_mode === 'load_balancer'
      ? 'load balancer 80/443 open to the world'
      : 'edge 80/443 open to the world'
  ]
  if (coversEveryone(input.hub_cidrs)) out.push('agent port open to the world')
  if (isRdsDb(input.shared_database)) out.push("database port open to the Hub's address")
  if (isNeonDb(input.shared_database))
    out.push('Neon database reachable over the internet (password + TLS)')
  return out
}

export const LABELS: Record<string, string> = {
  'azure.resource_group': 'Resource group',
  'azure.virtual_network': 'Virtual network',
  'azure.subnet': 'Subnet',
  'azure.network_security_group': 'Network security group',
  'azure.public_ip': 'Public IP',
  'azure.network_interface': 'Network interface',
  'azure.virtual_machine': 'Virtual machine',
  'azure.postgres_server': 'PostgreSQL server',
  'aws.vpc': 'VPC',
  'aws.subnet': 'Subnet',
  'aws.internet_gateway': 'Internet gateway',
  'aws.route_table': 'Route table',
  'aws.security_group': 'Security group',
  'aws.acm_certificate': 'Certificate',
  'aws.target_group': 'Target group',
  'aws.load_balancer': 'Load balancer',
  'aws.listener': 'Listener',
  'aws.listener_certificate': 'Listener certificate',
  'aws.rds_subnet_group': 'RDS subnet group',
  'aws.rds_instance': 'RDS instance',
  'aws.rds_parameter_group': 'RDS parameter group',
  'aws.ec2_instance': 'EC2 instance',
  'aws.elastic_ip': 'Elastic IP',
  'neon.project': 'Neon project'
}

/** What Remove deletes: every part the build makes (never an adopted network, never the zone). */
export function removesOf(steps: LocationPlanStep[]): string[] {
  const out: string[] = []
  for (const s of steps)
    for (const op of s.ops) {
      if (op.action !== 'create' || !op.type) continue
      const f = op.fields ?? {}
      const name =
        op.type === 'aws.listener'
          ? `port ${String(f.port)}`
          : op.type === 'aws.acm_certificate'
            ? String(f.domain)
            : String(f.name)
      out.push(`${LABELS[op.type] ?? op.type} ${name}`)
    }
  return out
}

/** Stable JSON: object keys sorted, undefined left out. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`)
      .join(',')}}`
  return JSON.stringify(v ?? null)
}

export function locationPlanHash(input: LocationInput, ami: string, steps: LocationPlanStep[]) {
  return createHash('sha256').update(stable({ input, ami, steps })).digest('hex')
}

// ── The plan ──

export async function planLocation(
  raw: LocationInput,
  deps: LocationPlanDeps
): Promise<LocationPlan> {
  // An Azure location: its own checks and parts (azure-plan.ts), the same plan shape.
  if (raw && typeof raw === 'object' && raw.provider === 'azure') {
    const { planAzureLocation } = await import('./azure-plan.js')
    return planAzureLocation(raw, deps)
  }
  const input = check(raw)
  // Placeholder digests (images.ts) until the release sets them: a box built now could not pull
  // its agent and would bill until removed. The plan is still made and priced, so a person can see
  // what a location would cost; only its start is refused (run.ts startLocationBuild).
  const unreleased = (deps.unreleasedImages ?? unreleasedLocationImages)(planImages(input))
  const blockers: LocationPlan['blockers'] = unreleased.length
    ? [
        {
          code: 'IMAGES_NOT_RELEASED',
          message: `This Hub release has no published images for a location yet (${unreleased.map((r) => r.split('@')[0]).join(', ')}), so it can be planned and priced but not built. Update the Hub to a release that ships them.`
        }
      ]
    : []
  // The Hub signs in to the shared database with its master login over the RDS endpoint: it must
  // be able to check that endpoint's certificate first (rds-ca.ts).
  if (isRdsDb(input.shared_database) && !(deps.rdsCaReady ?? rdsCaReady)())
    refuse('RDS_CA_MISSING', RDS_CA_MISSING_MESSAGE)
  if (isNeonDb(input.shared_database)) {
    if (!neonRegionFor(input.region))
      refuse(
        'NEON_REGION_UNAVAILABLE',
        `Neon has no region in ${input.region}. Pick RDS for the shared database, or a location region Neon serves (${NEON_REGIONS.filter(
          (r) => r.startsWith('aws-')
        )
          .map((r) => r.slice(4))
          .join(', ')}).`
      )
    const conn = deps.readNeonConnection
      ? await deps.readNeonConnection(input.shared_database.connection_id)
      : null
    if (!conn)
      refuse(
        'NEON_CONNECTION_UNUSABLE',
        'Pick a Neon connection that is turned on (Hub → Outside accounts).'
      )
  }

  const taken = await deps.keyTaken(input.key)
  if (taken) refuse('KEY_TAKEN', keyTakenMessage(input.key, taken))

  const zone = await deps.readZone(input.zone_resource_id)
  if (!zone || zone.private)
    refuse('ZONE_NOT_MANAGED', 'Pick a public Route 53 hosted zone the Hub manages.')
  if (zone.connectionId !== input.connection_id)
    refuse('ZONE_NOT_MANAGED', 'The hosted zone must be managed on the same AWS connection.')
  const domain = zone.domain.trim().toLowerCase().replace(/\.$/, '')

  // Zones: every location spans two standard availability zones (a load balancer and RDS both
  // need it, and Create app's own-RDS choice uses the location's subnet group). A new network
  // takes the region's first two; an existing one must already have public subnets in two.
  const existing = input.network.vpc_id != null
  const picked = existing ? (input.network.subnet_ids ?? []) : []
  const seen = await deps.readNetwork({
    connectionId: input.connection_id,
    region: input.region,
    vpcId: existing ? (input.network.vpc_id as number) : null,
    subnetIds: picked
  })
  let zones: string[] = []
  const perZone: number[] = []
  if (existing) {
    const known = new Map(seen.subnets.map((s) => [s.resourceId, s]))
    const missing = picked.filter((id) => !known.has(id))
    if (missing.length)
      refuse('BAD_INPUT', `Subnet ${missing.join(', ')} is not a managed subnet of that VPC.`)
    const used = new Set<string>()
    for (const id of picked) {
      const sub = known.get(id) as (typeof seen.subnets)[number]
      if (!sub.public)
        refuse('BAD_INPUT', `Subnet ${id} is not public (no route to an internet gateway).`)
      if (sub.zoneType !== STANDARD_ZONE || !sub.zone)
        refuse(
          'BAD_INPUT',
          `Subnet ${id} is not in a standard availability zone (Local and Wavelength zones are not supported).`
        )
      if (!used.has(sub.zone as string)) {
        used.add(sub.zone as string)
        perZone.push(id)
      }
    }
    if (perZone.length < 2)
      refuse(
        'LB_NEEDS_TWO_ZONES',
        'A location needs public subnets in two availability zones (load balancer and databases).'
      )
  } else {
    zones = [...new Set(seen.zones.filter((z) => z.type === STANDARD_ZONE).map((z) => z.name))]
      .sort()
      .slice(0, 2)
    if (zones.length < 2)
      refuse('LB_NEEDS_TWO_ZONES', `${input.region} has fewer than two availability zones here.`)
  }

  // Load balancer mode: Traefik trusts X-Forwarded-* only from the load balancer's own subnets
  // (one per zone; its nodes take addresses there), never the whole VPC: anything else in the VPC
  // that reached port 80 could claim https or another client address. A new network's subnets
  // are the plan's own; an existing one's are the rows' (a secondary VPC block is covered too).
  const trusted: string[] = []
  if (input.tls_mode === 'load_balancer') {
    if (existing) {
      const cidrOf = new Map(seen.subnets.map((x) => [x.resourceId, x.cidr ?? null]))
      for (const id of perZone) {
        const c = cidrOf.get(id)
        if (!c || !ipv4Cidr(c))
          refuse(
            'BAD_INPUT',
            `The Hub does not know subnet ${id}’s address range yet. Refresh the subnet on its connection, then plan again.`
          )
        trusted.push(c)
      }
    } else trusted.push(...newSubnetCidrs(input.network.cidr as string))
  }
  // Docker's own addresses on the box (user-data.ts DOCKER_ADDRESS_RANGE) must stay outside the
  // trusted ranges (a container must never pass for the load balancer) and the VPC (containers
  // reach VPC hosts, such as RDS, by their own addresses).
  const vpcCidr = existing ? (seen.vpcCidr ?? null) : (input.network.cidr ?? null)
  const clash = [...(vpcCidr ? [vpcCidr] : []), ...trusted].filter((c) =>
    cidrsOverlap(c, DOCKER_ADDRESS_RANGE)
  )
  if (clash.length)
    refuse(
      'ADDRESS_POOL_OVERLAP',
      `${[...new Set(clash)].join(', ')} overlaps ${DOCKER_ADDRESS_RANGE}, which a location keeps for Docker's own networks. Pick a network outside it.`
    )

  const ami = await deps.resolveAmi({
    connectionId: input.connection_id,
    region: input.region,
    arch: archOf(input.instance_type)
  })
  if (typeof ami !== 'string' || !AMI.test(ami))
    refuse('AMI_NOT_FOUND', 'No Amazon Linux 2023 image was found for that region.')

  const steps = buildSteps(input, ami, domain, zones, perZone, trusted)
  const estimate = await estimateSteps(steps, input, deps)
  const spot =
    input.market === 'spot'
      ? await spotSaving(input, {
          onDemandMonthlyCents: async () =>
            (
              await deps.estimate(
                [
                  {
                    action: 'create',
                    type: 'aws.ec2_instance',
                    fields: { name: `nvr-${input.key}`, instance_type: input.instance_type }
                  }
                ],
                { connectionId: input.connection_id, region: input.region }
              )
            ).monthly_cents,
          spotPrice: deps.spotPrice
        })
      : undefined
  return {
    input,
    ami,
    steps,
    exposure: exposureOf(input),
    estimate,
    removes: removesOf(steps),
    blockers,
    ...(spot ? { spot } : {}),
    plan_hash: locationPlanHash(input, ami, steps)
  }
}

/**
 * The estimate of every step, each priced on its own connection and region (a Neon step on the
 * Neon connection): one estimate per connection, merged in step order.
 */
export async function estimateSteps(
  steps: LocationPlanStep[],
  input: LocationInput,
  deps: LocationPlanDeps
): Promise<LocationPlan['estimate']> {
  const groups: Array<{ connectionId: number; region: string; ops: LocationPlanOp[] }> = []
  for (const s of steps) {
    const connectionId = s.connection_id ?? input.connection_id
    const region = s.region ?? input.region
    const last = groups[groups.length - 1]
    if (last && last.connectionId === connectionId && last.region === region)
      last.ops.push(...s.ops)
    else groups.push({ connectionId, region, ops: [...s.ops] })
  }
  const lines: LocationPlan['estimate']['lines'] = []
  let total: number | null = 0
  for (const g of groups) {
    if (!g.ops.some((o) => o.action === 'create')) continue
    const e = await deps.estimate(g.ops, { connectionId: g.connectionId, region: g.region })
    lines.push(...e.lines)
    total = total == null || e.monthly_cents == null ? null : total + e.monthly_cents
  }
  return { monthly_cents: total, lines }
}

// ── For the run ──

export interface StepValues {
  /** Parts made by earlier steps, by role (nivaro_hub_resources ids; `made.resources`). */
  resources: Record<string, number>
  /** Provider ids by role, for refs a field takes as text (a rule's source security group). */
  externalIds?: Record<string, string>
  /** Values the run makes and never plans (by runSecret name). */
  secrets?: Record<string, string>
  /** Public IPv4 addresses by role, for `as: 'address'` refs (an Azure public IP's). */
  addresses?: Record<string, string>
  /** The SHA-256 of this build's enrol code (hex); required for a step whose ops boot a box. */
  enrolHash?: string
}

const isStepRef = (v: Record<string, unknown>): boolean =>
  typeof v.fromStep === 'string' && typeof v.key === 'string'

function swap(v: unknown, values: StepValues): unknown {
  if (Array.isArray(v)) return v.map((x) => swap(x, values))
  if (!v || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  if (isStepRef(o)) {
    const key = o.key as string
    if (o.as === 'external_id') {
      const id = values.externalIds?.[key]
      if (!id)
        throw new Error(`location step ref: the ${key} id from ${String(o.fromStep)} is missing`)
      return id
    }
    if (o.as === 'address') {
      const ip = values.addresses?.[key]
      if (!ip)
        throw new Error(
          `location step ref: the ${key} address from ${String(o.fromStep)} is missing`
        )
      return ip
    }
    const id = values.resources[key]
    if (!Number.isInteger(id) || id <= 0)
      throw new Error(`location step ref: ${key} from ${String(o.fromStep)} was not made`)
    return { resourceId: id }
  }
  if (typeof o.runSecret === 'string' && Object.keys(o).length === 1) {
    const s = values.secrets?.[o.runSecret]
    if (!s) throw new Error(`location step ref: run value ${o.runSecret} is missing`)
    return s
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, swap(x, values)]))
}

/**
 * The run's engine ops for one step: cross-step refs swapped for the parts earlier steps made,
 * run-made values filled in, and the real enrol hash put into a boot script. In-change (negative)
 * refs stay as they are. Throws when anything it needs is missing — a box is never booted with
 * the placeholder hash.
 */
export function resolveStepRefs(ops: LocationPlanOp[], values: StepValues): PlanRequestOp[] {
  return ops.map((op) => {
    const out = { ...op, ...(op.fields ? { fields: swap(op.fields, values) } : {}) } as Record<
      string,
      unknown
    >
    if (op.resourceId !== undefined) {
      const r = swap(op.resourceId, values)
      out.resourceId = typeof r === 'number' ? r : (r as { resourceId: number }).resourceId
    }
    const fields = out.fields as Record<string, unknown> | undefined
    if (typeof fields?.user_data === 'string') {
      const marker = `HUB_AGENT_ENROL_HASH: "${PLAN_ENROL_HASH}"`
      const hash = values.enrolHash
      if (!hash || !/^[0-9a-f]{64}$/.test(hash) || hash === PLAN_ENROL_HASH)
        throw new Error('location step ref: the boot script needs this build’s enrol hash')
      if (!fields.user_data.includes(marker))
        throw new Error('location step ref: the boot script has no enrol hash to fill')
      out.fields = {
        ...fields,
        user_data: fields.user_data.replace(marker, `HUB_AGENT_ENROL_HASH: "${hash}"`)
      }
    }
    return out as unknown as PlanRequestOp
  })
}
