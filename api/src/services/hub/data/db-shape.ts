import { db } from '../../../db/index.js'
import type { HubResourceRow } from '../providers/store.js'
import { listResources, readResource } from '../providers/store.js'
import type { EnvData } from './env-db.js'

/**
 * hubx neon: WHERE an environment's database lives, as far as the Hub manages it — the shape an
 * instant refresh (a Neon branch) and a point-in-time restore (a Neon branch at a time, an RDS
 * restore into a new instance) need. Reads only: Hub rows, never the provider.
 *
 *   environment.db_ref → database record → its server → server.resource_id → a live managed
 *   `neon.branch` / `neon.project` (its primary branch) or `aws.rds_instance` row.
 *
 * Anything else is `{kind: 'none', why}` in plain words, which the plans show as the reason the
 * fast path does not apply.
 */

export interface NeonShape {
  kind: 'neon'
  connection_id: number
  record_id: number
  server_id: number
  database: string
  /** The app's login on it (the record's login_name), the role the copy keeps. */
  login: string | null
  /** The record's host: a `-pooler.` host means the app reaches Neon through its pooler. */
  host: string
  pooled: boolean
  ssl_mode: string | null
  project: {
    row_id: number
    neon_id: string
    scope: 'app' | 'shared'
    app_id: number | null
    environment_id: number | null
    /** Point-in-time history Neon keeps (seconds); null = not read yet. */
    retention_s: number | null
  }
  /** The branch the database is on: its row (a linked branch), or the project's primary (null). */
  branch: {
    row_id: number | null
    /** Neon's branch id; null = the project's primary branch (Neon's default parent). */
    neon_id: string | null
    name: string | null
    created_at: string | null
    primary: boolean
    children: number
    environment_id: number | null
  }
  /** The compute the branch runs on (sizes copied onto a new branch's compute). */
  endpoint: { min_cu: number | null; max_cu: number | null; suspend_s: number | null } | null
  /** Other Hub database records on servers linked to the same branch / project (copied too). */
  others: number
}

export interface RdsShape {
  kind: 'rds'
  connection_id: number
  record_id: number
  server_id: number
  database: string
  login: string | null
  instance: {
    row_id: number
    identifier: string
    scope: 'app' | 'shared'
    app_id: number | null
    environment_id: number | null
    region: string | null
    status: string | null
    retention_days: number | null
    latest_restorable: string | null
    created: string | null
    fields: Record<string, unknown>
  }
  /** Other Hub database records on servers linked to the same instance (a shared server). */
  others: number
}

export type DbShape = NeonShape | RdsShape | { kind: 'none'; why: string }

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** Pure: the shape from the rows already read (tests build it from plain objects). */
export function shapeOf(o: {
  record: {
    id: number
    engine: string
    database_name: string
    host: string
    login_name: string | null
  } | null
  server: { id: number; resource_id: number | null; ssl_mode: string | null } | null
  resource: HubResourceRow | null
  /** A linked branch's project row; for a linked project the resource itself. */
  project: HubResourceRow | null
  endpoint: HubResourceRow | null
  others: number
}): DbShape {
  const { record, server, resource } = o
  if (!record) return { kind: 'none', why: 'The environment has no Hub database record.' }
  if (!server)
    return { kind: 'none', why: 'Its database record names no database server the Hub knows.' }
  if (server.resource_id == null || !resource || resource.deleted_at)
    return {
      kind: 'none',
      why: 'Its database server is not linked to a Neon branch, Neon project or RDS instance the Hub manages.'
    }
  if (!resource.external_id)
    return { kind: 'none', why: 'The resource its server is linked to is not made yet.' }
  const base = {
    connection_id: resource.connection_id,
    record_id: record.id,
    server_id: server.id,
    database: record.database_name,
    login: record.login_name
  }
  if (resource.type === 'neon.branch' || resource.type === 'neon.project') {
    if (record.engine !== 'pg')
      return { kind: 'none', why: 'Neon runs Postgres, but the record names another engine.' }
    const project = resource.type === 'neon.project' ? resource : o.project
    if (!project?.external_id || project.deleted_at)
      return {
        kind: 'none',
        why: 'The Neon project of its branch is not managed by the Hub (adopt the project first).'
      }
    const f = resource.observed?.fields ?? {}
    const linkedBranch = resource.type === 'neon.branch'
    const [, branchId] = linkedBranch ? String(resource.external_id).split('/') : []
    const ep = o.endpoint?.observed?.fields ?? null
    return {
      kind: 'neon',
      ...base,
      host: record.host,
      pooled: /-pooler\./i.test(record.host),
      ssl_mode: server.ssl_mode,
      project: {
        row_id: project.id,
        neon_id: String(project.external_id),
        scope: project.scope,
        app_id: project.app_id,
        environment_id: project.environment_id,
        retention_s: num(project.observed?.fields?.historyRetentionSeconds)
      },
      branch: linkedBranch
        ? {
            row_id: resource.id,
            neon_id: branchId ?? null,
            name: str(f.name),
            created_at: str(f.createdAt),
            primary: f.default === true,
            children: num(f.children) ?? 0,
            environment_id: resource.environment_id
          }
        : {
            row_id: null,
            neon_id: null,
            name: null,
            created_at: null,
            primary: true,
            children: 0,
            environment_id: null
          },
      endpoint: ep
        ? {
            min_cu: num(ep.minCu),
            max_cu: num(ep.maxCu),
            suspend_s: num(ep.suspendTimeoutSeconds)
          }
        : null,
      others: o.others
    }
  }
  if (resource.type === 'aws.rds_instance') {
    const f = resource.observed?.fields ?? {}
    return {
      kind: 'rds',
      ...base,
      instance: {
        row_id: resource.id,
        identifier: String(resource.external_id),
        scope: resource.scope,
        app_id: resource.app_id,
        environment_id: resource.environment_id,
        region: str(f.region) ?? str(resource.desired?.region),
        status: resource.observed?.status ?? null,
        retention_days: num(f.backup_retention_days),
        latest_restorable: str(f.latest_restorable_time),
        created: str(f.created_time),
        fields: f
      },
      others: o.others
    }
  }
  return {
    kind: 'none',
    why: `Its database server is linked to a ${resource.type}, which the Hub cannot branch or restore.`
  }
}

/** How many Hub database records other than `recordId` sit on servers linked to `resourceId`. */
export async function recordsOnResource(resourceId: number, recordId: number): Promise<number> {
  const servers = (
    (await db('nivaro_hub_db_servers').where({ resource_id: resourceId }).select('id')) as Array<{
      id: number
    }>
  ).map((s) => Number(s.id))
  if (!servers.length) return 0
  const rows = (await db('nivaro_hub_databases')
    .whereIn('server_id', servers)
    .whereNot({ id: recordId })
    .count('id as n')) as Array<{ n: unknown }>
  return Number(rows[0]?.n ?? 0)
}

/** The shape of an environment's database (reads Hub rows only). */
export async function readDbShape(d: EnvData): Promise<DbShape> {
  if (!d.database)
    return shapeOf({
      record: null,
      server: null,
      resource: null,
      project: null,
      endpoint: null,
      others: 0
    })
  const rec = (await db('nivaro_hub_databases')
    .where({ id: d.database.id })
    .first('id', 'engine', 'database_name', 'host', 'login_name')) as
    | Record<string, unknown>
    | undefined
  const record = rec
    ? {
        id: Number(rec.id),
        engine: String(rec.engine),
        database_name: String(rec.database_name),
        host: String(rec.host ?? ''),
        login_name: (rec.login_name as string | null) ?? null
      }
    : null
  const server = d.server
    ? { id: d.server.id, resource_id: d.server.resource_id ?? null, ssl_mode: d.server.ssl_mode }
    : null
  const resource = server?.resource_id != null ? await readResource(server.resource_id) : null
  let project: HubResourceRow | null = null
  let endpoint: HubResourceRow | null = null
  if (resource?.type === 'neon.branch' && !resource.deleted_at) {
    const ref = resource.refs.find((r) => r.field === 'project')
    if (ref) project = await readResource(ref.resourceId)
    else {
      const [p] = String(resource.external_id ?? '').split('/')
      project =
        (
          await listResources({
            connectionId: resource.connection_id,
            type: 'neon.project',
            externalId: p
          })
        )[0] ?? null
    }
    endpoint =
      (await listResources({ connectionId: resource.connection_id, type: 'neon.endpoint' })).find(
        (e) =>
          e.refs.some((r) => r.field === 'branch' && r.resourceId === resource.id) ||
          e.observed?.fields?.branch === resource.external_id
      ) ?? null
  }
  const others = resource && record ? await recordsOnResource(resource.id, record.id) : 0
  return shapeOf({ record, server, resource, project, endpoint, others })
}

/**
 * hubx neon (ruling R4): why the Hub cannot switch this environment to another database record,
 * or null. Only a Docker dedicated placement re-reads DB_URL from the record on an Apply now.
 */
export async function switchRefusal(envId: number): Promise<string | null> {
  const env = (await db('nivaro_hub_environments')
    .where({ id: envId })
    .first('placement_id', 'version_pin')) as
    | { placement_id: number | null; version_pin: string | null }
    | undefined
  if (!env?.placement_id) return 'The environment has no placement the Hub deploys.'
  const { getPlacement, getDriver } = await import('../drivers.js')
  const placement = await getPlacement(Number(env.placement_id))
  if (!placement) return 'The environment has no placement the Hub deploys.'
  if (placement.kind === 'shared')
    return 'The environment runs on a shared deployment, which serves it from its database record: move it to a stack of its own first.'
  const driver = await getDriver(placement.driver_id)
  if (driver?.kind !== 'docker')
    return 'The environment deploys through GitLab, which keeps its database settings in CI: the Hub cannot switch it to another database.'
  if (!env.version_pin) return 'Nothing is deployed on the environment yet.'
  return null
}
