// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FILL_VIEWPORT_MIN_PX, fillViewportHeight, useFillViewport } from './use-fill-viewport'

// Inline-table options.fill_viewport: the grid's box runs from its top edge to the
// bottom of the viewport (less a small gap), never under the minimum; phones and boxes
// that are not laid out (a hidden tab) keep the natural height.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('fillViewportHeight', () => {
  it('top edge to the viewport bottom, less the gap, floored', () => {
    expect(fillViewportHeight({ top: 200.6, viewportBottom: 1000 })).toBe(783)
    expect(fillViewportHeight({ top: 100, viewportBottom: 900, gap: 0 })).toBe(800)
  })
  it('never below the minimum (a grid low on the page, a short window)', () => {
    expect(fillViewportHeight({ top: 900, viewportBottom: 1000 })).toBe(FILL_VIEWPORT_MIN_PX)
    expect(fillViewportHeight({ top: Number.NaN, viewportBottom: 1000 })).toBe(FILL_VIEWPORT_MIN_PX)
  })
})

let phone = false
let laidOut = true
const realMatch = window.matchMedia
const realRects = HTMLElement.prototype.getClientRects
const realRect = HTMLElement.prototype.getBoundingClientRect
let root: Root
let host: HTMLDivElement
beforeEach(() => {
  phone = false
  laidOut = true
  window.matchMedia = ((q: string) => ({
    matches: phone,
    media: q,
    addEventListener() {},
    removeEventListener() {}
  })) as unknown as typeof window.matchMedia
  HTMLElement.prototype.getClientRects = () => (laidOut ? [{}] : []) as unknown as DOMRectList
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute('data-box')) return { top: 240, bottom: 0 } as DOMRect
    return realRect.call(this)
  }
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.matchMedia = realMatch
  HTMLElement.prototype.getClientRects = realRects
  HTMLElement.prototype.getBoundingClientRect = realRect
})

let seen: number | null | undefined
function Box({ enabled }: { enabled: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null)
  seen = useFillViewport(ref, enabled, true)
  return <div ref={ref} data-box='' />
}

describe('useFillViewport', () => {
  it('measures the box on the page: viewport bottom less its top and the gap', () => {
    act(() => root.render(<Box enabled />))
    expect(seen).toBe(900 - 240 - 16)
  })
  it('off: natural height', () => {
    act(() => root.render(<Box enabled={false} />))
    expect(seen).toBeNull()
  })
  it('phone width: natural height (no scroll area inside the scrolling page)', () => {
    phone = true
    act(() => root.render(<Box enabled />))
    expect(seen).toBeNull()
  })
  it('a box that is not laid out (hidden tab) is not measured, so it never sticks at 0', () => {
    laidOut = false
    act(() => root.render(<Box enabled />))
    expect(seen).toBeNull()
  })
})
