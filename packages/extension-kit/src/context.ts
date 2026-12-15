import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import type { FlowOpRegistration, FlowTriggerRegistration } from './flows.js'
import type { HelpVideoContextDecl, HelpVideoPageDecl, HelpVideoStarterDef } from './help-videos.js'
import type { ExtensionHookHandler, HookAction } from './hooks.js'
import type { ImportProcessorDef } from './imports.js'
import type {
  DigestSectionProvider,
  MailTypeDef,
  NotificationChannelDef,
  NotificationSourceProvider,
  NotifyUserOptions
} from './notifications.js'
import type {
  ObligationKindDef,
  ObligationResolvePatch,
  ObligationTrigger,
  ObligationTriggerContext
} from './obligations.js'
import type { IntegrationErrorRule, JobRunFormatter } from './readable-ops.js'
import type {
  BotToolDef,
  BriefLineProvider,
  BulkActionDef,
  CallOptions,
  CallResult,
  ChainTable,
  CollectionViewDef,
  ConfigSeedDef,
  DashboardWidgetDef,
  EventSourceDef,
  FieldTypeDef,
  ImportParserDef,
  IntegrityCheck,
  ItemActionDef,
  LinkRegistration,
  MachineMarkerSet,
  OpsTaskDef,
  ReadinessCheck,
  RelatedNoteProvider,
  SchemaStepDef,
  StorageAdapter,
  TuningObserverDef,
  ValidatorDef
} from './registrations.js'
import type {
  IntegrationSignal,
  SignalActionHandler,
  TrafficLensDef,
  TrafficNodeDef
} from './signals.js'
import type { ChatMessageActionDef, ExtensionAiMembers, ExtensionMcpMembers } from './tools.js'

export type ExtensionSettingValue = string | number | boolean | null

/** A handler for the extension's own durable events (ctx.events). */
export type ExtensionEventHandler = (event: {
  id: number
  extension: string
  event_type: string
  payload: unknown
}) => void | Promise<void>

export interface ExtensionCronOpts {
  /** Plain-language purpose — what the job does and what it touches. */
  description?: string
  /** Serialised with every other heavy job; yields to pool pressure. */
  heavy?: boolean
  /** 'unsafe' = run-now duplicates mail or mutations. */
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  /** The job's own no-write report, offered on Background Jobs. */
  dryRun?: () => Promise<unknown>
  /** On a shared deployment (one process serving many apps): 'app' (the default) runs the job
   *  once per app, inside that app; 'process' runs it once for the process, outside any app
   *  (samplers, drainers of this process's own work). Self-hosted and cloud ignore it. */
  scope?: 'app' | 'process'
}

export interface ExtensionCronMeta {
  description?: string
  heavy?: boolean
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  /** The deployment flag this job no-ops behind, and whether it currently
   *  lets the job run. */
  gate?: { flag: string; enabled: boolean }
}

/** A scheduled job as the core's cron manager lists it. */
export interface ExtensionCronEntry {
  id: string
  expression: string
  defaultExpression: string
  overridden: boolean
  extensionId?: string
  nextRun: Date | null
  heavy?: boolean
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  description?: string
  gate?: { flag: string; enabled: boolean }
  paused?: boolean
  supports_dry_run?: boolean
}

/** The core's cron manager as extensions may read it (`ctx.app.cron`). */
export interface ExtensionCronManager {
  list(): ExtensionCronEntry[]
  pause(id: string): void
  resume(id: string): void
}

/** The Fastify instance with the core decorations an extension may rely on. */
export type ExtensionApp = FastifyInstance & { cron: ExtensionCronManager }

/**
 * What `register()` receives. Every member is a capability the core exposes
 * to extensions; members marked optional arrived in a later core release
 * than the earliest an extension may run against, so an extension checks
 * before using them.
 */
export interface ChatCommandDef {
  name: string
  /** One line in the slash list. */
  description: string
  /** e.g. `/standup <what you did>` */
  usage?: string
  run(
    args: string,
    ctx: { userId: string; room: string }
  ): Promise<{ post?: string; reply?: string } | void> | { post?: string; reply?: string } | void
}

/** What a cache warmer is handed (ctx.cache.registerWarm). */
export interface CacheWarmContext {
  /** Aborts when this warmer's time is up. */
  signal: AbortSignal
  /** Milliseconds this warmer may take. */
  budgetMs: number
}

export type CacheWarmFn = (ctx: CacheWarmContext) => Promise<unknown> | unknown

/** Which cached runs of a custom query `ctx.cache.dropQuery` takes. */
export interface CacheDropMatch {
  /** The query parameter that says which records a run covers (e.g. `projects`). */
  param: string
  /** The values whose rows changed. A run bound to a list naming one of them goes,
   *  and so does every run this parameter did not narrow (it spans every value). */
  values: Array<string | number>
}

/** A change the API told open pages about (`ctx.cache.onRecordChange`): ids and
 *  field NAMES, never values. */
export interface RecordChangeNotice {
  collection: string
  /** The record id, or '*' for "records in this collection changed". */
  item: string | number
  /** Set for a write; absent for a record aspect. */
  action?: 'create' | 'update' | 'delete'
  /** Field names, or `$`-named aspects: `$state` (a pipeline moved), `$addendums`,
   *  `$comments`, `$tasks`, `$integrations`, `$lock`. */
  changed_fields?: string[]
  /** 'raw' = written outside the items service (a procedure, an import, a rollup
   *  recalc — no hook ran); 'import' = a staged import writing through it. */
  source?: 'raw' | 'import'
  /** With item '*': how many records the write touched. */
  bulk?: number
}

/** One thing wrong with a payload template render, anchored to its field-map row. */
export type PayloadTemplateProblem = {
  field_id: string
  /** Where in the output body, e.g. `orderLines[0].quantity`. */
  path: string
  message: string
  severity: 'error' | 'warning'
}

export type PayloadTemplateMode = 'map' | 'code'

/** A partner payload template an extension ships (spec 2026-10-22 §7.1). Seeded once
 *  (draft = published = `default`, version 1); an existing template is never overwritten. */
export type PayloadTemplateDef = {
  /** Lowercase letters, digits and dashes (at most 120). */
  key: string
  label: string
  description?: string
  /** The external API's name, as `callExternalApi` looks it up. */
  external_api: string
  /** Display + preview context only — the sender still makes the call. */
  endpoint_path?: string
  /** The record type previews pick from. */
  collection: string
  /** Map spec JSON (`mode: 'map'`) or Liquid text (`mode: 'code'`). */
  default: { mode: PayloadTemplateMode; body: string }
  /** Output keys Nivaro reads back; they cannot be removed or renamed in the editor. */
  locked_keys?: string[]
  /** Extra data lookups merged into `context` (same shape as an erp_submit action's context). */
  lookups?: Record<string, unknown>
  /** The render scope for one record — the same function the push uses, so preview == push. */
  scope?: (id: string) => Promise<Record<string, unknown>>
  /** Record ids "Check recent records" renders (newest first). */
  recent?: (limit: number) => Promise<string[]>
  /** Human labels for "Used by", e.g. `efp-ops: Push to Fusion button`. */
  senders?: string[]
}

/** `ctx.mail.send` input. Every To / CC / Reply-To entry is ONE plain ASCII address
 *  (`name@domain.tld`): a display name, angle brackets, spaces, commas, two addresses in one
 *  entry or non-ASCII characters (an internationalised domain or local part — send its punycode
 *  form) answer `status: 'invalid'` and nothing is sent. */
export interface ExtensionMailSendOptions {
  to: string | string[]
  cc?: string | string[]
  /** Replies reach these addresses (e.g. a shared mailbox and the person who pressed Send);
   *  the mail itself goes out from the platform sender. */
  replyTo?: string | string[]
  subject: string
  /** A fragment is wrapped in the branded chrome; a full document (`<html>`) is sent as is. */
  html: string
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>
  /** The record the mail is about: logged on the mail-log row (record communications view). */
  collection?: string
  item?: string | number
  /** Logged as the mail-log template name (groups the delivery board). */
  template?: string
  /** One-time secrets the mail carries (an invitation code, a link holding one): the recipient
   *  gets them whole, every copy the mail log keeps has them masked, and the logged mail is
   *  never resent or retried. Older cores ignore it. */
  logRedact?: string[]
}

/** `ctx.mail.send` answer. `status`: 'sent' (ok), 'caught' (ok — mail test mode with a catch
 *  inbox took it), 'invalid' (an entry is not one plain address; nothing sent), 'dropped' (no To
 *  was left: inactive, bounced or held back by test mode; a CC is never sent alone), 'failed'
 *  (the mail server refused), 'unconfigured' (no mail server), 'deferred'. `logId` = the
 *  mail-log row, when one was written. */
export interface ExtensionMailSendResult {
  ok: boolean
  status: string
  logId: number | null
  error?: string
  /** The Message-ID the mail went out with (`<nvr.ext.…@domain>`), set when status is 'sent'
   *  on an API with inbound mail (migration 608). A reply names it in In-Reply-To / References. */
  messageId?: string
}

/** GET /api/usage/live's figures (api services/usage-live.ts LiveUsage — keep the two in step). */
export interface ExtensionLiveUsage {
  /** Rows in every non-`nivaro_` table from the database's row-count statistics; null = this
   *  database's statistics are not readable. */
  records: { count: number | null; approx: boolean }
  storage: { bytes: number; files: number }
  /** AI input + output tokens since the start of this calendar month (UTC). */
  ai: { tokens: number; calls: number; since: string }
  /** Accounts that are not suspended. */
  users: { count: number }
  at: string
}

/** A special permission an extension defines (`ctx.permissions.register`). */
export interface ExtensionPermissionDef {
  /** Letters, digits, `.`, `_`, `-`; up to 160 characters; never `custom.` (admin-made). */
  key: string
  /** The name an admin sees. */
  label: string
  description?: string
  /** What holding it opens, in a sentence. */
  unlocks?: string
  /** Role NAMES given it the first time the key is registered on a database (never again, so
   *  an admin's later change sticks); '*' = every role that exists then and may sign in
   *  (roles with sign-in turned off are skipped). */
  defaultRoles?: string[] | '*'
  /** Give with care: the admin page marks it. */
  sensitive?: boolean
}

export interface ExtensionContext {
  app: ExtensionApp
  database: Knex
  logger: FastifyInstance['log']
  /** Admin-editable extension settings — declared on the export. Values are
   *  parsed by the declared type (number/boolean), 30s cache. */
  settings?: {
    get(key: string): Promise<ExtensionSettingValue>
    getAll(): Promise<Record<string, ExtensionSettingValue>>
  }
  /** Durable event outbox — publish inserts a pending row delivered by the
   *  sweep cron; `on` registers a delivery handler for this extension's
   *  events ('*' = every type). Delivery retries with exponential backoff. */
  events: {
    publish(eventType: string, payload?: unknown): Promise<number | null>
    on(eventType: string | '*', fn: ExtensionEventHandler): void
  }
  /** Call a configured external API by name or numeric ID. Auth resolved
   *  automatically; every call lands in the API's call log. */
  callExternalApi(nameOrId: string | number, options?: CallOptions): Promise<CallResult>
  /** Long-running SQL outside knex.raw's request timeout — one statement,
   *  its own timeout (default 20 minutes), rows back. Bind nothing: the
   *  batch is sent as text, so only interpolate values you built yourself. */
  sql: {
    runLong<T = Record<string, unknown>>(sql: string, opts?: { timeoutMs?: number }): Promise<T[]>
    /** True when this core's id-returning writes (`.returning()`) work on tables
     *  that carry triggers — SQL Server refuses a plain OUTPUT there (error 334).
     *  Absent on older cores: an extension must not put triggers on a table the
     *  core writes when it is missing. */
    triggerSafeReturning?: boolean
    /** Tell open pages that a raw write (a procedure, a set-based UPDATE) changed
     *  records: ids + field NAMES, never values. No ids = "records in this
     *  collection changed"; more than 100 ids collapse into one such event.
     *  Optional — an older API does not provide it. Never throws. */
    announceWrites?(
      collection: string,
      ids?: Array<string | number> | null,
      opts?: {
        action?: 'create' | 'update' | 'delete'
        changed_fields?: string[]
        /** Broadcast only: the write was the extension's own work, so it starts no
         *  outside-write webhooks, flows, alerts or "changed after approval" notices and
         *  records no "set by". Default false (today's behaviour). Ignored by older APIs. */
        noticeOnly?: boolean
      }
    ): Promise<void>
  }
  /** Materialized queue caches. Optional: an older API does not provide it. */
  queues?: {
    /** Re-sync the materialized queue rows of these records after a write the core did not
     *  make (a raw pipeline move, a set-based UPDATE of a queue-shown column). Runs in the
     *  caller's tenant, at most 500 records per call (4 at once); failures are logged, never
     *  thrown. */
    syncRecord(collection: string, ids: string | number | Array<string | number>): Promise<void>
  }
  /** Live notices about records — ids and aspect NAMES, never values. Optional: an older API
   *  does not provide it (fall back to `sql.announceWrites`, which on newer cores also accepts
   *  known `$` aspect names in `changed_fields`). */
  realtime?: {
    /** Tell open records and list rows that one aspect of these records changed without a
     *  field write — `$state` after a pipeline move made outside the core transition path,
     *  `$tasks` after a task write, `$comments`, `$related`… Unknown names are dropped and
     *  returned in `rejected`; more than 100 ids fold into one "records changed" notice.
     *  Never throws. */
    announceAspect(
      collection: string,
      ids: string | number | Array<string | number>,
      aspects: RecordAspectName[]
    ): { announced: number; rejected: string[] }
  }
  /** Write an audit entry to nivaro_activity for a mutation that bypasses
   *  the items service. The action is namespaced `<extId>:<action>`. Never
   *  throws. */
  logActivity(entry: {
    action: string
    user?: string | null
    collection?: string
    item?: string | number
    comment?: string
    /** person | machine | import | integration — default: machine with no user. */
    origin?: 'person' | 'machine' | 'import' | 'integration'
  }): Promise<number | null>
  /** Deliver a notification through the full channel stack — inbox row,
   *  live socket event, browser push, optional email — honouring the
   *  recipient's notification rules. The only way an extension may notify a
   *  person; a raw nivaro_notifications insert bypasses every preference.
   *  Never throws. */
  notifyUser(userId: string, opts: NotifyUserOptions): Promise<void>
  /** Chat (#972): post into a channel, General or a record room — as the
   *  assistant (default, when the instance has one) or as a platform line.
   *  Never into direct messages. Resolves the new message id, or null when
   *  the room does not exist. Never throws. */
  chat: {
    post(
      room: string,
      text: string,
      opts?: { as?: 'bot' | 'system'; parent_id?: number | null }
    ): Promise<number | null>
    /** Add a slash command to the chat composer (#2338). The name is
     *  lower-case letters/digits/dashes and cannot reuse a built-in
     *  (`task`, `remind`, `poll`, `note`). `run` receives the text after the
     *  command, the person typing and the room; return `post` to send that
     *  text into the room as the person, and/or `reply` to show them a private
     *  line. Runs AS the person: read data through `readItems`, not raw SQL. */
    registerCommand(def: ChatCommandDef): void
    /** Add an item to a message's menu (#2763) — "Log to record", "Open in
     *  partner system". `when` limits it to room kinds or message shapes; the
     *  handler runs AS the person clicking, in a room they can see, and any
     *  text it returns to post goes through the normal send path. Returns
     *  false for a bad id or label. Optional — an older API does not provide it. */
    registerMessageAction?(def: ChatMessageActionDef): boolean
  }
  /** Hook helpers scoped to this extension — hooks are tagged and can be
   *  disabled / removed with it. */
  hooks: {
    before(collection: string | '*', action: HookAction | '*', fn: ExtensionHookHandler): void
    after(collection: string | '*', action: HookAction | '*', fn: ExtensionHookHandler): void
  }
  /** Cron helpers scoped to this extension — jobs pause and resume with it. */
  cron: {
    /** Register a recurring job. `id` is scoped to this extension. */
    schedule(
      id: string,
      expression: string,
      fn: () => void | Promise<void>,
      opts?: ExtensionCronOpts
    ): void
    /** Cancel a previously scheduled job. */
    unschedule(id: string): void
    /** Attach a description / heavy / idempotent flag / gate after scheduling. */
    annotate(id: string, meta: ExtensionCronMeta): void
    /** How a run of this job reads on the Jobs hub ("Nightly forecast: 4,210 rows in 3m12s").
     *  `id` is scoped like `schedule`; pass `{ exact: true }` for a job id started another way.
     *  Optional: an older core has no such member. */
    describeRun?(id: string, fn: JobRunFormatter, opts?: { exact?: boolean }): void
  }
  /** Bulk actions in the collection browser / queue selection bar. */
  bulkActions: { register(def: BulkActionDef): void }
  /** Contextual buttons in the record form's toolbar. */
  itemActions: { register(def: ItemActionDef): void }
  /** Veto manual workflow/pipeline moves. Checks run at every manual path (record panel, branch,
   *  bulk, GraphQL, workflow mutation) right after the admin-only gate; automatic engine
   *  transitions are not checked. Checks also run when the search command offer list is built
   *  and when a record's moves are listed (the record page shows a refusal beside the move
   *  BEFORE it is pressed), so keep them cheap: one small read at most, none for a move the
   *  check does not concern. `toState` is the transition's nominal target (branch skips not
   *  resolved). */
  transitions: {
    /** Register this extension's check (re-registering replaces it). Return a refusal to block
     *  the move, or null to allow. `fromState` / `toState` are state keys. A throwing check
     *  refuses with 503 `TRANSITION_CHECK_FAILED`. `fix` names a record action (a bulk-action
     *  key registered for the collection) that clears the refusal: the record page offers it
     *  beside the move, only to a person the action registry lets run it. */
    registerCheck(
      fn: (args: {
        collection: string
        item: string
        transitionId: string
        fromState: string | null
        toState: string | null
        user: { id?: string; role?: string | null } | undefined
        isAdmin: boolean
      }) => Promise<{
        status: number
        error: string
        code: string
        fix?: { action: string; label?: string | null } | null
      } | null>
    ): void
    /** Run after a record's pipeline step changed (re-registering replaces this extension's
     *  handler). A pipeline move writes its state with a raw update, so item hooks never fire
     *  for it and `registerCheck` sees manual moves only: register here to keep figures current
     *  from a record's step. Fired by every engine move (a person's move and each automatic
     *  hop), the admin "Move to state", an instance migration, a branch join and every start of
     *  a record's pipeline (`fromState` null: autostart, a chosen start step, the REST /
     *  GraphQL start, start-missing, an addendum's start) — after the move and its state-field
     *  mirror landed. A branch CHILD instance's moves do not fire; the join does. Never awaited
     *  by the move: it runs once the caller's unit of work commits (at once outside one), on
     *  the background pool, in the caller's tenant, at most a couple of moves at a time per
     *  tenant (a bulk migration queues); a throw only logs a warning. Handlers may run while the
     *  move's post-phase actions and later automatic hops are still landing, and may run again
     *  for the same record before an earlier run finished: re-read the current state, never
     *  trust the event as current, and be idempotent. `fromState` / `toState` are state KEYS
     *  (`fromState` null for a start or a state no longer in the template). `automatic` is true
     *  for an automatic transition, the binding's autostart, a branch join and a start no person
     *  drove; false for a person's move or start, an admin move or migration. `user` carries
     *  `role` only where the mover's request was at hand. Optional: an older core has no such
     *  member. */
    onAfterMove?(
      fn: (e: {
        collection: string
        item: string
        fromState: string | null
        toState: string
        transitionId: string | null
        automatic: boolean
        user: { id?: string; role?: string | null } | undefined
      }) => Promise<void>
    ): void
  }
  /** Partner payload templates (spec 2026-10-22): bodies editable in the admin, versioned,
   *  published before a push ever uses them. */
  payloadTemplates: {
    /** Register (and seed, once) a template. Rejects on an invalid definition before any
     *  side effect; a seeding failure is logged, never thrown. */
    register(def: PayloadTemplateDef): Promise<void>
    /** Render the PUBLISHED version for a scope. Rejects (with `problems`) on an unknown key,
     *  nothing published, or blocking problems — nothing should be sent then. Body secrets come
     *  back as `⟦nvr-secret:<name>⟧` placeholders; pass `bodySecrets: true` to
     *  `callExternalApi` to have them substituted at send time. */
    render(
      key: string,
      scope: Record<string, unknown>
    ): Promise<{
      body: Record<string, unknown> | null
      problems: PayloadTemplateProblem[]
      version: number | null
    }>
    /** Whether the named external API carries this body secret. */
    hasBodySecret(apiName: string, name: string): Promise<boolean>
    /** A partner's answer with every body secret of that API (instance-resolved) put back as
     *  its `⟦nvr-secret:<name>⟧` placeholder — for what an extension STORES from a response
     *  (a partner may echo the token). Never for the value ack parsing reads. Never returns the
     *  raw value when it cannot tell (the API's config cannot be read): returns
     *  `{ _scrub_failed: true }` instead (a string value gets it as JSON text,
     *  `'{"_scrub_failed":true}'`). An API with no body secrets gets the value unchanged. Never
     *  throws. Absent on cores before it shipped. */
    scrubResponse<T>(apiName: string, value: T): Promise<T>
  }
  /** Custom notification delivery channels (SMS, Slack, Teams…). */
  notificationChannels: { register(def: NotificationChannelDef): void }
  /** Extension-owned alert subscriptions on the profile's notification
   *  sources card. */
  notificationSources: { register(provider: NotificationSourceProvider): void }
  /** Read-only entries in a record's Notes thread, and the machine markers
   *  the thread should drop. */
  notes: {
    registerSource(provider: RelatedNoteProvider): void
    registerMachineMarkers(set: MachineMarkerSet): void
  }
  dashboardWidgets: { register(def: DashboardWidgetDef): void }
  /** Named file storage adapters (S3, Azure Blob…). */
  storage: {
    register(name: string, adapter: StorageAdapter): void
    /** Activate a registered adapter for all new uploads. */
    setActive(name: string): void
  }
  fieldTypes: { register(def: FieldTypeDef): void }
  collectionViews: { register(def: CollectionViewDef): void }
  importParsers: { register(def: ImportParserDef): void }
  /** Processors for staged imports whose file spans several collections;
   *  `key` is `<extension>:<name>` and is what an import definition names. */
  importProcessors: {
    register(def: ImportProcessorDef): void
    /** A finished run's parsed rows (keyed by the definition's staging column names) for
     *  its post-run flow ops; null once gone (kept ~30 min, in the process that ran it). */
    runRows(runId: string | number | null | undefined): Array<Record<string, string>> | null
  }
  validators: { register(def: ValidatorDef): void }
  approvalBrief: {
    /** One short line on the transition confirm's approval brief. */
    registerLine(collection: string, fn: BriefLineProvider): void
  }
  digest: {
    /** A per-user section of the daily action digest email. */
    registerSection(fn: DigestSectionProvider): void
  }
  readiness: {
    /** A scored check on the go-live readiness scorecard. */
    registerCheck(check: ReadinessCheck): void
    /** Take a check (core's or any extension's) off this installation's scorecard —
     *  e.g. go-live checks once the cutover is done. Older cores lack it. */
    retireCheck?(id: string): void
  }
  /** Operational tasks — repairs, backfills, migrations — run from the admin
   *  console (dry run by default, one at a time, every run recorded). */
  tasks: { register(def: OpsTaskDef): void }
  /** Database tuning observers (#996). */
  tuning: { registerObserver(def: TuningObserverDef): void }
  /** Cache warm (#2445): an expensive READ of the extension's own, run by the
   *  core warm after a boot (once per cluster per version) and at 06:30 on
   *  weekdays, after the core queries, inside the same time budget and the
   *  heavy-job slot, holding one heavy-read slot. Each warmer gets its own
   *  timeout (`budgetMs`, default 60 s, never more than the run has left);
   *  on timeout `signal` aborts and the run moves on. Errors are logged, never
   *  thrown. A warmer must not write — fill your own Redis cache, run the read
   *  that warms the database — and should pass `budgetMs` to its statements
   *  (`ctx.sql.runLong(sql, { timeoutMs })`). Not run in cloud mode. */
  cache: {
    registerWarm(name: string, fn: CacheWarmFn, opts?: { budgetMs?: number }): void
    /** Drop cached runs of a custom query after a write: every run of `slug`, or
     *  with `match` only the runs one of the changed values can be in — the runs
     *  bound to a list naming it, plus every run `match.param` did not narrow. A
     *  write to one record then leaves every other record's cached run in place.
     *  Resolves how many entries went; never throws. In cloud mode a drop reaches
     *  every tenant's entries of the slug. Optional: older APIs do not offer it. */
    dropQuery?(slug: string, match?: CacheDropMatch): Promise<number>
    /** Hear every change the API tells open pages about, in the process that made
     *  it and once per change: an items-service write, a record aspect (`$state`
     *  when a pipeline moves, `$addendums`…), an announced raw write. For caches
     *  the extension keeps over records — a hook on the items service never sees
     *  the last two. A notice carries no row: a deleted record cannot be read
     *  back from it (the delete hook has `previousData`). A listener that throws
     *  never reaches the writer; it stops with the extension. Returns an
     *  unsubscribe. Optional: older APIs do not offer it. */
    onRecordChange?(fn: (notice: RecordChangeNotice) => unknown): () => void
  }
  /** Global-search prefix scopes (`wf: canton` searches workflows only): a map of
   *  prefix → collection, e.g. `{ wf: 'workflows' }`. These are defaults — the
   *  `search_scopes` settings override ("" removes a prefix). `@` is always
   *  people. Optional: older APIs do not offer it — call
   *  `ctx.search?.registerScopes(…)`. */
  search?: {
    registerScopes(map: Record<string, string>): void
  }
  /** Special permissions (named abilities an admin gives to roles or switches on/off per
   *  person). `register` declares one of the extension's own; an admin then grants it on the
   *  Special permissions page, and a role list may name it as `perm:<key>`. A key no longer
   *  registered on a later boot is retired (its grants stay). Optional: older APIs do not offer
   *  it — call `ctx.permissions?.register(…)`. A malformed definition is logged and skipped. */
  permissions?: {
    register(def: ExtensionPermissionDef): void
    /** Does this person hold it? Admins hold every permission; no person = false. */
    has(
      user: { id: string; role?: string | null } | null | undefined,
      key: string
    ): Promise<boolean>
  }
  /** Layouts the extension's code opens (#2613), so the layout editor can show
   *  them before a layout is renamed, retyped or deleted. Name the layout by
   *  `slug` (its link name) or `layout_id`. Optional: older APIs do not offer
   *  it — call `ctx.layouts?.dependsOn(…)`. A malformed declaration is logged
   *  and skipped. */
  layouts?: {
    dependsOn(dep: {
      collection: string
      slug?: string
      layout_id?: number
      /** What uses it, in plain words ("Order PDF email"). */
      label: string
    }): void
  }
  /** The heavy-read gate for the extension's own expensive reads. Routes the
   *  core runs through it (custom queries, widget renders, queue items) wait
   *  for one of a few slots per process, so a burst of them never takes the
   *  whole database pool from the cheap reads around them. A heavy extension
   *  GET that skips it can: twelve people opening one worksheet together once
   *  stalled every other request for 30 s. Optional: older APIs do not offer
   *  it — fall back to calling the handler directly. */
  reads?: {
    /** Wrap a route handler so its whole body runs holding one slot. Reads
     *  the body makes that are gated themselves run inside it, never waiting
     *  for a second slot. The slot is let go when the client leaves first. */
    route<Req = any, Reply = any, R = unknown>(
      handler: (req: Req, reply: Reply) => Promise<R>,
      opts?: { label?: string }
    ): (req: Req, reply: Reply) => Promise<R>
  }
  /** Record comments (the Notes thread on a record). They are not an items collection, so
   *  `hooks.after(...)` never fires for them; listen here instead. Optional: older APIs do not
   *  offer it. */
  comments?: {
    /** Called after a record comment is stored (Notes, or a person's own chat message copied to
     *  Notes by them, with the right to comment on the record). Runs
     *  off the request on the background pool: it never delays or fails the comment, and a throw
     *  is logged and swallowed. Not called for edits or deletes. Partner workspaces: a partner
     *  person's comment in an organisation's thread reaches EVERY listener too, with
     *  `partnerOrgId` set; filter on it if you do not handle partner comments. */
    onCreated(fn: (event: CommentCreatedEvent) => void | Promise<void>): void
  }
  /** Connected mailboxes (Settings → Microsoft → Connected mailboxes): the inboxes an admin
   *  connected, read every five minutes, read-only. Optional: older APIs do not offer it. */
  mailboxes?: {
    /** Called once per NEW inbox message of every connected mailbox (received after it was
     *  connected; a message already handed over — same Graph id or internetMessageId — is never
     *  handed over again). Runs in the scheduled read (`mailbox-read`), in the app's context; a
     *  throw or a hang (2 minutes) is logged and never stops the read or another listener.
     *  `attachments()` / `mime()` fetch through Graph when called — call them inside the handler.
     *
     *  What the handler returns decides what happens next, PER LISTENER: returning normally =
     *  took it and succeeded (never handed to this listener again); returning `'skipped'` = not
     *  mine (also never handed to it again); throwing = failed — handed to THIS listener again on
     *  a later run (up to 5 attempts), whatever the other listeners did. A message is done only
     *  when no listener failed on it. */
    onMessage(
      fn: (message: MailboxMessage) => MailboxListenerResult | Promise<MailboxListenerResult>
    ): void
    /** True when core inbound mail (migration 608) will post this message itself: a person's
     *  reply to one of this environment's core emails while inbound mail is on, live and posting
     *  replies on this mailbox. An extension that would also file it leaves it to core. Absent
     *  on an API older than inbound mail. */
    coreTakesReply?(message: MailboxMessage): Promise<boolean>
  }
  /** The daily operations report (Health → Daily report). Optional: older APIs do not offer it. */
  opsReport?: {
    /** Add a section of numbers to every daily report (e.g. business volume). `build` gets the
     *  report window and returns rows; each row also becomes a KPI `<key>.<row key>` that trends
     *  and Compare chart. A throwing build leaves the section out of that day's report. */
    registerSection(
      key: string,
      title: string,
      build: (win: { day: string; start: Date; end: Date; tz: string }) => Promise<
        Array<{
          key?: string
          label: string
          value: number
          unit?: 'ms' | 'usd' | 'count' | 'pct'
          week_avg?: number | null
          note?: string
          better?: 'up' | 'down' | null
        }>
      >
    ): void
  }
  /** Environment refresh (Environments → Runbooks → Refresh an environment). Optional: older
   *  APIs do not offer it. */
  environments?: {
    /** Something every refresh TARGET keeps (put back after the source's copy lands). */
    registerKeep(entry: import('./environments.js').EnvKeepEntryInput): void
    /** The environments this extension refreshes, the allowed directions and its runbooks. */
    registerRefresh(decl: import('./environments.js').EnvRefreshDecl): void
  }
  /** Partner hosts (Partner workspaces → Hosts): an internet-facing host name on which only
   *  listed routes answer. Optional: older APIs do not offer it. Partner accounts themselves
   *  (who they are, their second factor, their password) are core's: the old extension account
   *  hooks (registerAccountCheck, registerSecondFactor, registerAccountLister, startSetupSession,
   *  setPassword) are gone. */
  partnerHosts?: {
    /** Path prefixes this extension serves on EVERY configured partner host (a prefix ending in
     *  '/' matches anything under it). Sockets and GraphQL never answer there, listed or not.
     *  A no-op when no partner host is configured. */
    allowRoutes(prefixes: string[]): void
    /** Forget the cached account verdict for this person (this process), so a disable or a newly
     *  set-up factor applies on their next request. */
    accountChanged(userId: string): void
    /** End every session and phone of a partner account on every replica (the core revoke
     *  path), e.g. after a staff factor reset or a disable. Resolves to how many ended; throws
     *  a coded error for an account that is not a partner account (NOT_A_PARTNER_ACCOUNT,
     *  PARTNER_CHECK_FAILED). */
    endSessions(userId: string): Promise<number>
    /** Stream a stored file (nivaro_files id) on `reply` as an ATTACHMENT, with the core serving
     *  safety (validated type, nosniff, sandboxing CSP). For partner-host routes, which never
     *  reach /api/files: NO reader check is made here — judge access first. A missing file or a
     *  help-video file answers 404 {error:'Not found'}. `filename` overrides the download name.
     *  Register the route with `compress: false` (a range/stream route). Resolves to the reply. */
    sendFile(reply: unknown, fileId: string, opts?: { filename?: string | null }): Promise<unknown>
    /** Store an upload through the core files service (type from the name and bytes, the core
     *  content check, storage limits) with a partner account ('active' or 'pending') as the
     *  uploader. `maxBytes` = this route's size limit (default 50 MB). Throws a coded error with
     *  `statusCode`: NOT_A_PARTNER_ACCOUNT 403, PARTNER_CHECK_FAILED 503, FILE_TOO_LARGE 413,
     *  FILE_REFUSED 400. The file is used nowhere yet: it reads only for its uploader and
     *  administrators until something the extension owns links it. */
    storeFile(
      input: { buffer: Buffer; filename: string; mime?: string | null; maxBytes?: number },
      uploaderUserId: string
    ): Promise<{ id: string; name: string; size: number }>
  }
  /** Partner workspaces: share a record with a partner organisation from code. Optional: older
   *  APIs, and installs without partner workspaces, do not offer it. A share made here is a
   *  'code' share (reference `ext:<extension id>`): it shows as code-made, can be removed only
   *  from code (`unshare`), and never touches access a record's sharing field gives. The
   *  organisation is named by its linked item (the row of the workspace's organisation
   *  collection). Both throw a coded refusal (NOT_FOUND when the organisation, the collection's
   *  partner view or the record is missing, INVALID for a bad `may`). */
  partners?: {
    share(input: {
      collection: string
      item: string
      /** The linked item (id) of the organisation. */
      orgItem: string
      /** The partner workspace id. Required when the same linked item is an organisation in more
       *  than one partner workspace (else the call is refused, INVALID). */
      workspace?: string
      /** Default 'read'. */
      may?: 'read' | 'reply' | 'edit'
      /** true = the organisation is not told (no share_added notification), e.g. when the
       *  extension sends its own notice or backfills old shares. Default false: a NEW share
       *  tells the organisation. */
      quiet?: boolean
    }): Promise<{ id: number }>
    /** Removes this extension's kind of share ('code' source) of the record from the organisation;
     *  answers how many rows went. */
    unshare(input: {
      collection: string
      item: string
      orgItem: string
      workspace?: string
    }): Promise<number>
    /** Tells the partner event streams (GET /api/partner/events) that a record changed, for a
     *  change the partner's view of the record does not show as a field — e.g. a staff action
     *  stored in another table (a round, an answer, a file, an outcome). Puts one
     *  `record_changed` (`{kind, collection, id}`, no field names) on the partner bus, relayed
     *  to every API replica; each stream sends it only when its organisation's level on the
     *  record at send time (the partner wall) is at least `minMay`. Touches with the same input
     *  within about a second are sent as one event, at the end of that second (and answer the
     *  same count without a new read). Answers how many active organisations may see the record
     *  now at `minMay` or above (0 = none, no partner view, unknown record or organisation, no
     *  partner tables: nothing is sent). Never throws (logs and answers 0). Optional: older APIs
     *  do not offer it. */
    touch?(input: {
      collection: string
      item: string
      /** Only this partner workspace's streams. */
      workspace?: string
      /** Only the organisation linked to this item (resolved like share / unshare; name
       *  `workspace` when the item is an organisation in more than one workspace). Use it when
       *  the record belongs to one organisation: an older share another organisation still
       *  holds (e.g. after the record moved to a new organisation) then hears nothing. */
      orgItem?: string
      /** Only organisations whose level on the record is at least this. Default 'read'. */
      minMay?: 'read' | 'reply' | 'edit'
    }): Promise<number>
    /** Tells an organisation's people (active members only) with the extension's own words:
     *  a notification in their partner bell (category 'partner', source kind
     *  `partner:<kind>`) and a live 'notification' event. Answers how many people were told.
     *  `userId` = only that active member of the organisation. With `collection` + `item`, each
     *  person is told only when their organisation may see that record now at `minMay` or above
     *  (default 'read'): the wall is judged per member. The text is stored AS GIVEN, so the
     *  EXTENSION owns its content: put nothing in `subject` / `message` that the organisation
     *  may not read (no staff notes, no other organisation's data). `subject` is at most 200
     *  and `message` at most 1000 characters (longer = INVALID), plain text. `path` is the link
     *  on the partner host (`/^\/[A-Za-z0-9/_\-.#?=&%]{0,200}$/`, no `//`; default
     *  `/records/<collection>/<item>` when a record is named, else no link). Bad input
     *  (kind, text, path, workspace, a `collection` without an `item`, an unknown or ambiguous
     *  organisation) = INVALID; delivery failures answer 0 and are logged. Optional: older APIs
     *  do not offer it. */
    notify?(input: {
      orgItem: string
      workspace?: string
      userId?: string
      collection?: string
      item?: string
      minMay?: 'read' | 'reply' | 'edit'
      /** /^[a-z][a-z0-9_]{0,31}$/ */
      kind: string
      subject: string
      message: string
      path?: string
    }): Promise<number>
    /** The partner comment threads on `items` (at most 500, else INVALID) of `collection`, oldest
     *  first, keyed by the item as asked (an item with no comment has no key). Without `orgItem`
     *  every organisation's thread (of `workspace`, or of every partner workspace) is read, each
     *  row naming its organisation's linked item; with it, that organisation's only. `text` is
     *  plain (tags removed, entities decoded). `fromPartner` = the author is a person of that
     *  organisation (else staff). `replyTo` = the comment this one answers, else null (null for
     *  every comment when the database is behind migration 605). Optional: older APIs do not
     *  offer it. */
    comments?(input: {
      collection: string
      items: string[]
      orgItem?: string
      workspace?: string
    }): Promise<
      Map<
        string,
        Array<{
          id: string
          orgItem: string
          userId: string | null
          fromPartner: boolean
          text: string
          replyTo: string | null
          createdAt: string
          updatedAt: string | null
        }>
      >
    >
    /** STAFF: a comment in the thread of the organisation linked to `orgItem` on a record (the
     *  organisation must see it now). `text` is plain (at most 10000; core escapes it); `by` is
     *  an active staff person (never a partner account, else NOT_ALLOWED). `replyTo` must be a
     *  comment of the same thread (else INVALID; BUSY when the database is behind migration
     *  605). With `firstReplyOnly` the parent comment's row is locked and an existing staff reply
     *  to it makes this call a no-op answering that reply with `created: false`: two concurrent
     *  answers make one comment. A new comment tells the organisation (comment_reply, fixed
     *  text) unless `quiet`, refreshes the organisation's streams, and does NOT fire
     *  `comments.onCreated` (the caller knows what it wrote). */
    comment?(input: {
      collection: string
      item: string
      orgItem: string
      workspace?: string
      text: string
      by: string
      replyTo?: string
      firstReplyOnly?: boolean
      quiet?: boolean
    }): Promise<{ id: string; created: boolean }>
    /** STAFF: changes the text of a staff comment in an organisation's thread (`text` plain, at
     *  most 10000). The old text is kept as a version (the comment's history). A comment that is
     *  not in an organisation's thread, was written by a person of the organisation, or is
     *  deleted = NOT_FOUND. Quiet: nobody is told. */
    editComment?(input: { id: string; text: string; by: string }): Promise<void>
    /** Shares a file with the organisation linked to `orgItem` on a record. `as: 'code'`
     *  (default) is an extension share, removable only by `unshareFile`; `as: 'partner_upload'`
     *  records a file the organisation's own person uploaded (`by` = that active member, else
     *  NOT_ALLOWED) so their organisation can list and open it. An existing identical share
     *  answers `created: false`. Quiet: nobody is told. */
    shareFile?(input: {
      collection: string
      item: string
      fileId: string
      orgItem: string
      workspace?: string
      as?: 'code' | 'partner_upload'
      by?: string | null
    }): Promise<{ id: number; created: boolean }>
    /** Removes the extension ('code') file shares of a record from the organisation linked to
     *  `orgItem` (every file, or only `fileId`); answers how many went. Staff shares and
     *  organisation uploads are never touched. */
    unshareFile?(input: {
      collection: string
      item: string
      orgItem: string
      workspace?: string
      fileId?: string
    }): Promise<number>
    /** The file shares of a record (all sources), optionally of one organisation only
     *  (`orgItem`; a share for every organisation has `orgItem: null`). */
    fileShares?(input: {
      collection: string
      item: string
      orgItem?: string
      workspace?: string
    }): Promise<Array<{ id: number; fileId: string; orgItem: string | null; source: string }>>
    /** The partner caller of a request to this extension's own route on a partner host (a
     *  prefix opened with partnerHosts.allowRoutes; the route already ran authentication): an
     *  active member of an active organisation of the workspace the host pins. Counts the same
     *  per-user limit as the core partner API (once per request, however often it is asked).
     *  Throws a coded error (`code`, `statusCode`): PARTNER_SETUP_INCOMPLETE 403 for a
     *  setup-only session on a partner host (send the person to set-up), NOT_FOUND 404 for
     *  anything else that is not a partner caller (an internal host, staff, another workspace,
     *  a pending or disabled person), RATE_LIMITED 429, BUSY 503 (Redis or the partner settings
     *  cannot be read). Optional: older APIs do not offer it. */
    caller?(req: unknown): Promise<{
      userId: string
      orgId: string
      /** The organisation's linked item (its row of the organisation collection). */
      orgItem: string
      workspaceId: string
      isOrgAdmin: boolean
    }>
    /** Which of `items` (at most 500, else INVALID) the partner's organisation may see now in
     *  `collection` — the view's sharing field, or an unexpired manual or code share; own child
     *  rows — with the effective level, in one query. Keyed by the item as asked. The person
     *  (`caller` from caller(), or `userId`) must be an active partner member (NOT_FOUND
     *  otherwise). A collection without a partner view = an empty map. Optional: older APIs do
     *  not offer it. */
    visible?(
      input: ({ caller: { userId: string; orgId?: string } } | { userId: string }) & {
        collection: string
        items: string[]
      }
    ): Promise<Map<string, 'read' | 'reply' | 'edit'>>
    /** The people of the organisation linked to `orgItem`, oldest first (`status` is the
     *  person's own; an organisation that is off refuses everyone). Unknown organisation = [].
     *  `workspace` is required when the linked item is an organisation in more than one
     *  partner workspace (else INVALID). Optional: older APIs do not offer it. */
    members?(input: { orgItem: string; workspace?: string }): Promise<
      Array<{
        userId: string
        email: string
        firstName: string | null
        lastName: string | null
        status: 'active' | 'pending' | 'disabled'
        isOrgAdmin: boolean
      }>
    >
    /** STAFF (check your own staff permission first; `by` is that staff person, never a partner
     *  account = NOT_ALLOWED): the organisation linked to `orgItem`, made when there is none
     *  (the linked record must exist, NOT_FOUND; `emailDomains` like acme.com). An existing one
     *  is answered unchanged. Without `workspace`: an organisation already linked in exactly
     *  one partner workspace, else the one workspace whose organisation collection has the
     *  row, else the only partner workspace; anything else is INVALID. Optional: older APIs do
     *  not offer it. */
    ensureOrg?(input: {
      orgItem: string
      workspace?: string
      name: string
      emailDomains?: string[]
      by: string
    }): Promise<{ orgId: string; created: boolean }>
    /** STAFF: the organisation's invitations, newest first (never the code or its hash).
     *  Unknown organisation = []. Optional: older APIs do not offer it. */
    invites?(input: { orgItem: string; workspace?: string }): Promise<
      Array<{
        id: number
        email: string
        status: 'open' | 'waiting_for_staff' | 'used' | 'revoked' | 'expired'
        expiresAt: string | null
        createdAt: string | null
        invitedBy: string | null
      }>
    >
    /** STAFF: invite `email` into the organisation (core mails the link; an address that
     *  already has an account is not sent and answers `existingAccount: true`). Unknown
     *  organisation = NOT_FOUND; core's own refusals keep their code and words
     *  (PARTNER_NO_ACTIVE_HOST 409, PARTNER_MAIL_NOT_CONFIGURED 503, ...). Optional: older APIs
     *  do not offer it. */
    invite?(input: {
      orgItem: string
      workspace?: string
      email: string
      by: string
    }): Promise<{ inviteId: number; needsStaffApproval: boolean; existingAccount?: true }>
    /** STAFF: let an invitation that waits for staff through (a fresh code, sent now). Unknown
     *  invitation = NOT_FOUND; PARTNER_INVITE_NOT_WAITING 409, PARTNER_INVITE_EXISTING_ACCOUNT
     *  409. Optional: older APIs do not offer it. */
    approveInvite?(input: { id: number; by: string }): Promise<void>
    /** STAFF: withdraw an invitation. Unknown = NOT_FOUND; PARTNER_INVITE_USED 409. Optional:
     *  older APIs do not offer it. */
    revokeInvite?(input: { id: number; by: string }): Promise<void>
    /** STAFF: turn a partner person off (every session ends, their pending invitations are
     *  revoked) or on. Not a partner person = NOT_FOUND; PARTNER_SESSIONS_NOT_ENDED 503 = saved,
     *  some sessions end on their next request. Optional: older APIs do not offer it. */
    setMemberStatus?(input: {
      userId: string
      status: 'active' | 'disabled'
      by: string
    }): Promise<void>
    /** STAFF: make a partner person their organisation's admin, or not (taking it away revokes
     *  the invitations they issued). Not a partner person = NOT_FOUND. Optional: older APIs do
     *  not offer it. */
    setOrgAdmin?(input: { userId: string; isOrgAdmin: boolean; by: string }): Promise<void>
    /** STAFF: reset a partner person's lost second factor (24 h to set up a new one; every
     *  session ends). Not a partner person = NOT_FOUND. Optional: older APIs do not offer it. */
    resetFactor?(input: { userId: string; by: string }): Promise<void>
    /** Who staff a partner organisation may see online and chat with (partner chat), besides
     *  admins switched "Visible to <partners>" and the organisation's team-room staff. `fn` gets
     *  the organisation's linked item and its partner workspace id and answers staff user ids
     *  (partner, machine and inactive accounts are dropped by core). Called at most once a minute
     *  per organisation (cached per access stamp; concurrent asks share one call); 5 s budget; a
     *  throw or a timeout counts as nobody and marks the answer incomplete (nobody is removed
     *  from rooms on it), so THROW on a failed read rather than answer a narrowed set. At the
     *  timeout `opts.signal` aborts: stop starting new work (throwing is best; whatever a call
     *  answers after the abort counts as incomplete). A call still running after its timeout is
     *  the only call for that organisation until it settles. One function per extension (a
     *  second call replaces the first). Optional: older APIs do not offer it. */
    registerReachable?(
      fn: (orgItem: string, workspace: string, opts?: { signal?: AbortSignal }) => Promise<string[]>
    ): void
    /** Extra figures on an organisation's Team insights page, about that organisation only.
     *  3 s budget; a throw shows nothing. Keys are deduped across extensions (first wins), at
     *  most 12 rows in all. One function per extension (a second call replaces the first).
     *  Optional: older APIs do not offer it. */
    registerInsightMetrics?(
      fn: (
        orgItem: string,
        workspace: string,
        window: { from: Date; to: Date }
      ) => Promise<
        Array<{
          key: string
          label: string
          value: number | null
          unit?: 'count' | 'hours' | 'percent'
        }>
      >
    ): void
    /** Plain words for the extension's own activity actions on the admin partner trail (keys =
     *  the actions as the extension logs them, e.g. `vendor-portal-view`; values = what the
     *  person did, said after their name, `{record}` = the record, e.g. "opened {record}"). At
     *  most 100 labels; a second call replaces the first. Optional: older APIs do not offer it. */
    registerTrailLabels?(labels: Record<string, string>): void
  }
  /** Who holds what in the pipelines. Optional: older APIs do not offer it. */
  pipelines?: {
    /** Record ids of `collection` whose CURRENT step `userId` owns — the My
     *  Work / queue "mine" answer (owner groups, manual owners, teams,
     *  delegation). Seconds on a cold call; cached a minute per person and
     *  cleared when owners change. */
    ownedItemIds(userId: string, collection: string): Promise<string[]>
  }
  /** The role's read access for an extension's own raw-SQL read model.
   *  Optional: older APIs do not offer it. */
  access?: {
    /** `user` is the request's `req.user`. `allowed`: the role reads the
     *  collection at all. `apply(qb, alias)`: adds the role's row filter for
     *  rows of the collection under `alias`. User Scopes are not included.
     *  Admins: allowed, nothing applied. */
    readFilter(
      user: unknown,
      collection: string
    ): Promise<{ allowed: boolean; apply(qb: Knex.QueryBuilder, alias: string): void }>
  }
  /** Checked-in rows of a configuration collection, applied by a task —
   *  never at boot — with a drift report as its dry run. */
  seeds: { register(def: ConfigSeedDef): void }
  /** A versioned schema change the extension owns, run at load under the
   *  migration lock and recorded once per database (#826). */
  schema: { step(id: string, def: Omit<SchemaStepDef, 'id'>): void }
  /** Help videos (#1514): page keys for the Videos button, starter videos
   *  shipped with the extension, and screens to show them on. */
  helpVideos: {
    /** Name a page key (and its label) in the page registry authors pick from. */
    declarePage(def: HelpVideoPageDecl): void
    /** A package of starter videos, imported once per database as drafts. */
    registerStarter(def: HelpVideoStarterDef): void
    /** More screens for one starter video (by its id in a registered package),
     *  added when it is imported. */
    addContexts(videoId: string, contexts: HelpVideoContextDecl[]): void
  }
  chain: {
    /** Start a chain for one feed event (e.g. one shipment) and run fn inside it. */
    begin<T>(root: { source: string; ref: string }, fn: () => Promise<T>): Promise<T>
    /** The chain currently open, or null. */
    current(): { chain_id: string; parent: string | null } | null
    /** chain_id/chain_parent for an insert into a core table (probe-aware).
     *  A table outside ChainTable yields {}. */
    fields(
      table: ChainTable | (string & {}),
      opts?: { parent?: string | null }
    ): Promise<Record<string, string | null>>
  }
  integrations: {
    /** Declare an outbound obligation kind. Core owns the ledger and the
     *  sweep; the extension owns the sends. */
    registerObligationKind(def: ObligationKindDef): void
    /** Open an obligation for a decision point in the extension's own code.
     *  Null when no registered kind claims the context. */
    openObligation(
      ctx: ObligationTriggerContext,
      opts: { trigger: ObligationTrigger; trigger_ref?: string | null; due_at?: Date }
    ): Promise<number | null>
    /** Close an obligation with its outcome. A null id is a no-op. */
    resolveObligation(id: number | null, patch: ObligationResolvePatch): Promise<void>
    /** A signal on the Integrations console's Firefight list. */
    registerSignal(def: IntegrationSignal): void
    /** An action a signal row may offer (kind 'extension', id = def.id). */
    registerSignalAction(def: SignalActionHandler): void
    /** An event source on the Integrations console's Events feed. */
    registerEventSource(def: EventSourceDef): void
    /** A downstream node on the Traffic Map for the partner calls it matches (#1114). */
    registerTrafficNode(def: TrafficNodeDef): void
    /** Partner rules that turn a failed call into one plain sentence + a Fix it target; they run
     *  before the core rules. Optional: an older core has no such member. */
    registerErrorExplainers?(rules: IntegrationErrorRule[]): void
    /**
     * A partner call the extension makes itself: ask first whether it must wait. Non-null =
     * an earlier send of the same push (same record, API, endpoint) has no answer yet (`stale`
     * false: still in flight; true: the partner may already have it — an administrator marks it
     * on the ERP tab), or `checkFailed`: the earlier sends could not be read (an order-creating
     * send should wait then). `reason` is the sentence for the person. Optional: an older core
     * has no such member.
     */
    holdSend?(opts: {
      collection: string
      item: string | number
      api: string | number
      endpointPath: string
      moveLabel?: string | null
      /** Which push this is: only an unanswered send of the same push key holds it. Absent =
       *  held by every send to the endpoint (an older core ignores it the same way). */
      pushKey?: string | null
    }): Promise<{ reason: string; stale: boolean | null; checkFailed: boolean } | null>
    /**
     * Write the submission row BEFORE the call (status `sending`, answer_by = now + `timeoutMs`
     * + a margin), so a process that stops mid-call leaves it `sending` rather than nothing.
     * The request is stored as core stores it (body secrets as placeholders, secret_paths).
     * Null = not written (unknown API, a database error): record the outcome the old way.
     * Optional: an older core has no such member.
     */
    beginSend?(opts: {
      collection: string
      item: string | number
      api: string | number
      endpointPath: string
      body: Record<string, unknown>
      timeoutMs: number
      blocking?: boolean
      /** Stored with the row (see holdSend's pushKey). */
      pushKey?: string | null
      requestedBy?: string | null
      requestedVia?: string | null
    }): Promise<number | null>
    /** The answer, written onto the row beginSend wrote. False = not written (it stays
     *  `sending`). Optional: an older core has no such member. */
    finishSend?(
      id: number,
      outcome: {
        collection: string
        item: string | number
        api: string | number
        status: 'pending' | 'accepted' | 'failed'
        error: string | null
        response?: unknown
        httpStatus?: number | null
        externalRef?: string | null
        source?: string
      }
    ): Promise<boolean>
  }
  traffic: {
    /** A Traffic Map lens: node badges + an inspector panel from data `read` returns (#2229). */
    registerLens(def: TrafficLensDef): void
  }
  integrity: {
    /** A Data Integrity check the sweep, the record banner and Fix run. */
    registerCheck(check: IntegrityCheck): void
  }
  links: {
    /** The headless frontend's base URL + route map (Settings wins). */
    register(reg: LinkRegistration): void
  }
  mail: {
    /** An email type for the admin mail harness. */
    registerType(def: MailTypeDef): void
    /** Dry-run an active flow with a payload; what its mail op would send. */
    renderViaFlow(
      flowName: string,
      payload: Record<string, unknown>
    ): Promise<{ to: string; subject: string; html: string } | null>
    /** Render a named Liquid mail template (core or extension root). */
    renderTemplate(name: string, data: Record<string, unknown>): Promise<string>
    /**
     * Send one email to typed addresses (a vendor, a shared mailbox) through core mail: the
     * platform sender, branded chrome, bounce + inactive-person + test-mode rules (CC included),
     * one mail-log row linked to `collection`/`item`. Never deferred to a daily summary and never
     * retried automatically. Answers `{ok:false, error}` instead of throwing when the mail did not
     * go out. Optional: an older core has no such member.
     */
    send?(opts: ExtensionMailSendOptions): Promise<ExtensionMailSendResult>
  }
  flows: {
    /** A custom operation type: parsed options, current flow data, context. */
    registerOperation(op: FlowOpRegistration): void
    /** A custom trigger type; `flows.emit(type, payload)` fires it. */
    registerTrigger(trigger: FlowTriggerRegistration): void
    /** Fire every active flow on this trigger type. Fire-and-forget. */
    emit(triggerType: string, payload: Record<string, unknown>): void
  }
  /** Tools the AI chat bot may call, run as the asking user. */
  chatBot: { registerTool(def: BotToolDef): void }
  /** MCP tools (#2465): the hosted /api/mcp endpoint lists them by name and
   *  the npm server reaches them through `call_instance_tool`. The handler
   *  runs AS the MCP client's user. Optional — an older API does not provide it. */
  mcp?: ExtensionMcpMembers
  /** Ask AI tools (#2735): offered to Ask AI while it answers, run AS the
   *  asker. An answer that used one stays the asker's unless the tool is
   *  read-only AND declared replayable. Optional — an older API does not provide it. */
  ai?: ExtensionAiMembers
  /** Live usage figures of the caller's instance/tenant (GET /api/usage/live's answer).
   *  `maxAgeMs` accepts a cached answer up to that old even after writes (default: the
   *  route's own few-second freshness). Optional — an older API does not provide it. */
  usage?: { read(opts?: { maxAgeMs?: number }): Promise<ExtensionLiveUsage> }
  /** Stored rollups after a raw write (`database(...).update`, a procedure): recompute every
   *  stored rollup ON `collection` for these record ids — what the items service's hooks
   *  would have done. Answers how many records were recomputed. Optional — an older API
   *  does not provide it. */
  rollups?: { recalc(collection: string, ids: Array<string | number>): Promise<number> }
  /** Which app the current request or job serves (Nivaro Hub shared deployments, Nivaro Cloud).
   *  One process of a shared deployment serves many apps — often copies of each other, with the
   *  same record and user ids — and `register()` runs once for all of them. A module-level cache,
   *  memo, guard or in-flight promise must therefore keep each app's entries apart: put `key()`
   *  into the cache key, or keep one slot per key. Optional — an older API does not provide it. */
  apps?: ExtensionAppsMembers
  /** Auth middleware — use as Fastify `onRequest` / `preHandler` handlers. */
  auth: {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
    requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
    requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
    /** Is this person an administrator right now (active, not redacted, admin role — the same
     *  judgement requireAdmin makes for a request)? For work that acts later on someone's
     *  earlier say-so (a scheduled publish). Optional: an older API does not provide it. */
    isActiveAdmin?: (userId: string | null | undefined) => Promise<boolean>
    /** Called after a person signs in through single sign-on (primary or additional OpenID
     *  provider, a Hub sign-in, SAML) — once the session is made, and for a sign-in that waited
     *  for its TOTP code, once the code is accepted. `email` is what the identity provider's
     *  token said (the `email` claim, else `upn`), which can differ from the account's stored
     *  email. Password and emailed-code sign-ins are not announced. Fire-and-forget: listeners
     *  run off the request on the background pool, one at a time, each cut off after 30 s; a
     *  throw or a hang is logged and never delays or fails the sign-in. Optional: an older API
     *  does not provide it. */
    onSignIn?: (fn: (event: SignInEvent) => void | Promise<void>) => void
  }
  /** Cloud-only context — populated when Nivaro Cloud (isNivaroCloud) is on. */
  cloud?: {
    /** Immutable tenant UUID for the current request; undefined outside one. */
    getTenantId(): string | undefined
    /** Tenant slug for the current request; undefined outside one. */
    getTenantSlug(): string | undefined
    /** Knex client connected to the Nivaro Cloud meta database. */
    metaDb: Knex
  }
}

/** `ctx.apps` — the app a request or job serves (see ExtensionContext.apps). */
export interface ExtensionAppsMembers {
  /** The current app's key: '' self-hosted (one app, so nothing changes there) and outside any
   *  app; the tenant id inside a request or job of a multi-tenant deployment. */
  key(): string
  /** Whether this process serves many apps (Nivaro Cloud, or a Hub shared deployment). */
  many(): boolean
  /** The current app's own origin (`https://host[:port]`) on a multi-tenant deployment — the
   *  verified origin of the request, or the one a per-app job runs with; null self-hosted, outside
   *  any app, or when the deployment lists none. For links an app sends (mail, redirects). */
  origin(): string | null
  /** Registers a container whose entries name the app — a Map / Set whose string keys carry
   *  `key()` between separators (`<app>|…`, `<app>\u0000…`), or a store with its own
   *  `forgetApp(appKey)` — so the core drops that app's entries when the app leaves this process
   *  (unplaced or moved away) and a later return starts clean. Answers the container. */
  registerKeyed<T extends Map<unknown, unknown> | Set<unknown> | ExtensionForgetsApp>(
    container: T
  ): T
}

/** A store that drops one app's entries itself (`ctx.apps.registerKeyed`). */
export interface ExtensionForgetsApp {
  forgetApp(appKey: string): number
}

export interface ExtensionSettingDeclInput {
  key: string
  label: string
  type?: 'string' | 'number' | 'boolean' | 'secret'
  description?: string
  default?: string
  /** Legacy spelling of `type: 'secret'`. */
  secret?: boolean
  /** What production is expected to hold; the readiness scorecard warns
   *  when the live value differs. */
  production_expect?: string
  /** Refuse a value with a message (null = fine). */
  validate?: (value: ExtensionSettingValue) => string | null | Promise<string | null>
  /** Applied the moment a value is saved (no restart, no cache wait). */
  on_change?: (value: ExtensionSettingValue) => void | Promise<void>
}

/** A declared setting as the admin API serves it (types normalised,
 *  handlers reduced to flags). */
export interface ExtensionSettingDecl {
  key: string
  label: string
  type: 'string' | 'number' | 'boolean' | 'secret'
  description?: string
  default?: string
  production_expect?: string
  has_validate?: boolean
  has_on_change?: boolean
}

/** An environment variable the extension reads. A missing REQUIRED one fails
 *  /api/preflight and the readiness scorecard by name; values are never
 *  reported. */
export interface ExtensionEnvDecl {
  name: string
  required?: boolean
  description?: string
  /** A credential: the registry says only whether it is set. */
  secret?: boolean
}

/**
 * A long, multi-step operator script the admin Runbooks console runs as a
 * detached process and watches (#720). A `local` runbook runs on the machine
 * serving the console (local development only); a `host` runbook is queued
 * from any instance and run by the host agent (`pnpm runbook:agent`) on the
 * machine that checked in for it. The script is started with
 * `npx tsx <script> <args> --events` (or `command`) from the api directory
 * and reports through `@@steps [names]` / `@@event {step, status, secs?,
 * lines?}` lines and a final `### DONE …` or `### FAILED at <step>: …`.
 */
export interface ExtensionRunbookDecl {
  /** Slug, unique within the extension. */
  key: string
  label: string
  description?: string
  /** Path relative to the api directory, inside this extension's folder.
   *  Required unless `command` is given. */
  script?: string
  /** Where the run executes: `local` (default) = the API's own machine,
   *  local development only; `host` = queued, run by the host agent. */
  runs_on?: 'local' | 'host'
  /** argv run from the api directory instead of `npx tsx <script>` (e.g.
   *  `['bash', 'extensions/<id>/scripts/job.sh', 'staging']`). The first
   *  element is bash, sh, node, npx or tsx; one element names a file inside
   *  this extension's folder. `--events` is not appended. */
  command?: string[]
  /** The phases the run reports (`@@event` step keys), in order — the
   *  console draws the track before any event arrives and offers
   *  "start from phase" (passed through `resume_flag`). */
  phases?: Array<{ key: string; label: string }>
  /** Host runbooks: directories (relative to the repository root, no `..`)
   *  holding past runs of the same job started OUTSIDE the console (a
   *  nightly cron), one sub-directory per run. The host agent reads their
   *  phase timings into the console's estimates: a `summary.txt` with
   *  `=== <n>-<phase> END … exit=0 elapsed=<m>m<s>s ===` lines, and per
   *  phase a `<n>-<phase>.log` whose `─── <step> done in <m>m<ss>s ───` lines
   *  are that phase's sub-steps. A run directory holding a
   *  `.nivaro-runbook-run` file was started by the console and is skipped
   *  (the queue already timed it). */
  history_dirs?: Array<{ path: string; mode: 'dry' | 'go' }>
  /** Arguments of the dry run — the report the console demands first. */
  dry_args: string[]
  /** Arguments of the real run. */
  go_args: string[]
  /** The flag that resumes at a step (`--from`); absent = no resume. */
  resume_flag?: string
  /** Environment variable the operator points at a target (DB_DATABASE). */
  target_env?: string
  /** Targets refused outright (production is run by hand). */
  refuse_targets?: string[]
  /** A real run needs no finished dry run first. Only for runbooks that
   *  write nothing to their target (a read-only check), never a rebuild. */
  skip_dry_gate?: boolean
}

/** The default export of an extension's entry module. */
export interface ExtensionDefinition {
  id: string
  register(ctx: ExtensionContext): void | Promise<void>
  /** Permission scopes: what this extension touches — a declared manifest
   *  shown before enabling, not an enforcement boundary. */
  scopes?: string[]
  /** Extension ids that must load FIRST. */
  requires?: string[]
  /** Command-palette entries served to the admin palette. */
  palette?: Array<{ label: string; path: string }>
  /** Admin-editable settings, stored in nivaro_extension_settings. */
  settings?: ExtensionSettingDeclInput[]
  /** Freeform declared capabilities ('routes', 'cron', 'hooks', …). */
  capabilities?: string[]
  /** Quick self-check surfaced on the Extensions page. */
  healthCheck?(): Promise<{ ok: boolean; note?: string }>
  /** The environment variables this extension reads. */
  env?: ExtensionEnvDecl[]
  /** Operator runbooks the admin Runbooks console runs (#720). */
  runbooks?: ExtensionRunbookDecl[]
  /** Staging quality checks: path of the checks module (a QualityCheckModule),
   *  relative to the API root, e.g. 'extensions/my-ext/scripts/quality/index.ts'. */
  quality_checks?: string
  /** Key of this extension's own host runbook that re-runs its quality checks
   *  (declared in `runbooks` with runs_on 'host' and skip_dry_gate). The
   *  quality console's Re-run button queues exactly this runbook. */
  quality_rerun?: string
  /** Which build this is (a commit sha, a release id), shown on GET
   *  /api/extensions so a deploy can check the expected build is mounted.
   *  Omit it to use the `.release-sha` file beside the extension (#1089). */
  build?: string
  /** Safe to run on a Nivaro Hub shared deployment, where ONE process serves many apps:
   *  `register()` runs once and every route, hook and job then serves every app. Set it only
   *  when no module-level state (cache, memo, guard, in-flight promise) can carry one app's data
   *  into another — key such state on the app (`ctx.apps`) or keep none. A shared
   *  deployment refuses a listed extension without it (readiness `shared-extensions` fails
   *  naming it). Self-hosted and Nivaro Cloud ignore it. An extension that keys its state on
   *  `ctx.apps` declares it only while `coreProvidesApps()` is true (a getter), so an older core
   *  that has no `ctx.apps` refuses it on a shared deployment instead of serving every app from
   *  one slot. */
  shared?: true
}

/** Record aspects a live notice may name (`ctx.realtime.announceAspect`). Twin of the API's
 *  RECORD_ASPECTS (api/src/services/record-events.ts) — a test there compares the two. */
export type RecordAspectName =
  | '$state'
  | '$addendums'
  | '$comments'
  | '$tasks'
  | '$integrations'
  | '$lock'
  | '$files'
  | '$sla'
  | '$related'
  | '$owners'
  | '$approvals'
  | '$picker'
  | '$cells'
  | '$scheduled'
  | '$alerts'
  | '$support'
  | '$proposals'
  | '$attributes'

/** What a mailbox listener answers: nothing (took it, succeeded) or `'skipped'` (not mine). */
export type MailboxListenerResult = void | 'skipped'

/** One address on a mailbox message. */
export interface MailboxAddress {
  name: string | null
  address: string
}

/** A file attached to a mailbox message (inline images are left out). */
export interface MailboxAttachment {
  name: string
  contentType: string
  size: number
  content: Buffer
}

/** A new message in a connected mailbox (`ctx.mailboxes.onMessage`). */
export interface MailboxMessage {
  /** The Graph message id. */
  id: string
  /** The RFC 822 Message-ID (stable across copies), when Graph has one. */
  internetMessageId: string | null
  conversationId: string | null
  /** The connected mailbox it arrived in (lower-case). */
  mailbox: string
  subject: string
  from: MailboxAddress | null
  /** Graph's `sender` (who actually sent it; differs from `from` for send-on-behalf / delegates).
   *  A reply is believed only when it equals `from`. Absent on an API older than inbound mail. */
  sender?: MailboxAddress | null
  to: MailboxAddress[]
  cc: MailboxAddress[]
  /** ISO timestamp. */
  receivedAt: string
  /** The body as plain text (Graph's text rendering), at most 1 MB. */
  bodyText: string
  hasAttachments: boolean
  /** The attached files (not inline images, not attached Outlook items), each at most 25 MB — a
   *  larger one is left out. Fetched once, on the first call. */
  attachments(): Promise<MailboxAttachment[]>
  /** The whole message as MIME (.eml bytes), at most 35 MB (null past it). */
  mime(): Promise<Buffer | null>
  /** The message's internet headers (Graph `internetMessageHeaders`: In-Reply-To, References,
   *  Auto-Submitted, Authentication-Results, …) in the order Graph lists them, each value at most
   *  8,000 characters, at most 500 headers. Fetched once, on the first call; far cheaper than
   *  `mime()`. Absent on an API older than inbound mail (migration 608). */
  headers?(): Promise<MailboxHeader[]>
}

/** One internet header of a mailbox message (`MailboxMessage.headers()`). */
export interface MailboxHeader {
  name: string
  value: string
}

/** A person just signed in through single sign-on (`ctx.auth.onSignIn`). */
export interface SignInEvent {
  /** The account that signed in (nivaro_users.id). */
  userId: string
  /** The identity provider token's email (`email` claim, else `upn`); null when it sent none. */
  email: string | null
  /** Which sign-in: the primary OpenID provider, an additional one, a Hub sign-in or SAML. */
  provider: 'primary' | 'additional' | 'hub' | 'saml'
}

/** A record comment just stored (`ctx.comments.onCreated`). */
export interface CommentCreatedEvent {
  /** The comment's id (nivaro_comments.id, a uuid). */
  id: string
  /** The record it is on. */
  collection: string
  item: string
  /** Set for a comment on one field (shown only to readers of that field); null = the record. */
  field: string | null
  /** As stored: what the person typed, or server-built HTML for a chat copy (see `source`). */
  text: string
  /** Who the comment is from. */
  author: string | null
  /** Who wrote it into the record (the signed-in person; today always the same as `author`). */
  writtenBy: string | null
  /** `comment` = written on the record; `chat-copy` = a person's own chat message they copied to
   *  Notes (a copy of someone else's message is never announced). `text` of a chat copy is HTML
   *  the server built with the message escaped; any other `text` is what a person typed — escape
   *  it before putting it into HTML. */
  source: 'comment' | 'chat-copy'
  /** Partner workspaces: the id of the partner organisation whose thread the comment is in; null
   *  = an internal comment. Absent on an API older than the vendor-portal cleanup (treat like
   *  null). For a comment a partner person wrote, `text` is the plain text they typed. */
  partnerOrgId?: string | null
  /** The linked item (its row of the workspace's organisation collection) of that organisation;
   *  null for an internal comment. Absent on an older API. */
  partnerOrgItem?: string | null
}
