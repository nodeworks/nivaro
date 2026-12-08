import type { MailboxListenerResult, MailboxMessage } from '@nivaro/extension-kit'

/**
 * Who hears a new connected-mailbox message (`ctx.mailboxes.onMessage`).
 *
 * Process-wide by design (like every extension registry): the reader calls `deliverMailboxMessage`
 * inside the app's own job context, so a listener's reads land in the right app. Each listener is
 * isolated: a throw, a rejected promise or a hang past the time limit is logged and the next
 * listener (and the next message) still runs.
 */

export type { MailboxMessage } from '@nivaro/extension-kit'

type Listener = (message: MailboxMessage) => MailboxListenerResult | Promise<MailboxListenerResult>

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

/**
 * The listener keys a message could be handed to right now: every registered listener of an
 * enabled extension. A message owed only to keys outside this set (its extension was disabled or
 * is no longer loaded) is not read again from Graph; it spends its attempts and is given up at the
 * retry cap (code re-review N1), so it never holds a retry slot another message needs.
 */
export async function availableMailboxListenerKeys(): Promise<Set<string>> {
  const out = new Set<string>()
  for (const [extension, list] of [...listeners]) {
    let enabled = true
    try {
      enabled = await isEnabled(extension)
    } catch {
      enabled = true
    }
    if (!enabled) continue
    for (let i = 0; i < list.length; i++) out.add(listenerKey(extension, i))
  }
  return out
}

export const LISTENER_TIMEOUT_MS = 120_000

/** An error as one short line (≤ 200 characters), never the error object or its fields. */
export function trimmedError(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** One listener's answer for one message: took it and succeeded, not its message, or failed
 *  (threw / hung) — a failed one is handed this message again on a later run. */
export type ListenerResult = 'done' | 'skipped' | 'failed'

export type DeliveryOutcome = {
  /** Listeners that TOOK the message this time (done or failed; a skip is not taking it). */
  listeners: number
  failed: number
  /** Per listener key (`<extension>#<n>`), what it answered this time. */
  results: Record<string, ListenerResult>
}

/** A listener's stable key: its extension and its place among that extension's listeners. */
export function listenerKey(extension: string, index: number): string {
  return `${extension}#${index}`
}

/** The extension a listener key belongs to. */
export function listenerExtension(key: string): string {
  const i = key.lastIndexOf('#')
  return i > 0 ? key.slice(0, i) : key
}

/**
 * Hand one message to the listeners of every enabled extension, one after another. Never throws.
 * `skip` = listener keys that already finished with this message on an earlier attempt (done or
 * skipped): they are not called again, so a retry reaches only the ones that failed or never
 * answered. A disabled extension's listeners are left out (no answer recorded for them).
 */
export async function deliverMailboxMessage(
  message: MailboxMessage,
  opts: {
    timeoutMs?: number
    log?: (obj: unknown, msg: string) => void
    skip?: ReadonlySet<string>
  } = {}
): Promise<DeliveryOutcome> {
  const timeoutMs = opts.timeoutMs ?? LISTENER_TIMEOUT_MS
  const log = opts.log ?? ((obj, msg) => console.error(obj, msg))
  const out: DeliveryOutcome = { listeners: 0, failed: 0, results: {} }
  for (const [extension, list] of [...listeners]) {
    let enabled = true
    try {
      enabled = await isEnabled(extension)
    } catch {
      enabled = true
    }
    if (!enabled) continue
    for (const [index, fn] of list.entries()) {
      const key = listenerKey(extension, index)
      if (opts.skip?.has(key)) continue
      let timer: NodeJS.Timeout | undefined
      try {
        const answer = await Promise.race([
          Promise.resolve().then(() => fn(message)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`listener took longer than ${timeoutMs} ms`)),
              timeoutMs
            )
            timer.unref?.()
          })
        ])
        if (answer === 'skipped') out.results[key] = 'skipped'
        else {
          out.results[key] = 'done'
          out.listeners++
        }
      } catch (err) {
        out.listeners++
        out.failed++
        out.results[key] = 'failed'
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
