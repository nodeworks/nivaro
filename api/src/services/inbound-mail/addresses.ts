/**
 * Inbound mail — bounced addresses (nivaro_mail_address_status, migration 608): the admin list,
 * Clear, and the sign-in rule (a person who signs in with that email address proves it works).
 * Clearing a SUPPRESSED address also removes the send path's suppression row
 * (nivaro_mail_suppressions) — only ones inbound mail made: a suppression from an SMTP refusal
 * at send time (#1299) has no `suppressed` row here and is left alone.
 */
import { db } from '../../db/index.js'
import {
  ADDRESS_TABLE,
  type AddressStatusRow,
  clearAddressStatus,
  inboundTablesReady
} from './store.js'

export async function clearBouncedAddress(
  address: string,
  how: 'admin' | 'sign_in',
  by: string | null
): Promise<AddressStatusRow | null> {
  const a = String(address ?? '')
    .trim()
    .toLowerCase()
  if (!a.includes('@')) return null
  if (!(await inboundTablesReady(db))) return null
  const prev = await clearAddressStatus(db, a, how, by)
  if (prev?.status === 'suppressed') {
    const { clearSuppression } = await import('../mail-suppressions.js')
    await clearSuppression(a, by).catch(() => null)
  }
  return prev
}

/** A real sign-in (Microsoft, password, SAML) clears that person's bounced address. Never throws. */
export async function clearBouncesOnSignIn(userId: string): Promise<void> {
  try {
    const row = (await db('nivaro_users').where({ id: userId }).first('email')) as
      | { email?: string | null }
      | undefined
    if (!row?.email) return
    if (!(await inboundTablesReady(db))) return
    const has = await db(ADDRESS_TABLE)
      .where({ address: String(row.email).toLowerCase() })
      .whereNot('status', 'ok')
      .first('id')
    if (!has) return
    await clearBouncedAddress(row.email, 'sign_in', userId)
  } catch {
    // Signing in never fails on this.
  }
}

/** Bounced addresses (not cleared), newest bounce first, with the person they belong to. */
export async function listBouncedAddresses(
  opts: { limit?: number; status?: 'bad' | 'suppressed' } = {}
): Promise<Array<AddressStatusRow & { user_id: string | null; user_name: string | null }>> {
  if (!(await inboundTablesReady(db))) return []
  const q = db(ADDRESS_TABLE)
    .whereNot('status', 'ok')
    .orderBy('last_bounce_at', 'desc')
    .limit(Math.min(Math.max(opts.limit ?? 200, 1), 500))
  if (opts.status) q.where('status', opts.status)
  const rows = (await q.select('*')) as AddressStatusRow[]
  if (!rows.length) return []
  const people = (await db('nivaro_users')
    .whereRaw(
      `LOWER(email) IN (${rows.map(() => '?').join(', ')})`,
      rows.map((r) => r.address)
    )
    .select('id', 'email', 'first_name', 'last_name')) as Array<{
    id: string
    email: string | null
    first_name: string | null
    last_name: string | null
  }>
  const byEmail = new Map(people.map((p) => [String(p.email ?? '').toLowerCase(), p]))
  return rows.map((r) => {
    const p = byEmail.get(r.address)
    const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || null : null
    return { ...r, user_id: p ? String(p.id) : null, user_name: name }
  })
}

/** The bounce flag for one person's page: their address's status when it is not ok. */
export async function bounceFlagFor(email: string | null | undefined): Promise<{
  status: 'bad' | 'suppressed'
  last_bounce_at: Date | null
  last_reason: string | null
} | null> {
  const a = String(email ?? '')
    .trim()
    .toLowerCase()
  if (!a.includes('@')) return null
  if (!(await inboundTablesReady(db))) return null
  const row = (await db(ADDRESS_TABLE).where({ address: a }).whereNot('status', 'ok').first()) as
    | AddressStatusRow
    | undefined
  if (!row) return null
  return {
    status: row.status === 'suppressed' ? 'suppressed' : 'bad',
    last_bounce_at: row.last_bounce_at ?? null,
    last_reason: row.last_reason ?? null
  }
}
