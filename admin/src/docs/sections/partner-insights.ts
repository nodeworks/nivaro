import type { DocSection } from '../types.js'

/** Partner insights: telemetry from partner people, the admin Insights tab and Team insights. */
export const partnerInsightsGuide: DocSection = {
  id: 'partner-insights',
  label: 'Partner insights',
  audience: 'admin',
  content: [
    { type: 'h1', id: 'partner-insights', text: 'Partner insights' },
    {
      type: 'p',
      text: 'A partner front end (such as the vendor portal) sends the same telemetry staff apps send — page timings, crash reports, session replays and page views — through its own doorway on the partner host. Every row is stamped with the person and their organisation when it is written, so administrators can see how each organisation uses the portal, and an organisation can see a summary of its own team.'
    },
    { type: 'h2', id: 'partner-insights-collected', text: 'What is collected and where it lands' },
    {
      type: 'table',
      head: ['What', 'Partner route', 'Stored in'],
      rows: [
        ['Page timings (RUM)', '`POST /api/partner/telemetry/rum`', '`nivaro_rum_events`'],
        [
          'Crash reports',
          '`POST /api/partner/telemetry/crash`',
          '`nivaro_issue_occurrences` (grouped into issues like staff crashes)'
        ],
        [
          'Session replay',
          '`GET /api/partner/telemetry/replay/enabled`, `POST …/replay/start`, `…/replay/:id/events`, `…/replay/:id/end`',
          '`nivaro_session_recordings` (app `partner-portal`)'
        ],
        [
          'Page views',
          '`POST /api/partner/telemetry/pageview`, `PATCH …/pageview/:id`',
          '`nivaro_page_views`'
        ],
        [
          'Presence',
          'part of partner chat (`/api/partner/presence/*`)',
          '`nivaro_partner_presence`'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'Migration 607 adds `partner_org_id` to the four telemetry tables. The server sets it from the signed-in partner caller, never from the body. Rows keep the organisation they were written under: a person who later moves organisations leaves their old rows with the old one.',
        'Partner recordings follow the staff rules: the instance’s replay settings, masking, sampling and daily cap, whole sessions across page changes and reloads, and server-started recording after a rage click or dead-click burst (the portal hears a `replay_record` event and asks with `{auto: true}`; the single-use token stays on the server). Those auto recordings need the workspace’s replay at `follow` or `full` (never `errors` or `off`) and count against their own hourly cap, apart from the staff one.',
        'Screen-timing and missed-update beacons are accepted and dropped.',
        'Internal reports (RUM summary, page-view stats, the Overview, Traffic Map page timings, dead-click reports) leave partner rows out. A "Watch session replays" holder who is not an administrator does not list, open or play partner recordings.',
        'The vendor portal shows each person a one-time notice that EFP records presence, messages and sessions; replay starts only after that person dismissed it.'
      ]
    },
    { type: 'h2', id: 'partner-insights-settings', text: 'Workspace telemetry settings' },
    {
      type: 'p',
      text: 'Each partner workspace carries `telemetry` (JSON on `nivaro_partner_workspaces`, read and changed with the workspace through `/api/admin/partner/workspaces/:id`; promoted with the workspace). Missing keys take the defaults.'
    },
    {
      type: 'table',
      head: ['Key', 'Values', 'Default'],
      rows: [
        ['`rum`, `crash`, `pageviews`', 'true / false (off = accepted and dropped)', 'true'],
        [
          '`replay`',
          '`follow` (the instance’s own replay settings) · `off` · `errors` (clips around errors only) · `full`',
          '`follow`'
        ],
        [
          '`insights_audience`',
          '`org_admins` (an organisation’s admins only) · `members` (every member)',
          '`org_admins`'
        ]
      ]
    },
    { type: 'h2', id: 'partner-insights-who', text: 'Who sees what' },
    {
      type: 'table',
      head: ['Who', 'Where', 'What'],
      rows: [
        [
          'Administrators',
          'Workspaces → a partner workspace → Insights tab (`/workspaces/:id/partner/insights`); Traffic Map "Partner portals" lens',
          'Every organisation: traffic, people online, trail per person, sessions with replay, crashes, the organisation view.'
        ],
        [
          'An organisation’s admins (or every member when `insights_audience` is `members`)',
          'Team insights in the partner front end (`GET /api/partner/insights?days=7|30`; `/me` answers `insights`)',
          'Their own organisation only: people and their sessions, activity by action and day (actions of their own people only), page speed (p75 and slowest screens), crashes their team hit, and extension figures. Never replays.'
        ],
        ['Other partner people', '—', 'Nothing: NOT_ALLOWED.']
      ]
    },
    {
      type: 'note',
      text: 'A crash group can span organisations, so its title (the first reporter’s text) shows to an organisation only when one of its own people raised it under that organisation; otherwise "Something went wrong on this screen."'
    },
    {
      type: 'note',
      text: 'Last active is the newest thing the person did under this organisation in the last 90 days (partner activity, sign-ins included). Their online heartbeat never counts: it is one row per person and follows them between organisations, so someone who moved here shows "Not yet" (or their last action here) until they act in this one.'
    },
    { type: 'h2', id: 'partner-insights-retention', text: 'Retention' },
    {
      type: 'p',
      text: 'Partner rows live in the same stores as staff telemetry and follow their retention settings (RUM, page views, issue occurrences, session recordings). Partner presence is a current-state row per person, not a history.'
    },
    { type: 'h2', id: 'partner-insights-budget', text: 'The telemetry budget' },
    {
      type: 'p',
      text: 'Telemetry has its own per-person budget: 600 calls per 5 minutes (`nvr:partner-telemetry:<tenant>:<user>`). It never spends the shared partner API budget, so a busy recorder never blocks a reply to a bid. Crash reports are frozen during maintenance like every other write.'
    },
    { type: 'h2', id: 'partner-insights-extensions', text: 'Extension figures' },
    {
      type: 'p',
      text: '`ctx.partners.registerInsightMetrics((orgItem, workspace, {from, to}) => rows)` adds figures to an organisation’s Team insights, about that organisation only. Each row is `{key, label, value, unit?}` (unit `count` | `hours` | `percent`). 3 s budget; a throw or a timeout shows nothing; keys are deduped across extensions (first wins), at most 12 rows. Example (EFP): bids worked, replies sent and median hours to reply.'
    },
    {
      type: 'p',
      text: '`ctx.partners.registerTrailLabels({ action: label })` names the extension’s own activity actions on the admin trail. Keys are the actions as the extension logs them (`vendor-portal-view`); a label is what the person did, said after their name, with `{record}` for the record (“opened {record}” reads “Walk NCO opened Vendor bid #2”). At most 100 labels; a second call replaces the first. An action nobody named reads as its own words; the trail never shows a stored code or JSON detail, and folds the activity log’s sign-in into the partner sign-in beside it.'
    },
    { type: 'h2', id: 'partner-insights-api', text: 'API reference' },
    {
      type: 'table',
      head: ['Route', 'Who', 'Answer'],
      rows: [
        [
          '`GET /api/partner/insights?days=7|30`',
          'Partner (audience rule)',
          'The caller’s organisation insights; 403 NOT_ALLOWED outside the audience.'
        ],
        [
          '`GET /api/admin/partner/workspaces/:id/insights?days=1|7|14`',
          'Admin',
          'Workspace summary.'
        ],
        ['`GET …/insights/traffic?minutes=15|60|240`', 'Admin', 'Partner traffic.'],
        [
          '`GET …/insights/trail?org=&user=&before=&limit=`',
          'Admin',
          'What a person or organisation did (≤ 200 per page); `meta.next_before` is where the next page starts, null when nothing is older.'
        ],
        ['`GET …/insights/sessions?org=&user=&days=1|7`', 'Admin', 'Sessions with replay links.'],
        [
          '`GET …/insights/org?org=&days=7|30`',
          'Admin',
          'The same organisation view partners get.'
        ],
        [
          '`GET /api/traffic-map/partner-portal?window=60|300|900`',
          'Admin',
          'Traffic per partner workspace (404 in cloud mode).'
        ]
      ]
    }
  ]
}
