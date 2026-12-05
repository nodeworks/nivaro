// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { CommentPanel } from './CommentPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Partner workspaces (Task 15): a record's comments split into the internal thread and one
// thread per partner organisation; replying inside an organisation's thread names it.

const ORG_A = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c01'
const ORG_B = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c02'

const COMMENTS = [
  {
    id: 'c1',
    text: 'Internal: check the price first',
    user: { id: 'U-1', first_name: 'Pat', last_name: 'Staff', email: 'p@x' },
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    mentions: [],
    partner_org_id: null,
    partner_org_name: null
  },
  {
    id: 'c2',
    text: '<p>Quote attached &lt;b&gt;today&lt;/b&gt;</p><p><img src=x onerror="window.__pwned=1">Second line</p>',
    user: { id: 'U-9', first_name: 'Sam', last_name: 'Supplier', email: 's@a' },
    created_at: '2026-12-02T10:00:00Z',
    updated_at: '2026-12-02T10:00:00Z',
    mentions: [],
    partner_org_id: ORG_A,
    partner_org_name: 'Acme Supply'
  },
  {
    id: 'c3',
    text: '<p>We can deliver Friday</p>',
    user: { id: 'U-8', first_name: 'Bo', last_name: 'Builder', email: 'b@b' },
    created_at: '2026-12-03T10:00:00Z',
    updated_at: '2026-12-03T10:00:00Z',
    mentions: [],
    partner_org_id: ORG_B,
    partner_org_name: 'Beacon Parts'
  }
]

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

async function mount() {
  const posts: Array<Record<string, unknown>> = []
  const client = {
    url: '',
    getToken: () => null,
    request: vi.fn(async (cmd: { _path?: string; _method?: string; _body?: unknown }) => {
      const path = String(cmd?._path ?? '')
      if (cmd._method === 'POST' && path === '/comments') {
        posts.push(cmd._body as Record<string, unknown>)
        return { data: { id: 'new' } }
      }
      if (path.includes('/comments/related')) return { data: [] }
      if (path === '/comments') return { data: COMMENTS }
      return { data: [] }
    })
  } as unknown as NivaroClient
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <NivaroProvider client={client}>
          <CommentPanel collection='quotes' item='42' defaultExpanded />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 30 && !host.querySelector('[data-comment-id]'); i++)
    await act(async () => new Promise((r) => setTimeout(r, 10)))
  return { host, posts }
}

const ids = (host: HTMLElement) =>
  [...host.querySelectorAll('[data-comment-id]')].map((e) => e.getAttribute('data-comment-id'))

async function click(el: Element | null) {
  if (!el) throw new Error('missing element')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}

describe('CommentPanel partner threads', () => {
  it('shows the internal thread first, and one tab per organisation with its badge', async () => {
    const { host } = await mount()
    const tabs = [...host.querySelectorAll('[data-partner-thread-tab]')]
    expect(tabs.map((t) => t.getAttribute('data-partner-thread-tab'))).toEqual([
      'internal',
      ORG_A,
      ORG_B
    ])
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(tabs[1].querySelector('[data-partner-org-badge]')?.textContent).toContain('Acme Supply')
    expect(ids(host)).toEqual(['c1'])
  })

  it('an organisation thread holds only its comments, as plain text', async () => {
    const { host } = await mount()
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_A}"]`))
    expect(ids(host)).toEqual(['c2'])
    const body = host.querySelector('[data-comment-id="c2"] [data-partner-plain]')
    expect(body?.textContent).toContain('Quote attached <b>today</b>')
    expect(body?.textContent).toContain('Second line')
    // Nothing the partner typed became markup on this page.
    expect(host.querySelector('[data-comment-id="c2"] img')).toBeNull()
    expect(host.querySelector('[data-comment-id="c2"] b')).toBeNull()
    expect((window as { __pwned?: number }).__pwned).toBeUndefined()
  })

  it('a reply inside an organisation thread carries partner_org_id; an internal one does not', async () => {
    const { host, posts } = await mount()
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_B}"]`))
    const box = host.querySelector<HTMLTextAreaElement>('[data-partner-reply] textarea')
    expect(box).not.toBeNull()
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      set?.call(box, 'Friday works')
      box?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      host
        .querySelector<HTMLFormElement>('[data-partner-reply]')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    for (let i = 0; i < 20 && posts.length === 0; i++)
      await act(async () => new Promise((r) => setTimeout(r, 10)))
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      collection: 'quotes',
      item: '42',
      text: 'Friday works',
      partner_org_id: ORG_B
    })
    // Back on the internal thread, the ordinary composer posts without an organisation.
    await click(host.querySelector('[data-partner-thread-tab="internal"]'))
    expect(host.querySelector('[data-partner-reply]')).toBeNull()
  })
})
