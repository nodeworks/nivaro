// Hub deploy location (Azure, Hub program 2 idea #11): the plan. The twin of plan.ts for AWS: it
// checks what the person picked, resolves the Ubuntu image, and builds the same LocationPlan shape
// (steps of engine ops, roles, cross-step refs, plan_hash), so the run, the steps runner, the
// removal, the watchers, the agent update and reboots are the AWS location's own code:
//
//   network   the resource group `nvr-<key>`, a virtual network, one subnet, and the box's network
//             security group (the agent port open to the Hub's addresses, 80/443 to the world);
//   machine   a Standard static public IP, a network interface with the security group, and the
//             Linux VM (Ubuntu 24.04 LTS, the boot script as cloud-init custom data, managed boot
//             diagnostics on: the serial log is where the agent's fingerprint is read);
//   database  only with an Azure shared database: an Azure Database for PostgreSQL flexible server
//             whose firewall lets in the box (by its public IP: an `as: 'address'` ref, so this
//             step comes after the machine) and the Hub's addresses;
//   neon_database  a Neon shared database instead, in the Neon region of the Azure region;
//   wait, pin, enrol, register   no Azure writes (empty op lists).
//
// Let's Encrypt on Traefik is the only TLS mode (no Azure load balancer mode); the network is
// always made new. plan_hash = sha256 of the stable JSON of { input, ami (the image), steps }.

import { createHash } from 'node:crypto'
import { coversEveryone } from '../providers/cidr.js'
import {
  LOCATION_AGENT_IMAGES,
  LOCATION_AGENT_VERSION,
  unreleasedLocationImages
} from './images.js'
import {
  AGENT_PORT,
  estimateSteps,
  ipv4Cidr,
  isAzureDb,
  isNeonDb,
  keyTakenMessage,
  type LocationInput,
  type LocationPlan,
  type LocationPlanCode,
  type LocationPlanDeps,
  LocationPlanError,
  type LocationPlanOp,
  type LocationPlanStep,
  locationPlanHash,
  locationUserDataInput,
  PLAN_ENROL_HASH,
  POSTGRES_PORT,
  planImages,
  removesOf,
  type StepRef
} from './plan.js'
import type { LocationStepKey } from './types.js'
import { cidrsOverlap, DOCKER_ADDRESS_RANGE, renderUserData } from './user-data.js'

/** The Neon regions on Azure, by the Azure region they sit in. */
const NEON_AZURE: Record<string, string> = {
  eastus2: 'azure-eastus2',
  westus3: 'azure-westus3',
  germanywestcentral: 'azure-gwc'
}

/** The Neon region a location in this Azure region uses; null when Neon serves none there. */
export function neonRegionForAzure(region: string): string | null {
  return NEON_AZURE[region] ?? null
}

export const AZURE_DEFAULT_SIZE = 'Standard_B2s'
export const AZURE_DB_DEFAULT_SKU = 'Standard_B1ms'
const DB_LOGIN = 'nivaro'
const ADMIN_USER = 'nivaro'
const MAX_HUB_CIDRS = 10
const NEON_PG_VERSIONS = ['14', '15', '16', '17']
// The versions the flexible-server API version the Hub calls (2024-08-01) takes.
const AZURE_PG_VERSIONS = ['14', '15', '16']
/** The storage sizes Azure Database for PostgreSQL flexible server takes, in GiB. */
export const AZURE_PG_STORAGE_GB: readonly number[] = [
  32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384
]
const PG_DEFAULT = '16'
const NEON_PG_DEFAULT = '17'

const KEY = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const REGION = /^[a-z][a-z0-9]{2,30}$/
const SIZE = /^Standard_[A-Za-z0-9_]{2,40}$/
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const SSH_KEY =
  /^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]{40,8000}( [\x21-\x7e ]{0,200})?$/
const IMAGE = /^Canonical:ubuntu-24_04-lts:(server|server-arm64):\d+\.\d+\.\d+$/

function refuse(code: LocationPlanCode, message: string): never {
  throw new LocationPlanError(code, message)
}

/**
 * Arm64 sizes carry a `p` in their feature letters (Standard_D2ps_v5, Standard_B2pls_v2): they
 * boot the arm64 image.
 */
export function azureArchOf(size: string): 'x64' | 'arm64' {
  const m = /^Standard_[A-Z]+\d+([a-z]*)/.exec(size)
  return m?.[1].includes('p') ? 'arm64' : 'x64'
}

/** The PostgreSQL tier a size belongs to (Burstable B, General Purpose D, Memory Optimized E). */
export function pgTierOf(sku: string): 'Burstable' | 'GeneralPurpose' | 'MemoryOptimized' {
  const fam = /^Standard_([A-Z])/.exec(sku)?.[1]
  return fam === 'B' ? 'Burstable' : fam === 'E' ? 'MemoryOptimized' : 'GeneralPurpose'
}

/** A CIDR whose first address is 0.0.0.0 (Azure's "every Azure service" in a firewall rule). */
export const startsAtZero = (cidr: string) => ipv4Cidr(cidr)?.[0] === 0

/** `a.b.c.d/n` as its first and last address. */
function rangeOf(cidr: string): { start: string; end: string } {
  const [n, prefix] = ipv4Cidr(cidr) as [number, number]
  const size = prefix === 0 ? 2 ** 32 : 2 ** (32 - prefix)
  const ip = (x: number) => [24, 16, 8, 0].map((s) => (x >>> s) & 255).join('.')
  return { start: ip(n), end: ip(n + size - 1) }
}

/** The box's subnet: the network's first /24 when it is that wide, else all of it. */
function subnetCidr(cidr: string): string {
  const [base, prefix] = ipv4Cidr(cidr) as [number, number]
  if (prefix > 23) return cidr
  const ip = [24, 16, 8, 0].map((s) => (base >>> s) & 255).join('.')
  return `${ip}/24`
}

/**
 * The PostgreSQL server's name: global across Azure (`<name>.postgres.database.azure.com`), so it
 * carries a short hash of the subscription and key (stable, so the plan hash is too).
 */
export function pgServerName(subscription: string, key: string): string {
  const h = createHash('sha256').update(`${subscription}:${key}`).digest('hex').slice(0, 6)
  return `nvr-${key}-db-${h}`
}

function check(input: LocationInput): LocationInput {
  if (typeof input.key !== 'string' || !KEY.test(input.key) || input.key.includes('--'))
    refuse(
      'BAD_INPUT',
      'The key must be 2–24 lower-case letters, digits and single dashes, starting with a letter.'
    )
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 80)
    refuse('BAD_INPUT', 'Give the location a name (up to 80 characters).')
  if (!Number.isInteger(input.connection_id) || input.connection_id <= 0)
    refuse('BAD_INPUT', 'Pick the Azure connection.')
  const sub =
    typeof input.subscription_id === 'string' ? input.subscription_id.trim().toLowerCase() : ''
  if (!GUID.test(sub)) refuse('BAD_INPUT', 'Pick the subscription the location is made in.')
  if (typeof input.region !== 'string' || !REGION.test(input.region))
    refuse('BAD_INPUT', 'Pick an Azure region (like eastus or westeurope).')
  if (typeof input.instance_type !== 'string' || !SIZE.test(input.instance_type))
    refuse('BAD_INSTANCE_TYPE', `"${String(input.instance_type)}" is not an Azure VM size.`)
  if (
    !Number.isInteger(input.root_volume_gb) ||
    input.root_volume_gb < 30 ||
    input.root_volume_gb > 1024
  )
    refuse('BAD_INPUT', 'The OS disk must be 30–1024 GiB.')
  const sshKey = typeof input.ssh_public_key === 'string' ? input.ssh_public_key.trim() : ''
  if (sshKey && !SSH_KEY.test(sshKey))
    refuse('BAD_INPUT', 'That is not an OpenSSH public key (ssh-ed25519 AAAA… or ssh-rsa AAAA…).')
  if (input.key_name)
    refuse('BAD_INPUT', 'An Azure location takes an SSH public key, not a key pair name.')
  if (!Number.isInteger(input.zone_resource_id) || input.zone_resource_id <= 0)
    refuse('ZONE_NOT_MANAGED', 'Pick an Azure DNS zone the Hub manages.')
  if (input.tls_mode != null && input.tls_mode !== 'letsencrypt')
    refuse(
      'BAD_INPUT',
      "An Azure location gets its certificates from Let's Encrypt on the box (no load balancer mode)."
    )
  const acme = input.acme_email?.trim() || null
  if (!acme || !EMAIL.test(acme) || acme.length > 254)
    refuse('BAD_INPUT', "Let's Encrypt needs a contact email address.")

  if (!Array.isArray(input.hub_cidrs) || input.hub_cidrs.length === 0)
    refuse('BAD_CIDR', 'List the addresses the agent port is open to (the Hub’s address).')
  if (input.hub_cidrs.length > MAX_HUB_CIDRS)
    refuse('BAD_CIDR', `At most ${MAX_HUB_CIDRS} addresses for the agent port.`)
  for (const c of input.hub_cidrs)
    if (!ipv4Cidr(c))
      refuse('BAD_CIDR', `"${String(c)}" is not an IPv4 CIDR (like 203.0.113.7/32).`)

  const net = input.network ?? {}
  if (net.vpc_id != null || net.subnet_ids?.length)
    refuse('BAD_INPUT', 'An Azure location always makes its own network: give its address block.')
  const cidr = ipv4Cidr(net.cidr)
  if (!cidr || cidr[1] < 16 || cidr[1] > 27)
    refuse(
      'BAD_CIDR',
      'The new network needs an IPv4 block between /16 and /27 (like 10.40.0.0/16).'
    )

  let db: LocationInput['shared_database'] = null
  const d = input.shared_database
  if (isNeonDb(d)) {
    if (d.engine !== 'postgres') refuse('BAD_INPUT', 'The shared database engine is PostgreSQL.')
    if (!Number.isInteger(d.connection_id) || d.connection_id < 1)
      refuse('BAD_INPUT', 'Pick the Neon connection the shared database is made on.')
    const pg = d.pg_version == null || d.pg_version === '' ? NEON_PG_DEFAULT : String(d.pg_version)
    if (!NEON_PG_VERSIONS.includes(pg))
      refuse('BAD_INPUT', `Neon runs PostgreSQL ${NEON_PG_VERSIONS.join(', ')}.`)
    db = { engine: 'postgres', provider: 'neon', connection_id: d.connection_id, pg_version: pg }
  } else if (isAzureDb(d)) {
    if (d.engine !== 'postgres') refuse('BAD_INPUT', 'The shared database engine is PostgreSQL.')
    const sku = d.sku_name == null || d.sku_name === '' ? AZURE_DB_DEFAULT_SKU : String(d.sku_name)
    if (!SIZE.test(sku)) refuse('BAD_INSTANCE_TYPE', `"${sku}" is not a PostgreSQL size.`)
    if (!AZURE_PG_STORAGE_GB.includes(d.storage_gb))
      refuse(
        'BAD_INPUT',
        `Azure Database for PostgreSQL takes ${AZURE_PG_STORAGE_GB.join(', ')} GiB of storage.`
      )
    const pg = d.pg_version == null || d.pg_version === '' ? PG_DEFAULT : String(d.pg_version)
    if (!AZURE_PG_VERSIONS.includes(pg))
      refuse(
        'BAD_INPUT',
        `Azure Database for PostgreSQL runs ${AZURE_PG_VERSIONS.join(', ')} here.`
      )
    db = {
      engine: 'postgres',
      provider: 'azure',
      sku_name: sku,
      storage_gb: d.storage_gb,
      pg_version: pg
    }
    // The Hub makes each app's database by connecting to this server: its firewall lets in the
    // Hub's own address only, never the whole internet.
    // A range starting at 0.0.0.0 becomes a firewall rule from 0.0.0.0, which Azure reads as
    // "every Azure service, of any customer".
    if (coversEveryone(input.hub_cidrs) || input.hub_cidrs.some(startsAtZero))
      refuse(
        'DB_NEEDS_HUB_ADDRESS',
        'The shared database is open to the Hub’s address only. Give the Hub’s own address, not the whole internet.'
      )
  } else if (d) refuse('BAD_INPUT', 'The shared database is made on Azure or Neon.')

  const agentVersion = input.agent_version ?? LOCATION_AGENT_VERSION
  if (!LOCATION_AGENT_IMAGES[agentVersion])
    refuse(
      'AGENT_VERSION_UNKNOWN',
      `This Hub has no pinned image for agent ${agentVersion} (it ships ${LOCATION_AGENT_VERSION}).`
    )

  return {
    provider: 'azure',
    key: input.key,
    name,
    connection_id: input.connection_id,
    subscription_id: sub,
    region: input.region,
    network: { cidr: net.cidr as string },
    instance_type: input.instance_type,
    root_volume_gb: input.root_volume_gb,
    ssh_public_key: sshKey || null,
    zone_resource_id: input.zone_resource_id,
    tls_mode: 'letsencrypt',
    acme_email: acme,
    hub_cidrs: [...input.hub_cidrs],
    shared_database: db,
    agent_version: agentVersion
  }
}

type Rule = { protocol: 'tcp'; from_port: number; to_port: number; cidr: string }
const tcp = (port: number, cidr: string): Rule => ({
  protocol: 'tcp',
  from_port: port,
  to_port: port,
  cidr
})
const WORLD = '0.0.0.0/0'

class StepBuilder {
  readonly ops: LocationPlanOp[] = []
  readonly roles: Array<string | null> = []
  constructor(readonly key: LocationStepKey) {}
  create(role: string, type: string, fields: Record<string, unknown>): { resourceId: number } {
    this.ops.push({ action: 'create', type, fields })
    this.roles.push(role)
    return { resourceId: -this.ops.length }
  }
  ref(key: string, as?: 'external_id' | 'address'): StepRef {
    if (!this.roles.includes(key))
      throw new Error(`location plan: step ${this.key} makes no ${key}`)
    return as ? { fromStep: this.key, key, as } : { fromStep: this.key, key }
  }
  done(): LocationPlanStep {
    return { key: this.key, ops: this.ops, roles: this.roles }
  }
}

function buildSteps(input: LocationInput, image: string, domain: string): LocationPlanStep[] {
  const location = input.region
  const p = `nvr-${input.key}`
  const steps: LocationPlanStep[] = []

  // network
  const net = new StepBuilder('network')
  const rg = net.create('resource_group', 'azure.resource_group', {
    subscription_id: input.subscription_id,
    name: p,
    location
  })
  const vnet = net.create('vnet', 'azure.virtual_network', {
    resource_group: rg,
    name: `${p}-vnet`,
    location,
    address_space: input.network.cidr
  })
  net.create('subnet', 'azure.subnet', {
    virtual_network: vnet,
    name: `${p}-box`,
    cidr: subnetCidr(input.network.cidr as string)
  })
  // One group on the box's network interface: Azure takes one per interface, so the agent port
  // and the web ports share it (an address update rewrites only the agent-port rules).
  net.create('agent_sg', 'azure.network_security_group', {
    resource_group: rg,
    name: `${p}-nsg`,
    location,
    ingress: [...input.hub_cidrs.map((c) => tcp(AGENT_PORT, c)), tcp(80, WORLD), tcp(443, WORLD)]
  })
  steps.push(net.done())

  // machine
  const m = new StepBuilder('machine')
  const group = net.ref('resource_group')
  const ip = m.create('public_ip', 'azure.public_ip', {
    resource_group: group,
    name: `${p}-ip`,
    location
  })
  const nic = m.create('nic', 'azure.network_interface', {
    resource_group: group,
    name: `${p}-nic`,
    location,
    subnet: net.ref('subnet'),
    public_ip: ip,
    network_security_group: net.ref('agent_sg')
  })
  m.create('instance', 'azure.virtual_machine', {
    resource_group: group,
    name: p,
    location,
    size: input.instance_type,
    image,
    os_disk_gb: input.root_volume_gb,
    admin_username: ADMIN_USER,
    // The person's key, or the throwaway one the run makes (never planned, so never hashed).
    ssh_public_key: input.ssh_public_key ?? { runSecret: 'ssh_public_key' },
    user_data: renderUserData(locationUserDataInput(input, domain, PLAN_ENROL_HASH)),
    network_interface: nic
  })
  steps.push(m.done())

  // database (Azure shared database)
  if (isAzureDb(input.shared_database)) {
    const d = input.shared_database
    const dbs = new StepBuilder('database')
    const box = m.ref('public_ip', 'address')
    dbs.create('postgres_server', 'azure.postgres_server', {
      resource_group: group,
      name: pgServerName(input.subscription_id as string, input.key),
      location,
      version: d.pg_version,
      sku_name: d.sku_name,
      tier: pgTierOf(d.sku_name),
      storage_gb: d.storage_gb,
      admin_login: DB_LOGIN,
      admin_password: { runSecret: 'db_master_password' },
      firewall_rules: [
        { name: 'box', start_ip: box, end_ip: box },
        ...input.hub_cidrs.map((c, i) => ({ name: `hub-${i + 1}`, ...rangeOfRule(c) }))
      ]
    })
    steps.push(dbs.done())
  }

  // neon_database
  if (isNeonDb(input.shared_database)) {
    const d = input.shared_database
    const neonRegion = neonRegionForAzure(location) as string
    const neon = new StepBuilder('neon_database')
    neon.create('neon_project', 'neon.project', {
      name: `${p}-db`,
      region: neonRegion,
      pgVersion: d.pg_version
    })
    steps.push({ ...neon.done(), connection_id: d.connection_id, region: neonRegion })
  }

  for (const key of ['wait', 'pin', 'enrol', 'register'] as const)
    steps.push({ key, ops: [], roles: [] })
  return steps
}

const rangeOfRule = (cidr: string) => {
  const r = rangeOf(cidr)
  return { start_ip: r.start, end_ip: r.end }
}

function exposureOf(input: LocationInput): string[] {
  const out = ['edge 80/443 open to the world']
  if (coversEveryone(input.hub_cidrs)) out.push('agent port open to the world')
  if (isAzureDb(input.shared_database))
    out.push(`database port ${POSTGRES_PORT} open to the box and the Hub's address (TLS required)`)
  if (isNeonDb(input.shared_database))
    out.push('Neon database reachable over the internet (password + TLS)')
  return out
}

export async function planAzureLocation(
  raw: LocationInput,
  deps: LocationPlanDeps
): Promise<LocationPlan> {
  const input = check(raw)
  if (!deps.resolveImage || !deps.readAzureZone || !deps.readAzureConnection)
    throw new Error('azure location plan: the Azure reads are not wired')
  const unreleased = (deps.unreleasedImages ?? unreleasedLocationImages)(planImages(input))
  const blockers: LocationPlan['blockers'] = unreleased.length
    ? [
        {
          code: 'IMAGES_NOT_RELEASED',
          message: `This Hub release has no published images for a location yet (${unreleased.map((r) => r.split('@')[0]).join(', ')}), so it can be planned and priced but not built. Update the Hub to a release that ships them.`
        }
      ]
    : []

  const conn = await deps.readAzureConnection(input.connection_id)
  if (!conn)
    refuse('BAD_INPUT', 'Pick an Azure connection that is turned on (Hub → Outside accounts).')
  if (!conn.subscriptions.includes(input.subscription_id as string))
    refuse(
      'SUBSCRIPTION_NOT_ALLOWED',
      'That subscription is not on the connection’s list of subscriptions.'
    )

  if (isNeonDb(input.shared_database)) {
    if (!neonRegionForAzure(input.region))
      refuse(
        'NEON_REGION_UNAVAILABLE',
        `Neon has no region in ${input.region}. Pick Azure for the shared database, or a location region Neon serves (${Object.keys(NEON_AZURE).join(', ')}).`
      )
    const neon = deps.readNeonConnection
      ? await deps.readNeonConnection(input.shared_database.connection_id)
      : null
    if (!neon)
      refuse(
        'NEON_CONNECTION_UNUSABLE',
        'Pick a Neon connection that is turned on (Hub → Outside accounts).'
      )
  }

  const taken = await deps.keyTaken(input.key)
  if (taken) refuse('KEY_TAKEN', keyTakenMessage(input.key, taken))

  const zone = await deps.readAzureZone(input.zone_resource_id)
  if (!zone || zone.private)
    refuse('ZONE_NOT_MANAGED', 'Pick a public Azure DNS zone the Hub manages.')
  if (zone.connectionId !== input.connection_id)
    refuse('ZONE_NOT_MANAGED', 'The DNS zone must be managed on the same Azure connection.')
  const domain = zone.domain.trim().toLowerCase().replace(/\.$/, '')

  // Docker's own addresses on the box stay outside the network (containers reach hosts in it by
  // their own addresses).
  if (cidrsOverlap(input.network.cidr as string, DOCKER_ADDRESS_RANGE))
    refuse(
      'ADDRESS_POOL_OVERLAP',
      `${input.network.cidr} overlaps ${DOCKER_ADDRESS_RANGE}, which a location keeps for Docker's own networks. Pick a network outside it.`
    )

  const image = await deps.resolveImage({
    connectionId: input.connection_id,
    subscriptionId: input.subscription_id as string,
    region: input.region,
    arch: azureArchOf(input.instance_type)
  })
  if (typeof image !== 'string' || !IMAGE.test(image))
    refuse('IMAGE_NOT_FOUND', 'No Ubuntu 24.04 LTS image was found for that region.')

  const steps = buildSteps(input, image, domain)
  const estimate = await estimateSteps(steps, input, deps)
  return {
    provider: 'azure',
    input,
    ami: image,
    steps,
    exposure: exposureOf(input),
    estimate,
    removes: removesOf(steps),
    blockers,
    plan_hash: locationPlanHash(input, image, steps)
  }
}
