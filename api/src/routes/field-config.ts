import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { orderByNullsLikeMssql, sqlDialect } from '../db/sql-dialect.js'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { markConfigRead } from '../services/config-live.js'
import {
  displayFormulaOf,
  hostDisplayKey,
  isDisplayFormulaField
} from '../services/placement-behaviour.js'
import { withPlacementCascades } from '../services/placement-cascades.js'
import { bustRollupContributorCache } from '../services/rollups.js'

function parseJsonSafe(val: unknown): unknown {
  if (val === null || val === undefined) return val
  if (typeof val !== 'string') return val
  try {
    return JSON.parse(val)
  } catch {
    return val
  }
}

interface FieldRow {
  display?: string | null
  display_options?: string | null
  field: string
  type: string | null
  label: string | null
  note: string | null
  placeholder: string | null
  deprecated_at?: Date | string | null
  deprecation_note?: string | null
  hidden: number | boolean | null
  readonly: number | boolean | null
  required: number | boolean | null
  interface: string | null
  options: string | null
  group_key: string | null
  visibility_rules: string | null
  dependency_config: string | null
  validation_rules: string | null
  lock_condition: string | null
  default_formula: string | null
  computed_formula: string | null
  computed_type: string | null
  cross_record_defaults: string | null
  remote_options_config: string | null
  repeater_schema: string | null
  is_translatable: number | boolean | null
  sort?: number | null
}

function formatFieldConfig(row: FieldRow) {
  return {
    field: row.field,
    type: row.type ?? null,
    label: row.label ?? null,
    note: row.note ?? null,
    placeholder: row.placeholder ?? null,
    deprecated_at: row.deprecated_at ? new Date(row.deprecated_at).toISOString() : null,
    deprecation_note: row.deprecation_note ?? null,
    hidden: !!row.hidden,
    // A derived field is never editable: a rollup is recomputed from its
    // source rows and a write-computed field from its formula, so anything
    // typed in is silently discarded on save. Offering an input for it invites
    // a user to enter a number that quietly does not stick — the exact failure
    // that made "Close Out Lines" look like it had done nothing. An explicit
    // per-layout override can still force it editable.
    readonly: !!row.readonly || row.computed_type === 'rollup' || row.computed_type === 'write',
    required: !!row.required,
    interface: row.interface ?? null,
    display: row.display ?? null,
    display_options: parseJsonSafe(row.display_options),
    options: parseJsonSafe(row.options),
    group_key: row.group_key ?? null,
    visibility_rules: parseJsonSafe(row.visibility_rules),
    dependency_config: parseJsonSafe(row.dependency_config),
    validation_rules: parseJsonSafe(row.validation_rules),
    lock_condition: parseJsonSafe(row.lock_condition),
    default_formula: row.default_formula ?? null,
    computed_formula: row.computed_formula ?? null,
    computed_type: row.computed_type ?? null,
    cross_record_defaults: parseJsonSafe(row.cross_record_defaults),
    remote_options_config: parseJsonSafe(row.remote_options_config),
    repeater_schema: parseJsonSafe(row.repeater_schema),
    is_translatable: !!row.is_translatable
  }
}

// ─── Simple formula evaluator ─────────────────────────────────────────────────

function evaluateFormula(formula: string, values: Record<string, unknown>): unknown {
  const f = formula.trim()

  if (f === 'TODAY()') {
    return new Date().toISOString().slice(0, 10)
  }

  const upperMatch = f.match(/^UPPER\((\w+)\)$/)
  if (upperMatch) {
    const v = values[upperMatch[1]]
    return typeof v === 'string' ? v.toUpperCase() : v
  }

  const lowerMatch = f.match(/^LOWER\((\w+)\)$/)
  if (lowerMatch) {
    const v = values[lowerMatch[1]]
    return typeof v === 'string' ? v.toLowerCase() : v
  }

  const concatMatch = f.match(/^CONCAT\((.+)\)$/)
  if (concatMatch) {
    const parts = concatMatch[1].split(',').map((p) => p.trim())
    return parts
      .map((p) => {
        if (p.startsWith("'") && p.endsWith("'")) return p.slice(1, -1)
        if (p.startsWith('"') && p.endsWith('"')) return p.slice(1, -1)
        return String(values[p] ?? '')
      })
      .join('')
  }

  return undefined
}

// ─── Visibility rule evaluator ────────────────────────────────────────────────

type Condition = { field: string; operator: string; value: unknown }
type VisibilityRules = { show_when?: Condition[]; hide_when?: Condition[] }

function evaluateCondition(cond: Condition, values: Record<string, unknown>): boolean {
  const actual = values[cond.field]
  switch (cond.operator) {
    case 'eq':
      return actual === cond.value
    case 'neq':
      return actual !== cond.value
    case 'null':
      return actual == null
    case 'nnull':
      return actual != null
    case 'in':
      return Array.isArray(cond.value) && cond.value.includes(actual)
    case 'nin':
      return Array.isArray(cond.value) && !cond.value.includes(actual)
    case 'gt':
      return Number(actual) > Number(cond.value)
    case 'lt':
      return Number(actual) < Number(cond.value)
    default:
      return false
  }
}

/**
 * Does a field's own `visibility_rules` ({show_when, hide_when}) hide it for
 * these values? hide_when: any match hides; show_when: shown only when one
 * matches. The one evaluator behind POST /:collection/evaluate-visibility and
 * the form state (#3218, services/form-state.ts).
 */
export function hiddenByVisibilityRules(raw: unknown, values: Record<string, unknown>): boolean {
  if (!raw) return false
  const rules = parseJsonSafe(raw) as VisibilityRules | null
  if (!rules || typeof rules !== 'object') return false
  if (rules.hide_when && rules.hide_when.length > 0) {
    if (rules.hide_when.some((c) => evaluateCondition(c, values))) return true
  }
  if (rules.show_when && rules.show_when.length > 0) {
    if (!rules.show_when.some((c) => evaluateCondition(c, values))) return true
  }
  return false
}

/** Does a field's own `lock_condition` lock it for these values? (evaluate-lock, #3218) */
export function lockedByLockCondition(raw: unknown, values: Record<string, unknown>): boolean {
  if (!raw) return false
  const condition = parseJsonSafe(raw) as Condition | null
  if (!condition || typeof condition !== 'object') return false
  return evaluateCondition(condition, values)
}

// ─── Layout field rows ────────────────────────────────────────────────────────
// ONE formatter for "the collection's fields as these layout placements show
// them": GET /field-config/:collection answers it for a saved layout's
// placements and POST /field-config/:collection/project for the layout
// editor's DRAFT placements, so the editor canvas renders a draft exactly as
// the record page will once it is saved. The base is always the collection's
// own nivaro_fields rows — never a saved placement.

/** One layout placement, from nivaro_layout_field_assignments or an editor draft. */
export interface LayoutFieldAssignment {
  field: string
  group_key: string | null
  sort: number
  label_override: string | null
  is_visible: number | boolean | null
  default_expanded: number | boolean | null
  show_row_revisions: number | boolean | null
  show_approval_chain: number | boolean | null
  col_span: number | null
  overrides: Record<string, unknown> | null
  widget_id: number | null
  input_bindings: string | null
  lock_conditions: string | null
  allow_revision_restore: number | boolean | null
}

/** Relation-path placements one POST /project may carry (each walks its chain). */
export const MAX_PROJECT_PATHS = 200

const ASSIGNMENT_COLUMNS = [
  'field',
  'group_key',
  'sort',
  'label_override',
  'is_visible',
  'default_expanded',
  'show_row_revisions',
  'show_approval_chain',
  'col_span',
  'overrides',
  'widget_id',
  'input_bindings',
  'lock_conditions',
  'allow_revision_restore'
] as const

/** A stored row or a draft placement as the formatter reads it (overrides parsed). */
export function normalizeLayoutAssignment(a: Record<string, unknown>): LayoutFieldAssignment {
  let overrides: Record<string, unknown> | null = null
  try {
    const raw = typeof a.overrides === 'string' ? JSON.parse(a.overrides) : a.overrides
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      // #2608: an editor note is for the layout editor only, never a record page.
      const { editor_note: _note, ...rest } = raw as Record<string, unknown>
      overrides = rest
    }
  } catch {
    /* noop */
  }
  const num = (v: unknown) => (v == null || v === '' ? null : Number(v))
  const flag = (v: unknown) => (v == null ? null : (v as number | boolean))
  const str = (v: unknown) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v))
  return {
    field: String(a.field),
    group_key: a.group_key == null ? null : String(a.group_key),
    sort: Number(a.sort ?? 0),
    label_override: a.label_override == null ? null : String(a.label_override),
    is_visible: flag(a.is_visible),
    default_expanded: flag(a.default_expanded),
    show_row_revisions: flag(a.show_row_revisions),
    show_approval_chain: flag(a.show_approval_chain),
    col_span: num(a.col_span),
    overrides,
    widget_id: num(a.widget_id),
    input_bindings: str(a.input_bindings),
    lock_conditions: str(a.lock_conditions),
    allow_revision_restore: flag(a.allow_revision_restore)
  }
}

async function loadFieldRows(collection: string): Promise<FieldRow[]> {
  const q = db('nivaro_fields')
    .where({ collection })
    .select(
      'field',
      'type',
      'label',
      'note',
      'display',
      'display_options',
      'hidden',
      'readonly',
      'required',
      'interface',
      'options',
      'group_key',
      'visibility_rules',
      'dependency_config',
      'validation_rules',
      'lock_condition',
      'default_formula',
      'computed_formula',
      'computed_type',
      'cross_record_defaults',
      'remote_options_config',
      'repeater_schema',
      'is_translatable',
      'sort',
      'placeholder',
      'deprecated_at',
      'deprecation_note'
    )
  // Unsorted fields in creation order, NULL sorts first — as SQL Server answers (whose clustered
  // id order breaks the ties); SQL Server's SQL is unchanged (services/collections.ts loadFields).
  orderByNullsLikeMssql(db, q, 'sort')
  if (sqlDialect(db) !== 'mssql') q.orderBy('id', 'asc')
  return (await q) as FieldRow[]
}

/** The `values` object the config evaluators read, or null when the body
 *  has none (a missing body used to throw → 500). */
function evaluatorValues(body: unknown): Record<string, unknown> | null {
  const values = (body as { values?: unknown } | null | undefined)?.values
  return values && typeof values === 'object' && !Array.isArray(values)
    ? (values as Record<string, unknown>)
    : null
}

/**
 * The field-config rows for `assignments`: one formatted row per (field,
 * group_key) placement (a field placed twice appears twice), unplaced fields
 * as layout_assigned false, virtual O2M/M2M and relation-path placements
 * included, sorted. `__ungrouped_pos__` carries the ungrouped zone's sort.
 */
export async function formatLayoutFieldRows(
  collection: string,
  assignments: LayoutFieldAssignment[]
): Promise<{ data: unknown[]; ungrouped_sort: number | null }> {
  const rows = await loadFieldRows(collection)
  // Multi-group: a field may have multiple assignments (different group_keys)
  const assignmentsByField = new Map<string, LayoutFieldAssignment[]>()
  let ungrouped_sort: number | null = null
  for (const a of assignments) {
    if (a.field === '__ungrouped_pos__') {
      ungrouped_sort = a.sort
      continue
    }
    const existing = assignmentsByField.get(a.field)
    if (existing) existing.push(a)
    else assignmentsByField.set(a.field, [a])
  }

  // Dotted relation-path fields may have a nivaro_fields alias row (created by
  // the rename PATCH) — capture its label but keep them OUT of the normal
  // emission so they always render via the relation-path virtual branch.
  const dottedLabels = new Map<string, string | null>()
  for (const r of rows) {
    if (r.field.includes('.') && !r.field.startsWith('__'))
      dottedLabels.set(r.field, r.label ?? null)
  }
  const plainRows = rows.filter((r) => !dottedLabels.has(r.field))
  const knownFields = new Set(plainRows.map((r) => r.field))

  // Emit one formatted row per (field, group_key) assignment — multi-group fields appear multiple times
  const formatted: unknown[] = []
  for (const [rowIdx, row] of plainRows.entries()) {
    const fieldAssignments = assignmentsByField.get(row.field)
    const base = formatFieldConfig(row)

    if (!fieldAssignments || fieldAssignments.length === 0) {
      // Strip layout-specific options so unassigned fields don't inherit from global field metadata
      const unassignedOpts = base.options ? { ...(base.options as Record<string, unknown>) } : null
      if (unassignedOpts) {
        delete unassignedOpts.col_span
        delete unassignedOpts.show_row_revisions
      }
      formatted.push({
        ...base,
        options: unassignedOpts,
        sort: row.sort ?? rowIdx,
        layout_assigned: false,
        _overrides: null
      })
      continue
    }

    for (const assignment of fieldAssignments) {
      const ov = assignment.overrides ?? null
      // Start from base.options but strip layout-specific keys so the assignment is authoritative
      let options: Record<string, unknown> | null = base.options
        ? { ...(base.options as Record<string, unknown>) }
        : null
      if (options) {
        delete options.col_span
        delete options.show_row_revisions
      }
      if (assignment.col_span != null)
        options = { ...(options ?? {}), col_span: assignment.col_span }
      if (assignment.show_row_revisions) options = { ...(options ?? {}), show_row_revisions: true }
      if (assignment.lock_conditions)
        options = { ...(options ?? {}), lock_conditions: assignment.lock_conditions }
      if (assignment.allow_revision_restore != null)
        options = {
          ...(options ?? {}),
          allow_revision_restore: !!assignment.allow_revision_restore
        }
      if (ov?.options && typeof ov.options === 'object')
        options = { ...(options ?? {}), ...(ov.options as Record<string, unknown>) }
      formatted.push({
        ...base,
        options,
        label: ov?.label !== undefined ? (ov.label as string | null) : base.label,
        note: ov?.note !== undefined ? (ov.note as string | null) : base.note,
        hidden: ov?.hidden !== undefined ? !!ov.hidden : base.hidden,
        // base.readonly already carries the derived-field rule. A layout
        // override cannot switch it back on for a computed field via the
        // wholesale `readonly` key (the layout editor writes it with its
        // defaults — a `false` there is serialization, not a decision).
        // `editable_computed` is the EXPLICIT opt-in: it lifts only the
        // derived-field rule, letting a layout accept manual entry for a
        // rollup (a PUB workflow's Total REQ Amount, entered by hand
        // because no lines exist to sum). The next contributor write still
        // recalculates a stored rollup — the flag is per-layout curation,
        // not a change to what the field IS.
        readonly:
          ov?.editable_computed === true &&
          (base.computed_type === 'rollup' || base.computed_type === 'write')
            ? // Only the FIELD's own explicit readonly still binds — the
              // override's readonly is the derived state serialized back by
              // the settings sheet, which is exactly what this flag lifts.
              !!row.readonly
            : base.readonly || (ov?.readonly !== undefined ? !!ov.readonly : base.readonly),
        required: ov?.required !== undefined ? !!ov.required : base.required,
        interface: ov?.interface !== undefined ? (ov.interface as string | null) : base.interface,
        placeholder:
          ov?.placeholder !== undefined
            ? (ov.placeholder as string | null)
            : ((base as Record<string, unknown>).placeholder ?? null),
        // A placement's own cascade list (overrides.cascade_filters) replaces the
        // field's on this form only (services/placement-cascades.ts).
        dependency_config: withPlacementCascades(
          ov?.dependency_config !== undefined
            ? ov.dependency_config
            : ((base as Record<string, unknown>).dependency_config ?? null),
          ov
        ),
        group_key: assignment.group_key,
        sort: assignment.sort,
        layout_assigned: true,
        // Inline-rename label (distinct from overrides.label) — the layouts
        // editor round-trips it; header field chips read it back on load.
        label_override: assignment.label_override ?? null,
        lock_conditions: assignment.lock_conditions ?? null,
        allow_revision_restore:
          assignment.allow_revision_restore == null ? true : !!assignment.allow_revision_restore,
        widget_id: assignment.widget_id ?? null,
        input_bindings: assignment.input_bindings ?? null,
        _overrides: ov
      })
    }
  }

  // Virtual fields (O2M/M2M alias with no nivaro_fields row) that are in assignments
  for (const [field, fieldAssignments] of assignmentsByField.entries()) {
    if (knownFields.has(field)) continue
    // #2712: a display formula placement — a read-only value the browser
    // computes from the form's fields; it has no column and is never stored.
    if (isDisplayFormulaField(field)) {
      for (const a of fieldAssignments) {
        const ov = a.overrides ?? null
        formatted.push({
          field,
          label: typeof ov?.label === 'string' ? ov.label : 'Formula',
          note: typeof ov?.note === 'string' ? ov.note : null,
          hidden: ov?.hidden === true,
          readonly: true,
          required: false,
          interface: 'display-formula',
          display: null,
          display_options: null,
          options: {
            ...(a.col_span != null ? { col_span: a.col_span } : {}),
            display_formula: displayFormulaOf(ov) ?? { expr: '', format: '', currency: null }
          },
          group_key: a.group_key,
          sort: a.sort,
          label_override: a.label_override,
          is_visible: a.is_visible,
          default_expanded: a.default_expanded,
          show_row_revisions: false,
          show_approval_chain: null,
          lock_conditions: null,
          allow_revision_restore: false,
          widget_id: null,
          input_bindings: null,
          layout_assigned: true,
          is_virtual: true as unknown,
          dependency_config: null,
          type: 'alias',
          _overrides: ov
        })
      }
      continue
    }
    // A host display placement (`__host_<key>__`): a read-only value the host app draws from
    // the form's draft (placement-behaviour.ts isHostDisplayField); no column, never stored.
    const hostKey = hostDisplayKey(field)
    if (hostKey) {
      for (const a of fieldAssignments) {
        const ov = a.overrides ?? null
        formatted.push({
          field,
          label: typeof ov?.label === 'string' ? ov.label : 'Value',
          note: typeof ov?.note === 'string' ? ov.note : null,
          hidden: ov?.hidden === true,
          readonly: true,
          required: false,
          interface: 'host-display',
          display: null,
          display_options: null,
          options: { ...(a.col_span != null ? { col_span: a.col_span } : {}), host_key: hostKey },
          group_key: a.group_key,
          sort: a.sort,
          label_override: a.label_override,
          is_visible: a.is_visible,
          default_expanded: a.default_expanded,
          show_row_revisions: false,
          show_approval_chain: null,
          lock_conditions: null,
          allow_revision_restore: false,
          widget_id: null,
          input_bindings: null,
          layout_assigned: true,
          is_virtual: true as unknown,
          dependency_config: null,
          type: 'alias',
          _overrides: ov
        })
      }
      continue
    }
    // Relation-path field ('order.customer.account_number'): read-only
    // display of a value reached through M2O hops. Rendered via the shared
    // form's relation-path handling; value resolved by /items/:col/:id/resolve-paths.
    if (field.includes('.') && !field.startsWith('__')) {
      // Final entity collection of the chain — lets the layout settings popover
      // list the target's detail layouts for drill-down config.
      let pathTarget: string | null = null
      try {
        const { classifyRelationSegment } = await import('../services/queues.js')
        const { getRelations } = await import('../services/collections.js')
        let cur = collection
        for (const seg of field.split('.')) {
          const info = classifyRelationSegment(cur, seg, await getRelations(cur))
          if (!info?.relatedCollection) break
          cur = info.relatedCollection
          pathTarget = cur
        }
      } catch {
        /* leave null */
      }
      for (const a of fieldAssignments) {
        const autoLabel = field
          .split('.')
          .map((seg) => seg.replace(/_/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase()))
          .join(' → ')
        const aliasLabel = dottedLabels.get(field) ?? null
        const ov = a.overrides ?? null
        formatted.push({
          field,
          // Alias precedence: chip settings (overrides.label) -> inline rename
          // (label_override) -> nivaro_fields alias row -> auto from the path.
          label: (ov?.label as string | null) ?? a.label_override ?? aliasLabel ?? autoLabel,
          note: (ov?.note as string | null) ?? null,
          hidden: false,
          readonly: true,
          required: false,
          interface: 'relation-path',
          display: null,
          display_options: null,
          options: {
            ...(ov?.options && typeof ov.options === 'object'
              ? (ov.options as Record<string, unknown>)
              : {}),
            // the placement's width wins, as for real fields
            ...(a.col_span != null ? { col_span: a.col_span } : {}),
            ...(pathTarget ? { path_target_collection: pathTarget } : {})
          },
          group_key: a.group_key,
          sort: a.sort,
          label_override: a.label_override,
          is_visible: a.is_visible,
          default_expanded: a.default_expanded,
          show_row_revisions: false,
          show_approval_chain: null,
          lock_conditions: null,
          allow_revision_restore: false,
          // Header display bindings (link template, color, format) save per
          // assignment for dotted fields too — hardcoding null here made the
          // editor seed empty on reload and the next auto-save WIPE the
          // stored value.
          widget_id: null,
          input_bindings: a.input_bindings ?? null,
          layout_assigned: true,
          is_virtual: true as unknown,
          dependency_config: null,
          type: 'string',
          _overrides: a.overrides ?? null
        })
      }
      continue
    }
    for (const a of fieldAssignments) {
      const ov = a.overrides ?? null
      let virtualOpts: Record<string, unknown> | null = a.show_row_revisions
        ? { show_row_revisions: true }
        : null
      if (a.lock_conditions)
        virtualOpts = { ...(virtualOpts ?? {}), lock_conditions: a.lock_conditions }
      if (a.allow_revision_restore != null)
        virtualOpts = {
          ...(virtualOpts ?? {}),
          allow_revision_restore: !!a.allow_revision_restore
        }
      if (ov?.options && typeof ov.options === 'object') {
        virtualOpts = { ...(virtualOpts ?? {}), ...(ov.options as Record<string, unknown>) }
      }
      // the placement's width wins, as for real fields
      if (a.col_span != null) virtualOpts = { ...(virtualOpts ?? {}), col_span: a.col_span }
      formatted.push({
        field,
        label: (ov?.label as string | null) ?? null,
        note: null,
        hidden: false,
        readonly: false,
        required: false,
        interface: ov?.interface !== undefined ? (ov.interface as string | null) : 'o2m',
        options: virtualOpts,
        group_key: a.group_key,
        sort: a.sort,
        label_override: a.label_override,
        is_visible: a.is_visible,
        default_expanded: a.default_expanded,
        show_row_revisions: a.show_row_revisions,
        show_approval_chain: a.show_approval_chain,
        lock_conditions: a.lock_conditions ?? null,
        allow_revision_restore:
          a.allow_revision_restore == null ? true : !!a.allow_revision_restore,
        widget_id: a.widget_id ?? null,
        input_bindings: a.input_bindings ?? null,
        layout_assigned: true,
        is_virtual: true as unknown,
        dependency_config: null,
        _overrides: ov
      })
    }
  }

  ;(formatted as Array<{ sort?: number }>).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))

  // The column's character limit, so forms can stop a too-long value before
  // the save fails (army 2026-10-25: "Vendor Contact" too long, no field named).
  // null = not a sized string column (nvarchar(max), numbers, virtual fields).
  const { columnShapes } = await import('../services/items.js')
  const shapes = (await columnShapes(collection).catch(() => new Map())) as Map<
    string,
    { type: string; length?: number | null }
  >
  for (const row of formatted as Array<{ field?: string; max_length?: number | null }>) {
    const shape = row.field ? shapes.get(row.field.toLowerCase()) : undefined
    const len = Number(shape?.length)
    row.max_length =
      shape && /char/i.test(String(shape.type)) && Number.isFinite(len) && len > 0 ? len : null
  }

  return { data: formatted, ungrouped_sort }
}

export async function fieldConfigRoutes(app: FastifyInstance) {
  // GET /field-config/:collection — get all field configs, overlaid with active layout assignments
  app.get('/:collection', { preHandler: authenticate }, async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const { layout_id } = req.query as { layout_id?: string }

    // Resolve layout assignments — use explicit layout_id or fall back to active layout
    let targetLayoutId: number | null = null
    if (layout_id) {
      const parsed = parseInt(layout_id, 10)
      if (!Number.isFinite(parsed)) return reply.code(400).send({ error: 'Invalid layout_id' })
      targetLayoutId = parsed
    } else {
      const active = await db('nivaro_collection_layouts')
        .where({ collection, is_active: 1 })
        .first('id')
      targetLayoutId = active?.id ?? null
    }
    const stored =
      targetLayoutId !== null
        ? ((await db('nivaro_layout_field_assignments')
            .where({ layout_id: targetLayoutId })
            .select(...ASSIGNMENT_COLUMNS)) as Array<Record<string, unknown>>)
        : []
    return reply.send(
      await formatLayoutFieldRows(collection, stored.map(normalizeLayoutAssignment))
    )
  })

  // POST /field-config/:collection/project {assignments} — the rows GET would
  // answer if these placements were the saved layout (the layout editor's
  // canvas renders its unsaved draft through it). A read: writes nothing.
  app.post('/:collection/project', { preHandler: requireAdmin }, async (req, reply) => {
    markConfigRead(req)
    const { collection } = req.params as { collection: string }
    const list = (req.body as { assignments?: unknown } | null)?.assignments
    if (!Array.isArray(list) || list.length > 2000)
      return reply.code(400).send({ error: 'assignments must be an array of at most 2000' })
    const assignments: LayoutFieldAssignment[] = []
    for (const a of list) {
      if (!a || typeof a !== 'object' || typeof (a as { field?: unknown }).field !== 'string')
        return reply.code(400).send({ error: 'every assignment needs a field' })
      assignments.push(normalizeLayoutAssignment(a as Record<string, unknown>))
    }
    // Each relation-path placement walks its relation chain — bound the work.
    const paths = assignments.filter((a) => a.field.includes('.') && !a.field.startsWith('__'))
    if (paths.length > MAX_PROJECT_PATHS)
      return reply
        .code(400)
        .send({ error: `at most ${MAX_PROJECT_PATHS} relation-path placements` })
    return reply.send(await formatLayoutFieldRows(collection, assignments))
  })

  // PATCH /field-config/:collection/:field — update field config
  app.patch('/:collection/:field', { preHandler: requireAdmin }, async (req, reply) => {
    const { collection, field } = req.params as { collection: string; field: string }

    app.log.info({ collection, field }, 'field-config PATCH')

    let existing = await db('nivaro_fields').where({ collection, field }).first()
    app.log.info({ existing: !!existing }, 'field-config PATCH existing check')
    if (!existing) {
      // Auto-create an alias row for virtual fields (M2M/O2M) that have no nivaro_fields row.
      try {
        await db('nivaro_fields').insert({
          collection,
          field,
          type: 'alias',
          interface: null,
          hidden: false,
          readonly: false,
          required: false,
          sort: null,
          label: null,
          note: null,
          options: null,
          group_key: null,
          visibility_rules: null,
          dependency_config: null,
          validation_rules: null,
          lock_condition: null,
          default_formula: null,
          cross_record_defaults: null,
          remote_options_config: null,
          repeater_schema: null,
          is_translatable: false
        })
        existing = await db('nivaro_fields').where({ collection, field }).first()
      } catch (insertErr) {
        const msg = insertErr instanceof Error ? insertErr.message : String(insertErr)
        return reply.code(500).send({ error: `Failed to create field row: ${msg}` })
      }
    }

    const body = req.body as Partial<{
      label: string | null
      note: string | null
      hidden: boolean
      readonly: boolean
      required: boolean
      interface: string | null
      group_key: string | null
      sort: number | null
      col_span: number | null
      options: string | null
      inline_relation: boolean | null
      max_values: number | null
      visibility_rules: unknown
      dependency_config: unknown
      validation_rules: unknown
      lock_condition: unknown
      default_formula: string | null
      cross_record_defaults: unknown
      remote_options_config: unknown
      repeater_schema: unknown
      is_translatable: boolean
    }>

    const patch: Record<string, unknown> = { updated_at: new Date() }

    if ('label' in body) patch.label = body.label ?? null
    if ('note' in body) patch.note = body.note ?? null
    if ('placeholder' in body)
      patch.placeholder = (body as Record<string, unknown>).placeholder ?? null
    if ('hidden' in body) patch.hidden = body.hidden ? 1 : 0
    if ('readonly' in body) patch.readonly = body.readonly ? 1 : 0
    // Deprecation (#613): `deprecated: true` stamps now (kept when already
    // set), `deprecated: false` clears; the note travels with it.
    if ('deprecated' in body) {
      const on = !!(body as Record<string, unknown>).deprecated
      const already = (existing as { deprecated_at?: Date | string | null }).deprecated_at
      patch.deprecated_at = on ? (already ?? new Date()) : null
      if (!on) patch.deprecation_note = null
    }
    if ('deprecation_note' in body) {
      const n = (body as Record<string, unknown>).deprecation_note
      patch.deprecation_note = n == null || n === '' ? null : String(n).slice(0, 500)
    }
    if ('required' in body) patch.required = body.required ? 1 : 0
    if ('interface' in body) patch.interface = body.interface ?? null
    if ('group_key' in body) patch.group_key = body.group_key ?? null
    if ('sort' in body) patch.sort = body.sort ?? null
    if (
      'options' in body &&
      !('col_span' in body) &&
      !('inline_relation' in body) &&
      !('max_values' in body)
    ) {
      // GET returns options PARSED; accept the object form back (a round-trip
      // of what was read used to reach tedious as an object → 'Invalid string').
      const o = body.options as unknown
      patch.options = o == null ? null : typeof o === 'string' ? o : JSON.stringify(o)
    }
    if ('col_span' in body || 'inline_relation' in body || 'max_values' in body) {
      let opts: Record<string, unknown> = {}
      try {
        opts = JSON.parse(String(existing.options ?? '{}'))
      } catch {
        /* noop */
      }
      if ('col_span' in body) {
        if (body.col_span == null) delete opts.col_span
        else opts.col_span = body.col_span
      }
      if ('inline_relation' in body) {
        if ((body as Record<string, unknown>).inline_relation == null) delete opts.inline_relation
        else opts.inline_relation = (body as Record<string, unknown>).inline_relation
      }
      if ('max_values' in body) {
        const mv = (body as Record<string, unknown>).max_values
        if (mv == null) delete opts.max_values
        else opts.max_values = mv
      }
      patch.options = JSON.stringify(opts)
    }
    if ('visibility_rules' in body)
      patch.visibility_rules =
        body.visibility_rules != null ? JSON.stringify(body.visibility_rules) : null
    if ('dependency_config' in body)
      patch.dependency_config =
        body.dependency_config != null ? JSON.stringify(body.dependency_config) : null
    if ('validation_rules' in body)
      patch.validation_rules =
        body.validation_rules != null ? JSON.stringify(body.validation_rules) : null
    if ('lock_condition' in body)
      patch.lock_condition =
        body.lock_condition != null ? JSON.stringify(body.lock_condition) : null
    if ('default_formula' in body) patch.default_formula = body.default_formula ?? null
    if ('cross_record_defaults' in body)
      patch.cross_record_defaults =
        body.cross_record_defaults != null ? JSON.stringify(body.cross_record_defaults) : null
    if ('remote_options_config' in body)
      patch.remote_options_config =
        body.remote_options_config != null ? JSON.stringify(body.remote_options_config) : null
    if ('repeater_schema' in body)
      patch.repeater_schema =
        body.repeater_schema != null ? JSON.stringify(body.repeater_schema) : null
    if ('is_translatable' in body) patch.is_translatable = body.is_translatable ? 1 : 0

    await db('nivaro_fields').where({ collection, field }).update(patch)
    bustRollupContributorCache()

    const updated = (await db('nivaro_fields')
      .where({ collection, field })
      .select(
        'field',
        'label',
        'note',
        'hidden',
        'readonly',
        'required',
        'interface',
        'options',
        'group_key',
        'visibility_rules',
        'dependency_config',
        'validation_rules',
        'lock_condition',
        'default_formula',
        'cross_record_defaults',
        'remote_options_config',
        'repeater_schema',
        'is_translatable',
        'deprecated_at',
        'deprecation_note'
      )
      .first()) as FieldRow

    await logActivity({
      action: 'schema-field-update',
      user: req.user?.id,
      collection,
      item: field,
      comment: 'field-config',
      req
    })

    return reply.send({ data: formatFieldConfig(updated) })
  })

  // POST /field-config/:collection/evaluate-visibility
  app.post('/:collection/evaluate-visibility', { preHandler: authenticate }, async (req, reply) => {
    markConfigRead(req)
    const { collection } = req.params as { collection: string }
    const values = evaluatorValues(req.body)
    if (!values) return reply.code(400).send({ error: 'values must be an object' })

    const rows = (await db('nivaro_fields')
      .where({ collection })
      .select('field', 'visibility_rules')) as Array<{
      field: string
      visibility_rules: string | null
    }>

    const hidden_fields: string[] = []
    for (const row of rows) {
      if (hiddenByVisibilityRules(row.visibility_rules, values)) hidden_fields.push(row.field)
    }

    return reply.send({ hidden_fields })
  })

  // POST /field-config/:collection/evaluate-defaults
  app.post('/:collection/evaluate-defaults', { preHandler: authenticate }, async (req, reply) => {
    markConfigRead(req)
    const { collection } = req.params as { collection: string }
    const values = evaluatorValues(req.body)
    const trigger_field = (req.body as { trigger_field?: unknown } | null)?.trigger_field
    if (!values || typeof trigger_field !== 'string')
      return reply.code(400).send({ error: 'trigger_field and values are required' })

    const rows = (await db('nivaro_fields')
      .where({ collection })
      .whereNotNull('default_formula')
      .select('field', 'default_formula')) as Array<{
      field: string
      default_formula: string
    }>

    const updates: Record<string, unknown> = {}

    for (const row of rows) {
      const formula = row.default_formula
      // Only evaluate if the formula references the trigger field
      if (!formula.includes(trigger_field) && formula !== 'TODAY()') continue
      const result = evaluateFormula(formula, values)
      if (result !== undefined) {
        updates[row.field] = result
      }
    }

    return reply.send({ updates })
  })

  // POST /field-config/:collection/evaluate-lock
  app.post('/:collection/evaluate-lock', { preHandler: authenticate }, async (req, reply) => {
    markConfigRead(req)
    const { collection } = req.params as { collection: string }
    const values = evaluatorValues(req.body)
    if (!values) return reply.code(400).send({ error: 'values must be an object' })

    const rows = (await db('nivaro_fields')
      .where({ collection })
      .whereNotNull('lock_condition')
      .select('field', 'lock_condition')) as Array<{
      field: string
      lock_condition: string
    }>

    const locked_fields: string[] = []
    for (const row of rows) {
      if (lockedByLockCondition(row.lock_condition, values)) locked_fields.push(row.field)
    }

    return reply.send({ locked_fields })
  })

  // POST /field-config/:collection/cascade
  app.post('/:collection/cascade', { preHandler: authenticate }, async (req, reply) => {
    markConfigRead(req)
    const { collection } = req.params as { collection: string }
    const values = evaluatorValues(req.body)
    const changed_field = (req.body as { changed_field?: unknown } | null)?.changed_field
    if (!values || typeof changed_field !== 'string')
      return reply.code(400).send({ error: 'changed_field and values are required' })

    const rows = (await db('nivaro_fields')
      .where({ collection })
      .whereNotNull('dependency_config')
      .select('field', 'dependency_config')) as Array<{
      field: string
      dependency_config: string
    }>

    const updates: Record<string, unknown> = {}
    const option_filters: Record<string, unknown> = {}

    for (const row of rows) {
      const config = parseJsonSafe(row.dependency_config) as {
        depends_on?: string
        filter_by?: string
        clear_on_change?: boolean
        option_filter?: Record<string, unknown>
      } | null
      if (!config) continue
      if (config.depends_on !== changed_field && config.filter_by !== changed_field) continue

      if (config.clear_on_change) {
        updates[row.field] = null
      }

      if (config.option_filter) {
        const filterValue = values[changed_field]
        option_filters[row.field] = {
          ...config.option_filter,
          _parent_value: filterValue
        }
      }
    }

    return reply.send({ updates, option_filters })
  })
}
