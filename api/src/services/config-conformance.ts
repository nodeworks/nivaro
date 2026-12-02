import { approxRowCount, listColumnNames } from '../db/dialect/catalog.js'
import { db } from '../db/index.js'
import { likeCi } from '../db/sql-dialect.js'
import { integrityChangedFor } from '../lib/integrity-notify.js'
import { registerAppKeyed } from './app-forget.js'
import { appKey, dropAppEntries } from './app-keyed.js'
import { selectInChunks } from './db-batch.js'
import { RowRuleLookupCache } from './field-rules.js'
import {
  type IntegrityCheck,
  integrityCheckCounts,
  integrityChecksFor
} from './integrity-checks.js'
import { getIo } from './io-holder.js'
import { layoutCascadeOverrides } from './layout-cascades.js'
import { buildCascade, type CascadeRule, resolveOptionFilter } from './picker-rules.js'
import { getLabels } from './queues.js'
import { reachableGroupedLayouts } from './reachable-layouts.js'
import { emitRecordEvent } from './record-events.js'
import { failingLints } from './row-lints.js'
import {
  type GridFieldConfig,
  type GridLintConfig,
  type GridRuleConfig,
  gridFieldConfigsFor,
  gridLintConfigsFor,
  gridRuleConfigsFor,
  parentContextFrom,
  parentFieldsFor,
  planRowRuleChanges
} from './row-rules-apply.js'
import { currentTenantKey, tenantScopedRoom } from './tenant-rooms.js'
import { applyValidationRule, type ValidationRule } from './validation-rules.js'

/**
 * Config conformance — which items would FAIL their own form if someone
 * opened them today.
 *
 * Field config accumulates (required flags, validation rules, cascade
 * filters) while the data underneath predates it, drifts through imports, or
 * loses eligibility when a parent link changes — the classic symptom being a
 * picker showing "this value is not an available option". This sweep
 * compiles the CURRENT field config into checks and evaluates real rows
 * against it, so admins see the whole backlog instead of discovering rows
 * one form-open at a time.
 *
 * Everything is batched per chunk: junction sets for M2M cascade parents are
 * one query per rule per chunk, availability is one query per rule per chunk
 * over the DISTINCT child values — never per row. Rules the sweep cannot
 * evaluate faithfully (dotted filter columns, $parent token filters) are
 * skipped rather than guessed: a false "broken" flag costs more trust than a
 * silent skip.
 */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const CHUNK = 500
const DEFAULT_ROW_CAP = 5000
/** Distinct per-row filters judged per chunk for one rule (#747): rows that
 *  share a parent share a filter, so this is rarely reached. */
const MAX_FILTER_GROUPS = 200

/** #747 — a cascade whose filter column is a dotted path or walks a to-many
 *  alias: compiled per row through the form's own cascade builder and judged
 *  with applyFilterToQuery. */
export interface PathCascadeCheck extends CascadeCheck {
  rule: CascadeRule
}

/** #747 — an option_filter with `$parent.<field>` tokens. The tokens read the
 *  record itself when it carries those fields, else the record a grid shows it
 *  under (`parentVia` = the row's FK to that record). */
export interface ParentOptionFilterCheck extends OptionFilterCheck {
  tokens: string[]
  parentVia: { fk: string; collection: string } | null
  /** Token fields that are M2M aliases on the context collection. */
  aliases: Record<string, { table: string; srcFk: string; tgtFk: string }>
}

export interface CascadeCheck {
  field: string
  fieldLabel: string
  parent_field: string
  parentLabel: string
  /** Parent is an M2M alias on the source collection (value = junction set). */
  parentIsM2M: boolean
  parentJunction?: { table: string; srcFk: string; tgtFk: string }
  /** The cascaded field itself is an M2M alias — its "value" is the set of
   *  linked ids, each of which must be available under the parent. */
  childIsM2M: boolean
  childJunction?: { table: string; srcFk: string; tgtFk: string }
  /** Target collection the child value(s) point at. */
  target: string
  filter_column: string
  /** Filter column is an M2M alias on the TARGET collection. */
  filterIsM2M: boolean
  filterJunction?: { table: string; srcFk: string; tgtFk: string }
}

interface RequiredCheck {
  field: string
  label: string
  kind: 'column' | 'm2m'
  junction?: { table: string; srcFk: string; tgtFk: string }
}

interface DisplayToken {
  raw: string
  /** Pre-resolved M2O hops for a dotted token; empty for a plain column. */
  hops: Array<{ fk: string; target: string }>
  /** The column read at the end of the hop chain (or directly on the row). */
  leaf: string
}

interface DateOffsetCheck {
  field: string
  label: string
  /** 'min' | 'max' days from the record's CREATION date — the historical
   *  reading of a from-today rule. */
  op: 'min' | 'max'
  days: number
  baseline: string
}

/** An M2O column whose picker is narrowed by the field's own `option_filter`
 *  (an active-only picker, a CIFA column that hides catalogue defaults): a
 *  stored value the picker would no longer offer. Only STATIC filters are
 *  swept — one with `$parent.<field>` tokens depends on the open record and
 *  is judged by the grid at render time instead. */
export interface OptionFilterCheck {
  field: string
  fieldLabel: string
  target: string
  filter: Record<string, unknown>
  /** The picker's pinned defaults (`pinned_options`): the row's PARENT
   *  record (reached through `childFk`) links a `parent_collection` record
   *  via `parent_field`, and that record's `source_field` is offered at the
   *  top of the picker outside the filter — so it is never stale for that
   *  row, exactly as the picker never flags it. */
  pinnedSources: Array<{
    childFk: string
    parentField: string
    parentCollection: string
    sourceField: string
  }>
}

interface CompiledChecks {
  collection: string
  requiredFields: RequiredCheck[]
  validation: Array<{ field: string; label: string; rules: ValidationRule[] }>
  dateOffsets: DateOffsetCheck[]
  cascades: CascadeCheck[]
  pathCascades: PathCascadeCheck[]
  optionFilters: OptionFilterCheck[]
  parentOptionFilters: ParentOptionFilterCheck[]
  /** Display-template parts — a record whose parts all resolve empty renders
   *  as its internal id everywhere labels are used. */
  displayTokens: DisplayToken[]
  /** Inline-grid row rules (task / labor price / line type autofill) judged
   *  against every SAVED child row of each record. */
  rowRules: RowRuleCheck[]
  /** Inline-grid row lints (`options.row_lints`) — the grid's amber triangle,
   *  judged per saved line. Never auto-fixed. */
  rowLints: RowLintCheck[]
  /** #817 — inline-grid lines' own required flags + validation rules. */
  rowFields: RowFieldCheck[]
  /** Extension-registered checks (services/integrity-checks.ts) — judged over
   *  the batch's ids by the extension that owns the domain. */
  external: IntegrityCheck[]
  /** Rules present in config but not evaluable by this sweep. */
  skipped: string[]
}

export interface RowLintCheck extends GridLintConfig {
  lineField: string | null
}

export interface RowFieldCheck extends GridFieldConfig {
  lineField: string | null
}

export interface RowRuleCheck extends GridRuleConfig {
  /** Child column used to name a line in messages ("Line 3"), when present. */
  lineField: string | null
  /** Child field labels + display hints for the message. */
  childFields: Map<string, { label: string; currency: boolean; relatedCollection: string | null }>
}

function parseJson<T>(raw: unknown): T | null {
  if (raw == null) return null
  if (typeof raw === 'object') return raw as T
  try {
    return JSON.parse(String(raw)) as T
  } catch {
    return null
  }
}

const label = (field: string) =>
  field
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    // Title-casing a machine name turns "po_line_type" into "Po Line Type";
    // the acronyms people actually read stay upper-case.
    .replace(/\b(Po|Id|Sku|Cifa|Req|Mwf|Sla)\b/g, (m) => m.toUpperCase())

/** Calendar day (UTC ms at midnight) from a Date or date-ish string; bare
 *  yyyy-mm-dd parses without timezone shifting. */
function parseDay(v: unknown): number | null {
  if (v == null || v === '') return null
  if (v instanceof Date) return Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate())
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const t = Date.parse(String(v))
  if (Number.isNaN(t)) return null
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

// Per app (appKey): apps on one shared deployment may sit at different schema versions.
const physicalColsCache = registerAppKeyed(new Map<string, Set<string>>())
async function hasPhysicalColumn(table: string, column: string): Promise<boolean> {
  const key = appKey(table)
  let cols = physicalColsCache.get(key)
  if (!cols) {
    cols = new Set(await listColumnNames(db, table))
    physicalColsCache.set(key, cols)
  }
  return cols.has(column)
}

/** Resolve an M2M alias field to its junction wiring. The alias relation row
 *  carries junction_field as the pairing marker (many = junction table,
 *  many_field = fk to the alias's own collection, junction_field = fk to the
 *  target) — the same reading the auto-id and scope resolvers use. The
 *  companion leg (same junction, many_field = tgtFk) names the TARGET
 *  collection when it exists. */
async function resolveAlias(
  collection: string,
  alias: string
): Promise<{ table: string; srcFk: string; tgtFk: string; target: string | null } | null> {
  const rel = (await db('nivaro_relations')
    .where({ one_collection: collection, one_field: alias })
    .whereNotNull('junction_field')
    .first('many_collection', 'many_field', 'junction_field')) as
    | { many_collection: string; many_field: string; junction_field: string }
    | undefined
  if (!rel) return null
  if (![rel.many_collection, rel.many_field, rel.junction_field].every((v) => IDENT.test(v))) {
    return null
  }
  const companion = (await db('nivaro_relations')
    .where({ many_collection: rel.many_collection, many_field: rel.junction_field })
    .first('one_collection')) as { one_collection: string | null } | undefined
  const target =
    companion?.one_collection && IDENT.test(companion.one_collection)
      ? companion.one_collection
      : null
  return { table: rel.many_collection, srcFk: rel.many_field, tgtFk: rel.junction_field, target }
}

/** Which grouped layouts show each field. A field absent from SOME grouped
 *  layout is layout-dependent: records opened on that layout never see it,
 *  so a required/validation finding would be a false positive for them (the
 *  CAR/PUB workflows case — vendor is required on the default layout but the
 *  pub-request layout has no vendor at all). */
async function layoutPresence(
  collection: string
): Promise<{ layouts: Array<{ id: number; name: string }>; visibleOn: Map<string, Set<number>> }> {
  // Only layouts a record can actually OPEN as its form gate the checks
  // (reachable-layouts.ts): counting unreachable or create_hidden ones gated
  // EVERY required field out of collections that use per-record variants.
  const layouts = await reachableGroupedLayouts(collection)
  const visibleOn = new Map<string, Set<number>>()
  if (layouts.length === 0) return { layouts, visibleOn }
  const assignments = (await db('nivaro_layout_field_assignments')
    .whereIn(
      'layout_id',
      layouts.map((l) => l.id)
    )
    .where('is_visible', true)
    .select('layout_id', 'field')) as Array<{ layout_id: number; field: string }>
  for (const a of assignments) {
    if (!visibleOn.has(a.field)) visibleOn.set(a.field, new Set())
    visibleOn.get(a.field)?.add(a.layout_id)
  }
  return { layouts, visibleOn }
}

/** Whether the integrity sweep judges a field validation rule. A SOFT rule
 *  is a note the form shows while typing ("No warehouse serves this region
 *  yet … You can still save") — never an integrity issue: it kept a fully
 *  filled record at "99% · 1 issue" with nothing its creator could fix
 *  (army8 b02). */
export function sweptByIntegrity(rule: ValidationRule | null | undefined): boolean {
  return !!rule && !rule.soft
}

export async function compileChecks(collection: string): Promise<CompiledChecks> {
  const fields = (await db('nivaro_fields')
    .where({ collection })
    .select(
      'field',
      'label',
      'required',
      'validation_rules',
      'dependency_config',
      'options'
    )) as Array<{
    field: string
    label: string | null
    required: unknown
    validation_rules: unknown
    dependency_config: unknown
    options: unknown
  }>

  // Human labels, the way the FORM shows them: the active layout's
  // assignment label wins (that's where "Zone" and "Ship-To Contact" live),
  // then the field's own label, then a title-cased machine name.
  const labelMap = new Map<string, string>()
  for (const f of fields) {
    if (f.label) labelMap.set(f.field, f.label)
  }
  const activeLayout = (await db('nivaro_collection_layouts')
    .where({ collection, layout_type: 'grouped', is_active: true })
    .first('id')) as { id: number } | undefined
  if (activeLayout) {
    const asg = (await db('nivaro_layout_field_assignments')
      .where('layout_id', activeLayout.id)
      .select('field', 'label_override', 'overrides')) as Array<{
      field: string
      label_override: string | null
      overrides: unknown
    }>
    for (const a of asg) {
      const o = parseJson<{ label?: string }>(a.overrides)
      const l = o?.label || a.label_override
      if (l) labelMap.set(a.field, l)
    }
  }
  const labelFor = (field: string): string => labelMap.get(field) ?? label(field)

  const out: CompiledChecks = {
    collection,
    requiredFields: [],
    validation: [],
    cascades: [],
    pathCascades: [],
    rowFields: [],
    optionFilters: [],
    parentOptionFilters: [],
    displayTokens: [],
    dateOffsets: [],
    rowRules: [],
    rowLints: [],
    external: [],
    skipped: []
  }
  const { layouts, visibleOn } = await layoutPresence(collection)
  // Forms that give a picker their own cascade list (placement cascade_filters):
  // which list binds a record depends on its form, so such a field's cascade
  // is layout-dependent — skipped honestly, like the form-entry rules.
  const formCascades = await layoutCascadeOverrides(collection).catch(() => null)
  // Creation-timestamp column for the historical reading of date-offset
  // rules ("at least 7 days from today" AT ENTRY = delivery >= created + 7).
  const creationBaseline = (await hasPhysicalColumn(collection, 'date_created'))
    ? 'date_created'
    : (await hasPhysicalColumn(collection, 'created_at'))
      ? 'created_at'
      : null

  // Display template completeness — each {{token}} should resolve to a value,
  // or the record renders as its internal id in pickers, queues and labels.
  const meta = (await db('nivaro_collections').where({ collection }).first('display_template')) as
    | { display_template: string | null }
    | undefined
  for (const m of String(meta?.display_template ?? '').matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
    const path = m[1].split('.')
    if (path.length > 3 || path.some((seg) => !IDENT.test(seg))) {
      out.skipped.push(`display template token {{${m[1]}}} not evaluable`)
      continue
    }
    const hops: Array<{ fk: string; target: string }> = []
    let cur = collection
    let ok = true
    for (let i = 0; i < path.length - 1; i++) {
      const rel = (await db('nivaro_relations')
        .where({ many_collection: cur, many_field: path[i] })
        .whereNull('junction_field')
        .first('one_collection')) as { one_collection: string | null } | undefined
      if (!rel?.one_collection || !IDENT.test(rel.one_collection)) {
        ok = false
        break
      }
      hops.push({ fk: path[i], target: rel.one_collection })
      cur = rel.one_collection
    }
    if (!ok) {
      out.skipped.push(`display template token {{${m[1]}}} not evaluable`)
      continue
    }
    out.displayTokens.push({ raw: m[1], hops, leaf: path[path.length - 1] })
  }

  // A form-entry rule (required/validation) only binds records whose layout
  // actually SHOWS the field. With multiple grouped layouts we cannot know
  // per record which one a host renders, so a field absent from any of them
  // is layout-dependent — skipped honestly rather than flagged wrongly.
  const onEveryLayout = (field: string): { ok: boolean; missing: string[] } => {
    if (layouts.length === 0) return { ok: true, missing: [] }
    const present = visibleOn.get(field) ?? new Set<number>()
    const missing = layouts.filter((l) => !present.has(l.id)).map((l) => l.name)
    return { ok: missing.length === 0, missing }
  }

  for (const f of fields) {
    if (!IDENT.test(f.field)) continue
    if (f.required === true || f.required === 1) {
      const presence = onEveryLayout(f.field)
      if (!presence.ok) {
        out.skipped.push(
          `${f.field}: required, but layout-dependent (not on ${presence.missing.join(', ')})`
        )
      } else {
        const alias = await resolveAlias(collection, f.field)
        out.requiredFields.push(
          alias
            ? { field: f.field, label: labelFor(f.field), kind: 'm2m', junction: alias }
            : { field: f.field, label: labelFor(f.field), kind: 'column' }
        )
      }
    }
    const rules = parseJson<ValidationRule[]>(f.validation_rules)
    if (Array.isArray(rules) && rules.length > 0) {
      // Date-offset rules ('at least N days from today') judge the moment of
      // ENTRY — every record naturally ages past them, so a naive history
      // sweep flags perfectly good records. The historically faithful form
      // compares against the record's CREATION date instead: a violation
      // means the rule was already broken when the value was set (imports,
      // API writes) — that we CAN check.
      const sweepable: ValidationRule[] = []
      for (const r of rules) {
        if (!sweptByIntegrity(r)) continue
        if (r.type === 'min_days_from_today' || r.type === 'max_days_from_today') {
          const days = Number(r.value)
          if (creationBaseline && Number.isFinite(days)) {
            out.dateOffsets.push({
              field: f.field,
              label: labelFor(f.field),
              op: r.type === 'min_days_from_today' ? 'min' : 'max',
              days,
              baseline: creationBaseline
            })
          } else {
            out.skipped.push(
              `${f.field}: date-offset rule needs a creation timestamp column to check historically`
            )
          }
        } else {
          sweepable.push(r)
        }
      }
      if (sweepable.length > 0) {
        const presence = onEveryLayout(f.field)
        if (!presence.ok) {
          out.skipped.push(
            `${f.field}: validation rules, but layout-dependent (not on ${presence.missing.join(', ')})`
          )
        } else {
          out.validation.push({ field: f.field, label: labelFor(f.field), rules: sweepable })
        }
      }
    }
    const dep = parseJson<{
      cascade_filters?: Array<{
        parent_field?: string
        filter_column?: string
        filter_is_m2m?: boolean
        filter_via_many?: boolean
        value_map?: Record<string, unknown>
        value_map_default?: unknown
        show_all_if_no_parent?: boolean
      }>
    }>(f.dependency_config)
    const ownLists = (formCascades?.byField.get(f.field) ?? []).filter(
      (x) => JSON.stringify(x.rules) !== JSON.stringify(dep?.cascade_filters ?? [])
    )
    if (ownLists.length > 0) {
      out.skipped.push(
        `${f.field}: cascade rules differ per form (own rules on ${ownLists
          .map((x) => x.layoutName)
          .join(', ')})`
      )
    }
    for (const c of ownLists.length > 0 ? [] : (dep?.cascade_filters ?? [])) {
      if (!c.parent_field || !c.filter_column) continue
      const isPath = c.filter_column.includes('.') || !!c.filter_via_many
      if (
        !IDENT.test(c.parent_field) ||
        !c.filter_column.split('.').every((seg) => IDENT.test(seg))
      )
        continue
      // The cascaded field is either a plain M2O column or an M2M alias —
      // an alias's "value" is its junction set, each link checked.
      let target: string | null = null
      let childIsM2M = false
      let childJunction: { table: string; srcFk: string; tgtFk: string } | undefined
      const m2o = (await db('nivaro_relations')
        .where({ many_collection: collection, many_field: f.field })
        .whereNull('junction_field')
        .first('one_collection')) as { one_collection: string | null } | undefined
      if (m2o?.one_collection && IDENT.test(m2o.one_collection)) {
        target = m2o.one_collection
      } else {
        const childAlias = await resolveAlias(collection, f.field)
        if (childAlias?.target) {
          childIsM2M = true
          childJunction = childAlias
          target = childAlias.target
        }
      }
      if (!target) {
        out.skipped.push(`${f.field}: cascade target unresolvable`)
        continue
      }
      const check: CascadeCheck = {
        field: f.field,
        fieldLabel: labelFor(f.field),
        parent_field: c.parent_field,
        parentLabel: labelFor(c.parent_field),
        parentIsM2M: false,
        childIsM2M,
        childJunction,
        target,
        filter_column: c.filter_column,
        filterIsM2M: false
      }
      // Parent may be an M2M alias on the source collection.
      const parentAlias = await resolveAlias(collection, c.parent_field)
      if (parentAlias) {
        check.parentIsM2M = true
        check.parentJunction = parentAlias
      }
      // #747 — dotted / via-many paths: the form's own cascade builder makes
      // the filter per row and applyFilterToQuery judges it.
      if (isPath) {
        out.pathCascades.push({ ...check, rule: c as CascadeRule })
        continue
      }
      // The filter column's mode comes from the TARGET's schema, never from
      // the config flag — the client's filter compiler resolves alias columns
      // transparently, so real configs routinely omit filter_is_m2m on
      // columns that are aliases (a category filtered by the parent's
      // regions M2M was the live example).
      const filterAlias = await resolveAlias(check.target, c.filter_column)
      if (filterAlias) {
        check.filterIsM2M = true
        check.filterJunction = filterAlias
      } else if (!(await hasPhysicalColumn(check.target, c.filter_column))) {
        out.skipped.push(
          `${f.field}: cascade filter ${check.target}.${c.filter_column} is neither a column nor an alias`
        )
        continue
      }
      out.cascades.push(check)
    }
  }

  // ── option_filter availability ───────────────────────────────────────────
  for (const f of fields) {
    if (!IDENT.test(f.field)) continue
    const opts = parseJson<{
      option_filter?: unknown
      pinned_options?: Array<{
        parent_collection?: string
        source_field?: string
        parent_field?: string
      }>
    }>(f.options)
    const filter = opts?.option_filter
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) continue
    const tokenFields = [
      ...new Set(
        [...JSON.stringify(filter).matchAll(/"\$parent\.([A-Za-z_][A-Za-z0-9_]*)"/g)].map(
          (m) => m[1]
        )
      )
    ]
    const m2o = (await db('nivaro_relations')
      .where({ many_collection: collection, many_field: f.field })
      .whereNull('junction_field')
      .first('one_collection')) as { one_collection: string | null } | undefined
    if (!m2o?.one_collection || !IDENT.test(m2o.one_collection)) continue
    const pinnedSources: OptionFilterCheck['pinnedSources'] = []
    for (const p of opts?.pinned_options ?? []) {
      if (
        typeof p?.parent_collection !== 'string' ||
        typeof p?.source_field !== 'string' ||
        typeof p?.parent_field !== 'string' ||
        !IDENT.test(p.parent_collection) ||
        !IDENT.test(p.source_field) ||
        !IDENT.test(p.parent_field)
      )
        continue
      // The row's FK to its parent: an M2O on this collection whose target
      // carries `parent_field` pointing at `parent_collection`.
      const fks = (await db('nivaro_relations')
        .where({ many_collection: collection })
        .whereNull('junction_field')
        .select('many_field', 'one_collection')) as Array<{
        many_field: string
        one_collection: string | null
      }>
      let childFk: string | null = null
      for (const r of fks) {
        if (!r.one_collection || !IDENT.test(r.many_field)) continue
        const hop = await db('nivaro_relations')
          .where({
            many_collection: r.one_collection,
            many_field: p.parent_field,
            one_collection: p.parent_collection
          })
          .whereNull('junction_field')
          .first('id')
        if (hop) {
          childFk = r.many_field
          break
        }
      }
      if (!childFk) continue
      if (
        !pinnedSources.some(
          (x) =>
            x.childFk === childFk &&
            x.parentField === p.parent_field &&
            x.parentCollection === p.parent_collection &&
            x.sourceField === p.source_field
        )
      ) {
        pinnedSources.push({
          childFk,
          parentField: p.parent_field,
          parentCollection: p.parent_collection,
          sourceField: p.source_field
        })
      }
    }
    const base: OptionFilterCheck = {
      field: f.field,
      fieldLabel: labelFor(f.field),
      target: m2o.one_collection,
      filter: filter as Record<string, unknown>,
      pinnedSources
    }
    if (tokenFields.length === 0) {
      out.optionFilters.push(base)
      continue
    }
    // #747 — which record do the tokens read? The record itself when it
    // carries every token field (a column or an M2M alias), else the record
    // a grid shows it under: an FK on this collection whose target has an
    // O2M alias back over it (it IS a grid child) and carries the fields.
    const carries = async (ctx: string) => {
      const aliases: ParentOptionFilterCheck['aliases'] = {}
      for (const t of tokenFields) {
        if (t === 'id') continue
        if (await hasPhysicalColumn(ctx, t)) continue
        const a = await resolveAlias(ctx, t)
        if (!a) return null
        aliases[t] = { table: a.table, srcFk: a.srcFk, tgtFk: a.tgtFk }
      }
      return aliases
    }
    let parentVia: ParentOptionFilterCheck['parentVia'] = null
    let aliases = await carries(collection)
    if (!aliases) {
      const gridParents = (await db('nivaro_relations')
        .where({ many_collection: collection })
        .whereNull('junction_field')
        .whereNotNull('one_field')
        .select('many_field', 'one_collection')) as Array<{
        many_field: string
        one_collection: string | null
      }>
      for (const g of gridParents) {
        if (!g.one_collection || !IDENT.test(g.one_collection) || !IDENT.test(g.many_field))
          continue
        const found = await carries(g.one_collection)
        if (found) {
          aliases = found
          parentVia = { fk: g.many_field, collection: g.one_collection }
          break
        }
      }
    }
    if (!aliases) {
      out.skipped.push(`${f.field}: option_filter reads $parent fields no record carries`)
      continue
    }
    out.parentOptionFilters.push({ ...base, tokens: tokenFields, parentVia, aliases })
  }

  // ── inline-grid row rules ────────────────────────────────────────────────
  // The same rules the grid runs as a line is typed and the API runs on a
  // line create: a saved line whose stored target differs from what the
  // rules derive TODAY is the "labor line priced at $40" class of drift.
  for (const cfg of await gridRuleConfigsFor(collection).catch(() => [] as GridRuleConfig[])) {
    const childFieldRows = (await db('nivaro_fields')
      .where({ collection: cfg.childCollection })
      .select('field', 'label', 'options')) as Array<{
      field: string
      label: string | null
      options: unknown
    }>
    const childRels = (await db('nivaro_relations')
      .where({ many_collection: cfg.childCollection })
      .whereNotNull('one_collection')
      .select('many_field', 'one_collection')) as Array<{
      many_field: string
      one_collection: string
    }>
    const childFields = new Map<
      string,
      { label: string; currency: boolean; relatedCollection: string | null }
    >()
    for (const f of childFieldRows) {
      const o = parseJson<{ format?: string }>(f.options)
      childFields.set(f.field, {
        label: f.label || label(f.field),
        currency: o?.format === 'currency' || /price|amount|cost|total/i.test(f.field),
        relatedCollection: childRels.find((r) => r.many_field === f.field)?.one_collection ?? null
      })
    }
    const lineField = (await hasPhysicalColumn(cfg.childCollection, 'line_number'))
      ? 'line_number'
      : null
    out.rowRules.push({ ...cfg, lineField, childFields })
  }
  for (const cfg of await gridFieldConfigsFor(collection).catch(() => [] as GridFieldConfig[])) {
    const lineField = (await hasPhysicalColumn(cfg.childCollection, 'line_number'))
      ? 'line_number'
      : null
    out.rowFields.push({ ...cfg, lineField })
  }
  for (const cfg of await gridLintConfigsFor(collection).catch(() => [] as GridLintConfig[])) {
    const lineField = (await hasPhysicalColumn(cfg.childCollection, 'line_number'))
      ? 'line_number'
      : null
    out.rowLints.push({ ...cfg, lineField })
  }
  out.external = integrityChecksFor(collection)
  return out
}

export interface CollectionCheckSummary {
  collection: string
  required: number
  validation: number
  cascade: number
  /** Inline grids on the active layout carrying row rules. */
  row_rules: number
  /** Inline grids on the active layout carrying row lints (#766). */
  row_lints: number
  /** Extension-registered checks. */
  external: number
  skipped: number
}

/**
 * Per-collection check counts for the picker, computed from THREE bulk
 * queries instead of compiling every collection serially (230 collections x
 * several ~37ms round trips each made the dropdown take seconds). Counts are
 * a preview — exact compilation (alias resolution etc.) happens at run time.
 */
export async function summarizeAllCollections(): Promise<Map<string, CollectionCheckSummary>> {
  const [fields, layouts, assignments] = await Promise.all([
    db('nivaro_fields')
      .where((qb) =>
        qb
          .where('required', true)
          .orWhereNotNull('validation_rules')
          .orWhereNotNull('dependency_config')
          .orWhere('options', 'like', '%option_filter%')
      )
      .select(
        'collection',
        'field',
        'required',
        'validation_rules',
        'dependency_config',
        'options'
      ) as Promise<
      Array<{
        collection: string
        field: string
        options: unknown
        required: unknown
        validation_rules: unknown
        dependency_config: unknown
      }>
    >,
    db('nivaro_collection_layouts')
      .where('layout_type', 'grouped')
      // Same reachability rule as reachable-layouts.ts — the two must not drift.
      .where((qb) =>
        qb
          .where('is_active', true)
          .orWhere((q2) => q2.whereNotNull('slug').where('create_hidden', false))
      )
      .select('id', 'collection') as Promise<Array<{ id: number; collection: string }>>,
    db('nivaro_layout_field_assignments')
      .where('is_visible', true)
      .select('layout_id', 'field') as Promise<Array<{ layout_id: number; field: string }>>
  ])

  const layoutsByCollection = new Map<string, number[]>()
  for (const l of layouts) {
    if (!layoutsByCollection.has(l.collection)) layoutsByCollection.set(l.collection, [])
    layoutsByCollection.get(l.collection)?.push(l.id)
  }
  const visibleByLayout = new Map<number, Set<string>>()
  for (const a of assignments) {
    if (!visibleByLayout.has(a.layout_id)) visibleByLayout.set(a.layout_id, new Set())
    visibleByLayout.get(a.layout_id)?.add(a.field)
  }
  const onEvery = (collection: string, field: string): boolean => {
    const ids = layoutsByCollection.get(collection)
    if (!ids || ids.length === 0) return true
    return ids.every((id) => visibleByLayout.get(id)?.has(field))
  }

  const out = new Map<string, CollectionCheckSummary>()
  const entry = (collection: string): CollectionCheckSummary => {
    let e = out.get(collection)
    if (!e) {
      e = {
        collection,
        required: 0,
        validation: 0,
        cascade: 0,
        row_rules: 0,
        row_lints: 0,
        external: 0,
        skipped: 0
      }
      out.set(collection, e)
    }
    return e
  }
  for (const f of fields) {
    if (!IDENT.test(f.collection) || /^nivaro_|^directus_/i.test(f.collection)) continue
    if (!IDENT.test(f.field)) continue
    const e = entry(f.collection)
    const bound = onEvery(f.collection, f.field)
    if (f.required === true || f.required === 1) {
      if (bound) e.required++
      else e.skipped++
    }
    const rules = parseJson<ValidationRule[]>(f.validation_rules)
    if (Array.isArray(rules) && rules.length > 0) {
      if (bound) e.validation++
      else e.skipped++
    }
    const dep = parseJson<{
      cascade_filters?: Array<{
        parent_field?: string
        filter_column?: string
        filter_via_many?: boolean
      }>
    }>(f.dependency_config)
    for (const c of dep?.cascade_filters ?? []) {
      if (!c.parent_field || !c.filter_column) continue
      e.cascade++
    }
    const optFilter = parseJson<{ option_filter?: unknown }>(f.options)?.option_filter
    if (optFilter && typeof optFilter === 'object') e.cascade++
  }
  // Grids with row rules on ACTIVE grouped layouts — one query, LIKE-narrowed
  // to the handful of assignment rows that carry them.
  const gridRows = (await db('nivaro_layout_field_assignments as a')
    .join('nivaro_collection_layouts as l', 'l.id', 'a.layout_id')
    .where('l.is_active', true)
    .where('l.layout_type', 'grouped')
    .whereRaw(`a.overrides ${likeCi(db)} '%row_rules%'`)
    .select('l.collection')
    .catch(() => [])) as Array<{ collection: string }>
  for (const g of gridRows) {
    if (!IDENT.test(g.collection) || /^nivaro_|^directus_/i.test(g.collection)) continue
    entry(g.collection).row_rules++
  }
  const lintRows = (await db('nivaro_layout_field_assignments as a')
    .join('nivaro_collection_layouts as l', 'l.id', 'a.layout_id')
    .where('l.is_active', true)
    .where('l.layout_type', 'grouped')
    .whereRaw(`a.overrides ${likeCi(db)} '%row_lints%'`)
    .select('l.collection')
    .catch(() => [])) as Array<{ collection: string }>
  for (const g of lintRows) {
    if (!IDENT.test(g.collection) || /^nivaro_|^directus_/i.test(g.collection)) continue
    entry(g.collection).row_lints++
  }
  for (const [collection, n] of integrityCheckCounts()) {
    if (!IDENT.test(collection) || /^nivaro_|^directus_/i.test(collection)) continue
    entry(collection).external += n
  }
  return out
}

export interface ConformanceSummary {
  checked: number
  violations: number
  truncated: boolean
  ruleCounts: Record<string, number>
  fieldCounts: Record<string, number>
}

/**
 * #1973 — a sweep's progress, live: counts and the collection name only (the
 * findings themselves are re-read through the permission-checked run route).
 * To the admin-only `conformance` watch room of the current tenant.
 */
function emitConformanceProgress(payload: {
  run: number
  collection: string
  status: 'running' | 'completed' | 'error'
  checked: number
  violations: number
  total: number | null
}): void {
  try {
    getIo()?.to(tenantScopedRoom('watch:conformance')).emit('conformance:progress', payload)
  } catch {
    /* decoration */
  }
}

/** Rows a sweep will look at: the table's row count (catalog estimate) capped by the run limit. */
async function sweepTotal(collection: string, rowCap: number): Promise<number | null> {
  if (!IDENT.test(collection)) return null
  try {
    const n = await approxRowCount(db, collection)
    if (n == null || n <= 0) return null
    return Math.min(n, rowCap)
  } catch {
    return null
  }
}

export async function runConformance(
  runId: number,
  collection: string,
  rowCap = DEFAULT_ROW_CAP
): Promise<void> {
  let total: number | null = null
  try {
    total = await sweepTotal(collection, rowCap)
    emitConformanceProgress({
      run: runId,
      collection,
      status: 'running',
      checked: 0,
      violations: 0,
      total
    })
    const checks = await compileChecks(collection)
    const summary = await evaluate(runId, checks, rowCap, (checked, violations) =>
      emitConformanceProgress({
        run: runId,
        collection,
        status: 'running',
        checked,
        violations,
        total
      })
    )
    await db('nivaro_conformance_runs')
      .where('id', runId)
      .update({
        status: 'completed',
        checked_records: summary.checked,
        violation_count: summary.violations,
        truncated: summary.truncated,
        rule_counts: JSON.stringify(summary.ruleCounts),
        field_counts: JSON.stringify(summary.fieldCounts),
        finished_at: new Date()
      })
    emitConformanceProgress({
      run: runId,
      collection,
      status: 'completed',
      checked: summary.checked,
      violations: summary.violations,
      total
    })
  } catch (err) {
    await db('nivaro_conformance_runs')
      .where('id', runId)
      .update({
        status: 'error',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
        finished_at: new Date()
      })
      .catch(() => {})
    emitConformanceProgress({
      run: runId,
      collection,
      status: 'error',
      checked: 0,
      violations: 0,
      total
    })
  }
}

/** The physical columns a check set needs from the parent row — required
 *  flags on alias fields (M2M pickers) have no scalar column to test here. */
async function columnsFor(
  checks: CompiledChecks
): Promise<{ physical: Set<string>; selectable: string[] }> {
  const { collection } = checks
  const columns = new Set<string>(['id'])
  for (const r of checks.requiredFields) {
    if (r.kind === 'column') columns.add(r.field)
  }
  for (const v of checks.validation) columns.add(v.field)
  for (const c of checks.cascades) {
    if (!c.childIsM2M) columns.add(c.field)
    if (!c.parentIsM2M) columns.add(c.parent_field)
  }
  for (const c of checks.pathCascades) {
    if (!c.childIsM2M) columns.add(c.field)
    if (!c.parentIsM2M) columns.add(c.parent_field)
  }
  for (const o of [...checks.optionFilters, ...checks.parentOptionFilters]) {
    columns.add(o.field)
    for (const p of o.pinnedSources) columns.add(p.childFk)
  }
  for (const o of checks.parentOptionFilters) {
    if (o.parentVia) columns.add(o.parentVia.fk)
    else for (const t of o.tokens) if (!o.aliases[t]) columns.add(t)
  }
  for (const t of checks.displayTokens) {
    columns.add(t.hops.length > 0 ? t.hops[0].fk : t.leaf)
  }
  for (const d of checks.dateOffsets) {
    columns.add(d.field)
    columns.add(d.baseline)
  }
  for (const rc of checks.rowRules) {
    for (const f of parentFieldsFor(rc)) columns.add(f)
  }
  const physical = new Set(await listColumnNames(db, collection))
  const selectable = [...columns].filter((c) => physical.has(c))
  return { physical, selectable }
}

export interface RecordFinding {
  item_id: string
  field: string
  rule: string
  message: string
}

/**
 * Evaluate every compiled check over one batch of parent rows. Shared by the
 * collection sweep (chunk by chunk) and the per-record live check the form
 * banner fires on load — one evaluator, so the two can never disagree.
 *
 * PARALLEL by section: the cascade rules, the required-M2M probes, the
 * display tokens and the row-rule grids are independent reads, and at this
 * server's ~40ms round trip a single record's ~50 serial queries cost 2.4s
 * while the same work in parallel is a handful of round trips deep. Junction
 * reads are memoized per call — the 19 workflows cascades re-read
 * workflows_regions five times otherwise. Findings are assembled in a fixed
 * section order so the output is stable regardless of which read lands first.
 */
async function evaluateRows(
  checks: CompiledChecks,
  rows: Array<Record<string, unknown>>,
  physical: Set<string>,
  rowRuleCache?: RowRuleLookupCache
): Promise<RecordFinding[]> {
  const { collection } = checks
  if (rows.length === 0) return []
  const rowIds = rows.map((r) => r.id)

  // Memoized junction fetch: (table, srcFk, tgtFk) over THIS batch's ids.
  const linkMemo = new Map<string, Promise<Array<Record<string, unknown>>>>()
  const links = (table: string, srcFk: string, tgtFk: string) => {
    const key = `${table}|${srcFk}|${tgtFk}`
    let hit = linkMemo.get(key)
    if (!hit) {
      hit = db(table)
        .whereIn(srcFk, rowIds as never[])
        .select(srcFk, tgtFk) as Promise<Array<Record<string, unknown>>>
      linkMemo.set(key, hit)
    }
    return hit
  }
  const setsFromLinks = (
    rowsIn: Array<Record<string, unknown>>,
    srcFk: string,
    tgtFk: string
  ): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>()
    for (const l of rowsIn) {
      const key = String(l[srcFk])
      if (!out.has(key)) out.set(key, new Set())
      out.get(key)?.add(String(l[tgtFk]))
    }
    return out
  }

  // ── required + validation, plain JS per row ──────────────────────────
  const scalar: RecordFinding[] = []
  for (const row of rows) {
    for (const r of checks.requiredFields) {
      if (r.kind !== 'column' || !physical.has(r.field)) continue
      const msg = applyValidationRule({ type: 'required' }, row[r.field], r.label)
      if (msg)
        scalar.push({ item_id: String(row.id), field: r.field, rule: 'required', message: msg })
    }
    for (const v of checks.validation) {
      if (!physical.has(v.field)) continue
      for (const rule of v.rules) {
        const msg = applyValidationRule(rule, row[v.field], v.label, row)
        if (msg) {
          scalar.push({ item_id: String(row.id), field: v.field, rule: 'validation', message: msg })
          break
        }
      }
    }
    for (const d of checks.dateOffsets) {
      if (!physical.has(d.field) || !physical.has(d.baseline)) continue
      const value = parseDay(row[d.field])
      const created = parseDay(row[d.baseline])
      if (value == null || created == null) continue
      const diff = Math.round((value - created) / 86_400_000)
      const bad = d.op === 'min' ? diff < d.days : diff > d.days
      if (bad) {
        scalar.push({
          item_id: String(row.id),
          field: d.field,
          rule: 'validation',
          message: `${d.label} was ${diff} day(s) from creation — the rule required at ${d.op === 'min' ? 'least' : 'most'} ${d.days}`
        })
      }
    }
  }

  // ── required M2M aliases: zero junction rows = empty ─────────────────
  const m2mRequired = async (): Promise<RecordFinding[]> => {
    const out: RecordFinding[] = []
    const probes = checks.requiredFields.filter((r) => r.kind === 'm2m' && r.junction)
    const linkedSets = await Promise.all(
      probes.map(async (r) => {
        const j = r.junction as NonNullable<typeof r.junction>
        // NOTE: .distinct(col).select(col) doubles the column on mssql and the
        // value comes back as a nested array (the chat-DM .pluck trap) — plain
        // .distinct(col) alone selects it correctly.
        const linked = (await db(j.table)
          .whereIn(j.srcFk, rowIds as never[])
          .distinct(j.srcFk)) as Array<Record<string, unknown>>
        return new Set(linked.map((l) => String(l[j.srcFk])))
      })
    )
    probes.forEach((r, idx) => {
      const linked = linkedSets[idx]
      for (const row of rows) {
        if (!linked.has(String(row.id))) {
          out.push({
            item_id: String(row.id),
            field: r.field,
            rule: 'required',
            message: `${r.label} has no linked records`
          })
        }
      }
    })
    return out
  }

  // ── cascade availability, batched per rule ───────────────────────────
  // A field with several cascade rules (unit: by project type, unit type
  // AND install location) reports ONE finding per record listing every
  // failing parent, not one row per rule.
  type CascadeHit = { rowId: string; c: CompiledChecks['cascades'][number]; bad: number }
  const cascadeOne = async (c: CompiledChecks['cascades'][number]): Promise<CascadeHit[]> => {
    if (!c.childIsM2M && !physical.has(c.field)) return []
    // Child value(s) per row: a plain M2O reads the column; an M2M alias
    // reads its junction set (each linked id must be available).
    const childSets = new Map<string, Set<string>>()
    if (c.childIsM2M && c.childJunction) {
      const j = c.childJunction
      for (const [k, v] of setsFromLinks(await links(j.table, j.srcFk, j.tgtFk), j.srcFk, j.tgtFk))
        childSets.set(k, v)
    } else {
      for (const row of rows) {
        const v = row[c.field]
        if (v != null && v !== '') childSets.set(String(row.id), new Set([String(v)]))
      }
    }
    // Parent value set per row.
    const parentSets = new Map<string, Set<string>>()
    if (c.parentIsM2M && c.parentJunction) {
      const j = c.parentJunction
      for (const [k, v] of setsFromLinks(await links(j.table, j.srcFk, j.tgtFk), j.srcFk, j.tgtFk))
        parentSets.set(k, v)
    } else if (physical.has(c.parent_field)) {
      for (const row of rows) {
        const pv = row[c.parent_field]
        if (pv != null && pv !== '') parentSets.set(String(row.id), new Set([String(pv)]))
      }
    }
    // Availability of the DISTINCT child values under each parent.
    const childVals = [...new Set([...childSets.values()].flatMap((set) => [...set]))]
    if (childVals.length === 0) return []
    // childValue → the set of parent values it is available under
    const availability = new Map<string, Set<string>>()
    if (c.filterIsM2M && c.filterJunction) {
      const j = c.filterJunction
      const rowsIn = (await db(j.table)
        .whereIn(j.srcFk, childVals as never[])
        .select(j.srcFk, j.tgtFk)) as Array<Record<string, unknown>>
      for (const [k, v] of setsFromLinks(rowsIn, j.srcFk, j.tgtFk)) availability.set(k, v)
    } else {
      const targets = (await db(c.target)
        .whereIn('id', childVals as never[])
        .select('id', c.filter_column)) as Array<Record<string, unknown>>
      for (const t of targets) {
        const fv = t[c.filter_column]
        availability.set(String(t.id), fv == null ? new Set() : new Set([String(fv)]))
      }
    }
    const hits: CascadeHit[] = []
    for (const row of rows) {
      const children = childSets.get(String(row.id))
      if (!children || children.size === 0) continue
      const parents = parentSets.get(String(row.id))
      // No parent value on the row: the picker would show all (or prune the
      // clause) — not a conformance failure.
      if (!parents || parents.size === 0) continue
      const bad = [...children].filter((child) => {
        const avail = availability.get(child)
        return !(avail && [...avail].some((a) => parents.has(a)))
      }).length
      if (bad > 0) hits.push({ rowId: String(row.id), c, bad })
    }
    return hits
  }
  // #747 — dotted / via-many cascades: the form's builder makes each row's
  // filter; rows that share a filter share one query.
  const pathCascadeOne = async (c: PathCascadeCheck): Promise<CascadeHit[]> => {
    if (!c.childIsM2M && !physical.has(c.field)) return []
    const childSets = new Map<string, Set<string>>()
    if (c.childIsM2M && c.childJunction) {
      const j = c.childJunction
      for (const [k, v] of setsFromLinks(await links(j.table, j.srcFk, j.tgtFk), j.srcFk, j.tgtFk))
        childSets.set(k, v)
    } else {
      for (const row of rows) {
        const v = row[c.field]
        if (v != null && v !== '') childSets.set(String(row.id), new Set([String(v)]))
      }
    }
    const parentOf = new Map<string, unknown>()
    if (c.parentIsM2M && c.parentJunction) {
      const j = c.parentJunction
      for (const [k, v] of setsFromLinks(await links(j.table, j.srcFk, j.tgtFk), j.srcFk, j.tgtFk))
        parentOf.set(k, [...v])
    } else if (physical.has(c.parent_field)) {
      for (const row of rows) parentOf.set(String(row.id), row[c.parent_field])
    } else {
      return []
    }
    const groups = new Map<string, { filter: Record<string, unknown>; rowIds: string[] }>()
    for (const row of rows) {
      const id = String(row.id)
      if (!childSets.get(id)?.size) continue
      const { filter } = buildCascade([c.rule], () => parentOf.get(id))
      // No parent value: the picker shows everything — not a failure.
      if (!filter) continue
      const key = JSON.stringify(filter)
      let g = groups.get(key)
      if (!g) {
        g = { filter, rowIds: [] }
        groups.set(key, g)
      }
      g.rowIds.push(id)
    }
    const { applyFilterToQuery } = await import('./items.js')
    const hits: CascadeHit[] = []
    for (const g of [...groups.values()].slice(0, MAX_FILTER_GROUPS)) {
      const vals = [...new Set(g.rowIds.flatMap((id) => [...(childSets.get(id) ?? [])]))]
      let available: Set<string>
      try {
        const q = db(c.target)
          .whereIn('id', vals as never[])
          .select('id')
        await applyFilterToQuery(q, g.filter, c.target)
        available = new Set(((await q) as Array<{ id: unknown }>).map((x) => String(x.id)))
      } catch {
        return [] // a filter the compiler cannot express is not a data fault
      }
      for (const id of g.rowIds) {
        const bad = [...(childSets.get(id) ?? [])].filter((v) => !available.has(v)).length
        if (bad > 0) hits.push({ rowId: id, c, bad })
      }
    }
    return hits
  }
  const cascades = async (): Promise<RecordFinding[]> => {
    const hits = (
      await Promise.all([
        ...checks.cascades.map(cascadeOne),
        ...checks.pathCascades.map(pathCascadeOne)
      ])
    ).flat()
    const agg = new Map<
      string,
      { field: string; fieldLabel: string; isM2M: boolean; badCount: number; parents: string[] }
    >()
    for (const h of hits) {
      const key = `${h.rowId}|${h.c.field}`
      let a = agg.get(key)
      if (!a) {
        a = {
          field: h.c.field,
          fieldLabel: h.c.fieldLabel,
          isM2M: h.c.childIsM2M,
          badCount: 0,
          parents: []
        }
        agg.set(key, a)
      }
      a.badCount = Math.max(a.badCount, h.bad)
      a.parents.push(h.c.parentLabel)
    }
    const out: RecordFinding[] = []
    for (const [key, a] of agg) {
      const rowId = key.slice(0, key.length - a.field.length - 1)
      const parents =
        a.parents.length > 1
          ? `${a.parents.slice(0, -1).join(', ')} or ${a.parents[a.parents.length - 1]}`
          : a.parents[0]
      out.push({
        item_id: rowId,
        field: a.field,
        rule: 'cascade',
        message: a.isM2M
          ? `${a.badCount} linked ${a.fieldLabel} value(s) are not available options for the current ${parents}`
          : `${a.fieldLabel} value is not an available option for the current ${parents}`
      })
    }
    return out
  }

  // ── display template completeness, hops batch-resolved per level ─────
  const display = async (): Promise<RecordFinding[]> => {
    if (checks.displayTokens.length === 0) return []
    const emptyParts = new Map<string, string[]>()
    const perToken = await Promise.all(
      checks.displayTokens.map(async (t) => {
        // rowId → current value along the hop chain
        let values = new Map<string, unknown>(
          rows.map((r) => [String(r.id), r[t.hops.length > 0 ? t.hops[0].fk : t.leaf]])
        )
        for (let i = 0; i < t.hops.length; i++) {
          const nextCol = i + 1 < t.hops.length ? t.hops[i + 1].fk : t.leaf
          const ids = [...new Set([...values.values()].filter((v) => v != null && v !== ''))]
          const fetched =
            ids.length === 0
              ? []
              : ((await db(t.hops[i].target)
                  .whereIn('id', ids as never[])
                  .select('id', nextCol)) as Array<Record<string, unknown>>)
          const byId = new Map(fetched.map((f) => [String(f.id), f[nextCol]]))
          values = new Map(
            [...values.entries()].map(([rowId, v]) => [
              rowId,
              v == null || v === '' ? null : (byId.get(String(v)) ?? null)
            ])
          )
        }
        return { raw: t.raw, values }
      })
    )
    for (const { raw, values } of perToken) {
      for (const [rowId, v] of values) {
        if (v == null || String(v).trim() === '') {
          if (!emptyParts.has(rowId)) emptyParts.set(rowId, [])
          emptyParts.get(rowId)?.push(raw)
        }
      }
    }
    const out: RecordFinding[] = []
    for (const [rowId, parts] of emptyParts) {
      out.push({
        item_id: rowId,
        field: parts[0].split('.')[0],
        rule: 'display',
        message: `Display template part(s) empty: ${parts.map((p) => `{{${p}}}`).join(', ')} — the record shows as its internal id`
      })
    }
    return out
  }

  // ── inline-grid row rules: stored child values vs what the rules derive ─
  const rowRules = async (): Promise<RecordFinding[]> =>
    (
      await Promise.all(
        checks.rowRules.map(async (rc) => {
          try {
            return await evaluateRowRuleCheck(rc, rows, rowRuleCache)
          } catch (err) {
            console.warn(
              `conformance row-rule check skipped for ${collection}.${rc.aliasField}:`,
              err
            )
            return []
          }
        })
      )
    ).flat()

  // ── extension checks: one batched call per check, findings anchored to
  // the check's own field + rule id ─────────────────────────────────────
  const external = async (): Promise<RecordFinding[]> =>
    (
      await Promise.all(
        checks.external.map(async (chk) => {
          try {
            const found = await chk.run(rowIds.map((id) => String(id)))
            return found.map((f) => ({
              item_id: String(f.item_id),
              field: chk.field,
              rule: chk.id,
              message: f.message
            }))
          } catch (err) {
            console.warn(`conformance check ${chk.id} skipped for ${collection}:`, err)
            return []
          }
        })
      )
    ).flat()

  // ── option_filter availability: the picker's own narrowing ──────────────
  // Per-row pinned defaults: row → parent (childFk) → parent_field → the
  // parent_collection record's source_field.
  const pinnedDefaults = async (c: OptionFilterCheck): Promise<Map<string, Set<string>>> => {
    const pinnedByRow = new Map<string, Set<string>>()
    for (const src of c.pinnedSources) {
      if (!physical.has(src.childFk)) continue
      const parentIds = [
        ...new Set(
          rows
            .map((r) => r[src.childFk])
            .filter((v) => v != null && v !== '')
            .map(String)
        )
      ]
      if (parentIds.length === 0) continue
      // Which collection holds the parent rows? The child's FK target.
      const childRel = (await db('nivaro_relations')
        .where({ many_collection: collection, many_field: src.childFk })
        .whereNull('junction_field')
        .first('one_collection')
        .catch(() => null)) as { one_collection: string | null } | null
      if (!childRel?.one_collection || !IDENT.test(childRel.one_collection)) continue
      const parents = (await selectInChunks(parentIds, 1500, (chunk) =>
        db(childRel.one_collection as string)
          .whereIn('id', chunk as never[])
          .select('id', src.parentField)
      ).catch(() => [])) as Array<Record<string, unknown>>
      const linkIds = [
        ...new Set(
          parents
            .map((p) => p[src.parentField])
            .filter((v) => v != null)
            .map(String)
        )
      ]
      if (linkIds.length === 0) continue
      const linked = (await selectInChunks(linkIds, 1500, (chunk) =>
        db(src.parentCollection)
          .whereIn('id', chunk as never[])
          .select('id', src.sourceField)
      ).catch(() => [])) as Array<Record<string, unknown>>
      const defaultOf = new Map(linked.map((l) => [String(l.id), l[src.sourceField]]))
      const parentLink = new Map(parents.map((p) => [String(p.id), p[src.parentField]]))
      for (const row of rows) {
        const pid = row[src.childFk]
        if (pid == null) continue
        const link = parentLink.get(String(pid))
        const def = link == null ? null : defaultOf.get(String(link))
        if (def == null || def === '') continue
        const key = String(row.id)
        if (!pinnedByRow.has(key)) pinnedByRow.set(key, new Set())
        pinnedByRow.get(key)?.add(String(def))
      }
    }
    return pinnedByRow
  }

  const optionFilters = async (): Promise<RecordFinding[]> => {
    const out: RecordFinding[] = []
    if (checks.optionFilters.length === 0) return out
    const { applyFilterToQuery } = await import('./items.js')
    for (const c of checks.optionFilters) {
      if (!physical.has(c.field)) continue
      const vals = [
        ...new Set(
          rows
            .map((r) => r[c.field])
            .filter((v) => v != null && v !== '')
            .map(String)
        )
      ]
      if (vals.length === 0) continue
      let available: Set<string>
      try {
        const q = db(c.target)
          .whereIn('id', vals as never[])
          .select('id')
        await applyFilterToQuery(q, c.filter, c.target)
        available = new Set(((await q) as Array<{ id: unknown }>).map((x) => String(x.id)))
      } catch {
        continue // a filter the compiler cannot express is not a data fault
      }
      const pinnedByRow = await pinnedDefaults(c)
      for (const row of rows) {
        const v = row[c.field]
        if (v == null || v === '') continue
        const sv = String(v)
        if (available.has(sv) || pinnedByRow.get(String(row.id))?.has(sv)) continue
        out.push({
          item_id: String(row.id),
          field: c.field,
          rule: 'option-filter',
          message: `${c.fieldLabel} holds a value the picker no longer offers`
        })
      }
    }
    return out
  }

  // #747 — `$parent` option filters: each row's filter is resolved off the
  // record the picker reads (the row itself, or the grid's parent record),
  // with the form's own token rules; rows sharing a filter share a query.
  const parentOptionFilters = async (): Promise<RecordFinding[]> => {
    const out: RecordFinding[] = []
    if (checks.parentOptionFilters.length === 0) return out
    const { applyFilterToQuery } = await import('./items.js')
    for (const c of checks.parentOptionFilters) {
      if (!physical.has(c.field)) continue
      const valued = rows.filter((r) => r[c.field] != null && r[c.field] !== '')
      if (valued.length === 0) continue
      // Context record per row: its id, plain token columns, alias id sets.
      const ctxIdOf = new Map<string, string | null>()
      let ctxRows: Map<string, Record<string, unknown>>
      if (c.parentVia) {
        const via = c.parentVia
        if (!physical.has(via.fk)) continue
        const pids = [
          ...new Set(
            valued
              .map((r) => r[via.fk])
              .filter((v) => v != null && v !== '')
              .map(String)
          )
        ]
        const plain = c.tokens.filter((t) => t !== 'id' && !c.aliases[t])
        const fetched = pids.length
          ? ((await selectInChunks(pids, 1500, (chunk) =>
              db(via.collection)
                .whereIn('id', chunk as never[])
                .select('id', ...plain)
            )) as Array<Record<string, unknown>>)
          : []
        ctxRows = new Map(fetched.map((p) => [String(p.id), p]))
        for (const r of valued) {
          const pid = r[via.fk]
          ctxIdOf.set(String(r.id), pid == null || pid === '' ? null : String(pid))
        }
      } else {
        ctxRows = new Map(valued.map((r) => [String(r.id), r]))
        for (const r of valued) ctxIdOf.set(String(r.id), String(r.id))
      }
      const ctxIds = [...new Set([...ctxIdOf.values()].filter((v): v is string => !!v))]
      const aliasSets = new Map<string, Map<string, Set<string>>>()
      for (const [t, j] of Object.entries(c.aliases)) {
        const linked = ctxIds.length
          ? ((await selectInChunks(ctxIds, 1500, (chunk) =>
              db(j.table)
                .whereIn(j.srcFk, chunk as never[])
                .select(j.srcFk, j.tgtFk)
            )) as Array<Record<string, unknown>>)
          : []
        aliasSets.set(t, setsFromLinks(linked, j.srcFk, j.tgtFk))
      }
      const groups = new Map<string, { filter: Record<string, unknown>; rowIds: string[] }>()
      for (const r of valued) {
        const ctxId = ctxIdOf.get(String(r.id))
        if (!ctxId) continue // no parent record: the picker has nothing to read
        const base = ctxRows.get(ctxId) ?? {}
        const draft: Record<string, unknown> = { ...base }
        for (const [t, sets] of aliasSets) {
          // The form merges a settled alias as its id array — empty included.
          draft[t] = [...(sets.get(ctxId) ?? [])].map((v) => (/^\d+$/.test(v) ? Number(v) : v))
        }
        const filter = resolveOptionFilter(c.filter, draft, ctxId)
        if (!filter) continue // every clause pruned: the picker shows all
        const key = JSON.stringify(filter)
        let g = groups.get(key)
        if (!g) {
          g = { filter, rowIds: [] }
          groups.set(key, g)
        }
        g.rowIds.push(String(r.id))
      }
      if (groups.size === 0) continue
      const rowById = new Map(valued.map((r) => [String(r.id), r]))
      const pinnedByRow = await pinnedDefaults(c)
      for (const g of [...groups.values()].slice(0, MAX_FILTER_GROUPS)) {
        const vals = [...new Set(g.rowIds.map((id) => String(rowById.get(id)?.[c.field])))]
        let available: Set<string>
        try {
          const q = db(c.target)
            .whereIn('id', vals as never[])
            .select('id')
          await applyFilterToQuery(q, g.filter, c.target)
          available = new Set(((await q) as Array<{ id: unknown }>).map((x) => String(x.id)))
        } catch {
          break // a filter the compiler cannot express is not a data fault
        }
        for (const id of g.rowIds) {
          const sv = String(rowById.get(id)?.[c.field])
          if (available.has(sv) || pinnedByRow.get(id)?.has(sv)) continue
          out.push({
            item_id: id,
            field: c.field,
            rule: 'option-filter',
            message: `${c.fieldLabel} holds a value the picker no longer offers for this record's ${c.tokens
              .filter((t) => t !== 'id')
              .map(label)
              .join(', ')}`
          })
        }
      }
    }
    return out
  }

  // ── inline-grid row lints: the grid's amber triangle, per saved line ───
  const rowLints = async (): Promise<RecordFinding[]> =>
    (
      await Promise.all(
        checks.rowLints.map(async (lc) => {
          try {
            return await evaluateRowLintCheck(lc, rows)
          } catch (err) {
            console.warn(
              `conformance row-lint check skipped for ${collection}.${lc.aliasField}:`,
              err
            )
            return []
          }
        })
      )
    ).flat()

  // ── #817 inline-grid lines: their own required flags + validation ────
  const rowFields = async (): Promise<RecordFinding[]> =>
    (
      await Promise.all(
        checks.rowFields.map(async (fc) => {
          try {
            return await evaluateRowFieldCheck(fc, rows)
          } catch (err) {
            console.warn(
              `conformance row-field check skipped for ${collection}.${fc.aliasField}:`,
              err
            )
            return []
          }
        })
      )
    ).flat()

  const [m2m, cas, opt, popt, disp, rr, rl, rf, ext] = await Promise.all([
    m2mRequired(),
    cascades(),
    optionFilters(),
    parentOptionFilters(),
    display(),
    rowRules(),
    rowLints(),
    rowFields(),
    external()
  ])
  // A field narrowed both by a cascade and by a `$parent` option filter over
  // the same parent reports the fault once — as the cascade.
  const cascaded = new Set(cas.map((f) => `${f.item_id}|${f.field}`))
  const poptOnly = popt.filter((f) => !cascaded.has(`${f.item_id}|${f.field}`))
  return [...scalar, ...m2m, ...cas, ...opt, ...poptOnly, ...disp, ...rr, ...rl, ...rf, ...ext]
}

// compileChecks walks field config + layouts + relations (~120 reads, 6s
// cold at this RTT); a form load must never pay that. One compiled set per
// collection, served STALE-WHILE-REVALIDATE: fresh for 5 minutes, and past
// that the stale set answers while a refresh runs behind it. Busted by the
// central metadata hook alongside every other per-collection cache.
interface Compiled {
  checks: CompiledChecks
  physical: Set<string>
  selectable: string[]
}
// Per app (appKey): one shared-deployment process judges many apps' records, each by its own
// field config and layouts.
const compiledCache = registerAppKeyed(new Map<string, { at: number; value: Promise<Compiled> }>())
const COMPILED_FRESH_MS = 5 * 60_000
/** Drop compiled checks: inside an app only that app's, outside any app every app's. */
export function bustCompiledChecks(collection?: string): void {
  dropAppEntries(compiledCache, collection)
}
async function buildCompiled(collection: string): Promise<Compiled> {
  const checks = await compileChecks(collection)
  const { physical, selectable } = await columnsFor(checks)
  return { checks, physical, selectable }
}
function compileChecksCached(collection: string): Promise<Compiled> {
  const key = appKey(collection)
  const hit = compiledCache.get(key)
  if (hit) {
    if (Date.now() - hit.at >= COMPILED_FRESH_MS) {
      // Stale: refresh in the background, answer with what we have.
      const next = buildCompiled(collection)
      compiledCache.set(key, { at: Date.now(), value: next })
      next.catch(() => compiledCache.set(key, hit))
      return hit.value
    }
    return hit.value
  }
  const value = buildCompiled(collection)
  compiledCache.set(key, { at: Date.now(), value })
  value.catch(() => compiledCache.delete(key))
  return value
}
/**
 * Boot warm-up: compile the checks of every collection that carries a
 * layout (the ones a form can open) so the first record after a deploy gets
 * a warm live check instead of paying the ~6s compile. Sequential and
 * best-effort — a slow collection never blocks readiness.
 */
export async function warmCompiledChecks(): Promise<number> {
  const rows = (await db('nivaro_collection_layouts')
    .distinct('collection')
    .catch(() => [])) as Array<{ collection: string }>
  let n = 0
  for (const r of rows) {
    const c = String(r.collection)
    if (/^nivaro_|^directus_/i.test(c)) continue
    try {
      await compileChecksCached(c)
      n += 1
    } catch {
      /* best effort */
    }
  }
  return n
}

/** Does this collection have anything to check? Cheap once compiled. */
export async function hasChecks(collection: string): Promise<boolean> {
  const { checks } = await compileChecksCached(collection)
  return (
    checks.requiredFields.length +
      checks.validation.length +
      checks.cascades.length +
      checks.pathCascades.length +
      checks.optionFilters.length +
      checks.parentOptionFilters.length +
      checks.displayTokens.length +
      checks.dateOffsets.length +
      checks.rowRules.length +
      checks.rowLints.length +
      checks.rowFields.length +
      checks.external.length >
    0
  )
}

// Row-rule lookups (relation rows + reference records the rules read) are
// shared across live checks for a short window — the cost of a cold check is
// almost entirely these reads. 20s is well inside what an integrity banner
// can be "wrong" by, and the sweep keeps its own per-chunk cache.
// (60s: reference rows the rules read — categories, catalog items, parent
// defaults — change on a human timescale.)
// One lookup cache per app: the reference rows are that app's, read from its database.
let liveRowRuleCache: Map<string, { at: number; cache: RowRuleLookupCache }> | null = null
const LIVE_CACHE_MS = 60_000
function liveCache(): RowRuleLookupCache {
  liveRowRuleCache ??= new Map()
  const app = currentTenantKey()
  let hit = liveRowRuleCache.get(app)
  if (!hit || Date.now() - hit.at > LIVE_CACHE_MS) {
    hit = { at: Date.now(), cache: new RowRuleLookupCache(db) }
    liveRowRuleCache.set(app, hit)
  }
  return hit.cache
}

/**
 * Live integrity check for ONE record — what the collection sweep would say
 * about it right now, from the same evaluator over a single row.
 * Returns null when the record does not exist.
 */
export async function checkRecord(
  collection: string,
  id: string
): Promise<{ findings: RecordFinding[]; ms: number } | null> {
  const t0 = Date.now()
  const { checks, physical, selectable } = await compileChecksCached(collection)
  const row = (await db(collection)
    .where('id', id as never)
    .first(selectable)) as Record<string, unknown> | undefined
  if (!row) return null
  const findings = await evaluateRows(checks, [row], physical, liveCache())
  return { findings, ms: Date.now() - t0 }
}

/**
 * Do the three integrity writers agree? (#529)
 *
 * Findings are written by the after-write hook, the on-load live check and
 * the collection sweep, then reconciled into the latest run's rows. The
 * reconciliation exists because they COULD diverge — the live path compiles
 * checks through a 5-minute stale-while-revalidate cache and a 60s row-rule
 * lookup cache; the sweep compiles fresh and keeps a per-chunk cache. All
 * three share `evaluateRows`, so the only possible disagreement is stale
 * compiled config or stale lookups. This runs BOTH paths — cached-live and
 * fresh-sweep — over the same rows and reports every finding one produced
 * and the other did not, per collection. Empty = they agree right now.
 */
export async function compareIntegrityWriters(opts: { perCollection?: number } = {}): Promise<{
  collections: number
  records: number
  findings_live: number
  findings_sweep: number
  disagreements: Array<{
    collection: string
    item_id: string
    field: string
    rule: string
    only_in: 'live' | 'sweep'
  }>
}> {
  const per = Math.max(1, Math.min(200, opts.perCollection ?? 20))
  const layouts = (await db('nivaro_collection_layouts')
    .where('layout_type', 'grouped')
    .where('is_active', true)
    .distinct('collection')) as Array<{ collection: string }>
  const out = {
    collections: 0,
    records: 0,
    findings_live: 0,
    findings_sweep: 0,
    disagreements: [] as Array<{
      collection: string
      item_id: string
      field: string
      rule: string
      only_in: 'live' | 'sweep'
    }>
  }
  const key = (f: RecordFinding) => `${f.item_id}|${f.field}|${f.rule}`
  for (const { collection } of layouts) {
    if (!(await hasChecks(collection).catch(() => false))) continue
    const live = await compileChecksCached(collection)
    const fresh = await buildCompiled(collection)
    // Select the union of both bundles' columns so neither path is starved.
    const selectable = [...new Set([...live.selectable, ...fresh.selectable])]
    const rows = (await db(collection)
      .orderBy('id', 'desc')
      .limit(per)
      .select(selectable)) as Array<Record<string, unknown>>
    if (rows.length === 0) continue
    out.collections++
    out.records += rows.length
    const a = await evaluateRows(live.checks, rows, live.physical, liveCache())
    const b = await evaluateRows(fresh.checks, rows, fresh.physical, new RowRuleLookupCache(db))
    out.findings_live += a.length
    out.findings_sweep += b.length
    const setA = new Set(a.map(key))
    const setB = new Set(b.map(key))
    for (const f of a)
      if (!setB.has(key(f)))
        out.disagreements.push({
          collection,
          item_id: String(f.item_id),
          field: f.field,
          rule: f.rule,
          only_in: 'live'
        })
    for (const f of b)
      if (!setA.has(key(f)))
        out.disagreements.push({
          collection,
          item_id: String(f.item_id),
          field: f.field,
          rule: f.rule,
          only_in: 'sweep'
        })
  }
  return out
}

/**
 * Persist a record's live result: the per-record row the banner reads
 * (nivaro_record_integrity — the "never stale" store, written by the write
 * hook and the on-load check) AND the latest completed sweep's rows for the
 * record, so the Data Integrity page agrees with the form.
 */
/** The run's stored rows for one record already say exactly what this check
 *  found (as a multiset of item + field + rule + message). Exported for tests. */
export function sameFindings(
  stored: Array<{ item_id: string; field: string; rule: string; message: string | null }>,
  found: Array<{ item_id: string; field: string; rule: string; message: string }>
): boolean {
  if (stored.length !== found.length) return false
  const key = (r: { item_id: string; field: string; rule: string; message: string | null }) =>
    JSON.stringify([String(r.item_id), r.field, r.rule, (r.message ?? '').slice(0, 1000)])
  const a = stored.map(key).sort()
  const b = found.map(key).sort()
  return a.every((k, i) => k === b[i])
}

/** SQL Server picked this statement as a deadlock victim (error 1205): the
 *  other side has finished by the time we run it again. One retry. */
export async function retryOnDeadlock<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    const err = e as { number?: unknown; message?: unknown }
    const deadlock =
      Number(err?.number) === 1205 || /was deadlocked on lock/i.test(String(err?.message ?? ''))
    if (!deadlock) throw e
    await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 150)))
    return run()
  }
}

export async function storeRecordResult(
  collection: string,
  id: string,
  findings: RecordFinding[],
  source: 'write' | 'live' | 'sweep'
): Promise<void> {
  const now = new Date()
  const payload = JSON.stringify(
    findings.map((f) => ({ field: f.field, rule: f.rule, message: f.message.slice(0, 1000) }))
  )
  // The on-load live check runs on every open; telling the record's viewers
  // (the opener included) to re-read an unchanged result only refetched it.
  const previous =
    source === 'live'
      ? ((await db('nivaro_record_integrity')
          .where({ collection, item_id: String(id) })
          .first('findings')) as { findings?: string | null } | undefined)
      : undefined
  const updated = await db('nivaro_record_integrity')
    .where({ collection, item_id: String(id) })
    .update({ findings: payload, checked_at: now, source })
  if (!updated) {
    await db('nivaro_record_integrity')
      .insert({ collection, item_id: String(id), findings: payload, checked_at: now, source })
      .catch(async () => {
        // Lost a race with a concurrent insert — the update path wins.
        await db('nivaro_record_integrity')
          .where({ collection, item_id: String(id) })
          .update({ findings: payload, checked_at: now, source })
      })
  }
  // #1829: viewers of the record refresh the integrity banner + field marks now
  // (a notice only — they read the stored result through the gated route).
  if (integrityChangedFor(source, previous?.findings, payload))
    emitRecordEvent(collection, id, 'record:integrity')
  const run = (await db('nivaro_conformance_runs')
    .where({ collection, status: 'completed' })
    .orderBy('id', 'desc')
    .first('id')) as { id: number } | undefined
  if (!run) return
  const storedRows = (await db('nivaro_conformance_findings')
    .where({ run: run.id, item_id: String(id) })
    .select('item_id', 'field', 'rule', 'message')) as Array<{
    item_id: string
    field: string
    rule: string
    message: string | null
  }>
  const staleN = storedRows.length
  // Every record open runs this check, and almost every time the answer is
  // what the run already holds. Rewriting it anyway (delete + insert) on a
  // table indexed by run only locked across the whole run, so people opening
  // different records deadlocked each other (staging army test 2026-10-24).
  if (sameFindings(storedRows, findings)) return
  const labels =
    findings.length > 0
      ? await getLabels(new Map([[collection, new Set([String(id)])]])).catch(
          () => ({}) as Record<string, string>
        )
      : {}
  await retryOnDeadlock(async () => {
    await db('nivaro_conformance_findings')
      .where({ run: run.id, item_id: String(id) })
      .del()
    if (findings.length > 0) {
      await db('nivaro_conformance_findings').insert(
        findings.map((f) => ({
          run: run.id,
          item_id: f.item_id,
          item_label: (labels[`${collection}:${f.item_id}`] ?? null)?.slice(0, 500) ?? null,
          field: f.field,
          rule: f.rule,
          message: f.message.slice(0, 1000)
        }))
      )
    }
  })
  const delta = findings.length - staleN
  if (delta !== 0) {
    await db('nivaro_conformance_runs')
      .where('id', run.id)
      .update({
        violation_count: db.raw(
          'CASE WHEN violation_count + ? < 0 THEN 0 ELSE violation_count + ? END',
          [delta, delta]
        )
      })
      .catch(() => {})
  }
}

/** The stored per-record result, when one exists. */
export async function readRecordResult(
  collection: string,
  id: string
): Promise<{ findings: RecordFinding[]; checked_at: Date; source: string } | null> {
  const row = (await db('nivaro_record_integrity')
    .where({ collection, item_id: String(id) })
    .first('findings', 'checked_at', 'source')
    .catch(() => undefined)) as { findings: string; checked_at: Date; source: string } | undefined
  if (!row) return null
  try {
    const parsed = JSON.parse(row.findings) as Array<Omit<RecordFinding, 'item_id'>>
    return {
      findings: parsed.map((f) => ({ ...f, item_id: String(id) })),
      checked_at: row.checked_at,
      source: row.source
    }
  } catch {
    return null
  }
}

async function evaluate(
  runId: number,
  checks: CompiledChecks,
  rowCap: number,
  onChunk?: (checked: number, violations: number) => void
): Promise<ConformanceSummary> {
  const { collection } = checks
  const { physical, selectable } = await columnsFor(checks)

  let checked = 0
  let violations = 0
  let truncated = false
  let lastId: unknown = null
  // Full-fidelity totals — every violation counts here even after the
  // stored-findings cap, so the facet chips always describe the whole run.
  const ruleCounts = new Map<string, number>()
  const fieldCounts = new Map<string, number>()

  while (checked < rowCap) {
    const rows = (await db(collection)
      .modify((qb) => {
        if (lastId != null) qb.where('id', '<', lastId as never)
      })
      .orderBy('id', 'desc')
      .limit(Math.min(CHUNK, rowCap - checked))
      .select(selectable)) as Array<Record<string, unknown>>
    if (rows.length === 0) break
    lastId = rows[rows.length - 1].id
    checked += rows.length

    const findings = await evaluateRows(checks, rows, physical)

    // ── persist chunk findings with labels — EVERY finding stores; the
    // detail is the point, and the rows are small ────────────────────────
    for (const f of findings) {
      ruleCounts.set(f.rule, (ruleCounts.get(f.rule) ?? 0) + 1)
      fieldCounts.set(f.field, (fieldCounts.get(f.field) ?? 0) + 1)
    }
    if (findings.length > 0) {
      violations += findings.length
      const ids = [...new Set(findings.map((f) => f.item_id))]
      const labels = await getLabels(new Map([[collection, new Set(ids)]])).catch(
        () => ({}) as Record<string, string>
      )
      const inserts = findings.map((f) => ({
        run: runId,
        item_id: f.item_id,
        item_label: (labels[`${collection}:${f.item_id}`] ?? null)?.slice(0, 500) ?? null,
        field: f.field,
        rule: f.rule,
        message: f.message.slice(0, 1000)
      }))
      // MSSQL caps bound parameters at ~2100 — 6 columns per row means a
      // whole-chunk insert can blow it when most rows violate.
      for (let i = 0; i < inserts.length; i += 200) {
        await db('nivaro_conformance_findings').insert(inserts.slice(i, i + 200))
      }
    }

    // Progress is visible to pollers without waiting for the end.
    await db('nivaro_conformance_runs')
      .where('id', runId)
      .update({
        checked_records: checked,
        violation_count: violations,
        rule_counts: JSON.stringify(Object.fromEntries(ruleCounts)),
        field_counts: JSON.stringify(Object.fromEntries(fieldCounts))
      })
      .catch(() => {})
    onChunk?.(checked, violations)

    if (rows.length < CHUNK) break
  }
  if (checked >= rowCap) truncated = true
  return {
    checked,
    violations,
    truncated,
    ruleCounts: Object.fromEntries(ruleCounts),
    fieldCounts: Object.fromEntries(fieldCounts)
  }
}

/**
 * How a finding names a line: its own line number, else its place among the
 * record's lines ("Line 3"), never the row id (army9 b02: "Line #163116").
 * A line in a grid that HAS line numbers but is missing its own reads
 * "Unnumbered line 3" so it never collides with a numbered "Line 3".
 * `lines` = the record's lines ordered by id (the order the grid shows).
 */
export function lineHeadFor(
  lines: Array<Record<string, unknown>>,
  line: Record<string, unknown>,
  lineField: string | null | undefined
): string {
  const n = lineField ? line[lineField] : null
  if (n != null && n !== '') return `Line ${String(n)}`
  const pos = lines.findIndex((l) => String(l.id) === String(line.id)) + 1
  if (pos <= 0) return 'A line'
  return lineField ? `Unnumbered line ${pos}` : `Line ${pos}`
}

/** The line a finding message names ("Line 3: …", "Unnumbered line 3: …", and
 *  the old "Line #163116: …"), or null when it names none. */
export function namedLine(
  lines: Array<Record<string, unknown>>,
  message: string | null | undefined,
  lineField: string | null | undefined
): Record<string, unknown> | null | undefined {
  const m = (message ?? '').match(/^(Unnumbered line|Line) (#?)(\S+):/)
  if (!m) return undefined
  if (m[2] === '#') return lines.find((l) => String(l.id) === m[3]) ?? null
  // On a numbered grid "Line N" is line NUMBER N — never position N: a line
  // renumbered or removed since the check must not point at another line
  // (army9 review M6).
  if (m[1] === 'Line' && lineField)
    return lines.find((l) => String(l[lineField] ?? '') === m[3]) ?? null
  const pos = Number(m[3])
  const at = Number.isInteger(pos) && pos >= 1 && pos <= lines.length ? lines[pos - 1] : null
  // "Unnumbered line N" must still be unnumbered (it may have got a number since).
  if (at && lineField && m[1] === 'Unnumbered line') {
    const n = at[lineField]
    if (n != null && n !== '') return null
  }
  return at
}

/** Group lines by parent, keeping id order. */
function linesByParent(
  lines: Array<Record<string, unknown>>,
  fkField: string
): Map<string, Array<Record<string, unknown>>> {
  const m = new Map<string, Array<Record<string, unknown>>>()
  for (const l of lines) {
    const k = String(l[fkField])
    if (!m.has(k)) m.set(k, [])
    m.get(k)?.push(l)
  }
  return m
}

/**
 * One parent chunk of the row-rule check: fetch every child row of the chunk
 * in bulk, re-derive every rule target from scratch (the grid's "all" mode —
 * a rule deriving nothing never counts as drift), and report one finding per
 * line naming each stored-vs-derived disagreement. FK values are shown as
 * labels so "Task is X — rules derive Y" reads like the form does.
 */
async function evaluateRowFieldCheck(
  fc: RowFieldCheck,
  parents: Array<Record<string, unknown>>
): Promise<RecordFinding[]> {
  const out: RecordFinding[] = []
  const parentIds = parents.map((p) => String(p.id))
  const { applyFilterToQuery } = await import('./items.js')
  const cols = [
    ...new Set([
      'id',
      fc.fkField,
      ...(fc.lineField ? [fc.lineField] : []),
      ...fc.fields.map((f) => f.field)
    ])
  ]
  const children = await selectInChunks(parentIds, 1000, async (ids) => {
    const q = db(fc.childCollection).whereIn(fc.fkField, ids).orderBy('id').select(cols)
    if (fc.rowFilter) await applyFilterToQuery(q, fc.rowFilter, fc.childCollection)
    return (await q) as Array<Record<string, unknown>>
  })
  const fieldGroups = linesByParent(children, fc.fkField)
  for (const line of children) {
    const fails: string[] = []
    for (const f of fc.fields) {
      if (f.required) {
        const msg = applyValidationRule({ type: 'required' }, line[f.field], f.label)
        if (msg) {
          fails.push(msg)
          continue
        }
      }
      for (const rule of f.rules) {
        const msg = applyValidationRule(
          rule as unknown as ValidationRule,
          line[f.field],
          f.label,
          line
        )
        if (msg) {
          fails.push(msg)
          break
        }
      }
    }
    if (fails.length === 0) continue
    const head = lineHeadFor(
      fieldGroups.get(String(line[fc.fkField])) ?? [line],
      line,
      fc.lineField
    )
    out.push({
      item_id: String(line[fc.fkField]),
      field: fc.aliasField,
      rule: 'row-field',
      message: `${head}: ${fails.join('; ')}`
    })
  }
  return out
}

async function evaluateRowLintCheck(
  lc: RowLintCheck,
  parents: Array<Record<string, unknown>>
): Promise<Array<{ item_id: string; field: string; rule: string; message: string }>> {
  const out: Array<{ item_id: string; field: string; rule: string; message: string }> = []
  const parentIds = parents.map((p) => String(p.id))
  const children = await selectInChunks(
    parentIds,
    1000,
    (ids) =>
      db(lc.childCollection).whereIn(lc.fkField, ids).orderBy('id').select('*') as Promise<
        Array<Record<string, unknown>>
      >
  )
  const lintGroups = linesByParent(children, lc.fkField)
  for (const line of children) {
    const fails = failingLints(line, lc.lints)
    if (fails.length === 0) continue
    const head = lineHeadFor(lintGroups.get(String(line[lc.fkField])) ?? [line], line, lc.lineField)
    out.push({
      item_id: String(line[lc.fkField]),
      field: lc.aliasField,
      rule: 'row-lint',
      message: `${head}: ${fails.join('; ')}`
    })
  }
  return out
}

async function evaluateRowRuleCheck(
  rc: RowRuleCheck,
  parents: Array<Record<string, unknown>>,
  sharedCache?: RowRuleLookupCache
): Promise<Array<{ item_id: string; field: string; rule: string; message: string }>> {
  const out: Array<{ item_id: string; field: string; rule: string; message: string }> = []
  const parentIds = parents.map((p) => String(p.id))
  const children = await selectInChunks(
    parentIds,
    1000,
    (ids) =>
      db(rc.childCollection).whereIn(rc.fkField, ids).orderBy('id').select('*') as Promise<
        Array<Record<string, unknown>>
      >
  )
  if (children.length === 0) return out
  const byParent = new Map<string, Array<Record<string, unknown>>>()
  for (const c of children) {
    const k = String(c[rc.fkField])
    if (!byParent.has(k)) byParent.set(k, [])
    byParent.get(k)?.push(c)
  }
  // One lookup cache per chunk: relation metadata + related records are
  // shared across every line of every parent in the chunk, bounded in size.
  // The live per-record path hands in a short-lived process cache instead.
  const cache = sharedCache ?? new RowRuleLookupCache(db)
  type Drift = {
    parentId: string
    line: Record<string, unknown>
    diffs: Array<{ field: string; was: unknown; now: unknown; locked: boolean }>
  }
  const drifts: Drift[] = []
  for (const parent of parents) {
    const lines = byParent.get(String(parent.id))
    if (!lines || lines.length === 0) continue
    const plan = await planRowRuleChanges({
      collection: rc.childCollection,
      rows: lines,
      parentContext: parentContextFrom(rc, parent),
      rules: rc.rowRules,
      mode: 'all',
      cache
    })
    // Lines whose rule INPUTS are empty: a category-less workflow line has no
    // basis for its task / Oracle category / PO line type at all — the
    // real defect is the missing category, not whichever value sits in the
    // targets. Reported separately (rule 'row-input'), never auto-fixed.
    for (const line of lines) {
      const missing = new Map<string, Set<string>>()
      // A trigger the rules themselves DERIVE for this line (a project's
      // default category) is a row-rule drift, not a missing input.
      const derivedHere = new Set(
        Object.keys(plan.changes.find((c) => c.id === String(line.id))?.patch ?? {})
      )
      for (const rule of rc.rowRules) {
        const tf = rule.trigger_field
        if (!tf || tf.startsWith('$parent.') || rule.target_type === 'lock') continue
        if ((rule.trigger_op ?? 'nnull') === 'null') continue
        if (derivedHere.has(tf)) continue
        const v = line[tf]
        if (v != null && v !== '') continue
        if (!missing.has(tf)) missing.set(tf, new Set())
        missing.get(tf)?.add(rule.target_field)
      }
      for (const [tf, targets] of missing) {
        const head = lineHeadFor(lines, line, rc.lineField)
        const names = [...targets].map((t) => rc.childFields.get(t)?.label ?? label(t))
        out.push({
          item_id: String(parent.id),
          field: rc.aliasField,
          rule: 'row-input',
          message: `${head}: ${rc.childFields.get(tf)?.label ?? label(tf)} is empty — ${names.join(', ')} cannot be derived until it is set`
        })
      }
    }
    for (const ch of plan.changes) {
      const line = lines.find((l) => String(l.id) === ch.id)
      if (!line) continue
      drifts.push({
        parentId: String(parent.id),
        line,
        diffs: Object.keys(ch.patch).map((f) => ({
          field: f,
          was: ch.before[f],
          now: ch.patch[f],
          locked: ch.locked.includes(f)
        }))
      })
    }
  }
  if (drifts.length === 0) return out

  // Resolve FK ids → labels in one batch per related collection.
  const wanted = new Map<string, Set<string>>()
  for (const d of drifts) {
    for (const diff of d.diffs) {
      const rel = rc.childFields.get(diff.field)?.relatedCollection
      if (!rel) continue
      for (const v of [diff.was, diff.now]) {
        if (v == null || v === '') continue
        if (!wanted.has(rel)) wanted.set(rel, new Set())
        wanted.get(rel)?.add(String(v))
      }
    }
  }
  const labels =
    wanted.size > 0 ? await getLabels(wanted).catch(() => ({}) as Record<string, string>) : {}
  const fmt = (field: string, v: unknown): string => {
    if (v == null || v === '') return 'empty'
    const meta = rc.childFields.get(field)
    if (meta?.relatedCollection) {
      const l = labels[`${meta.relatedCollection}:${String(v)}`]
      // Never a raw id: a row with no readable name says so.
      return l ? `"${l}"` : 'an unnamed record'
    }
    const n = typeof v === 'number' ? v : Number(v)
    if (Number.isFinite(n) && String(v).trim() !== '') {
      if (meta?.currency) return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
      return n.toLocaleString('en-US', { maximumFractionDigits: 4 })
    }
    return `"${String(v)}"`
  }
  for (const d of drifts) {
    const head = lineHeadFor(byParent.get(d.parentId) ?? [d.line], d.line, rc.lineField)
    const parts = d.diffs.map((diff) => {
      const lbl = rc.childFields.get(diff.field)?.label ?? label(diff.field)
      return `${lbl} is ${fmt(diff.field, diff.was)} — rules derive ${fmt(diff.field, diff.now)}${diff.locked ? ' (locked)' : ''}`
    })
    out.push({
      item_id: d.parentId,
      field: rc.aliasField,
      rule: 'row-rule',
      message: `${head}: ${parts.join('; ')}`
    })
  }
  return out
}

/**
 * Validation-rule change impact: evaluate CURRENT vs PROPOSED rules for one
 * field over the newest rows and report the flips. Same evaluator the save
 * path uses; date-offset rules judged against the creation date exactly like
 * the sweep (records age past "N days from today" naturally — entry-time is
 * the honest historical reading).
 */
export async function previewValidationImpact(
  collection: string,
  field: string,
  opts: { proposedRules: ValidationRule[]; proposedRequired: boolean; limit: number }
): Promise<{
  scanned: number
  current_failing: number
  proposed_failing: number
  newly_failing: number
  newly_passing: number
  samples: Array<{ id: string | number; label: string; message: string }>
}> {
  if (!(await hasPhysicalColumn(collection, field))) {
    throw new Error('Impact preview supports physical columns only (not M2M aliases)')
  }
  const creationBaseline = (await hasPhysicalColumn(collection, 'date_created'))
    ? 'date_created'
    : (await hasPhysicalColumn(collection, 'created_at'))
      ? 'created_at'
      : null

  const fieldRow = (await db('nivaro_fields')
    .where({ collection, field })
    .first('validation_rules', 'required')) as
    | { validation_rules: string | null; required: boolean | number | null }
    | undefined
  const currentRules = parseJson<ValidationRule[]>(fieldRow?.validation_rules) ?? []
  const currentRequired = fieldRow?.required === true || fieldRow?.required === 1

  const evalRules = (
    rules: ValidationRule[],
    required: boolean,
    value: unknown,
    createdAt: unknown
  ): string | null => {
    if (required) {
      const msg = applyValidationRule({ type: 'required' }, value, field)
      if (msg) return msg
    }
    for (const r of Array.isArray(rules) ? rules : []) {
      if (r.type === 'min_days_from_today' || r.type === 'max_days_from_today') {
        const days = Number(r.value)
        if (!creationBaseline || !Number.isFinite(days)) continue
        if (value == null || value === '' || createdAt == null) continue
        const v = new Date(String(value)).getTime()
        const base = new Date(String(createdAt)).getTime() + days * 86_400_000
        if (Number.isNaN(v) || Number.isNaN(base)) continue
        const fails = r.type === 'min_days_from_today' ? v < base : v > base
        if (fails) {
          return (
            r.message ||
            `${field} must be at ${r.type === 'min_days_from_today' ? 'least' : 'most'} ${days} day(s) out (judged at entry)`
          )
        }
        continue
      }
      const msg = applyValidationRule(r, value, field)
      if (msg) return msg
    }
    return null
  }

  const cols = creationBaseline ? ['id', field, creationBaseline] : ['id', field]
  const rows = (await db(collection).select(cols).orderBy('id', 'desc').limit(opts.limit)) as Array<
    Record<string, unknown>
  >

  let currentFailing = 0
  let proposedFailing = 0
  const newly: Array<{ id: string | number; message: string }> = []
  let newlyPassing = 0
  for (const row of rows) {
    const created = creationBaseline ? row[creationBaseline] : null
    const cur = evalRules(currentRules, currentRequired, row[field], created)
    const prop = evalRules(opts.proposedRules, opts.proposedRequired, row[field], created)
    if (cur) currentFailing++
    if (prop) proposedFailing++
    if (!cur && prop) newly.push({ id: row.id as string | number, message: prop })
    if (cur && !prop) newlyPassing++
  }

  const sampleIds = newly.slice(0, 10).map((n) => String(n.id))
  let labels: Record<string, string> = {}
  try {
    labels = await getLabels(new Map([[collection, new Set(sampleIds)]]))
  } catch {
    // labels are garnish
  }
  return {
    scanned: rows.length,
    current_failing: currentFailing,
    proposed_failing: proposedFailing,
    newly_failing: newly.length,
    newly_passing: newlyPassing,
    samples: newly.slice(0, 10).map((n) => ({
      id: n.id,
      label: labels[`${collection}:${n.id}`] ?? String(n.id),
      message: n.message
    }))
  }
}
