import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render as rtlRender, screen } from '@testing-library/react'
import { type ReactElement, type ReactNode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { SyncOptions } from './api'
import { LabelsCard, PriorityLanesCard, SimilarCard, SyncOptionsCard } from './SyncCards'

// The create-roles picker reads the special-permission catalog (react-query).
function QC({ children }: { children: ReactNode }) {
  const [qc] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: QC })

const SYNC: SyncOptions = {
  status_map: { closed: 'resolved' },
  close_on_resolve: true,
  reopen_on_recur: true,
  recur_when_closed: 'reopen',
  comments: true,
  seen_note: true,
  seen_note_min_minutes: 60,
  labels: { always: [], by_severity: {}, by_source: {}, on_example: [] },
  similar: { enabled: true, join_at: 0.88, suggest_at: 0.78 },
  priority_map: {},
  lane_map: {},
  priority_two_way: true,
  lanes_two_way: true,
  push_to_linked: false,
  ticket_priority_map: {},
  ticket_lane_map: {},
  create_roles: [],
  sources: { issue: true, ticket: true, record: true },
  import_new_issues: false,
  import_label: '',
  import_since: null
}

const ROLES = [
  { id: 'R-ADMIN', name: 'Administrator' },
  { id: 'R-SUP', name: 'Support desk' }
]

describe('PriorityLanesCard', () => {
  it('warns when one label is used twice', () => {
    render(
      <PriorityLanesCard
        sync={{ ...SYNC, priority_map: { high: 'P1', low: 'P4' }, lane_map: { open: 'p1' } }}
        labels={[]}
        onChange={() => {}}
      />
    )
    expect(screen.getByRole('alert').textContent).toMatch(/“P1” is used twice/)
  })

  it('says nothing when every label is distinct', () => {
    render(
      <PriorityLanesCard
        sync={{ ...SYNC, priority_map: { high: 'P1' }, lane_map: { open: 'Doing' } }}
        labels={[]}
        onChange={() => {}}
      />
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the support-ticket maps only while tickets sync', () => {
    const { rerender } = render(<PriorityLanesCard sync={SYNC} labels={[]} onChange={() => {}} />)
    expect(screen.getByText('Support tickets')).toBeTruthy()
    rerender(
      <PriorityLanesCard
        sync={{ ...SYNC, sources: { ...SYNC.sources, ticket: false } }}
        labels={[]}
        onChange={() => {}}
      />
    )
    expect(screen.queryByText('Support tickets')).toBeNull()
  })
})

describe('SyncOptionsCard', () => {
  it('brings in new GitLab issues: a switch, then a label and the switch-on time', () => {
    const onChange = vi.fn()
    const { rerender } = render(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={onChange} />)
    expect(document.querySelector('[data-import-options]')).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: 'Bring new GitLab issues into Nivaro' }))
    expect(onChange).toHaveBeenCalledWith({ import_new_issues: true })
    rerender(
      <SyncOptionsCard
        sync={{ ...SYNC, import_new_issues: true }}
        roles={ROLES}
        labels={[]}
        onChange={onChange}
      />
    )
    expect(screen.getByLabelText('Only bring in GitLab issues with this label')).toBeTruthy()
    expect(document.querySelector('[data-import-since]')?.textContent).toMatch(
      /Starts with issues opened after you save/
    )
    rerender(
      <SyncOptionsCard
        sync={{ ...SYNC, import_new_issues: true, import_since: '2026-11-18T15:30:00Z' }}
        roles={ROLES}
        onChange={onChange}
      />
    )
    expect(document.querySelector('[data-import-since]')?.textContent).toMatch(
      /Issues opened since Nov 18, 2026/
    )
    // the issue log switched off: the option would do nothing, so it is not shown
    rerender(
      <SyncOptionsCard
        sync={{ ...SYNC, import_new_issues: true, sources: { ...SYNC.sources, issue: false } }}
        roles={ROLES}
        onChange={onChange}
      />
    )
    expect(screen.queryByRole('switch', { name: 'Bring new GitLab issues into Nivaro' })).toBeNull()
  })

  it('switches each source on its own', () => {
    const onChange = vi.fn()
    render(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={onChange} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Support tickets' }))
    expect(onChange).toHaveBeenCalledWith({ sources: { issue: true, ticket: false, record: true } })
  })

  it('the seen-again minutes ignore an emptied box instead of saving 0', () => {
    const onChange = vi.fn()
    render(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={onChange} />)
    const box = screen.getByLabelText('At most one note every') as HTMLInputElement
    fireEvent.change(box, { target: { value: '' } })
    expect(onChange).not.toHaveBeenCalled()
    expect(box.value).toBe('')
    fireEvent.change(box, { target: { value: '90' } })
    expect(onChange).toHaveBeenCalledWith({ seen_note_min_minutes: 90 })
  })

  it('says an interval under an hour is saved as 60 minutes', () => {
    render(
      <SyncOptionsCard
        sync={{ ...SYNC, seen_note_min_minutes: 60 }}
        roles={ROLES}
        onChange={vi.fn()}
      />
    )
    const box = screen.getByLabelText('At most one note every')
    expect(screen.queryByText(/saved as 60/)).toBeNull()
    fireEvent.change(box, { target: { value: '20' } })
    expect(screen.getByText(/saved as 60/)).toBeTruthy()
  })

  it('offers pushing to issues people wrote, off by default', () => {
    const onChange = vi.fn()
    render(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={onChange} />)
    const sw = screen.getByRole('switch', { name: 'Also change GitLab issues people wrote' })
    expect(sw.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(sw)
    expect(onChange).toHaveBeenCalledWith({ push_to_linked: true })
  })

  it('names the chosen create roles', () => {
    render(
      <SyncOptionsCard
        sync={{ ...SYNC, create_roles: ['R-SUP'] }}
        roles={ROLES}
        onChange={() => {}}
      />
    )
    expect(screen.getByText('Support desk')).toBeTruthy()
  })
})

describe('SimilarCard', () => {
  it('keeps "suggest at" at or below "join at"', () => {
    const onChange = vi.fn()
    render(<SimilarCard sync={SYNC} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText(/Join at/), { target: { value: '0.7' } })
    expect(onChange).toHaveBeenCalledWith({
      similar: { enabled: true, join_at: 0.7, suggest_at: 0.7 }
    })
  })
})

describe('layout fixes', () => {
  it('What syncs: one stacked switch row per source, each with its own hint', () => {
    render(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={() => {}} />)
    const box = document.querySelector('[data-sync-sources]')
    expect(box?.className).toContain('space-y-2')
    expect(box?.className).not.toContain('grid-cols-3')
    expect(screen.getByRole('switch', { name: 'Issue log' })).toBeTruthy()
    expect(screen.getByText(/rules can open issues/)).toBeTruthy()
    expect(screen.getByText(/sent by hand from its ⋯ menu/)).toBeTruthy()
  })

  it('priority and lane rows give the label picker room (no 150px name column), not the page', () => {
    render(<PriorityLanesCard sync={SYNC} labels={[]} onChange={() => {}} />)
    const picker = screen.getByRole('combobox', { name: 'GitLab label for priority Low' })
    const row = picker.closest('.grid')
    expect(row?.className).toContain('sm:grid-cols-[7rem_minmax(12rem,26rem)]')
  })

  it('label rows are sized to their labels, not stretched across the page', () => {
    render(<LabelsCard sync={SYNC} labels={[]} unavailable={null} onChange={() => {}} />)
    const row = screen.getByText('Every issue').closest('.grid')
    expect(row?.className).toContain('sm:grid-cols-[150px_minmax(0,36rem)]')
  })

  it('a source that already has a row is refused, and says so', () => {
    const onChange = vi.fn()
    render(
      <LabelsCard
        sync={{ ...SYNC, labels: { ...SYNC.labels, by_source: { server: ['backend'] } } }}
        labels={[]}
        unavailable={null}
        onChange={onChange}
      />
    )
    const input = screen.getByRole('textbox', { name: 'New source' }) as HTMLInputElement
    expect(input.placeholder).toBe('e.g. browser')
    fireEvent.change(input, { target: { value: 'Server' } })
    expect(screen.getByRole('alert').textContent).toBe('server already has its own row.')
    expect((screen.getByRole('button', { name: 'Add source' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'browser' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    expect(onChange).toHaveBeenCalled()
  })
})
