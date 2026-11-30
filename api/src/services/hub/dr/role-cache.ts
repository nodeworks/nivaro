/**
 * Hub disaster recovery — this process's role, kept in memory for the places that must ask
 * without waiting: the root write hook (services/hub/dr/guard.ts), the cron plugin's tick gate
 * (plugins/cron.ts) and the Hub's run locks (a fenced Hub's runs lose their lock at the next
 * renewal and stop at their next checkpoint). Leaf module, no imports.
 *
 * `primary` is the default of a NON-Hub process only. A Hub starts closed: routes/hub-dr.ts sets
 * `standby` (HUB_STANDBY) or `unknown` synchronously when it registers, before any job can tick,
 * and only a successful read of the stored role (state.ts refreshRole) opens it; a failed read
 * keeps the last known closed role. `held` = a promoted Hub whose scheduled jobs and boot heals
 * wait for an administrator (writes by people are open).
 */

export type CachedDrRole = 'primary' | 'standby' | 'fenced' | 'unknown'

/** The one scheduled job a standby, fenced, unknown or held Hub still runs. */
export const DR_JOB = 'hub-dr-tick'
export const DR_ROLE_REFRESH_MS = 10_000

// Process-wide on purpose: a Hub is never multi-tenant (Hub mode is refused in cloud mode and on
// a shared deployment), so there is exactly one Hub role per process.
let role: CachedDrRole = 'primary'
let held = false

export function hubDrRoleSync(): CachedDrRole {
  return role
}

export function setHubDrRole(next: CachedDrRole): void {
  role = next
}

export function hubDrHeldSync(): boolean {
  return held
}

export function setHubDrHeld(next: boolean): void {
  held = next
}

/** Whether a scheduled job may tick here: everything on a primary not held, only DR_JOB otherwise. */
export function hubDrJobAllowed(id: string): boolean {
  return (role === 'primary' && !held) || id === DR_JOB
}

/**
 * Whether this Hub's runs must stop at their next checkpoint (a lock renewal answers lost): any
 * role but primary. A held primary keeps its runs (people start them on purpose).
 */
export function hubDrRunsStopped(): boolean {
  return role !== 'primary'
}
