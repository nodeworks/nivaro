import { hashRow, type SnapshotRow } from '../config-inventory.js'
import { SETTINGS_PROMOTED } from '../config-promote-groups.js'
import { isOutboundValue, stripFormJson } from './config-promote-form-secrets.js'
import { exportStepOptions, exportTriggerOptions } from './config-promote-secrets.js'

/**
 * Hub config promotion — the export filter: what each promotable column becomes when it leaves
 * the source (and again when it arrives: the target applies the same filter before it diffs).
 * Every column of every promotable table is listed with its rule; a column not listed is dropped
 * (fail closed), and the guard test fails on a real column that has no rule, so a migration that
 * adds a column to a promotable table needs a decision here.
 *
 *   carry     the value travels as is (plain config, no ids, no secrets)
 *   ref       an id the map rewrites to the target's id of the same thing (config-promote-map)
 *   audit     who / when (created_by, updated_at …): never carried; the target keeps its own
 *   deploy    another environment's deploy record: never carried
 *   history   a version number / hash of history that stays per environment
 *   steps     flow step options: the outbound part and every nested secret stripped
 *   trigger   flow trigger options: the webhook inbound-auth group and every nested secret stripped
 *   template  a payload body / lookup template: placeholders name body secrets, values never in it
 *   policy    permission JSON (filters by field name): carried as written
 *   settings  only SETTINGS_PROMOTED columns (no secrets, no ids)
 *   rules     form / pipeline JSON: every outbound key (URLs, endpoints, hosts, headers, auth,
 *             webhook), secret key and embedded secret taken off at every depth, exactly like
 *             flow step options (the paths are reported as `stripped`, `<column>.<path>`; the
 *             target puts its own values back — config-promote-keeps applyConfigJsonKeeps);
 *             what is left is carried with every id mapped by the reference walker
 *             (config-promote-json); an id it cannot map refuses the plan
 *   form_conditions  a form's `conditions`: as `rules`, minus this environment's own parts
 *             (FORM_OWN_CONDITIONS: pinned test records, a running A/B test, an edit freeze),
 *             which the target keeps (config-promote-keeps applyFormKeeps)
 */

export type ColumnRule =
  | 'carry'
  | 'ref'
  | 'audit'
  | 'deploy'
  | 'history'
  | 'steps'
  | 'trigger'
  | 'template'
  | 'policy'
  | 'rules'
  | 'form_conditions'

/** Keys of a form's `conditions` that belong to one environment (never promoted). */
export const FORM_OWN_CONDITIONS = ['testing', 'ab', 'freeze'] as const

function parseObject(v: unknown): Record<string, unknown> | null {
  let x = v
  if (typeof x === 'string') {
    try {
      x = JSON.parse(x)
    } catch {
      return null
    }
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null
}

/** A form's conditions without this environment's own parts (null when nothing else is left). */
export function exportFormConditions(v: unknown): unknown {
  const o = parseObject(v)
  if (!o) return v
  if (!FORM_OWN_CONDITIONS.some((k) => k in o)) return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(o))
    if (!(FORM_OWN_CONDITIONS as readonly string[]).includes(k)) out[k] = x
  return Object.keys(out).length ? JSON.stringify(out) : null
}

export const COLUMN_RULES: Record<string, Record<string, ColumnRule>> = {
  nivaro_flows: {
    id: 'ref',
    name: 'carry',
    description: 'carry',
    status: 'carry',
    trigger: 'carry',
    trigger_options: 'trigger',
    accountability: 'carry',
    shadow_mode: 'carry',
    created_at: 'audit',
    updated_at: 'audit'
  },
  nivaro_flow_operations: {
    id: 'ref',
    flow: 'ref',
    name: 'carry',
    key: 'carry',
    type: 'carry',
    position_x: 'carry',
    position_y: 'carry',
    options: 'steps',
    resolve: 'ref',
    reject: 'ref',
    created_at: 'audit'
  },
  nivaro_payload_templates: {
    id: 'ref',
    key: 'carry',
    label: 'carry',
    description: 'carry',
    collection: 'carry',
    endpoint_path: 'carry',
    external_api: 'ref',
    locked_keys: 'carry',
    lookups: 'template',
    published_body: 'template',
    published_mode: 'carry',
    published_version: 'history',
    published_at: 'audit',
    published_by: 'audit',
    default_hash: 'history',
    owner: 'audit',
    created_at: 'audit',
    updated_at: 'audit'
  },
  nivaro_managed_procedures: {
    id: 'ref',
    name: 'carry',
    body: 'carry',
    description: 'carry',
    dropped_at: 'carry',
    body_hash: 'history',
    version: 'history',
    deployed_hash: 'deploy',
    deployed_at: 'deploy',
    deployed_by: 'deploy',
    owner: 'audit',
    updated_at: 'audit',
    updated_by: 'audit'
  },
  nivaro_roles: {
    id: 'ref',
    name: 'carry',
    description: 'carry',
    admin_access: 'carry',
    app_access: 'carry',
    ui_permissions: 'policy',
    workspace: 'ref',
    created_at: 'audit',
    updated_at: 'audit'
  },
  nivaro_policies: {
    id: 'ref',
    role: 'ref',
    collection: 'carry',
    action: 'carry',
    fields: 'policy',
    permissions: 'policy',
    presets: 'policy',
    row_filter: 'policy',
    validation: 'policy',
    created_at: 'audit'
  },
  // ── pipelines (hubx cfg): owner-group people / teams, instances and history never travel ──
  nivaro_workflow_templates: {
    id: 'ref',
    name: 'carry',
    description: 'carry',
    color: 'carry',
    icon: 'carry',
    created_at: 'audit',
    updated_at: 'audit'
  },
  nivaro_workflow_states: {
    id: 'ref',
    template: 'ref',
    key: 'carry',
    label: 'carry',
    color: 'carry',
    description: 'carry',
    external_label: 'carry',
    is_initial: 'carry',
    is_terminal: 'carry',
    lock_record: 'carry',
    owners_not_required: 'carry',
    skip_criteria: 'rules',
    skip_if_no_owners: 'carry',
    sort: 'carry',
    stage_visibility: 'carry'
  },
  nivaro_workflow_transitions: {
    id: 'ref',
    template: 'ref',
    from_state: 'ref',
    to_state: 'ref',
    label: 'carry',
    color: 'carry',
    required_roles: 'rules',
    actions: 'rules',
    sort: 'carry',
    conditions: 'rules',
    auto_trigger: 'carry',
    group_label: 'carry',
    condition_rules: 'rules',
    requirements: 'rules',
    comment_mode: 'carry',
    to_previous: 'carry',
    in_row_menu: 'carry',
    notify_text: 'carry',
    require_owner: 'carry',
    allow_creator: 'carry',
    open_when: 'rules'
  },
  nivaro_workflow_bindings: {
    id: 'ref',
    template: 'ref',
    collection: 'carry',
    state_field: 'carry',
    state_field_map: 'rules',
    auto_start: 'carry',
    auto_start_state: 'ref',
    owner_fallback_field: 'carry',
    start_state_roles: 'rules',
    start_state_allowed: 'rules'
  },
  nivaro_pipeline_owner_dimensions: {
    id: 'ref',
    binding: 'ref',
    field: 'carry',
    label: 'carry',
    sort: 'carry',
    is_row_axis: 'carry',
    required: 'carry',
    cascade: 'carry'
  },
  nivaro_pipeline_owner_groups: {
    id: 'ref',
    template: 'ref',
    state: 'ref',
    name: 'carry',
    filters: 'rules',
    sort: 'carry',
    is_default: 'carry',
    priority: 'carry',
    max_wip: 'carry'
  },
  // ── forms (hubx cfg): versions, schedules and usage stay per environment ──
  nivaro_layout_templates: {
    id: 'ref',
    kind: 'carry',
    name: 'carry',
    description: 'carry',
    source_collection: 'carry',
    payload: 'rules',
    workspace: 'ref',
    created_by: 'audit',
    created_at: 'audit',
    updated_at: 'audit'
  },
  nivaro_collection_layouts: {
    id: 'ref',
    collection: 'carry',
    name: 'carry',
    slug: 'carry',
    layout_type: 'carry',
    is_active: 'carry',
    sort: 'carry',
    conditions: 'form_conditions',
    record_conditions: 'rules',
    default_values: 'rules',
    entry_config: 'rules',
    header_fields: 'rules',
    addendum_lock_fields: 'rules',
    quick_picker: 'rules',
    parent_layout_id: 'ref',
    addendum_layout_id: 'ref',
    pdf_template_id: 'ref',
    workflow_template_id: 'ref',
    accordion_mode: 'carry',
    addendum_default_view: 'carry',
    ai_enabled: 'carry',
    allow_clone: 'carry',
    allow_disable_pickers: 'carry',
    allow_schedule: 'carry',
    change_note: 'carry',
    changes_tray: 'carry',
    create_hidden: 'carry',
    create_label: 'carry',
    disable_clone: 'carry',
    disable_comments: 'carry',
    disable_delete: 'carry',
    disable_revisions: 'carry',
    disable_tasks: 'carry',
    display_mode: 'carry',
    dossier_enabled: 'carry',
    dossier_label: 'carry',
    email_summary_group: 'carry',
    hide_empty: 'carry',
    hide_integrity_banner: 'carry',
    hide_sla_banner: 'carry',
    pdf_button_label: 'carry',
    pdf_cover_enabled: 'carry',
    pdf_cover_subtitle: 'carry',
    pdf_cover_title_field: 'carry',
    pdf_orientation: 'carry',
    pdf_page_size: 'carry',
    pdf_show_logo: 'carry',
    pdf_theme: 'carry',
    row_order_field: 'carry',
    sheet_width: 'carry',
    single_active_addendum: 'carry',
    summary_enabled: 'carry',
    summary_hide_empty: 'carry',
    summary_show_all: 'carry',
    tab_mode: 'carry',
    validate_before_next: 'carry',
    created_at: 'audit'
  },
  nivaro_field_groups: {
    id: 'ref',
    collection: 'carry',
    layout_id: 'ref',
    container_id: 'ref',
    key: 'carry',
    label: 'carry',
    type: 'carry',
    icon: 'carry',
    sort: 'carry',
    is_collapsed: 'carry',
    tab_mode: 'carry',
    hide_when_empty: 'carry',
    visibility_mode: 'carry',
    summary_fields: 'rules',
    summary_hide_empty: 'carry',
    swap_config: 'rules',
    skip_if_filled: 'rules',
    content: 'carry',
    content_tone: 'carry',
    visible_when: 'rules',
    hidden_for_roles: 'rules',
    locked_for_roles: 'rules',
    read_width: 'carry',
    form_width: 'carry',
    editor_note: 'carry',
    i18n: 'carry'
  },
  nivaro_layout_field_assignments: {
    id: 'ref',
    layout_id: 'ref',
    field: 'carry',
    group_key: 'carry',
    sort: 'carry',
    label_override: 'carry',
    is_visible: 'carry',
    default_expanded: 'carry',
    col_span: 'carry',
    overrides: 'rules',
    input_bindings: 'rules',
    lock_conditions: 'rules',
    widget_id: 'ref',
    show_row_revisions: 'carry',
    show_approval_chain: 'carry',
    allow_revision_restore: 'carry',
    hide_actions_when_collapsed: 'carry'
  },
  nivaro_layout_section_links: {
    id: 'ref',
    layout_id: 'ref',
    template_id: 'ref',
    group_key: 'carry',
    field_map: 'rules',
    created_by: 'audit',
    created_at: 'audit',
    confirmed_at: 'audit',
    synced_at: 'audit'
  }
}

/** Form and pipeline tables (hubx cfg): their text is checked for addresses and credentials. */
const FORM_TABLES: ReadonlySet<string> = new Set([
  'nivaro_workflow_templates',
  'nivaro_workflow_states',
  'nivaro_workflow_transitions',
  'nivaro_workflow_bindings',
  'nivaro_pipeline_owner_dimensions',
  'nivaro_pipeline_owner_groups',
  'nivaro_layout_templates',
  'nivaro_collection_layouts',
  'nivaro_field_groups',
  'nivaro_layout_field_assignments',
  'nivaro_layout_section_links'
])

const CARRIED: ReadonlySet<ColumnRule> = new Set([
  'carry',
  'ref',
  'steps',
  'trigger',
  'template',
  'policy',
  'rules',
  'form_conditions'
])

/** Exported for the guard test: the rule of a column (settings: SETTINGS_PROMOTED + id). */
export function ruleOf(table: string, column: string): ColumnRule | null {
  if (table === 'nivaro_settings')
    return column === 'id' ? 'ref' : SETTINGS_PROMOTED.includes(column) ? 'carry' : null
  return COLUMN_RULES[table]?.[column] ?? null
}

export interface ExportResult {
  rows: Record<string, SnapshotRow>
  /** Per row key: the step option keys taken off (a step that needs this environment's values). */
  stripped: Record<string, string[]>
}

/** One table's rows through the export filter. Pure. */
export function exportTable(table: string, rows: Record<string, SnapshotRow>): ExportResult {
  const out: Record<string, SnapshotRow> = {}
  const stripped: Record<string, string[]> = {}
  for (const [key, row] of Object.entries(rows)) {
    const data: Record<string, unknown> = {}
    for (const [c, v] of Object.entries(row.data)) {
      const rule = ruleOf(table, c)
      if (!rule || !CARRIED.has(rule)) continue
      if (rule === 'steps') {
        const e = exportStepOptions(v)
        data[c] = e.options
        if (e.stripped.length) stripped[key] = e.stripped
      } else if (rule === 'trigger') data[c] = exportTriggerOptions(v)
      else if (rule === 'rules' || rule === 'form_conditions') {
        const found: string[] = []
        data[c] = stripFormJson(rule === 'form_conditions' ? exportFormConditions(v) : v, found)
        if (found.length)
          stripped[key] = [...(stripped[key] ?? []), ...found.map((f) => `${c}.${f}`)]
      } else if (rule === 'carry' && FORM_TABLES.has(table) && isOutboundValue(v)) {
        // Plain text of a form / pipeline row (rich text, notes, labels) carrying an address or a
        // credential: taken off whole; the target keeps its own.
        data[c] = null
        stripped[key] = [...(stripped[key] ?? []), c]
      } else data[c] = v
    }
    out[key] = { hash: hashRow(data), data }
  }
  return { rows: out, stripped }
}
