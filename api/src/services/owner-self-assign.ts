import type { FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { selectInChunks, whereInList } from './db-batch.js'

/**
 * core.pipelines.edit_owner_matrix (special permission) never makes its holder an owner: a
 * non-admin holder may not add themselves, or a team they are in, to an owner group, and may
 * not change how records are matched (filters, default, step, priority), delete or merge
 * groups, in a pipeline step where they own through any group — directly or through a team.
 * Every id compared or written is the canonical one the database stores. Owning a step decides who moves records there,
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

/** A strict 36-character uuid, exactly as sent (no braces, spaces, URN or missing dashes). */
export function isStrictUuid(v: unknown): v is string {
  return typeof v === 'string' && v.length === 36 && UUID_RE.test(v)
}

/** A strict positive whole number (a team id), exactly as sent. */
function teamIdOf(v: unknown): number | null {
  const n =
    typeof v === 'number' ? v : typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v) ? Number(v) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * The canonical ids of the people a change adds to owner groups, as nivaro_users stores them.
 * Every value must be a strict uuid (else `bad`) and name a person who exists (else `missing`).
 * What the check compares and what the write stores is the canonical id, never the sent text.
 */
export async function canonicalUserIds(
  raw: unknown[]
): Promise<{ ids: string[] } | { bad: unknown[] } | { missing: string[] }> {
  const bad = raw.filter((v) => !isStrictUuid(v))
  if (bad.length > 0) return { bad }
  const wanted = [...new Set((raw as string[]).map((v) => v.toLowerCase()))]
  if (wanted.length === 0) return { ids: [] }
  const rows = (await selectInChunks(wanted, 500, (chunk) =>
    whereInList(db('nivaro_users'), 'id', chunk).select('id')
  )) as Array<{ id: string }>
  const byLower = new Map(rows.map((r) => [String(r.id).toLowerCase(), String(r.id)]))
  const missing = wanted.filter((w) => !byLower.has(w))
  if (missing.length > 0) return { missing }
  return { ids: (raw as string[]).map((v) => byLower.get(v.toLowerCase()) as string) }
}

/** The canonical team ids (nivaro_user_groups) a change links: strict ids that exist. */
export async function canonicalTeamIds(
  raw: unknown[]
): Promise<{ ids: number[] } | { bad: unknown[] } | { missing: number[] }> {
  const parsed = raw.map(teamIdOf)
  const bad = raw.filter((_v, i) => parsed[i] === null)
  if (bad.length > 0) return { bad }
  const wanted = [...new Set(parsed as number[])]
  if (wanted.length === 0) return { ids: [] }
  const rows = (await selectInChunks(wanted, 500, (chunk) =>
    whereInList(db('nivaro_user_groups'), 'id', chunk).select('id')
  )) as Array<{ id: number }>
  const have = new Set(rows.map((r) => Number(r.id)))
  const missing = wanted.filter((w) => !have.has(w))
  if (missing.length > 0) return { missing }
  return { ids: parsed as number[] }
}

/**
 * Refuses (403 body) when a non-admin's change would put them, or a team they are in, into an
 * owner group. `users` / `teams` = what the change adds, as CANONICAL ids (canonicalUserIds /
 * canonicalTeamIds; a sheet plan's or a snapshot's ids are read from the database already).
 * Fails closed: a value that is not a strict id, or a team read that fails, refuses.
 */
export async function selfAssignRefusal(
  req: FastifyRequest,
  added: { users?: unknown[]; teams?: unknown[] }
): Promise<SelfAssignRefusal | null> {
  const me = holderId(req)
  if (!me) return null
  const users = added.users ?? []
  if (users.some((u) => !isStrictUuid(u))) return SELF_ASSIGN_REFUSAL
  if (users.some((u) => up(u) === up(me))) return SELF_ASSIGN_REFUSAL
  const raw = added.teams ?? []
  const teams = raw.map(teamIdOf)
  if (teams.some((t) => t === null)) return SELF_ASSIGN_REFUSAL
  if (teams.length === 0) return null
  let mine: Set<number>
  try {
    mine = await teamsOf(me)
  } catch {
    return SELF_ASSIGN_REFUSAL
  }
  return teams.some((t) => mine.has(t as number)) ? SELF_ASSIGN_REFUSAL : null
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
 * Refuses a non-admin's change to how records match these groups (filters, default, step,
 * priority), a delete or a merge out of them, when they own through ANY owner group of the same
 * pipeline step: a change to one group can re-route a cell to another group of that step, so the
 * whole step is judged (simplest safe rule). Fails closed on a read error.
 */
export async function ownGroupEditRefusal(
  req: FastifyRequest,
  groupIds: string[]
): Promise<SelfAssignRefusal | null> {
  const me = holderId(req)
  if (!me || groupIds.length === 0) return null
  try {
    const ids = [...new Set(groupIds.map(String))]
    const edited = (await selectInChunks(ids, 500, (chunk) =>
      whereInList(db('nivaro_pipeline_owner_groups'), 'id', chunk).select('id', 'template', 'state')
    )) as Array<{ id: string; template: string; state: string }>
    const steps = new Map<string, { template: string; state: string }>()
    for (const g of edited) steps.set(`${up(g.template)}|${up(g.state)}`, g)
    const sameStep = new Set<string>(ids)
    for (const { template, state } of steps.values()) {
      const rows = (await db('nivaro_pipeline_owner_groups')
        .where({ template, state })
        .select('id')) as Array<{ id: string }>
      for (const r of rows) sameStep.add(String(r.id))
    }
    return (await groupsOwnedThrough(me, [...sameStep])).size > 0 ? SELF_ASSIGN_REFUSAL : null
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
  const targetGroups = new Map(target.groups.map((g) => [up(g.id), g]))
  // Groups the holder owns through, now or after the restore (direct or through a team).
  const mine = new Set<string>()
  for (const snap of [live, target]) {
    for (const m of snap.members) if (up(m.user) === ME) mine.add(up(m.group))
    for (const t of snap.teams) if (teams.has(Number(t.team_id))) mine.add(up(t.group))
  }
  for (const m of target.members)
    if (up(m.user) === ME && !liveMembers.has(`${up(m.group)}|${ME}`)) return SELF_ASSIGN_REFUSAL
  for (const t of target.teams)
    if (teams.has(Number(t.team_id)) && !liveTeams.has(`${up(t.group)}|${Number(t.team_id)}`))
      return SELF_ASSIGN_REFUSAL
  // The steps they own in: any group there added, removed or matching differently re-routes
  // cells, so the restore must leave every group of those steps as it is now.
  const stepOf = (g: Record<string, unknown>) => up(g.state)
  const mySteps = new Set<string>()
  for (const id of mine) {
    const g = liveGroups.get(id) ?? targetGroups.get(id)
    if (g) mySteps.add(stepOf(g))
  }
  const ids = new Set([...liveGroups.keys(), ...targetGroups.keys()])
  for (const id of ids) {
    const cur = liveGroups.get(id)
    const next = targetGroups.get(id)
    const inMine = (cur && mySteps.has(stepOf(cur))) || (next && mySteps.has(stepOf(next)))
    if (!inMine) continue
    if (!cur || !next) return SELF_ASSIGN_REFUSAL
    for (const f of MATCH_FIELDS) {
      const a = f === 'state' ? up(cur[f]) : meaning(cur[f])
      const b = f === 'state' ? up(next[f]) : meaning(next[f])
      if (a !== b) return SELF_ASSIGN_REFUSAL
    }
  }
  return null
}
