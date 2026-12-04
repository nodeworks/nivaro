// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../context'
import { RowActionsMenu } from './CollectionBrowserView'

// Bid idea 69 — a host's own row-menu entries ("Compare with…") sit under Open / Peek and
// close the menu when picked.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), info: vi.fn(), error: vi.fn() })
}))

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

const tick = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((r) => setTimeout(r, 0)))
}

async function render(props: {
  label?: string
  row?: Record<string, unknown>
  meta?: Record<string, unknown>
  hostActions?: Array<{ key: string; label: string; onSelect: () => void }>
}) {
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async () => ({ data: null }))
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (props.meta) qc.setQueryData(['cbv-collection-meta', 'workflows'], props.meta)
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin: true } as never}>
            <RowActionsMenu
              collection='workflows'
              id={367714}
              hasPipeline={false}
              onOpen={() => {}}
              urlFor={() => '#'}
              onDeleted={() => {}}
              label={props.label}
              row={props.row}
              hostActions={props.hostActions}
            />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
}

const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)

describe('RowActionsMenu — host actions', () => {
  it('lists the host entry and runs it once, closing the menu', async () => {
    const onSelect = vi.fn()
    await render({
      label: 'BID-26-0012',
      hostActions: [{ key: 'compare', label: 'Compare with…', onSelect }]
    })
    const trigger = document.querySelector<HTMLButtonElement>(
      '[aria-label="Actions for BID-26-0012"]'
    )
    await act(async () => trigger?.click())
    await tick()
    const entry = document.querySelector<HTMLButtonElement>('[data-row-host-action="compare"]')
    expect(entry?.textContent).toBe('Compare with…')
    await act(async () => entry?.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-row-host-action="compare"]')).toBeNull()
  })

  it('a host with no entries adds nothing', async () => {
    await render({ label: 'BID-26-0013' })
    const trigger = document.querySelector<HTMLButtonElement>(
      '[aria-label="Actions for BID-26-0013"]'
    )
    await act(async () => trigger?.click())
    await tick()
    expect(button('Open')).toBeTruthy()
    expect(document.querySelector('[data-row-host-action]')).toBeNull()
  })
})
