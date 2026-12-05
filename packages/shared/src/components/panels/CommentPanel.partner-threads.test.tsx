// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../../context'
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
    partner_org_name: 'Acme Supply',
    origin: 'partner'
  },
  {
    // Staff rich text in the organisation's thread, with NO origin from the server: it starts
    // with <p> exactly like a partner's stored form, and must not be labelled from that.
    id: 'c5',
    text: '<p>Staff note in <b>rich</b> text</p>',
    user: { id: 'U-OTHER', first_name: 'Kim', last_name: 'Staff', email: 'k@x' },
    created_at: '2026-12-02T11:00:00Z',
    updated_at: '2026-12-02T11:00:00Z',
    mentions: [],
    partner_org_id: ORG_A,
    partner_org_name: 'Acme Supply'
  },
  {
    id: 'c4',
    text: 'Thanks, please confirm the warranty',
    user: { id: 'U-STAFF', first_name: 'Rae', last_name: 'Staff', email: 'r@x' },
    created_at: '2026-12-02T12:00:00Z',
    updated_at: '2026-12-02T12:00:00Z',
    mentions: [],
    partner_org_id: ORG_A,
    partner_org_name: 'Acme Supply',
    origin: 'app'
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

async function mount(auth: { userId?: string; isAdmin?: boolean } = {}) {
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
          <ItemEditAuthContext.Provider
            value={{ isAdmin: auth.isAdmin ?? false, userId: auth.userId ?? 'U-STAFF' } as never}
          >
            <CommentPanel collection='quotes' item='42' defaultExpanded />
          </ItemEditAuthContext.Provider>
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
    expect(tabs[0].getAttribute('aria-pressed')).toBe('true')
    expect(tabs[1].getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelector('fieldset[aria-label="Comment threads"]')).not.toBeNull()
    expect(tabs[1].querySelector('[data-partner-org-badge]')?.textContent).toContain('Acme Supply')
    expect(ids(host)).toEqual(['c1'])
  })

  it('an organisation thread holds only its comments, as plain text', async () => {
    const { host } = await mount()
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_A}"]`))
    expect(ids(host)).toEqual(['c4', 'c5', 'c2'])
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
    // Back on the internal thread, the ordinary composer posts WITHOUT an organisation.
    await click(host.querySelector('[data-partner-thread-tab="internal"]'))
    expect(host.querySelector('[data-partner-reply]')).toBeNull()
    const internal = host.querySelector<HTMLTextAreaElement>('[data-panel="notes"] form textarea')
    expect(internal).not.toBeNull()
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      set?.call(internal, 'Internal only note')
      internal?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      internal
        ?.closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    for (let i = 0; i < 20 && posts.length < 2; i++)
      await act(async () => new Promise((r) => setTimeout(r, 10)))
    expect(posts).toHaveLength(2)
    expect(posts[1]).toMatchObject({ collection: 'quotes', item: '42', text: 'Internal only note' })
    expect(posts[1]).not.toHaveProperty('partner_org_id')
  })

  it('marks who wrote each comment only as the server says (origin); no origin = no label', async () => {
    const { host } = await mount()
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_A}"]`))
    const partner = host.querySelector('[data-comment-id="c2"]')
    const staff = host.querySelector('[data-comment-id="c4"]')
    expect(partner?.querySelector('[data-partner-org-badge]')?.textContent).toContain('Acme Supply')
    expect(partner?.querySelector('[data-comment-staff]')).toBeNull()
    expect(staff?.querySelector('[data-comment-staff]')?.textContent).toBe('Staff')
    expect(staff?.querySelector('[data-partner-org-badge]')).toBeNull()
    // A staff <p> comment the server sent without origin: neither partner nor "Staff".
    const unknown = host.querySelector('[data-comment-id="c5"]')
    expect(unknown).not.toBeNull()
    expect(unknown?.querySelector('[data-partner-org-badge]')).toBeNull()
    expect(unknown?.querySelector('[data-comment-staff]')).toBeNull()
  })

  it('an organisation thread offers delete, never edit; administrators may delete partner comments', async () => {
    const { host } = await mount({ userId: 'U-STAFF', isAdmin: true })
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_A}"]`))
    for (const id of ['c2', 'c4']) {
      const row = host.querySelector(`[data-comment-id="${id}"]`)
      expect(row?.querySelector('[aria-label="Edit comment"]')).toBeNull()
      expect(row?.querySelector('[aria-label="Delete comment"]')).not.toBeNull()
    }
  })

  it('a staff member who is not an administrator cannot delete a partner comment', async () => {
    const { host } = await mount({ userId: 'U-STAFF', isAdmin: false })
    await click(host.querySelector(`[data-partner-thread-tab="${ORG_A}"]`))
    expect(host.querySelector('[data-comment-id="c2"] [aria-label="Delete comment"]')).toBeNull()
    expect(
      host.querySelector('[data-comment-id="c4"] [aria-label="Delete comment"]')
    ).not.toBeNull()
  })
})
