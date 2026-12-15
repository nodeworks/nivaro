import { beforeEach, describe, expect, it, vi } from 'vitest'

// `ctx.transitions.onAfterMove` (Funding Authorizations, 2026-12-15): a normal pipeline move writes
// the state with a raw update (no item hooks fire) and `registerCheck` only runs on manual moves,
// so an extension that keeps figures current from a record's step needs its own after-move hook.
// It fires after the move landed, is never awaited by the move, and a throwing handler only logs.

const state = vi.hoisted(() => ({
  binding: null as Record<string, unknown> | null,
  startState: null as Record<string, unknown> | null,
  existing: undefined as Record<string, unknown> | undefined,
  captured: null as null | ((ctx: unknown) => Promise<void> | void)
}))

vi.mock('../../../hooks/registry.js', () => ({
  hooks: {
    after: (_c: string, _a: string, fn: (ctx: unknown) => Promise<void> | void) => {
      state.captured = fn
    }
  }
}))
// Effects run at once (no unit of work in a test).
vi.mock('../../../services/unit-of-work.js', () => ({
  deferEffect: (_l: string, run: () => Promise<unknown>) => Promise.resolve(run()).then(() => {})
}))
vi.mock('../../../services/instance-start.js', () => ({ writeStartHistory: vi.fn(async () => {}) }))
vi.mock('../../../services/error-tracking.js', () => ({ trackError: vi.fn(async () => {}) }))
vi.mock('../../../services/workflow-transitions.js', () => ({
  emitWorkflowStartEvent: vi.fn(async () => {}),
  syncStateField: vi.fn(async () => null)
}))
vi.mock('../../../db/index.js', () => ({
  db: (table: string) => {
    const c: Record<string, unknown> = {}
    c.where = (w: { id?: string }) => {
      c.id = w?.id
      return c
    }
    c.orderBy = () => c
    c.first = async () =>
      table === 'nivaro_workflow_bindings'
        ? state.binding
        : table === 'nivaro_workflow_states'
          ? // the autostart read, and the id → key lookup of fireAfterMove
            c.id && c.id !== state.startState?.id
            ? { key: `key-of-${c.id}` }
            : state.startState
          : table === 'nivaro_workflow_instances'
            ? state.existing
            : undefined
    c.insert = async () => {}
    return c
  }
}))

import { registerPipelineAutostartHooks } from '../../../hooks/pipeline-autostart.js'
import type { StartStateRun } from '../../../services/start-state.js'
import {
  type AfterMoveEvent,
  clearAfterMoveHandlers,
  fireAfterMove,
  registerAfterMove
} from '../../../services/transition-after-move.js'
import { clearTransitionChecks } from '../../../services/transition-checks.js'

const MOVE = {
  collection: 'workflows',
  item: '42',
  fromState: 'review',
  toState: 'approved',
  transitionId: 'T-1',
  automatic: false,
  user: { id: 'U-1', role: 'R-1' }
}

beforeEach(() => {
  clearAfterMoveHandlers()
  clearTransitionChecks()
  vi.restoreAllMocks()
  state.existing = undefined
  state.binding = {
    collection: 'workflows',
    template: 'T-WF',
    auto_start: true,
    auto_start_state: 'S-ER',
    state_field: null
  }
  state.startState = { id: 'S-ER', key: 'engineering_review', is_initial: false }
})

describe('transition after-move handlers', () => {
  it('fires every registered handler once with state keys', async () => {
    const a = vi.fn(async (_e: AfterMoveEvent) => {})
    const b = vi.fn(async (_e: AfterMoveEvent) => {})
    registerAfterMove('ext-a', a)
    registerAfterMove('ext-b', b)
    fireAfterMove(MOVE)
    await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(1))
    expect(a).toHaveBeenCalledTimes(1)
    expect(a).toHaveBeenCalledWith(MOVE)
    expect(b).toHaveBeenCalledWith(MOVE)

    // A caller holding state IDS gets them looked up as keys.
    a.mockClear()
    fireAfterMove({ ...MOVE, fromState: { id: 'S-A' }, toState: { id: 'S-B' } })
    await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1))
    expect(a).toHaveBeenCalledWith({ ...MOVE, fromState: 'key-of-S-A', toState: 'key-of-S-B' })
  })

  it('a throwing handler is logged and does not reject fireAfterMove', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const after = vi.fn(async () => {})
    registerAfterMove('boom', async () => {
      throw new Error('kaput')
    })
    registerAfterMove('sync-boom', (() => {
      throw new Error('sync kaput')
    }) as never)
    registerAfterMove('fine', after)
    expect(() => fireAfterMove(MOVE)).not.toThrow()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
    expect(after).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls.map((c) => c.join(' '))
    expect(logged.some((l) => l.includes('boom') && l.includes('kaput'))).toBe(true)
    expect(logged.some((l) => l.includes('sync-boom') && l.includes('sync kaput'))).toBe(true)
  })

  it('re-registering an extension replaces its handler', async () => {
    const first = vi.fn(async () => {})
    const second = vi.fn(async () => {})
    registerAfterMove('ext', first)
    registerAfterMove('ext', second)
    fireAfterMove(MOVE)
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1))
    expect(first).not.toHaveBeenCalled()
  })

  it('automatic=true for runAutoTransitions moves and autostart (fromState null)', async () => {
    // runAutoTransitions' hops: proven against the real engine in
    // routes/transition-background.test.ts ("after-move handlers"). Here: the binding's autostart.
    const seen = vi.fn(async (_e: AfterMoveEvent) => {})
    registerAfterMove('ext', seen)
    registerPipelineAutostartHooks()
    await state.captured?.({
      collection: 'workflows',
      keys: [37653],
      user: { id: 'U-MIKE', role: 'R' }
    })
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    expect(seen).toHaveBeenCalledWith({
      collection: 'workflows',
      item: '37653',
      fromState: null,
      toState: 'engineering_review',
      transitionId: null,
      automatic: true,
      user: { id: 'U-MIKE', role: 'R' }
    })

    // A start step the creator CHOSE ($start_state) is the creator's move, not the engine's.
    seen.mockClear()
    const run = {
      template: 'T-WF',
      stateField: null,
      state: {
        id: 'S-WOMA',
        key: 'waiting_on_manager_approval',
        label: 'Waiting on Manager Approval',
        external_label: null,
        color: null,
        is_initial: false,
        is_terminal: false
      }
    } as StartStateRun
    await state.captured?.({
      collection: 'workflows',
      keys: [37654],
      user: { id: 'U-MIKE', role: 'R' },
      startState: run
    })
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({
        item: '37654',
        fromState: null,
        toState: 'waiting_on_manager_approval',
        automatic: false
      })
    )
  })
})
