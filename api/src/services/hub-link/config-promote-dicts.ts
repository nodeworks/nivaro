import { db } from '../../db/index.js'
import { selectInChunks } from '../db-batch.js'
import { type RelationRow, type Relations, relationsOf } from './config-promote-json.js'
import { DUPLICATE, type RefKind, type Refusal, recordName } from './config-promote-map.js'

/**
 * Hub config promotion — dictionaries for forms and pipelines (hubx cfg), I/O. The SOURCE names
 * the ids its rows reference (`sourceNames`); the TARGET answers its own id for each name
 * (`targetIds`, two rows of one name = DUPLICATE, never a guess). Names:
 *
 *   wf_template      pipeline name                 wf_state   "<pipeline>|<step key>"
 *   layout           "<collection>|<form name>"    layout_template  "<kind>|<name>"
 *   widget / pdf_template  name                    payload_template  its key
 *   record           "<collection>:<label>" — the label the app shows (display template, else
 *                    title / name / label / subject); the target keeps the SAME id when its record
 *                    there has the same label, else looks the label up (single-field display
 *                    template or a label column); none or several → the plan refuses
 *
 * Plus the app's relations (rule fields → collections) and the removals a target still uses.
 */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const CAP = 20_000
const LABEL_CANDIDATES = ['title', 'name', 'label', 'subject']
const lower = (v: unknown) =>
  String(v ?? '')
    .trim()
    .toLowerCase()

/** The app's relations, for the reference walker. A missing table answers none. */
export async function loadRelations(): Promise<Relations> {
  try {
    const rows = (await db('nivaro_relations').select(
      'many_collection',
      'many_field',
      'one_collection',
      'one_field',
      'junction_field'
    )) as RelationRow[]
    return relationsOf(rows)
  } catch {
    return relationsOf([])
  }
}

type Row = Record<string, unknown>
const pick = async (table: string, idCol: string, ids: string[], cols: string[]) =>
  (await selectInChunks(ids.slice(0, CAP), 1000, (chunk) =>
    db(table).whereIn(idCol, chunk).select(cols)
  ).catch(() => [])) as Row[]

/** Source: id → name for the new kinds. */
export async function sourceNames(
  kind: RefKind,
  ids: Set<string>
): Promise<Record<string, string>> {
  const list = [...ids]
  const out: Record<string, string> = {}
  if (!list.length) return out
  const named = (rows: Row[], name: (r: Row) => unknown, id = 'id') => {
    for (const r of rows) {
      const n = name(r)
      if (typeof n === 'string' && n.trim()) out[String(r[id])] = n
    }
  }
  switch (kind) {
    case 'wf_template':
      named(await pick('nivaro_workflow_templates', 'id', list, ['id', 'name']), (r) => r.name)
      break
    case 'widget':
      named(await pick('nivaro_widgets', 'id', list, ['id', 'name']), (r) => r.name)
      break
    case 'pdf_template':
      named(await pick('nivaro_pdf_templates', 'id', list, ['id', 'name']), (r) => r.name)
      break
    case 'layout':
      named(
        await pick('nivaro_collection_layouts', 'id', list, ['id', 'collection', 'name']),
        (r) => `${r.collection}|${r.name}`
      )
      break
    case 'layout_template':
      named(
        await pick('nivaro_layout_templates', 'id', list, ['id', 'kind', 'name']),
        (r) => `${r.kind}|${r.name}`
      )
      break
    case 'payload_template':
      named(await pick('nivaro_payload_templates', 'key', list, ['key']), (r) => r.key, 'key')
      break
    case 'wf_state': {
      const states = await pick('nivaro_workflow_states', 'id', list, ['id', 'template', 'key'])
      const tpls = await pick(
        'nivaro_workflow_templates',
        'id',
        [...new Set(states.map((s) => String(s.template)))],
        ['id', 'name']
      )
      const tname = new Map(tpls.map((t) => [String(t.id), t.name]))
      named(states, (s) => {
        const t = tname.get(String(s.template))
        return typeof t === 'string' && s.key ? `${t}|${s.key}` : null
      })
      break
    }
    case 'record': {
      const byCollection = new Map<string, Set<string>>()
      for (const k of list) {
        const i = k.indexOf(':')
        const c = k.slice(0, i)
        if (i < 1 || !IDENT.test(c)) continue
        const s = byCollection.get(c) ?? new Set<string>()
        s.add(k.slice(i + 1))
        byCollection.set(c, s)
      }
      if (!byCollection.size) break
      const { getLabels } = await import('../queues.js')
      const labels = await getLabels(byCollection).catch(() => ({}) as Record<string, string>)
      for (const [k, label] of Object.entries(labels)) {
        const i = k.indexOf(':')
        if (typeof label === 'string' && label.trim())
          out[k] = recordName(k.slice(0, i), label.trim())
      }
      break
    }
    default:
      break
  }
  return out
}

/** Pure: lower-case name → id; two rows of one name answer DUPLICATE. */
export function nameIndex(rows: Row[], name: (r: Row) => string | null, id = 'id') {
  const m: Record<string, string> = {}
  for (const r of rows) {
    const n = name(r)
    if (!n) continue
    const k = lower(n)
    m[k] = k in m ? DUPLICATE : String(r[id])
  }
  return m
}

const splitPair = (names: string[]) =>
  names
    .map((n) => {
      const i = n.indexOf('|')
      return i > 0 ? { a: n.slice(0, i), b: n.slice(i + 1) } : null
    })
    .filter((x): x is { a: string; b: string } => !!x)

/** Target: lower-case name → id for the names the source sent (new kinds; records separately). */
export async function targetIds(kind: RefKind, names: string[]): Promise<Record<string, string>> {
  const list = [...new Set(names)].slice(0, CAP)
  if (!list.length) return {}
  const byName = async (table: string, col = 'name', id = 'id', cols: string[] = []) =>
    nameIndex(
      (await selectInChunks(list, 1000, (chunk) =>
        db(table)
          .whereIn(col, chunk)
          .select([id, col, ...cols])
      ).catch(() => [])) as Row[],
      (r) => (r[col] == null ? null : String(r[col])),
      id
    )
  switch (kind) {
    case 'wf_template':
      return byName('nivaro_workflow_templates')
    case 'widget':
      return byName('nivaro_widgets')
    case 'pdf_template':
      return byName('nivaro_pdf_templates')
    case 'payload_template':
      return byName('nivaro_payload_templates', 'key', 'key')
    case 'layout': {
      const pairs = splitPair(list)
      const rows = (await selectInChunks([...new Set(pairs.map((p) => p.a))], 1000, (chunk) =>
        db('nivaro_collection_layouts')
          .whereIn('collection', chunk)
          .select('id', 'collection', 'name')
      ).catch(() => [])) as Row[]
      return nameIndex(rows, (r) => `${r.collection}|${r.name}`)
    }
    case 'layout_template': {
      const pairs = splitPair(list)
      const rows = (await selectInChunks([...new Set(pairs.map((p) => p.b))], 1000, (chunk) =>
        db('nivaro_layout_templates').whereIn('name', chunk).select('id', 'kind', 'name')
      ).catch(() => [])) as Row[]
      return nameIndex(rows, (r) => `${r.kind}|${r.name}`)
    }
    case 'wf_state': {
      const pairs = splitPair(list)
      const tpls = (await selectInChunks([...new Set(pairs.map((p) => p.a))], 1000, (chunk) =>
        db('nivaro_workflow_templates').whereIn('name', chunk).select('id', 'name')
      ).catch(() => [])) as Row[]
      const tIndex = nameIndex(tpls, (r) => String(r.name))
      const usable = tpls.filter((t) => tIndex[lower(t.name)] === String(t.id))
      const tname = new Map(usable.map((t) => [String(t.id), String(t.name)]))
      const states = (await selectInChunks([...tname.keys()], 1000, (chunk) =>
        db('nivaro_workflow_states').whereIn('template', chunk).select('id', 'template', 'key')
      ).catch(() => [])) as Row[]
      const out = nameIndex(states, (s) => {
        const t = tname.get(String(s.template))
        return t ? `${t}|${s.key}` : null
      })
      // A pipeline name the target has twice: every step under it is ambiguous.
      for (const p of pairs)
        if (tIndex[lower(p.a)] === DUPLICATE) out[lower(`${p.a}|${p.b}`)] = DUPLICATE
      return out
    }
    default:
      return {}
  }
}

/** A collection's one label column for a lookup by label, or null (no safe single column). */
async function labelColumn(collection: string): Promise<string | null> {
  const meta = (await db('nivaro_collections')
    .where({ collection })
    .first('display_template')
    .catch(() => undefined)) as { display_template?: unknown } | undefined
  const tpl = typeof meta?.display_template === 'string' ? meta.display_template.trim() : ''
  if (tpl) {
    const m = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(tpl)
    return m ? m[1] : null
  }
  const fields = (await db('nivaro_fields')
    .where({ collection })
    .select('field')
    .catch(() => [])) as Array<{ field: string }>
  const have = new Set(fields.map((f) => f.field))
  return LABEL_CANDIDATES.find((c) => have.has(c)) ?? null
}

/**
 * Target: records by label. `wanted` = the source's `<collection>:<id>` → `<collection>:<label>`.
 * Answers `<collection>:<label>` (lower-case) → the target's id: the SAME id when the target's
 * record there has the same label, else the one record with that label; DUPLICATE when several.
 */
export async function targetRecordIds(
  wanted: Record<string, string>
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const byCollection = new Map<string, Map<string, string>>()
  for (const [srcKey, name] of Object.entries(wanted)) {
    const i = srcKey.indexOf(':')
    const c = srcKey.slice(0, i)
    if (i < 1 || !IDENT.test(c) || !name.startsWith(`${c}:`)) continue
    const m = byCollection.get(c) ?? new Map<string, string>()
    m.set(srcKey.slice(i + 1), name.slice(c.length + 1))
    byCollection.set(c, m)
  }
  if (!byCollection.size) return out
  const { getLabels } = await import('../queues.js')
  for (const [c, idLabels] of byCollection) {
    // 1. the same id, when the target's record there carries the same label
    const same = await getLabels(new Map([[c, new Set(idLabels.keys())]])).catch(
      () => ({}) as Record<string, string>
    )
    const left = new Set<string>()
    for (const [id, label] of idLabels) {
      const here = same[`${c}:${id}`]
      if (typeof here === 'string' && lower(here) === lower(label))
        out[lower(recordName(c, label))] = id
      else left.add(label)
    }
    if (!left.size) continue
    // 2. the one record with that label
    const col = await labelColumn(c)
    if (!col || !IDENT.test(col)) continue
    const rows = (await selectInChunks([...left].slice(0, CAP), 1000, (chunk) =>
      db(c).whereIn(col, chunk).select('id', col)
    ).catch(() => [])) as Row[]
    const idx = nameIndex(rows, (r) => (r[col] == null ? null : recordName(c, String(r[col]))))
    for (const [k, v] of Object.entries(idx)) if (!(k in out)) out[k] = v
  }
  return out
}

// ── removals the target still uses ──────────────────────────────────────────

const USES: Record<string, Array<{ table: string; column: string; what: string }>> = {
  nivaro_workflow_templates: [
    { table: 'nivaro_workflow_instances', column: 'template', what: 'records run this pipeline' }
  ],
  nivaro_workflow_states: [
    {
      table: 'nivaro_workflow_instances',
      column: 'current_state',
      what: 'records are in this step'
    },
    {
      table: 'nivaro_workflow_history',
      column: 'to_state',
      what: 'record history names this step'
    },
    {
      table: 'nivaro_workflow_history',
      column: 'from_state',
      what: 'record history names this step'
    }
  ],
  nivaro_workflow_transitions: [
    {
      table: 'nivaro_workflow_history',
      column: 'transition',
      what: 'record history names this move'
    }
  ],
  nivaro_collection_layouts: [
    {
      table: 'nivaro_addendums',
      column: 'addendum_layout_id',
      what: 'addendums were made with this form'
    }
  ]
}

/**
 * Rows a promotion would remove (per table, target keys) that records on the target still use:
 * `IN_USE` refusals (a removal there would fail on the database's own keys, or lose history).
 */
export async function inUseRefusals(
  removing: Record<string, Array<{ key: string; label: string | null }>>
): Promise<Refusal[]> {
  const out: Refusal[] = []
  for (const [table, rows] of Object.entries(removing)) {
    const checks = USES[table]
    if (!checks || !rows.length) continue
    const keys = rows.map((r) => r.key)
    const used = new Map<string, string>()
    for (const u of checks) {
      if (!(await db.schema.hasColumn(u.table, u.column).catch(() => false))) continue
      const hits = (await selectInChunks(keys, 1000, (chunk) =>
        db(u.table).whereIn(u.column, chunk).distinct(u.column)
      ).catch(() => [])) as Row[]
      for (const h of hits) {
        const k = String(h[u.column])
        if (!used.has(k)) used.set(k, u.what)
      }
    }
    for (const r of rows) {
      const what = used.get(r.key)
      if (what)
        out.push({
          code: 'IN_USE',
          table,
          key: r.key,
          label: r.label,
          reason: `The source no longer has it, but ${what} on the target — it cannot be removed. Leave “Also remove rows” off, or move those records first`
        })
    }
  }
  return out
}
