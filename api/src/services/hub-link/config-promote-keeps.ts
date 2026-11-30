import { type ConfigSnapshot, hashRow, type SnapshotRow } from '../config-inventory.js'
import type { EnvKeepEntry } from '../env-refresh/registry.js'
import { COLUMN_RULES, FORM_OWN_CONDITIONS } from './config-promote-export.js'
import {
  atPath,
  exportStepOptions,
  mergeOwn,
  mergeOwnConfig,
  newInboundAuth,
  parseJsonObject,
  stepTop,
  triggerTop
} from './config-promote-secrets.js'

/**
 * Hub config promotion — what the TARGET keeps, pure. Rows arrive already matched by natural key
 * and keyed by the target's ids (config-promote-map), so "the same row" here is truly the same
 * thing on both sides.
 *
 *  - keep registry (core + extensions): `table` / `rows` / `delegate` entries refuse the table;
 *    `columns` entries take those columns off every incoming row. A row new here: switch columns
 *    arrive off; any other kept column holds the row back (named on the plan).
 *  - flow steps: a matched step gets the target's own outbound options and nested secrets back
 *    (mergeOwn); a new step has none. A step that needs this environment's values (the source
 *    stripped an outbound part the target does not have) switches its flow OFF and is named in
 *    `needs_setup` — new flows and existing active ones alike.
 *  - flow triggers: the webhook inbound-auth group is the target's own; a webhook flow new here
 *    (or a flow that becomes a webhook here) gets bearer auth with a fresh secret and arrives off.
 */

const FLOW_OPS = 'nivaro_flow_operations'
const FLOWS = 'nivaro_flows'
const FLOW_OPS_KEEP = 'core:flow-op-endpoints'

/** A switch column and the value a row new to this environment gets (off). */
export function switchOff(table: string, column: string): { value: unknown } | null {
  if (/^(enabled|is_active|active)$/.test(column)) return { value: false }
  if (column === 'status' && table === FLOWS) return { value: 'inactive' }
  return null
}

const rehash = (data: Record<string, unknown>): SnapshotRow => ({ hash: hashRow(data), data })

/** Every column the keep registry marks secret, per table. */
export function secretColumnsByTable(keeps: readonly EnvKeepEntry[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const k of keeps) {
    if (!k.secret_columns?.length) continue
    const set = out.get(k.table) ?? new Set<string>()
    for (const c of k.secret_columns) set.add(c)
    out.set(k.table, set)
  }
  return out
}

/**
 * Keep-registry columns that are a PART of a column ("pseudo-columns"), with how each is taken
 * off a row: `nivaro_flow_operations.outbound` = the outbound options inside a step's options;
 * `.fields` names them (no value). A rule naming neither a real column nor one of these fails the
 * guard test, and stripKeepSecrets throws on the source.
 */
export const KEEP_PSEUDO_COLUMNS: Record<
  string,
  Record<string, (data: Record<string, unknown>) => Record<string, unknown>>
> = {
  [FLOW_OPS]: {
    outbound: (d) => ('options' in d ? { ...d, options: exportStepOptions(d.options).options } : d),
    fields: (d) => d
  }
}

/**
 * The snapshot without any column (or pseudo-column) the keep registry calls a secret. `strict`
 * (the source, reading its own rows: every column is there unless the snapshot redaction dropped
 * it — `redacted`) throws on a secret name it cannot apply; the target is lenient (an older
 * source may not have a newer column).
 */
export function stripKeepSecrets(
  snap: ConfigSnapshot,
  keeps: readonly EnvKeepEntry[],
  opts: { strict?: boolean; redacted?: (table: string, column: string) => boolean } = {}
): ConfigSnapshot {
  const secrets = secretColumnsByTable(keeps)
  const tables: ConfigSnapshot['tables'] = {}
  for (const [table, rows] of Object.entries(snap.tables)) {
    const drop = secrets.get(table)
    if (!drop?.size) {
      tables[table] = rows
      continue
    }
    const pseudo = KEEP_PSEUDO_COLUMNS[table] ?? {}
    const list = Object.values(rows)
    if (opts.strict && list.length)
      for (const c of drop) {
        if (pseudo[c] || opts.redacted?.(table, c)) continue
        if (!list.some((r) => c in r.data))
          throw new Error(
            `The keep rule for ${table} names ${c}, which is neither a column of its rows nor a part this promotion knows how to strip`
          )
      }
    const out: Record<string, SnapshotRow> = {}
    for (const [key, row] of Object.entries(rows)) {
      let data: Record<string, unknown> = {}
      for (const [c, v] of Object.entries(row.data)) if (!drop.has(c) || pseudo[c]) data[c] = v
      for (const c of drop) if (pseudo[c]) data = pseudo[c](data)
      out[key] = rehash(data)
    }
    tables[table] = out
  }
  return { ...snap, tables }
}

export interface KeptNote {
  table: string
  label: string
  columns: string[]
}
export interface HeldRow {
  table: string
  key: string
  label: string | null
  reason: string
}
export interface SetupNote {
  flow: string | null
  step: string | null
  reason: string
}
export interface Prepared {
  tables: ConfigSnapshot['tables']
  refused: Array<{ table: string; reason: string }>
  kept: KeptNote[]
  held: HeldRow[]
  switched_off: Array<{ table: string; key: string; label: string | null }>
  needs_setup: SetupNote[]
}

function rowLabel(data: Record<string, unknown> | undefined): string | null {
  for (const k of ['name', 'label', 'title', 'key', 'collection']) {
    const v = data?.[k]
    if (typeof v === 'string' && v.trim()) return v.slice(0, 120)
  }
  return null
}

/** The keep registry over rows keyed by the target's ids. `live` = the target's rows. Pure. */
export function applyTargetKeeps(
  tablesIn: ConfigSnapshot['tables'],
  keeps: readonly EnvKeepEntry[],
  live: ConfigSnapshot['tables']
): Prepared {
  const refused: Prepared['refused'] = []
  const kept: KeptNote[] = []
  const held: HeldRow[] = []
  const switched: Prepared['switched_off'] = []
  const whole = new Map<string, EnvKeepEntry>()
  const columnKeeps = new Map<string, EnvKeepEntry[]>()
  for (const k of keeps) {
    if (k.kind === 'table' || k.kind === 'rows' || k.kind === 'delegate') {
      for (const t of [k.table, ...(k.kind === 'delegate' ? (k.tables ?? []) : [])])
        if (!whole.has(t)) whole.set(t, k)
    } else if (k.kind === 'columns')
      columnKeeps.set(k.table, [...(columnKeeps.get(k.table) ?? []), k])
  }
  const tables: ConfigSnapshot['tables'] = {}
  for (const [table, rows] of Object.entries(tablesIn)) {
    const w = whole.get(table)
    if (w) {
      refused.push({ table, reason: `This environment keeps its own: ${w.label}` })
      continue
    }
    const entries = columnKeeps.get(table) ?? []
    const keptCols = new Set<string>()
    for (const e of entries) {
      if (e.id === FLOW_OPS_KEEP) continue
      for (const c of e.columns ?? []) keptCols.add(c)
    }
    if (keptCols.size || entries.some((e) => e.id === FLOW_OPS_KEEP))
      kept.push({
        table,
        label: entries.map((e) => e.label).join('; '),
        columns: [
          ...keptCols,
          ...(entries.some((e) => e.id === FLOW_OPS_KEEP) ? ['options (outbound part)'] : [])
        ]
      })
    if (!keptCols.size) {
      tables[table] = rows
      continue
    }
    const here = live[table] ?? {}
    const out: Record<string, SnapshotRow> = {}
    for (const [key, row] of Object.entries(rows)) {
      const isNew = !here[key]
      const data: Record<string, unknown> = {}
      for (const [c, v] of Object.entries(row.data)) if (!keptCols.has(c)) data[c] = v
      if (isNew) {
        const blocking = [...keptCols].filter(
          (c) => row.data[c] !== undefined && !switchOff(table, c)
        )
        if (blocking.length) {
          held.push({
            table,
            key,
            label: rowLabel(row.data),
            reason: `New here; set ${blocking.join(', ')} on this environment first (they are not copied)`
          })
          continue
        }
        let off = false
        for (const c of keptCols) {
          const sw = switchOff(table, c)
          if (sw && row.data[c] !== undefined) {
            data[c] = sw.value
            off = true
          }
        }
        if (off) switched.push({ table, key, label: rowLabel(row.data) })
      }
      out[key] = rehash(data)
    }
    tables[table] = out
  }
  return { tables, refused, kept, held, switched_off: switched, needs_setup: [] }
}

/**
 * Flow steps and triggers (see the header). `stripped` = per TARGET step id, the outbound keys the
 * source took off; `live` = the target's rows. Mutates and answers `p`. Pure.
 */
export function applyFlowKeeps(
  p: Prepared,
  live: ConfigSnapshot['tables'],
  stripped: Record<string, string[]>,
  o: { sessionSecret: string; runKey: string }
): Prepared {
  const flows = p.tables[FLOWS]
  const ops = p.tables[FLOW_OPS]
  const liveFlows = live[FLOWS] ?? {}
  const liveOps = live[FLOW_OPS] ?? {}
  const offFlows = new Map<string, string>()
  const flowName = (id: unknown) => {
    const k = String(id ?? '')
    const d = flows?.[k]?.data ?? liveFlows[k]?.data
    return typeof d?.name === 'string' ? d.name : null
  }
  if (ops)
    for (const [key, row] of Object.entries(ops)) {
      const own = liveOps[key]?.data
      const data = { ...row.data }
      if ('options' in data) data.options = mergeOwn(data.options, own?.options, stepTop)
      // Every path the source took off (top-level or nested) that the target has no value for.
      const paths = (stripped[key] ?? []).filter((k) => !k.startsWith('('))
      const ownOpts = parseJsonObject(own?.options) ?? {}
      const missing = paths.filter((k) => atPath(ownOpts, k) === undefined)
      if (missing.length) {
        const flowId = String(data.flow ?? '')
        const step = typeof data.name === 'string' ? data.name : String(data.key ?? key)
        p.needs_setup.push({
          flow: flowName(flowId),
          step,
          reason: `Set ${missing.join(', ')} for this step on this environment, then switch the flow on`
        })
        offFlows.set(flowId, step)
      }
      ops[key] = rehash(data)
    }
  if (flows)
    for (const [key, row] of Object.entries(flows)) {
      const own = liveFlows[key]?.data
      const data = { ...row.data }
      const becomesWebhook =
        data.trigger === 'webhook' && (!own || String(own.trigger ?? '') !== 'webhook')
      if (becomesWebhook) {
        const base = parseJsonObject(data.trigger_options) ?? {}
        const auth = newInboundAuth(o.sessionSecret, o.runKey, String(data.name ?? key))
        data.trigger_options = JSON.stringify({ ...base, ...auth })
        if (own) offFlows.set(key, offFlows.get(key) ?? 'its webhook trigger')
        p.needs_setup.push({
          flow: typeof data.name === 'string' ? data.name : null,
          step: null,
          reason: `${own ? 'This flow becomes a webhook here' : 'A webhook flow new here'}: it gets bearer auth with a new secret (read it on the flow page and give it to the caller), then switch it on`
        })
      } else if ('trigger_options' in data)
        data.trigger_options = mergeOwn(data.trigger_options, own?.trigger_options, triggerTop)
      if (offFlows.has(key)) data.status = 'inactive'
      flows[key] = rehash(data)
    }
  // A step that needs setup in a flow the promotion does not carry: switch that flow off too.
  // (forms: applyFormKeeps below)
  for (const flowId of offFlows.keys()) {
    if (flows?.[flowId] || !liveFlows[flowId]) continue
    const data = { ...liveFlows[flowId].data, status: 'inactive' }
    p.tables[FLOWS] = { ...(p.tables[FLOWS] ?? {}), [flowId]: rehash(data) }
  }
  return p
}

const FORMS = 'nivaro_collection_layouts'

/**
 * Forms (hubx cfg): the parts of a form's `conditions` that belong to this environment — pinned
 * test records, a running A/B test, an edit freeze (FORM_OWN_CONDITIONS) — are the target's own.
 * The source sent none (export filter); a matched form gets the target's back, a new form has
 * none. `live` = the target's rows. Mutates and answers `p`. Pure.
 */
export function applyFormKeeps(p: Prepared, live: ConfigSnapshot['tables']): Prepared {
  const forms = p.tables[FORMS]
  if (!forms) return p
  const liveForms = live[FORMS] ?? {}
  for (const [key, row] of Object.entries(forms)) {
    const own = parseJsonObject(liveForms[key]?.data.conditions)
    if (!own || !('conditions' in row.data)) continue
    const keep: Record<string, unknown> = {}
    for (const k of FORM_OWN_CONDITIONS) if (k in own) keep[k] = own[k]
    if (!Object.keys(keep).length) continue
    const incoming = parseJsonObject(row.data.conditions) ?? {}
    forms[key] = rehash({ ...row.data, conditions: JSON.stringify({ ...incoming, ...keep }) })
  }
  return p
}

export interface ConfigKeepResult {
  /** A column whose address / secret the target has none of its own for, and that cannot be
   *  switched off: TARGET_VALUE_NEEDED (nothing is written). */
  refusals: Array<{
    code: string
    table: string
    key: string
    label: string | null
    reason: string
  }>
  /** Per row: the paths the source took off (they stay as set here), for the plan. */
  stripped: Array<{ key: string; label: string | null; paths: string[] }>
}

const MOVES = 'nivaro_workflow_transitions'

function parseJsonValue(v: unknown): unknown {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

function valueNeeded(
  table: string,
  key: string,
  label: string | null,
  column: string,
  paths: string[]
) {
  return {
    code: 'TARGET_VALUE_NEEDED',
    table,
    key,
    label,
    reason: `${column} › ${paths.slice(0, 5).join(', ')} is an address or secret the Hub never carries, and this environment has none of its own there. Set it here first, then plan again`
  }
}

/**
 * Forms and pipelines (hubx cfg), the same parity as flow steps: every JSON column the export
 * filter stripped (rule `rules` / `form_conditions`: addresses, headers, secrets) gets the
 * TARGET's own values back at the same path (mergeOwnConfig). A stripped path the target has no
 * value for:
 *  - in a move's `actions`: that action arrives switched off (`disabled: true`, which the
 *    transition runner skips), named in `needs_setup` and `switched_off`;
 *  - anywhere else: TARGET_VALUE_NEEDED — the plan refuses rather than write half a setting.
 * `stripped` = per table, per TARGET row key, the `<column>.<path>` list the source reported.
 * Mutates `p`. Pure.
 */
export function applyConfigJsonKeeps(
  p: Prepared,
  live: ConfigSnapshot['tables'],
  stripped: Record<string, Record<string, string[]>>,
  label: (table: string, data: Record<string, unknown>) => string | null
): ConfigKeepResult {
  const out: ConfigKeepResult = { refusals: [], stripped: [] }
  for (const [table, rows] of Object.entries(p.tables)) {
    const cols = Object.entries(COLUMN_RULES[table] ?? {})
      .filter(([, r]) => r === 'rules' || r === 'form_conditions')
      .map(([c]) => c)
    if (!cols.length) continue
    for (const [key, row] of Object.entries(rows)) {
      const own = live[table]?.[key]?.data
      const data = { ...row.data }
      const paths = stripped[table]?.[key] ?? []
      const name = label(table, data) ?? (own ? label(table, own) : null)
      let changed = false
      for (const c of cols) {
        if (!(c in data)) continue
        if (own && own[c] != null) {
          const merged = mergeOwnConfig(data[c], own[c])
          if (merged !== data[c]) {
            data[c] = merged
            changed = true
          }
        }
        const mine = paths.filter((x) => x.startsWith(`${c}.`)).map((x) => x.slice(c.length + 1))
        if (!mine.length) continue
        const value = parseJsonValue(data[c])
        const missing = mine.filter(
          (x) => x.startsWith('(') || value == null || atPath(value, x) === undefined
        )
        if (!missing.length) continue
        // A move's action without its address / secret here: that action arrives switched off.
        const offs = new Map<number, string[]>()
        if (table === MOVES && c === 'actions' && Array.isArray(value))
          for (const x of missing) {
            const [head, ...rest] = x.split('.')
            const i = Number(head)
            if (!rest.length || !Number.isInteger(i) || !value[i] || typeof value[i] !== 'object')
              continue
            offs.set(i, [...(offs.get(i) ?? []), rest.join('.')])
          }
        if (offs.size && Array.isArray(value)) {
          for (const [i, what] of offs) {
            const a = value[i] as Record<string, unknown>
            value[i] = { ...a, disabled: true }
            p.needs_setup.push({
              flow: null,
              step: name,
              reason: `Action ${i + 1}${typeof a.type === 'string' ? ` (${a.type})` : ''} needs this environment's ${what.join(', ')}: set ${what.length === 1 ? 'it' : 'them'} on this move, then turn the action on`
            })
          }
          data[c] = JSON.stringify(value)
          changed = true
          p.switched_off.push({ table, key, label: name })
        }
        const loose = missing.filter((x) => !offs.has(Number(x.split('.')[0])))
        if (loose.length) out.refusals.push(valueNeeded(table, key, name, c, loose))
      }
      if (paths.length) out.stripped.push({ key, label: name, paths: paths.slice(0, 50) })
      if (changed) rows[key] = rehash(data)
    }
  }
  return out
}
