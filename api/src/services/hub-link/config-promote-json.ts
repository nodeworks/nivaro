/**
 * Hub config promotion — the JSON reference walker for forms (layouts) and pipelines. Pure.
 *
 * Layout and pipeline rows name other rows by id inside JSON: role lists, a form's phone version,
 * a move's actions (external API, people), rules on a relation field (a business record's id), an
 * owner group's `id_value`. One fail-closed walk handles all of them:
 *
 *   key in KEY_KINDS            a literal id (or a list of them) is a reference of that kind
 *   rule-shaped object          `{field|path, value|values|id_value}`: when the field resolves
 *                               (through the app's relations, from the row's collection) to another
 *                               collection, its literal values are references — a person by email,
 *                               a role by name, a business record by its label
 *   field map column            `default_values`: `{field: value}` — the same, per field
 *   a collection's name as key  switches the context collection (open_when's per-collection form)
 *   LOCAL_ID_KEYS               names the JSON node itself (a rule's own id): carried
 *   any other uuid              refused (REF_UNMAPPED) — the Hub cannot tell what it names
 *   integer under an id-ish key refused the same way; any other number is a number
 *
 * The walker never decides what an id maps to: `ref` does (collect mode on the source records the
 * ids its dictionary must name; map mode on the target answers the target's id or a refusal).
 */

export interface RelationRow {
  many_collection: string
  many_field: string
  one_collection: string | null
  one_field: string | null
  junction_field: string | null
}

export interface Relations {
  /** The collection the LAST segment of `path` (from `collection`) points at, or null. */
  related(collection: string, path: string): string | null
  isCollection(name: string): boolean
  /**
   * The path ends on a plain (non-relation) field the app knows. With no field list given
   * (`relationsOf(rows)` alone) every non-relation path counts as plain.
   */
  isPlainField(collection: string, path: string): boolean
}

export interface FieldRow {
  collection: string
  field: string
}

export function relationsOf(
  rows: readonly RelationRow[],
  fieldRows?: readonly FieldRow[]
): Relations {
  const m2o = new Map<string, string>()
  const alias = new Map<string, RelationRow>()
  const names = new Set<string>()
  const fields = fieldRows ? new Set(fieldRows.map((f) => `${f.collection}\u0001${f.field}`)) : null
  for (const r of rows) {
    if (!r?.many_collection) continue
    names.add(r.many_collection)
    if (r.one_collection) names.add(r.one_collection)
    if (r.one_collection && r.many_field)
      m2o.set(`${r.many_collection}\u0001${r.many_field}`, r.one_collection)
    if (r.one_collection && r.one_field && r.junction_field)
      alias.set(`${r.one_collection}\u0001${r.one_field}`, r)
  }
  const hop = (cur: string, seg: string): string | null => {
    const direct = m2o.get(`${cur}\u0001${seg}`)
    if (direct) return direct
    const a = alias.get(`${cur}\u0001${seg}`)
    if (a?.junction_field) return m2o.get(`${a.many_collection}\u0001${a.junction_field}`) ?? null
    return null
  }
  const segsOf = (path: string) =>
    String(path ?? '')
      .split('.')
      .map((s) => s.trim())
      .filter(Boolean)
  return {
    related(collection, path) {
      const segs = segsOf(path)
      if (!segs.length || segs.length > 6) return null
      let cur: string | null = collection
      for (const [i, s] of segs.entries()) {
        if (!cur) return null
        // `id` (or `zone.id`) names a record of the collection it sits on.
        if (s === 'id' && i === segs.length - 1) return cur
        cur = hop(cur, s)
      }
      return cur
    },
    isCollection: (name) => names.has(name),
    isPlainField(collection, path) {
      const segs = segsOf(path)
      if (!segs.length || segs.length > 6 || segs[0].startsWith('$')) return segs.length > 0
      let cur: string | null = collection
      for (const s of segs.slice(0, -1)) {
        cur = cur ? hop(cur, s) : null
        if (!cur) return false
      }
      const last = segs[segs.length - 1]
      if (!cur || last === 'id' || hop(cur, last)) return false
      return fields ? fields.has(`${cur}\u0001${last}`) : true
    }
  }
}

/** Kinds a JSON value can name (a superset of the map's RefKind; the map checks them). */
export type JsonKind =
  | 'role'
  | 'user'
  | 'layout'
  | 'widget'
  | 'pdf_template'
  | 'wf_template'
  | 'wf_state'
  | 'external_api'
  | 'flow'
  | 'payload_template'
  | 'record'

/** Keys whose literal ids name a row of a kind, wherever they sit in config JSON. */
export const KEY_KINDS: Record<string, JsonKind> = {
  role: 'role',
  role_id: 'role',
  roles: 'role',
  role_ids: 'role',
  required_roles: 'role',
  hidden_for_roles: 'role',
  locked_for_roles: 'role',
  start_state_roles: 'role',
  allowed_roles: 'role',
  layout_id: 'layout',
  source_layout_id: 'layout',
  parent_layout_id: 'layout',
  addendum_layout_id: 'layout',
  item_layout_id: 'layout',
  drilldown_layout_id: 'layout',
  phone_of: 'layout',
  tablet_of: 'layout',
  summary_for: 'layout',
  control_id: 'layout',
  widget_id: 'widget',
  pdf_template_id: 'pdf_template',
  workflow_template_id: 'wf_template',
  state_id: 'wf_state',
  from_state: 'wf_state',
  to_state: 'wf_state',
  auto_start_state: 'wf_state',
  external_api: 'external_api',
  external_api_id: 'external_api',
  api_id: 'external_api',
  flow_id: 'flow',
  payload_template_key: 'payload_template',
  run_as: 'user',
  user: 'user',
  user_id: 'user',
  users: 'user',
  user_ids: 'user',
  owner: 'user',
  owners: 'user',
  assignee: 'user',
  assignees: 'user',
  recipient: 'user',
  recipients: 'user',
  approver: 'user',
  approvers: 'user',
  notify_users: 'user'
}

/** Keys that name the JSON node itself (a rule's or a section's own id): carried as they are. */
export const LOCAL_ID_KEYS = new Set(['id', 'key', 'uid', '_key', 'client_id', 'rule_id', 'salt'])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RAW_ID_KEY = /(^|_)(id|ids)$|^items?$|^item_id$/i
const VALUE_KEYS = new Set(['value', 'values', 'id_value'])

export const isUuidText = (v: unknown) => typeof v === 'string' && UUID_RE.test(v.trim())
const isLiteral = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && (/^\s*\d+\s*$/.test(v) || UUID_RE.test(v.trim())))
/** A key the payload-template kind takes as is (a key, not an id). */
const isKeyText = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v)

/** What a related collection's ids are: people, roles, steps, forms, other system rows, records. */
export function kindOfCollection(collection: string): JsonKind | 'system' {
  if (collection === 'nivaro_users') return 'user'
  if (collection === 'nivaro_roles') return 'role'
  if (collection === 'nivaro_workflow_states') return 'wf_state'
  if (collection === 'nivaro_collection_layouts') return 'layout'
  if (/^(nivaro|directus)_/i.test(collection)) return 'system'
  return 'record'
}

export type RefAnswer = { ok: true; value: string } | { ok: false }

export interface WalkCtx {
  rel: Relations
  /** The collections rule fields are read from (the row's collection, a pipeline's bindings). */
  collections: string[]
  /** kind + literal id (records: `<collection>:<id>`) → the id to write, or a refusal. */
  ref(kind: JsonKind, id: string, path: string): RefAnswer
  refuse(path: string, reason: string): void
  /** Collect mode (source): a rule field that IS a relation here (sent as `relfield`). */
  noteRelation?(collection: string, field: string, related: string): void
  /** Map mode (target): the SOURCE read this field as a relation (schema drift check). */
  sourceRelation?(collection: string, field: string): boolean
}

const join = (path: string, k: string) => (path ? `${path}.${k}` : k)

/** Literal value(s) through `ref`, keeping the value's shape (number / string / list / "a,b"). */
function mapLiterals(
  v: unknown,
  kind: JsonKind,
  ctx: WalkCtx,
  path: string,
  collection: string | null
): unknown {
  if (Array.isArray(v))
    return v.map((x, i) => mapLiterals(x, kind, ctx, `${path}[${i}]`, collection))
  // An operator object on a relation field (`{_eq: 12}`, `{_in: [1, 2]}`): every leaf.
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      out[k] = mapLiterals(x, kind, ctx, `${path}.${k}`, collection)
    return out
  }
  if (kind === 'payload_template') {
    // A key, not an id: checked (the target must have it), written as it is.
    if (isKeyText(v)) ctx.ref(kind, String(v), path)
    return v
  }
  if (typeof v === 'string' && v.includes(',')) {
    const parts = v.split(',').map((x) => x.trim())
    if (parts.length > 1 && parts.every((p) => p && isLiteral(p)))
      return parts.map((p) => String(mapLiterals(p, kind, ctx, path, collection))).join(',')
  }
  if (!isLiteral(v)) return v
  const id = String(v).trim()
  const r = ctx.ref(kind, kind === 'record' ? `${collection}:${id}` : id, path)
  if (!r.ok) return v
  return typeof v === 'number' ? Number(r.value) : r.value
}

/** The kind a rule's field points at from the context collections; 'ambiguous' when they differ. */
function fieldKind(
  field: string,
  ctx: WalkCtx
): { kind: JsonKind | 'system'; collection: string } | 'ambiguous' | null {
  const hits = new Set<string>()
  for (const c of ctx.collections) {
    const r = ctx.rel.related(c, field)
    if (r) {
      hits.add(r)
      ctx.noteRelation?.(c, field, r)
    }
  }
  if (hits.size > 1) return 'ambiguous'
  const [collection] = [...hits]
  return collection ? { kind: kindOfCollection(collection), collection } : null
}

function mapRelated(
  v: unknown,
  field: string,
  ctx: WalkCtx,
  path: string
): { handled: boolean; value: unknown } {
  const fk = fieldKind(field, ctx)
  const anyLiteral = (x: unknown): boolean =>
    Array.isArray(x)
      ? x.some(anyLiteral)
      : x && typeof x === 'object'
        ? Object.values(x).some(anyLiteral)
        : isLiteral(x) || (typeof x === 'string' && x.split(',').every((p) => isLiteral(p.trim())))
  if (!fk) {
    // A relation on the SOURCE that is not one here (schema drift): the literal is the source's
    // record id, which means nothing here — refuse, never carry it as a number.
    if (anyLiteral(v) && ctx.collections.some((c) => ctx.sourceRelation?.(c, field))) {
      ctx.refuse(
        path,
        `compares ${field}, which is a relation on the source but not here; its value is a record id the Hub cannot map — align the field on both environments`
      )
      return { handled: true, value: v }
    }
    // Not a relation: a literal id-like value is a number only on a field the app knows is plain
    // in every collection it is read from. Anything else could be an id: refuse, never carry.
    const plain =
      ctx.collections.length > 0 && ctx.collections.every((c) => ctx.rel.isPlainField(c, field))
    if (!plain && !field.startsWith('$') && anyLiteral(v)) {
      ctx.refuse(
        path,
        ctx.collections.length
          ? `compares ${field}, which the Hub cannot find as a plain field of ${ctx.collections.join(', ')}; a literal value there may be an id it cannot map`
          : `compares ${field} with a literal value, and the Hub cannot tell which collection it is read from (a pipeline with no collection, or a query it cannot place)`
      )
      return { handled: true, value: v }
    }
    return { handled: false, value: v }
  }
  if (fk === 'ambiguous') {
    if (anyLiteral(v))
      ctx.refuse(
        path,
        `compares ${field}, which points at different collections in the collections this pipeline is bound to`
      )
    return { handled: true, value: v }
  }
  if (fk.kind === 'system') {
    if (anyLiteral(v))
      ctx.refuse(path, `names a ${fk.collection} row by id, which the Hub cannot match`)
    return { handled: true, value: v }
  }
  return { handled: true, value: mapLiterals(v, fk.kind, ctx, path, fk.collection) }
}

/**
 * The value with every reference mapped (or, in collect mode, recorded). `key` = the key the value
 * sits under (the column name at the top: `required_roles`, `hidden_for_roles` are lists).
 */
export function walkConfigJson(
  v: unknown,
  ctx: WalkCtx,
  path = '',
  key: string | null = null,
  depth = 0
): unknown {
  if (depth > 40) return v
  const k = key?.toLowerCase() ?? null
  const kind = k ? KEY_KINDS[k] : undefined
  if (Array.isArray(v)) {
    if (kind && v.every((x) => x == null || typeof x !== 'object'))
      return mapLiterals(v, kind, ctx, path, null)
    return v.map((x, i) => walkConfigJson(x, ctx, `${path}[${i}]`, key, depth + 1))
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const field = typeof o.field === 'string' ? o.field : typeof o.path === 'string' ? o.path : null
    const ruleShaped = field != null && Object.keys(o).some((x) => VALUE_KEYS.has(x))
    // A query names its own collection: a context query / expand / child writeback (`collection`),
    // a create_record action (`target_collection`), a junction filter (`junction`). Its fields and
    // its filter are read THERE, never in the pipeline's bound collection.
    const own =
      typeof o.junction === 'string'
        ? o.junction
        : typeof o.collection === 'string'
          ? o.collection
          : typeof o.target_collection === 'string'
            ? o.target_collection
            : null
    const here: WalkCtx = own ? { ...ctx, collections: [own] } : ctx
    const out: Record<string, unknown> = {}
    // A widget input bound to a fixed value: an id there cannot be told from a number.
    if (o.binding_type === 'static' && isLiteral(o.binding_value))
      ctx.refuse(
        join(path, 'binding_value'),
        `is a widget input fixed to ${String(o.binding_value).slice(0, 20)}, which may be a record id the Hub cannot map — bind it to a field, or set it on the target`
      )
    for (const [ck, x] of Object.entries(o)) {
      const p = join(path, ck)
      if (ruleShaped && VALUE_KEYS.has(ck)) {
        // An owner-group filter: `id_value` is the record, `value` only its shown label.
        if (ck !== 'id_value' && o.id_value != null) {
          out[ck] = x
          continue
        }
        const r = mapRelated(x, field as string, here, p)
        if (r.handled) {
          out[ck] = r.value
          continue
        }
      }
      // `{column: value}` maps read in this query's collection: a query filter, a writeback set.
      if ((ck === 'filter' || ck === 'set') && x && typeof x === 'object' && !Array.isArray(x)) {
        out[ck] = walkFieldMap(x, here, p)
        continue
      }
      // `roles: [{id, name}]`: the id of an object under a reference key IS that reference.
      if (kind && ck === 'id' && isLiteral(x)) {
        out[ck] = mapLiterals(x, kind, ctx, p, null)
        continue
      }
      if ((Array.isArray(x) || (x && typeof x === 'object')) && ctx.rel.isCollection(ck)) {
        out[ck] = walkConfigJson(x, { ...ctx, collections: [ck] }, p, ck, depth + 1)
        continue
      }
      out[ck] = walkConfigJson(x, here, p, ck, depth + 1)
    }
    return out
  }
  if (v == null || typeof v === 'boolean') return v
  if (kind) return mapLiterals(v, kind, ctx, path, null)
  if (k && LOCAL_ID_KEYS.has(k)) return v
  if (isUuidText(v)) {
    ctx.refuse(path, `holds an id (${String(v).slice(0, 8)}…) the Hub cannot map to the target`)
    return v
  }
  if (k && RAW_ID_KEY.test(k) && isLiteral(v)) {
    ctx.refuse(
      path,
      `holds a literal id (${String(v).slice(0, 20)}) the Hub cannot map to the target`
    )
    return v
  }
  return v
}

/** `{field: value}` (a form's default values): each value through its field's relation. */
export function walkFieldMap(v: unknown, ctx: WalkCtx, path: string): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return walkConfigJson(v, ctx, path)
  const out: Record<string, unknown> = {}
  for (const [f, x] of Object.entries(v as Record<string, unknown>)) {
    const p = join(path, f)
    const r = mapRelated(x, f, ctx, p)
    out[f] = r.handled ? r.value : walkConfigJson(x, ctx, p, f)
  }
  return out
}

// ── readable plan: a JSON column's change, path by path ──────────────────────

export interface PathChange {
  path: string
  now: unknown
  after: unknown
}

const parseMaybe = (v: unknown): unknown => {
  if (typeof v !== 'string') return v
  const t = v.trim()
  if (!(t.startsWith('{') || t.startsWith('['))) return v
  try {
    return JSON.parse(t)
  } catch {
    return v
  }
}

/** Pure: the leaf paths that differ between two JSON values (≤ `limit`, `more` counts the rest). */
export function jsonPathDiff(
  a: unknown,
  b: unknown,
  limit = 12
): { changes: PathChange[]; more: number } | null {
  const x = parseMaybe(a)
  const y = parseMaybe(b)
  const isObj = (v: unknown) => !!v && typeof v === 'object'
  if (!isObj(x) && !isObj(y)) return null
  const changes: PathChange[] = []
  let more = 0
  const leaf = (v: unknown) => (isObj(v) ? JSON.stringify(v) : (v ?? null))
  const walk = (p: unknown, q: unknown, path: string, depth: number) => {
    if (JSON.stringify(p) === JSON.stringify(q)) return
    if (depth < 8 && isObj(p) && isObj(q) && Array.isArray(p) === Array.isArray(q)) {
      const keys = new Set([...Object.keys(p as object), ...Object.keys(q as object)])
      for (const k of keys) {
        const sub = Array.isArray(p) ? `${path}[${k}]` : path ? `${path}.${k}` : k
        walk((p as Record<string, unknown>)[k], (q as Record<string, unknown>)[k], sub, depth + 1)
      }
      return
    }
    if (changes.length < limit)
      changes.push({ path: path || '(whole value)', now: leaf(p), after: leaf(q) })
    else more++
  }
  walk(x, y, '', 0)
  return { changes, more }
}
