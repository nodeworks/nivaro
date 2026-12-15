import { beforeEach, describe, expect, it, vi } from 'vitest'

// Admin "Move to state": one record, a reason, no transition actions; a
// terminal target completes the instance, any other reopens it; auto rules
// re-run afterwards.

const store = {
  instance: null as null | Record<string, unknown>,
  updates: [] as Array<Record<string, unknown>>,
  history: [] as Array<Record<string, unknown>>
}
const STATES = [
  { id: 'S-PO', key: 'waiting_on_po', label: 'Waiting on PO', is_terminal: false },
  { id: 'S-DONE', key: 'completed', label: 'Completed', is_terminal: true },
  {
    id: 'S-FUS',
    key: 'waiting_on_oracle_submission',
    label: 'Waiting on Fusion Submission',
    is_terminal: 0
  }
]

function table(name: string) {
  const q: Record<string, any> = {}
  q.where = () => q
  q.first = async () => (name === 'nivaro_workflow_instances' ? store.instance : undefined)
  q.select = async () => (name === 'nivaro_workflow_states' ? STATES : [])
  q.update = async (patch: Record<string, unknown>) => {
    store.updates.push(patch)
    if (store.instance) Object.assign(store.instance, patch)
    return 1
  }
  q.insert = (row: Record<string, unknown>) => {
    store.history.push(row)
    return { returning: async () => [{ id: 77 }] }
  }
  return q
}

vi.mock('../../../db/index.js', () => ({
  db: Object.assign(vi.fn(table), {
    transaction: async (fn: (trx: unknown) => Promise<void>) => fn(table),
    raw: () => ''
  })
}))
vi.mock('../../../services/chain-columns.js', () => ({ chainFields: async () => ({}) }))
vi.mock('../../../services/note-authorship.js', () => ({
  originFields: async () => ({ origin: 'person' })
}))
const runAuto = vi.fn(async () => {})
const syncState = vi.fn(async (..._a: unknown[]): Promise<string | null> => null)
const aspectCalls: unknown[][] = []
const outcome = vi.fn(async (..._a: unknown[]) => {})
vi.mock('../../../services/workflow-transitions.js', () => ({
  runAutoTransitions: runAuto,
  syncStateField: syncState,
  applyAddendumOutcome: outcome
}))
vi.mock('../../../services/queue-materialization.js', () => ({
  syncMaterializedQueueItem: async () => {}
}))
vi.mock('../../../services/record-events.js', () => ({
  announceRecordAspect: (...a: unknown[]) => {
    aspectCalls.push(a)
  },
  announceAddendumChange: async () => {}
}))

import {
  MoveStateError,
  moveRecordToState,
  validateMoveReason
} from '../../../services/pipeline-move-state.js'
import {
  type AfterMoveEvent,
  clearAfterMoveHandlers,
  registerAfterMove
} from '../../../services/transition-after-move.js'

const base = {
  collection: 'nivaro_addendums',
  item: 'A1',
  reason: 'Completed too early',
  userId: 'admin-1'
}

beforeEach(() => {
  store.instance = { id: 'I1', template: 'T1', current_state: 'S-DONE', completed_at: new Date() }
  store.updates = []
  store.history = []
  runAuto.mockClear()
  outcome.mockClear()
  aspectCalls.length = 0
  syncState.mockClear()
  syncState.mockImplementation(async () => null)
  runAuto.mockImplementation(async () => {})
})

describe('moveRecordToState', () => {
  it('reopens a completed record in the chosen state and records who and why', async () => {
    const r = await moveRecordToState({ ...base, toState: 'waiting_on_po' })
    expect(store.updates[0]).toEqual({ current_state: 'S-PO', completed_at: null })
    expect(store.history[0]).toMatchObject({
      instance: 'I1',
      from_state: 'S-DONE',
      to_state: 'S-PO',
      transition: null,
      user: 'admin-1',
      comment: 'Moved by an administrator: Completed too early',
      origin: 'person'
    })
    expect(r).toMatchObject({
      from: { key: 'completed' },
      to: { key: 'waiting_on_po' },
      ended: null,
      history_id: 77
    })
    expect(syncState).toHaveBeenCalledWith(
      'nivaro_addendums',
      'A1',
      expect.objectContaining({ key: 'waiting_on_po' })
    )
    expect(runAuto).toHaveBeenCalledWith('nivaro_addendums', 'A1')
  })

  it('puts the mirrored state column in the same $state notice', async () => {
    syncState.mockImplementation(async () => 'request_state')
    await moveRecordToState({ ...base, toState: 'waiting_on_po' })
    expect(aspectCalls).toEqual([['nivaro_addendums', 'A1', '$state', 'request_state']])
  })

  it('completes the instance when the target is terminal, and runs no auto rules', async () => {
    store.instance!.current_state = 'S-PO'
    store.instance!.completed_at = null
    await moveRecordToState({ ...base, toState: 'S-DONE' })
    expect(store.updates[0].current_state).toBe('S-DONE')
    expect(store.updates[0].completed_at).toBeInstanceOf(Date)
    expect(runAuto).not.toHaveBeenCalled()
  })

  // prod 2026-12-03 CM27-80965: a move to Completed left the addendum a draft, nothing applied.
  it('an addendum moved to a terminal state is decided there, the admin approving', async () => {
    store.instance!.current_state = 'S-PO'
    store.instance!.completed_at = null
    await moveRecordToState({ ...base, toState: 'S-DONE' })
    expect(outcome).toHaveBeenCalledWith(
      { id: 'I1', item: 'A1' },
      expect.objectContaining({ key: 'completed', is_terminal: true }),
      'admin-1'
    )
  })

  it('a move that reopens, or a record that is not an addendum, decides nothing', async () => {
    await moveRecordToState({ ...base, toState: 'waiting_on_po' })
    store.instance = { id: 'I2', template: 'T1', current_state: 'S-PO', completed_at: null }
    await moveRecordToState({ ...base, collection: 'workflows', item: '7', toState: 'S-DONE' })
    expect(outcome).not.toHaveBeenCalled()
  })

  it('says where an auto rule took it next', async () => {
    runAuto.mockImplementation(async () => {
      store.instance!.current_state = 'S-DONE'
    })
    const r = await moveRecordToState({ ...base, toState: 'S-PO' })
    expect(r.ended).toEqual({ id: 'S-DONE', key: 'completed', label: 'Completed' })
  })

  it('fires the after-move hooks as the administrator’s own move (state keys)', async () => {
    const seen: AfterMoveEvent[] = []
    registerAfterMove('ext', async (e) => {
      seen.push(e)
    })
    try {
      await moveRecordToState({ ...base, toState: 'waiting_on_po' })
      await vi.waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]).toEqual({
        collection: 'nivaro_addendums',
        item: 'A1',
        fromState: 'completed',
        toState: 'waiting_on_po',
        transitionId: null,
        automatic: false,
        user: { id: 'admin-1' }
      })
    } finally {
      clearAfterMoveHandlers()
    }
  })

  it('refuses a state outside the pipeline, the current state, a missing pipeline and no reason', async () => {
    await expect(moveRecordToState({ ...base, toState: 'nope' })).rejects.toMatchObject({
      status: 400
    })
    await expect(moveRecordToState({ ...base, toState: 'completed' })).rejects.toThrow(
      /already in Completed/
    )
    store.instance = null
    await expect(moveRecordToState({ ...base, toState: 'S-PO' })).rejects.toMatchObject({
      status: 404
    })
    expect(() => validateMoveReason('  ok ')).toThrow(MoveStateError)
    expect(store.history).toHaveLength(0)
  })
})
