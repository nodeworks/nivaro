/**
 * Hub disaster recovery — this process's role, kept in memory for the two places that must ask
 * without waiting: the root write hook (services/hub/dr/guard.ts) and the cron plugin's tick
 * gate (plugins/cron.ts). Leaf module, no imports (the cron plugin reads it).
 *
 * `primary` is the default of a non-Hub process and of a Hub before routes/hub-dr.ts sets it:
 * that plugin sets `standby` synchronously from HUB_STANDBY when it registers (before any job
 * can tick), then reads the stored override (promoted / fenced) once the database is reachable
 * and every DR_ROLE_REFRESH_MS after (state.ts refreshRole), so a promotion or a fence made on
 * one replica reaches the others within seconds.
 */

export type CachedDrRole = 'primary' | 'standby' | 'fenced'

/** The one scheduled job a standby or a fenced Hub still runs. */
export const DR_JOB = 'hub-dr-tick'
export const DR_ROLE_REFRESH_MS = 10_000

// Process-wide on purpose: a Hub is never multi-tenant (Hub mode is refused in cloud mode and on
// a shared deployment), so there is exactly one Hub role per process.
let role: CachedDrRole = 'primary'

export function hubDrRoleSync(): CachedDrRole {
  return role
}

export function setHubDrRole(next: CachedDrRole): void {
  role = next
}

/** Whether a scheduled job may tick here: everything on a primary, only DR_JOB otherwise. */
export function hubDrJobAllowed(id: string): boolean {
  return role === 'primary' || id === DR_JOB
}
