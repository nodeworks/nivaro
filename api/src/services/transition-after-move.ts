import { stateKeyOf } from './transition-checks.js'
import { deferEffect } from './unit-of-work.js'

/**
 * Extension hooks that run after a record's pipeline step changed
 * (`ctx.transitions.onAfterMove`). A pipeline move writes the instance and the mirrored state
 * column with raw updates, so no item hook fires for it, and `registerCheck` runs on manual moves
 * only: an extension that keeps figures current from a record's step registers here.
 *
 * Fired by every engine move (applyTransition: a person's move and every automatic hop),
 * the admin "Move to state" repair, an instance migration, a branch join and the pipeline's start
 * (autostart, and a start step the creator chose) — after the move's writes and the state-field
 * mirror. The state-mirror repair never fires it (it changes no step).
 *
 * Fire-and-forget: `fireAfterMove` returns at once and the move never waits for a handler. The
 * handlers run as an effect of the caller's unit of work (after it commits, dropped with it; at
 * once outside a unit), detached, in the caller's tenant context. Each handler is caught on its
 * own: a throw only logs a warning. No handler registered = nothing read, nothing queued.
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
  /** The engine moved it (an automatic transition, the binding's autostart, a branch join),
   *  not a person's own move. */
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

async function keyOf(ref: StateRef | null): Promise<string | null> {
  if (ref === null) return null
  if (typeof ref === 'string') return ref
  return stateKeyOf(ref.id ?? null)
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function dispatch(input: AfterMoveInput, run: Array<[string, AfterMoveHandler]>) {
  let fromState: string | null
  let toState: string | null
  try {
    fromState = await keyOf(input.fromState)
    toState = await keyOf(input.toState)
  } catch (err) {
    console.warn(
      `[transition-after-move] state lookup failed for ${input.collection} ${input.item}: ${errText(err)}`
    )
    return
  }
  if (!toState) return
  const event: AfterMoveEvent = { ...input, fromState, toState }
  await Promise.all(
    run.map(async ([owner, fn]) => {
      try {
        await fn(event)
      } catch (err) {
        console.warn(
          `[transition-after-move] handler of ${owner} failed for ${event.collection} ${event.item}: ${errText(err)}`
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
    void deferEffect('transition-after-move', () => dispatch(input, run), { detached: true }).catch(
      () => {}
    )
  } catch (err) {
    console.warn(`[transition-after-move] could not queue: ${errText(err)}`)
  }
}
