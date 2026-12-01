import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'

// Special permission core.replays.watch (Task 19): a holder who is not an administrator lists and
// watches recordings; the page never reads or offers what stays with administrators.
const who = vi.hoisted(() => ({ admin: false }))
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ user: { id: 'u-1', is_admin: who.admin } })
}))
vi.mock('@/components/replay-player', () => ({
  ReplayPlayer: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid='player' data-read-only={String(!!readOnly)} />
  )
}))

import { SessionReplaysPage } from '../SessionReplays'

const getMock = api.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>

const REC = {
  id: 'rec-1',
  user: 'p-1',
  user_name: 'Pat Person',
  started_at: new Date().toISOString(),
  last_event_at: new Date().toISOString(),
  event_count: 10,
  byte_size: 1000,
  app: null
}

const asked = (prefix: string) => getMock.mock.calls.some((c) => String(c[0]).startsWith(prefix))

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/analytics/replays']}>
        <SessionReplaysPage />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  getMock.mockReset()
  getMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/session-recordings/enabled'))
      return { data: { data: { enabled: true, error_replay: false } } }
    if (url.startsWith('/session-recordings/origins'))
      return { data: { data: [{ origin: 'http://localhost:3056', c: 1 }] } }
    if (url.startsWith('/session-recordings/people'))
      return {
        data: {
          data: [
            {
              user: 'p-1',
              user_name: 'Pat Person',
              recording_count: 1,
              total_bytes: 1000,
              last_active: REC.started_at,
              live: 0
            }
          ]
        }
      }
    if (url.startsWith('/session-recordings/')) return { data: { data: [REC] } }
    if (url.startsWith('/settings/'))
      return { data: { data: { session_recording_retention_days: 7 } } }
    return { data: { data: [] } }
  })
})
afterEach(() => {
  who.admin = false
})

describe('Session replays for a core.replays.watch holder', () => {
  it('never reads settings and offers no settings, tabs, delete or script', async () => {
    renderPage()
    await waitFor(() => expect(screen.getAllByText('Pat Person').length).toBeGreaterThan(0), {
      timeout: 5000
    })
    expect(asked('/session-recordings/people')).toBe(true)
    const urls = getMock.mock.calls.map((c) => String(c[0]))
    expect(urls.some((u) => u.startsWith('/settings'))).toBe(false)
    expect(urls.every((u) => u.startsWith('/session-recordings'))).toBe(true)
    expect(screen.queryByText(/Keep for/)).toBeNull()
    expect(screen.queryByText(/Recording on/)).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Search' })).toBeNull()
    expect(screen.queryByTitle('Delete recording')).toBeNull()
    expect(screen.queryByTitle(/Playwright script/)).toBeNull()
  })

  it('an administrator keeps the settings and the other views', async () => {
    who.admin = true
    renderPage()
    await waitFor(() => expect(screen.getByText(/Keep for/)).toBeTruthy(), { timeout: 5000 })
    expect(screen.getByRole('tab', { name: 'Search' })).toBeTruthy()
  })
})
