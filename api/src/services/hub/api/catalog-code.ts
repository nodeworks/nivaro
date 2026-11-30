import type { HubField, HubRoute } from './catalog.js'

/**
 * Catalog entries for Hub as code (routes/hub-code.ts): settings, export to Git, plan, drift,
 * apply runs, merge request comments and the GitLab webhook. Kept beside catalog.ts so its list
 * stays one spread line; the catalog guard test reads HUB_ROUTES, which includes these.
 */

const s = (description: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'string',
  description,
  ...extra
})
const b = (description: string): HubField => ({ type: 'boolean', description })
const n = (description: string): HubField => ({ type: 'integer', description })
const list = (items: HubField['items'], description: string): HubField => ({
  type: 'array',
  items,
  description
})

const r = (
  method: HubRoute['method'],
  path: string,
  auth: HubRoute['auth'],
  access: HubRoute['access'],
  summary: string,
  extra: Partial<HubRoute> = {}
): HubRoute => ({ method, path, group: 'Hub as code', auth, access, summary, ...extra })

const PLAN_NOTE =
  'A plan lists, per object (natural keys: app key, environment key, names, emails), add / change / delete / not in the repository (left alone) / read-only difference, with every refusal; a plan with a refusal is never applied. Secrets are never read from the repository.'

export const CODE_ROUTES: HubRoute[] = [
  r(
    'GET',
    '/code/settings',
    'admin',
    'read',
    'Hub as code settings, kinds and repository choices',
    {
      notes:
        'The auto-apply key and the webhook secret are answered as `set` only. Lists the GitLab connections and targets a repository may be reached through.'
    }
  ),
  r('PUT', '/code/settings', 'admin', 'write', 'Save Hub as code settings', {
    body: {
      source: s('connection | target', { enum: ['connection', 'target'] }),
      source_id: n('The GitLab connection or GitLab target'),
      project: s('GitLab project path (group/name) or id'),
      branch: s('The branch the Hub reads and applies (default main)'),
      folder: s('The folder in the repository (default hub)'),
      allow_delete: list('string', 'Kinds an apply may delete (default none: reported only)'),
      auto_apply: b('Apply a merge with no typed confirm when every change is of an allowed kind'),
      auto_apply_kinds: list('string', 'Safe kinds auto-apply may change'),
      auto_apply_key: s('A Hub administrator’s API key with hub:write that auto-apply acts with', {
        secret: true
      })
    }
  }),
  r('GET', '/code/whoami', 'admin', 'read', 'Who the caller is to the Hub (admin, hub scope)', {
    notes: 'The settings form proves an auto-apply key with it.'
  }),
  r('POST', '/code/webhook-secret', 'admin', 'write', 'Make a new webhook secret', {
    sensitive: true,
    notes:
      'Answered once; only its SHA-256 is kept. Paste it into the GitLab webhook (merge request and push events) as the secret token.'
  }),
  r('GET', '/code/files', 'admin', 'read', 'The live setup as the YAML files an export writes'),
  r('POST', '/code/export', 'admin', 'write', 'Export the setup to Git', {
    notes:
      'One commit on a new branch hub/export-<time> and a merge request into the configured branch (straight to the branch when the repository is empty). Nothing to change = no commit.'
  }),
  r('POST', '/code/plan', 'admin', 'plan', 'Plan a branch or commit against the live Hub', {
    notes: `${PLAN_NOTE} Stored as a run (planned, or unchanged when there is nothing to apply).`,
    body: { ref: s('A branch or a 40-character commit (default the configured branch)') }
  }),
  r('POST', '/code/preview/plan', 'admin', 'plan', 'Plan pasted files (nothing stored)', {
    notes: PLAN_NOTE,
    body: { files: list('object', '{path (inside the folder), content}') }
  }),
  r('POST', '/code/drift/plan', 'admin', 'plan', 'Compare the branch head with the live Hub now'),
  r(
    'GET',
    '/code/status',
    'admin',
    'read',
    'Settings, branch head seen, drift, runs, webhook deliveries',
    {
      notes:
        'This read also heals: an apply whose server stopped is marked interrupted (idempotent).'
    }
  ),
  r('GET', '/code/runs', 'admin', 'read', 'Exports, plans and applies, newest first', {
    query: { kind: s('export | apply'), limit: n('At most 100') }
  }),
  r(
    'GET',
    '/code/runs/:id',
    'admin',
    'read',
    'One run with its plan, steps and the plan as Markdown'
  ),
  r('POST', '/code/runs/:id/start', 'admin', 'write', 'Apply a planned commit', {
    sensitive: true,
    accepted: true,
    notes:
      'Re-planned at start (409 STALE_PLAN with the fresh plan when it moved; 409 PLAN_REFUSED). One apply at a time (409 APPLY_RUNNING). Every change goes through the Hub’s own route as the caller, so every gate applies; the first refusal stops the run (failed, with the route’s code).',
    body: {
      confirm: s('The first 7 characters of the commit', { required: true }),
      plan_hash: s('The plan_hash of the plan looked at', { required: true })
    }
  }),
  r('POST', '/code/runs/:id/cancel', 'admin', 'write', 'Cancel a planned apply'),
  r(
    'POST',
    '/code/merge-requests/:iid/comment',
    'admin',
    'write',
    'Post the plan on a merge request',
    {
      notes:
        'Once per merge request head commit (a second post of the same commit answers duplicate).'
    }
  ),
  r('POST', '/code/webhook', 'machine', 'write', 'GitLab webhook (merge request + push events)', {
    notes:
      'X-Gitlab-Token checked against the stored secret in constant time; failed tries budgeted per address (429), accepted deliveries capped per minute, deduped on X-Gitlab-Event-UUID. A merge request into the branch gets the plan as a comment; a push to the branch records a pending apply.'
  })
]
