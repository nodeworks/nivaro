import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.pipelines.edit_owner_matrix and core.pipelines.edit are dropped from this release: every
// owner-matrix and pipeline-editor route is plain requireAdmin, whatever grants exist.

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
    req.user = { id: 'dddddddd-0000-4000-8000-00000000000d', role: 'r1' }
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

describe('core.pipelines.edit_owner_matrix is dropped this release: plain requireAdmin', () => {
  const G = 'CCCCCCCC-0000-4000-8000-000000000003'
  const ME = 'dddddddd-0000-4000-8000-00000000000d'
  const group = { id: G, template: T, state: S, filters: null, is_default: 0, priority: 0 }

  it('a non-holder is refused, as before', async () => {
    expect((await call('GET', `/pipelines/${T}/owner-groups`)).statusCode).toBe(403)
    expect((await call('GET', `/pipelines/${T}/owner-gaps`)).statusCode).toBe(403)
    expect(
      (await call('POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] })).statusCode
    ).toBe(403)
  })

  it('a person who holds the key (a grant row, an extension) is refused on every owner route', async () => {
    s.holds.add(KEY)
    s.first.nivaro_pipeline_owner_groups = group
    s.first.nivaro_user_groups = { id: 5, name: 'Ops' }
    s.rows.nivaro_users = [{ id: ME }]
    s.rows.nivaro_user_groups = [{ id: 5 }]
    for (const [method, url, body] of [
      ['GET', '/pipelines/owner-matrix/templates'],
      ['GET', `/pipelines/${T}/owner-matrix/outline`],
      ['GET', `/pipelines/${T}/owner-groups`],
      ['GET', `/pipelines/${T}/owner-gaps`],
      ['GET', `/pipelines/${T}/matrix`],
      ['POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] }],
      ['POST', `/pipelines/states/${S}/owner-groups`, { name: 'x' }],
      ['PATCH', `/pipelines/owner-groups/${G}`, { filters: [] }],
      ['DELETE', `/pipelines/owner-groups/${G}`],
      ['POST', `/pipelines/owner-groups/${G}/users`, { user: ME }],
      ['POST', `/pipelines/owner-groups/${G}/teams`, { team_id: 5 }],
      ['POST', `/pipelines/${T}/owner-groups/bulk-add`, { user_id: ME, group_ids: [1] }],
      ['POST', `/pipelines/${T}/owner-matrix/versions`],
      ['GET', `/pipelines/${T}/owner-matrix/sheet`],
      ['POST', `/pipelines/${T}/owner-groups/copy-project`, { field: 'p', from: 'a', to: 'b' }]
    ] as Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown?]>) {
      const r = await call(method, url, body)
      expect(r.statusCode, `${method} ${url}`).toBe(403)
    }
    expect(s.inserted).toEqual([])
  })

  it('an administrator still runs the owner matrix, previews over every record', async () => {
    s.isAdmin = true
    await call('POST', `/pipelines/${T}/owner-impact`, { state_id: S, filters: [] })
    await call('GET', `/pipelines/${T}/owner-gaps`)
    expect(s.impactOpts?.visible).toBeUndefined()
    expect(s.gapsOpts?.visible).toBeUndefined()
    s.first.nivaro_pipeline_owner_groups = group
    s.rows.nivaro_users = [{ id: ME }]
    s.first.nivaro_users = { id: ME, email: 'me@x', first_name: 'P', last_name: 'X' }
    expect(
      (await call('POST', `/pipelines/owner-groups/${G}/users`, { user: ME })).statusCode
    ).toBe(201)
    // Even for an administrator an owner id is a strict, existing id (the stored one is written).
    expect(
      (await call('POST', `/pipelines/owner-groups/${G}/users`, { user: `{${ME}}` })).statusCode
    ).toBe(400)
  })
})

describe('core.pipelines.edit is dropped this release: plain requireAdmin', () => {
  it('a person who holds the key (a grant row, an extension) is still refused', async () => {
    s.holds.add('core.pipelines.edit')
    expect((await call('GET', '/pipelines')).statusCode).toBe(403)
    expect((await call('GET', `/pipelines/${T}`)).statusCode).toBe(403)
    expect((await call('PATCH', `/pipelines/${T}`, { name: 'x' })).statusCode).toBe(403)
    expect((await call('POST', `/pipelines/${T}/states`, { key: 'x' })).statusCode).toBe(403)
  })
})
