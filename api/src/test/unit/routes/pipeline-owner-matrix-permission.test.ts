import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.pipelines.edit_owner_matrix: its holder reaches the owner matrix routes (and only those),
// and its previews (owner impact, owner gaps) count only the records the holder may see.

const T = 'AAAAAAAA-0000-4000-8000-000000000001'
const S = 'BBBBBBBB-0000-4000-8000-000000000002'
const KEY = 'core.pipelines.edit_owner_matrix'

const s = vi.hoisted(() => ({
  isAdmin: false,
  holds: new Set<string>(),
  impactOpts: null as null | { visible?: (c: string, items: string[]) => Promise<string[]> },
  gapsOpts: null as null | { visible?: (c: string, items: string[]) => Promise<string[]> },
  visible: new Set<string>(['1']),
  gatesThrow: false,
  /** Per table: what .first() answers and what awaiting the builder answers. */
  first: {} as Record<string, unknown>,
  rows: {} as Record<string, unknown[]>,
  inserted: [] as Array<{ table: string; row: unknown }>
}))

vi.mock('../../../middleware/authenticate.js', () => {
  const set = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'p', role: 'r1' }
    req.isAdmin = s.isAdmin
  }
  type Reply = { code: (n: number) => { send: (b: unknown) => unknown } }
  return {
    authenticate: vi.fn(set),
    requireAuth: vi.fn(set),
    requireAdmin: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }, reply: Reply) => {
      await set(req)
      if (!s.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
    }),
    requireAdminOrPermission: (key: string) =>
      vi.fn(async (req: { user?: unknown; isAdmin?: boolean }, reply: Reply) => {
        await set(req)
        if (!s.isAdmin && !s.holds.has(key)) return reply.code(403).send({ error: 'Forbidden' })
      })
  }
})
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (_u: unknown, key: string) => s.isAdmin || s.holds.has(key)),
  permissionsOf: vi.fn(async () => new Set(s.holds))
}))
vi.mock('../../../middleware/workspace.js', () => ({ resolveWorkspace: vi.fn(async () => {}) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/readiness.js', () => ({ registerReadinessCheck: vi.fn() }))
vi.mock('../../../services/owner-impact-access.js', () => ({
  ownerImpactFilterRefusal: vi.fn(async () => null)
}))
vi.mock('../../../services/owner-gap-explain.js', () => ({
  explainOwnerGapClusters: vi.fn(async (_id: string, c: unknown) => c)
}))
vi.mock('../../../services/pipeline-engine.js', async (orig) => ({
  ...(await orig<object>()),
  previewOwnerGroupImpact: vi.fn(async (_t: string, _s: string, _f: unknown, opts: unknown) => {
    s.impactOpts = (opts ?? {}) as never
    return { state_key: 'k', matched: 0, total_in_state: 0, sample: [] }
  }),
  analyzeOwnerGaps: vi.fn(async (_t: string, opts: unknown) => {
    s.gapsOpts = (opts ?? {}) as never
    return []
  })
}))
vi.mock('../../../services/record-access.js', async (orig) => ({
  ...(await orig<object>()),
  compileAccessGates: vi.fn(async () => {
    if (s.gatesThrow) throw new Error('gate read failed')
    return { permitted: true }
  }),
  visibleIds: vi.fn(
    async (_g: unknown, ids: string[]) => new Set(ids.filter((i) => s.visible.has(i)))
  )
}))
vi.mock('../../../db/index.js', () => {
  const db = vi.fn((table?: string) => {
    const t = String(table ?? '').split(' ')[0]
    const c: Record<string, unknown> = {}
    for (const m of [
      'where',
      'whereIn',
      'whereNull',
      'orderBy',
      'select',
      'join',
      'leftJoin',
      'groupBy',
      'count'
    ])
      c[m] = vi.fn(() => c)
    c.first = vi.fn(async () => s.first[t])
    c.insert = vi.fn((row: unknown) => {
      s.inserted.push({ table: t, row })
      c.returning = vi.fn(async () => [{ id: 7 }])
      return c
    })
    c.update = vi.fn(async () => 1)
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(s.rows[t] ?? []).then(res)
    return c
  })
  return { db }
})

import { pipelinesRoutes } from '../../../routes/pipelines.js'

async function call(method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: unknown) {
  const app = Fastify({ logger: false })
  await app.register(pipelinesRoutes, { prefix: '/pipelines' })
  return app.inject({ method, url, ...(payload ? { payload: payload as object } : {}) })
}

beforeEach(() => {
  s.isAdmin = false
  s.holds.clear()
  s.impactOpts = null
  s.gapsOpts = null
  s.visible = new Set(['1'])
  s.gatesThrow = false
  s.first = {}
  s.rows = {}
  s.inserted = []
})

describe('owner matrix routes', () => {
  it('stay closed to a non-holder, as before', async () => {
    expect((await call('GET', `/pipelines/${T}/owner-groups`)).statusCode).toBe(403)
    expect((await call('GET', `/pipelines/${T}/owner-gaps`)).statusCode).toBe(403)
    expect(
      (await call('POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] })).statusCode
    ).toBe(403)
  })

  it('open to a holder, while the rest of the pipeline editor stays closed', async () => {
    s.holds.add(KEY)
    expect((await call('GET', `/pipelines/${T}/owner-groups`)).statusCode).not.toBe(403)
    expect((await call('GET', `/pipelines/${T}/owner-gaps`)).statusCode).toBe(200)
    expect((await call('DELETE', `/pipelines/${T}`)).statusCode).toBe(403)
  })
})

describe('owner matrix outline (admin page for holders, Task 19)', () => {
  it('a holder lists pipelines and reads one outline; a non-holder gets neither', async () => {
    expect((await call('GET', '/pipelines/owner-matrix/templates')).statusCode).toBe(403)
    expect((await call('GET', `/pipelines/${T}/owner-matrix/outline`)).statusCode).toBe(403)
    s.holds.add(KEY)
    const list = await call('GET', '/pipelines/owner-matrix/templates')
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual({ data: [] })
    // The mocked db finds no template: 404, never the full editor read.
    expect((await call('GET', `/pipelines/${T}/owner-matrix/outline`)).statusCode).toBe(404)
    expect((await call('GET', `/pipelines/${T}`)).statusCode).toBe(403)
    expect((await call('GET', '/pipelines')).statusCode).toBe(403)
  })
})

describe('owner previews count only what the holder may see', () => {
  it('owner impact narrows to visible records for a holder, fails closed on error', async () => {
    s.holds.add(KEY)
    const r = await call('POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] })
    expect(r.statusCode).toBe(200)
    const visible = s.impactOpts?.visible
    expect(visible).toBeTypeOf('function')
    expect(await visible?.('orders', ['1', '2'])).toEqual(['1'])
    s.gatesThrow = true
    expect(await visible?.('orders', ['1', '2'])).toEqual([])
  })

  it('owner gaps narrow the same way', async () => {
    s.holds.add(KEY)
    await call('GET', `/pipelines/${T}/owner-gaps`)
    expect(await s.gapsOpts?.visible?.('orders', ['1', '2'])).toEqual(['1'])
  })

  it('an administrator counts every record', async () => {
    s.isAdmin = true
    await call('POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] })
    await call('GET', `/pipelines/${T}/owner-gaps`)
    expect(s.impactOpts?.visible).toBeUndefined()
    expect(s.gapsOpts?.visible).toBeUndefined()
  })
})

describe('a holder never makes themselves an owner (SELF_ASSIGN_NOT_ALLOWED)', () => {
  const G = 'CCCCCCCC-0000-4000-8000-000000000003'
  const group = { id: G, template: T, state: S, filters: null, is_default: 0, priority: 0 }
  const person = (id: string) => ({ id, email: `${id}@x`, first_name: 'P', last_name: 'X' })
  const ownRefusal = (r: { statusCode: number; json: () => { code?: string } }) => {
    expect(r.statusCode).toBe(403)
    expect(r.json().code).toBe('SELF_ASSIGN_NOT_ALLOWED')
  }

  beforeEach(() => {
    s.first.nivaro_pipeline_owner_groups = group
    s.first.nivaro_user_groups = { id: 5, name: 'Ops' }
  })

  it('adding themselves to a group is refused; adding someone else works', async () => {
    s.holds.add(KEY)
    s.first.nivaro_users = person('p')
    ownRefusal(await call('POST', `/pipelines/owner-groups/${G}/users`, { user: 'P' }))
    expect(s.inserted.filter((i) => i.table === 'nivaro_pipeline_owner_group_users')).toEqual([])
    s.first.nivaro_users = person('q')
    expect(
      (await call('POST', `/pipelines/owner-groups/${G}/users`, { user: 'q' })).statusCode
    ).toBe(201)
  })

  it('bulk-add of themselves is refused', async () => {
    s.holds.add(KEY)
    ownRefusal(
      await call('POST', `/pipelines/${T}/owner-groups/bulk-add`, { user_id: 'p', group_ids: [1] })
    )
  })

  it('linking a team they are in is refused; another team is fine', async () => {
    s.holds.add(KEY)
    s.rows.nivaro_user_group_members = [{ group_id: 5 }]
    ownRefusal(await call('POST', `/pipelines/owner-groups/${G}/teams`, { team_id: 5 }))
    s.rows.nivaro_user_group_members = [{ group_id: 9 }]
    expect(
      (await call('POST', `/pipelines/owner-groups/${G}/teams`, { team_id: 5 })).statusCode
    ).toBe(200)
  })

  it('changing the filters of a group they own through is refused; its name is not', async () => {
    s.holds.add(KEY)
    s.rows.nivaro_pipeline_owner_group_users = [{ group: G }]
    ownRefusal(await call('PATCH', `/pipelines/owner-groups/${G}`, { filters: [] }))
    ownRefusal(await call('PATCH', `/pipelines/owner-groups/${G}`, { is_default: true }))
    expect(
      (await call('PATCH', `/pipelines/owner-groups/${G}`, { name: 'Renamed' })).statusCode
    ).toBe(200)
    // A group they do not own through: filters may change.
    s.rows.nivaro_pipeline_owner_group_users = []
    expect((await call('PATCH', `/pipelines/owner-groups/${G}`, { filters: [] })).statusCode).toBe(
      200
    )
  })

  it('an administrator may add themselves', async () => {
    s.isAdmin = true
    s.first.nivaro_users = person('p')
    expect(
      (await call('POST', `/pipelines/owner-groups/${G}/users`, { user: 'p' })).statusCode
    ).toBe(201)
  })
})
