// Create app on an AWS deploy location: what the location says about itself, read once for the
// planner (gather.ts) so the planner stays pure. A driver the location build made carries
// `location_build_id`; the build row says whether it is ready and how TLS is done (the plan's
// `input.tls_mode`), and the driver's own config names the domain every app name must sit under.
// Null = not an AWS location (a plain Docker driver is never judged here).
//
// Spec 5.10: it also says which database choices the location offers — its shared RDS (choice B,
// the db server row the build linked) and its RDS subnet group (choice A needs it).
//
// Full domains (2026-11-29): the managed public Route 53 zones on the location's connection (an
// environment may use the bare domain or a name in another such zone), the load balancer's alias
// target (a zone apex gets an ALIAS A record to it), the location's elastic IP (letsencrypt mode:
// an apex gets an A record to it) and the domains whose certificate is already on the HTTPS
// listener (load balancer mode: one ACM certificate per other domain, made once, `made.resources`
// role `domain_cert:<domain>` and its listener certificate `listener_cert:<domain>`).
import { db } from '../../../db/index.js'
import { rdsCaReady } from '../db/rds-ca.js'
import type { DockerDriverRow } from '../drivers.js'
import { readLocationBuild } from '../location/store.js'
import {
  locationZoneCount,
  MAX_LOCATION_ZONES,
  type NameZone,
  namesNotHeld
} from './extra-names.js'

export interface LocationRules {
  /** The location build's status ('ready' is the only one apps may be created on). */
  buildStatus: string
  /** letsencrypt: Traefik gets certificates; load_balancer: one wildcard certificate at the LB. */
  tlsMode: 'letsencrypt' | 'load_balancer'
  /** The domain app names must end with (no leading dot, lower case); null when unknown. */
  domain: string | null
  /** The AWS connection the location was built with (its app RDS parts are made on it). */
  connectionId?: number | null
  /** The database server the location's shared RDS is linked as (choice B); null = none. */
  sharedDbServerId?: number | null
  /** The shared database is a Neon project (no RDS certificate bundle needed to reach it). */
  sharedDbNeon?: boolean
  /**
   * The shared database's certificate chains to public roots (Azure Database for PostgreSQL on an
   * Azure location): like Neon, it needs no RDS certificate bundle.
   */
  sharedDbPublicTls?: boolean
  /** The cloud the location runs on (absent = aws). */
  provider?: 'aws' | 'azure'
  /** The location made an RDS subnet group (choice A, an app's own RDS, needs it). */
  rdsSubnetGroup?: boolean
  /**
   * The Hub holds AWS's RDS certificate bundle (HUB_RDS_CA_FILE): choices A and B are refused
   * without it (RDS_CA_MISSING), since the Hub signs in to them with the master login.
   */
  rdsCa?: boolean
  /** The location build's id (its `made.resources` keeps the per-domain certificates). */
  buildId?: number
  /** The AWS region the location runs in. */
  region?: string | null
  /** Managed public Route 53 zones on the location's connection (its own zone included). */
  zones?: NameZone[]
  /** The location's own zone (the driver's dns_zone_resource_id), when known. */
  zoneResourceId?: number | null
  /** Load balancer mode: what an apex ALIAS A record points at. */
  loadBalancer?: { dnsName: string; zoneId: string } | null
  /** Load balancer mode: the HTTPS listener's resource id (extra certificates attach to it). */
  httpsListenerId?: number | null
  /** Letsencrypt mode: the box's elastic IP (an apex A record points at it). */
  elasticIp?: string | null
  /** Load balancer mode: domains whose certificate is on the listener (the location's own first). */
  certDomains?: string[]
  /**
   * Full domains: every environment placed on the location's driver and the names it uses (base
   * host, hostnames, extra names), for the agent's zone list. null = the read failed (the plan
   * refuses ZONES_UNKNOWN); absent = none (a hand-built rule in tests).
   */
  driverNames?: Array<{ envId: number; names: string[] }> | null
  /**
   * loccost: the location's machine runs on spot (AWS may stop it): no environment created here
   * may count as production (spot.ts).
   */
  spot?: boolean
}

/** made.resources roles of a domain's certificate and of its listener certificate. */
export const domainCertRole = (domain: string) => `domain_cert:${domain}`
export const listenerCertRole = (domain: string) => `listener_cert:${domain}`

const bare = (s: unknown) =>
  typeof s === 'string'
    ? s
        .trim()
        .toLowerCase()
        .replace(/^\*?\./, '')
        .replace(/\.$/, '')
    : ''

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** The zone resource's own name: the domain when the driver config does not carry one. */
async function zoneDomain(resourceId: unknown): Promise<string> {
  const id = Number(resourceId)
  if (!Number.isInteger(id) || id < 1) return ''
  const r = (await db('nivaro_hub_resources')
    .where({ id })
    .whereNull('deleted_at')
    .first('name', 'observed')) as Record<string, unknown> | undefined
  if (!r) return ''
  let observed: unknown = null
  try {
    const o = typeof r.observed === 'string' ? JSON.parse(r.observed) : r.observed
    observed = isRecord(o) ? ((isRecord(o.fields) ? o.fields.name : undefined) ?? o.name) : null
  } catch {
    observed = null
  }
  return bare(observed ?? r.name)
}

/** The resource id a location build made for a role (`made.resources`), or null. */
export function madeResourceId(
  made: { resources?: Record<string, unknown> } | null | undefined,
  role: string
): number | null {
  const n = Number(made?.resources?.[role])
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

const parse = (raw: unknown): Record<string, unknown> | null => {
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw
    return isRecord(o) ? o : null
  } catch {
    return null
  }
}

/**
 * The managed PUBLIC Route 53 zones on a connection: live `aws.route53_zone` rows (made or
 * adopted, shared scope) whose observation does not say private. A read that fails = none.
 */
export async function managedPublicZones(
  connectionId: number,
  /** The zone type: Route 53 for an AWS location, Azure DNS for an Azure one. */
  zoneType = 'aws.route53_zone'
): Promise<NameZone[]> {
  if (!Number.isInteger(connectionId) || connectionId < 1) return []
  let rows: Array<Record<string, unknown>> = []
  try {
    rows = (await db('nivaro_hub_resources')
      .where({ connection_id: connectionId, type: zoneType, scope: 'shared' })
      .whereNull('deleted_at')
      .select('id', 'name', 'observed')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
  const out: NameZone[] = []
  for (const r of rows) {
    const o = parse(r.observed)
    const f = o && isRecord(o.fields) ? o.fields : null
    // Public only when the observation says so: a zone not read yet is never offered.
    if (f?.private !== false) continue
    const name = bare(f?.name ?? o?.name ?? r.name)
    if (name && !out.some((z) => z.name === name)) out.push({ resourceId: Number(r.id), name })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** A made part's observed fields (null = no such live row). */
async function observedFields(id: number | null): Promise<Record<string, unknown> | null> {
  if (id == null) return null
  try {
    const r = (await db('nivaro_hub_resources')
      .where({ id })
      .whereNull('deleted_at')
      .first('observed')) as { observed?: unknown } | undefined
    const o = parse(r?.observed)
    return o && isRecord(o.fields) ? o.fields : null
  } catch {
    return null
  }
}

/** Which of these resource rows are live (not deleted). A read that fails = none. */
export async function liveResourceIds(ids: number[]): Promise<Set<number>> {
  const want = [...new Set(ids.filter((x) => Number.isInteger(x) && x > 0))]
  if (!want.length) return new Set()
  try {
    const rows = (await db('nivaro_hub_resources')
      .whereIn('id', want)
      .whereNull('deleted_at')
      .select('id')) as Array<{ id: unknown }>
    return new Set(rows.map((r) => Number(r.id)))
  } catch {
    return new Set()
  }
}

/**
 * Load balancer mode: the other domains whose certificate AND listener certificate the build
 * recorded and whose resource rows are still live. A deleted part no longer covers its domain
 * (the next creation that needs it makes it again).
 */
export async function liveCertDomains(resources: Record<string, unknown>): Promise<string[]> {
  const byDomain = new Map<string, { cert: number; listener: number }>()
  for (const [role, raw] of Object.entries(resources)) {
    const m = /^(domain_cert|listener_cert):(.+)$/.exec(role)
    if (!m) continue
    const d = byDomain.get(m[2]) ?? { cert: 0, listener: 0 }
    if (m[1] === 'domain_cert') d.cert = Number(raw)
    else d.listener = Number(raw)
    byDomain.set(m[2], d)
  }
  const live = await liveResourceIds([...byDomain.values()].flatMap((d) => [d.cert, d.listener]))
  return [...byDomain.entries()]
    .filter(([, d]) => live.has(d.cert) && live.has(d.listener))
    .map(([domain]) => domain)
}

const nameList = (raw: unknown): string[] => {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** Environment states that serve nothing any more (a retirement's suspended and archived). */
const RETIRED_STATES = ['archived', 'suspended']

/**
 * Every live environment placed on a driver and the names it uses: its base_url host, its
 * hostnames and its extra names, lower case. A retired environment (suspended or archived, or
 * of an archived app) is left out. Throws when the read fails (callers never guess a list).
 */
export async function namesOnDriver(
  driverId: number
): Promise<Array<{ envId: number; names: string[] }>> {
  // e.*: a database behind migration 588 has no extra_hostnames.
  const rows = (await db('nivaro_hub_placements as p')
    .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
    .where('p.driver_id', driverId)
    .whereNotIn('e.status', RETIRED_STATES)
    .select('e.*')) as Array<Record<string, unknown>>
  // An archived app's environments serve nothing either (migration 579 adds archived_at).
  let archivedApps = new Set<number>()
  if (rows.length && (await db.schema.hasColumn('nivaro_hub_apps', 'archived_at'))) {
    const ids = [...new Set(rows.map((r) => Number(r.app_id)))]
    archivedApps = new Set(
      (
        (await db('nivaro_hub_apps')
          .whereIn('id', ids)
          .whereNotNull('archived_at')
          .select('id')) as Array<{ id: unknown }>
      ).map((a) => Number(a.id))
    )
  }
  return rows
    .filter((r) => !archivedApps.has(Number(r.app_id)))
    .map((r) => {
      const names = new Set<string>()
      try {
        const base = new URL(String(r.base_url)).hostname.toLowerCase()
        if (base) names.add(base)
      } catch {
        // no base host
      }
      for (const h of [...nameList(r.hostnames), ...nameList(r.extra_hostnames)])
        if (h.trim()) names.add(h.trim().toLowerCase())
      return { envId: Number(r.id), names: [...names] }
    })
}

/**
 * What a location says about its zones at deploy time: its rules and the names in use on it.
 * `location: false` = the driver is not an AWS location; `rules` / `onDriver` null = that read
 * failed.
 */
export type LocationZoneFacts =
  | { location: false }
  | {
      location: true
      rules: LocationRules | null
      onDriver: Array<{ envId: number; names: string[] }> | null
    }

export async function locationZoneFacts(driver: DockerDriverRow): Promise<LocationZoneFacts> {
  let rules: LocationRules | null
  try {
    rules = await locationRulesFor(driver)
    if (!rules) return { location: false }
  } catch {
    return { location: true, rules: null, onDriver: null }
  }
  const onDriver = await namesOnDriver(driver.id).catch(() => null)
  return { location: true, rules, onDriver }
}

/** What a deploy does about the agent's zones (agentZonePlan). */
export interface AgentZonePlan {
  /** The EXACT list to send (PUT /v1/self/zones); null = send nothing this time. */
  send: string[] | null
  /** The zones this stack's names are judged against (what the agent will hold). */
  zones: string[]
  /** Why this deploy cannot go on (its OWN names need a zone that cannot be had); null = fine. */
  problem: { code: 'ZONES_UNKNOWN' | 'ZONES_TOO_MANY'; message: string } | null
}

/**
 * The zone decision of one deploy on a location whose agent takes zones. The exact list is the
 * zones every live environment on the driver uses (locationZoneCount, the plan's own count), sent
 * only when it can be made whole: every read worked, no name is in an unknown zone and it holds at
 * most MAX_LOCATION_ZONES. Otherwise nothing is sent (a shrunken list would take names away) and
 * this stack goes on only when the agent already routes every one of ITS names (host suffixes or
 * the zones it holds): an unrelated environment's trouble never stops it.
 */
export function agentZonePlan(
  facts: Extract<LocationZoneFacts, { location: true }>,
  names: readonly string[],
  held: { hostSuffixes: readonly string[]; zones: readonly string[] }
): AgentZonePlan {
  const have = [...new Set(held.zones)].sort()
  let why: string
  let code: 'ZONES_UNKNOWN' | 'ZONES_TOO_MANY' = 'ZONES_UNKNOWN'
  if (!facts.rules || !facts.onDriver)
    why = "The Hub could not read the location's zones or the names in use on it"
  else {
    const c = locationZoneCount(facts.rules, facts.onDriver, names)
    if (c.unknownMine.length)
      why = `${c.unknownMine.slice(0, 5).join(', ')} ${c.unknownMine.length === 1 ? 'is' : 'are'} in no Route 53 zone the Hub manages for this location`
    else if (c.unknownOthers.length)
      why = `${c.unknownOthers.slice(0, 5).join(', ')} (another environment on the location) ${c.unknownOthers.length === 1 ? 'is' : 'are'} in no Route 53 zone the Hub manages`
    else if (c.zones.length > MAX_LOCATION_ZONES) {
      code = 'ZONES_TOO_MANY'
      why = `The apps on the location use ${c.zones.length} DNS zones; its agent takes at most ${MAX_LOCATION_ZONES}`
    } else
      return {
        send: c.zones.join(',') === have.join(',') ? null : c.zones,
        zones: c.zones,
        problem: null
      }
  }
  const missing = namesNotHeld(names, held.hostSuffixes, have)
  return {
    send: null,
    zones: have,
    problem: missing.length
      ? {
          code,
          message: `${why}: nothing was sent to the agent, and it does not route ${missing.slice(0, 5).join(', ')} yet. Adopt the zone (or change the name), then retry.`
        }
      : null
  }
}

export async function locationRulesFor(driver: DockerDriverRow): Promise<LocationRules | null> {
  // Every column, not `location_build_id` by name: a database behind the migration that adds it
  // (and the Create app tests, which build the Hub tables without it) must plan exactly as before,
  // and a missing column simply means "not an AWS location".
  const row = (await db('nivaro_hub_drivers').where({ id: driver.id }).first()) as
    | { location_build_id?: unknown }
    | undefined
  const buildId = Number(row?.location_build_id)
  if (!Number.isInteger(buildId) || buildId < 1) return null
  const build = await readLocationBuild(buildId)
  if (!build) return { buildStatus: 'missing', tlsMode: 'letsencrypt', domain: null }
  const input = isRecord(build.plan) && isRecord(build.plan.input) ? build.plan.input : {}
  const domain =
    bare(driver.config.wildcard_domain) || (await zoneDomain(driver.config.dns_zone_resource_id))
  const server = (await db('nivaro_hub_db_servers')
    .where({ location_build_id: buildId })
    .orderBy('id')
    .first('id')) as { id?: unknown } | undefined
  const lb = input.tls_mode === 'load_balancer'
  const zoneId = Number(driver.config.dns_zone_resource_id)
  const balancer = lb ? await observedFields(madeResourceId(build.made, 'load_balancer')) : null
  const certDomains = lb
    ? [...(domain ? [domain] : []), ...(await liveCertDomains(build.made.resources))]
    : []
  // An Azure location: its names live in Azure DNS zones on its connection, and its shared
  // database (Azure Database for PostgreSQL) chains to public roots.
  const azure = isRecord(build.plan) && build.plan.provider === 'azure'
  const azureDb =
    azure && isRecord(input.shared_database) && input.shared_database.provider === 'azure'
  return {
    ...(azure ? { provider: 'azure' as const, sharedDbPublicTls: azureDb } : {}),
    buildStatus: build.status,
    tlsMode: lb ? 'load_balancer' : 'letsencrypt',
    domain: domain || null,
    connectionId: build.connection_id,
    sharedDbServerId: server?.id == null ? null : Number(server.id),
    sharedDbNeon: isRecord(input.shared_database) && input.shared_database.provider === 'neon',
    ...(input.market === 'spot' ? { spot: true } : {}),
    rdsSubnetGroup: madeResourceId(build.made, 'rds_subnet_group') !== null,
    rdsCa: rdsCaReady(),
    buildId,
    region: typeof input.region === 'string' ? input.region : null,
    zones: await managedPublicZones(
      build.connection_id,
      azure ? 'azure.dns_zone' : 'aws.route53_zone'
    ),
    zoneResourceId: Number.isInteger(zoneId) && zoneId > 0 ? zoneId : null,
    loadBalancer:
      balancer && typeof balancer.dns_name === 'string' && typeof balancer.zone_id === 'string'
        ? { dnsName: bare(balancer.dns_name), zoneId: balancer.zone_id }
        : null,
    httpsListenerId: lb ? madeResourceId(build.made, 'listener_https') : null,
    elasticIp:
      typeof build.made.elastic_ip === 'string' && build.made.elastic_ip
        ? build.made.elastic_ip
        : null,
    certDomains: [...new Set(certDomains)],
    driverNames: await namesOnDriver(driver.id).catch(() => null)
  }
}
