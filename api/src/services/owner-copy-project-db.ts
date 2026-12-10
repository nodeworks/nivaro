import { randomUUID } from 'node:crypto'
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { sqlDialect } from '../db/sql-dialect.js'
import { chunkArray, selectInChunks } from './db-batch.js'
import type { CopyFilter, CopyGroup, CopyPlan } from './owner-copy-plan.js'
import { readOwnerMatrix, snapshotHash } from './owner-matrix-versions.js'
import { coerceBool, isInactivePerson, parseJson, toJsonStr } from './pipeline-engine.js'

// Database side of "copy a project's owner overrides" (services/owner-copy-plan.ts):
// read the template's owner matrix as plan input, name the people / teams / steps
// a plan mentions, and write a plan in ONE transaction bound to the matrix hash.

export interface OwnerCopyContext {
  template: { id: string; name: string }
  /** id = upper-case (as plans carry it), raw_id = as the database stores it. */
  states: Array<{ id: string; raw_id: string; key: string; label: string; sort: number }>
  /** Dimension fields of this template: optional (context) ones and the row axis. */
  dimensions: Array<{
    field: string
    label: string | null
    is_row_axis: boolean
    required: boolean
  }>
  groups: CopyGroup[]
  matrixHash: string
}

const up = (v: unknown) => String(v ?? '').toUpperCase()

export async function loadOwnerCopyContext(
  templateId: string,
  knex: Knex = db
): Promise<OwnerCopyContext | null> {
  const template = (await knex('nivaro_workflow_templates')
    .where({ id: templateId })
    .first('id', 'name')) as { id: string; name: string } | undefined
  if (!template) return null
  const [stateRows, matrix] = await Promise.all([
    knex('nivaro_workflow_states')
      .where({ template: templateId })
      .orderBy('sort')
      .select('id', 'key', 'label', 'sort') as Promise<
      Array<{ id: string; key: string; label: string | null; sort: number | null }>
    >,
    readOwnerMatrix(templateId, knex)
  ])
  const groups: CopyGroup[] = matrix.groups.map((g) => ({
    id: up(g.id),
    state: up(g.state),
    name: (g.name as string | null) ?? null,
    filters: ((parseJson(g.filters as string) as CopyFilter[] | null) ?? []).filter(
      (f) => f && typeof f.field === 'string'
    ),
    is_default: coerceBool(g.is_default),
    sort: Number(g.sort ?? 0) || 0,
    priority: Number(g.priority ?? 0) || 0,
    ...('max_wip' in g
      ? { max_wip: g.max_wip == null || g.max_wip === '' ? null : Number(g.max_wip) }
      : {}),
    users: [],
    teams: []
  }))
  const byId = new Map(groups.map((g) => [g.id, g]))
  for (const m of matrix.members) byId.get(up(m.group))?.users.push(up(m.user))
  for (const t of matrix.teams) byId.get(up(t.group))?.teams.push(Number(t.team_id))
  return {
    template: { id: String(template.id), name: String(template.name ?? '') },
    states: stateRows.map((s) => ({
      id: up(s.id),
      raw_id: String(s.id),
      key: String(s.key ?? ''),
      label: String(s.label ?? s.key ?? ''),
      sort: Number(s.sort ?? 0)
    })),
    dimensions: matrix.dimensions.map((d) => ({
      field: String(d.field ?? ''),
      label: (d.label as string | null) ?? null,
      is_row_axis: coerceBool(d.is_row_axis),
      required: coerceBool(d.required)
    })),
    groups,
    matrixHash: snapshotHash(JSON.stringify(matrix))
  }
}

export interface CopyPerson {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  inactive: boolean
}
export interface CopyTeam {
  id: number
  name: string
  member_count: number
}

/** Names for every person and team a plan mentions (source and current target owners). */
export async function namesForPlan(
  plan: CopyPlan,
  knex: Knex = db
): Promise<{ people: CopyPerson[]; teams: CopyTeam[] }> {
  const userIds = [...new Set(plan.items.flatMap((i) => [...i.users, ...i.current_users]).map(up))]
  const teamIds = [...new Set(plan.items.flatMap((i) => [...i.teams, ...i.current_teams]))]
  const people = (
    (await selectInChunks(userIds, 500, (chunk) =>
      knex('nivaro_users')
        .whereIn('id', chunk)
        .select('id', 'email', 'first_name', 'last_name', 'status', 'is_redacted')
    )) as Array<Record<string, unknown>>
  ).map((p) => ({
    id: up(p.id),
    first_name: (p.first_name as string | null) ?? null,
    last_name: (p.last_name as string | null) ?? null,
    email: (p.email as string | null) ?? null,
    inactive: isInactivePerson(p as Parameters<typeof isInactivePerson>[0])
  }))
  let teams: CopyTeam[] = []
  if (teamIds.length) {
    try {
      const rows = (await selectInChunks(teamIds, 500, (chunk) =>
        knex('nivaro_user_groups as t')
          .leftJoin('nivaro_user_group_members as m', 'm.group_id', 't.id')
          .whereIn('t.id', chunk)
          .groupBy('t.id', 't.name')
          .count('m.id as member_count')
          .select('t.id', 't.name')
      )) as Array<{ id: number; name: string; member_count: number | string }>
      teams = rows.map((t) => ({
        id: Number(t.id),
        name: String(t.name ?? ''),
        member_count: Number(t.member_count ?? 0)
      }))
    } catch {
      teams = []
    }
  }
  return { people, teams }
}

/**
 * Lock the pipeline's template row for the rest of the transaction, so two copies saved at
 * once run one after the other: the second re-reads the matrix after the first committed and
 * fails its hash check instead of inserting the same groups again. SQL Server: UPDLOCK +
 * HOLDLOCK; Postgres / MySQL / MariaDB: FOR UPDATE; SQLite has one writer at a time and
 * refuses FOR UPDATE, so it takes none.
 */
export async function lockTemplateRow(trx: Knex.Transaction, templateId: string): Promise<void> {
  const dialect = sqlDialect(trx)
  if (dialect === 'sqlite') return
  if (dialect === 'mssql') {
    await trx.raw(
      'SELECT id FROM nivaro_workflow_templates WITH (UPDLOCK, HOLDLOCK) WHERE id = ?',
      [templateId]
    )
    return
  }
  await trx('nivaro_workflow_templates').where({ id: templateId }).forUpdate().first('id')
}

export class OwnerCopyStaleError extends Error {
  constructor() {
    super('The owner matrix changed since this preview')
  }
}

export interface OwnerCopyApplyResult {
  groups_added: number
  groups_replaced: number
  people_added: number
  people_removed: number
  teams_added: number
  teams_removed: number
  /** New group id per source group id. */
  inserted: Array<{ source: string; id: string }>
  /** Stored id of the target group each replace changed, per source group id. */
  replaced: Array<{ source: string; id: string }>
}

/**
 * Write a copy plan in ONE transaction. The matrix is read again inside it and
 * must still hash to `matrixHash` (what the preview was computed on), else
 * OwnerCopyStaleError and nothing is written. Only 'create' and 'replace' items
 * write; a replace touches only its target group.
 */
export async function applyOwnerCopy(
  templateId: string,
  matrixHash: string,
  plan: CopyPlan,
  stateIds: Map<string, string>,
  knex: Knex = db
): Promise<OwnerCopyApplyResult> {
  const result: OwnerCopyApplyResult = {
    groups_added: 0,
    groups_replaced: 0,
    people_added: 0,
    people_removed: 0,
    teams_added: 0,
    teams_removed: 0,
    inserted: [],
    replaced: []
  }
  await knex.transaction(async (trx) => {
    // Lock first, then re-read and compare: a concurrent save waits here and then sees the
    // matrix this one wrote.
    await lockTemplateRow(trx, templateId)
    const live = await readOwnerMatrix(templateId, trx)
    if (snapshotHash(JSON.stringify(live)) !== matrixHash) throw new OwnerCopyStaleError()

    // The matrix snapshot upper-cases ids; MySQL/MariaDB/SQLite keep the case a row was written
    // with and the owner resolver matches group ids exactly in JS. Every group id written is
    // the one the group row stores.
    const storedGroups = (await trx('nivaro_pipeline_owner_groups')
      .where({ template: templateId })
      .select('id')) as Array<{ id: string }>
    const groupId = new Map(storedGroups.map((r) => [up(r.id), String(r.id)]))

    // Plans carry upper-case ids (the matrix snapshot's form): every id written is the one
    // the database stores. A person no longer there is not written.
    const wanted = [...new Set(plan.items.flatMap((i) => i.users).map(up))]
    const userRows = (await selectInChunks(wanted, 500, (chunk) =>
      trx('nivaro_users').whereIn('id', chunk).select('id')
    )) as Array<{ id: string }>
    const userId = new Map(userRows.map((r) => [up(r.id), String(r.id)]))
    const users = (xs: string[]) => xs.map((u) => userId.get(up(u))).filter((u): u is string => !!u)

    const groupRows: Array<Record<string, unknown>> = []
    const memberRows: Array<{ group: string; user: string }> = []
    const teamRows: Array<{ group: string; team_id: number }> = []
    for (const it of plan.items) {
      if (it.action === 'create') {
        const id = randomUUID()
        result.inserted.push({ source: it.source_group_id, id })
        groupRows.push({
          id,
          template: templateId,
          state: stateIds.get(up(it.state)) ?? it.state,
          name: it.name,
          filters: toJsonStr(it.filters),
          is_default: 0,
          sort: it.sort,
          priority: it.priority,
          ...(it.max_wip !== undefined ? { max_wip: it.max_wip } : {})
        })
        for (const user of users(it.users)) memberRows.push({ group: id, user })
        for (const team_id of it.teams) teamRows.push({ group: id, team_id })
      } else if (it.action === 'replace' && it.target_group_id) {
        const gid = groupId.get(up(it.target_group_id))
        // The hash check above proved the group is there; a missing one means the plan lied.
        if (!gid) throw new OwnerCopyStaleError()
        result.replaced.push({ source: it.source_group_id, id: gid })
        // The group keeps its own priority (it must keep winning its cell): only the WIP limit
        // and the owners are the source's.
        if (it.max_wip !== undefined)
          await trx('nivaro_pipeline_owner_groups')
            .where({ id: gid, template: templateId })
            .update({ max_wip: it.max_wip })
        // Current links as stored (ids in their stored case), so the deletes name them exactly.
        const linked = (await trx('nivaro_pipeline_owner_group_users')
          .where({ group: gid })
          .select('user')) as Array<{ user: string }>
        const keepUsers = new Set(it.users.map(up))
        const dropUsers = linked.map((r) => String(r.user)).filter((u) => !keepUsers.has(up(u)))
        for (const chunk of chunkArray(dropUsers, 500))
          result.people_removed += await trx('nivaro_pipeline_owner_group_users')
            .where({ group: gid })
            .whereIn('user', chunk)
            .delete()
        const keepTeams = new Set(it.teams)
        const dropTeams = it.current_teams.filter((t) => !keepTeams.has(t))
        for (const chunk of chunkArray(dropTeams, 500))
          result.teams_removed += await trx('nivaro_pipeline_owner_group_teams')
            .where({ group: gid })
            .whereIn('team_id', chunk)
            .delete()
        const hasUser = new Set(linked.map((r) => up(r.user)))
        for (const user of users(it.users))
          if (!hasUser.has(up(user))) memberRows.push({ group: gid, user })
        const hasTeam = new Set(it.current_teams)
        for (const team_id of it.teams)
          if (!hasTeam.has(team_id)) teamRows.push({ group: gid, team_id })
        result.groups_replaced++
      }
    }
    for (const chunk of chunkArray(groupRows, 100)) {
      await trx('nivaro_pipeline_owner_groups').insert(chunk)
      result.groups_added += chunk.length
    }
    for (const chunk of chunkArray(memberRows, 500)) {
      await trx('nivaro_pipeline_owner_group_users').insert(chunk)
      result.people_added += chunk.length
    }
    for (const chunk of chunkArray(teamRows, 500)) {
      await trx('nivaro_pipeline_owner_group_teams').insert(chunk)
      result.teams_added += chunk.length
    }
  })
  return result
}
