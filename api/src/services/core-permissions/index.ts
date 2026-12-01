import { declarePermission, registerPermission } from '../special-permissions.js'
import { PERMISSIONS as ADMIN_ABILITIES } from './admin-abilities.js'
import { PERMISSIONS as AI_COMMS_REPORTS } from './ai-comms-reports.js'
import { PERMISSIONS as INTEGRATIONS_PEOPLE_OPS } from './integrations-people-ops.js'
import { PERMISSIONS as RECORDS_WORKFLOW } from './records-workflow.js'
import { PERMISSIONS as ROLE_LISTS } from './role-lists.js'

/**
 * Core special permissions (spec docs/superpowers/specs/2026-12-01-special-permissions-design.md):
 * the abilities Nivaro itself defines, one file per group. A group adds its definitions to its
 * own `PERMISSIONS` list; nothing else needs to change.
 */
export type CorePermissionDef = {
  key: string
  label: string
  description?: string
  /** What holding it opens, in a sentence. */
  unlocks?: string
  /**
   * Role NAMES seeded the first time the key is registered on a database (never again, so an
   * admin's later change sticks). '*' = every role that exists at that moment AND may sign in:
   * roles with app_access false (First Access / Needs Authorization style) are skipped.
   */
  defaultRoles?: string[] | '*'
  /** Give with care: the admin page marks it. */
  sensitive?: boolean
}

/** Every core definition, in group order. */
export function corePermissionDefs(): CorePermissionDef[] {
  return [
    ...ROLE_LISTS,
    ...ADMIN_ABILITIES,
    ...RECORDS_WORKFLOW,
    ...AI_COMMS_REPORTS,
    ...INTEGRATIONS_PEOPLE_OPS
  ]
}

const CORE = { kind: 'core' } as const

/**
 * Declares every core permission in this process without a database (a Hub shared deployment:
 * each app's catalog is written when that app is migrated). A bad definition is a code bug: it
 * throws, so a test catches it before a release does.
 */
export function declareCorePermissions(): void {
  for (const def of corePermissionDefs()) declarePermission(def, CORE)
}

/**
 * Declares and writes every core permission to the current database (boot, after migrations and
 * before extensions load). One failed write is logged and the rest still go; a bad definition
 * throws (a code bug).
 */
export async function registerCorePermissions(): Promise<void> {
  declareCorePermissions()
  for (const def of corePermissionDefs()) {
    try {
      await registerPermission(def, CORE)
    } catch (err) {
      // biome-ignore lint/suspicious/noConsole: a core permission that could not be stored must show in the server log
      console.warn(
        `[special-permissions] ${def.key}: not registered — ${(err as Error)?.message ?? err}`
      )
    }
  }
}
