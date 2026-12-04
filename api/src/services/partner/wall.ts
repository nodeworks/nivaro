import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { castText, qi } from '../../db/sql-dialect.js'
import type { CMSRelation, User } from '../../types.js'
import { getPhysicalColumns, getRelations } from '../collections.js'
import { partnerAccountState } from '../partner-accounts.js'
import { partnerConfig, partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import { partnerCallerOf } from './membership.js'
import type {
  PartnerCaller,
  PartnerCollectionView,
  PartnerMay,
  PartnerWall,
  PartnerWorkspaceConfig
} from './types.js'

/**
 * The partner wall (docs/superpowers/specs/2026-12-04-partner-workspaces-design.md, "The wall"):
 * who is a partner caller, and the SQL that keeps a partner caller to the rows shared with their
 * organisation.
 *
 * A row of a SHARED collection (a view with no owner/parent field) is visible to an organisation
 * when the view's sharing field names it (M2O to the org collection, or M2M through a junction
 * whose far leg points at the org collection) OR an unexpired nivaro_partner_shares row exists.
 * A row of a CHILD collection (owner_field + parent_field) is visible when its owner field names
 * the organisation AND its parent row is visible by the shared rule (one level: a parent that is
 * itself a child collection shows nothing).
 *
 * Fail closed, always: no view, a field that is not a live column, a relation that no longer
 * points at the org collection, a junction that does not exist, an identifier that is not a plain
 * name, a failed read = `1=0` (that branch, or the whole predicate). Values only ever ride as
 * bindings; identifiers come from config checked against live metadata.
 *
 * `update` keeps rows the organisation may edit (an `edit` share; the sharing field only when the
 * view's share_field_may is `edit`; own child rows always). `delete` is never allowed a partner.
 */

/** The id of every preview user (a synthetic partner caller staff use to see what an org sees). */
export const PARTNER_PREVIEW_USER_ID = '00000000-0000-4000-8000-0000000000ae'

type Clause = { sql: string; bindings: unknown[] }
type WallAction = 'read' | 'update' | 'delete'

const DENY: Clause = { sql: '1=0', bindings: [] }
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAY_RANK: Record<PartnerMay, number> = { read: 1, reply: 2, edit: 3 }

const lower = (v: unknown) => String(v ?? '').toLowerCase()
const eq = (a: unknown, b: unknown) => a != null && b != null && lower(a) === lower(b)

/** A request's answers (per user id), so one request asks once. */
const perRequest = new WeakMap<object, Map<string, Promise<PartnerWall>>>()
/** Preview users this process made → the caller they stand for. Never persisted, never a session. */
const previewCallers = new WeakMap<object, PartnerCaller>()

// ─── who is asking ────────────────────────────────────────────────────────────

/**
 * How the wall sees `user`:
 *  - no user, or not a partner account (`partnerAccountState` null, stale-if-error) = internal;
 *  - a preview user = its stored caller (no lookup); a copy of one (not registered) = deny;
 *  - 'unknown' (a failed check), any state but 'active', no caller, a caller lookup that throws,
 *    a failed config read or a caller whose workspace is not configured = deny;
 *  - else partner.
 * Memoised per request object when `req` is passed.
 */
export function partnerWallOf(
  user: Pick<User, 'id'> | null | undefined,
  req?: object
): Promise<PartnerWall> {
  if (!req) return resolveWall(user)
  const key = String(user?.id ?? '')
  let byUser = perRequest.get(req)
  if (!byUser) {
    byUser = new Map()
    perRequest.set(req, byUser)
  }
  const hit = byUser.get(key)
  if (hit) return hit
  const p = resolveWall(user)
  byUser.set(key, p)
  return p
}

async function resolveWall(user: Pick<User, 'id'> | null | undefined): Promise<PartnerWall> {
  if (user && typeof user === 'object') {
    const preview = previewCallers.get(user)
    if (preview) return { kind: 'partner', caller: preview }
  }
  if (!user || user.id == null || String(user.id) === '') return { kind: 'internal' }
  const id = String(user.id)
  // The preview id never belongs to a real account: an unregistered object carrying it is a copy
  // of a preview user, and must never read as internal.
  if (lower(id) === PARTNER_PREVIEW_USER_ID) return { kind: 'deny' }
  try {
    const state = await partnerAccountState(id, { onError: 'stale' })
    if (state === null) return { kind: 'internal' }
    if (state !== 'active') return { kind: 'deny' }
    const caller = await partnerCallerOf(id)
    if (!caller?.orgId || !caller.orgItemId || !caller.workspaceId) return { kind: 'deny' }
    const cfg = await partnerConfig()
    if (!cfg.workspaces.has(lower(caller.workspaceId))) return { kind: 'deny' }
    return { kind: 'partner', caller }
  } catch {
    return { kind: 'deny' }
  }
}

// ─── the wall on a query ──────────────────────────────────────────────────────

/** Adds the wall to `q` for `user`: nothing for an internal caller, `1=0` for a denied one. */
export async function applyPartnerWall(
  q: Knex.QueryBuilder,
  collection: string,
  user: Pick<User, 'id'>,
  action: WallAction,
  opts: { idExpr?: string } = {}
): Promise<void> {
  const wall = await partnerWallOf(user)
  if (wall.kind === 'internal') return
  if (wall.kind === 'deny') {
    q.whereRaw('1=0')
    return
  }
  let idExpr = opts.idExpr
  if (!idExpr) {
    if (!IDENT_RE.test(collection)) {
      q.whereRaw('1=0')
      return
    }
    idExpr = `${qi(db, collection)}.${qi(db, 'id')}`
  }
  const built = await partnerWallSql(wall.caller, collection, idExpr, action)
  q.whereRaw(built.sql, built.bindings as Knex.RawBinding[])
}

/** The wall predicate on `idExpr` (the outer row's id, e.g. `"orders"."id"`, `t.[id]`). */
export async function partnerWallSql(
  caller: PartnerCaller,
  collection: string,
  idExpr: string,
  action: WallAction
): Promise<Clause> {
  try {
    if (action === 'delete') return DENY
    if (action !== 'read' && action !== 'update') return DENY
    const ctx = await wallContext(caller, collection)
    if (!ctx) return DENY
    if (isChild(ctx.view)) return (await childClause(caller, ctx, idExpr)) ?? DENY
    return await sharedClause(caller, ctx, idExpr, action)
  } catch {
    return DENY
  }
}

/**
 * The highest `may` `caller`'s organisation holds on one row: null = not visible. An own child
 * row (under a visible parent) is `edit`.
 */
export async function partnerMayOn(
  caller: PartnerCaller,
  collection: string,
  id: string | number
): Promise<PartnerMay | null> {
  try {
    if (id == null || String(id) === '') return null
    const ctx = await wallContext(caller, collection)
    if (!ctx) return null
    const idExpr = `${qi(db, ctx.collection)}.${qi(db, 'id')}`
    const one = (clause: Clause) =>
      db(ctx.collection)
        .where(`${ctx.collection}.id`, id)
        .whereRaw(clause.sql, clause.bindings as Knex.RawBinding[])
        .first(`${ctx.collection}.id`)

    if (isChild(ctx.view)) {
      const clause = await childClause(caller, ctx, idExpr)
      return clause && (await one(clause)) ? 'edit' : null
    }

    let best: PartnerMay | null = null
    const field = await fieldClause(caller, ctx, idExpr)
    if (field && (await one(field))) best = ctx.view.shareFieldMay
    const rowId = `pw_r.${qi(db, 'id')}`
    const rows = (await db('nivaro_partner_shares as pw_s')
      .select('pw_s.may')
      .where('pw_s.collection', ctx.collection)
      .where('pw_s.org_id', caller.orgId)
      .where((w) => w.whereNull('pw_s.expires_at').orWhere('pw_s.expires_at', '>', new Date()))
      .whereRaw(
        `EXISTS (SELECT 1 FROM ${qi(db, ctx.collection)} pw_r WHERE ${rowId} = ? AND pw_s.item = ${castText(db, rowId, 64)})`,
        [id as Knex.RawBinding]
      )) as Array<{ may: unknown }>
    for (const r of rows) {
      const may: PartnerMay = r.may === 'edit' || r.may === 'reply' ? r.may : 'read'
      if (!best || MAY_RANK[may] > MAY_RANK[best]) best = may
    }
    return best
  } catch {
    return null
  }
}

/** The collection a child view's parent field points at; null when that cannot be told. */
export async function partnerParentCollection(view: PartnerCollectionView): Promise<string | null> {
  if (!view.parentField || !IDENT_RE.test(view.collection)) return null
  const rel = m2oOf(await getRelations(view.collection), view.collection, view.parentField)
  return rel?.one_collection && IDENT_RE.test(rel.one_collection) ? rel.one_collection : null
}

// ─── preview users ────────────────────────────────────────────────────────────

/**
 * A synthetic user that reads as a partner of `orgId` (staff preview): role = the workspace's
 * partner role. Registered in this process only; never persisted, never a session.
 */
export async function partnerPreviewUser(orgId: string): Promise<User> {
  const cfg = await partnerConfig()
  if (cfg.workspaces.size === 0 || !orgId) throw new PartnerRefusal('NOT_FOUND')
  const org = (await db('nivaro_partner_orgs')
    .where('id', String(orgId))
    .first('id', 'workspace_id', 'linked_item')) as
    | { id: unknown; workspace_id: unknown; linked_item: unknown }
    | undefined
  const ws = org ? cfg.workspaces.get(lower(org.workspace_id)) : undefined
  if (!org || !ws || org.linked_item == null || String(org.linked_item) === '')
    throw new PartnerRefusal('NOT_FOUND')
  const now = new Date()
  const user: User = {
    id: PARTNER_PREVIEW_USER_ID,
    first_name: 'Partner',
    last_name: 'preview',
    email: '',
    external_id: null,
    role: ws.partnerRole,
    status: 'active',
    static_token: null,
    last_access: null,
    last_page: null,
    preferences: null,
    current_workspace: ws.workspaceId,
    manager_id: null,
    delegate_id: null,
    delegate_expires_at: null,
    is_out_of_office: false,
    created_at: now,
    updated_at: now
  }
  previewCallers.set(user, {
    userId: PARTNER_PREVIEW_USER_ID,
    orgId: String(org.id),
    orgItemId: String(org.linked_item),
    workspaceId: ws.workspaceId,
    isOrgAdmin: false
  })
  return user
}

/** Whether `user` is a preview user this process made (a copy of one is not). */
export function isPartnerPreviewUser(user: unknown): boolean {
  return !!user && typeof user === 'object' && previewCallers.has(user)
}

// ─── building blocks ──────────────────────────────────────────────────────────

type WallContext = {
  collection: string
  view: PartnerCollectionView
  ws: PartnerWorkspaceConfig
}

const isChild = (view: PartnerCollectionView) => !!(view.ownerField || view.parentField)

async function wallContext(caller: PartnerCaller, collection: string): Promise<WallContext | null> {
  if (!caller?.orgId || !caller.orgItemId || !caller.workspaceId) return null
  if (!IDENT_RE.test(String(collection ?? ''))) return null
  const cfg = await partnerConfig()
  const ws = cfg.workspaces.get(lower(caller.workspaceId))
  if (!ws || !IDENT_RE.test(ws.orgCollection)) return null
  const view = await partnerViewFor(caller.workspaceId, collection)
  if (!view) return null
  return { collection, view, ws }
}

/** The M2O relation `collection.field` (not polymorphic). */
function m2oOf(rels: CMSRelation[], collection: string, field: string): CMSRelation | undefined {
  return rels.find(
    (r) =>
      eq(r.many_collection, collection) &&
      eq(r.many_field, field) &&
      !!r.one_collection &&
      !r.one_collection_field
  )
}

/** `idExpr` with its id column swapped for `column` (`"t"."id"` → `"t"."owner"`). */
function besideId(idExpr: string, column: string): string {
  const id = qi(db, 'id')
  const col = qi(db, column)
  if (idExpr === id || idExpr === 'id') return col
  for (const suffix of [`.${id}`, '.id'])
    if (idExpr.endsWith(suffix) && idExpr.length > suffix.length)
      return `${idExpr.slice(0, -suffix.length)}.${col}`
  throw new Error('partner wall: the id expression does not name an id column')
}

/** Lower-cased live columns of `table`; throws when they cannot be read (= 1=0). */
async function liveColumns(table: string): Promise<Set<string>> {
  const cols = await getPhysicalColumns(table)
  if (!cols) throw new Error('partner wall: table columns unreadable')
  return cols
}

/** The sharing-field branch of a shared view; null = no field branch (none, or broken). */
async function fieldClause(
  caller: PartnerCaller,
  ctx: WallContext,
  idExpr: string
): Promise<Clause | null> {
  const field = ctx.view.shareField
  if (!field || !IDENT_RE.test(field)) return null
  const [cols, rels] = await Promise.all([
    liveColumns(ctx.collection),
    getRelations(ctx.collection)
  ])
  if (cols.has(field.toLowerCase())) {
    // M2O: the column names the organisation's item.
    const rel = m2oOf(rels, ctx.collection, field)
    if (!rel || !eq(rel.one_collection, ctx.ws.orgCollection)) return null
    return { sql: `${besideId(idExpr, field)} = ?`, bindings: [caller.orgItemId] }
  }
  // M2M: a junction row pairs the record with the organisation's item.
  const rel = rels.find(
    (r) =>
      eq(r.one_collection, ctx.collection) && eq(r.one_field, field) && r.junction_field != null
  )
  if (!rel) return null
  const junction = rel.many_collection
  const parentFk = rel.many_field
  const orgFk = rel.junction_field as string
  if (![junction, parentFk, orgFk].every((x) => IDENT_RE.test(String(x ?? '')))) return null
  const far = m2oOf(rels, junction, orgFk)
  if (!far || !eq(far.one_collection, ctx.ws.orgCollection)) return null
  const jcols = await getPhysicalColumns(junction)
  if (!jcols?.has(parentFk.toLowerCase()) || !jcols.has(orgFk.toLowerCase())) return null
  return {
    sql: `EXISTS (SELECT 1 FROM ${qi(db, junction)} pw_j WHERE pw_j.${qi(db, parentFk)} = ${idExpr} AND pw_j.${qi(db, orgFk)} = ?)`,
    bindings: [caller.orgItemId]
  }
}

/** The share-row branch: an unexpired nivaro_partner_shares row for this org (edit only on update). */
function shareRowClause(
  caller: PartnerCaller,
  collection: string,
  idExpr: string,
  action: 'read' | 'update'
): Clause {
  const bindings: unknown[] = [collection, caller.orgId, new Date()]
  let sql =
    `EXISTS (SELECT 1 FROM ${qi(db, 'nivaro_partner_shares')} pw_s` +
    ` WHERE pw_s.${qi(db, 'collection')} = ?` +
    ` AND pw_s.${qi(db, 'item')} = ${castText(db, idExpr, 64)}` +
    ` AND pw_s.${qi(db, 'org_id')} = ?` +
    ` AND (pw_s.${qi(db, 'expires_at')} IS NULL OR pw_s.${qi(db, 'expires_at')} > ?)`
  if (action === 'update') {
    sql += ` AND pw_s.${qi(db, 'may')} = ?`
    bindings.push('edit')
  }
  return { sql: `${sql})`, bindings }
}

/** Rule 2: the sharing field names my org OR an unexpired share row exists. */
async function sharedClause(
  caller: PartnerCaller,
  ctx: WallContext,
  idExpr: string,
  action: 'read' | 'update'
): Promise<Clause> {
  besideId(idExpr, 'id') // the id expression must name an id column (throws = 1=0)
  const parts: Clause[] = []
  if (action === 'read' || ctx.view.shareFieldMay === 'edit') {
    const field = await fieldClause(caller, ctx, idExpr)
    if (field) parts.push(field)
  }
  parts.push(shareRowClause(caller, ctx.collection, idExpr, action))
  return {
    sql: `(${parts.map((p) => `(${p.sql})`).join(' OR ')})`,
    bindings: parts.flatMap((p) => p.bindings)
  }
}

/** Rule 3: owner field = my org AND the parent row is visible by rule 2. Null = 1=0. */
async function childClause(
  caller: PartnerCaller,
  ctx: WallContext,
  idExpr: string
): Promise<Clause | null> {
  const { ownerField, parentField } = ctx.view
  if (!ownerField || !parentField || !IDENT_RE.test(ownerField) || !IDENT_RE.test(parentField))
    return null
  const [cols, rels] = await Promise.all([
    liveColumns(ctx.collection),
    getRelations(ctx.collection)
  ])
  if (!cols.has(ownerField.toLowerCase()) || !cols.has(parentField.toLowerCase())) return null
  const owner = m2oOf(rels, ctx.collection, ownerField)
  if (!owner || !eq(owner.one_collection, ctx.ws.orgCollection)) return null
  const parentRel = m2oOf(rels, ctx.collection, parentField)
  const parent = parentRel?.one_collection
  if (!parent || !IDENT_RE.test(parent)) return null
  const parentView = await partnerViewFor(caller.workspaceId, parent)
  if (!parentView || isChild(parentView)) return null
  const parentCols = await liveColumns(parent)
  if (!parentCols.has('id')) return null
  const parentId = `pw_p.${qi(db, 'id')}`
  const visible = await sharedClause(
    caller,
    { collection: parent, view: parentView, ws: ctx.ws },
    parentId,
    'read'
  )
  return {
    sql:
      `(${besideId(idExpr, ownerField)} = ? AND EXISTS (SELECT 1 FROM ${qi(db, parent)} pw_p` +
      ` WHERE ${parentId} = ${besideId(idExpr, parentField)} AND ${visible.sql}))`,
    bindings: [caller.orgItemId, ...visible.bindings]
  }
}
