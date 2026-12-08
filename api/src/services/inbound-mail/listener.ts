import type { FastifyInstance } from 'fastify'
import { mailboxListenerCount, registerMailboxListener } from '../mailboxes/listeners.js'
import { handleInboundMessage, realHandleDeps } from './handle.js'
import { inboundMailState } from './settings.js'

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
    await handleInboundMessage(message, realHandleDeps(app))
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
