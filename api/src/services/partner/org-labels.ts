import { db } from '../../db/index.js'
import type { PartnerAuditAction } from './audit.js'

/**
 * Partner organisation labels for staff history surfaces (record history, the timeline): which
 * organisation a partner person belongs to, and the organisation a share / unshare names. Batch
 * reads only (one statement per call, never one per row); a failed read or a database without
 * the partner tables answers an empty map — the labels are decoration, never access.
 */

export interface PartnerOrgLabel {
  id: string
  name: string
}

const key = (v: unknown) => String(v ?? '').toUpperCase()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The organisation of each partner person, keyed by user id in upper case. */
export async function partnerOrgsOfUsers(
  userIds: Iterable<unknown>
): Promise<Map<string, PartnerOrgLabel>> {
  const out = new Map<string, PartnerOrgLabel>()
  const ids = [...new Set([...userIds].map((v) => String(v ?? '')).filter((v) => UUID_RE.test(v)))]
  if (ids.length === 0) return out
  try {
    const rows = (await db('nivaro_partner_members as m')
      .join('nivaro_partner_orgs as o', 'o.id', 'm.org_id')
      .whereIn('m.user_id', ids)
      .select('m.user_id as user_id', 'o.id as org_id', 'o.name as org_name')) as Array<
      Record<string, unknown>
    >
    for (const r of rows)
      out.set(key(r.user_id), { id: String(r.org_id), name: String(r.org_name ?? '') })
  } catch {
    /* no partner tables, or a failed read: no labels */
  }
  return out
}

/** Which of `userIds` are partner accounts (have a partner member row), upper case. */
export async function partnerMemberIds(userIds: Iterable<unknown>): Promise<Set<string>> {
  const out = new Set<string>()
  const ids = [...new Set([...userIds].map((v) => String(v ?? '')).filter((v) => UUID_RE.test(v)))]
  if (ids.length === 0) return out
  try {
    const rows = (await db('nivaro_partner_members')
      .whereIn('user_id', ids)
      .select('user_id')) as Array<{ user_id: unknown }>
    for (const r of rows) out.add(key(r.user_id))
  } catch {
    /* no partner tables, or a failed read: nobody is labelled a partner */
  }
  return out
}

/** Organisation names by id, keyed by id in upper case. */
export async function partnerOrgNamesById(orgIds: Iterable<unknown>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = [...new Set([...orgIds].map((v) => String(v ?? '')).filter((v) => UUID_RE.test(v)))]
  if (ids.length === 0) return out
  try {
    const rows = (await db('nivaro_partner_orgs').whereIn('id', ids).select('id', 'name')) as Array<
      Record<string, unknown>
    >
    for (const r of rows) out.set(key(r.id), String(r.name ?? ''))
  } catch {
    /* no partner tables, or a failed read: no labels */
  }
  return out
}

/** The activity actions services/partner/shares.ts writes when staff share / unshare a record. */
export const PARTNER_SHARE_ACTIONS: readonly string[] = ['partner_share', 'partner_unshare']

/** Every partner audit action (services/partner/audit.ts writes `partner_<action>` rows). The
 *  type check below fails the build when audit.ts gains an action this list does not name. */
const PARTNER_AUDIT_ACTIONS = [
  'sign_in',
  'read',
  'download',
  'create',
  'update',
  'move',
  'comment',
  'upload',
  'share',
  'unshare',
  'invite',
  'team_change',
  'profile',
  'factor_change',
  'chat_send',
  'chat_upload',
  'huddle_join',
  'huddle_leave'
] as const satisfies readonly PartnerAuditAction[]
type MissingAuditAction = Exclude<PartnerAuditAction, (typeof PARTNER_AUDIT_ACTIONS)[number]>
const auditListComplete: [MissingAuditAction] extends [never] ? true : never = true
void auditListComplete

/**
 * Partner activity rows that are LOGS, never a reason anyone gave: staff share / unshare and every
 * partner audit row. The record Notes thread leaves them out (services/record-notes.ts).
 */
export const PARTNER_LOG_ACTIONS: readonly string[] = [
  ...PARTNER_SHARE_ACTIONS,
  ...PARTNER_AUDIT_ACTIONS.map((a) => `partner_${a}`)
]

/**
 * The organisation a share / unshare activity row names: shares.ts writes the comment as
 * `Shared with <name>` / `Unshared from <name>` (the name as it was then). Null for any other row.
 */
export function partnerShareOrgName(action: unknown, comment: unknown): string | null {
  const a = String(action ?? '')
  if (!PARTNER_SHARE_ACTIONS.includes(a)) return null
  const m = (a === 'partner_share' ? /^Shared with (.+)$/s : /^Unshared from (.+)$/s).exec(
    String(comment ?? '').trim()
  )
  return m ? m[1].trim() || null : null
}
