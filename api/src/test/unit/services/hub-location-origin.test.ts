import type { Knex } from 'knex'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: the change origin `location` lets the Hub's own location build
// carry changes on shared (Hub-owned) resources. Judged against real SQLite build rows
// (migration 587): creates / adopts / updates while the build runs, deletes of only what the
// build made (never what it adopted) while it is being removed, nothing in any other state.

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db, migrationsDir: '/nowhere' }
})

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { up } = await import('../../../db/migrations/587_hub_location_builds.js')
const { insertLocationBuild } = await import('../../../services/hub/location/store.js')
const { assertLocationOps, judgeOrigin } = await import(
  '../../../services/hub/providers/engine/gates.js'
)

import type { LocationStatus } from '../../../services/hub/location/types.js'
import type { PlanAction } from '../../../services/hub/providers/engine/contract.js'

async function build(status: LocationStatus): Promise<number> {
  return insertLocationBuild({
    key: `loc-${status}-${Math.random().toString(36).slice(2, 8)}`,
    connection_id: 1,
    kind: status === 'removing' ? 'removal' : 'build',
    driver_id: null,
    status,
    plan: { region: 'us-east-1' },
    plan_hash: 'h'.repeat(64),
    // 11 and 12 made, 13 adopted (also listed under resources, as the runner records it).
    made: { resources: { vpc: 11, subnet: 12, zone: 13 }, adopted: [13], change_ids: {} },
    steps: [],
    created_by: null
  })
}

const shared = (actions: PlanAction[], resourceIds: Array<number | null> = []) => ({
  scope: 'shared' as const,
  appId: null,
  environmentId: null,
  actions,
  resourceIds
})

const refusal = async (p: Promise<unknown>) => {
  const e = (await p.then(
    () => null,
    (err: unknown) => err
  )) as { code?: string } | null
  return e?.code ?? null
}

describe('change origin: location', () => {
  beforeAll(async () => {
    await up(db)
  })

  it('location origin creates shared resources while the build runs', async () => {
    const id = await build('running')
    const origin = { kind: 'location' as const, buildId: id }
    await expect(judgeOrigin(origin, shared(['create']))).resolves.toBeUndefined()
    await expect(
      judgeOrigin(origin, shared(['create', 'adopt', 'update'], [null, null, 11]))
    ).resolves.toBeUndefined()
  })

  it('refuses app scope', async () => {
    const id = await build('running')
    const code = await refusal(
      judgeOrigin(
        { kind: 'location', buildId: id },
        { scope: 'app', appId: 7, environmentId: 3, actions: ['create'], resourceIds: [null] }
      )
    )
    expect(code).toBe('ORIGIN_INVALID')
  })

  it('refuses delete while running', async () => {
    const id = await build('running')
    const origin = { kind: 'location' as const, buildId: id }
    expect(await refusal(judgeOrigin(origin, shared(['delete'], [11])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['create', 'delete'], [null, 11])))).toBe(
      'ORIGIN_INVALID'
    )
    // An empty change carries nothing.
    expect(await refusal(judgeOrigin(origin, shared([])))).toBe('ORIGIN_INVALID')
  })

  it('removing deletes only made resources', async () => {
    const id = await build('removing')
    const origin = { kind: 'location' as const, buildId: id }
    await expect(judgeOrigin(origin, shared(['delete', 'delete'], [11, 12]))).resolves.toBe(
      undefined
    )
    // Not the build's: another resource, one it adopted, or an op naming no resource.
    expect(await refusal(judgeOrigin(origin, shared(['delete'], [99])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['delete'], [13])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['delete'], [null])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['delete', 'delete'], [11, 99])))).toBe(
      'ORIGIN_INVALID'
    )
    // A removal makes and changes nothing.
    expect(await refusal(judgeOrigin(origin, shared(['create'])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['update'], [11])))).toBe('ORIGIN_INVALID')
  })

  it('refuses when the build is ready or missing', async () => {
    for (const status of ['ready', 'planned', 'failed', 'removed', 'interrupted'] as const) {
      const id = await build(status)
      const origin = { kind: 'location' as const, buildId: id }
      expect(await refusal(judgeOrigin(origin, shared(['create'])))).toBe('ORIGIN_INVALID')
      expect(await refusal(judgeOrigin(origin, shared(['delete'], [11])))).toBe('ORIGIN_INVALID')
    }
    expect(
      await refusal(judgeOrigin({ kind: 'location', buildId: 987_654 }, shared(['create'])))
    ).toBe('ORIGIN_INVALID')
  })

  // Review fix round 1: an adapter may plan a requested update as a replace (delete + make
  // anew), so the PLANNED ops are judged too (after planning and again at start/resume).
  const op = (kind: string, resourceId: number | null) => ({ kind, resourceId })

  it('refuses an update planned as a replace of an adopted part', async () => {
    const id = await build('running')
    const origin = { kind: 'location' as const, buildId: id }
    // The request (an update of the adopted zone) passes; the planned replace does not.
    await expect(judgeOrigin(origin, shared(['update'], [13]))).resolves.toBeUndefined()
    expect(await refusal(assertLocationOps(origin, [op('replace', 13)]))).toBe('ORIGIN_INVALID')
    expect(await refusal(assertLocationOps(origin, [op('replace', 99)]))).toBe('ORIGIN_INVALID')
    expect(await refusal(assertLocationOps(origin, [op('replace', null)]))).toBe('ORIGIN_INVALID')
    expect(await refusal(assertLocationOps(origin, [op('delete', 11)]))).toBe('ORIGIN_INVALID')
  })

  it('lets a running build re-make a part it made itself', async () => {
    const id = await build('running')
    const origin = { kind: 'location' as const, buildId: id }
    await expect(
      assertLocationOps(origin, [
        op('replace', 11),
        op('create', null),
        op('update', 13),
        op('noop', 12)
      ])
    ).resolves.toBeUndefined()
  })

  it('refuses a removal whose planned ops are not deletes of made parts', async () => {
    const id = await build('removing')
    const origin = { kind: 'location' as const, buildId: id }
    await expect(
      assertLocationOps(origin, [op('delete', 11), op('noop', 12)])
    ).resolves.toBeUndefined()
    expect(await refusal(assertLocationOps(origin, [op('delete', 11), op('update', 12)]))).toBe(
      'ORIGIN_INVALID'
    )
    expect(await refusal(assertLocationOps(origin, [op('replace', 11)]))).toBe('ORIGIN_INVALID')
    expect(await refusal(assertLocationOps(origin, [op('delete', 13)]))).toBe('ORIGIN_INVALID')
  })

  it('refuses a running build updating a shared resource that is not its own', async () => {
    const id = await build('running')
    const origin = { kind: 'location' as const, buildId: id }
    expect(await refusal(judgeOrigin(origin, shared(['update'], [99])))).toBe('ORIGIN_INVALID')
    expect(await refusal(judgeOrigin(origin, shared(['update'], [null])))).toBe('ORIGIN_INVALID')
  })

  it('reads a stored adopted: null as empty, refusing with ORIGIN_INVALID, never a TypeError', async () => {
    const id = await build('removing')
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({ made: JSON.stringify({ resources: null, adopted: null, change_ids: null }) })
    const origin = { kind: 'location' as const, buildId: id }
    expect(await refusal(judgeOrigin(origin, shared(['delete'], [11])))).toBe('ORIGIN_INVALID')
    expect(await refusal(assertLocationOps(origin, [op('delete', 11)]))).toBe('ORIGIN_INVALID')
    // adopted: null with real resources: the made parts are still the build's own.
    await db('nivaro_hub_location_builds')
      .where({ id })
      .update({ made: JSON.stringify({ resources: { vpc: 11 }, adopted: null }) })
    await expect(judgeOrigin(origin, shared(['delete'], [11]))).resolves.toBeUndefined()
  })

  it('ignores a change carried by any other origin', async () => {
    await expect(
      assertLocationOps({ kind: 'creation', creationId: 1 }, [op('delete', 1)])
    ).resolves.toBeUndefined()
  })
})
