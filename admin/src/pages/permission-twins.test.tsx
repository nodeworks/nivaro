import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'

// Buttons that follow a special permission (Task 19): shown when the person holds it, gone when
// an administrator took it away. The server refuses either way; this is about not offering it.
const who = vi.hoisted(() => ({ admin: false, perms: new Set<string>() }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u-1', is_admin: who.admin } }) }))
vi.mock('@/lib/use-page-access', () => ({
  useHolds: (key: string) => who.admin || who.perms.has(key),
  usePageAccess: () => ({ access: { isAdmin: who.admin, permissions: who.perms }, state: 'known' })
}))

import { ApprovalsPage } from './Approvals'
import { DashboardsPage } from './Dashboards'
import { ReportStudioPage } from './ReportStudio'

const getMock = api.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>

function renderIt(el: React.ReactElement, url = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>{el}</MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  getMock.mockReset()
  getMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/approvals/instances'))
      return {
        data: {
          data: [
            {
              id: 1,
              chain: 1,
              chain_name: 'PO sign-off',
              collection: 'orders',
              item: '7',
              current_step: 0,
              status: 'pending',
              started_by_name: 'Sam',
              created_at: new Date().toISOString(),
              steps: [],
              decisions: [],
              can_decide: who.perms.has('decides')
            }
          ]
        }
      }
    return { data: { data: [] } }
  })
})
afterEach(() => {
  who.admin = false
  who.perms = new Set()
})

describe('Dashboards: core.dashboards.create', () => {
  it('a holder gets New and Draft with AI; someone it was taken from does not', async () => {
    who.perms = new Set(['core.dashboards.create'])
    const { unmount } = renderIt(<DashboardsPage />)
    expect(await screen.findByText('New Dashboard')).toBeTruthy()
    unmount()
    who.perms = new Set()
    renderIt(<DashboardsPage />)
    await screen.findByText('Dashboards shared with you show here.')
    expect(screen.queryByText('New Dashboard')).toBeNull()
    expect(screen.queryByText('Draft with AI')).toBeNull()
  })
})

describe('Report Studio: core.reports.build', () => {
  it('New report only for a holder', async () => {
    renderIt(<ReportStudioPage />)
    await screen.findByText('No reports yet')
    expect(screen.queryByText('New report')).toBeNull()
  })
})

describe('Approvals: Approve shows only where the decision would land', () => {
  it('follows can_decide (approver, admin or approve-on-behalf, judged by the server)', async () => {
    localStorage.setItem('nvr_tab_approvals', 'instances')
    const { unmount } = renderIt(<ApprovalsPage />, '/approvals')
    await screen.findByText('PO sign-off')
    expect(screen.queryByText('Approve')).toBeNull()
    unmount()
    who.perms = new Set(['decides'])
    renderIt(<ApprovalsPage />, '/approvals')
    await waitFor(() => expect(screen.getByText('Approve')).toBeTruthy())
  })
})
