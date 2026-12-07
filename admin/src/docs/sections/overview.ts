import type { DocSection } from '../types.js'

export const whatIsNivaro: DocSection = {
  id: 'what-is-nivaro',
  label: 'What is Nivaro?',
  content: [
    { type: 'h1', id: 'what-is-nivaro', text: 'What is Nivaro?' },
    {
      type: 'p',
      text: 'Nivaro is a headless CMS that provides a metadata registry on top of an existing MSSQL database, a clean RBAC permissions model, a React admin UI, and a plugin system for custom business logic extensions.'
    },
    {
      type: 'p',
      text: 'Nivaro includes a full schema editor — collections, fields, relations, and computed fields are configured through the admin UI at `/data-model` and stored in the `nivaro_`-prefixed metadata registry. The registry drives the permission-aware REST API, GraphQL schema, and admin interface automatically.'
    },
    {
      type: 'table',
      head: ['Feature', 'Implementation'],
      rows: [
        ['Collections/Fields UI', 'nivaro_collections + nivaro_fields metadata registry'],
        ['Roles / Permissions', 'RBAC via nivaro_roles + nivaro_policies'],
        ['Auth (OIDC)', 'openid-client with Microsoft OIDC (PKCE flow)'],
        ['Extensions', 'Plugin loader at api/extensions/'],
        ['Flows / Automation', 'In-process flow executor'],
        ['WebSockets / Real-time', 'Socket.io + Redis pub/sub adapter'],
        ['File Management', 'multer + local storage + nivaro_files'],
        ['Activity Log', 'nivaro_activity + nivaro_revisions'],
        ['Mail', 'nodemailer + LiquidJS templates (planned)'],
        ['Admin UI', 'React 19 + Vite + shadcn/ui']
      ]
    }
  ]
}

export const architecture: DocSection = {
  id: 'architecture',
  label: 'Architecture',
  content: [
    { type: 'h1', id: 'architecture', text: 'Architecture' },
    {
      type: 'p',
      text: 'Nivaro is a pnpm monorepo with two packages: `api` (Fastify, port 3055) and `admin` (React + Vite, port 3056 in dev). In production the admin is a static bundle served by a web server or CDN; in dev, Vite proxies `/api` requests to the Fastify process.'
    },
    {
      type: 'table',
      head: ['Layer', 'Technology'],
      rows: [
        ['API Framework', 'Fastify v5 — TypeScript-first plugin ecosystem'],
        [
          'Database',
          'Knex + MSSQL (tedious driver) — nivaro_ prefix tables alongside existing data'
        ],
        ['Sessions / Cache', 'Redis (ioredis) — sessions stored as sess:<id> keys'],
        ['Auth', 'openid-client PKCE flow — Microsoft OIDC'],
        ['Background jobs', 'In-process scheduler with a Redis leader lease; every run recorded'],
        ['WebSockets', 'Socket.io + @socket.io/redis-adapter'],
        ['Admin UI', 'React 19 + Vite 6 + shadcn/ui + Tanstack Query v5'],
        ['Linter / Formatter', 'Biome v2 — replaces ESLint + Prettier']
      ]
    },
    {
      type: 'pre',
      code: `nivaro/
├── api/src/
│   ├── index.ts          # Entry — migrations, server start
│   ├── server.ts         # Fastify instance + plugin registration
│   ├── config.ts         # Zod-validated env (loaded from .env)
│   ├── auth/             # OIDC + session helpers
│   ├── db/               # Knex instance + migrations
│   ├── extensions/       # Extension loader
│   ├── middleware/        # authenticate.ts (req.user, req.isAdmin)
│   ├── plugins/          # redis, cron, socketio
│   ├── routes/           # REST endpoints
│   └── services/         # Business logic (permissions, items, etc.)
└── admin/src/
    ├── App.tsx           # Router + AuthProvider
    ├── layouts/          # AppLayout (sidebar shell)
    ├── pages/            # One file per route
    └── lib/              # api.ts, auth.tsx, utils.ts`
    }
  ]
}

export const userDashboard: DocSection = {
  id: 'dashboard',
  label: 'Overview',
  content: [
    { type: 'h1', id: 'dashboard', text: 'Dashboard' },
    {
      type: 'p',
      text: 'The dashboard is the first screen after login. It shows live system health, key counts, and recent activity.'
    },
    { type: 'h3', text: 'System health bar' },
    {
      type: 'p',
      text: 'The colored indicator at the top right of the info panel reflects the state of both the database and Redis connections. It refreshes every 30 seconds automatically. If either service is unreachable the indicator turns amber and shows "System degraded."'
    },
    { type: 'h3', text: 'Stats cards' },
    {
      type: 'p',
      text: 'Counts for Collections, Users, Active Flows, and Extensions. These are live queries — no manual refresh needed.'
    },
    { type: 'h3', text: 'Recent activity' },
    {
      type: 'p',
      text: 'The last 10 entries from the `nivaro_activity` audit log, shown in reverse chronological order. Click any entry to see the related record.'
    }
  ]
}

export const userCollections: DocSection = {
  id: 'collections',
  label: 'Collections',
  content: [
    { type: 'h1', id: 'collections', text: 'Collections' },
    {
      type: 'p',
      text: 'The Collections page lists every table registered in the `nivaro_collections` metadata registry. Clicking a collection opens a paginated data browser for that table.'
    },
    { type: 'h3', text: 'Finding a collection' },
    {
      type: 'ul',
      items: [
        '**Filter** narrows by name or key and keeps the folders; matching folders open, empty ones drop out. A search with no match suggests near spellings, matches among hidden collections and link tables, and (admins) a link to create a collection.',
        '**Pinned** (for everyone) sits at the top: the collections an administrator chose for everyone to see first, in their order. You only see the ones you can open. It steps aside while you search or use filter chips — matches show in the results with their marks.',
        '**My favorites and Recent** come next. The star on a row adds the collection to your favorites — the same list as your sidebar Favorites, so it follows you between machines; Recent is what you opened from this page in this browser.',
        '**Views:** Folders · A–Z · Most used by you, plus Recently changed and Most records for administrators.',
        '**Filter chips:** Has records · Empty · Hidden · Link tables · Virtual · Singleton · Has pipeline · Has form (each with its count; they combine).',
        '**Folded away by default:** hidden collections (**Show hidden collections**) and link tables — tables that only connect two collections — which collect in their own collapsed "Link tables" section until you turn on **Show link tables**. The two never overlap: a link table counts as a link table even when it is also flagged hidden, so each switch (and its count, and the Hidden / Link tables chips) covers its own kind.',
        'Collections in no folder are listed together under **Not in a folder**, A–Z. Folder headers stay in view while you scroll, and wide screens get a **Jump to** list of folders.',
        "**Density:** compact or comfortable (shows each collection's note on a second line). Your view, density and show-toggles are remembered in this browser."
      ]
    },
    { type: 'h3', text: 'Administrators' },
    {
      type: 'ul',
      items: [
        'The Data Model is part of this page: the ✏ Edit icon on a row opens that collection\'s editor (Fields, Relations, Layout, Behavior, Rules, Imports, Settings — "Data Model → …" elsewhere in these docs means this editor). The Data model menu holds the entity diagram, relation graph, schema proposals, Design with AI and Describe the data model; New table creates a table; Unregistered tables and System tables sit, collapsed, at the bottom. `/data-model` redirects here.',
        'Each row shows its approximate record count and when the table last changed (since the database server last started), plus quiet badges: pipeline, forms, virtual, imports, link table.',
        "Hovering a collection's name opens a card with its first fields, what it points to and what uses it, its pipeline, forms and the last edit (90 days).",
        "The row's ⋯ menu opens records, a new tab, or the collection's Fields, Relations, Form layouts, Rules, Imports and Settings, adds it to your favorites, pins it for everyone, moves it to a folder or copies its key.",
        '**Pin for everyone:** the pin on a row (shown on hover; filled when pinned) or ⋯ → Pin for everyone puts the collection in the shared Pinned section. Reorder pins by dragging the handle (or focus it, press Space, use the arrow keys, Space again) or with ⋯ → Move up / Move down. Up to 24 pins per workspace; every change is written to the activity log. API: `GET /api/collection-pins` (signed in; only collections the caller may read, in order) and `PUT /api/collection-pins {collections: [...]}` (admin; the whole list in order, names that are not registered collections are dropped). Stored as configuration (`nivaro_extension_settings` row `nivaro-core` / `collection_pins`), so it travels with config promotion.',
        '**Select** lets you tick several collections and move them to a folder at once; **Arrange** turns on drag-and-drop ordering of folders and collections (off otherwise, so a stray drag never reorders).',
        '**Suggested folders** proposes a folder for collections in no folder when their names share a prefix with a folder or a collection already in one; Move or Dismiss.',
        "API: `GET /api/collections/overview-stats` (every collection's facts, cached 60 s) and `GET /api/collections/:collection/summary` (the hover card) — both admin only."
      ]
    },
    { type: 'h3', text: 'Browsing data' },
    {
      type: 'p',
      text: 'The collection browser displays up to 25 rows per page by default. Use the search box at the top to filter rows across all string and text fields. Clicking a row opens the item editor.'
    },
    { type: 'h3', text: 'Field metadata' },
    {
      type: 'p',
      text: 'Field display names, types, and visibility are controlled by entries in `nivaro_fields`. Hidden fields are not shown in the UI. Read-only fields are displayed but not editable. These are registered by an administrator — the UI has no schema editor.'
    },
    {
      type: 'note',
      text: 'Only tables registered in `nivaro_collections` are browsable. Business tables must be registered by an administrator using the collections API or a seed script.'
    }
  ]
}

export const userUsersRoles: DocSection = {
  id: 'users-roles',
  label: 'Users & Roles',
  content: [
    { type: 'h1', id: 'users-roles', text: 'Users & Roles' },
    { type: 'h2', id: 'users', text: 'Users' },
    {
      type: 'p',
      text: 'The Users page lists all Nivaro users. Users are created automatically on first Microsoft OIDC login, or manually by an administrator.'
    },
    {
      type: 'ul',
      items: [
        '**Status** — `active` users can log in. A `suspended` (or redacted) user is blocked at the authenticate middleware, and a Microsoft / SAML sign-in is refused at the callback: no session, a `login-refused` activity row, and the login page explains that the account is suspended.',
        '**Role** — each user has one role. Role assignment controls what collections and actions are permitted.',
        '**Admin access** — if the assigned role has `admin_access: true`, all permission checks are bypassed.'
      ]
    },
    { type: 'h2', id: 'roles', text: 'Roles & Permissions' },
    {
      type: 'p',
      text: 'Roles are defined in `nivaro_roles`. Each role has zero or more policies (in `nivaro_policies`) that grant access.'
    },
    {
      type: 'table',
      head: ['Policy field', 'Description'],
      rows: [
        ['collection', 'Table name the policy applies to, e.g. articles'],
        ['action', 'One of: read, create, update, delete'],
        ['fields', 'Optional JSON array of allowed field names. Null = all fields.']
      ]
    },
    {
      type: 'p',
      text: 'Policies are additive — a user with two policies granting read on different field sets gets the union of those fields.'
    },
    {
      type: 'warn',
      text: 'Deleting a role that has users assigned to it is blocked. Reassign users to another role first.'
    }
  ]
}

export const userFlows: DocSection = {
  id: 'flows',
  label: 'Flows',
  content: [
    { type: 'h1', id: 'flows', text: 'Flows' },
    {
      type: 'p',
      text: 'Flows are automated workflows. Each flow has a trigger (how it starts) and a sequence of operations (what it does).'
    },
    { type: 'h2', id: 'flow-triggers', text: 'Triggers' },
    {
      type: 'table',
      head: ['Trigger', 'Description'],
      rows: [
        [
          'manual',
          'Started by clicking "Run Flow" in the UI or calling POST /api/flows/:id/trigger'
        ],
        ['schedule', 'Runs on a cron schedule. Specify a cron expression in Trigger Options.'],
        ['webhook', 'Triggered by an incoming HTTP request (planned).'],
        [
          'workflow-transition',
          'Fires after any workflow/pipeline transition lands (manual or automatic). Payload carries collection, item, friendly_id, from/to state, owners and owner_emails.'
        ],
        [
          'staged-import-completed',
          'Fires after a staged (file → staging table → procedure) import run completes. Payload: run_id, import_key, definition_label, staging_table, procedure, row_count, duration_seconds, created_by. Filter with a Condition on import_key. A flow listed in the import definition\'s "After each run" runs there instead and is not fired twice.'
        ]
      ]
    },
    { type: 'h2', id: 'flow-operations', text: 'Operations' },
    {
      type: 'p',
      text: "Operations run in order of their position (top to bottom, left to right). Output from each operation is passed to the next as the flow's data payload."
    },
    {
      type: 'table',
      head: ['Type', 'Status', 'Description'],
      rows: [
        [
          'workflow-auto-sweep',
          '✅ Live',
          'Re-evaluates automatic (auto_trigger) transitions for the open workflow instances of a collection — options collection, states (comma-separated state keys, blank = all open), items (template or comma list of record ids — scopes the sweep to exactly those; an empty resolved list evaluates nothing), recalc_rollups (recompute stored rollups on the swept records before evaluating — defaults on when items is set), limit, result_key. Built for post-import flows: a raw-SQL import fires no record hooks, so this is what advances records whose conditions now pass. Output {evaluated, transitioned, items}.'
        ],
        [
          'log',
          '✅ Live',
          'Writes a structured line to the API server log (pino). Configure message and level in options.'
        ],
        [
          'webhook',
          '✅ Live',
          'HTTP fetch to an external URL. Configure url and method in options.'
        ],
        [
          'condition',
          '⚙️ Stub',
          'Branch on a condition expression (not yet implemented — resolves forward).'
        ],
        [
          'exec-script',
          '✅ Live',
          'Run a short JavaScript body against the flow data (`data`, `log`): change `data` or return a new object. Sandboxed, no network; see Script operations below. Off in Nivaro Cloud.'
        ],
        [
          'mail',
          '✅ Live',
          "Send an email (branded chrome, optional named template). `category` pins the recipients' notification-rules row; otherwise it is detected from the subject."
        ],
        [
          'notification',
          '✅ Live',
          'In-app notification through the recipient\'s notification rules (bell, live socket update, push). `category` pins the rules row; `always_inbox` (default on) keeps record mutes and "already viewing" from swallowing it.'
        ]
      ]
    },
    { type: 'h3', text: 'Configuring a log operation' },
    {
      type: 'p',
      text: 'Click the pencil icon on any operation row to open the options editor. For a log operation:'
    },
    {
      type: 'ul',
      items: [
        '**Message** — the text written to the server log. Defaults to the operation name if left blank.',
        '**Level** — `info`, `warn`, `error`, or `debug`. Log output appears in the API process stdout (visible in `pnpm dev:api`).'
      ]
    },
    { type: 'h3', id: 'flow-exec-script', text: 'Script operations (exec-script)' },
    {
      type: 'p',
      text: 'Options: `code` (the body of a function of `data` and `log`) and `timeout_ms` (default 5000, at most 30000). Return an object to replace the data, or change `data` and return nothing; a returned promise is awaited. Data crosses as JSON (dates stay dates; functions drop out). `log.info/warn/error/debug` and `console` write to the server log. The script has the language built-ins only: no `process`, `require`, `import()`, timers, `fetch`, `eval` or `new Function`. Call partners with a Webhook or External API operation instead.'
    },
    {
      type: 'ul',
      items: [
        '**Dedicated app** — the script runs in a short-lived child process of its own, never inside the API (a script context in the API process could reach the API itself). The script keeps `ArrayBuffer` and typed arrays. Its heap is capped by `FLOW_SCRIPT_MAX_MB` (default 256, 64–2048), at most `FLOW_SCRIPT_CONCURRENCY` steps run at once (default 2), and inside a container a step starts only when about `FLOW_SCRIPT_MAX_MB` + 96 MB is free under the container limit (it waits for that, as for a slot).',
        '**Hub shared deployment (0.3.215 or later)** — off unless the operator turns script steps on for the deployment (`FLOW_SCRIPTS_ON_SHARED=on`, Shared deployments → Flow script steps); off, the step rejects with "Script operations are off on this shared deployment". Turn it on only when every app on the deployment is trusted: network access is blocked in JavaScript, not by the operating system, so a script that breaks out of the sandbox could reach the network or other apps’ secrets. Node 25’s `--allow-net` will add a network check inside Node; like the rest of Node’s permission model it is a safeguard, not an operating-system boundary. When on, every step runs in a short-lived child process of its own: no file access, no child processes, an empty environment, no network, a lower CPU priority. The script has no `ArrayBuffer`, typed arrays or `WebAssembly` there (their memory sits outside the heap limit). Limits per deployment: `FLOW_SCRIPT_MEMORY_MB` (heap, default 64; the whole process may use 96 MB more before it is stopped), the step timeout, 8 MB of output, 200 log lines, `FLOW_SCRIPT_CONCURRENCY` steps at once per process (default 4) and `FLOW_SCRIPT_PER_APP` per app (default 2). A step waits at most `FLOW_SCRIPT_MAX_WAIT_MS` (default 30 s) for a slot, then fails ("Too many script steps are running for this app"). A step also starts only when the container has the memory for it (its limit minus what it uses must hold the step’s budget plus 256 MB), and waits for that like for a slot. Log lines arrive when the step ends. Starting the process adds about 80 ms of CPU to each step.',
        '**Nivaro Cloud** — refused: the step rejects with a message to use a Transform, Condition or Item operation.'
      ]
    },
    {
      type: 'p',
      text: 'Script steps run in a separate locked-down process on every deployment: no file access, no child processes, an empty environment and no network, at a lower CPU priority. Each step costs one process start, about 150 ms (about 80 ms of CPU and 50 MB of memory for the child while it runs). A step may return at most 8 MB of output and keep 200 log lines (4000 characters each); its log lines reach the server log when it ends. The step timeout counts from when the script starts, so a large input does not use it up. A step waits for a free slot and for memory, one deadline for both: up to 30 s on a shared deployment and up to 10 minutes on a dedicated app — but a flow that runs before a record is saved (a before-event flow that returns its payload) waits at most 10 s, then the save is refused with 503 `FLOW_SCRIPT_BUSY` ("This change was not saved: too many automation scripts are running right now. Try again in a moment.") and the record is not written. The same holds for a sub-flow it runs and waits for. A before-save flow that is refused may already have run steps in parallel branches (sent mail, written other records): keep side effects out of before-save flows.'
    },
    { type: 'h2', id: 'flow-silence', text: 'Flows that go quiet' },
    {
      type: 'p',
      text: "A condition that rejects still ends its run as a success, so a flow that has stopped **matching** looked exactly like one with nothing to do. Every run now records how many operations executed, whether anything beyond a condition ran, and which operation's reject branch ended it. `GET /flows/health` judges each active flow against its own history — the median gap between the days it matched over the last 90 — and reports **quiet** (still fires, nothing has matched for three times its usual gap, floor seven days), **stopped** (no run at all for that long: the trigger itself went silent), **young** (matched on fewer than three days — no cadence yet) or **ok**. The Flows list carries an amber `quiet Nd` / `stopped Nd` badge and the readiness check `flows-silent` runs the same verdicts."
    },
    { type: 'h2', id: 'flow-status', text: 'Status' },
    {
      type: 'p',
      text: 'Only `active` flows execute. Toggling a flow to `inactive` unregisters its cron job at once, on every process within about 5 seconds. Scheduled flows are registered again when the API restarts.'
    },
    { type: 'h2', id: 'flow-ai-build', text: 'Build with AI' },
    {
      type: 'p',
      text: 'Admins can draft a flow from plain prose: the "Build with AI" button on the Flows page opens a prompt bar — describe what you want ("when an order is created over $500, email the sales team and log it") and the AI drafts a flow with a trigger and wired-up operations, then opens it in the editor.'
    },
    {
      type: 'ul',
      items: [
        'The draft is always created inactive and named with an "(AI draft)" suffix — nothing runs until you have reviewed it and switched it on yourself.',
        'The AI knows your collection names and any custom operation types extensions have registered, and keeps drafts small (a handful of operations wired head-to-tail).',
        'If the AI cannot produce a valid flow from the prompt, nothing is created — rephrase and try again. Every successful draft is recorded in the activity log.'
      ]
    }
  ]
}

export const userFiles: DocSection = {
  id: 'files',
  label: 'Files',
  content: [
    { type: 'h1', id: 'files', text: 'Files' },
    {
      type: 'p',
      text: 'The file manager lets you upload, browse, and delete files. Uploaded files are stored on local disk and metadata is tracked in `nivaro_files`.'
    },
    {
      type: 'p',
      text: 'The Unused scope lists files nothing uses and that are older than 30 days: no foreign key points at them, and no file field, many-to-many file link, config JSON (pages, widgets, templates, settings), rich text or `*file*` column names them — the same check Config review uses. The scan is cached for five minutes; if any place a file can be named cannot be read, nothing is listed and the purge deletes nothing. "Delete all unused (N)" removes them 200 per click after an inline confirm — the count says how many remain — and the purge is activity-logged (files-orphans-purge). API: DELETE /api/files/usage/orphans?limit= (#38).'
    },
    {
      type: 'p',
      text: 'On a record form every file chip carries a "used in" glyph with a count. Opening it lists what carried that file on this record: the addendum that attached it, the integration push whose payload named it, the email it rode, and the layout that generated it (a PDF stamped generated_by_layout). A match on the file\'s uuid reads as certain; one found only by its download name — an email body or a push payload that spells out the filename — is marked "by name". A file nothing carried says so. API: POST /api/files/usage/on-record {collection, item, file_ids} (read permission on the record; 200 ids per call).'
    },
    {
      type: 'table',
      head: ['Endpoint', 'Description'],
      rows: [
        ['POST /api/files', 'Upload a file (multipart/form-data). Returns nivaro_files metadata.'],
        ['GET /api/files/:id/content', 'Serve the file with correct Content-Type.'],
        [
          'DELETE /api/files/:id',
          'Delete file from disk and remove metadata. 409 FILE_IN_USE when another record still points at the file (nothing is removed).'
        ]
      ]
    }
  ]
}

export const userExtensions: DocSection = {
  id: 'extensions',
  label: 'Extensions',
  content: [
    { type: 'h1', id: 'extensions', text: 'Extensions' },
    {
      type: 'p',
      text: "Extensions are Node.js plugins that extend Nivaro's behavior — custom routes, hooks, scheduled jobs, flow operations and more. The Extensions page shows all discovered plugins and their status."
    },
    {
      type: 'table',
      head: ['Status', 'Meaning'],
      rows: [
        ['loaded', 'Extension is registered and active.'],
        ['error', 'Extension was found but threw an error during registration.'],
        ['missing', 'Entry exists in config but the folder no longer exists on disk.']
      ]
    },
    {
      type: 'p',
      text: 'Use the toggle switch to enable or disable an extension without removing it. Disabled extensions have their hooks skipped and cron jobs paused. The enabled state persists across restarts via `api/extensions/.config.json`.'
    },
    {
      type: 'p',
      text: 'Click **Scan for new** to pick up any extensions added to `api/extensions/` since the server started, without restarting.'
    },
    {
      type: 'p',
      text: 'Missing extensions (folder deleted but config entry remains) can be removed by clicking the trash icon on the amber card.'
    },
    { type: 'h2', id: 'extension-settings', text: 'Extension settings' },
    {
      type: 'p',
      text: 'An extension declares admin-editable settings on its export (`settings: [{ key, label, type, default, description }]`) and reads them with `ctx.settings.get(key)`. Values live in the database, so they change without a redeploy, and a save is **in effect immediately** — the server busts the settings cache before it answers.'
    },
    {
      type: 'p',
      text: 'A declaration may also carry `validate(value)` (return a message to refuse the value — the settings sheet shows it on the field), `on_change(value)` (run the moment the value is saved, for an extension that caches its own configuration), and `production_expect` (the value production is expected to hold). The sheet notes under each key when it last changed, whether it validates or applies immediately, and whether it matches the production expectation.'
    },
    {
      type: 'p',
      text: 'Every changed key writes one activity row (`extension-settings-update`, `key: old → new`, secrets masked) — **Show change history** in the sheet lists them with who and when, and `GET /api/extensions/:id/settings/history` returns the same list.'
    },
    {
      type: 'p',
      text: 'The Go-Live Readiness scorecard carries a **Configuration › Extension settings match their production expectations** check: it warns, naming each key, while any setting with a `production_expect` holds a different value on this instance.'
    },
    { type: 'h2', id: 'extension-registry', text: 'Registry: what an extension registered' },
    {
      type: 'p',
      text: 'The layers icon on an extension row opens its registry — every hook (timing, collection, action), cron (expression, next run), flow operation and trigger, mail type, readiness and integrity check, notes source, bulk and item action, digest section and other registration it made when it loaded, plus its declared settings and observed capabilities. `GET /api/extensions/:id/registry` returns the same.'
    },
    { type: 'h2', id: 'extension-staged-builds', text: 'Staged builds' },
    {
      type: 'p',
      text: 'Drop a new build at `api/extensions/<id>.next` and the row shows **Staged build**. Promote validates the staged entry module (it must import cleanly and export the same `id`), swaps it into `api/extensions/<id>`, and keeps the previous build at `api/extensions/<id>.prev`; **Roll back** reverses the swap and parks the promoted build at `.next` again. The running process keeps serving the build it loaded — hooks and crons cannot be torn down mid-flight — so either action takes effect on the **next restart**. Parked `.next` / `.prev` folders are never loaded as extensions of their own. Both actions are activity-logged.'
    },
    { type: 'h2', id: 'extension-registry-versions', text: 'Registry versions' },
    {
      type: 'p',
      text: 'After every load the API fingerprints what each extension registered — hooks, crons, flow operations and triggers, mail types, readiness and integrity checks, bulk and item actions, digest sections, settings keys — and stores it as a **registry version**. A boot that registers the same set touches the version (last seen, boot count); a different set becomes a new version. The registry sheet lists them newest first with what each one added or removed against the one before, so "when did this check appear?" is a lookup. Volatile facts (next run, paused, staged builds) never mint a version. API: `GET /extensions/:id/registry/history`.'
    },
    { type: 'h2', id: 'extension-settings-compare', text: 'Settings across environments' },
    {
      type: 'p',
      text: "Environments → **Extension settings across environments** lays one extension's settings side by side: this instance beside every registered API component, probed server-side with the component's own token (secrets compare as set / unset). Rows whose values differ are tinted; a value that departs from `production_expect` reads amber. A column header says why a component has no values: **no token** (none stored), **token rejected** (the component answered 401/403 — the stored token was rotated or revoked; paste a current one, preferably a named API key rather than a personal token), **not there** (the extension is not loaded or declares no settings) or **unreachable** (network failure or another error). Hover the label for the exact reason. A component whose base URL points back at the API serving the page (its own host, `PUBLIC_URL`, `ADMIN_URL`, or localhost on its own port) is not probed again: **This instance** already shows those values and is labelled with that component's environment. A localhost component on any other port is skipped too, since from a server localhost is that server, not a developer's machine. Both are listed under the table as *Not compared*."
    }
  ]
}

export const userSettings: DocSection = {
  id: 'settings',
  label: 'Settings',
  content: [
    { type: 'h1', id: 'settings', text: 'Settings' },
    {
      type: 'p',
      text: 'App-wide settings stored in the `nivaro_settings` singleton row (always id = 1). All fields are configurable via **Settings** in the admin sidebar. Changes take effect immediately unless noted.'
    },
    { type: 'h3', text: 'Project' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['project_name', 'Name shown in the browser tab and sidebar logo area.'],
        [
          'project_description',
          'Short subtitle shown under the logo when the sidebar is expanded.'
        ],
        ['project_url', 'Public URL of the application (used in emails, notifications, etc.).'],
        ['project_color', 'Accent hex color used in the sidebar and UI highlights.'],
        ['default_language', 'Locale string, e.g. en-US.']
      ]
    },
    { type: 'h3', text: 'Microsoft' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['teams_webhook_url', 'Incoming webhook URL — in-app notifications are also posted here.'],
        [
          'ad_group_role_map',
          'JSON array of { ad_group_id, role_id } mappings. First match wins on OIDC login.'
        ]
      ]
    },
    { type: 'h3', text: 'AI Features' },
    {
      type: 'table',
      head: ['Field', 'Default', 'Description'],
      rows: [
        [
          'anthropic_api_key',
          '—',
          'Anthropic API key. Masked on GET. Falls back to ANTHROPIC_API_KEY env var.'
        ],
        [
          'ai_model',
          'claude-haiku-4-5-20251001',
          'Model used for all AI generate and summarize requests.'
        ],
        ['ai_max_tokens_generate', '500', 'Token budget for /ai/generate.'],
        ['ai_max_tokens_summarize', '200', 'Token budget for /ai/summarize.'],
        [
          'ai_provider',
          'anthropic',
          "'anthropic' = Anthropic's API with the key above; 'gateway' = a model gateway reached with OAuth client-credentials (the fields below)."
        ],
        [
          'ai_gateway_base_url',
          '—',
          'Gateway root URL; the wire format decides the path appended.'
        ],
        [
          'ai_gateway_token_url',
          '—',
          'OAuth client-credentials endpoint (query string allowed). Client id and secret ride as X-Client-Id / X-Client-Secret headers.'
        ],
        ['ai_gateway_client_id', '—', 'Sent as X-Client-Id.'],
        [
          'ai_gateway_client_secret',
          '—',
          'Sent as X-Client-Secret. Masked on GET; a re-submitted mask keeps the stored value. Per-instance overrides apply.'
        ],
        [
          'ai_gateway_format',
          'openai',
          "'openai' posts to <base>/openai/v1/chat/completions (translated from and to the Anthropic Messages shape, tools included); 'anthropic' uses <base>/anthropic natively."
        ],
        [
          'ai_gateway_model',
          '—',
          'Model id as the gateway knows it (e.g. claude-4-5-haiku). Replaces the model on every AI call while the gateway is active. POST /ai/test round-trips one prompt.'
        ],
        [
          'ai_gateway_chat_model',
          '—',
          'Gateway model id for Ask AI and the chat bot only (the multi-step tool loop). Blank = ai_gateway_model. Lets a stronger model answer questions while the one-shot features stay on a cheap one.'
        ],
        [
          'ai_prompt_caching',
          'on',
          'Marks the stable prefix of every AI call with cache_control so tool loops and chats re-read it from the provider cache: system prompt, tool definitions and the conversation so far on Anthropic directly or an Anthropic-native gateway; the system prompt (which covers the tools) on the OpenAI-compatible format, where the marker rides as a content part. Prompts under the model minimum (1,024 tokens; 4,096 on Haiku 4.5) never cache. POST /ai/test repeats a padded prompt and reports the tokens read back.'
        ],
        [
          'AI Analytics (page)',
          '/ai',
          'Every model call through the provider is logged to nivaro_ai_calls (feature, person, model, tokens, list-price cost, latency, capped request/response, 30-day retention). GET /ai/analytics + /ai/calls (admin); the page itself reads /ai/call-log/* (filters, summary, CSV, readable call, conversation; see AI usage & call log).'
        ],
        [
          'ai_chat_guide',
          '—',
          "Free text appended to the Ask AI system prompt: how this instance's data hangs together (which collection bridges two others, what human ids look like, everyday names for fields). The model cannot infer a deployment's domain from column names alone."
        ]
      ]
    },
    { type: 'h3', text: 'Presence Tracking' },
    {
      type: 'table',
      head: ['Field', 'Default', 'Description'],
      rows: [
        [
          'presence_session_ttl',
          '20',
          'Redis TTL (seconds) for a session after the last ping. Must exceed the ping interval.'
        ],
        [
          'presence_sweep_interval',
          '8000',
          'How often (ms) the server pushes the current session list to the admin presence page.'
        ],
        [
          'presence_ping_interval',
          '10000',
          'How often (ms) the embedded tracker script pings the server. Takes effect on next script load.'
        ]
      ]
    },
    { type: 'h3', text: 'SLA' },
    {
      type: 'table',
      head: ['Field', 'Default', 'Description'],
      rows: [
        [
          'sla_business_day_start',
          '9',
          'Start of the business day (24h hour, inclusive) for business-hours SLA calculations.'
        ],
        [
          'sla_business_day_end',
          '17',
          'End of the business day (24h hour, exclusive) for business-hours SLA calculations.'
        ],
        [
          'sla_business_days',
          '1,2,3,4,5',
          'Comma-separated day numbers (0=Sun … 6=Sat) treated as working days.'
        ]
      ]
    },
    { type: 'h3', text: 'Content' },
    {
      type: 'table',
      head: ['Field', 'Default', 'Description'],
      rows: [
        [
          'file_max_size_mb',
          '50',
          'Max file upload size in MB. Read at server startup — requires restart after change.'
        ],
        ['collection_page_size', '25', 'Default rows per page in the collection browser.'],
        [
          'activity_retention_days',
          'null',
          'Delete activity log entries older than N days. Null = keep forever. Purge runs daily.'
        ],
        [
          'revision_retention_count',
          'null',
          'Keep only the most recent N revisions per record. Null = keep all. Purge runs daily.'
        ]
      ]
    }
  ]
}

export const userActivity: DocSection = {
  id: 'activity',
  label: 'Activity Log',
  content: [
    { type: 'h1', id: 'activity', text: 'Activity Log' },
    {
      type: 'p',
      text: 'Every create, update, delete, workflow move, sign-in, export and configuration change is recorded in `nivaro_activity` (per collection, as its audit level allows). For item writes a `nivaro_revisions` row keeps the full snapshot and the changed fields, so a record can be put back to any point.'
    },
    { type: 'h2', id: 'activity-sentences', text: 'Entries read as sentences' },
    {
      type: 'p',
      text: 'The Activity page, an entry\'s detail page and the record history show each entry as one sentence: "Pat moved PO 4471 from Draft to Approved", "Rob changed Vendor on Workflow 85607", "Sam deleted 3 invoices". Actions without their own wording read from the action\'s words ("cancelled the layout schedule"); anything else falls back to a readable title.'
    },
    {
      type: 'ul',
      items: [
        '**Labels, not ids**: records are named by their label, read as the person looking. A record they cannot see reads "a record you can\'t see". People are named by their directory name, choices by their label, and dates show in the reader\'s own time zone.',
        '**Link rows say what they link**: a row of a link table (a many-to-many junction) is never "Projects Region 4821". The sentence reads "added Region North to Project P-1042", and the Record column, the entry drawer and the CSV read "Region North on Project P-1042" (or "Project P-1042 · Region" when the linked value is not known) and open that project. A parent the reader cannot see stays "a project record" and opens nothing.',
        '**Child rows say what they join**: a record whose display template reaches through links (`{{asset.name}} -> {{order_line.order.number}}`) is named by that template, each linked value read as the person looking. A value they cannot see is left out, never hinted at. A child table with no template and nothing else to show is named by the first two records it links to ("Pump 7 · PO-4471 · Line 2"). Give such a collection a display template to choose the wording.',
        '**Bursts fold**: one bulk action, import run, flow run, scheduled job tick, batch request or AI-assistant (MCP) request reads as one line ("Pat updated 40 workflows: Status → On Hold") that opens to its records. Older entries fold when the same person did the same thing to the same collection within 60 seconds.',
        '**Who really did it**: an administrator viewing as someone reads "Rob as Pat"; an API key, an assistant ("Claude for Pat"), an import, a flow or a scheduled job is named instead of a bare id or "System".',
        '**Why, on the entry**: the change reason, the note left on a workflow move and a linked approval decision show under the sentence.'
      ]
    },
    { type: 'h2', id: 'activity-table', text: 'Table view' },
    {
      type: 'p',
      text: 'The Log tab shows the same entries as a **Timeline** (the sentences) or a **Table** (Activity → Log → Table, `?view=table`). The filters carry over when you switch. The table keeps everything in the address bar: filters, sort, page and the open entry, so any view is a link.'
    },
    {
      type: 'ul',
      items: [
        '**Columns**: When, Who (with what they acted as: View-as, API key, AI assistant, import, flow, scheduled job, system), Action, Collection, Record, Fields changed, Source (the app, an API key, a token, an assistant, background work, an integration) and Request (the request id, linked to its Request story). Collection, Fields changed, Source and Request can be hidden from the Columns menu. Density and columns are remembered per browser.',
        '**Sort** by When, Who, Action, Collection or Record. The sort runs on the server. With no dates set, a sort other than When reads the last 7 days and says so.',
        '**Filter chips**: dates (presets or a From/To), Person (several), Actor, Action, Collection, Source, Field changed, Record and Can be undone. Each chip lists its values with how many entries each has, counted over the other filters (the last 7 days when no dates are set). Actor, Source, Field changed and Can be undone are not served by an index: with no dates they read the last 30 days and say so. The search box above the chips is the same natural-language search as the Timeline.',
        '**Runs fold**: a bulk change, import, flow run, job tick or assistant request shows as one row with its size (×40). The arrow opens the rest of the run; **Runs folded** switches to one row per entry. Clicking a field name in a row filters to entries that changed that field.',
        '**Saved views** and **CSV** work as on the Timeline. CSV exports the filtered set as the audit CSV: big exports run in the background with progress in the Jobs tray.',
        '**Keyboard**: Tab reaches the rows, the arrow keys move between them, Enter opens one, → and ← open and close a run.'
      ]
    },
    { type: 'h2', id: 'activity-entry-detail', text: 'One entry, to the last leaf' },
    {
      type: 'p',
      text: 'A row opens a side drawer. It shows the sentence, **every field it changed** from the old value to the new one, the person (role, email, Their activity, Open profile) and how the entry came in (address, browser). It also shows the request that wrote it (route, answer, time taken, a link to its Request story) and the other entries that request wrote. You can also see the record’s entry just before and just after, with a link to all of that record’s entries, and the other entries of the same run. The record as it was saved and Undo, where Undo exists, are there too. Link values read as the record they point to, as you may see it. Nothing shows as JSON unless you choose **View raw**. ‹ › step through the page’s rows.'
    },
    { type: 'h2', id: 'activity-api', text: 'API' },
    {
      type: 'ul',
      items: [
        '`GET /api/activity/table` (administrators): `?<filters>&sort=when|-when|action|collection|item|user&limit=(≤200)&offset=&fold=1|0&group_key=`. It returns `{data, total, has_more, limit, offset, sort, window_from?}`. Each row is a `GET /api/activity` row plus `source`, `fields_changed` (every changed field name), `group_count` (the run’s size when folded) and `request` ({request_id, chain_id, method, path, status, latency_ms, at}, from the request log, which keeps 14 days). `total` counts entries; `has_more` drives Next.',
        '`GET /api/activity/table/facets?<filters>` (administrators): `{facets: {action, collection, user, actor_kind, source}, from, defaulted}`. Each list is counted over the other filters.',
        '`GET /api/activity/:id/detail` (administrators): `{entry, changes: [{field, from, to, hidden?, no_previous?}], revision, snapshot, person, related: {same_request, same_group: {count, rows}, before, after, on_record}}`. Secret fields are withheld.',
        'Filters, on every activity list (`GET /api/activity`, the table, saved views, the audit CSV): `user`, `users`, `action`, `exclude_actions`, `collection`, `item`, `range` | `from` / `to`, `q`, `actor_kind` (person, view_as, api_key, mcp, import, flow, cron, system), `source` (app, api_key, token, mcp, background, integration, other), `field`, `undoable=1`, `records_only=1`. `field` matches a top-level key of the edit’s changes, never a value. A non-administrator may use `field` only with `collection` set and only for fields their role can read in each of those collections (else 400 `FIELD_FILTER_NEEDS_COLLECTION` / 403 `FIELD_NOT_READABLE`).',
        'People are always named: an account deleted since reads “<name> (deleted user)” to administrators and “Deleted user” to others; a redacted one reads “Redacted person”; placeholder and service accounts say what they are.',
        "`GET /api/activity` (administrators): each row also carries `actor` ({kind, id, name, on_behalf_of}; kind = person, view_as, api_key, mcp, import, flow, cron or system), `group_key`, `changes` (an update's changed fields) and `why` ({reason, note, approval}). `?group_key=` lists one burst.",
        '`POST /api/activity/labels` (anyone signed in): `{refs: [{collection, id}], users: [ids], fields: [{collection, field}], collections: []}` returns record labels read as the caller (`null` = they cannot see it), people, and collection, field and choice labels.'
      ]
    },
    {
      type: 'note',
      text: 'Host apps render entries with `ActivityEntry` / `ActivityFeed` and `useActivityLabels` from @nivaro/shared (re-exported by @nivaro/react); `renderActivitySentence(entry, labels)` is the plain-text form, also used on the server for email digests.'
    }
  ]
}
