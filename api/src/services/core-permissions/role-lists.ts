import type { CorePermissionDef } from './index.js'

/**
 * Core special permissions that stand beside a role-list setting (group 1). Each one is an extra
 * way in: a site allows a person when its existing role list does (unchanged) OR they hold the
 * key. No default roles, so on day one nobody holds them and every site answers as before.
 * A person Removed from a key loses only what the key gave: a role named in the list still
 * passes. Registered by registerCorePermissions().
 */
export const HELP_VIDEOS_AUTHOR = 'core.help_videos.author'
export const RECORDS_TAKE_OVER_LOCK = 'core.records.take_over_lock'
export const RECORDS_CREATE_IN_STEP = 'core.records.create_in_step'
export const ADDENDUMS_CREATE = 'core.addendums.create'
export const TRACKERS_CREATE_ISSUE = 'core.trackers.create_issue'
export const CHAOS_OPERATE = 'core.chaos.operate'
export const AI_TASK_DO = 'core.ai.task_do'

export const PERMISSIONS: CorePermissionDef[] = [
  {
    key: HELP_VIDEOS_AUTHOR,
    label: 'Author help videos',
    description: 'Record, edit, publish and archive help videos.',
    unlocks:
      'Recording and editing help videos, beside the roles named in Help videos → Author roles.'
  },
  {
    key: RECORDS_TAKE_OVER_LOCK,
    label: 'Take over an edit lock',
    description: "Take a record over from someone else who is editing it.",
    unlocks:
      'Take over on a record another person has open for editing, beside the roles named in the edit-lock settings.'
  },
  {
    key: RECORDS_CREATE_IN_STEP,
    label: 'Create in a chosen step',
    description: 'Create a record that starts in a later pipeline step.',
    unlocks:
      "Creating a record in a later step of its pipeline, beside the roles named in the pipeline's binding settings. The steps those roles may pick still apply."
  },
  {
    key: ADDENDUMS_CREATE,
    label: 'Create addendums',
    description: 'Create an addendum on a record whose collection allows addendums.',
    unlocks:
      "Creating addendums, beside the roles named in the collection's addendum settings. The collection's step rules still apply."
  },
  {
    key: TRACKERS_CREATE_ISSUE,
    label: 'Create tracker issues',
    description: 'Send a support ticket or a record to the issue tracker as a new issue.',
    unlocks:
      "Creating or linking a GitLab issue from a ticket or record, beside the roles named in the connection's create roles. The record's own edit rules still apply."
  },
  {
    key: CHAOS_OPERATE,
    label: 'Run chaos drills',
    description: 'Arm, stop and record chaos fault drills.',
    unlocks:
      "Running chaos drills, beside the roles named in Chaos → Settings. The chaos switch and this environment's limits still apply.",
    sensitive: true
  },
  {
    key: AI_TASK_DO,
    label: 'Let AI do tasks',
    description: 'Ask AI to do a task or support ticket assigned to you.',
    unlocks:
      'Using Let AI do it on tasks and tickets, beside the roles named in its settings. It still has to be switched on and assigned to you.'
  }
]
