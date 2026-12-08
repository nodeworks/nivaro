// ─── Domain types ─────────────────────────────────────────────────────────────

export interface User {
  id: string
  first_name: string | null
  last_name: string | null
  email: string
  external_id: string | null
  role: string | null
  status: 'active' | 'inactive' | 'suspended'
  /** NULL = a person. See services/machine-accounts.ts. */
  account_kind?: 'integration' | 'bot' | 'service' | 'placeholder' | null
  static_token: string | null
  last_access: Date | null
  last_page: string | null
  preferences: Record<string, unknown> | null
  current_workspace: string | null
  title?: string | null
  phone?: string | null
  department?: string | null
  company?: string | null
  manager_id: string | null
  delegate_id: string | null
  /**
   * Set ONLY when the request authenticated via an API key that carries
   * scope_restrictions — rides the user object because scope enforcement
   * receives the user, not the request. See migration 208.
   */
  api_key_scope_restrictions?: Array<{ dimension: string; values: Array<string | number> }>
  /**
   * Set ONLY when the request authenticated via an API key whose scopes are
   * narrower than everything. Checked by can() ahead of the role, so a key
   * owned by an administrator is held to its scopes too.
   */
  api_key_scopes?: Array<{ collection: string; actions: string[] }>
  /** The scope the key lacked, when can() refused because of one. */
  api_key_scope_denied?: { action: string; collection: string }
  /** Sandbox key (#166): writes validate + simulate, persist nothing. */
  api_key_sandbox?: boolean
  /** Per-key GraphQL depth cap (#162). */
  api_key_graphql_max_depth?: number
  delegate_expires_at: Date | null
  is_out_of_office: boolean
  created_at: Date
  updated_at: Date
}

export interface Role {
  id: string
  name: string
  description: string | null
  admin_access: boolean
  app_access: boolean
  workspace: string | null
  created_at: Date
  updated_at: Date
}

export interface Policy {
  id: number
  role: string
  collection: string
  action: 'create' | 'read' | 'update' | 'delete'
  fields: string[] | null
  permissions: Record<string, unknown> | null
  validation: Record<string, unknown> | null
  presets: Record<string, unknown> | null
  created_at: Date
}

export interface CMSCollection {
  id: number
  collection: string
  /** Addendums opt-in (migration 115; toggled in Data Model → Settings). */
  addendums_enabled?: boolean | number | null
  display_name: string | null
  singular: string | null
  plural: string | null
  icon: string | null
  note: string | null
  color: string | null
  hidden: boolean
  singleton: boolean
  sort_field: string | null
  archive_field: string | null
  archive_value: string | null
  unarchive_value: string | null
  display_template: string | null
  group: string | null
  sort: number | null
  accountability: string
  versioning: boolean
  workspace: string | null
  picker_filter: unknown | null
  created_at: Date
  updated_at: Date
}

export interface CMSField {
  id: number
  collection: string
  field: string
  type: string
  db_column: string | null
  interface: string | null
  display: string | null
  display_options: Record<string, unknown> | null
  options: Record<string, unknown> | null
  note: string | null
  hidden: boolean
  readonly: boolean
  required: boolean
  sort: number | null
  group: string | null
  special: string[] | null
  validation: Record<string, unknown> | null
  validation_message: string | null
  computed_formula: string | null
  computed_type: 'read' | 'write' | null
  computed_store: boolean
  /** #613 — set when the field is retiring from the API; the GraphQL schema
   *  marks it @deprecated and the removal policy counts from here. */
  deprecated_at?: Date | string | null
  deprecation_note?: string | null
  created_at: Date
  updated_at: Date
}

export interface CMSRelation {
  id: number
  many_collection: string
  many_field: string
  one_collection: string | null
  one_field: string | null
  one_collection_field: string | null
  one_allowed_collections: string[] | null
  junction_field: string | null
  sort_field: string | null
  one_deselect_action: string
}

export interface CMSFile {
  id: string
  storage: string
  filename_disk: string | null
  filename_download: string
  title: string | null
  type: string | null
  folder: string | null
  uploaded_by: string | null
  uploaded_on: Date
  modified_by: string | null
  modified_on: Date | null
  filesize: number | null
  width: number | null
  height: number | null
  description: string | null
  tags: string[] | null
  metadata: Record<string, unknown> | null
}

export interface ActivityLog {
  id: number
  action: string
  user: string | null
  timestamp: Date
  ip: string | null
  user_agent: string | null
  collection: string | null
  item: string | null
  comment: string | null
}

// ─── Query types ──────────────────────────────────────────────────────────────

export interface ItemsQuery {
  fields?: string[]
  filter?: Record<string, unknown>
  sort?: string[]
  limit?: number
  offset?: number
  page?: number
  search?: string
  /** Narrow `search` to these text fields (only ever narrows; unknown names are
   *  ignored, and a list matching none searches every field as before). A list a
   *  read hook narrowed is strict: matching none matches no row. */
  search_fields?: string[]
  /** With `search`: order matches by how well they match the searched columns
   *  (exact → prefix → word starts → other; services/list-search-rank.ts), then by
   *  `sort`. Ignored with keyset paging. Never changes which rows match. */
  search_rank?: boolean
  /** Keyset paging: `start` (or empty) for the first page, then the
   *  `next_cursor` of the page before. Replaces offset/page when given. */
  after?: string
  /** false = skip the count query; `total` answers null. 'approx' (#2443) = a total up to a
   *  few seconds old may answer from the list-total cache (flagged `total_approx`). */
  count?: boolean | 'approx'
  /** #2444 — a display-label lookup (`filter={"id":{"_in":[…]}}`): rows may come from the
   *  short-lived label row cache. Ignored for any other shape. */
  labels?: boolean
  /** Answer grouped aggregates over the matching rows instead of the rows. */
  aggregate?: import('./services/item-aggregates.js').AggregateSpec
}

// ─── Fastify augmentations ────────────────────────────────────────────────────

declare module '@fastify/session' {
  interface FastifySessionObject {
    userId?: string
    oidcState?: string
    oidcRedirectUri?: string
    codeVerifier?: string
    returnTo?: string
    /** One-time directory connect in flight (Settings → Microsoft → Connect). */
    directoryConnect?: { state: string; redirectUri: string; returnTo: string }
    /** One-time connected-mailbox sign-in in flight (Settings → Microsoft → Connected mailboxes):
     *  PKCE verifier, the mailbox to read and the admin who started it. */
    mailboxConnect?: {
      state: string
      verifier: string
      redirectUri: string
      returnTo: string
      mailbox: string
      userId: string
    }
    /** Session policy (#665): first request this session was seen on (ms). */
    loginAt?: number
    /** Session policy (#665): newest authenticated request (ms). */
    lastSeenAt?: number
    /** When this session last completed a sign-in (ms) — the OAuth consent page wants a recent one. */
    authAt?: number
    /** Realtime round 9: where this session signed in from (address as the proxy rules see it)
     *  and its browser, capped — read only by the admin sessions list (routes/security.ts). */
    signInIp?: string
    signInAgent?: string
    /** OAuth consent page (routes/oauth.ts): the CSRF value its Allow / Cancel form must echo. */
    oauthCsrf?: string
    /** Hub shared deployment (ruling P5-16): the app (tenant id) this session belongs to. Never
     *  set in cloud or self-hosted (auth/session.ts sessionForeign / stampSessionApp). */
    tenantId?: string
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User
    userRole?: Role | null
    isAdmin?: boolean
    /** A Nivaro Hub break-glass grant holds this account right now (its admin access comes from
     *  it): what it may not do meanwhile is refused BREAK_GLASS_ACTIVE (services/break-glass-guard.ts). */
    breakGlass?: { ref: string; ends_at: string | null } | null
    workspaceId: string | null
    /** The partner host this request arrived on (host + edge proof header), null = internal,
     *  undefined = not judged yet. Set by services/partner-hosts.ts partnerHostOf. */
    partnerHost?: import('./services/partner-hosts.js').PartnerHost | null
    /** A setup-only partner session signed this request in (authenticate): the caller may only
     *  finish setting up their second factor. Extension routes under `<prefix>/setup/` read it. */
    partnerSetupOnly?: boolean
    /** The partner caller of a /api/partner/* request, set by routes/partner/guard.ts
     *  requirePartnerCaller (an active member of an active organisation of the host's workspace). */
    partnerCaller?: import('./services/partner/types.js').PartnerCaller
    /** The request id (= its trace id), stamped by plugins/request-trace.ts on /api requests. */
    requestId?: string
    /** Cloud: set by the tenant hook when /api/app-info is let through a suspended or provisioning
     *  tenant. `maintenance`: a Hub shared deployment's app the Hub is updating or moving (never
     *  in Nivaro Cloud). */
    nvrTenantBlock?: {
      kind: 'suspended' | 'provisioning' | 'maintenance'
      name: string
      origin?: string
    }
  }
}
