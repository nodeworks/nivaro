import { appSet } from '../app-state.js'
import type { PartnerBusEvent } from './types.js'

/**
 * The in-process partner event bus: record changes, shares, notifications and disables, as ids
 * only, heard by the partner event streams of this process. Listeners are kept per app (appSet),
 * so an event raised inside one app never reaches another app's streams; an event raised outside
 * any app reaches the listeners registered outside any app only. A listener that throws is
 * skipped (the others still hear the event). The cross-replica relay is added on top of this.
 */

type Listener = (e: PartnerBusEvent) => void

const listeners = appSet<Listener>()

/** Tells this app's listeners. Never throws. */
export function emitPartnerEvent(e: PartnerBusEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(e)
    } catch {
      /* one listener's failure never stops the others */
    }
  }
}

/** Listens in the current app; answers the function that stops listening. */
export function onPartnerEvent(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
