import { cleanMailboxAddress } from './graph.js'

/**
 * App mode (application Mail.Read) reads EVERY mailbox in the Microsoft tenant unless an Exchange
 * application access policy limits it, so which mailboxes Nivaro may read that way is decided by
 * whoever runs the deployment, not by an admin in the app: env MAILBOX_APP_ALLOWLIST (comma list
 * of addresses; MAILBOX_APP_ALLOWLIST_FILE works like every X_FILE). Unset = app mode refused.
 * Read on every call (no module state); an entry that is not an address is ignored.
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
  const list = appModeAllowlist(env)
  if (list.length === 0)
    return `App permission is off on this server: the server's ${ALLOWLIST_ENV} names no mailbox. Ask whoever runs the server to list the mailboxes the app may read, or connect this one by signing in.`
  const a = cleanMailboxAddress(mailbox)
  if (a && list.includes(a)) return null
  return `${mailbox} is not in this server's ${ALLOWLIST_ENV}, so the app's own permission may not read it. Ask whoever runs the server to add it, or connect it by signing in.`
}
