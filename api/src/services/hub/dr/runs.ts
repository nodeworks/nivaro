import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { parseJson } from '../../pipeline-engine.js'
import type { BackupManifest, DrRun, DrRunKind, DrRunStatus } from './types.js'

/**
 * nivaro_hub_dr_runs — one row per Hub self-backup, drill, standby restore, promotion and fence.
 * A running row writes `heartbeat_at` every HEARTBEAT_MS; one whose heartbeat is older than
 * STALE_MS lost its process and is marked failed by the next tick.
 */

const RUNS = 'nivaro_hub_dr_runs'
export const HEARTBEAT_MS = 30_000
export const STALE_MS = 3 * 60_000

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}
const obj = (v: unknown): Record<string, unknown> | null => {
  const p = typeof v === 'string' ? parseJson(v) : v
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null
}

export function runFromRow(r: Record<string, unknown>): DrRun {
  return {
    id: Number(r.id),
    kind: String(r.kind) as DrRunKind,
    status: String(r.status) as DrRunStatus,
    started_via:
      r.started_via === 'schedule' || r.started_via === 'standby' ? r.started_via : 'person',
    started_by: (r.started_by as string | null) ?? null,
    file_name: (r.file_name as string | null) ?? null,
    target: obj(r.target),
    bytes: r.bytes == null ? null : Number(r.bytes),
    sha256: (r.sha256 as string | null) ?? null,
    manifest: obj(r.manifest) as BackupManifest | null,
    result: obj(r.result),
    error: (r.error as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    heartbeat_at: iso(r.heartbeat_at),
    deleted_at: iso(r.deleted_at)
  }
}

const uuidOrNull = (v: string | null | undefined) => (v && /^[0-9a-f-]{36}$/i.test(v) ? v : null)

export async function createRun(o: {
  kind: DrRunKind
  via: DrRun['started_via']
  by?: string | null
  status?: DrRunStatus
  source?: string | null
}): Promise<number> {
  const now = new Date()
  const id = await insertReturningId(db, RUNS, {
    kind: o.kind,
    status: o.status ?? 'running',
    started_via: o.via,
    started_by: uuidOrNull(o.by),
    source: o.source ? o.source.slice(0, 255) : null,
    started_at: now,
    heartbeat_at: now,
    ...(o.status && o.status !== 'running' ? { finished_at: now } : {})
  })
  if (id === null || id === undefined) throw new Error('hub dr: run row not created')
  return Number(id)
}

export async function patchRun(
  id: number,
  p: {
    status?: DrRunStatus
    file_name?: string | null
    target?: Record<string, unknown> | null
    bytes?: number | null
    sha256?: string | null
    manifest?: BackupManifest | null
    result?: Record<string, unknown> | null
    error?: string | null
    source?: string | null
    deleted?: boolean
    finished?: boolean
    beat?: boolean
  }
): Promise<void> {
  const out: Record<string, unknown> = {}
  if (p.status) out.status = p.status
  if (p.file_name !== undefined) out.file_name = p.file_name
  if (p.target !== undefined) out.target = p.target ? JSON.stringify(p.target) : null
  if (p.bytes !== undefined) out.bytes = p.bytes
  if (p.sha256 !== undefined) out.sha256 = p.sha256
  if (p.manifest !== undefined) out.manifest = p.manifest ? JSON.stringify(p.manifest) : null
  if (p.result !== undefined) out.result = p.result ? JSON.stringify(p.result) : null
  if (p.error !== undefined) out.error = p.error ? String(p.error).slice(0, 1000) : null
  if (p.source !== undefined) out.source = p.source ? p.source.slice(0, 255) : null
  if (p.deleted) out.deleted_at = new Date()
  if (p.finished) out.finished_at = new Date()
  if (p.beat || p.finished) out.heartbeat_at = new Date()
  if (Object.keys(out).length) await db(RUNS).where({ id }).update(out)
}

export async function readRun(id: number): Promise<DrRun | null> {
  const r = (await db(RUNS).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

export async function listRuns(o: { kind?: DrRunKind; limit?: number } = {}): Promise<DrRun[]> {
  const q = db(RUNS)
    .orderBy('id', 'desc')
    .limit(Math.min(200, Math.max(1, o.limit ?? 50)))
  if (o.kind) q.where({ kind: o.kind })
  return ((await q) as Record<string, unknown>[]).map(runFromRow)
}

/** The newest finished run of a kind (any status unless given). */
export async function newestRun(kind: DrRunKind, status?: DrRunStatus): Promise<DrRun | null> {
  const q = db(RUNS).where({ kind }).orderBy('id', 'desc').first()
  if (status) q.where({ status })
  const r = (await q) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

/** The newest kept backup: done, with a file, not deleted. */
export async function newestBackup(): Promise<DrRun | null> {
  const r = (await db(RUNS)
    .where({ kind: 'backup', status: 'done' })
    .whereNotNull('file_name')
    .whereNull('deleted_at')
    .orderBy('id', 'desc')
    .first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

/** Kept backups, oldest first. */
export async function keptBackups(): Promise<DrRun[]> {
  return (
    (await db(RUNS)
      .where({ kind: 'backup', status: 'done' })
      .whereNotNull('file_name')
      .whereNull('deleted_at')
      .orderBy('id', 'asc')) as Record<string, unknown>[]
  ).map(runFromRow)
}

/** When a kind last STARTED (schedules count from the start, whatever its end). */
export async function lastStarted(kind: DrRunKind): Promise<Date | null> {
  const r = (await db(RUNS)
    .where({ kind })
    .whereIn('started_via', ['schedule', 'person'])
    .orderBy('id', 'desc')
    .first('started_at')) as { started_at: unknown } | undefined
  const at = iso(r?.started_at)
  return at ? new Date(at) : null
}

/** A running run of the kind with a live heartbeat (one at a time per kind). */
export async function liveRun(kind: DrRunKind, now = new Date()): Promise<DrRun | null> {
  const rows = (await db(RUNS).where({ kind, status: 'running' }).orderBy('id', 'desc')) as Record<
    string,
    unknown
  >[]
  for (const r of rows.map(runFromRow)) {
    const beat = r.heartbeat_at ? Date.parse(r.heartbeat_at) : 0
    if (now.getTime() - beat < STALE_MS) return r
  }
  return null
}

/** Runs whose process went away: marked failed. Answers their ids. */
export async function healStale(now = new Date()): Promise<number[]> {
  const rows = ((await db(RUNS).where({ status: 'running' })) as Record<string, unknown>[]).map(
    runFromRow
  )
  const stale = rows.filter(
    (r) => now.getTime() - (r.heartbeat_at ? Date.parse(r.heartbeat_at) : 0) >= STALE_MS
  )
  for (const r of stale)
    await patchRun(r.id, {
      status: 'failed',
      error: 'The Hub process running this stopped before it finished.',
      finished: true
    })
  return stale.map((r) => r.id)
}
