import { db } from '../../../db/index.js'
import { parseJson } from '../../pipeline-engine.js'
import { standbySource } from './env.js'
import { setHubDrHeld, setHubDrRole } from './role-cache.js'
import type { DrRole } from './types.js'

/**
 * nivaro_hub_dr_state — ONE row (id 1) of this Hub's own recovery state. Never in a backup: a
 * standby restoring its primary's backups keeps its own epoch, role and peer view.
 *
 * ROLE (effectiveRole):
 *   HUB_STANDBY set     → standby, unless an operator promoted it here (override `promoted`)
 *   HUB_STANDBY unset   → fenced when another Hub fenced it (override `fenced`), else primary;
 *                         a `promoted` override is cleared (the promotion became permanent at the
 *                         redeploy that dropped HUB_STANDBY), so setting HUB_STANDBY again later
 *                         really makes it a standby.
 *
 * EPOCH: 1 on a new Hub; a promotion takes max(own, the primary's) + 1. A fence names the epoch
 * that fenced it.
 *
 * HOLD (`held_at`): set by a promotion; a held primary runs no scheduled job (but hub-dr-tick)
 * and no boot heal until an administrator releases it (routes/hub-dr.ts POST /dr/hold/release).
 *
 * FAIL CLOSED: the cached role opens only on a successful read. A read that fails keeps the
 * current (closed) role; a database that has no state table yet (migration 599 not run) has no
 * stored role, so the environment decides.
 */

const TABLE = 'nivaro_hub_dr_state'

export interface DrState {
  epoch: number
  override: 'promoted' | 'fenced' | null
  override_at: string | null
  override_by: string | null
  fence_epoch: number | null
  fence_note: string | null
  peer_origin: string | null
  peer_seen_at: string | null
  peer_epoch: number | null
  peer_role: string | null
  peer_restored: string | null
  primary_ok_at: string | null
  primary_down_since: string | null
  last_feed_error: string | null
  restored_name: string | null
  restored_created_at: string | null
  restored_at: string | null
  restored_summary: Record<string, unknown> | null
  held_at: string | null
  held_note: string | null
  fail_streak: number
  split_brain_at: string | null
  split_brain_note: string | null
  peer_checked_at: string | null
  peer_error: string | null
}

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}
const num = (v: unknown): number | null =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

function fromRow(r: Record<string, unknown> | undefined): DrState {
  const summary = typeof r?.restored_summary === 'string' ? parseJson(r.restored_summary) : null
  return {
    epoch: num(r?.epoch) ?? 1,
    override: r?.override === 'promoted' || r?.override === 'fenced' ? r.override : null,
    override_at: iso(r?.override_at),
    override_by: str(r?.override_by),
    fence_epoch: num(r?.fence_epoch),
    fence_note: str(r?.fence_note),
    peer_origin: str(r?.peer_origin),
    peer_seen_at: iso(r?.peer_seen_at),
    peer_epoch: num(r?.peer_epoch),
    peer_role: str(r?.peer_role),
    peer_restored: str(r?.peer_restored),
    primary_ok_at: iso(r?.primary_ok_at),
    primary_down_since: iso(r?.primary_down_since),
    last_feed_error: str(r?.last_feed_error),
    restored_name: str(r?.restored_name),
    restored_created_at: iso(r?.restored_created_at),
    restored_at: iso(r?.restored_at),
    restored_summary:
      summary && typeof summary === 'object' && !Array.isArray(summary)
        ? (summary as Record<string, unknown>)
        : null,
    held_at: iso(r?.held_at),
    held_note: str(r?.held_note),
    fail_streak: num(r?.fail_streak) ?? 0,
    split_brain_at: iso(r?.split_brain_at),
    split_brain_note: str(r?.split_brain_note),
    peer_checked_at: iso(r?.peer_checked_at),
    peer_error: str(r?.peer_error)
  }
}

export async function readState(): Promise<DrState> {
  const row = (await db(TABLE).where({ id: 1 }).first()) as Record<string, unknown> | undefined
  return fromRow(row)
}

type Patch = Partial<Omit<DrState, 'restored_summary'>> & {
  restored_summary?: Record<string, unknown> | null
}

export async function patchState(patch: Patch): Promise<void> {
  const out: Record<string, unknown> = { updated_at: new Date() }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    if (k === 'restored_summary') out[k] = v === null ? null : JSON.stringify(v)
    else if (/_at$|_since$/.test(k)) out[k] = v === null ? null : new Date(String(v))
    else out[k] = v
  }
  const n = await db(TABLE).where({ id: 1 }).update(out)
  if (!n) {
    try {
      await db(TABLE).insert({ id: 1, epoch: 1, ...out })
    } catch {
      // another process made the row first: write over it
      await db(TABLE).where({ id: 1 }).update(out)
    }
  }
}

export function effectiveRole(s: DrState, env: NodeJS.ProcessEnv = process.env): DrRole {
  if (standbySource(env)) return s.override === 'promoted' ? 'primary' : 'standby'
  return s.override === 'fenced' ? 'fenced' : 'primary'
}

/**
 * Reads the stored state, settles the role and puts it (and the hold) in the process cache. A
 * failed read throws and leaves the cache as it was (closed at boot); only a database without
 * the state table yet counts as "nothing stored".
 */
export async function refreshRole(env: NodeJS.ProcessEnv = process.env): Promise<DrRole> {
  let s: DrState
  try {
    s = await readState()
  } catch (err) {
    const exists = await db.schema.hasTable(TABLE).catch(() => true)
    if (exists) throw err
    s = fromRow(undefined)
  }
  if (!standbySource(env) && s.override === 'promoted') {
    await patchState({ override: null })
    s.override = null
  }
  const role = effectiveRole(s, env)
  setHubDrRole(role)
  setHubDrHeld(role === 'primary' && !!s.held_at)
  return role
}

/**
 * For a boot heal (a promotion, move, placement, creation, location build or shared upgrade a
 * previous process left running): only a primary may pick its runs up again. A standby holds a
 * COPY of the primary's rows — "running" there is the primary's run, never this process's — and a
 * fenced Hub drives nothing. Reads the stored role first (the fence lives in the database).
 */
export async function primaryAtBoot(): Promise<boolean> {
  try {
    const role = await refreshRole()
    // A promoted Hub on hold picks nothing up: its copied runs were marked interrupted and wait
    // for a person.
    return role === 'primary' && !(await readState().catch(() => fromRow(undefined))).held_at
  } catch {
    // The stored role could not be read: closed (a fenced Hub must never resume its runs).
    return false
  }
}
