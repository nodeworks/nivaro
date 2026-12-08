import type { MailboxMessage } from '@nivaro/extension-kit'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { mailboxListenerCount, registerMailboxListener } from '../mailboxes/listeners.js'
import { classifyInbound } from './classify.js'
import {
  type HandleDeps,
  handleInboundMessage,
  headersFor,
  planReply,
  realHandleDeps
} from './handle.js'
import { messageIdKind } from './message-id.js'
import { inboundMailState } from './settings.js'
import { findSend, inboundTablesReady } from './store.js'

/**
 * Inbound mail rides the connected-mailbox reader (services/mailboxes): one listener, registered
 * once at boot under the core's own name. It does nothing while inbound mail is off, and while it
 * is off it is not counted as a listener (runMailboxReadCron), so a mailbox nobody else listens to
 * keeps waiting exactly as before instead of being read past.
 */
export const INBOUND_LISTENER_ID = 'nivaro-core:inbound-mail'

export function registerInboundMailListener(app: FastifyInstance): void {
  if (mailboxListenerCount(INBOUND_LISTENER_ID) > 0) return
  registerMailboxListener(INBOUND_LISTENER_ID, async (message) => {
    // Off, another mailbox, not one of this environment's sends: 'skipped' ("not mine"), never
    // success — the reader then judges the message by the listeners that DID take it (review C1).
    const r = await handleInboundMessage(message, realHandleDeps(app))
    return r.skipped && r.skipped !== 'seen' ? 'skipped' : undefined
  })
}

/** Listeners that will act on a message right now (inbound mail counts only while it is on). */
export async function activeMailboxListenerCount(): Promise<number> {
  const all = mailboxListenerCount()
  const core = mailboxListenerCount(INBOUND_LISTENER_ID)
  if (!core) return all
  const on = await inboundMailState()
    .then((s) => s.active)
    .catch(() => false)
  return on ? all : all - core
}

/**
 * ctx.mailboxes.coreTakesReply (the efp-ops / core split): true only when core inbound mail WILL
 * POST this message itself (security review L7, code review M5) — it is on, live, posting
 * replies, reading this mailbox, the message is a person's reply naming one of this
 * environment's CORE sends (not an `nvr.ext.` one), and every check the post makes passes
 * (sender proof, recipient, target, the person, their access: planReply, read-only). An
 * extension that would also file it (efp-ops bid replies, by bid number) then leaves it to core,
 * so one reply is never written twice; in every other case — refused, dry run, off — the
 * extension keeps filing exactly as before.
 */
export async function coreTakesReply(
  message: MailboxMessage,
  deps: Pick<HandleDeps, 'senderAddress' | 'personByEmail' | 'check'> = realHandleDeps(null)
): Promise<boolean> {
  const state = await inboundMailState()
  if (!state.active || state.mode !== 'live' || !state.post_replies) return false
  const target = state.mailbox ?? (await deps.senderAddress())
  if (!target || message.mailbox.toLowerCase() !== target) return false
  if (!(await inboundTablesReady(db))) return false
  const headers = await headersFor(message)
  const from = String(message.from?.address ?? '').toLowerCase() || null
  const c = classifyInbound({
    mailbox: message.mailbox.toLowerCase(),
    from,
    subject: message.subject,
    headers,
    bodyText: message.bodyText
  })
  if (c.kind !== 'reply') return false
  const send = await findSend(db, c.ids)
  if (!send || messageIdKind(send.message_id) !== 'core') return false
  const plan = await planReply(deps, state, message, headers, send)
  return plan.ok
}
