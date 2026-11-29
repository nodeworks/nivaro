// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { MultiPick } from './CollectionBrowserView'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPTIONS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
  { value: 'c', label: 'Gamma' }
]

function mount(selected: string[], onChange = vi.fn()) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() =>
    root.render(
      <MultiPick block label='All' options={OPTIONS} selected={selected} onChange={onChange} />
    )
  )
  act(() => host.querySelector('button')!.click())
  const row = () => host.querySelector('[data-cbv-select-all]') as HTMLLabelElement | null
  return { host, root, row, onChange }
}

describe('MultiPick Select all / Select none', () => {
  it('selects every option when not all are picked', () => {
    const { row, onChange, root } = mount(['b'])
    expect(row()?.textContent).toContain('Select all')
    act(() => row()!.querySelector('input')!.click())
    expect(onChange).toHaveBeenCalledWith(['b', 'a', 'c'])
    act(() => root.unmount())
  })

  it('reads Select none and clears when every option is picked', () => {
    const { row, onChange, root } = mount(['a', 'b', 'c'])
    expect(row()?.textContent).toContain('Select none')
    act(() => row()!.querySelector('input')!.click())
    expect(onChange).toHaveBeenCalledWith([])
    act(() => root.unmount())
  })
})
