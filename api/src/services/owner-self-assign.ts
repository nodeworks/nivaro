import type { FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { selectInChunks, whereInList } from './db-batch.js'

/**
 * core.pipelines.edit_owner_matrix (special permission) never makes its holder an owner: a
 * non-admin holder may not add themselves, or a team they are in, to an owner group, and may
 * not change the group a record is matched to (filters, default, step, priority) for a group
 * they own through — directly or through a team. Owning a step decides who moves records there,
 * so "owner anywhere" is an administrator's call. Administrators are never refused here.
 */

export const SELF_ASSIGN_REFUSAL = {
  error:
    'You cannot make yourself an owner. An administrator has to add you, or a team you are in, to an owner group, or change a group you own through.',
  code: 'SELF_ASSIGN_NOT_ALLOWED'
} as const

export type SelfAssignRefusal = typeof SELF_ASSIGN_REFUSAL

const up = (v: unknown) => String(v ?? '').toUpperCase()

/** Who is asking, when the rule applies (a signed-in non-admin); else null. */
function holderId(req: FastifyRequest): string | null {
  if (req.isAdmin === true) return null
  const id = req.user?.id
  return id ? String(id) : null
}

/** The teams (nivaro_user_groups ids) this person is a member of. A read error throws. */
export async function teamsOf(userId: string): Promise<Set<number>> {
  const rows = (await db('nivaro_user_group_members')
    .where({ user: userId })
    .select('group_id')) as Array<{ group_id: number }>
  return new Set(rows.map((r) => Number(r.group_id)))
}

/**
 * Refuses (403 body) when a non-admin's change would put them, or a team they are in, into an
 * owner group. `users` / `teams` = what the change adds. Fails closed: a team read that fails
 * refuses when any team is named.
 */
export async function selfAssignRefusal(
  req: FastifyRequest,
  added: { users?: unknown[]; teams?: unknown[] }
): Promise<SelfAssignRefusal | null> {
  const me = holderId(req)
  if (!me) return null
  if ((added.users ?? []).some((u) => up(u) === up(me))) return SELF_ASSIGN_REFUSAL
  const teams = (added.teams ?? []).map(Number).filter(Number.isFinite)
  if (teams.length === 0) return null
  let mine: Set<number>
  try {
    mine = await teamsOf(me)
  } catch {
    return SELF_ASSIGN_REFUSAL
  }
  return teams.some((t) => mine.has(t)) ? SELF_ASSIGN_REFUSAL : null
}

/**
 * The owner groups (of `groupIds`) a person owns through: a direct member, or a member of a
 * linked team. Upper-case ids. A read error throws.
 */
export async function groupsOwnedThrough(userId: string, groupIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(groupIds.map(String))]
  const out = new Set<string>()
  if (ids.length === 0) return out
  const direct = (await selectInChunks(ids, 500, (chunk) =>
    whereInList(
      db('nivaro_pipeline_owner_group_users').where({ user: userId }),
      'group',
      chunk
    ).select('group')
  )) as Array<{ group: string }>
  for (const r of direct) out.add(up(r.group))
  const teams = await teamsOf(userId)
  if (teams.size > 0) {
    const linked = (await selectInChunks(ids, 500, (chunk) =>
      whereInList(
        whereInList(db('nivaro_pipeline_owner_group_teams'), 'team_id', [...teams]),
        'group',
        chunk
      ).select('group')
    )) as Array<{ group: string }>
    for (const r of linked) out.add(up(r.group))
  }
  return out
}

/**
 * Refuses a non-admin's change to how records match one of these groups (filters, default,
 * step, priority) or a merge out of it, when they own through it. Fails closed on a read error.
 */
export async function ownGroupEditRefusal(
  req: FastifyRequest,
  groupIds: string[]
): Promise<SelfAssignRefusal | null> {
  const me = holderId(req)
  if (!me || groupIds.length === 0) return null
  try {
    return (await groupsOwnedThrough(me, groupIds)).size > 0 ? SELF_ASSIGN_REFUSAL : null
  } catch {
    return SELF_ASSIGN_REFUSAL
  }
}

/** The group fields that decide which records a group owns. */
export const MATCH_FIELDS = ['filters', 'is_default', 'state', 'priority'] as const

type Snapshot = {
  groups: Array<Record<string, unknown>>
  members: Array<{ group: string; user: string }>
  teams: Array<{ group: string; team_id: number }>
}

/** A stored value by meaning: empty = null, JSON text parsed, booleans as 0/1. */
function meaning(v: unknown): string {
  let x = v
  if (typeof x === 'boolean') x = x ? 1 : 0
  if (typeof x === 'string') {
    const t = x.trim()
    if (t === '') x = null
    else
      try {
        x = JSON.parse(t)
      } catch {
        x = t
      }
  }
  if (x === undefined) x = null
  return JSON.stringify(x)
}

/**
 * Restoring an owner-matrix version (or any whole-matrix write): refused for a non-admin when,
 * in a group the holder owns through in `target` (directly or through a team they are in), the
 * holder's membership or team link is not live now, or that group is new or matches records
 * differently (filters, default, step, priority). Fails closed on a read error.
 */
export async function matrixSelfAssignRefusal(
  req: FastifyRequest,
  live: Snapshot,
  target: Snapshot
): Promise<SelfAssignRefusal | null> {
  const me = holderId(req)
  if (!me) return null
  let teams: Set<number>
  try {
    teams = await teamsOf(me)
  } catch {
    return SELF_ASSIGN_REFUSAL
  }
  const ME = up(me)
  const liveMembers = new Set(live.members.map((m) => `${up(m.group)}|${up(m.user)}`))
  const liveTeams = new Set(live.teams.map((t) => `${up(t.group)}|${Number(t.team_id)}`))
  const liveGroups = new Map(live.groups.map((g) => [up(g.id), g]))
  const mine = new Set<string>()
  for (const m of target.members)
    if (up(m.user) === ME) {
      if (!liveMembers.has(`${up(m.group)}|${ME}`)) return SELF_ASSIGN_REFUSAL
      mine.add(up(m.group))
    }
  for (const t of target.teams)
    if (teams.has(Number(t.team_id))) {
      if (!liveTeams.has(`${up(t.group)}|${Number(t.team_id)}`)) return SELF_ASSIGN_REFUSAL
      mine.add(up(t.group))
    }
  for (const g of target.groups) {
    const id = up(g.id)
    if (!mine.has(id)) continue
    const cur = liveGroups.get(id)
    if (!cur) return SELF_ASSIGN_REFUSAL
    for (const f of MATCH_FIELDS) {
      const a = f === 'state' ? up(cur[f]) : meaning(cur[f])
      const b = f === 'state' ? up(g[f]) : meaning(g[f])
      if (a !== b) return SELF_ASSIGN_REFUSAL
    }
  }
  return null
}
