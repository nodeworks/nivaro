import { beforeEach, describe, expect, it, vi } from 'vitest'

// ctx.transitions.onAfterMove (2026-12-15): a pipeline START changes a record's step without
// applyTransition — the shared start (GraphQL `workflow_start`, schema-builder) tells the
// after-move hooks where it landed (skip-resolved), a person's start or the engine's.

const m = vi.hoisted(() => ({
  existing: undefined as Record<string, unknown> | undefined,
  landing: null as null | { id: string; key: string; is_terminal: boolean },
  fire: vi.fn()
}))

vi.mock('../../../db/index.js', () => ({
  db: (table: string) => {
    const c: Record<string, unknown> = {}
    c.where = () => c
    c.first = async () =>
      table === 'nivaro_workflow_bindings'
        ? { template: 'T-WF', state_field: null }
        : table === 'nivaro_workflow_instances'
          ? m.existing
          : table === 'nivaro_workflow_states'
            ? { id: 'S-START', key: 'started', label: 'Started', is_terminal: false }
            : undefined
    c.insert = async () => {}
    c.update = async () => 1
    return c
  }
}))
vi.mock('../../../services/instance-guard.js', () => ({
  assertInstanceAccess: vi.fn(async () => {}),
  InstanceAccessError: class extends Error {}
}))
vi.mock('../../../services/instance-start.js', () => ({ writeStartHistory: vi.fn(async () => {}) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/chain-columns.js', () => ({ chainFields: async () => ({}) }))
vi.mock('../../../services/note-authorship.js', () => ({ originFields: async () => ({}) }))
vi.mock('../../../services/state-moved.js', () => ({ announceStateMoved: vi.fn(async () => {}) }))
vi.mock('../../../services/view-as-attribution.js', () => ({ noteViewAsHistory: vi.fn() }))
vi.mock('../../../services/record-transition.js', () => ({
  runRecordTransition: vi.fn(),
  serverMoveLog: {}
}))
vi.mock('../../../services/workflow-transitions.js', () => ({
  coerceBool: (v: unknown) => v === true || v === 1,
  resolveTransitionTarget: vi.fn(async () => m.landing)
}))
vi.mock('../../../services/transition-after-move.js', () => ({ fireAfterMove: m.fire }))

import { startWorkflowInstance } from '../../../services/workflow-mutations.js'

beforeEach(() => {
  m.existing = undefined
  m.landing = null
  m.fire.mockClear()
})

describe('startWorkflowInstance → after-move hooks', () => {
  it('a person’s start fires once, fromState null, in the skip-resolved step', async () => {
    m.landing = { id: 'S-REV', key: 'review', is_terminal: false }
    await startWorkflowInstance({
      collection: 'workflows',
      item: '7',
      actor: { id: 'U-1', role: 'R-1', isAdmin: false }
    })
    expect(m.fire).toHaveBeenCalledTimes(1)
    expect(m.fire).toHaveBeenCalledWith({
      collection: 'workflows',
      item: '7',
      fromState: null,
      toState: 'review',
      transitionId: null,
      automatic: false,
      user: { id: 'U-1', role: 'R-1' }
    })
  })

  it('a start no person drove is automatic and names nobody', async () => {
    await startWorkflowInstance({ collection: 'workflows', item: '8' })
    expect(m.fire).toHaveBeenCalledWith(
      expect.objectContaining({ toState: 'started', automatic: true, user: undefined })
    )
  })
})
