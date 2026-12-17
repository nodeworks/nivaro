import { AsyncLocalStorage } from 'node:async_hooks'
import { Parser } from 'expr-eval'
import type { FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { insertReturningId, insertReturningRow } from '../db/dialect/ef.js'
import { normalizeSqlType } from '../db/dialect/h2.js'
import {
  catalogScope,
  dialectOf,
  hiddenEmailSql,
  idText,
  numericDataTypes,
  sqlInList,
  textDataTypes,
  whereLikeCi
} from '../db/dialect/items-query.js'
import { infoColumns } from '../db/dialect/users-ai-config.js'
import { db, dbRead, isMssql } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { castText, dateOnly, nowUtc, nullsOrder, qi, sqlDialect } from '../db/sql-dialect.js'
import { fitSqliteDateOps, isDateType } from '../db/sqlite.js'
import { fitSqliteWriteValues, sqliteColumnShape } from '../db/sqlite-values.js'
import { getTenantId } from '../db/tenant-context.js'
import { hooks } from '../hooks/registry.js'
import { describeDbRefusal, describeValueRefusal } from '../lib/db-refusal.js'
import {
  likeContains,
  likeEndsWith,
  likeEscape,
  likeStartsWith,
  varcharSafePattern
} from '../lib/filter-like.js'
import {
  CURSOR_START,
  decodeCursor,
  encodeCursor,
  type KeysetSort,
  keysetBranches,
  keysetSorts
} from '../lib/keyset.js'
import { fitOffsetTimestamps } from '../lib/offset-timestamp.js'
import {
  type ColumnShape,
  fitFilterOps,
  numberProblem,
  valueFitsSqlType
} from '../lib/sql-value-fit.js'
import { getAncestors, getTreeConfig, type TreeConfig } from '../lib/tree.js'
import {
  sameStoredValue as sameFormulaInput,
  shouldRecomputeWriteField,
  writeFormulaInputs
} from '../lib/write-formula.js'
import { fetchDefaultWorkspaceId } from '../middleware/workspace.js'
import { deferEffect, withUnitOfWork } from '../services/unit-of-work.js'
import type { CMSField, CMSRelation, ItemsQuery, User } from '../types.js'
import { actionWriter } from './action-writes.js'
import {
  type AliasLink,
  dedupeAliasLinks,
  sameAliasLink,
  withoutReAddedRemovals
} from './alias-links.js'
import { registerAppKeyed } from './app-forget.js'
import {
  APPROVAL_CHANGED_FIELD,
  approvalChangedWanted,
  resolveApprovalChangedCondition
} from './approval-changes.js'
import {
  applyAutoIdsExt,
  autoIdFieldsFor,
  autoIdJunctionTargets,
  autoIdVariantFields,
  parseAutoIdPattern,
  recomputeAutoIdPrefix,
  resolveAutoIdPattern
} from './auto-ids.js'
import { BodyIdMismatchError, takeBodyId } from './body-id.js'
import {
  coerceBooleanFilter,
  coerceBooleanValue,
  isBooleanColumn,
  primeBooleanColumns
} from './boolean-filter.js'
import { applyChangedFilter, CHANGED_FIELD, resolveChangedCondition } from './changed-filter.js'
import { isPresencePageChange } from './collection-live-mode.js'
import {
  getCollection,
  getFields,
  getRelations as getRegisteredRelations,
  metadataGeneration
} from './collections.js'
import { resolveConditionTokens } from './condition-tokens.js'
import { parseConditionsParam } from './conditions-param.js'
import { applyCrossRecordDefaults } from './cross-record-defaults.js'
import { JSON_LIST_MIN, whereInList } from './db-batch.js'
import { type DerivedNote, noteDerivedCauses } from './derived-causes.js'
import { assertNotEditLocked } from './edit-lock.js'
import { decryptItemFields, encryptItemFields, getEncryptedFields } from './encryption.js'
import { evaluateRulesForTrigger } from './field-rules.js'
import {
  createFilterScopeGate,
  createRecordingGate,
  type FilterScopeGate
} from './filter-scope-gate.js'
import { getFormulaContext, networkdaysBetween } from './formula-context.js'
import {
  helpVideoFileColumnsReady,
  isFilesCollection,
  whereNotHelpVideoFile
} from './help-video-files.js'
import { enforceContracts } from './integration-contracts.js'
import { type AggregateRow, type AggregateSpec, runAggregate } from './item-aggregates.js'
import { linkExists } from './junction-links.js'
import { keysetSecret } from './keyset-secret.js'
import { dropsRowGoal, withoutRowGoal } from './list-row-goal.js'
import { rankColumns, searchRankOrder } from './list-search-rank.js'
import {
  aliasReadable,
  m2aIdKey,
  m2aItemFields,
  m2aReadCollection,
  parseAllowedList,
  peopleFields,
  peopleReadable
} from './m2a-expand.js'
import { stripMaskedMark } from './masked-keys.js'
import { partnerViewFor } from './partner/config.js'
import { PartnerRefusal } from './partner/errors.js'
import {
  assertPartnerQuery,
  assertPartnerQueryFields,
  assertPartnerWriteKeys,
  assertPartnerWriteValues,
  partnerCreateValues,
  partnerReadableFields
} from './partner/field-view.js'
import {
  PARTNER_IDENT_RE,
  type PartnerCaller,
  type PartnerCollectionView
} from './partner/types.js'
import { partnerWallOf, partnerWallSql } from './partner/wall.js'
import { orderByPeopleRelevance } from './people-search-rank.js'
import { applyRowFilter, can, getAllowedFields, getRowFilter, isAdminRole } from './permissions.js'
import { liveRelations, tableIsMissing } from './physical-tables.js'
import { enforcePickerRules } from './picker-rules.js'
import { notePresencePageChange } from './presence-page-notes.js'
import { whereObligationOutcomeIn } from './queue-integrations.js'
import { checkQuota, incrementUsage, QuotaExceededError } from './quotas.js'
import {
  gateIsSelfContained,
  getCachedRows,
  getCachedTotal,
  labelLookupIds,
  listTotalPlan,
  putCachedRows,
  putCachedTotal,
  readEpoch,
  statementHash
} from './read-caches.js'
import { broadcastCollectionUpdate } from './realtime.js'
import { announceRecalc } from './recalc-announce.js'
import { attachRecordInstance, splitInstanceField } from './record-instance.js'
import {
  applyAgingFilter,
  applyInStepSort,
  applyStateFilter,
  attachRecordState,
  IN_STEP_SORT,
  STATE_FIELD,
  splitStateField
} from './record-state.js'
import {
  announceJunctionLinkedParents,
  announceRelatedParents,
  fileFieldsOf,
  junctionParentAspects,
  queueForeignAspect
} from './related-announce.js'
import { enforceRelationLimits } from './relation-limits.js'
import { isStatementTimeout, noteReadShape, span, timeAccessSync } from './request-trace.js'
import {
  computeRollupTotal,
  computeRollupTotalBatch,
  matchesParentFilter,
  type NormalizedRollup,
  parseRollupFormula,
  type RollupSource,
  recalcAffectedRollups,
  recalcOwnFilteredRollups,
  rollupFieldsFedBy,
  roundToScale
} from './rollups.js'
import {
  applyRowLocksOnWrite,
  applyRowRulesOnCreate,
  applyRowRulesOnUpdate,
  type VirtualParent
} from './row-rules-autofill.js'
import { openSaveProgress } from './save-progress.js'
import {
  fallbackSearchColumns,
  markHookNarrowed,
  narrowedSearchFields,
  narrowSearchColumns,
  parseSearchFields
} from './search-fields.js'
import { BINARY_COLLATION, fastContainsKind, fastLike, textKindOf } from './search-like.js'
import {
  groupSearchRelations,
  isPersonDirectory,
  judgeSearchRelations,
  PERSON_SEARCH_FIELDS,
  parseSearchRelations,
  type SearchRelationDeps,
  type SearchRelationGroup,
  searchRelationCollections
} from './search-relations.js'
import { fitExpansion, searchVariants } from './search-synonyms.js'
import { applySectionLocks } from './section-locks.js'
import {
  normalizeStartState,
  resolveStartState,
  StartStateRefusal,
  type StartStateRun,
  type StartStateTarget,
  startedRecordState,
  takeStartState,
  takeStartStateSoft
} from './start-state.js'
import {
  isConfiguredGridTotal,
  sumFieldsWritable,
  sumInputsReadable,
  sumOver,
  takeSumInto
} from './sum-into.js'
import {
  isSecretColumn,
  isSystemCollection,
  sensitiveColumns,
  systemReadableColumns
} from './system-collections.js'
import { currentTenantKey } from './tenant-rooms.js'
import { writeTrashRow } from './trash.js'
import { isPathMaintained } from './tree-path.js'
import { filterRowsByTreePermissions, getTreePermission } from './tree-permissions.js'
import { withTriggerSafeReturning } from './trigger-safe.js'
import { applyDirectoryListingRules } from './user-directory-cols.js'
import {
  applyScopeEnforcement,
  applyUserScopesToQuery,
  getUserScopeEnforcement
} from './user-scopes.js'
import { enforceValidationRules, FieldValidationError } from './validation-rules.js'
import {
  ADDENDUMS_FIELD,
  AT_RISK_FIELD,
  applyAddendumsFilter,
  applyOriginFilter,
  applyRiskFilter,
  ORIGIN_FIELD,
  parseOriginFilter,
  primeOriginColumn,
  primeVirtualFilters
} from './virtual-filters.js'
import {
  cachedVirtualSql,
  compileFormulaToSql,
  compileRollupToSql,
  peekVirtualSql,
  storeVirtualSql,
  type VirtualSql
} from './virtual-sql.js'

/** Calculated-field SQL dialect: SQLite reads the Postgres form (double-quoted names, ||, LIMIT). */
function formulaDialect(): 'mssql' | 'pg' | 'mysql' {
  const d = sqlDialect(db)
  return d === 'sqlite' ? 'pg' : d
}

export type { NormalizedRollup, RollupSource }
// Re-exported for compatibility with existing importers/tests — canonical
// definitions and the recalc engine live in ./rollups.js.
export { computeRollupTotal, parseRollupFormula }

const _exprParser = new Parser({
  operators: {
    logical: true,
    comparison: true,
    in: true,
    concatenate: true
  }
})

// String helpers available in all formulas
_exprParser.functions.concat = (...args: unknown[]) =>
  args
    .filter((v) => v !== null && v !== undefined)
    .map(String)
    .join('')
_exprParser.functions.join = (sep: unknown, ...args: unknown[]) =>
  args
    .filter((v) => v !== null && v !== undefined && v !== '')
    .map(String)
    .join(String(sep))
_exprParser.functions.upper = (s: unknown) => String(s ?? '').toUpperCase()
_exprParser.functions.lower = (s: unknown) => String(s ?? '').toLowerCase()
_exprParser.functions.trim = (s: unknown) => String(s ?? '').trim()
_exprParser.functions.len = (s: unknown) => String(s ?? '').length
_exprParser.functions.substr = (s: unknown, start: unknown, len?: unknown) =>
  String(s ?? '').substring(
    Number(start),
    len !== undefined ? Number(start) + Number(len) : undefined
  )
_exprParser.functions.replace = (s: unknown, find: unknown, rep: unknown) =>
  String(s ?? '').replaceAll(String(find), String(rep))
_exprParser.functions.coalesce = (...args: unknown[]) =>
  args.find((v) => v !== null && v !== undefined && v !== '') ?? null
// Date/business-calendar helpers (#343/#344)
_exprParser.functions.networkdays = (a: unknown, b: unknown) => {
  const da = toFormulaDate(a)
  const dbb = toFormulaDate(b)
  return da && dbb ? networkdaysBetween(da, dbb) : null
}
_exprParser.functions.fiscal_year = (d: unknown) => {
  const dt = toFormulaDate(d)
  if (!dt) return null
  const start = formulaSnapshot().fiscalStartMonth
  return dt.getMonth() + 1 >= start ? dt.getFullYear() + (start > 1 ? 1 : 0) : dt.getFullYear()
}
_exprParser.functions.fiscal_quarter = (d: unknown) => {
  const dt = toFormulaDate(d)
  if (!dt) return null
  const start = formulaSnapshot().fiscalStartMonth
  const offset = (dt.getMonth() + 1 - start + 12) % 12
  return Math.floor(offset / 3) + 1
}
function toFormulaDate(v: unknown): Date | null {
  if (v instanceof Date) return v
  if (typeof v !== 'string' || !v) return null
  const d = v.length === 10 ? new Date(`${v}T00:00:00`) : new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}
// Sync snapshot of the formula context — refreshed fire-and-forget wherever
// computed fields are about to run (evalFormula itself is synchronous). One per app
// (currentTenantKey()): each app on a shared deployment has its own constants and fiscal year.
type FormulaSnapshot = { constants: Record<string, number>; fiscalStartMonth: number }
const EMPTY_FORMULA_SNAPSHOT: FormulaSnapshot = { constants: {}, fiscalStartMonth: 1 }
const _formulaSnapshots = registerAppKeyed(new Map<string, FormulaSnapshot>())
const formulaSnapshot = (): FormulaSnapshot =>
  _formulaSnapshots.get(currentTenantKey()) ?? EMPTY_FORMULA_SNAPSHOT
function refreshFormulaSnapshot(): void {
  const app = currentTenantKey()
  getFormulaContext()
    .then((ctx) => {
      _formulaSnapshots.set(app, ctx)
    })
    .catch(() => {})
}

export class CollectionNotFoundError extends Error {
  constructor(collection: string) {
    super(`Collection "${collection}" not found in registry`)
    this.name = 'CollectionNotFoundError'
  }
}

/** A registered collection with no table behind it: still a not-found to the
 *  caller (404, never a 500 "Invalid object name"), with its own code. */
export class CollectionTableMissingError extends CollectionNotFoundError {
  statusCode = 404
  code = 'COLLECTION_TABLE_MISSING'
  constructor(collection: string) {
    super(collection)
    this.message = `Collection "${collection}" has no table in the database`
    this.name = 'CollectionTableMissingError'
  }
}

/**
 * Collections the generic items API refuses to serve.
 *
 * `chat_messages` visibility is per-ROOM, which a table-level policy cannot
 * express — before this, any role holding `read` could list every DM and every
 * entity room through /api/items (verified: a non-admin got other users' DMs
 * back). Serving it here would leave the door the /api/chat gate closes, and
 * GraphQL resolves through this same service, so one guard covers both.
 */
const ROUTE_ONLY_COLLECTIONS = new Map<string, string>([
  ['chat_messages', '/api/chat/messages'],
  ['chat_last_read', '/api/chat/rooms/:room/read'],
  // What Ask AI plans keep to undo their writes (migration 537): raw before-values the
  // person may not be allowed to read — only the administrator undo routes use it, and
  // they never return the values. Refused here for everyone, administrators included.
  ['nivaro_ai_undo_records', '/api/ai/plans/:id/undo']
])

export class RouteOnlyCollectionError extends Error {
  statusCode = 403
  constructor(collection: string, route: string) {
    super(`${collection} is only available through ${route}, which enforces its own access rules`)
    this.name = 'RouteOnlyCollectionError'
  }
}

/** An update or delete with a blank id touches nothing and must say so. */
function assertRecordId(id: unknown): void {
  if (id === null || id === undefined || String(id).trim() === '') {
    throw Object.assign(new Error('A record id is required'), { statusCode: 400 })
  }
}

function assertNotRouteOnly(collection: string): void {
  const route = ROUTE_ONLY_COLLECTIONS.get(collection)
  if (route) throw new RouteOnlyCollectionError(collection, route)
}

/**
 * Whether the generic items API serves this collection to this caller at all.
 * A system table is an administrator's, except a listed one a non-admin may
 * read (see system-collections.ts) — independent of can(), so registering a
 * system table later never opens it. An unlisted one answers as unknown.
 */
async function assertServable(
  user: User,
  collection: string,
  action: 'create' | 'read' | 'update' | 'delete'
): Promise<void> {
  assertNotRouteOnly(collection)
  if (!isSystemCollection(collection) || (await isAdminRole(user))) return
  if (!systemReadableColumns(collection)) throw new CollectionNotFoundError(collection)
  if (action !== 'read') throw new ForbiddenError()
}

/** `*` and the sensitive columns in a projection over a system table: a
 *  narrowed caller's `*` names its readable columns, never the whole row, and
 *  a credential column is never selected, whoever asks. */
async function systemProjection(
  collection: string,
  cols: string[],
  allowedFields: string[] | null
): Promise<string[]> {
  if (!isSystemCollection(collection)) return cols
  let out = cols
  if (allowedFields !== null && out.includes('*'))
    out = [...new Set([...out.filter((c) => c !== '*'), ...allowedFields])]
  const sensitive = sensitiveColumns(collection)
  if (sensitive.length === 0) return out
  const keep = (c: string) => !sensitive.includes(c.toLowerCase())
  if (!out.includes('*')) return out.filter(keep)
  const all = Object.keys(await db(collection).columnInfo()).filter(keep)
  return [...new Set([...out.filter((c) => c !== '*'), ...all])].filter(keep)
}

/**
 * The last word on a projection, after every fallback and just before the
 * SELECT: a field-limited caller's `*` becomes the columns their policy lists
 * (the table's own columns only — never an alias or a virtual name), and a
 * system table's credentials never reach the query. Without it a request for
 * only hidden fields (`fields=static_token`) narrowed to nothing and then fell
 * back to `*`, returning every column.
 */
async function finalProjection(
  collection: string,
  cols: string[],
  allowedFields: string[] | null
): Promise<string[]> {
  let out = cols
  if (allowedFields !== null && out.includes('*')) {
    const have = await tableColumns(collection)
    const listed = allowedFields.filter((f) => have.has(f.toLowerCase()))
    out = [...new Set([...out.filter((c) => c !== '*'), ...listed])]
  }
  // Rows are keyed by id everywhere (row keys, expansions, $state, to-many):
  // a field list that leaves it out still reads it.
  if (!out.includes('*') && !out.includes('id')) out = ['id', ...out]
  return systemProjection(collection, out, allowedFields)
}

const tableColumnsCache = registerAppKeyed(new Map<string, { at: number; cols: Set<string> }>())

/** A table's physical column names (lower-cased), cached a minute per table and app. */
async function tableColumns(collection: string): Promise<Set<string>> {
  const key = columnCacheKey(collection)
  const hit = tableColumnsCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.cols
  const info = await db(collection).columnInfo()
  const cols = new Set(Object.keys(info ?? {}).map((c) => c.toLowerCase()))
  tableColumnsCache.set(key, { at: Date.now(), cols })
  return cols
}

const columnShapesCache = registerAppKeyed(
  new Map<string, { at: number; shapes: Map<string, ColumnShape> }>()
)

/** A table's column types (+ decimal precision/scale) by lower-cased name,
 *  cached a minute per tenant + table. Empty for what is not a table. */
export async function columnShapes(collection: string): Promise<Map<string, ColumnShape>> {
  const key = `${getTenantId() ?? ''}:${collection}`
  const hit = columnShapesCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.shapes
  const shapes = new Map<string, ColumnShape>()
  try {
    if (isMssql()) {
      // The table this connection resolves the name to: `schema.table` as
      // given, else the bare name's schema (below) — a same-named table in
      // another schema never mixes its column types in.
      const dot = collection.indexOf('.')
      const [schema, table] =
        dot > 0 ? [collection.slice(0, dot), collection.slice(dot + 1)] : [null, collection]
      // A bare name resolves like SQL Server does: the login's default schema
      // first, then dbo — only the winning schema's columns are read.
      const rows = rawRows<{
        c: string
        t: string
        p: number | null
        s: number | null
        l: number | null
        k: number | null
      }>(
        await db.raw(
          `SELECT COLUMN_NAME AS c, DATA_TYPE AS t, NUMERIC_PRECISION AS p, NUMERIC_SCALE AS s,
                  CHARACTER_MAXIMUM_LENGTH AS l,
                  COLUMNPROPERTY(OBJECT_ID(QUOTENAME(TABLE_SCHEMA) + '.' + QUOTENAME(TABLE_NAME)),
                                 COLUMN_NAME, 'IsComputed') AS k
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, (
             SELECT TOP 1 TABLE_SCHEMA FROM INFORMATION_SCHEMA.TABLES
              WHERE TABLE_NAME = ? AND TABLE_SCHEMA IN (SCHEMA_NAME(), 'dbo')
              ORDER BY CASE WHEN TABLE_SCHEMA = SCHEMA_NAME() THEN 0 ELSE 1 END
           ))`,
          [
            table.replace(/[[\]]/g, ''),
            schema ? schema.replace(/[[\]]/g, '') : null,
            table.replace(/[[\]]/g, '')
          ]
        )
      )
      for (const r of rows) {
        shapes.set(String(r.c).toLowerCase(), {
          type: String(r.t),
          precision: r.p,
          scale: r.s,
          length: r.l,
          computed: r.k === 1
        } as ColumnShape)
      }
    } else if (sqlDialect(db) === 'sqlite') {
      // Declared types named as SQL Server names them (db/sqlite-values.ts), with lengths and
      // decimal precision, so the length / number / filter checks judge SQLite columns alike.
      const rows = rawRows<{ name: string; type: string | null; pk: number }>(
        await db.raw('SELECT name, type, pk FROM pragma_table_info(?)', [collection])
      )
      for (const r of rows)
        shapes.set(String(r.name).toLowerCase(), sqliteColumnShape(r.type, Number(r.pk) > 0))
    } else {
      // knex reports each engine's own spelling (Postgres `integer` / `double precision`,
      // SQLite `decimal(12,2)`): read as the SQL Server names the checks know, with the
      // declared text length, so a bad number or an over-long text is refused naming the
      // field on every database (SQLite would otherwise store either as given).
      const info = (await db(collection).columnInfo()) as Record<
        string,
        { type?: string; maxLength?: number | string | null }
      >
      for (const [c, v] of Object.entries(info ?? {})) {
        const len = v?.maxLength == null ? null : Number(v.maxLength)
        shapes.set(c.toLowerCase(), {
          type: normalizeSqlType(db, String(v?.type ?? '').replace(/\s*\(.*$/, '')),
          length: Number.isFinite(len) ? len : null
        } as ColumnShape)
      }
    }
  } catch {
    // nothing this can describe: nothing is judged
  }
  columnShapesCache.set(key, { at: Date.now(), shapes })
  return shapes
}

/**
 * Whether `id` can be the collection's primary key at all — `abc` against an
 * int key or `999999` against a uniqueidentifier is a conversion error in SQL
 * Server, not a miss. Callers answer such an id as not found.
 */
export async function idFitsCollection(collection: string, id: unknown): Promise<boolean> {
  return valueFitsSqlType(id, (await columnShapes(collection)).get('id')?.type)
}

/**
 * Refuse a number its column cannot hold before the write reaches the driver
 * (lib/sql-value-fit.ts numberProblem): a 400 naming the field, where 1e308
 * used to come back as "Bigint must be safe integer…" with a 500.
 */
/**
 * A text value longer than its column holds is refused naming the field —
 * SQL Server's own refusal ("String or binary data would be truncated") does
 * not say which column on this stack, so the form could not point at it.
 * `max` columns (length -1) take anything.
 */
/**
 * SQL computed columns belong to the database: a write naming one (a
 * duplicated record's child rows copying them) was a 500 carrying the
 * statement (error 271). They are never written.
 */
export async function dropComputedColumns(
  collection: string,
  payload: Record<string, unknown>
): Promise<void> {
  const shapes = await columnShapes(collection)
  for (const field of Object.keys(payload)) {
    if ((shapes.get(field.toLowerCase()) as { computed?: boolean } | undefined)?.computed)
      delete payload[field]
  }
}

/**
 * A non-admin links only a file they may read (file-access.ts): naming the id
 * of a file attached to a record they cannot open — in a file field or a files
 * junction row — would hand them its bytes through their own record.
 */
export async function assertLinkedFilesReadable(
  collection: string,
  payload: Record<string, unknown>,
  callerFields: Set<string>,
  req: FastifyRequest | undefined,
  previous?: Record<string, unknown> | null
): Promise<void> {
  if (!req?.user || isSystemCollection(collection)) return
  // An admin is exempt only while no restrict User Scope binds them (2026-11-08).
  const { seesAllRecords } = await import('./user-scopes.js')
  if (await seesAllRecords(req.isAdmin, req.user)) return
  const { getFileRefColumns } = await import('./file-usage.js')
  const sites = await getFileRefColumns().catch(() => [])
  const ids: Array<{ field: string; id: string }> = []
  for (const site of sites) {
    if (site.table.toLowerCase() !== collection.toLowerCase()) continue
    const field = [...callerFields].find((f) => f.toLowerCase() === site.column.toLowerCase())
    const v = field ? payload[field] : null
    if (!field || v == null || v === '' || typeof v === 'object') continue
    if (previous && String(previous[field] ?? '').toLowerCase() === String(v).toLowerCase())
      continue
    ids.push({ field, id: String(v) })
  }
  if (ids.length === 0) return
  const { readableFileIdList } = await import('./file-access.js')
  const ok = await readableFileIdList(
    ids.map((x) => x.id),
    req
  )
  const bad = ids.find((x) => !ok.has(x.id.toLowerCase()))
  if (bad)
    throw Object.assign(
      new Error('That file belongs to a record you cannot open, so it cannot be linked here'),
      { statusCode: 403, code: 'FILE_NOT_READABLE', field: bad.field }
    )
}

export async function assertStringsFit(
  collection: string,
  payload: Record<string, unknown>
): Promise<void> {
  const shapes = await columnShapes(collection)
  if (shapes.size === 0) return
  for (const [field, value] of Object.entries(payload)) {
    if (typeof value !== 'string') continue
    const max = (shapes.get(field.toLowerCase()) as { length?: number | null } | undefined)?.length
    if (typeof max !== 'number' || max <= 0 || value.length <= max) continue
    const label = field.replace(/_/g, ' ')
    throw new FieldValidationError(
      `${label.charAt(0).toUpperCase()}${label.slice(1)} is too long — at most ${max} characters (this has ${value.length})`,
      field,
      'max_length'
    )
  }
}

async function assertNumbersFit(
  collection: string,
  payload: Record<string, unknown>
): Promise<void> {
  const shapes = await columnShapes(collection)
  if (shapes.size === 0) return
  for (const [field, value] of Object.entries(payload)) {
    const problem = numberProblem(value, shapes.get(field.toLowerCase()))
    if (problem) {
      const label = field.replace(/_/g, ' ')
      throw new FieldValidationError(
        `${label.charAt(0).toUpperCase()}${label.slice(1)} ${problem}`,
        field,
        'number_range'
      )
    }
  }
}

/**
 * People pickers (`nivaro_users?picker=1`) offer people who can act — never a
 * suspended, redacted, anonymised or legacy-import placeholder account (the
 * rows /api/users hides: services/users.ts applyHiddenAccountFilter +
 * applySuspendedFilter; inactive-user-links.ts INACTIVE_SQL). A stored value
 * still displays: single reads never come through here.
 */
export function applyPeoplePickerFilter(qb: QB): void {
  const hidden = hiddenEmailSql()
  qb.where((w) => w.where('is_redacted', false).orWhereNull('is_redacted'))
    .whereRaw(hidden.legacy)
    .whereRaw(hidden.redacted)
    .whereRaw(hidden.invalid)
    .where((w) => w.whereNull('account_kind').orWhereNot('account_kind', 'placeholder'))
    .where((w) => w.where('status', '!=', 'suspended').orWhereNull('status'))
}

/** A filter's plain objects and arrays copied (values by reference) — the
 *  compiler fits values to column types in place, and the caller's filter
 *  (the Traffic Map read shape, a cached config filter) must stay as sent. */
function cloneFilterTree<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => cloneFilterTree(x)) as T
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, cloneFilterTree(x)])
    ) as T
  }
  return v
}

/**
 * Fit a field's filter operators to its column type before they compile
 * (lib/sql-value-fit.ts): a value the column cannot hold matches nothing
 * rather than reaching SQL as a conversion error; a range operator with such
 * a value is refused in plain words.
 */
async function fitFilterValues(
  ops: Record<string, unknown>,
  collection: string,
  column: string,
  path: string[]
): Promise<void> {
  if (peekVirtualSql(collection)?.has(column)) return
  // MySQL / MariaDB / SQLite: 'true' / 'false' on a boolean column become booleans BEFORE the
  // fit — as text they do not fit a TINYINT and would match nothing (services/boolean-filter.ts).
  await primeBooleanColumns(collection)
  if (isBooleanColumn(collection, column)) {
    for (const op of ['_eq', '_neq', '_in', '_nin'])
      if (Object.hasOwn(ops, op)) ops[op] = coerceBooleanFilter(op, ops[op])
  }
  const type = (await columnShapes(collection)).get(column.toLowerCase())?.type
  // SQLite compares dates as text: values in the stored shape, a non-date refused (the other
  // databases refuse the conversion).
  if (type && isDateType(type) && sqlDialect(db) === 'sqlite') {
    const bad = fitSqliteDateOps(ops, type)
    if (bad)
      throw filterRefusal(
        'FILTER_VALUE_INVALID',
        `"${bad}" on "${[...path, column].join('.')}" needs a date`,
        { path: [...path, column], operator: bad }
      )
  }
  const refused = fitFilterOps(ops, type)
  if (refused) {
    throw filterRefusal(
      'FILTER_VALUE_INVALID',
      `"${refused}" on "${[...path, column].join('.')}" needs ${type === 'uniqueidentifier' ? 'an id' : 'a number'}`,
      { path: [...path, column], operator: refused }
    )
  }
}

/**
 * A credential named anywhere in a filter, sort or condition path is refused
 * (a relation path reaches nivaro_users from any record); on the system table
 * itself, every sensitive column is. Admins included: a filter is an oracle.
 */
function assertNoSensitivePaths(
  collection: string,
  filter: Record<string, unknown>,
  sort: string[],
  conditions: Array<FilterCondition | OrCondition> | undefined
): void {
  const own = sensitiveColumns(collection)
  const bad: string[] = []
  const check = (path: string, atRoot: boolean) => {
    const segs = path.split('.')
    segs.forEach((seg, i) => {
      if (isSecretColumn(seg) || (atRoot && i === 0 && own.includes(seg.toLowerCase())))
        bad.push(seg)
    })
  }
  const walk = (f: unknown, atRoot: boolean) => {
    if (Array.isArray(f)) {
      for (const c of f) walk(c, atRoot)
      return
    }
    if (!f || typeof f !== 'object') return
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      if (k === '_and' || k === '_or') walk(v, atRoot)
      else if (k.startsWith('_') || k.startsWith('$')) walk(v, false)
      else {
        check(k, atRoot)
        walk(v, false)
      }
    }
  }
  walk(filter, true)
  for (const s of sort) check(s.startsWith('-') ? s.slice(1) : s, true)
  for (const c of conditions ?? []) {
    const list = 'or' in c ? c.or : [c]
    for (const one of list)
      if (Array.isArray(one?.path)) check(one.path.map(String).join('.'), true)
  }
  if (bad.length === 0) return
  throw Object.assign(
    new Error(`${[...new Set(bad)].map((f) => `"${f}"`).join(', ')} cannot be filtered or sorted`),
    { statusCode: 400, code: 'FIELD_NOT_FILTERABLE', fields: [...new Set(bad)] }
  )
}

/**
 * Filter nodes the SERVER built to fetch related rows for a read the caller is
 * already allowed (the FK a to-many expansion or a child summary names) —
 * REVIEW-R5 M1. assertReadableSystemPaths does not judge their own keys against
 * the caller's field list: a child policy that leaves its FK out made the whole
 * PARENT read answer 403. Every key a caller supplied is still judged. Object
 * identity only, so nothing a request sends can be marked.
 */
const serverBuiltFilterNodes = new WeakSet<object>()

/** The 403 assertReadableSystemPaths throws (a plain Error carrying the code). */
export function isFieldNotReadable(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'FIELD_NOT_READABLE'
}

/** Mark a filter node as server-built (see serverBuiltFilterNodes). Returns the node. */
export function serverBuiltFilter<T extends Record<string, unknown>>(node: T): T {
  serverBuiltFilterNodes.add(node)
  return node
}

/** Calculated fields (read formulas and rollups, stored or not) of a collection, lowercased. */
async function calculatedFieldNames(collection: string): Promise<Set<string>> {
  return new Set(
    (await getComputedFields(collection))
      .filter((f) => f.computed_type === 'read' || f.computed_type === 'rollup')
      .map((f) => f.field.toLowerCase())
  )
}

/** Path marker for a `_link` subtree: the M2M junction row the alias crosses. */
const JUNCTION_SEG = '\u0000link'

/** Whether `collection` has its own field (column or relation) named `seg` —
 *  then a same-named junction leg is NOT unwrapped (assertFilterCompiles' legIsOwnField). */
async function farHasOwnField(collection: string, seg: string): Promise<boolean> {
  const k = seg.toLowerCase()
  if ([...(await getActualColumns(collection))].some((c) => c.toLowerCase() === k)) return true
  // A calculated / virtual field of that name is the far collection's own too.
  if ((await calculatedFieldNames(collection)).has(k)) return true
  if ((await primeVirtualSql(collection)).has(seg)) return true
  return (await getRelsForCollection(collection)).some(
    (r) =>
      (r.many_collection ?? '').toLowerCase() === collection.toLowerCase() &&
      r.many_field.toLowerCase() === k
  )
}

/**
 * Every filter, sort and condition path that reaches a system table may name
 * only columns the caller can read there — on the table itself and through a
 * relation hop into it (`created_by.role`). A filter is an oracle: matching on
 * a column reveals it as surely as selecting it. A business collection whose
 * read policy lists fields is judged by that list the same way (calculated
 * fields included); one with no read policy keeps its existing behaviour here.
 */
async function assertReadableSystemPaths(
  user: User,
  collection: string,
  filter: Record<string, unknown>,
  sort: string[],
  conditions: Array<FilterCondition | OrCondition> | undefined,
  /** The caller's field list on `collection` when already known (saves the lookup). */
  rootAllowed?: string[] | null
): Promise<void> {
  const paths: string[][] = []
  const walk = (f: unknown, prefix: string[]) => {
    if (Array.isArray(f)) {
      for (const c of f) walk(c, prefix)
      return
    }
    if (!f || typeof f !== 'object') return
    // A node the server built (the FK it fetches children by) is not the caller's ask.
    if (serverBuiltFilterNodes.has(f)) return
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      if (k === '_and' || k === '_or' || k === '_some' || k === '_none') walk(v, prefix)
      // `_link` filters the M2M junction row itself (assertFilterCompiles) — judged there.
      else if (k === '_link') walk(v, [...prefix, JUNCTION_SEG])
      else if (k.startsWith('_') || k.startsWith('$')) continue
      else {
        // A dotted key (`{"created_by.role": …}`) is a path too.
        const path = [...prefix, ...k.split('.')]
        paths.push(path)
        walk(v, path)
      }
    }
  }
  walk(filter, [])
  for (const s of sort) paths.push((s.startsWith('-') ? s.slice(1) : s).split('.'))
  for (const c of conditions ?? []) {
    const list = 'or' in c ? c.or : [c]
    for (const one of list) {
      const p = (one as { path?: unknown })?.path
      if (Array.isArray(p)) paths.push(p.map(String))
      else if (typeof p === 'string') paths.push(p.split('.'))
    }
  }
  if (paths.length === 0) return

  // Administrators read every column; credentials are refused for them by
  // assertNoSensitivePaths.
  if (await isAdminRole(user)) return

  const fieldsFor = new Map<string, Promise<string[] | null>>()
  if (rootAllowed !== undefined) fieldsFor.set(collection, Promise.resolve(rootAllowed))
  const allowedIn = (c: string) => {
    let hit = fieldsFor.get(c)
    if (!hit) {
      hit = getAllowedFields(user, 'read', c)
      fieldsFor.set(c, hit)
    }
    return hit
  }
  const readable = (allowed: string[] | null, col: string) =>
    allowed === null ||
    allowed.includes('*') ||
    col.toLowerCase() === 'id' ||
    allowed.some((f) => f.toLowerCase() === col.toLowerCase())
  const bad = new Set<string>()
  for (const segs of paths) {
    // `$state`, `$aging`… are virtual paths with their own gates.
    if (String(segs[0] ?? '').startsWith('$')) continue
    let current = collection
    let m2m: { junction: string; farLeg?: string } | undefined
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      const last = i === segs.length - 1
      // After an M2M alias the compilers judge the FAR collection, with two
      // exceptions (assertFilterCompiles): the junction's own leg to the far
      // row (`project_types._some.project_types_id.active`, `divisions.division`)
      // is unwrapped — it IS the far row — and `_link` filters the junction row.
      // Judging the leg as a far column refused every M2M cascade picker
      // (army 6 b02); judging anything else on the junction would let a
      // junction column stand in for a hidden far one.
      if (m2m) {
        const hop = m2m
        m2m = undefined
        if (seg === JUNCTION_SEG) {
          current = hop.junction
          continue
        }
        // Exactly the compiler's rule (unwrapJunctionLeg matches the key as written).
        if (hop.farLeg && seg === hop.farLeg && !(await farHasOwnField(current, seg))) {
          // As the last segment it folds to the far row's `id`, which every reader may filter.
          if (last) break
          continue
        }
      }
      // The hop the compilers would take from here (case-insensitive like the
      // database, the `_id`-less FK alias, M2M through the junction).
      const hop = last ? null : resolveFilterHop(seg, current, await getRelsForCollection(current))
      const allowed = await allowedIn(current)
      // A business collection is judged by its policy's own field list (army 5 b10: a role
      // allowed vendors `id,name` sorted and filtered by `po_total`, ranking vendors by
      // spend). A collection with no read policy (empty list) keeps its old behaviour here.
      const judged = isSystemCollection(current) || (allowed !== null && allowed.length > 0)
      if (judged && !readable(allowed, hop?.column ?? seg)) {
        bad.add(segs.slice(0, i + 1).join('.'))
        break
      }
      // REVIEW-R5 M3 (narrow part): through a hop into a business collection the caller has
      // NO read policy on, a calculated field (read formula or rollup) is refused —
      // `filter[vendor][po_total]` ranked vendors by spend for a role that cannot read
      // vendors at all. Plain columns there keep their existing behaviour.
      if (
        i > 0 &&
        !judged &&
        allowed !== null &&
        allowed.length === 0 &&
        !isSystemCollection(current) &&
        (await calculatedFieldNames(current)).has(String(hop?.column ?? seg).toLowerCase())
      ) {
        bad.add(segs.slice(0, i + 1).join('.'))
        break
      }
      if (last) break
      // A middle segment the checker cannot follow is refused: the compiler
      // either errors on it or joins something this check never saw.
      if (!hop) {
        bad.add(segs.slice(0, i + 1).join('.'))
        break
      }
      current = hop.next
      m2m = hop.junction ? { junction: hop.junction, farLeg: hop.farLeg } : undefined
    }
  }
  if (bad.size === 0) return
  throw Object.assign(
    new Error(`${[...bad].map((f) => `"${f}"`).join(', ')} cannot be filtered or sorted`),
    { statusCode: 403, code: 'FIELD_NOT_READABLE', fields: [...bad] }
  )
}

/**
 * The relation hop a filter, sort or condition compiler takes from `current`
 * on `seg` — matched case-insensitively (the database is), accepting the FK
 * name with or without `_id`, and following an M2M alias through its junction
 * to the target. `column` is the field on `current` the hop reads.
 */
function resolveFilterHop(
  seg: string,
  current: string,
  rels: CMSRelation[]
): { next: string; column: string; junction?: string; farLeg?: string } | null {
  const k = seg.toLowerCase()
  const cur = current.toLowerCase()
  const eq = (a: string | null | undefined, b: string) => (a ?? '').toLowerCase() === b
  for (const r of rels) {
    // A relation whose FK column is on `current` is an M2O from here — a
    // junction's own legs too (junction_field only marks the pairing).
    if (!eq(r.many_collection, cur) || !r.one_collection) continue
    const fk = r.many_field.toLowerCase()
    if (fk === k || (fk.endsWith('_id') && fk.slice(0, -3) === k))
      return { next: r.one_collection, column: r.many_field }
  }
  for (const exact of [true, false]) {
    for (const r of rels) {
      if (!eq(r.one_collection, cur) || r.junction_field == null) continue
      if (exact ? !eq(r.one_field, k) : !eq(r.many_collection, k)) continue
      const other = rels.find(
        (o) =>
          eq(o.many_collection, r.many_collection.toLowerCase()) &&
          eq(o.many_field, (r.junction_field ?? '').toLowerCase())
      )
      if (other?.one_collection)
        return {
          next: other.one_collection,
          column: r.one_field ?? seg,
          junction: r.many_collection,
          farLeg: r.junction_field ?? undefined
        }
    }
  }
  for (const r of rels) {
    if (!eq(r.one_collection, cur) || r.junction_field != null) continue
    if (eq(r.one_field, k)) return { next: r.many_collection, column: r.one_field ?? seg }
  }
  return null
}

/**
 * Whether a stored value and an incoming value are the same value (mid-air
 * collision check, b01-N1): numbers and numeric strings by value, bits as
 * booleans, dates by instant, JSON text by content, ids case-insensitively,
 * and null / undefined / '' as one "empty". Anything uncertain is different.
 */
export function sameStoredValue(stored: unknown, incoming: unknown): boolean {
  const empty = (v: unknown) => v === null || v === undefined || v === ''
  if (empty(stored) || empty(incoming)) return empty(stored) && empty(incoming)
  if (typeof stored === 'boolean' || typeof incoming === 'boolean') {
    const bit = (v: unknown) =>
      v === true || v === 1 || v === '1' || v === 'true'
        ? 1
        : v === false || v === 0 || v === '0' || v === 'false'
          ? 0
          : null
    const a = bit(stored)
    return a !== null && a === bit(incoming)
  }
  if (stored instanceof Date || incoming instanceof Date) {
    const t = (v: unknown) =>
      v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : Number.NaN
    const a = t(stored)
    return Number.isFinite(a) && a === t(incoming)
  }
  const numeric = (v: unknown) =>
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v)
        ? Number(v)
        : null
  const na = numeric(stored)
  const nb = numeric(incoming)
  if (na !== null && nb !== null) return Math.abs(na - nb) <= 1e-9 * Math.max(1, Math.abs(na))
  const json = (v: unknown) => {
    if (typeof v === 'string') {
      const t = v.trim()
      if (!(t.startsWith('{') || t.startsWith('['))) return undefined
      try {
        return JSON.parse(t) as unknown
      } catch {
        return undefined
      }
    }
    return typeof v === 'object' ? v : undefined
  }
  const ja = json(stored)
  const jb = json(incoming)
  if (ja !== undefined || jb !== undefined) {
    return ja !== undefined && jb !== undefined && stableJson(ja) === stableJson(jb)
  }
  if (typeof stored === 'string' && typeof incoming === 'string') {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (uuid.test(stored) && uuid.test(incoming))
      return stored.toLowerCase() === incoming.toLowerCase()
    return stored === incoming
  }
  return false
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

// ─── Change-reason requirement ───────────────────────────────────────────────
// nivaro_collections.change_reason_config: { fields, reasons?, allow_free_text? }
// When a listed field actually changes in an update, the caller must supply
// `_change_reason` (stripped from the payload; stored on the activity row).
export interface ChangeReasonConfig {
  fields: string[]
  reasons?: string[]
  allow_free_text?: boolean
  /** Identity fields echoed back in the challenge so the prompt can say
   *  WHICH record is changing ("Year 2026" for a forecast whose months are
   *  the flagged fields). Read from the stored row (or the payload on create). */
  context_fields?: string[]
  /** Also demand a reason on CREATE when any flagged field arrives non-empty
   *  — a new forecast year is as much a forecast change as an edited month. */
  on_create?: boolean
}

export function parseChangeReasonConfig(raw: unknown): ChangeReasonConfig | null {
  if (!raw) return null
  try {
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!cfg || !Array.isArray(cfg.fields) || cfg.fields.length === 0) return null
    return {
      fields: cfg.fields.map(String),
      reasons: Array.isArray(cfg.reasons) ? cfg.reasons.map(String).filter(Boolean) : [],
      allow_free_text: cfg.allow_free_text !== false,
      context_fields: Array.isArray(cfg.context_fields)
        ? cfg.context_fields.map(String).filter((f: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(f))
        : [],
      on_create: cfg.on_create === true
    }
  } catch {
    return null
  }
}

export class ChangeReasonRequiredError extends Error {
  statusCode = 422
  code = 'CHANGE_REASON_REQUIRED'
  violations: {
    fields_changed: string[]
    reasons: string[]
    allow_free_text: boolean
    context: Array<{ field: string; value: unknown }>
  }
  constructor(
    fieldsChanged: string[],
    cfg: ChangeReasonConfig,
    row?: Record<string, unknown> | null
  ) {
    super(`A reason is required when changing: ${fieldsChanged.join(', ')}`)
    this.name = 'ChangeReasonRequiredError'
    this.violations = {
      fields_changed: fieldsChanged,
      reasons: cfg.reasons ?? [],
      allow_free_text: cfg.allow_free_text !== false,
      context: (cfg.context_fields ?? [])
        .filter((f) => row && row[f] != null && row[f] !== '')
        .map((f) => ({ field: f, value: row?.[f] }))
    }
  }
}

export class ForbiddenError extends Error {
  constructor() {
    super('Forbidden')
    this.name = 'ForbiddenError'
  }
}

/** Deletion protection rule fired (#64) — 409 with the rule's own message. */
export class DeleteGuardError extends Error {
  statusCode = 409
  code = 'DELETE_GUARDED'
}

/** A list read the database gave up on (statement timeout): 503, try again or narrow it. */
export class ListTimeoutError extends Error {
  statusCode = 503
  code = 'LIST_TIMEOUT'

  constructor(search: boolean) {
    super(
      search
        ? 'This search took too long to finish. Try again, or search for something more specific.'
        : 'This list took too long to load. Try again, or narrow the filters.'
    )
    this.name = 'ListTimeoutError'
  }
}

export { BodyIdMismatchError }

export class ItemNotFoundError extends Error {
  /** Picked up by Fastify's default error handler so re-thrown errors return 404. */
  statusCode = 404

  constructor() {
    super('Not found')
    this.name = 'ItemNotFoundError'
  }
}

type QB = Knex.QueryBuilder
/** Most rows one list read returns; a larger (or -1) limit is cut to it and the answer says so. */
export const LIST_READ_MAX = 1000
/** LIKE patterns × searched columns one search may bind (SQL Server caps a statement near 2100). */
const SEARCH_PATTERN_BUDGET = 1200

const INTEGRATIONS_FIELD = '$integrations'

// Per-process cache of actual DB columns per table, per tenant (cloud: one process serves many
// databases). Columns do change at run time (the schema editor adds fields): every reader that
// meets an unknown name forgets the entry and looks once more, and an entry is at most
// COLUMN_CACHE_TTL_MS old. Capped so a stream of made-up table names cannot grow it unbounded.
const COLUMN_CACHE_TTL_MS = 5 * 60_000
const COLUMN_CACHE_MAX = 5_000
const columnCache = registerAppKeyed(new Map<string, { at: number; set: Set<string> }>())
const columnCacheKey = (table: string) => `${getTenantId() ?? ''}:${table}`

/** Forget one table's cached columns (this tenant) — a column added since it was read. */
export function forgetActualColumns(table: string): void {
  columnCache.delete(columnCacheKey(table))
}

export async function getActualColumns(table: string): Promise<Set<string>> {
  const key = columnCacheKey(table)
  const cached = columnCache.get(key)
  if (cached && Date.now() - cached.at < COLUMN_CACHE_TTL_MS) return cached.set
  const rows = rawRows<{ COLUMN_NAME: string }>(
    await db.raw(
      `SELECT COLUMN_NAME AS "COLUMN_NAME" FROM information_schema.columns WHERE table_name = ? AND table_schema NOT IN ('pg_catalog', 'information_schema')${catalogScope(db)}`,
      [table]
    )
  )
  const set = new Set(rows.map((r) => r.COLUMN_NAME))
  columnCache.delete(key)
  while (columnCache.size >= COLUMN_CACHE_MAX) {
    const oldest = columnCache.keys().next().value
    if (oldest === undefined) break
    columnCache.delete(oldest)
  }
  columnCache.set(key, { at: Date.now(), set })
  return set
}

/** The table's physical column named `column` (any case), through the column cache: looked up
 *  once more on a miss when the cached copy is older than 5 s (a column added since). Null when
 *  the table has no such column. */
export async function actualColumnName(table: string, column: string): Promise<string | null> {
  const want = column.toLowerCase()
  const find = (set: Set<string>) => [...set].find((c) => c.toLowerCase() === want) ?? null
  const hit = find(await getActualColumns(table))
  if (hit) return hit
  const entry = columnCache.get(columnCacheKey(table))
  if (entry && Date.now() - entry.at < 5_000) return null
  forgetActualColumns(table)
  return find(await getActualColumns(table))
}

const NON_UNICODE_TYPES = new Set(['varchar', 'char', 'text'])
const COLUMN_TYPE_TTL_MS = 60_000
const columnTypeCache = registerAppKeyed(
  new Map<string, { at: number; types: Map<string, string> }>()
)

/** Column name → lower-case DATA_TYPE, per tenant; a minute old at most, so a
 *  field added in the schema editor becomes searchable without a restart. */
async function getColumnTypes(table: string): Promise<Map<string, string>> {
  const key = `${getTenantId() ?? ''}:${table}`
  const hit = columnTypeCache.get(key)
  if (hit && Date.now() - hit.at < COLUMN_TYPE_TTL_MS) return hit.types
  const rows = rawRows<{ COLUMN_NAME: string; DATA_TYPE: string }>(
    await db.raw(
      `SELECT COLUMN_NAME AS "COLUMN_NAME", DATA_TYPE AS "DATA_TYPE" FROM information_schema.columns WHERE table_name = ? AND table_schema NOT IN ('pg_catalog', 'information_schema')${catalogScope(db)}`,
      [table]
    )
  )
  const map = new Map(rows.map((r) => [r.COLUMN_NAME, String(r.DATA_TYPE ?? '').toLowerCase()]))
  if (map.size > 0) {
    if (columnTypeCache.size >= COLUMN_CACHE_MAX) columnTypeCache.clear()
    columnTypeCache.set(key, { at: Date.now(), types: map })
  }
  return map
}

/**
 * A projection that names a column the table does not have used to reach the
 * database and come back as a 500 carrying the statement. The caller is told
 * which names are unknown instead. A name missing from the cached column set
 * is looked up once more before it is refused (a column added since).
 */
async function assertKnownFields(collection: string, fields: string[]): Promise<void> {
  if (fields.length === 0 || fields[0] === '*') return
  const lookup = async () =>
    new Set([...(await getActualColumns(collection))].map((c) => c.toLowerCase()))
  let cols = await lookup()
  // No columns at all: not a table this check can judge (a view-backed collection).
  if (cols.size === 0) return
  const missing = () =>
    fields.filter((f) => typeof f === 'string' && f !== '*' && !cols.has(f.toLowerCase()))
  if (missing().length === 0) return
  forgetActualColumns(collection)
  cols = await lookup()
  const unknown = missing()
  if (unknown.length === 0) return
  const names = unknown.map((f) => `"${f}"`).join(', ')
  throw Object.assign(
    new Error(
      `${collection} has no field ${names}${unknown.length === 1 ? '' : ' (none of these exist)'}`
    ),
    { statusCode: 400, code: 'UNKNOWN_FIELD', fields: unknown }
  )
}

/**
 * Stamp the audit `special`s a collection declares on its fields
 * (`user-created` / `date-created` on create, `user-updated` / `date-updated`
 * on update) — the same contract the schema's origin platform honoured, so an
 * imported collection's creator/created columns are populated by every write
 * path (form, REST, GraphQL, extensions) instead of staying NULL. A value the
 * caller sent explicitly wins; a field with no physical column is skipped.
 */
export async function applyAuditSpecials(
  collection: string,
  payload: Record<string, unknown>,
  user: User,
  phase: 'create' | 'update',
  callerFields: Set<string>,
  actualCols?: Set<string>
): Promise<void> {
  let fields: CMSField[]
  try {
    fields = await getFields(collection)
  } catch {
    return
  }
  const wantUser = phase === 'create' ? 'user-created' : 'user-updated'
  const wantDate = phase === 'create' ? 'date-created' : 'date-updated'
  let now: Date | null = null
  for (const f of fields) {
    const specials = f.special ?? []
    if (specials.length === 0) continue
    if (callerFields.has(f.field)) continue
    if (actualCols && !actualCols.has(f.field)) continue
    if (specials.includes(wantUser)) {
      if (phase === 'create' && payload[f.field] != null) continue
      payload[f.field] = user.id
    } else if (specials.includes(wantDate)) {
      if (phase === 'create' && payload[f.field] != null) continue
      now ??= new Date()
      payload[f.field] = now
    } else if (phase === 'create' && specials.includes('date-updated')) {
      // A new row's "changed" is its creation instant, in UTC like `created` (army 6 M3):
      // left to the column's GETDATE default it landed 5 h behind (Eastern written as UTC).
      if (payload[f.field] != null) continue
      now ??= new Date()
      payload[f.field] = now
    }
  }
}

const AUDIT_SPECIALS = ['user-created', 'date-created', 'user-updated', 'date-updated']

/**
 * Fields a non-admin never sets (create or update): the audit specials
 * (creator, created/changed stamps — creator decides who may change a record
 * in approval and who may make owner-or-creator moves), fields outside the
 * role's create/update field list and, for the caller's own payload
 * (`callerPayload`), fields the data model marks read-only (pipeline-state
 * mirrors, rollup totals). Dropped before anything reads the payload, so the
 * audit pass stamps the real values. Admins and server code without a request
 * keep them; server code that writes a read-only field on someone's behalf
 * (bulk actions, extensions) does not pass `callerPayload`.
 *
 * `options.admin_only_edit` fields drop the same way (caller payloads only) —
 * the save carries on without them. The one exception is a write from a
 * move's requirements dialog (requirement-writes.ts): on an update, `ids`
 * names the record(s) written and the server asks whether that move wants
 * exactly these values from this caller. A create has no record to ask about.
 */
export async function dropServerSetFields(
  user: User,
  collection: string,
  payload: Record<string, unknown>,
  phase: 'create' | 'update',
  req: FastifyRequest | undefined,
  callerPayload: boolean,
  ids?: Array<string | number>
): Promise<string[]> {
  if (!req || req.isAdmin) return []
  let fields: CMSField[]
  try {
    fields = await getFields(collection)
  } catch {
    return []
  }
  const byName = new Map(fields.map((f) => [f.field, f]))
  const allowed = await getAllowedFields(user, phase, collection)
  const listed = allowed && !allowed.includes('*') ? new Set(allowed) : null
  const dropped: string[] = []
  const adminOnly: string[] = []
  for (const key of Object.keys(payload)) {
    if (key.startsWith('_') || key === 'id') continue
    const f = byName.get(key)
    const audit = (f?.special ?? []).some((s) => AUDIT_SPECIALS.includes(s))
    const readonly = callerPayload && f?.readonly === true
    const adminField = callerPayload && f?.options?.admin_only_edit === true
    if (audit || readonly || (listed && !listed.has(key))) {
      delete payload[key]
      dropped.push(key)
    } else if (adminField) {
      adminOnly.push(key)
    }
  }
  if (adminOnly.length > 0) {
    // Special permission core.fields.edit_admin_only: its holder keeps admin-only fields. Every
    // other rule above (read-only, audit stamps, the role's field list) still dropped what it
    // drops, and the write is judged as them.
    const { hasPermission } = await import('./special-permissions.js')
    const { FIELDS_EDIT_ADMIN_ONLY } = await import('./core-permissions/records-workflow.js')
    let keep = await hasPermission(user, FIELDS_EDIT_ADMIN_ONLY, req).catch(() => false)
    if (!keep && phase === 'update' && ids && ids.length > 0) {
      const { requirementWriteAllowed } = await import('./requirement-writes.js')
      keep = true
      for (const id of ids) {
        if (!(await requirementWriteAllowed(req, collection, id, adminOnly))) {
          keep = false
          break
        }
      }
    }
    if (!keep) {
      for (const key of adminOnly) {
        delete payload[key]
        dropped.push(key)
      }
    }
  }
  return dropped
}

/**
 * Leading/trailing spaces typed or pasted into a single-line text input are
 * never part of the value (they leaked into record names built from it) —
 * trimmed on the caller's own payload. Multi-line, rich-text and code fields,
 * and system tables, keep what was sent.
 */
export async function trimSingleLineInputs(
  collection: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (isSystemCollection(collection)) return
  let fields: CMSField[]
  try {
    fields = await getFields(collection)
  } catch {
    return
  }
  for (const f of fields) {
    const v = payload[f.field]
    if (typeof v !== 'string' || f.interface !== 'input') continue
    if (f.type !== 'string' && f.type !== 'text') continue
    const trimmed = v.trim()
    if (trimmed !== v) payload[f.field] = trimmed
  }
}

function filterToActualColumns(payload: Record<string, unknown>, cols: Set<string>) {
  return Object.fromEntries(
    Object.entries(payload)
      .filter(([k]) => cols.has(k))
      .map(([k, v]) => [
        k,
        Array.isArray(v) || (v !== null && typeof v === 'object' && !(v instanceof Date))
          ? JSON.stringify(v)
          : v
      ])
  )
}

// ─── Row-level workspace isolation ────────────────────────────────────────────

const WORKSPACE_COLUMN = 'workspace_id'

// 60s TTL cache — workspace_id columns can be added at runtime via the data model. Per tenant,
// and capped (a collection name comes from the request path).
const wsColumnCache = registerAppKeyed(new Map<string, { exists: boolean; at: number }>())
const WS_COLUMN_TTL_MS = 60_000
const WS_COLUMN_MAX = 5_000

/** True when the collection's physical table has a `workspace_id` column. */
export async function workspaceColumnExists(collection: string): Promise<boolean> {
  const key = `${getTenantId() ?? ''}:${collection}`
  const hit = wsColumnCache.get(key)
  if (hit && Date.now() - hit.at < WS_COLUMN_TTL_MS) return hit.exists
  let exists = false
  try {
    const info = await db(collection).columnInfo()
    exists = WORKSPACE_COLUMN in info
  } catch {
    exists = false
  }
  wsColumnCache.delete(key)
  while (wsColumnCache.size >= WS_COLUMN_MAX) {
    const oldest = wsColumnCache.keys().next().value
    if (oldest === undefined) break
    wsColumnCache.delete(oldest)
  }
  wsColumnCache.set(key, { exists, at: Date.now() })
  return exists
}

/**
 * Scope a query to the active workspace. No-op when no workspaceId is passed
 * (existing callers) or when the collection has no workspace_id column.
 * Rule: rows without a workspace value belong to the default workspace — so the
 * default workspace sees NULL rows plus its own; any other workspace sees only
 * rows explicitly tagged with its id.
 *
 * Partner workspaces: the partner API (routes/partner/) calls the items service
 * with `workspaceId` undefined, so this adds nothing for a partner caller — a
 * partner workspace is not a row scope. What a partner sees is decided by the
 * partner wall (wallOnSide below, services/partner/wall.ts) at every row
 * filter site, never by this function. Left unchanged on purpose.
 */
export async function applyWorkspaceScope(
  q: QB,
  collection: string,
  workspaceId: string | undefined
): Promise<void> {
  if (!workspaceId) return
  if (!(await workspaceColumnExists(collection))) return
  const defaultId = await fetchDefaultWorkspaceId()
  const col = `${collection}.${WORKSPACE_COLUMN}`
  if (workspaceId === defaultId) {
    q.where((w) => {
      w.whereNull(col).orWhere(col, workspaceId)
    })
  } else {
    q.where(col, workspaceId)
  }
}

// ─── partner wall ────────────────────────────────────────────────────────────
// docs/superpowers/specs/2026-12-04-partner-workspaces-design.md: a partner caller reads and
// writes only the rows shared with their organisation (the wall) and only the fields of their
// workspace's view of the collection (the field view). An internal caller is untouched: every
// helper below adds nothing when the side is null.

/** How the partner wall sees one call: null = an internal caller; `caller: null` = a denied
 *  partner caller (refused, every row walled). */
type PartnerSide = { caller: PartnerCaller | null }

/** Resolved once per request (partnerWallOf memoises on the request object when there is one). */
async function partnerSideOf(user: User, req?: FastifyRequest): Promise<PartnerSide | null> {
  const wall = await partnerWallOf(user, req)
  if (wall.kind === 'internal') return null
  return { caller: wall.kind === 'partner' ? wall.caller : null }
}

/**
 * The field view a partner side holds on `collection`: NOT_ALLOWED for a denied caller,
 * NOT_FOUND when the workspace has no view of the collection. A failed config read throws as it
 * is (the partner API answers it BUSY, never with its text).
 */
async function partnerViewOn(
  side: PartnerSide,
  collection: string
): Promise<{ caller: PartnerCaller; view: PartnerCollectionView }> {
  if (!side.caller) throw new PartnerRefusal('NOT_ALLOWED')
  const view = await partnerViewFor(side.caller.workspaceId, collection)
  if (!view) throw new PartnerRefusal('NOT_FOUND')
  return { caller: side.caller, view }
}

/** A partner's field list on a collection: the role's list cut to the view's readable fields
 *  (+ id). Never null, never `*`. */
function partnerAllowedFields(view: PartnerCollectionView, role: string[] | null): string[] {
  const readable = partnerReadableFields(view)
  if (role === null || role.includes('*')) return readable
  return readable.filter((f) => f === 'id' || role.includes(f))
}

/**
 * The partner wall on `q` (partnerWallSql, services/partner/wall.ts) for a side resolved once
 * per request (not wall.ts's applyPartnerWall, which resolves the caller again): nothing for
 * an internal caller (null side), `1=0` for a denied one. `idExpr` is the
 * outer row's TABLE-QUALIFIED id (a bare `id` would bind inside the wall's subqueries; the wall
 * answers it with `1=0`); by default the collection's own, e.g. `"quotes"."id"`.
 */
async function wallOnSide(
  q: QB,
  collection: string,
  side: PartnerSide | null,
  action: 'read' | 'update' | 'delete',
  idExpr?: string
): Promise<void> {
  if (!side) return
  if (!side.caller || (!idExpr && !PARTNER_IDENT_RE.test(collection))) {
    q.whereRaw('1=0')
    return
  }
  const clause = await partnerWallSql(
    side.caller,
    collection,
    idExpr ?? `${qi(db, collection)}.${qi(db, 'id')}`,
    action
  )
  q.whereRaw(clause.sql, clause.bindings as Knex.RawBinding[])
}

/**
 * A partner's write as the record keeps it: the row read back staff side (an administrator
 * reader, no wall, no field view), the same full row a staff write's read-back gives. Everything
 * that RECORDS or BROADCASTS the write (the after-rules, rollups, the after-hooks: history,
 * revision, webhooks, watches) reads this; only the answer to the partner stays walled and cut
 * to the view. A partner's own read-back nulls the links it may not follow and drops the fields
 * outside its view, which history would otherwise take for "cleared" (a revision that, restored,
 * would clear the sharing field). No administrator role, or a failed read: the stored row.
 */
async function recordedRowOf(
  collection: string,
  id: string | number,
  workspaceId?: string
): Promise<Record<string, unknown> | null> {
  try {
    const reader = await actionWriter(null)
    if (reader) {
      const row = await readOne(reader, collection, id, workspaceId, undefined, undefined, {
        quiet: true,
        internal: true
      })
      if (row) return row as Record<string, unknown>
    }
  } catch {
    // the stored row below
  }
  const raw = (await db(collection).where({ id }).first()) as Record<string, unknown> | undefined
  return raw ?? null
}

/**
 * "Relation links outside the wall return nothing, not a bare id": every many-to-one value on
 * `rows` whose target row the partner's wall does not show (a collection with no view, another
 * organisation's row, an internal-only record) becomes null. A failed check hides the link.
 */
async function nullPartnerHiddenLinks(
  side: PartnerSide,
  collection: string,
  rows: Record<string, unknown>[],
  rels: CMSRelation[]
): Promise<void> {
  if (rows.length === 0) return
  for (const rel of rels) {
    const field = rel.many_field
    if (rel.many_collection !== collection || !field || field === 'id') continue
    const isLink = (v: unknown) => v != null && v !== '' && typeof v !== 'object'
    // A many-to-any link names its collection in a second field: it goes with the id. A row that
    // carries the collection without the id (the id field not asked for) cannot be judged, so the
    // name goes too (fail closed) — it would say what a hidden link points at.
    const discriminator = (rel as { one_collection_field?: string | null }).one_collection_field
    if (discriminator && discriminator !== field)
      for (const r of rows) if (discriminator in r && !(field in r)) r[discriminator] = null
    const values = [
      ...new Set(
        rows
          .map((r) => r[field])
          .filter(isLink)
          .map((v) => String(v))
      )
    ]
    if (values.length === 0) continue
    const seen = new Set<string>()
    const target = rel.one_collection
    if (target && PARTNER_IDENT_RE.test(target)) {
      try {
        for (let i = 0; i < values.length; i += 500) {
          const q = db(target)
            .select(`${target}.id as id`)
            .whereIn(`${target}.id`, values.slice(i, i + 500))
          await wallOnSide(q, target, side, 'read')
          for (const r of (await q) as Array<{ id: unknown }>) seen.add(String(r.id).toLowerCase())
        }
      } catch {
        seen.clear()
      }
    }
    for (const r of rows)
      if (isLink(r[field]) && !seen.has(String(r[field]).toLowerCase())) {
        r[field] = null
        if (discriminator && discriminator in r) r[discriminator] = null
      }
  }
}

/** The last word on a partner's rows, after every hook: only the view's readable fields (+ id)
 *  leave the items service — a hook or a later pass that added a key never reaches a partner. */
function cutToPartnerView(view: PartnerCollectionView, rows: unknown[]): void {
  const keep = new Set(partnerReadableFields(view))
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    for (const k of Object.keys(row)) if (!keep.has(k)) delete (row as Record<string, unknown>)[k]
  }
}

// ─── JSON helper ─────────────────────────────────────────────────────────────

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

// ─── Computed field evaluation ────────────────────────────────────────────────

/**
 * Safely evaluate a formula string with the item object as context.
 * Returns null on any error.
 */
function evalFormula(formula: string, item: Record<string, unknown>): unknown {
  try {
    // expr-eval's Value type is narrower than Record<string,unknown> but handles nested objects fine at runtime
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = _exprParser.evaluate(formula, { item, ...formulaSnapshot().constants } as any)
    // NaN means a field reference resolved to undefined (e.g. missing field in payload).
    // Treat as formula failure so we don't overwrite a valid client value with NaN,
    // which tedious rejects as "Invalid number" for numeric columns.
    if (typeof result === 'number' && isNaN(result)) return null
    return result
  } catch {
    return null
  }
}

interface ComputedFieldRow {
  field: string
  computed_formula: string | null
  computed_type: string | null
  computed_store: boolean | number
  type?: string | null
  options?: unknown
}

/**
 * The decimal places a read-computed number is rounded to (army 5 b03-N10:
 * forecast_left = requisition_amount - forecast_total read 101.50999999999999 in the
 * API and in mail). A decimal / currency field: its `precision` (or `digits` /
 * `decimals`) option, else 2. A float only when it says so or is a currency.
 * Anything else (integers, text, a float with no format) is left as computed.
 */
export function readComputedScale(f: { type?: string | null; options?: unknown }): number | null {
  const opts = ((f.options && typeof f.options === 'object'
    ? f.options
    : parseJson<Record<string, unknown>>(f.options as string)) ?? {}) as Record<string, unknown>
  const explicit = [opts.precision, opts.digits, opts.decimals].find(
    (v) => v !== null && v !== undefined && v !== '' && Number.isInteger(Number(v))
  )
  const scale = explicit === undefined ? null : Math.min(15, Math.max(0, Number(explicit)))
  const type = String(f.type ?? '').toLowerCase()
  const currency = opts.format === 'currency' || type === 'currency' || type === 'money'
  if (type === 'decimal' || type === 'numeric' || currency) return scale ?? 2
  if (type === 'float' || type === 'double' || type === 'real') return scale
  return null
}

/**
 * Load computed fields for a collection from the DB.
 * Returns only rows that have a non-null computed_formula.
 */
async function getComputedFields(collection: string): Promise<ComputedFieldRow[]> {
  refreshFormulaSnapshot()
  try {
    const rows = (await db('nivaro_fields')
      .where({ collection })
      .whereNotNull('computed_formula')
      .select(
        'field',
        'computed_formula',
        'computed_type',
        'computed_store',
        'type',
        'options'
      )) as ComputedFieldRow[]
    return rows
  } catch {
    // Column may not exist yet before migration runs — non-fatal.
    return []
  }
}

/**
 * Apply read-time computed fields to an array of item objects.
 * Mutates each item in place. Exported for readers that fetch rows
 * outside readItems (the mail record card) and still owe virtual fields
 * their value.
 */
export async function applyReadComputedFields(
  collection: string,
  items: Record<string, unknown>[],
  requestedFields?: string[]
): Promise<void> {
  if (!items.length) return
  const fields = await getComputedFields(collection)
  // Explicit fields= requests only compute what was asked for — a virtual rollup
  // costs one aggregate query PER ROW, and pickers fetching `fields=id,<label>`
  // must not pay for rollups they never render (workflows list read was 14s).
  const wanted = (f: { field: string }) => !requestedFields || requestedFields.includes(f.field)
  const readFields = fields.filter(
    (f) => f.computed_type === 'read' && f.computed_formula && wanted(f)
  )
  const rollupFields = fields.filter(
    (f) => f.computed_type === 'rollup' && f.computed_formula && wanted(f)
  )
  if (!readFields.length && !rollupFields.length) return

  const scales = readFields.map((f) => readComputedScale(f))
  for (const item of items) {
    readFields.forEach((f, i) => {
      const v = evalFormula(f.computed_formula as string, item)
      const scale = scales[i]
      item[f.field] =
        scale != null && typeof v === 'number' && Number.isFinite(v) ? roundToScale(v, scale) : v
    })
  }

  // Virtual rollups aggregate related rows — batched per FIELD across the
  // page (one grouped read per source), not per item. Fields with
  // computed_store are written at write time and already sit on the row —
  // recomputing them here would be redundant and defeats the point of storing.
  for (const f of rollupFields) {
    if (f.computed_store === true || f.computed_store === 1) continue
    const cfg = parseRollupFormula(f.computed_formula as string)
    if (!cfg) {
      for (const item of items) item[f.field] = null
      continue
    }
    // A parent the rollup does not apply to keeps whatever the row holds.
    const targets = cfg.parent_filter
      ? items.filter((item) => matchesParentFilter(item, cfg.parent_filter))
      : items
    if (targets.length === 0) continue
    const totals = await computeRollupTotalBatch(
      cfg,
      targets.map((item) => item.id),
      collection
    )
    for (const item of targets) item[f.field] = totals.get(String(item.id)) ?? null
  }
}

/**
 * Virtual fields in an explicit projection.
 *
 * A read-computed formula or a virtual rollup has no column. Named in
 * `fields=` it used to reach the SELECT and fail with "Invalid column name" —
 * on list reads, on single reads, and for any role whose policy field list
 * names one. Here the virtual names leave the SELECT, the columns their
 * formulas read join it, and the caller computes them after the read exactly
 * as a `*` read does. `extras` are the inputs that were added only for the
 * computation; they are removed from the rows before they are returned.
 */
async function splitVirtualFields(
  collection: string,
  select: string[]
): Promise<{ select: string[]; requested: string[] | undefined; extras: string[] }> {
  if (select[0] === '*' || select.length === 0) {
    return { select, requested: undefined, extras: [] }
  }
  const computed = (await getComputedFields(collection)).filter(
    (f) =>
      (f.computed_type === 'read' || f.computed_type === 'rollup') &&
      !(f.computed_store === true || f.computed_store === 1)
  )
  if (computed.length === 0) return { select, requested: select, extras: [] }
  const byName = new Map(computed.map((f) => [f.field, f]))
  if (!select.some((f) => byName.has(f))) return { select, requested: select, extras: [] }
  const physical = await getActualColumns(collection)
  const virtual = select.filter((f) => byName.has(f) && !physical.has(f))
  if (virtual.length === 0) return { select, requested: select, extras: [] }

  const kept = select.filter((f) => !virtual.includes(f))
  const have = new Set(kept)
  const extras: string[] = []
  const need = (col: string) => {
    if (!physical.has(col) || have.has(col)) return
    have.add(col)
    extras.push(col)
  }
  for (const name of virtual) {
    const f = byName.get(name) as ComputedFieldRow
    const formula = String(f.computed_formula ?? '')
    if (f.computed_type === 'read') {
      for (const m of formula.matchAll(/\bitem\.([A-Za-z_][A-Za-z0-9_]*)/g)) need(m[1])
    } else {
      need('id')
      const cfg = parseRollupFormula(formula)
      for (const k of Object.keys(cfg?.parent_filter ?? {})) need(k)
    }
  }
  return { select: [...kept, ...extras], requested: select, extras }
}

/**
 * The computed fields a read may fill in, judged by the caller's field list.
 * `requested` undefined means a `*` read, which computes every virtual field —
 * for a field-limited caller that must be the fields its policy lists, never
 * all of them: a `*` read by a role allowed only `id,name` returned every
 * virtual rollup and read formula of the collection (army 5 b10, vendors
 * `po_total` / `unbilled_total`, divisions `test`).
 */
function computedFieldsFor(
  requested: string[] | undefined,
  allowedFields: string[] | null
): string[] | undefined {
  if (allowedFields === null || allowedFields.includes('*')) return requested
  return (requested ?? allowedFields).filter((f) => allowedFields.includes(f))
}

function dropExtras(rows: Record<string, unknown>[], extras: string[]): void {
  if (extras.length === 0) return
  for (const row of rows) for (const k of extras) delete row[k]
}

/**
 * Apply write-time computed fields.
 * Evaluates each formula with `context` (full merged record) and writes the result
 * directly into `payload` for stored fields (computed_store=true).
 * `context` should be the merged { ...previousData, ...payload } so formulas can
 * read existing field values even when they are not in the incoming payload.
 */
export async function applyWriteComputedFields(
  collection: string,
  payload: Record<string, unknown>,
  context?: Record<string, unknown>,
  opts?: {
    previous?: Record<string, unknown> | null
    /** rt9 #10: collects why a stored value re-derived on an UPDATE (services/derived-causes.ts). */
    derived?: DerivedNote[]
  }
): Promise<void> {
  const fields = await getComputedFields(collection)
  const writeFields = fields.filter((f) => f.computed_type === 'write' && f.computed_formula)

  // Lookup fields (#349): computed_type 'lookup', computed_formula JSON
  // {fk_field, source_field} — when the FK is present in the write (set or
  // changed), copy the target record's source_field into this column. A
  // write-time snapshot, deliberately not live: the copied value records
  // what the target said WHEN the link was made (price-at-order semantics).
  // A null/cleared FK clears the copy. Failures never block the write.
  const lookupFields = fields.filter((f) => f.computed_type === 'lookup' && f.computed_formula)
  for (const f of lookupFields) {
    try {
      const cfg = JSON.parse(f.computed_formula as string) as {
        fk_field?: string
        source_field?: string
      }
      if (!cfg?.fk_field || !cfg?.source_field) continue
      if (!(cfg.fk_field in payload)) continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.source_field)) continue
      const fkVal = payload[cfg.fk_field]
      if (fkVal === null || fkVal === undefined || fkVal === '') {
        payload[f.field] = null
        continue
      }
      const rel = (await getRelsForCollection(collection)).find(
        (r) => r.many_collection === collection && r.many_field === cfg.fk_field && r.one_collection
      )
      if (!rel?.one_collection) continue
      const target = await db(rel.one_collection)
        .where({ id: fkVal })
        .select(cfg.source_field)
        .first()
      if (target && cfg.source_field in target) {
        payload[f.field] = target[cfg.source_field]
        if (opts?.derived && opts.previous)
          opts.derived.push({
            field: f.field,
            kind: 'lookup',
            from: opts.previous[f.field],
            to: payload[f.field],
            inputs: [
              { collection, field: cfg.fk_field },
              { collection: rel.one_collection, field: cfg.source_field, item: String(fkVal) }
            ]
          })
      }
    } catch {
      // bad config or unreadable target — leave the column alone
    }
  }

  if (!writeFields.length) return

  const evalCtx = context ?? payload
  for (const f of writeFields) {
    const store = f.computed_store === true || f.computed_store === 1
    // On an update, a formula re-derives only when the payload CHANGES one of
    // its inputs (lib/write-formula.ts). A stored value that does not equal
    // the formula — a legacy line loaded as production holds it — survives
    // unrelated edits (Rob, 2026-10-12, reinstating 9a713028).
    if (
      opts?.previous &&
      !shouldRecomputeWriteField(f.computed_formula as string, payload, opts.previous)
    ) {
      // The STORED value holds — never a caller-supplied one. A write-computed
      // column is not directly writable; before this rule the formula always
      // overwrote what the caller sent, so drop it rather than let it land.
      delete payload[f.field]
      continue
    }
    // Only write to payload when computed_store=true.
    // Skip overwrite when result is null (formula failure) to preserve any client-provided value.
    const result = evalFormula(f.computed_formula as string, evalCtx)
    if (store && result !== null) {
      payload[f.field] = result
      if (opts?.derived && opts.previous) {
        const prev = opts.previous
        opts.derived.push({
          field: f.field,
          kind: 'computed',
          from: prev[f.field],
          to: result,
          inputs: writeFormulaInputs(f.computed_formula as string)
            .filter((k) => k in payload && !sameFormulaInput(payload[k], prev[k]))
            .map((k) => ({ collection, field: k }))
        })
      }
    }
  }
}

// ─── Rule evaluation ───────────────────────────────────────────────────────────

interface RuleCondition {
  field: string
  op: string
  value: unknown
}

interface RuleAction {
  type: string
  field?: string
  value?: unknown
}

function conditionsMatch(conditions: RuleCondition[], data: Record<string, unknown>): boolean {
  if (!conditions.length) return true
  return conditions.every((c) => {
    const val = data[c.field]
    switch (c.op) {
      case 'eq':
        // biome-ignore lint/suspicious/noDoubleEquals: loose compare intended for rule matching
        return val == c.value
      case 'ne':
        // biome-ignore lint/suspicious/noDoubleEquals: loose compare intended for rule matching
        return val != c.value
      case 'lt':
        return Number(val) < Number(c.value)
      case 'gt':
        return Number(val) > Number(c.value)
      case 'lte':
        return Number(val) <= Number(c.value)
      case 'gte':
        return Number(val) >= Number(c.value)
      case 'contains':
        return String(val).includes(String(c.value))
      case 'in':
        return Array.isArray(c.value) && (c.value as unknown[]).includes(val)
      default:
        return true
    }
  })
}

/**
 * Evaluate stored rules for a collection + trigger. `set_field` actions mutate
 * `payload` in place when the trigger is a "before" phase. Non-fatal on error.
 */
async function evaluateRules(
  collection: string,
  trigger: string,
  payload: Record<string, unknown>,
  previousData?: Record<string, unknown>
): Promise<void> {
  let rules: Array<{ conditions: string | null; actions: string | null }>
  try {
    rules = (await db('nivaro_rules')
      .where({ collection, trigger, enabled: true })
      .orderBy('sort')
      .select('*')) as Array<{ conditions: string | null; actions: string | null }>
  } catch {
    // Rules table may not exist yet — non-fatal.
    return
  }

  for (const rule of rules) {
    const conditions = parseJson<RuleCondition[]>(rule.conditions) ?? []
    const actions = parseJson<RuleAction[]>(rule.actions) ?? []

    const data = trigger.startsWith('before') ? payload : (previousData ?? payload)
    if (!conditionsMatch(conditions, data)) continue

    for (const action of actions) {
      if (action.type === 'set_field' && action.field && trigger.startsWith('before')) {
        payload[action.field] = action.value
      }
      // 'reject' and 'notify' handled separately
    }
  }
}

// ─── Field rules ───────────────────────────────────────────────────────────────

/**
 * Apply per-collection field rules to a payload. Lightweight inline field
 * defaults: when a trigger field matches a condition, set/clear a target field.
 * Mutates `payload` in place. Non-fatal on error.
 *
 * When `changedField` is provided, only rules triggered by that field are
 * evaluated (used for real-time evaluation in the item editor). When omitted,
 * all active rules whose trigger field is present in the payload are evaluated
 * (used on save).
 */
async function applyDatetimeAutoFields(
  collection: string,
  payload: Record<string, unknown>,
  event: 'on_create' | 'on_update'
): Promise<void> {
  const fields = (await db('nivaro_fields')
    .where({ collection })
    .whereNotNull('options')
    .select('field', 'options')) as Array<{ field: string; options: string | null }>

  const now = new Date().toISOString()
  for (const f of fields) {
    try {
      const opts = JSON.parse(f.options ?? '{}') as Record<string, unknown>
      if (opts[event] === 'now') payload[f.field] = now
    } catch {
      /* malformed options — skip */
    }
  }
}

export async function applyFieldRules(
  collection: string,
  payload: Record<string, unknown>,
  changedField?: string,
  opts?: { callerFields?: ReadonlySet<string>; previous?: Record<string, unknown> | null }
): Promise<void> {
  let triggerFields: string[]
  try {
    if (changedField) {
      triggerFields = [changedField]
    } else {
      // NOT .distinct().pluck(): on mssql that compiles to
      // `SELECT DISTINCT x, x … ORDER BY sort`, which SQL Server rejects
      // ("ORDER BY items must appear in the select list") — and the catch below
      // then silently disabled every server-side field rule. Dedupe in JS.
      const rows = (await db('nivaro_field_rules')
        .where({ collection, is_active: true })
        .orderBy('sort')
        .select('trigger_field')) as Array<{ trigger_field: string }>
      triggerFields = [...new Set(rows.map((r) => String(r.trigger_field)))].filter(
        (f) => f in payload
      )
    }
  } catch {
    // Table may not exist yet before migration runs — non-fatal.
    return
  }

  // Delegates static set/clear matching and dynamic (set_lookup/set_from_trigger)
  // + only_when_empty resolution to the shared engine used by POST /field-rules/evaluate.
  // `keep` = targets the CALLER sent with a value (never one an earlier step —
  // a cross-record default — wrote into the payload): a fill-only set_lookup
  // never overwrites them. `context` = the stored row on an update, for a
  // lookup's `from_field` the PATCH did not carry.
  const keep = new Set(
    [...(opts?.callerFields ?? [])].filter((k) => {
      const v = payload[k]
      return !(v == null || v === '' || (Array.isArray(v) && v.length === 0))
    })
  )
  const previous = opts?.previous ?? undefined
  for (const triggerField of triggerFields) {
    if (!(triggerField in payload)) continue
    const updates = await evaluateRulesForTrigger(
      db,
      collection,
      triggerField,
      payload[triggerField],
      payload,
      undefined,
      undefined,
      { keep, context: previous }
    )
    Object.assign(payload, updates)
  }
}

// ─── Inherited field values (tree collections) ───────────────────────────────

// 60s TTL cache of inheritable field names per collection — keeps the read
// path at zero extra queries for collections without inheritable fields.
const inheritableFieldsCache = registerAppKeyed(new Map<string, { fields: string[]; at: number }>())
const INHERITABLE_TTL_MS = 60_000

async function getInheritableFields(collection: string): Promise<string[]> {
  const key = columnCacheKey(collection)
  const hit = inheritableFieldsCache.get(key)
  if (hit && Date.now() - hit.at < INHERITABLE_TTL_MS) return hit.fields
  let fields: string[] = []
  try {
    fields = (await db('nivaro_fields')
      .where({ collection, is_inheritable: true })
      .pluck('field')) as string[]
  } catch {
    // Column may not exist before migration 059 — feature inactive.
    fields = []
  }
  inheritableFieldsCache.set(key, { fields, at: Date.now() })
  return fields
}

function isEmptyValue(v: unknown): boolean {
  return v == null || v === ''
}

/**
 * Fill null/empty inheritable fields from the nearest ancestor in the
 * collection's tree. Runs after decryption and before computed fields so
 * formulas see the effective (inherited) values.
 *
 * Each row that inherits anything gets a sidecar `_inherited` map:
 *   `{ <field>: <ancestorId> }`
 * so the UI can render an "inherited from" / override indicator. Rows where
 * every inheritable field has its own value carry no sidecar.
 *
 * Ancestor resolution: when the tree config maintains a path column, ancestor
 * ids are parsed straight from `path` and all ancestor rows are fetched with
 * a single whereIn. Otherwise a per-row recursive CTE (depth-capped at 100)
 * is used. Zero cost when the collection has no inheritable fields or no
 * tree config.
 */
async function applyInheritedFields(
  collection: string,
  items: Record<string, unknown>[],
  /** The caller's field list: a field outside it is never filled from an ancestor. */
  allowedFields: string[] | null = null
): Promise<void> {
  if (!items.length) return

  const fields = (await getInheritableFields(collection)).filter(
    (f) => allowedFields === null || allowedFields.includes('*') || allowedFields.includes(f)
  )
  if (!fields.length) return

  let config: TreeConfig | null = null
  try {
    config = await getTreeConfig(collection)
  } catch {
    return
  }
  if (!config) return

  const needy = items.filter((it) => it.id != null && fields.some((f) => isEmptyValue(it[f])))
  if (!needy.length) return

  const usePath = isPathMaintained(config)

  // Per-item ancestor id chain, nearest ancestor first (self excluded)
  const chains = new Map<unknown, string[]>()
  // Ancestor rows keyed by String(id) — filled from whereIn batch and/or CTE rows
  const ancestorRows = new Map<string, Record<string, unknown>>()
  const pathAncestorIds = new Set<string>()

  for (const item of needy) {
    const p = item.path
    if (usePath && typeof p === 'string' && p.startsWith('/')) {
      const parts = p.split('/').filter(Boolean)
      parts.pop() // drop self
      parts.reverse() // nearest ancestor first
      chains.set(item.id, parts)
      for (const a of parts) pathAncestorIds.add(a)
    } else {
      // CTE fallback — getAncestors returns full ancestor rows (root-first,
      // self last) so no second fetch is needed for these.
      try {
        const ancestors = await getAncestors(config, item.id)
        const others = ancestors.filter((n) => String(n.id) !== String(item.id))
        chains.set(item.id, others.map((n) => String(n.id)).reverse())
        for (const row of others) {
          if (!ancestorRows.has(String(row.id))) {
            ancestorRows.set(String(row.id), await decryptItemFields(collection, { ...row }))
          }
        }
      } catch {
        chains.set(item.id, [])
      }
    }
  }

  // Single batched fetch for all path-derived ancestor ids
  if (pathAncestorIds.size) {
    const missing = [...pathAncestorIds].filter((id) => !ancestorRows.has(id))
    if (missing.length) {
      const rows = (await db(collection).whereIn('id', missing)) as Record<string, unknown>[]
      for (const row of rows) {
        ancestorRows.set(String(row.id), await decryptItemFields(collection, row))
      }
    }
  }

  for (const item of needy) {
    const chain = chains.get(item.id) ?? []
    if (!chain.length) continue

    let inherited: Record<string, unknown> | null = null
    for (const f of fields) {
      if (!isEmptyValue(item[f])) continue
      for (const ancestorId of chain) {
        const row = ancestorRows.get(ancestorId)
        if (!row) continue
        const v = row[f]
        if (!isEmptyValue(v)) {
          item[f] = v
          if (!inherited) inherited = {}
          inherited[f] = row.id ?? ancestorId
          break
        }
      }
    }
    if (inherited) item._inherited = inherited
  }
}

// ─── Relation helpers ─────────────────────────────────────────────────────────

/** Cache of relations per collection to avoid redundant DB calls within a request */
/** Per-process read-log throttle: one 'read' row per user/record/hour. */
const readLogThrottle = registerAppKeyed(new Map<string, number>())
/**
 * Relations per collection, filled during a read. List reads empty it as they start; a single-
 * record read does not, so a schema change (clearMetadataCache: a renamed table, a new or removed
 * relation) empties it here — the expansion of a renamed table's M2O read the old name until a
 * list read happened to run.
 */
function relationGeneration(): number {
  try {
    return metadataGeneration()
  } catch {
    return 0 // a test double of collections.js without it
  }
}
/** Relations per collection, per app (Hub phase 6 Task 22): two apps of a shared deployment
 *  hold the same collection names with different relations, so every key names the app. */
class RelationCache extends Map<string, CMSRelation[]> {
  private gen = relationGeneration()
  private fresh(): void {
    const g = relationGeneration()
    if (g === this.gen) return
    this.gen = g
    super.clear()
  }
  private k(key: string): string {
    return `${getTenantId() ?? ''}\u0000${key}`
  }
  override get(key: string): CMSRelation[] | undefined {
    this.fresh()
    return super.get(this.k(key))
  }
  override has(key: string): boolean {
    this.fresh()
    return super.has(this.k(key))
  }
  override set(key: string, value: CMSRelation[]): this {
    return super.set(this.k(key), value)
  }
  override delete(key: string): boolean {
    return super.delete(this.k(key))
  }
}
const relCache = registerAppKeyed(new RelationCache())

/** A collection's relations, minus any whose table (a junction, a related
 *  collection) does not exist — nivaro_relations is a claim, not truth. A
 *  deep field or M2M expansion through a missing junction is left out instead
 *  of failing the whole read with "Invalid object name". */
async function getRelations(collection: string): Promise<CMSRelation[]> {
  const registered = await getRegisteredRelations(collection)
  const live = await liveRelations(registered)
  const key = `${getTenantId() ?? ''}:${collection}`
  if (live.length === registered.length) unbuiltAliases.delete(key)
  else {
    const kept = new Set(live)
    const gone = registered
      .filter((r) => !kept.has(r) && r.one_collection === collection && r.one_field)
      .map((r) => String(r.one_field))
    if (unbuiltAliases.size >= 2000) unbuiltAliases.clear()
    unbuiltAliases.set(key, new Set(gone))
  }
  return live
}

/** `<tenant>:<collection>` → to-many alias fields whose relation runs through
 *  a table that does not exist (getRelations dropped it). */
const unbuiltAliases = registerAppKeyed(new Map<string, Set<string>>())

/** A requested field list minus aliases whose relation has no table: such a
 *  field reads as absent rather than refusing the read as an unknown field. */
async function withoutUnbuiltAliases(
  collection: string,
  split: { direct: string[]; nested: Record<string, string[]> }
): Promise<{ direct: string[]; nested: Record<string, string[]> }> {
  await getRelsForCollection(collection)
  const gone = unbuiltAliases.get(`${getTenantId() ?? ''}:${collection}`)
  if (!gone || gone.size === 0) return split
  return {
    direct: split.direct.filter((f) => !gone.has(f)),
    nested: Object.fromEntries(Object.entries(split.nested).filter(([k]) => !gone.has(k)))
  }
}

/**
 * A deep `fields=` path whose middle segment is neither a relation nor a column of the
 * collection it sits on (`project.division.short_name` where projects has no `division`)
 * reached SQL as a column and answered 500 with the driver's text (army 6 N2). Refused as
 * 400 UNKNOWN_FIELD naming the path. Only many-to-one hops are followed (the expansion that
 * selects columns); a to-many alias, an M2A, `*`, a `$` projection or a real column ends the
 * check and is left to the expansion exactly as before.
 */
export async function assertFieldPathsExist(
  collection: string,
  fields: string[] | undefined,
  readableFields?: (collection: string) => Promise<string[] | null>
): Promise<void> {
  if (!Array.isArray(fields)) return
  for (const f of fields) {
    if (typeof f !== 'string' || !f.includes('.')) continue
    const segs = f.split('.')
    let current = collection
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i]
      if (!seg || seg.includes('*') || seg.startsWith('$')) break
      // A name outside the caller's field list is dropped by the projection
      // whether it exists or not: judging it here answered 400 for a made-up
      // name and 200 for a hidden real one — a schema oracle (army9 b10).
      if (readableFields) {
        const allowed = await readableFields(current)
        if (
          allowed !== null &&
          !allowed.includes('*') &&
          !allowed.some((a) => a.toLowerCase() === seg.toLowerCase())
        )
          break
      }
      const rels = await getRelsForCollection(current)
      const m2o = rels.find(
        (r) => r.many_collection === current && r.many_field === seg && r.one_collection
      )
      if (m2o?.one_collection) {
        current = m2o.one_collection
        continue
      }
      const k = seg.toLowerCase()
      const cur = current.toLowerCase()
      const relationNamed = rels.some(
        (r) =>
          ((r.many_collection ?? '').toLowerCase() === cur &&
            (r.many_field ?? '').toLowerCase() === k) ||
          ((r.one_collection ?? '').toLowerCase() === cur &&
            (r.one_field ?? '').toLowerCase() === k)
      )
      if (relationNamed) break
      if (unbuiltAliases.get(`${getTenantId() ?? ''}:${current}`)?.has(seg)) break
      const cols = await getActualColumns(current)
      if ([...cols].some((c) => c.toLowerCase() === k)) break
      const path = segs.slice(0, i + 1).join('.')
      throw Object.assign(new Error(`Unknown field ${path}`), {
        statusCode: 400,
        code: 'UNKNOWN_FIELD',
        fields: [path]
      })
    }
  }
}

async function getRelsForCollection(collection: string): Promise<CMSRelation[]> {
  const cached = relCache.get(collection)
  if (cached) return cached
  const rels = await getRelations(collection)
  relCache.set(collection, rels)
  return rels
}

/**
 * rt-fix C (M3): a row written back OUTSIDE the items service (trash restore — called by the
 * Trash page, activity undo, Ask AI plan undo, MCP rollback and merge undo) tells the same
 * records a create would: the parents it points at (`$related`, so their line grids, child
 * summaries and totals re-read) and, for a junction row, the parent's many-to-many field.
 * Never throws.
 */
export async function announceRowCameBack(
  collection: string,
  id: string | number,
  row: Record<string, unknown>
): Promise<void> {
  try {
    await broadcastJunctionParents(undefined, collection, [row])
    await announceForeignAspects(collection, id, [row])
  } catch {
    /* a notice never breaks a write */
  }
}

/**
 * A junction row's write is a change of its PARENT's many-to-many field
 * (a workflow's Zones, Funding Years, Files): an open parent record hears
 * only its own collection's events, so it is told too — the alias name as
 * the changed field, ids only (army v3: a Zone change by someone else never
 * reached an open record, and Duplicate copied the stale Zone).
 */
async function broadcastJunctionParents(
  req: FastifyRequest | undefined,
  collection: string,
  rows: Array<Record<string, unknown> | null | undefined>
): Promise<void> {
  const rels = await getRelsForCollection(collection).catch(() => [] as CMSRelation[])
  const legs = rels.filter(
    (r) => r.many_collection === collection && r.junction_field && r.one_collection && r.one_field
  )
  if (legs.length === 0) return
  const sent = new Set<string>()
  for (const leg of legs) {
    // `$related` (and `$files` for a file junction) rides along, so the parent's open page
    // refreshes its link lists and Files panel, not just the record row (realtime 3 / 18).
    const aspects = junctionParentAspects(collection, leg, rels)
    for (const row of rows) {
      const parent = row?.[leg.many_field]
      if (parent == null || parent === '' || typeof parent === 'object') continue
      const key = `${leg.one_collection}\u0001${String(parent)}\u0001${leg.one_field}`
      if (sent.has(key)) continue
      sent.add(key)
      broadcastCollectionUpdate(req?.server?.io, leg.one_collection as string, String(parent), {
        action: 'update',
        changed_fields: [leg.one_field as string, ...aspects]
      })
    }
  }
}

/**
 * Realtime 18 / 3 — after a committed write: the records this row points at hear `$related`
 * (both parents on an FK move), the records it is linked to through a junction hear it too (an
 * update with column changes only), and a changed file field says `$files` on the record itself.
 * Coalesced and capped in services/related-announce.ts. Never throws.
 */
async function announceForeignAspects(
  collection: string,
  id: string | number,
  rows: Array<Record<string, unknown> | null | undefined>,
  opts: { changedFields?: string[]; forward?: boolean } = {}
): Promise<void> {
  try {
    const rels = await getRelsForCollection(collection).catch(() => [] as CMSRelation[])
    if (rels.length === 0) return
    announceRelatedParents(collection, rels, rows)
    if (opts.forward) announceJunctionLinkedParents(collection, rels, [id])
    const changed = opts.changedFields ?? []
    if (changed.length > 0) {
      const files = fileFieldsOf(collection, rels)
      if (changed.some((f) => files.has(f))) queueForeignAspect(collection, id, '$files')
    }
  } catch {
    /* a notice never breaks a write */
  }
}

function clearRelCache() {
  relCache.clear()
}

/**
 * Split a fields array into direct column names and a nested expansion map.
 * e.g. ['id', 'name', 'category.name', 'category.id', 'project.*']
 *   → { direct: ['id', 'name', 'category', 'project'], nested: { category: ['name', 'id'], project: ['*'] } }
 * Wildcard parent '*' collects sub-fields for "expand all M2O relations".
 */
function parseFieldExpansion(fields: string[]): {
  direct: string[]
  nested: Record<string, string[]>
} {
  const direct = new Set<string>()
  const nested: Record<string, string[]> = {}
  for (const f of fields) {
    if (f === '*') {
      direct.add('*')
      continue
    }
    const dot = f.indexOf('.')
    if (dot === -1) {
      direct.add(f)
    } else {
      const parent = f.slice(0, dot)
      const rest = f.slice(dot + 1)
      if (parent !== '*') direct.add(parent) // keep FK column in SELECT
      nested[parent] = nested[parent] ?? []
      nested[parent].push(rest)
    }
  }
  return { direct: [...direct], nested }
}

/**
 * Recursively expand M2O relations in-place on an items array.
 * Depth-capped at 5 to prevent runaway recursion.
 * Applies full authorization for each expanded collection:
 *   - collection-level can() check
 *   - column-level getAllowedFields() filtering
 *   - SYSTEM_SENSITIVE column stripping
 *   - workspace scope
 *   - row-level security (row_filter)
 */
async function expandRelations(
  user: User,
  items: Record<string, unknown>[],
  collection: string,
  nested: Record<string, string[]>,
  depth: number,
  workspaceId?: string,
  /** #2444 — a list page: flat M2O expansions may reuse cached display-label rows. */
  listRead = false,
  /** The caller's partner side as the read resolved it (undefined = resolve it here). */
  partnerSide?: PartnerSide | null
): Promise<void> {
  if (depth > 4 || items.length === 0 || Object.keys(nested).length === 0) return

  const rels = await getRelsForCollection(collection)
  const partner = partnerSide !== undefined ? partnerSide : await partnerSideOf(user)

  // Resolve wildcard parent: expand ALL M2O relations for this collection
  const expandEntries = Object.entries(nested).filter(([k]) => k !== '*')
  if ('*' in nested) {
    const wildcardSubs = nested['*']
    for (const r of rels) {
      // A junction's own legs are M2O from the junction (junction_field only
      // marks the pairing — gotchas: never filter it out for M2O legs).
      if (r.many_collection === collection && r.many_field) {
        const f = r.many_field
        if (!expandEntries.find(([k]) => k === f)) {
          expandEntries.push([f, wildcardSubs])
        }
      }
    }
  }

  for (const [fieldName, subFields] of expandEntries) {
    const rel = rels.find((r) => r.many_collection === collection && r.many_field === fieldName)
    if (!rel?.one_collection) continue

    const relCollection = rel.one_collection

    // Collection-level permission check
    const [allowed, roleRelFields, rowFilter] = await Promise.all([
      can(user, 'read', relCollection),
      getAllowedFields(user, 'read', relCollection),
      getRowFilter(user, 'read', relCollection)
    ])
    // A partner reads the related record through its own field view, behind the wall; a link
    // to a collection with no view (or one the role may not read) comes back as nothing.
    const relView = partner?.caller
      ? await partnerViewFor(partner.caller.workspaceId, relCollection).catch(() => null)
      : null
    if (partner && (!allowed || !relView)) {
      for (const item of items) if (item[fieldName] != null) item[fieldName] = null
      continue
    }
    if (!allowed) continue
    const relAllowedFields = relView ? partnerAllowedFields(relView, roleRelFields) : roleRelFields

    // Collect unique FK values
    const fkSet = new Set<string>()
    for (const item of items) {
      const v = item[fieldName]
      if (v != null && v !== '') fkSet.add(String(v))
    }
    if (fkSet.size === 0) continue

    const { direct: subDirect0, nested: subNested } = await withoutUnbuiltAliases(
      relCollection,
      parseFieldExpansion(subFields)
    )

    // `related.$state` — a projection, not a column. Out before selectCols is
    // built; 'id' is always selected below, which is all the attach needs.
    const subState = splitStateField(subDirect0)
    const subInstance = splitInstanceField(subState.fields, subNested)
    let subDirect = subInstance.fields
    delete subNested[STATE_FIELD]

    // To-many aliases on the related record (`project.lines.amount`,
    // `request.internal_contact.*`) — read after the batch, as the caller.
    const subPlanned = await planToMany(
      relCollection,
      await getRelsForCollection(relCollection),
      subNested
    )
    for (const plan of subPlanned) {
      delete subNested[plan.alias]
      subDirect = subDirect.filter((f) => f !== plan.alias)
    }
    if (subPlanned.length > 0 && subDirect.length === 0) subDirect = ['id']
    // The relation name is a field of the related collection: a read policy
    // whose field list leaves it out reads none of its rows.
    const subToMany = subPlanned.filter((p) => aliasReadable(p.alias, relAllowedFields))

    // Column-level permission filtering
    let selectCols: string[] =
      relAllowedFields === null
        ? subDirect[0] === '*'
          ? ['*']
          : [...new Set(['id', ...subDirect])]
        : subDirect[0] === '*'
          ? [...new Set(['id', ...relAllowedFields])]
          : [...new Set(['id', ...subDirect.filter((f) => relAllowedFields.includes(f))])]

    // Strip system-sensitive columns
    selectCols = await systemProjection(relCollection, selectCols, relAllowedFields)

    // Batch fetch — cap at 1000 unique FKs
    const batchValues = [...fkSet].slice(0, 1000)
    const relQ = db(relCollection)
      .select(selectCols as string[])
      .limit(1000)
    // A record pointing at a help-video recording never expands it.
    if (isFilesCollection(relCollection)) {
      await helpVideoFileColumnsReady()
      whereNotHelpVideoFile(relQ, `${relCollection}.id`)
    }

    // Workspace scope and row-level security
    await applyWorkspaceScope(relQ, relCollection, workspaceId)
    if (rowFilter) applyRowFilter(relQ, rowFilter, user)
    await wallOnSide(relQ, relCollection, partner, 'read')
    // User Scopes (zones…), exactly as the primary read applies them: an M2O target outside
    // the caller's scope stays a bare id (army 5 b15 — `workflows_divisions?fields=
    // workflows_id.*` returned every National workflow to a Zone 1-3 creator).
    await applyUserScopes(relQ, relCollection, user)

    // #2444 — a list page's flat expansion (display labels): the statement without its id
    // list keys the row cache, so only ids not seen within the last seconds are read. Rows
    // still pass decryption below for this caller.
    const flat =
      listRead &&
      Object.keys(subNested).length === 0 &&
      !subState.wantsState &&
      !subInstance.instance &&
      subToMany.length === 0
    let relItems: Record<string, unknown>[]
    // A gate that reads another table (a sub-select) is never cached: its writes bust nothing.
    const sig = flat ? relQ.toSQL() : null
    if (sig && gateIsSelfContained(sig.sql)) {
      const signature = statementHash(sig.sql, sig.bindings ?? [])
      const epoch = readEpoch(relCollection)
      const cached = getCachedRows(relCollection, signature, batchValues)
      const fetched = cached.missing.length
        ? ((await relQ.clone().whereIn('id', cached.missing)) as Record<string, unknown>[])
        : []
      putCachedRows(relCollection, signature, cached.missing, fetched, epoch)
      relItems = [...cached.hits.values()].filter((r): r is Record<string, unknown> => r != null)
      relItems.push(...fetched)
    } else {
      relItems = (await relQ.clone().whereIn('id', batchValues)) as Record<string, unknown>[]
    }

    // Decrypt encrypted fields on expanded items
    relItems = await Promise.all(relItems.map((r) => decryptItemFields(relCollection, r)))

    if (subState.wantsState) await attachRecordState(relCollection, relItems)
    if (subInstance.instance)
      await attachRecordInstance(relCollection, relItems, user, subInstance.instance)

    // Recurse for deeper expansion
    if (Object.keys(subNested).length > 0) {
      await expandRelations(
        user,
        relItems,
        relCollection,
        subNested,
        depth + 1,
        workspaceId,
        false,
        partner
      )
    }
    if (subToMany.length > 0) {
      await expandToMany(user, relItems, subToMany, workspaceId, toManyDepth.getStore() ?? 0)
    }

    // Merge onto parent items — FK stays as-is if related item was filtered out by RLS (for a
    // partner: nothing, never the bare id of a row behind the wall)
    const byId = new Map(relItems.map((r) => [String(r.id), r]))
    for (const item of items) {
      const fk = item[fieldName]
      if (fk != null) item[fieldName] = byId.get(String(fk)) ?? (partner ? null : fk)
    }
  }
}

/**
 * Find an M2O relation for a given key in the given collection.
 * Matches by exact many_field name OR by alias (many_field with _id stripped).
 * Returns { rel, fkField } or null.
 */
function findM2ORelation(
  key: string,
  collection: string,
  rels: CMSRelation[]
): { rel: CMSRelation; fkField: string } | null {
  for (const rel of rels) {
    if (rel.many_collection !== collection) continue
    // The FK column is on this collection, so this is M2O from here — a
    // junction's own legs included (their junction_field marks the pairing).
    if (!rel.one_collection) continue

    const fk = rel.many_field
    if (fk === key) return { rel, fkField: fk }
    // alias: strip _id suffix (e.g. key="author" matches fk="author_id")
    const alias = fk.endsWith('_id') ? fk.slice(0, -3) : null
    if (alias && alias === key) return { rel, fkField: fk }
  }
  return null
}

/**
 * Find an O2M relation (no junction_field) for the given virtual field key.
 * The key matches one_field on a relation where one_collection=collection.
 */
function findO2MRelation(key: string, collection: string, rels: CMSRelation[]): CMSRelation | null {
  for (const rel of rels) {
    if (rel.one_collection !== collection) continue
    if (rel.junction_field != null) continue // M2M — skip
    if (rel.one_field === key) return rel
  }
  return null
}

/**
 * Find an M2M relation for the given virtual field key.
 * Key matches one_field on a relation where one_collection=collection and junction_field≠null.
 * Returns { junction, fkToParent, fkToOther, otherCollection } or null.
 */
export function findM2MRelation(
  key: string,
  collection: string,
  rels: CMSRelation[]
): { junction: string; fkToParent: string; fkToOther: string; otherCollection: string } | null {
  // Two passes: exact one_field match wins; then the junction-table-name fallback the
  // admin UI uses for legacy alias fields named after the junction. Without it, an
  // alias like 'workflows_files' renders in forms but silently fails to resolve here.
  for (const exact of [true, false]) {
    for (const rel of rels) {
      if (rel.one_collection !== collection) continue
      if (rel.junction_field == null) continue
      if (exact ? rel.one_field !== key : rel.many_collection !== key) continue

      // Find the other FK in the junction table
      const otherRel = rels.find(
        (r) => r.many_collection === rel.many_collection && r.many_field === rel.junction_field
      )
      if (!otherRel?.one_collection) continue

      return {
        junction: rel.many_collection,
        fkToParent: rel.many_field,
        fkToOther: rel.junction_field,
        otherCollection: otherRel.one_collection
      }
    }
  }
  return null
}

/**
 * When a row is written to a junction collection (M2M through-table), any auto_id
 * field on the parent side whose pattern draws a token from that junction
 * (e.g. `{years[0] % 100}`) may now render a different prefix — the row
 * just inserted/deleted changes which value "wins" the ordered lookup. Recompute
 * and write those parent fields. Never throws — mirrors recalcAffectedRollups.
 */
async function recomputeJunctionAutoIds(
  junctionCollection: string,
  row: Record<string, unknown> | null | undefined
): Promise<void> {
  if (!row) return
  try {
    const targets = await autoIdJunctionTargets(db, junctionCollection)
    for (const target of targets) {
      const parentId = row[target.parentFkField]
      if (parentId == null) continue

      const currentRow = (await db(target.parentCollection)
        .where({ id: parentId })
        .first(target.field)) as Record<string, unknown> | undefined

      const newVal = await recomputeAutoIdPrefix(
        db,
        target.parentCollection,
        target.field,
        target.config,
        parentId,
        {}
      )
      if (newVal != null && newVal !== currentRow?.[target.field]) {
        await db(target.parentCollection)
          .where({ id: parentId })
          .update({ [target.field]: newVal })
      }
    }
  } catch {
    // Non-fatal — the primary create/delete already succeeded.
  }
}

// ─── Filter operators ─────────────────────────────────────────────────────────

// ─── Calculated fields that compile to SQL ──────────────────────────────────
// A read-computed field made of arithmetic / coalesce over the record's own
// columns can be filtered and sorted in the database (services/virtual-sql.ts).
// The compiled expressions are cached per collection; the synchronous filter
// builders read the cache, so every async entry point primes it first.
export async function primeVirtualSql(collection: string): Promise<Map<string, VirtualSql>> {
  // Boolean columns ride the same prime: the filter compiler is synchronous (boolean-filter.ts).
  await primeBooleanColumns(collection)
  const hit = cachedVirtualSql(collection)
  if (hit) return hit
  const fields = new Map<string, VirtualSql>()
  try {
    const computed = (await getComputedFields(collection)).filter(
      (f) =>
        f.computed_type === 'read' &&
        f.computed_formula &&
        !(f.computed_store === true || f.computed_store === 1)
    )
    if (computed.length > 0) {
      const physical = await getActualColumns(collection)
      for (const f of computed) {
        if (physical.has(f.field)) continue
        const compiled = compileFormulaToSql(
          String(f.computed_formula),
          collection,
          physical,
          formulaDialect()
        )
        if (compiled) fields.set(f.field, compiled)
      }
    }
    // Virtual rollups that translate into a correlated subquery (see
    // compileRollupToSql) filter and sort too.
    const rollups = (await getComputedFields(collection)).filter(
      (f) =>
        f.computed_type === 'rollup' &&
        f.computed_formula &&
        !(f.computed_store === true || f.computed_store === 1)
    )
    if (rollups.length > 0) {
      const physical = await getActualColumns(collection)
      const colsCache = new Map<string, Set<string>>()
      const relsCache = new Map<string, Awaited<ReturnType<typeof getRelations>>>()
      const configs = rollups
        .filter((f) => !physical.has(f.field))
        .map((f) => ({ f, cfg: parseRollupFormula(String(f.computed_formula)) }))
      for (const { cfg } of configs) {
        for (const src of cfg?.sources ?? []) {
          const c = src.related_collection
          if (!colsCache.has(c))
            colsCache.set(c, await getActualColumns(c).catch(() => new Set<string>()))
          if (!relsCache.has(c)) relsCache.set(c, await getRelations(c).catch(() => []))
        }
      }
      // Link targets of the related rows, and those targets' columns.
      for (const [c, rels] of relsCache) {
        for (const r of rels as Array<{ many_collection: string; one_collection: string | null }>) {
          if (r.many_collection === c && r.one_collection && !colsCache.has(r.one_collection))
            colsCache.set(
              r.one_collection,
              await getActualColumns(r.one_collection).catch(() => new Set<string>())
            )
        }
      }
      for (const { f, cfg } of configs) {
        if (!cfg) continue
        const compiled = compileRollupToSql(
          cfg,
          collection,
          {
            columnsOf: (c) => colsCache.get(c),
            linkTarget: (c, field) => {
              const r = (
                (relsCache.get(c) ?? []) as Array<{
                  many_collection: string
                  many_field: string
                  one_collection: string | null
                }>
              ).find((x) => x.many_collection === c && x.many_field === field)
              return r?.one_collection ?? null
            }
          },
          formulaDialect()
        )
        if (compiled) fields.set(f.field, compiled)
      }
    }
  } catch {
    // no calculated fields known — plain columns only
  }
  storeVirtualSql(collection, fields)
  return fields
}

/** The names of a collection's calculated fields that filter and sort in SQL. */
export async function sqlFilterableVirtualFields(
  collection: string
): Promise<Array<{ field: string; kind: 'number' | 'value' }>> {
  const fields = await primeVirtualSql(collection)
  return [...fields.entries()].map(([field, v]) => ({ field, kind: v.kind }))
}

/** Column reference for a filter or sort: the compiled expression when the
 *  name is a calculated field of `collection`, the column otherwise. */
function columnRef(collection: string | null, key: string): Knex.Raw {
  if (collection) {
    const bare = key.startsWith(`${collection}.`) ? key.slice(collection.length + 1) : key
    const v = peekVirtualSql(collection)?.get(bare)
    if (v) return db.raw(`(${v.sql})`, v.bindings)
  }
  return db.raw('??', [key])
}

function applyOneFilterOp(
  q: QB,
  key: string,
  op: string,
  sent: unknown,
  collection: string | null = null
) {
  const ref = columnRef(collection, key)
  // MySQL / MariaDB / SQLite: 'true' / 'false' text on a boolean column binds as a boolean
  // (services/boolean-filter.ts); SQL Server and Postgres never take this branch.
  const val = isBooleanColumn(collection, key) ? coerceBooleanFilter(op, sent) : sent
  switch (op) {
    case '_eq':
      q.where(ref, '=', val as Knex.Value)
      break
    case '_neq':
      q.where(ref, '!=', val as Knex.Value)
      break
    case '_gt':
      q.where(ref, '>', val as Knex.Value)
      break
    case '_gte':
      q.where(ref, '>=', val as Knex.Value)
      break
    case '_lt':
      q.where(ref, '<', val as Knex.Value)
      break
    case '_lte':
      q.where(ref, '<=', val as Knex.Value)
      break
    case '_in':
      q.whereIn(ref as unknown as string, val as Knex.Value[])
      break
    case '_nin':
      q.whereNotIn(ref as unknown as string, val as Knex.Value[])
      break
    case '_null':
      q.whereNull(ref as unknown as string)
      break
    case '_nnull':
      q.whereNotNull(ref as unknown as string)
      break
    // The value is text to find, never a pattern (lib/filter-like.ts).
    case '_contains': {
      // Global search's tab reads ask for the cheaper match (services/search-like.ts).
      const kind = fastContainsKind(collection, key)
      const bare =
        collection && key.startsWith(`${collection}.`) ? key.slice(collection.length + 1) : key
      if (kind && !peekVirtualSql(collection!)?.has(bare)) {
        const like = fastLike('??', likeContains(val), kind, { mssql: isMssql() })
        q.whereRaw(like.sql, [key, ...like.bindings])
      } else whereLikeCi(q, ref, likeContains(val))
      break
    }
    // Text matches are case-insensitive on every database (db/dialect/items-query.ts).
    case '_ncontains':
      whereLikeCi(q, ref, likeContains(val), { not: true })
      break
    case '_starts_with':
      whereLikeCi(q, ref, likeStartsWith(val))
      break
    case '_ends_with':
      whereLikeCi(q, ref, likeEndsWith(val))
      break
    case '_icontains':
      whereLikeCi(q, ref, likeContains(val))
      break
    case '_nstarts_with':
      whereLikeCi(q, ref, likeStartsWith(val), { not: true })
      break
    case '_nends_with':
      whereLikeCi(q, ref, likeEndsWith(val), { not: true })
      break
    case '_empty':
      q.where((w) => w.whereNull(ref as unknown as string).orWhere(ref, '=', ''))
      break
    case '_nempty':
      q.where((w) => w.whereNotNull(ref as unknown as string).where(ref, '!=', ''))
      break
    case '_between': {
      const [lo, hi] = Array.isArray(val) ? val : []
      q.where(ref, '>=', lo as Knex.Value).where(ref, '<=', hi as Knex.Value)
      break
    }
    case '_nbetween': {
      const [lo, hi] = Array.isArray(val) ? val : []
      q.where((w) => w.where(ref, '<', lo as Knex.Value).orWhere(ref, '>', hi as Knex.Value))
      break
    }
  }
}

/** Every operator applyOneFilterOp compiles. */
export const FILTER_OPS: ReadonlySet<string> = new Set([
  '_eq',
  '_neq',
  '_gt',
  '_gte',
  '_lt',
  '_lte',
  '_in',
  '_nin',
  '_null',
  '_nnull',
  '_contains',
  '_ncontains',
  '_icontains',
  '_starts_with',
  '_nstarts_with',
  '_ends_with',
  '_nends_with',
  '_empty',
  '_nempty',
  '_between',
  '_nbetween'
])

function filterRefusal(code: string, message: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { statusCode: 400, code, ...extra })
}

function assertOps(
  ops: Record<string, unknown>,
  collection: string,
  key: string,
  path: string[]
): void {
  const at = [...path, key].join('.')
  for (const [op, val] of Object.entries(ops)) {
    if (!op.startsWith('_')) {
      throw filterRefusal(
        'FILTER_PATH_UNSUPPORTED',
        `"${key}" on ${collection} does not link to another record, so "${at}.${op}" cannot be filtered`,
        { path: [...path, key, op], collection }
      )
    }
    if (!FILTER_OPS.has(op)) {
      throw filterRefusal(
        'FILTER_OPERATOR_UNKNOWN',
        `"${op}" is not a filter operator (at "${at}")`,
        { path: [...path, key], operator: op }
      )
    }
    if ((op === '_in' || op === '_nin') && !Array.isArray(val)) {
      throw filterRefusal('FILTER_VALUE_INVALID', `"${op}" takes a list (at "${at}")`, {
        path: [...path, key],
        operator: op
      })
    }
    if ((op === '_between' || op === '_nbetween') && !(Array.isArray(val) && val.length === 2)) {
      throw filterRefusal('FILTER_VALUE_INVALID', `"${op}" takes two values (at "${at}")`, {
        path: [...path, key],
        operator: op
      })
    }
  }
}

const FILTER_DEPTH = 8

/** An M2O value made only of comparison operators (`{_eq: 5}`) compares the FK
 *  column. `_and`/`_or` filter the RELATED record (`{_or: [{state: …}, …]}`),
 *  so their presence makes it a nested filter. */
function isOperatorOnly(nested: Record<string, unknown>): boolean {
  return Object.keys(nested).every((k) => k.startsWith('_') && k !== '_and' && k !== '_or')
}

/**
 * Walk a filter the way applyFilters will and refuse what it cannot compile:
 * a nested key under a field that links to nothing, an operator that does not
 * exist, a field the collection does not have. Before this, each of those was
 * dropped without a word and the read answered MORE rows than asked for.
 *
 * It loads the relations of every collection the filter reaches on the way,
 * so the synchronous compiler finds them whatever the nesting.
 */
async function assertFilterCompiles(
  filter: Record<string, unknown>,
  collection: string,
  rels: CMSRelation[],
  path: string[] = []
): Promise<void> {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return
  if (path.length > FILTER_DEPTH) {
    throw filterRefusal('FILTER_TOO_DEEP', `A filter may nest ${FILTER_DEPTH} levels at most`, {
      path
    })
  }
  const relsOf = async (c: string) => {
    const hit = relCache.get(c)
    if (hit) return hit
    const loaded = await getRelations(c)
    relCache.set(c, loaded)
    return loaded
  }
  for (const [key, value] of Object.entries(filter)) {
    if (
      key === STATE_FIELD ||
      key === INTEGRATIONS_FIELD ||
      key === ORIGIN_FIELD ||
      key === ADDENDUMS_FIELD ||
      key === AT_RISK_FIELD ||
      key === '_exists_junction'
    )
      continue
    if (key === '_and' || key === '_or') {
      if (!Array.isArray(value)) {
        throw filterRefusal('FILTER_VALUE_INVALID', `"${key}" takes a list of filters`, { path })
      }
      for (const clause of value)
        await assertFilterCompiles(clause as Record<string, unknown>, collection, rels, path)
      continue
    }
    const isObject = typeof value === 'object' && value !== null && !Array.isArray(value)

    const m2o = findM2ORelation(key, collection, rels)
    if (m2o && isObject) {
      const nested = value as Record<string, unknown>
      if (isOperatorOnly(nested)) {
        assertOps(nested, collection, key, path)
        await fitFilterValues(nested, collection, m2o.fkField, path)
      } else {
        const target = m2o.rel.one_collection as string
        await primeVirtualSql(target)
        await assertFilterCompiles(nested, target, await relsOf(target), [...path, key])
      }
      continue
    }

    const o2m = findO2MRelation(key, collection, rels)
    if (o2m && isObject) {
      const nested = implicitSome(value as Record<string, unknown>)
      const inner = (nested._some ?? nested._none) as Record<string, unknown> | undefined
      if (inner === undefined) assertOps(nested, collection, key, path)
      else if (inner && typeof inner === 'object') {
        await primeVirtualSql(o2m.many_collection)
        await assertFilterCompiles(inner, o2m.many_collection, await relsOf(o2m.many_collection), [
          ...path,
          key
        ])
      }
      continue
    }

    const m2m = findM2MRelation(key, collection, rels)
    if (m2m && isObject) {
      const nested = implicitSome(value as Record<string, unknown>)
      const inner = (nested._some ?? nested._none) as Record<string, unknown> | undefined
      if (inner === undefined) {
        assertOps(nested, collection, key, path)
      } else if (inner && typeof inner === 'object') {
        const otherRels = await relsOf(m2m.otherCollection)
        const { _link: link, ...rawTarget } = inner
        const legIsOwnField = otherRels.some(
          (r) => r.many_collection === m2m.otherCollection && r.many_field === m2m.fkToOther
        )
        const target = legIsOwnField ? rawTarget : unwrapJunctionLeg(rawTarget, m2m.fkToOther)
        await primeVirtualSql(m2m.otherCollection)
        await assertFilterCompiles(target, m2m.otherCollection, otherRels, [...path, key])
        if (link && typeof link === 'object') {
          await assertFilterCompiles(
            link as Record<string, unknown>,
            m2m.junction,
            await relsOf(m2m.junction),
            [...path, key, '_link']
          )
        }
      }
      continue
    }

    // A plain field.
    if (key.startsWith('_')) {
      throw filterRefusal(
        'FILTER_OPERATOR_UNKNOWN',
        `"${key}" is not a filter operator${path.length ? ` (at "${path.join('.')}")` : ''}`,
        { path, operator: key }
      )
    }
    if (isObject) assertOps(value as Record<string, unknown>, collection, key, path)
    if (isObject && IDENT_RE.test(key)) {
      await fitFilterValues(value as Record<string, unknown>, collection, key, path)
    }
    if (IDENT_RE.test(key)) {
      const cols = await getActualColumns(collection)
      if (cols.size > 0) {
        const has = (set: Set<string>) =>
          [...set].some((c) => c.toLowerCase() === key.toLowerCase())
        const virtual = peekVirtualSql(collection)?.has(key) ?? false
        if (!virtual && !has(cols)) {
          forgetActualColumns(collection)
          if (!has(await getActualColumns(collection))) {
            throw filterRefusal(
              'UNKNOWN_FIELD',
              `${collection} has no field "${key}"${path.length ? ` (at "${[...path, key].join('.')}")` : ''}`,
              { fields: [key], path: [...path, key], collection }
            )
          }
        }
      }
    }
  }
}

/**
 * Apply a nested filter object onto query builder `q`.
 * Handles _and/_or logical combinators, M2O/O2M/M2M relation traversal, and scalar operators.
 * `collection` is the table `q` is currently querying.
 * `rels` are the relations for `collection` (pre-loaded by the caller).
 */
/** Directus shape: a to-many alias filtered by the related collection's own
 *  fields (`purchase_orders: {number: {_in: [...]}}`) means "at least one
 *  related row matches" — the same as `_some`. Operator-only objects
 *  (`{_null: true}`) and explicit `_some`/`_none` pass through untouched. */
function implicitSome(nested: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(nested)
  if (keys.length === 0) return nested
  if ('_some' in nested || '_none' in nested) return nested
  // `_link` filters the junction row of a link, so it names a link too.
  if (keys.every((k) => k.startsWith('_') && k !== '_and' && k !== '_or' && k !== '_link'))
    return nested
  return { _some: nested }
}

/** The legacy API filtered a to-many alias through its JUNCTION row:
 *  `purchase_orders: {purchase_order: {number: {_in: [...]}}}`, where
 *  `purchase_order` is the junction's FK to the related record. That key names
 *  the related record itself, so its contents fold into the target filter; an
 *  operator-only value (`{_eq: 5}`) compares the related record's id. */
function unwrapJunctionLeg(
  filter: Record<string, unknown>,
  fkToOther: string
): Record<string, unknown> {
  const leg = filter[fkToOther]
  if (!leg || typeof leg !== 'object' || Array.isArray(leg)) return filter
  const { [fkToOther]: _drop, ...rest } = filter
  const legObj = leg as Record<string, unknown>
  const keys = Object.keys(legObj)
  const opsOnly =
    keys.length > 0 && keys.every((k) => k.startsWith('_') && k !== '_and' && k !== '_or')
  const folded = opsOnly ? { id: legObj } : legObj
  return Object.keys(rest).length === 0 ? folded : { _and: [rest, folded] }
}

/** Compile a Directus-style filter onto an existing knex query for
 *  `collection` — the same compiler readItems uses, for callers that build
 *  their own base query (the GraphQL nested-list resolvers). */
export async function applyFilterToQuery(
  q: QB,
  filter: Record<string, unknown>,
  collection: string,
  opts: { user?: User } = {}
): Promise<void> {
  const rels = await getRelsForCollection(collection)
  await primeRelCacheForFilter(filter, collection, rels)
  await primeVirtualSql(collection)
  await primeVirtualFilters(filter)
  const fitted = cloneFilterTree(filter)
  await assertFilterCompiles(fitted, collection, rels)
  // With a caller, relation sub-filters are judged as them (H12); without one the
  // caller of this function owns access (server-side checks, GraphQL nested lists).
  const gate = opts.user ? await filterScopeGateFor(opts.user, fitted, collection, rels) : undefined
  applyFilters(q, fitted, collection, rels, gate)
}

/**
 * The caller's read gates for every collection a filter's relation sub-filters reach (H12).
 * A dry compile with a recording gate names exactly the collections the real compile will
 * ask about (knex builds EXISTS callbacks when the SQL is built), so the list cannot drift
 * from the compiler; a collection it missed is denied by the real gate (fails closed).
 * Undefined when the filter reaches no other collection.
 */
async function filterScopeGateFor(
  user: User,
  filter: Record<string, unknown>,
  collection: string,
  rels: CMSRelation[]
): Promise<FilterScopeGate | undefined> {
  if (!user) return undefined
  const recorder = createRecordingGate()
  try {
    const dry = db(collection).select(db.raw('1'))
    applyFilters(dry, filter, collection, rels, recorder)
    dry.toSQL()
  } catch {
    /* the real compile reports it; anything unrecorded is denied */
  }
  if (recorder.seen.size === 0) return undefined
  const gate = createFilterScopeGate(user)
  await gate.prime(recorder.seen)
  return gate
}

function applyFilters(
  q: QB,
  filter: Record<string, unknown>,
  collection: string,
  rels: CMSRelation[],
  /** The caller's read gates for every collection a sub-filter reaches (H12). */
  gate?: FilterScopeGate
): void {
  for (const [key, value] of Object.entries(filter)) {
    // ── Pipeline state ───────────────────────────────────────────────────────
    // filter={"$state":{"_in":["started"]}} — the same EXISTS the conditions
    // path compiles, so a reader never needs a mirrored state column. The key
    // alone claims the branch: every other value shape (a bare string, an
    // array, null) is this filter too, and letting one fall through would hand
    // `$state` to the column machinery as an "Invalid column name" 500.
    if (key === STATE_FIELD) {
      applyStateFilter(q, collection, value)
      continue
    }

    // ── Integration obligations ──────────────────────────────────────────────
    // filter={"$integrations":"danger"} — same EXISTS shape as $state, mirrored
    // into the conditions path below so a caller cannot tell which surface it
    // used. See applyIntegrationsFilter.
    if (key === INTEGRATIONS_FIELD) {
      applyIntegrationsFilter(q, collection, value)
      continue
    }

    // ── Who wrote to it, addendums in flight, highlight rules ────────────────
    // filter={"$origin":{"_in":["integration"],"days":7}} and friends — the
    // same compilers the conditions path uses (services/virtual-filters.ts).
    if (key === ORIGIN_FIELD) {
      applyOriginFilter(q, collection, parseOriginFilter(value))
      continue
    }
    if (key === ADDENDUMS_FIELD) {
      applyAddendumsFilter(q, collection, value)
      continue
    }
    if (key === AT_RISK_FIELD) {
      applyRiskFilter(q, collection, value)
      continue
    }

    // ── Logical combinators ──────────────────────────────────────────────────
    if (key === '_and' && Array.isArray(value)) {
      q.where((sub) => {
        for (const clause of value as Record<string, unknown>[]) {
          sub.where((inner) => applyFilters(inner, clause, collection, rels, gate))
        }
      })
      continue
    }

    if (key === '_or' && Array.isArray(value)) {
      q.where((sub) => {
        for (const clause of value as Record<string, unknown>[]) {
          sub.orWhere((inner) => applyFilters(inner, clause, collection, rels, gate))
        }
      })
      continue
    }

    // ── M2O relation ─────────────────────────────────────────────────────────
    const m2oMatch = findM2ORelation(key, collection, rels)
    if (m2oMatch && typeof value === 'object' && value !== null) {
      const { rel, fkField } = m2oMatch
      const relatedCollection = rel.one_collection as string
      const nestedFilter = value as Record<string, unknown>

      // Only operator keys → filter on the FK column itself
      if (isOperatorOnly(nestedFilter)) {
        // Treat as scalar filter on the FK column
        for (const [op, val] of Object.entries(nestedFilter)) {
          applyOneFilterOp(q, `${collection}.${fkField}`, op, val)
        }
      } else {
        // Nested relation filter → EXISTS subquery
        q.whereExists(function (this: QB) {
          this.select(db.raw('1'))
            .from(relatedCollection)
            .whereRaw('??.?? = ??.??', [relatedCollection, 'id', collection, fkField])

          // Load rels for the related collection synchronously from cache,
          // or fall back to applying filters without relation awareness if not cached.
          // We prime the cache before the query so nested relations work too.
          const relatedRels = relCache.get(relatedCollection) ?? []
          gate?.apply(this, relatedCollection)
          applyFilters(this, nestedFilter, relatedCollection, relatedRels, gate)
        })
      }
      continue
    }

    // ── O2M relation ─────────────────────────────────────────────────────────
    const o2mMatch = findO2MRelation(key, collection, rels)
    if (o2mMatch && typeof value === 'object' && value !== null) {
      const nestedFilter = implicitSome(value as Record<string, unknown>)
      const manyCollection = o2mMatch.many_collection
      const manyField = o2mMatch.many_field

      const hasSome = '_some' in nestedFilter
      const hasNone = '_none' in nestedFilter

      // Bare operator object on the alias ({projects: {_eq: 7581}}) compares
      // against CHILD row ids — the same semantics the conditions param's
      // bare-alias leaf already has. This shape used to be silently DROPPED
      // (the project → project-type cascade "list never narrows" bug).
      const o2mKeys = Object.keys(nestedFilter)
      if (!hasSome && !hasNone && o2mKeys.length > 0 && o2mKeys.every((k) => k.startsWith('_'))) {
        for (const [op, val] of Object.entries(nestedFilter)) {
          const childMatch = (idOp: string | null, idVal: unknown) =>
            function (this: QB) {
              this.select(db.raw('1'))
                .from(manyCollection)
                .whereRaw('??.?? = ??.??', [manyCollection, manyField, collection, 'id'])
              // A child the caller cannot read is not "there" to match on.
              gate?.apply(this, manyCollection)
              if (idOp) applyOneFilterOp(this, `${manyCollection}.id`, idOp, idVal)
            }
          if (op === '_null') {
            if (val) q.whereNotExists(childMatch(null, null))
            else q.whereExists(childMatch(null, null))
          } else if (op === '_nnull') {
            if (val) q.whereExists(childMatch(null, null))
            else q.whereNotExists(childMatch(null, null))
          } else if (op === '_neq' || op === '_nin') {
            q.whereNotExists(childMatch(op === '_neq' ? '_eq' : '_in', val))
          } else {
            q.whereExists(childMatch(op, val))
          }
        }
        continue
      }

      if (hasSome || hasNone) {
        const innerFilter = (nestedFilter['_some'] ?? nestedFilter['_none']) as Record<
          string,
          unknown
        >
        const manyRels = relCache.get(manyCollection) ?? []

        const subFn = function (this: QB) {
          this.select(db.raw('1'))
            .from(manyCollection)
            .whereRaw('??.?? = ??.??', [manyCollection, manyField, collection, 'id'])
          gate?.apply(this, manyCollection)
          applyFilters(this, innerFilter, manyCollection, manyRels, gate)
        }

        if (hasSome) {
          q.whereExists(subFn)
        } else {
          q.whereNotExists(subFn)
        }
      }
      continue
    }

    // ── M2M relation ─────────────────────────────────────────────────────────
    const m2mMatch = findM2MRelation(key, collection, rels)
    if (m2mMatch && typeof value === 'object' && value !== null) {
      const nestedFilter = implicitSome(value as Record<string, unknown>)
      const { junction, fkToParent, fkToOther, otherCollection } = m2mMatch

      const hasSome = '_some' in nestedFilter
      const hasNone = '_none' in nestedFilter

      // Bare operator object on an M2M alias ({regions: {_eq: 9}}) compares
      // the junction's related-id column — same rationale as the O2M branch.
      const m2mKeys = Object.keys(nestedFilter)
      if (!hasSome && !hasNone && m2mKeys.length > 0 && m2mKeys.every((k) => k.startsWith('_'))) {
        for (const [op, val] of Object.entries(nestedFilter)) {
          const linkMatch = (idOp: string | null, idVal: unknown) =>
            function (this: QB) {
              this.select(db.raw('1'))
                .from(junction)
                .whereRaw('??.?? = ??.??', [junction, fkToParent, collection, 'id'])
              // The far record must be one the caller may read (only joined when it narrows).
              if (gate && !gate.isOpen(otherCollection))
                this.whereExists(function (this: QB) {
                  this.select(db.raw('1'))
                    .from(otherCollection)
                    .whereRaw('??.?? = ??.??', [otherCollection, 'id', junction, fkToOther])
                  gate.apply(this, otherCollection)
                })
              if (idOp) applyOneFilterOp(this, `${junction}.${fkToOther}`, idOp, idVal)
            }
          if (op === '_null') {
            if (val) q.whereNotExists(linkMatch(null, null))
            else q.whereExists(linkMatch(null, null))
          } else if (op === '_nnull') {
            if (val) q.whereExists(linkMatch(null, null))
            else q.whereNotExists(linkMatch(null, null))
          } else if (op === '_neq' || op === '_nin') {
            q.whereNotExists(linkMatch(op === '_neq' ? '_eq' : '_in', val))
          } else {
            q.whereExists(linkMatch(op, val))
          }
        }
        continue
      }

      if (hasSome || hasNone) {
        const innerFilter = (nestedFilter['_some'] ?? nestedFilter['_none']) as Record<
          string,
          unknown
        >
        const otherRels = relCache.get(otherCollection) ?? []
        // `_link` filters the JUNCTION row itself (a membership that carries
        // its own columns — a scope, a role, a date); every other key filters
        // the related record. Both must hold on the SAME link.
        const { _link: linkFilter, ...rawTargetFilter } = innerFilter as Record<string, unknown> & {
          _link?: unknown
        }
        // A related collection that has its OWN relation of that name keeps it.
        const legIsOwnField = otherRels.some(
          (r) => r.many_collection === otherCollection && r.many_field === fkToOther
        )
        const targetFilter = legIsOwnField
          ? rawTargetFilter
          : unwrapJunctionLeg(rawTargetFilter, fkToOther)
        const junctionRels = relCache.get(junction) ?? []

        const subFn = function (this: QB) {
          this.select(db.raw('1'))
            .from(junction)
            .whereRaw('??.?? = ??.??', [junction, fkToParent, collection, 'id'])
            .whereExists(function (this: QB) {
              this.select(db.raw('1'))
                .from(otherCollection)
                .whereRaw('??.?? = ??.??', [otherCollection, 'id', junction, fkToOther])
              gate?.apply(this, otherCollection)
              applyFilters(this, targetFilter, otherCollection, otherRels, gate)
            })
          if (linkFilter && typeof linkFilter === 'object')
            applyFilters(this, linkFilter as Record<string, unknown>, junction, junctionRels, gate)
        }

        if (hasSome) {
          q.whereExists(subFn)
        } else {
          q.whereNotExists(subFn)
        }
      }
      continue
    }

    // ── Junction existence filter (for cascade parent → O2M child M2O) ─────
    if (key === '_exists_junction') {
      const {
        table,
        self_fk,
        filter_fk,
        value: filterValue
      } = value as {
        table: string
        self_fk: string
        filter_fk: string
        value: unknown
      }
      // Security: validate table/self_fk/filter_fk against the loaded relation
      // metadata for this collection. Accepts only identifiers that correspond to
      // a real M2M junction row in nivaro_relations — prevents table/column injection.
      const isValidJunction = rels.some(
        (r) =>
          r.many_collection === table && r.many_field === self_fk && r.junction_field === filter_fk
      )
      if (!isValidJunction) {
        q.whereRaw('1=0') // deny — invalid junction identifier
        continue
      }
      q.whereExists(function (this: QB) {
        this.select(db.raw('1'))
          .from(table)
          .whereRaw('??.?? = ??.??', [table, self_fk, collection, 'id'])
          .where(db.raw('??', [`${table}.${filter_fk}`]), '=', filterValue as Knex.Value)
      })
      continue
    }

    // ── Scalar field ─────────────────────────────────────────────────────────
    if (typeof value === 'object' && value !== null) {
      const ops = value as Record<string, unknown>
      for (const [op, val] of Object.entries(ops)) {
        applyOneFilterOp(q, key, op, val, collection)
      }
    } else {
      const v = isBooleanColumn(collection, key) ? coerceBooleanValue(value) : value
      q.where(columnRef(collection, key), '=', v as Knex.Value)
    }
  }
}

// ─── Sort ─────────────────────────────────────────────────────────────────────

/** One M2O hop of a relation-path sort: the FK column on the current collection and its target. */
interface SortHop {
  to: string
  fk: string
}

/** The M2O hop `seg` names from `current` — matched like the field checks (case-insensitive,
 *  the FK with or without `_id`). Null for anything else (a to-many alias, an unknown name). */
function sortM2OHop(seg: string, current: string, rels: CMSRelation[]): SortHop | null {
  const k = seg.toLowerCase()
  const cur = current.toLowerCase()
  for (const r of rels) {
    if ((r.many_collection ?? '').toLowerCase() !== cur || !r.one_collection) continue
    const fk = r.many_field.toLowerCase()
    if (fk === k || (fk.endsWith('_id') && fk.slice(0, -3) === k))
      return { to: r.one_collection, fk: r.many_field }
  }
  return null
}

function sortRefusal(
  path: string,
  message: string,
  statusCode = 400,
  code = 'FIELD_NOT_FILTERABLE'
) {
  return Object.assign(new Error(message), { statusCode, code, fields: [path] })
}

/**
 * A relation-path sort planned as the caller (army 7 b15): its M2O hops, the stored column it
 * lands on, and the caller's read gates for every hop.
 *
 * - Every hop must be an M2O (a sort through a list of related records has no single value):
 *   anything else is 400 FIELD_NOT_FILTERABLE, never the raw path handed to SQL (a 500).
 * - The caller must be able to read every collection the path crosses: 403 FIELD_NOT_READABLE
 *   otherwise. The field list of each hop is judged by assertReadableSystemPaths already.
 * - Rows the caller may not read on a hop (its read row filter, User Scopes) sort as if the
 *   link were empty (NULL): the related row is looked up through the same gate a relation
 *   filter uses (H12), so `sort=workflows_id.requisition_amount` over junction rows of
 *   out-of-scope workflows cannot rank those workflows by a hidden amount.
 */
async function planRelationSort(
  user: User | null | undefined,
  collection: string,
  path: string
): Promise<{ hops: SortHop[]; column: string; gate?: FilterScopeGate }> {
  const segments = path.split('.')
  const hops: SortHop[] = []
  let current = collection
  for (const seg of segments.slice(0, -1)) {
    const hop = sortM2OHop(seg, current, await getRelsForCollection(current))
    if (!hop)
      throw sortRefusal(
        path,
        `"${path}" cannot be sorted: only a link to one related record can be sorted by its fields`
      )
    hops.push(hop)
    current = hop.to
  }
  const last = segments[segments.length - 1]
  const physical = await getActualColumns(current)
  let column = [...physical].find((c) => c.toLowerCase() === last.toLowerCase())
  // `project.region` where the stored column is `region_id`: the link's id.
  if (!column) column = sortM2OHop(last, current, await getRelsForCollection(current))?.fk
  if (!column)
    throw sortRefusal(
      path,
      `"${path}" cannot be sorted: it is calculated when the record is read, not stored`
    )
  if (!user) return { hops, column }
  if (!(await isAdminRole(user))) {
    for (const hop of hops) {
      if (await can(user, 'read', hop.to)) continue
      throw sortRefusal(path, `"${path}" cannot be filtered or sorted`, 403, 'FIELD_NOT_READABLE')
    }
  }
  const gate = createFilterScopeGate(user)
  await gate.prime(hops.map((h) => h.to))
  return { hops, column, gate }
}

/**
 * The related value a relation-path sort orders by: one correlated subquery per hop, each
 * looking its row up by id (no JOIN on the list read, so the page's own `*` / `id` / sort
 * columns are never ambiguous — "Ambiguous column name 'id'" was a 500 for every caller).
 * A hop the caller's gates narrow reads from a derived table filtered by those gates; a row
 * outside them is not found, so the value is NULL.
 */
function relationSortValue(
  plan: { hops: SortHop[]; column: string; gate?: FilterScopeGate },
  outer: string,
  i = 0
): Knex.QueryBuilder {
  const hop = plan.hops[i]
  const alias = `_nvr_sort${i}`
  let source: string | Knex.QueryBuilder = `${hop.to} as ${alias}`
  if (plan.gate && !plan.gate.isOpen(hop.to)) {
    const gated = db(hop.to).select('*')
    plan.gate.apply(gated, hop.to)
    source = gated.as(alias)
  }
  const sub: Knex.QueryBuilder = db
    .from(source as string)
    .whereRaw('??.?? = ??.??', [alias, 'id', outer, hop.fk])
  if (i === plan.hops.length - 1) sub.select(db.raw('??.??', [alias, plan.column]))
  else sub.select(db.raw('?', [relationSortValue(plan, alias, i + 1)]))
  return sub
}

/**
 * SQLite orders text by its bytes ('Beta' before 'alpha'); SQL Server, MySQL and Postgres (under
 * their default collations) ignore case. On SQLite a sort and the cursor comparisons that walk it
 * name COLLATE NOCASE, so pages come in the same order everywhere. NOCASE touches text values
 * only; numbers and dates sort as before.
 */
function sortNoCase(): boolean {
  return sqlDialect(db) === 'sqlite'
}

/**
 * Apply sort strings to query builder.
 * Supports dotted paths for relation traversal (M2O only), judged as the caller
 * (planRelationSort). Examples: `author.first_name`, `-status.label`, `author.org.name`
 */
async function applySorts(
  q: QB,
  sorts: string[],
  collection: string,
  user?: User | null
): Promise<void> {
  for (const s of sorts) {
    const desc = s.startsWith('-')
    const path = desc ? s.slice(1) : s
    const direction = desc ? 'desc' : 'asc'
    // NULLs where SQL Server puts them (Postgres only; '' elsewhere, so the SQL is unchanged).
    const nulls = nullsOrder(db, direction)

    // Time in the current pipeline step (the lists' "In step" column) — record-state.ts.
    if (path === IN_STEP_SORT) {
      applyInStepSort(q, collection, desc)
      continue
    }

    if (!path.includes('.')) {
      // Simple scalar sort — a calculated field orders by its expression
      const virtual = (await primeVirtualSql(collection)).get(path)
      if (virtual) q.orderByRaw(`(${virtual.sql}) ${direction}${nulls}`, virtual.bindings)
      else if (sortNoCase()) q.orderByRaw(`?? COLLATE NOCASE ${direction}`, [path])
      else if (nulls) q.orderByRaw(`?? ${direction}${nulls}`, [path])
      else q.orderBy(path, direction)
      continue
    }

    // `collection.column` names the root's own column.
    const segments = path.split('.')
    if (segments.length === 2 && segments[0].toLowerCase() === collection.toLowerCase()) {
      if (sortNoCase())
        q.orderByRaw(`?? COLLATE NOCASE ${direction}`, [`${collection}.${segments[1]}`])
      else if (nulls) q.orderByRaw(`?? ${direction}${nulls}`, [`${collection}.${segments[1]}`])
      else q.orderBy(`${collection}.${segments[1]}`, direction)
      continue
    }

    const plan = await planRelationSort(user, collection, path)
    q.orderByRaw(`(?)${sortNoCase() ? ' COLLATE NOCASE' : ''} ${direction}${nulls}`, [
      relationSortValue(plan, collection)
    ])
  }
}

// ─── Legacy path-based conditions (kept for backwards compat) ─────────────────

function applyOneFilter(
  q: QB,
  field: string,
  op: string,
  value: unknown,
  collection: string | null = null
): QB {
  const ref = columnRef(collection, field)
  switch (op) {
    case '_eq':
      return q.where(ref, '=', value as Knex.Value)
    case '_neq':
      return q.where(ref, '!=', value as Knex.Value)
    case '_gt':
      return q.where(ref, '>', value as Knex.Value)
    case '_gte':
      return q.where(ref, '>=', value as Knex.Value)
    case '_lt':
      return q.where(ref, '<', value as Knex.Value)
    case '_lte':
      return q.where(ref, '<=', value as Knex.Value)
    case '_contains':
      return whereLikeCi(q, ref, likeContains(value))
    case '_ncontains':
      return whereLikeCi(q, ref, likeContains(value), { not: true })
    case '_starts_with':
      return whereLikeCi(q, ref, likeStartsWith(value))
    case '_ends_with':
      return whereLikeCi(q, ref, likeEndsWith(value))
    case '_in':
      return q.whereIn(ref as unknown as string, value as Knex.Value[])
    case '_nin':
      return q.whereNotIn(ref as unknown as string, value as Knex.Value[])
    case '_null':
      return q.whereNull(ref as unknown as string)
    case '_nnull':
      return q.whereNotNull(ref as unknown as string)
    default:
      return q
  }
}

export type FilterCondition = { path: string[]; op: string; value: unknown }

type PathHop =
  | { kind: 'm2o'; from: string; fk: string; to: string }
  | { kind: 'alias'; from: string; child: string; childFk: string }
type PathPlan = { hops: PathHop[]; leafTable: string; leafCol: string } | null

// Resolve a condition path into a hop plan. Each segment is either an M2O FK
// (many_collection=current, many_field=seg) or an alias — O2M/M2M — field
// (one_collection=current, one_field=seg). M2M alias hops implicitly continue
// through the junction's junction_field; a BARE alias as the final segment
// compares related ids (junction_field column, or the child's own id for O2M).
/**
 * User-scope restrictions (per-user dimensional row scoping — see
 * services/user-scopes.ts). Applied alongside row_filter RLS on every read.
 * The hop route compiles to nested EXISTS inside the service — junction
 * tables are joined explicitly, no alias fields required.
 */
async function applyUserScopes(q: QB, collection: string, user: User): Promise<void> {
  await applyUserScopesToQuery(q, collection, user)
}

/**
 * Writes answer to the same User Scopes reads do: an update or delete of a
 * record outside the caller's scope (another Zone) is a not-found, never a
 * silent success. `restricts` false = no restriction for this person (unscoped
 * people, administrators included — a restricted admin is held to it too), so
 * the gate costs no query.
 */
async function writeScopeFor(
  user: User,
  collection: string
): Promise<{ restricts: boolean; apply: (q: QB) => void }> {
  const enforcement = await getUserScopeEnforcement(user, collection)
  return {
    restricts: enforcement.deny || enforcement.filters.length > 0,
    apply: (q) => applyScopeEnforcement(q, collection, enforcement)
  }
}

/**
 * Before any hook runs: the record must exist inside the caller's workspace,
 * row filter and User Scopes, or the write is a 404. Only queries when one of
 * them restricts this person.
 */
async function assertWritableRow(
  collection: string,
  id: string | number,
  user: User,
  scope: { restricts: boolean; apply: (q: QB) => void },
  rowFilter: Awaited<ReturnType<typeof getRowFilter>>,
  workspaceId?: string,
  /** A partner caller: the wall for `action` binds too (null = internal, nothing added). */
  partner: PartnerSide | null = null,
  action: 'update' | 'delete' = 'update'
): Promise<void> {
  const wsScoped = !!workspaceId && (await workspaceColumnExists(collection))
  if (!partner && !scope.restricts && !rowFilter && !wsScoped) return
  const q = db(collection).where({ id }).select('id')
  await applyWorkspaceScope(q, collection, workspaceId)
  if (rowFilter) applyRowFilter(q, rowFilter, user)
  await wallOnSide(q, collection, partner, action)
  scope.apply(q)
  if (!(await q.first())) throw new ItemNotFoundError()
}

export async function planConditionPath(collection: string, path: string[]): Promise<PathPlan> {
  const hops: PathHop[] = []
  let current = collection
  let segs = [...path]
  let guard = 0
  while (segs.length > 0) {
    if (guard++ > 6) return null
    const seg = segs[0]
    const m2o = (await db('nivaro_relations')
      .where({ many_collection: current, many_field: seg })
      .first()) as { one_collection: string | null } | undefined
    const alias = m2o?.one_collection
      ? undefined
      : ((await db('nivaro_relations')
          .where({ one_collection: current, one_field: seg })
          .first()) as
          | { many_collection: string; many_field: string; junction_field: string | null }
          | undefined)
    if (segs.length === 1) {
      if (alias?.many_collection) {
        hops.push({
          kind: 'alias',
          from: current,
          child: alias.many_collection,
          childFk: alias.many_field
        })
        return { hops, leafTable: alias.many_collection, leafCol: alias.junction_field ?? 'id' }
      }
      await primeVirtualSql(current)
      return { hops, leafTable: current, leafCol: seg }
    }
    if (m2o?.one_collection) {
      hops.push({ kind: 'm2o', from: current, fk: seg, to: m2o.one_collection })
      current = m2o.one_collection
      segs = segs.slice(1)
    } else if (alias?.many_collection) {
      hops.push({
        kind: 'alias',
        from: current,
        child: alias.many_collection,
        childFk: alias.many_field
      })
      current = alias.many_collection
      // M2M: remaining segments live on the junction's target — route the walk
      // through the junction_field M2O next. O2M: the child IS the target.
      segs = alias.junction_field ? [alias.junction_field, ...segs.slice(1)] : segs.slice(1)
    } else {
      return null
    }
  }
  return null
}

function applyPlannedCondition(
  q: QB,
  collection: string,
  plan: NonNullable<PathPlan>,
  op: string,
  value: unknown,
  gate?: FilterScopeGate
) {
  const build = (qb: Knex.QueryBuilder, idx: number, fromTable: string) => {
    if (idx >= plan.hops.length) {
      applyOneFilter(
        qb as QB,
        plan.hops.length === 0 ? plan.leafCol : `${plan.leafTable}.${plan.leafCol}`,
        op,
        value,
        plan.leafTable
      )
      return
    }
    const hop = plan.hops[idx]
    const target = hop.kind === 'm2o' ? hop.to : hop.child
    qb.whereExists(function () {
      this.select(db.raw('1')).from(target)
      if (hop.kind === 'm2o') this.whereRaw('??.?? = ??.??', [target, 'id', fromTable, hop.fk])
      else this.whereRaw('??.?? = ??.??', [target, hop.childFk, fromTable, 'id'])
      gate?.apply(this, target)
      build(this, idx + 1, target)
    })
  }
  build(q as unknown as Knex.QueryBuilder, 0, collection)
}

/** The collections a condition's hops read (each EXISTS target). */
function planTargets(plan: NonNullable<PathPlan>): string[] {
  return plan.hops.map((h) => (h.kind === 'm2o' ? h.to : h.child))
}

export type OrCondition = { or: FilterCondition[] }

/**
 * A calculated field that does NOT compile to SQL cannot narrow or order a
 * list. Naming one used to reach the database as a column and come back as a
 * 500; the caller is told which field and why instead.
 */
async function assertFilterableFields(
  collection: string,
  filter: Record<string, unknown>,
  sort: string[],
  conditions: Array<FilterCondition | OrCondition> | undefined,
  rels: CMSRelation[]
): Promise<void> {
  const named = new Set<string>()
  const walk = (f: unknown) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      if ((k === '_and' || k === '_or') && Array.isArray(v)) for (const c of v) walk(c)
      else if (!k.startsWith('_') && !k.startsWith('$')) named.add(k)
    }
  }
  walk(filter)
  for (const s of sort) {
    const path = s.startsWith('-') ? s.slice(1) : s
    if (!path.includes('.')) named.add(path)
  }
  for (const c of conditions ?? []) {
    const list = 'or' in c ? c.or : [c]
    for (const one of list) {
      // `$state`, `$aging`, `$at_risk`… are virtual paths with their own compilers.
      if (one?.path?.length === 1 && !String(one.path[0]).startsWith('$'))
        named.add(String(one.path[0]))
    }
  }
  await assertRelationPathsExist(collection, filter, sort, conditions)
  if (named.size === 0) return
  await assertNamedFieldsExist(collection, named, rels)
  const computed = (await getComputedFields(collection)).filter(
    (f) =>
      named.has(f.field) &&
      (f.computed_type === 'read' || f.computed_type === 'rollup') &&
      !(f.computed_store === true || f.computed_store === 1)
  )
  if (computed.length === 0) return
  const [physical, compiled] = await Promise.all([
    getActualColumns(collection),
    primeVirtualSql(collection)
  ])
  const blocked = computed.filter((f) => !physical.has(f.field) && !compiled.has(f.field))
  if (blocked.length === 0) return
  const names = blocked.map((f) => `"${f.field}"`).join(', ')
  throw Object.assign(
    new Error(
      `${names} ${blocked.length === 1 ? 'is' : 'are'} calculated when the record is read and cannot be filtered or sorted`
    ),
    { statusCode: 400, code: 'FIELD_NOT_FILTERABLE', fields: blocked.map((f) => f.field) }
  )
}

/**
 * The last segment of a relation path in a filter, sort or condition
 * (`project.division`, `{project: {division: …}}`) must be a field of the
 * collection the path lands on: it reached SQL and answered 500 "Invalid column
 * name 'division'" (army 5 b16-N8). Refused as 400 UNKNOWN_FIELD naming the
 * path. A hop this check cannot follow (an M2A, a `$` path) is left to the
 * compilers and the other gates, as before.
 */
async function assertRelationPathsExist(
  collection: string,
  filter: Record<string, unknown>,
  sort: string[],
  conditions: Array<FilterCondition | OrCondition> | undefined
): Promise<void> {
  const paths: string[][] = []
  const walk = (f: unknown, prefix: string[]) => {
    if (Array.isArray(f)) {
      for (const c of f) walk(c, prefix)
      return
    }
    if (!f || typeof f !== 'object') return
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      if (k === '_and' || k === '_or' || k === '_some' || k === '_none') walk(v, prefix)
      else if (k.startsWith('_') || k.startsWith('$')) continue
      else {
        const path = [...prefix, ...k.split('.')]
        paths.push(path)
        walk(v, path)
      }
    }
  }
  walk(filter, [])
  for (const s of sort) paths.push((s.startsWith('-') ? s.slice(1) : s).split('.'))
  for (const c of conditions ?? []) {
    const list = 'or' in c ? c.or : [c]
    for (const one of list) {
      const p = (one as { path?: unknown })?.path
      if (Array.isArray(p)) paths.push(p.map(String))
    }
  }
  const seen = new Set<string>()
  for (const segs of paths) {
    if (segs.length < 2 || segs.some((s) => !s || s.startsWith('$'))) continue
    // `collection.column` names the root's own column (assertNamedFieldsExist judges it).
    if (segs.length === 2 && segs[0].toLowerCase() === collection.toLowerCase()) continue
    const key = segs.join('.').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    let current = collection
    let farLeg: string | undefined
    let followed = true
    for (const seg of segs.slice(0, -1)) {
      const hop = resolveFilterHop(seg, current, await getRelsForCollection(current))
      if (!hop) {
        followed = false
        break
      }
      current = hop.next
      farLeg = hop.farLeg
    }
    if (!followed) continue
    const last = new Set([segs[segs.length - 1]])
    try {
      try {
        await assertNamedFieldsExist(current, last, await getRelsForCollection(current))
      } catch (err) {
        // The junction's own leg to the far row (`divisions: {_some: {division: …}}`,
        // the cascade pickers' shape) is unwrapped by the compiler — it names the far
        // row itself (army 6: every M2M cascade picker answered 400). Any other
        // junction column is not compiled there and stays refused.
        if (
          (err as { code?: unknown }).code !== 'UNKNOWN_FIELD' ||
          !farLeg ||
          segs[segs.length - 1].toLowerCase() !== farLeg.toLowerCase()
        )
          throw err
      }
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'UNKNOWN_FIELD') throw err
      const path = segs.join('.')
      throw Object.assign(new Error(`Unknown field ${path}`), {
        statusCode: 400,
        code: 'UNKNOWN_FIELD',
        fields: [path]
      })
    }
  }
}

/**
 * A filter, sort or condition naming a field the collection does not have
 * (a saved link that outlived a rename: `ctx=[{"path":["nope"]…}]`) reached
 * the database and came back as a 500 "Invalid column name 'nope'", which a
 * list showed as an empty result. It is a 400 naming the field instead.
 * Anything the compilers resolve without a column — a relation alias, a
 * registered field, a calculated field, a `collection.column` name — passes.
 */
async function assertNamedFieldsExist(
  collection: string,
  named: Set<string>,
  rels: CMSRelation[]
): Promise<void> {
  const lookup = async () =>
    new Set([...(await getActualColumns(collection))].map((c) => c.toLowerCase()))
  let cols = await lookup()
  // No columns at all: not a table this check can judge (a view-backed collection).
  if (cols.size === 0) return
  const candidates = [...named]
    .map((n) => (n.startsWith(`${collection}.`) ? n.slice(collection.length + 1) : n))
    .filter(
      (n) =>
        !n.includes('.') &&
        !n.startsWith('$') &&
        !findM2ORelation(n, collection, rels) &&
        !findO2MRelation(n, collection, rels) &&
        !findM2MRelation(n, collection, rels)
    )
  const missing = () => candidates.filter((n) => !cols.has(n.toLowerCase()))
  if (missing().length === 0) return
  const [fields, virtual] = await Promise.all([
    getFields(collection).catch(() => [] as CMSField[]),
    primeVirtualSql(collection)
  ])
  const registered = new Set(fields.map((f) => f.field.toLowerCase()))
  const unresolved = () =>
    missing().filter((n) => !registered.has(n.toLowerCase()) && !virtual.has(n))
  if (unresolved().length === 0) return
  // Looked up once more before refusing: a column added since the cache filled.
  forgetActualColumns(collection)
  cols = await lookup()
  const unknown = unresolved()
  if (unknown.length === 0) return
  const names = unknown.map((f) => `"${f}"`).join(', ')
  throw Object.assign(
    new Error(
      `This list's filter or sort names ${unknown.length === 1 ? 'a field' : 'fields'} ${collection} does not have: ${names}`
    ),
    { statusCode: 400, code: 'UNKNOWN_FIELD', fields: unknown }
  )
}

/** Active at-risk rules named by a `$at_risk` condition value (id / ids / 'any'). */
async function loadRiskRules(collection: string, value: unknown) {
  const raw = Array.isArray(value) ? value : [value]
  const wantAll = raw.some((v) => v === 'any' || v === '*')
  const ids = raw.map((v) => Number(v)).filter((n) => Number.isFinite(n))
  const { parseActiveRules } = await import('../routes/at-risk.js')
  const ruleRows = (await db('nivaro_at_risk_rules')
    .where({ collection, is_active: true })
    .modify((b) => {
      if (!wantAll) void b.whereIn('id', ids.length ? ids : [-1])
    })
    .orderBy('id')) as Parameters<typeof parseActiveRules>[0]
  return parseActiveRules(ruleRows)
}

/** Sync WHERE for pre-loaded rules: OR across rules, AND inside each; none = match nothing. */
function applyRiskRules(
  q: QB,
  collection: string,
  rules: Awaited<ReturnType<typeof loadRiskRules>>,
  applyRule: typeof import('../routes/at-risk.js')['applyRuleConditions']
) {
  if (rules.length === 0) {
    q.whereRaw('1 = 0')
    return
  }
  for (const rule of rules) {
    q.orWhere(function (this: QB) {
      if (!applyRule(this as never, collection, rule.conditions)) this.whereRaw('1 = 0')
    })
  }
}

/**
 * filter={"$integrations": "danger"} / conditions path $integrations — how
 * far behind a record's integration partners are, aggregated across every
 * partner. Mirrors $addendums: an EXISTS/NOT EXISTS subquery over
 * `nivaro_integration_obligations` keyed on (collection, item). Exported so
 * both `applyFilters` (the `filter=` surface) and `applyConditions` (the
 * collection browser's `conditions[]` surface) compile it identically — one
 * implementation, both callers, the same precedent as `applyStateFilter`.
 *
 * A 'superseded' row was replaced by a newer one and never counts, in every
 * bucket including 'none' — a record whose only rows are superseded reads
 * the same as a record with no ledger rows at all.
 *
 *   'danger'   — a partner is overdue, failed, or never got word at all
 *   'warning'  — a partner is still pending, or was skipped (not by its own send rule:
 *                that one is owed nothing and sits in no bucket — obligationNotNeeded)
 *   'positive' — every non-superseded row for this record is a clean send
 *   'none'     — no integration has ever opened an obligation for it
 *
 * An unrecognised value narrows to nothing rather than widening — the
 * `applyStateFilter` rule: a filter that fails to read must never silently
 * answer with every row in the collection.
 */
export function applyIntegrationsFilter(q: QB, collection: string, rawValue: unknown): void {
  const want = String(Array.isArray(rawValue) ? rawValue[0] : (rawValue ?? ''))
  const outcomesByBucket: Record<string, string[]> = {
    danger: ['overdue', 'failed', 'missing'],
    warning: ['pending', 'skipped'],
    positive: ['sent']
  }
  if (want !== 'none' && !outcomesByBucket[want]) {
    q.whereRaw('1 = 0')
    return
  }
  const exists = function (this: QB) {
    this.select(db.raw('1'))
      .from('nivaro_integration_obligations as io')
      .where('io.collection', collection)
      .whereRaw(`io.item = ${idText(undefined, '??.??')}`, [collection, 'id'])
      .whereNot('io.outcome', 'superseded')
    // `skipped` = a skip that is not the partner's own send rule (that one is owed nothing).
    if (want !== 'none') whereObligationOutcomeIn(this, 'io', outcomesByBucket[want])
  }
  if (want === 'none') q.whereNotExists(exists)
  else q.whereExists(exists)
}

export async function applyConditions(
  q: QB,
  conditions: Array<FilterCondition | OrCondition>,
  collection: string,
  /** The reader — the `$unseen` path (their own watermarks) and `$CURRENT_USER` values. */
  userId?: string | null,
  /** The caller's read gates: every relation hop is narrowed to rows they may read (H12). */
  gate?: FilterScopeGate
) {
  // `$CURRENT_USER` values become the reader's id (shared "My …" saved views, bid idea 68).
  conditions = resolveConditionTokens(conditions, userId)
  for (const cond of conditions) {
    // OR group: each branch is a normal path condition; the group ANDs with
    // the rest of the conditions.
    if ('or' in cond && Array.isArray(cond.or)) {
      type Branch =
        | { kind: 'path'; plan: NonNullable<PathPlan>; op: string; value: unknown }
        | { kind: 'risk'; rules: Awaited<ReturnType<typeof loadRiskRules>> }
        | { kind: 'state'; op: string; value: unknown }
        | { kind: 'addendums'; value: unknown }
      const branches: Branch[] = []
      for (const sub of cond.or) {
        if (!Array.isArray(sub.path) || sub.path.length === 0) continue
        // Virtual paths an OR group understands: `$at_risk` (the highlight-rule pills OR their
        // picks), `$state` and `$addendums` (a step pick on a collection with addenda = "the
        // record's own step OR an open addendum's", CBV 2026-11-25) — each through the same
        // compiler as a top-level condition. Other `$` paths are skipped.
        if (sub.path[0] === '$at_risk' && sub.path.length === 1) {
          branches.push({ kind: 'risk', rules: await loadRiskRules(collection, sub.value) })
          continue
        }
        if (sub.path[0] === '$state' && sub.path.length === 1) {
          branches.push({ kind: 'state', op: sub.op || '_in', value: sub.value })
          continue
        }
        if (sub.path[0] === ADDENDUMS_FIELD && sub.path.length === 1) {
          branches.push({ kind: 'addendums', value: sub.value })
          continue
        }
        if (sub.path[0].startsWith('$')) continue
        const plan = await planConditionPath(collection, sub.path)
        if (plan) {
          await gate?.prime(planTargets(plan))
          branches.push({ kind: 'path', plan, op: sub.op, value: sub.value })
        }
      }
      if (branches.length === 0) continue
      const { applyRuleConditions } = await import('../routes/at-risk.js')
      q.where(function () {
        for (const b of branches) {
          this.orWhere(function () {
            if (b.kind === 'risk')
              applyRiskRules(this as QB, collection, b.rules, applyRuleConditions)
            else if (b.kind === 'state')
              applyStateFilter(this as QB, collection, { [b.op]: b.value })
            else if (b.kind === 'addendums') applyAddendumsFilter(this as QB, collection, b.value)
            else applyPlannedCondition(this as QB, collection, b.plan, b.op, b.value, gate)
          })
        }
      })
      continue
    }
    if (!('path' in cond) || !Array.isArray(cond.path) || cond.path.length === 0) continue
    // Virtual path: workflow/pipeline state by key — resolved against the
    // instance tables so state filters run server-side over the full set.
    if (cond.path[0] === '$state' && cond.path.length === 1) {
      // The SAME compiler `filter={"$state":…}` uses, handed this condition's
      // own operator: `_in`/`_eq` include, `_nin`/`_neq` exclude (NOT EXISTS,
      // which keeps a record running no pipeline at all — the SQL-natural
      // reading, and the one the filter surface already had). The op used to
      // be ignored here, so every $state condition compiled as an include and
      // exclude could not be expressed on this surface at all; a caller that
      // wanted "anything but completed" had to send the complement of the
      // state list and keep it in step with the template by hand.
      //
      // An operator neither surface knows narrows to nothing rather than
      // quietly widening — see applyStateFilter. That is deliberately unlike
      // applyOneFilter's unknown-op no-op: a plain column filter that fails to
      // narrow is a wrong list, a state filter that fails to narrow is every
      // record in the collection.
      applyStateFilter(q, collection, { [cond.op || '_in']: cond.value })
      continue
    }
    // Virtual path: hours in the current pipeline state — see applyAgingFilter.
    if (cond.path[0] === '$aging' && cond.path.length === 1) {
      applyAgingFilter(q, collection, cond.op, cond.value)
      continue
    }
    // Virtual path: addendum presence — 'active' = an addendum still in flight
    // (draft/submitted/review), 'none' = no active addendum, 'any' = ever had one.
    if (cond.path[0] === ADDENDUMS_FIELD && cond.path.length === 1) {
      applyAddendumsFilter(q, collection, cond.value)
      continue
    }
    // Virtual path: who wrote to the record — "touched by an integration
    // since Monday", "never edited by a person". See parseOriginFilter.
    if (cond.path[0] === ORIGIN_FIELD && cond.path.length === 1) {
      await primeOriginColumn()
      applyOriginFilter(q, collection, parseOriginFilter(cond.value, cond.op))
      continue
    }
    // Virtual path: integration obligations — see applyIntegrationsFilter.
    if (cond.path[0] === INTEGRATIONS_FIELD && cond.path.length === 1) {
      applyIntegrationsFilter(q, collection, cond.value)
      continue
    }
    // Virtual path: at-risk highlight rules — value = rule id (or an array of
    // ids, OR'd; 'any' = every active rule). The rule's conditions compile to
    // SQL through applyRuleConditions, so the same rule that TINTS a row can
    // FILTER the list ("on hold" pill). A rule that cannot compile (unknown
    // op) matches nothing rather than everything.
    if (cond.path[0] === '$at_risk' && cond.path.length === 1) {
      const rules = await loadRiskRules(collection, cond.value)
      const { applyRuleConditions } = await import('../routes/at-risk.js')
      q.where(function (this: QB) {
        applyRiskRules(this, collection, rules, applyRuleConditions)
      })
      continue
    }
    // Virtual path: changed by someone other than the reader in a time window
    // (realtime 2026-11-14, services/changed-filter.ts). One bounded read of the
    // activity log's window answers the ids, shared by the page and its total.
    if (cond.path[0] === CHANGED_FIELD && cond.path.length === 1) {
      const { f, ids } = await resolveChangedCondition(cond, collection, userId ?? null)
      applyChangedFilter(q, collection, f, userId ?? null, ids)
      continue
    }
    // Virtual path: changed after approval (round 7, item 21, services/approval-changes.ts) —
    // records in an approved state with an app write since, in a field the reader may read.
    if (cond.path[0] === APPROVAL_CHANGED_FIELD && cond.path.length === 1) {
      const want = approvalChangedWanted(cond)
      const ids = await resolveApprovalChangedCondition(cond, collection, userId ?? null)
      if (ids === null) {
        if (want) q.whereRaw('1 = 0')
      } else if (ids.length === 0) {
        if (want) q.whereRaw('1 = 0')
      } else if (want) whereInList(q, `${collection}.id`, ids)
      else q.whereNot((b) => whereInList(b, `${collection}.id`, ids))
      continue
    }
    // Virtual path: changed since the reader last opened it (#643) — edited,
    // moved or commented on by someone else after their newest open. A record
    // the reader never opened never matches; without a reader nothing does.
    if (cond.path[0] === '$unseen' && cond.path.length === 1) {
      const wantUnseen = cond.value !== false && cond.value !== 'false' && cond.value !== 0
      if (!userId) {
        if (wantUnseen) q.whereRaw('1 = 0')
        continue
      }
      const { whereUnseen } = await import('./record-unseen.js')
      if (wantUnseen) whereUnseen(q as never, collection, collection, userId)
      else
        q.whereNot(function (this: QB) {
          whereUnseen(this as never, collection, collection, userId)
        })
      continue
    }
    // Content-presence virtual paths (#397/#398): $has_comments / $has_tasks /
    // $has_failed_push / $missing_required. Value truthiness picks the side —
    // {_eq: true} = has, {_eq: false} = does not have.
    if (cond.path.length === 1 && cond.path[0].startsWith('$has_')) {
      const wantHas = cond.value !== false && cond.value !== 'false' && cond.value !== 0
      const kind = cond.path[0]
      const exists = (cb: (this: QB) => void) =>
        wantHas ? q.whereExists(cb) : q.whereNotExists(cb)
      if (kind === '$has_comments') {
        exists(function () {
          this.select(db.raw('1'))
            .from('nivaro_comments as cmt')
            .where('cmt.collection', collection)
            .whereNull('cmt.deleted_at')
            .whereRaw(`cmt.item = ${idText(undefined, '??.??')}`, [collection, 'id'])
        })
        continue
      }
      if (kind === '$has_tasks') {
        exists(function () {
          this.select(db.raw('1'))
            .from('nivaro_tasks as tsk')
            .where('tsk.collection', collection)
            // Open tasks only (#1017): a record whose tasks are all done has
            // nothing left to do.
            .whereIn('tsk.status', ['open', 'in_progress'])
            .whereRaw(`tsk.item = ${idText(undefined, '??.??')}`, [collection, 'id'])
          // 'overdue' narrows to a task past its due date.
          if (cond.value === 'overdue')
            this.whereRaw(`${dateOnly(db, 'tsk.due_date')} < ${dateOnly(db, nowUtc(db))}`)
        })
        continue
      }
      if (kind === '$has_failed_push') {
        exists(function () {
          this.select(db.raw('1'))
            .from('nivaro_erp_submissions as erp')
            .where('erp.collection', collection)
            .where('erp.status', 'failed')
            .whereRaw(`erp.item = ${idText(undefined, '??.??')}`, [collection, 'id'])
        })
        continue
      }
      if (kind === '$has_files') {
        // Attachments live behind a per-collection junction to nivaro_files —
        // resolve the first registered file M2M (e.g. workflows_files).
        const rels2 = await getRelsForCollection(collection)
        const fileAlias = rels2.find(
          (r) =>
            r.one_collection === collection &&
            r.junction_field &&
            r.many_collection &&
            /_files$/.test(r.many_collection)
        )
        if (!fileAlias?.many_collection || !fileAlias.junction_field) continue
        const junction = fileAlias.many_collection
        const parentFk = fileAlias.many_field
        if (
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(junction) ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(parentFk)
        )
          continue
        exists(function () {
          this.select(db.raw('1'))
            .from(`${junction} as jf`)
            .whereRaw(`jf.?? = ??.??`, [parentFk, collection, 'id'])
        })
        continue
      }
      continue
    }
    if (cond.path[0] === '$missing_required' && cond.path.length === 1) {
      // Records missing any required physical field (#398). Alias/computed
      // required fields are out of scope here — they have no column to test.
      try {
        const reqFields = (await db('nivaro_fields')
          .where({ collection, required: true })
          .select('field', 'type')) as Array<{ field: string; type: string }>
        const physical = new Set<string>(
          (
            (await infoColumns(db)
              .where({ table_name: collection })
              .select('column_name')) as Array<{ column_name?: string; COLUMN_NAME?: string }>
          )
            // MySQL names information_schema columns in upper case whatever the select says.
            .map((c) => String(c.column_name ?? c.COLUMN_NAME ?? '').toLowerCase())
        )
        const cols = reqFields.filter(
          (f) => physical.has(f.field.toLowerCase()) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.field)
        )
        if (!cols.length) {
          // No testable required fields — "missing required" matches nothing.
          q.whereRaw('1 = 0')
          continue
        }
        q.where(function () {
          for (const c of cols) {
            this.orWhereNull(`${collection}.${c.field}`)
            // Empty-string only counts as missing on string columns — MSSQL
            // coerces '' to 0 against int columns, which would flag every 0.
            if (c.type === 'string' || c.type === 'text') {
              this.orWhere(`${collection}.${c.field}`, '')
            }
          }
        })
      } catch {
        q.whereRaw('1 = 0')
      }
      continue
    }
    const plan = await planConditionPath(collection, cond.path)
    if (!plan) continue
    await gate?.prime(planTargets(plan))
    applyPlannedCondition(q, collection, plan, cond.op, cond.value, gate)
  }
}

// ─── Public item service API ──────────────────────────────────────────────────

// ── To-many aliases in `fields=` ─────────────────────────────────────────────
// `fields=id,lines.amount,tags.name` — the related rows of each record on the
// page, read AS THE CALLER through readItems (permission, field list, row
// filter and user scopes of the related collection all apply). One read per
// alias per page, never per record.
const TO_MANY_PER_PARENT = Math.max(1, Number(process.env.TO_MANY_PER_PARENT) || 200)
const TO_MANY_TOTAL = 5000
const TO_MANY_DEPTH = 2

type ToManyPlan =
  | { kind: 'o2m'; alias: string; child: string; fk: string; fields: string[] }
  | {
      kind: 'm2m'
      alias: string
      junction: string
      fkToParent: string
      fkToOther: string
      other: string
      fields: string[]
    }
  | {
      kind: 'm2a'
      alias: string
      junction: string
      fkToParent: string
      itemField: string
      discriminator: string
      allowed: string[]
      fields: string[]
    }

async function planToMany(
  collection: string,
  rels: CMSRelation[],
  nested: Record<string, string[]>
): Promise<ToManyPlan[]> {
  const plans: ToManyPlan[] = []
  for (const [alias, fields] of Object.entries(nested)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) continue
    const o2m =
      findO2MRelation(alias, collection, rels) ??
      // The child-table-name form of an alias (`workflow_line_items`).
      rels.find(
        (r) =>
          r.one_collection === collection &&
          r.junction_field == null &&
          r.many_collection === alias &&
          r.one_field != null
      ) ??
      null
    if (o2m?.many_collection && o2m.many_field) {
      plans.push({ kind: 'o2m', alias, child: o2m.many_collection, fk: o2m.many_field, fields })
      continue
    }
    const leg = rels.find(
      (r) =>
        r.one_collection === collection &&
        r.junction_field != null &&
        (r.one_field === alias || r.many_collection === alias)
    )
    if (!leg?.many_collection || !leg.junction_field) continue
    const junctionRels = await getRelations(leg.many_collection)
    const other = junctionRels.find(
      (r) => r.many_collection === leg.many_collection && r.many_field === leg.junction_field
    )
    if (!other) continue
    // A link to several collections names its target per row (#1220).
    if (!other.one_collection) {
      const allowed = parseAllowedList(other.one_allowed_collections)
      if (allowed.length === 0) continue
      plans.push({
        kind: 'm2a',
        alias,
        junction: leg.many_collection,
        fkToParent: leg.many_field,
        itemField: leg.junction_field,
        discriminator:
          (other as { one_collection_field?: string | null }).one_collection_field || 'collection',
        allowed,
        fields
      })
      continue
    }
    plans.push({
      kind: 'm2m',
      alias,
      junction: leg.many_collection,
      fkToParent: leg.many_field,
      fkToOther: leg.junction_field,
      other: other.one_collection,
      fields
    })
  }
  return plans
}

async function readAllAsCaller(
  user: User,
  collection: string,
  fields: string[],
  filter: Record<string, unknown>,
  workspaceId: string | undefined,
  depth: number
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  for (let offset = 0; offset < TO_MANY_TOTAL; offset += 1000) {
    const page = (await readItemsAtDepth(
      user,
      collection,
      { fields, filter, sort: ['id'], limit: 1000, offset },
      workspaceId,
      depth
    )) as { data: Record<string, unknown>[] }
    out.push(...page.data)
    if (page.data.length < 1000) break
  }
  return out
}

/** Attach `row[alias] = [related rows]` for every planned alias. A caller who
 *  may not read the related collection gets empty lists, not an error. */
async function expandToMany(
  user: User,
  items: Record<string, unknown>[],
  plans: ToManyPlan[],
  workspaceId: string | undefined,
  depth: number
): Promise<string[]> {
  const truncated: string[] = []
  const ids = [...new Set(items.map((i) => i.id).filter((v) => v != null))] as Array<
    string | number
  >
  for (const plan of plans) {
    for (const it of items) it[plan.alias] = []
    if (ids.length === 0 || depth >= TO_MANY_DEPTH) continue
    const byParent = new Map<string, Record<string, unknown>[]>()
    const push = (parent: unknown, row: Record<string, unknown>) => {
      const k = String(parent)
      const list = byParent.get(k) ?? []
      if (list.length >= TO_MANY_PER_PARENT) {
        if (!truncated.includes(plan.alias)) truncated.push(plan.alias)
        return
      }
      list.push(row)
      byParent.set(k, list)
    }
    const wantsAll = plan.fields.includes('*')
    try {
      if (plan.kind === 'o2m') {
        const fields = wantsAll ? ['*'] : [...new Set(['id', plan.fk, ...plan.fields])]
        for (let i = 0; i < ids.length; i += 500) {
          const rows = await readAllAsCaller(
            user,
            plan.child,
            fields,
            serverBuiltFilter({ [plan.fk]: { _in: ids.slice(i, i + 500) } }),
            workspaceId,
            depth + 1
          )
          for (const r of rows) {
            // An expanded FK comes back as the related record.
            const raw = r[plan.fk]
            const parent =
              raw && typeof raw === 'object' ? (raw as Record<string, unknown>).id : raw
            // A child policy without the FK returns the row without it: the caller may not
            // learn which parent it belongs to, so it is not attached anywhere.
            if (parent == null) continue
            push(parent, r)
          }
        }
      } else if (plan.kind === 'm2a') {
        await expandM2A(user, ids, plan, workspaceId, depth, push)
      } else {
        const links: Array<{ parent: unknown; other: unknown }> = []
        for (let i = 0; i < ids.length; i += 1000) {
          const rows = (await db(plan.junction)
            .whereIn(plan.fkToParent, ids.slice(i, i + 1000))
            .whereNotNull(plan.fkToOther)
            .orderBy('id')
            .select({ parent: plan.fkToParent, other: plan.fkToOther })) as Array<{
            parent: unknown
            other: unknown
          }>
          links.push(...rows)
        }
        const otherIds = [...new Set(links.map((l) => String(l.other)))]
        const fields = wantsAll ? ['*'] : [...new Set(['id', ...plan.fields])]
        const found = new Map<string, Record<string, unknown>>()
        for (let i = 0; i < otherIds.length && found.size < TO_MANY_TOTAL; i += 500) {
          const rows = await readAllAsCaller(
            user,
            plan.other,
            fields,
            { id: { _in: otherIds.slice(i, i + 500) } },
            workspaceId,
            depth + 1
          )
          for (const r of rows) found.set(String(r.id), r)
        }
        for (const l of links) {
          const row = found.get(String(l.other))
          if (row) push(l.parent, { ...row })
        }
      }
    } catch (err) {
      // No read permission on the related collection (or a field the read had to name is
      // outside the caller's list, REVIEW-R5 M1): the lists stay empty, the parent read stands.
      if (
        !(err instanceof ForbiddenError) &&
        !(err instanceof CollectionNotFoundError) &&
        !isFieldNotReadable(err)
      )
        throw err
      byParent.clear()
    }
    for (const it of items) it[plan.alias] = byParent.get(String(it.id)) ?? []
  }
  return truncated
}

/**
 * One link row per junction row (#1220), the linked record read per the
 * discriminator — one read per named collection, never per row. People
 * (`directus_users` / `nivaro_users`) answer directory columns only and never
 * a redacted account; business collections are read AS THE CALLER, so their
 * permission, field list, row filter and scopes apply. A collection the
 * relation does not allow, or the caller may not read, leaves `item: null`.
 */
async function expandM2A(
  user: User,
  parentIds: Array<string | number>,
  plan: Extract<ToManyPlan, { kind: 'm2a' }>,
  workspaceId: string | undefined,
  depth: number,
  push: (parent: unknown, row: Record<string, unknown>) => void
): Promise<void> {
  const links: Array<Record<string, unknown>> = []
  for (let i = 0; i < parentIds.length; i += 1000) {
    const rows = (await db(plan.junction)
      .whereIn(plan.fkToParent, parentIds.slice(i, i + 1000))
      .orderBy('id')
      .select({
        id: 'id',
        parent: plan.fkToParent,
        item: plan.itemField,
        coll: plan.discriminator
      })) as Array<Record<string, unknown>>
    links.push(...rows)
    if (links.length >= TO_MANY_TOTAL) break
  }
  const itemFields = m2aItemFields(plan.fields, plan.discriminator)
  const found = new Map<string, Map<string, Record<string, unknown>>>()
  if (itemFields.length > 0) {
    const byCollection = new Map<string, Set<string>>()
    for (const l of links) {
      const c = m2aReadCollection(l.coll, plan.allowed)
      if (!c || l.item == null || l.item === '') continue
      byCollection.set(c, (byCollection.get(c) ?? new Set()).add(String(l.item)))
    }
    for (const [c, idSet] of byCollection) {
      const rows = new Map<string, Record<string, unknown>>()
      const ids = [...idSet]
      try {
        if (c === 'nivaro_users') {
          // What GET /users gives this caller and nothing more: the directory
          // projection, the directory's listing rules, and never through a key
          // whose scopes leave nivaro_users out.
          if (!peopleReadable(user.api_key_scopes)) continue
          const cols = peopleFields(itemFields)
          for (let i = 0; i < ids.length; i += 1000) {
            const q = db('nivaro_users')
              .whereIn('id', ids.slice(i, i + 1000))
              .select(cols)
            applyDirectoryListingRules(q)
            const us = (await q) as Array<Record<string, unknown>>
            for (const u of us) rows.set(m2aIdKey(u.id), u)
          }
        } else {
          if (!(await getCollection(c))) continue
          const fields = itemFields[0] === '*' ? ['*'] : [...new Set(['id', ...itemFields])]
          for (let i = 0; i < ids.length; i += 500) {
            const rs = await readAllAsCaller(
              user,
              c,
              fields,
              { id: { _in: ids.slice(i, i + 500) } },
              workspaceId,
              depth + 1
            )
            for (const r of rs) rows.set(m2aIdKey(r.id), r)
          }
        }
      } catch (err) {
        // Unreadable (or no longer present) — its links read `item: null`.
        if (
          !(err instanceof ForbiddenError) &&
          !(err instanceof CollectionNotFoundError) &&
          !isFieldNotReadable(err)
        )
          throw err
        continue
      }
      found.set(c, rows)
    }
  }
  for (const l of links) {
    const c = m2aReadCollection(l.coll, plan.allowed)
    const row: Record<string, unknown> = {
      id: l.id,
      [plan.discriminator]: l.coll ?? null,
      item_id: l.item ?? null
    }
    if (itemFields.length > 0) {
      row.item = c && l.item != null ? (found.get(c)?.get(m2aIdKey(l.item)) ?? null) : null
    }
    push(l.parent, row)
  }
}

// ── Keyset paging (`after=<cursor>`) ─────────────────────────────────────────
interface KeysetPlan {
  sorts: KeysetSort[]
  values: unknown[] | null
  /** SQL type of each sort column that holds a date or time, else null. */
  dateTypes: Array<string | null>
}

const KEYSET_DATE_TYPES = new Set([
  'date',
  'datetime',
  'datetime2',
  'smalldatetime',
  'datetimeoffset',
  'time'
])

async function planKeyset(
  collection: string,
  sort: string[],
  after: string,
  allowedFields: string[] | null
): Promise<KeysetPlan> {
  const sorts = keysetSorts(sort)
  const physical = await getActualColumns(collection)
  const byLower = new Map([...physical].map((c) => [c.toLowerCase(), c]))
  for (const s of sorts) {
    const real = byLower.get(s.column.toLowerCase())
    if (!real) {
      throw Object.assign(
        new Error(`"${s.column}" is not stored on ${collection}, so a cursor cannot walk by it`),
        { statusCode: 400, code: 'CURSOR_SORT_UNSUPPORTED' }
      )
    }
    // The cursor carries the sort values: never those of a field the caller cannot read.
    if (allowedFields && real !== 'id' && !allowedFields.includes(real)) {
      throw Object.assign(new Error(`"${s.column}" cannot be sorted with a cursor`), {
        statusCode: 400,
        code: 'CURSOR_SORT_UNSUPPORTED'
      })
    }
    s.column = real
  }
  let dateTypes: Array<string | null> = sorts.map(() => null)
  if (isMssql()) {
    const rows = rawRows<{ c: string; t: string }>(
      await db.raw(
        `SELECT COLUMN_NAME AS c, DATA_TYPE AS t FROM information_schema.columns WHERE table_name = ?`,
        [collection]
      )
    )
    const typeOf = new Map(rows.map((r) => [String(r.c).toLowerCase(), String(r.t).toLowerCase()]))
    dateTypes = sorts.map((s) => {
      const t = typeOf.get(s.column.toLowerCase())
      return t && KEYSET_DATE_TYPES.has(t) ? t : null
    })
  }
  return { sorts, values: decodeCursor(after, collection, sorts, keysetSecret()), dateTypes }
}

/** The sort with `id` last (unless it is there already) — the order a by-number page shares
 *  with a cursor walk, so pages never repeat or skip a row on ties. */
function withIdTieBreakSort(sort: string[]): string[] {
  return sort.some((s) => s.replace(/^-/, '').toLowerCase() === 'id') ? sort : [...sort, 'id']
}

/** Every row that sorts after the cursor's row. */
function applyKeyset(q: QB, collection: string, plan: KeysetPlan): void {
  if (!plan.values) return
  const values = plan.values
  const col = (i: number) => db.raw('??.??', [collection, plan.sorts[i].column])
  // A date travels as the text SQL Server itself printed, and is read back
  // into the column's own type: a JavaScript date holds milliseconds, the
  // column holds more, and a rounded value would repeat or skip a row.
  const val = (i: number): Knex.Value =>
    plan.dateTypes[i] && typeof values[i] === 'string'
      ? (db.raw(`CONVERT(${plan.dateTypes[i]}, ?, 126)`, [values[i] as string]) as never)
      : (values[i] as Knex.Value)
  // NULLs lead an ascending sort on every engine (Postgres through nullsOrder in applySorts).
  const branches = keysetBranches(plan.sorts, values, true)
  if (branches.length === 0) {
    q.whereRaw('1 = 0')
    return
  }
  // SQLite: compare the way the list sorts (applySorts) — case-insensitively.
  const nocase = sortNoCase()
  q.where((outer) => {
    for (const terms of branches) {
      outer.orWhere((branch) => {
        for (const t of terms) {
          const c = nocase
            ? db.raw('??.?? COLLATE NOCASE', [collection, plan.sorts[t.column].column])
            : col(t.column)
          if (t.test === 'eq') branch.where(c, '=', val(t.column))
          else if (t.test === 'null') branch.whereNull(c as unknown as string)
          else if (t.test === 'not_null') branch.whereNotNull(c as unknown as string)
          else if (t.test === 'gt') branch.where(c, '>', val(t.column))
          else if (t.test === 'lt') branch.where(c, '<', val(t.column))
          else if (t.test === 'gt_or_null')
            branch.where((w) => w.where(c, '>', val(t.column)).orWhereNull(c as unknown as string))
          else if (t.test === 'lt_or_null')
            branch.where((w) => w.where(c, '<', val(t.column)).orWhereNull(c as unknown as string))
        }
      })
    }
  })
}

const KEYSET_COL = (i: number) => `__ks_${i}`

/**
 * Grouped aggregates over the rows a list read would match — same filter,
 * search, conditions, row filter and scopes, read as the caller.
 */
export async function aggregateItems(
  user: User,
  collection: string,
  query: Omit<ItemsQuery, 'aggregate'> & { aggregate: AggregateSpec },
  req?: FastifyRequest,
  workspaceId?: string
): Promise<{
  data: AggregateRow[]
  total: number
  limit: number
  offset: number
  truncated?: boolean
}> {
  // No aggregates for a partner caller (a count or sum over the wall is an oracle).
  if (await partnerSideOf(user, req)) throw new PartnerRefusal('NOT_ALLOWED')
  const { fields: _f, sort: _s, after: _a, ...rest } = query
  return (await readItems(user, collection, { ...rest, fields: ['id'] }, req, workspaceId)) as never
}

/** readItems for a nested read: no request, a depth that stops the recursion. */
async function readItemsAtDepth(
  user: User,
  collection: string,
  query: ItemsQuery,
  workspaceId: string | undefined,
  depth: number
) {
  return toManyDepth.run(depth, () => readItems(user, collection, query, undefined, workspaceId))
}

const toManyDepth = new AsyncLocalStorage<number>()

/** #2443 — the count statement carries no gate at all: the whole table is the answer. */
function isUngatedCount(collection: string, sql: { sql: string; bindings?: readonly unknown[] }) {
  if (!isMssql() || (sql.bindings?.length ?? 0) > 0) return false
  return sql.sql === dbRead(collection).count('* as count').toSQL().sql
}

/** SQL Server's own row count of a table (heap or clustered index); null when unknown. */
async function partitionRowCount(collection: string): Promise<number | null> {
  try {
    const rows = rawRows<{ n: number | string | null }>(
      await dbRead.raw(
        `SELECT SUM(p.rows) AS n FROM sys.partitions p
          WHERE p.object_id = OBJECT_ID(?) AND p.index_id IN (0, 1)`,
        [collection]
      )
    )
    const n = rows[0]?.n
    return n == null ? null : Number(n)
  } catch {
    return null
  }
}

/**
 * The filter half of a list read's gates, in the order readItems runs them: relations of every
 * collection the filter reaches primed, the named fields checked, and the compiler's own walk
 * (unknown field, unknown operator, a nested key under a field that links to nothing, a value
 * the column cannot hold in a range). Answers the fitted copy the query compiles from. ONE
 * definition for readItems and the filter checker (build_filter, #3211), so the two never drift.
 */
async function compileFilterGates(
  collection: string,
  filter: Record<string, unknown>,
  sort: string[],
  conditions: Array<FilterCondition | OrCondition> | undefined,
  rels: CMSRelation[]
): Promise<Record<string, unknown>> {
  // For each related collection referenced in the filter or sort, pre-load their
  // relations into the cache so the synchronous applyFilters can access them.
  await primeRelCacheForFilter(filter, collection, rels)
  await primeVirtualSql(collection)
  await primeVirtualFilters(filter)
  await assertFilterableFields(collection, filter, sort, conditions, rels)
  // Compiled from a copy: fitting values to column types rewrites operators.
  const fittedFilter = cloneFilterTree(filter)
  await assertFilterCompiles(fittedFilter, collection, rels)
  return fittedFilter
}

/**
 * A filter checker for one caller and collection (build_filter, #3211): the collection gates a
 * list read applies (servable, registered, readable, table present — refused exactly as
 * readItems refuses them), then a function that runs every FILTER gate of a list read over a
 * filter without reading a row. The function throws the same coded 400 the read would.
 */
export async function filterCheckerFor(
  user: User,
  collection: string
): Promise<(filter: Record<string, unknown>) => Promise<void>> {
  await assertServable(user, collection, 'read')
  clearRelCache()
  const [col, allowed, rels, noTable] = await Promise.all([
    getCollection(collection),
    can(user, 'read', collection),
    getRelsForCollection(collection),
    tableIsMissing(collection)
  ])
  if (!col) throw new CollectionNotFoundError(collection)
  if (!allowed) throw new ForbiddenError()
  if (noTable) throw new CollectionTableMissingError(collection)
  return async (filter) => {
    assertNoSensitivePaths(collection, filter, [], undefined)
    await assertReadableSystemPaths(user, collection, filter, [], undefined)
    await compileFilterGates(collection, filter, [], undefined, rels)
  }
}

/** Where one filter path lands: the collection and field its last segment names. */
export interface FilterPathTarget {
  collection: string
  /** The stored field compared — an M2O compared by operators is its FK column. */
  field: string
  /** The last hop was a relation (the field is the link itself, compared by id). */
  link: boolean
}

/**
 * Resolve a filter leaf's field segments (no operators, no _and/_or/_some/_none) the way the
 * compiler walks them: an M2O hops to the related collection, a to-many alias to its rows (an
 * M2M to the other side). Null when a segment names nothing the compiler would follow.
 */
export async function resolveFilterPath(
  collection: string,
  segments: string[]
): Promise<FilterPathTarget | null> {
  let current = collection
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const last = i === segments.length - 1
    const rels = await getRelsForCollection(current)
    const m2o = findM2ORelation(seg, current, rels)
    if (m2o) {
      if (last) return { collection: current, field: m2o.fkField, link: true }
      current = m2o.rel.one_collection as string
      continue
    }
    const o2m = findO2MRelation(seg, current, rels)
    if (o2m) {
      if (last) return { collection: current, field: seg, link: true }
      current = o2m.many_collection
      continue
    }
    const m2m = findM2MRelation(seg, current, rels)
    if (m2m) {
      if (last) return { collection: current, field: seg, link: true }
      current = m2m.otherCollection
      continue
    }
    if (!last) return null
    return { collection: current, field: seg, link: false }
  }
  return null
}

/** A searched list's matching rows, as its count query would count them. */
export interface SearchProbe {
  /** Distinct primary keys of every matching row. */
  ids: unknown[]
  /** What COUNT(*) over the same query answers. */
  n: number
}

/** Matches up to which a searched list reads its page by key and skips COUNT(*)
 *  (past ~50 ids they ride one OPENJSON parameter: one plan, no 2100-parameter cap). */
export const SEARCH_PROBE_CAP = 5000

/** The probe's verdict on the rows it read (`cap + 1` at most): null = too many. */
export function searchProbeOutcome(
  rows: Array<{ id: unknown }>,
  cap = SEARCH_PROBE_CAP
): SearchProbe | null {
  if (rows.length > cap) return null
  return { ids: [...new Set(rows.map((r) => r.id))], n: rows.length }
}

/** The count query (every gate, filter and the search) asked for ids instead. Exported for tests. */
export function searchProbeQuery(
  countQ: Knex.QueryBuilder,
  collection: string,
  cap = SEARCH_PROBE_CAP
) {
  return countQ
    .clone()
    .clearSelect()
    .select(`${collection}.id as id`)
    .limit(cap + 1)
}

/** The page restricted to the probe's keys. Exported for tests. */
export function searchProbePage(qb: Knex.QueryBuilder, column: string, ids: unknown[]) {
  if (ids.length < 50 || !isMssql()) return qb.whereIn(column, ids as never[])
  return qb.whereRaw('?? IN (SELECT [value] FROM OPENJSON(?))', [
    column,
    JSON.stringify(ids.filter((v) => v != null).map(String))
  ])
}

/**
 * The related-label paths a list search also matches (`browser_config.search_relations`,
 * services/search-relations.ts), judged as the caller hop by hop, grouped by the hops they
 * take, with the column type of every field searched and the scope gate that puts the
 * caller's read row filter and User Scopes on every hop (H12). Exported for tests.
 */
export interface SearchRelationPlan {
  groups: Array<SearchRelationGroup & { types: Map<string, string> }>
  gate?: FilterScopeGate
}

export async function searchRelationPlan(
  user: User | null | undefined,
  collection: string,
  browserConfig: unknown,
  rootAllowed: string[] | null,
  rels: CMSRelation[]
): Promise<SearchRelationPlan> {
  const configured = parseSearchRelations(browserConfig)
  if (!configured) return { groups: [] }
  const relsOf = (c: string) => (c === collection ? Promise.resolve(rels) : getRelsForCollection(c))
  const deps: SearchRelationDeps = {
    hop: async (c, seg) => {
      const r = await relsOf(c)
      const m2o = findM2ORelation(seg, c, r)
      if (m2o) return { kind: 'm2o', to: m2o.rel.one_collection as string, column: m2o.fkField }
      const m2m = findM2MRelation(seg, c, r)
      if (!m2m) return null
      return {
        kind: 'm2m',
        to: m2m.otherCollection,
        column: seg,
        junction: m2m.junction,
        fkToParent: m2m.fkToParent,
        fkToOther: m2m.fkToOther
      }
    },
    isTextColumn: async (c, f) => {
      // The person directory is served from virtual metadata (no field rows): its two name
      // columns are text by definition, when the table has them.
      if (isPersonDirectory(c))
        return PERSON_SEARCH_FIELDS.includes(f.toLowerCase()) && (await getColumnTypes(c)).has(f)
      const [meta, types] = await Promise.all([getFields(c), getColumnTypes(c)])
      return meta.some((m) => m.field === f && ['string', 'text'].includes(m.type) && types.has(f))
    },
    // Server-side reads (no caller) own their access, as with filters.
    canRead: (c) => (user ? can(user, 'read', c) : Promise.resolve(true)),
    allowedFields: (c) => (user ? getAllowedFields(user, 'read', c) : Promise.resolve(null)),
    isSystem: isSystemCollection
  }
  const judged = await judgeSearchRelations(collection, configured, rootAllowed, deps)
  if (!judged.length) return { groups: [] }
  const grouped = groupSearchRelations(judged)
  const groups = await Promise.all(
    grouped.map(async (g) => ({ ...g, types: await getColumnTypes(g.hops[g.hops.length - 1].to) }))
  )
  if (!user) return { groups }
  const gate = createFilterScopeGate(user)
  await gate.prime(searchRelationCollections(grouped))
  return { groups, gate }
}

/**
 * `w OR EXISTS(…hops… AND (field LIKE pattern OR …))` for one related-label group: an M2O
 * hop is `to.id = from.fk`, an M2M hop goes through its junction. Every hop's rows carry the
 * caller's gate (a collection the gate was never primed for matches nothing). The LIKE takes
 * the same varchar / binary-collation form as the collection's own columns.
 */
type RelationLike = (
  b: Knex.QueryBuilder,
  ref: string,
  type: string | undefined,
  pattern: string
) => void

/** The far side of hop `i` (a query FROM hop.to): its gate, then the next hops or the LIKE. */
function relationFarMatch(
  far: Knex.QueryBuilder,
  group: SearchRelationPlan['groups'][number],
  i: number,
  pattern: string,
  gate: FilterScopeGate | undefined,
  like: RelationLike
): void {
  const hop = group.hops[i]
  gate?.apply(far, hop.to)
  if (i < group.hops.length - 1) relationHop(far, hop.to, group, i + 1, pattern, gate, like)
  else
    far.where((any) => {
      for (const f of group.fields) like(any, `${hop.to}.${f}`, group.types.get(f), pattern)
    })
}

/**
 * Related records a search word reaches before the search falls back to the EXISTS form.
 * Below JSON_LIST_MIN on purpose: the ids are always bound as a plain `IN (?, …)`, never
 * an OPENJSON list. An OPENJSON list OR'd with the search's LIKEs is re-parsed for every row
 * once the list also carries a semi-join filter (`conditions` on funding years / divisions):
 * prod 2026-11-16, workflows search "SE" = 363 location ids + 75 people ids, 5.7 s per
 * statement (25 s for the list, aggregates past the 15 s timeout), 0.35 s as per-row EXISTS
 * (a primary-key seek on the related row); a PO-number search with 1,572 root ids took 12 s
 * (over 120 s without the filters) against 0.3 s for the junction EXISTS.
 */
export const RELATION_SEARCH_RESOLVE_MAX = JSON_LIST_MIN - 1
/** Related ids one search statement may bind in all (every word × path); past it the next
 *  paths take the EXISTS form, so a long search stays under SQL Server's ~2100 parameters. */
export const RELATION_SEARCH_ID_BUDGET = 600
/**
 * Keeps one search statement's bound related ids within RELATION_SEARCH_ID_BUDGET: in lookup
 * order, a resolved list whose ids × uses (a word can repeat across synonym readings) would
 * pass the budget is set to null, which compiles to the EXISTS form. Exported for tests.
 */
export function fitRelationIdBudget(
  resolved: Map<string, { column: string; ids: Array<string | number> } | null>,
  order: Array<{ key: string; uses: number }>,
  budget = RELATION_SEARCH_ID_BUDGET
): void {
  let bound = 0
  for (const { key, uses } of order) {
    const r = resolved.get(key)
    if (!r) continue
    const cost = r.ids.length * Math.max(1, uses)
    if (bound + cost > budget) resolved.set(key, null)
    else bound += cost
  }
}

/** Up-front related reads one search runs at once: each takes a connection from the request
 *  pool, and several words over several relations would otherwise take a dozen together. */
export const RELATION_SEARCH_PARALLEL = 6

/**
 * The root rows one related-label group matches for one pattern, as `column IN ids`, read
 * up front (Rob 2026-11-10: workflows searched by PO number — the per-row EXISTS made every
 * workflow search 1–3 s; the PO lookup alone takes ~0.1 s). The first hop's far side is read
 * with every gate (the same SQL the EXISTS carries), then mapped onto the root: an M2O hop is
 * `root.fk IN far`, an M2M hop reads the junction. More than RELATION_SEARCH_RESOLVE_MAX
 * matches at either step = null, and the caller keeps the EXISTS form (a seek on the related
 * row per root row — steady at any match count, where a long id list is not).
 */
export async function resolveRelationSearch(
  group: SearchRelationPlan['groups'][number],
  pattern: string,
  gate: FilterScopeGate | undefined,
  like: RelationLike,
  /** One search's far reads: single-hop groups that land on the same collection and fields
   *  (a record's contact and its creator are both people) share one read per word. */
  farCache?: Map<string, Promise<Array<string | number>>>
): Promise<{ column: string; ids: Array<string | number> } | null> {
  const hop = group.hops[0]
  const readFar = async () => {
    const farQ = db(hop.to)
      .select(db.raw('??.?? as id', [hop.to, 'id']))
      .limit(RELATION_SEARCH_RESOLVE_MAX + 1)
    relationFarMatch(farQ, group, 0, pattern, gate, like)
    return ((await farQ) as Array<{ id: string | number }>).map((r) => r.id)
  }
  const farKey =
    farCache && group.hops.length === 1
      ? `${hop.to.toLowerCase()}\u0000${group.fields.join(',').toLowerCase()}\u0000${pattern}`
      : null
  let farRead = farKey ? farCache?.get(farKey) : undefined
  if (!farRead) {
    farRead = readFar()
    if (farKey) farCache?.set(farKey, farRead)
  }
  const far = await farRead
  if (far.length > RELATION_SEARCH_RESOLVE_MAX) return null
  if (hop.kind === 'm2o') return { column: hop.column, ids: far }
  if (!far.length) return { column: 'id', ids: [] }
  const rootQ = db(hop.junction)
    .distinct(db.raw('?? as id', [hop.fkToParent]))
    .whereNotNull(hop.fkToParent)
    .limit(RELATION_SEARCH_RESOLVE_MAX + 1)
  whereInList(rootQ, hop.fkToOther, far)
  const ids = ((await rootQ) as Array<{ id: string | number }>).map((r) => r.id)
  return ids.length > RELATION_SEARCH_RESOLVE_MAX ? null : { column: 'id', ids }
}

function relationHop(
  b: Knex.QueryBuilder,
  from: string,
  group: SearchRelationPlan['groups'][number],
  i: number,
  pattern: string,
  gate: FilterScopeGate | undefined,
  like: RelationLike
): void {
  const hop = group.hops[i]
  const onFar = (far: Knex.QueryBuilder) => relationFarMatch(far, group, i, pattern, gate, like)
  if (hop.kind === 'm2o') {
    b.whereExists(function (this: QB) {
      this.select(db.raw('1'))
        .from(hop.to)
        .whereRaw('??.?? = ??.??', [hop.to, 'id', from, hop.column])
      onFar(this)
    })
  } else {
    b.whereExists(function (this: QB) {
      this.select(db.raw('1'))
        .from(hop.junction)
        .whereRaw('??.?? = ??.??', [hop.junction, hop.fkToParent, from, 'id'])
        .whereExists(function (this: QB) {
          this.select(db.raw('1'))
            .from(hop.to)
            .whereRaw('??.?? = ??.??', [hop.to, 'id', hop.junction, hop.fkToOther])
          onFar(this)
        })
    })
  }
}

function orRelationSearch(
  w: Knex.QueryBuilder,
  root: string,
  group: SearchRelationPlan['groups'][number],
  pattern: string,
  gate: FilterScopeGate | undefined,
  like: RelationLike,
  resolved?: { column: string; ids: Array<string | number> } | null
): void {
  if (resolved) {
    if (resolved.ids.length)
      w.orWhere((sub) => whereInList(sub, `${root}.${resolved.column}`, resolved.ids))
    return
  }
  w.orWhere((sub) => relationHop(sub, root, group, 0, pattern, gate, like))
}

async function probeSearchMatches(countQ: Knex.QueryBuilder, collection: string) {
  return searchProbeOutcome((await searchProbeQuery(countQ, collection)) as Array<{ id: unknown }>)
}

export async function readItems(
  user: User,
  collection: string,
  query: ItemsQuery = {},
  req?: FastifyRequest,
  workspaceId?: string
) {
  await assertServable(user, collection, 'read')

  // These five have no interdependency, but each is a separate round trip and
  // the SQL Server sits ~37ms away — run serially they were half the floor cost
  // of every list read. clearRelCache() must precede getRelsForCollection.
  clearRelCache()
  const [col, allowed, roleAllowedFields, rels, rowFilter, noTable] = await span(
    'permissions+metadata',
    () =>
      Promise.all([
        getCollection(collection),
        can(user, 'read', collection),
        getAllowedFields(user, 'read', collection),
        getRelsForCollection(collection),
        getRowFilter(user, 'read', collection),
        tableIsMissing(collection)
      ])
  )

  // Errors surface in the original order — a caller must not learn that a
  // collection exists from a Forbidden instead of a NotFound.
  if (!col) throw new CollectionNotFoundError(collection)
  if (!allowed) throw new ForbiddenError()
  if (noTable) throw new CollectionTableMissingError(collection)

  // A partner caller reads through the workspace's field view only: filters, sorts and fields
  // inside it (no search, aggregate, relational path, request-borne condition or footer sum),
  // the role's field list cut to its readable fields, and no `fields` = those fields, never `*`.
  const partner = await partnerSideOf(user, req)
  let allowedFields = roleAllowedFields
  let partnerView: PartnerCollectionView | null = null
  if (partner) {
    const { view } = await partnerViewOn(partner, collection)
    partnerView = view
    const rq = req?.query as Record<string, unknown> | undefined
    if (rq?.conditions != null || rq?.agg != null) throw new PartnerRefusal('INVALID')
    await assertPartnerQuery(view, query as Parameters<typeof assertPartnerQuery>[1])
    if (!query.fields?.length) query = { ...query, fields: partnerReadableFields(view) }
    allowedFields = partnerAllowedFields(view, roleAllowedFields)
  }

  // Read hooks run before anything is compiled, with the parsed query (the same for the REST
  // route, batch-read, GraphQL and widget reads). A before-read hook may refuse (throw with a
  // statusCode) or NARROW the search to fewer text fields; core reads back only that, and never
  // lets a hook widen it (services/search-fields.ts narrowedSearchFields). The hook gets a deep
  // copy: a change it makes to filter / fields / sort never reaches the read.
  let hookNarrowed = false
  {
    let hookQuery: ItemsQuery
    try {
      hookQuery = structuredClone(query)
    } catch {
      // Not cloneable (a function or a class instance in it): a JSON copy, which shares nothing
      // with the running query. A query neither can copy is refused: a read hook that judges
      // the query (an extension keeping sorts off masked fields) must never see an empty one.
      try {
        hookQuery = JSON.parse(JSON.stringify(query)) as ItemsQuery
      } catch {
        throw Object.assign(new Error('This read could not be checked, so it was refused.'), {
          statusCode: 400,
          code: 'QUERY_NOT_CHECKABLE'
        })
      }
    }
    await span('hooks:before-read', () =>
      hooks.trigger('before', {
        collection,
        action: 'read',
        user,
        database: db,
        req,
        query: hookQuery
      })
    )
    const narrowed = narrowedSearchFields(query.search_fields, hookQuery.search_fields)
    if (narrowed !== query.search_fields) {
      query = { ...query, search_fields: narrowed }
      hookNarrowed = true
      markHookNarrowed(req)
    }
  }

  const conditions = parseConditionsParam(
    (req?.query as Record<string, string> | undefined)?.conditions
  )

  const { fields = ['*'], filter = {}, limit = 25, offset = 0, page, search } = query
  // #2444 — a relation cell's `id _in` lookup: the id list is applied after the cache is asked
  // (below), every other gate exactly as for any list read.
  const labelIds = labelLookupIds(query, {
    conditions,
    agg: (req?.query as Record<string, string> | undefined)?.agg
  })
  // Before the cursor plan: a keyset over a credential is an oracle too.
  assertNoSensitivePaths(collection, filter, query.sort ?? [], conditions)
  await assertReadableSystemPaths(
    user,
    collection,
    filter,
    query.sort ?? [],
    conditions,
    allowedFields
  )
  // A cursor walk sorts by the caller's columns and then by id; everything
  // below reads `sort`, so it is settled here.
  // `after=start` on a sort a cursor cannot walk (a computed or linked field) answers page 1 by
  // number, with the same id tie-break and no next_cursor, so the list pages on by number. A
  // refusal here cost every filter change a 400 and a second read (prod 2026-11-10: 21 × 400
  // on workflows sorted by po_open_unbilled_amount). A real cursor on such a sort still refuses.
  let keyset: KeysetPlan | null = null
  let cursorOff = false
  if (query.after !== undefined) {
    try {
      keyset = await planKeyset(collection, query.sort ?? [], String(query.after), allowedFields)
    } catch (err) {
      const start = String(query.after) === '' || String(query.after) === CURSOR_START
      if (!start || (err as { code?: string }).code !== 'CURSOR_SORT_UNSUPPORTED') throw err
      cursorOff = true
    }
  }
  const sort = keyset
    ? keyset.sorts.map((k) => `${k.desc ? '-' : ''}${k.column}`)
    : cursorOff
      ? withIdTieBreakSort(query.sort ?? [])
      : (query.sort ?? [])
  // Traffic Map (#1135): the request's first list read leaves its filter / sort inputs by
  // reference; the shape (paths + operators, never values) is derived after the response.
  noteReadShape(collection, filter, sort, conditions, fields)

  // Split dotted fields (e.g. 'category.name') into direct FK columns + expansion map
  await assertFieldPathsExist(collection, fields, (c) =>
    c === collection
      ? Promise.resolve(allowedFields)
      : user
        ? getAllowedFields(user, 'read', c)
        : Promise.resolve(null)
  )
  const { direct: directFields0, nested: nestedFieldMap } = await withoutUnbuiltAliases(
    collection,
    parseFieldExpansion(fields)
  )

  // `$state` is a projection over the pipeline tables, not a column: take it out
  // before the column machinery (narrowing, alias strip, SELECT) ever sees it.
  // Split here rather than after field narrowing so a role with an explicit
  // policy field list — which can never name a virtual field — still gets it.
  const stateSplit = splitStateField(directFields0)
  // `$workflow_instance` — same kind of projection: the record's instance.
  const instanceSplit = splitInstanceField(stateSplit.fields, nestedFieldMap)
  const directFields = instanceSplit.fields
  delete nestedFieldMap[STATE_FIELD]
  if ((stateSplit.wantsState || instanceSplit.instance) && directFields.length === 0)
    directFields.push('id')
  // The instance read is keyed by the record id — carry it in an explicit
  // projection that left it out (`fields=name,$workflow_instance`).
  if (instanceSplit.instance && directFields[0] !== '*' && !directFields.includes('id'))
    directFields.push('id')

  // A negative or fractional page/offset reads from the start, never a driver
  // error ("A non-negative integer must be provided to offset" was a 500).
  const effectiveOffset = keyset
    ? 0
    : page && Number.isFinite(page)
      ? (Math.max(1, Math.floor(page)) - 1) * limit
      : Number.isFinite(offset)
        ? Math.max(0, Math.floor(offset))
        : 0
  let selectFields =
    allowedFields === null
      ? directFields[0] === '*'
        ? ['*']
        : directFields
      : directFields.filter((f) => f === '*' || allowedFields.includes(f))

  // Strip sensitive columns from system tables not backed by nivaro_fields
  selectFields = await systemProjection(collection, selectFields, allowedFields)

  // `$state` is keyed by the record id, so an explicit projection that asks for
  // it must carry one — `fields=name,$state` would otherwise match nothing.
  if (stateSplit.wantsState && selectFields[0] !== '*' && !selectFields.includes('id')) {
    selectFields = ['id', ...selectFields]
  }

  // To-many aliases named with a dotted path (`lines.amount`) are read after
  // the page, as the caller. Planned here, before the alias names are stripped.
  const plannedToMany = await planToMany(collection, rels, nestedFieldMap)
  for (const plan of plannedToMany) {
    delete nestedFieldMap[plan.alias]
    selectFields = selectFields.filter((f) => f !== plan.alias)
  }
  // A relation outside the caller's field list for this collection reads nothing.
  const toMany = plannedToMany.filter((p) => aliasReadable(p.alias, allowedFields))
  if (plannedToMany.length > 0) {
    if (selectFields.length === 0) selectFields = ['id']
    else if (selectFields[0] !== '*' && !selectFields.includes('id'))
      selectFields = ['id', ...selectFields]
  }

  // Strip alias field names (O2M AND M2M) — they have no physical column
  // (e.g. 'report_widgets' on report_definitions, or an M2M alias a client
  // names with a dotted path). Selecting them causes MSSQL "Invalid column
  // name" errors; readOne strips both kinds too.
  if (selectFields[0] !== '*') {
    const o2mVirtual = new Set(
      rels
        .filter((r) => r.one_collection === collection && r.one_field != null)
        .map((r) => r.one_field as string)
    )
    // 'id' is the PK, never an O2M alias — a corrupted relation row with
    // one_field='id' must not strip it from every select on the collection
    o2mVirtual.delete('id')
    if (o2mVirtual.size > 0) {
      selectFields = selectFields.filter((f) => !o2mVirtual.has(f))
      for (const k of Object.keys(nestedFieldMap)) if (o2mVirtual.has(k)) delete nestedFieldMap[k]
    }
    if (selectFields.length === 0) selectFields = ['id']
  }

  // Virtual computed fields named in the projection: out of the SELECT, their
  // inputs in, computed after the read.
  const virtualSplit = await splitVirtualFields(collection, selectFields as string[])
  selectFields = virtualSplit.select
  if (selectFields.length === 0) selectFields = ['id']
  selectFields = await finalProjection(collection, selectFields as string[], allowedFields)
  await assertKnownFields(collection, selectFields as string[])

  // The cursor of the next page is made from the last row's sort values.
  const keysetAdded: string[] = []
  if (keyset && selectFields[0] !== '*') {
    const have = new Set((selectFields as string[]).map((f) => f.toLowerCase()))
    for (const k of keyset.sorts) {
      if (have.has(k.column.toLowerCase())) continue
      keysetAdded.push(k.column)
      selectFields = [...(selectFields as string[]), k.column]
    }
  }

  const fittedFilter = await compileFilterGates(collection, filter, sort, conditions, rels)
  // Every relation sub-filter is judged as the caller (H12): primed before the sync compile.
  const subGate =
    Object.keys(fittedFilter).length && !labelIds
      ? await filterScopeGateFor(user, fittedFilter, collection, rels)
      : undefined
  // A page without a sort of its own is ordered by the primary key (M16): `(SELECT NULL)`
  // let SQL Server hand back a different order per page, so paging repeated and lost rows.
  const pkOrder = sort.length === 0 && (await getActualColumns(collection)).has('id')

  // limit=-1 is Directus convention for "all records". Passing -1 to Knex MSSQL
  // generates SELECT TOP(-1) which is invalid SQL — treat as 1000-row cap instead.
  const effectiveLimit = limit > 0 ? Math.min(limit, LIST_READ_MAX) : LIST_READ_MAX
  // Asked for more than one read returns: the answer says so (`limit_capped`,
  // `applied_limit`), so a client pages on with offset instead of stopping at
  // a "short" first page (Exports cut every file at 1,000 rows).
  const limitCapped = !(limit > 0 && limit <= LIST_READ_MAX)
  // #474 — list reads route to the read replica when DB_READ_HOST is set
  // (dbRead aliases db otherwise, so this is a no-op on single-DB deploys).
  // Writes and read-back-after-write stay on the primary.
  const q = dbRead(collection)
    .select(selectFields as string[])
    .limit(effectiveLimit)
    .offset(effectiveOffset)
  if (keyset) {
    keyset.dateTypes.forEach((t, i) => {
      if (t)
        q.select(
          db.raw(`CONVERT(varchar(40), ??.??, 126) as ??`, [
            collection,
            keyset.sorts[i].column,
            KEYSET_COL(i)
          ])
        )
    })
  }

  if (Object.keys(fittedFilter).length && !labelIds)
    applyFilters(q, fittedFilter, collection, rels, subGate)

  // `search_rank` (services/list-search-rank.ts) orders by match quality FIRST, so the caller's
  // sort waits until the searched columns are known (the search block below).
  const rankSearch = !!(query.search_rank && search && !keyset)
  const applyListOrder = async () => {
    if (sort.length) {
      await applySorts(q, sort, collection, user)
    } else if (!(collection === 'nivaro_users' && search && orderByPeopleRelevance(q, search))) {
      // A people search with no sort of its own ranks by name (services/people-search-rank.ts);
      // anything else by the primary key, so pages never overlap (M16). MSSQL requires an
      // ORDER BY with OFFSET: a table without an `id` column keeps `(SELECT NULL)`.
      if (pkOrder) q.orderBy(`${collection}.id`, 'asc')
      else q.orderByRaw('(SELECT NULL)')
    }
  }
  if (!rankSearch) await applyListOrder()

  const countQ = dbRead(collection).count('* as count')
  // Help-video recordings, renders and posters never read as file rows.
  if (isFilesCollection(collection)) {
    await helpVideoFileColumnsReady()
    whereNotHelpVideoFile(q, `${collection}.id`)
    whereNotHelpVideoFile(countQ, `${collection}.id`)
  }
  if (Object.keys(fittedFilter).length && !labelIds)
    applyFilters(countQ, fittedFilter, collection, rels, subGate)

  // Row-level workspace isolation (no-op when no workspaceId passed or no column)
  await applyWorkspaceScope(q, collection, workspaceId)
  await applyWorkspaceScope(countQ, collection, workspaceId)

  // Row-level security — policy row_filter conditions (no-op when policy has none)
  if (rowFilter) {
    timeAccessSync(() => {
      applyRowFilter(q, rowFilter, user)
      applyRowFilter(countQ, rowFilter, user)
    })
  }
  // The partner wall — on the page AND its count (nothing for an internal caller).
  await wallOnSide(q, collection, partner, 'read')
  await wallOnSide(countQ, collection, partner, 'read')
  // Per-user dimensional scoping (restrict-mode user scopes)
  await applyUserScopes(q, collection, user)
  await applyUserScopes(countQ, collection, user)

  if (conditions?.length) {
    // Relational condition hops are judged as the caller too (H12).
    const condGate = user ? createFilterScopeGate(user) : undefined
    await applyConditions(q, conditions, collection, user?.id, condGate)
    await applyConditions(countQ, conditions, collection, user?.id, condGate)
  }
  // Rows after the cursor — the page only; the count is of the whole set.
  if (keyset) applyKeyset(q, collection, keyset)

  if (search) {
    const [fieldMeta, columnTypes, collectionMeta] = await Promise.all([
      getFields(collection),
      getColumnTypes(collection),
      getCollection(collection) as Promise<{ browser_config?: unknown } | null>
    ])
    const actualColSet = new Set(columnTypes.keys())
    // browser_config.search_fields narrows the columns (services/search-fields.ts).
    // Never a column outside the caller's field list: a match is a read, so
    // searching a hidden field would answer what it holds (and `search_fields`
    // could aim at one). null / '*' = every field.
    const readable = (c: string) =>
      !allowedFields || allowedFields.includes('*') || allowedFields.includes(c)
    // A request may narrow further (`search_fields`, e.g. a catalog picker searching
    // only what its rows show); like the collection's list, it never widens.
    let searchCols = narrowSearchColumns(
      narrowSearchColumns(
        fieldMeta
          .filter(
            (f) =>
              ['string', 'text'].includes(f.type) && actualColSet.has(f.field) && readable(f.field)
          )
          .map((f) => f.field),
        parseSearchFields(collectionMeta?.browser_config)
      ),
      query.search_fields?.length ? query.search_fields.filter(readable) : null,
      // A list a read HOOK narrowed never falls back to every column (it narrows or matches
      // nothing). A request's own list keeps the documented fallback (none matching = as without).
      { strict: hookNarrowed }
    )
    const hadTextFields = fieldMeta.some(
      (f) => ['string', 'text'].includes(f.type) && actualColSet.has(f.field)
    )

    // A collection with NO registered field metadata (nivaro_users is served
    // from virtual meta, so it has none) produced an empty searchable list and
    // the clause was skipped entirely — every row came back as though it had
    // matched, which reads as "search does nothing". Fall back to the table's
    // own text columns so an unregistered collection is still searchable.
    if (searchCols.length === 0 && !hadTextFields) {
      const textCols = (await db
        .raw(
          dialectOf() === 'mssql'
            ? `SELECT COLUMN_NAME AS "COLUMN_NAME" FROM information_schema.columns
             WHERE table_name = ?
               AND DATA_TYPE IN ('char','nchar','varchar','nvarchar','text','ntext')`
            : `SELECT COLUMN_NAME AS "COLUMN_NAME" FROM information_schema.columns
             WHERE table_name = ? AND DATA_TYPE IN ${sqlInList(textDataTypes())}${catalogScope(db)}`,
          [collection]
        )
        .then((res) => rawRows<{ COLUMN_NAME: string }>(res).map((r) => r.COLUMN_NAME))) as string[]
      searchCols = fallbackSearchColumns(collection, textCols)
      // Never a column outside the caller's field list (a match is a read).
      searchCols = searchCols.filter(readable)
      // A hook-narrowed list narrows the fallback too.
      const asked = query.search_fields
      if (hookNarrowed && asked?.length) searchCols = searchCols.filter((c) => asked.includes(c))
    }
    // Nothing the caller may read to search in: nothing matches (no clause would
    // answer every row as a match).
    if (searchCols.length === 0) {
      q.whereRaw('1 = 0')
      countQ.whereRaw('1 = 0')
    }

    if (searchCols.length) {
      // Tokenized: EVERY word must match at least one column. A single
      // per-column LIKE of the whole phrase made "Robert Lee" match nothing —
      // first_name has Robert, last_name has Lee, no one column has both —
      // which read as "search doesn't work" on any picker whose display label
      // concatenates columns.
      //
      // Search synonyms (#1581): each word also matches the other words of its
      // synonym groups, and a multi-word term ("purchase order") adds a second
      // reading where it is one slot ("purchase order" | "po"). Only the LIKE
      // patterns widen — the columns and every access rule stay as they are.
      // No synonyms = one reading of one-word slots, the search as before.
      // LIKE special characters are escaped (lib/filter-like.ts). A varchar
      // column is matched with a varchar pattern when the text allows it, so
      // the column is not converted to nvarchar row by row.
      const mssql = isMssql()
      // Related labels (`browser_config.search_relations`, services/search-relations.ts): each
      // word may also match a related record's text field — a project by its region's name.
      // Judged as the caller hop by hop; off when the request narrows its own search_fields.
      const relPlan: SearchRelationPlan = query.search_fields?.length
        ? { groups: [] }
        : await searchRelationPlan(
            user,
            collection,
            collectionMeta?.browser_config,
            allowedFields,
            rels
          ).catch(() => ({ groups: [] }))
      const expanded = await searchVariants(search, collection).catch(() => [])
      const variants = fitExpansion(
        expanded.length ? expanded : [[[search]]],
        searchCols.length + relPlan.groups.reduce((n, g) => n + g.fields.length, 0),
        SEARCH_PATTERN_BUDGET
      )
      const likeOn = (
        w: Knex.QueryBuilder,
        ref: string,
        type: string | undefined,
        pattern: string
      ) => {
        const narrow = mssql && varcharSafePattern(pattern)
        if (narrow && NON_UNICODE_TYPES.has(type ?? ''))
          w.orWhereRaw('?? LIKE CAST(? AS varchar(4000))', [ref, pattern])
        // An nvarchar column scans ~3x faster upper-cased in a binary collation,
        // and for a printable-ASCII pattern finds the same rows (services/search-like.ts).
        else if (narrow && textKindOf(type) === 'unicode')
          w.orWhereRaw(`UPPER(??) COLLATE ${BINARY_COLLATION} LIKE ?`, [ref, pattern.toUpperCase()])
        else whereLikeCi(w, db.raw('??', [ref]), pattern, { or: true })
      }
      // Related-label matches are read up front per group × pattern (resolveRelationSearch):
      // `id IN (?, …)` instead of a per-row EXISTS. A failed or too-wide read keeps the EXISTS,
      // and so does every path past the statement's id budget (fitRelationIdBudget).
      const relResolved = new Map<string, Awaited<ReturnType<typeof resolveRelationSearch>>>()
      if (relPlan.groups.length) {
        const patterns = new Set<string>()
        const uses = new Map<string, number>()
        for (const v of variants)
          for (const slot of v)
            for (const alt of slot) {
              const p = `%${likeEscape(alt)}%`
              patterns.add(p)
              uses.set(p, (uses.get(p) ?? 0) + 1)
            }
        const farCache = new Map<string, Promise<Array<string | number>>>()
        const lookups = relPlan.groups.flatMap((g, gi) => [...patterns].map((p) => ({ g, gi, p })))
        for (let i = 0; i < lookups.length; i += RELATION_SEARCH_PARALLEL) {
          await Promise.all(
            lookups.slice(i, i + RELATION_SEARCH_PARALLEL).map(async ({ g, gi, p }) => {
              relResolved.set(
                `${gi}\u0000${p}`,
                await resolveRelationSearch(g, p, relPlan.gate, likeOn, farCache).catch(() => null)
              )
            })
          )
        }
        fitRelationIdBudget(
          relResolved,
          lookups.map(({ gi, p }) => ({ key: `${gi}\u0000${p}`, uses: uses.get(p) ?? 1 }))
        )
      }
      const slotWhere = (w: Knex.QueryBuilder, slot: string[]) => {
        for (const alt of slot) {
          const pattern = `%${likeEscape(alt)}%`
          for (const f of searchCols) likeOn(w, f, columnTypes.get(f), pattern)
          relPlan.groups.forEach((g, gi) => {
            orRelationSearch(
              w,
              collection,
              g,
              pattern,
              relPlan.gate,
              likeOn,
              relResolved.get(`${gi}\u0000${pattern}`)
            )
          })
        }
      }
      const applySearch = (qb: QB) => {
        qb.where((any) => {
          for (const v of variants) {
            any.orWhere((all) => {
              for (const slot of v) all.andWhere((inner) => slotWhere(inner, slot))
            })
          }
        })
      }
      applySearch(q)
      applySearch(countQ)
      // Ranked: only the readable columns the search itself reads, so the order
      // never answers anything the match did not already.
      if (rankSearch) {
        const order = searchRankOrder(search, rankColumns(searchCols, query.search_fields), {
          table: collection,
          mssql
        })
        if (order) q.orderByRaw(order.sql, order.bindings)
      }
    }
  }
  if (rankSearch) await applyListOrder()

  // Picker exclusions — when ?picker=1, hide excluded records from results
  if ((req?.query as Record<string, string>)?.picker === '1') {
    const excludeSub = db('nivaro_picker_exclusions').where({ collection }).select('item_id')
    // item_id is text: Postgres compares a uuid / int id with it only as text.
    const idCol = dialectOf() === 'pg' ? db.raw(`CAST(?? AS TEXT)`, ['id']) : 'id'
    q.whereNotIn(idCol as string, excludeSub)
    countQ.whereNotIn(idCol as string, excludeSub)
    if (collection === 'nivaro_users') {
      applyPeoplePickerFilter(q)
      applyPeoplePickerFilter(countQ)
    }
  }

  // Optional footer aggregates (?agg=field1,field2): SUMs computed on a clone
  // of the fully-gated count query — identical filters/RLS/scopes/search, so
  // the totals always describe exactly the rows the listing matches. Columns
  // are validated against the table's real numeric columns; invalid names are
  // dropped rather than failing the read.
  let sumQ: Promise<unknown[]> | null = null
  let sumFields: string[] = []
  const aggRaw = (req?.query as Record<string, string> | undefined)?.agg
  if (aggRaw) {
    const wanted = String(aggRaw)
      .split(',')
      .map((f) => f.trim())
      .filter((f) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(f))
      .slice(0, 12)
    if (wanted.length) {
      const numericCols = new Set(
        rawRows<{ c: string }>(
          await db.raw(
            dialectOf() === 'mssql'
              ? `SELECT COLUMN_NAME AS c FROM information_schema.columns
             WHERE table_name = ? AND DATA_TYPE IN ('int','bigint','smallint','tinyint','decimal','numeric','float','real','money')`
              : `SELECT COLUMN_NAME AS c FROM information_schema.columns
             WHERE table_name = ? AND DATA_TYPE IN ${sqlInList(numericDataTypes())}${catalogScope(db)}`,
            [collection]
          )
        ).map((r) => r.c.toLowerCase())
      )
      // Readable fields only: a footer sum over a hidden field would show it in aggregate.
      sumFields = wanted.filter(
        (f) =>
          numericCols.has(f.toLowerCase()) &&
          (allowedFields === null || allowedFields.includes('*') || allowedFields.includes(f))
      )
      if (sumFields.length) {
        const sq = countQ.clone().clearSelect()
        for (const f of sumFields) sq.sum(`${f} as ${f}`)
        sumQ = sq as unknown as Promise<unknown[]>
      }
    }
  }

  // Aggregates instead of rows: the count query already carries every gate
  // of this read, so the figures describe exactly the rows a list would hold.
  if (query.aggregate) {
    const spec = query.aggregate
    // A total over a search the database gave up on answers like the list does (503 "took too
    // long"), never a bare 500 — the list's totals row asks with the same search (prod 2026-11-16).
    const agg = await span('aggregate', async () =>
      runAggregate(countQ, collection, spec, {
        allowedFields,
        encrypted: await getEncryptedFields(collection),
        sensitive: sensitiveColumns(collection)
      })
    ).catch((err) => {
      if (isStatementTimeout(err)) throw new ListTimeoutError(Boolean(query.search))
      throw err
    })
    return {
      data: agg.data,
      total: agg.data.length,
      limit: agg.limit,
      offset: agg.offset,
      ...(agg.truncated ? { truncated: true } : {})
    } as never
  }

  const skipCount = query.count === false
  let rawData: unknown[]
  let total: number | null
  let totalApprox = false
  let totalTimedOut = false
  let sumRows: unknown[] | null
  if (labelIds) {
    // #2444 — countQ carries every gate of this read and no id list: with the projection it
    // names exactly which rows any id can come back as, so it keys the row cache. A gate that
    // reads another table (sub-select on memberships, scopes, owners…) is never cached.
    const sigSql = countQ.toSQL()
    const cacheable = gateIsSelfContained(sigSql.sql)
    const signature = statementHash(
      `${sigSql.sql}|${JSON.stringify(selectFields)}`,
      sigSql.bindings ?? []
    )
    const epoch = readEpoch(collection)
    const cached = cacheable
      ? getCachedRows(collection, signature, labelIds)
      : { hits: new Map<string, Record<string, unknown> | null>(), missing: labelIds }
    const fetched = cached.missing.length
      ? ((await span('query', () =>
          q.clone().whereIn(`${collection}.id`, cached.missing)
        )) as Record<string, unknown>[])
      : []
    if (cacheable) putCachedRows(collection, signature, cached.missing, fetched, epoch)
    const byId = new Map(fetched.map((r) => [String(r.id).toLowerCase(), r]))
    rawData = labelIds
      .map((id) =>
        cached.hits.has(id) ? cached.hits.get(id) : (byId.get(id.toLowerCase()) ?? null)
      )
      .filter((r): r is Record<string, unknown> => r != null)
    total = skipCount ? null : rawData.length
    sumRows = null
  } else {
    // #2443 — `count=approx`: a total up to a few seconds old may stand in for the COUNT(*).
    // A gate that reads another table counts on every first page; only that caller's own
    // cursor pages reuse it (listTotalPlan in read-caches.ts).
    const countSql = query.count === 'approx' && !skipCount ? countQ.toSQL() : null
    const plan = countSql ? listTotalPlan(countSql, user?.id, keyset?.values != null) : null
    const epoch = plan?.store ? readEpoch(collection) : ''
    const cachedTotal = plan?.reuse ? getCachedTotal(collection, plan.statement) : null
    // A searched list's page and its COUNT(*) are two scans of the same rows (a
    // contains-LIKE seeks nothing): ask once for the matching ids instead. Up to
    // SEARCH_PROBE_CAP of them the count IS that number and the page reads only
    // those rows by key; past it, page and count run as before.
    let probe: SearchProbe | null = null
    if (search && !skipCount && cachedTotal == null) {
      try {
        probe = await span('search-probe', () => probeSearchMatches(countQ, collection))
      } catch (err) {
        if (isStatementTimeout(err)) throw new ListTimeoutError(true)
        probe = null // anything else: the two-statement path below
      }
      if (probe && plan?.store) putCachedTotal(collection, plan.statement, probe.n, epoch)
    }
    const countPromise: Promise<number | null> = skipCount
      ? Promise.resolve(null)
      : cachedTotal != null
        ? Promise.resolve(cachedTotal)
        : probe
          ? Promise.resolve(probe.n)
          : (async () => {
              // An unfiltered list of a big table: the row count SQL Server keeps per partition.
              const estimate =
                plan?.selfContained && countSql && isUngatedCount(collection, countSql)
                  ? await partitionRowCount(collection)
                  : null
              if (estimate != null && plan) {
                totalApprox = true
                putCachedTotal(collection, plan.statement, estimate, epoch)
                return estimate
              }
              let counted: Array<{ count: string | number }>
              try {
                counted = (await countQ) as Array<{ count: string | number }>
              } catch (err) {
                // A count that outlived the statement timeout costs the total, not the page.
                if (!isStatementTimeout(err)) throw err
                totalTimedOut = true
                return null
              }
              const n = Number(counted[0]?.count)
              if (plan?.store) putCachedTotal(collection, plan.statement, n, epoch)
              return n
            })()
    if (cachedTotal != null) totalApprox = true
    const matched = probe?.ids
    // A long `_in` id list on an fk, ordered by id: the page runs without the row goal, or a
    // cached plan may scan the whole table in id order (services/list-row-goal.ts).
    const noRowGoal =
      dropsRowGoal({ sort, pkOrder, filter: fittedFilter, search, keyset: !!keyset }) && isMssql()
        ? (() => {
            const compiled = q.toSQL()
            return withoutRowGoal(compiled.sql, compiled.bindings)
          })()
        : null
    const pageQ: Promise<unknown> | QB = matched
      ? matched.length
        ? (async () => {
            try {
              return await searchProbePage(q.clone(), `${collection}.id`, matched)
            } catch (err) {
              // The key list cannot be read (OPENJSON needs compatibility level 130):
              // the page as it always ran — same rows, one more scan.
              if (isStatementTimeout(err)) throw err
              return await q
            }
          })()
        : Promise.resolve([])
      : noRowGoal
        ? dbRead.raw(noRowGoal.sql, noRowGoal.bindings as Knex.RawBinding[]).then(rawRows)
        : q
    let settled: [unknown, number | null, unknown]
    try {
      settled = await span('query+count', () =>
        Promise.all([pageQ, countPromise, sumQ ?? Promise.resolve(null)])
      )
    } catch (err) {
      // A list read the database gave up on used to come back as a 500 with the
      // driver's text, which a list showed as "0 items". It is a clear 503 instead.
      if (isStatementTimeout(err)) throw new ListTimeoutError(Boolean(search))
      throw err
    }
    const [rows, n, sums] = settled
    rawData = rows as unknown[]
    total = n
    sumRows = sums as unknown[] | null
  }

  let nextCursor: string | null = null
  if (keyset) {
    const rows = rawData as Record<string, unknown>[]
    const last = rows.length >= effectiveLimit ? rows[rows.length - 1] : null
    if (last) {
      nextCursor = encodeCursor(
        collection,
        keyset.sorts,
        keyset.sorts.map((k, i) =>
          keyset.dateTypes[i] ? (last[KEYSET_COL(i)] ?? null) : last[k.column]
        ),
        keysetSecret()
      )
    }
    for (const r of rows) {
      for (let i = 0; i < keyset.sorts.length; i++) delete r[KEYSET_COL(i)]
      for (const c of keysetAdded) delete r[c]
    }
  }
  const aggregates: Record<string, number> | undefined = sumRows
    ? Object.fromEntries(
        sumFields.map((f) => [f, Number((sumRows as Array<Record<string, unknown>>)[0]?.[f] ?? 0)])
      )
    : undefined

  // Decrypt configured encrypted fields before computed fields run
  let data = await span('decrypt', () =>
    Promise.all(
      (rawData as Record<string, unknown>[]).map((row) => decryptItemFields(collection, row))
    )
  )

  // Tree permissions on list reads — batched (one rules query + one ancestry
  // pass per page). Denied rows are dropped; `total` still reflects the
  // pre-filter count, which only differs when deny rules apply.
  data = await span('tree-permissions', () => filterRowsByTreePermissions(user, collection, data))

  // Inherited field values (tree collections) — before computed fields so
  // formulas see effective values. Adds `_inherited` sidecar per row.
  // Never for a partner: ancestors are read without the wall and `_inherited` names their ids.
  if (!partner)
    await span('inherited-fields', () => applyInheritedFields(collection, data, allowedFields))

  // Apply read-time computed fields (scoped to the explicit field selection when present)
  await span(
    'computed-fields',
    () =>
      applyReadComputedFields(
        collection,
        data,
        computedFieldsFor(virtualSplit.requested, allowedFields)
      ),
    `${data.length} rows`
  )
  dropExtras(data, virtualSplit.extras)

  // `$state` — one instance ⨝ states read for the whole page, opt-in only.
  if (stateSplit.wantsState && data.length > 0) {
    await span('record-state', () => attachRecordState(collection, data), `${data.length} rows`)
  }
  if (instanceSplit.instance && data.length > 0) {
    const opts = instanceSplit.instance
    await span(
      'record-instance',
      () => attachRecordInstance(collection, data, user, opts),
      `${data.length} rows`
    )
  }

  // A partner never sees a link to a row behind the wall.
  if (partner) await nullPartnerHiddenLinks(partner, collection, data, rels)

  // Expand M2O relations for dotted fields (e.g. 'category.name', 'category.*')
  if (Object.keys(nestedFieldMap).length > 0 && data.length > 0) {
    await span('expand-relations', () =>
      expandRelations(user, data, collection, nestedFieldMap, 0, workspaceId, true, partner)
    )
  }

  // Related rows for the to-many aliases the projection named.
  let truncatedRelations: string[] = []
  if (toMany.length > 0 && data.length > 0) {
    truncatedRelations = await span(
      'expand-to-many',
      () =>
        expandToMany(
          user,
          data as Record<string, unknown>[],
          toMany,
          workspaceId,
          toManyDepth.getStore() ?? 0
        ),
      toMany.map((t) => t.alias).join(',')
    )
  }

  const result = {
    data,
    total,
    limit,
    offset: effectiveOffset,
    ...(aggregates ? { aggregates } : {}),
    // #2443 — the total came from the list-total cache or the partition row count.
    ...(totalApprox ? { total_approx: true } : {}),
    // The count ran out of time: `total` is null, the page is complete.
    ...(totalTimedOut ? { total_timed_out: true } : {}),
    ...(limitCapped ? { limit_capped: true, applied_limit: effectiveLimit } : {}),
    ...(keyset ? { next_cursor: nextCursor } : {}),
    // Aliases whose lists were cut at the per-record limit.
    ...(truncatedRelations.length ? { truncated_relations: truncatedRelations } : {})
  }

  await span('hooks:after-read', () =>
    hooks.trigger('after', { collection, action: 'read', user, result, database: db, req, query })
  )
  // A partner's rows end as the view's readable fields, whatever a hook added.
  if (partnerView) cutToPartnerView(partnerView, result.data as unknown[])
  // The masked-keys mark never reaches a list answer (services/masked-keys.ts).
  stripMaskedMark(result.data)

  // Traffic Map data egress (#1179): rows this request handed back.
  if (req) {
    const r = req as unknown as { __nvrRows?: number }
    r.__nvrRows = (r.__nvrRows ?? 0) + data.length
  }

  return result
}

/**
 * Recursively walk a filter object and pre-load relations for all referenced
 * related collections into the relCache, so applyFilters (which is sync) can
 * look them up without awaiting.
 */
async function primeRelCacheForFilter(
  filter: Record<string, unknown>,
  collection: string,
  rels: CMSRelation[]
): Promise<void> {
  for (const [key, value] of Object.entries(filter)) {
    if ((key === '_and' || key === '_or') && Array.isArray(value)) {
      for (const clause of value as Record<string, unknown>[]) {
        await primeRelCacheForFilter(clause, collection, rels)
      }
      continue
    }

    if (typeof value !== 'object' || value === null) continue

    // M2O
    const m2oMatch = findM2ORelation(key, collection, rels)
    if (m2oMatch) {
      const relCol = m2oMatch.rel.one_collection as string
      if (!relCache.has(relCol)) {
        const relRels = await getRelations(relCol)
        relCache.set(relCol, relRels)
        await primeRelCacheForFilter(value as Record<string, unknown>, relCol, relRels)
      } else {
        const relRels = relCache.get(relCol) as CMSRelation[]
        await primeRelCacheForFilter(value as Record<string, unknown>, relCol, relRels)
      }
      continue
    }

    // O2M
    const o2mMatch = findO2MRelation(key, collection, rels)
    if (o2mMatch) {
      const manyCol = o2mMatch.many_collection
      if (!relCache.has(manyCol)) {
        const manyRels = await getRelations(manyCol)
        relCache.set(manyCol, manyRels)
      }
      const manyRels = relCache.get(manyCol) as CMSRelation[]
      // Recurse into _some/_none wrapper, or implicit-some (value IS the inner filter)
      const inner =
        (value as Record<string, unknown>)['_some'] ??
        (value as Record<string, unknown>)['_none'] ??
        value
      if (inner && typeof inner === 'object') {
        await primeRelCacheForFilter(inner as Record<string, unknown>, manyCol, manyRels)
      }
      continue
    }

    // M2M
    const m2mMatch = findM2MRelation(key, collection, rels)
    if (m2mMatch) {
      const otherCol = m2mMatch.otherCollection
      if (!relCache.has(otherCol)) {
        const otherRels = await getRelations(otherCol)
        relCache.set(otherCol, otherRels)
        const inner =
          (value as Record<string, unknown>)['_some'] ?? (value as Record<string, unknown>)['_none']
        if (inner && typeof inner === 'object') {
          await primeRelCacheForFilter(inner as Record<string, unknown>, otherCol, otherRels)
        }
      }
      // `_link` filters the junction row itself — its relations get primed too.
      const wrapped = ((value as Record<string, unknown>)['_some'] ??
        (value as Record<string, unknown>)['_none']) as Record<string, unknown> | undefined
      const link = wrapped?.['_link']
      if (link && typeof link === 'object') {
        if (!relCache.has(m2mMatch.junction))
          relCache.set(m2mMatch.junction, await getRelations(m2mMatch.junction))
        await primeRelCacheForFilter(
          link as Record<string, unknown>,
          m2mMatch.junction,
          relCache.get(m2mMatch.junction) as CMSRelation[]
        )
      }
    }
  }
}

/** Column names are interpolated into a query, so they must be identifiers. */
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Turn a URL segment into a primary key when a collection is configured to be
 * addressed by something people recognise ("REQ-1234" instead of 98765).
 *
 * Returns the id, or null when the collection has no alias configured / the
 * segment does not resolve — callers keep their existing not-found behaviour.
 *
 * Two things this must not do:
 *  - Hand a non-numeric segment to an int primary key. MSSQL raises
 *    "Conversion failed" and the request 500s instead of 404ing, so the id
 *    lookup is skipped entirely when the segment cannot be one.
 *  - Silently pick among several matches. Alias columns carry no uniqueness
 *    guarantee (legacy business ids have real duplicates), so the LOWEST id
 *    wins deterministically — the same URL always resolves to the same record,
 *    rather than shifting as rows are added.
 */
export async function resolveAliasId(
  collection: string,
  segment: string
): Promise<string | number | null> {
  const col = await getCollection(collection)
  const raw = (col as { url_alias_fields?: unknown } | null)?.url_alias_fields
  const fields = parseJson(typeof raw === 'string' ? raw : null)
  let names = Array.isArray(fields)
    ? fields.filter((f): f is string => typeof f === 'string' && IDENT_RE.test(f))
    : []
  // #776: the human id field is an alias too — a collection that names one
  // and lists no URL alias resolves /collections/<c>/<friendly id> through it.
  const friendly = (col as { friendly_id_field?: unknown } | null)?.friendly_id_field
  if (
    names.length === 0 &&
    typeof friendly === 'string' &&
    IDENT_RE.test(friendly) &&
    friendly !== 'id'
  ) {
    names = [friendly]
  }
  if (names.length === 0) return null

  // A multi-field alias joins its parts with '-', so split from the LEFT by
  // field count and let the final field absorb any remaining separators —
  // values themselves routinely contain '-' ("REQ-1234").
  const parts =
    names.length === 1
      ? [segment]
      : (() => {
          const bits = segment.split('-')
          if (bits.length < names.length) return null
          const head = bits.slice(0, names.length - 1)
          return [...head, bits.slice(names.length - 1).join('-')]
        })()
  if (!parts) return null

  try {
    // Case-insensitive on both sides, with an explicit CAST so an int alias
    // column compares as text instead of raising a conversion error for
    // non-numeric segments. Lowest id still wins (determinism note above).
    const q = db(collection).select('id').orderBy('id', 'asc').limit(1)
    names.forEach(
      (f, i) =>
        void q.whereRaw(`LOWER(${castText(db, '??', 400)}) = ?`, [f, parts[i].toLowerCase()])
    )
    const row = (await q.first()) as { id?: string | number } | undefined
    return row?.id ?? null
  } catch {
    // A stale alias column (renamed/dropped) must not break record loading.
    return null
  }
}

/**
 * The caller's copy of a row the items service read back for itself (`internal`): the after-read
 * hooks run on a CLONE (`one: true`), so the caller's answer is masked like any read while the
 * service — previousData, revisions, activity, after-write hooks — keeps the stored values.
 */
export async function answerCopy<T>(
  user: User,
  collection: string,
  row: T,
  id: string | number,
  req?: FastifyRequest
): Promise<T> {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  let copy: Record<string, unknown>
  try {
    copy = structuredClone(row as Record<string, unknown>)
  } catch {
    copy = { ...(row as Record<string, unknown>) }
  }
  const hooked: { data: unknown[] } = { data: [copy] }
  await span('hooks:after-read', () =>
    hooks.trigger('after', {
      collection,
      action: 'read',
      user,
      result: hooked,
      database: db,
      req,
      keys: [id],
      one: true
    })
  )
  const shaped = hooked.data[0]
  const out = (
    shaped && typeof shaped === 'object' && !Array.isArray(shaped) ? shaped : copy
  ) as Record<string, unknown>
  // A partner's answer ends as the view's readable fields, as readItems / readOne do: a key a
  // hook added never reaches a partner. A side that cannot be worked out answers the id alone.
  try {
    const partner = await partnerSideOf(user, req)
    if (partner) cutToPartnerView((await partnerViewOn(partner, collection)).view, [out])
  } catch {
    for (const k of Object.keys(out)) if (k !== 'id') delete out[k]
  }
  stripMaskedMark(out)
  return out as T
}

export async function readOne(
  user: User,
  collection: string,
  id: string | number,
  workspaceId?: string,
  fields?: string[],
  /** The request, when there is one: the partner wall is resolved once per request. */
  req?: FastifyRequest,
  /** `quiet`: the service reading a row back for itself (recordedRowOf), not a person reading
   *  it — no read-access log row. `internal`: the items service's OWN read-back (a write's
   *  read-back, previousData, the recorded row for revisions / activity / hooks): the after-read
   *  hooks do not run, so it carries the stored values. Every other read — every route, share
   *  links, tools — runs them (an extension may mask fields): masked unless said otherwise.
   *  Only the call sites in read-internal.guard.test.ts may pass it. */
  readOpts?: { quiet?: boolean; internal?: boolean; keepMasked?: boolean }
) {
  await assertServable(user, collection, 'read')
  const col = await getCollection(collection)
  if (!col) throw new CollectionNotFoundError(collection)

  // A partner caller: the field view's readable fields only (no `fields` = those, never `*`).
  const partner = await partnerSideOf(user, req)
  const partnerView = partner ? (await partnerViewOn(partner, collection)).view : null
  if (partnerView) {
    if (fields?.length) assertPartnerQueryFields(partnerView, { fields })
    else fields = partnerReadableFields(partnerView)
  }

  // Run independent permission checks in parallel.
  const [allowed, treeAllow, roleAllowedFields, rowFilter] = await Promise.all([
    can(user, 'read', collection),
    getTreePermission(user, 'read', collection, id),
    getAllowedFields(user, 'read', collection),
    getRowFilter(user, 'read', collection)
  ])

  if (!allowed) throw new ForbiddenError()
  const allowedFields = partnerView
    ? partnerAllowedFields(partnerView, roleAllowedFields)
    : roleAllowedFields
  if (await tableIsMissing(collection)) throw new CollectionTableMissingError(collection)
  // Tree permissions only further RESTRICT (never grant beyond policies) —
  // act only on an explicit deny. Enforced on single reads only; list reads
  // skip this check to avoid one ancestor walk per row (known limitation).
  if (treeAllow === false) throw new ForbiddenError()

  // Opt-in read-access logging: single-record reads only (list reads would
  // drown the log), throttled to one row per user/record/hour, and strictly
  // fire-and-forget — visibility must never slow the read it observes.
  if (!readOpts?.quiet && (col as { read_logging?: boolean | number }).read_logging) {
    const throttleKey = `${getTenantId() ?? ''}:read:${collection}:${id}:${user?.id}`
    const now = Date.now()
    const seenUntil = readLogThrottle.get(throttleKey)
    if (!seenUntil || seenUntil < now) {
      readLogThrottle.set(throttleKey, now + 3_600_000)
      // Bounded: prune when the map grows past a sane ceiling.
      if (readLogThrottle.size > 20_000) {
        for (const [k, until] of readLogThrottle) {
          if (until < now) readLogThrottle.delete(k)
        }
      }
      void (async () => {
        try {
          const { logActivity } = await import('./activity.js')
          await logActivity({ action: 'read', user: user?.id, collection, item: String(id) })
        } catch {
          // never block or fail the read
        }
      })()
    }
  }

  const baseFields = allowedFields ?? ['*']
  await assertFieldPathsExist(collection, fields, (c) =>
    c === collection
      ? Promise.resolve(allowedFields)
      : user
        ? getAllowedFields(user, 'read', c)
        : Promise.resolve(null)
  )
  const { direct: directFields0, nested: nestedFieldMap } = await withoutUnbuiltAliases(
    collection,
    parseFieldExpansion(fields ?? baseFields)
  )

  // `$state` — see readItems: split before the column machinery runs.
  const oneState = splitStateField(directFields0)
  const oneInstance = splitInstanceField(oneState.fields, nestedFieldMap)
  const directFields = oneInstance.fields
  delete nestedFieldMap[STATE_FIELD]

  let selectCols =
    allowedFields === null
      ? directFields[0] === '*'
        ? ['*']
        : directFields
      : directFields.filter((f) => f === '*' || allowedFields.includes(f))
  selectCols = await systemProjection(collection, selectCols, allowedFields)

  // The state read is keyed by the record id — an explicit projection that asks
  // for `$state` must carry one.
  if (
    (oneState.wantsState || oneInstance.instance) &&
    selectCols[0] !== '*' &&
    !selectCols.includes('id')
  ) {
    selectCols = ['id', ...selectCols]
  }

  // To-many aliases named with a dotted path — see readItems.
  const oneRels = await getRelsForCollection(collection)
  const plannedToMany = await planToMany(collection, oneRels, nestedFieldMap)
  for (const plan of plannedToMany) {
    delete nestedFieldMap[plan.alias]
    selectCols = selectCols.filter((f) => f !== plan.alias)
  }
  // A relation outside the caller's field list for this collection reads nothing.
  const toMany = plannedToMany.filter((p) => aliasReadable(p.alias, allowedFields))
  if (plannedToMany.length > 0) {
    if (selectCols.length === 0) selectCols = ['id']
    else if (selectCols[0] !== '*' && !selectCols.includes('id')) selectCols = ['id', ...selectCols]
  }

  // Strip O2M/M2M alias names from explicit selects — readItems has done this
  // for years, readOne didn't, so `?fields=id,<alias>` 500'd with "Invalid
  // column name" here while working on the list route.
  if (selectCols[0] !== '*') {
    const rels = oneRels
    const aliasNames = new Set(
      rels
        .filter((r) => r.one_collection === collection && r.one_field != null)
        .map((r) => r.one_field as string)
    )
    aliasNames.delete('id')
    if (aliasNames.size > 0) selectCols = selectCols.filter((f) => !aliasNames.has(f))
    if (selectCols.length === 0) selectCols = ['id']
  }

  // Virtual computed fields — see splitVirtualFields.
  const virtualSplit = await splitVirtualFields(collection, selectCols as string[])
  selectCols = virtualSplit.select
  if (selectCols.length === 0) selectCols = ['id']
  selectCols = await finalProjection(collection, selectCols as string[], allowedFields)
  await assertKnownFields(collection, selectCols as string[])

  // An alias segment ("REQ-1234") is not a key. Resolve it first, and never
  // pass it to the id column: an int primary key raises a conversion error
  // rather than simply not matching.
  let key: string | number = id
  const numericLooking = /^\d+$/.test(String(id))
  const uuidLooking = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(id))
  if (!numericLooking && !uuidLooking) {
    const aliasId = await resolveAliasId(collection, String(id))
    // Nothing resolved: this is a not-found, not a query. Passing the segment
    // to an int primary key raises "Conversion failed" and 500s, which is how
    // a mistyped URL used to look like a broken server.
    if (aliasId === null) return null
    key = aliasId
  }
  // Digits past the key's range, or a uuid-looking segment on an int key, are
  // the same not-found.
  if (!(await idFitsCollection(collection, key))) return null

  const q = db(collection)
    .where({ id: key })
    .select(selectCols as string[])
  await applyWorkspaceScope(q, collection, workspaceId)

  if (rowFilter) timeAccessSync(() => applyRowFilter(q, rowFilter, user))
  await wallOnSide(q, collection, partner, 'read')
  await applyUserScopes(q, collection, user)

  let item = (await q.first()) as Record<string, unknown> | undefined

  if (item) {
    item = await decryptItemFields(collection, item)
    // Never for a partner: ancestors are read without the wall (see readItems).
    if (!partner) await applyInheritedFields(collection, [item], allowedFields)
    await applyReadComputedFields(
      collection,
      [item],
      computedFieldsFor(virtualSplit.requested, allowedFields)
    )
    dropExtras([item], virtualSplit.extras)
    if (partner) await nullPartnerHiddenLinks(partner, collection, [item], oneRels)
    if (oneState.wantsState) await attachRecordState(collection, [item])
    if (oneInstance.instance)
      await attachRecordInstance(collection, [item], user, oneInstance.instance)
    if (Object.keys(nestedFieldMap).length > 0) {
      await expandRelations(
        user,
        [item],
        collection,
        nestedFieldMap,
        0,
        workspaceId,
        false,
        partner
      )
    }
    if (toMany.length > 0) {
      await expandToMany(user, [item], toMany, workspaceId, toManyDepth.getStore() ?? 0)
    }
    // Read hooks see every one-record read as they see a list read (`one: true`, one row in
    // `result.data`): a hook may reshape the row (mask fields), never add one. Only the items
    // service's own read-backs skip them (`internal`): a masked value must never be written
    // back, diffed into a revision or handed to a write hook as previousData.
  }
  // An existence check has nothing a hook may mask: no hook call (about a third of all
  // one-record reads are such checks). Judged on the ANSWER, not the request: a tree collection
  // fills inherited fields nobody asked for (applyInheritedFields), so `fields=id` can answer more.
  const idOnly = !!item && Object.keys(item).length === 1 && 'id' in item
  if (item && !readOpts?.internal && !idOnly) {
    const hooked: { data: unknown[] } = { data: [item] }
    await span('hooks:after-read', () =>
      hooks.trigger('after', {
        collection,
        action: 'read',
        user,
        result: hooked,
        database: db,
        req,
        keys: [key],
        one: true
      })
    )
    const shaped = hooked.data[0]
    if (shaped && typeof shaped === 'object' && !Array.isArray(shaped))
      item = shaped as Record<string, unknown>
  }
  if (item) {
    // A partner's record ends as the view's readable fields.
    if (partnerView) cutToPartnerView(partnerView, [item])
    // The masked-keys mark goes only to the copy / undo paths that ask (services/masked-keys.ts).
    if (!readOpts?.keepMasked) stripMaskedMark(item)
  }

  return item ?? null
}

/**
 * Accepts the Directus-era nested shape for a foreign key — `{file: {id, ...}}`
 * — and reduces it to the id the column actually holds.
 *
 * Without this the object falls through to filterToActualColumns, which
 * JSON-stringifies it into a uuid/int column: a corrupt value or a type error,
 * for a payload that is perfectly clear about what it means. Scoped strictly to
 * fields that ARE many-to-one relations, so a genuine JSON column holding an
 * object with an `id` key is untouched.
 */
async function coerceRelationObjects(
  collection: string,
  data: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const candidates = Object.entries(data).filter(
    ([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
  )
  if (candidates.length === 0) return data
  let rels: Awaited<ReturnType<typeof getRelations>>
  try {
    rels = await getRelations(collection)
  } catch {
    return data
  }
  const out = { ...data }
  for (const [field, value] of candidates) {
    const isM2O = rels.some(
      (r) => r.many_collection === collection && r.many_field === field && !!r.one_collection
    )
    if (!isM2O) continue
    const id = (value as Record<string, unknown>).id
    if (id !== undefined && (typeof id === 'string' || typeof id === 'number')) out[field] = id
  }
  return out
}

const ALIAS_WRITES = Symbol('aliasWrites')

interface AliasM2MWrite {
  field: string
  junction: string
  parentFk: string
  relatedFk: string
  /** Polymorphic junction: the column that names the linked collection. */
  discriminator?: string
  /** Links to add (or, with `set`, the whole set the record should hold). */
  links: AliasLink[]
  /** Links to remove. */
  removals: AliasLink[]
  /** True: the junction set becomes exactly `links`. */
  set: boolean
  /** The related ids, for callers that read the draft (auto-id tokens, rules). */
  ids: Array<string | number>
}

/** The spelling of a linked collection the junction stores: the allowed list
 *  wins (legacy rows say `directus_users`), and a modern name is mapped onto
 *  its legacy twin when only that is allowed. */
function allowedCollectionName(name: string, allowed: string[]): string | null {
  if (allowed.length === 0) return name
  const hit = allowed.find((a) => a.toLowerCase() === name.toLowerCase())
  if (hit) return hit
  const legacy: Record<string, string> = {
    nivaro_users: 'directus_users',
    nivaro_files: 'directus_files'
  }
  const twin = legacy[name.toLowerCase()]
  if (twin) return allowed.find((a) => a.toLowerCase() === twin) ?? null
  return null
}

/** The collection a bare id on a polymorphic alias is taken to name: what the
 *  record form writes — the legacy users spelling when allowed, else the first
 *  allowed collection. */
function defaultM2ACollection(allowed: string[]): string | null {
  if (allowed.length === 0) return null
  return (
    allowed.find((a) => a.toLowerCase() === 'directus_users') ??
    allowed.find((a) => a.toLowerCase() === 'nivaro_users') ??
    allowed[0]
  )
}

function linkOf(
  e: unknown,
  jf: string,
  m2a: { discriminator: string; allowed: string[] } | null
): AliasLink | null {
  if (e == null) return null
  if (typeof e !== 'object') {
    if (!m2a) return { id: e as string | number }
    const collection = defaultM2ACollection(m2a.allowed)
    return collection ? { id: e as string | number, collection } : null
  }
  const rec = e as Record<string, unknown>
  if (m2a) {
    // `{collection, id}`, `{collection, item}`, `{item: {id}, collection}`,
    // or the junction's own column names.
    const rawCollection = rec.collection ?? rec[m2a.discriminator]
    const inner = jf in rec ? rec[jf] : 'item' in rec ? rec.item : rec.id
    const id =
      inner != null && typeof inner === 'object' ? (inner as Record<string, unknown>).id : inner
    if (typeof id !== 'string' && typeof id !== 'number') return null
    const collection =
      typeof rawCollection === 'string'
        ? allowedCollectionName(rawCollection, m2a.allowed)
        : defaultM2ACollection(m2a.allowed)
    if (!collection) return null
    return { id, collection }
  }
  const inner = jf in rec ? rec[jf] : rec
  if (inner == null) return null
  if (typeof inner !== 'object') return { id: inner as string | number }
  const id = (inner as Record<string, unknown>).id
  return typeof id === 'string' || typeof id === 'number' ? { id } : null
}

/**
 * Directus-era integrations write M2M relations as alias keys on the record
 * payload — `regions: {id: 9}`, `years: [{years_year: {id: 2026}}]`,
 * `files: [{directus_files_id: {id: "…"}}]`, or `{create: [...]}`. Nivaro's own
 * clients write junction rows directly, so these keys used to be silently
 * stripped and the links were lost.
 *
 * This normalizes each alias value in the payload to a plain array of related
 * ids (so auto-id templates and field rules can read it as a draft value),
 * and returns the junction writes to apply AFTER the record write.
 *
 * Shapes:
 *   [ids]              add these links (plain arrays stay ADDITIVE)
 *   {create: [...]}    the same
 *   {delete: [...]}    remove these links
 *   {set: [...]}       the record's links become exactly these
 * A polymorphic (M2A) alias takes `[{collection, id}]` entries; the junction's
 * discriminator column is written from `collection`, spelled the way the
 * relation's allowed list spells it.
 */
async function extractAliasM2MWrites(
  collection: string,
  payload: Record<string, unknown>
): Promise<AliasM2MWrite[]> {
  let rels: CMSRelation[]
  try {
    rels = await getRelsForCollection(collection)
  } catch {
    return []
  }
  const writes: AliasM2MWrite[] = []
  const stash =
    ((payload as Record<PropertyKey, unknown>)[ALIAS_WRITES] as
      | Map<string, { value: unknown; write: AliasM2MWrite | null }>
      | undefined) ?? new Map<string, { value: unknown; write: AliasM2MWrite | null }>()
  Object.defineProperty(payload, ALIAS_WRITES, { value: stash, enumerable: false })
  for (const r of rels) {
    if (r.one_collection !== collection || !r.one_field || r.junction_field == null) continue
    const key = r.one_field
    if (!(key in payload)) continue
    const raw = payload[key]
    if (raw == null) continue
    // Already read on this write and untouched since (the normalized draft
    // value is the same array): keep the intent — a `set` or `delete` must
    // not turn into an additive write on the second reading.
    const prior = stash.get(key)
    if (prior && prior.value === raw) {
      if (prior.write) writes.push(prior.write)
      continue
    }
    const jf = String(r.junction_field)
    // A polymorphic alias declares its allowed collections and discriminator
    // on the junction's OTHER leg (the one that points at "anything").
    const companion = rels.find(
      (c) => c.many_collection === r.many_collection && c.many_field === jf && c !== r
    )
    const allowedRaw =
      (r as { one_allowed_collections?: unknown }).one_allowed_collections ??
      (companion as { one_allowed_collections?: unknown } | undefined)?.one_allowed_collections
    const allowed = Array.isArray(allowedRaw)
      ? allowedRaw.map(String)
      : typeof allowedRaw === 'string'
        ? allowedRaw
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : []
    const m2a = allowedRaw
      ? {
          discriminator: String(
            (r as { one_collection_field?: string | null }).one_collection_field ||
              (companion as { one_collection_field?: string | null } | undefined)
                ?.one_collection_field ||
              'collection'
          ),
          allowed
        }
      : null

    let adds: unknown[] = []
    let removes: unknown[] = []
    let set = false
    if (Array.isArray(raw)) adds = raw
    else if (typeof raw === 'object') {
      const o = raw as Record<string, unknown>
      if (Array.isArray(o.set)) {
        adds = o.set
        set = true
      } else if (Array.isArray(o.create) || Array.isArray(o.delete)) {
        adds = Array.isArray(o.create) ? o.create : []
        removes = Array.isArray(o.delete) ? o.delete : []
      } else adds = [raw]
    } else adds = [raw]

    // One person named twice in one body (a prefill plus a pick, two letter
    // cases of one id) is one link — the junction gets one row.
    const links = dedupeAliasLinks(
      adds.map((e) => linkOf(e, jf, m2a)).filter((l): l is AliasLink => !!l && l.id !== '')
    )
    // A link the same write removes AND adds back stays (alias-links.ts):
    // without this the add was skipped as existing and the removal ran after.
    const removals = withoutReAddedRemovals(
      links,
      removes.map((e) => linkOf(e, jf, m2a)).filter((l): l is AliasLink => !!l && l.id !== '')
    )

    // Normalized draft value — auto-id `{regions[0].short_code}` tokens and
    // rule contexts read this; filterToActualColumns strips it before write.
    const normalized: unknown = m2a
      ? links.map((l) => ({ collection: l.collection, id: l.id }))
      : links.map((l) => l.id)
    payload[key] = normalized
    let write: AliasM2MWrite | null = null
    if (links.length > 0 || removals.length > 0 || set) {
      write = {
        field: key,
        junction: r.many_collection,
        parentFk: r.many_field,
        relatedFk: jf,
        ...(m2a ? { discriminator: m2a.discriminator } : {}),
        links,
        removals,
        set,
        ids: links.map((l) => l.id)
      }
      writes.push(write)
    }
    stash.set(key, { value: normalized, write })
  }
  return writes
}

// Link identity (case-blind ids; a stored link with no discriminator matches
// any collection) lives in services/alias-links.ts.
const sameLink = sameAliasLink

/**
 * Write the junction rows an alias write asked for, through createOne and
 * deleteOne so every downstream contract holds — junction auto-id recompute
 * (the record's rendered name), stored rollups, activity, queue
 * materialization. Adds skip pairs that exist; removals and `set` delete
 * through deleteOne (trash, history). Never throws — a failed link must not
 * fail the record write that carried it; each failure is named in `failures`
 * (when given) so the caller can say which links did not land.
 */
async function applyAliasM2MWrites(
  user: User,
  recordId: string | number,
  writes: AliasM2MWrite[],
  req?: FastifyRequest,
  failures?: string[]
): Promise<void> {
  for (const w of writes) {
    try {
      const cols = [w.relatedFk, ...(w.discriminator ? [w.discriminator] : [])]
      const existing = (await db(w.junction)
        .where({ [w.parentFk]: recordId })
        .select('id', ...cols)) as Array<Record<string, unknown>>
      const have = existing.map((row) => ({
        junctionId: row.id as string | number,
        link: {
          id: row[w.relatedFk] as string | number,
          ...(w.discriminator ? { collection: String(row[w.discriminator] ?? '') } : {})
        } as AliasLink
      }))
      for (const link of w.links) {
        if (have.some((h) => sameLink(h.link, link))) continue
        // Re-read right before the insert (not for polymorphic links: the pair
        // alone does not name them) — another writer on this record may have
        // linked it since `existing` was read (services/junction-links.ts).
        if (
          !w.discriminator &&
          (await linkExists(w.junction, w.parentFk, recordId, w.relatedFk, link.id))
        )
          continue
        const created = (await createOne(
          user,
          w.junction,
          {
            [w.parentFk]: recordId,
            [w.relatedFk]: link.id,
            ...(w.discriminator && link.collection ? { [w.discriminator]: link.collection } : {})
          },
          req
        )) as { id?: string | number } | null
        // The link now exists: a second spelling of it later in this write
        // (upper- vs lower-case id) must not land as another row.
        have.push({ junctionId: created?.id ?? '', link })
      }
      const gone = w.set
        ? have.filter((h) => !w.links.some((l) => sameLink(l, h.link)))
        : have.filter((h) => w.removals.some((l) => sameLink(l, h.link)))
      for (const h of gone) await deleteOne(user, w.junction, h.junctionId, req)
    } catch (err) {
      console.warn(`alias m2m write failed for ${w.junction}.${w.field}:`, err)
      failures?.push(`${w.field}: ${(err as Error)?.message ?? 'could not be linked'}`)
    }
  }
}

interface AliasO2MWrite {
  field: string
  collection: string
  fk: string
  /** Rows to create (no id). */
  rows: Array<Record<string, unknown>>
  /** Rows to change in place (id + the fields to write). */
  updates: Array<{ id: string | number; patch: Record<string, unknown> }>
  /** Rows to remove. */
  deletes: Array<string | number>
  /** Existing rows (of any parent) to MOVE onto this parent — the row keeps its
   *  id and history, only its link to the parent changes. */
  moves: Array<string | number>
  /** True: the parent's child set becomes exactly `rows` + `updates`. */
  set: boolean
}

const NESTED_O2M_ROW_CAP = 500

function idOf(e: unknown): string | number | null {
  if (typeof e === 'string' || typeof e === 'number') return e === '' ? null : e
  if (e && typeof e === 'object') {
    const id = (e as Record<string, unknown>).id
    if (typeof id === 'string' || typeof id === 'number') return id === '' ? null : id
  }
  return null
}

/**
 * Nested ONE-TO-MANY writes — the other half of the Directus payload shape:
 * `workflow_lines: [{…}, {…}]`, `forecasts: {create: [{…}]}` on the parent's
 * create or update. An integration that had to create the record, read its id
 * back and then post each child set in its own call sends ONE payload.
 *
 * Shapes:
 *   [rows]                          rows without an id are created; rows WITH
 *                                   an id are changed in place (on an update
 *                                   of the parent — ignored on its create)
 *   {create: [...], update: [...],  the same, spelled out; `delete` takes
 *    delete: [ids]}                 ids or `{id}` objects
 *   {set: [...]}                    the child set becomes exactly these rows:
 *                                   rows with an id are changed, rows without
 *                                   one created, every other child removed
 *   {move: [ids]}                   existing rows (of another parent) are moved
 *                                   onto this one — each through updateOne as
 *                                   the caller, so it is judged like a PATCH of
 *                                   its link; the row keeps its id and history
 *                                   (record split, services/record-split.ts)
 * Bare ids in a plain array are ignored: a client echoing the children it
 * just read must never turn into a wave of child updates.
 *
 * The alias key is REMOVED from the payload (it is not a column, and rules or
 * validation must not judge an array as a field value).
 */
async function extractAliasO2MWrites(
  collection: string,
  payload: Record<string, unknown>
): Promise<AliasO2MWrite[]> {
  let rels: CMSRelation[]
  try {
    rels = await getRelsForCollection(collection)
  } catch {
    return []
  }
  // Sets are written in the order the caller listed them: a later set may
  // depend on an earlier one (a cap on one set reads a rollup over another).
  const order = Object.keys(payload)
  const writes: AliasO2MWrite[] = []
  for (const r of rels) {
    if (r.one_collection !== collection || !r.one_field || r.junction_field != null) continue
    const key = r.one_field
    if (key === 'id' || !(key in payload)) continue
    if (!r.many_collection || !r.many_field) continue
    if (/^nivaro_|^directus_/i.test(r.many_collection)) continue
    if (!/^[A-Za-z0-9_]+$/.test(r.many_collection) || !/^[A-Za-z0-9_]+$/.test(r.many_field))
      continue
    const raw = payload[key]
    let entries: unknown[] = []
    let explicitUpdates: unknown[] = []
    let deleteEntries: unknown[] = []
    let moveEntries: unknown[] = []
    let set = false
    if (Array.isArray(raw)) entries = raw
    else if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>
      if (Array.isArray(o.set)) {
        entries = o.set
        set = true
      } else if (
        Array.isArray(o.create) ||
        Array.isArray(o.update) ||
        Array.isArray(o.delete) ||
        Array.isArray(o.move)
      ) {
        entries = Array.isArray(o.create) ? o.create : []
        explicitUpdates = Array.isArray(o.update) ? o.update : []
        deleteEntries = Array.isArray(o.delete) ? o.delete : []
        moveEntries = Array.isArray(o.move) ? o.move : []
      } else if (!('id' in o)) entries = [raw]
    }
    const isRow = (e: unknown): e is Record<string, unknown> =>
      !!e && typeof e === 'object' && !Array.isArray(e)
    const rows = entries.filter((e): e is Record<string, unknown> => isRow(e) && idOf(e) == null)
    const updates = [...entries, ...explicitUpdates]
      .filter((e): e is Record<string, unknown> => isRow(e) && idOf(e) != null)
      .map((e) => {
        const { id, ...patch } = e
        return { id: id as string | number, patch }
      })
    const deletes = deleteEntries.map(idOf).filter((v): v is string | number => v != null)
    const moves = [
      ...new Map(
        moveEntries
          .map(idOf)
          .filter((v): v is string | number => v != null)
          .map((v) => [String(v).toLowerCase(), v] as const)
      ).values()
    ]
    delete payload[key]
    const total = rows.length + updates.length + deletes.length + moves.length
    if (total === 0 && !set) continue
    if (total > NESTED_O2M_ROW_CAP) {
      throw Object.assign(
        new Error(`"${key}" carries ${total} rows — at most ${NESTED_O2M_ROW_CAP} per write`),
        { statusCode: 400, code: 'NESTED_ROWS_LIMIT' }
      )
    }
    writes.push({
      field: key,
      collection: r.many_collection,
      fk: r.many_field,
      rows,
      updates,
      deletes,
      moves,
      set
    })
  }
  writes.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field))
  // A set whose rows are capped against this parent (a `sum_cap` rule whose cap
  // relation is the set's own link to the parent) goes after every other set: its
  // cap reads a rollup another set feeds (forecasts cap = sum of the workflow's
  // lines). A form sends sets in the order the person staged them, and someone who
  // types the forecast before the lines must not be refused (EFP #1392).
  if (writes.length > 1) {
    const capped = new Set<string>()
    try {
      const { getAiCollectionSettings } = await import('../hooks/ai-validation.js')
      const { isSumCapRule } = await import('../hooks/aggregate-caps.js')
      for (const w of writes) {
        const settings = await getAiCollectionSettings(w.collection).catch(() => null)
        const rules = (settings?.validation_rules ?? []).filter(isSumCapRule)
        if (rules.some((r) => r.cap.relation === w.fk)) capped.add(w.field)
      }
    } catch {
      // No rule settings readable: keep the caller's order.
    }
    if (capped.size)
      writes.sort((a, b) => Number(capped.has(a.field)) - Number(capped.has(b.field)))
  }
  return writes
}

function mergeO2MWrites(a: AliasO2MWrite[], b: AliasO2MWrite[]): AliasO2MWrite[] {
  if (b.length === 0) return a
  const out = [...a]
  for (const w of b) {
    const hit = out.find((x) => x.field === w.field)
    if (hit) {
      hit.rows.push(...w.rows)
      hit.updates.push(...w.updates)
      hit.deletes.push(...w.deletes)
      for (const m of w.moves)
        if (!hit.moves.some((x) => String(x).toLowerCase() === String(m).toLowerCase()))
          hit.moves.push(m)
      hit.set = hit.set || w.set
    } else out.push(w)
  }
  return out
}

type NestedCreated = Array<{ collection: string; id: string | number }>

/**
 * Create the child rows a nested write asked for, each through createOne as
 * the SAME caller — permissions, before/after hooks, row rules, validation,
 * natural-key upsert and activity all apply per row, exactly as if the caller
 * had posted it. Sequential (line rows read earlier rows) with the per-row
 * rollup recalc skipped; ONE recalc per child set afterwards.
 *
 * All or nothing: the first failing row stops the write, every child created
 * so far is removed, and the error names the set and the row. `preExisting`
 * guards the update path — a child create that the natural key routed onto a
 * row that was already there is never deleted by the compensation.
 */
async function applyAliasO2MWrites(
  user: User,
  parentId: string | number,
  writes: AliasO2MWrite[],
  req: FastifyRequest | undefined,
  workspaceId: string | undefined,
  isNewParent: boolean,
  callerPayload = false,
  parentCollection?: string
): Promise<NestedCreated> {
  const created: NestedCreated = []
  // Save progress for big saves (rt7 #8): the saving tab hears "320/500 lines" over its own
  // socket when it named the save (?save_progress=). A no-op otherwise.
  const progress = openSaveProgress(
    req,
    writes.reduce(
      (n, w) =>
        n +
        w.moves.length +
        w.rows.length +
        (isNewParent ? 0 : w.updates.length + (w.set ? 0 : w.deletes.length)),
      0
    )
  )
  // Open pages on an EXISTING parent hear that its totals are being recalculated while a
  // nested set runs (rt7 #9): the per-row recalc is skipped until the whole set is in.
  const recalcFields =
    !isNewParent && parentCollection
      ? await rollupFieldsFedBy(
          parentCollection,
          writes.map((w) => w.collection)
        ).catch(() => [] as string[])
      : []
  if (recalcFields.length > 0 && parentCollection)
    announceRecalc(parentCollection, parentId, 'start', recalcFields)
  // Rows changed in place, with what they held before, for the undo.
  const changed: Array<{
    collection: string
    id: string | number
    prior: Record<string, unknown>
  }> = []
  // Rows moved onto this parent, with the parent each came from, for the undo.
  const moved: Array<{ collection: string; fk: string; id: string | number; from: unknown }> = []
  const nestedError = (err: unknown, w: AliasO2MWrite, where: string) => {
    const e = err as Error & { nested?: unknown }
    e.message = `${where}: ${nestedReason(e)}`
    e.nested = { field: w.field, collection: w.collection }
    return e
  }
  const undo = async (): Promise<string> => {
    const stuck = await undoNestedCreates(user, created, req)
    const stuckUpdates: string[] = []
    // A moved row goes back to the parent it came from. Through the items
    // service first (history, rollups); a lock that refuses the way back must
    // not strand the row on a parent that is about to vanish, so the link is
    // then put back directly and both parents' rollups recalculated.
    for (const m of [...moved].reverse()) {
      try {
        await updateOne(
          user,
          m.collection,
          m.id,
          { [m.fk]: m.from, _change_reason: 'Move undone: a later row was refused' },
          req,
          workspaceId,
          { callerPayload }
        )
        const back = (await db(m.collection).where({ id: m.id }).first(m.fk)) as
          | Record<string, unknown>
          | undefined
        if (String(back?.[m.fk] ?? '').toLowerCase() !== String(m.from ?? '').toLowerCase())
          throw new Error('the link was not put back')
      } catch {
        try {
          await db(m.collection)
            .where({ id: m.id })
            .update({ [m.fk]: m.from })
          const row = (await db(m.collection).where({ id: m.id }).first()) as
            | Record<string, unknown>
            | undefined
          if (row) await recalcAffectedRollups(m.collection, row, { ...row, [m.fk]: parentId })
        } catch {
          stuckUpdates.push(`${m.collection} ${m.id}`)
        }
      }
    }
    for (const c of changed.reverse()) {
      if (Object.keys(c.prior).length === 0) continue
      try {
        await updateOne(
          user,
          c.collection,
          c.id,
          { ...c.prior, _change_reason: 'Nested write undone: a later row was refused' },
          req,
          workspaceId
        )
      } catch {
        stuckUpdates.push(`${c.collection} ${c.id}`)
      }
    }
    const left = [...stuck.map((x) => `${x.collection} ${x.id}`), ...stuckUpdates]
    return left.length ? ` (could not put back: ${left.join(', ')})` : ''
  }
  try {
    for (const w of writes) {
      const preExisting = new Set<string>()
      const owned = (await db(w.collection)
        .where({ [w.fk]: parentId })
        .select('id')) as Array<{ id: string | number }>
      for (const r of owned) preExisting.add(String(r.id))
      const ownedOrRefuse = (id: string | number, what: string) => {
        if (isNewParent || !preExisting.has(String(id))) {
          throw Object.assign(new Error(`${w.field}: ${what} ${id} is not a row of this record`), {
            statusCode: 422,
            code: 'NESTED_ROW_NOT_OWNED',
            nested: { field: w.field, id }
          })
        }
      }
      // Moves first: a row moved onto this parent is one of its rows for
      // everything after (a create that reads its siblings, a rollup).
      for (const mid of w.moves) {
        try {
          const before = (await db(w.collection).where({ id: mid }).first('id', w.fk)) as
            | Record<string, unknown>
            | undefined
          if (!before) {
            throw Object.assign(new Error(`row ${mid} was not found`), {
              statusCode: 422,
              code: 'NESTED_ROW_NOT_FOUND'
            })
          }
          const from = before[w.fk] ?? null
          if (from != null && String(from).toLowerCase() === String(parentId).toLowerCase())
            continue
          // As the caller's own write (callerPayload): a link field this caller
          // may not set (read-only, admin-only edit, outside their field list)
          // is dropped, and the check below refuses the move.
          await updateOne(user, w.collection, mid, { [w.fk]: parentId }, req, workspaceId, {
            callerPayload
          })
          moved.push({ collection: w.collection, fk: w.fk, id: mid, from })
          progress.step()
          // The link may be a field this caller's write drops (read-only, a
          // locked row rule): a move that did not land is a refusal, never a
          // silent no-op.
          const after = (await db(w.collection).where({ id: mid }).first(w.fk)) as
            | Record<string, unknown>
            | undefined
          if (String(after?.[w.fk] ?? '').toLowerCase() !== String(parentId).toLowerCase()) {
            throw Object.assign(new Error(`row ${mid} could not be moved`), {
              statusCode: 422,
              code: 'NESTED_MOVE_REFUSED'
            })
          }
        } catch (err) {
          throw nestedError(err, w, `${w.field} move ${mid}`)
        }
      }
      // Changes first (a create that reads a sibling sees the change), then
      // creates, then removals last — a refusal before them removes nothing.
      const updates = isNewParent ? [] : w.updates
      for (let i = 0; i < updates.length; i++) {
        const u = updates[i]
        ownedOrRefuse(u.id, 'row')
        try {
          const { [w.fk]: _fk, ...patch } = u.patch
          if (Object.keys(patch).length === 0) continue
          const before = (await db(w.collection).where({ id: u.id }).first()) as
            | Record<string, unknown>
            | undefined
          const prior: Record<string, unknown> = {}
          for (const k of Object.keys(patch))
            if (before && !k.startsWith('_') && k in before) prior[k] = before[k]
          await updateOne(user, w.collection, u.id, patch, req, workspaceId, { callerPayload })
          changed.push({ collection: w.collection, id: u.id, prior })
          progress.step()
        } catch (err) {
          throw nestedError(err, w, `${w.field}[${u.id}]`)
        }
      }
      let last: Record<string, unknown> | null = null
      for (let i = 0; i < w.rows.length; i++) {
        try {
          // The outcome carries the id even when the writer cannot read the
          // row back — an undo must still find every row this set made.
          const outcome: CreateOutcome = {}
          const row = (await createOne(
            user,
            w.collection,
            { ...w.rows[i], [w.fk]: parentId },
            req,
            workspaceId,
            { skipRollupRecalc: true, outcome, callerPayload }
          )) as Record<string, unknown> | null
          const rid = (row?.id as string | number | undefined) ?? outcome.id
          if (rid != null && !preExisting.has(String(rid)))
            created.push({ collection: w.collection, id: rid })
          if (row) last = row
          progress.step()
        } catch (err) {
          throw nestedError(err, w, `${w.field}[${i}]`)
        }
      }
      if (!isNewParent) {
        const keep = new Set([
          ...updates.map((u) => String(u.id)),
          ...created.filter((c) => c.collection === w.collection).map((c) => String(c.id))
        ])
        const removals = w.set
          ? [...preExisting].filter((id) => !keep.has(id))
          : w.deletes.map(String)
        if (w.set) progress.grow(removals.length)
        for (const id of removals) {
          ownedOrRefuse(id, 'row')
          try {
            await deleteOne(user, w.collection, id, req, workspaceId)
            progress.step()
          } catch (err) {
            throw nestedError(err, w, `${w.field} delete ${id}`)
          }
        }
      }
      // One recalc for the whole set: every row shares the parent.
      progress.phase('totals')
      if (last) await recalcAffectedRollups(w.collection, last)
      else if (updates.length > 0 || (w.deletes.length > 0 && !isNewParent)) {
        const any = (await db(w.collection)
          .where({ [w.fk]: parentId })
          .first()) as Record<string, unknown> | undefined
        if (any) await recalcAffectedRollups(w.collection, any)
      }
    }
  } catch (err) {
    const e = err as Error
    const note = await undo()
    e.message = `${e.message} — nothing was changed${note}`
    throw e
  } finally {
    progress.end()
    if (recalcFields.length > 0 && parentCollection)
      announceRecalc(parentCollection, parentId, 'done', recalcFields)
  }
  return created
}

/** What went wrong, without the statement: a driver error reads
 *  "<sql> - <reason>" and the caller of a nested write needs only the reason. */
function nestedReason(err: Error): string {
  const inner = (err as { errors?: unknown }).errors
  const first = Array.isArray(inner) ? inner.find((x) => x instanceof Error && x.message) : null
  if (first instanceof Error) return first.message.trim()
  const m = /^\s*(?:insert|update|delete|select|merge|exec)\b[\s\S]*? - ([\s\S]+)$/i.exec(
    err.message
  )
  return (m ? m[1] : err.message).trim()
}

/** Remove rows a failed nested write created, newest first. deleteOne so
 *  rollups and history follow; a caller allowed to create but not delete
 *  still gets a clean result through the raw fallback. */
async function undoNestedCreates(
  user: User,
  created: NestedCreated,
  req?: FastifyRequest
): Promise<NestedCreated> {
  const stuck: NestedCreated = []
  for (const c of [...created].reverse()) {
    try {
      await deleteOne(user, c.collection, c.id, req, undefined, { undoOwnCreate: true })
    } catch {
      try {
        await db(c.collection).where({ id: c.id }).del()
      } catch {
        stuck.push(c)
      }
    }
  }
  return stuck
}

/** A parent whose nested children failed never existed as far as the caller
 *  is concerned: its after-hooks have not fired yet, so the row and the
 *  junction links made for it are removed directly. */
async function undoNewParent(
  collection: string,
  id: string | number,
  aliasWrites: AliasM2MWrite[]
): Promise<void> {
  for (const w of aliasWrites) {
    await db(w.junction)
      .where({ [w.parentFk]: id })
      .del()
      .catch(() => {})
  }
  await db(collection)
    .where({ id })
    .del()
    .catch((err) => console.warn(`nested write: could not remove ${collection} ${id}:`, err))
}

/**
 * Resolve a collection's `upsert_keys` (JSON array of column names) against a
 * create payload: returns the id of the row that already holds this natural
 * key, or null when the collection has no keys, the payload does not carry
 * all of them, or no row matches. Null-valued keys never match (a key with no
 * value is not an identity) — unless the key is declared OPTIONAL with a
 * trailing `?` (`"category?"`): an absent or empty optional key matches rows
 * where that column IS NULL, so one natural key can cover both a plain record
 * and its optional sub-divisions.
 */
/** A create that the natural key routed to an update — read by the API
 *  layers to say so in the response. Keyed by the returned record object. */
export interface UpsertInfo {
  matched_id: string | number
  keys: string[]
}
const upsertMarks = new WeakMap<object, UpsertInfo>()
export function upsertInfoOf(item: unknown): UpsertInfo | null {
  return item && typeof item === 'object' ? (upsertMarks.get(item) ?? null) : null
}

/** A collection's natural-key fields (`?` = optional key). */
export function upsertKeysOf(col: { upsert_keys?: string | null } | null): string[] {
  try {
    const parsed = JSON.parse(String(col?.upsert_keys ?? ''))
    return Array.isArray(parsed)
      ? parsed.map(String).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*\??$/.test(k))
      : []
  } catch {
    return []
  }
}

async function findUpsertTarget(
  collection: string,
  col: { upsert_keys?: string | null } | null,
  data: Record<string, unknown>
): Promise<string | number | null> {
  const raw = col?.upsert_keys
  if (!raw) return null
  let keys: string[]
  try {
    const parsed = JSON.parse(String(raw))
    keys = Array.isArray(parsed)
      ? parsed.map(String).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*\??$/.test(k))
      : []
  } catch {
    return null
  }
  if (keys.length === 0) return null
  const where: Record<string, unknown> = {}
  const nullKeys: string[] = []
  let required = 0
  for (const raw of keys) {
    const optional = raw.endsWith('?')
    const k = optional ? raw.slice(0, -1) : raw
    const v = data[k]
    if (v === undefined || v === null || v === '') {
      if (!optional) return null
      nullKeys.push(k)
      continue
    }
    if (!optional) required++
    where[k] =
      typeof v === 'object' && v !== null && 'id' in (v as object) ? (v as { id: unknown }).id : v
  }
  // Optional keys alone are not an identity.
  if (required === 0) return null
  try {
    const q = db(collection).where(where)
    for (const k of nullKeys) q.whereNull(k)
    const row = (await q.orderBy('id').first('id')) as { id: string | number } | undefined
    return row?.id ?? null
  } catch {
    return null
  }
}

// ── Rehearsed creates (`dry_run`) ────────────────────────────────────────────

export interface DryRunNestedRow {
  index: number
  ok: boolean
  data?: Record<string, unknown> | null
  status?: number
  error?: string
  code?: string
}

/** What a create WOULD do. Nothing is stored and no number is taken. */
export interface DryRunReport {
  dry_run: true
  ok: boolean
  /** The status the real request would answer. */
  status: number
  would: 'create' | 'update' | null
  /** The record as it would be stored (`id` is not reserved, so it is null). */
  data: Record<string, unknown> | null
  /** The record a natural key matched, and the keys that matched it. */
  matched_id?: string | number
  keys?: string[]
  /** would = update: the stored fields the payload would change. */
  changes?: Array<{ field: string; from: unknown; to: unknown }>
  /** Fields the server set that the caller did not send. */
  filled: string[]
  /** Keys of the payload that are stored nowhere. */
  ignored: string[]
  /** Many-to-many links the payload would add, per alias. */
  links: Record<string, Array<string | number>>
  /** Child rows the payload would create, per alias. */
  nested: Record<string, DryRunNestedRow[]>
  notes: string[]
  error?: string
  code?: string
  violations?: unknown
  fields?: unknown
}

const dryReports = new WeakSet<object>()

function sameStored(a: unknown, b: unknown): boolean {
  const empty = (v: unknown) => v === null || v === undefined || v === ''
  if (empty(a) && empty(b)) return true
  if (empty(a) || empty(b)) return false
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : new Date(String(a)).getTime()
    const tb = b instanceof Date ? b.getTime() : new Date(String(b)).getTime()
    return ta === tb
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    const t = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
    return t(a) === t(b)
  }
  const na = Number(a)
  const nb = Number(b)
  if (String(a).trim() !== '' && String(b).trim() !== '' && !Number.isNaN(na) && !Number.isNaN(nb))
    return na === nb
  return String(a) === String(b)
}

/** What an error would have answered, without the statement. */
export function describeWriteRefusal(err: unknown): {
  status: number
  error: string
  code?: string
  violations?: unknown
  [detail: string]: unknown
} {
  const refusal = describeDbRefusal(err) ?? describeValueRefusal(err)
  if (refusal) return { status: refusal.status, error: refusal.message, code: refusal.code }
  const e = err as {
    statusCode?: number
    message?: string
    code?: unknown
    violations?: unknown
    fields?: unknown
  }
  const status = typeof e?.statusCode === 'number' ? e.statusCode : 500
  const code = typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code) ? e.code : undefined
  const details: Record<string, unknown> = {}
  if (code && status < 500) {
    for (const k of REFUSAL_DETAIL_KEYS) {
      const v = (err as Record<string, unknown>)[k]
      if (v !== undefined && typeof v !== 'function') details[k] = v
    }
  }
  return {
    status,
    error: status >= 500 ? nestedReason(err as Error) : String(e?.message ?? 'failed'),
    ...(code && status < 500 ? { code } : {}),
    ...(e?.violations !== undefined ? { violations: e.violations } : {}),
    ...details
  }
}

/** The details a coded refusal may carry onto the wire (the global error
 *  handler forwards the same set on a real request). */
const REFUSAL_DETAIL_KEYS = [
  'rule',
  'field',
  'fields',
  'parents',
  'value',
  'target',
  'existing_id',
  'max',
  'current',
  'nested',
  'first',
  'scope',
  'keys',
  'meta'
] as const

/**
 * Rehearse a create: contracts, the natural-key match, hooks (told it is a
 * rehearsal), rules, row rules, generated ids, computed fields and validation
 * all run; the insert is tried inside a transaction that is rolled back, so
 * the database's own refusals (a missing linked record, a duplicate, a value
 * too long) are found too. Nothing is stored, no sequence number is taken, no
 * after-hook, notification, webhook or rollup runs.
 *
 * A caller who may not create in the collection, and a collection that does
 * not exist, are refused as they would be for a real create.
 */
export async function rehearseCreate(
  user: User,
  collection: string,
  data: Record<string, unknown>,
  req?: FastifyRequest,
  workspaceId?: string,
  opts?: { insert?: boolean; callerPayload?: boolean; parent?: VirtualParent }
): Promise<DryRunReport> {
  try {
    const out = await createOne(user, collection, structuredClone(data ?? {}), req, workspaceId, {
      dryRun: { insert: opts?.insert !== false, ...(opts?.parent ? { parent: opts.parent } : {}) },
      callerPayload: opts?.callerPayload === true
    })
    if (out && typeof out === 'object' && dryReports.has(out)) return out as DryRunReport
    throw new Error('The rehearsal produced no report')
  } catch (err) {
    if (err instanceof CollectionNotFoundError || err instanceof ForbiddenError) throw err
    return {
      dry_run: true,
      ok: false,
      would: null,
      data: null,
      filled: [],
      ignored: [],
      links: {},
      nested: {},
      notes: [],
      ...describeWriteRefusal(err)
    }
  }
}

/**
 * What a create leaves behind that its return value cannot say: the new id
 * when the creator's own read-back hides the record (a User Scope or row
 * filter excludes it, so createOne returns null), and the alias links that did
 * not land. Pass an empty object as `opts.outcome` and createOne fills it in.
 */
export interface CreateOutcome {
  id?: string | number
  readable?: boolean
  linkFailures?: string[]
  /** The natural key matched an existing record: this "create" updated it. */
  upserted?: boolean
  /** The create named a start step and the record was started there: its `$state`. */
  startState?: Record<string, unknown> | null
  /** The update named a step (services/update-state.ts): what happened to it. */
  state?: import('./update-state.js').StateMoveOutcome
}

const outOfView = new WeakSet<object>()

/**
 * createOne never answers null: a record its writer cannot read back (a User
 * Scope or row filter hides it as written) comes back as `{ id }` alone,
 * marked here. Every caller that reads `.id` off a create — routes, imports,
 * inbound mappings, GraphQL, flows — therefore gets the id of the row it made
 * instead of crashing or reporting "failed" for a row that exists (a retry
 * then made it twice). `isOutOfView` tells the two apart.
 */
function markOutOfView(id: string | number): Record<string, unknown> {
  const stub = { id }
  outOfView.add(stub)
  return stub
}

/** True for createOne's `{ id }` stand-in for a row its writer cannot read. */
export function isOutOfView(item: unknown): boolean {
  return !!item && typeof item === 'object' && outOfView.has(item as object)
}

/** createOne, plus the new record's id even when the creator cannot read it
 *  back, and the links that did not land — for every route that answers a
 *  create (a null read-back must never turn into "failed" or a crash). */
export async function createOneReported(
  user: User,
  collection: string,
  data: Record<string, unknown>,
  req?: FastifyRequest,
  workspaceId?: string,
  opts?: { startState?: unknown }
): Promise<{
  item: Record<string, unknown> | null
  id: string | number | null
  readable: boolean
  linkFailures: string[]
  upserted: boolean
  /** The record was started in the step the create named: its `$state`. */
  startState?: Record<string, unknown> | null
}> {
  const outcome: CreateOutcome = {}
  const item = (await createOne(user, collection, data, req, workspaceId, {
    outcome,
    scopeGuard: true,
    callerPayload: true,
    ...(opts?.startState !== undefined ? { startState: opts.startState } : {})
  })) as Record<string, unknown> | null
  const hidden = item == null || isOutOfView(item)
  const id = (item?.id as string | number | undefined) ?? outcome.id ?? null
  return {
    item: hidden ? null : item,
    id,
    readable: !hidden,
    linkFailures: outcome.linkFailures ?? [],
    upserted: outcome.upserted === true,
    startState: outcome.startState ?? null
  }
}

export async function createOne(
  user: User,
  collection: string,
  data: Record<string, unknown>,
  req?: FastifyRequest,
  workspaceId?: string,
  opts?: {
    skipRollupRecalc?: boolean
    /** `parent`: a nested child's parent as it would be stored (it does not exist yet). */
    dryRun?: { insert: boolean; parent?: VirtualParent }
    outcome?: CreateOutcome
    /** Judge this create with the create scope guard (create-scope-guard.ts). */
    scopeGuard?: boolean
    /** The payload is the caller's own (write routes): read-only fields are dropped too. */
    callerPayload?: boolean
    /** Start the record's pipeline in this step (state key or id) — GraphQL `start_state`.
     *  The payload's own `$start_state` is the same thing (services/start-state.ts). */
    startState?: unknown
  }
) {
  // A partner caller creates only child rows its view allows, under a parent its organisation
  // holds at least `reply` on, owned by its organisation whatever the body says
  // (partnerCreateValues); the read-back below is readOne, behind the wall.
  const partner = await partnerSideOf(user, req)
  let partnerOwner: { field: string; value: string } | null = null
  if (partner) {
    // A partner never rehearses a write (as on updates, updateOne): NOT_ALLOWED before anything
    // is read.
    if (opts?.dryRun) throw new PartnerRefusal('NOT_ALLOWED')
    const { caller, view } = await partnerViewOn(partner, collection)
    data = await partnerCreateValues(caller, view, data)
    // Scalars only, never the sharing field or a relation list, M2O targets the org can see.
    // The owner field is core's own value, not the partner's.
    const owner = view.ownerField?.toLowerCase()
    await assertPartnerWriteValues(
      caller,
      view,
      Object.fromEntries(Object.entries(data).filter(([k]) => k.toLowerCase() !== owner))
    )
    if (view.ownerField) partnerOwner = { field: view.ownerField, value: caller.orgItemId }
  }
  // The start step is never a column: off the payload before anything reads it.
  const payloadStartState = takeStartState(data)
  let startStateValue = normalizeStartState(
    opts?.startState !== undefined && opts.startState !== null ? opts.startState : payloadStartState
  )
  await assertServable(user, collection, 'create')
  const dry = opts?.dryRun ?? null
  const col = await getCollection(collection)
  if (!col) throw new CollectionNotFoundError(collection)
  // A registered collection with no table (a virtual one, a dropped table) is a 404 like its
  // reads — the insert reached the database and came back a 500 "relation does not exist".
  if (await tableIsMissing(collection)) throw new CollectionTableMissingError(collection)
  // Contract check on the RAW caller payload, before rules/computed passes
  // reshape it — the contract judges what the integration actually sent.
  await enforceContracts(collection, user?.id, data, 'create')
  // Creator, stamps, read-only and unlisted fields are the server's — dropped
  // before the nested sets and the caller's field list are read off the payload.
  await dropServerSetFields(user, collection, data, 'create', req, opts?.callerPayload === true)
  // The owner is the server's to set for a partner, even where the field is read-only.
  if (partnerOwner) data[partnerOwner.field] = partnerOwner.value
  if (opts?.callerPayload) await trimSingleLineInputs(collection, data)
  // Nested child sets leave the payload BEFORE anything reads it as columns.
  let nestedWrites = await extractAliasO2MWrites(collection, data)
  data = await coerceRelationObjects(collection, data)
  let aliasWrites = await extractAliasM2MWrites(collection, data)
  // The fields the CALLER explicitly sent, captured before any rule, autofill
  // or computed pass mutates the payload — explicit values always win over
  // layout autofill, and validation only ever judges what the caller wrote.
  const callerFields = new Set(Object.keys(data))
  callerFields.delete('_change_reason')
  // A create may carry a provenance note the same way an update carries a
  // change reason ("import:Bid Import:<file>") — stripped before any column
  // write, stored on the activity row so history can say where a line came from.
  let createReason =
    typeof (data as Record<string, unknown>)._change_reason === 'string'
      ? String((data as Record<string, unknown>)._change_reason).trim()
      : ''
  delete (data as Record<string, unknown>)._change_reason

  const allowed = await can(user, 'create', collection)
  if (!allowed) throw new ForbiddenError()
  // A new child row of a record waiting on someone else (edit-lock.ts).
  if (!dry) await assertNotEditLocked(user, collection, { payload: data }, req)
  // A start step is judged before anything is written (and before the hooks,
  // which may write on the caller's behalf): a refusal leaves no record behind.
  let startTarget: StartStateTarget | null = startStateValue
    ? await resolveStartState({ user, collection, req, value: startStateValue })
    : null

  // Natural-key upsert: when the collection declares upsert_keys and a row
  // already matches every key in this payload, the create becomes an update
  // of that row — the collection stays one-row-per-key no matter which client
  // writes (form grid, REST, GraphQL integration). Judged on the caller's raw
  // payload; the update path applies its own permission/RLS/hook contract.
  // A partner's create is always a create: the natural-key lookup reads without the wall, so
  // matching another organisation's row would tell the partner it exists.
  const upsertTarget = partner
    ? null
    : await findUpsertTarget(collection, col as { upsert_keys?: string | null }, data)
  if (upsertTarget != null && dry) {
    if (!(await can(user, 'update', collection))) throw new ForbiddenError()
    // A rehearsal echoes the matched row only as the caller reads it — a
    // natural key never reaches past a User Scope, row filter or field list.
    // (The real path's updateOne applies the same gates to the write.)
    const current = (await readOne(
      user,
      collection,
      upsertTarget,
      workspaceId,
      undefined,
      req
    )) as Record<string, unknown> | null
    if (!current) throw new ItemNotFoundError()
    const cols = await getActualColumns(collection)
    const sent = filterToActualColumns(data, cols)
    const changes = Object.entries(sent)
      .filter(([k, v]) => k !== 'id' && !sameStored(current[k], v))
      .map(([field, to]) => ({ field, from: current[field] ?? null, to }))
    const report: DryRunReport = {
      dry_run: true,
      ok: true,
      status: 201,
      would: 'update',
      data: { ...current, ...Object.fromEntries(changes.map((c) => [c.field, c.to])) },
      matched_id: upsertTarget,
      keys: upsertKeysOf(col as { upsert_keys?: string | null }),
      changes,
      filled: [],
      ignored: Object.keys(data).filter((k) => !cols.has(k) && k !== '_change_reason'),
      links: Object.fromEntries(aliasWrites.map((w) => [w.field, w.ids])),
      nested: {},
      notes: [
        'The natural key matched an existing record, so the create would update it. The update was not rehearsed: rules and validation of the update did not run.'
      ]
    }
    dryReports.add(report)
    return report
  }
  if (upsertTarget != null) {
    // A create-shaped write cannot carry a human change reason (the caller
    // did not know it was editing), so the change-reason requirement takes a
    // stated default rather than rejecting the write with a 422.
    const patch =
      '_change_reason' in data
        ? data
        : { ...data, _change_reason: 'Natural-key upsert (create matched an existing record)' }
    const updated = await updateOne(user, collection, upsertTarget, patch, req, workspaceId)
    if (opts?.outcome) {
      opts.outcome.id = upsertTarget
      opts.outcome.readable = updated != null
      opts.outcome.upserted = true
    }
    const answer = (updated as Record<string, unknown> | null) ?? markOutOfView(upsertTarget)
    upsertMarks.set(answer, {
      matched_id: upsertTarget,
      keys: upsertKeysOf(col as { upsert_keys?: string | null })
    })
    return answer
  }

  // Change reason on CREATE (config on_create): judged on the caller's raw
  // payload, same as the update path — only fields the caller wrote count.
  const crCreateConfig = parseChangeReasonConfig(
    (col as unknown as { change_reason_config?: string | null }).change_reason_config
  )
  // The throw waits until the before hooks have run: an extension hook may
  // supply the reason on the caller's behalf (an integration that cannot
  // send one — e.g. a GraphQL integration's creates), which is a stated provenance, not a
  // bypass. Flagged fields are still judged on what the CALLER wrote.
  const createFlagged =
    crCreateConfig?.on_create && !createReason
      ? crCreateConfig.fields.filter(
          (f) =>
            callerFields.has(f) &&
            (data as Record<string, unknown>)[f] != null &&
            (data as Record<string, unknown>)[f] !== ''
        )
      : []

  // Workspace item quota — checked against the active workspace (default when unscoped)
  const quotaWorkspace = workspaceId ?? (await fetchDefaultWorkspaceId())
  const quota = await checkQuota(quotaWorkspace, 'items')
  if (!quota.allowed) {
    throw new QuotaExceededError('items', quota.current, quota.limit as number)
  }

  const ctx = {
    collection,
    action: 'create' as const,
    payload: data,
    user,
    database: db,
    req,
    // A before-hook may name the start step (`payload.$start_state`) — an
    // integration whose own payload says where the record stands.
    acceptsStartState: true,
    // The child rows riding this create (read-only copy; HookContext.nested).
    ...(nestedWrites.length
      ? {
          nested: Object.fromEntries(
            nestedWrites.map((w) => [
              w.field,
              { collection: w.collection, rows: w.rows.map((r) => ({ ...r })) }
            ])
          )
        }
      : {}),
    ...(dry ? { dryRun: true } : {})
  }
  await hooks.trigger('before', ctx)
  {
    const hookedPayload = ctx.payload as Record<string, unknown>
    const soft = takeStartStateSoft(hookedPayload)
    let hooked: string | null = null
    try {
      hooked = normalizeStartState(takeStartState(hookedPayload))
      if (hooked && hooked !== startStateValue) {
        startTarget = await resolveStartState({ user, collection, req, value: hooked })
        startStateValue = hooked
      }
    } catch (err) {
      // A hook's soft step the gate refuses: the record starts as it always did.
      if (!soft || !(err instanceof StartStateRefusal)) throw err
      console.warn(
        `[start-state] ${collection}: a hook named start step "${hooked ?? '?'}", refused (${err.code}); created in the usual step`
      )
    }
  }
  // Values the linked records supply (the form copies them when the link is
  // picked). After the hooks, which may set the link; before the rules, which
  // may read what was copied.
  await applyCrossRecordDefaults({
    collection,
    payload: ctx.payload as Record<string, unknown>,
    callerFields,
    user
  })
  // A before-hook may ADD or change alias M2M links (an extension deriving a
  // record's regions from its location) — re-read them off the hooked
  // payload; the first pass already normalised the caller's own to id arrays,
  // so this is idempotent for everything the caller sent.
  aliasWrites = await extractAliasM2MWrites(collection, ctx.payload as Record<string, unknown>)
  nestedWrites = mergeO2MWrites(
    nestedWrites,
    await extractAliasO2MWrites(collection, ctx.payload as Record<string, unknown>)
  )

  if (typeof (ctx.payload as Record<string, unknown>)._change_reason === 'string') {
    if (!createReason)
      createReason = String((ctx.payload as Record<string, unknown>)._change_reason).trim()
    delete (ctx.payload as Record<string, unknown>)._change_reason
  }
  if (crCreateConfig && createFlagged.length > 0 && !createReason)
    throw new ChangeReasonRequiredError(
      createFlagged,
      crCreateConfig,
      data as Record<string, unknown>
    )

  // before_create rules — may mutate the payload (e.g. set_field)
  await evaluateRules(collection, 'before_create', ctx.payload)

  // Field rules — apply inline field defaults based on other field values
  await applyFieldRules(collection, ctx.payload, undefined, { callerFields })

  // Layout row-rule autofill — the grid rules the admin form runs per row
  // (derived category from the picked item, task precedence chain, line type
  // from the parent's type) now apply to API creates too. Fills only fields
  // the caller left out; never throws.
  // Locked child-row fields (layout 'lock' row rules) are never caller-set —
  // drop them first so the autofill below owns their value.
  await applyRowLocksOnWrite(
    collection,
    ctx.payload,
    callerFields,
    null,
    req?.isAdmin ?? false,
    dry?.parent
  )
  await applyRowRulesOnCreate(collection, ctx.payload, callerFields, dry?.parent)

  // Datetime auto-fields — on_create: 'now' sets the field to current timestamp
  await applyDatetimeAutoFields(collection, ctx.payload, 'on_create')

  // Audit specials — fields declared `user-created` / `date-created` get the
  // acting user and the current time unless the caller set them explicitly.
  await applyAuditSpecials(collection, ctx.payload, user, 'create', callerFields)

  // Auto-ID generation — fill any auto_id fields not explicitly provided
  await applyAutoIdsExt(db, collection, ctx.payload, dry ? { peek: true } : undefined)

  // Write-time computed fields — evaluated after auto-IDs so formula can reference them
  // For create, the payload itself is the full context
  await applyWriteComputedFields(collection, ctx.payload, ctx.payload)

  // Field validation rules — 400 {code: VALIDATION_RULE_FAILED} on the first
  // caller-provided value that violates its field's rules. Runs after every
  // transform so it judges what will actually be written.
  await enforceValidationRules(collection, ctx.payload, callerFields)

  // Stamp the active workspace on the row when the table is workspace-aware.
  // Admins may override via an explicit workspace_id in the payload.
  if (workspaceId && (await workspaceColumnExists(collection))) {
    const isAdmin = req?.isAdmin ?? false
    if (ctx.payload[WORKSPACE_COLUMN] == null || !isAdmin) {
      ctx.payload[WORKSPACE_COLUMN] = workspaceId
    }
  }

  // Limits of the relation this row belongs to (unique rows per parent, links
  // per record), where the relation says they bind every writer.
  await enforceRelationLimits(collection, ctx.payload as Record<string, unknown>)
  // Values the field's picker would not offer for this record, where the
  // field says its picker rules bind every writer.
  await enforcePickerRules({
    collection,
    row: ctx.payload as Record<string, unknown>,
    callerFields,
    user,
    isAdmin: req?.isAdmin ?? false
  })
  // Exact copies of an existing record's label, where the collection blocks them
  // (`browser_config.duplicate_check.block_exact`); a no-op everywhere else.
  {
    const bc = (col as { browser_config?: unknown }).browser_config
    if (bc != null && JSON.stringify(bc).includes('block_exact')) {
      const { enforceDuplicateBlock } = await import('./duplicate-check.js')
      await enforceDuplicateBlock(user, collection, ctx.payload as Record<string, unknown>, bc)
    }
  }

  // Encrypt configured encrypted fields just before write
  const securedPayload = await encryptItemFields(collection, ctx.payload)

  const actualCols = await getActualColumns(collection)
  await dropComputedColumns(collection, securedPayload)
  await assertNumbersFit(collection, securedPayload)
  await assertStringsFit(collection, securedPayload)
  fitOffsetTimestamps(securedPayload, await columnShapes(collection))
  if (sqlDialect(db) === 'sqlite')
    fitSqliteWriteValues(securedPayload, await columnShapes(collection))
  await assertLinkedFilesReadable(collection, securedPayload, callerFields, req)
  await (await import('./file-access.js')).assertEmbeddedFilesReadable(
    collection,
    ctx.payload as Record<string, unknown>,
    req
  )
  if (dry) {
    const writable = filterToActualColumns(securedPayload, actualCols)
    const notes: string[] = []
    let storedRow: Record<string, unknown> | null = null
    if (dry.insert && !/^nivaro_|^directus_/i.test(collection)) {
      // The database's own word on the row: tried, read back, rolled back.
      const trx = await db.transaction()
      try {
        // insertReturningRow: MySQL has no RETURNING (the row is read back inside the trx).
        storedRow = ((await withTriggerSafeReturning(collection, (opts) =>
          insertReturningRow(trx, collection, writable, 'id', opts)
        )) ?? null) as Record<string, unknown> | null
      } finally {
        await trx.rollback().catch(() => {})
      }
    } else {
      notes.push('The insert itself was not tried, so refusals of the database are not covered.')
    }
    const plain = ctx.payload as Record<string, unknown>
    const would: Record<string, unknown> = { ...(storedRow ?? {}) }
    for (const k of Object.keys(writable)) would[k] = plain[k]
    if (!callerFields.has('id')) would.id = null
    const nested: Record<string, DryRunNestedRow[]> = {}
    for (const w of nestedWrites) {
      const list: DryRunNestedRow[] = []
      for (let i = 0; i < w.rows.length; i++) {
        const { [w.fk]: _parent, ...row } = w.rows[i]
        try {
          // The parent as it would be stored: row rules that read it (and
          // the lock rules that drop a value this caller may not set) judge
          // the child exactly as the real create will (army 11 f4 M3).
          const r = await rehearseCreate(user, w.collection, row, req, workspaceId, {
            insert: false,
            callerPayload: opts?.callerPayload === true,
            parent: { collection, row: { ...would } }
          })
          list.push({
            index: i,
            ok: r.ok,
            data: r.data,
            ...(r.ok ? {} : { status: r.status, error: r.error, code: r.code })
          })
        } catch (err) {
          const d = describeWriteRefusal(err)
          list.push({
            index: i,
            ok: false,
            status: err instanceof ForbiddenError ? 403 : d.status,
            error: err instanceof ForbiddenError ? 'Forbidden' : d.error,
            code: d.code
          })
        }
      }
      nested[w.field] = list
    }
    if (nestedWrites.length > 0)
      notes.push(
        'Child rows were checked against the parent as it would be stored; hooks that read the stored parent record did not run for them.'
      )
    if (nestedWrites.some((w) => w.moves.length > 0))
      notes.push(
        'Rows to move onto the new record were not rehearsed: a move is judged when it runs.'
      )
    const childFailed = Object.values(nested).some((l) => l.some((r) => !r.ok))
    const filled = Object.keys(writable).filter(
      (k) => !callerFields.has(k) && plain[k] !== null && plain[k] !== undefined
    )
    const known = new Set([
      ...actualCols,
      ...aliasWrites.map((w) => w.field),
      ...nestedWrites.map((w) => w.field)
    ])
    const report: DryRunReport = {
      dry_run: true,
      ok: !childFailed,
      status: childFailed ? 422 : 201,
      would: 'create',
      data: would,
      filled,
      ignored: [...callerFields].filter((k) => !known.has(k)),
      links: Object.fromEntries(aliasWrites.map((w) => [w.field, w.ids])),
      nested,
      notes,
      ...(childFailed
        ? {
            error: 'A child row would be refused, so nothing would be created',
            code: 'NESTED_ROW_REFUSED'
          }
        : {})
    }
    dryReports.add(report)
    return report
  }
  // Everything from the insert on is one unit of work (#793): the outbound
  // effects of this row AND of the child rows it creates wait until the whole
  // create has landed, and are dropped when a child is refused and the parent
  // undone.
  return withUnitOfWork(`create:${collection}`, async () => {
    // A table with a trigger refuses the plain OUTPUT knex compiles `.returning` to.
    // insertReturningId: MySQL has no RETURNING (and reports no id for a uuid its default fills).
    const rows = [
      await withTriggerSafeReturning(collection, (opts) =>
        insertReturningId(
          db,
          collection,
          filterToActualColumns(securedPayload, actualCols),
          'id',
          opts
        )
      )
    ] as unknown[]
    const id = rows[0] as { id: string | number } | string | number
    const returnedId =
      typeof id === 'object' && id !== null ? (id as { id: string | number }).id : id

    // Count the new item against the workspace quota (non-fatal)
    await incrementUsage(quotaWorkspace, 'items').catch(() => {})

    // Alias M2M links BEFORE the read-back — the junction creates recompute any
    // auto-id fields drawing on them, so the response already carries the
    // rendered name/prefix the caller asked for.
    const linkFailures: string[] = []
    await applyAliasM2MWrites(user, returnedId as string | number, aliasWrites, req, linkFailures)

    // Create scope guard (CREATE_SCOPE_GUARD=on, default off): a User-Scoped
    // creator whose new record would be outside their own scope is refused
    // and the row taken back out — checked once the links that usually place
    // it in a scope exist, before child sets, hooks and outbound effects.
    // Only the caller's own record (opts.scopeGuard, set by the write routes):
    // the junction and child rows a create makes on the way are never judged
    // alone — a link written before the Zone link would read as out of scope.
    {
      const guard = await import('./create-scope-guard.js')
      if (opts?.scopeGuard && guard.createScopeGuardOn()) {
        const refusal = await guard.outOfScopeRefusal(
          user,
          !!req?.isAdmin,
          collection,
          returnedId as string | number
        )
        if (refusal) {
          await undoNewParent(collection, returnedId as string | number, aliasWrites)
          throw refusal
        }
      }
    }

    // Nested child sets (lines, forecasts…) — before the read-back so stored
    // rollups over them are already in the response, and before the after-hooks
    // so a failed child set leaves no trace of the parent either.
    if (nestedWrites.length > 0) {
      try {
        await applyAliasO2MWrites(
          user,
          returnedId as string | number,
          nestedWrites,
          req,
          workspaceId,
          true,
          opts?.callerPayload === true,
          collection
        )
      } catch (err) {
        await undoNewParent(collection, returnedId as string | number, aliasWrites)
        throw err
      }
    }

    // The service's own read-back (recorded, hooks): stored values. The caller gets a copy
    // through the read hooks (answerCopy) at the return.
    const result = await readOne(
      user,
      collection,
      returnedId as string | number,
      undefined,
      undefined,
      req,
      { internal: true }
    )
    if (opts?.outcome) {
      opts.outcome.id = returnedId as string | number
      opts.outcome.readable = result != null
      opts.outcome.linkFailures = linkFailures
    }
    // What the create records and broadcasts: the row staff side for a partner (see updateOne,
    // recordedRowOf); the partner's answer stays `result`.
    const recorded = partner
      ? await recordedRowOf(collection, returnedId as string | number, workspaceId)
      : result

    // Recalc any stored rollups this new row contributes to (never throws). Callers
    // that create many rows in one batch (e.g. import execute) can opt out and run
    // one deduped recalc pass of their own after the whole batch commits.
    if (!opts?.skipRollupRecalc) {
      await recalcAffectedRollups(collection, (recorded ?? ctx.payload) as Record<string, unknown>)
    }

    // If this collection is an M2M junction table, recompute any parent auto_id
    // fields whose pattern draws from it (never throws).
    await recomputeJunctionAutoIds(collection, (recorded ?? ctx.payload) as Record<string, unknown>)

    // after_create rules
    await evaluateRules(
      collection,
      'after_create',
      (recorded ?? ctx.payload) as Record<string, unknown>
    )

    // The start step rides the after-hook context: pipeline-autostart starts the
    // instance THERE (in this request) and fills in the instance it wrote.
    const startRun: StartStateRun | undefined = startTarget ? { ...startTarget } : undefined
    await hooks.trigger('after', {
      ...ctx,
      keys: [returnedId as string | number],
      result: recorded,
      changeReason: createReason || undefined,
      ...(startRun ? { startState: startRun } : {})
    })
    if (startRun?.instanceId && opts?.outcome)
      opts.outcome.startState = startedRecordState(startRun)

    // Auto-watch (#400): creators subscribe to their own records when the
    // preference says so — fire-and-forget.
    void deferEffect('auto-watch', () =>
      import('./auto-watch.js')
        .then(({ ensureAutoWatch }) =>
          ensureAutoWatch(user?.id, collection, returnedId as string | number, 'created')
        )
        .catch(() => {})
    )

    void deferEffect('realtime:create', async () => {
      broadcastCollectionUpdate(req?.server?.io, collection, returnedId as string | number, {
        action: 'create'
      })
      await broadcastJunctionParents(req, collection, [
        (recorded ?? ctx.payload) as Record<string, unknown>
      ])
      await announceForeignAspects(collection, returnedId as string | number, [
        { ...(ctx.payload as Record<string, unknown>), ...(recorded ?? {}) }
      ])
    })

    // Hidden from its own writer: the id, never null (see markOutOfView).
    return result
      ? await answerCopy(user, collection, result, returnedId as string | number, req)
      : markOutOfView(returnedId as string | number)
  })
}

/**
 * May this person update THIS record — the gates updateOne applies before it
 * writes: servable, can(update), the tree permission on the item and the
 * update policy's row filter within the workspace. Visibility (readOne) and
 * field-level rules are not judged here. For routes that change something
 * about a record without writing its row (picker exclusions).
 */
export async function canUpdateItem(
  user: User,
  collection: string,
  id: string | number,
  workspaceId?: string,
  /** The request, when there is one: the partner wall is resolved once per request. */
  req?: FastifyRequest
): Promise<boolean> {
  try {
    await assertServable(user, collection, 'update')
    assertRecordId(id)
  } catch {
    return false
  }
  if (!(await can(user, 'update', collection))) return false
  if ((await getTreePermission(user, 'update', collection, id)) === false) return false
  const rowFilter = await getRowFilter(user, 'update', collection)
  const q = db(collection).where({ id }).select('id')
  await applyWorkspaceScope(q, collection, workspaceId)
  if (rowFilter) applyRowFilter(q, rowFilter, user)
  await wallOnSide(q, collection, await partnerSideOf(user, req), 'update')
  ;(await writeScopeFor(user, collection)).apply(q)
  return !!(await q.first())
}

export async function updateOne(
  user: User,
  collection: string,
  id: string | number,
  data: Record<string, unknown>,
  req?: FastifyRequest,
  workspaceId?: string,
  opts?: {
    outcome?: CreateOutcome
    /** The payload is the caller's own (write routes): read-only fields are dropped too. */
    callerPayload?: boolean
    /** Rehearse (#3222): everything up to the write, the UPDATE tried and rolled back, and an
     *  UpdateDryRunReport answered instead of the record. See rehearseUpdate. */
    dryRun?: boolean
    /** Accepting a change proposal (change-proposals.ts): the post-approval (admin-only) edit
     *  lock tier is skipped for this one write — permissions, validation and the approval tier
     *  still judge it. Never set from a request body. */
    skipAdminOnlyLock?: boolean
    /** Move the record to this pipeline step (key or id) — GraphQL `state`. The caller's
     *  payload `$state` is the same thing (services/update-state.ts). Judged before the
     *  write, run through the manual-move path after it; what happened lands on
     *  `outcome.state`. */
    state?: unknown
    /** The note the move carries (`$state_comment`). */
    stateComment?: string | null
    /** This writer takes a step change (`$state`): set only by REST PATCH /items/:c/:id, the
     *  REST batch and bulk item routes and the GraphQL update mutations. Every other writer of
     *  a caller's payload refuses `$state` / `_state` (400 STATE_NOT_ALLOWED_HERE). */
    acceptStateMove?: boolean
  }
) {
  const dry = opts?.dryRun === true
  // A partner caller writes only its view's writable fields — never the owner or parent field,
  // never `$state` — judged on the body as sent, before anything reads it. `_change_reason` and
  // `_base_revision` are notes, never columns.
  const partner = await partnerSideOf(user, req)
  if (partner) {
    const { caller, view } = await partnerViewOn(partner, collection)
    const written = Object.fromEntries(
      Object.entries(data).filter(([k]) => k !== '_change_reason' && k !== '_base_revision')
    )
    assertPartnerWriteKeys(view, Object.keys(written))
    // Scalars only, never the sharing field or a relation list, M2O targets the org can see.
    await assertPartnerWriteValues(caller, view, written)
    // A partner never moves pipeline state here (only through the partner move route), and
    // never rehearses an update.
    if (opts?.state !== undefined || dry) throw new PartnerRefusal('NOT_ALLOWED')
  }
  // A step change is never a column: off the payload before anything reads it. Only the
  // caller's own write (or the GraphQL argument) names one; any other writer's is dropped.
  const stateAsk = await takeStateAsk(collection, data, opts)
  if (partner && stateAsk) throw new PartnerRefusal('NOT_ALLOWED')
  await assertServable(user, collection, 'update')
  assertRecordId(id)
  if (!(await idFitsCollection(collection, id))) throw new ItemNotFoundError()
  takeBodyId(data, id)
  if (stateAsk && !hasFieldsToWrite(data)) {
    // A step change alone: the plan and the judgment (dry run), or the move itself.
    if (dry) return rehearseStepOnly(user, collection, id, stateAsk, req) as never
    return moveRecordStepOnly(user, collection, id, stateAsk, req, workspaceId, opts?.outcome)
  }
  await enforceContracts(collection, user?.id, data, 'update')
  // A total the server sums from the row as stored (services/sum-into.ts, R1): kept out of
  // the mid-air check, then written like any caller field (every lock and rule judges it).
  let sumInto = takeSumInto(data)
  if (sumInto) delete data[sumInto.field]
  // Creator, stamps, read-only and unlisted fields are the server's (see createOne).
  await dropServerSetFields(user, collection, data, 'update', req, opts?.callerPayload === true, [
    id
  ])
  if (sumInto) {
    // Only a page's record-grid total, and only where the caller could write the total and
    // every month themselves (field policy, read-only, admin-only): else no total at all.
    const probe: Record<string, unknown> = { [sumInto.field]: 0 }
    await dropServerSetFields(
      user,
      collection,
      probe,
      'update',
      req,
      opts?.callerPayload === true,
      [id]
    )
    const scoped = !!req && !req.isAdmin
    const writable = scoped ? await getAllowedFields(user, 'update', collection) : null
    // Every month it sums must also be READABLE: a readable total over hidden months would
    // reveal them (total minus the visible parts).
    const readable = scoped ? await getAllowedFields(user, 'read', collection) : null
    if (
      !(sumInto.field in probe) ||
      !sumFieldsWritable(sumInto, writable) ||
      !sumInputsReadable(sumInto, readable) ||
      !(await isConfiguredGridTotal(sumInto, collection))
    )
      sumInto = null
  }
  if (opts?.callerPayload) await trimSingleLineInputs(collection, data)
  let nestedWrites = await extractAliasO2MWrites(collection, data)
  data = await coerceRelationObjects(collection, data)
  let aliasWrites = await extractAliasM2MWrites(collection, data)
  const col = await getCollection(collection)
  if (!col) throw new CollectionNotFoundError(collection)

  const allowed = await can(user, 'update', collection)
  if (!allowed) throw new ForbiddenError()
  // Row-level security + User Scopes — a record the caller cannot reach is a
  // 404 before anything reads it or any hook runs; both also bind the
  // previousData read and the UPDATE itself below.
  const rowFilter = await getRowFilter(user, 'update', collection)
  const writeScope = await writeScopeFor(user, collection)
  await assertWritableRow(collection, id, user, writeScope, rowFilter, workspaceId, partner)
  // The named step: where it is, which moves reach it (refusals here write nothing).
  const statePlan = stateAsk ? await planStepChange(user, collection, id, stateAsk, req) : null

  // The fields the caller explicitly sent — validation only judges these.
  const callerFields = new Set(Object.keys(data))
  callerFields.delete('_change_reason')
  callerFields.delete('_base_revision')

  // Change reason rides the payload as a virtual `_change_reason` key — strip
  // it before anything downstream sees it (it must never reach a column write)
  let changeReason =
    typeof (data as Record<string, unknown>)._change_reason === 'string'
      ? String((data as Record<string, unknown>)._change_reason).trim()
      : ''
  delete (data as Record<string, unknown>)._change_reason

  // Mid-air collision detection: the client says which revision its draft was
  // BASED on (_base_revision, a capability opt-in — callers that never send it
  // are unaffected). If someone else's save produced newer revisions touching
  // any of the SAME fields this payload writes, 409 with the conflicts named —
  // silent last-write-wins is data loss nobody notices. Per-collection
  // toggleable; edits to disjoint fields merge without complaint.
  const baseRevisionRaw = (data as Record<string, unknown>)._base_revision
  delete (data as Record<string, unknown>)._base_revision
  const baseRevision = Number(baseRevisionRaw)
  if (
    Number.isFinite(baseRevision) &&
    baseRevision > 0 &&
    (col as { collision_detection?: boolean | number }).collision_detection !== false &&
    (col as { collision_detection?: boolean | number }).collision_detection !== 0
  ) {
    const newer = (await db('nivaro_revisions')
      .where({ collection, item: String(id) })
      .where('id', '>', baseRevision)
      .orderBy('id', 'asc')
      .limit(50)
      .select('id', 'delta', 'data')) as Array<{
      id: number
      delta: string | null
      data: string | null
    }>
    if (newer.length > 0) {
      const theirFields = new Set<string>()
      for (const r of newer) {
        try {
          const delta = r.delta ? (JSON.parse(r.delta) as Record<string, unknown>) : null
          for (const k of Object.keys(delta ?? {})) theirFields.add(k)
        } catch {
          // unparseable delta — treat conservatively as touching nothing
        }
      }
      const touched = [...callerFields].filter((f) => theirFields.has(f))
      const currentRow =
        touched.length > 0
          ? ((await db(collection).where({ id }).first()) as Record<string, unknown> | undefined)
          : undefined
      // A field the newer save left holding exactly what this payload writes is no conflict
      // (army 5 b01-N1: a double-clicked Save collided with itself, Theirs == Mine).
      const overlap = touched.filter(
        (f) => !currentRow || !(f in currentRow) || !sameStoredValue(currentRow[f], data[f])
      )
      if (overlap.length > 0) {
        const err = new Error(
          `Someone else changed ${overlap.join(', ')} since you loaded this record`
        ) as Error & {
          statusCode: number
          code: string
          conflicts: Array<{ field: string; current_value: unknown }>
          latest_revision: number
        }
        err.statusCode = 409
        err.code = 'MIDAIR_COLLISION'
        err.conflicts = overlap.map((f) => ({ field: f, current_value: currentRow?.[f] ?? null }))
        err.latest_revision = newer[newer.length - 1].id
        throw err
      }
    }
  }

  // The grid total joins the write HERE — after the mid-air check, before the edit lock, the
  // change reason, row/section locks and validation, which judge it like any written field.
  if (sumInto) {
    const stored = (await db(collection).where({ id }).first()) as
      | Record<string, unknown>
      | undefined
    data[sumInto.field] = sumOver(sumInto.of, data, stored)
    callerFields.add(sumInto.field)
  }

  // Tree permissions — restriction only: an explicit deny on the item or its
  // nearest matching ancestor blocks the update; null/true changes nothing.
  const treeAllow = await getTreePermission(user, 'update', collection, id)
  if (treeAllow === false) throw new ForbiddenError()
  // While the record (or its parent) waits on someone, only its creator, the
  // step's owners and admins may change it (edit-lock.ts).
  await assertNotEditLocked(
    user,
    collection,
    {
      ids: [id],
      payload: data,
      aliasFields: [...nestedWrites.map((w) => w.field), ...aliasWrites.map((w) => w.field)]
    },
    req,
    opts?.skipAdminOnlyLock ? { adminOnlyTier: false } : {}
  )

  const ctx = {
    collection,
    action: 'update' as const,
    keys: [id],
    payload: data,
    user,
    database: db,
    req,
    ...(dry ? { dryRun: true } : {})
  }
  // Before-hooks see the change reason the caller (or the natural-key upsert
  // branch) supplied and may REPLACE it — an extension speaking for an
  // integration names the real writer instead of a generic default — or
  // supply one where the caller could not. Re-injected for the hooks only;
  // stripped again right after so it never reaches a column write.
  if (changeReason) (ctx.payload as Record<string, unknown>)._change_reason = changeReason
  await span('hooks:before-update', () => hooks.trigger('before', ctx))
  // Same as createOne: a before-hook may add alias M2M links.
  aliasWrites = await extractAliasM2MWrites(collection, ctx.payload as Record<string, unknown>)
  nestedWrites = mergeO2MWrites(
    nestedWrites,
    await extractAliasO2MWrites(collection, ctx.payload as Record<string, unknown>)
  )
  if (typeof (ctx.payload as Record<string, unknown>)._change_reason === 'string') {
    changeReason = String((ctx.payload as Record<string, unknown>)._change_reason).trim()
  }
  delete (ctx.payload as Record<string, unknown>)._change_reason

  const prevQ = db(collection).where({ id }).select('*')
  await applyWorkspaceScope(prevQ, collection, workspaceId)
  if (rowFilter) applyRowFilter(prevQ, rowFilter, user)
  await wallOnSide(prevQ, collection, partner, 'update')
  writeScope.apply(prevQ)
  const previousData = (await prevQ.first()) as Record<string, unknown> | undefined

  // Cross-workspace, row-filtered-out, out-of-scope or missing row → 404 when scoping is active
  if (!previousData) {
    if (rowFilter || writeScope.restricts || partner) throw new ItemNotFoundError()
    if (workspaceId && (await workspaceColumnExists(collection))) {
      throw new ItemNotFoundError()
    }
  }

  // Change-reason enforcement — judged on the CALLER's payload before rules or
  // computed fields mutate it, so machine-derived writes to flagged fields
  // never demand a justification, only fields the caller explicitly changed.
  const crConfig = parseChangeReasonConfig(
    (col as unknown as { change_reason_config?: string | null }).change_reason_config
  )
  if (crConfig && !changeReason && previousData) {
    const flaggedChanged = crConfig.fields.filter(
      (f) =>
        f in (data as Record<string, unknown>) &&
        String((data as Record<string, unknown>)[f] ?? '') !== String(previousData[f] ?? '')
    )
    if (flaggedChanged.length > 0)
      throw new ChangeReasonRequiredError(flaggedChanged, crConfig, previousData)
  }

  // Values the linked records supply, when the write changes the link.
  if (previousData) {
    const filledByLink = await span('cross-record-defaults', () =>
      applyCrossRecordDefaults({
        collection,
        payload: ctx.payload as Record<string, unknown>,
        callerFields,
        user,
        previous: previousData,
        id
      })
    )
    if (filledByLink.length > 0) {
      aliasWrites = await extractAliasM2MWrites(collection, ctx.payload as Record<string, unknown>)
    }
  }

  // before_update rules — may mutate the payload (e.g. set_field)
  await span('rules:before-update', () =>
    evaluateRules(collection, 'before_update', ctx.payload, previousData)
  )

  // Field rules — apply inline field defaults based on other field values
  await span('field-rules', () =>
    applyFieldRules(collection, ctx.payload, undefined, {
      callerFields,
      previous: previousData ?? null
    })
  )
  await span('row-locks', () =>
    applyRowLocksOnWrite(
      collection,
      ctx.payload,
      callerFields,
      previousData ?? null,
      req?.isAdmin ?? false
    )
  )
  // #25 — a layout section locked for the caller's role: its fields are
  // read-only on the form and dropped here (admins exempt).
  if (!req?.isAdmin) {
    await span('section-locks', () =>
      applySectionLocks(collection, ctx.payload, user.role ?? null, false)
    )
  }
  // Layout row rules flagged on_update re-derive their targets when the PATCH
  // changed one of their triggers (caller-sent targets still win).
  // rt9 #10: why stored values re-derive in this write (noted once the write lands).
  const derivedNotes: DerivedNote[] = []
  await span('row-rules:update', () =>
    applyRowRulesOnUpdate(collection, ctx.payload, callerFields, previousData ?? null, derivedNotes)
  )

  // Datetime auto-fields — on_update: 'now' sets the field to current timestamp
  await applyDatetimeAutoFields(collection, ctx.payload, 'on_update')

  // Still written after every lock: summed again over what this write will really store.
  if (sumInto && sumInto.field in ctx.payload)
    ctx.payload[sumInto.field] = sumOver(sumInto.of, ctx.payload, previousData)

  // Write-time computed fields — merge previous data as context so formula can read existing fields
  const writeCtx = { ...(previousData ?? {}), ...ctx.payload }
  await span('computed-fields:write', () =>
    applyWriteComputedFields(collection, ctx.payload, writeCtx, {
      previous: previousData ?? null,
      derived: derivedNotes
    })
  )

  // Field validation rules on the caller's fields (see createOne), judged on
  // the row as it will be stored — a cross-field rule reads the stored other.
  await enforceValidationRules(collection, ctx.payload, callerFields, previousData ?? null)

  // Limits of the relation this row belongs to, judged on the row as it
  // would be stored and only when the write touches what the limit reads.
  if (previousData) {
    const touched = new Set(
      Object.keys(ctx.payload).filter(
        (k) => String(previousData[k] ?? '') !== String(ctx.payload[k] ?? '')
      )
    )
    if (touched.size > 0) await enforceRelationLimits(collection, writeCtx, id, touched)
    await enforcePickerRules({
      collection,
      row: writeCtx,
      callerFields,
      id,
      user,
      isAdmin: req?.isAdmin ?? false
    })
  }

  // Auto-ID prefix recompute — if a relation an auto_id pattern depends on
  // just changed (e.g. re-parenting to a different project), re-render the
  // prefix while preserving the existing sequence suffix. Skips fields the
  // caller explicitly set and fields whose relation inputs didn't change.
  for (const { field, config } of await autoIdFieldsFor(db, collection)) {
    if (field in ctx.payload) continue // explicit value provided — don't override

    let parsed: ReturnType<typeof parseAutoIdPattern> | null
    try {
      parsed = parseAutoIdPattern(resolveAutoIdPattern(config, writeCtx))
    } catch {
      continue
    }

    const firstSegs = parsed.tokens.filter((t) => t.kind === 'relation').map((t) => t.path[0])
    const variantFlip = autoIdVariantFields(config).some((f) => f in ctx.payload)
    if (!variantFlip && !firstSegs.some((seg) => seg in ctx.payload)) continue

    const newVal = await recomputeAutoIdPrefix(db, collection, field, config, id, writeCtx)
    if (newVal != null && newVal !== previousData?.[field]) {
      ctx.payload[field] = newVal
    }
  }

  // Encrypt configured encrypted fields just before write
  const securedPayload = await encryptItemFields(collection, ctx.payload)

  const actualCols = await getActualColumns(collection)
  await dropComputedColumns(collection, securedPayload)
  await assertNumbersFit(collection, securedPayload)
  await assertStringsFit(collection, securedPayload)
  fitOffsetTimestamps(securedPayload, await columnShapes(collection))
  if (sqlDialect(db) === 'sqlite')
    fitSqliteWriteValues(securedPayload, await columnShapes(collection))
  await assertLinkedFilesReadable(collection, securedPayload, callerFields, req, previousData)
  await (await import('./file-access.js')).assertEmbeddedFilesReadable(
    collection,
    ctx.payload as Record<string, unknown>,
    req,
    previousData
  )
  const columnPayload = filterToActualColumns(securedPayload, actualCols)
  // Update guards (services/update-guards.ts, EFP prod 2026-11-17): the caller's
  // own write may not empty a required field (an M2M alias included) nor take a
  // record they can see out of their own User Scope. Judged on the record as it
  // will be stored, BEFORE the UPDATE and the junction writes — a refusal
  // leaves it untouched. UPDATE_REQUIRED_GUARD / UPDATE_SCOPE_GUARD=off.
  if (opts?.callerPayload === true) {
    await (await import('./update-guards.js')).assertUpdateKeepsRecord({
      user,
      isAdmin: !!req?.isAdmin,
      collection,
      id,
      callerFields,
      columnPayload,
      previous: previousData ?? null,
      linkWrites: aliasWrites
    })
  }
  // The step change is judged HERE, as the caller, on the record as this write will store
  // it — after every rule, lock and guard above, before anything is written. A refusal
  // refuses the whole update.
  const stateMove =
    statePlan && stateAsk && !statePlan.plan.noop
      ? await statePlan.us.judgeStateMove(statePlan.plan, {
          user,
          isAdmin: statePlan.isAdmin,
          req,
          comment: stateAsk.comment,
          pending: Object.fromEntries(
            Object.entries(ctx.payload as Record<string, unknown>).filter(([k]) =>
              actualCols.has(k)
            )
          ),
          pendingLinks: statePlan.us.pendingLinksOf(aliasWrites),
          nestedWrites: nestedWrites.length > 0,
          ...(req?.log ? { log: req.log } : {})
        })
      : null
  if (dry) {
    const report = await reportUpdateRehearsal({
      user,
      collection,
      id,
      req,
      workspaceId,
      plain: ctx.payload as Record<string, unknown>,
      columnPayload,
      actualCols,
      callerFields,
      previousData: previousData ?? null,
      aliasWrites,
      nestedWrites,
      changeReason,
      applyScopes: async (q) => {
        await applyWorkspaceScope(q, collection, workspaceId)
        if (rowFilter) applyRowFilter(q, rowFilter, user)
        await wallOnSide(q, collection, partner, 'update')
        writeScope.apply(q)
      },
      callerPayload: opts?.callerPayload === true
    })
    if (statePlan)
      report.state = statePlan.plan.noop
        ? { would_move: false, ...statePlan.us.alreadyThere(statePlan.plan) }
        : {
            would_move: true,
            target: { key: statePlan.plan.target.key, label: statePlan.plan.target.label },
            ...(stateMove
              ? { transition: { id: String(stateMove.id), label: stateMove.label } }
              : {})
          }
    dryReports.add(report)
    return report as unknown as Awaited<ReturnType<typeof readOne>>
  }
  // A payload of only alias/virtual fields (e.g. an M2A alias like
  // internal_contact) leaves nothing to write — knex throws on an empty
  // .update(). Skip the UPDATE but still run the read-back + after hooks so
  // the call stays a graceful no-op instead of a 500.
  if (Object.keys(columnPayload).length > 0) {
    // Audit specials — `user-updated` / `date-updated` fields follow every
    // real column write (never a no-op update, so they cannot manufacture one).
    await applyAuditSpecials(collection, columnPayload, user, 'update', callerFields, actualCols)
    await span('update', async () => {
      const updQ = db(collection).where({ id })
      await applyWorkspaceScope(updQ, collection, workspaceId)
      if (rowFilter) applyRowFilter(updQ, rowFilter, user)
      await wallOnSide(updQ, collection, partner, 'update')
      writeScope.apply(updQ)
      await updQ.update(columnPayload)
    })
    if (derivedNotes.length > 0)
      void noteDerivedCauses(
        collection,
        id,
        derivedNotes.filter((n) => n.field in columnPayload)
      )
  }
  // Alias M2M links (additive) before the read-back — see extractAliasM2MWrites
  const linkFailures: string[] = []
  await applyAliasM2MWrites(user, id, aliasWrites, req, linkFailures)
  if (opts?.outcome) opts.outcome.linkFailures = linkFailures
  // Nested child sets are ADDED to the record (rows without an id only).
  if (nestedWrites.length > 0)
    await applyAliasO2MWrites(
      user,
      id,
      nestedWrites,
      req,
      workspaceId,
      false,
      opts?.callerPayload === true,
      collection
    )

  // A field this row's OWN stored rollup filters on (projects.pub_amount_follows_cars)
  // moves the row in or out of that rollup — recompute it now, not at the next child write,
  // and before the read-back so the answer carries the new figure.
  await span('rollup-recalc-own', () =>
    recalcOwnFilteredRollups(collection, id, Object.keys(ctx.payload))
  )

  const result = await span('read-back', () =>
    readOne(user, collection, id, workspaceId, undefined, req, { internal: true })
  )
  if (opts?.outcome) {
    opts.outcome.id = id
    opts.outcome.readable = result != null
  }
  // What the write records and broadcasts: a partner's own read-back is walled and cut to its
  // view (hidden links null, fields outside it gone), so history, revisions and webhooks read
  // the row staff side (recordedRowOf); the partner's answer stays `result`. previousData is
  // already the full stored row (the wall above only decides whether it is reachable).
  const recorded = partner ? await recordedRowOf(collection, id, workspaceId) : result

  // Recalc any stored rollups this row contributes to — both the previous and
  // new parent when an FK field changed (never throws)
  await span('rollup-recalc', () =>
    recalcAffectedRollups(collection, recorded as Record<string, unknown> | null, previousData)
  )

  // after_update rules
  await span('rules:after-update', () =>
    evaluateRules(
      collection,
      'after_update',
      (recorded ?? ctx.payload) as Record<string, unknown>,
      previousData
    )
  )

  await span('hooks:after-update', () =>
    hooks.trigger('after', {
      ...ctx,
      result: recorded,
      previousData,
      changeReason: changeReason || undefined
    })
  )

  // A presence heartbeat sends no collection:update, but a move to another page still
  // reaches open Online lists through the coalesced presence:changed.
  if (isPresencePageChange(collection, columnPayload, previousData))
    notePresencePageChange(String(id))

  void deferEffect('realtime:update', async () => {
    broadcastCollectionUpdate(req?.server?.io, collection, id, {
      action: 'update',
      changed_fields: Object.keys(columnPayload ?? {})
    })
    // Both parents when the row moved from one record to another.
    if (Object.keys(columnPayload ?? {}).length > 0) {
      await broadcastJunctionParents(req, collection, [
        previousData,
        { ...(previousData ?? {}), ...columnPayload }
      ])
      await announceForeignAspects(
        collection,
        id,
        [previousData, { ...(previousData ?? {}), ...columnPayload }],
        { changedFields: Object.keys(columnPayload ?? {}), forward: true }
      )
    }
  })

  // The fields are saved: the named step change runs through the manual-move path now.
  if (statePlan) {
    const moved = statePlan.plan.noop
      ? statePlan.us.alreadyThere(statePlan.plan)
      : await statePlan.us.runStateMove(statePlan.plan, stateMove!, {
          user,
          isAdmin: statePlan.isAdmin,
          req,
          comment: stateAsk?.comment ?? null
        })
    if (opts?.outcome) opts.outcome.state = moved
    // The answer shows the record where it now stands (the state field follows the move),
    // as the caller now reads it: a move can take it out of their view.
    if (moved.moved) {
      const after = await readOne(user, collection, id, workspaceId, undefined, req)
      if (opts?.outcome) opts.outcome.readable = after != null
      return after
    }
  }
  // The caller's answer: a copy through the read hooks (the hooks above had the stored row).
  return result ? answerCopy(user, collection, result, id, req) : result
}

/** The step an update names (payload `$state` / the `state` option) and its note. */
interface StateAsk {
  value: string
  comment: string | null
}

async function takeStateAsk(
  collection: string,
  data: Record<string, unknown>,
  opts:
    | {
        callerPayload?: boolean
        state?: unknown
        stateComment?: string | null
        acceptStateMove?: boolean
      }
    | undefined
): Promise<StateAsk | null> {
  const isObj = !!data && typeof data === 'object'
  const hasKey = isObj && ('$state' in data || '$state_comment' in data)
  const noArg = opts?.state === undefined || opts.state === null
  // A caller's payload sent to a writer that does not take step changes: `$state` (and a
  // `_state` the collection has no field for) is refused, never moved or silently dropped.
  if (opts?.callerPayload === true && opts.acceptStateMove !== true && noArg) {
    if (hasKey) {
      const us = await import('./update-state.js')
      throw us.stateNotAcceptedHere('$state' in data ? '$state' : '$state_comment')
    }
    if (isObj && '_state' in data) {
      const own = (await getFields(collection).catch(() => [])).some((f) => f.field === '_state')
      if (!own) {
        const us = await import('./update-state.js')
        throw us.stateNotAcceptedHere('_state')
      }
    }
    return null
  }
  if (!hasKey && noArg) return null
  if (opts?.callerPayload !== true && noArg) {
    // Not the caller's own write: the keys go, unread.
    delete data.$state
    delete data.$state_comment
    return null
  }
  const us = await import('./update-state.js')
  const own = us.takeUpdateState(data)
  const value = us.normalizeStateValue(opts?.state ?? null) ?? own.value
  if (!value) return null
  const comment =
    typeof opts?.stateComment === 'string' && opts.stateComment.trim() !== ''
      ? opts.stateComment.trim()
      : own.comment
  return { value, comment }
}

/** Whether a payload still names something to write once the step change is off it. */
function hasFieldsToWrite(data: Record<string, unknown>): boolean {
  return Object.keys(data).some((k) => k !== '_change_reason' && k !== '_base_revision')
}

async function planStepChange(
  user: User,
  collection: string,
  id: string | number,
  ask: StateAsk,
  req?: FastifyRequest
) {
  const us = await import('./update-state.js')
  // A connected app limited to tools without `transition` moves nothing this way either.
  us.assertMayMoveByUpdate(req)
  const isAdmin = req && typeof req.isAdmin === 'boolean' ? req.isAdmin : await isAdminRole(user)
  const plan = await us.planStateMove({ user, isAdmin, collection, item: id, value: ask.value })
  return { us, plan, isAdmin }
}

/**
 * A dry run that names a step and nothing else: the plan and the judgment only — no update
 * rehearsal (there is nothing to write). A refusal is thrown, and rehearseUpdate reports it.
 */
async function rehearseStepOnly(
  user: User,
  collection: string,
  id: string | number,
  ask: StateAsk,
  req: FastifyRequest | undefined
): Promise<UpdateDryRunReport> {
  const { us, plan, isAdmin } = await planStepChange(user, collection, id, ask, req)
  const transition = plan.noop
    ? null
    : await us.judgeStateMove(plan, {
        user,
        isAdmin,
        req,
        comment: ask.comment,
        ...(req?.log ? { log: req.log } : {})
      })
  const report: UpdateDryRunReport = {
    dry_run: true,
    ok: true,
    status: 200,
    would: null,
    id,
    changes: [],
    unchanged: [],
    hidden: [],
    filled: [],
    ignored: [],
    links: {},
    nested: {},
    notes: ['Nothing was saved and nothing moved. The move was judged as you, as it stands now.'],
    state: plan.noop
      ? { would_move: false, ...us.alreadyThere(plan) }
      : {
          would_move: true,
          target: { key: plan.target.key, label: plan.target.label },
          ...(transition
            ? { transition: { id: String(transition.id), label: transition.label } }
            : {})
        }
  }
  dryReports.add(report)
  return report
}

/**
 * An update that names a step and nothing else: no field write (so no update hooks,
 * revision or activity of its own) — the move alone, judged and run exactly as a person's
 * move. A refusal at any point leaves the record as it was and is thrown.
 */
async function moveRecordStepOnly(
  user: User,
  collection: string,
  id: string | number,
  ask: StateAsk,
  req: FastifyRequest | undefined,
  workspaceId: string | undefined,
  outcome: CreateOutcome | undefined
) {
  const { us, plan, isAdmin } = await planStepChange(user, collection, id, ask, req)
  let moved: Awaited<ReturnType<typeof us.runStateMove>>
  if (plan.noop) moved = us.alreadyThere(plan)
  else {
    const transition = await us.judgeStateMove(plan, {
      user,
      isAdmin,
      req,
      comment: ask.comment,
      ...(req?.log ? { log: req.log } : {})
    })
    moved = await us.runStateMove(plan, transition, {
      user,
      isAdmin,
      req,
      comment: ask.comment,
      fieldsWritten: false
    })
    if (!moved.moved)
      throw new us.UpdateStateRefusal(
        moved.status && moved.status >= 400 && moved.status < 500 ? moved.status : 409,
        moved.code ?? 'TRANSITION_REFUSED',
        moved.error ?? 'The record was not moved.',
        {
          value: ask.value,
          current: moved.from?.key ?? null,
          target: moved.target.key,
          ...(moved.transition ? { meta: { transition: moved.transition } } : {})
        }
      )
  }
  if (outcome) outcome.state = moved
  const result = await readOne(user, collection, id, workspaceId, undefined, req)
  if (outcome) {
    outcome.id = id
    outcome.readable = result != null
  }
  return result
}

// ── Rehearsed updates (`dry_run`, #3222) ────────────────────────────────────

/** What an update WOULD do to one record. Nothing is stored. */
export interface UpdateDryRunReport {
  dry_run: true
  ok: boolean
  /** The status the real request would answer. */
  status: number
  would: 'update' | null
  id: string | number
  /** Stored fields the write would change, as the caller reads them before and after. */
  changes: Array<{ field: string; from: unknown; to: unknown }>
  /** Fields the write names whose value would stay as it is. */
  unchanged: string[]
  /** Fields the write would change that the caller may not read: names only. */
  hidden: string[]
  /** Changed fields the caller did not send (rules, derived values, audit stamps). */
  filled: string[]
  /** Keys of the payload that are stored nowhere. */
  ignored: string[]
  /** Many-to-many links the payload would add, per alias. */
  links: Record<string, Array<string | number>>
  /** Child rows the payload would add, per alias. */
  nested: Record<string, DryRunNestedRow[]>
  notes: string[]
  change_reason?: string
  error?: string
  code?: string
  violations?: unknown
  fields?: unknown
  conflicts?: unknown
  /** The update names a step (`$state`): whether it would move, and by which transition. */
  state?: Record<string, unknown>
}

/** A link value as its id (`{id: 5}` → 5), for comparing a read against a stored value. */
function storedValueOf(v: unknown): unknown {
  return v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && 'id' in v
    ? (v as { id: unknown }).id
    : v
}

async function reportUpdateRehearsal(a: {
  user: User
  collection: string
  id: string | number
  req?: FastifyRequest
  workspaceId?: string
  /** The payload after hooks, rules, row rules and computed fields — plain (not encrypted). */
  plain: Record<string, unknown>
  /** The column write as it would go out (encrypted fields encrypted). */
  columnPayload: Record<string, unknown>
  actualCols: Set<string>
  callerFields: Set<string>
  previousData: Record<string, unknown> | null
  aliasWrites: Array<{ field: string; ids: Array<string | number> }>
  nestedWrites: Array<{
    field: string
    collection: string
    fk: string
    rows: Array<Record<string, unknown>>
  }>
  changeReason: string
  applyScopes: (q: Knex.QueryBuilder) => Promise<void>
  callerPayload: boolean
}): Promise<UpdateDryRunReport> {
  const notes: string[] = []
  // Audit stamps follow every real column write, so the rehearsal shows them too.
  const stamped = { ...a.columnPayload }
  if (Object.keys(stamped).length > 0)
    await applyAuditSpecials(a.collection, stamped, a.user, 'update', a.callerFields, a.actualCols)
  if (Object.keys(stamped).length > 0 && !/^nivaro_|^directus_/i.test(a.collection)) {
    // The database's own word on the change: tried inside a transaction, rolled back.
    const trx = await db.transaction()
    try {
      const q = trx(a.collection).where({ id: a.id })
      await a.applyScopes(q)
      await q.update(stamped)
    } finally {
      await trx.rollback().catch(() => {})
    }
  } else if (Object.keys(stamped).length > 0) {
    notes.push('The update itself was not tried, so refusals of the database are not covered.')
  }
  // Before and after AS THE CALLER READS THEM: a field outside their read list is named only.
  const current = (await readOne(a.user, a.collection, a.id, a.workspaceId, undefined, a.req).catch(
    () => null
  )) as Record<string, unknown> | null
  const changes: UpdateDryRunReport['changes'] = []
  const unchanged: string[] = []
  const hidden: string[] = []
  for (const field of Object.keys(stamped)) {
    if (field === 'id') continue
    const to = field in a.plain ? a.plain[field] : stamped[field]
    if (current && field in current) {
      if (sameStored(storedValueOf(current[field]), storedValueOf(to))) unchanged.push(field)
      else changes.push({ field, from: current[field] ?? null, to: to ?? null })
    } else if (a.previousData && sameStored(a.previousData[field], stamped[field])) {
      unchanged.push(field)
    } else hidden.push(field)
  }
  const nested: Record<string, DryRunNestedRow[]> = {}
  for (const w of a.nestedWrites) {
    const list: DryRunNestedRow[] = []
    for (let i = 0; i < w.rows.length; i++) {
      try {
        const r = await rehearseCreate(
          a.user,
          w.collection,
          { ...w.rows[i], [w.fk]: a.id },
          a.req,
          a.workspaceId,
          { insert: false, callerPayload: a.callerPayload }
        )
        list.push({
          index: i,
          ok: r.ok,
          data: r.data,
          ...(r.ok ? {} : { status: r.status, error: r.error, code: r.code })
        })
      } catch (err) {
        const d = describeWriteRefusal(err)
        list.push({
          index: i,
          ok: false,
          status: err instanceof ForbiddenError ? 403 : d.status,
          error: err instanceof ForbiddenError ? 'Forbidden' : d.error,
          code: d.code
        })
      }
    }
    nested[w.field] = list
  }
  const childFailed = Object.values(nested).some((l) => l.some((r) => !r.ok))
  const known = new Set([
    ...a.actualCols,
    ...a.aliasWrites.map((w) => w.field),
    ...a.nestedWrites.map((w) => w.field)
  ])
  const links = Object.fromEntries(
    a.aliasWrites.filter((w) => w.ids.length > 0).map((w) => [w.field, w.ids])
  )
  if (
    changes.length === 0 &&
    hidden.length === 0 &&
    Object.keys(links).length === 0 &&
    Object.keys(nested).length === 0
  )
    notes.push('Nothing would change: every value sent already matches the record.')
  if (!current) notes.push('You cannot read this record back, so its values are not shown.')
  notes.push(
    'Nothing was saved. After-save rules, hooks, notifications, rollups and webhooks did not run.'
  )
  return {
    dry_run: true,
    ok: !childFailed,
    status: childFailed ? 422 : 200,
    would: 'update',
    id: a.id,
    changes,
    unchanged,
    hidden,
    filled: [...changes.map((c) => c.field), ...hidden].filter((f) => !a.callerFields.has(f)),
    ignored: [...a.callerFields].filter((k) => !known.has(k)),
    links,
    nested,
    notes,
    ...(a.changeReason ? { change_reason: a.changeReason } : {}),
    ...(childFailed
      ? {
          error: 'A child row would be refused, so nothing would be saved',
          code: 'NESTED_ROW_REFUSED'
        }
      : {})
  }
}

/**
 * Rehearse an update (#3222): contracts, permissions, row filters and User Scopes, the edit
 * lock, mid-air collisions, before-hooks (told it is a rehearsal), change-reason rules, rules,
 * field rules, row rules, computed fields, validation, relation limits and picker rules all
 * run; the UPDATE is tried inside a transaction that is rolled back, so the database's own
 * refusals are found too. Nothing is stored; no after-hook, activity row, revision,
 * notification, webhook, rollup or broadcast happens.
 *
 * A caller who may not update the collection, a collection that does not exist and a record
 * the caller cannot reach are refused as they would be for a real update.
 */
export async function rehearseUpdate(
  user: User,
  collection: string,
  id: string | number,
  data: Record<string, unknown>,
  req?: FastifyRequest,
  workspaceId?: string
): Promise<UpdateDryRunReport> {
  try {
    const out = await updateOne(
      user,
      collection,
      id,
      structuredClone(data ?? {}),
      req,
      workspaceId,
      // The PATCH route's rehearsal: a `$state` it carries is judged like the real update's.
      { dryRun: true, callerPayload: true, acceptStateMove: true }
    )
    if (out && typeof out === 'object' && dryReports.has(out))
      return out as unknown as UpdateDryRunReport
    throw new Error('The rehearsal produced no report')
  } catch (err) {
    if (
      err instanceof CollectionNotFoundError ||
      err instanceof ForbiddenError ||
      err instanceof ItemNotFoundError
    )
      throw err
    const conflicts = (err as { conflicts?: unknown }).conflicts
    return {
      dry_run: true,
      ok: false,
      would: null,
      id,
      changes: [],
      unchanged: [],
      hidden: [],
      filled: [],
      ignored: [],
      links: {},
      nested: {},
      notes: ['Nothing was saved.'],
      ...describeWriteRefusal(err),
      ...(conflicts !== undefined ? { conflicts } : {})
    }
  }
}

export async function deleteOne(
  user: User,
  collection: string,
  id: string | number,
  req?: FastifyRequest,
  workspaceId?: string,
  /** `undoOwnCreate`: the system taking back a row it (or the caller's agent) just
   *  created — a failed nested write, an agent rollback. The in-flight rule is a
   *  person's rule; an undo of a create is not a person deleting submitted work. */
  opts: { undoOwnCreate?: boolean } = {}
) {
  await assertServable(user, collection, 'delete')
  assertRecordId(id)
  if (!(await idFitsCollection(collection, id))) throw new ItemNotFoundError()
  const col = await getCollection(collection)
  if (!col) throw new CollectionNotFoundError(collection)
  // A partner caller never deletes: the wall's `delete` keeps no row (a 404 below).
  const partner = await partnerSideOf(user, req)

  const allowed = await can(user, 'delete', collection)
  if (!allowed) throw new ForbiddenError()

  // Tree permissions — restriction only: an explicit deny on the item or its
  // nearest matching ancestor blocks the delete; null/true changes nothing.
  const treeAllow = await getTreePermission(user, 'delete', collection, id)
  if (treeAllow === false) throw new ForbiddenError()
  // Row-level security + User Scopes bind the previousData fetch and the
  // mutation; a record outside them is a 404 (see updateOne).
  const rowFilter = await getRowFilter(user, 'delete', collection)
  const writeScope = await writeScopeFor(user, collection)
  await assertWritableRow(
    collection,
    id,
    user,
    writeScope,
    rowFilter,
    workspaceId,
    partner,
    'delete'
  )
  await assertNotEditLocked(user, collection, { ids: [id] }, req)
  // Army 11 N12: a person's delete of a record that has left its first step
  // (submitted, in approval, finished) is refused — it is cancelled instead.
  if (req && !opts.undoOwnCreate) {
    const { assertDeletableByPerson } = await import('./delete-in-flight.js')
    const { isAdminRole } = await import('./permissions.js')
    await assertDeletableByPerson(collection, id, req.isAdmin === true || (await isAdminRole(user)))
  }

  const prevQ = db(collection).where({ id }).select('*')
  await applyWorkspaceScope(prevQ, collection, workspaceId)
  if (rowFilter) applyRowFilter(prevQ, rowFilter, user)
  await wallOnSide(prevQ, collection, partner, 'delete')
  writeScope.apply(prevQ)
  const previousData = (await prevQ.first()) as Record<string, unknown> | undefined

  // Cross-workspace, row-filtered-out, out-of-scope or missing row → 404 when scoping is active
  if (!previousData) {
    if (rowFilter || writeScope.restricts || partner) throw new ItemNotFoundError()
    if (workspaceId && (await workspaceColumnExists(collection))) {
      throw new ItemNotFoundError()
    }
  }

  // Deletion protection rules (#64): per-collection guards from
  // nivaro_collections.delete_guard. A matching rule BLOCKS with its own
  // message ("never delete a workflow with linked POs"). Enforcement, not
  // advice — admins are NOT exempt (the rule exists because the delete is
  // wrong, not because the caller lacks rank). Broken guard config fails
  // OPEN with a warning: a typo must not make every record undeletable.
  try {
    const guardRaw = (col as { delete_guard?: string | null }).delete_guard
    const guards = guardRaw ? (JSON.parse(String(guardRaw)) as Array<Record<string, unknown>>) : []
    for (const g of Array.isArray(guards) ? guards : []) {
      if (g.type === 'children') {
        const child = String(g.collection ?? '')
        const fk = String(g.fk_field ?? '')
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(child) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(fk))
          continue
        const row = await db(child)
          .where(fk, id)
          .first('id')
          .catch(() => undefined)
        if (row) {
          throw new DeleteGuardError(
            String(
              g.message ??
                `This record has linked ${child.replace(/_/g, ' ')} and cannot be deleted`
            )
          )
        }
      } else if (g.type === 'condition' && previousData) {
        const v = previousData[String(g.field ?? '')]
        const want = g.value
        const hit = (() => {
          switch (String(g.op ?? 'eq')) {
            case 'eq':
              return String(v ?? '') === String(want ?? '')
            case 'neq':
              return String(v ?? '') !== String(want ?? '')
            case 'null':
              return v === null || v === undefined || v === ''
            case 'nnull':
              return !(v === null || v === undefined || v === '')
            case 'in':
              return String(want ?? '')
                .split(',')
                .map((x) => x.trim())
                .includes(String(v ?? ''))
            default:
              return false
          }
        })()
        if (hit) {
          throw new DeleteGuardError(
            String(g.message ?? 'A deletion protection rule blocks deleting this record')
          )
        }
      }
    }
  } catch (err) {
    if (err instanceof DeleteGuardError) throw err
    console.warn(`[delete-guard] broken guard config on ${collection} — failing open:`, err)
  }

  const ctx = { collection, action: 'delete' as const, keys: [id], user, database: db, req }
  await hooks.trigger('before', ctx)

  const delQ = db(collection).where({ id })
  await applyWorkspaceScope(delQ, collection, workspaceId)
  if (rowFilter) applyRowFilter(delQ, rowFilter, user)
  await wallOnSide(delQ, collection, partner, 'delete')
  writeScope.apply(delQ)
  await delQ.delete()

  // Trash safety net — full-row snapshot, restorable for 30 days
  if (previousData) void writeTrashRow(collection, previousData, user.id)

  // The record's open tasks are cancelled with it, and reopen on restore
  // (#1006). Deferred, so a unit of work that rolls back touches nothing.
  if (previousData)
    void deferEffect('tasks:record-deleted', async () => {
      const { onRecordDeleted } = await import('./tasks.js')
      await onRecordDeleted(collection, id, user.id).catch(() => 0)
    })

  // Recalc any stored rollups the deleted row contributed to (never throws)
  await recalcAffectedRollups(collection, null, previousData)

  // If this collection is an M2M junction table, recompute any parent auto_id
  // fields whose pattern draws from it (never throws).
  await recomputeJunctionAutoIds(collection, previousData)

  await hooks.trigger('after', { ...ctx, previousData })

  void deferEffect('realtime:delete', async () => {
    broadcastCollectionUpdate(req?.server?.io, collection, id, { action: 'delete' })
    await broadcastJunctionParents(req, collection, [previousData])
    await announceForeignAspects(collection, id, [previousData])
  })
}
