import { describe, expect, it, vi } from 'vitest'

// Re-review N6: readiness `mailbox-read` can ask Microsoft Graph (app mode), so it declares
// cost 'heavy' and its stored answer is reused instead of calling Graph on every refresh.

const seen = vi.hoisted(() => ({ checks: [] as Array<Record<string, unknown>> }))
vi.mock('../../../db/index.js', () => ({ db: () => null, resolveDb: () => null }))
vi.mock('../../../services/readiness.js', () => ({
  registerReadinessCheck: (c: Record<string, unknown>) => seen.checks.push(c)
}))

const { registerMailboxReadiness } = await import('../../../services/mailboxes/run.js')

describe('mailbox-read readiness', () => {
  it('declares cost heavy', () => {
    registerMailboxReadiness()
    const check = seen.checks.find((c) => c.id === 'mailbox-read')
    expect(check?.cost).toBe('heavy')
  })
})
