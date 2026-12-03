import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Node environment: a bare EventTarget stands in for window/document, enough for the listeners.
type Doc = EventTarget & { visibilityState: string }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse('2026-12-03T14:43:00Z'))
  vi.resetModules()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' }) as Doc
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', doc)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const fire = (type: string) => window.dispatchEvent(new Event(type))

describe('idleState — last_input is deliberate input only (#1394)', () => {
  it('a mouse passing keeps last_active fresh but not last_input', async () => {
    const { idleState, trackActivity } = await import('./idle')
    trackActivity()
    const opened = idleState().last_input
    // An afternoon of a pointer drifting over the open tab.
    for (let i = 0; i < 200; i++) {
      vi.advanceTimersByTime(60_000)
      fire('mousemove')
      fire('scroll')
      fire('wheel')
      fire('focus')
    }
    const st = idleState()
    expect(st.is_idle).toBe(false)
    expect(st.last_active).toBe(new Date(Date.now()).toISOString())
    expect(st.last_input).toBe(opened)
  })

  it('a key press, click or tap moves both', async () => {
    const { idleState, trackActivity } = await import('./idle')
    trackActivity()
    for (const ev of ['keydown', 'pointerdown', 'touchstart']) {
      vi.advanceTimersByTime(60_000)
      fire(ev)
      const st = idleState()
      expect(st.last_input).toBe(new Date(Date.now()).toISOString())
      expect(st.last_active).toBe(st.last_input)
    }
  })

  it('a key press right after a mousemove is not lost to the activity throttle', async () => {
    const { idleState, trackActivity } = await import('./idle')
    trackActivity()
    vi.advanceTimersByTime(60_000)
    fire('mousemove')
    vi.advanceTimersByTime(200)
    fire('keydown')
    const st = idleState()
    expect(st.last_input).toBe(new Date(Date.now()).toISOString())
    // last_active never trails last_input, so a host that writes only when last_active moves
    // still carries every new last_input.
    expect(Date.parse(st.last_active)).toBeGreaterThanOrEqual(Date.parse(st.last_input))
  })
})
