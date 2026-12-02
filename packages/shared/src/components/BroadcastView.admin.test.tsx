// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../context'
import { BroadcastView } from './BroadcastView'

// 0.3.230 parity: an admin host shows the admin extras (AI draft, Test on me, templates) at once,
// never only after /auth/me answers, and keeps them if that read fails.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
})

async function mount(isAdmin: boolean, me: () => Promise<unknown>) {
  const request = vi.fn(async (cmd: { _path?: string }) => {
    if (cmd?._path === '/auth/me') return me()
    return { data: [] }
  })
  const client = { url: 'http://test', getToken: () => null, request }
  host = document.createElement('div')
  document.body.appendChild(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root = createRoot(host as HTMLElement)
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin, userId: 'u-1' }}>
            <BroadcastView />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
  return { request }
}

/** The AI draft panel's open button: shown to administrators only. */
const draftOffered = () => !!host?.querySelector('[data-broadcast-draft-open]')

describe('BroadcastView admin extras', () => {
  it('an admin host sees them while /auth/me never answers', async () => {
    await mount(true, () => new Promise(() => {}))
    expect(draftOffered()).toBe(true)
  })

  it('an admin host sees them when /auth/me fails', async () => {
    await mount(true, async () => {
      throw new Error('down')
    })
    expect(draftOffered()).toBe(true)
  })

  it('a non-admin host: only when /auth/me says admin', async () => {
    await mount(false, async () => ({ data: { id: 'u-1', is_admin: false, permissions: [] } }))
    expect(draftOffered()).toBe(false)
  })
})
