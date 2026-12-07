import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { logActivity } from '../activity.js'
import { appMap } from '../app-state.js'
import {
  endPartnerSessions,
  forgetPartnerAccount,
  type PartnerAccountAnswer,
  registerCorePartnerAccountCheck,
  registerCorePartnerAccountLister,
  registerCorePartnerSecondFactor
} from '../partner-accounts.js'
import { onPermissionCacheReset } from '../permission-cache.js'
import { emitPartnerEvent } from './bus.js'
import { partnerConfig, partnerTablesPresent } from './config.js'
import type { PartnerCaller } from './types.js'

/**
 * Partner membership (partner workspaces): who is a partner person, in which organisation, and
 * in what state — read from core's own tables (nivaro_partner_members + nivaro_partner_orgs,
 * migration 603), never from an extension.
 *
 *  - corePartnerAccountAnswer is core's partner account check (services/partner-accounts.ts
 *    registerCorePartnerAccountCheck): member + organisation both 'active' = 'active' (with the
 *    member's setup window after a staff factor reset); a 'pending' member = pending with its
 *    setup window; a member that proves a second factor turns 'active' (markPartnerFactorProven,
 *    markPartnerEmailFactor; partnerMemberState is the one rule); a 'disabled' member or organisation (or an organisation
 *    row that is gone) = 'disabled' (still a partner account: refused everywhere); no member
 *    row = null.
 *  - coreEmailFactor is core's second-factor check (registerCorePartnerSecondFactor): 'email' for a
 *    member whose emailed code is set up (email_factor, set by markPartnerEmailFactor when a
 *    setup-only session proves an emailed code), never in an 'app_only' workspace.
 *  - Tables missing (an install before 603, SKIP_BOOT_MIGRATIONS) = nobody is a partner here:
 *    null / empty, so staff are never refused for it. A failed read THROWS (the account check
 *    reads that as a failure: stale-if-error on internal paths, refused on a partner host).
 *  - partnerCallerOf answers the signed-in partner (an active member of an active organisation
 *    in a configured partner workspace), cached per app for 30 s; null otherwise.
 *  - Admin writes (organisations, members, factor reset) log activity, tell the partner streams
 *    (bus) and drop the caches here and the partner account verdicts.
 *
 * Errors from the admin functions carry `code` and `statusCode` (and plain words for staff).
 */

export const PARTNER_CALLER_CACHE_MS = 30_000
/** How long a staff factor reset lets the person set up a new second factor. */
export const PARTNER_FACTOR_RESET_WINDOW_MS = 24 * 3600_000
const CALLERS_MAX = 50_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A domain name: labels of letters, digits and hyphens, at least one dot. */
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
/** A table name an org collection may have (no system table). */
const COLLECTION_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const lower = (v: unknown) => String(v ?? '').toLowerCase()
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

/** A coded admin error (statusCode + code + plain words). */
export function partnerAdminError(
  statusCode: number,
  code: string,
  message: string
): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(message), { code, statusCode })
}

// ─── reading ──────────────────────────────────────────────────────────────────

type MemberRow = {
  user_id: unknown
  org_id: unknown
  is_org_admin: unknown
  status: unknown
  setup_until: unknown
  email_factor: unknown
  org_found: unknown
  org_status: unknown
  workspace_id: unknown
  linked_item: unknown
}

/** One person's member row joined to its organisation; undefined = no member row. Throws on a
 *  failed read. The caller has checked the tables are there. Reads ONLY the partner tables:
 *  never nivaro_users (on EFP production a published article that the replication snapshot
 *  locks), so a staff check never waits on the people table. */
async function memberWithOrg(userId: string): Promise<MemberRow | undefined> {
  return (await db('nivaro_partner_members as m')
    .leftJoin('nivaro_partner_orgs as o', 'o.id', 'm.org_id')
    .where('m.user_id', userId)
    .first(
      'm.user_id as user_id',
      'm.org_id as org_id',
      'm.is_org_admin as is_org_admin',
      'm.status as status',
      'm.setup_until as setup_until',
      'm.email_factor as email_factor',
      'o.id as org_found',
      'o.status as org_status',
      'o.workspace_id as workspace_id',
      'o.linked_item as linked_item'
    )) as MemberRow | undefined
}

/**
 * THE member-status rule, used by the account check (corePartnerAccountAnswer) and the partner
 * caller (readCaller) alike, so the two never disagree: the organisation gone or not 'active' =
 * 'disabled'; else the member's own status ('active' / 'pending'), anything else 'disabled'.
 * Only the member row counts: proving a second factor writes 'active' there
 * (markPartnerFactorProven, markPartnerEmailFactor), so a 'pending' member with a factor is
 * still in setup until that write (a setup-only session that proved it is marked on its next
 * request, middleware/authenticate.ts partnerPrincipalGate).
 */
export function partnerMemberState(
  row: Pick<MemberRow, 'status' | 'org_found' | 'org_status'>
): 'active' | 'pending' | 'disabled' {
  if (row.org_found == null || row.org_status !== 'active') return 'disabled'
  if (row.status === 'active') return 'active'
  if (row.status === 'pending') return 'pending'
  return 'disabled'
}

/** Core's partner account check (see the header). */
export async function corePartnerAccountAnswer(userId: string): Promise<PartnerAccountAnswer> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return null
  if (!(await partnerTablesPresent())) return null
  // One primary-key read of the member row (+ its organisation), never a cached "nobody is a
  // member here": a negative answer from a stale cache would let a new partner account read as
  // internal. The per-user verdict cache (partner-accounts.ts, 30 s) bounds the cost.
  const row = await memberWithOrg(id)
  if (!row) return null
  const setupUntil = row.setup_until == null || row.setup_until === '' ? null : row.setup_until
  const state = partnerMemberState(row)
  if (state === 'disabled') return 'disabled'
  if (state === 'pending')
    return { state: 'pending', setupUntil: setupUntil as Date | string | number | null }
  return setupUntil == null
    ? 'active'
    : { state: 'active', setupUntil: setupUntil as Date | string | number }
}

/** Every member's user id (any state): core's partner account lister. */
async function corePartnerAccountIds(): Promise<string[]> {
  if (!(await partnerTablesPresent())) return []
  const rows = (await db('nivaro_partner_members').select('user_id')) as Array<{
    user_id: unknown
  }>
  return rows.map((r) => String(r.user_id ?? '')).filter((v) => v !== '')
}

/** Registers core's partner account check and lister (boot, server.ts). Idempotent. */
export function registerCorePartnerAccounts(): void {
  registerCorePartnerAccountCheck(corePartnerAccountAnswer)
  registerCorePartnerAccountLister(corePartnerAccountIds)
  registerCorePartnerSecondFactor(coreEmailFactor)
}

/** Core's second-factor check: 'email' for a member whose emailed code is set up, in a
 *  workspace that allows it; null otherwise. THROWS on a failed read (partnerSecondFactor reads
 *  that as 'unknown': refused). */
export async function coreEmailFactor(userId: string): Promise<'email' | null> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return null
  if (!(await partnerTablesPresent())) return null
  const row = await memberWithOrg(id)
  if (!row || !truthy(row.email_factor) || row.org_found == null) return null
  const ws = (await partnerConfig()).workspaces.get(lower(row.workspace_id))
  return ws && ws.secondFactor !== 'app_only' ? 'email' : null
}

/**
 * A setup-only session proved an emailed code: for a core member, the emailed code becomes the
 * second factor (email_factor) and a 'pending' member turns 'active'. 'not_member' = not a core
 * member (an extension keeps its own record); 'refused' = the workspace allows the authenticator
 * app only, or the member / organisation is off. THROWS on a failed read or write.
 */
export async function markPartnerEmailFactor(
  userId: string
): Promise<'marked' | 'not_member' | 'refused'> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return 'not_member'
  if (!(await partnerTablesPresent())) return 'not_member'
  const row = await memberWithOrg(id)
  if (!row) return 'not_member'
  if (row.org_found == null || row.org_status !== 'active') return 'refused'
  if (row.status !== 'pending' && row.status !== 'active') return 'refused'
  const ws = (await partnerConfig()).workspaces.get(lower(row.workspace_id))
  if (!ws || ws.secondFactor === 'app_only') return 'refused'
  await db('nivaro_partner_members')
    .where({ user_id: id })
    .whereIn('status', ['pending', 'active'])
    .update({ email_factor: true, status: 'active', updated_at: new Date() })
  forgetPartnerMembership(id)
  return 'marked'
}

/**
 * A core member proved a second factor (TOTP enrolment, routes/two-factor.ts verify, or a
 * setup-only session that proved its factor, middleware/authenticate.ts partnerPrincipalGate):
 * a 'pending' member turns 'active', the way markPartnerEmailFactor does for the emailed code,
 * and the caches are dropped. 'not_member' = not a core member (an extension keeps its own
 * record); 'refused' = the member or organisation is off (nothing written). THROWS on a failed
 * read or write.
 */
export async function markPartnerFactorProven(
  userId: string
): Promise<'marked' | 'not_member' | 'refused'> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return 'not_member'
  if (!(await partnerTablesPresent())) return 'not_member'
  const row = await memberWithOrg(id)
  if (!row) return 'not_member'
  if (row.org_found == null || row.org_status !== 'active') return 'refused'
  if (row.status !== 'pending' && row.status !== 'active') return 'refused'
  if (row.status === 'pending')
    await db('nivaro_partner_members')
      .where({ user_id: id, status: 'pending' })
      .update({ status: 'active', updated_at: new Date() })
  forgetPartnerMembership(id)
  return 'marked'
}

/** Per app and user id (upper case): the caller answer and when it was read. */
const callers = appMap<string, { v: PartnerCaller | null; at: number }>()

/** Drops the cached callers (one person's, or everyone's) and their partner account verdicts. */
export function forgetPartnerMembership(userId?: string): void {
  if (userId == null) {
    callers.clear()
    forgetPartnerAccount()
  } else {
    callers.delete(String(userId).toUpperCase())
    forgetPartnerAccount(userId)
  }
}

// The member and organisation tables are access inputs (permission-cache ACCESS_TABLES).
onPermissionCacheReset((userId) => {
  if (userId == null) callers.clear()
  else callers.delete(String(userId).toUpperCase())
})

/**
 * The partner caller behind `userId`: an active member of an active organisation in a configured
 * partner workspace; null otherwise (and when the tables are missing). Cached per app 30 s.
 * THROWS on a failed read (never cached).
 */
export async function partnerCallerOf(userId: string): Promise<PartnerCaller | null> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return null
  const key = id.toUpperCase()
  const hit = callers.get(key)
  if (hit && Date.now() - hit.at < PARTNER_CALLER_CACHE_MS) return hit.v
  const v = await readCaller(id)
  if (callers.size >= CALLERS_MAX && !callers.has(key)) {
    const oldest = callers.keys().next().value
    if (oldest !== undefined) callers.delete(oldest)
  }
  callers.delete(key)
  callers.set(key, { v, at: Date.now() })
  return v
}

async function readCaller(id: string): Promise<PartnerCaller | null> {
  if (!(await partnerTablesPresent())) return null
  const row = await memberWithOrg(id)
  if (!row || partnerMemberState(row) !== 'active') return null
  const workspaceId = lower(row.workspace_id)
  const cfg = await partnerConfig()
  if (!cfg.workspaces.has(workspaceId)) return null
  return {
    userId: id,
    orgId: String(row.org_id),
    orgItemId: String(row.linked_item ?? ''),
    workspaceId,
    isOrgAdmin: truthy(row.is_org_admin)
  }
}

/**
 * Whether the emailed sign-in code may be used by `userId`: false when the person is a member
 * of a workspace whose rule is 'app_only' (or of a workspace that is no longer configured, or of
 * an organisation that is gone: fail closed). Anyone else (not a core member, tables missing)
 * keeps today's rule. THROWS on a failed read.
 */
export async function partnerEmailCodeAllowed(userId: string): Promise<boolean> {
  const id = String(userId ?? '')
  if (!UUID_RE.test(id)) return true
  if (!(await partnerTablesPresent())) return true
  const row = await memberWithOrg(id)
  if (!row) return true
  if (row.org_found == null) return false
  const ws = (await partnerConfig()).workspaces.get(lower(row.workspace_id))
  return !!ws && ws.secondFactor !== 'app_only'
}

// ─── admin ────────────────────────────────────────────────────────────────────

/** The email domains as stored: lower case, no '@', each once; a bad one = 400. */
export function cleanEmailDomains(raw: unknown): string[] {
  if (!Array.isArray(raw))
    throw partnerAdminError(400, 'PARTNER_ORG_DOMAINS', 'List email domains like acme.com.')
  const out: string[] = []
  for (const d of raw) {
    const v = typeof d === 'string' ? d.trim().toLowerCase().replace(/^@/, '') : ''
    if (!DOMAIN_RE.test(v))
      throw partnerAdminError(
        400,
        'PARTNER_ORG_DOMAINS',
        `"${String(d).slice(0, 80)}" is not an email domain like acme.com.`
      )
    if (!out.includes(v)) out.push(v)
  }
  if (out.length > 100)
    throw partnerAdminError(
      400,
      'PARTNER_ORG_DOMAINS',
      'An organisation lists 100 email domains at most.'
    )
  return out
}

function cleanName(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  if (!v || v.length > 200)
    throw partnerAdminError(
      400,
      'PARTNER_ORG_NAME',
      'Give the organisation a name (200 characters at most).'
    )
  return v
}

async function requireTables(): Promise<void> {
  if (!(await partnerTablesPresent()))
    throw partnerAdminError(
      503,
      'PARTNER_NOT_READY',
      'Partner workspaces are not set up on this database yet.'
    )
}

async function orgRow(id: string): Promise<Record<string, unknown>> {
  await requireTables()
  const row = UUID_RE.test(String(id))
    ? ((await db('nivaro_partner_orgs')
        .where({ id: String(id) })
        .first()) as Record<string, unknown> | undefined)
    : undefined
  if (!row) throw partnerAdminError(404, 'PARTNER_ORG_NOT_FOUND', 'Organisation not found.')
  return row
}

async function memberRow(userId: string): Promise<Record<string, unknown>> {
  await requireTables()
  const row = UUID_RE.test(String(userId))
    ? ((await db('nivaro_partner_members')
        .where({ user_id: String(userId) })
        .first()) as Record<string, unknown> | undefined)
    : undefined
  if (!row) throw partnerAdminError(404, 'PARTNER_MEMBER_NOT_FOUND', 'Partner person not found.')
  return row
}

/** Logs one admin action; a logging failure never undoes the change. */
async function logged(
  action: string,
  by: string,
  collection: string,
  item: string,
  comment?: string
) {
  try {
    await logActivity({ action, user: by, collection, item, ...(comment ? { comment } : {}) })
  } catch {
    /* the change stands */
  }
}

/** Whether `item` is a row id of the org collection. A read that fails (a bad id for the key's
 *  type, a dropped table) counts as no. */
async function linkedItemExists(collection: string, item: string): Promise<boolean> {
  if (!COLLECTION_RE.test(collection) || collection.toLowerCase().startsWith('nivaro_'))
    return false
  try {
    return !!(await db(collection).where('id', item).first('id'))
  } catch {
    return false
  }
}

/** Staff create an organisation linked to one row of the workspace's org collection. */
export async function createPartnerOrg(input: {
  workspaceId: string
  linkedItem: string
  name: string
  emailDomains: string[]
  by: string
}): Promise<{ id: string }> {
  await requireTables()
  const ws = (await partnerConfig()).workspaces.get(lower(input.workspaceId))
  if (!ws)
    throw partnerAdminError(404, 'PARTNER_WORKSPACE_NOT_FOUND', 'That is not a partner workspace.')
  const name = cleanName(input.name)
  const domains = cleanEmailDomains(input.emailDomains ?? [])
  const item =
    typeof input.linkedItem === 'string' || typeof input.linkedItem === 'number'
      ? String(input.linkedItem).trim()
      : ''
  if (!item || item.length > 64 || !(await linkedItemExists(ws.orgCollection, item)))
    throw partnerAdminError(
      404,
      'PARTNER_ITEM_NOT_FOUND',
      `No ${ws.orgCollection} record with that id.`
    )
  const taken = await db('nivaro_partner_orgs')
    .where({ workspace_id: ws.workspaceId, linked_item: item })
    .first('id')
  const exists = () =>
    partnerAdminError(
      409,
      'PARTNER_ORG_EXISTS',
      'That record already has an organisation in this workspace.'
    )
  if (taken) throw exists()
  const id = randomUUID()
  const now = new Date()
  try {
    await db('nivaro_partner_orgs').insert({
      id,
      workspace_id: ws.workspaceId,
      linked_item: item,
      name,
      email_domains: JSON.stringify(domains),
      status: 'active',
      created_by: input.by ?? null,
      created_at: now,
      updated_at: now
    })
  } catch (err) {
    // A second create racing this one hits the unique (workspace, linked item) index.
    if (
      await db('nivaro_partner_orgs')
        .where({ workspace_id: ws.workspaceId, linked_item: item })
        .first('id')
    )
      throw exists()
    throw err
  }
  forgetPartnerMembership()
  await logged('partner_org_create', input.by, 'nivaro_partner_orgs', id, name)
  return { id }
}

/** Staff rename an organisation or change its email domains. */
export async function updatePartnerOrg(
  id: string,
  patch: { name?: string; emailDomains?: string[] },
  by: string
): Promise<void> {
  await orgRow(id)
  const update: Record<string, unknown> = { updated_at: new Date() }
  if (patch.name !== undefined) update.name = cleanName(patch.name)
  if (patch.emailDomains !== undefined)
    update.email_domains = JSON.stringify(cleanEmailDomains(patch.emailDomains))
  await db('nivaro_partner_orgs').where({ id }).update(update)
  forgetPartnerMembership()
  await logged('partner_org_update', by, 'nivaro_partner_orgs', id)
}

/** Ends every listed person's sessions; how many could not be ended. */
async function endAll(app: FastifyInstance, userIds: string[]): Promise<number> {
  let failed = 0
  for (const u of userIds) {
    try {
      await endPartnerSessions(app.redis, u)
    } catch {
      failed++
    }
  }
  return failed
}

const sessionsNotEnded = () =>
  partnerAdminError(
    503,
    'PARTNER_SESSIONS_NOT_ENDED',
    'Saved, but some sessions could not be ended yet. They are refused on their next request.'
  )

/**
 * Staff turn an organisation off or on. Off: every member's sessions end (every replica), its
 * pending invites are revoked and the partner streams hear `org_disabled`; shares and history
 * stay. On: members answer again by their own state.
 */
export async function setPartnerOrgStatus(
  app: FastifyInstance,
  id: string,
  status: 'active' | 'disabled',
  by: string
): Promise<void> {
  if (status !== 'active' && status !== 'disabled')
    throw partnerAdminError(400, 'PARTNER_STATUS', 'Status is active or disabled.')
  await orgRow(id)
  const now = new Date()
  await db('nivaro_partner_orgs').where({ id }).update({ status, updated_at: now })
  const members = (
    (await db('nivaro_partner_members').where({ org_id: id }).select('user_id')) as Array<{
      user_id: unknown
    }>
  ).map((r) => String(r.user_id))
  forgetPartnerMembership()
  let failed = 0
  if (status === 'disabled') {
    await db('nivaro_partner_invites')
      .where({ org_id: id })
      .whereNull('used_at')
      .whereNull('revoked_at')
      .update({ revoked_at: now })
    emitPartnerEvent({ kind: 'org_disabled', orgId: id })
    failed = await endAll(app, members)
  }
  await logged(
    status === 'disabled' ? 'partner_org_disable' : 'partner_org_enable',
    by,
    'nivaro_partner_orgs',
    id
  )
  if (failed > 0) throw sessionsNotEnded()
}

/**
 * Staff (or an org admin, through the partner routes) turn a person off or on. Off: sessions end,
 * the pending invites the person issued are revoked and the partner streams hear
 * `member_disabled`. On: 'active', with any open setup window
 * closed (a fresh factor reset opens one) - unless the person has no usable second factor (an
 * emailed code under an 'app_only' workspace is none): then 'pending' with a fresh 24 h window.
 */
export async function setPartnerMemberStatus(
  app: FastifyInstance,
  userId: string,
  status: 'active' | 'disabled',
  by: string
): Promise<void> {
  if (status !== 'active' && status !== 'disabled')
    throw partnerAdminError(400, 'PARTNER_STATUS', 'Status is active or disabled.')
  const member = await memberRow(userId)
  const now = new Date()
  let update: Record<string, unknown> = { status, updated_at: now }
  if (status === 'active') {
    // Turned back on with no second factor: 'pending' with a fresh setup window (else there is
    // no way in); with a factor: 'active', any open setup window closed.
    const user = (await db('nivaro_users').where({ id: userId }).first('totp_enabled')) as
      | { totp_enabled?: unknown }
      | undefined
    // The emailed code only counts where the workspace allows it: under 'app_only' (or a
    // workspace no longer configured) it is refused at sign-in, so it is no factor here either.
    let mailCounts = false
    if (truthy(member.email_factor)) {
      const org = (await db('nivaro_partner_orgs')
        .where({ id: String(member.org_id ?? '') })
        .first('workspace_id')) as { workspace_id?: unknown } | undefined
      // A failed settings read is a coded 503 for staff (try again), never a raw 500, and
      // never a guess either way: nothing is written.
      const cfg = await partnerConfig().catch(() => {
        throw partnerAdminError(
          503,
          'PARTNER_BUSY',
          'The partner settings could not be read just now. Nothing was changed; try again.'
        )
      })
      const ws = cfg.workspaces.get(lower(org?.workspace_id))
      mailCounts = !!ws && ws.secondFactor !== 'app_only'
    }
    const hasFactor = truthy(user?.totp_enabled) || mailCounts
    update = hasFactor
      ? { ...update, setup_until: null }
      : {
          ...update,
          status: 'pending',
          setup_until: new Date(now.getTime() + PARTNER_FACTOR_RESET_WINDOW_MS)
        }
  }
  await db('nivaro_partner_members').where({ user_id: userId }).update(update)
  forgetPartnerMembership(userId)
  let failed = 0
  if (status === 'disabled') {
    // The pending invites this person issued (as org admin) end with them.
    await db('nivaro_partner_invites')
      .where({ invited_by: userId })
      .whereNull('used_at')
      .whereNull('revoked_at')
      .update({ revoked_at: now })
    emitPartnerEvent({ kind: 'member_disabled', userId })
    failed = await endAll(app, [userId])
  }
  await logged(
    status === 'disabled' ? 'partner_member_disable' : 'partner_member_enable',
    by,
    'nivaro_users',
    userId
  )
  if (failed > 0) throw sessionsNotEnded()
}

/** Staff make a person their organisation's admin (or not); taking it away revokes the pending
 *  invites the person issued. */
export async function setPartnerOrgAdmin(
  userId: string,
  isAdmin: boolean,
  by: string
): Promise<void> {
  await memberRow(userId)
  const now = new Date()
  await db('nivaro_partner_members')
    .where({ user_id: userId })
    .update({ is_org_admin: isAdmin === true, updated_at: now })
  // No longer an admin: the pending invites the person issued end (as on a disable).
  if (isAdmin !== true)
    await db('nivaro_partner_invites')
      .where({ invited_by: userId })
      .whereNull('used_at')
      .whereNull('revoked_at')
      .update({ revoked_at: now })
  forgetPartnerMembership(userId)
  await logged(
    isAdmin === true ? 'partner_org_admin_on' : 'partner_org_admin_off',
    by,
    'nivaro_users',
    userId
  )
}

/**
 * Lost second factor (staff only, logged): core TOTP is turned off the way routes/two-factor.ts
 * does it, the emailed-code factor is cleared, the person gets PARTNER_FACTOR_RESET_WINDOW_MS to set up a new one (setup_until), and
 * every session ends.
 */
export async function resetPartnerFactor(
  app: FastifyInstance,
  userId: string,
  by: string
): Promise<void> {
  await memberRow(userId)
  const now = new Date()
  await db.transaction(async (trx) => {
    await trx('nivaro_users')
      .where({ id: userId })
      .update({ totp_secret: null, totp_enabled: false, updated_at: now })
    await trx('nivaro_partner_members')
      .where({ user_id: userId })
      .update({
        setup_until: new Date(now.getTime() + PARTNER_FACTOR_RESET_WINDOW_MS),
        email_factor: false,
        updated_at: now
      })
  })
  forgetPartnerMembership(userId)
  const failed = await endAll(app, [userId])
  await logged('partner_factor_reset', by, 'nivaro_users', userId)
  if (failed > 0) throw sessionsNotEnded()
}

/** An organisation's people, oldest first. */
export async function listPartnerMembers(orgId: string): Promise<
  Array<{
    userId: string
    email: string
    name: string
    firstName: string | null
    lastName: string | null
    status: string
    isOrgAdmin: boolean
    createdAt: Date | null
  }>
> {
  await orgRow(orgId)
  const rows = (await db('nivaro_partner_members as m')
    .leftJoin('nivaro_users as u', 'u.id', 'm.user_id')
    .where('m.org_id', orgId)
    .orderBy('m.created_at', 'asc')
    .select(
      'm.user_id as user_id',
      'm.status as status',
      'm.is_org_admin as is_org_admin',
      'm.created_at as created_at',
      'u.email as email',
      'u.first_name as first_name',
      'u.last_name as last_name'
    )) as Array<Record<string, unknown>>
  return rows.map((r) => {
    const created = r.created_at == null ? null : new Date(r.created_at as string)
    return {
      userId: String(r.user_id),
      email: String(r.email ?? ''),
      name: [r.first_name, r.last_name].filter((p) => typeof p === 'string' && p.trim()).join(' '),
      firstName: typeof r.first_name === 'string' ? r.first_name : null,
      lastName: typeof r.last_name === 'string' ? r.last_name : null,
      status: String(r.status ?? ''),
      isOrgAdmin: truthy(r.is_org_admin),
      createdAt: created && !Number.isNaN(created.getTime()) ? created : null
    }
  })
}
