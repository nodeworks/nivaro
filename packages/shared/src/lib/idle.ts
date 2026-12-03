/**
 * Whether the person is actually at the machine.
 *
 * `last_seen` cannot answer this — the heartbeat keeps beating while a tab sits
 * open in the background — so idleness is a client observation and every host
 * that writes presence has to report it. It lives here rather than in each app
 * because it did not: admin reported it and another host did not, so a row marked
 * idle by one never cleared in the other and the person stayed idle forever.
 *
 * Call `trackActivity()` once at startup, then include `idleState()` in each
 * heartbeat payload.
 */

/** Time without real input before someone counts as idle. */
export const IDLE_AFTER_MS = 5 * 60_000

/**
 * Events that mean a person is there. Deliberately includes mousemove and
 * scroll: reading a long record without clicking anything is being present,
 * and treating it as absence is how someone "goes idle while active".
 * mousemove fires constantly, so it is throttled rather than listened to raw.
 */
const ACTIVITY_EVENTS = [
  'pointerdown',
  'keydown',
  'wheel',
  'touchstart',
  'scroll',
  'mousemove',
  'focus'
] as const

/**
 * Input that means someone is DOING something, not just near the machine: a
 * key, a click or a tap. Presence's "stuck" chip (#1394) asks "at the keyboard
 * and not getting anywhere", and a pointer drifting over a window that was
 * left open all afternoon answered yes — mousemove/scroll/focus kept
 * last_active fresh, which is right for idle and wrong for stuck. Wheel stays
 * out too: scrolling through a record is reading it, and reading is not
 * being stuck. Not throttled (none of these fire in bursts), and separate from
 * the idle clock so idle keeps counting every sign of presence.
 */
const DELIBERATE_EVENTS = ['keydown', 'pointerdown', 'touchstart'] as const

let lastActivity = Date.now()
/** The last deliberate input (DELIBERATE_EVENTS). Loading the page counts:
 *  someone opened it. Never zeroed by hiding the tab. */
let lastDeliberateInput = Date.now()
/** The last REAL input, never zeroed — `lastActivity` is also the idle trigger
 *  (0 = forced idle while the tab is hidden), and reporting `Date.now()` in
 *  its place made every hidden-tab heartbeat look like fresh activity: the
 *  server (which trusts last_active over the is_idle bit) kept classifying
 *  idle people as active, and idle durations reset every beat. */
let lastRealInput = Date.now()
let installed = false
let lastReported: boolean | null = null
const listeners = new Set<(idle: boolean) => void>()

/**
 * Called when idleness CHANGES, not on a timer — a host can push the flip
 * straight down its socket so coming back is seen in about a second instead of
 * on the next heartbeat. Returns an unsubscribe.
 */
export function onIdleChange(fn: (idle: boolean) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function publish(): void {
  const idle = idleState().is_idle
  if (idle === lastReported) return
  lastReported = idle
  for (const fn of listeners) {
    try {
      fn(idle)
    } catch {
      // A bad subscriber must not stop presence working.
    }
  }
}

/** Install the listeners. Safe to call more than once. */
export function trackActivity(): void {
  if (installed || typeof window === 'undefined') return
  installed = true

  let throttle = 0
  const mark = () => {
    const now = Date.now()
    // A pointer sweep fires hundreds of events; one update a second is plenty
    // to keep someone marked present.
    if (now - throttle < 1000) return
    throttle = now
    lastActivity = now
    lastRealInput = now
    publish()
  }

  for (const ev of ACTIVITY_EVENTS) {
    window.addEventListener(ev, mark, { passive: true, capture: true })
  }
  // Registered on its own so the 1 s throttle above can never swallow a key
  // press that lands just after a mousemove.
  const deliberate = () => {
    lastDeliberateInput = Date.now()
  }
  for (const ev of DELIBERATE_EVENTS) {
    window.addEventListener(ev, deliberate, { passive: true, capture: true })
  }

  document.addEventListener('visibilitychange', () => {
    // Switching away IS the signal — waiting out the timeout would report
    // someone as present when they demonstrably are not. Coming back counts as
    // activity immediately, which is what lets idle clear on the next beat.
    if (document.visibilityState === 'visible') {
      lastActivity = Date.now()
      lastRealInput = lastActivity
      throttle = 0
    } else {
      // Force idle, but do NOT touch lastRealInput — the moment of the last
      // genuine input is a fact that hiding the tab doesn't change.
      lastActivity = 0
    }
    publish()
  })

  // Going idle is the passage of time, not an event, so it needs its own check
  // — nothing fires when someone simply stops.
  setInterval(publish, 15_000)
}

/**
 * The fields a presence heartbeat should carry. `last_active` (any sign of
 * presence) drives idle; `last_input` (a key, click or tap) is what the
 * server's stuck rule asks for. A deliberate input is also real input, so
 * `last_input` never moves without `last_active` moving too — a host that only
 * writes when `last_active` changes still sends every new `last_input`.
 */
export function idleState(): { is_idle: boolean; last_active: string; last_input: string } {
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
  const stale = Date.now() - lastActivity > IDLE_AFTER_MS
  return {
    is_idle: hidden || stale,
    last_active: new Date(Math.max(lastRealInput, lastDeliberateInput)).toISOString(),
    last_input: new Date(lastDeliberateInput).toISOString()
  }
}
