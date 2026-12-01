import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { isPageHidden } from './permission-pages'

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u-1', is_admin: false } }) }))

import { pageAccessState, useHolds, usePageAccess } from './use-page-access'

const getMock = api.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}

beforeEach(() => getMock.mockReset())

describe('usePageAccess', () => {
  it('a failed /auth/me never redirects: the table has no say, role settings only', () => {
    // First read failed: 'failed' (never 'loading', which holds the page) and no access.
    expect(pageAccessState(false, true, false, 'error')).toBe('failed')
    expect(pageAccessState(false, true, false, 'pending')).toBe('loading')
    // A failed RE-read keeps the last good answer (react-query keeps data on error).
    expect(pageAccessState(false, true, true, 'error')).toBe('known')
    expect(pageAccessState(true, false, false, 'pending')).toBe('known')
    // The guard judges with no access: a permission-only page is not hidden by the table.
    expect(isPageHidden('/traffic-map', new Set(), null)).toBe(false)
  })

  it('known once /auth/me answers', async () => {
    getMock.mockResolvedValue({
      data: {
        data: { id: 'u-1', role: 'r', is_admin: false, permissions: ['core.ops.view_health'] }
      }
    })
    const { result } = renderHook(() => usePageAccess(), { wrapper })
    await waitFor(() => expect(result.current.state).toBe('known'))
    expect(result.current.access?.permissions.has('core.ops.view_health')).toBe(true)
    expect(isPageHidden('/traffic-map', new Set(), result.current.access)).toBe(true)
  })
})

describe('useHolds', () => {
  it('undefined while loading (no flicker), then the answer', async () => {
    let answer: (v: unknown) => void = () => {}
    getMock.mockReturnValue(new Promise((r) => (answer = r)))
    const { result } = renderHook(() => useHolds('core.dashboards.create'), { wrapper })
    expect(result.current).toBeUndefined()
    answer({ data: { data: { id: 'u-1', is_admin: false, permissions: [] } } })
    await waitFor(() => expect(result.current).toBe(false))
  })
})
