import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

// Partner workspaces (Task 15 design review): the record timeline names partner work — a share
// reads "Shared with {org}", a comment in an organisation's thread carries the organisation's
// badge and is shown as plain text (never markup), a partner's change carries the badge.

const ORG = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c01'
const h = vi.hoisted(() => ({ events: [] as unknown[] }))

vi.mock('@/lib/api', () => ({
  api: { get: async () => ({ data: { data: h.events } }) }
}))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { is_admin: false } }) }))

const { TimelineSheet, partnerTimelineView } = await import('./timeline-sheet')

const at = (m: number) => new Date(Date.UTC(2026, 11, 4, 10, m)).toISOString()

describe('TimelineSheet partner events', () => {
  it('reads shares, partner comments and partner changes', async () => {
    h.events = [
      {
        id: 'a-1',
        type: 'activity',
        timestamp: at(1),
        user: null,
        title: 'partner_share',
        action: 'partner_share',
        detail: 'Shared with Acme Supply',
        partner_org_name: 'Acme Supply'
      },
      {
        id: 'a-2',
        type: 'activity',
        timestamp: at(2),
        user: null,
        title: 'partner_unshare',
        detail: 'Unshared from Beacon Parts',
        partner_org_name: 'Beacon Parts'
      },
      {
        id: 'c-1',
        type: 'comment',
        timestamp: at(3),
        user: null,
        title: 'Comment',
        detail:
          '<p>Quote &lt;b&gt;attached&lt;/b&gt;</p><p><img src=x onerror="window.__tl=1">Lead time 3 weeks</p>',
        origin: 'partner',
        partner_org_id: ORG,
        partner_org_name: 'Acme Supply'
      },
      {
        id: 'c-2',
        type: 'comment',
        timestamp: at(3),
        user: null,
        title: 'Comment',
        detail: '<p>Thanks, we will review</p>',
        origin: 'person',
        partner_org_id: ORG,
        partner_org_name: 'Acme Supply'
      },
      {
        id: 'r-1',
        type: 'revision',
        timestamp: at(4),
        user: null,
        title: 'Fields changed',
        detail: 'status',
        origin: 'partner',
        partner_org_name: 'Acme Supply'
      },
      {
        id: 'r-2',
        type: 'revision',
        timestamp: at(5),
        user: null,
        title: 'Fields changed',
        detail: 'amount'
      }
    ]
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TimelineSheet collection='quotes' item='1' open onOpenChange={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    await waitFor(() => expect(document.body.textContent).toContain('Shared with Acme Supply'))
    const text = document.body.textContent ?? ''
    expect(text).toContain('Stopped sharing with Beacon Parts')
    expect(text).not.toContain('partner_share')
    // Plain text: the words, never the markup.
    const plain = document.querySelector('[data-timeline-partner-plain]')
    expect(plain?.textContent).toContain('Quote <b>attached</b>')
    expect(plain?.textContent).toContain('Lead time 3 weeks')
    expect(plain?.textContent).not.toContain('<p>')
    expect(document.querySelector('img')).toBeNull()
    expect((window as { __tl?: number }).__tl).toBeUndefined()
    // Badges on the partner comment and the partner change, not on the staff change.
    // The staff comment in the thread gets a neutral note, not the badge.
    expect(document.querySelectorAll('[data-partner-org-badge]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-timeline-thread-note]')).toHaveLength(1)
    expect(document.querySelector('[data-timeline-thread-note]')?.textContent).toContain(
      'Acme Supply'
    )
  })

  it('tolerates an API that sends no partner fields', () => {
    expect(
      partnerTimelineView({
        id: 'c-9',
        type: 'comment',
        timestamp: at(1),
        user: null,
        title: 'Comment',
        detail: '<p>plain staff note</p>'
      })
    ).toBeNull()
    expect(
      partnerTimelineView({
        id: 'a-9',
        type: 'activity',
        timestamp: at(1),
        user: null,
        title: 'partner_share',
        detail: null
      })?.title
    ).toBe('Shared with a partner organisation')
  })
})
