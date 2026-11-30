// Spec 5.10 A: an app's own RDS instance on an AWS deploy location. Create app's providers step
// makes it (with a security group of its own that lets the location's box in on 5432) in the
// location's network, through the change engine like every provider part; the database step then
// waits for it, links it as a Hub database server (provisioning login = its master user, sealed)
// and creates the app's database on it — no "link it by hand on Databases".
//
// What the location made is read from its build row (`made.resources` by role): the VPC (or the
// existing one the build was planned on), the RDS subnet group and the agent security group every
// box of the location carries. The location's own shared database uses that same group as its
// source, so an app's RDS follows the location's rule.
//
// Ruling (Task 18): the Hub creates the database itself, so the instance is publicly accessible
// in the location's public subnets (its subnet group) and its group lets in only the location's
// box and the Hub's own addresses (the driver's `hub_cidrs`, never 0.0.0.0/0); the Hub's server
// record requires TLS.
//
// The instance is waited for through the engine's own observed row (nivaro_hub_resources): this
// module never calls the AWS adapter. Each poll asks the engine to observe the row once more.
import { db } from '../../../db/index.js'
import { RDS_PG_MAJOR, rdsTlsParameterGroup } from '../db/rds-ca.js'
import { createServer, type SealedAdminSecret } from '../db/servers.js'
import { readLocationBuild } from '../location/store.js'
import type { PlanRequestOp } from '../providers/engine/contract.js'
import { type HubResourceRow, readResource } from '../providers/store.js'
import { openSecret, sealSecret } from '../secrets.js'
import { madeResourceId } from './location-rules.js'
import { hubDatabaseCidrs } from './plan.js'

/** The master user of an app's own RDS (the location's shared one uses the same). */
export const OWN_RDS_MASTER_USER = 'nivaro'
export const POSTGRES_PORT = 5432
/** How often, and how many times, the database step looks at a starting instance (~40 min). */
export const RDS_POLL_MS = 30_000
export const RDS_MAX_POLLS = 80

/** RDS states an instance does not come back from on its own. */
const RDS_DEAD = new Set([
  'failed',
  'deleting',
  'incompatible-network',
  'incompatible-parameters',
  'incompatible-restore',
  'inaccessible-encryption-credentials',
  'storage-full'
])

/** A refusal with a code (the creation runner keeps the code, the message is shown). */
export class RdsLinkError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RdsLinkError'
    this.code = code
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** What an app's RDS needs from its location. */
export interface LocationDbNetwork {
  connectionId: number
  region: string
  vpcId: number
  subnetGroupId: number
  /** The provider id of the security group every box of the location carries. */
  boxGroupExternalId: string
  /** The Hub's own addresses (the driver's hub_cidrs; never a /0). */
  hubCidrs: string[]
}

/** The location network of a Docker driver an AWS location build made; throws when it has none. */
export async function locationDbNetwork(driverId: number): Promise<LocationDbNetwork> {
  const d = (await db('nivaro_hub_drivers')
    .where({ id: driverId })
    .first('location_build_id', 'config')) as
    | { location_build_id?: unknown; config?: unknown }
    | undefined
  const buildId = Number(d?.location_build_id)
  const build = Number.isInteger(buildId) && buildId > 0 ? await readLocationBuild(buildId) : null
  if (!build)
    throw new RdsLinkError(
      'RDS_NOT_OFFERED',
      'This driver is not an AWS deploy location: an own RDS instance is offered there only.'
    )
  const input = isRecord(build.plan) && isRecord(build.plan.input) ? build.plan.input : {}
  const network = isRecord(input.network) ? input.network : {}
  const vpcId = madeResourceId(build.made, 'vpc') ?? Number(network.vpc_id)
  const subnetGroupId = madeResourceId(build.made, 'rds_subnet_group')
  const groupId = madeResourceId(build.made, 'agent_sg')
  const region = typeof input.region === 'string' ? input.region : ''
  if (subnetGroupId === null)
    throw new RdsLinkError(
      'RDS_NOT_OFFERED',
      'This deploy location has no RDS subnet group: rebuild it, or pick another database.'
    )
  if (!Number.isSafeInteger(vpcId) || vpcId < 1 || groupId === null || !region)
    throw new RdsLinkError(
      'LOCATION_INCOMPLETE',
      'This deploy location does not record its network or its box security group.'
    )
  let config: Record<string, unknown> = {}
  try {
    const c = typeof d?.config === 'string' ? JSON.parse(d.config) : d?.config
    config = isRecord(c) ? c : {}
  } catch {
    config = {}
  }
  const hub = hubDatabaseCidrs(config.hub_cidrs)
  if (!hub.ok) throw new RdsLinkError('DB_NEEDS_HUB_ADDRESS', hub.message)
  const group = await readResource(groupId)
  if (!group?.external_id || group.deleted_at)
    throw new RdsLinkError(
      'LOCATION_INCOMPLETE',
      "This deploy location's box security group is not made yet."
    )
  return {
    connectionId: build.connection_id,
    region,
    vpcId,
    subnetGroupId,
    boxGroupExternalId: group.external_id,
    hubCidrs: hub.cidrs
  }
}

/**
 * The engine ops that make an app's own RDS, its security group and its TLS-only parameter group
 * (only the missing ones), for one change on the location's connection. `at` = how many ops the
 * change already holds before these (a ref to a part made here is `-(index + 1)`).
 */
export function ownRdsOps(o: {
  net: LocationDbNetwork
  identifier: string
  label: string
  instanceClass: string
  storageGb: number
  masterPassword: string
  /** The security group an earlier try made (resource id), else null. */
  groupId: number | null
  /** The parameter group (rds.force_ssl) an earlier try made (resource id), else null. */
  paramGroupId?: number | null
  /** The instance an earlier try made: nothing more to plan for it. */
  haveInstance: boolean
  at: number
}): PlanRequestOp[] {
  const ops: PlanRequestOp[] = []
  let group: { resourceId: number } = { resourceId: o.groupId ?? 0 }
  if (o.groupId == null) {
    ops.push({
      action: 'create',
      type: 'aws.security_group',
      fields: {
        region: o.net.region,
        name: `${o.identifier}-db`,
        description: `Nivaro Hub ${o.label} database (from the location box and the Hub)`,
        vpc: { resourceId: o.net.vpcId },
        ingress: [
          {
            protocol: 'tcp',
            from_port: POSTGRES_PORT,
            to_port: POSTGRES_PORT,
            source_group: o.net.boxGroupExternalId
          },
          ...o.net.hubCidrs.map((cidr) => ({
            protocol: 'tcp',
            from_port: POSTGRES_PORT,
            to_port: POSTGRES_PORT,
            cidr
          }))
        ]
      }
    })
    group = { resourceId: -(o.at + 1) }
  }
  // rds.force_ssl = 1: the instance refuses any connection without TLS.
  let params: { resourceId: number } = { resourceId: o.paramGroupId ?? 0 }
  if (o.paramGroupId == null && !o.haveInstance) {
    ops.push({
      action: 'create',
      type: 'aws.rds_parameter_group',
      fields: rdsTlsParameterGroup({
        region: o.net.region,
        name: `${o.identifier}-tls`,
        engine: 'postgres',
        major: RDS_PG_MAJOR
      })
    })
    params = { resourceId: -(o.at + ops.length) }
  }
  if (!o.haveInstance)
    ops.push({
      action: 'create',
      type: 'aws.rds_instance',
      fields: {
        region: o.net.region,
        name: o.identifier,
        engine: 'postgres',
        // The parameter group's family is this major's.
        engine_version: RDS_PG_MAJOR,
        parameter_group: params,
        instance_class: o.instanceClass,
        allocated_storage_gb: o.storageGb,
        storage_type: 'gp3',
        multi_az: false,
        master_username: OWN_RDS_MASTER_USER,
        master_password: o.masterPassword,
        subnet_group: { resourceId: o.net.subnetGroupId },
        security_groups: [group],
        publicly_accessible: true,
        storage_encrypted: true,
        // App retirement only deletes (it has no protection-off step), so this app's own RDS
        // must not be protected; RDS takes a final snapshot on delete anyway.
        deletion_protection: false
      }
    })
  return ops
}

export interface RdsLinkDeps {
  /** The creation's sleep (it ends at once when the leg loses its lock). */
  sleep: (ms: number) => Promise<void>
  /** Asks the engine to observe the row again (default providers/observe.ts observeOne). */
  refresh?: (resourceId: number) => Promise<unknown>
  pollMs?: number
  maxPolls?: number
}

async function engineObserve(resourceId: number): Promise<unknown> {
  const { observeOne } = await import('../providers/observe.js')
  return observeOne(resourceId)
}

const observedField = (r: HubResourceRow, key: string): unknown => r.observed?.fields?.[key]

/**
 * Links an app's own RDS instance as a Hub database server (provisioning login = its master user
 * and the master password the part was made with, sealed again as the server's login) once the
 * engine sees it `available`; answers the server id. Idempotent: a server already linked to the
 * instance is answered as it is.
 */
export async function linkRdsAsDbServer(
  resourceId: number,
  appId: number,
  deps: RdsLinkDeps
): Promise<number> {
  const linked = (await db('nivaro_hub_db_servers')
    .where({ resource_id: resourceId })
    .first('id')) as { id: unknown } | undefined
  if (linked) return Number(linked.id)
  let row = await readResource(resourceId)
  if (!row || row.deleted_at || row.type !== 'aws.rds_instance' || row.app_id !== appId)
    throw new RdsLinkError('RDS_NOT_FOUND', "The app's RDS instance is not on record.")
  const max = deps.maxPolls ?? RDS_MAX_POLLS
  for (let i = 0; ; i++) {
    const status = String(row.observed?.status ?? '')
    if (status === 'available' && typeof observedField(row, 'endpoint') === 'string') break
    if (RDS_DEAD.has(status))
      throw new RdsLinkError(
        'RDS_NOT_AVAILABLE',
        `The RDS instance ${row.name ?? ''} is ${status}: look at it in the AWS console.`
      )
    if (i >= max)
      throw new RdsLinkError(
        'RDS_NOT_AVAILABLE',
        `The RDS instance ${row.name ?? ''} is still ${status || 'starting'}: retry once it is available.`
      )
    await deps.sleep(deps.pollMs ?? RDS_POLL_MS)
    await (deps.refresh ?? engineObserve)(resourceId).catch(() => undefined)
    row = (await readResource(resourceId)) ?? row
  }

  const desired = row.desired ?? {}
  const sealed = isRecord(desired.master_password) ? desired.master_password.$sealed : undefined
  const password = typeof sealed === 'string' ? openSecret(sealed) : null
  const user = String(desired.master_username ?? observedField(row, 'master_username') ?? '')
  if (!password || !user)
    throw new RdsLinkError(
      'RDS_NO_LOGIN',
      "The RDS instance's master login is not on record: link it by hand on Databases."
    )
  const port = Number(observedField(row, 'port'))
  const base = `RDS ${row.name ?? resourceId}`
  const taken = await db('nivaro_hub_db_servers')
    .whereRaw('LOWER(name) = ?', [base.toLowerCase()])
    .first('id')
  const server = await createServer({
    name: taken ? `${base} #${resourceId}` : base,
    engine: 'pg',
    host: String(observedField(row, 'endpoint')),
    port: Number.isInteger(port) && port > 0 ? port : POSTGRES_PORT,
    provision_mode: 'automatic',
    // The master login crosses the internet to a public endpoint: the Hub checks the endpoint's
    // certificate against AWS's RDS bundle (HUB_RDS_CA_FILE, db/rds-ca.ts); the app gets
    // verify-full too, with that bundle as DB_SSL_CA (db/connection.ts connectionUrl, stackCaFor).
    ssl_mode: 'verify-full',
    trust_server_cert: false,
    collation: null,
    user_host: null,
    notes: "An app's own RDS instance on an AWS deploy location (made by Create app).",
    admin_secret: sealSecret(JSON.stringify({ user, password })) as SealedAdminSecret,
    resource_id: resourceId
  })
  return server.id
}
