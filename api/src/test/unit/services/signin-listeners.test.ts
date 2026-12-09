import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../db/pool-context.js', () => ({ runInBackgroundPool: (fn: () => unknown) => fn() }))

import {
  _resetSignInListeners,
  _setSignInListenersEnabledCheck,
  registerSignInListener,
  signedIn,
  signInListenerCount,
  unregisterSignInListeners
} from '../../../services/signin-listeners.js'

// ctx.auth.onSignIn (EFP #1397): extensions hear single sign-on sign-ins with the identity
// provider's email. The route side is in routes/auth-signin-listeners.test.ts.

const event = { userId: 'u-1', email: 'Pat@example.com', provider: 'primary' as const }

afterEach(() => {
  _resetSignInListeners()
  _setSignInListenersEnabledCheck(async () => true)
})

describe('sign-in listeners', () => {
  it('every listener of an enabled extension hears it; a non-function is refused', async () => {
    const a = vi.fn()
    expect(registerSignInListener('ext-a', a)).toBe(true)
    expect(registerSignInListener('ext-a', 'nope' as never)).toBe(false)
    expect(signInListenerCount('ext-a')).toBe(1)
    await signedIn(event)
    expect(a).toHaveBeenCalledWith(event)
  })

  it('a throwing listener never stops the others or the caller', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = vi.fn()
    registerSignInListener('ext-a', () => {
      throw new Error('boom')
    })
    registerSignInListener('ext-a', after)
    await expect(signedIn(event)).resolves.toBeUndefined()
    expect(after).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('a disabled extension hears nothing; an unloaded one is forgotten', async () => {
    _setSignInListenersEnabledCheck(async (ext) => ext !== 'off')
    const off = vi.fn()
    const gone = vi.fn()
    registerSignInListener('off', off)
    registerSignInListener('gone', gone)
    unregisterSignInListeners('gone')
    expect(signInListenerCount('gone')).toBe(0)
    await signedIn(event)
    expect(off).not.toHaveBeenCalled()
    expect(gone).not.toHaveBeenCalled()
  })

  it('a listener cannot change the event others see', async () => {
    const seen: Array<string | null> = []
    registerSignInListener('ext-a', (e) => {
      try {
        ;(e as { email: string | null }).email = 'changed'
      } catch {
        /* frozen */
      }
    })
    registerSignInListener('ext-b', (e) => {
      seen.push(e.email)
    })
    await signedIn(event)
    expect(seen).toEqual(['Pat@example.com'])
  })

  it('a hung listener is cut off and the next one still runs', async () => {
    vi.useFakeTimers()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = vi.fn()
    registerSignInListener('ext-a', () => new Promise<void>(() => {}))
    registerSignInListener('ext-a', after)
    const done = signedIn(event)
    await vi.advanceTimersByTimeAsync(31_000)
    await done
    expect(after).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalled()
    err.mockRestore()
    vi.useRealTimers()
  })
})
