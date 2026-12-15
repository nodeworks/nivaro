import { AsyncResource } from 'node:async_hooks'
import { runInBackgroundPool } from '../db/pool-context.js'
import { currentTenantKey } from './tenant-rooms.js'
import { stateKeyOf } from './transition-checks.js'
import { deferEffect } from './unit-of-work.js'

/**
 * Extension hooks that run after a record's pipeline step changed
 * (`ctx.transitions.onAfterMove`). A pipeline move writes the instance and the mirrored state
 * column with raw updates, so no item hook fires for it, and `registerCheck` runs on manual moves
 * only: an extension that keeps figures current from a record's step registers here.
 *
 * Fired by every engine move (applyTransition: a person's move and every automatic hop), the
 * admin "Move to state", an instance migration, a branch join, and every start of a record's
 * pipeline (autostart, a start step the creator chose, the REST / GraphQL / schema-builder
 * start, start-missing, an addendum's start) — after the move's writes and the state-field
 * mirror. A branch CHILD instance's moves never fire (the join does), and the state-mirror
 * repair never fires (it changes no step).
 *
 * Fire-and-forget: `fireAfterMove` returns at once and the move never waits for a handler. The
 * handlers run once the caller's unit of work commits (dropped with it; at once outside a unit),
 * on the BACKGROUND pool, in the caller's tenant context, behind a per-tenant lane of
 * AFTER_MOVE_SLOTS runs at a time (a migration of 5,000 records queues, it never starts 5,000
 * handlers together). Each handler is caught on its own: a throw only logs a warning.
 * No handler registered = nothing read, nothing queued.
 *
 * Handlers may run while the move's post-phase actions and later automatic hops are still
 * landing, and the same record may fire again before an earlier run finished: a handler must
 * re-read what it needs (never trust the event as the current step) and be idempotent.
 */

export interface AfterMoveEvent {
  collection: string
  item: string
  /** State KEY the record left (null for a start, or a state no longer in the template). */
  fromState: string | null
  /** State KEY the record is in now. */
  toState: string
  /** The transition that moved it (null for a start, admin move, migration or join). */
  transitionId: string | null
  /** The engine moved it (an automatic transition, the binding's autostart, a branch join, a
   *  start no person drove), not a person's own move. */
  automatic: boolean
  /** Who the move is attributed to; role only where the caller knows it. Undefined = no person. */
  user: { id?: string; role?: string | null } | undefined
}

export type AfterMoveHandler = (e: AfterMoveEvent) => Promise<void>

/** A state given by key, or by id to be looked up (only once a handler is registered). */
type StateRef = string | { id: string | null | undefined }

export interface AfterMoveInput extends Omit<AfterMoveEvent, 'fromState' | 'toState'> {
  fromState: StateRef | null
  toState: StateRef
}

// Map keeps registration order; re-setting an existing owner keeps its slot but replaces the fn.
const handlers = new Map<string, AfterMoveHandler>()

export function registerAfterMove(owner: string, fn: AfterMoveHandler): void {
  handlers.set(owner, fn)
}

export function clearAfterMoveHandlers(): void {
  handlers.clear()
}

// ─── Per-tenant lane ─────────────────────────────────────────────────────────
/** Dispatches (one move's handlers) running at once per tenant. */
export const AFTER_MOVE_SLOTS = 2
/** A dispatch still running after this long gives its slot to the next one (it carries on). */
export const AFTER_MOVE_SLOT_MS = 30_000
/** Never more than this many out per tenant, running + overdue. */
export const AFTER_MOVE_HARD_MAX = 6

interface Lane {
  running: number
  overdue: number
  waiting: Array<() => void>
}
const lanes = new Map<string, Lane>()

const mayStart = (lane: Lane) =>
  lane.running < AFTER_MOVE_SLOTS && lane.running + lane.overdue < AFTER_MOVE_HARD_MAX

function pump(key: string, lane: Lane): void {
  while (lane.waiting.length > 0 && mayStart(lane)) (lane.waiting.shift() as () => void)()
  if (
    lane.running === 0 &&
    lane.overdue === 0 &&
    lane.waiting.length === 0 &&
    lanes.get(key) === lane
  ) {
    lanes.delete(key)
  }
}

/** Queue `work` on the current tenant's lane, bound to the current async context. */
function enqueue(label: string, work: () => Promise<void>): void {
  const key = currentTenantKey()
  let lane = lanes.get(key)
  if (!lane) {
    lane = { running: 0, overdue: 0, waiting: [] }
    lanes.set(key, lane)
  }
  const own = lane
  // Bound now, while the mover's (or the committing unit's) context is the current one.
  const run = AsyncResource.bind(() => runInBackgroundPool(work))
  const go = () => {
    own.running++
    let late = false
    const limit = setTimeout(() => {
      late = true
      own.running--
      own.overdue++
      console.warn(
        `[transition-after-move] ${label} is still running after ${AFTER_MOVE_SLOT_MS / 1000}s: its slot goes to the next one`
      )
      pump(key, own)
    }, AFTER_MOVE_SLOT_MS)
    limit.unref?.()
    void Promise.resolve()
      .then(run)
      .catch(() => {})
      .then(() => {
        clearTimeout(limit)
        if (late) own.overdue--
        else own.running--
        pump(key, own)
      })
  }
  if (mayStart(own)) go()
  else own.waiting.push(go)
}

/** Dispatches queued or running on the current tenant's lane (tests, diagnostics). */
export function afterMoveLaneDepth(): { running: number; waiting: number } {
  const lane = lanes.get(currentTenantKey())
  return { running: lane?.running ?? 0, waiting: lane?.waiting.length ?? 0 }
}

// ─── Dispatch ────────────────────────────────────────────────────────────────
async function keyOf(ref: StateRef | null): Promise<string | null> {
  if (ref === null) return null
  if (typeof ref === 'string') return ref
  return stateKeyOf(ref.id ?? null)
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function dispatch(input: AfterMoveInput, run: Array<[string, AfterMoveHandler]>) {
  const where = `${input.collection} ${input.item}`
  let fromState: string | null
  let toState: string | null
  try {
    fromState = await keyOf(input.fromState)
    toState = await keyOf(input.toState)
  } catch (err) {
    console.warn(`[transition-after-move] state lookup failed for ${where}: ${errText(err)}`)
    return
  }
  if (!toState) {
    const ref = input.toState
    console.warn(
      `[transition-after-move] no state key for ${where} (state ${
        typeof ref === 'string' ? ref : String(ref.id ?? 'unknown')
      }): handlers not run`
    )
    return
  }
  const event: AfterMoveEvent = { ...input, fromState, toState }
  await Promise.all(
    run.map(async ([owner, fn]) => {
      try {
        await fn(event)
      } catch (err) {
        console.warn(
          `[transition-after-move] handler of ${owner} failed for ${where}: ${errText(err)}`
        )
      }
    })
  )
}

/** Tell every registered handler a record moved. Never throws, never waits for a handler. */
export function fireAfterMove(input: AfterMoveInput): void {
  if (handlers.size === 0) return
  const run = [...handlers.entries()]
  try {
    // Inside a unit of work: queued when it commits, dropped with it. The effect itself only
    // puts the dispatch on the lane, so the unit never waits for a handler.
    void deferEffect('transition-after-move', () =>
      enqueue('transition-after-move', () => dispatch(input, run))
    ).catch(() => {})
  } catch (err) {
    console.warn(`[transition-after-move] could not queue: ${errText(err)}`)
  }
}
