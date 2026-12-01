import type { CorePermissionDef } from './index.js'

/**
 * Core special permissions: records, pipelines and workflow abilities (group "records + workflow").
 *
 * Two kinds live here:
 *  - abilities only administrators had: a holder gets exactly that one ability and never becomes an
 *    administrator. Every record they touch is still judged as them (record access, User Scopes,
 *    edit locks, readable fields). No default roles: nobody holds them on day one.
 *  - abilities everyone had (`defaultRoles: '*'`): seeded to every role the first time the key is
 *    registered, so day one is unchanged; an admin can now take the ability away from a role or a
 *    person.
 *
 * Not registered (nothing to switch yet, "not built — needs a feature"): core.records.reopen (no
 * way to reopen a finished pipeline exists beyond the escapes a template authors) and
 * core.workflow.change_pipeline (no per-record pipeline change exists; only the template-wide
 * migrate-instances admin tool). core.workflow.delegate_others is not registered either: the one
 * place that sets someone else's delegate (POST /delegation/:userId/delegate) is already opened by
 * core.people.set_ooo_others, and two switches for one ability would disagree.
 */
export const RECORDS_PURGE = 'core.records.purge'
export const RECORDS_RESTORE = 'core.records.restore'
export const RECORDS_MERGE = 'core.records.merge'
export const RECORDS_REASSIGN_OWNERS = 'core.records.reassign_owners'
export const ACTIVITY_UNDO_OTHERS = 'core.activity.undo_others'
export const FIELDS_EDIT_ADMIN_ONLY = 'core.fields.edit_admin_only'
export const RECORDS_BULK_DELETE = 'core.records.bulk_delete'
export const TEMPLATES_SHARE = 'core.templates.share'
export const VIEWS_SHARE_GLOBAL = 'core.views.share_global'
export const WORKFLOW_FORCE_MOVE = 'core.workflow.force_move'
export const WORKFLOW_SEND_BACK_ANY = 'core.workflow.send_back_any'
export const WORKFLOW_APPROVE_ON_BEHALF = 'core.workflow.approve_on_behalf'
export const SLA_ADJUST = 'core.sla.adjust'
export const PIPELINES_EDIT_OWNER_MATRIX = 'core.pipelines.edit_owner_matrix'

export const PERMISSIONS: CorePermissionDef[] = [
  {
    key: RECORDS_PURGE,
    label: 'Delete records permanently',
    description: "Purge anyone's deleted records from the trash for good.",
    unlocks:
      'Purging trash entries other people made, in lists where nothing narrows what you may see. Your own deletions you could always purge. A legal hold still stops it.',
    sensitive: true
  },
  {
    key: RECORDS_RESTORE,
    label: 'Restore from trash',
    description: 'Restore records other people deleted.',
    unlocks:
      'Seeing and restoring trash entries other people made, in lists where nothing narrows what you may see and where you may create records. Your own deletions you could always restore.'
  },
  {
    key: RECORDS_MERGE,
    label: 'Merge duplicate records',
    description: 'Merge two or more records into one.',
    unlocks:
      'Merging records where merging is switched on. You still need to be able to change and delete them.',
    defaultRoles: '*'
  },
  {
    key: RECORDS_REASSIGN_OWNERS,
    label: 'Reassign record owners',
    description: "Add or remove a record's step owners without owning the step.",
    unlocks:
      'Adding owners to any step of a record you can change, and removing any added owner from it. Never yourself. Owners of the current step could always hand it off.',
    sensitive: true
  },
  {
    key: ACTIVITY_UNDO_OTHERS,
    label: "Undo other people's changes",
    description: 'Use Undo in the activity log on changes someone else made.',
    unlocks:
      "Undoing other people's changes from the activity log. The undo is made as you: records you cannot see or change are skipped.",
    sensitive: true
  },
  {
    key: FIELDS_EDIT_ADMIN_ONLY,
    label: 'Edit admin-only fields',
    description: 'Change fields the data model marks as editable by administrators only.',
    unlocks:
      'Changing admin-only fields on records you may edit. Read-only fields and fields outside your role stay closed.',
    sensitive: true
  },
  {
    key: RECORDS_BULK_DELETE,
    label: 'Bulk delete',
    description: 'Delete many records at once from a list.',
    unlocks:
      'Bulk Delete from lists where it is offered. Each record is still checked: one you may not delete is skipped.',
    defaultRoles: '*'
  },
  {
    key: TEMPLATES_SHARE,
    label: 'Create shared record templates',
    description: 'Share a record template with another role or with everyone.',
    unlocks:
      'Aiming record templates at any role or at every role. Anyone can share one with their own role.'
  },
  {
    key: VIEWS_SHARE_GLOBAL,
    label: 'Save list views and column sets for everyone',
    description: "Set a list's default view, a role's default view and the default columns.",
    unlocks:
      "Making your own saved view a list's default or a role's default, and setting a list's default columns."
  },
  {
    key: WORKFLOW_FORCE_MOVE,
    label: 'Force-move past a step',
    description: 'Make an owner-only move on a step someone else owns.',
    unlocks:
      "Owner-only moves on records you can change, without owning the step. The move's roles, required note, requirements and conditions still apply.",
    sensitive: true
  },
  {
    key: WORKFLOW_SEND_BACK_ANY,
    label: 'Send back or cancel any record',
    description:
      'Make the send-back and cancel moves the post-approval lock keeps for administrators.',
    unlocks:
      "The moves the post-approval lock keeps for administrators (send backs, cancel) on records you can change. The move's other rules still apply."
  },
  {
    key: WORKFLOW_APPROVE_ON_BEHALF,
    label: "Approve on someone's behalf",
    description: 'Approve or reject an approval step you are not an approver of.',
    unlocks:
      'Deciding the current step of an approval on a record you can open, when you are not its approver. The decision is recorded under your name.',
    sensitive: true
  },
  {
    key: SLA_ADJUST,
    label: 'Pause or extend deadlines',
    description: "Pause, extend or clear a record's deadline clock.",
    unlocks:
      'Adjusting the deadline clock on any record you can open. Step owners and their managers could always adjust theirs.'
  },
  {
    key: PIPELINES_EDIT_OWNER_MATRIX,
    label: 'Edit the owner matrix',
    description: 'Change who owns each pipeline step: owner groups, their people and teams.',
    unlocks:
      "Reading and editing pipelines' owner matrices: owner groups, their filters, people and teams, the sheet import and its versions. Never yourself: you cannot add yourself or a team you are in, or change a group you own through. The rest of the pipeline editor stays with administrators.",
    sensitive: true
  }
]
