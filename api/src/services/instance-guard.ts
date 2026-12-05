/**
 * One gate for every path that STARTS or ADVANCES a pipeline instance.
 *
 * Before this, the REST start/transition routes, the GraphQL start/transition
 * mutations and bulk transitions only required a signed-in user: anyone could
 * start or move a pipeline on a record they had no update permission on, or
 * could not even see (row filters, User Scopes, tree permissions).
 *
 * The rule, everywhere:
 *   1. Admins pass — unless a restrict-mode User Scope binds them (decision
 *      2026-11-08): then the record must be inside it (rule 5, a 404 outside).
 *   2. An addendum instance is judged on its PARENT record (that is what the
 *      record form shows and what every pipeline rule reads).
 *   3. Other system collections are admin-only.
 *   4. The caller holds `update` on the collection (403 otherwise).
 *   5. The caller can READ the record as themselves — readOne narrows by the
 *      row filter and User Scopes and answers null for an invisible row; an
 *      invisible record is a 404, never a 403 (no existence leak).
 *   6. For `update`, the record also passes what updateOne itself would judge:
 *      the role's UPDATE row filter (it can be narrower than the read one) and
 *      a subtree permission that denies update. Visible-but-not-changeable is
 *      a 403 — the caller can already see the record exists.
 *   0. Before all of that, the partner wall (partner workspaces): a denied wall is a 404; a
 *      preview user (staff seeing what an organisation sees) never moves or opens anything
 *      (403); a partner caller needs the record visible to its organisation for `read` and an
 *      `edit` share for `update` (not visible = 404, visible but less than edit = 403), judged
 *      on an addendum's parent, and then every rule above still applies. An admin role never
 *      skips it.
 */
import type { User } from '../types.js'
import { ADDENDUM_COLLECTION, resolvePipelineSubject } from './pipeline-subject.js'

export class InstanceAccessError extends Error {
  statusCode: 403 | 404
  constructor(statusCode: 403 | 404, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export interface GuardDeps {
  can: (user: User, action: 'read' | 'update', collection: string) => Promise<boolean>
  readOne: (user: User, collection: string, id: string) => Promise<unknown>
  /** updateOne's own row-level gates: update row filter + tree permission. */
  updatable: (user: User, collection: string, id: string) => Promise<boolean>
  subject: (collection: string, item: string) => Promise<{ collection: string; itemId: string }>
  /** Does a restrict-mode User Scope (own or API key) bind this person? */
  restricted?: (user: User) => Promise<boolean>
}

async function defaultDeps(): Promise<GuardDeps> {
  const [{ can, getRowFilter, applyRowFilter }, items, { getTreePermission }, { db }] =
    await Promise.all([
      import('./permissions.js'),
      import('./items.js'),
      import('./tree-permissions.js'),
      import('../db/index.js')
    ])
  return {
    can: (u, a, c) => can(u, a, c),
    updatable: async (u, c, id) => {
      if ((await getTreePermission(u, 'update', c, id)) === false) return false
      const rowFilter = await getRowFilter(u, 'update', c)
      if (!rowFilter) return true
      const q = db(c).where({ id }).select('id')
      applyRowFilter(q, rowFilter, u)
      return (await q.first()) != null
    },
    readOne: async (u, c, id) => {
      try {
        return await items.readOne(u, c, id, undefined, ['id'])
      } catch (err) {
        if (err instanceof items.ForbiddenError) throw new InstanceAccessError(403, FORBIDDEN)
        // Not found / unreadable collection → treat as invisible.
        return null
      }
    },
    subject: (c, i) => resolvePipelineSubject(c, i),
    restricted: async (u) => (await import('./user-scopes.js')).hasRestrictScope(u)
  }
}

const FORBIDDEN = 'You do not have permission to change this record'
const NOT_FOUND = 'Record not found'

/** The partner wall's part (rule 0). Resolves for an internal caller and a partner caller who
 *  may; throws InstanceAccessError otherwise. A failure is a 404, never a pass. */
async function assertPartnerInstanceAccess(
  user: User,
  collection: string,
  item: string,
  d: GuardDeps,
  action: 'read' | 'update'
): Promise<void> {
  let verdict: 'ok' | 403 | 404
  try {
    const { partnerWallOf, partnerMayOn, isPartnerPreviewUser } = await import('./partner/wall.js')
    const wall = await partnerWallOf(user)
    if (wall.kind === 'internal') return
    if (wall.kind === 'deny') verdict = 404
    else if (isPartnerPreviewUser(user)) verdict = 403
    else {
      let target = { collection, itemId: String(item) }
      if (collection === ADDENDUM_COLLECTION) target = await d.subject(collection, String(item))
      const may =
        target.collection === ADDENDUM_COLLECTION
          ? null
          : await partnerMayOn(wall.caller, target.collection, target.itemId)
      verdict = !may ? 404 : action === 'update' && may !== 'edit' ? 403 : 'ok'
    }
  } catch {
    verdict = 404
  }
  if (verdict === 404) throw new InstanceAccessError(404, NOT_FOUND)
  if (verdict === 403) throw new InstanceAccessError(403, FORBIDDEN)
}

/**
 * Throws InstanceAccessError unless `user` may start or move the pipeline on
 * (collection, item). `deps` exists for unit tests.
 */
export async function assertInstanceAccess(
  user: User | null | undefined,
  isAdmin: boolean,
  collection: string,
  item: string,
  deps?: GuardDeps,
  action: 'read' | 'update' = 'update'
): Promise<void> {
  if (isAdmin && !user) return
  if (!user) throw new InstanceAccessError(403, FORBIDDEN)
  const d = deps ?? (await defaultDeps())
  await assertPartnerInstanceAccess(user, collection, item, d, action)
  if (isAdmin && !(await (d.restricted ?? (async () => false))(user))) return
  let target = { collection, itemId: String(item) }
  if (collection === ADDENDUM_COLLECTION) {
    target = await d.subject(collection, String(item))
    // An addendum with no resolvable parent has nothing a non-admin can own.
    if (target.collection === ADDENDUM_COLLECTION) {
      if (isAdmin) return
      throw new InstanceAccessError(404, NOT_FOUND)
    }
  }
  if (target.collection.startsWith('nivaro_') || target.collection.startsWith('directus_')) {
    if (isAdmin) return
    throw new InstanceAccessError(403, FORBIDDEN)
  }
  if (isAdmin) {
    // A restricted administrator: no policy or row-filter checks, only the
    // record must be inside their User Scope (readOne applies it).
    if ((await d.readOne(user, target.collection, target.itemId)) == null)
      throw new InstanceAccessError(404, NOT_FOUND)
    return
  }
  if (!(await d.can(user, action, target.collection))) throw new InstanceAccessError(403, FORBIDDEN)
  const row = await d.readOne(user, target.collection, target.itemId)
  if (row == null) throw new InstanceAccessError(404, NOT_FOUND)
  if (action === 'update' && !(await d.updatable(user, target.collection, target.itemId)))
    throw new InstanceAccessError(403, FORBIDDEN)
}

/** Boolean form for loops (bulk transitions): true = allowed. */
export async function instanceAccessAllowed(
  user: User | null | undefined,
  isAdmin: boolean,
  collection: string,
  item: string,
  action: 'read' | 'update' = 'update'
): Promise<boolean> {
  try {
    await assertInstanceAccess(user, isAdmin, collection, item, undefined, action)
    return true
  } catch (err) {
    if (err instanceof InstanceAccessError) return false
    throw err
  }
}
