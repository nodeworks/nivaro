import type { FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// core.pipelines.edit_owner_matrix never makes its holder an owner (final review I3): the
// helpers behind the owner-matrix routes, the sheet upload and version restore.

const h = vi.hoisted(() => ({ knex: null as unknown }))
vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db: h.knex }
})

const sa = await import('../../../services/owner-self-assign.js')
const k = () => h.knex as Knex

const ME = 'a0000000-0000-4000-8000-000000000001'
const G1 = 'G1000000-0000-4000-8000-000000000001'
const G2 = 'G2000000-0000-4000-8000-000000000002'
const holder = { isAdmin: false, user: { id: ME } } as unknown as FastifyRequest
const admin = { isAdmin: true, user: { id: ME } } as unknown as FastifyRequest

beforeAll(async () => {
  await k().schema.createTable('nivaro_user_group_members', (t) => {
    t.increments('id')
    t.integer('group_id')
    t.string('user', 36)
  })
  await k().schema.createTable('nivaro_pipeline_owner_group_users', (t) => {
    t.increments('id')
    t.string('group', 36)
    t.string('user', 36)
  })
  await k().schema.createTable('nivaro_pipeline_owner_group_teams', (t) => {
    t.increments('id')
    t.string('group', 36)
    t.integer('team_id')
  })
  await k()('nivaro_user_group_members').insert({ group_id: 5, user: ME })
  await k()('nivaro_pipeline_owner_group_teams').insert({ group: G2, team_id: 5 })
})
afterAll(async () => {
  await k().destroy()
})

describe('selfAssignRefusal', () => {
  it('refuses the holder themselves (any case) and a team they are in', async () => {
    expect((await sa.selfAssignRefusal(holder, { users: [ME.toUpperCase()] }))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    expect((await sa.selfAssignRefusal(holder, { teams: [5] }))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    expect(await sa.selfAssignRefusal(holder, { users: ['someone-else'], teams: [9] })).toBeNull()
  })
  it('never refuses an administrator', async () => {
    expect(await sa.selfAssignRefusal(admin, { users: [ME], teams: [5] })).toBeNull()
  })
})

describe('ownGroupEditRefusal', () => {
  it('refuses a group the holder owns through a team; allows one they do not', async () => {
    expect((await sa.ownGroupEditRefusal(holder, [G2]))?.code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    expect(await sa.ownGroupEditRefusal(holder, [G1])).toBeNull()
    await k()('nivaro_pipeline_owner_group_users').insert({ group: G1, user: ME })
    expect((await sa.ownGroupEditRefusal(holder, [G1]))?.code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    await k()('nivaro_pipeline_owner_group_users').where({ group: G1 }).delete()
  })
})

describe('matrixSelfAssignRefusal (version restore)', () => {
  const group = (id: string, filters: unknown) => ({
    id: id.toUpperCase(),
    state: 'S',
    filters: JSON.stringify(filters),
    is_default: 0,
    priority: 0
  })
  const live = {
    groups: [group(G1, [{ f: 'region', v: 'east' }]), group(G2, [{ f: 'region', v: 'west' }])],
    members: [],
    teams: [{ group: G2.toUpperCase(), team_id: 5 }]
  }

  it('a restore that leaves the holder as they are passes', async () => {
    expect(await sa.matrixSelfAssignRefusal(holder, live, live)).toBeNull()
  })
  it('a restore that adds the holder (or a team of theirs) is refused', async () => {
    const addsMe = { ...live, members: [{ group: G1.toUpperCase(), user: ME.toUpperCase() }] }
    expect((await sa.matrixSelfAssignRefusal(holder, live, addsMe))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    const addsTeam = { ...live, teams: [...live.teams, { group: G1.toUpperCase(), team_id: 5 }] }
    expect((await sa.matrixSelfAssignRefusal(holder, live, addsTeam))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
  })
  it('a restore that widens a group the holder owns through is refused', async () => {
    const widened = { ...live, groups: [live.groups[0], group(G2, [])] }
    expect((await sa.matrixSelfAssignRefusal(holder, live, widened))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    // Widening a group they do not own through is fine.
    const other = { ...live, groups: [group(G1, []), live.groups[1]] }
    expect(await sa.matrixSelfAssignRefusal(holder, live, other)).toBeNull()
  })
  it('an administrator may restore anything', async () => {
    const addsMe = { ...live, members: [{ group: G1.toUpperCase(), user: ME.toUpperCase() }] }
    expect(await sa.matrixSelfAssignRefusal(admin, live, addsMe)).toBeNull()
  })
})
