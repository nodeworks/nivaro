import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../../db/index.js'
import { partnerHostOf } from '../partner-hosts.js'
import { partnerConfig, partnerTablesPresent } from './config.js'
import { type PartnerErrorCode, PartnerRefusal } from './errors.js'
import {
  approvePartnerInvite,
  createPartnerInvite,
  listPartnerInvites,
  revokePartnerInvite
} from './invites.js'
import {
  createPartnerOrg,
  listPartnerMembers,
  partnerAdminError,
  partnerCallerOf,
  resetPartnerFactor,
  setPartnerMemberStatus,
  setPartnerOrgAdmin
} from './membership.js'
import { countPartnerApiCall } from './rate-limit.js'
import { PARTNER_IDENT_RE, type PartnerMay } from './types.js'
import { PARTNER_MAY_MANY_MAX, partnerMayOnMany, partnerWallOf } from './wall.js'

/**
 * The extension side of partner workspaces (ctx.partners in extensions/loader.ts): an extension
 * route on a partner host asks who the partner caller is, which records their organisation sees,
 * and (from its own staff routes, after its own permission check) manages an organisation's
 * people and invitations through the same services the admin routes use.
 *
 * Every call fails closed and throws a coded error (`code` + `statusCode`): the partner
 * refusals (PartnerRefusal: NOT_FOUND 404, NOT_ALLOWED 403, INVALID 400, RATE_LIMITED 429,
 * BUSY 503), PARTNER_SETUP_INCOMPLETE 403 for a setup-only session on a partner host, and the
 * services' own staff errors (PARTNER_INVITE_USED 409, PARTNER_SESSIONS_NOT_ENDED 503, ...) with
 * their plain words. A service's 404 (organisation, person, invitation or linked record not
 * found) answers NOT_FOUND.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const lower = (v: unknown) => String(v ?? '').toLowerCase()
const refuse = (code: PartnerErrorCode) => new PartnerRefusal(code)

export type PartnerExtensionCaller = {
  userId: string
  orgId: string
  /** The organisation's linked item (its row of the workspace's organisation collection). */
  orgItem: string
  workspaceId: string
  isOrgAdmin: boolean
}

// ─── the partner caller ───────────────────────────────────────────────────────

/** One answer per request object: asking twice in one request counts the limit once. */
const callerOfRequest = new WeakMap<object, Promise<PartnerExtensionCaller>>()

/**
 * The partner caller of an extension route's request (the route already ran authentication):
 * the same judgement as routes/partner/guard.ts requirePartnerCaller — a (non-strict) partner
 * host that pins a workspace, a signed-in user the wall reads as a partner of THAT workspace —
 * then the same per-user partner API limit (countPartnerApiCall). A setup-only session on a
 * partner host answers PARTNER_SETUP_INCOMPLETE 403 (the front end sends it to set-up); anything
 * else that is not a partner caller answers NOT_FOUND. RATE_LIMITED over the limit; BUSY when
 * Redis or the partner settings cannot be read.
 */
export function partnerExtensionCaller(req: FastifyRequest): Promise<PartnerExtensionCaller> {
  if (!req || typeof req !== 'object') return Promise.reject(refuse('NOT_FOUND'))
  let p = callerOfRequest.get(req)
  if (!p) {
    p = judgeCaller(req)
    callerOfRequest.set(req, p)
  }
  return p
}

async function judgeCaller(req: FastifyRequest): Promise<PartnerExtensionCaller> {
  let host: ReturnType<typeof partnerHostOf>
  try {
    host = partnerHostOf(req)
  } catch {
    throw refuse('NOT_FOUND')
  }
  if (!host || host.strict || !host.workspace) throw refuse('NOT_FOUND')
  if (req.partnerSetupOnly === true)
    throw partnerAdminError(
      403,
      'PARTNER_SETUP_INCOMPLETE',
      'Finish setting up your second factor first.'
    )
  const user = req.user
  if (!user || user.id == null || String(user.id) === '') throw refuse('NOT_FOUND')
  // The wall reads a failed settings read as "deny"; here it is BUSY (try again), not NOT_FOUND.
  try {
    await partnerConfig()
  } catch {
    throw refuse('BUSY')
  }
  const wall = await partnerWallOf(user, req)
  if (wall.kind !== 'partner' || lower(wall.caller.workspaceId) !== lower(host.workspace))
    throw refuse('NOT_FOUND')
  const redis = (req.server as { redis?: FastifyInstance['redis'] } | undefined)?.redis
  const over = await countPartnerApiCall(redis, wall.caller.userId)
  if (over) throw refuse(over)
  return {
    userId: wall.caller.userId,
    orgId: wall.caller.orgId,
    orgItem: wall.caller.orgItemId,
    workspaceId: wall.caller.workspaceId,
    isOrgAdmin: wall.caller.isOrgAdmin
  }
}

// ─── what the caller's organisation sees ──────────────────────────────────────

export type PartnerVisibleInput = {
  caller?: { userId: string; orgId?: string; workspaceId?: string }
  userId?: string
  collection: string
  items: Array<string | number>
}

/**
 * Which of `items` the partner's organisation may see now in `collection` (the wall: the view's
 * sharing field, or an unexpired manual / code share; own child rows), with the effective level
 * — one query (wall.ts partnerMayOnMany). The person must be an active member of an active
 * organisation (NOT_FOUND otherwise; a `caller` naming another organisation or workspace than
 * the person's own is NOT_FOUND too). More than PARTNER_MAY_MANY_MAX items, or an item that is
 * not a string / number, is INVALID. No partner view of the collection = an empty map.
 */
export async function partnerExtensionVisible(
  input: PartnerVisibleInput
): Promise<Map<string, PartnerMay>> {
  const userId = input?.caller?.userId ?? input?.userId
  if (typeof userId !== 'string' || userId === '') throw refuse('INVALID')
  const collection = input?.collection
  if (typeof collection !== 'string' || !PARTNER_IDENT_RE.test(collection)) throw refuse('INVALID')
  const items = input?.items
  if (!Array.isArray(items) || items.length > PARTNER_MAY_MANY_MAX) throw refuse('INVALID')
  for (const it of items)
    if (!(typeof it === 'string' || (typeof it === 'number' && Number.isFinite(it))))
      throw refuse('INVALID')
  let caller: Awaited<ReturnType<typeof partnerCallerOf>>
  try {
    caller = await partnerCallerOf(userId)
  } catch {
    throw refuse('BUSY')
  }
  if (!caller) throw refuse('NOT_FOUND')
  const asked = input.caller
  if (asked?.orgId != null && lower(asked.orgId) !== lower(caller.orgId)) throw refuse('NOT_FOUND')
  if (asked?.workspaceId != null && lower(asked.workspaceId) !== lower(caller.workspaceId))
    throw refuse('NOT_FOUND')
  if (items.length === 0) return new Map()
  return partnerMayOnMany(caller, collection, items)
}

// ─── organisations by linked item ─────────────────────────────────────────────

type OrgRow = { id: string; workspace_id: string; linked_item: string; status: string }

function cleanItem(raw: unknown): string {
  const v = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : ''
  if (!v || v.length > 64) throw refuse('INVALID')
  return v
}

function cleanWorkspace(raw: unknown): string | null {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw refuse('INVALID')
  return raw
}

async function readConfig() {
  try {
    return await partnerConfig()
  } catch {
    throw refuse('BUSY')
  }
}

/** The organisations (any status) linked to `item` in a configured partner workspace
 *  (`workspace` only, when given). */
async function orgsForItem(item: string, workspace: string | null): Promise<OrgRow[]> {
  if (!(await partnerTablesPresent())) return []
  const cfg = await readConfig()
  const rows = (await db('nivaro_partner_orgs')
    .where('linked_item', item)
    .select('id', 'workspace_id', 'linked_item', 'status')) as Array<Record<string, unknown>>
  return rows
    .filter((r) => cfg.workspaces.has(lower(r.workspace_id)))
    .filter((r) => !workspace || lower(r.workspace_id) === lower(workspace))
    .map((r) => ({
      id: String(r.id),
      workspace_id: String(r.workspace_id),
      linked_item: String(r.linked_item),
      status: String(r.status ?? '')
    }))
}

/** The one organisation linked to `orgItem` (null = none). The same linked item as an
 *  organisation in more than one partner workspace, with no `workspace` named, is INVALID. */
async function orgForItem(orgItem: unknown, workspace: unknown): Promise<OrgRow | null> {
  const rows = await orgsForItem(cleanItem(orgItem), cleanWorkspace(workspace))
  if (rows.length > 1) throw refuse('INVALID')
  return rows[0] ?? null
}

/** Staff errors keep their code and words; a service's "not found" (404) answers NOT_FOUND. */
function mapped(err: unknown): unknown {
  if (err instanceof PartnerRefusal) return err
  if ((err as { statusCode?: unknown })?.statusCode === 404) return refuse('NOT_FOUND')
  return err
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw mapped(err)
  }
}

/** `by` is the staff person acting: a non-empty id that is not a partner account (a partner, or
 *  an account whose check fails, is NOT_ALLOWED). */
async function staffBy(by: unknown): Promise<string> {
  const id = typeof by === 'string' ? by.trim() : ''
  if (!id || id.length > 64) throw refuse('INVALID')
  const wall = await partnerWallOf({ id })
  if (wall.kind !== 'internal') throw refuse('NOT_ALLOWED')
  return id
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(v as string | number)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// ─── members ──────────────────────────────────────────────────────────────────

export type PartnerExtensionMember = {
  userId: string
  email: string
  firstName: string | null
  lastName: string | null
  /** The person's own state (an organisation that is off refuses everyone whatever this says). */
  status: 'active' | 'pending' | 'disabled'
  isOrgAdmin: boolean
}

/** The people of the organisation linked to `orgItem`, oldest first; unknown organisation = []. */
export async function partnerExtensionMembers(input: {
  orgItem: string
  workspace?: string | null
}): Promise<PartnerExtensionMember[]> {
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) return []
  const rows = await run(() => listPartnerMembers(org.id))
  return rows.map((r) => ({
    userId: r.userId,
    email: r.email,
    firstName: r.firstName,
    lastName: r.lastName,
    status: r.status === 'active' || r.status === 'pending' ? r.status : 'disabled',
    isOrgAdmin: r.isOrgAdmin
  }))
}

// ─── staff management ─────────────────────────────────────────────────────────

/** Whether `collection` has a row `item` (a failed read = no). */
async function itemExists(collection: string, item: string): Promise<boolean> {
  if (!PARTNER_IDENT_RE.test(collection) || /^(nivaro|directus)_/i.test(collection)) return false
  try {
    return !!(await db(collection).where('id', item).first('id'))
  } catch {
    return false
  }
}

/**
 * The organisation linked to `orgItem`, made when there is none (createPartnerOrg: name, email
 * domains, the linked record must exist). An existing one is answered as it is (nothing
 * changed). Without `workspace`: an organisation already linked to the item in exactly one
 * partner workspace is that one; else the one partner workspace whose organisation collection
 * has the row, or the only partner workspace there is; anything else is INVALID.
 */
export async function partnerExtensionEnsureOrg(input: {
  orgItem: string
  workspace?: string | null
  name: string
  emailDomains?: string[]
  by: string
}): Promise<{ orgId: string; created: boolean }> {
  const by = await staffBy(input?.by)
  const item = cleanItem(input?.orgItem)
  const workspace = cleanWorkspace(input?.workspace)
  if (!(await partnerTablesPresent())) throw refuse('NOT_FOUND')
  const cfg = await readConfig()
  let wsId: string
  if (workspace) {
    const ws = cfg.workspaces.get(lower(workspace))
    if (!ws) throw refuse('NOT_FOUND')
    wsId = ws.workspaceId
  } else {
    const existing = await orgsForItem(item, null)
    if (existing.length > 1) throw refuse('INVALID')
    if (existing.length === 1) return { orgId: existing[0].id, created: false }
    const all = [...cfg.workspaces.values()]
    const withRow: string[] = []
    for (const ws of all) if (await itemExists(ws.orgCollection, item)) withRow.push(ws.workspaceId)
    if (withRow.length === 1) wsId = withRow[0]
    else if (all.length === 1) wsId = all[0].workspaceId
    else throw refuse('INVALID')
  }
  const found = (await orgsForItem(item, wsId))[0]
  if (found) return { orgId: found.id, created: false }
  try {
    const { id } = await createPartnerOrg({
      workspaceId: wsId,
      linkedItem: item,
      name: input?.name,
      emailDomains: input?.emailDomains ?? [],
      by
    })
    return { orgId: id, created: true }
  } catch (err) {
    // Another call made it first: that one is the organisation.
    if ((err as { code?: unknown })?.code === 'PARTNER_ORG_EXISTS') {
      const again = (await orgsForItem(item, wsId))[0]
      if (again) return { orgId: again.id, created: false }
    }
    throw mapped(err)
  }
}

export type PartnerExtensionInvite = {
  id: number
  email: string
  status: 'open' | 'waiting_for_staff' | 'used' | 'revoked' | 'expired'
  expiresAt: string | null
  createdAt: string | null
  invitedBy: string | null
}

/** The invitations of the organisation linked to `orgItem`, newest first (never the code or its
 *  hash); unknown organisation = []. */
export async function partnerExtensionInvites(input: {
  orgItem: string
  workspace?: string | null
}): Promise<PartnerExtensionInvite[]> {
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) return []
  const rows = await run(() => listPartnerInvites(org.id))
  return rows.map((r) => ({
    id: r.id,
    email: String(r.email ?? ''),
    status: r.state === 'waiting' ? 'waiting_for_staff' : r.state,
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
    invitedBy: r.invited_by == null || r.invited_by === '' ? null : String(r.invited_by)
  }))
}

/** A staff invitation into the organisation linked to `orgItem` (createPartnerInvite, asStaff:
 *  it mails the link itself). Unknown organisation = NOT_FOUND. */
export async function partnerExtensionInvite(
  app: FastifyInstance,
  input: { orgItem: string; workspace?: string | null; email: string; by: string }
): Promise<{ inviteId: number; needsStaffApproval: boolean; existingAccount?: true }> {
  const by = await staffBy(input?.by)
  if (typeof input?.email !== 'string') throw refuse('INVALID')
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) throw refuse('NOT_FOUND')
  return run(() =>
    createPartnerInvite(app, { orgId: org.id, email: input.email, by, asStaff: true })
  )
}

function inviteId(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isInteger(n) || n <= 0) throw refuse('INVALID')
  return n
}

/** Staff let an invitation that waits for them through (a fresh code, sent now). */
export async function partnerExtensionApproveInvite(
  app: FastifyInstance,
  input: { id: number; by: string }
): Promise<void> {
  const by = await staffBy(input?.by)
  const id = inviteId(input?.id)
  await run(() => approvePartnerInvite(app, id, by))
}

/** Staff withdraw an invitation. */
export async function partnerExtensionRevokeInvite(input: {
  id: number
  by: string
}): Promise<void> {
  const by = await staffBy(input?.by)
  const id = inviteId(input?.id)
  await run(() => revokePartnerInvite(id, by))
}

/** Staff turn a partner person off (sessions end everywhere) or on. Not a partner = NOT_FOUND. */
export async function partnerExtensionSetMemberStatus(
  app: FastifyInstance,
  input: { userId: string; status: 'active' | 'disabled'; by: string }
): Promise<void> {
  const by = await staffBy(input?.by)
  if (input?.status !== 'active' && input?.status !== 'disabled') throw refuse('INVALID')
  const userId = typeof input?.userId === 'string' ? input.userId : ''
  await run(() => setPartnerMemberStatus(app, userId, input.status, by))
}

/** Staff make a partner person their organisation's admin, or not. Not a partner = NOT_FOUND. */
export async function partnerExtensionSetOrgAdmin(input: {
  userId: string
  isOrgAdmin: boolean
  by: string
}): Promise<void> {
  const by = await staffBy(input?.by)
  if (typeof input?.isOrgAdmin !== 'boolean') throw refuse('INVALID')
  const userId = typeof input?.userId === 'string' ? input.userId : ''
  await run(() => setPartnerOrgAdmin(userId, input.isOrgAdmin, by))
}

/** Staff reset a partner person's lost second factor (a 24 h setup window; every session ends).
 *  Not a partner = NOT_FOUND. */
export async function partnerExtensionResetFactor(
  app: FastifyInstance,
  input: { userId: string; by: string }
): Promise<void> {
  const by = await staffBy(input?.by)
  const userId = typeof input?.userId === 'string' ? input.userId : ''
  await run(() => resetPartnerFactor(app, userId, by))
}
