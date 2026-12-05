import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { castText, qi } from '../../db/sql-dialect.js'
import type { CMSRelation, User } from '../../types.js'
import { appMap } from '../app-state.js'
import { getRelations, metadataGeneration } from '../collections.js'
import { partnerAccountState } from '../partner-accounts.js'
import { partnerConfig, partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import { partnerCallerOf } from './membership.js'
import { partnerItemKey } from './shares.js'
import {
  PARTNER_IDENT_RE as IDENT_RE,
  PARTNER_MAY_RANK as MAY_RANK,
  type PartnerCaller,
  type PartnerCollectionView,
  type PartnerMay,
  type PartnerWall,
  type PartnerWorkspaceConfig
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
const LIVE_COLUMNS_TTL_MS = 60_000

const lower = (v: unknown) => String(v ?? '').toLowerCase()
const eq = (a: unknown, b: unknown) => a != null && b != null && lower(a) === lower(b)

/** A request's answers (per user id), so one request asks once. Preview users are never kept
 *  here: they share one id across organisations. */
const perRequest = new WeakMap<object, Map<string, Promise<PartnerWall>>>()
/** Preview users this process made → the caller they stand for. Never persisted, never a session. */
const previewCallers = new WeakMap<object, PartnerCaller>()
/** table → its live columns (lower-cased name → the spelling the database uses), per app. */
const liveColumnCache = appMap<string, { at: number; gen: number; cols: Map<string, string> }>()

// ─── who is asking ────────────────────────────────────────────────────────────

/**
 * How the wall sees `user`:
 *  - no user, or not a partner account (`partnerAccountState` null, stale-if-error) = internal;
 *  - a preview user = its stored caller (no lookup); a copy of one (not registered) = deny;
 *  - 'unknown' (a failed check), any state but 'active', no caller, a caller lookup that throws,
 *    a failed config read or a caller whose workspace is not configured = deny;
 *  - else partner.
 * Memoised per request object when `req` is passed (never for a preview user: every preview
 * user carries the same id, whatever organisation it stands for).
 */
export function partnerWallOf(
  user: Pick<User, 'id'> | null | undefined,
  req?: object
): Promise<PartnerWall> {
  if (!req || isPartnerPreviewUser(user) || lower(user?.id) === PARTNER_PREVIEW_USER_ID)
    return resolveWall(user)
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
    const qualifier = partnerIdQualifier(idExpr)
    if (!qualifier) return DENY
    const id = `${qualifier}.${qi(db, 'id')}`
    const ctx = await wallContext(caller, collection)
    if (!ctx) return DENY
    if (isChild(ctx.view)) return (await childClause(caller, ctx, id)) ?? DENY
    return await sharedClause(caller, ctx, id, action)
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

/** The most ids partnerMayOnMany judges in one call. */
export const PARTNER_MAY_MANY_MAX = 500

/**
 * partnerMayOn for a list, in ONE query: which of `ids` `caller`'s organisation sees now, with
 * the highest `may` it holds on each (the sharing field = the view's share_field_may, an
 * unexpired share row = its may, an own child row under a visible parent = edit). Keyed by the
 * id as asked (a uuid asked in another case still matches its row). Not visible, no view, more
 * than PARTNER_MAY_MANY_MAX ids, or any failure = left out (fail closed, like the wall).
 */
export async function partnerMayOnMany(
  caller: PartnerCaller,
  collection: string,
  ids: ReadonlyArray<string | number>
): Promise<Map<string, PartnerMay>> {
  const out = new Map<string, PartnerMay>()
  try {
    const asked = new Map<string, string[]>()
    for (const raw of ids) {
      if (raw == null || String(raw) === '') continue
      const k = lower(raw)
      const list = asked.get(k) ?? []
      if (!list.includes(String(raw))) list.push(String(raw))
      asked.set(k, list)
    }
    if (asked.size === 0 || ids.length > PARTNER_MAY_MANY_MAX) return out
    const ctx = await wallContext(caller, collection)
    if (!ctx) return out
    const table = ctx.collection
    const idExpr = `${qi(db, table)}.${qi(db, 'id')}`
    const keys = [...new Set([...asked.values()].flat())]
    const put = (rowId: unknown, may: PartnerMay) => {
      for (const k of asked.get(lower(rowId)) ?? []) out.set(k, may)
    }

    if (isChild(ctx.view)) {
      const clause = await childClause(caller, ctx, idExpr)
      if (!clause) return out
      const rows = (await db(table)
        .whereIn(`${table}.id`, keys)
        .whereRaw(clause.sql, clause.bindings as Knex.RawBinding[])
        .select(`${table}.id as pw_id`)) as Array<{ pw_id: unknown }>
      for (const r of rows) put(r.pw_id, 'edit')
      return out
    }

    const visible = await sharedClause(caller, ctx, idExpr, 'read')
    const field = await fieldClause(caller, ctx, idExpr)
    // The best share row per record, as a rank (1 read, 2 reply, 3 edit), beside the row.
    const shareRank = {
      sql:
        `(SELECT MAX(CASE pw_s.${qi(db, 'may')} WHEN 'edit' THEN 3 WHEN 'reply' THEN 2 ELSE 1 END)` +
        ` FROM ${qi(db, 'nivaro_partner_shares')} pw_s` +
        ` WHERE pw_s.${qi(db, 'collection')} = ?` +
        ` AND pw_s.${qi(db, 'item')} = ${castText(db, idExpr, 64)}` +
        ` AND pw_s.${qi(db, 'org_id')} = ?` +
        ` AND (pw_s.${qi(db, 'expires_at')} IS NULL OR pw_s.${qi(db, 'expires_at')} > ?))`,
      bindings: [table, caller.orgId, new Date()]
    }
    const q = db(table)
      .whereIn(`${table}.id`, keys)
      .whereRaw(visible.sql, visible.bindings as Knex.RawBinding[])
      .select(`${table}.id as pw_id`)
      .select(
        db.raw(`${shareRank.sql} AS ${qi(db, 'pw_rank')}`, shareRank.bindings as Knex.RawBinding[])
      )
    if (field)
      q.select(
        db.raw(
          `CASE WHEN (${field.sql}) THEN 1 ELSE 0 END AS ${qi(db, 'pw_field')}`,
          field.bindings as Knex.RawBinding[]
        )
      )
    const rows = (await q) as Array<{ pw_id: unknown; pw_rank: unknown; pw_field?: unknown }>
    const byRank: Record<number, PartnerMay> = { 1: 'read', 2: 'reply', 3: 'edit' }
    for (const r of rows) {
      let best: PartnerMay | null = byRank[Number(r.pw_rank)] ?? null
      if (Number(r.pw_field) === 1) {
        const f = ctx.view.shareFieldMay
        if (!best || MAY_RANK[f] > MAY_RANK[best]) best = f
      }
      if (best) put(r.pw_id, best)
    }
    return out
  } catch {
    return new Map()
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

/**
 * The qualifier of a QUALIFIED id expression (`t.id`, `"t"."id"`, `` `t`.`id` ``, `[t].[id]`):
 * the table or alias, as written. Null for anything else — a bare `id` above all, which inside
 * the wall's EXISTS subqueries would bind to the inner table, not the outer row. The qualifier
 * is a plain name, or a plain name quoted the way `knex`'s dialect quotes it. A caller's name
 * starting `pw_` (any case, quoted or not) is refused too: the wall's own subquery aliases (pw_s,
 * pw_j, pw_p, pw_r) use that prefix, and an outer qualifier equal to one would bind to the inner
 * table. (The wall's own inner expressions, e.g. `pw_p.id`, go through qualifierOf.)
 */
export function partnerIdQualifier(
  idExpr: string,
  knex: Knex = db as unknown as Knex
): string | null {
  const q = qualifierOf(idExpr, knex)
  return q && WALL_ALIAS_RE.test(q.name) ? null : (q?.qualifier ?? null)
}

/** The prefix of the wall's own inner aliases (pw_s, pw_j, pw_p, pw_r); never an outer one. */
const WALL_ALIAS_RE = /^pw_/i

/** The qualifier as written and its bare name, or null (see partnerIdQualifier). */
function qualifierOf(idExpr: string, knex: Knex): { qualifier: string; name: string } | null {
  if (typeof idExpr !== 'string') return null
  const id = qi(knex, 'id')
  for (const suffix of [`.${id}`, '.id']) {
    if (!idExpr.endsWith(suffix)) continue
    const qualifier = idExpr.slice(0, -suffix.length)
    if (IDENT_RE.test(qualifier)) return { qualifier, name: qualifier }
    const m = /^["`[]([A-Za-z_][A-Za-z0-9_]{0,63})["`\]]$/.exec(qualifier)
    if (m && qi(knex, m[1]) === qualifier) return { qualifier, name: m[1] }
  }
  return null
}

/** `idExpr` (already a checked `<qualifier>.<id>`) with its id column swapped for `column`. */
function besideId(idExpr: string, column: string): string {
  const qualifier = qualifierOf(idExpr, db as unknown as Knex)?.qualifier
  if (!qualifier) throw new Error('partner wall: the id expression is not a qualified id column')
  return `${qualifier}.${qi(db, column)}`
}

/**
 * The live columns of `table`: lower-cased name → the spelling the database uses (Postgres
 * quoted names are case-sensitive, so SQL always carries the live spelling). Cached per app for
 * a minute and until the metadata changes; throws when they cannot be read or there are none
 * (no such table) = 1=0.
 */
async function liveColumns(table: string): Promise<Map<string, string>> {
  if (!IDENT_RE.test(table)) throw new Error('partner wall: not a plain table name')
  const gen = metadataGeneration()
  const hit = liveColumnCache.get(table)
  if (hit && hit.gen === gen && Date.now() - hit.at < LIVE_COLUMNS_TTL_MS) return hit.cols
  const info = (await db(table).columnInfo()) as Record<string, unknown>
  const cols = new Map(Object.keys(info ?? {}).map((c) => [c.toLowerCase(), c] as const))
  if (cols.size === 0) throw new Error('partner wall: no such table')
  if (liveColumnCache.size >= 2000) liveColumnCache.clear()
  liveColumnCache.set(table, { at: Date.now(), gen, cols })
  return cols
}

/** The live spelling of `name` on a table whose columns are `cols`; null when it is not there. */
const liveName = (cols: Map<string, string>, name: string) => cols.get(name.toLowerCase()) ?? null

/** How a shared view's sharing field names organisations: an M2O column on the record, or an
 *  M2M junction pairing the record with the organisation's item. */
type FieldShape =
  | { kind: 'm2o'; column: string }
  | { kind: 'm2m'; junction: string; parentCol: string; orgCol: string }

/**
 * The live shape of a shared view's sharing field; null = no field branch (none, or broken: a
 * relation that no longer points at the org collection, a missing junction column...). Throws
 * when the collection's own columns cannot be read (the caller fails closed).
 */
async function fieldShareShape(
  collection: string,
  view: PartnerCollectionView,
  ws: PartnerWorkspaceConfig
): Promise<FieldShape | null> {
  const field = view.shareField
  if (!field || !IDENT_RE.test(field)) return null
  const [cols, rels] = await Promise.all([liveColumns(collection), getRelations(collection)])
  const column = liveName(cols, field)
  if (column) {
    // M2O: the column names the organisation's item.
    const rel = m2oOf(rels, collection, field)
    if (!rel || !eq(rel.one_collection, ws.orgCollection)) return null
    return { kind: 'm2o', column }
  }
  // M2M: a junction row pairs the record with the organisation's item.
  const rel = rels.find(
    (r) => eq(r.one_collection, collection) && eq(r.one_field, field) && r.junction_field != null
  )
  if (!rel) return null
  const junction = rel.many_collection
  const parentFk = rel.many_field
  const orgFk = rel.junction_field as string
  if (![junction, parentFk, orgFk].every((x) => IDENT_RE.test(String(x ?? '')))) return null
  const far = m2oOf(rels, junction, orgFk)
  if (!far || !eq(far.one_collection, ws.orgCollection)) return null
  const jcols = await liveColumns(junction).catch(() => null)
  const parentCol = jcols && liveName(jcols, parentFk)
  const orgCol = jcols && liveName(jcols, orgFk)
  if (!parentCol || !orgCol) return null
  return { kind: 'm2m', junction, parentCol, orgCol }
}

/** The sharing-field branch of a shared view; null = no field branch (none, or broken). */
async function fieldClause(
  caller: PartnerCaller,
  ctx: WallContext,
  idExpr: string
): Promise<Clause | null> {
  const shape = await fieldShareShape(ctx.collection, ctx.view, ctx.ws)
  if (!shape) return null
  if (shape.kind === 'm2o')
    return { sql: `${besideId(idExpr, shape.column)} = ?`, bindings: [caller.orgItemId] }
  return {
    sql: `EXISTS (SELECT 1 FROM ${qi(db, shape.junction)} pw_j WHERE pw_j.${qi(db, shape.parentCol)} = ${idExpr} AND pw_j.${qi(db, shape.orgCol)} = ?)`,
    bindings: [caller.orgItemId]
  }
}

/** One organisation that sees a record through a view's sharing field (staff shares panel). */
export interface PartnerFieldShareOrg {
  orgId: string
  orgName: string
  workspaceId: string
  /** What the field grants (the view's share_field_may). */
  may: PartnerMay
  /** The view's sharing field. */
  field: string
}

/**
 * Every organisation that sees `collection` row `item` through a partner view's sharing field
 * (the wall's field branch, read the other way round: which organisations the field names, in
 * every partner workspace that shows the collection as a shared view). Staff use it to list
 * field shares beside the manual and code ones; a field share is removed by changing the field,
 * never here. Fails closed per workspace: a broken or missing branch, or a failed read, lists
 * nothing for that workspace.
 */
export async function partnerFieldShareOrgs(
  collection: string,
  item: string | number
): Promise<PartnerFieldShareOrg[]> {
  if (!IDENT_RE.test(String(collection ?? '')) || item == null || String(item) === '') return []
  // The record's id as the database prints it (a uuid typed in another case still finds its row
  // and its junction rows); no such record = no field shares.
  const key = await partnerItemKey(collection, String(item)).catch(() => null)
  if (key === null) return []
  const out: PartnerFieldShareOrg[] = []
  let cfg: Awaited<ReturnType<typeof partnerConfig>>
  try {
    cfg = await partnerConfig()
  } catch {
    return []
  }
  for (const ws of cfg.workspaces.values()) {
    try {
      if (!IDENT_RE.test(ws.orgCollection)) continue
      const view = await partnerViewFor(ws.workspaceId, collection)
      if (!view || isChild(view) || !view.shareField) continue
      const shape = await fieldShareShape(collection, view, ws)
      if (!shape) continue
      const named: unknown[] =
        shape.kind === 'm2o'
          ? [
              (
                (await db(collection).where('id', key).first(shape.column)) as
                  | Record<string, unknown>
                  | undefined
              )?.[shape.column]
            ]
          : (
              (await db(shape.junction).where(shape.parentCol, key).select(shape.orgCol)) as Array<
                Record<string, unknown>
              >
            ).map((r) => r[shape.orgCol])
      const ids = [...new Set(named.filter((v) => v != null && v !== '').map(String))]
      if (ids.length === 0) continue
      // A disabled organisation sees nothing (the wall never reads it as a caller): not listed.
      const orgs = (await db('nivaro_partner_orgs')
        .where('workspace_id', ws.workspaceId)
        .where('status', 'active')
        .whereIn('linked_item', ids)
        .orderBy('name', 'asc')
        .select('id', 'name')) as Array<{ id: unknown; name: unknown }>
      for (const o of orgs)
        out.push({
          orgId: String(o.id),
          orgName: String(o.name ?? ''),
          workspaceId: ws.workspaceId,
          may: view.shareFieldMay,
          field: view.shareField
        })
    } catch {
      /* fail closed: this workspace lists nothing */
    }
  }
  return out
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
  besideId(idExpr, 'id') // the id expression must be a qualified id column (throws = 1=0)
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
  const ownerCol = liveName(cols, ownerField)
  const parentCol = liveName(cols, parentField)
  if (!ownerCol || !parentCol) return null
  const owner = m2oOf(rels, ctx.collection, ownerField)
  if (!owner || !eq(owner.one_collection, ctx.ws.orgCollection)) return null
  const parentRel = m2oOf(rels, ctx.collection, parentField)
  const parent = parentRel?.one_collection
  if (!parent || !IDENT_RE.test(parent)) return null
  const parentView = await partnerViewFor(caller.workspaceId, parent)
  if (!parentView || isChild(parentView)) return null
  const parentCols = await liveColumns(parent)
  if (liveName(parentCols, 'id') !== 'id') return null
  const parentId = `pw_p.${qi(db, 'id')}`
  const visible = await sharedClause(
    caller,
    { collection: parent, view: parentView, ws: ctx.ws },
    parentId,
    'read'
  )
  return {
    sql:
      `(${besideId(idExpr, ownerCol)} = ? AND EXISTS (SELECT 1 FROM ${qi(db, parent)} pw_p` +
      ` WHERE ${parentId} = ${besideId(idExpr, parentCol)} AND ${visible.sql}))`,
    bindings: [caller.orgItemId, ...visible.bindings]
  }
}
