import type { DocSection } from '../types.js'

export const userNotifications: DocSection = {
  id: 'notifications',
  label: 'Notifications',
  content: [
    { type: 'h1', id: 'notifications', text: 'In-App Notifications' },
    {
      type: 'p',
      text: 'Nivaro delivers real-time in-app notifications via Socket.io. The bell icon in the sidebar header shows an unread count badge and lists the last 10 notifications in a popover.'
    },
    { type: 'h3', text: 'Real-time delivery' },
    {
      type: 'p',
      text: "The admin UI connects to Socket.io on load and authenticates using the current user's static token. Incoming `notification:new` events immediately update the unread badge and show a toast. No page refresh needed."
    },
    { type: 'h3', text: 'Notification schema' },
    {
      type: 'table',
      head: ['Column', 'Description'],
      rows: [
        ['recipient', 'FK → nivaro_users.id — the target user.'],
        ['sender', 'FK → nivaro_users.id — who sent it (nullable).'],
        ['subject', 'Short title shown in the bell popover and toast.'],
        ['message', 'Full notification body (nullable).'],
        ['status', '"inbox" (unread) or "read".'],
        ['collection / item', 'Optional link to a specific record.'],
        ['timestamp', 'When the notification was created.']
      ]
    },
    { type: 'h3', text: 'REST endpoints' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/notifications',
          'List last 50 notifications for the current user. ?unread=true for inbox only.'
        ],
        ['GET', '/api/notifications/count', 'Returns { unread: N } — used to drive the badge.'],
        ['POST', '/api/notifications/:id/read', 'Mark a single notification as read.'],
        ['POST', '/api/notifications/read-all', 'Mark all inbox notifications as read.'],
        ['DELETE', '/api/notifications/:id', 'Delete a notification.']
      ]
    },
    { type: 'h3', text: 'Emitting from server code' },
    {
      type: 'pre',
      code: `import { emitNotification } from '../plugins/socketio.js';

// Inside a route or hook — app.io is the Socket.io server
emitNotification(app.io, targetUserId, {
  subject: 'Project approved',
  message: 'Your request was approved by Finance.',
  collection: 'projects',
  item: projectId,
});`
    },
    {
      type: 'note',
      text: "The Socket.io bell uses the user's static token for authentication. If a user has no static token, real-time delivery is unavailable but they can still poll the REST endpoints."
    },
    { type: 'h3', text: 'Why did I get this?' },
    {
      type: 'p',
      text: 'Every notification row carries a "Why me?" expander: which record watch, subscription, sender or notification rule produced it (with a link to manage the subscription), and what each channel did with it — landed in-app, pushed, emailed now, held for the daily summary, or held by quiet hours. Rows written before this shipped answer with the category\'s notification rules. System rows — an SLA escalation, an issue assigned to you, a breaking API change, the welcome message — go through the same delivery path as everything else, so their reason and click target are real, not synthesised.'
    },
    { type: 'h3', text: 'Every change in a bundled watch' },
    {
      type: 'p',
      text: 'A record watch folds one sitting\'s edits into a single notification ("3 changes by …"). Its "N changes" expander lists every line as was → now, including the child rows the person touched, so you never have to open the record to see what moved.'
    },
    { type: 'h3', text: 'Read receipts for what you sent' },
    {
      type: 'p',
      text: 'Notifications → Sent lists the messages you sent — one row per send, with each recipient and whether they have read it (and when). Critical sends show by default; untick "Critical only" for everything. A send becomes critical by leading its subject with "Critical:" — the Message-stakeholders form has a checkbox for it — which puts it in the Critical lane and past mutes and quiet hours.'
    },
    { type: 'h3', text: 'Letting a category through quiet hours' },
    {
      type: 'p',
      text: "Profile → Notification rules has a Quiet hours column: ticked, that category's push and instant email go out even inside your quiet window (the in-app row always lands either way). Critical alerts always get through regardless."
    }
  ]
}

export const userExternalApisGuide: DocSection = {
  id: 'external-apis-guide',
  label: 'External APIs',
  content: [
    { type: 'h1', id: 'external-apis-guide', text: 'External APIs' },
    {
      type: 'p',
      text: 'External APIs lets you configure connections to third-party services (Oracle EBS, SAP, Azure, etc.) with stored authentication credentials. Configured APIs can be tested from the admin UI and called programmatically from extensions.'
    },
    { type: 'h3', text: 'Admin UI — /connections' },
    {
      type: 'p',
      text: 'Navigate to External APIs in the sidebar. Each entry shows the base URL, auth type, and enabled state. Click an entry to open the editor with three tabs: config, predefined endpoints, and the live test panel.'
    },
    { type: 'h3', text: 'Auth types' },
    {
      type: 'table',
      head: ['Type', 'How it works'],
      rows: [
        ['none', 'No auth headers added.'],
        ['bearer', 'Adds Authorization: Bearer <token> to every request.'],
        ['api_key', 'Injects a key/value pair as a header or query param (configurable).'],
        ['basic', 'Adds Authorization: Basic base64(username:password).'],
        [
          'oauth2_cc',
          'Fetches a client credentials token from token_url on each call, then injects as Bearer.'
        ]
      ]
    },
    { type: 'h3', text: 'Predefined endpoint templates' },
    {
      type: 'p',
      text: 'Each API can store a library of named endpoint templates — method, path, default body, default query params, default headers, and an optional description. Templates appear as color-coded pills in the test panel. Clicking a pill pre-fills all fields; you can then override any value before running the test.'
    },
    {
      type: 'p',
      text: 'Manage endpoints in the Endpoints card on the API edit page. Each row is expandable inline — add, edit, and delete without leaving the page. The body field includes a Format button that pretty-prints JSON.'
    },
    { type: 'h3', text: 'Test panel' },
    {
      type: 'p',
      text: 'The test panel supports full request composition: method selector, path, body textarea (shown for POST/PUT/PATCH), collapsible query params and request headers editors, and a response section that shows status, body, and toggleable response headers. Use the Custom pill for ad-hoc requests or select a predefined endpoint pill to start from its defaults.'
    },
    { type: 'h3', text: 'Security' },
    {
      type: 'p',
      text: 'Secrets (token, password, client_secret, api_key value) are masked in GET responses with `••••••`. Re-submitting the masked value on PATCH preserves the existing secret. Only admins can read or write API configs.'
    },
    { type: 'h3', text: 'Automatic retry for failed pushes' },
    {
      type: 'p',
      text: 'Each API can carry its own auto-retry policy for failed ERP/external submissions: a maximum attempt count (1–10) and a starting backoff in minutes. The "Automatic retry for failed pushes" block on the API edit page has two inputs — both must be filled for the policy to be on; leaving either blank turns it off.'
    },
    {
      type: 'ul',
      items: [
        'A background sweep runs every 10 minutes and picks up failed submissions on APIs that declare a policy, retrying up to 25 per sweep.',
        'The backoff doubles after each failed attempt (5 min, 10, 20, 40, …) and caps at 24 hours; a submission that has used up its attempts is left alone.',
        'Manual retry from the ERP Submissions page is unaffected — it always works, policy or not.'
      ]
    },
    { type: 'h3', text: 'Spec import (OpenAPI / Swagger)' },
    {
      type: 'p',
      text: 'The "Import Spec" collapsible in the Endpoints tab lets you bulk-create endpoint templates from an OpenAPI 3.x or Swagger 2.0 JSON document. Paste or upload the spec JSON; all paths and HTTP methods are parsed and inserted as predefined endpoint templates. YAML is not supported — convert to JSON first.'
    },
    {
      type: 'note',
      text: 'External APIs intentionally skip SSRF protection — they are admin-only and designed to reach internal corporate services (Oracle EBS, SAP, etc.) that would otherwise be blocked. SSRF protection applies to webhooks, not external APIs.'
    }
  ]
}

export const externalApisApiDoc: DocSection = {
  id: 'external-apis-api',
  label: 'External APIs API',
  content: [
    { type: 'h1', id: 'external-apis-api', text: 'External APIs API' },
    {
      type: 'p',
      text: 'All external API routes require admin access (`role.admin_access = true`). Secrets are masked on GET — re-submit the masked value to leave a secret unchanged.'
    },
    { type: 'h3', text: 'API config CRUD' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/external-apis', 'List all configs. Secrets masked.'],
        [
          'POST',
          '/api/external-apis',
          'Create config. Body: name, base_url, auth_type, auth_config, headers, enabled.'
        ],
        ['GET', '/api/external-apis/:id', 'Single config. Secrets masked.'],
        ['PATCH', '/api/external-apis/:id', 'Update config. Masked secret values preserved.'],
        ['DELETE', '/api/external-apis/:id', 'Delete config and all its endpoint templates.']
      ]
    },
    { type: 'h3', text: 'Auth config shape per auth_type' },
    {
      type: 'table',
      head: ['auth_type', 'auth_config fields'],
      rows: [
        ['none', '{}'],
        ['bearer', '{ token }'],
        ['api_key', '{ key, value, in: "header"|"query", param_name }'],
        ['basic', '{ username, password }'],
        ['oauth2_cc', '{ client_id, client_secret, token_url, scope? }']
      ]
    },
    { type: 'h3', text: 'Test endpoint' },
    {
      type: 'pre',
      code: `POST /api/external-apis/:id/test

// Body (all optional):
{
  "method": "POST",
  "path": "/invoices",
  "body": { "po_number": "PO-123" },
  "query": { "format": "json" },
  "headers": { "X-Correlation-Id": "abc" }
}

// Response:
{
  "status": 200,
  "headers": { "content-type": "application/json", ... },
  "body": { ... }
}`
    },
    { type: 'h3', text: 'Call routes' },
    {
      type: 'p',
      text: 'Both call routes require authentication but not admin access. Auth credentials stay server-side.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'POST',
          '/api/external-apis/:id/call',
          'Call any arbitrary endpoint on the API. Body: method?, path?, body?, query?, headers?.'
        ],
        [
          'POST',
          '/api/external-apis/endpoints/:slugOrId/call',
          'Call a pre-defined endpoint template by numeric id or slug. Caller overrides merge on top of saved defaults.'
        ]
      ]
    },
    { type: 'h3', text: 'Predefined endpoint templates' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/external-apis/:id/endpoints', 'List all endpoint templates for an API.'],
        [
          'POST',
          '/api/external-apis/:id/endpoints',
          'Create an endpoint template. Body: name, slug?, method, path, description?, default_body?, default_query?, default_headers?, sort?.'
        ],
        ['PATCH', '/api/external-apis/endpoints/:eid', 'Update an endpoint template.'],
        ['DELETE', '/api/external-apis/endpoints/:eid', 'Delete an endpoint template.'],
        ['PATCH', '/api/external-apis/:id/endpoints/reorder', 'Bulk reorder. Body: [{ id, sort }].']
      ]
    },
    { type: 'h3', text: 'Spec import routes' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'POST',
          '/api/external-apis/:id/import-spec',
          'Parse an OpenAPI 3.x or Swagger 2.0 JSON spec and bulk-create endpoint templates. Body: { spec: string | object }.'
        ],
        ['GET', '/api/external-apis/:id/schemas', 'List imported schema records for an API.'],
        ['DELETE', '/api/external-apis/:id/schemas/:sid', 'Remove an imported schema record.']
      ]
    },
    {
      type: 'pre',
      code: `// Import a spec from a parsed JSON object
const spec = await fetch('https://petstore3.swagger.io/api/v3/openapi.json').then(r => r.json())

await fetch('/api/external-apis/42/import-spec', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer <token>' },
  body: JSON.stringify({ spec }),
})
// Response: { inserted: 23, skipped: 0, schema_id: 7 }

// List imported schemas
const schemas = await fetch('/api/external-apis/42/schemas').then(r => r.json())
// → [{ id, api_id, title, version, endpoint_count, created_at }]`
    },
    {
      type: 'note',
      text: 'Only JSON specs are accepted. YAML must be converted before posting. Both OpenAPI 3.x (detected by the "openapi" root key) and Swagger 2.0 (detected by the "swagger" root key) are supported. Swagger 2.0 basePath is ignored — set base_url on the ExternalApi record instead.'
    },
    { type: 'h3', text: 'Endpoint template shape' },
    {
      type: 'table',
      head: ['Field', 'Type', 'Description'],
      rows: [
        ['id', 'number', 'Auto-increment primary key.'],
        ['api_id', 'number', 'FK → nivaro_external_apis.id (CASCADE on delete).'],
        ['name', 'string', 'Human-readable name shown in the test panel.'],
        [
          'slug',
          'string | null',
          'Optional URL-safe identifier. Used with callExternalApiEndpoint() instead of the numeric id.'
        ],
        ['method', 'string', 'HTTP method: GET, POST, PUT, PATCH, DELETE, etc.'],
        ['path', 'string', 'Path appended to base_url, e.g. /invoices/:id.'],
        [
          'description',
          'string | null',
          'Optional human-readable description shown in the test panel.'
        ],
        ['default_body', 'object | null', 'Default request body (JSON). Caller can override.'],
        ['default_query', 'object | null', 'Default query params as key/value object.'],
        ['default_headers', 'object | null', 'Default request headers as key/value object.'],
        ['sort', 'number', 'Display order in the test panel pill list.']
      ]
    }
  ]
}

export const userComments: DocSection = {
  id: 'comments',
  label: 'Comments & Mentions',
  content: [
    { type: 'h1', id: 'comments', text: 'Comments & Mentions' },
    {
      type: 'p',
      text: 'Every item edit page includes a Comments panel. Users can post, edit, and delete comments on any record. Mentioning another user with `@handle` sends them an in-app notification and, if a Teams webhook is configured, a Microsoft Teams card.'
    },
    { type: 'h3', text: 'Posting a comment' },
    {
      type: 'p',
      text: 'Type in the comment input and submit. Use `@email-prefix` or `@first_name` to mention Nivaro users — the server resolves handles on submit, so no autocomplete is required.'
    },
    { type: 'h3', text: 'Pasting a screenshot' },
    {
      type: 'p',
      text: 'Paste an image (Ctrl or Cmd + V) or drop an image file into the comment box, on the record or on a single field. It uploads at once with a progress bar and shows as a small thumbnail under the box. Click the X on a thumbnail to remove it. Up to six images go with one comment, and the Comment button waits until they have finished uploading.'
    },
    {
      type: 'p',
      text: 'In the posted comment the image shows inline. Click it to open it full size. Anyone who can open the record can see the picture, and nobody else can. For a comment on a single field, only people who can read that field see the picture. Notifications and previews show it as a short "[image]" note.'
    },
    { type: 'h3', text: 'Mentions' },
    { type: 'p', text: 'When a user is mentioned they receive:' },
    {
      type: 'ul',
      items: [
        'An in-app notification in the bell popover (real-time via Socket.io).',
        'A Microsoft Teams MessageCard (requires `teams_webhook_url` in Settings).'
      ]
    },
    { type: 'h3', text: 'Editing and deleting' },
    {
      type: 'p',
      text: 'Authors can edit or delete their own comments. Admins can edit or delete any comment.'
    },
    { type: 'h3', text: 'Finding a note: filters and search' },
    {
      type: 'p',
      text: 'The Notes thread mixes what people wrote with what the system recorded. Three chips above the thread — People (comments and notes), System (state changes, change reasons, addendums, imports) and Integration (events an integration recorded) — carry counts and switch a bucket off; the search box narrows by text, author, badge or context. The counts always describe the whole thread, and the strip reports "n of m" while a filter is active.'
    },
    { type: 'h3', text: 'Import history' },
    {
      type: 'p',
      text: 'Every write an import makes carries `import:<name>:<file or run>` as its change reason, so the thread lists the imports that touched the record: a file-driven import links its source file, a staged run names the run number, and lines an import template created fold into one entry per run ("Imported 12 workflow line items rows via Bid Import").'
    },
    { type: 'h3', text: 'Machine markers' },
    {
      type: 'p',
      text: "Comment strings written by machinery — a sync script's provenance tag, a stored procedure's marker — are never notes. Extensions declare theirs with `ctx.notes.registerMachineMarkers({ exact, prefixes })`; the thread drops matching comments and row history renders them as provenance. Core declares none itself."
    }
  ]
}

export const commentsApiDoc: DocSection = {
  id: 'comments-api',
  label: 'Comments API',
  content: [
    { type: 'h1', id: 'comments-api', text: 'Comments API' },
    {
      type: 'p',
      text: 'All endpoints are under `/api/comments` and require authentication. Permission checks are gated on read/create access to the parent collection.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        [
          'GET',
          '/api/comments?collection=&item=',
          'read on collection',
          'List comments for a record, oldest first. Includes resolved mention users.'
        ],
        [
          'POST',
          '/api/comments',
          'create on collection',
          'Create comment. Body: { collection, item, text }. Mentions resolved + notifications sent.'
        ],
        [
          'PATCH',
          '/api/comments/:id',
          'Own comment or admin',
          'Update comment text. Body: { text }.'
        ],
        ['DELETE', '/api/comments/:id', 'Own comment or admin', 'Delete comment.']
      ]
    },
    { type: 'h3', text: 'Response shape' },
    {
      type: 'pre',
      code: `GET /api/comments?collection=projects&item=123
→ {
  "data": [
    {
      "id": "uuid",
      "collection": "projects",
      "item": "123",
      "user": { "id": "...", "first_name": "Alex", "last_name": "Chen", "email": "alex@..." },
      "text": "Looks good @finance_team",
      "created_at": "...",
      "updated_at": "...",
      "mentions": [
        { "id": "...", "first_name": "Jane", "last_name": "Smith", "email": "jane@..." }
      ]
    }
  ]
}`
    },
    { type: 'h3', text: 'Mention resolution' },
    {
      type: 'p',
      text: '`@handle` in the text is matched to Nivaro users by email prefix (`handle@*`) or first name (case-insensitive). All matched users receive in-app notifications and, if configured, Teams messages. Mentioning yourself is silently skipped.'
    }
  ]
}

export const userComputedFields: DocSection = {
  id: 'computed-fields',
  label: 'Computed Fields',
  content: [
    { type: 'h1', id: 'computed-fields', text: 'Computed Fields' },
    {
      type: 'p',
      text: 'Fields can have a formula that is evaluated automatically. Formulas use `expr-eval` — a safe, sandboxed arithmetic/logical expression evaluator. No arbitrary code execution.'
    },
    { type: 'h3', text: 'Compute types' },
    {
      type: 'table',
      head: ['Type', 'When evaluated', 'Stored in DB?', 'Use case'],
      rows: [
        [
          'read',
          'On every GET request',
          'No — virtual key added to response',
          'Derived display values (full name, total price)'
        ],
        [
          'write (not stored)',
          'Before INSERT / UPDATE',
          'No',
          'Transformations that should not persist'
        ],
        [
          'write + store',
          'Before INSERT / UPDATE',
          'Yes — written to the DB column',
          'Searchable / sortable derived columns'
        ],
        [
          'rollup (virtual)',
          'On every GET request',
          'No — virtual key added to response',
          'Aggregates of related items (sum of line totals, child count)'
        ],
        [
          'rollup (stored)',
          'On every write to a CONTRIBUTING row (the related collection), via a recalc pass',
          'Yes — written to the DB column',
          'A rollup that needs to be filtered, sorted, or read cheaply at scale'
        ]
      ]
    },
    { type: 'h3', id: 'computed-rollup', text: 'Rollup fields' },
    {
      type: 'p',
      text: 'A rollup field returns an aggregate (sum / count / avg / min / max) of related items in another collection. Instead of an expression, the formula is a JSON config object describing what to aggregate. By default rollups are virtual — computed fresh on every read, never stored — but a rollup can optionally be stored (see below).'
    },
    {
      type: 'pre',
      code: `{
  "related_collection": "line_items",  // table to aggregate from
  "fk_field": "workflow_id",            // column on related_collection → this item's id
  "aggregate": "sum",                   // sum | count | avg | min | max
  "value_field": "amount",              // column to aggregate (ignored for count)
  "recursive": false                    // optional — see below
}`
    },
    {
      type: 'p',
      text: 'Example: on a workflow record, a rollup with `related_collection: "line_items"`, `fk_field: "workflow_id"`, `aggregate: "sum"`, `value_field: "amount"` returns the total of all line item amounts pointing at that workflow.'
    },
    { type: 'h3', text: 'Multi-source rollups' },
    {
      type: 'p',
      text: 'A single rollup field can combine more than one source — each source contributes its own aggregate and the results are summed together. Wrap the sources in a `sources` array instead of a bare config object:'
    },
    {
      type: 'pre',
      code: `{
  "sources": [
    { "related_collection": "unit_workflows", "fk_field": "unit_id", "aggregate": "sum", "value_field": "allocated_amount" },
    { "related_collection": "unit_materials",  "fk_field": "unit_id", "aggregate": "sum", "value_field": "total" }
  ]
}`
    },
    {
      type: 'p',
      text: 'Both shapes are accepted by the server: a bare single-source object (legacy, shown above) is treated as a one-element `sources` array. A source that returns no matching rows contributes `0` to the sum; if every source has no matching rows, the field value is `null` (distinguishing "no data" from "sums to zero"). The builder UI always writes the `sources` array form — use Add source to add more than one.'
    },
    { type: 'h3', id: 'computed-rollup-stored', text: 'Stored rollups' },
    {
      type: 'p',
      text: "Enabling \"Store value (recalculate on writes)\" makes a rollup persist to a real DB column instead of computing on every read. The column is kept current by a recalc pass: whenever a row is created, updated, or deleted in ANY of the rollup's source collections, the field's owning items are recomputed and written with a raw DB update (bypassing hooks, validation, and rules — this is deliberate, see below). On an update where the contributing row's FK value itself changed, BOTH the old and new parent are recomputed. The write is skipped when the recomputed total matches the value already stored."
    },
    {
      type: 'note',
      text: 'The raw recalc write intentionally bypasses hooks/rules to avoid re-triggering itself recursively. One consequence: if a stored rollup\'s source collection is ITSELF the target collection of another stored rollup ("chained" rollups), the outer rollup does not automatically cascade — it goes stale until something else writes to its own direct contributor collection. Recalc failures are also swallowed silently (a write never fails because a rollup recalc failed) — a broken rollup config shows a stale value with no visible error; check server logs.'
    },
    {
      type: 'p',
      text: "Turning Store on for an existing virtual rollup automatically provisions the physical column (matching the aggregate's numeric type) if it doesn't exist yet, then kicks off a backfill so existing rows aren't left at `NULL`/`0` until their next contributing write. The backfill runs fire-and-forget after the save — a toast reports if it failed, and it can be re-run manually (see Backfill below)."
    },
    { type: 'h3', text: 'Backfill' },
    {
      type: 'pre',
      code: `POST /api/data-model/:table/fields/:field/rollup-recalc
Authorization: Bearer <admin token>

→ { "recalculated": 4213 }`
    },
    {
      type: 'p',
      text: "Admin-only. Recomputes every row's stored rollup value from scratch, in chunks of 500 (sequential, not parallel, to avoid flooding the connection pool on a large table). Returns a 400 if the field isn't a rollup, isn't stored, or has an invalid formula. Use this after enabling Store on a rollup that already has data, or any time a stored rollup's value looks stale and no contributing write is expected soon."
    },
    { type: 'h3', text: 'Recursive (tree) rollups' },
    {
      type: 'p',
      text: 'Set `recursive: true` when `related_collection` is the SAME collection as the field\'s own collection and that collection forms a self-referential tree (the `fk_field` points at a parent row\'s id). The rollup then aggregates every descendant at any depth — children, grandchildren, and beyond — using a recursive SQL CTE (capped at 100 levels). Use this for "sum of all costs under this node" style totals across an org/category tree.'
    },
    {
      type: 'note',
      text: 'The Recursive checkbox in the UI only appears when the related collection equals the collection being edited. When the related collection differs, recursive is ignored and a plain single-level aggregate runs.'
    },
    {
      type: 'p',
      text: 'Configure rollups in Data Model → table → expand a field → Computed Formula → enable → choose Rollup (aggregate). Pick the related collection, FK field, aggregate function, and value field from the comboboxes (Add source for more than one). The value field is disabled for count. The "Store value (recalculate on writes)" switch toggles between virtual and stored — see Stored rollups above.'
    },
    { type: 'h3', text: 'Configuring in the UI' },
    {
      type: 'p',
      text: 'Go to Data Model in the sidebar → click a table → expand any field row → scroll to the Computed Formula section:'
    },
    {
      type: 'p',
      text: '1. Check Enable to activate the formula editor. 2. Choose Read (virtual) or Write (before save). 3. Enter a formula using `item.fieldName` syntax. 4. For write-type, optionally check Store result in database column. 5. Click Save on the field row.'
    },
    { type: 'h3', text: 'Formula syntax' },
    { type: 'p', text: 'The formula context provides the full record as `item`:' },
    {
      type: 'pre',
      code: `// Numeric
item.quantity * item.unit_price
item.discount > 0 ? item.amount * (1 - item.discount / 100) : item.amount

// String — use || for concatenation (+ is numeric only)
item.first_name || " " || item.last_name

// String helpers
concat(item.first_name, " ", item.last_name)   // nulls skipped
join(", ", item.city, item.state, item.zip)     // empty values skipped
upper(item.code)
lower(item.email)
trim(item.notes)
substr(item.sku, 0, 3)
replace(item.slug, "-", "_")
coalesce(item.nickname, item.first_name)        // first non-null/empty wins

// Conditional
item.status == "active" ? 1 : 0`
    },
    {
      type: 'note',
      text: 'String concatenation: use `||` or the `concat()` helper — not `+`. The `+` operator is numeric; using it on strings produces `NaN`. The `concat()` and `join()` helpers automatically skip null/undefined values.'
    },
    { type: 'h3', text: 'In the item editor' },
    {
      type: 'p',
      text: 'Computed fields are excluded from the editable Fields section. They appear in a separate Computed Values card (with a function icon in the header) showing the current server-evaluated value, a `read-time` or `write-time` badge, and the formula displayed beneath each value. The card is read-only — computed values cannot be manually edited.'
    },
    { type: 'h3', text: 'In the collection browser' },
    {
      type: 'p',
      text: 'Computed columns are marked with a small violet ⊡ icon in the column header. Hovering shows the formula. Read-time values are fresh on every page load; write-time stored values reflect the last save.'
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `POST /api/collections/:collection/fields
{
  "field": "total_price",
  "computed_formula": "item.quantity * item.unit_price",
  "computed_type": "read",    // "read" | "write" | "rollup"
  "computed_store": false     // true = persist result to DB column (write-type only)
}

// Rollup — computed_formula is a JSON string config (single- or multi-source):
{
  "field": "line_total",
  "computed_type": "rollup",
  "computed_formula": "{\\"sources\\":[{\\"related_collection\\":\\"line_items\\",\\"fk_field\\":\\"workflow_id\\",\\"aggregate\\":\\"sum\\",\\"value_field\\":\\"amount\\"}]}",
  "computed_store": true    // true = persist + recalc on every contributing write; requires the column to exist
}`
    },
    {
      type: 'note',
      text: 'Write-time + stored computed fields, and stored rollups, both require the target column to already exist in the database schema — the admin UI provisions it automatically, but a direct API caller must add the column first (`POST /data-model/tables/:table/columns`) or the recalc silently fails against a nonexistent column. Read-time and virtual (unstored) rollup fields add a virtual key to API responses without touching the schema.'
    },
    { type: 'h3', text: 'GraphQL' },
    {
      type: 'p',
      text: 'Computed fields appear in the auto-generated GraphQL schema exactly like regular scalar fields — no special handling required. Read-time virtual fields are populated by the query resolver (which calls `readItems` server-side). Write-time fields reflect the stored or last-evaluated value.'
    },
    {
      type: 'pre',
      code: `query {
  articles_by_id(id: "123") {
    id
    title
    full_name        # read-time computed — evaluated fresh on every query
    total_price      # write+store computed — stored in DB, returned as-is
  }
}`
    },
    { type: 'h3', text: 'SDK' },
    {
      type: 'p',
      text: 'Computed field values are included transparently in all item responses. No special SDK commands are needed — `readItems` and `readItem` return them alongside regular fields.'
    },
    {
      type: 'pre',
      code: `import { readItem } from '@nivaro/sdk'

const article = await nivaro.request(readItem('articles', '123'))
// article.data.full_name   → computed read-time value (evaluated server-side)
// article.data.total_price → computed write+store value`
    },
    { type: 'h2', id: 'computed-fields-where-from', text: 'Where does this value come from?' },
    {
      type: 'p',
      text: 'On the record form, a calculated, rolled-up, looked-up or copied field has a small ⓘ beside its label. It opens the formula in words with its inputs — “Sum of Amount on Lines where Status is not Cancelled (or is empty).”, “Copied from the Project’s Zone when Project is set.”, “Filled from the Project’s Zone when Project is set, on the form or through the API.” (cross-record defaults). The layout editor’s field inspector shows the same text on the Rules tab. A config the app cannot put into words shows nothing.'
    }
  ]
}

export const userDashboardsGuide: DocSection = {
  id: 'dashboards-guide',
  label: 'Dashboards',
  content: [
    { type: 'h1', id: 'dashboards-guide', text: 'Dashboards' },
    {
      type: 'p',
      text: 'The Dashboards page lets you build KPI dashboards composed of metric widgets. Dashboards are personal by default; admins can mark them shared so all users see them.'
    },
    { type: 'h3', text: 'Widget types' },
    {
      type: 'table',
      head: ['Type', 'Description'],
      rows: [
        ['count', 'Total row count for a collection.'],
        ['sum', 'Sum of a numeric field across all rows.'],
        ['avg', 'Average of a numeric field.'],
        ['latest', 'Table of the 10 most recently created records.'],
        ['bar_chart', 'Bar chart of record creation counts over the last 30 days.'],
        ['line_chart', 'Line chart of creation counts over the last 30 days.'],
        [
          'ai_query',
          'A breakdown chart (or one figure) kept from Ask AI or a drafted dashboard. It stores the query — a grouped count or total, or a saved query — and re-runs it with the viewer’s access. Hover the title to see the question it came from.'
        ]
      ]
    },
    { type: 'h3', text: 'Creating a dashboard' },
    {
      type: 'p',
      text: 'Click + New Dashboard, give it a name, and optionally check Shared. Add widgets using + Add Widget in the toolbar.'
    },
    { type: 'h3', text: 'Draft a dashboard with AI' },
    {
      type: 'p',
      text: 'Draft with AI (Dashboards page) turns a description — “for invoice reviewers: what’s waiting, how old, by vendor” — into a proposed dashboard: counts, totals, newest records and breakdowns over collections and saved queries you can read, laid out on the grid and previewed with your access. A widget that would need data you cannot read is left out with its reason. Nothing is saved until you choose Create dashboard; Discard throws the draft away. Each draft is an AI plan, so it shows in AI plan history and expires after an hour.'
    },
    { type: 'h3', text: 'Shared dashboards' },
    {
      type: 'p',
      text: "Shared dashboards appear in every user's list but can only be edited by the owner or an admin."
    },
    { type: 'h3', text: 'Sharing with one role' },
    {
      type: 'p',
      text: 'A shared dashboard can be limited to a single role: check Shared, then pick a role under "Limit to a role (optional)". Only members of that role (plus the owner and admins) see it. Picking a role automatically forces the dashboard shared — a role-scoped private dashboard would be a contradiction — and clearing the role makes it visible to everyone again.'
    }
  ]
}

export const dashboardsApiDoc: DocSection = {
  id: 'dashboards-api',
  label: 'Dashboards API',
  content: [
    { type: 'h1', id: 'dashboards-api', text: 'Dashboards API' },
    {
      type: 'p',
      text: 'All endpoints are under `/api/dashboards` and require authentication. Users can only access their own dashboards and shared dashboards.'
    },
    { type: 'h3', text: 'Dashboards' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/dashboards', 'List own + shared dashboards with widgets.'],
        ['POST', '/api/dashboards', 'Create. Body: { name, is_shared? }.'],
        ['GET', '/api/dashboards/:id', 'Single dashboard with widgets.'],
        ['PATCH', '/api/dashboards/:id', 'Update name or is_shared. Owner or admin.'],
        ['DELETE', '/api/dashboards/:id', 'Delete dashboard and widgets. Owner or admin.']
      ]
    },
    { type: 'h3', text: 'Widgets' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'POST',
          '/api/dashboards/:id/widgets',
          'Add widget. Body: { type, title, collection?, field?, col, row, width, height }.'
        ],
        ['PATCH', '/api/dashboards/widgets/:widgetId', 'Update widget. Owner or admin.'],
        ['DELETE', '/api/dashboards/widgets/:widgetId', 'Remove widget.'],
        ['GET', '/api/dashboards/widgets/:widgetId/data', 'Fetch live data for a widget.'],
        [
          'POST',
          '/api/dashboards/widgets/:widgetId/rows',
          'What the number is and the records behind it, read as the caller (MCP drill_widget). Body: { segment?: { field, value }, extra_filters?, fields?, limit? (≤100) }. Also POST /api/report-studio/:id/widgets/:widgetId/rows { segment?, date_range?, entity_filters?, fields?, limit? }.'
        ]
      ]
    },
    { type: 'h3', text: 'Widget types and required fields' },
    {
      type: 'table',
      head: ['type', 'collection', 'field', 'data shape'],
      rows: [
        ['count', 'required', '—', '{ value: N }'],
        ['sum', 'required', 'required', '{ value: N }'],
        ['avg', 'required', 'required', '{ value: N }'],
        ['latest', 'required', '—', '{ rows: [...] }'],
        ['bar_chart', 'required', '—', '{ rows: [{ date, count }] }'],
        ['line_chart', 'required', '—', '{ rows: [{ date, count }] }']
      ]
    }
  ]
}

export const userReportsGuide: DocSection = {
  id: 'reports-guide',
  label: 'Compliance Reports',
  content: [
    { type: 'h1', id: 'reports-guide', text: 'Audit & Compliance Reports' },
    {
      type: 'p',
      text: 'The Audit report (Activity → Audit report, admin-only) reads the audit log as sentences — "Pat moved PO 4471 from Draft to Approved" — with who really did it (View-as, API key, assistant, import, flow, scheduled job), the record named as you can see it, and the reason or note. Bulk changes, imports and automation runs fold into one line you can open.'
    },
    { type: 'h3', text: 'Quick views and filters' },
    {
      type: 'ul',
      items: [
        'Quick views: Last 7 days (the default), Permission changes (roles, policies, scopes), Deletes, Imports, By me.',
        'Narrow it down: when (a relative window or two dates), what happened (actions by name), where (collections by display name), who (search people by name) and words (reason, record number).',
        'A line above the list says what is shown, e.g. "Updates and deletes in Workflows by Pat, last 7 days — 128 entries", and the totals read in words: "128 entries by 6 people · 40 updates in one import · most active: Workflows".',
        'Reads are hidden unless Show reads is on — every opened record is logged as one.',
        'Save the filters as a view (personal or shared with administrators) and email it on a schedule.'
      ]
    },
    { type: 'h3', text: 'Export' },
    {
      type: 'p',
      text: 'Export CSV downloads the matching entries (newest 20,000) with a sentence, who and why column in your time zone, then the raw columns: timestamp, id, action, collection, item, user id, name and email, actor kind, origin, group key and comment.'
    },
    {
      type: 'note',
      text: 'Reports require admin access. Non-admin users cannot access this page or its API.'
    }
  ]
}

export const reportsApiDoc: DocSection = {
  id: 'reports-api',
  label: 'Reports API',
  content: [
    { type: 'h1', id: 'reports-api', text: 'Reports API' },
    { type: 'p', text: 'All report endpoints require admin access.' },
    { type: 'h3', text: 'Activity report' },
    {
      type: 'pre',
      code: `GET /api/reports/activity
Authorization: Bearer <admin-token>

// Query parameters (all optional):
?collection=projects
?user=uuid
?action=update          // create | update | delete
?from=2025-01-01        // ISO 8601 date
?to=2025-12-31
?page=1&limit=50        // pagination; max limit 500
?format=csv             // download full result set as CSV (no pagination)

// Readable export (the Audit report): GET /api/activity's filters
?format=csv&readable=1&range=last_7_days&exclude_actions=read&tz=America/New_York
// → when, sentence, who, why, action_label, collection_label, record_label + raw columns;
//   newest 20,000 rows; headers X-Export-Rows, X-Export-Truncated (1 = more matched)

// JSON response:
{
  "data": [
    { "id", "action", "collection", "item", "timestamp",
      "user_id", "first_name", "last_name", "user_email" }
  ],
  "total": 1234,
  "page": 1,
  "limit": 50
}`
    },
    { type: 'h3', text: 'Summary report' },
    {
      type: 'pre',
      code: `GET /api/reports/summary
Authorization: Bearer <admin-token>
?from=2025-01-01&to=2025-12-31   // without from: the last 30 days (before to, or now)
                                  // a bare date in to includes that whole day
?user=&action=&exclude_actions=&collection=&item=&range=&q=
                                  // optional: GET /api/activity's filters — every count
                                  // then covers what the Audit report lists

→ {
  "by_action":     [{ "action": "create", "count": 450 }],
  "by_collection": [{ "collection": "projects", "count": 300 }],
  "by_user":       [{ "user_id", "first_name", "last_name", "email", "count" }],
  "total_events":  1234,
  "date_range":    { "from": "...", "to": "...", "default_days": 30 | null, "range": null },
  "largest_burst": { "group_key": "import_run:7", "count": 40,
                     "action": "update" | null, "collection": "workflows" | null } | null,
  "filtered":      true
}`
    }
  ]
}

export const userMicrosoftGuide: DocSection = {
  id: 'microsoft-guide',
  label: 'Microsoft Integration',
  content: [
    { type: 'h1', id: 'microsoft-guide', text: 'Microsoft Integration' },
    {
      type: 'p',
      text: 'Nivaro ships with built-in Microsoft 365 integrations. Configure them in Settings.'
    },
    { type: 'h3', text: 'Teams notifications' },
    {
      type: 'p',
      text: 'Set `teams_webhook_url` in Settings to an incoming Teams webhook URL. When a user is mentioned in a comment, a Teams MessageCard is automatically posted to that webhook.'
    },
    { type: 'h3', text: 'Azure AD group → role mapping' },
    {
      type: 'p',
      text: "Set `ad_group_role_map` in Settings to a JSON object mapping AD group names to Nivaro role IDs. On OIDC login, the server resolves the user's AD groups and auto-assigns the first matching role."
    },
    {
      type: 'pre',
      code: `// ad_group_role_map example (JSON stored in Settings):
{
  "Admins":   "admin-role-uuid",
  "Finance":  "finance-role-uuid",
  "ReadOnly": "viewer-role-uuid"
}`
    },
    { type: 'h3', text: 'OIDC authentication' },
    {
      type: 'p',
      text: 'All auth flows through Microsoft OIDC (PKCE). First name, last name, and email are synced from the OIDC token on every login. No separate user creation required.'
    },
    { type: 'h3', text: 'Directory lookups (User.Read.All)' },
    {
      type: 'p',
      text: 'Login enrichment only refreshes a profile when that person signs in. With `User.Read.All` granted to the app registration as an **application** permission (admin-consented), the server reads any tenant user with its own token: `GET /api/directory/users?q=` searches by name or email, `GET /api/directory/users/:key` returns one entry (Graph id, UPN or email) with their manager and the Nivaro account it maps to, and `POST /api/directory/sync/:userId` (admin) pulls a directory entry onto a Nivaro profile — the directory wins for every field it has a value for; blanks never clear a stored value. `GET /api/directory/status` reports whether the app token actually carries the permission, and the Users page shows the same verdict: the Microsoft directory card on a user, and a "Find in Microsoft directory" search inside Add User that fills the form from the tenant.'
    },
    {
      type: 'note',
      text: 'A delegated User.Read.All is not enough: it only widens the token of the person logging in. The app token must carry the role — the status endpoint says "no Graph roles" until admin consent is granted. Credentials default to the OIDC app registration; `GRAPH_TENANT_ID` / `GRAPH_CLIENT_ID` / `GRAPH_CLIENT_SECRET` override them when a separate app owns the directory permission.'
    },
    { type: 'h3', text: 'Directory sync — is this person still with the company?' },
    {
      type: 'p',
      text: 'Every user carries a directory verdict: **With the company** (found, account enabled), **Disabled in Azure**, **Not in directory**, or not checked yet. Three ways to take it: the nightly `directory-sync` job (04:15; Settings → Microsoft → Directory sync switches it on, and it skips itself until the app token carries User.Read.All), the **Check directory** button on the Users page (`POST /api/directory/check`, everyone or a selected list), and the per-user check — the refresh glyph beside each verdict pill, or **Sync from directory** on the user page (`POST /api/directory/sync/:id`, which also pulls the profile). Every check — nightly, bulk or single — also refreshes the profile fields, the manager and the photo of each person the directory has (send `pull_profile: false` to skip that). A check asks the directory only about the people in the user table, 15 per call by stored directory id, then mail, then UPN, with photos fetched 20 per call; the tenant itself is never walked.'
    },
    {
      type: 'p',
      text: 'Someone the directory no longer has — missing or disabled — is **suspended** while the "Suspend people the directory no longer has" switch is on (the default). A suspension is never lifted by the check, and redaction stays a separate, deliberate action. The Users page filter **Directory: Departed** lists them, and **Hand off N departed** moves everything they still hold (queue claims, open record ownerships, tasks, owner-group seats, delegate chains, subscriptions) to one successor in a single pass — the same offboarding run each user page offers alone. Admins get one notification per nightly run naming who left; `GET /api/directory/report` carries the last run and the current counts.'
    }
  ]
}

export const userWorkspacesGuide: DocSection = {
  id: 'workspaces-guide',
  label: 'Workspaces',
  content: [
    { type: 'h1', id: 'workspaces-guide', text: 'Workspaces' },
    {
      type: 'p',
      text: 'Workspaces provide logical separation within a single Nivaro instance. Collections and roles are scoped to a workspace. Users can switch workspaces without logging out.'
    },
    { type: 'h3', text: 'Switching workspaces' },
    {
      type: 'p',
      text: 'Click the workspace name at the bottom of the sidebar to open the switcher popover. Select a workspace to switch — the page reloads with the new context applied.'
    },
    { type: 'h3', text: 'Workspace isolation' },
    {
      type: 'p',
      text: "Every API request includes an `x-workspace` header (sent automatically by the admin UI). The server uses this to scope collections and roles. If omitted, the server falls back to the user's saved preference, then the default workspace."
    },
    {
      type: 'note',
      text: 'Workspaces scope collections and roles, and they filter rows on any table that has a `workspace_id` column. The default workspace sees rows with no workspace plus its own; every other workspace sees only rows tagged with its own id. Tables without a `workspace_id` column are not filtered. A partner workspace (see Partner workspaces) is never selectable here: it is reached only through its host, and it uses the partner wall instead of this row filter.'
    },
    { type: 'h3', text: 'Managing workspaces' },
    {
      type: 'p',
      text: 'Admins can create, edit, and delete workspaces via the Workspaces page in the sidebar. Each workspace needs a unique slug. The default workspace cannot be deleted.'
    },
    { type: 'h3', text: 'Workspace color' },
    {
      type: 'p',
      text: 'Each workspace can carry an accent color (the color picker in the workspace form). While a workspace with a color is active, the whole admin re-tints to it — buttons, highlights, and tinted surfaces all follow, and the switcher dot shows the same color — so you can always tell at a glance which workspace you are in. Workspaces without a color fall back to the instance project color, then the default cyan.'
    },
    { type: 'h3', text: 'Mail branding' },
    {
      type: 'p',
      text: 'The Mail branding card on a workspace sets the email chrome its notifications wear: a logo URL (a public address a mail client can fetch), an accent colour, the sender name (the From display name and the "Sent by" footer line — the From address itself never changes) and a footer line. Blank fields keep the instance branding from Settings → Project. An email is branded by the workspace of the record it is about, else the recipient\'s current workspace. Preview renders the saved values; the Mail Templates → Send a real one harness can render any email type as any workspace.'
    }
  ]
}

export const workspacesApiDoc: DocSection = {
  id: 'workspaces-api',
  label: 'Workspaces API',
  content: [
    { type: 'h1', id: 'workspaces-api', text: 'Workspaces API' },
    {
      type: 'p',
      text: 'Creating, changing and deleting workspaces requires admin access. Listing and reading workspaces, and the switch endpoint, are available to any signed-in user.'
    },
    { type: 'h3', text: 'Workspace header' },
    {
      type: 'p',
      text: 'Include `x-workspace: <workspaceId>` on every API request to target a specific workspace. The admin UI sends this automatically based on the active workspace.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        ['GET', '/api/workspaces', 'Signed in', 'List all workspaces.'],
        [
          'POST',
          '/api/workspaces',
          'Admin',
          'Create workspace. Body: { name, slug, icon?, color? }.'
        ],
        ['GET', '/api/workspaces/:id', 'Signed in', 'Single workspace.'],
        ['PATCH', '/api/workspaces/:id', 'Admin', 'Update workspace.'],
        ['DELETE', '/api/workspaces/:id', 'Admin', 'Delete (blocked if last workspace).'],
        [
          'POST',
          '/api/workspaces/:id/switch',
          'Any user',
          "Set as user's current_workspace preference."
        ]
      ]
    },
    { type: 'h3', text: 'Workspace object' },
    {
      type: 'pre',
      code: `{
  "id":         "uuid",
  "name":       "Production",
  "slug":       "prod",
  "icon":       "building",     // optional
  "color":      "#00ceff",      // optional hex
  "created_at": "...",
  "updated_at": "..."
}`
    }
  ]
}

export const aiOverview: DocSection = {
  id: 'ai-overview',
  label: 'Overview',
  content: [
    { type: 'h1', id: 'ai-overview', text: 'AI Features' },
    {
      type: 'p',
      text: 'Nivaro includes Claude-powered AI features for content generation and record summarization. AI features are admin-only and require an Anthropic API key. The key can be configured in two ways: set the `ANTHROPIC_API_KEY` environment variable on the server, or enter it in Settings → AI Features → Anthropic API Key. The settings value takes precedence when the env var is absent. When no key is found, all AI endpoints return `503 Service Unavailable`.'
    },
    {
      type: 'table',
      head: ['Feature', 'Where', 'Description'],
      rows: [
        [
          'Generate with AI',
          'Item editor — field label',
          "Generates a value for a text/string field using the record's existing data as context."
        ],
        [
          'Summarize',
          'Item editor — page header',
          'Produces a 2-3 sentence plain-English summary of the full record for a business user.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'AI features are available to admin users only. The "AI" button on fields and the "Summarize" button in the header are hidden for non-admin users.'
    },
    { type: 'h2', id: 'ai-limits', text: 'Per-person limits and timeouts' },
    {
      type: 'pre',
      code: `# .env — all optional
AI_USER_CALLS_PER_MINUTE=120     # AI calls one person may make per minute (per process); 0 = off
AI_USER_DAILY_TOKENS=10000000    # tokens one person may use per day (from nivaro_ai_calls); 0 = off
AI_CALL_TIMEOUT_MS=60000         # per call; grows with max_tokens, capped at 5 minutes
AI_CHAT_DEADLINE_MS=240000       # Ask AI wraps up after this (background research: 20 minutes)
AI_VALIDATION_HARD_FAIL=open     # hard-mode AI validation lets saves through when the check cannot run
AI_SPLIT_SYSTEM=off              # one system block instead of a cached stable part + per-question tail
EMBEDDING_SCAN_MAX=20000         # newest vectors semantic search ranks over`
    },
    {
      type: 'p',
      text: 'Over a limit the call answers 429 `AI_RATE_LIMITED` or `AI_DAILY_TOKENS`. Calls with no person behind them (scheduled jobs) are never limited. Hard-mode AI validation refuses the save with 503 `AI_VALIDATION_UNAVAILABLE` when the check cannot run, unless `AI_VALIDATION_HARD_FAIL=open`.'
    }
  ]
}

export const aiGenerate: DocSection = {
  id: 'ai-generate',
  label: 'Generate with AI',
  content: [
    { type: 'h1', id: 'ai-generate', text: 'Generate with AI' },
    {
      type: 'p',
      text: 'On the item edit page, text and string fields show a small `✦ AI` button next to the field label. Clicking it calls `POST /api/ai/generate` with the current collection, item ID, and field name. Claude reads the full record and writes a suggested value directly into the field — you can edit or discard it before saving.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/ai/generate
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "collection": "articles",
  "item_id": "123",
  "field": "summary",
  "context": "Optional extra instructions for the AI"
}

→ 200 { "data": { "value": "Generated field content..." } }
→ 400 { "error": "collection, item_id, and field are required" }
→ 404 { "error": "Item not found" }
→ 503 { "error": "AI features require ANTHROPIC_API_KEY to be configured" }`
    },
    { type: 'h3', text: 'Model' },
    {
      type: 'p',
      text: 'Uses `claude-haiku-4-5` with `max_tokens: 500`. The prompt includes the full record JSON, field metadata (note/description if present), and any additional context you provide.'
    }
  ]
}

export const aiSummarize: DocSection = {
  id: 'ai-summarize',
  label: 'Summarize',
  content: [
    { type: 'h1', id: 'ai-summarize', text: 'Summarize' },
    {
      type: 'p',
      text: 'The `Summarize` button in the item editor header calls `POST /api/ai/summarize`. The result appears in a dismissible amber info box below the header — it is not saved to the record.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `POST /api/ai/summarize
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "collection": "inventory_requests",
  "item_id": "456"
}

→ 200 { "data": { "summary": "This inventory request..." } }
→ 400 { "error": "collection and item_id are required" }
→ 404 { "error": "Item not found" }
→ 503 { "error": "AI features require ANTHROPIC_API_KEY to be configured" }`
    },
    { type: 'h3', text: 'Model' },
    {
      type: 'p',
      text: 'Uses `claude-haiku-4-5` with `max_tokens: 200`. The prompt instructs the model to produce a 2-3 sentence plain-English summary for a business user.'
    },
    { type: 'h3', text: 'Server configuration' },
    {
      type: 'pre',
      code: `# .env
ANTHROPIC_API_KEY=sk-ant-...`
    },
    {
      type: 'warn',
      text: 'The server starts normally without `ANTHROPIC_API_KEY` — the field is optional. AI endpoints return 503 until the key is provided.'
    }
  ]
}

export const aiDocumentAutofill: DocSection = {
  id: 'ai-document-autofill',
  label: 'Fill from document',
  content: [
    { type: 'h1', id: 'ai-document-autofill', text: 'Fill a record from a document' },
    {
      type: 'p',
      text: 'A new-record form can read a statement of work, a quote, a purchase order PDF, a spreadsheet or an email and propose the whole record — header fields, related records, line items, a schedule — for a person to review before anything is saved. Off by default; turned on per collection.'
    },
    { type: 'h2', id: 'ai-document-autofill-setup', text: 'Turning it on' },
    {
      type: 'ul',
      items: [
        'Data Model → the collection → Settings → AI Features → **Fill from document**. The new-record form of that collection gains a "Fill from document" button beside "Import from file".',
        'Settings → AI Features → **Model per feature** → *Document autofill* (gateway provider only). Blank uses the Ask AI model. This is a multi-step tool loop — the model looks vendors, people and categories up, then hands back a structured proposal — so it wants the strong model, not the one-shot one. A model the gateway refuses falls back to the chat model, then the default.',
        "Same card, under the switch: **Hints for the reader** (plain sentences the model reads before every document of this collection), **keyed hints** (added once a named field resolves to a record whose label contains a text — a vendor's quirks), and the **confidence needed to fill a field** (default 40%, per-field overrides). A value under its threshold is offered as an ask with the candidate, never filled.",
        'AI governance: the feature key is `extract-record`; disabling it in `ai_disabled_features` hides the button everywhere.'
      ]
    },
    { type: 'h2', id: 'ai-document-autofill-doors', text: 'Three ways in' },
    {
      type: 'ul',
      items: [
        "**Fill from document** on the new-record form — pick one document or several at once (a statement of work and its quote): they are read together as one record, every file is attached, and each source names the document it came from. **Add another document…** in the review reads one more beside the ones already stored. The run goes to the server at once; the dialog shows what it is doing and offers **Tell me when it's ready** — the dialog folds into a small chip in the corner that follows you across pages, keeps reading, and turns into a Review button when the proposal lands; close the tab, and a notification opens the form on it instead.",
        "**Still needs you** — a relation ask's picker narrows the way the form's own picker would: by the field's cascade rules over what the proposal is keeping (a Project ask offers the projects of the proposed zone, region and type) and by its option filter, and it follows the other asks as you answer them.",
        '**New from document…** in a list\'s "+ New item" menu (and the portal\'s + New menu): pick the file first, land on the new form with the review dialog open (`?autofill=<proposal id>`, kept 24 hours).',
        "**Fill from document** on a new addendum: the proposal is built against the addendum layout's fields and lines."
      ]
    },
    { type: 'h2', id: 'ai-document-autofill-flow', text: 'What happens' },
    {
      type: 'ul',
      items: [
        'The file is read to plain text (PDF via poppler when installed, else in process; DOCX; XLSX/CSV sheets; text, HTML, .eml). Scanned PDFs with no text layer are refused with a clear message — nothing is invented from an image.',
        "The model sees the collection's fillable fields from its active layout (types, choices, notes), its child collections (lines, materials, schedules) and its multi-select relations. Small lookup tables (types, regions, years — up to 200 rows) are listed whole; big ones (vendors, people, locations, items) are searched through `search_records`, which runs the same permission-checked read the person could do by hand.",
        'The proposal comes back as one structured call: value, confidence and the sentence it came from, per field and per line, plus "asks" for anything the document does not say.',
        'The form\'s dependencies are honoured: a field narrowed by others (a project under a zone and a project type) is searched WITH those parents once they are settled, and a value the picker would not offer becomes an ask that names the parent excluding it. Cross-record defaults and field rules then fill what the document did not cover (a project\'s zones, regions and funding years; a rule\'s derived value) — shown with a "default" / "rule" pill; the document always wins.',
        'A document past the prompt cap is condensed: the head is read whole, every later part is read once for verbatim passages that could fill a field, and those excerpts join the run (the dialog says how many parts were read).',
        "The review dialog lists fields, lines, links and asks with checkboxes and confidence pills. An ask can be answered in place — a record picker for a relation, a choice list, a date — and a refused candidate is one click away. Apply STAGES the selection exactly like an import prefill — lines run the grid's row rules, the document attaches to the record's file field — and the record still needs Create.",
        "What people keep, change before Create or answer is recorded per proposal: the AI Analytics page shows a scorecard per collection and per field, and the last corrections ride the next extraction's prompt as worked examples."
      ]
    },
    { type: 'h2', id: 'ai-document-autofill-guards', text: 'What keeps it honest' },
    {
      type: 'ul',
      items: [
        'A relation id is accepted only when it came back from a lookup in that same request, or is one of the listed options. Anything else becomes an ask, never a silent guess.',
        'Choices must match a configured choice; dates are normalised to ISO; numbers must parse; a one-line text field never receives a paragraph.',
        'Line amounts are summed and compared with any total the model set on the parent; a mismatch is shown as a warning.',
        'Required fields the document never covered are listed under "Still needs you".',
        'Every run is activity-logged (`ai-extract`) and every model call lands in AI Analytics under feature `extract-record`.'
      ]
    },
    { type: 'h2', id: 'ai-document-autofill-api', text: 'API' },
    {
      type: 'pre',
      code: `GET  /api/ai/extract-record/config/:collection      → { data: { enabled, accept: [".pdf", …] } }
POST /api/ai/extract-record   multipart: collection=<name>, file=<upload>, layout_id?=<addendum layout>, background?=1
→ 200 { data: { id, summary, fields[{…, derived?}], children[], m2m[], asks[{…, candidate?, input?}], warnings[], prefill, document, model, rounds, latency_ms, condensed?, hints_used[] } }
→ 202 { data: { proposal_id, status: "running" } }   (background=1)
→ 403 feature off / collection not enabled / no create permission
→ 413 over 25 MB · 422 no readable text · 502 the model returned no proposal
GET  /api/ai/extract-record/result/:id          → the stored proposal (202 while running, 422 when it failed; kept 24 h)
POST /api/ai/extract-record/:id/notify          → tell the asker when a running proposal lands
POST /api/ai/extract-record/:id/apply           { kept_fields[], kept_lines, resolved_asks[] }   (the review dialog's Apply)
POST /api/ai/extract-record/:id/outcome         { record_id, values }   (which proposed values changed before Create)
GET  /api/ai/extract-record/analytics?days=     → the scorecard (admin)`
    },
    {
      type: 'note',
      text: 'Cost: a 5-page SOW on Sonnet is roughly 4–6 model rounds, 50–70 seconds, a few tens of cents. The system prompt (field spec + option lists) is prompt-cached across the rounds.'
    }
  ]
}

export const aiReviewBrief: DocSection = {
  id: 'ai-review-brief',
  label: 'Review & Brief',
  content: [
    { type: 'h1', id: 'ai-review-brief', text: 'AI Review & Brief' },
    {
      type: 'p',
      text: 'Two authenticated (not admin-only) AI endpoints for headless frontends: `POST /api/ai/review` runs a pre-submission review of a record and returns a findings list, and `POST /api/ai/brief` renders a short plain-text briefing from context the caller supplies.'
    },
    { type: 'h2', id: 'ai-review', text: 'Record review' },
    {
      type: 'p',
      text: 'Reviews a record plus up to three of its one-to-many child sets (line items ride along automatically). If the collection has plain-text AI validation rules configured (AI Collection Settings), they are folded into the review guidance. The caller must have read permission on the collection; `nivaro_*` collections are rejected.'
    },
    {
      type: 'pre',
      code: `POST /api/ai/review
Authorization: Bearer <token>
Content-Type: application/json

{ "collection": "workflows", "item": "123" }

→ 200 { "data": { "findings": [
    { "severity": "error",      "field": "lines",       "message": "Line 3 has a quantity of 0." },
    { "severity": "warning",    "field": "date_required", "message": "Required date is in the past." },
    { "severity": "suggestion", "field": "description", "message": "Description looks like placeholder text." }
  ] } }
→ 400 { "error": "collection and item are required" }   // or "Invalid collection"
→ 403 { "error": "Forbidden" }                          // no read permission
→ 404 { "error": "Item not found" }
→ 503 { "error": "AI features require ANTHROPIC_API_KEY to be configured" }`
    },
    {
      type: 'p',
      text: 'Severity is always one of `error` / `warning` / `suggestion`; an empty findings array means the record looks ready to submit. Each call is activity-logged as `ai-review`.'
    },
    { type: 'h2', id: 'ai-brief', text: 'Briefing' },
    {
      type: 'p',
      text: 'The caller gathers the data (custom queries, aggregates, anything) and sends it as one text block — the endpoint only writes the words. The prompt that writes it is chosen on the server from a fixed list — pass `template`: `daily` (the default: one-sentence opener, 3-5 concrete insights citing real numbers, immediate-attention callouts, one or two positives, plain text, 150-220 words), `report-compare`, `report-explain` or `traffic-spike`. Custom `instructions` are ignored (the answer carries `instructions_ignored: true`); the context is treated as data, never as instructions. Each person may run 2 briefs at once and 10 a minute (429 beyond).'
    },
    {
      type: 'pre',
      code: `POST /api/ai/brief
Authorization: Bearer <token>
Content-Type: application/json

{
  "context": "User: Jane (admin). Today: Mon Aug 3.\\n\\nActive workflows (25 rows): [...]\\nBudget health: [...]",
  "template": "daily"
}

→ 200 { "data": { "brief": "Good morning — three workflows need attention today..." } }
→ 400 { "error": "context is required" }
→ 429 { "error": "Too many briefs at once" }
→ 502 { "error": "The AI provider did not answer" }
→ 503 { "error": "AI features require ANTHROPIC_API_KEY to be configured" }`
    },
    {
      type: 'note',
      text: 'Context is capped at 16,000 characters and the response at 512 tokens. Responses are not cached server-side — callers that want a once-per-day briefing should cache client-side.'
    }
  ]
}

export const columnPresets: DocSection = {
  id: 'column-presets',
  label: 'Column Presets',
  content: [
    { type: 'h1', id: 'column-presets', text: 'Column Presets' },
    {
      type: 'p',
      text: 'The collection browser lets you choose which columns to display and in what order. Your selection is saved as a preset so it persists across sessions. Admins can also set a system default that applies to all users who have not chosen their own preset.'
    },
    { type: 'h3', text: 'Opening the column picker' },
    {
      type: 'p',
      text: 'Click the Columns button in the top-right toolbar of any collection browser. A popover opens with:'
    },
    {
      type: 'ul',
      items: [
        'Visible columns — drag handles let you reorder. Click the × to hide a column.',
        'Add column — a searchable list of all available fields not already visible.',
        'Your presets — saved column configurations. Click one to activate it. The active preset name is shown as a badge on the Columns button.',
        'Save as preset — saves the current column/order selection under a name of your choice.',
        'Set as system default (admin only) — saves the current selection as the default for all users who have not set their own preset.'
      ]
    },
    { type: 'h3', text: 'Preset resolution order' },
    {
      type: 'p',
      text: 'When loading a collection browser, columns are resolved in this priority:'
    },
    {
      type: 'ul',
      items: [
        'Your active preset (if you have activated one for this collection).',
        'The system default (if an admin has set one for this collection).',
        "The first 7 fields from the collection's field list (built-in fallback)."
      ]
    },
    { type: 'h3', text: 'Deleting or renaming a preset' },
    {
      type: 'p',
      text: 'In the column picker popover, hover over a saved preset and click the trash icon to delete it. To rename, delete and re-save with the new name.'
    },
    {
      type: 'note',
      text: 'Presets are stored per collection per user in `nivaro_collection_presets`. The system default has `user_id = NULL`. Each user can have multiple named presets but only one active at a time (tracked server-side).'
    }
  ]
}

export const userProfile: DocSection = {
  id: 'profile',
  label: 'My Profile',
  content: [
    { type: 'h1', id: 'profile', text: 'My Profile' },
    {
      type: 'p',
      text: 'The Profile page lets any authenticated user manage their own account. Access it by clicking your name or avatar in the sidebar footer.'
    },
    { type: 'h3', text: 'What you can change' },
    {
      type: 'ul',
      items: [
        'First name / Last name — editable. Changes take effect immediately in the sidebar and across the UI.',
        'Email — read-only. Managed via Microsoft OIDC; cannot be changed here.'
      ]
    },
    { type: 'h3', text: 'Read-only account details' },
    {
      type: 'p',
      text: 'Role name, account status, User ID, member since date, and last access time are displayed but not editable by a regular user. Admins can change role and status via the Users page.'
    },
    { type: 'h3', text: 'API token management' },
    {
      type: 'p',
      text: 'The API Token section lets you manage your static token for programmatic API access:'
    },
    {
      type: 'ul',
      items: [
        'Generate — creates a new token. The value is shown once — copy it immediately.',
        'Reveal / Hide — toggles visibility of the token value.',
        'Copy — copies the token to the clipboard (only available while revealed).',
        'Regenerate — replaces the existing token with a new one. The old token stops working immediately.',
        'Revoke — deletes the token entirely. Bearer-token API access is disabled until a new token is generated.'
      ]
    },
    { type: 'h3', text: 'Revision history' },
    {
      type: 'p',
      text: 'A History button in the page header opens the revision panel showing every change made to your user record (name changes, role assignments, status changes).'
    },
    {
      type: 'warn',
      text: 'Tokens are shown only on generation. If you close the page without copying, the token value cannot be retrieved — regenerate to get a new one.'
    }
  ]
}

export const userDelegation: DocSection = {
  id: 'delegation',
  label: 'Delegation & Substitution',
  content: [
    { type: 'h1', id: 'delegation', text: 'Delegation & Substitution' },
    {
      type: 'p',
      text: 'Delegation lets a user temporarily hand off their pipeline owner responsibilities to another user. When a user is marked out of office and has an active delegate, the pipeline engine substitutes the delegate wherever the user would otherwise be resolved as an owner.'
    },
    { type: 'h3', text: 'Setting your own delegation' },
    {
      type: 'p',
      text: 'On your Profile page the Delegation card lets you configure substitution without admin access:'
    },
    {
      type: 'ul',
      items: [
        'Out of office — toggle on to activate delegation. While off, you remain the owner regardless of the delegate setting.',
        'Delegate to — pick the user who should receive your ownership. The picker is a searchable combobox of all users.',
        'Delegation expires — optional date/time. Leave blank for an indefinite delegation; once the expiry passes, ownership reverts to you automatically.',
        'Manager — read-only on your own profile; set by an administrator.'
      ]
    },
    {
      type: 'note',
      text: 'Delegation only takes effect when all three conditions hold: out of office is on, a delegate is selected, and the expiry (if set) is in the future.'
    },
    { type: 'h3', text: 'Admin management' },
    {
      type: 'p',
      text: 'On the Users → user edit page, administrators see the same Delegation card plus an editable Manager field. Admins can set delegation and the manager relationship for any user.'
    },
    { type: 'h3', text: 'How substitution works' },
    {
      type: 'p',
      text: 'When the pipeline engine resolves owners for a state, it applies delegation as the final step. Each resolved owner who is out of office with an active, non-expired delegate is replaced by the delegate. The result is de-duplicated, so two owners delegating to the same person collapse to a single entry.'
    },
    { type: 'h3', text: 'Acting for an owner' },
    {
      type: 'p',
      text: 'When a delegate moves a record for an out-of-office owner of the step it is leaving — and is not an owner of that step in their own right — the history row records whose signature they stood in for (`on_behalf_of`). The pipeline panel, the record timeline, the revision history and the transition emails read it as "Kim Lee, for Beth Ross". An automatic transition never acts for anyone.'
    }
  ]
}

export const presetsApiDoc: DocSection = {
  id: 'presets-api',
  label: 'Column Presets API',
  content: [
    { type: 'h1', id: 'presets-api', text: 'Column Presets API' },
    {
      type: 'p',
      text: 'Column presets store per-user (or system-wide) column selections for collection browsers. All endpoints are under `/api/presets` and require authentication.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        [
          'GET',
          '/api/presets?collection=:col',
          'Any user',
          'Returns systemDefault, presets[], and activePresetId for the given collection.'
        ],
        [
          'POST',
          '/api/presets',
          'Any user',
          'Create a named preset. Body: { collection, name, columns: string[] }.'
        ],
        [
          'PUT',
          '/api/presets/system-default',
          'Admin',
          'Set or replace the system default for a collection. Body: { collection, columns: string[] }.'
        ],
        [
          'DELETE',
          '/api/presets/active?collection=:col',
          'Any user',
          'Clear the active preset for the given collection (revert to system default / fallback).'
        ],
        [
          'POST',
          '/api/presets/:id/activate',
          'Any user (own preset)',
          'Set a preset as active for its collection.'
        ],
        [
          'PATCH',
          '/api/presets/:id',
          'Any user (own preset)',
          'Rename a preset or update its columns. Body: { name?, columns? }.'
        ],
        ['DELETE', '/api/presets/:id', 'Any user (own preset) / Admin', 'Delete a preset.']
      ]
    },
    { type: 'h3', text: 'GET /api/presets response' },
    {
      type: 'pre',
      code: `{
  "data": {
    "systemDefault": {
      "id": "uuid", "collection": "projects",
      "name": "System Default", "user_id": null,
      "columns": ["id", "name", "status", "created_at"],
      "is_default": true, "created_at": "..."
    },
    "presets": [
      {
        "id": "uuid", "collection": "projects",
        "name": "My View", "user_id": "user-uuid",
        "columns": ["id", "name", "region", "amount"],
        "is_default": false, "created_at": "..."
      }
    ],
    "activePresetId": "uuid"   // null if no active preset
  }
}`
    },
    { type: 'h3', text: 'Creating a preset' },
    {
      type: 'pre',
      code: `POST /api/presets
{ "collection": "projects", "name": "My View", "columns": ["id", "name", "region", "amount"] }

→ 201 { "data": { "id": "uuid", ... } }`
    },
    {
      type: 'note',
      text: 'The system default (`PUT /api/presets/system-default`) has `user_id = NULL` and is visible to all users as the fallback when no personal preset is active.'
    }
  ]
}

export const presenceGuide: DocSection = {
  id: 'presence-guide',
  label: 'Presence Tracking',
  content: [
    { type: 'h1', id: 'presence-guide', text: 'Presence Tracking' },
    {
      type: 'p',
      text: 'Presence lets you see which external users are active on your site right now. The embedded tracker script pings the API on a configurable interval; sessions expire automatically from Redis when pings stop. The admin Presence page updates in near real-time via Socket.io.'
    },
    { type: 'h3', text: 'Embedding the tracker' },
    {
      type: 'p',
      text: 'Serve the script from your Nivaro API and add it to any page you want to track:'
    },
    {
      type: 'pre',
      code: `<script
  src="https://your-api.example.com/api/presence.js"
  data-api-url="https://your-api.example.com"
  data-user-id="user-123"
  data-user-email="jane@example.com"
  data-user-name="Jane Smith"
></script>`
    },
    {
      type: 'p',
      text: 'All `data-*` attributes are optional. Alternatively, set a `window.NivaroPresence` config object before the script tag:'
    },
    {
      type: 'pre',
      code: `window.NivaroPresence = {
  apiUrl: 'https://your-api.example.com',
  userId: currentUser.id,
  userEmail: currentUser.email,
  userName: currentUser.name,
};`
    },
    { type: 'h3', text: 'Runtime API' },
    { type: 'p', text: 'After the script loads, `window.NivaroPresenceClient` is available:' },
    {
      type: 'table',
      head: ['Method', 'Description'],
      rows: [
        ['ping()', 'Send an immediate ping (called automatically on interval).'],
        ['disconnect()', 'Remove this session from Redis immediately.'],
        [
          'setUser(id, email, name)',
          'Update the identity for the current session — use in SPAs after login.'
        ],
        ['trackView(prevDur)', 'Manually record a page view (called automatically on navigation).'],
        ['sessionId', 'The current session UUID (read-only).']
      ]
    },
    { type: 'h3', text: 'Timing configuration' },
    {
      type: 'p',
      text: 'Ping interval, server sweep interval, and session TTL are all configurable in Settings → Presence. The session TTL must be longer than the ping interval or sessions will expire between pings. Ping interval changes take effect when the script is next loaded (no server restart required).'
    },
    {
      type: 'note',
      text: 'User identity fields (userId, userEmail, userName) are client-asserted and cannot be verified for public tracker requests. Display them as "self-reported" rather than treating them as authoritative.'
    }
  ]
}

export const analyticsGuide: DocSection = {
  id: 'analytics-guide',
  label: 'Frontend Analytics',
  content: [
    { type: 'h1', id: 'analytics-guide', text: 'Frontend Analytics' },
    {
      type: 'p',
      text: 'The same tracker script that powers Presence also records page views into `nivaro_page_views`. No extra configuration is needed — page view tracking is active as soon as the script is embedded.'
    },
    { type: 'h3', text: 'What is tracked' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['pageUrl', 'Full URL of the page viewed.'],
        ['pageTitle', 'document.title at view time.'],
        ['referrer', 'document.referrer (empty on direct navigation).'],
        ['deviceType', 'desktop, tablet, or mobile (UA-sniffed).'],
        [
          'duration_seconds',
          'Time spent on the page. Recorded when the user navigates away or closes the tab.'
        ],
        ['session_id', 'Persistent session UUID stored in localStorage.'],
        [
          'user_email / user_name',
          'Client-asserted identity from the tracker config (self-reported).'
        ]
      ]
    },
    { type: 'h3', text: 'SPA navigation' },
    {
      type: 'p',
      text: 'The script hooks `history.pushState` and the `popstate` event so single-page app route changes are tracked automatically. Each navigation closes the previous view (recording its duration) and opens a new one.'
    },
    { type: 'h3', text: 'Analytics page' },
    { type: 'p', text: 'Navigate to Insights → Usage → Pages. The page shows:' },
    {
      type: 'table',
      head: ['Panel', 'Description'],
      rows: [
        ['Stat cards', 'Total views, unique sessions, and unique pages for the selected period.'],
        [
          'Views table',
          'Paginated list of individual page views with URL, identity, device, and duration.'
        ],
        ['Top pages', 'Bar chart of the most-visited URLs by view count for the selected period.']
      ]
    },
    { type: 'p', text: 'Period options: Today (1d), 7 Days, 30 Days.' },
    {
      type: 'note',
      text: 'Page view durations are written on navigation or tab close via `fetch + keepalive`. If the browser is force-killed the final duration may not be recorded.'
    }
  ]
}

export const externalApiSpecImportDoc: DocSection = {
  id: 'external-api-spec-import',
  label: 'Spec Import',
  content: [
    { type: 'h1', id: 'external-api-spec-import', text: 'External API — Spec Import' },
    {
      type: 'p',
      text: 'The spec import feature bulk-creates predefined endpoint templates from an OpenAPI 3.x or Swagger 2.0 JSON or YAML document. Use the "Import Spec" collapsible in the Endpoints tab of any External API record, or call the API directly.'
    },
    { type: 'h3', text: 'Format requirements' },
    {
      type: 'p',
      text: 'Both JSON and YAML are accepted. OpenAPI 3.x (root key `openapi`) and Swagger 2.0 (root key `swagger`) are both supported. Swagger 2.0 `basePath` is ignored — set `base_url` on the External API record. Endpoints are deduplicated by slug on each import.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'POST',
          '/api/external-apis/:id/import-spec',
          'Parse spec and bulk-create endpoint templates. Body: `{ spec: string | object }`. Returns `{ inserted, skipped, schema_id }`.'
        ],
        [
          'GET',
          '/api/external-apis/:id/schemas',
          'List imported schema records. Returns id, title, spec_version, endpoint_count, imported_at.'
        ],
        [
          'DELETE',
          '/api/external-apis/:id/schemas/:sid',
          'Remove a schema record (does not delete created templates).'
        ]
      ]
    },
    {
      type: 'pre',
      code: `const spec = await fetch('https://petstore3.swagger.io/api/v3/openapi.json').then(r => r.json())

await fetch('/api/external-apis/42/import-spec', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer <token>' },
  body: JSON.stringify({ spec }),
})
// { "inserted": 23, "skipped": 0, "schema_id": 7 }`
    },
    {
      type: 'note',
      text: 'All spec import routes require admin access. A string body is parsed as JSON or YAML automatically. An object body is used directly.'
    }
  ]
}
