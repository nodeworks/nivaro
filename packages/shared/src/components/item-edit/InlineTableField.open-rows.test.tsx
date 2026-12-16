// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrilldownContext, NivaroProvider } from '../../context'
import { InlineTableField } from './InlineTableField'

// Rob 2026-12-15: the read-only "Purchase order requests" grid on a Funding Authorization did
// nothing on a row click. A read-only grid's saved row now opens its record in the host's
// drill-down sheet (options.open_rows; on by default, `false` turns it off).
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const toastMock = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
    loading: vi.fn()
  })
)
vi.mock('sonner', () => ({ toast: toastMock, Toaster: () => null }))

const REFUSAL = 'This bid has been sent on; its lines can no longer be changed.'
const refused = () =>
  Object.assign(new Error(REFUSAL), {
    status: 409,
    response: { error: REFUSAL, code: 'BID_NOT_DRAFT' },
    requestId: 'req-1'
  })

const FIELDS = [
  {
    field: 'id',
    type: 'integer',
    interface: 'input',
    label: 'ID',
    hidden: true,
    readonly: true,
    sort: 0
  },
  { field: 'bid', type: 'integer', interface: 'input', label: 'Bid', hidden: true, sort: 1 },
  { field: 'item', type: 'string', interface: 'input', label: 'Item', sort: 2 },
  { field: 'qty', type: 'integer', interface: 'input', label: 'Qty', sort: 3 }
]
let rows: Array<Record<string, unknown>> = []
let writes: Array<{ method: string; path: string }> = []
const drillOpen = vi.fn()

function makeClient() {
  return {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: { _method?: string; _path: string }) => {
      const method = (cmd._method ?? 'GET').toUpperCase()
      const p = cmd._path
      if (method !== 'GET') {
        if (p.startsWith('/items/bid_lines')) {
          writes.push({ method, path: p })
          throw refused()
        }
        return { data: null }
      }
      if (p.startsWith('/field-config/bid_lines')) return { data: FIELDS }
      if (p.startsWith('/items/bid_lines'))
        return { data: rows, meta: { total_count: rows.length } }
      return { data: [] }
    })
  }
}

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}
const g = globalThis as Record<string, unknown>
g.ResizeObserver ??= NoopObserver
g.IntersectionObserver ??= NoopObserver
window.matchMedia ??= ((q: string) => ({
  matches: false,
  media: q,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false
})) as typeof window.matchMedia
Element.prototype.scrollIntoView ??= () => {}
g.CSS ??= { escape: (v: string) => v }

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  rows = []
  writes = []
  toastMock.error.mockClear()
  drillOpen.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })

async function mount(props: Partial<Parameters<typeof InlineTableField>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={makeClient() as never}>
          <DrilldownContext.Provider value={{ open: drillOpen }}>
            <InlineTableField
              relatedCollection='bid_lines'
              manyField='bid'
              parentId='1'
              parentCollection='bids'
              enableReorder={false}
              {...props}
            />
          </DrilldownContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 60 && !host.querySelector('table'); i++) await wait(10)
  await wait(100)
}

const firstRow = () => host.querySelector<HTMLElement>('[data-o2m-row]')

describe('read-only grid rows open their record (open_rows)', () => {
  it('a click on a saved row opens it in the drill-down sheet', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount({ readOnly: true })
    const row = firstRow()
    expect(row?.dataset.openRow).toBe('')
    await act(async () => row?.click())
    expect(drillOpen).toHaveBeenCalledWith({
      collection: 'bid_lines',
      itemId: '7',
      layoutId: null,
      width: null
    })
  })

  it('Enter on a focused row opens it too; the layout can pick the form and width', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount({ readOnly: true, openRows: { layout_id: 12, width: '70%' } })
    const row = firstRow()
    expect(row?.tabIndex).toBe(0)
    await act(async () => {
      row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(drillOpen).toHaveBeenCalledWith({
      collection: 'bid_lines',
      itemId: '7',
      layoutId: 12,
      width: '70%'
    })
  })

  it('open_rows: false keeps the rows inert', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount({ readOnly: true, openRows: false })
    const row = firstRow()
    expect(row?.dataset.openRow).toBeUndefined()
    await act(async () => row?.click())
    expect(drillOpen).not.toHaveBeenCalled()
  })

  it('an editable grid keeps its row editor', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount()
    await act(async () => firstRow()?.click())
    await wait(20)
    expect(drillOpen).not.toHaveBeenCalled()
    expect(firstRow()?.dataset.o2mEditing).toBe('')
  })
})
