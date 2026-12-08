import type { Knex } from 'knex'
import { appModeRefusalNow, mailboxAppRegistration } from './allowlist.js'
import {
  type AppRegistration,
  appGraphToken,
  exchangeMailboxCode,
  explainGraphFailure,
  type FetchLike,
  GRAPH_ORIGIN,
  GraphHttpError,
  graphGet,
  type MailboxAuthMode,
  MailboxError,
  refreshMailboxToken
} from './graph.js'
import {
  CONNECTIONS,
  connectionMode,
  type MailboxConnectionRow,
  saveMailboxSignIn
} from './store.js'

/**
 * The end of the one-time browser sign-in (the OIDC callback hands the code here): exchange it
 * (PKCE), prove the signed-in person can READ the mailbox's inbox (one GET), seal the refresh
 * token and store the connection. A sign-in that cannot read the mailbox is refused and nothing
 * is stored — the card says why (Mail.Read.Shared missing, no delegation on the mailbox…).
 */
export async function completeMailboxConnect(
  deps: {
    k: Knex
    fetch?: FetchLike
    registration: () => Promise<AppRegistration>
    seal: (plain: string) => string
  },
  args: {
    code: string
    verifier: string
    redirectUri: string
    mailbox: string
    userId: string | null
  }
): Promise<{ id: number; user: string }> {
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike)
  const reg = await deps.registration()
  const done = await exchangeMailboxCode(
    reg,
    { code: args.code, verifier: args.verifier, redirectUri: args.redirectUri },
    fetchImpl
  )
  try {
    await graphGet(
      `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(args.mailbox)}/mailFolders/inbox?$select=id`,
      done.accessToken,
      fetchImpl,
      { timeoutMs: 15_000 }
    )
  } catch (err) {
    throw new MailboxError(
      explainGraphFailure(err, 'connected', args.mailbox, done.user),
      502,
      'MAILBOX_NOT_READABLE'
    )
  }
  let sealed: string
  try {
    sealed = deps.seal(done.refreshToken)
  } catch {
    throw new MailboxError(
      'The sign-in cannot be stored: set ENCRYPTION_KEY on this server first',
      503,
      'MAILBOX_NO_ENCRYPTION_KEY'
    )
  }
  const id = await saveMailboxSignIn(deps.k, {
    mailbox: args.mailbox,
    connectedUser: done.user,
    sealedRefreshToken: sealed,
    createdBy: args.userId
  })
  return { id, user: done.user }
}

export type TokenDeps = {
  k: Knex
  fetch?: FetchLike
  registration: () => Promise<AppRegistration>
  seal: (plain: string) => string
  open: (sealed: string) => string
}

/**
 * A Graph access token for one connection, by its auth mode. 'app': the app registration's own
 * client-credentials token (nothing stored). 'connected': the stored sign-in's refresh token —
 * Microsoft rotates it, and the new one is sealed and stored before this returns.
 */
export async function tokenForConnection(
  deps: TokenDeps,
  row: Pick<MailboxConnectionRow, 'id' | 'auth_mode' | 'refresh_token' | 'mailbox_address'>
): Promise<string> {
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike)
  if (connectionMode(row) === 'app') {
    // Only the listed mailboxes may be read with the app's own permission (env, else this
    // instance's setting; checked on every read, so taking an address off the list stops it at
    // the next run on every process).
    const refusal = await appModeRefusalNow(deps.k, String(row.mailbox_address))
    if (refusal) throw new MailboxError(refusal, 403, 'MAILBOX_NOT_ALLOWED')
  }
  if (connectionMode(row) === 'app')
    return (await appGraphToken(await mailboxAppRegistration(deps.registration), fetchImpl))
      .accessToken
  if (!row.refresh_token)
    throw new MailboxError(
      'No stored sign-in — connect the mailbox (or switch it to the app permission)',
      409,
      'MAILBOX_RECONNECT_NEEDED'
    )
  let refresh: string
  try {
    refresh = deps.open(String(row.refresh_token))
  } catch {
    throw new MailboxError(
      'The stored sign-in cannot be opened (the encryption key changed?) — connect the mailbox again',
      409,
      'MAILBOX_RECONNECT_NEEDED'
    )
  }
  const minted = await refreshMailboxToken(await deps.registration(), refresh, fetchImpl)
  if (minted.refreshToken !== refresh)
    await deps
      .k(CONNECTIONS)
      .where({ id: row.id })
      .update({ refresh_token: deps.seal(minted.refreshToken), updated_at: new Date() })
  return minted.accessToken
}

export type AccessCheck = {
  ok: boolean
  mode: MailboxAuthMode
  mailbox: string
  /** One sentence: what works, or what to fix. */
  detail: string
  /** Graph's own answer when it refused (status + error code), else null. */
  graph_status: number | null
  graph_code: string | null
}

/**
 * "Check access": one read-only GET of the mailbox's inbox in the chosen mode. 'connected'
 * needs the connection's stored sign-in. Never throws for a refusal — it is the answer.
 */
export async function checkMailboxAccess(
  deps: TokenDeps,
  args: {
    mailbox: string
    mode: MailboxAuthMode
    row: Pick<MailboxConnectionRow, 'id' | 'refresh_token' | 'connected_user'> | null
  }
): Promise<AccessCheck> {
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike)
  const base = { mode: args.mode, mailbox: args.mailbox, graph_status: null, graph_code: null }
  try {
    const token = await tokenForConnection(deps, {
      id: args.row?.id ?? 0,
      auth_mode: args.mode,
      refresh_token: args.row?.refresh_token ?? null,
      mailbox_address: args.mailbox
    })
    await graphGet(
      `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(args.mailbox)}/mailFolders/inbox?$select=id`,
      token,
      fetchImpl,
      { timeoutMs: 15_000 }
    )
    return {
      ...base,
      ok: true,
      detail:
        args.mode === 'app'
          ? `The app's own permission reads ${args.mailbox}.`
          : `${args.row?.connected_user || 'The connected sign-in'} reads ${args.mailbox}.`
    }
  } catch (err) {
    return {
      ...base,
      ok: false,
      detail: explainGraphFailure(err, args.mode, args.mailbox, args.row?.connected_user),
      graph_status: err instanceof GraphHttpError ? err.status : null,
      graph_code: err instanceof GraphHttpError ? err.graphCode : null
    }
  }
}
