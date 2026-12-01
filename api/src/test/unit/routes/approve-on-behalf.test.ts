import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.workflow.approve_on_behalf: a holder decides a step they are not the approver of, on a
// record they can open — never their own work (separation of duties).

const s = vi.hoisted(() => ({
  holds: new Set<string>(),
  visible: true,
  decisions: [] as Array<{ instance: number; user: string; step_order: number }>,
  record: { id: '42', user_created: 'creator-1' } as Record<string, unknown>,
  openInstance: { id: 'wi-1' } as { id: string } | null,
  owner: false
}))

vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && s.holds.has(`${String(user.id).toLowerCase()}:${key}`))
  )
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: vi.fn(async () => ({ permitted: true })),
  visibleIds: vi.fn(async (_g: unknown, ids: string[]) => new Set(s.visible ? ids : [])),
  checkTransitionOwner: vi.fn(async () => ({
    allowed: s.owner,
    is_owner: s.owner,
    message: ''
  }))
}))
vi.mock('../../../db/index.js', () => ({
  db: vi.fn((table: string) => {
    const qb = {
      where() {
        return qb
      },
      whereNull() {
        return qb
      },
      async select() {
        return table === 'nivaro_approval_decisions' ? s.decisions : []
      },
      first() {
        const v =
          table === 'nivaro_workflow_instances'
            ? s.openInstance
            : table === 'orders'
              ? s.record
              : undefined
        return Promise.resolve(v)
      }
    }
    return qb
  })
}))

import { mayDecideOnBehalf } from '../../../routes/approvals.js'

const KEY = 'core.workflow.approve_on_behalf'
const holder = { id: 'p', role: 'r1' } as never
const instance = (over: Record<string, unknown> = {}) =>
  ({
    id: 5,
    collection: 'orders',
    item: '42',
    status: 'pending',
    started_by: 'requester-1',
    current_step: 1,
    ...over
  }) as never

beforeEach(() => {
  s.holds.clear()
  s.holds.add(`p:${KEY}`)
  s.visible = true
  s.decisions = []
  s.record = { id: '42', user_created: 'creator-1' }
  s.openInstance = { id: 'wi-1' }
  s.owner = false
})

describe('approve on behalf', () => {
  it("lets a holder decide someone else's request on a record they can open", async () => {
    expect(await mayDecideOnBehalf(holder, instance())).toBe(true)
  })

  it('refuses a non-holder (an approver still decides through the approver rule)', async () => {
    s.holds.clear()
    expect(await mayDecideOnBehalf(holder, instance())).toBe(false)
  })

  it('refuses a record the holder cannot see', async () => {
    s.visible = false
    expect(await mayDecideOnBehalf(holder, instance())).toBe(false)
  })

  it('refuses their own request (case-insensitive)', async () => {
    expect(await mayDecideOnBehalf(holder, instance({ started_by: 'P' }))).toBe(false)
  })

  it('refuses a record they created', async () => {
    s.record = { id: '42', user_created: 'P' }
    expect(await mayDecideOnBehalf(holder, instance())).toBe(false)
  })

  it('refuses a record whose current pipeline step they own', async () => {
    s.owner = true
    expect(await mayDecideOnBehalf(holder, instance())).toBe(false)
  })

  it('refuses when they already decided an earlier step of the same request', async () => {
    s.decisions = [{ instance: 5, user: 'P', step_order: 0 }]
    expect(await mayDecideOnBehalf(holder, instance())).toBe(false)
  })

  it('refuses a request that is not pending', async () => {
    expect(await mayDecideOnBehalf(holder, instance({ status: 'approved' }))).toBe(false)
  })
})
