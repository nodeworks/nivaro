import { type RefObject, useEffect, useState } from 'react'
import { PHONE_QUERY } from '../../lib/layout-resolve'

/**
 * Inline-table `options.fill_viewport` (Rob 2026-12-03, EFP bid Lines tab): the grid's box
 * takes exactly the space that is left, so the page's own scroll area does not scroll —
 * everything on the tab (the fields under the grid, the card's padding) stays in view — and
 * the rows scroll inside the box between a pinned header row and pinned totals.
 *
 * Measured against the nearest scrolling ancestor (the page scroller): the box grows or
 * shrinks by the scroller's free space (its client height less the height of its content).
 * Re-measured when the scroller or anything in it changes size; applying a height moves the
 * content by the same amount, so the next measure lands on the same figure (no loop). Never
 * under the minimum: below it the page scrolls as before. Phones keep the natural height
 * (the page already scrolls, a second scroll area inside it traps the thumb). A box that is
 * not laid out (a hidden tab, the prefill skeleton) is never measured, so it never sticks.
 */
export const FILL_VIEWPORT_MIN_PX = 320

export function fillViewportHeight(m: {
  /** The box's current height (border included). */
  boxHeight: number
  /** The scroller's visible height (clientHeight). */
  viewHeight: number
  /** The height of everything in the scroller, the box at its current height included. */
  contentHeight: number
  min?: number
}): number {
  const min = m.min ?? FILL_VIEWPORT_MIN_PX
  const h = Math.floor(m.boxHeight + (m.viewHeight - m.contentHeight))
  return Number.isFinite(h) ? Math.max(min, h) : min
}

/** The nearest ancestor that scrolls vertically; null = the page itself. */
export function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return p
  }
  return null
}

/**
 * How tall the scroller's content is. scrollHeight never reports less than the scroller
 * itself, so free space is read from where the last child ends (plus the scroller's bottom
 * padding); content that overflows is read from scrollHeight.
 */
function contentHeightOf(scroller: HTMLElement): number {
  const top = scroller.getBoundingClientRect().top - scroller.scrollTop
  let bottom = 0
  for (const child of Array.from(scroller.children)) {
    if (!(child instanceof HTMLElement)) continue
    const cs = getComputedStyle(child)
    if (cs.position === 'absolute' || cs.position === 'fixed' || cs.display === 'none') continue
    bottom = Math.max(
      bottom,
      child.getBoundingClientRect().bottom + (Number.parseFloat(cs.marginBottom) || 0) - top
    )
  }
  bottom += Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0
  return scroller.scrollHeight > scroller.clientHeight
    ? Math.max(scroller.scrollHeight, bottom)
    : bottom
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
    const scroller = scrollParent(el)
    let frame = 0
    const measure = () => {
      frame = 0
      if (phone?.matches) return setHeight(null)
      if (el.getClientRects().length === 0) return
      const boxHeight = el.getBoundingClientRect().height
      const next = scroller
        ? fillViewportHeight({
            boxHeight,
            viewHeight: scroller.clientHeight,
            contentHeight: contentHeightOf(scroller)
          })
        : fillViewportHeight({
            boxHeight,
            viewHeight: window.innerHeight,
            contentHeight: document.documentElement.scrollHeight
          })
      setHeight(next)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    // The scroller (window / panel resize) and every one of its children (a field above or
    // below the grid grows, a banner appears), re-attached when children come and go.
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    const host = scroller ?? document.body
    const watch = () => {
      ro?.disconnect()
      ro?.observe(el)
      if (scroller) ro?.observe(scroller)
      for (const child of Array.from(host.children)) ro?.observe(child)
    }
    watch()
    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            watch()
            schedule()
          })
        : null
    mo?.observe(host, { childList: true })
    window.addEventListener('resize', schedule)
    phone?.addEventListener?.('change', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      ro?.disconnect()
      mo?.disconnect()
      window.removeEventListener('resize', schedule)
      phone?.removeEventListener?.('change', schedule)
    }
  }, [ref, enabled, ready])
  return height
}

/**
 * Inside a filled box (the box is the rows' scroll area): the + Add row bar is sticky to the
 * box's bottom edge and the totals row sticky just above it (`--nvr-fill-foot` = the bar's
 * height), and a spacer row at the end of the rows takes the height the rows leave, so the
 * table reaches the bar even with no lines. Written straight to the DOM (no re-render); the
 * spacer is the only height it changes, so the next measure lands on the same figure.
 */
export function useFillSpacer(
  boxRef: RefObject<HTMLElement | null>,
  spacerRef: RefObject<HTMLElement | null>,
  footRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  /** Changes when the table is swapped (another view of the grid). */
  version: unknown
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: version re-attaches to a swapped table
  useEffect(() => {
    const box = boxRef.current
    const spacer = spacerRef.current
    const table = box?.querySelector('table')
    if (!enabled || !box || !spacer || !table) return
    let frame = 0
    const measure = () => {
      frame = 0
      const foot = footRef.current?.getBoundingClientRect().height ?? 0
      box.style.setProperty('--nvr-fill-foot', `${foot}px`)
      const current = spacer.getBoundingClientRect().height
      const rest = table.getBoundingClientRect().height - current
      const want = Math.max(0, Math.floor(box.clientHeight - rest - foot))
      if (Math.abs(want - current) >= 1) spacer.style.height = `${want}px`
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(box)
    ro?.observe(table)
    if (footRef.current) ro?.observe(footRef.current)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      ro?.disconnect()
      spacer.style.height = ''
      box.style.removeProperty('--nvr-fill-foot')
    }
  }, [boxRef, spacerRef, footRef, enabled, version])
}
