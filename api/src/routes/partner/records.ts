import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { qi } from '../../db/sql-dialect.js'
import { authenticate } from '../../middleware/authenticate.js'
import { computeFormState } from '../../services/form-state.js'
import { createOne, isOutOfView, readItems, readOne, updateOne } from '../../services/items.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { partnerViewFor } from '../../services/partner/config.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import {
  assertPartnerQueryFields,
  assertPartnerWriteKeys,
  partnerCreateValues,
  partnerReadableFields
} from '../../services/partner/field-view.js'
import { notifyPartnerOrg } from '../../services/partner/notify.js'
import {
  PARTNER_IDENT_RE,
  type PartnerCaller,
  type PartnerCollectionView
} from '../../services/partner/types.js'
import { partnerMayOn, partnerWallSql } from '../../services/partner/wall.js'
import { runRecordTransition } from '../../services/record-transition.js'
import { currentTenantKey } from '../../services/tenant-rooms.js'
import type { User } from '../../types.js'
import { requirePartnerCaller } from './guard.js'

/**
 * Partner records (/api/partner/records/*): list, read, create, update, move and the partner form.
 * The only data surface a partner reaches, so every answer stays inside the caller's field view
 * and the wall — checked HERE as well as in the items service (defence in depth):
 *  - the collection is judged against the workspace's views before anything else runs (no view,
 *    unknown or system collection = NOT_FOUND);
 *  - filter / sort / fields are judged against the view (INVALID), writes against `writable`
 *    (NOT_ALLOWED; owner and parent fields never);
 *  - a single record is judged by the wall (`partnerMayOn`) before items is asked: walled and
 *    missing answer the same NOT_FOUND, byte for byte;
 *  - a list page is checked against the wall in one query; a row outside it fails closed (BUSY);
 *  - every record answered is cut to the view's readable fields (+ id).
 * Errors from items, the move or the form are never passed on as text: the plugin's error
 * handler (guard.ts) answers the fixed envelope by status, BUSY for a driver error.
 */

/** Requests per partner user per window, across the partner record / profile routes. */
export const PARTNER_API_RATE_MAX = 300
export const PARTNER_API_RATE_WINDOW_S = 5 * 60

const LIST_DEFAULT_LIMIT = 25
const LIST_MAX_LIMIT = 100
const COMMENT_MAX = 4000
/** A record id in a path: plain ids and uuids only (anything else cannot exist = NOT_FOUND). */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const LIST_KEYS = new Set(['filter', 'sort', 'fields', 'page', 'limit'])

const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

/**
 * preHandler (after requirePartnerCaller): PARTNER_API_RATE_MAX requests per user per
 * PARTNER_API_RATE_WINDOW_S (Redis fixed window, key carries the tenant). Fails closed: no Redis
 * or a Redis error answers BUSY.
 */
export async function partnerApiRateLimit(req: FastifyRequest): Promise<void> {
  const userId = req.partnerCaller?.userId ?? req.user?.id
  if (!userId) throw refuse('NOT_FOUND')
  const redis = (req.server as { redis?: FastifyInstance['redis'] }).redis
  if (!redis) throw refuse('BUSY')
  const key = `nvr:partner-api:${currentTenantKey()}:${String(userId).toLowerCase()}`
  let n: number
  try {
    n = await redis.incr(key)
    if (n === 1 || (await redis.ttl(key)) < 0) await redis.expire(key, PARTNER_API_RATE_WINDOW_S)
  } catch {
    throw refuse('BUSY')
  }
  if (n > PARTNER_API_RATE_MAX) throw refuse('RATE_LIMITED')
}

/** The preHandlers every signed-in partner route runs (partnerHostOnly is added first by index.ts). */
export const partnerCallerChain = [authenticate, requirePartnerCaller, partnerApiRateLimit]

function callerOf(req: FastifyRequest): { caller: PartnerCaller; user: User } {
  const caller = req.partnerCaller
  const user = req.user
  // Never treat a missing user as internal: no caller here is a refusal.
  if (!caller || !user?.id) throw refuse('NOT_FOUND')
  return { caller, user }
}

/** The caller's view of `raw` (the path's collection); NOT_FOUND when there is none. */
async function viewOf(caller: PartnerCaller, raw: unknown): Promise<PartnerCollectionView> {
  if (typeof raw !== 'string' || !PARTNER_IDENT_RE.test(raw)) throw refuse('NOT_FOUND')
  let view: PartnerCollectionView | null
  try {
    view = await partnerViewFor(caller.workspaceId, raw)
  } catch {
    throw refuse('BUSY')
  }
  if (!view || !PARTNER_IDENT_RE.test(view.collection)) throw refuse('NOT_FOUND')
  return view
}

function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID_RE.test(raw)) throw refuse('NOT_FOUND')
  return raw
}

/** The highest share the caller holds on the record; NOT_FOUND when walled or missing. */
async function mayOrNotFound(caller: PartnerCaller, view: PartnerCollectionView, id: string) {
  const may = await partnerMayOn(caller, view.collection, id)
  if (!may) throw refuse('NOT_FOUND')
  return may
}

/** `row` cut to the view's readable fields (+ id). */
function project(view: PartnerCollectionView, row: Record<string, unknown>) {
  const out: Record<string, unknown> = {}
  for (const f of partnerReadableFields(view)) if (f in row) out[f] = row[f]
  return out
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** A positive integer query value within [min, max]; INVALID otherwise. */
function intParam(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) throw refuse('INVALID')
  const n = Number(raw)
  if (n < min || n > max) throw refuse('INVALID')
  return n
}

const nameList = (raw: string) =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/** The caller's record read back inside the view, or `{id}` when it reads as nothing. */
async function readBack(
  user: User,
  view: PartnerCollectionView,
  id: string | number
): Promise<Record<string, unknown>> {
  const row = (await readOne(user, view.collection, id, undefined, [
    ...partnerReadableFields(view)
  ])) as Record<string, unknown> | null
  return row ? project(view, row) : { id }
}

/**
 * Every id on a list page must be inside the wall: one query asks which of them are. A row the
 * wall does not let through means the items service answered past it — fail closed.
 */
async function assertPageInsideWall(
  req: FastifyRequest,
  caller: PartnerCaller,
  view: PartnerCollectionView,
  rows: Array<Record<string, unknown>>
): Promise<void> {
  if (!rows.length) return
  const ids = rows.map((r) => r.id)
  if (ids.some((id) => id == null || (typeof id !== 'string' && typeof id !== 'number')))
    throw refuse('BUSY')
  const idExpr = `${qi(db, view.collection)}.${qi(db, 'id')}`
  const clause = await partnerWallSql(caller, view.collection, idExpr, 'read')
  const inside = (await db(view.collection)
    .whereIn(`${view.collection}.id`, ids as Array<string | number>)
    .whereRaw(clause.sql, clause.bindings as Knex.RawBinding[])
    .select(`${view.collection}.id`)) as Array<{ id: unknown }>
  const ok = new Set(inside.map((r) => String(r.id).toLowerCase()))
  if (ids.some((id) => !ok.has(String(id).toLowerCase()))) {
    req.log.error(
      { collection: view.collection, count: ids.length - ok.size },
      'partner list page carried rows outside the wall'
    )
    throw refuse('BUSY')
  }
}

/** The move's refusal, as one fixed code (never its text). */
function moveRefusal(status: number): PartnerRefusal {
  if (status === 404) return refuse('NOT_FOUND')
  if (status === 401 || status === 403) return refuse('NOT_ALLOWED')
  if (status === 409 || status === 429 || status >= 500) return refuse('BUSY')
  return refuse('INVALID')
}

/** The layout id the view pins (a numeric id or a slug of this collection); null = none. */
async function pinnedLayout(view: PartnerCollectionView): Promise<number | null> {
  const raw = view.formLayout?.trim()
  if (!raw) return null
  const q = db('nivaro_collection_layouts').where('collection', view.collection)
  const row = (await (/^\d{1,9}$/.test(raw) ? q.where('id', Number(raw)) : q.where('slug', raw))
    .first('id')
    .catch(() => {
      throw refuse('BUSY')
    })) as { id: unknown } | undefined
  // A pinned form that no longer exists never falls back to another one: fail closed.
  if (!row) throw refuse('NOT_FOUND')
  return Number(row.id)
}

type FormGroup = { key: string; parent_key: string | null; [k: string]: unknown }
type FormField = {
  field: string
  group_key: string | null
  visible?: boolean
  required?: boolean
  locked?: boolean
  missing?: true
  [k: string]: unknown
}

/**
 * The form state cut to the view: fields outside `readable` removed, sections left with nothing
 * readable dropped (a parent stays while a child keeps something), `why` texts dropped (they may
 * name another field), derived values only for readable fields, the summary recomputed, and the
 * judged role, notes and loader internals never sent.
 */
function partnerForm(view: PartnerCollectionView, state: Record<string, unknown>) {
  const readable = new Set(partnerReadableFields(view))
  const fields = ((state.fields ?? []) as FormField[])
    .filter((f) => f && typeof f.field === 'string' && readable.has(f.field))
    .map((f) => {
      const out: Record<string, unknown> = {
        field: f.field,
        label: f.label,
        group_key: f.group_key ?? null,
        section: f.section ?? null,
        visible: !!f.visible,
        required: !!f.required,
        locked: !!f.locked
      }
      if (f.missing) out.missing = true
      if (f.hidden_by) out.hidden_by = f.hidden_by
      if (f.locked_by) out.locked_by = f.locked_by
      return out
    })
  const groups = (state.groups ?? []) as FormGroup[]
  const keep = new Set<string>()
  const parentOf = new Map(groups.map((g) => [String(g.key), g.parent_key ?? null]))
  for (const f of fields) {
    let key = (f.group_key as string | null) ?? null
    const seen = new Set<string>()
    while (key && !seen.has(key)) {
      seen.add(key)
      keep.add(key)
      key = parentOf.get(key) ?? null
    }
  }
  const keptGroups = groups
    .filter((g) => keep.has(String(g.key)))
    .map((g) => ({
      key: g.key,
      label: g.label ?? null,
      type: g.type ?? 'section',
      parent_key: g.parent_key ?? null,
      visible: !!g.visible,
      locked: !!g.locked
    }))
  const derived: Record<string, unknown> = {}
  if (isPlainObject(state.derived))
    for (const [k, v] of Object.entries(state.derived)) if (readable.has(k)) derived[k] = v
  const visible = fields.filter((f) => f.visible)
  const layout = isPlainObject(state.layout)
    ? { id: state.layout.id ?? null, name: state.layout.name ?? null }
    : null
  return {
    collection: view.collection,
    record: state.record ?? null,
    layout,
    can_update: !!state.can_update,
    derived,
    groups: keptGroups,
    fields,
    summary: {
      visible: visible.length,
      hidden: fields.length - visible.length,
      required: visible.filter((f) => f.required).map((f) => f.field),
      locked: visible.filter((f) => f.locked).map((f) => f.field),
      missing: visible.filter((f) => f.missing).map((f) => f.field)
    }
  }
}

export async function recordsRoutes(app: FastifyInstance): Promise<void> {
  const pre = { preHandler: partnerCallerChain }

  // ─── list ───────────────────────────────────────────────────────────────────
  app.get('/records/:collection', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const view = await viewOf(caller, (req.params as { collection?: unknown }).collection)
    const query = (req.query ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(query))
      if (!LIST_KEYS.has(k) || (v !== undefined && typeof v !== 'string')) throw refuse('INVALID')
    const page = intParam(query.page, 1, 1, 100_000)
    const limit = intParam(query.limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT)
    assertPartnerQueryFields(view, {
      filter: query.filter,
      sort: query.sort,
      fields: query.fields
    })
    let filter: Record<string, unknown> | undefined
    if (typeof query.filter === 'string' && query.filter !== '') {
      const parsed = JSON.parse(query.filter) as unknown
      if (!isPlainObject(parsed)) throw refuse('INVALID')
      filter = parsed
    }
    const readable = partnerReadableFields(view)
    const asked = typeof query.fields === 'string' ? nameList(query.fields) : []
    const fields = asked.length ? ['id', ...asked.filter((f) => f !== 'id')] : [...readable]
    const sort = typeof query.sort === 'string' ? nameList(query.sort) : []

    const result = (await readItems(
      user,
      view.collection,
      { fields, ...(filter ? { filter } : {}), ...(sort.length ? { sort } : {}), page, limit },
      req,
      undefined
    )) as { data?: unknown; total?: unknown }
    const rows = (Array.isArray(result?.data) ? result.data : []) as Array<Record<string, unknown>>
    await assertPageInsideWall(req, caller, view, rows)
    const keepFields = new Set(fields)
    const data = rows.map((r) => {
      const out = project(view, r)
      for (const k of Object.keys(out)) if (!keepFields.has(k)) delete out[k]
      return out
    })
    const total =
      typeof result?.total === 'number' && Number.isFinite(result.total)
        ? result.total
        : (page - 1) * limit + data.length
    return { data, meta: { total, page, limit } }
  })

  // ─── one record ─────────────────────────────────────────────────────────────
  app.get('/records/:collection/:id', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const params = req.params as { collection?: unknown; id?: unknown }
    const view = await viewOf(caller, params.collection)
    const id = idOf(params.id)
    await mayOrNotFound(caller, view, id)
    const row = (await readOne(user, view.collection, id, undefined, [
      ...partnerReadableFields(view)
    ])) as Record<string, unknown> | null
    if (!row) throw refuse('NOT_FOUND')
    await partnerAudit(app, req, caller, 'read', { collection: view.collection, item: id })
    return { data: project(view, row) }
  })

  // ─── create ─────────────────────────────────────────────────────────────────
  app.post('/records/:collection', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const view = await viewOf(caller, (req.params as { collection?: unknown }).collection)
    if (!isPlainObject(req.body)) throw refuse('INVALID')
    if (!view.mayCreate) throw refuse('NOT_ALLOWED')
    const values = await partnerCreateValues(caller, view, req.body)
    const created = (await createOne(user, view.collection, values, req)) as Record<
      string,
      unknown
    > | null
    const id = created?.id
    if (id == null || (typeof id !== 'string' && typeof id !== 'number')) throw refuse('BUSY')
    await partnerAudit(app, req, caller, 'create', {
      collection: view.collection,
      item: String(id)
    })
    if (isOutOfView(created) || !created) return { data: { id } }
    return { data: project(view, created) }
  })

  // ─── update ─────────────────────────────────────────────────────────────────
  app.patch('/records/:collection/:id', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const params = req.params as { collection?: unknown; id?: unknown }
    const view = await viewOf(caller, params.collection)
    const id = idOf(params.id)
    if (!isPlainObject(req.body)) throw refuse('INVALID')
    const keys = Object.keys(req.body)
    if (!keys.length) throw refuse('INVALID')
    assertPartnerWriteKeys(view, keys)
    const may = await mayOrNotFound(caller, view, id)
    if (may !== 'edit') throw refuse('NOT_ALLOWED')
    await updateOne(user, view.collection, id, { ...req.body }, req, undefined, {
      callerPayload: true
    })
    await partnerAudit(
      app,
      req,
      caller,
      'update',
      { collection: view.collection, item: id },
      { changed: keys }
    )
    return { data: await readBack(user, view, id) }
  })

  // ─── move ───────────────────────────────────────────────────────────────────
  app.post('/records/:collection/:id/move', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const params = req.params as { collection?: unknown; id?: unknown }
    const view = await viewOf(caller, params.collection)
    const id = idOf(params.id)
    const body = req.body
    if (!isPlainObject(body)) throw refuse('INVALID')
    for (const k of Object.keys(body))
      if (k !== 'transition' && k !== 'comment') throw refuse('INVALID')
    const transitionId = body.transition
    if (typeof transitionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(transitionId))
      throw refuse('INVALID')
    const comment = body.comment
    if (
      comment !== undefined &&
      comment !== null &&
      (typeof comment !== 'string' || comment.length > COMMENT_MAX)
    )
      throw refuse('INVALID')
    if (!view.transitions.includes(transitionId)) throw refuse('NOT_ALLOWED')
    const may = await mayOrNotFound(caller, view, id)
    if (may !== 'edit') throw refuse('NOT_ALLOWED')

    const out = await runRecordTransition({
      user,
      isAdmin: false,
      collection: view.collection,
      item: id,
      transitionId,
      comment: typeof comment === 'string' && comment.trim() ? comment : null,
      req,
      log: req.log
    })
    if (out.status !== 200) throw moveRefusal(out.status)
    const newState = (out.body as { data?: { new_state?: { label?: unknown } | null } } | null)
      ?.data?.new_state
    const state = typeof newState?.label === 'string' ? newState.label : ''
    await partnerAudit(app, req, caller, 'move', { collection: view.collection, item: id })
    void notifyPartnerOrg(app, caller.orgId, {
      kind: 'record_moved',
      collection: view.collection,
      item: id
    })
    return { data: { ok: true, state } }
  })

  // ─── form ───────────────────────────────────────────────────────────────────
  app.get('/records/:collection/:id/form', pre, async (req: FastifyRequest) => {
    const { caller, user } = callerOf(req)
    const params = req.params as { collection?: unknown; id?: unknown }
    const view = await viewOf(caller, params.collection)
    const id = idOf(params.id)
    const query = (req.query ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(query))
      if (k !== 'viewport' || (v !== 'phone' && v !== 'desktop')) throw refuse('INVALID')
    await mayOrNotFound(caller, view, id)
    const layoutId = await pinnedLayout(view)
    const state = await computeFormState(user, false, {
      collection: view.collection,
      item: id,
      ...(layoutId ? { layoutId } : {}),
      viewport: query.viewport === 'phone' ? 'phone' : null,
      workspaceId: null
    })
    return { data: partnerForm(view, state as unknown as Record<string, unknown>) }
  })
}
