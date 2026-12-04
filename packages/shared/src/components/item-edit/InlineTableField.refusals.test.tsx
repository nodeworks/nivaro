// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { InlineTableField } from './InlineTableField'

// Rob 2026-12-03: adding a blank row to a bid that was sent to the vendor did nothing at all —
// the server refused (409 BID_NOT_DRAFT) and the grid swallowed it. Every refused line write
// in "saves as you go" mode now says why through the shared error toast (the server's
// sentence as the title, the code only in Details for support), and the grid shows only what
// was really saved.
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

const button = (text: RegExp) =>
  [...host.querySelectorAll('button')].find((b) => text.test(b.textContent ?? '')) ?? null

/** The title of the last error toast, and its options (description / action). */
const lastError = () => toastMock.error.mock.calls.at(-1) as [string, Record<string, unknown>?]

describe('a refused line write is never silent', () => {
  it('blank row: the server sentence is the toast title, the code stays out of it', async () => {
    await mount()
    const blank = button(/^blank row$/)
    expect(blank).not.toBeNull()
    await act(async () => blank?.click())
    await wait(50)
    expect(writes).toEqual([{ method: 'POST', path: expect.stringMatching(/^\/items\/bid_lines/) }])
    expect(toastMock.error).toHaveBeenCalledTimes(1)
    const [title, opts] = lastError()
    expect(title).toBe(REFUSAL)
    expect(JSON.stringify(opts ?? {})).not.toContain('BID_NOT_DRAFT')
    // a rule the server explained: no "Reload, then try again" (reloading changes nothing)
    // and the code + request id stay behind "Copy details" (for support)
    expect(opts?.description).toBeUndefined()
    expect((opts?.action as { label?: string } | undefined)?.label).toBe('Copy details')
    // no row appears: the grid shows only what was saved
    expect(host.querySelectorAll('[data-o2m-row]')).toHaveLength(0)
  })

  it('Add N blank rows: one toast for the refusal, not one per row', async () => {
    await mount()
    const count = host.querySelector<HTMLInputElement>('input[type="number"]')!
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(count, '3')
      count.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(/^blank rows$/)?.click())
    await wait(50)
    expect(writes).toHaveLength(1)
    expect(toastMock.error).toHaveBeenCalledTimes(1)
    expect(lastError()[0]).toBe(REFUSAL)
  })

  it('delete: a refused delete says why and the line stays', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount()
    expect(host.querySelectorAll('[data-o2m-row]').length).toBeGreaterThan(0)
    const del = host.querySelector<HTMLButtonElement>(
      '[data-o2m-row] button[aria-label="Delete line"]'
    )
    expect(del).not.toBeNull()
    // a saved line asks for a second click
    await act(async () => del?.click())
    await act(async () => del?.click())
    await wait(50)
    expect(writes.some((w) => w.method === 'DELETE')).toBe(true)
    expect(toastMock.error).toHaveBeenCalled()
    expect(lastError()[0]).toBe(REFUSAL)
    expect(host.querySelectorAll('[data-o2m-row]').length).toBeGreaterThan(0)
  })

  it('cell edit: a refused save says why and the line stays open with what was typed', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount()
    const cell = host.querySelector<HTMLElement>('[data-o2m-row] td:nth-child(2)')
    await act(async () => cell?.click())
    await wait(50)
    const input = [...host.querySelectorAll<HTMLInputElement>('input')].find(
      (i) => i.value === 'Cable'
    )
    expect(input).toBeTruthy()
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input!, 'Fiber')
      input!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(/^Save$/)?.click())
    await wait(80)
    expect(writes.some((w) => w.method === 'PATCH')).toBe(true)
    expect(lastError()[0]).toBe(REFUSAL)
    expect(
      [...host.querySelectorAll<HTMLInputElement>('input')].some((i) => i.value === 'Fiber')
    ).toBe(true)
  })

  it('a locked grid hides Add / blank row / delete and says why', async () => {
    rows = [{ id: 7, bid: 1, item: 'Cable', qty: 2 }]
    await mount({
      readOnly: true,
      lockedNote: 'Lines are locked while the bid is with the vendor.'
    })
    expect(host.querySelector('[data-grid-locked-note]')?.textContent).toBe(
      'Lines are locked while the bid is with the vendor.'
    )
    expect(button(/^blank row/)).toBeNull()
    expect(button(/Add row/)).toBeNull()
    expect(button(/Copy from/)).toBeNull()
    expect(host.querySelector('[data-o2m-row] button[aria-label="Delete line"]')).toBeNull()
  })
})
