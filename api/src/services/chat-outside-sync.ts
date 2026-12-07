import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { appMap } from './app-state.js'
import {
  createOutsideRoom,
  type OutsideRoom,
  outsideRoomsOfOrg,
  outsideTeamKey
} from './chat-outside.js'
import { partnerIdsAmong } from './chat-outside-rules.js'
import { upsertMembership } from './chat-send.js'
import { partnerTablesPresent } from './partner/config.js'
import {
  activeStaffAmong,
  partnerVisibleAdmins,
  reachableStaffInfo,
  teamStaffOf
} from './partner/reach.js'

/**
 * Keeps outside-room memberships in step with who may be in them (partner chat, migration 606):
 *
 *   org_team       = the organisation's active members (made once per active organisation)
 *   outside_team   = active members ∪ admins switched visible ∪ the team-room staff list (added);
 *                    other staff who joined stay while the organisation may reach them
 *   outside_group  = staff no longer reachable are removed; nobody is ever added
 *   outside_dm     = never changed (a DM whose staff side lost reach is read-only instead)
 *
 * People of the organisation who are disabled or pending keep their rows (history stays theirs
 * when they come back; canSeeRoom keeps them out meanwhile). An organisation that is not active
 * is left exactly as it is (frozen: staff still read it). A group is trimmed only when every
 * reach hook answered (a hook that failed never removes anyone). One sync per organisation a
 * minute unless forced; the cron `partner-chat-sync` walks every organisation every 10 minutes.
 */

export const OUTSIDE_SYNC_MIN_GAP_MS = 60_000

export interface OutsideSyncResult {
  added: number
  removed: number
  created: string[]
  changed: string[]
}

/** Per app: organisation id (upper case) → when it was last synced. */
const lastSync = appMap<string, number>()
const up = (v: unknown) => String(v ?? '').toUpperCase()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Test seam: what is told about rooms whose people changed (Task 6: the partner streams). */
let announceRooms: (rooms: string[]) => void = (rooms) => {
  void import('./partner/chat-live.js').then(async (m) => {
    for (const room of rooms) await m.announceOutsideChat(room, 'rooms')
  })
}
export function _setOutsideSyncAnnounce(fn: typeof announceRooms): void {
  announceRooms = fn
}

async function projectName(): Promise<string> {
  try {
    const row = (await db('nivaro_settings').first('project_name')) as
      | { project_name?: unknown }
      | undefined
    const name = String(row?.project_name ?? '').trim()
    return name || 'Staff'
  } catch {
    return 'Staff'
  }
}

async function membersOf(room: string): Promise<Set<string>> {
  const rows = (await db('nivaro_chat_memberships').where({ room }).select('user')) as Array<{
    user: unknown
  }>
  return new Set(rows.map((r) => up(r.user)))
}

/** Make `room`'s people `want` (add missing; remove those `mayRemove` allows). */
async function reconcile(
  room: string,
  want: Set<string>,
  mayRemove: (id: string) => boolean
): Promise<{ added: number; removed: number }> {
  const have = await membersOf(room)
  let added = 0
  let removed = 0
  for (const id of want)
    if (!have.has(id)) {
      await upsertMembership(id, room, { last_read_at: new Date() })
      added++
    }
  for (const id of have)
    if (!want.has(id) && mayRemove(id)) {
      await db('nivaro_chat_memberships').where({ user: id, room }).del()
      removed++
    }
  return { added, removed }
}

/** Sync one organisation's outside rooms (see the header). */
export async function syncOutsideRooms(
  _app: FastifyInstance,
  orgId: string,
  opts: { force?: boolean } = {}
): Promise<OutsideSyncResult> {
  const out: OutsideSyncResult = { added: 0, removed: 0, created: [], changed: [] }
  if (!UUID_RE.test(String(orgId ?? ''))) return out
  const key = up(orgId)
  const last = lastSync.get(key)
  if (!opts.force && last != null && Date.now() - last < OUTSIDE_SYNC_MIN_GAP_MS) return out
  lastSync.set(key, Date.now())

  const org = (await db('nivaro_partner_orgs').where({ id: orgId }).first('name', 'status')) as
    | { name?: unknown; status?: unknown }
    | undefined
  if (!org || org.status !== 'active') return out

  const memberRows = (await db('nivaro_partner_members')
    .where({ org_id: orgId })
    .select('user_id', 'status')) as Array<{ user_id: unknown; status: unknown }>
  const allMembers = new Set(memberRows.map((r) => up(r.user_id)))
  const active = new Set(memberRows.filter((r) => r.status === 'active').map((r) => up(r.user_id)))

  // The two team rooms, made once the organisation has someone active.
  if (active.size > 0) {
    const made = await createOutsideRoom({
      orgId,
      kind: 'org_team',
      name: `${String(org.name ?? '').trim() || 'Organisation'} team`,
      memberIds: [...active],
      createdBy: null,
      uniqueKey: outsideTeamKey(orgId, 'org_team')
    })
    if (made.created) out.created.push(made.room)
    const teamStaff = await activeStaffAmong([
      ...(await partnerVisibleAdmins()),
      ...(await teamStaffOf(orgId))
    ])
    const team = await createOutsideRoom({
      orgId,
      kind: 'outside_team',
      name: `${await projectName()} team`,
      memberIds: [...active, ...teamStaff],
      createdBy: null,
      uniqueKey: outsideTeamKey(orgId, 'outside_team')
    })
    if (team.created) out.created.push(team.room)
  }

  const rooms = await outsideRoomsOfOrg(orgId)
  if (rooms.length === 0) return out
  const isOrgPerson = (id: string) => allMembers.has(id)
  let teamStaff: Set<string> | null = null
  let reach: { ids: Set<string>; complete: boolean } | null = null
  // Every partner account among the rooms' people: never treated as staff to remove.
  const partnerCache = new Map<string, boolean>()
  const isPartner = async (ids: string[]) => {
    const unknown = ids.filter((id) => !partnerCache.has(id))
    if (unknown.length) {
      const found = new Set(await partnerIdsAmong(unknown))
      for (const id of unknown) partnerCache.set(id, found.has(id))
    }
  }

  for (const room of rooms) {
    let r = { added: 0, removed: 0 }
    if (room.kind === 'org_team') {
      await isPartner([...(await membersOf(room.room))])
      r = await reconcile(room.room, active, (id) => !isOrgPerson(id) && !partnerCache.get(id))
      // Not an org person = staff (or another organisation's person): never in org_team.
      r = {
        added: r.added,
        removed: r.removed + (await dropOtherPartners(room, allMembers, partnerCache))
      }
    } else if (room.kind === 'outside_team') {
      teamStaff ??= await activeStaffAmong([
        ...(await partnerVisibleAdmins()),
        ...(await teamStaffOf(orgId))
      ])
      const want = new Set([...active, ...teamStaff])
      await isPartner([...(await membersOf(room.room))])
      // Staff who joined it themselves (POST /api/chat/outside/team) stay while they may reach
      // the organisation; nobody is removed on an incomplete reach answer.
      reach ??= await reachableStaffInfo(orgId)
      const known = reach
      r = await reconcile(
        room.room,
        want,
        (id) => !isOrgPerson(id) && !partnerCache.get(id) && known.complete && !known.ids.has(id)
      )
    } else if (room.kind === 'outside_group') {
      reach ??= await reachableStaffInfo(orgId)
      if (reach.complete) {
        const have = [...(await membersOf(room.room))]
        await isPartner(have)
        const ids = reach.ids
        r = await reconcile(
          room.room,
          new Set(have.filter((id) => partnerCache.get(id) || ids.has(id))),
          (id) => !partnerCache.get(id) && !ids.has(id)
        )
      }
    }
    // outside_dm: never changed.
    out.added += r.added
    out.removed += r.removed
    if (r.added + r.removed > 0) out.changed.push(room.room)
  }
  const touched = [...new Set([...out.created, ...out.changed])]
  if (touched.length) announceRooms(touched)
  return out
}

/** Another organisation's people in an org_team room (should never happen): removed. */
async function dropOtherPartners(
  room: OutsideRoom,
  orgPeople: Set<string>,
  partnerCache: Map<string, boolean>
): Promise<number> {
  let n = 0
  for (const id of await membersOf(room.room))
    if (partnerCache.get(id) && !orgPeople.has(id)) {
      await db('nivaro_chat_memberships').where({ user: id, room: room.room }).del()
      n++
    }
  return n
}

/**
 * Sync every organisation that has outside rooms or active people. Answers how many were synced
 * (a failure on one organisation is logged and the walk goes on).
 */
export async function syncAllOutsideRooms(
  app: FastifyInstance,
  opts: { force?: boolean } = {}
): Promise<number> {
  if (!(await partnerTablesPresent())) return 0
  if (!(await db.schema.hasTable('nivaro_chat_outside_rooms'))) return 0
  const withRooms = (await db('nivaro_chat_outside_rooms').distinct('partner_org_id')) as Array<{
    partner_org_id: unknown
  }>
  const withPeople = (await db('nivaro_partner_members')
    .where({ status: 'active' })
    .distinct('org_id')) as Array<{ org_id: unknown }>
  const orgs = [
    ...new Set([
      ...withRooms.map((r) => up(r.partner_org_id)),
      ...withPeople.map((r) => up(r.org_id))
    ])
  ].filter((id) => UUID_RE.test(id))
  let n = 0
  for (const orgId of orgs) {
    try {
      await syncOutsideRooms(app, orgId, opts)
      n++
    } catch (err) {
      app.log?.warn?.({ err, orgId }, 'partner chat: an organisation could not be synced')
    }
  }
  return n
}

/** Tests only. */
export function _resetOutsideSync(): void {
  lastSync.clear()
}
