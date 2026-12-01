import type { FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { isUniqueViolation } from '../lib/unique-violation.js'
import type { User } from '../types.js'
import { NIVARO_VERSION } from '../version.js'
import { onAccessStampBump } from './access-stamp.js'
import { logActivity } from './activity.js'
import { appMap } from './app-state.js'
import { ownUserRoom } from './cloud-user-rooms.js'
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
}

export interface PermissionDef {
  key: string
  label: string
  description?: string
  unlocks?: string
  /**
   * Role NAMES, seeded as role grants the first time this key is registered on a database;
   * '*' = every role that exists at that moment (roles made later get nothing).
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
const cache = appMap<string, { until: number; set: Set<string> }>()
/** One answer per request (View-as, API keys and OAuth tokens all reach here as the person). */
const perRequest = new WeakMap<FastifyRequest, { who: string; p: Promise<Set<string>> }>()
/** Moves on every drop: a fill that started before it is not stored. */
let fillGeneration = 0
const changeListeners = new Set<(userIds: string[]) => void>()

/** Drops every cached answer (this app's inside an app; every app's outside one). */
export function dropPermissionCache(): void {
  fillGeneration = (fillGeneration + 1) % Number.MAX_SAFE_INTEGER
  cache.clear()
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

async function activeKeys(): Promise<Set<string>> {
  const rows = (await db(PERMS).whereNull('retired_at').select('key')) as Array<{ key: string }>
  return new Set(rows.map((r) => r.key))
}

async function compute(user: User): Promise<{ set: Set<string>; until: number }> {
  const now = Date.now()
  let until = now + TTL_MS
  const active = await activeKeys()
  if (await isAdminRole(user)) return { set: active, until }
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
  const deny = new Set<string>()
  const byRole = new Set<string>()
  for (const g of rows) {
    if (g.subject_kind === 'user') {
      const exp = timeOf(g.expires_at)
      if (exp != null && exp <= now) continue
      if (exp != null && exp < until) until = exp
      if (g.effect === 'deny') deny.add(g.permission_key)
      else if (g.effect === 'allow') allow.add(g.permission_key)
    } else if (g.subject_kind === 'role' && g.effect !== 'deny') {
      byRole.add(g.permission_key)
    }
  }
  const set = new Set<string>()
  for (const key of active) {
    if (deny.has(key)) continue
    if (allow.has(key) || byRole.has(key)) set.add(key)
  }
  return { set, until }
}

async function cachedSet(user: User): Promise<Set<string>> {
  const key = whoKey(user)
  const hit = cache.get(key)
  if (hit && hit.until > Date.now()) return hit.set
  const gen = fillGeneration
  let out: { set: Set<string>; until: number }
  try {
    out = await compute(user)
  } catch {
    // Tables not there yet (an app behind migration 600) or the read failed: holds nothing.
    return new Set()
  }
  if (gen === fillGeneration) {
    if (cache.size >= 20_000) cache.clear()
    cache.set(key, out)
  }
  return out.set
}

/** The person's effective keys. Admins: every non-retired key. */
export function permissionsOf(user: User, req?: FastifyRequest): Promise<Set<string>> {
  if (!user?.id) return Promise.resolve(new Set())
  if (!req) return cachedSet(user)
  const who = whoKey(user)
  const memo = perRequest.get(req)
  if (memo && memo.who === who) return memo.p
  const p = cachedSet(user)
  perRequest.set(req, { who, p })
  return p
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
  return (await permissionsOf(user, req)).has(key)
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
  const permissions =
    needsPerms && user?.id ? await permissionsOf(user, opts.req) : new Set<string>()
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
  const v = row.sensitive
  return { ...(row as unknown as PermissionRow), sensitive: v === true || v === 1 || v === '1' }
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

function checkedDef(def: PermissionDef): { key: string; label: string } {
  const key = typeof def?.key === 'string' ? def.key.trim() : ''
  if (!KEY_RE.test(key) || key.startsWith(CUSTOM_PREFIX))
    throw new SpecialPermissionError(400, 'INVALID_KEY', `Invalid permission key "${key}"`)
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
  const { key } = checkedDef(def)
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
  const { key, label } = checkedDef(def)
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
    // '*' never reaches a role with sign-in turned off (First Access / Needs Authorization).
    const withAccess = every && (await db.schema.hasColumn('nivaro_roles', 'app_access'))
    const roles = (await db('nivaro_roles').select(
      withAccess ? ['id', 'name', 'app_access'] : ['id', 'name']
    )) as Array<{ id: string; name: string | null; app_access?: unknown }>
    const byName = new Map(roles.map((r) => [String(r.name ?? '').toLowerCase(), r]))
    const missing: string[] = []
    const targets: Array<{ id: string; name: string | null }> = []
    if (every) {
      // '*': every role there is right now that may sign in (by id, so two roles of one name
      // both get it).
      targets.push(
        ...roles.filter((r) => r.app_access !== false && r.app_access !== 0 && r.app_access !== '0')
      )
    } else {
      for (const name of wanted) {
        const role = byName.get(name.toLowerCase())
        if (role) targets.push(role)
        else missing.push(name)
      }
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

export async function updateCustom(
  key: string,
  patch: { label?: string; description?: string | null; unlocks?: string | null },
  by: User,
  req?: FastifyRequest
): Promise<PermissionRow> {
  const row = await mustRead(key)
  mustBeCustom(row)
  const next: Record<string, unknown> = {}
  if (patch?.label !== undefined) {
    const label = text(patch.label, 200)
    if (!label) throw new SpecialPermissionError(400, 'LABEL_REQUIRED', 'A permission needs a name')
    next.label = label
  }
  if (patch?.description !== undefined) next.description = text(patch.description)
  if (patch?.unlocks !== undefined) next.unlocks = text(patch.unlocks)
  if (Object.keys(next).length === 0) return row
  await db(PERMS).where({ key }).update(next)
  dropPermissionCache()
  await logActivity({
    action: 'permission-update',
    user: by?.id,
    collection: PERMS,
    item: key,
    comment: `Changed special permission "${String(next.label ?? row.label)}" (${key}): ${Object.keys(
      next
    ).join(', ')}`,
    req
  })
  return (await readPermission(key)) as PermissionRow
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
