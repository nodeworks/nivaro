// Hub deploy location (AWS and Azure): upkeep settings and the host's reboot status (Hub agent 0.2.8).
//
// One `nivaro_hub_location_upkeep` row per location driver (none = the defaults: no automatic
// reboot, no window of its own). It keeps:
//   - the automatic reboot switch (off by default) and the location's OWN maintenance window
//     (weekly ranges in an IANA zone, the deploy windows' shape: releases/weekly.ts). The window
//     is what a reboot of this box is judged by; without one each affected environment's deploy
//     windows judge it (reboot.ts). An automatic reboot needs the location's own window.
//   - the last `host` block the agent answered (no secret in it) and since when a reboot has
//     been needed, so the page says "Reboot needed since …" while the agent is unreachable too.
import { db } from '../../../db/index.js'
import type { AgentHostStatus } from '../docker/agent-types.js'
import {
  rangeWords,
  type Span,
  validateRanges,
  type WeeklyRange,
  weeklyNextSpan,
  weeklySpanAt
} from '../releases/weekly.js'
import { isTimeZone } from '../releases/zoned.js'

export const UPKEEP = 'nivaro_hub_location_upkeep'

export interface UpkeepWindow {
  ranges: WeeklyRange[]
  time_zone: string
}

export interface LocationUpkeep {
  driver_id: number
  auto_reboot: boolean
  window: UpkeepWindow | null
  /** Why the stored window cannot be read (a reboot then refuses WINDOW_INVALID); null = fine. */
  window_invalid: string | null
  host: AgentHostStatus | null
  host_checked_at: string | null
  reboot_needed_since: string | null
  updated_by: string | null
  updated_at: string | null
}

export class UpkeepError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'UpkeepError'
  }
}

const iso = (v: unknown): string | null =>
  v == null ? null : new Date(v as string | Date).toISOString()

function parseJson(v: unknown): unknown {
  if (v == null) return null
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return undefined
  }
}

const HOST_STATES = new Set(['ok', 'pending', 'unreadable', 'stale'])

/** A stored or answered `host` block, kept to its known fields; null for anything else. */
export function cleanHostStatus(v: unknown): AgentHostStatus | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (!HOST_STATES.has(String(o.state))) return null
  const str = (x: unknown, max = 128) => (typeof x === 'string' && x ? x.slice(0, max) : null)
  return {
    state: o.state as AgentHostStatus['state'],
    reboot_required: o.reboot_required === true ? true : o.reboot_required === false ? false : null,
    reboot_required_since: str(o.reboot_required_since, 40),
    running_kernel: str(o.running_kernel) ?? 'unknown',
    installed_kernel: str(o.installed_kernel),
    boot_id: str(o.boot_id, 40),
    booted_at: str(o.booted_at, 40),
    checked_at: str(o.checked_at, 40),
    reboot_requested_at: str(o.reboot_requested_at, 40)
  }
}

export function upkeepFromRow(
  driverId: number,
  r: Record<string, unknown> | undefined
): LocationUpkeep {
  let window: UpkeepWindow | null = null
  let invalid: string | null = null
  const rawRanges = parseJson(r?.window_ranges)
  if (rawRanges != null || r?.window_tz != null) {
    const ranges = validateRanges(rawRanges)
    if ('error' in ranges) invalid = `its ranges cannot be read (${ranges.error})`
    else if (!isTimeZone(r?.window_tz)) invalid = 'its time zone is not one this server knows'
    else window = { ranges, time_zone: String(r?.window_tz) }
  }
  return {
    driver_id: driverId,
    auto_reboot: r?.auto_reboot === true || r?.auto_reboot === 1 || r?.auto_reboot === '1',
    window,
    window_invalid: invalid,
    host: cleanHostStatus(parseJson(r?.host_status)),
    host_checked_at: iso(r?.host_checked_at),
    reboot_needed_since: iso(r?.reboot_needed_since),
    updated_by: r?.updated_by == null ? null : String(r.updated_by),
    updated_at: iso(r?.updated_at)
  }
}

async function tableThere(): Promise<boolean> {
  try {
    return await db.schema.hasTable(UPKEEP)
  } catch {
    return false
  }
}

export async function readUpkeep(driverId: number): Promise<LocationUpkeep> {
  if (!(await tableThere())) return upkeepFromRow(driverId, undefined)
  const row = (await db(UPKEEP).where({ driver_id: driverId }).first()) as
    | Record<string, unknown>
    | undefined
  return upkeepFromRow(driverId, row)
}

export async function listUpkeep(): Promise<LocationUpkeep[]> {
  if (!(await tableThere())) return []
  const rows = (await db(UPKEEP).orderBy('driver_id', 'asc').select('*')) as Array<
    Record<string, unknown>
  >
  return rows.map((r) => upkeepFromRow(Number(r.driver_id), r))
}

/** Insert-or-update of one driver's row (a race with another writer retries as an update). */
async function upsert(driverId: number, patch: Record<string, unknown>): Promise<void> {
  const now = new Date()
  const updated = await db(UPKEEP)
    .where({ driver_id: driverId })
    .update({ ...patch, updated_at: now })
  if (updated) return
  try {
    await db(UPKEEP).insert({ driver_id: driverId, ...patch, created_at: now, updated_at: now })
  } catch {
    await db(UPKEEP)
      .where({ driver_id: driverId })
      .update({ ...patch, updated_at: now })
  }
}

export interface UpkeepInput {
  auto_reboot?: unknown
  /** null clears the location's own window. */
  window?: unknown
}

/**
 * Saves the settings an administrator changes: the automatic reboot switch and the window.
 * Refuses (UpkeepError) a window that does not read, and an automatic reboot without a window
 * of the location's own (WINDOW_REQUIRED): it never reboots on the apps' windows by itself.
 */
export async function saveUpkeepSettings(
  driverId: number,
  input: UpkeepInput,
  actor: string | null
): Promise<LocationUpkeep> {
  const before = await readUpkeep(driverId)
  const patch: Record<string, unknown> = { updated_by: actor }
  let window = before.window
  if (input.window !== undefined) {
    if (input.window === null) {
      window = null
      patch.window_ranges = null
      patch.window_tz = null
    } else {
      const w = input.window as Record<string, unknown> | null
      if (!w || typeof w !== 'object' || Array.isArray(w))
        throw new UpkeepError('BAD_WINDOW', 'Send the window as {ranges, time_zone}.')
      const ranges = validateRanges(w.ranges)
      if ('error' in ranges) throw new UpkeepError('BAD_WINDOW', `The window: ${ranges.error}.`)
      if (!isTimeZone(w.time_zone))
        throw new UpkeepError(
          'BAD_WINDOW',
          'Pick a time zone for the window (for example America/New_York).'
        )
      window = { ranges, time_zone: w.time_zone }
      patch.window_ranges = JSON.stringify(ranges)
      patch.window_tz = w.time_zone
    }
  }
  let auto = before.auto_reboot
  if (input.auto_reboot !== undefined) {
    if (typeof input.auto_reboot !== 'boolean')
      throw new UpkeepError('BAD_INPUT', 'auto_reboot is true or false.')
    auto = input.auto_reboot
    patch.auto_reboot = auto
  }
  if (auto && !window)
    throw new UpkeepError(
      'WINDOW_REQUIRED',
      'Automatic reboots need a maintenance window for this location: set one first.'
    )
  await upsert(driverId, patch)
  return readUpkeep(driverId)
}

/**
 * Records what the agent answered about the host (a health read). `reboot_needed_since` is the
 * host's own figure when it gives one, else the first time the Hub saw it; a status that says no
 * reboot is needed clears it; an unknown one (null, pending, stale) keeps what was there.
 */
export async function noteHostStatus(
  driverId: number,
  host: AgentHostStatus | null,
  now = new Date()
): Promise<void> {
  if (!(await tableThere())) return
  const clean = cleanHostStatus(host)
  const before = await readUpkeep(driverId)
  const patch: Record<string, unknown> = {
    host_status: clean ? JSON.stringify(clean) : null,
    host_checked_at: now
  }
  if (clean?.state === 'ok' && clean.reboot_required === true) {
    const since = clean.reboot_required_since ? Date.parse(clean.reboot_required_since) : Number.NaN
    patch.reboot_needed_since = Number.isFinite(since)
      ? new Date(since)
      : before.reboot_needed_since
        ? new Date(before.reboot_needed_since)
        : now
  } else if (clean?.state === 'ok' && clean.reboot_required === false) {
    patch.reboot_needed_since = null
  }
  await upsert(driverId, patch)
}

// ── the location's own window ──

export interface UpkeepWindowJudgement {
  /** The location has a window of its own (governs a reboot of this box). */
  own: boolean
  open: boolean
  /** The span holding now (open). */
  current: Span | null
  /** The next opening within 15 days (closed); null = none that soon. */
  next: Span | null
  /** "Sun 2 AM–4 AM (America/New_York)". */
  words: string | null
  /** The stored window cannot be read: closed until an administrator fixes it. */
  invalid: string | null
}

export function judgeUpkeepWindow(u: LocationUpkeep, now: number): UpkeepWindowJudgement {
  if (u.window_invalid)
    return {
      own: true,
      open: false,
      current: null,
      next: null,
      words: null,
      invalid: u.window_invalid
    }
  if (!u.window)
    return { own: false, open: true, current: null, next: null, words: null, invalid: null }
  const words = `${u.window.ranges.map(rangeWords).join(', ')} (${u.window.time_zone})`
  const current = weeklySpanAt(u.window.ranges, u.window.time_zone, now)
  if (current) return { own: true, open: true, current, next: null, words, invalid: null }
  return {
    own: true,
    open: false,
    current: null,
    next: weeklyNextSpan(u.window.ranges, u.window.time_zone, now),
    words,
    invalid: null
  }
}
