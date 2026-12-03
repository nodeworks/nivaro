// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import { PhoneRowEditorSheet } from './PhoneRowEditorSheet'

// Bids walk I4: on a phone the line grid's row editor opened inside the sideways-scrolled table
// at the table's full width (1032 px) — fields and Save off screen. On a phone it is a bottom
// sheet the width of the screen: fields stacked in a scrolling body, Save always in the footer.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function mount(
  props: Partial<Parameters<typeof PhoneRowEditorSheet>[0]> = {},
  host: HTMLElement = document.body.appendChild(document.createElement('div'))
) {
  const root = createRoot(host)
  const onSave = vi.fn()
  const onCancel = vi.fn()
  act(() =>
    root.render(
      <PhoneRowEditorSheet
        title='Line 3 · 1002a Powered device'
        saveLabel='Save'
        saving={false}
        onSave={onSave}
        onCancel={onCancel}
        {...props}
      >
        <input aria-label='Qty' />
      </PhoneRowEditorSheet>
    )
  )
  return { root, onSave, onCancel }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('PhoneRowEditorSheet', () => {
  // Review C1 + rereview I1: a phone row inside a modal host must open the sheet ABOVE the host,
  // across the whole viewport, and tappable. Portaled into a transformed host (shared Dialog:
  // translate(-50%,-50%)) its `fixed` box was laid out against the dialog. It portals to body:
  // no transformed ancestor, z-[115] over Sheet z-[100] / Dialog z-[110], and Radix's layer stack
  // keeps it tappable (newest layer pointer-events auto) without dismissing the host (the sheet
  // is inside the host's React tree).
  function hostCase(kind: 'dialog' | 'sheet') {
    const onHostOpenChange = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const sheet = (
      <PhoneRowEditorSheet
        title='Line 1'
        saveLabel='Save'
        saving={false}
        onSave={() => {}}
        onCancel={() => {}}
      >
        <input aria-label='Qty' />
      </PhoneRowEditorSheet>
    )
    act(() =>
      root.render(
        kind === 'dialog' ? (
          <Dialog open onOpenChange={onHostOpenChange}>
            <DialogContent data-host='' style={{ transform: 'translate(-50%, -50%)' }}>
              <DialogTitle>Quick create</DialogTitle>
              {sheet}
            </DialogContent>
          </Dialog>
        ) : (
          <Sheet open onOpenChange={onHostOpenChange}>
            <SheetContent data-host='' side='right'>
              <SheetTitle>Record</SheetTitle>
              {sheet}
            </SheetContent>
          </Sheet>
        )
      )
    )
    return { root, onHostOpenChange }
  }
  for (const kind of ['dialog', 'sheet'] as const) {
    it(`over a ${kind} host: on the viewport, above it, tappable, host stays open`, () => {
      const { root, onHostOpenChange } = hostCase(kind)
      const hostEl = document.querySelector('[data-host]') as HTMLElement
      const body = document.querySelector('[data-row-sheet-body]') as HTMLElement
      const content = body.closest('[data-o2m-editing]') as HTMLElement
      const overlay = document.querySelector('[data-row-sheet-overlay]') as HTMLElement
      // Not inside the host: no transformed ancestor can be its containing block.
      expect(hostEl.contains(content)).toBe(false)
      expect(hostEl.contains(overlay)).toBe(false)
      let el: HTMLElement | null = content.parentElement
      while (el && el !== document.body) {
        expect(el.style.transform || 'none').toBe('none')
        expect(/translate/.test(el.className)).toBe(false)
        el = el.parentElement
      }
      // Fills the viewport bottom, stacked above the host.
      expect(content.className).toMatch(/\bfixed\b.*\binset-x-0\b.*\bbottom-0\b/)
      expect(content.className).toMatch(/z-\[115\]/)
      expect(overlay.className).toMatch(/\bfixed\b.*\binset-0\b.*z-\[115\]/)
      // Tappable: the newest Radix layer takes pointer events; the host layer gives them up.
      expect(document.body.style.pointerEvents).toBe('none')
      expect(content.style.pointerEvents).toBe('auto')
      expect(overlay.style.pointerEvents).toBe('auto')
      expect(hostEl.style.pointerEvents).toBe('none')
      // A press and focus inside the sheet never dismiss the host.
      const input = content.querySelector('input') as HTMLInputElement
      act(() => {
        input.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        input.focus()
      })
      expect(onHostOpenChange).not.toHaveBeenCalled()
      act(() => root.unmount())
    })
  }
  it('opens on the page body when no modal hosts it', () => {
    const { root } = mount()
    const content = document.querySelector('[data-row-sheet-body]')?.closest('[data-o2m-editing]')
    expect(content?.parentElement?.closest('[role="dialog"]') ?? null).toBe(null)
    act(() => root.unmount())
  })
  it('gives focus back to its row when it closes (review M3)', async () => {
    const row = document.body.appendChild(document.createElement('div'))
    row.setAttribute('data-o2m-row', 'bid_lines:7')
    const cell = row.appendChild(document.createElement('div'))
    const { root } = mount({}, cell)
    act(() => root.render(<span />))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(document.activeElement).toBe(row)
    act(() => root.unmount())
  })
  it('is a labelled dialog that counts as part of the row editor', () => {
    const { root } = mount()
    const dlg = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dlg).toBeTruthy()
    expect(dlg.hasAttribute('data-o2m-editing')).toBe(true)
    expect(dlg.textContent).toContain('Line 3 · 1002a Powered device')
    expect(dlg.querySelector('input[aria-label="Qty"]')).toBeTruthy()
    act(() => root.unmount())
  })
  it('keeps Save and Cancel in a footer outside the scrolling body', () => {
    const { root, onSave, onCancel } = mount()
    const body = document.querySelector('[data-row-sheet-body]') as HTMLElement
    const footer = document.querySelector('[data-row-sheet-footer]') as HTMLElement
    expect(body.contains(footer)).toBe(false)
    const buttons = [...footer.querySelectorAll('button')]
    act(() => buttons.find((b) => b.textContent === 'Save')?.click())
    act(() => buttons.find((b) => b.textContent === 'Cancel')?.click())
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
  })
  it('does not focus a field on open (no keyboard popping over the sheet)', () => {
    const { root } = mount()
    expect(document.activeElement?.getAttribute('aria-label')).not.toBe('Qty')
    act(() => root.unmount())
  })
  it('offers Delete only when given, and shows Saving… while saving', () => {
    const onDelete = vi.fn()
    const { root } = mount({ onDelete, saving: true })
    const footer = document.querySelector('[data-row-sheet-footer]') as HTMLElement
    const del = [...footer.querySelectorAll('button')].find((b) => b.textContent === 'Delete')
    expect(del).toBeTruthy()
    const save = [...footer.querySelectorAll('button')].find((b) => b.textContent === 'Saving…')
    expect(save?.disabled).toBe(true)
    act(() => root.unmount())
  })
})
