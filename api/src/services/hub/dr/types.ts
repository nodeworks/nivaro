/**
 * Nivaro Hub disaster recovery (migration 599): the Hub's OWN backups, restore drills, standby
 * and fencing. Shapes shared by the services, the routes and the tests. Design:
 * docs/superpowers/specs/2026-11-30-hubx-dr-design.md.
 */

export type DrRunKind = 'backup' | 'drill' | 'restore' | 'promote' | 'fence'
export type DrRunStatus = 'running' | 'done' | 'failed' | 'refused'

/** primary = the Hub; standby = a copy that restores the primary's backups; fenced = a primary
 *  another Hub replaced (refuses writes and jobs like a standby). */
export type DrRole = 'primary' | 'standby' | 'fenced'

export interface DrRun {
  id: number
  kind: DrRunKind
  status: DrRunStatus
  started_via: 'person' | 'schedule' | 'standby'
  started_by: string | null
  file_name: string | null
  target: Record<string, unknown> | null
  bytes: number | null
  sha256: string | null
  manifest: BackupManifest | null
  result: Record<string, unknown> | null
  error: string | null
  source: string | null
  started_at: string | null
  finished_at: string | null
  heartbeat_at: string | null
  deleted_at: string | null
}

export interface TableEntry {
  name: string
  rows: number
  columns: string[]
}

export interface BackupManifest {
  format: 1
  hub_version: string
  created_at: string
  epoch: number
  engine: string
  /** sha256 of the sorted migration names, and how many. */
  ledger: { count: number; sha256: string; last: string | null }
  tables: TableEntry[]
  excluded: Array<{ name: string; why: string }>
  /** sha256 of the gzip payload (inside the encryption). */
  payload_sha256: string
  payload_bytes: number
}

export type FolderTarget = { kind: 'dir'; path: string }
export type S3Target = {
  kind: 's3'
  bucket: string
  prefix: string
  region: string | null
  endpoint: string | null
}
export type DrTarget = FolderTarget | S3Target

export interface DrSettings {
  enabled: boolean
  /** 5-field cron, UTC, ≥ 1 h apart. */
  schedule: string
  keep_count: number
  target: DrTarget | null
  /** Sealed {access_key_id, secret_access_key} (S3 only); answered as the mask. */
  target_secret: string | null
  drill_enabled: boolean
  drill_schedule: string
  updated_at: string | null
}

export type DrCode =
  | 'NOT_FOUND'
  | 'BACKUP_KEY_MISSING'
  | 'BACKUP_KEY_SAME_AS_ENCRYPTION_KEY'
  | 'BACKUP_KEY_WRONG'
  | 'BACKUP_DAMAGED'
  | 'BACKUP_NOT_HUB'
  | 'NO_TARGET'
  | 'BAD_TARGET'
  | 'DIR_NOT_ALLOWED'
  | 'TARGET_UNREACHABLE'
  | 'BAD_SETTINGS'
  | 'BAD_SCHEDULE'
  | 'NO_BACKUP'
  | 'DR_BUSY'
  | 'NOT_STANDBY'
  | 'NOT_PRIMARY'
  | 'NOT_FENCED'
  | 'HUB_STANDBY'
  | 'HUB_FENCED'
  | 'STANDBY_VERSION_MISMATCH'
  | 'SCHEMA_MISMATCH'
  | 'PRIMARY_NOT_DOWN'
  | 'FENCE_FAILED'
  | 'CHECKLIST_INCOMPLETE'
  | 'CONFIRM_MISMATCH'
  | 'PLAN_CHANGED'
  | 'OWN_SESSION_ONLY'
  | 'NO_DR_TOKEN'
  | 'STALE_EPOCH'
  | 'FEED_FAILED'
  | 'STALE_BACKUP'
  | 'RESTORE_FAILED'
  | 'NOT_HELD'

export class DrError extends Error {
  code: DrCode
  status: number
  extra?: Record<string, unknown>
  constructor(code: DrCode, message: string, status = 409, extra?: Record<string, unknown>) {
    super(message)
    this.name = 'DrError'
    this.code = code
    this.status = status
    this.extra = extra
  }
}
