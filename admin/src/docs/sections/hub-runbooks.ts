import type { DocSection } from '../types.js'

export const hubRunbooksDocs: DocSection = {
  id: 'hub-runbooks',
  label: 'Hub runbooks and the incident copilot',
  content: [
    { type: 'h1', id: 'hub-runbooks', text: 'Hub runbooks and the incident copilot' },
    {
      type: 'p',
      text: 'A runbook is a named button for an operations task — “Restart the stack and check it”, “Roll back and check”, “Scale web” — made of steps the Hub already does from its own buttons. During an incident the Likely cause panel lists what changed just before it started, with the evidence, and can fill in the runbook that would undo it. Screens: Code and deploys → Runbooks (`/hub/runbooks`) and the Likely cause and Runbooks cards on each incident (`/hub/incidents`). Hub mode only (HUB=on).'
    },
    { type: 'h2', id: 'hub-runbooks-steps', text: 'What a step can do' },
    {
      type: 'p',
      text: 'Only these actions, never a shell command or SQL. Each runs through its own Hub route as the person who starts the runbook, so the same rules apply as when they press that button: who may do it, freeze windows, deploy windows, an open move, a creation still running, pre-deploy checklists, an archived app, and the action’s own audit entry.'
    },
    {
      type: 'table',
      head: ['Action', 'Who', 'What it does'],
      rows: [
        ['Restart the stack', 'owners, admins', 'Same version, same settings (Docker stacks)'],
        [
          'Apply now',
          'owners, admins',
          'Saved settings and pins, same version; waits for the deploy'
        ],
        [
          'Roll back',
          'owners, admins',
          'To a version, or “previous” (turned into a real version when you plan); waits for the deploy'
        ],
        ['Scale a role', 'admins', 'Sets one role’s replicas; waits for the scaling'],
        [
          'Freeze deploys',
          'admins',
          'From an incident: its freeze. Otherwise a freeze of the app for N hours (rollbacks stay allowed)'
        ],
        ['Lift the incident freeze', 'admins', 'From an incident only'],
        ['Show / remove the status banner', 'admins', 'From an incident only; plain text'],
        [
          'Run the smoke checks',
          'admins',
          'Waits for the result; failed checks fail the step. In the built-ins it is skipped for owners and on-call'
        ],
        ['Rotate the hub token', 'admins', 'The helper on Secrets; waits for the stack apply'],
        [
          'Clear the app’s caches',
          'owners, admins',
          'Every process drops its cached configuration (app 0.3.226 or later)'
        ],
        ['Resume the interrupted data run', 'admins', 'The environment’s interrupted refresh'],
        ['Wait', 'anyone who may run it', '1 to 30 minutes between two steps']
      ]
    },
    {
      type: 'p',
      text: 'A step that fails stops the runbook (the steps after it are skipped) unless the runbook says that step may fail and go on.'
    },
    { type: 'h2', id: 'hub-runbooks-run', text: 'Running one' },
    {
      type: 'ul',
      items: [
        'Pick the app, the environment and the runbook (on an incident: the incident’s environment, or pick another of the app’s). Fill in its values.',
        'Plan: the Hub shows every step in plain words with every value filled in (“Roll production back to 0.3.224”), marks the steps you may not run, and lists what stops it (a cooldown, another runbook running on that environment, a step that needs an incident).',
        'Type the environment key and press Start. Each step runs as you, one after the other; the run page shows each one as it happens. Started from an incident, every step also lands on the incident timeline.',
        'Cancel stops before the next step. A deploy or scaling a step already started goes on by itself.',
        'If the Hub restarts in the middle, the run shows Interrupted within a few minutes. A failed or interrupted run can be resumed for two hours, then only closed. Resume first plans the steps left again, as you, against the runbook as it is now (an edited runbook is refused: start it again) and with every check a start has — switched off, the cooldown and hourly cap (a resume counts as a start), steps you may not run. You type the key for exactly that plan. A runbook with approval asks for a fresh approval to resume. Close (Cancel) ends a failed run for good; its error stays on the record.',
        'A step whose route answers that your sign-in ended stops the run at once; sign in, then resume or close it.'
      ]
    },
    { type: 'h2', id: 'hub-runbooks-who', text: 'Who may run it, approval and limits' },
    {
      type: 'ul',
      items: [
        'Each runbook names who may run it: administrators, the app’s owners and/or the person on call for the app right now (rota and overrides). That only decides who sees the button — every step still needs its own permission, so an owner cannot run a runbook with a scaling step, and the plan says so before anything starts.',
        'Approval (optional): the person who asks plans it and sends it for approval. Someone else who may run every step approves that exact plan; then the person who asked starts it within an hour. If anything changed meanwhile (a new version, the runbook edited) the start is refused and they ask again. Approving never lends permissions.',
        'Cooldown and hourly cap per runbook per environment (default 5 minutes between starts, at most 6 an hour), resumes included. One runbook at a time per environment, and one open request for approval per runbook and environment. A request nobody approves lapses after 24 hours; an approval not used within an hour lapses; and an approval no longer counts once its approver may no longer run the runbook.',
        'A step only administrators may do (the smoke checks) can be marked “skip for someone who may not run it”: an owner or on-call person runs the rest and the plan says that step is skipped for them. The built-ins that end with smoke checks are marked so. The Likely cause panel suggests a runbook only to someone who may run it.'
      ]
    },
    { type: 'h2', id: 'hub-runbooks-library', text: 'Built-in and defined runbooks' },
    {
      type: 'p',
      text: 'Built in, on every app: Restart the stack (restart, wait a minute, smoke checks), Roll back and check, Apply the saved settings again (the smoke checks in these three are skipped for owners and on-call), Scale web, Clear cached configuration, Run the smoke checks, Contain: freeze and tell people (from an incident), Resume the interrupted refresh. They are read-only; an administrator copies one to change it. Administrators define their own on the Runbooks page: for every app or one app, up to 8 typed parameters (whole number with a range, text, one of a list, version) and up to 12 steps, each value fixed or taken from a parameter.'
    },
    { type: 'h2', id: 'hub-runbooks-copilot', text: 'Likely cause' },
    {
      type: 'p',
      text: 'Each incident lists what changed in the six hours before it opened (and the ten minutes after), read from the Hub’s own records: deploys and rollbacks, shared deployment upgrades, configuration promotions, moves, scaling, outside resource changes and drift, certificate and DNS trouble, outside connections failing their checks, new error groups, unusual load and failed smoke checks. Each gets a score from 0 to 100 that is worked out the same way every time:'
    },
    {
      type: 'ul',
      items: [
        'what it is (a deploy counts most, then a shared upgrade, a configuration promotion or a move, …);',
        'how close in time — full weight within 15 minutes of the incident opening, falling to a fifth at six hours;',
        'how close in place — the incident’s environment, the shared deployment it runs on, a connection the app uses, another environment of the same app;',
        'whether it failed (counts a fifth more), and for new errors how many people they reached.'
      ]
    },
    {
      type: 'p',
      text: 'Each one shows its evidence and, where one fits, a suggestion: “Roll back production to 0.3.224” fills in the Roll back and check runbook below; others open the page to look at. Nothing starts until a person plans it, types the key and presses Start.'
    },
    {
      type: 'p',
      text: '“Explain with AI” (optional, your own session only) writes a short summary of the same list through the Hub’s AI settings, labelled as AI. It reads only the list — it has no tools and cannot do anything — and uses your AI allowance like Ask the Hub. With AI off, the list stands on its own.'
    },
    { type: 'h2', id: 'hub-runbooks-ops', text: 'For operators' },
    {
      type: 'ul',
      items: [
        'Tables (migration 594): nivaro_hub_runbooks (defined runbooks) and nivaro_hub_runbook_runs (every run: the plan and its hash, approval, each step’s result, heartbeat). A run never stores a credential: the person’s session lives only in the running process. Never promoted between environments.',
        'Audit: hub-runbook-start, -step (one per step), -end, -approval-request, -approve, -decline, -cancel, -resume, -create, -update, -delete, hub-caches-clear and hub-incident-copilot; each step’s own action writes its usual entry too.',
        'Lock: one live run per environment (Redis nvr:hub:runbook:<environment id>, renewed every 30 s). A run that loses it stops before its next step and fails with LOCK_LOST.',
        'Clear the app’s caches: at most once a minute per environment however it is asked (a runbook, the route, a script), 429 CACHES_RECENTLY_CLEARED; every call, refused or not, is in the audit (Redis nvr:hub:caches-clear:<environment id>).',
        'App side of “Clear the app’s caches”: POST /api/hub-link/caches/clear (bearer HUB_TOKEN) on a dedicated app, POST /api/hub-deployment/apps/:id/caches/clear on a shared deployment. It moves the app’s configuration number and nothing else.',
        'API: every route is in the Hub API reference (group Runbooks; Likely cause under Incidents). Connected apps and assistants may plan but never start, approve or cancel.'
      ]
    }
  ]
}
