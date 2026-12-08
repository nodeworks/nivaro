import type { Knex } from 'knex'
import { isUniqueViolation } from '../../lib/unique-violation.js'
import { isNivaroCloud, perAppJobs } from '../deployment-mode.js'
import { instanceKey } from '../instance-key.js'
import { type AppRegistration, cleanMailboxAddress } from './graph.js'

/**
 * App mode (application Mail.Read) reads EVERY mailbox in the Microsoft tenant unless an Exchange
 * application access policy limits it, so Nivaro reads that way only the mailboxes on ONE list:
 *
 *   1. env MAILBOX_APP_ALLOWLIST (comma list; MAILBOX_APP_ALLOWLIST_FILE works like every X_FILE)
 *      whenever it is set (non-blank) — the server owns the list then, and the card shows it
 *      read-only (a save answers 409 ENV_OWNS_ALLOWLIST). Only its valid entries count; the card
 *      names the others. Set but naming NO valid address = app mode OFF, never the stored list
 *      (this list is a security boundary: a broken server setting fails closed);
 *   2. else the `mailboxes.app_allowlist` key of THIS instance's `nivaro_settings_overrides` row,
 *      edited by an administrator on their own session in Settings → Microsoft → Connected
 *      mailboxes (routes/mailboxes.ts PUT /app-allowlist). Per instance: never promoted between
 *      environments (efp-ops promote SKIPs the table), kept by an environment refresh
 *      (env-refresh registry `core:settings-overrides`);
 *   3. else nothing: app mode refused.
 *
 * Read on every call (no module state, no cache): taking a mailbox off the list stops it at the
 * next read on every process. An entry that is not one plain address (no wildcards) is ignored in
 * the env and refused on a save.
 *
 * Refused outright on a Hub shared deployment (one app's permission would be another app's) and
 * in Nivaro Cloud, whatever either list says, and whenever the effective list is empty. The
 * RECOMMENDED setup is a separate app registration that holds only Mail.Read
 * (MAILBOX_APP_CLIENT_ID + MAILBOX_APP_CLIENT_SECRET, same tenant), limited in Exchange to the
 * listed mailboxes by an application access policy; without those env vars the sign-in
 * registration is used. The card and readiness probe one mailbox NOT on the list and warn when
 * it reads (app-permission.ts appModeReach).
 */

export const ALLOWLIST_ENV = 'MAILBOX_APP_ALLOWLIST'
/** The key in this instance's nivaro_settings_overrides row (INSTANCE_RESERVED_KEYS). */
export const MAILBOXES_KEY = 'mailboxes'
export const ALLOWLIST_MAX = 20
export const ALLOWLIST_ENTRY_MAX = 254

/** One allowlist entry: a single mailbox address, lower-case, at most 254 characters, no
 *  wildcard characters (`*`, `?`, `%`). Null = not one. */
export function allowlistEntry(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (!t || t.length > ALLOWLIST_ENTRY_MAX || /[*?%]/.test(t)) return null
  return cleanMailboxAddress(t)
}

/** Every valid entry of a list, lower-case, de-duplicated, in order (pure). */
function validEntries(parts: unknown[]): string[] {
  const out: string[] = []
  for (const part of parts) {
    const a = allowlistEntry(part)
    if (a && !out.includes(a)) out.push(a)
  }
  return out
}

export type EnvAllowlist = {
  /** MAILBOX_APP_ALLOWLIST is set (non-blank): it owns the list, valid entries or not. */
  set: boolean
  /** Its valid entries (lower-case, de-duplicated). */
  list: string[]
  /** Its non-blank entries that are not one plain address (skipped; clipped to 80 characters). */
  invalid: string[]
}

/** The env list (pure). Blank entries (a trailing comma) are neither valid nor invalid. */
export function envAllowlist(env: NodeJS.ProcessEnv = process.env): EnvAllowlist {
  const raw = String(env.MAILBOX_APP_ALLOWLIST ?? '')
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  const invalid = parts.filter((p) => !allowlistEntry(p)).map((p) => p.slice(0, 80))
  return { set: raw.trim() !== '', list: validEntries(parts), invalid: invalid.slice(0, 20) }
}

export type AllowlistSource = 'env' | 'setting' | 'none'

export interface AppAllowlistState {
  /** The effective list: the only mailboxes app mode may read (empty = app mode off). */
  list: string[]
  source: AllowlistSource
  /** The server's env owns the list: the card shows it read-only. */
  locked: boolean
  env_name: typeof ALLOWLIST_ENV
  /** MAILBOX_APP_ALLOWLIST entries that are not one plain address: skipped (the card names them). */
  env_invalid: string[]
  /** MAILBOX_APP_ALLOWLIST is set but names no valid address: app mode is OFF (fail closed). */
  env_no_valid: boolean
  /** What this instance's setting holds (kept while the env wins; used again once it is unset). */
  stored: string[]
  /** App mode cannot be used here at all (Hub shared deployment, Nivaro Cloud). */
  unavailable: string | null
}

const TABLE = 'nivaro_settings_overrides'

function parseData(raw: unknown): Record<string, unknown> {
  if (!raw) return {}
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function readRow(
  k: Knex
): Promise<{ id: number; data: Record<string, unknown>; raw: unknown } | null> {
  const row = (await k(TABLE)
    .where({ instance_key: instanceKey() })
    .orderBy('id', 'asc')
    .first('id', 'data')) as { id: number; data?: unknown } | undefined
  return row ? { id: row.id, data: parseData(row.data), raw: row.data } : null
}

function storedFrom(data: Record<string, unknown> | undefined): string[] {
  const m = data?.[MAILBOXES_KEY]
  const list = m && typeof m === 'object' ? (m as { app_allowlist?: unknown }).app_allowlist : null
  return Array.isArray(list) ? validEntries(list).slice(0, ALLOWLIST_MAX) : []
}

/** This instance's stored list. Unreadable (table missing, bad JSON) = empty: app mode off. */
export async function storedAllowlist(k: Knex): Promise<string[]> {
  try {
    return storedFrom((await readRow(k))?.data)
  } catch {
    return []
  }
}

/** Pure: env + stored + deployment → the state (exported for tests). */
export function resolveAllowlist(
  stored: string[],
  env: EnvAllowlist,
  opts: { shared: boolean; cloud: boolean }
): AppAllowlistState {
  const base = {
    env_name: ALLOWLIST_ENV,
    env_invalid: env.set ? env.invalid : [],
    env_no_valid: env.set && env.list.length === 0,
    stored
  } as const
  if (opts.cloud || opts.shared)
    return {
      ...base,
      list: [],
      source: 'none',
      locked: true,
      unavailable: opts.cloud
        ? 'App permission is not available in Nivaro Cloud.'
        : 'App permission is not available on a shared deployment: one app’s permission would read mail for every app on it.'
    }
  // Set at all = the server's list, even when nothing in it is valid (then app mode is off).
  if (env.set) return { ...base, list: env.list, source: 'env', locked: true, unavailable: null }
  return {
    ...base,
    list: stored,
    source: stored.length ? 'setting' : 'none',
    locked: false,
    unavailable: null
  }
}

/** The effective allowlist for this instance (env first, then the stored setting). */
export async function appAllowlistState(
  k: Knex,
  env: NodeJS.ProcessEnv = process.env
): Promise<AppAllowlistState> {
  const shared = perAppJobs(env)
  const cloud = isNivaroCloud(env)
  const e = envAllowlist(env)
  // The env wins without a database read (and on shared / cloud nothing is read at all).
  const stored = shared || cloud ? [] : await storedAllowlist(k)
  return resolveAllowlist(stored, e, { shared, cloud })
}

/** Null when app mode may read `mailbox` under `state`; else the sentence to answer (pure). */
export function appModeRefusal(mailbox: string, state: AppAllowlistState): string | null {
  if (state.unavailable) return `${state.unavailable} Connect the mailbox by signing in.`
  if (state.env_no_valid)
    return `${ALLOWLIST_ENV} is set but names no valid mailbox, so app permission is off — fix the server setting, or connect this mailbox by signing in.`
  if (state.list.length === 0)
    return 'App permission is off here: no mailbox is listed for it. An administrator lists the mailboxes the app may read in Settings → Microsoft → Connected mailboxes (or the server’s MAILBOX_APP_ALLOWLIST) — or connect this one by signing in.'
  const a = cleanMailboxAddress(mailbox)
  if (a && state.list.includes(a)) return null
  return state.source === 'env'
    ? `${mailbox} is not in this server's ${ALLOWLIST_ENV}, so the app's own permission may not read it. Ask whoever runs the server to add it, or connect it by signing in.`
    : `${mailbox} is not on the list of mailboxes the app's own permission may read. An administrator adds it in Settings → Microsoft → Connected mailboxes, or connect it by signing in.`
}

/** appModeRefusal against the effective list read now. */
export async function appModeRefusalNow(k: Knex, mailbox: string): Promise<string | null> {
  return appModeRefusal(mailbox, await appAllowlistState(k))
}

export class AllowlistError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    readonly invalid: string[] = []
  ) {
    super(message)
  }
}

/** A save's list, checked (pure): every entry one address, at most 20; duplicates folded.
 *  Throws AllowlistError 400 naming the entries that are not. */
export function checkAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw))
    throw new AllowlistError('Send { app_allowlist: [addresses] }', 400, 'BAD_REQUEST')
  const invalid: string[] = []
  const out: string[] = []
  for (const v of raw) {
    const a = allowlistEntry(v)
    if (!a) invalid.push(typeof v === 'string' ? v.slice(0, 80) : String(v).slice(0, 80))
    else if (!out.includes(a)) out.push(a)
  }
  if (invalid.length)
    throw new AllowlistError(
      `Not a single mailbox address: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''}. List one address per entry, no wildcards.`,
      400,
      'ALLOWLIST_INVALID',
      invalid.slice(0, 20)
    )
  if (out.length > ALLOWLIST_MAX)
    throw new AllowlistError(
      `At most ${ALLOWLIST_MAX} mailboxes may be listed (${out.length} sent).`,
      400,
      'ALLOWLIST_TOO_LONG'
    )
  return out
}

/**
 * Store this instance's list. Refused while the env owns it (409 ENV_OWNS_ALLOWLIST), where app
 * mode cannot be used (409 APP_MODE_UNAVAILABLE), and when `base` (the list the editor started
 * from) no longer matches the stored one (409 ALLOWLIST_STALE). Answers the list before and after.
 */
export async function saveAppAllowlist(
  k: Knex,
  raw: unknown,
  opts: { base?: unknown; env?: NodeJS.ProcessEnv } = {}
): Promise<{ before: string[]; after: string[]; state: AppAllowlistState }> {
  const env = opts.env ?? process.env
  const now = await appAllowlistState(k, env)
  if (now.unavailable) throw new AllowlistError(now.unavailable, 409, 'APP_MODE_UNAVAILABLE')
  if (now.source === 'env')
    throw new AllowlistError(
      `The server's ${ALLOWLIST_ENV} sets this list; change it there.`,
      409,
      'ENV_OWNS_ALLOWLIST'
    )
  const after = checkAllowlist(raw)
  const row = await readRow(k)
  const before = storedFrom(row?.data)
  if (opts.base !== undefined) {
    const base = Array.isArray(opts.base) ? validEntries(opts.base) : null
    if (!base || base.length !== before.length || base.some((a, i) => a !== before[i]))
      throw new AllowlistError(
        'Someone else changed this list meanwhile. Look at the current list, then save again.',
        409,
        'ALLOWLIST_STALE'
      )
  }
  const prev = row?.data[MAILBOXES_KEY]
  const section = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}
  const data = { ...(row?.data ?? {}), [MAILBOXES_KEY]: { ...section, app_allowlist: after } }
  const stale = () =>
    new AllowlistError(
      'Someone else changed these settings meanwhile. Look at the current list, then save again.',
      409,
      'ALLOWLIST_STALE'
    )
  if (row) {
    // Compare-and-set on the row as read: a save that raced another write of this row (another
    // allowlist save, or any feature saving its own key) changes nothing and asks to retry.
    const q = k(TABLE).where({ id: row.id })
    if (typeof row.raw === 'string') q.andWhere('data', row.raw)
    const n = await q.update({ data: JSON.stringify(data), updated_at: new Date() })
    if (Number(n) === 0) throw stale()
  } else {
    try {
      await k(TABLE).insert({
        instance_key: instanceKey(),
        data: JSON.stringify(data),
        updated_at: new Date()
      })
    } catch (err) {
      if (isUniqueViolation(err)) throw stale()
      throw err
    }
  }
  return { before, after, state: await appAllowlistState(k, env) }
}

/** The registration app mode reads with: a separate one when MAILBOX_APP_CLIENT_ID and
 *  MAILBOX_APP_CLIENT_SECRET are both set (same Entra tenant as the sign-in), else the base one. */
export async function mailboxAppRegistration(
  base: () => Promise<AppRegistration>,
  env: NodeJS.ProcessEnv = process.env
): Promise<AppRegistration> {
  const b = await base()
  const clientId = String(env.MAILBOX_APP_CLIENT_ID ?? '').trim()
  const secret = String(env.MAILBOX_APP_CLIENT_SECRET ?? '').trim()
  if (!clientId || !secret) return b
  return { tenant: b.tenant, clientId, secret }
}

/** Is a separate app-mode registration configured (the recommended setup)? */
export function separateAppRegistration(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    String(env.MAILBOX_APP_CLIENT_ID ?? '').trim() !== '' &&
    String(env.MAILBOX_APP_CLIENT_SECRET ?? '').trim() !== ''
  )
}
