import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// hubx failover: the Backups & data panel's Standby and failover card — the standby's figures,
// the failover plan in plain words, and the typed phrase the “primary is gone” path needs.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string) => h.get(url),
    post: (url: string, body?: unknown) => h.post(url, body),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  }
}))

const { FailoverCard } = await import('./FailoverCard')

const wrap = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>)

const view = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  env_key: 'staging',
  standby: {
    status: 'ready',
    db_kind: 'rds_replica',
    lag_seconds: 3,
    lag_at: new Date().toISOString(),
    lag_note: null,
    cost_monthly_cents: 4200,
    cost_currency: 'USD',
    dns_ttl: 60,
    drill_every_days: 90,
    last_drill_at: null,
    last_rto_seconds: null,
    last_rpo_seconds: null,
    failed_over_at: null,
    switch_back_at: null
  },
  primary: { driver_name: 'loc-a', stack: 'shop-staging', region: 'us-east-1' },
  standby_side: {
    driver_name: 'loc-b',
    stack: 'shop-staging',
    region: 'eu-west-1',
    edge: '203.0.113.20'
  },
  names: { managed: [{ name: 'staging.shop.test', ttl: 60 }], unmanaged: [] },
  candidates: [],
  runs: [],
  ...over
})

const plan = (over: Record<string, unknown> = {}) => ({
  kind: 'failover',
  plan_hash: 'h1',
  blocked: false,
  confirm: 'staging',
  checks: [],
  changes: ['staging stops on loc-a.'],
  environment: { key: 'staging' },
  data_loss: 'About 12 s of writes (the last lag reading).',
  downtime: 'A few minutes.',
  risks: ['If the old side is still running somewhere, it keeps writing to the OLD database.'],
  primary_gone: true,
  ...over
})

afterEach(() => {
  h.get.mockReset()
  h.post.mockReset()
})

describe('FailoverCard', () => {
  it('shows where the standby runs, how far behind it is and what it costs', async () => {
    h.get.mockResolvedValue({ data: { data: view() } })
    wrap(<FailoverCard envId={31} production={false} />)
    expect(await screen.findByText('loc-b (eu-west-1)')).toBeTruthy()
    expect(screen.getByText(/3 s/)).toBeTruthy()
    expect(screen.getByText(/\$42\.00 a month/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Plan a drill' })).toBeTruthy()
  })

  it('hides the drill on production', async () => {
    h.get.mockResolvedValue({ data: { data: view() } })
    wrap(<FailoverCard envId={32} production />)
    await screen.findByText('loc-b (eu-west-1)')
    expect(screen.queryByRole('button', { name: 'Plan a drill' })).toBeNull()
  })

  it('the “primary is gone” plan needs the phrase and the key before it can start', async () => {
    h.get.mockResolvedValue({ data: { data: view() } })
    h.post.mockResolvedValue({ data: { data: plan() } })
    wrap(<FailoverCard envId={31} production={false} />)
    await screen.findByText('loc-b (eu-west-1)')
    fireEvent.click(screen.getByRole('switch', { name: 'The primary is gone' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan a failover (primary gone)' }))
    await waitFor(() => expect(h.post).toHaveBeenCalled())
    expect(h.post.mock.calls[0]).toEqual([
      '/hub/environments/31/failover/plan',
      { primary_gone: true }
    ])
    expect(await screen.findByText(/keeps writing to the OLD database/)).toBeTruthy()
    const start = screen.getByRole('button', { name: 'Fail over' }) as HTMLButtonElement
    fireEvent.change(screen.getByLabelText('Type staging to confirm'), {
      target: { value: 'staging' }
    })
    expect(start.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type “the primary is gone”'), {
      target: { value: 'the primary is gone' }
    })
    // A reason is required too (kept with the run).
    expect(start.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Why is the primary gone? (kept with the run)'), {
      target: { value: 'us-east-1 is down' }
    })
    expect(start.disabled).toBe(false)
  })

  it('a failover stopped at the catch-up offers Abandon and “promote anyway” with minutes', async () => {
    const stopped = {
      id: 9,
      kind: 'failover',
      status: 'failed',
      error:
        'The replica did not prove it caught up within 10 minutes (RDS says replication has stopped).',
      steps: [
        { key: 'fence', label: 'Fence', state: 'done' },
        { key: 'catch_up', label: 'Catch up', state: 'failed' },
        { key: 'promote', label: 'Promote', state: 'pending' }
      ]
    }
    h.get.mockResolvedValue({
      data: {
        data: view({ standby: { ...view().standby, status: 'failing_over' }, runs: [stopped] })
      }
    })
    wrap(<FailoverCard envId={31} production={false} />)
    expect(await screen.findByText(/did not prove it caught up/)).toBeTruthy()
    const abandon = screen.getByRole('button', {
      name: /Abandon the failover|Abandon: bring the primary back/
    }) as HTMLButtonElement
    expect(abandon.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type staging to abandon'), {
      target: { value: 'staging' }
    })
    expect(abandon.disabled).toBe(false)
    const promote = screen.getByRole('button', {
      name: /Promote without proof|Promote anyway/
    }) as HTMLButtonElement
    fireEvent.change(screen.getByLabelText('Type “promote anyway”'), {
      target: { value: 'promote anyway' }
    })
    expect(promote.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Minutes you accept to lose'), {
      target: { value: '5' }
    })
    expect(promote.disabled).toBe(false)
  })
})
