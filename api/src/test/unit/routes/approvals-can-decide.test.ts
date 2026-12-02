import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

// GET /approvals/instances `can_decide` (Task 19): the decide route's own rule, so the page
// offers Approve / Reject only where the decision would land — approver, admin or
// core.workflow.approve_on_behalf, and never a step this person already decided (the 409).

const s = vi.hoisted(() => ({
  user: { id: 'user-approver', role: 'role-approver' } as { id: string; role: string },
  isAdmin: false,
  holds: new Set<string>(),
  decisions: [] as Array<Record<string, unknown>>
}))

vi.mock('../../../middleware/authenticate.js', () => ({
  requireAuth: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = s.user
    req.isAdmin = s.isAdmin
  }),
  authenticate: vi.fn(async () => {})
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/notification-channels.js', () => ({ notifyUser: vi.fn(async () => {}) }))
vi.mock('../../../services/permissions.js', () => ({ can: vi.fn(async () => true) }))
vi.mock('../../../routes/message-actions.js', () => ({ sendApprovalCard: vi.fn(async () => {}) }))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (_u: unknown, key: string) => s.holds.has(key))
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: vi.fn(async () => ({ permitted: true })),
  visibleIds: vi.fn(async (_g: unknown, ids: string[]) => new Set(ids)),
  checkTransitionOwner: vi.fn(async () => ({ allowed: false, is_owner: false, message: '' }))
}))

const INSTANCES = [
  // step 0 = the approver's role
  { id: 1, chain: 7, collection: 'orders', item: '1', current_step: 0, status: 'pending' },
  // step 1 = a named VP, not this person
  { id: 2, chain: 7, collection: 'orders', item: '2', current_step: 1, status: 'pending' },
  { id: 3, chain: 7, collection: 'orders', item: '3', current_step: 0, status: 'approved' }
]
const STEPS = [
  { id: 1, chain: 7, step_order: 0, approver: null, approver_role: 'role-approver' },
  { id: 2, chain: 7, step_order: 1, approver: 'user-vp', approver_role: null }
]

vi.mock('../../../db/index.js', () => ({
  db: vi.fn((table: string) => {
    const name = table.split(' ')[0]
    const rows = () =>
      name === 'nivaro_approval_instances'
        ? INSTANCES
        : name === 'nivaro_approval_chain_steps'
          ? STEPS
          : name === 'nivaro_approval_decisions'
            ? s.decisions
            : []
    const qb: Record<string, unknown> = {}
    for (const m of ['join', 'leftJoin', 'select', 'orderBy', 'where', 'whereIn', 'whereNull'])
      qb[m] = () => qb
    qb.first = async () => (name === 'orders' ? { id: 'x', user_created: 'someone' } : undefined)
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    qb.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(rows()).then(res, rej)
    return qb
  })
}))

import { approvalsRoutes } from '../../../routes/approvals.js'

async function list() {
  const app = Fastify({ logger: false })
  await app.register(approvalsRoutes, { prefix: '/approvals' })
  const res = await app.inject({ method: 'GET', url: '/approvals/instances' })
  expect(res.statusCode).toBe(200)
  return Object.fromEntries(
    (res.json().data as Array<{ id: number; can_decide: boolean }>).map((i) => [i.id, i.can_decide])
  )
}

afterEach(() => {
  s.user = { id: 'user-approver', role: 'role-approver' }
  s.isAdmin = false
  s.holds.clear()
  s.decisions = []
})

describe('GET /approvals/instances can_decide', () => {
  it("an approver: their step yes, someone else's no, a finished one no", async () => {
    expect(await list()).toEqual({ 1: true, 2: false, 3: false })
  })

  it('never a step they already decided (the decide route answers 409)', async () => {
    s.decisions = [{ instance: 1, step_order: 0, user: 'USER-APPROVER' }]
    expect((await list())[1]).toBe(false)
  })

  it('approve_on_behalf: a holder may decide the VP step too', async () => {
    s.holds.add('core.workflow.approve_on_behalf')
    expect(await list()).toEqual({ 1: true, 2: true, 3: false })
  })

  it('one instance that cannot be judged shows no buttons; the list still answers (0.3.230)', async () => {
    // A decision whose person cannot be read: judging instance 1 throws.
    s.decisions = [
      {
        instance: 1,
        step_order: 0,
        user: {
          toString() {
            throw new Error('unreadable')
          }
        }
      }
    ]
    expect(await list()).toEqual({ 1: false, 2: false, 3: false })
  })

  it('an administrator: every pending step', async () => {
    s.user = { id: 'admin-1', role: 'admin' }
    s.isAdmin = true
    expect(await list()).toEqual({ 1: true, 2: true, 3: false })
  })
})
