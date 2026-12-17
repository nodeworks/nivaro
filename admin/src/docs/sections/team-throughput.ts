import type { DocSection } from '../types.js'

export const teamThroughputGuide: DocSection = {
  id: 'team-throughput',
  label: 'Team Throughput',
  content: [
    { type: 'h1', id: 'team-throughput', text: 'Team Throughput' },
    {
      type: 'p',
      text: 'Team Throughput is an admin-only report showing how each user is moving work through a workflow-bound collection over time — transitions performed, completions, send-backs, and average time to act.'
    },
    { type: 'h2', id: 'team-throughput-metrics', text: 'Metrics' },
    {
      type: 'ul',
      items: [
        'Transitions — state changes performed by the user.',
        'Completions — transitions into a terminal state other than canceled.',
        'Send-backs — transitions to a state earlier in the state order.',
        'Avg time to action — how long items sat in a state before this user moved them (wall-clock).'
      ]
    },
    { type: 'h2', id: 'team-throughput-first-open', text: 'Time until an owner opens a record' },
    {
      type: 'p',
      text: 'SLA measures how long a record sits in a state. This card measures how long it waits after entering a state before any of its owners opens it. It shows, per state and per owner, how many entries were opened, how many were never opened before the record moved on, how many are still waiting, and the median and 90th percentile wait (`GET /reports/first-open?collection=&from=&to=`).'
    },
    {
      type: 'ul',
      items: [
        'Owners are the people the pipeline names for that state today. The person who moved the record in does not count as an owner for that entry.',
        "An open comes from the record view history. Nivaro keeps only each person's last two views of a record, so the first open is the earliest of those inside the stay. A wait can read longer than it was, never shorter.",
        'The card covers the newest 4,000 state entries in the range.'
      ]
    },
    { type: 'h2', id: 'team-throughput-step-timing', text: 'Waiting vs working per step' },
    {
      type: 'p',
      text: 'On a record, the pipeline panel splits each stay in a step in two. Waiting runs from when the record entered the step until one of its owners first touched it; working runs from that first touch until it left the step (or now). The Time in step bar draws waiting hatched and working solid, and the transition history says it per visit ("In Review: waited 2 d, worked 3 h"). A send-back that brings the record to a step again is a second visit, timed on its own (`GET /pipelines/instance/:collection/:item/step-timing`, read once the panel is open).'
    },
    {
      type: 'ul',
      items: [
        'A touch is an edit or any other logged action on the record, a comment, a task made or finished on it, an open of the record, or the move that took it out of the step. A move with no touch before it is all waiting.',
        'Owners are the people the pipeline names for that step today, plus whoever moved the record out. The person who moved the record in is not working on it during the first minute after the move. Machine, import and integration writes never count.',
        "Opens come from the record view history (each person's last two views), so a wait can read longer than it was, never shorter."
      ]
    },
    { type: 'h2', id: 'team-throughput-sign-offs', text: 'Steps that need several sign-offs' },
    {
      type: 'p',
      text: 'When the current step needs several sign-offs — an open parallel split, or a pending approval chain for this step — the panel shows one line: "2 of 3 signed — waiting on Ana Ruiz (Finance)". Hovering lists who signed and when; clicking expands the list. Names follow the Owners panel (a redacted account reads "Former user"); a step with a single approver shows nothing new. The line rides `sign_offs` on `GET /pipelines/instance/:collection/:item`.'
    },
    {
      type: 'note',
      text: 'Computed live from `nivaro_workflow_history` — fully retroactive, including imported legacy history. Per-owner backlog trends (My Items sparklines) accumulate daily from the snapshot cron and are not retroactive.'
    },
    {
      type: 'note',
      text: 'Every pipeline instance begins with a start entry in its history (no previous state, no transition): "started in <state>". It is never counted as a transition, completion or send-back, but it is where time in the first state is measured from — so avg time to action, SLA clocks and the record\'s Time in step bar read the first state from history like every other state. Instances started before this existed get their start entry from `pnpm --filter @nivaro/api run backfill:start-history -- --execute` (dry run without the flag).'
    }
  ]
}

export const managersTeamGuide: DocSection = {
  id: 'managers-team',
  label: 'Your team (managers)',
  content: [
    { type: 'h1', id: 'managers-team', text: 'Your team (managers)' },
    {
      type: 'p',
      text: 'A manager is anyone with active direct reports (people whose manager is set to them). `/auth/me` answers `has_reports`, and a headless dashboard offers its team widgets only to those people. Every count and every record listed is narrowed to what the viewer may open, so two people asking about the same report can see different numbers.'
    },
    { type: 'h2', id: 'managers-team-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'What it answers'],
      rows: [
        [
          'GET /users/me/team-load',
          'One row per report: open records, past SLA, oldest, stuck count, the three oldest records, out-of-office and who covers. Admins may pass ?team=<team id> to read a Team instead. stuck_now (per row) and stuck_now_count say who is stuck at the keyboard right now: same record page or form, nothing saved and no new search or filter for ten minutes (their manager or an admin only).'
        ],
        [
          'GET /delegation/team?days=14',
          'Reports who are out now or whose time off starts within the window, gaps (no working delegate) first.'
        ],
        [
          'POST /delegation/:userId/remind',
          'Asks a report to set a delegate. Their manager or an admin; once a day per person (429 REMIND_TOO_SOON).'
        ],
        [
          'GET /users/me/team-week',
          'The last seven days: completions, send-backs, records newly past SLA, who was out, and gaps in the next two weeks.'
        ],
        [
          'GET /users/me/team-tasks',
          "Open and overdue tasks per report with who asked. The assignee's manager may nudge (POST /tasks/:id/nudge)."
        ],
        [
          'GET /users/me/team-trend?days=30',
          'Past-SLA and at-risk counts per day from the per-owner queue snapshots, with the change against the previous window.'
        ],
        [
          'GET /users/me/team-wins?days=7',
          'Completions and accepted partner pushes per report; POST /users/me/team-wins/kudos posts a message as the manager through the chat send path.'
        ],
        [
          'GET /users/me/team-onboarding?days=60',
          'New reports: sign-ins, first request and approval, setup steps, pending access requests. POST /access-requests/:id/vouch tells admins the manager backs a request; it grants nothing.'
        ],
        [
          'GET /users/me/team-access',
          'Role, scope limits, directory status, sign-in staleness, token presence, pending requests and expired delegations. POST /users/me/team-access/flag tells admins about a needed scope change or a departure.'
        ],
        [
          'GET /users/:id/one-on-one?since=',
          '1:1 preparation for one report (their manager or an admin); POST …/summary writes a short brief from that payload only.'
        ]
      ]
    },
    { type: 'h2', id: 'managers-team-alerts', text: 'Team alerts' },
    {
      type: 'p',
      text: 'A manager sets `preferences.team_alerts` — `breached_max`, `uncovered`, `stuck_hours`, `silent_days` — through PATCH /users/me/preferences. The hourly `team-alerts` job checks each manager\'s team against those lines and sends one notification per report and rule per day. On Mondays the daily summary carries a "Your team this week" section for anyone with reports.'
    },
    {
      type: 'note',
      text: 'What counts as stuck is set once for the instance: Settings → `team_stuck_hours` (blank = 240 hours).'
    }
  ]
}

export const peoplePageGuide: DocSection = {
  id: 'people-page',
  label: 'People page tools',
  content: [
    { type: 'h1', id: 'people-page', text: 'People page tools' },
    {
      type: 'p',
      text: 'The shared people page (admin `/users/:id`, a headless host’s profile route) carries four admin tools beside the colleague view, and the Users list gains bulk actions.'
    },
    { type: 'h2', id: 'people-best-time', text: 'Best time to reach' },
    {
      type: 'p',
      text: 'Under the contact line: "Usually online 9 AM–4 PM EDT · overlaps your day 6h · usually back in ~2h". The window is the middle 80% of the hours the person acted in over the last eight weeks (transitions, completed tasks, created records), shown in the viewer’s zone; it is left out under 12 samples and for machine accounts. The overlap is against the viewer’s own rhythm, or a 9-to-5 day when they have none. Out of office replaces the "back in" part. The profile payload carries it as `typical_hours_utc`.'
    },
    {
      type: 'h2',
      id: 'people-working-on',
      text: 'Working on: filter, sort, export, open in a queue'
    },
    {
      type: 'ul',
      items: [
        '`GET /api/users/:id/working-on?limit=` returns up to 1,000 of the records the person owns (default 30), as the viewer may read them.',
        'The card filters by collection, state and past SLA, sorts by urgency, time in state or name, and exports the filtered list as CSV.',
        '"Open in queue" lists the queues that read those collections (`GET /api/queues` now carries `source_collections`) and opens one at `/queues/:id?owner=<user id>`. The queue applies that owner filter once, drops the parameter from the address bar, and shows an "Owner: <name> ✕" chip.'
      ]
    },
    { type: 'h2', id: 'people-this-week', text: 'This week: what a person did' },
    {
      type: 'p',
      text: 'Administrators and the person’s own manager see a "This week" card on the Overview: records created, moved on, finished and sent back, approvals and rejections, comments and imports over the last 7 days, the collections the work went to, and up to ten records (finished and approved first). It is built from the activity log, workflow history, approval decisions, comments and import jobs, and narrowed to what the VIEWER may open — a record you cannot read is not counted, listed or named, and comment text and field values are never read. Records show by their display label only where you may read every field of the collection; otherwise as `#id`. "Summarise" adds two to four plain lines written by AI from that same narrowed payload (the person’s name is not sent).'
    },
    {
      type: 'pre',
      code: `GET /api/users/:id/activity-summary?days=7[&ai=1]   (admin, or the person's manager)
→ 200 { "data": { "figures": { "created", "updated", "moved", "completed", "sent_back", "approved", "rejected", "comments", "imports", … }, "by_collection": [...], "highlights": [...], "summary": "- …" | null } }
→ 403 NOT_THEIR_MANAGER`
    },
    { type: 'h2', id: 'people-compare', text: 'Compare and copy access' },
    {
      type: 'p',
      text: 'Access tab → Compare access: pick a second person to see role, scope limits, teams and approval seats side by side, with differences marked. "Copy access from" makes this person’s role and scopes (both limits and default filters) match the other person’s and adds them to the other person’s teams; it never removes a team, and approval seats are not copied (they come from owner groups). Preview first, with what each scope change does to the rows they can see; applying rebuilds the plan on the server.'
    },
    {
      type: 'pre',
      code: `POST /api/users/:id/copy-access          (admin)
{ "from": "<user id>", "include": { "role": true, "scopes": true, "teams": true }, "dry_run": true }
→ 200 { "data": { "role": {...} | null, "scopes": [...], "teams": { "add": [...], "keeps": [...] }, "empty": false, "applied": false } }
→ 400 "Pick a different person to copy from"`
    },
    { type: 'h2', id: 'people-replace-owner', text: 'Replace owner (approval seats)' },
    {
      type: 'p',
      text: 'Administrators: the Responsibilities card on someone’s page has a **Replace owner** button whenever the person sits in owner groups. It opens every owner seat they hold — one row per pipeline step and Region / Zone / Project Type / Project (the owner matrix dimensions, in matrix order; "Any" = the group does not narrow that dimension), grouped by pipeline step, with who else owns each seat and an "Only owner" mark where nobody else does. Clicking a step pill in the Approves list opens the table narrowed to that step. Filter by text or step, tick rows, a whole step, or everything shown, pick one or more new owners (up to 10), and replace in one two-press action: each new owner is added where they do not already sit and the person comes off the chosen seats. "Keep … on these seats too" adds the new owners without taking the person off — for a hand-over period. Use it when someone leaves or changes roles before their account is suspended. Every touched pipeline’s owner matrix is snapshotted first (pipeline editor → Owner matrix → versions), and the change is one activity row (`owner-seats-replace`).'
    },
    {
      type: 'pre',
      code: `GET  /api/owner-seats/:userId                 (admin)
→ 200 { "data": { "columns": ["Region", "Zone", "Project Type", "Project"],
                  "rows": [{ "id": 22414, "pipeline": "Bid Approval", "state": "Waiting on approval",
                             "values": { "Region": "BLT", "Zone": "EAST", "Project Type": "CMTS" },
                             "others": ["…"], "teams": 0, "is_default": false }] } }

POST /api/owner-seats/:userId/replace         (admin)
{ "ids": [22414, 23601], "to": ["<user id>", "<user id>"], "keep": false }   // or "all": true
→ 200 { "data": { "seats": 2, "added": 3, "already": 1, "removed": 2, "pipelines": 1 } }
→ 400 NO_SEATS | NO_SUCCESSOR | TOO_MANY_SUCCESSORS | SAME_PERSON
→ 422 SUCCESSOR_NOT_ACTIVE   (suspended, redacted or service accounts)`
    },
    { type: 'h2', id: 'people-view-as', text: 'View as' },
    {
      type: 'p',
      text: 'An admin’s header button on someone’s page. In the admin app it opens a NEW TAB as that person: the tab carries its own masquerade token in sessionStorage (it arrives in the URL fragment, which never reaches a server, and is removed at once), every request that tab makes rides it as a bearer token, and an amber bar says who the tab is. The admin’s other tabs stay signed in as the admin. "Stop viewing as" revokes the token and closes the tab. The tab never records a session replay. A host registers how it opens itself as someone else with `registerViewAsOpener`; without one the button does not show.'
    },
    { type: 'h2', id: 'people-day', text: 'One day of one person' },
    {
      type: 'p',
      text: 'Activity tab → Day (administrators): one date on one horizontal timeline in your own hours. Lanes: session recordings, pages visited, requests per minute (red where they failed), pipeline moves, record edits (created / changed / deleted; the automatic writes a move made fold into that move, and a bulk run folds into one mark), comments, file downloads, custom queries run, blocked actions (requests refused 401/403/409/422) and tasks created or completed. A lane whose source is not on this instance is left out; an empty point lane is hidden and still counted in the summary line. The "At work" strip shades the minutes with activity, and the summary says roughly how long they were active and idle. Hovering shows a card for that minute across every lane at once, named records included (names are read as you, so a record you cannot see stays unnamed). Several marks close together become a count bubble: click it to zoom to those minutes. Drag across the chart to zoom in, double-click to zoom out, Shift-click a mark (or Follow in the list) to fade everything but that record. "What they did" below lists the same events for the visible range, with lane switches. Week switches to a 7 × 24 grid of the week ending on the chosen day (darker = more going on); click an hour to open that day zoomed to it. ← → move a day (a week in Week), Esc clears the focus then the zoom, and the address keeps `?day=YYYY-MM-DD&at=HH:MM`, so a link opens the same view. Each day or week opened writes a `person-day-read` activity row (collection `nivaro_users`, item = the person), as reading the chat log does.'
    },
    {
      type: 'pre',
      code: `GET /api/journeys/day/:userId?date=2026-10-10&tz_offset=-120&app=     (admin)
  tz_offset = the viewer's getTimezoneOffset() at that local midnight; omitted → the server's zone
→ 200 { "data": { "date", "tz_offset", "day_start", "day_end",
                  "recordings": [{ "id", "app", "start", "end", "live" }] | null,
                  "pages": [{ "path", "session_id", "start", "end", "duration_seconds", "app", "label" }] | null,
                  "requests": [{ "minute", "count", "errors" }] | null,
                  "transitions": [{ "id", "at", "collection", "item", "from", "to", "label", "chain", "origin" }] | null,
                  "tasks": [{ "id", "at", "kind": "created" | "completed", "title", "collection", "item" }] | null,
                  "edits": [{ "id", "at", "action", "collection", "item", "group", "chain", "origin" }] | null,
                  "comments": [{ "id", "at", "collection", "item", "field", "text" }] | null,
                  "downloads": [{ "id", "at", "collection", "item", "name", "file" }] | null,
                  "queries": [{ "id", "at", "query", "name" }] | null,
                  "blocked": [{ "at", "method", "path", "status", "reason", "collection" }] | null,
                  "frustration": { … } | null,
                  "labels": { "records": { "<collection>:<id>": "name" | null }, "collections": { … } },
                  "capped": ["pages", ...] } }
→ 400 date must be YYYY-MM-DD / a real calendar day; tz_offset must be whole minutes (clamped to ±14h)

GET /api/journeys/week/:userId?end=2026-10-10&tz_offset=-120     (admin)
→ 200 { "data": [{ "date", "hours": [24 × requests], "activity": [24 × actions + moves + pages],
                   "requests", "actions", "moves", "pages" }, … 7 days ending on end] }`
    },
    { type: 'h2', id: 'people-slow-screens', text: 'Slow screens' },
    {
      type: 'p',
      text: 'Activity tab → Slow screens (administrators): the person\'s own slowest pages over the last 7 or 30 days — how often they opened each, median and p95 time, the worst, and the browsers and screen sizes they used. Expand a page for the slowest calls made while it loaded (their requests in the first seconds of their most recent visits to it), their slowest visits with browser and screen, and a Replay link when a session recording was running at that moment. A full load counts until its largest paint; a move inside the app until the new page settles. Browser timings and the request log are kept 14 days, so 30 days shows what is left. On a support ticket an administrator sees the same card for the requester: open at once when the ticket talks about slowness ("slow", "takes forever", "spinning"…), otherwise one press away. Read-only; the request log is read with NOLOCK and only for the moments those pages were loading.'
    },
    {
      type: 'pre',
      code: `GET /api/slow-screens/:userId?days=7|30      (admin)
→ 200 { "data": { "days", "timing_days", "samples", "journeys", "no_timings",
                  "devices": { "browsers": [{ "name", "n" }], "screens": [{ "name", "n" }] },
                  "pages": [{ "app", "page", "n", "loads", "moves", "median_ms", "p95_ms", "worst_ms", "visits",
                              "devices": [...], "calls": [{ "method", "path", "n", "visits", "median_ms", "worst_ms", "errors" }],
                              "slow_visits": [{ "at", "ms", "kind", "browser", "screen", "replay": { "recording_id", "offset_ms" } | null }] }] } }`
    },
    { type: 'h2', id: 'people-sign-in', text: 'Sign-in troubleshooter' },
    {
      type: 'p',
      text: 'Admin tools tab for administrators; at the top of the people page for people who work the support desk (members of a team an active support category routes to): why this person’s sign-ins failed over the last 30 days, so support can stop guessing. At the top, the failure to act on — the newest one since their last good sign-in — with a plain reason, what to do, and who can fix it (them, an administrator here, or their IT team). Below: their account checks right now (active here, role may sign in, active in the Microsoft directory, linked to a sign-in identity or still waiting to link by email), the last sign-in and which app it was for, live sessions, signed-in phones, and every attempt with its reason. Read-only.'
    },
    {
      type: 'ul',
      items: [
        'Reasons include: account suspended here, sign-in off for the role, disabled in Microsoft, another organisation’s account (wrong tenant), not in the directory, not assigned to the app, second check not finished, blocked by an access policy, locked or expired password at Microsoft, the app’s Microsoft setup is wrong, provider did not answer, sign-in page went stale (“Invalid session state”), browser dropped the cookie, code expired, email linked to another sign-in, wrong password or two-factor code, too many attempts, phone signed out.',
        'Microsoft’s own error number (for example AADSTS50057) is kept as a short code; its message text is never stored (it can contain the email). Passwords, codes and tokens are never recorded.',
        'Every failed sign-in leaves one `sign-in-failed` activity row on `nivaro_users` (item = the account when the attempt named it by subject, Microsoft id or email; at most one a minute per place and reason). A failure that named nobody shows as “Probably them” only when it came from the same address AND browser as one of their sign-ins in the last 90 days.',
        'Older `login-refused` and phone `device-revoked` rows show too. Failures from before this was added were not recorded, so the list starts empty.',
        'The support desk sees the same reasons, advice and attempts with every IP address removed and the browser only as its plain name (“Chrome on Windows”); “Probably them” is still worked out on the server. Live sessions are shown to administrators only.',
        '“Check refused requests” reads the request log (last 7 days) for requests made as them that were refused, by code — slower, so only on demand.'
      ]
    },
    {
      type: 'pre',
      code: `GET /api/users/:id/sign-in-troubleshooter              (admin, or support desk without IPs; else 403)
→ 200 { "data": { "window_days": 30, "checks": [{ "key", "ok", "label", "detail" }],
                  "last_success": { "at", "method", "browser", "ip", "app" } | null,
                  "apps": [{ "app", "at" }], "phones": [{ "name", "platform", "last_used_at" }],
                  "attempts": [{ "at", "outcome": "failed" | "signed_in" | "ended", "reason", "label",
                                 "explain", "todo", "owner", "method", "app", "code",
                                 "match": "named" | "browser", "browser", "ip" }],
                  "by_reason": [...], "current": { …attempt } | null }, "audience": "admin" | "desk" }
GET /api/users/:id/sign-in-troubleshooter/refusals?days=7   (same audiences; 1–14)
→ 200 { "data": [{ "code", "status", "message", "n", "last_at" }], "days": 7 }`
    },
    { type: 'h2', id: 'people-bulk', text: 'Users list bulk actions' },
    {
      type: 'p',
      text: 'Tick people on the Users list (the selection survives paging and filtering) for: set role, assign or clear a delegate, add to a team, send a message, check the directory, reactivate or suspend. Each person is changed on their own with an activity row; the bar reports who was changed, who already matched and who failed. You cannot change your own role or suspend yourself here.'
    },
    {
      type: 'pre',
      code: `POST /api/users/bulk                    (admin, at most 500 ids)
{ "ids": [...], "action": "set_role", "role_id": "<uuid>" }
{ "ids": [...], "action": "suspend" | "activate" }
{ "ids": [...], "action": "set_delegate", "delegate_id": "<uuid>" | null, "expires_at": "2026-12-31" }
{ "ids": [...], "action": "add_to_team", "team_id": 12 }
→ 200 { "data": { "results": [{ "id", "name", "outcome": "changed" | "skipped" | "failed", "reason" }], "changed", "skipped", "failed" } }`
    }
  ]
}
