import { perAppJobs } from '../deployment-mode.js'
import { type AppRegistration, cleanMailboxAddress } from './graph.js'

/**
 * App mode (application Mail.Read) reads EVERY mailbox in the Microsoft tenant unless an Exchange
 * application access policy limits it, so which mailboxes Nivaro may read that way is decided by
 * whoever runs the deployment, not by an admin in the app: env MAILBOX_APP_ALLOWLIST (comma list
 * of addresses; MAILBOX_APP_ALLOWLIST_FILE works like every X_FILE). Unset = app mode refused.
 * Read on every call (no module state); an entry that is not an address is ignored.
 *
 * Refused outright on a Hub shared deployment (one app's permission would be another app's), and
 * whenever the list is empty. The RECOMMENDED setup is a separate app registration that holds only
 * Mail.Read (MAILBOX_APP_CLIENT_ID + MAILBOX_APP_CLIENT_SECRET, same tenant), limited in Exchange
 * to the listed mailboxes by an application access policy; without those env vars the sign-in
 * registration is used. The card and readiness probe one mailbox NOT on the list and warn when
 * it reads (app-permission.ts appModeReach).
 */

export const ALLOWLIST_ENV = 'MAILBOX_APP_ALLOWLIST'

export function appModeAllowlist(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = []
  for (const part of String(env.MAILBOX_APP_ALLOWLIST ?? '').split(',')) {
    const a = cleanMailboxAddress(part)
    if (a && !out.includes(a)) out.push(a)
  }
  return out
}

/** Null when app mode may read `mailbox`; else the sentence to answer. */
export function appModeRefusal(
  mailbox: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (perAppJobs(env))
    return 'App permission is not available on a shared deployment: one app’s permission would read mail for every app on it. Connect the mailbox by signing in.'
  const list = appModeAllowlist(env)
  if (list.length === 0)
    return `App permission is off on this server: the server's ${ALLOWLIST_ENV} names no mailbox. Ask whoever runs the server to list the mailboxes the app may read, or connect this one by signing in.`
  const a = cleanMailboxAddress(mailbox)
  if (a && list.includes(a)) return null
  return `${mailbox} is not in this server's ${ALLOWLIST_ENV}, so the app's own permission may not read it. Ask whoever runs the server to add it, or connect it by signing in.`
}

/** The registration app mode reads with: a separate one when MAILBOX_APP_CLIENT_ID and
 *  MAILBOX_APP_CLIENT_SECRET are both set (same Entra tenant as the sign-in), else the base one. */
export async function mailboxAppRegistration(
  base: () => Promise<AppRegistration>,
  env: NodeJS.ProcessEnv = process.env
): Promise<AppRegistration> {
  const b = await base()
  const clientId = String(env.MAILBOX_APP_CLIENT_ID ?? '').trim()
  const secret = String(env.MAILBOX_APP_CLIENT_SECRET ?? '').trim()
  if (!clientId || !secret) return b
  return { tenant: b.tenant, clientId, secret }
}

/** Is a separate app-mode registration configured (the recommended setup)? */
export function separateAppRegistration(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    String(env.MAILBOX_APP_CLIENT_ID ?? '').trim() !== '' &&
    String(env.MAILBOX_APP_CLIENT_SECRET ?? '').trim() !== ''
  )
}
