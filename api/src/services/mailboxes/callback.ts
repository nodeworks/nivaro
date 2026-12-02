import type { FastifyReply, FastifyRequest } from 'fastify'

/**
 * The /api/auth/callback branch for a connected-mailbox sign-in (routes/auth.ts calls it first).
 * Taken ONLY when the callback's state is the pending mailbox connect's own state — any other
 * callback (a normal sign-in, a directory connect) falls through untouched (returns null). The
 * admin who started it must be the one signed in now and still an active administrator. Nobody is
 * signed in or out of Nivaro by this branch.
 */

export type MailboxCallbackDeps = {
  isActiveAdmin: (userId: string) => Promise<boolean>
  complete: (args: {
    code: string
    verifier: string
    redirectUri: string
    mailbox: string
    userId: string
  }) => Promise<{ id: number; user: string }>
  logActivity: (entry: {
    action: string
    user: string | null
    collection: string
    item: string
    comment: string
  }) => Promise<unknown>
  warn?: (msg: string) => void
}

export async function mailboxCallback(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: MailboxCallbackDeps
): Promise<FastifyReply | null> {
  const mbx = req.session?.mailboxConnect
  const q = (req.query ?? {}) as Record<string, string | undefined>
  if (!mbx || !q.state || q.state !== mbx.state) return null
  req.session.mailboxConnect = undefined
  const back = (outcome: 'connected' | 'error', extra: Record<string, string>) =>
    reply.redirect(
      `${mbx.returnTo}?${new URLSearchParams({ section: 'microsoft', mailbox: outcome, ...extra })}`
    )
  if (!q.code)
    return back('error', {
      reason: (q.error_description ?? q.error ?? 'Microsoft sent no code').slice(0, 300)
    })
  if (!mbx.userId || req.session.userId !== mbx.userId)
    return back('error', { reason: 'Signed in as someone else meanwhile' })
  if (!(await deps.isActiveAdmin(mbx.userId).catch(() => false)))
    return back('error', { reason: 'Only an active administrator can connect a mailbox' })
  try {
    const done = await deps.complete({
      code: q.code,
      verifier: mbx.verifier,
      redirectUri: mbx.redirectUri,
      mailbox: mbx.mailbox,
      userId: mbx.userId
    })
    await deps.logActivity({
      action: 'mailbox-connect',
      user: mbx.userId,
      collection: 'nivaro_mailbox_connections',
      item: String(done.id),
      comment: `Connected ${mbx.mailbox} as ${done.user}`
    })
    return back('connected', { address: mbx.mailbox, user: done.user })
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    deps.warn?.(`Mailbox connect failed: ${why.slice(0, 200)}`)
    return back('error', { reason: why.slice(0, 300) })
  }
}
