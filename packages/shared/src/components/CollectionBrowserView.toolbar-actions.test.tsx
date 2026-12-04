// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../context'
import { CollectionBrowserView } from './CollectionBrowserView'

/**
 * `toolbarActions` — a host's own control in the list toolbar (EFP: "Bid templates" on the
 * Bids list, administrators only), directly left of Create at every width.
 */
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}
window.matchMedia ??= ((q: string) => ({
  matches: false,
  media: q,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  onchange: null,
  dispatchEvent: () => false
})) as never
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), info: vi.fn(), error: vi.fn() })
}))

type Cmd = { _path: string }

const client = {
  url: 'http://test',
  getToken: () => null,
  request: vi.fn(async (cmd: Cmd) => {
    if (cmd._path === '/collections/vendor_bids')
      return {
        data: {
          collection: 'vendor_bids',
          display_name: 'Bids',
          fields: [
            { field: 'id', type: 'integer', hidden: false },
            { field: 'name', type: 'string', hidden: false }
          ],
          relations: [],
          browser_config: {}
        }
      }
    if (cmd._path === '/items/vendor_bids') return { data: [{ id: 1, name: 'B1' }], total: 1 }
    if (cmd._path === '/saved-views') return { data: [] }
    return { data: null }
  })
}

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

async function mount(extra: Record<string, unknown>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin: false } as never}>
            <CollectionBrowserView collection='vendor_bids' {...extra} />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 25; i++) await act(async () => new Promise((r) => setTimeout(r, 0)))
}

const link = (
  <a href='/admin/bid-templates' data-host-link=''>
    Bid templates
  </a>
)
const trailOf = () => document.querySelector('[data-overflow-rail] > div.ml-auto:last-child')

describe('CollectionBrowserView toolbarActions', () => {
  it('draws the host control directly left of Create, in the part of the toolbar that never folds', async () => {
    await mount({ toolbarActions: link })
    const slot = document.querySelector('[data-cbv-toolbar-actions]')
    expect(slot?.querySelector('[data-host-link]')?.textContent).toBe('Bid templates')
    // Not a rail item (those fold into ⋯ on a phone): it lives in the trail with Create.
    expect(slot?.closest('[data-rail-item]')).toBeNull()
    expect(slot?.parentElement).toBe(trailOf())
    const create = slot?.nextElementSibling
    expect(create?.textContent).toContain('+')
  })

  it('takes Create’s place when the list has no Create button', async () => {
    await mount({ toolbarActions: link, showCreate: false })
    const trail = trailOf()
    expect(trail?.children).toHaveLength(1)
    expect(trail?.firstElementChild?.hasAttribute('data-cbv-toolbar-actions')).toBe(true)
  })

  it('adds nothing when the host passes none', async () => {
    await mount({})
    expect(document.querySelector('[data-cbv-toolbar-actions]')).toBeNull()
    expect(document.body.textContent).not.toContain('Bid templates')
  })
})
