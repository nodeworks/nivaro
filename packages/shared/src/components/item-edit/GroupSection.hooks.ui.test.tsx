// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { GroupSection } from './GroupSection'
import type { CMSField, FieldGroup, RenderFieldProps } from './types'

// 2026-12-02: a hide_when_empty section rendered null before its grid hooks ran; once its field
// filled after load it rendered more hooks than before and React threw "Rendered more hooks than
// during the previous render", taking the whole record page down (EFP bid record).
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let host: HTMLDivElement
let root: Root
let errors: unknown[]
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host, { onUncaughtError: (e) => errors.push(e) })
  errors = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const client = { getToken: () => null, request: vi.fn(async () => ({ data: null })) }
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

const group: FieldGroup = {
  id: 1,
  key: 'bid',
  label: 'Bid details',
  type: 'section',
  icon: null,
  sort: 1,
  is_collapsed: false,
  hide_when_empty: true
}
const fields = [
  { field: 'bid_amount', type: 'string', hidden: false, options: null }
] as unknown as CMSField[]

const renderField = ({ field, value }: RenderFieldProps) => (
  <span data-testid={`f-${field.field}`}>{String(value ?? '')}</span>
)

function section(isNew: boolean, value: unknown, visibility?: FieldGroup['visibility_mode']) {
  return (
    <QueryClientProvider client={queryClient}>
      <NivaroProvider client={client as never}>
        <GroupSection
          group={{ ...group, visibility_mode: visibility }}
          fields={fields}
          draft={{ bid_amount: value }}
          onChange={() => {}}
          relations={[]}
          collection='bids'
          itemId='7'
          errors={{}}
          visibleFields={new Set(['bid_amount'])}
          lockedFields={new Set()}
          renderField={renderField}
          isNew={isNew}
          fieldValues={[value]}
        />
      </NivaroProvider>
    </QueryClientProvider>
  )
}

async function render(node: ReturnType<typeof section>) {
  await act(async () => {
    root.render(node)
  })
}

describe('GroupSection hook order', () => {
  it('shows a hide_when_empty section once its field fills, without a hooks error', async () => {
    await render(section(false, null))
    expect(host.textContent).not.toContain('Bid details')

    await render(section(false, '1200'))
    expect(errors).toEqual([])
    expect(host.textContent).toContain('Bid details')
    expect(host.querySelector('[data-testid="f-bid_amount"]')?.textContent).toBe('1200')

    // …and hides again when it empties.
    await render(section(false, ''))
    expect(errors).toEqual([])
    expect(host.textContent).not.toContain('Bid details')
  })

  it('flips between new_only hidden and shown without a hooks error', async () => {
    await render(section(false, 'x', 'new_only'))
    expect(host.textContent).not.toContain('Bid details')
    await render(section(true, 'x', 'new_only'))
    expect(errors).toEqual([])
    expect(host.textContent).toContain('Bid details')
  })
})
