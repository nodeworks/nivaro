import type { FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { appBox } from '../services/app-state.js'
import { isMultiTenant } from '../services/deployment-mode.js'
import { partnerTablesPresent } from '../services/partner/config.js'
import { partnerHostOf } from '../services/partner-hosts.js'
import { onPermissionCacheReset } from '../services/permission-cache.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import type { Role } from '../types.js'

/** The seeded default workspace id (migration 018). Rows without an explicit
 * workspace value belong to this workspace. */
export const DEFAULT_WORKSPACE = '00000000-0000-0000-0000-000000000001'

/** Returns the default workspace id. Kept as a function so callers don't
 * hard-code the constant and a future DB-driven default stays a drop-in. */
export function getDefaultWorkspaceId(): string {
  return DEFAULT_WORKSPACE
}

export function isDefaultWorkspace(id: string | null | undefined): boolean {
  return !id || id === DEFAULT_WORKSPACE
}

// ─── Default workspace lookup (cached) ────────────────────────────────────────

// Keyed by tenant: in cloud mode one process serves many tenants, and a
// tenant without the seeded row falls back to its own oldest workspace.
const _defaultWorkspaceIds = registerAppKeyed(new Map<string, string>())

/**
 * Returns the default workspace id from the DB, cached for the process lifetime
 * (per tenant). Prefers the seeded default UUID; falls back to the oldest
 * workspace row; with no workspace at all it creates the default one. Rows / collections without a workspace
 * value belong to this id.
 */
export async function fetchDefaultWorkspaceId(): Promise<string> {
  const tenant = currentTenantKey()
  const cached = _defaultWorkspaceIds.get(tenant)
  if (cached) return cached
  try {
    const seeded = await db('nivaro_workspaces')
      .where({ id: DEFAULT_WORKSPACE })
      .select('id')
      .first()
    if (seeded) {
      _defaultWorkspaceIds.set(tenant, DEFAULT_WORKSPACE)
      return DEFAULT_WORKSPACE
    }
    const first = (await db('nivaro_workspaces').orderBy('created_at').select('id').first()) as
      | { id: string }
      | undefined
    if (first?.id) {
      _defaultWorkspaceIds.set(tenant, first.id)
      return first.id
    }
    // No workspace at all: a fresh self-hosted install (only /admin/provision seeds one). Rows
    // written with this id (roles, collections) reference nivaro_workspaces, so the default
    // workspace must exist — create it once instead of answering every such write 422. The id
    // is the one this lookup always fell back to, so nothing changes which rows a caller gets.
    // Cloud mode never creates it: provisioning owns a tenant's workspace rows, and a request
    // racing provision must not leave the tenant with two.
    if (!isMultiTenant()) await ensureDefaultWorkspaceRow()
    _defaultWorkspaceIds.set(tenant, DEFAULT_WORKSPACE)
    return DEFAULT_WORKSPACE
  } catch {
    // Table missing (pre-migration) — fall back to the constant without caching.
    return DEFAULT_WORKSPACE
  }
}

/**
 * A database with no workspace at all gets the seeded default one (the row a fresh self-hosted
 * install creates on first use, above). A Hub shared deployment runs it for each app once its
 * migrations are done (services/tenancy/app-migrations.ts), inside that app's context; a
 * database that has any workspace is left as it is.
 */
export async function ensureDefaultWorkspace(): Promise<void> {
  const any = await db('nivaro_workspaces').select('id').first()
  if (!any) await ensureDefaultWorkspaceRow()
}

/** Insert the seeded default workspace row when missing; a concurrent insert is fine. */
async function ensureDefaultWorkspaceRow(): Promise<void> {
  try {
    await db('nivaro_workspaces').insert({
      id: DEFAULT_WORKSPACE,
      name: 'Default',
      slug: 'default'
    })
  } catch (err) {
    const again = await db('nivaro_workspaces')
      .where({ id: DEFAULT_WORKSPACE })
      .select('id')
      .first()
      .catch(() => null)
    if (!again) throw err
  }
}

/** Test helper / invalidation after workspace deletion. */
export function clearDefaultWorkspaceCache(): void {
  _defaultWorkspaceIds.clear()
}

// ─── Partner workspaces (never selectable) ────────────────────────────────────

const PARTNER_WS_TTL_MS = 30_000
/** After a failed read, look again this soon (the stale answer, or none, stands meanwhile). */
const PARTNER_WS_RETRY_MS = 5_000
const EMPTY: ReadonlySet<string> = new Set()
const partnerWs = appBox<{ at: number; ids: ReadonlySet<string> } | null>(() => null)

/**
 * The ids (lower case) of this app's partner workspaces (nivaro_workspaces.kind = 'partner',
 * migration 603). A partner workspace is configured through the admin routes and never worked in,
 * so no one selects it (workspaceAllowed). Cached 30 s per app; none when the partner tables are
 * missing. Never throws: a failed read keeps the last answer (stale-if-error) or, with none yet,
 * answers none — staff requests never fail on a partner-table blip; a partner host's workspace is
 * pinned by the host, never chosen here.
 */
export async function partnerWorkspaceIds(): Promise<ReadonlySet<string>> {
  const hit = partnerWs.value
  if (hit && Date.now() - hit.at < PARTNER_WS_TTL_MS) return hit.ids
  try {
    const ids = (await partnerTablesPresent())
      ? new Set(
          (
            (await db('nivaro_workspaces').where('kind', 'partner').select('id')) as Array<{
              id: unknown
            }>
          ).map((r) => String(r.id).toLowerCase())
        )
      : EMPTY
    partnerWs.value = { at: Date.now(), ids }
    return ids
  } catch {
    const ids = hit?.ids ?? EMPTY
    partnerWs.value = { at: Date.now() - PARTNER_WS_TTL_MS + PARTNER_WS_RETRY_MS, ids }
    return ids
  }
}

/** Drops the cached partner workspace ids (a workspace was created or its kind changed). */
export function forgetPartnerWorkspaceIds(): void {
  partnerWs.reset()
}

onPermissionCacheReset(() => forgetPartnerWorkspaceIds())

// ─── Workspace membership ─────────────────────────────────────────────────────

/**
 * May this caller work in `workspaceId`? There is no membership table: a role's
 * own workspace is its membership. Admins may use any workspace, anyone may use
 * the default one, a role with no workspace may use any, and a role tied to a
 * workspace only that one. The same rule as POST /workspaces/:id/switch
 * (routes/workspaces.ts mayUseWorkspace), but synchronous: it reads the role row
 * authenticate already loaded, so it costs nothing per request.
 * A partner workspace (`partnerWorkspaces`, from partnerWorkspaceIds) is never allowed, to anyone,
 * admins included: it is configured through the admin routes, never worked in.
 */
export function workspaceAllowed(
  isAdmin: boolean | undefined,
  role: Pick<Role, 'workspace'> | null | undefined,
  workspaceId: string,
  defaultId: string,
  partnerWorkspaces: ReadonlySet<string> = EMPTY
): boolean {
  const want = workspaceId.toLowerCase()
  if (partnerWorkspaces.has(want)) return false
  if (isAdmin) return true
  if (want === defaultId.toLowerCase()) return true
  if (!role) return false
  return !role.workspace || String(role.workspace).toLowerCase() === want
}

// The x-workspace header and default id parked by resolveWorkspace when it ran
// before the request was signed in (the app-level hook runs before every
// route's authenticate); settleWorkspaceHeader decides once identity is known.
const PENDING = Symbol('nivaro.workspaceHeader')
type Parked = { header: string; defaultId: string; partner: ReadonlySet<string> }
type ParkedRequest = FastifyRequest & { [PENDING]?: Parked }

function headerValue(req: FastifyRequest): string | undefined {
  const raw = req.headers['x-workspace']
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  return v || undefined
}

/** The workspace for a signed-in caller: the header when they may use it, else
 * their current workspace (never a partner workspace), else the default. */
function pickForUser(
  req: FastifyRequest,
  header: string | undefined,
  defaultId: string,
  partner: ReadonlySet<string>
): string {
  if (header && workspaceAllowed(req.isAdmin, req.userRole, header, defaultId, partner))
    return header
  return notPartner(req.user?.current_workspace as string | null | undefined, defaultId, partner)
}

/** `id` unless it is missing or a partner workspace; the default then. */
function notPartner(
  id: string | null | undefined,
  defaultId: string,
  partner: ReadonlySet<string>
): string {
  return id && !partner.has(String(id).toLowerCase()) ? id : defaultId
}

/**
 * Call once the request's identity is known (authenticate's hydrateRole). A
 * header parked before sign-in is honoured only for a workspace the caller may
 * use; otherwise the caller's current workspace, then the default. No-op when
 * nothing is parked. Synchronous — no DB.
 */
export function settleWorkspaceHeader(req: FastifyRequest): void {
  const parked = (req as ParkedRequest)[PENDING]
  if (!parked) return
  delete (req as ParkedRequest)[PENDING]
  if (!req.user) return
  req.workspaceId = pickForUser(req, parked.header, parked.defaultId, parked.partner)
}

export async function resolveWorkspace(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // Header first (API clients, the admin app), then the user's
  // current_workspace, then the default. The header is honoured only for a
  // workspace the caller belongs to (workspaceAllowed).
  // A partner host pins its own workspace (PARTNER_HOSTS `workspace`, or the database host's
  // partner workspace): the x-workspace header and the person's current workspace are never read
  // there; no workspace set = the default.
  const partner = partnerHostOf(req)
  if (partner) {
    delete (req as ParkedRequest)[PENDING]
    req.workspaceId = partner.workspace ?? (await fetchDefaultWorkspaceId())
    return
  }
  const header = headerValue(req)
  const defaultId = await fetchDefaultWorkspaceId()
  // Partner workspaces are never selected here (configured through the admin routes only).
  const partnerIds = await partnerWorkspaceIds()
  if (req.user?.id) {
    delete (req as ParkedRequest)[PENDING]
    if (header || req.user.current_workspace !== undefined) {
      req.workspaceId = pickForUser(req, header, defaultId, partnerIds)
      return
    }
    // A user object without the column (some test / service callers): read it.
    try {
      const user = await db('nivaro_users')
        .where({ id: req.user.id })
        .select('current_workspace')
        .first()
      req.workspaceId = notPartner(user?.current_workspace as string | null, defaultId, partnerIds)
      return
    } catch {
      // fall through to default
    }
  } else if (header) {
    // Not signed in yet: never trust the header on its own. Park it for
    // settleWorkspaceHeader; until then the request is in the default workspace.
    ;(req as ParkedRequest)[PENDING] = { header, defaultId, partner: partnerIds }
  }
  req.workspaceId = defaultId
}
