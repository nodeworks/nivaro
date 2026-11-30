import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'

/**
 * Nivaro Hub — Hub recovery (migration 599): the Hub's OWN backups, restore drills, standby and
 * fence. Types, query keys and fetchers for /api/hub/dr/*. The S3 key pair reads as '••••••'.
 */

export type DrRole = 'primary' | 'standby' | 'fenced' | 'unknown'
export type DrRunKind = 'backup' | 'drill' | 'restore' | 'promote' | 'fence'
export type DrRunStatus = 'running' | 'done' | 'failed' | 'refused'

export interface DrManifest {
  hub_version: string
  created_at: string
  epoch: number
  ledger: { count: number; sha256: string; last: string | null }
  tables: Array<{ name: string; rows: number }>
  excluded: Array<{ name: string; why: string }>
  payload_bytes: number
}

export interface DrRun {
  id: number
  kind: DrRunKind
  status: DrRunStatus
  started_via: 'person' | 'schedule' | 'standby'
  started_by: string | null
  file_name: string | null
  target: { kind?: string; where?: string } | null
  bytes: number | null
  sha256: string | null
  manifest: DrManifest | null
  result: Record<string, unknown> | null
  error: string | null
  source: string | null
  started_at: string | null
  finished_at: string | null
  deleted_at: string | null
}

export type DrTarget =
  | { kind: 'dir'; path: string }
  | { kind: 's3'; bucket: string; prefix: string; region: string | null; endpoint: string | null }

export interface DrSettings {
  enabled: boolean
  schedule: string
  keep_count: number
  target: DrTarget | null
  target_secret: string | null
  drill_enabled: boolean
  drill_schedule: string
  updated_at: string | null
}

export interface DrOverview {
  role: DrRole
  epoch: number
  hub_host: string
  message: string | null
  env: {
    standby_source: { kind: 'origin' | 'folder'; where: string } | null
    standby_problem: string | null
    backup_key_problem: string | null
    dr_token_set: boolean
    self_backup_dirs: string[]
  }
  settings: DrSettings
  last_backup: DrRun | null
  last_backup_failed: DrRun | null
  last_drill: DrRun | null
  kept: { count: number; bytes: number }
  peer: {
    origin: string | null
    seen_at: string | null
    role: string | null
    epoch: number | null
    restored: string | null
    checked_at: string | null
    /** The last peer question failed: why (shown on the recovery page). */
    error: string | null
    /** HUB_DR_PEER on this Hub, when set. */
    configured: string | null
  }
  standby: {
    restored_name: string | null
    restored_created_at: string | null
    restored_at: string | null
    lag_minutes: number | null
    primary_ok_at: string | null
    primary_down_since: string | null
    last_feed_error: string | null
    summary: Record<string, unknown> | null
  } | null
  /** A promoted Hub waits for an administrator before any scheduled job or boot heal. */
  held: { at: string; note: string | null } | null
  fail_streak: number
  failing: boolean
  split_brain: { at: string; note: string | null } | null
  encryption_key_problem: string | null
  fence: { override: string | null; at: string | null; epoch: number | null; note: string | null }
  objectives: {
    rpo_target_minutes: number | null
    rpo_now_minutes: number | null
    rto_minutes: number
    rto_basis: 'standby' | 'rebuild'
  }
  runs: DrRun[]
}

export interface PromotionPlan {
  source: { kind: 'origin' | 'folder'; where: string }
  primary: {
    reachable: boolean
    role: string | null
    epoch: number | null
    error: string | null
    down_since: string | null
    down_minutes: number | null
  }
  restored: { name: string | null; created_at: string | null; restored_at: string | null }
  fence_modes: Array<'call' | 'down'>
  down_blocked: string | null
  checklist: Array<{ key: string; label: string }>
  gone_phrase: string | null
  primary_open_runs: Array<{ table: string; label: string; count: number }>
  new_epoch: number
  confirm_word: string
  warnings: string[]
  plan_hash: string
}

export const drKeys = {
  all: ['hub', 'dr'] as const,
  overview: () => ['hub', 'dr', 'overview'] as const,
  role: () => ['hub', 'dr', 'role'] as const
}

export function useDrOverview() {
  return useQuery({
    queryKey: drKeys.overview(),
    queryFn: () => api.get<{ data: DrOverview }>('/hub/dr').then((r) => r.data.data),
    // A run in flight or a standby that pulls every minute: follow it while the page is open.
    refetchInterval: (q) =>
      q.state.data?.runs.some((r) => r.status === 'running') ? 3_000 : 30_000
  })
}

export const KIND_LABEL: Record<DrRunKind, string> = {
  backup: 'Backup',
  drill: 'Restore drill',
  restore: 'Standby restore',
  promote: 'Promotion',
  fence: 'Fence'
}

export const ROLE_LABEL: Record<DrRole, string> = {
  primary: 'Primary',
  standby: 'Standby',
  fenced: 'Fenced',
  unknown: 'Starting'
}

/** "12 min", "3 h", "2 days". */
export function minutesLabel(m: number | null | undefined): string {
  if (m === null || m === undefined || !Number.isFinite(m)) return '—'
  if (m < 60) return `${Math.max(0, Math.round(m))} min`
  const h = m / 60
  if (h < 48) return `${Math.round(h * 10) / 10} h`
  return `${Math.round(h / 24)} days`
}

export function bytesLabel(n: number | null | undefined): string {
  if (!n) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
