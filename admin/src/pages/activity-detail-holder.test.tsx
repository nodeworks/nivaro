import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'

// GET /activity/:id is an administrator's read: anyone else reaching /activity/:id (a
// core.activity.read_all holder) lands on the same entry in the Log tab's Table.
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u-1', is_admin: false } }) }))
vi.unmock('react-router')

import { ActivityDetailPage, activityEntryTableHref } from './ActivityDetail'

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid='where'>{`${pathname}${search}`}</output>
}

describe('ActivityDetail for a holder', () => {
  it('redirects to the Table with the entry open, never reading the admin route', async () => {
    const qc = new QueryClient()
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/activity/42']}>
          <Routes>
            <Route path='/activity/:id' element={<ActivityDetailPage />} />
            <Route path='/activity' element={<Where />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    )
    await waitFor(() =>
      expect(screen.getByTestId('where').textContent).toBe('/activity?view=table&entry=42')
    )
    expect(activityEntryTableHref('42')).toBe('/activity?view=table&entry=42')
    expect(
      (api.get as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(
        (c) => c[0] === '/activity/42'
      )
    ).toBe(false)
  })
})
