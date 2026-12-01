import type { CorePermissionDef } from './index.js'

/**
 * Core special permissions: integrations, people and operations abilities (Task 18).
 *
 * Two kinds, by what the ability was before:
 * - Admin-only before (no `defaultRoles`): nobody holds it on day one; a holder gets exactly the
 *   named ability and never becomes an administrator (`req.isAdmin` stays false), so every record
 *   they touch is still judged as them.
 * - Open to everyone before (`defaultRoles: '*'`): every role holds it when it is first seeded, so
 *   day one answers as before; taking it from a role or a person now closes the ability.
 *
 * The checks: routes/erp-submissions.ts, routes/integration-events.ts, routes/webhooks.ts,
 * routes/sync-jobs.ts, routes/mcp.ts + routes/oauth.ts, routes/api-keys.ts, routes/users.ts,
 * routes/delegation.ts, routes/inactive-user-links.ts, routes/user-groups.ts,
 * routes/access-requests.ts, routes/cron.ts, routes/cron-timeline.ts, routes/job-runs.ts,
 * routes/monitors.ts, routes/health.ts — the shared refusals live in
 * services/ops-permission-gates.ts. (Dormant: routes/collection-layouts.ts, routes/pipelines.ts
 * and routes/field-rules.ts check LAYOUTS_EDIT / PIPELINES_EDIT, which are not registered.)
 */
export const INTEGRATIONS_RETRY = 'core.integrations.retry'
export const INTEGRATIONS_RESOLVE_UNANSWERED = 'core.integrations.resolve_unanswered'
export const INTEGRATIONS_REPLAY = 'core.integrations.replay'
export const WEBHOOKS_MANAGE = 'core.webhooks.manage'
export const SYNC_JOBS_RUN = 'core.sync_jobs.run'
export const MCP_CONNECT = 'core.mcp.connect'
export const API_KEYS_CREATE_OWN = 'core.api_keys.create_own'
export const PEOPLE_CONTACT_DETAILS = 'core.people.contact_details'
export const PEOPLE_SET_OOO_OTHERS = 'core.people.set_ooo_others'
export const PEOPLE_HANDOFF_INACTIVE = 'core.people.handoff_inactive'
export const TEAMS_MANAGE = 'core.teams.manage'
export const ACCESS_REQUESTS_APPROVE = 'core.access_requests.approve'
export const OPS_VIEW_HEALTH = 'core.ops.view_health'
export const JOBS_RUN_NOW = 'core.jobs.run_now'
/**
 * Not registered in this release (controller ruling 2026-12-01): unregistered = nobody but an
 * administrator holds them, so the gates built on them (layouts, pipelines, field rules) stay
 * admin-only. Kept so the dormant gates and their tests stay in place.
 */
export const LAYOUTS_EDIT = 'core.layouts.edit'
export const PIPELINES_EDIT = 'core.pipelines.edit'

export const PERMISSIONS: CorePermissionDef[] = [
  {
    key: INTEGRATIONS_RETRY,
    label: 'Retry failed partner sends',
    description: 'Send a failed or rejected partner request again.',
    unlocks:
      'Retrying a failed or rejected send on a record you may change, one at a time or in bulk. Every role had this before; take it away to stop a role or person retrying.',
    defaultRoles: '*'
  },
  {
    key: INTEGRATIONS_RESOLVE_UNANSWERED,
    label: 'Resolve unanswered sends',
    description: 'Mark a send that never got an answer as received or not received.',
    unlocks:
      'Marking an unanswered send received or not received after checking with the partner, on records you may change. Only signed in as yourself, never while viewing as someone else.'
  },
  {
    key: INTEGRATIONS_REPLAY,
    label: 'Replay integration events',
    description: 'Apply an integration event to its record again.',
    unlocks:
      'Replaying an integration event on a record you may change. Every role had this before; take it away to stop a role or person replaying.',
    defaultRoles: '*'
  },
  {
    key: WEBHOOKS_MANAGE,
    label: 'Manage webhooks',
    description: 'Create, change, test and remove webhooks.',
    unlocks:
      'Managing the webhooks you create yourself, over collections you read in full (every record, every field): a webhook sends whole records out of Nivaro, past User Scopes and field limits. Header values and secrets are never shown back; a new address needs them entered again. Webhooks others made, and sending again with an edited payload, stay with administrators. Webhooks you made stop being yours to manage if their creation record is removed by activity retention.',
    sensitive: true
  },
  {
    key: SYNC_JOBS_RUN,
    label: 'Run sync jobs now',
    description: 'See sync jobs and start one now.',
    unlocks:
      'Seeing the sync jobs of collections you read in full (every record, every field) and starting one now — only a job that sends records out and writes nothing back. Jobs that bring records in or store a partner id back, and creating, changing and removing sync jobs, stay with administrators.'
  },
  {
    key: MCP_CONNECT,
    label: 'Connect AI apps over MCP',
    description: 'Connect an AI app (ChatGPT, Claude, Codex) to Nivaro as yourself.',
    unlocks:
      'Connecting an AI app over MCP and using it. The app does only what you may do. Every role had this before; take it away to stop a role or person connecting.',
    defaultRoles: '*',
    sensitive: true
  },
  {
    key: API_KEYS_CREATE_OWN,
    label: 'Create personal API keys',
    description:
      'Create and change API keys that act as yourself. Anyone can always see, revoke and delete their own.',
    unlocks:
      "Creating and managing your own API keys. A key acts as you and never reaches further than you do; its scopes can only narrow that, and limits an administrator set on your key can only be tightened. Other people's keys stay with administrators.",
    sensitive: true
  },
  {
    key: PEOPLE_CONTACT_DETAILS,
    label: 'See full contact details',
    description: "See people's phone, city, state and country.",
    unlocks:
      'Seeing phone, city, state and country on contact cards and in the people list. Passwords, tokens and sign-in identities are never shown, to anyone.',
    sensitive: true
  },
  {
    key: PEOPLE_SET_OOO_OTHERS,
    label: "Set someone else's out-of-office or delegate",
    description: 'Mark someone out of office and pick who covers for them.',
    unlocks:
      "Setting another person's out-of-office and delegate from the delegation console. Never an administrator's, and never naming yourself as the delegate."
  },
  {
    key: PEOPLE_HANDOFF_INACTIVE,
    label: "Hand off an inactive person's work",
    description: 'Move records from someone who can no longer act to a successor.',
    unlocks:
      'Handing records held by a suspended or removed person to someone active, on records you can see and change. Seats, teams and owner rows stay with administrators.'
  },
  {
    key: TEAMS_MANAGE,
    label: 'Manage teams',
    description: 'Create, rename and remove teams and change who is in them.',
    unlocks:
      'Creating, renaming and removing teams and changing their members. Never your own membership, team scopes, or a team that owns pipeline steps or receives support tickets or tasks.',
    sensitive: true
  },
  {
    key: ACCESS_REQUESTS_APPROVE,
    label: 'Approve access requests',
    description: 'Grant or deny the access people ask for.',
    unlocks:
      'Granting or denying access requests for collections and records you can read yourself. Never your own request, never widening a User Scope, and a role-wide grant only on a collection you read in full.',
    sensitive: true
  },
  {
    key: OPS_VIEW_HEALTH,
    label: 'View Health, monitors and job runs',
    description: 'See system health, monitors, scheduled jobs and their runs.',
    unlocks:
      'Reading the Health details, monitors, the scheduled job list, the job timeline and job runs. Changing them stays with administrators.'
  },
  {
    key: JOBS_RUN_NOW,
    label: 'Run scheduled jobs now',
    description: 'Start a scheduled job now, out of its schedule.',
    unlocks:
      'Seeing the scheduled jobs and starting one now. A job runs as the system and can change many records. Pausing and rescheduling stay with administrators.',
    sensitive: true
  }
]
