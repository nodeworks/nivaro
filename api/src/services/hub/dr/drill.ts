import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import knexFactory, { type Knex } from 'knex'
import { db } from '../../../db/index.js'
import { isEncrypted } from '../../encryption.js'
import { openSecret } from '../secrets.js'
import { assertBackupKey } from './backup.js'
import { openBackup, sha256Hex } from './crypto.js'
import { fitOf, ledgerOf, type Payload, parsePayload, restorePayload } from './dump.js'
import { type DrLock, type StartedRun, startDrRun } from './runner.js'
import { newestBackup, readRun } from './runs.js'
import { readSettings } from './settings.js'
import { type TargetIO, targetIO } from './target.js'
import { DrError, type DrRun, type DrSettings } from './types.js'

/**
 * Hub restore drill: proves the newest backup (or a chosen one) would bring the Hub back.
 *
 *  1. read  — the file comes back from the target, whole
 *  2. open  — HUB_BACKUP_KEY opens it, the integrity tag and the payload checksum hold
 *  3. fit   — every table and column it holds exists on this Hub, and it was made by the same
 *             set of migrations (else a restore here would be refused)
 *  4. restore — into a scratch SQLite file (tables made from the backup's own column lists),
 *             with the SAME restore code a standby runs; every table re-counted against the
 *             manifest. Skipped, and said so, when this image has no SQLite driver.
 *  5. secrets — a sample of the sealed values inside opens with this Hub's ENCRYPTION_KEY (a
 *             restored Hub needs that same key)
 *
 * Engine-portable and needs no database-server rights. The standby's restores are the
 * full-engine proof on the Hub's real engine.
 */

const SAMPLE = 20

export interface DrillDeps {
  io?: TargetIO
  lock?: DrLock
  settings?: DrSettings
  live?: Knex
  /** Test seam: a knex for the scratch database (default: a temp SQLite file). */
  scratch?: () => Promise<{ knex: Knex; done: () => Promise<void> } | null>
}

/** Sealed values among the cells (first SAMPLE): how many open with ENCRYPTION_KEY. */
export function sealedSample(p: Payload): { seen: number; tried: number; opened: number } {
  let seen = 0
  let tried = 0
  let opened = 0
  for (const t of Object.values(p.tables))
    for (const row of t.rows)
      for (const cell of row) {
        if (!isEncrypted(cell)) continue
        seen++
        if (tried >= SAMPLE) continue
        tried++
        try {
          openSecret(cell as string)
          opened++
        } catch {
          // counted as not opened
        }
      }
  return { seen, tried, opened }
}

/** A cell better-sqlite3 binds as-is: booleans as 0/1, dates as ISO text. */
function scratchCell(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v && typeof v === 'object' && typeof (v as { $d?: unknown }).$d === 'string')
    return (v as { $d: string }).$d
  return v
}

export function forScratch(p: Payload): Payload {
  const tables: Payload['tables'] = {}
  for (const [name, t] of Object.entries(p.tables))
    tables[name] = { columns: t.columns, rows: t.rows.map((r) => r.map(scratchCell)) }
  return { manifest: p.manifest, tables }
}

async function sqliteScratch(
  id: number
): Promise<{ knex: Knex; done: () => Promise<void> } | null> {
  try {
    createRequire(import.meta.url).resolve('better-sqlite3')
  } catch {
    return null
  }
  // The scratch copy is the DECRYPTED Hub database (password hashes, tokens): a private folder
  // (0700) and file (0600), removed after the drill; a crash leaves it to sweepDrillScratch.
  const dir = await mkdtemp(join(tmpdir(), `${SCRATCH_PREFIX}${id}-`))
  const file = join(dir, 'drill.sqlite')
  await writeFile(file, '', { mode: 0o600 })
  const knex = knexFactory({
    client: 'better-sqlite3',
    connection: { filename: file },
    useNullAsDefault: true,
    pool: { min: 1, max: 1 }
  })
  return {
    knex,
    done: async () => {
      await knex.destroy().catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    }
  }
}

export const SCRATCH_PREFIX = 'nivaro-hub-drill-'

/**
 * Removes scratch folders a drill that crashed left behind (boot, and older than an hour — a
 * drill running in another process on the same host is never touched). Answers how many.
 */
export async function sweepDrillScratch(dir = tmpdir(), olderThanMs = 3600_000): Promise<number> {
  let n = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue
    const at = await stat(join(dir, name)).then(
      (x) => x.mtimeMs,
      () => Date.now()
    )
    if (Date.now() - at < olderThanMs) continue
    await rm(join(dir, name), { recursive: true, force: true }).catch(() => undefined)
    n++
  }
  return n
}

/** Makes the backup's tables in the scratch database: its columns, no constraints. */
async function makeScratchTables(k: Knex, p: Payload): Promise<void> {
  await k.schema.createTable('nivaro_migrations', (t) => {
    t.increments('id')
    t.string('name')
  })
  for (const [name, t] of Object.entries(p.tables)) {
    const idAt = t.columns.indexOf('id')
    // A number id is SQLite's rowid (numbered on insert when left out); a uuid id is text.
    const numericId =
      idAt < 0 || t.rows.every((r) => r[idAt] === null || typeof r[idAt] === 'number')
    await k.schema.createTable(name, (tb) => {
      for (const c of t.columns) {
        if (c === 'id')
          tb.specificType('id', numericId ? 'INTEGER PRIMARY KEY' : 'TEXT PRIMARY KEY')
        else tb.specificType(c, 'BLOB')
      }
    })
  }
}

export async function runDrillBody(
  run: DrRun,
  deps: Required<Pick<DrillDeps, 'io'>> & DrillDeps,
  key: string,
  beat: () => Promise<void>
) {
  if (!run.file_name) throw new DrError('NO_BACKUP', 'That backup has no file.')
  const file = await deps.io.get(run.file_name)
  if (!run.sha256 || run.sha256 !== sha256Hex(file))
    throw new DrError(
      'BACKUP_DAMAGED',
      'The file on the target is not the file the Hub wrote (checksum).',
      400
    )
  const { header, payload } = openBackup(file, key)
  const p = parsePayload(payload)
  await beat()
  const counts = header.manifest.tables.map((t) => ({
    name: t.name,
    want: t.rows,
    got: p.tables[t.name]?.rows.length ?? -1
  }))
  const short = counts.filter((c) => c.want !== c.got)
  if (short.length)
    throw new DrError(
      'BACKUP_DAMAGED',
      `The backup’s rows do not match its manifest (${short[0].name}).`,
      400
    )
  const live = deps.live ?? db
  const fit = await fitOf(live, p)
  const ledger = await ledgerOf(live)
  let scratch: { restored: boolean; note: string; tables?: number; rows?: number } = {
    restored: false,
    note: 'Skipped: this Hub image has no SQLite driver for a scratch copy.'
  }
  const s = await (deps.scratch ?? (() => sqliteScratch(run.id)))()
  if (s) {
    try {
      const sp = forScratch(p)
      await makeScratchTables(s.knex, sp)
      await s.knex('nivaro_migrations').insert(
        // The scratch has no migrations of its own: the ledger check is done against the live Hub.
        [{ name: 'drill' }]
      )
      await restorePayload(s.knex, sp)
      await beat()
      let rows = 0
      for (const t of header.manifest.tables) {
        const r = (await s.knex(t.name).count({ n: '*' }).first()) as { n: number | string }
        if (Number(r.n) !== t.rows)
          throw new DrError(
            'BACKUP_DAMAGED',
            `The scratch copy of ${t.name} has ${r.n} rows, the backup ${t.rows}.`,
            400
          )
        rows += t.rows
      }
      scratch = {
        restored: true,
        note: 'Restored into a scratch database and re-counted.',
        tables: header.manifest.tables.length,
        rows
      }
    } finally {
      await s.done()
    }
  }
  const sealed = sealedSample(p)
  const problems: string[] = []
  if (!fit.ledger_equal)
    problems.push(
      `Made by a different set of migrations (${header.manifest.ledger.count} there, ${ledger.count} here): a Hub must run the same version to restore it.`
    )
  if (fit.missing_tables.length || fit.missing_columns.length)
    problems.push('It holds tables or columns this Hub does not have.')
  if (sealed.tried && sealed.opened < sealed.tried)
    problems.push(
      `${sealed.tried - sealed.opened} of ${sealed.tried} sealed values did not open with this Hub’s ENCRYPTION_KEY.`
    )
  const result = {
    backup_run: run.id,
    backup_file: run.file_name,
    backup_created_at: header.manifest.created_at,
    hub_version: header.manifest.hub_version,
    tables: header.manifest.tables.length,
    rows: counts.reduce((a, c) => a + c.got, 0),
    fit,
    scratch,
    sealed,
    problems
  }
  if (problems.length) throw new DrError('SCHEMA_MISMATCH', problems.join(' '), 409, result)
  return result
}

export async function startDrill(
  o: { by: string | null; via: DrRun['started_via']; backupRunId?: number | null },
  deps: DrillDeps = {}
): Promise<StartedRun> {
  const key = assertBackupKey()
  const settings = deps.settings ?? (await readSettings())
  if (!settings.target) throw new DrError('NO_TARGET', 'Choose where the Hub’s backups go first.')
  const backup = o.backupRunId ? await readRun(o.backupRunId) : await newestBackup()
  if (backup?.kind !== 'backup' || backup.status !== 'done' || backup.deleted_at)
    throw new DrError('NO_BACKUP', 'There is no kept backup to drill yet: make one first.')
  const io = deps.io ?? targetIO(settings.target, settings.target_secret)
  return startDrRun(
    { kind: 'drill', via: o.via, by: o.by, source: backup.file_name },
    async (ctx) => ({
      result: await runDrillBody(backup, { ...deps, io }, key, ctx.beat),
      file_name: backup.file_name
    }),
    { lock: deps.lock }
  )
}
