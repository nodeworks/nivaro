// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SwapToggleChips } from './SwapToggleChips'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
function mount(node: React.ReactNode): HTMLDivElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(node))
  return host
}
afterEach(() => {
  host?.remove()
  host = null
})

describe('SwapToggleChips — gives way on a narrow label row instead of wrapping it', () => {
  it('names each side and its state, and toggles', () => {
    const onToggle = vi.fn()
    const el = mount(
      <SwapToggleChips swapped={false} onToggle={onToggle} primaryHasValue altHasValue={false} />
    )
    const pills = [...el.querySelectorAll('[role="img"]')].map((p) => p.getAttribute('aria-label'))
    expect(pills).toEqual(['Original: has a value', 'Manual: empty'])
    const btn = el.querySelector('button') as HTMLButtonElement
    expect(btn.textContent).toBe('Enter manually')
    expect(btn.title).toBe('Enter manually')
    act(() => btn.click())
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('uses the configured labels and folds before the label does', () => {
    const el = mount(
      <SwapToggleChips
        swapped
        toggleLabel='Type it'
        backLabel='Use the list'
        onToggle={() => {}}
        primaryHasValue={false}
        altHasValue
      />
    )
    expect(el.querySelector('button')?.textContent).toBe('Use the list')
    const chips = el.querySelector('[data-swap-chips]') as HTMLElement
    // Shrinks far ahead of the label (shrink 1), never below the toggle + both dots.
    expect(chips.className).toContain('shrink-[50]')
    expect(chips.className).toContain('min-w-[4.75rem]')
    for (const pill of el.querySelectorAll('[role="img"]')) {
      expect(pill.className).toContain('shrink-[20]')
      expect(pill.className).toContain('overflow-hidden')
    }
  })
})
