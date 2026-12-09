import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { verify as verifyTotp } from 'otplib'
import {
  buildHubLoginUrl,
  clearHubAttempt,
  HubAccountLinkError,
  type HubProfile,
  HubSigninError,
  handleHubCallback,
  hubLogoutUrl,
  linkHubProfile,
  newHubNonce
} from '../auth/hub-signin.js'
import {
  claimTotpCode,
  clearLoginFailures,
  type LoginKind,
  loginBlockedFor,
  loginBlockedStrict,
  noteLoginFailure,
  SIGN_IN_UNAVAILABLE,
  tooManyAttemptsBody
} from '../auth/login-limits.js'
import {
  buildDynamicLoginUrl,
  buildLoginUrl,
  type DynamicOidcProvider,
  generateCodeVerifier,
  generateState,
  handleCallback,
  handleDynamicCallback
} from '../auth/oidc.js'
import {
  hashPassword,
  passwordFingerprint,
  timingDummyHash,
  verifyPassword
} from '../auth/password-hash.js'
import { primaryOidcEnabled } from '../auth/primary-oidc.js'
import { isHubSmokeAccount, signInAllowedByRole } from '../auth/role-sign-in.js'
import {
  consumeAssertionId,
  extractSamlIdentity,
  getSaml,
  samlEnabled,
  setSamlRedis
} from '../auth/saml.js'
import {
  regenerateForSignIn,
  revokeUserSessions,
  SESSION_COOKIE,
  stampSessionApp
} from '../auth/session.js'
import { config } from '../config.js'
import { configEpochState } from '../db/config-epoch.js'
import { whereEqualsCi } from '../db/dialect/h2.js'
import { db } from '../db/index.js'
import { tenantOrigin } from '../db/tenant-context.js'
import { hasColumn } from '../lib/column-probe.js'
import {
  authenticate,
  credentialMintRefusal,
  requireAdmin,
  requireAuth
} from '../middleware/authenticate.js'
import { INTERNAL_DISPATCH_HEADER, internalDispatchTokens } from '../plugins/api-logger.js'
import { accessPendingFor } from '../services/access-pending.js'
import { logActivity } from '../services/activity.js'
import { idpUnreachable } from '../services/chaos/outbound-points.js'
import { hubPublicOrigin, isNivaroCloud, tenantSource } from '../services/deployment-mode.js'
import { cardLogoVersion, parseCardLogo } from '../services/help-video-card-logo.js'
import { hubModeEnabled } from '../services/hub/mode.js'
import { captureEvidence } from '../services/hub/oidc/evidence.js'
import { hubSigninConfig } from '../services/hub-signin/config.js'
import { pushSignInEvent } from '../services/hub-signin/link-client.js'
import { hubProbeReason, hubSigninUp, noteHubSigninFailed } from '../services/hub-signin/probe.js'
import {
  endAdminMasquerades,
  forgetMasqueradeToken,
  MASQ_TTL_S,
  noteMasqueradeToken
} from '../services/masquerade-tokens.js'
import {
  PARTNER_DUMMY_USER_ID,
  partnerAccountInfo,
  partnerAccountState,
  partnerSecondFactor,
  partnerSetupOpen
} from '../services/partner-accounts.js'
import { partnerHostOf } from '../services/partner-hosts.js'
import { bumpUserAccessVersion } from '../services/permission-cache.js'
import { recordLogin } from '../services/security.js'
import { noteSessionsChanged } from '../services/sessions-live.js'
import {
  classifyCallbackFailure,
  classifyMissingState,
  hasSessionCookie
} from '../services/sign-in-reasons.js'
import {
  matchAttemptedIdentity,
  noteSignInApp,
  noteSignInFailure
} from '../services/sign-in-troubleshooter.js'
import { type SignInEvent, signedIn } from '../services/signin-listeners.js'
import {
  bindFromRequest,
  encodeBoundToken,
  endMasqueradeSockets
} from '../services/socket-access.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import {
  AccountLinkRefusedError,
  canSignIn,
  findOrCreateFromOIDC,
  namespacedSub,
  updateLastPage,
  withoutCredentials
} from '../services/users.js'
import type { User } from '../types.js'

// Validate returnTo against all configured allowed origins (admin + any APP_URLS, and on a Hub
// its one public address, ruling X-5: its OpenID authorize page sends people through this login
// and back there). Relative paths are resolved against ADMIN_URL so a bare "/" is always safe.
//
// On a Hub shared deployment (one process, many apps) ADMIN_URL / PUBLIC_URL are the
// deployment's own, never an app's: inside an app the only return address is the app's own
// origin (the host the request came on), so its sign-in (direct or through the Hub, 0.3.215)
// calls back on the app itself. Nivaro Cloud and dedicated apps are unchanged.
export function resolveReturnTo(rawReturnTo: string | undefined): string {
  const appOrigin = tenantSource() === 'hub' ? tenantOrigin() : null
  if (appOrigin) {
    if (!rawReturnTo) return `${appOrigin}/`
    try {
      const parsed = new URL(rawReturnTo, appOrigin)
      return parsed.origin === appOrigin ? parsed.href : `${appOrigin}/`
    } catch {
      return `${appOrigin}/`
    }
  }
  const allowedOrigins = new Set([
    new URL(config.ADMIN_URL).origin,
    new URL(config.PUBLIC_URL).origin,
    ...config.APP_URLS.split(',')
      .map((u) => u.trim())
      .filter(Boolean)
      .map((u) => new URL(u).origin)
  ])
  const hubOrigin = hubModeEnabled() ? hubPublicOrigin() : null
  if (hubOrigin) allowedOrigins.add(hubOrigin)
  if (!rawReturnTo) return `${config.ADMIN_URL}/`
  try {
    const parsed = new URL(rawReturnTo, config.ADMIN_URL)
    return allowedOrigins.has(parsed.origin) ? parsed.href : `${config.ADMIN_URL}/`
  } catch {
    return `${config.ADMIN_URL}/`
  }
}

/**
 * Where to send a login that failed or was interrupted.
 *
 * A failed login used to land on the admin's /login regardless of which app
 * started it, so a headless-app user who mistyped or was rejected by the IdP ended up
 * on a different product with a message about contacting IT. The session's
 * returnTo has already been through resolveReturnTo, so its origin is one of
 * the configured allowed origins and is safe to reuse — that keeps people on
 * the app they started from.
 */
function loginUrlFor(returnTo: string | undefined, query: string): string {
  try {
    return `${new URL(returnTo ?? config.ADMIN_URL).origin}/login${query}`
  } catch {
    return `${new URL(config.ADMIN_URL).origin}/login${query}`
  }
}

/** A suspended or redacted account authenticated with the IdP: no session,
 *  an audit row that says so, and a login page that can explain it. */
async function refuseSuspended(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
  method: string,
  why: 'suspended' | 'sign_in_disabled' = 'suspended'
) {
  const returnTo = req.session.returnTo
  req.session.userId = undefined
  req.session.pendingTotpUserId = undefined
  req.session.returnTo = undefined
  await logActivity({
    action: 'login-refused',
    user: userId,
    comment:
      why === 'sign_in_disabled'
        ? `Sign-in is turned off for this account's role (${method})`
        : `Account is not active (${method})`,
    req
  })
  return reply.redirect(loginUrlFor(returnTo, `?error=${why}`))
}

/** The wrong-password answer — also every partner-host refusal at sign-in (never says why). */
const WRONG_PASSWORD = { error: 'Invalid email or password' }

/** The refusal a non-redirect sign-in route answers for a role with sign-in off. */
const SIGN_IN_DISABLED = {
  error: 'Sign-in is turned off for your role. Ask an administrator if you need access.',
  code: 'SIGN_IN_DISABLED'
}

/** TOTP failures one pending sign-in may make before it has to start over (H9). */
export const TOTP_MAX_FAILURES = 5

declare module '@fastify/session' {
  interface FastifySessionObject {
    /** Set after a successful IdP login when the user still needs to pass TOTP. */
    pendingTotpUserId?: string
    /** Wrong TOTP codes against the pending sign-in; at TOTP_MAX_FAILURES it is cleared. */
    totpFailures?: number
    /** Multi-IdP (#538): nivaro_sso_providers row id the login started against.
     *  Absent = the primary env-configured issuer. */
    oidcProviderId?: number
    /** The identity provider's email of a single sign-on waiting for its TOTP code: announced to
     *  `ctx.auth.onSignIn` listeners once the code is accepted (services/signin-listeners.ts). */
    pendingSignInClaim?: { userId: string; email: string | null; provider: SignInEvent['provider'] }
  }
}

/** Load an active additional provider by numeric id or key slug. */
async function loadSsoProvider(idOrKey: string | number): Promise<DynamicOidcProvider | null> {
  try {
    const q = db('nivaro_sso_providers').where({ is_active: true })
    if (/^\d+$/.test(String(idOrKey))) q.where({ id: Number(idOrKey) })
    else q.where({ key: String(idOrKey) })
    const row = (await q.first()) as
      | {
          id: number
          issuer: string
          client_id: string
          client_secret: string | null
          scopes: string | null
        }
      | undefined
    if (!row?.issuer || !row.client_id) return null
    return {
      id: row.id,
      issuer: row.issuer,
      client_id: row.client_id,
      client_secret: row.client_secret,
      scopes: row.scopes
    }
  } catch {
    // Pre-migration database — the primary flow must keep working.
    return null
  }
}

type UserWithTotp = User & { totp_enabled?: boolean; totp_secret?: string | null }

/** Only the SAML POST binding arrives form-encoded; every other auth route takes JSON. */
export function formBodyAllowed(url: string | undefined): boolean {
  return /\/saml\/callback\/?$/.test(String(url ?? '').split('?')[0])
}

/** How long a parked second factor (TOTP / emailed code) stays open after the password step. */
export const PENDING_SECOND_FACTOR_MAX_MS = 15 * 60_000

/**
 * Whether a parked second-factor sign-in has lapsed: older than PENDING_SECOND_FACTOR_MAX_MS, or
 * the account's password changed since the password step (pendingPwFp, e.g. a reset). A session
 * parked before these stamps existed has no `pendingAt`: lapsed only when `requireStamp`
 * (partner hosts, where every pending sign-in is new).
 */
export function pendingSecondFactorStale(
  session: { pendingAt?: unknown; pendingPwFp?: unknown },
  passwordHash: unknown,
  opts: { requireStamp?: boolean; now?: number } = {}
): boolean {
  const at = session.pendingAt
  if (typeof at !== 'number') return !!opts.requireStamp
  if ((opts.now ?? Date.now()) - at > PENDING_SECOND_FACTOR_MAX_MS) return true
  return (
    typeof session.pendingPwFp === 'string' &&
    session.pendingPwFp !== passwordFingerprint(passwordHash)
  )
}

/** Sign a person in on a NEW session id (M13), stamp it and record the sign-in. Shared with the
 *  partner-host sign-in routes (routes/partner-auth.ts). */
export async function startSignedInSession(
  app: FastifyInstance,
  req: FastifyRequest,
  userId: string,
  method: 'oidc' | 'saml' | 'password' | 'static_token',
  opts: { viaHub?: boolean } = {}
): Promise<void> {
  await regenerateForSignIn(req, app.redis)
  req.session.userId = userId
  req.session.authAt = Date.now()
  // Hub shared deployment (P5-16): the session belongs to this app only.
  stampSessionApp(req.session)
  // The admin sessions list names a session by its browser and address (never its id).
  if (req.ip) req.session.signInIp = String(req.ip).slice(0, 64)
  const agent = req.headers['user-agent']
  if (typeof agent === 'string' && agent) req.session.signInAgent = agent.slice(0, 300)
  void recordLogin(app, userId, method, req)
  // Realtime round 9 — administrators with this person's page open see the new session.
  noteSessionsChanged([userId])
  // Which app the sign-in was for (the person page's sign-in troubleshooter).
  if (method !== 'static_token') void noteSignInApp(app.redis, userId, req)
  // Hub phase 7: tell the Hub (at most once per 6 h; inert without HUB_URL + HUB_TOKEN). A Hub
  // sign-in (signedInVia 'hub', set by the caller) is already recorded by the Hub itself.
  if (method !== 'static_token' && !opts.viaHub && req.session.signedInVia !== 'hub')
    void pushSignInEvent(app.redis, { id: userId, email: null })
}

export async function authRoutes(app: FastifyInstance) {
  setSamlRedis(app.redis)

  // SAML POST bindings arrive as application/x-www-form-urlencoded.
  // Content type parsers are encapsulated per plugin context, so this only
  // affects routes registered inside authRoutes. Any OTHER auth route refuses a form body
  // (security audit M17, login CSRF): a cross-site HTML form can post form-encoded data
  // without a preflight, so /login/* would sign the victim's browser into the attacker's account.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (req, body, done) => {
      if (!formBodyAllowed(req.url)) {
        done(
          Object.assign(new Error('Send this request as JSON'), {
            statusCode: 415,
            code: 'FORM_BODY_NOT_ACCEPTED'
          }),
          undefined
        )
        return
      }
      try {
        done(null, Object.fromEntries(new URLSearchParams(body as string)))
      } catch (err) {
        done(err as Error, undefined)
      }
    }
  )

  /** Sign a person in on a NEW session id (M13), stamp it and record the sign-in. */
  function signInSession(
    req: FastifyRequest,
    userId: string,
    method: 'oidc' | 'saml' | 'password' | 'static_token',
    opts: { viaHub?: boolean } = {}
  ): Promise<void> {
    return startSignedInSession(app, req, userId, method, opts)
  }

  /** A failed password sign-in, filed on the account its email names (any status); none = nothing. */
  async function notePasswordFailure(
    req: FastifyRequest,
    email: string,
    reason: 'throttled' | 'suspended'
  ): Promise<void> {
    const row = (await whereEqualsCi(db('nivaro_users'), db, 'email', email)
      .first('id')
      .catch(() => undefined)) as { id: string } | undefined
    if (row)
      await noteSignInFailure(req, app.redis, {
        reason,
        method: 'password',
        userId: String(row.id)
      })
  }

  /** Park a sign-in that still needs its second factor, on a new session id. `passwordHash` =
   *  the account's stored hash when the password step started it (a later change ends it). */
  async function beginPendingTotp(
    req: FastifyRequest,
    userId: string,
    passwordHash?: string | null
  ): Promise<void> {
    await beginPendingSecondFactor(req, userId, 'totp', passwordHash)
  }

  /** Park a sign-in waiting for its TOTP code or its emailed code (the email-code routes read
   *  `pendingEmailCodeUserId`), on a new session id. */
  async function beginPendingSecondFactor(
    req: FastifyRequest,
    userId: string,
    kind: 'totp' | 'email',
    passwordHash?: string | null
  ): Promise<void> {
    await regenerateForSignIn(req, app.redis)
    req.session.userId = undefined
    req.session.pendingTotpUserId = kind === 'totp' ? userId : undefined
    req.session.pendingEmailCodeUserId = kind === 'email' ? userId : undefined
    req.session.pendingAt = Date.now()
    req.session.pendingPwFp = passwordFingerprint(passwordHash)
    stampSessionApp(req.session)
    req.session.totpFailures = 0
  }

  /** 429 when this address or account is over its failure limit; true = answered. */
  async function refuseIfThrottled(
    req: FastifyRequest,
    reply: FastifyReply,
    kind: LoginKind,
    account: string | null
  ): Promise<boolean> {
    // A partner host (internet-facing) fails CLOSED when the limits cannot be read; the internal
    // host keeps failing open (auth/login-limits.ts).
    const partner = partnerHostOf(req)
    const wait =
      partner && !partner.strict
        ? await loginBlockedStrict(app.redis, kind, req.ip, account)
        : await loginBlockedFor(app.redis, kind, req.ip, account)
    if (wait == null) return false
    if (wait === 'unavailable') {
      void reply.code(503).header('Retry-After', '60').send(SIGN_IN_UNAVAILABLE)
      return true
    }
    void reply.code(429).header('Retry-After', String(wait)).send(tooManyAttemptsBody(wait))
    return true
  }

  /** Hub phase 7: end a Hub attempt (state, verifier and the per-attempt Hub flags). */
  function endHubAttempt(req: FastifyRequest): { returnTo?: string; fellBack: boolean } {
    const returnTo = req.session.returnTo
    const fellBack = req.session.hubFellBack === true
    req.session.oidcState = undefined
    req.session.codeVerifier = undefined
    req.session.oidcRedirectUri = undefined
    req.session.oidcProviderId = undefined
    clearHubAttempt(req.session)
    return { returnTo, fellBack }
  }

  /** Hub phase 7: the one automatic hop to direct sign-in in this attempt (hubFellBack guard). */
  function hubDirectHop(req: FastifyRequest, reply: FastifyReply, returnTo?: string) {
    req.session.hubFellBack = true
    const q = new URLSearchParams({ direct: '1' })
    if (returnTo) q.set('returnTo', returnTo)
    return reply.redirect(`/api/auth/login?${q.toString()}`)
  }

  /** Hub phase 7: file a Hub sign-in issue (codes only, never token text). */
  function hubIssue(code: string, message: string, severity: 'high' | 'medium' | 'low') {
    void import('../services/error-tracking.js')
      .then(({ trackError, stableIssueKey }) =>
        trackError({
          source: 'server',
          route: 'hub-signin',
          message,
          severity,
          fingerprint: stableIssueKey('hub-signin', code),
          refreshDetails: true
        })
      )
      .catch(() => {})
  }

  /**
   * Hub phase 7: a Hub sign-in that failed. Availability (Hub unreachable, server_error /
   * temporarily_unavailable) → the Hub is marked down and the person hops ONCE to direct sign-in;
   * a second such failure in the same session stops at the sign-in page. The Hub refusing the
   * account (access_denied, P7-7) → hub_access_denied, nothing filed. Anything else is a refusal
   * or a bad token: never forwarded to direct, filed as an issue (no token text).
   */
  async function hubSigninFailed(req: FastifyRequest, reply: FastifyReply, err: HubSigninError) {
    const { returnTo, fellBack } = endHubAttempt(req)
    if (err.availability) {
      // Only what this server saw itself marks the Hub down for everyone (P7-11).
      if (err.markHubDown) noteHubSigninFailed(Date.now(), hubSigninConfig() ?? undefined)
      void noteSignInFailure(req, app.redis, {
        reason: 'provider_unavailable',
        method: 'oidc',
        code: err.code
      })
      if (fellBack) return reply.redirect(loginUrlFor(returnTo, '?error=hub_unavailable'))
      return hubDirectHop(req, reply, returnTo)
    }
    if (err.hubError === 'access_denied') {
      void noteSignInFailure(req, app.redis, {
        reason: 'idp_refused',
        method: 'oidc',
        code: 'HUB_ACCESS_DENIED'
      })
      return reply.redirect(loginUrlFor(returnTo, '?error=hub_access_denied'))
    }
    void noteSignInFailure(req, app.redis, {
      reason: 'auth_failed',
      method: 'oidc',
      code: err.code
    })
    // Ruling P7-18: a forged or stale callback (state or nonce not this attempt's, a code the Hub
    // does not know) is noise anyone can make: low, one issue per code (stableIssueKey).
    hubIssue(
      err.code,
      `Sign-in through the Hub refused: ${err.code}${err.hubError ? ` (${err.hubError})` : ''}`,
      err.code === 'CALLBACK_STALE' || err.hubError === 'invalid_grant' ? 'low' : 'high'
    )
    return reply.redirect(loginUrlFor(returnTo, '?error=hub_auth_failed'))
  }

  /**
   * Hub phase 7 (ruling P7-10): a verified Hub identity this app will not link by itself. No
   * account holds the Entra object id but one has the email → ONE hop to direct sign-in (its own
   * linking + every account check; it stores the object id for next time), the Hub is not marked
   * down. A tenant mismatch / subject held by another account → hub_account_conflict + an issue.
   */
  async function hubLinkOutcome(
    req: FastifyRequest,
    reply: FastifyReply,
    err: HubAccountLinkError
  ) {
    const { returnTo, fellBack } = endHubAttempt(req)
    if (err.kind === 'needs_direct') {
      void noteSignInFailure(req, app.redis, {
        reason: 'account_link',
        method: 'oidc',
        code: 'HUB_NEEDS_DIRECT',
        userId: err.userId
      })
      if (fellBack) return reply.redirect(loginUrlFor(returnTo, '?error=account_link'))
      return hubDirectHop(req, reply, returnTo)
    }
    void noteSignInFailure(req, app.redis, {
      reason: 'account_link',
      method: 'oidc',
      code: 'HUB_ACCOUNT_CONFLICT',
      userId: err.userId
    })
    hubIssue(
      'ACCOUNT_CONFLICT',
      'Sign-in through the Hub refused: the Microsoft identity conflicts with another account',
      'medium'
    )
    return reply.redirect(loginUrlFor(returnTo, '?error=hub_account_conflict'))
  }

  // Initiate OIDC login
  // Public provider discovery — drives the login page buttons. The OIDC flow
  // works with any compliant issuer; OIDC_PROVIDER_LABEL rebrands the button
  // (default 'Microsoft' for backwards compatibility).
  /** Public branding (#21): what the login page needs before anyone is
   *  authenticated. Only display values — never configuration. */
  /** The help-video cards' own logo (public, like the rest of the branding):
   *  the image stored in the setting. `?v=` changes with the image, so it can
   *  be cached for good. Sandboxed so an SVG opened on its own runs nothing. */
  app.get('/branding/card-logo', async (req, reply) => {
    const has = await hasColumn('nivaro_settings', 'help_video_card_logo_image').catch(() => false)
    const row = has
      ? ((await db('nivaro_settings')
          .where({ id: 1 })
          .first('help_video_card_logo_image')
          .catch(() => undefined)) as Record<string, unknown> | undefined)
      : undefined
    const logo = parseCardLogo(row?.help_video_card_logo_image)
    if (!logo) return reply.code(404).send({ error: 'No card logo', code: 'NOT_FOUND' })
    const versioned = !!(req.query as { v?: string }).v
    return reply
      .header('Content-Type', logo.type)
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache')
      .send(logo.bytes)
  })

  app.get('/branding', async () => {
    try {
      // Help-video cards' own logo (migration 408), absent on a database behind it.
      const cardLogo = await hasColumn('nivaro_settings', 'help_video_card_logo_image').catch(
        () => false
      )
      const row = (await db('nivaro_settings')
        .where({ id: 1 })
        .first(
          'project_name',
          'project_color',
          'brand_logo',
          ...(cardLogo ? ['help_video_card_logo_image'] : []),
          'brand_login_title',
          'brand_login_message',
          'login_links'
        )) as Record<string, unknown> | undefined
      return {
        data: {
          name: (row?.project_name as string | null) ?? null,
          color: (row?.project_color as string | null) ?? null,
          logo_url: row?.brand_logo ? `/api/files/${row.brand_logo}` : null,
          // What help-video cards draw: their own logo, else the instance logo.
          card_logo_url: parseCardLogo(row?.help_video_card_logo_image)
            ? `/api/auth/branding/card-logo?v=${cardLogoVersion(String(row?.help_video_card_logo_image))}`
            : row?.brand_logo
              ? `/api/files/${row.brand_logo}`
              : null,
          login_title: (row?.brand_login_title as string | null) ?? null,
          login_message: (row?.brand_login_message as string | null) ?? null,
          login_links: (() => {
            try {
              const parsed = JSON.parse((row?.login_links as string) ?? '[]')
              return Array.isArray(parsed)
                ? parsed
                    .filter(
                      (l) =>
                        l &&
                        typeof l.label === 'string' &&
                        typeof l.url === 'string' &&
                        /^https?:\/\//.test(l.url)
                    )
                    .slice(0, 6)
                : []
            } catch {
              return []
            }
          })(),
          // Scheduled login notices (#648): announcement rows carrying the
          // 'login' channel, window-filtered. Pre-auth surface, so ONLY the
          // display text ships — no ids beyond what dismissal-free banners
          // need, no audience details (audience cannot apply before login).
          notices: await (async () => {
            try {
              const now = new Date()
              const rows = (await db('nivaro_announcements')
                .where({ is_active: true })
                .where((qb) => {
                  qb.whereNull('starts_at').orWhere('starts_at', '<=', now)
                })
                .where((qb) => {
                  qb.whereNull('ends_at').orWhere('ends_at', '>=', now)
                })
                .where('channels', 'like', '%login%')
                .orderBy('created_at', 'desc')
                .limit(3)
                .select('id', 'subject', 'message', 'severity')) as Array<Record<string, unknown>>
              return rows.map((r) => ({
                id: r.id,
                subject: String(r.subject ?? ''),
                body: String(r.message ?? '').slice(0, 1000),
                severity: String(r.severity ?? 'info')
              }))
            } catch {
              return []
            }
          })()
        }
      }
    } catch {
      return {
        data: { name: null, color: null, logo_url: null, login_title: null, login_message: null }
      }
    }
  })

  app.get('/providers', async (req, reply) => {
    // Additional OIDC providers (#538) — public list is display data only
    // (id/key/label), never issuer or client config.
    const sso = await db('nivaro_sso_providers')
      .where({ is_active: true })
      .orderBy('sort', 'asc')
      .select('id', 'key', 'label', 'logo_url', 'button_color')
      .then((rows) =>
        (
          rows as Array<{
            id: number
            key: string
            label: string
            logo_url: string | null
            button_color: string | null
          }>
        ).map((r) => ({
          id: r.id,
          key: r.key,
          label: r.label,
          logo_url: r.logo_url ?? null,
          button_color: r.button_color ?? null
        }))
      )
      .catch(() => [] as Array<{ id: number; key: string; label: string }>)
    const primaryEnabled = await primaryOidcEnabled()
    return reply.send({
      data: {
        oidc: {
          enabled: primaryEnabled,
          label: process.env.OIDC_PROVIDER_LABEL ?? 'Microsoft'
        },
        static_token: { enabled: true },
        saml: {
          enabled: samlEnabled(),
          label: process.env.SAML_PROVIDER_LABEL ?? 'SSO'
        },
        password: { enabled: true },
        sso,
        // Hub phase 7: sign-in through the Hub (the probe has its own 1.5 s budget).
        hub: await (async () => {
          const hubCfg = primaryEnabled ? hubSigninConfig() : null
          if (!hubCfg) return { configured: false, up: false }
          // The origin the login page is on (an allowed one), as /login would use it (P7-17).
          const referer = typeof req.headers.referer === 'string' ? req.headers.referer : undefined
          const origin = new URL(resolveReturnTo(referer)).origin
          return { configured: true, up: await hubSigninUp(hubCfg, { origin }) }
        })()
      }
    })
  })

  app.get('/login', async (req, reply) => {
    // Hub phase 7: only the hop itself (?direct=1) continues an attempt; anything else is a new
    // one and may hop to direct once again.
    if ((req.query as Record<string, string>).direct !== '1') req.session.hubFellBack = undefined
    const state = generateState()
    const codeVerifier = generateCodeVerifier()

    req.session.oidcState = state
    req.session.codeVerifier = codeVerifier
    // Hub phase 7: a new attempt; only the Hub branch below sets these again.
    req.session.hubSignIn = undefined
    req.session.hubNonce = undefined

    const rawReturnTo = (req.query as Record<string, string>).returnTo
    req.session.returnTo = resolveReturnTo(rawReturnTo)

    // The OAuth callback must land on the SAME origin the login started from —
    // the state/PKCE session cookie is host-only, so a callback pinned to one
    // origin breaks logins begun on any other (frontend proxy vs the API's own
    // admin). Derive it from the allowlisted returnTo; every callback origin
    // used here must also be registered in the IdP.
    const cbOrigin = new URL(req.session.returnTo).origin
    const redirectUri = `${cbOrigin}/api/auth/callback`
    req.session.oidcRedirectUri = redirectUri

    // Multi-IdP (#538): ?provider=<id|key> runs the same PKCE flow against an
    // admin-configured nivaro_sso_providers row. No param = the primary
    // env-configured issuer, exactly as before.
    const providerParam = (req.query as Record<string, string>).provider
    if (providerParam) {
      const provider = await loadSsoProvider(providerParam)
      if (!provider) {
        void noteSignInFailure(req, app.redis, { reason: 'provider_unavailable', method: 'oidc' })
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=provider_unavailable'))
      }
      try {
        const url = await buildDynamicLoginUrl(provider, state, codeVerifier, redirectUri)
        req.session.oidcProviderId = provider.id
        return reply.redirect(url.href)
      } catch (err) {
        // Discovery/config failure — misconfigured provider must not strand
        // the user on a broken IdP redirect.
        app.log.error({ err, provider: provider.id }, 'SSO provider login error')
        void noteSignInFailure(req, app.redis, { reason: 'provider_unavailable', method: 'oidc' })
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=provider_unavailable'))
      }
    }

    // Primary provider disabled (blank OIDC_* config, or OIDC_ENABLED=false
    // with a custom provider covering sign-in): bounce back to the login
    // page, which offers the remaining providers / password / static token.
    if (!(await primaryOidcEnabled())) {
      return reply.redirect(loginUrlFor(req.session.returnTo, '?error=oidc_disabled'))
    }
    req.session.oidcProviderId = undefined
    // Hub phase 7: through the Hub when it is configured and up (?direct=1 never asks it); any
    // failure building the Hub URL marks it down and this same request goes direct.
    const hubCfg = (req.query as Record<string, string>).direct === '1' ? null : hubSigninConfig()
    if (hubCfg && (await hubSigninUp(hubCfg, { origin: cbOrigin }))) {
      try {
        const nonce = newHubNonce()
        const url = await buildHubLoginUrl(hubCfg, { state, codeVerifier, nonce, redirectUri })
        req.session.hubSignIn = true
        req.session.hubNonce = nonce
        return reply.redirect(url.href)
      } catch (err) {
        app.log.warn({ err }, 'Hub sign-in unavailable, signing in directly')
        noteHubSigninFailed(Date.now(), hubCfg)
      }
    }
    try {
      const url = await buildLoginUrl(state, codeVerifier, redirectUri)
      return reply.redirect(url.href)
    } catch (err) {
      // #2834 — the provider's discovery is down (a fresh replica has nothing cached): send
      // people back to the sign-in page with a reason, never a raw 500 on a navigation.
      app.log.error({ err }, 'OIDC login error')
      void noteSignInFailure(req, app.redis, { reason: 'provider_unavailable', method: 'oidc' })
      return reply.redirect(loginUrlFor(req.session.returnTo, '?error=provider_unavailable'))
    }
  })

  // OIDC callback
  app.get('/callback', async (req, reply) => {
    // Connected mailbox (Settings → Microsoft → Connected mailboxes, migration 601): the same
    // registered callback, taken only when the state is that connect's own (services/mailboxes/
    // callback.ts); everything else falls through to the branches below.
    if (req.session.mailboxConnect) {
      const { mailboxCallback } = await import('../services/mailboxes/callback.js')
      const handled = await mailboxCallback(req, reply, {
        isActiveAdmin: async (id) =>
          (await import('../middleware/authenticate.js')).isActiveAdmin(id),
        complete: async (args) => {
          const { completeMailboxConnect } = await import('../services/mailboxes/connect.js')
          const { graphAppCredentials } = await import('../services/graph-directory.js')
          const { encryptValue } = await import('../services/encryption.js')
          const { db } = await import('../db/index.js')
          return completeMailboxConnect(
            { k: db, registration: graphAppCredentials, seal: encryptValue },
            args
          )
        },
        logActivity: (entry) => logActivity(entry),
        warn: (msg) => app.log.warn(msg)
      })
      if (handled) return handled
    }
    // Directory connect (Settings → Microsoft): the same registered callback,
    // but the code is exchanged for the SERVICE ACCOUNT's refresh token and
    // stored — nobody is signed in or out of Nivaro by this branch.
    const connect = req.session.directoryConnect
    if (connect) {
      req.session.directoryConnect = undefined
      const q = req.query as Record<string, string | undefined>
      const back = (params: string) => reply.redirect(`${connect.returnTo}${params}`)
      if (!q.code || q.state !== connect.state) {
        const why = q.error_description ?? q.error ?? 'state mismatch'
        return back(
          `?section=microsoft&directory=error&reason=${encodeURIComponent(why.slice(0, 300))}`
        )
      }
      try {
        const { completeDirectoryConnect } = await import('../services/graph-directory.js')
        const done = await completeDirectoryConnect({
          code: q.code,
          redirectUri: connect.redirectUri
        })
        await logActivity({
          action: 'directory-connect',
          user: req.session.userId ?? null,
          collection: 'nivaro_settings',
          item: '1',
          comment: `Connected the directory as ${done.user}`
        })
        return back(`?section=microsoft&directory=connected&user=${encodeURIComponent(done.user)}`)
      } catch (err) {
        app.log.error({ err }, 'Directory connect failed')
        const why = err instanceof Error ? err.message : String(err)
        return back(
          `?section=microsoft&directory=error&reason=${encodeURIComponent(why.slice(0, 300))}`
        )
      }
    }
    const { oidcState, codeVerifier } = req.session
    if (!oidcState || !codeVerifier) {
      // No state = the browser lost the sign-in it started: no cookie at all, or a stale one.
      void noteSignInFailure(req, app.redis, {
        reason: classifyMissingState(hasSessionCookie(req.headers.cookie, SESSION_COOKIE)),
        method: 'oidc'
      })
      return reply.code(400).send({ error: 'Invalid session state' })
    }

    // What the provider said, and who it said it was: classify a failure, file it on the account.
    const cbQuery = req.query as Record<string, string | undefined>
    let attempted: { sub?: string; email?: string; entraOid?: string | null } | null = null
    try {
      // Token exchange validates redirect_uri — reconstruct the callback URL on
      // the origin the login actually used, not a fixed configured one.
      const requestUrl = new URL(req.url, req.session.oidcRedirectUri ?? config.PUBLIC_URL)
      // Multi-IdP (#538): a login started via ?provider= exchanges against that
      // provider's config; the session carries which one. findOrCreateFromOIDC
      // is unchanged — both paths produce the same claims contract.
      const providerId = req.session.oidcProviderId
      let profile: (Awaited<ReturnType<typeof handleCallback>> | HubProfile) & {
        legacySub?: string
      }
      if (req.session.hubSignIn === true && providerId == null) {
        // Hub phase 7: the code is the Hub's; the account is found by its Entra object id only.
        const hubCfg = hubSigninConfig()
        if (!hubCfg) throw new HubSigninError('HUB_UNREACHABLE')
        profile = await linkHubProfile(
          await handleHubCallback(hubCfg, requestUrl, {
            state: oidcState,
            codeVerifier,
            nonce: req.session.hubNonce ?? ''
          })
        )
      } else if (providerId != null) {
        const provider = await loadSsoProvider(providerId)
        if (!provider) throw new Error(`SSO provider ${providerId} is missing or inactive`)
        const raw = await handleDynamicCallback(provider, requestUrl, oidcState, codeVerifier)
        // An additional provider's subjects are stored per issuer (H7); accounts it linked
        // before that still match through legacySub (+ the same email).
        profile = { ...raw, sub: namespacedSub(provider.issuer, raw.sub), legacySub: raw.sub }
      } else {
        profile = await handleCallback(requestUrl, oidcState, codeVerifier)
      }
      attempted = profile
      const user = (await findOrCreateFromOIDC(profile)) as UserWithTotp

      req.session.oidcState = undefined
      req.session.codeVerifier = undefined
      req.session.oidcRedirectUri = undefined
      req.session.oidcProviderId = undefined
      clearHubAttempt(req.session)

      if (!canSignIn(user)) return refuseSuspended(req, reply, user.id, 'oidc')
      if (!(await signInAllowedByRole(user)))
        return refuseSuspended(req, reply, user.id, 'oidc', 'sign_in_disabled')

      const signInProvider: SignInEvent['provider'] =
        'hubSid' in profile ? 'hub' : providerId != null ? 'additional' : 'primary'

      // Second factor required — defer the full session until TOTP passes
      if (user.totp_enabled) {
        await beginPendingTotp(req, user.id)
        req.session.pendingSignInClaim = {
          userId: String(user.id),
          email: profile.email || null,
          provider: signInProvider
        }
        if ('hubSid' in profile) req.session.pendingHubSid = profile.hubSid
        // Hub phase 7: the Entra evidence waits with the sign-in until TOTP passes.
        if (hubModeEnabled() && providerId == null)
          req.session.pendingHubIdpEvidence = captureEvidence(profile.tokens, user.id)
        return reply.redirect(loginUrlFor(req.session.returnTo, '?totp=1'))
      }

      await signInSession(req, user.id, 'oidc', { viaHub: 'hubSid' in profile })
      if ('hubSid' in profile) {
        req.session.signedInVia = 'hub'
        req.session.hubSid = profile.hubSid
      }
      // Hub phase 7: a primary Entra sign-in at the Hub carries its evidence (services/hub/oidc).
      if (hubModeEnabled() && providerId == null)
        req.session.hubIdpEvidence = captureEvidence(profile.tokens, user.id)

      const returnTo = req.session.returnTo ?? `${config.ADMIN_URL}/`
      req.session.returnTo = undefined

      await logActivity({ action: 'login', user: user.id, req })
      // Extensions hear it off the request; never awaited, never fails the sign-in.
      void signedIn({
        userId: String(user.id),
        email: profile.email || null,
        provider: signInProvider
      })

      return reply.redirect(returnTo)
    } catch (err) {
      if (err instanceof HubSigninError) return hubSigninFailed(req, reply, err)
      if (err instanceof HubAccountLinkError) return hubLinkOutcome(req, reply, err)
      clearHubAttempt(req.session)
      if (err instanceof AccountLinkRefusedError) {
        // Filed on the account the email names (item), never as that person's own act (user).
        await logActivity({
          action: 'login-refused',
          user: null,
          ...(err.userId ? { collection: 'nivaro_users', item: err.userId } : {}),
          comment: err.message,
          req
        }).catch(() => {})
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=account_link'))
      }
      app.log.error({ err }, 'OIDC callback error')
      // #2834 — an unreachable provider is not a failed sign-in: say which it was.
      const unreachable = idpUnreachable(err)
      const why = unreachable ? 'provider_unavailable' : 'auth_failed'
      const failure = classifyCallbackFailure({
        idpError: cbQuery.error,
        idpDescription: cbQuery.error_description,
        err,
        unreachable
      })
      // OIDC failure log (#158): callback/claim errors land as deduped issues
      // — "logins are broken" gets a browsable cause instead of a log grep.
      // Grouped by the failure's reason + code: the provider's text carries trace and
      // correlation ids and a timestamp (AADSTS…), a state mismatch the two random states.
      void import('../services/error-tracking.js')
        .then(({ trackError, stableIssueKey, normalizeIssueText }) => {
          const text = err instanceof Error ? err.message : String(err)
          return trackError({
            source: 'server',
            route: 'oidc-callback',
            // The provider's short code (AADSTS50012, access_denied) leads, so the issue
            // says what Microsoft answered without a trip to the sign-in log (efp-front-end#1384).
            message: `OIDC callback failed${failure.code ? ` (${failure.code})` : ''}: ${text}`,
            severity: 'high',
            // an unnamed failure keeps its own words (values taken out) so causes stay apart
            fingerprint: stableIssueKey(
              'oidc-callback',
              failure.reason,
              failure.code ?? (failure.reason === 'auth_failed' ? normalizeIssueText(text) : '')
            ),
            refreshDetails: true
          })
        })
        .catch(() => {})
      const named = attempted
        ? await matchAttemptedIdentity({
            sub: attempted.sub,
            oid: attempted.entraOid,
            email: attempted.email
          })
        : null
      void noteSignInFailure(req, app.redis, {
        reason: failure.reason,
        code: failure.code,
        method: 'oidc',
        userId: named
      })
      return reply.redirect(loginUrlFor(req.session.returnTo, `?error=${why}`))
    }
  })

  // Complete a pending TOTP login (second factor after OIDC / SAML)
  app.post('/totp', async (req, reply) => {
    const pendingUserId = req.session.pendingTotpUserId
    if (!pendingUserId) {
      return reply.code(400).send({ error: 'No pending two-factor login' })
    }
    // A second factor is completed on the host it started on (a partner host, or internal).
    const partner = partnerHostOf(req)
    const here = partner && !partner.strict ? partner.host : undefined
    if (req.session.pendingPartnerHost !== here) {
      req.session.pendingTotpUserId = undefined
      req.session.pendingPartnerHost = undefined
      return reply.code(400).send({ error: 'No pending two-factor login' })
    }

    const token = String((req.body as { token?: string } | null)?.token ?? '').replace(/\s+/g, '')
    if (!/^\d{6}$/.test(token)) {
      return reply.code(400).send({ error: 'Invalid verification code' })
    }
    // Per account (whichever session the attempts come from) and per address (H9).
    if (await refuseIfThrottled(req, reply, 'totp', String(pendingUserId))) {
      void noteSignInFailure(req, app.redis, {
        reason: 'throttled',
        method: 'totp',
        userId: String(pendingUserId)
      })
      return reply
    }

    const user = (await db<User>('nivaro_users')
      .where({ id: pendingUserId, status: 'active' })
      .first()) as UserWithTotp | undefined
    if (!user?.totp_secret || !user.totp_enabled) {
      req.session.pendingTotpUserId = undefined
      return reply.code(400).send({ error: 'No pending two-factor login' })
    }
    // Lapsed (15 minutes), or the password changed since the password step (a reset).
    if (
      pendingSecondFactorStale(req.session, (user as { password_hash?: unknown }).password_hash, {
        requireStamp: !!here
      })
    ) {
      req.session.pendingTotpUserId = undefined
      req.session.pendingPartnerHost = undefined
      return reply.code(400).send({ error: 'No pending two-factor login' })
    }
    if (!(await signInAllowedByRole(user, { partnerHost: here ? partner : null }))) {
      req.session.pendingTotpUserId = undefined
      return reply.code(403).send(SIGN_IN_DISABLED)
    }

    let valid = false
    try {
      valid = (await verifyTotp({ secret: user.totp_secret, token, epochTolerance: 30 })).valid
    } catch {
      valid = false
    }
    // A code works once: a code seen by someone else (shoulder, replayed request) is spent.
    if (valid && !(await claimTotpCode(app.redis, String(user.id), token))) valid = false
    if (!valid) {
      await noteLoginFailure(app.redis, 'totp', req.ip, String(user.id))
      const failures = (req.session.totpFailures ?? 0) + 1
      if (failures >= TOTP_MAX_FAILURES) {
        // This pending sign-in is over: the person signs in with their provider again.
        req.session.pendingTotpUserId = undefined
        req.session.totpFailures = undefined
        void noteSignInFailure(req, app.redis, {
          reason: 'totp_restart',
          method: 'totp',
          userId: String(user.id)
        })
        return reply.code(401).send({
          error: 'Too many wrong codes. Sign in again.',
          code: 'TOTP_RESTART'
        })
      }
      req.session.totpFailures = failures
      void noteSignInFailure(req, app.redis, {
        reason: 'totp_wrong',
        method: 'totp',
        userId: String(user.id)
      })
      return reply.code(401).send({ error: 'Invalid verification code' })
    }

    await clearLoginFailures(app.redis, 'totp', String(user.id))
    // The account may have changed since the password: a partner host needs an 'active' partner
    // account, an internal host an internal one (services/partner-accounts.ts).
    const partnerState = await partnerAccountState(user.id, {
      fresh: true,
      onError: here ? 'refuse' : 'stale'
    })
    if (here ? partnerState !== 'active' && partnerState !== 'pending' : partnerState !== null) {
      req.session.pendingTotpUserId = undefined
      req.session.pendingPartnerHost = undefined
      return reply.code(400).send({ error: 'No pending two-factor login' })
    }
    if (here) {
      await signInSession(req, String(user.id), 'password')
      req.session.partnerHost = here
      // A 'pending' account that already has its factor: setup-only, the factor proven here.
      if (partnerState === 'pending') {
        req.session.partnerSetup = true
        req.session.partnerFactorProven = true
      }
      await logActivity({ action: 'login', user: user.id, req })
      // A full partner sign-in (password + TOTP) is written to its organisation's activity.
      if (partnerState === 'active') {
        const { auditPartnerSignIn } = await import('../services/partner/audit.js')
        await auditPartnerSignIn(app, req, String(user.id), 'totp')
      }
      // Never the internal app's address on a partner host.
      return reply.send({ ok: true, returnTo: '/' })
    }
    const pendingEvidence = req.session.pendingHubIdpEvidence
    const pendingHubSid = req.session.pendingHubSid
    const pendingClaim = req.session.pendingSignInClaim
    req.session.pendingSignInClaim = undefined
    await signInSession(req, String(user.id), 'oidc', { viaHub: !!pendingHubSid })
    if (pendingHubSid) {
      req.session.signedInVia = 'hub'
      req.session.hubSid = pendingHubSid
    }
    if (hubModeEnabled() && pendingEvidence?.user_id === String(user.id))
      req.session.hubIdpEvidence = pendingEvidence

    const returnTo = req.session.returnTo ?? `${config.ADMIN_URL}/`
    req.session.returnTo = undefined

    await logActivity({ action: 'login', user: user.id, req })
    if (pendingClaim?.userId === String(user.id))
      void signedIn({
        userId: pendingClaim.userId,
        email: pendingClaim.email,
        provider: pendingClaim.provider
      })

    return reply.send({ ok: true, returnTo })
  })

  // ─── SAML SSO ───────────────────────────────────────────────────────────────

  // Initiate SAML login → redirect to IdP
  app.get('/saml/login', async (req, reply) => {
    if (!samlEnabled()) return reply.code(404).send({ error: 'SAML is not configured' })
    try {
      const rawReturnTo = (req.query as Record<string, string>).returnTo
      req.session.returnTo = resolveReturnTo(rawReturnTo)
      const url = await getSaml().getAuthorizeUrlAsync('', undefined, {})
      return reply.redirect(url)
    } catch (err) {
      app.log.error({ err }, 'SAML login error')
      return reply.redirect(loginUrlFor(req.session.returnTo, '?error=auth_failed'))
    }
  })

  // SAML assertion consumer service (POST binding)
  app.post('/saml/callback', async (req, reply) => {
    if (!samlEnabled()) return reply.code(404).send({ error: 'SAML is not configured' })
    try {
      const { profile, loggedOut } = await getSaml().validatePostResponseAsync(
        req.body as Record<string, string>
      )
      if (loggedOut || !profile) {
        void noteSignInFailure(req, app.redis, { reason: 'auth_failed', method: 'saml' })
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=auth_failed'))
      }
      // A captured response cannot be posted again (replay): each assertion id works once.
      if (!(await consumeAssertionId(profile))) {
        app.log.warn('SAML assertion refused: replayed or without an ID')
        void noteSignInFailure(req, app.redis, { reason: 'code_expired', method: 'saml' })
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=auth_failed'))
      }

      const identity = extractSamlIdentity(profile)
      if (!identity.email) {
        app.log.error('SAML assertion missing email attribute')
        return reply.redirect(loginUrlFor(req.session.returnTo, '?error=auth_failed'))
      }

      const user = (await findOrCreateFromOIDC(identity)) as UserWithTotp

      if (!canSignIn(user)) return refuseSuspended(req, reply, user.id, 'saml')
      if (!(await signInAllowedByRole(user)))
        return refuseSuspended(req, reply, user.id, 'saml', 'sign_in_disabled')

      // Honor TOTP pending flow, same as OIDC
      if (user.totp_enabled) {
        await beginPendingTotp(req, user.id)
        req.session.pendingSignInClaim = {
          userId: String(user.id),
          email: identity.email || null,
          provider: 'saml'
        }
        return reply.redirect(loginUrlFor(req.session.returnTo, '?totp=1'))
      }

      await signInSession(req, user.id, 'saml')

      const returnTo = req.session.returnTo ?? `${config.ADMIN_URL}/`
      req.session.returnTo = undefined

      await logActivity({ action: 'login', user: user.id, req })
      void signedIn({ userId: String(user.id), email: identity.email || null, provider: 'saml' })

      return reply.redirect(returnTo)
    } catch (err) {
      app.log.error({ err }, 'SAML callback error')
      void noteSignInFailure(req, app.redis, {
        reason: idpUnreachable(err) ? 'provider_unavailable' : 'auth_failed',
        method: 'saml'
      })
      return reply.redirect(loginUrlFor(req.session.returnTo, '?error=auth_failed'))
    }
  })

  // SP metadata for IdP configuration
  app.get('/saml/metadata', async (_req, reply) => {
    if (!samlEnabled()) return reply.code(404).send({ error: 'SAML is not configured' })
    const xml = getSaml().generateServiceProviderMetadata(null, null)
    return reply.type('application/xml').send(xml)
  })

  // ─── Email/password auth (cloud tenants) ────────────────────────────────────

  /** First-time setup is a cloud provisioning step (the welcome link). A self-hosted instance
   *  offers it only with AUTH_SETUP=on: otherwise any static token — a full credential meant for
   *  integrations — could be turned into a password that outlives the token's revocation. */
  const setupOffered = () => isNivaroCloud() || /^(on|true|1)$/i.test(process.env.AUTH_SETUP ?? '')

  // First-time setup: exchange static_token for a password
  app.post('/setup', async (req, reply) => {
    if (!setupOffered())
      return reply
        .code(404)
        .send({ error: 'Password setup is not offered here', code: 'NOT_FOUND' })
    const { token, password } = (req.body ?? {}) as { token?: unknown; password?: unknown }
    if (
      typeof token !== 'string' ||
      !token ||
      typeof password !== 'string' ||
      password.length < 8
    ) {
      return reply.code(400).send({ error: 'token and password (min 8 chars) required' })
    }
    if (await refuseIfThrottled(req, reply, 'setup', token)) return reply

    const user = (await db('nivaro_users')
      .where({ static_token: token, status: 'active' })
      .first()) as (User & { password_hash?: string | null }) | undefined

    if (!user) {
      await noteLoginFailure(app.redis, 'setup', req.ip, token)
      return reply.code(401).send({ error: 'Invalid or expired setup token' })
    }
    if (!(await signInAllowedByRole(user))) return reply.code(403).send(SIGN_IN_DISABLED)
    if (user.password_hash)
      return reply.code(409).send({ error: 'Password already set. Use /api/auth/login.' })

    const hash = await hashPassword(password)
    await db('nivaro_users').where({ id: user.id }).update({
      password_hash: hash,
      static_token: null,
      updated_at: new Date()
    })

    await signInSession(req, String(user.id), 'password')
    await logActivity({ action: 'login', user: user.id, req })
    return reply.send({ ok: true })
  })

  // Email + password login (subsequent logins after setup)
  app.post('/login/password', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown }
    if (typeof email !== 'string' || !email || typeof password !== 'string' || !password)
      return reply.code(400).send({ error: 'email and password required' })
    const account = email.toLowerCase().trim()
    // On a partner host the per-account failure counter is that host's own: attempts there never
    // lock an account out of the internal host (nor the other way round).
    const partner = partnerHostOf(req)
    const throttleKey = partner ? `${partner.host}|${account}` : account
    if (await refuseIfThrottled(req, reply, 'password', throttleKey)) {
      void notePasswordFailure(req, account, 'throttled')
      return reply
    }

    const user = (await whereEqualsCi(db('nivaro_users'), db, 'email', account)
      .where({ status: 'active' })
      .first()) as (UserWithTotp & { password_hash?: string | null }) | undefined

    // Partner hosts (services/partner-accounts.ts), judged BEFORE the password verdict and the
    // same way for every email (an unknown one asks about a dummy id), so a correct password costs
    // no extra round trip: a partner account signs in only on a partner host, an internal account
    // only on an internal host, a 'disabled' partner account nowhere; a password-only setup
    // session only inside the account's setup window. Every refusal answers exactly like a wrong
    // password and counts as one. A failing check refuses on a partner host; on the internal host
    // a verdict under 5 minutes old stands.
    const partnerInfo = await partnerAccountInfo(user?.id ?? PARTNER_DUMMY_USER_ID, {
      onError: partner ? 'refuse' : 'stale'
    })
    const partnerState = partnerInfo.v
    // On a partner host the second factor is asked for every email, whatever the state.
    const partnerFactor = partner
      ? await partnerSecondFactor(user ?? { id: PARTNER_DUMMY_USER_ID })
      : null
    const partnerRefused = partner
      ? partner.strict ||
        (partnerState !== 'active' && partnerState !== 'pending') ||
        partnerFactor === 'unknown' ||
        (partnerFactor === null &&
          !partnerSetupOpen(
            partnerState,
            partnerInfo.setupUntil,
            (user as { created_at?: unknown } | undefined)?.created_at
          ))
      : partnerState !== null

    // An unknown email (or an account without a password) costs the same scrypt as a wrong
    // password, so the answer's timing does not say which emails have accounts.
    let valid = false
    if (user?.password_hash) valid = await verifyPassword(password, user.password_hash)
    else await verifyPassword(password, await timingDummyHash())
    if (!user || !valid || partnerRefused) {
      await noteLoginFailure(app.redis, 'password', req.ip, throttleKey)
      // Filed on the account the email names (never the password): a wrong password, an account
      // that is not active, or (partner hosts) one refused on this host. No account = nothing.
      if (user) {
        void noteSignInFailure(
          req,
          app.redis,
          valid
            ? {
                reason: 'auth_failed',
                method: 'password',
                userId: String(user.id),
                code: partner ? 'PARTNER_HOST' : 'PARTNER_ACCOUNT'
              }
            : { reason: 'wrong_password', method: 'password', userId: String(user.id) }
        )
      } else void notePasswordFailure(req, account, 'suspended')
      return reply.code(401).send(WRONG_PASSWORD)
    }
    await clearLoginFailures(app.redis, 'password', throttleKey)
    // On a partner host the account was judged above ('active' / 'pending'): its role may keep
    // app access off (role-sign-in.ts), which still keeps it off every internal path.
    if (!(await signInAllowedByRole(user, { partnerHost: partner }))) {
      void noteSignInFailure(req, app.redis, {
        reason: 'sign_in_disabled',
        method: 'password',
        userId: String(user.id)
      })
      return reply.code(403).send(SIGN_IN_DISABLED)
    }

    if (partner) {
      // No second factor yet ('active' or 'pending'): a SETUP-ONLY session (authenticate lets it
      // reach only the second-factor setup routes, partner-hosts.ts partnerSetupRouteAllowed).
      // An account WITH a factor never gets a session on a password alone: the code step first
      // (a 'pending' one then lands in a setup-only session that proved the factor).
      if (partnerFactor === null) {
        // (The setup window was judged above, with the other refusals.)
        await signInSession(req, String(user.id), 'password')
        req.session.partnerHost = partner.host
        req.session.partnerSetup = true
        await logActivity({ action: 'login', user: user.id, req, comment: 'second factor setup' })
        return reply.send({ ok: true, setup_required: true })
      }
      if (partnerFactor === 'email') {
        await beginPendingSecondFactor(req, String(user.id), 'email', user.password_hash)
        req.session.pendingPartnerHost = partner.host
        return reply.send({ ok: true, email_code_required: true })
      }
      await beginPendingTotp(req, user.id, user.password_hash)
      req.session.pendingPartnerHost = partner.host
      return reply.send({ ok: true, totp_required: true })
    }

    if (user.totp_enabled) {
      await beginPendingTotp(req, user.id, user.password_hash)
      return reply.send({ ok: true, totp_required: true })
    }

    await signInSession(req, String(user.id), 'password')
    await logActivity({ action: 'login', user: user.id, req })
    return reply.send({ ok: true })
  })

  // Static-token login: exchange a user's static_token for a normal session
  // cookie — the sign-in fallback when no identity provider is configured.
  // The token is already a full credential (Bearer auth accepts it), so this
  // grants nothing new; it just lets the SPA run on session semantics. TOTP
  // is deliberately not challenged: Bearer requests never are.
  app.post('/login/token', async (req, reply) => {
    const { token } = (req.body ?? {}) as { token?: unknown }
    if (!token || typeof token !== 'string' || token.trim().length < 8) {
      return reply.code(400).send({ error: 'token required' })
    }
    // Per address only: a guessed token names no account to count against.
    if (await refuseIfThrottled(req, reply, 'token', null)) return reply
    const user = (await db<User>('nivaro_users')
      .where({ static_token: token.trim(), status: 'active' })
      .first()) as User | undefined
    if (!user) {
      await noteLoginFailure(app.redis, 'token', req.ip, null)
      // Constant-time-ish rejection — mirrors the password route.
      await new Promise((r) => setTimeout(r, 200))
      return reply.code(401).send({ error: 'Invalid token' })
    }
    if (!(await signInAllowedByRole(user))) return reply.code(403).send(SIGN_IN_DISABLED)
    await signInSession(req, String(user.id), 'static_token')
    await logActivity({ action: 'login', user: user.id, req })
    return reply.send({ ok: true })
  })

  // ─── Session / user ─────────────────────────────────────────────────────────

  // Logout (current session only)
  app.post('/logout', { preHandler: authenticate }, async (req, reply) => {
    // Signing out ends every View-as this person started, wherever its tab is. A
    // logout sent from a View-as tab is the admin signing out, not the viewed person.
    const principal = req.masqueradeAdminId ?? req.user?.id
    if (principal) await endAdminMasquerades(app.redis, String(principal))
    await logActivity({ action: 'logout', user: principal, req })
    // Hub phase 7: a session signed in through the Hub also offers the Hub's sign-out.
    const hubCfg = req.session.signedInVia === 'hub' ? hubSigninConfig() : null
    const hubSid = req.session.hubSid
    await req.session.destroy()
    if (hubCfg && hubSid) {
      const raw =
        (req.body as { returnTo?: unknown } | null)?.returnTo ??
        (req.query as { returnTo?: unknown }).returnTo ??
        req.headers.origin
      const origin = new URL(resolveReturnTo(typeof raw === 'string' ? raw : undefined)).origin
      // P7-17: an origin the Hub does not know gets no return address (the Hub then ends its
      // session on the logout_hint and says Signed out) instead of a Hub error page.
      if (hubProbeReason(hubCfg, origin) !== 'REDIRECT_NOT_REGISTERED')
        await hubSigninUp(hubCfg, { origin })
      const known = hubProbeReason(hubCfg, origin) !== 'REDIRECT_NOT_REGISTERED'
      return reply.send({
        ok: true,
        hub_logout_url: hubLogoutUrl(hubCfg, {
          sid: hubSid,
          postLogoutRedirectUri: known ? `${origin}/login` : null
        })
      })
    }
    return reply.send({ ok: true })
  })

  // Short-lived Socket.IO auth token for session-cookie users. The WS
  // connection itself can't carry the session cookie cross-origin (Socket.IO
  // hits the API directly under wildcard CORS), so the client fetches this
  // one-time token same-origin and passes it in the socket `auth` payload.
  // 2-minute TTL, deleted on first use by the socket auth handler.
  // #1719 — the token remembers what signed this request in (the session id, or the
  // masquerade token), so the socket it opens closes when that session or masquerade ends.
  app.get('/ws-token', { preHandler: requireAuth }, async (req, reply) => {
    // The session, View-as token, static token or named API key behind this request — the
    // socket closes when it ends. A sign-in with nothing to bind to gets no live connection.
    const bind = bindFromRequest(req)
    if (!bind)
      return reply
        .code(403)
        .send({ error: 'This sign-in cannot open a live connection', code: 'WS_UNBINDABLE' })
    const token = randomUUID()
    // `t` = the tenant it was minted in (cloud: the socket side refuses it on another tenant).
    await app.redis.setex(
      `ws:token:${token}`,
      120,
      encodeBoundToken(String(req.user!.id), bind, currentTenantKey())
    )
    return reply.send({ token })
  })

  // Logout all sessions for this user across all apps/tabs
  app.post('/logout-all', { preHandler: authenticate }, async (req, reply) => {
    const userId = req.user?.id
    await logActivity({ action: 'logout', user: userId, req })

    // Revoke, don't just delete: a rolling save from another tab's in-flight
    // request would otherwise write any of these back (see auth/session.ts).
    // Sessions and phones (revokeUserSessions ends the person's device grants too).
    let destroyed = 0
    try {
      destroyed = userId ? await revokeUserSessions(app.redis, String(userId)) : 0
    } catch (e) {
      // Redis down or a scan that did not finish: say so, never "signed out everywhere".
      req.log.warn({ err: e }, 'logout-all did not reach every session and phone')
      return reply.code(503).send({
        error: 'Could not reach every session and phone. Try again.',
        code: 'SIGN_OUT_INCOMPLETE'
      })
    }
    return reply.send({ ok: true, destroyed })
  })

  // Current user
  // The caller's own profile (the SDK's updateMe) — the users route judges
  // which fields a person may change on themselves, so this goes through it.
  app.patch('/me', { preHandler: authenticate }, async (req, reply) => {
    const headers: Record<string, string> = {}
    for (const name of ['authorization', 'cookie', 'x-workspace']) {
      const v = req.headers[name]
      if (v) headers[name] = Array.isArray(v) ? v[0] : v
    }
    const token = randomUUID()
    headers[INTERNAL_DISPATCH_HEADER] = token
    internalDispatchTokens.add(token)
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/users/${req.user!.id}`,
        headers,
        payload: (req.body ?? {}) as Record<string, unknown>
      })
      const type = res.headers['content-type']
      if (typeof type === 'string') reply.header('content-type', type)
      return reply.code(res.statusCode).send(res.body)
    } finally {
      internalDispatchTokens.delete(token)
    }
  })

  app.get('/me', { preHandler: authenticate }, async (req, reply) => {
    // On a partner host: who is signed in and whether set-up is still due — nothing about roles,
    // permissions or the internal app (services/partner-hosts.ts).
    if (partnerHostOf(req)) {
      const u = req.user as unknown as Record<string, unknown>
      return reply.header('Cache-Control', 'no-store').send({
        data: {
          id: u.id,
          email: u.email ?? null,
          first_name: u.first_name ?? null,
          last_name: u.last_name ?? null,
          totp_enabled: u.totp_enabled === true || u.totp_enabled === 1,
          ...(req.partnerSetupOnly ? { partner_setup: true } : {})
        }
      })
    }
    // No static token, password hash, TOTP secret or IdP subject (security audit H6).
    const safeUser = withoutCredentials(req.user as unknown as Record<string, unknown>)
    // preferences is stored as nvarchar JSON — clients expect an object
    if (typeof safeUser.preferences === 'string') {
      try {
        safeUser.preferences = JSON.parse(safeUser.preferences)
      } catch {
        safeUser.preferences = null
      }
    }
    return reply.send({
      data: {
        ...safeUser,
        is_admin: req.isAdmin,
        // Lets apps distinguish provisional accounts (e.g. an "Awaiting
        // Authorization" default role for auto-created OIDC users) without
        // admin access to the roles API.
        role_name: req.userRole?.name ?? null,
        app_access: req.userRole?.app_access ?? false,
        // Special permissions this person holds (migration 600), sorted; admins: every key that is
        // not retired. Under View-as req.user is the person, so these are theirs. Apps gate on it
        // (usePermission); the server still judges every action itself. LEFT OUT when the read
        // failed (never `[]`): a missing field means "unknown" and apps keep their 0.3.230
        // behaviour instead of hiding every-role abilities.
        ...(await import('../services/special-permissions.js')
          .then(async (m) => {
            const held = await m.permissionsKnownOf(req.user as User)
            if (held) return { permissions: [...held].sort() }
            req.log.warn('[special-permissions] /auth/me permissions not known (read failed)')
            return {}
          })
          .catch((err) => {
            req.log.warn({ err }, '[special-permissions] /auth/me permissions failed')
            return {}
          })),
        // Still in the new-user flow (migration 330): 'first_access' (nothing asked yet) |
        // 'needs_authorization' (waiting for review) | null. By the settings' role ids, never a
        // role name — apps show the awaiting-authorization screen from it.
        access_pending: await accessPendingFor(
          { role: req.user?.role ?? null, preferences: safeUser.preferences },
          !!req.isAdmin
        ),
        // Offers the manager widgets on the dashboard (#1030).
        has_reports: await import('../services/team.js')
          .then((m) => m.hasReports(req.user!.id))
          .catch(() => false),
        // The config epoch this process last saw (null in cloud mode / epoch watch off):
        // clients key their persisted metadata cache on it (#2449).
        config_epoch: configEpochState().seen,
        ...(req.masqueradeAdminId ? { masquerade: true } : {}),
        // A setup-only partner session: the client shows second-factor setup, nothing else.
        ...(req.partnerSetupOnly ? { partner_setup: true } : {})
      }
    })
  })

  // ─── Masquerade — admin views the app as another user ──────────────────────
  // Issues a short-lived nvm_ Bearer token that authenticate() resolves to the
  // target user. Redis-backed (masq:<token>), 4h TTL, activity-logged both ways.
  app.post('/masquerade', { preHandler: requireAdmin }, async (req, reply) => {
    // A View-as inside a View-as (or minted by an API key / connected app) would be issued and
    // logged as the person being viewed: only an admin signed in as themselves starts one.
    const refusal = credentialMintRefusal(req)
    if (refusal) return reply.code(403).send(refusal)
    const { user_id } = (req.body ?? {}) as { user_id?: string }
    if (!user_id) return reply.code(400).send({ error: 'user_id is required' })
    if (String(user_id).toLowerCase() === String(req.user!.id).toLowerCase()) {
      return reply.code(400).send({ error: 'Cannot masquerade as yourself' })
    }
    const target = await db<User>('nivaro_users').where({ id: user_id, status: 'active' }).first()
    if (!target) return reply.code(404).send({ error: 'User not found or inactive' })
    // A partner account lives only on its partner host: never viewed as on an internal host
    // (asked fresh; a failing check refuses too).
    if ((await partnerAccountState(target.id, { fresh: true })) !== null)
      return reply.code(409).send({
        error: 'This is a partner account — it cannot be viewed as here.',
        code: 'PARTNER_ACCOUNT'
      })
    // The Hub smoke identity is never viewed as.
    if (isHubSmokeAccount(target))
      return reply.code(409).send({
        error: 'This is the Hub smoke checks’ own account — it cannot be viewed as.',
        code: 'HUB_SMOKE_ACCOUNT'
      })
    // Nobody can sign in as them, so there is nothing to view as them.
    if (!(await signInAllowedByRole(target)))
      return reply.code(409).send({
        error: "This person's role has sign-in turned off — there is nothing to view as them.",
        code: 'SIGN_IN_DISABLED'
      })

    const token = `nvm_${randomUUID()}`
    await app.redis.setex(
      `masq:${token}`,
      MASQ_TTL_S,
      // `t` = the tenant it was minted in (cloud: the socket side refuses it on another tenant).
      JSON.stringify({ user_id: target.id, admin_id: req.user!.id, t: currentTenantKey() })
    )
    await noteMasqueradeToken(app.redis, String(req.user!.id), token)
    void recordLogin(app, String(target.id), 'masquerade', req)
    bumpUserAccessVersion(String(target.id))
    await logActivity({
      action: 'masquerade-start',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: String(target.id),
      comment: `${target.first_name ?? ''} ${target.last_name ?? ''}`.trim() || target.email,
      req
    })
    return reply.send({
      data: {
        token,
        user: {
          id: target.id,
          first_name: target.first_name,
          last_name: target.last_name,
          email: target.email
        }
      }
    })
  })

  app.delete('/masquerade', { preHandler: authenticate }, async (req, reply) => {
    const authHeader = req.headers.authorization
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (!token.startsWith('nvm_') || !req.masqueradeAdminId) {
      return reply.code(400).send({ error: 'Not a masquerade session' })
    }
    await app.redis.del(`masq:${token}`)
    forgetMasqueradeToken(app.redis, String(req.masqueradeAdminId), token)
    bumpUserAccessVersion(String(req.user!.id))
    // #1719 — the View-as tab's sockets end with the masquerade, on every replica.
    endMasqueradeSockets(token)
    // The View-as tab's own lock release goes out after this, with a token
    // that no longer works: let go of the edit locks it held here.
    const { releaseMasqueradeLocks } = await import('./item-locks.js')
    await releaseMasqueradeLocks(app, token, String(req.user!.id))
    await logActivity({
      action: 'masquerade-stop',
      user: req.masqueradeAdminId,
      collection: 'nivaro_users',
      item: String(req.user!.id),
      req
    })
    return reply.send({ ok: true })
  })

  // Update last page
  app.patch('/me/last-page', { preHandler: authenticate }, async (req, reply) => {
    const { path } = req.body as { path: string }
    if (path && req.user) await updateLastPage(req.user.id, path)
    return reply.send({ ok: true })
  })
}
