import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The simulate panel's role_pass uses the gate's own rule (Tasks 6/13 review): role ids
// case-blind, a held `perm:` entry passes, a non-holder does not.

const who = vi.hoisted(() => ({ admin: false, hidden: new Set<string>() }))

vi.mock('../../../middleware/authenticate.js', () => {
  const set = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'u-paul', role: 'role-approver' }
    req.isAdmin = who.admin
  }
  const admin = async (
    req: { user?: unknown; isAdmin?: boolean },
    reply: { code: (n: number) => { send: (b: unknown) => unknown } }
  ) => {
    await set(req)
    if (!who.admin) return reply.code(403).send({ error: 'Forbidden' })
  }
  return {
    authenticate: vi.fn(set),
    requireAuth: vi.fn(set),
    requireAdmin: vi.fn(admin),
    requireAdminOrPermission: () => vi.fn(admin)
  }
})
const held = vi.hoisted(() => new Set<string>())
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async () => new Set(held)),
  hasPermission: vi.fn(async (_u: unknown, key: string) => held.has(key))
}))
vi.mock('../../../middleware/workspace.js', () => ({ resolveWorkspace: vi.fn(async () => {}) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/readiness.js', () => ({ registerReadinessCheck: vi.fn() }))
vi.mock('../../../services/instance-guard.js', () => {
  class InstanceAccessError extends Error {
    statusCode: number
    constructor(code: number, msg: string) {
      super(msg)
      this.statusCode = code
    }
  }
  return {
    InstanceAccessError,
    assertInstanceAccess: vi.fn(async (_u: unknown, _a: unknown, _c: string, item: string) => {
      if (who.hidden.has(item)) throw new InstanceAccessError(404, 'Not found')
    }),
    instanceAccessAllowed: vi.fn(async () => true)
  }
})
vi.mock('../../../services/permissions.js', () => ({
  can: vi.fn(async () => true),
  getAllowedFields: vi.fn(async () => ['id', 'amount'])
}))
vi.mock('../../../services/record-access.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  compileAccessGates: vi.fn(async () => ({})),
  visibleIds: vi.fn(
    async (_g: unknown, ids: string[]) => new Set(ids.filter((i) => !who.hidden.has(i)))
  )
}))
vi.mock('../../../services/pipeline-engine.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveStateOwnersBatch: vi.fn(async () => new Map())
}))
vi.mock('../../../services/branch-instances.js', () => ({
  findRecordInstance: vi.fn(async () => ({
    id: 'inst-1',
    template: 'tpl-1',
    collection: 'workflows',
    item: '1',
    current_state: 'S1',
    completed_at: null
  }))
}))
vi.mock('../../../services/workflow-conditions.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchRecordForConditions: vi.fn(async () => ({ amount: 500, secret_note: 'hidden' }))
}))

const instanceRows = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../../../db/index.js', () => {
  const db = vi.fn((t: string) => {
    const rows =
      t === 'nivaro_workflow_bindings'
        ? [{ template: 'tpl-1', collection: 'workflows' }]
        : t === 'nivaro_workflow_instances as i'
          ? instanceRows
          : t === 'nivaro_workflow_transitions'
            ? [
                { id: 'T1', from_state: 'S1', to_state: 'S2', required_roles: '["ROLE-APPROVER"]' },
                {
                  id: 'T2',
                  from_state: 'S1',
                  to_state: 'S2',
                  required_roles: '["perm:custom.go"]'
                },
                { id: 'T3', from_state: 'S1', to_state: 'S2', required_roles: '["role-other"]' }
              ]
            : []
    const c: Record<string, unknown> = {}
    for (const m of [
      'where',
      'whereIn',
      'whereNull',
      'whereNotNull',
      'leftJoin',
      'join',
      'select',
      'orderBy',
      'groupBy',
      'max',
      'count',
      'modify'
    ])
      c[m] = vi.fn((arg?: unknown) => {
        if (m === 'modify' && typeof arg === 'function') (arg as (q: unknown) => void)(c)
        return c
      })
    c.first = vi.fn(async () => rows[0])
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(res, rej)
    c.catch = () => Promise.resolve(rows)
    return c
  })
  return { db }
})

import { pipelinesRoutes } from '../../../routes/pipelines.js'

async function rolePass(): Promise<Record<string, boolean>> {
  const app = Fastify({ logger: false })
  await app.register(pipelinesRoutes, { prefix: '/pipelines' })
  const res = await app.inject({
    method: 'POST',
    url: '/pipelines/simulate',
    payload: { collection: 'workflows', item_id: 1 }
  })
  await app.close()
  expect(res.statusCode).toBe(200)
  const txs = JSON.parse(res.body).data.transitions as Array<{ id: string; role_pass: boolean }>
  return Object.fromEntries(txs.map((t) => [t.id, t.role_pass]))
}

beforeEach(() => {
  who.admin = false
  held.clear()
})

describe('POST /pipelines/simulate role_pass', () => {
  it('a listed role passes in any case; a perm: move only for its holder', async () => {
    expect(await rolePass()).toEqual({ T1: true, T2: false, T3: false })
    held.add('custom.go')
    expect(await rolePass()).toEqual({ T1: true, T2: true, T3: false })
  })
})
