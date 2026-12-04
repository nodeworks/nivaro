// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { gridToolsConfig, resetUndo } from './grid-tools'

// Grid tools (2026-12-03, grid-tools.ts): the Group switch, Duplicate and Undo on a live grid.
import { InlineTableField } from './InlineTableField'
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
  { field: 'zone_name', type: 'string', interface: 'input', label: 'Zone', sort: 3 },
  {
    field: 'qty',
    type: 'integer',
    interface: 'input',
    label: 'Qty',
    sort: 4,
    options: { aggregate: 'sum' }
  },
  { field: 'total', type: 'decimal', interface: 'input', label: 'Total', readonly: true, sort: 5 }
]
let rows: Array<Record<string, unknown>> = []
let writes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = []
let nextId = 100

function makeClient() {
  return {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(
      async (cmd: { _method?: string; _path: string; _body?: Record<string, unknown> }) => {
        const method = (cmd._method ?? 'GET').toUpperCase()
        const p = cmd._path
        if (method !== 'GET') {
          writes.push({ method, path: p, body: cmd._body })
          if (method === 'POST' && p.startsWith('/items/bid_lines')) {
            const id = nextId++
            rows = [...rows, { ...(cmd._body ?? {}), id }]
            return { data: { id } }
          }
          if (method === 'DELETE' && p.startsWith('/items/bid_lines/')) {
            const id = Number(p.split('/')[3].split('?')[0])
            rows = rows.filter((r) => r.id !== id)
            return { data: null }
          }
          return { data: null }
        }
        if (p.startsWith('/field-config/bid_lines')) return { data: FIELDS }
        if (/^\/items\/bid_lines\/\d+/.test(p)) {
          const id = Number(p.split('/')[3].split('?')[0])
          return { data: rows.find((r) => r.id === id) ?? null }
        }
        if (p.startsWith('/items/bid_lines'))
          return { data: rows, meta: { total_count: rows.length } }
        return { data: [] }
      }
    )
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
  rows = [
    { id: 1, bid: 1, item: 'A', zone_name: 'Zone 1', qty: 2, total: 20 },
    { id: 2, bid: 1, item: 'B', zone_name: 'Zone 2', qty: 3, total: 30 },
    { id: 3, bid: 1, item: 'C', zone_name: 'Zone 1', qty: 4, total: 40 }
  ]
  writes = []
  nextId = 100
  resetUndo()
  localStorage.clear()
  toastMock.error.mockClear()
  toastMock.warning.mockClear()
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
          <InlineTableField
            relatedCollection='bid_lines'
            manyField='bid'
            parentId='1'
            parentCollection='bids'
            enableReorder={false}
            {...props}
          />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 60 && !host.querySelector('table'); i++) await wait(10)
  await wait(100)
}

const button = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined
const click = (el: Element | undefined | null) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })

describe('Group switch (group_views)', () => {
  it("starts ungrouped and groups the lines by a view with each group's subtotal", async () => {
    await mount({
      tools: gridToolsConfig({ group_views: [{ label: 'By zone', by: 'zone_name' }] })
    })
    const sw = host.querySelector('[data-grid-group-views]')
    expect(sw).not.toBeNull()
    expect(button('None')?.getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).not.toContain('Zone 1 ·')
    await click(button('By zone'))
    await wait(50)
    expect(button('By zone')?.getAttribute('aria-pressed')).toBe('true')
    const sections = [...host.querySelectorAll('[data-grid-section]')]
    expect(sections.map((s) => s.getAttribute('data-grid-section'))).toEqual(['Zone 1', 'Zone 2'])
    // Zone 1 = lines A (2) + C (4): its subtotal sums them.
    expect(sections[0].textContent).toContain('6')
    await click(button('None'))
    await wait(50)
    expect(host.querySelectorAll('[data-grid-section]')).toHaveLength(0)
    expect(localStorage.getItem('nvr_grid_group:bid_lines:bid')).toBeNull()
  })

  it('offers a min_groups view only when the lines make that many groups', async () => {
    rows = rows.map((r) => ({ ...r, zone_name: 'Zone 1' }))
    await mount({
      tools: gridToolsConfig({
        group_views: [{ label: 'By zone', by: 'zone_name', min_groups: 2 }]
      })
    })
    expect(host.querySelector('[data-grid-group-views]')).toBeNull()
  })
})

describe('Duplicate (row_duplicate) and Undo (undo_last)', () => {
  it('duplicates a line with its typed values, and Undo removes the copy', async () => {
    await mount({ tools: gridToolsConfig({ row_duplicate: true, undo_last: true }) })
    await click(host.querySelector('[data-row-duplicate="2"]'))
    await wait(50)
    const post = writes.find((w) => w.method === 'POST')
    expect(post?.body).toMatchObject({ item: 'B', zone_name: 'Zone 2', qty: 3, bid: '1' })
    expect(post?.body).not.toHaveProperty('total')
    expect(post?.body).not.toHaveProperty('id')
    const undo = host.querySelector('[data-grid-undo]')
    expect(undo?.getAttribute('aria-label')).toBe('Undo: Duplicated line 2')
    await click(undo)
    await wait(50)
    expect(
      writes.some((w) => w.method === 'DELETE' && w.path.startsWith('/items/bid_lines/100'))
    ).toBe(true)
    expect(host.querySelector('[data-grid-undo]')).toBeNull()
  })

  it('shows no Undo or Duplicate on a grid that does not ask for them', async () => {
    await mount()
    expect(host.querySelector('[data-row-duplicate]')).toBeNull()
    expect(host.querySelector('[data-grid-undo]')).toBeNull()
  })
})

describe('Undo a removed line (undo_last)', () => {
  it('puts the removed line back with its typed values', async () => {
    await mount({ tools: gridToolsConfig({ undo_last: true }) })
    const del = () =>
      [...host.querySelectorAll('tr')]
        .find((tr) => tr.textContent?.includes('B'))
        ?.querySelector(
          '[aria-label="Delete line"], [aria-label="Click again to delete this line"]'
        )
    await click(del())
    await click(del())
    await wait(50)
    expect(
      writes.some((w) => w.method === 'DELETE' && w.path.startsWith('/items/bid_lines/2'))
    ).toBe(true)
    const undo = host.querySelector('[data-grid-undo]')
    expect(undo?.getAttribute('aria-label')).toBe('Undo: Removed line 2')
    await click(undo)
    await wait(50)
    const put = writes.filter((w) => w.method === 'POST').at(-1)
    expect(put?.body).toMatchObject({ item: 'B', zone_name: 'Zone 2', qty: 3, bid: '1' })
    expect(put?.body).not.toHaveProperty('total')
  })
})
