import { describe, expect, it } from 'vitest'
import {
  faviconBadgeLayout,
  faviconBadgeText,
  faviconPixelSize,
  tabTitlePrefix,
  withTitlePrefix
} from './tab-attention'

describe('tab attention', () => {
  it('prefixes the count, caps at 99+ and shows nothing at zero', () => {
    expect(tabTitlePrefix(0)).toBe('')
    expect(tabTitlePrefix(-2)).toBe('')
    expect(tabTitlePrefix(3)).toBe('(3) ')
    expect(tabTitlePrefix(140)).toBe('(99+) ')
  })

  it('swaps an existing prefix instead of stacking one', () => {
    expect(withTitlePrefix('CR26-76773 · Nivaro', 2)).toBe('(2) CR26-76773 · Nivaro')
    expect(withTitlePrefix('(2) CR26-76773 · Nivaro', 5)).toBe('(5) CR26-76773 · Nivaro')
    expect(withTitlePrefix('(99+) Queues · Nivaro', 0)).toBe('Queues · Nivaro')
  })

  it('leaves a title that only looks like a count elsewhere alone', () => {
    expect(withTitlePrefix('Budget (2026) · Nivaro', 1)).toBe('(1) Budget (2026) · Nivaro')
  })

  it('puts the count on the icon: one digit up to 9, then 9+, nothing at zero', () => {
    expect(faviconBadgeText(0)).toBe('')
    expect(faviconBadgeText(-1)).toBe('')
    expect(faviconBadgeText(3)).toBe('3')
    expect(faviconBadgeText(9)).toBe('9')
    expect(faviconBadgeText(10)).toBe('9+')
    expect(faviconBadgeText(250)).toBe('9+')
  })

  it('lays the badge out in the top right corner, inside the icon, on whole pixels', () => {
    for (const size of [16, 32, 48]) {
      for (const text of ['3', '9+']) {
        const g = faviconBadgeLayout(text, size)
        expect(g.x + g.w).toBe(size)
        expect(g.y).toBe(0)
        expect(Number.isInteger(g.w) && Number.isInteger(g.h)).toBe(true)
        expect(g.font).toBeGreaterThan(0)
        expect(g.font).toBeLessThan(g.h)
      }
    }
    // One digit is a round dot; "9+" a wider pill.
    const one = faviconBadgeLayout('3', 32)
    expect(one.w).toBe(one.h)
    expect(faviconBadgeLayout('9+', 32).w).toBeGreaterThan(one.w)
  })

  it("draws at the screen's own pixel size (16 px × device pixel ratio, 1–4)", () => {
    expect(faviconPixelSize(1)).toBe(16)
    expect(faviconPixelSize(2)).toBe(32)
    expect(faviconPixelSize(1.5)).toBe(32)
    expect(faviconPixelSize(9)).toBe(64)
    expect(faviconPixelSize(0)).toBe(16)
    expect(faviconPixelSize(Number.NaN)).toBe(16)
  })
})
