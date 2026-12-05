import type { Redis } from 'ioredis'
import { hashPassword } from '../auth/password-hash.js'
import { revokeUserSessions } from '../auth/session.js'
import { db } from '../db/index.js'
import { appBox, appMap } from './app-state.js'
import { isMultiTenant } from './deployment-mode.js'
import { partnerConfig, partnerTablesPresent } from './partner/config.js'
import type { PartnerHost } from './partner-hosts.js'
import { isRealtimeRole } from './process-role.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Partner accounts — people from outside the organisation (a supplier's staff) who sign in only
 * on a partner host (services/partner-hosts.ts). Two sources say which nivaro_users rows are
 * partner accounts and in what state:
 *  - CORE (partner workspaces, services/partner/membership.ts): the member + organisation rows,
 *    registered with `registerCorePartnerAccountCheck` / `registerCorePartnerAccountLister`.
 *    Runs in every deployment mode, per app, wherever this app has the partner tables;
 *  - an EXTENSION, through `ctx.partnerHosts.registerAccountCheck` (and how they prove a second
 *    factor beyond core TOTP, through `registerSecondFactor`). Inert on a multi-tenant
 *    deployment (cloud, Hub shared), where extension partner hosts never exist.
 * An extension answer that is not null wins (the extension's own portal keeps working
 * unchanged); otherwise the core answer stands.
 *
 *   'active'    may sign in on a partner host (with a second factor set up)
 *   'pending'   may sign in only to finish setting up (a setup-only session), inside its setup
 *               window (`setupUntil`, else the account's created_at + 24 h)
 *   'disabled'  refused everywhere: sign-in answers like a wrong password, sessions end
 *   null        not a partner account (an internal person)
 *
 * Checks run whenever one is active here (partnerAccountsActive), whether or not partner hosts
 * are configured (hosts off only means no partner sign-in anywhere: partner accounts are still
 * kept off internal paths).
 *
 * Rules (`partnerSignInRefusal` is the ONE rule every session / credential reader applies:
 * authenticate, the session principal (Hub authorize), socket.io sign-in, graphql-ws, the
 * socket handshake session; routes/auth.ts applies it at sign-in):
 *  - a partner account signs in only on a partner host, an internal account only on an internal
 *    host; the other way round answers exactly like a wrong password;
 *  - a session that signed in on a partner host (partnerHost / partnerSetup) is used only there;
 *  - a check that throws (or answers anything else) is never cached and never ends a session.
 *    On a partner host it REFUSES ('unknown'). On an internal path the cached verdict stands if
 *    it is younger than PARTNER_STALE_MAX_MS (stale-if-error: active staff refresh it every
 *    30 s, so a short database blip signs nobody out), else 'unknown' → refused; never
 *    defaulted to null. One warning a minute;
 *  - answers are cached per app and user for PARTNER_ACCOUNT_CACHE_MS; sign-in asks fresh,
 *    `forgetPartnerAccount` drops one person's answer at once (this process).
 */

export type PartnerAccountState = 'active' | 'pending' | 'disabled'
/** 'unknown' = a check threw or answered something else: refuse, do not end anything. */
export type PartnerAccountVerdict = PartnerAccountState | null | 'unknown'
/** What a check answers: the bare state, or the state with the end of its setup window. */
export type PartnerAccountAnswer =
  | PartnerAccountState
  | null
  | { state: PartnerAccountState; setupUntil?: Date | string | number | null }
export type PartnerAccountCheck = (userId: string) => Promise<PartnerAccountAnswer>
export type PartnerSecondFactorCheck = (userId: string) => Promise<'totp' | 'email' | null>
/** Every partner account's user id (any state), for bulk people lists that must leave them out. */
export type PartnerAccountLister = () => Promise<Iterable<string>>
/** How a failing check is read: 'refuse' = 'unknown' (partner hosts, credential changes);
 *  'stale' = the cached verdict if younger than PARTNER_STALE_MAX_MS, else 'unknown'. */
export type PartnerCheckOnError = 'refuse' | 'stale'

export const PARTNER_ACCOUNT_CACHE_MS = 30_000
/** On an internal path, how old a cached verdict may be and still answer for a failing check. */
export const PARTNER_STALE_MAX_MS = 5 * 60_000
/** One check call may take this long; slower = a failure. */
export const PARTNER_CHECK_TIMEOUT_MS = 2_000
/** After a failed check, the same person's check is not asked again for this long (a failure). */
export const PARTNER_CHECK_BACKOFF_MS = 5_000
/** The id the sign-in route asks about for an unknown email, so its timing matches a real one. */
export const PARTNER_DUMMY_USER_ID = '00000000-0000-4000-8000-000000000000'
export const PARTNER_PASSWORD_MIN = 12
/** A 'pending' account without its own setupUntil may set up within this long of created_at. */
export const PARTNER_SETUP_WINDOW_MS = 24 * 3600_000
const PARTNER_PASSWORD_MAX = 1024
const VERDICTS_MAX = 50_000
const WARN_EVERY_MS = 60_000
const STATES = new Set<unknown>(['active', 'pending', 'disabled', null])

const accountChecks: PartnerAccountCheck[] = []
const factorChecks: PartnerSecondFactorCheck[] = []
const accountListers: PartnerAccountLister[] = []
/** Core's own check and lister (partner workspaces): asked after the extension ones. */
const coreChecks: PartnerAccountCheck[] = []
const coreListers: PartnerAccountLister[] = []
/** Per app: the last full list of partner account ids (upper case) and when it was read. */
const listedIds = appBox<{ ids: Set<string>; at: number } | null>(() => null)
/** Per app (appMap) and user id (upper case): the last verdict, its setup window, when read.
 *  Kept past the cache window for stale-if-error on internal paths (bounded, ≤ 5 min used). */
type Cached = { v: PartnerAccountState | null; setupUntil: number | null; at: number }
const verdicts = appMap<string, Cached>()
/** Per app and user id: until when a failed check is not asked again (PARTNER_CHECK_BACKOFF_MS). */
const failedUntil = appMap<string, number>()
let lastStaleWarnAt = 0

/** ctx.partnerHosts.registerAccountCheck: several checks = the first non-null answer wins. */
export function registerPartnerAccountCheck(fn: PartnerAccountCheck): void {
  if (typeof fn === 'function') accountChecks.push(fn)
}

/** ctx.partnerHosts.registerSecondFactor: a second factor an extension provides ('email'); core
 *  registers its own for partner workspace members (services/partner/membership.ts). The same
 *  function registered twice is kept once. */
export function registerPartnerSecondFactor(fn: PartnerSecondFactorCheck): void {
  if (typeof fn === 'function' && !factorChecks.includes(fn)) factorChecks.push(fn)
}

/** ctx.partnerHosts.registerAccountLister: every partner account's user id, so bulk people lists
 *  (pickers, the directory, announcements, required help videos) leave partner accounts out. */
export function registerPartnerAccountLister(fn: PartnerAccountLister): void {
  if (typeof fn === 'function') accountListers.push(fn)
}

/** Core's partner account check (services/partner/membership.ts). Registering the same function
 *  twice keeps one. */
export function registerCorePartnerAccountCheck(fn: PartnerAccountCheck): void {
  if (typeof fn === 'function' && !coreChecks.includes(fn)) coreChecks.push(fn)
}

/** Core's partner account lister (services/partner/membership.ts). Same function = one. */
export function registerCorePartnerAccountLister(fn: PartnerAccountLister): void {
  if (typeof fn === 'function' && !coreListers.includes(fn)) coreListers.push(fn)
}

/**
 * The checks (or listers) that run for this app: the extension ones (never on a multi-tenant
 * deployment), then core's when this app has the partner tables. THROWS when the table check
 * itself fails (the caller reads that as a failed check).
 */
async function activeHooks<T>(ext: T[], core: T[]): Promise<T[]> {
  const out = isMultiTenant() ? [] : [...ext]
  if (core.length > 0 && (await partnerTablesPresent())) out.push(...core)
  return out
}

/** How long one read of every partner account id is used before it is read again. */
export const PARTNER_LIST_CACHE_MS = 30_000

/** After a failed list read, the lister is not asked again for this long. */
export const PARTNER_LIST_BACKOFF_MS = 15_000
/** Per app: until when a failed list read is not retried. */
const listBackoffUntil = appBox<number>(() => 0)

/**
 * Every partner account's user id (upper case), from the registered listers; empty when none is
 * registered or on a multi-tenant deployment. Cached per app for PARTNER_LIST_CACHE_MS. NEVER
 * throws and never waits twice in a row on a broken lister: after a failed or timed-out read the
 * lister is left alone for PARTNER_LIST_BACKOFF_MS. In that time (and after) the last list read
 * stands, whatever its age; with none read yet the answer is an empty set (one rate-limited
 * warning), so a people picker or audience still answers rather than failing the request.
 */
export async function partnerAccountIds(opts: { fresh?: boolean } = {}): Promise<Set<string>> {
  return (await partnerAccountIdsOrNull(opts)) ?? new Set()
}

/**
 * Like partnerAccountIds, but null when no good list exists (the lister never succeeded, or is
 * backing off with nothing read before). For callers where skipping the filter would leak
 * (announcements sent by mail or SMS): they refuse instead. Never throws, never waits while
 * backing off.
 */
export async function partnerAccountIdsOrNull(
  opts: { fresh?: boolean } = {}
): Promise<Set<string> | null> {
  return (await readPartnerIdList(opts))?.ids ?? null
}

/**
 * The list behind partnerAccountIdsOrNull, with the read time of the list it ACTUALLY answers
 * (`at`): the cached box's own time, or now for a list just read (or the empty "no lister here"
 * answer). Callers judge freshness from this `at` only, never from the shared box after an await
 * (another request may have refreshed it meanwhile).
 */
async function readPartnerIdList(
  opts: { fresh?: boolean } = {}
): Promise<{ ids: Set<string>; at: number } | null> {
  if (coreListers.length === 0 && (accountListers.length === 0 || isMultiTenant()))
    return { ids: new Set(), at: Date.now() }
  const box = listedIds.value
  const now = Date.now()
  if (!opts.fresh && box && now - box.at < PARTNER_LIST_CACHE_MS) return box
  if (!opts.fresh && now < listBackoffUntil.value) return box ?? null
  try {
    const ids = new Set<string>()
    for (const list of await activeHooks(accountListers, coreListers))
      for (const id of await withCheckTimeout(Promise.resolve(list())))
        if (id != null && String(id) !== '') ids.add(String(id).toUpperCase())
    const read = { ids, at: now }
    listedIds.value = read
    listBackoffUntil.value = 0
    return read
  } catch {
    listBackoffUntil.value = Date.now() + PARTNER_LIST_BACKOFF_MS
    warnListFailed(box != null)
    return box ?? null
  }
}

/**
 * The last good list of partner account ids with whether it is FRESH: read within
 * PARTNER_STALE_MAX_MS, judged from the read time of the list this call answers. A stale list
 * may still say "this id is a partner" (drop), never "this id is not one" (deliver): the caller
 * retries instead. `complete` = every registered account check also lists its accounts (else a
 * "not listed" proves nothing). null = no good list was ever read. With no lister registered here
 * the (empty) answer is fresh: nobody can be a partner account. Never throws.
 */
export async function partnerAccountIdList(
  opts: { fresh?: boolean } = {}
): Promise<{ ids: Set<string>; fresh: boolean; complete: boolean } | null> {
  const list = await readPartnerIdList(opts)
  if (!list) return null
  // An extension account check with no lister of its own: its accounts are on no list, so
  // "not listed" proves nothing for them (complete = false).
  const complete = isMultiTenant() || accountChecks.length === 0 || accountListers.length > 0
  return { ids: list.ids, fresh: Date.now() - list.at <= PARTNER_STALE_MAX_MS, complete }
}

let lastListWarnAt = 0
function warnListFailed(haveLast: boolean): void {
  const now = Date.now()
  if (now - lastListWarnAt < WARN_EVERY_MS) return
  lastListWarnAt = now
  console.warn(
    haveLast
      ? '[partner-accounts] the partner account list could not be read: using the last one'
      : '[partner-accounts] the partner account list could not be read and none was read before: not filtering until it can be'
  )
}

/** `rows` without partner accounts (by `id`, or the key `idOf` reads). */
export async function withoutPartnerAccounts<T>(
  rows: T[],
  idOf: (row: T) => unknown = (r) => (r as { id?: unknown }).id
): Promise<T[]> {
  if (rows.length === 0) return rows
  const ids = await partnerAccountIds()
  if (ids.size === 0) return rows
  return rows.filter((r) => !ids.has(String(idOf(r) ?? '').toUpperCase()))
}

/** Whether partner account checks run here: core's is registered and this app has the partner
 *  tables, or (not multi-tenant: extension partner hosts never exist there) an extension's is
 *  registered. THROWS when the table check fails. */
export async function partnerAccountsActive(): Promise<boolean> {
  if (accountChecks.length > 0 && !isMultiTenant()) return true
  return coreChecks.length > 0 && (await partnerTablesPresent())
}

/** Drop the cached verdict for one person (or everyone): the next request asks again. */
export function forgetPartnerAccount(userId?: string | null): void {
  if (userId == null) {
    verdicts.clear()
    failedUntil.clear()
  } else {
    verdicts.delete(String(userId).toUpperCase())
    failedUntil.delete(String(userId).toUpperCase())
  }
}

/** Tests: drop every registered check and cached verdict. */
export function resetPartnerAccountsForTest(): void {
  accountChecks.length = 0
  factorChecks.length = 0
  accountListers.length = 0
  coreChecks.length = 0
  coreListers.length = 0
  dbHostsSeen.reset()
  listedIds.reset()
  listBackoffUntil.reset()
  lastListWarnAt = 0
  verdicts.clear()
  failedUntil.clear()
  lastStaleWarnAt = 0
}

/** `p`, or a rejection once PARTNER_CHECK_TIMEOUT_MS passes. */
function withCheckTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('a partner account check timed out')),
      PARTNER_CHECK_TIMEOUT_MS
    )
    timer.unref?.()
  })
  return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(timer))
}

function setupUntilMs(raw: unknown): number | null {
  if (raw == null || raw === '') return null
  const ms = raw instanceof Date ? raw.getTime() : new Date(raw as string | number).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** One answer read into { v, setupUntil }; undefined = not a valid answer. */
function readAnswer(
  answer: unknown
): { v: PartnerAccountState | null; setupUntil: number | null } | undefined {
  if (STATES.has(answer)) return { v: answer as PartnerAccountState | null, setupUntil: null }
  if (answer && typeof answer === 'object' && 'state' in answer) {
    const a = answer as { state?: unknown; setupUntil?: unknown }
    if (a.state === null || !STATES.has(a.state)) return undefined
    return { v: a.state as PartnerAccountState, setupUntil: setupUntilMs(a.setupUntil) }
  }
  return undefined
}

function staleVerdict(key: string): { v: PartnerAccountVerdict; setupUntil: number | null } {
  const now = Date.now()
  if (now - lastStaleWarnAt >= WARN_EVERY_MS) {
    lastStaleWarnAt = now
    console.warn(
      '[partner-accounts] a partner account check failed on an internal path: using a verdict under 5 minutes old, else refusing'
    )
  }
  const hit = verdicts.get(key)
  if (hit && now - hit.at < PARTNER_STALE_MAX_MS) return { v: hit.v, setupUntil: hit.setupUntil }
  return { v: 'unknown', setupUntil: null }
}

/** The full answer for `userId` (state + setup window). See the header for `onError`. */
export async function partnerAccountInfo(
  userId: string | number,
  opts: { fresh?: boolean; onError?: PartnerCheckOnError } = {}
): Promise<{ v: PartnerAccountVerdict; setupUntil: number | null }> {
  // Nothing that could answer: no check at all (the common case, read without a database trip).
  if (coreChecks.length === 0 && (accountChecks.length === 0 || isMultiTenant()))
    return { v: null, setupUntil: null }
  const id = String(userId)
  const key = id.toUpperCase()
  const now = Date.now()
  if (!opts.fresh) {
    const hit = verdicts.get(key)
    if (hit && now - hit.at < PARTNER_ACCOUNT_CACHE_MS) return hit
  }
  let found: { v: PartnerAccountState | null; setupUntil: number | null } = {
    v: null,
    setupUntil: null
  }
  const fail = () =>
    opts.onError === 'stale' ? staleVerdict(key) : { v: 'unknown' as const, setupUntil: null }
  // A check that just failed is not asked again for a moment (no pile-up on a sick database).
  const backoff = failedUntil.get(key)
  if (backoff !== undefined) {
    if (now < backoff) return fail()
    failedUntil.delete(key)
  }
  try {
    const checks = await withCheckTimeout(activeHooks(accountChecks, coreChecks))
    if (checks.length === 0) return { v: null, setupUntil: null }
    // The extension checks first: a non-null extension answer wins over core's.
    for (const check of checks) {
      const read = readAnswer(await withCheckTimeout(check(id)))
      if (!read) throw new Error('a partner account check answered something else')
      if (read.v !== null) {
        found = read
        break
      }
    }
  } catch {
    if (failedUntil.size >= VERDICTS_MAX) failedUntil.clear()
    failedUntil.set(key, now + PARTNER_CHECK_BACKOFF_MS)
    return fail()
  }
  if (verdicts.size >= VERDICTS_MAX && !verdicts.has(key)) {
    const oldest = verdicts.keys().next().value
    if (oldest !== undefined) verdicts.delete(oldest)
  }
  verdicts.delete(key)
  verdicts.set(key, { ...found, at: now })
  return found
}

/** What the registered checks say about `userId` (see the header). */
export async function partnerAccountState(
  userId: string | number,
  opts: { fresh?: boolean; onError?: PartnerCheckOnError } = {}
): Promise<PartnerAccountVerdict> {
  return (await partnerAccountInfo(userId, opts)).v
}

/** "Is this a partner account?" — fail closed: a failed check counts as yes. */
export async function isPartnerAccount(userId: string | number): Promise<boolean> {
  return (await partnerAccountState(userId)) !== null
}

/** The second factor a partner account has set up: core TOTP first, then an extension's email
 *  code. null = none yet; 'unknown' = a check threw (refuse, never treat as "none"). */
export async function partnerSecondFactor(user: {
  id: unknown
  totp_enabled?: unknown
}): Promise<'totp' | 'email' | null | 'unknown'> {
  if (user.totp_enabled === true || user.totp_enabled === 1) return 'totp'
  try {
    for (const check of [...factorChecks])
      if ((await withCheckTimeout(check(String(user.id)))) === 'email') return 'email'
  } catch {
    return 'unknown'
  }
  return null
}

/** Whether a setup-only session may be opened (or kept) now: a 'pending' account inside the
 *  check's `setupUntil`, else within PARTNER_SETUP_WINDOW_MS of its created_at (none = no); an
 *  'active' account (no factor, e.g. after a staff factor reset) ONLY inside a `setupUntil` the
 *  check gave — no setupUntil = closed. */
export function partnerSetupOpen(
  state: PartnerAccountVerdict,
  setupUntil: number | null,
  createdAt: unknown,
  now = Date.now()
): boolean {
  if (state !== 'pending' && state !== 'active') return false
  if (setupUntil != null) return now < setupUntil
  if (state !== 'pending') return false
  const created = setupUntilMs(createdAt)
  return created != null && now < created + PARTNER_SETUP_WINDOW_MS
}

/** How long one read of "does this app have partner host rows" answers directTokenSignInRefused. */
export const PARTNER_DB_HOSTS_TTL_MS = 30_000
/** Per app: whether partner host rows exist and when that was read. Only a SUCCESSFUL read made
 *  inside the app (or on a single-app deployment) is kept; a failure is never cached. */
const dbHostsSeen = appBox<{ has: boolean; at: number } | null>(() => null)

/**
 * The realtime tier (NIVARO_ROLE=realtime) loads no extension, so an extension's partner account
 * check never runs there (core's does: realtime-server.ts calls registerCorePartnerAccounts, like
 * server.ts). Because an extension-owned partner account would read as internal there, wherever
 * partner hosts are configured (env, or any partner host row in this app's database), the
 * realtime tier refuses DIRECT static-token and View-as (nvm_)
 * sign-in on socket.io and graphql-ws, and EVERY Authorization-header credential on its own
 * authenticate (the SSE streams: static, nvm_, nvk_, nvq_, nvd_, nvo_). Ws tokens and stream
 * tickets minted through a web process's authenticate stay accepted (judged there).
 *
 * Call it INSIDE the app the credential is for (the request / socket tenant context). The
 * database answer is read per app and kept 30 s:
 *  - no partner tables (or no host rows) = no database hosts = not refused (env still decides);
 *  - a read that fails = refused (fail closed), never cached;
 *  - outside any app on a multi-tenant deployment there is no app database to read: refused,
 *    nothing read or cached (a verdict made there must never answer for an app).
 */
export async function directTokenSignInRefused(
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!isRealtimeRole(env)) return false
  if ((env.PARTNER_HOSTS ?? '').trim() || (env.PARTNER_HOST_PROOF ?? '').trim()) return true
  if (isMultiTenant(env) && !currentTenantKey()) return true
  const hit = dbHostsSeen.value
  if (hit && Date.now() - hit.at < PARTNER_DB_HOSTS_TTL_MS) return hit.has
  let has: boolean
  try {
    has = (await partnerConfig()).hosts.length > 0
  } catch {
    return true
  }
  dbHostsSeen.value = { has, at: Date.now() }
  return has
}

export type PartnerRefusalCode =
  | 'PARTNER_SESSION_ELSEWHERE'
  | 'PARTNER_ACCOUNT_REFUSED'
  | 'PARTNER_ACCOUNT_UNKNOWN'
  | 'ACCOUNT_NOT_ACTIVE'

/**
 * THE partner rule for every session / credential reader. `host` = the request's partner host
 * (null = internal, and every path that never serves a partner host: sockets, graphql-ws,
 * in-process calls). `session` = the session blob when a SESSION signed the caller in, else
 * null. Answers null (go on) or the refusal + whether the session must end.
 *  - internal: a session that signed in on a partner host → refused (kept); a partner account
 *    by any credential → refused ('disabled' with a session: ended). Stale-if-error; a check
 *    with no verdict → PARTNER_ACCOUNT_UNKNOWN (kept).
 *  - partner host: only a session that signed in on THIS host; the account must still be a
 *    partner account ('disabled' / no longer one: ended); a failed check refuses (kept).
 */
export async function partnerSignInRefusal(input: {
  host: Pick<PartnerHost, 'host' | 'strict'> | null
  userId: string | number
  session?: { partnerHost?: unknown; partnerSetup?: unknown } | null
}): Promise<{ code: PartnerRefusalCode; endSession: boolean } | null> {
  // A setup-only session asks fresh on every request (they are few): the account turns 'active'
  // the moment its factor is chosen, and a 30 s old 'pending' must not send it back to setup.
  const { host, session } = input
  if (!host) {
    if (session && (session.partnerHost || session.partnerSetup))
      return { code: 'PARTNER_SESSION_ELSEWHERE', endSession: false }
    const v = await partnerAccountState(input.userId, { onError: 'stale' })
    if (v === null) return null
    // A check that failed (no verdict under 5 minutes old): refused, kept, and said so.
    if (v === 'unknown') return { code: 'PARTNER_ACCOUNT_UNKNOWN', endSession: false }
    return { code: 'PARTNER_ACCOUNT_REFUSED', endSession: v === 'disabled' && !!session }
  }
  if (!session || host.strict || session.partnerHost !== host.host)
    return { code: 'PARTNER_SESSION_ELSEWHERE', endSession: false }
  const v = await partnerAccountState(input.userId, { fresh: !!session.partnerSetup })
  if (v === 'unknown') return { code: 'PARTNER_ACCOUNT_UNKNOWN', endSession: false }
  if (v === null || v === 'disabled') return { code: 'ACCOUNT_NOT_ACTIVE', endSession: true }
  return null
}

function coded(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/** A partner account (asked fresh, fail closed) or a coded error. */
async function requirePartnerAccount(userId: string): Promise<void> {
  const state = await partnerAccountState(userId, { fresh: true })
  if (state === 'unknown')
    throw coded('Could not check this account. Try again.', 'PARTNER_CHECK_FAILED')
  if (state === null) throw coded('Not a partner account.', 'NOT_A_PARTNER_ACCOUNT')
}

/**
 * ctx.partnerHosts.setPassword: set a partner account's password (at least
 * PARTNER_PASSWORD_MIN characters) with the core hash, and end that person's other sessions and
 * phones (`keepSession` = the session id to keep, e.g. the one that just set it). Only for a
 * partner account (asked fresh); throws a coded error otherwise.
 */
export async function setPartnerPassword(
  redis: Redis,
  userId: string,
  password: string,
  opts: { keepSession?: string | null } = {}
): Promise<void> {
  if (typeof password !== 'string' || password.length < PARTNER_PASSWORD_MIN)
    throw coded(
      `A password needs at least ${PARTNER_PASSWORD_MIN} characters.`,
      'PASSWORD_TOO_SHORT'
    )
  if (password.length > PARTNER_PASSWORD_MAX)
    throw coded('That password is too long.', 'PASSWORD_TOO_LONG')
  await requirePartnerAccount(userId)
  const password_hash = await hashPassword(password)
  const n = await db('nivaro_users')
    .where({ id: userId })
    .update({ password_hash, updated_at: new Date() })
  if (!n) throw coded('Account not found.', 'NOT_FOUND')
  await revokeUserSessions(redis, String(userId), { except: opts.keepSession ?? null })
}

/**
 * ctx.partnerHosts.endSessions: end every session and phone of a partner account, on every
 * replica (the core revoke path: per-sid revocation markers, sockets closed), and drop its
 * cached verdict here. For a staff factor reset or a disable. Partner accounts only (coded
 * error otherwise). Returns how many sessions and phones ended.
 */
export async function endPartnerSessions(redis: Redis, userId: string): Promise<number> {
  await requirePartnerAccount(userId)
  forgetPartnerAccount(userId)
  return revokeUserSessions(redis, String(userId))
}
