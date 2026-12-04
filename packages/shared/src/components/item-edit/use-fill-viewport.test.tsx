// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FILL_VIEWPORT_MIN_PX, fillViewportHeight, useFillViewport } from './use-fill-viewport'

// Inline-table options.fill_viewport: the grid's box takes exactly the space left in the page's
// scroll area (so the page itself does not scroll), never under the minimum; phones and boxes
// that are not laid out (a hidden tab) keep the natural height.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('fillViewportHeight', () => {
  it('the page overflows: the box shrinks by the overflow', () => {
    // box 958, page scroller 1107 tall holding 1269 of content (the dev bid before the fix)
    expect(fillViewportHeight({ boxHeight: 958, viewHeight: 1107, contentHeight: 1269 })).toBe(796)
  })
  it('the page has room: the box grows by the free space, floored', () => {
    expect(fillViewportHeight({ boxHeight: 300, viewHeight: 1000, contentHeight: 699.6 })).toBe(600)
  })
  it('applied again it lands on the same figure (no loop)', () => {
    const h = fillViewportHeight({ boxHeight: 958, viewHeight: 1107, contentHeight: 1269.4 })
    expect(
      fillViewportHeight({ boxHeight: h, viewHeight: 1107, contentHeight: 1269.4 - (958 - h) })
    ).toBe(h)
  })
  it('never below the minimum (a short window, lots above or below the grid)', () => {
    expect(fillViewportHeight({ boxHeight: 400, viewHeight: 500, contentHeight: 900 })).toBe(
      FILL_VIEWPORT_MIN_PX
    )
    expect(fillViewportHeight({ boxHeight: Number.NaN, viewHeight: 1, contentHeight: 1 })).toBe(
      FILL_VIEWPORT_MIN_PX
    )
  })
})

let phone = false
let laidOut = true
const realMatch = window.matchMedia
const realRects = HTMLElement.prototype.getClientRects
const realRect = HTMLElement.prototype.getBoundingClientRect
let root: Root
let host: HTMLDivElement
const rect = (top: number, height: number) =>
  ({ top, height, bottom: top + height, left: 0, right: 0, width: 0 }) as DOMRect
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
  // A page scroller 800 tall at the top of the window; its content is 1000 tall, the box 700.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute('data-box')) return rect(240, 700)
    if (this.hasAttribute('data-content')) return rect(0, 1000)
    if (this.hasAttribute('data-scroller')) return rect(0, 800)
    return realRect.call(this)
  }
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
function Page({ enabled }: { enabled: boolean }) {
  return (
    <div
      data-scroller=''
      style={{ overflowY: 'auto' }}
      ref={(el) => {
        if (!el) return
        Object.defineProperty(el, 'clientHeight', { configurable: true, value: 800 })
        Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 1000 })
      }}
    >
      <div data-content=''>
        <Box enabled={enabled} />
      </div>
    </div>
  )
}

describe('useFillViewport', () => {
  it('takes what is left in the page scroller: box less the page overflow', () => {
    act(() => root.render(<Page enabled />))
    expect(seen).toBe(700 - (1000 - 800))
  })
  it('off: natural height', () => {
    act(() => root.render(<Page enabled={false} />))
    expect(seen).toBeNull()
  })
  it('phone width: natural height (no scroll area inside the scrolling page)', () => {
    phone = true
    act(() => root.render(<Page enabled />))
    expect(seen).toBeNull()
  })
  it('a box that is not laid out (hidden tab) is not measured, so it never sticks at 0', () => {
    laidOut = false
    act(() => root.render(<Page enabled />))
    expect(seen).toBeNull()
  })
})
