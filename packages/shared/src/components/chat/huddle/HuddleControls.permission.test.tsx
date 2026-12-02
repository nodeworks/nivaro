// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../../../context'
import { HuddleControls } from './HuddleControls'
import type { HuddleHandle } from './useHuddle'

// core.chat.record_huddle (Task 19): Start shows in a record's room only to a holder; channels,
// General and DMs never ask for it.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLElement | null = null

async function mount(
  room: string,
  permissions: string[] | undefined,
  answer?: () => Promise<unknown>
) {
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(
      answer ??
        (async () => ({
          data: {
            id: 'u-1',
            role: 'r',
            is_admin: false,
            ...(permissions ? { permissions } : {})
          }
        }))
    )
  }
  const huddle = {
    enabled: true,
    state: { status: 'idle', room: null },
    roster: [],
    inThis: false,
    inOther: false,
    join: vi.fn(),
    leave: vi.fn()
  } as unknown as HuddleHandle
  host = document.createElement('div')
  document.body.appendChild(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root = createRoot(host as HTMLElement)
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin: false, userId: 'u-1' }}>
            <HuddleControls
              room={room}
              roomLabel='Room'
              huddle={huddle}
              renderAvatar={() => null}
            />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
}

const start = () => host?.querySelector('[data-huddle-start]')

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
})

describe('HuddleControls and core.chat.record_huddle', () => {
  it('no Start in a record room without it; Start with it', async () => {
    await mount('ord:ORD-1', [])
    expect(start()).toBeNull()
    act(() => root?.unmount())
    host?.remove()
    await mount('ord:ORD-1', ['core.chat.record_huddle'])
    expect(start()).not.toBeNull()
  })

  it('Start shows while the list is unknown (loading, failed, or no field), as on 0.3.230', async () => {
    // Still loading.
    await mount('ord:ORD-1', [], () => new Promise(() => {}))
    expect(start()).not.toBeNull()
    act(() => root?.unmount())
    host?.remove()
    // The read failed.
    await mount('ord:ORD-1', [], async () => {
      throw new Error('down')
    })
    expect(start()).not.toBeNull()
    act(() => root?.unmount())
    host?.remove()
    // An answer without `permissions` (older server / failed read there).
    await mount('ord:ORD-1', undefined)
    expect(start()).not.toBeNull()
  })

  it('channels never ask for it', async () => {
    await mount('ch:42', [])
    expect(start()).not.toBeNull()
  })
})
