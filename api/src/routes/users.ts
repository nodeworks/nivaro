import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { whereEqualsCi } from '../db/dialect/h2.js'
import { db } from '../db/index.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { readUsersFilter, UsersFilterError } from '../lib/users-filter.js'
import {
  adminRefusal,
  authenticate,
  credentialMintRefusal,
  forgetIdentityRows,
  requireAdmin
} from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { joinDefaultChannelsSoon } from '../services/chat-default-joins.js'
import { PEOPLE_CONTACT_DETAILS } from '../services/core-permissions/integrations-people-ops.js'
import { deleteDefaultsForUser } from '../services/field-defaults.js'
import { noteUsersDeactivated } from '../services/inactive-people-notice.js'
import { onCollectionTouched, publishCollectionTouched } from '../services/item-events.js'
import { ACCOUNT_KINDS, isAccountKind } from '../services/machine-accounts.js'
import { NOTIFY_CATEGORIES } from '../services/notification-channels.js'
import { pokeOps } from '../services/ops-live.js'
import {
  applyAccessCopy,
  type BulkUserAction,
  buildAccessCopyPlan,
  type CopyInclude,
  runBulkUserAction
} from '../services/people-access.js'
import {
  accessRequestOutcome,
  existingIds,
  mayRequestAccess,
  notifyAdminsOfAccessRequest,
  parseAccessRequestBody,
  planAuthorization,
  sameRequest,
  storedRequest,
  vendorOf
} from '../services/portal-access-request.js'
import { writeRevision } from '../services/revisions.js'
import { noteUserRoleChange } from '../services/security-alerts.js'
import { hasPermission } from '../services/special-permissions.js'
import { ownTeamsFacts } from '../services/teams-bot/profile.js'
import { avatarEtag, readUserCards, USER_CARD_BATCH_MAX } from '../services/user-cards.js'
import {
  buildTeamLoad,
  buildUserProfile,
  buildWorkingOn,
  computeOooExposure,
  computeUserStats
} from '../services/user-profile.js'
import { announcePrefsChanged } from '../services/user-sync.js'
import {
  FILTERABLE_USER_COLS,
  getUser,
  listUsers,
  updateUser,
  withoutCredentials
} from '../services/users.js'

// Dashboard canvas prefs (#848 follow-up): the scope pickers (zone + year)
// and the density toggle a person leaves the canvas in. Both are per-page UI
// state, not layout data, so they live in preferences beside `dashboard`
// rather than inside the layout blob itself.

/** A Revision history table column: a field, `$step`, or `child:<collection>:<id>:<field>`. */
const REVISION_COLUMN_RE = /^\$?[A-Za-z_][A-Za-z0-9_:-]{0,190}$/

export function normalizeDashboardScope(
  v: unknown
): { zone: string | number | null; year: number | null } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as { zone?: unknown; year?: unknown }
  const zone =
    o.zone === null || o.zone === undefined
      ? null
      : typeof o.zone === 'number' && Number.isFinite(o.zone)
        ? o.zone
        : typeof o.zone === 'string' && o.zone.length <= 80
          ? o.zone
          : undefined
  const y = o.year === null || o.year === undefined ? null : Number(o.year)
  const year = y === null ? null : Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : undefined
  if (zone === undefined || year === undefined) return null
  return { zone, year }
}

export function normalizeDashboardDensity(v: unknown): 'comfortable' | 'compact' | null {
  return v === 'comfortable' || v === 'compact' ? v : null
}

/**
 * The window GET /users serves, the items-service way: no limit = 25, a limit
 * of 0 or below (Directus' -1 = "all") = the cap, larger asks capped; `page`
 * (1-based) wins over `offset`. A negative TOP/OFFSET used to reach SQL
 * Server and answer 500 with the driver's text. Exported for the unit tests.
 */
export function listWindow(
  q: { limit?: string; offset?: string; page?: string },
  cap: number
): { limit: number; offset: number } {
  const asked = q.limit === undefined || q.limit === '' ? Number.NaN : Number(q.limit)
  const limit = Number.isNaN(asked)
    ? Math.min(25, cap)
    : asked > 0
      ? Math.min(Math.floor(asked), cap)
      : cap
  const page = Number(q.page)
  if (Number.isFinite(page) && page >= 1) return { limit, offset: (Math.floor(page) - 1) * limit }
  const offset = Number(q.offset ?? 0)
  return { limit, offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0 }
}

/** A nivaro_users id (uniqueidentifier) — or 'me' where a route takes it. */
export function isUserIdParam(id: unknown): boolean {
  return typeof id === 'string' && (id === 'me' || USER_ID_RE.test(id))
}
const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The checks every self-service delegation write makes (POST /me/delegate and
 * a PATCH of one's own row): a real, active other person, a real expiry, and
 * a delegate who can open the approvals they would inherit — handing them to
 * someone who sees none of them is refused unless the person confirms
 * (`acknowledge_unreachable`); seeing only some of them comes back as a warning.
 */
async function delegateWriteCheck(
  userId: string,
  body: {
    delegate_id?: unknown
    delegate_expires_at?: unknown
    is_out_of_office?: unknown
    acknowledge_unreachable?: unknown
  },
  /** Judge whether the delegate can open the inherited records (self-service). */
  opts: { reach?: boolean } = { reach: true }
): Promise<{ status: number; error: string; code?: string } | { warning: string | null }> {
  const id = body.delegate_id
  if (body.delegate_expires_at != null && body.delegate_expires_at !== '') {
    if (Number.isNaN(new Date(String(body.delegate_expires_at)).getTime()))
      return { status: 400, error: 'delegate_expires_at must be a date' }
  }
  if ('is_out_of_office' in body && typeof body.is_out_of_office !== 'boolean')
    return { status: 400, error: 'is_out_of_office must be true or false' }
  if (id == null || id === '') return { warning: null }
  if (typeof id !== 'string' || !UUID_RE.test(id))
    return { status: 400, error: 'Delegate user not found' }
  if (id.toUpperCase() === userId.toUpperCase())
    return { status: 400, error: 'Cannot delegate to yourself' }
  const delegate = (await db('nivaro_users')
    .where({ id })
    .first('id', 'status', 'first_name', 'last_name', 'email')) as
    | { status: string | null; first_name: string | null; last_name: string | null; email: string }
    | undefined
  if (!delegate) return { status: 400, error: 'Delegate user not found' }
  if (String(delegate.status ?? '').toLowerCase() === 'suspended')
    return { status: 400, error: 'That delegate is suspended' }
  if (opts.reach === false) return { warning: null }
  const { delegateReach, reachWarning } = await import('../services/delegate-visibility.js')
  const reach = await delegateReach(userId, id).catch(() => null)
  if (!reach) return { warning: null }
  const name = [delegate.first_name, delegate.last_name].filter(Boolean).join(' ') || delegate.email
  const warning = reachWarning(reach, name)
  if (warning && reach.hidden === reach.owned && body.acknowledge_unreachable !== true) {
    return { status: 409, error: warning, code: 'DELEGATE_CANNOT_SEE' }
  }
  return { warning }
}

/** A user row with no credential columns (security audit H6) — every answer and revision. */
function safeUser<T extends object>(u: T | undefined | null): T | undefined {
  return u ? (withoutCredentials(u as Record<string, unknown>) as unknown as T) : undefined
}

/** One listener per process: another replica's access-request write drops this
 *  process's kept identity rows (they live ≤ 5 s, but the request page re-reads
 *  /auth/me at once — army 8 b10 saw "Submit for Review" again after a first submit). */
let identityTouchListening = false
function listenForIdentityTouches(): void {
  if (identityTouchListening) return
  identityTouchListening = true
  onCollectionTouched((collection) => {
    if (collection === 'nivaro_users') forgetIdentityRows()
  })
}

export async function usersRoutes(app: FastifyInstance) {
  listenForIdentityTouches()
  // Every /:id below names a nivaro_users row (uniqueidentifier). A mistyped
  // or truncated id (/profile/abc) used to reach SQL Server as a conversion
  // error — a 500 carrying the driver's text. No such person = 404.
  app.addHook('preValidation', async (req, reply) => {
    const id = (req.params as { id?: unknown } | undefined)?.id
    if (id !== undefined && !isUserIdParam(id)) return reply.code(404).send({ error: 'Not found' })
  })

  // Authenticated, not admin-only: the assignee and mention pickers on every
  // record form read this list, so requireAdmin here 403'd record pages for
  // every non-admin. Non-admins get the reduced directory projection instead
  // of the full user row (see DIRECTORY_USER_COLS in services/users.ts).
  app.get('/', { preHandler: authenticate }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Unauthorized' })
    const q = req.query as {
      limit?: string
      offset?: string
      search?: string
      sort?: string
      filter?: string
      include_suspended?: string
      hidden?: string
      fields?: string
      people?: string
      page?: string
    }
    // Bracket keys (`filter[role][_eq]=…`) fold in like /items; anything the list cannot
    // apply is a 400 — never the whole directory as if filtered (army 11 Q2-6 / L6).
    let filter: Record<string, unknown> = {}
    try {
      filter = readUsersFilter(req.query as Record<string, unknown>, FILTERABLE_USER_COLS) ?? {}
    } catch (err) {
      if (err instanceof UsersFilterError)
        return reply.code(400).send({ error: err.message, code: err.code })
      throw err
    }
    // The people directory (non-admins) narrows by search only: a filter could probe
    // columns its projection withholds, so it is refused out loud, not ignored.
    if (!req.isAdmin && Object.keys(filter).length > 0)
      return reply.code(400).send({
        error: 'Only administrators can filter the people list — use search= to find someone',
        code: 'INVALID_FILTER'
      })
    const { limit, offset } = listWindow(q, req.isAdmin ? 1000 : 500)
    const result = await listUsers({
      limit,
      offset,
      search: q.search,
      sort: q.sort,
      filter,
      directory: !req.isAdmin,
      contactDetails: !req.isAdmin && (await hasPermission(req.user, PEOPLE_CONTACT_DETAILS, req)),
      // Admin management surfaces (Users page) opt back in; pickers never do.
      includeSuspended: req.isAdmin && q.include_suspended === 'true',
      hiddenOnly: req.isAdmin && q.hidden === 'only',
      peopleOnly: q.people === '1' || q.people === 'true',
      fields: q.fields
        ? q.fields
            .split(',')
            .map((f) => f.trim())
            .filter((f) => /^[a-z_]+$/.test(f))
        : undefined
    })
    // The window actually served — a capped limit is visible, not silent.
    return reply.send({ ...result, meta: { limit, offset, total: result.total } })
  })

  // #512 — why an account is suspended, from whatever wrote it (directory
  // sync, retention, offboarding, a merge, an admin edit). Admin-only: the
  // reason can name a policy or a colleague.
  app.get<{ Params: { id: string } }>(
    '/:id/suspension',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { suspensionReason } = await import('../services/account-status.js')
      const reason = await suspensionReason(req.params.id)
      return reply.send({ data: reason })
    }
  )

  // Avatar as a data URI — deliberately its own endpoint so the nvarchar(max)
  // column never rides the directory listings. Authenticated: any user may
  // see any colleague's photo (same trust level as the name beside it).
  // Lists normally get the photo from the batched card read instead (POST
  // /users/cards); this route keeps client-less hosts working. The ETag turns
  // a repeat after max-age into a body-less 304, and "no photo" is cacheable
  // too, so people without one stop costing a full answer per mount.
  app.get<{ Params: { id: string } }>(
    '/:id/avatar',
    { preHandler: authenticate },
    async (req, reply) => {
      const row = (await db('nivaro_users')
        .where({ id: req.params.id })
        .first('avatar', 'is_redacted')) as
        | { avatar: string | null; is_redacted: boolean | number | null }
        | undefined
      const avatar = !row || row.is_redacted ? null : (row.avatar ?? null)
      const etag = avatarEtag(avatar)
      // A photo is kept 30 min; "no photo" is revalidated every time (a 304 via the ETag), so
      // an upload shows at once even on hosts without a client.
      reply.header('cache-control', avatar ? 'private, max-age=1800' : 'private, no-cache')
      reply.header('etag', etag)
      const inm = req.headers['if-none-match']
      if (typeof inm === 'string' && inm.split(',').some((t) => t.trim() === etag)) {
        return reply.code(304).send()
      }
      return reply.send({ data: { avatar } })
    }
  )

  // POST /users/cards {ids} — the contact cards of up to 100 people in one
  // read, for lists that show a chip per person (a GET /:id/card each was an
  // N+1 on every list). Same reader as the single route, so the same columns
  // and redaction; unknown or malformed ids are simply absent from `data`.
  app.post('/cards', { preHandler: authenticate }, async (req, reply) => {
    const ids = (req.body as { ids?: unknown } | null)?.ids
    if (!Array.isArray(ids) || ids.some((v) => typeof v !== 'string')) {
      return reply.code(400).send({ error: 'ids must be an array of user ids' })
    }
    if (ids.length > USER_CARD_BATCH_MAX) {
      return reply
        .code(400)
        .send({ error: `At most ${USER_CARD_BATCH_MAX} ids per request`, code: 'TOO_MANY_IDS' })
    }
    return reply.send({
      data: await readUserCards(ids as string[], {
        contactDetails: await hasPermission(req.user, PEOPLE_CONTACT_DETAILS, req)
      })
    })
  })

  app.get('/:id', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id !== 'me' && !req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const userId = id === 'me' ? req.user!.id : id
    const user = await getUser(userId)
    if (!user) return reply.code(404).send({ error: 'Not found' })
    // #1804 — Ask AI memory is the person's own; an admin reading another
    // account never gets it.
    // Credentials (static token, password hash, TOTP secret, IdP subject) never leave in this
    // answer, for anyone (security audit H6); `has_static_token` says whether a token exists.
    const safe = withoutCredentials(user as unknown as Record<string, unknown>)
    if (String(userId).toUpperCase() !== String(req.user!.id).toUpperCase()) {
      const { stripAiMemory } = await import('../services/ai-memory.js')
      return reply.send({ data: stripAiMemory(safe) })
    }
    // The person's own Teams facts for Profile → Notification rules. Never shown for another
    // account: a link is the person's own business, so an admin reading someone else gets none.
    return reply.send({ data: { ...safe, ...(await ownTeamsFacts(String(userId))) } })
  })

  // GET /users/:id/card — authenticated (not admin-only); returns safe public fields for the
  // UserChip contact card including denormalised role_name and manager_name.
  // Shares its reader with POST /users/cards (services/user-cards.ts).
  app.get('/:id/card', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await readUserCards([id], {
      contactDetails: await hasPermission(req.user, PEOPLE_CONTACT_DETAILS, req)
    })
    if (!row) return reply.code(404).send({ error: 'Not found' })
    return reply.send({ data: row })
  })

  app.patch('/:id', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id !== req.user!.id && !req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    const body = req.body as Record<string, unknown>
    const allowed: string[] = req.isAdmin
      ? [
          'first_name',
          'last_name',
          'avatar',
          'title',
          'phone',
          'department',
          'company',
          'status',
          'role',
          'last_page',
          'preferences',
          'manager_id',
          'delegate_id',
          'delegate_expires_at',
          'is_out_of_office',
          'ooo_start',
          'ooo_end',
          'account_kind'
        ]
      : [
          'first_name',
          'last_name',
          'avatar',
          'title',
          'phone',
          'department',
          'last_page',
          'preferences',
          'delegate_id',
          'delegate_expires_at',
          'is_out_of_office'
        ]
    const filtered = Object.fromEntries(
      Object.entries(body).filter(([k]) => (allowed as string[]).includes(k))
    )
    // Delegation fields get the same checks POST /users/me/delegate makes —
    // on one's own row; an admin setting someone else's delegate keeps the
    // shape checks only.
    let delegateWarning: string | null = null
    if (['delegate_id', 'delegate_expires_at', 'is_out_of_office'].some((k) => k in filtered)) {
      const check = await delegateWriteCheck(
        String(id),
        { ...filtered, acknowledge_unreachable: body.acknowledge_unreachable },
        { reach: String(id).toUpperCase() === String(req.user!.id).toUpperCase() }
      )
      if ('error' in check)
        return reply.code(check.status).send({ error: check.error, code: check.code })
      delegateWarning = check.warning
      if (filtered.delegate_id === '') filtered.delegate_id = null
      if ('delegate_expires_at' in filtered)
        filtered.delegate_expires_at = filtered.delegate_expires_at
          ? new Date(String(filtered.delegate_expires_at))
          : null
    }
    if ('account_kind' in filtered) {
      const kind = filtered.account_kind
      if (kind === '' || kind === null) filtered.account_kind = null
      else if (!isAccountKind(kind)) {
        return reply
          .code(400)
          .send({ error: `account_kind must be one of ${ACCOUNT_KINDS.join(', ')}, or null` })
      }
    }
    const previousUser = safeUser(await getUser(id))
    {
      // Nivaro Hub: an account under a live offboard block is not made active again, nor given
      // a blocked email while active — judged on the row as it will be after this write
      // (services/hub/people/block.ts; updateUser checks the activation again).
      const nextStatus = String(filtered.status ?? previousUser?.status ?? '')
      const nextEmail = 'email' in filtered ? filtered.email : previousUser?.email
      const becomesActive =
        filtered.status === 'active' && String(previousUser?.status ?? '') !== 'active'
      if (previousUser && nextStatus === 'active' && (becomesActive || 'email' in filtered)) {
        const { emailOffboarded, EMAIL_OFFBOARDED } = await import(
          '../services/hub/people/block.js'
        )
        if (await emailOffboarded({ id: previousUser.id, email: nextEmail }))
          return reply.code(409).send(EMAIL_OFFBOARDED)
      }
    }
    const isSelf = String(id).toUpperCase() === String(req.user!.id).toUpperCase()
    if ('preferences' in filtered) {
      // #1804 — nobody writes notes into someone else's Ask AI prompt.
      const { guardPreferencesWrite } = await import('../services/ai-memory.js')
      const g = guardPreferencesWrite(filtered.preferences, previousUser?.preferences, isSelf)
      if ('error' in g) return reply.code(400).send({ error: g.error })
      filtered.preferences = g.value
    }
    // Credentials never ride a response or a revision (getUser strips them; this says so).
    const user = safeUser(await updateUser(id, filtered))
    // Suspended by an administrator's edit: tell the other administrators (one notice per batch).
    if (
      req.isAdmin &&
      filtered.status === 'suspended' &&
      String(previousUser?.status ?? 'active') !== 'suspended'
    )
      noteUsersDeactivated([id], { reason: 'admin', actor: req.user!.id, app })
    // Security alert (SOC 2 CC7): a role change, administrator rights especially, reaches the
    // administrators (coalesced per actor, services/security-alerts.ts).
    if ('role' in filtered)
      noteUserRoleChange({
        actor: req.user!.id,
        userId: id,
        fromRole: previousUser?.role ?? null,
        toRole: (filtered.role as string | null) ?? null
      })
    const activityId = await logActivity({
      action: 'update',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: id,
      req
    })
    if (activityId && user) {
      // Revisions are read by admins — they never carry Ask AI memory (#1804).
      const { stripAiMemory } = await import('../services/ai-memory.js')
      const userData = stripAiMemory(user) as unknown as Record<string, unknown>
      const prevData = (previousUser ? stripAiMemory(previousUser) : null) as Record<
        string,
        unknown
      > | null
      const delta = prevData
        ? Object.fromEntries(
            Object.entries(userData).filter(
              ([k, v]) => JSON.stringify(prevData[k]) !== JSON.stringify(v)
            )
          )
        : null
      await writeRevision({
        activity: activityId,
        collection: 'nivaro_users',
        item: id,
        data: userData,
        delta
      })
    }
    // The admin "Not yet authorized" list follows a status / role change (a deny, an undo, a
    // role picked by hand) — a poke to the admin topic, never who or what.
    if (req.isAdmin && ('status' in filtered || 'role' in filtered)) pokeOps('access-requests')
    if (!isSelf) {
      const { stripAiMemory } = await import('../services/ai-memory.js')
      return reply.send({ data: stripAiMemory(user) })
    }
    return reply.send({ data: user, ...(delegateWarning ? { warnings: [delegateWarning] } : {}) })
  })

  // Digest test-send (#96): build + send MY digest right now, regardless of
  // pref or delivery hour. Deferred rows are preserved — the real digest
  // still carries them. An empty digest reports honestly instead of sending
  // a blank email.
  app.post('/me/digest-test', { preHandler: authenticate }, async (req, reply) => {
    const { runDailyActionDigest } = await import('../services/daily-digest.js')
    const { sent } = await runDailyActionDigest(undefined, {
      onlyUserId: req.user!.id,
      preserveDeferred: true
    })
    await logActivity({
      action: 'digest-test-send',
      user: req.user?.id,
      comment: sent > 0 ? 'sent' : 'empty — nothing to include',
      req
    })
    return reply.send({
      data: {
        sent: sent > 0,
        note:
          sent > 0
            ? 'Check your inbox — mail test mode applies if enabled.'
            : 'Your digest would be EMPTY today (no pending updates, no open items) — nothing was sent.'
      }
    })
  })

  // ─── Self-service preferences ─────────────────────────────────────────────
  // Inactive-user report (#118): last login per active user (login events ∪
  // last_access), 90-days-quiet flagged — suspend from the existing PATCH.
  app.get('/inactive-report', { preHandler: requireAdmin }, async () => {
    const users = (await db('nivaro_users')
      .where('status', 'active')
      .where('is_redacted', 0)
      .select('id', 'first_name', 'last_name', 'email', 'last_access', 'role')) as Array<
      Record<string, unknown>
    >
    let lastLogin = new Map<string, Date>()
    try {
      const rows = (await db('nivaro_login_events')
        .select('user')
        .max({ last: 'created_at' })
        .groupBy('user')) as Array<{ user: string; last: Date }>
      lastLogin = new Map(rows.map((r) => [String(r.user).toUpperCase(), new Date(r.last)]))
    } catch {
      /* login events optional */
    }
    const now = Date.now()
    const out = users
      .map((u) => {
        const fromEvents = lastLogin.get(String(u.id).toUpperCase())
        const fromAccess = u.last_access ? new Date(u.last_access as string) : null
        const last =
          fromEvents && fromAccess
            ? fromEvents > fromAccess
              ? fromEvents
              : fromAccess
            : (fromEvents ?? fromAccess)
        const days = last ? Math.floor((now - last.getTime()) / 86400e3) : null
        return {
          id: u.id,
          name: `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email,
          email: u.email,
          last_seen: last ? last.toISOString() : null,
          days_quiet: days,
          flagged: days === null || days >= 90
        }
      })
      .sort((a, b) => (b.days_quiet ?? 9999) - (a.days_quiet ?? 9999))
    return { data: out }
  })

  // PATCH /users/me/preferences — allowlisted keys only; merges into the
  // existing preferences JSON. email_digest drives daily-vs-instant emails
  // (see applyDigestDeferral in services/mail.ts + the daily-action-digest cron).
  // GET /users/me/stats — personal week-by-week activity (#201): workflow
  // transitions I made, tasks I completed, records I created, over the last 8
  // weeks, plus a consecutive-active-day streak. Own data only — no admin gate.
  app.get('/me/stats', { preHandler: authenticate }, async (req, reply) => {
    return reply.send({ data: await computeUserStats(req.user!.id) })
  })

  // The same rhythm for someone else — an admin reading a colleague's page.
  app.get<{ Params: { id: string } }>(
    '/:id/stats',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id === 'me' ? req.user!.id : req.params.id
      const self = String(id).toUpperCase() === String(req.user!.id).toUpperCase()
      if (!self && !req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
      return reply.send({ data: await computeUserStats(id) })
    }
  )

  // GET /users/:id/working-on — the open records they own, as the VIEWER may
  // read them (a colleague sees only collections their role can read).
  app.get<{ Params: { id: string } }>(
    '/:id/working-on',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id === 'me' ? req.user!.id : req.params.id
      // The card shows 30; its filters, sort and CSV (#638) ask for the lot.
      const limit = Math.min(
        1000,
        Math.max(1, Number((req.query as { limit?: string }).limit) || 30)
      )
      const data = await buildWorkingOn(
        id,
        {
          id: req.user!.id,
          isAdmin: !!req.isAdmin,
          role: (req.user as { role?: string | null } | undefined)?.role ?? null,
          ...(req.user as object)
        } as never,
        limit
      )
      return reply.send({ data })
    }
  )

  // #637 — copy role, scopes and teams from one person onto another (admin).
  // dry_run (default) answers the plan; the real run rebuilds it server-side
  // so a stale plan in the browser can never be what gets written.
  app.post<{
    Params: { id: string }
    Body: { from?: string; include?: CopyInclude; dry_run?: boolean }
  }>('/:id/copy-access', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body ?? {}
    if (!b.from) return reply.code(400).send({ error: 'from is required' })
    const include: CopyInclude = {
      role: b.include?.role !== false,
      scopes: b.include?.scopes !== false,
      teams: b.include?.teams !== false
    }
    try {
      const plan =
        b.dry_run === false
          ? await applyAccessCopy(req.params.id, b.from, include, req.user!.id)
          : await buildAccessCopyPlan(req.params.id, b.from, include)
      return reply.send({ data: { ...plan, applied: b.dry_run === false } })
    } catch (err) {
      const e = err as Error & { statusCode?: number }
      return reply.code(e.statusCode ?? 500).send({ error: e.message })
    }
  })

  // #641 — the Users list's bulk bar: role, suspend / reactivate, delegate,
  // add to team. One result per person; each change is its own activity row.
  app.post<{ Body: { ids?: unknown } & Record<string, unknown> }>(
    '/bulk',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const b = req.body ?? {}
      const ids = Array.isArray(b.ids)
        ? b.ids.filter((v): v is string => typeof v === 'string' && v !== '')
        : []
      if (ids.length === 0) return reply.code(400).send({ error: 'ids is required' })
      if (ids.length > 500) return reply.code(400).send({ error: 'At most 500 people at a time' })
      let action: BulkUserAction
      switch (b.action) {
        case 'set_role':
          if (typeof b.role_id !== 'string' || !b.role_id)
            return reply.code(400).send({ error: 'role_id is required' })
          action = { action: 'set_role', role_id: b.role_id }
          break
        case 'suspend':
        case 'activate':
          action = { action: b.action }
          break
        case 'set_delegate':
          action = {
            action: 'set_delegate',
            delegate_id: typeof b.delegate_id === 'string' && b.delegate_id ? b.delegate_id : null,
            expires_at: typeof b.expires_at === 'string' && b.expires_at ? b.expires_at : null
          }
          break
        case 'add_to_team': {
          const teamId = Number(b.team_id)
          if (!Number.isFinite(teamId) || teamId <= 0)
            return reply.code(400).send({ error: 'team_id is required' })
          action = { action: 'add_to_team', team_id: teamId }
          break
        }
        default:
          return reply.code(400).send({
            error: 'action must be set_role, suspend, activate, set_delegate or add_to_team'
          })
      }
      try {
        return reply.send({ data: await runBulkUserAction(ids, action, req.user!.id) })
      } catch (err) {
        const e = err as Error & { statusCode?: number }
        return reply.code(e.statusCode ?? 500).send({ error: e.message })
      }
    }
  )

  // Role dashboard defaults, the people side (admin): per role, how many
  // people saved their own layout; and a reset that clears those layouts so
  // the published role default shows again. Static paths — they must stay
  // ahead of the /:id routes that share the prefix.
  app.get('/dashboard-layouts/summary', { preHandler: requireAdmin }, async (_req, reply) => {
    const { dashboardLayoutSummary } = await import('../services/dashboard-role-reset.js')
    return reply.send({ data: await dashboardLayoutSummary() })
  })
  app.post<{ Body: { role_ids?: unknown } }>(
    '/dashboard-layouts/reset',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const ids = Array.isArray(req.body?.role_ids)
        ? req.body.role_ids.filter((v): v is string => typeof v === 'string' && v !== '')
        : []
      if (ids.length === 0) return reply.code(400).send({ error: 'role_ids is required' })
      const { resetDashboardLayouts } = await import('../services/dashboard-role-reset.js')
      return reply.send({ data: await resetDashboardLayouts(ids, req.user!.id) })
    }
  )

  // GET /users/:id/team-load — a manager's direct reports with what waits on
  // each (open records, past/near SLA, out-of-office and cover), counted as
  // the VIEWER may read — the Working on rule, one row per report.
  app.get<{ Params: { id: string } }>(
    '/:id/team-load',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id === 'me' ? req.user!.id : req.params.id
      // Admins may view any team (#1033): ?team=<nivaro_user_groups id>.
      const teamId = (req.query as { team?: string } | undefined)?.team
      let memberIds: string[] | undefined
      if (teamId) {
        if (!req.isAdmin) return reply.code(403).send({ error: 'Only admins can view a team' })
        memberIds = (
          (await db('nivaro_user_group_members')
            .where('group_id', teamId)
            .select('user')
            .catch(() => [])) as Array<{ user: string }>
        ).map((m) => String(m.user))
      }
      const data = await buildTeamLoad(
        id,
        {
          id: req.user!.id,
          isAdmin: !!req.isAdmin,
          role: (req.user as { role?: string | null } | undefined)?.role ?? null,
          ...(req.user as object)
        } as never,
        50,
        { memberIds }
      )
      // #1394 — who on the team is stuck right now (at the keyboard, same
      // route, nothing saved for ten minutes): their own manager or an admin.
      const mayKnow = !!req.isAdmin || String(id).toUpperCase() === req.user!.id.toUpperCase()
      const { stuckForPeople } = await import('../services/presence-stuck.js')
      const stuck = mayKnow
        ? await stuckForPeople(
            data.reports.map((r) => r.id),
            req.user!.id
          )
        : new Map()
      return reply.send({
        data: {
          ...data,
          reports: data.reports.map((r) => ({
            ...r,
            stuck_now: stuck.get(String(r.id).toUpperCase()) ?? null
          })),
          stuck_now_count: stuck.size
        }
      })
    }
  )

  // GET /users/:id/ooo-exposure — self or admin: what goes uncovered if they
  // are out with no delegate (the own-profile card asks /users/me/…).
  app.get<{ Params: { id: string } }>(
    '/:id/ooo-exposure',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id === 'me' ? req.user!.id : req.params.id
      const self = String(id).toUpperCase() === String(req.user!.id).toUpperCase()
      if (!self && !req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
      return reply.send({ data: await computeOooExposure(id) })
    }
  )

  // GET /users/:id/profile — the people page. One payload for every host:
  // what any colleague may know rides the top level, `admin` carries what
  // only an admin may see (null for everyone else). 'me' works too.
  app.get<{ Params: { id: string } }>(
    '/:id/profile',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id === 'me' ? req.user!.id : req.params.id
      const profile = await buildUserProfile(id, { id: req.user!.id, isAdmin: !!req.isAdmin }, app)
      if (!profile) return reply.code(404).send({ error: 'Not found' })
      return reply.send({ data: profile })
    }
  )

  // POST /users/:id/authorize {role, zones?, all_zones?, dimension?} — approve an
  // access request in ONE call (army6 L45): the zone limit and the role land
  // together in one transaction, so a half-applied approval (role granted, zone
  // limit lost) cannot happen. With no zones, "every zone" must be asked for.
  app.post<{ Params: { id: string } }>(
    '/:id/authorize',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { id } = req.params
      if (!UUID_RE.test(id))
        return reply.code(400).send({ error: 'Not a user id', code: 'INVALID_USER_ID' })
      const plan = planAuthorization(req.body)
      if (!plan.ok) return reply.code(400).send({ error: plan.error, code: plan.code })
      const role = await db('nivaro_roles').where({ id: plan.role }).first('id')
      if (!role)
        return reply.code(400).send({ error: 'That role no longer exists.', code: 'ROLE_UNKNOWN' })
      const previousUser = safeUser(await getUser(id))
      if (!previousUser) return reply.code(404).send({ error: 'Not found' })
      {
        // Nivaro Hub: authorizing makes the account active — never one under a live offboard
        // block (services/hub/people/block.ts, Hub mode only).
        const { emailOffboarded, EMAIL_OFFBOARDED } = await import(
          '../services/hub/people/block.js'
        )
        if (await emailOffboarded({ id: previousUser.id, email: previousUser.email }))
          return reply.code(409).send(EMAIL_OFFBOARDED)
      }
      const { bustUserScopeCache, listScopeDimensions } = await import('../services/user-scopes.js')
      const dims = await listScopeDimensions(false)
      const asked = (req.body as { dimension?: unknown } | null)?.dimension
      const dim =
        (typeof asked === 'string' ? dims.find((d) => d.name === asked) : null) ??
        dims.find((d) => d.target_collection === 'divisions') ??
        null
      if (plan.zones !== 'all' && !dim)
        return reply.code(400).send({
          error: 'Zone limits are not set up on this instance.',
          code: 'NO_ZONE_DIMENSION'
        })
      const zones =
        plan.zones === 'all' ? null : await existingIds(dim!.target_collection, plan.zones)
      if (zones && zones.length === 0)
        return reply.code(400).send({ error: 'None of those zones exist.', code: 'ZONES_UNKNOWN' })

      await db.transaction(async (trx) => {
        if (dim) {
          const where = { user: id, dimension: dim.name, mode: 'restrict' }
          const existing = await trx('nivaro_user_scopes').where(where).first('id')
          if (zones === null) {
            // Every zone was asked for explicitly: no limit row stays behind.
            if (existing) await trx('nivaro_user_scopes').where({ id: existing.id }).del()
          } else if (existing) {
            await trx('nivaro_user_scopes')
              .where({ id: existing.id })
              .update({ values: JSON.stringify(zones), updated_at: new Date() })
          } else {
            await trx('nivaro_user_scopes').insert({
              ...where,
              values: JSON.stringify(zones),
              updated_at: new Date()
            })
          }
        }
        await trx('nivaro_users')
          .where({ id })
          .update({ role: role.id, status: 'active', updated_at: new Date() })
      })
      bustUserScopeCache(id)
      void joinDefaultChannelsSoon([id], 'authorized')
      noteUserRoleChange({
        actor: req.user!.id,
        userId: id,
        fromRole: previousUser.role ?? null,
        toRole: role.id
      })
      pokeOps('access-requests')

      const user = safeUser(await getUser(id))
      const activityId = await logActivity({
        action: 'update',
        user: req.user!.id,
        collection: 'nivaro_users',
        item: id,
        comment:
          zones === null
            ? 'authorized: every zone'
            : `authorized: ${zones.length} zone${zones.length === 1 ? '' : 's'}`,
        req
      })
      if (activityId && user) {
        const { stripAiMemory } = await import('../services/ai-memory.js')
        const userData = stripAiMemory(user) as unknown as Record<string, unknown>
        const prevData = stripAiMemory(previousUser) as unknown as Record<string, unknown>
        await writeRevision({
          activity: activityId,
          collection: 'nivaro_users',
          item: id,
          data: userData,
          delta: Object.fromEntries(
            Object.entries(userData).filter(
              ([k, v]) => JSON.stringify(prevData[k]) !== JSON.stringify(v)
            )
          )
        })
      }
      return reply.send({
        data: {
          authorized: true,
          role: role.id,
          zones: zones ?? 'all',
          dimension: dim?.name ?? null
        }
      })
    }
  )

  // POST /users/access-requests/remind (admin) — tell every admin again, email included, about
  // each person still waiting in the access-request role (Needs Authorization) with a stored
  // request (Rob 2026-11-10: the requests filed before admins were emailed). ?dry_run=1 lists
  // who would be sent without sending.
  app.post('/access-requests/remind', { preHandler: requireAdmin }, async (req, reply) => {
    const dry = ['1', 'true'].includes(String((req.query as { dry_run?: string }).dry_run ?? ''))
    const settings = (await db('nivaro_settings')
      .first('access_request_role')
      .catch(() => null)) as { access_request_role?: string | null } | null
    if (!settings?.access_request_role)
      return reply.code(409).send({ error: 'No access-request role is set' })
    const waiting = (await db('nivaro_users')
      .where({ role: settings.access_request_role })
      .where((qb) => void qb.where('status', 'active').orWhereNull('status'))
      .select('id', 'first_name', 'last_name', 'email', 'preferences')) as Array<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string | null
      preferences: unknown
    }>
    const out: Array<{ id: string; name: string; notified: number | null }> = []
    for (const u of waiting) {
      let prefs: Record<string, unknown> = {}
      try {
        prefs =
          typeof u.preferences === 'string'
            ? (JSON.parse(u.preferences) as Record<string, unknown>)
            : ((u.preferences as Record<string, unknown>) ?? {})
      } catch {
        prefs = {}
      }
      const request = storedRequest(prefs)
      if (!request) continue
      const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || 'Someone'
      const notified = dry
        ? null
        : await notifyAdminsOfAccessRequest(app, { id: String(u.id), name }, request).catch(() => 0)
      out.push({ id: String(u.id), name, notified })
    }
    if (!dry && out.length)
      await logActivity({
        action: 'access-request-remind',
        user: req.user!.id,
        collection: 'nivaro_users',
        comment: `admins re-told about ${out.length} waiting access request(s)`,
        req
      })
    return reply.send({ data: { dry_run: dry, waiting: out } })
  })

  // POST /users/me/access-request — a provisional account (the role
  // nivaro_settings.new_user_role hands to a first sign-in) submits why it
  // needs access. The request lives in preferences.access_request (what the
  // admin Users page reads), and the account moves to
  // nivaro_settings.access_request_role so it queues for review. Only an
  // account still on the new-user role (or with no role at all) is moved —
  // a resubmit, or a real user, never changes role here; admins never move.
  app.post('/me/access-request', { preHandler: authenticate }, async (req, reply) => {
    const me = req.user!.id
    const row = await db('nivaro_users').where({ id: me }).first('preferences', 'role')
    const settings = (await db('nivaro_settings')
      .first('new_user_role', 'access_request_role')
      .catch(() => null)) as {
      new_user_role?: string | null
      access_request_role?: string | null
    } | null
    const currentRole = row?.role ? String(row.role).toUpperCase() : null
    const startRole = settings?.new_user_role ? String(settings.new_user_role).toUpperCase() : null
    const nextRole = settings?.access_request_role
      ? String(settings.access_request_role).toUpperCase()
      : null
    // army9 b10: only someone still waiting for access files a request — an
    // authorized account used to store one nobody lists and notify every admin.
    if (!mayRequestAccess(currentRole, startRole, nextRole, !!req.isAdmin))
      return reply.code(409).send({
        error: 'Your account already has access, so there is nothing to request.',
        code: 'NOT_PENDING'
      })
    const parsed = parseAccessRequestBody(req.body)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error, code: parsed.code })
    // Only ids that exist are stored: an approval writes them straight into
    // the person's scope values.
    const asked = parsed.value
    const divisions = await existingIds('divisions', asked.divisions)
    // army6 L46: the vendor's name is read by id here, never taken from the body.
    const vendor = await vendorOf(asked.vendor)
    const next = {
      ...asked,
      divisions,
      vendor: vendor ? asked.vendor : null,
      vendor_name: vendor?.name ?? null
    }

    const prefs =
      typeof row?.preferences === 'string'
        ? (JSON.parse(row.preferences) as Record<string, unknown>)
        : ((row?.preferences as Record<string, unknown>) ?? {})
    const prev = storedRequest(prefs)
    const changed = !sameRequest(prev, next)
    const access_request = {
      ...next,
      // An unchanged resend keeps its place in the queue.
      submitted_at: !changed && prev?.submitted_at ? prev.submitted_at : new Date().toISOString()
    }
    const patch: Record<string, unknown> = {}
    if (changed) patch.preferences = JSON.stringify({ ...prefs, access_request })

    let roleChanged = false
    if (
      nextRole &&
      !req.isAdmin &&
      nextRole !== currentRole &&
      (currentRole === null || (startRole !== null && currentRole === startRole))
    ) {
      const target = await db('nivaro_roles').where({ id: nextRole }).first('id', 'admin_access')
      if (target && !target.admin_access) {
        patch.role = target.id
        roleChanged = true
      }
    }

    const outcome = accessRequestOutcome(prev, changed, roleChanged)
    // Nothing new: no write, no activity row, nobody told again.
    if (!outcome.write)
      return reply.send({ data: { access_request, role_changed: false, unchanged: true } })

    await db('nivaro_users').where({ id: me }).update(patch)
    if (roleChanged) void joinDefaultChannelsSoon([me], 'access requested')
    // This process forgot the row on the write; the other replicas hear it now, so the
    // request page's own re-read of /auth/me sees the new role + request wherever it lands.
    publishCollectionTouched('nivaro_users')
    await logActivity({
      action: 'access-request',
      user: me,
      collection: 'nivaro_users',
      item: me,
      comment: outcome.comment,
      req
    })
    let notified = 0
    if (outcome.notify) {
      const name =
        [req.user?.first_name, req.user?.last_name].filter(Boolean).join(' ') ||
        req.user?.email ||
        'Someone'
      notified = await notifyAdminsOfAccessRequest(
        app,
        { id: String(me), name },
        access_request
      ).catch(() => 0)
    }
    // Admins with the "Not yet authorized" list open see the new request arrive (behind a pill).
    pokeOps('access-requests')
    return reply.send({ data: { access_request, role_changed: roleChanged, notified } })
  })

  app.patch('/me/preferences', { preHandler: authenticate }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const patch: Record<string, unknown> = {}
    if ('email_digest' in body) {
      if (!['instant', 'daily'].includes(String(body.email_digest))) {
        return reply.code(400).send({ error: "email_digest must be 'instant' or 'daily'" })
      }
      patch.email_digest = body.email_digest
    }
    if ('link_app' in body) {
      // Which app email links open in — null/'auto' = role rule (app-links.ts).
      const v = body.link_app == null || body.link_app === 'auto' ? null : String(body.link_app)
      if (v !== null && !['portal', 'admin'].includes(v)) {
        return reply.code(400).send({ error: "link_app must be 'portal', 'admin' or 'auto'" })
      }
      patch.link_app = v
      const { bustAppCache } = await import('../services/app-links.js')
      bustAppCache(req.user!.id)
    }
    if ('digest_hour' in body) {
      // Which hour the daily digest lands (#75), in the person's own
      // preferences.timezone, else America/New_York (#117, daily-digest.ts).
      const h = Number(body.digest_hour)
      if (!Number.isInteger(h) || h < 0 || h > 23) {
        return reply.code(400).send({ error: 'digest_hour must be 0-23' })
      }
      patch.digest_hour = h
    }
    if ('nav_favorite_groups' in body) {
      // The ORDER of the reader's favorite groups, and the place an empty group
      // lives while it is being filled. Names are labels, never ids.
      const raw = Array.isArray(body.nav_favorite_groups) ? body.nav_favorite_groups : null
      if (!raw) return reply.code(400).send({ error: 'nav_favorite_groups must be an array' })
      const groups: string[] = []
      for (const g of raw) {
        const name = String(g ?? '')
          .trim()
          .slice(0, 40)
        if (name && !groups.includes(name)) groups.push(name)
      }
      patch.nav_favorite_groups = groups.slice(0, 20)
    }
    if ('nav_favorites' in body) {
      // Sidebar shortcuts. Validated rather than trusted: this is rendered as
      // navigation, so a path must be an in-app absolute route — never an
      // external or javascript: target — and the list is capped so a preference
      // blob cannot grow without bound. `group` files a favorite under one of
      // nav_favorite_groups; an unknown group reads as ungrouped on the client.
      const raw = Array.isArray(body.nav_favorites) ? body.nav_favorites : null
      if (!raw) return reply.code(400).send({ error: 'nav_favorites must be an array' })
      const clean = raw
        .filter((f): f is { label?: unknown; path?: unknown } => !!f && typeof f === 'object')
        .map((f) => {
          const group = String((f as { group?: unknown }).group ?? '')
            .trim()
            .slice(0, 40)
          return {
            label: String((f as { label?: unknown }).label ?? '')
              .trim()
              .slice(0, 60),
            path: String((f as { path?: unknown }).path ?? '')
              .trim()
              .slice(0, 500),
            ...(group ? { group } : {})
          }
        })
        .filter((f) => f.label !== '' && /^\/(?!\/)/.test(f.path))
        .slice(0, 60)
      patch.nav_favorites = clean
    }
    if ('nav_layout' in body) {
      // #3227 — the person's own sidebar arrangement (pin / hide / order inside
      // the nav map's categories). null = back to their role's starter. Only
      // rearranges pages the nav map already has; the client applies it after
      // the role's ui_permissions filter.
      const { normalizeNavLayout } = await import('../services/nav-layout.js')
      const n = normalizeNavLayout(body.nav_layout)
      if (n.error) return reply.code(400).send({ error: n.error })
      patch.nav_layout = n.layout
    }
    if ('theme_accent' in body) {
      // #83 — one of the instance's approved accents, or null/'brand' for the
      // instance colour. Validated against the live palette so a stale key
      // (an accent the admin removed) cannot be saved.
      const raw = body.theme_accent
      if (raw == null || raw === '' || raw === 'brand') {
        patch.theme_accent = null
      } else {
        const { listThemeAccents } = await import('../services/theme-accents.js')
        const allowed = (await listThemeAccents()).map((a) => a.key)
        if (typeof raw !== 'string' || !allowed.includes(raw)) {
          return reply
            .code(400)
            .send({ error: `theme_accent must be one of: ${allowed.join(', ')}` })
        }
        patch.theme_accent = raw
      }
    }
    if ('dashboard' in body) {
      // #848 — the person's home-page arrangement (items on a 12-column grid,
      // sections one level deep, figure tiles). null = back to the role's
      // published default. Validated so only a drawable layout is stored.
      if (body.dashboard === null) {
        patch.dashboard = null
      } else {
        const { normalizeDashboardLayout } = await import('../services/dashboard-layout.js')
        const n = normalizeDashboardLayout(body.dashboard)
        if (n.error) return reply.code(400).send({ error: `dashboard: ${n.error}` })
        patch.dashboard = n.layout
      }
    }
    if ('dashboard_scope' in body) {
      // The canvas's zone/year scope chips — per-person, distinct from the
      // layout itself so switching scope never touches the saved arrangement.
      if (body.dashboard_scope === null) patch.dashboard_scope = null
      else {
        const s = normalizeDashboardScope(body.dashboard_scope)
        if (!s) return reply.code(400).send({ error: 'dashboard_scope must be {zone, year}' })
        patch.dashboard_scope = s
      }
    }
    if ('dashboard_density' in body) {
      const d = normalizeDashboardDensity(body.dashboard_density)
      if (!d)
        return reply.code(400).send({ error: 'dashboard_density must be comfortable or compact' })
      patch.dashboard_density = d
    }
    if ('notification_sound' in body) {
      // #684 — client-side sound when an in-app notification or a direct
      // message lands: 'off' | 'subtle' | 'chime'. An older profile card sent
      // {enabled, volume}; read that as on/off rather than refusing it (a second
      // handler for the same key used to refuse the string form, so neither
      // control could ever save).
      const raw = body.notification_sound
      let value: string | null
      if (raw === null) value = null
      else if (typeof raw === 'string') value = raw
      else if (raw && typeof raw === 'object' && !Array.isArray(raw))
        value = (raw as { enabled?: unknown }).enabled === true ? 'subtle' : 'off'
      else value = '__invalid__'
      if (value !== null && !['off', 'subtle', 'chime'].includes(value)) {
        return reply
          .code(400)
          .send({ error: "notification_sound must be 'off', 'subtle' or 'chime'" })
      }
      patch.notification_sound = value
    }
    if ('notification_sounds' in body) {
      // #2385 — per-category sound on top of the global one: {category:
      // 'off'|'subtle'|'chime'}. A category with no entry follows the global.
      const raw = body.notification_sounds
      if (raw === null) patch.notification_sounds = null
      else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const out: Record<string, string> = {}
        for (const cat of NOTIFY_CATEGORIES) {
          const v = (raw as Record<string, unknown>)[cat]
          if (v === undefined || v === null) continue
          if (typeof v !== 'string' || !['off', 'subtle', 'chime'].includes(v))
            return reply
              .code(400)
              .send({ error: "notification_sounds values must be 'off', 'subtle' or 'chime'" })
          out[cat] = v
        }
        patch.notification_sounds = out
      } else {
        return reply.code(400).send({ error: 'notification_sounds must be an object or null' })
      }
    }
    if ('urgent_sound' in body) {
      // Round 9 #14 — one short chime when urgent work lands on this person (off by default;
      // never while Live updates are Off, in quiet hours, do not disturb or focus mode).
      const v = body.urgent_sound
      if (v !== null && typeof v !== 'boolean')
        return reply.code(400).send({ error: 'urgent_sound must be true, false or null' })
      patch.urgent_sound = v === true ? true : null
    }
    if ('notification_cleanup_days' in body) {
      // #2406 — archive read notifications older than N days automatically.
      const n = body.notification_cleanup_days
      if (n === null) patch.notification_cleanup_days = null
      else if (Number.isInteger(n) && (n as number) >= 7 && (n as number) <= 365)
        patch.notification_cleanup_days = n
      else return reply.code(400).send({ error: 'notification_cleanup_days must be 7–365 or null' })
    }
    if ('notification_prefs' in body) {
      // Quiet hours + per-category channel matrix (see notification-channels).
      const raw = body.notification_prefs
      if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
        return reply.code(400).send({ error: 'notification_prefs must be an object or null' })
      }
      if (raw === null) {
        patch.notification_prefs = null
      } else {
        // Quiet hours + per-category channel matrix + unread escalation. The one sanitizer
        // keeps ABSENCE (#3077): a value the person never set keeps following their role's
        // defaults; '' quiet hours / 0 minutes are explicit "none" over a role default.
        const { sanitizeNotifyRules } = await import('../services/notification-layers.js')
        patch.notification_prefs = sanitizeNotifyRules(raw)
      }
      const { bustNotifyPrefsCache } = await import('../services/notification-channels.js')
      bustNotifyPrefsCache(req.user!.id)
    }
    if ('form_tour_done' in body || 'form_tours_reset' in body) {
      // #3192 — first-use form tours: the layout id of a form whose tour the person has
      // finished or dismissed joins preferences.form_tours_done (read from the stored row
      // so two tabs never drop each other's ids). form_tours_reset: true clears the list.
      const { appendFormTourDone } = await import('../services/form-tours.js')
      if (body.form_tours_reset === true) patch.form_tours_done = null
      else {
        const row = await db('nivaro_users').where({ id: req.user!.id }).first('preferences')
        let prefs: Record<string, unknown> = {}
        try {
          prefs =
            typeof row?.preferences === 'string'
              ? JSON.parse(row.preferences)
              : ((row?.preferences as Record<string, unknown>) ?? {})
        } catch {
          prefs = {}
        }
        const next = appendFormTourDone(prefs.form_tours_done, body.form_tour_done)
        if (!next) return reply.code(400).send({ error: 'form_tour_done must be a layout id' })
        patch.form_tours_done = next
      }
    }
    if ('onboarding_done' in body) {
      // First-login checklist (#134): the personal setup card dismisses once.
      patch.onboarding_done = body.onboarding_done === true
    }
    if ('auto_watch' in body) {
      // Auto-watch rules (#400): {created, commented, transitioned} booleans.
      const raw = body.auto_watch
      if (raw === null) patch.auto_watch = null
      else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const aw = raw as Record<string, unknown>
        patch.auto_watch = {
          created: aw.created === true,
          commented: aw.commented === true,
          transitioned: aw.transitioned === true
        }
      } else {
        return reply.code(400).send({ error: 'auto_watch must be an object or null' })
      }
    }
    if ('digest_layout' in body) {
      // Digest layout (#366): compact = section counts only.
      if (!['detailed', 'compact'].includes(String(body.digest_layout))) {
        return reply.code(400).send({ error: "digest_layout must be 'detailed' or 'compact'" })
      }
      patch.digest_layout = body.digest_layout
    }
    if ('time_display' in body) {
      // Timestamp display pref (#229): relative ("3h ago") vs exact.
      if (!['relative', 'exact'].includes(String(body.time_display))) {
        return reply.code(400).send({ error: "time_display must be 'relative' or 'exact'" })
      }
      patch.time_display = body.time_display
    }
    if ('number_format' in body) {
      // Number format (#230) + compact toggle (#411).
      const raw = body.number_format
      if (raw === null) patch.number_format = null
      else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const nf = raw as { locale?: unknown; compact?: unknown }
        patch.number_format = {
          locale: typeof nf.locale === 'string' ? nf.locale.slice(0, 20) : undefined,
          compact: nf.compact === true
        }
      } else {
        return reply.code(400).send({ error: 'number_format must be an object or null' })
      }
    }
    if ('tab_count' in body) {
      // Waiting-on-you count in the browser tab title and icon (realtime round 2, #20).
      if (!['on', 'off'].includes(String(body.tab_count))) {
        return reply.code(400).send({ error: "tab_count must be 'on' or 'off'" })
      }
      patch.tab_count = body.tab_count
    }
    if ('live_announce' in body) {
      // Screen-reader notices of live changes (#22): full / brief / off.
      if (!['full', 'brief', 'off'].includes(String(body.live_announce))) {
        return reply.code(400).send({ error: 'live_announce must be full, brief or off' })
      }
      patch.live_announce = body.live_announce
    }
    if ('live_mode' in body) {
      // Live updates (realtime round 3, item 24): calm / normal / off; null = the role's default.
      const v = body.live_mode
      if (v !== null && !['calm', 'normal', 'off'].includes(String(v))) {
        return reply.code(400).send({ error: 'live_mode must be calm, normal, off or null' })
      }
      patch.live_mode = v
    }
    if ('week_start' in body) {
      if (!['mon', 'sun'].includes(String(body.week_start))) {
        return reply.code(400).send({ error: "week_start must be 'mon' or 'sun'" })
      }
      patch.week_start = body.week_start
    }
    if ('font_size' in body) {
      if (!['small', 'default', 'large'].includes(String(body.font_size))) {
        return reply.code(400).send({ error: 'font_size must be small/default/large' })
      }
      patch.font_size = body.font_size
    }
    if ('theme' in body) {
      // rt4 #19 — light / dark / system follows the person to every browser and device
      // (null = no pick yet: each device keeps its own).
      const v = body.theme
      if (v !== null && v !== 'light' && v !== 'dark' && v !== 'system')
        return reply.code(400).send({ error: "theme must be 'light', 'dark', 'system' or null" })
      patch.theme = v
    }
    if ('admin_theme' in body) {
      // The admin's own theme (2026-11-18): the admin and a frontend app (efp-new keeps
      // `theme`) are separate apps, so a pick in one must not flip the other. Follows the
      // person between devices like `theme`.
      const v = body.admin_theme
      if (v !== null && v !== 'light' && v !== 'dark' && v !== 'system')
        return reply
          .code(400)
          .send({ error: "admin_theme must be 'light', 'dark', 'system' or null" })
      patch.admin_theme = v
    }
    if ('table_density' in body) {
      // rt4 #19 — row density of every list and table (the Compact / Comfortable toggle).
      const v = body.table_density
      if (v !== null && v !== 'compact' && v !== 'comfortable')
        return reply
          .code(400)
          .send({ error: "table_density must be 'compact', 'comfortable' or null" })
      patch.table_density = v
    }
    if ('timezone' in body) {
      // Per-user display timezone (#31). null = browser default.
      const tz = body.timezone
      if (tz !== null && typeof tz !== 'string') {
        return reply.code(400).send({ error: 'timezone must be an IANA zone string or null' })
      }
      if (typeof tz === 'string') {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz })
        } catch {
          return reply.code(400).send({ error: `Unknown timezone "${tz}"` })
        }
        patch.timezone = tz
      } else {
        patch.timezone = null
      }
    }
    if ('browser_timezone' in body) {
      // The zone the browser reported at sign-in (#2484) — the fallback for a DM's
      // local-time hint when the person never chose a profile zone.
      const tz = body.browser_timezone
      if (tz !== null && typeof tz !== 'string') {
        return reply
          .code(400)
          .send({ error: 'browser_timezone must be an IANA zone string or null' })
      }
      if (typeof tz === 'string') {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz })
        } catch {
          return reply.code(400).send({ error: `Unknown timezone "${tz}"` })
        }
      }
      patch.browser_timezone = tz
    }
    if ('working_hours' in body) {
      // Local working hours (#2484): `{ start: 'HH:MM', end: 'HH:MM' }`; null = the default 08:00-18:00 on weekdays.
      const wh = body.working_hours as { start?: unknown; end?: unknown } | null
      const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/
      if (wh === null) {
        patch.working_hours = null
      } else if (
        !wh ||
        typeof wh !== 'object' ||
        !hhmm.test(String(wh.start)) ||
        !hhmm.test(String(wh.end)) ||
        String(wh.start) >= String(wh.end)
      ) {
        return reply
          .code(400)
          .send({ error: "working_hours must be { start: 'HH:MM', end: 'HH:MM' } or null" })
      } else {
        patch.working_hours = { start: String(wh.start), end: String(wh.end) }
      }
    }
    if ('custom_status' in body) {
      // Presence status (#33): free text + emoji beside the idle state,
      // self-clearing at expires_at. null clears immediately.
      const raw = body.custom_status
      if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
        return reply.code(400).send({ error: 'custom_status must be an object or null' })
      }
      if (raw === null) {
        patch.custom_status = null
      } else {
        const cs = raw as Record<string, unknown>
        const text = String(cs.text ?? '')
          .trim()
          .slice(0, 100)
        if (!text) return reply.code(400).send({ error: 'custom_status.text is required' })
        let expires: string | null = null
        if (cs.expires_at != null) {
          const d = new Date(String(cs.expires_at))
          if (Number.isNaN(d.getTime())) {
            return reply.code(400).send({ error: 'custom_status.expires_at must be a timestamp' })
          }
          expires = d.toISOString()
        }
        patch.custom_status = {
          text,
          emoji: String(cs.emoji ?? '').slice(0, 8) || null,
          expires_at: expires
        }
      }
    }
    if ('presence_override' in body) {
      // "Appear away": presence reports this person as away whatever their
      // activity, until switched off or until `until`. null = back to normal.
      const raw = body.presence_override
      if (raw === null) {
        patch.presence_override = null
      } else if (typeof raw !== 'object' || Array.isArray(raw)) {
        return reply.code(400).send({ error: 'presence_override must be an object or null' })
      } else {
        const po = raw as Record<string, unknown>
        if (po.mode !== 'away') {
          return reply.code(400).send({ error: "presence_override.mode must be 'away'" })
        }
        let until: string | null = null
        if (po.until != null) {
          const d = new Date(String(po.until))
          if (Number.isNaN(d.getTime())) {
            return reply.code(400).send({ error: 'presence_override.until must be a timestamp' })
          }
          until = d.toISOString()
        }
        patch.presence_override = { mode: 'away', until }
      }
    }
    if ('dnd' in body) {
      // Do not disturb (#2114): toasts and sounds are held on every tab and device until
      // `until` (null = until switched off). The inbox still fills, and critical
      // notifications break through. null = off.
      const raw = body.dnd
      if (raw === null) {
        patch.dnd = null
      } else if (typeof raw !== 'object' || Array.isArray(raw)) {
        return reply.code(400).send({ error: 'dnd must be an object or null' })
      } else {
        let until: string | null = null
        const u = (raw as { until?: unknown }).until
        if (u != null) {
          const d = new Date(String(u))
          if (Number.isNaN(d.getTime()))
            return reply.code(400).send({ error: 'dnd.until must be a timestamp' })
          if (d.getTime() <= Date.now())
            return reply.code(400).send({ error: 'dnd.until must be in the future' })
          until = d.toISOString()
        }
        patch.dnd = { until }
      }
    }
    if ('huddle_hold_notifications' in body) {
      // #2852 — hold notification toasts and sounds while in a huddle (default on;
      // false = they arrive as usual). The inbox fills either way.
      const v = body.huddle_hold_notifications
      if (v !== null && typeof v !== 'boolean')
        return reply
          .code(400)
          .send({ error: 'huddle_hold_notifications must be true, false or null' })
      patch.huddle_hold_notifications = v
    }
    if ('chat_sidebar_sort' in body) {
      const v = body.chat_sidebar_sort
      if (v !== null && v !== 'recent' && v !== 'unread' && v !== 'alpha') {
        return reply
          .code(400)
          .send({ error: "chat_sidebar_sort must be 'recent', 'unread', 'alpha' or null" })
      }
      patch.chat_sidebar_sort = v
    }
    if ('chat_density' in body) {
      const v = body.chat_density
      if (v !== null && v !== 'compact' && v !== 'comfortable') {
        return reply
          .code(400)
          .send({ error: "chat_density must be 'compact', 'comfortable' or null" })
      }
      patch.chat_density = v === 'comfortable' ? null : v
    }
    if ('chat_badge_mode' in body) {
      const v = body.chat_badge_mode
      if (v !== null && v !== 'all' && v !== 'conversations') {
        return reply
          .code(400)
          .send({ error: "chat_badge_mode must be 'all', 'conversations' or null" })
      }
      patch.chat_badge_mode = v === 'all' ? null : v
    }
    if ('chat_email_fallback' in body) {
      const v = body.chat_email_fallback
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'chat_email_fallback must be true, false or null' })
      }
      patch.chat_email_fallback = v === true ? true : null
    }
    if ('help_video_captions' in body) {
      // #1529 — how help-video captions look: size, background, position.
      // Only the keys that differ from the default are stored.
      const v = body.help_video_captions
      const allowed: Record<string, string[]> = {
        size: ['s', 'm', 'l', 'xl'],
        background: ['none', 'shaded', 'solid'],
        position: ['bottom', 'top']
      }
      const defaults: Record<string, string> = {
        size: 'm',
        background: 'shaded',
        position: 'bottom'
      }
      if (v !== null && (typeof v !== 'object' || Array.isArray(v))) {
        return reply.code(400).send({
          error: 'help_video_captions must be an object of size, background and position, or null'
        })
      }
      const out: Record<string, string> = {}
      for (const [k, val] of Object.entries((v ?? {}) as Record<string, unknown>)) {
        if (!allowed[k] || typeof val !== 'string' || !allowed[k].includes(val)) {
          return reply.code(400).send({
            error:
              "help_video_captions: size is 's'|'m'|'l'|'xl', background is 'none'|'shaded'|'solid', position is 'bottom'|'top'"
          })
        }
        if (val !== defaults[k]) out[k] = val
      }
      patch.help_video_captions = Object.keys(out).length ? out : null
    }
    if ('traffic_digest' in body) {
      // #1128 — the Traffic Map section of the daily summary (administrators; opt-in).
      const v = body.traffic_digest
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'traffic_digest must be true, false or null' })
      }
      patch.traffic_digest = v === true ? true : null
    }
    if ('ai_weekly_summary' in body) {
      // #1868/#1908 — the Monday AI-written summaries in the daily summary (administrators; opt-in).
      const v = body.ai_weekly_summary
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'ai_weekly_summary must be true, false or null' })
      }
      patch.ai_weekly_summary = v === true ? true : null
    }
    if ('ops_report_email' in body) {
      // Daily operations report by email (administrators; opt-in, off until they turn it on).
      const v = body.ops_report_email
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'ops_report_email must be true, false or null' })
      }
      patch.ops_report_email = v === true ? true : null
    }
    if ('support_email_updates' in body) {
      // Email me when my support requests get a reply or change (the person's own requests;
      // opt-in, off by default). The email still follows their per-category email mode.
      const v = body.support_email_updates
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'support_email_updates must be true, false or null' })
      }
      patch.support_email_updates = v === true ? true : null
    }
    if ('traffic_pins' in body) {
      // #1125 — the Traffic Map watch list: entity keys (`<lane>/<entity>`), at most 40.
      const v = body.traffic_pins
      if (v !== null && !Array.isArray(v)) {
        return reply.code(400).send({ error: 'traffic_pins must be a list of entity keys or null' })
      }
      const keys = [...new Set((v ?? []) as unknown[])]
      if (
        keys.length > 40 ||
        keys.some((k) => typeof k !== 'string' || !/^[a-z]{2,12}\/[^\s]{1,160}$/.test(k))
      ) {
        return reply
          .code(400)
          .send({ error: 'traffic_pins must hold at most 40 entity keys like items/workflows' })
      }
      patch.traffic_pins = keys.length ? keys : null
    }
    if ('ai_history_off' in body) {
      // #1833 — "Don't save my questions": Ask AI stores no conversations.
      const v = body.ai_history_off
      if (v !== null && typeof v !== 'boolean') {
        return reply.code(400).send({ error: 'ai_history_off must be true, false or null' })
      }
      patch.ai_history_off = v === true ? true : null
    }
    if ('ai_memory' in body) {
      // #1804 — the person's own Ask AI notes (Profile → Ask AI memory). The
      // card sends the whole list; null clears it.
      const { normalizeAiMemory } = await import('../services/ai-memory.js')
      const r = normalizeAiMemory(body.ai_memory)
      if ('error' in r) return reply.code(400).send({ error: r.error })
      patch.ai_memory = r.value
    }
    if ('team_alerts' in body) {
      // #1037 — the lines a manager wants to hear about when their team crosses them.
      const { normalizeTeamAlerts } = await import('../services/team.js')
      const r = normalizeTeamAlerts(body.team_alerts)
      if ('error' in r) return reply.code(400).send({ error: r.error })
      patch.team_alerts = r.value
    }
    if ('one_on_one' in body) {
      // #1039 — when the manager last held a 1:1 with each report: { <user id>: 'YYYY-MM-DD' }.
      // The client sends the whole map (merged on its side); null clears it.
      const raw = body.one_on_one
      if (raw === null) {
        patch.one_on_one = null
      } else if (typeof raw !== 'object' || Array.isArray(raw)) {
        return reply.code(400).send({ error: 'one_on_one must be an object or null' })
      } else {
        const entries = Object.entries(raw as Record<string, unknown>)
        if (entries.length > 200) {
          return reply.code(400).send({ error: 'one_on_one holds more than 200 people' })
        }
        const clean: Record<string, string> = {}
        for (const [k, v] of entries) {
          if (!/^[0-9a-f-]{36}$/i.test(k)) {
            return reply.code(400).send({ error: 'one_on_one keys must be user ids' })
          }
          if (v == null) continue
          if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
            return reply.code(400).send({ error: 'one_on_one values must be YYYY-MM-DD dates' })
          }
          clean[k.toUpperCase()] = v
        }
        patch.one_on_one = Object.keys(clean).length ? clean : null
      }
    }
    if ('revision_view' in body) {
      // Revision history opens on the view the person last chose.
      const v = String(body.revision_view ?? '')
      if (!['timeline', 'table'].includes(v)) {
        return reply.code(400).send({ error: "revision_view must be 'timeline' or 'table'" })
      }
      patch.revision_view = v
    }
    // Revision history table (2026-11-17): the columns a person picked, in their order, per
    // collection — {collection, fields: string[] | null}; null forgets that collection's choice.
    let revisionColumns: { collection: string; fields: string[] | null } | null = null
    if ('revision_table_columns' in body) {
      const raw = body.revision_table_columns as { collection?: unknown; fields?: unknown } | null
      const ident = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
      const collection = String(raw?.collection ?? '')
      if (!ident.test(collection)) {
        return reply
          .code(400)
          .send({ error: 'revision_table_columns.collection is not a collection' })
      }
      if (raw?.fields === null) {
        revisionColumns = { collection, fields: null }
      } else if (
        !Array.isArray(raw?.fields) ||
        raw.fields.length > 200 ||
        // `$step` = the pipeline step column; `child:<collection>:<id>:<field>` = a line column.
        raw.fields.some((f) => typeof f !== 'string' || !REVISION_COLUMN_RE.test(f))
      ) {
        return reply
          .code(400)
          .send({ error: 'revision_table_columns.fields must be up to 200 field names or null' })
      } else {
        revisionColumns = { collection, fields: [...new Set(raw.fields as string[])] }
      }
      patch.revision_table_columns = true
    }
    // The person's own named column sets for that table, per collection:
    // {collection, sets: [{name, fields}] | null}.
    let personalSets: {
      collection: string
      sets: Array<{ name: string; fields: string[] }> | null
    } | null = null
    if ('revision_personal_sets' in body) {
      const raw = body.revision_personal_sets as { collection?: unknown; sets?: unknown } | null
      const collection = String(raw?.collection ?? '')
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(collection)) {
        return reply
          .code(400)
          .send({ error: 'revision_personal_sets.collection is not a collection' })
      }
      if (raw?.sets === null) personalSets = { collection, sets: null }
      else if (!Array.isArray(raw?.sets) || raw.sets.length > 30) {
        return reply
          .code(400)
          .send({ error: 'revision_personal_sets.sets must be up to 30 sets or null' })
      } else {
        const sets: Array<{ name: string; fields: string[] }> = []
        for (const s of raw.sets as Array<Record<string, unknown>>) {
          const name = String(s?.name ?? '')
            .trim()
            .slice(0, 60)
          const fields = Array.isArray(s?.fields) ? s.fields : []
          if (
            !name ||
            fields.length > 200 ||
            fields.some((f) => typeof f !== 'string' || !REVISION_COLUMN_RE.test(f))
          ) {
            return reply
              .code(400)
              .send({ error: 'Each set needs a name and up to 200 field names' })
          }
          sets.push({ name, fields: [...new Set(fields as string[])] })
        }
        personalSets = { collection, sets }
      }
      patch.revision_personal_sets = true
    }
    if (Object.keys(patch).length === 0) {
      return reply.code(400).send({ error: 'No supported preference keys in body' })
    }
    const row = await db('nivaro_users').where({ id: req.user!.id }).first('preferences')
    let current: Record<string, unknown> = {}
    try {
      current =
        typeof row?.preferences === 'string'
          ? JSON.parse(row.preferences)
          : ((row?.preferences as Record<string, unknown>) ?? {})
    } catch {
      current = {}
    }
    const merged = { ...current, ...patch }
    if (revisionColumns) {
      const prev = current.revision_table_columns
      const map: Record<string, string[]> =
        prev && typeof prev === 'object' && !Array.isArray(prev)
          ? { ...(prev as Record<string, string[]>) }
          : {}
      if (revisionColumns.fields === null) delete map[revisionColumns.collection]
      else map[revisionColumns.collection] = revisionColumns.fields
      // One person keeps choices for at most 100 collections (newest last wins).
      const keys = Object.keys(map)
      for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete map[k]
      merged.revision_table_columns = map
    }
    if (personalSets) {
      const prev = current.revision_personal_sets
      const map: Record<string, unknown> =
        prev && typeof prev === 'object' && !Array.isArray(prev)
          ? { ...(prev as Record<string, unknown>) }
          : {}
      if (personalSets.sets === null) delete map[personalSets.collection]
      else map[personalSets.collection] = personalSets.sets
      merged.revision_personal_sets = map
    }
    await db('nivaro_users')
      .where({ id: req.user!.id })
      .update({ preferences: JSON.stringify(merged) })
    // The person's other tabs and devices apply the change now (#2434), not on their next poll.
    announcePrefsChanged(req.user!.id, Object.keys(patch))
    return reply.send({ data: { preferences: merged } })
  })

  // ─── Self-service delegation ──────────────────────────────────────────────
  // POST /users/me/delegate — lets any authenticated user set their own
  // out-of-office delegation without admin access.
  // Delegation preview (#414): "Dan would inherit ~N approvals" BEFORE saving.
  app.get('/me/delegate-preview', { preHandler: authenticate }, async (req, reply) => {
    const { countOwnedApprovals, computeCoverageWarnings } = await import(
      '../services/delegate-coverage.js'
    )
    // ?delegate_id= also says how many of those records that person can open.
    const delegateId = (req.query as { delegate_id?: string }).delegate_id
    const [count, warnings, reach] = await Promise.all([
      countOwnedApprovals(req.user!.id),
      computeCoverageWarnings(req.user!.id),
      delegateId && UUID_RE.test(delegateId)
        ? import('../services/delegate-visibility.js').then((m) =>
            m.delegateReach(req.user!.id, delegateId).catch(() => null)
          )
        : Promise.resolve(null)
    ])
    return reply.send({
      data: {
        approx_open_approvals: count,
        coverage_warnings: warnings,
        ...(reach ? { delegate_reach: reach } : {})
      }
    })
  })

  app.post('/me/delegate', { preHandler: authenticate }, async (req, reply) => {
    const body = req.body as {
      delegate_id?: string | null
      delegate_expires_at?: string | null
      is_out_of_office?: boolean
      ooo_start?: string | null
      ooo_end?: string | null
      /** Hand approvals to a delegate who cannot open them anyway. */
      acknowledge_unreachable?: boolean
    }
    const userId = req.user!.id

    const check = await delegateWriteCheck(userId, body)
    if ('error' in check)
      return reply.code(check.status).send({ error: check.error, code: check.code })

    const oooStart = body.ooo_start ? new Date(body.ooo_start) : null
    const oooEnd = body.ooo_end ? new Date(body.ooo_end) : null
    if (oooStart && oooEnd && oooEnd.getTime() <= oooStart.getTime()) {
      return reply.code(400).send({ error: 'The out-of-office window must end after it starts' })
    }
    // A window already in progress flips OOO on immediately; a future window
    // waits for the ooo-schedule cron.
    const now = Date.now()
    const windowActive =
      !!oooStart && !!oooEnd && oooStart.getTime() <= now && oooEnd.getTime() > now
    const updates = {
      delegate_id: body.delegate_id ?? null,
      delegate_expires_at: body.delegate_expires_at ? new Date(body.delegate_expires_at) : null,
      is_out_of_office: (body.is_out_of_office ?? false) || windowActive,
      ooo_start: oooStart,
      ooo_end: oooEnd
    }

    const previousUser = safeUser(await getUser(userId))
    const user = safeUser(await updateUser(userId, updates))
    // Going OOO right now with a delegate → open tasks move immediately (#70).
    if (updates.is_out_of_office && updates.delegate_id) {
      const { delegateOpenTasks } = await import('../services/task-delegation.js')
      void delegateOpenTasks(userId, app)
      // Delegate briefing (#415): the delegate gets a coverage summary the
      // moment coverage starts. Best-effort; mail test mode applies.
      void (async () => {
        try {
          const { sendDelegateBriefing } = await import('../services/delegate-coverage.js')
          await sendDelegateBriefing(userId, updates.delegate_id as string)
        } catch {
          /* briefing must never block the save */
        }
      })()
    }
    // OOO conflict warnings (#338): does this OOO window leave any of the
    // user's owner groups with NO working member?
    let coverageWarnings: string[] = []
    if (updates.is_out_of_office || (oooStart && oooEnd)) {
      try {
        const { computeCoverageWarnings } = await import('../services/delegate-coverage.js')
        coverageWarnings = await computeCoverageWarnings(userId)
      } catch {
        coverageWarnings = []
      }
    }
    const activityId = await logActivity({
      action: 'update',
      user: userId,
      collection: 'nivaro_users',
      item: userId,
      req
    })
    if (activityId && user) {
      const userData = user as unknown as Record<string, unknown>
      const prevData = previousUser as unknown as Record<string, unknown> | null
      const delta = prevData
        ? Object.fromEntries(
            Object.entries(userData).filter(
              ([k, v]) => JSON.stringify(prevData[k]) !== JSON.stringify(v)
            )
          )
        : null
      await writeRevision({
        activity: activityId,
        collection: 'nivaro_users',
        item: userId,
        data: userData,
        delta
      })
    }
    if (check.warning) coverageWarnings = [check.warning, ...coverageWarnings]
    return reply.send({ data: user, warnings: coverageWarnings })
  })

  app.post('/', { preHandler: requireAdmin }, async (req, reply) => {
    const body = req.body as {
      email: string
      first_name?: string
      last_name?: string
      role?: string
    }
    if (!body.email) return reply.code(400).send({ error: 'email is required' })
    const existing = await whereEqualsCi(db('nivaro_users'), db, 'email', body.email).first()
    if (existing) return reply.code(409).send({ error: 'Email already in use' })
    {
      // Nivaro Hub: an email under a live offboard block is never given a new account.
      const { emailOffboarded, EMAIL_OFFBOARDED } = await import('../services/hub/people/block.js')
      if (await emailOffboarded({ email: body.email }))
        return reply.code(409).send(EMAIL_OFFBOARDED)
    }
    const userId = randomUUID()
    await db('nivaro_users').insert({
      id: userId,
      email: body.email,
      first_name: body.first_name ?? null,
      last_name: body.last_name ?? null,
      role: body.role ?? null,
      status: 'active',
      created_at: new Date(),
      updated_at: new Date()
    })
    if (body.role) {
      void joinDefaultChannelsSoon([userId], 'account created')
      // A new account that starts as an administrator is a security alert.
      noteUserRoleChange({
        actor: req.user!.id,
        userId,
        fromRole: null,
        toRole: body.role,
        created: true
      })
    }
    const user = safeUser(await getUser(userId))
    const activityId = await logActivity({
      action: 'create',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: userId,
      req
    })
    if (activityId && user) {
      await writeRevision({
        activity: activityId,
        collection: 'nivaro_users',
        item: userId,
        data: user as unknown as Record<string, unknown>,
        delta: null
      })
    }
    return reply.code(201).send({ data: user })
  })

  app.delete('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id === req.user!.id) return reply.code(400).send({ error: 'Cannot delete yourself' })
    const deletedUser = safeUser(await getUser(id))
    // Personal field defaults go first: their FK to the user is NO ACTION.
    await db.transaction(async (trx) => {
      await deleteDefaultsForUser(id, trx)
      await trx('nivaro_users').where({ id }).delete()
    })
    const activityId = await logActivity({
      action: 'delete',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: id,
      req
    })
    if (activityId && deletedUser) {
      await writeRevision({
        activity: activityId,
        collection: 'nivaro_users',
        item: id,
        data: deletedUser as unknown as Record<string, unknown>,
        delta: null
      })
    }
    return reply.code(204).send()
  })

  // ─── Static token management ──────────────────────────────────────────────
  // POST /users/me/token or /users/:id/token (admin)
  // A full, permanent credential: only a person signed in as themselves (session or their own
  // static token) may mint one — never a narrow API key, a run-as-key, a View-as or a connected
  // app (security audit H3), and another person's only through requireAdmin's checks.
  app.post('/:id/token', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const refusal = credentialMintRefusal(req)
    if (refusal) return reply.code(403).send(refusal)
    if (id !== 'me') {
      const notAdmin = adminRefusal(req)
      if (notAdmin) return reply.code(403).send(notAdmin)
    }
    const userId = id === 'me' ? req.user!.id : id

    const token = randomBytes(32).toString('hex') // 64-char hex
    await db('nivaro_users').where({ id: userId }).update({ static_token: token })
    await logActivity({
      action: 'token.generate',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: userId,
      req
    })
    return reply.send({ data: { token } })
  })

  // DELETE /users/me/token or /users/:id/token (admin)
  app.delete('/:id/token', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    if (id !== 'me') {
      const notAdmin = adminRefusal(req)
      if (notAdmin) return reply.code(403).send(notAdmin)
    }
    const userId = id === 'me' ? req.user!.id : id

    await db('nivaro_users').where({ id: userId }).update({ static_token: null })
    await logActivity({
      action: 'token.revoke',
      user: req.user!.id,
      collection: 'nivaro_users',
      item: userId,
      req
    })
    return reply.code(204).send()
  })
}
