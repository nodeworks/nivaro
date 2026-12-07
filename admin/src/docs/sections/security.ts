import type { DocSection } from '../types.js'

export const securityMultiDb: DocSection = {
  id: 'multi-db',
  label: 'Multi-Database Support',
  content: [
    { type: 'h1', id: 'multi-db', text: 'Multi-Database Support' },
    {
      type: 'p',
      text: 'Nivaro runs on Microsoft SQL Server, PostgreSQL, MySQL, MariaDB and SQLite, self-hosted or on a managed service (Amazon RDS / Aurora, Google Cloud SQL, Azure SQL, Azure Database for PostgreSQL / MySQL, Neon, Supabase, Crunchy Bridge). Every engine gives the same answers for the same data: text search ignores case, booleans read back as true / false, timestamps are UTC.'
    },
    { type: 'h3', text: 'Engines and minimum versions' },
    {
      type: 'table',
      head: ['Engine', 'DB_CLIENT', 'Minimum', 'Notes'],
      rows: [
        [
          'SQL Server / Azure SQL',
          '`mssql` (default)',
          '2019',
          'The reference engine; every feature works.'
        ],
        [
          'PostgreSQL',
          '`pg`',
          '14',
          'Works through transaction poolers (PgBouncer, Supavisor, Neon -pooler).'
        ],
        [
          'MySQL',
          '`mysql2`',
          '8.0.13',
          'Aurora MySQL 3, Azure Database for MySQL 8.0, Cloud SQL 8.0.'
        ],
        [
          'MariaDB',
          '`mariadb`',
          '10.11',
          'Uses the mysql2 driver; boot refuses a MySQL/MariaDB mix-up with a one-line fix.'
        ],
        [
          'SQLite',
          '`sqlite`',
          '3.x',
          'One process only: demos, local development, small single-server installs, tests. Refused in cloud mode, with NIVARO_ROLE or a read replica.'
        ]
      ]
    },
    { type: 'h3', text: 'Configuration' },
    {
      type: 'pre',
      code: `# .env — either a connection string …
DB_URL=postgres://nivaro:secret@db.example.com:5432/nivaro?sslmode=verify-full
# … or the parts (explicit DB_* win over DB_URL)
DB_CLIENT=mssql        # mssql (default) | pg | mysql2 | mariadb | sqlite
DB_HOST=localhost
DB_PORT=1433           # optional; defaults per dialect (1433 / 5432 / 3306)
DB_DATABASE=nivaro     # SQLite: the database file path
DB_USER=sa
DB_PASSWORD=...

# TLS
DB_ENCRYPT=true
DB_TRUST_SERVER_CERT=false
DB_SSL_MODE=verify-full  # pg / mysql2 / mariadb: disable | require | verify-ca | verify-full
DB_SSL_CA=/run/secrets/db-ca.pem

# Behind a transaction pooler: run migrations on the direct endpoint
DB_MIGRATION_URL=postgres://nivaro:secret@db-direct.example.com:5432/nivaro`
    },
    {
      type: 'ul',
      items: [
        'Passwords in `DB_URL` / `DB_MIGRATION_URL` are masked everywhere they could show (environment viewer, health, logs, provisioning errors).',
        '`DB_URL` accepts `postgres://`, `postgresql://`, `mysql://`, `mariadb://`, `sqlserver://`, `mssql://` and Azure JDBC strings; `_FILE` variants read the value from a file.',
        'Database drivers are installed on demand — only the driver for the configured engine needs to be present (`better-sqlite3` is optional).'
      ]
    },
    { type: 'h3', text: 'SQL Server-only features' },
    {
      type: 'p',
      text: 'App-managed stored procedures, SQL checks, database tuning and the DMV panels (deadlocks, expensive SQL, index usage), restore drills, environment refresh and T-SQL custom queries need SQL Server. On other engines their routes answer 501 `NOT_SUPPORTED_ON_DATABASE` ("This needs a SQL Server database."), their scheduled jobs and readiness checks skip quietly, and health pages leave those panels out.'
    },
    {
      type: 'note',
      text: 'Pick one engine per deployment — switching engines on an existing database is not supported; use Environment Sync (schema snapshot export/import) to move schema between deployments. Full recipes per managed host: docs/databases.md in the repository.'
    }
  ]
}

export const securityReadReplica: DocSection = {
  id: 'read-replica',
  label: 'Read Replica',
  content: [
    { type: 'h1', id: 'read-replica', text: 'Read Replica Support' },
    {
      type: 'p',
      text: 'Heavy read traffic can be routed to a read replica. When `DB_READ_HOST` is set, Nivaro opens a second Knex connection (`dbRead`) pointing at the replica and uses it for read-only query paths; all writes continue to go to the primary.'
    },
    {
      type: 'pre',
      code: `# .env
DB_READ_HOST=replica.internal
DB_READ_PORT=1433   # optional; defaults to DB_PORT`
    },
    {
      type: 'ul',
      items: [
        'When `DB_READ_HOST` is unset, `dbRead` is the same connection as the primary — zero config changes needed in code.',
        'Credentials, database name, and dialect are inherited from the primary connection settings.',
        'Replication lag is your responsibility: reads through the replica may briefly trail writes.'
      ]
    }
  ]
}

export const securityTwoFactor: DocSection = {
  id: 'two-factor',
  label: 'Two-Factor Auth (TOTP)',
  content: [
    { type: 'h1', id: 'two-factor', text: 'Two-Factor Authentication (TOTP)' },
    {
      type: 'p',
      text: 'Users can protect their account with a time-based one-time password (TOTP) from any authenticator app (Microsoft Authenticator, Google Authenticator, 1Password, etc.). Setup is self-service from the Profile page, which shows a QR code to scan plus a manual secret.'
    },
    { type: 'h3', text: 'Enrolment flow' },
    {
      type: 'ul',
      items: [
        'Profile → Two-Factor Authentication card → Enable. The server generates a secret and returns an otpauth:// QR code.',
        'Scan the QR code, then confirm with a 6-digit code to activate.',
        'Once enabled, login requires a second step: after credentials/OIDC succeed the user is redirected to /login?totp=1 and must submit a current code.'
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/two-factor/setup     // begin enrolment → { secret, otpauth_url }
POST /api/two-factor/verify    // confirm with { code } → activates 2FA
POST /api/two-factor/disable   // turn off (requires valid code)

// Login second step (session is pending until verified):
POST /api/auth/totp            // { code } → completes the session`
    },
    {
      type: 'note',
      text: 'TOTP applies on top of any primary auth method. Static API tokens and API keys are not affected by 2FA — they authenticate machine-to-machine traffic directly.'
    }
  ]
}

export const securitySaml: DocSection = {
  id: 'saml-sso',
  label: 'SAML SSO',
  content: [
    { type: 'h1', id: 'saml-sso', text: 'SAML 2.0 Single Sign-On' },
    {
      type: 'p',
      text: 'In addition to Microsoft OIDC, Nivaro can act as a SAML 2.0 service provider for identity providers such as Okta, OneLogin, or ADFS. SAML is enabled entirely through environment variables — when `SAML_ENTRY_POINT` is set, the SAML routes activate.'
    },
    { type: 'h3', text: 'Environment' },
    {
      type: 'pre',
      code: `SAML_ENTRY_POINT=https://idp.example.com/sso/saml   # IdP SSO URL
SAML_ISSUER=nivaro                                   # SP entity ID
SAML_CERT="-----BEGIN CERTIFICATE-----..."           # IdP signing certificate
SAML_CALLBACK_URL=https://nivaro.example.com/api/auth/saml/callback
SAML_AUDIENCE=nivaro                                 # expected audience (optional)`
    },
    { type: 'h3', text: 'Endpoints' },
    {
      type: 'table',
      head: ['Endpoint', 'Purpose'],
      rows: [
        ['GET /api/auth/saml/login', 'Redirects the browser to the IdP'],
        ['POST /api/auth/saml/callback', 'Assertion consumer service — creates the session'],
        ['GET /api/auth/saml/metadata', 'SP metadata XML for IdP configuration']
      ]
    },
    {
      type: 'warn',
      text: 'Signed responses AND signed assertions are enforced — assertions that are unsigned or signed with an unexpected certificate are rejected. There is no option to relax this.'
    }
  ]
}

export const securityApiKeys: DocSection = {
  id: 'api-keys',
  label: 'Named API Keys',
  content: [
    { type: 'h1', id: 'api-keys', text: 'Named API Keys with Scopes' },
    {
      type: 'p',
      text: 'Named API keys are a managed alternative to per-user static tokens. Each key has a name, an optional expiry, a set of scopes, an optional IP allowlist, and an optional per-key rate limit. Keys are prefixed with `nvk_` and are shown exactly once at creation — only a SHA-256 hash is stored.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Keys are created and managed on the /api-keys page: name the key, pick scopes, set an optional expiry, IP allowlist, and rate limit, then copy the `nvk_` token from the one-time reveal. Existing keys can be renamed, re-scoped, or revoked from the same list.'
    },
    { type: 'h3', text: 'Properties' },
    {
      type: 'table',
      head: ['Property', 'Behaviour'],
      rows: [
        [
          'Token format',
          '`nvk_` prefix + random secret; sha256 hash stored, plaintext never persisted'
        ],
        [
          'Scopes',
          'A list of `{ collection, actions }`. Actions are read, create, update, delete, or `*`. A collection of `*` means every collection. Left out, the key may do whatever its owner may.'
        ],
        ['Expiry', 'Optional timestamp; expired keys are rejected'],
        ['IP allowlist', 'Optional list of CIDRs/IPs the key may be used from'],
        [
          'Rate limit',
          '`rate_limit_per_minute`. Calls past it answer `429` `API_KEY_RATE_LIMITED` with `Retry-After`.'
        ],
        [
          'Sandbox',
          '`sandbox: true`. Reads are real. Writes are rehearsed and nothing is stored. See below.'
        ]
      ]
    },
    { type: 'h3', text: 'Sandbox keys' },
    {
      type: 'p',
      text: "A sandbox key is for a partner testing against a live instance. Reads answer real data within the key's scopes. A create through the items API runs everything a create runs (contracts, hooks, rules, generated ids, validation, the database's own constraints) and answers like the real one, with `sandbox: true`, and nothing is stored. A refusal answers the status and code the real request would."
    },
    {
      type: 'table',
      head: ['Call', 'With a sandbox key'],
      rows: [
        ['GET anywhere', 'Real.'],
        [
          'POST /api/items/:collection',
          'Rehearsed in full. `201` with the record as it would be stored.'
        ],
        [
          'PATCH, DELETE /api/items/:collection/:id',
          'Permission is checked and the answer is shaped like the real one. Rules do not run.'
        ],
        ['Bulk and batch item calls', '`403`.'],
        [
          'GraphQL mutations',
          'Only `create_<collection>_dry_run`. Any other answers `SANDBOX_KEY_DRY_RUN_ONLY`.'
        ],
        ['Any other write', '`403` `SANDBOX_KEY_READ_ONLY`.']
      ]
    },
    { type: 'h3', text: 'Usage' },
    {
      type: 'pre',
      code: `# Create (admin)
POST /api/api-keys
{
  "name": "warehouse-feed",
  "scopes": [
    { "collection": "orders", "actions": ["read", "update"] },
    { "collection": "order_lines", "actions": ["read"] }
  ],
  "rate_limit_per_minute": 120,
  "expires_at": "2027-01-01"
}
# → { "key": "nvk_..." }   // shown once — store it now

# Authenticate exactly like a Bearer token:
curl -H "Authorization: Bearer nvk_..." https://nivaro.example.com/api/items/articles

# Manage
GET    /api/api-keys        # list (hashes only, never plaintext)
PATCH  /api/api-keys/:id    # rename, change scopes/expiry/allowlist
DELETE /api/api-keys/:id    # revoke immediately`
    },
    { type: 'h3', text: 'What scopes hold a key to' },
    {
      type: 'ul',
      items: [
        'Scopes narrow what the owner may do. They never add to it: a key scoped to update orders still needs an owner whose role may update orders.',
        'They apply to every read and write that is checked per collection: the items API, GraphQL including nested fields, bulk calls, queues, comments and files attached to records.',
        'They apply to keys owned by administrators too. A key with narrowed scopes cannot use administrator routes.',
        'A call outside the scopes answers `403` `API_KEY_SCOPE_MISSING`, and the message names the action and collection the key lacks.'
      ]
    },
    {
      type: 'pre',
      code: `HTTP/1.1 403 Forbidden

{
  "statusCode": 403,
  "error": "Forbidden",
  "message": "This API key has no create scope on invoices",
  "code": "API_KEY_SCOPE_MISSING",
  "scope": { "action": "create", "collection": "invoices" }
}`
    },
    {
      type: 'note',
      text: 'Keys are managed in the admin UI at /api-keys. Because only the hash is stored, a lost key cannot be recovered — revoke and re-issue.'
    },
    { type: 'h2', id: 'api-keys-run-as', text: 'Run the playground as a key' },
    {
      type: 'p',
      text: "The GraphQL explorer's \"Run as\" control lets an administrator send queries as any named key: `POST /api/api-keys/:id/simulate-token` mints a fifteen-minute `nvq_` token that carries the key's identity, scopes, row restrictions, depth cap and sandbox flag, so a scope refusal, a depth refusal or a rehearsed mutation reads exactly as the key's holder sees it. Nothing is counted against the key — no rate-limit tick, no last-used stamp, no IP check, no attribution in the request log (the rows read `key_sim`). A revoked or expired key refuses the same way it refuses its holder."
    },
    {
      type: 'p',
      text: "The explorer toolbar saves the current query, its variables and the key it ran as, as a fixture (kept in the browser), so a partner's exact call can be replayed after a schema change."
    },
    { type: 'h2', id: 'api-keys-usage', text: 'Usage per key and monthly statements' },
    {
      type: 'p',
      text: "A key's Usage button on /api-keys opens one month of its calls: calls by day and by route family (`items/<collection>`, `graphql`, `inbound/<key>`…), the error rate, rate-limit refusals (429 or `API_KEY_RATE_LIMITED`), refused calls (401 / 403), successful reads and writes, and the GraphQL operations it ran. CSV downloads the same figures as one flat file. The request log keeps 14 days, so a month that reaches further back is marked partial and says from which day it counts; the log records no row or byte counts, so egress is shown as successful reads."
    },
    {
      type: 'p',
      text: 'Turn on the monthly usage statement in the same sheet and the key emails last month’s figures on the 1st (cron `api-key-usage-statements`, 07:10) to its usage contact, or to the key’s owner when no contact is set. Each key gets one statement per month; mail test mode applies.'
    },
    {
      type: 'pre',
      code: `GET   /api/api-keys/:id/usage?month=2026-09            // monthly report (JSON)
GET   /api/api-keys/:id/usage?month=2026-09&format=csv // same, as CSV
GET   /api/api-keys/:id/usage                         // last 30 days (the older summary)
PATCH /api/api-keys/:id  { "usage_statement": true, "usage_contact": "team@partner.example" }`
    }
  ]
}

export const securityAlerts: DocSection = {
  id: 'security-alerts',
  label: 'Security Alerts',
  content: [
    { type: 'h1', id: 'security-alerts', text: 'Security alerts to administrators' },
    {
      type: 'p',
      text: 'Nivaro tells every administrator when something security-relevant happens (SOC 2 CC7, security event detection). Alerts arrive through the normal notification stack — the bell, push, and email or Teams when a person turned those on — in their own category, **Security alerts**, which each administrator can mute or route in Profile → Notification rules. Only administrators ever receive them.'
    },
    { type: 'h2', id: 'security-alerts-events', text: 'What raises an alert' },
    {
      type: 'table',
      head: ['Switch', 'Raised when'],
      rows: [
        [
          'Administrator rights',
          'Someone gains or loses administrator rights: their role changed to or from an admin role, or a new account (created by an administrator, or a first sign-in through directory group mapping) starts as an administrator.'
        ],
        [
          'Role changes',
          'Any person’s role changes — on their profile, by a bulk action, Copy access, authorizing an access request, directory group mapping at sign-in, or SCIM.'
        ],
        [
          'Role permissions',
          'A role is created, cloned or deleted; it gains or loses administrator rights or app sign-in; a permission is added, removed, or its fields / record filter change; its admin screens change.'
        ],
        [
          'API keys',
          'An API key is created, or edited so it reaches further: more collections or actions, record limits removed or loosened, more network addresses, rehearsal mode turned off, switched back on, or a later (or no) expiry. A narrower key raises nothing.'
        ],
        [
          'Repeated refusals',
          'One caller is refused access (HTTP 403) at least 25 times within 5 minutes (both adjustable). The caller is the API key when one was used, else the signed-in person, else the network address. One alert per caller per hour.'
        ],
        [
          'Administrator sign-in from a new location',
          'An administrator signs in from a network address not seen for them in the last 90 days. The other administrators are told (the person gets their own “New sign-in” notice as before).'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Every alert says in plain words who did what to whom — “Alex Kim changed Jordan Lee’s role from Editor to Administrator” — and opens the person, role or API key it is about. The administrator who made a change is not told about it, unless they are the only administrator.'
    },
    { type: 'h2', id: 'security-alerts-coalescing', text: 'One alert per burst' },
    {
      type: 'ul',
      items: [
        'Changes are gathered for about 8 seconds per kind and per person making them, then sent as one alert: a bulk role change of 40 people, or a role edited permission by permission, is one notification listing what changed.',
        'The gathering happens in Redis, so it holds across API replicas: whichever replica saw the first change sends the alert for all of them. Without Redis (a single process) it happens in memory.',
        'The refusal counter is a Redis key per caller that lives for the window, shared by every replica. Keys and in-memory state carry the tenant in cloud mode.',
        'At most 30 alerts per hour are delivered per instance (tenant); past that they are still recorded, not sent.',
        'An administrator viewing as someone else (View as) does not count towards that person’s refusals — exploring as them is deliberate.'
      ]
    },
    { type: 'h2', id: 'security-alerts-settings', text: 'Settings and history' },
    {
      type: 'p',
      text: 'Security & privacy (`/security-center`) has a **Security alerts** card: one switch per kind (all on by default), the refusal threshold and window, and the alerts sent in the last 90 days. The settings are per instance, stored under the `security_alerts` key of this instance’s `nivaro_settings_overrides` row (no migration). Every alert sent is also an activity row with action `security-alert`.'
    },
    {
      type: 'pre',
      code: `GET   /api/security/alert-settings      (admin)
PATCH /api/security/alert-settings      (admin)
{ "role_changes": true, "admin_rights": true, "role_permissions": true,
  "api_keys": true, "access_denied": true, "access_denied_threshold": 25,
  "access_denied_minutes": 5, "admin_signin": true }
→ 400 { "error": "...", "fields": { "access_denied_threshold": "A whole number from 5 to 10,000" } }

GET   /api/security/alerts              (admin) — the last 90 days, newest first
→ { "data": [{ "id", "kind", "subject", "message", "path", "delivered", "at" }] }`
    },
    {
      type: 'note',
      text: 'Changes made by raw SQL or outside the API routes named above (for example a config promotion that copies roles) do not raise alerts — the activity log and Config review remain the record for those.'
    }
  ]
}

export const securityMasquerade: DocSection = {
  id: 'masquerade',
  label: 'Masquerade',
  content: [
    {
      type: 'p',
      text: 'A masquerade is visible to everyone: while it runs, the Online list marks the person with a "<admin> masquerading" pill, and any chat message sent under it carries "via <admin>" beside the sender. Presence and messages are still recorded under the masqueraded person; the admin behind them is stored alongside (chat_messages.masquerade_admin) and kept in a short-lived marker that the masquerade session refreshes.'
    },
    { type: 'h1', id: 'masquerade', text: 'Masquerade (View as User)' },
    {
      type: 'p',
      text: 'Admins can mint a short-lived masquerade token that authenticates as another user — server-side, so RBAC, row-level security, and activity logging all genuinely run as the target. This is how support and admins reproduce exactly what a user sees.'
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'ul',
      items: [
        '`POST /api/auth/masquerade` (admin only) with `{ "user_id": "<uuid>" }` returns an `nvm_`-prefixed Bearer token backed by Redis with a 4-hour TTL.',
        'The `authenticate` middleware and the Socket.io `auth` handler both resolve `nvm_` tokens to the target user; API requests and realtime events behave identically to a real session.',
        '`GET /api/auth/me` adds `"masquerade": true` while a masquerade token is in use, so frontends can show a banner.',
        '`DELETE /api/auth/masquerade` (called with the `nvm_` token) revokes it immediately; otherwise it expires on its own.',
        'Start and stop are activity-logged as `masquerade-start` / `masquerade-stop` against the issuing admin.'
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/auth/masquerade
Authorization: Bearer <admin-token>
Content-Type: application/json

{ "user_id": "57DA6884-E9BD-4A66-8F74-FFA6EC8B8B59" }

→ 200 { "data": { "token": "nvm_...", "user": { "id": "...", "first_name": "...", "last_name": "...", "email": "..." } } }
→ 400 { "error": "user_id is required" }        // or "Cannot masquerade as yourself"
→ 403 { "error": "Forbidden" }                  // caller is not an admin
→ 404 { "error": "User not found or inactive" }

DELETE /api/auth/masquerade
Authorization: Bearer <nvm_-token>

→ 200 { "ok": true }
→ 400 { "error": "Not a masquerade session" }`
    },
    { type: 'h3', text: 'View as, from a person’s page' },
    {
      type: 'p',
      text: 'The admin app’s "View as" button (People page → header) mints a token and opens a new tab on it. The token lives only in that tab’s sessionStorage and rides every request as a bearer, so the admin’s other tabs stay the admin; an amber bar names the person ("Viewing as David Pry — you see and act exactly as David. Admins can see changes were made by you.") and "Stop viewing as" revokes the token and closes the tab. From a record (the eye beside an owner, or "Open as …"), the tab opens on that record — in the admin app and in a headless frontend that reads the opener’s `path`. See People page tools.'
    },
    { type: 'h3', text: 'Exactly the person — and who sees that it was you' },
    {
      type: 'ul',
      items: [
        'A View-as tab is the person: the same screens, data, buttons and permissions, judged as them on the server (their role, their admin standing, whether they own the step). A move they cannot make shows locked with the same reason they see; a save, a move, a comment or an upload is done as them.',
        'Only credential routes are refused (API keys, connected apps, static tokens, kiosk links, a nested View-as): what they minted would belong to the person.',
        'The administrator behind every write is stored beside it: on the activity row (`nivaro_activity.actor` = `{kind: "view_as", id: <admin>, on_behalf_of: <person>}`, which also covers record saves, revisions, comments, tasks, support tickets, uploads and approval decisions), on a pipeline move, which writes no activity row of its own, a separate `view-as-move` activity row is written under View-as only (collection `nivaro_workflow_history`, item = the history row id; left out of every activity list), and a chat message keeps it in `chat_messages.masquerade_admin`. No schema change.',
        'Administrators — and only administrators — read it: the Activity page, the record history, the pipeline history and the comment thread say "Rob Lee as David Pry".',
        'Everyone else, the person included, sees exactly what they would see had the person done it: no "as" in the history, and notifications, emails, webhooks and partner payloads are unchanged.'
      ]
    },
    {
      type: 'warn',
      text: 'A masquerade token carries the target user’s full permissions — including admin, if the target is an admin. Tokens live in Redis under `masq:<token>`; restarting Redis revokes all active masquerades.'
    }
  ]
}

export const securityScim: DocSection = {
  id: 'scim',
  label: 'SCIM 2.0 Provisioning',
  content: [
    { type: 'h1', id: 'scim', text: 'SCIM 2.0 User Provisioning' },
    {
      type: 'p',
      text: 'Identity providers (Azure AD / Entra, Okta) can provision and deprovision Nivaro users automatically via SCIM 2.0. The endpoint implements the Users resource with standard SCIM JSON.'
    },
    { type: 'h3', text: 'Setup' },
    {
      type: 'ul',
      items: [
        'Create an API key with the `scim` scope (Admin → API Keys).',
        'Point your IdP at `https://nivaro.example.com/api/scim/v2` with the key as the bearer token.',
        'Provisioned users are matched/created by email; deactivation in the IdP deactivates the Nivaro user.'
      ]
    },
    {
      type: 'pre',
      code: `GET    /api/scim/v2/Users            # list (supports filter=userName eq "...")
GET    /api/scim/v2/Users/:id
POST   /api/scim/v2/Users            # create
PATCH  /api/scim/v2/Users/:id        # partial update (active flag, names)
PUT    /api/scim/v2/Users/:id        # replace
DELETE /api/scim/v2/Users/:id        # deactivate`
    },
    {
      type: 'note',
      text: 'SCIM authenticates only with an API key carrying the scim scope — sessions and static user tokens are rejected on these routes.'
    }
  ]
}

export const securityFieldEncryption: DocSection = {
  id: 'field-encryption',
  label: 'Field Encryption at Rest',
  content: [
    { type: 'h1', id: 'field-encryption', text: 'Field-Level Encryption at Rest' },
    {
      type: 'p',
      text: 'Individual fields can be encrypted at rest with AES-256-GCM. Mark a field as encrypted in the Data Model (stored as `is_encrypted` on nivaro_fields) and the items service transparently encrypts on write and decrypts on read — API consumers and the admin UI see plaintext, the database stores ciphertext.'
    },
    { type: 'h3', text: 'Setup' },
    {
      type: 'pre',
      code: `# .env — 32-byte key (hex or base64)
ENCRYPTION_KEY=4f8d...64-hex-chars...c2a1

# Then in Data Model → field → toggle "Encrypted at rest"`
    },
    {
      type: 'ul',
      items: [
        'Encryption/decryption happens inside the items service — hooks, computed fields, and the REST/GraphQL APIs all see decrypted values.',
        'Each value gets a fresh random IV; ciphertext is stored as iv:tag:data.',
        'Existing plaintext values are encrypted the next time the row is written.'
      ]
    },
    {
      type: 'warn',
      text: 'Encrypted fields are NOT searchable or filterable — the database only sees ciphertext, so WHERE clauses, sort, and full-text search cannot use them. Losing ENCRYPTION_KEY makes encrypted values permanently unrecoverable.'
    }
  ]
}

export const securityRowIsolation: DocSection = {
  id: 'row-level-isolation',
  label: 'Row-Level Workspace Isolation',
  content: [
    { type: 'h1', id: 'row-level-isolation', text: 'Row-Level Workspace Isolation' },
    {
      type: 'p',
      text: 'Workspace isolation now extends beyond collections and roles to individual rows. Add a `workspace_id` column to any business table and the items service automatically filters reads and stamps writes with the active workspace.'
    },
    { type: 'h3', text: 'Rules' },
    {
      type: 'ul',
      items: [
        'The `workspace_id` column is optional per table — tables without it behave exactly as before (no row filtering).',
        'Rows with a NULL `workspace_id`, and tables without the column entirely, belong to the default workspace.',
        'On create, `workspace_id` is stamped with the request workspace (x-workspace header → user.current_workspace → default).',
        'On read, rows are filtered to the active workspace (plus NULL rows when in the default workspace).'
      ]
    },
    {
      type: 'note',
      text: 'This is opt-in per table. Adding the column via Data Model → add field "workspace_id" (uuid) on a collection enables isolation for that collection immediately.'
    }
  ]
}

export const securityQuotas: DocSection = {
  id: 'usage-quotas',
  label: 'Usage Quotas',
  content: [
    { type: 'h1', id: 'usage-quotas', text: 'Usage Quotas per Workspace' },
    {
      type: 'p',
      text: 'Workspaces can be capped on resource usage. Quotas are stored as JSON on `nivaro_workspaces.quotas` and live counters are tracked in `nivaro_usage_counters`. When a quota is exceeded the API returns `429 Too Many Requests` for the relevant operation.'
    },
    { type: 'h3', text: 'Quota shape' },
    {
      type: 'pre',
      code: `// nivaro_workspaces.quotas (JSON)
{
  "max_items": 100000,        // total rows across workspace collections
  "max_storage_mb": 5120,     // uploaded file bytes
  "max_api_requests_day": 500000
}`
    },
    {
      type: 'ul',
      items: [
        'Counters increment as operations happen; exceeding a limit blocks further creates/uploads/requests with 429 until usage drops or the quota is raised.',
        'The Workspaces admin page shows usage meters (current vs. limit) per workspace.',
        'Omit a key (or the whole quotas object) for unlimited.'
      ]
    }
  ]
}

export const securityWorkspaceTemplates: DocSection = {
  id: 'workspace-templates',
  label: 'Workspace Templates',
  content: [
    { type: 'h1', id: 'workspace-templates', text: 'Workspace Templates' },
    {
      type: 'p',
      text: 'A workspace can be snapshotted into a reusable template — its collections, fields, relations, roles, and configuration are captured into `nivaro_workspace_templates` and replayed into any new workspace.'
    },
    { type: 'h3', text: 'Using templates' },
    {
      type: 'ul',
      items: [
        'Workspaces page → a workspace\'s menu → "Save as template" snapshots the workspace schema.',
        'When creating a workspace, choose "From template" to replay a saved template into the new workspace.',
        'Templates capture schema and configuration, not item data.'
      ]
    },
    {
      type: 'note',
      text: 'Replay is additive — it creates collections and roles inside the new (empty) workspace and never touches other workspaces.'
    }
  ]
}

export const securityRetentionPolicies: DocSection = {
  id: 'retention-policies',
  label: 'Privacy & Retention Policies',
  content: [
    { type: 'h1', id: 'retention-policies', text: 'Privacy & Retention Policies' },
    {
      type: 'p',
      text: 'Retention policies identify people who have not signed in for a configurable period (and, optionally, have left the company per directory sync) and either redact their PII, delete the account, or suspend it. This supports GDPR/CCPA data minimisation requirements without manual intervention.'
    },
    { type: 'h3', text: 'Who is in scope' },
    {
      type: 'p',
      text: 'A person is a candidate only when EVERY gate holds:'
    },
    {
      type: 'ul',
      items: [
        'No sign-in since the cutoff: `nivaro_users.last_access` is empty or older than the threshold (months). A recent sign-in always protects. The activity log is not read.',
        '**Left the company** (option `require_directory_gone`, Settings: "Only people who have left the company"): directory sync marks the account `missing` or `disabled` (`nivaro_users.directory_status`), with a verdict taken in the last 7 days.',
        'Not a machine account (`account_kind` set, or an integration/bot address) — an idle integration is not a leaver.',
        'Partner people (members of a partner workspace organisation) are never retention candidates, like machine accounts: staff or their organisation\'s admins turn them off. The run counts them as "partner people" kept out. A run that cannot read the partner membership refuses (nothing is judged or written), because redaction cannot be undone.',
        'Not under an active legal hold, not already redacted, and not in the protected addresses or roles.'
      ]
    },
    {
      type: 'warn',
      text: 'A policy with "Only people who have left the company" on REFUSES to run — nothing is judged or written — while directory sync is off, has never completed, or last completed more than 7 days ago. The refusal is recorded as a run with its reason, and a scheduled run fails its job so Background Jobs shows it.'
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'ul',
      items: [
        'Redacted users get `is_redacted = true`, are suspended, get one `user-retention-suspend` activity row each saying why, and are excluded from all user pickers and list endpoints.',
        'Policies can be executed manually (Dry run / Run now) or on their own cron expression (`cron_schedule`). Each scheduled policy is a Background Jobs entry `retention-policy-<id>` on the background pool. Directory sync runs at 04:15, so a policy that needs it should run after that (e.g. `45 4 * * *`).',
        'Dry-run mode on the policy makes every run — manual or scheduled — a preview: nothing is written, the run is still recorded.',
        'Every execution (including a refusal) is recorded in `nivaro_retention_runs` with an affected count and up to 50 sample IDs for audit.'
      ]
    },
    { type: 'h3', text: 'Actions' },
    {
      type: 'table',
      head: ['Action', 'What happens'],
      rows: [
        [
          'redact',
          'Wipes configured PII fields, sets is_redacted=true, suspends account. Default.'
        ],
        ['delete', 'Hard-deletes the user row. Irreversible — use with caution.'],
        ['suspend_only', 'Sets status=suspended and is_redacted=true. No field values changed.']
      ]
    },
    { type: 'h3', text: 'Redaction template' },
    {
      type: 'p',
      text: 'The `redact_value_template` string (default `Redacted_{{id}}`) is used for email and external_id fields so they remain unique in the database. Other fields (first_name, last_name, job_title, avatar) are set to the literal string "Redacted".'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `GET    /api/retention             // list policies (admin)
POST   /api/retention             // create policy
PATCH  /api/retention/:id         // update policy
DELETE /api/retention/:id         // delete policy
POST   /api/retention/:id/run     // execute (add ?dry_run=true for preview)
GET    /api/retention/:id/runs    // run history`
    },
    {
      type: 'note',
      text: 'All retention endpoints require admin access. A run answers `affected_count`, `affected_ids` (up to 50), `dry_run` (true whenever nothing was written), `refused` (the reason, or null), `cutoff`, `candidates` (up to 500 people, each with `reasons` — one line per gate it matched), `candidates_truncated` and `skipped` (how many each gate kept out: machine, excluded, signed_in, directory_present).'
    }
  ]
}

export const securityUserScopes: DocSection = {
  id: 'user-scopes',
  label: 'User Scopes',
  content: [
    { type: 'h1', id: 'user-scopes', text: 'User Scopes' },
    {
      type: 'p',
      text: 'User Scopes give each user per-dimension DEFAULT filter values (seed their filter UIs) and RESTRICTED values (server-enforced row scoping — the user can only see rows matching the picked values). A scope dimension names a target collection (e.g. a "Zone" dimension targeting `divisions`); how it filters every other business collection is auto-resolved from the relations graph — including junction-table hops — so new collections are covered the moment a relation to the target exists.'
    },
    {
      type: 'p',
      text: "Editing a user's RESTRICTED values on their admin page stages the change behind an impact preview: for the biggest collections that route to the dimension it shows how many records are visible now vs after the change, and — because a wrong pick is a quiet total denial — how many records would be GAINED and LOST, naming the newest five of each by their display label. Nothing is written until Apply."
    },
    { type: 'h3', text: 'Dimensions' },
    {
      type: 'ul',
      items: [
        'Manage dimensions at **Settings → User Scopes** (`/scope-dimensions`): name, label, target collection, display field.',
        'The **coverage table** previews how the dimension resolves per collection: `self` (the target itself), `auto` (derived route via relations), `override` (pinned field path), `excluded`, or `unreachable`.',
        '`strict` — restricted users are DENIED (zero rows) on collections the dimension cannot reach, instead of being left unfiltered.',
        '`overrides` pin an explicit field path per collection; `exclusions` opt a collection out entirely.',
        'A link table is a route only between the two sides it pairs. One that also carries other columns (a membership row with a zone or a type on it) never links those columns to each other, so a lookup cannot pick up a dimension from them. Shared lookups that still reach a dimension by accident belong in `exclusions`.',
        'Another dimension\'s target table (e.g. `projects` when a Project dimension exists) is reference data: other dimensions leave it unfiltered so labels and pickers keep working — unless a dimension names an override path for that table, which opts it in (e.g. Zone → `projects: ["divisions"]` makes projects follow the person\'s zones).'
      ]
    },
    { type: 'h3', text: 'Per-user values' },
    {
      type: 'ul',
      items: [
        'Admins set both modes on the user page (Scopes card): defaults and restrictions.',
        'Users self-serve their own DEFAULTS from their profile — restrictions are admin-only.',
        'Values are stored as target-collection record ids, so renaming a zone never breaks a scope.'
      ]
    },
    { type: 'h3', id: 'user-scopes-bulk', text: 'Bulk restricted zones' },
    {
      type: 'p',
      text: 'Administrators change many people\u2019s RESTRICTED values at once from the people list: tick people, choose Restricted zones, pick Add or Remove and the zones, then Preview. The preview lists every person with their zones now and after, and nothing is saved until Apply. Add puts the picked zones next to the ones a person already has; Remove takes only the picked zones away. Defaults, other dimensions and zones you did not pick are never touched, and each person\u2019s change is logged under the administrator.'
    },
    {
      type: 'ul',
      items: [
        'A person with no zone restriction sees every zone, so Add leaves them as they are rather than narrowing them to the picked zones.',
        'Remove never takes away someone\u2019s last restricted zone by default: with none left they would see every zone. The preview names them; tick the opt-in under the preview to remove it anyway.',
        'Up to 500 people per run. A person whose save fails is named; the others are still saved.'
      ]
    },
    { type: 'h3', text: 'Enforcement and seeding' },
    {
      type: 'ul',
      items: [
        'Restrictions are enforced server-side on every item read (list + single) and on native report widgets, alongside role row filters.',
        'Defaults are never enforced — they pre-select filter chips and quick filters (collection browser, reports) the first time a surface loads; restricted values also narrow the visible filter options.',
        'Raw-SQL surfaces (custom queries, stored procedures, query-type report widgets, queue caches) cannot be dimension-filtered — treat those as curated, not scoped.'
      ]
    },
    {
      type: 'p',
      text: 'Restrictions apply to administrators too. An administrator with a RESTRICTED scope sees only the rows inside it — in collection lists, single records, queues and worklists, pickers, search, dashboards and reports, exports, record history, comments and tasks on records, files attached to records, and custom queries that declare scope parameters — exactly like anyone else, and an update or delete of a record outside it is a not-found. Everything else an administrator has stays: no role policy checks, no role row filters, system tables and the admin consoles. An administrator with no restriction sees every record, as before. Remove the restriction on their Scopes card to give an administrator every zone back.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `GET  /api/scope-dimensions                  # registry (authenticated)
POST/PATCH/DELETE /api/scope-dimensions[/:id]  # admin
GET  /api/scope-dimensions/:id/coverage     # live per-collection route preview (admin)
GET  /api/users/me/scopes                   # caller's dimensions + defaults + restricted
PUT  /api/users/me/scopes/:dimension        # self-edit defaults only { values: [ids] }
GET/PUT /api/user-scopes/:userId            # admin: both modes { dimension, mode, values }
POST /api/user-scopes/bulk                  # admin: { user_ids (≤500), dimension, op: add|remove,
                                            #   values, preview?, allow_empty? } — restricted values only`
    },
    { type: 'h3', text: 'Access requests' },
    {
      type: 'p',
      text: 'When a record is hidden from someone, the access-denied panel explains why and offers "Request access". The request notifies admins and lands under System → Access Requests with the reasons captured at that moment (evaluated as the requester): a role without read permission, a row-level rule, or a User Scope whose values exclude the record — with the record\'s own value named ("this record\'s Zone is National, you are limited to Zone 1, 2, 3"). Granting applies the smallest fitting change: widen that scope by the record\'s value, or add a read policy to the role. Row-level rules are never changed automatically — the request stays pending and says what still blocks it. Both sides are notified; a whole-collection request works the same way with a read policy. Admins see the pending count on the notification bell (with a Review shortcut) and a "Access requests waiting on you" section in the daily digest; a request nobody acted on within 14 days expires with a note to the requester.'
    },
    {
      type: 'pre',
      code: `POST /api/access-requests { collection, item?, note? }   # any user
GET  /api/access-requests?status=pending|granted|denied  # admin — rows carry reasons + plan
POST /api/access-requests/:id/resolve { decision: 'grant' | 'deny' }
     # → { status, applied: [...], remaining: [...] }  (status stays 'pending' when something still blocks)`
    },
    { type: 'h2', id: 'security-suspended-why', text: 'Why an account is suspended' },
    {
      type: 'p',
      text: "A suspended account's page leads with the reason and the mechanism that wrote it: directory sync (the account is gone from or disabled in the company directory), a retention policy (named, with the inactivity window — every user it touches now gets its own activity row), offboarding, an account merge, or an administrator's edit (from the revision that flipped the status). The person who hit \"we couldn't sign you in\" is told an administrator can see the reason on their account page. `GET /api/users/:id/suspension` returns the same fact; a legacy account redacted by the old nightly job is recognised from its Redacted_ address."
    }
  ]
}
