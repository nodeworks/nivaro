// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhoneRowEditorSheet } from './PhoneRowEditorSheet'

// Bids walk I4: on a phone the line grid's row editor opened inside the sideways-scrolled table
// at the table's full width (1032 px) — fields and Save off screen. On a phone it is a bottom
// sheet the width of the screen: fields stacked in a scrolling body, Save always in the footer.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function mount(props: Partial<Parameters<typeof PhoneRowEditorSheet>[0]> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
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
