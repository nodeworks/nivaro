import type { DocSection } from '../types.js'

export const extOverview: DocSection = {
  id: 'ext-overview',
  label: 'Overview',
  content: [
    { type: 'h1', id: 'ext-overview', text: 'Extension Development — Overview' },
    {
      type: 'p',
      text: 'Extensions are Node.js plugins that live in `api/extensions/<name>/`. Each exports a default object with an `id` and `register(ctx)` function. The loader auto-discovers them at startup and after "Scan for new" requests.'
    },
    {
      type: 'p',
      text: 'TypeScript (`index.ts`) and compiled JS (`index.js`) are both supported. TypeScript files load directly via `tsx` in dev mode.'
    },
    {
      type: 'h3',
      id: 'ext-overview-minimal',
      text: 'Minimal Extension'
    },
    {
      type: 'pre',
      code: `// api/extensions/my-extension/index.ts
import { defineExtension } from '@nivaro/extension-kit';

export default defineExtension({
  id: 'my-extension',
  async register(ctx) {
    ctx.logger.info('my-extension registered');
  },
});`
    },
    { type: 'h3', id: 'ext-overview-routes', text: 'Routes and their gates' },
    {
      type: 'p',
      text: 'Every route an extension registers — through `app.register(plugin, { prefix })` or straight on `ctx.app` — is recorded with the gate it carries: `admin` (`requireAdmin`), `signed in` (`requireAuth` / `authenticate`), `custom` (some other onRequest / preHandler, named), or no gate at all. The Extensions registry sheet lists them, and the readiness check `extension-route-gates` warns on a route with no gate. A route that is meant to be public says so with `config: { public: true }` on the route, which the check accepts.'
    },
    {
      type: 'pre',
      code: `app.register(async (f) => {
  f.get('/partner/status', { preHandler: ctx.auth.requireAuth }, handler)
  f.post('/partner/webhook', { config: { public: true } }, webhookHandler) // deliberately open
}, { prefix: '/api' })`
    },
    { type: 'h3', id: 'ext-overview-tasks', text: 'Operational tasks' },
    {
      type: 'p',
      text: 'A repair, backfill or migration an extension owns is registered with `ctx.tasks.register(...)` and run from the admin console at Operations → Jobs → Repair tasks (/jobs/tasks) instead of a laptop shell: a dry run reports what a real run would do and writes nothing, one run at a time per task, every run a row under Jobs with its output kept for the console, and an activity row naming who ran what and what it left behind. A task says whether it can run on THIS host (`available()`) — one that shells out to scripts a built image does not carry shows its CLI instead of a dead button.'
    },
    {
      type: 'pre',
      code: `ctx.tasks.register({
  key: 'my-extension:orphan-rows',
  label: 'Orphan rows',
  description: 'Removes child rows whose parent was deleted before the FK existed.',
  group: 'Data repairs',
  leaves_behind: 'zz_backup_orphans_<stamp>',
  follow_up: 'Re-run the rollup backfill if totals look stale.',
  dryRun: async (rc) => {
    const n = await countOrphans(ctx.database)
    rc.log(\`\${n} rows would be removed\`)
    return { summary: \`\${n} rows would be removed\`, counts: { rows: n } }
  },
  execute: async (rc) => {
    const { removed, backup } = await removeOrphans(ctx.database, rc)
    return { summary: \`\${removed} rows removed\`, backup_tables: [backup] }
  }
})`
    },
    {
      type: 'ul',
      items: [
        'Routes (admin only): `GET /api/ops-tasks` (catalog + last ten runs each), `POST /api/ops-tasks/:key/run` with `{ "execute": true }` for a real run (dry by default; `409` while one runs), `GET /api/ops-tasks/runs/:id` (status, progress, outcome, output tail), `POST /api/ops-tasks/runs/:id/cancel` (cooperative — the task checks `rc.cancelled()` between chunks).',
        'The output tail lives in the process that ran the task; the run row itself is durable.',
        'In a test, `createTestContext().runTask(key, { execute })` runs the task with a recording context.'
      ]
    },
    { type: 'h3', id: 'ext-overview-seeds', text: 'Config seeds' },
    {
      type: 'p',
      text: 'Rows of a configuration collection an extension owns the definition of — a warehouse list, a category map, a set of reference values — are checked in beside its code and registered with `ctx.seeds.register(...)`. A seed is never applied at boot: it becomes the operational task `seed:<key>` whose dry run is the drift report (every row where the database differs from the file, which columns, and who last changed the row) and whose real run applies the file through the items service, as the admin who clicked, with `_change_reason` naming the seed. Rows match on `match_by` columns, never on `id`, so a seed survives an id-space difference between databases.'
    },
    {
      type: 'pre',
      code: `ctx.seeds.register({
  key: 'my-extension:warehouse-ordering',
  collection: 'warehouses',
  match_by: ['name'],
  rows: [
    { name: 'North DC', ordering_system: 'api' },
    { name: 'South DC', ordering_system: 'manual' }
  ],
  mode: 'fill-only' // creates missing rows, fills empty columns, never overwrites a value someone set
})`
    },
    {
      type: 'ul',
      items: [
        "`fill-only` creates rows the database lacks and fills columns that are empty there; a value someone set stays and is reported as drift. `authoritative` writes the file's values back over differing columns.",
        'A row that matches several database rows is `ambiguous`: reported, never written.',
        '`GET /api/config-seeds` lists the seeds; `GET /api/config-seeds/:key/drift` is the report as JSON (admin only). The task appears under Ops Tasks like any other.'
      ]
    },
    { type: 'h3', id: 'ext-overview-schema', text: 'Schema steps' },
    {
      type: 'p',
      text: "A table or column an extension keeps — a watermark table for a sweep, a column it adds to a business table, a registry row — is a schema step: `ctx.schema.step(id, { description, up, check })` declared inside `register()`. The loader runs each extension's steps right after its `register()` returns, in declaration order, each inside a transaction that holds the migration lock, and records what the step did in `nivaro_extension_schema_steps` with the same schema diff the migration ledger keeps (`+1 table`, `No schema change`). A step that ran once never runs again on that database; a step that threw is recorded as `error` and tried again on the next boot, and the steps after it wait. Nothing here replaces a lazily created table by accident: `up` should still guard with `hasTable` / `hasColumn`, because a database built by hand may already carry the object."
    },
    {
      type: 'pre',
      code: `ctx.schema.step('notice-watermarks', {
  description: 'Watermark table for the hourly notice sweep',
  up: async (db) => {
    if (!(await db.schema.hasTable('my_ext_notices'))) {
      await db.schema.createTable('my_ext_notices', (t) => {
        t.string('record_id', 36).primary()
        t.datetime('notified_at').notNullable()
      })
    }
  },
  check: async (db) =>
    (await db.schema.hasTable('my_ext_notices')) ? { ok: true } : { ok: false, detail: 'my_ext_notices is gone' }
})`
    },
    {
      type: 'ul',
      items: [
        '`check` runs after the step and on every readiness read; a check that fails reports drift — the readiness check `extension-schema-steps` fails while a step has not run or errored, and warns while a check reports drift.',
        'The registry sheet on the Extensions page lists every step with when it ran, the version that ran it, its schema summary and its check verdict.',
        'The ledger is per database (RUNTIME in the config inventory) — a step runs once on every database the extension boots against, including a fresh one at cutover.'
      ]
    },
    { type: 'h3', id: 'ext-overview-help-videos', text: 'Help videos' },
    {
      type: 'p',
      text: "`ctx.helpVideos` lets an extension ship help videos with itself. `declarePage({ key, label, app })` names a page key in the registry the Videos button and the editor's Where picker use, so authors can place a video on the extension's own screens before anyone has opened them. `registerStarter({ package, ids, contexts })` points at a help-video package inside the extension folder — the file Content Promotion → Help videos exports — and `addContexts(videoId, contexts)` adds screens (a collection, a collection at one pipeline step, or a page) to one video of it."
    },
    {
      type: 'pre',
      code: `ctx.helpVideos.declarePage({ key: 'acme.orders.board', label: 'Orders board', app: 'admin' })
ctx.helpVideos.registerStarter({
  package: 'videos/starters.tar',             // relative to the extension folder
  contexts: [{ kind: 'page', key: 'acme.orders.board' }]
})
ctx.helpVideos.addContexts('6f1c…', [{ kind: 'collection', key: 'orders', state_key: 'review' }])`
    },
    {
      type: 'ul',
      items: [
        'A starter video is imported once per database, after `register()` returns and in the background, as a DRAFT: never published, visible to authors only, never required viewing, rendered only when someone publishes it. An author reviews it, chooses who can watch and publishes it.',
        'The import runs the same checks as an administrator importing the package (manifest, sizes, checksums, media probes, edits re-normalized). Screens on a collection or step this instance does not have are skipped.',
        'A video id that already exists here is left alone, and so is one that was imported once and deleted since: each import leaves a `help-video-starter-import` activity row naming the video, and a later boot reads it and does nothing.',
        'The package path must stay inside the extension folder — an absolute path, `..`, or a link that leads outside is refused. A bad declaration is logged and skipped; it never stops the extension loading.',
        'Music uploaded to a starter video is dropped (an uploaded music file needs an owner); library music is kept when this instance has the track.',
        'Self-hosted only for now: in cloud mode the declarations are recorded on the registry sheet but nothing is written. Every declaration appears on the Extensions registry sheet under Help videos; `createTestContext()` records them under `registered.helpVideos`.'
      ]
    },
    { type: 'h3', id: 'ext-overview-kit', text: 'The extension kit' },
    {
      type: 'p',
      text: 'An extension cannot import `api/src` — the API compiles with `rootDir: src`, and a mounted extension runs against a built image that ships no source. `@nivaro/extension-kit` is the contract instead: the extension context (`ExtensionContext`), the default export shape (`ExtensionDefinition`, checked by `defineExtension`), and every registration the context accepts — bulk and item actions, readiness and integrity checks, notes providers, mail types, digest sections, obligation kinds, signals, import processors, flow operations and triggers. The API imports its own extension contract from the same package, so the two cannot drift.'
    },
    {
      type: 'ul',
      items: [
        'Types are exported with `export type`; importing one costs nothing at runtime.',
        'Two helpers are runtime code: `hasColumn(db, table, column)` — a per-database column probe for a writer that must keep working before a migration reaches the database — and `requesterInsertFields` / `requesterSelectColumns` for the ERP submission tables.',
        'Members are only ever added to the context. An extension built against an older kit keeps compiling; a member that arrived in a later core release is documented as such on the type.',
        'In the monorepo the kit is a workspace package; a mounted extension resolves it from the image. Released with `pnpm kit:release`.'
      ]
    },
    { type: 'h3', id: 'ext-overview-scaffold', text: 'Starting a new extension' },
    {
      type: 'p',
      text: '`nivaro ext init <id>` (the CLI that ships with `@nivaro/sdk`) writes `api/extensions/<id>/` with an `index.ts` on `defineExtension` — one setting, one hook, one scheduled job with a description, and one route behind `requireAuth` — a passing test on `createTestContext()`, and a README naming the context members it uses. The id must be kebab-case and the directory must not exist yet; `--dir` writes somewhere else. Restart the API and the extension appears on the Extensions page.'
    },
    {
      type: 'pre',
      code: `npx nivaro ext init acme-orders            # → api/extensions/acme-orders/
cd api && npx vitest run extensions/acme-orders
npx tsc -p extensions/tsconfig.json`
    },
    { type: 'h3', id: 'ext-overview-deprecations', text: 'Deprecated context members' },
    {
      type: 'p',
      text: 'A context member on its way out is listed in the kit as data — `KIT_DEPRECATIONS`, each entry naming the member, its replacement and the kit version it leaves in — because a `@deprecated` tag is invisible at runtime. The loader watches every listed member on the context it hands `register()`: the first use per extension per boot logs a warning, the Extensions registry sheet lists the members in use under "Deprecated members in use" with a use count, and the readiness check "Extensions avoid deprecated kit members" warns while any loaded extension still reads one. In a test, `createTestContext().calls.deprecations` holds one sentence per read. Nothing is deprecated today.'
    },
    { type: 'h3', id: 'ext-overview-testing', text: 'Testing an extension' },
    {
      type: 'p',
      text: '`createTestContext()` from the kit is a context whose every effect is recorded instead of sent — notifications, external calls, activity rows, flow emits, obligations — and whose registrations the test can run: `runHooks(collection, action, timing, ctx)`, `runCron(id)`, `deliverEvent(type, payload)`, and `invoke(method, url, req)` for a route the extension registered. Its database is `createTestDb({ tables })`, an in-memory knex-shaped fake that covers the chain extensions use (where, whereIn, first, pluck, count, insert, update, del, `raw`, `schema.hasColumn`, `transaction`); joins are accepted and ignored, so seed the joined columns on the row you expect back. Nothing boots the API.'
    },
    {
      type: 'pre',
      code: `import { createTestContext } from '@nivaro/extension-kit'
import ext from './index.js'

const ctx = createTestContext({ tables: { orders: [{ id: 1, owner: 'u1' }] } })
await ext.register(ctx)
await ctx.runHooks('orders', 'create', 'after', { keys: [1], result: { id: 1, owner: 'u1' } })
expect(ctx.calls.notifications).toHaveLength(1)
expect(ctx.registered.signals.map((s) => s.id)).toContain('my-extension:stuck')`
    },
    {
      type: 'h3',
      id: 'ext-overview-loading',
      text: 'Loading & Reloading'
    },
    {
      type: 'p',
      text: 'Extensions are loaded at startup. Reload without restarting:'
    },
    {
      type: 'pre',
      code: `POST /api/extensions/reload
Authorization: Bearer <admin-token>

// Returns list of newly loaded extensions and any errors`
    },
    {
      type: 'note',
      text: 'Extensions are auto-discovered from `api/extensions/*/index.{ts,js}`. Each must have a unique id. Duplicate IDs are logged and skipped.'
    },
    { type: 'h3', id: 'ext-overview-env', text: 'Environment manifest' },
    {
      type: 'p',
      text: 'An extension declares the variables it reads on its export. A required one that is not set fails `GET /api/preflight` and the readiness scorecard by name, the loader logs it at boot, and the Extensions registry sheet lists every declared variable as set or not set — never its value. Declare a credential with `secret: true`; leave `required` off for a variable whose absence only switches a behaviour off.'
    },
    {
      type: 'pre',
      code: `export default {
  id: 'my-extension',
  env: [
    { name: 'PARTNER_BASE_URL', required: true, description: 'The partner API this extension pushes to' },
    { name: 'PARTNER_CLIENT_SECRET', required: true, secret: true },
    { name: 'PARTNER_DRY_RUN', description: 'Set to 1 to log pushes instead of sending them' }
  ],
  async register(ctx) { … }
}`
    },
    { type: 'h3', id: 'ext-overview-runbooks', text: 'Runbooks' },
    {
      type: 'p',
      text: 'A long, multi-step operator script (a data conversion, a cutover chain) can be declared as a runbook. The admin Environments page lists it under Runbooks and runs it from the machine the API runs on — local development only — as a detached process, so a run that takes hours outlives the API restarting. The console shows each step, how long it took and what it said, the log tail, and offers Cancel and Resume from the step that failed.'
    },
    {
      type: 'ul',
      items: [
        'A real run needs a finished dry run of the same target from the last 24 hours, and the target typed back.',
        'One runbook runs at a time on the machine. A target listed in `refuse_targets` is refused.',
        'The script is started as `npx tsx <script> <args> --events` from the api directory, with `target_env` set to the target. It prints `@@steps ["a","b"]`, then `@@event {"step","status":"start|ok|fail|skip|refused","secs","lines"}` per step, and ends with `### DONE — <summary>` or `### FAILED at <step>: <reason>`.',
        'Resume passes `resume_flag` and the failed step name; the script skips the steps before it.'
      ]
    },
    {
      type: 'pre',
      code: `export default {
  id: 'my-extension',
  runbooks: [
    {
      key: 'convert',
      label: 'Data conversion',
      script: 'extensions/my-extension/scripts/convert.ts',
      dry_args: ['--dry-run'],
      go_args: ['--execute'],
      resume_flag: '--from',
      target_env: 'DB_DATABASE',
      refuse_targets: ['shared_dev']
    }
  ],
  async register(ctx) { … }
}`
    },
    { type: 'h3', id: 'ext-overview-host-runbooks', text: 'Host runbooks' },
    {
      type: 'p',
      text: "A runbook declared with `runs_on: 'host'` runs on another machine — the one that can reach what it needs (the database server, a file share). Every instance lists it, local or deployed. Starting it QUEUES the run; the host agent on that machine claims it, runs it, and streams its output back every second while the console shows the phases, the live log and an estimate."
    },
    {
      type: 'ul',
      items: [
        "Install the agent on the host with cron: `* * * * * bash -lc 'cd <checkout>/api && npx tsx src/scripts/runbook-agent.ts --once'` (or `pnpm --filter @nivaro/api run runbook:agent -- --once`). Each tick checks in, then claims the oldest queued run for a runbook the extensions on that checkout declare. RUNBOOK_AGENT_HOST overrides the host name. The console says when no agent is checking in.",
        '`command` (an argv starting with bash, sh, node, npx or tsx and naming a file inside the extension) runs instead of `npx tsx <script>`; `--events` is not appended. `phases` ([{key, label}]) draws the track before any event arrives and offers "start from phase", passed through `resume_flag`.',
        'The same rules as local runbooks: a real run needs a finished dry run of the target from the last 24 hours and the target typed back; one queued or running run per runbook; Cancel takes a queued run out of the queue and stops a running one (SIGTERM to its process group, SIGKILL 30 seconds later).',
        "Exit 75, or a `### REFUSED: <reason>` line, records the run as refused (a lock, another job, an unreachable database) rather than done. A run whose agent stops reporting for 3 minutes reads as lost; the next tick re-attaches while the process still runs, and records its exit status (kept in a file beside the agent's lock) when it has finished.",
        "A wrapped runbook's own step events can be printed as `@@sub {…}` lines: they show as the progress of the phase that is running, never as phases of their own.",
        "Estimates: every successful phase and sub-step is timed into nivaro_runbook_step_timings. A phase's typical time is the median of its last 7 passes in the same mode; the console shows how long a full run (or a run from any phase) usually takes, and during a run the elapsed time, the current phase and sub-step, the share done, the ETA, and a stall warning when the run has been quiet longer than that phase ever was (10 minutes without history).",
        '`history_dirs` ([{path, mode}], relative to the repository root) feed the estimates from runs started outside the console, such as a nightly cron: one directory per run with a `summary.txt` of `=== <n>-<phase> END … exit=0 elapsed=<m>m<s>s ===` lines and per phase a `<n>-<phase>.log` whose `─── <step> done in <m>m<ss>s ───` lines are its sub-steps. A run directory holding `.nivaro-runbook-run` is skipped (the console already timed it).'
      ]
    },
    {
      type: 'pre',
      code: `runbooks: [
  {
    key: 'rebuild',
    label: 'Rebuild the rehearsal database',
    runs_on: 'host',
    command: ['bash', 'extensions/my-extension/scripts/rebuild.sh', 'nightly'],
    dry_args: ['--dry'],
    go_args: [],
    resume_flag: '--from',
    target_env: 'TARGET',
    refuse_targets: ['production'],
    phases: [
      { key: 'clone', label: 'Clone production' },
      { key: 'convert', label: 'Conversions' }
    ],
    history_dirs: [{ path: 'logs/nightly', mode: 'go' }]
  }
]`
    }
  ]
}

export const extContext: DocSection = {
  id: 'ext-context',
  label: 'Extension Context',
  content: [
    { type: 'h1', id: 'ext-context', text: 'Extension Context' },
    {
      type: 'p',
      text: 'The `ctx` object passed to `register()` provides access to the entire Nivaro platform. Every extension receives the same context object.'
    },
    {
      type: 'h3',
      id: 'ext-context-core',
      text: 'Core Services'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Purpose'],
      rows: [
        ['app', 'FastifyInstance', 'Register routes, decorators, hooks. Scoped to /api prefix.'],
        ['database', 'Knex', 'MSSQL connection via Knex query builder.'],
        ['logger', 'FastifyBaseLogger', 'Structured pino logger prefixed with extension id.']
      ]
    },
    {
      type: 'h3',
      id: 'ext-context-hooks-cron',
      text: 'Hooks & Cron'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Purpose'],
      rows: [
        [
          'hooks',
          '{ before, after }',
          'Intercept CRUD operations. Tagged for enable/disable per extension.'
        ],
        [
          'cron',
          '{ schedule, unschedule }',
          'Recurring jobs. Paused/resumed when extension toggled.'
        ],
        [
          'cache',
          '{ registerWarm(name, fn, { budgetMs? }), dropQuery?(slug, { param, values }?), onRecordChange?(fn) }',
          'An expensive READ of your own (fill your Redis cache, run the query that warms the database), run by the cache warm after a boot and at 06:30 on weekdays, after the core queries, inside the same time budget. `fn({ signal, budgetMs })` gets its own timeout (default 60 s, never more than the run has left); on timeout the signal aborts and the warm moves on. Errors are logged, never thrown. Must not write. Not run in cloud mode. Id = `<extension>:<name>`. `dropQuery(slug)` drops every cached run of a custom query after a write; with `{ param, values }` it drops only the runs one of those values can be in — the runs whose `param` is a list naming it, plus every run `param` did not narrow — so a write to one record leaves every other record’s cached run in place. It resolves how many entries went and never throws. `onRecordChange(fn)` hears every change the API tells open pages about, once, in the process that made it: `{ collection, item, action?, changed_fields?, source?, bulk? }` (ids and field names only). It includes what an items-service hook never sees — a pipeline move (`changed_fields: ["$state"]`), an addendum change (`$addendums`), an announced raw write (`source: "raw"`, `item: "*"` when it names no record). A notice carries no row, so a deleted record cannot be read back from it; a listener that throws never reaches the writer. Both are optional members: older APIs do not offer them.'
        ],
        [
          'auth',
          '{ onSignIn(fn) } (optional)',
          "Hears every single sign-on sign-in (primary or additional OpenID provider, a Hub sign-in, SAML) once the session is made — for a sign-in that waited for its TOTP code, once the code is accepted — with `{ userId, email, provider }`. `email` is what the identity provider's token said (the `email` claim, else `upn`), which can differ from the account's stored email; `provider` is `primary` | `additional` | `hub` | `saml`. Password and emailed-code sign-ins are not announced. It runs off the request on the background pool, one listener at a time, each cut off after 30 s: a throw or a hang is logged and never delays or fails the sign-in, and a disabled extension hears nothing. Optional member: older APIs do not offer it. (`auth` also carries the route gates `authenticate`, `requireAuth`, `requireAdmin` and `isActiveAdmin`.)"
        ],
        [
          'comments',
          '{ onCreated(fn) } (optional)',
          "Record comments (a record's Notes thread) are not an items collection, so `hooks.after(...)` never fires for them. `comments.onCreated(fn)` hears every new record comment — written on the record, or a person's own chat message they copied to Notes (a copy of someone else's message is never announced) — with `{ id, collection, item, field, text, author, writtenBy, source }` (`field` set for a comment on one field, shown only to readers of that field; `source` `comment` | `chat-copy`). `text` of a chat copy is HTML the server built with the message escaped; any other `text` is what a person typed: escape it before putting it into HTML. It runs after the comment is stored, off the request on the background pool: it never delays or fails the comment, a throw is logged and swallowed, and a disabled extension hears nothing. Not called for edits or deletes. Optional member: older APIs do not offer it."
        ],
        [
          'reads',
          '{ route(handler, { label? }) } (optional)',
          'The heavy-read gate for your own expensive GET routes. `reads.route(handler)` returns a handler whose whole body holds one of the few heavy-read slots per process (the ones custom queries, widget renders and queue items use), so a burst of them never takes every database connection from the cheap reads around them. Reads inside the body that are gated themselves run in the same slot. A client that leaves while queued gets 499 and the handler never runs; a wait shows as `Server-Timing: gate;dur=`. Older APIs do not offer it — call `ctx.reads?.route(h) ?? h`.'
        ],
        [
          'pipelines',
          '{ ownedItemIds(userId, collection) } (optional)',
          'Record ids of a collection whose CURRENT pipeline step the person owns: the same answer as My Work and a queue\'s My Items (owner groups, manual owners, teams, delegation). Resolving it scans every open record, so a cold call takes seconds; the answer is kept a minute per person and cleared whenever owners change. Use it for a "mine" filter, never per row. Older APIs do not offer it — `ctx.pipelines?.ownedItemIds`.'
        ],
        [
          'access',
          '{ readFilter(user, collection) } (optional)',
          "The role's read access for your own raw-SQL read model. Pass the request's `req.user`: `allowed` is false when the role cannot read the collection at all, and `apply(query, alias)` adds the role's row filter for rows of that collection under `alias`, exactly as the items API narrows them. User Scopes are not included — apply your own. Admins: allowed, nothing applied. A raw SQL list that skips this shows rows the person could never open. Older APIs do not offer it — fall back to a narrower audience, never a wider one."
        ],
        [
          'sql',
          '{ runLong, announceWrites, triggerSafeReturning? }',
          '`runLong(sql, { timeoutMs })` runs one long statement on its own timeout; `announceWrites(collection, ids, { action?, changed_fields?, noticeOnly? })` tells open pages a raw write changed records; `noticeOnly: true` when the write was your own work (it then starts no outside-write webhooks, flows, alerts or approval notices). `triggerSafeReturning: true` says every core write that reads ids back (`.returning()`) works on a table that carries a trigger — SQL Server refuses a plain OUTPUT there (error 334). Never put a trigger on a table the core writes while it is missing (older APIs).'
        ],
        [
          'queues',
          '{ syncRecord(collection, ids) } (optional)',
          'Re-sync the materialized queue rows of these records after a write the core did not make — a raw pipeline move, a set-based UPDATE of a column a queue shows. Runs in your tenant, at most 500 records per call (4 at once); a failure is logged, never thrown. Older APIs do not offer it — `ctx.queues?.syncRecord`.'
        ],
        [
          'realtime',
          '{ announceAspect(collection, ids, aspects) } (optional)',
          'Tell open records and list rows that one aspect of these records changed without a field write: `$state` after a pipeline move made outside the core transition path, `$tasks` / `$comments` after a raw task or comment write, `$related`, `$approvals`, `$sla` and the rest of the record aspects. Ids and aspect names only — pages re-read as the viewer. Unknown aspect names are dropped and returned in `rejected`; more than 100 ids become one collection-wide notice. `sql.announceWrites` also accepts these names in `changed_fields` on APIs that offer `realtime`. Older APIs do not offer it — `ctx.realtime?.announceAspect`.'
        ],
        [
          'rollups',
          '{ recalc(collection, ids) } (optional)',
          'A raw write (`database(...).update`, a procedure) runs no hooks, so stored rollups on the parent records stay stale until the next app write there — the nightly rollup drift check then reports them. After writing child rows raw, call `recalc(parentCollection, parentIds)`: every stored rollup ON that collection is recomputed for those records, exactly as the hook would, chained rollups included. Answers how many records it recomputed. Older APIs do not offer it — `ctx.rollups?.recalc`.'
        ],
        [
          'apps',
          '{ key(), many(), origin(), registerKeyed(container) } (optional)',
          "Which app a request or job serves. A Nivaro Hub shared deployment runs `register()` once and then serves many apps from one process, so a module-level cache, memo or guard must put `key()` into its key (empty self-hosted, so nothing changes there). `many()` is true on a shared deployment or Nivaro Cloud. `origin()` is the app's own origin (null self-hosted). `registerKeyed(map or set)` lets the core drop an app's entries when it leaves the process. A core that provides it says so before importing extensions (`coreProvidesApps()` from the extension kit): declare `shared: true` only then (a getter), so an older core refuses the extension on a shared deployment. Older APIs do not offer it — `ctx.apps?.key()`."
        ]
      ]
    },
    {
      type: 'h3',
      id: 'ext-context-external-data',
      text: 'External Data & APIs'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Purpose'],
      rows: [
        [
          'callExternalApi',
          'Function',
          'Call configured external API by name/ID. Auth resolved automatically.'
        ],
        ['flows', 'Object', 'Register flow ops/triggers. Emit trigger events to execute flows.'],
        [
          'notifyUser',
          'Function',
          "notifyUser(userId, {subject, message, category?, collection?, item?}) — deliver through the full channel stack (inbox, socket, push, optional email) honouring the recipient's notification rules. Never insert nivaro_notifications rows directly."
        ],
        [
          'mail',
          '{ registerType, renderViaFlow, renderTemplate, send? }',
          "mail.send({to, cc?, replyTo?, subject, html, attachments?, collection?, item?, template?, logRedact?}) → {ok, status, logId, error?} — one email to typed addresses (a vendor, a shared mailbox) through core mail: the platform sender, branded chrome (a full `<html>` document is sent as is), bounced / inactive addresses skipped and mail test mode applied to To AND CC, one mail-log row naming every recipient and linked to `collection`/`item`. Every To / CC / Reply-To entry must be ONE plain ASCII address (`name@domain.tld`) — a display name, spaces, commas, two addresses in one entry or non-ASCII characters (an internationalised address: use its punycode form) answer `status: 'invalid'` and nothing is sent. `replyTo` (one address or a list) puts replies in those inboxes (e.g. a shared mailbox and the person who pressed Send) while the mail goes out from the platform. A copy is never sent alone: with no To left (inactive, bounced, held back by test mode) the whole mail is dropped (`ok: false`, `status: 'dropped'`) and every CC gets a mail-log row saying why. Mail test mode with a catch inbox (MAIL_CATCH_HOST) answers `ok: true`, `status: 'caught'`. Never deferred to a daily summary and never retried automatically; the mail log refuses a Resend of such a send that had attachments, CC or Reply-To (409 RESEND_LOSES_PARTS — the log keeps none of them). It never throws: a refused or unsent mail answers `ok: false` with `error` and the failed row's `logId`. `logRedact` lists one-time secrets the mail carries (an invitation code, a link holding one): the recipient gets them whole, every copy the mail log keeps has them masked, and that row is never resent or retried. Render the body with `mail.renderTemplate` (templates in the extension's `templates/mail`). To reach a person, use `notifyUser` instead — it honours their notification rules. Older APIs do not offer it — `ctx.mail.send?.(…)`; the extension kit's test context records calls in `calls.mailSent`."
        ],
        [
          'approvalBrief',
          'Object',
          "approvalBrief.registerLine(collection, async ({collection, item}) => ({label, text, tone?}) | null) — one short line on the transition confirm's approval brief for records of that collection: a fact the approver should see before the click that the record's own history cannot supply. A provider that throws, returns null or takes longer than 4 seconds is dropped for that brief."
        ]
      ]
    },
    {
      type: 'h3',
      id: 'ext-context-ui',
      text: 'Admin UI'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Purpose'],
      rows: [
        ['bulkActions', 'Object', 'Register selection bar buttons for collections.'],
        ['itemActions', 'Object', 'Register toolbar buttons on item edit pages.'],
        [
          'transitions',
          'Object',
          "ctx.transitions.registerCheck(fn) — veto manual workflow/pipeline moves. fn({collection, item, transitionId, fromState, toState, user, isAdmin}) returns {status, error, code, fix?} to refuse or null to allow; state values are keys. Runs at every manual path (record panel, branch, bulk, GraphQL) after the admin-only gate, never for automatic transitions. A throwing check refuses with 503 TRANSITION_CHECK_FAILED. Also run when the search command offer list is built, so keep checks cheap. toState is the transition's nominal target; branch skips are not resolved. Core keeps ONE check per extension (a second registerCheck replaces the first) — an extension with several checks folds them into one function. Also run when a record's moves are listed: a move a check would refuse carries the refusal as `advisory` on GET /pipelines/instance/:collection/:item, and the record page shows it beside the move before it is pressed. A refusal may name `fix: {action, label?}` — a registry bulk action for the collection that clears it; the record page offers it (before the press, and after a refused one, then retries the move) only to a person the registry lets run it. Without `fix`, a known code maps to its action (PRIORITY_REQUIRED → priority, ON_HOLD → remove-hold). ctx.transitions.onAfterMove?(fn) — run after every step change, automatic ones and starts included (see Hooks → After a pipeline move)."
        ],
        ['dashboardWidgets', 'Object', 'Register custom dashboard widget types.'],
        [
          'collectionViews',
          'Object',
          'Register custom collection view modes (Kanban, calendar, etc).'
        ],
        ['notificationChannels', 'Object', 'Register delivery channels (Slack, SMS, custom).']
      ]
    },
    {
      type: 'h3',
      id: 'ext-context-schema',
      text: 'Schema & Data'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Purpose'],
      rows: [
        ['fieldTypes', 'Object', 'Register custom field types with serialize/deserialize.'],
        ['validators', 'Object', 'Register field validation operators.'],
        ['importParsers', 'Object', 'Register file format parsers for import wizard.'],
        ['storage', 'Object', 'Register file storage adapters (S3, Azure, etc).']
      ]
    }
  ]
}

export const extHooks: DocSection = {
  id: 'ext-hooks',
  label: 'Hooks',
  content: [
    { type: 'h1', id: 'ext-hooks', text: 'Hooks' },
    {
      type: 'p',
      text: 'Hooks let extensions intercept and react to CRUD operations on any collection. They use the `ctx.hooks.before()` and `ctx.hooks.after()` helpers.'
    },
    {
      type: 'pre',
      code: `ctx.hooks.before('articles', 'create', async (payload) => {
  // Validate or transform payload before the row is written.
  // Throw a Fastify error to reject the operation.
  if (!payload.data?.owner) {
    throw { statusCode: 400, message: 'owner is required' };
  }
});

ctx.hooks.after('articles', 'create', async (payload) => {
  // payload.data is the newly created row.
  ctx.logger.info({ id: payload.data?.id }, 'New project created');
});

// Use '*' to match all collections or all actions:
ctx.hooks.after('*', 'delete', async (payload) => {
  ctx.logger.info({ collection: payload.collection, id: payload.itemId }, 'Record deleted');
});`
    },
    { type: 'h3', text: 'Hook payload shape' },
    {
      type: 'table',
      head: ['Field', 'Description'],
      rows: [
        ['collection', 'Table name, e.g. articles'],
        ['action', 'read | create | update | delete'],
        ['data', 'For write operations: the new row data. For reads: query result.'],
        ['itemId', 'Primary key of the affected record (update/delete).'],
        ['userId', 'ID of the Nivaro user who initiated the action.']
      ]
    },
    { type: 'h3', id: 'ext-hooks-after-move', text: 'After a pipeline move' },
    {
      type: 'p',
      text: "A pipeline move writes the record's step with a raw update, so no item hook fires for it, and `ctx.transitions.registerCheck` only sees manual moves. To react to every step change, register `ctx.transitions.onAfterMove(fn)` (one handler per extension; registering again replaces it). It runs after every engine move (a person's move and each automatic hop), the admin Move to state, an instance migration, a branch join and every start of a record's pipeline (`fromState` null: autostart, a chosen start step, the REST / GraphQL start, start-missing, an addendum's start), once the move and its state-field mirror landed. A branch child instance's moves do not fire; the join does. The move never waits for it: it runs when the caller's unit of work commits, on the background pool, in the caller's tenant, a couple of moves at a time per tenant (a bulk migration queues), and a throw only logs a warning. Handlers may run while the move's post-phase actions and later automatic hops are still landing, and again for the same record before an earlier run finished: re-read the current state and keep the handler idempotent. `fromState` / `toState` are state keys; `automatic` is true for automatic transitions, the binding's autostart, branch joins and starts no person drove. Optional member: check it exists before calling on an older core."
    },
    {
      type: 'pre',
      code: `ctx.transitions.onAfterMove?.(async (e) => {
  // e = { collection, item, fromState, toState, transitionId, automatic, user }
  if (e.collection !== 'workflows') return
  await recalcFigures(e.item)
});`
    },
    { type: 'h2', id: 'ext-hooks-read', text: 'Read hooks' },
    {
      type: 'p',
      text: 'A `read` hook runs on every read OF its collection through the items service, whatever the route: REST lists and records, batch-read, GraphQL top-level reads, widgets, exports and MCP tools. Use it to mask fields a caller may not see right now (sealed prices, say) or to keep a query off them.'
    },
    {
      type: 'warn',
      text: 'Rows of your collection read as part of ANOTHER collection’s read do not run your hook: a REST relation expansion (`fields=orders.*` on a customer), GraphQL nested fields, and queues (which read their source columns directly). The outer collection’s hook sees those nested rows. Mask nested rows from that hook too, or keep the fields off those paths.'
    },
    {
      type: 'ul',
      items: [
        '`before` read gets `ctx.query`, a deep copy of the parsed list query (fields, filter, sort, search, search_fields, aggregate). The hook may refuse by throwing an error with a `statusCode`, or NARROW `search_fields` to fewer columns. Core reads back only `search_fields` and never lets a hook widen it; any other change to the copy is ignored.',
        '`after` read gets `ctx.result.data` (the rows) and may reshape a row in place, for example answer `null` for a field. It never adds or removes rows. `ctx.one` is true on a one-record read, where `result.data` holds the one row.',
        'A hook that masks a field lists the keys on the row as `$masked: string[]`. Copy and undo paths (clone, integrity undo, record-merge undo, the widget toggle) then leave those keys out, so a masked `null` is never written back. Core strips `$masked` from every answer.',
        'Reads the core makes for itself fire no read hook: a write’s read-back, `previousData`, revisions and the activity row keep stored values. The create / update ANSWER the caller gets is masked like any read. An existence check whose answer holds `id` alone fires no hook either.',
        'An after-read hook that throws is logged and the rows are answered as they were, so a masking hook must never throw: mask everything it cannot work out instead (fail closed).',
        'A partner caller’s rows are cut to its field view after the hooks: a key a hook adds (a `sealed` flag, say) never reaches a partner.'
      ]
    }
  ]
}

export const extCron: DocSection = {
  id: 'ext-cron',
  label: 'Cron Jobs',
  content: [
    { type: 'h1', id: 'ext-cron', text: 'Cron Jobs' },
    {
      type: 'p',
      text: 'Use `ctx.cron.schedule()` to register a recurring job. Job IDs are automatically namespaced to the extension, so there is no risk of collision with other extensions or flow cron jobs.'
    },
    {
      type: 'pre',
      code: `ctx.cron.schedule('daily-report', '0 8 * * *', async () => {
  const rows = await ctx.database('articles')
    .where({ status: 'active' })
    .count('id as n')
    .first();
  ctx.logger.info({ count: rows?.n }, 'Daily project count');
});

// To cancel a job (e.g. on cleanup):
ctx.cron.unschedule('daily-report');`
    },
    {
      type: 'p',
      text: 'When an extension is disabled via the Extensions page, all of its cron jobs are automatically paused. They resume when the extension is re-enabled.'
    },
    {
      type: 'note',
      text: 'Cron jobs run in-process and are recorded on the Jobs page. With several API processes, only the one holding the scheduler lease fires them. Mark long full-table work as heavy so it waits its turn instead of piling onto the connection pool.'
    }
  ]
}

export const extRoutes: DocSection = {
  id: 'ext-routes',
  label: 'Custom Routes',
  content: [
    { type: 'h1', id: 'ext-routes', text: 'Custom Routes' },
    {
      type: 'p',
      text: 'Register custom Fastify routes by calling `ctx.app.register()`. All extension routes are part of the same Fastify server and share the same session, Redis, and database decorators.'
    },
    {
      type: 'pre',
      code: `ctx.app.register(async (fastify) => {
  // Prehandler runs authentication on every route in this scope
  fastify.addHook('preHandler', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Unauthorized' });
  });

  fastify.get('/api/custom/summary', async (req, reply) => {
    const rows = await ctx.database('articles')
      .select('status')
      .count('id as n')
      .groupBy('status');
    return reply.send({ data: rows });
  });

  fastify.post('/api/custom/action', async (req, reply) => {
    const body = req.body as { projectId: string };
    // ... do work ...
    return reply.send({ ok: true });
  });
});`
    }
  ]
}

export const extExample: DocSection = {
  id: 'ext-example',
  label: 'Full Example',
  content: [
    { type: 'h1', id: 'ext-example', text: 'Full Example Extension' },
    {
      type: 'note',
      text: 'Working examples for all extension types (socket.io, UI plugins, flows, bulk and item actions) live in `examples/my-project/extensions/`. Copy any folder into `api/extensions/` to activate it.'
    },
    {
      type: 'pre',
      code: `// api/extensions/project-sync/index.ts
import type { Extension } from '../../src/extensions/loader.js';

const plugin: Extension = {
  id: 'project-sync',

  async register(ctx) {

    // ── Hook: enforce required field on new projects ──────────────────
    ctx.hooks.before('articles', 'create', async (payload) => {
      if (!payload.data?.owner_id) {
        throw { statusCode: 400, message: 'owner_id is required for new projects' };
      }
    });

    // ── Hook: log all deletions ───────────────────────────────────────
    ctx.hooks.after('articles', 'delete', async (payload) => {
      ctx.logger.info({ id: payload.itemId }, 'Project deleted');
    });

    // ── Cron: nightly summary ─────────────────────────────────────────
    ctx.cron.schedule('nightly-summary', '0 0 * * *', async () => {
      const [{ n }] = await ctx.database('articles')
        .count('id as n')
        .where({ status: 'active' });
      ctx.logger.info({ active: n }, 'Nightly project count');
    });

    // ── Custom route ─────────────────────────────────────────────────
    ctx.app.register(async (fastify) => {
      fastify.get('/api/ext/project-sync/status', async (_req, reply) => {
        return reply.send({ ok: true, extensionId: 'project-sync' });
      });
    });

    ctx.logger.info('project-sync extension registered');
  },
};

export default plugin;`
    }
  ]
}

export const extExternalApis: DocSection = {
  id: 'ext-external-apis',
  label: 'External API Calls',
  content: [
    { type: 'h1', id: 'ext-external-apis', text: 'External API Calls' },
    {
      type: 'p',
      text: 'Extensions can call any configured external API via `ctx.callExternalApi()`. Authentication is resolved automatically from the stored config — the extension never sees raw credentials.'
    },
    {
      type: 'pre',
      code: `ctx.hooks.after('purchase_orders', 'create', async ({ data }) => {
  const res = await ctx.callExternalApi('Oracle EBS', {
    method: 'POST',
    path: '/invoices',
    body: { po_number: data.po_number, amount: data.total },
  });

  if (res.status >= 400) {
    ctx.logger.error({ status: res.status, body: res.body }, 'EBS invoice failed');
  } else {
    ctx.logger.info({ invoiceId: res.body?.id }, 'EBS invoice created');
  }
});`
    },
    { type: 'h3', text: 'Using a predefined endpoint template' },
    {
      type: 'pre',
      code: `// Use a named endpoint template — method, path, body, query, headers are pre-filled.
// Caller options override the template defaults.
ctx.hooks.after('purchase_orders', 'create', async ({ data }) => {
  const res = await ctx.callExternalApi('Oracle EBS', {
    endpoint: 'Create Invoice',   // name (or numeric id) of the predefined template
    body: { po_number: data.po_number, amount: data.total },  // overrides template default_body
  });
  ctx.logger.info({ invoiceId: res.body?.id }, 'EBS invoice created');
});`
    },
    { type: 'h3', text: 'Signature' },
    {
      type: 'pre',
      code: `ctx.callExternalApi(
  nameOrId: string | number,  // API name or numeric id from nivaro_external_apis
  options?: {
    endpoint?: string | number; // predefined endpoint name or id — sets method/path/body/query/headers defaults
    method?: string;            // default 'GET' (overrides endpoint default)
    path?: string;              // appended to base_url (overrides endpoint default)
    body?: unknown;             // auto-serialized to JSON (overrides endpoint default)
    headers?: Record<string, string>;  // merged over stored static headers + endpoint defaults
    query?: Record<string, string>;    // merged over endpoint default_query
    timeoutMs?: number;         // default 10000 (10s)
  }
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: unknown;              // parsed JSON or raw text string
}>`
    },
    {
      type: 'table',
      head: ['Auth type', 'What happens automatically'],
      rows: [
        ['bearer', 'Authorization: Bearer <token> injected.'],
        ['api_key', 'Key injected as header or query param per config.'],
        ['basic', 'Authorization: Basic base64(user:pass) injected.'],
        ['oauth2_cc', 'Client credentials token fetched from token_url, then Bearer injected.']
      ]
    },
    {
      type: 'warn',
      text: '`callExternalApi` throws if the API name/ID is not found or the API is disabled. Wrap in try/catch for graceful error handling.'
    }
  ]
}

export const extFlows: DocSection = {
  id: 'ext-flows',
  label: 'Custom Flow Ops & Triggers',
  content: [
    { type: 'h1', id: 'ext-flows', text: 'Custom Flow Operations & Triggers' },
    {
      type: 'p',
      text: 'Extensions can register custom operation types and trigger types. Once registered, they appear in the flow editor alongside built-in ops and triggers — no custom UI code required. Config fields are described with a schema and the editor renders them automatically.'
    },
    { type: 'h3', text: 'Registering a custom operation' },
    {
      type: 'pre',
      code: `ctx.flows.registerOperation({
  type: 'my-ext:send-sms',        // namespace with extension id
  label: 'Send SMS',
  description: 'Send a text via Twilio',
  color: '#7c3aed',               // optional badge color
  fields: [
    { key: 'to',      label: 'Recipient',  type: 'string',   required: true },
    { key: 'message', label: 'Message',    type: 'textarea', required: true },
    {
      key: 'provider',
      label: 'Provider',
      type: 'select',
      options: [
        { value: 'twilio',  label: 'Twilio' },
        { value: 'sinch',   label: 'Sinch' },
      ],
      defaultValue: 'twilio',
    },
  ],

  async handler(opts, data, ctx) {
    const to      = String(opts.to ?? '');
    const message = String(opts.message ?? '');
    // ... send SMS using opts.provider ...
    ctx.log.info({ flowId: ctx.flowId, to }, 'SMS sent');
    return { status: 'resolve', output: { ...data, $sms_sent: true } };
  },
});`
    },
    { type: 'h3', text: 'OpFieldSchema' },
    {
      type: 'table',
      head: ['Field', 'Type', 'Description'],
      rows: [
        ['key', 'string', "Key written into / read from the operation's options object"],
        ['label', 'string', 'Display label in the flow editor config panel'],
        [
          'type',
          "'string'|'number'|'boolean'|'select'|'textarea'|'json'",
          'Input type rendered in the editor'
        ],
        ['options', 'Array<{ value, label }>', 'Required when type is select'],
        ['placeholder', 'string?', 'Input placeholder text'],
        [
          'required',
          'boolean?',
          'Shows a red asterisk in the editor (validation is up to the handler)'
        ],
        ['description', 'string?', 'Help text shown below the input'],
        ['defaultValue', 'unknown?', 'Initial value populated in the editor']
      ]
    },
    { type: 'h3', text: 'Handler signature' },
    {
      type: 'pre',
      code: `type OpHandler = (
  opts: Record<string, unknown>,   // parsed options from the editor config
  data: Record<string, unknown>,   // current flow data (read + write)
  ctx: {
    flowId:   string;
    flowName: string;
    trigger:  string;
    payload:  Record<string, unknown>;  // original trigger payload
    log:      FastifyBaseLogger;
    userId?:  string;
  },
) => Promise<{ status: 'resolve' | 'reject'; output: Record<string, unknown> }>;`
    },
    {
      type: 'note',
      text: "Return `{ status: 'reject', output: { ...data, $error: '...' } }` to branch to the reject path. Never put raw `String(err)` into `$error` — log server-side and return a generic message."
    },
    { type: 'h3', text: 'Registering a custom trigger' },
    {
      type: 'pre',
      code: `// 1. Register the trigger type (call during extension register())
ctx.flows.registerTrigger({
  type: 'my-ext:crm-contact-updated',
  label: 'CRM Contact Updated',
  description: 'Fires when a contact is updated in the external CRM',
  fields: [
    {
      key: 'entity_type',
      label: 'Entity Type',
      type: 'select',
      options: [
        { value: 'contact', label: 'Contact' },
        { value: 'company', label: 'Company' },
      ],
    },
  ],
});

// 2. Emit the trigger from a webhook route, hook, or cron job
ctx.app.register(async (fastify) => {
  fastify.post('/api/crm-webhook', async (req, reply) => {
    const body = req.body as { entity_type: string; record: unknown };
    ctx.flows.emit('my-ext:crm-contact-updated', {
      entity_type: body.entity_type,
      record:      body.record,
    });
    return reply.send({ ok: true });
  });
});`
    },
    {
      type: 'p',
      text: "`ctx.flows.emit()` is fire-and-forget. It looks up all active flows with `trigger = 'my-ext:crm-contact-updated'` in the database and executes them asynchronously. Safe to call from hooks, cron callbacks, or route handlers."
    },
    { type: 'h3', text: 'Discovery endpoints' },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/flows/registered-operations',
          'List all extension-registered op types (without handler fn). Auth required.'
        ],
        [
          'GET',
          '/api/flows/registered-triggers',
          'List all extension-registered trigger types. Auth required.'
        ]
      ]
    },
    { type: 'h3', text: 'Example: example-flows extension' },
    {
      type: 'p',
      text: 'A full working example is at `examples/my-project/extensions/example-flows/index.ts`. It registers two triggers (`record-flagged`, `daily-digest`) and two operations (`format-text`, `db-lookup`) with complete field schemas and handlers.'
    }
  ]
}

export const systemTables: DocSection = {
  id: 'system-tables',
  label: 'System Tables',
  content: [
    { type: 'h1', id: 'system-tables', text: 'System Tables' },
    {
      type: 'p',
      text: 'All Nivaro tables use a `nivaro_` prefix to coexist with existing application tables in the same MSSQL database. Migration history is tracked in `nivaro_knex_migrations`.'
    },
    {
      type: 'table',
      head: ['Table', 'Purpose'],
      rows: [
        ['nivaro_roles', 'Role definitions. admin_access and app_access flags.'],
        ['nivaro_users', 'Nivaro users linked to Microsoft OIDC via external_id.'],
        ['nivaro_policies', 'Per-role permissions: collection + action + optional field list.'],
        ['nivaro_sessions', 'Session store (Redis-backed; DB row is a fallback reference).'],
        ['nivaro_collections', 'Metadata registry — display names, icons, archive config, etc.'],
        ['nivaro_fields', 'Field metadata — type, interface, options, hidden, required, sort.'],
        ['nivaro_relations', 'Relation definitions (M2O, O2M, M2M, M2A).'],
        ['nivaro_settings', 'App-wide singleton settings (always id = 1).'],
        ['nivaro_file_folders', 'Folder hierarchy for the file manager.'],
        ['nivaro_files', 'File metadata — storage path, MIME type, dimensions.'],
        ['nivaro_activity', 'Audit log — who did what, when, on which record.'],
        ['nivaro_revisions', 'Full snapshot + delta history for item changes.'],
        ['nivaro_notifications', 'In-app notifications per user.'],
        ['nivaro_flows', 'Flow definitions — trigger, status, trigger_options.'],
        [
          'nivaro_flow_operations',
          'Flow operation nodes — type, position, options, resolve/reject links.'
        ],
        ['nivaro_workflow_templates', 'Workflow state machine blueprints.'],
        [
          'nivaro_workflow_states',
          'States within a template. Includes skip_criteria JSON for auto-advance rules.'
        ],
        [
          'nivaro_workflow_transitions',
          'Edges: from_state → to_state with label, color, required_roles (JSON).'
        ],
        [
          'nivaro_workflow_bindings',
          'Maps a template to a collection; optional state_field syncs state key to a record column.'
        ],
        [
          'nivaro_workflow_instances',
          'Per-record runtime: current_state, started_at, completed_at.'
        ],
        [
          'nivaro_workflow_history',
          'Immutable log of every transition taken (instance, from, to, user, comment).'
        ],
        [
          'nivaro_pipeline_owner_groups',
          'Owner group per state — filters (JSON), sort, priority for tie-breaking.'
        ],
        ['nivaro_pipeline_owner_group_users', 'M2M link: owner group → nivaro_user.'],
        [
          'nivaro_pipeline_owner_dimensions',
          'Dimension config per binding — field (dotted path), label, is_row_axis, sort, required.'
        ],
        ['nivaro_pipeline_instance_owners', 'Per-record manual owner overrides.'],
        [
          'nivaro_external_apis',
          'Configured external API endpoints — base_url, auth_type, auth_config (JSON), headers (JSON), enabled, integration_type (plugin tag), integration_config (plugin JSON blob).'
        ],
        [
          'nivaro_external_api_endpoints',
          'Predefined endpoint templates per API — name, method, path, default_body/query/headers (JSON), sort. CASCADE-deleted with parent API.'
        ],
        [
          'nivaro_comments',
          'Per-record comments — collection, item, user FK, text (nvarchar(max)), timestamps.'
        ],
        [
          'nivaro_comment_mentions',
          'M2M link from a comment to mentioned users — comment FK, user FK.'
        ],
        ['nivaro_dashboards', 'Dashboard definitions — name, user FK, is_shared, timestamps.'],
        [
          'nivaro_dashboard_widgets',
          'Widget rows per dashboard — type, title, collection, field, filters (JSON), grid position (col/row/width/height).'
        ],
        [
          'nivaro_workspaces',
          'Workspace definitions — name, slug (unique), icon, color, timestamps. Default workspace seeded with fixed UUID.'
        ]
      ]
    }
  ]
}

export const permissionsModel: DocSection = {
  id: 'permissions-model',
  label: 'Permissions Model',
  content: [
    { type: 'h1', id: 'permissions-model', text: 'Permissions Model' },
    {
      type: 'p',
      text: "Permissions are enforced by `api/src/services/permissions.ts`. The `can(userId, collection, action)` function returns `true` if any policy on the user's role grants the requested action on the requested collection."
    },
    {
      type: 'p',
      text: 'Admin users (`role.admin_access = true`) bypass all checks. All other users must have an explicit policy.'
    },
    { type: 'h3', text: 'Field-level restrictions' },
    {
      type: 'p',
      text: 'If a policy specifies a `fields` array, only those fields are returned in read responses and only those fields are writable for write operations. The `getAllowedFields()` function returns the union of all field grants across matching policies.'
    },
    {
      type: 'pre',
      code: `// Check if a user can read a collection:
const allowed = await can(userId, 'articles', 'read');

// Get allowed fields:
const fields = await getAllowedFields(userId, 'articles', 'read');
// → ['id', 'name', 'status'] or null (null = all fields)`
    }
  ]
}

export const extPluginSystem: DocSection = {
  id: 'ext-plugin-system',
  label: 'UI Plugin System',
  content: [
    { type: 'h1', id: 'ext-plugin-system', text: 'UI Plugin System' },
    {
      type: 'p',
      text: 'Extensions can include an admin UI bundle (`ui.js`) that injects React components into named slots in the admin interface. This works at runtime — no rebuild of Nivaro required. Docker volume mounts are the primary deployment mechanism.'
    },
    {
      type: 'p',
      text: 'When an extension has a `manifest.json` declaring a `uiBundle`, Nivaro serves the bundle at `/api/extensions/<id>/ui.js`. The admin SPA fetches the manifest on boot and injects a `<script>` tag for each enabled plugin. Each script self-registers by calling `window.__NIVARO__.registerPlugin(plugin)`.'
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'ul',
      items: [
        'API starts → scans `extensions/` → reads `manifest.json` → registers route to serve `ui.js`',
        'Admin boots → fetches `GET /api/extensions/manifest` → injects `<script>` for each UI plugin',
        'Script executes → calls `window.__NIVARO__.registerPlugin(plugin)` → plugin components appear in slots',
        'Disabling an extension via the Extensions page removes it from the manifest response → its UI is not loaded on next boot'
      ]
    },
    { type: 'h3', text: 'window.__NIVARO__ runtime globals' },
    {
      type: 'p',
      text: 'Nivaro exposes a global object so plugin bundles can use React without bundling their own copy (which would cause hook errors):'
    },
    {
      type: 'table',
      head: ['Property', 'Type', 'Description'],
      rows: [
        ['React', 'typeof React', 'The React object — use for createElement, Fragment, etc.'],
        ['useState', 'Hook', 'React.useState'],
        ['useEffect', 'Hook', 'React.useEffect'],
        ['useCallback', 'Hook', 'React.useCallback'],
        ['useMemo', 'Hook', 'React.useMemo'],
        ['useRef', 'Hook', 'React.useRef'],
        ['registerPlugin', '(plugin) => void', 'Self-register the plugin and its slot components']
      ]
    },
    {
      type: 'note',
      text: 'Plugin bundles must NOT bundle React — they must reference it exclusively via `window.__NIVARO__.React` (or destructure from `window.__NIVARO__`). Bundling a second React instance causes "invalid hook call" runtime errors.'
    }
  ]
}

export const extPluginManifest: DocSection = {
  id: 'ext-plugin-manifest',
  label: 'Plugin Manifest',
  content: [
    { type: 'h1', id: 'ext-plugin-manifest', text: 'Plugin manifest.json' },
    {
      type: 'p',
      text: 'A `manifest.json` file in the extension directory tells Nivaro the extension has a UI bundle. It is optional — extensions without a manifest work exactly as before.'
    },
    {
      type: 'pre',
      code: `// api/extensions/my-plugin/manifest.json
{
  "name": "My Plugin",
  "version": "1.0.0",
  "uiBundle": "ui.js",
  "slots": ["external-api-detail", "nav-sidebar"]
}`
    },
    {
      type: 'table',
      head: ['Field', 'Required', 'Description'],
      rows: [
        ['name', 'No', 'Display name shown in the Extensions list'],
        ['version', 'No', 'Semantic version string'],
        [
          'uiBundle',
          'Yes (for UI)',
          'Filename of the compiled IIFE bundle. Must be a bare filename with no path separators.'
        ],
        ['slots', 'No', 'Informational list of slot names the plugin uses']
      ]
    },
    {
      type: 'warn',
      text: 'Extension IDs are validated against `/^[a-z0-9][a-z0-9-]*[a-z0-9]$/` and bundle filenames against `/^[a-zA-Z0-9._-]+$/` before routes are registered. IDs or filenames that fail validation are skipped with a warning log.'
    }
  ]
}

export const extPluginSlots: DocSection = {
  id: 'ext-plugin-slots',
  label: 'Plugin Slots',
  content: [
    { type: 'h1', id: 'ext-plugin-slots', text: 'Plugin Slots' },
    {
      type: 'p',
      text: 'Slots are named injection points in the admin UI. A plugin registers components for one or more slots. Multiple plugins can fill the same slot — all matching components are rendered in registration order.'
    },
    {
      type: 'table',
      head: ['Slot name', 'Where it renders', 'Context props'],
      rows: [
        [
          'external-api-detail',
          'Bottom of the External API edit page',
          '{ api } — the full External API object including integration_type and integration_config'
        ],
        [
          'item-detail-sidebar',
          'Sidebar panel on item edit pages',
          '{ collection, item } — collection name and the full item record'
        ],
        [
          'nav-sidebar',
          'Extensions section at the bottom of the sidebar nav',
          '{ section, label, icon, href } — declares the link, not a component'
        ],
        [
          'settings-tab',
          'New tab injected into the Settings page',
          'none — component receives no props'
        ],
        [
          'collection-toolbar',
          'Toolbar area on collection list pages',
          '{ collection, selectedIds } — collection name and currently selected row IDs'
        ],
        [
          'list-row-action',
          'Action items in collection list row menus',
          '{ collection, item } — collection name and the row record'
        ]
      ]
    },
    { type: 'h3', text: 'Slot filter' },
    {
      type: 'p',
      text: 'Most slots support an optional `filter` function. If provided, the component only renders when `filter(ctx)` returns `true`. Use this to scope a plugin to a specific External API integration type, collection, etc.'
    },
    {
      type: 'pre',
      code: `// Only render for External APIs tagged as "oracle-ebs"
slots: {
  'external-api-detail': {
    filter: ({ api }) => api.integration_type === 'oracle-ebs',
    component: OraclePanel,
  },
}

// Only render toolbar for the "invoices" collection
slots: {
  'collection-toolbar': {
    filter: ({ collection }) => collection === 'invoices',
    component: InvoiceToolbar,
  },
}`
    },
    { type: 'h3', text: 'nav-sidebar slot' },
    {
      type: 'p',
      text: 'The `nav-sidebar` slot is declarative — provide metadata, not a component. Nivaro renders the link using the standard `NavItem` component:'
    },
    {
      type: 'pre',
      code: `slots: {
  'nav-sidebar': {
    section: 'extensions',   // 'main' | 'automation' | 'system' | 'monitoring' | 'extensions'
    label: 'Oracle EBS',
    icon: SomeIcon,          // React component (lucide or custom SVG)
    href: '/extensions/ui/oracle-ebs',
  },
}`
    }
  ]
}

export const extPluginBuildGuide: DocSection = {
  id: 'ext-plugin-build',
  label: 'Building a UI Plugin',
  content: [
    { type: 'h1', id: 'ext-plugin-build', text: 'Building a UI Plugin — Full TypeScript Guide' },
    {
      type: 'p',
      text: 'Plugin UI bundles are compiled to IIFE-format JavaScript. You write TypeScript + JSX; Vite compiles it. React must not be bundled — it comes from `window.__NIVARO__` at runtime. This guide walks through every step from an empty folder to a running plugin.'
    },

    { type: 'h3', text: 'Step 1 — Project structure' },
    {
      type: 'pre',
      code: `my-plugin/              ← this folder is mounted into /app/extensions/my-plugin
  src/
    ui.tsx            ← React component source (TypeScript + JSX)
    api.ts            ← API-side source (routes, hooks, cron)
    types.ts          ← shared types between UI and API
  manifest.json       ← tells Nivaro about the UI bundle
  package.json
  tsconfig.json       ← for UI (targets bundler module resolution)
  tsconfig.api.json   ← for API (targets Node ESM)
  vite.config.ts      ← builds ui.tsx → ui.js (IIFE)`
    },

    { type: 'h3', text: 'Step 2 — package.json' },
    {
      type: 'pre',
      code: `{
  "name": "@my-org/nivaro-plugin-my-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vite build && tsc -p tsconfig.api.json",
    "build:ui": "vite build",
    "build:api": "tsc -p tsconfig.api.json",
    "dev": "vite build --watch"
  },
  "devDependencies": {
    "@nivaro/sdk": "latest",
    "@types/node": "^20.0.0",
    "typescript": "^5.0.0",
    "vite": "^6.0.0"
  }
}`
    },

    { type: 'h3', text: 'Step 3 — tsconfig.json (UI side)' },
    {
      type: 'pre',
      code: `{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "lib": ["ES2020", "DOM"],
    "types": ["node"]
  },
  "include": ["src/ui.tsx", "src/types.ts"]
}`
    },

    { type: 'h3', text: 'Step 4 — tsconfig.api.json (API side)' },
    {
      type: 'pre',
      code: `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": ".",
    "rootDir": "src",
    "strict": true,
    "lib": ["ES2022"]
  },
  "include": ["src/api.ts", "src/types.ts"]
}`
    },

    { type: 'h3', text: 'Step 5 — vite.config.ts' },
    {
      type: 'p',
      text: 'The key is externalizing `react` and `react/jsx-runtime`, then injecting a banner that maps those globals to `window.__NIVARO__`. This lets your source use normal JSX imports without bundling React.'
    },
    {
      type: 'pre',
      code: `// vite.config.ts
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    lib: {
      entry: 'src/ui.tsx',
      formats: ['iife'],
      name: 'NivaroPlugin_MyPlugin',   // IIFE wrapper name — arbitrary
      fileName: () => 'ui.js',
    },
    outDir: '.',        // output ui.js at the plugin root
    emptyOutDir: false, // don't wipe manifest.json / index.js
    rollupOptions: {
      // Tell Rollup not to bundle react — they'll be globals from the banner
      external: ['react', 'react/jsx-runtime'],
      output: {
        globals: {
          'react': 'React',
          'react/jsx-runtime': '__NVR_JSX__',
        },
        // Inject globals at the top of the IIFE before any plugin code runs
        banner: \`
var React = window.__NIVARO__.React;
var __NVR_JSX__ = {
  jsx: React.createElement,
  jsxs: React.createElement,
  Fragment: React.Fragment,
  createElement: React.createElement,
};
\`,
      },
    },
  },
});`
    },

    { type: 'h3', text: 'Step 6 — src/types.ts' },
    {
      type: 'pre',
      code: `// src/types.ts
// Shared between UI and API sides. Context and registration types come
// from @nivaro/extension-kit; only the plugin's own shapes live here.
export type { ExtensionContext } from '@nivaro/extension-kit';

export interface MyPluginConfig {
  clientId: string;
  expiresAt: string | null;
  lastRotated: string | null;
}`
    },

    { type: 'h3', text: 'Step 7 — src/ui.tsx (UI component)' },
    {
      type: 'pre',
      code: `// src/ui.tsx
import React, { useState, useEffect } from 'react';
import type { NivaroExtensionPlugin, ExternalApiSlotContext } from '@nivaro/sdk';
import type { MyPluginConfig } from './types';

// ─── Panel component ─────────────────────────────────────────────────────────

function MyPanel({ api }: { api: ExternalApiSlotContext }) {
  const config = api.integration_config as MyPluginConfig | null;
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const isExpiringSoon = config?.expiresAt
    ? new Date(config.expiresAt) < new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    : false;

  async function rotateSecret() {
    setLoading(true);
    setStatus(null);
    try {
      const res = await fetch(\`/api/extensions/my-plugin/rotate/\${api.id}\`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) throw new Error(await res.text());
      setStatus('Secret rotated successfully.');
    } catch (err) {
      setStatus(\`Error: \${err instanceof Error ? err.message : 'Unknown error'}\`);
    } finally {
      setLoading(false);
    }
  }

  const panelStyle: React.CSSProperties = {
    marginTop: 20,
    padding: '16px 20px',
    border: '1px solid #e2e8f0',
    borderRadius: 8,
    background: '#f8fafc',
  };

  const warningStyle: React.CSSProperties = {
    marginTop: 8,
    padding: '8px 12px',
    background: '#fef9c3',
    border: '1px solid #fde68a',
    borderRadius: 6,
    fontSize: 12,
    color: '#92400e',
  };

  return (
    <div style={panelStyle}>
      <p style={{ fontWeight: 600, marginBottom: 12, fontSize: 13 }}>My Plugin</p>

      <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
        <tbody>
          <tr>
            <td style={{ color: '#64748b', paddingRight: 16, paddingBottom: 6 }}>Client ID</td>
            <td style={{ fontFamily: 'monospace' }}>{config?.clientId ?? '—'}</td>
          </tr>
          <tr>
            <td style={{ color: '#64748b', paddingRight: 16, paddingBottom: 6 }}>Expires</td>
            <td style={{ color: isExpiringSoon ? '#b45309' : undefined }}>
              {config?.expiresAt
                ? new Date(config.expiresAt).toLocaleDateString()
                : '—'}
              {isExpiringSoon && ' ⚠ expiring soon'}
            </td>
          </tr>
          <tr>
            <td style={{ color: '#64748b', paddingRight: 16 }}>Last rotated</td>
            <td>{config?.lastRotated ? new Date(config.lastRotated).toLocaleDateString() : '—'}</td>
          </tr>
        </tbody>
      </table>

      {isExpiringSoon && (
        <div style={warningStyle}>Secret expires within 30 days. Rotate it before expiry.</div>
      )}

      <button
        type="button"
        onClick={rotateSecret}
        disabled={loading}
        style={{
          marginTop: 12,
          padding: '6px 14px',
          fontSize: 13,
          background: loading ? '#e2e8f0' : '#0ea5e9',
          color: loading ? '#94a3b8' : '#fff',
          border: 'none',
          borderRadius: 6,
          cursor: loading ? 'not-allowed' : 'pointer',
        }}
      >
        {loading ? 'Rotating…' : 'Rotate Secret'}
      </button>

      {status && (
        <p style={{ marginTop: 8, fontSize: 12, color: status.startsWith('Error') ? '#dc2626' : '#16a34a' }}>
          {status}
        </p>
      )}
    </div>
  );
}

// ─── Plugin registration ─────────────────────────────────────────────────────

const plugin: NivaroExtensionPlugin = {
  id: 'my-plugin',
  name: 'My Plugin',
  version: '1.0.0',
  slots: {
    'external-api-detail': {
      filter: ({ api }) => api.integration_type === 'my-plugin',
      component: MyPanel as unknown as never,
    },
    'nav-sidebar': {
      section: 'extensions',
      label: 'My Plugin',
      // Icon: plain SVG element (no lucide dependency in plugin)
      icon: () => React.createElement('svg', {
        xmlns: 'http://www.w3.org/2000/svg', width: 15, height: 15,
        viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, React.createElement('circle', { cx: 12, cy: 12, r: 10 })),
      href: '/extensions/ui/my-plugin',
    },
  },
};

window.__NIVARO__.registerPlugin(plugin);`
    },

    { type: 'h3', text: 'Step 8 — src/api.ts (API side)' },
    {
      type: 'pre',
      code: `// src/api.ts  →  compiled to api.js by tsconfig.api.json
// Rename to index.ts if you want this as the main entry point,
// or keep api.ts and import it from index.ts.
import type { ExtensionContext } from '../../../src/extensions/loader.js';
import type { MyPluginConfig } from './types.js';

export async function register(ctx: ExtensionContext) {

  // ── Migrate: add my_plugin_clients table if missing ──────────────────────
  const exists = await ctx.database.schema.hasTable('my_plugin_clients');
  if (!exists) {
    await ctx.database.schema.createTable('my_plugin_clients', (t) => {
      t.increments('id');
      t.integer('external_api_id').notNullable()
        .references('id').inTable('nivaro_external_apis').onDelete('CASCADE');
      t.string('client_id', 255).notNullable();
      t.datetime('expires_at').nullable();
      t.datetime('last_rotated').nullable();
    });
  }

  // ── Routes ───────────────────────────────────────────────────────────────
  ctx.app.register(async (f) => {
    f.addHook('preHandler', async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'Unauthorized' });
    });

    // GET config for an External API
    f.get<{ Params: { apiId: string } }>(
      '/extensions/my-plugin/config/:apiId',
      async (req, reply) => {
        const row = await ctx.database('my_plugin_clients')
          .where({ external_api_id: req.params.apiId })
          .first();
        return reply.send({ data: row ?? null });
      },
    );

    // PATCH config (set client ID, etc.)
    f.patch<{ Params: { apiId: string }; Body: Partial<MyPluginConfig> }>(
      '/extensions/my-plugin/config/:apiId',
      async (req, reply) => {
        const { clientId, expiresAt } = req.body;
        const existing = await ctx.database('my_plugin_clients')
          .where({ external_api_id: req.params.apiId })
          .first();

        if (existing) {
          await ctx.database('my_plugin_clients')
            .where({ id: existing.id })
            .update({ client_id: clientId, expires_at: expiresAt });
        } else {
          await ctx.database('my_plugin_clients').insert({
            external_api_id: req.params.apiId,
            client_id: clientId,
            expires_at: expiresAt,
          });
        }

        // Also write summary into integration_config for the UI panel
        await ctx.database('nivaro_external_apis')
          .where({ id: req.params.apiId })
          .update({
            integration_config: JSON.stringify({ clientId, expiresAt, lastRotated: null }),
          });

        return reply.send({ ok: true });
      },
    );

    // POST rotate — calls the external system, updates stored config
    f.post<{ Params: { apiId: string } }>(
      '/extensions/my-plugin/rotate/:apiId',
      async (req, reply) => {
        const res = await ctx.callExternalApi(Number(req.params.apiId), {
          method: 'POST',
          path: '/rotate-secret',
        });

        if (res.status >= 400) {
          return reply.code(502).send({ error: 'Upstream rotation failed', upstream: res.body });
        }

        const now = new Date().toISOString();
        await ctx.database('my_plugin_clients')
          .where({ external_api_id: req.params.apiId })
          .update({ last_rotated: now });

        // Refresh integration_config so the panel shows the new date
        const row = await ctx.database('my_plugin_clients')
          .where({ external_api_id: req.params.apiId })
          .first();

        await ctx.database('nivaro_external_apis')
          .where({ id: req.params.apiId })
          .update({
            integration_config: JSON.stringify({
              clientId: row?.client_id,
              expiresAt: row?.expires_at,
              lastRotated: now,
            }),
          });

        return reply.send({ ok: true });
      },
    );
  });

  // ── Cron: warn 30 days before expiry ─────────────────────────────────────
  ctx.cron.schedule('expiry-check', '0 9 * * *', async () => {
    const threshold = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const expiring = await ctx.database('my_plugin_clients')
      .where('expires_at', '<', threshold)
      .whereNotNull('expires_at');

    for (const row of expiring) {
      ctx.logger.warn({ apiId: row.external_api_id }, 'my-plugin client secret expiring soon');
    }
  });

  ctx.logger.info('my-plugin registered');
}`
    },

    { type: 'h3', text: 'Step 9 — index.ts (extension entry point)' },
    {
      type: 'pre',
      code: `// src/index.ts  →  compiled to index.js (the extension entry point)
import { register } from './api.js';

export default {
  id: 'my-plugin',
  register,
};`
    },

    { type: 'h3', text: 'Step 10 — manifest.json' },
    {
      type: 'pre',
      code: `{
  "name": "My Plugin",
  "version": "1.0.0",
  "uiBundle": "ui.js",
  "slots": ["external-api-detail", "nav-sidebar"]
}`
    },

    { type: 'h3', text: 'Step 11 — Build' },
    {
      type: 'pre',
      code: `# Install deps
pnpm install   # or npm install

# Build everything: ui.js (Vite IIFE) + index.js (tsc)
pnpm build

# Watch mode during development
pnpm dev`
    },
    {
      type: 'p',
      text: 'After `pnpm build`, your plugin directory contains `ui.js` (admin bundle), `index.js` (API side), and `manifest.json`. These three files are everything Nivaro needs.'
    },

    { type: 'h3', text: 'Step 12 — Docker mount and deploy' },
    {
      type: 'pre',
      code: `# docker-compose.yml
services:
  nivaro:
    image: nivaro:latest
    volumes:
      - ./my-plugin:/app/extensions/my-plugin
    environment:
      - DB_HOST=...`
    },
    {
      type: 'p',
      text: 'After mounting the volume, hot-reload the API side without restarting the container:'
    },
    {
      type: 'pre',
      code: `curl -X POST https://your-nivaro/api/extensions/reload \\
  -H "Authorization: Bearer <static-token>"`
    },
    {
      type: 'p',
      text: 'The UI bundle is served immediately — no reload needed on the API. Open the admin in a fresh browser tab to load the new script.'
    },

    { type: 'h3', text: 'Step 13 — Wire up in the admin' },
    {
      type: 'ul',
      items: [
        'Go to External APIs and open or create an API entry',
        'Set Integration Type to `my-plugin` (or whatever string your filter checks)',
        'Save — the My Plugin panel now appears at the bottom of the edit page',
        'Use the panel to enter the client ID and configure the integration'
      ]
    },

    { type: 'h3', text: 'Development iteration loop' },
    {
      type: 'ul',
      items: [
        'Edit `src/ui.tsx` → `pnpm dev` rebuilds `ui.js` on save',
        'Hard-refresh the admin tab to reload the script (or use `loadedExtensions.delete` from browser devtools)',
        'Edit `src/api.ts` → `pnpm build:api` → `POST /api/extensions/reload` to hot-swap routes',
        'Type-check everything: `pnpm tsc --noEmit` (both tsconfig files)'
      ]
    },

    {
      type: 'note',
      text: "The `component: MyPanel as unknown as never` cast is required because the SDK's `PluginSlots` interface uses `unknown` for components (the SDK is framework-agnostic). The cast is safe — Nivaro passes the correct props at runtime."
    }
  ]
}

export const extPluginIntegrationTypes: DocSection = {
  id: 'ext-plugin-integration-types',
  label: 'External API Integrations',
  content: [
    { type: 'h1', id: 'ext-plugin-integration-types', text: 'External API Integration Types' },
    {
      type: 'p',
      text: 'Every External API record has an optional `integration_type` field — a free-form string tag (e.g. `"sat-ng"`, `"oracle-ebs"`). Plugins use this to identify which External APIs they manage and render targeted UI panels.'
    },
    {
      type: 'p',
      text: 'Set the integration type in the External API edit page under the "Integration Type" card. Leave blank for APIs that no plugin manages.'
    },
    {
      type: 'table',
      head: ['Field', 'Type', 'Description'],
      rows: [
        [
          'integration_type',
          'string | null',
          'Free-form tag identifying the plugin that manages this API (e.g. "sat-ng")'
        ],
        [
          'integration_config',
          'object | null',
          'JSON config blob. Plugins write and read this to store integration-specific metadata (client IDs, expiry dates, etc.). Not exposed in the base form — plugins manage it directly via API calls.'
        ]
      ]
    },
    { type: 'h3', text: 'Typical plugin pattern' },
    {
      type: 'pre',
      code: `// 1. User sets integration_type = "sat-ng" on an External API
//    and enters their SAT-NG client ID in the plugin's panel UI

// 2. Plugin's external-api-detail slot filters to only that API:
slots: {
  'external-api-detail': {
    filter: ({ api }) => api.integration_type === 'sat-ng',
    component: SatNgPanel,
  }
}

// 3. Plugin panel reads integration_config from the API object
function SatNgPanel({ api }) {
  var config = api.integration_config; // { clientId: "...", expiresAt: "..." }
  // ...render client info, rotation warnings, etc.
}

// 4. Plugin's API side (index.js) registers routes to read/write integration_config:
ctx.app.register(async (f) => {
  f.patch('/api/external-apis/:id/sat-ng-config', async (req, reply) => {
    const { clientId } = req.body;
    await ctx.database('nivaro_external_apis')
      .where({ id: req.params.id })
      .update({ integration_config: JSON.stringify({ clientId }) });
    return reply.send({ ok: true });
  });
});`
    },
    {
      type: 'note',
      text: 'The base Nivaro form only exposes `integration_type`. The `integration_config` JSON blob is intentionally managed by the plugin — the plugin panel renders its own fields and calls its own API routes to persist config.'
    }
  ]
}

export const extRegistrations: DocSection = {
  id: 'ext-registrations',
  label: 'Registration APIs',
  content: [
    { type: 'h1', id: 'ext-registrations', text: 'Extension Registration APIs' },
    {
      type: 'p',
      text: 'Beyond hooks, cron, and routes, extensions can register capabilities that plug into specific admin UI surfaces and server pipelines. Working examples for every type live in `examples/my-project/extensions/`.'
    },

    { type: 'h3', text: 'Bulk actions' },
    {
      type: 'p',
      text: 'Appear as buttons in the collection browser selection bar when rows are selected. The `execute` function runs server-side and returns a toast message.'
    },
    {
      type: 'pre',
      code: `ctx.bulkActions.register({
  id: 'mark-fulfilled',
  label: 'Mark fulfilled',
  icon: 'CheckCircle2',
  collections: ['orders'],   // omit for all collections
  async execute({ ids, collection }) {
    const n = await ctx.database(collection).whereIn('id', ids).update({ status: 'fulfilled' });
    return { message: \`\${n} order\${n === 1 ? '' : 's'} marked fulfilled\` };
  },
});`
    },

    { type: 'h3', text: 'Item actions' },
    {
      type: 'p',
      text: 'Appear as buttons in the item editor toolbar alongside Save, and in the record sidebar opened from a list or queue. Useful for "Push to ERP", "Generate PDF", "Send notification" patterns.'
    },
    {
      type: 'note',
      text: 'One run per action and record at a time. While `execute` is running for a record, a second press (a double click, another tab, another person) answers 409 `ACTION_RUNNING` ("… is already running on this record") and nothing is sent. The claim is held in the process and, with Redis, across replicas, and it expires after 10 minutes, so a crashed run never blocks the record for good.'
    },
    {
      type: 'pre',
      code: `ctx.itemActions.register({
  id: 'push-to-erp',
  label: 'Push to ERP',
  variant: 'outline',        // 'default' | 'outline' | 'destructive'
  collections: ['invoices'],
  async execute({ itemId, collection }) {
    await ctx.callExternalApi('my-erp', { method: 'POST', path: '/invoices', body: { id: itemId } });
    return { message: 'Invoice pushed to ERP' };
  },
});`
    },
    {
      type: 'p',
      text: 'Add `choose` when the person must pick one of a per-record list first, such as which attached file to send. When the button is pressed, the record form and the row menu fetch the options from `GET /api/item-actions/:id/choices?collection=&item=`. With two or more options they show a picker; with exactly one they use it without asking; with none the action runs without a pick. The pick reaches `execute` as `payload[key]`. Bulk runs never ask, so `execute` must handle a missing pick.'
    },
    {
      type: 'pre',
      code: `ctx.itemActions.register({
  id: 'push-to-erp',
  label: 'Push to ERP',
  collections: ['invoices'],
  choose: {
    key: 'file_id',
    label: 'File to send',
    body: 'The ERP accepts one file. Pick the one to attach.',
    async options({ itemId }) {
      const files = await listInvoiceFiles(itemId);
      return files.map((f) => ({ value: f.id, label: f.name, hint: f.size }));
    },
  },
  async execute({ itemId, payload }) {
    const fileId = payload?.file_id ?? (await listInvoiceFiles(itemId))[0]?.id;
    // ...
    return { message: 'Invoice pushed to ERP' };
  },
});`
    },

    { type: 'h3', text: 'Notification channels' },
    {
      type: 'p',
      text: 'Every in-app notification is also delivered to all registered channels. Useful for Slack, Teams, SMS, email via a custom provider.'
    },
    {
      type: 'pre',
      code: `ctx.notificationChannels.register({
  id: 'slack',
  label: 'Slack',
  async deliver({ subject, message, recipient }) {
    await fetch(process.env.SLACK_WEBHOOK_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: \`*\${subject}*\\n\${message}\` }),
    });
  },
});`
    },

    { type: 'h3', text: 'Storage adapters' },
    {
      type: 'p',
      text: 'Replace local disk storage with any cloud provider. The adapter interface matches the local adapter exactly — put, get, delete, url.'
    },
    {
      type: 'pre',
      code: `ctx.storage.register('s3', {
  async put(key, stream, meta) { /* upload to S3 */ },
  async get(key) { /* return readable stream from S3 */ },
  async delete(key) { /* delete from S3 */ },
  async url(key) { return getSignedUrl(client, key); },
});
ctx.storage.setActive('s3');`
    },

    { type: 'h3', text: 'Dashboard widgets' },
    {
      type: 'p',
      text: 'Register custom widget types. The widget type appears in the dashboard builder widget picker alongside built-in types.'
    },
    {
      type: 'pre',
      code: `ctx.dashboardWidgets.register({
  type: 'my-ext:revenue-chart',
  label: 'Revenue Chart',
  icon: 'BarChart3',
  description: 'Monthly revenue from the billing API',
  fieldMappings: [{ key: 'period', label: 'Period', required: true }],
});`
    },

    { type: 'h3', text: 'Collection views' },
    {
      type: 'p',
      text: 'Add view modes to the collection browser (Kanban, calendar, Gantt, map). The view renders via a UI bundle URL that receives collection data via postMessage.'
    },
    {
      type: 'pre',
      code: `ctx.collectionViews.register({
  id: 'kanban',
  label: 'Kanban',
  icon: 'Columns3',
  bundleUrl: '/api/extensions/my-ext/ui.js',
  fieldMappings: [
    { key: 'statusField', label: 'Status field', required: true },
    { key: 'titleField',  label: 'Title field',  required: true },
  ],
});`
    },

    { type: 'h3', text: 'Import parsers' },
    {
      type: 'p',
      text: 'Add file format support to the Data Import wizard. The parser is selected automatically by MIME type or file extension. Returns column-named row objects identical to CSV rows.'
    },
    {
      type: 'pre',
      code: `ctx.importParsers.register({
  mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  extensions: ['xlsx'],
  label: 'Excel (.xlsx)',
  async parse(content) {
    const XLSX = await import('xlsx');
    const ws = XLSX.read(content, { type: 'buffer' }).Sheets['Sheet1'];
    return XLSX.utils.sheet_to_json(ws, { defval: '' })
      .map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k, String(v)])));
  },
});`
    },

    { type: 'h3', text: 'Custom validators' },
    {
      type: 'p',
      text: 'Add validator operators to the field validation rule system. Once registered, the operator appears in Data Model → Field → Validation Rules.'
    },
    {
      type: 'pre',
      code: `ctx.validators.register({
  operator: 'phone_e164',
  label: 'Phone (E.164)',
  validate(value) {
    if (!value) return null;
    return /^\\+[1-9]\\d{7,14}$/.test(String(value))
      ? null
      : 'Must be a valid E.164 phone number';
  },
});`
    },

    { type: 'h3', text: 'Discovery endpoint' },
    {
      type: 'p',
      text: 'All registered capabilities are accessible via a single endpoint, scoped to a collection when relevant:'
    },
    {
      type: 'pre',
      code: `GET /api/extension-registry?collection=orders
// Returns all 9 registries: bulkActions, itemActions, notificationChannels,
// dashboardWidgets, fieldTypes, collectionViews, importParsers, validators,
// storageAdapters + activeStorageAdapter`
    }
  ]
}

export const mssqlRules: DocSection = {
  id: 'mssql-rules',
  label: 'MSSQL FK Rules',
  content: [
    { type: 'h1', id: 'mssql-rules', text: 'MSSQL FK Rules' },
    {
      type: 'p',
      text: 'MSSQL error 1785 fires when a foreign key introduces "cycles or multiple cascade paths." Three rules apply when adding new migrations:'
    },
    {
      type: 'ul',
      items: [
        'Self-referential FKs must use NO ACTION — not SET NULL or CASCADE. Affects `nivaro_file_folders.parent` and `nivaro_revisions.parent`.',
        'Multiple FKs on the same table must use NO ACTION — `nivaro_revisions` has both `activity` and `parent` FKs; MSSQL rejects multiple cascade paths on the same table.',
        'ON DELETE SET NULL requires a nullable column — MSSQL error 1761 if the column is NOT NULL.'
      ]
    },
    {
      type: 'warn',
      text: "When adding new FKs, default to `onDelete('NO ACTION')` and handle cascades in application code."
    },
    {
      type: 'pre',
      code: `// Safe FK pattern for new migrations:
t.uuid('some_id')
  .nullable()
  .references('id')
  .inTable('some_table')
  .onDelete('NO ACTION');   // never CASCADE or SET NULL unless you've verified no cycles`
    }
  ]
}
