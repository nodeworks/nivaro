# Nivaro

Headless CMS — Fastify REST + GraphQL API, React admin UI, TypeScript SDK, and a single-image Docker release.

[Website](https://nivaro.dev) · [SDK on npm](https://www.npmjs.com/package/@nivaro/sdk) · [Docker Hub](https://hub.docker.com/r/nodeworks/nivaro)

---

## Features

- **RBAC** — roles, policies, per-field permissions, workspace isolation
- **Microsoft OIDC** — PKCE login, AD group sync
- **Workflow Engine** — state machine with role-gated transitions, history
- **Pipeline / Owner Matrix** — multi-dimensional ownership per workflow state; edit the whole matrix in Excel (download, upload, review the changes per step, apply)
- **Special Permissions** — named abilities ("Create PUB Request") defined by extensions or made by admins, granted to roles and switched on or off per person (person beats role, optional end date), usable in any role list, shown to the browser through `/auth/me`, every change in the activity log
- **Queues** — cross-collection worklists unioning pipeline ownership, Tasks, and Approvals; stat strip, scope tabs, Table/Kanban/Workload views, transition-on-drop, claim/release, SLA-filtered sources, per-owner WIP limits, Socket.io live-refresh, digest subscriptions, embeddable widget
- **GraphQL API + Subscriptions** — auto-built from metadata registry; subscriptions over WebSocket or Server-Sent Events (with Last-Event-ID resume), and `@live` queries that re-run as the subscriber when a write touches what they read
- **Real-time** — Socket.io + Redis adapter (notifications, item events)
- **Extension System** — drop a folder into `api/extensions/`, no restart needed
- **Flow Extension API** — extensions register custom operation types and trigger types; appear in the flow editor with schema-driven config UI
- **External API Flow Operation** — call any configured External API or custom URL from a flow, with SSRF protection
- **Environment Refresh** — copy production over staging or development (or staging over development) from Environments → Runbooks while the target keeps its own external APIs, mail, keys, switches and test accounts; a dry-run plan first, a safety pass after every copy, roll back within 24 hours
- **Background Jobs** — scheduled jobs, backfills and remediations run in-process, recorded with outcome and history; one process fires scheduled jobs (Redis lease) so replicas never double-run them
- **AI Features** — field generation and record summarization via Claude, fill a new record from a document (SOW, quote, spreadsheet → fields, lines, schedule, reviewed before save)
- **AI Assistants (MCP)** — ChatGPT, Claude (claude.ai, Desktop, Code), Codex and Cursor work with your data through a hosted MCP endpoint (`/api/mcp`, sign-in via OAuth or an API key) or the `@nivaro/mcp` npm server; the assistant acts as you, under your permissions
- **Nivaro Hub** — manage many apps from one place (adopt an existing app, read its status and deploy history, promote and roll back its environments through GitLab, keep database servers and databases, and create a new app with its databases, GitLab deploy repository, first deploy and first administrator; off unless `HUB=on`)
- **Hub Docker driver and agent** — deploy, restart and remove a Nivaro app as a Docker swarm stack through a small agent that alone holds the Docker socket (`deploy/hub-agent`; extensions as images, allow-listed stack settings, manual or wildcard DNS; Hub mode only)
- **Deployment modes** — self-hosted, Nivaro Cloud, and Hub shared deployments (`HUB_SHARED_DEPLOYMENT`: one process serving many apps from a Hub-supplied list, with per-app scheduled jobs); see Deployment modes in the docs
- **Shared deployments and moves** — the Hub runs one process that serves many apps (per-app database, key, files, migrations and origin; docker or registered mode), upgrades it, places new environments on it, and moves an environment between a dedicated stack and a shared deployment in either direction with maintenance, file copy, rollback and resume (Hub mode only)
- **Hub backups, refreshes and rehearsals** — per environment: scheduled copy-only SQL Server backups with retention and verify (a DBA checklist and the last backup seen elsewhere), files backups the app copies to a folder or an S3 bucket, restore drills into a scratch database with time-to-restore, refreshing a lower environment from a higher one while it keeps its own settings (never production, 24 h rollback), and rehearsing a move onto a shared deployment without touching the live app (Hub mode only)
- **Hub config promotion** — move an app's flows, payload templates, managed procedures, roles and settings from one environment to another over its links: rows matched by name or key and every reference remapped (never an id), a field-by-field plan the target works out, typed confirm on production, freezes, deploy windows, the pre-deploy checklist and open moves honoured, never a secret or anything the target keeps for itself, and an undo of the newest promotion that puts back exactly the rows it wrote (Hub mode only)
- **Hub app templates and assistant tools** — keep App Blueprints on the Hub and install one into a new app when it is created; MCP tools that read the Hub's apps, status, fleet and deploy history and plan (never run) a promotion, move or shared upgrade, linking to the page where a person starts it (Hub mode only)
- **Sign-in via the Hub** — the Hub is an OpenID provider for its apps: sign in once with Microsoft, open every app without another round trip, an app switcher, and automatic fallback to direct Microsoft sign-in with a break-glass `?direct=1` link (per app, off by default)
- **Hub operations** — issues and crashes of every app in one list, grouped by signature ("the same bug in 3 apps"); an inventory of every secret the Hub holds (fingerprints and age, never values) with rotation schedules, reminders, one-click rotation through the existing paths and a check after each rotation; volume storage health per Docker driver (80 % / 90 % warnings to admins and app owners) and stored files per environment (Hub mode only)
- **Hub people and app owners** — a people directory across every app (who signed in where, live account + role per app), "Offboard everywhere" (suspends the person in every app, never deletes, and refuses their Hub sign-in at once), app owners who promote, restart and apply on non-production environments without being Hub admins, and phone push for deploy outcomes (Hub mode only)
- **Hub scaling** — per role (web, realtime, importer, exporter) replica counts and CPU / memory limits for Docker stacks and shared deployments, by hand or by autoscaling rules on CPU, memory, requests, p95 answer time, heavy reads and import / export queues (cooldowns, hysteresis, schedule windows), checked against each database server's connection limit; the worker stays at one, SQLite apps at one process, realtime drains one process at a time (Hub mode, agent 0.2.4)
- **Mobile app support** — the Nivaro phone app signs in through the OAuth server (device tokens, per-phone sign-out, `/api/app-info`) and gets push alerts through the Nivaro push relay; Settings → Mobile app has the QR code and Connect push
- **Dashboards & KPI Builder** — drag-and-drop widget grid
- **Audit Log & Revisions** — full snapshot + delta per mutation; the Activity log as a timeline of sentences or a sortable, filterable table (counted filter chips, folded bulk runs, CSV) where each entry opens to every field old → new, the request that wrote it and its neighbours; the Overview's Today figures open to the records, people, failed runs and issues behind them
- **Bulk Actions** — delete, field update, workflow transition across selections
- **Comments & Mentions** — per-record threaded comments with @mention notifications
- **Submission Forms** — public-facing forms with token auth, rate limiting, password protection
- **Field Watches & Subscriptions** — granular change notifications
- **Data Import Queue** — CSV import with live progress via Socket.io
- **Duplicate Warnings** — a new record whose name already exists shows the likely copies under the field before saving (exact and near matches, judged as the person); import previews count rows that would create a copy; optionally block exact copies per collection
- **SLA Tracking** — business-hours elapsed time, warning/breach alerts
- **Alert Engine** — threshold-based alerts with cooldown + in-app/email delivery
- **Rollup Computed Fields** — aggregate (sum/count/avg/min/max) of related items; recursive tree rollups via CTE
- **User Delegation** — out-of-office delegation with expiry; pipeline engine substitutes delegate as owner
- **Field Rules** — per-collection cascading defaults: when field A = X, auto-set field B = Y; applied on save and real-time in the item editor
- **Dynamic Attributes (EAV)** — define custom attributes per collection at runtime without migrations; stored in `nivaro_attribute_definitions` + `nivaro_attribute_values`
- **Multi-Workspace** — collections and roles scoped per workspace
- **Partner Chat & Presence** — partner people (e.g. vendors on a portal) chat with the staff who work with them in outside rooms (DMs, groups, an organisation team room), see who is online, and get live updates; who they may reach comes from admins switched "Visible to …", team-room staff and an extension hook; rooms go read-only when access ends, and every outside room shows in the logged compliance view
- **Partner Calls & Screen Share** — huddles, screen sharing and screen clips between staff and partner people in outside rooms, always on a separate public media server (Settings → Huddles → Outside rooms), SFU + relay only, never peer to peer or the internal server; partners ring and join through value-free frames and a REST doorway, and lose the call within a minute of losing access
- **Partner Insights** — page timings, crash reports, session replays and page views from partner front ends, stamped with the person's organisation at write time: an admin Insights tab per partner workspace and a Traffic Map lens, plus Team insights for an organisation's own admins (people, activity, page speed, crashes, extension figures)
- **Custom Queries** — named, parameterized SQL endpoints with caching
- **External API Configs** — managed credentials, live test panel, OpenAPI/Swagger spec import to bulk-create endpoint templates
- **Tree & Hierarchy** — any collection can be tree-enabled; recursive CTE queries, tree browser, drag-to-reparent, breadcrumb navigation
- **Org Chart View** — tree collections render as a zoomable, collapsible org chart with click-to-open node cards
- **Reorder Siblings** — drag handle in tree view persists sibling sort order (order_field-backed)
- **Breadcrumb Path Column** — opt-in materialized `path`/`depth` columns per tree collection; `LIKE '/x/%'` subtree queries, one-click rebuild
- **Inherited Field Values** — mark fields inheritable and tree descendants resolve them from the nearest ancestor, with Inherited/Overridden chips in the editor
- **Tree Permissions** — subtree-scoped role rules (allow/deny per action) that restrict reads, updates, and deletes below a node
- **At-Risk Flagging** — per-collection risk rules with cross-field `{{field}}` expressions; red/amber row highlighting and an "At risk" filter chip
- **Queue SLA Timers** — live green/amber/red SLA countdown column in the collection browser for workflow-bound items
- **Create in a step** — one create call (GraphQL `start_state`, REST `$start_state`) starts a record's pipeline in a later step; administrators and roles the binding allows, refused before anything is written
- **Conditional Branching** — pipeline transitions carry field conditions; only matching paths are offered and the server revalidates on execute
- **Multi-collection Hierarchy** — define named trees spanning multiple collections, one per level, linked by FK columns; each level keeps its own independent schema, workflows, and RBAC
- **Test Suite** — Playwright E2E with WCAG accessibility checks (axe-core), Vitest API integration tests, and Vitest + Testing Library admin unit tests
- **Reports, Schema Snapshots, Computed Fields**
- **Data Export** — export any collection to CSV, JSON, or Excel with filters and field selection
- **Draft / Publish States** — per-collection draft/review/published workflow with submit-for-review action
- **Content Scheduling** — queue field updates, workflow transitions, and publish actions to execute at a future time
- **Conditional Field Visibility** — show/hide fields based on other field values, evaluated in real time
- **Field Locking Rules** — make fields read-only when record conditions are met; enforced in UI and server-side
- **Field Dependencies and Cascading Values** — changing one field clears or recalculates dependent fields automatically
- **Remote Option Sources** — dropdown fields load options from External APIs at runtime
- **Computed Default Values** — formula-based defaults evaluated on create (TODAY(), CONCAT(), UPPER(), etc.)
- **Field Validation Rules** — custom validation beyond required/type: min/max length, regex, unique, email, url, date ranges
- **Cross-Record Defaults** — copy field values from a related record when creating a new item
- **Duplicate / Clone Item** — single-call deep clone with optional field overrides
- **Rollback to Revision** — restore any item to a previous revision snapshot from the revision history panel
- **Polymorphic Relations (M2A) Builder** — relate a field to items from multiple collections via a junction table
- **Virtual Collections** — SQL-view-backed read-only collections; validate SQL and query via API
- **Collection Layouts** — multiple named field-group layouts per collection; one active layout drives ItemEdit, others accessible via SDK
- **Layout Editor** — visual form designer on the real record form: manual Save with an Autosave switch, undo and conflict replay; preview as a record, role, workflow state or device; live checks, health scores and coverage; AI tools (build a form from words, a picture or a process document, write rules, wording, persona tests); templates and a section library; named versions, scheduled changes and changes across every form; presence, owners, watching and preview links for comments
- **Layout Editor** — "which form does each record get?" overview in plain words, Test a record, and a drag-and-drop editor on the real record form (inspector, form settings, autosave with undo, history, conflict-safe saves); admins can also edit a record's form in place from any record page
- **Field Groups / Tabs** — organise fields into collapsible sections or named tabs in the item editor
- **Repeater Fields** — ordered arrays of structured sub-objects stored as JSON, with schema-driven sub-forms
- **Rich Text / WYSIWYG Field Type** — ProseMirror/TipTap portable JSON content stored in standard text columns
- **Field Change History Graph** — sparkline of a field's values over all revisions; hover for timestamp and author
- **Collection Presets** — one-click starter kits for Blog, CRM, Project Tracker, and Event Manager
- **Multi-Language Field Values (i18n)** — per-locale values for translatable fields via field-translations API
- **Record Templates** — save and apply named sets of field defaults when creating new items
- **Line Items / BOM Field Type** — ordered child rows stored as proper table rows; supports rollup aggregation and reusable templates
- **% Complete Field Type** — integer field with progress bar UI; colour-coded thresholds in browser and editor
- **Addendum / Amendment Records** — formal amendment records with draft/submitted/approved/rejected lifecycle, cost and timeline impact tracking, and immutable change order log
- **Multi-Database Support** — MSSQL, PostgreSQL, or MySQL via `DB_CLIENT`; optional read replica routing (`DB_READ_HOST`)
- **Two-Factor Authentication** — self-service TOTP enrolment with QR code; enforced at login
- **SAML 2.0 SSO** — env-configured service provider with enforced signed responses and assertions
- **Named API Keys** — `nvk_` scoped tokens with expiry, IP allowlist, and per-key rate limits; sha256-hashed at rest
- **SCIM 2.0 Provisioning** — automatic user provisioning/deprovisioning from Azure AD / Okta
- **Field Encryption at Rest** — per-field AES-256-GCM, transparent to the API and admin UI
- **Row-Level Workspace Isolation** — optional `workspace_id` column scopes item rows per workspace
- **Usage Quotas & Workspace Templates** — per-workspace limits with usage meters; snapshot a workspace and replay it into new ones
- **Developer Tooling** — schema → TypeScript codegen, OpenAPI 3.1, Postman/Bruno exports, in-browser SDK playground
- **Webhook Reliability** — per-delivery log with retry, event replay, HMAC-signed payloads, and a dead letter queue
- **Rate Limiting** — Redis-backed fixed window with `X-RateLimit-*` headers
- **CDC Event Stream** — admin SSE stream of every item mutation
- **GraphQL Persisted Queries** — execute by id or Apollo-style APQ hash
- **Flow Versioning & Environment Sync** — flow snapshots with restore; non-destructive schema promotion between environments
- **Live Schema Migrations** — safe column type changes (TRY_CAST-validated) and field renames from the Data Model
- **Extension Marketplace** — one-click extension installs from a configurable registry (SSRF-guarded)
- **Cloud Storage** — S3 / Cloudflare R2 / Azure Blob adapters, presigned uploads, CDN URLs
- **Image Transformations** — on-the-fly resize/crop/format/quality via sharp, cached
- **File Expiry & PDF Generation** — auto-pruned temporary files; Liquid-templated PDF rendering per record
- **ERP Submission Tracking & Sync Jobs** — push-status lifecycle per record; bi-directional scheduled syncs with conflict strategies and a no-code API connector
- **Integration Obligations** — a ledger of every message a partner should have received, the written reason behind every skip, and a nightly reconcile sweep that catches the sends that never fired at all
- **Partner Payload Templates** — every JSON body sent to a partner is a named, versioned template edited in the admin: a field-map editor (value sources, transforms, fallbacks, locked read-back keys) or Liquid code mode, draft → publish with a before/after diff, preview and "check recent records" against real data, and masked body secrets injected only at send time
- **Integrations Console** — a ranked "what's broken" list with snooze/dismiss/retry/rerun and per-row drill-down, per-partner health cards with full request/response call logs, an events feed, staged-import staleness monitoring, and opt-in real-time or daily-summary alerts, all built on an extensible signal registry any integration can register against
- **GitLab Issue Sync** — off by default, self-hosted only: send issue-log entries, support tickets and any record to GitLab (manual, by rule with a safe suggest mode and live preview, or from Flows), with two-way status, comments, labels, priority and lanes, similar items joining one GitLab issue instead of duplicating, and a retrying outbox so nothing is lost when GitLab is down
- **Parallel Workflow Branches** — split/join with auto-join when all branches complete
- **Cross-Collection Triggers** — rule-driven writes into other collections with `{{field}}` templates and a recursion guard
- **Tasks & Approval Chains** — per-record tasks for a person or a team (claim to pick up), due dates and priority, plain-sentence history, reminders and overdue escalation, close-by-condition (`done_when`), tasks that follow their record through delete/restore/merge, flow/rule/webhook/Ask AI/GraphQL hooks; sequential sign-off with a decision log
- **Support Requests** — people raise requests about a record or for general help; administrators work them from a desk (pick up, reply, close) with request types, team routing and a full history
- **Item Locking & Presence** — soft edit locks with heartbeat; live viewer indicators
- **Notifications Center & SMS/Push Channels** — full inbox page; Twilio SMS delivery; Slack/Teams Adaptive Card actions with signed Approve/Reject buttons
- **Notification defaults by role, "Why?" and "What changed"** — admins set starting notification rules per role (people's own rules win where they set them); every notification explains the path that sent it and the rule that picked each channel; record-change notifications show the changed fields old → new, read as the reader
- **Delivery analytics** — notifications and email over any window: channel outcomes, email failure reasons, read and acted rates, time to read, floods and never-read people, breakdowns by category, sender, reason and role; every number opens the exact rows behind it, down to one notification or one email
- **Teams Bot** — Microsoft Teams as a delivery channel and a place to ask: opt-in notification cards with Approve/Reject/transition/Acknowledge buttons, DM and channel questions answered with the asker's own access, people matched by Entra object id
- **Connected Mailboxes** — Nivaro reads a Microsoft 365 shared inbox every five minutes, read-only (never marks, moves or deletes), as a one-time delegated sign-in (Mail.Read.Shared) or the app's own permission (Mail.Read); extensions get each new message once via `ctx.mailboxes.onMessage`, with lazy attachments and the raw .eml; Check access shows Microsoft's exact refusal; admins told once when a mailbox stops being readable
- **Global Search (Cmd+K)** — command palette across collections, pages, and actions
- **Saved Views** — named filter/sort/column sets, private, shared, or role-scoped
- **AI Import Mapping & Query Builder** — Claude-suggested CSV column mapping; natural-language → filter DSL
- **Semantic Search** — vector search via Voyage AI (or local fallback) over collection content
- **Page Builder** — low-code internal pages from table/KPI/markdown/iframe widgets, published at `/p/:slug`
- **Rule & Formula Builders** — structured condition/action editor and token-chip formula editor with raw toggles
- **API Analytics & Health Dashboard** — p50/p95 latency, error rates, and live subsystem health
- **Traffic Map** — live flow map of API traffic by caller, lane, data store and partner: rewind, per-entity cost and error drill-downs, an investigation stack that opens any event's request, trace, record, job or flow run by exact id (with replay, compare, explain, share and saved notebooks), actions from a node (alerts, caller controls, circuit breakers, blast radius, telling affected people, timed debug windows and temporary caches), shareable and scheduled snapshots and compare views, learned baselines that judge every node against its normal, optional per-minute history with timelapse and what-if capacity, security and session checks, real-user browser/device breakdowns, and extension lenses
- **Database Tuning** — a propose-only loop over the platform's own workload: nightly observers find missing and unused indexes, slow procedures, rollups worth storing and queries worth caching; each candidate is proven first (hypothetical index plans, a twin-procedure A/B/B/A replay of recorded calls with identical rows, cost and freshness models) and listed ranked by time saved; an admin applies one in two clicks, it is watched for a week and rolled back automatically if it regresses
- **App-managed procedures** — the stored procedures Nivaro deploys have one writer: import procedures via their import definition, all others via config (full text plus version history, create / edit / adopt / drop / restore on the Procedures page); promote carries changes and drops to other environments, and SQL checks, tuning and scripts respect the owner
- **Data Quality & Issue Log** — per-collection quality rules with run history; central operational issue triage
- **Orphan Finder** — Data Integrity tab that finds rows whose links point at records that no longer exist (missing link targets, children without a parent, link-table rows with a side gone, removed files): a time-boxed background sweep over every link the schema really has, then previewed, logged repairs through the normal save path
- **Sign-in Troubleshooter** — on someone's people page (Admin tools) an admin sees 30 days of that person's sign-in attempts with a plain reason per failure (suspended here, disabled in Microsoft, another organisation's account, access policy, stale sign-in page, blocked cookie, provider down…), what to do and who can fix it, plus their account checks, last sign-in, sessions and phones
- **Slow Screens per Person** — on someone's people page (and on support tickets about slowness) an admin sees that person's slowest pages over 7 or 30 days: median and p95 load time, how often, browser and screen size, the slowest calls behind each page and a replay of a slow visit when one was recorded
- **Privacy & Retention Policies** — configurable inactivity-based user redaction/deletion with dry-run preview, cron scheduling, PII field selection, exclusion lists, and full run audit log; redacted users automatically excluded from all pickers
- **AI Content Validation** — natural-language rules per collection, soft warn or hard block (server-enforced 422)
- **AI Duplicate Detection** — embedding-based similarity check with pre-create warning panel and tunable threshold
- **Anomaly Detection Alerts** — statistical (stddev) detection mode on alert definitions; notifications carry z-scores and optional Claude explanations
- **Digest Emails** — per-subscription Instant/Daily/Weekly delivery; daily 08:00 and Monday weekly digest crons
- **Security alerts** — administrators are notified (category Security alerts, mutable per person) when someone's role or administrator rights change, a role's permissions change, an API key is created or widened, one caller is refused access over and over, or an administrator signs in from a new location; bursts arrive as one alert, each kind can be switched off on Security & privacy
- **Row-Level Security** — per-policy row filters with `$CURRENT_USER` / `$CURRENT_ROLE` tokens; enforced for read/update/delete everywhere the items service runs
- **Zero-Downtime Migrations** — advisory-locked startup migrations for multi-replica deploys plus graceful SIGTERM drain
- **Headless E-Commerce Primitives** — `ecommerce` preset with products, orders, inventory ledger, and a pre-wired low-stock alert
- **Embeddable Widget SDK** — token-gated public list/form widgets via a one-line script tag; XSS-safe, no iframes
- **Zapier / Make Integration** — REST-hook triggers, create/update actions, and discovery endpoints under `/api/zapier`, authenticated with `nvk_` API keys
- **Public API Docs Site** — static `www/api-reference.html` explorer regenerated from any instance via `pnpm docs:api`
- **AI Actions with Approval Gates** — the chat proposes bulk updates or record creation; you approve or reject a preview card, nothing executes on its own
- **Record Timeline** — one chronological feed per record: changes, transitions, comments, tasks, addendums
- **Record Share Links** — expiring read-only record views for external parties, rendered through your layouts
- **Predictive SLA** — flags records whose time-in-state exceeds the historical 80th percentile, before hard SLA thresholds trip
- **Live Presence** — viewer avatars and "who's editing this field" indicators on records
- **App Blueprints** — export/install schema + workflows + layouts + queues + rules as one artifact
- **Calendar & Gantt Views** — any collection with date fields gets month-grid and timeline views
- **Ask Your Data** — permission-checked AI chat over your collections (aggregate, query, semantic search) with a visible tool trace
- **Ask AI history & sharing** — every conversation kept per person (search, pins, resume, retention), personal "remember that…" notes, share with colleagues or post to chat (answers re-checked against each reader's access), branch from an edited question, CSV/Excel export re-run as you, Table · Chart · List format switch
- **Scheduled Reports** — PDF snapshots of collections or queues emailed on a cron
- **Pipeline Simulator** — dry-run any record: owners per state, transition availability with reasons, SLA arming
- **Layout-Backed Public Forms** — multi-step public forms with sections, visibility rules, and select choices from your layouts
- **Provider-Agnostic SSO** — any OIDC issuer plus SAML 2.0, discovery-driven login page
- **Admin i18n** — translated admin shell (EN/ES/DE/FR) with an incremental extraction pattern
- **Operations Tooling** — automatic error tracking into the issue log, logical backup export, content promotion between instances, file usage/orphan tracking, permission simulator, and an interactive data-model ERD
- **AI-Generated Dashboards** — ask the chat for a dashboard; approve a widget-by-widget preview and it builds the real thing
- **Browser Push Notifications & Phone Alerts** — native web push (VAPID, zero-setup keys) so notifications reach you with the tab closed; phone apps built with Expo register for the same alerts (`/api/push/phones`)
- **Record Graph Explorer** — radial map of any record's relation neighborhood, click to explore hop by hop
- **Pipeline Flow Map & Replay** — Sankey of transition volumes (send-backs in red) and a time-lapse of backlog moving through states
- **Wallboard & Pulse** — chrome-free TV dashboard rotating across queues, and a live activity stream with per-minute pulse
- **Voice on Ask AI** — dictate questions and have answers read back
- **AI Knowledge** — Ask AI answers "how do I…" from the in-app docs (quoted and linked), a shared glossary of business terms (hover definitions on labels and in answers), per-collection data guides, AI-drafted glossary/guide suggestions an admin accepts, and a docs-gaps report of what the docs could not answer
- **Trash & Restore** — every deleted record is restorable for 30 days with its original id
- **Time-Travel Restore** — scrub a slider through a record's history and restore to any point
- **Merge Records** — fold duplicates into one: pick each field from any record (or combine long text / tags, or type a new value), keep one record and send the others to the trash, move lines, links, files, comments and tasks to the kept record; judged as the person (locks, partner ids), with a 24-hour undo. From a list selection, a record's ⋯ menu or the duplicate warning; per-collection "Allow merging" switch
- **Spreadsheet Mode** — Excel-grade editable grid: keyboard nav, range select, paste blocks, fill down
- **Schema Graph** — force-directed live map of your whole schema, sized by rows, heat-mapped by writes
- **Live Presence Map** — see who's on which admin page in real time
- **Built-in Bug Reporter** — one click files screenshot + console tail into the issue log
- **Public Dashboard Links** — token URLs render live read-only dashboards to anyone
- **Report Studio** — drag-and-drop widget reports (KPI/bar/line/donut/table) over any collection with live preview, sharing, JSON import/export, daily/weekly email subscriptions, and hourly threshold alerts with fire-once/resolve semantics
- **Session Replay** — opt-in rrweb screen recording of admin sessions, inputs masked, watch like video (7-day retention)
- **Help Videos** — authors record screen tutorials in the browser, cut, speed up, annotate, zoom, blur and caption them in a visual editor, and publish; viewers watch from a library, from a Videos button on the screen each one explains, and from My Work when a video is required for their role (versions, view tracking, server-rendered MP4)
- **Journey Trail** — session-by-session page breadcrumbs with time-on-page per user (admin-only, 30-day retention)
- **Back to the exact list** — opening a record from a list, queue or search and going back returns to the same view, filters, search, sort, page and scroll; the crumb names it ("Workflows · My open · page 3")
- **Recently edited by me** — a personal list of the records you created, edited, moved or commented on, newest first across collections, each saying what you did, read with your own access
- **Import Templates** — file-to-form import with declarative mapping
- **Full SDK Coverage** — ~175 typed SDK commands spanning every feature area, explorable in the in-browser SDK playground
- **Team Chat: huddles & clips** — start a huddle from any room, record screen clips to share in a thread, custom emoji, drafts that follow you across devices, an outbox that retries unsent messages, and long rooms that load by window
- **Huddles: calls, scheduling and large huddles** — ring people from a direct message, schedule a huddle with reminders and a calendar file, hold notifications while you talk, and move big huddles onto a self-hosted media server
- **Infrastructure insight** — an admin page over your Docker hosts: stacks and rolling updates, health flaps, swarm, secrets, volumes, images, proxy routes, resources, GitLab, host patches, reboot survivability and log growth, read-only, plus Ask AI and MCP tools
- **Let AI do it** — on a task or support ticket, AI proposes the work as a plan you approve before anything changes
- **MCP live & console** — assistants subscribe to live record updates, call this instance's own named tools, and an MCP console shows connections and agent activity
- **Ask AI research & drafts** — long questions run in the background and notify when ready, sessions can be shared, answers can start a dashboard draft, and cheaper models handle routine questions (cost routing)
- **AI spend & model watch** — spend, forecast and the bill by feature, prompt cost per question, tool reliability, and a model catalogue that flags retired or changed models
- **Chaos engineering** — time-boxed fault drills (database, Redis, partners, storage, clock, browser, socket) with steady-state checks, auto-abort, a Stop all button, game days, a results report and CI drills; refused in cloud mode and on production unless enabled
- **Realtime delivery** — one socket per browser (SharedWorker), a delivery SLO with a health view, and chaos drills that prove clients recover from drops
- **Faster reads** — ETag/304 on config and list reads, cached totals, keyset paging, hover prefetch, and slow reads that run in the background and report progress
- **Personal Field Defaults** — opt a field in on a form and each person saves their own starting value (per parent context, e.g. per zone); new records open pre-filled with an undoable pill; manage under Profile → My defaults, admins can set them for others
- **Layout Editor extras** — staged edits until you save, A/B tests between two forms, merge two forms, phone versions, freeze edits, row groups, soft-required fields, display formulas, and form-shaped spreadsheets
- **Product analytics** — searches that found nothing, dead and rage clicks, support-request trends, first-open and acted-on rates, and cumulative flow for pipelines

---

## Stack

| Layer | Choice |
|---|---|
| API | Fastify v5 (TypeScript) |
| Database | Knex + MSSQL (tedious) |
| Auth | openid-client PKCE — Microsoft OIDC |
| Sessions | Redis (ioredis) + @fastify/session |
| Real-time | Socket.io + @socket.io/redis-adapter |
| Jobs | In-process scheduler (croner) with a Redis leader lease; every run recorded in `nivaro_job_runs` |
| Admin UI | React 19 + Vite 6 + shadcn/ui (Tailwind v3) |
| SDK | `@nivaro/sdk` — ESM, fully typed |
| MCP | `@nivaro/mcp` — stdio server on npm; the same tools hosted at `/api/mcp` (Streamable HTTP + OAuth 2.1) |
| Linter | Biome v2 |
| Packages | pnpm v11 workspaces |

---

## Development

### Requirements

- Node.js 22+
- pnpm 11+
- Redis (local or via Docker)
- MSSQL database

### Setup

```bash
cp .env.example .env
# fill in DB_*, OIDC_*, SESSION_SECRET

pnpm install
pnpm migrate
pnpm dev
# API → http://localhost:3055
# Admin → http://localhost:3056
```

`pnpm dev` starts Redis (Docker), the API and the admin, attaching to any that are already running.

### Full stack via Docker

```bash
pnpm dev:docker        # build + start all containers
pnpm dev:docker:down   # stop and remove
```

### Commands

| Command | Description |
|---|---|
| `pnpm dev` | Redis + API (:3055) + admin (:3056) |
| `pnpm dev:api` | API only |
| `pnpm dev:admin` | Admin UI only |
| `pnpm dev:redis` | Redis in Docker on :6379 |
| `pnpm dev:docker` | Full stack via Docker Compose |
| `pnpm dev:www` | Static www site via browser-sync on :3057 |
| `pnpm build` | Compile API (tsc) + build admin (vite) |
| `pnpm migrate` | Run pending DB migrations |
| `pnpm migrate:rollback` | Roll back last migration batch |
| `pnpm check` | Biome lint + format check |
| `pnpm check:fix` | Auto-fix formatting and lint |

---

## Releasing

All three release flows use **git tags** to trigger GitHub Actions.

### App image (`@app-*` → Docker Hub)

```bash
pnpm release patch     # bumps package.json, tags @app-x.x.x, pushes
pnpm release minor
pnpm release 2.3.0     # exact version
```

GitHub Actions builds `Dockerfile.release` and pushes to Docker Hub:

```
nodeworks/nivaro:2.3.0        nodeworks/nivaro:2.3.0-slim
nodeworks/nivaro:latest       nodeworks/nivaro:latest-slim
```

Both images are multi-arch and signed with cosign (keyless, GitHub OIDC).

### SDK (`@sdk-*` → npm)

```bash
pnpm sdk:release patch
pnpm sdk:release minor
pnpm sdk:release 1.7.0
```

Tags `@sdk-x.x.x` → GitHub Actions publishes `@nivaro/sdk` to npm.

### MCP server (`@mcp-*` → npm)

```bash
pnpm mcp:release patch
```

Tags `@mcp-x.x.x` → GitHub Actions publishes `@nivaro/mcp` to npm. The release chain runs it whenever `packages/mcp` changed (after the SDK, whose version the publish pins). The hosted `/api/mcp` endpoint ships with the app image.

### Website (`@www-*` → Vercel)

```bash
pnpm www:release patch
```

Tags `@www-x.x.x` → GitHub Actions deploys `www/` to Vercel.

---

## Using the Release Image

```bash
docker pull nodeworks/nivaro:latest
```

Minimal `docker-compose.yml` for a consumer project:

```yaml
services:
  nivaro:
    image: nodeworks/nivaro:latest
    ports:
      - "3055:3055"
    env_file: .env
    environment:
      REDIS_URL: redis://redis:6379
    volumes:
      - ./extensions:/app/api/extensions
      - uploads:/app/uploads
    depends_on:
      redis:
        condition: service_healthy

  redis:
    image: redis:7-alpine
    command: redis-server --appendonly yes
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

volumes:
  uploads:
  redis_data:
```

See `examples/my-project/` for a full working example with a custom extension.

The image starts as root and steps down to uid 1000 (`node`) under tini, has a HEALTHCHECK on
`/api/version`, sizes the Node heap to 75% of the container memory limit
(`NIVARO_HEAP_FROM_CGROUP=off` to opt out) and writes only `/app/uploads`, `/app/work` and `/tmp`,
so a read-only root filesystem works. An uploads volume an older (root) image filled keeps working:
the API then stays root and logs the one-time fix (`chown -R 1000:1000`). The `-slim` image has no Chromium
or ffmpeg: point `RENDER_URL` + `RENDER_TOKEN` at a full process to make PDFs and convert videos.
Verify a pulled image:

```bash
cosign verify nodeworks/nivaro@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/nodeworks/nivaro/.github/workflows/docker-hub.yml@refs/tags/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

---

## SDK

```bash
npm install @nivaro/sdk
```

```typescript
import { createNivaro, readItems, createItem, _eq, desc } from '@nivaro/sdk'

const nivaro = createNivaro('https://your-nivaro-host', { token: 'your-static-token' })

// List items with filter + sort
const { data, total } = await nivaro.request(
  readItems('projects', {
    filter: { status: _eq('active') },
    sort: [desc('created_at')],
    limit: 25,
  })
)

// GraphQL
const result = await nivaro.graphql(`
  query {
    projects(filter: { status: { _eq: "active" } }) { id name }
    projects_metadata(filter: { status: { _eq: "active" } }) { total }
  }
`)

// Realtime
import { createRealtime } from '@nivaro/sdk'
const rt = createRealtime()
rt.connect('https://your-nivaro-host', 'your-token')
const unsub = rt.subscribe('projects', { event: 'update' }, (data) => console.log(data))
```

Full SDK docs: [npmjs.com/package/@nivaro/sdk](https://www.npmjs.com/package/@nivaro/sdk)

---

## Extensions

Drop a folder into `api/extensions/<name>/` with a compiled `index.js`. The loader auto-discovers it on startup — no restart needed for new extensions in dev.

```
api/extensions/
└── my-extension/
    ├── src/index.ts
    ├── index.js         ← compiled output (loaded by Nivaro)
    ├── package.json
    └── tsconfig.json
```

```typescript
// src/index.ts
import type { FastifyInstance } from 'fastify'
import type { Knex } from 'knex'

interface ExtensionContext {
  app: FastifyInstance
  database: Knex
  logger: FastifyInstance['log']
  hooks: {
    before(collection: string | '*', action: string | '*', fn: (...args: unknown[]) => unknown): void
    after(collection: string | '*', action: string | '*', fn: (...args: unknown[]) => unknown): void
  }
  cron: {
    schedule(id: string, expression: string, fn: () => void | Promise<void>): void
  }
  callExternalApi(nameOrId: string | number, options?: Record<string, unknown>): Promise<unknown>
  flows: {
    registerOperation(type: string, definition: Record<string, unknown>): void
    registerTrigger(type: string, definition: Record<string, unknown>): void
    emit(type: string, payload: Record<string, unknown>): Promise<void>
  }
}

export default {
  id: 'my-extension',
  async register({ app, database, logger, hooks, cron, callExternalApi }: ExtensionContext) {
    // Custom route
    app.register(async (f) => {
      f.get('/my-route', async () => ({ ok: true }))
    }, { prefix: '/api' })

    // Hook into mutations
    hooks.after('projects', 'create', async ({ item }) => {
      logger.info({ item }, 'project created')
    })

    // Scheduled job
    cron.schedule('daily-cleanup', '0 2 * * *', async () => {
      await database('my_temp_table').where('created_at', '<', new Date()).delete()
    })
  },
}
```

See `examples/my-project/extensions/` for examples including `example-socketio`, `example-ui-plugin`, and `example-flows` (demonstrating the flows API).

---

## Environment variables

Key variables — see `.env.example` for the full list.

| Variable | Description |
|---|---|
| `DB_HOST` / `DB_DATABASE` | MSSQL connection |
| `DB_ENCRYPT=true` | Required for Azure SQL / most cloud MSSQL |
| `DB_TRUST_SERVER_CERT=true` | Accept a self-signed SQL Server certificate. It affects the database connection only. |
| `NODE_EXTRA_CA_CERTS` | Path to a PEM file with your corporate CA, so outbound TLS (SQL Server, OIDC, partner APIs, SMTP, AI) trusts it. |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` | **Avoid.** It turns off certificate checks for every outbound connection the API makes (sign-in, partner APIs, mail, AI), not only the database. Use `DB_TRUST_SERVER_CERT` or `NODE_EXTRA_CA_CERTS` instead; set it only on a throwaway local setup. |
| `REDIS_URL` | e.g. `redis://localhost:6379` |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | Microsoft OIDC |
| `OIDC_REDIRECT_URI` | e.g. `http://localhost:3055/api/auth/callback` |
| `SESSION_SECRET` | 32+ character random string |
| `COOKIE_SECURE=false` | Must be `false` for plain HTTP (Docker default) |
| `PUBLIC_URL` | e.g. `http://localhost:3055` |
| `ANTHROPIC_API_KEY` | Optional — enables AI features |

---

## License

MIT — see [LICENSE](LICENSE).
