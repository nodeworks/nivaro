import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Special permissions, Task 22: the pipeline editor's "Who can make this move" saves a
// transition's required_roles as role ids and `perm:<key>` entries. POST and PATCH store
// the list exactly as sent (no normaliser drops a perm: entry) and answer it back parsed;
// null clears it; a PATCH that does not send it keeps the stored list.

const TEMPLATE = '590320D5-6249-463A-A63E-349CDA99D73F'
const rows = vi.hoisted(() => ({
  templates: [] as Array<Record<string, unknown>>,
  transitions: [] as Array<Record<string, unknown>>
}))

vi.mock('../../../middleware/authenticate.js', () => {
  const set = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'admin', role: 'R' }
    req.isAdmin = true
  }
  return {
    authenticate: vi.fn(set),
    requireAuth: vi.fn(set),
    requireAdmin: vi.fn(set),
    requireAdminOrPermission: () => vi.fn(set)
  }
})
vi.mock('../../../middleware/workspace.js', () => ({ resolveWorkspace: vi.fn(async () => {}) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/readiness.js', () => ({ registerReadinessCheck: vi.fn() }))
vi.mock('../../../lib/column-probe.js', () => ({ hasColumn: vi.fn(async () => true) }))
vi.mock('../../../services/workflow-template-versions.js', () => ({
  diffSnapshots: vi.fn(),
  readCurrentSnapshot: vi.fn(),
  restoreTemplateVersion: vi.fn(),
  snapshotTemplateVersion: vi.fn(async () => {})
}))
vi.mock('../../../db/index.js', () => {
  const tableOf = (t: string) =>
    t === 'nivaro_workflow_templates'
      ? rows.templates
      : t === 'nivaro_workflow_transitions'
        ? rows.transitions
        : []
  const db = vi.fn((table: string) => {
    let where: Record<string, unknown> = {}
    const pick = () =>
      tableOf(table).filter((r) => Object.entries(where).every(([k, v]) => r[k] === v))
    const c: Record<string, unknown> = {}
    c.where = vi.fn((w: Record<string, unknown>) => {
      where = { ...where, ...w }
      return c
    })
    for (const m of ['orderBy', 'select', 'whereIn', 'whereNull']) c[m] = vi.fn(() => c)
    c.first = vi.fn(async () => pick()[0])
    c.insert = vi.fn(async (row: Record<string, unknown>) => {
      tableOf(table).push({ ...row })
      return [1]
    })
    c.update = vi.fn(async (patch: Record<string, unknown>) => {
      for (const r of pick()) Object.assign(r, patch)
      return 1
    })
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(pick()).then(res)
    return c
  })
  return { db }
})

import { pipelinesRoutes } from '../../../routes/pipelines.js'

async function call(method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) {
  const app = Fastify({ logger: false })
  await app.register(pipelinesRoutes, { prefix: '/pipelines' })
  const res = await app.inject({ method, url, payload })
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

beforeEach(() => {
  rows.templates.length = 0
  rows.transitions.length = 0
  rows.templates.push({ id: TEMPLATE, name: 'Approval' })
})

describe('transition required_roles keeps perm: entries', () => {
  it('POST stores role ids and perm: entries as sent and answers them back', async () => {
    const res = await call('POST', `/pipelines/${TEMPLATE}/transitions`, {
      label: 'Approve',
      to_state: 'B1B2C3D4-0000-4000-8000-000000000002',
      required_roles: ['R-FIN', 'perm:efp.approve_big']
    })
    expect(res.status).toBe(201)
    expect(JSON.parse(String(rows.transitions[0].required_roles))).toEqual([
      'R-FIN',
      'perm:efp.approve_big'
    ])
    expect(res.body.data.required_roles).toEqual(['R-FIN', 'perm:efp.approve_big'])
  })

  it('PATCH replaces the list, keeps it when not sent, and null clears it', async () => {
    const created = await call('POST', `/pipelines/${TEMPLATE}/transitions`, {
      label: 'Approve',
      to_state: 'B1B2C3D4-0000-4000-8000-000000000002',
      required_roles: ['R-FIN']
    })
    const txId = String(rows.transitions[0].id)
    expect(created.status).toBe(201)

    const changed = await call('PATCH', `/pipelines/transitions/${txId}`, {
      required_roles: ['R-FIN', 'perm:efp.approve_big']
    })
    expect(changed.status).toBe(200)
    expect(changed.body.data.required_roles).toEqual(['R-FIN', 'perm:efp.approve_big'])

    // The editor's other fields alone: the stored list stays.
    const untouched = await call('PATCH', `/pipelines/transitions/${txId}`, { label: 'Approve it' })
    expect(untouched.body.data.required_roles).toEqual(['R-FIN', 'perm:efp.approve_big'])

    const cleared = await call('PATCH', `/pipelines/transitions/${txId}`, { required_roles: null })
    expect(rows.transitions[0].required_roles).toBeNull()
    expect(cleared.body.data.required_roles).toBeNull()
  })
})
