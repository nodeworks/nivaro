import type { DocSection } from '../types.js'

export const hubCodeDocs: DocSection = {
  id: 'hub-code',
  label: 'Hub as code',
  content: [
    { type: 'h1', id: 'hub-code', text: 'Hub as code' },
    {
      type: 'p',
      text: 'Keep the Hub’s own setup in a Git repository: export it, review changes as GitLab merge requests (the Hub comments the plan), and apply a merged change from the Hub. Screen: People and access → Hub as code (`/hub/as-code`), administrators only. Hub mode only (HUB=on).'
    },
    { type: 'h2', id: 'hub-code-files', text: 'What the repository holds' },
    {
      type: 'p',
      text: 'One YAML file per app (`apps/<app>.yaml`: the app, its owners, its environments and everything that belongs to it) and one per Hub-wide kind (`regions.yaml`, `runbooks.yaml`, `deploy-windows.yaml`, `freezes.yaml`). Keys are sorted, so exporting an unchanged Hub twice gives identical files. Things are named, never numbered: app and environment keys, names, region keys, people by email (a person without one as `id:<uuid>`).'
    },
    {
      type: 'table',
      head: ['Kind', 'File', 'From the repository'],
      rows: [
        [
          'App (name, sign-in mode, extensions, owners, owner policy)',
          'apps/<app>.yaml',
          'Applied; delete if allowed'
        ],
        [
          'Environment (address, host names, version pin, production, first placement)',
          'apps/<app>.yaml',
          'Applied; delete if allowed'
        ],
        [
          'Deploy window, freeze',
          'apps/<app>.yaml or the Hub-wide file',
          'Applied; delete if allowed'
        ],
        [
          'Pre-deploy checklist item, automatic rollback rule, smoke checks',
          'apps/<app>.yaml',
          'Applied; delete if allowed'
        ],
        ['On-call rota, cost budget', 'apps/<app>.yaml', 'Applied'],
        ['Region, runbook', 'regions.yaml, runbooks.yaml', 'Applied; delete if allowed'],
        [
          'Deploy locations, outside accounts, resources, status pages, notify routes',
          'read-only/*.yaml',
          'Read-only: shown for review and drift, never changed'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Secrets are never written to the repository. A secret field says `set` or `not set`, and applying never changes it. A file that holds a value there instead is refused (and the value is never repeated in the plan) — remove it from the branch’s history too.'
    },
    { type: 'h2', id: 'hub-code-plan', text: 'The plan' },
    {
      type: 'ul',
      items: [
        'Each object is matched by its name: added, changed (each field before → after), deleted, only in the Hub (left alone) or a read-only difference.',
        'Something in the Hub that is not in the repository is left alone unless an administrator allowed deletes for its kind.',
        'Refused, and nothing is applied until fixed: an unknown file, section or field, a wrong type, a secret value, a person who is not an active Hub account, a Docker host the Hub does not have, a read-only field changed (an archived app or environment), and moving an environment (only its first placement on a Docker host comes from the repository; anything else is a Move in the Hub).',
        'Two things with the same name in the Hub (two windows called “Night”) are exported as “Night” and “Night (2)” and cannot be changed from the repository until one is renamed.'
      ]
    },
    { type: 'h2', id: 'hub-code-apply', text: 'Applying' },
    {
      type: 'p',
      text: 'A merge into the branch is planned at once (webhook) or within ten minutes (the Hub reads the branch head). Hub administrators are told; one of them opens the plan and types the first 7 characters of the commit. The Hub plans again first (409 STALE_PLAN when the Hub changed since), then makes each change through the same route its own page uses, as that person — so freezes, deploy windows, admin-only actions, open moves and running stacks refuse exactly as they would on the page. The first refusal stops the apply there, with the page’s own words; changes already made stay, and the next plan shows what is left. One apply runs at a time.'
    },
    {
      type: 'p',
      text: 'Every apply is in the Hub audit log with its commit (Hub as code: apply started / finished), beside each change’s own entry.'
    },
    { type: 'h2', id: 'hub-code-auto', text: 'Auto-apply' },
    {
      type: 'p',
      text: 'Off by default. An administrator picks the kinds it may change and gives the Hub an API key with the hub:write scope (kept sealed, never shown again); every change still goes through the routes and the credential gate, and the audit names the key. Only changes that cannot loosen a control qualify: a new freeze, a freeze made longer, a region edit. A shorter or moved freeze, any delete, and every change to deploy windows, checklists, runbooks, rollback rules, smoke checks, rotas, budgets, apps and environments always wait for a person — the plan says why.'
    },
    { type: 'h2', id: 'hub-code-setup', text: 'Setting it up' },
    {
      type: 'ul',
      items: [
        'Settings: reach GitLab through a GitLab outside account or a GitLab target (its token is used, never copied), then the project, the branch (default main) and the folder (default hub).',
        'Export to Git: one commit on a new branch hub/export-<time> and a merge request; straight to the branch when the repository is empty. Nothing changed = no commit.',
        'GitLab webhook: make a webhook secret (shown once), then add a webhook in the project for merge request and push events with the address shown and that secret. The Hub reads the merge request and the branch head from GitLab itself; a delivery only says where to look. Failed secrets are limited per address and deliveries per minute.',
        'Drift: Compare now shows how the branch head and the live Hub differ.'
      ]
    },
    { type: 'h2', id: 'hub-code-ops', text: 'For operators' },
    {
      type: 'ul',
      items: [
        'Tables: nivaro_hub_code_runs (exports, plans, applies with their plan, steps and commit), nivaro_hub_code_events (webhook deliveries and posted comments). Settings in nivaro_extension_settings (nivaro-hub / code_sync and code_state).',
        'Scheduled job hub-code-poll every 10 minutes (deployed Hubs only).',
        'API: every route is in the Hub API reference (group Hub as code); writes need hub:write on an API key and are never open to connected apps. Webhook: POST /api/hub/code/webhook with X-Gitlab-Token.'
      ]
    }
  ]
}
