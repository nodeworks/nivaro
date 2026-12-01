import type { CorePermissionDef } from './index.js'

/**
 * Core special permissions: admin-only abilities a non-admin can be given one at a time (group 2).
 * A holder gets exactly the named ability and never becomes an administrator: every record,
 * field and person they touch through it is still judged as them. Non-holders see no change.
 * Registered by registerCorePermissions().
 *
 * Not registered (nothing to open yet): "Export without limits" — the export limits bind every
 * caller, administrators included, so there is no unlimited export for a permission to open.
 */
export const REPLAYS_WATCH = 'core.replays.watch'
export const IMPORTS_RUN = 'core.imports.run'
export const RECORDS_BULK_EDIT = 'core.records.bulk_edit'
export const REPORTS_SCHEDULE = 'core.reports.schedule'
export const DASHBOARDS_SHARE_PUBLIC = 'core.dashboards.share_public'
export const ACTIVITY_READ_ALL = 'core.activity.read_all'
export const MAIL_RESEND = 'core.mail.resend'
export const SUPPORT_WORK_DESK = 'core.support.work_desk'

export const PERMISSIONS: CorePermissionDef[] = [
  {
    key: REPLAYS_WATCH,
    label: 'Watch session replays',
    description: 'List and play back recorded sessions, with their event rail and notes.',
    unlocks:
      'Reading session recordings: the list, the people, the replay, its event rail and notes. Deleting recordings, exports, sharing, clips and replay settings stay with administrators.',
    sensitive: true
  },
  {
    key: IMPORTS_RUN,
    label: 'Run imports',
    description: 'Upload a file to a collection import or a staged import and run it.',
    unlocks:
      "Collection imports (always written through the records service as you: your access, field rules and validation apply) and uploading files to the staged imports an administrator set up. Import definitions, procedures and processors stay with administrators; a staged import runs its definition's own steps.",
    sensitive: true
  },
  {
    key: RECORDS_BULK_EDIT,
    label: 'Bulk edit from lists',
    description: 'Use Update field and Transition on many records at once.',
    unlocks:
      'The bulk Update field and Transition actions where a collection keeps them for administrators or named roles. Each record is still judged as you: your access, edit locks and the transition rules apply.'
  },
  {
    key: REPORTS_SCHEDULE,
    label: 'Schedule reports',
    description: 'Create and edit your own scheduled PDF reports.',
    unlocks:
      'Scheduling collection and queue reports of your own. The rows are read as you, and recipients must be people you can see.'
  },
  {
    key: DASHBOARDS_SHARE_PUBLIC,
    label: 'Share dashboards publicly',
    description: 'Make a public link to a dashboard you own.',
    unlocks:
      'Public links to your own dashboards. Anyone with the link sees the figures as you would.',
    defaultRoles: '*',
    sensitive: true
  },
  {
    key: ACTIVITY_READ_ALL,
    label: 'Read the full activity log',
    description: 'Read every entry of the activity log and export the audit report.',
    unlocks:
      'The activity table, its entry detail and the audit CSV. Field values show only where you may read the field.',
    sensitive: true
  },
  {
    key: MAIL_RESEND,
    label: 'Resend emails',
    description: 'Resend an email sent to you or about a record you can read.',
    unlocks:
      'Reading and resending mail-log rows addressed to you or about a record you can read. The relay, statistics and other people’s mail stay with administrators.'
  },
  {
    key: SUPPORT_WORK_DESK,
    label: 'Work the support desk',
    description: 'Pick up, reply to and reassign any support request.',
    unlocks:
      'Working every request on the support desk, as a desk member does for their team. Request types and assignment rules stay with administrators.'
  }
]
