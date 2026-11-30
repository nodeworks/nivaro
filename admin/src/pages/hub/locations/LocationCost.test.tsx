import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Cheaper machine (loccost): the spot state (degraded when AWS stopped it), right-size
// suggestions with their evidence, dismiss, and the resize / new-machine plans with refusals.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string, config?: unknown) => h.get(url, config),
    post: (url: string, body?: unknown) => h.post(url, body),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn()
  }
}))

const { CheaperMachineCard } = await import('./LocationCost')
const { readDetail } = await import('./locations-api')

const detail = readDetail({
  id: 7,
  key: 'east',
  kind: 'build',
  status: 'ready',
  driver_id: 3,
  plan: { input: { name: 'East', instance_type: 't3.medium' } },
  steps: [],
  parts: []
})

const target = {
  kind: 'machine',
  resource_id: 41,
  type: 't3.medium',
  vcpu: 2,
  memory_mb: 4096,
  evidence: {
    days: 20,
    span_days: 19.9,
    samples: 1900,
    cpu_p95_pct: 10,
    memory_p95_pct: 33.4,
    basis: 'The apps’ own processes on this machine.'
  },
  enough_data: true,
  suggestions: [
    {
      id: 'smaller:t3.small',
      kind: 'smaller',
      from_type: 't3.medium',
      to_type: 't3.small',
      monthly_cents_now: 3037,
      monthly_cents_after: 1518,
      saving_monthly_cents: 1519,
      cpu_after_pct: 10,
      memory_after_pct: 66.8,
      apply: 'resize',
      words: 'Mostly idle.'
    }
  ],
  dismissed: [],
  note: null
}

const cost = (over: Record<string, unknown> = {}) => ({
  data: {
    build_id: 7,
    spot: false,
    spot_state: null,
    rightsizing: { targets: [target] },
    last_resize: null,
    last_machine: null,
    ...over
  }
})

const frame = {
  location: { id: 7, key: 'east', name: 'East' },
  environments: [{ id: 1, key: 'dev', app: 'acme', production: false, shared: null }],
  notify_people: 2,
  window: { source: 'apps', open: false, words: null, next_opening: null, message: 'closed' },
  smoke_suites: 0,
  plan_hash: 'a'.repeat(64)
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <CheaperMachineCard d={detail} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

afterEach(() => {
  h.get.mockReset()
  h.post.mockReset()
})

describe('Cheaper machine', () => {
  it('shows a suggestion with its evidence and saving; dismiss asks for how long', async () => {
    h.get.mockResolvedValue({ data: cost() })
    h.post.mockResolvedValue({ data: { data: {} } })
    mount()
    expect(await screen.findByText('Smaller: t3.small')).toBeTruthy()
    expect(screen.getByText(/p95 CPU 10% · p95 memory 33% · 20 days of figures/)).toBeTruthy()
    expect(screen.getByText(/a month less/)).toBeTruthy()
    expect(screen.getByText('On demand')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    fireEvent.click(screen.getByRole('button', { name: '30 days' }))
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/rightsizing/dismiss', {
        target_kind: 'machine',
        target_id: 41,
        suggestion: 'smaller:t3.small',
        days: 30
      })
    )
  })

  it('a spot machine AWS stopped reads degraded and offers a new machine', async () => {
    h.get.mockResolvedValue({
      data: cost({
        spot: true,
        spot_state: {
          state: 'interrupted',
          instance_state: 'stopped',
          reason: 'Server.SpotInstanceShutdown',
          since: '2026-11-30T10:00:00Z',
          interruptions: 1,
          production_on_spot: true,
          checked_at: null
        }
      })
    })
    mount()
    expect(await screen.findByText('Degraded: AWS stopped this spot machine')).toBeTruthy()
    expect(screen.getByText(/now counts as production/)).toBeTruthy()
  })

  it('Apply plans the resize and shows what refuses it', async () => {
    h.get.mockResolvedValue({ data: cost() })
    h.post.mockResolvedValue({
      data: {
        data: {
          ...frame,
          blockers: [{ code: 'OUTSIDE_WINDOW', message: 'Changes run inside the window.' }],
          target: 'machine',
          from_type: 't3.medium',
          to_type: 't3.small',
          downtime: { min_minutes: 3, max_minutes: 6 },
          monthly_cents_now: 3037,
          monthly_cents_after: 1518
        }
      }
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Apply…' }))
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/resize/plan', {
        target: 'machine',
        to_type: 't3.small'
      })
    )
    expect(await screen.findByText(/about 3–6 minutes/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Change to t3.small/ })).toBeNull()
  })

  it('a new machine needs the location key and warns what is lost', async () => {
    h.get.mockResolvedValue({ data: cost() })
    h.post.mockResolvedValue({
      data: {
        data: {
          ...frame,
          window: { ...frame.window, open: true },
          blockers: [],
          from: { instance_type: 't3.medium', market: 'on_demand' },
          to: { instance_type: 't3.medium', market: 'on_demand' },
          recovery: false,
          data_lost: [{ app: 'acme', key: 'dev' }],
          shared_deployments: [],
          downtime: { min_minutes: 8, max_minutes: 20 },
          monthly_cents_now: 3037,
          monthly_cents_after: 3037
        }
      }
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /New machine…/ }))
    expect(await screen.findByText(/the databases of acme\/dev/)).toBeTruthy()
    const make = screen.getByRole('button', { name: /Make the new machine/ }) as HTMLButtonElement
    expect(make.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Type the location key/), { target: { value: 'east' } })
    expect(make.disabled).toBe(false)
  })
})
