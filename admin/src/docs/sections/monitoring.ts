import type { DocSection } from '../types.js'

export const submissionFormsGuide: DocSection = {
  id: 'submission-forms-guide',
  label: 'Public Submission Forms',
  content: [
    { type: 'h1', id: 'submission-forms-guide', text: 'Public Submission Forms' },
    {
      type: 'p',
      text: 'Submission Forms let external users submit data into any registered collection without needing a Nivaro account. Each form has a unique token-based URL and can optionally require a password or enforce rate limits and expiry.'
    },
    { type: 'h3', text: 'Creating a form' },
    {
      type: 'p',
      text: 'Navigate to Monitoring → Submission Forms in the sidebar. Click New Form and configure:'
    },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['Name', 'Internal label for the form.'],
        ['Collection', 'Target collection where submissions are stored.'],
        ['Fields (JSON)', 'Array of allowed field names: ["name","email","message"]'],
        ['Password', 'Optional. Submitters must provide this to access the form.'],
        ['Expires At', 'Optional. Form stops accepting submissions after this datetime.'],
        ['Rate Limit / Hour', 'Max submissions per IP per hour. Default 60.'],
        ['Success Message', 'Message shown to the user on successful submission.']
      ]
    },
    { type: 'h3', text: 'Public URL' },
    {
      type: 'p',
      text: 'Each form gets a unique token. The public endpoint is `GET /api/submission-forms/public/:token` (returns form metadata) and `POST /api/submission-forms/public/:token` (submit data). No authentication required on these routes.'
    },
    { type: 'h3', text: 'Viewing submissions' },
    {
      type: 'p',
      text: 'From the form detail page, click Submissions to view all submitted records with timestamps and IP addresses. Individual submissions can be deleted by admins.'
    },
    {
      type: 'note',
      text: 'The `fields` array restricts which keys are accepted on submission — any fields not in the list are silently ignored. This prevents over-posting into sensitive columns.'
    }
  ]
}

export const fieldWatchesGuide: DocSection = {
  id: 'field-watches-guide',
  label: 'Field-Level Watches',
  content: [
    { type: 'h1', id: 'field-watches-guide', text: 'Field-Level Watches (Changelog)' },
    {
      type: 'p',
      text: 'Field Watches let users subscribe to changes on specific fields across a collection. When a watched field changes on any record, subscribed users receive an in-app notification with the old and new values.'
    },
    { type: 'h3', text: 'Creating a watch' },
    { type: 'p', text: 'Navigate to Notifications → Alerts → Field watches. Click New Watch:' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['Name', 'Label for this watch, e.g. "Status changes on Projects".'],
        ['Collection', 'The collection to watch.'],
        ['Field', 'The specific field to track changes on.']
      ]
    },
    { type: 'h3', text: 'Subscribing' },
    {
      type: 'p',
      text: 'Any authenticated user with read access to the collection can subscribe to a watch via `POST /api/field-watches/:id/subscribe`. Subscriptions are per-user and can be toggled active/inactive.'
    },
    { type: 'h3', text: 'How notifications work' },
    {
      type: 'p',
      text: 'On every item update, the `hooks/field-watches.ts` hook compares `previousData` against the updated result. If a watched field changed, all active subscribers receive a `nivaro_notifications` entry and a Socket.io push.'
    },
    {
      type: 'note',
      text: "Permission check on subscribe: users must have `read` access to the watch's collection. Admins can subscribe to any watch regardless."
    }
  ]
}

export const notificationSubscriptionsGuide: DocSection = {
  id: 'notification-subscriptions-guide',
  label: 'Notification Subscriptions',
  content: [
    { type: 'h1', id: 'notification-subscriptions-guide', text: 'Notification Subscriptions' },
    {
      type: 'p',
      text: 'Notification Subscriptions let users opt into notifications for collection-level events (create, update, delete) with optional field-value filters. Unlike Field Watches (which track specific field changes), subscriptions fire on any matching event.'
    },
    { type: 'h3', text: 'Subscribing to a single record' },
    {
      type: 'p',
      text: 'Every record page has a bell button in the header. Click it to watch that specific record — choose "State changes only" (notify when the record moves to a new workflow state) or "All changes" (every edit, deletion, and state change). The bell fills in when you are subscribed; open it again to switch modes or unsubscribe. Record subscriptions are ordinary notification subscriptions scoped to the record id, so they also appear on the Notification Subscriptions page.'
    },
    { type: 'h3', text: 'Watching one line' },
    {
      type: 'p',
      text: 'Every saved row in a record\'s grid has its own bell (beside Row history). Watching a line — one forecast year, one PO line — notifies you only when that row changes, and the notification names the row and the record it belongs to ("workflow line items CM26-79811 · Line 4: 2 changes by …"). It is an ordinary subscription on the child collection scoped to the row id, listed on the Notification Subscriptions page like any other.'
    },
    { type: 'h3', text: 'Creating a subscription' },
    {
      type: 'p',
      text: 'Navigate to Notifications → Alerts → My subscriptions. Users manage their own subscriptions; admins can view all subscriptions.'
    },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['Collection', 'The collection to subscribe to.'],
        ['Event Type', 'One of: create, update, delete.'],
        ['Filter Field', 'Optional. Only notify if this field matches filter_value.'],
        ['Filter Value', 'Optional. The value to match against filter_field.'],
        [
          'Record filters',
          'Optional JSON list, AND-evaluated against the record on every event type: [{ field, op, value }] with ops eq, in, intersects, null, nnull. A field may be a plain column, a dotted relation path (project.project_type) or an M2M alias (divisions — matched with intersects against the linked ids).'
        ],
        ['Label', 'Optional display name for the subscription.']
      ]
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'p',
      text: 'The `hooks/notification-subscriptions.ts` hook fires on create/update/delete events, finds all matching active subscriptions, skips the actor (user who triggered the event), and delivers in-app notifications to all matching subscribers.'
    }
  ]
}

export const dataImportGuide: DocSection = {
  id: 'data-import-guide',
  label: 'Imports',
  content: [
    { type: 'h1', id: 'data-import-guide', text: 'Imports' },
    {
      type: 'p',
      text: "The Import Console (Monitoring → Imports) covers two different importers behind one surface. Staged imports load a file into a staging table and optionally run a stored procedure over it. Collection imports map a CSV's columns onto a collection's fields and write each row through the item API. The console is the shared `ImportConsole` component, so the admin and any headless frontend built on @nivaro/react run exactly the same screen."
    },
    { type: 'h2', id: 'imports-staged', text: 'Staged imports' },
    {
      type: 'p',
      text: 'Each staged import is a row in `nivaro_import_definitions`: a key, the staging table rows land in, and an optional procedure that runs afterwards. A definition with no procedure is still a valid import — the load alone is the job. Uploading queues a run in `nivaro_import_queue`. Runs in the same lock group — by default the staging table — go one at a time, in queue order, because procedures truncate and refill that table; runs in different groups start side by side (up to IMPORT_MAX_PARALLEL per process, default 3). The claim is atomic, so two worker processes never start the same run.'
    },
    {
      type: 'table',
      head: ['Column', 'Meaning'],
      rows: [
        ['Status', 'queued, running (live pulse), completed, error or canceled.'],
        ['Import', 'Definition label, with its stable key underneath.'],
        ['Rows / Duration', 'Rows parsed out of the file, and how long the run took.'],
        ['Actions', 'Open the detail sheet, re-queue the same file, or cancel.']
      ]
    },
    {
      type: 'p',
      text: "The New import dialog previews the file BEFORE queueing, using the worker's own parser — so the cleaned values shown are the ones the procedure will consume — and diffs the file's columns against the staging table, warning about columns the table does not have and columns it expects but the file omits."
    },
    {
      type: 'p',
      text: '**Download sample** (beside New import) gives a CSV for any import: the headers it reads, in order, and a few rows showing how to fill them in. Rows come from the import\u2019s staging table when a recent run left any; otherwise they are generated — real values from each lookup (a warehouse name, a CIFA number), numbers for numeric columns, today\u2019s date for dates. `GET /api/staged-imports/definitions/:id/sample` (admin).'
    },
    {
      type: 'p',
      text: 'Service-mode definitions (rows written through the items service instead of a staging table + procedure) go one step further: the preview is a DRY RUN of the real importer — the same lookups, header mapping, natural-key dedupe and field diff, with nothing written — and reports what a run would do: how many rows would be created, how many existing rows would change (field by field, old → new), how many are unchanged, and every skipped row with the rule that dropped it ("row 12 · no cifa_items match for cifa", "row 40 · duplicate key in file (a later row wins)"). Lookup values a real run would stub-create are listed too. Click a count to see the rows behind it.'
    },
    {
      type: 'note',
      text: 'The insight strip is scoped by the window control (7d / 30d / 90d / All): status counts, success rate, rows imported and median duration all describe the runs inside that window, and so does the table.'
    },
    {
      type: 'p',
      text: 'Procedure-mode definitions get a Rehearse button in the preview: the file is loaded into the staging table and the procedure runs inside ONE transaction on one connection, every table it (and the procedures it calls, three deep) writes is counted before and after, and then everything is rolled back — "purchase_orders +12 · line_items +340" before the real run is queued. The connection runs with IMPLICIT_TRANSACTIONS on, so a write the procedure makes after its own ROLLBACK opens a new transaction instead of committing, and the final rollback takes it too. It is refused up front when a rollback could not undo the run: a procedure that COMMITs more transactions than it opens, or one that reaches outside the database (mail, shell, linked servers); and its counts are withheld when the procedure ended the rehearsal transaction itself. It holds locks on those tables while the procedure runs, so it is a click, never automatic. `POST /api/staged-imports/rehearse` (multipart import_key + file, admin).'
    },
    { type: 'h3', id: 'imports-processors', text: 'Import processors' },
    {
      type: 'p',
      text: 'Service mode writes one collection per file. A file that spans several — a header and its lines, the links between them, totals that follow from the lines — is handled by an import processor: code an extension registers and a definition names in its Processor field. The file is compared with live data first and only real differences are written, through the items service, as the person who queued the file, so every change has a revision and an author. The upload preview shows the same dry run as service mode.'
    },
    {
      type: 'pre',
      code: `// api/extensions/<name>/index.ts
ctx.importProcessors.register({
  key: 'my-extension:orders',          // what the definition's Processor holds
  label: 'Orders (headers and lines)',
  async run({ rows, dryRun, tools, progress }) {
    const vendors = await tools.lookup('vendors', 'name', rows.map((r) => r.Vendor))
    // ...compare rows with live data, build the list of real changes...
    if (dryRun) return { created, updated, unchanged, skipped: {}, failed: 0, log, samples }

    const out = await tools.runWrites(
      changes.map((c) => ({
        label: c.label,
        run: () => tools.update('orders', c.id, c.patch)
      }))
    )
    await tools.recalcStoredRollups('projects', touchedProjectIds)
    await tools.runProcedure('orders_after_import')
    return { created, updated, unchanged, skipped: {}, failed: out.failed, log,
      affected: { orders: changedIds } }
  }
})`
    },
    {
      type: 'table',
      head: ['Tool', 'What it does'],
      rows: [
        [
          'lookup(table, column, values)',
          'One batched read: value → id, case-insensitive, lowest id wins.'
        ],
        [
          'create / update / remove',
          'Items-service writes as the queuing user, stamped with the run.'
        ],
        [
          'runWrites(jobs)',
          'Runs write jobs eight at a time. A failed job never stops the others.'
        ],
        [
          'recalcStoredRollups(collection, ids)',
          'Every stored rollup on those records, once each.'
        ],
        ['runProcedure(name)', 'EXEC on its own long-running request; returns the time taken.'],
        ['db', 'Read access for batched comparisons.']
      ]
    },
    {
      type: 'note',
      text: 'A processor reads the parsed rows, never the staging table. Post-run flows get the records the run changed as `affected` in the payload, and an extension flow op reads the file itself by run id (`ctx.importProcessors.runRows(run_id)`, kept about 30 minutes in the process that ran the import). If the extension that owns the processor is not loaded on an instance, the definition falls back to its procedure and the run says so.'
    },
    { type: 'h3', id: 'imports-table-config', text: 'Configuring a table import' },
    {
      type: 'p',
      text: "A service-mode definition's configuration describes one collection per file (or several, in order, with `steps`): which file column feeds which field, how a name in the file becomes the id of the record it names, which sets of links the file states, and what runs afterwards. A run resolves the names once per column, builds one record per row (the last row of a repeated key counts), reads the stored records the file names, writes only what differs, brings each record's links to the file's set, and reports every step: what changed field by field, what was left out and why, which values matched nothing, which keys the collection already holds more than once."
    },
    {
      type: 'pre',
      code: `{
  "collection": "units", "noun": "unit", "label_field": "system_id",
  "match_by": ["system_id"], "duplicates": "refuse", "require_value": ["system_id"],
  "columns": {
    "system_id": { "field": "system_id", "type": "string" },
    "name":      { "field": "name", "type": "string", "blank": "keep" },
    "project":   { "field": "project", "type": "int", "blank": "keep", "unmatched": "keep",
                   "lookup": { "collection": "projects", "match_field": "project_id", "ambiguous": "unmatched" } }
  },
  "links": {
    "funding_years": { "column": "funding_years", "separator": "|", "junction": "units_funding_years",
                       "parent_field": "units_id", "related_field": "funding_years_id", "mode": "replace" }
  },
  "after": [{ "procedure": "update_unit_spend", "args": { "Projects": "$touched.project" } }],
  "write": { "mode": "auto", "batch_over": 500 }
}`
    },
    {
      type: 'table',
      head: ['Key', 'Meaning'],
      rows: [
        [
          'match_by / match_optional',
          'The fields that identify one record; an optional key field may be empty, and an empty value matches an empty value.'
        ],
        [
          'duplicates',
          'A key the collection already holds more than once: write the first, write all, or refuse the row and name the records.'
        ],
        [
          'columns.<file column>',
          'field, type (string, int, number, boolean, date, datetime), from (read another column), blank (clear or keep), default, map + map_else, case, aggregate: sum.'
        ],
        [
          'lookup',
          'collection + match_field (or match_label for a display label); scope narrows by more columns; match_lookup resolves the file text first when the match field holds a reference; ambiguous decides a name held twice (first or unmatched); fallback tries a second collection; create_with fills a created record.'
        ],
        [
          'unmatched',
          'A name that matches nothing: drop the row, store nothing, keep what the record holds, or create the record. A name that matches several records is never created.'
        ],
        [
          'links.<name>',
          "A junction set the file states: column + separator + lookup, or via ({link, column}) to follow a column of the records another link resolved. mode replace brings the record to the file's set — only on a row whose every value matched; add only adds. per_row: the rows of a key add up."
        ],
        [
          'compute / set / set_on_update / where',
          'A field from an expression over the row; constants on created records; constants on every stored record the file names; the stored records the file may touch.'
        ],
        ['update_only / create_only', 'Never create, or never update.'],
        [
          'mode: remove',
          "The file names records to remove; each goes to the trash through the items service. A column with match_only names the record without writing its field, so a second column may write that field's new value — a rename; a new key another record already holds is refused."
        ],
        [
          'protect',
          'Stored records the run must leave alone: {when: {field: literal | {_eq, _neq, _null, _nnull, _in}}, reason} — any one condition met keeps the record out of updates and removals, and the run names the reason.'
        ],
        [
          'after',
          'Procedures run once after the rows landed; $touched.<field> passes the distinct values the run wrote.'
        ],
        [
          'write',
          'items (every write through the items service), batch (set-based with per-record history), or auto with batch_over.'
        ],
        [
          'keep_staging',
          'Also fill the staging table, for a procedure or an older flow that still reads it. Off by default and rarely needed: the items-service paths work from the parsed rows, and a post-run flow op reads the run rows by run id (`ctx.importProcessors.runRows`). Two runs of one import share the table, so a copy there is the last file, not necessarily this run.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'The preview is the same run with nothing written. In a steps import the preview also carries what an earlier step would create into the later steps, so a file that adds a connector and the jumpers that use it reports both.'
    },
    { type: 'h3', id: 'imports-run-detail', text: 'Reading a run' },
    {
      type: 'p',
      text: 'Click a run to open it. A run of an items-service import keeps a report and one item per record it touched, so the sheet answers in order: what happened (created, updated, unchanged, left out, failed), what needs a look (values in the file that match nothing, with the rows they sit on and what the import did instead), which records (filter by kind or collection, search, open a record, read each changed field as before → after), and where the time went. A run of a stored procedure keeps neither, because the procedure writes straight to the tables; it shows its timings and its log.'
    },
    {
      type: 'table',
      head: ['Action', 'What it does'],
      rows: [
        [
          'All as CSV / Values as CSV',
          'Every item of the run, or every unmatched value, as a file.'
        ],
        ['Run the file again', 'Queues the same file as a new run.'],
        [
          'Revert…',
          'Previews, then puts the run back: created records go to the trash, changed fields return to their earlier value. A record or field someone changed after the import is left alone and listed.'
        ],
        ['Revert one record', 'The same, for a single item in the list.'],
        [
          'Rebuild from history',
          'For a run made before reports existed: rebuilds the item list from the activity log (new values only).'
        ],
        ['Copy / Show as written', 'The log as plain text, for a ticket or a message.']
      ]
    },
    {
      type: 'p',
      text: 'A processor reports through its return value: `report` carries `phases` (label, milliseconds, count, failed), `unmatched` (column, label, distinct, rows, values, effect), `notes` and `other` counts; `items` carries one entry per record with `kind` (created, updated, skipped, failed), `collection`, `item_id`, `label`, `file_row`, `message` and `changes` (field, from, to). Items are kept for 90 days, at most 50,000 per run.'
    },
    {
      type: 'pre',
      code: `GET  /api/staged-imports/:id                  // the run, with its report
GET  /api/staged-imports/:id/items            // ?kind=&collection=&search=&page=&limit=
GET  /api/staged-imports/:id/items.csv
GET  /api/staged-imports/:id/unmatched.csv
POST /api/staged-imports/:id/report/rebuild   // admin
POST /api/staged-imports/:id/revert/preview   // admin · { item_ids? }
POST /api/staged-imports/:id/revert           // admin · { item_ids? }`
    },
    {
      type: 'note',
      text: 'A revert reaches what the run wrote through the items service. It does not reach set-based fills, the procedures a run calls at its end, or rows the run removed; the preview says which records it will leave alone and why. Link to a run with `/imports?run=<id>`.'
    },
    { type: 'h2', id: 'imports-collection', text: 'Collection imports' },
    {
      type: 'p',
      text: 'The row-by-row CSV importer. Jobs process in the background with live progress counters. By default rows are written directly (fast, no per-record history). Switch on "Apply rules and keep history" in the options step and each row is saved through the items service instead, as the queuing admin: field rules, validation, hooks and automations run, every record gets an activity row stamped `import:CSV <file>:job-<id>` and a revision, a row that breaks a rule is reported instead of written, and an existing record whose mapped fields already hold the file\'s values is left untouched (counted as skipped). Rolling such a job back restores through the items service too, so the history shows both. The diff preview is the same either way. `POST /api/imports` and `/from-url` take `through_items: true`.'
    },
    {
      type: 'table',
      head: ['Step', 'What it does'],
      rows: [
        [
          '1. Source',
          'Upload a CSV, paste rows, or have the server fetch a URL (25MB max). Shows a parsed preview.'
        ],
        [
          '2. Map columns',
          'Pick the target collection and map each CSV column to a field. "Match columns with AI" fills the map and shows a confidence per column; unmapped columns are ignored.'
        ],
        [
          '3. Options',
          'Duplicate strategy and the match fields: one or more fields a row must agree with an existing record on. With none, a warning says every row will be created and Start waits for an explicit "Yes, create every row as a new record".'
        ],
        [
          '4. Confirm',
          'Review file, collection, row count, mapping count and duplicate handling before starting.'
        ]
      ]
    },
    {
      type: 'table',
      head: ['Duplicate strategy', 'Behavior'],
      rows: [
        ['skip', 'A row whose match fields find an existing record leaves it alone.'],
        ['overwrite', "The existing record's mapped fields are all replaced."],
        ['merge', 'Only the mapped fields are updated.']
      ]
    },
    {
      type: 'p',
      text: "Relation columns: a column mapped to a many-to-one field names the related record by its name (the related collection's label column, case- and space-insensitive) or its id. A column mapped to a many-to-many field may list several, comma-separated — \"Cran, HQ Funded\" links the row to both project types; a cell that is itself one record's name (\"Smith, John\") stays whole. A value that matches no record, or more than one, refuses that row with a sentence naming it, and the preview lists those rows before you start. Overwrite makes the record's links exactly the file's list; merge adds the file's links to the ones it has. Rollback removes the links a created record got and puts an overwritten record's links back."
    },
    { type: 'h3', id: 'imports-collection-match', text: 'Matching existing records' },
    {
      type: 'p',
      text: 'A job matches a file row to an existing record on one or more match fields; the record must agree on ALL of them (warehouse_inventory rows are unique on warehouse + CIFA together). Values are compared after relation cells are resolved, so a warehouse named "Main" matches by its record id. Text compares the way the database does — case-insensitive, trailing spaces ignored — and a blank cell matches a record whose field is empty or NULL; number fields compare as numbers. A row whose match fields are all blank is created. When two or more existing records match one row, that row fails with a sentence naming the values — the import never picks one. The run reads candidates per 500 rows (only id and the match fields), and a later row of the file finds a record an earlier row created. The preview and repairing a failed row use the same matcher: a repaired row updates the record it matches (409 when it matches several) instead of creating a copy.'
    },
    {
      type: 'p',
      text: '`POST /api/imports`, `/from-url` and `/preview` take `match_fields: ["warehouse", "cifa"]` (or the older single `id_field`); the job stores them in `id_field` as one name or a comma list, answers `match_fields`, and the remembered mapping for the same file shape keeps them. Every match field must be mapped from a column of the file (400 `MATCH_FIELD_NOT_MAPPED`; the wizard only offers mapped fields, and a job is re-checked before its first row). Overwrite or Merge with no match field is refused (400 `NO_MATCH_FIELDS`) unless the request says `confirm_no_match: true` — the wizard sends it only after the explicit confirm. A link to several records cannot be a match field.'
    },
    { type: 'h3', id: 'imports-collection-values', text: 'Number and yes/no cells' },
    {
      type: 'p',
      text: 'Before a row is written, every cell mapped to a number or yes/no field is read as that type, the same way staged and template imports read sheet values (parseSheetNumber — plain decimal digits only, never "0x10" or "1e3"): "26000", "26000.00", "1,234" and " 42 " fill a whole-number field; a real fraction ("3.5") fails the row with "On Hand Quantity must be a whole number — got 3.5". Decimal fields drop thousands commas and spaces; yes/no fields take true/false, yes/no, 1/0, y/n in any case; an empty cell is empty. The preview reports the rows that will fail and leaves them out of its counts.'
    },
    {
      type: 'h3',
      id: 'imports-collection-worker',
      text: 'Where a job runs, stopping it, the file'
    },
    {
      type: 'table',
      head: ['Topic', 'Behavior'],
      rows: [
        [
          'Runs on the import worker',
          'The upload only stores the job (`pending`) and hands its id to the import worker — the same drainers as staged imports (NIVARO_ROLE=importer, IMPORT_WORKER=on, the cron worker while no importer checks in, a single process). Never the web process that took the upload. Only one job per collection runs at a time. A job left `processing` by a process that died loses its lease (a Redis key renewed every 30 s): a drainer judges it only when two looks more than 30 s apart find no key and no progress, then after IMPORT_LEASE_MS puts it back in the queue once if it never reached its rows, otherwise fails it (keeping the errors, adding a note) and tells whoever queued it. A job that waited more than six hours is not started. Cloud mode runs a job on the tenant process that took it.'
        ],
        [
          'Stop import',
          '`POST /api/imports/:id/cancel` (the job list row menu or the job detail) flips a pending or processing job to `cancelled` — from any server, and for a job whose process is gone. The run reads the status with every progress write (every 10 rows or 2 s) and stops, keeping what it wrote: Roll back then undoes it. A finished job answers 409 `IMPORT_NOT_RUNNING`.'
        ],
        [
          'First rows all failing',
          'When the first 200 rows all fail (nothing created, updated or skipped) the job stops `failed` with "Stopped after the first 200 rows all failed. Fix the file and import it again." followed by the row errors.'
        ],
        [
          'Row errors',
          'Written with the progress while the job runs (so a stopped or killed job still shows them); the first 1,000 are kept, Errors counts every one. What the run created and overwrote is saved with the progress too (every few seconds), so a stopped, failed or killed job can still be rolled back.'
        ],
        [
          'Download file',
          '`GET /api/imports/:id/file` sends the uploaded CSV back as an attachment named like the upload (the creator or an administrator).'
        ],
        [
          'Delete and roll back',
          'A cancelled or failed job can be rolled back (what it wrote before it stopped) and deleted; a pending or processing one must be stopped first.'
        ]
      ]
    },
    { type: 'h3', id: 'imports-health', text: 'Import health' },
    {
      type: 'p',
      text: 'Above the runs table (admins), one card per active definition: when it last ran, whether that is late for the cadence the staleness setting expects (or, unmonitored, how often runs have actually landed), its error rate over the last 30 days, a bar per recent run sized by rows imported (failed runs in red), and how much its staging table holds. Click a card to filter the runs to that import. `GET /api/staged-imports/definition-health?days=30` and `GET /api/staged-imports/staging-tables` back it.'
    },
    { type: 'h2', id: 'imports-definitions', text: 'Definitions' },
    {
      type: 'p',
      text: 'Admin-only registry for staged imports: key, label, staging table, procedure, loader (batched inserts by default; bulk = a file on an SMB share plus BULK INSERT, which needs smbclient and SAMBA_* on the host — when the share, smbclient or the BULK INSERT permission is unavailable the run continues on batched inserts and its log says so; "Bulk only" fails instead), lock group (runs sharing a group never overlap; blank = the staging table), "Recalculate rollups for" (procedure mode — collections the procedure writes; after each run the stored rollups those rows feed are recomputed over their whole parent table, a chunk at a time, writing only values that differ, because a procedure bypasses the hooks that normally keep them current), "Empty staging after" (opt-in: days after the newest completed run at which the daily `staged-import-staging-purge` job empties the staging table, never while a run of it is queued or running; blank keeps the last file — `POST /api/staged-imports/definitions/:id/purge-staging` empties it by hand), processor (stored procedure, items service, or a registered import processor), sort, and "After each run" — an ordered list of flows executed right after a successful run with the run summary as payload (import_key, run_id, row_count, duration_seconds, created_by). That is the hook for work the raw-SQL import cannot trigger itself, e.g. an Auto Sweep flow op that re-evaluates automatic workflow transitions once purchase orders have landed. Every active flow on the generic "Staged Import Completed" trigger fires too, minus the ones already listed. Definitions are deactivated rather than deleted, so their run history stays readable while new uploads are blocked. "Receipt to owners after each run" is off by default: when on, each record the run touched sends its current owners one in-app message with what the import did for it (the definition\'s post-run handler defines the summary — a purchase-order import might report the linked PO number plus matched and unmatched line counts).'
    },
    {
      type: 'warn',
      text: 'Both importers are admin-only for writes, and `nivaro_*` system tables are blocked as collection-import targets. Staging table and procedure names are validated as plain identifiers because they are interpolated into SQL — BULK INSERT and EXEC cannot bind an object name.'
    }
  ]
}

export const slaTrackingGuide: DocSection = {
  id: 'sla-tracking-guide',
  label: 'SLA Tracking',
  content: [
    { type: 'h1', id: 'sla-tracking-guide', text: 'SLA Tracking' },
    {
      type: 'p',
      text: 'SLA Rules define time limits for how long a workflow instance can remain in a given state. The system tracks warning thresholds (% of duration elapsed) and full breaches, with optional escalation user notifications.'
    },
    { type: 'h3', text: 'Creating an SLA rule' },
    { type: 'p', text: 'Navigate to Workflow → Deadlines & risk → SLA rules. Click New Rule:' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['Name', 'Display label for the rule.'],
        ['Workflow Template', 'The workflow this rule applies to.'],
        ['State Key', 'The specific workflow state to measure time in.'],
        ['Duration (hours)', 'Total allowed time in this state.'],
        [
          'Warning Threshold %',
          'Notification fires when this % of duration has elapsed. Default 80%.'
        ],
        [
          'Business Hours Only',
          "When enabled, only counts working hours towards elapsed time — the days, hours and holidays from Settings → SLA, evaluated in the SLA timezone (or the record's regional clock when its region is mapped)."
        ],
        ['Notify on Warning', 'Send in-app notification to escalation user at warning threshold.'],
        ['Notify on Breach', 'Send in-app notification to escalation user on full breach.'],
        ['Escalation User', 'Optional. User to notify on warning/breach.']
      ]
    },
    { type: 'h3', text: 'Checking SLA status' },
    {
      type: 'p',
      text: 'The `SlaBadge` component can be embedded on any item page. It queries `GET /api/sla/status/:collection/:item` and renders a colored badge:'
    },
    {
      type: 'table',
      head: ['Badge', 'Meaning'],
      rows: [
        ['On Track (green)', 'Below warning threshold.'],
        ['Warning (amber)', 'Past warning threshold but not yet breached.'],
        ['Breached (red)', 'Over the full allowed duration.'],
        ['No SLA (gray)', 'No active SLA rule for the current workflow state.']
      ]
    },
    {
      type: 'note',
      text: "SLA elapsed time is computed on-demand from workflow history timestamps — no background job required. Business hours use the schedule and timezone configured in Settings → SLA (default Mon–Fri, 09:00–17:00) — the zone matters: an empty timezone means the API server's clock, which is UTC in a deployed container. Regional clocks can override the zone per record."
    }
  ]
}

export const alertEngineGuide: DocSection = {
  id: 'alert-engine-guide',
  label: 'Alert & Threshold Engine',
  content: [
    { type: 'h1', id: 'alert-engine-guide', text: 'Alert & Threshold Engine' },
    {
      type: 'p',
      text: 'Alert Definitions watch collection fields for threshold conditions and notify subscribed users when conditions are met. Alerts fire on item create/update hooks and can also be triggered manually.'
    },
    { type: 'h3', text: 'Creating an alert definition' },
    { type: 'p', text: 'Navigate to Notifications → Alerts. Click New Alert (admin only):' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['Name', 'Display label.'],
        ['Category', 'Grouping tag, e.g. "compliance", "performance", "general".'],
        ['Collection', 'The collection to watch.'],
        ['Field', 'The field whose value is compared.'],
        ['Operator', 'Comparison: gt, gte, lt, lte, eq, neq.'],
        ['Threshold', 'Numeric value to compare against.'],
        ['Unit', 'Display-only label for the threshold, e.g. "count", "$", "days".'],
        ['Cooldown (minutes)', 'Min time between repeat alerts for the same item. Default 60.'],
        [
          'Filters (JSON)',
          'Optional additional conditions to scope which records trigger the alert.'
        ]
      ]
    },
    { type: 'h3', text: 'Subscribing to alerts' },
    {
      type: 'p',
      text: "Any authenticated user with read access to the alert's collection can subscribe via `POST /api/alerts/subscriptions`. Each subscription controls whether to receive email and/or in-app notifications."
    },
    { type: 'h3', text: 'How evaluation works' },
    {
      type: 'p',
      text: 'On every item create/update, `hooks/alerts.ts` fires a fire-and-forget evaluation for that collection. For each active matching alert definition, the field value is compared against the threshold. If the condition is met and the cooldown has passed, all subscribers are notified.'
    },
    {
      type: 'p',
      text: 'Admins can also trigger a full scan via `POST /api/alerts/evaluate` — this evaluates all active alerts against all records in their target collections.'
    },
    {
      type: 'table',
      head: ['Operator', 'Fires when field value is...'],
      rows: [
        ['gt', 'Greater than threshold'],
        ['gte', 'Greater than or equal to threshold'],
        ['lt', 'Less than threshold'],
        ['lte', 'Less than or equal to threshold'],
        ['eq', 'Equal to threshold'],
        ['neq', 'Not equal to threshold']
      ]
    },
    {
      type: 'note',
      text: 'Alert log entries are written to `nivaro_alert_log` on each trigger. The alert list page shows subscriber count and last triggered time per definition.'
    }
  ]
}

export const submissionFormsApiDoc: DocSection = {
  id: 'submission-forms-api',
  label: 'Submission Forms API',
  content: [
    { type: 'h1', id: 'submission-forms-api', text: 'Submission Forms API' },
    {
      type: 'p',
      text: 'Admin endpoints require admin access. Public endpoints require no authentication.'
    },
    { type: 'h3', text: 'Admin — Form management' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/submission-forms', 'List all forms with submission counts.'],
        ['GET', '/api/submission-forms/:id', 'Single form detail.'],
        [
          'POST',
          '/api/submission-forms',
          'Create a form. Body: { name, collection, fields, password?, expires_at?, rate_limit_per_hour?, success_message? }'
        ],
        ['PATCH', '/api/submission-forms/:id', 'Update form.'],
        ['DELETE', '/api/submission-forms/:id', 'Delete form and all submissions.'],
        [
          'GET',
          '/api/submission-forms/:id/submissions',
          'List submissions for a form (paginated).'
        ],
        ['DELETE', '/api/submission-forms/:id/submissions/:subId', 'Delete a specific submission.']
      ]
    },
    { type: 'h3', text: 'Public — Unauthenticated' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/submission-forms/public/:token',
          'Get form metadata (name, fields, success_message). 404 if inactive/expired.'
        ],
        [
          'POST',
          '/api/submission-forms/public/:token',
          'Submit data. Body: { data: {}, password? }. Rate-limited per IP.'
        ]
      ]
    },
    {
      type: 'pre',
      code: `// POST /api/submission-forms/public/:token
{ "data": { "name": "Jane Doe", "email": "jane@example.com", "message": "Hello" } }

// Password-protected form
{ "data": { ... }, "password": "secret123" }

// Response on success
{ "data": { "id": "uuid", "message": "Thank you for your submission." } }`
    }
  ]
}

export const fieldWatchesApiDoc: DocSection = {
  id: 'field-watches-api',
  label: 'Field Watches API',
  content: [
    { type: 'h1', id: 'field-watches-api', text: 'Field Watches API' },
    {
      type: 'p',
      text: 'All endpoints require authentication. Create/delete watches requires admin access.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        ['GET', '/api/field-watches', 'Any user', 'List all watches with subscriber count.'],
        ['GET', '/api/field-watches/:id', 'Any user', 'Single watch detail with subscriber list.'],
        ['POST', '/api/field-watches', 'Admin', 'Create watch. Body: { name, collection, field }.'],
        ['PATCH', '/api/field-watches/:id', 'Admin', 'Update watch.'],
        ['DELETE', '/api/field-watches/:id', 'Admin', 'Delete watch and all subscriptions.'],
        [
          'POST',
          '/api/field-watches/:id/subscribe',
          'Any user (read access)',
          'Subscribe current user to watch.'
        ],
        ['DELETE', '/api/field-watches/:id/unsubscribe', 'Any user', 'Unsubscribe current user.'],
        [
          'GET',
          '/api/field-watches/my-subscriptions',
          'Any user',
          'List watches the current user is subscribed to.'
        ]
      ]
    }
  ]
}

export const notificationSubscriptionsApiDoc: DocSection = {
  id: 'notification-subscriptions-api',
  label: 'Notification Subscriptions API',
  content: [
    { type: 'h1', id: 'notification-subscriptions-api', text: 'Notification Subscriptions API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        [
          'GET',
          '/api/notification-subscriptions',
          'Any user',
          "List current user's subscriptions."
        ],
        [
          'POST',
          '/api/notification-subscriptions',
          'Any user',
          'Create subscription. Body: { collection, event_type, filter_field?, filter_value?, filters?, label? }. `filters` is the multi-dimension list shown above and applies to create, update, delete and workflow_transition alike.'
        ],
        ['PATCH', '/api/notification-subscriptions/:id', 'Owner / Admin', 'Update subscription.'],
        ['DELETE', '/api/notification-subscriptions/:id', 'Owner / Admin', 'Delete subscription.'],
        [
          'GET',
          '/api/notification-subscriptions/admin/all',
          'Admin',
          'All subscriptions across all users.'
        ],
        [
          'GET',
          '/api/notification-subscriptions/admin/stats',
          'Admin',
          'Subscription counts grouped by collection + event_type.'
        ]
      ]
    },
    {
      type: 'pre',
      code: `// POST /api/notification-subscriptions
{
  "collection": "projects",
  "event_type": "create",
  "filter_field": "status",
  "filter_value": "approved",
  "filters": [{ "field": "divisions", "op": "intersects", "value": [2] }],
  "label": "New approved projects in Zone 2"
}`
    }
  ]
}

export const importsApiDoc: DocSection = {
  id: 'imports-api',
  label: 'Data Import API',
  content: [
    { type: 'h1', id: 'imports-api', text: 'Data Import API' },
    { type: 'p', text: 'All endpoints require admin access.' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/imports', 'List all import jobs (newest first).'],
        ['GET', '/api/imports/:id', 'Single job with full error list.'],
        ['POST', '/api/imports', 'Create and start an import job.'],
        ['DELETE', '/api/imports/:id', 'Delete a job record (completed/failed only).']
      ]
    },
    { type: 'h3', text: 'Creating an import' },
    {
      type: 'pre',
      code: `POST /api/imports
{
  "collection": "projects",
  "file_name": "projects_q1.csv",
  "csv_data": "id,name,status\\n1,Alpha,active\\n2,Beta,draft",
  "column_map": { "id": "id", "name": "name", "status": "status" },
  "duplicate_strategy": "skip",   // "skip" | "update" | "error"
  "id_field": "id"                // field used for duplicate detection
}

→ 202 { "data": { "id": "uuid", "status": "pending", ... } }`
    },
    { type: 'h3', text: 'Job status fields' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['status', 'pending → processing → completed / failed'],
        ['total_rows', 'Total CSV rows parsed.'],
        ['processed_rows', 'Rows attempted so far.'],
        ['created_rows', 'New records inserted.'],
        ['updated_rows', 'Existing records updated.'],
        ['skipped_rows', 'Rows skipped by duplicate strategy.'],
        ['error_rows', 'Rows that failed (see errors JSON array).']
      ]
    },
    {
      type: 'note',
      text: "Socket.io emits `import:progress` events to the creating user's room every 10 rows: `{ jobId, processed, total, created, updated, skipped, errors }`"
    }
  ]
}

export const slaApiDoc: DocSection = {
  id: 'sla-api',
  label: 'SLA API',
  content: [
    { type: 'h1', id: 'sla-api', text: 'SLA API' },
    {
      type: 'p',
      text: 'Rule management requires admin access. Status endpoints require authentication.'
    },
    { type: 'h3', text: 'Rules (admin)' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/sla/rules', 'List all SLA rules with workflow template name.'],
        ['GET', '/api/sla/rules/:id', 'Single rule.'],
        [
          'POST',
          '/api/sla/rules',
          'Create rule. Body: { name, workflow_template, state_key, duration_hours, warning_threshold_pct?, business_hours_only?, notify_on_warning?, notify_on_breach?, escalation_user?, is_active? }.'
        ],
        ['PATCH', '/api/sla/rules/:id', 'Update rule.'],
        ['DELETE', '/api/sla/rules/:id', 'Delete rule.']
      ]
    },
    { type: 'h3', text: 'Status (authenticated)' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/sla/status/:collection/:item', 'SLA status for one record.'],
        [
          'GET',
          '/api/sla/status?collection=x&items=id1,id2',
          'Batch SLA status for multiple records.'
        ]
      ]
    },
    {
      type: 'pre',
      code: `// GET /api/sla/status/:collection/:item
{
  "data": {
    "rule": { "id": 1, "name": "Approval SLA", "duration_hours": 48, ... },
    "state_key": "pending_approval",
    "entered_at": "2026-06-01T09:00:00.000Z",
    "elapsed_hours": 36.5,
    "elapsed_pct": 76,
    "status": "on_track",   // "on_track" | "warning" | "breached" | "no_sla"
    "remaining_hours": 11.5
  }
}`
    }
  ]
}

export const alertsApiDoc: DocSection = {
  id: 'alerts-api',
  label: 'Alerts API',
  content: [
    { type: 'h1', id: 'alerts-api', text: 'Alerts API' },
    { type: 'h3', text: 'Definitions (admin)' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/alerts/definitions',
          'List all definitions with subscriber_count and last_triggered.'
        ],
        ['GET', '/api/alerts/definitions/:id', 'Single definition with subscriber list.'],
        ['POST', '/api/alerts/definitions', 'Create definition.'],
        ['PATCH', '/api/alerts/definitions/:id', 'Update definition.'],
        [
          'DELETE',
          '/api/alerts/definitions/:id',
          'Delete definition and its subscriptions + log entries.'
        ],
        [
          'POST',
          '/api/alerts/evaluate',
          'Manual full scan — evaluate all active alerts against all records.'
        ]
      ]
    },
    { type: 'h3', text: 'Subscriptions (authenticated)' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/alerts/subscriptions', "List current user's alert subscriptions."],
        [
          'POST',
          '/api/alerts/subscriptions',
          'Subscribe. Body: { alert_definition, notify_email?, notify_inapp? }. Upserts.'
        ],
        ['DELETE', '/api/alerts/subscriptions/:id', 'Unsubscribe (own or admin).']
      ]
    },
    { type: 'h3', text: 'Log (admin)' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        ['GET', '/api/alerts/log', 'Last 100 alert trigger log entries. Filter: ?definition=:id']
      ]
    },
    {
      type: 'pre',
      code: `// POST /api/alerts/definitions
{
  "name": "High value pending",
  "category": "compliance",
  "collection": "projects",
  "field": "amount",
  "operator": "gt",
  "threshold": 1000000,
  "unit": "$",
  "cooldown_minutes": 120
}`
    },
    {
      type: 'note',
      text: "Subscription permission check: users must have `read` access to the alert's collection. Admins bypass this check."
    }
  ]
}

export const presenceApiDoc: DocSection = {
  id: 'presence-api',
  label: 'Presence API',
  content: [
    { type: 'h1', id: 'presence-api', text: 'Presence API' },
    { type: 'h3', text: 'Public — no auth required' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/presence.js',
          'Serve the embeddable tracker script. Ping interval is injected from settings. Cache-Control: no-cache.'
        ],
        [
          'POST',
          '/api/presence/ping',
          'Upsert a session in Redis with SESSION_TTL. Body: { sessionId, pageUrl, userId?, userEmail?, userName?, deviceType?, ... }. Always 204 (never a server error): a beat that could not be recorded (Redis, database or sign-in check busy) answers 204 with x-presence-recorded: 0 and Retry-After — the next beat records it.'
        ],
        ['POST', '/api/presence/disconnect', 'Delete a session immediately. Body: { sessionId }.']
      ]
    },
    { type: 'h3', text: 'Admin — requireAdmin' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/presence/sessions',
          'List all active sessions. Returns { data: PresenceSession[], total }.'
        ],
        ['DELETE', '/api/presence/sessions/:sessionId', 'Force-expire a specific session.']
      ]
    },
    { type: 'h3', text: 'Socket.io — real-time updates' },
    {
      type: 'p',
      text: 'Join room `presence:admin` to receive live updates. The server emits `presence:update` with `{ sessions }` on every ping, disconnect, and on a configurable sweep interval (default 8s) to flush expired sessions.'
    },
    {
      type: 'pre',
      code: `socket.emit('join', 'presence:admin');
socket.on('presence:update', ({ sessions }) => {
  console.log('Active sessions:', sessions.length);
});`
    },
    { type: 'h3', text: 'PresenceSession shape' },
    {
      type: 'table',
      head: ['Field', 'Type', 'Description'],
      rows: [
        ['sessionId', 'string', 'UUID stored in client localStorage.'],
        ['pageUrl', 'string', 'Current page URL.'],
        ['pageTitle', 'string|null', 'Current page title.'],
        ['userId / userEmail / userName', 'string|null', 'Client-asserted identity.'],
        ['deviceType', 'string|null', 'desktop, tablet, or mobile.'],
        ['ip', 'string|null', 'Server-side request IP.'],
        ['firstSeen / lastSeen', 'ISO string', 'First ping and most recent ping timestamps.']
      ]
    }
  ]
}

export const analyticsApiDoc: DocSection = {
  id: 'analytics-api',
  label: 'Analytics API',
  content: [
    { type: 'h1', id: 'analytics-api', text: 'Analytics API' },
    { type: 'h3', text: 'Public — no auth required' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'POST',
          '/api/analytics/pageview',
          'Record a page view. Returns { id }. Body: { sessionId, pageUrl, pageTitle?, referrer?, deviceType?, userId?, userEmail?, userName?, previousViewId?, previousDuration? }'
        ],
        [
          'PATCH',
          '/api/analytics/pageview/:id',
          'Update duration for a view. Body: { duration (seconds), sessionId }. sessionId must match the stored row (IDOR guard). Only updates if duration_seconds is currently NULL.'
        ]
      ]
    },
    { type: 'h3', text: 'Authenticated' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/analytics/pageviews/stats',
          'Aggregated stats. Query: ?period=1d|7d|30d. Returns { total_views, unique_sessions, unique_pages, top_pages[] }.'
        ],
        [
          'GET',
          '/api/analytics/pageviews',
          'Paginated view list. Query: ?period=&page=&limit=&search=&session_id=. Returns { data, total, page, limit }.'
        ]
      ]
    },
    { type: 'h3', text: 'Stats response shape' },
    {
      type: 'pre',
      code: `{
  "total_views": 1240,
  "unique_sessions": 312,
  "unique_pages": 87,
  "top_pages": [
    { "page_url": "/products", "views": 310, "unique_sessions": 98 }
  ]
}`
    },
    {
      type: 'note',
      text: "The PATCH endpoint requires `sessionId` in the body to prevent IDOR — a caller who knows a view ID cannot update another session's duration without the originating session ID."
    }
  ]
}

export const atRiskFlagging: DocSection = {
  id: 'at-risk-flagging',
  label: 'At-Risk Flagging',
  content: [
    { type: 'h1', id: 'at-risk-flagging', text: 'At-Risk Flagging' },
    {
      type: 'p',
      text: 'At-risk rules are the generic row-highlight engine: rows matching a rule\'s conditions get a coloured tint in the collection browser AND in queue worklists — overdue items, budget overruns, records sent back for rework, missing data. Flagged rows also get a flag icon, and an "At risk (N)" chip above the table filters the view down to flagged rows only.'
    },
    { type: 'h3', text: 'Filtering by a rule' },
    {
      type: 'p',
      text: 'Every rule is also a filter. In the collection browser each active rule renders as a pill in the toolbar ("On hold", "Sent back"); in queues the "Row colors" legend swatches are the same toggles, and the filter rail carries a "Highlight rule" select. The filter runs server-side over the whole set — the rule\'s conditions compile to SQL (`$at_risk` items condition; queue `at_risk_rule` filter) — so paging and totals are exact. Several picked rules OR together. Cross-field references (`{{field}} * n`) filter too; a rule with an operator that cannot compile matches nothing rather than everything.'
    },
    { type: 'h3', text: 'Managing rules' },
    {
      type: 'p',
      text: 'In the collection browser, admins see a "Manage rules" button next to the At-risk chip. The inline panel lists the collection\'s rules and lets you create, edit, activate/deactivate, and delete them. Each rule has:'
    },
    {
      type: 'table',
      head: ['Setting', 'Description'],
      rows: [
        ['Name', 'Shown in the flag tooltip when the rule matches a row.'],
        [
          'Conditions',
          'One or more field / operator / value rows. ALL must match (AND) for the rule to flag a row.'
        ],
        [
          'Highlight',
          '`red` (default), `amber`, `yellow`, `green`, `blue`, or `purple` — controls the row tint. The first matching rule decides the colour.'
        ],
        ['Active', 'Inactive rules are kept but not evaluated.']
      ]
    },
    { type: 'h3', text: 'Operators and cross-field references' },
    {
      type: 'ul',
      items: [
        'Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `null`, `nnull`.',
        "A condition value can reference another field on the same row: `{{budget}}` compares against the row's budget value.",
        'A field reference can carry a scale or offset: `{{budget}} * 0.9` or `{{baseline}} + 10` — e.g. flag rows where `spend gte {{budget}} * 0.9` (spend has reached 90% of budget).',
        'Numbers, booleans, and dates are coerced for comparison; `contains` is case-insensitive.'
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Auth', 'Description'],
      rows: [
        ['GET', '/api/at-risk/rules?collection=', 'Admin', 'List rules.'],
        [
          'POST',
          '/api/at-risk/rules',
          'Admin',
          'Create. Body: `{ collection, name, conditions[], highlight_color?, is_active? }`.'
        ],
        ['PATCH', '/api/at-risk/rules/:id', 'Admin', 'Update any rule field.'],
        ['DELETE', '/api/at-risk/rules/:id', 'Admin', 'Delete. → 204'],
        [
          'GET',
          '/api/at-risk/rules/active?collection=',
          'Authenticated',
          'Active rules for a collection — requires read permission on the collection.'
        ],
        [
          'POST',
          '/api/at-risk/evaluate',
          'Authenticated',
          '`{ collection, ids[] }` (max 500) → `{ data: { [id]: { at_risk, rule, color } } }`. Only flagged ids are returned.'
        ],
        [
          'GET',
          '/api/at-risk/summary',
          'Authenticated',
          'Per-collection at-risk counts across all active rules the caller can read (scans up to 1000 rows per collection).'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Rules live in `nivaro_at_risk_rules`; system (`nivaro_*`) collections cannot have rules. SDK: `listAtRiskRules`, `listActiveAtRiskRules`, `createAtRiskRule`, `updateAtRiskRule`, `deleteAtRiskRule`, `evaluateAtRisk(collection, ids)`, `readAtRiskSummary()`.'
    }
  ]
}

export const queueSlaTimers: DocSection = {
  id: 'queue-sla-timers',
  label: 'Queue SLA Timers',
  content: [
    { type: 'h1', id: 'queue-sla-timers', text: 'Queue SLA Timers' },
    {
      type: 'p',
      text: 'The collection browser shows a live SLA column for workflow-bound collections that have active SLA rules — turning any filtered list into a work queue with countdown timers. No configuration beyond existing SLA rules is needed.'
    },
    { type: 'h3', text: 'What you see' },
    {
      type: 'table',
      head: ['Badge', 'Meaning'],
      rows: [
        ['Green — "Xh left"', 'Within the SLA duration and below the warning threshold.'],
        ['Amber — "Xh left"', "Past the rule's warning threshold percentage but not yet breached."],
        ['Red — "overdue Xh"', 'The SLA duration has elapsed; shows how far overdue the item is.'],
        ['—', "No workflow instance, or no active SLA rule for the item's current state."]
      ]
    },
    {
      type: 'p',
      text: 'The column appears automatically when any visible row has SLA data, and the timers refresh every 60 seconds while the page is open.'
    },
    { type: 'h3', text: 'API' },
    {
      type: 'pre',
      code: `// POST /api/sla/status/batch
{ "collection": "tickets", "ids": [101, 102, 103] }

// → map keyed by item id; items without an active SLA are omitted
{
  "data": {
    "101": {
      "state_key": "in_progress",
      "elapsed_hours": 5.2,
      "duration_hours": 8,
      "status": "warning",          // ok | warning | breached
      "remaining_hours": 2.8
    }
  }
}`
    },
    {
      type: 'note',
      text: 'Requires read permission on the collection. Elapsed time is computed on demand from `nivaro_workflow_history` (business-hours aware when the rule says so) — the batch endpoint is just a multi-item version of `GET /api/sla/status/:collection/:item`. SDK: `readSlaStatusBatch(collection, ids)`.'
    }
  ]
}

export const dataIntegrityGuide: DocSection = {
  id: 'data-integrity',
  label: 'Data Integrity',
  content: [
    { type: 'h1', id: 'data-integrity', text: 'Data Integrity' },
    {
      type: 'p',
      text: 'Data Integrity (Monitoring → Data Integrity, `/data-integrity`) answers "which records would fail their own form today". Pick a collection and run its checks over the newest records; every finding names the record, the field, and what is wrong in plain language. A nightly schedule can re-run a collection and notify you when the count rises.'
    },
    {
      type: 'p',
      text: 'Every finding row on a run carries "Assign…": pick a person and the finding becomes an open task on the record (title "Data integrity: <message>") with an in-app notification; the sweep page is where an admin triages a whole run, so routing lives there as well as on the record banner (#37). API: POST /api/config-conformance/findings/:id/assign {user_id}.'
    },
    { type: 'h3', text: 'What it checks' },
    {
      type: 'table',
      head: ['Check', 'What counts as a finding'],
      rows: [
        ['Required empty', 'A required field (or required M2M link) is empty on the record.'],
        [
          'Validation',
          'A field value fails one of its validation rules — the same evaluator the save path uses. Date-offset rules ("at least 7 days from today") are judged against the record\'s creation date.'
        ],
        [
          'Not an available option',
          "A cascade-filtered picker holds a value its parent would no longer offer (a sub type outside the chosen project type). Cascades whose filter column is a dotted path or walks a to-many alias (`regions.region`, `filter_via_many`) are compiled per record with the form's own cascade builder, so a project outside the record's zone is found too."
        ],
        [
          'Not an option the picker offers',
          'A picker narrowed by its own `option_filter` holds a value that filter excludes. A filter with `$parent.<field>` tokens is resolved per record the way the form resolves it — from the record itself when it carries those fields, else from the record a grid shows it under — so "shipping location outside the request\'s region" is found. When a cascade already reported the same field, the cascade finding stands alone.'
        ],
        [
          'Lines breaking a field rule',
          'A line in an inline grid breaks its own required flag or validation rule ("Line 3: Qty is required") — only on columns the grid shows (its child table layout, with that layout\'s required overrides) and only on the lines its `row_filter` shows. Calendar-relative rules are left to the moment a line is typed. Reported on the parent record under the grid.'
        ],
        [
          'Broken display label',
          'Every part of the display template resolved empty, so the record shows as its internal id.'
        ],
        [
          'Lines missing rule inputs',
          "A line's rule INPUT is empty — a line item with no category has no basis for its task, GL category or PO line type, whatever those hold today. Reported per line naming the empty field and the targets it drives; fixed by filling the input on the record, never automatically."
        ],
        [
          'Lines off their rules',
          'An inline-grid row rule (task from the SKU, labor price locked to $1, line type from the parent) derives a different value than the child row stores. Every SAVED line of every checked record is re-derived from scratch with the same evaluator the grid runs as you type; a rule that derives nothing never counts as drift. The finding lists each line and the stored vs derived value: "Line 3: Price is $40.00 — rules derive $1.00 (locked); Task is \\"X\\" — rules derive \\"Y\\"".'
        ]
      ]
    },
    {
      type: 'note',
      text: "Row-rule checks read the rules on the collection's ACTIVE grouped layout — the same layout the API applies on line creates. Rules configured only on a slugged or role-conditional layout are a per-audience view and are not swept."
    },
    { type: 'h3', text: 'Fixing findings — proposals' },
    {
      type: 'p',
      text: 'On the record, the integrity banner lists the record\'s findings and every one has a "Fix…" button. It opens a list of PROPOSALS — concrete repairs the server worked out from the record, ranked by confidence, each showing the exact writes it would make (field: old → new), the basis it rests on, and a confidence: Confident (an only option, a rule-derived value), Likely (history, siblings, links), Manual (you decide). Nothing is written until you pick one; every apply goes through the normal write path and can be undone for 30 seconds.'
    },
    {
      type: 'table',
      head: ['Finding', 'Proposals it can make'],
      rows: [
        [
          'Not an available option',
          'Set the only option under the current parent · replace with the same-named option under the current parent · keep the value and set the PARENT it belongs to (shows who last changed the parent) · choose from the options that qualify · clear.'
        ],
        [
          'Required empty',
          "Copy from a linked record (the form's cross-record defaults) · the layout's default · restore the value it held before someone or an import blanked it · the one value every linked record agrees on (project → its region) · choose from the options the form would offer. Required links (M2M) get the same treatment and are created as junction rows."
        ],
        [
          'Validation',
          "The rule's boundary (minimum, maximum, N days from the creation date) or a normalized form of the current value (trimmed, upper/lower-cased, stripped) — only when it passes every rule on the field."
        ],
        [
          'Lines missing rule inputs',
          "Set the missing input from what sibling lines carry (lines with the same SKU elsewhere, this record's other lines) or choose it — either way the rules derive the rest of the line (task, GL category, PO line type, price) in the same write."
        ],
        [
          'Lines off their rules',
          'Re-run the rules on the drifted lines, previewing every change.'
        ],
        ['Broken display label', 'Regenerate the id from its pattern.'],
        [
          'Always',
          '"Ask <owner> to resolve it" creates a task on the record for its current workflow owner (or creator) with the finding text — for when nothing on the record can derive a value. "Ask AI for a suggestion" (opt-in, needs the AI key) has the model pick from the SAME candidate list; it is marked AI, ranked last, and never applied on its own.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'On the run: filter by rule and field, and the bulk bar offers "Apply confident fixes…" — for each affected record the top proposal is applied only when its confidence is high; everything else is counted as "needs a person". "Re-run rules…" and "Clear values…" remain for their rules (cap 1,000 records).',
        'Every write goes through the items service, so RBAC, validation, locks, hooks, and rollup recalcs apply exactly as if someone had edited the record.'
      ]
    },
    { type: 'h3', text: 'API' },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET /api/config-conformance/collections`',
          'Collections with anything to check, with per-kind counts (including grids with row rules).'
        ],
        [
          '`POST /api/config-conformance/:collection/run`',
          'Start a run (`{limit}` — newest N records, 0 = whole collection). 202 + run id; 409 while one is running.'
        ],
        [
          '`GET /api/config-conformance/runs/:id`',
          'Run status + paged findings; `rule=` and `field=` facets.'
        ],
        [
          '`POST /api/config-conformance/runs/:id/remediate`',
          '`{action:"apply-high"|"clear"|"rederive", field, rule}` — bulk fix across the run\'s affected records.'
        ],
        [
          '`POST /api/config-conformance/record/:collection/:id/proposals`',
          '`{field, rule, message}` → ranked proposals for one finding (read permission; writes nothing). `/proposals/ai` returns one AI suggestion from the same candidates.'
        ],
        [
          '`GET /api/config-conformance/record/:collection/:id`',
          'Findings for one record from the latest completed run (drives the form banner).'
        ],
        [
          '`POST /api/config-conformance/record/:collection/:id/fix`',
          '`{field, rule, proposal_id, choice?}` applies one proposal (the server re-derives the list and matches by id); `{undo: writes}` reverses a previous apply. Without proposal_id the legacy one-click fix runs (clear / regenerate / re-derive).'
        ],
        [
          '`GET /api/config-conformance/writers-agree?per_collection=`',
          'Admin. Re-checks a sample of records through BOTH integrity paths — the cached live check the form banner uses and a fresh compile of the same checks — and lists any record where they disagree. Zero disagreements is the expected answer; the readiness check `integrity-writers-agree` runs it nightly.'
        ]
      ]
    },
    { type: 'h3', text: 'Two writers, one answer' },
    {
      type: 'p',
      text: 'The record banner and the collection sweep are two code paths over one compiled check set, and a compile cache sits in between. `writers-agree` is the proof they still say the same thing: it evaluates the newest records per collection through each path and reports every finding one produced and the other did not. A disagreement means a stale compile or a check that reads request state — a defect to fix, never a finding to remediate.'
    },
    { type: 'h3', text: 'What changed my number?' },
    {
      type: 'p',
      text: "Every rollup header chip (the Σ line under a total on the record form) carries a **What changed it** section: the events that moved the figure in the last 24 hours, 7 days or 30 days — child rows added, changed, removed, moved in from or out to another parent, with who, when, the old → new value and the delta each event contributed, plus a net across the window and an estimate of the value at the start of it. Rows an import created carry an `import` tag. Backed by `GET /api/lineage/:collection/:id/:field/changes?hours=|since=`, which reads revision deltas and trash entries of the contributing collection and applies the rollup's own source filter, so a line the total never counted never appears in its trail."
    },
    { type: 'h2', id: 'inactive-people', text: 'Inactive people' },
    {
      type: 'p',
      text: 'The third tab answers "who is still named on live work but can no longer act?" — accounts that are suspended, redacted, anonymised or import placeholders, and what still points at them. Sources are discovered from the schema: every foreign key from a business collection into the users table, every junction or M2A leg that can hold a user, plus owner-group seats, team places, manually added record owners and open tasks. It opens on the narrowest question (assignments on records in an open workflow, and seats) and widens by switch to closed records, created-by / updated-by stamps, and the person\'s own saved sets.'
    },
    {
      type: 'p',
      text: 'Each row shows when the account was suspended or redacted — only a date something recorded (the activity row or user edit that suspended it, or the redaction date), never the last directory check; a dash means nothing says when. **Sort by** orders the list by most to hand on (the default) or by **Suspended date**, newest first; the arrow button next to it flips to oldest first. People with no recorded date always come last.'
    },
    {
      type: 'p',
      text: 'Expand a person to see each link type with its count. Record links list the records and can be handed to an active person — each write goes through the items service as you, so permissions, hooks and revisions apply, and a junction link the successor already holds is removed rather than doubled. Seats and team places list the pipeline, state, scope and who else holds the place; one with nobody else who can act is flagged, and any selection can be handed on or removed. Machine accounts (integration, bot, service) are never listed.'
    },
    {
      type: 'table',
      head: ['Endpoint', 'Purpose'],
      rows: [
        [
          '`GET /api/inactive-user-links?fresh=1`',
          'The scan: sources, people (with `suspended_at`), per-source counts (admin; cached 2 minutes).'
        ],
        [
          '`GET /api/inactive-user-links/:userId/records?source=`',
          'Records behind one link type; platform sources also return described `entries`.'
        ],
        [
          '`POST /api/inactive-user-links/:userId/reassign`',
          '`{source, to, ids?}` — hand records, seats, places or tasks to an active account (500 per call).'
        ],
        [
          '`POST /api/inactive-user-links/:userId/remove`',
          '`{source, ids}` — take the account off seats, team places or manual owner rows with no successor.'
        ],
        [
          '`GET /api/inactive-user-links/offload`',
          'The People to offload list: suspended or redacted people who still hold work, most first, with counts per kind (admin; cached 1 minute). `?sort=suspended_desc` / `suspended_asc` orders by when they were suspended (undated last) before the list is cut to 50.'
        ]
      ]
    },
    { type: 'h3', text: 'People to offload and the suspension notice' },
    {
      type: 'p',
      text: 'Whenever people are suspended or redacted — by the directory sync, a Users-page edit or bulk action, offboarding, an account merge or a retention policy — every active administrator gets ONE notification per batch (category **System**, so it can be muted in Profile → Notification rules): "40 accounts were suspended by directory sync — 12 still own open work", linking to this tab. A sync that suspends forty people sends one notice, not forty; the administrator who made a change is not told about their own action. The work count comes from the same scan as this tab, counted with its default rules (owner seats, team places, open tasks, pending approvals and records on open workflows; never created-by stamps).'
    },
    {
      type: 'p',
      text: 'The **People to offload** card lists those people — name, when and how they were suspended, and how much they hold by kind — most work first, or by suspended date (newest or oldest first) with the Sort control on the card. Each row opens this tab on that person (`?person=<id>`), where the work is handed on. It draws nothing when nobody holds work. In the admin app it is an Overview section (administrators only, on by default, hide it in Customize); in the EFP portal it is the dashboard card "People to offload", placed beside "People needing attention". Approvals are listed but cannot be reassigned from here: change the approver on the approval chain.'
    },
    { type: 'h2', id: 'orphans', text: 'Orphans' },
    {
      type: 'p',
      text: 'The Orphans tab (`/data-integrity/orphans`) finds rows whose links point at records that no longer exist: a link field whose target was deleted, child rows whose parent is gone, link-table (many-to-many) rows with one side missing, and file fields whose file was removed. Every link is built from the relation and field metadata and kept only once its tables and columns are seen in the live database (the metadata is a claim, not truth); links that cannot be checked are listed with the reason (a missing table, a many-to-any link, types that cannot be compared). A link the database itself enforces with a trusted foreign key cannot dangle, so it is shown as enforced and never scanned. DB Health → Dangling foreign keys remains the nightly detector for plain business links; this tab covers the rest and repairs.'
    },
    {
      type: 'p',
      text: "**Run a full sweep** counts every link in the background (one statement per link with its own deadline on the database server, inside the heavy-read gate, on the background connection pool) and shows progress; you can leave the page, stop it, and the result is kept a week. **Count now** re-reads one link on its own. Pick a link to see its newest orphan rows: open any row, or pick rows and **Empty the link** (a nullable link field; each row is saved through the record's own save as you, with history) or **Remove link rows** (link-table rows only, and never when other tables have foreign keys pointing at that table). Both are previewed first, need a second press, re-check that each row still dangles, and write an `orphan-clear` / `orphan-delete` activity row naming the rows."
    },
    {
      type: 'table',
      head: ['Endpoint', 'Purpose'],
      rows: [
        [
          '`GET /api/orphans`',
          'Every link checked, the links skipped with why, and the last sweep (admin).'
        ],
        [
          '`GET /api/orphans/check?key=`',
          'Count + newest 25 rows for one link now (time-boxed, 503 when it runs out).'
        ],
        [
          '`POST /api/orphans/sweep`',
          'Start the background sweep (202; 409 while one runs). `POST /api/orphans/sweep/cancel` stops it.'
        ],
        [
          '`POST /api/orphans/preview`',
          '`{key, action: clear|delete, ids?}` → the rows that still dangle (≤200), a sentence and `plan_hash`.'
        ],
        [
          '`POST /api/orphans/apply`',
          '`{key, action, ids, plan_hash}` — runs exactly the previewed rows through the items service (409 STALE_PLAN when they differ).'
        ]
      ]
    }
  ]
}
