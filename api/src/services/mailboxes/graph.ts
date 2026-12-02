import { createHash, randomBytes } from 'node:crypto'

/**
 * Microsoft sign-in + Graph reads for connected mailboxes. READ-ONLY by construction: the only
 * call this module makes to Graph is `graphGet` (a GET to https://graph.microsoft.com); the only
 * POST anywhere is to the Microsoft token endpoint. Nothing here marks, moves or deletes mail.
 *
 * Every function takes the fetch to use, so tests drive a fake Graph and the reader never has
 * module state.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export const GRAPH_ORIGIN = 'https://graph.microsoft.com'
const LOGIN_ORIGIN = 'https://login.microsoftonline.com'
export const MAILBOX_SCOPE = `offline_access ${GRAPH_ORIGIN}/Mail.Read.Shared`
/** openid profile email: the id token names who signed in (connected_user). */
const CONNECT_SCOPE = `openid profile email ${MAILBOX_SCOPE}`

export class MailboxError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message)
    this.name = 'MailboxError'
  }
}

export type AppRegistration = { tenant: string | null; clientId: string; secret: string }

/** PKCE: a random verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** A plain mailbox address (what goes into the Graph path), lower-cased; null when not one. */
export function cleanMailboxAddress(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s.length < 3 || s.length > 320) return null
  return /^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null
}

/** The authorize URL for the one-time browser sign-in (PKCE, `prompt=select_account`). */
export function mailboxConnectUrl(
  reg: AppRegistration,
  args: { state: string; challenge: string; redirectUri: string; loginHint?: string | null }
): string {
  if (!reg.tenant || !reg.clientId)
    throw new MailboxError(
      'No Microsoft app registration is configured (tenant and client id)',
      503,
      'MAILBOX_NOT_CONFIGURED'
    )
  const q = new URLSearchParams({
    client_id: reg.clientId,
    response_type: 'code',
    redirect_uri: args.redirectUri,
    response_mode: 'query',
    scope: CONNECT_SCOPE,
    state: args.state,
    code_challenge: args.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  })
  if (args.loginHint) q.set('login_hint', args.loginHint)
  return `${LOGIN_ORIGIN}/${encodeURIComponent(reg.tenant)}/oauth2/v2.0/authorize?${q.toString()}`
}

function jwtClaims(token: string | undefined): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1] ?? '', 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

type TokenAnswer = {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

async function tokenCall(
  reg: AppRegistration,
  body: Record<string, string>,
  fetchImpl: FetchLike,
  who = 'the mailbox sign-in'
): Promise<TokenAnswer> {
  if (!reg.tenant || !reg.clientId || !reg.secret)
    throw new MailboxError(
      'No Microsoft app registration is configured (tenant, client id and secret)',
      503,
      'MAILBOX_NOT_CONFIGURED'
    )
  let res: Response
  try {
    res = await fetchImpl(`${LOGIN_ORIGIN}/${encodeURIComponent(reg.tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: reg.clientId, client_secret: reg.secret, ...body }),
      // Never follow a redirect: the body carries the client secret / refresh token.
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    })
  } catch (err) {
    throw new MailboxError(
      `Could not reach the Microsoft sign-in service (${String(err).slice(0, 120)})`,
      502,
      'MAILBOX_TOKEN_UNREACHABLE'
    )
  }
  const json = (await res.json().catch(() => ({}))) as TokenAnswer
  if (!res.ok || !json.access_token) {
    const reconnect =
      json.error === 'invalid_grant' || json.error === 'interaction_required'
        ? ' — the stored sign-in expired or was revoked: connect the mailbox again in Settings → Microsoft'
        : ''
    throw new MailboxError(
      `Microsoft refused ${who}: ${json.error ?? res.status}${
        json.error_description ? ` — ${json.error_description.split('\n')[0].slice(0, 300)}` : ''
      }${reconnect}`,
      502,
      reconnect ? 'MAILBOX_RECONNECT_NEEDED' : 'MAILBOX_TOKEN_FAILED'
    )
  }
  return json
}

/** Exchange the authorization code (PKCE verifier) for tokens; names who signed in. */
export async function exchangeMailboxCode(
  reg: AppRegistration,
  args: { code: string; verifier: string; redirectUri: string },
  fetchImpl: FetchLike
): Promise<{ accessToken: string; refreshToken: string; user: string }> {
  const json = await tokenCall(
    reg,
    {
      grant_type: 'authorization_code',
      code: args.code,
      code_verifier: args.verifier,
      redirect_uri: args.redirectUri,
      scope: CONNECT_SCOPE
    },
    fetchImpl
  )
  if (!json.refresh_token)
    throw new MailboxError(
      'Microsoft issued no refresh token (offline_access missing on the app registration?)',
      502,
      'MAILBOX_NO_REFRESH_TOKEN'
    )
  const claims = jwtClaims(json.id_token ?? json.access_token)
  const user = String(
    claims.preferred_username ?? claims.upn ?? claims.email ?? claims.unique_name ?? ''
  )
  return { accessToken: String(json.access_token), refreshToken: json.refresh_token, user }
}

/**
 * A Graph access token from the stored refresh token. Microsoft rotates refresh tokens: the new
 * one (or the old one when none came back) is returned for the caller to store.
 */
export async function refreshMailboxToken(
  reg: AppRegistration,
  refreshToken: string,
  fetchImpl: FetchLike
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const json = await tokenCall(
    reg,
    { grant_type: 'refresh_token', refresh_token: refreshToken, scope: MAILBOX_SCOPE },
    fetchImpl
  )
  return {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token || refreshToken,
    expiresAt: Date.now() + Math.max(60, (json.expires_in ?? 3600) - 60) * 1000
  }
}

/**
 * Application mode: the app registration's own token (client credentials, `.default`) — the same
 * registration graph-directory.ts uses for its app token. Reading a mailbox this way needs the
 * APPLICATION permission Mail.Read with admin consent (an Exchange application access policy may
 * narrow it to some mailboxes). No sign-in, nothing stored.
 */
export async function appGraphToken(
  reg: AppRegistration,
  fetchImpl: FetchLike
): Promise<{ accessToken: string; expiresAt: number }> {
  const json = await tokenCall(
    reg,
    { grant_type: 'client_credentials', scope: `${GRAPH_ORIGIN}/.default` },
    fetchImpl,
    'the app token'
  )
  return {
    accessToken: String(json.access_token),
    expiresAt: Date.now() + Math.max(60, (json.expires_in ?? 3600) - 60) * 1000
  }
}

export type MailboxAuthMode = 'connected' | 'app'

export function cleanAuthMode(v: unknown): MailboxAuthMode | null {
  return v === 'connected' || v === 'app' ? v : null
}

/** What a failed read means, in words an admin can act on (the Graph error stays in brackets). */
export function explainGraphFailure(
  err: unknown,
  mode: MailboxAuthMode,
  mailbox: string,
  who?: string | null
): string {
  if (err instanceof GraphHttpError) {
    if (err.status === 403 || err.status === 401) {
      return mode === 'app'
        ? `The app has no Mail.Read application permission for ${mailbox} (grant Mail.Read as an APPLICATION permission with admin consent, and check no Exchange application access policy leaves this mailbox out) [${err.message}]`
        : `${who || 'The account that signed in'} cannot read ${mailbox}: it needs full access to that mailbox and the app needs the delegated Mail.Read.Shared permission [${err.message}]`
    }
    if (err.status === 404)
      return `Microsoft Graph does not know the mailbox ${mailbox} (check the address) [${err.message}]`
    return err.message
  }
  return err instanceof Error ? err.message : String(err)
}

/** True for a link Graph itself handed back (next/delta links): our origin, https, v1.0 path. */
export function isGraphLink(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.origin === GRAPH_ORIGIN && u.pathname.startsWith('/v1.0/')
  } catch {
    return false
  }
}

export class GraphHttpError extends Error {
  constructor(
    readonly status: number,
    readonly graphCode: string | null,
    message: string,
    /** Graph's Retry-After (429/503), in ms; null when it sent none. */
    readonly retryAfterMs: number | null = null
  ) {
    super(message)
    this.name = 'GraphHttpError'
  }
}

/** Retry-After as ms: delta-seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null
  const secs = Number(header.trim())
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000
  const at = Date.parse(header)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

/**
 * Microsoft (not the message) is the trouble: throttling (429), a server error (5xx) or no answer
 * at all (network, timeout). Such a failure never spends a message's attempt.
 */
export function isGraphDown(err: unknown): boolean {
  if (err instanceof GraphHttpError) return err.status === 429 || err.status >= 500
  return !(err instanceof MailboxError)
}

/**
 * The ONE Graph call: a GET to graph.microsoft.com with the bearer token. Anything else (another
 * host, a link Graph did not hand us) is refused before a byte leaves, so the token is never sent
 * elsewhere and no write can be made through here.
 */
export async function graphGet(
  url: string,
  token: string,
  fetchImpl: FetchLike,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {}
): Promise<Response> {
  if (!isGraphLink(url))
    throw new MailboxError('Refused a Graph link outside graph.microsoft.com', 502, 'GRAPH_LINK')
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(opts.headers ?? {}) },
    // Never follow a redirect: the bearer token must not leave graph.microsoft.com.
    redirect: 'error',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000)
  })
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string }
    }
    const code = json.error?.code ?? null
    throw new GraphHttpError(
      res.status,
      code,
      `Microsoft Graph answered ${res.status}${code ? ` ${code}` : ''}${
        json.error?.message ? ` — ${String(json.error.message).slice(0, 300)}` : ''
      }`,
      retryAfterMs(res.headers.get('retry-after'))
    )
  }
  return res
}

/** Read a response body as bytes, refusing past `cap` (Content-Length first, then while reading). */
export async function readCapped(res: Response, cap: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (!res.body) return Buffer.from(await res.arrayBuffer())
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}
