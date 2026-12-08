import { appBox } from '../app-state.js'
import { type AppRegistration, appGraphToken, type FetchLike } from './graph.js'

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
