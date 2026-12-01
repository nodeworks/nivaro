import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'

// Special permissions core.ops.view_health / core.jobs.run_now (Task 19): the jobs and monitors
// pages read only what a holder may read and offer only what they may do.
const who = vi.hoisted(() => ({ admin: false, perms: new Set<string>() }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u-1', is_admin: who.admin } }) }))
vi.mock('@/lib/use-page-access', () => ({
  usePageAccess: () => ({ access: { isAdmin: who.admin, permissions: who.perms }, state: 'known' })
}))
vi.mock('@nivaro/shared', async (orig) => ({
  ...(await orig<object>()),
  useLiveJobs: () => false
}))
vi.mock('@/components/help-video-render-queue', () => ({
  HelpVideoRenderQueue: () => <p>render queue</p>
}))

import BackgroundJobs from './BackgroundJobs'
import Monitors from './Monitors'

const getMock = api.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>
const CRON = {
  id: 'nightly-sweep',
  expression: '0 3 * * *',
  paused: false,
  errors_7d: 0,
  supports_dry_run: true
}

function renderIt(el: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>
  )
}
const asked = (prefix: string) => getMock.mock.calls.some((c) => String(c[0]).startsWith(prefix))

beforeEach(() => {
  getMock.mockReset()
  getMock.mockImplementation(async (url: string) => {
    if (url === '/job-runs/registry') return { data: { data: { crons: [CRON], running: [] } } }
    if (url === '/cron') return { data: { data: [CRON] } }
    if (url === '/job-runs') return { data: { data: [], total: 0 } }
    if (url === '/monitors')
      return {
        data: {
          data: [{ id: 1, name: 'API up', type: 'probe', is_active: true, last_status: 'ok' }]
        }
      }
    return { data: { data: [] } }
  })
})
afterEach(() => {
  who.admin = false
  who.perms = new Set()
})

describe('Jobs page for holders', () => {
  it('a run-now holder: the job list from /cron and Run now, nothing else', async () => {
    who.perms = new Set(['core.jobs.run_now'])
    renderIt(<BackgroundJobs />)
    await waitFor(() => expect(screen.getByText('Run now')).toBeTruthy(), { timeout: 5000 })
    expect(asked('/job-runs')).toBe(false)
    expect(screen.queryByText('Disable')).toBeNull()
    expect(screen.queryByText('Dry run')).toBeNull()
    expect(screen.queryByText('render queue')).toBeNull()
  })

  it('a health viewer: runs and jobs, no Run now and no scheduling', async () => {
    who.perms = new Set(['core.ops.view_health'])
    renderIt(<BackgroundJobs />)
    await waitFor(() => expect(asked('/job-runs/registry')).toBe(true))
    await waitFor(() => expect(screen.getAllByText('nightly-sweep').length).toBeGreaterThan(0))
    expect(screen.queryByText('Run now')).toBeNull()
    expect(screen.queryByText('Disable')).toBeNull()
  })

  it('an administrator keeps every control', async () => {
    who.admin = true
    renderIt(<BackgroundJobs />)
    await waitFor(() => expect(screen.getByText('Run now')).toBeTruthy(), { timeout: 5000 })
    expect(screen.getByText('Disable')).toBeTruthy()
    expect(screen.getByText('render queue')).toBeTruthy()
  })
})

describe('Monitors page for a health viewer', () => {
  it('reads monitors only and offers no change', async () => {
    who.perms = new Set(['core.ops.view_health'])
    renderIt(<Monitors />)
    await waitFor(() => expect(screen.getByText('API up')).toBeTruthy(), { timeout: 5000 })
    expect(screen.queryByText(/New monitor/)).toBeNull()
    expect(screen.queryByText('Check now')).toBeNull()
    expect(asked('/roles')).toBe(false)
    expect(getMock.mock.calls.every((c) => String(c[0]).startsWith('/monitors'))).toBe(true)
  })
})
