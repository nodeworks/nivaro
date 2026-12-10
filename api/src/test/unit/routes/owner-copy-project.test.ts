import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Copy one project's owner overrides to another: dry run stages the plan (writes
// nothing) → save bound to its hash (409 when the matrix moved), one apply after a
// stored owner-matrix version.

vi.mock('../../../middleware/authenticate.js', () => ({
  requireAdmin: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'ADMIN-1' }
    req.isAdmin = true
  },
  requireAdminOrPermission: () => async (req: { user?: unknown }) => {
    req.user = { id: 'ADMIN-1' }
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/config-live.js', () => ({ markConfigRead: vi.fn() }))
vi.mock('../../../services/pipeline-engine.js', () => ({ bustOwnerGroupCache: vi.fn() }))
const versions = vi.hoisted(() => ({ calls: 0, notes: [] as string[] }))
vi.mock('../../../services/owner-matrix-versions.js', () => ({
  snapshotOwnerMatrixVersion: vi.fn(async (_t: string, _u: string, note: string) => {
    versions.calls++
    versions.notes.push(note)
    return 4
  })
}))
const live = vi.hoisted(() => ({ order: [] as string[], announced: [] as unknown[] }))
vi.mock('../../../services/owner-change-live.js', () => ({
  ownerChangeBaseline: vi.fn(async () => {
    live.order.push('baseline')
    return 0
  }),
  announceOwnerChange: vi.fn((scope: unknown) => {
    live.order.push('announce')
    live.announced.push(scope)
  })
}))
vi.mock('../../../db/index.js', () => ({
  db: () => ({
    where: () => ({ select: async () => [{ collection: 'workflows' }] })
  })
}))
const state = vi.hoisted(() => ({
  hash: 'a'.repeat(64),
  applied: [] as unknown[],
  staleOnApply: false
}))
vi.mock('../../../services/owner-copy-project-db.js', () => {
  class OwnerCopyStaleError extends Error {}
  const f = (zone: string, project: string | null) => [
    { field: 'zone.name', op: 'eq', value: zone, id_value: 1 },
    ...(project ? [{ field: 'project.number', op: 'eq', value: project, id_value: 9 }] : [])
  ]
  const grp = (
    id: string,
    state: string,
    zone: string,
    project: string | null,
    users: string[]
  ) => ({
    id,
    state,
    name: null,
    filters: f(zone, project),
    is_default: false,
    sort: 0,
    priority: 0,
    users,
    teams: []
  })
  return {
    OwnerCopyStaleError,
    loadOwnerCopyContext: vi.fn(async (id: string) =>
      id === '00000000-0000-0000-0000-000000000404'
        ? null
        : {
            template: { id, name: 'Workflows' },
            states: [
              { id: 'S1', raw_id: 's1', key: 'review', label: 'Review', sort: 1 },
              { id: 'S2', raw_id: 's2', key: 'approve', label: 'Approve', sort: 2 }
            ],
            dimensions: [
              { field: 'zone.name', label: 'Zone', is_row_axis: true, required: false },
              { field: 'project.number', label: 'Project', is_row_axis: false, required: false }
            ],
            groups: [
              grp('BASE', 'S1', 'East', null, ['U-BASE']),
              grp('SRC1', 'S1', 'East', 'P-100', ['U-ANN']),
              grp('SRC2', 'S2', 'East', 'P-100', ['U-BOB']),
              grp('TGT', 'S2', 'East', 'P-200', ['U-CAT'])
            ],
            matrixHash: state.hash
          }
    ),
    namesForPlan: vi.fn(async () => ({
      people: [{ id: 'U-ANN', first_name: 'Ann', last_name: 'Lee', email: 'a@x', inactive: false }],
      teams: []
    })),
    applyOwnerCopy: vi.fn(async (_id: string, _hash: string, plan: unknown, states: unknown) => {
      if (state.staleOnApply) throw new OwnerCopyStaleError()
      live.order.push('apply')
      state.applied.push({ plan, states })
      return {
        groups_added: 1,
        groups_replaced: 0,
        people_added: 1,
        people_removed: 0,
        teams_added: 0,
        teams_removed: 0,
        inserted: [{ source: 'SRC1', id: 'NEW1' }],
        replaced: []
      }
    })
  }
})

import { ownerCopyProjectRoutes } from '../../../routes/owner-copy-project.js'

const TPL = '11111111-1111-1111-1111-111111111111'
const URL = `/api/pipelines/${TPL}/owner-groups/copy-project`

async function app() {
  const a = Fastify()
  await a.register(ownerCopyProjectRoutes, { prefix: '/api/pipelines' })
  return a
}

const body = (over: Record<string, unknown> = {}) => ({
  field: 'project.number',
  from: 'P-100',
  to: 'P-200',
  to_id_value: 20,
  ...over
})

beforeEach(() => {
  state.hash = 'a'.repeat(64)
  state.applied = []
  state.staleOnApply = false
  versions.calls = 0
  versions.notes = []
  live.order = []
  live.announced = []
})

describe('POST /pipelines/:id/owner-groups/copy-project', () => {
  it('dry run (the default) stages the plan and writes nothing', async () => {
    const a = await app()
    const res = await a.inject({ method: 'POST', url: URL, payload: body() })
    expect(res.statusCode).toBe(200)
    const d = res.json().data
    expect(d.plan_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(d.mode).toBe('skip')
    expect(d.row_field).toBe('zone.name')
    expect(d.counts).toMatchObject({ create: 1, skip: 1, replace: 0, source_groups: 2 })
    expect(
      d.items.map((i: { action: string; row_value: string }) => [i.action, i.row_value])
    ).toEqual([
      ['create', 'East'],
      ['skip', 'East']
    ])
    expect(d.states[0]).toEqual({ id: 'S1', key: 'review', label: 'Review', sort: 1 })
    expect(d.people[0].first_name).toBe('Ann')
    expect(state.applied).toEqual([])
    expect(versions.calls).toBe(0)
  })

  it('save with the staged hash writes once, after storing a version', async () => {
    const a = await app()
    const pre = await a.inject({ method: 'POST', url: URL, payload: body({ mode: 'replace' }) })
    const hash = pre.json().data.plan_hash
    expect(pre.json().data.counts.replace).toBe(1)
    const res = await a.inject({
      method: 'POST',
      url: URL,
      payload: body({ mode: 'replace', dry_run: false, plan_hash: hash })
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({ applied: true, version: 4, groups_added: 1 })
    expect(versions.calls).toBe(1)
    expect(versions.notes[0]).toContain('"P-100" to "P-200"')
    expect(state.applied).toHaveLength(1)
    // State ids are written as the database stores them.
    expect((state.applied[0] as { states: Map<string, string> }).states.get('S1')).toBe('s1')
    expect(live.order).toEqual(['baseline', 'apply', 'announce'])
    expect(live.announced).toEqual([{ collections: ['workflows'], reason: 'owner-copy-project' }])
  })

  it('a hash from another mode or a changed matrix → 409 with the fresh plan', async () => {
    const a = await app()
    const pre = await a.inject({ method: 'POST', url: URL, payload: body() })
    const hash = pre.json().data.plan_hash
    const other = await a.inject({
      method: 'POST',
      url: URL,
      payload: body({ mode: 'replace', dry_run: false, plan_hash: hash })
    })
    expect(other.statusCode).toBe(409)
    state.hash = 'b'.repeat(64)
    const res = await a.inject({
      method: 'POST',
      url: URL,
      payload: body({ dry_run: false, plan_hash: hash })
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('OWNER_COPY_STALE')
    expect(res.json().data.plan_hash).not.toBe(hash)
    expect(state.applied).toEqual([])
    expect(versions.calls).toBe(0)
  })

  it('a change inside the transaction → 409 and nothing announced', async () => {
    const a = await app()
    const hash = (await a.inject({ method: 'POST', url: URL, payload: body() })).json().data
      .plan_hash
    state.staleOnApply = true
    const res = await a.inject({
      method: 'POST',
      url: URL,
      payload: body({ dry_run: false, plan_hash: hash })
    })
    expect(res.statusCode).toBe(409)
    expect(live.announced).toEqual([])
  })

  it('refuses a save without a review, the same project, a row-axis or unknown field', async () => {
    const a = await app()
    const noHash = await a.inject({ method: 'POST', url: URL, payload: body({ dry_run: false }) })
    expect(noHash.json().code).toBe('NO_PREVIEW')
    const same = await a.inject({ method: 'POST', url: URL, payload: body({ to: 'P-100' }) })
    expect(same.json().code).toBe('SAME_PROJECT')
    const row = await a.inject({ method: 'POST', url: URL, payload: body({ field: 'zone.name' }) })
    expect(row.json().code).toBe('BAD_FIELD')
    const unknown = await a.inject({ method: 'POST', url: URL, payload: body({ field: 'nope' }) })
    expect(unknown.statusCode).toBe(400)
    const mode = await a.inject({ method: 'POST', url: URL, payload: body({ mode: 'merge' }) })
    expect(mode.statusCode).toBe(400)
    const missing = await a.inject({
      method: 'POST',
      url: '/api/pipelines/00000000-0000-0000-0000-000000000404/owner-groups/copy-project',
      payload: body()
    })
    expect(missing.statusCode).toBe(404)
    expect(state.applied).toEqual([])
  })
})
