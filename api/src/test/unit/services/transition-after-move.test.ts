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
// The real unit of work: outside a unit an effect runs at once; inside one it waits for commit.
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

import { inBackgroundPool } from '../../../db/pool-context.js'
import { registerPipelineAutostartHooks } from '../../../hooks/pipeline-autostart.js'
import type { StartStateRun } from '../../../services/start-state.js'
import {
  AFTER_MOVE_SLOTS,
  type AfterMoveEvent,
  afterMoveLaneDepth,
  clearAfterMoveHandlers,
  fireAfterMove,
  registerAfterMove
} from '../../../services/transition-after-move.js'
import { clearTransitionChecks } from '../../../services/transition-checks.js'
import { runUnit } from '../../../services/unit-of-work.js'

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

  it('runs handlers on the background pool', async () => {
    const pools: boolean[] = []
    registerAfterMove('ext', async () => {
      pools.push(inBackgroundPool())
    })
    expect(inBackgroundPool()).toBe(false)
    fireAfterMove(MOVE)
    await vi.waitFor(() => expect(pools).toEqual([true]))
  })

  it('50 fires outside a unit never run more than AFTER_MOVE_SLOTS at once, and all run', async () => {
    let live = 0
    let peak = 0
    let done = 0
    const gates: Array<() => void> = []
    registerAfterMove('slow', async () => {
      live++
      peak = Math.max(peak, live)
      await new Promise<void>((r) => gates.push(r))
      live--
      done++
    })
    for (let i = 0; i < 50; i++) fireAfterMove({ ...MOVE, item: String(i) })
    // Let everything that may start, start.
    await vi.waitFor(() => expect(live).toBe(AFTER_MOVE_SLOTS))
    await new Promise((r) => setTimeout(r, 20))
    expect(live).toBe(AFTER_MOVE_SLOTS)
    expect(afterMoveLaneDepth().waiting).toBe(50 - AFTER_MOVE_SLOTS)
    // Release them as they arrive.
    await vi.waitFor(
      () => {
        while (gates.length) (gates.shift() as () => void)()
        expect(done).toBe(50)
      },
      { timeout: 3000, interval: 5 }
    )
    expect(peak).toBe(AFTER_MOVE_SLOTS)
    await vi.waitFor(() => expect(afterMoveLaneDepth()).toEqual({ running: 0, waiting: 0 }))
  })

  it('inside a unit of work: runs only once the unit commits, and never when it is discarded', async () => {
    const seen = vi.fn(async (_e: AfterMoveEvent) => {})
    registerAfterMove('ext', seen)
    await runUnit('test-commit', async () => {
      fireAfterMove(MOVE)
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).not.toHaveBeenCalled()
    })
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1))

    seen.mockClear()
    await runUnit('test-discard', async (unit) => {
      fireAfterMove(MOVE)
      unit.discard()
    })
    await expect(
      runUnit('test-throw', async () => {
        fireAfterMove(MOVE)
        throw new Error('rolled back')
      })
    ).rejects.toThrow('rolled back')
    await new Promise((r) => setTimeout(r, 30))
    expect(seen).not.toHaveBeenCalled()
  })

  it('a state that has no key logs a warning and runs no handler', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen = vi.fn(async () => {})
    registerAfterMove('ext', seen)
    // The id lookup finds no row: the db mock answers the autostart state for its own id,
    // so ask with an empty id (no lookup at all → null).
    fireAfterMove({ ...MOVE, toState: { id: '' } })
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(String(warn.mock.calls[0][0])).toContain('no state key for workflows 42')
    expect(seen).not.toHaveBeenCalled()
  })
})
