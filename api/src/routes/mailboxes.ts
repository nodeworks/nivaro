import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { tenantOrigin } from '../db/tenant-context.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { aiOwnSessionCaller } from '../services/ai-admin-mode.js'
import { perAppJobs } from '../services/deployment-mode.js'
import { decryptValue, encryptValue } from '../services/encryption.js'
import { graphAppCredentials } from '../services/graph-directory.js'
import { instanceKey } from '../services/instance-key.js'
import {
  AllowlistError,
  appModeRefusalNow,
  saveAppAllowlist
} from '../services/mailboxes/allowlist.js'
import { checkMailboxAccess, type TokenDeps } from '../services/mailboxes/connect.js'
import {
  cleanAuthMode,
  cleanMailboxAddress,
  MailboxError,
  mailboxConnectUrl,
  pkcePair
} from '../services/mailboxes/graph.js'
import {
  mailboxesAvailable,
  mailboxStatus,
  notifyMailboxAdmins
} from '../services/mailboxes/run.js'
import {
  CONNECTIONS,
  connectionMode,
  deleteConnection,
  getConnection,
  listConnections,
  type MailboxConnectionRow,
  mailboxTablesReady,
  publicConnection,
  saveAppConnection,
  setConnectionEnabled,
  setConnectionMode
} from '../services/mailboxes/store.js'

/**
 * Connected mailboxes (Settings → Microsoft → Connected mailboxes), migration 601.
 *
 *   GET  /api/mailboxes                  status: app registration set up, listeners, whether the
 *                                        app token carries application Mail.Read (?fresh=1
 *                                        asks again), every connection (never its token or
 *                                        delta link)
 *   POST /api/mailboxes/connect          { mailbox, returnTo?, login_hint? } → { url } of the
 *                                        Microsoft sign-in (PKCE); Origin must be this app's;
 *                                        /api/auth/callback stores the connection as auth_mode
 *                                        'connected' (delegated Mail.Read.Shared)
 *   POST /api/mailboxes                  { mailbox, auth_mode: 'app' } — read with the app's own
 *                                        token (application Mail.Read), no sign-in, ONLY for an
 *                                        address on the app-permission list (env
 *                                        MAILBOX_APP_ALLOWLIST, else PUT /app-allowlist; 403
 *                                        MAILBOX_NOT_ALLOWED, also on /check and PATCH to 'app');
 *                                        answers the connection and an access check
 *   POST /api/mailboxes/check            { mailbox, auth_mode } — "Check access": one read-only
 *                                        GET of the inbox in that mode, Graph's exact refusal
 *   PATCH /api/mailboxes/:id             { enabled?, auth_mode? } — pause / resume; switch the
 *                                        token source (delta link, read_from and the delivered
 *                                        list are kept)
 *   POST /api/mailboxes/:id/disconnect   forget the sign-in, its delta link and what it delivered
 *   PUT  /api/mailboxes/app-allowlist    { app_allowlist: string[], base?: string[] } — this
 *                                        instance's list of mailboxes the app's own permission may
 *                                        read (`mailboxes` key of nivaro_settings_overrides): one
 *                                        address per entry, ≤ 20, no wildcards (400
 *                                        ALLOWLIST_INVALID / _TOO_LONG); 409 ENV_OWNS_ALLOWLIST
 *                                        while MAILBOX_APP_ALLOWLIST sets it, 409
 *                                        APP_MODE_UNAVAILABLE on a shared deployment, 409
 *                                        ALLOWLIST_STALE when `base` is not the stored list. Logs
 *                                        `mailbox-allowlist` (before → after) and tells every
 *                                        administrator; answers which app-mode mailboxes stop
 *                                        being read
 *
 * Admins only, and only on their OWN browser session: never View-as, a run-as or named API key,
 * a static token, a connected app or an MCP tool call (403 OWN_SESSION_ONLY) — a sign-in reads
 * mail as the person who connected it. Off in Nivaro Cloud (404 MAILBOXES_UNAVAILABLE).
 */

function ownSessionRefused(req: FastifyRequest, reply: FastifyReply) {
  if (req.isAdmin && aiOwnSessionCaller(req)) return null
  return reply.code(403).send({
    error: 'Sign in as yourself in the browser to manage connected mailboxes',
    code: 'OWN_SESSION_ONLY'
  })
}

function unavailable(reply: FastifyReply) {
  const a = mailboxesAvailable()
  if (a.available) return null
  return reply.code(404).send({ error: a.reason, code: 'MAILBOXES_UNAVAILABLE' })
}

/** Both guards every write and the connect take, in order. */
function gate(req: FastifyRequest, reply: FastifyReply) {
  return unavailable(reply) ?? ownSessionRefused(req, reply)
}

function idParam(req: FastifyRequest): number | null {
  const n = Number((req.params as { id?: string }).id)
  return Number.isInteger(n) && n > 0 ? n : null
}

function tokenDeps(): TokenDeps {
  return { k: db, registration: graphAppCredentials, seal: encryptValue, open: decryptValue }
}

async function connectionByAddress(mailbox: string): Promise<MailboxConnectionRow | null> {
  return (
    ((await db(CONNECTIONS).where({ mailbox_address: mailbox }).first()) as
      | MailboxConnectionRow
      | undefined) ?? null
  )
}

const TABLES_MISSING = {
  error: 'Connected mailboxes are not set up on this database yet (migration 601)',
  code: 'MAILBOX_TABLES_MISSING'
}

/** The origins a connect may come from and return to (this app's own on a shared deployment). */
function adminOrigins(): { base: string | null; allowed: Set<string> } {
  const appOrigin = perAppJobs() ? tenantOrigin() : null
  if (perAppJobs() && !appOrigin) return { base: null, allowed: new Set() }
  const allowed = new Set(
    (appOrigin ? [appOrigin] : [config.ADMIN_URL, config.PUBLIC_URL, ...config.APP_URLS.split(',')])
      .map((u) => u.trim())
      .filter(Boolean)
      .map((u) => {
        try {
          return new URL(u).origin
        } catch {
          return ''
        }
      })
      .filter(Boolean)
  )
  return { base: appOrigin ?? config.ADMIN_URL, allowed }
}

/** Where the sign-in lands back: an allowlisted origin's page (default /settings). */
function returnTarget(q: { returnTo?: string }): { returnTo: string } | { error: string } {
  const { base, allowed } = adminOrigins()
  if (!base) return { error: 'This app has no address to return to' }
  let returnTo = `${base}/settings`
  try {
    const parsed = new URL(q.returnTo ?? '', base)
    if (allowed.has(parsed.origin)) returnTo = `${parsed.origin}${parsed.pathname}`
  } catch {
    /* default */
  }
  return { returnTo }
}

export async function mailboxRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store')
    return payload
  })

  // ?fresh=1 asks Microsoft again whether the app token carries Mail.Read (else 10 min memo).
  app.get('/', { preHandler: requireAdmin }, async (req, reply) => {
    const off = unavailable(reply)
    if (off) return off
    const fresh = (req.query as { fresh?: string } | undefined)?.fresh === '1'
    return { data: await mailboxStatus({ fresh }) }
  })

  // Starts the delegated sign-in: a POST from the admin's own page (Origin checked, so another
  // site cannot start it), answering the Microsoft URL the page then opens after a confirm.
  app.post('/connect', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const origin = String(req.headers.origin ?? '')
    if (!origin || !adminOrigins().allowed.has(origin))
      return reply.code(403).send({
        error: 'Start the mailbox sign-in from this app’s Settings page',
        code: 'MAILBOX_ORIGIN'
      })
    const q = (req.body ?? {}) as { mailbox?: unknown; returnTo?: string; login_hint?: unknown }
    const mailbox = cleanMailboxAddress(q.mailbox)
    if (!mailbox)
      return reply
        .code(400)
        .send({ error: 'Enter the mailbox address to read', code: 'MAILBOX_ADDRESS' })
    if (!(await mailboxTablesReady(db))) return reply.code(503).send(TABLES_MISSING)
    const target = returnTarget(q)
    if ('error' in target)
      return reply.code(400).send({ error: target.error, code: 'MAILBOX_NO_ORIGIN' })
    const state = randomBytes(24).toString('base64url')
    const { verifier, challenge } = pkcePair()
    const redirectUri = `${new URL(target.returnTo).origin}/api/auth/callback`
    let url: string
    try {
      url = mailboxConnectUrl(await graphAppCredentials(), {
        state,
        challenge,
        redirectUri,
        loginHint: cleanMailboxAddress(q.login_hint)
      })
    } catch (err) {
      if (err instanceof MailboxError)
        return reply.code(err.statusCode).send({ error: err.message, code: err.code })
      throw err
    }
    req.session.mailboxConnect = {
      state,
      verifier,
      redirectUri,
      returnTo: target.returnTo,
      mailbox,
      userId: String(req.user?.id ?? '')
    }
    return { data: { url, mailbox } }
  })

  // Application permission: no sign-in, the app's own token. Checked at once; a failing check
  // is stored as the connection's last error (the card shows it), never refused — the admin may
  // still be waiting on the consent.
  app.post('/', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const b = (req.body ?? {}) as { mailbox?: unknown; auth_mode?: unknown }
    const mailbox = cleanMailboxAddress(b.mailbox)
    if (!mailbox)
      return reply
        .code(400)
        .send({ error: 'Enter the mailbox address to read', code: 'MAILBOX_ADDRESS' })
    const notAllowed = await appModeRefusalNow(db, mailbox)
    if (cleanAuthMode(b.auth_mode) === 'app' && notAllowed)
      return reply.code(403).send({ error: notAllowed, code: 'MAILBOX_NOT_ALLOWED' })
    if (cleanAuthMode(b.auth_mode) !== 'app')
      return reply.code(400).send({
        error:
          "Only auth_mode 'app' is added here; a delegated mailbox is added by signing in (Connect)",
        code: 'MAILBOX_MODE'
      })
    if (!(await mailboxTablesReady(db))) return reply.code(503).send(TABLES_MISSING)
    const id = await saveAppConnection(db, {
      mailbox,
      createdBy: req.user?.id ? String(req.user.id) : null
    })
    const check = await checkMailboxAccess(tokenDeps(), { mailbox, mode: 'app', row: null })
    if (!check.ok)
      await db(CONNECTIONS)
        .where({ id })
        .update({ last_error: check.detail.slice(0, 2000), last_error_at: new Date() })
    await logActivity({
      action: 'mailbox-connect',
      user: req.user?.id ?? null,
      collection: 'nivaro_mailbox_connections',
      item: String(id),
      comment: `Reading ${mailbox} with the app's own permission`
    })
    const row = await getConnection(db, id)
    return { data: { connection: row ? publicConnection(row) : null, check } }
  })

  // "Check access": a read-only probe in the chosen mode; Graph's refusal comes back as words.
  app.post('/check', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const b = (req.body ?? {}) as { mailbox?: unknown; auth_mode?: unknown }
    const mailbox = cleanMailboxAddress(b.mailbox)
    const mode = cleanAuthMode(b.auth_mode)
    if (!mailbox || !mode)
      return reply.code(400).send({
        error: "Send { mailbox, auth_mode: 'connected' | 'app' }",
        code: 'BAD_REQUEST'
      })
    const appRefusal = mode === 'app' ? await appModeRefusalNow(db, mailbox) : null
    if (appRefusal) return reply.code(403).send({ error: appRefusal, code: 'MAILBOX_NOT_ALLOWED' })
    const row = (await mailboxTablesReady(db)) ? await connectionByAddress(mailbox) : null
    return { data: await checkMailboxAccess(tokenDeps(), { mailbox, mode, row }) }
  })

  app.patch('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const id = idParam(req)
    const b = (req.body ?? {}) as { enabled?: unknown; auth_mode?: unknown }
    const enabled = typeof b.enabled === 'boolean' ? b.enabled : undefined
    const mode = b.auth_mode === undefined ? undefined : cleanAuthMode(b.auth_mode)
    if (id === null || mode === null || (enabled === undefined && mode === undefined))
      return reply.code(400).send({
        error: "Send { enabled?: boolean, auth_mode?: 'connected' | 'app' }",
        code: 'BAD_REQUEST'
      })
    const row = await getConnection(db, id)
    if (!row) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
    const appRefusal =
      mode === 'app' && connectionMode(row) !== 'app'
        ? await appModeRefusalNow(db, String(row.mailbox_address))
        : null
    if (appRefusal) return reply.code(403).send({ error: appRefusal, code: 'MAILBOX_NOT_ALLOWED' })
    if (enabled !== undefined) {
      await setConnectionEnabled(db, id, enabled)
      await logActivity({
        action: enabled ? 'mailbox-resume' : 'mailbox-pause',
        user: req.user?.id ?? null,
        collection: 'nivaro_mailbox_connections',
        item: String(id),
        comment: `${enabled ? 'Resumed' : 'Paused'} reading ${row.mailbox_address}`
      })
    }
    if (mode !== undefined && mode !== connectionMode(row)) {
      await setConnectionMode(db, id, mode)
      await logActivity({
        action: 'mailbox-mode',
        user: req.user?.id ?? null,
        collection: 'nivaro_mailbox_connections',
        item: String(id),
        comment: `Reading ${row.mailbox_address} ${
          mode === 'app' ? "with the app's own permission" : 'as the connected sign-in'
        }`
      })
    }
    const after = await getConnection(db, id)
    return { data: after ? publicConnection(after) : null }
  })

  // The app-permission list (env MAILBOX_APP_ALLOWLIST wins when set). Adding a mailbox widens
  // what the app reads, so every change is logged and told to every administrator.
  app.put('/app-allowlist', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const b = (req.body ?? {}) as { app_allowlist?: unknown; base?: unknown }
    let saved: Awaited<ReturnType<typeof saveAppAllowlist>>
    try {
      saved = await saveAppAllowlist(db, b.app_allowlist, { base: b.base })
    } catch (err) {
      if (err instanceof AllowlistError)
        return reply.code(err.statusCode).send({
          error: err.message,
          code: err.code,
          ...(err.invalid.length ? { invalid: err.invalid } : {})
        })
      throw err
    }
    const { before, after, state } = saved
    const added = after.filter((a) => !before.includes(a))
    const removed = before.filter((a) => !after.includes(a))
    // App-mode connections the new list no longer covers: they stop at their next read.
    const rows = (await mailboxTablesReady(db)) ? await listConnections(db) : []
    const stopsReading = rows
      .filter(
        (r) =>
          r.enabled &&
          connectionMode(r) === 'app' &&
          !after.includes(String(r.mailbox_address).toLowerCase())
      )
      .map((r) => String(r.mailbox_address))
    if (added.length || removed.length) {
      const show = (l: string[]) => (l.length ? l.join(', ') : 'none')
      await logActivity({
        action: 'mailbox-allowlist',
        user: req.user?.id ?? null,
        collection: 'nivaro_settings_overrides',
        item: instanceKey(),
        comment: `Mailboxes the app's own permission may read: ${show(before)} → ${show(after)}`,
        req
      })
      const u = req.user as { first_name?: string | null; last_name?: string | null } | undefined
      const who = [u?.first_name, u?.last_name].filter(Boolean).join(' ') || 'An administrator'
      const parts = [
        added.length ? `added ${added.join(', ')}` : '',
        removed.length ? `removed ${removed.join(', ')}` : ''
      ].filter(Boolean)
      await notifyMailboxAdmins(app, {
        subject: 'Mailboxes the app may read changed',
        message: `${who} ${parts.join(' and ')} on the list of mailboxes the app's own permission may read.${
          stopsReading.length ? ` No longer read: ${stopsReading.join(', ')}.` : ''
        }`,
        why: 'You are an administrator, and this list decides which mailboxes the app reads with its own permission.'
      }).catch(() => undefined)
    }
    return { data: { state, added, removed, stops_reading: stopsReading } }
  })

  app.post('/:id/disconnect', { preHandler: requireAdmin }, async (req, reply) => {
    const stop = gate(req, reply)
    if (stop) return stop
    const id = idParam(req)
    if (id === null) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
    const row = await getConnection(db, id)
    if (!row) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
    await deleteConnection(db, id)
    await logActivity({
      action: 'mailbox-disconnect',
      user: req.user?.id ?? null,
      collection: 'nivaro_mailbox_connections',
      item: String(id),
      comment: `Disconnected ${row.mailbox_address}`
    })
    return { data: { ok: true } }
  })
}
