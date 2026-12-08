import type { ReadinessResult } from '@nivaro/extension-kit'
import type { PublicMailboxConnection } from './store.js'

/**
 * Readiness `mailbox-read`: every enabled connected mailbox read without error, and recently.
 * Passes while none is connected (the feature is off until an admin connects one); staleness
 * counts only while an extension listens. Pure judge — services/mailboxes/run.ts feeds it.
 */

/** Past this with no good read, a mailbox counts as not being read (the job runs every 5 min). */
export const MAILBOX_STALE_MS = 30 * 60_000

export function judgeMailboxes(
  connections: PublicMailboxConnection[] | null,
  opts: { listeners: number; now?: Date }
): ReadinessResult {
  const now = opts.now ?? new Date()
  if (connections === null)
    return { status: 'pass', detail: 'Connected mailboxes are not set up on this database yet.' }
  const enabled = connections.filter((c) => c.enabled)
  if (enabled.length === 0) return { status: 'pass', detail: 'No mailbox is connected.' }
  const blockers: string[] = []
  for (const c of enabled) {
    if (c.failed_messages > 0) {
      const by = Object.entries(c.failed_by ?? {})
        .map(([ext, n]) => `${ext} ${n}`)
        .join(', ')
      blockers.push(
        `${c.mailbox_address}: ${c.failed_messages} message${c.failed_messages === 1 ? '' : 's'} could not be handed over to the extensions after every attempt${by ? ` (${by})` : ''}`
      )
    }
    if (c.last_error) {
      blockers.push(`${c.mailbox_address}: ${c.last_error.slice(0, 300)}`)
      continue
    }
    const last = c.last_read_at ? Date.parse(c.last_read_at) : Number.NaN
    const since = c.connected_at ? Date.parse(c.connected_at) : Number.NaN
    const ref = Number.isFinite(last) ? last : since
    // While no extension listens the inbox is not read (only the sign-in is kept alive).
    if (opts.listeners > 0 && Number.isFinite(ref) && now.getTime() - ref > MAILBOX_STALE_MS)
      blockers.push(
        `${c.mailbox_address}: not read for ${Math.round((now.getTime() - ref) / 60_000)} minutes`
      )
  }
  if (blockers.length === 0)
    return {
      status: 'pass',
      detail: `${enabled.length} connected mailbox${enabled.length === 1 ? ' is' : 'es are'} being read.`
    }
  return {
    status: 'warn',
    detail: 'A connected mailbox is not being read — reconnect it in Settings → Microsoft.',
    blockers
  }
}
