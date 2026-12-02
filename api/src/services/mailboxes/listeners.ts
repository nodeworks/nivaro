import type { MailboxMessage } from '@nivaro/extension-kit'

/**
 * Who hears a new connected-mailbox message (`ctx.mailboxes.onMessage`).
 *
 * Process-wide by design (like every extension registry): the reader calls `deliverMailboxMessage`
 * inside the app's own job context, so a listener's reads land in the right app. Each listener is
 * isolated: a throw, a rejected promise or a hang past the time limit is logged and the next
 * listener (and the next message) still runs.
 */

export type { MailboxMessage } from '@nivaro/extension-kit'

type Listener = (message: MailboxMessage) => void | Promise<void>

const listeners = new Map<string, Listener[]>()

/** Test seam: replaced in tests so the loader (and its imports) never loads. */
let isEnabled: (extension: string) => Promise<boolean> = async (extension) => {
  const { extensionRegistry } = await import('../../extensions/loader.js')
  return extensionRegistry.get(extension)?.enabled !== false
}
export function _setMailboxListenersEnabledCheck(fn: typeof isEnabled): void {
  isEnabled = fn
}
export function _resetMailboxListeners(): void {
  listeners.clear()
}

/** Returns false (and registers nothing) for a handler that is not a function. */
export function registerMailboxListener(extension: string, fn: Listener): boolean {
  if (typeof fn !== 'function') return false
  const list = listeners.get(extension) ?? []
  list.push(fn)
  listeners.set(extension, list)
  return true
}

export function unregisterMailboxListeners(extension: string): void {
  listeners.delete(extension)
}

export function mailboxListenerCount(extension?: string): number {
  if (extension) return listeners.get(extension)?.length ?? 0
  let n = 0
  for (const list of listeners.values()) n += list.length
  return n
}

export const LISTENER_TIMEOUT_MS = 120_000

/** An error as one short line (≤ 200 characters), never the error object or its fields. */
export function trimmedError(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.replace(/\s+/g, ' ').trim().slice(0, 200)
}

export type DeliveryOutcome = { listeners: number; failed: number }

/**
 * Hand one message to every listener of every enabled extension, one after another. Never throws.
 */
export async function deliverMailboxMessage(
  message: MailboxMessage,
  opts: { timeoutMs?: number; log?: (obj: unknown, msg: string) => void } = {}
): Promise<DeliveryOutcome> {
  const timeoutMs = opts.timeoutMs ?? LISTENER_TIMEOUT_MS
  const log = opts.log ?? ((obj, msg) => console.error(obj, msg))
  const out: DeliveryOutcome = { listeners: 0, failed: 0 }
  for (const [extension, list] of [...listeners]) {
    let enabled = true
    try {
      enabled = await isEnabled(extension)
    } catch {
      enabled = true
    }
    if (!enabled) continue
    for (const fn of list) {
      out.listeners++
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.resolve().then(() => fn(message)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`listener took longer than ${timeoutMs} ms`)),
              timeoutMs
            )
            timer.unref?.()
          })
        ])
      } catch (err) {
        out.failed++
        try {
          // Only a trimmed message: an extension's error may quote the mail's subject or body.
          log(
            {
              error: trimmedError(err),
              extension,
              mailbox: message.mailbox,
              message: message.id
            },
            'mailbox listener failed'
          )
        } catch {
          /* logging never stops delivery */
        }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }
  return out
}
