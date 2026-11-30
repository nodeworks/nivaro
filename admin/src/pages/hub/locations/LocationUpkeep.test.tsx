import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Machine updates on an AWS location (Hub agent 0.2.8): "Reboot needed since …", the window in
// words, and the reboot plan with its refusals and the reason a closed window needs.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string, config?: unknown) => h.get(url, config),
    post: (url: string, body?: unknown) => h.post(url, body),
    put: (url: string, body?: unknown) => h.put(url, body),
    patch: vi.fn(),
    delete: vi.fn()
  }
}))

const { hostLine, MachineUpdatesCard, windowWords } = await import('./LocationUpkeep')
const { readDetail } = await import('./locations-api')

const HOST = {
  state: 'ok',
  reboot_required: true,
  running_kernel: '6.1.150',
  installed_kernel: '6.1.155',
  boot_id: 'aaaaaaaa-0000-4000-8000-000000000001',
  booted_at: null,
  checked_at: '2026-11-30T11:30:00Z',
  reboot_requested_at: null
}

const detail = (upkeep: unknown) =>
  readDetail({
    id: 7,
    key: 'nv-east',
    kind: 'build',
    status: 'ready',
    driver_id: 3,
    plan: { input: { name: 'East' } },
    steps: [],
    parts: [],
    upkeep
  })

function mount(upkeep: unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <MachineUpdatesCard d={detail(upkeep)} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

afterEach(() => {
  h.get.mockReset()
  h.post.mockReset()
  h.put.mockReset()
})

describe('Machine updates', () => {
  it('says whether a reboot is needed, since when and which kernel', () => {
    expect(hostLine(null).chip).toBe('Not checked yet')
    const needed = hostLine({
      auto_reboot: false,
      window: null,
      window_invalid: null,
      host: HOST as never,
      host_checked_at: '2026-11-30T11:30:00Z',
      reboot_needed_since: '2026-11-28T03:10:00Z'
    })
    expect(needed.chip).toBe('Reboot needed')
    expect(needed.text).toContain('6.1.150 → 6.1.155')
    const old = hostLine({
      auto_reboot: false,
      window: null,
      window_invalid: null,
      host: null,
      host_checked_at: '2026-11-30T11:30:00Z',
      reboot_needed_since: null
    })
    expect(old.chip).toBe('Not available')
    expect(
      windowWords({ ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' })
    ).toBe('Sun 2 AM–4 AM (UTC)')
    expect(
      windowWords({
        ranges: [{ days: [1, 2, 3, 4, 5], from: '22:00', to: '24:00' }],
        time_zone: 'America/New_York'
      })
    ).toBe('Weekdays 10 PM–midnight (America/New_York)')
  })

  it('plans a reboot: apps, people told, downtime; a closed window asks for a reason', async () => {
    mount({
      auto_reboot: false,
      window: { ranges: [{ days: [7], from: '02:00', to: '04:00' }], time_zone: 'UTC' },
      host: HOST,
      host_checked_at: '2026-11-30T11:30:00Z',
      reboot_needed_since: '2026-11-28T03:10:00Z'
    })
    expect(screen.getByText('Reboot needed')).toBeTruthy()
    expect(screen.getByText('Sun 2 AM–4 AM (UTC)')).toBeTruthy()
    h.post.mockResolvedValue({
      data: {
        data: {
          location: { id: 7, key: 'nv-east', name: 'East' },
          agent_version: '0.2.8',
          host: HOST,
          reboot_needed_since: '2026-11-28T03:10:00Z',
          environments: [
            { id: 1, key: 'prod', app: 'acme', production: true, shared: null, smoke: true }
          ],
          apps: [{ id: 1, key: 'acme' }],
          notify_people: 3,
          downtime: { min_minutes: 3, max_minutes: 5 },
          window: {
            source: 'location',
            open: false,
            words: 'Sun 2 AM–4 AM (UTC)',
            next_opening: '2026-12-06T02:00:00.000Z',
            message: 'closed'
          },
          needs_reason: true,
          smoke_suites: 1,
          blockers: [],
          plan_hash: 'a'.repeat(64)
        }
      }
    })
    fireEvent.click(screen.getByRole('button', { name: /Reboot…/ }))
    await waitFor(() => expect(screen.getByText(/acme \/ prod/)).toBeTruthy())
    expect(screen.getByText(/3 people are told/)).toBeTruthy()
    expect(screen.getByText(/one smoke suite runs/)).toBeTruthy()
    expect(h.post).toHaveBeenCalledWith('/hub/locations/7/reboot/plan', {})
    const start = screen.getByRole('button', { name: /Reboot outside the window/ })
    expect((start as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Why can this not wait/), {
      target: { value: 'a kernel fix for a live exploit' }
    })
    expect((start as HTMLButtonElement).disabled).toBe(false)
  })

  it('a refusal reads in plain words and offers no start', async () => {
    mount({ auto_reboot: false, window: null, host: HOST, host_checked_at: '2026-11-30T11:30:00Z' })
    h.post.mockResolvedValue({
      data: {
        data: {
          location: { id: 7, key: 'nv-east', name: 'East' },
          agent_version: '0.2.8',
          host: HOST,
          reboot_needed_since: null,
          environments: [],
          apps: [],
          notify_people: 1,
          downtime: { min_minutes: 3, max_minutes: 5 },
          window: { source: 'none', open: true, words: null, next_opening: null, message: null },
          needs_reason: false,
          smoke_suites: 0,
          blockers: [{ code: 'INCIDENT_OPEN', message: 'An incident is open on acme' }],
          plan_hash: 'a'.repeat(64)
        }
      }
    })
    fireEvent.click(screen.getByRole('button', { name: /Reboot…/ }))
    await waitFor(() =>
      expect(screen.getByText('An incident is open on an app on this machine')).toBeTruthy()
    )
    expect(screen.queryByRole('button', { name: /Reboot now/ })).toBeNull()
  })
})
