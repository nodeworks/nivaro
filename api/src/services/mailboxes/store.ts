import type { Knex } from 'knex'
import type { MailboxAuthMode } from './graph.js'

/**
 * nivaro_mailbox_connections / nivaro_mailbox_messages (migration 601). The refresh token is
 * stored SEALED (encryptValue, the app's key) and never leaves this module's readers except to
 * the reader that mints Graph tokens: `publicConnection` is the only shape a route answers.
 */

export const CONNECTIONS = 'nivaro_mailbox_connections'
export const MESSAGES = 'nivaro_mailbox_messages'

export type MailboxConnectionRow = {
  id: number
  mailbox_address: string
  connected_user: string | null
  connected_at: Date | string | null
  created_by: string | null
  refresh_token: string | null
  delta_link: string | null
  read_from: Date | string | null
  last_read_at: Date | string | null
  last_error: string | null
  last_error_at: Date | string | null
  error_notified_at: Date | string | null
  enabled: boolean | number | null
  auth_mode: string | null
  read_after?: Date | string | null
}

export type PublicMailboxConnection = {
  id: number
  mailbox_address: string
  connected_user: string | null
  connected_at: string | null
  last_read_at: string | null
  last_error: string | null
  last_error_at: string | null
  enabled: boolean
  /** 'connected' = the delegated sign-in; 'app' = the app registration's own token. */
  auth_mode: MailboxAuthMode
  /** A delegated sign-in is stored (switching to 'connected' works without signing in again). */
  has_sign_in: boolean
  /** Messages some listener still failed on after every attempt (kept 180 days). */
  failed_messages: number
  /** The same, per extension that failed on them (`nivaro-core:inbound-mail` = inbound mail). */
  failed_by: Record<string, number>
}

export function iso(v: unknown): string | null {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true'
}

/** What a route may answer: never the token, never the delta link. */
export function publicConnection(
  row: MailboxConnectionRow,
  failed: Map<number, FailedCount> = new Map()
): PublicMailboxConnection {
  return {
    id: Number(row.id),
    mailbox_address: String(row.mailbox_address),
    connected_user: row.connected_user ?? null,
    connected_at: iso(row.connected_at),
    last_read_at: iso(row.last_read_at),
    last_error: row.last_error ?? null,
    last_error_at: iso(row.last_error_at),
    enabled: truthy(row.enabled),
    auth_mode: connectionMode(row),
    has_sign_in: Boolean(row.refresh_token),
    failed_messages: failed.get(Number(row.id))?.n ?? 0,
    failed_by: failed.get(Number(row.id))?.by ?? {}
  }
}

export function connectionMode(row: Pick<MailboxConnectionRow, 'auth_mode'>): MailboxAuthMode {
  return row.auth_mode === 'app' ? 'app' : 'connected'
}

export async function mailboxTablesReady(k: Knex): Promise<boolean> {
  try {
    return (await k.schema.hasTable(CONNECTIONS)) && (await k.schema.hasTable(MESSAGES))
  } catch {
    return false
  }
}

export async function listConnections(k: Knex): Promise<MailboxConnectionRow[]> {
  return (await k(CONNECTIONS).orderBy('id', 'asc').select('*')) as MailboxConnectionRow[]
}

export type FailedCount = { n: number; by: Record<string, number> }

/** Messages that ran out of delivery attempts, per connection id, with the extensions that
 *  failed on them (from each row's listener_state; the newest 500 failed rows are read). */
export async function failedCounts(k: Knex): Promise<Map<number, FailedCount>> {
  const rows = (await k(MESSAGES)
    .whereNotNull('failed_at')
    .groupBy('connection_id')
    .select('connection_id')
    .count({ n: '*' })) as Array<{ connection_id: number; n: number | string }>
  const out = new Map<number, FailedCount>(
    rows.map((r) => [Number(r.connection_id), { n: Number(r.n), by: {} }])
  )
  if (out.size === 0) return out
  const states = (await k(MESSAGES)
    .whereNotNull('failed_at')
    .whereNotNull('listener_state')
    .orderBy('id', 'desc')
    .limit(500)
    .select('connection_id', 'listener_state')
    .catch(() => [])) as Array<{ connection_id: number; listener_state: unknown }>
  for (const s of states) {
    const entry = out.get(Number(s.connection_id))
    if (!entry) continue
    let state: Record<string, unknown> = {}
    try {
      state = JSON.parse(String(s.listener_state ?? '{}')) as Record<string, unknown>
    } catch {
      continue
    }
    const seen = new Set<string>()
    for (const [key, r] of Object.entries(state)) {
      if (r !== 'failed') continue
      const ext = key.includes('#') ? key.slice(0, key.lastIndexOf('#')) : key
      if (seen.has(ext)) continue
      seen.add(ext)
      entry.by[ext] = (entry.by[ext] ?? 0) + 1
    }
  }
  return out
}

export async function getConnection(k: Knex, id: number): Promise<MailboxConnectionRow | null> {
  return ((await k(CONNECTIONS).where({ id }).first()) as MailboxConnectionRow | undefined) ?? null
}

/**
 * Store a fresh sign-in for one mailbox. A mailbox already connected keeps its row, its delta
 * link and its `read_from` (nothing received meanwhile is skipped or repeated); its error
 * streak is cleared. Returns the row id.
 */
export async function saveMailboxSignIn(
  k: Knex,
  args: {
    mailbox: string
    connectedUser: string
    sealedRefreshToken: string
    createdBy: string | null
    now?: Date
  }
): Promise<number> {
  const now = args.now ?? new Date()
  const existing = (await k(CONNECTIONS)
    .where({ mailbox_address: args.mailbox })
    .first('id', 'read_from')) as { id: number; read_from: unknown } | undefined
  if (existing) {
    await k(CONNECTIONS)
      .where({ id: existing.id })
      .update({
        connected_user: args.connectedUser || null,
        connected_at: now,
        created_by: args.createdBy,
        refresh_token: args.sealedRefreshToken,
        read_from: existing.read_from ?? now,
        last_error: null,
        last_error_at: null,
        error_notified_at: null,
        enabled: true,
        auth_mode: 'connected',
        updated_at: now
      })
    return Number(existing.id)
  }
  await k(CONNECTIONS).insert({
    mailbox_address: args.mailbox,
    connected_user: args.connectedUser || null,
    connected_at: now,
    created_by: args.createdBy,
    refresh_token: args.sealedRefreshToken,
    delta_link: null,
    read_from: now,
    enabled: true,
    auth_mode: 'connected',
    created_at: now,
    updated_at: now
  })
  const row = (await k(CONNECTIONS).where({ mailbox_address: args.mailbox }).first('id')) as
    | { id: number }
    | undefined
  return Number(row?.id ?? 0)
}

/**
 * Add a mailbox read with the app's own token (application permission): no sign-in. A mailbox
 * already connected is switched to 'app' and keeps its delta link. Returns the row id.
 */
export async function saveAppConnection(
  k: Knex,
  args: { mailbox: string; createdBy: string | null; now?: Date }
): Promise<number> {
  const now = args.now ?? new Date()
  const existing = (await k(CONNECTIONS).where({ mailbox_address: args.mailbox }).first('id')) as
    | { id: number }
    | undefined
  if (existing) {
    await setConnectionMode(k, Number(existing.id), 'app', now)
    return Number(existing.id)
  }
  await k(CONNECTIONS).insert({
    mailbox_address: args.mailbox,
    connected_user: null,
    connected_at: now,
    created_by: args.createdBy,
    refresh_token: null,
    delta_link: null,
    read_from: now,
    enabled: true,
    auth_mode: 'app',
    created_at: now,
    updated_at: now
  })
  const row = (await k(CONNECTIONS).where({ mailbox_address: args.mailbox }).first('id')) as
    | { id: number }
    | undefined
  return Number(row?.id ?? 0)
}

/**
 * Switch how a connection gets its Graph token. The delta link, read_from and delivered
 * messages are kept (the inbox is the same: nothing is skipped or repeated); the stored sign-in
 * is kept too, so switching back to 'connected' needs no new sign-in. The error streak restarts.
 */
export async function setConnectionMode(
  k: Knex,
  id: number,
  mode: MailboxAuthMode,
  now: Date = new Date()
): Promise<boolean> {
  const n = await k(CONNECTIONS).where({ id }).update({
    auth_mode: mode,
    last_error: null,
    last_error_at: null,
    error_notified_at: null,
    updated_at: now
  })
  return Number(n) > 0
}

/** Forget a connection: the sealed token, its delta link and what it already delivered. */
export async function deleteConnection(k: Knex, id: number): Promise<boolean> {
  const n = await k(CONNECTIONS).where({ id }).del()
  await k(MESSAGES)
    .where({ connection_id: id })
    .del()
    .catch(() => 0)
  return Number(n) > 0
}

export async function setConnectionEnabled(
  k: Knex,
  id: number,
  enabled: boolean
): Promise<boolean> {
  const n = await k(CONNECTIONS).where({ id }).update({ enabled, updated_at: new Date() })
  return Number(n) > 0
}
