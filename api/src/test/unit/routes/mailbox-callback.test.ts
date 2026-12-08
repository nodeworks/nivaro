import { describe, expect, it, vi } from 'vitest'
import { mailboxCallback } from '../../../services/mailboxes/callback.js'

// The /api/auth/callback branch for a connected-mailbox sign-in: taken only when the callback's
// state is the mailbox connect's own; the admin who started it must still be an active admin.

type Session = Record<string, unknown>

function call(query: Record<string, string>, session: Session, isAdmin = true) {
  const redirects: string[] = []
  const reply = {
    redirect: (url: string) => {
      redirects.push(url)
      return reply
    }
  }
  const complete = vi.fn(async () => ({ id: 7, user: 'rob@example.com' }))
  const log = vi.fn(async () => 1)
  const run = mailboxCallback({ query, session } as never, reply as never, {
    isActiveAdmin: vi.fn(async () => isAdmin),
    complete,
    logActivity: log
  })
  return { run, redirects, complete, log }
}

const pending = () => ({
  userId: 'u1',
  mailboxConnect: {
    state: 'S1',
    verifier: 'V',
    redirectUri: 'https://admin.example/api/auth/callback',
    returnTo: 'https://admin.example/settings',
    mailbox: 'shared@example.com',
    userId: 'u1'
  }
})

describe('mailbox callback branch', () => {
  it('falls through (returns null) when the state is not the mailbox connect’s, leaving it pending', async () => {
    const s = pending()
    const c = call({ state: 'OTHER', code: 'c' }, s)
    expect(await c.run).toBeNull()
    expect(s.mailboxConnect).toBeDefined()
    expect(c.complete).not.toHaveBeenCalled()
  })

  it('falls through when nothing is pending', async () => {
    expect(await call({ state: 'S1', code: 'c' }, {}).run).toBeNull()
  })

  it('refuses when the starter is no longer an active admin', async () => {
    const s = pending()
    const c = call({ state: 'S1', code: 'c' }, s, false)
    expect(await c.run).not.toBeNull()
    expect(c.complete).not.toHaveBeenCalled()
    expect(c.redirects[0]).toContain('mailbox=error')
    expect(s.mailboxConnect).toBeUndefined()
  })

  it('refuses when someone else is signed in now', async () => {
    const s = { ...pending(), userId: 'u2' }
    const c = call({ state: 'S1', code: 'c' }, s)
    await c.run
    expect(c.complete).not.toHaveBeenCalled()
    expect(c.redirects[0]).toContain('mailbox=error')
  })

  it('completes with the PKCE verifier and lands back on Settings', async () => {
    const s = pending()
    const c = call({ state: 'S1', code: 'code-1' }, s)
    await c.run
    expect(c.complete).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'code-1', verifier: 'V', mailbox: 'shared@example.com' })
    )
    expect(c.redirects[0]).toMatch(
      /^https:\/\/admin\.example\/settings\?section=microsoft&mailbox=connected/
    )
    expect(c.log).toHaveBeenCalled()
  })
})
