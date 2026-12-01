import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { sqlDialect } from '../db/sql-dialect.js'
import { registerAppKeyed } from './app-forget.js'
import { selectInChunks } from './db-batch.js'
import { withDeadlockRetry } from './deadlock-retry.js'
import { noteDerivedWrite } from './request-trace.js'
import { currentTenantKey } from './tenant-rooms.js'

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

/**
 * Rollup computed field config — stored as JSON in `computed_formula` when
 * `computed_type === 'rollup'`. Aggregates related items in another collection.
 * A single field may combine multiple sources; each source contributes its own
 * aggregate and the results are summed (count contributes its count).
 */
export interface RollupSource {
  related_collection: string // table to aggregate from
  fk_field: string // column on related_collection pointing to this item's id
  aggregate: 'sum' | 'count' | 'avg' | 'min' | 'max' | 'median' | 'distinct_count' | 'weighted_avg'
  /** weighted_avg (#403): sum(value*weight)/sum(weight). */
  weight_field?: string
  value_field: string // column to aggregate (ignored for count)
  recursive?: boolean // if true: aggregate all descendants in same-collection tree
  /** Per-row arithmetic instead of a plain column: `{{col}}` and one-hop
   *  `{{m2o_fk.col}}` refs, +-*\/() only. Rows are fetched and reduced in JS
   *  (allocation-aware totals, price*qty, etc.). Not combinable with recursive. */
  value_formula?: string
  /** Optional row filter: {col: literal | {_eq/_neq/_gt/_gte/_lt/_lte/_null/_nnull/_in}}.
   *  `_neq` is NULL-SAFE (col != v OR col IS NULL — MSSQL would otherwise drop
   *  null rows, the is_osp trap). Ignored for recursive rollups. */
  filter?: Record<string, unknown>
}

export interface NormalizedRollup {
  sources: RollupSource[]
  /** Optional PARENT-row condition (same operator vocabulary as a source
   *  filter). A parent that does not match is left alone by every compute
   *  path — recalc, backfill, virtual read, the client's live figure — so the
   *  column holds a plain, hand-entered value for those rows. Typical case: an
   *  amount that is a rollup over lines for one record type but a simple
   *  hand-entered decimal for another type that has no lines. */
  parent_filter?: Record<string, unknown>
}

/** JS twin of applyRollupFilter for a row already in hand. `_neq` is
 *  null-safe here too; a literal value means `_eq`. */
export function matchesParentFilter(
  row: Record<string, unknown> | null | undefined,
  filter: Record<string, unknown> | undefined
): boolean {
  if (!filter || typeof filter !== 'object') return true
  if (!row) return false
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? Number.NaN : Number(v))
  const same = (a: unknown, b: unknown) =>
    a === b ||
    (a != null && b != null && String(a) === String(b)) ||
    (typeof b === 'boolean' && num(a) === (b ? 1 : 0))
  for (const [col, spec] of Object.entries(filter)) {
    if (!IDENT_RE.test(col)) continue
    const val = row[col]
    if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
      for (const [op, v] of Object.entries(spec as Record<string, unknown>)) {
        switch (op) {
          case '_eq':
            if (!same(val, v)) return false
            break
          case '_neq':
            if (val != null && same(val, v)) return false
            break
          case '_gt':
            if (!(num(val) > num(v))) return false
            break
          case '_gte':
            if (!(num(val) >= num(v))) return false
            break
          case '_lt':
            if (!(num(val) < num(v))) return false
            break
          case '_lte':
            if (!(num(val) <= num(v))) return false
            break
          case '_null':
            if (val != null) return false
            break
          case '_nnull':
            if (val == null) return false
            break
          case '_in':
            if (!Array.isArray(v) || !v.some((x) => same(val, x))) return false
            break
          default:
            break
        }
      }
    } else if (!same(val, spec)) return false
  }
  return true
}

const ROLLUP_AGGREGATES = new Set([
  'sum',
  'count',
  'avg',
  'min',
  'max',
  'median',
  'distinct_count',
  'weighted_avg'
])

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Apply a RollupSource.filter to a query. Unknown ops and bad identifiers are
 *  skipped (filter is admin-authored config; a typo must not break the write
 *  path that triggers recalcs). */
function applyRollupFilter(
  q: Knex.QueryBuilder,
  filter: Record<string, unknown> | undefined
): void {
  if (!filter || typeof filter !== 'object') return
  for (const [col, spec] of Object.entries(filter)) {
    if (!IDENT_RE.test(col)) continue
    if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
      for (const [op, v] of Object.entries(spec as Record<string, unknown>)) {
        switch (op) {
          case '_eq':
            q.where(col, v as Knex.Value)
            break
          case '_neq':
            // Null-safe: MSSQL `col != v` silently excludes NULL rows.
            q.where((b) => b.whereNot(col, v as Knex.Value).orWhereNull(col))
            break
          case '_gt':
            q.where(col, '>', v as Knex.Value)
            break
          case '_gte':
            q.where(col, '>=', v as Knex.Value)
            break
          case '_lt':
            q.where(col, '<', v as Knex.Value)
            break
          case '_lte':
            q.where(col, '<=', v as Knex.Value)
            break
          case '_null':
            q.whereNull(col)
            break
          case '_nnull':
            q.whereNotNull(col)
            break
          case '_in':
            if (Array.isArray(v)) q.whereIn(col, v as Knex.Value[])
            break
          default:
            break
        }
      }
    } else {
      q.where(col, spec as Knex.Value)
    }
  }
}

function isValidRollupSource(v: unknown): v is RollupSource {
  if (!v || typeof v !== 'object') return false
  const s = v as Record<string, unknown>
  if (typeof s.related_collection !== 'string' || !s.related_collection) return false
  if (typeof s.fk_field !== 'string' || !s.fk_field) return false
  if (typeof s.aggregate !== 'string' || !ROLLUP_AGGREGATES.has(s.aggregate)) return false
  if (s.value_field !== undefined && typeof s.value_field !== 'string') return false
  if (s.value_formula !== undefined && typeof s.value_formula !== 'string') return false
  if (s.aggregate !== 'count' && !s.value_field && !s.value_formula) return false
  if (s.recursive !== undefined && typeof s.recursive !== 'boolean') return false
  if (s.recursive && s.value_formula) return false
  return true
}

// ─── value_formula evaluation ────────────────────────────────────────────────

const FORMULA_REF_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\s*\}\}/g

function evalNumericFormula(template: string, values: Record<string, number>): number | null {
  const expr = template.replace(FORMULA_REF_RE, (_, ref: string) => String(values[ref] ?? 0))
  if (!/^[-+*/(). 0-9eE]+$/.test(expr)) return null
  try {
    // biome-ignore lint/security/noGlobalEval: input sanitized to arithmetic chars above
    const v = new Function(`"use strict"; return (${expr})`)() as unknown
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

/**
 * Formula-mode rollup: fetch the related rows (plus any one-hop M2O columns the
 * formula references, batch-resolved via nivaro_relations), evaluate the
 * arithmetic per row, then reduce by the configured aggregate.
 */
async function computeFormulaRollup(cfg: RollupSource, id: unknown): Promise<number | null> {
  const refs = [...cfg.value_formula!.matchAll(FORMULA_REF_RE)].map((m) => m[1])
  if (refs.length === 0) return null
  const direct = [...new Set(refs.filter((r) => !r.includes('.')))]
  const dotted = [...new Set(refs.filter((r) => r.includes('.')))]
  const hopFks = [...new Set(dotted.map((d) => d.split('.')[0]))]

  const rows = (await db(cfg.related_collection)
    .where(cfg.fk_field, await fkValue(cfg, id))
    .modify((q) => applyRollupFilter(q, cfg.filter))
    .select(['id', ...direct, ...hopFks])) as Array<Record<string, unknown>>
  if (rows.length === 0) return cfg.aggregate === 'count' ? 0 : null

  // Batch-resolve one-hop M2O refs: hop fk → related table → needed columns
  const hopValues = new Map<string, Map<string, Record<string, unknown>>>()
  for (const fk of hopFks) {
    // No junction_field guard: an M2M junction's M2O legs legitimately carry
    // junction_field (the pairing marker) — one_collection is the real test.
    const rel = (await db('nivaro_relations')
      .where({ many_collection: cfg.related_collection, many_field: fk })
      .first()) as { one_collection: string | null } | undefined
    if (!rel?.one_collection) continue
    const cols = [
      ...new Set(dotted.filter((d) => d.startsWith(`${fk}.`)).map((d) => d.split('.')[1]))
    ]
    const ids = [...new Set(rows.map((r) => r[fk]).filter((v) => v != null))]
    if (ids.length === 0) continue
    const related = (await db(rel.one_collection)
      .whereIn('id', ids as Knex.Value[])
      .select(['id', ...cols])) as Array<Record<string, unknown>>
    hopValues.set(fk, new Map(related.map((r) => [String(r.id), r])))
  }

  const perRow: number[] = []
  for (const row of rows) {
    const values: Record<string, number> = {}
    for (const d of direct) values[d] = Number(row[d] ?? 0) || 0
    for (const path of dotted) {
      const [fk, col] = path.split('.')
      const hit = row[fk] != null ? hopValues.get(fk)?.get(String(row[fk])) : undefined
      values[path] = Number(hit?.[col] ?? 0) || 0
    }
    const v = evalNumericFormula(cfg.value_formula!, values)
    if (v != null) perRow.push(v)
  }
  if (perRow.length === 0) return cfg.aggregate === 'count' ? 0 : null

  switch (cfg.aggregate) {
    case 'count':
      return perRow.length
    case 'distinct_count':
      return new Set(perRow).size
    case 'avg':
      return perRow.reduce((a, b) => a + b, 0) / perRow.length
    case 'median': {
      const sorted = [...perRow].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
    }
    case 'min':
      return Math.min(...perRow)
    case 'max':
      return Math.max(...perRow)
    default:
      return perRow.reduce((a, b) => a + b, 0)
  }
}

/**
 * Normalize a stored rollup config into `{ sources: [...] }`.
 * Accepts either the legacy single-source object shape or `{ sources: [...] }`.
 * Returns null when the JSON is unparseable or any source is invalid.
 */
export function parseRollupFormula(raw: string | null): NormalizedRollup | null {
  const parsed = parseJson<Record<string, unknown>>(raw)
  if (!parsed || typeof parsed !== 'object') return null

  const rawSources = Array.isArray((parsed as { sources?: unknown }).sources)
    ? (parsed as { sources: unknown[] }).sources
    : [parsed]

  if (!rawSources.length) return null
  if (!rawSources.every(isValidRollupSource)) return null

  const pf = (parsed as { parent_filter?: unknown }).parent_filter
  const parent_filter =
    pf && typeof pf === 'object' && !Array.isArray(pf) && Object.keys(pf as object).length > 0
      ? (pf as Record<string, unknown>)
      : undefined
  return parent_filter
    ? { sources: rawSources as RollupSource[], parent_filter }
    : { sources: rawSources as RollupSource[] }
}

/**
 * Compute a single rollup value for one item id.
 * Non-recursive: simple aggregate over related_collection where fk_field = id.
 * Recursive (same-collection tree): aggregate over all descendants via CTE.
 * Returns null on any error or invalid config.
 */
async function computeRollupValue(
  cfg: RollupSource,
  id: unknown,
  hostCollection?: string
): Promise<number | null> {
  if (!cfg.related_collection || !cfg.fk_field || !ROLLUP_AGGREGATES.has(cfg.aggregate)) {
    return null
  }
  if (cfg.aggregate !== 'count' && !cfg.value_field && !cfg.value_formula) return null
  if (id == null) return null

  try {
    if (cfg.value_formula) return await computeFormulaRollup(cfg, id)

    // Recursive rollups only make sense over a same-collection tree — the CTE
    // self-joins related_collection on fk_field, which is defined as pointing at
    // the HOST collection's ids. A mismatched recursive config (only reachable via
    // hand-authored JSON) falls back to the flat aggregate, as it always has.
    if (cfg.recursive && hostCollection === cfg.related_collection) {
      // MSSQL recursive CTE — gather all descendant ids at any depth, then aggregate.
      // Identifiers are bound via ?? (escaped); the id value via ?.
      // MSSQL CTEs never use the RECURSIVE keyword; MAXRECURSION guards depth.
      const selectExpr =
        cfg.aggregate === 'count' ? 'COUNT(*)' : `${cfg.aggregate.toUpperCase()}(??)`

      const portable = sqlDialect(db) !== 'mssql'
      const sql = portable
        ? `WITH RECURSIVE descendants AS (
  SELECT id, 1 AS lvl FROM ?? WHERE ?? = ?
  UNION ALL
  SELECT c.id, d.lvl + 1 FROM ?? c INNER JOIN descendants d ON c.?? = d.id WHERE d.lvl < 100
)
SELECT ${selectExpr} AS v FROM ?? WHERE id IN (SELECT id FROM descendants)`
        : `WITH descendants AS (
  SELECT id FROM ?? WHERE ?? = ?
  UNION ALL
  SELECT c.id FROM ?? c INNER JOIN descendants d ON c.?? = d.id
)
SELECT ${selectExpr} AS v FROM ?? WHERE id IN (SELECT id FROM descendants)
OPTION (MAXRECURSION 100)`

      // Binding order:
      //   ?? related_collection (anchor FROM)
      //   ?? fk_field           (anchor WHERE)
      //   ?  id
      //   ?? related_collection (recursive FROM)
      //   ?? fk_field           (recursive JOIN)
      //   [?? value_field — only when aggregate != count, inside selectExpr]
      //   ?? related_collection (final FROM)
      const binds: Knex.RawBinding[] =
        cfg.aggregate === 'count'
          ? [
              cfg.related_collection,
              cfg.fk_field,
              id as Knex.Value,
              cfg.related_collection,
              cfg.fk_field,
              cfg.related_collection
            ]
          : [
              cfg.related_collection,
              cfg.fk_field,
              id as Knex.Value,
              cfg.related_collection,
              cfg.fk_field,
              cfg.value_field,
              cfg.related_collection
            ]

      const recordset = rawRowsOrRecordset<{ v: number | null }>(await db.raw(sql, binds))
      const v = recordset?.[0]?.v
      if (v != null) return Number(v)
      return cfg.aggregate === 'count' ? 0 : null
    }

    if (cfg.aggregate === 'count') {
      const r = (await db(cfg.related_collection)
        .where(cfg.fk_field, await fkValue(cfg, id))
        .modify((q) => applyRollupFilter(q, cfg.filter))
        .count('* as v')
        .first()) as { v: number } | undefined
      return Number(r?.v ?? 0)
    }

    // Median / distinct-count / weighted-average (#402/#403): fetched + reduced
    // in JS — MSSQL's PERCENTILE_CONT needs OVER clauses knex can't compose here.
    if (
      cfg.aggregate === 'median' ||
      cfg.aggregate === 'distinct_count' ||
      cfg.aggregate === 'weighted_avg'
    ) {
      const cols = [cfg.value_field]
      if (cfg.aggregate === 'weighted_avg' && cfg.weight_field) cols.push(cfg.weight_field)
      const rows = (await db(cfg.related_collection)
        .where(cfg.fk_field, await fkValue(cfg, id))
        .modify((q) => applyRollupFilter(q, cfg.filter))
        .limit(10_000)
        .select(cols)) as Array<Record<string, unknown>>
      const nums = rows.map((row) => Number(row[cfg.value_field])).filter((n) => Number.isFinite(n))
      if (cfg.aggregate === 'distinct_count') return new Set(nums).size
      if (nums.length === 0) return null
      if (cfg.aggregate === 'median') {
        const sorted = [...nums].sort((a, b) => a - b)
        const mid = Math.floor(sorted.length / 2)
        return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
      }
      // weighted_avg
      const wf = cfg.weight_field
      if (!wf) return nums.reduce((a, b) => a + b, 0) / nums.length
      let wSum = 0
      let vSum = 0
      for (const row of rows) {
        const v = Number(row[cfg.value_field])
        const w = Number(row[wf])
        if (!Number.isFinite(v) || !Number.isFinite(w)) continue
        vSum += v * w
        wSum += w
      }
      return wSum === 0 ? null : vSum / wSum
    }

    const r = (await db(cfg.related_collection)
      .where(cfg.fk_field, await fkValue(cfg, id))
      .modify((q) => applyRollupFilter(q, cfg.filter))
      [cfg.aggregate as 'sum' | 'avg' | 'min' | 'max'](`${cfg.value_field} as v`)
      .first()) as { v: number | null } | undefined
    return r?.v != null ? Number(r.v) : null
  } catch {
    return null
  }
}

/**
 * Compute the combined value of a (possibly multi-source) rollup: each source's
 * aggregate via `computeRollupValue`, summed together. A source that returns
 * null contributes 0 to the sum; if every source returns null, the result is
 * null (distinguishing "no data" from "sums to zero").
 */
export async function computeRollupTotal(
  cfg: NormalizedRollup,
  id: unknown,
  hostCollection?: string
): Promise<number | null> {
  const values = await Promise.all(
    cfg.sources.map((source) => computeRollupValue(source, id, hostCollection))
  )
  if (values.every((v) => v == null)) return null
  return values.reduce((sum: number, v) => sum + (v ?? 0), 0)
}

/** MSSQL caps bound parameters near 2100; ids travel in chunks of this size. */
const BATCH_CHUNK = 1500

/** Reduce a source's per-parent value list by its aggregate (shared by both batch paths). */
function reduceAggregate(agg: string, values: number[]): number | null {
  if (values.length === 0) return agg === 'count' ? 0 : null
  switch (agg) {
    case 'count':
      return values.length
    case 'distinct_count':
      return new Set(values).size
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length
    case 'min':
      return Math.min(...values)
    case 'max':
      return Math.max(...values)
    case 'median': {
      const sorted = [...values].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
    }
    default:
      return values.reduce((a, b) => a + b, 0)
  }
}

/**
 * One source's value for MANY parents at once. Plain aggregates become one
 * GROUP BY per chunk of ids; formula sources fetch every child row of the
 * chunk, resolve each one-hop reference once for the union, and reduce per
 * parent in JS. Recursive, weighted-average and any shape this cannot batch
 * fall back to the per-parent path — correctness first, then round trips.
 * Missing parents read null (count: 0), exactly as the single-id path does.
 */
async function computeRollupValueBatch(
  cfg: RollupSource,
  ids: unknown[],
  hostCollection?: string
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>()
  const fallback = async () => {
    for (const id of ids) out.set(String(id), await computeRollupValue(cfg, id, hostCollection))
    return out
  }
  if (!cfg.related_collection || !cfg.fk_field || !ROLLUP_AGGREGATES.has(cfg.aggregate)) {
    for (const id of ids) out.set(String(id), null)
    return out
  }
  if (cfg.aggregate !== 'count' && !cfg.value_field && !cfg.value_formula) {
    for (const id of ids) out.set(String(id), null)
    return out
  }
  if (cfg.recursive && hostCollection === cfg.related_collection) return fallback()
  if (cfg.aggregate === 'weighted_avg') return fallback()

  try {
    const fk = cfg.fk_field
    const keyOf = (v: unknown) => String(v)
    // The link column's own type: text ids for a text column (see fkValues).
    const bindIds = await fkValues(cfg, ids)
    const empty = cfg.aggregate === 'count' ? 0 : null

    if (cfg.value_formula) {
      const refs = [...cfg.value_formula.matchAll(FORMULA_REF_RE)].map((m) => m[1])
      if (refs.length === 0) {
        for (const id of ids) out.set(keyOf(id), null)
        return out
      }
      const direct = [...new Set(refs.filter((r) => !r.includes('.')))]
      const dotted = [...new Set(refs.filter((r) => r.includes('.')))]
      const hopFks = [...new Set(dotted.map((d) => d.split('.')[0]))]
      const rows = await selectInChunks(
        bindIds,
        BATCH_CHUNK,
        (chunk) =>
          db(cfg.related_collection)
            .whereIn(fk, chunk as Knex.Value[])
            .modify((q) => applyRollupFilter(q, cfg.filter))
            .select(['id', fk, ...direct, ...hopFks]) as Promise<Array<Record<string, unknown>>>
      )
      const hopValues = new Map<string, Map<string, Record<string, unknown>>>()
      for (const hop of hopFks) {
        const rel = (await db('nivaro_relations')
          .where({ many_collection: cfg.related_collection, many_field: hop })
          .first()) as { one_collection: string | null } | undefined
        if (!rel?.one_collection) continue
        const cols = [
          ...new Set(dotted.filter((d) => d.startsWith(`${hop}.`)).map((d) => d.split('.')[1]))
        ]
        const hopIds = [...new Set(rows.map((r) => r[hop]).filter((v) => v != null))]
        const related = await selectInChunks(
          hopIds,
          BATCH_CHUNK,
          (chunk) =>
            db(rel.one_collection as string)
              .whereIn('id', chunk as Knex.Value[])
              .select(['id', ...cols]) as Promise<Array<Record<string, unknown>>>
        )
        hopValues.set(hop, new Map(related.map((r) => [String(r.id), r])))
      }
      const perParent = new Map<string, number[]>()
      for (const row of rows) {
        const values: Record<string, number> = {}
        for (const d of direct) values[d] = Number(row[d] ?? 0) || 0
        for (const path of dotted) {
          const [hop, col] = path.split('.')
          const hit = row[hop] != null ? hopValues.get(hop)?.get(String(row[hop])) : undefined
          values[path] = Number(hit?.[col] ?? 0) || 0
        }
        const v = evalNumericFormula(cfg.value_formula, values)
        if (v == null) continue
        const k = keyOf(row[fk])
        const list = perParent.get(k) ?? []
        list.push(v)
        perParent.set(k, list)
      }
      for (const id of ids) {
        const k = keyOf(id)
        out.set(
          k,
          perParent.has(k) ? reduceAggregate(cfg.aggregate, perParent.get(k) ?? []) : empty
        )
      }
      return out
    }

    if (cfg.aggregate === 'median' || cfg.aggregate === 'distinct_count') {
      const rows = await selectInChunks(
        bindIds,
        BATCH_CHUNK,
        (chunk) =>
          db(cfg.related_collection)
            .whereIn(fk, chunk as Knex.Value[])
            .modify((q) => applyRollupFilter(q, cfg.filter))
            .select([fk, cfg.value_field]) as Promise<Array<Record<string, unknown>>>
      )
      const perParent = new Map<string, number[]>()
      for (const row of rows) {
        const n = Number(row[cfg.value_field])
        if (!Number.isFinite(n)) continue
        const k = keyOf(row[fk])
        const list = perParent.get(k) ?? []
        list.push(n)
        perParent.set(k, list)
      }
      for (const id of ids) {
        const k = keyOf(id)
        const list = perParent.get(k)
        // The single-id path: distinct_count of nothing is 0, median of nothing is null.
        out.set(
          k,
          list
            ? reduceAggregate(cfg.aggregate, list)
            : cfg.aggregate === 'distinct_count'
              ? 0
              : null
        )
      }
      return out
    }

    // sum / avg / min / max / count — one GROUP BY per chunk.
    const agg = cfg.aggregate as 'sum' | 'avg' | 'min' | 'max' | 'count'
    const grouped = await selectInChunks(
      bindIds,
      BATCH_CHUNK,
      (chunk) =>
        db(cfg.related_collection)
          .whereIn(fk, chunk as Knex.Value[])
          .modify((q) => applyRollupFilter(q, cfg.filter))
          .groupBy(fk)
          .select(fk)
          .modify((q) => {
            if (agg === 'count') q.count('* as v')
            else q[agg](`${cfg.value_field} as v`)
          }) as Promise<Array<Record<string, unknown>>>
    )
    const byKey = new Map(grouped.map((r) => [keyOf(r[fk]), r.v]))
    for (const id of ids) {
      const k = keyOf(id)
      const v = byKey.get(k)
      out.set(k, v != null ? Number(v) : empty)
    }
    return out
  } catch {
    for (const id of ids) out.set(String(id), null)
    return out
  }
}

/**
 * `computeRollupTotal` for a whole page of parents: one batched read per
 * source instead of one per parent per source (a 25-row list read of
 * workflows ran the PO-junction aggregate 25 times, ~1.2s of a 2.1s request).
 * Same null rule as the single-id total: sources that answer null contribute
 * 0, all-null is null.
 */
export async function computeRollupTotalBatch(
  cfg: NormalizedRollup,
  ids: unknown[],
  hostCollection?: string
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>()
  const wanted = ids.filter((id) => id != null)
  if (wanted.length === 0) return out
  const perSource = await Promise.all(
    cfg.sources.map((source) => computeRollupValueBatch(source, wanted, hostCollection))
  )
  for (const id of wanted) {
    const k = String(id)
    const values = perSource.map((m) => m.get(k) ?? null)
    out.set(
      k,
      values.every((v) => v == null) ? null : values.reduce((s: number, v) => s + (v ?? 0), 0)
    )
  }
  return out
}

// ─── Contributor map (stored-rollup recalc) ───────────────────────────────────

/**
 * One rollup field whose value must be recomputed when a row changes in
 * `sources[].related_collection`. `parentFk` is the column on the CONTRIBUTOR
 * (child) row that points back at the parent whose rollup field needs recalc.
 */
export interface RollupContributorEntry {
  parentCollection: string
  parentFk: string
  rollupField: string
  sources: RollupSource[] // full config — recalc recomputes ALL sources, not just the triggering one
  /** Parent rows not matching this are never written (see NormalizedRollup). */
  parentFilter?: Record<string, unknown>
}

interface RollupFieldRow {
  collection: string
  field: string
  computed_formula: string | null
  computed_store: boolean | number | null
}

// Per-process cache of childCollection → contributor entries, one per app (currentTenantKey()):
// built from that app's nivaro_fields; bustRollupContributorCache() clears it after config changes.
const contributorCaches = registerAppKeyed(new Map<string, Map<string, RollupContributorEntry[]>>())
async function contributorCacheOf(): Promise<Map<string, RollupContributorEntry[]>> {
  const app = currentTenantKey()
  let map = contributorCaches.get(app)
  if (!map) {
    map = await buildContributorCache()
    contributorCaches.set(app, map)
  }
  return map
}

async function buildContributorCache(): Promise<Map<string, RollupContributorEntry[]>> {
  const map = new Map<string, RollupContributorEntry[]>()
  try {
    const rows = (await db('nivaro_fields')
      .where({ computed_type: 'rollup' })
      .whereNotNull('computed_formula')
      .select('collection', 'field', 'computed_formula', 'computed_store')) as RollupFieldRow[]

    for (const row of rows) {
      const stored = row.computed_store === true || row.computed_store === 1
      if (!stored) continue

      const cfg = parseRollupFormula(row.computed_formula)
      if (!cfg) continue

      for (const source of cfg.sources) {
        const entry: RollupContributorEntry = {
          parentCollection: row.collection,
          parentFk: source.fk_field,
          rollupField: row.field,
          sources: cfg.sources,
          parentFilter: cfg.parent_filter
        }
        const list = map.get(source.related_collection)
        if (list) list.push(entry)
        else map.set(source.related_collection, [entry])
      }
    }
  } catch {
    // nivaro_fields columns may not exist yet before migration runs — non-fatal.
  }
  return map
}

/** Every contributor entry, keyed by child collection (read-only view of the cache). */
export async function getAllRollupContributors(): Promise<
  ReadonlyMap<string, RollupContributorEntry[]>
> {
  return contributorCacheOf()
}

/** Contributor entries for rollup fields affected by a write to `childCollection`. */
export async function getRollupContributors(
  childCollection: string
): Promise<RollupContributorEntry[]> {
  return (await contributorCacheOf()).get(childCollection) ?? []
}

/**
 * Recompute EVERY stored rollup column on the given parent records. For code
 * paths that know a record was touched by a raw write (staged imports, procs)
 * and cannot name the child collection that changed — the post-import sweep.
 * One recalc per (rollup field, record); never throws.
 */
export async function recalcStoredRollupsForRecords(
  parentCollection: string,
  parentIds: unknown[]
): Promise<{ fields: string[]; records: number }> {
  if (!parentIds.length) return { fields: [], records: 0 }
  const contributorCache = await contributorCacheOf()
  const byField = new Map<string, RollupContributorEntry>()
  for (const list of contributorCache.values()) {
    for (const entry of list) {
      if (entry.parentCollection === parentCollection && !byField.has(entry.rollupField)) {
        byField.set(entry.rollupField, entry)
      }
    }
  }
  if (byField.size === 0) return { fields: [], records: 0 }
  for (const id of parentIds) {
    for (const entry of byField.values()) await recalcRollupsForParent(entry, id)
  }
  return { fields: [...byField.keys()], records: parentIds.length }
}

/**
 * The stored rollups ON `collection` that carry a parent_filter, with the
 * parent's own fields that filter reads. A write to one of those fields can
 * move the parent in or out of the rollup, and no child write announces that.
 */
export async function ownParentFilterRollups(
  collection: string
): Promise<Array<{ field: string; filterFields: string[] }>> {
  const contributorCache = await contributorCacheOf()
  const seen = new Map<string, string[]>()
  for (const list of contributorCache.values()) {
    for (const entry of list) {
      if (entry.parentCollection !== collection || !entry.parentFilter) continue
      if (seen.has(entry.rollupField)) continue
      seen.set(
        entry.rollupField,
        Object.keys(entry.parentFilter).filter((c) => IDENT_RE.test(c))
      )
    }
  }
  return [...seen].map(([field, filterFields]) => ({ field, filterFields }))
}

/**
 * Fields a CLONE of a `collection` row must not copy: its own stored rollups
 * (the copy has none of the original's children, so the total would be a
 * false figure the next child write never corrects) and the parent fields
 * their parent_filter reads (projects.pub_amount + pub_amount_follows_cars).
 */
export async function cloneDerivedFields(collection: string): Promise<string[]> {
  const contributorCache = await contributorCacheOf()
  const out: string[] = []
  for (const list of contributorCache.values()) {
    for (const entry of list) {
      if (entry.parentCollection !== collection) continue
      for (const f of [entry.rollupField, ...Object.keys(entry.parentFilter ?? {})])
        if (IDENT_RE.test(f) && !out.includes(f)) out.push(f)
    }
  }
  return out
}

/**
 * After a write to `collection` row `id` that changed `changedKeys`: recompute
 * each of the row's OWN stored rollups whose parent_filter reads one of those
 * keys (a project handed back to its CARs gets its CAR total at once; one
 * taken off them keeps its typed figure — recalcRollupsForParent skips a parent
 * the filter excludes). Returns the rollup fields recomputed. Never throws.
 */
export async function recalcOwnFilteredRollups(
  collection: string,
  id: unknown,
  changedKeys: string[]
): Promise<string[]> {
  if (id == null || changedKeys.length === 0) return []
  try {
    const keys = new Set(changedKeys)
    const own = (await ownParentFilterRollups(collection)).filter((r) =>
      r.filterFields.some((f) => keys.has(f))
    )
    if (own.length === 0) return []
    const fields = new Set(own.map((r) => r.field))
    const done: string[] = []
    for (const list of contributorCaches.get(currentTenantKey())?.values() ?? []) {
      for (const entry of list) {
        if (entry.parentCollection !== collection || !fields.has(entry.rollupField)) continue
        if (done.includes(entry.rollupField)) continue
        done.push(entry.rollupField)
        await recalcRollupsForParent(entry, id)
      }
    }
    return done
  } catch (err) {
    console.error({ err, collection }, 'Own rollup recalc failed')
    return []
  }
}

/**
 * The stored rollup fields ON `parentCollection` that a write to any of `childCollections`
 * re-derives (rt7 #9: an open page shows "Updating…" on exactly these while a nested set runs).
 * Names only; [] when none.
 */
export async function rollupFieldsFedBy(
  parentCollection: string,
  childCollections: string[]
): Promise<string[]> {
  const out = new Set<string>()
  for (const child of new Set(childCollections)) {
    for (const entry of await getRollupContributors(child))
      if (entry.parentCollection === parentCollection) out.add(entry.rollupField)
  }
  return [...out]
}

/** Clears the cached contributor map; the next lookup rebuilds it from nivaro_fields. */
/** Drop the contributor map: the current app's, or every app's outside one. */
export function bustRollupContributorCache(): void {
  const app = currentTenantKey()
  if (app) contributorCaches.delete(app)
  else contributorCaches.clear()
}

/**
 * Recompute one parent row's rollup column and write it via a raw update —
 * never createOne/updateOne, to avoid re-triggering hooks/rules/recalc.
 * Skips the write when the recomputed total matches the current value.
 * Never throws: a recalc failure must not break the write that triggered it.
 */
/**
 * Round half away from zero to `scale` decimal places, as the screen's number
 * formatting does. Float noise is dropped first (15 significant digits), so a
 * sum that is a half-cent in decimal (301.515) rounds up even though its double
 * is 301.51499999999999.
 */
export function roundToScale(v: number, scale: number): number {
  if (!Number.isFinite(v) || !Number.isInteger(scale) || scale < 0 || scale > 15) return v
  const clean = Number(Math.abs(v).toPrecision(15))
  const text = String(clean)
  const r = text.includes('e')
    ? Math.round(clean * 10 ** scale) / 10 ** scale
    : Number(`${Math.round(Number(`${text}e${scale}`))}e-${scale}`)
  return v < 0 && r !== 0 ? -r : r
}

const DECIMAL_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney'])
const TEXT_TYPES = new Set([
  'char',
  'nchar',
  'varchar',
  'nvarchar',
  'text',
  'ntext',
  'character',
  'character varying',
  'tinytext',
  'mediumtext',
  'longtext'
])
interface ColumnInfo {
  type: string
  scale: number | null
}
const columnInfoCache = registerAppKeyed(new Map<string, Promise<ColumnInfo | null>>())

/** A column's data type (lower case) and numeric scale, learnt once per app; null when unknown. */
function columnInfoOf(collection: string, column: string): Promise<ColumnInfo | null> {
  const key = `${currentTenantKey()}\u0001${collection.toLowerCase()}\u0001${column.toLowerCase()}`
  let hit = columnInfoCache.get(key)
  if (!hit) {
    hit = (async () => {
      const row =
        sqlDialect(db) === 'mssql'
          ? rawRowsOrRecordset<{ t?: unknown; s?: unknown }>(
              await db.raw(
                'SELECT TOP 1 DATA_TYPE AS t, NUMERIC_SCALE AS s FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = ? AND COLUMN_NAME = ?',
                [collection, column]
              )
            )[0]
          : ((await db('information_schema.columns')
              .where('table_name', collection)
              .where('column_name', column)
              .whereRaw(
                sqlDialect(db) === 'pg'
                  ? 'table_schema = current_schema()'
                  : 'table_schema = DATABASE()'
              )
              .first('data_type as t', 'numeric_scale as s')) as
              | { t?: unknown; s?: unknown }
              | undefined)
      if (!row) return null
      const n = row.s == null ? null : Number(row.s)
      return {
        type: String(row.t ?? '').toLowerCase(),
        scale: n != null && Number.isInteger(n) ? n : null
      }
    })().catch(() => {
      columnInfoCache.delete(key)
      return null
    })
    columnInfoCache.set(key, hit)
  }
  return hit
}

/** The scale of a decimal / numeric / money column; null for any other type or when unknown. */
export async function decimalScaleOf(collection: string, column: string): Promise<number | null> {
  const info = await columnInfoOf(collection, column)
  if (!info || !DECIMAL_TYPES.has(info.type)) return null
  return info.scale
}

/**
 * The parent id(s) as the child's link column stores them. A text link column
 * (nivaro_addendums.parent_id) compared with a number makes SQL Server convert
 * the COLUMN on every row: no index seek, and an error on the first value that
 * is not a number. Bind text for a text column; anything else is left as is.
 */
async function fkValues(cfg: RollupSource, ids: unknown[]): Promise<Knex.Value[]> {
  const info = await columnInfoOf(cfg.related_collection, cfg.fk_field)
  if (!info || !TEXT_TYPES.has(info.type)) return ids as Knex.Value[]
  return ids.map((v) => (v == null ? v : String(v))) as Knex.Value[]
}
async function fkValue(cfg: RollupSource, id: unknown): Promise<Knex.Value> {
  return (await fkValues(cfg, [id]))[0]
}

/** Forget learnt column scales (tests; a column altered at run time). */
export function clearDecimalScaleCache(): void {
  columnInfoCache.clear()
}

// A stored rollup can itself feed another stored rollup (lines → order total
// → project total). The parent write here
// is RAW, so nothing downstream would ever notice it; cascade explicitly,
// bounded so a mis-configured cycle cannot run away.
const MAX_CASCADE_DEPTH = 3

/**
 * rt9 #10: what a stored rollup reads — each source's child collection and value field (or the
 * fields its value formula names), with the child that changed when one record started it.
 */
export function rollupInputs(
  entry: Pick<RollupContributorEntry, 'sources'>,
  trigger?: { collection: string; item: unknown }
): Array<{ collection: string; field: string; item?: string }> {
  const out: Array<{ collection: string; field: string; item?: string }> = []
  for (const s of entry.sources) {
    if (!s.related_collection) continue
    const fields = s.value_field
      ? [s.value_field]
      : [...String(s.value_formula ?? '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map(
          (m) => m[1]
        )
    const item =
      trigger && trigger.collection === s.related_collection && trigger.item != null
        ? String(trigger.item)
        : undefined
    // A count reads no field: the link itself is what changed.
    const named = fields.length ? fields : s.fk_field ? [s.fk_field] : []
    for (const f of [...new Set(named)])
      out.push({ collection: s.related_collection, field: f, ...(item ? { item } : {}) })
  }
  return out
}

export async function recalcRollupsForParent(
  entry: RollupContributorEntry,
  parentId: unknown,
  depth = 0,
  /** rt9 #10: the child record whose write started this recalc, when known. */
  trigger?: { collection: string; item: unknown }
): Promise<void> {
  if (parentId == null) return
  try {
    if (entry.parentFilter) {
      const cols = Object.keys(entry.parentFilter).filter((c) => IDENT_RE.test(c))
      const parent = (await db(entry.parentCollection)
        .where({ id: parentId })
        .first(...(cols.length ? cols : ['id']))) as Record<string, unknown> | undefined
      if (!matchesParentFilter(parent, entry.parentFilter)) return
    }
    const rawTotal = await computeRollupTotal(
      { sources: entry.sources },
      parentId,
      entry.parentCollection
    )

    // Rounded like the screen rounds it before it reaches a decimal column (army 5 b01-N3:
    // 3 x 100.505 bound as the double 301.51499999999999 stored 301.51; the page showed 301.52).
    const scale = await decimalScaleOf(entry.parentCollection, entry.rollupField)
    const total = scale == null || rawTotal == null ? rawTotal : roundToScale(rawTotal, scale)

    const current = (await db(entry.parentCollection)
      .where({ id: parentId })
      .select(entry.rollupField)
      .first()) as Record<string, unknown> | undefined
    const currentRaw = current?.[entry.rollupField]
    const currentNum = currentRaw == null ? null : Number(currentRaw)

    if (currentNum === total) return

    // Two recalcs of neighbouring parents (same page) can deadlock on the plain UPDATE (prod
    // 2026-11-13: units.total_unit_cost, twice in 5 s). Setting the recomputed total again is
    // idempotent, so the loser retries instead of leaving the parent stale.
    await withDeadlockRetry(
      () =>
        db(entry.parentCollection)
          .where({ id: parentId })
          .update({ [entry.rollupField]: total }),
      { retries: 2 }
    )
    noteDerivedWrite('rollup')
    void import('./derived-causes.js')
      .then(({ noteDerivedCauses }) =>
        noteDerivedCauses(entry.parentCollection, parentId, [
          {
            field: entry.rollupField,
            kind: 'rollup',
            from: currentNum,
            to: total,
            inputs: rollupInputs(entry, trigger)
          }
        ])
      )
      .catch(() => {})
    // #1875 — a raw write: tell open pages the parent's total moved.
    void import('./raw-write-announcer.js')
      .then(({ announceRawWrites }) =>
        announceRawWrites(entry.parentCollection, [parentId as string | number], {
          action: 'update',
          changed_fields: [entry.rollupField],
          source: 'rollup',
          apiOnly: true
        })
      )
      .catch(() => {})
    // Cascade: is this parent row itself a contributor to a stored rollup on
    // ITS parent? Only when one of those rollups reads the field we just wrote.
    if (depth < MAX_CASCADE_DEPTH) {
      const grand = (await getRollupContributors(entry.parentCollection)).filter((g) =>
        g.sources.some(
          (s) =>
            s.related_collection === entry.parentCollection &&
            (s.value_field === entry.rollupField ||
              (s.value_formula ?? '').includes(`{{${entry.rollupField}}}`))
        )
      )
      if (grand.length > 0) {
        const fks = [...new Set(grand.map((g) => g.parentFk))]
        const row = (await db(entry.parentCollection)
          .where({ id: parentId })
          .first(...fks)) as Record<string, unknown> | undefined
        for (const g of grand) {
          const gid = row?.[g.parentFk]
          if (gid != null)
            await recalcRollupsForParent(g, gid, depth + 1, {
              collection: entry.parentCollection,
              item: parentId
            })
        }
      }
    }
  } catch (err) {
    console.error(
      { err, parentCollection: entry.parentCollection, rollupField: entry.rollupField, parentId },
      'Rollup recalc failed'
    )
    // swallow — recalc must never break the write that triggered it
    const { countSwallow } = await import('./swallow-counter.js')
    countSwallow('rollup-recalc', err)
  }
}

/**
 * Recalc every rollup affected by a write to `childCollection` touching `row`
 * (and `previousRow`, when its parentFk value differs, for the dual recalc on
 * an FK change — both the old and new parent get recomputed). No-op when the
 * collection has no rollup contributors.
 */
export async function recalcAffectedRollups(
  childCollection: string,
  row: Record<string, unknown> | null,
  previousRow?: Record<string, unknown> | null
): Promise<void> {
  try {
    const entries = await getRollupContributors(childCollection)
    if (!entries.length) return

    for (const entry of entries) {
      const ids = new Set<unknown>()
      const rowId = row?.[entry.parentFk]
      const prevId = previousRow?.[entry.parentFk]
      if (rowId != null) ids.add(rowId)
      if (prevId != null) ids.add(prevId)

      const trigger = row?.id != null ? { collection: childCollection, item: row.id } : undefined
      for (const id of ids) {
        await recalcRollupsForParent(entry, id, 0, trigger)
      }
    }
  } catch (err) {
    console.error({ err, childCollection }, 'Rollup recalc failed for child collection')
    // swallow — recalc must never break the write that triggered it
    const { countSwallow } = await import('./swallow-counter.js')
    countSwallow('rollup-recalc-affected', err)
  }
}

/**
 * Bulk variant for import/bulk-write paths (Task 3): recalc rollups for an
 * explicit set of parent ids per child collection, rather than deriving ids
 * from a single row/previousRow pair.
 */
export async function recalcCollectionsParents(
  pairs: Array<{ childCollection: string; parentIds: unknown[] }>
): Promise<void> {
  for (const { childCollection, parentIds } of pairs) {
    if (!parentIds.length) continue
    const entries = await getRollupContributors(childCollection)
    for (const entry of entries) {
      for (const id of parentIds) {
        await recalcRollupsForParent(entry, id)
      }
    }
  }
}

/** rawRows, plus the `{ recordset }` shape a raw tedious result can carry. */
function rawRowsOrRecordset<T>(res: unknown): T[] {
  const rs = (res as { recordset?: T[] } | null)?.recordset
  return Array.isArray(rs) ? rs : rawRows<T>(res)
}
