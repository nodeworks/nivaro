import type { DocSection } from '../types.js'

export const aiContentValidation: DocSection = {
  id: 'ai-content-validation',
  label: 'AI Content Validation',
  content: [
    { type: 'h1', id: 'ai-content-validation', text: 'AI Content Validation' },
    {
      type: 'p',
      text: 'AI content validation checks items against natural-language rules before they are saved. Rules are written in plain English per collection ("the title must not contain pricing information", "the summary must be in a professional tone") and evaluated by Claude against the submitted values. Each rule is either soft (warn) or hard (block).'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open Collections → ✏ Edit on the collection → Settings tab → "AI Features" card. Add validation rules as plain-text statements and choose Warn or Block per rule. Settings are stored per collection in `nivaro_ai_collection_settings`. In the item editor, violations of soft rules appear as inline warnings next to the affected fields — the save still goes through. Hard rules block the save.'
    },
    { type: 'h3', text: 'Soft warn vs hard block' },
    {
      type: 'table',
      head: ['Mode', 'Item editor', 'API behaviour'],
      rows: [
        [
          'Soft (warn)',
          'Inline warning banner per violated rule; user may save anyway.',
          'Save succeeds; violations are returned for display only.'
        ],
        [
          'Hard (block)',
          'Save is prevented until the content passes or the rule is changed.',
          'Create/update is rejected with `422 Unprocessable Entity` listing the violated rules.'
        ]
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/ai/validate
Authorization: Bearer <token>

{
  "collection": "articles",
  "data": { "title": "Cheap deal — only $9.99!", "body": "..." }
}

→ {
  "data": {
    "valid": false,
    "violations": [
      {
        "rule": "The title must not contain pricing information",
        "severity": "block",
        "explanation": "The title mentions a specific price ($9.99)."
      }
    ]
  }
}`
    },
    {
      type: 'note',
      text: 'Hard rules are also enforced server-side via a before-create/before-update hook — direct API writes that violate a blocking rule receive a 422 regardless of which client sent them. Requires an Anthropic API key (env or Settings → AI Features); without a key, validation is skipped entirely.'
    },
    { type: 'h3', id: 'aggregate-cap-rules', text: 'Aggregate cap rules (sum_cap)' },
    {
      type: 'p',
      text: 'A `sum_cap` rule caps the running SUM of a numeric field across rows sharing a group value against a limit read from a related parent record — e.g. "the sum of allocated_amount across all workflows for a unit must not exceed that unit\'s total_budget". It lives in the SAME `validation_rules` array as the plain-text AI rules above (a typed object instead of a string), evaluated by its own hook rather than by Claude — no API key needed.'
    },
    {
      type: 'p',
      text: 'Add one from Data Model → table → Settings tab → "AI Features" card → Rules → Sum Cap (next to AI Prompt). Configure: Sum field (the numeric column being summed), Group by (an M2O field on this collection — rows are grouped by its value), Cap relation (usually the same M2O field, resolved to the parent collection) and Cap field (the numeric field on that parent holding the limit), a Block/Warn severity, and a Message shown to the editor when the cap is exceeded.'
    },
    {
      type: 'pre',
      code: `{
  "type": "sum_cap",
  "severity": "block",
  "sum_field": "allocated_amount",
  "group_by": "unit_id",
  "cap": { "relation": "unit_id", "field": "total_budget" },
  "message": "Allocations would exceed the unit's budget"
}`
    },
    {
      type: 'p',
      text: "On create/update, the hook sums `sum_field` across every other row with the same `group_by` value, adds the incoming write's own value, and compares against `cap.field` on the parent found by following `cap.relation` (an M2O field) to its related collection. `block` throws a `422` and lets the write through only if the total stays under the cap; `warn` sends the acting user an in-app notification and lets the write through regardless."
    },
    {
      type: 'pre',
      code: `PATCH /api/units/abc123
{ "allocated_amount": 5000 }

→ 422 {
  "statusCode": 422,
  "error": "Unprocessable Entity",
  "message": "Aggregate cap exceeded: Allocations would exceed the unit's budget (18000 exceeds cap of 15000)",
  "code": "VALIDATION_CAP_EXCEEDED",
  "violations": [
    { "rule": "sum_cap", "field": "allocated_amount", "explanation": "Allocations would exceed the unit's budget (18000 exceeds cap of 15000)" }
  ]
}`
    },
    {
      type: 'note',
      text: 'This is the SAME error envelope shape a hard AI validation rule produces on a blocked write (`code: "AI_VALIDATION_FAILED"` there instead) — both are before-hook errors carrying a `statusCode` that the hook registry rethrows instead of swallowing, and server.ts\'s global error handler attaches `code`/`violations` onto the response whenever both are present on the thrown error. The one difference: an AI violation has no `field` key (the rule is free text), while a sum_cap violation always does.'
    },
    {
      type: 'p',
      text: 'An increase addendum counts once it is submitted: while it is in approval (a draft does not count), the limit is the parent figure plus what the addendum adds, so child rows can be entered for the new amount. A pending reduction never lowers the limit. In a child grid, `$parent.<field>` reads the figure on screen, `$target.<field>` the figure once open increases complete, and `$increase.<field>` what they add; `if(condition, a, b)`, `min()` and `max()` work in grid figures.'
    },
    {
      type: 'warn',
      text: "sum_cap has known limitations, by design: (1) the check is lock-free — two concurrent writes to the same group can each individually pass the check and jointly exceed the cap (TOCTOU). (2) The SUM is computed under the CALLER's own row-level-security/workspace scope, matching how the rest of the write path scopes reads — under a row-filtered role the cap is effectively enforced per-visible-rows, not across the whole group. (3) Like the AI-validation hook, this hook fails OPEN on any non-HTTP error (a transient DB error skips the check rather than blocking the write) — only errors that carry an explicit `statusCode` (i.e. the cap itself firing) block. (4) A NULL group value or a NULL/missing cap on the parent both skip the check silently rather than erroring. (5) The cap lookup assumes `group_by` IS the FK named by `cap.relation` — it reads the group value straight off the child row and looks it up as the parent's `id`. A rule where the two name different fields caps against the wrong (or nonexistent) parent and, per (4), skips silently rather than erroring."
    },
    {
      type: 'note',
      text: 'The admin PATCH endpoint (`PATCH /api/ai-settings/:collection`) preserves plain-text rule strings as-is but validates every typed rule object against the full sum_cap shape on save — a malformed or garbage object in the array is silently dropped rather than coerced (this used to render as the literal string `"[object Object]"` before the fix). The GET side is deliberately more lenient, so a rule that no longer validates still displays in the editor for the admin to fix or remove instead of vanishing.'
    }
  ]
}

export const aiDuplicateDetection: DocSection = {
  id: 'ai-duplicate-detection',
  label: 'AI Duplicate Detection',
  content: [
    { type: 'h1', id: 'ai-duplicate-detection', text: 'AI Duplicate Detection' },
    {
      type: 'p',
      text: 'Duplicate detection warns users before they create a record that looks like an existing one. The new record\'s text fields are embedded into a vector and compared against existing records by cosine similarity — semantically similar records ("Acme Corp." vs "ACME Corporation Inc.") are caught even when no keyword matches.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open Collections → ✏ Edit on the collection → Settings tab → "AI Features" card. Toggle "Duplicate detection" on and set the similarity threshold (0–1; higher = stricter, fewer matches). When enabled, the create-item page shows a pre-create panel listing potential duplicates with similarity scores before the save — the user can open a match or proceed with the create.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/ai/check-duplicates
Authorization: Bearer <token>

{
  "collection": "companies",
  "data": { "name": "ACME Corporation Inc.", "city": "Berlin" }
}

→ {
  "data": {
    "matches": [
      { "id": "uuid", "similarity": 0.93, "preview": { "name": "Acme Corp.", "city": "Berlin" } }
    ]
  }
}`
    },
    {
      type: 'note',
      text: 'Detection is advisory — it never blocks the create. The toggle and threshold live in `nivaro_ai_collection_settings` alongside the validation rules. Embeddings use the same provider chain as semantic search.'
    }
  ]
}

export const anomalyDetection: DocSection = {
  id: 'anomaly-detection',
  label: 'Anomaly Detection',
  content: [
    { type: 'h1', id: 'anomaly-detection', text: 'Anomaly Detection Alerts' },
    {
      type: 'p',
      text: 'Alert definitions support a statistical detection mode in addition to fixed thresholds. An anomaly alert learns what "normal" looks like for a numeric field — a rolling window of up to ~200 rows over the last 90 days — and fires when a new value deviates from the mean by more than the configured number of standard deviations.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open Alerts → create or edit a definition → set Detection type to "Anomaly" (instead of "Threshold"). The threshold/operator inputs are replaced by a Sensitivity setting — the standard-deviation multiplier (e.g. 2 = fire on values more than 2σ from the mean; lower = more sensitive). Subscriptions, cooldown, and the alert log work exactly as for threshold alerts.'
    },
    { type: 'h3', text: 'How it evaluates' },
    {
      type: 'ul',
      items: [
        "The baseline window samples up to ~200 recent rows from the last 90 days for the watched field (respecting the definition's filters).",
        'Mean and standard deviation are computed over the window; a new value with |z-score| greater than the sensitivity fires the alert.',
        'Notifications include the z-score and, when an Anthropic API key is configured, a short Claude-generated explanation of why the value is unusual.',
        '`detection_type` (`threshold` | `anomaly`) and `sensitivity` are columns on `nivaro_alert_definitions`.'
      ]
    },
    {
      type: 'note',
      text: 'Anomaly alerts need enough history to compute a meaningful baseline — with very few rows the standard deviation is unstable and the alert stays quiet rather than firing on noise.'
    }
  ]
}

export const smtpConfig: DocSection = {
  id: 'smtp-config',
  label: 'Email / SMTP',
  content: [
    { type: 'h1', id: 'smtp-config', text: 'Email / SMTP Configuration' },
    {
      type: 'p',
      text: 'SMTP settings are configured in Settings → Email. DB values take precedence over env vars — any field left blank falls back to the corresponding env var, so you can bootstrap with env vars and migrate to DB config without downtime.'
    },
    { type: 'h3', text: 'Provider presets' },
    {
      type: 'p',
      text: 'Click a provider chip to auto-fill host, port, and TLS setting. Credentials (username/password) are always entered manually.'
    },
    {
      type: 'table',
      head: ['Provider', 'Host', 'Port', 'TLS'],
      rows: [
        ['Gmail', 'smtp.gmail.com', '587', 'STARTTLS'],
        ['Outlook / Office 365', 'smtp.office365.com', '587', 'STARTTLS'],
        ['SendGrid', 'smtp.sendgrid.net', '587', 'STARTTLS'],
        ['Mailgun', 'smtp.mailgun.org', '587', 'STARTTLS'],
        ['Amazon SES', 'email-smtp.us-east-1.amazonaws.com', '587', 'STARTTLS'],
        ['Postmark', 'smtp.postmarkapp.com', '587', 'STARTTLS'],
        ['Resend', 'smtp.resend.com', '465', 'TLS'],
        ['Brevo', 'smtp-relay.brevo.com', '587', 'STARTTLS'],
        ['Mailchimp / Mandrill', 'smtp.mandrillapp.com', '587', 'STARTTLS'],
        ['Yahoo Mail', 'smtp.mail.yahoo.com', '587', 'STARTTLS']
      ]
    },
    { type: 'h3', text: 'Fields' },
    {
      type: 'table',
      head: ['Field', 'Env var fallback', 'Notes'],
      rows: [
        ['SMTP host', 'SMTP_HOST', 'Auto-filled by provider presets'],
        ['SMTP port', 'SMTP_PORT', 'Auto-filled by provider presets'],
        ['Secure (TLS)', 'SMTP_SECURE', 'Auto-filled; enable for port 465, off for STARTTLS'],
        ['SMTP username', 'SMTP_USER', 'Omit for unauthenticated relay'],
        ['SMTP password', 'SMTP_PASSWORD', 'Masked on GET; preserved if placeholder re-submitted'],
        ['Mail from', 'MAIL_FROM', 'Sender address, e.g. `Nivaro <no-reply@example.com>`']
      ]
    },
    { type: 'h3', text: 'Test mode (dev / staging)' },
    {
      type: 'p',
      text: 'When Test mode is enabled (Settings → Email → Test mode), every outgoing email is redirected to a single test recipient instead of its real recipients — the subject is prefixed with `[TEST — was: <original addresses>]` so you can see who would have received it. An optional allowlist (comma-separated exact emails and/or `@domains`) lets specific addresses receive mail normally. If test mode is on but no test recipient is configured, non-allowlisted mail is dropped with a server log rather than sent.'
    },
    {
      type: 'note',
      text: 'The `MAIL_TEST_MODE` and `MAIL_TEST_RECIPIENT` env vars override the settings values and force test mode on. Set them in dev/staging `.env` files so the protection survives database restores from production.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `GET   /api/settings          # smtp_pass → ••••••
PATCH /api/settings          # smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from, smtp_secure,
                             # mail_test_mode, mail_test_recipient, mail_test_allowlist

POST  /api/settings/mail/test  { "to": "you@example.com" }
      # → { "ok": true } | { "error": "<SMTP error>" }`
    },
    { type: 'h3', text: 'Using from extensions' },
    {
      type: 'pre',
      code: `import { sendMail, sendRawMail } from '../../src/services/mail.js';

await sendMail({ to: 'user@example.com', subject: 'Shipped', template: 'order-shipped', data: { orderNumber: '123' } });
await sendRawMail({ to: 'user@example.com', subject: 'Notice', html: '<p>Hello</p>' });`
    },
    {
      type: 'note',
      text: 'Both functions no-op with a console.warn when no SMTP host is set — safe in local dev.'
    }
  ]
}

export const smsConfig: DocSection = {
  id: 'sms-config',
  label: 'SMS',
  content: [
    { type: 'h1', id: 'sms-config', text: 'SMS Configuration' },
    {
      type: 'p',
      text: 'SMS delivery is configured in Settings → SMS. Select a provider, enter credentials, and optionally send a test message. All providers are implemented without external SDKs — Twilio, Vonage, Sinch, and MessageBird use plain fetch; Amazon SNS uses native crypto.subtle for SigV4 signing.'
    },
    { type: 'h3', text: 'Supported providers' },
    {
      type: 'table',
      head: ['Provider', 'Account ID field', 'Token field', 'Extra'],
      rows: [
        ['Twilio', 'Account SID', 'Auth token', '—'],
        ['Amazon SNS', 'Access key ID', 'Secret access key', 'Region (default us-east-1)'],
        ['Vonage (Nexmo)', 'API key', 'API secret', '—'],
        ['Sinch', 'Service plan ID', 'API token', '—'],
        ['MessageBird', 'API key', 'API key (repeated)', '—']
      ]
    },
    { type: 'h3', text: 'Fields stored in nivaro_settings' },
    {
      type: 'table',
      head: ['Column', 'Description'],
      rows: [
        ['sms_provider', 'twilio | aws-sns | vonage | sinch | messagebird'],
        ['sms_account_sid', 'Account ID / API key for the provider'],
        ['sms_auth_token', 'Secret — masked on GET, preserved if placeholder re-submitted'],
        ['sms_from', 'Sender number (E.164) or alphanumeric ID'],
        ['sms_region', 'AWS region for SNS (default us-east-1)']
      ]
    },
    { type: 'h3', text: 'Test mode (dev / staging)' },
    {
      type: 'p',
      text: 'When Test mode is enabled (Settings → SMS → Test mode), every outgoing SMS is redirected to a single test number — the message body is prefixed with `[TEST — was: <original number>]`. An optional allowlist (comma-separated phone numbers; formatting and country-code differences are ignored when matching) lets specific numbers receive texts normally. If test mode is on but no test number is configured, non-allowlisted SMS is dropped with a server log rather than sent.'
    },
    {
      type: 'note',
      text: 'The `SMS_TEST_MODE` and `SMS_TEST_RECIPIENT` env vars override the settings values and force test mode on — set them in dev/staging `.env` files so the protection survives database restores from production. Email has the same feature: see Email / SMTP → Test mode.'
    },
    {
      type: 'h3',
      text: 'Browser push and Teams test mode'
    },
    {
      type: 'p',
      text: "Settings → Microsoft carries the same protection for the other two channels. Browser push: a push to anyone whose email is not on the allowlist (emails or @domains) goes to the test person's browsers instead, titled `[TEST — was: <email>]`; with no test person it is dropped, and a redirected chat push loses its reply token. Teams: every card goes to the test channel's incoming webhook instead, titled `[TEST — was: <channel host>]`; with no test webhook it is dropped. `PUSH_TEST_MODE` / `PUSH_TEST_RECIPIENT` and `TEAMS_TEST_MODE` / `TEAMS_TEST_WEBHOOK_URL` force the mode on from the environment, like the mail and SMS variables."
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `GET   /api/settings           # sms_auth_token → ••••••
PATCH /api/settings           # sms_provider, sms_account_sid, sms_auth_token, sms_from, sms_region,
                              # sms_test_mode, sms_test_recipient, sms_test_allowlist

POST  /api/settings/sms/test  { "to": "+12125550100" }
      # → { "ok": true } | { "error": "<provider error>" }`
    },
    { type: 'h3', text: 'Using from extensions' },
    {
      type: 'pre',
      code: `import { sendSms } from '../../src/services/sms.js';

// Reads provider + credentials from nivaro_settings at call time
await sendSms('+12125550100', 'Your verification code is 482910');`
    },
    {
      type: 'note',
      text: '`sendSms` no-ops with a console.warn when no provider is configured. Use it from notification channel extensions or hooks to add SMS delivery alongside in-app and email.'
    }
  ]
}

export const digestEmails: DocSection = {
  id: 'digest-emails',
  label: 'Digest Emails',
  content: [
    { type: 'h1', id: 'digest-emails', text: 'Digest Emails' },
    {
      type: 'p',
      text: 'Notification subscriptions can be delivered as a daily or weekly digest instead of one email per event. Digests bundle everything that matched a subscription since the last digest into a single summary mail, cutting inbox noise for high-volume collections.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open Notification Subscriptions → each subscription row has a Delivery column with three options: Instant (default — one mail per event), Daily, or Weekly. The setting is per subscription, so you can keep critical subscriptions instant while batching noisy ones.'
    },
    { type: 'h3', text: 'Schedule' },
    {
      type: 'table',
      head: ['Frequency', 'When it sends'],
      rows: [
        ['Daily', 'Every day at 08:00 (server time).'],
        ['Weekly', 'Every Monday at 08:00 (server time).']
      ]
    },
    {
      type: 'ul',
      items: [
        "Each digest covers events since the user's `last_digest_at` watermark; sending a digest advances the watermark.",
        'In-app notifications are unaffected — digests only change email delivery.',
        'Subscriptions store the choice in `nivaro_notification_subscriptions.digest_frequency` (`instant` | `daily` | `weekly`).'
      ]
    },
    {
      type: 'note',
      text: 'The daily and weekly crons share the same per-user watermark — a user with both daily and weekly subscriptions never receives the same event twice across digests.'
    }
  ]
}

export const rowLevelSecurity: DocSection = {
  id: 'row-level-security',
  label: 'Row-Level Security',
  content: [
    { type: 'h1', id: 'row-level-security', text: 'Row-Level Security (RLS)' },
    {
      type: 'p',
      text: 'Row-level security restricts which rows of a collection a role can see and touch. Each policy can carry a `row_filter` — a set of conditions evaluated against every row — so a role might only read orders where `owner = $CURRENT_USER` or update records in its own region. RLS is opt-in per policy: policies without a row filter behave exactly as before.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open Roles → select a role → expand a policy → "Row-level security" section. Build conditions with field/operator/value rows; use the special tokens below as values to scope rows to the requesting user. The filter applies to read, update, and delete for that policy\'s collection + action.'
    },
    { type: 'h3', text: 'Tokens' },
    {
      type: 'table',
      head: ['Token', 'Resolves to'],
      rows: [
        ['$CURRENT_USER', 'The id of the user making the request.'],
        ['$CURRENT_ROLE', "The id of the requesting user's role."]
      ]
    },
    { type: 'h3', text: 'Filter format' },
    {
      type: 'pre',
      code: `// nivaro_policies.row_filter (JSON):
{
  "conditions": [
    { "field": "owner",  "operator": "_eq", "value": "$CURRENT_USER" },
    { "field": "status", "operator": "_neq", "value": "archived" }
  ]
}
// All conditions must pass (AND). Operators: _eq | _neq | _null | _nnull | _in | _contains`
    },
    {
      type: 'ul',
      items: [
        'Read: filtered rows are invisible — lists exclude them and direct reads return 404.',
        'Update / delete: mutations against rows outside the filter are rejected with 403.',
        'Admins bypass RLS entirely, like the rest of the permission system.'
      ]
    },
    {
      type: 'warn',
      text: 'RLS applies wherever the items service is used — REST, GraphQL, SDK, bulk actions, and Zapier actions all enforce the same row filters. Raw custom SQL queries are not filtered.'
    }
  ]
}

export const roleUiPermissions: DocSection = {
  id: 'role-ui-permissions',
  label: 'Role UI Access',
  content: [
    {
      type: 'p',
      text: 'Admins can restrict which admin UI sections are visible per role. Go to Roles → select a role → "UI Access" tab. Uncheck any nav item to hide it from that role and block direct URL access.'
    },
    {
      type: 'note',
      text: 'Admin roles always have full UI access — restrictions never apply to admins. The API is not affected; use policies to restrict API access. UI permissions only control what is visible in the admin interface.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'PATCH',
          '/api/roles/:id/ui-permissions',
          'Update UI permissions. Body: { disabled: string[] } — array of route paths to block, e.g. ["/erp-submissions", "/workspaces"].'
        ]
      ]
    }
  ]
}

export const zeroDowntimeMigrations: DocSection = {
  id: 'zero-downtime-migrations',
  label: 'Zero-Downtime Migrations',
  content: [
    { type: 'h1', id: 'zero-downtime-migrations', text: 'Zero-Downtime Migrations' },
    {
      type: 'p',
      text: 'For multi-replica deployments, Nivaro can run startup migrations safely while other instances keep serving traffic. Safe mode takes a database advisory lock before migrating, so only one instance runs migrations while the rest wait, and SIGTERM triggers a graceful drain instead of killing in-flight requests.'
    },
    { type: 'h3', text: 'Environment' },
    {
      type: 'pre',
      code: `# .env
MIGRATION_SAFE_MODE=true          # take an advisory lock before running migrations
MIGRATION_LOCK_TIMEOUT_MS=60000   # how long a starting instance waits for the lock`
    },
    { type: 'h3', text: 'Behaviour' },
    {
      type: 'ul',
      items: [
        'The advisory lock is per-dialect: `sp_getapplock` on MSSQL, `pg_advisory_lock` on PostgreSQL, `GET_LOCK` on MySQL.',
        'The instance that wins the lock runs pending migrations; others wait up to `MIGRATION_LOCK_TIMEOUT_MS` and then continue startup against the already-migrated schema.',
        'On SIGTERM the server stops accepting new connections, lets in-flight requests finish, then exits — rolling deploys never cut requests mid-flight.'
      ]
    },
    {
      type: 'note',
      text: 'With MIGRATION_SAFE_MODE unset, startup behaves as before (migrate then listen) — appropriate for single-instance deployments.'
    },
    { type: 'h3', text: 'Waiting for the database and Redis' },
    {
      type: 'p',
      text: 'After a host reboot the database and Redis may come back after the API. Before migrating, startup probes both (`select 1` and a Redis PING) with backoff — 1 s, 2 s, 4 s … up to 15 s between tries — and logs what it is waiting for. If either is still unreachable when the budget runs out, the process exits non-zero so the orchestrator restarts it. Pair it with a restart policy that never gives up (`restart: unless-stopped` in Compose, `restart_policy: condition: any` with no `max_attempts` in Swarm).'
    },
    {
      type: 'pre',
      code: `BOOT_DEPS_WAIT_MS=120000   # how long startup waits for the database and Redis (0 = no wait)`
    }
  ]
}

export const ecommercePrimitives: DocSection = {
  id: 'ecommerce-primitives',
  label: 'E-Commerce Primitives',
  content: [
    { type: 'h1', id: 'ecommerce-primitives', text: 'Headless E-Commerce Primitives' },
    {
      type: 'p',
      text: 'The `ecommerce` collection preset scaffolds the core of a headless shop in one click: products, orders, and inventory movements with the relations and automation wired up. Combine it with submission forms (checkout intake), the Widget SDK (embeddable product lists), and flows (order processing) for a complete storefront backend.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open the collection presets page (Collections → "Install preset", backed by /collection-presets) and install the E-Commerce preset. Like every preset, installation is idempotent by collection name — existing collections are skipped.'
    },
    { type: 'h3', text: 'What gets created' },
    {
      type: 'table',
      head: ['Piece', 'Details'],
      rows: [
        ['products', 'SKU, name, description, price, stock_on_hand, images, is_active.'],
        [
          'orders',
          'Order number, customer details, status, totals, line items for ordered products.'
        ],
        [
          'inventory_movements',
          'Append-only stock ledger: product FK, quantity delta, reason (sale / restock / adjustment).'
        ],
        [
          'Relation',
          'inventory_movements → products (M2O), so each movement is tied to its product.'
        ],
        [
          'Low-stock alert',
          'A pre-configured alert definition that fires when product stock falls below the threshold.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Everything the preset creates is plain Nivaro schema — extend the collections with your own fields, bind workflows to orders, or expose products through token-gated widget feeds.'
    }
  ]
}

export const widgetSdk: DocSection = {
  id: 'widget-sdk',
  label: 'Embeddable Widget SDK',
  content: [
    { type: 'h1', id: 'widget-sdk', text: 'Embeddable Widget SDK' },
    {
      type: 'p',
      text: 'Widget feeds expose a curated slice of a collection to the public web — a list of records or a submission form — embeddable on any external site with a one-line script tag. No iframe is used: the widget renders directly into the host page DOM with XSS-safe text rendering, and access is gated by a per-feed token.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Open /widgets to manage feeds. Each feed (stored in `nivaro_widget_feeds`) defines the collection, the visible fields, optional filters and limit, and a widget type (list or form). Creating a feed generates its token and a copy-paste embed snippet.'
    },
    { type: 'h3', text: 'Embedding' },
    {
      type: 'pre',
      code: `<!-- List widget -->
<script src="https://nivaro.example.com/api/widget.js"
        data-nivaro-widget="list"
        data-token="wft_..."></script>

<!-- Form widget (public submission) -->
<script src="https://nivaro.example.com/api/widget.js"
        data-nivaro-widget="form"
        data-token="wft_..."></script>`
    },
    {
      type: 'ul',
      items: [
        'The script reads its own data- attributes, fetches the feed data with the token, and renders into a container inserted at the script position.',
        'Only the fields configured on the feed are ever serialized — the token cannot be used to read anything else.',
        'All values are rendered via textContent (never innerHTML), so feed data cannot inject script into the host page.',
        'Revoking or deactivating a feed kills all embeds using its token immediately.'
      ]
    },
    {
      type: 'note',
      text: '`/api/widget.js` is also aliased at the server root, so embeds keep working when the API is mounted behind a path prefix.'
    },
    {
      type: 'p',
      text: 'Live updates: add data-live="true" to a list embed and it updates without a reload. The page opens a server-sent events stream (/api/widget/public/feed/<token>/stream) that carries only a bare “changed” signal — no ids, fields or values — whenever a record the feed reads is written (coalesced to one every 2 seconds); the widget then re-reads the feed and swaps the list only if it changed. Nothing runs while the tab is hidden; a returning visitor catches up at once. If the stream is refused (an old proxy, too many live feeds from one address), the widget falls back to re-reading every 60 seconds. data-refresh="<seconds>" (30–3600) re-reads on a timer instead of push. The stream closes when the feed is turned off or its creator can no longer sign in.'
    },
    {
      type: 'p',
      text: 'Previews: each feed on the Widgets page shows its list widget (and the form widget for a picked submission form) live, in light or dark, exactly as a site would — the real script in a sandboxed frame. Trying the form there is a dry run; nothing is submitted. Internal widgets get a Preview too: type values for the widget’s inputs, optionally pick a sample record, and it renders through the same widget slot records and dashboards use. Buttons and in-place edits show but do nothing in the preview.'
    }
  ]
}

export const zapierMake: DocSection = {
  id: 'zapier-make',
  label: 'Zapier / Make Integration',
  content: [
    { type: 'h1', id: 'zapier-make', text: 'Zapier / Make Integration' },
    {
      type: 'p',
      text: 'A dedicated `/api/zapier` surface makes Nivaro pluggable into Zapier, Make (Integromat), and similar no-code automation platforms: REST-hook triggers for item events, action endpoints for creating and updating records, and discovery endpoints the platforms use to build dynamic dropdowns.'
    },
    { type: 'h3', text: 'Authentication' },
    {
      type: 'p',
      text: "Connections authenticate with a named API key (`nvk_` prefix, created at /api-keys) sent as a Bearer token. `GET /api/zapier/me` is the connection test — it returns the key's identity."
    },
    { type: 'h3', text: 'Endpoints' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Purpose'],
      rows: [
        ['GET', '/api/zapier/me', 'Connection test — identifies the API key / user.'],
        ['GET', '/api/zapier/collections', 'List collections for dynamic dropdowns.'],
        [
          'GET',
          '/api/zapier/triggers/:collection',
          'Polling trigger — recent items for the collection.'
        ],
        [
          'POST',
          '/api/zapier/hooks',
          'Subscribe a REST hook. Body: { collection, event, target_url }.'
        ],
        ['DELETE', '/api/zapier/hooks/:id', 'Unsubscribe a REST hook.'],
        ['POST', '/api/zapier/actions/create', 'Create an item. Body: { collection, data }.'],
        ['POST', '/api/zapier/actions/update', 'Update an item. Body: { collection, id, data }.'],
        [
          'GET',
          '/api/zapier/manifest',
          'Machine-readable description of triggers/actions for app builders.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'REST hooks are stored as rows in `nivaro_webhooks` — they appear on the Webhooks page and reuse the delivery log, retries, and dead-letter queue.',
        'Action endpoints route through the items service, so RBAC, row-level security, hooks, computed fields, and activity logging all apply to records created from Zaps.'
      ]
    },
    {
      type: 'note',
      text: 'Make and other platforms that speak generic REST hooks work with the same endpoints — nothing is Zapier-specific beyond the manifest shape.'
    }
  ]
}

export const publicApiDocs: DocSection = {
  id: 'public-api-docs',
  label: 'Public API Docs Site',
  content: [
    { type: 'h1', id: 'public-api-docs', text: 'Public API Reference Site' },
    {
      type: 'p',
      text: 'The marketing/docs site ships a standalone API reference at `www/api-reference.html` — a static three-pane explorer rendered from `www/openapi.json`. It is linked from the docs navigation as "API Reference ↗" and needs no server beyond static hosting.'
    },
    { type: 'h3', text: 'Regenerating the spec' },
    {
      type: 'pre',
      code: `# Default: build www/openapi.json directly from the database schema
# registry (uses the repo's .env config — no running server, no token):
pnpm docs:api

# Remote mode: fetch from a running instance instead:
pnpm docs:api -- --url https://nivaro.example.com --token <admin-token>`
    },
    {
      type: 'ul',
      items: [
        'Default mode runs `api/src/scripts/generate-openapi.ts` with tsx and builds the spec straight from `nivaro_collections` / `nivaro_fields` — it always reflects the actual schema registry.',
        'Remote mode (`--url`) fetches the live `GET /api/dev-tools/openapi.json` (admin only); the token defaults to `$NIVARO_TOKEN`.',
        'The spec includes per-collection items endpoints, so regenerate after meaningful schema changes to keep the public reference current.',
        'For private/internal use, the same spec is always available live from GET /api/dev-tools/openapi.json (see OpenAPI / Postman / Bruno).'
      ]
    }
  ]
}

export const sdkCoverage: DocSection = {
  id: 'sdk-coverage',
  label: 'Full API Coverage',
  content: [
    { type: 'h1', id: 'sdk-coverage', text: 'SDK Coverage: 300+ Typed Commands' },
    {
      type: 'p',
      text: 'The @nivaro/sdk command surface now covers every feature area — roughly 175 typed `Command<T>` factories spanning items, files, workflows, pipelines, flows, comments, webhooks, rules, custom queries, trees and hierarchies, submission forms, field watches, notification subscriptions, imports, SLA, alerts, AI endpoints (generate, summarize, validate, check-duplicates), translations, drafts, scheduled changes, record templates, saved views, API keys, widget feeds, sync jobs, ERP submissions, PDF templates, pages, queues (worklists, items, claims, saved views, trends, workload), roles & policies (RBAC/RLS), user management + out-of-office delegation, file management (list/meta/presign/transform URLs), dashboard widgets, extension item/bulk actions, throughput reporting, and more. If a REST route exists, there is a typed command for it.'
    },
    { type: 'h3', text: 'Discovering commands' },
    {
      type: 'ul',
      items: [
        'Everything is exported from the package root — editor autocomplete on `import { … } from "@nivaro/sdk"` is the fastest index.',
        "The Playground at /playground runs snippets against the live instance with your session's permissions, with collection and field comboboxes to scaffold calls.",
        'All commands flow through `nivaro.request(command)`, so auth, workspace headers, and error handling are uniform.'
      ]
    },
    {
      type: 'pre',
      code: `import { createNivaro, readItems, aiValidate, listWidgetFeeds } from '@nivaro/sdk';

const nivaro = createNivaro('https://nivaro.example.com').withToken('nvk_...');

const articles = await nivaro.request(readItems('articles', { limit: 5 }));
const check = await nivaro.request(aiValidate('articles', { title: 'Draft post' }));
const feeds = await nivaro.request(listWidgetFeeds());`
    }
  ]
}

export const collectionLayouts: DocSection = {
  id: 'collection-layouts',
  label: 'Collection Layouts',
  content: [
    { type: 'h1', id: 'collection-layouts', text: 'Collection Layouts' },
    {
      type: 'p',
      text: 'Each registered collection can have multiple named layouts. A layout defines how fields are grouped and ordered in the item editor. One grouped layout is the default; others are picked by record rules or roles, opened by their link name (`?layout=<slug>`), or serve other views (summary, detail, PDF, addendum, grid columns).'
    },
    { type: 'h3', text: 'Managing layouts' },
    {
      type: 'p',
      text: 'Open Collections → ✏ Edit on the collection → Layout tab. It opens on "Which form does each record get?" — every layout of the collection in the order the server checks them, with the conditions in plain words — and opens a layout in the layout editor from there. Admins can also edit a record\'s form from the record page with Edit form. See Layout Editor for the overview, the editor, saving and history.'
    },
    {
      type: 'table',
      head: ['Action', 'How'],
      rows: [
        [
          'Create layout',
          'Overview → New form (pick the kind up front); Create first form when there is none'
        ],
        ['Make default', 'Overview → row menu → Make default'],
        ['Duplicate layout', 'Overview → row menu → Duplicate (or Duplicate as summary)'],
        ['Delete layout', 'Overview → row menu → Delete (lists references first; history is kept)'],
        ['Rename layout', 'Overview → row menu → Rename']
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `GET  /api/collection-layouts?collection=articles[&layout_type=grouped]
GET  /api/collection-layouts/active?collection=articles[&item=42|&slug=x][&optional=1]
GET  /api/collection-layouts/overview?collection=articles     (admin)
GET  /api/collection-layouts/explain?collection=articles&item=42[&role_id=]   (admin)
POST /api/collection-layouts                    { collection, name, layout_type?, slug?, seed_fields? }
PATCH /api/collection-layouts/:id               { any layout setting }
POST /api/collection-layouts/:id/activate
POST /api/collection-layouts/:id/clone          { name, slug?, layout_type? }
GET  /api/collection-layouts/:id/bundle         (admin) → { layout, groups, placements, rev }
POST /api/collection-layouts/:id/ops            (admin) { ops, base_rev, note? }
GET  /api/collection-layouts/:id/assignments
PUT  /api/collection-layouts/:id/assignments    { assignments: [{field, group_key, sort}] }
DELETE /api/collection-layouts/:id`
    },
    {
      type: 'p',
      text: 'A collection without a form answers `/active` with 404 and code `NO_LAYOUT` (every field is shown instead). Send `optional=1` to get 200 with `data: null` for that case; the record page and the form components ask this way, so a missing form is not an error in the request log.'
    },
    { type: 'h3', text: 'SDK' },
    {
      type: 'pre',
      code: `import { readCollectionLayouts, readActiveLayout, readLayoutAssignments, activateLayout, cloneLayout } from '@nivaro/sdk'

// List all layouts
const layouts = await cms.request(readCollectionLayouts('articles'))

// Read active layout with groups + assignments (col_span rides each placement)
const active = await cms.request(readActiveLayout('articles'))

// Editor reads and atomic ops saves: see SDK — Layout Editor (readLayoutBundle, submitLayoutOps)

// Use a specific layout in @nivaro/react
useNivaroForm('articles', { mode: 'create', layoutId: 42 })`
    }
  ]
}

export const layoutStepsMode: DocSection = {
  id: 'layout-steps-mode',
  label: 'Layout Steps / Wizard',
  content: [
    { type: 'h1', id: 'layout-steps-mode', text: 'Steps / Wizard Mode for Layouts' },
    {
      type: 'p',
      text: 'A layout whose tabs are configured as steps renders as a linear stepper strip instead of a tab bar — the item editor walks the user through groups one at a time with Back / Next controls. Set `tab_mode` to `steps` (vs the default `tabs`) in Data Model → Layout → Settings.'
    },
    { type: 'h3', text: 'Config options' },
    {
      type: 'table',
      head: ['Option', 'Effect'],
      rows: [
        [
          'tab_mode: steps',
          'Tab-type groups render as an ordered stepper strip with Back / Next navigation.'
        ],
        [
          'validate_before_next',
          'Blocks advancing to the next step until all required fields on the current step are filled.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Steps mode reuses the tab groups of the layout — there is no separate step entity. With `validate_before_next` off, users can move freely between steps; validation still runs on save.'
    },
    { type: 'h3', text: 'Tab mode: the first tab' },
    {
      type: 'p',
      text: "In tab mode the form opens on a first tab that holds everything that is not a loose tab. By default it is called General and lays every section's fields out in one grid, with the panels (Notes, Tasks, Approvals, Referenced by…) under every tab. Settings in Form settings → How it's laid out change that: **First tab name** renames it (for example Details), and **Keep sections on the first tab** makes it show the section cards exactly as a form without tabs does — half widths, folded sections, intros, show-when rules and every panel in its place — while the other tabs show only their own fields and no panels. A third, **First tab goes after**, puts the first tab after one of the loose tabs instead of at the start of the strip (for example Overview | Vendor | Details | Lines); the form then opens on the tab that leads the strip. All three are kept in the layout's `conditions` as `first_tab: { label?: string, sections?: true, after?: '<tab group key>' }`; a layout without it looks as before, and an `after` naming no tab leaves the first tab leading. A record whose form sets either one always opens on the first tab, whichever tab was open last time; only a `?step=<tab key>` link opens another. Forms without it reopen on the tab you used last."
    }
  ]
}

export const layoutQuickPicker: DocSection = {
  id: 'layout-quick-picker',
  label: 'Quick Picker',
  content: [
    { type: 'h1', id: 'layout-quick-picker', text: 'Quick Picker — guided related-field entry' },
    {
      type: 'p',
      text: "A layout can name an ordered list of relation fields (M2O or M2M) that form its dependency chain — Funding Year → Zone → Region → Project Type → Project → Sub Type. The quick picker walks that chain one step at a time in a compact popover: each slide shows only the options still valid given the earlier picks (the same cascade filters the form's pickers use), a sole remaining option is picked automatically, short lists render as chips and long ones as a searchable list. Back / Next move between slides and the track above shows every step with its chosen value; click any step to revisit it."
    },
    { type: 'h3', text: 'Where it appears' },
    {
      type: 'table',
      head: ['Surface', 'Behaviour'],
      rows: [
        [
          'Collection browser "+ New item"',
          'When the target layout configures steps, the popover opens beside the button first. "Create <record>" opens the new-record form with the picks prefilled (?prefill= carries scalars and M2M links).'
        ],
        [
          'Record form header — "Quick pick"',
          'Opens the same popover bound to the live draft: every pick is a normal edit (cascade clears, field rules and validation all apply), Done just closes. Available on new and existing records.'
        ],
        [
          'Headless hosts (@nivaro/react)',
          "QuickPickerDialog (anchorEl → popover, otherwise a dialog) + encodePrefill / decodePrefill for the handoff; useQuickPickerSteps reads a layout's steps."
        ]
      ]
    },
    { type: 'h3', text: 'Configuring the steps' },
    {
      type: 'p',
      text: 'Data Model → collection → Layout tab → layout settings → "Quick picker steps". "Seed from cascades" proposes the chain from the layout\'s cascade_filters graph (fields that cascade from each other, parents first, leaves nothing depends on pruned away); add, reorder or remove steps by hand. Stored as nivaro_collection_layouts.quick_picker (JSON array of field keys, max 20). No steps = no button.'
    },
    {
      type: 'pre',
      code: `PATCH /api/collection-layouts/:id
{ "quick_picker": ["funding_years", "divisions", "regions", "project_type", "project", "project_sub_types"] }

// clear
{ "quick_picker": null }`
    },
    {
      type: 'note',
      text: 'Steps that are not relation fields on the collection are skipped at render time rather than shown as dead slides. Option filters (options.option_filter) and cascade filters on each field apply exactly as they do in the form, so the picker can never offer a value the form would reject.'
    }
  ]
}

export const layoutSummaryPanel: DocSection = {
  id: 'layout-summary-panel',
  label: 'Layout Summary Panel',
  content: [
    { type: 'h1', id: 'layout-summary-panel', text: 'Summary Panel' },
    {
      type: 'p',
      text: 'A layout can show a collapsible summary sidebar that lists every field and its live value as the record is edited. Toggle it on per layout with `summary_enabled` in layout settings; on the ItemEdit page the Summary button opens and closes it.'
    },
    { type: 'h3', text: 'Config options' },
    {
      type: 'table',
      head: ['Option', 'Effect'],
      rows: [
        [
          'summary_enabled',
          'Enables the summary sidebar for the layout and shows the Summary button on ItemEdit.'
        ],
        ['summary_hide_empty', 'Leaves fields with no value out of the summary.']
      ]
    },
    {
      type: 'note',
      text: "Clicking a field row in the summary navigates the editor to that field's tab or step, making the panel a fast jump-to index for long forms."
    }
  ]
}

export const layoutPageSlots: DocSection = {
  id: 'layout-page-slots',
  label: 'Layout Page Slots',
  content: [
    { type: 'h1', id: 'layout-page-slots', text: 'Page Slots (Pipeline, Comments, Tasks)' },
    {
      type: 'p',
      text: 'In the Layout tab, the built-in Pipeline, Comments, and Tasks panels appear as draggable "page slots" that sit in the same ordered list as field groups. Drag a slot to reposition it among the groups so the panel renders exactly where you want in the item editor.'
    },
    { type: 'h3', text: 'Per-slot settings' },
    {
      type: 'ul',
      items: [
        'Visibility toggle — show or hide the panel for this layout.',
        'Custom label — rename a slot (e.g. "Comments" → "Notes").',
        'Default state — start the panel expanded or collapsed.',
        'Position — drag the slot anywhere in the layout order, interleaved with field groups.'
      ]
    },
    {
      type: 'note',
      text: 'Slot settings are scoped to the layout, so different layouts of the same collection can order, rename, and hide the Pipeline / Comments / Tasks panels independently.'
    }
  ]
}

export const layoutConditional: DocSection = {
  id: 'layout-conditional',
  label: 'Conditional Layouts by Role',
  content: [
    { type: 'h1', id: 'layout-conditional', text: 'Conditional Layouts by Role' },
    {
      type: 'p',
      text: 'A layout can be restricted to specific roles so different users see different forms for the same collection. Set the role conditions in the "Visibility" section of layout settings. The role list is an ALLOW-LIST enforced by the server on every path: a user whose role is not listed can never resolve the layout, pin it by slug (?layout=… from queues, links or the collection browser), list it in New-item menus or queue builders, or drill into it — record-condition matches included. Admins always pass.'
    },
    { type: 'h3', text: 'Config format' },
    {
      type: 'pre',
      code: `// conditions on a collection layout:
{
  "role_ids": ["<role-uuid>", "<role-uuid>"]
}
// The layout is only eligible for users in one of these roles.`
    },
    {
      type: 'note',
      text: 'When several layouts qualify for a user, the server picks the best match — a role-scoped layout wins over the unconditional active layout. A layout with no conditions remains the default fallback for everyone else; a role-restricted record-conditional layout (e.g. an admin-only PUB layout matched by workflow_type) resolves for admins and falls through to the next allowed layout for everyone else.'
    }
  ]
}

export const layoutAiFeatures: DocSection = {
  id: 'layout-ai-features',
  label: 'Per-Layout AI Features',
  content: [
    { type: 'h1', id: 'layout-ai-features', text: 'AI Features per Layout' },
    {
      type: 'p',
      text: 'Each layout has a toggle that turns the AI helpers on or off for records edited through it. When disabled, the item editor hides the Summarize button and the per-field AI generate buttons, and skips AI validation and duplicate-detection checks entirely for that layout.'
    },
    {
      type: 'note',
      text: 'This is a presentation/UX gate at the layout level — collection-level AI validation rules (which are also enforced server-side) still apply to writes that come through other layouts or the API. Use it to keep AI affordances out of forms where they are not wanted.'
    }
  ]
}
