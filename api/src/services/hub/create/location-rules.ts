// Create app on an AWS deploy location: what the location says about itself, read once for the
// planner (gather.ts) so the planner stays pure. A driver the location build made carries
// `location_build_id`; the build row says whether it is ready and how TLS is done (the plan's
// `input.tls_mode`), and the driver's own config names the domain every app name must sit under.
// Null = not an AWS location (a plain Docker driver is never judged here).
//
// Spec 5.10: it also says which database choices the location offers — its shared RDS (choice B,
// the db server row the build linked) and its RDS subnet group (choice A needs it).
import { db } from '../../../db/index.js'
import { rdsCaReady } from '../db/rds-ca.js'
import type { DockerDriverRow } from '../drivers.js'
import { readLocationBuild } from '../location/store.js'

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
  /** The location made an RDS subnet group (choice A, an app's own RDS, needs it). */
  rdsSubnetGroup?: boolean
  /**
   * The Hub holds AWS's RDS certificate bundle (HUB_RDS_CA_FILE): choices A and B are refused
   * without it (RDS_CA_MISSING), since the Hub signs in to them with the master login.
   */
  rdsCa?: boolean
}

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
  return {
    buildStatus: build.status,
    tlsMode: input.tls_mode === 'load_balancer' ? 'load_balancer' : 'letsencrypt',
    domain: domain || null,
    connectionId: build.connection_id,
    sharedDbServerId: server?.id == null ? null : Number(server.id),
    rdsSubnetGroup: madeResourceId(build.made, 'rds_subnet_group') !== null,
    rdsCa: rdsCaReady()
  }
}
