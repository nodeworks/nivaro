import { isIP } from 'node:net'
import { db } from '../../../db/index.js'
import type { DockerDriverRow, HubPlacementRow } from '../drivers.js'
import type { HubResourceRow } from '../providers/store.js'

/**
 * hubx failover: the facts a standby / failover plan reads — Hub rows only (plus the provider's
 * own read of a resource where a plan says so). Everything here is a read.
 */

/** The record types the Hub manages for an environment's names (DNS modes route53 / cloudflare). */
export const RECORD_TYPES = ['aws.route53_record', 'cloudflare.dns_record'] as const

export interface ManagedName {
  row_id: number
  connection_id: number
  type: (typeof RECORD_TYPES)[number]
  name: string
  record_type: string | null
  ttl: number | null
  values: string[]
}

export interface PlacementSide {
  placement: HubPlacementRow | null
  driver: DockerDriverRow | null
  stack: string | null
  /** The driver's edge (what a name must point at); null = not known. */
  edge: string | null
  /** The deploy location this driver belongs to (AWS location build), when there is one. */
  location: LocationFacts | null
}

export interface LocationFacts {
  build_id: number
  key: string
  connection_id: number
  region: string | null
  status: string
  /** The location's RDS subnet group and database security group (resource rows). */
  rds_subnet_group: number | null
  db_sg: number | null
}

const bare = (s: string) => s.trim().toLowerCase().replace(/\.$/, '')

const parse = (v: unknown): unknown => {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

/** Every name the environment answers on: its hostnames, extra names and its base URL's host. */
export async function envNames(envId: number): Promise<string[]> {
  const e = (await db('nivaro_hub_environments').where({ id: envId }).first()) as
    | Record<string, unknown>
    | undefined
  if (!e) return []
  const out = new Set<string>()
  for (const col of ['hostnames', 'extra_hostnames']) {
    const v = parse(e[col])
    if (Array.isArray(v)) for (const h of v) if (typeof h === 'string' && h.trim()) out.add(bare(h))
  }
  try {
    const host = new URL(String(e.base_url ?? '')).hostname
    if (host) out.add(bare(host))
  } catch {
    // no base URL
  }
  return [...out]
}

/** Pure: a record row's name / type / TTL / values in one shape (Route 53 or Cloudflare). */
export function nameOf(r: HubResourceRow): ManagedName | null {
  const f = (r.observed?.fields ?? r.desired ?? {}) as Record<string, unknown>
  const name = typeof f.name === 'string' ? bare(f.name) : null
  if (!name) return null
  const type = r.type as ManagedName['type']
  if (type === 'aws.route53_record')
    return {
      row_id: r.id,
      connection_id: r.connection_id,
      type,
      name,
      record_type: typeof f.record_type === 'string' ? f.record_type : null,
      ttl: typeof f.ttl === 'number' ? f.ttl : null,
      values: Array.isArray(f.values) ? f.values.map(String) : []
    }
  return {
    row_id: r.id,
    connection_id: r.connection_id,
    type,
    name,
    record_type: typeof f.type === 'string' ? f.type : null,
    ttl: typeof f.ttl === 'number' ? f.ttl : null,
    values: typeof f.content === 'string' ? [f.content] : []
  }
}

/**
 * The environment's names the Hub manages a record for (environment-scoped rows only: a data run
 * changes only its own environment), and the names it does not.
 */
export async function managedNames(
  envId: number,
  names?: string[]
): Promise<{ managed: ManagedName[]; unmanaged: string[] }> {
  const want = names ?? (await envNames(envId))
  const { listResources } = await import('../providers/store.js')
  const rows: HubResourceRow[] = []
  for (const type of RECORD_TYPES)
    rows.push(...(await listResources({ type, environmentId: envId })))
  const managed: ManagedName[] = []
  for (const r of rows) {
    const m = nameOf(r)
    if (m && want.includes(m.name)) managed.push(m)
  }
  const covered = new Set(managed.map((m) => m.name))
  return { managed, unmanaged: want.filter((n) => !covered.has(n)) }
}

/** Pure: the record type a target needs (an IPv4 → A, IPv6 → AAAA, a name → CNAME). */
export function recordTypeFor(edge: string): 'A' | 'AAAA' | 'CNAME' {
  const t = edge.trim().replace(/^\[|]$/g, '')
  const ip = isIP(t)
  return ip === 4 ? 'A' : ip === 6 ? 'AAAA' : 'CNAME'
}

/** The newest AWS location build of a driver (its region and its database network). */
export async function locationOf(driverId: number): Promise<LocationFacts | null> {
  let r: Record<string, unknown> | undefined
  try {
    r = (await db('nivaro_hub_location_builds')
      .where({ driver_id: driverId, kind: 'build' })
      .orderBy('id', 'desc')
      .first()) as Record<string, unknown> | undefined
  } catch {
    return null
  }
  if (!r) return null
  const plan = parse(r.plan) as { input?: { region?: unknown } } | null
  const made = parse(r.made) as { resources?: Record<string, unknown> } | null
  const res = made?.resources ?? {}
  const id = (k: string) => (Number.isSafeInteger(Number(res[k])) ? Number(res[k]) : null)
  return {
    build_id: Number(r.id),
    key: String(r.key ?? ''),
    connection_id: Number(r.connection_id),
    region: typeof plan?.input?.region === 'string' ? plan.input.region : null,
    status: String(r.status ?? ''),
    rds_subnet_group: id('rds_subnet_group'),
    db_sg: id('db_sg')
  }
}

/** One placement side: the placement, its Docker driver, stack, edge and location. */
export async function sideOf(placementId: number | null): Promise<PlacementSide> {
  const { getDriver, getPlacement } = await import('../drivers.js')
  const placement = placementId ? await getPlacement(placementId) : null
  const driverRow =
    placement && placement.kind === 'dedicated' ? await getDriver(placement.driver_id) : null
  const driver = driverRow?.kind === 'docker' ? driverRow : null
  const stack = placement?.kind === 'dedicated' ? (placement.target.stack ?? null) : null
  return {
    placement,
    driver,
    stack,
    edge: driver?.config.edge_target ?? null,
    location: driver ? await locationOf(driver.id) : null
  }
}

/** A Docker driver as a standby side that has no placement yet. */
export async function driverSide(driverId: number, stack: string | null): Promise<PlacementSide> {
  const { getDriver } = await import('../drivers.js')
  const row = await getDriver(driverId)
  const driver = row?.kind === 'docker' ? row : null
  return {
    placement: null,
    driver,
    stack,
    edge: driver?.config.edge_target ?? null,
    location: driver ? await locationOf(driver.id) : null
  }
}

/** The engine's monthly estimate of a resource as it is now (null = no figure). Reads only. */
export async function estimateOf(
  row: HubResourceRow
): Promise<{ monthlyCents: number; currency: string } | null> {
  try {
    const { estimateResource } = await import('../providers/estimate.js')
    const { contextFor, openConnection, regionFor } = await import('../providers/engine/plan.js')
    const { findType } = await import('../providers/registry.js')
    const t = findType(row.type)?.type
    if (!t || !row.observed) return null
    const conn = await openConnection(row.connection_id)
    const ctx = contextFor(conn, regionFor(conn.row.config, row.desired, row.observed))
    const est = await estimateResource(ctx, t, null, row.observed, {
      connectionId: row.connection_id
    })
    return est && est.confidence !== 'unknown'
      ? { monthlyCents: est.monthlyCents, currency: est.currency }
      : null
  } catch {
    return null
  }
}

/**
 * The replica's lag in seconds now: RDS `ReplicaLag` (CloudWatch, the newest minute's maximum
 * over the last 10 minutes); null = no figure (no permission, no data yet). Never throws.
 */
export async function rdsReplicaLag(row: HubResourceRow): Promise<number | null> {
  try {
    const { getMetricData } = await import('../providers/aws/cloudwatch.js')
    const { contextFor, openConnection, regionFor } = await import('../providers/engine/plan.js')
    const conn = await openConnection(row.connection_id)
    const region = regionFor(conn.row.config, row.desired, row.observed)
    const ctx = contextFor(conn, region)
    const end = new Date()
    const start = new Date(end.getTime() - 10 * 60_000)
    const answer = await getMetricData(
      ctx,
      String(region),
      [
        {
          id: 'lag',
          namespace: 'AWS/RDS',
          metric: 'ReplicaLag',
          dimensions: [{ name: 'DBInstanceIdentifier', value: String(row.external_id) }],
          stat: 'Maximum',
          periodSeconds: 60
        }
      ],
      start,
      end
    )
    const v = answer.get('lag') ?? []
    return v.length ? Math.max(0, Math.round(v[v.length - 1])) : null
  } catch {
    return null
  }
}
