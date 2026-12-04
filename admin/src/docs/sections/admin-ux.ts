import type { DocSection } from '../types.js'

export const adminUxGlobalSearch: DocSection = {
  id: 'global-search',
  label: 'Global Search (Cmd+K)',
  content: [
    { type: 'h1', id: 'global-search', text: 'Global Search (Cmd+K)' },
    {
      type: 'p',
      text: 'Press Cmd+K (Ctrl+K on Windows/Linux) anywhere in the admin UI to open the command palette. Search runs across every collection you have read access to, admin pages, and quick actions. Results are ranked by relevance and category as you type, with RBAC enforced on all item results.'
    },
    {
      type: 'h3',
      id: 'global-search-usage',
      text: 'Searching'
    },
    {
      type: 'p',
      text: 'Type a query and results appear in real-time. Use arrow keys to navigate, Enter to select. Ctrl+Enter for new-item quick action in selected collection.'
    },
    {
      type: 'pre',
      code: `// Keyboard shortcuts
Cmd+K (or Ctrl+K)     Open command palette
Arrow Up/Down          Navigate results
Enter                  Select highlighted result
Escape                 Close palette
Cmd+N                  Quick "Create in [collection]" (collection-filtered)`
    },
    {
      type: 'h3',
      id: 'global-search-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `GET /api/global-search?q=acme

// Response
{
  "data": {
    "records": [
      { "collection": "customers", "display_name": "Customers", "id": "cust-123", "label": "Acme Corp",
        "snippet": "Acme Corp", "matched_field": "name", "matched_label": "Name",
        "matched_value": "Acme Corp", "score": 340, "mine": true, "updated_at": "2026-10-27T14:02:00Z" }
    ],
    "exact": null,
    "suggestions": [],
    "query": { "text": "acme", "scope": null, "filters": [] },
    "people": [
      { "id": "9F1C…", "first_name": "Ana", "last_name": "Acme", "email": "ana@example.com", "title": "Buyer", "department": "Procurement" }
    ],
    "pages": [{ "label": "SLA Rules", "path": "/deadlines" }],
    "actions": [{ "label": "New customer", "path": "/collections/customers/new" }],
    "semantic": []
  }
}

// matched_*: the field the text was found in and its value as you may read it (a field
// your role cannot read is never matched). score: exact id 1000 > equals 300 > starts
// with 200 > a word starts with 160 > contains 100 > near spelling 20–60, plus +40 when
// it is yours (you created it, are a named owner on it, or opened it from search in the
// last 30 days — mine: true) and up to +55 when other people opened it for this query.
// Boosts only reorder results you can already see.

// Exact id: a one-token query with a digit (AB26-77260, B1234-2, PO-00042) equal to a
// business-id column (string *_id / *_number / *_no, numeric *_number for digits) comes
// back as data.exact (exact: true) and first in records. Scoped, the record id too.
// A record that only REFERS to the id (a workflow's project_id) ranks under the record
// whose label shows it (the project) and is not marked exact.
// Tables over 500,000 rows are never scanned, but answer an id (or its first 4+
// characters) through the id columns an index leads, plus browser_config.search_fields
// columns an index leads: an invoice number finds its invoice, read as you.
GET /api/global-search?q=AB26-77260

// Time budget: every part of the answer (each big collection, the exact-id pass, people,
// meaning matches, comments, files…) runs side by side under one budget (1.8 s,
// SEARCH_BUDGET_MS). A part still running at the deadline is stopped and left out; the
// answer then names it in "partial" (collection names, "small tables", or people /
// semantic / comments / files / videos / docs / chat / config). An exact id found through
// an index ends the wait 0.3 s later — the remaining scans are cut. Those are named in
// "trimmed", not "partial": the answer is known, so no "took too long" warning.
// No "partial" = complete.
// "partial": ["line_items", "comments"]

// Typo tolerance: when fewer than 3 results matched, a near-spelling pass over name
// columns (tables up to 200k rows) adds hits below every real match; suggestions then
// lists the closest names ("did you mean").

// Prefix scopes: search one collection. "@" = people only. The map is config:
// nivaro_settings.search_scopes (when the column exists) and/or the "search_scopes" key
// of this instance's settings overrides, e.g. {"wf":"workflows","ir":"inventory_request"}.
GET /api/global-search?q=wf: canton
GET /api/global-search?q=@ana

// Field filters: field:value (the field key or its label, e.g. vendor-name:acme). Text
// fields contain, numbers/booleans equal, comparisons with >= <= > < (amount:>=10k),
// dates take ranges (due:2026-10, due:last-week). Unscoped, a filter searches only the
// collections that have that field. Scoped, bare amounts ($12,500 exact, 12.5k ±5%) and
// dates (Oct 2026, 2026-10, last week, this month, today) go to the collection's money
// and created-date fields. Filters run through the items service as you; a token that
// names no readable field stays search text. data.query.filters lists what applied:
GET /api/global-search?q=wf: status:open $12,500
// "query": { "text": "", "scope": "wf", "filters": [
//   { "field": "status", "label": "Status", "op": "contains", "value": "open" },
//   { "field": "total_amount", "label": "Total", "op": "eq", "value": "12500" } ] }

// labels=1 (on all three): match only the fields each record's label shows (its display
// template), plus the collection's browser_config.label_search_fields, so every hit
// visibly contains the text (or names the extra field it matched in matched_label).
// Collections whose label shows no text field sit out.
GET /api/global-search?q=acme&labels=1

// Preview pane: label, pipeline state, current owners and up to 6 fields (the form's
// header fields, else the display template's), read as you; 404 when you cannot open it.
GET /api/global-search/preview?collection=customers&id=cust-123
{ "data": { "collection": "customers", "id": "cust-123", "label": "Acme Corp",
  "state": { "label": "In review", "color": "#00ceff" }, "owners": [{ "id": "…", "name": "Sam Ray" }],
  "fields": [{ "label": "City", "value": "Denver" }], "updated_at": "…", "updated_by": "Ana Acme" } }

// Linked records for the preview's "Linked" section, both ways, read as you: what the record
// points at (project, vendor …), what points at it, and what a junction links (a PO's
// workflows). Up to 5 per group with the group's total; groups you cannot read are left out;
// system and junction tables never listed. 404 when you cannot open the record itself.
GET /api/global-search/preview/linked?collection=purchase_orders&id=158658
{ "data": [ { "collection": "workflows", "title": "Workflows", "direction": "from", "total": 1,
    "items": [{ "id": "372896", "label": "MM26-67370" }] },
  { "collection": "projects", "title": "Projects", "direction": "to", "total": 1,
    "items": [{ "id": "7917", "label": "201174 - FREEDOM REGION METRO E" }] } ] }

// Labels for records shown without one (recents / pins saved with a bare id), read as you,
// batched (at most 100). A record never shows its id: its label, else a business id
// column (workflow_id…), else the collection's name alone — also when you cannot read it.
// Every record label search returns follows the same rule.
GET /api/global-search/labels?refs=workflows:370880,cifa_items:39
{ "data": { "workflows:370880": "CM26-80394", "cifa_items:39": "Cifa Items" } }

// What was opened (feeds learned ranking; log_id = the search-analytics log row, when known).
POST /api/global-search/click { "q": "acme", "collection": "customers", "id": "cust-123", "position": 0, "log_id": 812 }

// Saved searches — your own, in your preferences (at most 25).
GET    /api/global-search/saved
POST   /api/global-search/saved { "name": "Open WFs", "q": "wf: status:open", "scope": "wf" }
DELETE /api/global-search/saved/:id

// Tabs: each collection's match count, counted as the caller (RBAC, row filters, User Scopes).
// Pass the collections the first answer's records came from. counts and records read the
// same scopes and field filters as the main search (a tab is scoped to its collection).
GET /api/global-search/counts?q=acme&collections=customers,orders
{ "data": [{ "collection": "customers", "display_name": "Customers", "count": 41 }] }

// One collection's matches, a page at a time (limit 1–50, default 25), newest first.
GET /api/global-search/records?q=acme&collection=customers&offset=0&limit=25
{ "data": [{ "collection": "customers", "display_name": "Customers", "id": "cust-123", "label": "Acme Corp", "snippet": "Acme Corp" }], "total": 41 }`
    },
    {
      type: 'h3',
      id: 'global-search-behavior',
      text: 'Search Behavior'
    },
    {
      type: 'ul',
      items: [
        'Record results are read as you: only collections you can read, and only rows your row filters and User Scopes let you open. Your access is applied before the best matches are picked, so someone limited to some zones finds every match in those zones even when the newest matches are elsewhere',
        'An id’s number part finds it: “81137” finds HQ26-81137 as an exact match (digits only, at least three, on the id the record’s label shows)',
        'Ranking: an exact match on a searched column first, then a prefix match, then the newest',
        'People: up to 6 matches on first name, last name, email or job title, opening the person’s profile. Non-administrators see only directory details and never suspended, redacted, placeholder or service accounts; administrators also find suspended and service accounts, marked with a chip',
        'Page results index the admin routes (Collections, Workflows, Pipelines, etc.)',
        'Actions include quick-create for each collection you can create in'
      ]
    },
    {
      type: 'h3',
      id: 'global-search-integration',
      text: 'Integration'
    },
    {
      type: 'p',
      text: 'Global search is built into AppLayout header and available on every admin page. No SDK method needed — it is UI-only and uses the same backend search as collection browser keyword filtering.'
    },
    { type: 'h2', id: 'global-search-analytics', text: 'Search analytics' },
    {
      type: 'p',
      text: 'Administrators can see what people search for under Insights → Usage → Search (`/analytics/search`). Searches typed into Cmd+K and into a collection list’s search box are logged with the query text, how many results came back, how long it took and, when the person opens one, whether it was a record or a page (the collection and id, never the record’s content). The page lists the top searches, searches that found nothing, searches where results appeared but nothing was opened, and slow searches, with a link beside each empty search to try it in the list, check which fields the list searches, or ask the assistant where the thing lives.'
    },
    {
      type: 'ul',
      items: [
        'Search text is personal data: only administrators can read it, and rows are deleted after 60 days (`SEARCH_LOG_RETENTION_DAYS`, 1–3650). The search results themselves are never stored.',
        'Stored in `nivaro_search_log` (migration 485). `GET /api/search-analytics/summary?days=` (admin); signed-in clients log with `POST /api/search-analytics/log` and add the opened result with `POST /api/search-analytics/log/:id/open` (only the person who ran the search can).',
        'Searches under two characters are not logged. The same words searched in two different collections are listed separately, since each has its own fix.'
      ]
    },
    { type: 'h3', id: 'global-search-synonyms', text: 'Synonyms' },
    {
      type: 'p',
      text: 'A synonym is a group of words that mean the same thing to the people searching, such as “PO” and “purchase order”. A search for any word in a group also finds records that match the others: in a list’s search box, in pickers, in Cmd+K and in the cross-collection search. A group can apply everywhere or to one collection’s searches only. Add one from **Add a synonym** beside a search that found nothing (prefilled with the words people changed when they searched again within three minutes and found something; the row then shows “then tried …”), or in the **Synonyms** card at the bottom of Search Analytics, where groups are edited and deleted.'
    },
    {
      type: 'ul',
      items: [
        'Synonyms only widen the words a search tries. The fields searched and every permission, row filter and user scope stay the same, so a synonym never shows anyone a record they could not already find by typing the other word.',
        'Multi-word terms work as one unit: with “purchase order” = “po”, a search for “purchase order 4471” also finds “po 4471”. Each word of a search is still required, as before.',
        'Adding a group that shares a word with an existing group of the same scope merges into it. A group holds 2–10 words, stored lower-case.',
        'Changes apply at once on the server that saved them and within 30 seconds on the others. Once a synonym covers an empty search, the Found nothing row shows “Synonym added” with a link to try it.',
        'Stored in `nivaro_search_synonyms` (migration 498; configuration, so it travels with config promotion). Admin routes: `GET/POST /api/search-analytics/synonyms` (POST body `{terms, collection?, note?}`, 201 new / 200 merged), `PATCH/DELETE /api/search-analytics/synonyms/:id`.'
      ]
    },
    // ── A3 search block (label search fields, why, full-text) ──
    { type: 'h3', id: 'global-search-label-fields', text: 'Label search fields' },
    {
      type: 'p',
      text: 'A search limited to labels (`GET /api/global-search?labels=1`, the portal’s search bar) finds a record only by what its label shows. When a label is just a number, nobody finds the record by its name or project. **Table Editor → Settings → Collection Browser → Label search fields** lists extra text fields such a search also matches; the line under the picker says what a labels-only search will match with the current choice.'
    },
    {
      type: 'ul',
      items: [
        'Stored as `browser_config.label_search_fields` (a list of field names) on the collection. Unset or empty = the label alone, as before.',
        'Only text fields of the collection count; any other name is ignored. Each person still matches only fields they may read, so a label search field never reveals a value someone could not already see.',
        'Read on the server with `labelSearchFieldsOf(browserConfig)` (services/search-fields.ts); `withLabelSearchFields(labelColumns, configured, textColumns)` adds them to the label columns.'
      ]
    },
    { type: 'h3', id: 'global-search-grouped', text: 'Grouped rows and other systems’ ids' },
    {
      type: 'p',
      text: 'Some records are many rows that people search for as one thing — an invoice is one row per line. `browser_config.search_group_by` names the field those rows share, and Cmd+K shows one row per value (“7 lines”). Group by the field that really identifies the thing (an invoice’s own id), not by a number several of them can share: four vendors can each send an invoice numbered 10020.'
    },
    {
      type: 'ul',
      items: [
        '`browser_config.search_group_detail`: up to three fields, or one relation hop such as `vendor.name`, that tell grouped rows apart. Each row’s second line reads them as the person searching (“DEPLOYMENT TECHNOLOGIES INC · Oct 12, 2026”); a value they cannot read is left out.',
        '`browser_config.search_internal_fields`: fields that hold another system’s ids (a Fusion invoice id). A whole id pasted into search still finds its record, but these fields are never matched by their start or contents and their values are never shown in results.',
        'Several records with the same exact value are all offered, newest first; none is marked as the one exact match.'
      ]
    },
    { type: 'h3', id: 'global-search-why', text: 'Why can’t they find it?' },
    {
      type: 'p',
      text: 'On Search analytics, **Why can’t they find it?** takes a person and the words they searched for. It runs the search as you and as them, collection by collection, and where they find fewer records it says what hides the rest — their role cannot view the collection, a row rule on their role, an access filter (User Scope, with the values they are limited to), or a match only in a field their role cannot read — with up to three example records you can open. Nothing is changed and the person is not told.'
    },
    {
      type: 'ul',
      items: [
        '`GET /api/global-search/why?q=&user_id=[&collection=a,b][&labels=1]` (administrators only; 403 otherwise) → `{ data: { q, user: {id, name, status, role_name, is_admin}, totals: {admin, user, hidden}, collections: [{ collection, display_name, admin_count, user_count, hidden, reasons: [{type, message, dimension_label?, allowed_values?, samples}], samples: [{id, label, reasons}] }] } }`.',
        'Counts use the same per-collection match counts as the search tabs, read as each person; the reasons come from the same access checks as “Explain as user” on a record. Reason types: `permission`, `row_filter`, `scope`, `scope_strict`, `fields`, `unknown`.',
        'An administrator target finds what you find. A suspended or inactive account is flagged: they cannot sign in to search at all.'
      ]
    },
    { type: 'h3', id: 'global-search-fts', text: 'Full-text indexes (optional)' },
    {
      type: 'p',
      text: 'A contains search reads every row of a table. Where a database administrator has built a SQL Server full-text index, search can answer from it instead. Nivaro never creates one on its own: `node scripts/search-fts.mjs --plan` lists collections with long text columns and their row counts; `--execute --table <t> --columns a,b` prints the statements and runs them only with `--yes`; `--drop --table <t> --yes` removes one.'
    },
    {
      type: 'ul',
      items: [
        'Production databases that publish replication: full-text changes go to the DBA first.',
        'A full-text search matches the start of words (“budg” finds “budget”), not any part of a word, and a just-saved row can take a few seconds to be found. Number and code columns stay on the ordinary contains search.',
        'The server checks which indexes exist every 5 minutes (`ftsAvailable` in services/search-fts.ts) and ignores an index until its first population has finished.'
      ]
    },
    { type: 'h3', id: 'global-search-config', text: 'Finding configuration in plain words' },
    {
      type: 'p',
      text: 'Administrators can ask search where something is set up — “where is the Fusion push for IRs set up”, “which rule makes Zone required on POs” — and the **Settings & config** results link to the exact screen: the field on the collection’s Fields tab, the layout open in the editor, the Rules tab, the flow, the payload template, the role. Question words are ignored, plurals fold (“IRs”, “POs”) and a collection answers to its initials (Inventory Request → IR).'
    },
    {
      type: 'ul',
      items: [
        'What is found, by name and label only: collections, fields (label, note), required fields and validation rules, cascade filters, layouts (name, sections, placed fields, “required on this form”), pipelines (states, transitions), flows (name, trigger and its collections, step names, the external API endpoint a step calls), field rules, alerts, automation rules, queues, dashboards and reports, custom queries, external APIs and endpoints, payload templates, import definitions, webhooks, roles and their permissions, and the Settings sections. Never a secret, header, URL, SQL text, body or stored value.',
        'Everything stored is for administrators only; other people find only their own screens (Profile notification rules, out of office, personal defaults, notification subscriptions).',
        'On the full search page a question of three or more words also asks `GET /api/global-search/config?q=&ai=1`. When its keywords find little and AI is set up, one AI call rewrites the question into keywords, kinds and a collection (it is sent the question and the collection names, nothing else; the answer is kept for 10 minutes) and the page says how it was read. With AI off, the keyword answer is all there is. Cmd+K never calls the AI.',
        'Deep links: `/data-model/<collection>?tab=fields&field=<name>`, `?tab=groups&layout=<id>`, `?tab=rules`, `?tab=settings`, `/roles?role=<id>`, `/settings?section=<id>`, `/imports?definition=<key>`, `/external-apis/<id>/payloads/<key>`.',
        'The index is rebuilt at most once a minute per instance, so a change made a moment ago may take a minute to be found.'
      ]
    }
  ]
}

export const adminUxSavedViews: DocSection = {
  id: 'saved-views',
  label: 'Saved Views',
  content: [
    { type: 'h1', id: 'saved-views', text: 'Saved Views' },
    {
      type: 'p',
      text: 'Named collection browser states (filters, sort, visible columns) can be saved and shared. Saved views appear as pills above the filter bar for instant access, and support private, workspace-wide, or role-based visibility. This feature eliminates the need to rebuild complex filter combinations repeatedly.'
    },
    {
      type: 'h3',
      id: 'saved-views-crud',
      text: 'Creating and Managing Views'
    },
    {
      type: 'p',
      text: 'Configure your browser view (apply filters, set sort, select columns), then click "Save view". Assign a name and choose visibility: personal (private), shared (all users), or role-scoped (specific roles). Each view is a snapshot stored in `nivaro_saved_views`.'
    },
    {
      type: 'pre',
      code: `POST /api/saved-views
{
  "collection": "orders",
  "name": "High-value pending",
  "filters": {
    "_and": [
      { "total": { "_gt": 5000 } },
      { "status": { "_eq": "pending" } }
    ]
  },
  "sort": [{ "field": "created_at", "direction": "desc" }],
  "visible_columns": ["id", "customer", "total", "status", "created_at"],
  "visibility": "shared",
  "role_ids": null
}

// Response
{
  "id": "view-123",
  "collection": "orders",
  "name": "High-value pending",
  "created_by": "user-456",
  "created_at": "2026-06-15T10:30:00Z",
  "visibility": "shared"
}`
    },
    {
      type: 'h3',
      id: 'saved-views-loading',
      text: 'Loading and Switching'
    },
    {
      type: 'p',
      text: 'Saved view pills appear above the filter bar when you open a collection. Click any pill to apply its filters, sort, and column selection. The browser state updates instantly without reloading.'
    },
    {
      type: 'pre',
      code: `// Get all saved views for a collection
GET /api/saved-views?collection=orders

// Response
{
  "views": [
    {
      "id": "view-123",
      "name": "High-value pending",
      "visibility": "shared",
      "created_by": "user-456"
    },
    {
      "id": "view-124",
      "name": "My drafts",
      "visibility": "private",
      "created_by": "current-user"
    }
  ]
}

// Load specific view
GET /api/saved-views/view-123

// Returns full view config with filters, sort, columns`
    },
    {
      type: 'h3',
      id: 'saved-views-permissions',
      text: 'Visibility and Permissions'
    },
    {
      type: 'ul',
      items: [
        'Private: only the creator sees and can edit/delete the view',
        'Shared: visible to all users with read access to the collection; only creator and admins can edit/delete',
        'Role-scoped: visible only to members of specified roles; only creator and admins can edit/delete',
        'Users can create views if they have read access to the collection'
      ]
    },
    {
      type: 'h3',
      id: 'saved-views-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/saved-views              Create view
GET /api/saved-views?collection=X  List views for collection
GET /api/saved-views/:id           Get view details
PATCH /api/saved-views/:id         Update view (creator/admin only)
DELETE /api/saved-views/:id        Delete view (creator/admin only)`
    },
    {
      type: 'note',
      text: 'Saved views are lightweight snapshots — they do not create named queries or stored procedures. On load, the browser applies the stored filter/sort/columns to a normal collection list request.'
    },
    { type: 'h2', id: 'saved-views-current-user', text: 'Views that mean “me”' },
    {
      type: 'p',
      text: 'A condition value of `$CURRENT_USER` (on its own, or as one item of a list) becomes the reader’s own user id when the list is read, so one shared view such as “My open bids” (`internal_contact` any of `$CURRENT_USER`) shows every person their own records. It is resolved on the server for every list read of `?conditions=` (pills, counts, exports alike); under View-as it is the person viewed as, and a read with no person matches nothing. A saved filter may also carry one `valueLabels` entry to name its value on the chip (“Me”, “7 days” for a `$aging` of 168 hours).'
    },
    { type: 'h2', id: 'saved-views-copy-as', text: 'Copy as curl, SDK or GraphQL' },
    {
      type: 'p',
      text: "The code button beside Refresh renders the list request the browser is making — the applied filters, search, sort and page — three ways: a curl command, an SDK call (`readItems` with the equivalent `filter`), and a GraphQL document that reads the rows and the total. A record's header carries the same button for the single-record forms. The visible columns become the GraphQL selection; a related column nests. Every snippet names `NIVARO_TOKEN` in place of a token — the viewer's own never leaves the page."
    }
  ]
}

export const adminUxImportFromUrl: DocSection = {
  id: 'import-from-url',
  label: 'Bulk Import from URL',
  content: [
    { type: 'h1', id: 'import-from-url', text: 'Bulk Import from URL' },
    {
      type: 'p',
      text: 'The import wizard supports fetching CSV or JSON data directly from a URL. Paste a link in the "From URL" tab, and the server downloads it and feeds it into the standard import queue. Column mapping, duplicate handling, and live progress work identically to file uploads.'
    },
    {
      type: 'h3',
      id: 'import-from-url-workflow',
      text: 'Workflow'
    },
    {
      type: 'ul',
      items: [
        'Navigate to Imports → New → "From URL" tab',
        'Select target collection',
        'Paste a public CSV or JSON URL',
        'Map columns to fields (or use AI suggestion)',
        'Choose duplicate strategy (skip/update/error)',
        'Review and confirm'
      ]
    },
    {
      type: 'p',
      text: 'The server fetches and validates the file, then enqueues an import job. Progress is tracked live in the UI via Socket.io.'
    },
    {
      type: 'h3',
      id: 'import-from-url-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/imports/from-url
{
  "collection": "products",
  "url": "https://example.com/exports/products.csv",
  "column_map": {
    "SKU": "sku",
    "Product Name": "name",
    "Unit Price": "price"
  },
  "duplicate_strategy": "update",
  "id_field": "sku"
}

// Response (enqueued job)
{
  "id": "job-123",
  "collection": "products",
  "status": "in_progress",
  "progress": {
    "processed": 0,
    "total": 1500
  },
  "created_at": "2026-06-15T10:30:00Z"
}`
    },
    {
      type: 'h3',
      id: 'import-from-url-supported-formats',
      text: 'Supported Formats'
    },
    {
      type: 'ul',
      items: [
        'CSV: RFC 4180, auto-detected headers from first row, UTF-8 encoding',
        'JSON: array of objects `[{col1, col2, ...}, ...]` or newline-delimited JSON (NDJSON)',
        'TSV: tab-delimited, auto-detected'
      ]
    },
    {
      type: 'h3',
      id: 'import-from-url-security',
      text: 'Security'
    },
    {
      type: 'ul',
      items: [
        'URL must be publicly accessible (SSRF-guarded: private IPs, loopback, link-local rejected)',
        'File size limited to 100MB',
        'Only admin users can initiate imports',
        'Credentials in URLs are logged and should not be used — use signed URLs or public endpoints'
      ]
    },
    {
      type: 'warn',
      text: 'SSRF Protection: requests to 127.0.0.1, 192.168.*, 10.0.0.0/8, link-local, or metadata endpoints (AWS, GCP, Azure) are rejected. Use publicly accessible, non-authenticated URLs.'
    }
  ]
}

export const adminUxAiMapping: DocSection = {
  id: 'ai-field-mapping',
  label: 'AI Field Mapping',
  content: [
    { type: 'h1', id: 'ai-field-mapping', text: 'AI Field Mapping (Import Wizard)' },
    {
      type: 'p',
      text: 'In the import wizard\'s mapping step, click "Map with AI" to have Claude automatically suggest column-to-field mappings. Send CSV headers and a data sample, receive confidence-ranked suggestions, and accept/edit before importing. This accelerates large bulk imports with complex headers.'
    },
    {
      type: 'h3',
      id: 'ai-mapping-workflow',
      text: 'Workflow'
    },
    {
      type: 'ul',
      items: [
        'Upload or paste CSV/JSON data',
        'Arrive at mapping step — click "Map with AI"',
        'Claude analyzes headers and sample rows, returns suggested mappings with confidence scores',
        'Review suggestions: green checkmarks (high confidence), yellow warnings (medium), or edit manually',
        'Click "Apply mappings" to accept all or keep selected edits'
      ]
    },
    {
      type: 'h3',
      id: 'ai-mapping-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/ai/map-columns
{
  "collection": "products",
  "headers": ["SKU", "Product Name", "Unit Price", "Stock Qty", "Category"],
  "sample": [
    ["PROD-001", "Widget Pro", "49.99", "150", "Tools"],
    ["PROD-002", "Gadget Plus", "29.99", "200", "Electronics"]
  ]
}

// Response
{
  "mappings": [
    { "column": "SKU", "field": "sku", "confidence": 0.98 },
    { "column": "Product Name", "field": "name", "confidence": 0.97 },
    { "column": "Unit Price", "field": "price", "confidence": 0.96 },
    { "column": "Stock Qty", "field": "inventory_count", "confidence": 0.92 },
    { "column": "Category", "field": "category_id", "confidence": 0.85, "warning": "requires relation lookup" }
  ],
  "unmapped_columns": []
}`
    },
    {
      type: 'h3',
      id: 'ai-mapping-confidence',
      text: 'Confidence Scoring'
    },
    {
      type: 'ul',
      items: [
        '0.95+: Exact match between header and field name/label; safe to auto-apply',
        '0.80–0.95: Strong semantic match; review but likely correct',
        '0.60–0.80: Plausible match; manual verification recommended',
        '< 0.60: Uncertain; displayed for reference but not auto-applied'
      ]
    },
    {
      type: 'h3',
      id: 'ai-mapping-configuration',
      text: 'Configuration'
    },
    {
      type: 'ul',
      items: [
        'Requires Anthropic API key: set ANTHROPIC_API_KEY env var or configure in Settings → AI Features',
        'Uses claude-haiku-4-5 model for fast, cost-effective analysis',
        'Button is hidden if no API key is configured',
        'Fallback: manual column-to-field mapping always available'
      ]
    },
    {
      type: 'note',
      text: 'AI mapping is a suggestion layer — you retain full control to accept, edit, or discard any suggestion. The mapping is applied client-side before the import request, so all normal duplicate-strategy and validation rules apply unchanged.'
    }
  ]
}

export const adminUxAiQuery: DocSection = {
  id: 'ai-query-builder',
  label: 'AI Query Builder',
  content: [
    { type: 'h1', id: 'ai-query-builder', text: 'AI Query Builder' },
    {
      type: 'p',
      text: 'The collection browser includes an "Ask AI" bar where you describe records you want in plain English. Claude translates your request into the filter DSL, applies it as a normal browser filter, and displays results. You can inspect, edit, or refine the generated filter like any other filter.'
    },
    {
      type: 'h3',
      id: 'ai-query-usage',
      text: 'Usage'
    },
    {
      type: 'p',
      text: 'Open a collection, click the "Ask AI" bar at the top of the filter panel, and describe what you need. Examples: "high-value customers in California", "orders created last week that are not yet shipped", "invoices over 10000 with payment pending".'
    },
    {
      type: 'h3',
      id: 'ai-query-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/ai/query
{
  "collection": "orders",
  "prompt": "orders with total over 5000 created in the last month that haven't been shipped"
}

// Response
{
  "filter": {
    "_and": [
      { "total": { "_gt": 5000 } },
      { "created_at": { "_gte": "2026-05-15" } },
      { "status": { "_neq": "shipped" } }
    ]
  },
  "explanation": "Matching orders with total > 5000, created since 2026-05-15, and status != shipped",
  "estimated_matches": 47
}`
    },
    {
      type: 'h3',
      id: 'ai-query-field-resolution',
      text: 'Field Resolution'
    },
    {
      type: 'p',
      text: 'Claude matches natural-language references to actual field names using the collection schema. Ambiguous field names are disambiguated using field labels and types. Relations are resolved by traversing FK paths (e.g., "customer in California" → "customer.state = California").'
    },
    {
      type: 'pre',
      code: `// Examples of field resolution
Prompt: "high-value customers"
→ Resolves to customer.lifetime_value > threshold

Prompt: "orders from last week"
→ created_at between [now-7days, now]

Prompt: "assigned to John"
→ assignee.name contains "John" (relation traversal)

Prompt: "priority is urgent or critical"
→ priority in ["urgent", "critical"] (multi-value OR)`
    },
    {
      type: 'h3',
      id: 'ai-query-limitations',
      text: 'Limitations'
    },
    {
      type: 'ul',
      items: [
        'Filter DSL only — no aggregations, sorting, or column selection',
        'Fuzzy field matching — ambiguous prompts may misinterpret fields; always review generated filter',
        'Single collection scope — cannot span unrelated collections (relations OK)',
        'Time references are relative (today, this month, last week); use dates for exact ranges'
      ]
    },
    {
      type: 'h3',
      id: 'ai-query-best-practices',
      text: 'Best Practices'
    },
    {
      type: 'ul',
      items: [
        'Be specific: "total > 1000" is better than "large orders"',
        'Use field names if you know them: "status = pending" is clearer than "incomplete"',
        'Review generated filters before running — Claude may misinterpret complex logic',
        'Combine with manual filters for fine-tuning; AI filter is a starting point, not final',
        'Use for ad-hoc queries; save useful filters as named views for repeated use'
      ]
    },
    {
      type: 'note',
      text: 'The AI query is applied client-side through the normal filter bar — all RBAC, row-level security, and field visibility rules apply. Nothing is executed that a user with sufficient permissions could not build manually.'
    }
  ]
}

export const adminUxSemanticSearch: DocSection = {
  id: 'semantic-search',
  label: 'Semantic Search',
  content: [
    { type: 'h1', id: 'semantic-search', text: 'Semantic Search' },
    {
      type: 'p',
      text: 'Search records by meaning and intent, not just keywords. Text fields are embedded into vectors stored in `nivaro_embeddings`. A semantic query embeds your search text and returns the nearest records by cosine similarity, enabling you to find relevant content even with different phrasing.'
    },
    {
      type: 'h3',
      id: 'semantic-search-how-it-works',
      text: 'How It Works'
    },
    {
      type: 'ul',
      items: [
        'Text fields (type: text, long_text) are automatically embedded into vectors on create/update',
        'Your search query is embedded using the same model',
        'Results are ranked by cosine similarity (0.0–1.0, higher = more relevant)',
        'Only fields marked as searchable are included in embeddings'
      ]
    },
    {
      type: 'h3',
      id: 'semantic-search-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/search/semantic
{
  "collection": "articles",
  "query": "onboarding new customers",
  "limit": 10,
  "min_similarity": 0.75
}

// Response
{
  "results": [
    {
      "id": "article-123",
      "label": "Getting started with our platform",
      "similarity": 0.89,
      "matched_fields": ["title", "description"]
    },
    {
      "id": "article-456",
      "label": "First-time user guide",
      "similarity": 0.81,
      "matched_fields": ["description"]
    },
    {
      "id": "article-789",
      "label": "Account setup instructions",
      "similarity": 0.76,
      "matched_fields": ["content"]
    }
  ],
  "total": 3
}`
    },
    {
      type: 'h3',
      id: 'semantic-search-providers',
      text: 'Embedding Providers'
    },
    {
      type: 'p',
      text: 'Nivaro supports two embedding strategies:'
    },
    {
      type: 'ul',
      items: [
        'Voyage AI (recommended): Set VOYAGE_API_KEY env var. High-quality vectors, ~$0.02 per 1M tokens. Requires internet access. Recommended for production.',
        'Local hash fallback: No external calls, zero cost. Deterministic hashing of text. Lower quality but useful for testing or air-gapped deployments.'
      ]
    },
    {
      type: 'h3',
      id: 'semantic-search-configuration',
      text: 'Configuration'
    },
    {
      type: 'pre',
      code: `// .env
VOYAGE_API_KEY=pa-...   # Optional; falls back to local hash if unset

// Settings → Semantic Search
Enable semantic indexing: ON/OFF (per collection)
Min similarity threshold: 0.75 (default)`
    },
    {
      type: 'h3',
      id: 'semantic-search-reindex',
      text: 'Rebuilding Embeddings'
    },
    {
      type: 'p',
      text: 'Embeddings are updated automatically on create/update. Rebuild if:'
    },
    {
      type: 'ul',
      items: [
        'Switching embedding provider (Voyage → local or vice versa)',
        'After bulk import of historical data',
        'After updating searchable fields on the schema',
        'To refresh quality of existing embeddings'
      ]
    },
    {
      type: 'pre',
      code: `// Admin only
POST /api/search/semantic/reindex
{
  "collection": "articles"
}

// Response (async job)
{
  "job_id": "reindex-job-123",
  "collection": "articles",
  "status": "queued",
  "estimated_duration_seconds": 45
}`
    },
    {
      type: 'h3',
      id: 'semantic-search-performance',
      text: 'Performance'
    },
    {
      type: 'ul',
      items: [
        'First query: ~500ms (vendor API latency)',
        'Cached results: ~50ms (local similarity computation)',
        'Results cached per query string for 1 hour',
        'Reindexing: ~1 item per 100ms (speed depends on provider)'
      ]
    },
    {
      type: 'h3',
      id: 'semantic-search-limitations',
      text: 'Limitations'
    },
    {
      type: 'ul',
      items: [
        'Only searches text fields — numbers, dates, booleans are not embedded',
        'Language: English-optimized (Voyage AI supports 100+ languages)',
        'Cannot mix providers — reindex required when switching (vectors incompatible)',
        'Similarity threshold: 0.0–1.0 scale; tune based on collection content'
      ]
    },
    {
      type: 'warn',
      text: 'Provider mismatch: Vectors from Voyage AI and local hash are incompatible. Switching providers without reindexing produces meaningless results. Always run a full reindex after changing VOYAGE_API_KEY.'
    },
    {
      type: 'note',
      text: 'Semantic search respects RBAC and row-level security — only collections and records the user can read are searched.'
    }
  ]
}

export const adminUxListSignals: DocSection = {
  id: 'list-signals',
  label: 'Fulfilment, Send-backs & Back to Queue',
  content: [
    { type: 'h1', id: 'list-signals', text: 'Fulfilment, Send-backs & Back to Queue' },
    { type: 'h2', id: 'list-signals-fulfilment', text: 'Shipped n / m on lists' },
    {
      type: 'p',
      text: 'A collection whose records get fulfilled in parts (a request the warehouse ships line by line) declares its figures once, in `browser_config.fulfilment`: `{shipped_field, requested_field, remaining_field?, label?}` — plain columns, typically stored rollups over the record\'s lines. The collection browser and every queue over that collection then show a "Shipped n / m" pill per record (Not shipped / Partial / Shipped) with a matching filter. Hovering the pill shows the last three events an integration recorded on the record — the same entries the Notes thread lists. `remaining_field` is what lets the browser filter "Shipped" server-side; queues judge the status in memory.'
    },
    { type: 'h2', id: 'list-signals-send-backs', text: 'Sent back' },
    {
      type: 'p',
      text: 'Queues over a workflow-bound collection can show a Sent-back column: how many times the record moved backwards on its pipeline and the reason given the last time, with the edge and when on hover. Filter by "at least once", "2+ times" or "never", sort by count. Add it from Customize Columns; it lives on the live path, so a materialized queue live-resolves when it is filtered or sorted.'
    },
    { type: 'h2', id: 'list-signals-back', text: 'Back to the queue' },
    {
      type: 'p',
      text: 'Opening a record from a queue remembers where the queue was — scope, filters, sort, page, grouping and scroll position. The record shows a "Back to <queue>" chip above its content; it returns to the same URL and the worklist re-applies that state and scrolls back to the row. The memory lasts six hours and is per browser tab session.'
    },
    { type: 'h2', id: 'list-signals-open-tabs', text: 'Open in tabs' },
    {
      type: 'p',
      text: 'Select two or more rows in the collection browser or a queue and "Open in tabs" opens each record in its own tab (up to 15). Browsers allow a burst of tabs from one click only when pop-ups are allowed for the site — otherwise the first opens and the toast says how many were blocked.'
    },
    { type: 'h2', id: 'list-signals-recent', text: 'Recently viewed' },
    {
      type: 'p',
      text: 'The home page lists the records you opened last, with each one\'s current state, from the same per-user view watermarks the "since you last looked" recap uses (`GET /record-views/recent`). Collections you cannot read are skipped.'
    },
    { type: 'h2', id: 'list-signals-recap', text: 'What changed since you last viewed' },
    {
      type: 'p',
      text: 'Opening a record that other people changed since your last visit shows a strip above the form: "Since you last viewed (1d ago): 2 fields changed by Nicholas Desrosiers". Press it (or Enter on it) and a panel opens beside it listing every changed field — the value before and after, written the way the form shows it (money, dates, choices, linked records by name) — grouped by who changed it and when; hover a time for the exact moment. Bookkeeping fields such as Date Updated fold into one line ("and 1 system field") you can open. See full history opens the record\'s revision history on the same window, with Show all to lift it; Mark as seen (or the ×) clears the strip until something new changes. Escape closes the panel.'
    },
    {
      type: 'p',
      text: 'Only fields you may read are counted, named or shown, and linked records are named as you may see them — never by id. Your own edits are not listed. The panel reads `GET /record-views/:collection/:id/changes?since=` (judged as you; `everyone=1` includes your own saves, used by the "Since this email" strip).'
    },
    { type: 'h2', id: 'list-signals-owner-load', text: 'Owner load' },
    {
      type: 'p',
      text: "Team Throughput ends with Owner load: open records per owner right now, split by state, with how many are past or near their SLA. It is computed live over every open instance with the same owner resolver and SLA evaluator the queues use, so it always agrees with each person's worklist (`GET /reports/owner-load?collection=`)."
    },
    {
      type: 'h2',
      id: 'list-signals-saved-view-widget',
      text: 'Dashboard widgets from a saved view'
    },
    {
      type: 'p',
      text: 'A dashboard widget of type "Saved view" counts — or, with a sum field, sums — exactly the rows a saved browser view shows. The view\'s filters compile the way the browser compiles them and the read runs as the viewer, so the number is the one that person would get in the browser. Every widget also takes its own refresh interval (15 s to hourly; default one minute).'
    },
    { type: 'h2', id: 'list-signals-sla-presets', text: 'SLA duration presets' },
    {
      type: 'p',
      text: 'The SLA rule editor offers presets under the hours box — 4 business hours, 1 / 2 / 3 / 5 business days, 24 or 72 calendar hours. A business day is the eight working hours the business-hours clock counts, so a business preset also switches that clock on; a calendar preset switches it off.'
    },
    { type: 'h2', id: 'list-signals-row-flags', text: 'Row flags on a catalog picker' },
    {
      type: 'p',
      text: 'A catalog-picker grid may declare `catalog_mode.row_flags: [{label, when}]` — `when` is a boolean expression over the child row (`{{shipped_qty}} > {{quantity}}`). A row the expression matches carries the label as an amber flag in the Summary table. Pair it with an extension-registered Data Integrity check when the sweep should report the same fact across records.'
    },
    {
      type: 'p',
      text: 'With a to-many `section_by`, `catalog_mode.link_filter` filters the JUNCTION row between item and section — for memberships that carry their own columns (an item that belongs to a category only in one region). An item lists under a section only through a link that passes, the catalog read requires one such link to an in-scope section (`_link` inside the `_some`), and an item with no passing link is left out rather than shown as Uncategorized. `$parent.<field>` tokens resolve and gate the list like `filter`.'
    },
    {
      type: 'p',
      text: 'Catalog search order: an exact hit on the first label field (the item number) comes first, then items you added on any record in the last 30 days (marked Recent; `catalog_mode.recent: false` turns it off, `{days}` changes the window; needs a creator column such as `user_created` on the line collection), then the label/column matches ranked exact → starts with → word starts (`search_rank=1`), then matches only in other columns with a “Matched on …” chip. The typed words are marked in labels and text columns. A related column marked `stock: true` (or one keyed `on_hand` with no flag) adds an “In stock at <place>” toggle beside the search: search results, favorites and sections keep to items whose value is above 0 where its `match` points (the place is named from the first `$parent.<field>` in `match`). It stays off until that parent field has a value, and is remembered per catalog in this browser. When the catalog collection has a reverse alias onto the stock collection the search itself is narrowed (`_some`); otherwise a wider page is fetched and narrowed in the picker.'
    },
    {
      type: 'p',
      text: 'An O2M whose rows are MEMBERSHIPS — one row per (member, scope), where a blank scope means "every scope" — can set `options.membership_set: {key_field, value_field, empty_label?, key_label?, value_label?}` on the inline-table field. The grid is replaced by one line per member with its scopes as a multi-select (toggle chips up to ten options, a searchable checklist beyond). Storage is unchanged: nothing picked = a single row with a blank scope; picks = one row per picked value. The first pick re-points the blank row and clearing the last pick blanks it again, so a member never drops out mid-edit. Writes are immediate and go through the items API. An optional second scope (`value_field_2`, `value_label_2`, `empty_label_2`) adds a second multi-select per member: the rows are then the cross product of both picks (e.g. Zone 1 + Zone 3 with Commercial = two rows), a blank side meaning every value on that side; each edit reconciles that member’s rows to the product (re-pointing rows before creating, deleting only leftovers). A third scope (`value_field_3`, `value_label_3`, `empty_label_3`) needs the second and works the same way; with `value_within_3` (a field on the third scope’s collection naming a first-scope value, e.g. a region’s `division`) its list offers only values inside the first scope’s picks on that line, and changing the first scope drops third-scope picks that fall outside it. EFP uses it for BOM categories — CIFAs by Zone, Project Type & Region.'
    },
    {
      type: 'p',
      text: 'An O2M grid placement can set `options.set_all_rows: [{field, label?, admin_only?}]` to add a **Set <label>…** button to the grid header: one value written into that column on every line (or only the ticked lines while rows are selected), or cleared on all of them when the box is left blank. It runs through the same path as typing on each line, so row rules, locks, change reasons and the grid’s save mode (immediate or saved with the record) all apply. Only administrators see it unless `admin_only: false`. EFP uses it for REQ ID on workflow lines.'
    },
    {
      type: 'p',
      text: "An O2M grid placement can set `options.paste_rows: {columns, match?, label?, hint?}` to add a **Paste rows** button (or `label`): a block copied from a spreadsheet (tab-separated; commas or spaces when there is no tab) becomes one new line per row, its cells mapped left to right onto `columns`. A many-to-one column named in `match` (`{sow_item: 'sow_code'}`) takes the related row's text instead of its id and is looked up among the rows that column's picker offers — its option filter and cascade — case- and space-blind. A heading row is skipped. Before anything is written the dialog lists the lines that will be added and the lines left out with the reason (an unknown code, a code that names two rows, a figure that is not a number); lines left out are never written. Added lines go through the grid's own write path (staged with the record, or one POST each), so the server's checks apply and a line it refuses stays listed in its words. EFP bids use it for SOW code + quantity."
    },
    {
      type: 'p',
      text: "**Edit N selected…** (tick rows with **Select rows**) also multiplies: a number column has a **Set / × Multiply** switch, and Multiply scales each selected line's own value by the factor (whole numbers on an integer field, four places otherwise; a line with no value there is left as it is), through the same per-line write as Set."
    },
    {
      type: 'p',
      text: "An O2M grid placement can set `options.group_views: [{label, by, empty_label?, min_groups?}]` to add a **Group** switch to the grid's toolbar: **None** (the default) or one of the views. A view sorts the lines into collapsible sections by `by` — a plain field on the line (`zone_name`) or a dotted relation path the grid resolves (`site.name`, `core_category.name`) — and each section header shows its line count and the subtotal of every column that carries `aggregate`. Lines with no value go under `empty_label` (default Uncategorized). With `min_groups: 2` a view is offered only while the lines would make at least two groups. The choice, and which sections are folded, are remembered per browser for that grid. A chosen view replaces `section_group_by` while it is on."
    },
    {
      type: 'p',
      text: "Three more opt-in line tools: `options.row_duplicate: true` (or `{label?, omit?: [fields]}`) adds a **Duplicate** action to each line — a new line with that line's typed values (read-only, computed and server-owned columns, the parent link and the order field are left to the server), written through the grid's own path. `options.row_limits: [{field, from, min?, max?, whole?, name?}]` limits a number field by the row a many-to-one column points at: the grid reads that row (as the person) and refuses a line Save whose value is under `min`, over `max` or not whole while `whole` is true, with the message under the cell (`name` names the related row in it); the server must judge the same rule. `options.undo_last: true` adds an **Undo** button for the newest line change made in that grid in this tab — an edit (or a Set / Edit N selected run), an added or duplicated line, or a removed line — undone through the same writes, and an edit only while every line still holds what it wrote (someone else's later save is never put back). Grids that save with the record keep their own per-line undo instead."
    },
    {
      type: 'p',
      text: 'Line comments (`options.row_comments`) take @mentions like record comments; a mention in a line comment opens the record the line belongs to ("a line of PO-123"), once the server has checked the line is one of that record\'s lines and the writer may open it.'
    },
    {
      type: 'p',
      text: 'A select field\'s choice can carry `tone` (`amber`, `sky`, `emerald`, `rose` or `slate`): in a grid cell that choice is drawn as a small coloured chip instead of plain text, so a value that needs a second look stands out (EFP bid lines: Pricing **Overridden**). Choices without a tone stay plain text; the picker itself is unchanged.'
    },
    { type: 'h2', id: 'list-signals-facet-builder', text: 'Facet builders on a catalog picker' },
    {
      type: 'p',
      text: 'A catalog-picker builder can be a FACET builder instead of an attribute chain: `catalog_mode.builders[]` entry `{label, source, item_key?, facets: [{key, label}], symmetric?: [keyA, keyB], result: {key, label?, detail?, sort?}, show_when?}`. `source` is a GET path under /api that answers `{data: rows}` — one row per catalog item, the item id in `item_key` (default `item`) and one value per facet. The person picks facets in any order; every pick narrows the options of the others and a pick another one made impossible is cleared. Once every facet holds a value, the matching rows are listed by `result.key` (sorted by `result.sort`, numeric when it reads as a number), with `result.detail` as a second line, each with its own quantity and Add — Add puts that catalog item in the Summary exactly like picking it from a section (copied fields, line rules and all).'
    },
    {
      type: 'p',
      text: '`symmetric` names two facets whose order does not matter — the two ends of a cable: picks X and Y match rows holding X and Y in either order, and with one end picked the other end offers whatever sits opposite it. The source decides what rows exist (an extension route can normalise part names into facet values); the builder never reads more than that one path.'
    },
    { type: 'h2', id: 'list-signals-unseen', text: 'Changed since you looked' },
    {
      type: 'p',
      text: 'The collection browser marks a row with a small dot when someone else edited it, moved it through its pipeline or commented on it after you last opened it. Click the dot (in a queue too) for the same panel the record’s “since you last viewed” strip opens: who changed which field, before → after, and whether it was also moved or commented on — with Mark as seen (the dot goes) and Open record. Clicks in the panel never open the row. A record you never opened carries no dot. The filter menu offers "Changed since I last looked" (condition path `$unseen`), which narrows the list server-side to those records (`POST /record-views/unseen` answers the dots for a page of ids).'
    },
    { type: 'h2', id: 'list-signals-formula-columns', text: 'Formula columns' },
    {
      type: 'p',
      text: 'Columns → "＋ Formula column" adds a calculated column over the row: `{{amount}} - {{allocated_total}}`, with dotted tokens reading related values. It uses the same expression engine as grid formula columns, is computed on the page (not sortable or filterable) and is kept in the view — save the view to keep it. CSV export includes it.'
    },
    { type: 'h2', id: 'list-signals-role-default', text: 'Default view per role' },
    {
      type: 'p',
      text: 'Besides the one collection default everyone gets, an admin can make a saved view the default for one role from the ★ menu on its pill. Members of that role open the browser on it; everyone else keeps the collection default. A role has one default per collection, so picking another view for the same role moves it (`nivaro_saved_views.default_for_role`).'
    },
    {
      type: 'note',
      text: 'Only an administrator can delete a collection or role default view, even when someone else owns it (`DELETE /api/saved-views/:id` answers 403 `DEFAULT_VIEW_ADMIN_ONLY`; the ✕ is hidden for everyone else). Every view delete takes two presses.'
    },
    { type: 'h2', id: 'list-signals-heavy-columns', text: 'Heavy list columns' },
    {
      type: 'p',
      text: 'A "link to many" column (O2M or M2M) lists every linked record in each row. When records link thousands of rows each — a unit type with 2,341 units — the column is slow to read and says nothing. Data Model → the collection → Settings shows a **Heavy columns on this list** card when the list opens on such a column (the collection default view, else the first 7 visible fields, and every role default view). One click creates a shared default view without it, or removes it from the default view that shows it; labels, pins and widths of the other columns are kept. People can still add the column to their own views.'
    },
    {
      type: 'p',
      text: 'Heavy = more than 20 linked rows per record on average, or more than 200 on one record. Each relation is measured with one GROUP BY (time-boxed, behind the heavy-read gate, cached an hour; Check again re-measures). Administrators also see a **Heavy list** badge on the collection in the Collections directory and a note in its hover card. API: `GET /api/collections/:collection/list-weight` (`?fresh=1`) and `GET /api/collections/list-weight` (every flagged collection), administrators only.'
    },
    { type: 'h2', id: 'list-signals-tree', text: 'Tree view and hierarchy scope' },
    {
      type: 'p',
      text: 'A collection with a tree setup (Table Editor → Tree) offers a Tree button beside Map: an indented list with add-child and move-under-another-parent actions, drag-to-reorder among siblings when an order field is set, and an org chart of the same tree. A collection that sits under a parent in a Hierarchy (Hierarchies page) offers "Scope by <parent>": pick a parent record and the list narrows to its children, through the parent key or the hierarchy\'s junction. Admin also adds its spreadsheet, calendar and Gantt views here; the older classic browser (`/collections/:c/classic`) now redirects to this one.'
    }
  ]
}

export const adminUxFormCollaboration: DocSection = {
  id: 'form-collaboration',
  label: 'Form Collaboration & Drafts',
  content: [
    { type: 'h1', id: 'form-collaboration', text: 'Form Collaboration & Drafts' },
    {
      type: 'p',
      text: 'Four record-form behaviours for people working on the same records at the same time, or on the same record from two devices.'
    },
    { type: 'h2', id: 'form-collaboration-drafts', text: 'Unsaved drafts follow you' },
    {
      type: 'p',
      text: 'While a form is dirty its unsaved draft (changed fields, staged lines, staged links) is stored in the browser AND mirrored to the server about a second after each change (`PUT /api/drafts/:collection/:item`, one row per user + collection + record, 256 KB cap). Opening the record elsewhere — another browser, another device — offers “Continue your draft from your laptop (5m ago)” (a draft from the same browser reads “Restore your unsaved changes”); the newer of the local and server copies wins. Saving, Discard, or the form going clean deletes both copies. `GET /api/drafts` lists your own drafts. The server copy is yours alone, sealed at rest (AES-256-GCM, a key derived from the session secret) and kept for 7 days from the last change, then removed. Every read is judged again as you: a record you can no longer open offers nothing, and fields you can no longer edit are left out of the restore, with a note saying how many. System tables, chat and the layout editor keep no server draft, and a "View as" tab never reads or writes the viewed person’s drafts.'
    },
    { type: 'h2', id: 'form-collaboration-section-lock', text: 'Section locked for a role' },
    {
      type: 'p',
      text: 'A layout section can be locked for specific roles (Table Editor → Layout → section ⚙ → “Locked for roles”, a sibling of “Hidden for roles”): those roles see every field in it read-only with the reason on the lock glyph, while the rest of the form stays editable. The server drops those fields from an update by a locked role (`nivaro_field_groups.locked_for_roles`); admins are exempt.'
    },
    {
      type: 'h2',
      id: 'form-collaboration-row-ghost',
      text: 'Someone changed the line you are editing'
    },
    {
      type: 'p',
      text: 'When a grid row is open in its editor and another person saves a change to that same row, a strip above the fields lists each changed field as was → now, with Take theirs (per field or all) and Keep mine. Fields you already set to their value are not listed, nor are write-computed columns that merely follow their inputs.'
    },
    { type: 'h2', id: 'form-collaboration-cursors', text: 'Shared cursors in grids' },
    {
      type: 'p',
      text: 'Beyond “Robert is editing this line”, the cell a colleague has focus in is outlined with their name — the grid announces `cell:<collection>:<row>:<field>` through the record-presence channel (window event `nvr:cell-editing`, relayed by the host as a `field:focus`), and the host marks the matching `[data-grid-cell]`.'
    }
  ]
}

export const adminUxNavigation: DocSection = {
  id: 'admin-navigation',
  label: 'Navigation & Favorites',
  content: [
    { type: 'h1', id: 'admin-navigation', text: 'Navigation & Favorites' },
    {
      type: 'p',
      text: 'The sidebar rail groups every admin page by the job you came to do. Hover a rail icon to see what its category covers; each category opens a panel split into short named sections. A thin rule in the rail separates the day-to-day categories from the ones for running the instance itself.'
    },
    {
      type: 'table',
      head: ['Category', 'What lives there'],
      rows: [
        [
          'Home',
          'Overview, My Work, Tasks, Dashboards, Command Center, Ask AI, AI Plans, Chat, Support, Videos, Ideas'
        ],
        [
          'Data',
          'Records (collections, files, trash), structure (data model, hierarchies, virtual collections, ID sequences), templates & forms, bulk changes (imports, find & replace, M2M matrix, data integrity)'
        ],
        [
          'Workflow',
          'Pipelines, approvals, queues, Automations (flows, rules, tests, dead letters), Deadlines & risk (SLA rules, at-risk rules, scheduled changes, blackout dates)'
        ],
        [
          'People',
          'Directory (users, teams, workspaces), access (roles, user scopes, Access reviews), oversight (Coverage, Security & privacy)'
        ],
        [
          'Notifications',
          'Alerts (field, metric & widget alerts, field watches, your subscriptions), broadcasts, Delivery (mail log, templates, analytics, bench)'
        ],
        [
          'Insights',
          'Reports, Activity (log, live, audit report, value history, provenance), Usage, AI'
        ],
        [
          'Integrations',
          'Integration Health (incl. ERP submissions) and Connections (external APIs, webhooks, sync jobs, inbound mappings)'
        ],
        [
          'Operations',
          'Health, issues, database, traffic map, infrastructure, realtime, chaos, jobs, ops console, and release (Environments, Promotion)'
        ],
        [
          'Developer',
          'API keys, MCP, GraphQL, playground, Queries, procedures, extensions, widgets, dev tools, docs'
        ],
        ['System', 'Settings, feature flags, config hygiene, setup checklist']
      ]
    },
    { type: 'h3', id: 'admin-navigation-hubs', text: 'Pages with tabs' },
    {
      type: 'p',
      text: 'Most entries open a page whose views are tabs, each at its own address — the first tab at the page’s own path, the others under it (Automations at /flows: Flows, Rules /flows/rules, Tests /flows/tests, Dead letters /flows/dead-letters). The arrow keys, Home and End move between tabs, and the browser tab title names the tab. The pages with tabs are Jobs, Database, Health, Environments, Promotion, Connections, Reports, Activity, Usage, AI, Alerts, Delivery, Automations, Deadlines & risk, Coverage, Security & privacy, Access reviews, MCP, Queries, GraphQL, Docs, Dev tools and Config hygiene. Each tab was once its own page: the old addresses (for example /background-jobs, /rules, /field-watches, /mail-log, /pulse, /mcp-tools, /config-review) still work and open the matching tab with any filters in the link kept, so bookmarks, favorites and links in emails keep working. The audit report that lived at /reports is now Activity → Audit report (/activity/audit); /reports opens Reports. ERP submissions became a tab of Integration Health (/integration-health?tab=erp).'
    },
    {
      type: 'p',
      text: 'Role UI permissions still work per tab: Roles → UI lists each tab of a page separately (under the tab’s old address), so a role can hide one tab — say Rules — and keep the rest of Automations. A page’s sidebar entry shows while any of its tabs is allowed and opens the first allowed one.'
    },
    { type: 'h3', id: 'admin-navigation-find', text: 'Find a page' },
    {
      type: 'p',
      text: 'The Find box at the top of the panel searches every category at once — page names, section names and common synonyms ("email" finds Mail Log, "cron" finds Jobs). Each hit shows under its category so you learn where it lives. Enter opens the best match; Escape clears.'
    },
    { type: 'h3', id: 'admin-navigation-favorites', text: 'Favorites' },
    {
      type: 'p',
      text: 'Click the star next to the panel title to pin the page you are on (filtered list URLs keep their filter). The Favorites panel lists your pins; choose Organize to drag pages into your own order, name groups, file pages under them, rename a pin, or remove one. Group headings collapse, and a collapsed group shows a dot when the page you are on is inside it. Drag handles also work from the keyboard: focus a handle, press Space, move with the arrow keys, and press Space again.'
    },
    {
      type: 'note',
      text: 'Favorites follow you between machines: they are stored on your user preferences as nav_favorites (ordered list of {label, path, group?}) and nav_favorite_groups (group order). Up to 60 pages and 20 groups; paths must be in-app routes.'
    }
  ]
}
