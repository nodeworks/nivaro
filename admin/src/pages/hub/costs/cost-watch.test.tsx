import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Cost watch (idea 16): the month-end forecast card (basis + confidence, by dimension, budget %),
// unusual costs with Dismiss / Snooze and a note, the budget's alert choices, the app page's card
// and the fleet strip's cost badge.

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
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { is_admin: true } }) }))

const { ForecastCard, AnomaliesCard, AppCostCard, BudgetAlertFields, parseThresholdText } =
  await import('./CostWatch')
const { CostBadge } = await import('@/components/hub-brand/HubFleetStrip')

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}

const fig = (forecast: number, over: Record<string, unknown> = {}) => ({
  billedCents: 0,
  estimatedCents: forecast / 2,
  monthToDateCents: forecast / 2,
  restCents: forecast / 2,
  forecastCents: forecast,
  basis: 'estimate',
  confidence: 'medium',
  ...over
})

const forecast = {
  month: '2026-11',
  currency: 'USD',
  elapsedPct: 65,
  daysLeft: 11,
  sampledAt: new Date().toISOString(),
  fresh: true,
  billedThrough: '2026-11-18',
  totals: fig(150_000, { billedCents: 40_000, estimatedCents: 35_000, basis: 'mixed' }),
  byApp: [
    {
      key: '1',
      label: 'Orders portal',
      ...fig(120_000, { basis: 'mixed', confidence: 'high' }),
      budgetCents: 100_000,
      forecastPct: 120,
      actualPct: 60
    },
    { key: '2', label: 'Beta', ...fig(30_000) }
  ],
  byEnvironment: [{ key: '1|3', label: 'Orders portal · production', ...fig(120_000) }],
  byDepartment: [{ key: 'retail', label: 'Retail · CC-12', ...fig(120_000) }],
  byProvider: [{ key: 'hub-stack', label: 'hub-stack', ...fig(9_000) }],
  byConnection: [{ key: '4', label: 'AWS main', ...fig(141_000, { confidence: 'low' }) }],
  otherCurrencyRows: 2
}

const anomaly = {
  id: 9,
  subject_key: 'resource:5',
  scope: 'resource',
  app_id: 1,
  environment_id: 3,
  resource_id: 5,
  label: 'RDS nvr-east-db',
  first_day: '2026-11-17',
  day: '2026-11-18',
  kind: 'spike',
  basis: 'billed',
  day_cents: 5_200,
  baseline_cents: 1_000,
  change_pct: 420,
  currency: 'USD',
  explanation:
    'RDS nvr-east-db up 420% since Tuesday 17 November (about $52.00 a day, usually $10.00): most of it is RDS storage (+$42.00 a day)',
  status: 'open',
  snoozed_until: null,
  note: null,
  decided_by: null,
  decided_at: null
}

beforeEach(() => {
  h.get.mockReset()
  h.post.mockReset()
  h.get.mockImplementation((url: string) => {
    if (url.startsWith('/hub/costs/forecast')) return Promise.resolve({ data: { data: forecast } })
    if (url.startsWith('/hub/costs/anomalies'))
      return Promise.resolve({ data: { data: [anomaly] } })
    if (url === '/hub/provider-types') return Promise.resolve({ data: { data: { providers: [] } } })
    if (url === '/hub/apps/1/cost-budget')
      return Promise.resolve({ data: { data: { app_id: 1, monthly_cents: 100_000 } } })
    return Promise.reject(new Error(`unexpected ${url}`))
  })
})

describe('forecast card', () => {
  it('shows billed, estimated, the rest and the month end with how sure it is', async () => {
    wrap(<ForecastCard appId={null} />)
    await waitFor(() => expect(screen.getByText('Month-end forecast')).toBeTruthy())
    expect(screen.getByText('$400.00')).toBeTruthy()
    expect(screen.getByText('$1,500.00')).toBeTruthy()
    expect(screen.getByText(/2 billed rows in another currency left out/)).toBeTruthy()
    // By app: the budget percentage, the basis and the confidence in words.
    const row = screen.getByText('Orders portal').closest('li') as HTMLElement
    expect(within(row).getByText('120% of $1,000.00')).toBeTruthy()
    expect(within(row).getByText('Billed + estimate')).toBeTruthy()
    expect(within(row).getByText('Sure')).toBeTruthy()
    // Another dimension.
    fireEvent.click(screen.getByRole('button', { name: 'Account' }))
    const acct = screen.getByText('AWS main').closest('li') as HTMLElement
    expect(within(acct).getByText('Rough')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Provider' }))
    expect(screen.getByText('Hub hosting')).toBeTruthy()
  })

  it('one app: no By app choice, environments first', async () => {
    wrap(<ForecastCard appId={1} />)
    await waitFor(() => expect(screen.getByText('Orders portal · production')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'App' })).toBeNull()
    expect(h.get).toHaveBeenCalledWith('/hub/costs/forecast?app_id=1', undefined)
  })
})

describe('forecast card for an owner', () => {
  it('no Account choice without accounts; says what billed spend is not repeated', async () => {
    h.get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          data: url.startsWith('/hub/costs/forecast')
            ? { ...forecast, byConnection: [], notProjectedCents: 30_000 }
            : { providers: [] }
        }
      })
    )
    wrap(<ForecastCard appId={null} />)
    await waitFor(() => expect(screen.getByText('Month-end forecast')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Account' })).toBeNull()
    expect(
      screen.getByText(/\$300\.00 billed with nothing running behind it is not repeated/)
    ).toBeTruthy()
  })
})

describe('unusual costs', () => {
  it('dismiss needs a note and sends it', async () => {
    h.post.mockResolvedValue({ data: { data: { ...anomaly, status: 'dismissed' } } })
    wrap(<AnomaliesCard appId={null} isAdmin />)
    await waitFor(() => expect(screen.getByText(/up 420% since Tuesday/)).toBeTruthy())
    expect(screen.getByText('Spike')).toBeTruthy()
    expect(screen.getByText('From the bill')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    const submit = screen
      .getAllByRole('button', { name: 'Dismiss' })
      .find((b) => b.getAttribute('type') === 'submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Why it is expected/), {
      target: { value: 'Storage migration' }
    })
    fireEvent.click(submit)
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/costs/anomalies/9/dismiss', {
        note: 'Storage migration'
      })
    )
  })

  it('snooze sends the days; Check now is there for administrators', async () => {
    h.post.mockResolvedValue({ data: { data: { ...anomaly, status: 'snoozed' } } })
    wrap(<AnomaliesCard appId={1} isAdmin={false} />)
    await waitFor(() => expect(screen.getByText(/up 420%/)).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    fireEvent.change(screen.getByLabelText(/Why snooze it/), { target: { value: 'Load test' } })
    const submit = screen
      .getAllByRole('button', { name: 'Snooze' })
      .find((b) => b.getAttribute('type') === 'submit') as HTMLButtonElement
    fireEvent.click(submit)
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/costs/anomalies/9/snooze', {
        note: 'Load test',
        days: 7
      })
    )
  })

  it('nothing unusual says how it is checked', async () => {
    h.get.mockImplementation((url: string) =>
      Promise.resolve({ data: { data: url.startsWith('/hub/costs/anomalies') ? [] : forecast } })
    )
    wrap(<AnomaliesCard appId={null} isAdmin />)
    await waitFor(() => expect(screen.getByText(/Nothing unusual/)).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy()
  })
})

describe('budget alerts', () => {
  it('parses thresholds like the server', () => {
    expect(parseThresholdText('120, 80 100')).toEqual([80, 100, 120])
    expect(parseThresholdText('80%, 100%')).toEqual([80, 100])
    expect(parseThresholdText('')).toBeNull()
    expect(parseThresholdText('80, 80')).toBeNull()
    expect(parseThresholdText('5')).toBeNull()
    expect(parseThresholdText('10, 20, 30, 40, 50')).toBeNull()
  })

  it('choices: what alerts, at which percentages, page at the top', () => {
    const onChange = vi.fn()
    wrap(
      <BudgetAlertFields
        value={{ alerts: 'forecast', thresholdsText: '80, 100, 120', pageOnTop: false }}
        onChange={onChange}
      />
    )
    expect(screen.getByText('Page on-call at 120%')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Both' }))
    expect(onChange).toHaveBeenLastCalledWith({
      alerts: 'both',
      thresholdsText: '80, 100, 120',
      pageOnTop: false
    })
    fireEvent.click(screen.getByRole('switch'))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageOnTop: true }))
  })
})

describe('app card and strip badge', () => {
  it('the app card shows the forecast against the budget and the open unusual cost', async () => {
    wrap(<AppCostCard appId={1} />)
    await waitFor(() => expect(screen.getByText('$1,200.00')).toBeTruthy())
    expect(screen.getByText(/120% of a \$1,000\.00 budget · over budget/)).toBeTruthy()
    expect(screen.getByText('1 unusual cost')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Open costs/ }).getAttribute('href')).toBe(
      '/hub/costs?app=1'
    )
  })

  it('the strip badge shows only while something is over or unusual', () => {
    const { container, rerender } = wrap(<CostBadge costs={{ over_budget: 0, anomalies: 0 }} />)
    expect(container.textContent).toBe('')
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CostBadge costs={{ over_budget: 1, anomalies: 2 }} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const link = screen.getByRole('link', { name: 'Costs: 1 over budget · 2 unusual costs' })
    expect(link.getAttribute('href')).toBe('/hub/costs')
  })
})
