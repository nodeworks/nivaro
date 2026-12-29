// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryTable } from './QueryTable'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const rows = [
  { workflow: 7, workflow_id: 'FU27-1' },
  { workflow: 8, workflow_id: null }
]
const config = { columns: [{ field: 'workflow_id', label: 'Workflow ID', link: true }] }

describe('QueryTable link column', () => {
  let root: Root | null = null
  afterEach(() => act(() => root?.unmount()))
  const show = (onRowClick?: (r: Record<string, unknown>) => void) => {
    const el = document.createElement('div')
    root = createRoot(el)
    act(() => root?.render(<QueryTable rows={rows} config={config} onRowClick={onRowClick} />))
    return el
  }

  it('opens the row once, and leaves an empty cell plain', () => {
    const open = vi.fn()
    const links = show(open).querySelectorAll<HTMLButtonElement>('[data-qt-link]')
    expect(links.length).toBe(1)
    act(() => links[0].click())
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(rows[0])
  })

  it('is plain text where rows open nothing', () => {
    expect(show().querySelector('[data-qt-link]')).toBeNull()
  })
})
