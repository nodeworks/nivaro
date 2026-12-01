import type { FastifyRequest } from 'fastify'
import { TRACKERS_CREATE_ISSUE } from '../core-permissions/role-lists.js'
import { holdsPermission, permissionsForLists, roleListMatches } from '../role-list-access.js'
import { getConnection } from './connections.js'
import { type SourceKind, sourceFor } from './sources/index.js'

/**
 * May this person create / link a GitLab issue from this source on this connection? Admins: yes
 * (the services refuse a missing source). Others: only a support ticket or a record, only when
 * their role is in the connection's `create_roles`, and only one they can update (tickets: they
 * work it; records: the record's write gates, approval edit lock included).
 */
/**
 * Does this person pass a connection's create roles — a role named there, a `perm:<key>` entry
 * there they hold, or core.trackers.create_issue beside the list? (Not the per-item check.)
 */
export async function passesCreateRoles(
  req: Pick<FastifyRequest, 'user'> & Partial<FastifyRequest>,
  createRoles: readonly unknown[] | null | undefined
): Promise<boolean> {
  if (!req.user) return false
  const roles = (createRoles ?? []).map((r) => String(r))
  const permissions = await permissionsForLists(req.user, [roles], req as FastifyRequest)
  if (roleListMatches(roles, { role: req.user.role ?? null, isAdmin: false, permissions }, false))
    return true
  return holdsPermission(req.user, TRACKERS_CREATE_ISSUE, req as FastifyRequest)
}

export async function mayCreateFrom(
  req: Pick<FastifyRequest, 'isAdmin' | 'user'> & Partial<FastifyRequest>,
  kind: SourceKind,
  id: string,
  connection: number
): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  if (req.isAdmin) return { ok: true }
  const refuse = {
    ok: false as const,
    status: 403,
    code: 'FORBIDDEN',
    error: 'You cannot send this to GitLab'
  }
  if (kind === 'issue' || !req.user) return refuse
  const conn = await getConnection(connection)
  if (!conn)
    return {
      ok: false,
      status: 404,
      code: 'CONNECTION_NOT_FOUND',
      error: 'Connection not found'
    }
  if (!(await passesCreateRoles(req, conn.sync.create_roles))) return refuse
  if (!(await sourceFor(kind).canCreate(req.user, id, false, req as FastifyRequest))) return refuse
  return { ok: true }
}
