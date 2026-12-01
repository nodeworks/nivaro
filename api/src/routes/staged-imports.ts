import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { routineDefinition } from '../db/dialect/catalog.js'
import {
  NOT_SUPPORTED_ON_DATABASE,
  onSqlServer,
  replyNeedsSqlServer
} from '../db/dialect/sqlserver-features.js'
import { db } from '../db/index.js'
import { castText, likeCi, likeEscape, sqlDialect } from '../db/sql-dialect.js'
import { authenticate, requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { IMPORTS_RUN } from '../services/core-permissions/admin-abilities.js'
import { uploadFileBuffer } from '../services/files.js'
import {
  getImportProcessor,
  isProcessorKey,
  listImportProcessors
} from '../services/import-processors.js'
import { parseRecalcRollups } from '../services/import-rollups.js'
import { hasRunReports, parseRunReport, rebuildRunReport } from '../services/import-run-report.js'
import { executeRevert, planRevert } from '../services/import-run-revert.js'
import { buildImportSample } from '../services/import-sample.js'
import { MANAGED_TABLE, procedureOwner } from '../services/managed-procedures/owners.js'
import { getManagedProcedure } from '../services/managed-procedures/store.js'
import {
  deployProcedure,
  importBodyTargetsOwn,
  snapshotImportDefinition
} from '../services/procedure-deploy.js'
import { procHeaderName } from '../services/sql-checks/propose.js'
import { buildStagedImportPreview } from '../services/staged-import-preview.js'
import { describeStagingTables, purgeStagingTable } from '../services/staged-import-purge.js'
import { rehearseProcedureImport } from '../services/staged-import-rehearsal.js'
import { parseServiceConfig } from '../services/staged-import-service.js'
import { parseStagingColumns, parseValidationConfig } from '../services/staged-import-validation.js'
import {
  describeSqlError,
  getImportDefinition,
  type ImportDefinition,
  listImportDefinitions,
  parseImportFileAsync,
  parsePostRunFlows,
  runsProcedure,
  sqliteProcedureRefusal
} from '../services/staged-imports.js'
import type { User } from '../types.js'

/**
 * Staged imports (`/api/staged-imports`) — queue + definition registry for
 * file loads that land in a staging table and optionally run a procedure.
 *
 * Distinct from `/api/imports`, the generic CSV→items importer. These execute
 * deployment-configured SQL against shared staging tables, so queueing and
 * definition management are admin-only.
 */
const snapshotDefinition = snapshotImportDefinition

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * One procedure has one writer. A stored body makes an import definition the owner of its
 * procedure, so a definition may not take one an app-managed row (Developer → Procedures) owns:
 * the name the definition points at, or the name the body's real header defines (read outside
 * comments and literals). A row marked dropped no longer stands in the way. Null = free; else the
 * managed row's name, for the 409.
 */
async function managedProcClaim(procedure: unknown, body: unknown): Promise<string | null> {
  if (body == null || String(body).trim() === '') return null
  if (!(await db.schema.hasTable(MANAGED_TABLE))) return null
  const header = procHeaderName(String(body))
  const names = [
    procedure == null ? null : String(procedure),
    header && (header.schema == null || header.schema.toLowerCase() === 'dbo') ? header.name : null
  ]
  for (const n of names) {
    if (!n || !IDENT_RE.test(n)) continue
    const row = await getManagedProcedure(n)
    if (row && row.dropped_at == null) return row.name
  }
  return null
}

const managedProcRefusal = (name: string) => ({
  code: 'MANAGED_PROCEDURE',
  error: `${name} is an app-managed procedure (Developer → Procedures). Give this import its own procedure, or drop it there first.`
})

/** `{enabled: boolean}` (object or JSON string); anything else = off. */
function parseReceipt(v: unknown): { enabled: boolean } | null {
  let o: unknown = v
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v)
    } catch {
      return null
    }
  }
  if (!o || typeof o !== 'object') return null
  return { enabled: (o as { enabled?: unknown }).enabled === true }
}

/** Admins see every run; anyone else only the runs they queued (as /queue). */
export function ownRuns(
  req: { user?: { id?: unknown } | null; isAdmin?: boolean },
  column = 'q.created_by'
) {
  return (qb: Knex.QueryBuilder) => {
    if (!req.isAdmin) qb.where(column, String(req.user?.id ?? '__none__'))
  }
}

/** Queue entry + kick for the importer (services/import-handoff.ts). Never fails a request. */
async function handOffRun(app: FastifyInstance, id: number | string): Promise<void> {
  const { asImportRedis, enqueueImportRun } = await import('../services/import-handoff.js')
  await enqueueImportRun(asImportRedis(app.redis), id).catch(() => false)
}

/** The procedure's live body: sys.sql_modules on SQL Server; pg_proc / information_schema
 *  ROUTINES on Postgres / MySQL (a procedure the customer created there), or null. */
async function liveBody(proc: string): Promise<string | null> {
  if (!onSqlServer()) return routineDefinition(db as unknown as Knex, proc)
  const mod = (await db.raw(
    `SELECT m.definition FROM sys.sql_modules m WHERE m.object_id = OBJECT_ID(?)`,
    [proc]
  )) as Array<{ definition: string | null }>
  return Array.isArray(mod) && mod[0]?.definition ? String(mod[0].definition) : null
}

/** A definition that runs a stored procedure (raw SQL over the file, no record judged as the
 *  uploader) stays with administrators: a holder of "Run imports" may use only processor- and
 *  service-backed ones, whose writes act as the person who queued the file. */
function adminOnlyDefinition(
  req: { isAdmin?: boolean },
  definition: Pick<ImportDefinition, 'procedure' | 'processor'> | null | undefined
): boolean {
  return !req.isAdmin && !!definition && runsProcedure(definition, (k) => !!getImportProcessor(k))
}

const DEFINITION_ADMIN_ONLY = {
  error: 'This import runs a stored procedure — only an administrator can run it',
  code: 'IMPORT_DEFINITION_ADMIN_ONLY'
}

/** A run someone else queued (administrators reach every run). */
function notOwnRun(
  req: { user?: { id?: unknown } | null; isAdmin?: boolean },
  row: { created_by?: unknown }
): boolean {
  if (req.isAdmin) return false
  return String(row.created_by ?? '').toUpperCase() !== String(req.user?.id ?? '').toUpperCase()
}

export async function stagedImportRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  // "Run imports" (special permission): a holder previews, uploads, requeues and cancels their
  // own runs and lists them, and sees the active definitions' names. Definitions, procedures,
  // processors, rehearsals and everyone else's runs stay with administrators.
  const runImports = requireAdminOrPermission(IMPORTS_RUN)

  // ─── Procedure management ─────────────────────────────────────────────────

  /** The LIVE body from SQL Server — for taking over an externally-managed
   *  procedure, or comparing against the stored one. */
  app.get<{ Params: { id: string } }>(
    '/definitions/:id/procedure',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      if (!row.procedure || !IDENT_RE.test(String(row.procedure))) {
        return reply.code(400).send({ error: 'This definition has no procedure' })
      }
      const live = await liveBody(String(row.procedure))
      return {
        data: {
          procedure: row.procedure,
          live_body: live,
          stored_body: row.procedure_body ?? null,
          deployed_hash: row.procedure_hash ?? null,
          stored_hash: row.procedure_body
            ? createHash('sha256').update(String(row.procedure_body)).digest('hex')
            : null
        }
      }
    }
  )

  /** Deploy the stored body via CREATE OR ALTER. Explicit — the worker never
   *  deploys DDL mid-run. The body must target the definition's own procedure
   *  so a deploy can't smuggle unrelated DDL under another name. */
  app.post<{ Params: { id: string } }>(
    '/definitions/:id/deploy',
    { preHandler: requireAdmin },
    async (req, reply) => {
      // a T-SQL CREATE OR ALTER PROCEDURE body: SQL Server only
      if (!onSqlServer()) return replyNeedsSqlServer(reply)
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const body = String(row.procedure_body ?? '').trim()
      const proc = String(row.procedure ?? '')
      if (!body)
        return reply.code(400).send({ error: 'This definition has no stored procedure body' })
      if (!IDENT_RE.test(proc))
        return reply.code(400).send({ error: 'Definition has no valid procedure name' })
      if (!importBodyTargetsOwn(body, proc)) {
        return reply.code(400).send({
          error: `The body must start with CREATE OR ALTER PROCEDURE ${proc} — deploys are scoped to this definition's own procedure.`
        })
      }
      // Two definitions naming one procedure are two writers: deploying one by hand would undo
      // the other. The app-managed deploy refuses them too, until one lets go of it.
      const owner = await procedureOwner(proc)
      if (owner?.kind === 'import' && owner.conflictingKeys) {
        return reply.code(409).send({
          code: 'IMPORT_PROC_CONFLICT',
          error: `${proc} is named by import definitions ${owner.conflictingKeys.join(', ')} — a procedure has one writer. Point the others at their own procedure first.`,
          definitions: owner.conflictingKeys
        })
      }
      try {
        await deployProcedure(body, { schema: 'dbo', name: proc })
      } catch (err) {
        return reply.code(400).send({ error: `Deploy failed: ${(err as Error).message}` })
      }
      const hash = createHash('sha256').update(body).digest('hex')
      await db('nivaro_import_definitions')
        .where('id', row.id)
        .update({ procedure_hash: hash, procedure_deployed_at: new Date() })
      await logActivity({
        action: 'import-procedure-deploy',
        user: req.user?.id,
        collection: 'nivaro_import_definitions',
        item: String(row.key),
        comment: `CREATE OR ALTER ${proc}`,
        req
      })
      return { data: { deployed: true, hash } }
    }
  )

  // ─── Definition versions ──────────────────────────────────────────────────

  app.get<{ Params: { id: string } }>(
    '/definitions/:id/versions',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const versions = await db('nivaro_import_definition_versions')
        .where('definition', row.id)
        .orderBy('version', 'desc')
        .select('id', 'version', 'note', 'created_by', 'created_at')
      return { data: versions }
    }
  )

  app.post<{ Params: { id: string; versionId: string } }>(
    '/definitions/:id/versions/:versionId/restore',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const v = await db('nivaro_import_definition_versions')
        .where({ definition: row.id, id: req.params.versionId })
        .first()
      if (!v) return reply.code(404).send({ error: 'Version not found' })
      let snap: Record<string, unknown>
      try {
        snap = JSON.parse(String(v.snapshot))
      } catch {
        return reply.code(400).send({ error: 'Snapshot is unreadable' })
      }
      // Restores are reversible: capture current state first.
      await snapshotDefinition(
        String(row.key),
        `before restore of v${v.version}`,
        req.user?.id ?? null
      )
      const patch: Record<string, unknown> = {}
      for (const f of [
        'label',
        'description',
        'staging_table',
        'procedure',
        'loader',
        'sort',
        'is_active',
        'staging_columns',
        'validation',
        'procedure_body'
      ]) {
        if (f in snap) patch[f] = snap[f]
      }
      const claimed = await managedProcClaim(
        'procedure' in patch ? patch.procedure : row.procedure,
        'procedure_body' in patch ? patch.procedure_body : row.procedure_body
      )
      if (claimed) return reply.code(409).send(managedProcRefusal(claimed))
      await db('nivaro_import_definitions').where('id', row.id).update(patch)
      await logActivity({
        action: 'import-definition-restore',
        user: req.user?.id,
        collection: 'nivaro_import_definitions',
        item: String(row.key),
        comment: `restored v${v.version}`,
        req
      })
      return { data: await getImportDefinition(String(row.key)) }
    }
  )

  /** Regex-mine the LIVE procedure body for join/merge patterns and prefill a
   *  validation config for human review. An assistant, never the authority —
   *  the returned suggestion is not saved. */
  app.post<{ Params: { id: string } }>(
    '/definitions/:id/suggest-validation',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const proc = String(row.procedure ?? '')
      if (!IDENT_RE.test(proc))
        return reply.code(400).send({ error: 'Definition has no procedure to read' })
      const body = await liveBody(proc)
      if (!body)
        return reply.code(404).send({ error: `Procedure ${proc} not found in the database` })

      const stagingTable = String(row.staging_table || `staging_${row.key}`).toLowerCase()

      // Aliases assigned to the staging table (FROM/JOIN staging_x st).
      const stagingAliases = new Set<string>([stagingTable])
      for (const m of body.matchAll(/(?:from|join)\s+\[?(\w+)\]?\s+(?:as\s+)?(\w+)\b/gi)) {
        if (m[1].toLowerCase() === stagingTable) stagingAliases.add(m[2].toLowerCase())
      }

      // JOIN other ON other.col = st.col → lookup {column: st col, collection, match_field}
      const lookups: Array<{ column: string; collection: string; match_field: string }> = []
      const seen = new Set<string>()
      for (const m of body.matchAll(
        /join\s+\[?(\w+)\]?\s+(?:as\s+)?(\w+)\s+on\s+\[?(\w+)\]?\.\[?(\w+)\]?\s*=\s*\[?(\w+)\]?\.\[?(\w+)\]?/gi
      )) {
        const [, table, alias, leftA, leftC, rightA, rightC] = m
        if (table.toLowerCase() === stagingTable) continue
        let stagingCol: string | null = null
        let matchField: string | null = null
        if (
          stagingAliases.has(leftA.toLowerCase()) &&
          rightA.toLowerCase() === alias.toLowerCase()
        ) {
          stagingCol = leftC
          matchField = rightC
        } else if (
          stagingAliases.has(rightA.toLowerCase()) &&
          leftA.toLowerCase() === alias.toLowerCase()
        ) {
          stagingCol = rightC
          matchField = leftC
        }
        if (!stagingCol || !matchField) continue
        const k = `${stagingCol}|${table}|${matchField}`.toLowerCase()
        if (seen.has(k)) continue
        seen.add(k)
        if (!/^nivaro_/i.test(table)) {
          lookups.push({ column: stagingCol, collection: table, match_field: matchField })
        }
      }

      // Target table guess: the first INSERT INTO / MERGE (INTO) real table.
      // Bare UPDATE is skipped — MERGE's "WHEN MATCHED THEN UPDATE SET" makes
      // it match the keyword SET, and alias-form UPDATEs match aliases.
      const RESERVED = new Set(['set', 'statistics', 'target', 'source'])
      let target: string | null = null
      for (const m of body.matchAll(/(?:insert\s+into|merge\s+(?:into\s+)?)\s*\[?(\w+)\]?/gi)) {
        const t = m[1]
        const lower = t.toLowerCase()
        if (lower === stagingTable || stagingAliases.has(lower)) continue
        if (/^(#|@)/.test(t) || /^nivaro_/i.test(t) || RESERVED.has(lower)) continue
        target = t
        break
      }

      // Merge keys: pairs inside a MERGE ... ON (...) clause only — mining every
      // equality in the body reports plain join columns as identity, which is
      // worse than an empty suggestion the admin fills in.
      const keyCols = new Set<string>()
      // Both ON shapes appear in the real proc set: parenthesized `ON (...)` and
      // bare `ON a.x = b.x AND ...` running until the first WHEN clause.
      const onClauses = [
        ...body.matchAll(/merge[\s\S]{0,2500}?\bon\s*\(([\s\S]*?)\)/gi),
        ...body.matchAll(/merge[\s\S]{0,2500}?\bon\s+([\s\S]*?)\bwhen\b/gi)
      ]
      for (const on of onClauses) {
        for (const m of on[1].matchAll(
          /\[?(\w+)\]?\.\[?(\w+)\]?\s*=\s*\[?(\w+)\]?\.\[?(\w+)\]?/gi
        )) {
          const [, la, lc, ra, rc] = m
          if (stagingAliases.has(la.toLowerCase()) && !stagingAliases.has(ra.toLowerCase()))
            keyCols.add(lc)
          else if (stagingAliases.has(ra.toLowerCase()) && !stagingAliases.has(la.toLowerCase()))
            keyCols.add(rc)
          else if (la.toLowerCase() === 'source') keyCols.add(lc)
          else if (ra.toLowerCase() === 'source') keyCols.add(rc)
        }
      }

      return {
        data: {
          suggestion: {
            key_columns: [...keyCols].slice(0, 4),
            ...(target ? { target_table: target } : {}),
            lookups
          },
          procedure: proc,
          note: 'Regex-mined from the live procedure — review before saving; the config is the authority, not the procedure scan.'
        }
      }
    }
  )

  // ─── Definitions ──────────────────────────────────────────────────────────

  /** Processors registered by extensions on this instance. */
  app.get('/processors', { preHandler: requireAdmin }, async () => ({
    data: listImportProcessors()
  }))

  // Definitions carry procedure bodies, staging tables and column maps: admin
  // material, like every definition write. A holder of "Run imports" gets the active ones'
  // names only (what the upload picker shows).
  app.get('/definitions', { preHandler: runImports }, async (req) => {
    if (!req.isAdmin) {
      const rows = (await listImportDefinitions(true)).filter((d) => !adminOnlyDefinition(req, d))
      return {
        data: rows.map((d) => ({
          id: d.id,
          key: d.key,
          label: d.label,
          description: (d as { description?: string | null }).description ?? null,
          is_active: d.is_active
        }))
      }
    }
    const all = (req.query as { all?: string })?.all === 'true'
    return { data: await listImportDefinitions(!all) }
  })

  app.post('/definitions', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body as {
      key?: string
      label?: string
      description?: string
      staging_table?: string
      procedure?: string
      loader?: 'bulk' | 'insert'
      sort?: number
      post_run_flows?: unknown
      receipt?: unknown
      procedure_body?: string | null
    }
    const key = String(b.key ?? '').trim()
    if (!key) return reply.code(400).send({ error: 'key is required' })
    if (await getImportDefinition(key)) {
      return reply.code(409).send({ error: `An import named "${key}" already exists` })
    }
    const claimed = await managedProcClaim(b.procedure, b.procedure_body)
    if (claimed) return reply.code(409).send(managedProcRefusal(claimed))
    await db('nivaro_import_definitions').insert({
      key,
      label: b.label ?? null,
      description: b.description ?? null,
      staging_table: b.staging_table ?? null,
      procedure: b.procedure ?? null,
      loader: b.loader ?? null,
      sort: Number(b.sort ?? 0),
      is_active: true,
      post_run_flows:
        b.post_run_flows === undefined ? null : JSON.stringify(parsePostRunFlows(b.post_run_flows)),
      receipt:
        b.receipt === undefined
          ? null
          : (() => {
              const rc = parseReceipt(b.receipt)
              return rc ? JSON.stringify(rc) : null
            })()
    })
    await snapshotDefinition(key, 'created', req.user?.id ?? null)
    await logActivity({
      action: 'import-definition-create',
      user: req.user?.id,
      collection: 'nivaro_import_definitions',
      item: key,
      req
    })
    return reply.code(201).send({ data: await getImportDefinition(key) })
  })

  // Download sample (Import Console): a CSV with the headers this import reads and a few rows
  // showing how to fill them in (services/import-sample.ts).
  app.get<{ Params: { id: string } }>(
    '/definitions/:id/sample',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const sample = await buildImportSample(row)
      if (sample.columns.length === 0)
        return reply.code(422).send({
          error: 'This import declares no columns and has no staging table to read them from.',
          code: 'NO_SAMPLE_COLUMNS'
        })
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${sample.filename}"`)
        .header('x-sample-source', sample.source)
        .send(sample.csv)
    }
  )

  app.patch<{ Params: { id: string } }>(
    '/definitions/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const b = req.body as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      for (const f of ['label', 'description', 'staging_table', 'procedure', 'loader', 'sort']) {
        if (b[f] !== undefined) patch[f] = b[f]
      }
      if (
        patch.loader !== undefined &&
        patch.loader !== null &&
        !['bulk', 'bulk_only', 'insert'].includes(String(patch.loader))
      ) {
        return reply.code(400).send({ error: 'loader must be insert, bulk or bulk_only' })
      }
      // #802 lock group, #719 rollup collections, #846 staging purge window.
      if (b.lock_group !== undefined) {
        const g = b.lock_group == null ? '' : String(b.lock_group).trim()
        if (g.length > 120) return reply.code(400).send({ error: 'lock_group is too long' })
        patch.lock_group = g || null
      }
      if (b.recalc_rollups !== undefined) {
        const cols = parseRecalcRollups(b.recalc_rollups)
        if (cols.length > 0) {
          const known = new Set(
            (
              (await db('nivaro_collections')
                .whereIn('collection', cols)
                .pluck('collection')) as string[]
            ).map((c) => c.toLowerCase())
          )
          const missing = cols.filter((c) => !known.has(c.toLowerCase()))
          if (missing.length > 0) {
            return reply.code(400).send({ error: `Unknown collection(s): ${missing.join(', ')}` })
          }
        }
        patch.recalc_rollups = cols.length > 0 ? JSON.stringify(cols) : null
      }
      if (b.staging_purge_days !== undefined) {
        if (b.staging_purge_days === null || b.staging_purge_days === '') {
          patch.staging_purge_days = null
        } else {
          const n = Number(b.staging_purge_days)
          if (!Number.isInteger(n) || n < 0 || n > 3650) {
            return reply.code(400).send({
              error: 'staging_purge_days must be a whole number of days (blank or 0 = keep)'
            })
          }
          patch.staging_purge_days = n
        }
      }
      // Config fields arrive as objects or JSON strings; both normalize to a
      // stored JSON string (or null to clear). Bad JSON is a 400, not a save.
      for (const f of ['staging_columns', 'validation'] as const) {
        if (b[f] === undefined) continue
        if (b[f] === null || b[f] === '') {
          patch[f] = null
          continue
        }
        const parsed =
          f === 'staging_columns' ? parseStagingColumns(b[f]) : parseValidationConfig(b[f])
        if (!parsed) return reply.code(400).send({ error: `${f} is not valid` })
        patch[f] = JSON.stringify(parsed)
      }
      // Post-run flows: array (or JSON string) of flow ids; unknown/malformed
      // ids are dropped, an empty list clears the column.
      if (b.post_run_flows !== undefined) {
        const ids = parsePostRunFlows(b.post_run_flows)
        if (ids.length > 0) {
          const known = (await db('nivaro_flows').whereIn('id', ids).pluck('id')) as string[]
          const knownSet = new Set(known.map((k) => String(k).toUpperCase()))
          const missing = ids.filter((id) => !knownSet.has(id))
          if (missing.length > 0) {
            return reply.code(400).send({ error: `Unknown flow id(s): ${missing.join(', ')}` })
          }
        }
        patch.post_run_flows = ids.length > 0 ? JSON.stringify(ids) : null
      }
      if (b.procedure_body !== undefined) {
        patch.procedure_body =
          b.procedure_body === null || b.procedure_body === '' ? null : String(b.procedure_body)
      }
      // Post-run receipt (#25): { enabled } — OFF unless enabled.
      if (b.receipt !== undefined) {
        const rc = parseReceipt(b.receipt)
        patch.receipt = rc ? JSON.stringify(rc) : null
      }
      // Processor mode: null/'proc' = staging table + stored procedure,
      // 'service' = items-service writes (requires a valid service_config —
      // either already stored or arriving in the same PATCH).
      if (b.processor !== undefined) {
        const v =
          b.processor === null || b.processor === '' || b.processor === 'proc'
            ? null
            : String(b.processor)
        if (v !== null && v !== 'service') {
          // '<extension>:<name>' must be registered on THIS instance — a typo
          // would otherwise fall back to the procedure on every run.
          if (!isProcessorKey(v) || !getImportProcessor(v)) {
            const known = listImportProcessors().map((p) => p.key)
            return reply.code(400).send({
              error: `Unknown processor "${v}"${known.length ? ` — registered: ${known.join(', ')}` : ''}`
            })
          }
        }
        patch.processor = v
      }
      if (b.service_config !== undefined) {
        if (b.service_config === null || b.service_config === '') {
          patch.service_config = null
        } else {
          const parsed = parseServiceConfig(b.service_config)
          if (!parsed) return reply.code(400).send({ error: 'service_config is not valid' })
          patch.service_config = JSON.stringify(parsed)
        }
      }
      const effProcessor = patch.processor !== undefined ? patch.processor : row.processor
      const effServiceConfig =
        patch.service_config !== undefined ? patch.service_config : row.service_config
      if (effProcessor === 'service' && !parseServiceConfig(effServiceConfig)) {
        return reply.code(400).send({
          error:
            'Processor "service" requires a valid service_config (collection, match_by, columns)'
        })
      }
      if (b.is_active !== undefined) patch.is_active = !!b.is_active
      if (patch.procedure_body !== undefined || patch.procedure !== undefined) {
        const claimed = await managedProcClaim(
          patch.procedure !== undefined ? patch.procedure : row.procedure,
          patch.procedure_body !== undefined ? patch.procedure_body : row.procedure_body
        )
        if (claimed) return reply.code(409).send(managedProcRefusal(claimed))
      }
      if (Object.keys(patch).length > 0) {
        await snapshotDefinition(String(row.key), 'before update', req.user?.id ?? null)
        await db('nivaro_import_definitions').where('id', row.id).update(patch)
      }
      await logActivity({
        action: 'import-definition-update',
        user: req.user?.id,
        collection: 'nivaro_import_definitions',
        item: String(row.key),
        req
      })
      return { data: await getImportDefinition(String(row.key)) }
    }
  )

  // #650 — per-definition health: error rate, row trend and the observed
  // cadence over a window. Staleness (expected cadence) comes from the
  // import-stale signal, which the client reads beside this.
  app.get('/definition-health', { preHandler: requireAdmin }, async (req) => {
    const days = Math.max(
      1,
      Math.min(Number((req.query as { days?: string }).days ?? 30) || 30, 365)
    )
    const since = new Date(Date.now() - days * 86_400_000)
    const rows = (await db('nivaro_import_queue')
      .where('created_at', '>=', since)
      .orderBy('id', 'asc')
      .limit(20_000)
      .select(
        'id',
        'import_key',
        'status',
        'row_count',
        'duration',
        'finished_at',
        'created_at'
      )) as Array<Record<string, unknown>>
    const byKey = new Map<string, Array<Record<string, unknown>>>()
    for (const r of rows) {
      const k = String(r.import_key ?? '')
      const list = byKey.get(k) ?? []
      list.push(r)
      byKey.set(k, list)
    }
    const median = (xs: number[]) => {
      if (xs.length === 0) return null
      const s = [...xs].sort((a, b) => a - b)
      const m = Math.floor(s.length / 2)
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
    }
    const data = [...byKey.entries()].map(([key, list]) => {
      const finished = list.filter((r) => r.status === 'completed' || r.status === 'error')
      const errors = list.filter((r) => r.status === 'error').length
      const done = list
        .filter((r) => r.status === 'completed' && r.finished_at)
        .map((r) => new Date(r.finished_at as string).getTime())
      const gaps: number[] = []
      for (let i = 1; i < done.length; i++) gaps.push((done[i] - done[i - 1]) / 3_600_000)
      return {
        key,
        runs: list.length,
        finished: finished.length,
        errors,
        error_rate: finished.length ? errors / finished.length : null,
        observed_gap_hours: median(gaps),
        recent: list.slice(-12).map((r) => ({
          id: Number(r.id),
          status: String(r.status),
          row_count: r.row_count == null ? null : Number(r.row_count),
          duration: r.duration == null ? null : Number(r.duration),
          at: (r.finished_at ?? r.created_at) as string
        }))
      }
    })
    return { data, days }
  })

  // #846 — staging tables: size, last run, when each empties.
  app.get('/staging-tables', { preHandler: requireAdmin }, async () => ({
    data: await describeStagingTables()
  }))

  app.post<{ Params: { id: string } }>(
    '/definitions/:id/purge-staging',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_definitions').where('id', req.params.id).first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const table = String(row.staging_table || `staging_${row.key}`)
      const info = (await describeStagingTables()).find(
        (t) => t.table.toLowerCase() === table.toLowerCase()
      )
      if (!info?.exists) return reply.code(404).send({ error: `${table} does not exist` })
      if (info.busy) {
        return reply
          .code(409)
          .send({ error: `A run of ${table} is queued or running — empty it once that finishes.` })
      }
      await purgeStagingTable(info, req.user?.id ?? null, 'emptied by hand')
      return { data: { table, rows: info.rows, size_kb: info.size_kb } }
    }
  )

  // ─── Queue ────────────────────────────────────────────────────────────────

  /** A run row carries what an operator needs to read it without a second
   *  lookup: the file's original name, who queued it, and the definition's
   *  target table + procedure — i.e. what this run actually ran. */
  const RUN_COLUMNS = [
    'q.id',
    'q.definition',
    'q.import_key',
    'q.status',
    'q.sort',
    'q.file',
    'q.row_count',
    'q.duration',
    'q.logs',
    'q.started_at',
    'q.finished_at',
    'q.created_by',
    'q.created_at',
    'q.updated_at',
    'q.legacy_id',
    'q.ran_via',
    'q.reverted_at',
    'd.label as definition_label',
    'd.staging_table',
    'd.procedure',
    'd.processor',
    'd.loader',
    'd.is_active as definition_active',
    'f.filename_download as file_name',
    'f.filesize as file_size',
    'u.first_name as created_by_first_name',
    'u.last_name as created_by_last_name',
    'u.email as created_by_email'
  ]

  function runQuery() {
    return (
      db('nivaro_import_queue as q')
        // Join on the denormalised key, never the definition FK: rows carried
        // over from the legacy queue hold ids from the OLD definitions table's
        // id space, so the id join labelled runs with the wrong import.
        .leftJoin('nivaro_import_definitions as d', 'd.key', 'q.import_key')
        .leftJoin('nivaro_files as f', 'f.id', 'q.file')
        .leftJoin('nivaro_users as u', 'u.id', 'q.created_by')
    )
  }

  /** LIKE wildcards in a user's search string are literal characters, not
   *  operators — an unescaped `%` would silently match everything. */
  function likeTerm(raw: string): string {
    return `%${raw.replace(/[[\]%_]/g, (c) => `[${c}]`)}%`
  }

  function applyRunFilters(
    qb: Knex.QueryBuilder,
    q: { status?: string; key?: string; search?: string; days?: string }
  ) {
    // Same window the stats use, so the counts above a table always describe
    // the rows inside it. `days=0` (or absent) means all time.
    const days = Math.max(0, Math.min(Number(q.days ?? 0) || 0, 3650))
    if (days > 0) qb.where('q.created_at', '>=', new Date(Date.now() - days * 86_400_000))
    if (q.status) qb.whereIn('q.status', q.status.split(',').filter(Boolean))
    if (q.key) qb.where('q.import_key', q.key)
    const search = q.search?.trim()
    if (search) {
      const term = likeTerm(search)
      const knex = db as unknown as Knex
      if (onSqlServer(knex))
        qb.where((w) => {
          w.where('q.import_key', 'like', term)
            .orWhere('d.label', 'like', term)
            .orWhere('f.filename_download', 'like', term)
            .orWhereRaw('CAST(q.id AS NVARCHAR(20)) LIKE ?', [term])
        })
      else {
        // case-insensitive like SQL Server's collation (ILIKE on Postgres); `[x]` is no
        // wildcard class here, so the search's own % _ \ are backslash-escaped instead
        const t = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
        const op = `${likeCi(knex)} ? ${likeEscape(knex)}`
        qb.where((w) => {
          w.whereRaw(`q.import_key ${op}`, [t])
            .orWhereRaw(`d.label ${op}`, [t])
            .orWhereRaw(`f.filename_download ${op}`, [t])
            .orWhereRaw(`${castText(knex, 'q.id', 20)} ${op}`, [t])
        })
      }
    }
  }

  // The run list (every uploader, file and error log) is admin-only; a holder of "Run imports"
  // lists their own runs; anyone else reaches only their own runs, by id (/:id, /:id/items,
  // /queue).
  app.get('/', { preHandler: runImports }, async (req) => {
    const q = req.query as {
      limit?: string
      page?: string
      status?: string
      key?: string
      search?: string
      days?: string
    }
    const limit = Math.min(Number(q.limit ?? 50) || 50, 200)
    const page = Math.max(1, Number(q.page ?? 1) || 1)

    const rows = await runQuery()
      .select(RUN_COLUMNS)
      .modify((qb) => applyRunFilters(qb, q))
      .modify(ownRuns(req))
      .orderBy('q.id', 'desc')
      .offset((page - 1) * limit)
      .limit(limit)

    const counted = await runQuery()
      .modify((qb) => applyRunFilters(qb, q))
      .modify(ownRuns(req))
      .count({ c: 'q.id' })
      .first()

    return { data: rows, total: Number(counted?.c ?? 0), page, limit }
  })

  /**
   * Aggregates over the whole history, not the page the table happens to be
   * showing — a success rate computed from 50 visible rows is a different
   * number than the one an operator is actually asking for.
   *
   * `days=0` means all time. Medians are computed in JS rather than
   * PERCENTILE_CONT so this stays dialect-neutral; the input is one integer
   * column over a bounded window.
   */
  /**
   * Where the queued runs stand (#1753): position among the runs ahead in the same lock
   * group and a time estimate from each definition's recent run times. Admins see every
   * run; anyone else only the runs they queued.
   */
  // #1826 — procedure-mode runs writing this collection (running, or ended in the last few
  // minutes) for the banner on its list and record pages. Readers of the collection only.
  app.get('/collection-runs', async (req) => {
    const collection = String((req.query as { collection?: string }).collection ?? '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(collection)) return { data: [] }
    const { can } = await import('../services/permissions.js')
    if (!req.user || !(await can(req.user as User, 'read', collection))) return { data: [] }
    const { listCollectionImportRuns } = await import('../services/import-collection-runs.js')
    return { data: await listCollectionImportRuns(collection) }
  })

  app.get('/queue', async (req) => {
    const { currentStanding } = await import('../services/staged-import-worker.js')
    const { entries, standing } = await currentStanding()
    const me = String(req.user?.id ?? '').toUpperCase()
    const mine = (e: { created_by?: string | null }) =>
      req.isAdmin || String(e.created_by ?? '').toUpperCase() === me
    return {
      data: entries
        .filter((e) => e.status === 'queued' && mine(e))
        .map((e) => ({ id: e.id, import_key: e.import_key, ...standing.get(e.id) }))
    }
  })

  app.get('/stats', { preHandler: requireAdmin }, async (req) => {
    const days = Math.max(
      0,
      Math.min(Number((req.query as { days?: string }).days ?? 30) || 0, 3650)
    )
    const since = days > 0 ? new Date(Date.now() - days * 86_400_000) : null
    const inWindow = (qb: Knex.QueryBuilder) => {
      if (since) qb.where('created_at', '>=', since)
    }

    const [byStatus, totals, durations, running, startOfToday, allTime, byKey] = await Promise.all([
      db('nivaro_import_queue')
        .modify(inWindow)
        .select('status')
        .count({ c: '*' })
        .groupBy('status'),
      db('nivaro_import_queue').modify(inWindow).sum({ rows: 'row_count' }).first(),
      db('nivaro_import_queue')
        .modify(inWindow)
        .whereNotNull('duration')
        .where('status', 'completed')
        .pluck('duration'),
      // Live queue depth is never windowed — a run queued weeks ago and still
      // waiting is exactly the thing an operator needs to see.
      db('nivaro_import_queue')
        .whereIn('status', ['queued', 'running'])
        .orderBy('status')
        .orderBy('sort')
        .orderBy('id')
        .select('id', 'import_key', 'status', 'started_at', 'created_at', 'row_count'),
      (() => {
        const d = new Date()
        d.setHours(0, 0, 0, 0)
        return db('nivaro_import_queue').where('created_at', '>=', d).count({ c: '*' }).first()
      })(),
      // Unwindowed, so the console can tell "nothing has ever run here" (teach
      // the feature) apart from "nothing ran in the last 30 days" (widen it).
      db('nivaro_import_queue').count({ c: '*' }).first(),
      // Also unwindowed: how often each import has ever run is a property of
      // the definition, not of whatever window the runs table is showing.
      db('nivaro_import_queue').select('import_key').count({ c: '*' }).groupBy('import_key')
    ])

    const counts: Record<string, number> = {}
    for (const r of byStatus as Array<{ status: string; c: number }>) {
      counts[r.status] = Number(r.c)
    }
    const sorted = (durations as number[]).slice().sort((a, b) => a - b)
    const median = sorted.length
      ? sorted.length % 2
        ? sorted[(sorted.length - 1) / 2]
        : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
      : null

    const finished = (counts.completed ?? 0) + (counts.error ?? 0)
    return {
      data: {
        window_days: days,
        by_status: counts,
        total: Object.values(counts).reduce((a, b) => a + b, 0),
        all_time_total: Number(allTime?.c ?? 0),
        by_key: Object.fromEntries(
          (byKey as Array<{ import_key: string; c: number }>).map((r) => [
            r.import_key,
            Number(r.c)
          ])
        ),
        rows_imported: Number(totals?.rows ?? 0),
        median_duration: median,
        success_rate: finished > 0 ? (counts.completed ?? 0) / finished : null,
        runs_today: Number(startOfToday?.c ?? 0),
        active: running
      }
    }
  })

  app.get<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const row = await runQuery()
      .select([...RUN_COLUMNS, 'q.report'])
      .where('q.id', req.params.id)
      .modify(ownRuns(req))
      .first()
    if (!row) return reply.code(404).send({ error: 'Not found' })
    return { data: { ...row, report: parseRunReport(row.report) } }
  })

  // ─── What a run did ───────────────────────────────────────────────────────

  /** Collections of this run's items the caller may read. Admins: all. */
  async function readableCollections(
    runId: number,
    req: { user?: unknown; isAdmin?: boolean }
  ): Promise<{ all: boolean; names: string[] }> {
    if (req.isAdmin) return { all: true, names: [] }
    const { can } = await import('../services/permissions.js')
    const rows = (await db('nivaro_import_run_items')
      .where('run', runId)
      .whereNotNull('collection')
      .distinct('collection')) as Array<{ collection: string }>
    const names: string[] = []
    for (const r of rows) {
      if (await can(req.user as never, 'read', String(r.collection)))
        names.push(String(r.collection))
    }
    return { all: false, names }
  }

  const ITEM_KINDS = new Set(['created', 'updated', 'skipped', 'failed'])

  function itemsQuery(
    runId: number,
    q: { kind?: string; collection?: string; search?: string; reverted?: string },
    access: { all: boolean; names: string[] }
  ) {
    const kinds = String(q.kind ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter((k) => ITEM_KINDS.has(k))
    return db('nivaro_import_run_items')
      .where('run', runId)
      .modify((qb) => {
        if (kinds.length) qb.whereIn('kind', kinds)
        if (q.collection) qb.where('collection', q.collection)
        if (q.reverted === '1') qb.whereNotNull('reverted_at')
        // Rows the run left out quote the file; only records the caller may
        // read are shown to anyone but an admin.
        if (!access.all) qb.whereIn('collection', access.names.length ? access.names : ['__none__'])
        const term = String(q.search ?? '').trim()
        if (term) {
          const like = `%${term.replace(/[\\%_[]/g, (m) => `\\${m}`)}%`
          const knex = db as unknown as Knex
          if (onSqlServer(knex))
            qb.where((b) =>
              b
                .whereRaw("label LIKE ? ESCAPE '\\'", [like])
                .orWhereRaw("item_id LIKE ? ESCAPE '\\'", [like])
                .orWhereRaw("message LIKE ? ESCAPE '\\'", [like])
                .orWhereRaw("changes LIKE ? ESCAPE '\\'", [like])
            )
          else {
            const op = `${likeCi(knex)} ? ${likeEscape(knex)}`
            qb.where((b) =>
              b
                .whereRaw(`label ${op}`, [like])
                .orWhereRaw(`item_id ${op}`, [like])
                .orWhereRaw(`message ${op}`, [like])
                .orWhereRaw(`changes ${op}`, [like])
            )
          }
        }
      })
  }

  type StoredItem = {
    id: number
    kind: string
    collection: string | null
    item_id: string | null
    label: string | null
    file_row: number | null
    message: string | null
    changes: string | null
    reverted_at: Date | null
    revert_note: string | null
  }

  /** Field names become labels and relation ids become the names people use.
   *  Anyone but an admin sees records they can read now, the fields their
   *  policy allows, and labels read as themselves. */
  async function presentItems(
    rows: StoredItem[],
    req: { user?: unknown; isAdmin?: boolean } = { isAdmin: true }
  ) {
    const { labelledChanges } = await import('../services/mail-types.js')
    const cache = new Map()
    const want = new Map<string, Set<string>>()
    for (const r of rows) {
      if (!r.collection || !r.item_id) continue
      want.set(r.collection, (want.get(r.collection) ?? new Set<string>()).add(String(r.item_id)))
    }
    const fieldsOf = new Map<string, string[] | null>()
    if (!req.isAdmin) {
      const { visibleRecordIds } = await import('../services/sla-visibility.js')
      const { getAllowedFields } = await import('../services/permissions.js')
      const user = req.user as User
      const seen = new Map<string, Set<string>>()
      for (const [collection, ids] of want) {
        seen.set(collection, await visibleRecordIds(user, collection, [...ids]))
        fieldsOf.set(
          collection,
          await getAllowedFields(user, 'read', collection).catch(() => [] as string[])
        )
      }
      // Rows about a record the caller cannot see (or no record: a file row
      // the run left out) say nothing beyond that they exist.
      rows = rows.map((r) =>
        r.collection && r.item_id && seen.get(r.collection)?.has(String(r.item_id))
          ? r
          : { ...r, item_id: null, label: null, message: null, changes: null }
      )
      for (const [collection, ids] of want) {
        const ok = seen.get(collection) ?? new Set<string>()
        for (const id of [...ids]) if (!ok.has(id)) ids.delete(id)
      }
    }
    const unnamed = new Map<string, Set<string>>()
    for (const r of rows) {
      if (!r.collection || !r.item_id || (r.label ?? '').trim()) continue
      unnamed.set(
        r.collection,
        (unnamed.get(r.collection) ?? new Set<string>()).add(String(r.item_id))
      )
    }
    const names: Record<string, string> = !unnamed.size
      ? {}
      : req.isAdmin
        ? await (await import('../services/queues.js'))
            .getLabels(unnamed)
            .catch(() => ({}) as Record<string, string>)
        : await (await import('../services/ai-link-labels.js'))
            .linkLabelsAsUser(req.user as User, unnamed)
            .catch(() => ({}) as Record<string, string>)
    return Promise.all(
      rows.map(async (r) => {
        let raw: Array<{ field: string; from?: unknown; to: unknown }> = []
        try {
          raw = r.changes ? JSON.parse(r.changes) : []
        } catch {
          raw = []
        }
        const allowed = r.collection ? fieldsOf.get(r.collection) : undefined
        if (allowed !== undefined && allowed !== null)
          raw = raw.filter((c) => allowed.includes(c.field))
        const delta: Record<string, unknown> = {}
        const previous: Record<string, unknown> = {}
        for (const c of raw) {
          delta[c.field] = c.to
          if (c.from !== undefined) previous[c.field] = c.from
        }
        const labelled = r.collection
          ? await labelledChanges(r.collection, delta, previous, 60, cache).catch(() => [])
          : []
        const byField = new Map(labelled.map((l) => [l.field, l]))
        return {
          id: Number(r.id),
          kind: r.kind,
          collection: r.collection,
          item_id: r.item_id,
          label:
            (r.label ?? '').trim() ||
            (r.collection && r.item_id ? names[`${r.collection}:${r.item_id}`] : '') ||
            (r.item_id ? `#${r.item_id}` : 'File row'),
          row: r.file_row,
          message: r.message,
          reverted_at: r.reverted_at,
          revert_note: r.revert_note,
          changes: raw.map((c) => {
            const l = byField.get(c.field)
            return {
              field: c.field,
              label: l?.label ?? c.field,
              from: c.from === undefined ? null : (l?.old ?? String(c.from ?? '')),
              to: l?.new ?? String(c.to ?? ''),
              from_known: c.from !== undefined
            }
          })
        }
      })
    )
  }

  app.get<{ Params: { id: string } }>('/:id/items', async (req, reply) => {
    if (!(await hasRunReports())) return { data: [], total: 0, page: 1, limit: 50, facets: {} }
    const runId = Number(req.params.id)
    if (!Number.isInteger(runId)) return reply.code(400).send({ error: 'Bad run id' })
    const q = req.query as {
      kind?: string
      collection?: string
      search?: string
      reverted?: string
      page?: string
      limit?: string
    }
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200)
    const page = Math.max(1, Number(q.page ?? 1) || 1)
    if (!req.isAdmin) {
      const own = await db('nivaro_import_queue')
        .where({ id: runId })
        .modify(ownRuns(req, 'created_by'))
        .first('id')
      if (!own) return reply.code(404).send({ error: 'Not found' })
    }
    const access = await readableCollections(runId, req)

    const [rows, counted, facets] = await Promise.all([
      itemsQuery(runId, q, access)
        .orderBy('id', 'asc')
        .offset((page - 1) * limit)
        .limit(limit)
        .select(
          'id',
          'kind',
          'collection',
          'item_id',
          'label',
          'file_row',
          'message',
          'changes',
          'reverted_at',
          'revert_note'
        ) as Promise<StoredItem[]>,
      itemsQuery(runId, q, access).count({ c: '*' }).first(),
      // Facets ignore the kind / collection filter, so choosing one never
      // hides the alternatives.
      itemsQuery(runId, { search: q.search }, access)
        .select('kind', 'collection')
        .count({ c: '*' })
        .groupBy('kind', 'collection') as Promise<
        Array<{ kind: string; collection: string | null; c: number }>
      >
    ])
    const byKind: Record<string, number> = {}
    const byCollection: Record<string, number> = {}
    for (const f of facets) {
      byKind[f.kind] = (byKind[f.kind] ?? 0) + Number(f.c)
      if (f.collection) byCollection[f.collection] = (byCollection[f.collection] ?? 0) + Number(f.c)
    }
    return {
      data: await presentItems(rows, req),
      total: Number(counted?.c ?? 0),
      page,
      limit,
      facets: { kind: byKind, collection: byCollection }
    }
  })

  const csvCell = (v: unknown) => {
    const s = v == null ? '' : String(v)
    // A cell that starts like a formula is text, not a formula.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }

  /** The run's items as a sheet: one line per changed field. */
  app.get<{ Params: { id: string } }>(
    '/:id/items.csv',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const runId = Number(req.params.id)
      if (!Number.isInteger(runId)) return reply.code(400).send({ error: 'Bad run id' })
      const q = req.query as { kind?: string; collection?: string; search?: string }
      const rows = (await itemsQuery(runId, q, { all: true, names: [] })
        .orderBy('id', 'asc')
        .limit(50_000)
        .select(
          'id',
          'kind',
          'collection',
          'item_id',
          'label',
          'file_row',
          'message',
          'changes',
          'reverted_at',
          'revert_note'
        )) as StoredItem[]
      const out: string[] = [
        [
          'what happened',
          'record',
          'collection',
          'record id',
          'file row',
          'field',
          'before',
          'after',
          'note'
        ]
          .map(csvCell)
          .join(',')
      ]
      for (let i = 0; i < rows.length; i += 500) {
        for (const it of await presentItems(rows.slice(i, i + 500))) {
          const head = [it.kind, it.label, it.collection, it.item_id, it.row]
          if (it.changes.length === 0) {
            out.push(
              [...head, '', '', '', it.message ?? it.revert_note ?? ''].map(csvCell).join(',')
            )
            continue
          }
          for (const c of it.changes) {
            out.push(
              [
                ...head,
                c.label,
                c.from_known ? c.from : '(not kept)',
                c.to,
                it.message ?? it.revert_note ?? ''
              ]
                .map(csvCell)
                .join(',')
            )
          }
        }
      }
      await logActivity({
        action: 'import-run-export',
        user: req.user?.id,
        collection: 'nivaro_import_queue',
        item: String(runId),
        comment: `${rows.length} item(s)${q.kind ? ` · ${q.kind}` : ''}`,
        req
      })
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="import-run-${runId}${q.kind ? `-${q.kind}` : ''}.csv"`
        )
        .send(`\uFEFF${out.join('\r\n')}`)
    }
  )

  /** Reference values in the file that matched nothing, as a sheet. */
  app.get<{ Params: { id: string } }>(
    '/:id/unmatched.csv',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = await db('nivaro_import_queue')
        .where('id', req.params.id)
        .select('report')
        .first()
      const report = parseRunReport(row?.report)
      if (!report) return reply.code(404).send({ error: 'This run kept no report' })
      const out = [['column', 'value in the file', 'what the import did'].map(csvCell).join(',')]
      for (const u of report.unmatched) {
        for (const v of u.values) out.push([u.label, v, u.effect].map(csvCell).join(','))
      }
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="import-run-${req.params.id}-unmatched.csv"`
        )
        .send(`\uFEFF${out.join('\r\n')}`)
    }
  )

  /** Read the run's items back from the changes it recorded. */
  app.post<{ Params: { id: string } }>(
    '/:id/report/rebuild',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const runId = Number(req.params.id)
      const row = await db('nivaro_import_queue').where('id', runId).select('id', 'report').first()
      if (!row) return reply.code(404).send({ error: 'Not found' })
      if (parseRunReport(row.report)?.phases?.length) {
        return reply.code(409).send({ error: 'This run already has its own report' })
      }
      const out = await rebuildRunReport(runId)
      if (!out)
        return reply.code(409).send({ error: 'Run reports are not available on this database yet' })
      if (out.items === 0) {
        return reply.code(404).send({
          error:
            'This run left no recorded changes. A run of a stored procedure writes outside the items service, so there is nothing to read back.'
        })
      }
      return { data: out }
    }
  )

  // ─── Reverting ────────────────────────────────────────────────────────────

  const revertSummary = (plan: Awaited<ReturnType<typeof planRevert>>) => ({
    run: plan.run,
    total: plan.total,
    remove: plan.remove,
    restore: plan.restore,
    partly: plan.partly,
    left_alone: plan.left_alone,
    already_reverted: plan.already_reverted,
    not_applicable: plan.not_applicable,
    // what stays, and why — the part worth reading before confirming
    left: plan.items
      .filter((i) => ['changed-since', 'gone', 'nothing-recorded', 'partly'].includes(i.verdict))
      .slice(0, 50)
      .map((i) => ({
        id: i.id,
        label: i.label,
        collection: i.collection,
        item_id: i.item_id,
        note: i.note
      }))
  })

  /** What a revert would do. Writes nothing. */
  app.post<{ Params: { id: string } }>(
    '/:id/revert/preview',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const runId = Number(req.params.id)
      if (!Number.isInteger(runId)) return reply.code(400).send({ error: 'Bad run id' })
      if (!(await hasRunReports()))
        return reply.code(409).send({ error: 'Run reports are not available on this database yet' })
      const ids = Array.isArray((req.body as { item_ids?: unknown })?.item_ids)
        ? ((req.body as { item_ids: unknown[] }).item_ids
            .map(Number)
            .filter(Number.isInteger) as number[])
        : undefined
      return { data: revertSummary(await planRevert(runId, ids)) }
    }
  )

  app.post<{ Params: { id: string } }>(
    '/:id/revert',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const runId = Number(req.params.id)
      if (!Number.isInteger(runId)) return reply.code(400).send({ error: 'Bad run id' })
      if (!(await hasRunReports()))
        return reply.code(409).send({ error: 'Run reports are not available on this database yet' })
      const run = await runQuery().select(RUN_COLUMNS).where('q.id', runId).first()
      if (!run) return reply.code(404).send({ error: 'Not found' })
      if (run.status === 'running' || run.status === 'queued') {
        return reply.code(409).send({ error: 'That import has not finished' })
      }
      const ids = Array.isArray((req.body as { item_ids?: unknown })?.item_ids)
        ? ((req.body as { item_ids: unknown[] }).item_ids
            .map(Number)
            .filter(Number.isInteger) as number[])
        : undefined
      const plan = await planRevert(runId, ids)
      const work = plan.remove + plan.restore + plan.partly
      if (work === 0) {
        return reply.code(409).send({
          error:
            'Nothing can be reverted: every record was already reverted, changed again since the import, or kept no earlier values.',
          data: revertSummary(plan)
        })
      }
      const user = req.user!
      const label = String(run.definition_label || run.import_key)
      await logActivity({
        action: 'import-revert',
        user: user.id,
        collection: 'nivaro_import_queue',
        item: String(runId),
        comment: `${ids ? `${ids.length} selected record(s)` : 'whole run'}: ${plan.remove} to remove, ${plan.restore + plan.partly} to restore, ${plan.left_alone} left alone`,
        req
      })
      const finish = async (o: Awaited<ReturnType<typeof executeRevert>>) => {
        await db('nivaro_import_queue')
          .where('id', runId)
          .update({ reverted_at: new Date(), reverted_by: user.id, updated_at: new Date() })
        return `${o.removed} removed, ${o.restored} restored, ${o.left_alone} left alone${o.failed ? `, ${o.failed} failed` : ''}`
      }
      // A handful lands inside the request; a whole run is a background job.
      if (work <= 25) {
        const outcome = await executeRevert(plan, { user, label })
        await finish(outcome)
        return { data: { done: true, ...outcome } }
      }
      const { startJobRun } = await import('../services/job-runs.js')
      const { isCancelled, clearCancel } = await import('../services/job-cancel.js')
      const job = await startJobRun('bulk', `import-revert:${runId}`, {
        label: `Revert ${label} import #${runId}`,
        triggeredBy: user.id
      })
      void (async () => {
        try {
          const outcome = await executeRevert(plan, {
            user,
            label,
            onProgress: (done, total) => job.progress({ done, total }),
            cancelled: () => job.id != null && isCancelled(job.id)
          })
          if (job.id != null) clearCancel(job.id)
          const summary = await finish(outcome)
          if (outcome.failed > 0 && outcome.removed + outcome.restored === 0)
            await job.fail(summary)
          else await job.complete(summary)
        } catch (err) {
          await job.fail(err)
        }
      })()
      return reply.code(202).send({ data: { done: false, job_run_id: job.id, queued: work } })
    }
  )

  /**
   * Parse a file the way the worker will, without queueing anything.
   *
   * Uses the same `parseImportFileAsync` (so the row cleaning and the derive-columns-
   * from-all-rows behaviour are the ones that will actually apply) and diffs the
   * result against the staging table's current shape. A file with the wrong
   * columns otherwise only surfaces minutes later, inside the procedure.
   */
  // #717 — rehearse a procedure-mode import: load + EXEC inside one
  // transaction, count the tables it writes, roll back. Explicit admin action
  // (it holds locks for as long as the procedure runs).
  app.post('/rehearse', { preHandler: requireAdmin }, async (req, reply) => {
    // load + EXEC + roll back on one SQL Server connection (staged-import-rehearsal.ts)
    if (!onSqlServer()) return replyNeedsSqlServer(reply)
    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'A file upload is required' })
    const fields = multipart.fields as Record<string, { value?: unknown }> | undefined
    const key = String(fields?.import_key?.value ?? '').trim()
    const definition = key ? await getImportDefinition(key) : null
    if (!definition) return reply.code(400).send({ error: `No import definition for "${key}"` })
    if (definition.processor && definition.processor !== 'proc') {
      return reply.code(400).send({
        error: 'Only procedure imports are rehearsed — the preview already dry-runs this one.'
      })
    }
    let rows: Array<Record<string, string>>
    try {
      rows = await parseImportFileAsync(await multipart.toBuffer())
    } catch (err) {
      return reply
        .code(400)
        .send({ error: `That file could not be read: ${(err as Error).message}` })
    }
    if (rows.length === 0) return reply.code(400).send({ error: 'That file contained no rows' })
    let result: Awaited<ReturnType<typeof rehearseProcedureImport>>
    try {
      result = await rehearseProcedureImport(definition, rows)
    } catch (err) {
      return reply
        .code(500)
        .send({ error: `The rehearsal failed: ${describeSqlError(err).slice(0, 500)}` })
    }
    await logActivity({
      action: 'import-rehearse',
      user: req.user?.id,
      collection: 'nivaro_import_definitions',
      item: definition.key,
      comment: result.refused
        ? `refused: ${result.refused}`.slice(0, 500)
        : `${rows.length} rows · ${
            result.tables
              .filter((t) => t.delta !== 0)
              .map((t) => `${t.table} ${t.delta > 0 ? '+' : ''}${t.delta}`)
              .join(', ') || 'no row count changed'
          }${result.error ? ' · procedure raised an error' : ''}`.slice(0, 500),
      req
    })
    return { data: result }
  })

  app.post('/preview', { preHandler: runImports }, async (req, reply) => {
    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'A file upload is required' })

    const fields = multipart.fields as Record<string, { value?: unknown }> | undefined
    const key = String(fields?.import_key?.value ?? '').trim()
    const definition = key ? await getImportDefinition(key) : null
    if (key && !definition)
      return reply.code(400).send({ error: `No import definition for "${key}"` })
    if (adminOnlyDefinition(req, definition)) return reply.code(403).send(DEFINITION_ADMIN_ONLY)

    let rows: Array<Record<string, string>>
    try {
      rows = await parseImportFileAsync(await multipart.toBuffer())
    } catch (err) {
      return reply
        .code(400)
        .send({ error: `That file could not be read: ${(err as Error).message}` })
    }
    if (rows.length === 0) {
      return reply.code(400).send({ error: 'That file contained no rows' })
    }

    const preview = await buildStagedImportPreview({
      definition,
      rows,
      fileName: multipart.filename,
      userId: req.user?.id ?? null
    })
    // A holder of "Run imports" (not an administrator): no staging-table names, and the dry
    // run's counts without its samples (they quote existing records, read without their access).
    if (!req.isAdmin) {
      const { staging_table: _t, staging_columns: _c, ...rest } = preview
      // Counts only: the samples, the run log and the skip reasons can quote existing records.
      const dry = rest.dry_run
        ? {
            created: rest.dry_run.created,
            updated: rest.dry_run.updated,
            unchanged: rest.dry_run.unchanged,
            failed: rest.dry_run.failed,
            skipped: {},
            log: ''
          }
        : null
      return { data: { ...rest, staging_table: null, staging_columns: null, dry_run: dry } }
    }
    return { data: preview }
  })

  /**
   * Upload a file and queue it: 202 as soon as the file is stored and the run queued. The
   * worker picks it up within 10 s, reads it off the event loop, validates it and reports
   * through the run (status, log, job progress, notification). Reading and validating a big
   * file here held a web process for 17 s (EFP prod 2026-11-16, a 30 MB invoices CSV); the
   * dialog already refuses to queue a file whose preview fails validation.
   */
  app.post('/', { preHandler: runImports }, async (req, reply) => {
    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'A file upload is required' })

    const fields = multipart.fields as Record<string, { value?: unknown }> | undefined
    const key = String(fields?.import_key?.value ?? '').trim()
    if (!key) return reply.code(400).send({ error: 'import_key is required' })

    // Reject unknown/inactive imports here rather than failing the job minutes
    // later — the uploader is still on the page to correct it.
    const definition = await getImportDefinition(key)
    if (!definition) return reply.code(400).send({ error: `No import definition for "${key}"` })
    if (!definition.is_active) return reply.code(400).send({ error: `"${key}" is inactive` })
    if (adminOnlyDefinition(req, definition)) return reply.code(403).send(DEFINITION_ADMIN_ONLY)
    if (
      sqlDialect(db as unknown as Knex) === 'sqlite' &&
      runsProcedure(definition, (k) => !!getImportProcessor(k))
    )
      return reply.code(501).send({
        error: sqliteProcedureRefusal(String(definition.procedure)),
        code: NOT_SUPPORTED_ON_DATABASE
      })

    const buffer = await multipart.toBuffer()
    if (buffer.length === 0) return reply.code(400).send({ error: 'That file is empty' })

    const stored = await uploadFileBuffer(req.user!, buffer, multipart.filename, multipart.mimetype)

    const [inserted] = await db('nivaro_import_queue')
      .insert({
        definition: definition.id,
        import_key: key,
        status: 'queued',
        file: stored.id,
        sort: Number(fields?.sort?.value ?? 0),
        created_by: req.user?.id ?? null,
        created_at: new Date()
      })
      .returning('id')
    const id =
      typeof inserted === 'object' && inserted !== null
        ? (inserted as { id: number }).id
        : (inserted as number)

    await logActivity({
      action: 'import-queue',
      user: req.user?.id,
      collection: 'nivaro_import_queue',
      item: String(id),
      comment: `${key} (${multipart.filename})`,
      req
    })
    // Hand the run to the importer (NIVARO_ROLE=importer): list entry + kick. The row is the
    // truth; a drainer also reads queued rows, so a Redis hiccup only delays the start.
    await handOffRun(app, id)
    void import('../services/staged-import-worker.js')
      .then((m) => m.publishStanding())
      .catch(() => {})
    return reply.code(202).send({ data: { id, import_key: key, status: 'queued' } })
  })

  /** Re-queue a finished or failed run without re-uploading its file. */
  app.post<{ Params: { id: string } }>(
    '/:id/requeue',
    { preHandler: runImports },
    async (req, reply) => {
      const row = await db('nivaro_import_queue').where('id', req.params.id).first()
      if (!row || notOwnRun(req, row)) return reply.code(404).send({ error: 'Not found' })
      if (row.status === 'running') {
        return reply.code(409).send({ error: 'That import is currently running' })
      }
      if (!row.file) return reply.code(400).send({ error: 'That run has no file to re-import' })
      if (
        !req.isAdmin &&
        adminOnlyDefinition(req, await getImportDefinition(String(row.import_key)))
      )
        return reply.code(403).send(DEFINITION_ADMIN_ONLY)
      await db('nivaro_import_queue').where('id', row.id).update({
        status: 'queued',
        logs: null,
        started_at: null,
        finished_at: null,
        duration: null,
        updated_at: new Date()
      })
      await logActivity({
        action: 'import-requeue',
        user: req.user?.id,
        collection: 'nivaro_import_queue',
        item: String(row.id),
        req
      })
      await handOffRun(app, row.id)
      void import('../services/staged-import-worker.js')
        .then((m) => m.publishStanding())
        .catch(() => {})
      return { data: { id: row.id, status: 'queued' } }
    }
  )

  /** Stop a run that hasn't started, or clear one wedged in `running`. */
  app.post<{ Params: { id: string } }>(
    '/:id/cancel',
    { preHandler: runImports },
    async (req, reply) => {
      const row = await db('nivaro_import_queue').where('id', req.params.id).first()
      if (!row || notOwnRun(req, row)) return reply.code(404).send({ error: 'Not found' })
      if (row.status === 'completed') {
        return reply.code(409).send({ error: 'That import already completed' })
      }
      await db('nivaro_import_queue')
        .where('id', row.id)
        .update({ status: 'canceled', finished_at: new Date(), updated_at: new Date() })
      const { asImportRedis, forgetRun } = await import('../services/import-handoff.js')
      await forgetRun(asImportRedis(app.redis), row.id).catch(() => {})
      await logActivity({
        action: 'import-cancel',
        user: req.user?.id,
        collection: 'nivaro_import_queue',
        item: String(row.id),
        req
      })
      const { emitJobProgress } = await import('../services/live-progress.js')
      emitJobProgress(row.created_by ? String(row.created_by) : null, {
        key: `import:${row.id}`,
        kind: 'import',
        label: `${row.import_key} import`,
        status: 'canceled'
      })
      return { data: { id: row.id, status: 'canceled' } }
    }
  )
}
