import type { DocSection } from '../types.js'

export const userWorkflows: DocSection = {
  id: 'workflows-guide',
  label: 'Workflows',
  content: [
    { type: 'h1', id: 'workflows-guide', text: 'Workflows — State Machines' },
    {
      type: 'p',
      text: 'Workflows are state machines that control the lifecycle of items. Define states and transitions, bind to any collection, and track instance state with history.'
    },
    { type: 'h3', text: 'Core concepts' },
    {
      type: 'table',
      head: ['Term', 'Definition'],
      rows: [
        [
          'Template',
          'Blueprint: name, description, icon, states, transitions. Reusable across collections.'
        ],
        [
          'State',
          'A node: key (machine-readable slug), label, color, is_initial, is_terminal, lock_record.'
        ],
        [
          'Transition',
          'Edge between states. May require roles. from_state=null means "from any state."'
        ],
        [
          'Binding',
          'Attaches template to collection. Optional state_field syncs current state key to column.'
        ],
        [
          'Instance',
          'Per-record runtime: current_state, started_at, completed_at, transitioned_at.'
        ],
        [
          'History',
          'Immutable log: every transition, who executed it, timestamp, optional comment.'
        ]
      ]
    },
    { type: 'h3', text: 'Item editor integration (WorkflowPanel)' },
    {
      type: 'p',
      text: 'Every item edit page shows a WorkflowPanel above the form:'
    },
    {
      type: 'ul',
      items: [
        'No workflow bound: panel hidden.',
        'Bound but no instance: "Start Workflow" button.',
        'Active instance: current state badge + available transition buttons (filtered by user role).',
        'Click transition: confirm + optional comment form.',
        'History collapsible within panel.'
      ]
    },
    { type: 'h3', text: 'State settings' },
    {
      type: 'table',
      head: ['Setting', 'Effect'],
      rows: [
        ['is_initial', 'This state is the starting point when workflow is started.'],
        ['is_terminal', 'No transitions allowed out of this state (end of workflow).'],
        ['lock_record', 'When active, prevent editing item fields (read-only mode + amber badge).'],
        [
          'stage_visibility',
          'always | hide_unless_active | hide — controls stage progress track display. A `hide` step is also left out of the State column filter on lists and queues (unless a view already filters on it) — use it for retired steps.'
        ],
        ['sort', 'Display order in state picker and available-transitions list.']
      ]
    },
    { type: 'h3', text: 'Transition requirements' },
    {
      type: 'ul',
      items: [
        'from_state=null: transition available from ANY state (useful for "Reject" paths).',
        'required_roles: JSON array of role UUIDs that can execute this transition; empty = all authenticated users.',
        'condition_rules (optional): field conditions that must match to offer the transition.',
        'group_label: optional; transitions with same label render in a dropdown menu instead of individual buttons.',
        'Renaming a button label (the pencil on a route group in the pipeline editor, or POST /api/pipelines/:id/transitions/rename { from, to, dry_run? }) renames every route carrying it and rewrites what names the old label — registry bulk actions of kind transition, saved bulk recipes and flow conditions on transition_label — after listing them for confirmation. A name another button already uses is refused.',
        'requirements (optional): data-entry gates enforced at execute time (422 + a fill-in dialog). Type child_fields requires listed fields on every related child row (scalar inputs, m2o pickers for FK columns, m2m multi-selects writing junction rows); type record_fields collects fields on the transitioning record itself (text inputs, m2o pickers, m2m multi-selects, and upload controls for a file field or a many-to-many to files) — e.g. confirm an order number, or attach the signed quote, at submit time.',
        'optional_when (child_fields): waive a required field per row when a controlling field (a column or an m2m alias) holds one of a list of values — {"<field>": {"field": "<controlling>", "in": [..], "placeholder": "Auto-assigned"}}. Instead of typing ids, "in_query": {"collection", "filter": {col: value | [values] | null}, "value_field"} reads the list from a business collection at evaluation time (500 rows max) and can be combined with a static "in". A query that is malformed, fails, or matches nothing drops the rule — the field stays required, never accidentally waived.',
        'review_when (child_fields): {"field": "<record field or one M2O hop, e.g. warehouse.ordering_system>", "in": [..]} (or a list — any match) on the transitioning record brings the dialog back with EVERY row, filled or not, when e.g. the last partner push failed ("push_status": ["error"]) — so a line can be corrected before trying again; "review_message" sets the banner text. The dialog\'s own re-submit sends reviewed: true, which skips review_when (incomplete rows still block), so it asks once per attempt.',
        'skip_when (record_fields): the same {"field", "in"} rules as review_when (one M2O hop, a list = any match). When the transitioning record matches, the whole entry is left out, so those fields are not asked on that record. For example, do not ask for an order number when the warehouse\'s own system assigns it ("supporting_warehouse.ordering_system": ["fusion_transfer"]). If the read fails, the entry is still asked.',
        'Repeat guard: the same manual transition on the same record is refused with 409 `TRANSITION_DUPLICATE` when it is made again within 10 seconds, so a double click or a retried request never runs the side effects twice. The answer cites the first history row. Settings → Content changes the window; 0 turns the guard off. `TRANSITION_GUARD_SECONDS` sets the default per instance.',
        "Runs in the background (off unless set): a transition whose actions call a slow partner can be marked by putting `\"background\": true` on one of its actions (in the transition's `actions` JSON; the pipeline editor keeps the key). Nothing else changes about the transition: every check (access, roles, owner, note, requirements, conditions, extension checks, the edit lock) still answers in the request, and the record still moves only when its blocking actions succeeded. What the mark adds: (1) every run of it holds the record's run, one `nivaro_job_runs` row of kind `transition` that names who started it, so the record's pipeline read carries `running_move` and everyone who has the record open sees \"<move> is running\"; (2) a second run of a marked transition on that record, by anyone and through any route, is refused with 409 `TRANSITION_RUNNING` before anything is sent; (3) a caller that sends `accept_pending: true` with `POST /api/pipelines/instance/:collection/:item/transition` is answered 202 `{ data: { background: true, run } }` as soon as the checks have passed, and the actions and the state change then run on the background pool as that person (history, activity and the partner submission name them as an inline run does). Callers that do not send it wait for the result exactly as before, and so does a caller past the limit of eight background moves finishing at once in one process. A refusal is stored where an inline one is (the submission, the obligation, the action journal), is kept on the run as `last_move_problem` until the record moves, and is sent to the person who started it as a notification with the same message an inline run shows. A run whose process stopped is noticed by its missing heartbeat (60 seconds) or by the job-run shutdown and boot sweeps: it is closed as interrupted, nothing is run again, its starter is told whether the record had moved, and the record can be run again. Check the partner before repeating a run that was interrupted. The record page (Progress panel and header buttons) sends `accept_pending` for marked moves; list row menus, queue sheets, the SDK, MCP and bulk runs wait as before and are held to the same one-run-per-record rule. An AUTOMATIC transition can carry the mark too: when a person's move (the record page, a row menu, the REST transition route, a Teams card) lands on a step that a marked automatic transition may leave, that person is answered as soon as their own move is in (`data.chain_background: true` beside the new step), and the automatic moves that follow finish on the background pool. The marked one holds the record's run in that person's name, so the record shows it running, their Jobs tray lists it, and they are told if the other system refuses it; the record then stays on the step their move reached, as it would have inline. Without a marked automatic transition leaving the new step, the chain still runs before the answer.",
        'auto_trigger: engine-only transition — never shown as a button; fires automatically when its condition_rules pass (on record writes, on writes to child rows the rules reference, after manual transitions, after a staged import completes, and via the hourly sweep).',
        'Failure memory (auto transitions): when an automatic transition\'s blocking push fails, the engine remembers the error class and a hash of what the blocking actions would send, and stops firing that transition while the hash is unchanged — a refused order is not re-sent on every write and every hourly sweep. The record shows "Needs a person" on the pipeline panel and a row under "Automatic moves waiting on a person" in the Integrations console. When the held move, the last run that did not move the record and the refused send to that partner are the same failure (same transition and partner, within 15 minutes), the pipeline panel says it once, in one notice: what did not go through, the partner\'s reason quoted once, when, what to do, with Try again / Open Integrations where on offer and the stored answer and ids under Details for support. It fires again when what it would send changes (a record edit), when a person retries the push, re-runs the action or moves the record by hand, or — for transient, rate-limited and credential failures — on the remediation ladder (1, 5, 30, 120, 120 minutes, then held). The memory never blocks a manual transition. GET /api/pipelines/instance/:collection/:item returns the held transitions as auto_held.',
        'require_owner: only the people who own the record\'s current step — a delegate covering for an out-of-office owner included — and administrators may run the transition. REST and GraphQL refuse anyone else with 403 code TRANSITION_OWNER_REQUIRED, and the transition is left out of available_transitions for them. Off by default; the "Only the step\'s owner" switch in the transition form, an "Owner only" badge on the route row. Owners here are the ASSIGNED owners (owner groups, instance owners, delegation) — the binding\'s owner fallback field (the creator on inventory requests) owns a step only when no group or instance owner does — it keeps such a record in that person\'s queue but does not let them make an owner-only move.',
        'open_when (with require_owner): "Anyone can make this move when…" — while the record meets these conditions, anyone who passes the move\'s other checks may make it, not only the step\'s owner. One rule list for every collection, or a list per collection. See Owner-only Moves Anyone Can Make.',
        'allow_creator (with require_owner): the record\'s creator may also run the move, even without owning the step — for requester moves such as Cancel or Uncancel; leave it off for approvals. The "…or the person who created the record" switch under "Only the step\'s owner"; the route badge reads "Owner or creator". The creator is the column flagged user-created, else user_created / creator / created_by. Bulk transitions apply the same gate per record.',
        'Moves you cannot make right now: GET /api/pipelines/instance/:collection/:item also returns `blocked_transitions` — the manual moves from the current state whose condition rules match the record but that this person may not run, each with `blocked: {code, reason}`. Codes: ROLE (the move\'s required roles, named: "Only Admin can make this move."), OWNER (owner-only and not an assigned owner — "No one owns <step> on this record yet" when nobody is assigned, else the owners are named), ADMIN_ONLY (the post-approval lock) and SKIPPED (a send back to a step this record skips). The reason is the same sentence the transition route refuses a forced press with. The record page (header buttons and pipeline panel) draws them disabled in their usual place with the reason as an instant tip (hover or keyboard focus); a press does nothing. A move whose conditions do not match the record is left out entirely, `available_transitions` is unchanged, administrators get nothing blocked except skipped send backs, and list-row menus never offer a blocked move. The Owners panel says "Shown as a stand-in — no one is assigned to <step>" when everyone it lists for the current step is only there through the owner fallback field.',
        'Why a stand-in: when the current step is held only by the binding\'s fallback person, the same read returns `stand_in_reason` — `why_unassigned` {kind no_groups | uncovered | no_match | empty_group | not_required, sentence, values?} and `why_this_person` {kind creator | field, sentence}, e.g. "No owner group covers Zone 3, Project 201979 or Region PNR for Engineering Review." and "Jacob Hoptowit stands in as the person who created this record." A value is named only when the reader may read its field at every hop of the path (the related collection\'s own fields, row filters and scopes); otherwise it is left out, and a sentence that would name only part of the values says "No owner group matches this record for <step>." instead. Administrators (never under View-as or a person/role preview) also get `detail` (the closest group and what it wants, or the empty group\'s name) and `matrix_href` (the pipeline\'s Owner Matrix). The Owners panel shows the lines under the person (marked "stand-in"); the record header\'s Owners tile marks the person "stand-in" and its roster says the same lines. Null when an owner is assigned; asked only when the binding has an owner fallback field.',
        'Seeing a record as someone else (administrators): the record\'s ⋯ → View as role or person… → Person picks anyone and judges the header buttons and the pipeline panel as them — their role, their admin access, whether they own the current step, their edit lock — so an owner-only move shows locked with the same reason they see. It is GET /api/pipelines/instance/:collection/:item?as_user=<userId>: administrators signed in as themselves only (never from a View-as tab, an API key or a connected app), 403 AS_USER_CANNOT_READ when that person cannot open the record, the answer carries `as_user {id, name, role, is_admin}`, and one view-as-preview activity row per admin, person and record every 10 minutes. It is a preview: pressing a move does nothing and Save stays off. `?as_role=` previews a role and cannot judge owners. For the real thing, the eye beside a name in the Owners panel ("See this record as <person>") or View as on their people page opens View-as in a new tab on that record — that tab IS the person (the same locked moves with the same reasons), so anything done there is done as them; administrators — only administrators — see such a move in the history as "<admin> as <person>", and the confirm says so.',
        'Related-row conditions: field "<childCollection>:<fkField>" with op related_some / related_none counts child rows pointing at the record. value is an optional JSON filter on those rows: plain columns, ONE hop through a child M2O as "m2o.col", "$record.<field>" tokens for the parent record values, ops _eq _neq _gt _gte _lt _lte _null _nnull _in _round_eq (rounded-dollar equality). Example, a linked PO on the same project whose amount matches the request total: {"purchase_order.project":{"_eq":"$record.project"},"purchase_order.amount":{"_round_eq":"$record.total_amount"}}. An unresolved $record token or unknown hop fails the filter closed.'
      ]
    },
    {
      type: 'note',
      text: 'Workflow state sync: if binding has state_field set, the current state KEY is written to that column on every transition. Enables cross-system integration and custom queries.'
    },
    { type: 'h3', text: 'What transition actions write' },
    {
      type: 'p',
      text: "A transition action's writes — the record a `create_record` action makes (and its junction rows and link-back field), the `on_success` / `on_failure` values written back onto the record, and `on_success_children` / `on_failure_children` values on child rows — go through the items service like any other save. Auto ids, field rules, the created record's own pipeline auto-start, revisions, stored rollups, the integrity check and subscriptions all see them."
    },
    {
      type: 'ul',
      items: [
        'Who: the person who made the transition is named on the activity row, writing with the administrator role (the transition was the authorized act). An automatic transition writes as the system — no person on the row.',
        "Reason: every such write carries the change reason `transition-action: <transition label>` and is recorded as a machine write, so it never shows up as a person's note in the Notes thread.",
        'A writeback the items service refuses (a validation rule, an unregistered table) still lands, written directly, so an `on_failure` status is never lost. A record `create_record` cannot create through the items service is the action failing: its `on_failure` writeback runs.',
        'While a transition is being applied, a writeback onto that record does not re-run its automatic transitions from inside the transition; they are evaluated once the transition has landed.',
        "Child rows: `on_success_children` runs after a call lands, `on_failure_children` after it fails (or its payload would not render), with `error` in scope — e.g. mark every line of an order `error` with the partner's message. Each entry picks rows by `fk_field` (plus an optional `junction_filter`); `only_empty` (default true) leaves values someone already entered; `clear_when_empty: true` writes NULL when the template renders empty, to clear a stale error once a later submit lands.",
        "Split pushes: `split` on an `erp_submit` sends one call per group of a context list — e.g. an inventory request whose lines come from two warehouses becomes two orders. `split.list` names the context key, `split.field` (a column on each row) or `split.junction` (`table`, `row_fk`, `value`) says which group a row is in, and `split.record_field` is the record field a group stands in for: each group renders with a copy of the record whose `record_field` is the group's value (so the action's context queries read that group's warehouse, contact and so on) and the list narrowed to its rows. The record's own value goes first and rows with no group join it. Templates see `split` = `{key, index, count, suffix, responses}`: `suffix` is '' for the first group and '1', '2', … after it (append it to the reference you send), `responses` holds the answers so far. Each group records its own submission; child writebacks touch only that group's rows; a blocking group that fails stops the transition, and running it again skips a group the partner already accepted."
      ]
    }
  ]
}

export const pipelineOverview: DocSection = {
  id: 'pipeline-overview',
  label: 'Pipeline Engine — Overview',
  content: [
    { type: 'h1', id: 'pipeline-overview', text: 'Pipeline Engine — Overview' },
    {
      type: 'p',
      text: 'Pipelines extend workflows with a multi-dimensional Owner Matrix. Resolve different users as owners depending on record attributes (region, project type, product line, etc.).'
    },
    { type: 'h3', text: 'Use case' },
    {
      type: 'p',
      text: 'An approval chain where the approver depends on multiple attributes:'
    },
    {
      type: 'ul',
      items: [
        'Budget requests under $10k: approved by division manager.',
        'Budget requests $10k–$100k: approved by director (if Northeast) or CFO (if other regions).',
        'Budget requests > $100k: CEO approval required.',
        'Marketing project proposals: approved by VP Marketing (not CFO).',
        'Staffing requests during hiring freeze: escalated to CEO.'
      ]
    },
    { type: 'h3', text: 'Architecture' },
    {
      type: 'table',
      head: ['Component', 'Description'],
      rows: [
        ['Template', 'States + transitions (same as workflow).'],
        ['Binding', 'Attaches template to collection. Includes auto_start config.'],
        [
          'Dimensions',
          'Filter axes: field paths (e.g., division.name, project.type). Exactly one is row axis.'
        ],
        [
          'Owner Groups',
          'Per-state sets of users, scoped to dimension filter combinations. Prioritized.'
        ],
        [
          'Owner Matrix',
          'UI grid: rows = dimension values, columns = states. Each cell = users for that combo.'
        ],
        [
          'Resolution',
          "On read, match the item against groups; return most specific group's users (filter count DESC, priority ASC)."
        ]
      ]
    },
    { type: 'h3', text: 'Example matrix' },
    {
      type: 'pre',
      code: `Template: Budget Approval
States: Draft → Manager Review → Director Approval → Finance → Approved

Dimensions:
- Division (row axis): North, South, East, West
- Budget Range (column): <10k, 10k-100k, >100k

Owner Matrix:
              <10k          10k-100k        >100k
North    | Manager-N   | Director-N   | CFO
South    | Manager-S   | Director-S   | CFO
East     | Manager-E   | Director-E   | CFO
West     | Manager-W   | Director-W   | CEO

Reading: "approve a 25k budget from the South division"
→ Match South + 10k-100k → Director-S is the owner for Manager Review state`
    },
    {
      type: 'note',
      text: 'Unlike workflows (simple state tracking), pipelines resolve owners dynamically based on each record. Same template, different owners per item.'
    },
    {
      type: 'h2',
      id: 'pipeline-move-to-state',
      text: 'Moving one record to a state (administrators)'
    },
    {
      type: 'p',
      text: 'To repair a record that ended up in the wrong state, an administrator opens the record and picks **⋯ → Move to state…** (or **Move to state…** at the bottom of the expanded pipeline panel). Choose the state, say why, and press Move. The reason is saved in the transition history with your name.'
    },
    {
      type: 'ul',
      items: [
        'It is a repair, not a transition: no transition steps run — no Fusion or MWF pushes, emails, flows, requirements or role checks.',
        'Moving to a final state (such as Completed) closes the pipeline; moving anywhere else reopens it.',
        'Automatic transitions are checked again right after the move, so a record that already meets an automatic rule in its new state moves on by itself. The message says where it ended.',
        "An addendum's decision is not applied or undone by a move — that happens only when it finishes through its own approval steps.",
        'To move every record in a state at once (after changing a pipeline), use the pipeline editor instead.'
      ]
    },
    {
      type: 'pre',
      code: `POST /api/pipelines/instance/:collection/:item/move-state   (administrators)
{ "to_state": "<state id or key>", "reason": "Completed before the PO matched" }

→ { "data": { "from": {...}, "to": {...}, "ended": {...} | null, "history_id": 542210 } }`
    }
  ]
}

export const pipelineStartState: DocSection = {
  id: 'pipeline-start-state',
  label: 'Create in a Step',
  content: [
    { type: 'h1', id: 'pipeline-start-state', text: 'Create a Record in a Step' },
    {
      type: 'p',
      text: "A record normally starts its pipeline in the initial step (or the binding's **Start in** step). A partner that already knows where its record stands can name the step on the create itself, in one call: the record is created and its pipeline starts in that step."
    },
    { type: 'h2', id: 'pipeline-start-state-graphql', text: 'GraphQL' },
    {
      type: 'pre',
      code: `mutation {
  create_workflows_item(
    data: { name: "Fiber install", project: 4312 }
    start_state: "waiting_on_manager_approval"
  ) {
    id
    workflow_instance { currentState { key label } }
  }
}`
    },
    {
      type: 'p',
      text: "`start_state` is on `create_<collection>_item` (and `create_<collection>`), the batch `create_<collection>_items` (every row; a row's own `$start_state`, sent through variables, wins) and `create_<collection>_dry_run`. The value is the step's key; its id works too."
    },
    { type: 'h2', id: 'pipeline-start-state-rest', text: 'REST' },
    {
      type: 'pre',
      code: `POST /api/items/workflows
{ "name": "Fiber install", "$start_state": "waiting_on_manager_approval" }

POST /api/items/workflows?start_state=waiting_on_manager_approval   (same thing)

→ 201 { "data": { "id": 80412, "name": "Fiber install", …,
        "$state": { "key": "waiting_on_manager_approval", "label": "Waiting on Manager Approval",
                    "is_terminal": false, "entered_at": "…", "instance_id": "…" } } }`
    },
    {
      type: 'p',
      text: 'The batch route (`POST /api/items/:collection/batch`) takes `$start_state` per row. A rehearsal (`?dry_run=1`, sandbox keys) judges the step and starts nothing. SDK: `createItem(collection, data, { startState })`.'
    },
    { type: 'h2', id: 'pipeline-start-state-who', text: 'Who may do it' },
    {
      type: 'ul',
      items: [
        'Administrators, in any step.',
        'Roles listed on the pipeline binding under **Who may create records in a later step** (pipeline editor → Applied to Collections). **Which steps** limits them to certain steps; empty means any step.',
        'Never while an administrator is viewing as someone who is not an administrator.',
        'The caller must also be allowed to create the record at all; scoped API keys keep their scopes.'
      ]
    },
    {
      type: 'p',
      text: 'A refusal comes back before anything is written, so no record is left behind:'
    },
    {
      type: 'table',
      head: ['Status', 'Code', 'When'],
      rows: [
        ['422', 'START_STATE_NOT_BOUND', 'The collection runs no pipeline'],
        ['422', 'START_STATE_UNKNOWN', 'The bound pipeline has no such step'],
        ['422', 'START_STATE_INVALID', 'The value is not a step key or id'],
        ['403', 'START_STATE_FORBIDDEN', 'Your role may not create records in a later step'],
        ['403', 'START_STATE_STEP_FORBIDDEN', 'Your role may, but not in this step'],
        ['403', 'START_STATE_VIEW_AS', 'Viewing as someone who is not an administrator']
      ]
    },
    { type: 'h2', id: 'pipeline-start-state-effects', text: 'What happens' },
    {
      type: 'ul',
      items: [
        'One pipeline instance in that step and one history entry, "Created in <step>", with the caller as the person who did it. A final step closes the pipeline at once.',
        "It happens in the same request: the create's answer already shows the step.",
        'The step\'s owners are told, as after a move into it (flows on the workflow transition event, state subscriptions, "waiting on you"). Imports and rehearsals stay quiet.',
        "Queues, deadlines and the record's state field follow the step, and automatic transitions from that step are checked right after.",
        'It is not a transition: no transition runs, so none of its actions do (partner pushes, emails or field writes set on a move, requirements). If the record needs those, create it and then run the transition.',
        "A create that the collection's natural key turns into an update of an existing record keeps that record's current step."
      ]
    }
  ]
}

export const pipelineUpdateState: DocSection = {
  id: 'pipeline-update-state',
  label: 'Move by Step on Update',
  content: [
    { type: 'h1', id: 'pipeline-update-state', text: 'Move a Record by Naming the Step' },
    {
      type: 'p',
      text: "An update can name the step the record should move to, instead of a transition id. The step names the transition: Nivaro finds the move that leads from where the record stands to that step and runs it exactly as a person's move — every permission, requirement, action and notification included. If the caller may not make that move, the whole update is refused and nothing is written."
    },
    { type: 'h2', id: 'pipeline-update-state-graphql', text: 'GraphQL' },
    {
      type: 'pre',
      code: `mutation {
  update_workflows_item(id: 373049, data: { _state: "canceled" }) { id }
}

# the same, with the argument (and an optional note for the move)
mutation {
  update_workflows_item(
    id: 373049
    data: { cancel_reason: "Duplicate request" }
    state: "canceled"
    state_comment: "Canceled in LinX"
  ) { id }
}`
    },
    {
      type: 'p',
      text: "`state` (and `state_comment`) are on `update_<collection>_item` and `update_<collection>_items` (every record). `data._state` is the same thing on a collection that runs a pipeline and has no field of its own named `_state`; `update_<collection>_batch` rows carry their own `_state`. Both `state` and `data._state` naming different steps is a 400 `STATE_CONFLICT`. The value is the step's key (exact); its id works too."
    },
    { type: 'h2', id: 'pipeline-update-state-rest', text: 'REST' },
    {
      type: 'pre',
      code: `PATCH /api/items/workflows/373049
{ "$state": "canceled", "$state_comment": "Canceled in LinX" }

PATCH /api/items/workflows/373049?state=canceled   (same thing; the body's own $state wins)

→ 200 { "data": { "id": 373049, … },
        "meta": { "state": {
          "result": "moved",          // moved | unchanged | refused_after_write
          "moved": true,
          "from": { "key": "waiting_on_manager_approval", "label": "Waiting on Manager Approval" },
          "to": { "key": "canceled", "label": "Canceled" },
          "target": { "key": "canceled", "label": "Canceled" },
          "transition": { "id": "…", "label": "Cancel Workflow" } } } }`
    },
    {
      type: 'p',
      text: "The batch route (`POST /api/items/:collection/batch`) takes `$state` per update row and reports `state` on each result. `?dry_run=1` judges the move as well and answers `state: { would_move, transition }`; nothing moves. `?dry_run=1` with a step and no fields answers the plan and the judgment only. Only these writes take a step: PATCH /api/items/:collection/:id, the batch and bulk item routes and the GraphQL update mutations. Every other write of a caller's payload (bulk-update, scheduled changes, Zapier, import templates, the singleton PUT, child rows edited from a parent) refuses `$state` / `_state` with 400 `STATE_NOT_ALLOWED_HERE`; many records move with bulk-transition. A connected app (MCP) whose tools do not include `transition` is refused 403 `MCP_TOOL_NOT_ALLOWED`. `$state` sent back in its read shape (`{ key, label, … }`) is never a move."
    },
    { type: 'h2', id: 'pipeline-update-state-which', text: 'Which move it runs' },
    {
      type: 'ul',
      items: [
        'Specific first, and only: when a move leads from the current step to the named one, only those moves are used — the first the caller is allowed to run, by the order in the pipeline editor. Automatic moves are never used: they belong to the engine.',
        'A move from any step (such as Cancel Workflow) is used only when no move leads there from the current step. A caller refused the specific move is refused with its reason — never routed around it.',
        'A return-to-previous move (Uncancel) is never picked by its step: where it lands depends on the history. Use the transition itself.',
        'The step the record is already in changes nothing: no move, no history entry, `meta.state.result` is `unchanged`.'
      ]
    },
    { type: 'h2', id: 'pipeline-update-state-order', text: 'What happens, in order' },
    {
      type: 'ul',
      items: [
        'The move is judged first, as the caller, on the record as the update will store it: a requirement the same update fills is met, a condition reads the new values.',
        'Checks that read child rows or related records wait for the move itself: child-row requirements (child_fields), conditions on dotted paths (`project.status`), and every condition when the same request adds child rows. So an update that adds the lines Submit needs is not refused for lacking them — but if such a check then refuses, the fields are already saved and the answer is `refused_after_write`.',
        'Refused → the whole request is refused and nothing is written, fields included.',
        "Allowed → the fields are saved as an ordinary update, then the move runs through the same path as a person's move (the record panel's transition): required roles, admin-only and extension checks, owner-only (and creator) moves, required notes, requirements, conditions, the edit lock, actions and partner pushes, history, activity, notifications and live updates.",
        'If the move fails after the fields were saved (a partner refuses a push, someone moved the record in between), the field changes stay. REST answers 200 with `meta.state.result: "refused_after_write"`, `fields_saved: true`, `reason` (the move’s own words) and `error` ("Cancel Workflow did not go through. The record was not moved …"); GraphQL answers the error `STATE_NOT_MOVED` with `extensions.meta.fields_saved`.',
        'An update that names only a step writes no fields: it is the move alone.',
        'In `update_<collection>_items` / `_batch`, a record that is refused — its move included, even after its fields were saved — restores the fields of every record changed so far, that one too; moves already made stay: the error names those records (`extensions.meta.moved_ids`). The REST batch and bulk routes report `state` on each row; a row whose move was refused after its save is a refused row (its status, code and reason) with `state.fields_saved`.',
        'Not available through an update: a move whose requirements ask for a review answer (the requirements dialog\'s re-submit), and moving a record while someone else is editing it ("move anyway"). Use the record page or POST /api/pipelines/instance/:collection/:item/transition for those.'
      ]
    },
    { type: 'h2', id: 'pipeline-update-state-refusals', text: 'Refusals' },
    {
      type: 'table',
      head: ['Status', 'Code', 'When'],
      rows: [
        ['400', 'STATE_UNKNOWN', 'The pipeline has no such step (the answer lists the valid keys)'],
        ['400', 'STATE_NOT_BOUND', 'The collection runs no pipeline'],
        ['400', 'STATE_INVALID', 'The value is not a step key or id'],
        ['400', 'STATE_CONFLICT', 'GraphQL `state` and `data._state` name different steps'],
        ['400', 'STATE_NOT_ALLOWED_HERE', 'This write does not take a step change (see above)'],
        ['403', 'MCP_TOOL_NOT_ALLOWED', 'A connected app whose tools do not include transition'],
        [
          '409',
          'STATE_NOT_STARTED',
          "The record's pipeline has not started (start it first; a new record can be created in a step with `start_state`)"
        ],
        ['409', 'NO_TRANSITION', 'No move leads from the current step to the named one'],
        ['403', 'TRANSITION_FORBIDDEN', "The caller's role may not run the move"],
        [
          '403',
          'TRANSITION_OWNER_REQUIRED',
          'Only the owner of the current step (or the creator, where allowed) may run it'
        ],
        ['403', 'ADMIN_ONLY_TRANSITION', 'Only administrators may make this move at this step'],
        [
          '422',
          'TRANSITION_REQUIREMENTS',
          'Information the move needs is missing (`requirements` lists it)'
        ],
        [
          '422',
          'TRANSITION_COMMENT_REQUIRED',
          'The move needs a note: send `$state_comment` / `state_comment`'
        ],
        [
          '409',
          'TRANSITION_CONDITIONS',
          "The record does not meet the move's conditions; the message names each rule (`unmet` lists them). When several moves lead to the step, it lists what would let any of them run"
        ],
        ['409', 'RECORD_LOCKED', 'Someone else is editing the record right now'],
        [
          '400',
          'PIPELINE_COMPLETED',
          'The pipeline is finished and no move leads out of its final step'
        ]
      ]
    },
    {
      type: 'p',
      text: 'The details ride the answer: `value`, `current`, `target`, `meta.transition`, `requirements` for a requirements refusal and `unmet` (the condition rules not met) for a conditions refusal (GraphQL: `extensions`). Every message names the move and the steps, e.g. `Can\'t move to "Waiting on Level 1 Approval" yet. Needs at least one Workflow Line Items row.`'
    }
  ]
}

export const pipelineDimensions: DocSection = {
  id: 'pipeline-dimensions',
  label: 'Dimensions & Filter Axes',
  content: [
    { type: 'h1', id: 'pipeline-dimensions', text: 'Dimensions & Filter Axes' },
    {
      type: 'p',
      text: 'Dimensions define the filter axes for the owner matrix. Each dimension references a field path on the collection and maps to columns/rows in the matrix UI.'
    },
    { type: 'h3', text: 'Dimension properties' },
    {
      type: 'table',
      head: ['Property', 'Type', 'Description'],
      rows: [
        [
          'field',
          'string (dotted)',
          'e.g., division.name, project.type.label, categories.category_name (M2O or M2M). Validated on save.'
        ],
        ['label', 'string', 'Display name in filter bar and row/column headers.'],
        [
          'is_row_axis',
          'boolean',
          'Exactly one dimension per binding must be true. Becomes the row header.'
        ],
        ['sort', 'number', 'Display order. Drag-to-reorder in admin UI.'],
        [
          'required',
          'boolean',
          'If true, user must select a value before matrix is editable (amber warning if unmet).'
        ]
      ]
    },
    { type: 'h3', text: 'Field path examples' },
    {
      type: 'ul',
      items: [
        'Simple M2O: division.short_code',
        'Chained M2O: project.program.name',
        'M2M parent-side: categories.name',
        'Pick via the field picker in the dimension form — handles relation traversal automatically.'
      ]
    },
    { type: 'h3', text: 'Row axis selection' },
    {
      type: 'p',
      text: 'Exactly one dimension is the row axis. It becomes the left-most rows in the matrix. Other dimensions are column filters (searchable comboboxes above the grid). To promote a column to row axis: edit dimension, toggle is_row_axis, save.'
    },
    {
      type: 'note',
      text: 'Required dimensions must have values selected before the matrix is editable. An amber banner lists which required dimensions are unmet. Optional dimensions can be left unselected (matrix shows base-level owners for that cell).'
    }
  ]
}

export const pipelineOwnerMatrix: DocSection = {
  id: 'pipeline-owner-matrix',
  label: 'Owner Matrix UI',
  content: [
    { type: 'h1', id: 'pipeline-owner-matrix', text: 'Owner Matrix UI' },
    {
      type: 'p',
      text: 'The Owner Matrix is an interactive table where you assign users to states. Rows are values of the row-axis dimension; columns are workflow states.'
    },
    { type: 'h3', text: 'Layout' },
    {
      type: 'ul',
      items: [
        'Filter bar: searchable comboboxes for each column-filter dimension (server-side search, 300ms debounce).',
        'Row axis selector: shows which dimension is currently the row axis.',
        'Matrix grid: cyan avatar circles = explicit owners, gray faded = inherited, em dash = none assigned.',
        'Add row button: add a new row value (if row axis is a relation, picker; otherwise text input).'
      ]
    },
    { type: 'h3', text: 'Cell states' },
    {
      type: 'table',
      head: ['Visual', 'Meaning', 'Action'],
      rows: [
        ['Em dash (—)', 'No owners assigned', 'Click to create explicit group'],
        ['Cyan avatars', 'Explicit group for this filter combo', 'Click to add/remove users'],
        [
          'Gray faded avatars',
          'Inherited from base/less-specific group',
          'Click to create override'
        ],
        [
          'Amber dot on base cell',
          'This cell has context-specific overrides',
          'Shows when optional filters have explicit matches'
        ]
      ]
    },
    { type: 'h3', text: 'Editing a cell' },
    {
      type: 'p',
      text: 'Click any cell to expand inline:'
    },
    {
      type: 'ul',
      items: [
        'Explicit cell: add/remove users directly via the user picker.',
        'Inherited cell: two options: (1) Create override for this context (creates explicit group with current filter values), or (2) Edit base (jump to base-level group).',
        'Priority field: tie-breaker when two groups have the same filter count (lower = higher priority).',
        'Save/Cancel buttons at bottom.'
      ]
    },
    { type: 'h3', text: 'Adding rows' },
    {
      type: 'p',
      text: 'Click "+ Add Row" below the matrix. If row axis is a relation field, a searchable picker appears. Otherwise, enter a text value. Once created, the row appears and cells can be populated.'
    },
    {
      type: 'note',
      text: 'Column filters (optional dimensions) can be left unset — the matrix shows "base-level" owners (groups with only required filter values). Set optional filters to see context-specific overrides.'
    },
    { type: 'h3', id: 'pipeline-owner-matrix-sheet', text: 'Edit the matrix in Excel' },
    {
      type: 'p',
      text: 'Big owner changes do not have to be made cell by cell. On the Owner Matrix card, "Download as Excel" gives you the whole matrix as a spreadsheet; edit it, then "Upload" it back. Nothing changes when you upload: you see every change first, grouped by step, and press Apply.'
    },
    {
      type: 'ul',
      items: [
        'The Owners sheet has one row per owner group: Step, Group name, one column per dimension (the values as you see them in the app), Default group, Priority, People, Teams and Other filters. Step and dimension cells have dropdown lists. A README sheet explains the columns.',
        'People: separate them with ; (semicolon). Write "Name <email>" or just the email. A name alone works only when exactly one person has it — when two people share a name, the email is required.',
        'Add a group by adding a row (leave the hidden Group ID empty). Remove a group by deleting its row. Move a group to another step by changing its Step.',
        'The review lists people added and removed per group, groups added, removed or changed (values, step, default, priority), and every problem by row: an unknown person, a name two people share, a value that is not in the list, a step that does not exist, two rows for the same step and values, a copied row that kept its Group ID. Apply stays off until the file has no problems.',
        '"Try a record with these changes" shows who would own each step of a real record if you applied the file — the same answer as Try a record on the matrix.',
        'Apply saves the matrix as a version first (Owner matrix versions can restore it) and writes everything in one go. If someone changed the matrix after you uploaded, Apply refuses and shows the changes again against the matrix as it is now.'
      ]
    },
    {
      type: 'pre',
      code: `GET  /api/pipelines/:id/owner-matrix/sheet                  → .xlsx (Owners, README, hidden Lists)
POST /api/pipelines/:id/owner-matrix/sheet/preview          multipart file → { steps, problems, counts, draft_groups, plan_hash }
POST /api/pipelines/:id/owner-matrix/sheet/apply?hash=<plan_hash>   the same file
     → 409 OWNER_SHEET_STALE (matrix changed; data = fresh preview) · 422 OWNER_SHEET_PROBLEMS`
    },
    {
      type: 'h3',
      id: 'pipeline-owner-matrix-copy',
      text: 'Copy overrides from another project'
    },
    {
      type: 'p',
      text: 'A new project often needs the same owners as one you already set up. Pick the new project in the filter bar (any optional dimension works the same way), then click "Copy from another project…". Choose the project to copy from — the list shows only projects that have overrides, with how many — and what happens where the new project already has its own owners. "Stage for review" writes nothing: the copy is laid over the matrix (new cells green, replaced cells amber) with a list of every row and step it touches. "Save copy" writes it; "Discard" drops it.'
    },
    {
      type: 'ul',
      items: [
        "Every override of the source project is copied, in every row and step, with the same priority, WIP limit, people and teams. The copies land where the new project lives: the project is swapped, and the other filters you picked with it (its zone, project type…) replace the source project's own, so the copied owners are found by the new project's records. Where the source has the same row and step under more than one zone or project type, the one that wins in the source is copied. Base groups and the source project are never changed.",
        'Where the new project already overrides the very same cell (same step and filters), "Keep them" (the default) leaves that cell exactly as it is; "Replace them" gives it the copied people, teams and WIP limit and removes its own people and teams from that cell only — the override keeps its own priority, so it still wins its cell. A cell whose owners already match is left alone either way. Overrides the new project has that the source has no cell for are never touched.',
        'A cell where the new project has more than one override for the very same filters is left alone in either mode and marked red ("Left alone"): which of them should change is your call, so change it by hand.',
        'While a copy is staged the matrix is read-only; picking another project in the filter drops the stage.',
        'Save stores an owner matrix version first (restore it to undo) and writes the whole copy in one transaction. If anyone changed the matrix since the review, Save refuses and shows the copy again against the matrix as it is now.'
      ]
    },
    {
      type: 'pre',
      code: `POST /api/pipelines/:id/owner-groups/copy-project      (admin)
{ "field": "project.number", "from": "P-100", "to": "P-200", "to_id_value": 812,
  "mode": "skip" | "replace", "dry_run": true }
→ { data: { items: [{ action: create|replace|skip|same|multiple, state, row_value, users, teams,
              current_users, current_teams, … }], counts, people, teams, states, plan_hash, nothing_to_do } }
dry_run: false + plan_hash → { data: { applied, version, groups_added, groups_replaced, … } }
     → 409 OWNER_COPY_STALE (matrix changed; data = fresh plan) · 400 SAME_PROJECT / BAD_FIELD / NO_PREVIEW`
    },
    { type: 'h3', id: 'pipeline-owner-matrix-versions', text: 'Owner matrix versions' },
    {
      type: 'p',
      text: 'The pipeline editor\'s "Owner matrix versions" card keeps the matrix recoverable. Before every owner change — a cell\'s filters, priority or WIP limit, a member or team added or removed, a dimension edited, a bulk add or an owner cleanup — the whole matrix is captured: dimensions, owner groups, members and team links. "Config versions" covers states, transitions and bindings; this card covers who owns them.'
    },
    {
      type: 'ul',
      items: [
        'Diff compares a version with the live matrix cell by cell: filters, priority and WIP changes, people and teams added or removed, cells that exist on only one side, and dimension changes.',
        "Restore makes the live matrix equal the version. It captures the current matrix first (so a restore can be undone), keeps every owner group's id, and writes only what differs. Cells whose state was deleted, people whose account is gone and deleted teams are skipped and counted.",
        'Edits made by one person within two minutes share a version — it holds the matrix from before the burst. "Save a version now" takes a checkpoint at any moment.',
        'The newest 30 versions are kept per template. Large matrices are stored compressed.'
      ]
    },
    {
      type: 'pre',
      code: `GET  /api/pipelines/:id/owner-matrix/versions
POST /api/pipelines/:id/owner-matrix/versions            { note? }  — checkpoint now
GET  /api/pipelines/:id/owner-matrix/versions/:vid/diff  ?against=current|<vid>
POST /api/pipelines/:id/owner-matrix/versions/:vid/restore`
    },
    {
      type: 'h3',
      id: 'pipeline-owner-matrix-try',
      text: 'Draft changes and Try a record'
    },
    {
      type: 'p',
      text: 'Matrix edits normally save the moment you make them. To try owner groups safely first, click "Draft changes": cell edits (add or remove a person or team, create an override, priority, WIP limit) now change a local draft and write nothing. A violet bar counts the changed groups; "Save draft" writes them through the normal owner routes (one matrix version, so it can be restored), "Discard draft" throws them away. Creating a new team and "Add a user to many cells" are not offered in draft mode — both are real writes.'
    },
    {
      type: 'p',
      text: '"Try a record" (above the grid) takes a real record of the bound collection — search it or type its id — and shows one card per step: who would own it, a warning on every step that would have NO assigned owner (only a stand-in, such as the binding\'s fallback person, or nobody), and a "Why?" popover: which owner group matched and on which dimension values, broader groups it outranked, optional dimensions that fell back to the base group (inherited) or have an override, and out-of-office owners replaced by their delegate. While a draft is open each card shows the draft answer, marks the steps the draft changes, and keeps what the saved matrix says beside it. The answer follows the draft as you edit (about half a second behind).'
    },
    {
      type: 'note',
      text: 'Both answers come from the same owner resolver queues, notifications and the record page use — the draft is laid over the saved groups on the server for that one request. The record is read as you (admin), nothing is written, and only administrators can call it.'
    },
    {
      type: 'pre',
      code: `POST /api/pipelines/:id/owner-preview
{ "collection": "inventory_requests", "item": "42",
  "draft": [ { "id": "draft:k1", "state": "<state id>", "filters": [{ "field": "zone", "op": "eq", "value": "East" }],
               "users": ["<user id>"], "teams": [], "priority": 0 },
             { "id": "<saved group id>", "state": "<state id>", "filters": [...], "users": [], "teams": [], "removed": true } ] }
→ { data: { label, current_state, has_instance, has_draft, unowned,
            steps: [ { state, changed,
                       saved: { owners: [{ id, name, via: group|manual|stand_in, delegate_for, inactive }],
                                no_assigned_owner, match: { kind, group, facts, inherited, override, outranked },
                                delegations, why: [ … ] },
                       draft: { …same… } | null } ] } }`
    }
  ]
}

export const pipelineOpenWhen: DocSection = {
  id: 'pipeline-open-when',
  label: 'Owner-only Moves Anyone Can Make',
  content: [
    { type: 'h1', id: 'pipeline-open-when', text: 'Owner-only Moves Anyone Can Make' },
    {
      type: 'p',
      text: 'A move marked "Only the step\'s owner" (require_owner) can also be opened to anyone while the record meets some conditions — for example Send Back and Cancel, which anyone working the record may use until the order is placed. In the transition form, under "Only the step\'s owner", the "Anyone can make this move when…" section sets them (stored as the transition\'s open_when, migration 533).'
    },
    { type: 'h3', id: 'pipeline-open-when-rule', text: 'The rule' },
    {
      type: 'ul',
      items: [
        "While every condition holds for the record right now, anyone who passes the move's OTHER checks may make it: its required roles, access to the record, its requirements, its condition rules, the post-approval lock and extension checks all still apply.",
        'When the conditions are not met — or cannot be checked (a read fails, the JSON is not valid, a rule names an unknown operator or a field the record does not have) — the owner rule applies exactly as before: the step\'s owners, delegates covering for them, the creator when "…or the person who created the record" is on.',
        'It does nothing unless "Only the step\'s owner" is on. Administrators can always make the move.',
        'Every condition needs a value unless its operator takes none (is empty, is set, linked rows). A Current step value must be a step of this pipeline — it is stored as that step\'s exact key, a save naming another is refused, "is" / "is not" take one step ("is one of" takes a list), and renaming a step\'s key (a change of case too) rewrites it in these conditions. Child-step conditions (children in state) cannot be used here, nor can a rule with no field, a $ name other than $state / $addendum_active, or the same collection twice. An addendum whose own step is missing counts as going through approval, and so does one submitted for approval without a pipeline (status review); one that never went into approval does not. Turning "Only the step\'s owner" off clears them.',
        'A linked-rows filter that cannot be used as written (a $record value the record does not have, an unknown operator or link) and a dotted field through a link to a row that is not there both count as "cannot be checked": the owner rule applies. On an addendum, fields are read from the record as stored, without the addendum\'s proposed values.',
        'A person only hears the conditions they may read: a field outside their read access, a dotted field or a linked table they cannot open is said as "a condition this record doesn\'t meet". The rules themselves are never sent with the record\'s moves.',
        'The same answer everywhere: the record page buttons and pipeline panel, list-row menus, $workflow_instance.available_transitions, the Command Center, GraphQL and MCP transitions, bulk transitions and "Why can\'t I?". A move whose conditions this record does not meet shows disabled with: "Anyone can make this move while <conditions> — this record does not meet that, so only the owner of <step> can."'
      ]
    },
    { type: 'h3', id: 'pipeline-open-when-collections', text: 'One rule set per collection' },
    {
      type: 'p',
      text: 'A template can move records of more than one collection — addendums often run the same approval pipeline as the records they change. The form shows one choice for each (Workflows, Addendums, …): Owner only (no entry — only the owner can), Anyone, always (an empty list — no conditions), or Anyone, when… (the conditions). A collection the stored value does not name keeps the owner rule. A "when" set with no finished condition cannot be saved, so it never becomes "anyone" by accident.'
    },
    {
      type: 'note',
      text: 'On an addendum, record fields and linked rows are read from the record the addendum changes (with the addendum\'s proposed values), while Current step is the addendum\'s OWN step and "Addendum going through approval" is about addendums of the addendum (normally No).'
    },
    { type: 'h3', id: 'pipeline-open-when-fields', text: 'What a condition can check' },
    {
      type: 'table',
      head: ['In the form', 'Stored field', 'Operators'],
      rows: [
        [
          'A field on the record',
          'the field (dotted M2O paths too)',
          'the usual condition operators'
        ],
        [
          'Current step',
          '$state — the key of the step the record is in',
          'eq / neq (one step key), in (comma-separated keys)'
        ],
        [
          'Addendum going through approval',
          '$addendum_active — an addendum of this record whose own pipeline is in a step that is not terminal (an addendum that never entered a pipeline does not count)',
          'eq "true" / "false"'
        ],
        [
          'Linked … (a table that points at the record)',
          '<childCollection>:<fkField>',
          'related_none (has none), related_some (has at least one)'
        ]
      ]
    },
    {
      type: 'p',
      text: "$state and $addendum_active can also be used in a transition's condition_rules; each is read only when a rule names it."
    },
    {
      type: 'h3',
      id: 'pipeline-open-when-example',
      text: 'Example: Send Back and Cancel while nothing is ordered'
    },
    {
      type: 'p',
      text: "On the Workflow Approval pipeline, anyone may send back or cancel a workflow while no addendum is going through approval, it has no purchase order, and it is not waiting on Fusion submission or on its PO; an addendum on the same pipeline may be sent back or cancelled by anyone while it is not in those two steps (its parent's PO does not matter). The state keys below are placeholders — pick the real steps in the editor."
    },
    {
      type: 'pre',
      code: `PATCH /api/pipelines/transitions/:txId
{
  "require_owner": true,
  "open_when": {
    "workflows": [
      { "field": "$addendum_active", "op": "neq", "value": "true" },
      { "field": "workflow_purchase_orders_junction:workflow", "op": "related_none", "value": null },
      { "field": "$state", "op": "neq", "value": "waiting_on_fusion_submission" },
      { "field": "$state", "op": "neq", "value": "waiting_on_po" }
    ],
    "nivaro_addendums": [
      { "field": "$state", "op": "neq", "value": "waiting_on_fusion_submission" },
      { "field": "$state", "op": "neq", "value": "waiting_on_po" }
    ]
  }
}`
    },
    {
      type: 'note',
      text: 'For Inventory Request Approval, use the same conditions with its own linked table in the Linked … choice (or leave the purchase-order condition out when requests have none). A plain list ("open_when": [ … ]) applies to every collection; an empty plain list means not set. Pipeline export/import carries open_when (state keys and collection names travel as they are).'
    },
    {
      type: 'note',
      text: 'Steps With No Owner still counts a step whose owner-only moves are open on some records: it judges the owner rule alone.'
    }
  ]
}

export const pipelineNoOwnerSteps: DocSection = {
  id: 'pipeline-no-owner-steps',
  label: 'Steps With No Owner',
  content: [
    { type: 'h1', id: 'pipeline-no-owner-steps', text: 'Steps With No Owner' },
    {
      type: 'p',
      text: 'A move marked "Only the owner of this step" (require_owner) can be made by the step\'s ASSIGNED owners — the people of the owner group that matches the record, instance owners, and their working delegates — and by administrators. The binding\'s fallback person (often the creator) keeps a record in their queue but is not an owner, so when no owner group matches a record nobody but an administrator can make that move. Coverage › No owner (/coverage/no-owner) lists those records before people get stuck.'
    },
    { type: 'h3', text: 'What counts' },
    {
      type: 'ul',
      items: [
        'An open record whose current step has at least one manual owner-only move that does not also allow the creator, from that step or from any step, whose conditions match the record.',
        'Nobody is assigned to own the step on that record: owners resolve exactly as the owner-only check does (owner groups, instance owners, delegation; no fallback person).',
        'Terminal steps and steps marked "owners not required" never count. Records whose only owners are suspended or out with no delegate are on the Coverage gaps tab instead.'
      ]
    },
    { type: 'h3', text: 'Reading the page' },
    {
      type: 'ul',
      items: [
        'One card per pipeline step and collection, biggest first, with the owner-only moves out of it ("or creator" marks a move the creator may also make).',
        '"Values no owner group covers" groups the records by their values on the step\'s owner dimensions (warehouse, zone…). A highlighted value is one no owner group of the step names — the group to create. The closest existing group and what it misses are shown when there is one.',
        'Show records lists the oldest records first: the record (opens it), who created it, whose queue it sits in, and since when it has been on the step.',
        'Open owner matrix opens the pipeline at its Owner Matrix. After adding a group, Re-check recomputes at once (the answer is otherwise kept two minutes).'
      ]
    },
    {
      type: 'note',
      text: 'Administrators see only the records they may read: restrict User Scopes apply to them too. The daily report (Health › Daily report) has a "Steps with no owner" section with the total and the biggest steps, and its email adds a line linking this tab whenever the total is above zero.'
    },
    {
      type: 'pre',
      code: `GET /api/coverage-gaps/no-owner            (admin)  ?fresh=1  ?sample=10
→ { data: { computed_at, checked, total,
            groups: [{ template_id, template_name, state_id, state_key, state_label,
                       collection, collection_label, count, moves[], clusters[{ dims, uncovered,
                       reason, suggestion, count }], ungrouped, conditions_unchecked,
                       sample[{ item, label, creator, stand_in, since }], matrix_href }] } }`
    }
  ]
}

export const pipelineSpecificity: DocSection = {
  id: 'pipeline-specificity',
  label: 'Specificity & Resolution',
  content: [
    { type: 'h1', id: 'pipeline-specificity', text: 'Specificity & Owner Resolution' },
    {
      type: 'p',
      text: 'When multiple owner groups could apply to a record, the system picks the most specific one using a deterministic algorithm.'
    },
    { type: 'h3', text: 'Specificity ranking' },
    {
      type: 'ul',
      items: [
        'Filter count DESC: A group scoped to 3 filters (division=Northeast + type=Marketing + project=SpecialProject) beats a 2-filter group (division=Northeast + type=Marketing) if all 3 values match.',
        'Priority ASC: When two groups have the same filter count, the priority integer decides. Lower = higher priority. Tie-breaker only.',
        'Manual overrides win: Instance-level owners (manual assignments added via the "Owners" section) always apply, merged with rule-resolved owners.'
      ]
    },
    { type: 'h3', text: 'Example resolution' },
    {
      type: 'pre',
      code: `Record: { division: "Northeast", type: "Marketing", project: null, amount: 5000 }

Available groups for "Manager Review" state:
A) division=Northeast + type=Marketing + project=SpecialProject  (filter count: 3, priority: 0)
B) division=Northeast + type=Marketing                            (filter count: 2, priority: 0)
C) division=Northeast                                             (filter count: 1, priority: 0)
D) (base: no filters)                                             (filter count: 0)

Matching (all filters must match the record):
- A: FAIL (project=SpecialProject but record.project=null)
- B: PASS (both filters match)
- C: PASS (filter matches)
- D: PASS (no filters, always matches)

Winner: B (highest filter count)
Result: Owners from group B are assigned`
    },
    { type: 'h3', text: 'Inherited fallback' },
    {
      type: 'p',
      text: 'If optional dimensions are active but no group exactly matches, the system falls back to the most specific matching group (typically base-level). The Owner Matrix shows an "inherited" indicator — creating an override specifies the exact filter context.'
    },
    {
      type: 'note',
      text: 'Manual instance owners (POST /pipelines/instance/:col/:item/owners) are always included in the resolved set. Use them for one-off exceptions or escalations.'
    }
  ]
}

export const pipelineApi: DocSection = {
  id: 'pipeline-api',
  label: 'Pipeline API Reference',
  content: [
    { type: 'h1', id: 'pipeline-api', text: 'Pipeline API Reference' },
    {
      type: 'p',
      text: 'All endpoints under `/api/pipelines`. Admin auth required unless noted.'
    },
    { type: 'h3', text: 'Templates' },
    {
      type: 'pre',
      code: `import { readPipelineTemplates, readPipelineTemplate, createPipelineTemplate, updatePipelineTemplate, deletePipelineTemplate } from '@nivaro/sdk'

// List all pipeline templates
const { data: templates } = await nivaro.request(readPipelineTemplates())

// Single template with states and bindings
const { data: tpl } = await nivaro.request(readPipelineTemplate(templateId))

// Create a template
const { data: created } = await nivaro.request(
  createPipelineTemplate({
    name: 'Budget Approval',
    description: 'Multi-level budget sign-off',
    color: 'cyan',
    icon: 'document-check'
  })
)

// Update template metadata
await nivaro.request(updatePipelineTemplate(templateId, { name: 'Updated name' }))

// Delete
await nivaro.request(deletePipelineTemplate(templateId))`
    },
    { type: 'h3', text: 'States & Transitions' },
    {
      type: 'pre',
      code: `import { createPipelineState, updatePipelineState, deletePipelineState } from '@nivaro/sdk'

// Create a state
const { data: state } = await nivaro.request(
  createPipelineState(templateId, {
    key: 'manager_review',
    label: 'Manager Review',
    color: 'blue',
    is_initial: true,
    is_terminal: false,
    lock_record: false,
    stage_visibility: 'always',
    sort: 0
  })
)

// Update state
await nivaro.request(updatePipelineState(stateId, { lock_record: true }))

// Delete state
await nivaro.request(deletePipelineState(stateId))`
    },
    { type: 'h3', text: 'Bindings & Dimensions' },
    {
      type: 'pre',
      code: `import { bindPipelineToCollection, readDimensions, createDimension, updateDimension, deleteDimension } from '@nivaro/sdk'

// Bind template to a collection
const { data: binding } = await nivaro.request(
  bindPipelineToCollection(templateId, {
    collection: 'budget_requests',
    auto_start: true,
    auto_start_state: null  // null = first initial state
  })
)

// List dimensions for a binding
const { data: dims } = await nivaro.request(readDimensions(bindingId))

// Create dimension (row axis example)
const { data: dim } = await nivaro.request(
  createDimension(bindingId, {
    field: 'division.name',
    label: 'Division',
    is_row_axis: true,
    sort: 0,
    required: true
  })
)

// Add column filter dimension
const { data: colDim } = await nivaro.request(
  createDimension(bindingId, {
    field: 'budget_range',  // select field with options: Small, Medium, Large
    label: 'Budget Range',
    is_row_axis: false,
    sort: 1,
    required: false  // optional filter
  })
)

// Update dimension
await nivaro.request(updateDimension(dimId, { sort: 2 }))

// Delete
await nivaro.request(deleteDimension(dimId))`
    },
    { type: 'h3', text: 'Owner Groups (Admin)' },
    {
      type: 'pre',
      code: `import { readOwnerGroups, createOwnerGroup, updateOwnerGroup, deleteOwnerGroup, addOwnerToGroup, removeOwnerFromGroup } from '@nivaro/sdk'

// List all owner groups for a template (keyed by state id)
const { data: allGroups } = await nivaro.request(readOwnerGroups(templateId))

// Create a group for a state with filters
const { data: group } = await nivaro.request(
  createOwnerGroup(stateId, {
    filters: [
      { field: 'division.name', op: 'eq', value: 'Northeast', id_value: 5 },
      { field: 'budget_range', op: 'eq', value: 'Medium' }
    ],
    priority: 0,  // lower = higher priority (tie-breaker)
    sort: 0
  })
)

// Add user to group
await nivaro.request(addOwnerToGroup(groupId, { user: userUUID }))

// Remove user from group
await nivaro.request(removeOwnerFromGroup(ownerAssignmentId))

// Update group (filters, priority)
await nivaro.request(updateOwnerGroup(groupId, { priority: 1 }))

// Delete group
await nivaro.request(deleteOwnerGroup(groupId))`
    },
    { type: 'h3', text: 'Owner Resolution (Authenticated)' },
    {
      type: 'pre',
      code: `import { readInstanceOwners, readStateOwners, readAllStateOwners, addInstanceOwner, removeInstanceOwner } from '@nivaro/sdk'

// Get owners for current state (applying specificity + priority)
const { data: owners } = await nivaro.request(
  readInstanceOwners('budget_requests', itemId)
)
// owners → User[] (resolved via matrix rules)

// Get owners for a specific state given the record
const { data: result } = await nivaro.request(
  readStateOwners('budget_requests', itemId, stateId)
)
// result.state → { id, key, label, ... }
// result.owners → User[] (resolved)

// Get all state owners in one call (no N+1)
const { data: allOwners } = await nivaro.request(
  readAllStateOwners('budget_requests', itemId)
)
// allOwners → { [stateId]: { state, owners } }

// Manual owner override (for exceptions)
const { data: override } = await nivaro.request(
  addInstanceOwner('budget_requests', itemId, userUUID, {
    state_id: stateId  // optional: scope to specific state
  })
)

// Remove manual override
await nivaro.request(removeInstanceOwner(overrideId))`
    },
    {
      type: 'note',
      text: 'Owner resolution applies specificity + priority rules server-side, then merges manual instance owners. Always accurate against live record data.'
    }
  ]
}

export const workflowsApi: DocSection = {
  id: 'workflows-api',
  label: 'Workflows API Reference',
  content: [
    { type: 'h1', id: 'workflows-api', text: 'Workflows API Reference' },
    {
      type: 'p',
      text: 'All endpoints under `/api/workflows`. Admin auth required unless noted.'
    },
    { type: 'h3', text: 'Templates' },
    {
      type: 'pre',
      code: `import {
  readWorkflowTemplates, readWorkflowTemplate,
  createWorkflowTemplate, updateWorkflowTemplate, deleteWorkflowTemplate
} from '@nivaro/sdk'

// List all workflow templates
const { data: templates } = await nivaro.request(readWorkflowTemplates())

// Single template
const { data: tpl } = await nivaro.request(readWorkflowTemplate(templateId))

// Create template
const { data: created } = await nivaro.request(
  createWorkflowTemplate({
    name: 'Content Approval',
    description: 'Draft → Review → Published',
    color: 'amber',
    icon: 'workflow'
  })
)

// Update
await nivaro.request(updateWorkflowTemplate(templateId, { name: 'Updated' }))

// Delete
await nivaro.request(deleteWorkflowTemplate(templateId))`
    },
    { type: 'h3', text: 'States' },
    {
      type: 'pre',
      code: `import { createWorkflowState, updateWorkflowState, deleteWorkflowState } from '@nivaro/sdk'

// Create state
const { data: state } = await nivaro.request(
  createWorkflowState(templateId, {
    key: 'draft',
    label: 'Draft',
    color: 'gray',
    is_initial: true,
    is_terminal: false,
    lock_record: false,
    stage_visibility: 'always',
    sort: 0
  })
)

// Update
await nivaro.request(updateWorkflowState(stateId, { lock_record: true }))

// Delete
await nivaro.request(deleteWorkflowState(stateId))`
    },
    { type: 'h3', text: 'Transitions' },
    {
      type: 'pre',
      code: `import { createTransition, updateTransition, deleteTransition } from '@nivaro/sdk'

// Create transition (from_state=null means "from any state")
const { data: tx } = await nivaro.request(
  createTransition(templateId, {
    from_state: 'draft',        // or null for "from any"
    to_state: 'review',
    label: 'Submit for Review',
    color: 'blue',
    required_roles: ['editor-role-uuid'],  // empty = all authenticated
    group_label: null,           // optional: group similar transitions
    condition_rules: [           // optional: field conditions
      { field: 'title', op: 'nnull', value: null },
      { field: 'body', op: 'nnull', value: null }
    ]
  })
)

// Update transition
await nivaro.request(updateTransition(txId, { label: 'Submit' }))

// Delete
await nivaro.request(deleteTransition(txId))`
    },
    { type: 'h3', text: 'Bindings & Instances' },
    {
      type: 'pre',
      code: `import {
  bindWorkflowToCollection, readWorkflowInstance,
  startWorkflow, transitionWorkflow
} from '@nivaro/sdk'

// Bind template to collection
const { data: binding } = await nivaro.request(
  bindWorkflowToCollection(templateId, {
    collection: 'articles',
    state_field: 'status'  // optional: write current state key to this column
  })
)

// Get workflow instance for a record
const { data: wf } = await nivaro.request(
  readWorkflowInstance('articles', itemId)
)
// wf === null if no workflow bound
// wf.instance → { current_state, started_at, completed_at }
// wf.states → all states
// wf.available_transitions → filtered by user role + condition rules
// wf.history → all past transitions

// Start workflow (creates instance in initial state)
await nivaro.request(startWorkflow('articles', itemId))

// Execute transition
const { data: updated } = await nivaro.request(
  transitionWorkflow('articles', itemId, transitionId, {
    comment: 'Looks good, approved'  // optional
  })
)
// Returns error 409 if condition_rules no longer match (stale client)`
    },
    {
      type: 'note',
      text: 'If binding has state_field set, the current state KEY (not label) is written to that column. Enables external integrations and custom queries on workflow status.'
    }
  ]
}

export const pipelineBranching: DocSection = {
  id: 'pipeline-branching',
  label: 'Conditional Branching',
  content: [
    { type: 'h1', id: 'pipeline-branching', text: 'Conditional Branching' },
    {
      type: 'p',
      text: 'Transitions can have field conditions. A transition is only offered when ALL its conditions match the record.'
    },
    { type: 'h3', text: 'Setup' },
    {
      type: 'ul',
      items: [
        'Edit or create a transition in the template editor.',
        'Expand "Conditions (optional)".',
        'Add condition rows: field / operator / value.',
        'Save — transitions are now conditional.'
      ]
    },
    { type: 'h3', text: 'How it works' },
    {
      type: 'pre',
      code: `Example: Budget approval workflow with branching

State: Manager Review
  Transition A: "Approve" → Approved
    Condition: amount <= 10000
  Transition B: "Escalate" → Director Review
    Condition: amount > 10000

When viewing an item:
- amount = 5000 → only "Approve" offered
- amount = 15000 → only "Escalate" offered

Server revalidation: when you execute a transition, the API re-fetches the record
and re-checks conditions. If stale (conditions no longer match), HTTP 409 returned.`
    },
    { type: 'h3', text: 'Operators' },
    {
      type: 'table',
      head: ['Op', 'Type', 'Example'],
      rows: [
        ['eq', 'Equality', 'status eq "approved"'],
        ['neq', 'Inequality', 'region neq "EMEA"'],
        ['gt', 'Greater than', 'amount gt 10000'],
        ['gte', 'Greater or equal', 'age gte 18'],
        ['lt', 'Less than', 'days_remaining lt 5'],
        ['lte', 'Less or equal', 'cost lte 50000'],
        ['contains', 'Substring (text)', 'email contains "@example.com"'],
        ['null', 'Is null', 'approver null'],
        ['nnull', 'Is not null', 'manager nnull']
      ]
    },
    { type: 'h3', text: 'Storage & API' },
    {
      type: 'pre',
      code: `// Stored as JSON in condition_rules:
[
  { "field": "amount", "op": "gt", "value": 10000 },
  { "field": "region", "op": "eq", "value": "EMEA" }
]

// Set via POST/PATCH transition endpoints:
POST /api/workflows/:id/transitions
{
  "from_state": "manager_review",
  "to_state": "director_review",
  "label": "Escalate",
  "condition_rules": [
    { "field": "amount", "op": "gt", "value": 10000 }
  ]
}

// SDK:
const { data: tx } = await nivaro.request(
  createTransition(templateId, {
    condition_rules: [{ field: 'amount', op: 'gt', value: 10000 }]
  })
)`
    },
    {
      type: 'note',
      text: 'Empty or malformed condition_rules = no conditions (always offered). Semantics: ALL conditions must be true (AND logic).'
    }
  ]
}

export const pipelineOwnerOpened: DocSection = {
  id: 'pipeline-owner-opened',
  label: 'Has the Owner Opened It?',
  content: [
    { type: 'h1', id: 'pipeline-owner-opened', text: 'Has the Owner Opened It?' },
    {
      type: 'p',
      text: 'Under the Owners list on a record\'s pipeline panel, people who are not an owner of the current step — the person who asked for it, above all — see one line saying whether anyone who owns that step has opened the record since it got there. It answers "should I chase?" without asking anyone.'
    },
    {
      type: 'ul',
      items: [
        '"Jane Smith (Finance) opened this 2h ago" — an owner of the step opened the record after it arrived on the step. The department (or job title) is shown when the person has one. "· 1 other owner too" counts any other owners who opened it.',
        '"Not opened yet by the owners of this step · arrived 3h ago" — nobody who owns the step has opened it since it got there. Hover the line for the exact time.',
        'Owners of the step never see the line: it is their move. Administrators see the same line as everyone else.'
      ]
    },
    { type: 'h3', text: 'What counts as opened' },
    {
      type: 'ul',
      items: [
        'An owner of the step as the record stands now opened the record at or after the moment it entered the step. An open before that (on an earlier step, or before a send back) does not count.',
        'The person who moved the record onto the step was on the record when they moved it. If they also own the step, only a later visit counts.',
        'A delegate covering an owner who is out of office counts too: "Mark Lee (covering for Jane Smith) opened this 2h ago". Their visit counts only if the delegation was in force when they opened the record: the owner was out then (inside their scheduled out-of-office dates, or out right now when no dates were set) and the delegation had not expired. This follows the same delegation rule that hands steps with owner groups to a delegate.',
        'An administrator using View as someone does not open the record as that person: those visits are never counted, and the person\'s own "since you last looked" strip is left as it was.',
        'Names follow the people directory: an owner whose account is suspended, removed or not a person is shown as "An owner of this step", never by name.'
      ]
    },
    {
      type: 'note',
      text: "The line reads what the app already keeps (when each person last opened the record, the step history and the step's owners), and only while the pipeline panel shows it."
    }
  ]
}
