import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// hubx neon: the Backups & data panel's point-in-time restore (plan in plain words, the reason a
// production restore needs, the typed environment key) and the instant-refresh method line.

const h = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: (url: string, body?: unknown) => h.post(url, body),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  }
}))

const { RestoreCard, RefreshCard } = await import('./DataOps')
const { fromLocalInput, toLocalInput, momentWords } = await import('./data-api')

const wrap = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>)

const view = (over: Record<string, unknown> = {}): any => ({
  environment: {
    id: 23,
    key: 'production',
    position: 3,
    status: 'active',
    production: true,
    production_reasons: ['its key "production" names production'],
    refresh_target: false
  },
  gate: {
    refresh_enabled: true,
    drill_enabled: true,
    rehearsal_enabled: true,
    restore_enabled: true
  },
  gate_warning: 'warn',
  app: { id: 2, key: 'shop', name: 'Shop' },
  database: { id: 10, engine: 'pg', database_name: 'shop', status: 'ready' },
  server: null,
  native: false,
  reason: null,
  policy: {},
  last_seen: null,
  checklist: [],
  latest: {},
  refresh_rollback: null,
  refresh_sources: [],
  shared_deployments: [],
  restore: {
    provider: 'neon',
    why: null,
    window: { earliest: '2026-11-29T12:00:00.000Z', latest: '2026-11-30T12:00:00.000Z' },
    window_problem: null,
    rollback: null
  },
  ...over
})

const plan = {
  kind: 'pitr',
  environment: { id: 23, key: 'production', production: true, production_reasons: [] },
  provider: 'neon',
  at: '2026-11-30T10:00:00Z',
  window: { earliest: null, latest: null },
  changes: ['A new Neon branch of production as it was at 2026-11-30T10:00:00Z.'],
  data_loss: 'Everything written after 2026-11-30T10:00:00Z is lost.',
  downtime: 'About a minute.',
  cost: { monthly_cents: null, currency: null, text: 'Neon bills the new branch.' },
  others: 0,
  checks: [],
  blocked: false,
  rollback_hours: 24,
  confirm: 'production',
  reason_required: true,
  plan_hash: 'h'.repeat(64)
}

afterEach(() => {
  h.post.mockReset()
})

describe('local time helpers', () => {
  it('round-trips a moment through the datetime-local input', () => {
    const iso = '2026-11-30T10:05:00.000Z'
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso)
    expect(fromLocalInput('')).toBeNull()
    expect(momentWords(iso)).toContain('(10:05 UTC)')
  })
})

describe('RestoreCard', () => {
  it('says why when the database is not on a managed Neon branch or RDS instance', () => {
    wrap(
      <RestoreCard
        v={view({
          restore: {
            provider: null,
            why: 'No server link.',
            window: null,
            window_problem: null,
            rollback: null
          }
        })}
      />
    )
    expect(screen.getByText(/needs a database on a Neon branch or an RDS instance/)).toBeTruthy()
    expect(screen.getByText(/No server link\./)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Plan the restore/ })).toBeNull()
  })

  it('says the switch is off', () => {
    wrap(<RestoreCard v={view({ gate: { ...view().gate, restore_enabled: false } })} />)
    expect(screen.getByText(/Point-in-time restores are switched off/)).toBeTruthy()
  })

  it('plans, then asks for the reason and the typed key on production', async () => {
    h.post.mockResolvedValueOnce({ data: { data: plan } })
    wrap(<RestoreCard v={view()} />)
    expect(screen.getByText(/can go back to any moment from/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Restore to (your time)'), {
      target: { value: toLocalInput('2026-11-30T10:00:00Z') }
    })
    fireEvent.click(screen.getByRole('button', { name: /Plan the restore/ }))
    await screen.findByText(/A new Neon branch of production/)
    expect(h.post).toHaveBeenCalledWith('/hub/environments/23/data/restore/plan', {
      at: '2026-11-30T10:00:00.000Z'
    })
    expect(screen.getByText(/Everything written after/)).toBeTruthy()
    const go = screen.getByRole('button', { name: /Restore production/ })
    expect((go as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Type production to restore/), {
      target: { value: 'production' }
    })
    // Still waiting for a reason (production).
    expect((go as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Why \(required on production/), {
      target: { value: 'bad import at 10:02' }
    })
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false))
  })
})

describe('RefreshCard: the method line', () => {
  const lower = view({
    environment: {
      ...view().environment,
      id: 22,
      key: 'staging',
      production: false,
      production_reasons: [],
      refresh_target: true
    },
    refresh_sources: [{ env_id: 23, env_key: 'production' }]
  })
  const base = {
    source: { env_id: 23, env_key: 'production', database: 'shop', server: null, version: '1' },
    target: { env_id: 22, env_key: 'staging', database: 'shop', server: null, version: '1' },
    same_server: false,
    transfer_path: null,
    kept: [],
    left_out: [],
    overwritten: 'staging switches to a new Neon branch.',
    notes: [],
    checks: [],
    blocked: false,
    rollback_hours: 24,
    confirm: 'shop',
    plan_hash: 'x'.repeat(64)
  }
  it('shows an instant refresh and offers a time to branch from', async () => {
    h.post.mockResolvedValueOnce({
      data: {
        data: {
          ...base,
          method: 'neon_branch',
          method_reason: null,
          neon: {
            at: null,
            retention_hours: 168,
            source_branch: 'br-prod',
            target_branch: 'br-stg'
          }
        }
      }
    })
    wrap(<RefreshCard v={lower} />)
    fireEvent.click(screen.getByRole('button', { name: /Plan the refresh/ }))
    await screen.findByText('Instant refresh')
    expect(screen.getByText(/Neon keeps 168 h of history/)).toBeTruthy()
    expect(screen.getByLabelText(/As production was at/)).toBeTruthy()
  })
  it('says why a refresh is not instant', async () => {
    h.post.mockResolvedValueOnce({
      data: {
        data: {
          ...base,
          method: 'copy',
          method_reason: 'The two databases are in different Neon projects.'
        }
      }
    })
    wrap(<RefreshCard v={lower} />)
    fireEvent.click(screen.getByRole('button', { name: /Plan the refresh/ }))
    await screen.findByText(/Instant refresh \(Neon\) does not apply here/)
    expect(screen.getByText(/different Neon projects/)).toBeTruthy()
  })
})
