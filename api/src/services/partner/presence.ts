import { db } from '../../db/index.js'
import { isMultiTenant } from '../deployment-mode.js'
import type { PresenceChangedPayload } from '../presence-changed.js'
import { PRESENCE_ONLINE_WINDOW_MS } from '../presence-sockets.js'
import { presenceOverrideAway, presenceRowIdle } from '../presence-stuck.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { announcePresenceToPartners } from './chat-live.js'
import type { PartnerCaller } from './types.js'

/**
 * Partner presence (partner chat): a partner person's heartbeat lives in its own table,
 * `nivaro_partner_presence` (migration 606) — never in the `user_presence` collection, so no
 * generic read (items, GraphQL, the profile) can list vendor people; it is read only here and by
 * the reach-filtered staff Online list. No page is ever stored. A change of online / idle tells
 * staff Online lists (presence:changed) and the partner streams. `presenceOf` reads both stores
 * the way the staff Online list does: online within PRESENCE_ONLINE_WINDOW_MS, idle after 5
 * minutes without activity (or "Appear away").
 */

export const PARTNER_PRESENCE_TABLE = 'nivaro_partner_presence'

/**
 * The coalesced `presence:changed` as every signed-in STAFF socket gets it (final review M-5):
 * partner account ids left out; an unknown partner list names nobody (fail closed). The event
 * still goes out when nothing is left to name, since every Online list refreshes on any change,
 * so admins and staff an organisation may reach still see its people arrive (the Online list
 * judges who sees them). Partner hosts never run on a multi-tenant deployment (and the
 * coalescer runs outside any app there): its payload is left as it is.
 */
export async function staffPresencePayload(
  payload: PresenceChangedPayload
): Promise<PresenceChangedPayload> {
  if (isMultiTenant()) return payload
  let partners: Set<string> | null = null
  try {
    const { partnerAccountIdsOrNull } = await import('../partner-accounts.js')
    partners = await partnerAccountIdsOrNull()
  } catch {
    partners = null
  }
  const ids = partners
    ? payload.user_ids.filter((id) => !partners.has(String(id).toUpperCase()))
    : []
  return {
    user_id: ids[0] as string,
    user_ids: ids,
    ...(payload.many ? { many: true as const } : {})
  }
}
export const PARTNER_PRESENCE_PING_MS = 30_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type PartnerPresenceState = 'online' | 'idle' | 'offline'

/** Test seam: how a change is told (staff Online lists + partner streams). */
let tell: (userIds: string[]) => void = (userIds) => {
  void import('../../plugins/socketio.js')
    .then((m) => m.notePresenceChanged(currentTenantKey(), userIds))
    .catch(() => {})
  announcePresenceToPartners(userIds)
}
export function _setPartnerPresenceTell(fn: typeof tell): void {
  tell = fn
}

async function displayName(userId: string): Promise<string | null> {
  const u = (await db('nivaro_users')
    .where({ id: userId })
    .first('first_name', 'last_name', 'email')) as Record<string, unknown> | undefined
  const name = [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim()
  return (name || null)?.slice(0, 255) ?? null
}

function stateOfRow(r: Record<string, unknown> | undefined, now: number): PartnerPresenceState {
  if (!r) return 'offline'
  const seen = r.last_seen ? new Date(r.last_seen as string).getTime() : 0
  const online = r.is_online !== false && r.is_online !== 0 && r.is_online !== '0'
  if (!online || !seen || now - seen > PRESENCE_ONLINE_WINDOW_MS) return 'offline'
  return presenceRowIdle(r, false, now) ? 'idle' : 'online'
}

async function upsertPresence(userId: string, patch: Record<string, unknown>): Promise<void> {
  const n = await db(PARTNER_PRESENCE_TABLE).where({ user_id: userId }).update(patch)
  if (n) return
  try {
    await db(PARTNER_PRESENCE_TABLE).insert({ user_id: userId, ...patch })
  } catch {
    // PRIMARY KEY (user_id): another ping made the row first.
    await db(PARTNER_PRESENCE_TABLE).where({ user_id: userId }).update(patch)
  }
}

/**
 * Partner rows online since `since`, shaped like user_presence rows (app 'partner', no page)
 * for the staff Online list, which filters them by reach. A database without the table: none.
 */
export async function partnerPresenceRows(since: Date): Promise<Array<Record<string, unknown>>> {
  try {
    const rows = (await db(PARTNER_PRESENCE_TABLE)
      .where('last_seen', '>=', since)
      .where('is_online', true)) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      user_id: r.user_id,
      display_name: r.display_name ?? null,
      role_name: null,
      current_path: null,
      app: 'partner',
      last_seen: r.last_seen,
      is_online: r.is_online,
      is_idle: r.is_idle,
      last_active: r.last_active ?? null,
      last_input: r.last_input ?? null
    }))
  } catch {
    return []
  }
}

/** One heartbeat from the portal (every PARTNER_PRESENCE_PING_MS while signed in). */
export async function partnerPresencePing(
  caller: PartnerCaller,
  body: { idle: boolean; last_input_at?: string | null }
): Promise<void> {
  const id = String(caller.userId)
  if (!UUID_RE.test(id)) return
  const now = new Date()
  const before = (await db(PARTNER_PRESENCE_TABLE).where({ user_id: id }).first()) as
    | Record<string, unknown>
    | undefined
  const was = stateOfRow(before, now.getTime())
  const idle = body.idle === true
  const patch: Record<string, unknown> = {
    is_online: true,
    is_idle: idle,
    last_seen: now,
    display_name: await displayName(id)
  }
  if (!idle) patch.last_active = now
  const input = body.last_input_at ? new Date(body.last_input_at) : null
  if (input && !Number.isNaN(input.getTime()) && input.getTime() <= now.getTime())
    patch.last_input = input
  await upsertPresence(id, patch)
  const is = stateOfRow({ ...before, ...patch }, now.getTime())
  if (is !== was) tell([id.toUpperCase()])
}

/** The portal says goodbye (signed out, tab closed, hidden too long). */
export async function partnerPresenceDisconnect(caller: PartnerCaller): Promise<void> {
  const id = String(caller.userId)
  if (!UUID_RE.test(id)) return
  const now = new Date()
  const before = (await db(PARTNER_PRESENCE_TABLE).where({ user_id: id }).first()) as
    | Record<string, unknown>
    | undefined
  if (!before) return
  await db(PARTNER_PRESENCE_TABLE)
    .where({ user_id: id })
    .update({ is_online: false, last_seen: now })
  if (stateOfRow(before, now.getTime()) !== 'offline') tell([id.toUpperCase()])
}

/**
 * Online / idle / offline and when last active, for each of `userIds` (upper-case keys; every
 * id asked is in the answer, offline when there is no row). Staff who chose "Appear away" read
 * as idle.
 */
export async function presenceOf(
  userIds: string[]
): Promise<Map<string, { state: PartnerPresenceState; last_active: string | null }>> {
  const ids = [...new Set(userIds.map((v) => String(v ?? '').toUpperCase()))].filter((v) =>
    UUID_RE.test(v)
  )
  const out = new Map<string, { state: PartnerPresenceState; last_active: string | null }>()
  for (const id of ids) out.set(id, { state: 'offline', last_active: null })
  if (ids.length === 0) return out
  const now = Date.now()
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const staffRows = (await db('user_presence').whereIn('user_id', chunk)) as Array<
      Record<string, unknown>
    >
    let partnerRows: Array<Record<string, unknown>> = []
    try {
      partnerRows = (await db(PARTNER_PRESENCE_TABLE).whereIn('user_id', chunk)) as Array<
        Record<string, unknown>
      >
    } catch {
      /* a database without the table: no partner heartbeats */
    }
    // A partner person's own heartbeat wins over any row the generic store holds.
    const fromPartner = new Set(partnerRows.map((r) => String(r.user_id).toUpperCase()))
    const rows = [
      ...staffRows.filter((r) => !fromPartner.has(String(r.user_id).toUpperCase())),
      ...partnerRows
    ]
    const prefs = new Map<string, Record<string, unknown>>()
    try {
      const people = (await db('nivaro_users')
        .whereIn('id', chunk)
        .select('id', 'preferences')) as Array<Record<string, unknown>>
      for (const p of people) {
        let v: unknown = p.preferences
        if (typeof v === 'string') {
          try {
            v = JSON.parse(v)
          } catch {
            v = null
          }
        }
        if (v && typeof v === 'object') prefs.set(String(p.id).toUpperCase(), v as never)
      }
    } catch {
      /* no preferences column: nobody appears away */
    }
    for (const r of rows) {
      const id = String(r.user_id).toUpperCase()
      let state = stateOfRow(r, now)
      if (state === 'online' && presenceOverrideAway(prefs.get(id) ?? {})) state = 'idle'
      out.set(id, {
        state,
        last_active: r.last_active ? new Date(r.last_active as string).toISOString() : null
      })
    }
  }
  return out
}
