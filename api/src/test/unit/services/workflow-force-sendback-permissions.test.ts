import { beforeEach, describe, expect, it, vi } from 'vitest'

// core.workflow.force_move opens ONLY the owner-only rule; core.workflow.send_back_any opens ONLY
// the post-approval lock's administrator moves. Neither makes anyone admin, and a non-holder is
// refused exactly as before.

const h = vi.hoisted(() => ({ holds: new Set<string>(), locked: true }))

vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && h.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/record-access.js', () => ({
  TRANSITION_OWNER_REQUIRED: 'TRANSITION_OWNER_REQUIRED',
  // Not the step's owner: only an "admin" verdict lets the owner rule through.
  checkTransitionOwner: vi.fn(async (o: { isAdmin: boolean }) => ({
    allowed: o.isAdmin,
    message: 'Only the owner of the current step can make this move.',
    is_owner: false,
    is_creator: false
  }))
}))
vi.mock('../../../services/transition-requirements.js', () => ({
  evaluateTransitionRequirements: vi.fn(async () => null)
}))
vi.mock('../../../services/workflow-conditions.js', () => ({
  unmetConditionRules: vi.fn(() => []),
  fetchRecordForConditions: vi.fn(async () => ({}))
}))
vi.mock('../../../services/edit-lock.js', () => ({
  adminOnlyStateOf: vi.fn(async () => (h.locked ? { key: 'approved', label: 'Approved' } : null)),
  adminOnlyTransitionsFor: vi.fn(async () => new Set(['T-CANCEL']))
}))
vi.mock('../../../db/index.js', () => ({
  db: vi.fn(() => {
    const c: Record<string, unknown> = {}
    c.where = vi.fn(() => c)
    c.whereIn = vi.fn(() => c)
    c.select = vi.fn(async () => [])
    c.first = vi.fn(async () => ({ key: 'k', label: 'L' }))
    return c
  })
}))

import {
  adminOnlyMoveMessages,
  adminOnlyTransitionRefusal,
  manualTransitionRefusal,
  withoutAdminOnlyMoves
} from '../../../services/manual-transition-gate.js'

const user = { id: 'p', role: 'r1' } as never
const instance = { id: 'i1', current_state: 's1', completed_at: null }
const ownerOnly = { id: 't-next', from_state: 's1', required_roles: null, require_owner: true }
const cancel = { id: 't-cancel', from_state: null, required_roles: null }
const ask = (transition: Record<string, unknown>) =>
  manualTransitionRefusal({
    user,
    isAdmin: false,
    collection: 'workflows',
    item: '1',
    instance,
    transition: transition as never
  })

beforeEach(() => {
  h.holds.clear()
  h.locked = true
})

describe('core.workflow.force_move', () => {
  it('refuses an owner-only move to a non-holder, as before', async () => {
    expect((await ask(ownerOnly))?.body.code).toBe('TRANSITION_OWNER_REQUIRED')
  })

  it('lets a holder make an owner-only move on a step they do not own', async () => {
    h.holds.add('p:core.workflow.force_move')
    expect(await ask(ownerOnly)).toBe(null)
  })

  it('does not open the post-approval lock', async () => {
    h.holds.add('p:core.workflow.force_move')
    expect((await ask(cancel))?.body.code).toBe('ADMIN_ONLY_TRANSITION')
  })
})

describe('core.workflow.send_back_any', () => {
  const opts = { isAdmin: false, collection: 'workflows', item: '1', transitionId: 't-cancel' }

  it("refuses the lock's administrator moves to a non-holder, as before", async () => {
    expect((await adminOnlyTransitionRefusal({ ...opts, user }))?.body.code).toBe(
      'ADMIN_ONLY_TRANSITION'
    )
    expect((await ask(cancel))?.body.code).toBe('ADMIN_ONLY_TRANSITION')
  })

  it('lets a holder make them, and offers them', async () => {
    h.holds.add('p:core.workflow.send_back_any')
    expect(await adminOnlyTransitionRefusal({ ...opts, user })).toBe(null)
    expect(await ask(cancel)).toBe(null)
    const moves = [{ id: 't-cancel' }, { id: 't-other' }]
    expect((await adminOnlyMoveMessages({ ...opts, transitions: moves, user })).size).toBe(0)
    expect(await withoutAdminOnlyMoves({ ...opts, transitions: moves, user })).toHaveLength(2)
  })

  it('does not open the owner-only rule', async () => {
    h.holds.add('p:core.workflow.send_back_any')
    expect((await ask(ownerOnly))?.body.code).toBe('TRANSITION_OWNER_REQUIRED')
  })

  it('without a person the lock holds (a role preview)', async () => {
    h.holds.add('p:core.workflow.send_back_any')
    expect((await adminOnlyTransitionRefusal({ ...opts, user: null }))?.body.code).toBe(
      'ADMIN_ONLY_TRANSITION'
    )
    expect(
      await withoutAdminOnlyMoves({ ...opts, transitions: [{ id: 't-cancel' }], user: null })
    ).toHaveLength(0)
  })
})
