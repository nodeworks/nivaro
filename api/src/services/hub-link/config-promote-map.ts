import { createHash } from 'node:crypto'
import { hashRow, type SnapshotRow } from '../config-inventory.js'
import {
  type JsonKind,
  type Relations,
  relationsOf,
  type WalkCtx,
  walkConfigJson,
  walkFieldMap
} from './config-promote-json.js'

/**
 * Hub config promotion: rows are matched across environments by a NATURAL key, never by id —
 * two environments the Hub created have their own databases, so the same id is routinely a
 * different thing. Pure.
 *
 *   table                    natural key                        references (remapped)
 *   nivaro_roles             name                               workspace → workspace by name
 *   nivaro_policies          role + collection + action         role → role by name
 *   nivaro_flows             name
 *   nivaro_flow_operations   flow + step key (name if no key)   flow, resolve, reject → by key;
 *                                                               options: api_id / external_api →
 *                                                               external API by name, flow_id →
 *                                                               flow, run_as / user / owner →
 *                                                               person by email, role(s) → role
 *   nivaro_payload_templates key                                external_api → by name
 *   nivaro_settings          the one settings row
 *
 * A row the target has under the same natural key is updated in place (its own id); a row it
 * does not have is inserted with a NEW id (never the source's). Every reference is rewritten to
 * the target's id of the same thing; a raw id is never carried. Refusals (the plan answers them,
 * nothing is written):
 *   ROW_UNMATCHED  a row with no natural key, or two rows sharing one, or a new row whose new id
 *                  is already taken on the target
 *   REF_UNMAPPED   a reference the target has nothing for (an external API, person, role or
 *                  workspace of that name), or a literal id in step options the Hub cannot map
 * A step whose flow changed is a different natural key: a new step on the target (it never keeps
 * another step's URL).
 *
 * Forms and pipelines (hubx cfg):
 *   nivaro_workflow_templates           name
 *   nivaro_workflow_states              pipeline + step key             template
 *   nivaro_workflow_transitions         pipeline + from + to + label    template, from/to → step;
 *                                                                       JSON (required_roles,
 *                                                                       actions, rules, open_when)
 *   nivaro_workflow_bindings            collection                      template, auto_start_state;
 *                                                                       start_state_roles
 *   nivaro_pipeline_owner_dimensions    binding + field                 binding
 *   nivaro_pipeline_owner_groups        pipeline step + filter set      template, state; filters
 *                                                                       (id_value → record by label)
 *   nivaro_layout_templates             kind + name                     workspace; payload
 *   nivaro_collection_layouts           collection + name               parent / addendum form,
 *                                                                       PDF template, pipeline; JSON
 *   nivaro_field_groups                 collection + form + key         form, container; JSON
 *   nivaro_layout_field_assignments     form + field                    form, widget; JSON
 *   nivaro_layout_section_links         form + section key              form, form template
 * JSON columns go through the walker (config-promote-json): known keys, rules on a relation field
 * (a business record by its label, a person by email), and any other uuid refused.
 */

export type RefKind =
  | 'role'
  | 'flow'
  | 'flow_op'
  | 'external_api'
  | 'user'
  | 'workspace'
  | 'wf_template'
  | 'wf_state'
  | 'wf_binding'
  | 'layout'
  | 'field_group'
  | 'layout_template'
  | 'widget'
  | 'pdf_template'
  | 'payload_template'
  | 'record'
  /** Not a row: `<collection>.<field>` the SOURCE read as a relation (schema drift check). */
  | 'relfield'

/** A kind in words (refusal reasons, the plan). */
export const KIND_WORD: Record<RefKind, string> = {
  role: 'role',
  flow: 'flow',
  flow_op: 'flow step',
  external_api: 'external API',
  user: 'person',
  workspace: 'workspace',
  wf_template: 'pipeline',
  wf_state: 'pipeline step',
  wf_binding: 'pipeline binding',
  layout: 'form',
  field_group: 'form section',
  layout_template: 'form template',
  widget: 'widget',
  pdf_template: 'PDF template',
  payload_template: 'payload template',
  record: 'record',
  relfield: 'relation field'
}

export interface TableSpec {
  table: string
  idKind: 'uuid' | 'int'
  /** Natural key of a row; `nk(kind, id)` names a referenced row of this side. */
  natural(
    row: Record<string, unknown>,
    nk: (kind: RefKind, id: unknown) => string | null
  ): string | null
  refs: Record<string, RefKind>
  /** JSON columns whose ids are rewritten (flow step options). */
  jsonRefs?: string[]
  /** Permission JSON: role ids rewritten, any other uuid / id refused. */
  policyJson?: string[]
  /** Form / pipeline JSON through the reference walker (`fieldmap` = `{field: value}`). */
  configJson?: Record<string, 'json' | 'fieldmap'>
  /** The collections a row's rule fields are read from (its own, its form's, its pipeline's). */
  context?: (
    row: Record<string, unknown>,
    tables: Record<string, Record<string, SnapshotRow>>
  ) => string[]
}

const low = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null)
const lowAny = (v: unknown) =>
  v == null ? '' : typeof v === 'string' ? v.trim().toLowerCase() : JSON.stringify(v).toLowerCase()

function parseJsonValue(v: unknown): unknown {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

/**
 * An owner group's filter set as its identity (field + op + shown value, order-free) — the same
 * idea as the owner-matrix sheet's filterSetKey. A group with no filters is the step's catch-all.
 */
export function ownerFilterKey(filters: unknown): string {
  const list = parseJsonValue(filters)
  if (!Array.isArray(list) || !list.length) return 'everyone-else'
  return list
    .filter((f) => f && typeof f === 'object')
    .map((f) => {
      const o = f as Record<string, unknown>
      const v = Array.isArray(o.value) ? o.value.map(lowAny).sort().join(',') : lowAny(o.value)
      return `${lowAny(o.field)}|${lowAny(o.op) || 'eq'}|${v}`
    })
    .sort()
    .join(';')
}

type Tables = Record<string, Record<string, SnapshotRow>>

/** Context collections: the collections a pipeline is bound to (its bindings on this side). */
const boundCollections = (template: unknown, tables: Tables): string[] =>
  Object.values(tables.nivaro_workflow_bindings ?? {})
    .filter((b) => String(b.data.template ?? '') === String(template ?? ''))
    .map((b) => String(b.data.collection ?? ''))
    .filter(Boolean)
const formCollection = (layoutId: unknown, tables: Tables): string[] => {
  const c = tables.nivaro_collection_layouts?.[String(layoutId ?? '')]?.data.collection
  return typeof c === 'string' && c ? [c] : []
}
const ownCollection = (r: Record<string, unknown>, col = 'collection'): string[] =>
  typeof r[col] === 'string' && r[col] ? [r[col] as string] : []

export const SPECS: readonly TableSpec[] = [
  {
    table: 'nivaro_roles',
    idKind: 'uuid',
    natural: (r) => (low(r.name) ? `role:${low(r.name)}` : null),
    refs: { workspace: 'workspace' }
  },
  {
    table: 'nivaro_policies',
    idKind: 'int',
    natural: (r, nk) => {
      const role = nk('role', r.role)
      return role && low(r.collection) && low(r.action)
        ? `${role}|${low(r.collection)}|${low(r.action)}`
        : null
    },
    refs: { role: 'role' },
    policyJson: ['fields', 'permissions', 'presets', 'row_filter', 'validation']
  },
  {
    table: 'nivaro_flows',
    idKind: 'uuid',
    natural: (r) => (low(r.name) ? `flow:${low(r.name)}` : null),
    refs: {}
  },
  {
    table: 'nivaro_flow_operations',
    idKind: 'uuid',
    natural: (r, nk) => {
      const flow = nk('flow', r.flow)
      const step = low(r.key) ?? low(r.name)
      return flow && step ? `${flow}|${step}` : null
    },
    refs: { flow: 'flow', resolve: 'flow_op', reject: 'flow_op' },
    jsonRefs: ['options']
  },
  {
    table: 'nivaro_payload_templates',
    idKind: 'int',
    natural: (r) => (low(r.key) ? `tpl:${low(r.key)}` : null),
    refs: { external_api: 'external_api' }
  },
  {
    table: 'nivaro_settings',
    idKind: 'int',
    natural: () => 'settings',
    refs: {}
  },
  // ── pipelines ──
  {
    table: 'nivaro_workflow_templates',
    idKind: 'uuid',
    natural: (r) => (low(r.name) ? `wf:${low(r.name)}` : null),
    refs: {}
  },
  {
    table: 'nivaro_workflow_states',
    idKind: 'uuid',
    natural: (r, nk) => {
      const t = nk('wf_template', r.template)
      return t && low(r.key) ? `${t}|${low(r.key)}` : null
    },
    refs: { template: 'wf_template' },
    configJson: { skip_criteria: 'json' },
    context: (r, t) => boundCollections(r.template, t)
  },
  {
    table: 'nivaro_workflow_transitions',
    idKind: 'uuid',
    natural: (r, nk) => {
      const t = nk('wf_template', r.template)
      const from = r.from_state == null || r.from_state === '' ? '*' : nk('wf_state', r.from_state)
      const to = nk('wf_state', r.to_state)
      return t && from && to && low(r.label) ? `${t}|${from}>${to}|${low(r.label)}` : null
    },
    refs: { template: 'wf_template', from_state: 'wf_state', to_state: 'wf_state' },
    configJson: {
      required_roles: 'json',
      actions: 'json',
      conditions: 'json',
      condition_rules: 'json',
      requirements: 'json',
      open_when: 'json'
    },
    context: (r, t) => boundCollections(r.template, t)
  },
  {
    table: 'nivaro_workflow_bindings',
    idKind: 'int',
    natural: (r) => (low(r.collection) ? `binding:${low(r.collection)}` : null),
    refs: { template: 'wf_template', auto_start_state: 'wf_state' },
    configJson: { start_state_roles: 'json', state_field_map: 'json', start_state_allowed: 'json' },
    context: (r) => ownCollection(r)
  },
  {
    table: 'nivaro_pipeline_owner_dimensions',
    idKind: 'int',
    natural: (r, nk) => {
      const b = nk('wf_binding', r.binding)
      return b && low(r.field) ? `${b}|${low(r.field)}` : null
    },
    refs: { binding: 'wf_binding' }
  },
  {
    table: 'nivaro_pipeline_owner_groups',
    idKind: 'uuid',
    natural: (r, nk) => {
      const t = nk('wf_template', r.template)
      const s = nk('wf_state', r.state)
      return t && s ? `${s}|${ownerFilterKey(r.filters)}` : null
    },
    refs: { template: 'wf_template', state: 'wf_state' },
    configJson: { filters: 'json' },
    context: (r, t) => boundCollections(r.template, t)
  },
  // ── forms (layouts) ──
  {
    table: 'nivaro_layout_templates',
    idKind: 'int',
    natural: (r) => (low(r.kind) && low(r.name) ? `lt:${low(r.kind)}|${low(r.name)}` : null),
    refs: { workspace: 'workspace' },
    configJson: { payload: 'json' },
    context: (r) => ownCollection(r, 'source_collection')
  },
  {
    table: 'nivaro_collection_layouts',
    idKind: 'int',
    natural: (r) =>
      low(r.collection) && low(r.name) ? `layout:${low(r.collection)}|${low(r.name)}` : null,
    refs: {
      parent_layout_id: 'layout',
      addendum_layout_id: 'layout',
      pdf_template_id: 'pdf_template',
      workflow_template_id: 'wf_template'
    },
    configJson: {
      conditions: 'json',
      record_conditions: 'json',
      default_values: 'fieldmap',
      entry_config: 'json',
      header_fields: 'json',
      addendum_lock_fields: 'json',
      quick_picker: 'json'
    },
    context: (r) => ownCollection(r)
  },
  {
    table: 'nivaro_field_groups',
    idKind: 'int',
    natural: (r, nk) => {
      const form = r.layout_id == null || r.layout_id === '' ? '*' : nk('layout', r.layout_id)
      return low(r.collection) && form && low(r.key)
        ? `fg:${low(r.collection)}|${form}|${low(r.key)}`
        : null
    },
    refs: { layout_id: 'layout', container_id: 'field_group' },
    configJson: {
      hidden_for_roles: 'json',
      locked_for_roles: 'json',
      visible_when: 'json',
      swap_config: 'json',
      summary_fields: 'json',
      skip_if_filled: 'json'
    },
    context: (r) => ownCollection(r)
  },
  {
    table: 'nivaro_layout_field_assignments',
    idKind: 'int',
    natural: (r, nk) => {
      const form = nk('layout', r.layout_id)
      return form && low(r.field) ? `${form}|${low(r.field)}` : null
    },
    refs: { layout_id: 'layout', widget_id: 'widget' },
    configJson: { overrides: 'json', input_bindings: 'json', lock_conditions: 'json' },
    context: (r, t) => formCollection(r.layout_id, t)
  },
  {
    table: 'nivaro_layout_section_links',
    idKind: 'int',
    natural: (r, nk) => {
      const form = nk('layout', r.layout_id)
      return form && low(r.group_key) ? `${form}|${low(r.group_key)}` : null
    },
    refs: { layout_id: 'layout', template_id: 'layout_template' },
    configJson: { field_map: 'json' },
    context: (r, t) => formCollection(r.layout_id, t)
  }
]

export const SPEC_BY_TABLE = new Map(SPECS.map((s) => [s.table, s]))
export const TABLE_OF: Partial<Record<RefKind, string>> = {
  role: 'nivaro_roles',
  flow: 'nivaro_flows',
  flow_op: 'nivaro_flow_operations',
  wf_template: 'nivaro_workflow_templates',
  wf_state: 'nivaro_workflow_states',
  wf_binding: 'nivaro_workflow_bindings',
  layout: 'nivaro_collection_layouts',
  field_group: 'nivaro_field_groups',
  layout_template: 'nivaro_layout_templates'
}
/** The kinds a dictionary names a referenced row of (the request body accepts these). */
export const DICT_KINDS: readonly RefKind[] = [
  'external_api',
  'user',
  'workspace',
  'role',
  'wf_template',
  'wf_state',
  'layout',
  'layout_template',
  'widget',
  'pdf_template',
  'payload_template',
  'record',
  'relfield'
]

/** The payload template this key names is in this snapshot (the promotion carries it). */
const hasPayloadKey = (tables: Tables, key: string) =>
  Object.values(tables.nivaro_payload_templates ?? {}).some(
    (r) => low(r.data.key) === key.trim().toLowerCase()
  )

/** A natural key as a person reads it: its last part (a name, a label), without the kind prefix. */
const nkSaid = (k: string) =>
  k.includes('|') ? k.slice(k.lastIndexOf('|') + 1) : k.replace(/^[a-z]+:/, '')

/** What a row is matched by, in words (ROW_UNMATCHED). A reference it needs must be in the
 *  promotion too (a step's pipeline, a field's form). */
const NK_WORDS: Record<string, string> = {
  nivaro_flow_operations: 'flow and step key',
  nivaro_workflow_states: 'pipeline and step key',
  nivaro_workflow_transitions: 'pipeline, from and to steps and label',
  nivaro_workflow_bindings: 'collection',
  nivaro_pipeline_owner_dimensions: 'pipeline binding and field',
  nivaro_pipeline_owner_groups: 'pipeline and step',
  nivaro_layout_templates: 'kind and name',
  nivaro_collection_layouts: 'collection and name',
  nivaro_field_groups: 'collection, form and key',
  nivaro_layout_field_assignments: 'form and field',
  nivaro_layout_section_links: 'form and section key'
}

/** A record's dictionary name: `<collection>:<label>` (the target looks it up per collection). */
export const recordName = (collection: string, label: string) => `${collection}:${label}`

/** Step option keys that name another row, and what they name. */
export const OPTION_REFS: Record<string, RefKind> = {
  api_id: 'external_api',
  external_api: 'external_api',
  external_api_id: 'external_api',
  flow_id: 'flow',
  run_as: 'user',
  user: 'user',
  user_id: 'user',
  users: 'user',
  owner: 'user',
  owners: 'user',
  assignee: 'user',
  assignees: 'user',
  recipient: 'user',
  recipients: 'user',
  exclude: 'user',
  approver: 'user',
  approvers: 'user',
  notify_users: 'user',
  role: 'role',
  role_id: 'role',
  roles: 'role'
}
const RAW_ID_KEY = /(^|_)(id|ids)$|^items?$|^item_id$/i
/**
 * Option keys whose plain digits are a number, never a row (a timeout, a count, an HTTP status).
 * Any OTHER key holding a uuid or bare-integer string refuses the plan (REF_UNMAPPED) unless a
 * remap rule above handled it: an id never means the same row in two separately created databases.
 */
export const SAFE_NUMBER_KEYS = new Set([
  'timeout',
  'timeout_ms',
  'timeout_seconds',
  'limit',
  'retries',
  'retry',
  'max_retries',
  'delay',
  'delay_ms',
  'wait',
  'wait_ms',
  'interval',
  'interval_ms',
  'expect_status',
  'status_code',
  'port',
  'version',
  'priority',
  'sort',
  'days',
  'hours',
  'minutes',
  'seconds',
  'count',
  'max',
  'min',
  'size',
  'page',
  'page_size',
  'year',
  'month',
  'day',
  'decimals',
  'precision',
  'width',
  'height'
])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A literal id (never a template like {{ $trigger.key }}). */
export function isLiteralId(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v)
  if (typeof v !== 'string') return false
  const t = v.trim()
  return /^\d+$/.test(t) || UUID_RE.test(t)
}

/** A string that is a list of literal ids ("a,b,c"): its parts, else null. */
export function idList(v: unknown): string[] | null {
  if (typeof v !== 'string' || !v.includes(',')) return null
  const parts = v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  return parts.length && parts.every(isLiteralId) ? parts : null
}
export const isUuid = (v: unknown) => typeof v === 'string' && UUID_RE.test(v.trim())

export interface Refusal {
  /** IN_USE: a removal of a step, move, pipeline or form that records on the target still use. */
  code: 'ROW_UNMATCHED' | 'REF_UNMAPPED' | 'IN_USE'
  table: string
  key: string
  label: string | null
  reason: string
}

/** A source / target dictionary: kind → id → name (source) or name → id (target). */
export type Dict = Partial<Record<RefKind, Record<string, string>>>
/** Target-dictionary markers: two rows share the name; the person's account cannot be used. */
export const DUPLICATE = '\u0000duplicate'
export const UNUSABLE = '\u0000unusable'
/** Records (hubx cfg): the label is not unique on the SOURCE / cannot be checked for uniqueness. */
export const SOURCE_DUPLICATE = '\u0000source-duplicate'
export const UNCHECKABLE = '\u0000uncheckable'

function labelOf(d: Record<string, unknown>): string | null {
  for (const k of ['name', 'label', 'key', 'collection']) {
    const v = d[k]
    if (typeof v === 'string' && v.trim()) return v.slice(0, 120)
  }
  return null
}

/** Ids a JSON value references, by kind (collect mode) — the source builds its dictionary. */
export function optionRefIds(v: unknown, out: Map<RefKind, Set<string>>): void {
  if (Array.isArray(v)) {
    for (const x of v) optionRefIds(x, out)
    return
  }
  if (!v || typeof v !== 'object') return
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const kind = OPTION_REFS[k.toLowerCase()]
    if (kind) {
      for (const one of Array.isArray(x) ? x : (idList(x) ?? [x]))
        if (isLiteralId(one)) {
          const s = out.get(kind) ?? new Set<string>()
          s.add(String(one).trim())
          out.set(kind, s)
        }
    } else optionRefIds(x, out)
  }
}

/** A form / pipeline JSON column through the walker (map or collect, per `ctx.ref`). */
function walkColumn(mode: 'json' | 'fieldmap', v: unknown, col: string, ctx: WalkCtx): unknown {
  return mode === 'fieldmap' ? walkFieldMap(v, ctx, '') : walkConfigJson(v, ctx, '', col)
}

/**
 * Every id the source snapshot references outside its own tables, by kind. Records are
 * `<collection>:<id>`. `relations` = the source's own (rule fields on a relation name records).
 */
export function referencedIds(
  tables: Record<string, Record<string, SnapshotRow>>,
  relations: Relations = relationsOf([])
): Map<RefKind, Set<string>> {
  const out = new Map<RefKind, Set<string>>()
  const add = (kind: RefKind, id: string) => {
    const s = out.get(kind) ?? new Set<string>()
    s.add(id)
    out.set(kind, s)
  }
  for (const spec of SPECS) {
    const rows = tables[spec.table]
    if (!rows) continue
    for (const row of Object.values(rows)) {
      for (const [col, kind] of Object.entries(spec.refs)) {
        const v = row.data[col]
        if (v == null || v === '' || (TABLE_OF[kind] && tables[TABLE_OF[kind] as string])) continue
        add(kind, String(v))
      }
      for (const col of spec.jsonRefs ?? []) {
        const v = row.data[col]
        const parsed = typeof v === 'string' ? safeParse(v) : v
        optionRefIds(parsed, out)
      }
      for (const [col, mode] of Object.entries(spec.configJson ?? {})) {
        const v = row.data[col]
        const parsed = typeof v === 'string' ? safeParse(v) : v
        if (parsed == null || typeof parsed !== 'object') continue
        walkColumn(mode, parsed, col, {
          rel: relations,
          collections: spec.context?.(row.data, tables) ?? [],
          ref: (kind: JsonKind, id: string) => {
            const t = TABLE_OF[kind as RefKind]
            const inHere =
              (t && tables[t]) || (kind === 'payload_template' && hasPayloadKey(tables, id))
            if (!inHere) add(kind as RefKind, id)
            return { ok: true, value: id }
          },
          refuse: () => {},
          noteRelation: (c, f) => add('relfield', `${c}.${f}`)
        })
      }
    }
  }
  return out
}

function safeParse(v: string): unknown {
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

function newUuid(table: string, nk: string, runKey: string): string {
  const h = createHash('sha256').update(`hub-config:${runKey}:${table}:${nk}`).digest('hex')
  // RFC 4122 shape (version 4 bits, variant 10) — a fresh id, never the source's.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((Number.parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export interface MapInput {
  source: Record<string, Record<string, SnapshotRow>>
  target: Record<string, Record<string, SnapshotRow>>
  /** Source: kind → id → name (external API name, person email, role / workspace name). */
  sourceDict: Dict
  /** Target: kind → lower-case name → id. */
  targetDict: Dict
  runKey: string
  /** The TARGET's relations: a rule on a relation field names a record (forms, pipelines). */
  relations?: Relations
}

export interface MapOutput {
  tables: Record<string, Record<string, SnapshotRow>>
  refusals: Refusal[]
  /** source id → target id, per table (the flow steps' own bookkeeping uses it). */
  ids: Record<string, Map<string, string>>
  /** target ids of rows that are new on the target, per table. */
  inserted: Record<string, Set<string>>
  /** `<kind>:<target id>` → what it is in words (the readable plan). */
  names: Record<string, string>
  /** Target ids of owner groups updated in place with other filter values (changedOwnerGroups). */
  changedGroups: string[]
}

/** Natural keys of one side, per table (dup = refusal). */
function naturalKeys(
  tables: Record<string, Record<string, SnapshotRow>>,
  side: 'source' | 'target',
  refusals: Refusal[] | null
): Record<string, { byId: Map<string, string>; byNk: Map<string, string>; dup: Set<string> }> {
  const out: Record<
    string,
    { byId: Map<string, string>; byNk: Map<string, string>; dup: Set<string> }
  > = {}
  const nk = (kind: RefKind, id: unknown): string | null => {
    const t = TABLE_OF[kind]
    if (!t || id == null) return null
    return out[t]?.byId.get(String(id)) ?? null
  }
  for (const spec of SPECS) {
    const rows = tables[spec.table]
    if (!rows) continue
    const byId = new Map<string, string>()
    const byNk = new Map<string, string>()
    const dup = new Set<string>()
    for (const [key, row] of Object.entries(rows)) {
      const k = spec.natural(row.data, nk)
      if (!k) {
        if (!refusals) continue
        refusals.push({
          code: 'ROW_UNMATCHED',
          table: spec.table,
          key,
          label: labelOf(row.data),
          reason: `The ${side} row has no ${NK_WORDS[spec.table] ?? 'name or key'} to match it by`
        })
        continue
      }
      if (byNk.has(k)) dup.add(k)
      byId.set(key, k)
      byNk.set(k, key)
    }
    for (const k of dup) {
      for (const [key, v] of byId)
        if (v === k && refusals)
          refusals.push({
            code: 'ROW_UNMATCHED',
            table: spec.table,
            key,
            label: labelOf(rows[key]?.data ?? {}),
            reason: `More than one ${side} row is called ${nkSaid(k)} — the Hub cannot tell which one is meant`
          })
      byNk.delete(k)
    }
    out[spec.table] = { byId, byNk, dup }
  }
  return out
}

const OWNER_GROUPS = 'nivaro_pipeline_owner_groups'

/** An owner group's filter FIELDS (no values), order-free. */
function filterFieldSet(filters: unknown): string {
  const list = parseJsonValue(filters)
  if (!Array.isArray(list)) return ''
  return list
    .map((f) => lowAny((f as { field?: unknown } | null)?.field))
    .sort()
    .join(',')
}

type Keys = ReturnType<typeof naturalKeys>

/**
 * Owner groups whose filter VALUES changed: a source group with no natural-key match and a target
 * group with none, in the same step with the same filter fields, and the only such pair there.
 * Matched as one group (an update: the target's group keeps its id and its people), never a
 * remove + add. Anything less certain stays unmatched (a new group, flagged).
 */
function changedOwnerGroups(input: MapInput, src: Keys, tgt: Keys): Map<string, string> {
  const out = new Map<string, string>()
  const sRows = input.source[OWNER_GROUPS] ?? {}
  const tRows = input.target[OWNER_GROUPS] ?? {}
  const sKeys = src[OWNER_GROUPS]
  const tKeys = tgt[OWNER_GROUPS]
  if (!sKeys || !tKeys) return out
  const stepOf = (keys: Keys, state: unknown) =>
    keys.nivaro_workflow_states?.byId.get(String(state ?? '')) ?? null
  const bucket = (rows: Record<string, SnapshotRow>, keys: Keys, ids: string[]) => {
    const b = new Map<string, string[]>()
    for (const id of ids) {
      const d = rows[id]?.data
      const step = d ? stepOf(keys, d.state) : null
      const fields = d ? filterFieldSet(d.filters) : ''
      if (!step || !fields) continue
      const k = `${step}\u0001${fields}`
      b.set(k, [...(b.get(k) ?? []), id])
    }
    return b
  }
  const srcNks = new Set(sKeys.byNk.keys())
  const sLeft = [...sKeys.byId].filter(([, nk]) => !tKeys.byNk.has(nk)).map(([id]) => id)
  const tLeft = [...tKeys.byId].filter(([, nk]) => !srcNks.has(nk)).map(([id]) => id)
  const sb = bucket(sRows, src, sLeft)
  const tb = bucket(tRows, tgt, tLeft)
  for (const [k, s] of sb) {
    const t = tb.get(k)
    if (s.length === 1 && t?.length === 1) out.set(s[0], t[0])
  }
  return out
}

/** The source snapshot rewritten to the target's ids. Pure. */
export function mapToTarget(input: MapInput): MapOutput {
  const refusals: Refusal[] = []
  const src = naturalKeys(input.source, 'source', refusals)
  const tgt = naturalKeys(input.target, 'target', null)
  const ids: Record<string, Map<string, string>> = {}
  const inserted: Record<string, Set<string>> = {}
  const names: Record<string, string> = {}
  const changedGroups: string[] = []
  const relations = input.relations ?? relationsOf([])
  // 1. ids: matched by natural key, else a new one.
  for (const spec of SPECS) {
    const rows = input.source[spec.table]
    if (!rows) continue
    const m = new Map<string, string>()
    const ins = new Set<string>()
    const live = input.target[spec.table] ?? {}
    let next =
      spec.idKind === 'int'
        ? Math.max(
            0,
            ...Object.keys(live)
              .map((k) => Number(k))
              .filter(Number.isFinite)
          ) + 1
        : 0
    const order = [...(src[spec.table]?.byId ?? new Map()).entries()].sort((a, b) =>
      a[1].localeCompare(b[1])
    )
    const changed =
      spec.table === OWNER_GROUPS ? changedOwnerGroups(input, src, tgt) : new Map<string, string>()
    for (const [srcId, nk] of order) {
      if (spec.table === 'nivaro_settings') {
        const one = Object.keys(live).sort((a, b) => Number(a) - Number(b))[0]
        if (one) m.set(srcId, one)
        else {
          m.set(srcId, '1')
          ins.add('1')
        }
        break
      }
      if (tgt[spec.table]?.dup.has(nk)) {
        refusals.push({
          code: 'ROW_UNMATCHED',
          table: spec.table,
          key: srcId,
          label: labelOf(rows[srcId]?.data ?? {}),
          reason: `The target has more than one row called ${nkSaid(nk)} — the Hub cannot tell which one to update`
        })
        continue
      }
      const hit = tgt[spec.table]?.byNk.get(nk) ?? changed.get(srcId)
      if (hit) {
        m.set(srcId, hit)
        if (changed.get(srcId) === hit) changedGroups.push(hit)
        continue
      }
      const id = spec.idKind === 'uuid' ? newUuid(spec.table, nk, input.runKey) : String(next++)
      if (live[id]) {
        refusals.push({
          code: 'ROW_UNMATCHED',
          table: spec.table,
          key: srcId,
          label: labelOf(rows[srcId]?.data ?? {}),
          reason: `The id the Hub would give this new row is taken on the target`
        })
        continue
      }
      m.set(srcId, id)
      ins.add(id)
    }
    ids[spec.table] = m
    inserted[spec.table] = ins
  }

  const mapRef = (
    kind: RefKind,
    v: unknown,
    where: { table: string; key: string; label: string | null; what: string }
  ): { ok: true; value: unknown } | { ok: false } => {
    if (v == null || v === '') return { ok: true, value: v }
    const word = KIND_WORD[kind] ?? kind
    const t = TABLE_OF[kind]
    if (t && input.source[t]) {
      const hit = ids[t]?.get(String(v))
      if (hit) {
        const lbl = labelOf(input.source[t]?.[String(v)]?.data ?? {})
        if (lbl) names[`${kind}:${hit}`] = lbl
        return { ok: true, value: typeof v === 'number' && /^\d+$/.test(hit) ? Number(hit) : hit }
      }
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `${where.what} points at a ${word} that is not in this promotion`
      })
      return { ok: false }
    }
    if (kind === 'payload_template' && hasPayloadKey(input.source, String(v)))
      return { ok: true, value: v }
    const raw = input.sourceDict[kind]?.[String(v)]
    // A record's name may carry a source marker (label not unique there); never shown.
    const name = raw?.split('\u0000')[0]
    // Records are answered per SOURCE record (two of one label never collapse); the rest by name.
    const id =
      kind === 'record'
        ? name
          ? input.targetDict.record?.[String(v)]
          : undefined
        : name
          ? input.targetDict[kind]?.[name.toLowerCase()]
          : undefined
    // A record's dictionary name is `<collection>:<label>`; say the label.
    const said =
      kind === 'record' && name
        ? `${name.slice(name.indexOf(':') + 1)}” in “${name.slice(0, name.indexOf(':'))}`
        : name
    if (id === SOURCE_DUPLICATE) {
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `${where.what} points at “${said}”, and the source has more than one record called that — the Hub cannot tell which one is meant`
      })
      return { ok: false }
    }
    if (id === UNCHECKABLE) {
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `${where.what} points at “${said}”, and the Hub cannot check that only one record is called that (no single label field, too many records) — set it on the target`
      })
      return { ok: false }
    }
    if (id === DUPLICATE) {
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `${where.what} points at “${said}”, and the target has more than one ${word} of that name`
      })
      return { ok: false }
    }
    if (id === UNUSABLE) {
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `${where.what} points at “${said}”, whose account on the target is suspended, redacted or a machine account`
      })
      return { ok: false }
    }
    if (id != null) {
      if (name)
        names[`${kind}:${id}`] =
          kind === 'record' ? name.slice(name.indexOf(':') + 1) : name.replace(/\|/g, ' › ')
      return { ok: true, value: typeof v === 'number' ? Number(id) : id }
    }
    refusals.push({
      code: 'REF_UNMAPPED',
      ...where,
      reason: name
        ? `${where.what} points at ${kind === 'user' ? 'the person' : `the ${word}`} “${said}”, which the target does not have`
        : `${where.what} points at a ${word} the source could not name`
    })
    return { ok: false }
  }

  const mapOptions = (
    v: unknown,
    where: { table: string; key: string; label: string | null },
    path: string
  ): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => mapOptions(x, where, `${path}[${i}]`))
    if (!v || typeof v !== 'object') return v
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k
      const kind = OPTION_REFS[k.toLowerCase()]
      if (kind) {
        const one = (y: unknown) =>
          isLiteralId(y)
            ? mapRef(kind, y, { ...where, what: `Step option ${p}` })
            : { ok: true, value: y }
        const list = idList(x)
        if (list) {
          out[k] = list
            .map((y) => {
              const r = one(y)
              return r.ok ? String((r as { value: unknown }).value) : y
            })
            .join(',')
        } else if (Array.isArray(x)) {
          out[k] = x.map((y) => {
            const r = one(y)
            return r.ok ? (r as { value: unknown }).value : y
          })
        } else {
          const r = one(x)
          out[k] = r.ok ? (r as { value: unknown }).value : x
        }
        continue
      }
      const literalString = (y: unknown) => typeof y === 'string' && (isLiteralId(y) || !!idList(y))
      const unsafe =
        (RAW_ID_KEY.test(k) && (isLiteralId(x) || (Array.isArray(x) && x.some(isLiteralId)))) ||
        (!SAFE_NUMBER_KEYS.has(k.toLowerCase()) &&
          (literalString(x) || (Array.isArray(x) && x.some(literalString)))) ||
        isUuid(x)
      if (unsafe) {
        refusals.push({
          code: 'REF_UNMAPPED',
          ...where,
          reason: `Step option ${p} holds a literal id the Hub cannot map to the target (use a template, or set it on the target)`
        })
        out[k] = x
        continue
      }
      out[k] = mapOptions(x, where, p)
    }
    return out
  }

  /** Permission JSON: a role id is rewritten to the target's role; any other uuid or id refuses. */
  /**
   * Permission JSON: a role id is rewritten to the target's role. ANY other uuid or literal
   * integer leaf refuses (REF_UNMAPPED) — whatever key holds it, operators included
   * (`{ owner: { _eq: 42 } }`, `_in` lists, nested `_and` / `_or`) — unless the nearest field
   * above it is a known number (SAFE_NUMBER_KEYS). `field` = that nearest non-operator key.
   */
  const mapPolicy = (
    v: unknown,
    where: { table: string; key: string; label: string | null },
    path: string,
    field: string | null
  ): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => mapPolicy(x, where, `${path}[${i}]`, field))
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>))
        out[k] = mapPolicy(x, where, path ? `${path}.${k}` : k, k.startsWith('_') ? field : k)
      return out
    }
    const on = field ? ` (field ${field})` : ''
    if (isUuid(v)) {
      const role = ids.nivaro_roles?.get(String(v).trim())
      if (role) return role
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `Permission rule ${path}${on} holds an id (${String(v).slice(0, 8)}…) the Hub cannot map to the target — use $CURRENT_USER / $CURRENT_ROLE, or set it on the target`
      })
      return v
    }
    const integer =
      (typeof v === 'number' && Number.isInteger(v)) ||
      (typeof v === 'string' && /^\s*\d+\s*$/.test(v))
    if (integer && !(field && SAFE_NUMBER_KEYS.has(field.toLowerCase())))
      refusals.push({
        code: 'REF_UNMAPPED',
        ...where,
        reason: `Permission rule ${path}${on} holds a literal id (${String(v).slice(0, 20)}) the Hub cannot map to the target — use $CURRENT_USER / $CURRENT_ROLE, or set the rule on the target`
      })
    return v
  }

  // 2. rows rewritten: their own id, every reference, step option ids.
  const tables: Record<string, Record<string, SnapshotRow>> = {}
  for (const spec of SPECS) {
    const rows = input.source[spec.table]
    if (!rows) continue
    const out: Record<string, SnapshotRow> = {}
    for (const [srcId, row] of Object.entries(rows)) {
      const id = ids[spec.table]?.get(srcId)
      if (!id) continue
      const where = { table: spec.table, key: srcId, label: labelOf(row.data) }
      const data: Record<string, unknown> = {
        ...row.data,
        id: spec.idKind === 'int' ? Number(id) : id
      }
      for (const [col, kind] of Object.entries(spec.refs)) {
        if (!(col in data)) continue
        const r = mapRef(kind, data[col], { ...where, what: col })
        if (r.ok) data[col] = (r as { value: unknown }).value
      }
      for (const col of spec.policyJson ?? []) {
        const v = data[col]
        if (typeof v !== 'string' || !v.trim()) continue
        const parsed = safeParse(v)
        if (parsed && typeof parsed === 'object')
          data[col] = JSON.stringify(mapPolicy(parsed, where, col, null))
      }
      for (const col of spec.jsonRefs ?? []) {
        const v = data[col]
        if (typeof v !== 'string' || !v.trim()) continue
        const parsed = safeParse(v)
        if (parsed && typeof parsed === 'object')
          data[col] = JSON.stringify(mapOptions(parsed, where, ''))
      }
      for (const [col, mode] of Object.entries(spec.configJson ?? {})) {
        const v = data[col]
        if (v == null || v === '') continue
        const parsed = typeof v === 'string' ? safeParse(v) : v
        if (parsed == null || typeof parsed !== 'object') continue
        const mapped = walkColumn(mode, parsed, col, {
          rel: relations,
          // Rule fields are read in the SOURCE row's context (its form, its pipeline's bindings).
          collections: spec.context?.(row.data, input.source) ?? [],
          ref: (kind, refId, path) => {
            const r = mapRef(kind as RefKind, refId, {
              ...where,
              what: path ? `${col} › ${path}` : col
            })
            return r.ok ? { ok: true, value: String((r as { value: unknown }).value) } : r
          },
          sourceRelation: (c, f) => !!input.sourceDict.relfield?.[`${c}.${f}`],
          refuse: (path, reason) =>
            refusals.push({
              code: 'REF_UNMAPPED',
              ...where,
              reason: `${path ? `${col} › ${path}` : col} ${reason}`
            })
        })
        // Unchanged by the map: the value exactly as the source wrote it (no reformatting noise).
        if (JSON.stringify(mapped) !== JSON.stringify(parsed))
          data[col] = typeof v === 'string' ? JSON.stringify(mapped) : mapped
      }
      out[id] = { hash: hashRow(data), data }
    }
    tables[spec.table] = out
  }
  return { tables, refusals, ids, inserted, names, changedGroups }
}
