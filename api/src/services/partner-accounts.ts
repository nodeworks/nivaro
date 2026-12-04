import type { Redis } from 'ioredis'
import { hashPassword } from '../auth/password-hash.js'
import { revokeUserSessions } from '../auth/session.js'
import { db } from '../db/index.js'
import { appMap } from './app-state.js'

/**
 * Partner accounts — people from outside the organisation (a supplier's staff) who sign in only
 * on a partner host (services/partner-hosts.ts). Core keeps no table for them: an extension says
 * which nivaro_users rows are partner accounts and in what state, through
 * `ctx.partnerHosts.registerAccountCheck` (and how they prove a second factor beyond core TOTP,
 * through `registerSecondFactor`).
 *
 *   'active'    may sign in on a partner host (with a second factor set up)
 *   'pending'   may sign in only to finish setting up (a setup-only session)
 *   'disabled'  refused everywhere: sign-in answers like a wrong password, sessions end
 *   null        not a partner account (an internal person) — no check registered = nobody is
 *
 * Rules (routes/auth.ts sign-in, middleware/authenticate.ts every request):
 *  - a partner account signs in only on a partner host, an internal account only on an internal
 *    host; the other way round answers exactly like a wrong password;
 *  - a check that throws (or answers anything else) REFUSES (fail closed) — never cached, and it
 *    never ends a session (it may be a passing database error);
 *  - the answer is cached per app and user for PARTNER_ACCOUNT_CACHE_MS; sign-in always asks
 *    fresh, `forgetPartnerAccount` drops one person's answer at once (this process).
 */

export type PartnerAccountState = 'active' | 'pending' | 'disabled'
/** 'unknown' = a check threw or answered something else: refuse, do not end anything. */
export type PartnerAccountVerdict = PartnerAccountState | null | 'unknown'
export type PartnerAccountCheck = (userId: string) => Promise<PartnerAccountState | null>
export type PartnerSecondFactorCheck = (userId: string) => Promise<'totp' | 'email' | null>

export const PARTNER_ACCOUNT_CACHE_MS = 30_000
export const PARTNER_PASSWORD_MIN = 12
const PARTNER_PASSWORD_MAX = 1024
const STATES = new Set<unknown>(['active', 'pending', 'disabled', null])

const accountChecks: PartnerAccountCheck[] = []
const factorChecks: PartnerSecondFactorCheck[] = []
/** Per app (appMap) and user id (upper case): the last verdict and when it was read. */
const verdicts = appMap<string, { v: PartnerAccountState | null; at: number }>()

/** ctx.partnerHosts.registerAccountCheck: several checks = the first non-null answer wins. */
export function registerPartnerAccountCheck(fn: PartnerAccountCheck): void {
  if (typeof fn === 'function') accountChecks.push(fn)
}

/** ctx.partnerHosts.registerSecondFactor: a second factor an extension provides ('email'). */
export function registerPartnerSecondFactor(fn: PartnerSecondFactorCheck): void {
  if (typeof fn === 'function') factorChecks.push(fn)
}

/** Whether any extension registered a partner account check (none = there are no partner accounts). */
export function partnerAccountChecksRegistered(): boolean {
  return accountChecks.length > 0
}

/** Drop the cached verdict for one person (or everyone): the next request asks again. */
export function forgetPartnerAccount(userId?: string | null): void {
  if (userId == null) verdicts.clear()
  else verdicts.delete(String(userId).toUpperCase())
}

/** Tests: drop every registered check and cached verdict. */
export function resetPartnerAccountsForTest(): void {
  accountChecks.length = 0
  factorChecks.length = 0
  verdicts.clear()
}

/** What the registered checks say about `userId` (see the header). `fresh` skips the cache. */
export async function partnerAccountState(
  userId: string | number,
  opts: { fresh?: boolean } = {}
): Promise<PartnerAccountVerdict> {
  if (accountChecks.length === 0) return null
  const id = String(userId)
  const key = id.toUpperCase()
  const now = Date.now()
  if (!opts.fresh) {
    const hit = verdicts.get(key)
    if (hit && now - hit.at < PARTNER_ACCOUNT_CACHE_MS) return hit.v
  }
  let v: PartnerAccountState | null = null
  try {
    for (const check of [...accountChecks]) {
      const answer = await check(id)
      if (!STATES.has(answer)) return 'unknown'
      if (answer !== null) {
        v = answer as PartnerAccountState
        break
      }
    }
  } catch {
    return 'unknown'
  }
  verdicts.set(key, { v, at: now })
  return v
}

/** "Is this a partner account?" — true for any partner state AND when a check failed (fail
 *  closed: an unknown account is kept away from wherever partner accounts may not go). */
export async function isPartnerAccount(userId: string | number): Promise<boolean> {
  return (await partnerAccountState(userId)) !== null
}

/** The second factor a partner account has set up: core TOTP first, then an extension's email
 *  code. null = none yet; 'unknown' = a check threw (refuse, never treat as "none"). */
export async function partnerSecondFactor(user: {
  id: unknown
  totp_enabled?: unknown
}): Promise<'totp' | 'email' | null | 'unknown'> {
  if (user.totp_enabled === true || user.totp_enabled === 1) return 'totp'
  try {
    for (const check of [...factorChecks])
      if ((await check(String(user.id))) === 'email') return 'email'
  } catch {
    return 'unknown'
  }
  return null
}

function coded(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/**
 * ctx.partnerHosts.setPassword: set a partner account's password (at least
 * PARTNER_PASSWORD_MIN characters) with the core hash, and end that person's other sessions and
 * phones (`keepSession` = the session id to keep, e.g. the one that just set it). Only for a
 * partner account (asked fresh); throws a coded error otherwise.
 */
export async function setPartnerPassword(
  redis: Redis,
  userId: string,
  password: string,
  opts: { keepSession?: string | null } = {}
): Promise<void> {
  if (typeof password !== 'string' || password.length < PARTNER_PASSWORD_MIN)
    throw coded(
      `A password needs at least ${PARTNER_PASSWORD_MIN} characters.`,
      'PASSWORD_TOO_SHORT'
    )
  if (password.length > PARTNER_PASSWORD_MAX)
    throw coded('That password is too long.', 'PASSWORD_TOO_LONG')
  const state = await partnerAccountState(userId, { fresh: true })
  if (state === 'unknown')
    throw coded('Could not check this account. Try again.', 'PARTNER_CHECK_FAILED')
  if (state === null) throw coded('Not a partner account.', 'NOT_A_PARTNER_ACCOUNT')
  const password_hash = await hashPassword(password)
  const n = await db('nivaro_users')
    .where({ id: userId })
    .update({ password_hash, updated_at: new Date() })
  if (!n) throw coded('Account not found.', 'NOT_FOUND')
  await revokeUserSessions(redis, String(userId), { except: opts.keepSession ?? null })
}
