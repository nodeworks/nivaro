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
const G3 = 'G3000000-0000-4000-8000-000000000003'
const T = 'T0000000-0000-4000-8000-000000000001'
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
  await k().schema.createTable('nivaro_pipeline_owner_groups', (t) => {
    t.string('id', 36)
    t.string('template', 36)
    t.string('state', 36)
  })
  await k().schema.createTable('nivaro_users', (t) => {
    t.string('id', 36)
  })
  await k().schema.createTable('nivaro_user_groups', (t) => {
    t.increments('id')
    t.string('name')
  })
  await k()('nivaro_users').insert([{ id: ME }])
  await k()('nivaro_user_groups').insert([{ name: 'Ops' }, { name: 'Other' }])
  await k()('nivaro_pipeline_owner_groups').insert([
    { id: G1, template: T, state: 'S1' },
    { id: G2, template: T, state: 'S2' },
    { id: G3, template: T, state: 'S2' }
  ])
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
    expect(
      await sa.selfAssignRefusal(holder, {
        users: ['b0000000-0000-4000-8000-000000000009'],
        teams: [9]
      })
    ).toBeNull()
  })
  it('never refuses an administrator', async () => {
    expect(await sa.selfAssignRefusal(admin, { users: [ME], teams: [5] })).toBeNull()
  })
})

describe('ownGroupEditRefusal', () => {
  it('refuses any group of a step the holder owns in (through a team); allows another step', async () => {
    expect((await sa.ownGroupEditRefusal(holder, [G2]))?.code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    // G3 is not theirs, but sits in the same step as G2: re-matching it re-routes cells.
    expect((await sa.ownGroupEditRefusal(holder, [G3]))?.code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    expect(await sa.ownGroupEditRefusal(holder, [G1])).toBeNull()
    expect(await sa.ownGroupEditRefusal(admin, [G2])).toBeNull()
    await k()('nivaro_pipeline_owner_group_users').insert({ group: G1, user: ME })
    expect((await sa.ownGroupEditRefusal(holder, [G1]))?.code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    await k()('nivaro_pipeline_owner_group_users').where({ group: G1 }).delete()
  })
})

describe('canonical ids', () => {
  it('only strict uuids that exist; answers the stored spelling', async () => {
    expect(await sa.canonicalUserIds([ME.toUpperCase()])).toEqual({ ids: [ME] })
    for (const odd of [`{${ME}}`, ` ${ME}`, ME.replace(/-/g, ''), `urn:uuid:${ME}`, 42])
      expect(await sa.canonicalUserIds([odd])).toHaveProperty('bad')
    expect(await sa.canonicalUserIds(['b0000000-0000-4000-8000-000000000009'])).toHaveProperty(
      'missing'
    )
    expect(await sa.canonicalTeamIds([1, '2'])).toEqual({ ids: [1, 2] })
    expect(await sa.canonicalTeamIds(['01'])).toHaveProperty('bad')
    expect(await sa.canonicalTeamIds([99])).toHaveProperty('missing')
  })
  it('selfAssignRefusal fails closed on a value that is not a strict id', async () => {
    expect((await sa.selfAssignRefusal(holder, { users: [`{${ME}}`] }))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    expect((await sa.selfAssignRefusal(holder, { teams: ['5 '] }))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
  })
})

describe('matrixSelfAssignRefusal (version restore)', () => {
  const group = (id: string, filters: unknown) => ({
    id: id.toUpperCase(),
    state: id === G1 ? 'S1' : 'S2',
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
    // Widening a group in a step they own nothing in is fine.
    const other = { ...live, groups: [group(G1, []), live.groups[1]] }
    expect(await sa.matrixSelfAssignRefusal(holder, live, other)).toBeNull()
    // Adding, removing or re-matching ANOTHER group of their step is refused.
    const extra = { ...live, groups: [...live.groups, group(G3, [])] }
    expect((await sa.matrixSelfAssignRefusal(holder, live, extra))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
    expect((await sa.matrixSelfAssignRefusal(holder, extra, live))?.code).toBe(
      'SELF_ASSIGN_NOT_ALLOWED'
    )
  })
  it('an administrator may restore anything', async () => {
    const addsMe = { ...live, members: [{ group: G1.toUpperCase(), user: ME.toUpperCase() }] }
    expect(await sa.matrixSelfAssignRefusal(admin, live, addsMe)).toBeNull()
  })
})
