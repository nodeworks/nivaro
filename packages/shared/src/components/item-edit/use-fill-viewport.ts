import { type RefObject, useEffect, useState } from 'react'
import { PHONE_QUERY } from '../../lib/layout-resolve'

/**
 * Inline-table `options.fill_viewport` (Rob 2026-12-03, EFP bid Lines tab): the grid's
 * box starts tall — from its top edge to the bottom of the viewport, less a small gap —
 * and its rows scroll inside it under a sticky header row.
 *
 * The top is taken as it sits with its scroll area at the top (a tab switch scrolls
 * there), so the box does not shrink or grow while the page scrolls. Phones keep the
 * grid at its natural height: the page already scrolls, and a second scroll area inside
 * it traps the thumb. A box that is not laid out (a hidden tab, the prefill skeleton)
 * is never measured, so it never sticks at 0.
 */
export const FILL_VIEWPORT_MIN_PX = 320
export const FILL_VIEWPORT_GAP_PX = 16

export function fillViewportHeight(m: {
  /** The box's top edge, in viewport pixels, with its scroll area at the top. */
  top: number
  /** The bottom of what is visible: the viewport, or the scroll area when it ends higher. */
  viewportBottom: number
  gap?: number
  min?: number
}): number {
  const gap = m.gap ?? FILL_VIEWPORT_GAP_PX
  const min = m.min ?? FILL_VIEWPORT_MIN_PX
  const h = Math.floor(m.viewportBottom - m.top - gap)
  return Number.isFinite(h) ? Math.max(min, h) : min
}

/** The nearest ancestor that scrolls vertically; null = the page itself. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return p
  }
  return null
}

/** Pixels for the box's height, or null = natural height (off, phone, not measured yet). */
export function useFillViewport(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  /** The box is mounted (the grid has passed its loading state). */
  ready: boolean
): number | null {
  const [height, setHeight] = useState<number | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!enabled || !ready || !el) {
      setHeight(null)
      return
    }
    const phone = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null
    let frame = 0
    const measure = () => {
      frame = 0
      if (phone?.matches) return setHeight(null)
      if (el.getClientRects().length === 0) return
      const scroller = scrollParent(el)
      const rect = el.getBoundingClientRect()
      const top = rect.top + (scroller ? scroller.scrollTop : window.scrollY)
      const viewportBottom = scroller
        ? Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom)
        : window.innerHeight
      setHeight(fillViewportHeight({ top, viewportBottom }))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    // The box itself (shown again after being hidden) and its field (a banner or the
    // stat chips above the grid appear), plus the window.
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(el)
    if (el.parentElement) ro?.observe(el.parentElement)
    window.addEventListener('resize', schedule)
    phone?.addEventListener?.('change', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      ro?.disconnect()
      window.removeEventListener('resize', schedule)
      phone?.removeEventListener?.('change', schedule)
    }
  }, [ref, enabled, ready])
  return height
}
