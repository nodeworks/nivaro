// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPanel } from './ChatPanel'
import { type ChatConfig, ChatConfigContext } from './chat-core'

// Partner chat in the staff panel: rooms shared with an outside organisation carry its badge
// and, read-only, a note instead of the composer; vendor people on the Online list carry the
// badge and "Message" opens the one outside conversation (POST /chat/outside/dm), never a dm:.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const q = vi.hoisted(() => ({ presence: undefined as unknown, rooms: undefined as unknown }))
const calls = vi.hoisted(() => [] as Array<{ method: string; path: string; body?: unknown }>)
vi.mock('../../context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../context')>()),
  useNivaroClient: () => ({
    request: async (cmd: unknown) => {
      const c = cmd as { _method: string; _path: string; _body?: unknown }
      calls.push({ method: c._method, path: c._path, body: c._body })
      if (c._path === '/chat/outside/dm')
        return { data: { room: 'ch:out-0123456789ab', created: true } }
      if (c._path === '/presence/online') return q.presence
      if (c._path === '/chat/rooms') return { data: q.rooms }
      if (c._path.endsWith('/info'))
        return {
          data: {
            room: 'x',
            kind: 'channel',
            members: [],
            member_count: 2,
            online_count: 0,
            created_by: null,
            created_at: null,
            file_count: 0,
            pin_count: 0,
            notify: { muted: false, mode: 'all' }
          }
        }
      if (c._method === 'GET' && /\/(messages|pins|shared|read-marks)/.test(c._path))
        return { data: [], meta: { has_older: false, has_newer: false, anchor: null } }
      return { data: [] }
    }
  }),
  useItemEditAuth: () => ({ isAdmin: true }),
  useNavigation: () => ({ navigate: () => {} })
}))

const ME = { id: 'me-0001', name: 'Me' }
const ANN = 'a0000000-0000-4000-8000-00000000000a'
const MARK = { org_id: 'ORG-A', org_name: 'Acme Electric', noun: 'Vendor' }

function config(): ChatConfig {
  return {
    collections: { messages: 'chat_messages', reads: 'chat_reads', presence: 'presence' },
    globalRoom: 'global',
    globalLabel: 'General',
    me: ME,
    onlineUsers: []
  } as unknown as ChatConfig
}

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  calls.length = 0
  q.presence = { data: [], config: {} }
  q.rooms = []
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function render(props: Record<string, unknown> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ChatConfigContext.Provider,
          { value: config() },
          createElement(ChatPanel, { open: true, onClose: () => {}, ...props } as never)
        )
      )
    )
  })
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
}

describe('ChatPanel outside rooms', () => {
  it('the Online tab shows a vendor row with the badge; Message opens the outside DM', async () => {
    q.presence = {
      data: [
        { user_id: ANN, display_name: 'Ann Acme', partner: MARK, is_idle: false, state: 'active' }
      ],
      config: {}
    }
    await render()
    const row = host.querySelector('[data-chat-online-row]')
    expect(row?.textContent).toContain('Ann Acme')
    expect(row?.querySelector('[data-chat-outside-badge]')?.textContent).toBe(
      'Vendor · Acme Electric'
    )
    const open = row?.querySelector(
      '[aria-description="Opens a direct message"]'
    ) as HTMLButtonElement
    await act(async () => {
      open.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(calls).toContainEqual({
      method: 'POST',
      path: '/chat/outside/dm',
      body: { user_id: ANN }
    })
    expect(calls.some((c) => c.path.includes('dm:'))).toBe(false)
  })

  it('lists an outside room with its badge and shows the read-only note instead of the composer', async () => {
    const room = 'ch:out-0123456789ab'
    q.rooms = [
      {
        room,
        kind: 'channel',
        label: 'Ann Acme',
        unread: 0,
        muted: false,
        joined: true,
        channel: {
          id: 5,
          visibility: 'private',
          role: null,
          topic: null,
          created_by: null,
          is_direct: true
        },
        last_message: null,
        outside: { kind: 'outside_dm', ...MARK, read_only: true }
      }
    ]
    await render({ requestedRoom: { room, label: 'Ann Acme', nonce: 1 } })
    expect(host.textContent).toContain(
      'You can read this conversation. Ann Acme is no longer working with Acme Electric here, so new messages are off.'
    )
    expect(host.querySelector('textarea')).toBeNull()
  })
})
