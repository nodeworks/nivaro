import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdminOrPermission } from '../middleware/authenticate.js'
import type { User } from '../types.js'
import { gatesUnrestricted } from './access-gates-open.js'
import { can, getAllowedFields } from './permissions.js'
import { compileAccessGates } from './record-access.js'
import { hasPermission } from './special-permissions.js'
import { isSystemCollection } from './system-collections.js'

/**
 * Shared refusals for the integrations, people and operations special permissions
 * (services/core-permissions/integrations-people-ops.ts). A holder is never an administrator:
 * these keep what they open to what the holder could reach anyway.
 */

/**
 * May this person read every one of these collections? Empty = no (a webhook or rule over
 * "every collection" is an administrator's), a system table = no.
 */
export async function readsAllCollections(
  user: User | null | undefined,
  collections: readonly unknown[]
): Promise<boolean> {
  if (!user?.id || collections.length === 0) return false
  for (const c of collections) {
    if (typeof c !== 'string' || c.trim() === '' || c === '*') return false
    if (isSystemCollection(c)) return false
    if (!(await can(user, 'read', c).catch(() => false))) return false
  }
  return true
}

/**
 * May this person read every row and every field of each of these collections? For anything that
 * sends whole records off the box (a webhook's payloads): readsAllCollections, and no row filter,
 * no User Scope, no strict scope dimension and no field held back. A field list that names fields
 * (even all of them) counts as held back: refusing is the safe side. Empty list = no.
 */
export async function readsCollectionsInFull(
  user: User | null | undefined,
  collections: readonly unknown[]
): Promise<boolean> {
  if (!(await readsAllCollections(user, collections))) return false
  for (const c of collections as string[]) {
    try {
      const g = await compileAccessGates(user as User, c)
      if (!gatesUnrestricted(g)) return false
      const fields = await getAllowedFields(user as User, 'read', c)
      if (fields !== null && !fields.includes('*')) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * The person themselves at the keyboard: a browser session of their own — never a key, a token,
 * a View-as, a connected app or a machine account. (maintenanceExemptCaller without the
 * administrator part.)
 */
export function signedInAsThemselves(req: FastifyRequest): boolean {
  if (req.authMethod !== 'session') return false
  if (req.masqueradeAdminId) return false
  if (req.mcpInner) return false
  const kind = (req.user as { account_kind?: string | null } | undefined)?.account_kind
  return !kind
}

/** An administrator, or a person who holds `key` (no answer, just the verdict). */
export async function adminOrHolds(req: FastifyRequest, key: string): Promise<boolean> {
  if (req.isAdmin) return true
  return hasPermission(req.user, key, req)
}

/**
 * requireAdminOrPermission(key), then — for a holder only — the collection the route touches
 * must pass passesConfigGate (read in full + update). `collectionOf` names it from the request
 * (null = cannot tell, which refuses a holder). Administrators pass exactly as before.
 */
export function holderOfKeyForCollection(
  key: string,
  collectionOf: (req: FastifyRequest) => Promise<string | null> | string | null
): preHandlerAsyncHookHandler[] {
  const gate = requireAdminOrPermission(key)
  const collectionGate: preHandlerAsyncHookHandler = async function holderCollectionGate(
    req: FastifyRequest,
    reply: FastifyReply
  ) {
    if (req.isAdmin) return
    let collection: string | null = null
    try {
      collection = await collectionOf(req)
    } catch {
      collection = null
    }
    if (collection == null) return reply.code(404).send({ error: 'Not found' })
    if (!(await passesConfigGate(req.user, [collection])))
      return reply.code(403).send({
        error:
          'You can change this only for collections you can see and change in full. An administrator has to change this one.',
        code: 'CONFIG_ADMIN_ONLY'
      })
  }
  return [gate, collectionGate]
}

const ID_SHAPE = {
  int: /^\d{1,15}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
} as const

/**
 * The `collection` of one row of `table`, by the route's `:param` (null = no such row). An id
 * of the wrong shape names nothing (never reaches SQL as a conversion error).
 */
export function collectionByParam(
  table: string,
  param: string,
  idKind: keyof typeof ID_SHAPE,
  column = 'collection'
) {
  return async (req: FastifyRequest): Promise<string | null> => {
    const raw = (req.params as Record<string, unknown> | undefined)?.[param]
    if (typeof raw !== 'string' || !ID_SHAPE[idKind].test(raw)) return null
    const row = (await db(table)
      .where({ id: idKind === 'int' ? Number(raw) : raw })
      .first(column)) as Record<string, unknown> | undefined
    const v = row?.[column]
    return typeof v === 'string' && v ? v : null
  }
}

/** The `collection` named in the request body (create routes). */
export function collectionFromBody(field = 'collection') {
  return (req: FastifyRequest): string | null => {
    const v = (req.body as Record<string, unknown> | null | undefined)?.[field]
    return typeof v === 'string' && v.trim() ? v.trim() : null
  }
}

/**
 * requireAdminOrPermission for a route more than one key opens (the job list serves both
 * core.ops.view_health and core.jobs.run_now). Same rules: one authenticate, a key limited to
 * named collections stays out, a holder never becomes an administrator.
 */
export function requireAdminOrAnyPermission(keys: readonly string[]): preHandlerAsyncHookHandler {
  return async function requireAdminOrAnyPermissionHandler(req, reply) {
    await authenticate(req, reply)
    if (req.user?.api_key_scopes)
      throw Object.assign(
        new Error(
          'This API key is limited to named collections and cannot use administrator routes'
        ),
        { statusCode: 403, code: 'API_KEY_SCOPE_MISSING' }
      )
    if (req.isAdmin) return
    for (const key of keys) if (await hasPermission(req.user, key, req)) return
    throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
}

/**
 * The config gate for a holder of core.pipelines.edit / core.layouts.edit (never an
 * administrator): every collection read in full (no row filter, User Scope, strict dimension or
 * field list — config can make the system read or send whole records) AND updatable by them.
 * Empty list = no.
 */
export async function passesConfigGate(
  user: User | null | undefined,
  collections: readonly string[]
): Promise<boolean> {
  if (collections.length === 0) return false
  if (!(await readsCollectionsInFull(user, collections))) return false
  for (const c of collections)
    if (!(await can(user as User, 'update', c).catch(() => false))) return false
  return true
}

/** Transition fields only an administrator sets: what a move does beyond moving. */
const TRANSITION_ADMIN_FIELDS = ['actions', 'context', 'auto_trigger'] as const

/** A stored or sent value, compared by meaning: empty = null, JSON text parsed. */
function sameMeaning(v: unknown): string {
  let x = v
  if (typeof x === 'string') {
    const t = x.trim()
    if (t === '') x = null
    else
      try {
        x = JSON.parse(t)
      } catch {
        x = t
      }
  }
  if (x === undefined || x === null || x === false || x === 0) return 'null'
  if (Array.isArray(x) && x.length === 0) return 'null'
  if (typeof x === 'object' && x !== null && Object.keys(x).length === 0) return 'null'
  return JSON.stringify(x)
}

/**
 * Layout settings that point at an object outside this form (an addendum form, a pipeline, a PDF
 * template — any collection's). A holder of core.layouts.edit leaves them as they are.
 * (parent_layout_id is checked to be a same-collection layout by normalizeLayoutPatch.)
 */
const LAYOUT_ADMIN_REF_FIELDS = ['addendum_layout_id', 'workflow_template_id', 'pdf_template_id']

/**
 * preHandler after holderOfKeyForCollection on a layout route: a holder (not an administrator)
 * may not set or change LAYOUT_ADMIN_REF_FIELDS — in a PATCH / POST body, or in a `layout_update`
 * op of POST /:id/ops.
 */
export const layoutRefFieldsGate: preHandlerAsyncHookHandler = async function layoutRefFieldsGate(
  req: FastifyRequest,
  reply: FastifyReply
) {
  if (req.isAdmin) return
  const body = req.body as Record<string, unknown> | null | undefined
  if (!body || typeof body !== 'object') return
  const patches: Record<string, unknown>[] = [body]
  if (Array.isArray(body.ops))
    for (const op of body.ops as Array<Record<string, unknown>>)
      if (op?.op === 'layout_update' && op.patch && typeof op.patch === 'object')
        patches.push(op.patch as Record<string, unknown>)
  if (!patches.some((p) => LAYOUT_ADMIN_REF_FIELDS.some((f) => f in p))) return
  const raw = (req.params as Record<string, unknown> | undefined)?.id
  const stored =
    typeof raw === 'string' && ID_SHAPE.int.test(raw)
      ? (((await db('nivaro_collection_layouts')
          .where({ id: Number(raw) })
          .first(...LAYOUT_ADMIN_REF_FIELDS)
          .catch(() => undefined)) as Record<string, unknown> | undefined) ?? {})
      : {}
  for (const p of patches)
    for (const f of LAYOUT_ADMIN_REF_FIELDS)
      if (f in p && sameMeaning(p[f]) !== sameMeaning(stored[f]))
        return reply.code(403).send({
          error:
            'Only an administrator can point a form at an addendum form, a pipeline or a PDF template.',
          code: 'LAYOUT_FIELD_ADMIN_ONLY'
        })
}

/** Does this stored move run anything beyond moving (actions, context, automatic trigger)? */
function carriesAutomation(move: Record<string, unknown>): boolean {
  return TRANSITION_ADMIN_FIELDS.some((f) => sameMeaning(move[f]) !== 'null')
}

/** Where a pipeline route names its template: the template itself, or a row that carries it. */
const TEMPLATE_OF = {
  id: null,
  stateId: { table: 'nivaro_workflow_states', kind: 'uuid' },
  txId: { table: 'nivaro_workflow_transitions', kind: 'uuid' },
  bindingId: { table: 'nivaro_workflow_bindings', kind: 'int' }
} as const

/**
 * requireAdminOrPermission(key), then — for a holder only — the pipeline must be bound and every
 * bound collection (and a new binding's, `bindsBodyCollection`) must pass passesConfigGate; a
 * move that carries automation is never changed or deleted, a pipeline with such moves is never
 * bound or unbound (TRANSITION_HAS_ACTIONS); `transitionBody` = the route sets a move's fields:
 * never its actions, context or automatic trigger, and a new move only between this pipeline's
 * steps. `param` names where the route carries the template. Administrators pass as before.
 */
export function pipelineEditGate(
  key: string,
  param: keyof typeof TEMPLATE_OF,
  opts: { bindsBodyCollection?: boolean; transitionBody?: 'create' | 'update' } = {}
): preHandlerAsyncHookHandler[] {
  const gate = requireAdminOrPermission(key)
  const templateGate: preHandlerAsyncHookHandler = async function pipelineTemplateGate(
    req: FastifyRequest,
    reply: FastifyReply
  ) {
    if (req.isAdmin) return
    const raw = (req.params as Record<string, unknown> | undefined)?.[param]
    const via = TEMPLATE_OF[param]
    let template: string | null = null
    if (typeof raw === 'string') {
      if (via === null) template = ID_SHAPE.uuid.test(raw) ? raw : null
      else if (ID_SHAPE[via.kind].test(raw)) {
        const row = (await db(via.table)
          .where({ id: via.kind === 'int' ? Number(raw) : raw })
          .first('template')
          .catch(() => undefined)) as { template?: string | null } | undefined
        template = row?.template ? String(row.template) : null
      }
    }
    if (!template) return reply.code(404).send({ error: 'Not found' })
    const bound = (await db('nivaro_workflow_bindings')
      .where({ template })
      .pluck('collection')
      .catch(() => null)) as string[] | null
    if (bound === null) return reply.code(403).send({ error: 'Forbidden', code: 'ADMIN_ONLY' })
    const wanted = [...bound]
    if (opts.bindsBodyCollection) {
      const c = (req.body as Record<string, unknown> | null | undefined)?.collection
      if (typeof c === 'string' && c.trim()) wanted.push(c.trim())
    }
    // An unbound pipeline (nothing to judge) is an administrator's, except to bind it.
    if (!(await passesConfigGate(req.user, wanted)))
      return reply.code(403).send({
        error:
          'You can edit pipelines only of collections you can see and change in full. An administrator has to change this one.',
        code: 'PIPELINE_ADMIN_ONLY'
      })
    // Binding is an upsert: it would take the collection from the pipeline it is bound to now.
    if (opts.bindsBodyCollection) {
      const c = (req.body as Record<string, unknown> | null | undefined)?.collection
      const current =
        typeof c === 'string' && c.trim()
          ? ((await db('nivaro_workflow_bindings')
              .where({ collection: c.trim() })
              .first('template')
              .catch(() => null)) as { template?: string } | null | undefined)
          : undefined
      if (
        current === null ||
        (current?.template &&
          String(current.template).toLowerCase() !== String(template).toLowerCase())
      )
        return reply.code(403).send({
          error:
            'That collection already uses another pipeline. Only an administrator can move it to this one.',
          code: 'COLLECTION_ALREADY_BOUND'
        })
    }
    // Binding or unbinding a pipeline whose moves carry automation would run admin-built
    // actions on records nobody chose: an administrator's.
    if (opts.bindsBodyCollection || param === 'bindingId') {
      const moves = (await db('nivaro_workflow_transitions')
        .where({ template })
        .select('*')
        .catch(() => null)) as Array<Record<string, unknown>> | null
      if (moves === null || moves.some(carriesAutomation))
        return reply.code(403).send({
          error:
            'This pipeline has moves that run actions, so only an administrator can bind or unbind it.',
          code: 'TRANSITION_HAS_ACTIONS'
        })
    }
    // A move that carries automation is an administrator's to change or delete, in any part
    // (who may make it, from and to where, its conditions): it decides where actions run.
    if (param === 'txId' && typeof raw === 'string') {
      const move = (await db('nivaro_workflow_transitions')
        .where({ id: raw })
        .first()
        .catch(() => null)) as Record<string, unknown> | null | undefined
      if (move === null || (move && carriesAutomation(move)))
        return reply.code(403).send({
          error: 'This move runs actions, so only an administrator can change or delete it.',
          code: 'TRANSITION_HAS_ACTIONS'
        })
    }
    if (opts.transitionBody) {
      const body = (req.body ?? {}) as Record<string, unknown>
      // A move goes between steps of this same pipeline (from: a step, or any step) — a new one
      // always, a changed one whenever it names a step.
      const create = opts.transitionBody === 'create'
      if (create || 'to_state' in body || 'from_state' in body) {
        const steps = new Set(
          (
            (await db('nivaro_workflow_states')
              .where({ template })
              .pluck('id')
              .catch(() => [])) as string[]
          ).map((s) => String(s).toLowerCase())
        )
        const inTemplate = (v: unknown) => typeof v === 'string' && steps.has(v.toLowerCase())
        const toBad = (create || 'to_state' in body) && !inTemplate(body.to_state)
        const fromBad =
          body.from_state != null && body.from_state !== '' && !inTemplate(body.from_state)
        if (toBad || fromBad)
          return reply.code(403).send({
            error: 'A move must go between steps of this pipeline.',
            code: 'TRANSITION_STATE_OUTSIDE'
          })
      }
      let stored: Record<string, unknown> = {}
      if (opts.transitionBody === 'update' && typeof raw === 'string')
        stored =
          ((await db('nivaro_workflow_transitions')
            .where({ id: raw })
            .first()
            .catch(() => undefined)) as Record<string, unknown> | undefined) ?? {}
      for (const f of TRANSITION_ADMIN_FIELDS) {
        if (!(f in body)) continue
        if (sameMeaning(body[f]) !== sameMeaning(stored[f]))
          return reply.code(403).send({
            error:
              'Only an administrator can change what a move does (its actions, context or automatic trigger).',
            code: 'TRANSITION_ACTIONS_ADMIN_ONLY'
          })
      }
    }
  }
  return [gate, templateGate]
}

/** Templates whose every bound collection passes the holder's config gate (unbound: none). */
export async function holderTemplates(
  user: User | null | undefined,
  rows: ReadonlyArray<{ template: string; collection: string }>
): Promise<Set<string>> {
  const byTemplate = new Map<string, string[]>()
  for (const r of rows) {
    const k = String(r.template).toLowerCase()
    byTemplate.set(k, [...(byTemplate.get(k) ?? []), r.collection])
  }
  const out = new Set<string>()
  for (const [t, cs] of byTemplate) if (await passesConfigGate(user, cs)) out.add(t)
  return out
}

/**
 * onSend for a pipeline list a holder may read (GET /pipelines, GET /pipelines/bindings): only
 * rows of templates that pass their config gate; unbound templates are left out. Administrators
 * get the answer untouched.
 */
export async function holderPipelineListFilter(
  req: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> {
  if (req.isAdmin || reply.statusCode >= 400 || typeof payload !== 'string') return payload
  let body: { data?: Array<Record<string, unknown>> }
  try {
    body = JSON.parse(payload)
  } catch {
    return JSON.stringify({ data: [] })
  }
  const rows = (await db('nivaro_workflow_bindings')
    .select('template', 'collection')
    .catch(() => [])) as Array<{ template: string; collection: string }>
  const ok = await holderTemplates(req.user, rows)
  const data = (body.data ?? []).filter((r) => {
    const t = r.template ?? r.id
    return t != null && ok.has(String(t).toLowerCase())
  })
  return JSON.stringify({ ...body, data })
}
