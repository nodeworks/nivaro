import { gunzipSync, gzipSync } from 'node:zlib'
import type { Knex } from 'knex'
import {
  baseTableNames,
  hasIdentityColumn,
  liveColumnNames,
  resyncIdentity
} from '../../../db/dialect/h1.js'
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
    const columns = await liveColumnNames(knex, t)
    const hasId = columns.includes('id')
    const rows = (await (hasId ? knex(t).select('*').orderBy('id') : knex(t).select('*'))) as Array<
      Record<string, unknown>
    >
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
  renamed: Array<{ table: string; id: string; why: string }>
  skipped: Array<{ table: string; id: string; why: string }>
  /** Local rows the backup does not hold: deleted (people: disabled). */
  removed: Array<{ table: string; count: number; how: 'deleted' | 'disabled' }>
}

const qt = (d: SqlDialect, n: string) =>
  d === 'mssql' ? `[${n}]` : d === 'mysql' ? `\`${n}\`` : `"${n}"`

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
      await trx(table).insert(part.map((r) => Object.fromEntries(columns.map((c, j) => [c, r[j]]))))
    }
  }
}

async function replaceTable(
  trx: Knex.Transaction,
  table: string,
  data: { columns: string[]; rows: unknown[][] }
): Promise<void> {
  await trx(table).del()
  const identity = data.columns.includes('id') && (await hasIdentityColumn(trx, table, 'id'))
  await insertRows(trx, table, data.columns, data.rows, identity)
  if (identity) await resyncIdentity(trx, table, 'id')
}

const LOCAL_TAG = (id: string) => `standby-${id.replace(/[^0-9a-z]/gi, '').slice(0, 12)}`

/** Moves a local row that collides on a unique value out of the way (never deletes it). */
async function clearCollisions(
  trx: Knex.Transaction,
  table: string,
  row: Record<string, unknown>,
  cols: Set<string>,
  report: RestoreReport
): Promise<void> {
  const id = String(row.id)
  if (table === 'nivaro_roles' && cols.has('name') && row.name != null) {
    const other = (await trx(table)
      .where({ name: row.name })
      .whereNot({ id: row.id as string })
      .first('id')) as { id: string } | undefined
    if (other) {
      await trx(table)
        .where({ id: other.id })
        .update({ name: `${String(row.name).slice(0, 200)} (${LOCAL_TAG(String(other.id))})` })
      report.renamed.push({ table, id: String(other.id), why: `role name "${row.name}"` })
    }
  }
  if (table === 'nivaro_users') {
    for (const c of ['email', 'entra_oid']) {
      if (!cols.has(c) || row[c] == null || row[c] === '') continue
      const other = (await trx(table)
        .where({ [c]: row[c] })
        .whereNot({ id: row.id as string })
        .first('id')) as { id: string } | undefined
      if (!other) continue
      const patch: Record<string, unknown> = {
        email: `${LOCAL_TAG(String(other.id))}@local.invalid`
      }
      if (cols.has('entra_oid')) patch.entra_oid = null
      if (cols.has('status')) patch.status = 'suspended'
      await trx(table).where({ id: other.id }).update(patch)
      report.renamed.push({ table, id: String(other.id), why: `same ${c} as ${id}` })
    }
  }
  if (table === 'nivaro_api_keys' && cols.has('key_hash') && row.key_hash != null) {
    const other = (await trx(table)
      .where({ key_hash: row.key_hash })
      .whereNot({ id: row.id as number })
      .first('id')) as { id: number } | undefined
    if (other) {
      await trx(table).where({ id: other.id }).del()
      report.renamed.push({ table, id: String(other.id), why: 'same key (removed locally)' })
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
  const cols = new Set(data.columns)
  const keyIsId = key.length === 1 && key[0] === 'id'
  const identity = cols.has('id') && (await hasIdentityColumn(trx, table, 'id'))
  let insertedWithId = false
  for (const packed of data.rows) {
    const row = Object.fromEntries(data.columns.map((c, j) => [c, unpackCell(packed[j])]))
    const where = Object.fromEntries(key.map((k) => [k, row[k]]))
    const existing = await trx(table).where(where).first(key[0])
    if (existing) {
      const patch = Object.fromEntries(
        Object.entries(row).filter(([c]) => !key.includes(c) && c !== 'id')
      )
      if (Object.keys(patch).length) await trx(table).where(where).update(patch)
      continue
    }
    await clearCollisions(trx, table, row, cols, report)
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
  if (insertedWithId) await resyncIdentity(trx, table, 'id')
}

/**
 * Rows that may survive a restore although the backup does not hold them (`<table>` →
 * keys, `extension_id|key` for extension settings). EMPTY on purpose: a restore is
 * authoritative — a key revoked, a policy or role removed, a person deleted on the primary is
 * gone on the standby after its next restore, and so is anything made locally on the standby.
 * Add an entry only for a row the standby must own itself, and say why.
 */
export const STANDBY_LOCAL_KEEP: Readonly<Record<string, readonly string[]>> = {}

const keyOf = (key: string[], row: Record<string, unknown>) =>
  key.map((k) => String(row[k] ?? '')).join('|')

/**
 * The authoritative half of a core-table restore (after the merge): every local row whose key
 * the backup does not hold is removed — deleted, except people, who are DISABLED instead
 * (status suspended, password and Entra id cleared, email moved out of the way): audit rows on
 * other tables keep foreign keys to them. A role is deleted after its people lose it and its
 * policies go. Runs inside the restore's transaction; a refused delete fails the whole restore,
 * so the previous copy stays (never a half-authoritative standby).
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
  const local = (await trx(table).select(...key)) as Array<Record<string, unknown>>
  const gone = local.filter((r) => !want.has(keyOf(key, r)) && !keep.has(keyOf(key, r)))
  if (!gone.length) return
  const cols = new Set(await liveColumnNames(trx, table))
  for (let i = 0; i < gone.length; i += 200) {
    const part = gone.slice(i, i + 200)
    if (table === 'nivaro_users') {
      for (const r of part) {
        const patch: Record<string, unknown> = { email: `${LOCAL_TAG(String(r.id))}@local.invalid` }
        if (cols.has('status')) patch.status = 'suspended'
        // Every way to sign in goes: password, static token, TOTP, IdP subject, Entra id.
        for (const c of [...USER_CREDENTIAL_FIELDS, 'password', 'entra_oid'])
          if (cols.has(c)) patch[c] = null
        await trx(table)
          .where({ id: r.id as string })
          .update(patch)
      }
      report.removed.push({ table, count: part.length, how: 'disabled' })
      continue
    }
    if (key.length === 1) {
      const ids = part.map((r) => r[key[0]] as string | number)
      if (table === 'nivaro_roles') {
        await trx('nivaro_users')
          .whereIn('role', ids as string[])
          .update({ role: null })
        await trx('nivaro_policies')
          .whereIn('role', ids as string[])
          .del()
      }
      await trx(table).whereIn(key[0], ids).del()
    } else {
      for (const r of part)
        await trx(table)
          .where(Object.fromEntries(key.map((k) => [k, r[k]])))
          .del()
    }
    report.removed.push({ table, count: part.length, how: 'deleted' })
  }
}

/**
 * Writes a backup into `knex` in ONE transaction: Hub tables replaced (every row not in the
 * backup gone), core tables merged then pruned (STANDBY_LOCAL_KEEP aside, every local row the
 * backup does not hold is deleted, or disabled for people). The caller has checked the fit
 * (assertFits). Answers what was done.
 */
export async function restorePayload(knex: Knex, p: Payload): Promise<RestoreReport> {
  const report: RestoreReport = { tables: [], renamed: [], skipped: [], removed: [] }
  const hub = Object.keys(p.tables)
    .filter((t) => t.toLowerCase().startsWith(HUB_PREFIX) && !EXCLUDED[t.toLowerCase()])
    .sort()
  const core = CORE_TABLES.map((t) => t.name).filter((t) => p.tables[t])
  await knex.transaction(async (trx) => {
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
  })
  return report
}
