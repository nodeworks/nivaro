import type { CorePermissionDef } from './index.js'

/**
 * Core special permissions: AI, chat, mail and report abilities (group 5).
 *
 * Two kinds live here:
 *   - open to every signed-in person until now (Ask AI, document autofill, public chat channels,
 *     record huddles, new dashboards, Report Studio, the Command Center): `defaultRoles: '*'`
 *     seeds every role that exists when the key is first registered, so day one is unchanged; a
 *     role left out (or a person Removed) loses exactly that ability.
 *   - administrator-only until now (Ask AI plans past the 200-record limit, announcements, notify
 *     a whole audience, public submission forms, other people's notification
 *     rules, editing someone else's shared dashboard, the Traffic Map): nobody holds them on day
 *     one; a holder gets that one ability and is never an administrator.
 *
 * Not registered, so administrator-only as before:
 *   - core.mail.edit_templates (dropped from this release; see MAIL_EDIT_TEMPLATES).
 *   - core.queries.create / core.queries.run_sql: custom queries are raw SQL that runs on the
 *     API's own database login, so creating one or running SQL in one would let a holder read or
 *     change any table (their own role included). They wait for a scoped query builder.
 */
export const AI_ASK = 'core.ai.ask'
export const AI_BULK_PLANS = 'core.ai.bulk_plans'
export const AI_AUTOFILL = 'core.ai.autofill'
export const ANNOUNCEMENTS_POST = 'core.announcements.post'
export const NOTIFICATIONS_BROADCAST = 'core.notifications.broadcast'
export const CHAT_CREATE_PUBLIC_CHANNEL = 'core.chat.create_public_channel'
export const CHAT_RECORD_HUDDLE = 'core.chat.record_huddle'
/**
 * NOT registered in this release (controller ruling 2026-12-01): a template a non-admin could
 * edit is trusted mail to everyone, and every check on it was bypassed in review. Unregistered =
 * hasPermission is false for every non-admin, so email templates stay administrator-only. The
 * holder checks in routes/mail-templates.ts stay (dormant, tested) for when it comes back.
 */
export const MAIL_EDIT_TEMPLATES = 'core.mail.edit_templates'
export const FORMS_CREATE_PUBLIC = 'core.forms.create_public'
export const NOTIFICATIONS_MANAGE_OTHERS = 'core.notifications.manage_others'
export const DASHBOARDS_CREATE = 'core.dashboards.create'
export const DASHBOARDS_EDIT_SHARED = 'core.dashboards.edit_shared'
export const REPORTS_BUILD = 'core.reports.build'
export const COMMAND_CENTER_VIEW = 'core.command_center.view'
export const TRAFFIC_MAP_VIEW = 'core.traffic_map.view'

export const PERMISSIONS: CorePermissionDef[] = [
  {
    key: AI_ASK,
    label: 'Use Ask AI',
    description: 'Ask questions about the data in Ask AI.',
    unlocks:
      'Asking Ask AI questions. Answers only ever use records and fields the person can read themselves.',
    defaultRoles: '*'
  },
  {
    key: AI_BULK_PLANS,
    label: 'Run Ask AI plans that write many records',
    description: 'Ask AI may change more than 200 records in one approved plan.',
    unlocks:
      'Ask AI plans with no 200-record limit, run in the background with progress and Stop, when signed in as themselves. Every record is still changed as the person (their edit rights, scopes and locks); deleting through Ask AI stays for administrators, and an administrator can undo the plan.'
  },
  {
    key: AI_AUTOFILL,
    label: 'Fill a record from a document',
    description: 'Use "Fill from document" to propose a new record from a file.',
    unlocks:
      'Document autofill on collections where it is switched on. The person still needs create rights on the collection, and they review the proposal before anything is saved.',
    defaultRoles: '*'
  },
  {
    key: ANNOUNCEMENTS_POST,
    label: 'Post announcements',
    description: 'Send announcements and banners to people.',
    unlocks:
      'Composing and sending announcements, and seeing, changing or removing the ones they sent. Give with care: an announcement can reach everyone, as a banner, in the inbox, by email or by text. Announcements other people sent stay with administrators.',
    sensitive: true
  },
  {
    key: NOTIFICATIONS_BROADCAST,
    label: 'Notify a whole role or team',
    description: 'Send one message to everyone in a team or scope area, in the app and by email.',
    unlocks:
      'Sending a bulk message to everyone whose access covers chosen scope values (a zone, a region) or to a list of people, in the app and by email.',
    sensitive: true
  },
  {
    key: CHAT_CREATE_PUBLIC_CHANNEL,
    label: 'Create public chat channels',
    description: 'Create chat channels everyone (or a whole role) can see.',
    unlocks:
      'Creating open or role-wide chat channels, and opening a private channel they own to everyone. Private channels need nothing.',
    defaultRoles: '*'
  },
  {
    key: CHAT_RECORD_HUDDLE,
    label: 'Start record huddles',
    description: "Start a voice or video huddle in a record's chat room.",
    unlocks:
      "Starting a huddle in a record's room. Joining one someone else started needs nothing extra; the room's own access still applies.",
    defaultRoles: '*'
  },
  {
    key: FORMS_CREATE_PUBLIC,
    label: 'Create public submission forms',
    description: 'Publish a form anyone with the link can fill in.',
    unlocks:
      'Creating public submission forms on collections they may create records in, and managing their own forms and the submissions to them. Each submission is saved as them, so their own access bounds what a form can write.'
  },
  {
    key: NOTIFICATIONS_MANAGE_OTHERS,
    label: "Manage other people's notification rules",
    description: "See, change and remove other people's notification subscriptions.",
    unlocks:
      "Listing everyone's notification subscriptions, and changing or removing another person's. Filters they set are still judged against their own read access."
  },
  {
    key: DASHBOARDS_CREATE,
    label: 'Create dashboards',
    description: 'Create new dashboards, by hand or with AI.',
    unlocks: 'Creating dashboards. Every widget still computes as the person who looks at it.',
    defaultRoles: '*'
  },
  {
    key: DASHBOARDS_EDIT_SHARED,
    label: 'Edit shared dashboards',
    description: 'Change dashboards other people shared with them.',
    unlocks:
      'Renaming, rearranging and changing the widgets of a shared dashboard they can open. Sharing, deleting and its owner stay with the owner and administrators; widgets still compute as each viewer.'
  },
  {
    key: REPORTS_BUILD,
    label: 'Build reports in Report Studio',
    description: 'Create, copy and change reports in Report Studio.',
    unlocks:
      'Creating and copying reports and changing their own. Reading shared reports needs nothing; every widget still computes as the viewer.',
    defaultRoles: '*'
  },
  {
    key: COMMAND_CENTER_VIEW,
    label: 'View the Command Center',
    description: 'Open the Command Center board.',
    unlocks:
      'Opening the Command Center. It only shows records the person can read; the administrator-only blocks stay with administrators. A wallboard link stops working when its creator loses this.',
    defaultRoles: '*'
  },
  {
    key: TRAFFIC_MAP_VIEW,
    label: 'View the Traffic Map',
    description: "Watch the live map of this instance's API traffic.",
    unlocks:
      'Opening the Traffic Map and its live feed: who is calling what, how fast, and what failed. Give with care: it shows who is signed in and what they are doing. Its inspectors, people and security lenses, history and every action stay with administrators.',
    sensitive: true
  }
]
