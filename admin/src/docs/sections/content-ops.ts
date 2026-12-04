import type { DocSection } from '../types.js'

export const contentOpsDraftPublish: DocSection = {
  id: 'content-ops-draft-publish',
  label: 'Draft / Publish',
  content: [
    { type: 'h1', id: 'content-ops-draft-publish', text: 'Draft / Publish Workflow' },
    {
      type: 'p',
      text: 'Collections can opt into a draft/publish model that adds a virtual `_status` column (draft, review, published) to every item. The status is enforced at the API layer — it is not stored as a separate database column but is tracked in the `nivaro_draft_publish_state` table keyed by collection + item ID.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Enable draft/publish from Collections → ✏ Edit on the collection → Content tab → "Draft / Publish" toggle. Once enabled, the item editor header shows the current status badge plus status actions (Submit for review, Publish, Unpublish) — day-to-day publishing happens entirely from there. The API below is the programmatic equivalent.'
    },
    { type: 'h3', text: 'Enabling via API' },
    {
      type: 'pre',
      code: `PATCH /api/draft-publish/:collection/config
Authorization: Bearer <admin-token>

{ "enabled": true }

// Response:
{ "data": { "collection": "articles", "draft_publish_enabled": true } }`
    },
    { type: 'h3', text: 'Item status' },
    {
      type: 'table',
      head: ['Status', 'Description'],
      rows: [
        [
          'draft',
          'Work in progress — not visible to public API consumers unless they explicitly include draft items.'
        ],
        [
          'review',
          'Submitted for editorial review. Cannot be edited without transitioning back to draft.'
        ],
        ['published', 'Live. Included in default list/read responses for authenticated users.']
      ]
    },
    { type: 'h3', text: 'Actions' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/draft-publish/:collection/config',
          'Get draft/publish config for the collection.'
        ],
        [
          'PATCH',
          '/api/draft-publish/:collection/config',
          'Enable or disable draft/publish. Body: { enabled }.'
        ],
        ['POST', '/api/draft-publish/:collection/:id/publish', 'Transition item to published.'],
        ['POST', '/api/draft-publish/:collection/:id/unpublish', 'Revert published item to draft.'],
        ['POST', '/api/draft-publish/:collection/:id/submit-review', 'Submit draft for review.']
      ]
    },
    {
      type: 'note',
      text: "Cloning an item (POST /items/:collection/:id/clone) automatically sets _status=draft on the new copy regardless of the source item's status."
    }
  ]
}

export const contentOpsScheduledChanges: DocSection = {
  id: 'content-ops-scheduled-changes',
  label: 'Content Scheduling',
  content: [
    { type: 'h1', id: 'content-ops-scheduled-changes', text: 'Content Scheduling' },
    {
      type: 'p',
      text: 'Scheduled changes let you queue a field update, workflow transition, or publish/unpublish action to execute at a future date and time. Changes are stored in `nivaro_scheduled_changes` with a `pending` status and apply by themselves at scheduled_at (the `scheduled-changes-apply` job, every minute, as the person who scheduled them — see Big Saves, Totals & Scheduled Changes). Administrators can still apply one early with POST /:id/execute or the Execute button.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'On any item edit page, the Schedule button in the header opens a dialog to queue a change for that record — pick the change type, the values, and the date/time. All pending and past changes across collections are managed on the /deadlines/scheduled page, where each change can be edited, cancelled, or executed immediately.'
    },
    { type: 'h3', text: 'Creating a scheduled change via API' },
    {
      type: 'pre',
      code: `POST /api/scheduled-changes
Authorization: Bearer <admin-token>

{
  "collection": "articles",
  "item_id": "uuid-or-int",
  "scheduled_at": "2026-01-15T09:00:00Z",
  "change_type": "field_update",       // field_update | workflow_transition | publish | unpublish
  "payload": {
    "field": "status",
    "value": "live"
  }
}

// Response:
{ "data": { "id": "uuid", "status": "pending", ... } }`
    },
    { type: 'h3', text: 'Status lifecycle' },
    {
      type: 'table',
      head: ['Status', 'Description'],
      rows: [
        ['pending', 'Queued — awaiting execution time.'],
        ['executed', 'Successfully applied.'],
        ['failed', 'Execution error — check the error_message field.'],
        ['cancelled', 'Manually cancelled before execution.']
      ]
    },
    { type: 'h3', text: 'Endpoints' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/scheduled-changes',
          'List all scheduled changes. ?collection= ?item_id= ?status= filters.'
        ],
        ['POST', '/api/scheduled-changes', 'Create a new scheduled change.'],
        ['GET', '/api/scheduled-changes/:id', 'Single scheduled change.'],
        ['PATCH', '/api/scheduled-changes/:id', 'Update scheduled_at or payload (pending only).'],
        ['DELETE', '/api/scheduled-changes/:id', 'Cancel and delete a pending change.'],
        [
          'POST',
          '/api/scheduled-changes/:id/execute',
          'Manually execute a pending change immediately.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Pending changes do not run on their own yet: execute them via POST /:id/execute, which works regardless of the scheduled time.'
    }
  ]
}

export const contentOpsDataExport: DocSection = {
  id: 'content-ops-export',
  label: 'Data Export',
  content: [
    { type: 'h1', id: 'content-ops-export', text: 'Data Export' },
    {
      type: 'p',
      text: 'Any collection can be exported to CSV, JSON, or XLSX via a single POST endpoint. All active filters, sort, and field selections are respected. The export bypasses pagination and returns the full result set.'
    },
    { type: 'h3', text: 'Exporting from the admin UI' },
    {
      type: 'p',
      text: 'In the collection browser, the Export popover in the toolbar exports exactly what you see: the current filters, sort, and visible columns carry over, and you pick the format (CSV, JSON, or XLSX) before downloading. The endpoint below is the programmatic path for scripts and integrations.'
    },
    { type: 'h3', text: 'Export endpoint' },
    {
      type: 'pre',
      code: `POST /api/content-export/:collection
Authorization: Bearer <token>
Content-Type: application/json

{
  "format": "csv",          // csv | json | xlsx
  "fields": ["id", "title", "status", "created_at"],  // omit for all fields
  "filter": {               // optional — same filter DSL as items API
    "status": { "_eq": "active" }
  },
  "sort": ["-created_at"]   // optional sort array
}

// Response headers for csv/xlsx:
Content-Disposition: attachment; filename="articles_2026-06-09.csv"
Content-Type: text/csv

// Response for json format:
{ "data": [...] }`
    },
    {
      type: 'note',
      text: "Export respects the current user's RBAC field permissions. Fields the user cannot read are excluded from the export regardless of what is specified in the fields array."
    },
    { type: 'h3', text: 'Background (async) exports' },
    {
      type: 'p',
      text: 'Big exports are never waited on. The app’s own Export buttons ask first: an export of more than 5,000 rows (`EXPORT_BACKGROUND_ROWS`), or one that usually takes longer than `BACKGROUND_RUN_SLOW_MS`, runs as a background job instead of one long request; a small one still downloads at once. The job runs exactly the build the direct download runs — same columns, labels, filters and formats, read as you (your permissions, row filters and User Scopes) — on the background connection pool, page by page. While it runs, the Jobs tray shows “Exporting Workflows · 12,400 of 86,000 rows” with Cancel. When it is done, the tab that started it downloads the file, the tray keeps a Download chip, and you get “Your export is ready” with the link. The file is saved as a private file: only you and administrators can open it. Each person runs at most 5 background exports or slow reads at once (export limit `background_per_person`); not available while viewing as someone.'
    },
    { type: 'h3', text: 'Streamed files and the export worker' },
    {
      type: 'p',
      text: 'Files built on the server — `GET /items/:collection/export` (CSV, JSON), content export, export presets (CSV, XLSX) and the audit report’s CSV — are streamed: rows are read a page (1,000) at a time and written to a temp file as they go, never held together, so memory stays flat however big the export is. A direct download is streamed from that file; a background export uploads it as your private file. XLSX files use a streaming writer; a sheet holds at most 1,048,576 rows including its header and the export continues on `Export 2`, `Export 3`, … with the header repeated. Rows are read in id order by keyset (`id` after the last one read) when the export is in its default order and the collection is a table keyed by an integer `id`, so a long export neither re-reads earlier rows nor skips or repeats rows that change while it runs; views, virtual collections, text ids and any other sort page by offset. Temp files live under `EXPORT_WORK_DIR` (default `<tmp>/nivaro-exports`), in one sub-directory per process (`p-<instance>`), and are always removed — on success, on errors, on Cancel and when the caller leaves; the sub-directory of a process that is gone is swept with whatever it left, and loose files a day old every hour. One export’s files together (the file and its working copy) stop at `max_file_mb`. In cloud mode each tenant also holds at most `EXPORT_TENANT_WORK_DIR_MAX_MB` (default 2,048) of a process’s work dir. While the work dir holds more than `EXPORT_WORK_DIR_MAX_MB` (default 10,240) a new export is refused with 409 `EXPORT_DISK_BUSY` (“try again shortly”), and a running one stops with the same error when the disk fills while it writes.'
    },
    {
      type: 'p',
      text: 'On a self-hosted deployment, and app by app on a Hub shared deployment, background exports started from a person’s own signed-in session run on an export worker, not on the web process that answered the click (an export started with an API key, an OAuth/MCP connection, run-as-key or View-as always runs where it started, so the key’s scopes and restrictions bind it exactly as before). The export worker is the exporter process (`NIVARO_ROLE=exporter`: it runs background exports only, ticks no scheduled jobs, runs no migrations and answers only `/api/version`, `/api/ready`, `/api/health` and `/api/metrics`); while no exporter runs, the importer (`NIVARO_ROLE=importer`) takes exports too, then the cron worker, then a single all-in-one process. `EXPORT_WORKER=on` makes any process a drainer, `EXPORT_WORKER=off` none. The export is saved as a description (what kind, the collection or preset, the query, filters, fields and format captured when it started, the workspace and who started it), handed over through Redis, and the worker rebuilds it — reading the person again exactly as a request would, so it exports only what they may see at that moment; someone who can no longer sign in gets no file. Progress, Cancel, the Jobs tray, the Download chip and “Your export is ready” work the same from there. When no export worker is running, the export runs where it started, as before; if the worker stops while an export waits, the process that started it takes it back and runs it. A run handed to a worker belongs to that worker: the process that started it may restart or stop without ending it. A worker that is being stopped stops beating at once (the next worker takes over), waits a few seconds for its exports, and puts an export that has not started writing back for another worker when one is running, and otherwise fails it with “start it again”, as it does one already under way; a worker that disappears loses its exports after five minutes (the same sentence); an export that waited six hours is not run. `EXPORT_HANDOFF=off` keeps every export where it started; Nivaro Cloud never hands off. On a Hub shared deployment the hand-off, the workers’ check-ins and the waiting exports are kept per app: a worker stands in for the exporter only in the apps where no exporter checks in. `EXPORT_WORKER_CONCURRENCY` (default 2) is how many exports one worker runs at once. The readiness check `export-worker` warns when exports have waited over two minutes and no worker has checked in.'
    },
    {
      type: 'pre',
      code: `POST /api/export-presets/:id/run-async  {conditions?, search?, sort?, background: 'auto'|'always'}
     → 200 {data: {mode: 'instant'}}  (small: download GET /export-presets/:id/run)
     → 202 {data: {mode: 'background', run_id, key, total, cancel_path}}
GET  /api/items/:collection/export?background=auto|1   → 202 as above, else the file
GET  /api/reports/activity?format=csv&readable=1&background=auto|1   (audit report, admins)
GET  /api/export-runs/:id          → your run: status, progress {done,total}, file_id
POST /api/export-runs/:id/cancel   → stops it between pages (its starter or an admin)`
    },
    {
      type: 'note',
      text: 'Without `background` the endpoints answer the file as before, so API clients keep working. A preset run pages through every matching row (it used to stop at the first 1,000). Export row limits are per-instance configuration: `GET /api/export-limits/settings` and `PATCH /api/export-limits/settings {settings:{preset_rows, file_rows, request_rows, max_file_mb, browser_rows, form_records, background_per_person}}` (admin; stored in the `export_limits` key of nivaro_settings_overrides; env `EXPORT_PRESET_MAX_ROWS` / `EXPORT_FILE_MAX_ROWS` / `EXPORT_REQUEST_MAX_ROWS` / `EXPORT_MAX_FILE_MB` / `EXPORT_BROWSER_MAX_ROWS` / `EXPORT_FORM_MAX_RECORDS` / `BACKGROUND_RUNS_PER_PERSON` win; 0 = no limit where allowed). `file_rows` and `preset_rows` bound BACKGROUND runs and default to no limit (in cloud mode 50,000 and 200,000). A file answered in the request itself (no `background`, a small export, content export, View-as) holds at most `request_rows` (default 50,000, 1,000–500,000, never unlimited) and stops reading when the caller leaves. `max_file_mb` (default 2,048) stops one export whose file passes it (“the file is too big — narrow it”, 413 `EXPORT_TOO_BIG`) and removes its temp file. The list CSV in the page has no limit; form records 10,000 and never unlimited; an Ask AI download is still built in memory and stops at 50,000 rows when there is no limit. When a limit cut the file, the answer says so in `x-nivaro-export-truncated` (the limit that applied) and the tray says “First N rows”. The list’s “CSV — visible columns” is built in the page from the same reads the table makes; it shows the same tray row with progress and Cancel and keeps going while you move around the app, but closing the tab stops it.'
    }
  ]
}

export const contentOpsFieldGroups: DocSection = {
  id: 'content-ops-field-groups',
  label: 'Field Groups / Tabs',
  content: [
    { type: 'h1', id: 'content-ops-field-groups', text: 'Field Groups and Tabs' },
    {
      type: 'p',
      text: 'Field groups organize fields into collapsible sections or named tabs on the item edit page. Groups are defined per collection in `nivaro_field_groups` and referenced from `nivaro_fields.group_key`.'
    },
    { type: 'h3', text: 'Group types' },
    {
      type: 'table',
      head: ['Type', 'Behaviour in item editor'],
      rows: [
        [
          'section',
          'Collapsible card with a label and optional icon. Fields stack vertically inside.'
        ],
        [
          'tab',
          'Named tab in a tabbed interface at the top of the form. All tab-type groups for a collection appear as tabs together.'
        ],
        [
          'metadata',
          'Read-only display group. Fields inside render as a definition list (label: value) rather than editable inputs — ideal for display-only reference data on the record.'
        ]
      ]
    },
    { type: 'h3', text: 'Tab group behaviour' },
    {
      type: 'p',
      text: 'When a collection has at least one group of `type: "tab"`, the item editor renders a tab strip at the top of the form. Fields without a group_key appear in an implicit "General" tab alongside any section-type groups. The active tab is persisted per collection in localStorage, so editors return to the same tab on revisit.'
    },
    {
      type: 'p',
      text: 'Fields with validation errors cause a red dot indicator to appear on their tab, making it easy to spot which tab contains a problem without switching manually.'
    },
    { type: 'h3', text: 'Managing groups' },
    {
      type: 'p',
      text: "Open Collections → ✏ Edit on the collection → click the Groups tab in the right panel. Create groups with a key (slug), label, type, optional icon, and sort order. Assign a field to a group by setting its group_key to the group's key. To toggle a group between section and tab types, click the type badge on the group row."
    },
    { type: 'h3', text: 'Field Groups API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/field-groups?collection=:col',
          'List all groups for a collection, ordered by sort.'
        ],
        [
          'POST',
          '/api/field-groups',
          'Create a group. Body: { collection, key, label, type, icon?, sort?, is_collapsed? }.'
        ],
        ['PATCH', '/api/field-groups/:id', 'Update a group.'],
        ['DELETE', '/api/field-groups/:id', 'Delete a group (fields are unassigned, not deleted).'],
        ['POST', '/api/field-groups/reorder', 'Bulk reorder. Body: [{ id, sort }].']
      ]
    },
    {
      type: 'note',
      text: 'Fields with no group_key appear above any grouped sections in the item editor (or in the implicit "General" tab when tabs are active). The is_collapsed flag sets the initial open/closed state for section-type groups.'
    }
  ]
}

export const contentOpsFieldVisibility: DocSection = {
  id: 'content-ops-field-visibility',
  label: 'Field Visibility Rules',
  content: [
    { type: 'h1', id: 'content-ops-field-visibility', text: 'Conditional Field Visibility' },
    {
      type: 'p',
      text: 'Fields can be shown or hidden based on the value of another field in the same record. Visibility rules are evaluated in real time in the item editor as the user changes values — no save required.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Visibility rules are edited in Collections → ✏ Edit on the collection → Behavior tab. Pick a field, add conditions with the field/operator/value builder, and the rule is saved to the field config — no JSON editing required. The format and API below are for programmatic setups.'
    },
    { type: 'h3', text: 'Rule format' },
    {
      type: 'p',
      text: 'The `visibility_rules` column on `nivaro_fields` holds a JSON object with a `conditions` array. All conditions must pass for the field to be visible (AND logic). Use an `_or` array inside conditions for OR logic.'
    },
    {
      type: 'pre',
      code: `// Show this field only when type = "external" AND priority is not null
{
  "conditions": [
    { "field": "type",     "operator": "_eq",   "value": "external" },
    { "field": "priority", "operator": "_nnull", "value": null }
  ]
}

// Operators: _eq | _neq | _null | _nnull | _in | _contains`
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/:collection/:field
Authorization: Bearer <admin-token>

{
  "visibility_rules": {
    "conditions": [
      { "field": "type", "operator": "_eq", "value": "external" }
    ]
  }
}`
    },
    { type: 'h3', text: 'Evaluate endpoint' },
    {
      type: 'pre',
      code: `POST /api/field-config/:collection/:field/evaluate-visibility

{ "record": { "type": "external", "priority": 2 } }

→ { "data": { "visible": true } }`
    }
  ]
}

export const contentOpsFieldLocking: DocSection = {
  id: 'content-ops-field-locking',
  label: 'Field Locking',
  content: [
    { type: 'h1', id: 'content-ops-field-locking', text: 'Field Locking Rules' },
    {
      type: 'p',
      text: 'A field can be made read-only (locked) when a condition on the record is met. Locked fields render as disabled inputs in the item editor. The lock is also enforced server-side — PATCH requests that attempt to change a locked field are silently ignored.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Lock conditions are configured in Collections → ✏ Edit on the collection → Behavior tab, using the same condition builder as visibility rules. Choose the field to lock and the condition under which it becomes read-only.'
    },
    { type: 'h3', text: 'Lock condition format' },
    {
      type: 'p',
      text: 'The `lock_condition` column on `nivaro_fields` uses the same condition format as visibility rules.'
    },
    {
      type: 'pre',
      code: `// Lock the field when the record's status is "approved"
{
  "conditions": [
    { "field": "status", "operator": "_eq", "value": "approved" }
  ]
}`
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/:collection/:field
{ "lock_condition": { "conditions": [{ "field": "status", "operator": "_eq", "value": "approved" }] } }

// Evaluate lock state for a given record:
POST /api/field-config/:collection/:field/evaluate-lock
{ "record": { "status": "approved" } }
→ { "data": { "locked": true } }`
    }
  ]
}

export const contentOpsFieldDependencies: DocSection = {
  id: 'content-ops-field-dependencies',
  label: 'Field Dependencies',
  content: [
    {
      type: 'h1',
      id: 'content-ops-field-dependencies',
      text: 'Field Dependencies and Cascading Values'
    },
    {
      type: 'p',
      text: 'Field dependencies describe relationships between fields where changing one field should clear or recalculate dependent fields. When a trigger field changes, the item editor calls the cascade endpoint to get updated values for dependent fields.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Dependencies are configured in Collections → ✏ Edit on the collection → Behavior tab: pick the dependent field, choose its trigger fields, and select the cascade behaviour (clear or recalculate). The JSON below is what the builder stores.'
    },
    { type: 'h3', text: 'Dependency config format' },
    {
      type: 'pre',
      code: `// dependency_config on a dependent field:
{
  "depends_on": ["category", "region"],   // trigger fields
  "cascade": "clear"                      // clear | recalculate
}`
    },
    { type: 'h3', text: 'Cascade endpoint' },
    {
      type: 'pre',
      code: `POST /api/field-config/:collection/:field/cascade
Authorization: Bearer <token>

{
  "record": { "category": "hardware", "region": "EMEA", "sub_category": "servers" },
  "changed_field": "category"
}

→ {
  "data": {
    "updates": {
      "sub_category": null    // cleared because depends_on category changed
    }
  }
}`
    },
    {
      type: 'note',
      text: 'The cascade endpoint returns only the fields that should be updated. The item editor merges these updates into the current form state without triggering a full reload.'
    }
  ]
}

export const contentOpsCascadeFilters: DocSection = {
  id: 'content-ops-cascade-filters',
  label: 'Cascade Filters',
  content: [
    { type: 'h1', id: 'content-ops-cascade-filters', text: 'Cascade Filters' },
    {
      type: 'p',
      text: "M2O fields support cascading option filtering via `cascade_filters` in `dependency_config`. When a parent field value is selected, the child M2O field's option list is automatically narrowed to only records matching that parent value. Multi-level chains (e.g. Division → Region → Site) are fully supported."
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'p',
      text: 'When the item editor loads or a field changes, `RelationPicker` checks for active `cascade_filters` rules. For each rule whose `parent_field` has a value, it appends a `?filter` parameter to the options fetch (`WHERE filter_column = parentValue`). If `clear_on_parent_change` is true, changing the parent field nulls this field automatically with an amber flash animation.'
    },
    { type: 'h3', text: 'Config format' },
    {
      type: 'pre',
      code: `// dependency_config on the child M2O field:
{
  "cascade_filters": [
    {
      "parent_field": "division_id",
      "filter_column": "division_id",
      "clear_on_parent_change": true
    }
  ]
}`
    },
    { type: 'h3', text: 'Properties' },
    {
      type: 'table',
      head: ['Property', 'Type', 'Description'],
      rows: [
        [
          'parent_field',
          'string',
          'Field name in the same collection whose selected value drives the filter.'
        ],
        [
          'filter_column',
          'string',
          'Column on the M2O related table to filter by (WHERE filter_column = parent_value).'
        ],
        [
          'clear_on_parent_change',
          'boolean?',
          'If true, nulls this field whenever the parent value changes. Defaults to false.'
        ],
        [
          'clear_on_unavailable',
          'boolean?',
          'If true, the editor checks whether the current value is still within the filtered option set whenever the filter changes. If the selected value is not in the new options, it is automatically cleared.'
        ],
        [
          'parent_field',
          'string',
          'Works with both M2O and M2M parent fields. M2M parent: uses the first staged selection as the filter value.'
        ]
      ]
    },
    { type: 'h3', text: 'M2M-to-M2M cascades' },
    {
      type: 'p',
      text: "Cascade filters now work correctly when both the parent and child are M2M fields. When the parent is M2M, the child option fetch uses the `_some` filter operator so that child records are matched against any of the parent's staged selections, rather than a single value. No extra configuration is required — set `parent_field` to the M2M parent and the editor picks the right operator automatically."
    },
    { type: 'h3', text: 'Editing existing rules' },
    {
      type: 'p',
      text: 'In the Cascade Filters section of the ⚙ field settings popover, each saved rule shows a pencil icon — click it to edit the rule inline. Every option is editable: parent field, filter column, clear on change, and clear if unavailable. Save field settings to persist the change.'
    },
    { type: 'h3', text: 'Multi-level chain example' },
    {
      type: 'pre',
      code: `// Region field — filtered by Division:
{
  "cascade_filters": [
    { "parent_field": "division_id", "filter_column": "division_id", "clear_on_parent_change": true }
  ]
}

// Site field — filtered by Region:
{
  "cascade_filters": [
    { "parent_field": "region_id", "filter_column": "region_id", "clear_on_parent_change": true }
  ]
}

// Selecting a Division auto-filters Regions.
// Selecting a Region auto-filters Sites.
// Changing Division clears Region (and Region clearing clears Site via its own rule).`
    },
    { type: 'h3', text: 'Configuring in the admin UI' },
    {
      type: 'p',
      text: 'Open Collections → ✏ Edit on the collection → click the ⚙ icon on an M2O field → scroll to the Cascade Filters section. Add a rule by picking the parent field and the filter column on the related table. Save field settings to persist.'
    },
    { type: 'h3', text: 'Rules for one form only' },
    {
      type: 'p',
      text: "Cascade rules saved on the field apply to every form that shows it. A form can give the field its own list instead: in the layout editor, select the field → Picker tab → Narrowing rules for → This form only. The form starts from a copy of the field's rules; changes then stay on that form (they save with the layout and can be undone) and other forms keep the field's rules. Use the field's rules (or Every form) takes the form's own list away again."
    },
    {
      type: 'p',
      text: "The list is stored on the form's placement of the field, `overrides.cascade_filters` in `nivaro_layout_field_assignments`. It REPLACES the field's whole list on that form; an empty list means no narrowing on that form; no key means the field's rules, so nothing changes for forms that never set one. The record form, the headless form schema (`@nivaro/react`), the layout check (a picker that narrows by a field not on the form), document autofill and the rule map all read the form's list."
    },
    {
      type: 'pre',
      code: `// Field (every form): Sub Type needs a Project first
dependency_config: { "cascade_filters": [
  { "parent_field": "project", "filter_column": "project", "show_all_if_no_parent": false }
] }

// One form's placement of Sub Type (that form only): every sub type until a Project is picked
overrides: { "cascade_filters": [
  { "parent_field": "project", "filter_column": "project", "show_all_if_no_parent": true }
] }`
    },
    {
      type: 'note',
      text: "Server checks judge each record by its own form. Refuse values the picker would not offer (switched on the field or on a form's placement) resolves the record's form the way the record page does, as the writer: from the values sent on create; on an update from both the stored record and the record as written, so a change that moves the record to another form must pass both forms' lists. A form with no list of its own, or no form at all, uses the field's rules; if a form cannot be read, the field's rules apply as well. Bulk Update field judges each record the same way and keeps a parent locked when any form narrows by it. The data-integrity sweep skips a cascade whose rules differ per form and says so."
    },
    {
      type: 'note',
      text: 'Cascade filters are evaluated client-side only at edit time. They do not affect API list queries or server-side filtering — they are a UX convenience for narrowing picker options during data entry.'
    }
  ]
}

export const contentOpsValidationRules: DocSection = {
  id: 'content-ops-validation',
  label: 'Validation Rules',
  content: [
    { type: 'h1', id: 'content-ops-validation', text: 'Field Validation Rules' },
    {
      type: 'p',
      text: 'Validation rules go beyond the basic required/type checks and let you define custom conditions that must pass before an item can be saved. Rules are stored in `nivaro_fields.validation_rules` as a JSON array and enforced server-side on every create and update.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Validation rules are managed in Collections → ✏ Edit on the collection → Behavior tab. Add rules per field by picking a rule type, filling in its parameters, and writing the error message shown to editors. The raw format and API below cover programmatic configuration.'
    },
    { type: 'h3', text: 'Rule format' },
    {
      type: 'pre',
      code: `[
  {
    "type": "min_length",
    "params": { "length": 10 },
    "message": "Title must be at least 10 characters"
  },
  {
    "type": "regex",
    "params": { "pattern": "^[A-Z]{2}-\\\\d{4}$" },
    "message": "Code must match format XX-0000"
  },
  {
    "type": "max_value",
    "params": { "value": 100 },
    "message": "Percentage cannot exceed 100"
  }
]`
    },
    { type: 'h3', text: 'Built-in rule types' },
    {
      type: 'table',
      head: ['type', 'params', 'Description'],
      rows: [
        ['min_length', '{ length: N }', 'String must be at least N characters.'],
        ['max_length', '{ length: N }', 'String cannot exceed N characters.'],
        ['min_value', '{ value: N }', 'Numeric value must be >= N.'],
        ['max_value', '{ value: N }', 'Numeric value must be <= N.'],
        ['regex', '{ pattern: string }', 'Value must match the regular expression.'],
        ['unique', '{}', 'Value must be unique across the collection (server-side check).'],
        ['email', '{}', 'Value must be a valid email address.'],
        ['url', '{}', 'Value must be a valid URL.'],
        ['date_after', '{ date: ISO }', 'Date must be after the given ISO date.'],
        ['date_before', '{ date: ISO }', 'Date must be before the given ISO date.'],
        [
          'gte_field',
          '{ field: string } (on the rule itself)',
          'Value must be on or after (dates, by calendar day) or at least (numbers) another field of the same record, e.g. `{ "type": "gte_field", "field": "service_start_date" }` on service_end_date. Passes when either value is empty. On an update the stored value of the other field is used, so changing only one of the two is still checked.'
        ],
        [
          'lte_field',
          '{ field: string } (on the rule itself)',
          'The mirror of gte_field: on or before / at most the other field.'
        ]
      ]
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/:collection/:field

{
  "validation_rules": [
    { "type": "min_length", "params": { "length": 5 }, "message": "Too short" },
    { "type": "regex", "params": { "pattern": "^[A-Z]" }, "message": "Must start with uppercase" }
  ]
}`
    }
  ]
}

export const contentOpsComputedDefaults: DocSection = {
  id: 'content-ops-defaults',
  label: 'Computed Defaults',
  content: [
    { type: 'h1', id: 'content-ops-defaults', text: 'Computed Default Values' },
    {
      type: 'p',
      text: 'Fields can have a `default_formula` expression that is evaluated when a new item is created and the field has no value provided. Formulas are evaluated server-side using the same expr-eval engine as computed fields.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Default formulas are set in Collections → ✏ Edit on the collection → Behavior tab: choose a field and enter (or build with the formula builder) the expression that should populate it on create.'
    },
    { type: 'h3', text: 'Formula examples' },
    {
      type: 'pre',
      code: `// Date functions
TODAY()               // current date as ISO string
NOW()                 // current datetime as ISO string
TODAY_PLUS(7)         // 7 days from today

// String transformations
UPPER(item.name)
LOWER(item.email)
CONCAT(item.first_name, " ", item.last_name)

// Numeric defaults
item.quantity * item.unit_price
0                     // explicit zero default`
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/:collection/:field

{ "default_formula": "TODAY_PLUS(30)" }

// Evaluate what the default would produce for a given record:
POST /api/field-config/:collection/:field/evaluate-defaults
{ "record": { "first_name": "Jane", "last_name": "Smith" } }
→ { "data": { "default": "Jane Smith" } }`
    },
    {
      type: 'note',
      text: 'default_formula is only evaluated when the field value is absent on create. It does not override explicit values provided in the payload, and it does not run on updates.'
    }
  ]
}

export const contentOpsCrossRecordDefaults: DocSection = {
  id: 'content-ops-cross-record-defaults',
  label: 'Cross-Record Defaults',
  content: [
    { type: 'h1', id: 'content-ops-cross-record-defaults', text: 'Cross-Record Defaults' },
    {
      type: 'p',
      text: 'Cross-record defaults copy field values from a related record when a new item is created. The config specifies which FK field identifies the related record, which collection it points to, and a mapping of source → target fields.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Cross-record defaults are configured in Collections → ✏ Edit on the collection → Behavior tab: pick the target field, the FK field that identifies the source record, and map source fields to target fields with comboboxes.'
    },
    { type: 'h3', text: 'Config format' },
    {
      type: 'pre',
      code: `// On the orders collection, when customer_id is set,
// copy billing_address and payment_terms from the customer record:
{
  "source_collection": "customers",
  "source_fk_field": "customer_id",
  "field_map": {
    "billing_address": "billing_address",
    "payment_terms":   "default_payment_terms"
  }
}
// field_map: { target_field_on_orders: source_field_on_customers }`
    },
    { type: 'h3', text: 'On writes through the API' },
    {
      type: 'p',
      text: 'A create or update through the API applies the same defaults the form does, when the write sets the watched link: targets the caller did not send are filled from the linked record, `a||b` takes the first source field with a value, a target that is itself a watched link applies its own defaults (two levels), and a many-to-many target is filled only while it holds no link and the copied set fits its Max values. Values the caller sent are never touched. An update applies them only when the link changed. Set `"on_write": false` in the config to keep a field form-only, for an integration that sends whole rows. Set `"fill_empty_only": true` to make the copy a first fill only: on the form and on writes, a target that already holds a value is left alone when the link changes later (picking a new Install Location keeps the Shipping Location the first pick filled).'
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/orders/billing_address

{
  "cross_record_defaults": {
    "source_collection": "customers",
    "source_fk_field": "customer_id",
    "field_map": { "billing_address": "billing_address" }
  }
}`
    }
  ]
}

export const contentOpsRemoteOptions: DocSection = {
  id: 'content-ops-remote-options',
  label: 'Remote Option Sources',
  content: [
    { type: 'h1', id: 'content-ops-remote-options', text: 'Remote Option Sources' },
    {
      type: 'p',
      text: 'Dropdown and select fields can load their options from an External API instead of a static list. The `remote_options_config` on a field points to a configured External API, a JSON path into the response, and label/value field mappings.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Remote options are configured in Collections → ✏ Edit on the collection → Behavior tab: pick the select field, choose one of your configured External APIs, set the endpoint and data path, and map the label/value fields. A test button previews the options the editor will show.'
    },
    { type: 'h3', text: 'Config format' },
    {
      type: 'pre',
      code: `{
  "externalApiId": 5,           // ID from nivaro_external_apis
  "endpoint": "/products",      // path appended to the API's base_url
  "method": "GET",              // optional, defaults to GET
  "dataPath": "data.items",     // dot-path into the response JSON to the array
  "labelField": "name",         // field in each item to display as the label
  "valueField": "id",           // field in each item to store as the value
  "searchParam": "q",           // optional — query param name for search-as-you-type
  "cacheSeconds": 300           // optional — cache the response for N seconds
}`
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `PATCH /api/field-config/:collection/:field

{
  "remote_options_config": {
    "externalApiId": 5,
    "endpoint": "/products",
    "dataPath": "data",
    "labelField": "title",
    "valueField": "sku"
  }
}`
    },
    {
      type: 'note',
      text: 'The item editor fetches remote options via the External APIs proxy so credentials never leave the server. The user only sees the label/value pairs.'
    }
  ]
}

export const contentOpsRepeaterFields: DocSection = {
  id: 'content-ops-repeater',
  label: 'Repeater Fields',
  content: [
    { type: 'h1', id: 'content-ops-repeater', text: 'Repeater Fields' },
    {
      type: 'p',
      text: 'A repeater field stores an ordered array of structured sub-objects in a single JSON column. Each sub-object follows a schema defined in `repeater_schema` on the field. In the item editor, repeaters render as a dynamic list of sub-forms with add/remove/reorder controls.'
    },
    { type: 'h3', text: 'Schema format' },
    {
      type: 'pre',
      code: `// repeater_schema — array of column definitions:
[
  { "key": "title",    "label": "Title",    "type": "string",  "required": true },
  { "key": "url",      "label": "URL",      "type": "string" },
  { "key": "weight",   "label": "Weight",   "type": "number" },
  { "key": "is_active","label": "Active",   "type": "boolean" }
]

// Supported sub-field types: string | number | boolean | date | select
// For select, add "options": [{ "label": "...", "value": "..." }]`
    },
    { type: 'h3', text: 'Stored value format' },
    {
      type: 'pre',
      code: `// The field stores a JSON array in the database column:
[
  { "title": "Homepage", "url": "https://example.com", "weight": 1, "is_active": true },
  { "title": "Blog",     "url": "https://example.com/blog", "weight": 2, "is_active": true }
]`
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `// When creating or updating a field in the schema editor:
POST /api/collections/:collection/fields
{
  "field": "links",
  "type": "json",
  "interface": "repeater",
  "repeater_schema": [
    { "key": "title", "label": "Title",  "type": "string", "required": true },
    { "key": "url",   "label": "URL",    "type": "string" }
  ]
}`
    }
  ]
}

export const contentOpsRichText: DocSection = {
  id: 'content-ops-rich-text',
  label: 'Rich Text Fields',
  content: [
    { type: 'h1', id: 'content-ops-rich-text', text: 'Rich Text / WYSIWYG Fields' },
    {
      type: 'p',
      text: 'Rich text fields support two interfaces: `"input-rich-text-html"` (WYSIWYG, stores HTML) and `"input-rich-text-md"` (Markdown editor, stores a Markdown string). Both render an enhanced editor in the item edit page — choose based on how the content will be consumed downstream.'
    },
    { type: 'h3', text: 'Interface options' },
    {
      type: 'table',
      head: ['interface', 'Editor', 'Stored format', 'Best for'],
      rows: [
        [
          'input-rich-text-html',
          'TipTap WYSIWYG',
          'HTML string (nvarchar(max))',
          'Content rendered directly in a browser; design systems that consume HTML.'
        ],
        [
          'input-rich-text-md',
          'Markdown editor',
          'Markdown string (nvarchar(max))',
          'Documentation, developer-facing content, or pipelines that compile Markdown.'
        ]
      ]
    },
    { type: 'h3', text: 'Toolbar (WYSIWYG)' },
    {
      type: 'p',
      text: 'The `input-rich-text-html` editor exposes: Bold, Italic, Underline, Strikethrough, H1–H3, Ordered list, Unordered list, Blockquote, Code block, Horizontal rule, and Link.'
    },
    { type: 'h3', text: 'Field definition' },
    {
      type: 'pre',
      code: `// WYSIWYG — stores HTML:
POST /api/collections/:collection/fields
{
  "field": "body",
  "type": "text",
  "interface": "input-rich-text-html"
}

// Markdown editor — stores Markdown:
POST /api/collections/:collection/fields
{
  "field": "notes",
  "type": "text",
  "interface": "input-rich-text-md"
}`
    },
    { type: 'h3', text: 'Stored format' },
    {
      type: 'p',
      text: "The WYSIWYG editor stores a plain HTML string — the API returns it as-is. Render it directly with your front-end framework's HTML output. The Markdown editor stores a plain Markdown string."
    },
    {
      type: 'pre',
      code: `// input-rich-text-html stored value:
"<h2>Introduction</h2><p>Body content here.</p>"

// input-rich-text-md stored value:
"## Introduction\\n\\nBody content here."`
    }
  ]
}

export const contentOpsDatetimeAuto: DocSection = {
  id: 'content-ops-datetime-auto',
  label: 'Datetime Auto-fields',
  content: [
    { type: 'h1', id: 'content-ops-datetime-auto', text: 'Datetime Auto-fields' },
    {
      type: 'p',
      text: 'Datetime and timestamp fields can be configured to automatically stamp the current server date/time on record create, update, or both. The value is always the server timestamp (ISO 8601 UTC) — not the client clock.'
    },
    { type: 'h3', text: 'Configuring in the admin UI' },
    {
      type: 'p',
      text: 'In Collections → ✏ Edit on the collection → click a datetime field\'s config → set "On Create" and/or "On Update" to "Save Current Date/Time". The setting is stored in the field\'s options JSON.'
    },
    { type: 'h3', text: 'Options format' },
    {
      type: 'pre',
      code: `// On create only (e.g. created_at):
{ "on_create": "now" }

// On update only (e.g. updated_at):
{ "on_update": "now" }

// On both (e.g. last_touched):
{ "on_create": "now", "on_update": "now" }`
    },
    { type: 'h3', text: 'Execution order' },
    {
      type: 'p',
      text: 'Auto-stamping is applied server-side in the items service before the write — after field rules, before computed fields. The auto value always wins over any client-supplied value for the same field.'
    },
    { type: 'h3', text: 'Common use cases' },
    {
      type: 'table',
      head: ['Field name', 'on_create', 'on_update', 'Purpose'],
      rows: [
        ['created_at', 'now', '—', 'Immutable creation timestamp.'],
        ['updated_at', '—', 'now', 'Last-modified timestamp, updated on every save.'],
        ['last_touched', 'now', 'now', 'Tracks first and last interaction time in one field.']
      ]
    },
    { type: 'h3', text: 'Configuring via API' },
    {
      type: 'pre',
      code: `POST /api/collections/:collection/fields
Authorization: Bearer <admin-token>

{
  "field": "updated_at",
  "type": "datetime",
  "interface": "datetime",
  "options": "{\\"on_update\\":\\"now\\"}"
}

// Or update an existing field:
PATCH /api/collections/:collection/fields/updated_at
{ "options": "{\\"on_update\\":\\"now\\"}" }`
    },
    {
      type: 'note',
      text: 'The options column is stored as a JSON string (nvarchar). Always stringify when writing via the API.'
    }
  ]
}

export const contentOpsSubRows: DocSection = {
  id: 'content-ops-sub-rows',
  label: 'Sub-rows',
  content: [
    { type: 'h1', id: 'content-ops-sub-rows', text: 'Sub-rows' },
    {
      type: 'p',
      text: 'Sub-rows are ordered child rows attached to a parent record. Unlike repeater fields (JSON in a single column), sub-rows are stored in the `nivaro_sub_rows` table as proper rows, making them queryable and suitable for rollup aggregation. They are ideal for bills of material, ingredient lists, task lists, and similar structured sub-records.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Sub-rows are edited inline on the item edit page as an editable grid with add/remove/reorder controls. The Templates dropdown on each sub-rows field saves the current rows as a reusable template or applies an existing one.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/sub-rows/:collection/:itemId/:field',
          'List all sub-rows for a parent record + field, ordered by sort.'
        ],
        [
          'PATCH',
          '/api/sub-rows/:collection/:itemId/:field',
          'Bulk replace all sub-rows for the parent+field combo. Body: { items: [...] }.'
        ],
        [
          'POST',
          '/api/sub-rows/reorder',
          'Reorder. Body: { collection, item_id, field, order: [{ id, sort }] }.'
        ]
      ]
    },
    { type: 'h3', text: 'Row format' },
    {
      type: 'pre',
      code: `GET /api/sub-rows/purchase_orders/uuid/components
→ {
  "data": [
    { "id": 1, "sort": 1,
      "data": { "sku": "WIDGET-A", "qty": 10, "unit_price": 4.99 } }
  ]
}

// PATCH body — replaces ALL rows for this parent+field:
{
  "items": [
    { "sort": 1, "data": { "sku": "WIDGET-A", "qty": 10, "unit_price": 4.99 } },
    { "sort": 2, "data": { "sku": "WIDGET-B", "qty": 5,  "unit_price": 9.99 } }
  ]
}`
    },
    { type: 'h3', text: 'Sub-row templates' },
    {
      type: 'p',
      text: 'Reusable sets of sub-rows can be saved as templates in `nivaro_sub_row_templates` and applied to any compatible parent record.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/sub-rows/templates/:collection/:field',
          'List available templates for this collection+field.'
        ],
        [
          'POST',
          '/api/sub-rows/templates',
          'Save current rows as a named template. Body: { collection, field, name, items }.'
        ],
        [
          'POST',
          '/api/sub-rows/templates/:templateId/apply',
          'Apply a template — returns rows for merging into the editor.'
        ],
        ['DELETE', '/api/sub-rows/templates/:templateId', 'Delete a template.']
      ]
    },
    {
      type: 'note',
      text: 'PATCH /sub-rows bulk-replaces all rows for the given parent+field combination. There is no partial update — always send the full desired list.'
    }
  ]
}

export const contentOpsTranslations: DocSection = {
  id: 'content-ops-translations',
  label: 'Field Translations (i18n)',
  content: [
    { type: 'h1', id: 'content-ops-translations', text: 'Multi-Language Field Values (i18n)' },
    {
      type: 'p',
      text: 'Fields marked `is_translatable: true` can have separate values per locale. Translation values are stored in `nivaro_field_translations` and returned as a `_translations` map on the field when requested.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'ul',
      items: [
        'Translating values: in the item editor, every translatable field shows a globe button — click it to open the per-locale editor and enter values for each language side by side.',
        'Available locales: managed in Settings → Localization (stored in `nivaro_settings.available_locales`). Locales added there appear in every field translation editor.',
        'Marking fields translatable: Collections → ✏ Edit on the collection → Content tab → per-field "Translatable" toggle (string/text fields).'
      ]
    },
    { type: 'h3', text: 'Marking a field as translatable' },
    {
      type: 'pre',
      code: `// Via the Data Model field editor — toggle "Translatable" on string/text fields.
// Via API:
PATCH /api/collections/:collection/fields/:field
{ "is_translatable": true }`
    },
    { type: 'h3', text: 'Reading translations' },
    {
      type: 'pre',
      code: `GET /api/field-translations/:collection/:itemId
Authorization: Bearer <token>

→ {
  "data": {
    "title": {
      "en": "Product Guide",
      "fr": "Guide du Produit",
      "de": "Produkthandbuch"
    },
    "description": {
      "en": "Full description...",
      "fr": "Description complète..."
    }
  }
}

// List available locales across all translations:
GET /api/field-translations/:collection/:itemId/locales
→ { "data": ["en", "fr", "de"] }`
    },
    { type: 'h3', text: 'Writing translations' },
    {
      type: 'pre',
      code: `PATCH /api/field-translations/:collection/:itemId
Authorization: Bearer <token>

{
  "locale": "fr",
  "values": {
    "title": "Guide du Produit",
    "description": "Description complète..."
  }
}

→ 200 { "data": { "updated": 2 } }`
    },
    {
      type: 'note',
      text: 'UNIQUE constraint on (collection, item_id, field, locale). Each PATCH upserts — it inserts if the locale/field pair does not exist, updates if it does.'
    }
  ]
}

export const contentOpsRecordTemplates: DocSection = {
  id: 'content-ops-record-templates',
  label: 'Record Templates',
  content: [
    { type: 'h1', id: 'content-ops-record-templates', text: 'Record Templates' },
    {
      type: 'p',
      text: 'Record templates let you save a named set of field values that can be applied when creating a new item. Templates can be personal (tied to your user) or shared (available to all users), and optionally role-scoped.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'On any item edit page, use the Templates menu in the header to save the current field values as a named template. On the create-new-item page, the "New from template" picker pre-fills fields from a chosen template. All templates across collections are managed centrally on the /record-templates page — rename, edit values, change sharing, or delete from there.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/record-templates?collection=:col',
          'List templates for a collection. Returns personal + shared templates.'
        ],
        [
          'POST',
          '/api/record-templates',
          'Create a template. Body: { collection, name, data, is_shared?, role_id? }.'
        ],
        ['GET', '/api/record-templates/:id', 'Single template.'],
        ['PATCH', '/api/record-templates/:id', 'Update a template.'],
        ['DELETE', '/api/record-templates/:id', 'Delete a template.'],
        [
          'POST',
          '/api/record-templates/:id/apply',
          'Returns the template data as a pre-fill payload. Body: { overrides? }.'
        ]
      ]
    },
    { type: 'h3', text: 'Template object' },
    {
      type: 'pre',
      code: `{
  "id": "uuid",
  "collection": "contracts",
  "name": "Standard NDA",
  "is_shared": true,
  "role_id": null,             // null = all roles; FK to nivaro_roles
  "data": {
    "type": "nda",
    "currency": "USD",
    "payment_terms": "net30"
  },
  "created_by": "user-uuid",
  "created_at": "..."
}`
    }
  ]
}

export const contentOpsCollectionPresets: DocSection = {
  id: 'content-ops-collection-presets',
  label: 'Collection Presets',
  content: [
    { type: 'h1', id: 'content-ops-collection-presets', text: 'Collection Presets (Starter Kits)' },
    {
      type: 'p',
      text: 'Collection presets are pre-built schema bundles that scaffold complete collections with fields, relations, workflows, and dashboards in a single click. They are designed for common use cases and save hours of manual schema setup.'
    },
    { type: 'h3', text: 'Managing in the admin UI' },
    {
      type: 'p',
      text: 'Presets are installed from the /promotion/starter-kits page (also reachable via Collections → "Install preset"). Each preset card shows what it will create; click Install and the collections appear in the registry immediately.'
    },
    { type: 'h3', text: 'Available presets' },
    {
      type: 'table',
      head: ['Preset', 'Collections created', 'Description'],
      rows: [
        [
          'blog',
          'posts, categories, tags, authors',
          'Full blog schema with rich text body, publish workflow, and category taxonomy.'
        ],
        [
          'crm',
          'contacts, companies, deals, activities',
          'Sales CRM with pipeline workflow, company hierarchy, and activity log.'
        ],
        [
          'project_tracker',
          'projects, tasks, milestones, time_entries',
          'Project management with task assignments, milestone tracking, and time logging.'
        ],
        [
          'event_manager',
          'events, sessions, speakers, registrations',
          'Event management with session scheduling, speaker profiles, and attendee registration.'
        ],
        [
          'ecommerce',
          'products, orders, inventory_movements',
          'Headless shop primitives with a stock ledger and a pre-wired low-stock alert. See E-Commerce Primitives.'
        ]
      ]
    },
    { type: 'h3', text: 'Installing via API' },
    {
      type: 'pre',
      code: `GET /api/collection-presets
→ { "data": [{ "id": "blog", "name": "Blog", "description": "...", "collections": [...] }] }

// Preview what will be created:
GET /api/collection-presets/blog

// Install:
POST /api/collection-presets/blog/install
Authorization: Bearer <admin-token>
{ "workspace_id": "uuid" }   // optional — defaults to current workspace

→ {
  "data": {
    "created_collections": ["posts", "categories", "tags", "authors"],
    "created_workflows": ["post_publish_workflow"],
    "created_dashboards": ["blog_overview"]
  }
}`
    },
    {
      type: 'note',
      text: 'Preset installation is idempotent by collection name — if a collection with the same name already exists in the workspace, its creation is skipped and existing data is preserved.'
    }
  ]
}

export const contentOpsVirtualCollections: DocSection = {
  id: 'content-ops-virtual-collections',
  label: 'Virtual Collections',
  content: [
    { type: 'h1', id: 'content-ops-virtual-collections', text: 'Virtual Collections' },
    {
      type: 'p',
      text: 'Virtual collections are read-only collections backed by a SQL query rather than a dedicated table. They appear in the collection browser and REST API like normal collections but do not support create, update, or delete. Use them to expose reporting views, cross-table joins, or aggregated data.'
    },
    { type: 'h3', text: 'Creating a virtual collection' },
    {
      type: 'pre',
      code: `POST /api/virtual-collections
Authorization: Bearer <admin-token>

{
  "collection": "order_summary",
  "label": "Order Summary",
  "virtual_sql": "SELECT o.id, o.created_at, c.name AS customer, SUM(li.amount) AS total FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN line_items li ON li.parent_id = o.id GROUP BY o.id, o.created_at, c.name",
  "description": "Aggregated order totals with customer name"
}`
    },
    { type: 'h3', text: 'Query execution' },
    {
      type: 'p',
      text: 'The API wraps the stored SQL as `SELECT TOP 100 * FROM (...) _v` with an optional `WHERE` clause built from filter parameters. This keeps the user-supplied SQL clean while still supporting filtering and pagination.'
    },
    {
      type: 'pre',
      code: `POST /api/virtual-collections/:collection/query
Authorization: Bearer <token>

{
  "filter": { "total": { "_gt": 1000 } },
  "limit": 25,
  "offset": 0
}

→ { "data": [...], "total": 142 }`
    },
    { type: 'h3', text: 'Validate SQL' },
    {
      type: 'pre',
      code: `POST /api/virtual-collections/:collection/validate-sql
{ "sql": "SELECT id, name FROM contacts WHERE active = 1" }

→ { "data": { "valid": true, "columns": ["id", "name"] } }
→ { "data": { "valid": false, "error": "Invalid object name 'contactss'" } }`
    },
    { type: 'h3', text: 'Management API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/virtual-collections', 'List all virtual collections.'],
        ['POST', '/api/virtual-collections', 'Create a virtual collection.'],
        ['GET', '/api/virtual-collections/:collection', 'Get config.'],
        ['PATCH', '/api/virtual-collections/:collection', 'Update SQL or metadata.'],
        [
          'DELETE',
          '/api/virtual-collections/:collection',
          'Remove from registry (no physical table affected).'
        ],
        [
          'POST',
          '/api/virtual-collections/:collection/validate-sql',
          'Validate SQL syntax and return column names.'
        ],
        [
          'POST',
          '/api/virtual-collections/:collection/query',
          'Query the virtual collection with optional filter/limit/offset.'
        ]
      ]
    },
    {
      type: 'note',
      text: '`is_virtual=1` and `virtual_sql` are set on the `nivaro_collections` row. Virtual collections do not support mutations — the items API returns 405 for create/update/delete on virtual collections.'
    }
  ]
}

export const contentOpsCloneItem: DocSection = {
  id: 'content-ops-clone',
  label: 'Clone Item',
  content: [
    { type: 'h1', id: 'content-ops-clone', text: 'Duplicate / Clone Item' },
    {
      type: 'p',
      text: "Any item can be duplicated (deep-cloned) with a single API call. The clone copies all field values, sets `_status=draft` if the collection has draft/publish enabled, and returns the new item's ID. The clone body accepts optional parameters to fine-tune what is copied."
    },
    { type: 'h3', text: 'Cloning from the admin UI' },
    {
      type: 'p',
      text: 'On the item edit page, use Duplicate in the header actions menu. A Clone dialog opens letting editors set field overrides, exclude fields, and choose which sub-row fields to copy — before the clone is created. The endpoint below is the programmatic equivalent.'
    },
    { type: 'h3', text: 'Clone endpoint' },
    {
      type: 'pre',
      code: `POST /api/items/:collection/:id/clone
Authorization: Bearer <token>

// All body properties are optional:
{
  "field_overrides": {
    "title": "Copy of Original Title",
    "status": "draft"
  },
  "exclude_fields": ["internal_notes", "locked_by"],
  "include_sub_rows": ["components", "line_items"]
}

→ 201 { "data": { "id": "new-uuid" } }`
    },
    { type: 'h3', text: 'Body parameters' },
    {
      type: 'table',
      head: ['Parameter', 'Type', 'Description'],
      rows: [
        [
          'field_overrides',
          'Record<string, unknown>',
          'Map of field → new value applied to the clone before insert. Useful for resetting status, renaming, or stamping a copy date.'
        ],
        [
          'exclude_fields',
          'string[]',
          'Field names to omit from the clone entirely. The cloned record will have null/default for these fields.'
        ],
        [
          'include_sub_rows',
          'string[]',
          'Sub-row field names whose child rows should be copied to the new record. Sub-rows are not copied by default.'
        ]
      ]
    },
    { type: 'h3', text: 'SDK usage' },
    {
      type: 'pre',
      code: `import { cloneItem } from '@nivaro/sdk'

const result = await cms.request(
  cloneItem('articles', 'source-uuid', {
    field_overrides: { title: 'Copy — review before publishing' },
    exclude_fields: ['published_at'],
    include_sub_rows: ['sections']
  })
)
console.log(result.data.id) // new item id`
    },
    {
      type: 'note',
      text: 'Clone triggers the same before/after create hooks as a normal create. Activity log records the action as "clone" with a reference to the source item ID.'
    }
  ]
}

export const contentOpsRollback: DocSection = {
  id: 'content-ops-rollback',
  label: 'Rollback Revision',
  content: [
    { type: 'h1', id: 'content-ops-rollback', text: 'Rollback to Revision' },
    {
      type: 'p',
      text: 'Any revision in the revision history can be restored, reverting the item to the exact field values captured at that point in time. Rollback creates a new revision marking the restore action.'
    },
    { type: 'h3', text: 'Rollback endpoint' },
    {
      type: 'pre',
      code: `POST /api/revisions/:id/rollback
Authorization: Bearer <token>

→ 200 {
  "data": {
    "item_id": "uuid",
    "collection": "articles",
    "restored_from_revision": 42,
    "new_revision_id": 87
  }
}`
    },
    { type: 'h3', text: 'In the admin UI' },
    {
      type: 'p',
      text: 'Open the Revisions panel on any item edit page. Each revision row shows the timestamp, user, and changed fields. Click Restore on any revision to roll back. A confirmation dialog shows a diff of the changes that will be applied.'
    },
    {
      type: 'note',
      text: 'Rollback runs through the normal update pipeline — before/after hooks fire, activity is logged, and a new revision is written capturing the restored snapshot.'
    },
    {
      type: 'p',
      text: "The revision history also lists pipeline moves: the record's own transitions and, for records with addendums, each addendum's transitions (\"Addendum “Price change”: Level 1 → Level 2\"). Every history read follows the record's own access — a caller who cannot open the record (role, row filter or User Scopes) gets 404 for its revisions, field history and line history alike."
    }
  ]
}

export const contentOpsFieldHistory: DocSection = {
  id: 'content-ops-field-history',
  label: 'Field Change History',
  content: [
    { type: 'h1', id: 'content-ops-field-history', text: 'Field Change History Graph' },
    {
      type: 'p',
      text: "The field history endpoint returns a time series of a single field's values across all revisions of a record, suitable for rendering as a sparkline or mini chart."
    },
    { type: 'h3', text: 'Endpoint' },
    {
      type: 'pre',
      code: `GET /api/items/:collection/:id/field-history/:field
Authorization: Bearer <token>

// Response:
{
  "data": [
    { "revision_id": 12, "timestamp": "2026-01-01T09:00:00Z", "value": 1200, "user": "Jane Smith" },
    { "revision_id": 18, "timestamp": "2026-01-08T14:23:00Z", "value": 1350, "user": "Alex Chen" },
    { "revision_id": 24, "timestamp": "2026-02-01T11:00:00Z", "value": 1500, "user": "Jane Smith" }
  ]
}`
    },
    {
      type: 'p',
      text: 'The admin UI renders this data as a sparkline in the item editor for numeric fields. Hovering over a point shows the timestamp, value, and the user who made the change.'
    }
  ]
}

export const contentOpsAddendums: DocSection = {
  id: 'content-ops-addendums',
  label: 'Addendums / Amendments',
  content: [
    { type: 'h1', id: 'content-ops-addendums', text: 'Addendum and Amendment Records' },
    {
      type: 'p',
      text: 'Addendums are formal amendment records attached to a parent item. They support a draft → submitted → approved/rejected lifecycle with cost and timeline impact tracking. Once approved, addendums are promoted to Change Orders for audit trail purposes.'
    },
    { type: 'h3', text: 'Addendum lifecycle' },
    {
      type: 'table',
      head: ['Status', 'Description'],
      rows: [
        ['draft', 'Being authored. Can be edited freely.'],
        ['submitted', 'Sent for approval. Locked for editing.'],
        ['approved', 'Accepted. Promoted to a change order.'],
        ['rejected', 'Declined. May be edited and resubmitted.']
      ]
    },
    {
      type: 'p',
      text: 'The **New Addendum** sheet asks before it drops a draft: closing it (the X, Escape, a click outside or Cancel) once the draft holds a title, notes, a file or a proposed change offers **Keep editing** or **Discard**. **Create Addendum** on a draft whose fields and lines all still match the record asks too — make the change first (for example **Close Out Lines**) or choose **Create anyway**. A field the addendum layout marks **Must change** (layout editor → Rules) leaves no such choice: Create stays off until the draft changes it — for a line table, adds, changes or removes a line — and the API refuses a create or draft edit that leaves it as the record has it (422 `ADDENDUM_NO_CHANGE`, naming the fields).'
    },
    { type: 'h3', text: 'Reading an addendum' },
    {
      type: 'p',
      text: "An addendum card lists scalar changes as current → proposed with a ± chip, and any child rows it proposes as a line-by-line block: rows it adds, rows it removes (with what they held), and for a changed row each cell as \"was → will be\" with foreign keys shown by label and money formatted as money. When a record carries two or more addendums, the panel header's **Compare** toggle swaps the cards for one table, oldest first: what each addendum moves the amount by, which fields it touches, how many lines it adds / changes / removes (judged against the record's current rows, so an approved addendum's lines read as landed), and the running total with rejected ones struck out and an approved-only subtotal beneath."
    },
    { type: 'h3', text: 'Proposed lines on approval' },
    {
      type: 'p',
      text: "The create form pre-fills the record's current child rows, so an addendum's proposed lines are the whole set. Approval writes the difference through the items service as the approver (revisions, hooks and stored rollups all fire): rows without an id are created, changed cells are patched, rows the proposal dropped are removed. What the author changed is read against the lines as they were when the draft was made, never against the lines at approval time, so a later import that moved a figure is not overwritten by a stale pre-filled value; a line removed after the draft is never re-created, and a record past the 1,000-row pre-fill cap never loses rows. A change applies only when its author could have made it themselves (rights, row filters and User Scopes on the line collection) and the approver can see it (the line and the column are readable to them); anything else is reported as not applied. Approval keeps a before → after picture of the lines, which an admin Revert uses to undo the change (created rows removed, cells restored, removed rows re-created)."
    },
    {
      type: 'p',
      text: "Picking an approved addendum in the record's **Viewing** menu shows the lines as it left them, highlighted against the lines before it (changed cells amber, new rows marked New, removed rows struck through), in Edit and Summary mode alike; the card's line-by-line block reads the same picture. Addendums imported from a previous system carry the same picture read-only and cannot be reverted."
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/addendums/:parentCollection/:parentId',
          'List all addendums for a parent record.'
        ],
        [
          'GET',
          '/api/addendums/:id/lines',
          'Child rows per O2M field, before → after: the approval snapshot for an approved / reverted addendum, else the lines when the draft was made → the proposed rows. Needs read access to the parent record; lines limited to those your row filter and User Scopes allow, columns to what you may read.'
        ],
        [
          'POST',
          '/api/addendums/:parentCollection/:parentId',
          'Create a draft addendum. Body: { title, description, cost_impact?, timeline_impact_days? }.'
        ],
        ['GET', '/api/addendums/:parentCollection/:parentId/:id', 'Single addendum.'],
        ['PATCH', '/api/addendums/:parentCollection/:parentId/:id', 'Update a draft addendum.'],
        ['DELETE', '/api/addendums/:parentCollection/:parentId/:id', 'Delete a draft addendum.'],
        ['POST', '/api/addendums/:parentCollection/:parentId/:id/submit', 'Submit for approval.'],
        [
          'POST',
          '/api/addendums/:parentCollection/:parentId/:id/approve',
          'Approve and promote to change order. Body: { note? }.'
        ],
        [
          'POST',
          '/api/addendums/:parentCollection/:parentId/:id/reject',
          'Reject. Body: { reason }.'
        ]
      ]
    },
    { type: 'h3', text: 'Change orders' },
    {
      type: 'p',
      text: 'Approved addendums generate a corresponding `nivaro_addendum_approvals` row that accumulates net cost and timeline impacts. Approvals are read-only once created — they form the immutable approved-change log.'
    },
    {
      type: 'pre',
      code: `// List change orders for a parent record:
GET /api/addendums/:parentCollection/:parentId/change-orders

→ {
  "data": [
    {
      "id": 1,
      "addendum_id": "uuid",
      "title": "Scope expansion — phase 2",
      "cost_impact": 15000,
      "timeline_impact_days": 14,
      "approved_at": "2026-03-01T10:00:00Z",
      "approved_by": { "id": "...", "first_name": "Jane", "last_name": "Smith" }
    }
  ],
  "net_cost_impact": 15000,
  "net_timeline_impact_days": 14
}`
    }
  ]
}

export const contentOpsPercentComplete: DocSection = {
  id: 'content-ops-percent-complete',
  label: '% Complete Field',
  content: [
    { type: 'h1', id: 'content-ops-percent-complete', text: '% Complete Field Type' },
    {
      type: 'p',
      text: 'The `percent_complete` interface renders a numeric field (0–100) as a progress bar in both the item editor and the collection browser. It stores a plain integer in the database.'
    },
    { type: 'h3', text: 'Field definition' },
    {
      type: 'pre',
      code: `POST /api/collections/:collection/fields
{
  "field": "completion",
  "type": "integer",
  "interface": "percent_complete"
}`
    },
    { type: 'h3', text: 'Display' },
    {
      type: 'p',
      text: 'In the item editor: a numeric input (0–100) with an inline progress bar. In the collection browser: a coloured progress bar cell. Colour thresholds: 0–33% red, 34–66% amber, 67–99% blue, 100% green.'
    },
    {
      type: 'note',
      text: 'The percent_complete interface is a pure UI concern. The stored value is a plain integer. You can use rollup computed fields to automatically calculate % complete from related task records.'
    }
  ]
}

export const contentOpsPolymorphicRelations: DocSection = {
  id: 'content-ops-m2a',
  label: 'Polymorphic Relations (M2A)',
  content: [
    { type: 'h1', id: 'content-ops-m2a', text: 'Polymorphic Relations (M2A) Builder' },
    {
      type: 'p',
      text: 'Many-to-Any (M2A) relations allow a single field to relate to items from multiple different collections. The relation is stored as (collection_name, item_id) pairs in a junction table. Common use cases: content blocks that can attach to articles or pages, tags that apply to multiple entity types.'
    },
    { type: 'h3', text: 'Creating an M2A relation in the schema editor' },
    {
      type: 'ul',
      items: [
        'In Data Model, click a collection and add a new relation field.',
        'Choose Many-to-Any as the relation type.',
        'Name the junction table (e.g. page_content_blocks).',
        'Select the allowed collections — these are the target types the field can link to.',
        'Save. Nivaro creates the junction table with `item_collection` and `item_id` columns.'
      ]
    },
    { type: 'h3', text: 'API shape' },
    {
      type: 'pre',
      code: `// GET item with M2A field "content_blocks":
{
  "id": "page-uuid",
  "title": "Home Page",
  "content_blocks": [
    { "id": 1, "collection": "hero_banners",   "item": { "id": "...", "headline": "..." } },
    { "id": 2, "collection": "text_sections",  "item": { "id": "...", "body": "..." } },
    { "id": 3, "collection": "image_galleries","item": { "id": "...", "images": [...] } }
  ]
}

// Creating items with M2A nested write:
POST /api/items/pages
{
  "title": "Home Page",
  "content_blocks": [
    { "collection": "hero_banners",  "item": { "headline": "Welcome" } },
    { "collection": "text_sections", "item": { "body": "..." } }
  ]
}`
    },
    {
      type: 'note',
      text: 'M2A relations render in the item editor as a sorted list of "blocks" with a type-picker to add new ones. Drag handles allow reordering. Each block type expands to show its own fields inline.'
    }
  ]
}

export const upsertKeysGuide: DocSection = {
  id: 'upsert-keys',
  label: 'Natural Key (Upsert)',
  content: [
    { type: 'h1', id: 'upsert-keys', text: 'Natural Key (Upsert)' },
    {
      type: 'p',
      text: 'A collection can declare the columns that identify a record — its natural key. When a create arrives whose payload matches an existing row on every key column, the items service updates that row instead of inserting a duplicate. The collection stays one-row-per-key no matter which client writes: a form grid, the REST API, or a GraphQL integration that still sends one create per change.'
    },
    { type: 'h3', text: 'Config' },
    {
      type: 'pre',
      code: `// Stored on nivaro_collections.upsert_keys — a JSON array of column names
["project", "year"]

// PATCH /api/collections/budgets
{"upsert_keys": ["project", "year"]}

// Empty list = plain inserts (the default)`
    },
    {
      type: 'ul',
      items: [
        'Every key column must be present and non-empty in the create payload; otherwise the create inserts normally.',
        'The matched write runs as an update — update permission, row-level security, hooks, rules, validation and revision history all apply exactly as they do for PATCH.',
        'A key ending in `?` is OPTIONAL: when the payload leaves it out (or sends it empty) the match looks for a row where that column IS NULL — `["project", "year", "category?"]` keeps one un-categorised row per project-year AND one row per category. Optional keys alone never identify a record; at least one required key must be present.',
        'Pair it with a unique index on the same columns when the database must enforce the key as well.',
        'Configure it in Data Model → the collection → Settings → "Natural key (upsert)".'
      ]
    },
    { type: 'h3', id: 'synthetic-records', text: 'Synthetic records' },
    {
      type: 'p',
      text: 'Data Model → the collection → Settings → "Synthetic records" generates up to 200 test rows from the collection\'s OWN metadata: an existing row for every M2O relation (active users for user links), one of the declared choices for select fields, integers and amounts inside the validation min/max, dates inside a min/max-days-from-today rule, and made-up strings shaped by the field name (emails at example.com, 555 phone numbers, SYN- codes, short paragraphs for rich text). Audit stamps, computed fields, auto-ids, aliases and read-only fields are left alone; the plan lists what gets filled and what is skipped and why. Rows are created through the items service — rules, auto-ids, hooks and revisions apply — and every row carries the change reason `synthetic:<batch>`, which is how a batch is listed and sent to the trash later. Routes: `GET/POST /data-model/:table/synthetic`, `DELETE /data-model/:table/synthetic/:batch` (admin).'
    },
    {
      type: 'note',
      text: 'Example: `budgets` is keyed on (project, year). A partner integration that models every revised budget as a new record now lands as an in-place update with a revision snapshot, rather than a second row for the same year.'
    }
  ]
}

export const pickerFilterGuide: DocSection = {
  id: 'picker-filter',
  label: 'Relation Picker Filter',
  content: [
    { type: 'h1', id: 'picker-filter', text: 'Relation Picker Filter' },
    {
      type: 'p',
      text: 'A collection-level JSON filter expression that hides matching records from all M2O and M2M relation pickers targeting that collection. The filter is merged with any active cascade filter using `_and` before the options fetch. Existing FK references to excluded records are unaffected — they load and display normally.'
    },
    { type: 'h3', text: 'Config format' },
    {
      type: 'pre',
      code: `// Stored on nivaro_collections.picker_filter
// Example: hide records where is_disabled = true
{"is_disabled": {"_neq": true}}

// Example: hide archived records
{"status": {"_neq": "archived"}}

// Supports any Nivaro filter expression
{"_and": [{"active": {"_eq": true}}, {"region": {"_neq": "EU"}}]}`
    },
    { type: 'h3', text: 'Configuring in the admin UI' },
    {
      type: 'p',
      text: 'Collections → ✏ Edit on the collection → Settings tab → "Relation Picker Filter". Enter a JSON filter expression, click Save. The filter applies immediately to all pickers in every form.'
    },
    { type: 'h3', text: 'Scope' },
    {
      type: 'table',
      head: ['Applies to', 'Does NOT apply to'],
      rows: [
        ['M2O RelationPicker option list', 'Collection browser / filter bars'],
        ['M2M multi-select option list', 'API list reads (GET /items/:col)'],
        ['M2M single-select option list', 'GraphQL queries'],
        ['', 'The current-value label (fetched by ID, no filter)']
      ]
    },
    {
      type: 'note',
      text: 'This is UX curation, not security enforcement. Use `row_filter` RLS policies to restrict data access. Prefer attribute-based filters (`{"is_disabled":{"_neq":true}}`) over hard-coded ID exclusions — IDs break on data migration.'
    }
  ]
}

export const pickerExclusionsGuide: DocSection = {
  id: 'picker-exclusions',
  label: 'Hide from Pickers',
  content: [
    { type: 'h1', id: 'picker-exclusions', text: 'Hide from Pickers' },
    {
      type: 'p',
      text: 'A record can be hidden from every M2O and M2M relation picker without any schema change. It still shows in lists, queues, reports, search and the API; it is only no longer offered as a choice. Hidden records are stored in `nivaro_picker_exclusions` and left out whenever a picker fetches options with `?picker=1`.'
    },
    { type: 'h3', text: 'How to hide a record' },
    {
      type: 'p',
      text: '**From the record:** click "Hide from pickers" in the record header (admin) or the More menu (shared record form). The button then reads "Hidden from pickers"; click "Show in pickers" to offer it again.'
    },
    {
      type: 'p',
      text: '**From a list or queue row (administrators):** open the row\'s Actions menu → **Admin only** → "Hide from pickers", or "Show in pickers" on a record that is already hidden.'
    },
    {
      type: 'p',
      text: '**Many at once:** `POST /api/picker-exclusions/bulk` (below).'
    },
    {
      type: 'p',
      text: 'Administrators see hidden records in lists and queues in muted italics over a faint diagonal hatch; hovering the row says why.'
    },
    {
      type: 'p',
      text: 'Hide from pickers is not "inactive": nothing else about the record changes. A collection that has its own active column keeps it; an extension can turn that column into hidden-from-pickers (EFP does this for zones).'
    },
    { type: 'h3', text: 'Behavior on existing references' },
    {
      type: 'p',
      text: 'Hiding a record does not affect existing references. Forms that already point to a hidden record load and display it normally. The user can clear the field or pick a different value, but cannot re-select the hidden record.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/picker-exclusions/status/:collection/:itemId',
          'Check exclusion status for a single record.'
        ],
        [
          'POST',
          '/api/picker-exclusions',
          'Hide a record from pickers. Body: `{collection, item_id}`.'
        ],
        [
          'DELETE',
          '/api/picker-exclusions',
          'Show it in pickers again. Body: `{collection, item_id}`.'
        ],
        [
          'POST',
          '/api/picker-exclusions/batch-status',
          'Check multiple records. Body: `{collection, ids[]}`. Returns `{excluded: string[]}`.'
        ],
        [
          'POST',
          '/api/picker-exclusions/bulk',
          'Hide or show many records. Body: `{collection, ids[], exclude: boolean}`.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Read endpoints require authentication. Write endpoints require admin access.'
    }
  ]
}

export const contentOpsGridPresets: DocSection = {
  id: 'content-ops-grid-presets',
  label: 'Grid View Presets & Nested Relations',
  content: [
    { type: 'h1', id: 'content-ops-grid-presets', text: 'Grid View Presets & Nested Relations' },
    {
      type: 'p',
      text: "Two layout options for an O2M field rendered as an inline grid (interface `inline-table`) in the item editor: named view presets that switch which columns the grid shows, and a nested relation editor that lets a grandchild collection be edited from inside each row's expanded drawer. Both are configured per-field in Data Model, not by the end user."
    },
    {
      type: 'note',
      text: 'This is unrelated to the "Column Presets" user guide above — that feature is a per-user, self-service preset for which columns a COLLECTION BROWSER shows, saved to `nivaro_collection_presets`. Grid view presets are admin-configured on a single O2M FIELD\'s layout and only ever narrow an already-fixed column set.'
    },
    { type: 'h3', id: 'grid-view-presets', text: 'View presets (column_presets)' },
    {
      type: 'p',
      text: "A field's `options.column_presets` is an array of `{ name, columns }` objects. With two or more presets configured, the grid shows a segmented control above the table (and, in read-only grids, in its own strip since the normal toolbar row is skipped) letting the user switch which named subset of columns is visible. The active preset is remembered per grid instance in `localStorage`."
    },
    {
      type: 'pre',
      code: `{
  "column_presets": [
    { "name": "Summary", "columns": ["description", "amount", "status"] },
    { "name": "Full detail", "columns": ["description", "amount", "status", "unit_id", "notes", "created_by"] }
  ]
}`
    },
    {
      type: 'p',
      text: "A preset can only FILTER the columns the layout and field permissions already resolved for the grid — it can never reveal a column the layout hid or a role can't see. Naming a column outside that resolved set simply drops it from the preset silently. If the field now has fewer than two presets configured, the grid falls back to showing every resolved column rather than an empty table. If the remembered preset name was deleted or renamed but two or more presets still exist, the picker instead silently falls back to the first configured preset — not to the full column set."
    },
    {
      type: 'note',
      text: 'Switching presets is a VIEW change only. Saving a row always writes every field the layout resolved for that row, not just the currently visible preset columns — this matters because a row rule can autofill a field that the active preset happens to be hiding, and a mid-edit preset switch must never silently discard a value already typed into a column that just became hidden. A per-column aggregate footer, where configured, does follow the active preset — switching presets changes which totals are shown.'
    },
    { type: 'h3', id: 'grid-nested-relations', text: 'Nested relation editor (drawer_relations)' },
    {
      type: 'p',
      text: "A field's `options.drawer_relations` lists grandchild relations to surface inline. Expanding a row for edit shows one mini-grid per entry beneath it, letting the user add, edit, and delete grandchild records without leaving the parent form. Each entry is either a bare relation name, or an object adding a running-total hint:"
    },
    {
      type: 'pre',
      code: `{
  "drawer_relations": [
    "unit_workflows",
    { "field": "unit_materials", "hint": { "sum_field": "total", "cap_field": "budget" } }
  ]
}`
    },
    {
      type: 'p',
      text: '`field` names an O2M relation defined on the CHILD collection (the same collection the parent grid\'s rows belong to) — its target (the grandchild collection) is resolved from `nivaro_relations` the same way import templates resolve a relation-mode nested target. When a `hint` is set, the drawer header shows "remaining: cap − sum" — `cap_field` is read off the child row\'s own current value (the row being edited), `sum_field` is summed across every grandchild row/staged member currently shown, and the number turns red when it goes negative.'
    },
    {
      type: 'warn',
      text: 'The hint is a client-side display only — nothing stops the save. It is not a substitute for a sum_cap validation rule on the grandchild collection (see Aggregate cap rules); pair the two if the cap needs to actually be enforced, not just shown.'
    },
    {
      type: 'p',
      text: 'What actually happens on Add/Edit/Delete inside the drawer depends on whether the parent row it belongs to has been saved yet. Editing a NEW or still-pending row stages grandchild members client-side (reusing the same `__o2m_<field>` prefill staging contract import templates use — see Import Templates gotchas) and only creates them once the parent row itself is saved, so they correctly participate in an `inline-table` field\'s `save_mode: "pending"` batching (including a batch cancel, which discards the staged members along with the rest of the pending row). Editing an ALREADY-SAVED row\'s drawer depends on the outer grid\'s own save mode: under `save_mode: "immediate"` (the default), every Add/Edit/Delete is a live `POST`/`PATCH`/`DELETE` against the grandchild collection. Under `save_mode: "pending"`, drawer ops on an already-saved row stage too — as explicit created/updated/deleted ops keyed to that row\'s queued edit — and only flush (in that order, deletes last) when the outer batch is saved.'
    },
    {
      type: 'note',
      text: "Because staged drawer ops ride along with the parent row's queued edit, a batch cancel on the outer grid now discards them along with everything else queued for that row — there is no longer a saved-row drawer path that writes outside the outer grid's save mode."
    },
    { type: 'h3', text: 'Configuring in the admin UI' },
    {
      type: 'p',
      text: 'Data Model → table → hover the O2M field\'s chip in the Table Editor and click the gear icon → set Interface to Inline Table. Two additional sections appear in the same popover: "Column presets" (name + a multi-select of that grid\'s available columns per preset — reorder with the up/down arrows) and "Drawer relations" (pick a relation, then optionally a sum field and a cap field for the hint). A preset needs both a name and at least one column to be saved; an empty preset is dropped on save. A drawer relation needs a relation selected to be saved; the hint is only attached when BOTH sum field and cap field are set — leaving either blank saves the relation as a plain string with no hint.'
    },
    {
      type: 'note',
      text: "The Drawer relations picker offers only relations defined on this table pointing to a child collection. The sum field options come from that CHILD relation's target (the grandchild collection) — chosen fresh per row once a relation is picked, and reset whenever the relation changes since a new relation implies a new grandchild collection. The cap field options come from this table's (the child's) own numeric fields — a different collection than the sum field, on purpose, since the cap lives on the row itself, not the rows underneath it."
    },
    { type: 'h3', text: 'Row match panel' },
    {
      type: 'p',
      text: 'A third per-field option, `row_match_panel`, answers "which related record is this row matched to — and if none, why not?" inside the row editor. Point it at an O2M alias on the child collection (a request line\'s `po_line_items`) and list the columns to show for a match. For the unmatched case, describe how to find the nearest candidate: a filter over the target collection (with `$parent.<field>` tokens, so an M2M alias on the parent gives the linked purchase orders) and the keys the match rule compares. The panel then says which key disagrees with the nearest candidate — "PO 12345 line 3 differs — Amount: $500.00 here vs $520.00 on the PO" — or that no candidate carries that line number, or that the parent has nothing linked to match against yet.'
    },
    {
      type: 'pre',
      code: `{
  "row_match_panel": {
    "relation": "po_line_items",
    "title": "PO line",
    "columns": [
      { "path": "purchase_order.number", "label": "PO #" },
      { "path": "amount", "label": "Amount", "format": "currency" },
      { "formula": "{{amount}} - {{open_unbilled_amount}}", "label": "Billed", "format": "currency" }
    ],
    "candidates": {
      "filter": { "purchase_order": { "_in": "$parent.purchase_orders" } },
      "keys": [
        { "row": "line_number", "candidate": "line_number", "label": "Line #" },
        { "row": "line_type", "candidate": "line_type", "label": "Line type", "candidate_display": "line_type.type" },
        { "row": "amount", "candidate": "amount", "label": "Amount", "format": "currency" }
      ],
      "primary": "line_number",
      "parent_label": "PO",
      "parent_path": "purchase_order.number"
    },
    "no_parent_message": "No purchase order is linked to this record yet."
  }
}`
    },
    { type: 'h3', text: 'Unmatched related lines' },
    {
      type: 'p',
      text: 'Add `unmatched_banner` to a `row_match_panel` and the grid shows a banner when candidates exist that no row accounts for — "2 PO lines have no matching row here · lines 3, 4" — with one click that adds a row per missing line, built from `field_map` (row field ← candidate column or dotted path; `defaults` for literals). Rows stage in pending mode and write immediately otherwise, ordered like any bulk add. A candidate already linked to a row of this record, or agreeing with one on every match key (the next import will link it), does not count as missing.'
    },
    {
      type: 'pre',
      code: `"unmatched_banner": {
  "label": "PO line",
  "field_map": { "line_number": "line_number", "line_type": "line_type", "price": "unit_price", "quantity": "quantity", "item_description": "description" }
}`
    },
    { type: 'h3', text: 'Line-level SLA' },
    {
      type: 'p',
      text: "Optional and off by default: `options.line_sla` on an inline-table field names a child column that must be filled (`field`), how many calendar days a record gets (`days`) counted from the newest entry into `after_state` (or from its workflow start when absent), and a `label` for messages. Once `enabled` is true, rows still missing the field past the threshold carry an amber clock in the grid (hover says how long), the record's current owners get one in-app notification per day, and the daily digest lists the records. Completed records are never swept. The grid asks `GET /sla/line-aging?collection=&field=&parent_id=`; the sweep runs at 07:15 as `line-sla-sweep`."
    },
    { type: 'h3', text: 'Lines timeline and cell history' },
    {
      type: 'p',
      text: 'When a grid shows row revisions, two history entry points sit on the grid itself. The toolbar clock opens the **Lines timeline**: one history across every line of the record — adds, changes and deletes in order, newest first, with a save that flushed several lines shown as one event ("saved 3 lines · added 1, changed 2") that unfolds into per-line changes. A deleted line lists what it held and offers "Restore line", which opens a new row pre-filled with those values (nothing is saved until the row is saved, exactly like a normal add). "All lines to here" puts every line back to how it stood right after that save; this one writes immediately. The server keeps the newest 2,000 versions per record for this view and says so when older history was left out.'
    },
    {
      type: 'p',
      text: 'Any cell whose value someone changed after the line was created carries **cell history**: hovering shows "Price · changed 7m ago by Robert", and a small clock in the cell opens that row\'s history landed on the very version that changed it. Values a line was born with are left quiet, so the marks point at edits rather than at every filled field.'
    },
    { type: 'h3', text: 'Header summary chip' },
    {
      type: 'p',
      text: 'An inline-table field may carry `options.header_summary` (layout-local): a formula evaluated per child row on the server (expr-eval, `item.<column>` — "item.amount - item.allocated_total"), summed over the rows where it is positive, shown in the record header as a chip ("Unallocated · $1,240 · across 3 lines"). Clicking the chip switches to the step holding the grid and opens the first contributing row. The figure refreshes whenever a grid on the record saves. Keys: `label`, `formula`, `format` (currency | number), `positive_only` (default true), `count_label` ("lines"), `hide_when_zero` (default true).'
    },
    {
      type: 'p',
      text: 'Clicking the chip lists the contributing rows biggest-first (named by `row_label`, e.g. "Line {{line_number}} · {{item_description}}") and opens whichever you pick. Rollup header fields carry their own explainer beneath the value — "= 5 lines · 1 excluded (line type is not 4)" — whose popover lists the contributors, the rows the source filter left out with the reason, and per-source subtotals.'
    },
    { type: 'h3', id: 'grid-compare-series', text: 'Comparison series (compare_series)' },
    {
      type: 'p',
      text: 'An inline-table grid may carry `options.compare_series` (layout-local; grid ⚙ → Comparison series): an endpoint that reports, for the same rows and columns, what actually happened beside what the grid plans — a month × year forecast grid with invoiced spend under every month is the typical use. The grid stays domain-blind: the endpoint names the series ("Actual"), what the grid\'s own figures are called ("Forecast"), the noun for a detail row ("invoice"), which row key and columns it speaks about, which months are closed, the verdict to show and why, and any headline figures. `{{$parent.<field>}}` tokens in the endpoint read the record draft.'
    },
    {
      type: 'pre',
      code: `{
  "compare_series": { "endpoint": "/my-extension/actuals/{{$parent.id}}" }
}

// Endpoint response, under "data":
{
  "label": "Actual",
  "plan_label": "Forecast",
  "unit": { "one": "invoice", "many": "invoices" },
  "key_field": "year",
  "columns": ["january", "february", "…", "total"],
  "rows": [{ "key": 2026, "values": { "april": 438228.88 }, "details": { "april": [{ "id": 1, "label": "INV-1", "sub": "Vendor", "amount": 438228.88, "date": "2026-04-03", "tone": "warn", "note": "On hold", "meta": [{ "label": "PO", "value": "102-…" }] }] } }],
  "closed_through": "2026-09",
  "closed_rule": "A month closes 45 days before its end (payment terms).",
  "status": { "key": "good", "label": "On track", "tone": "ok", "reason": "Every closed month reconciles" },
  "figures": [{ "label": "Invoiced to date", "value": 4887306.79, "format": "currency" }],
  "facts": [{ "label": "Payment terms", "value": "Net 45 · PO", "tip": "A month closes 45 days before its end." }]
}`
    },
    {
      type: 'p',
      text: 'What renders, in both Edit and Summary mode: a second read-only line under every cell (the figure opens a popover listing the detail rows behind it — number, vendor, date, amount, tone and note), a signed delta in role colours where the two disagree (a closed month that disagrees is the reviewable case; an open month already over its plan is the alarming one; an open month still under plan stays quiet), closed months shaded, the verdict chip leading the figure strip with its reason on hover, a "Closed through" lock chip, the endpoint\'s `facts` as text chips right after it (a value that is not a number, such as the payment terms; `tip` shows on hover), the endpoint\'s figures as chips, an "Actual · closed" hint under each input in the row editor, a ghost row for any series key the grid has no row for ("No plan for this year"), and the series sum in the footer. An endpoint failure shows one quiet "unavailable" chip and leaves the grid alone.'
    },
    {
      type: 'p',
      text: 'Optional keys the endpoint may add: `series` — extra read-only lines under the actual (`[{key, label, hint, rows: [{key, values}]}]`, e.g. a "Committed" line for money on order but not yet invoiced; no delta, the hint shows on hover); `closed_locked` + `closed_locked_message` — closed columns render read-only in the row editor for non-admins (the writer refuses anything but the actual there; admins may edit, with a reason); `proposals` — suggested values for EMPTY cells (`[{id, label, reason, change_reason, rows: [{key, values}]}]`) rendered as an Apply / Dismiss banner above the grid: Apply stages the values onto empty, open cells only (a key with no grid row becomes a staged new row) with `change_reason` on every touched row, Dismiss is remembered per browser, and an applied-then-discarded proposal comes back on the next load.'
    },
    {
      type: 'p',
      text: 'Reconcile and carry forward: on a CLOSED column whose plan disagrees with its actual, the actual\'s popover (and the "Actual · closed" hint in the row editor) offers a one-click reconcile — "set <month> to the actual, move the remainder to <open month>" with the target chosen from the row\'s later open months and a prefilled reason ("Reconciled March 2026 to invoiced ($x) — moved $y to November"). It stages the change on pending-mode grids (the reason rides the row, so the save does not ask again) and writes it on immediate ones. The last column (the sum) also carries a "Closed Δ" line: plan vs actual summed over the row\'s closed months.'
    },
    {
      type: 'p',
      text: 'Spread remaining (`options.spread_remaining`) grew shape presets — Evenly, Front-loaded, Back-loaded, and "Like <previous key>" when the grid row one key below holds values (`presets` narrows the list) — skips columns the comparison series marks closed (the hint says how many), and has a grid-level twin in the toolbar ("spread across <keys>…", `across_rows: false` to hide it) that puts the remaining amount over every row\'s empty open cells, oldest row first, staging or writing per the grid\'s save mode.'
    },
    { type: 'h3', id: 'grid-row-split', text: 'Plan grid and category split (row_split)' },
    {
      type: 'p',
      text: "An inline-table grid that carries `options.row_split` (layout-local; grid ⚙ → Plan grid / row split) renders as a key × period plan grid instead of a row list: one block per key (a year), the plan and the comparison series as two lines named once in a frozen left column, full right-aligned figures that scroll horizontally, a frozen total. A block is EITHER one top-line row (the category column empty) or a set of category rows that add up to it, and the two can differ from key to key — so detail is optional and history stays valid. Cells are always editable (arrows, Enter, Tab, Escape, multi-cell paste) and every edit stages with the record's Save; the figure strip, sum cap, spread and comparison series configured on the same grid are reused."
    },
    {
      type: 'pre',
      code: `{
  "row_split": {
    "key_field": "year",
    "key_collection": "years",
    "category_field": "category",
    "category_collection": "categories",
    "category_label_field": "name",
    "categories": [1, 2],
    "value_fields": ["january", "february", "…"],
    "total_field": "total",
    "split_endpoint": "/my-extension/split/$parent.id"
  }
}`
    },
    {
      type: 'ul',
      items: [
        'Splitting and merging go through `split_endpoint`, so the rules stay with the writer: `GET` returns `{categories: [{id, label, cap, forecast, left}], can_split, shares}`; `POST …/split {<key_field>, shares?, reason, preview?}` returns (preview) or writes the category rows; `POST …/merge {<key_field>, reason}` folds them back. The grid shows the preview with editable shares and surfaces a `blocked` sentence verbatim.',
        'The comparison series may break its figures down by category: `rows[].by_category = { "<category id>" | "unclassified": { values, details } }`. Each category line compares against its own figures; an Unclassified line appears only when it holds something.',
        'A closed period whose plan disagrees with what happened opens a reconcile: set the period to the actual and put the difference in the next open period, evenly over the open periods, in proportion to the plan already there, or nowhere — previewed, with a reason, staged like any edit. A fifth choice, "Match forecast to actuals in the closed month, and I will manually edit the remaining amount", sets the period to the actual, moves nothing, and puts the cursor in the row\'s first open period so the person places the rest by hand (the EFP Forecast Worksheet\'s one-month popup offers the same). Nothing moves on its own.',
        'Opening a record with `?row=<child collection>:<row id>` (what a row-watch notification links to) switches to the grid, unfolds its section and flashes the line.'
      ]
    },
    { type: 'h3', text: 'Refused line changes' },
    {
      type: 'p',
      text: 'In a grid that saves as you go, a line the server refuses to add, change, reorder or delete never fails quietly: a toast names the reason in the server\'s own words (for example "This bid has been sent on; its lines can no longer be changed."), with the reference for support behind Copy details. The grid then shows exactly what was saved; a line being edited stays open with what was typed.'
    },
    { type: 'h3', text: 'Fill the screen' },
    {
      type: 'p',
      text: "An inline-table field may carry `options.fill_viewport: true` (layout-local; grid ⚙ → Grid → Fill the screen): the grid takes exactly the space left on the page, so the page itself does not scroll and everything under the grid (other fields, the card's padding) stays in view; never under 320 px (below that the page scrolls as before). Inside it the rows scroll between a header row pinned at the top and the totals row and + Add row pinned at the bottom, and the table reaches the bottom edge even with no lines. It is measured when the grid shows and again whenever the window or anything on the page changes size; a grid on a tab that is not open is not measured. Phones keep the grid at its own height, so the page is the only thing that scrolls. Meant for a grid that has a tab of its own."
    },
    { type: 'h3', text: 'Row lints' },
    {
      type: 'p',
      text: 'An inline-table field may carry `options.row_lints` (layout-local): per-row consistency checks judged in the browser — when the first condition holds the second must too (`{label, when: {field, op, value}, expect: {field, op, value}}`, ops eq / neq / in / null / nnull, M2O values compared as ids). A row that fails gets an amber marker beside its line number naming the lint, on saved and staged rows alike. A typical lint checks that a Labor line carries a Services PO line type and a Materials line a Goods one.'
    },
    {
      type: 'h3',
      id: 'grid-cascade-swap',
      text: 'Cascade swap on unavailable (parent_cascades[].on_unavailable)'
    },
    {
      type: 'p',
      text: 'A parent → child picker cascade (`options.parent_cascades`, Data Model → grid field ⚙ → Cascade from parent) can carry `on_unavailable`: when the USER changes the parent field on the record and a row’s current value is no longer offered under the new parent, the row is re-pointed instead of just flagged amber. The replacement is the target row that keeps the `keep` columns of the old value and takes the `replace` columns from the parent’s defaults (each entry uses the pinned_options shape — `parent_field`, `parent_collection`, `source_field`, optional `when` over `$parent.*` fields — first entry with a value wins). The grid then runs its row rules with the child field as the changed field, so every downstream derivation follows, and writes through its normal path (staged on pending-mode grids and new records, PATCHed on immediate grids). A record that merely loaded with a stale value is never touched; a value with no matching option stays flagged.'
    },
    {
      type: 'pre',
      code: `{
  "parent_field": "project",
  "child_field": "category",
  "on_unavailable": {
    "keep": ["sub_category"],
    "replace": {
      "core_category": [
        { "when": { "field": "$parent.workflow_source", "op": "eq", "value": "1" }, "parent_field": "project", "parent_collection": "projects", "source_field": "default_core_category_p2" },
        { "parent_field": "project", "parent_collection": "projects", "source_field": "default_core_category" },
        { "parent_field": "project_type", "parent_collection": "project_types", "source_field": "default_core_category" }
      ]
    },
    "label": "Category"
  }
}`
    },
    { type: 'h3', text: 'Header freshness' },
    {
      type: 'p',
      text: 'Plain header fields show when they were last changed and by whom under the value ("3d ago", "2h ago · import (Bid Import)"), from the newest revision that touched that field; a value written by an import, an integration identity or the system is tinted amber so a stale figure reads as stale. Fields nobody changed since creation show nothing. Rollup header fields carry their explainer instead.'
    },
    { type: 'h3', text: 'Line provenance from imports' },
    {
      type: 'p',
      text: 'A line that came in through a file import keeps that fact: the import stamps `import:<template>:<file id>` as the create\'s change reason, so the line\'s history reads "Imported via Bid Import" with a link to the source file, and the grid marks the row with a small file glyph whose tip says which import created it, when, and by whom. API clients get the same by sending `_change_reason` on a create.'
    }
  ]
}

export const contentOpsChangeReasons: DocSection = {
  id: 'content-ops-change-reasons',
  label: 'Change Reasons',
  content: [
    { type: 'h1', id: 'content-ops-change-reasons', text: 'Change Reasons' },
    {
      type: 'p',
      text: "A collection can require a short justification whenever certain fields change (a forecast's months, a budget figure). The requirement is `nivaro_collections.change_reason_config` (Table Editor → Settings → Change reason) and is enforced in the items service: a write that changes a listed field without a `_change_reason` is refused with `422 CHANGE_REASON_REQUIRED`, and the reason a client then supplies is stripped from the payload and stored on the activity row, so it shows in the revision history and on the record's Notes."
    },
    {
      type: 'table',
      head: ['Key', 'Meaning'],
      rows: [
        [
          '`fields`',
          "Fields whose change demands a reason (judged on the caller's own payload — machine-derived writes never prompt)."
        ],
        ['`reasons`', 'Preset reasons offered as a pick list.'],
        ['`allow_free_text`', 'Whether a typed reason is accepted (default true).'],
        [
          '`context_fields`',
          'Identity fields echoed into the challenge so the prompt names WHICH record: `["year"]` on a yearly budget collection makes the dialog read "You changed January for Year 2026".'
        ],
        [
          '`on_create`',
          'Also demand a reason when a NEW record arrives with any flagged field filled — a new budget year on an existing project prompts like an edited month.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'The shared `ChangeReasonDialog` handles the 422 everywhere records are edited — the record form, inline grids (edits and new rows), and headless apps built on @nivaro/react — and retries the same write with the reason attached. Natural-key upserts (a create that matched an existing row) supply their own stated reason instead of prompting, since the caller could not know it was editing.'
    },
    {
      type: 'pre',
      code: `{
  "fields": ["january", "february", "…", "december"],
  "reasons": ["Material lead time shifted", "Vendor or contractor delay", "Correcting a data entry error"],
  "allow_free_text": true,
  "context_fields": ["year"],
  "on_create": true
}`
    }
  ]
}
