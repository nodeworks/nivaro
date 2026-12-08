import type { DocSection } from '../types.js'

export const collabTasks: DocSection = {
  id: 'tasks',
  label: 'Tasks',
  content: [
    { type: 'h1', id: 'tasks', text: 'Tasks' },
    {
      type: 'p',
      text: 'A task is a piece of work on one record: a title, optional details, a person or a team, a due date and a priority. Tasks live in `nivaro_tasks`, show in the Tasks slot of the record form, in My Work, on the admin Tasks page, as a column in collection browsers and queues, and in the daily summary. Every change writes a plain sentence to the task history ("Reassigned to Sam Lee", "Due moved to Oct 3", "Marked done").'
    },
    { type: 'h3', id: 'tasks-who-sees', text: 'Who can see a task' },
    {
      type: 'ul',
      items: [
        'A task is readable by anyone who can open its record: role permission, row filters and User Scopes all apply. A task on a record outside your scope answers 404.',
        'Without a record filter, a non-admin lists only tasks they were given, asked for, or that sit with one of their teams.',
        'Support requests (kind `support`) stay private to the person who asked and the administrators working them.'
      ]
    },
    { type: 'h3', id: 'tasks-creating', text: 'Creating a task' },
    {
      type: 'pre',
      code: `POST /api/tasks
{
  "collection": "orders",
  "item": "42",
  "title": "Attach the vendor quote",
  "description": "The PDF from the supplier",
  "assignee": "<user uuid>",        // or "team_id": 12 for a team task
  "due_date": "2026-10-09",
  "priority": "urgent",             // low | normal | urgent
  "done_when": [{ "field": "signed_quote", "op": "nnull" }]
}`
    },
    {
      type: 'ul',
      items: [
        'An assignee who is out of office with a working delegate is swapped for the delegate; the history says so.',
        'A team task has no assignee. Everyone on the team is told, it shows in their My Work "Your teams" lane, and the first person to press Pick it up (`POST /api/tasks/:id/claim`) takes it. A second claim answers 409.',
        '`done_when` closes the task by itself once the record matches every condition (ops eq, neq, in, nnull, null, gt, gte, lt, lte, plus related_some / related_none for child rows). It is checked after each write to the record and by an hourly sweep; the history reads "Closed automatically — Signed quote was entered".'
      ]
    },
    { type: 'h3', id: 'tasks-api', text: 'API' },
    {
      type: 'pre',
      code: `GET  /api/tasks?collection=&item=&assignee=me&status=active|open|in_progress|done|cancelled|all
                &priority=&due=overdue|today|week|none&search=&limit=
GET  /api/tasks/mine                 # open tasks assigned to you
GET  /api/tasks/team                 # unclaimed tasks on your teams
GET  /api/tasks/requested            # tasks you asked for, still open (and recently finished)
GET  /api/tasks/people?collection=&item=   # "On this record": current owners + people fields
POST /api/tasks/counts { collection, ids }  # { id: { open, overdue } } for a page of records
GET  /api/tasks/:id
GET  /api/tasks/:id/history
PATCH /api/tasks/:id   { title, description, assignee, due_date, priority, status, done_when }
POST /api/tasks/:id/complete
POST /api/tasks/:id/claim
POST /api/tasks/:id/nudge { note? }   # once a day; a second nudge answers 429 NUDGE_TOO_SOON
DELETE /api/tasks/:id`
    },
    {
      type: 'p',
      text: 'The SDK carries the same set (`listTasks`, `listTeamTasks`, `listRequestedTasks`, `readTaskHistory`, `readTaskCounts`, `createTask`, `updateTask`, `claimTask`, `nudgeTask`). In GraphQL every collection type has a `tasks(status: String)` field.'
    },
    { type: 'h3', id: 'tasks-record', text: 'Following the record' },
    {
      type: 'ul',
      items: [
        'Deleting a record cancels its open tasks; restoring it from trash reopens them.',
        "Merging two records moves the duplicate's tasks onto the record that stays.",
        'Filter any list by `$has_tasks` (open tasks) or `$has_tasks: "overdue"`; the collection browser and queue tables offer an Open tasks column with the same filter.'
      ]
    },
    { type: 'h3', id: 'tasks-reminders', text: 'Reminders and escalation' },
    {
      type: 'ul',
      items: [
        'At 07:30 each open task due tomorrow reminds its assignee once.',
        "A task overdue by `TASK_OVERDUE_ESCALATE_DAYS` (default 3) tells the person who asked for it and the assignee's manager, once.",
        'The daily summary lists your overdue and due-today tasks.',
        'From My Work, the "Waiting on others" lane lists tasks you asked for; Nudge reminds the assignee.'
      ]
    },
    { type: 'h3', id: 'tasks-automation', text: 'Automation' },
    {
      type: 'ul',
      items: [
        'Flow triggers `task-created`, `task-reassigned` and `task-completed` carry the task, the record and the people involved.',
        'Webhooks can subscribe to `nivaro_tasks` for the same three events.',
        'The flow op `task` and the rule action "Create a task" create one: a named assignee (id or email), the record\'s current owners (one task each), or a team; with a due offset in days, a priority and an optional `done_when`.',
        'Ask AI can propose a task ("remind Sam to attach the signed quote on order 42 by Friday"); nothing is created until you approve the card. Ask AI can also list your open tasks.'
      ]
    },
    { type: 'h3', id: 'tasks-status-workflow', text: 'Statuses' },
    {
      type: 'ul',
      items: [
        '`open` and `in_progress` are active: they count toward the open-task column, reminders and `$has_tasks`.',
        '`done` records who finished it (`completed_by`) and when.',
        '`cancelled` is what a deleted record does to its open tasks.'
      ]
    },
    { type: 'h3', id: 'tasks-ai-do', text: 'Let AI do this' },
    {
      type: 'p',
      text: 'When an administrator has turned it on (Settings → AI Features → Let AI do this), the assignee of an open task sees a sparkle button that asks AI to draft a plan for it — reviewed, approved and undoable like any Ask AI plan, with the outcome posted on the task. See the AI Features → Let AI do this section.'
    }
  ]
}

export const collabApprovals: DocSection = {
  id: 'approval-chains',
  label: 'Approval Chains',
  content: [
    { type: 'h1', id: 'approval-chains', text: 'Approval Chains' },
    {
      type: 'p',
      text: 'Define formal multi-step approval workflows for records. Approval chains enforce sequential sign-off: each step in the chain must approve before the next activates. A rejection immediately stops the chain and notifies the initiator. Approvers can add comments, and the full decision log is immutable.'
    },
    {
      type: 'h3',
      id: 'approvals-setup',
      text: 'Setting Up Approval Chains'
    },
    {
      type: 'p',
      text: 'Define a chain in Approvals → Create Chain. Specify the name, target collection, and ordered list of approvers (can be specific users or roles). Each step can have a custom label and optional due-date deadline.'
    },
    {
      type: 'pre',
      code: `POST /api/approvals/chains
{
  "name": "Purchase Order Sign-Off",
  "collection": "purchase_orders",
  "steps": [
    {
      "order": 1,
      "label": "Department Manager",
      "approver_type": "role",
      "approver_id": "role-dept-manager",
      "due_days": 3
    },
    {
      "order": 2,
      "label": "Finance Director",
      "approver_type": "user",
      "approver_id": "user-finance-cfo",
      "due_days": 5
    },
    {
      "order": 3,
      "label": "CEO Approval",
      "approver_type": "user",
      "approver_id": "user-ceo",
      "due_days": 7
    }
  ]
}

// Response
{
  "id": "chain-123",
  "name": "Purchase Order Sign-Off",
  "collection": "purchase_orders",
  "created_by": "user-456"
}`
    },
    {
      type: 'h3',
      id: 'approvals-instances',
      text: 'Starting and Managing Instances'
    },
    {
      type: 'p',
      text: 'Start an approval instance on a record to begin the chain. The first step activates immediately and its approver is notified.'
    },
    {
      type: 'pre',
      code: `POST /api/approvals/instances
{
  "chain_id": "chain-123",
  "collection": "purchase_orders",
  "item_id": "po-789"
}

// Response
{
  "id": "instance-456",
  "chain_id": "chain-123",
  "item_id": "po-789",
  "current_step": 1,
  "status": "in_progress",
  "created_at": "2026-06-15T10:30:00Z",
  "initiated_by": "user-initiator"
}`
    },
    {
      type: 'h3',
      id: 'approvals-decisions',
      text: 'Approving or Rejecting'
    },
    {
      type: 'pre',
      code: `POST /api/approvals/instances/instance-456/decide
{
  "decision": "approve",
  "comment": "Looks good, confirmed budget exists"
}

// Or reject
{
  "decision": "reject",
  "comment": "Need updated vendor quotes before approval"
}

// Response
{
  "id": "decision-789",
  "instance_id": "instance-456",
  "step": 1,
  "decision": "approve",
  "decided_by": "user-manager",
  "decided_at": "2026-06-15T14:20:00Z",
  "comment": "Looks good, confirmed budget exists"
}`
    },
    {
      type: 'h3',
      id: 'approvals-status-flow',
      text: 'Status Flow'
    },
    {
      type: 'ul',
      items: [
        'in_progress: chain is active, waiting on current step approver',
        'approved: all steps approved; chain complete',
        'rejected: a step rejected the request; chain halted, cannot proceed',
        'expired: due-date deadline passed on a step; manually approve/reject required'
      ]
    },
    {
      type: 'h3',
      id: 'approvals-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `POST /api/approvals/chains
  Create chain (admin)

GET /api/approvals/chains?collection=X
  List chains for collection

PATCH /api/approvals/chains/:id
  Update chain (admin)

DELETE /api/approvals/chains/:id
  Delete chain (admin)

POST /api/approvals/instances
  Start new instance on a record

GET /api/approvals/instances?item=X&collection=Y
  Get instance for a record

POST /api/approvals/instances/:id/decide
  Approve or reject current step

GET /api/approvals/decisions?instance=X
  Get all decisions (audit log)`
    },
    {
      type: 'h3',
      id: 'approvals-ui',
      text: 'UI Components'
    },
    {
      type: 'ul',
      items: [
        'ApprovalPanel on item edit: shows all steps (pending/approved/rejected), current step highlighted, decide button for approver',
        'Approvals page: master list of all chains and active instances per collection',
        'Decision badges: checkmark (approved), X (rejected), clock (pending), alert (expired)'
      ]
    },
    {
      type: 'note',
      text: 'Rejections are terminal — once a step rejects, the entire instance cannot proceed. Create a new instance to restart.'
    }
  ]
}

export const collabItemLocking: DocSection = {
  id: 'item-locking',
  label: 'Item Locking & Presence',
  content: [
    { type: 'h1', id: 'item-locking', text: 'Item Locking & Presence' },
    {
      type: 'p',
      text: 'Prevent simultaneous editing conflicts with record edit locks. A lock is held only while the person is actually editing: their first real edit takes it, and it is let go the moment they leave — the tab is hidden, the browser window loses focus (for more than about 1.5 seconds; focus moving into a popover or an embedded frame on the page does not count), they switch to Summary mode, navigate away, close the page, or an administrator\'s View-as ends. Coming back to the tab in Edit mode takes it back silently; if someone else took it meanwhile, the form turns read-only naming them and keeps the unsaved changes. On the server a lock is a 30-second lease the open form renews every 10 seconds, so a crashed or sleeping browser frees the record within half a minute, and where the server can see every live connection (the realtime board) a holder who has had no connection and no heartbeat for 20 seconds holds nothing at all (a deploy or a network blip that drops their connection for a few seconds never takes it from them). Other users attempting to edit a held record see an amber banner and the form switches to read-only; saves over a live lock are refused with 409 RECORD_LOCKED. A move (Submit, Cancel, any pipeline transition) while someone else holds a live lock is refused the same way with `move_anyway: true` and the editor\'s name; the record page offers "<move> anyway", which re-sends it with `lock_ack: true`, and the editor is then told who moved the record, where to, and whether their unsaved changes can still be saved (socket event `lock:moved`). Bulk moves skip a record someone is editing. Typing in a line\'s row editor or the "Edit N selected…" dialog holds the lock until that change is applied or dropped.'
    },
    { type: 'h3', id: 'draft-recovery', text: 'Unsaved-draft recovery' },
    {
      type: 'p',
      text: 'The record form keeps a copy of your unsaved work in the browser (IndexedDB, per record and per user): the fields you changed, staged grid rows, edits and removals, and staged relation links — written about a second after each change and removed the moment the form is clean, saved, or you discard it. If the tab crashes, the session expires or you navigate away, the next time you open that record (or the new-record form for that collection) a banner offers "Restore your unsaved changes from N min ago" with the diff (field: was → will be) and staged counts; nothing is applied until you choose Restore. A draft whose values now match the saved record is dropped silently, and the banner flags when the record changed underneath the draft. On a new-record form only the fields you actually touched are kept — layout defaults and prefills are not treated as your work.'
    },
    {
      type: 'h3',
      id: 'item-locking-how-it-works',
      text: 'How Locking Works'
    },
    {
      type: 'ul',
      items: [
        'User makes the first real edit → client POSTs to acquire the lock with `beat_ms: 10000`',
        'Lock created in `nivaro_item_locks` with a 30-second lease (`expires_at`); a client that does not send `beat_ms` (built before 2026-10-28, 60 s heartbeat) gets 150 s',
        'Client heartbeat every 10 seconds pushes `expires_at` forward by the lease',
        'Tab hidden, window blurred (~1.5 s), Summary mode, navigate away or page close → the lock is released (a keepalive `POST …/lock/release` when the page may be going away)',
        'Back in Edit mode on the focused tab → the lock is taken again silently',
        'If the lock is held by someone live, the acquiring user gets 409 Conflict with holder info',
        'A lock with no heartbeat inside its lease, or whose holder the realtime board knows has had no connection and no heartbeat for 20 seconds, holds nothing: it reads as free, is free to take, and refuses no save or transition',
        'Stopping a View-as (DELETE /api/auth/masquerade) releases the locks taken through that View-as'
      ]
    },
    {
      type: 'h3',
      id: 'item-locking-api',
      text: 'API Reference'
    },
    {
      type: 'pre',
      code: `GET /api/item-locks/:collection/:item/lock
  # Get current lock state

{
  "data": null,  // Item is free (can acquire)
  "disabled": false
}

// OR (if locked)

{
  "data": {
    "user_id": "user-123",
    "locked_by_name": "Sarah Chen",
    "locked_at": "2026-06-15T10:00:00Z",
    "expires_at": "2026-06-15T10:05:00Z",
    "is_mine": false,
    "may_take_over": false  // true when the caller may break this lock
  },
  "disabled": false
}

// Every per-item lock route answers 404 when the caller cannot read the
// record (or the id cannot exist) — a lock never reveals who is editing a
// record you can't see. Releasing your own lock is always allowed.`
    },
    {
      type: 'pre',
      code: `POST /api/item-locks/:collection/:item/lock
  # Acquire lock (or refresh if already held)

// Success (200)
{
  "data": {
    "user_id": "current-user",
    "is_mine": true,
    "expires_at": "2026-06-15T10:05:00Z"
  }
}

// Conflict (409) — already locked by someone else
{
  "error": "Item is locked",
  "data": {
    "locked_by_name": "Sarah Chen",
    "expires_at": "2026-06-15T10:05:00Z",
    "may_take_over": false
  }
}`
    },
    {
      type: 'pre',
      code: `POST /api/item-locks/:collection/:item/heartbeat
  # Body { idle_seconds, beat_ms } — renews the lease (30 s when beat_ms ≤ 15000, else 150 s).
  # Called every 10 s while the form is the focused, visible edit surface

DELETE /api/item-locks/:collection/:item/lock
  # Release lock (called on close/navigate away)
  # Admin can use ?force=true to break any lock

POST /api/item-locks/:collection/:item/lock/release
  # Release your own lock — the same as DELETE, but safe for
  # navigator.sendBeacon when a tab is closing`
    },
    {
      type: 'h3',
      id: 'item-locking-configuration',
      text: 'Per-Collection Configuration'
    },
    {
      type: 'p',
      text: 'Locking can be enabled/disabled per collection in Collections → ✏ Edit on the collection → Settings → "Item locking". Default is ON.'
    },
    {
      type: 'pre',
      code: `GET /api/item-locks/config/:collection
  # { item_locking_enabled: boolean }

PATCH /api/item-locks/config/:collection
  # { item_locking_enabled: false } — admin only
  # Disabling immediately releases all active locks`
    },
    {
      type: 'h3',
      id: 'item-locking-ui-behavior',
      text: 'UI Behavior'
    },
    {
      type: 'ul',
      items: [
        'Amber banner: "Being edited by Sarah Chen (expires in 4 min 30 sec)"',
        'Form switches to read-only when locked by someone else',
        'Admin sees "Take over" button in banner to force-acquire lock',
        'Heartbeat interval: 10 seconds; lease: 30 seconds (a crashed or sleeping browser frees the record within half a minute)',
        'If disabled returns true, all lock UI is suppressed silently'
      ]
    },
    {
      type: 'h3',
      id: 'item-locking-presence',
      text: "Presence (Who's Viewing)"
    },
    {
      type: 'p',
      text: 'The presence feature tracks all users currently viewing a record (not just editing). It is powered by Socket.io room subscriptions and appears as a list of avatars in the item header.'
    },
    {
      type: 'pre',
      code: `GET /api/presence/:collection/:item
  # Returns list of users currently viewing

{
  "viewers": [
    {
      "user_id": "user-123",
      "name": "Sarah Chen",
      "avatar_url": "...",
      "viewing_since": "2026-06-15T10:15:00Z",
      "is_editing": true  // has active lock
    },
    {
      "user_id": "user-456",
      "name": "John Smith",
      "avatar_url": "...",
      "viewing_since": "2026-06-15T10:20:00Z",
      "is_editing": false  // read-only view
    }
  ]
}`
    },
    {
      type: 'note',
      text: 'Presence uses Socket.io — updates are real-time. Presence data is NOT persisted; it reflects active connections only.'
    }
  ]
}

export const collabNotificationsCenter: DocSection = {
  id: 'notifications-center',
  label: 'Notifications Center',
  content: [
    { type: 'h1', id: 'notifications-center', text: 'Notifications Center' },
    {
      type: 'p',
      text: 'Beyond the bell dropdown, the /notifications page is a full paginated inbox of every notification — filter by status, jump to the related record, and mark all as read in one click.'
    },
    {
      type: 'ul',
      items: [
        'Paginated list with sender, subject, message, and relative timestamp.',
        'Click a notification to open its collection/item; it is marked read automatically.',
        '"Mark all read" clears the unread counter everywhere (bell included).'
      ]
    },
    { type: 'h3', text: 'Priority lanes' },
    {
      type: 'p',
      text: 'Every notification sits in one of three lanes. Critical (SLA escalations, maintenance, failing monitors — they bypass every mute and quiet hour), Needs you (something asks THIS person to act: a task, an approval, an access request, a mention, an SLA clock, a record they currently own moving state, any row with an inline action), and FYI (everything else). The bell badge counts only the first two — FYI rows sit in the inbox without pulling the eye; the badge turns red while a Critical row is unread. The bell offers Needs you / FYI / All tabs, the Notifications page a lane strip (Critical / Needs you / FYI) beside the unread/read/snoozed filters. Lanes are stamped at write time (ownership resolved once, per recipient); rows from before lanes existed were backfilled from their subject and kind.'
    },
    {
      type: 'pre',
      code: `GET /api/notifications/unread-count
→ { "unread": 7, "attention": 3, "lanes": { "critical": 1, "needs_you": 2, "fyi": 4 } }

GET /api/notifications?lane=attention|critical|needs_you|fyi&category=workflow`
    },
    { type: 'h3', text: 'Delivery status — where did this go?' },
    {
      type: 'p',
      text: 'Each inbox row shows small chips per channel: In-app (landed / skipped and why), Push (sent · time / no browser registered / held by quiet hours or the matrix / failed), Email (sent · time / held for your daily summary / off for the category / dropped by mail test mode / no address / failed with the SMTP reason) and SMS. The email chip links to the mail-log row that recorded the send. Hover any chip for the reason — the same reason the test bench simulator would give. The record is written by notifyUser as each channel reports back (`delivery` on GET /notifications); rows from older writers carry only the in-app chip.'
    },
    { type: 'h3', text: 'Replying from the notification' },
    {
      type: 'p',
      text: 'A chat mention offers Reply — an inline box that posts straight back into the room. A mention in a record note offers Reply onto the record\'s thread. A workflow-transition notification offers "Comment on this", which adds a note to the record (the row stays unread; commenting is not acknowledging). Reply actions are server-declared like every inline action (`actions[].input` names the field the box fills) so hosts stay domain-blind; the normal permissions apply — posting on a record needs create rights on its collection.'
    },
    { type: 'h3', text: 'Notices that need acknowledgement' },
    {
      type: 'p',
      text: 'A flow "Send notification" step (Needs acknowledgement), or an extension passing `ack_required: true` to `notifyUser`, marks a notice as needing an explicit Acknowledge. It shows an Acknowledge button in the bell and the notification center, stays pinned above the lists until acknowledged (reading it does not count), reminds by push after 4 hours and tells the recipient\'s manager after 24 hours. The sender sees who has and has not acknowledged in the Sent view.'
    },
    { type: 'h3', text: 'Keeping the inbox tidy' },
    {
      type: 'p',
      text: 'In the notification center: select rows (or everything matching a filter) to mark read, snooze, archive or open their records in tabs; "Archive everything read and older than N days" in one action, or turn on automatic clean-up. Archived notifications stay searchable under the Archived filter. In Profile > Notification rules: pick a sound per category (or none) on top of the global sound; a card suggests muting categories you mostly never open, with undo; and every rule change shows what last week would have looked like (in-app, push and email counts) replayed through the same delivery decision the sender uses.'
    },
    { type: 'h3', text: 'Channel fallback chain (if it stays unread)' },
    {
      type: 'p',
      text: 'Snooze: a notification can sleep for an hour, until tomorrow 8am, until next week — or, when it is about a record, until the record changes. "Until the record changes" wakes it the moment someone else writes a field on that record or moves it to another pipeline state (your own edits do not wake it); it returns unread in the inbox and the bell. `POST /api/notifications/:id/snooze` with `{ "until": "<iso>" }`, `{ "until_change": true }`, or `{ "until": null }` to wake it now.'
    },
    {
      type: 'p',
      text: 'Profile → Notification rules → "If it stays unread": per category, how long an in-app notification may sit unread before it climbs to a browser push, then to an email — one notification escalating channels, stopping the moment it is read or snoozed. Each step fires once, and a channel that already delivered the row at send time is not repeated (an email sent immediately is never re-sent as an escalation). Only rows from the last 7 days are considered, so switching the rule on does not replay an old inbox. Runs every 5 minutes (`notification-escalation` cron); the escalation shows as an extra chip on the row.'
    },
    {
      type: 'pre',
      code: `PATCH /api/users/me/preferences
{ "notification_prefs": { "escalation": { "workflow": { "push_after_min": 60, "email_after_min": 240 } } } }`
    },
    { type: 'h3', text: 'Notification rules (per-category channels)' },
    {
      type: 'p',
      text: 'Profile → Notification rules is one matrix over the notification categories (mentions, workflow & approvals, SLA & escalations, field watches, alerts, anomaly detections, reports, system & digests, everything else) with three channels per row: In-app (the bell inbox row), Push (browser push to your registered devices), and Email. The "?" badge on each column header explains that channel, and the one beside each category name lists what that category covers.'
    },
    {
      type: 'ul',
      items: [
        'Email per category is Individual email (sent as it happens, deferred only during your quiet hours), Daily summary (held and delivered once in the daily action summary), or No email (dropped — the in-app row still lands).',
        'Precedence with a subscription\'s own delivery setting: the subscription is the more specific one and wins. A subscription set to Instantly emails as it happens even when its category is on Daily summary (No email and quiet hours still apply); a subscription on Daily or Weekly summary rides the daily action summary at your delivery hour (weekly on Mondays), and items from a category set to No email are left out of it. There is one morning email — the old separate "daily digest" is folded into the action summary.',
        'The Daily action summary block on the same card sets the delivery hour (Eastern time), a compact layout, and a "send me a test summary now" button. Anyone with at least one category on Daily summary receives the digest.',
        'Critical subjects (SLA escalations, maintenance notices, failing monitors) always email immediately regardless of the matrix.',
        'The legacy Profile → Email delivery card is gone; its instant/daily toggle maps onto the "All email" quick buttons.',
        'Notifications & alerts (the sources list below the rules) shows, under every source, whether it fires on an event or on a schedule — and the schedule in words ("Scheduled · At 08:00 AM, only on Monday"), read from the live cron roster so an overridden schedule reads correctly.',
        'Every email leaves through the same sender, so cron-driven mail (scheduled reports, report and view digests, alert checks, anomaly sweeps, SLA escalations, coverage notices, flow mail ops) follows the same rules. Senders pass an explicit category; a flow mail op can set `category` in its options.'
      ]
    },
    {
      type: 'pre',
      code: `PATCH /api/users/me/preferences
{ "notification_prefs": { "matrix": { "workflow": { "inapp": true, "push": false, "email": "daily" } } } }`
    },
    { type: 'h3', id: 'notification-role-defaults', text: 'Default notification rules by role' },
    {
      type: 'p',
      text: 'Roles → a role → Notification defaults sets the starting notification rules for everyone in that role — categories, channels, quiet hours, daily summary or individual email, and the "if it stays unread" steps — with the same editor people use on their Profile. A person\'s own Profile → Notification rules win for every value they set; everything they never set follows their role. Nothing is copied onto people: the rules are merged when each notification is decided, so moving someone to another role brings that role\'s defaults at once for anything they never set.'
    },
    {
      type: 'ul',
      items: [
        'On Profile → Notification rules, a value that comes from the role carries a small "R" mark. Changing it makes it the person\'s own; the reset arrow on a row (or "Use the role defaults for everything") puts it back on the role.',
        'Clearing quiet hours over a role\'s window stores "no quiet hours" for that person; "Use the role\'s" goes back to the role window. Setting an escalation step to never over a role step that escalates stores an explicit never.',
        "A person's account-wide daily email choice beats a role's email mode; Individual email is the system default and never shadows the role.",
        "Notification Bench → simulate shows, per channel, which layer decided it: their own rules, the role default (named), or the system default — and the person's own and role rows side by side.",
        'Role defaults are configuration (promoted between instances with roles). Deleting a role deletes its defaults.'
      ]
    },
    {
      type: 'pre',
      code: `GET    /api/notifications/role-defaults/:roleId   (admin) → { role, rules, updated_at, updated_by, members }
PUT    /api/notifications/role-defaults/:roleId   (admin) { "rules": { "quiet_start": "22:00", "quiet_end": "07:00",
         "matrix": { "workflow": { "push": false, "email": "daily" } },
         "escalation": { "sla": { "push_after_min": 60 } } } }
DELETE /api/notifications/role-defaults/:roleId   (admin) → 204, back to the system defaults
GET    /api/notifications/my-rule-defaults        → { role, rules } for the signed-in person`
    },
    { type: 'h3', id: 'notification-why', text: 'Why did I get this?' },
    {
      type: 'p',
      text: 'Every bell and inbox row has a "Why?" that names the path that sent it — a record watch, a subscription, owning the record\'s current state, an @mention, an alert subscription, a direct message, a task or flow, or your role\'s default rules — and, per channel, the rule that picked it (the category rule, quiet hours, a critical bypass, daily summary) with the layer it came from: your own rules, the role default (named), or the system default. Unread-escalation steps that fired later are listed too. Links go to your subscriptions (for watches, subscriptions and alerts) and to Profile → Notification rules.'
    },
    {
      type: 'ul',
      items: [
        'The answer is what happened, not a re-simulation: it is stored on the row (`nivaro_notifications.delivery_reason`) when the delivery decision runs. Rows written before that say "Sent before reasons were recorded" and show what the row itself still knows.',
        'Profile → Notification rules → "Test my rules" runs the Notification Bench simulate for the signed-in person only — pick a category and "right now" or "tonight at 11 PM" to see each channel\'s outcome and the deciding rule. Nothing is sent.'
      ]
    },
    {
      type: 'pre',
      code: `GET  /api/notifications/:id/why        → { recorded, reason: { path, category, critical, role, layers, channels, rules, escalation? }, why, delivery }
                                           own notifications only (404 otherwise)
POST /api/notifications/test-my-rules  { "category": "workflow", "email": true, "at": "<ISO, optional>" }
                                         → { decision, layers, role, quiet_hours, push_subscriptions } for the caller`
    },
    { type: 'h3', id: 'notification-changes', text: 'What changed, in the notification' },
    {
      type: 'p',
      text: 'A notification about a change to a record shows the changed fields old → new when you open it — "What changed" (or "N changes") under the row in the bell and the inbox, and "See what changed" in its email, which opens the inbox on that notification. The values are read when you open it, as you: from the record revision the notification points at and the one before it, through your own read of the record, so a field you may not see never shows and a record you can no longer open shows nothing. The live push and the stored row carry ids and field names only.'
    },
    {
      type: 'ul',
      items: [
        'Long text shows a short diff — only the part that moved, with a little context either side; rich text is compared as text.',
        "Links to other records show their labels, read as you (a record you cannot open shows its collection's name, never its id).",
        'A record that was just created has nothing earlier to compare; a notification with no revision from its time says the changes were not kept.'
      ]
    },
    {
      type: 'pre',
      code: `GET /api/notifications/:id/changes   own notifications only (404 otherwise; 404 when you cannot open the record)
→ { collection, item, revision_id, at, notified_at, first_revision,
    changes: [{ field, label, type, old, new, old_label?, new_label?, diff?: { lead, removed, added, trail } }] }`
    },
    { type: 'h3', text: 'Record bundles in the bell' },
    {
      type: 'p',
      text: 'Unread rows that name the same record fold into one bell entry — "3 things on REQ-1042" — with the categories as chips and the most urgent lane colouring the row. The chevron expands the rows (each keeps its own actions), clicking the bundle opens the record, and the check marks the whole bundle read in one call. The Notifications page does the same behind "Group by record" (on by default). `GET /api/notifications?bundle=record` returns `bundles` ([{collection, item, label, count, unread, lane, categories, newest, url, ids, rows}]) beside `data`, which then holds only the rows that stayed single; a lone row about a record is never bundled. `total`, `/count` and `/unread-count` are unchanged — a bundle presents rows, it does not reduce them. The label is never a bare id: the friendly id, else the display label, else — for a record deleted since — its trash snapshot\'s label with a "deleted" chip (`deleted: true`, no Open link), else "<Singular> #<id>"; `collection_label` carries the singular name for the chip beside it. Collection-wide subscription rows name the record the same way ("updated PRB1 (regions)").'
    },
    {
      type: 'h3',
      id: 'notification-done-by-itself',
      text: 'Done by itself when someone handles it'
    },
    {
      type: 'p',
      text: 'A notification that asked you to do something turns done on its own once it is handled, by you or by anyone else. It keeps its place, counts as read (the bell number drops), and shows one quiet line with a tick: "Approved by Beth · 10:42 AM", "Moved to Review by Beth", "Done by you". Its action buttons go away. Your open tabs update at once.'
    },
    {
      type: 'ul',
      items: [
        'A request to act on a record step (you own the step, or a workflow or SLA ask) is done when the record moves to another step. If you made the move and still own the new step, yours stays open.',
        'A task notification (assigned, team, reminder, overdue) is done when the task is completed.',
        'An approval request is done when someone decides that step: "Approved by …" or "Rejected by …".',
        'A support request notification is done when the request is closed or cancelled.',
        'A notification that asks you to acknowledge it is never closed for you, and FYIs, mentions and messages are never touched.'
      ]
    },
    {
      type: 'p',
      text: 'The daily summary email checks again just before it goes out: anything handled since it was queued is left out, and a summary with nothing left in it is not sent.'
    },
    { type: 'h3', id: 'notification-fold', text: 'Several updates, one notification' },
    {
      type: 'p',
      text: 'When updates about one record arrive close together, they fold into one notification instead of stacking up: "3 updates on CM26-79704: moved to Review, 2 comments". While the newest unread update about a record is less than 10 minutes old, the next one rewrites it: it moves to the top, the bell still counts one, and no second phone alert goes out. "3 updates" under the row lists each of them, newest first. Only FYI updates fold; anything that asks you to act, a mention, or an acknowledgement always stays its own notification. Once you have read it, the next update starts a new one.'
    },
    { type: 'h3', id: 'bulk-change-notice', text: 'One notice for a bulk change to your records' },
    {
      type: 'p',
      text: 'When someone else changes many of your records at once — a bulk update, a bulk move, an import — you get ONE notification instead of one per record: "Beth updated 12 of your records (Amount, Status)". "Your records" are the ones you created and the ones whose current step you own. The notice opens the collection list showing exactly those records (the first few dozen when there are very many). It appears a few seconds after the action settles, and only when at least 5 of your records were touched (the instance setting `BULK_NOTICE_MIN` changes the 5). It is an FYI in the "Watched records" category, so your notification rules, mutes, quiet hours and role defaults decide whether, and how, it reaches you — read at the moment it is sent. It only counts records you can open and names only fields you can read. You are never told about your own bulk changes. Records you watch or subscribe to fold in the same way: when a bulk action touches at least that many of them you get one "Beth updated 12 records you watch (Amount, Status)" notice instead of one per record; with fewer you keep the per-record notices exactly as before. Because the per-record notices of a watch are held until the action settles, the single notice arrives about 20 seconds after it.'
    },
    { type: 'h3', id: 'record-panel-new-count', text: '"2 new" on Comments and Tasks' },
    {
      type: 'p',
      text: 'On a record, a folded Comments or Tasks panel shows "2 new" beside its name when other people added comments, or added or finished tasks, since you last had that panel open on that record. It updates live and clears when you open the panel. The mark is kept in your browser per record; the first time you see a record it starts from that moment, so an old record never opens on a pile of "new".'
    },
    {
      type: 'pre',
      code: `GET /api/notifications → each row carries
  resolved:   { on: step|task|approval|ticket, by, by_name, at, text } | null
  fold_count: number | null          (detail.fold.items = the folded updates, newest first)
Socket (your own room only, ids, never text):
  notification:retired { ids, resolved: true, collection?, item? }  +  read:changed { kind: 'notifications' }`
    },
    { type: 'h3', text: 'As it was — what they saw when notified' },
    {
      type: 'p',
      text: 'A notification about a record remembers the record\'s revision current at send time (`revision_id`, stamped by notifyUser). "As it was" on a bell or inbox row opens a sheet with the record as it stood then beside the record now; fields that changed since are marked with an amber dot and listed first. Older rows (or a purged revision) fall back to the newest revision written before the notification; a record with no revision from that time says "No snapshot from that time" and shows the current values. `GET /api/notifications/:id/as-it-was` answers `{snapshot, current, changed_fields, fields, labels, revision_id, at}` for the caller\'s own row; `current` is read as the caller, so a record they can no longer open answers 403/404 and the snapshot is never shown without it. Scalar and link fields only — related sets are not compared.'
    },
    { type: 'h3', text: 'Sending a notification (user to user)' },
    {
      type: 'p',
      text: 'Any authenticated user can send an in-app notification to another active user — built for chat @mentions and similar frontend features. The sender is always the authenticated caller, and delivery rides the full channel stack: the inbox row, a live Socket.io `notification:new` event, and browser push for users with a registered subscription.'
    },
    {
      type: 'pre',
      code: `POST /api/notifications
Authorization: Bearer <token>
Content-Type: application/json

{
  "recipient": "<user uuid>",
  "subject": "Jane mentioned you in General chat",
  "message": "optional body, max 500 chars",
  "collection": "orders",   // optional record link
  "item": "123"                // optional record link
}

→ 201 { "ok": true }
→ 400 { "error": "recipient and subject are required" }
→ 404 { "error": "Recipient not found" }`
    }
  ]
}

export const collabUserActivityFeed: DocSection = {
  id: 'user-activity-feed',
  label: 'User Activity Feed',
  content: [
    { type: 'h1', id: 'user-activity-feed', text: 'User Activity Feed' },
    {
      type: 'p',
      text: 'An "Activity" button in the user editor and profile page header opens a right sidebar with a full chronological timeline of everything that user has done: item mutations, workflow transitions, logins, lock acquire/release — including the IP address for each event.'
    },
    {
      type: 'ul',
      items: [
        'Entries are grouped by calendar date with a sticky date separator and a vertical connector line.',
        'Every row is the shared activity sentence, with records named as the viewer may read them: a link-table write reads "Removed Division Zone 1 from Workflow CM26-79704", and the link rows one write made on one record fold into one line ("Changed Division on Workflow CM26-79704: Zone 1 → Zone 2"; several kinds are listed, with "Show each step").',
        'Access changes made TO the person by someone else show too, marked "Their access": access-request grants (full and partial) and declines, User Scopes changes, role and status changes, first-access authorisation and copied access — e.g. "Access granted to Workflow CM26-365984 by Rob Lee · Added CHI to their Region filter". Older grants show too: they are found through the person\'s own access requests.',
        'Action chips at the top use plain words (Opened, Edited, Signed in, Access granted…) and act as one-click filters; the collection filter folds link tables into their parent.',
        'Filter bar: action select, collection text input, sort toggle (newest/oldest first). Chip count badge shows active filters.',
        'Collection and item values link directly to the record; clicking navigates and closes the sidebar.',
        'Load-more pagination — 50 entries per page, infinite scroll.',
        'Visible to admins on the user editor; visible to the own user on their profile page.'
      ]
    },
    {
      type: 'pre',
      code: `GET /api/user-activity/:userId
  ?page=1&limit=50
  &action=create        # filter by action type
  &collection=orders    # filter by collection name
  &date_from=2025-01-01 # ISO date lower bound
  &date_to=2025-12-31   # ISO date upper bound
  &sort=asc             # asc | desc (default desc)
  &access=0             # leave out access changes made to the person

GET /api/user-activity/:userId/summary
  # returns { total, actions: [{action, count}], collections: [{collection, count}] }

# An access change made to the person by someone else carries
#   about_them: true, summary, detail, by
#   e.g. { "summary": "Access granted to Workflow CM26-365984 by Rob Lee",
#          "detail": "Added CHI to their Region filter", "by": "Rob Lee" }`
    },
    {
      type: 'note',
      text: 'Both endpoints require admin access. The summary endpoint drives the clickable action chips — it is fetched once when the panel opens and is not re-fetched on filter changes.'
    },
    { type: 'h2', id: 'user-activity-what-they-did', text: 'What they did' },
    {
      type: 'p',
      text: 'The person page\'s "What they did" tab (administrators, and each person on their own page) lists the trail by day, then collection, in plain words: "Workflows — Edited · Approved · Opened 3". Link tables fold into their parent collection. A group opens to readable lines: repeated opens of one record are one line ("Opened Workflow CM26-372916 · Fiber build 4×"), the link rows one edit wrote ride that edit ("Changed Amount · Division Zone 1 → Zone 2"), and a record the viewer cannot read is "a workflow record" — never its id. The CSV export keeps the raw ids.'
    },
    {
      type: 'pre',
      code: `GET  /api/activity/people/:userId/summary?days=30&tz=America/New_York
  # days[].collections[] = { collection, label, count, parts: [{verb, count}] }
GET  /api/activity/people/:userId/entries?day=2026-11-12&collection=workflows&tz=…
  # { data: [{ key, ids, at, first_at?, count, verb, kind, target, detail, note?, record }], truncated }
POST /api/activity/people/:userId/export {days, tz}   # CSV, logged as activity-export`
    }
  ]
}

export const collabKeyboardShortcuts: DocSection = {
  id: 'keyboard-shortcuts',
  label: 'Keyboard Shortcuts',
  content: [
    { type: 'h1', id: 'keyboard-shortcuts', text: 'Keyboard Shortcuts' },
    {
      type: 'p',
      text: 'The admin UI is fully keyboard-navigable. Press ? anywhere to open the shortcut overlay. Navigation uses two-key sequences (press g, then a letter). All bindings are rebindable from the overlay and persisted in localStorage.'
    },
    {
      type: 'table',
      head: ['Shortcut', 'Action'],
      rows: [
        ['?', 'Show / hide the shortcut overlay'],
        ['Cmd+K / Ctrl+K', 'Global search palette'],
        ['g then c', 'Go to Collections'],
        ['g then d', 'Go to Dashboard'],
        ['g then n', 'Go to Notifications']
      ]
    },
    {
      type: 'note',
      text: 'Custom bindings are stored per browser in localStorage — use the overlay\'s "Reset to defaults" to restore.'
    }
  ]
}

export const collabSmsPush: DocSection = {
  id: 'sms-push-channels',
  label: 'SMS / Push Channels',
  content: [
    { type: 'h1', id: 'sms-push-channels', text: 'SMS & Push Notification Channels' },
    {
      type: 'p',
      text: 'Notifications can be delivered over SMS (and push) in addition to in-app and email. SMS uses Twilio, configured entirely through environment variables; the shared notifyUser service routes a notification to every channel the recipient has enabled.'
    },
    {
      type: 'pre',
      code: `# .env
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_FROM=+15551234567`
    },
    {
      type: 'ul',
      items: [
        'Users opt into channels per notification type in their profile.',
        'notifyUser() in the services layer fans out to in-app, email, SMS, and push based on those preferences — extensions can call it too.',
        'When TWILIO_* is unset, the SMS channel is a silent no-op.'
      ]
    }
  ]
}

export const collabMessageActions: DocSection = {
  id: 'message-actions',
  label: 'Slack / Teams Message Actions',
  content: [
    { type: 'h1', id: 'message-actions', text: 'Slack / Teams Message Actions' },
    {
      type: 'p',
      text: 'Notifications pushed to Slack or Microsoft Teams can carry actionable buttons — Approve, Reject, and View — rendered as Adaptive Cards. Button callbacks are HMAC-signed so a forged request cannot approve anything.'
    },
    {
      type: 'pre',
      code: `// Callback endpoint hit by Slack/Teams buttons
POST /api/message-actions/callback
// payload contains the action + a signed token binding it to
// the record, the action, and an expiry — verified server-side`
    },
    {
      type: 'ul',
      items: [
        'Approve/Reject buttons drive approval-chain decisions or workflow transitions directly from chat.',
        'View deep-links into the admin UI item editor.',
        'Signatures use HMAC-SHA256 with a server-side secret; expired or tampered tokens are rejected.'
      ]
    }
  ]
}

export const collabTeamsBot: DocSection = {
  id: 'teams-bot',
  label: 'Teams Bot',
  content: [
    { type: 'h1', id: 'teams-bot', text: 'Teams Bot' },
    {
      type: 'p',
      text: 'The Teams bot puts Nivaro inside Microsoft Teams. People get notifications as cards they can act on, ask questions in a chat or a channel, and run a few commands. Everything the bot does, it does as that person, with their own access: it never sees or changes more than they could in Nivaro itself.'
    },
    { type: 'h2', id: 'teams-bot-people', text: 'How people are matched' },
    {
      type: 'p',
      text: 'Nivaro matches a Teams person to a Nivaro user by their Microsoft Entra object id, which Nivaro records the first time that person signs in with Microsoft. It never matches on email address or display name. Someone Nivaro cannot match gets a Connect link in the chat; the link asks them to sign in with the same Microsoft account Teams knows them by, and refuses a different one.'
    },
    { type: 'h2', id: 'teams-bot-notifications', text: 'Notifications' },
    {
      type: 'p',
      text: 'Teams is a delivery channel like email or push, and it is opt-in per category: each person turns it on under Profile → Notification rules. Teams notifications follow quiet hours and Do not disturb. In the chat, "mute 1h" pauses them for an hour and "unmute" resumes them.'
    },
    {
      type: 'ul',
      items: [
        'Approve and Reject on an approval card. Reject asks for a reason first.',
        'Up to three one-click transitions, only the ones the record offers in its list-row menu. A transition that needs the form shows "Open in Nivaro" instead.',
        'Acknowledge on notifications that ask for it.',
        'A card whose action was already decided (by anyone, in any app) refreshes to show the result instead of deciding twice.'
      ]
    },
    { type: 'h2', id: 'teams-bot-ask', text: 'Asking questions' },
    {
      type: 'p',
      text: 'Message the bot in a chat and it answers from Nivaro data using the asker\'s access. In a channel, mention the bot. A channel answer is posted in the thread only when the channel is a standard channel, every member is matched to a Nivaro user, and each of them may see the data in the answer. In any other case the bot replies "Sent you the answer privately" and the answer goes to a 1:1 chat with the asker. Shared and private channels always answer privately.'
    },
    { type: 'h2', id: 'teams-bot-commands', text: 'Commands' },
    {
      type: 'table',
      head: ['Command', 'What it does'],
      rows: [
        ['help', 'Lists the commands. Anything that is not a command is treated as a question.'],
        ['my work', 'Link to My Work in Nivaro.'],
        ['mute 1h / unmute', 'Pause or resume Teams notifications.'],
        ['link', 'Confirms this Teams account is connected.'],
        ['unlink', 'Disconnects this Teams account from Nivaro.'],
        ['settings', 'Choose which notifications reach Teams (Profile → Notification rules).']
      ]
    },
    { type: 'h2', id: 'teams-bot-setup', text: 'Setup' },
    {
      type: 'p',
      text: 'The bot is never on by itself. An administrator configures it under Settings → Microsoft → Teams bot and switches it on. It is off in Nivaro Cloud.'
    },
    {
      type: 'ul',
      items: [
        'Register the bot application in Microsoft Entra (a Teams bot with a client secret) and note the application id, the secret and your tenant id.',
        'Create an Azure Bot resource for that application. Set its messaging endpoint to https://<your public host>/api/teams/messages and turn on the Teams channel.',
        'Make sure a public HTTPS path reaches that one URL. Microsoft calls it from the internet; the rest of Nivaro does not need to be exposed.',
        'In Settings → Microsoft → Teams bot, enter the application id, secret (masked once saved), tenant id and app type (MultiTenant or SingleTenant), then switch the bot on. Use Send test to check it.',
        'Choose Download Teams app package and have a Teams administrator publish it to the organisation.'
      ]
    },
    {
      type: 'p',
      text: 'The same settings can come from the environment, which wins over the saved values:'
    },
    {
      type: 'table',
      head: ['Variable', 'Meaning', 'Alias'],
      rows: [
        ['TEAMS_BOT_APP_ID', 'Bot application id', 'MICROSOFT_APP_ID'],
        [
          'TEAMS_BOT_APP_SECRET',
          'Bot client secret (a _FILE variant works)',
          'MICROSOFT_APP_PASSWORD'
        ],
        ['TEAMS_BOT_TENANT_ID', 'Your Entra tenant id', 'MICROSOFT_APP_TENANT_ID'],
        ['TEAMS_BOT_APP_TYPE', 'MultiTenant or SingleTenant', 'MICROSOFT_APP_TYPE'],
        ['TEAMS_BOT', 'on switches the bot on and off disables it, whatever is saved', '']
      ]
    },
    {
      type: 'note',
      text: "On a Hub shared deployment each app uses only the bot saved in its own Settings. The variables above, the sign-in app fallback below and the `teams_bot_*` instance overrides are ignored there. `TEAMS_BOT=off` still disables the bot for the whole deployment, but `TEAMS_BOT=on` does not switch an app on: each app saves its own switch. Register each app bot with that app's own host as the messaging endpoint. The bot stays off in Nivaro Cloud."
    },
    {
      type: 'warn',
      text: 'Configure the bot per instance through the environment (TEAMS_BOT_* or MICROSOFT_APP_*), not only in Settings. Instance settings can be copied from one environment to another by config promotion, so a staging instance could otherwise end up answering as the production bot.'
    },
    {
      type: 'note',
      text: 'When nothing else is set, the bot falls back to the Microsoft sign-in application (as SingleTenant), provided its issuer names your tenant (not common, organizations or consumers). It still stays off until an administrator switches it on. A MultiTenant bot gets its tokens from botframework.com; inbound messages must still carry the configured tenant id, or they are refused.'
    },
    { type: 'h2', id: 'teams-bot-endpoints', text: 'Endpoints' },
    {
      type: 'table',
      head: ['Endpoint', 'Who', 'Purpose'],
      rows: [
        [
          'POST /api/teams/messages',
          'Microsoft',
          'Bot messages and card actions. Accepts only Microsoft-signed tokens and only the Teams channel.'
        ],
        [
          'GET /api/teams/connect',
          'Person',
          'The Connect link target; requires the same Microsoft account.'
        ],
        ['GET /api/teams/status', 'Admin', 'Configuration source, health and link counts.'],
        ['GET /api/teams/package', 'Admin', 'Downloads the Teams app package.'],
        ['POST /api/teams/test', 'Admin', 'Sends a test card to the caller.'],
        ['DELETE /api/teams/link', 'Person', "Disconnects the caller's own Teams link."]
      ]
    },
    {
      type: 'note',
      text: 'Every /api/teams endpoint answers 404 in Nivaro Cloud. The messages, connect and link endpoints also answer 404 while the bot is off; the admin endpoints stay available so the bot can be set up first.'
    },
    { type: 'h2', id: 'teams-bot-troubleshooting', text: 'Troubleshooting' },
    {
      type: 'ul',
      items: [
        'The bot answers "connect your account": the person has never signed in to Nivaro with Microsoft, or used a different Microsoft account. Have them open the Connect link with the account Teams shows.',
        'No card arrives: check Profile → Notification rules for the category, quiet hours, and a mute (type "unmute").',
        'A channel answer arrives privately: someone in the channel is not matched to a Nivaro user, may not see the data, or the channel is shared or private. This is by design.',
        'Messages are refused: the messaging endpoint, app type or tenant id does not match the Azure Bot registration. Settings → Microsoft → Teams bot shows which source is in use.',
        "Every message is refused and the API log shows reason keys_unavailable: Nivaro could not fetch Microsoft's signing keys from login.botframework.com. Check outbound HTTPS from the API.",
        'During a maintenance window, card buttons decline with a short notice and work again afterwards.'
      ]
    }
  ]
}

export const collabChat: DocSection = {
  id: 'collab-chat',
  label: 'Chat & Channels',
  content: [
    { type: 'h1', id: 'collab-chat', text: 'Chat & Channels' },
    {
      type: 'p',
      text: 'Team chat has four kinds of room, and each decides who can see it differently. Everything goes through `/api/chat` — the underlying `chat_messages` collection is deliberately not readable through the items API or GraphQL, because "who may read this row" depends on the room, which a per-collection policy cannot express.'
    },
    {
      type: 'table',
      head: ['Room', 'Key', 'Who can see it'],
      rows: [
        ['General', '`global`', 'Every authenticated user.'],
        [
          'Direct message',
          '`dm:<A>:<B>`',
          'The two participants. Admins included? No — admin access is data access, not other people’s conversations.'
        ],
        [
          'Channel',
          '`ch:<key>`',
          'Open: anyone may find and join. Role: that role, plus anyone explicitly added. Private: explicit members only, and it is not listed to anyone else.'
        ],
        [
          'Record',
          '`<prefix>:<token>`',
          'Whoever can read the underlying record — resolved live, so row-level filters and user scopes apply automatically.'
        ]
      ]
    },
    { type: 'h3', text: 'Sidebar vs directory' },
    {
      type: 'p',
      text: 'The sidebar lists rooms you belong to, plus General and your DMs. Open channels you have not joined live under the Browse tab, which is what keeps the list usable when an instance has hundreds of channels. Joining, leaving and muting are per-user; a muted room still shows its count but stops driving the unread badge and the notification sound.'
    },
    { type: 'h3', text: 'Managing a channel' },
    {
      type: 'p',
      text: 'The gear in a channel’s header opens its settings: rename, set a topic, change who can see it, add or remove members, or archive it. Only the channel’s creator or an admin can edit — everyone else sees a read-only summary of what kind of room they are in and who else is in it. Adding a member to a private channel grants access immediately; removing one revokes it just as fast.'
    },
    {
      type: 'p',
      text: 'Default roles (admins, also on General): everyone in a listed role joins the channel once. The join happens when a person is given the role (a new account, a role change, an approved access request or a reactivation) and, when an admin saves the default roles, for everyone already in those roles (in the background). A role changed outside the app is picked up on the person’s next request. Someone who leaves a default channel stays out; the ops channel still admits administrators only.'
    },
    { type: 'h3', text: 'Record conversations' },
    {
      type: 'p',
      text: 'A record room needs no setup beyond registering its prefix: `ord:ORD-10042` resolves through the room-type registry to `orders` matched on `order_number`. Nobody is enrolled in these — visibility is recomputed from the record each time, so a scope change takes effect immediately and there is no membership list to maintain across tens of thousands of records. An unregistered prefix is refused rather than treated as a free-form room.'
    },
    {
      type: 'warn',
      text: 'Mentions notify only people who can actually see the room and have not muted it — the server checks both before sending, so mentioning someone in a record room they cannot read notifies nobody.'
    },
    {
      type: 'note',
      text: 'Live delivery is per room: the client joins `chat:<room>` over Socket.io and the server emits only there. Hosts that do not wire the socket adapter still work — the room list and messages poll instead.'
    },
    { type: 'h2', id: 'chat-admin-ui', text: 'Chat in the admin UI' },
    {
      type: 'p',
      text: 'The admin hosts the full chat surface in two places: a slide-over Team panel opened from the chat icon in the sidebar footer (unread badge, chirp on new messages), and a full-page workspace at `/chat` (Home → Chat) with the room list, channel browser and Online tab beside the open conversation. Both share the same data layer — mentions, typing indicators, read receipts, mute, join/leave and channel creation all work identically. `/chat?room=<key>` deep-links straight into a room.'
    },
    {
      type: 'p',
      text: 'The Online tab tells three states apart. Active: input recently and things moving. Idle: no input for five minutes (or "appear away"). Stuck: input in the last five minutes, but on the same record page or new-record form with no save, transition or any other request that changed something, and no new search or filter, for ten minutes, shown as "stuck on CM26-80332 for 12m". List and other pages never read as stuck — reading and filtering there is the work. A new search or filter is a read whose query the page had not asked before since the person arrived (a page re-polling the same filter, or the reads it makes in its first minute, do not count). Stuck reads the person\'s own route history (journeys) and request log, so only administrators and the person\'s manager see it, on the Online tab, on the people page header, and as a count and per-person pill on the manager\'s Team load card. GET /api/presence/online answers it as state and stuck { minutes, label } — the label is the record\'s friendly id, else the same page text as the line under the name ("Workflows", "Workflows › New"), never the raw route; the page pings that feed it come from the admin and from portals on @nivaro/react (usePageAt). On the Online tab the stuck pill drops the place when the page line shows it. For administrators the page line and the stuck pill are links: hover shows the full address, click opens it — a record through this app\'s own record route, an admin-console page on the admin, any other portal page only from that portal.'
    },
    {
      type: 'p',
      text: 'Admins manage the entity-room registry from the "Record rooms" button on `/chat`: register a prefix + collection + match field, or deactivate an existing type. Entity ids mentioned in messages render as links into the collection browser when a matching room type is registered.'
    },
    { type: 'h2', id: 'chat-edit-delete', text: 'Editing and deleting messages' },
    {
      type: 'ul',
      items: [
        'Edit — hover your own message and pick Edit. The window is 15 minutes from when it was sent; after that the option disappears. Edited messages show an "(edited)" marker, and an edit never re-fires mentions — nobody is notified again.',
        'Delete — you can delete your own messages at any time, and admins can delete anyone’s. A delete leaves a "Message removed" tombstone so the thread’s shape survives, but the text and attachments are gone and its reactions are cleared. Admin deletions of someone else’s message are recorded in the audit log with the original sender named.',
        'Deleted messages stop counting: they are excluded from the sidebar’s room previews and from unread counts, so a removed message can’t leave a phantom badge.',
        'Message history — the text and attachments as they were before each edit or delete are kept and shown to admins only, under Previous versions in the message detail of the admin message log at `/analytics/chat`. Room members never see it. History is purged after 90 days by default (`chat_history_retention_days` in settings; 0 keeps it forever).'
      ]
    },
    {
      type: 'note',
      text: 'To reach a whole group at once, use @channel in a channel room — it notifies up to 300 members and is limited to the channel’s creator or an admin. Regular @mentions are per-person.'
    },
    { type: 'h2', id: 'collab-chat-polls', text: 'Polls, slash commands and search by meaning' },
    {
      type: 'p',
      text: 'Type `/poll` in the composer to ask a room a question: 2–10 options, single or several answers, anonymous votes, and an optional close time. Results update live; when the poll closes (by its author or an admin, or at the close time) a summary line is posted in the room. Anonymous polls show counts only, never who voted.'
    },
    {
      type: 'p',
      text: 'Typing `/` lists the commands: `/task` (on the room’s record or for a person), `/remind`, `/poll` and `/note` (on the record) each open a small form above the box. Extensions add their own with `ctx.chat.registerCommand({ name, description, run })`; they run as the person typing.'
    },
    {
      type: 'p',
      text: 'Extensions can also add items to a message’s ⋯ menu (for example “Log to record”) with `ctx.chat.registerMessageAction`. The menu appears on hover only when an action fits the room and the message; it runs as the person clicking, and anything it posts goes into the room as them.'
    },
    {
      type: 'p',
      text: 'Chat search also finds messages by meaning, listed after the exact matches and limited to rooms you can see. The room info drawer’s Files and Links tabs are searchable and each link has a Show jump. The @mention picker lists people who are online first.'
    },
    { type: 'h2', id: 'collab-chat-rooms-extras', text: 'Emoji, drafts, @here and quiet channels' },
    {
      type: 'ul',
      items: [
        'Custom emoji: an admin adds images (PNG, GIF, JPEG or WebP, up to 256 KB) under the picker’s Workspace tab and gives each a shortcode. `:shortcode:` in a message and in a reaction shows the image. A removed emoji shows as its text again. The image files are private to the emoji list, they never appear in the file library for other people.',
        'Drafts: unsent text in a room is saved about a second and a half after you stop typing and appears in another browser or device. Rooms with a draft show a pencil in the list. Sending or emptying the box removes it, and drafts untouched for 30 days are deleted. Attachments and thread replies are not synced.',
        '@channel and @here: in a channel’s settings, choose whether the owner and admins, every member, or only admins may use them. @here still notifies only members who are online, up to 300.',
        'DM time hint: the DM header shows the other person’s local time, from their profile time zone or else the zone their browser reported. While you type outside their working hours (08:00 to 18:00 on weekdays unless they set `working_hours` in preferences) a quiet note says what time it is for them.',
        'Quiet channels: a channel with no posts for 90 days (Admin > Chat analytics > Channels sets the number, 0 turns it off) sends its owner one notification. The owner sees Archive or Keep open at the top of the channel. Keep restarts the clock. Archived channels stay searchable and can be reopened in their settings. Admins see the waiting and archived lists in the same tab.',
        'Membership history: owners and admins see who joined, left, was added or removed, and by whom, under the members panel. Admins see every channel’s changes in Chat analytics > Channels. `GET /api/chat/channels/:id/membership-history` and `GET /api/chat/admin/membership-history` return the same events.',
        'Big rooms: the members list and the room info drawer show the first 50 people (online first, then by name) with the true count ("1,248 members"), a search box (name, @handle, email start) and load more as you scroll. `GET /api/chat/channels/:id/members?limit=50&offset=0&q=ann` (limit up to 200) returns `{ data, total, has_more }`; with no paging parameters it still returns the whole list. `GET /api/chat/rooms/:room/members` pages the same way for the drawer.'
      ]
    },
    {
      type: 'h2',
      id: 'collab-chat-cards',
      text: 'Link cards, request ids, offline sending and long rooms'
    },
    {
      type: 'ul',
      items: [
        'Links to dashboards, queues, reports, saved views and custom queries show as a card with the page’s title, what kind of page it is and its description — never its data. The card is built for each reader: someone who cannot open the page sees the plain link. Custom queries are an administrator page, so only administrators get their card.',
        'Paste a request id (the id an error message shows) or a trace id and it shows as a card. Administrators see the route, status, duration, who made it, when, and a link to the request on the Traffic Map (`GET /api/chat/request-card?id=`). Everyone else only sees that the id names a logged request. An id that names no request stays plain text.',
        'Messages written while you are offline, or while the connection is coming back, wait in your browser and send by themselves when it returns, one at a time and in the order you wrote them. Each carries its own id, so a resend never posts twice. A waiting message can be edited or cancelled; while you edit it, the messages after it in that room wait too. A message that waited more than a day is not sent on its own: it shows Not sent with Retry, Edit and Remove. Signing out clears what is waiting.',
        'Long rooms only draw the messages near the screen once more than 150 are loaded, and load earlier history as you scroll up. Your place is kept when history loads above you or when an image or card above you finishes loading. Link cards load as their message comes near the screen. Jumping to unread messages, a pinned message or a search result still lands on that message.'
      ]
    },
    { type: 'h2', id: 'collab-chat-assistant', text: 'The assistant in rooms' },
    {
      type: 'p',
      text: 'When Settings names a chat assistant (`chat_bot_name`), mentioning it in any room asks it a question. It answers with the same permission-checked tools as Ask AI, run as the person who asked.'
    },
    {
      type: 'ul',
      items: [
        'The answer is written into the room as it arrives. The person who asked gets a Stop button; what arrived before Stop is posted, marked "(stopped)". The socket event is `chat:bot-stream` (phases start, delta, status, private, end, error), and `POST /api/chat/bot/streams/:id/stop` stops it. Only the person who asked can stop it.',
        'In a record’s room the assistant already knows the record. It reads it as the person asking, and if they cannot read it there is no record context. Its record tools default to that record, so "@assistant what’s blocking this?" needs no id.',
        'In a channel, the channel’s name, topic, description and pinned messages are part of the question, so a channel about one program or vendor gets answers about that program or vendor. The assistant treats this text as background, not as instructions. Pinned ops posts are included only in an admin-only ops room.',
        'Who sees the answer is decided before any of it is written. The answer is posted in the room only when everyone who can read the room could read everything it used. In a DM, a private channel or a small role channel (up to 20 other people), every tool call is re-run as each reader and must return the same result. In General, open channels, big role channels and record rooms, only reads of the room’s own record can be checked this way: one reader from every role that can read the collection re-runs each read. Anything else, such as lists, totals, saved queries, your own tasks or extension tools, goes privately to the person who asked. That answer is saved in their conversation with the assistant, the bubble in the room shows "Only you can see this", and the room gets a short notice with no data in it.'
      ]
    },
    {
      type: 'note',
      text: 'To keep answers in the room, ask about the record or name the fields you need. A read of a few fields that every role can see passes the check. A read of every field usually does not.'
    },
    { type: 'h2', id: 'collab-chat-huddles', text: 'Huddles and screen clips' },
    {
      type: 'p',
      text: 'A huddle is a voice call inside a channel, General or a record’s room, started from the headphones button in the room header. While one runs, the header shows who is in it with a Join button. Once you are in, a strip under the header holds the call: one row of controls (timer, microphone, camera, screen, reactions, hand, notes, add people, a ⋯ menu and Leave), then the people, and any shared screen or cameras. In a narrow chat panel or on a phone, Add people and Raise hand move into the ⋯ menu. The room gets a line when a huddle starts and when it ends. You can open other rooms while you talk — the huddle keeps going and the header says so. You are in a huddle once: joining it from another window, tab or app moves you there, and the window you were in hangs up and says so. Screen sharing offers the tab you are on as well as other tabs, windows and screens. Huddles are not recorded.'
    },
    {
      type: 'h3',
      id: 'collab-chat-huddle-calls',
      text: 'Calls, invitations and scheduled huddles'
    },
    {
      type: 'ul',
      items: [
        'Starting a huddle in a direct message (or a group conversation) calls the other people: each of them gets a call card at the top of the screen with Accept and Decline, a ring with their own notification sound, and a notification through the normal path (category "Huddles & calls" in Profile → Notification rules), so a closed tab still learns of it through push. Under do not disturb the card and the ring are held. Nobody answers in 30 seconds and the room reads "No answer from …"; a Decline reads "… declined the call". The caller sees "Ringing …" in the strip under the header, with a way to stop ringing. Joining the huddle any other way (the Join button, another window) counts as accepting, and answering in one window closes the card in the others.',
        'Add people from the strip while you talk: the picker lists only people who can see that room (the server checks each one), and whoever you pick is called the same way. An invitation never grants access to a room.',
        'While you are in a huddle your presence reads "In a huddle" wherever people are listed (beside any status you set, never instead of it), and notification toasts and sounds are held: the strip shows how many are waiting, and when you leave they are released as one summary with one sound. Turn that off under Profile → Notification rules → "Hold notifications during huddles". The inbox and the badges move either way; a critical notification still breaks through.',
        'Schedule a huddle from the room header’s ⋯ menu: a title, a start, how long, and who to invite (in a direct message the other person is already in). The room gets a card showing the time and the people, with Join while it is on, a calendar file (.ics) and an "Outlook" link that opens a pre-filled event — nothing is written to anyone’s calendar. Five minutes before the start everyone invited gets a reminder; at the start the invitees are called. The organizer or an administrator can cancel it from the card.',
        'Calls have limits so nobody can be flooded: after someone declines, misses or is hung up on, you can call them again after 30 seconds; you can ring the same person at most 5 times in 10 minutes and start at most 6 calls a minute. A call that is not placed tells you who and how long to wait. Leaving and rejoining a huddle within 20 seconds continues the same huddle (no new started or ended line; in a direct message the others are still rung, within the limits above), and a room gets at most 6 started/ended lines in 10 minutes.',
        'One person can have at most 20 upcoming scheduled huddles and schedule at most 10 an hour (cancelled ones count); past that the form says so.'
      ]
    },
    {
      type: 'ul',
      items: [
        'Audio goes browser to browser (WebRTC). The server only relays the handshake over the chat socket, and checks that you can still see the room on every message of it — lose access mid-call and you drop out.',
        'Share your screen with the screen button in the controls; only one share shows at a time (the first). The browser’s own "Stop sharing" ends it. Browsers without screen capture do not show the button.',
        'Administrators set the STUN/TURN servers under Settings → Huddles, per instance. Nothing configured means no outside server is contacted and people on the same network reach each other directly; add a STUN/TURN server for people on different networks — behind strict firewalls that means a TURN relay (a self-hosted coturn with `use-auth-secret` is the recommended setup — each person then gets a short-lived credential and the secret never leaves the server). The same page turns huddles off and caps how many people one can hold (default 8). TURN credentials are handed out only for a room the person can see and only while huddles are on; on the coturn side, deny every peer (`denied-peer-ip=0.0.0.0-255.255.255.255`), allow back only the ranges people connect from (`allowed-peer-ip`), and set `no-tcp-relay`, so the relay can never be used to reach internal hosts. After saving, **Test connection** asks the saved servers for a relay from your own browser (nobody is called): "The relay works" proves the server answered, accepted the credential and handed out a relay port from your network.',
        'Hosts that mount no realtime adapter, or browsers without WebRTC, simply never show the button.',
        'A headset badge with a head count appears beside any room that has a huddle running: in the room list, on the Chat button of a record whose room has one, and as "In a huddle in Ops" on a person’s card. You only ever see badges for rooms you can see; a room you cannot open never shows up.',
        'Administrators get a Huddles tab in Chat Analytics: huddles per day, time talking, median length, how many call links ran through the TURN relay, connection failures, average packet loss, the busiest channels and records, and how many huddles are live now. Each browser reports its own call quality when someone leaves, and the server keeps totals per huddle. Nothing records audio or screens. Direct and group huddles are counted but never name a room or a person. Records are kept 180 days.',
        'Under Settings → Huddles, **Server health** shows whether the TURN server is answering. Every 5 minutes the server asks each saved TURN server for a real relay with the credential a browser would get (and each STUN server for its address); the page shows the last result and a day of history, and three failures in a row raise an issue. With a shared secret the credential carries an expiry, so keep its lifetime longer than your longest huddle, because coturn re-checks it when it renews a relay and a long call on the relay can drop after it passes.'
      ]
    },
    { type: 'h3', id: 'collab-chat-huddles-large', text: 'Large huddles' },
    {
      type: 'p',
      text: 'Peer to peer, every person in a huddle uploads one audio stream per listener, which stops working past a handful of people. An administrator can add a self-hosted LiveKit media server under Settings → Huddles → Large huddles (address, API key, API secret). Huddles still start peer to peer; the join that takes one past "Move to the media server above" (default 5 people) moves everyone over — each browser then uploads once and the server fans it out. The move takes a moment and nobody hears a gap: the old links stay open for up to three seconds while the new ones come up. A huddle that moved stays on the media server until it ends. With a media server the cap on people per huddle defaults to 25 (up to 100); without one it stays 8 (up to 16).'
    },
    {
      type: 'ul',
      items: [
        'Who is in a huddle, mute and share state, and the "started / ended" lines never move: they stay with this instance. The media server carries sound, cameras and shared screens only, and sees rooms by an opaque name (a hash of the room key), never the channel or record name.',
        'Each person gets a five-minute join token minted here, only for a room they can see, only while the huddle is on the media server, and only once they are listed in its huddle. Leaving, dropping out of the roster or losing access to the room also removes the person from the media server straight away, and the media room is closed when the huddle ends — a later huddle in the same room is a new one. The API secret signs those tokens and never leaves the server (it shows masked under Settings).',
        '**Test media server** on the same page lists the server’s rooms with the saved key and secret: a pass proves the address is reachable from this instance and the pair matches. The `deploy/livekit` folder in the repository holds a compose file, a `livekit.yaml` template that points LiveKit at the same TURN server as the huddles, and the ports to open (TCP 7880/7881, UDP 50000–60000).',
        'The LiveKit client library downloads only when a huddle first goes large; mesh-only instances never fetch it.',
        'Everything a small huddle does works in a large one: cameras (still the first four live), point and draw on a shared screen, reactions, raised hands, notes, Follow me, mute, switching microphone or speaker, speaking rings, picture-in-picture, ringing and scheduled huddles, and the connection bars with the "your connection is poor" banner. On the media server the marks you draw travel through this instance to the others in the huddle (never stored), and the bars and the banner judge your own link to the media server, since one upload serves everyone.',
        'The media server address must start with `wss://` (`ws://` only to the same computer) and no address may carry a user name or password; the server never follows a redirect from the media server. In cloud mode the STUN, TURN and media servers are set by the platform (`HUDDLE_STUN_URLS`, `HUDDLE_TURN_URLS`, `HUDDLE_LIVEKIT_URL`): Settings → Huddles shows them but cannot change them, and with none set the server health and media server tests answer that they are not available here. On a Hub shared deployment each app saves its own (the secrets sealed with the app key); the tests run from the deployment’s server through its address guard, so a private address needs the operator to allow it.'
      ]
    },
    { type: 'h3', id: 'collab-chat-huddles-vendors', text: 'Calls with vendors' },
    {
      type: 'p',
      text: 'Rooms shared with a partner organisation (outside rooms, marked with the vendor badge) can hold huddles with screen sharing too, with the vendor joining from the vendor portal. These calls never run peer to peer and never touch the internal media server or TURN: an administrator sets a separate, public LiveKit server under Settings → Huddles → Outside rooms (vendors), and every call in an outside room runs on it from the first person, relay only, up to 25 people. Without that server, starting a huddle in an outside room says "Calls with vendors are not set up on this instance". While you are in such a call the call bar shows the vendor badge with the organisation’s name, so you know who else can hear you. Calling a vendor in a direct message rings them through a vendor notice. A vendor who loses access to the room is dropped from the call within a minute. See Partner chat and presence → Calls and screen share for the rules and the vendor routes.'
    },
    { type: 'h3', id: 'collab-chat-huddle-audio', text: 'Sound, devices and connection' },
    {
      type: 'ul',
      items: [
        'Whoever is talking gets a green ring around their picture in the huddle strip, and the strip moves the most recent speaker to the front (at most every 2 seconds, so it does not jump around). With reduced motion turned on in your system, the ring stays still instead of pulsing. When you talk into a muted microphone, the strip says so.',
        'The small arrow beside the microphone button picks your microphone and, in browsers that allow it (Chrome, Edge), your speaker. The bar under the microphone moves as you talk; **Test speaker** plays a short chime. Noise suppression, echo cancellation and automatic volume can be turned off there. Changes apply straight away without dropping the call, and your choices are remembered in this browser.',
        'To check your microphone before joining, use the small arrow next to the huddle button: it shows the same choices and level bar with a **Join huddle** button. The huddle button itself still joins in one click.',
        'Plug in a headset during a huddle and the call moves onto it ("Switched to …"); unplug the microphone you are using and it falls back to the default one.',
        'Each person in the strip has four connection bars; hover them for the delay, packet loss, jitter, whether the connection is direct or goes through the relay, and the bitrate. When your own connection has been poor for 10 seconds (more than 5 % loss or over 400 ms delay to everyone), the strip says "Your connection is poor". While you share your screen, a poor link to someone gets a lighter version of your screen until it recovers, so your voice stays clear.'
      ]
    },
    {
      type: 'table',
      head: ['Shortcut (while in a huddle)', 'Action'],
      rows: [
        ['Hold Space', 'Talk while muted (push to talk); letting go mutes again'],
        ['M', 'Mute or unmute'],
        ['Shift+S', 'Share your screen, or stop sharing'],
        ['L', 'Leave the huddle (press it twice while you are sharing)'],
        ['?', 'Show the shortcut list next to the controls']
      ]
    },
    {
      type: 'note',
      text: 'Shortcuts never fire while you are typing in a field. Space on another button presses that button as usual; on the huddle controls it is push to talk. Switching to another window or tab while holding Space mutes you again.'
    },
    {
      type: 'h3',
      id: 'collab-chat-huddle-stage',
      text: 'Reactions, raised hands, camera, marks and the mini-player'
    },
    {
      type: 'ul',
      items: [
        'Reactions: the smiley button in the huddle strip opens six emoji. The one you pick floats up over the strip for everyone in the huddle, with your name under it. You can send one a second.',
        'Raise hand: the hand button puts you in the queue, which the strip shows in the order hands went up. Click it again (or the × on your name) to lower yours. Anyone in the huddle can use **Lower all** — there is no host.',
        'Camera: the camera button in the controls turns your camera on (it is off when you join). People with their camera on show as tiles in the strip — one, two side by side or a 2×2 grid, and a sideways strip on a narrow screen; your own tile is mirrored. Only the first four cameras turned on are sent: a fifth sees "Video paused to keep the call smooth" on their own tile, and their video starts by itself when someone turns theirs off.',
        'Point and draw: over a screen someone shares, the small tool strip lets you point, draw or drop an arrow; everyone in the huddle sees your marks in your own colour, and the person sharing sees them on their preview with "2 people are pointing". Marks fade after four seconds; the eraser clears every mark on that screen. Press Esc or click the tool again to stop. Marks go browser to browser and never through the server.',
        'Mini-player: in Chrome and Edge **Pop out a mini-player** in the strip’s ⋯ menu opens a small window that stays on top of other windows and apps, with who is here (and who is speaking), the timer, mute, leave and a thumbnail of a shared screen. It keeps going when you close the chat panel or open another room; closing it changes nothing, and leaving the huddle closes it. The first time you switch away from the tab during a huddle, coming back offers it once — **Every time** makes the browser pop it out by itself whenever you leave the tab. Other browsers do not show the menu item.'
      ]
    },
    { type: 'h3', id: 'collab-chat-huddle-notes', text: 'Huddle notes' },
    {
      type: 'p',
      text: 'While you are in a huddle, the notes button in the huddle strip opens one shared note for everyone in the call. Anyone in the huddle can type in it; changes reach the others about half a second after you stop typing, and if two people type at once the last change wins. **Preview** shows it with the same formatting as chat messages (bold, italic, lists, code). Notes are written by hand — nothing is transcribed.'
    },
    {
      type: 'ul',
      items: [
        'When the huddle ends, a note that is not empty is posted to the room as one message headed "Huddle notes · 24 min · written by Ana and Ben" — sent as the person who edited it last, under the room’s normal posting rules, and only when everyone who wrote in it may post in that room. Then the room gets the end line with how long it ran and everyone who joined ("Huddle ended after 24 min · Ana, Ben and Chris").',
        'If any writer may not post in the room (an announcement channel, for example), the notes are not posted: the end line says why, and the last person to leave gets a **Copy notes** offer. The notes stay available for about two minutes, only to the people who were in that huddle; a new huddle in the room starts with an empty note.',
        'A note holds up to 20 KB. It lives only as long as the huddle; if every browser drops out without leaving, it is gone with the huddle.',
        'Only people in the huddle receive the note, and the server checks on every change that you can still see the room.'
      ]
    },
    { type: 'h3', id: 'collab-chat-huddle-follow', text: 'Follow me on a record' },
    {
      type: 'p',
      text: 'In a huddle in a record’s room, **Follow me** (in the strip’s ⋯ menu) makes everyone else’s page follow yours on that record: they are taken to the record, and when you change tab or scroll to another section their page does the same. A chip at the bottom of their screen says "Following Ana" with **Stop**; going to another page or picking another tab themselves also stops following, and **Follow** on the chip picks it up again.'
    },
    {
      type: 'ul',
      items: [
        'Only one person presents at a time. While someone does, the menu item reads **Ask to present**: the presenter sees the request on their chip and can **Hand over** or **Keep presenting**. The presenter leaving the huddle ends it for everyone.',
        'Following is only navigation. Each person sees the record with their own permissions — someone who cannot read it gets the usual not-found page — and only the record the room is about can be followed (the server names it, not the presenter’s browser).',
        'Follow me stays on the one record and its tabs; it does not follow into related records or other pages.'
      ]
    },
    {
      type: 'p',
      text: 'A screen clip is a short recording — up to 60 seconds of your screen and microphone — made from the clapperboard button in the composer and sent like any other attachment. The button becomes the clock while it records; Stop, the 60 s mark or the browser’s "Stop sharing" ends it. The clip arrives with a poster frame and plays inline in the message. It is an ordinary file in the file manager (tagged `chat-clip`), not a help video.'
    }
  ]
}

export const collabChangeProposals: DocSection = {
  id: 'change-proposals',
  label: 'Propose a Change',
  content: [
    { type: 'h1', id: 'change-proposals', text: 'Propose a Change on a Locked Record' },
    {
      type: 'p',
      text: 'Once a record is locked after approval, only administrators can change its fields. With proposals turned on for the collection, a person who could otherwise edit the record gets a **Propose change** button beside Request help: they enter the new values and say why, and the owners of the step the record is at (or an administrator) accept or decline. Nobody re-keys a change from a ticket.'
    },
    { type: 'h2', id: 'change-proposals-turn-on', text: 'Turning it on' },
    {
      type: 'p',
      text: 'Data Model → the collection → Form UX → **Propose a change on locked records** (administrators, off by default). It only offers anything on a collection with a post-approval lock (`summary_mode_rules.edit_lock.admin_only`); the switch is stored as `summary_mode_rules.change_proposals: true`. Where it is off, Request help works as before.'
    },
    { type: 'h2', id: 'change-proposals-propose', text: 'Proposing' },
    {
      type: 'ul',
      items: [
        '**Which fields**: only the ones you could change if the record were open — your role’s update and read field lists, never read-only, administrator-only, encrypted, computed or audit fields, never link lists, files or formatted text. Fields the lock leaves open (for example On hold) you change directly.',
        '**Checked when you send it**: the values are tried against the record’s validation and rules as if you saved them, so a value the record would refuse is refused now, with the reason.',
        '**One at a time**: you can have one waiting proposal per record; Withdraw it to send a different one.'
      ]
    },
    { type: 'h2', id: 'change-proposals-decide', text: 'Accepting or declining' },
    {
      type: 'ul',
      items: [
        '**Who decides**: the owners of the record’s current step and administrators — never the person who proposed it. Waiting proposals appear on the record (old → new per field) and under **Changes to review** in their My Work.',
        '**Accept and apply** writes the new values as the person accepting: their permissions, row access and the record’s validation all apply; only the post-approval lock is set aside for that one save. If they could not change one of the fields, or a field changed since the proposal was made, nothing is written and they are told why.',
        '**When it expires**: a proposal can no longer be accepted once the record has moved to another step, is no longer locked (then it is simply edited), or proposals have been turned off for the collection — decline it or ask for a new one.',
        '**Decline** needs a short note, which the proposer sees.',
        '**Notifications** have their own category, **Change proposals**: the step’s owners are told when a proposal waits on them (the administrators when nobody owns the step), and the proposer when it is accepted or declined. It is on by default on the same channels as Workflow; mute or route it in Profile → Notification rules. A sample of each is on the Notification Bench.'
      ]
    },
    { type: 'h2', id: 'change-proposals-history', text: 'History' },
    {
      type: 'p',
      text: 'Each proposal, decline and withdrawal is a line in the record’s Notes; an accepted proposal’s save carries the reason "Accepted change proposal #N from …" in the record history. Earlier proposals fold under the waiting ones on the record. Fields a reader cannot see are never named or shown.'
    },
    {
      type: 'pre',
      code: `GET  /api/change-proposals/record/:collection/:item   // may I propose? fields, proposals
POST /api/change-proposals/record/:collection/:item   { "values": { "amount": 1200 }, "reason": "…" }
POST /api/change-proposals/:id/accept
POST /api/change-proposals/:id/decline                { "note": "…" }
POST /api/change-proposals/:id/withdraw               // the proposer`
    }
  ]
}

export const collabSupportRequests: DocSection = {
  id: 'support-requests',
  label: 'Support Requests',
  content: [
    { type: 'h1', id: 'support-requests', text: 'Support Requests' },
    {
      type: 'p',
      text: 'People ask the administrators for help or for a change to a record, and follow the request until it is done. A support request is a task (`nivaro_tasks.kind = support`) that points at a record, or at nothing for General Support, and waits unassigned until someone picks it up.'
    },
    {
      type: 'ul',
      items: [
        '**Raise one** with Request help on a record (beside Save — the request types for that kind of record are offered) or from Get help (General Support). Files can be attached.',
        '**Follow it** on the Support page (`/support`) under My requests, in the "Tasks I\'ve requested" dashboard widget, and through notifications on every status change and reply.',
        '**Work it** on the Desk tab (administrators, and members of a team a request type routes to): Pick it up assigns it to you and moves it to In progress; status, type and assignee can be changed; replies go to the requester. See Working the desk below for filters, sorting, who has what and bulk changes.',
        '**Analytics** (Analytics tab on the Desk, administrators and team members; a team member sees the tickets routed to their teams): tickets by request type and team, first response and resolution time (median and p75, with the share within the target: 4 hours to first reply and 3 days to resolution by default), the share of closed tickets that were reopened, tickets per kind of record, how many arrived with a replay clip or screenshot, and the busiest requesters, over 7, 30 or 90 days. Counts and timings only, no ticket text. `GET /api/support/analytics?days=&first_response_hours=&resolution_hours=`.',
        '**Status**: Open → In progress → Done, or Cancelled. The requester can withdraw an open request or reopen a finished one.',
        '**Request types** (`nivaro_task_categories`, administrators, Request types tab): a type tied to a collection is offered on those records only; with no team a request goes to every administrator; a default assignee skips the desk.',
        "**Privacy**: a request is visible to its requester, its assignee, the administrators and the members of its team — never in a colleague's record task list.",
        "**Report a problem** (portals): @nivaro/react exports ReportProblemButton for a host shell to mount (`<ReportProblemButton app='efp' />`, a corner button, or inline with floating={false}). The person writes one sentence; a screenshot is taken before the dialog opens with every typed value masked (html2canvas, an optional peer dependency: without it the report goes without a picture), plus the same what-they-saw context as below. It files an issue (source client, raised by the person, screenshot and details attached) AND a support request linked to it (nivaro_tasks.issue_id), which they follow under My requests; the desk sees Issue #N on the ticket.",
        "**What they saw** (ticked by default, the requester can untick it): Get help and Request a change take the moment the dialog opens. With Error clips on, the last minute of the screen becomes an app='support-clip' recording (inputs masked); with full recording on, the live recording is marked at that moment. A text attachment (what-they-saw-….txt) carries the page, the last 30 console warnings/errors and the last 20 requests (method, route pattern, status, ms; no bodies or query strings, secrets redacted). Nothing uploads unless the request is sent. On the desk, the ticket shows Watch what they saw, opening /analytics/replays?recording=<id>&t=<ms> at the moment of asking (administrators only)."
      ]
    },
    {
      type: 'pre',
      code: `POST /api/support/tickets
{ "title": "Change the ship-to address", "description": "…", "category_id": 3,
  "collection": "orders", "item": "42", "attachments": ["<file id>"],
  "replay": { "recording_id": "<their own recording>", "offset_ms": 41000 } }

POST  /api/support/report-problem       // Report a problem: issue + linked request
{ "sentence": "The upload spins forever", "route": "/claims/7/upload", "app": "efp",
  "screenshot": "data:image/jpeg;base64,…", "context": "…", "attachments": ["<file id>"],
  "replay": { "recording_id": "…", "offset_ms": 52000 } }

GET   /api/support/tickets?scope=mine|desk&status=open|closed|all|<status>
        &assignee=me|unassigned|<user id>&category=&priority=&requester=<user id, desk>
        &q=&sort=attention|newest|oldest|updated|priority&page=&limit=
GET   /api/support/tickets/:id           // thread + history
POST  /api/support/tickets/:id/comments  { "text": "…" }
POST  /api/support/tickets/:id/claim
PATCH /api/support/tickets/:id           { "status": "done" }
POST  /api/support/tickets/bulk          { "ids": [12, 13], "status": "done" }
GET   /api/support/workload              // desk: open requests per person + unassigned
GET   /api/support/summary               // badge counts
GET   /api/support/categories?collection=orders
GET   /api/tasks/requested               // tasks I asked others to do`
    },
    { type: 'h3', id: 'support-desk', text: 'Working the desk' },
    {
      type: 'p',
      text: 'The Desk and My requests share one list: search (words or a request number), Status, Type and Priority filters, an Assignee filter on the Desk (Anyone, Me, Unassigned or a person), Clear filters, and a sort. Each person’s filters are remembered per tab on their own browser.'
    },
    {
      type: 'ul',
      items: [
        '**Needs attention** (the Desk’s default sort): urgent first, then requests nobody has, then whoever has waited longest. Waiting counts from the last reply by anyone but the requester, else from when they asked. Other sorts: Newest, Oldest, Recently updated, Priority; the #, Priority and Waiting / Updated column headers sort too.',
        '**Who has what**: a strip above the Desk list with each person’s open requests (and Unassigned); hover for urgent and the longest wait, click to filter to them.',
        '**Bulk changes**: tick rows (or the header box for the whole page) and use the bar: Close, Cancel (each asks for a second press), Assign to (a person, Me, or back to the desk), Status, Priority. Each request goes through the same checks as changing it on its own — who may work it, its history line, its notifications. The bar says what happened: “Closed: 12 · 1 not allowed (You do not work this request)”. At most 200 at a time.',
        'On a phone rows become cards, the filters fold into one Filters button and the bulk bar stays at the bottom.'
      ]
    },
    { type: 'h3', id: 'support-assigned-email', text: 'Assigned to you' },
    {
      type: 'p',
      text: 'When a request is newly given to someone else — by hand, in bulk, by its type’s default assignee or by an assignment rule — they get “Assigned to you: <summary>” in the app and, by email, according to their own email setting for workflow notifications (instant, daily summary or off). Taking a request yourself sends nothing. Every other request notice (replies, status changes) stays in the app and on push unless the requester opted in to email (below).'
    },
    { type: 'h3', id: 'support-requester-email', text: 'Email me about my requests' },
    {
      type: 'p',
      text: 'The person who raised a request gets no email by default when it changes: replies, “Your request is in progress” and status changes reach them in the app and on push. They can opt in with “Email me when my requests get a reply or change” — a switch on Support → My requests and in Profile → Notification rules (their own setting only; preferences.support_email_updates). With it on, the requester’s copy of a reply from someone who works the request, of a pick-up and of a status or detail change also asks for email, still following their own email setting for Workflow & approvals (instant, daily summary or off). It never emails them about their own action, and the desk’s and assignee’s copies are unchanged.'
    },
    {
      type: 'pre',
      code: `PATCH /api/users/me/preferences { "support_email_updates": true }   // null = off (the default)`
    },
    { type: 'h3', id: 'support-assign-rules', text: 'Assignment rules' },
    {
      type: 'p',
      text: 'Administrators decide who new requests go to on the Assignment rules tab. Rules are a list in order: the first rule that fits a new request decides. If none fits, the request type’s default assignee takes it, else it waits on the desk. Each rule reads as a sentence — “When the type is Vendor change and the record’s Zone is East, share it among Beth, Sam and Kim — whoever has the fewest open requests, max 15 each.” Drag to reorder; switch a rule off without deleting it; duplicate; delete with a second press. Changes apply once saved.'
    },
    {
      type: 'ul',
      items: [
        '**Conditions** (all or any of them): request type; what it is about (a record of some kinds, or General Support); a field on that record (Zone, Region, Project type… picked with the field’s own picker; is / is one of / contains / is empty / more than…); the record’s pipeline step; who raised it, their role or team; priority; words in the title or description (any / all / none); where it was raised (Get help, a record’s Request help, an error’s Get help, Report a problem); inside or outside business hours (Eastern, days and times set above the list).',
        '**Then**: give it to one person (their cover takes it while they are out); share it among people; give it to the record’s step owner (the first, or the one with the fewest open requests); or send it to a team’s desk unassigned.',
        '**Sharing among people** picks by fewest open requests, least recently assigned (fair turns), fewest assigned today or this week, fewest urgent open, most experience with this kind (closed the most of this type or record), whoever last helped this requester, the record’s step owner if listed, or at random. Per person: at most N open requests, and any time / business hours only / only while online. Suspended people are always skipped; someone out of office is skipped or hands it to their cover. Ties go to fewest open, then least recently assigned, then list order.',
        '**If nobody on it can take it**: leave it on the desk, or give it to a named person.',
        '**Also when the type changes**: off by default — a type change then only assigns requests nobody has.',
        '**Try a request** at the bottom of the tab: describe a request (type, record, requester, priority, words, where from, when) to see which rule wins, who gets it, the ranking with the number that decided it, who was skipped and why, and why each earlier rule did not fit. It uses unsaved changes and creates nothing.'
      ]
    },
    {
      type: 'note',
      text: 'A record’s fields and step are read by the system only to decide; nothing shows their values. The requester’s history says only “Assigned to Beth”; the line naming the rule is visible only to the people who work the request. Rules are stored without a migration in `nivaro_extension_settings` (`nivaro-core` / `support_assign_rules`).'
    },
    {
      type: 'pre',
      code: `GET  /api/support/assign-rules            // { data: { rules, hours }, labels }   (administrators)
PUT  /api/support/assign-rules            { "rules": [ … ], "hours": { "start": "08:00", "end": "18:00", "days": [1,2,3,4,5] } }
GET  /api/support/assign-rules/options    // types, teams, roles, collections, steps
GET  /api/support/assign-rules/fields?collection=workflows
POST /api/support/assign-rules/test       { "request": { "category_id": 3, "collection": "workflows", "item": "42",
                                              "priority": "normal", "title": "…" }, "rules": [ … ] }
// → { trace: [{ name, result, reasons }], outcome: { kind, user | team, via, rule, note },
//     pick: { ranking: [{ name, measure }], skipped: [{ name, reason }], used } }`
    },
    { type: 'h3', id: 'support-ai-do', text: 'Let AI do this' },
    {
      type: 'p',
      text: 'With it turned on for support tickets (Settings → AI Features → Let AI do this, optionally per request type), the person a ticket is assigned to sees “Let AI do this” on the Desk detail: AI drafts a plan from the ticket and its thread, the outcome lands on the thread as a reply, and a drafted reply to the requester can be edited and sent. See AI Features → Let AI do this.'
    },
    { type: 'h3', id: 'support-report-problem', text: 'Report a problem' },
    {
      type: 'p',
      text: "A portal can mount `ReportProblemButton` (from `@nivaro/react`): `<ReportProblemButton app='portal' />` for a corner button, or `floating={false}` to place it inline. The person writes one sentence. Before the dialog opens the browser takes a screenshot with every typed value masked (needs `html2canvas` installed in the host app; without it the report goes without a picture) and keeps the moment for the replay. With Include what I was doing ticked, the report also carries the replay, the last console warnings and errors, the last requests and the page. The server files an issue (source client, raised by the person) and a support request linked to it, which the person follows under My requests; the desk sees Issue #N on the ticket."
    },
    {
      type: 'pre',
      code: `POST /api/support/report-problem
{ "sentence": "Saving spun forever", "screenshot": "data:image/jpeg;base64,…",
  "route": "/records/orders/42", "app": "portal", "context": "…",
  "replay": { "recording_id": "<own recording>", "offset_ms": 8600 } }
→ { "data": { "ticket": { … }, "issue_id": 501 } }`
    },
    { type: 'h3', id: 'support-screen-share', text: 'Share my screen with support' },
    {
      type: 'p',
      text: 'The person who asked for help can show the support person their screen, live. On their own open request they press Share my screen with Beth. Beth (the person the request is assigned to, or the request type’s team while nobody has picked it up) sees the app as they use it, inside the request, and can only watch. Only this app is shared — not other tabs or anything else on their computer.'
    },
    {
      type: 'ul',
      items: [
        'What is hidden is exactly what screen recordings hide: everything typed, record field values (unless an administrator allowed a field under Session replay masking), rich text, file names and anything marked not to record.',
        'While sharing, a bar on every screen says “Sharing this app with Beth” with a Stop button and the time left.',
        'Sharing stops when they press Stop, close or reload the page, after 30 minutes, or when the request is closed or handed to someone else.',
        'Nobody can start it for them: not an administrator, not View as, not an API key. Being an administrator does not let you watch either — only the request’s support person or team can.',
        'Starting, stopping and each person’s first look are written to the request’s history.'
      ]
    },
    {
      type: 'note',
      text: 'Hosts: admin shows it already. A portal mounts `<ScreenShareHost />` from `@nivaro/react` once in its shell (needs `rrweb` installed, as for session recording). Set `SCREEN_SHARE=off` to turn the feature off for an instance.'
    }
  ]
}
