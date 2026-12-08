import { appBox } from '../app-state.js'
import {
  type AppRegistration,
  appGraphToken,
  cleanMailboxAddress,
  type FetchLike,
  GRAPH_ORIGIN,
  GraphHttpError,
  graphGet
} from './graph.js'

/**
 * Does the app registration's own token carry the APPLICATION permission Mail.Read? The
 * Connected mailboxes card asks so it can say which way a mailbox can be read before anyone
 * tries: with Mail.Read granted (and the address on the server's MAILBOX_APP_ALLOWLIST) a
 * mailbox is added by its address alone, no sign-in; without it only the delegated sign-in
 * works. The token's `roles` claim is the truth — what was consented, not what was asked for.
 *
 * Minted only when someone opens the card AND app mode is possible (a registration and an
 * allowlist); remembered 10 minutes per app (a consent change shows up then, or at once with
 * `fresh`). A failed token call is 'unknown' with Microsoft's words, never 'missing'.
 */

export type AppMailReadState = 'granted' | 'missing' | 'unknown'
export type AppMailRead = { state: AppMailReadState; detail: string | null; checked_at: string }

/** Roles that let the app token read a mailbox's messages. */
export const MAIL_READ_ROLES = ['Mail.Read', 'Mail.ReadWrite']

const TTL_MS = 10 * 60_000
const memo = appBox<{ at: number; key: string; value: AppMailRead } | null>(() => null)

/** The application `roles` claim of an access token (never verified here: it came straight from
 *  Microsoft's token endpoint over TLS, and only decides what the card says). */
export function rolesOf(token: string): string[] {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')
    ) as { roles?: unknown }
    return Array.isArray(payload.roles) ? payload.roles.map(String) : []
  } catch {
    return []
  }
}

export function mailReadFromRoles(roles: string[]): AppMailReadState {
  return roles.some((r) => MAIL_READ_ROLES.includes(r)) ? 'granted' : 'missing'
}

export async function appMailReadPermission(
  reg: AppRegistration,
  opts: { fetch?: FetchLike; fresh?: boolean; now?: number } = {}
): Promise<AppMailRead> {
  const now = opts.now ?? Date.now()
  const key = `${reg.tenant}|${reg.clientId}`
  const hit = memo.value
  if (!opts.fresh && hit && hit.key === key && now - hit.at < TTL_MS) return hit.value
  let value: AppMailRead
  try {
    const { accessToken } = await appGraphToken(reg, opts.fetch ?? (globalThis.fetch as FetchLike))
    const state = mailReadFromRoles(rolesOf(accessToken))
    value = {
      state,
      detail:
        state === 'granted'
          ? null
          : 'The app token has no Mail.Read application permission. Grant Mail.Read as an APPLICATION permission with admin consent, or connect mailboxes by signing in.',
      checked_at: new Date(now).toISOString()
    }
  } catch (err) {
    value = {
      state: 'unknown',
      detail: String((err as { message?: unknown })?.message ?? err).slice(0, 300),
      checked_at: new Date(now).toISOString()
    }
  }
  memo.value = { at: now, key, value }
  return value
}

export function forgetAppMailRead(): void {
  memo.reset()
}

// ── How far app mode reaches (security review M4) ────────────────────────────

export type AppReachState = 'tenant_wide' | 'limited' | 'unknown'
export type AppReach = { state: AppReachState; detail: string | null; checked_at: string }

/** The warning the card and readiness show when the app's permission reads a mailbox that is
 *  not on the list (the coordinator's words, 2026-12-08). */
export const TENANT_WIDE_WARNING =
  'This app can read every mailbox in the organisation. Ask your Exchange admins to limit it to the listed mailboxes.'

const reachMemo = appBox<{ at: number; key: string; value: AppReach } | null>(() => null)

/**
 * Probe ONE mailbox that is NOT on the allowlist with the app's own token: a folder id only
 * (`/mailFolders/inbox?$select=id`), never a message. 200 = the permission reaches every mailbox
 * (no Exchange application access policy) → tenant_wide; 403 = limited; 404 / anything else =
 * try the next candidate, then unknown. Candidates: env MAILBOX_APP_PROBE_ADDRESS first, then
 * the given addresses (active people of the app at the allowlist's domains), never one on the
 * list. Remembered 10 minutes per app (`fresh` asks again).
 */
export async function appModeReach(
  reg: AppRegistration,
  allowlist: string[],
  candidates: string[],
  opts: { fetch?: FetchLike; fresh?: boolean; now?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<AppReach> {
  const now = opts.now ?? Date.now()
  const env = opts.env ?? process.env
  const listed = new Set(allowlist.map((a) => a.toLowerCase()))
  const probeEnv = cleanMailboxAddress(String(env.MAILBOX_APP_PROBE_ADDRESS ?? ''))
  const pool: string[] = []
  for (const raw of [probeEnv, ...candidates]) {
    const a = raw ? cleanMailboxAddress(raw) : null
    if (a && !listed.has(a) && !pool.includes(a)) pool.push(a)
    if (pool.length >= 3) break
  }
  const key = `${reg.tenant}|${reg.clientId}|${[...listed].sort().join(',')}|${pool.join(',')}`
  const hit = reachMemo.value
  if (!opts.fresh && hit && hit.key === key && now - hit.at < TTL_MS) return hit.value
  const at = new Date(now).toISOString()
  let value: AppReach = {
    state: 'unknown',
    detail: pool.length
      ? 'No mailbox outside the list answered the check.'
      : 'No mailbox outside the list to check with (set MAILBOX_APP_PROBE_ADDRESS to one).',
    checked_at: at
  }
  try {
    const fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike)
    const { accessToken } = await appGraphToken(reg, fetchImpl)
    for (const a of pool) {
      try {
        await graphGet(
          `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(a)}/mailFolders/inbox?$select=id`,
          accessToken,
          fetchImpl,
          { timeoutMs: 10_000 }
        )
        value = { state: 'tenant_wide', detail: TENANT_WIDE_WARNING, checked_at: at }
        break
      } catch (err) {
        if (err instanceof GraphHttpError && err.status === 403) {
          value = {
            state: 'limited',
            detail: 'The app’s permission is limited: a mailbox outside the list refused it.',
            checked_at: at
          }
          break
        }
      }
    }
  } catch (err) {
    value = {
      state: 'unknown',
      detail: String((err as { message?: unknown })?.message ?? err).slice(0, 300),
      checked_at: at
    }
  }
  reachMemo.value = { at: now, key, value }
  return value
}

export function forgetAppReach(): void {
  reachMemo.reset()
}
