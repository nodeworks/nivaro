// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  it('opens inside the hosting modal (a drilldown sheet), above it, never behind it (review C1)', () => {
    // A RecordDrilldownSheet-like host: a modal [role=dialog] at z-[100] holding the record form.
    const modal = document.body.appendChild(document.createElement('div'))
    modal.setAttribute('role', 'dialog')
    modal.className = 'fixed z-[100]'
    const rowHost = modal.appendChild(document.createElement('div'))
    const { root } = mount({}, rowHost)
    const body = document.querySelector('[data-row-sheet-body]') as HTMLElement
    const content = body.closest('[data-o2m-editing]') as HTMLElement
    expect(modal.contains(content)).toBe(true)
    expect(content.className).toMatch(/z-\[(11[5-9]|1[2-9]\d)\]/)
    const overlay = modal.querySelector('[data-row-sheet-overlay]') as HTMLElement
    expect(overlay.className).toMatch(/z-\[(11[5-9]|1[2-9]\d)\]/)
    act(() => root.unmount())
  })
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
