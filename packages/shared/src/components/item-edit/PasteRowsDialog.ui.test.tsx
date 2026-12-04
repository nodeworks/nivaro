// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GridBulkEditDialog } from './GridBulkEditDialog'
import { PasteRowsDialog } from './PasteRowsDialog'
import type { CMSField } from './types'

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)))
const typeInto = (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  const set = Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set
  act(() => {
    set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = (name: RegExp) =>
  [...document.querySelectorAll('button')].find((b) => name.test(b.textContent ?? '')) as
    | HTMLButtonElement
    | undefined

describe('PasteRowsDialog', () => {
  const config = {
    label: 'Paste from Excel',
    columns: ['sow_item', 'quantity'],
    match: { sow_item: 'sow_code' }
  }
  it('looks codes up, lists what it leaves out, adds only matched rows, keeps refusals', async () => {
    const lookup = vi.fn(async () => [
      { id: 10, sow_code: '1001B' },
      { id: 11, sow_code: '3001a' }
    ])
    const onAdd = vi.fn(async (rows: Array<{ line: number }>) =>
      rows.map((r) => ({ line: r.line, error: null }))
    )
    const onOpenChange = vi.fn()
    act(() =>
      root.render(
        <PasteRowsDialog
          open
          onOpenChange={onOpenChange}
          config={config}
          kinds={{ sow_item: 'match', quantity: 'number' }}
          labels={{ sow_item: 'SOW item', quantity: 'Qty' }}
          lookup={lookup}
          onAdd={onAdd}
        />
      )
    )
    const box = document.querySelector('textarea') as HTMLTextAreaElement
    typeInto(box, 'Code\tQty\n1001b\t2\nNOPE\t1\n3001a\t1')
    await wait(400)
    expect(lookup).toHaveBeenCalledWith('sow_item', ['1001b', 'NOPE', '3001a'])
    expect(document.body.textContent).toContain('2 lines ready to add')
    expect(document.body.textContent).toContain('No SOW item “NOPE” on this list')
    expect(document.body.textContent).toContain('first line looked like column headings')
    await act(async () => button(/^Add 2 lines$/)?.click())
    expect(onAdd).toHaveBeenCalledWith([
      { line: 2, label: '1001b · 2', row: { sow_item: 10, quantity: 2 } },
      { line: 4, label: '3001a · 1', row: { sow_item: 11, quantity: 1 } }
    ])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('a refused line stays listed in the server’s words; the dialog stays open', async () => {
    const lookup = vi.fn(async () => [{ id: 10, sow_code: '1001b' }])
    const onAdd = vi.fn(async (rows: Array<{ line: number }>) =>
      rows.map((r) => ({ line: r.line, error: new Error('This bid has been sent on.') }))
    )
    const onOpenChange = vi.fn()
    act(() =>
      root.render(
        <PasteRowsDialog
          open
          onOpenChange={onOpenChange}
          config={config}
          kinds={{ sow_item: 'match', quantity: 'number' }}
          labels={{ sow_item: 'SOW item', quantity: 'Qty' }}
          lookup={lookup}
          onAdd={onAdd}
        />
      )
    )
    typeInto(document.querySelector('textarea') as HTMLTextAreaElement, '1001b\t2')
    await wait(400)
    await act(async () => button(/^Add 1 line$/)?.click())
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(document.body.textContent).toContain('1 line not added')
  })
})

describe('GridBulkEditDialog multiply', () => {
  it('a number column switched to Multiply sends the factor, not a value', async () => {
    const onApply = vi.fn(async () => {})
    const cols = [
      { field: 'quantity', type: 'decimal', interface: 'input', label: 'Qty' },
      { field: 'note', type: 'string', interface: 'input', label: 'Note' }
    ] as unknown as CMSField[]
    act(() =>
      root.render(
        <GridBulkEditDialog
          open
          onOpenChange={() => {}}
          columns={cols}
          rows={[{ quantity: 2 }, { quantity: 3 }]}
          relations={[]}
          collection='lines'
          onApply={onApply}
        />
      )
    )
    const radios = [...document.querySelectorAll('button[aria-pressed]')] as HTMLButtonElement[]
    expect(radios).toHaveLength(2) // only the number column offers Set / Multiply
    act(() => radios[1].click())
    const factor = document.querySelector('input[aria-label="Multiply Qty by"]') as HTMLInputElement
    typeInto(factor, 'abc')
    expect(button(/Apply to 2 lines/)?.disabled).toBe(true)
    typeInto(factor, '1.5')
    await act(async () => button(/Apply to 2 lines/)?.click())
    expect(onApply).toHaveBeenCalledWith({}, { multiply: { quantity: 1.5 } })
  })
})
