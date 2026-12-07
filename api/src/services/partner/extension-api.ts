import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../../db/index.js'
import { appMap } from '../app-state.js'
import { partnerHostOf } from '../partner-hosts.js'
import { announceRecordAspect } from '../record-events.js'
import { captureTenant } from '../tenant-capture.js'
import { emitPartnerEvent } from './bus.js'
import { partnerConfig, partnerTablesPresent, partnerViewFor } from './config.js'
import { type PartnerErrorCode, PartnerRefusal } from './errors.js'
import { listPartnerFileShares, sharePartnerFile, unsharePartnerFiles } from './file-shares.js'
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
import {
  notifyPartnerOrg,
  PARTNER_NOTIFY_KIND_RE,
  PARTNER_NOTIFY_MESSAGE_MAX,
  PARTNER_NOTIFY_SUBJECT_MAX,
  partnerNotifyPathOk
} from './notify.js'
import { countPartnerApiCall } from './rate-limit.js'
import { codeSharePartnerRecord, partnerItemKey } from './shares.js'
import {
  editPartnerThreadComment,
  listPartnerThreads,
  type PartnerThreadRow,
  postPartnerThreadComment
} from './thread.js'
import {
  PARTNER_IDENT_RE,
  PARTNER_MAY_RANK,
  type PartnerBusEvent,
  type PartnerCaller,
  type PartnerMay
} from './types.js'
import {
  PARTNER_MAY_MANY_MAX,
  partnerFieldShareOrgs,
  partnerMayOn,
  partnerMayOnMany,
  partnerWallOf
} from './wall.js'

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

// ─── code shares ──────────────────────────────────────────────────────────────

/**
 * ctx.partners.share: a 'code' share (reference `ext:<extension id>`) by linked item
 * (shares.ts codeSharePartnerRecord). Only a NEW share tells the organisation (share_added,
 * about the stored record key), and not even that when `quiet` is true.
 */
export async function partnerExtensionShare(
  app: FastifyInstance,
  extId: string,
  input: {
    collection: string
    item: string
    orgItem: string
    workspace?: string | null
    may?: PartnerMay
    quiet?: boolean
  }
): Promise<{ id: number }> {
  const done = await codeSharePartnerRecord({
    action: 'share',
    collection: String(input.collection),
    item: String(input.item),
    orgItem: String(input.orgItem),
    workspace: input.workspace ?? null,
    may: input.may,
    sourceRef: `ext:${extId}`,
    by: null
  })
  if (done.created && input.quiet !== true)
    await notifyPartnerOrg(app, done.orgId, {
      kind: 'share_added',
      collection: String(input.collection),
      item: done.item ?? String(input.item)
    })
  return { id: done.id as number }
}

// ─── touch: tell the partner streams a record changed ─────────────────────────

/** Touches of one record within this window (per process) make one event, sent at its end. */
export const PARTNER_TOUCH_COALESCE_MS = 1000

/** touch key → this process's pending send and the count it answered (per app). */
const touchWindows = appMap<string, { timer: ReturnType<typeof setTimeout>; count: number }>()

type TouchLog = { log?: { warn?: (o: unknown, msg?: string) => void } } | null | undefined

export type PartnerTouchInput = {
  collection: string
  item: string | number
  workspace?: string | null
  /** Only the organisation linked to this item (resolved like share / unshare). */
  orgItem?: string | null
  /** Only organisations whose level on the record is at least this. Default 'read'. */
  minMay?: PartnerMay | null
}

/**
 * ctx.partners.touch: an extension's explicit "this record changed" for the partner streams —
 * e.g. a staff action stored in another table (a round, an answer, a file) that the partner's
 * view of the record does not show as a field. Puts ONE `record_changed` (ids only, no field
 * names, marked `touch`) on the partner bus at the end of a PARTNER_TOUCH_COALESCE_MS window
 * (a burst of touches with the same input = one event, and one count: the window is checked
 * before any read); the bus relays it to the other replicas, and each stream sends it only when
 * its organisation's level on the row at send time is at least `minMay` (the wall; the
 * changed-fields rule is skipped for a touch). `workspace` keeps it to that partner workspace,
 * `orgItem` to that one organisation (an unknown, ambiguous or inactive one = 0, nothing sent):
 * a record that left an organisation whose old share still stands is touched for the new one
 * only.
 *
 * Answers how many active organisations may see the record now at `minMay` or above (0 when
 * none, no partner view, an unknown record or the tables missing: then nothing is sent). Never
 * throws (a failure is logged and answers 0).
 */
export async function partnerExtensionTouch(
  app: TouchLog,
  input: PartnerTouchInput
): Promise<number> {
  try {
    const collection = input?.collection
    if (typeof collection !== 'string' || !PARTNER_IDENT_RE.test(collection)) return 0
    const raw = input?.item
    const item = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : ''
    if (!item || item.length > 64) return 0
    const ws = input?.workspace == null || input.workspace === '' ? null : input.workspace
    if (ws !== null && (typeof ws !== 'string' || !UUID_RE.test(ws))) return 0
    const minMay = input?.minMay ?? 'read'
    if (minMay !== 'read' && minMay !== 'reply' && minMay !== 'edit') return 0
    const orgItem = input?.orgItem == null || input.orgItem === '' ? null : input.orgItem
    if (orgItem !== null && typeof orgItem !== 'string' && typeof orgItem !== 'number') return 0

    // Inside a window for the same touch: the same answer, no read, no second event.
    const winKey = [collection.toLowerCase(), item, lower(ws), lower(orgItem), minMay].join('\n')
    const open = touchWindows.get(winKey)
    if (open) return open.count

    if (!(await partnerTablesPresent())) return 0
    let only: OrgRow | null = null
    if (orgItem !== null) {
      only = await orgForItem(orgItem, ws)
      if (!only || only.status !== 'active') return 0
    }
    const key = await partnerItemKey(collection, item)
    if (key === null) return 0
    const count = await orgsSeeing(collection, key, ws, minMay, only?.id ?? null)
    if (count > 0)
      scheduleTouch(winKey, count, {
        kind: 'record_changed',
        collection,
        item: key,
        touch: true,
        ...(ws ? { workspace: ws } : {}),
        ...(only ? { orgId: only.id } : {}),
        ...(minMay !== 'read' ? { minMay } : {})
      })
    return count
  } catch (err) {
    try {
      app?.log?.warn?.(
        { err, collection: input?.collection },
        'partners.touch failed; nothing was sent'
      )
    } catch {
      /* no logger */
    }
    return 0
  }
}

function scheduleTouch(winKey: string, count: number, event: PartnerBusEvent): void {
  if (touchWindows.has(winKey)) return
  const inTenant = captureTenant()
  const timer = setTimeout(() => {
    // Out of the map first: a failed send can never leave the window open.
    touchWindows.delete(winKey)
    void inTenant(async () => emitPartnerEvent(event)).catch(() => {})
  }, PARTNER_TOUCH_COALESCE_MS)
  timer.unref?.()
  touchWindows.set(winKey, { timer, count })
}

/**
 * How many active organisations see `collection` row `key` now at `minMay` or above (in
 * `workspace`, or every partner workspace; only `onlyOrg` when given). Candidates — the
 * organisations a share row or the sharing field names, or the owner of a child row — are each
 * judged by the wall (partnerMayOn), never assumed.
 */
async function orgsSeeing(
  collection: string,
  key: string,
  workspace: string | null,
  minMay: PartnerMay,
  onlyOrg: string | null
) {
  const cfg = await partnerConfig()
  const seen = new Set<string>()
  for (const ws of cfg.workspaces.values()) {
    if (workspace && lower(ws.workspaceId) !== lower(workspace)) continue
    const view = await partnerViewFor(ws.workspaceId, collection)
    if (!view) continue
    let orgs: Array<Record<string, unknown>>
    if (view.ownerField || view.parentField) {
      // A child view. The wall needs BOTH the owner and the parent field (wall.ts childClause):
      // a view with only one of them shows its rows to no organisation, so none is counted
      // (and nothing is sent) — the same answer the wall gives every stream.
      if (!view.ownerField || !view.parentField || !PARTNER_IDENT_RE.test(view.ownerField)) continue
      // Only the row's owner organisation can see it.
      const row = (await db(collection).where('id', key).first(view.ownerField)) as
        | Record<string, unknown>
        | undefined
      const owner = row?.[view.ownerField]
      if (owner == null || owner === '') continue
      orgs = await db('nivaro_partner_orgs')
        .where('linked_item', String(owner))
        .select('id', 'workspace_id', 'linked_item', 'status')
    } else {
      const shared = (await db('nivaro_partner_shares')
        .whereIn('collection', [...new Set([collection, view.collection])])
        .where('item', key)
        .distinct('org_id')) as Array<{ org_id: unknown }>
      const byField = (await partnerFieldShareOrgs(collection, key)).filter(
        (o) => lower(o.workspaceId) === lower(ws.workspaceId)
      )
      const ids = [
        ...new Set([...shared.map((r) => String(r.org_id)), ...byField.map((o) => o.orgId)])
      ]
      if (ids.length === 0) continue
      orgs = await db('nivaro_partner_orgs')
        .whereIn('id', ids)
        .select('id', 'workspace_id', 'linked_item', 'status')
    }
    for (const o of orgs) {
      if (o.status !== 'active' || lower(o.workspace_id) !== lower(ws.workspaceId)) continue
      if (onlyOrg !== null && lower(o.id) !== lower(onlyOrg)) continue
      const caller: PartnerCaller = {
        userId: '',
        orgId: String(o.id),
        orgItemId: String(o.linked_item),
        workspaceId: ws.workspaceId,
        isOrgAdmin: false
      }
      const may = await partnerMayOn(caller, collection, key)
      if (may !== null && PARTNER_MAY_RANK[may] >= PARTNER_MAY_RANK[minMay]) seen.add(lower(o.id))
    }
  }
  return seen.size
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

/**
 * The organisations (any status) linked to `item`, resolved like shares.ts
 * partnerOrgIdForLinkedItem: with `workspace`, only that workspace (and only when it is a
 * configured partner workspace); without, every configured partner workspace, so the caller can
 * refuse more than one.
 */
async function orgsForItem(item: string, workspace: string | null): Promise<OrgRow[]> {
  if (!(await partnerTablesPresent())) return []
  const cfg = await readConfig()
  if (workspace && !cfg.workspaces.has(lower(workspace))) return []
  const q = db('nivaro_partner_orgs').where('linked_item', item)
  if (workspace)
    q.whereIn('workspace_id', [workspace, workspace.toLowerCase(), workspace.toUpperCase()])
  const rows = (await q.select('id', 'workspace_id', 'linked_item', 'status')) as Array<
    Record<string, unknown>
  >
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

/** The one organisation linked to `orgItem` (null = none). Without `workspace`, an item that is
 *  an organisation in more than one partner workspace is INVALID (name the workspace), never
 *  "the first". */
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

/** `by` is the staff person acting: an existing, active user who is not a partner account.
 *  Anything else (unknown, inactive, a partner, an account whose check fails) is NOT_ALLOWED. */
async function staffBy(by: unknown): Promise<string> {
  const id = typeof by === 'string' ? by.trim() : ''
  if (!id || !UUID_RE.test(id)) throw refuse('NOT_ALLOWED')
  let row: { status?: unknown } | undefined
  try {
    row = (await db('nivaro_users').where({ id }).first('id', 'status')) as
      | { status?: unknown }
      | undefined
  } catch {
    throw refuse('BUSY')
  }
  if (row?.status !== 'active') throw refuse('NOT_ALLOWED')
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

/**
 * The organisation linked to `orgItem`, made when there is none (createPartnerOrg: name, email
 * domains, the linked record must exist). An existing one is answered as it is (nothing
 * changed). `workspace` is required unless exactly one partner workspace exists (INVALID);
 * a workspace that is not a partner workspace is NOT_FOUND.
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
    const all = [...cfg.workspaces.values()]
    if (all.length !== 1) throw refuse('INVALID')
    wsId = all[0].workspaceId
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

// ─── notifications ────────────────────────────────────────────────────────────

/** An organisation's people told in the extension's own words (notify.ts notifyPartnerOrg). */
export async function partnerExtensionNotify(
  app: FastifyInstance,
  input: {
    orgItem: string
    workspace?: string | null
    userId?: string
    collection?: string
    item?: string
    minMay?: PartnerMay
    kind: string
    subject: string
    message: string
    path?: string
  }
): Promise<number> {
  const kind = input?.kind
  if (typeof kind !== 'string' || !PARTNER_NOTIFY_KIND_RE.test(kind)) throw refuse('INVALID')
  const { subject, message } = input
  if (typeof subject !== 'string' || !subject.trim()) throw refuse('INVALID')
  if (subject.length > PARTNER_NOTIFY_SUBJECT_MAX) throw refuse('INVALID')
  if (typeof message !== 'string' || message.length > PARTNER_NOTIFY_MESSAGE_MAX)
    throw refuse('INVALID')
  if (input.path !== undefined && !partnerNotifyPathOk(input.path)) throw refuse('INVALID')
  const minMay = input.minMay ?? 'read'
  if (minMay !== 'read' && minMay !== 'reply' && minMay !== 'edit') throw refuse('INVALID')
  const userId = input.userId
  if (userId !== undefined && (typeof userId !== 'string' || !UUID_RE.test(userId)))
    throw refuse('INVALID')
  // A record is named whole or not at all.
  const hasCollection = input.collection !== undefined
  const hasItem = input.item !== undefined
  if (hasCollection !== hasItem) throw refuse('INVALID')
  if (
    hasCollection &&
    (typeof input.collection !== 'string' || !PARTNER_IDENT_RE.test(input.collection))
  )
    throw refuse('INVALID')
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) throw refuse('NOT_FOUND')
  let item: string | undefined
  if (hasCollection) {
    const key = await run(() => partnerItemKey(input.collection as string, cleanItem(input.item)))
    // A record that is gone tells nobody (nothing to link to).
    if (key === null) return 0
    item = key
  }
  try {
    return await notifyPartnerOrg(app, org.id, {
      kind,
      text: { subject, message },
      ...(userId ? { userId } : {}),
      ...(hasCollection ? { collection: input.collection, item } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      minMay
    })
  } catch {
    return 0
  }
}

// ─── comment threads ──────────────────────────────────────────────────────────

/**
 * The same refresh a partner's own comment makes: the thread's organisation (only) is told the
 * record changed, so its coworkers' open pages re-read it. Never throws.
 */
export async function partnerTouchOrgThread(
  app: TouchLog,
  orgId: string,
  collection: string,
  item: string
): Promise<number> {
  try {
    const org = (await db('nivaro_partner_orgs')
      .where('id', orgId)
      .first('workspace_id', 'linked_item')) as
      | { workspace_id: unknown; linked_item: unknown }
      | undefined
    if (!org) return 0
    return await partnerExtensionTouch(app, {
      collection,
      item,
      workspace: String(org.workspace_id),
      orgItem: String(org.linked_item)
    })
  } catch {
    return 0
  }
}

function threadCollection(raw: unknown): string {
  if (typeof raw !== 'string' || !PARTNER_IDENT_RE.test(raw) || /^(nivaro|directus)_/i.test(raw))
    throw refuse('INVALID')
  return raw
}

/** ctx.partners.comments: the organisation threads on up to 500 records, keyed by item as asked. */
export async function partnerExtensionComments(input: {
  collection: string
  items: Array<string | number>
  orgItem?: string | null
  workspace?: string | null
}): Promise<Map<string, PartnerThreadRow[]>> {
  const collection = threadCollection(input?.collection)
  const items = input?.items
  if (!Array.isArray(items) || items.length > PARTNER_MAY_MANY_MAX) throw refuse('INVALID')
  const asked: string[] = []
  for (const it of items) {
    if (!(typeof it === 'string' || (typeof it === 'number' && Number.isFinite(it))))
      throw refuse('INVALID')
    const s = String(it)
    if (!s || s.length > 64) throw refuse('INVALID')
    asked.push(s)
  }
  const workspace = cleanWorkspace(input?.workspace)
  if (!(await partnerTablesPresent())) return new Map()
  if (input?.orgItem != null && input.orgItem !== '') {
    const org = await orgForItem(input.orgItem, workspace)
    if (!org) return new Map()
    return run(() =>
      listPartnerThreads({ collection, items: asked, orgs: new Map([[org.id, org.linked_item]]) })
    )
  }
  const cfg = await readConfig()
  const workspaces = new Set(
    [...cfg.workspaces.values()]
      .map((w) => lower(w.workspaceId))
      .filter((w) => !workspace || w === lower(workspace))
  )
  return run(() => listPartnerThreads({ collection, items: asked, workspaces }))
}

/** ctx.partners.comment: a staff comment (or answer) in an organisation's thread on a record. */
export async function partnerExtensionComment(
  app: FastifyInstance,
  input: {
    collection: string
    item: string
    orgItem: string
    workspace?: string | null
    text: string
    by: string
    replyTo?: string
    firstReplyOnly?: boolean
    quiet?: boolean
  }
): Promise<{ id: string; created: boolean }> {
  const by = await staffBy(input?.by)
  const collection = threadCollection(input?.collection)
  const raw = cleanItem(input?.item)
  if (typeof input?.text !== 'string') throw refuse('INVALID')
  if (input.replyTo !== undefined && typeof input.replyTo !== 'string') throw refuse('INVALID')
  if (input.firstReplyOnly !== undefined && typeof input.firstReplyOnly !== 'boolean')
    throw refuse('INVALID')
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org || org.status !== 'active') throw refuse('NOT_FOUND')
  const key = await run(() => partnerItemKey(collection, raw))
  if (key === null) throw refuse('NOT_FOUND')
  // The organisation must see the record now: a thread hangs on a record it can open.
  if ((await orgsSeeing(collection, key, org.workspace_id, 'read', org.id)) === 0)
    throw refuse('NOT_FOUND')
  const posted = await run(() =>
    postPartnerThreadComment({
      collection,
      item: key,
      orgId: org.id,
      userId: by,
      text: input.text,
      replyTo: input.replyTo ?? null,
      firstReplyOnly: input.firstReplyOnly === true
    })
  )
  if (posted.created) {
    announceRecordAspect(collection, key, '$comments')
    await partnerTouchOrgThread(app, org.id, collection, key)
    if (input.quiet !== true)
      await notifyPartnerOrg(app, org.id, { kind: 'comment_reply', collection, item: key })
  }
  return { id: posted.id, created: posted.created }
}

/** ctx.partners.editComment: a staff comment in an organisation's thread gets new words. */
export async function partnerExtensionEditComment(
  app: FastifyInstance,
  input: { id: string; text: string; by: string }
): Promise<void> {
  const by = await staffBy(input?.by)
  if (typeof input?.id !== 'string' || typeof input?.text !== 'string') throw refuse('INVALID')
  const done = await run(() => editPartnerThreadComment({ id: input.id, text: input.text, by }))
  announceRecordAspect(done.collection, done.item, '$comments')
  await partnerTouchOrgThread(app, done.orgId, done.collection, done.item)
}

// ─── file shares ──────────────────────────────────────────────────────────────

/** ctx.partners.shareFile: 'code' (an extension's share) or 'partner_upload' (an organisation
 *  member's own upload) on a record, by linked item. */
export async function partnerExtensionShareFile(
  app: FastifyInstance,
  input: {
    collection: string
    item: string
    fileId: string
    orgItem: string
    workspace?: string | null
    as?: 'code' | 'partner_upload'
    by?: string | null
  }
): Promise<{ id: number; created: boolean }> {
  const collection = threadCollection(input?.collection)
  const item = cleanItem(input?.item)
  if (typeof input?.fileId !== 'string' || !input.fileId) throw refuse('INVALID')
  const as = input.as ?? 'code'
  if (as !== 'code' && as !== 'partner_upload') throw refuse('INVALID')
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) throw refuse('NOT_FOUND')
  let by: string | null = null
  if (as === 'partner_upload') {
    // The upload is that organisation's own: the person must be one of its active members.
    if (typeof input.by !== 'string' || !UUID_RE.test(input.by)) throw refuse('NOT_ALLOWED')
    let member: unknown
    try {
      member = await db('nivaro_partner_members')
        .where({ user_id: input.by, org_id: org.id, status: 'active' })
        .first('user_id')
    } catch {
      throw refuse('BUSY')
    }
    if (!member) throw refuse('NOT_ALLOWED')
    by = input.by
  }
  const done = await run(() =>
    sharePartnerFile({ collection, item, fileId: input.fileId, orgId: org.id, source: as, by })
  )
  if (done.created) {
    const key = await partnerItemKey(collection, item).catch(() => null)
    if (key !== null) await partnerTouchOrgThread(app, org.id, collection, key)
  }
  return done
}

/** ctx.partners.unshareFile: takes this extension's ('code') file shares of a record away from
 *  one organisation. */
export async function partnerExtensionUnshareFile(
  app: FastifyInstance,
  input: {
    collection: string
    item: string
    orgItem: string
    workspace?: string | null
    fileId?: string
  }
): Promise<number> {
  const collection = threadCollection(input?.collection)
  const item = cleanItem(input?.item)
  if (input?.fileId !== undefined && (typeof input.fileId !== 'string' || !input.fileId))
    throw refuse('INVALID')
  const org = await orgForItem(input?.orgItem, input?.workspace)
  if (!org) throw refuse('NOT_FOUND')
  const removed = await run(() =>
    unsharePartnerFiles({ collection, item, orgId: org.id, fileId: input.fileId, source: 'code' })
  )
  if (removed > 0) {
    const key = await partnerItemKey(collection, item).catch(() => null)
    if (key !== null) await partnerTouchOrgThread(app, org.id, collection, key)
  }
  return removed
}

/** ctx.partners.fileShares: the file shares of a record (all sources), with each organisation's
 *  linked item (null = every organisation). */
export async function partnerExtensionFileShares(input: {
  collection: string
  item: string
  orgItem?: string | null
  workspace?: string | null
}): Promise<Array<{ id: number; fileId: string; orgItem: string | null; source: string }>> {
  const collection = threadCollection(input?.collection)
  const item = cleanItem(input?.item)
  const workspace = cleanWorkspace(input?.workspace)
  if (!(await partnerTablesPresent())) return []
  let only: OrgRow | null = null
  if (input?.orgItem != null && input.orgItem !== '') {
    only = await orgForItem(input.orgItem, workspace)
    if (!only) return []
  }
  const rows = await run(() => listPartnerFileShares({ collection, item, orgId: only?.id ?? null }))
  const ids = [...new Set(rows.map((r) => r.orgId).filter((v): v is string => v !== null))]
  const orgs = new Map<string, OrgRow>()
  for (let i = 0; i < ids.length; i += 200) {
    const found = (await db('nivaro_partner_orgs')
      .whereIn('id', ids.slice(i, i + 200))
      .select('id', 'workspace_id', 'linked_item', 'status')) as Array<Record<string, unknown>>
    for (const o of found)
      orgs.set(lower(o.id), {
        id: String(o.id),
        workspace_id: String(o.workspace_id),
        linked_item: String(o.linked_item),
        status: String(o.status ?? '')
      })
  }
  const out: Array<{ id: number; fileId: string; orgItem: string | null; source: string }> = []
  for (const r of rows) {
    if (r.orgId === null) {
      out.push({ id: r.id, fileId: r.fileId, orgItem: null, source: r.source })
      continue
    }
    const o = orgs.get(lower(r.orgId))
    // An organisation that is gone cannot be addressed by its linked item.
    if (!o || (workspace && lower(o.workspace_id) !== lower(workspace))) continue
    out.push({ id: r.id, fileId: r.fileId, orgItem: o.linked_item, source: r.source })
  }
  return out
}
