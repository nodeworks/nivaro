import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, waitFor } from '@testing-library/react'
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

const { TimelineSheet, partnerTimelineView, dropDuplicatePartnerAudit, partnerAuditTitle } =
  await import('./timeline-sheet')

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

describe('partner audit rows', () => {
  const audit = (id: string, action: string, m: number, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'activity' as const,
    timestamp: at(m),
    user: { id: 'u1', name: 'Sam' },
    title: action,
    action,
    detail: null,
    origin: 'partner',
    partner_org_id: ORG,
    partner_org_name: 'Acme Supply',
    ...extra
  })
  const mk = (
    id: string,
    type: 'comment' | 'revision',
    m: number,
    extra: Record<string, unknown> = {}
  ) => ({
    id,
    type,
    timestamp: at(m),
    user: { id: 'u1', name: 'Sam' },
    title: type === 'comment' ? 'Comment' : 'Fields changed',
    detail: 'x',
    origin: 'partner',
    partner_org_id: ORG,
    ...extra
  })
  const ids = (l: { id: string }[]) => l.map((e) => e.id)
  const renderSheet = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TimelineSheet collection='quotes' item='1' open onOpenChange={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    )
  }

  it('drops an audit row whose twin is shown', () => {
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c', 'comment', 2),
          mk('r', 'revision', 3),
          audit('a1', 'partner_comment', 2),
          audit('a2', 'partner_update', 3),
          audit('a3', 'partner_read', 3)
        ])
      )
    ).toEqual(['c', 'r', 'a3'])
  })

  it('keeps an audit row with no twin, another org, another writer, or too far in time', () => {
    expect(ids(dropDuplicatePartnerAudit([audit('a1', 'partner_comment', 2)]))).toEqual(['a1'])
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c', 'comment', 2, { partner_org_id: 'other-org' }),
          audit('a1', 'partner_comment', 2)
        ])
      )
    ).toContain('a1')
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c', 'comment', 2, { user: { id: 'u2', name: 'Kim' } }),
          audit('a1', 'partner_comment', 2)
        ])
      )
    ).toContain('a1')
    expect(
      ids(dropDuplicatePartnerAudit([mk('c', 'comment', 2), audit('a1', 'partner_comment', 30)]))
    ).toContain('a1')
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c', 'comment', 2, { partner_org_id: null }),
          audit('a1', 'partner_comment', 2, { partner_org_id: null })
        ])
      )
    ).toContain('a1')
  })

  it('two comments within 10 s: both comments stay, both audit rows go; one twin per row', () => {
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c1', 'comment', 2),
          mk('c2', 'comment', 2),
          audit('a1', 'partner_comment', 2),
          audit('a2', 'partner_comment', 2)
        ])
      )
    ).toEqual(['c1', 'c2'])
    expect(
      ids(
        dropDuplicatePartnerAudit([
          mk('c1', 'comment', 2),
          audit('a1', 'partner_comment', 2),
          audit('a2', 'partner_comment', 2)
        ])
      )
    ).toEqual(['c1', 'a2'])
  })

  it('hiding Comments keeps the audit row, because the comment is not shown', async () => {
    h.events = [mk('c1', 'comment', 2), audit('a1', 'partner_comment', 2)]
    renderSheet()
    await waitFor(() => expect(document.body.textContent).toContain('Comments'))
    expect(document.body.textContent).not.toContain('Commented — Acme Supply')
    fireEvent.click(
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Comments') as Element
    )
    await waitFor(() => expect(document.body.textContent).toContain('Commented — Acme Supply'))
  })

  it('every partner audit action has a readable title; unknown ones are humanised', () => {
    for (const a of [
      'sign_in',
      'read',
      'download',
      'create',
      'update',
      'move',
      'comment',
      'upload',
      'invite',
      'team_change',
      'profile',
      'factor_change'
    ]) {
      const t = partnerAuditTitle(`partner_${a}`, 'Acme Supply')
      expect(t).toContain('Acme Supply')
      expect(t).not.toContain('_')
    }
    expect(partnerAuditTitle('partner_export_all', 'Acme Supply')).toBe('Export all by Acme Supply')
    expect(partnerAuditTitle('update', 'x')).toBeNull()
    expect(partnerTimelineView(audit('z', 'partner_future_thing', 1))?.title).toBe(
      'Future thing by Acme Supply'
    )
  })

  it('renders without monospace raw keys', async () => {
    h.events = [audit('a1', 'partner_read', 1), audit('a2', 'partner_future_thing', 2)]
    renderSheet()
    await waitFor(() => expect(document.body.textContent).toContain('Opened by Acme Supply'))
    expect(document.body.textContent).toContain('Future thing by Acme Supply')
    expect(document.body.textContent).not.toContain('partner_')
    expect(document.querySelector('.font-mono')).toBeNull()
  })
})
