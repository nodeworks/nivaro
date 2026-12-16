// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../context'
import { type ReadViewLayout, RecordReadView } from './RecordReadView'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The Summary view shows a relation-path placement's value (it has no column on the record):
// one resolve-paths read, as the record form makes, and the placement's currency format.

const FIELDS = [
  { field: 'id', type: 'integer', label: 'ID' },
  { field: 'title', type: 'string', label: 'Title' }
]
const assign = (field: string, sort: number, overrides: unknown = null) => ({
  field,
  group_key: 'main',
  sort,
  label_override: field.includes('.') ? 'Funding available' : null,
  is_visible: true,
  overrides
})
const LAYOUT = {
  layout: { id: 7, name: 'Order', header_fields: [], hide_empty: false },
  groups: [{ key: 'main', label: 'Main', type: 'section', sort: 1 }],
  assignments: [
    assign('title', 1),
    assign('budget.funding_available', 2, { options: { format: 'currency' } })
  ]
} as unknown as ReadViewLayout

const calls: Array<{ path?: string; params?: unknown }> = []
function client() {
  return {
    request: vi.fn(async (cmd: { _path?: string; _params?: unknown }) => {
      calls.push({ path: cmd._path, params: cmd._params })
      if (cmd._path === '/collections/orders') return { data: { fields: FIELDS, relations: [] } }
      if (cmd._path === '/field-config/orders') return { data: FIELDS }
      if (cmd._path === '/items/orders/5') return { data: { id: 5, title: 'Pump' } }
      if (cmd._path === '/items/orders/5/resolve-paths')
        return {
          data: {
            'budget.funding_available': {
              value: '99131.44',
              ids: ['9'],
              target_collection: 'budgets'
            }
          }
        }
      return { data: null }
    })
  } as unknown as NivaroClient
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  calls.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('RecordReadView relation-path placements', () => {
  it('resolves the path and shows the value with its currency format', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <NivaroProvider client={client()}>
            <RecordReadView collection='orders' itemId='5' layoutData={LAYOUT} />
          </NivaroProvider>
        </QueryClientProvider>
      )
    })
    for (let i = 0; i < 8; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
    expect(calls.some((c) => c.path === '/items/orders/5/resolve-paths')).toBe(true)
    const dd = host.querySelector('[data-replay-field="budget.funding_available"]')
    expect(dd?.textContent).toContain('$99,131.44')
  })
})
