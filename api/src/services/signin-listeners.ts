import type { SignInEvent } from '@nivaro/extension-kit'
import { runInBackgroundPool } from '../db/pool-context.js'

/**
 * What extensions hear when a person signs in through single sign-on (`ctx.auth.onSignIn`).
 *
 * Fired by routes/auth.ts once a sign-in has fully succeeded (session made, `login` activity
 * written): the primary OpenID provider, an additional OpenID provider, a Hub sign-in and SAML.
 * A sign-in that waited for its TOTP code fires when the code is accepted. Password and emailed-
 * code sign-ins are not announced (no identity provider token, so no `email` claim).
 *
 * Fire-and-forget: `signedIn` returns at once, the listeners run off the request on the
 * background pool, one at a time, each cut off after LISTENER_TIMEOUT_MS. A throw or a hang is
 * logged and swallowed — a listener can never delay or fail a sign-in.
 *
 * Process-wide by design (like every extension registry): the event itself runs inside the
 * request's async context, so a listener's reads and writes land in the right tenant.
 */

export type { SignInEvent } from '@nivaro/extension-kit'

type Listener = (event: SignInEvent) => void | Promise<void>

/** A listener still running after this is left behind (it keeps running, nobody waits). */
const LISTENER_TIMEOUT_MS = 30_000

const listeners = new Map<string, Listener[]>()

/** Test seam: replaced in tests so the loader (and its imports) never loads. */
let isEnabled: (extension: string) => Promise<boolean> = async (extension) => {
  const { extensionRegistry } = await import('../extensions/loader.js')
  return extensionRegistry.get(extension)?.enabled !== false
}
export function _setSignInListenersEnabledCheck(fn: typeof isEnabled): void {
  isEnabled = fn
}
export function _resetSignInListeners(): void {
  listeners.clear()
}

/** Returns false (and registers nothing) for a handler that is not a function. */
export function registerSignInListener(extension: string, fn: Listener): boolean {
  if (typeof fn !== 'function') return false
  const list = listeners.get(extension) ?? []
  list.push(fn)
  listeners.set(extension, list)
  return true
}

export function unregisterSignInListeners(extension: string): void {
  listeners.delete(extension)
}

export function signInListenerCount(extension: string): number {
  return listeners.get(extension)?.length ?? 0
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`sign-in listener still running after ${ms} ms`)), ms)
    timer.unref?.()
  })
  return Promise.race([p, late]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Tell every listener a person signed in. Never throws and never waits for the listeners:
 * returns a promise that resolves (for tests) once every listener has finished or timed out.
 */
export function signedIn(event: SignInEvent): Promise<void> {
  if (listeners.size === 0) return Promise.resolve()
  const frozen = Object.freeze({ ...event })
  const run = async () => {
    for (const [extension, list] of [...listeners]) {
      let enabled = true
      try {
        enabled = await isEnabled(extension)
      } catch {
        enabled = true
      }
      if (!enabled) continue
      for (const fn of list) {
        try {
          await withTimeout(
            Promise.resolve().then(() => fn(frozen)),
            LISTENER_TIMEOUT_MS
          )
        } catch (err) {
          console.error(
            { err, extension, userId: event.userId, provider: event.provider },
            'sign-in listener failed'
          )
        }
      }
    }
  }
  try {
    return runInBackgroundPool(() => run()).catch(() => {})
  } catch {
    return Promise.resolve()
  }
}
