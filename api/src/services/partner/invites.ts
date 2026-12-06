import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { config } from '../../config.js'
import { whereEqualsCi } from '../../db/dialect/h2.js'
import { db } from '../../db/index.js'
import { startPartnerSetupSession } from '../../routes/partner-auth.js'
import { logActivity } from '../activity.js'
import { appBox } from '../app-state.js'
import { sendMail } from '../mail.js'
import { PARTNER_PASSWORD_MIN, setPartnerPassword } from '../partner-accounts.js'
import { partnerHostOf, partnerOrigin } from '../partner-hosts.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { partnerConfig, partnerTablesPresent } from './config.js'
import { PartnerRefusal } from './errors.js'
import {
  forgetPartnerMembership,
  PARTNER_FACTOR_RESET_WINDOW_MS,
  partnerAdminError,
  partnerCallerOf
} from './membership.js'
import type { PartnerConfig } from './types.js'

/**
 * Partner invites (partner workspaces): the only way a partner account is made.
 *
 *  - The code is 32 random bytes (base64url), kept only as its SHA-256 (nivaro_partner_invites
 *    .code_hash), single use, valid PARTNER_INVITE_TTL_MS. It is mailed once, in the FRAGMENT of
 *    `<origin>/accept#code=…` (never a query string: it never reaches a server log or a Referer),
 *    where origin is the workspace's active partner host's configured origin, else
 *    `https://<hostname>` — never anything from the request. The mail log keeps a masked copy
 *    (MailOptions.logRedact), never resent.
 *  - Staff invite anyone. An organisation's admin (asStaff false) invites only into their own
 *    organisation, at most PARTNER_TEAM_INVITES_PER_DAY a day (Redis, per app; no Redis = BUSY);
 *    an address off the organisation's email domains (free mail never counts) waits for staff
 *    approval and nothing is sent until then. An address that already has an account gets the
 *    same answer as any other invite and nothing is sent: the row waits for staff
 *    (needs_staff_approval) and can never be approved. Staff are told (`existingAccount: true`,
 *    staff path only); an org admin's answer carries no such key.
 *    The team page's open-invite list (listOpenTeamInvites) shows every invite only as it was
 *    answered when made (answered_status, migration 604) until its first expiry, whatever
 *    happens to it later, so it never tells either.
 *  - Approving gives a fresh code and a fresh 7 days, and sends it.
 *  - Accepting works only on a live partner host of the invite's own workspace, at most
 *    PARTNER_ACCEPT_MAX attempts per client address per PARTNER_ACCEPT_WINDOW_S (Redis, the
 *    address kept only as an HMAC keyed with SESSION_SECRET, as the partner reset limits do: a
 *    bare hash of an address is a lookup table away from it; no Redis = BUSY, fail closed). It makes the nivaro_users row
 *    (the workspace's partner role, which must hold neither admin nor app access; no
 *    account_kind: that marks machine accounts), a 'pending' member row with a setup window,
 *    sets the password (setPartnerPassword, at least PARTNER_PASSWORD_MIN) and opens a setup-only
 *    session on this request (startPartnerSetupSession). Every refusal about the code, the host,
 *    the organisation or the address answers NOT_FOUND, so nobody can tell a used code from an
 *    expired, revoked, unapproved or unknown one.
 *
 * Partner-facing refusals are PartnerRefusal (fixed codes); staff-only ones carry a code,
 * statusCode and plain words (partnerAdminError).
 */

export const PARTNER_INVITE_TTL_MS = 7 * 24 * 3600_000
export const PARTNER_ACCEPT_MAX = 10
export const PARTNER_ACCEPT_WINDOW_S = 15 * 60
export const PARTNER_TEAM_INVITES_PER_DAY = 10
const TEAM_WINDOW_S = 24 * 3600
const PASSWORD_MAX = 1024
const NAME_MAX = 200

/** Addresses anyone can get: never proof that a person works for an organisation. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'live.com',
  'msn.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'mail.com',
  'yandex.com',
  'zoho.com'
])

const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const CODE_RE = /^[A-Za-z0-9_-]{20,128}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const sha256 = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex')
/** The client address as an accept-limit key part: an HMAC (SESSION_SECRET), never the bare
 *  address nor a bare hash of it. */
const addressDigest = (ip: string) =>
  createHmac('sha256', config.SESSION_SECRET).update(`partner-invite-accept-ip:${ip}`).digest('hex')
const lower = (v: unknown) => String(v ?? '').toLowerCase()
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase()
const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

type Row = Record<string, unknown>

function asDate(v: unknown): Date | null {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(v as string | number)
  return Number.isNaN(d.getTime()) ? null : d
}

/** The address an invite goes to: trimmed, lower case, one plain address (INVALID otherwise). */
function inviteEmail(raw: unknown): string {
  const e = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (e.length > 254 || !ADDRESS_RE.test(e)) throw refuse('INVALID')
  return e
}

/** The organisation's own email domains (free mail left out). */
function orgDomains(org: Row): string[] {
  let list: unknown = org.email_domains
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      list = []
    }
  }
  if (!Array.isArray(list)) return []
  return list
    .map((d) => (typeof d === 'string' ? d.trim().toLowerCase().replace(/^@/, '') : ''))
    .filter((d) => d && !FREE_MAIL_DOMAINS.has(d))
}

/** The public origin of an invite link: the workspace's first active partner host (by id), its
 *  configured origin when that is a valid https origin of the host, else `https://<hostname>`.
 *  null = no active host. Never the request's. */
export function partnerInviteOrigin(cfg: PartnerConfig, workspaceId: string): string | null {
  const ws = lower(workspaceId)
  const host = cfg.hosts
    .filter((h) => h.workspaceId === ws && h.status === 'active' && h.hostname)
    .sort((a, b) => a.id - b.id)[0]
  if (!host) return null
  return partnerOrigin(host.hostname, host.origin) ?? `https://${host.hostname}`
}

async function accountExists(q: Knex, email: string): Promise<boolean> {
  return !!(await whereEqualsCi(q('nivaro_users'), q, 'email', email).first('id'))
}

/** Counts one event against `key` in its window; RATE_LIMITED past `max`, BUSY without Redis. */
async function countOrRefuse(
  app: FastifyInstance,
  key: string,
  max: number,
  windowS: number
): Promise<void> {
  const redis = app.redis
  if (!redis) throw refuse('BUSY')
  let n: number
  try {
    n = await redis.incr(key)
    if (n === 1 || (await redis.ttl(key)) < 0) await redis.expire(key, windowS)
  } catch {
    throw refuse('BUSY')
  }
  if (n > max) throw refuse('RATE_LIMITED')
}

async function logged(opts: Parameters<typeof logActivity>[0]): Promise<void> {
  try {
    await logActivity(opts)
  } catch {
    /* the change stands */
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Staff only: the mailer is not set up, so no invitation can leave (an org admin's answer never
 *  says so: it stays the same whatever the mailer does). */
const mailNotConfigured = () =>
  partnerAdminError(
    503,
    'PARTNER_MAIL_NOT_CONFIGURED',
    'No outgoing mail server is configured, so the invitation could not be sent. Set up SMTP under Settings > Email, then try again.'
  )

/** One line of mail text: no line breaks (a subject header never carries one), at most `max`. */
const oneLine = (v: unknown, max = 200) =>
  String(v ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

/** The instance's own name (Settings > project name); '' when unset or unreadable. */
async function instanceName(): Promise<string> {
  try {
    const row = (await db('nivaro_settings').where({ id: 1 }).first('project_name')) as
      | Row
      | undefined
    return oneLine(row?.project_name)
  } catch {
    return ''
  }
}

/** Who an invite mail says invited the person: the inviter's name (null = unknown) and where
 *  they work: the organisation's name for one of its own admins, else the instance's name
 *  (staff). Never the inviter's address. */
async function inviterOf(
  invitedBy: unknown,
  org: Row
): Promise<{ name: string | null; at: string }> {
  const id = String(invitedBy ?? '')
  let name: string | null = null
  let member = false
  if (UUID_RE.test(id)) {
    try {
      const u = (await db('nivaro_users').where({ id }).first('first_name', 'last_name')) as
        | Row
        | undefined
      name = oneLine([u?.first_name, u?.last_name].filter((v) => v != null).join(' ')) || null
      member = !!(await db('nivaro_partner_members')
        .where({ user_id: id, org_id: String(org.id) })
        .first('user_id'))
    } catch {
      /* the mail still goes, naming "Your contact" */
    }
  }
  const orgName = oneLine(org.name)
  return { name, at: member && orgName ? orgName : await instanceName() }
}

/** What an invite mail says (subject, first line, plain-text part): generic, no secrets but the
 *  link itself (which the mail log never keeps: logRedact). */
export function partnerInviteMailText(o: {
  orgName: string
  workspaceName: string
  inviterName: string | null
  inviterAt: string
  url: string
  host: string
  days: number
}): { subject: string; intro: string; text: string } {
  const org = oneLine(o.orgName)
  const ws = oneLine(o.workspaceName)
  const at = oneLine(o.inviterAt)
  const who = oneLine(o.inviterName) || 'Your contact'
  const wsLabel = ws || 'a partner workspace'
  const wsPhrase = !ws ? 'a partner workspace' : /^the\s/i.test(ws) ? ws : `the ${ws}`
  const subject = org ? `${org}: you're invited to ${wsLabel}` : `You're invited to ${wsLabel}`
  const intro = `${who}${at ? ` at ${at}` : ''} invited you to ${wsPhrase}${org ? ` for ${org}` : ''}.`
  const text = [
    intro,
    '',
    'Accept the invitation to choose your name and password:',
    o.url,
    '',
    `The link opens ${o.host}, works once and expires in ${o.days} days. After the password you set up a second sign-in step.`,
    '',
    'If you did not expect this, you can ignore this email.'
  ].join('\n')
  return { subject, intro, text }
}

/** Mails one invite link: 'sent', 'unconfigured' (no mailer set up) or 'failed'. */
async function mailInvite(o: {
  to: string
  code: string
  origin: string
  org: Row
  workspaceId: string
  workspaceName: string
  inviter: { name: string | null; at: string }
}): Promise<'sent' | 'unconfigured' | 'failed'> {
  const url = `${o.origin}/accept#code=${o.code}`
  try {
    const inviter = o.inviter
    const orgName = oneLine(o.org.name)
    const host = new URL(o.origin).host
    const days = PARTNER_INVITE_TTL_MS / 86400_000
    const words = partnerInviteMailText({
      orgName,
      workspaceName: o.workspaceName,
      inviterName: inviter.name,
      inviterAt: inviter.at,
      url,
      host,
      days
    })
    const sent = await sendMail({
      to: o.to,
      subject: words.subject,
      template: 'partner-invite',
      data: {
        // The code rides the fragment: browsers never send it to a server.
        accept_url: url,
        intro: words.intro,
        inviter_name: inviter.name ?? '',
        inviter_at: inviter.at,
        org_name: orgName,
        workspace_name: o.workspaceName,
        host,
        days
      },
      // The plain-text part carries the link too; the mail log never stores a text part.
      text: words.text,
      workspace_id: o.workspaceId,
      skipDigest: true,
      logRedact: [o.code, url]
    })
    if (sent?.status === 'unconfigured') return 'unconfigured'
    return sent && sent.status !== 'failed' ? 'sent' : 'failed'
  } catch {
    return 'failed'
  }
}

async function insertInvite(trx: Knex, row: Row): Promise<number> {
  const ins = (await trx('nivaro_partner_invites').insert(row, ['id'])) as unknown[]
  const first = ins[0] as { id?: unknown } | number
  return Number(typeof first === 'object' ? first?.id : first)
}

/**
 * Invite `email` into organisation `orgId`. Staff (asStaff) or an admin of that organisation.
 * Answers the invite id and whether it waits for staff (see the header).
 */
export async function createPartnerInvite(
  app: FastifyInstance,
  input: { orgId: string; email: string; by: string; asStaff: boolean }
): Promise<{ inviteId: number; needsStaffApproval: boolean; existingAccount?: true }> {
  const email = inviteEmail(input.email)
  if (!(await partnerTablesPresent())) throw refuse('NOT_FOUND')
  const org = UUID_RE.test(String(input.orgId))
    ? ((await db('nivaro_partner_orgs')
        .where({ id: String(input.orgId) })
        .first()) as Row | undefined)
    : undefined
  if (org?.status !== 'active') throw refuse('NOT_FOUND')
  const cfg = await partnerConfig()
  const ws = cfg.workspaces.get(lower(org.workspace_id))
  if (!ws) throw refuse('NOT_FOUND')
  const asStaff = input.asStaff === true
  if (!asStaff) {
    const caller = await partnerCallerOf(input.by)
    if (!caller || caller.orgId !== String(org.id) || !caller.isOrgAdmin)
      throw refuse('NOT_ALLOWED')
    await countOrRefuse(
      app,
      `nvr:partner-team-invites:${currentTenantKey()}:${String(input.by).toUpperCase()}`,
      PARTNER_TEAM_INVITES_PER_DAY,
      TEAM_WINDOW_S
    )
  }
  const needsStaffApproval = !asStaff && !orgDomains(org).includes(domainOf(email))
  const existing = await accountExists(db, email)
  const send = !needsStaffApproval && !existing
  const origin = send ? partnerInviteOrigin(cfg, ws.workspaceId) : null
  // Staff learn about a missing host; an org admin's request never differs by address (a missing
  // host just means no mail leaves, like for any other address that is not mailed).
  if (asStaff && send && !origin)
    throw partnerAdminError(
      409,
      'PARTNER_NO_ACTIVE_HOST',
      'This workspace has no active partner host for the invitation link.'
    )

  // Who the mail names as the inviter, looked up for every invite (sent or not), so an org
  // admin's request takes the same steps whatever the address.
  const inviter = await inviterOf(UUID_RE.test(String(input.by)) ? String(input.by) : null, org)
  const code = randomBytes(32).toString('base64url')
  const now = new Date()
  const inviteId = await db.transaction(async (trx) => {
    // Only the newest open link per address and organisation works: a staff invite replaces
    // every open one; an org admin's replaces the ones still waiting for staff.
    const open = trx('nivaro_partner_invites')
      .where({ org_id: String(org.id), email })
      .whereNull('used_at')
      .whereNull('revoked_at')
    if (!asStaff) open.where({ needs_staff_approval: true }).whereNull('approved_by')
    await open.update({ revoked_at: now })
    return insertInvite(trx, {
      org_id: String(org.id),
      email,
      code_hash: sha256(code),
      expires_at: new Date(now.getTime() + PARTNER_INVITE_TTL_MS),
      used_at: null,
      revoked_at: null,
      // An address with an account waits for staff too, and can never be approved.
      needs_staff_approval: needsStaffApproval || existing,
      // What the maker is answered (an org admin: the domain rule only; staff: 'sent'), the only
      // status the team page ever shows for this row.
      ...((await answerColumnPresent(trx))
        ? { answered_status: needsStaffApproval ? 'waiting_for_staff' : 'sent' }
        : {}),
      approved_by: null,
      invited_by: UUID_RE.test(String(input.by)) ? String(input.by) : null,
      created_at: now
    })
  })
  if (send && origin) {
    const mail = {
      to: email,
      code,
      origin,
      org,
      workspaceId: ws.workspaceId,
      workspaceName: ws.name,
      inviter
    }
    const revoke = () =>
      db('nivaro_partner_invites')
        .where({ id: inviteId })
        .update({ revoked_at: new Date() })
        .catch((err) => {
          app.log?.warn(
            { err: errText(err), inviteId, orgId: String(org.id) },
            'partner invite: the unsent invitation could not be revoked'
          )
        })
    if (asStaff) {
      const sent = await mailInvite(mail)
      if (sent !== 'sent') {
        await revoke()
        throw sent === 'unconfigured' ? mailNotConfigured() : refuse('BUSY')
      }
    } else {
      // An org admin's request never waits on the mailer and never learns its outcome: the answer
      // is the same for a new address, an existing account and a failed send. A failure is logged
      // (invite and organisation ids only, never the address) and the invitation revoked.
      const warn = (why: string) =>
        app.log?.warn({ inviteId, orgId: String(org.id) }, `partner invite: ${why}`)
      void mailInvite(mail)
        .then((sent) => {
          if (sent === 'sent') return undefined
          warn('the invitation mail was not sent')
          return revoke()
        })
        .catch(() => {
          warn('the invitation mail failed')
          return revoke()
        })
    }
  }
  await logged({
    action: 'partner_invite_create',
    user: input.by,
    collection: 'nivaro_partner_invites',
    item: String(inviteId),
    comment: existing
      ? 'address already has an account: not sent'
      : needsStaffApproval
        ? 'waiting for staff approval'
        : undefined
  })
  // Staff learn the address already has an account (nothing was sent); an org admin's answer
  // stays the same as for any other address.
  return asStaff && existing
    ? { inviteId, needsStaffApproval, existingAccount: true }
    : { inviteId, needsStaffApproval }
}

async function inviteRow(id: number): Promise<Row> {
  if (!(await partnerTablesPresent()))
    throw partnerAdminError(404, 'PARTNER_INVITE_NOT_FOUND', 'Invitation not found.')
  const n = Number(id)
  const row = Number.isInteger(n)
    ? ((await db('nivaro_partner_invites').where({ id: n }).first()) as Row | undefined)
    : undefined
  if (!row) throw partnerAdminError(404, 'PARTNER_INVITE_NOT_FOUND', 'Invitation not found.')
  return row
}

const notWaiting = () =>
  partnerAdminError(
    409,
    'PARTNER_INVITE_NOT_WAITING',
    'This invitation is not waiting for approval.'
  )

/** Staff let an invite that waits for them through: a fresh code, a fresh 7 days, sent now. */
export async function approvePartnerInvite(
  _app: FastifyInstance,
  id: number,
  by: string
): Promise<void> {
  const row = await inviteRow(id)
  const email = String(row.email ?? '').toLowerCase()
  if (row.used_at == null && row.revoked_at == null && (await accountExists(db, email)))
    throw partnerAdminError(
      409,
      'PARTNER_INVITE_EXISTING_ACCOUNT',
      'This address already has an account, so it cannot be invited. Change that account instead.'
    )
  if (!truthy(row.needs_staff_approval) || row.used_at != null || row.revoked_at != null)
    throw notWaiting()
  const org = (await db('nivaro_partner_orgs')
    .where({ id: String(row.org_id) })
    .first()) as Row | undefined
  if (org?.status !== 'active')
    throw partnerAdminError(409, 'PARTNER_ORG_DISABLED', 'The organisation is turned off.')
  const cfg = await partnerConfig()
  const ws = cfg.workspaces.get(lower(org.workspace_id))
  const origin = ws ? partnerInviteOrigin(cfg, ws.workspaceId) : null
  if (!ws || !origin)
    throw partnerAdminError(
      409,
      'PARTNER_NO_ACTIVE_HOST',
      'This workspace has no active partner host for the invitation link.'
    )
  const code = randomBytes(32).toString('base64url')
  const now = new Date()
  const n = await db('nivaro_partner_invites')
    .where({ id: Number(row.id) })
    .whereNull('used_at')
    .whereNull('revoked_at')
    .update({
      code_hash: sha256(code),
      needs_staff_approval: false,
      approved_by: UUID_RE.test(String(by)) ? String(by) : null,
      expires_at: new Date(now.getTime() + PARTNER_INVITE_TTL_MS)
    })
  if (Number(n) !== 1) throw notWaiting()
  const sent = await mailInvite({
    to: email,
    code,
    origin,
    org,
    workspaceId: ws.workspaceId,
    workspaceName: ws.name,
    inviter: await inviterOf(row.invited_by, org)
  })
  if (sent !== 'sent') {
    // Back to waiting: staff can approve again once mail works.
    await db('nivaro_partner_invites')
      .where({ id: Number(row.id) })
      .whereNull('used_at')
      .update({ needs_staff_approval: true, approved_by: null })
    throw sent === 'unconfigured' ? mailNotConfigured() : refuse('BUSY')
  }
  await logged({
    action: 'partner_invite_approve',
    user: by,
    collection: 'nivaro_partner_invites',
    item: String(row.id)
  })
}

/** Staff (or the organisation's admin, through the partner routes) withdraw an invite. */
export async function revokePartnerInvite(id: number, by: string): Promise<void> {
  const row = await inviteRow(id)
  if (row.used_at != null)
    throw partnerAdminError(409, 'PARTNER_INVITE_USED', 'This invitation was already used.')
  if (row.revoked_at == null)
    await db('nivaro_partner_invites')
      .where({ id: Number(row.id) })
      .whereNull('used_at')
      .update({ revoked_at: new Date() })
  await logged({
    action: 'partner_invite_revoke',
    user: by,
    collection: 'nivaro_partner_invites',
    item: String(row.id)
  })
}

/** An invite's state: used, revoked, expired, waiting (for staff) or open. */
export type PartnerInviteState = 'used' | 'revoked' | 'expired' | 'waiting' | 'open'

/**
 * An organisation's invites, newest first: never the code or its hash. Each row keeps its stored
 * columns (id, email, expires_at, used_at, revoked_at, needs_staff_approval, approved_by,
 * invited_by, created_at) plus its `state`. The caller has checked the organisation.
 */
export async function listPartnerInvites(
  orgId: string
): Promise<Array<Row & { id: number; needs_staff_approval: boolean; state: PartnerInviteState }>> {
  const rows = (await db('nivaro_partner_invites')
    .where({ org_id: String(orgId) })
    .orderBy('id', 'desc')
    .select(
      'id',
      'email',
      'expires_at',
      'used_at',
      'revoked_at',
      'needs_staff_approval',
      'approved_by',
      'invited_by',
      'created_at'
    )) as Row[]
  const now = Date.now()
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    needs_staff_approval: r.needs_staff_approval === true || r.needs_staff_approval === 1,
    state: r.used_at
      ? 'used'
      : r.revoked_at
        ? 'revoked'
        : new Date(r.expires_at as string).getTime() <= now
          ? 'expired'
          : r.needs_staff_approval && !r.approved_by
            ? 'waiting'
            : 'open'
  }))
}

/** An open invite as an organisation's admin sees it on the team page. */
export type PartnerTeamInvite = {
  email: string
  status: 'sent' | 'waiting_for_staff'
  expires_at: string
}

const ANSWERED = new Set(['sent', 'waiting_for_staff'])
const answerProbe = appBox<{ at: number; has: boolean } | null>(() => null)

/** Whether nivaro_partner_invites.answered_status exists (migration 604): kept once seen, a
 *  miss is asked again after 30 s. */
async function answerColumnPresent(q: Knex = db): Promise<boolean> {
  const hit = answerProbe.value
  if (hit && (hit.has || Date.now() - hit.at < 30_000)) return hit.has
  let has = false
  try {
    has = await q.schema.hasColumn('nivaro_partner_invites', 'answered_status')
  } catch {
    has = false
  }
  answerProbe.value = { at: Date.now(), has }
  return has
}

/** Tests: forget the answered_status probe. */
export function forgetPartnerInviteColumns(): void {
  answerProbe.value = null
}

/**
 * The organisation's invites as its admin sees them on the team page: GET /api/partner/team.
 * Newest first, one per address (the newest), never the code or its hash, the invite id or the
 * inviter.
 *
 * A row shows exactly what its maker was answered (answered_status: an org admin's invite off
 * the organisation's email domains `waiting_for_staff`, anything else `sent`) and its FIRST
 * expiry (created_at + 7 days), and stays until then: a failed mail, a staff approval (which
 * gives a real invite a new code and expiry), a staff or automatic revocation, none of them
 * changes or hides it. Only an accepted invite leaves early, when its person joins the team
 * (which the admin sees anyway). So the placeholder row an address that already has an account
 * gets (needs_staff_approval, never mailed, never approvable) reads exactly like an invite to a
 * new address from creation to expiry. Rows from before migration 604 (no answer) are not listed.
 */
export async function listOpenTeamInvites(orgId: string): Promise<PartnerTeamInvite[]> {
  if (!UUID_RE.test(String(orgId)) || !(await partnerTablesPresent())) return []
  if (!(await answerColumnPresent())) return []
  const rows = (await db('nivaro_partner_invites')
    .where({ org_id: String(orgId) })
    .whereNull('used_at')
    .whereNotNull('answered_status')
    .orderBy('id', 'desc')
    .select('email', 'answered_status', 'created_at')) as Row[]
  const now = Date.now()
  const seen = new Set<string>()
  const out: PartnerTeamInvite[] = []
  for (const r of rows) {
    const email = lower(r.email)
    const status = String(r.answered_status ?? '')
    const made = asDate(r.created_at)
    if (!email || !made || !ANSWERED.has(status) || seen.has(email)) continue
    seen.add(email)
    const expires = made.getTime() + PARTNER_INVITE_TTL_MS
    if (expires <= now) continue
    out.push({
      email,
      status: status as PartnerTeamInvite['status'],
      expires_at: new Date(expires).toISOString()
    })
  }
  return out
}

/** "First Last" → first word + the rest; INVALID when empty or too long. */
function splitName(raw: unknown): { first: string; last: string | null } {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  if (!s || s.length > NAME_MAX) throw refuse('INVALID')
  const at = s.indexOf(' ')
  if (at < 0) return { first: s.slice(0, 100), last: null }
  return { first: s.slice(0, at).slice(0, 100), last: s.slice(at + 1).slice(0, 100) || null }
}

/** Why an invite row cannot be used now (null = it can). Never told to the caller. */
function unusable(row: Row | undefined, now: Date): string | null {
  if (!row) return 'unknown'
  if (row.used_at != null) return 'used'
  if (row.revoked_at != null) return 'revoked'
  const exp = asDate(row.expires_at)
  if (!exp || exp.getTime() <= now.getTime()) return 'expired'
  if (truthy(row.needs_staff_approval)) return 'waiting for staff'
  return null
}

/**
 * Accept an invite on this request's partner host: makes the account, sets its password and
 * opens a setup-only session (see the header). Refusals: NOT_FOUND (anything about the code,
 * host, organisation or address), INVALID (password or name), RATE_LIMITED, BUSY.
 */
export async function acceptPartnerInvite(
  app: FastifyInstance,
  req: FastifyRequest,
  input: { code: string; name: string; password: string }
): Promise<void> {
  const host = partnerHostOf(req)
  if (!host || host.strict || !host.workspace) throw refuse('NOT_FOUND')
  // Every attempt counts, before anything about it is judged.
  await countOrRefuse(
    app,
    `nvr:partner-invite-accept:${currentTenantKey()}:${addressDigest(String(req.ip ?? ''))}`,
    PARTNER_ACCEPT_MAX,
    PARTNER_ACCEPT_WINDOW_S
  )
  // Input checks first: their answer says nothing about the code (and a refused one never
  // spends it).
  const password = typeof input?.password === 'string' ? input.password : ''
  if (password.length < PARTNER_PASSWORD_MIN || password.length > PASSWORD_MAX)
    throw refuse('INVALID')
  const name = splitName(input?.name)
  const code = typeof input?.code === 'string' ? input.code.trim() : ''
  if (!CODE_RE.test(code)) throw refuse('NOT_FOUND')

  let made: { userId: string; inviteId: number; email: string }
  try {
    if (!(await partnerTablesPresent())) throw refuse('NOT_FOUND')
    const cfg = await partnerConfig()
    const now = new Date()
    made = await db.transaction(async (trx) => {
      const invite = (await trx('nivaro_partner_invites')
        .where({ code_hash: sha256(code) })
        .first()) as Row | undefined
      if (unusable(invite, now) || !invite) throw refuse('NOT_FOUND')
      const org = (await trx('nivaro_partner_orgs')
        .where({ id: String(invite.org_id) })
        .first()) as Row | undefined
      if (org?.status !== 'active') throw refuse('NOT_FOUND')
      // An invite an org admin issued holds only while that person is still an active admin of
      // this organisation (a demote or disable revokes them too; this is the second lock). A
      // staff-issued invite (the inviter is no partner member) is not affected.
      if (invite.invited_by != null && String(invite.invited_by) !== '') {
        const inviter = (await trx('nivaro_partner_members')
          .where({ user_id: String(invite.invited_by) })
          .first('org_id', 'status', 'is_org_admin')) as Row | undefined
        if (
          inviter &&
          (inviter.status !== 'active' ||
            !truthy(inviter.is_org_admin) ||
            lower(inviter.org_id) !== lower(invite.org_id))
        )
          throw refuse('NOT_FOUND')
      }
      const wsId = lower(org.workspace_id)
      if (wsId !== lower(host.workspace)) throw refuse('NOT_FOUND')
      const ws = cfg.workspaces.get(wsId)
      if (!ws?.partnerRole) throw refuse('NOT_FOUND')
      // The partner role is judged in the same unit as the user it is given to: it must exist
      // and hold neither admin nor app access.
      const role = (await trx('nivaro_roles')
        .where({ id: ws.partnerRole })
        .first('id', 'admin_access', 'app_access')) as Row | undefined
      if (!role?.id || truthy(role.admin_access) || truthy(role.app_access))
        throw refuse('NOT_FOUND')
      const email = String(invite.email ?? '').toLowerCase()
      if (!ADDRESS_RE.test(email) || (await accountExists(trx, email))) throw refuse('NOT_FOUND')
      // Nivaro Hub: the ONE offboard guard every path that leaves an account ACTIVE runs
      // (services/hub/people/block.ts; Hub mode only, a no-op elsewhere). An address the Hub
      // still blocks never becomes an account here, answered like any other refusal (NOT_FOUND).
      const { emailOffboarded } = await import('../hub/people/block.js')
      if (await emailOffboarded({ email })) throw refuse('NOT_FOUND')
      // Claim the invite: only one acceptance wins a race.
      const claimed = await trx('nivaro_partner_invites')
        .where({ id: Number(invite.id) })
        .whereNull('used_at')
        .whereNull('revoked_at')
        .update({ used_at: now })
      if (Number(claimed) !== 1) throw refuse('NOT_FOUND')
      const userId = randomUUID()
      await trx('nivaro_users').insert({
        id: userId,
        email,
        first_name: name.first,
        last_name: name.last,
        role: String(role.id),
        status: 'active',
        created_at: now,
        updated_at: now
      })
      await trx('nivaro_partner_members').insert({
        user_id: userId,
        org_id: String(org.id),
        is_org_admin: false,
        status: 'pending',
        setup_until: new Date(now.getTime() + PARTNER_FACTOR_RESET_WINDOW_MS),
        invited_by: invite.invited_by ?? null,
        created_at: now,
        updated_at: now
      })
      return { userId, inviteId: Number(invite.id), email }
    })
  } catch (err) {
    if (err instanceof PartnerRefusal) throw err
    throw refuse('BUSY')
  }

  forgetPartnerMembership(made.userId)
  try {
    await setPartnerPassword(app.redis, made.userId, password)
  } catch {
    // No password = no way in: the account is taken back and the code works again.
    await undoAccept(made).catch(() => undefined)
    throw refuse('BUSY')
  }
  await logged({
    action: 'partner_invite_accept',
    user: made.userId,
    req,
    collection: 'nivaro_partner_invites',
    item: String(made.inviteId)
  })
  try {
    await startPartnerSetupSession(app, req, made.userId)
  } catch (err) {
    // The account stands: the person signs in with the password and lands in the same setup.
    req.log?.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'partner invite: the setup session could not be opened'
    )
  }
}

async function undoAccept(made: { userId: string; inviteId: number }): Promise<void> {
  await db.transaction(async (trx) => {
    await trx('nivaro_partner_members').where({ user_id: made.userId }).delete()
    await trx('nivaro_users').where({ id: made.userId }).delete()
    await trx('nivaro_partner_invites').where({ id: made.inviteId }).update({ used_at: null })
  })
  forgetPartnerMembership(made.userId)
}
