// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'

// A select choice with a `tone` is drawn as a chip in the grid (EFP bid lines: "Overridden").
import { fieldChoiceTone } from './helpers'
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
  {
    field: 'pricing',
    type: 'string',
    interface: 'select-dropdown',
    label: 'Pricing',
    sort: 3,
    options: {
      choices: [
        { text: 'Price list', value: 'matrix' },
        { text: 'Overridden', value: 'override', tone: 'amber' }
      ]
    }
  },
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
    { id: 1, bid: 1, item: 'A', pricing: 'matrix', qty: 2, total: 20 },
    { id: 2, bid: 1, item: 'B', pricing: 'override', qty: 3, total: 30 }
  ]
  writes = []
  nextId = 100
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

describe('select choice tone', () => {
  it('reads the tone of the choice a value names; unknown tones are none', () => {
    const options = {
      choices: [
        { text: 'A', value: 'a', tone: 'amber' },
        { text: 'B', value: 'b', tone: 'neon' },
        { text: 'C', value: 1 }
      ]
    }
    expect(fieldChoiceTone(options, 'a')).toBe('amber')
    expect(fieldChoiceTone(JSON.stringify(options), 'a')).toBe('amber')
    expect(fieldChoiceTone(options, 'b')).toBeNull()
    expect(fieldChoiceTone(options, '1')).toBeNull()
    expect(fieldChoiceTone(options, ['a'])).toBeNull()
    expect(fieldChoiceTone(options, null)).toBeNull()
  })

  it('draws a toned choice as a chip and the others as plain text', async () => {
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
            />
          </NivaroProvider>
        </QueryClientProvider>
      )
    )
    for (let i = 0; i < 60 && !host.querySelector('table'); i++) await wait(10)
    await wait(100)
    const chips = [...host.querySelectorAll('[data-choice-tone]')]
    expect(chips.map((c) => [c.getAttribute('data-choice-tone'), c.textContent])).toEqual([
      ['amber', 'Overridden']
    ])
    expect(host.textContent).toContain('Price list')
    expect(writes).toEqual([])
  })
})
