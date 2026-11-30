import { gunzipSync, gzipSync } from 'node:zlib'
import type { Knex } from 'knex'
import {
  baseTableNames,
  hasIdentityColumn,
  liveColumnNames,
  resyncIdentity
} from '../../../db/dialect/h1.js'
import { rawRows } from '../../../db/raw-rows.js'
import { type SqlDialect, sqlDialect } from '../../../db/sql-dialect.js'
import { NIVARO_VERSION } from '../../../version.js'
import { USER_CREDENTIAL_FIELDS } from '../../user-credentials.js'
import { sha256Hex } from './crypto.js'
import { type BackupManifest, DrError, type TableEntry } from './types.js'

/**
 * Hub self-backup: what a backup holds, the logical export and the restore. One code path on
 * SQL Server, Postgres, MySQL / MariaDB and SQLite: rows read with knex, written back with knex
 * (IDENTITY_INSERT on SQL Server, the sequence moved on Postgres).
 *
 * HELD: every nivaro_hub_* table but EXCLUDED, and the core tables CORE_TABLES (people, roles,
 * policies, API keys, settings, extension settings). Sealed values stay sealed (ENCRYPTION_KEY).
 * NOT HELD: nivaro_activity (audit who/when rows), sessions (Redis), nivaro_sso_providers (each
 * Hub's own sign-in), files, and every other app table (a Hub has no app data).
 *
 * RESTORE: Hub tables are replaced (delete all, insert all — no foreign keys among them); core
 * tables are MERGED by key, never emptied (local rows other tables point at stay), and a local
 * role or account that collides on a unique name / email / Entra id is renamed out of the way.
 * Everything in ONE transaction.
 */

export const HUB_PREFIX = 'nivaro_hub_'

/** Hub tables a backup leaves out, and why (shown in the manifest and the docs). */
export const EXCLUDED: Record<string, string> = {
  nivaro_hub_dr_runs: 'this Hub’s own recovery log (a standby keeps its own)',
  nivaro_hub_dr_state: 'this Hub’s own role, epoch and fence (a standby keeps its own)',
  nivaro_hub_uptime_samples: 'raw 48-hour samples (the hourly rollup is held)',
  nivaro_hub_capacity_samples: '15-minute load samples, rebuilt within a day',
  nivaro_hub_price_cache: 'a cache of provider prices'
}

/** Core tables, in the order they are merged (each one's references come before it). */
export const CORE_TABLES: ReadonlyArray<{ name: string; key: string[] }> = [
  { name: 'nivaro_roles', key: ['id'] },
  { name: 'nivaro_users', key: ['id'] },
  { name: 'nivaro_policies', key: ['id'] },
  { name: 'nivaro_api_keys', key: ['id'] },
  { name: 'nivaro_settings', key: ['id'] },
  { name: 'nivaro_extension_settings', key: ['extension_id', 'key'] }
]
const CORE = new Map(CORE_TABLES.map((t) => [t.name, t]))

/** Tables a backup holds on `knex`: [Hub tables sorted, then core tables in merge order]. */
export async function heldTables(knex: Knex): Promise<string[]> {
  const all = new Set(await baseTableNames(knex))
  const hub = [...all]
    .filter((t) => t.toLowerCase().startsWith(HUB_PREFIX) && !EXCLUDED[t.toLowerCase()])
    .sort()
  return [...hub, ...CORE_TABLES.map((t) => t.name).filter((t) => all.has(t))]
}

/** The migration ledger: sorted names, their sha256 and the newest. */
export async function ledgerOf(knex: Knex): Promise<{
  names: string[]
  count: number
  sha256: string
  last: string | null
}> {
  const names = ((await knex('nivaro_migrations').pluck('name')) as string[])
    .map((n) => String(n).replace(/\.(ts|js)$/, ''))
    .sort()
  return {
    names,
    count: names.length,
    sha256: sha256Hex(names.join('\n')),
    last: names[names.length - 1] ?? null
  }
}

// ─── values ───────────────────────────────────────────────────────────────────────────────

/** A cell as JSON: Date → {$d}, bytes → {$b}, bigint → text, an object (a JSON column) → {$j}. */
export function packCell(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : { $d: v.toISOString() }
  if (Buffer.isBuffer(v)) return { $b: v.toString('base64') }
  if (v instanceof Uint8Array) return { $b: Buffer.from(v).toString('base64') }
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'object') return { $j: v }
  return v
}

/** The value to bind for a packed cell. */
export function unpackCell(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o.$d === 'string') return new Date(o.$d)
    if (typeof o.$b === 'string') return Buffer.from(o.$b, 'base64')
    if ('$j' in o) return JSON.stringify(o.$j)
  }
  return v
}

// ─── export ───────────────────────────────────────────────────────────────────────────────

export interface Payload {
  manifest: Omit<BackupManifest, 'payload_sha256' | 'payload_bytes'>
  tables: Record<string, { columns: string[]; rows: unknown[][] }>
}

/** Reads every held table: the gzip payload and the manifest that goes with it. */
export async function exportHub(
  knex: Knex,
  o: { epoch: number; now?: Date } = { epoch: 1 }
): Promise<{ payload: Buffer; manifest: BackupManifest }> {
  const tables = await heldTables(knex)
  const ledger = await ledgerOf(knex)
  const out: Payload['tables'] = {}
  const entries: TableEntry[] = []
  for (const t of tables) {
    const columns = await dbStep(t, 'reading its columns', () => liveColumnNames(knex, t))
    const hasId = columns.includes('id')
    const rows = (await dbStep(t, 'a read', () =>
      hasId ? knex(t).select('*').orderBy('id') : knex(t).select('*')
    )) as Array<Record<string, unknown>>
    out[t] = { columns, rows: rows.map((r) => columns.map((c) => packCell(r[c]))) }
    entries.push({ name: t, rows: rows.length, columns })
  }
  const all = new Set(await baseTableNames(knex))
  const excluded = Object.entries(EXCLUDED)
    .filter(([n]) => all.has(n))
    .map(([name, why]) => ({ name, why }))
  const head: Payload['manifest'] = {
    format: 1,
    hub_version: NIVARO_VERSION,
    created_at: (o.now ?? new Date()).toISOString(),
    epoch: o.epoch,
    engine: sqlDialect(knex),
    ledger: { count: ledger.count, sha256: ledger.sha256, last: ledger.last },
    tables: entries,
    excluded
  }
  const payload = gzipSync(Buffer.from(JSON.stringify({ manifest: head, tables: out }), 'utf8'))
  return {
    payload,
    manifest: { ...head, payload_sha256: sha256Hex(payload), payload_bytes: payload.length }
  }
}

export function parsePayload(payload: Buffer): Payload {
  try {
    const p = JSON.parse(gunzipSync(payload).toString('utf8')) as Payload
    if (!p?.manifest || !p.tables || typeof p.tables !== 'object') throw new Error('shape')
    return p
  } catch {
    throw new DrError('BACKUP_DAMAGED', 'The backup’s contents could not be read.', 400)
  }
}

// ─── checks ───────────────────────────────────────────────────────────────────────────────

export interface FitReport {
  ledger_equal: boolean
  /** Migrations the backup has that this database lacks (this side is older), and the reverse. */
  missing_here: string[]
  missing_there: string[]
  /** Tables / columns in the backup this database does not have. */
  missing_tables: string[]
  missing_columns: Array<{ table: string; columns: string[] }>
}

/** Whether a backup fits a database: same ledger, every table and column present. */
export async function fitOf(knex: Knex, p: Payload, ledgerNames?: string[]): Promise<FitReport> {
  const here = await ledgerOf(knex)
  const live = new Set(await baseTableNames(knex))
  const missing_tables: string[] = []
  const missing_columns: FitReport['missing_columns'] = []
  for (const [t, data] of Object.entries(p.tables)) {
    if (!live.has(t)) {
      missing_tables.push(t)
      continue
    }
    const cols = new Set(await liveColumnNames(knex, t))
    const gone = data.columns.filter((c) => !cols.has(c))
    if (gone.length) missing_columns.push({ table: t, columns: gone })
  }
  const there = new Set(ledgerNames ?? [])
  return {
    ledger_equal: here.sha256 === p.manifest.ledger.sha256,
    missing_here: ledgerNames ? ledgerNames.filter((n) => !here.names.includes(n)) : [],
    missing_there: ledgerNames ? here.names.filter((n) => !there.has(n)) : [],
    missing_tables,
    missing_columns
  }
}

/** Refuses a restore that does not fit (the standby must run the primary's version). */
export function assertFits(fit: FitReport, p: Payload): void {
  if (!fit.ledger_equal)
    throw new DrError(
      'STANDBY_VERSION_MISMATCH',
      `The backup was made by Hub ${p.manifest.hub_version} with a different set of database migrations (${p.manifest.ledger.count} there). Run the same Hub version here first.`
    )
  if (fit.missing_tables.length || fit.missing_columns.length)
    throw new DrError(
      'SCHEMA_MISMATCH',
      `The backup holds tables or columns this database does not have (${[
        ...fit.missing_tables,
        ...fit.missing_columns.map((m) => `${m.table}: ${m.columns.join(', ')}`)
      ]
        .slice(0, 5)
        .join('; ')}).`
    )
}

// ─── restore ──────────────────────────────────────────────────────────────────────────────

export interface RestoreReport {
  tables: Array<{ name: string; rows: number; mode: 'replace' | 'merge' }>
  /** Local rows moved out of the way of a unique value the backup holds (parked). */
  renamed: Array<{ table: string; id: string; why: string }>
  /** Rows not touched, and why (a local-only row other rows still point at). */
  skipped: Array<{ table: string; id: string; why: string }>
  /** Local rows the backup does not hold: deleted (people: disabled). */
  removed: Array<{ table: string; count: number; how: 'deleted' | 'disabled' }>
}

const qt = (d: SqlDialect, n: string) =>
  d === 'mssql' ? `[${n}]` : d === 'mysql' ? `\`${n}\`` : `"${n}"`

/**
 * A database error during a restore or export, as people (and the log) may see it: the table,
 * the step and the driver's code — NEVER the message, which knex fills with every bound value
 * (password hashes, tokens, sealed blobs of a whole chunk of rows).
 */
export function scrubbedDbError(table: string, step: string, err: unknown): DrError {
  if (err instanceof DrError) return err
  const e = (err ?? {}) as { code?: unknown; number?: unknown; errno?: unknown; name?: unknown }
  const code = [e.code, e.number, e.errno, e.name].find(
    (v) => (typeof v === 'string' && v.length <= 40) || typeof v === 'number'
  )
  return new DrError(
    'RESTORE_FAILED',
    `The database refused ${step} on ${table}${code != null ? ` (${String(code)})` : ''}.`,
    500,
    { table, step, db_code: code ?? null }
  )
}

async function dbStep<T>(table: string, step: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw scrubbedDbError(table, step, err)
  }
}

async function insertRows(
  trx: Knex.Transaction,
  table: string,
  columns: string[],
  rows: unknown[][],
  identity: boolean
): Promise<void> {
  if (!rows.length) return
  const d = sqlDialect(trx)
  const perRow = Math.max(1, columns.length)
  const chunk = Math.max(1, Math.min(d === 'mssql' ? 1000 : 500, Math.floor(2000 / perRow)))
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk).map((r) => r.map(unpackCell))
    await dbStep(table, 'an insert', async () => {
      if (d === 'mssql') {
        const cols = columns.map((c) => qt(d, c)).join(', ')
        const values = part.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ')
        const insert = `INSERT INTO ${qt(d, table)} (${cols}) VALUES ${values};`
        await trx.raw(
          identity
            ? `SET IDENTITY_INSERT ${qt(d, table)} ON; ${insert} SET IDENTITY_INSERT ${qt(d, table)} OFF;`
            : insert,
          part.flat() as never[]
        )
      } else {
        await trx(table).insert(
          part.map((r) => Object.fromEntries(columns.map((c, j) => [c, r[j]])))
        )
      }
    })
  }
}

async function replaceTable(
  trx: Knex.Transaction,
  table: string,
  data: { columns: string[]; rows: unknown[][] }
): Promise<void> {
  await dbStep(table, 'emptying the table', () => trx(table).del())
  const identity = data.columns.includes('id') && (await hasIdentityColumn(trx, table, 'id'))
  await insertRows(trx, table, data.columns, data.rows, identity)
  if (identity) await dbStep(table, 'moving its id counter', () => resyncIdentity(trx, table, 'id'))
}

const LOCAL_TAG = (id: string) => `standby-${id.replace(/[^0-9a-z]/gi, '').slice(0, 12)}`

/** The unique columns of the merged core tables (besides their key). */
const UNIQUES: Record<string, readonly string[]> = {
  nivaro_roles: ['name'],
  nivaro_users: ['email', 'entra_oid'],
  nivaro_api_keys: ['key_hash']
}

/** The value a parked row holds in a unique column (unique itself: it carries the row's id). */
function parkValue(table: string, col: string, id: string): string | null {
  if (col === 'entra_oid') return null
  if (table === 'nivaro_users' && col === 'email')
    return `${LOCAL_TAG(id)}-${id.slice(-6)}@local.invalid`
  return `__dr_park_${id}`.slice(0, 250)
}

/**
 * Phase one of a core-table merge: every LOCAL row holding a unique value (role name, email,
 * Entra id, key hash) that the backup gives to ANOTHER row is parked first (its value replaced by
 * one carrying its own id). Updates and inserts then never collide — two people who swapped
 * email addresses on the primary, or two renamed roles, restore cleanly. A parked row the backup
 * holds gets its real value back in phase two; one it does not hold is pruned.
 */
async function parkCollisions(
  trx: Knex.Transaction,
  table: string,
  data: { columns: string[]; rows: unknown[][] },
  report: RestoreReport
): Promise<void> {
  const idAt = data.columns.indexOf('id')
  if (idAt < 0) return
  for (const col of UNIQUES[table] ?? []) {
    const at = data.columns.indexOf(col)
    if (at < 0) continue
    const owner = new Map<string, string>()
    for (const r of data.rows) {
      const v = unpackCell(r[at])
      if (v != null && v !== '') owner.set(String(v), String(unpackCell(r[idAt])))
    }
    const values = [...owner.keys()]
    for (let i = 0; i < values.length; i += 500) {
      const part = values.slice(i, i + 500)
      const local = (await dbStep(table, 'reading unique values', () =>
        trx(table).whereIn(col, part).select('id', col)
      )) as Array<Record<string, unknown>>
      for (const l of local) {
        const id = String(l.id)
        if (owner.get(String(l[col])) === id) continue
        await dbStep(table, 'parking a unique value', () =>
          trx(table)
            .where({ id: l.id as string })
            .update({ [col]: parkValue(table, col, id) })
        )
        report.renamed.push({ table, id, why: `${col} given to another row by the backup` })
      }
    }
  }
}

async function mergeTable(
  trx: Knex.Transaction,
  table: string,
  data: { columns: string[]; rows: unknown[][] },
  report: RestoreReport
): Promise<void> {
  const spec = CORE.get(table)
  if (!spec) return
  const key = spec.key.filter((k) => data.columns.includes(k))
  if (key.length !== spec.key.length) {
    report.skipped.push({ table, id: '*', why: 'the backup lacks this table’s key columns' })
    return
  }
  await parkCollisions(trx, table, data, report)
  const cols = new Set(data.columns)
  const keyIsId = key.length === 1 && key[0] === 'id'
  const identity = cols.has('id') && (await hasIdentityColumn(trx, table, 'id'))
  let insertedWithId = false
  for (const packed of data.rows) {
    const row = Object.fromEntries(data.columns.map((c, j) => [c, unpackCell(packed[j])]))
    const where = Object.fromEntries(key.map((k) => [k, row[k]]))
    const existing = await dbStep(table, 'a read', () => trx(table).where(where).first(key[0]))
    if (existing) {
      const patch = Object.fromEntries(
        Object.entries(row).filter(([c]) => !key.includes(c) && c !== 'id')
      )
      if (Object.keys(patch).length)
        await dbStep(table, 'an update', () => trx(table).where(where).update(patch))
      continue
    }
    // A natural-key table (extension settings) numbers its own rows here.
    const values = keyIsId
      ? row
      : Object.fromEntries(Object.entries(row).filter(([c]) => c !== 'id'))
    const names = Object.keys(values)
    await insertRows(
      trx,
      table,
      names,
      // insertRows unpacks: pack the (already unpacked) values back.
      [names.map((n) => packCell(values[n]))],
      keyIsId && identity
    )
    if (keyIsId && identity) insertedWithId = true
  }
  if (insertedWithId)
    await dbStep(table, 'moving its id counter', () => resyncIdentity(trx, table, 'id'))
}

/**
 * Rows that may survive a restore although the backup does not hold them (`<table>` →
 * keys, `extension_id|key` for extension settings). EMPTY on purpose: a restore is
 * authoritative — a key revoked, a policy or role removed, a person deleted on the primary is
 * gone on the standby after its next restore, and so is anything made locally on the standby.
 * Add an entry only for a row the standby must own itself, and say why. (A local-only row that
 * other rows still point at is kept and reported — see pruneTable — never forced.)
 */
export const STANDBY_LOCAL_KEEP: Readonly<Record<string, readonly string[]>> = {}

const keyOf = (key: string[], row: Record<string, unknown>) =>
  key.map((k) => String(row[k] ?? '')).join('|')

/** Every (table, column) whose foreign key points at `table` (the catalog of each engine). */
export async function referencingColumns(
  knex: Knex | Knex.Transaction,
  table: string
): Promise<Array<{ parent: string; column: string }>> {
  const d = sqlDialect(knex)
  const sql =
    d === 'sqlite'
      ? `SELECT m.name AS parent, f."from" AS col FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table' AND f."table" = ?`
      : d === 'pg'
        ? `SELECT pt.relname AS parent, a.attname AS col
             FROM pg_constraint con
             JOIN pg_class pt ON pt.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = pt.relnamespace
             JOIN pg_class rt ON rt.oid = con.confrelid
             CROSS JOIN LATERAL unnest(con.conkey) AS k(attnum)
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
            WHERE con.contype = 'f' AND n.nspname = current_schema() AND rt.relname = ?`
        : d === 'mysql'
          ? `SELECT table_name AS parent, column_name AS col FROM information_schema.key_column_usage
              WHERE table_schema = DATABASE() AND referenced_table_name = ?`
          : `SELECT OBJECT_NAME(fkc.parent_object_id) AS parent, c.name AS col
               FROM sys.foreign_key_columns fkc
               JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
              WHERE fkc.referenced_object_id = OBJECT_ID(?)`
  return rawRows<{ parent: string; col: string }>(await knex.raw(sql, [table])).map((r) => ({
    parent: String(r.parent),
    column: String(r.col)
  }))
}

/**
 * Credential tables: a local-only row kept because another row points at it is REVOKED (the
 * columns that make it usable are cleared or expired), never left live.
 */
const CREDENTIAL_REVOKE: Record<
  string,
  (cols: Set<string>, id: string) => Record<string, unknown>
> = {
  nivaro_api_keys: (cols, id) => ({
    key_hash: `__dr_revoked_${id}`,
    ...(cols.has('is_active') ? { is_active: false } : {}),
    ...(cols.has('expires_at') ? { expires_at: new Date(0) } : {})
  })
}

/** Of `ids`, those some row of another table still points at (through `refs`). */
async function stillReferenced(
  trx: Knex.Transaction,
  refs: Array<{ parent: string; column: string }>,
  ids: Array<string | number>
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const r of refs) {
    const hit = (await dbStep(r.parent, 'a reference check', () =>
      trx(r.parent).whereIn(r.column, ids).distinct(r.column)
    )) as Array<Record<string, unknown>>
    for (const h of hit) if (!out.has(String(h[r.column]))) out.set(String(h[r.column]), r.parent)
  }
  return out
}

/**
 * The authoritative half of a core-table restore (after the merge): every local row whose key
 * the backup does not hold is removed — deleted, except people, who are DISABLED instead
 * (status suspended, every credential cleared, email moved out of the way): audit rows on other
 * tables keep foreign keys to them. A role loses its people and policies first. A local-only
 * row that some OTHER table still points at (the catalog's foreign keys — tree permissions,
 * approval steps, queues, help videos …) is KEPT and reported instead of failing the restore
 * forever; a parked one is given a readable name.
 */
async function pruneTable(
  trx: Knex.Transaction,
  table: string,
  data: { columns: string[]; rows: unknown[][] },
  report: RestoreReport
): Promise<void> {
  const spec = CORE.get(table)
  if (!spec) return
  const key = spec.key
  if (!key.every((k) => data.columns.includes(k))) return
  const idx = key.map((k) => data.columns.indexOf(k))
  const want = new Set(
    data.rows.map((r) => idx.map((i) => String(unpackCell(r[i]) ?? '')).join('|'))
  )
  const keep = new Set(STANDBY_LOCAL_KEEP[table] ?? [])
  const local = (await dbStep(table, 'a read', () => trx(table).select(...key))) as Array<
    Record<string, unknown>
  >
  const gone = local.filter((r) => !want.has(keyOf(key, r)) && !keep.has(keyOf(key, r)))
  if (!gone.length) return
  const cols = new Set(await liveColumnNames(trx, table))
  if (table === 'nivaro_users') {
    for (const r of gone) {
      const patch: Record<string, unknown> = {
        email: `${LOCAL_TAG(String(r.id))}-${String(r.id).slice(-6)}@local.invalid`
      }
      if (cols.has('status')) patch.status = 'suspended'
      // Every way to sign in goes: password, static token, TOTP, IdP subject, Entra id.
      for (const c of [...USER_CREDENTIAL_FIELDS, 'password', 'entra_oid'])
        if (cols.has(c)) patch[c] = null
      await dbStep(table, 'disabling a local account', () =>
        trx(table)
          .where({ id: r.id as string })
          .update(patch)
      )
    }
    report.removed.push({ table, count: gone.length, how: 'disabled' })
    return
  }
  if (key.length !== 1) {
    for (const r of gone)
      await dbStep(table, 'a delete', () =>
        trx(table)
          .where(Object.fromEntries(key.map((k) => [k, r[k]])))
          .del()
      )
    report.removed.push({ table, count: gone.length, how: 'deleted' })
    return
  }
  const k = key[0]
  const refs = (await referencingColumns(trx, table).catch(() => [])).filter(
    (r) =>
      r.parent !== table &&
      !(table === 'nivaro_roles' && (r.parent === 'nivaro_users' || r.parent === 'nivaro_policies'))
  )
  let deleted = 0
  for (let i = 0; i < gone.length; i += 200) {
    const ids = gone.slice(i, i + 200).map((r) => r[k] as string | number)
    if (table === 'nivaro_roles') {
      await dbStep('nivaro_users', 'clearing a local role', () =>
        trx('nivaro_users')
          .whereIn('role', ids as string[])
          .update({ role: null })
      )
      await dbStep('nivaro_policies', 'a delete', () =>
        trx('nivaro_policies')
          .whereIn('role', ids as string[])
          .del()
      )
    }
    const held = await stillReferenced(trx, refs, ids)
    const free = ids.filter((id) => !held.has(String(id)))
    for (const [id, by] of held) {
      report.skipped.push({ table, id, why: `local only, kept: ${by} still points at it` })
      if (table === 'nivaro_roles')
        await dbStep(table, 'naming a kept local role', () =>
          trx(table)
            .where({ id })
            .update({ name: `Standby-local role ${LOCAL_TAG(id)}` })
        )
      // A credential is never kept LIVE: a key revoked on the primary must not open the standby.
      const revoke = CREDENTIAL_REVOKE[table]
      if (revoke)
        await dbStep(table, 'revoking a kept local credential', () =>
          trx(table)
            .where({ [k]: id })
            .update(revoke(cols, id))
        )
    }
    if (free.length) {
      await dbStep(table, 'a delete', () => trx(table).whereIn(k, free).del())
      deleted += free.length
    }
  }
  if (deleted) report.removed.push({ table, count: deleted, how: 'deleted' })
}

/**
 * Writes a backup into `knex` in ONE transaction: Hub tables replaced (every row not in the
 * backup gone), core tables parked, merged, then pruned (STANDBY_LOCAL_KEEP aside, every local
 * row the backup does not hold is deleted — or disabled for people, or kept and reported while
 * another row points at it). `guard` runs first and last inside the transaction (a standby
 * checks it is still one). Errors are scrubbed (scrubbedDbError). The caller has checked the fit
 * (assertFits). Answers what was done.
 */
export async function restorePayload(
  knex: Knex,
  p: Payload,
  opts: { guard?: (trx: Knex.Transaction) => Promise<void> } = {}
): Promise<RestoreReport> {
  const report: RestoreReport = { tables: [], renamed: [], skipped: [], removed: [] }
  const hub = Object.keys(p.tables)
    .filter((t) => t.toLowerCase().startsWith(HUB_PREFIX) && !EXCLUDED[t.toLowerCase()])
    .sort()
  const core = CORE_TABLES.map((t) => t.name).filter((t) => p.tables[t])
  await knex.transaction(async (trx) => {
    if (opts.guard) await opts.guard(trx)
    for (const t of hub) {
      await replaceTable(trx, t, p.tables[t])
      report.tables.push({ name: t, rows: p.tables[t].rows.length, mode: 'replace' })
    }
    for (const t of core) {
      await mergeTable(trx, t, p.tables[t], report)
      report.tables.push({ name: t, rows: p.tables[t].rows.length, mode: 'merge' })
    }
    // Then authoritative: children first (keys, policies, settings), people, roles last.
    for (const t of [...core].reverse()) await pruneTable(trx, t, p.tables[t], report)
    if (opts.guard) await opts.guard(trx)
  })
  return report
}
