import type { SnapshotRow } from '../config-inventory.js'
import { jsonPathDiff } from './config-promote-json.js'
import { type RefKind, SPEC_BY_TABLE, TABLE_OF } from './config-promote-map.js'

/**
 * Hub config promotion — the readable plan for forms and pipelines (hubx cfg). Pure.
 *
 *  - a row is titled in words: "Purchase › Draft → Review (Submit)", "projects › Main form ›
 *    budget", "Purchase › Review › region = FRE";
 *  - a reference column shows the thing's name, not its id;
 *  - a JSON column's change is listed path by path ("visible_when › [0].value"), ≤ 12 per column.
 *
 * Display only: the engine's plan hash covers the full values and never sees these words.
 */

type Tables = Record<string, Record<string, SnapshotRow>>

export interface ShowContext {
  /** The rows the promotion writes (keyed by the target's ids). */
  incoming: Tables
  /** The target's rows now. */
  live: Tables
  /** `<kind>:<target id>` → name, from the reference map. */
  names: Record<string, string>
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : v == null ? null : String(v)

function parse(v: unknown): unknown {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

/** A referenced row in words, from the map's names or either side's rows. */
export function nameOf(ctx: ShowContext, kind: RefKind, id: unknown): string | null {
  if (id == null || id === '') return null
  const k = String(id)
  // A row of this promotion or the target: titled in full ("pipeline › step").
  const t = TABLE_OF[kind]
  const data = t ? (ctx.incoming[t]?.[k]?.data ?? ctx.live[t]?.[k]?.data) : undefined
  const titled = data ? rowTitle(t as string, data, ctx) : null
  return titled ?? ctx.names[`${kind}:${k}`] ?? null
}

export function filterWords(filters: unknown): string {
  const list = parse(filters)
  if (!Array.isArray(list) || !list.length) return 'everyone else'
  return list
    .filter((f) => f && typeof f === 'object')
    .map((f) => {
      const o = f as Record<string, unknown>
      const op = typeof o.op === 'string' && o.op !== 'eq' ? ` ${o.op} ` : ' = '
      const v = Array.isArray(o.value) ? o.value.join(', ') : String(o.value ?? '')
      return `${String(o.field ?? '?')}${op}${v}`
    })
    .join(', ')
    .slice(0, 160)
}

/** A row of a form / pipeline table in words (null for other tables: the engine's label stays). */
export function rowTitle(
  table: string,
  d: Record<string, unknown>,
  ctx: ShowContext,
  depth = 0
): string | null {
  if (depth > 3) return str(d.name ?? d.label ?? d.key)
  const ref = (kind: RefKind, id: unknown) => {
    const t = TABLE_OF[kind]
    if (!t || id == null || id === '') return null
    const named = ctx.names[`${kind}:${String(id)}`]
    if (named) return named
    const data = ctx.incoming[t]?.[String(id)]?.data ?? ctx.live[t]?.[String(id)]?.data
    return data ? rowTitle(t, data, ctx, depth + 1) : null
  }
  switch (table) {
    case 'nivaro_workflow_templates':
      return str(d.name)
    case 'nivaro_workflow_states':
      return `${ref('wf_template', d.template) ?? 'pipeline'} › ${str(d.label) ?? str(d.key) ?? '?'}`
    case 'nivaro_workflow_transitions': {
      const step = (id: unknown) => {
        const data =
          ctx.incoming.nivaro_workflow_states?.[String(id)]?.data ??
          ctx.live.nivaro_workflow_states?.[String(id)]?.data
        const named = ctx.names[`wf_state:${String(id)}`]
        return str(data?.label) ?? str(data?.key) ?? named?.split(' › ').pop() ?? '?'
      }
      const from = d.from_state == null || d.from_state === '' ? 'any step' : step(d.from_state)
      return `${ref('wf_template', d.template) ?? 'pipeline'}: ${from} → ${step(d.to_state)} (${str(d.label) ?? 'move'})`
    }
    case 'nivaro_workflow_bindings':
      return `${str(d.collection) ?? '?'} → ${ref('wf_template', d.template) ?? 'pipeline'}`
    case 'nivaro_pipeline_owner_dimensions':
      return `${ref('wf_binding', d.binding) ?? 'binding'} › ${str(d.label) ?? str(d.field) ?? '?'}`
    case 'nivaro_pipeline_owner_groups':
      return `${ref('wf_state', d.state) ?? 'step'} › ${str(d.name) ?? filterWords(d.filters)}`
    case 'nivaro_layout_templates':
      return `${str(d.kind) === 'section' ? 'Section template' : 'Form template'} ${str(d.name) ?? '?'}`
    case 'nivaro_collection_layouts':
      return `${str(d.collection) ?? '?'} › ${str(d.name) ?? '?'}`
    case 'nivaro_field_groups': {
      const form =
        d.layout_id == null || d.layout_id === '' ? 'every form' : ref('layout', d.layout_id)
      return `${form ?? str(d.collection) ?? '?'} › ${str(d.label) ?? str(d.key) ?? '?'}`
    }
    case 'nivaro_layout_field_assignments':
      return `${ref('layout', d.layout_id) ?? 'form'} › ${str(d.field) ?? '?'}`
    case 'nivaro_layout_section_links':
      return `${ref('layout', d.layout_id) ?? 'form'} › section ${str(d.group_key) ?? '?'} ← ${ref('layout_template', d.template_id) ?? 'template'}`
    default:
      return null
  }
}

/** Form / pipeline tables (the ones this module titles). */
export const READABLE_TABLES = new Set([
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

export interface ShownField {
  field: string
  now: unknown
  was: unknown
}

const CAP = 300
const capped = (v: unknown): unknown => {
  if (v === null || v === undefined) return null
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.length > CAP ? `${s.slice(0, CAP)}…` : s
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * One changed field of a form / pipeline row as the plan shows it. `nowV` / `wasV` are the full
 * values (target now / after the write). A reference column shows names; a JSON column becomes
 * one entry per changed path (leaf uuids named when the map named them).
 */
export function showField(
  table: string,
  field: string,
  nowV: unknown,
  wasV: unknown,
  ctx: ShowContext,
  op: 'insert' | 'update' | 'delete' = 'update'
): ShownField[] {
  const spec = SPEC_BY_TABLE.get(table)
  const kind = spec?.refs[field]
  if (kind) {
    const word = (v: unknown) =>
      v == null || v === '' ? null : (nameOf(ctx, kind, v) ?? `#${String(v)}`)
    return [{ field, now: word(nowV), was: word(wasV) }]
  }
  const byUuid = (v: unknown): unknown => {
    if (typeof v !== 'string' || !UUID_RE.test(v)) return v
    for (const [k, n] of Object.entries(ctx.names)) if (k.endsWith(`:${v}`)) return `${n}`
    return v
  }
  const isJsonCol = !!spec?.configJson?.[field] || field === 'conditions'
  if (isJsonCol && op === 'update') {
    const d = jsonPathDiff(nowV, wasV)
    if (d?.changes.length) {
      const out = d.changes.map((c) => ({
        field: `${field} › ${c.path}`,
        now: capped(byUuid(c.now)),
        was: capped(byUuid(c.after))
      }))
      if (d.more)
        out.push({
          field: `${field} › …`,
          now: null,
          was: `${d.more} more change${d.more === 1 ? '' : 's'}`
        })
      return out
    }
  }
  return [{ field, now: capped(nowV), was: capped(wasV) }]
}
