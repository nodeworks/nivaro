// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { RecordShareWithButton } from './RecordHeaderActions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Partner workspaces (Task 15): "Share with…" shows only to administrators, on a saved record of
// a collection some partner workspace shows.

const WS = '11111111-2222-4333-8444-555555555555'

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

async function mount(opts: { isAdmin: boolean; collection: string; itemId?: string }) {
  const request = vi.fn(async (cmd: { _path?: string }) => {
    const path = String(cmd?._path ?? '')
    if (path === '/admin/partner/workspaces')
      return { data: [{ id: WS, name: 'Suppliers', org_collection: 'suppliers' }] }
    if (path === `/admin/partner/workspaces/${WS}/collections`)
      return { data: [{ collection: 'quotes', share_field: null, share_field_may: 'read' }] }
    return { data: [] }
  })
  const client = { url: '', getToken: () => null, request } as unknown as NivaroClient
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const onOpen = vi.fn()
  await act(async () =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <NivaroProvider client={client}>
          <RecordShareWithButton
            collection={opts.collection}
            itemId={opts.itemId ?? '42'}
            isAdmin={opts.isAdmin}
            onOpen={onOpen}
          />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 20; i++) await act(async () => new Promise((r) => setTimeout(r, 5)))
  return { host, request, onOpen }
}

describe('RecordShareWithButton', () => {
  it('shows for an administrator when the collection has a partner view, and opens the panel', async () => {
    const { host, onOpen } = await mount({ isAdmin: true, collection: 'quotes' })
    const btn = host.querySelector<HTMLButtonElement>('[data-record-share-with]')
    expect(btn?.textContent).toContain('Share with partners')
    await act(async () => btn?.click())
    expect(onOpen).toHaveBeenCalledWith(btn)
  })

  it('stays away when no partner workspace shows the collection', async () => {
    const { host } = await mount({ isAdmin: true, collection: 'invoices' })
    expect(host.querySelector('[data-record-share-with]')).toBeNull()
  })

  it('never shows (nor asks) for someone who is not an administrator', async () => {
    const { host, request } = await mount({ isAdmin: false, collection: 'quotes' })
    expect(host.querySelector('[data-record-share-with]')).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

  it('stays away on a new record', async () => {
    const { host } = await mount({ isAdmin: true, collection: 'quotes', itemId: 'new' })
    expect(host.querySelector('[data-record-share-with]')).toBeNull()
  })
})
