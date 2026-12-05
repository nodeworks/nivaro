import type { CMSField, CMSRelation, User } from '../../types.js'
import { getFields, getRelations } from '../collections.js'
import { partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import {
  PARTNER_IDENT_RE as IDENT_RE,
  PARTNER_MAY_RANK as MAY_RANK,
  type PartnerCaller,
  type PartnerCollectionView
} from './types.js'
import { partnerMayOn, partnerParentCollection, partnerWallOf } from './wall.js'

/**
 * The partner field view (docs/superpowers/specs/2026-12-04-partner-workspaces-design.md): a
 * partner reads only `readable` (+ id), writes only `writable`, filters and sorts only on
 * `filterable` (+ id), never through a relation (a dotted path, a nested relational filter) and
 * never with aggregate / groupBy / search / deep. Every refusal is one fixed PartnerRefusal code
 * whose message names no field: a hidden field must not be told apart from a missing one.
 */

const OPERATOR_RE = /^_[A-Za-z_]{1,32}$/
const MAX_FILTER_DEPTH = 16
const MAX_FILTER_NODES = 500

const invalid = () => new PartnerRefusal('INVALID')
const absent = (v: unknown) => v === undefined || v === null || v === ''

/**
 * The field view that applies to `user` on `collection`: null = an internal caller (no view
 * applies); 'deny' = a partner with no view of it, a denied caller, or a failed read.
 */
export async function partnerFieldViewOf(
  user: Pick<User, 'id'>,
  collection: string
): Promise<PartnerCollectionView | null | 'deny'> {
  try {
    const wall = await partnerWallOf(user)
    if (wall.kind === 'internal') return null
    if (wall.kind === 'deny') return 'deny'
    return (await partnerViewFor(wall.caller.workspaceId, collection)) ?? 'deny'
  } catch {
    return 'deny'
  }
}

/** The fields a partner may read: readable ∪ id. */
export function partnerReadableFields(view: PartnerCollectionView): string[] {
  return view.readable.includes('id') ? [...view.readable] : ['id', ...view.readable]
}

/**
 * Throws NOT_ALLOWED for any key outside `writable`, and ALWAYS for the view's owner and parent
 * fields (whatever `writable` says, in any letter case): a partner never moves a row to another
 * organisation or under another parent. The message names no field.
 */
export function assertPartnerWriteKeys(view: PartnerCollectionView, keys: string[]): void {
  const locked = [view.ownerField, view.parentField]
    .filter((f): f is string => !!f)
    .map((f) => f.toLowerCase())
  for (const k of keys)
    if (!view.writable.includes(k) || locked.includes(String(k).toLowerCase()))
      throw new PartnerRefusal('NOT_ALLOWED')
}

/**
 * Throws INVALID for: a filter or sort on a field outside `filterable` (id is always allowed) or
 * in `refused` (see partnerProbeFields; runtime callers use assertPartnerQuery),
 * anywhere in nested `_and` / `_or`; any dotted path or nested relational filter; aggregate,
 * groupBy, deep or search; `fields` outside readable or carrying `*` or a dot.
 */
export function assertPartnerQueryFields(
  view: PartnerCollectionView,
  q: PartnerQueryInput,
  /** Lower-case names never filtered or sorted on, even when listed filterable
   *  (partnerProbeFields: the share field and links to collections the workspace hides). */
  refused: ReadonlySet<string> = new Set()
): void {
  if (!absent(q.aggregate) || !absent(q.groupBy) || !absent(q.deep) || !absent(q.search))
    throw invalid()

  const filterable = new Set(
    ['id', ...view.filterable].filter((f) => f === 'id' || !refused.has(f.toLowerCase()))
  )
  const readable = new Set(partnerReadableFields(view))

  if (!absent(q.fields))
    for (const f of nameList(q.fields)) {
      if (f.includes('*') || f.includes('.') || !IDENT_RE.test(f) || !readable.has(f))
        throw invalid()
    }

  if (!absent(q.sort))
    for (const s of nameList(q.sort)) {
      const f = s.startsWith('-') ? s.slice(1) : s
      if (!IDENT_RE.test(f) || !filterable.has(f)) throw invalid()
    }

  if (!absent(q.filter)) {
    let filter = q.filter
    if (typeof filter === 'string') {
      try {
        filter = JSON.parse(filter)
      } catch {
        throw invalid()
      }
    }
    const budget = { nodes: 0 }
    walkFilter(filter, filterable, 0, budget)
  }
}

export type PartnerQueryInput = {
  filter?: unknown
  sort?: unknown
  fields?: unknown
  search?: unknown
  aggregate?: unknown
  groupBy?: unknown
  deep?: unknown
}

/**
 * The fields of `view` a partner may never filter or sort on, whatever `filterable` says (lower
 * case): a filter or sort on a link is a probe of the row it points at, even when the link's
 * VALUE is nulled on the way out (items.ts nullPartnerHiddenLinks). So:
 *  - the share field (an `_eq` on another organisation's item says which rows name it);
 *  - every filterable many-to-one whose target collection has no view in the caller's workspace
 *    (an `_eq` would confirm a hidden row's id), and every many-to-any (its target cannot be told).
 * A link to a collection the workspace has a view of stays allowed (the wall judges that side).
 * Metadata or config that cannot be read = BUSY (never a guess).
 */
export async function partnerProbeFields(view: PartnerCollectionView): Promise<Set<string>> {
  const out = new Set<string>()
  if (view.shareField) out.add(view.shareField.toLowerCase())
  const candidates = new Set(view.filterable.map((f) => f.toLowerCase()))
  candidates.delete('id')
  if (candidates.size === 0) return out
  try {
    const rels = await getRelations(view.collection)
    for (const rel of rels) {
      if (String(rel.many_collection).toLowerCase() !== view.collection.toLowerCase()) continue
      const field = String(rel.many_field ?? '').toLowerCase()
      if (!field || !candidates.has(field) || out.has(field)) continue
      const target = rel.one_collection
      if (!target) {
        out.add(field)
        continue
      }
      if (target.toLowerCase() === view.collection.toLowerCase()) continue
      if (!(await partnerViewFor(view.workspaceId, target))) out.add(field)
    }
  } catch {
    throw new PartnerRefusal('BUSY')
  }
  return out
}

/** assertPartnerQueryFields with the link-probe fields (partnerProbeFields) refused too: the
 *  check every partner list read runs (routes/partner/records.ts, items.ts readItems). */
export async function assertPartnerQuery(
  view: PartnerCollectionView,
  q: PartnerQueryInput
): Promise<void> {
  // The cheap checks first: a query that is refused anyway reads no metadata.
  assertPartnerQueryFields(view, q)
  if (absent(q.filter) && absent(q.sort)) return
  assertPartnerQueryFields(view, q, await partnerProbeFields(view))
}

/**
 * The values a partner create stores: refused unless the view allows creating child rows; the
 * owner field is always the caller's organisation (a body value for it is dropped); every other
 * key must be writable (the parent field may be sent); the parent field must name a row of the
 * parent collection the organisation holds at least `reply` on, else NOT_FOUND.
 */
export async function partnerCreateValues(
  caller: PartnerCaller,
  view: PartnerCollectionView,
  data: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (!view.mayCreate || !view.ownerField || !view.parentField)
    throw new PartnerRefusal('NOT_ALLOWED')
  const owner = view.ownerField
  const parentField = view.parentField
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data ?? {})) {
    if (k.toLowerCase() === owner.toLowerCase()) continue
    if (k !== parentField && !view.writable.includes(k)) throw new PartnerRefusal('NOT_ALLOWED')
    out[k] = v
  }
  out[owner] = caller.orgItemId

  const parentId = data?.[parentField]
  if ((typeof parentId !== 'string' && typeof parentId !== 'number') || String(parentId) === '')
    throw new PartnerRefusal('NOT_FOUND')
  const parentCollection = await partnerParentCollection(view).catch(() => null)
  if (!parentCollection) throw new PartnerRefusal('NOT_FOUND')
  const may = await partnerMayOn(caller, parentCollection, parentId).catch(() => null)
  if (!may || MAY_RANK[may] < MAY_RANK.reply) throw new PartnerRefusal('NOT_FOUND')
  return out
}

/** `special` flags that mark a field holding no column of its own (a relation list, a group…). */
const ALIAS_SPECIALS = new Set(['alias', 'o2m', 'm2m', 'm2a', 'files', 'translations', 'no-data'])

/** A field the schema marks as a many-to-one link: `special` m2o (array or a legacy comma list),
 *  or an m2o interface (`m2o`, `select-dropdown-m2o`, `relation-m2o`, any `*-m2o` /
 *  many-to-one). */
function looksLikeM2o(meta: CMSField): boolean {
  const raw = meta.special as unknown
  const specials = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  if (specials.some((s) => String(s).trim().toLowerCase() === 'm2o')) return true
  const iface = String(meta.interface ?? '').toLowerCase()
  return /(^|-)m2o($|-)/.test(iface) || iface.includes('many-to-one')
}

const isWriteScalar = (v: unknown) =>
  v === null ||
  typeof v === 'string' ||
  typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v))

/**
 * Judges the VALUES of a partner write (create or update), after the keys passed
 * assertPartnerWriteKeys / partnerCreateValues. Pass the values the write stores, without the
 * owner field core sets. Refuses:
 *  - any value that is not a scalar (string, finite number, boolean, null): INVALID — a nested
 *    object or array is a nested relational write into another collection;
 *  - the view's sharing field: NOT_ALLOWED (who a record is shared with is never a partner's);
 *  - an alias / O2M / M2M / M2A field (no column of its own): NOT_ALLOWED;
 *  - an M2O value naming a row of its target collection the caller's organisation cannot see
 *    (no view of the target in the workspace, or the wall hides it): NOT_FOUND. Null clears it.
 * A failed metadata read answers BUSY. No message names a field.
 */
export async function assertPartnerWriteValues(
  caller: PartnerCaller,
  view: PartnerCollectionView,
  data: Record<string, unknown>
): Promise<void> {
  const entries = Object.entries(data ?? {})
  for (const [, v] of entries) if (!isWriteScalar(v)) throw invalid()
  const share = view.shareField?.toLowerCase() ?? null
  for (const [k] of entries)
    if (share && k.toLowerCase() === share) throw new PartnerRefusal('NOT_ALLOWED')
  if (!entries.length) return

  let rels: CMSRelation[]
  let fields: CMSField[]
  try {
    ;[rels, fields] = await Promise.all([getRelations(view.collection), getFields(view.collection)])
  } catch {
    throw new PartnerRefusal('BUSY')
  }
  const same = (a: unknown, b: unknown) =>
    a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase()

  for (const [k, v] of entries) {
    const meta = fields.find((f) => same(f.field, k))
    if (
      meta &&
      (same(meta.type, 'alias') ||
        (meta.special ?? []).some((s) => ALIAS_SPECIALS.has(String(s).toLowerCase())))
    )
      throw new PartnerRefusal('NOT_ALLOWED')
    // This collection on the "one" side: an O2M / M2M alias named `k`.
    if (rels.some((r) => same(r.one_collection, view.collection) && same(r.one_field, k)))
      throw new PartnerRefusal('NOT_ALLOWED')
    const own = rels.filter(
      (r) => same(r.many_collection, view.collection) && same(r.many_field, k)
    )
    // A column marked as a link (special m2o or an m2o interface) whose relation row is missing:
    // the target-visibility check below cannot run, so refuse (fail closed), never a free write.
    if (!own.length && meta && looksLikeM2o(meta)) throw new PartnerRefusal('NOT_ALLOWED')
    if (!own.length) continue
    const m2o = own.find((r) => !!r.one_collection && !r.one_collection_field)
    // M2A (any-collection link) or anything else that is not a plain M2O.
    if (!m2o || own.length > 1) throw new PartnerRefusal('NOT_ALLOWED')
    if (v === null) continue
    if (typeof v !== 'string' && typeof v !== 'number') throw invalid()
    const target = String(m2o.one_collection)
    let targetView: PartnerCollectionView | null
    try {
      targetView = await partnerViewFor(caller.workspaceId, target)
    } catch {
      throw new PartnerRefusal('BUSY')
    }
    if (!targetView) throw new PartnerRefusal('NOT_FOUND')
    const may = await partnerMayOn(caller, targetView.collection, v).catch(() => null)
    if (!may || MAY_RANK[may] < MAY_RANK.read) throw new PartnerRefusal('NOT_FOUND')
  }
}

// ─── helpers ──────────────────────────────────────────────────────────────────

/** A comma list or an array of strings, trimmed, empties dropped; anything else = INVALID. */
function nameList(raw: unknown): string[] {
  const parts =
    typeof raw === 'string'
      ? raw.split(',')
      : Array.isArray(raw) && raw.every((x) => typeof x === 'string')
        ? (raw as string[])
        : null
  if (!parts) throw invalid()
  return parts.map((p) => p.trim()).filter((p) => p !== '')
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const isScalar = (v: unknown) =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

/** One filter node: `_and` / `_or` lists, or `<filterable field>: { _op: scalar | scalar[] }`. */
function walkFilter(
  node: unknown,
  filterable: Set<string>,
  depth: number,
  budget: { nodes: number }
): void {
  if (depth > MAX_FILTER_DEPTH || ++budget.nodes > MAX_FILTER_NODES) throw invalid()
  if (!isPlainObject(node)) throw invalid()
  for (const [key, value] of Object.entries(node)) {
    if (key === '_and' || key === '_or') {
      if (!Array.isArray(value)) throw invalid()
      for (const child of value) walkFilter(child, filterable, depth + 1, budget)
      continue
    }
    if (!IDENT_RE.test(key) || !filterable.has(key)) throw invalid()
    if (!isPlainObject(value)) throw invalid()
    for (const [op, operand] of Object.entries(value)) {
      if (!OPERATOR_RE.test(op)) throw invalid()
      if (isScalar(operand)) continue
      if (Array.isArray(operand) && operand.every(isScalar)) continue
      throw invalid()
    }
  }
}
