import knexFactory, { type Knex } from 'knex'
import { db } from '../../../db/index.js'
import { rawRows } from '../../../db/raw-rows.js'
import { type HubDbConnection, knexConfigFor } from '../db/connection.js'
import { isBundledRecord, openDatabaseConnection } from '../db/databases.js'
import { rememberSecrets, type Secrets, scrubText } from '../db/provision-common.js'
import { getServerRow, type HubDbServerRow, openAdminSecret } from '../db/servers.js'
import { HubSecretError } from '../secrets.js'
import { DataError } from './types.js'

/**
 * Hub data care: what an environment's database is and how the Hub reaches its server.
 *
 * A database copy is made by the database server itself, through the server's provisioning
 * login (nivaro_hub_db_servers.admin_secret): a backup or a restore can run for hours, so the
 * connection here has its own long request timeout (never the provisioner's two minutes) and
 * one connection only (statements that switch the session database stay on it). Every error
 * that leaves is scrubbed of the login and its password.
 */

const ENVS = 'nivaro_hub_environments'
const APPS = 'nivaro_hub_apps'
const DBS = 'nivaro_hub_databases'

/** Six hours: the longest single BACKUP / RESTORE statement the Hub waits for. */
export const LONG_STATEMENT_MS = 6 * 60 * 60_000

export type SqlExec = (sql: string, bindings?: unknown[]) => Promise<Record<string, unknown>[]>

export interface EnvSibling {
  id: number
  key: string
  position: number
}

export interface EnvData {
  env: {
    id: number
    app_id: number
    key: string
    position: number
    status: string
    base_url: string
    placement_id: number | null
    /** An administrator opted this environment in as a refresh target. */
    refresh_target: boolean
  }
  app: { id: number; key: string; name: string }
  siblings: EnvSibling[]
  production: boolean
  production_reasons: string[]
  database: {
    id: number
    engine: string
    host: string
    port: number | null
    database_name: string
    status: string
    server_id: number | null
    /** Spec 5.10 C: what tells a stack's own Postgres apart (isBundledRecord); never opened. */
    connection?: string | null
    created_by_hub?: boolean
    adopted?: boolean
  } | null
  server: HubDbServerRow | null
}

/** A key that names production anywhere as a word: prod-eu, prd1, live, main, master … */
export const PROD_TOKEN = /(^|[-_.])(prod|production|prd|live|main|master)([-_.0-9]|$)/i

/**
 * Why an environment counts as production for the data features (empty = it does not): its key
 * names production as a word, or it is the app's last environment in promotion order (an app with
 * one environment has only production). Any one reason refuses a refresh into it, flag or not; the
 * app's own NIVARO_ENVIRONMENT is checked live on top (refresh.ts).
 */
export function productionReasons(env: EnvSibling, siblings: EnvSibling[]): string[] {
  const out: string[] = []
  if (PROD_TOKEN.test(env.key)) out.push(`its key "${env.key}" names production`)
  const all = siblings.length ? siblings : [env]
  const top = Math.max(...all.map((s) => s.position))
  if (env.position >= top) out.push('it is the app’s last environment in promotion order')
  return out
}

export function isProductionEnv(env: EnvSibling, siblings: EnvSibling[]): boolean {
  return productionReasons(env, siblings).length > 0
}

function dbIdOf(ref: unknown): number | null {
  const m = /^hub-db:(\d+)$/.exec(String(ref ?? ''))
  return m ? Number(m[1]) : null
}

export async function envData(envId: number): Promise<EnvData> {
  const e = (await db(ENVS).where({ id: envId }).first()) as Record<string, unknown> | undefined
  if (!e || e.status === 'archived') throw new DataError('NOT_FOUND', 'No such environment.', 404)
  const a = (await db(APPS).where({ id: e.app_id }).first('id', 'key', 'name')) as
    | Record<string, unknown>
    | undefined
  if (!a) throw new DataError('NOT_FOUND', 'No such environment.', 404)
  const sibs = (await db(ENVS)
    .where({ app_id: e.app_id })
    .whereNot({ status: 'archived' })
    .select('id', 'key', 'position')) as Record<string, unknown>[]
  const siblings = sibs.map((s) => ({
    id: Number(s.id),
    key: String(s.key),
    position: Number(s.position ?? 0)
  }))
  const env = {
    id: Number(e.id),
    app_id: Number(e.app_id),
    key: String(e.key),
    position: Number(e.position ?? 0),
    status: String(e.status ?? 'active'),
    base_url: String(e.base_url ?? ''),
    placement_id: e.placement_id == null ? null : Number(e.placement_id),
    refresh_target: e.refresh_target === true || Number(e.refresh_target) === 1
  }
  let database: EnvData['database'] = null
  let server: HubDbServerRow | null = null
  const dbId = dbIdOf(e.db_ref)
  if (dbId !== null) {
    const r = (await db(DBS).where({ id: dbId }).first()) as Record<string, unknown> | undefined
    if (r) {
      database = {
        id: Number(r.id),
        engine: String(r.engine),
        host: String(r.host),
        port: r.port == null ? null : Number(r.port),
        database_name: String(r.database_name),
        status: String(r.status),
        server_id: r.server_id == null ? null : Number(r.server_id),
        // Only whether one is stored (isBundledRecord); the sealed value never leaves here.
        connection: r.connection == null ? null : 'stored',
        created_by_hub: r.created_by_hub === true || Number(r.created_by_hub) === 1,
        adopted: r.adopted === true || Number(r.adopted) === 1
      }
      if (database.server_id !== null) server = await getServerRow(database.server_id)
    }
  }
  return {
    env,
    app: { id: Number(a.id), key: String(a.key), name: String(a.name) },
    siblings,
    production: isProductionEnv(env, siblings),
    production_reasons: productionReasons(env, siblings),
    database,
    server
  }
}

export interface ServerAccess {
  server: HubDbServerRow
  admin: { user: string; password: string }
  database: string
  databaseId: number
}

/**
 * Spec 5.10 C: a database on the box (the stack's own Postgres) has no server and no login the
 * Hub could copy it with — backups, restore drills, refreshes and rehearsals refuse it.
 */
export function assertNotBundled(d: EnvData): void {
  const x = d.database
  if (
    x &&
    isBundledRecord({
      ...x,
      connection: x.connection ?? null,
      created_by_hub: x.created_by_hub === true,
      adopted: x.adopted === true
    })
  )
    throw new DataError(
      'BUNDLED_DATABASE',
      `${d.app.key}/${d.env.key} keeps its database on the box (the stack's own Postgres): the Hub has no copy of it and cannot back it up, refresh it or drill a restore.`
    )
}

/**
 * The server login the Hub may run native copies with, or the reason it may not: no Hub
 * database record, not ready, not SQL Server, or no stored login on its server.
 */
export function serverAccessOf(d: EnvData): ServerAccess {
  assertNotBundled(d)
  if (d.database && d.database.status === 'ready' && d.database.engine !== 'mssql')
    throw new DataError(
      'ENGINE_NOT_SUPPORTED',
      'The Hub copies databases with the server’s own BACKUP and RESTORE, which only SQL Server offers: on this engine backups stay with the DBA (see the checklist).'
    )
  return serverLoginOf(d)
}

/** The server's stored login for any engine (reads only), or the reason there is none. */
export function serverLoginOf(d: EnvData): ServerAccess {
  assertNotBundled(d)
  if (!d.database)
    throw new DataError(
      'NO_DATABASE',
      'This environment has no Hub database record: attach one on the Databases tab first.'
    )
  if (d.database.status !== 'ready')
    throw new DataError('DATABASE_NOT_READY', 'This environment’s database is not ready yet.')
  if (!d.server)
    throw new DataError(
      'NO_SERVER_LOGIN',
      'The database record names no database server, so the Hub has no login to copy it with.'
    )
  let admin: { user: string; password: string } | null
  try {
    admin = openAdminSecret(d.server)
  } catch (err) {
    if (err instanceof HubSecretError)
      throw new DataError('NO_SERVER_LOGIN', 'The server’s stored login cannot be opened.')
    throw err
  }
  if (!admin)
    throw new DataError(
      'NO_SERVER_LOGIN',
      d.server.provision_mode === 'manual'
        ? 'This is a manual server with no stored login: backups stay with the DBA (see the checklist), or store a login with backup rights.'
        : 'No login is stored for this database server.'
    )
  return {
    server: d.server,
    admin,
    database: d.database.database_name,
    databaseId: d.database.id
  }
}

/** One connection on the server's master database with a long request timeout. */
export function longServerConfig(
  a: Pick<ServerAccess, 'server' | 'admin'>,
  ms: number
): Knex.Config {
  const config = knexConfigFor({
    engine: a.server.engine,
    host: a.server.host,
    port: a.server.port,
    ssl_mode: a.server.ssl_mode,
    trust_server_cert: a.server.trust_server_cert,
    user: a.admin.user,
    password: a.admin.password,
    database: null
  })
  const conn = config.connection as { options?: Record<string, unknown> }
  if (conn?.options) conn.options = { ...conn.options, requestTimeout: ms }
  return config
}

export type ServerOpener = <T>(
  a: Pick<ServerAccess, 'server' | 'admin'>,
  fn: (exec: SqlExec) => Promise<T>
) => Promise<T>

/** Runs `fn` with an exec on the server (scrubbed errors, connection closed in finally). */
export const withServerExec: ServerOpener = async (a, fn) => {
  const secrets: Secrets = { passwords: [a.admin.password], logins: [a.admin.user] }
  let k: Knex | null = null
  try {
    k = knexFactory(longServerConfig(a, LONG_STATEMENT_MS))
    rememberSecrets(k, secrets)
    const kk = k
    const exec: SqlExec = async (sql, bindings = []) => {
      // knex reads a bare `?` as a binding: in a statement sent without bindings (names and
      // paths in literals) every `?` is literal text.
      const text = bindings.length ? sql : sql.replace(/\?/g, '\\?')
      try {
        return rawRows<Record<string, unknown>>(await kk.raw(text, bindings as Knex.RawBinding[]))
      } catch (err) {
        throw new Error(scrubText(err, secrets))
      }
    }
    return await fn(exec)
  } finally {
    if (k) await k.destroy().catch(() => undefined)
  }
}

/** The app's own login (its stored connection), for the login remap after a restore. */
export async function appLoginOf(databaseId: number): Promise<string> {
  return (await openDatabaseConnection(databaseId)).user
}

/** A plain, short sentence from an error (already scrubbed by withServerExec). */
export function errText(err: unknown): string {
  const inner = (err as { errors?: unknown })?.errors
  if (Array.isArray(inner) && inner.length)
    return inner
      .map((x) => String((x as { message?: unknown })?.message ?? x))
      .join(' | ')
      .slice(0, 400)
  return String((err as { message?: unknown })?.message ?? err).slice(0, 400)
}

/** Opens a connection ON one database with a login (hubx neon: the keep set on Postgres). */
export type DatabaseOpener = <T>(
  conn: HubDbConnection,
  fn: (exec: SqlExec) => Promise<T>
) => Promise<T>

/**
 * hubx neon: runs `fn` with an exec on the app's own database, signed in with its own login (it
 * owns the tables a keep set reads and writes). One connection, scrubbed errors, closed in
 * finally; the provisioning connection's statement timeout (a keep set is small).
 */
export const withDatabaseExec: DatabaseOpener = async (conn, fn) => {
  const secrets: Secrets = { passwords: [conn.password], logins: [conn.user] }
  let k: Knex | null = null
  try {
    k = knexFactory(knexConfigFor(conn))
    rememberSecrets(k, secrets)
    const kk = k
    const exec: SqlExec = async (sql, bindings = []) => {
      const text = bindings.length ? sql : sql.replace(/\?/g, '\\?')
      try {
        return rawRows<Record<string, unknown>>(await kk.raw(text, bindings as Knex.RawBinding[]))
      } catch (err) {
        throw new Error(scrubText(err, secrets))
      }
    }
    return await fn(exec)
  } finally {
    if (k) await k.destroy().catch(() => undefined)
  }
}
