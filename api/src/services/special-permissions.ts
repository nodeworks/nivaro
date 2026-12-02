import type { FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { isHubSmokeAccount, roleAllowsSignIn } from '../auth/role-sign-in.js'
import { db } from '../db/index.js'
import { isUniqueViolation } from '../lib/unique-violation.js'
import type { User } from '../types.js'
import { NIVARO_VERSION } from '../version.js'
import { onAccessStampBump } from './access-stamp.js'
import { logActivity } from './activity.js'
import { appMap } from './app-state.js'
import { ownUserRoom } from './cloud-user-rooms.js'
import { selectInChunks, whereInList } from './db-batch.js'
import { getIo } from './io-holder.js'
import { onPermissionCacheReset } from './permission-cache.js'
import { usedBy } from './permission-usage.js'
import { isAdminRole } from './permissions.js'
import { listAllows, permKeyOf } from './role-list-rule.js'
import { currentTenantKey } from './tenant-rooms.js'

/**
 * Special permissions (migration 600): named abilities granted to roles and switched on or off
 * per person. Spec docs/superpowers/specs/2026-12-01-special-permissions-design.md.
 *
 * The check (hasPermission): no user → false; admin → true (admins hold every permission, even a
 * retired or unknown key); a key not in the catalog or retired → false; an unexpired person grant
 * `deny` → false, `allow` → true; a role grant for the person's role → true; else false. An
 * expired person grant is ignored (falls back to the role); its row stays for history.
 *
 * A role list (roleListAllows) stays an array of strings: a role id matches the person's role
 * (case-insensitive, never blocked by a person-level deny), `perm:<key>` asks hasPermission.
 *
 * Speed: a per-request memo, and a short per-app cache (appMap, keyed by user id + role) dropped
 * on every write here, on a permission-cache reset and on an access-stamp bump. It never relies
 * on the optional permission cache being on.
 */

const PERMS = 'nivaro_permissions'
const GRANTS = 'nivaro_permission_grants'
const TTL_MS = 30_000
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const CUSTOM_PREFIX = 'custom.'
const NOTE_MAX = 2000
const TEXT_MAX = 4000

export type PermissionSource = 'core' | 'extension' | 'custom'

export interface PermissionRow {
  key: string
  label: string
  description: string | null
  unlocks: string | null
  source: PermissionSource
  extension_id: string | null
  created_at: unknown
  created_by: string | null
  retired_at: unknown
  seeded_at: unknown
  /** Code marks it as one to give with care (the admin page says so). Admin-made: false. */
  sensitive: boolean
  /** The Nivaro version that last registered it (code-defined); null for admin-made. */
  registered_version?: string | null
  /**
   * Every role holds it (a standing rule, not grant rows): any person whose role may sign in
   * (app_access not false), unless Removed. Set by code's `defaultRoles: '*'` on the first
   * registration; an admin may switch it off (then role grants decide).
   */
  default_all_roles: boolean
}

export interface PermissionDef {
  key: string
  label: string
  description?: string
  unlocks?: string
  /**
   * Role NAMES, seeded as role grants the first time this key is registered on a database.
   * '*' = every role, now and later, that may sign in (a standing rule: default_all_roles).
   */
  defaultRoles?: string[] | '*'
  /** Give with care: the admin page marks it. Stored on every registration. */
  sensitive?: boolean
}

/** A refusal with the house shape: HTTP status + code + message (+ extras such as used_by). */
export class SpecialPermissionError extends Error {
  statusCode: number
  code: string
  extras?: Record<string, unknown>
  constructor(statusCode: number, code: string, message: string, extras?: Record<string, unknown>) {
    super(message)
    this.name = 'SpecialPermissionError'
    this.statusCode = statusCode
    this.code = code
    this.extras = extras
  }
}

// ── cache ──

/** Effective keys per person, per app: key = `<user id lower>\0<role lower>`. */
const cache = appMap<string, Answer>()
/**
 * Read-error answers, kept ERROR_TTL_MS so a struggling database is not asked again on every
 * gated call (same key as `cache`). Never replaces the last good answer in `cache`.
 */
const errorAnswers = appMap<string, { set: Set<string>; known: boolean; until: number }>()
const ERROR_TTL_MS = 5_000
/** One answer per request (View-as, API keys and OAuth tokens all reach here as the person). */
const perRequest = new WeakMap<FastifyRequest, { who: string; p: Promise<Set<string>> }>()
/** Moves on every drop: a fill that started before it is not stored. */
let fillGeneration = 0
const changeListeners = new Set<(userIds: string[]) => void>()

/** Drops every cached answer (this app's inside an app; every app's outside one). */
export function dropPermissionCache(): void {
  fillGeneration = (fillGeneration + 1) % Number.MAX_SAFE_INTEGER
  cache.clear()
  errorAnswers.clear()
}

onPermissionCacheReset(() => dropPermissionCache())
onAccessStampBump(() => dropPermissionCache())

/** Called after a write here changed what these people hold (ids as stored in nivaro_users). */
export function onPermissionsChanged(fn: (userIds: string[]) => void): () => void {
  changeListeners.add(fn)
  return () => {
    changeListeners.delete(fn)
  }
}

function whoKey(user: User): string {
  return `${String(user.id).toLowerCase()}\u0000${String(user.role ?? '').toLowerCase()}`
}

/** A stored date/time as epoch ms (Date, ISO text, or a number), or null. */
function timeOf(v: unknown): number | null {
  if (v == null || v === '') return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime()
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v)
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : t
}

/** A stored boolean from any engine (true / 1 / '1'). */
function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1'
}

type SignInPerson = { id?: unknown; role?: unknown; account_kind?: string | null }

/**
 * THE rule for every-role keys: a person holds them exactly when they may sign in — the sign-in
 * gate's own rule (auth/role-sign-in.ts roleAllowsSignIn): no role, or a role whose row is
 * missing, or a role with app access on → yes; a role with app access off → only a machine
 * account (account_kind set); the Hub smoke identity never. `role` is the person's role row (or
 * undefined when they have none / it is missing). The evaluator, the strict reader, the routes
 * and the SQL twin below all follow it.
 */
export function personSignInAllowed(
  role: { app_access?: unknown } | null | undefined,
  person: { account_kind?: string | null }
): boolean {
  if (isHubSmokeAccount(person)) return false
  return roleAllowsSignIn(role, person)
}

/**
 * The same rule in SQL on a `nivaro_users` alias (`u`): bound, no id lists. Used inside a
 * `where` callback.
 */
export function whereUserSignInAllowed(w: Knex.QueryBuilder, u = 'u'): Knex.QueryBuilder {
  const roleRow = (qb: Knex.QueryBuilder) =>
    qb.select(db.raw('1')).from('nivaro_roles as rr').whereRaw(`rr.id = ${u}.role`)
  return w
    .where((x) =>
      x.whereNull(`${u}.account_kind`).orWhereRaw(`LOWER(${u}.account_kind) <> ?`, ['hub_smoke'])
    )
    .where((x) =>
      x
        .whereNull(`${u}.role`)
        .orWhereNotExists(roleRow)
        .orWhereExists((qb) =>
          roleRow(qb).where((r) => r.whereNull('rr.app_access').orWhereNot('rr.app_access', false))
        )
        .orWhere((m) => m.whereNotNull(`${u}.account_kind`).whereNot(`${u}.account_kind`, ''))
    )
}

/**
 * May this person sign in (personSignInAllowed), reading their role row — and, only when that
 * role keeps people out and the caller did not pass `account_kind`, their own row. Throws on a
 * read error.
 */
export async function personMaySignIn(person: SignInPerson): Promise<boolean> {
  if (isHubSmokeAccount({ account_kind: person.account_kind ?? null })) return false
  if (person.role == null || person.role === '') return personSignInAllowed(null, person)
  const role = (await db('nivaro_roles')
    .where({ id: String(person.role) })
    .first('app_access')) as { app_access?: unknown } | undefined
  if (personSignInAllowed(role, { account_kind: null })) return true
  let kind = person.account_kind
  if (kind === undefined && person.id != null && person.id !== '') {
    const row = (await db('nivaro_users')
      .where({ id: String(person.id) })
      .first('account_kind')) as { account_kind?: string | null } | undefined
    kind = row?.account_kind ?? null
  }
  return personSignInAllowed(role, { account_kind: kind ?? null })
}

/** Keys code declares with `defaultRoles: '*'` in this process. */
function declaredEveryRole(): string[] {
  const out: string[] = []
  for (const { def } of declared.values()) if (def.defaultRoles === '*') out.push(def.key)
  return out
}

/**
 * What one evaluation learned before a read failed: used by the read-error answer (readError)
 * so it never reopens what is known to be closed.
 */
interface Facts {
  /** Keys the catalog has that are NOT open to every role (switched off, or retired). */
  closed?: Set<string>
  /** This person's live Removed keys. */
  denied?: Set<string>
  /** Whether this person's role exists and may sign in. */
  maySignIn?: boolean
}

/** Per app: the closed set from the last catalog read that worked (see Facts.closed). */
const lastClosed = appMap<'closed', Set<string>>()
/** Per app: each person's Removed keys as last known here (lower-case user id). */
const lastDenied = appMap<string, Set<string>>()

function noteDenied(uid: string, deny: Set<string>): void {
  if (lastDenied.size >= 20_000) lastDenied.clear()
  lastDenied.set(uid, deny)
}

/** One evaluated answer, as cached. */
interface Answer {
  set: Set<string>
  /** Fresh until (min of TTL and the earliest person-grant end). */
  until: number
  /** When it was read (a read-error answer may lean on it only for a short while). */
  at: number
  /** Keys held ONLY through a person allow with an end date: when that ends. */
  ends: Map<string, number>
  /** Sensitive keys (catalog flag, or code's declaration for a key the catalog lacks). */
  sensitive: Set<string>
}

/** How old a last good answer may be and still stand in for a failed read. */
const STALE_MAX_MS = 2 * TTL_MS

async function compute(user: User, facts: Facts = {}): Promise<Answer> {
  const now = Date.now()
  let until = now + TTL_MS
  const catalogRows = (await db(PERMS).select(
    'key',
    'retired_at',
    'default_all_roles',
    'sensitive'
  )) as Array<{
    key: string
    retired_at: unknown
    default_all_roles: unknown
    sensitive: unknown
  }>
  facts.closed = new Set(
    catalogRows
      .filter((r) => r.retired_at != null || !truthy(r.default_all_roles))
      .map((r) => r.key)
  )
  lastClosed.set('closed', facts.closed)
  const inCatalog = new Set(catalogRows.map((r) => r.key))
  const live = catalogRows.filter((r) => r.retired_at == null)
  const active = new Set(live.map((r) => r.key))
  // Every role holds these: the catalog's rule, or — for a key this app's catalog does not have
  // yet (a tenant not synced) — what code declares in this process.
  const everyRole = new Set(live.filter((r) => truthy(r.default_all_roles)).map((r) => r.key))
  const fromCode = [...declared.keys()].filter((k) => !inCatalog.has(k))
  for (const k of declaredEveryRole()) if (!inCatalog.has(k)) everyRole.add(k)
  const sensitive = new Set(catalogRows.filter((r) => truthy(r.sensitive)).map((r) => r.key))
  for (const k of fromCode) if (declared.get(k)?.def.sensitive === true) sensitive.add(k)
  const ends = new Map<string, number>()
  if (await isAdminRole(user))
    return { set: new Set([...active, ...fromCode]), until, at: now, ends, sensitive }
  const uid = String(user.id).toLowerCase()
  const role = user.role ? String(user.role).toLowerCase() : null
  const rows = (await db(GRANTS)
    .where((q) => {
      q.where({ subject_kind: 'user', subject_id: uid })
      if (role) q.orWhere({ subject_kind: 'role', subject_id: role })
    })
    .select('permission_key', 'subject_kind', 'effect', 'expires_at')) as Array<{
    permission_key: string
    subject_kind: string
    effect: string
    expires_at: unknown
  }>
  const allow = new Set<string>()
  const allowEnds = new Map<string, number>()
  const deny = new Set<string>()
  const byRole = new Set<string>()
  for (const g of rows) {
    if (g.subject_kind === 'user') {
      const exp = timeOf(g.expires_at)
      if (exp != null && exp <= now) continue
      if (exp != null && exp < until) until = exp
      if (g.effect === 'deny') deny.add(g.permission_key)
      else if (g.effect === 'allow') {
        allow.add(g.permission_key)
        if (exp != null) allowEnds.set(g.permission_key, exp)
      }
    } else if (g.subject_kind === 'role' && g.effect !== 'deny') {
      byRole.add(g.permission_key)
    }
  }
  facts.denied = deny
  noteDenied(uid, deny)
  // The Hub smoke identity holds the plain (not sensitive) every-role keys only — its signed-in
  // reads passed before special permissions — and nothing from roles or person grants.
  if (isHubSmokeAccount(user)) {
    const set = new Set<string>()
    for (const key of everyRole) if (!deny.has(key) && !sensitive.has(key)) set.add(key)
    return { set, until, at: now, ends, sensitive }
  }
  const maySignIn = everyRole.size > 0 ? await personMaySignIn(user) : false
  if (everyRole.size > 0) facts.maySignIn = maySignIn
  const set = new Set<string>()
  for (const key of new Set([...active, ...everyRole])) {
    if (deny.has(key)) continue
    if (everyRole.has(key) && maySignIn) set.add(key)
    else if (active.has(key) && byRole.has(key)) set.add(key)
    else if (active.has(key) && allow.has(key)) {
      set.add(key)
      // Held only through a timed Added: it ends then.
      const end = allowEnds.get(key)
      if (end != null) ends.set(key, end)
    }
  }
  return { set, until, at: now, ends, sensitive }
}

async function cachedSet(user: User): Promise<Set<string>> {
  return (await cachedAnswer(user)).set
}

/**
 * The person's keys and whether they are KNOWN: false when a read failed and the answer is the
 * read-error fallback (no fresh last answer) — a client must then keep its old behaviour.
 */
async function cachedAnswer(user: User): Promise<{ set: Set<string>; known: boolean }> {
  const key = whoKey(user)
  const hit = cache.get(key)
  const now = Date.now()
  if (hit && hit.until > now) return { set: hit.set, known: true }
  const failed = errorAnswers.get(key)
  if (failed && failed.until > now) return failed
  const gen = fillGeneration
  const facts: Facts = {}
  let out: Answer
  try {
    out = await compute(user, facts)
  } catch {
    // Tables not there yet (an app behind migration 600) or a read failed: answered by
    // readError and kept a few seconds (never in place of the last good answer).
    const answer = await readError(user, facts, hit ?? null)
    if (gen === fillGeneration) {
      if (errorAnswers.size >= 20_000) errorAnswers.clear()
      errorAnswers.set(key, { ...answer, until: Date.now() + ERROR_TTL_MS })
    }
    return answer
  }
  errorAnswers.delete(key)
  if (gen === fillGeneration) {
    if (cache.size >= 20_000) cache.clear()
    cache.set(key, out)
  }
  return { set: out.set, known: true }
}

/**
 * The answer when a read failed (kept ERROR_TTL_MS, see cachedSet), in order:
 *  1. this person's last good answer in this app if it is at most STALE_MAX_MS old (~60 s),
 *     sensitive keys included, without a key held only through a timed Added that has ended
 *     since;
 *  2. else, only when this person's role read worked and the role may sign in: the keys code
 *     opens to every role (they were open before), minus any key known to be closed — switched
 *     off or retired in a catalog read that worked (this evaluation's, else the app's last) — or
 *     Removed for this person (this evaluation's grants read, else what this process last knew,
 *     including its own writes). Sensitive ones are left out, EXCEPT when the catalog table does
 *     not exist (an app behind migration 600: a cloud tenant before /admin/migrate, a Hub shared
 *     app not yet migrated): there are no grants yet, so every-role keys are what they were
 *     before special permissions — open. Admins then hold every declared key; the Hub smoke
 *     identity only the plain every-role keys;
 *  3. else nothing.
 */
async function readError(
  user: User,
  facts: Facts,
  stale: Answer | null
): Promise<{ set: Set<string>; known: boolean }> {
  const now = Date.now()
  if (stale && now - stale.at <= STALE_MAX_MS) {
    const out = new Set<string>()
    for (const key of stale.set) {
      const end = stale.ends.get(key)
      if (end != null && end <= now) continue
      out.add(key)
    }
    return { set: out, known: true }
  }
  const noTables = await catalogMissing()
  if (noTables) {
    try {
      if (await isAdminRole(user)) return { set: new Set(declared.keys()), known: true }
    } catch {
      /* judged as a person below */
    }
  }
  const smoke = isHubSmokeAccount(user)
  let maySignIn = smoke ? true : facts.maySignIn
  if (maySignIn === undefined) {
    try {
      maySignIn = await personMaySignIn(user)
    } catch {
      return { set: new Set(), known: false }
    }
  }
  if (!maySignIn) return { set: new Set(), known: noTables }
  const closed = facts.closed ?? lastClosed.get('closed') ?? new Set<string>()
  const denied = facts.denied ?? lastDenied.get(String(user.id).toLowerCase())
  const out = new Set<string>()
  for (const { def } of declared.values()) {
    if (def.defaultRoles !== '*') continue
    if (def.sensitive === true && (smoke || !noTables)) continue
    if (closed.has(def.key) || denied?.has(def.key)) continue
    out.add(def.key)
  }
  return { set: out, known: noTables }
}

/** The permission catalog table does not exist (migration 600 not run here). False on an error. */
async function catalogMissing(): Promise<boolean> {
  try {
    return !(await db.schema.hasTable(PERMS))
  } catch {
    return false
  }
}

/**
 * The person's effective keys. Admins: every non-retired key. A COPY: the answer is cached and
 * shared (per app and per request), so a caller that changes what it got changes nothing else.
 */
export async function permissionsOf(user: User, req?: FastifyRequest): Promise<Set<string>> {
  return new Set(await heldKeys(user, req))
}

/**
 * permissionsOf, or null when it is not known (a read failed and only the read-error fallback
 * answers). /auth/me then leaves the field out so apps keep their old behaviour.
 */
export async function permissionsKnownOf(user: User): Promise<Set<string> | null> {
  if (!user?.id) return new Set()
  const { set, known } = await cachedAnswer(user)
  return known ? new Set(set) : null
}

/** The shared, cached answer — read-only, for this module's own checks. */
function heldKeys(user: User, req?: FastifyRequest): Promise<ReadonlySet<string>> {
  if (!user?.id) return Promise.resolve(new Set())
  if (!req) return cachedSet(user)
  const who = whoKey(user)
  const memo = perRequest.get(req)
  if (memo && memo.who === who) return memo.p
  const p = cachedSet(user)
  perRequest.set(req, { who, p })
  return p
}

const STRICT_CHUNK = 500

/**
 * Which of `keys` each person holds — the same rules as the check (admins hold every key;
 * retired → no; person Removed → no; Added, a role grant, or an every-role key with a role that
 * may sign in → yes; a key this app's catalog lacks: only an every-role key code declares here).
 * For a caller that must not act on an unknown answer (retention): a fixed number of reads, any
 * read error THROWS, nothing is cached and there is no "open before" fallback. Answers a map by
 * lower-case user id (every person passed in has an entry).
 */
export async function keysHeldByOrThrow(
  users: Array<{ id: string; role: string | null; account_kind?: string | null }>,
  keys: string[]
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  const people = users.filter((u) => u?.id != null && String(u.id) !== '')
  for (const u of people) out.set(String(u.id).toLowerCase(), new Set())
  const wanted = [...new Set(keys.filter((k) => typeof k === 'string' && k !== ''))]
  if (people.length === 0 || wanted.length === 0) return out
  const now = Date.now()

  const catalog = await selectInChunks(
    wanted,
    STRICT_CHUNK,
    async (chunk) =>
      (await whereInList(db(PERMS), 'key', chunk).select(
        'key',
        'retired_at',
        'default_all_roles'
      )) as Array<{ key: string; retired_at: unknown; default_all_roles: unknown }>
  )
  const byKey = new Map(catalog.map((r) => [r.key, r]))
  const declaredStar = new Set(declaredEveryRole())
  const everyRole = new Set<string>()
  const live = new Set<string>()
  for (const k of wanted) {
    const row = byKey.get(k)
    if (row) {
      if (row.retired_at != null) continue
      live.add(k)
      if (truthy(row.default_all_roles)) everyRole.add(k)
    } else if (declaredStar.has(k)) {
      everyRole.add(k)
    }
  }

  const roleIds = [...new Set(people.map((u) => u.role).filter((r): r is string => !!r))]
  const roles = await selectInChunks(
    roleIds,
    STRICT_CHUNK,
    async (chunk) =>
      (await whereInList(db('nivaro_roles'), 'id', chunk).select(
        'id',
        'admin_access',
        'app_access'
      )) as Array<{ id: string; admin_access: unknown; app_access: unknown }>
  )
  const roleBy = new Map(roles.map((r) => [String(r.id).toLowerCase(), r]))
  // The sign-in rule lets a machine account through a role that keeps people out: read the kind
  // of anyone in such a role the caller did not give one for (one more read, only then).
  const kindOf = new Map<string, string | null>()
  for (const u of people)
    if (u.account_kind !== undefined) kindOf.set(String(u.id).toLowerCase(), u.account_kind)
  const needKind = people
    .filter((u) => {
      if (u.account_kind !== undefined || !u.role) return false
      const r = roleBy.get(String(u.role).toLowerCase())
      return !!r && !personSignInAllowed(r, { account_kind: null })
    })
    .map((u) => String(u.id))
  if (needKind.length > 0) {
    const rows = await selectInChunks(
      needKind,
      STRICT_CHUNK,
      async (chunk) =>
        (await whereInList(db('nivaro_users'), 'id', chunk).select('id', 'account_kind')) as Array<{
          id: string
          account_kind: string | null
        }>
    )
    for (const r of rows) kindOf.set(String(r.id).toLowerCase(), r.account_kind ?? null)
  }

  const grants = live.size
    ? await selectInChunks(
        [...live],
        STRICT_CHUNK,
        async (chunk) =>
          (await whereInList(db(GRANTS), 'permission_key', chunk).select(
            'permission_key',
            'subject_kind',
            'subject_id',
            'effect',
            'expires_at'
          )) as Array<{
            permission_key: string
            subject_kind: string
            subject_id: string
            effect: string
            expires_at: unknown
          }>
      )
    : []
  const personal = new Map<string, Map<string, string>>()
  const roleHas = new Map<string, Set<string>>()
  for (const g of grants) {
    const sid = String(g.subject_id).toLowerCase()
    if (g.subject_kind === 'user') {
      const exp = timeOf(g.expires_at)
      if (exp != null && exp <= now) continue
      const m = personal.get(sid) ?? new Map<string, string>()
      m.set(g.permission_key, g.effect)
      personal.set(sid, m)
    } else if (g.subject_kind === 'role' && g.effect !== 'deny') {
      const set = roleHas.get(sid) ?? new Set<string>()
      set.add(g.permission_key)
      roleHas.set(sid, set)
    }
  }

  for (const u of people) {
    const uid = String(u.id).toLowerCase()
    const held = out.get(uid) as Set<string>
    const rid = u.role ? String(u.role).toLowerCase() : null
    const role = rid ? roleBy.get(rid) : undefined
    if (role && truthy(role.admin_access)) {
      for (const k of wanted) held.add(k)
      continue
    }
    const maySignIn = personSignInAllowed(role, { account_kind: kindOf.get(uid) ?? null })
    const mine = personal.get(uid)
    const viaRole = rid ? roleHas.get(rid) : undefined
    for (const k of wanted) {
      const effect = mine?.get(k)
      if (effect === 'deny') continue
      if (everyRole.has(k) && maySignIn) held.add(k)
      else if (live.has(k) && (effect === 'allow' || viaRole?.has(k))) held.add(k)
    }
  }
  return out
}

export async function hasPermission(
  user: User | null | undefined,
  key: string,
  req?: FastifyRequest
): Promise<boolean> {
  if (!user?.id || typeof key !== 'string' || key === '') return false
  try {
    if (await isAdminRole(user)) return true
  } catch {
    return false
  }
  return (await heldKeys(user, req)).has(key)
}

/**
 * The one answer for "may this person pass this role list". `isAdmin` and `emptyMeans` are the
 * site's own (an empty list keeps the meaning it had before). Reads permissions only when the
 * list names one.
 */
export async function roleListAllows(
  user: User | null | undefined,
  list: readonly string[] | null | undefined,
  opts: { isAdmin: boolean; emptyMeans: boolean; req?: FastifyRequest }
): Promise<boolean> {
  if (opts.isAdmin) return true
  if (!list || list.length === 0) return opts.emptyMeans
  const needsPerms = list.some((e) => typeof e === 'string' && permKeyOf(e) !== null)
  const permissions = needsPerms && user?.id ? await heldKeys(user, opts.req) : new Set<string>()
  return listAllows(
    list,
    { roleId: user?.role ? String(user.role) : null, isAdmin: false, permissions },
    opts.emptyMeans
  )
}

// ── notices ──

function announce(userIds: Iterable<string>): void {
  const ids = [...new Set([...userIds].map((x) => String(x ?? '')).filter(Boolean))]
  if (ids.length === 0) return
  const tenant = currentTenantKey()
  try {
    const io = getIo()
    if (io) {
      for (const id of ids)
        io.to(ownUserRoom(id, tenant)).emit('permissions:changed', { user_ids: [id] })
    }
  } catch {
    /* best-effort */
  }
  for (const fn of changeListeners) {
    try {
      fn(ids)
    } catch {
      /* one listener never stops the rest */
    }
  }
}

async function usersOfRoles(roleIds: string[]): Promise<string[]> {
  const ids = [...new Set(roleIds.map((r) => String(r).toLowerCase()).filter(Boolean))]
  if (ids.length === 0) return []
  const rows = (await db('nivaro_users').whereIn('role', ids).select('id')) as Array<{
    id: string
  }>
  return rows.map((r) => String(r.id))
}

/** Everyone a change to this key's grants can reach: users of granted roles + person grants. */
async function holdersOf(keys: string[]): Promise<string[]> {
  if (keys.length === 0) return []
  const rows = (await db(GRANTS)
    .whereIn('permission_key', keys)
    .select('subject_kind', 'subject_id')) as Array<{ subject_kind: string; subject_id: string }>
  const roles = rows.filter((r) => r.subject_kind === 'role').map((r) => String(r.subject_id))
  const people = rows.filter((r) => r.subject_kind === 'user').map((r) => String(r.subject_id))
  const lower = new Set(people.map((p) => p.toLowerCase()))
  // Person grants carry the id lowered; answer the stored nivaro_users spelling (socket rooms).
  const stored =
    people.length > 0
      ? ((await db('nivaro_users').whereIn('id', people).select('id')) as Array<{ id: string }>)
          .map((r) => String(r.id))
          .filter((id) => lower.has(id.toLowerCase()))
      : []
  return [...new Set([...(await usersOfRoles(roles)), ...stored])]
}

// ── catalog ──

/** A catalog row as read from any engine: `sensitive` comes back as 0/1, '0'/'1' or a boolean. */
export function permissionRowOf(row: Record<string, unknown>): PermissionRow {
  return {
    ...(row as unknown as PermissionRow),
    sensitive: truthy(row.sensitive),
    default_all_roles: truthy(row.default_all_roles)
  }
}

async function readPermission(key: string): Promise<PermissionRow | null> {
  const row = (await db(PERMS).where({ key }).first()) as Record<string, unknown> | undefined
  return row ? permissionRowOf(row) : null
}

/** Every catalog row (retired ones too, flagged by retired_at), sorted by key. */
export async function listPermissions(): Promise<PermissionRow[]> {
  const rows = (await db(PERMS).select('*').orderBy('key', 'asc')) as Array<Record<string, unknown>>
  return rows.map(permissionRowOf)
}

async function mustRead(key: string): Promise<PermissionRow> {
  const row = typeof key === 'string' && key !== '' ? await readPermission(key) : null
  if (!row) throw new SpecialPermissionError(404, 'PERMISSION_NOT_FOUND', 'No such permission')
  return row
}

function text(v: unknown, max = TEXT_MAX): string | null {
  if (v == null) return null
  const s = String(v).trim()
  return s === '' ? null : s.slice(0, max)
}

function nameOf(u: { first_name?: string | null; last_name?: string | null; email?: string }) {
  const n = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
  return n || u.email || 'someone'
}

// ── code registry ──

export type CodeSource = { kind: 'core' | 'extension'; extensionId?: string }

/**
 * What this process's code declares (core + loaded extensions), by key. The same code runs for
 * every app of the process, so one registry serves them all; each app's catalog is written from
 * it (syncDeclaredPermissions) on that app's own database.
 */
const declared = new Map<string, { def: PermissionDef; source: CodeSource }>()
/**
 * Extensions whose register() finished in this process. Only their keys may be retired: an
 * extension that is absent here or failed to load keeps its keys (another process, or the next
 * boot, may well have it).
 */
const loadedExtensions = new Set<string>()

/** Keys only core may declare: an extension can never revive a dropped core key (core code
 *  keeps dormant gates for some) or shadow one core will add later. */
const CORE_PREFIX = 'core.'

function checkedDef(def: PermissionDef, source: CodeSource): { key: string; label: string } {
  const key = typeof def?.key === 'string' ? def.key.trim() : ''
  if (!KEY_RE.test(key) || key.startsWith(CUSTOM_PREFIX))
    throw new SpecialPermissionError(400, 'INVALID_KEY', `Invalid permission key "${key}"`)
  if (source?.kind !== 'core' && key.toLowerCase().startsWith(CORE_PREFIX))
    throw new SpecialPermissionError(
      400,
      'CORE_KEY_RESERVED',
      `"${key}": keys starting with "core." belong to Nivaro itself; an extension uses its own prefix`
    )
  const label = text(def.label, 200)
  if (!label) throw new SpecialPermissionError(400, 'LABEL_REQUIRED', 'A permission needs a name')
  if (
    def.defaultRoles !== undefined &&
    def.defaultRoles !== '*' &&
    !(Array.isArray(def.defaultRoles) && def.defaultRoles.every((r) => typeof r === 'string'))
  )
    throw new SpecialPermissionError(
      400,
      'INVALID_DEFAULT_ROLES',
      `"${key}": defaultRoles is a list of role names or '*'`
    )
  return { key, label }
}

function sameSource(a: CodeSource, b: CodeSource): boolean {
  return a.kind === b.kind && (a.extensionId ?? null) === (b.extensionId ?? null)
}

/**
 * Code declares a permission without touching a database (an extension's register(), core at
 * boot). Refused: a bad key or name, and a key another source already declared (core first, then
 * extensions in load order — the first one keeps it). The same source declaring again replaces
 * its own definition (an extension reloaded).
 */
export function declarePermission(def: PermissionDef, source: CodeSource): string {
  const { key } = checkedDef(def, source)
  const had = declared.get(key)
  if (had && !sameSource(had.source, source))
    throw new SpecialPermissionError(
      409,
      'KEY_TAKEN',
      `"${key}" is already declared by ${
        had.source.kind === 'core' ? 'core' : `extension ${had.source.extensionId ?? '?'}`
      }`
    )
  declared.set(key, { def: { ...def, key }, source })
  return key
}

/** An extension unloaded or reloading: its declarations go (core's never do). */
export function forgetDeclaredPermissions(extensionId: string): void {
  loadedExtensions.delete(extensionId)
  for (const [key, d] of declared)
    if (d.source.kind === 'extension' && d.source.extensionId === extensionId) declared.delete(key)
}

/** The loader: this extension's register() finished, so what it did not declare may retire. */
export function markExtensionLoaded(extensionId: string): void {
  loadedExtensions.add(extensionId)
}

/** Extensions whose register() finished in this process. */
export function loadedPermissionExtensions(): Set<string> {
  return new Set(loadedExtensions)
}

/** Strict `x.y.z` → numbers; anything else (`0.0.0-dev`, a pre-release, empty) is unknown. */
function versionParts(v: unknown): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/**
 * May a process of version `mine` retire a key last registered by version `theirs`? Only when
 * both are known and `theirs` is not newer: an older replica restarting mid-rollout never
 * switches off what newer code added.
 */
export function mayRetireVersion(theirs: unknown, mine: unknown): boolean {
  const a = versionParts(theirs)
  const b = versionParts(mine)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return true
}

/** Every key code declares in this process (core + loaded extensions). */
export function declaredPermissionKeys(): Set<string> {
  return new Set(declared.keys())
}

/**
 * Writes the declared permissions to the current database (registerPermission each; one bad
 * definition is logged and skipped), then, unless `kinds` narrows the write, retires the
 * code-defined keys nothing declares any more. Answers the keys that could not be written.
 */
export async function syncDeclaredPermissions(opts?: {
  kinds?: Array<'core' | 'extension'>
  retire?: boolean
}): Promise<{ failed: string[] }> {
  const failed: string[] = []
  for (const { def, source } of [...declared.values()]) {
    if (opts?.kinds && !opts.kinds.includes(source.kind)) continue
    try {
      await registerPermission(def, source)
    } catch (err) {
      failed.push(def.key)
      // biome-ignore lint/suspicious/noConsole: a permission code declares but could not store must show in the server log
      console.warn(
        `[special-permissions] ${def.key}: not registered — ${(err as Error)?.message ?? err}`
      )
    }
  }
  if (opts?.retire ?? !opts?.kinds) await retireUnregistered(declaredPermissionKeys())
  return { failed }
}

/**
 * Code registers a permission (core or an extension's register()). Upserts the catalog row and
 * clears retired_at; the first time the key is seen on this database its `defaultRoles` (role
 * names) are seeded as role grants and seeded_at is set — never again, so an admin's later
 * change sticks. A named role that does not exist is skipped with one warning.
 */
export async function registerPermission(def: PermissionDef, source: CodeSource): Promise<void> {
  const { key, label } = checkedDef(def, source)
  declarePermission(def, source)
  const fields = {
    label,
    description: text(def.description),
    unlocks: text(def.unlocks),
    source: source.kind,
    extension_id: source.kind === 'extension' ? text(source.extensionId, 100) : null,
    retired_at: null,
    sensitive: def.sensitive === true,
    registered_version: text(NIVARO_VERSION, 32)
  }
  const existing = await readPermission(key)
  if (existing?.source === 'custom')
    throw new SpecialPermissionError(
      409,
      'KEY_TAKEN',
      `"${key}" is an admin-made permission; code cannot take it over`
    )
  let created = false
  let unretired = 0
  if (existing) {
    // Bringing a retired key back gives access again to every holder: only the process whose
    // update actually lifts retired_at logs and announces it (replicas boot together).
    if (existing.retired_at != null)
      unretired = Number(
        await db(PERMS).where({ key }).whereNotNull('retired_at').update({ retired_at: null })
      )
    await db(PERMS).where({ key }).update(fields)
  } else {
    try {
      await db(PERMS).insert({ key, ...fields, created_at: new Date() })
      created = true
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      await db(PERMS).where({ key }).update(fields)
    }
  }
  if (created) {
    await logActivity({
      action: 'permission-register',
      user: null,
      collection: PERMS,
      item: key,
      comment: `Registered special permission "${label}" (${key}) from ${
        source.kind === 'extension' ? (fields.extension_id ?? 'an extension') : 'core'
      }`
    })
  }
  await seedDefaults(key, label, def.defaultRoles ?? [])
  dropPermissionCache()
  if (unretired > 0) {
    await logActivity({
      action: 'permission-unretire',
      user: null,
      collection: PERMS,
      item: key,
      comment: `Brought back special permission "${label}" (${key}): registered by code again`
    })
    announce(await holdersOf([key]).catch(() => []))
  }
}

async function seedDefaults(key: string, label: string, names: string[] | '*'): Promise<void> {
  // Claim the seed: only one process (and only once per database) gets past this update.
  const claimed = await db(PERMS)
    .where({ key })
    .whereNull('seeded_at')
    .update({ seeded_at: new Date() })
  if (!claimed) return
  const every = names === '*'
  const list = Array.isArray(names) ? names : []
  const wanted = [...new Set(list.map((n) => String(n ?? '').trim()).filter(Boolean))]
  if (!every && wanted.length === 0) return
  try {
    if (every) {
      // '*' is a standing rule, never grant rows: every role, now and later, that may sign in.
      await db(PERMS).where({ key }).update({ default_all_roles: true })
      await logActivity({
        action: 'permission-every-role-on',
        user: null,
        collection: PERMS,
        item: key,
        comment: `Gave special permission "${label}" (${key}) to every role (default)`
      })
      return
    }
    const roles = (await db('nivaro_roles').select('id', 'name')) as Array<{
      id: string
      name: string | null
    }>
    const byName = new Map(roles.map((r) => [String(r.name ?? '').toLowerCase(), r]))
    const missing: string[] = []
    const targets: Array<{ id: string; name: string | null }> = []
    for (const name of wanted) {
      const role = byName.get(name.toLowerCase())
      if (role) targets.push(role)
      else missing.push(name)
    }
    for (const role of targets) {
      const roleId = String(role.id).toLowerCase()
      try {
        await db(GRANTS).insert({
          permission_key: key,
          subject_kind: 'role',
          subject_id: roleId,
          effect: 'allow',
          granted_by: null,
          granted_at: new Date(),
          note: 'Default role'
        })
      } catch (err) {
        if (!isUniqueViolation(err)) throw err
        continue
      }
      await logActivity({
        action: 'permission-grant-role',
        user: null,
        collection: GRANTS,
        item: key,
        comment: `Gave special permission "${label}" (${key}) to role ${role.name ?? role.id} (default role)`
      })
    }
    if (missing.length > 0)
      // biome-ignore lint/suspicious/noConsole: a skipped default role must be visible in the server log
      console.warn(
        `[special-permissions] ${key}: default role(s) not found, skipped: ${missing.join(', ')}`
      )
  } catch (err) {
    // The seed did not finish: let the next registration try again.
    await db(PERMS)
      .where({ key })
      .update({ seeded_at: null })
      .catch(() => undefined)
    throw err
  }
}

/**
 * After extensions load: code-defined keys not registered this boot are retired (grants kept).
 * Never retired: a key an extension owns unless that extension loaded in this process (absent or
 * failed = keep), and a key last registered by a newer version than this process's (or by an
 * unknown version). `opts` overrides both for tests; the defaults are this process's own.
 */
export async function retireUnregistered(
  registeredKeys: Set<string>,
  opts?: { loadedExtensions?: ReadonlySet<string>; version?: string }
): Promise<void> {
  const loaded = opts?.loadedExtensions ?? loadedExtensions
  const version = opts?.version ?? NIVARO_VERSION
  const rows = (await db(PERMS)
    .whereNot({ source: 'custom' })
    .whereNull('retired_at')
    .select('key', 'label', 'source', 'extension_id', 'registered_version')) as Array<{
    key: string
    label: string
    source: string
    extension_id: string | null
    registered_version: string | null
  }>
  const gone = rows.filter(
    (r) =>
      !registeredKeys.has(r.key) &&
      (r.source !== 'extension' || (r.extension_id != null && loaded.has(r.extension_id))) &&
      mayRetireVersion(r.registered_version, version)
  )
  if (gone.length === 0) return
  const keys = gone.map((r) => r.key)
  await db(PERMS).whereIn('key', keys).update({ retired_at: new Date() })
  dropPermissionCache()
  for (const r of gone) {
    await logActivity({
      action: 'permission-retire',
      user: null,
      collection: PERMS,
      item: r.key,
      comment: `Retired special permission "${r.label}" (${r.key}): no longer registered by code`
    })
  }
  announce(await holdersOf(keys).catch(() => []))
}

function slug(label: string): string {
  const s = label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100)
  return s || 'permission'
}

/** An admin makes a permission: key `custom.<slug>` (a number added when taken). */
export async function createCustom(
  def: { label: string; description?: string | null; unlocks?: string | null },
  by: User,
  req?: FastifyRequest
): Promise<PermissionRow> {
  const label = text(def?.label, 200)
  if (!label) throw new SpecialPermissionError(400, 'LABEL_REQUIRED', 'A permission needs a name')
  const base = `${CUSTOM_PREFIX}${slug(label)}`
  for (let n = 1; n <= 50; n++) {
    const key = n === 1 ? base : `${base}_${n}`
    if (await readPermission(key)) continue
    try {
      await db(PERMS).insert({
        key,
        label,
        description: text(def.description),
        unlocks: text(def.unlocks),
        source: 'custom',
        extension_id: null,
        created_at: new Date(),
        created_by: by?.id ?? null
      })
    } catch (err) {
      if (isUniqueViolation(err)) continue
      throw err
    }
    dropPermissionCache()
    await logActivity({
      action: 'permission-create',
      user: by?.id,
      collection: PERMS,
      item: key,
      comment: `Made special permission "${label}" (${key})`,
      req
    })
    return (await readPermission(key)) as PermissionRow
  }
  throw new SpecialPermissionError(409, 'KEY_TAKEN', 'Pick a different name')
}

function mustBeCustom(row: PermissionRow): void {
  if (row.source !== 'custom')
    throw new SpecialPermissionError(
      409,
      'NOT_CUSTOM',
      'This permission is defined in code; only admin-made permissions can be changed or deleted'
    )
}

/**
 * An admin changes a permission in one write: the text (label, description, unlocks — admin-made
 * keys only, NOT_CUSTOM otherwise; also when nothing at all is sent) and/or the "every role"
 * rule (any key source; off = only role and person grants decide). One UPDATE statement, so the
 * text and the rule change together or not at all; activity rows, the cache drop and
 * permissions:changed (to everyone, when the rule moved) follow it.
 */
export async function updatePermission(
  key: string,
  patch: {
    label?: string
    description?: string | null
    unlocks?: string | null
    default_all_roles?: boolean
  },
  by: User,
  req?: FastifyRequest
): Promise<PermissionRow> {
  const row = await mustRead(key)
  const textGiven =
    patch?.label !== undefined || patch?.description !== undefined || patch?.unlocks !== undefined
  const everyGiven = typeof patch?.default_all_roles === 'boolean'
  if (textGiven || !everyGiven) mustBeCustom(row)
  const next: Record<string, unknown> = {}
  if (patch?.label !== undefined) {
    const label = text(patch.label, 200)
    if (!label) throw new SpecialPermissionError(400, 'LABEL_REQUIRED', 'A permission needs a name')
    next.label = label
  }
  if (patch?.description !== undefined) next.description = text(patch.description)
  if (patch?.unlocks !== undefined) next.unlocks = text(patch.unlocks)
  const textKeys = Object.keys(next)
  const on = patch?.default_all_roles === true
  const everyMoved = everyGiven && row.default_all_roles !== on
  if (everyMoved) next.default_all_roles = on
  if (Object.keys(next).length === 0) return row
  await db(PERMS).where({ key }).update(next)
  if (everyMoved) {
    const closed = new Set(lastClosed.get('closed') ?? [])
    if (on) closed.delete(key)
    else closed.add(key)
    lastClosed.set('closed', closed)
  }
  dropPermissionCache()
  const label = String(next.label ?? row.label)
  if (textKeys.length > 0)
    await logActivity({
      action: 'permission-update',
      user: by?.id,
      collection: PERMS,
      item: key,
      comment: `Changed special permission "${label}" (${key}): ${textKeys.join(', ')}`,
      req
    })
  if (everyMoved) {
    await logActivity({
      action: on ? 'permission-every-role-on' : 'permission-every-role-off',
      user: by?.id,
      collection: PERMS,
      item: key,
      comment: on
        ? `Gave special permission "${label}" (${key}) to every role`
        : `Took special permission "${label}" (${key}) away from every role; role grants decide`,
      req
    })
    const people = (await db('nivaro_users')
      .select('id')
      .catch(() => [])) as Array<{ id: string }>
    announce(people.map((p) => String(p.id)))
  }
  return (await readPermission(key)) as PermissionRow
}

/** An admin switches a key's "every role" rule on or off (any key source). */
export function setDefaultAllRoles(
  key: string,
  on: boolean,
  by: User,
  req?: FastifyRequest
): Promise<PermissionRow> {
  return updatePermission(key, { default_all_roles: on }, by, req)
}

/** An admin changes an admin-made permission's text (NOT_CUSTOM for a code-defined one). */
export function updateCustom(
  key: string,
  patch: { label?: string; description?: string | null; unlocks?: string | null },
  by: User,
  req?: FastifyRequest
): Promise<PermissionRow> {
  return updatePermission(
    key,
    { label: patch?.label, description: patch?.description, unlocks: patch?.unlocks },
    by,
    req
  )
}

/** Refused while a role list names it (PERMISSION_IN_USE, with where). */
export async function deleteCustom(key: string, by: User, req?: FastifyRequest): Promise<void> {
  const row = await mustRead(key)
  mustBeCustom(row)
  const uses = await usedBy(key)
  if (uses.length > 0)
    throw new SpecialPermissionError(
      409,
      'PERMISSION_IN_USE',
      'This permission is still named in a role list; take it out there first',
      { used_by: uses }
    )
  const holders = await holdersOf([key])
  await db(GRANTS).where({ permission_key: key }).delete()
  await db(PERMS).where({ key }).delete()
  dropPermissionCache()
  await logActivity({
    action: 'permission-delete',
    user: by?.id,
    collection: PERMS,
    item: key,
    comment: `Deleted special permission "${row.label}" (${key})`,
    req
  })
  announce(holders)
}

// ── grants ──

/** Give (on) or take away (off) a permission from a whole role. */
export async function setRoleGrant(
  key: string,
  roleId: string,
  on: boolean,
  by: User,
  req?: FastifyRequest
): Promise<void> {
  const perm = await mustRead(key)
  const role = (await db('nivaro_roles')
    .where({ id: String(roleId ?? '') })
    .first('id', 'name')) as { id: string; name: string | null } | undefined
  if (!role) throw new SpecialPermissionError(404, 'ROLE_NOT_FOUND', 'No such role')
  const subject = String(role.id).toLowerCase()
  const where = { permission_key: key, subject_kind: 'role', subject_id: subject }
  const existing = await db(GRANTS).where(where).first('id')
  if (on) {
    if (existing) return
    try {
      await db(GRANTS).insert({
        ...where,
        effect: 'allow',
        granted_by: by?.id ?? null,
        granted_at: new Date()
      })
    } catch (err) {
      if (isUniqueViolation(err)) return
      throw err
    }
  } else {
    if (!existing) return
    await db(GRANTS).where(where).delete()
  }
  dropPermissionCache()
  await logActivity({
    action: on ? 'permission-grant-role' : 'permission-revoke-role',
    user: by?.id,
    collection: GRANTS,
    item: key,
    comment: `${on ? 'Gave' : 'Took away'} special permission "${perm.label}" (${key}) ${
      on ? 'to' : 'from'
    } role ${role.name ?? role.id}`,
    req
  })
  announce(await usersOfRoles([role.id]))
}

/**
 * A person-level switch: 'allow' (Added), 'deny' (Removed — beats the role), null (clear: back
 * to the role). An end date applies to the person grant only and must be in the future.
 */
export async function setUserGrant(
  key: string,
  userId: string,
  effect: 'allow' | 'deny' | null,
  opts: { expiresAt?: string | null; note?: string | null },
  by: User,
  req?: FastifyRequest
): Promise<void> {
  const perm = await mustRead(key)
  if (effect !== null && effect !== 'allow' && effect !== 'deny')
    throw new SpecialPermissionError(400, 'INVALID_EFFECT', 'Effect must be allow, deny or none')
  const person = (await db('nivaro_users')
    .where({ id: String(userId ?? '') })
    .first('id', 'first_name', 'last_name', 'email')) as
    | { id: string; first_name: string | null; last_name: string | null; email: string }
    | undefined
  if (!person) throw new SpecialPermissionError(404, 'USER_NOT_FOUND', 'No such person')
  const subject = String(person.id).toLowerCase()
  const where = { permission_key: key, subject_kind: 'user', subject_id: subject }
  const existing = (await db(GRANTS).where(where).first('id')) as { id: number } | undefined

  if (effect === null) {
    if (!existing) return
    await db(GRANTS).where(where).delete()
    lastDenied.get(subject)?.delete(key)
    dropPermissionCache()
    await logActivity({
      action: 'permission-clear-user',
      user: by?.id,
      collection: GRANTS,
      item: key,
      comment: `Cleared ${nameOf(person)}'s switch on special permission "${perm.label}" (${key}): back to their role`,
      req
    })
    announce([person.id])
    return
  }

  let expires: Date | null = null
  if (opts?.expiresAt != null && opts.expiresAt !== '') {
    const t = timeOf(opts.expiresAt)
    if (t == null)
      throw new SpecialPermissionError(400, 'INVALID_EXPIRES_AT', 'The end date is not a date')
    if (t <= Date.now())
      throw new SpecialPermissionError(400, 'EXPIRES_IN_PAST', 'The end date has already passed')
    expires = new Date(t)
  }
  const fields = {
    effect,
    expires_at: expires,
    note: text(opts?.note, NOTE_MAX),
    granted_by: by?.id ?? null,
    granted_at: new Date()
  }
  if (existing) {
    await db(GRANTS).where({ id: existing.id }).update(fields)
  } else {
    try {
      await db(GRANTS).insert({ ...where, ...fields })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      await db(GRANTS).where(where).update(fields)
    }
  }
  {
    const known = new Set(lastDenied.get(subject) ?? [])
    if (effect === 'deny') known.add(key)
    else known.delete(key)
    noteDenied(subject, known)
  }
  dropPermissionCache()
  await logActivity({
    action: effect === 'allow' ? 'permission-allow-user' : 'permission-deny-user',
    user: by?.id,
    collection: GRANTS,
    item: key,
    comment: `${effect === 'allow' ? 'Added' : 'Removed'} ${nameOf(person)} ${
      effect === 'allow' ? 'to' : 'from'
    } special permission "${perm.label}" (${key})${
      expires ? ` until ${expires.toISOString()}` : ''
    }${fields.note ? ` — ${fields.note}` : ''}`,
    req
  })
  announce([person.id])
}
