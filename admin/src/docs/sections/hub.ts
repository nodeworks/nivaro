import type { DocSection } from '../types.js'

export const hubOverviewDocs: DocSection = {
  id: 'hub-overview',
  label: 'Nivaro Hub',
  content: [
    { type: 'h1', id: 'hub-overview', text: 'Nivaro Hub' },
    {
      type: 'p',
      text: "Nivaro Hub is Nivaro running in hub mode: one place that lists every Nivaro app an organisation runs, with each app's environments (development, staging, production), the version each one runs, whether it answers, and who owns it. Every app keeps its own database, its own users and its own admin. The Hub never reads an app's records and never signs in to an app as a person."
    },
    {
      type: 'warn',
      text: 'The Hub is built in phases. It adopts apps that already run and shows their status and deploy history, promotes and rolls back builds of GitLab-driven apps, keeps database servers and databases and creates new apps, runs apps as Docker swarm stacks through the Hub agent, and signs people in to apps that choose sign-in via the Hub (with direct Microsoft sign-in as the fallback and an app switcher). It places new apps on shared deployments (one process serving many apps), moves an environment between a dedicated stack and a shared deployment in either direction, and upgrades a shared deployment (see Shared deployments and Moving an environment).'
    },
    { type: 'h2', id: 'hub-overview-on', text: 'Turning hub mode on' },
    {
      type: 'p',
      text: 'Hub mode is off by default. With HUB unset an installation is an ordinary Nivaro: no Hub routes, no Apps item in the navigation, empty Hub tables. Hub mode is refused in cloud mode (CLOUD_META_DB_URL set) and on any shared deployment (HUB_SHARED_DEPLOYMENT set): the routes are not mounted and the hub feature is not advertised.'
    },
    {
      type: 'p',
      text: 'A standalone Hub (hub mode on, and no collections of its own beyond the Nivaro system tables) also lists `hub_only` in `GET /api/app-info`. Its admin sidebar then keeps only the pages a Hub needs: Overview, Apps, Users, Roles, Security Center, Activity, Health, Issues, Jobs, Database, API keys, Docs and Settings. The data pages (Collections, Flows, Dashboards and the rest) read data a Hub never holds, so they are left out. An installation that is a Hub and also holds app data keeps the full sidebar.'
    },
    { type: 'h2', id: 'hub-overview-look', text: 'How a standalone Hub looks' },
    {
      type: 'p',
      text: 'A standalone Hub looks like its own product, an ops control tower, so nobody mistakes it for one of the apps it runs. All of it switches on only with `hub_only`: a regular Nivaro, and a Hub that also holds app data, look exactly as before.'
    },
    {
      type: 'ul',
      items: [
        'Its own mark and name: a signal tower in amber on deep slate-navy, with "Nivaro Hub", in the top bar, on the sign-in page, on the loading screen, in the browser tab ("Hub · Apps — Nivaro Hub"), as the favicon and installed-app icons (`/hub-brand/`), in Hub email and as the `logo_url` of `GET /api/app-info` (the phone app shows it).',
        'An operator\'s own branding still wins: a logo uploaded in Settings → Project replaces the mark (the name "Hub" stays), a project name replaces "Nivaro Hub" (the database default "Nivaro CMS" counts as no name), and a chosen project or workspace colour replaces the amber everywhere: primary buttons, focus rings, links and selection, with text on it chosen by contrast.',
        "A top bar with the Hub's sections (Apps, Deploys, Hosting, Databases, Domains, Messaging, Monitoring, Costs, Access; see Finding your way below) and a System menu for the other pages the Hub keeps (Users, Roles, Settings…), in place of the icon rail. Sections and System follow the person's role and its UI permissions exactly as the sidebar did: a section shows when the person may open at least one of its pages, and opens on the first one they may. The grid button opens every page on one sheet; Find (also Ctrl/Cmd+K) finds a page by what it holds. Team chat, refresh, the watch list, the instance switcher and the theme stay in the bar; do-not-disturb and browser chaos are in the account menu. Below desktop width the sections fold into a menu that lists every page under its section, and on a phone the smaller tools move into it.",
        "A fleet strip under the top bar: one dot per environment, green running, amber needs a look, red not answering, hollow not checked yet. It is one read of the Hub's cached status (`GET /api/hub/strip`, never a live check of an app; an environment nobody looked at lately shows hollow), refreshed once a minute; a dot opens its app.",
        'Environment colours on every Hub screen, read from the environment key: production red-orange, staging violet, development teal, anything else grey (row stripes, tags, deploy history).',
        'Promotions, moves, shared upgrades and app creations show a run timeline (plan → run → check) above their step list; the running step pulses unless the browser asks for reduced motion.',
        'Any action on a production environment (promote, move, place on shared) sits in a red-orange frame and keeps its typed confirmation.',
        'Versions, digests, hosts and ids are set in a monospace face with tabular figures; Hub pages run denser.',
        'Under the bar a page shows one strip: the pages of the section it is in. A Hub that also holds app data keeps the sidebar and shows two strips instead (the sections, then the open section’s pages). Either way every page keeps its own path (`/hub/smoke`, `/hub/costs`…).'
      ]
    },
    {
      type: 'p',
      text: 'Mail from a standalone Hub uses its own layout (`api/templates/mail-hub/base.liquid`): a navy header band with the mark and an amber rule, sent as "Nivaro Hub" unless the instance names its own sender.'
    },
    {
      type: 'note',
      text: 'The look is set before the first paint: the server writes it into the page for a standalone Hub, and the browser remembers it for the next load. If a browser once opened a Hub at the same address as a regular Nivaro (a development machine), the Hub look shows for a moment until `GET /api/app-info` answers.'
    },
    {
      type: 'warn',
      text: "Two Hubs must not share one Redis database. The keys of promotion and creation locks (`nvr:hub:promote:<environment id>`), job logs and readiness carry no instance prefix (`REDIS_CHANNEL_PREFIX` covers pub/sub channels only), so two Hubs on one Redis database take each other's locks and read each other's logs by id. Give each Hub its own Redis database (or its own Redis)."
    },
    {
      type: 'table',
      head: ['Variable', 'Where', 'Meaning'],
      rows: [
        [
          '`HUB`',
          'The Hub deployment',
          '`on` (also `true` or `1`) turns the deployment into the Hub. Mounts `/api/hub/*`, adds `hub` to the features that `GET /api/app-info` lists, and shows Apps in the admin navigation.'
        ],
        [
          '`HUB_TOKEN`',
          'An app (any Nivaro instance the Hub watches)',
          'At least 32 characters. Mounts the read-only `GET /api/hub-link/status` route on that app, which answers only to this token as a bearer. Unset or shorter: the route is not mounted. The same value is saved in the Hub on that environment as its hub token. `HUB_TOKEN_FILE` works like every other setting that can be read from a file.'
        ],
        [
          '`HUB_URL`',
          'An app; the Hub',
          "On an app: the Hub's origin, for sign-in through the Hub and the app switcher (see Sign-in via the Hub). On the Hub: its one public address when it differs from the `PUBLIC_URL` origin — the issuer of its sign-in tokens and the `HUB_URL` it gives created apps and Docker stacks (unset: the `PUBLIC_URL` origin)."
        ]
      ]
    },
    {
      type: 'note',
      text: 'Hub tokens and driver tokens are stored encrypted and need `ENCRYPTION_KEY` on the Hub. Without it, saving one answers 400 `HUB_NEEDS_ENCRYPTION_KEY` and nothing is stored in plain text. Every GET shows a saved secret as ••••••; sending •••••• back on a save keeps the stored value, and sending an empty value clears it.'
    },
    { type: 'h2', id: 'hub-overview-nav', text: 'Finding your way' },
    {
      type: 'p',
      text: 'The Hub is organised by what things are, not by how the Hub works. Each section is the home of one kind of thing, and holds the Hub’s own things of that kind beside the outside accounts and resources of the same kind: an RDS instance is on Databases, a Route 53 zone on Domains, a Slack channel on Messaging. The section names are the provider groups’ names (`GET /api/hub/provider-types` → `categories`), so one word means one thing in the navigation, in the provider picker and on an app’s page.'
    },
    {
      type: 'table',
      head: ['Section', 'Pages', 'Outside providers that live here'],
      rows: [
        [
          'Apps',
          'Apps · Usage · Dependencies · App services · Templates · New app defaults · Clone & retire',
          'Payments, AI, calls and video (Stripe, Anthropic, OpenAI, LiveKit) on App services'
        ],
        [
          'Deploys (Code and deploys)',
          'Releases · Change calendar · Smoke checks · Extensions · Config promotion · Code & pipelines',
          'GitHub, GitLab, Vercel, Expo, Docker Hub, Jira; ECR repositories'
        ],
        [
          'Hosting (Hosting and servers)',
          'Hosts & regions · Deploy locations · Shared deployments · Capacity · Scaling · Storage · Cloud accounts',
          'AWS, Azure, Portainer: networks, servers, buckets, load balancers'
        ],
        [
          'Databases (Databases and caches)',
          'Databases · Backups & refresh',
          'Neon, Upstash, Redis Cloud; RDS and Azure SQL'
        ],
        [
          'Domains (Domains, DNS and certificates)',
          'Domains & certificates',
          'Cloudflare, Namecheap, Let’s Encrypt; Route 53 zones and records, ACM certificates'
        ],
        [
          'Messaging (Messaging and alerts)',
          'Channels & routes · On-call',
          'Slack, Teams, PagerDuty, SendGrid, Mailgun, Twilio, Firebase; SES and SNS; notify routes'
        ],
        [
          'Monitoring (Monitoring and security)',
          'Fleet · Health · Issues · Incidents · Status pages · Security · Ask the Hub',
          'Sentry and Snyk on Security'
        ],
        ['Costs', 'Costs', 'Provider spend, budgets and spend limits'],
        [
          'Access (People and access)',
          'People · Sign-in · Access reviews · Secrets · Outside accounts · Audit log',
          'Entra and Auth0 on Sign-in; every account in one list on Outside accounts'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'Connecting an account is a step on the page where it is needed: "Connect a DNS provider" on Domains & certificates offers only providers that hold domains, DNS or certificates (AWS is among them, for Route 53). The full list of accounts, with what each shares between apps, is Access → Outside accounts (`/hub/connections`).',
        'Each of those pages lists what apps hold of that kind (name, kind, environment, state, drift, cost). Open takes you to the app, on that environment’s outside resources, where a change is planned.',
        'An app’s page shows every outside resource the app uses, grouped the same way, with state, drift and cost; Change opens the environment’s panel, and the group name opens its home. Under the app’s name a row of links opens the Hub pages about that app, each narrowed to it (Releases, Config promotion, Versions and uptime, Health, Issues, Incidents, Costs and On-call by app; Smoke checks, Backups and Usage by environment).',
        'Find (Ctrl/Cmd+K) knows the pages by meaning: "dns", "certificate" and "route 53" find Domains & certificates, "postgres" and "rds" Databases, "slack" Channels & routes, "github" Code & pipelines, "budget" Costs. It also finds an app by name.',
        'Renamed on 2026-11-27, paths unchanged: Changes → Change calendar, Config → Config promotion, Drivers → Deploy locations, Hosts → Hosts & regions, Targets → New app defaults, Backups & data → Backups & refresh, Access → Access reviews, Audit → Audit log, Connections → Outside accounts. Shared infra merged into Outside accounts and into each kind’s page; `/hub/shared-infra` redirects to `/hub/connections` with its query (`?change=<id>` still opens the change). Certificates and Domains moved from Security to Domains & certificates; notify routes from Connections to Channels & routes.',
        'An app owner (signed in, not a Hub administrator) is offered only pages an owner can use. Pages only administrators use are left out of the bar, the strips, the all-pages sheet and Find: Templates, New app defaults, Config promotion, Hosts & regions, Deploy locations, Shared deployments, Capacity, Scaling, Backups & refresh, People, Secrets, Outside accounts and Audit log. A home with nothing left does not show. The System menu follows the same rule: an owner is offered Overview, Issues and Docs there, and not Users, Roles, Security & privacy, Activity, Health, Jobs, Database, API Keys or Settings, which only administrators can use. Databases stays: an owner sees there what their apps hold at providers. The address of an admin-only page still opens and says who manages it.',
        'Releases, Incidents, On-call and Costs take `?app=<id>` too: the page shows that app only, says so, and "Show every app" takes the filter off. Every link from an app’s page carries it.',
        'Every earlier address still opens its page, and a role’s UI permissions still hide the same pages: no page changed its path.'
      ]
    },
    { type: 'h2', id: 'hub-overview-adopt', text: 'Adopting an app' },
    {
      type: 'p',
      text: 'Adopting records an app that already runs. Open Apps → Adopt existing app (Hub administrators only) and give the app a key (lowercase letters, digits and dashes, for example `efp`) and a name, then one row per environment: its key, its base URL (scheme, host and optional port, no path) and, optionally, its hub token. Choose a GitLab driver and branch if you want its deploy history to show.'
    },
    {
      type: 'ul',
      items: [
        'Adopting never redeploys, restarts or writes to the app. The Hub only reads: `GET /api/hub-link/status` with the hub token, or the public `GET /api/version` and `GET /api/health` without one.',
        'A GitLab driver holds the API URL, project, branch, pin file, deploy job name and a token (stored encrypted). In phase 1 it is used only to read pipelines and their deploy job; nothing is pushed or played.',
        "Deploy history lists the last pipelines on the driver's branch, with the deploy job result and the Nivaro version read from the commit subject (for example `chore: sync for nivaro 0.3.208`).",
        'An app can be deleted only after its environments are removed.'
      ]
    },
    { type: 'h2', id: 'hub-overview-status', text: 'Environment status' },
    {
      type: 'p',
      text: 'Each environment shows one status. The Hub asks every environment at the same time with an 8 second limit, so one environment that does not answer never stops the others from showing. Answers are kept for 30 seconds; Refresh asks again at once.'
    },
    {
      type: 'table',
      head: ['Shown as', 'State', 'Meaning'],
      rows: [
        ['Running', '`ok`', 'The app answered and its checks are healthy.'],
        [
          'Running with warnings',
          '`degraded`',
          'The app answered, but its preflight or health is not healthy, or it answered with an unexpected HTTP status.'
        ],
        [
          'Not answering',
          '`unreachable`',
          'No answer within 8 seconds, the connection failed, or the saved base URL is not a valid http(s) address.'
        ],
        [
          'Hub link refused',
          '`link_refused`',
          'The app answered, but the hub link cannot be used. The Hub never falls back to treating the app as healthy. See the error codes below.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'An environment with a hub token is read through the hub link. An environment saved without one is read through the public version and health routes (source `public`) and shows the version and the health verdict only. An app that has no `HUB_TOKEN` is read publicly only if the environment was saved without a token; saved with a token, it shows `link_refused` / `HUB_LINK_MISSING`.'
    },
    {
      type: 'p',
      text: 'The error shown with a status is one of these codes. The environment row says the cause in a short line under the status (for example "The app has no HUB_TOKEN" or "No answer"); the status chip carries the same words for screen readers.'
    },
    {
      type: 'table',
      head: ['State', 'Error', 'Cause'],
      rows: [
        [
          '`link_refused`',
          '`HUB_LINK_REFUSED`',
          "The app answered 401 or 403, or 429 with this code (its failed-token brake). The token saved in the Hub does not match the app's `HUB_TOKEN`."
        ],
        [
          '`link_refused`',
          '`HUB_LINK_MISSING`',
          'The app answered 404: it has no `HUB_TOKEN`, so no hub link. The most common case when adopting.'
        ],
        [
          '`link_refused`',
          '`HUB_LINK_REDIRECT`',
          'The app answered with a redirect. The token is never sent on to another address.'
        ],
        [
          '`link_refused`',
          '`HUB_SECRET_UNREADABLE`, `HUB_SECRET_NOT_SEALED`',
          'The saved token cannot be decrypted (wrong `ENCRYPTION_KEY`) or is not encrypted. Enter it again.'
        ],
        ['`unreachable`', '`TIMEOUT`', 'No answer within 8 seconds.'],
        ['`unreachable`', '`UNREACHABLE`', 'The connection failed.'],
        [
          '`unreachable`',
          '`BAD_BASE_URL`',
          'The base URL is not a valid http(s) address. Shown at once, nothing is requested.'
        ],
        [
          '`degraded`',
          '`HTTP_<n>`',
          'The hub link or a public route answered with another HTTP status, n.'
        ],
        [
          '`degraded`',
          '`HEALTH_<verdict>`',
          'The public health route answered 200 with a verdict other than `ok`.'
        ]
      ]
    },
    {
      type: 'p',
      text: "Through the hub link, the app's preflight status decides the state: `ok` and `warn` count as healthy (Running); anything else is Running with warnings. Two values besides the usual ones: `timeout` (the app's preflight took over 4 seconds; its readiness score is then null) and `unknown` (its preflight threw). When the app names failing preflight checks, the status carries their ids as `failing` (at most 20, ids only, never a check's detail) and the environment row shows them as \"Failing checks: …\"."
    },
    { type: 'h2', id: 'hub-overview-who', text: 'Who can do what' },
    {
      type: 'ul',
      items: [
        'Hub administrators (administrators of the Hub deployment) see every app, adopt and delete apps, manage environments, drivers and owners.',
        "An app owner, assigned on the app's Owners list, sees only the apps they own, with their environments, status and deploy history. Another app's id answers 404, as if it did not exist.",
        "Inside an app nothing changes. Being a Hub administrator or an app owner grants nothing in the app; the app's own roles decide everything."
      ]
    },
    { type: 'h2', id: 'hub-overview-api', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET /api/hub/apps`, `GET /api/hub/apps/:id`',
          'List apps (administrators: all; others: the apps they own) and read one with its environments and owners.'
        ],
        [
          '`GET /api/hub/strip`',
          "The fleet strip of a standalone Hub: every environment the caller may see (administrators: all; owners: their apps' environments) with its cached status only (never a live probe), in one answer `{entries, truncated}` (at most 200). Kept 30 s per view; concurrent asks share one read; API keys need `hub:read`."
        ],
        [
          '`POST/PATCH/DELETE /api/hub/apps`, `PUT /api/hub/apps/:id/owners`',
          'Create, edit, delete and set owners (administrators). Deleting an app that still has environments answers 409 `HAS_ENVIRONMENTS`.'
        ],
        [
          '`POST /api/hub/apps/:id/environments`, `PATCH/DELETE /api/hub/environments/:envId`',
          "Manage an app's environments (administrators). Deleting an environment, or moving it off its placement, also deletes its dedicated placement unless another environment still names it."
        ],
        [
          '`GET /api/hub/apps/:id/status`, `GET /api/hub/environments/:envId/status`',
          'Read status. `?fresh=1` skips the 30 second cache.'
        ],
        [
          '`GET /api/hub/environments/:envId/deploys?limit=20`',
          "Read-only deploy history from the environment's GitLab driver. `limit` is capped at 50. An environment with no placement or driver answers 200 `{ data: [], reason: 'NO_DRIVER' }`. Answers are kept for 60 seconds per environment and limit (refusals never); `?fresh=1` skips that, and editing the environment, its placement or its driver forgets it."
        ],
        [
          '`GET/POST/PATCH/DELETE /api/hub/drivers`, `POST/GET/PATCH/DELETE /api/hub/placements`',
          'GitLab drivers and dedicated placements (administrators). Deleting a driver answers 204 and also deletes its placements no environment names; while an environment names one of its placements it answers 409 `IN_USE`. Deleting a placement answers 204, or 409 `IN_USE` while an environment names it.'
        ]
      ]
    },
    { type: 'h3', id: 'hub-overview-errors', text: 'Route errors' },
    {
      type: 'table',
      head: ['Status', 'Code', 'When'],
      rows: [
        [
          '400',
          '`HUB_NEEDS_ENCRYPTION_KEY`',
          'A secret was saved but the Hub has no `ENCRYPTION_KEY`.'
        ],
        [
          '400',
          '`SECRET_REQUIRED`',
          'An environment save changes the base URL origin while a hub token is stored and the token is not entered again; or a GitLab driver save changes its API origin or project while a token is stored and the token is not entered again. A stored token never follows a changed address, so it cannot reach a new host without being typed again.'
        ],
        [
          '400',
          '`BAD_SECRET`',
          'A hub token (environment) or token (driver) that is neither text nor null. An environment token of only spaces clears it.'
        ],
        [
          '400',
          '`BAD_PLACEMENT`',
          'An environment save names a `placement_id` that is not a placement id, or no such placement exists.'
        ],
        ['404', '`NOT_FOUND`', 'Hub mode is off, or the app is not one the caller owns.'],
        [
          '409',
          '`KEY_TAKEN`',
          'An app key, or an environment key within its app, is already used.'
        ],
        ['409', '`HAS_ENVIRONMENTS`', 'Deleting an app that still has environments.'],
        [
          '409',
          '`PLACEMENT_IN_USE`',
          'An environment save names a placement another environment already uses (a dedicated placement belongs to one environment).'
        ],
        ['409', '`IN_USE`', 'Deleting a driver or a placement an environment still uses.'],
        [
          '409',
          '`DRIVER_MISCONFIGURED`, `HUB_SECRET_UNREADABLE`, `HUB_SECRET_NOT_SEALED`',
          'Reading deploy history: the driver is incomplete, or its saved token cannot be read.'
        ],
        ['502', '`GITLAB_UNREACHABLE`', 'Reading deploy history: GitLab did not answer.']
      ]
    },
    {
      type: 'p',
      text: 'Every write adds a row to the activity log. All Hub routes answer 404 when hub mode is off.'
    }
  ]
}

export const hubLinkDocs: DocSection = {
  id: 'hub-link',
  label: 'Hub link',
  content: [
    { type: 'h1', id: 'hub-link', text: 'Hub link' },
    {
      type: 'p',
      text: 'The hub link is the one door an app opens to its Hub. It is a single read-only route, `GET /api/hub-link/status`, mounted only when the app has `HUB_TOKEN` set (32 characters or more). The Hub sends that token as `Authorization: Bearer <token>`; any other caller, or no token, gets 401 `HUB_LINK_REFUSED`. The answer is never cached (`Cache-Control: no-store`) and the preflight behind it is reused for 15 seconds. No session, API key or OAuth token opens it. From 0.3.215 the same token also opens `GET /api/hub-link/usage`, the capacity figures the Capacity tab samples (see Capacity and limits).'
    },
    { type: 'h2', id: 'hub-link-returns', text: 'What it returns' },
    {
      type: 'table',
      head: ['Field', 'Content'],
      rows: [
        ['`version`', 'The Nivaro version the app runs.'],
        ['`environment`, `instance`', 'The environment label and instance name.'],
        [
          '`preflight`',
          '`status` (`ok`, `warn`, `timeout` or `unknown`, among others) and the names of any failing checks.'
        ],
        [
          '`readiness_score`',
          'The cached readiness score, never a live run; null while not yet computed or when the preflight timed out.'
        ],
        ['`process`', 'Uptime, memory in MB and database pool figures (used, free, pending).'],
        [
          '`recent` (only with `?recent_minutes=N`, 1–60)',
          'Counts over the last N minutes: requests answered, 5xx answers, front-end crash reports. Read by automatic rollback rules (see Hub release operations).'
        ],
        [
          '`release_facts` (only with `?release_facts=1`)',
          'The migration names this build ships and the setting names it knows. The Hub diffs two versions for release notes.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-link-never', text: 'What it never returns' },
    {
      type: 'ul',
      items: [
        'Records, counts from business tables, field values or file contents.',
        'Users, roles, sessions, settings or credentials.',
        'Anything that changes the app: the route cannot restart it, pause it, write config or create users.'
      ]
    },
    {
      type: 'note',
      text: 'The link started read-only. Later phases added seeding a first administrator and, for moves, strict maintenance on and off, retiring an app, a shared-readiness report and file transfer (see Moving an environment), and, from 0.3.215, two read-only summaries the Hub collects every 15 minutes: issue and crash groups (`GET /api/hub-link/ops/issues`, see Issues across apps) and stored-files usage (`GET /api/hub-link/ops/files`, see Storage health). An app that does not set HUB_TOKEN has no hub link at all: the route answers 404, which the Hub shows as `link_refused` / `HUB_LINK_MISSING` for an environment saved with a token. An environment saved without a token is read through the public version and health routes instead.'
    }
  ]
}

export const hubPromotionsDocs: DocSection = {
  id: 'hub-promotions',
  label: 'Hub promotions',
  content: [
    { type: 'h1', id: 'hub-promotions', text: 'Hub promotions' },
    {
      type: 'p',
      text: 'A promotion moves a version that one environment already runs on to the next environment (for example staging to production), through GitLab. The Hub plans it, shows you the plan, waits for you to confirm, then runs it step by step and checks that the environment really answers with the new version. A rollback goes back to a version the environment ran before.'
    },
    {
      type: 'warn',
      text: "Until a Hub administrator switches on 'The Hub deploys this environment' (the `hub_managed` setting) for an environment, it cannot be promoted or rolled back from the Hub. It is off by default, so adopting an app never changes how it is deployed."
    },
    { type: 'h2', id: 'hub-promotions-components', text: 'Components' },
    {
      type: 'p',
      text: "An environment is deployed in one or more components, run in order. Each component has its own GitLab driver, source branch, target branch, deploy job and a check address. The API component is the Nivaro image; the frontend component is the portal in front of it. Each component is merged, then deployed, then checked before the next one starts. Within one promotion the API is deployed first, and the portal only after the API's deploy passed. The Hub does not stop a promotion that moves only the portal while the API stays on an older version: when a portal needs a newer API, promote the API first."
    },
    {
      type: 'ul',
      items: [
        'API component: the Hub takes the newest deploy commit on the source branch whose subject ends with `nivaro <version>` and a pin of the version. The pin is three lines: the version, the image digest and, when both are real, the slim image digest. It is refused when the image or its digest is not on the registry.',
        'The target branch moves once per component. For the API, the Hub builds the merge of the deploy commit and the pin on a temporary branch, then merges that branch into the target branch in one merge. A deploy job that runs on every push therefore runs once, on the deploy commit and its pin together. When the target branch already holds the deploy commit, the pin is one commit on it.',
        "Frontend component: the Hub merges the commit that the environment before this one is serving. That commit must already be on the component's source branch. When the target branch already holds it, the Hub deploys the target branch's current head: the plan names that head, and the run stops without changing anything if the head moved since the plan, or if the commit reached the branch only after a plan that expected to merge it, or left the branch after a plan that saw it there.",
        "A Hub administrator adds components to an environment under its settings. An environment with none stored uses its placement driver as a single API component, deploying to the placement's branch; adding a component stores that one first, with the same branch."
      ]
    },
    { type: 'h2', id: 'hub-promotions-run', text: 'Promoting' },
    {
      type: 'p',
      text: "Open the environment, choose Promote, and pick a version. The Hub lists versions the previous environment runs or ran, newer than the one here: what it answers now, what the Hub deployed there, and what its own successful deploy jobs in GitLab ran (the pin file at each job's commit, newest 50 jobs), so a staging deployed by the release chain that has moved on still offers the older version. It shows the plan in plain words and every reason it cannot start, each with the planner's own details. To start, type the environment's key to confirm. The start carries the plan you saw: the Hub plans again, and if anything it would do changed (a commit, a pin, a version, a component, the driver or repository that deploys it, or its check address), it starts nothing, shows the new plan and asks you to check it again."
    },
    {
      type: 'ul',
      items: [
        'Hub administrators promote and roll back every environment. The owners of the app do it on every environment but production (the last of the chain, or one named production) unless an administrator turned on Owners may deploy production for the app; on production they get 403 `PRODUCTION_ADMIN_ONLY` (see App owners and people). Anyone else gets nothing, as if the environment did not exist.',
        'A run is bound to the repositories its drivers named when it started. If a Hub administrator points a driver at another repository while it runs, the next step that would use it stops with `DRIVER_CHANGED` and nothing more is written; the run never deletes branches in the other repository either.',
        'An app the Hub created is checked again at the start of each step in its own deploy repository: the project must still read its CI configuration from the pinned template and keep pipeline variables locked. If someone changed that, the step stops with `CI_CONFIG_REFUSED` before anything is written there; the Hub does not put the setting back during a promotion (saving the target does).',
        "Verify: after each deploy the Hub reads each component's check address. The API must answer the planned version. A frontend must answer the planned commit or the commit its deploy job actually ran on (a merge commit, or the branch's current head when the branch already held the commit). Each must answer twice in a row. The Hub asks every 15 seconds, at most 40 times, then the step fails.",
        'The Hub records the commit and pipeline each deploy job ran on in the run. A rollback redeploys exactly that build.',
        'Only one promotion runs per environment at a time, even if Redis loses the lock: a running promotion also writes a heartbeat to its run every minute, and a start is refused while that heartbeat is fresh.',
        'Cancel stops the run at the next step boundary, right before a merge into a target branch, or while the Hub waits for a deploy job. The Hub asks again right before it reads and plays a manual deploy job, so a cancel made on another Hub server is seen too, and the job is never played after a cancel. A deploy job GitLab already started keeps running in GitLab.',
        'A promotion that stopped between components (cancelled or failed) can be finished: the version list offers the version the environment already runs, marked as finishing the stopped promotion. Components already deployed with that version are skipped (an API whose branch already holds the deploy commit and the same pin is not deployed again), and the rest run. The Hub never rewrites the pin of the version that is running: if the image for that version changed since it was deployed, the plan is refused with `PIN_CHANGED`.',
        'A run whose server stopped shows Interrupted within a few minutes: once its lock has run out and its heartbeat is stale, the next look at the run or the history marks it, and Cancel marks it at once. Its job is marked failed too, and the temporary branches it made are deleted. Nothing already deployed is undone: check the environment, then start again.'
      ]
    },
    { type: 'h2', id: 'hub-promotions-rollback', text: 'Rolling back' },
    {
      type: 'p',
      text: 'Roll back goes only to a version the Hub itself deployed here successfully, with the build of every component recorded: the commit its deploy job ran on and, for the API, that pipeline. Versions deployed before the Hub took over are never offered. Roll back is confirmed the same way as a promotion. A rollback redeploys exactly the recorded builds; it never merges, never commits a pin and does not read the registry.'
    },
    {
      type: 'ul',
      items: [
        "API: the Hub reruns the deploy job of the build it deployed with that version: the commit that carried that version's pin, in its own pipeline. That pipeline builds the extension of the same commit, so Nivaro and the extension go back together. If the Hub did not record that pipeline, the plan is refused with `ROLLBACK_NOT_RECORDED`.",
        "The target branch keeps the newer pin, so promoting the newer version again moves the environment forward: the branch already holds it and its deploy job already passed, so the Hub checks what the environment runs (as the plan reads it) and, when that is not the version being promoted, reruns that deploy job. When the environment already runs it, nothing is rerun. A portal with no check address cannot be read, so it is rerun only when the Hub's own record shows it last deployed a different build there (after a rollback). A new push to the branch also deploys forward. If GitLab refuses that rerun, the run fails with `REDEPLOY_REFUSED_BY_GITLAB`.",
        'Order: a rollback redeploys the portal first, then the API (a promotion goes the other way). People never get the newer portal against the older API while the portal redeploys, and if GitLab refuses to rerun the portal build the API has not moved.',
        "Frontend: the Hub reruns the deploy job of the exact build it deployed with that version (the merge commit's pipeline). The plan checks that build first: if the commit is no longer on the target branch, GitLab no longer has the build, or its deploy job cannot be rerun, the plan is refused with `FRONTEND_ROLLBACK_NO_BUILD` and nothing runs, so the API is never rolled back alone. A rollback never merges an old commit back into the branch.",
        "If GitLab refuses to rerun a deploy job, the run fails with `ROLLBACK_REFUSED_BY_GITLAB`. The usual cause is the project setting 'Prevent outdated deployment jobs': allow job retries for rollback deployments in the project's CI/CD settings, or roll back by hand."
      ]
    },
    { type: 'h2', id: 'hub-promotions-blockers', text: 'Why a promotion cannot start' },
    {
      type: 'p',
      text: 'The plan lists every reason at once. Fix them and plan again.'
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`NOT_HUB_MANAGED`',
          "The environment is not switched on for the Hub. A Hub administrator turns on 'The Hub deploys this environment'."
        ],
        [
          '`PROMOTION_RUNNING`',
          'A promotion of this environment is already running. Wait or cancel it.'
        ],
        [
          '`NO_PREVIOUS_ENVIRONMENT`',
          'This is the first environment, so there is nothing to promote from.'
        ],
        [
          '`PREVIOUS_NEVER_RAN`',
          'The environment before this one never ran the version: not now, not in a Hub deploy, and not in one of its newest 50 successful deploy jobs in GitLab. Promote it there first.'
        ],
        [
          '`ALREADY_RUNS`',
          'This environment already runs that version, and every component was deployed with it. Two exceptions are not refused: a run that stopped between components (promote the version again to finish it), and a re-stamp, where the release commit for that version is not yet on the target branch: an extension-only change released again under the same version tag.'
        ],
        ['`OLDER_THAN_CURRENT`', 'The version is older than the one running here. Use Roll back.'],
        [
          '`NOT_DEPLOYED_BEFORE`',
          'Rollback only: this environment never deployed that version successfully.'
        ],
        [
          '`NO_SOURCE_COMMIT`',
          "API: no commit on the source branch has a subject ending with `nivaro <version>`. The release must land on the deploy repository's source branch first."
        ],
        [
          '`FRONTEND_UNKNOWN`',
          'Promote: the Hub cannot tell which frontend commit the environment before this one serves. Its check address must answer with a commit.'
        ],
        [
          '`ROLLBACK_BUILD_UNKNOWN`',
          'Roll back only: the Hub has no record of the frontend build it deployed with that version, so it cannot redeploy it. Nothing runs.'
        ],
        [
          '`FRONTEND_NOT_ON_SOURCE`',
          "The frontend commit the previous environment serves is not on the component's source branch. Merge it there first."
        ],
        [
          '`ROLLBACK_NOT_RECORDED`',
          'Roll back only: the Hub has no record of the API build it deployed with that version (the commit or its pipeline), or of the image a stack deploy of it ran, so it cannot redeploy it. Nothing runs.'
        ],
        [
          '`ROLLBACK_NO_BUILD`',
          "Roll back only: the API build the Hub deployed with that version is no longer on the target branch, GitLab no longer has its pipeline, or its deploy job can't be rerun. Nothing runs."
        ],
        [
          '`FRONTEND_ROLLBACK_NO_BUILD`',
          "Roll back only: the frontend build the Hub deployed with that version is no longer on the target branch, GitLab no longer has it, or its deploy job can't be rerun. Nothing runs."
        ],
        [
          '`HEAD_UNKNOWN`',
          'The target branch already holds the frontend commit, so the Hub would deploy the branch head, but GitLab did not say which commit that is. The Hub deploys only a head it names in the plan. Plan again.'
        ],
        [
          '`PIN_CHANGED`',
          'Promoting the version that already runs here would rewrite its pin: the image for that version changed since it was deployed (the plan shows the pinned and the new digests), or the target branch has no pin for it at all. The Hub never writes a pin for the version that is running. Publish a new version instead.'
        ],
        [
          '`IMAGE_MISSING`',
          'Promote only: the image for that version is not published on the registry the Hub reads.'
        ],
        [
          '`IMAGE_NO_DIGEST`',
          'Promote only: the registry has the image but gave no digest, which the pin needs.'
        ],
        ['`NO_COMPONENTS`', 'The environment has nothing to deploy. Add a driver or components.'],
        ['`NO_DRIVER`', 'A component has no GitLab driver. Pick one for it.'],
        ['`BAD_VERSION`', 'The version is not in the form 0.3.210.']
      ]
    },
    { type: 'h2', id: 'hub-promotions-gitlab', text: 'GitLab prerequisites' },
    {
      type: 'p',
      text: "The Hub works only through GitLab's API, as the driver's token. Check each deploy repository and portal repository before the first promotion."
    },
    {
      type: 'ul',
      items: [
        'Merge method: the project must allow merges that are not fast-forward (merge commit), and must not require squash. Every Hub merge is a merge request with a merge commit; a fast-forward-only or squash-required project cannot be promoted.',
        "'Pipelines must succeed' refuses the Hub's merge: the Hub waits only about 30 seconds for a merge request's pipeline. Turn it off on these projects, or make sure merge requests from `hub/promote-*` branches get no pipeline that has to pass.",
        'The token must be allowed to merge into the protected target branch (for example production): Maintainer, or named in the branch protection as allowed to merge.',
        'CI rules: a push of a `hub/promote-*` branch is a branch push. Check that the rules run no deploy job on those branches (deploy jobs only on the target branches).',
        "Artifacts: a rollback reruns only the deploy job of the earlier pipeline. If that job needs build_extension's artifacts and GitLab has expired them, the rerun cannot rebuild the old extension. Set the artifact expiry of deploy-repository builds at least as long as you may want to roll back, or keep the artifacts of deployed pipelines (GitLab can keep the artifacts of the latest successful pipeline per branch).",
        "'Prevent outdated deployment jobs' refuses a rollback: GitLab will not rerun an older deploy job. Turn on 'Allow job retries for rollback deployments' in the project's CI/CD settings, or roll back by hand (see the runbook). The Hub stops with `ROLLBACK_REFUSED_BY_GITLAB` when this happens."
      ]
    },
    { type: 'h2', id: 'hub-promotions-script', text: 'Differences from promote-production.mjs' },
    {
      type: 'ul',
      items: [
        'No `--bootstrap` and no `--portal-only`: a promotion always takes every component of the environment.',
        'Verify always runs when a component has a check address (the script ran it only at ROUTE_PRIORITY 3 or higher).',
        'The release commit is looked up among the newest 100 commits of the source branch; an older one is refused with `NO_SOURCE_COMMIT`.',
        'Every merge goes through a temporary branch and a merge request, so it leaves a merge commit, and pipelines, merge method, approvals and protected-branch rights apply (see GitLab prerequisites).',
        'Order per component: each component is merged, then deployed, before the next one. If the API fails, the portal is never merged. (The script pushed both, then deployed.)',
        'The same version again: when the image for it changed or its pin is missing, the plan is refused with `PIN_CHANGED`; the Hub never rewrites the pin of the version that is running. A stopped promotion is finished instead.',
        'Like the script, a merge lands on whatever the target branch holds at that moment: the target head is not bound for merges. Only a frontend the target branch already holds has its head named in the plan and checked.',
        'Logs: the last step and the error stay on the run; the job log is kept for 24 hours.'
      ]
    },
    { type: 'h2', id: 'hub-promotions-settings', text: 'Settings' },
    {
      type: 'table',
      head: ['Setting', 'Meaning'],
      rows: [
        [
          '`HUB_IMAGE`',
          'The Docker Hub repository the Hub reads image digests from. Default `nodeworks/nivaro`.'
        ],
        [
          '`NODE_EXTRA_CA_CERTS`',
          'Path to a company certificate bundle. Set it on the Hub when GitLab sits behind a company certificate the Hub does not trust by default.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-promotions-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET /api/hub/environments/:envId/promotable`',
          'Versions that can be promoted here, and older ones that can be rolled back to (Hub deploys with every component recorded). `finish` names the version running here when its Hub promotion stopped between components; it is listed in `promote` too.'
        ],
        [
          '`POST /api/hub/environments/:envId/promote/plan`',
          'Body `{ version, kind }`, kind `promote` or `rollback`. Read-only: the plan with its steps, every blocker and its `plan_hash`. Answers during maintenance too.'
        ],
        [
          '`POST /api/hub/environments/:envId/promote`',
          'Body `{ version, kind, confirm, plan_hash }`; `confirm` is the environment key, `plan_hash` the one the plan route answered (400 `PLAN_HASH_REQUIRED` without it). Answers 202 with the run id, 409 with the blockers, or 409 `PLAN_CHANGED` with the new `plan` when the plan is no longer the one you saw (nothing starts).'
        ],
        [
          '`GET /api/hub/environments/:envId/deploys/hub`',
          "The Hub's own promotions here, newest first."
        ],
        [
          '`GET /api/hub/promotions/:id`',
          'One run with its plan and log. This read and the history read first mark a run whose server stopped as interrupted.'
        ],
        [
          '`POST /api/hub/promotions/:id/cancel`',
          'Cancel a running promotion at the next step boundary. A run whose server stopped is marked interrupted at once (`status: interrupted` in the answer).'
        ]
      ]
    },
    { type: 'h2', id: 'hub-promotions-cutover', text: 'Cutover runbook: EFP production' },
    {
      type: 'p',
      text: 'Do this once, in order, to hand production promotions from the release script on the laptop to the Hub.'
    },
    {
      type: 'ul',
      items: [
        '0. Set `NODE_EXTRA_CA_CERTS` on the Hub to the company certificate bundle (GitLab and the check addresses sit behind the company certificate), restart the Hub, then test each driver from its page. Check the GitLab prerequisites above on both repositories.',
        "1. Add components for EFP production: an API component on the deploy repository and a portal frontend component. Check their jobs: the deploy job names must match the ones the laptop script runs, and each check address must answer its version or commit. Add a portal frontend component to the staging environment too, whose check address answers the portal commit staging serves: production's plan reads the portal commit from it, and without it the plan is refused with `FRONTEND_UNKNOWN` (the Hub can only guess staging's address from production's when both are on the same host, which EFP's are not).",
        '2. Run a plan-only promote for the version staging runs (Promote, then read the plan, and do not confirm). Compare each step with the plan the laptop script prints: `node scripts/promote-production.mjs --version <version>` (without `--go` it only prints the plan and changes nothing). Check the same deploy commit, the same pin, the same portal commit and the same jobs. Stop and fix anything that differs.',
        '3. Switch `hub_managed` on for production.',
        '4. Set `production.enabled: false` in `release-chain.config.json`, so the laptop release chain stops promoting production.',
        '5. Make the first real promotion, and watch it from start to Succeeded: the merge, the pin, the deploy and both checks.',
        "6. If it goes wrong, roll back by hand: the laptop script cannot roll back (it refuses a version older than the one production runs). In the deploy repository, on the production branch, revert the pin commit (or edit the driver's pin file back to the previous version and its digest lines) and commit it. In GitLab, open the pipeline that commit started and run its deploy job (deploy_production), then watch it pass its canary and gates. (Rerunning the deploy job of the earlier production pipeline that deployed the previous version also works, as the Hub's own rollback does, unless 'Prevent outdated deployment jobs' refuses it.) For the portal, rerun the deploy job of its previous production pipeline in GitLab. The Hub offers Roll back only to versions it deployed itself, so Roll back in the Hub becomes available after the first successful Hub promotion. Whenever the Hub itself is unusable, set `production.enabled` back to true and promote forward with the laptop script."
      ]
    },
    {
      type: 'note',
      text: 'The laptop script stays as the fallback until two Hub promotions to production have succeeded. Do not delete it before then.'
    }
  ]
}

export const hubDockerDocs: DocSection = {
  id: 'hub-docker',
  label: 'Docker driver and Hub agent',
  content: [
    { type: 'h1', id: 'hub-docker', text: 'Docker driver and Hub agent' },
    {
      type: 'p',
      text: 'A Docker driver lets the Hub deploy a Nivaro app as a Docker swarm stack. The Hub never touches Docker itself. It calls the Hub agent, a small service that runs on a swarm manager and is the only Hub component that holds the Docker socket for writes. A stack component (kind `stack`) is placed on a Docker driver and promoted, rolled back, restarted and removed from the Apps hub like any other component.'
    },
    { type: 'h2', id: 'hub-docker-agent', text: 'What the agent does and never does' },
    {
      type: 'ul',
      items: [
        'It takes a stack spec the Hub validated and turns it into Docker Engine calls: secrets, volumes, services and labels. It lists, reads, restarts and removes only stacks it created itself (labelled `nivaro.hub.managed`), and every write re-reads the live labels first.',
        'It unpacks app extensions out of OCI images into a folder the app services mount read-only.',
        "Its web service claims the stack's hostnames with the label `nivaro.hub.hosts`, the same label the GitLab app template's stacks carry. A name one deploy path claims is refused on the other: the agent answers `HOSTNAME_TAKEN`, the template's deploy command refuses the host.",
        'It never runs a container for an app, execs into one or reads logs. Its only container is a short-lived one that is created but never started, used to read an extension out of an image. The Engine paths it may call are a fixed allow-list; anything else is refused inside the agent, before it reaches the socket.',
        'It never uses an image that is not in `HUB_AGENT_IMAGES` or is not pinned by digest, never binds a host path or device into an app service, and never touches a service, secret or volume it did not create.',
        'It never prints or stores a token, key or registry credential. A failed start prints only an error code, for example `TOKEN_MISSING`.',
        'The API process never holds a Docker socket. Docker writes go only through the agent.'
      ]
    },
    { type: 'h2', id: 'hub-docker-install', text: 'Installing the agent' },
    {
      type: 'p',
      text: 'The image is `nodeworks/nivaro-hub-agent`. Publishing the tag `@hub-agent-x.y.z` pushes `x.y.z`, and also `latest` only for a plain `x.y.z`; a prerelease such as `x.y.z-rc.1` never moves `latest`. Run it as a stack on a swarm manager using `deploy/hub-agent/stack.example.yml`.'
    },
    {
      type: 'ul',
      items: [
        '1. Create the secrets and the extensions folder (the top of `stack.example.yml` lists them).',
        '2. Edit `HUB_AGENT_IMAGES`, the edge settings and the host suffixes.',
        '3. Run `docker stack deploy -c stack.example.yml nivaro-hub-agent` on a manager.',
        '4. In the Hub, add a Docker driver with the agent address and the same token (below).'
      ]
    },
    {
      type: 'table',
      head: ['Variable', 'Default', 'Meaning'],
      rows: [
        [
          '`HUB_AGENT_TOKEN_FILE`',
          'required',
          'File with the bearer token: 32 or more characters, at least 8 different ones; generate one with `openssl rand -hex 32` (that floor lets a weak token through). `HUB_AGENT_HMAC_KEY_FILE` may hold a separate key for signed values (default: the token), made the same way.'
        ],
        [
          '`HUB_AGENT_LISTEN`',
          '`127.0.0.1:7480`',
          '`host:port` or `[ipv6]:port`. Without TLS the agent listens on loopback only; `HUB_AGENT_INSECURE_HTTP=1` allows another address on a private network.'
        ],
        [
          '`HUB_AGENT_TLS_CERT_FILE`, `HUB_AGENT_TLS_KEY_FILE`',
          'none',
          'Serve HTTPS. Both or neither. The Hub verifies the certificate, so use one its trust store accepts.'
        ],
        ['`HUB_AGENT_DOCKER_SOCKET`', '`/var/run/docker.sock`', 'The Engine socket path.'],
        [
          '`HUB_AGENT_IMAGES`',
          '`nodeworks/nivaro`',
          'Comma list of image repositories (no tag, no digest) a stack may name. The Nivaro image and every extension image share this one list.'
        ],
        [
          '`HUB_AGENT_EDGE`, `HUB_AGENT_EDGE_NETWORK`, `HUB_AGENT_TRAEFIK_VERSION`, `HUB_AGENT_ENTRYPOINTS`, `HUB_AGENT_CERT_RESOLVER`, `HUB_AGENT_HOST_SUFFIXES`',
          '`traefik`',
          'Edge `traefik` (needs the overlay network and the host suffixes, for example `.apps.example.com`; an app host must end in one; the agent sets exactly one network label to that network: `traefik.swarm.network` for Traefik v3, the default, or `traefik.docker.network` with `HUB_AGENT_TRAEFIK_VERSION=2`; Traefik v3 skips a service carrying both; the host pattern of a shared deployment and a separate `realtime` role need v3: on v2 the agent refuses the role (`ROLE_NEEDS_TRAEFIK_V3`) and the shared upgrade plan blocks the pattern) or `publish` (needs `HUB_AGENT_PUBLISH_PORTS`, a range inside 1024 to 65535).'
        ],
        [
          '`HUB_AGENT_REDIS_IMAGE`',
          'none',
          '`<repo>@sha256:<digest>` (a tag next to the digest, `redis:7.4-alpine@sha256:…`, is taken too: the digest pins it) to offer bundled Redis. Without it a stack that asks for bundled Redis is refused (`REDIS_NOT_CONFIGURED`).'
        ],
        [
          '`HUB_AGENT_VOLUME_DRIVER`, `HUB_AGENT_VOLUME_OPTS_FILE`',
          '`local`',
          'Driver and options for the uploads volumes (and Redis, unless set below), for example an NFS export. `o=bind` (also `rbind` and `remount`) and a `device` that is not an NFS export are refused at start. From agent 0.2.3 an NFS `device` is the export ROOT: each stack gets its own folder under it (see Files on an NFS export).'
        ],
        [
          '`HUB_AGENT_VOLUME_EXPORT_MOUNT`',
          'none',
          'Agent 0.2.3: where the agent itself mounts that same NFS export, so it can check and make each stack folder before a deploy. Only with an NFS `device` (`VOLUME_EXPORT_MOUNT_BAD` otherwise). Without it a stack on the export is refused (`EXPORT_MOUNT_MISSING`).'
        ],
        [
          '`HUB_AGENT_REDIS_PIN_LABEL`',
          'none',
          'Agent 0.2.3: `key=value` of a swarm node label. Bundled Redis then runs only on nodes carrying it, so its local volume is always there. Unset: any node, and Redis starts empty after it moves. Never the agent’s own node.'
        ],
        [
          '`HUB_AGENT_REDIS_VOLUME_DRIVER`, `HUB_AGENT_REDIS_VOLUME_OPTS_FILE`',
          'see text',
          'Agent 0.2.3: bundled Redis’s own volume. Default: the uploads driver and options, except `local` with none when those mount NFS. NFS options are refused (`REDIS_VOLUME_OPTS_BAD`): Redis never sits on NFS.'
        ],

        [
          '`HUB_AGENT_EXTENSIONS_ROOT`, `HUB_AGENT_EXTENSIONS_HOST_ROOT`, `HUB_AGENT_EXTENSIONS_SHARED`',
          'see README',
          'Where extensions are unpacked, the same folder as the host sees it, and whether it is shared storage every node mounts (`on` drops the pin to one node).'
        ],
        [
          '`HUB_AGENT_REGISTRY_AUTH_FILE`',
          'none',
          'A docker `config.json` with `auths`, for private registries. Credentials go only to the registry that matches the image being pulled.'
        ],
        [
          '`HUB_AGENT_ENV_PREFIXES`',
          'none',
          'Comma list of key prefixes a stack may set on top of the keys Nivaro reads (see Stack settings). Each is upper-case segments ending with `_`, for example `EFP_` or `EFP_OPS_`.'
        ],
        [
          '`HUB_AGENT_TRAEFIK_DYNAMIC_DIR`',
          'none',
          'Agent 0.2.5, traefik edge only: the folder (as the agent sees it) Traefik’s file provider watches (`providers.file.directory` with `watch: true`). A stack whose ACME certificate is bound to `EDGE_TLS_CERT` / `EDGE_TLS_KEY` gets its file `nvh-<stack>.yml` there (chain and key inline, mode 0600) and routers with `tls=true` and no resolver; a renewal rewrites the file and restarts nothing. Unset: such a stack is refused (`EDGE_TLS_NOT_CONFIGURED`). See Let’s Encrypt (ACME) → Serving it from Traefik.'
        ],
        [
          '`HUB_AGENT_CA_BUNDLE_FILE`',
          'none',
          'A PEM file of company CA certificates, for a Hub whose certificate an internal CA signs. Every app service (not the bundled Redis) gets it as the swarm secret `nvh_<stack>_ca-<sha12>` with `NODE_EXTRA_CA_CERTS` pointing at it, set by the agent; a stack still may not set `NODE_EXTRA_CA_CERTS` or any `*_FILE` key itself. At most 256 KB, at least one `CERTIFICATE` block and no private key, else the agent refuses to start (`CA_BUNDLE_BAD`). The bundle is part of the hash of each stack: re-apply the stacks after setting or changing it (Restart answers `SPEC_MISMATCH` until then). Health answers `ca_bundle: true`.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'The agent runs as root with `cap_drop: [ALL]` and a read-only root file system. Secret files it creates for an app are owned by uid and gid 1000 with mode 0400, because the Nivaro image steps down to uid 1000 before Node starts. `deploy/hub-agent/README.md` has the full variable list, token rotation, shared extension storage and registry auth.'
    },
    { type: 'h2', id: 'hub-docker-driver', text: 'The Docker driver' },
    {
      type: 'p',
      text: 'Apps → Drivers → Add driver → Docker (Hub administrators). The token is stored encrypted and shown as ••••••. Changing the agent address needs the token entered again: saving with the old token kept answers `SECRET_REQUIRED`.'
    },
    {
      type: 'table',
      head: ['Field', 'Meaning'],
      rows: [
        [
          'Agent URL',
          'The origin of the agent: https, no credentials, no path, query or fragment. Plain http only for a loopback, single-label or private address.'
        ],
        [
          'DNS mode',
          '`automatic`: a wildcard DNS name already points at the edge, so every stack name ends with the wildcard domain. `manual`: someone adds each name.'
        ],
        ['Wildcard domain', 'Automatic only, required there. A leading `*.` is dropped.'],
        [
          'Edge target',
          'Manual only, required there: the DNS name or address each new name must point at.'
        ],
        [
          'Edge scheme (`edge_scheme`)',
          'How people reach apps on this host: `https` or `http`. Automatic (empty) = https, plain http for `localhost` and `.test` names. Plain http is refused for any other wildcard domain.'
        ],
        [
          'Edge port (`edge_port`)',
          "The edge's public port when it is not the scheme's default, for example `3280` for a local Traefik on 3280. Empty = 443 / 80. A created app's address and sign-in redirect URI carry it (`https://myapp.apps.example.com:3280`)."
        ],
        ['Agent token', 'The bearer token from `HUB_AGENT_TOKEN_FILE`.']
      ]
    },
    {
      type: 'p',
      text: 'The driver form shows what the agent reports (`GET /api/hub/drivers/:id/agent`, administrators only): its version, edge mode, allowed images, host suffixes and publish ports. A bad driver config answers 400 `BAD_CONFIG`, an unknown driver 404 `NOT_FOUND`, and a driver that is not a Docker one 409 `NOT_DOCKER`.'
    },
    { type: 'h3', id: 'hub-docker-registries', text: 'Private registries' },
    {
      type: 'p',
      text: 'A Docker driver can run app images from private registries (Hub agent 0.2.8). On the driver form, Private registries → Add registry: the registry host, how the Hub signs in, and the repositories this driver may run. Then the stack panel’s Image (or Create app’s Image repository) names a repository on that list, such as `registry.example.com/group/app`; the next promotion reads the version’s digest from that registry and pins `registry.example.com/group/app@sha256:…`.'
    },
    {
      type: 'table',
      head: ['Sign-in', 'What the Hub keeps and does'],
      rows: [
        [
          'User name and token',
          'Any registry, a GitLab container registry too: a deploy token with `read_registry` (user `gitlab+deploy-token-…`). The token is stored sealed and never shown again.'
        ],
        [
          'Amazon ECR',
          'The Hub asks ECR for a 12-hour sign-in token with the AWS connection you pick (it needs `ecr:GetAuthorizationToken`) and keeps it sealed until an hour before it expires. Nothing long-lived goes to the machine. The host is `<account>.dkr.ecr.<region>.amazonaws.com`.'
        ],
        ['Public', 'No sign-in: the allow-list only.']
      ]
    },
    {
      type: 'ul',
      items: [
        'Each line of the list is a whole repository (`registry.example.com/group/app`) or everything under a path, ending in `/` (`registry.example.com/group/`). A Docker Hub entry is a whole repository such as `acme/app`; a Docker Hub path is never allowed.',
        'An image outside the list is refused before anything is sent: `IMAGE_NOT_IN_REGISTRY_LIST` in the plan and again before the deploy. The Hub image and images the agent’s own `HUB_AGENT_IMAGES` lists always pass.',
        'The credentials go to the agent only with the deploy, restart or scale that pulls (the `X-Hub-Pull-Auth` header), for the registries of that request’s images. The agent uses them for that request and never writes them down; swarm keeps them with the service in its encrypted store so it can pull again.',
        'On an AWS location the Hub also tells the machine the list (the agent’s own list there names only the Hub image); a hand-run agent must list the repositories in its `HUB_AGENT_IMAGES` itself (`IMAGE_NOT_ALLOWED` otherwise).',
        'Check signs in to the registry now and shows the result. A registry on a private address needs `SSRF_ALLOW_HOSTS` on the Hub. The Hub sends its token only to the registry’s own host (and the fixed sign-in hosts of Docker Hub and GitLab, `registry.<host>` → `<host>`): a sign-in address anywhere else is refused.',
        'Signing in and the location list need Hub agent 0.2.8 on the driver; an older agent is refused in the plan with `AGENT_TOO_OLD` (update the agent) rather than failing at the pull.',
        'Shared deployments and moves keep the Hub image for now.'
      ]
    },
    { type: 'h2', id: 'hub-docker-dns', text: 'DNS modes and waiting for a name' },
    {
      type: 'ul',
      items: [
        'Automatic: every hostname of the stack must end with the wildcard domain (`HOSTNAME_NOT_UNDER_WILDCARD`), so no one has to do anything.',
        'Manual: the stack panel shows Names to request, one DNS name pointing at the edge target and one TLS certificate per hostname. Check name asks again at once (owners while the environment waits, administrators any time; at most one check per environment every 10 seconds, otherwise 429 `TOO_SOON`; a non-waiting environment answers 409 `NOT_WAITING_FOR_NAME` to owners).',
        'A name that has never resolved does not fail the deploy. The stack runs, the deploy ends with a warning, and the environment shows `waiting_for_name` until the name serves; then it becomes active.',
        'A live environment that goes dark is different. If the environment served its name before this deploy and the name no longer answers, the deploy fails with `VERIFY_FAILED`. A live name that answers wrong once, a 502 while the edge refreshes for instance, is verified like any other.'
      ]
    },
    { type: 'h2', id: 'hub-docker-settings', text: 'Stack settings' },
    {
      type: 'p',
      text: 'Each Docker environment has stack settings (administrators only): size, Redis mode, publish port, plain settings and secrets. Settings become environment variables of the app; secrets are stored encrypted and arrive as files at `/run/secrets/<KEY>`. Reads show every secret as ••••••; sending the mask back keeps it, and an empty value clears it.'
    },
    {
      type: 'table',
      head: ['Size', 'What runs'],
      rows: [
        ['`small`', 'One process with every role: 1 replica, 2 CPUs, 3072 MB.'],
        [
          '`medium`',
          '`web` 2 replicas (2 CPUs, 3072 MB) and `worker` 1 replica (2 CPUs, 4096 MB).'
        ],
        [
          '`large`',
          '`web` 3 replicas with sockets off (2 CPUs, 3072 MB), `worker` 1 (2 CPUs, 4096 MB), `realtime` 2 (1 CPU, 1024 MB), `importer` 1 (2 CPUs, 4096 MB) and, from Nivaro 0.3.184 with Hub agent 0.2.2 or later, `exporter` 1 (2 CPUs, 4096 MB), which runs background exports; while it is down the importer, then the worker, run them. With an older agent (or one whose version is unknown) the stack has no exporter and the importer runs exports; nothing fails.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'At size large web serves no sockets, so the agent routes every realtime path to the `realtime` role: `/socket.io/`, `/api/graphql-ws`, `/api/graphql/stream`, `/api/events/stream` and `/api/events/views/<id>/stream`, the same paths as `deploy/realtime`. That rule uses `PathRegexp`, so a large stack behind the traefik edge needs Traefik v3.'
    },
    {
      type: 'p',
      text: "Templates apply from Nivaro 0.3.0 and are the full image only; an older version has no template (`TEMPLATE_NONE`). SQLite can only run at size small (`SQLITE_ONE_PROCESS`). The Hub adds `PUBLIC_URL`, `ADMIN_URL`, `NIVARO_ENVIRONMENT`, `NODE_ENV`, `MIGRATION_SAFE_MODE`, `TRUST_PROXY` (default `1`) and `HUB_URL` itself (its one public address: its own `HUB_URL` when that passes the HUB_URL rule, else its `PUBLIC_URL` origin — the address created apps are told and its sign-in tokens are issued from), and the environment hub token as the secret `HUB_TOKEN`; a setting or secret of the same name is refused (`RESERVED_SETTING`, or `ENV_SECRET_CLASH` when a secret collides with a value the Hub sets). `HUB_SHARED_DEPLOYMENT` and `HUB_DEPLOYMENT_TOKEN` decide a deployment's mode and identity and belong to the Hub: refused as a setting and as a secret (`RESERVED_SETTING`; the agent answers `ENV_FORBIDDEN`). `HUB_CLIENT_SECRET` (Hub sign-in) may only be a secret (`SECRET_IN_SETTINGS` as a plain setting); `HUB_TOKEN` only ever comes from the Hub. An agent operator prefix that covers one of these keys (`HUB_`) is refused at start."
    },
    {
      type: 'h3',
      id: 'hub-docker-generated',
      text: 'Generated secrets'
    },
    {
      type: 'p',
      text: '`SESSION_SECRET` and `ENCRYPTION_KEY` are generated on the first save, and so is the environment hub token when it has none. A save never regenerates one that exists. Neither key can be cleared (`SECRET_REQUIRED`), and replacing one needs `rotate: ["<KEY>"]` in the body. Rotating `ENCRYPTION_KEY` makes data encrypted with the old key unreadable.'
    },
    { type: 'h3', id: 'hub-docker-allow', text: 'Which keys a stack may set' },
    {
      type: 'p',
      text: 'Settings and secrets are an allow-list. A stack may set only the config keys Nivaro itself reads, plus keys under the prefixes the operator lists in `HUB_AGENT_ENV_PREFIXES` on the agent. Anything else is refused: the Hub when the settings are saved (400 `SETTING_INVALID`), the agent when a spec is applied (`SPEC_INVALID` with `ENV_NOT_ALLOWED` on the field). A refusal names the key and the field, never the value, and the editor marks that row.'
    },
    {
      type: 'ul',
      items: [
        'A prefix may have several segments (`EFP_OPS_`). It must be upper-case segments ending with `_`; otherwise the agent refuses to start (`ENV_PREFIXES_BAD`).',
        'A prefix that overlaps a refused key is refused (`ENV_PREFIX_DENIED` at agent start, ignored by the Hub). Never choose a prefix that loader or toolkit variables share, such as `GIO_`, `GTK_`, `GST_`, `QT_`, `MESA_` or `LD_`: those make the app, or programs it runs like Chromium and ffmpeg, load code from a path.',
        'Loader and program keys are never allowed: `PATH`, `LD_*`, `NODE_*` (except `NODE_ENV`) and the library loader paths.',
        'Every `<KEY>_FILE` key is refused. A secret arrives as `/run/secrets/<KEY>` instead.',
        '`SAMBA_USER`, `SAMBA_PASS` and `SAMBA_WORKGROUP` must be one line.',
        'The Hub reads the prefixes from the agent (`GET /v1/health`, `env_prefixes`). When it cannot reach the agent, or the agent is too old to report them, no prefix counts and the refusal says so. To let an extension read its own settings, add its prefix and restart the agent.',
        'The list of known keys is generated from the API sources. When the API gains an environment read, regenerate it with `node --import tsx ../scripts/hub-known-env.mts` from `api/`; a guard test fails until you do.'
      ]
    },
    {
      type: 'p',
      text: 'Other settings refusals: `BAD_KEY` (a name that is not A to Z, 0 to 9 and `_`, up to 64, or a `rotate` list naming something else), `BAD_VALUE` (not text, over 4 KB for a setting or 64 KB for a secret, the mask sent as a value, a weak `SESSION_SECRET` or an `ENCRYPTION_KEY` that is not 64 hex characters), `SECRET_IN_SETTINGS` (a key that looks like a credential, or `REDIS_URL` with a user name or password: store it as a secret), `SETTING_INVALID` (a multi-line value where one line is needed), `BAD_SIZE`, `BAD_REDIS`, `BAD_PUBLISH_PORT`, `BAD_DB_CLIENT` (use `mssql`, `pg`, `mysql2`, `mariadb` or `sqlite`) and `BAD_EXTENSION_PIN`.'
    },
    {
      type: 'p',
      text: 'A deploy also needs `DB_CLIENT` set, plus `DB_DATABASE` for SQLite, or `DB_HOST`, `DB_DATABASE`, `DB_USER` and the secret `DB_PASSWORD` for a database server, and the secret `REDIS_URL` when Redis is external. Anything missing blocks the plan as `STACK_SETTINGS_MISSING`. An environment with a database on the Databases tab (Hub databases) needs none of the `DB_*` settings: the stack gets that database as `DB_CLIENT` and the secret `DB_URL`, opened only by the deploy run, and the `DB_*` settings are not used. The plan names a database that is not ready yet; the run stops with `DATABASE_<code>` when it cannot open it.'
    },
    { type: 'h3', id: 'hub-docker-files', text: 'Files on an NFS export' },
    {
      type: 'p',
      text: 'With agent 0.2.3 and an NFS `device` in `HUB_AGENT_VOLUME_OPTS_FILE`, that device is the export root and every stack keeps its uploads in its own folder under it, `<export>/<stack>/uploads`. Two Hub stacks never share a folder (`UPLOADS_FOLDER_TAKEN`; one export per agent). Before the deploy the agent checks the folder through its own mount of the export (`HUB_AGENT_VOLUME_EXPORT_MOUNT`; the plan stops with `EXPORT_MOUNT_MISSING` without it). It creates `<stack>` (0755, claimed with a marker naming its swarm) and `<stack>/uploads`, and hands only a `<stack>/uploads` it just created to uid 1000; when it cannot (root squash, no `CHOWN` capability) the deploy stops with `UPLOADS_FOLDER_NOT_WRITABLE` and you create the folder on the file server, owned by 1000:1000. An existing `<stack>` it did not make is never used (`UPLOADS_FOLDER_NOT_OURS`): adopt it if you mean it. It never follows a link there (`UPLOADS_FOLDER_LINK`), and every folder above the uploads folder must not be writable by its group or by everyone (`UPLOADS_FOLDER_PARENT_WRITABLE`). These checks hold when the stack is applied: Docker resolves the folder again whenever a task starts, so keep the export root writable by the file server administrators only. Bundled Redis stays on a local volume, pinned only to nodes carrying `HUB_AGENT_REDIS_PIN_LABEL` when that is set. The agent check shows the uploads mode and Redis placement, and the more-than-one-node warning does not show on an NFS export.'
    },
    {
      type: 'table',
      head: ['Stack setting', 'What it does'],
      rows: [
        [
          'Uploads folder (`uploads_folder`)',
          'An existing folder under the agent’s NFS export (relative, for example `efp`; 1–8 parts of letters, digits, `.`, `_` and `-`, no `..`) used as it is instead of `<stack>/uploads`. The agent never creates, chowns, changes or deletes it; it must exist and uid 1000 must be able to write it (`UPLOADS_FOLDER_MISSING`, `UPLOADS_FOLDER_NOT_WRITABLE`). Needs an agent with an NFS export (`UPLOADS_FOLDER_NEEDS_NFS`).'
        ],
        [
          'Files sub-folder (`files_subfolder`)',
          'Where the files sit inside the uploads volume: `STORAGE_LOCAL_ROOT` becomes `/app/uploads/<files_subfolder>` (for example `directus-uploads`). Any volume. An adopted folder must already hold it; in the stack’s own folder the app creates it.'
        ],
        [
          'Run as (`run_as`)',
          '`image` (default): the image starts as root and steps down to uid 1000. `app`: every app service runs as uid 1000 from the start. Use `app` on an export with root squash, where root in the container can do nothing on the files and a root-owned file at the top of the folder would otherwise keep the server root.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'All three need Hub agent 0.2.3 or later: with an older agent (or one whose version is unknown) the plan stops with `AGENT_TOO_OLD`. They are part of the stack’s spec, so changing one shows the stack as changed until it is applied. Unset, the stack’s spec is exactly what it was. Refusals when saving: `BAD_UPLOADS_FOLDER`, `BAD_FILES_SUBFOLDER`, `BAD_RUN_AS`. Removing a stack with its volumes deletes its Redis volume only: volumes on the NFS export are kept and their files stay on the file server; moves, their rollbacks and Finish and stop the old home keep volumes anyway. A stack an older agent deployed still mounts the export root, where its files are: its next apply is refused (`UPLOADS_LAYOUT_CHANGED`) until you move its files into a folder and set that folder as its uploads folder.'
    },
    {
      type: 'note',
      text: 'An app whose files already sit on the file server: EFP production mounts the NFS export itself at `/app/uploads` and reads files from `directus-uploads/` (owned by uid 1000). The export root cannot be adopted, so give the agent that export and set the stack’s uploads folder `directus-uploads`, no files sub-folder, and run as `app`. First check by hand that the file server lets a client mount a folder below the export (the agent README has the probe), and that the export root is not group- or other-writable.'
    },
    { type: 'h2', id: 'hub-docker-extensions', text: 'Extensions as images' },
    {
      type: 'p',
      text: 'An extension is an OCI image whose compiled extension is in `/extension`. Pin each one by id to `<repo>@sha256:<digest>` in the stack settings (at most 20, ids of lower-case letters, digits and dashes). Extension images share `HUB_AGENT_IMAGES` with the Nivaro image.'
    },
    {
      type: 'ul',
      items: [
        'The agent pulls the image by digest, creates (never starts) a container, reads only `/extension` through the archive endpoint and unpacks it into `<extensions root>/<stack>/<id>@<digest12>`. It refuses links, devices, absolute paths, `..`, anything outside `extension/`, more than 200 MB or too many entries. The services mount the folder read-only at `/app/api/extensions/<id>`.',
        'By default an app that uses extensions is pinned to the node that holds the folder. With shared storage (`HUB_AGENT_EXTENSIONS_SHARED=on`) the pin is dropped.',
        'A promotion installs the pins the environment holds (or, for a promote, the previous environment holds); a rollback reinstalls the pins its target deploy recorded. A missing pin blocks the plan as `EXTENSION_UNPINNED`.',
        'An image that holds no usable `/extension` folder is refused as `EXTENSION_INVALID`; one that cannot be pulled as `IMAGE_PULL_FAILED`.'
      ]
    },
    { type: 'h2', id: 'hub-docker-deploy', text: 'Deploy, verify and rollback' },
    {
      type: 'p',
      text: 'A promotion with a stack component is planned and run like any other (see Hub promotions), with a stack step in place of a merge, pin and job.'
    },
    {
      type: 'ul',
      items: [
        'Plan: the Hub asks the agent what it allows and what runs under the stack name now, reads the settings and renders the spec. Every blocker is listed at once.',
        'Run, start: everything is read again, and the agent limits are checked against the agent as it answers now. A change since the plan is refused before anything is sent.',
        'Apply: the agent creates or updates the stack. From the moment the apply is sent the step waits for swarm and cannot be cancelled.',
        'Converge: the Hub polls the stack every 10 seconds, for at most 30 minutes. Three polls in a row with no answer from the agent end the step with `AGENT_UNREACHABLE`; the update may still finish.',
        'Pins: once the stack converged, the Hub records the version and the extension pins on the environment, and what the stack runs on the deploy row (spec hash, image and extension pins), which a restart and a rollback read.',
        'Verify: `/api/version` of the environment must answer the wanted version twice in a row (up to 40 reads, 15 seconds apart), then the app preflight must not fail.',
        'Rollback redeploys the build the Hub recorded for that version here: the image digest the stack ran and the extension pins it installed. The registry is not read again, so a re-pushed tag, an unreachable registry or a changed `HUB_IMAGE` changes nothing; a recorded deploy without its image is refused as `ROLLBACK_NOT_RECORDED`. Swarm itself rolling a failed update back is reported as a failure (`SWARM_ROLLED_BACK`); the panel then offers Roll back, which works even though swarm already runs the older spec.',
        'Restart redeploys the same spec the stack runs (never one rebuilt from an inspect). It is refused when the Hub cannot tell which spec that is, and the panel offers it only while the agent reports the stack.',
        'Apply now: saved settings, secrets, size and extension pins reach a running stack only on its next deploy. Apply now (stack panel, owners and admins, typed environment key) deploys them now: the version the stack runs, with the image its newest recorded deploy converged to (also when that deploy then failed verify or preflight; refused with `STACK_STATE_UNKNOWN` when that deploy ran another version) and the saved settings and pins, run and checked like a promotion and listed in the promotion history as Apply settings. The confirm box names the saved size and the extension pins that change. A restart answers `SPEC_MISMATCH` and a promote of the running version `ALREADY_RUNS` while the saved settings differ from what runs; both point to Apply now.',
        'No orphaned stacks: while a stack runs for an environment (the Hub recorded it converged and it was not removed since, or a deploy of it is recorded and the agent reports it — an agent that cannot answer counts as running), the edits that would lose it are refused with 409 `STACK_RUNNING` and the `field`: the app key, the environment key, moving the environment to another placement, the placement’s stack name or driver, and `version_pin` (the Hub owns it while the stack runs). Remove the stack first. Deleting the environment is refused with `STACK_STILL_RUNNING` even when the stack’s labels no longer match, as long as the Hub’s record names it.'
      ]
    },
    {
      type: 'p',
      text: 'When the Hub restarts or loses a run while a docker step ran, healing never stops, deletes or re-applies anything on the Docker host. It only reads the stack from the agent, so the interrupted deploy row can say where swarm stands; the next plan reads the live stack anyway. While the agent is down, that read can add up to 10 seconds to a plan read.'
    },
    { type: 'h2', id: 'hub-docker-blockers', text: 'Why a stack promotion cannot start' },
    {
      type: 'p',
      text: 'These blockers come on top of the ones listed under Hub promotions. The plan shows all of them; fix them and plan again.'
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`KIND_DRIVER_MISMATCH`',
          'A stack component is on a GitLab driver, or an API or frontend component is on a Docker one.'
        ],
        ['`NO_STACK_NAME`', 'The placement names no swarm stack. Set its stack name.'],
        ['`AGENT_UNREACHABLE`', 'The Hub agent does not answer, or was not asked.'],
        [
          '`AGENT_REFUSED`',
          'The agent refused the Hub: check the token saved in the driver. Also shown when it answered with a redirect.'
        ],
        [
          '`AGENT_INCOMPATIBLE`',
          'The agent speaks another agent API than this Hub. Upgrade the agent or the Hub.'
        ],
        [
          '`IMAGE_NOT_ALLOWED`',
          'The agent does not allow the Nivaro image: add its repository to `HUB_AGENT_IMAGES`.'
        ],
        [
          '`EXTENSION_NOT_ALLOWED`',
          'The agent does not allow the image of an extension: add it to `HUB_AGENT_IMAGES`.'
        ],
        [
          '`EXTENSION_UNPINNED`',
          'An extension has no pin to install (for a promote, none on the previous environment; for a rollback, none recorded for that deploy), or the pins cannot be read.'
        ],
        [
          '`STACK_SETTINGS_MISSING`',
          'The environment has no stack settings yet, or lacks a required one (database keys, an external `REDIS_URL`).'
        ],
        [
          '`STACK_SETTINGS_INVALID`',
          'The settings cannot be rendered into a valid spec: a hostname the agent cannot route, too many hostnames (more than 10), no `publish_port` on the publish edge, or a secret that clashes with an env value.'
        ],
        [
          '`HOSTNAME_NOT_ALLOWED`',
          'A name is not a usable DNS name, is outside the wildcard domain (automatic DNS) or the agent host suffixes (Traefik), or there are too many names.'
        ],
        [
          '`HOSTNAME_TAKEN`',
          'Another Hub environment, or another stack on the swarm, already routes the name.'
        ],
        [
          '`PUBLISH_PORT_NOT_ALLOWED`',
          'The publish port is missing or outside `HUB_AGENT_PUBLISH_PORTS`.'
        ],
        [
          '`TEMPLATE_NONE`',
          'No stack template for this Nivaro version: Docker stacks need 0.3.0 or later.'
        ],
        [
          '`STACK_NOT_HUB`',
          'The swarm already runs a stack with this name that the Hub did not create, or one that belongs to another Hub app or environment. The agent never changes it.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-docker-run', text: 'Why a deploy step fails' },
    {
      type: 'p',
      text: 'The run step refuses before it sends anything, or ends the step, with one of these. The deploy row shows the code and the sentence.'
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`PLAN_STACK_INVALID`',
          'The plan does not name a usable stack, image or extension set. Plan again.'
        ],
        [
          '`STACK_CHANGED`',
          'The placement no longer deploys this stack name through this driver. Plan again.'
        ],
        [
          '`AGENT_CHANGED`',
          'The driver now points at another agent than the plan saw. Plan again.'
        ],
        [
          '`NO_DRIVER`, `NOT_FOUND`',
          'The driver, environment or app no longer exists, or the driver has no usable agent address.'
        ],
        [
          '`IMAGE_NOT_ALLOWED`, `EXTENSION_NOT_ALLOWED`, `HOSTNAME_NOT_ALLOWED`, `HOSTNAME_TAKEN`, `PUBLISH_PORT_NOT_ALLOWED`',
          'The agent limits no longer allow the stack, as the agent answers now. The text names each reason.'
        ],
        ['`STACK_SETTINGS_MISSING`', 'A required setting disappeared since the plan.'],
        [
          '`NO_HUB_TOKEN`',
          'The environment has no hub token. Save its stack settings once to make one.'
        ],
        ['`AGENT_INCOMPATIBLE`', 'The agent answered the apply without a spec hash.'],
        [
          '`AGENT_UNREACHABLE`',
          'The agent stopped answering during the update (3 misses in a row).'
        ],
        [
          '`SWARM_ROLLED_BACK`',
          'Swarm rolled the stack back to its previous spec: the new tasks did not become healthy.'
        ],
        [
          '`SWARM_UPDATE_PAUSED`',
          'Swarm paused the update because a new task failed. Roll back, or fix it and deploy again.'
        ],
        ['`STACK_DEPLOY_TIMEOUT`', 'The stack did not converge within 30 minutes.'],
        [
          '`PIN_NOT_RECORDED`',
          'The stack converged on the version, but the Hub could not record the version and extension pins.'
        ],
        [
          '`VERIFY_FAILED`',
          'The environment never answered the wanted version twice, or a name that served before this deploy has not answered since.'
        ],
        [
          '`PREFLIGHT_FAILED`',
          'The version is right, but the app preflight fails. The failing checks are named.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Agent refusals passed through as they are: `HOSTNAME_TAKEN` (another stack routes the name), `SPEC_INVALID` (with the refused fields, each as `field (code)`: `UNKNOWN_FIELD`, `REQUIRED`, `BAD_KEY`, `IMAGE_NOT_ALLOWED`, `IMAGE_NOT_PINNED`, `ENV_FORBIDDEN`, `ENV_NOT_ALLOWED`, `ROLE_BAD`, `REPLICAS_BAD`, `LIMIT_BAD`, `HOSTNAME_NOT_ALLOWED`, `TOO_MANY`, `TOO_LONG`, `PORT_NOT_ALLOWED`, `REDIS_NOT_CONFIGURED`, `EXTENSION_ID_BAD`, `SETTING_INVALID`, `SHARED_KEY_MISMATCH` (a shared stack names another key than its owner), `ROLE_NOT_SHARED` (a shared stack has no realtime role, and a split needs a web and a worker)), `SPEC_MISMATCH` (a restart: the stack does not run the spec sent), `STACK_NAME_INVALID`, `STACK_NOT_FOUND`, `STACK_NOT_HUB`, `STACK_OWNER_MISMATCH`, `EXPECT_INVALID`, `ENGINE_FORBIDDEN` (the agent guard refused an Engine call it built, so nothing reached Docker), `ENGINE_ERROR` (Docker refused a call), `REDIS_NOT_CONFIGURED`, `EXTENSION_INVALID` and `IMAGE_PULL_FAILED`. The Hub turns each into one plain sentence and never shows the agent body text.'
    },
    {
      type: 'warn',
      text: 'A swarm of more than one node and the default `local` volume driver: `local` volumes are per node, so each node a web, worker or importer task lands on keeps its own uploads, and a Redis task that moves to another node starts empty. Remove stack with its volumes deletes only the agent node’s copies. Pin the stack to one node (a placement constraint on the swarm) or put the uploads on an NFS export (agent 0.2.3, Files on an NFS export: one folder per stack, Redis kept local on the agent’s node). The agent check shows the node count, the volume driver and whether uploads sit on an NFS export, and the stack panel warns when the swarm has more than one node and the volumes are local and not on an NFS export.'
    },
    {
      type: 'note',
      text: 'Images published before the hub link (Nivaro 0.3.208 and older) do not answer the Hub’s status read, so the Hub cannot tell which version such a stack runs: the panel shows no Roll back button, and Promote may also list versions older than the one running. Roll back still works when asked for directly. A stack shows the full Hub controls once it runs a release with the hub link.'
    },
    {
      type: 'p',
      text: 'Manual DNS: the stack panel lists the DNS names and TLS certificates to ask for. An address that is an IP (for example `http://127.0.0.1:18081` on a publish edge) needs neither, and the panel says so. After a run the Hub was stopped during, the panel shows the stack converged once every service runs all its replicas with no update in progress, even though the Hub did not record that spec.'
    },
    { type: 'h2', id: 'hub-docker-remove', text: 'Removing a stack and its volumes' },
    {
      type: 'ul',
      items: [
        'Administrators only. The body is `{ confirm: "<stack name>" }`; the Hub refuses with 400 `CONFIRM_REQUIRED` otherwise.',
        'Remove checks stack ownership first. The agent reads the labels, and a stack that names another app or environment is never removed (409 `STACK_OWNER_MISMATCH`).',
        'Removing the services is not always the end. When the agent finds no service left (status 404), remove still goes to the agent, which clears the leftovers it owns: secrets, the network, volumes and the extensions folder.',
        'Volumes stay unless asked for. `remove_volumes: true` also needs `confirm_volumes: "delete <stack name> data"` (400 `CONFIRM_REQUIRED`): both confirms, because the uploads and Redis data go. With uploads on an NFS export (agent 0.2.3) only the Redis data goes: the agent keeps every volume on the export and the files stay on the file server; the panel says so.',
        'A remove with nothing to remove answers `{ removed: false, already_absent: true }`. After a remove the environment is `suspended` and the removal is logged.',
        'It runs under the environment promotion lock, so no promotion starts during it; a running promotion answers 409 `PROMOTION_RUNNING`.',
        'An environment cannot be deleted while its stack exists (409 `STACK_STILL_RUNNING`), or while leftovers remain on the swarm (409 `STACK_LEFTOVERS`: volumes, secrets or the network). Remove the stack first. When the agent cannot say, deleting is refused with `AGENT_UNREACHABLE`; a stack the Hub did not create, or one that belongs to another environment, never blocks the delete.'
      ]
    },
    { type: 'h2', id: 'hub-docker-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Who', 'Purpose'],
      rows: [
        [
          '`GET /api/hub/drivers/:id/agent`',
          'Admin',
          'What the agent reports: version, edge, images, suffixes, ports, prefixes.'
        ],
        [
          '`GET /api/hub/environments/:envId/stack`',
          'Owner, admin',
          'The stack name, DNS mode, names to request (manual) and the stack status: Converged, Updating, Rolled back, Paused or Degraded. `agent` says `ok`, `NO_STACK_NAME`, `STACK_OWNER_MISMATCH` or an agent code.'
        ],
        [
          '`GET`, `PUT /api/hub/environments/:envId/stack/settings`',
          'Admin; GET also owner on non-production',
          'Read and save the stack settings (owners read them, secrets masked). A refusal answers 400 with `code` and, for a setting, `field`.'
        ],
        [
          '`PUT /api/hub/environments/:envId/stack/image`',
          'Admin',
          '`{image_repository}`: a private repository on the driver’s list (409 `IMAGE_NOT_IN_REGISTRY_LIST`), or null for the Hub image. Nothing deploys.'
        ],
        [
          '`GET`, `POST /api/hub/drivers/:id/registries`; `PATCH`, `DELETE …/:rid`; `POST …/:rid/check`',
          'Admin',
          'The driver’s private registries (the token is write-only: `secret_set`), and a sign-in check. A change is sent at once to an AWS location’s agent (`agent_synced`).'
        ],
        [
          '`POST /api/hub/environments/:envId/stack/restart`',
          'Owner (non-production), admin',
          'Body `{ confirm }`, the environment key. 202 with the services; 400 `CONFIRM_REQUIRED`, 409 `NO_STACK_NAME`, `NOT_DEPLOYED`, `STACK_STATE_UNKNOWN`, `PROMOTION_RUNNING`.'
        ],
        [
          '`POST /api/hub/environments/:envId/stack/apply`',
          'Owner (non-production), admin',
          'Apply now. Body `{ confirm }`, the environment key. 202 `{ deploy_id, job_run_id }`: a deploy run of the running version with the recorded image and the saved settings and pins. 400 `CONFIRM_REQUIRED`, 409 `NOT_DEPLOYED`, `PROMOTION_RUNNING` or any stack plan blocker (with `blockers`).'
        ],
        [
          '`POST /api/hub/environments/:envId/stack/remove`',
          'Admin',
          'Remove the stack, and with the two confirms its volumes.'
        ],
        [
          '`POST /api/hub/environments/:envId/stack/check-name`',
          'Owner (while waiting), admin',
          'Check now whether the name serves. Answers `{ state, status }`.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Common answers: 403 `ADMIN_ONLY`, 404 `NOT_FOUND`, 409 `NOT_DOCKER` (the environment is not deployed through a Docker driver). The agent not answering is 502, a refusal by the agent 409.'
    }
  ]
}

export const hubSigninDocs: DocSection = {
  id: 'hub-signin',
  label: 'Sign-in via the Hub',
  content: [
    { type: 'h1', id: 'hub-signin', text: 'Sign-in via the Hub' },
    {
      type: 'p',
      text: 'The Hub is an OpenID Connect provider for the apps it manages. An app set to sign in through the Hub sends people to the Hub, the Hub sends them to Microsoft Entra once, and every other app they open that day signs them in without another Microsoft round trip. Each app still has its own users, roles and session: the Hub only proves who the person is. If the Hub is down, misconfigured or refuses, the app falls back to its own direct Microsoft sign-in.'
    },
    {
      type: 'note',
      text: "Sign-in through the Hub is off for every app until you turn it on, app by app. In Nivaro Cloud none of this exists: every app signs in directly as before. On a Hub shared deployment (from 0.3.215) each app signs in through the Hub with its own client, which the Hub hands it in the tenant list (see On a shared deployment below); the deployment's own `HUB_URL` never turns it on by itself."
    },
    { type: 'h2', id: 'hub-signin-modes', text: 'Modes' },
    {
      type: 'table',
      head: ['Mode', 'What happens'],
      rows: [
        [
          'Direct (default)',
          'The app signs people in with its own Microsoft configuration, exactly as before. The Hub still records sign-ins the app reports for the switcher (when the app has `HUB_URL` and `HUB_TOKEN`).'
        ],
        [
          'Hub',
          "The app sends people to the Hub. This needs the app set to Hub on the Hub's Sign-in tab, an active client for that environment, an environment that is not archived or suspended, all five environment lines on the app, and a Hub that answers. Miss any of them and the app signs in directly, with no error."
        ]
      ]
    },
    { type: 'h2', id: 'hub-signin-flow', text: 'How a sign-in works' },
    {
      type: 'ul',
      items: [
        '1. The person opens the app and chooses Continue with Microsoft. The app checks that the Hub answers (a 1.5 second probe, remembered 15 seconds when up and 30 seconds when down) and redirects to `<Hub>/api/hub/oidc/authorize` with PKCE (S256), `state` and `nonce`.',
        "2. The Hub reads its own browser session only. With none, it sends the person through its normal Microsoft sign-in and back. With one, it issues a single-use code that lasts 60 seconds and is bound to the app's client, redirect address, PKCE challenge and nonce.",
        '3. The app exchanges the code at the Hub token endpoint with its client secret. The Hub answers an ES256 ID token that lives 5 minutes.',
        "4. The ID token carries the person's own Microsoft ID token as evidence (`idp_id_token`). The app checks the Hub token (Hub keys, exact issuer, audience, nonce) and then checks the evidence against the app's own Microsoft configuration: its keys, its exact tenant issuer, audience `HUB_IDP_AUDIENCE`, not expired, and the same object id and tenant as the Hub token. Name, email and groups come from the evidence only. A Hub signing key alone signs nobody in.",
        '5. The app links the account (see Linking), then runs every check it runs for a direct sign-in: suspended accounts, a role that may not sign in, two-factor codes.'
      ]
    },
    {
      type: 'p',
      text: "The Hub never sends roles. Roles stay inside each app. Group names reach the app only inside the Microsoft evidence, so the Hub's Microsoft app registration must emit the groups claim wherever the app maps groups to roles. A Hub account that is still waiting for access (First Access, Needs Authorization) is refused for apps: it can use the Hub's request-access screen only."
    },
    {
      type: 'p',
      text: 'The evidence has to have at least 2 minutes of life left when the Hub hands it on. An older Hub session sends the person through Microsoft again (usually silent) first. If Microsoft issues tokens that live under 2 minutes, or a Hub session that signed in within the last minute has no usable Microsoft evidence at all (for example a primary sign-in that is not Microsoft, or a token without object id and tenant id), the Hub answers the app `temporarily_unavailable` instead of sending the person through sign-in again: the app signs that person in directly once, and there is no redirect loop.'
    },
    { type: 'h2', id: 'hub-signin-setup', text: 'Setting it up' },
    {
      type: 'p',
      text: "On the Hub, open Apps, then Sign-in (a Hub administrator, or the owner of the app). The page shows the Hub's issuer address and the value to use as `HUB_IDP_AUDIENCE`. For each app:"
    },
    {
      type: 'ul',
      items: [
        '1. Create a client for each environment that should sign in through the Hub. The client id (`hubc_…`) and the secret (`hubs_…`) are shown once; the secret is never readable again, only rotated. The redirect addresses are worked out from the environment address and hostnames (`<origin>/api/auth/callback` and `<origin>/login`), so an owner can never point codes somewhere else.',
        '2. Put the environment lines (below) on that app and restart it.',
        '3. Set the app to Hub. Until the app answers the Hub probe and the lines are complete, it keeps signing in directly.',
        "4. Rotating a secret takes effect at once: the app's probe fails client authentication until its `HUB_CLIENT_SECRET` is updated, and people sign in directly meanwhile. A client can be turned off without deleting it.",
        '5. Deleting an environment (Apps) deletes its client, with the sealed secret, and its app-switcher rows in the same step.'
      ]
    },
    {
      type: 'p',
      text: 'The Hub itself needs `ENCRYPTION_KEY` (client secrets and signing keys are sealed with it) and a tenant-specific `OIDC_ISSUER` for its own Microsoft sign-in. Without a tenant-specific issuer the Hub captures no evidence and no app can sign in through it; it logs one warning and its probe answers `NO_TENANT_ISSUER`, so apps sign in directly.'
    },
    { type: 'h2', id: 'hub-signin-env', text: 'What an app needs' },
    {
      type: 'table',
      head: ['Variable', 'Meaning'],
      rows: [
        [
          '`HUB_URL`',
          "The Hub's origin: https, no path, user or password; plain http only for a loopback host outside production. A value that breaks the rule is ignored with one boot warning (the same check as under Deployment modes)."
        ],
        [
          '`HUB_CLIENT_ID`',
          "This environment's client at the Hub (`hubc_…`). Shown on the Sign-in tab."
        ],
        [
          '`HUB_CLIENT_SECRET`',
          'Its secret, at least 32 characters. `HUB_CLIENT_SECRET_FILE` works. Shown once when the client is created or rotated.'
        ],
        [
          '`HUB_IDP_AUDIENCE`',
          "The Hub's own Microsoft client id: the audience of the evidence. Shown on the Sign-in tab."
        ],
        [
          '`HUB_TOKEN`',
          'The environment hub token, at least 32 characters (the same one the Hub uses to read this app). Not needed to sign in, but needed for the app switcher and for the app to report its direct sign-ins to the Hub.'
        ],
        [
          '`HUB_SIGNIN=off`',
          'Turns Hub sign-in off on this app only, whatever the Hub says. People sign in directly. Nothing changes on the Hub.'
        ]
      ]
    },
    {
      type: 'p',
      text: "Hub sign-in also uses the app's own `OIDC_ISSUER` and `OIDC_CLIENT_ID`: the evidence is checked against them. With any piece missing or unusable, the app does not use the Hub, and the readiness check Sign-in through the Hub (group Sign-in) names what to fix. It warns and never fails, because people can always sign in directly."
    },
    { type: 'h3', id: 'hub-signin-shared', text: 'On a shared deployment' },
    {
      type: 'p',
      text: "An app on a Hub shared deployment (0.3.215 or later) sets none of these lines. The Hub hands each app it lists its own values in the tenant list (sealed with that app's key, which binds them to that app; the list itself is protected by TLS, the deployment token and no caching): the environment's client id and secret (only while the app is in Hub mode and the client is on), the environment hub token (for the switcher and sign-in reports) and the Hub's own Microsoft client id (the deployment's `HUB_IDP_AUDIENCE` when the Hub has none). `HUB_URL`, `HUB_SIGNIN=off` and the primary `OIDC_ISSUER` / `OIDC_CLIENT_ID` are the deployment's: one Hub, one Microsoft tenant and one direct-sign-in fallback for every app it serves. `HUB_CLIENT_*` and `HUB_TOKEN` on a shared deployment are never used for an app. Each app calls back on its own address and probes the Hub for it; one app's Hub failures never send another app's people to direct sign-in. A new, rotated or switched client reaches the app at once (the Hub asks the deployment to re-read its list), else within 30 seconds."
    },
    { type: 'h2', id: 'hub-signin-fallback', text: 'Fallback and the direct link' },
    {
      type: 'p',
      text: 'When the Hub cannot be reached, answers a server error or Microsoft cannot be reached, the app sends that person once, automatically, to direct sign-in. If the second attempt in the same session also fails that way, the sign-in page stops with `hub_unavailable` and offers a button. A second failure never loops. Only a failure this server saw itself (the Hub not answering) marks the Hub down for everyone on the app, for 60 seconds.'
    },
    {
      type: 'p',
      text: "The probe answers ok only when the Hub can finish a sign-in: the client authenticates and is usable (`CLIENT_AUTH_FAILED`, `CLIENT_INACTIVE`), the Hub's database and Redis answer (`DATABASE_UNAVAILABLE`, `REDIS_UNAVAILABLE`), `ENCRYPTION_KEY` works (`NO_ENCRYPTION_KEY`), the Hub's own Microsoft sign-in can capture evidence (`NO_TENANT_ISSUER`, `PRIMARY_SIGNIN_OFF`) and the origin the person is on is registered for the environment (`REDIRECT_NOT_REGISTERED`, see Deployment notes). Otherwise the app signs people in directly and logs the reason once each time it changes."
    },
    {
      type: 'p',
      text: 'The break-glass link is `/api/auth/login?direct=1` on the app (the sign-in page shows it as Trouble signing in? Sign in directly with Microsoft, and as a button after a Hub error). It never asks the Hub. Nothing on the sign-in page starts a sign-in by itself, so a Hub that is down cannot cause a redirect loop.'
    },
    { type: 'h3', id: 'hub-signin-errors', text: 'Sign-in page errors' },
    {
      type: 'table',
      head: ['`?error=`', 'Meaning and what to do'],
      rows: [
        [
          '`hub_unavailable`',
          'The Hub did not answer (or answered a server error) twice in one attempt. Use the direct link; check the Hub.'
        ],
        [
          '`hub_auth_failed`',
          'The Hub answered but its token or evidence did not check out, or the Hub refused the exchange (bad secret, expired code, mismatched evidence). One issue is filed with a code and no token text: low severity when the callback does not belong to this sign-in (a `state` or `nonce` from another attempt, a code the Hub does not know, which anyone can produce), high otherwise. Sign in directly and tell the administrator; check the client secret, `HUB_IDP_AUDIENCE` and the issuers.'
        ],
        [
          '`hub_access_denied`',
          "The Hub refused this account: suspended, redacted, or still waiting for access at the Hub. Nothing is filed. The person can sign in directly; the app's own account rules still apply."
        ],
        [
          '`hub_account_conflict`',
          'The Microsoft identity matches an account here that names a different tenant, or its Hub subject belongs to another account. Never forwarded to direct sign-in. An issue is filed; an administrator must check the account.'
        ],
        [
          '`account_link`',
          'The identity matches an account that is linked to a different sign-in. From the Hub path it appears only after the one automatic hop to direct sign-in did not resolve it. An administrator must check the account.'
        ],
        [
          '`provider_unavailable`, `oidc_disabled`, `suspended`, `sign_in_disabled`, `session_expired`, `auth_failed`',
          'The ordinary sign-in errors, unchanged: they come from the app itself, on the Hub path as on the direct one.'
        ]
      ]
    },
    {
      type: 'p',
      text: "A Hub error page (a page on the Hub, not on the app) appears when the app is not registered, the return address is not the registered one, or the request cannot be read. It never redirects anywhere. Its title says Cannot sign in or Cannot sign out, and when the app is registered it links Back to the app's own sign-in page (a registered address, never one taken from the request). Errors returned to the app follow OpenID rules: `access_denied`, `login_required` (`prompt=none` with no Hub session), `unauthorized_client` (the app is not in Hub mode right now), `server_error`. The token endpoint answers `invalid_client` (401, wrong secret), `invalid_grant` (a code used twice, expired, or bound to something else) and a bare `server_error`, with fixed wording."
    },
    { type: 'h2', id: 'hub-signin-linking', text: 'Linking accounts' },
    {
      type: 'p',
      text: "An app links a Hub sign-in to an existing account only by the Microsoft object id and tenant id (`entra_oid`, `entra_tid`), never by email. Someone whose object id was never captured (a person who has not signed in since that was recorded) is sent once, automatically, to direct sign-in. That sign-in applies the app's own linking rules and stores the object id, and from then on the Hub path links by it. If nobody holds the object id and no account has the email, a new account is created as on any first sign-in."
    },
    { type: 'h2', id: 'hub-signin-switcher', text: 'The app switcher' },
    {
      type: 'p',
      text: "The switcher lists the other apps a person uses in the same environment (production lists production), each with a link to that app's own sign-in. An app asks for it at `GET /api/hub-switcher`, which asks the Hub. The feature is `hub_switcher` in `GET /api/app-info`; the route is a 404 unless the app has `HUB_URL` and `HUB_TOKEN` (on a Hub shared deployment: unless the Hub gave the app its hub token in the tenant list)."
    },
    {
      type: 'ul',
      items: [
        'The button shows only when the list has another app to open: a list holding just the current app (You are here) shows nothing.',
        'It answers only for people the Hub itself recorded: someone who signed in to that environment through the Hub. Sign-ins an app reports (direct sign-ins) never prove anyone. A direct-mode app shows an empty switcher until the person has signed in through the Hub once.',
        'Apps send the object id and tenant id of the account whenever they have them, plus the email. An email alone proves less: an email key counts only when exactly one Hub account holds it and no other Hub account was recorded with it, otherwise the switcher is empty.',
        'Only a person on their own browser session gets a list. View-as, API keys, connected apps, phone tokens and static tokens get an empty list and the Hub is never asked. The answer is cached for 5 minutes. When the Hub does not answer the list is empty with `unavailable: true`, and the app does not call again for 30 seconds.',
        'Each app reports a direct sign-in to the Hub at most once per person per 6 hours (a report that did not land is retried at a later sign-in, after 10 minutes). Rows the Hub has not seen for 180 days are deleted by the daily `hub-signins-prune` job (04:10, Hub only).'
      ]
    },
    {
      type: 'p',
      text: 'The Sign-in tab and each client panel count Sign-ins, last 30 days as people, each person once per app or environment (the Hub account, else the email, else the identity key). The exception: a row that has only a Microsoft object id and no email cannot be merged with anything, so such a person can count more than once.'
    },
    { type: 'h2', id: 'hub-signin-signout', text: 'Signing out' },
    {
      type: 'p',
      text: "Signing out of an app ends that app's session. When the session was signed in through the Hub, the app also returns a link to the Hub's end-session address carrying a `logout_hint` (a hash of the Hub session id). With the matching hint the Hub ends its own session at once and sends the person back to the app's sign-in page. Without it, the Hub asks Sign out of the Hub too? with a confirm button. Ending the Hub session does not end sessions in other apps; those stay until their own sign-out or time limit. The next sign-in to an app goes through Microsoft again."
    },
    { type: 'h2', id: 'hub-signin-keys', text: 'Signing keys' },
    {
      type: 'p',
      text: 'The Hub signs ID tokens with ES256 keys. The private half is sealed in the database. The public keys are at `<Hub>/api/hub/oidc/jwks`. A Hub administrator rotates the key and removes a key on the Sign-in tab (Rotate and Remove, two presses each). The key list shows each key as Signing, Published, signs from <time> (a new key), Published, not signing (an older key still published), Retiring (published until <time>) or Retired (no longer published).'
    },
    {
      type: 'ul',
      items: [
        'Rotate publishes a new key at once but does not sign with it yet. The current key keeps signing until the new key has been published for 6 minutes (apps cache the Hub key set for 5 minutes, plus a margin), so every app already knows the new key when the first token signed with it arrives. The answer and the key list say when the new key starts signing.',
        "The hand-over needs no job: on every sign-in each Hub replica reads the key table and picks the newest key published at least 6 minutes ago, judged by the database clock (never a replica's own clock). A rotation twice in a row hands over in order. The very first key, made when none exists, signs at once. Rotations and removals made at the same moment wait for each other, so they never leave the Hub without a key or let a key sign early.",
        'The key it replaces stays published for 24 hours after the new key starts signing (not after the rotation), so a token signed just before the hand-over still verifies.',
        'Remove takes a key out of the key set and out of signing at once, for a compromised key. Every Hub replica stops signing with it on its next sign-in, and apps stop trusting the key within 5 minutes (their key-set cache).',
        'The only key that can sign cannot be removed (409 `ONLY_SIGNING_KEY`): rotate first; retired keys never sign again. When the signing key is removed while a new key is waiting, the new key signs at once and the answer warns that apps which fetched the key set before it was published may refuse a sign-in briefly (`hub_auth_failed`): apps look up an unknown key again at most every 30 seconds, so trying again then works, and direct sign-in always works. To replace a compromised key, rotate, then remove the old key.',
        "A stolen Hub key alone still cannot sign anyone in, because every sign-in also needs the person's Microsoft evidence."
      ]
    },
    { type: 'h2', id: 'hub-signin-deploy', text: 'Deployment notes' },
    {
      type: 'ul',
      items: [
        '`PUBLIC_URL` must equal `ADMIN_URL` on an app. The callback and sign-out addresses the Hub allows are `<environment origin>/api/auth/callback` and `<origin>/login`, and the app builds them from the address the person came from.',
        "On the Hub, the `HUB_URL` host (when the Hub sets one) must also be the host of the Hub's own Microsoft sign-in callback (its `OIDC_REDIRECT_URI`). The Hub's session cookie is set on the callback host; an authorize page on another host sees no session and Hub sign-in loops until the loop guard sends people to direct sign-in. Without `HUB_URL` the Hub's address is its `PUBLIC_URL` origin, which the same rule applies to.",
        "Register every origin people sign in on as a hostname of the environment on the Hub (the environment address counts already): for example an admin host beside a portal host, or an alias name. The app's probe names the addresses of the origin in use; an origin the Hub does not know answers `REDIRECT_NOT_REGISTERED`, people on it sign in directly, and the app logs it once. The app's readiness check Sign-in through the Hub probes `ADMIN_URL` and `PUBLIC_URL` and names an origin the Hub does not know. Signing out on such an origin still ends the Hub session, without a return address (the Hub shows Signed out).",
        '`OIDC_ISSUER` must be tenant-specific on the Hub and on every Hub-signed-in app (`https://login.microsoftonline.com/<tenant>/v2.0`, never `common`, `organizations` or `consumers`): the evidence is matched to the exact tenant issuer. Supported Microsoft hosts: `login.microsoftonline.com`, `sts.windows.net`, `login.microsoftonline.us`, `login.chinacloudapi.cn`, `login.partner.microsoftonline.cn`, `login.microsoftonline.de`. The minimum for an app is all five lines above plus a tenant-specific https `OIDC_ISSUER` on one of those hosts and an `OIDC_CLIENT_ID`.',
        'An Entra v1 issuer (`sts.windows.net`) works only when the Hub and the app are on the same token version, because the issuer inside the evidence differs between v1 and v2.0. The readiness check warns about v1. Prefer v2.0 on both.',
        'The Hub supports `prompt=none` only. `prompt=login`, `max_age` and similar are ignored: a person who already has a Hub session is not asked to sign in again.',
        "Many people behind one address (an office NAT, a proxy): set `TRUST_PROXY` so the Hub sees real addresses. The token endpoint and the probe block an address for a minute after 20 failed client authentications (429, `Retry-After: 60`) and the app link refuses a hub token after 20 failed tries of it a minute, and an address after 300 failed tokens a minute (all apps of a shared deployment call from one address with their own tokens, so one app's stale token never locks out the others), per Hub process. The calls an app's server makes with its credentials (token exchange, probe, app link) count against `RATE_LIMIT_ANON_PER_MINUTE` only when the credentials fail: apps behind one egress address never use up that budget by signing people in, and a guessed secret is refused (429) once the address is over it. The discovery document and the key set are never counted. When the Hub's token endpoint answers 429 or 503, or does not answer within 5 seconds, the app treats the Hub as unavailable: the person goes to direct sign-in once and nothing is filed. People's own sign-ins use their session cookie, which the general limiter never refuses; only the first request of a sign-in, made without a session, counts against `RATE_LIMIT_ANON_PER_MINUTE` (300 a minute per address by default behind a proxy). Raise it on the Hub when a large site signs in together. Once an address is over that budget, the Hub refuses every call an app server makes from it, even with a correct client secret: the app then treats the Hub as unavailable and signs people in directly for a minute. So give app servers their own outbound address, not one shared with offices whose people sign in, or raise `RATE_LIMIT_ANON_PER_MINUTE` on the Hub. The app link also caps each environment at 1200 calls and 120 reports a minute, and 5000 new people a day.",
        'Sign-in through the Hub keeps working while the Hub shows its maintenance page: the maintenance write freeze exempts `/api/hub/oidc/*` (the token request is a sign-in, not a data write) and the two app-link report routes.',
        'The Hub answers only on its configured `PUBLIC_URL` origin, never on the Host header.'
      ]
    },
    { type: 'h2', id: 'hub-signin-who', text: 'Who can do what' },
    {
      type: 'ul',
      items: [
        "Hub administrators see every app, rotate and remove signing keys and see the key list, and manage any app's mode, clients and secrets.",
        'App owners manage the sign-in of their own apps only: the mode, creating, rotating and turning off clients, and the sign-in counts. Another app answers 404. They do not see, rotate or remove signing keys.',
        "Creating or rotating a secret or key needs the person's own session or static token: View-as, run-as-key, named API keys and connected apps are refused (403). Removing a signing key needs a Hub administrator signed in as themselves in the browser; a static token is refused too (403 `OWN_SESSION_ONLY`). The maintenance write freeze applies to all of these. Every change is logged (`hub-signin-mode`, `hub-signin-client-create`, `-rotate`, `-toggle`, `hub-signin-key-rotate`, `hub-oidc-key-remove` with the key id only), and no log, activity row or later read ever holds a secret.",
        'Owning an app or administering the Hub grants nothing inside an app.',
        'A suspended Hub account, an archived or suspended environment or a turned-off client locks nobody out of an app. The person is refused on the Hub path (`hub_access_denied`) or the app goes direct, and direct Microsoft sign-in still works. Apps judge their own accounts, and existing app sessions are not ended by anything done on the Hub.'
      ]
    },
    { type: 'h2', id: 'hub-signin-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET /api/hub/oidc/.well-known/openid-configuration`, `/jwks`, `/ping?client_id=&redirect_uri=&post_logout_redirect_uri=`',
          'Discovery, public keys and the probe apps use. The probe authenticates as the client (HTTP Basic) and answers `{ ok, reason }`: true only when a sign-in can finish (see Fallback). Apps send `redirect_uri` and `post_logout_redirect_uri` of the origin in use. A wrong secret answers 401 `CLIENT_AUTH_FAILED`.'
        ],
        [
          '`GET /api/hub/oidc/authorize`, `POST /token`, `GET|POST /logout`',
          'Authorization code flow with PKCE, token exchange, end-session. Every response is no-store and cannot be framed.'
        ],
        [
          '`POST /api/hub/app-link/signins`, `POST /api/hub/app-link/switcher`',
          'An app reports a sign-in, or asks the switcher; bearer is the environment hub token. The identity travels in the body, never the URL.'
        ],
        [
          '`GET /api/hub/signin/settings`, `GET /overview`, `POST /keys/rotate`',
          'Issuer, audience and keys (admins; each with `status` signing | next | live | retiring | retired, `signs_from`, `published_until`, `removable`); the apps table with 30-day people counts; rotate the signing key (admins; answers `{ kid, signs_from }`).'
        ],
        [
          '`DELETE /api/hub/signin/keys/:kid`',
          'Remove a signing key at once (Hub administrator on their own browser session). Answers `{ kid, signing_kid, warning }`; 409 `ONLY_SIGNING_KEY` for the only key that can sign, 404 for an unknown key.'
        ],
        ['`PATCH /api/hub/signin/apps/:id/mode`', "Body `{ signin_mode: 'direct' | 'hub' }`."],
        [
          '`GET|POST|PATCH /api/hub/signin/environments/:envId/client`, `POST …/client/rotate`',
          'Read the client (secret masked) and the environment lines; create it (secret once, 201); turn it on or off; rotate the secret (once).'
        ],
        ['`GET /api/hub-switcher` (on an app)', 'The app switcher list: `{ apps, unavailable }`.']
      ]
    }
  ]
}

export const hubDatabasesDocs: DocSection = {
  id: 'hub-databases',
  label: 'Hub databases',
  content: [
    { type: 'h1', id: 'hub-databases', text: 'Hub databases' },
    {
      type: 'p',
      text: "The Databases tab of the Hub (Hub administrators only) keeps the database servers the Hub knows and the databases it has made, requested or adopted. A database belongs to one environment of one app. The Hub never reads an app's records: it only creates the database, hands it to a login the app uses, and later checks that it still answers and is still the right kind of database."
    },
    {
      type: 'note',
      text: 'Every secret here is sealed with `ENCRYPTION_KEY` and shown as ••••••. A provisioning login, an app login password and a database connection are never answered, logged or written into an error. Without `ENCRYPTION_KEY` saving any of them answers `HUB_NEEDS_ENCRYPTION_KEY`.'
    },
    { type: 'h2', id: 'hub-databases-servers', text: 'Servers and modes' },
    {
      type: 'p',
      text: "A server is an engine, a host, a port and a mode. Engines: SQL Server (`mssql`), Postgres (`pg`), MySQL (`mysql2`) and MariaDB (`mariadb`). SQLite is a file, so there is no SQLite server: a SQLite server is refused with `ENGINE_NOT_PROVISIONABLE`. A SQLite app on a shared deployment gets a SQLite database record instead (New SQLite database, `POST /api/hub/databases/sqlite`, 0.3.215): ready at once, no host, login or connection, `database_name` = the file name. The Hub never connects to it (Check now and Connection answer `SQLITE_FILE`); it is used only by placing a new environment on a Docker shared deployment of size small, never attached to a running environment (`SQLITE_PLACE_ONLY`) or given to a new app's own stack."
    },
    {
      type: 'table',
      head: ['Mode', 'What the Hub does', 'Provisioning login'],
      rows: [
        [
          '`automatic`',
          'Creates the app login and the database on the server, hands the database to the login, then checks it as that login.',
          'Required: a user and password that may create databases and logins. Sealed; never answered.'
        ],
        [
          '`manual`',
          'Records the request and shows a DBA checklist. The DBA creates the database and login by hand, and the connection is entered in the Hub. The Hub only checks it.',
          'Optional. When saved it is used only to test that the server answers, never to create anything.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Server settings: name (unique, case-insensitive), engine, host (a name or an IP, never a URL), port (blank = the engine default: 1433, 5432, 3306), TLS mode (`disable`, `require`, `verify-ca`, `verify-full`) and, for SQL Server, whether to trust the server certificate, the SQL Server collation for new databases (default `SQL_Latin1_General_CP1_CI_AS`), the MySQL and MariaDB account host the app login is created for (default `%`) and free notes. Test connects with the provisioning login and says what is missing:'
    },
    {
      type: 'table',
      head: ['Engine', 'Oldest release', 'Rights the provisioning login needs'],
      rows: [
        ['SQL Server', 'SQL Server 2019 (15)', '`CREATE ANY DATABASE` and `ALTER ANY LOGIN`.'],
        ['Postgres', '14', '`CREATEDB` and `CREATEROLE`, or a superuser.'],
        [
          'MySQL',
          '8.0.13',
          '`GRANT OPTION`, `CREATE USER`, and every privilege that `GRANT ALL PRIVILEGES ON <database>.*` hands over (or `ALL` on `*.*`).'
        ],
        [
          'MariaDB',
          '10.11',
          'The same rights as MySQL. The server flavour must match the engine you chose.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Azure SQL Database and Azure SQL Managed Instance cannot be provisioned by the Hub: use a manual server for them.'
    },
    {
      type: 'ul',
      items: [
        "Changing a server's engine, host or port is refused with `SERVER_IN_USE` while any database on it has ownership markers or is not yet ready. Add a new server instead.",
        'Changing the engine, host, port or TLS settings without entering the provisioning login again is refused with `SECRET_REQUIRED`: a stored login never follows a server somewhere else.',
        'A server cannot be deleted while a database row names it (`IN_USE`).'
      ]
    },
    { type: 'h2', id: 'hub-databases-names', text: 'Names and what each engine gets' },
    {
      type: 'p',
      text: 'For an environment the Hub proposes database `nivaro_<app>_<env>` and login `<app>_<env>` (a default login that does not start with a letter gets `u_` in front, and the Create app plan also puts `u_` in front of a default login that would be a reserved name; long names are shortened with a 4-character hash). You may type your own. A database name is lower-case letters, digits and `_`, 2 to 63 characters, starting with a letter. A login name follows the same rule and holds at most 32 characters on MySQL and MariaDB, 63 on Postgres, 128 on SQL Server. Reserved names are refused on every engine: `sa`, `root`, `postgres`, `master`, `msdb`, `model`, `tempdb`, `mysql`, `sys`, `information_schema`, `performance_schema`, `template0`, `template1`, `public`, `dbo`, `guest`, `admin`, `administrator`, `system`, `default`, and anything starting `pg_` or `mysql`.'
    },
    {
      type: 'p',
      text: 'The app login password is generated by the Hub (32 characters), sealed when the database is recorded, and reused by every retry. Each engine gets the same shape: one empty database, one login that owns only that database and has no server-wide rights.'
    },
    {
      type: 'table',
      head: ['Engine', 'Database', 'Login and rights'],
      rows: [
        [
          'SQL Server',
          '`CREATE DATABASE … COLLATE <collation>`, `READ_COMMITTED_SNAPSHOT ON`.',
          'A SQL login (`CHECK_POLICY = ON`), a user in the database for it, member of `db_owner`. No server roles. A retry runs `ALTER LOGIN … WITH PASSWORD` with the same password; under a domain minimum password age that may be refused (error 15114, not verified on a domain-joined server): wait out the policy, or have a DBA reset the login, then retry.'
        ],
        [
          'Postgres',
          "`CREATE DATABASE … ENCODING 'UTF8' TEMPLATE template0`, `CONNECT` revoked from `PUBLIC`.",
          'A role with `LOGIN` that owns the database. No superuser, `CREATEDB` or `CREATEROLE`. The role gets a SCRAM-SHA-256 verifier the Hub computes, never the password itself, so a logged `CREATE ROLE` never shows it.'
        ],
        [
          'MySQL',
          '`CHARACTER SET utf8mb4`, collation `utf8mb4_0900_ai_ci`.',
          "`CREATE USER '<login>'@'<account host>'` and `GRANT ALL PRIVILEGES` on that one database. Nothing on `*.*`."
        ],
        [
          'MariaDB',
          '`CHARACTER SET utf8mb4`, collation `utf8mb4_unicode_ci`.',
          'The same as MySQL.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-databases-lifecycle', text: 'Status of a database' },
    {
      type: 'table',
      head: ['Status', 'Meaning'],
      rows: [
        ['`requested`', 'Asked of a DBA on a manual server. No connection yet.'],
        ['`creating`', 'The Hub is making it on an automatic server.'],
        [
          '`ready`',
          'Made (or connected) and checked: empty, or an existing Nivaro install when adopted. Only a ready database can be given to an environment.'
        ],
        [
          '`failed`',
          'Creation or a DBA connection failed. The last check says why. Retrying a creation, or entering a connection again, starts over.'
        ],
        [
          '`dropping`',
          'Fenced by a delete with drop. It cannot be attached or opened; if the drop fails it stays here until the delete is repeated.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Making a database is safe to repeat. The Hub writes to a database or login only when its own marker says it made that object, and the marker is stored together with the engine, host and port it was made on. A database or login with the same name that the Hub did not make is never touched: creation stops with `DATABASE_EXISTS` or `LOGIN_EXISTS`. After creating, the Hub connects as the new login and the database must read as empty, and no other Hub record may already use the same server and database.'
    },
    { type: 'h2', id: 'hub-databases-manual', text: 'Manual servers: the DBA checklist' },
    {
      type: 'p',
      text: "While a database on a manual server is not ready, its detail shows what the DBA must make: the server, the database name, the collation or character set, the login and how it is created, the rights (owner of this database only), `READ_COMMITTED_SNAPSHOT ON` on SQL Server, the instruction to leave it empty, any server notes, and then where to enter the connection: the Connection card (on the app's creation panel, or under Databases → the database) and Save and check. The DBA, or the app's owner, enters the connection (host, port, database, login, password, TLS) in the Hub; the form starts from the server's own TLS settings. The Hub checks it before it becomes ready. Check now appears once a connection is saved; before that there is nothing to check. A creation that waits for the database continues by itself within 5 minutes of the database becoming ready, or at once when Save and check or Check now makes it ready."
    },
    {
      type: 'warn',
      text: "An app owner (not a Hub administrator) may set a connection and press Check now only on a database attached to an environment of their own app, and only against that database's own server. The host and port they send must be the server's (compared as the server compares them: case, a trailing dot and the engine default port do not matter), otherwise the Hub answers `HOST_NOT_SERVER`. The TLS settings are the server's, whatever the owner sends. Each owner has 10 tries per 10 minutes per database; the next answers 429 `TOO_MANY_TRIES`. Without this, the Hub would try logins against any host for any owner."
    },
    { type: 'h2', id: 'hub-databases-checks', text: 'Checks' },
    {
      type: 'p',
      text: "A check connects as the app's own login and reads only: the version, whether the login may build tables, how many tables there are and whether the Nivaro migration ledger exists. It stores the result and the time on the database."
    },
    {
      type: 'table',
      head: ['State', 'Meaning', 'Refusal code'],
      rows: [
        [
          '`unreachable`',
          'The connection failed (wrong login, host, port, TLS, or the server is down).',
          '`DATABASE_UNREACHABLE`'
        ],
        [
          '`too_old`',
          'The server is older than the oldest release in the table above, or the server is MariaDB while the engine says MySQL (or the other way round).',
          '`DATABASE_TOO_OLD`'
        ],
        [
          '`no_rights`',
          'Connected, but the login cannot build tables (SQL Server: not `db_owner`; Postgres: neither owner nor `CREATE` on schema `public`; MySQL and MariaDB: neither `ALL` nor `CREATE`, `ALTER`, `INDEX` and `DROP`), or the migration ledger cannot be read.',
          '`DATABASE_NO_RIGHTS`'
        ],
        ['`empty`', 'Connected, no tables. What a new app needs.', 'none'],
        [
          '`nivaro`',
          'Connected and it holds a Nivaro install (the number of migrations and the last one are shown). Accepted only by Adopt.',
          '`DATABASE_NOT_EMPTY` anywhere an empty database is required'
        ],
        [
          '`foreign`',
          'Connected, but it holds tables that are not a Nivaro install. Never accepted.',
          '`DATABASE_NOT_NIVARO` (Adopt), `DATABASE_NOT_EMPTY` (creation)'
        ]
      ]
    },
    {
      type: 'p',
      text: 'A failure the Hub itself recorded (for example a failed creation) shows as state `error` with its code. Check now on a waiting manual database whose result is `empty` makes it ready.'
    },
    { type: 'h2', id: 'hub-databases-adopt', text: 'Adopting a database' },
    {
      type: 'p',
      text: 'Adopt a database records one that already exists (Databases → Adopt a database): engine, host, port, database, login, password, TLS. The Hub checks it and accepts only an empty database or an existing Nivaro install; a database with other tables is refused (`DATABASE_NOT_NIVARO`). An existing Nivaro install is accepted with a plain warning (`warning` in the answer, and on Create app a warning line in the preview, never a blocker): an app given that database starts on its data and users, and its first administrator is made only if it has none, so make sure no other app still uses it. Adopting never creates or changes anything on the server. An adopted database is linked to a server row when its engine, host and port match one. Two records may never point at the same database: the Hub compares host and name, and also the server identity the database itself reports (so an alias, an IP and a name for the same server count as one), and refuses with `DATABASE_IN_USE`.'
    },
    { type: 'h2', id: 'hub-databases-attach', text: 'Attach to an existing environment' },
    {
      type: 'p',
      text: 'An app the Hub did not create has no database record, and a move onto a shared deployment needs one: its plan blocks with `NO_DATABASE_RECORD`. In the Databases tab open the database the app runs on (adopt it first when the Hub does not record it yet). Its Environment card shows Attach to environment…: pick the app and the environment, then Attach to environment (Cancel closes the picker). On an attached database the card names the environment and offers Detach from environment, a two-press confirm; detaching keeps the record and the database, and the environment then has no record. Hub administrators only. Both write an activity row (`hub-env-db-attach`, `hub-env-db-detach`), and the app page and any move plan on screen for that environment are read again.'
    },
    {
      type: 'ul',
      items: [
        "Attach and detach run under the environment's lock. Both are refused while a move or a creation of the environment is open (`MOVE_OPEN`, `CREATION_OPEN`) and for an environment on a shared deployment (`SHARED_PLACEMENT`: the deployment serves it from its record; move the environment to change it). Another action holding the environment answers with its own code (for example `PROMOTION_RUNNING`, `MOVE_RUNNING` or `ENVIRONMENT_BUSY`): try again when it ends. `STATE_CHANGED`: the environment changed meanwhile, try again.",
        '`database_id` must be the id of a Hub database (400 `BAD_DATABASE`); an environment or database that does not exist answers 404 `NOT_FOUND`.',
        'The environment must have no record yet (`ALREADY_ATTACHED`: detach that one first), and the database must be ready (`DATABASE_NOT_READY`) and attached to no other environment (`IN_USE`). Attaching the record the environment already has changes nothing (`changed: false`).',
        'The Hub asks the app over its hub link which database it runs on. Another engine family is `ENGINE_MISMATCH` (attach the record of the database the app really uses); an app that cannot be asked is `ENGINE_UNVERIFIED` (link it to the Hub and make sure it runs).',
        "The Hub then checks the record's stored connection. A failed check refuses with `DATABASE_UNREACHABLE`, and the answer carries the check, shown under the refusal: fix the connection on the database page and try again.",
        "When the server identity the Hub reads through the record differs from the one the app reports, the answer carries a warning (shown on the card): the Hub may reach the same server under another name or address. A move's plan checks it again from the target's side (`DATABASE_DIFFERS`), and that is what blocks a wrong database.",
        "An environment on a Docker stack is stricter, because its next deploy writes the attached record into the stack's database settings: a different identity, or one the Hub cannot read, refuses with `DATABASE_IDENTITY_DIFFERS`. When you know it is the same database under another address, press Attach anyway (a two-press confirm). It sends `override: true`, and the activity row is `hub-env-db-attach-override`.",
        'A database attached to an environment cannot be removed from the Hub (`IN_USE`): detach it here first.'
      ]
    },
    { type: 'h2', id: 'hub-databases-delete', text: 'Detach and drop' },
    {
      type: 'p',
      text: 'Delete always needs the database name typed as `confirm` (`CONFIRM_REQUIRED` otherwise). It is refused with `IN_USE` while an environment uses the database: detach it from the environment first (deleting the environment does that).'
    },
    {
      type: 'ul',
      items: [
        'Detach (default): the Hub forgets the record and its sealed connection. The database and login stay on the server.',
        'Detach and drop (`drop: true`): also drops the database and the login on the server. Allowed only for a database the Hub made itself on a server that is still `automatic` and still where the markers were made, and only for what its markers say it made (a login the Hub did not create is never dropped). A database adopted or requested from a DBA is `DROP_NOT_ALLOWED`: detach it. If the server now points somewhere else the answer is `SERVER_MOVED` and nothing is dropped.',
        'A drop fences the row first (`dropping`), then touches the server. If the drop fails the row stays on record so the leftovers are not forgotten, and repeating the delete retries it.'
      ]
    },
    { type: 'h2', id: 'hub-databases-routes', text: 'Routes' },
    {
      type: 'p',
      text: "All under `/api/hub`, hub mode only. Every write is a Hub administrator's except where the second column says an app owner may act. A person who may not reach a database gets 404, never 403. Every write adds an activity row."
    },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET /db-servers`, `POST /db-servers`, `PATCH/DELETE /db-servers/:id`',
          'List, add, edit, delete servers. The provisioning login is the mask in every answer.'
        ],
        [
          '`POST /db-servers/:id/test`',
          'Connect and report version, whether the login can create, and what is missing.'
        ],
        [
          '`GET /databases`',
          'Every database with its server, status, last check and environment (administrators).'
        ],
        [
          '`GET /databases/:id`',
          'One database, with the DBA checklist while a manual one is not ready. App owners: only a database of their own app.'
        ],
        [
          '`POST /databases/adopt`',
          'Adopt a database (body is the connection, or `{ connection }`).'
        ],
        [
          '`PUT /databases/:id/connection`',
          "Set the DBA's connection on a requested or failed manual database. App owners: own app only, own server only, rate limited. Answers `{ data, check, creation }`; `creation` says a waiting creation was started."
        ],
        [
          '`POST /databases/:id/check`',
          'Check now. App owners: own app only, own server only, rate limited. Answers `{ data, creation }`.'
        ],
        ['`DELETE /databases/:id`', 'Body `{ confirm, drop? }`: detach, or detach and drop.'],
        [
          '`PUT /environments/:envId/database`',
          'Body `{ database_id, override? }`: attach this record to an existing environment (`override: true` only after `DATABASE_IDENTITY_DIFFERS`). Answers `{ data: { database, check, changed, warning, overridden } }`. Hub administrators; refusals in Attach to an existing environment.'
        ],
        [
          '`DELETE /environments/:envId/database`',
          "Detach the environment's record; the record and the database stay. Answers `{ data: { database_id, changed } }`. Hub administrators."
        ]
      ]
    },
    { type: 'h2', id: 'hub-databases-errors', text: 'Every refusal code' },
    {
      type: 'p',
      text: "The Hub answers `{ error, code }`. The text is the Hub's own and never a driver's: a driver error can carry a login or a host. Anything the Hub does not recognise is a fixed 500 `HUB_ERROR` and only its name is logged. The Databases tab keeps plain words for each code and a test compares them with this list."
    },
    { type: 'h3', text: 'Input' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        ['`BAD_NAME`', 'A server needs a name of at most 200 characters.'],
        ['`BAD_ENGINE`', 'The engine must be `mssql`, `pg`, `mysql2` or `mariadb`.'],
        ['`BAD_HOST`', 'The host must be a host name or an IP address, not a URL.'],
        ['`BAD_PORT`', 'The port must be a whole number from 1 to 65535.'],
        ['`BAD_MODE`', 'The mode must be `automatic` or `manual`.'],
        [
          '`BAD_SSL`',
          '`ssl_mode` is not one of `disable`, `require`, `verify-ca`, `verify-full`, or `trust_server_cert` is not true or false.'
        ],
        ['`BAD_COLLATION`', 'The collation is not a collation name.'],
        [
          '`BAD_USER_HOST`',
          'The MySQL or MariaDB login host must be `%`, a host name, an address or a pattern.'
        ],
        ['`BAD_NOTES`', 'Notes must be text of at most 1000 characters.'],
        ['`BAD_SECRET`', 'On a manual server, the saved login must be a user and a password.'],
        [
          '`BAD_CONNECTION`',
          'The connection is not valid (missing part, spaces, control characters, a bad URL, an unsupported engine).'
        ],
        ['`BAD_DROP`', '`drop` must be true or false.']
      ]
    },
    { type: 'h3', text: 'Servers and logins' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        ['`ADMIN_REQUIRED`', 'An automatic server needs a provisioning login (user and password).'],
        [
          '`SECRET_REQUIRED`',
          'The engine, host, port or TLS changed: enter the provisioning login again.'
        ],
        [
          '`LOGIN_HALF_MASKED`',
          'The login was sent with a half that still holds the mask (••••••) or any of its • characters (typed around it). Send both user and password again, or neither. Sealing the mask would lock the server out.'
        ],
        [
          '`SERVER_IN_USE`',
          'The Hub made or is making databases on this server, so its engine, host and port cannot change.'
        ],
        [
          '`IN_USE`',
          'A server is still named by a database row, or an environment still uses the database, or another environment already uses it.'
        ],
        ['`NAME_TAKEN`', 'A server with that name already exists.'],
        [
          '`SERVER_MOVED`',
          'The server now points somewhere else than where this database was made. Nothing was changed or dropped.'
        ],
        [
          '`NOT_AUTOMATIC`',
          'Only a database the Hub creates on an automatic server can be provisioned, and the server must still be automatic.'
        ],
        [
          '`NOT_MANUAL`',
          'Only a database requested from a DBA takes a connection; the Hub manages this one itself.'
        ],
        [
          '`ENGINE_MISMATCH`',
          'The connection is for another engine than the one the database was requested on.'
        ],
        [
          '`ENGINE_NOT_PROVISIONABLE`',
          'The Hub makes databases on SQL Server, Postgres, MySQL and MariaDB only.'
        ]
      ]
    },
    { type: 'h3', text: 'Names' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`DATABASE_NAME_INVALID`',
          'Lower-case letters, digits and `_`, 2 to 63 characters, starting with a letter, not a reserved name.'
        ],
        [
          '`LOGIN_NAME_INVALID`',
          'Lower-case letters, digits and `_`, starting with a letter, short enough for the engine, not reserved.'
        ],
        [
          '`UNSAFE_IDENTIFIER`',
          'A name, password, collation or login host that is not safe to put into a statement was refused before it reached the server.'
        ],
        ['`RESERVED_NAME`', 'That name is reserved on database servers.'],
        [
          '`LOGIN_EXISTS`',
          'A login with this name exists on the server and the Hub did not make it for this record. Nothing was changed.'
        ],
        [
          '`DATABASE_EXISTS`',
          'A database with this name exists on the server and the Hub did not make it for this record. Nothing was changed.'
        ],
        ['`NOT_OWNED`', 'The Hub changes or drops only an object its own marker says it made.'],
        ['`DATABASE_RECORDED`', 'The Hub already records a database with this name on this host.'],
        ['`DATABASE_IN_USE`', 'Another Hub record already uses this database on this server.']
      ]
    },
    { type: 'h3', text: 'State' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        ['`NOT_FOUND`', 'No such database or server (or the caller may not see it).'],
        ['`NOT_READY`', 'The database is not ready yet.'],
        ['`DATABASE_NOT_READY`', 'Only a ready database can be given to an environment.'],
        ['`NOT_WAITING`', 'This database already has a working connection.'],
        ['`NO_CONNECTION`', 'No connection is saved for this database yet.'],
        ['`DATABASE_DROPPING`', 'This database is being dropped.'],
        [
          '`PROVISION_RUNNING`',
          'This database is being created or dropped right now. Try again when that finishes.'
        ],
        [
          '`LOCK_UNAVAILABLE`',
          '503. The Hub cannot reach Redis to be sure only one change runs on this database. Try again shortly.'
        ],
        [
          '`STATE_CHANGED`',
          'The database changed while this ran (another action finished first). Reload and try again.'
        ],
        [
          '`CONNECTION_UNREADABLE`',
          'The stored connection cannot be read (check `ENCRYPTION_KEY`).'
        ],
        [
          '`HUB_SECRET_UNREADABLE`',
          'A saved secret cannot be decrypted (wrong key or damaged value).'
        ],
        ['`HUB_SECRET_NOT_SEALED`', 'A stored secret is not encrypted.'],
        [
          '`HUB_NEEDS_ENCRYPTION_KEY`',
          'Set `ENCRYPTION_KEY` (64 hex characters) on the Hub before saving a secret.'
        ]
      ]
    },
    { type: 'h3', text: 'Delete, checks and owners' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        ['`CONFIRM_REQUIRED`', 'Type the database name to confirm.'],
        [
          '`DROP_NOT_ALLOWED`',
          'The Hub drops only a database or login it created itself on an automatic server. Detach instead.'
        ],
        ['`DATABASE_UNREACHABLE`', 'The check could not connect.'],
        [
          '`DATABASE_TOO_OLD`',
          'The server is older than the oldest release Nivaro supports, or it is the other flavour (MySQL / MariaDB).'
        ],
        ['`DATABASE_NO_RIGHTS`', 'Connected, but the login cannot build tables.'],
        ['`DATABASE_NOT_NIVARO`', 'The database holds tables that are not a Nivaro install.'],
        [
          '`DATABASE_NOT_EMPTY`',
          'An empty database is required here and this one holds tables (creation, or a database that is a Nivaro install).'
        ],
        ['`HOST_NOT_SERVER`', "An app owner may point a check only at the database's own server."],
        [
          '`TOO_MANY_TRIES`',
          '429, with `Retry-After`. More than 10 owner tries in 10 minutes on this database.'
        ],
        [
          '`DB_ERROR`',
          '502. The database server answered with an error. The text is scrubbed of logins and passwords.'
        ],
        ['`HUB_ERROR`', '500. The Hub could not do that; see the server log.']
      ]
    }
  ]
}

export const hubCreateDocs: DocSection = {
  id: 'hub-create-app',
  label: 'Creating apps from the Hub',
  content: [
    { type: 'h1', id: 'hub-create-app', text: 'Creating apps from the Hub' },
    {
      type: 'p',
      text: "Apps → Create app (Hub administrators) makes a new Nivaro app end to end: a database for each environment, a GitLab deploy repository, the settings and secrets the deploy needs, the first deploy on the Docker swarm, the app's name, the Hub link and the first administrator. The result is an ordinary environment the Hub can promote and roll back like any adopted one."
    },
    {
      type: 'p',
      text: 'Where the app goes is the first choice on the form: GitLab (a target, below: a deploy repository whose pipeline deploys), Docker (a Docker driver: the Hub agent deploys each environment as a swarm stack, no repository) or Shared deployment (each environment is placed on a shared deployment). Docker and shared creations need Nivaro 0.3.215 or later on the Hub; see Creating on Docker or on a shared deployment below.'
    },
    {
      type: 'warn',
      text: 'Creating apps needs GitLab 17.1 or newer (the Hub sets `restrict_user_defined_variables` together with `ci_pipeline_variables_minimum_override_role` on every deploy repository and refuses to deploy when GitLab does not keep them), a Docker swarm with Traefik v3, and a Hub with `ENCRYPTION_KEY` set. The Hub never makes DNS names on a name server, Microsoft app registrations, or swarm users: those are listed below as what you do yourself.'
    },
    { type: 'h2', id: 'hub-create-targets', text: 'Targets: where new apps go' },
    {
      type: 'p',
      text: 'A target (Apps → New app defaults, `/hub/targets`, administrators only) holds everything about one place apps are created through GitLab. Targets are of kind `gitlab` only: a Docker creation names a Docker driver and a shared one a shared deployment directly, so neither needs a target. Settings:'
    },
    {
      type: 'table',
      head: ['Setting', 'Meaning'],
      rows: [
        [
          'Token',
          'A GitLab token with the `api` scope, as a Maintainer of the namespace. Sealed; shown as ••••••. Changing the GitLab address or namespace needs it entered again (`SECRET_REQUIRED`). Or, instead of a token of its own, a GitLab connection (below).'
        ],
        [
          '`connection_id`',
          "Optional: a `gitlab` provider connection (Outside accounts, or Code & pipelines) whose address and token the target uses. The target then stores neither (`api` and `secret` are left out; sending a token answers `BAD_SECRET`, another address `BAD_CONFIG`), and `namespace` and `template_project` must be paths inside the group the connection is pinned to. `null` = stop using it: the target's own `api` and token are sent in the same request (`SECRET_REQUIRED` otherwise). A connection that is not a GitLab one is `BAD_TARGET_CONNECTION`."
        ],
        [
          '`api`',
          'The GitLab address. https only (http only for localhost). No user, query or fragment.'
        ],
        [
          '`namespace`',
          "The GitLab group (or the token's own user) the deploy repositories are created in. A repository is `<namespace>/<app>-deploy`."
        ],
        [
          '`template_project`, `template_ref`',
          'The deploy repository template (below) and the pinned ref its deploy job is read from: a version tag such as `v1.2.0`, or a full 40-character commit sha. A branch name is refused, so the job cannot change under an app.'
        ],
        ['`pin_file`', 'Where the version pin is committed. Default `.hub/nivaro-version`.'],
        ['`deploy_job`', 'The job name the deploy runs under. Default `deploy`.'],
        [
          '`deploy_host`',
          'The swarm manager the deploy connects to by ssh: `host`, `user@host` or `host:port`.'
        ],
        [
          '`manager_known_hosts`',
          "The manager's ssh host keys (`ssh-keyscan -t ed25519 <manager>`; `[host]:port` entries when the port is not 22). Must hold a key for `deploy_host`. The deploy connects with strict host key checking and refuses any other key."
        ],
        ['`proxy_network`', 'The external overlay network Traefik reads. Default `proxy`.'],
        [
          '`traefik_version`',
          'The Traefik on that swarm: `3` (default) or `2`. A created app gets exactly one network label from it (`traefik.swarm.network` or `traefik.docker.network`); Traefik v3 skips a service that carries both. Apps created earlier keep their pinned template and app.env until their template is re-pinned (and the manager stack file updated); without the setting they deploy as v3.'
        ],
        [
          '`dns_mode`',
          '`automatic`: the Hub derives every hostname under a wildcard domain. `manual`: you give each hostname and the Hub waits until a person has made the DNS name.'
        ],
        [
          '`wildcard_domain`',
          'Required for `automatic`, for example `apps.example.com`. Every hostname must end in it.'
        ],
        [
          '`edge_address`, `cert_note`',
          'Used only in the manual-name ticket text: where the name must point, and a free note about the certificate.'
        ],
        [
          '`scheme`, `port`',
          'https (default) or http, and an optional port. Plain http is allowed only when the wildcard domain is `localhost` or ends in `.test`.'
        ]
      ]
    },
    {
      type: 'note',
      text: "A target that uses a GitLab connection (gap G-A): every read of the target fills its address and a fresh sealed copy of the token from the connection, so creating, saving and testing work as for a target with its own token. Each app made on it still gets a driver with its own sealed copy (promotions call the driver). When the connection's token or address changes, every one of those copies follows it the way a target token rotation does: a driver that still holds the previous token at the previous address gets the new token (and the new address) in one write, then the app's CI settings are pushed again; the PATCH answer lists it per target as `target_sync`. A disabled or deleted connection stops new apps on the target (the Test button says why). The connection is never added to an app's allowed connections."
    },
    {
      type: 'p',
      text: "Test checks, one by one: the token works, the namespace exists and the token user is a Maintainer there (or the namespace is the token user's own), and the template project can be seen. A target cannot be deleted while an app was created on it (`IN_USE`). Saving a target gives every app created on it its CI path and project variables again, one app at a time (the answer says which, and `pending` for any that finish in the background). A new token also replaces the token copy on the driver the Hub made for each of those apps, as long as that driver still held the previous token (`driver_token: updated` in the answer), so promotions of created apps keep working after a rotation."
    },
    { type: 'h3', text: 'Target refusals' },
    {
      type: 'p',
      text: 'Saving a target answers 400 with `{ error, code }`; the text says which setting. Test never refuses: it answers one line per check (`token`, `namespace`, `template`), and a failed token skips the other two.'
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        ['`BAD_KIND`', 'The target kind must be `gitlab`.'],
        ['`BAD_NAME`', 'A target needs a name of at most 200 characters.'],
        [
          '`BAD_CONFIG`',
          'A setting is missing or not valid; the text names it. Unknown keys; an `api` that is not https (http only for localhost) or carries a user, query or fragment; a namespace, template project or pin file that is not a path; a `deploy_host` that is not `host`, `user@host` or `host:port`; a `template_ref` that is not a version tag or a full commit sha; `manager_known_hosts` that are not ssh host-key lines, or that hold no key for the deploy host; a deploy job, proxy network, `edge_address` or `cert_note` that is empty or too long; a `dns_mode` that is not `automatic` or `manual`; a `port` that is not a whole number from 1 to 65535.'
        ],
        [
          '`BAD_WILDCARD`',
          'The wildcard domain must be a DNS name like `apps.example.com`, and an automatic target needs one.'
        ],
        [
          '`BAD_SCHEME`',
          'Plain http is allowed only when the wildcard domain is `localhost` or ends in `.test`.'
        ],
        ['`BAD_SECRET`', 'The token must be text.'],
        ['`SECRET_REQUIRED`', 'The GitLab address or namespace changed: enter the token again.'],
        ['`HUB_NEEDS_ENCRYPTION_KEY`', 'Set `ENCRYPTION_KEY` on the Hub before saving a token.'],
        ['`NOT_FOUND`', '404. No such target.'],
        ['`IN_USE`', '409, on delete. An app was created on this target.'],
        ['`TARGET_MISCONFIGURED`', '409. The target has no GitLab address.'],
        [
          '`FETCH_REDIRECT`',
          'In a Test line: GitLab redirected the call (check the address); the Hub refuses to follow it. Other Test lines: no token saved, the token was refused (wrong, expired or revoked), the token lacks the `api` scope or role, GitLab did not answer, or the saved token cannot be read (check `ENCRYPTION_KEY`).'
        ]
      ]
    },
    { type: 'h2', id: 'hub-create-template', text: 'The deploy repository template' },
    {
      type: 'p',
      text: 'The Hub forks one deploy repository per app from a template that ships in this repository (`deploy/hub-app-template/`). Import it once into GitLab, protect its tags, tag a commit `v<major>.<minor>.<patch>` and name the project and tag in the target. Its README is the operator manual; this is the summary.'
    },
    {
      type: 'ul',
      items: [
        "Nothing the app repository changes can decide what runs. At fork the Hub sets the app project's CI configuration path to `ci/deploy.yml@<template_project>:<template_ref>`, so GitLab reads the deploy job from the Hub-owned template at the pinned ref and ignores the app repository's own `.gitlab-ci.yml`. It also sets the project so nobody may set pipeline variables by hand. These are checked again before every deploy and whenever the target changes; a project that does not keep them stops with `CI_CONFIG_REFUSED`.",
        "One deploy key per app. The Hub makes an ed25519 key pair when it creates the repository and pushes the private half once as the project's masked, protected variable `DEPLOY_SSH_KEY`. It is never stored by the Hub. The public half and its fingerprint are what an operator installs on the manager. A key can reach only that app's stacks and hostnames.",
        "The manager runs a forced command. The key may run only `nivaro-hub-deploy`, with three verbs (check who owns a stack, create a secret, deploy a stack) for the exact stack names and hostnames in that app's key file, one proxy network and one image by digest. There is no shell and no Docker socket forwarding.",
        'The image is pinned by digest. The pin file holds the Nivaro version and the image digest; `latest` and a pin without a digest are refused. A move onto the app adds a last line `boot-maintenance=<move id>`, which the deploy job forwards so the app boots in maintenance (see One writer at a time in Moving an environment).'
      ]
    },
    {
      type: 'p',
      text: "What the Hub sets on each app repository. Project variables for every environment (protected): `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` (base64, masked), `HUB_HOST_SUFFIX` (the wildcard domain, only when the target has one) and `HUB_PIN_FILE` when the pin file is not the default. Per environment (scoped to it, masked, protected, each the base64 of its value): `NIVARO_DB_URL_B64`, `NIVARO_HUB_TOKEN_B64`, `NIVARO_SESSION_SECRET_B64`, `NIVARO_ENCRYPTION_KEY_B64`, `NIVARO_OIDC_CLIENT_SECRET_B64`. The deploy turns each into a swarm secret and the app reads it through its `<SETTING>_FILE`, so no value reaches a command line, an environment or a log. On the environment branch the Hub commits `.hub/app.env` with only these settings (never a secret), the version pin and the app's `.gitlab-ci.yml`: `APP_KEY`, `ENV_KEY`, `STACK_NAME`, `APP_HOSTS`, `PUBLIC_URL`, `ADMIN_URL`, `HUB_URL`, `NIVARO_ENVIRONMENT`, `DB_CLIENT`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI`, `PROXY_NETWORK`, `TRUST_PROXY`, `TRAEFIK_VERSION` (the target's `traefik_version`, `3` or `2`: the manager reads it to give the stack its one Traefik network label, and it is never passed into the app). The deploy refuses any other key in that file."
    },
    {
      type: 'warn',
      text: 'The session secret and the encryption key are made once and never overwritten, on a retry or any later run. A new session secret signs everyone out; a new encryption key makes every sealed value in the app unreadable.'
    },
    { type: 'h2', id: 'hub-create-host', text: 'Host prerequisites' },
    {
      type: 'ul',
      items: [
        'A swarm manager running Traefik v3 with the swarm provider on the external proxy network. Entry points `websecure` (https) and `web` (http).',
        'On an automatic target the wildcard DNS record must already point at the edge that reaches Traefik: the Hub waits for the name to resolve but never makes DNS records.',
        "The wildcard certificate must be Traefik's default certificate. The app's router asks for TLS with no certificate resolver, so Traefik answers every name with its default certificate. With manual names, the same holds for the names a person adds.",
        'On the manager, once per template major: the `nivaro-hub-deploy` wrapper, its configuration folder and the stack file (see the template README). Per app: its key file and its `authorized_keys` line, which the Hub shows (see "Waiting for the deploy key").',
        "`HUB_IMAGE` on the Hub (the image whose digests it pins) and `image=` in each app's key file on the manager (default `nodeworks/nivaro`) must name the same image: the manager deploys only the image its key file names. If you change `HUB_IMAGE`, change `image=` in every key file.",
        'Created apps run one node: web, worker and Redis share an uploads volume and are placed on manager nodes. Extensions are not part of a created app.'
      ]
    },
    { type: 'h2', id: 'hub-create-form', text: 'What you enter' },
    {
      type: 'table',
      head: ['Field', 'Rule'],
      rows: [
        [
          'App key and name',
          'The key is lower-case letters, digits and single dashes, starting with a letter, no `--` and not ending in `-`. It makes the repository `<key>-deploy`. The name is one line, 200 characters at most.'
        ],
        ['Owners', 'People who may see the app (and act on its creation): they must exist.'],
        [
          'First administrator',
          'An email address, and optionally a first and last name. The new app is told to make this person its administrator.'
        ],
        [
          'Target',
          'The target the app is created on. It must be complete (token, namespace, a pinned template ref, host keys that cover the deploy host, a DNS mode, https).'
        ],
        [
          'Version',
          '`x.y.z`. Its image must exist on Docker Hub (`HUB_IMAGE`, default `nodeworks/nivaro`) with a digest. Created apps start with no extensions.'
        ],
        [
          'Sign-in',
          "The issuer (https), client id and client secret of the Microsoft app registration the new app signs people in with. The secret is sealed and goes only to the app. You add each environment's redirect URI (`<base URL>/api/auth/callback`) to the registration yourself; the plan lists them."
        ],
        [
          'Environments',
          'One to six, in promotion order. Each key is a branch name and follows the key rule. The first branches from `main`; each later one is promoted from the one before it. `production` gets the host `<app>`, any other `<app>--<env>`, under the wildcard domain. On a manual target you type each hostname; on an automatic target you may type one directly under the wildcard.'
        ],
        [
          'Database, per environment',
          'A server (the Hub makes the database on an automatic server, or asks a DBA on a manual one) with an optional database and login name, or an existing ready database not used by another environment.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Plan (a read that writes nothing) shows, per environment, the hostname, base URL, the ticket text for a manual name, the redirect URI, the branch, the swarm stack name (`<app>--<env>`, shortened with a hash past 40 characters), the database and, for a DBA, the checklist, and lists every problem at once. Create plans again inside a lock that only one creation at a time holds, so two creations never take the same key, hostname or stack name. It writes the app, owners, environments, database records and one creation per environment in one transaction, and answers 202.'
    },
    { type: 'h2', id: 'hub-create-steps', text: 'The steps' },
    {
      type: 'p',
      text: "Each environment is walked through the same steps in the background, in position order. Every step can be repeated safely, so Retry starts again at the first unfinished step and never plans again. A creation holds the environment's promotion lock, so a promotion and a creation never run on one environment together. These are a GitLab creation's steps; Docker and shared creations walk their own (next section)."
    },
    {
      type: 'table',
      head: ['Step', 'What it does'],
      rows: [
        [
          '`database`',
          "Makes the database on an automatic server (see Hub databases), or waits for the DBA's connection, or uses the existing ready one."
        ],
        [
          '`repository`',
          "Forks the template into `<namespace>/<app>-deploy` (once per app, however many environments), sets the CI path and locks pipeline variables, makes and pushes the app's deploy key, and records a GitLab driver for it. A project already at the path is adopted only if it is the one this app recorded, or its description carries this app's own mark and it was created by the target's token user; otherwise the step stops with `PROJECT_EXISTS`."
        ],
        ['`variables`', "Sets the project variables and this environment's five secret variables."],
        [
          '`config`',
          'Protects and creates the environment branch, commits `.hub/app.env`, the pin and `.gitlab-ci.yml` (subject exactly `nivaro <version>`, so a later promotion finds it as its source commit; `hub: create <app>/<env>` is in the body), and gives the environment its placement and an `api` component whose check address is `<base URL>/api/version`, so promotions and rollbacks work afterwards.'
        ],
        [
          '`deploy`',
          "Waits for the operator to install the app's key, then runs the deploy job once and waits for it (up to 60 minutes)."
        ],
        [
          '`name`',
          'Waits until the hostname resolves and `<base URL>/api/version` answers the version being created. Automatic names: 20 looks, 15 seconds apart. Manual names: waits for as long as it takes.'
        ],
        ['`link`', 'Waits until the app answers the Hub link (10 looks, 15 seconds apart).'],
        [
          '`admin`',
          'Asks the app, over the Hub link, to make the first administrator (up to 20 tries 15 seconds apart for "not ready yet" answers).'
        ],
        [
          '`template`',
          'Installs the template picked on Create app (an App Blueprint from the Templates tab) over the Hub link; with none picked it is done at once. See App templates.'
        ]
      ]
    },
    {
      type: 'p',
      text: "The environment is `provisioning` while it is created, `waiting_for_name` while a hand-made name is awaited, and becomes `active` when every step is done. A creation is `queued`, `running`, `waiting`, `done`, `failed`, `interrupted` or `cancelled`. Progress, the log, the made repository, driver, placement and database, the ticket, the checklist and the manager lines are on the environment's creation panel; none of them contains a secret."
    },
    {
      type: 'h2',
      id: 'hub-create-docker',
      text: 'Creating on Docker or on a shared deployment'
    },
    {
      type: 'p',
      text: 'Send `target: { kind: "docker", driver_id, stack }` or `target: { kind: "shared", shared_id, pool_max? }` instead of `target_id` (which stays the GitLab form; `target: { kind: "gitlab", id }` is the same). Everything else on the form is the same: key, name, owners, first administrator, version, sign-in, environments and their databases (the existing create and adopt database rules).'
    },
    { type: 'h3', id: 'hub-create-docker-stack', text: 'Docker: the Hub agent deploys the stack' },
    {
      type: 'table',
      head: ['Field', 'Rule'],
      rows: [
        [
          '`driver_id`',
          'A Docker driver with an agent token. Its DNS mode names the environments as a GitLab target does: `production` gets `<app>.<wildcard>`, others `<app>--<env>.<wildcard>`; with manual DNS you type each hostname and the creation shows the ticket (pointing at the driver’s edge target).'
        ],
        [
          '`stack.size`, `stack.redis`',
          '`small` (default), `medium` or `large`; `bundled` (default) or `external` (then `REDIS_URL` as a setting or secret).'
        ],
        [
          '`stack.settings`, `stack.secrets`',
          'Plain settings and secrets, judged as a Stack panel save is: keys Nivaro reads or under the agent’s `HUB_AGENT_ENV_PREFIXES`, credentials only as secrets. Sign-in (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI`, the secret `OIDC_CLIENT_SECRET`) comes from the form and the database from its record, so those keys and every `DB_*` are refused (`RESERVED_SETTING`). `SESSION_SECRET` and `ENCRYPTION_KEY` are generated and sealed for each environment; enter `ENCRYPTION_KEY` only for an existing database an earlier install sealed with it (the plan warns when you do not).'
        ],
        [
          '`stack.extension_pins`',
          '`{ id: "<repo>@sha256:<64 hex>" }`, up to 20. The images must be in the agent’s `HUB_AGENT_IMAGES`. The app’s extensions are these ids. (`extensions` itself is refused on Docker: `EXTENSIONS_UNSUPPORTED`.)'
        ],
        [
          '`environments[].publish_port`',
          'Only on an agent with the published-port edge: one port per environment, inside `HUB_AGENT_PUBLISH_PORTS`.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'The plan asks the agent (`GET /v1/health`, and each planned stack name) and refuses, before anything is written, with a code per limit: `AGENT_UNREACHABLE`, `AGENT_REFUSED`, `AGENT_INCOMPATIBLE`; `IMAGE_NOT_ALLOWED` (the Hub image is not in `HUB_AGENT_IMAGES`); `EXTENSION_NOT_ALLOWED` (an extension image is not); `HOSTNAME_NOT_ALLOWED` (a name outside the wildcard or the agent’s `HUB_AGENT_HOST_SUFFIXES`); `SETTING_INVALID` (a key outside the env allow-list), `SECRET_IN_SETTINGS`, `RESERVED_SETTING`, `BAD_VALUE`, `BAD_SIZE`, `BAD_REDIS`, `BAD_EXTENSION_PIN`; `REDIS_NOT_OFFERED` (bundled Redis but no `HUB_AGENT_REDIS_IMAGE`); `STACK_SETTINGS_MISSING` (external Redis without `REDIS_URL`); `PUBLISH_PORT_NOT_ALLOWED`, `BAD_PUBLISH_PORT`; `TEMPLATE_NONE` (no stack template for the version); `STACK_EXISTS` (the swarm already runs a stack of that name) and `STACK_NAME_TAKEN` (another placement of the driver deploys it). It warns when the swarm has several nodes and the agent keeps volumes per node.'
    },
    {
      type: 'table',
      head: ['Step', 'What it does'],
      rows: [
        ['`database`', 'As on GitLab.'],
        [
          '`stack`',
          'Gives the environment a dedicated placement on the driver (stack `<app>--<env>`) and its one `stack` component, then saves its stack settings: what you entered, sign-in, the extension pins, and a generated `SESSION_SECRET` and `ENCRYPTION_KEY`, all sealed. A retry keeps the generated keys.'
        ],
        [
          '`deploy`',
          'The phase-4 agent deploy: reads the agent’s limits again, renders the spec, applies it and waits for swarm (up to 30 minutes), then verifies as a promotion does (the version served twice, the preflight not failing; with manual DNS a name that is not there yet makes the environment wait for it). A cancel or a lost lock stops it before the apply, with nothing deployed. It is recorded as a promote deploy of the environment, so its history, Restart, Apply now and later promotions know what the stack runs. While a creation is open, promotions, Apply now and Restart of its environments are refused (`CREATION_OPEN`).'
        ],
        [
          '`name`, `link`, `admin`',
          'As on GitLab: the name serves the version, the Hub link answers, the first administrator is made over the Hub link.'
        ]
      ]
    },
    { type: 'h3', id: 'hub-create-shared', text: 'Shared: placed on a shared deployment' },
    {
      type: 'p',
      text: 'Each environment is placed on the deployment with place-shared, as a creation step. The version is the deployment’s (leave it empty; another one is `VERSION_NOT_SHARED`), no image is looked up, and sign-in is optional (the app signs in with the deployment’s own app registration; add each redirect URI there). `extensions` lists ids the deployment loads (`EXTENSION_NOT_ALLOWED` otherwise). With a host pattern the names are made under it; without one you type each name. On a Docker deployment a typed name must be under the pattern or already routed (`NAME_NOT_ROUTED`). The plan also refuses `SHARED_RETIRED`, `SHARED_BUSY`, `NOT_DEPLOYED`, `POOL_BUDGET` (every environment’s `pool_max`, default 5, against what is left of the deployment’s budget), `BAD_POOL`, `POOL_TOO_SMALL`, and `DATABASE_HOLDS_NIVARO` (an existing database that already holds an install moves instead). Steps: `database`, then `place` (the placement, the app’s key, the list, every replica, the schema, the first administrator, `active`; the place-shared run’s own refusals, such as `USE_MOVE` or `APP_KEY_UNKNOWN`, fail the step and Retry places again). The creation gives a shared environment no hub token: the placement issues it when the app serves.'
    },
    { type: 'h2', id: 'hub-create-waits', text: 'Waits' },
    {
      type: 'table',
      head: ['Waiting for', 'Why', 'How it ends'],
      rows: [
        [
          '`database`',
          'A manual server: a DBA must make the database and the connection must be entered.',
          'The connection is saved and checks empty (or Check now says so). The Hub also looks again every 5 minutes.'
        ],
        [
          '`operator`',
          "The app's deploy key is not installed on the swarm manager yet.",
          'Press Installed (below). There is no timeout and no automatic deploy.'
        ],
        [
          '`name`',
          'A manual target: a person must make the DNS name and the certificate.',
          'The name resolves and serves the version. The Hub looks again every 5 minutes and on Check now. There is no timeout.'
        ]
      ]
    },
    { type: 'h3', id: 'hub-create-waits-operator', text: 'Waiting for the deploy key' },
    {
      type: 'p',
      text: "After the repository step the creation shows what the operator installs on the manager: the `authorized_keys` line for the app's key (a forced command, `restrict`) and the text of `/etc/nivaro-hub-deploy/keys/<app>.conf` with the exact `stack=` and `host=` lines of all the app's environments, plus the network and image. Install both, then press Installed. The Hub then runs the deploy once for every environment of that app that was waiting. If the manager refuses the key (not installed, or the stack is already bound to another key) the job exits with code 77 after printing the single line `NIVARO_HUB_KEY_NOT_INSTALLED`; the Hub reads only that line and goes back to waiting, with the press spent. Every other deploy failure fails the step (`DEPLOY_FAILED`); Retry runs the job again. Installed is allowed to the app's owners too. The config push already starts the deploy job in GitLab, before anyone could install the key: that first pipeline of each environment fails with exit code 77 (and GitLab may mail its failure). That is expected; the Hub reruns the job after Installed."
    },
    { type: 'h3', id: 'hub-create-waits-name', text: 'Manual names: the ticket' },
    {
      type: 'p',
      text: "On a manual target the creation shows a ready-to-paste request: create the DNS name, pointing at the edge address of the target (or the edge that serves the swarm), with a certificate that covers it, routed to the swarm's Traefik by name; plus the target's certificate note. Hand it to whoever makes names. Check now looks at once: whether the name resolves, and whether it serves the version. The name check sends no credential, follows no redirect and is bounded to a few seconds."
    },
    { type: 'h2', id: 'hub-create-admin', text: 'The first administrator' },
    {
      type: 'p',
      text: "An app made by the Hub has `HUB_TOKEN` set, which mounts `POST /api/hub-link/first-admin` on it (never in cloud mode, and not at all without a hub token). The Hub calls it with the app's hub token as the bearer. It works only while the app has no active administrator:"
    },
    {
      type: 'ul',
      items: [
        'No user has the email: one is created, in the oldest role with admin access, active, with no external id (the first Microsoft sign-in links it by email).',
        'A fresh app has no roles at all (migrations seed none): the call first makes the `Administrator` role (admin and app access, as cloud provisioning does), in the same transaction as the person. A refused call writes neither. An app that has roles but none with admin access answers 409 `NO_ADMIN_ROLE` and nothing is written.',
        'A person already has the email: they are moved to that role (`created: false`). A person not yet started (draft, invited, pending, unverified) is made active; one disabled on purpose is refused.',
        'Once an administrator exists every call answers 409 `HAS_ADMIN` and writes nothing: the Hub counts that as done.',
        'Exactly one call wins, however many race. The call is a write, so the maintenance freeze applies. It adds an activity row and a security alert in the app.'
      ]
    },
    { type: 'h2', id: 'hub-create-control', text: 'Retry, check, cancel and delete' },
    {
      type: 'ul',
      items: [
        'Retry (administrators): a failed, interrupted or cancelled creation starts again at its first unfinished step.',
        "Check now (administrators and the app's owners): looks at the waited thing once. If it is there the creation continues. If a promotion holds the environment the creation stays waiting, with a note, and continues when the environment is free.",
        'Installed: see "Waiting for the deploy key".',
        'Cancel (administrators): a waiting or queued creation stops at once; a running one stops at its next step boundary.',
        'A creation whose Hub stopped mid-step becomes `interrupted` once its heartbeat is stale (2 minutes): when a Hub starts (and once more about 2.5 minutes after the start, for a run killed just before), when its creation panel is read or its environment is deleted (even with `CRON_TICKS=off`), and at the latest with the 5-minute job. Its job run is closed as failed at the same time, so the Jobs tray stops showing it running. Retry continues it (it waits while the lock of the stopped run lives on, up to 5 minutes). The 5-minute job `hub-creation-waits` also starts waiting creations whose database or name is ready, and creations that found their environment busy.',
        'Only one creation step runs per environment, even if Redis loses the lock: a running creation also writes a heartbeat every minute, and while it is fresh (2 minutes) nothing takes the creation over or marks it interrupted. Retry, the 5-minute job and a delete of the environment leave it alone (the delete answers `CREATION_RUNNING`). A running creation that finds its own lock gone stops its current wait at once and becomes `interrupted`; Retry continues it.'
      ]
    },
    {
      type: 'warn',
      text: "Deleting an environment or an app in the Hub removes only the Hub's records (and the creation rows, the environment's stack settings with their sealed secrets, its sign-in client and switcher rows, and its dedicated placement). It does not touch anything it made outside the Hub. Left behind: the GitLab deploy repository and its branches and variables, the GitLab driver, the database and login (the database row stays on the Databases tab, now attached to nothing: detach it, or detach and drop it there), the swarm stack and its secrets on the manager, the app's key file and `authorized_keys` line on the manager, the DNS name and certificate, and the redirect URI in the Microsoft app registration. Deleting is refused while something holds the environment, naming it: `CREATION_RUNNING` (a creation step), `PROMOTION_RUNNING` (a promotion or Apply now) or `STACK_BUSY` (a stack restart or removal). The same names answer a promotion start or a stack action refused by another holder."
    },
    { type: 'h2', id: 'hub-create-routes', text: 'Routes' },
    {
      type: 'p',
      text: 'Under `/api/hub`, hub mode only. Administrators unless stated; an app owner reaches only their own environments (anything else is 404).'
    },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        [
          '`GET/POST /targets`, `PATCH/DELETE /targets/:id`, `POST /targets/:id/test`',
          'Targets. The token is the mask. PATCH answers `sync` (one result per app made on the target: `ok`, `code`, `pending`, and `driver_token: updated` when a new token reached its driver) or `sync_error: SYNC_READ_FAILED`; the target is saved either way.'
        ],
        ['`POST /apps/create/plan`', 'The plan with every blocker. Read only.'],
        [
          '`POST /apps/create`',
          'Start. 202 `{ data: { app_id, environments } }`, or 409 with `blockers` and the first blocker as `code`.'
        ],
        [
          '`GET /environments/:envId/creation`',
          "The creation: steps, status, waiting reason, log, ticket, checklist, database, deploy key lines. Administrators and the app's owners."
        ],
        ['`POST /environments/:envId/creation/retry`', 'Retry.'],
        ['`POST /environments/:envId/creation/check`', 'Check now (administrators and owners).'],
        [
          '`POST /environments/:envId/creation/installed`',
          'The deploy key is installed (administrators and owners). 202.'
        ],
        [
          '`POST /environments/:envId/creation/cancel`',
          'Cancel. 409 `NOT_RUNNING` unless it is running, waiting or queued.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-create-blockers', text: 'Blocker codes' },
    {
      type: 'p',
      text: 'Plan and Create list every blocker at once; fix them all and plan again. A blocker with an `env` belongs to that environment.'
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`BAD_KEY`',
          'The app key is not lower-case letters, digits and single dashes starting with a letter (no `--`).'
        ],
        ['`KEY_TAKEN`', 'An app with that key exists.'],
        ['`BAD_NAME`', 'The app needs a one-line name of at most 200 characters.'],
        ['`BAD_OWNER`', 'Owners must be a list of existing people.'],
        [
          '`BAD_EMAIL`',
          'The first administrator needs an email like ada@example.com; names must be one line.'
        ],
        [
          '`BAD_TARGET`',
          'No target picked, or the target is incomplete (the text says what is missing: token, namespace, template ref, host keys, DNS mode, scheme, wildcard domain).'
        ],
        ['`BAD_VERSION`', 'The version is not `x.y.z`.'],
        [
          '`IMAGE_MISSING`',
          'The image for that version is not on Docker Hub, or Docker Hub did not answer.'
        ],
        [
          '`IMAGE_NO_DIGEST`',
          'Docker Hub lists the version without a digest, which the pin needs.'
        ],
        [
          '`BAD_SIGNIN`',
          'The sign-in issuer must be an https URL, the client id one word, and the client secret present.'
        ],
        ['`EXTENSIONS_UNSUPPORTED`', 'Created apps start with no extensions.'],
        [
          '`NEEDS_ENCRYPTION_KEY`',
          "Set `ENCRYPTION_KEY` on the Hub: it seals the new apps' tokens and connections."
        ],
        ['`NO_ENVIRONMENTS`', 'Add at least one environment.'],
        ['`TOO_MANY_ENVIRONMENTS`', 'At most six environments.'],
        ['`BAD_ENV_KEY`', 'An environment key breaks the key rule.'],
        ['`DUPLICATE_ENV`', 'An environment key is listed twice.'],
        ['`HOSTNAME_REQUIRED`', 'A manual target: enter the hostname for this environment.'],
        [
          '`HOSTNAME_INVALID`',
          'Not a hostname (an IP, one label, bad characters, a label of 64 or more characters, `xn--`, or plain http for a name that is not `localhost` or `.test`).'
        ],
        [
          '`HOSTNAME_OUTSIDE_WILDCARD`',
          'The name must be one label directly under the wildcard (automatic), or end in the wildcard (manual).'
        ],
        [
          '`HOSTNAME_TAKEN`',
          'Another environment, another environment in this request, or the Hub itself already uses that name.'
        ],
        [
          '`STACK_NAME_TAKEN`',
          "The swarm stack name is already another environment's: pick another environment key."
        ],
        [
          '`BAD_SERVER`',
          'No database server picked, or the server is not usable (not provisionable, an automatic server with no login, a bad collation or login host).'
        ],
        ['`DATABASE_NOT_READY`', 'The existing database named does not exist or is not ready.'],
        [
          '`DATABASE_IN_USE`',
          'The existing database already belongs to an environment, or is given to two.'
        ],
        [
          '`DATABASE_NAME_INVALID`',
          'A database or login name is not accepted (see Hub databases).'
        ],
        [
          '`DATABASE_RECORDED`',
          'The Hub already records that database on that server, or two environments get the same database or login.'
        ],
        [
          '`DATABASE_EXISTS`',
          'The automatic server already has a database of that name: pick another name, or adopt it.'
        ],
        [
          '`SERVER_UNREACHABLE`',
          'The automatic server did not answer when the Hub looked for the name.'
        ],
        [
          '`PROJECT_EXISTS`',
          'GitLab already has a project at `<namespace>/<app>-deploy`. The Hub creates the repository itself.'
        ],
        ['`GITLAB_UNREACHABLE`', 'GitLab did not answer when the Hub looked for that project.'],
        [
          '`NO_HUB_URL`',
          'The Hub has no address to give the apps (its one public address: `HUB_URL` when it passes the HUB_URL rule, else the `PUBLIC_URL` origin — the same address its sign-in tokens are issued from), or it is not https (http only for localhost and `.test`), or it is local to the machine while the apps are not.'
        ]
      ]
    },
    { type: 'h3', text: 'Refusals while it runs' },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`CREATION_STARTING`',
          '409. Another app is being created right now (the start lock); try again in a moment.'
        ],
        ['`NOT_FOUND`', '404. No creation for that environment.'],
        [
          '`NOT_RESUMABLE`',
          '409. Retry works on a failed, interrupted or cancelled creation; Check now on a waiting one.'
        ],
        [
          '`ENVIRONMENT_BUSY`',
          '409. A promotion or a creation step holds the environment; try again shortly.'
        ],
        ['`NOT_WAITING_FOR_OPERATOR`', '409. The creation is not waiting for the deploy key.'],
        ['`NOT_RUNNING`', '409. Cancel works on a running, waiting or queued creation.'],
        [
          '`CREATION_RUNNING`',
          '409. A creation step or a promotion holds the environment: wait for it or cancel it before deleting.'
        ],
        ['`TARGET_MISCONFIGURED`', '409. The target has no GitLab address.']
      ]
    },
    { type: 'h3', text: 'Why a step failed' },
    {
      type: 'p',
      text: "A failed step shows `CODE: text` as its note and as the creation's error. Database codes are listed under Hub databases."
    },
    {
      type: 'table',
      head: ['Code', 'Meaning'],
      rows: [
        [
          '`PROJECT_EXISTS`',
          "A GitLab project exists at the path (or the recorded one) and is not this app's deploy repository."
        ],
        [
          '`PROJECT_NOT_OURS`',
          "Only in a target save's `sync` answer for one app: its deploy repository could not be shown to be the one the Hub made (or the record of it is gone), so its CI settings were not touched."
        ],
        [
          '`STEP_FAILED`',
          'A step failed with an error that has no code of its own. See the creation log.'
        ],
        [
          '`REPOSITORY_BUSY`',
          'Another environment of this app held the repository too long; retry.'
        ],
        [
          '`FORK_UNFINISHED`, `IMPORT_FAILED`, `IMPORT_TIMEOUT`',
          'GitLab did not finish copying the template (stopped, failed, or too slow). Retry resumes the same project.'
        ],
        [
          '`GITLAB_REFUSED`, `GITLAB_BAD_ANSWER`, `GITLAB_BAD_NAME`',
          'GitLab refused a call or answered something the Hub cannot use.'
        ],
        [
          '`GITLAB_NO_TOKEN`, `GITLAB_UNAUTHORIZED`, `GITLAB_FORBIDDEN`, `GITLAB_UNREACHABLE`',
          'No token, a refused token (wrong, expired, revoked), a token without the `api` scope or role, or GitLab did not answer.'
        ],
        [
          '`CI_CONFIG_REFUSED`',
          "The deploy repository's CI path or pipeline-variable setting is not what the Hub set, or GitLab (older than 17.1) would not keep it. Nothing deploys from it."
        ],
        ['`VARIABLE_REFUSED`', 'GitLab refused a CI variable.'],
        [
          '`PLAN_MISSING`, `PROJECT_MISSING`, `DRIVER_MISSING`, `DATABASE_MISSING`, `COMMIT_MISSING`, `HUB_TOKEN_MISSING`, `OIDC_SECRET_MISSING`',
          'What an earlier step should have recorded is missing. Retry; start again if it persists.'
        ],
        ['`IMAGE_NO_DIGEST`', 'The image planned for the creation has no digest.'],
        [
          '`DEPLOY_FAILED`',
          'The deploy job did not succeed; its page is linked in the log. The deploy script rolls back.'
        ],
        [
          '`PIPELINE_NOT_CREATED`, `JOB_TIMEOUT`, `JOB_RETRY_REFUSED`, `DEPLOY_JOB_UNEXPECTED`',
          'GitLab never created the pipeline, the job did not finish in 60 minutes, GitLab refused to retry it, or it was in a state the Hub did not expect.'
        ],
        [
          '`NAME_NOT_SERVING`',
          'Automatic names: the hostname never resolved and served the new version within the looks.'
        ],
        ['`LINK_REFUSED`', "The app refused the Hub link: its `HUB_TOKEN` is not the Hub's."],
        ['`LINK_UNREACHABLE`', "The app's Hub link never answered."],
        [
          '`BAD_EMAIL`, `NO_ADMIN_ROLE`, `PERSON_DISABLED`, `AMBIGUOUS_EMAIL`, `FIRST_ADMIN_FAILED`',
          'The app refused the first administrator: the email is not valid; the app has roles but none with admin access (a fresh app with no roles gets the Administrator role instead); the person with that email was disabled on purpose; two people differ only in the case of the email; or the app could not save it.'
        ],
        [
          '`HUB_LINK_REFUSED`, `HUB_LINK_MISSING`, `HUB_LINK_REDIRECT`, `HUB_TOKEN_MISSING`, `BAD_BASE_URL`, `BAD_ANSWER`, `HTTP_<status>`',
          'The first-administrator call was refused (wrong token or too many wrong ones), the app has no hub link route (no `HUB_TOKEN`, or an older app), it redirected, the environment has no hub token, the base URL is not usable, the app answered something unreadable, or it answered another HTTP status.'
        ],
        [
          '`MAINTENANCE`, `TIMEOUT`, `UNREACHABLE`, `HTTP_502`, `HTTP_503`, `HTTP_504`',
          'Not an error yet: the Hub asks again (up to 20 times) before it fails the step. `HUB_LINK_MISSING` is also asked again, but only for the first 4 tries (a just-deployed app may not answer yet); after that it fails the step.'
        ]
      ]
    }
  ]
}

export const hubAwsLocationsDocs: DocSection = {
  id: 'hub-aws-locations',
  label: 'AWS deploy locations',
  content: [
    { type: 'h1', id: 'hub-aws-locations', text: 'AWS deploy locations' },
    {
      type: 'p',
      text: 'Add an AWS location (Hosting → Deploy locations) builds a machine in your AWS account that the Hub can put any number of new apps on. One plan, one approval and one run make the network, the machine, the Hub agent and the Docker deploy location. Nothing is done by hand and the Hub never signs in to the machine over SSH. Create app then lists the location like any other Docker deploy location, and refuses it until its build is ready.'
    },
    { type: 'h2', id: 'hub-aws-locations-makes', text: 'What it makes' },
    {
      type: 'ul',
      items: [
        'A network (or an existing one you pick) with two public subnets in two availability zones, an internet gateway and a route. Every AWS location has two zones, because RDS needs them and so does a load balancer. IPv4 only.',
        'Security groups, always new for the location: one for the machine and one for the agent port.',
        'An EC2 machine (default t3.medium, 40 GB gp3 root disk) running the latest Amazon Linux 2023, looked up when you plan and written into the plan, so a newer image later makes the plan stale like any other change. The type must be a current (Nitro) one: older Xen types such as t2, m4 or c4 are refused when you plan (`INSTANCE_NOT_NITRO`), because the Hub reads the new machine’s console in a way only Nitro types allow.',
        'A fixed (elastic) address for the machine.',
        'Traefik and the Hub agent in a single-node Docker swarm, started by the machine on first boot.',
        'An RDS subnet group, so apps on the location can have their own managed database.',
        'In load balancer mode: an application load balancer, a target group, a listener (443 with the certificate, 80 redirecting to 443) and one wildcard certificate in AWS Certificate Manager, validated in your Route 53 zone. The certificate is asked for with the network, and the build waits up to 30 minutes for AWS to issue it before the 443 listener uses it. If it is still not issued then, the build stops with `CERTIFICATE_NOT_ISSUED` and Retry waits again; if AWS gives up on it, the build stops with `CERTIFICATE_FAILED`.',
        'A Route 53 hosted zone you already manage is required. App names are `<app>.<domain>` records made by Create app.'
      ]
    },
    { type: 'h2', id: 'hub-aws-locations-tls', text: 'The two TLS modes' },
    {
      type: 'table',
      head: ['Mode', 'How names get a certificate', 'Cost'],
      rows: [
        [
          "Let's Encrypt on Traefik",
          "Traefik asks Let's Encrypt for each name itself (over port 80). Ports 80 and 443 on the machine are open to the internet.",
          'No load balancer to pay for: only the machine, its disk and its address.'
        ],
        [
          'ACM and a load balancer',
          'One wildcard certificate (`*.<domain>` and the apex) sits on the load balancer, which ends TLS. The machine takes plain HTTP from the load balancer only, and Traefik trusts forwarded headers only from the load balancer’s own subnets, so apps still see HTTPS (`X-Forwarded-Proto: https`) and nothing else in the network can pass for the load balancer. A name in another domain gets that domain’s own certificate on the same load balancer (next section). A name more than one label under its certificate’s domain is refused when you plan (`NAME_OUTSIDE_LOCATION_CERT`).',
          'The load balancer adds a fixed monthly charge plus usage on top of the machine.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'On either kind of location the location owns TLS. A Create app certificate part or an edge TLS binding is refused there (`TLS_BY_LOCATION`).'
    },
    { type: 'h2', id: 'hub-aws-locations-names', text: 'Full domains and extra names' },
    {
      type: 'p',
      text: 'An app on a location is not limited to `<app>.<domain>`. In Create app (and on an environment’s edit form) the **Main name** may be:'
    },
    {
      type: 'ul',
      items: [
        'any name under the location’s domain, the bare domain itself included (`apps.example.com`);',
        'any name in another **public** Route 53 hosted zone the Hub manages (made or adopted on Shared infra) on the same AWS connection, that zone’s apex included (`nivaro.dev`).'
      ]
    },
    {
      type: 'p',
      text: 'Anything else is refused when you plan (`HOSTNAME_NOT_ALLOWED`), and the message names the zones that would work. **Extra names (redirect to the main name)** takes up to 4 more names under the same rules (`www.nivaro.dev`): each answers a 301 to `https://<main name>`, path and query kept. Sign-in redirect addresses, the base URL and links always use the main name; there is no mode that serves the app on every name.'
    },
    {
      type: 'table',
      head: ['What', 'How the Hub does it'],
      rows: [
        [
          'DNS',
          'Every name gets its own Route 53 record in its own zone, made through the change engine and removed with the app. A zone apex cannot be a CNAME, so it gets an A record to the machine’s elastic IP (Let’s Encrypt mode) or an alias A record to the load balancer (load balancer mode); other names keep the usual record.'
        ],
        [
          'Certificates, Let’s Encrypt mode',
          'Traefik asks Let’s Encrypt for each name, extra names included.'
        ],
        [
          'Certificates, load balancer mode',
          'A name in another domain needs that domain’s certificate on the load balancer: the Hub asks ACM for one (`*.<domain>` and `<domain>`, validated in its zone), waits until AWS issues it (up to 30 minutes, else `CERTIFICATE_NOT_ISSUED`; Retry waits again) and adds it to the HTTPS listener as an extra certificate. It is a shared part of the location: made once per domain, re-used by later apps, shown on the location’s page with its cost (public ACM certificates are free), made by Hub administrators only (`SHARED_ADMIN_ONLY`, said when you plan), never deleted while an app on the location uses a name in that domain (`SHARED_IN_USE`) and removed with the location.'
        ],
        [
          'The agent',
          'Redirects and names outside the agent’s own domain need Hub agent 0.2.7 (`AGENT_TOO_OLD` on an older one: use Update agent on the location’s page). Before it deploys, the Hub sends the agent the exact list of zones it may route (`PUT /v1/self/zones`, only on a machine the Hub built): the zones the names of every live environment on the location use (base address, hostnames and extra names; the bare domain, each other zone; retired environments left out), replacing the agent’s list, so a zone nobody uses any more is taken away. If that list cannot be made whole (a read fails, a name sits in no zone the Hub manages, or it would pass 20 zones) nothing is sent; the deploy still goes on when the agent already routes every name of this app, and stops with `ZONES_UNKNOWN` (or `ZONES_TOO_MANY`) only when it does not. Create app and the edit form count zones the same way and refuse a 21st (`ZONES_TOO_MANY`). The agent never takes a shared-hosting or public-suffix-like zone (`amazonaws.com`, `cloudfront.net`, `co.uk` and similar). A single name under the location’s domain still works on 0.2.6.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Extra names work on any Docker deploy location with Traefik in front and an https main name on port 443, not only on AWS: there they sit under the driver’s own domain, one label deep. A published-port edge, a stack certificate binding, a GitLab or GitHub target and a shared deployment refuse them (`EXTRA_NAMES_UNSUPPORTED`). Names the edit form changes (the address, hostnames, extra names, a move to another placement; a value sent unchanged is not judged again) are judged like Create app’s (zones, depth, names already in use, the Hub’s own names); clearing extra names always works. Extra names take effect when the stack is applied. Behind a load balancer an edit only takes a name in a domain that already has its certificate: the first name in a new domain goes through Create app, which makes it (`DOMAIN_NEEDS_CERT`). Their DNS records are made by Create app only, so point a later name at the same edge yourself (or add its record on the app’s Resources).'
    },
    { type: 'h2', id: 'hub-aws-locations-exposure', text: 'What is open to the internet' },
    {
      type: 'p',
      text: "Ports 80 and 443 are open to everyone (to the load balancer in load balancer mode, to the machine in Let's Encrypt mode). The plan flags this as open to the internet, so only an administrator can approve the run. Port 22 is never opened. The agent port is open only to the Hub's address (next section)."
    },
    { type: 'h2', id: 'hub-aws-locations-address', text: "The Hub's address" },
    {
      type: 'p',
      text: "The Hub's own outgoing address is detected when you plan (through checkip.amazonaws.com) and filled in for you. You may edit it as a list of CIDRs. The agent port (default 7480) is opened only to that list."
    },
    {
      type: 'warn',
      text: 'Choosing "anywhere" opens the agent port to the world and the plan flags this as open to the internet, so only an administrator can approve the run. Only the agent token and the pinned certificate then guard the agent.'
    },
    {
      type: 'p',
      text: 'On every agent health check the Hub compares its current address with the saved list. If it changed, the location shows a banner "Unreachable — the Hub\'s address changed" with one action that plans the security group update as an ordinary change. It swaps in the Hub\'s new address and keeps any other ranges you added.'
    },
    { type: 'h2', id: 'hub-aws-locations-trust', text: 'How the agent is enrolled and trusted' },
    {
      type: 'ul',
      items: [
        "The Hub makes a one-time enrolment code and puts only its SHA-256 hash in the machine's startup script. Anyone who reads the startup script sees a hash and a public image name, nothing usable.",
        "On first boot the machine makes the agent's own certificate and key (the key never leaves the machine) and prints the certificate fingerprint to the serial console.",
        'The Hub reads that fingerprint from the EC2 console output (an authenticated AWS read, which is why the key needs `ec2:GetConsoleOutput`), checks it against the certificate the agent presents, and pins it. Every later call from the Hub to the agent checks that fingerprint instead of the system trust store.',
        "The agent starts in enrol mode, answering only health and one enrol call. The Hub sends the code and the agent token. The agent checks the hash, saves them, and turns enrolment off for good. A wrong code is refused and counts toward the agent's bad-token limit; a second enrolment is refused.",
        'There is no SSH and no remote-shell access; `ssm:GetParameter` only looks up the latest Amazon Linux image. The fingerprint should not change, even across updates; if it does, the location stops with `AGENT_FINGERPRINT_CHANGED`; the Hub never trusts the new one on its own.'
      ]
    },
    { type: 'h2', id: 'hub-aws-locations-databases', text: 'Databases for apps on the location' },
    { type: 'p', text: 'Create app offers these database choices on an AWS location:' },
    {
      type: 'ul',
      items: [
        "Own RDS per app: Create app makes an RDS instance in the location's network, links it as a database server, and creates the app's database on it. Billed per app.",
        'Shared RDS per location: one RDS instance for the location, built with it (billing from day one, shown on the plan). Every app gets its own database on it. Removing the location is refused while databases live on it.',
        "Shared Neon database per location: instead of RDS, the build makes one Neon project on a Neon connection you pick, in Neon's region for the location's AWS region (`aws-us-east-1` for `us-east-1`), and links it as the location's database server. Every app gets its own database in it. It needs a Neon connection under Outside accounts; a region Neon does not serve is refused with `NEON_REGION_UNAVAILABLE`, a missing or disabled connection with `NEON_CONNECTION_UNUSABLE`.",
        "On the machine: a PostgreSQL container in the app's stack with a local volume. Costs nothing extra, but there are no managed backups, it is lost with the machine, and moves, backups and refresh are refused for it. Create app and the environment page say so.",
        'An existing database server elsewhere stays allowed. The location may not be able to reach it, so Create app warns and its database check fails clearly if it cannot.'
      ]
    },
    {
      type: 'p',
      text: "Both RDS choices accept connections only from the machine and from the Hub's address, over TLS, and the Hub checks the server certificate in full against AWS's RDS bundle. PostgreSQL is the default engine."
    },
    {
      type: 'p',
      text: "A Neon shared database is reached over the internet with a password over TLS, from the machine and the Hub alike. The Hub signs in with the project's owner login and checks Neon's certificate in full against the public roots, so it needs no certificate bundle and no address rule; the plan lists it as open to the internet. The server record uses Neon's pooled address, as a linked Neon branch does."
    },
    {
      type: 'warn',
      text: 'The RDS choices need AWS\'s RDS certificate bundle on the Hub. Download it from the AWS RDS documentation ("Using SSL/TLS to encrypt a connection") and set `HUB_RDS_CA_FILE` to the file. Without it the RDS choices are refused with `RDS_CA_MISSING`.'
    },
    { type: 'h2', id: 'hub-aws-locations-update', text: 'Keeping the machine current' },
    {
      type: 'p',
      text: 'The location page shows the agent and Traefik versions beside the newest this Hub knows. Update agent and Update Traefik plan the change (version before and after, a short agent restart; apps keep serving through Traefik except during a Traefik update), run it, wait for the agent to report the new version with the same fingerprint, and record it in the Hub audit. Updates only accept digest-pinned images from a short allow-list set on the machine, and swarm rolls back an agent that does not come up healthy. An `AGENT_TOO_OLD` refusal on an AWS location points at this action.'
    },
    {
      type: 'note',
      text: 'The operating system installs security updates by itself: dnf follows the newest Amazon Linux 2023 release (otherwise Amazon Linux 2023 stays on the release of its image, which gets no new fixes) and `dnf-automatic` installs the security updates of that release every day. It never reboots by itself; a kernel update waits for a reboot the Hub plans (below).'
    },
    { type: 'h2', id: 'hub-aws-locations-reboot', text: 'Machine updates and reboots' },
    {
      type: 'p',
      text: 'A location built with Hub agent 0.2.8 reports whether its machine needs a reboot. The location page’s Machine updates card says "Reboot needed since …" with the running and the next kernel, keeps the location’s maintenance window and its automatic reboot switch, and plans a reboot. The machine is asked every 15 minutes (job `hub-location-reboot`) and on Check now.'
    },
    {
      type: 'ul',
      items: [
        'How the machine is asked: two small fixed units the boot script installs on the host. A timer writes the reboot status into a folder the agent reads (`dnf needs-restarting -r`, the kernels, since when); a path unit reboots the machine once when the agent writes a request that names the current boot. The agent never runs anything on the host and gets no new access to Docker.',
        'The plan lists the apps and environments on the machine (its own stacks and shared deployments), how many people are told, the expected downtime (about 3 to 5 minutes), the window and its next opening, and the smoke suites that run afterwards.',
        'Window: the location’s own maintenance window when it has one, else the deploy windows of every app on the machine. Outside it only an administrator on their own session can start, with a typed reason (10 to 500 characters); the reason goes into the Hub audit and the app owners are told.',
        'Never during a freeze (`FROZEN`) or an open incident (`INCIDENT_OPEN`) on an app on the machine: neither can be overridden. Never while a deploy, Apply now, move, scale run, app creation or shared upgrade is running there (`RUN_IN_PROGRESS`); and while a reboot runs, those refuse to write to the machine (`LOCATION_REBOOTING`). The agent itself refuses a reboot while it is changing a stack (`AGENT_BUSY`) and never queues one.',
        'The run: tell the owners and Hub administrators, show a maintenance banner on each app, ask the agent to reboot, wait for it to answer with a new boot over the same pinned certificate, wait until every stack runs all its replicas, run the smoke checks, take the banners down. A different certificate suspends the location (`AGENT_FINGERPRINT_CHANGED`). It fails `REBOOT_TIMEOUT` when the machine is not back within 15 minutes, `STACKS_UNHEALTHY` when a stack that was healthy before is not back within 10 minutes (one already degraded before the reboot is not held against it) and `SMOKE_FAILED` when a smoke check fails; the banners come down in every case. When the agent’s answer to the reboot call is lost, the run still waits for a new boot rather than assuming nothing happened.',
        'A reboot whose Hub process stopped mid-run is closed by the next reboot of that location or the 15-minute job: marked interrupted, its banners taken down and the Hub administrators told.',
        'Automatic reboot (off by default) needs the location’s own window: inside it, when the machine says a reboot is needed, nothing refuses it and the machine did not reboot in the last 6 hours, the Hub reboots it without a person. It never starts outside the window.',
        'A location built before agent 0.2.8 has no host units: its Machine updates card says reboots are not available (`HOST_STATUS_UNSUPPORTED`), even after its agent is updated. Replace the location to get them.'
      ]
    },
    { type: 'h2', id: 'hub-aws-locations-remove', text: 'Removing a location' },
    {
      type: 'ul',
      items: [
        'Refused while any app environment or shared deployment uses the location (`LOCATION_IN_USE` lists them), and while a build change is running (`LOCATION_BUSY`: resume or cancel it first). You confirm by typing the location key.',
        'The removal run goes in reverse: the location row, the machine, the address, the load balancer, listener, target group and certificate, the security groups, then network parts the build made. A shared Neon project is deleted on its own Neon connection, with every database in it, once its database server record is gone.',
        'It never deletes what you picked, such as an existing network or the Route 53 zone.',
        'The confirm screen lists every part and its monthly cost, and flags data loss for the machine (uploads and bundled Redis live on it). Each step waits for AWS to confirm the part is really gone before the next starts; the location is removed only when all are. It shows the monthly cost of whatever is left.',
        'A build or removal that stops half way keeps what was made listed with its monthly cost, with Retry and Remove what was made. A build with no progress for 24 hours, or a removal with no progress for 2 hours, is marked stuck; a failed removal alerts straight away. Either raises a Hub alert and an issue.'
      ]
    },
    { type: 'h2', id: 'hub-aws-locations-costs', text: 'Costs' },
    {
      type: 'p',
      text: 'The plan shows a monthly estimate for every part and a total; approval follows the usual rules (an administrator, the auto-approve limit, and an unknown price is never auto-approved). A change in the estimate alone does not make an approved plan stale. The location page shows its run-rate from the Hub cost feed.'
    },
    { type: 'h2', id: 'hub-aws-locations-key', text: 'What the AWS key needs' },
    {
      type: 'p',
      text: 'Beyond the existing AWS connection, the key needs `ssm:GetParameter` (the latest Amazon Linux image) and `ec2:GetConsoleOutput` (the agent fingerprint), plus create, describe and delete on EC2 (network, security groups, instance, address), ELB (load balancer mode), ACM (load balancer mode), RDS (subnet group, instances) and Route 53 (records in the zone).'
    },
    { type: 'h2', id: 'hub-aws-locations-limits', text: 'Limits' },
    {
      type: 'ul',
      items: [
        'Single node: one machine, no autoscaling, no spot instances.',
        'No EBS backups or snapshots of the machine. Uploads and bundled Redis live on it; the Hub backup features (off by default) cover app databases on RDS or elsewhere; they are refused for the on-the-machine database.',
        'Reboots are planned by the Hub (Machine updates); there is no live patching, and the apps on the machine are down while it restarts.',
        'IPv4 only.',
        'Docker on the machine keeps 100.64.0.0/15 for its own networks (swarm overlays in 100.64.0.0/16, bridges in 100.65.0.0/16), so no app container ever holds an address in your network or one Traefik trusts. A network, or a load balancer subnet, that overlaps it is refused when you plan (`ADDRESS_POOL_OVERLAP`).',
        'Private app images come through the driver’s Private registries (Docker driver and Hub agent → Private registries): the credentials stay sealed on the Hub and reach the machine only with the deploy that pulls. No company CA bundle is installed for the apps (an app cannot verify a service whose certificate a company CA signs).',
        'One wildcard certificate per domain on the load balancer: the location’s own, plus one per other domain its apps use (full domains). ALB takes up to 25 certificates per listener.',
        'Only machines the Hub made can be a location; enrolling an existing EC2 machine is not offered.',
        'A location key is never reused, even after its location is removed: the plan refuses it (`KEY_TAKEN`) and says a removed location used it.',
        'The location’s agent, Traefik, Redis and PostgreSQL images are pinned by digest in each Hub release. A release whose pins are not published yet still plans and prices a location, so you can see what it would cost, but refuses to start it and refuses an agent update (`IMAGES_NOT_RELEASED`), so nothing is made that could not start.',
        'Each Hub that uses one AWS account needs its own `ENCRYPTION_KEY`: the Hub tags its AWS parts with an identity derived from that key, and acts only on parts that carry its own.'
      ]
    }
  ]
}
