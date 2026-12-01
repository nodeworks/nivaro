import type { FastifyRequest } from 'fastify'
import type { User } from '../types.js'
import { maintenanceExemptCaller } from './maintenance-freeze.js'

/**
 * Ask AI for ADMINISTRATORS on their own session (Rob 2026-11-18: "for admins this
 * AI should not be a restriction … just log it and make it reversible").
 *
 * Who qualifies is the one caller the maintenance freeze lets write: an administrator
 * (role), signed in with a SESSION as themselves — never View-as, an API key (scoped or
 * not), a static token, a phone/device token, an OAuth/MCP connection or an MCP tool call,
 * and never a machine account. Everyone else keeps today's limits (200 records a
 * proposal, no deletes).
 *
 * The mark rides a COPY of the user object under a module-private symbol: it cannot come
 * from JSON, the database or a request body, and the request's own `req.user` (which an
 * identity cache may share with the next request) is never mutated. What an unbounded
 * proposal changes always runs as a plan — background, chunked, progress, cancellable —
 * and keeps what it needs to be undone (services/ai-undo-store.ts).
 */

const UNBOUNDED: unique symbol = Symbol('nivaro.aiAdminUnbounded')
/**
 * Special permission `core.ai.bulk_plans`: a NON-admin on their own session whose proposals may
 * name more than 200 records (always as a plan). A second, weaker mark: never deletes, never the
 * administrator's owners_of reach, never the administrator prompt.
 */
const BULK_HOLDER: unique symbol = Symbol('nivaro.aiBulkPlansHolder')
/** Set on a request by noteAiBulkPlans once the holding is confirmed (never from input). */
const REQ_BULK_HOLDER: unique symbol = Symbol('nivaro.aiBulkPlansRequest')

type Marked = User & { [UNBOUNDED]?: true; [BULK_HOLDER]?: true }

/** Records one proposal may touch for everyone else (the old cap, unchanged). */
export const AI_PROPOSAL_MAX = 200

/**
 * Records one administrator proposal may resolve — a memory guard for the id list the
 * plan keeps (≈10 bytes an id), not a policy. Past it the AI is told to split the change
 * (by a field such as region), never to "ask an administrator" or "use an import".
 */
export const AI_ADMIN_PROPOSAL_MAX = 1_000_000

/** A real administrator on their own session (see the module comment). */
export function aiAdminUnboundedRequest(req: FastifyRequest | null | undefined): boolean {
  if (!req?.user) return false
  if (!maintenanceExemptCaller(req)) return false
  const r = req as FastifyRequest & {
    apiKeyId?: unknown
    apiKeySimulatedId?: unknown
    masqueradeAdminId?: unknown
  }
  if (r.apiKeyId != null || r.apiKeySimulatedId != null || r.masqueradeAdminId) return false
  return true
}

/** A copy of `user` carrying the administrator mark. */
export function withAiAdminUnbounded(user: User): User {
  return { ...(user as Marked), [UNBOUNDED]: true } as User
}

/** True only for a user object marked by this module (spread copies keep the mark). */
export function isAiAdminUnbounded(user: User | null | undefined): boolean {
  return (user as Marked | null | undefined)?.[UNBOUNDED] === true
}

/**
 * The person signed in as THEMSELVES (the same caller rule as the administrator mark, without the
 * admin role): a session, never View-as, an API key, a token, an MCP call or a machine account.
 */
export function aiOwnSessionCaller(req: FastifyRequest | null | undefined): boolean {
  if (!req?.user) return false
  if (req.authMethod !== 'session') return false
  const r = req as FastifyRequest & {
    apiKeyId?: unknown
    apiKeySimulatedId?: unknown
    masqueradeAdminId?: unknown
    mcpInner?: unknown
  }
  if (r.apiKeyId != null || r.apiKeySimulatedId != null || r.masqueradeAdminId || r.mcpInner)
    return false
  const kind = (req.user as { account_kind?: string | null }).account_kind
  return !kind
}

/**
 * Notes on the request whether a non-admin on their own session holds `core.ai.bulk_plans`, so
 * aiUserFor (synchronous) can mark them. Call it before aiUserFor on a route that builds or runs
 * plans. An administrator needs nothing (their own mark wins).
 */
export async function noteAiBulkPlans(req: FastifyRequest): Promise<void> {
  if (!req?.user || req.isAdmin || !aiOwnSessionCaller(req)) return
  const { hasPermission } = await import('./special-permissions.js')
  const { AI_BULK_PLANS } = await import('./core-permissions/ai-comms-reports.js')
  if (await hasPermission(req.user, AI_BULK_PLANS, req)) {
    ;(req as FastifyRequest & { [REQ_BULK_HOLDER]?: true })[REQ_BULK_HOLDER] = true
  }
}

/** A copy of `user` carrying the bulk-plans holder mark. */
export function withAiBulkPlans(user: User): User {
  return { ...(user as Marked), [BULK_HOLDER]: true } as User
}

/** True for a user marked as a `core.ai.bulk_plans` holder (not an administrator). */
export function isAiBulkPlansHolder(user: User | null | undefined): boolean {
  return (user as Marked | null | undefined)?.[BULK_HOLDER] === true
}

/** No 200-record limit: the administrator mark or the bulk-plans holder mark. */
export function isAiUnbounded(user: User | null | undefined): boolean {
  return isAiAdminUnbounded(user) || isAiBulkPlansHolder(user)
}

/** The user Ask AI should act as for this request: marked when the request qualifies. */
export function aiUserFor(req: FastifyRequest): User {
  const user = req.user as User
  if (aiAdminUnboundedRequest(req)) return withAiAdminUnbounded(user)
  if ((req as FastifyRequest & { [REQ_BULK_HOLDER]?: true })[REQ_BULK_HOLDER] === true)
    return withAiBulkPlans(user)
  return user
}

/** aiUserFor after noteAiBulkPlans: the one call a plan route makes. */
export async function aiPlanUserFor(req: FastifyRequest): Promise<User> {
  await noteAiBulkPlans(req)
  return aiUserFor(req)
}

/** How many records a proposal by this user may name. */
export function proposalCap(user: User | null | undefined): number {
  return isAiUnbounded(user) ? AI_ADMIN_PROPOSAL_MAX : AI_PROPOSAL_MAX
}
