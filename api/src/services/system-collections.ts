/**
 * System tables (`nivaro_*`, and the legacy `directus_*` copies) are never
 * business collections. Through the generic items API a non-admin reads one
 * of them only when it is listed here, and only the columns listed — a `*`
 * policy never reaches them, and no non-admin writes one.
 *
 * Before this, a role holding a `*` policy (Workflow Creator / Approver) read
 * every column of nivaro_users through /items — static_token included — and
 * could PATCH any user's role or token.
 */
import { DIRECTORY_USER_COLS } from './user-directory-cols.js'

const SYSTEM_COLLECTION = /^(nivaro_|directus_)/i

export function isSystemCollection(collection: string): boolean {
  return SYSTEM_COLLECTION.test(collection)
}

/**
 * Tables that are never a record page a person opens: the system tables, and chat's own
 * tables (messages, rooms, read markers… — served only through /api/chat, which judges each
 * room; the items API refuses chat_messages). Lists of "records" (recently edited, …) leave
 * them out.
 */
export function isInternalCollection(collection: string): boolean {
  return SYSTEM_COLLECTION.test(collection) || /^chat_/i.test(collection)
}

/** System collections a non-admin may READ through the items API, and the
 *  columns they may read: the person directory (what GET /users gives a
 *  non-admin) plus what pickers and avatars show. */
const SYSTEM_READABLE: Record<string, readonly string[]> = {
  nivaro_users: [
    ...DIRECTORY_USER_COLS,
    'avatar',
    'avatar_updated_at',
    'is_redacted',
    'account_kind',
    'manager_id'
  ]
}

/** The columns a non-admin may read on a system collection; null = none. */
export function systemReadableColumns(collection: string): readonly string[] | null {
  return SYSTEM_READABLE[collection.toLowerCase()] ?? null
}

/**
 * Credential and identity columns on system tables. Never returned, filtered,
 * sorted, searched or grouped through the items API — whoever asks, admins
 * included.
 */
const SYSTEM_SENSITIVE: Record<string, readonly string[]> = {
  nivaro_users: ['password_hash', 'totp_secret', 'static_token', 'external_id'],
  // Nivaro Hub: sealed GitLab driver tokens and environment hub tokens. The Hub's own routes
  // answer them masked; nothing else ever reads them.
  nivaro_hub_drivers: ['secret'],
  nivaro_hub_environments: [
    'hub_token',
    'hub_token_lookup',
    'hub_token_prev',
    'hub_token_prev_lookup',
    'hub_token_prev_for',
    'encryption_key',
    'encryption_key_fp'
  ],
  nivaro_hub_stack_settings: ['secrets'],
  // Hub phase 6 (552): a shared deployment's sealed token (current and previous), their lookups
  // and its sealed secrets object.
  nivaro_hub_shared_deployments: [
    'token',
    'token_lookup',
    'prev_token',
    'prev_token_lookup',
    'secrets'
  ],
  // Hub phase 7 (550): the Hub's signing keys and per-environment OpenID client secrets.
  nivaro_hub_oidc_keys: ['private_jwk'],
  nivaro_hub_oidc_clients: ['client_secret'],
  // Phase 3: app OIDC secret, database server admin login, a database's sealed connection, a target's token.
  nivaro_hub_apps: ['oidc_secret'],
  nivaro_hub_db_servers: ['admin_secret'],
  nivaro_hub_databases: ['connection'],
  nivaro_hub_targets: ['secret'],
  // Hub status pages (576): the SHA-256 of a public link's token (a lookup, like hub_token_lookup).
  nivaro_hub_status_pages: ['token_hash'],
  // Hub providers (582): a connection's sealed credentials.
  nivaro_hub_connections: ['secret'],
  // Hub providers (584): a managed resource's sealed output values.
  nivaro_hub_resource_outputs: ['value'],
  // Partner workspaces (603): the SHA-256 of a partner host's edge proof.
  nivaro_partner_hosts: ['proof_hash']
}

export function sensitiveColumns(collection: string): readonly string[] {
  return SYSTEM_SENSITIVE[collection.toLowerCase()] ?? []
}

/** Credentials by NAME: refused as any segment of a filter, sort or relation
 *  path, since a relation path reaches nivaro_users from any business record
 *  (`created_by.static_token`). */
export const SECRET_COLUMN_NAMES = [
  'password_hash',
  'totp_secret',
  'static_token',
  'external_id'
] as const
const SECRET_COLUMNS = new Set<string>(SECRET_COLUMN_NAMES)

export function isSecretColumn(name: string): boolean {
  return SECRET_COLUMNS.has(name.toLowerCase())
}
