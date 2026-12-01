import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdminOrPermission } from '../middleware/authenticate.js'
import type { User } from '../types.js'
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
      if (!g.permitted || g.rowFilter || g.scopes.length > 0 || g.strict) return false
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
 * must be one they can read. `collectionOf` names it from the request (null = cannot tell, which
 * refuses a holder). Administrators pass exactly as before.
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
    if (!(await readsAllCollections(req.user, [collection])))
      return reply.code(403).send({ error: 'Forbidden', code: 'ADMIN_ONLY' })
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

/** Where a pipeline route names its template: the template itself, or a row that carries it. */
const TEMPLATE_OF = {
  id: null,
  stateId: { table: 'nivaro_workflow_states', kind: 'uuid' },
  txId: { table: 'nivaro_workflow_transitions', kind: 'uuid' },
  bindingId: { table: 'nivaro_workflow_bindings', kind: 'int' }
} as const

/**
 * requireAdminOrPermission(key), then — for a holder only — every collection the pipeline is
 * bound to must be one they can read (an unbound pipeline: none to check), and a new binding's
 * collection too (`bindsBodyCollection`). `param` names where the route carries the template.
 * Administrators pass exactly as before.
 */
export function pipelineEditGate(
  key: string,
  param: keyof typeof TEMPLATE_OF,
  opts: { bindsBodyCollection?: boolean } = {}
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
    if (wanted.length > 0 && !(await readsAllCollections(req.user, wanted)))
      return reply.code(403).send({ error: 'Forbidden', code: 'ADMIN_ONLY' })
  }
  return [gate, templateGate]
}
