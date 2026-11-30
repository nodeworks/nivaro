import { db } from '../../db/index.js'
import { selectInChunks } from '../db-batch.js'
import {
  type FieldRow,
  type RelationRow,
  type Relations,
  relationsOf
} from './config-promote-json.js'
import {
  DUPLICATE,
  type RefKind,
  type Refusal,
  recordName,
  SOURCE_DUPLICATE,
  UNCHECKABLE
} from './config-promote-map.js'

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

/**
 * The app's relations and fields, for the reference walker: a literal compared to a field is a
 * number only on a field the app knows is plain. A read that fails refuses the plan (fail closed:
 * without them every id in a rule would be carried as a number).
 */
export async function loadRelations(): Promise<Relations> {
  try {
    const rows = (await db('nivaro_relations').select(
      'many_collection',
      'many_field',
      'one_collection',
      'one_field',
      'junction_field'
    )) as RelationRow[]
    const fields = (await db('nivaro_fields').select('collection', 'field')) as FieldRow[]
    return relationsOf(rows, fields)
  } catch (err) {
    throw new RelationsReadError(err instanceof Error ? err.message : String(err))
  }
}

export class RelationsReadError extends Error {}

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
      for (const [c, ids] of byCollection) {
        const labels = await getLabels(new Map([[c, ids]]))
        // A label is a name only when it is unique in the source collection: two records called
        // "Zone 1" (or one the Hub cannot check) are marked, and the target refuses them.
        const wanted = [
          ...new Set(Object.values(labels).filter((l): l is string => typeof l === 'string'))
        ]
          .map((l) => l.trim())
          .filter(Boolean)
        const index = await labelIndex(c, wanted)
        for (const id of ids) {
          const label = labels[`${c}:${id}`]
          if (typeof label !== 'string' || !label.trim()) continue
          const n = index ? (index.get(lower(label))?.length ?? 0) : -1
          out[`${c}:${id}`] =
            recordName(c, label.trim()) + (n > 1 ? SOURCE_DUP : n === 1 ? '' : SOURCE_UNCHECKED)
        }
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

/** Rows a collection may have for the label check without a single label column. */
const SCAN_CAP = 5_000

/**
 * The ids of every record of `collection` whose label is one of `labels` (lower-case label → ids),
 * or null when the Hub cannot check: no single label column and more than SCAN_CAP records.
 */
export async function labelIndex(
  collection: string,
  labels: string[]
): Promise<Map<string, string[]> | null> {
  const out = new Map<string, string[]>()
  if (!labels.length) return out
  const add = (label: unknown, id: unknown) => {
    const k = lower(label)
    if (k) out.set(k, [...(out.get(k) ?? []), String(id)])
  }
  const col = await labelColumn(collection)
  if (col && IDENT.test(col)) {
    const rows = (await selectInChunks(labels.slice(0, CAP), 1000, (chunk) =>
      db(collection).whereIn(col, chunk).select('id', col)
    )) as Row[]
    for (const r of rows) add(r[col], r.id)
    return out
  }
  // No single label column (a display template of several fields): label every record, if few.
  const ids = (await db(collection)
    .select('id')
    .limit(SCAN_CAP + 1)) as Row[]
  if (ids.length > SCAN_CAP) return null
  const { getLabels } = await import('../queues.js')
  const all = await getLabels(new Map([[collection, new Set(ids.map((r) => String(r.id)))]]))
  const want = new Set(labels.map(lower))
  for (const [k, label] of Object.entries(all))
    if (want.has(lower(label))) add(label, k.slice(collection.length + 1))
  return out
}

/** Source-side markers on a record's name: the label is not unique there / cannot be checked. */
export const SOURCE_DUP = '\u0000dup'
export const SOURCE_UNCHECKED = '\u0000unchecked'

/**
 * Target: records by label. `wanted` = the source's `<collection>:<id>` → `<collection>:<label>`
 * (with a source marker when that label is not unique there). Answers, per SOURCE key, the
 * target's id — only when the label names exactly one record on BOTH sides (the target's same id
 * is never preferred over that rule) — else DUPLICATE (several on the target), SOURCE_DUPLICATE
 * (several on the source) or UNCHECKABLE. Two source records never collapse onto one target id.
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
    if (name.endsWith(SOURCE_DUP)) out[srcKey] = SOURCE_DUPLICATE
    else if (name.endsWith(SOURCE_UNCHECKED)) out[srcKey] = UNCHECKABLE
    else {
      const m = byCollection.get(c) ?? new Map<string, string>()
      m.set(srcKey.slice(i + 1), name.slice(c.length + 1))
      byCollection.set(c, m)
    }
  }
  for (const [c, idLabels] of byCollection) {
    // Two referenced source records with one label: neither can be told apart by it.
    const seen = new Map<string, number>()
    for (const l of idLabels.values()) seen.set(lower(l), (seen.get(lower(l)) ?? 0) + 1)
    const index = await labelIndex(c, [...new Set(idLabels.values())])
    for (const [id, label] of idLabels) {
      const key = `${c}:${id}`
      if ((seen.get(lower(label)) ?? 0) > 1) out[key] = SOURCE_DUPLICATE
      else if (!index) out[key] = UNCHECKABLE
      else {
        const hits = index.get(lower(label)) ?? []
        if (hits.length > 1) out[key] = DUPLICATE
        else if (hits.length === 1) out[key] = hits[0]
      }
    }
  }
  return out
}

// ── removals the target still uses ──────────────────────────────────────────

type Use = { table: string; column: string; what: string }
const use = (table: string, column: string, what: string): Use => ({ table, column, what })

/**
 * Everything outside the promotion that names a pipeline, step, move, owner group or form. A
 * removal of a row named here would fail on the database's own keys, cascade away rows the undo
 * cannot put back (owner-group people, form versions) or lose history: it refuses instead.
 */
const USES: Record<string, Use[]> = {
  nivaro_workflow_templates: [
    use('nivaro_workflow_instances', 'template', 'records run this pipeline'),
    use('nivaro_workflow_template_versions', 'template', 'saved versions of this pipeline exist'),
    use('nivaro_owner_matrix_versions', 'template', 'saved owner-matrix versions name it'),
    use('nivaro_sla_rules', 'workflow_template', 'deadline rules use it'),
    use('nivaro_approval_chains', 'workflow_template', 'approval chains use it'),
    use('nivaro_addendums', 'workflow_template_id', 'addendums use it')
  ],
  nivaro_workflow_states: [
    use('nivaro_workflow_instances', 'current_state', 'records are in this step'),
    use('nivaro_workflow_history', 'to_state', 'record history names this step'),
    use('nivaro_workflow_history', 'from_state', 'record history names this step'),
    use('nivaro_pipeline_instance_owners', 'state', 'records have owners for this step'),
    use('nivaro_queue_items', 'state_id', 'queue items are in this step')
  ],
  nivaro_workflow_transitions: [
    use('nivaro_workflow_history', 'transition', 'record history names this move')
  ],
  nivaro_pipeline_owner_groups: [
    use('nivaro_pipeline_owner_group_users', 'group', 'people are in this owner group'),
    use('nivaro_pipeline_owner_group_teams', 'group', 'teams are in this owner group')
  ],
  nivaro_collection_layouts: [
    use('nivaro_addendums', 'addendum_layout_id', 'addendums were made with this form'),
    use('nivaro_layout_versions', 'layout_id', 'saved versions of this form exist'),
    use('nivaro_layout_schedules', 'layout_id', 'changes to this form are scheduled'),
    use('nivaro_share_links', 'layout_id', 'share links open this form'),
    use('nivaro_submission_forms', 'layout_id', 'public submission forms use it')
  ]
}

/** Exported for the coverage test: the uses a removal is checked against. */
export const REMOVAL_USES: Readonly<Record<string, readonly Use[]>> = USES

export class InUseCheckError extends Error {}

/**
 * Rows a promotion would remove (per table, target keys) that the target still uses: `IN_USE`
 * refusals. Fail closed: a read that fails throws InUseCheckError (the plan refuses), never
 * "not in use". A table or column this database does not have is skipped.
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
      try {
        if (!(await db.schema.hasTable(u.table))) continue
        if (!(await db.schema.hasColumn(u.table, u.column))) continue
        const hits = (await selectInChunks(keys, 1000, (chunk) =>
          db(u.table).whereIn(u.column, chunk).distinct(u.column)
        )) as Row[]
        for (const h of hits) {
          const k = String(h[u.column])
          if (!used.has(k)) used.set(k, u.what)
        }
      } catch (err) {
        throw new InUseCheckError(
          `Could not check whether ${u.table} still uses what this would remove: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`
        )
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
          reason: `The source no longer has it, but ${what} on the target — it cannot be removed. Leave “Also remove rows” off, or deal with those first`
        })
    }
  }
  return out
}
