import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

// The incident's Likely cause + Runbooks cards (Hub program 2): the Hub's own scored list works
// with AI off, and a suggestion only fills in the runbook — nothing is planned or started.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string, config?: unknown) => h.get(url, config),
    post: (url: string, body?: unknown) => h.post(url, body),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  }
}))

const { IncidentOps } = await import('./IncidentOps')

const cause = {
  incident_id: 1,
  window: { from: '2026-11-30T06:00:00Z', to: '2026-11-30T12:10:00Z' },
  skipped: [],
  looked_at: 1,
  ai_available: false,
  candidates: [
    {
      id: 'deploy:5',
      kind: 'deploy',
      title: 'Deploy of production to 0.3.225',
      at: '2026-11-30T11:48:00Z',
      environment_id: 2,
      environment_key: 'production',
      scope: 'environment',
      failed: false,
      score: 60,
      evidence: ['0.3.224 → 0.3.225, success at 2026-11-30 11:48 UTC'],
      suggestion: {
        label: 'Roll back production to 0.3.224',
        runbook: {
          key: 'builtin-rollback-verify',
          environment_id: 2,
          params: { version: '0.3.224' }
        }
      }
    }
  ]
}

const runbooks = [
  {
    key: 'builtin-rollback-verify',
    name: 'Roll back and check',
    description: 'Rolls back and checks.',
    builtin: true,
    enabled: true,
    approval: false,
    audience: ['admins', 'owners', 'on_call'],
    params: [{ name: 'version', label: 'Version', type: 'version', required: false }],
    steps: [
      { action: 'rollback', label: 'Roll back' },
      { action: 'smoke', label: 'Run the smoke checks' }
    ],
    can_run: true,
    admin_steps: 1
  }
]

h.get.mockImplementation(async (url: string) => {
  if (url === '/hub/incidents/1/likely-cause') return { data: { data: cause } }
  if (url === '/hub/apps/1')
    return {
      data: {
        data: {
          id: 1,
          key: 'orders',
          name: 'Orders',
          environments: [
            { id: 1, key: 'staging', status: 'active' },
            { id: 2, key: 'production', status: 'active' }
          ],
          owners: []
        }
      }
    }
  if (url === '/hub/incidents/1/runbook-runs') return { data: { data: [] } }
  if (url === '/hub/environments/2/runbooks') return { data: { data: runbooks } }
  throw new Error(`unexpected GET ${url}`)
})

const inc = {
  id: 1,
  app_id: 1,
  environment_id: 2,
  status: 'open',
  opened_at: '2026-11-30T12:00:00Z'
} as never

describe('IncidentOps', () => {
  it('lists the likely cause with AI off, and a suggestion only fills in the runbook', async () => {
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <IncidentOps inc={inc} />
        </QueryClientProvider>
      </MemoryRouter>
    )
    expect(await screen.findByText('Deploy of production to 0.3.225')).toBeTruthy()
    expect(screen.getByText('12 min before')).toBeTruthy()
    expect(screen.getByText(/AI is not set up on this Hub/)).toBeTruthy()
    expect(screen.queryByText('Explain with AI')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Roll back production to 0\.3\.224/ }))
    const version = (await screen.findByLabelText(/Version/)) as HTMLInputElement
    await waitFor(() => expect(version.value).toBe('0.3.224'))
    // Nothing was planned or started by the click.
    expect(h.post).not.toHaveBeenCalled()
  })
})
