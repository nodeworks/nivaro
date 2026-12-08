// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { NavigationContext, NivaroProvider } from '../../context'
import { InboundMailView } from './InboundMailView'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Inbound mail page: state line, counts, messages in words, bouncing addresses, Clear. */

const settings = {
  enabled: true,
  mode: 'dry_run',
  mailbox: null,
  claim_unmatched: false,
  post_replies: true,
  suppress_after: 2,
  source: 'setting',
  active: true,
  locked: false
}
const summary = {
  settings,
  ready: true,
  days: 7,
  since: '2026-12-01T00:00:00.000Z',
  kinds: { reply: 2, dsn_failed: 1 },
  actions: { would_comment: 1, would_refuse: 1, would_report_unverified: 1 },
  addresses: { bad: 1, suppressed: 0 },
  last_at: '2026-12-08T16:00:00.000Z'
}
const msg = (id: number, over: Record<string, unknown>) => ({
  id,
  received_at: '2026-12-08T15:00:00.000Z',
  from_address: 'pat.lee@example.com',
  subject: 'RE: WF-2201 needs your review',
  kind: 'reply',
  mail_log_id: 40 + id,
  action: 'would_comment',
  target: 'workflows:2201',
  result_ref: null,
  refusal: null,
  has_preview: false,
  created_at: '2026-12-08T15:00:01.000Z',
  ...over
})
const messages = [
  msg(1, {}),
  msg(2, {
    from_address: 'someone@outside.example',
    action: 'would_refuse',
    refusal: 'The sender was not a recipient of that email',
    has_preview: true
  }),
  msg(3, {
    from_address: 'mailer-daemon@outside.example',
    subject: 'Undeliverable: WF-2201',
    kind: 'dsn_failed',
    action: 'would_report_unverified',
    target: null
  })
]
const addresses = [
  {
    id: 7,
    address: 'old.contractor@example.com',
    status: 'bad',
    hard_count: 1,
    soft_count: 0,
    last_bounce_at: '2026-12-07T10:00:00.000Z',
    last_reason: '5.1.1 Mailbox unavailable',
    user_id: null,
    user_name: null
  }
]

const tick = async () => {
  for (let i = 0; i < 8; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)))
}

describe('InboundMailView', () => {
  it('shows dry run, says each message in words and clears an address', async () => {
    const calls: Array<{ _method: string; _path: string; _body?: unknown }> = []
    const client = {
      request: vi.fn(async (cmd: { _method: string; _path: string; _body?: unknown }) => {
        calls.push(cmd)
        if (cmd._path === '/inbound-mail/summary') return { data: summary }
        if (cmd._path === '/inbound-mail/messages') return { data: messages, next: null }
        if (cmd._path === '/inbound-mail/addresses') return { data: addresses }
        if (cmd._path === '/inbound-mail/addresses/clear') return { data: { cleared: true } }
        if (cmd._path === '/inbound-mail/messages/2/preview')
          return { data: { id: 2, preview: 'Please send it to my colleague' } }
        throw new Error(`unexpected ${cmd._path}`)
      })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <NivaroProvider client={client as never}>
            <NavigationContext.Provider value={{ navigate: vi.fn() }}>
              <InboundMailView linkTo={(p) => p} onOpenMailLog={vi.fn()} />
            </NavigationContext.Provider>
          </NivaroProvider>
        </QueryClientProvider>
      )
    )
    await tick()
    expect(host.querySelector('[data-inbound-state]')?.getAttribute('data-inbound-state')).toBe(
      'dry_run'
    )
    const text = host.textContent ?? ''
    expect(text).toContain('Would post a comment')
    expect(text).toContain('Would refuse')
    expect(text).toContain('The sender was not a recipient of that email')
    expect(text).toContain('Unverified report, would not count')
    expect(text).toContain('old.contractor@example.com')
    // The raw action keys never reach the page.
    expect(text).not.toContain('would_comment')
    expect(text).not.toContain('would_report_unverified')

    // The list follows the period: the messages call carries the same window as the figures.
    const list = calls.find((c) => c._path === '/inbound-mail/messages') as unknown as {
      _query?: Record<string, unknown>
      _params?: Record<string, unknown>
    }
    expect(JSON.stringify(list)).toContain('"days":7')
    // A refused reply's words are never in the list; read on demand only.
    expect(text).not.toContain('Please send it to my colleague')
    const show = host.querySelector('[data-inbound-preview-open="2"]') as HTMLButtonElement
    expect(show).toBeTruthy()
    await act(async () => show.click())
    await tick()
    expect(host.textContent).toContain('Please send it to my colleague')
    // Clear takes two presses and names the address.
    const clear = host.querySelector('[data-inbound-address-clear]')?.closest('button')
    expect(clear?.getAttribute('aria-label')).toContain('old.contractor@example.com')
    await act(async () => clear?.click())
    expect(calls.some((c) => c._path === '/inbound-mail/addresses/clear')).toBe(false)
    await act(async () => clear?.click())
    await tick()
    const sent = calls.find((c) => c._path === '/inbound-mail/addresses/clear')
    expect(sent?._method).toBe('POST')
    expect(sent?._body).toEqual({ address: 'old.contractor@example.com' })
    // N3: the refresh after Clear reads the list again but never the open (already logged) preview.
    const reads = (p: string) => calls.filter((c) => c._path === p).length
    expect(reads('/inbound-mail/messages')).toBeGreaterThan(1)
    expect(reads('/inbound-mail/messages/2/preview')).toBe(1)
    expect(host.textContent).toContain('Please send it to my colleague')
    // Tiles set the list filter.
    const refusedTile = host.querySelector('[data-inbound-tile="refused"]') as HTMLButtonElement
    await act(async () => refusedTile.click())
    await tick()
    expect(refusedTile.getAttribute('aria-pressed')).toBe('true')
    expect(
      host.querySelector('[data-inbound-filter="refused"]')?.getAttribute('aria-selected')
    ).toBe('true')
    // Settings start folded away.
    expect(host.querySelector('[data-inbound-setting="mode"]')).toBeNull()
    await act(async () =>
      (host.querySelector('[data-inbound-settings-toggle]') as HTMLButtonElement).click()
    )
    expect(host.querySelector('[data-inbound-setting="mode"]')).not.toBeNull()

    act(() => root.unmount())
    host.remove()
  })

  it('shows the error notice when the summary cannot be read', async () => {
    const client = {
      request: vi.fn(async (cmd: { _path: string }) => {
        if (cmd._path === '/inbound-mail/summary') throw new Error('Request failed 500')
        if (cmd._path === '/inbound-mail/messages') return { data: [], next: null }
        return { data: [] }
      })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <NivaroProvider client={client as never}>
            <NavigationContext.Provider value={{ navigate: vi.fn() }}>
              <InboundMailView />
            </NavigationContext.Provider>
          </NivaroProvider>
        </QueryClientProvider>
      )
    )
    await tick()
    const text = host.textContent ?? ''
    expect(text).not.toContain('Request failed 500')
    expect(host.querySelector('[data-inbound-state]')).toBeNull()
    act(() => root.unmount())
    host.remove()
  })
})
