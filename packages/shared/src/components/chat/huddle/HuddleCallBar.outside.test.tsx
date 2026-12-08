// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../../../context'
import { type ChatConfig, ChatConfigContext } from '../chat-core'
import { HuddleCallBar } from './HuddleCallBar'
import type { HuddlePipHandle } from './huddle-pip'
import type { HuddleHandle } from './useHuddle'

// Vendor chat part 2 (Task 9): a call in a room shared with an outside organisation says so on
// its call bar ("Vendor · Acme Electric"); an internal call shows nothing new.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLElement | null = null

async function mount(outside: { noun: string; org_name: string } | null) {
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async () => ({ data: [] }))
  }
  const huddle = {
    enabled: true,
    state: {
      status: 'live',
      room: 'ch:out-0123456789ab',
      muted: false,
      sharing: false,
      startedAt: Date.now(),
      handAt: null,
      peers: []
    },
    support: { screen: true },
    roster: [],
    inThis: true,
    inOther: false,
    toggleMute: vi.fn(),
    toggleShare: vi.fn(),
    join: vi.fn(),
    leave: vi.fn()
  } as unknown as HuddleHandle
  const pip = { supported: false, open: false, toggle: vi.fn() } as unknown as HuddlePipHandle
  host = document.createElement('div')
  document.body.appendChild(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root = createRoot(host as HTMLElement)
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin: false, userId: 'u-1' }}>
            <ChatConfigContext.Provider
              value={
                {
                  collections: {
                    messages: 'chat_messages',
                    reads: 'chat_reads',
                    presence: 'presence'
                  },
                  globalRoom: 'global',
                  globalLabel: 'General',
                  me: { id: 'u-1', name: 'Sam' },
                  onlineUsers: []
                } as unknown as ChatConfig
              }
            >
              <HuddleCallBar
                room='ch:out-0123456789ab'
                me={{ id: 'u-1', name: 'Sam' }}
                huddle={huddle}
                pip={pip}
                renderAvatar={() => null}
                outside={outside}
              />
            </ChatConfigContext.Provider>
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe('HuddleCallBar outside marker', () => {
  it('shows the outside organisation on a call in an outside room', async () => {
    await mount({ noun: 'Vendor', org_name: 'Acme Electric' })
    const badge = host?.querySelector('[data-chat-outside-badge]')
    expect(badge?.textContent).toBe('Vendor · Acme Electric')
  })

  it('an internal call shows no badge', async () => {
    await mount(null)
    expect(host?.querySelector('[data-chat-outside-badge]')).toBeNull()
  })
})
