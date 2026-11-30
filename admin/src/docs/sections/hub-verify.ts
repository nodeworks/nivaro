import type { DocSection } from '../types.js'

export const hubVerifyDocs: DocSection = {
  id: 'hub-verify',
  label: 'Hub smoke checks and extension versions',
  content: [
    { type: 'h1', id: 'hub-verify', text: 'Hub smoke checks and extension versions' },
    {
      type: 'p',
      text: 'Two Apps hub tabs check what a deploy left behind. Smoke checks (`/hub/smoke`) runs a few cheap checks against an environment after every promotion, rollback, Apply now, extension deploy, move and shared upgrade, and tells the app’s people when one fails. Extensions (`/hub/extensions`) shows which extension each environment runs, which environments are behind the one before them, and promotes one extension on its own. Hub administrators see and change everything; an app’s owners read their own apps — suites, runs and the extension matrix with its pins (image digests) — and change nothing.'
    },
    { type: 'h2', id: 'hub-verify-smoke', text: 'Smoke checks' },
    {
      type: 'p',
      text: 'Each environment has at most one suite of up to 20 checks, at most 10 of them signed-in reads and saved queries together (the app runs no more in one go: three at a time, 15 s each; the Hub waits that long plus 15 s). A run is queued for every deploy, move and shared upgrade of the environment that finished after the suite was saved (at most 6 hours back), and starts `Wait after the deploy` seconds after it finished (0–600, default 30). Run now runs it at once. The `hub-verify-smoke` job (every minute, one Hub process, at most 45 s of runs a minute; the rest wait for the next) queues and runs them; a run is never queued twice for the same deploy.'
    },
    {
      type: 'table',
      head: ['Kind', 'What it does', 'Expect'],
      rows: [
        [
          'Page answers',
          'A GET of a path on the environment’s own address (never another host), through the Hub’s outbound guard. No credentials, redirects are not followed.',
          'A status (default 200), optionally a text the page contains, a time limit'
        ],
        [
          'Signed-in read',
          'A GET of an `/api/` path, run by the APP over its hub link as its smoke identity (never a person’s token).',
          'A status, a row count range of the answer’s `data`, a time limit'
        ],
        [
          'Saved query',
          'A custom query by slug with its parameters, run by the app itself (never through its execute route) inside a transaction that is always rolled back. Only a query whose access is Signed in or Public, whose SQL is ONE statement starting with SELECT or WITH and using none of the words that write or reach outside (INSERT, UPDATE, DELETE, MERGE, INTO, EXEC, DDL, SET, DECLARE, OPENROWSET…), and whose every table the smoke role may read. The Hub asks the app before it saves the suite, and the app judges it again on every run (SMOKE_QUERY_*).',
          'A row count range (required), a status, a time limit'
        ]
      ]
    },
    {
      type: 'warn',
      text: 'An environment on a private address (10.x, 192.168.x, a .local or .internal name) needs its host in SSRF_ALLOW_HOSTS on the Hub, or its page checks fail with “its address is private”. Signed-in reads and saved queries need the hub link (a hub token; on a shared deployment, the deployment link) and an app on 0.3.215 or later.'
    },
    { type: 'h3', id: 'hub-verify-identity', text: 'The smoke identity' },
    {
      type: 'ul',
      items: [
        'The app makes it on first use: a role `Hub smoke check` (no administration, app access off, one policy: read every collection) and an account of its own kind (`hub_smoke`, an address `hub-smoke-…@nivaro.local`). Their ids are stored in the app (extension setting `nivaro-core` / `hub_smoke_identity`); the account is never looked up by address. No administrator can give an account that kind.',
        'Each signed-in read uses a temporary API key for it — scope read only, 3 minutes, never leaving the app — and the key is deleted after the run. A read still running when its 15 s are up is answered TIMEOUT at once and finishes in the background (it ends 401 once its key is gone). The answer is facts only: status, milliseconds, a row count and a short code, never a body or a value.',
        'An account of kind `hub_smoke` never signs in: password, token sign-in, password setup, Microsoft / OIDC / SAML, OAuth and phone sign-in all refuse it, a session naming it is ended, View-as answers HUB_SMOKE_ACCOUNT and SCIM cannot change it. Every other account kind, service logins included, signs in as before.',
        'When the stored account is no longer what the app made — another kind, given a password, an Entra id, an identity-provider id or a static token, moved to another role, suspended — or the role was given administration, sign-in or a write policy, every run is refused with a SMOKE_IDENTITY_* / SMOKE_ROLE_* code and nothing is repaired. Remove the stored setting row to start over.',
        'An environment refresh copies the source’s smoke account, role and stored setting together (the kind is not one the refresh keeps on the target).'
      ]
    },
    { type: 'h3', id: 'hub-verify-failure', text: 'When a check fails' },
    {
      type: 'table',
      head: ['Run', 'Meaning', 'What happens'],
      rows: [
        ['Passed', 'Every check held.', 'Nothing.'],
        [
          'Failed',
          'At least one check failed on the app’s own answer: a status, a time limit, the page text or a row count.',
          'Hub administrators and the app’s owners get a notice naming each failed check (urgent on production). With “let the rollback rule roll back”, a failed run after a PROMOTION that finished inside the rule’s window is a breach for the environment’s automatic rollback rule (Releases tab), which rolls back exactly as for its own figures.'
        ],
        [
          'Not judged',
          'Checks failed only because they could not be judged: no link, the link token refused, the app unreachable or too old, a timeout, maintenance, the smoke identity or a query refused, or the Hub stopped during the run.',
          'The people are told; nothing is ever rolled back for it.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Without an enabled rule watching that promotion the notice says it was not rolled back. A rollback, Apply now, extension deploy, move or upgrade is never rolled back for a smoke failure. The editor warns when the wait plus the longest run can outlast the rule’s window.'
    },
    { type: 'h2', id: 'hub-verify-extensions', text: 'Extension versions' },
    {
      type: 'p',
      text: 'Every 30 minutes (`hub-verify-extensions`, or Read now — one app at once, every app in the background) the Hub asks each environment’s app which extensions it loaded — id, status, manifest version and build — and reads what it pins there: a Docker stack’s extension pins, a GitLab environment’s pin file `extensions/<id>.pin` beside the driver’s pin file on the deploy branch (one line, `<repository>@sha256:<64 hex>`), or a shared deployment’s pins.'
    },
    {
      type: 'table',
      head: ['State', 'Meaning'],
      rows: [
        ['Leads', 'The first environment in the chain that has it.'],
        ['Same', 'Runs what the environment before it runs (pin, else build, else version).'],
        [
          'Behind',
          'Runs something else than the one before it, and not a newer x.y.z version. Promote… appears.'
        ],
        ['Ahead', 'Runs a newer x.y.z version than the one before it.'],
        ['Missing', 'The one before has it; this one did not load it.'],
        ['Not read', 'The Hub could not read it yet.']
      ]
    },
    { type: 'h3', id: 'hub-verify-promote', text: 'Promoting one extension' },
    {
      type: 'ul',
      items: [
        'Promote… takes the pin of the environment before (or another one you pick), shows the pin now and the pin it becomes, and starts after you type the environment key. Only an extension the app lists or one of its environments runs (UNKNOWN_EXTENSION otherwise).',
        'Docker: the pin is written inside the environment’s promotion lock as part of Apply now (a normal Hub deploy: freeze windows, verify, history, a smoke run after it). A deploy already running refuses it before anything is written; a start or a deploy that fails puts the old pin back, so a retry starts clean.',
        'GitLab: under the environment’s promotion lock and its branch’s lock the pin file is committed, a deploy record (kind `extension`) is written and the repository’s pipeline is watched like a promotion’s (the before job, then the deploy job, played when manual). Success → a smoke run follows; failure → the deploy fails and the people are told, like a failed promotion. The commit stays in git.',
        'Refused on a shared deployment (EXTENSION_ON_SHARED: its pins are the deployment’s, changed with an upgrade), while a move or an app creation of the environment is open (MOVE_OPEN, CREATION_OPEN), in a freeze window (FROZEN) and while the environment deploys (LOCKED). The plan shows each of these before you start.'
      ]
    }
  ]
}

export const hubJourneysDocs: DocSection = {
  id: 'hub-journeys',
  label: 'Hub browser journeys',
  content: [
    { type: 'h1', id: 'hub-journeys', text: 'Hub browser journeys' },
    {
      type: 'p',
      text: 'A browser journey is a short walk through an environment’s screens in a real headless browser: open a page, sign in as the environment’s Hub smoke account, click a button, wait for a heading, check the address, keep a picture. Smoke checks prove that addresses answer; a journey proves that people can get through the screens. Journeys live on the Smoke checks tab (`/hub/smoke`, card Browser journeys), at most 5 per environment. Hub administrators add, edit, run and remove them; an app’s owners read their own apps’ journeys, runs and pictures.'
    },
    { type: 'h2', id: 'hub-journeys-steps', text: 'Steps' },
    {
      type: 'p',
      text: 'Up to 25 steps of a closed list of kinds. Every field is plain text; the Hub builds every element lookup itself from a role and a name, a visible text or a field label — never a selector, a script or an address on another site. A journey starts with Go to (or Sign in, then Go to). Each step waits up to 10 s by default (0.5–30 s per step).'
    },
    {
      type: 'table',
      head: ['Step', 'What it does'],
      rows: [
        [
          'Go to',
          'Opens a path on the environment’s own address. An answer of 400 or more fails the step.'
        ],
        [
          'Sign in',
          'From here on the browser is the environment’s Hub smoke account (the read-only service account smoke reads use): it reads everything and changes nothing.'
        ],
        [
          'Click',
          'Clicks an element by its role (button, link, tab, menu item, checkbox, radio, option, switch, row, cell, heading, combobox) and its name, or by the text it shows.'
        ],
        ['Fill a field', 'Types a text into the field with that label (or placeholder).'],
        ['Submit', 'Presses Enter in the field with that label, or in the field that has focus.'],
        ['Wait for text', 'Waits until the page shows a text.'],
        ['Expect text', 'The page shows a text now — or, with Must not show, does not.'],
        ['Expect address', 'The address is, starts with, or contains a path on the environment.'],
        ['Take a picture', 'Keeps a picture of the page with the run.']
      ]
    },
    {
      type: 'warn',
      text: 'Text typed into a step is stored with the journey and shown in run logs. Never put a password or a secret in a step: the only sign-in a journey has is the Sign in step.'
    },
    { type: 'h2', id: 'hub-journeys-runs', text: 'When it runs' },
    {
      type: 'ul',
      items: [
        'After deploys (on by default): after every promotion, rollback, Apply now, extension deploy, move, shared upgrade and serving resource change of the environment that finished after the journey was saved (at most 6 hours back), `Wait after the deploy` seconds later — the same events smoke runs follow.',
        'On a schedule: every 5–1440 minutes as synthetic monitoring. Saving a schedule the Hub cannot keep is refused (409 JOURNEY_SCHEDULE_FULL): every enabled schedule’s time limit over its interval, added up across the Hub, stays under half the browsers it runs at once.',
        'A scheduled slot that cannot run is said, never hidden: when the run before is still waiting or running, or no Hub process with a free browser took it within 10 minutes, the slot is recorded Missed and the app’s people are told once (again only after a scheduled run passed).',
        'Run now (administrators; one waiting or running run per journey, else 409 JOURNEY_RUN_BUSY).',
        'The `hub-verify-journeys` job (every minute, one Hub process) queues and runs them two at a time — at most 2 journeys at once across the whole Hub, the limit kept inside the claim itself — each with a hard time limit (10–120 s, default 60) after which its browser is killed and the remaining steps are Not run. Runs and their pictures are kept 30 days.'
      ]
    },
    { type: 'h2', id: 'hub-journeys-browser', text: 'Where the browser runs' },
    {
      type: 'ul',
      items: [
        'Never in the Hub process. Each run starts one child process of its own with an EMPTY environment (only HOME and TMPDIR): no database, Redis, `ENCRYPTION_KEY`, session secret or sealed secret is handed to it, and it imports nothing from the API. It is handed only the origin, the pinned address, the steps, the time limit and — for a journey that signs in — the run’s short-lived key. Its answer is re-checked (step names and kinds come from the Hub’s own copy, texts are plain and clipped, pictures JPEG only) before anything is stored.',
        'Chromium’s own sandbox is REQUIRED. The full image installs Chromium’s SUID sandbox helper (root-owned, mode 4755, at `/usr/local/lib/nivaro/chrome-sandbox`) and hands it to the journey child only (`CHROME_DEVEL_SANDBOX`; the PDF/PNG renderer is unchanged): it gives Chromium its sandbox under Docker’s default seccomp profile, which blocks user namespaces, and when the Hub runs as uid 1000 — each such run shows `suid-sandbox`. Elsewhere Chromium uses its namespace sandbox. Where neither can start (no helper — a slim image or a non-Docker host — and user namespaces blocked, or the Hub runs as root without a separate user), journeys do not run: each run is Not judged with JOURNEY_SANDBOX_UNAVAILABLE and the Smoke checks page says what the operator can do — run the Hub as a non-root user with user namespaces allowed (for example a seccomp profile that permits them), or set `HUB_JOURNEYS_UNSANDBOXED=on`.',
        '`HUB_JOURNEYS_UNSANDBOXED=on` is REDUCED ISOLATION: Chromium then runs with `--no-sandbox` inside the isolated child, and each run shows it. A Hub running as root starts the child as `nobody` (it cannot read the Hub’s settings or root-only secret files); a Hub running as an ordinary user cannot switch user, so the child runs as that same user — a browser exploit could then read the Hub’s own process settings. Turn it on only for apps whose pages you trust.',
        'Only where the Hub image has Chromium (the full image). A Hub process without one never takes a run. Never on the render peer.',
        'Hard time limit: the journey’s own limit (10–120 s) inside the child, and the Hub stops the child 20 s after it (SIGTERM, then SIGKILL of the child and of the browser’s process group). The Hub makes each run’s browser profile and removes it afterwards, killed runs included.',
        'Pop-ups are closed, dialogs dismissed, service workers bypassed, downloads refused, and WebRTC sends no UDP.',
        'The network is the environment’s own address only: the browser resolves the environment’s host to the one address the Hub’s address guard checked (private addresses need `SSRF_ALLOW_HOSTS` on the Hub, as for http smoke checks) and no other name at all; requests to other sites are blocked and listed on the run.'
      ]
    },
    { type: 'h2', id: 'hub-journeys-key', text: 'How a journey signs in' },
    {
      type: 'ul',
      items: [
        'Sign in asks the app over the hub link (`POST /api/hub-link/verify/browser-key {ttl_seconds}`, on a shared deployment `/api/hub-deployment/verify/apps/:id/browser-key`, app 0.3.226+) for a temporary key for its read-only smoke account.',
        'The key is bound to the Hub’s address — the caller’s own (IPv4 /32 or IPv6 /128), or, when the app’s operator sets `HUB_EGRESS_IPS` (a comma list of IPv4/IPv6 addresses or CIDRs the Hub calls from), exactly those entries, and then the caller must be one of them; an address the Hub sends is never trusted on its own. A request carrying an X-Forwarded-For the app does not trust (TRUST_PROXY unset), whatever the proxy’s range, is refused (409 JOURNEY_KEY_UNBINDABLE) — a key is never minted without an address.',
        'It lives the journey’s time limit plus 20 s (never more than 150 s), reads only, 600 requests a minute, and works only on an ALLOW-list: the plain GET reads a signed-in screen makes (the shell, collections and records, layouts, field rules, presence, notifications, pipelines, comments, history, dashboards, queues, search) and a few read POSTs. Everything else answers 403 JOURNEY_KEY_REFUSED — GraphQL, MCP, files, export, every write, stream and socket tickets, huddle tokens, credential and Hub-link routes, and any route added later. A socket cannot sign in with it.',
        'At most 10 live at once per app (429 JOURNEY_KEYS_BUSY), counted and created under one lock. The Hub mints it, hands it to the run’s child only, never stores or logs it, and ends it as soon as the run is over — passed, failed or stopped.',
        'On a Hub shared deployment the app must allow it first: an administrator of the app, signed in on their own browser session (never an API key, run-as, View-as, an MCP call or a connected app — 403 OWN_SESSION_ONLY), turns on `PUT /api/hub-journeys/consent {enabled: true}` (logged; `GET` shows who and when). Until then every key is refused (403 JOURNEYS_NOT_ALLOWED). A dedicated app needs no consent (its operator gave the Hub its token).',
        'The key is not turned into a browser session: the smoke account never holds a session (every sign-in path refuses it), so the key rides only on the run’s own requests to the environment’s address.'
      ]
    },
    { type: 'h2', id: 'hub-journeys-production', text: 'Production journeys only look' },
    {
      type: 'p',
      text: 'On a production environment a journey may not type or submit: a journey with a Fill a field or Submit step is refused (409 JOURNEY_WRITES_ON_PRODUCTION) unless an administrator marks it Allow typing and submitting with a reason of at least 10 characters (kept with who and when, and in the activity log). The same rule is judged again before every run — an environment that became production refuses such a run (Not judged). An unmarked production journey’s browser also sends no write request at all (anything but GET, and a few read POSTs, is blocked and listed on the run) — public forms and beacons included, which no key guards. Either way the smoke account cannot change data.'
    },
    { type: 'h2', id: 'hub-journeys-failure', text: 'When a journey fails' },
    {
      type: 'table',
      head: ['Outcome', 'Meaning', 'What happens'],
      rows: [
        ['Passed', 'Every step passed.', 'Nothing.'],
        [
          'Failed',
          'A step failed on the app’s own answer: an error status, an element or text not there in time, a text that should not be there, a wrong address, the time limit.',
          'After a deploy: as for smoke checks — a notice to Hub administrators and the app’s owners (urgent on production), and with “let the rollback rule roll back” a failed run after a promotion is a breach for the automatic rollback rule. Scheduled: counts towards a streak (below).'
        ],
        [
          'Not judged',
          'The Hub could not judge the app: no browser, no sandbox (JOURNEY_SANDBOX_UNAVAILABLE), no link, the key refused or unbindable, the address refused, the app unreachable, a production refusal, the Hub stopped.',
          'The people are told after a deploy; nothing is rolled back; a scheduled run neither adds to nor ends a streak.'
        ],
        [
          'Missed',
          'A scheduled slot that did not run (the run before was still going, or no browser was free in time).',
          'Told once per run of misses; never counted as passed or failed.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Scheduled failures: after `alert_after` failed scheduled runs in a row (1–10, default 2) the journey’s alert fires once: tell the app’s people, page the person on call (the app’s rota; without one, a notice), or open an incident (sev3, sev2 on production, no freeze, pages on call; one open incident per journey — later streaks add a note to it). The next pass closes the journey’s pages, notes the incident and says it recovered; incidents are never resolved automatically.'
    },
    { type: 'h2', id: 'hub-journeys-results', text: 'Runs and trend' },
    {
      type: 'p',
      text: 'Each journey shows its last 30 runs as marks (green passed, red failed, amber not judged, grey missed; each opens its run), the pass rate over 24 hours and 7 days (only passed and failed runs count) and the median and slowest time of passed runs. A run lists every step with its time and result, the pictures it kept (one at the failed step, one per Take a picture step), whether the browser had its sandbox, and the sites and writes it blocked. Pictures and results show what the smoke account sees — it reads every collection — and the app’s owners on the Hub see them too. Pictures are served only by `GET /api/hub/journey-runs/:id/screenshots/:n` to people who may read the app.'
    },
    { type: 'h3', id: 'hub-journeys-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Who', 'What'],
      rows: [
        [
          'GET /api/hub/verify/journeys',
          'Admins, owners',
          'Every journey you may see, with its trend'
        ],
        [
          'GET /api/hub/environments/:envId/journeys',
          'Admins, owners',
          'An environment’s journeys, trends and recent runs'
        ],
        ['POST /api/hub/environments/:envId/journeys', 'Admins', 'Add a journey'],
        ['PUT /api/hub/journeys/:id', 'Admins', 'Save a journey (the whole journey)'],
        ['DELETE /api/hub/journeys/:id', 'Admins', 'Remove it with its runs and pictures'],
        ['POST /api/hub/journeys/:id/run', 'Admins', 'Run it now (202)'],
        ['GET /api/hub/journeys/:id/runs', 'Admins, owners', 'Its recent runs'],
        ['GET /api/hub/journey-runs/:id', 'Admins, owners', 'One run, step by step'],
        [
          'GET /api/hub/journey-runs/:id/screenshots/:n',
          'Admins, owners',
          'One picture (image/jpeg)'
        ]
      ]
    }
  ]
}
