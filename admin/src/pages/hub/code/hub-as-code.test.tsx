import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Hub as code page: the repository card, a planned apply opened from ?run= with its readable
// plan (field before → after, refusals, why a change waits for a person), the typed short-sha
// confirm, settings save and the webhook secret shown once.

// HubToolbar measures its text (useOverflowTip); jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string) => h.get(url),
    post: (url: string, body?: unknown) => h.post(url, body),
    put: (url: string, body?: unknown) => h.put(url, body),
    patch: vi.fn(),
    delete: vi.fn()
  }
}))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { is_admin: true } }) }))

const { default: HubAsCode } = await import('./HubAsCode')
const { PlanView } = await import('./PlanView')

const SHA = 'abcdef1234567890abcdef1234567890abcdef12'
const ok = (data: unknown) => Promise.resolve({ data: { data } })

const settings = {
  source: 'connection',
  source_id: 1,
  project: 'ops/hub-setup',
  branch: 'main',
  folder: 'hub',
  allow_delete: [],
  auto_apply: false,
  auto_apply_kinds: [],
  auto_apply_key: null,
  auto_apply_key_hint: null,
  webhook_secret: null,
  webhook_secret_hint: null,
  configured: true,
  updated_at: null
}

const plan = {
  source: { ref: 'main', sha: SHA, files: 3 },
  ops: [
    {
      id: '["app","acme","acme"]',
      kind: 'app',
      app: 'acme',
      name: 'acme',
      label: 'App acme',
      action: 'update',
      changes: [{ field: 'name', before: 'Acme', after: 'Acme Works' }],
      after: { name: 'Acme Works' },
      before: { name: 'Acme' },
      safe: false
    },
    {
      id: '["freeze",null,"Q"]',
      kind: 'freeze',
      app: null,
      name: 'Q',
      label: 'Freeze “Q” (Hub-wide)',
      action: 'update',
      changes: [{ field: 'starts_at', before: '2027-01-10', after: '2027-01-12' }],
      after: {},
      before: {},
      safe: false,
      confirm_why: 'The freeze would cover less time than it does now.'
    },
    {
      id: '["region",null,"west"]',
      kind: 'region',
      app: null,
      name: 'west',
      label: 'Region “west”',
      action: 'not_in_repo',
      changes: [],
      after: null,
      before: { name: 'West' },
      safe: true
    }
  ],
  refusals: [],
  counts: { create: 0, update: 2, delete: 0, not_in_repo: 1, read_only: 0, unchanged: 4 },
  hash: 'h'.repeat(64),
  kinds: ['app', 'freeze']
}

const run = {
  id: 5,
  kind: 'apply',
  status: 'planned',
  trigger: 'webhook',
  source_ref: 'main',
  source_sha: SHA,
  mr_iid: null,
  branch: null,
  plan,
  plan_hash: plan.hash,
  steps: [],
  ops_total: 2,
  ops_done: 0,
  error_code: null,
  error: null,
  acted_as: null,
  started_at: null,
  finished_at: null,
  created_at: new Date().toISOString()
}

function wrap(ui: ReactNode, url = '/hub/as-code') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  h.get.mockReset()
  h.post.mockReset()
  h.put.mockReset()
  h.get.mockImplementation((url: string) => {
    if (url === '/hub/code/status')
      return ok({
        settings,
        state: { main_sha: SHA, main_seen_at: null, drift: null, last_webhook_at: null },
        runs: [run],
        events: []
      })
    if (url === '/hub/code/settings')
      return ok({
        settings,
        kinds: [
          {
            key: 'region',
            label: 'Region',
            section: 'regions',
            file: 'regions.yaml',
            mode: 'apply',
            read_only_why: null,
            safe: true,
            deletable: true
          },
          {
            key: 'driver',
            label: 'Deploy location',
            section: 'drivers',
            file: 'read-only/drivers.yaml',
            mode: 'read-only',
            read_only_why: 'tokens',
            safe: false,
            deletable: false
          }
        ],
        sources: { connections: [{ id: 1, name: 'Company GitLab', status: 'ok' }], targets: [] },
        webhook_url: 'https://hub.example.com/api/hub/code/webhook'
      })
    if (url === '/hub/code/runs/5') return ok(run)
    return Promise.reject(new Error(`unexpected ${url}`))
  })
})

describe('Hub as code page', () => {
  it('shows the repository and a waiting apply, and applies only after the typed short commit', async () => {
    h.post.mockImplementation(() => ok({ ...run, status: 'applying' }))
    wrap(<HubAsCode />, '/hub/as-code?run=5')
    expect(await screen.findByText('ops/hub-setup')).toBeTruthy()
    expect(await screen.findByText('Acme Works')).toBeTruthy()
    expect(screen.getByText('Acme')).toBeTruthy()
    expect(screen.getByText(/less time than it does now/)).toBeTruthy()
    const apply = screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Type abcdef1 to apply/), {
      target: { value: 'abcdef1' }
    })
    expect(apply.disabled).toBe(false)
    fireEvent.click(apply)
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/code/runs/5/start', {
        confirm: 'abcdef1',
        plan_hash: plan.hash
      })
    )
  })

  it('saves settings and shows a new webhook secret once', async () => {
    h.put.mockImplementation(() => ok({ settings }))
    h.post.mockImplementation((url: string) =>
      url === '/hub/code/webhook-secret'
        ? ok({ secret: 'nvhc_secret_value', webhook_url: null })
        : Promise.reject(new Error(url))
    )
    wrap(<HubAsCode />)
    fireEvent.click(await screen.findByRole('button', { name: 'Save settings' }))
    await waitFor(() =>
      expect(h.put).toHaveBeenCalledWith(
        '/hub/code/settings',
        expect.objectContaining({ project: 'ops/hub-setup', branch: 'main', folder: 'hub' })
      )
    )
    // No key typed: the stored key is kept (the field is not sent).
    expect(h.put.mock.calls[0][1]).not.toHaveProperty('auto_apply_key')
    fireEvent.click(screen.getByRole('button', { name: /Make a webhook secret/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Make it\?/ }))
    expect(await screen.findByText('nvhc_secret_value')).toBeTruthy()
    expect(screen.getByText(/not shown again/)).toBeTruthy()
  })
})

describe('PlanView', () => {
  it('lists refusals first and keeps "only in the Hub" folded away', () => {
    wrap(
      <PlanView
        plan={
          {
            ...plan,
            refusals: [{ code: 'SECRET_IN_REPO', message: 'hub_token holds a value.' }]
          } as never
        }
      />
    )
    expect(screen.getByRole('alert').textContent).toContain('hub_token holds a value.')
    expect(screen.getByText(/1 left alone/)).toBeTruthy()
  })
})
