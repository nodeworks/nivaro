import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Hub recovery page (Databases home): the objectives, the readiness list, settings on a primary,
// the promotion flow on a standby (fence choice, checklist, typed confirm) and the runbook.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), admin: true }))
vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string) => h.get(url),
    post: (url: string, b: unknown) => h.post(url, b),
    put: (url: string, b: unknown) => h.put(url, b),
    patch: vi.fn(),
    delete: vi.fn()
  }
}))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u1', is_admin: h.admin } }) }))

const { default: HubRecovery } = await import('./HubRecovery')

const base = {
  role: 'primary',
  epoch: 1,
  hub_host: 'hub.example.com',
  message: null,
  env: {
    standby_source: null,
    standby_problem: null,
    backup_key_problem: null,
    dr_token_set: true,
    self_backup_dirs: ['/backups']
  },
  settings: {
    enabled: true,
    schedule: '0 * * * *',
    keep_count: 48,
    target: { kind: 'dir', path: '/backups/hub' },
    target_secret: null,
    drill_enabled: true,
    drill_schedule: '30 3 * * 0',
    updated_at: null
  },
  last_backup: {
    id: 9,
    kind: 'backup',
    status: 'done',
    started_via: 'schedule',
    started_by: null,
    file_name: 'nivaro-hub-backup-20261130T100000Z-9.nhb',
    target: null,
    bytes: 2048,
    sha256: 'a'.repeat(64),
    manifest: null,
    result: { tables: 40, rows: 1200 },
    error: null,
    source: null,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    deleted_at: null
  },
  last_backup_failed: null,
  last_drill: null,
  kept: { count: 3, bytes: 6144 },
  peer: { origin: null, seen_at: null, role: null, epoch: null, restored: null },
  standby: null,
  fence: { override: null, at: null, epoch: null, note: null },
  objectives: { rpo_target_minutes: 60, rpo_now_minutes: 5, rto_minutes: 45, rto_basis: 'rebuild' },
  runs: []
}

function wire(over: Record<string, unknown> = {}) {
  h.get.mockImplementation(async (url: string) => {
    if (url === '/hub/dr') return { data: { data: { ...base, ...over } } }
    throw new Error(`unexpected GET ${url}`)
  })
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <HubRecovery />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

afterEach(() => {
  cleanup()
  h.get.mockReset()
  h.post.mockReset()
  h.put.mockReset()
  h.admin = true
})

describe('Hub recovery', () => {
  it('shows the objectives, the settings and the runbook on a primary', async () => {
    wire()
    renderPage()
    expect(await screen.findByText('Lost if the Hub went now')).toBeTruthy()
    expect(screen.getByText('5 min')).toBeTruthy()
    expect(screen.getByText('Self-backup')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Back up now/ })).toBeTruthy()
    expect(screen.queryByText('Before the Hub can be recovered')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'No standby: rebuild' }))
    expect(screen.getByText(/the SAME ENCRYPTION_KEY and HUB_BACKUP_KEY/)).toBeTruthy()
  })

  it('lists what the operator still has to set', async () => {
    wire({ env: { ...base.env, backup_key_problem: 'Set HUB_BACKUP_KEY.', dr_token_set: false } })
    renderPage()
    expect(await screen.findByText('Before the Hub can be recovered')).toBeTruthy()
    expect(screen.getByText('Set HUB_BACKUP_KEY.')).toBeTruthy()
  })

  it('promotes a standby only after the fence choice, the checklist and the typed name', async () => {
    wire({
      role: 'standby',
      env: { ...base.env, standby_source: { kind: 'origin', where: 'https://hub-a.example.com' } },
      standby: {
        restored_name: 'nivaro-hub-backup-20261130T100000Z-9.nhb',
        restored_created_at: new Date().toISOString(),
        restored_at: new Date().toISOString(),
        lag_minutes: 3,
        primary_ok_at: null,
        primary_down_since: null,
        last_feed_error: null,
        summary: null
      }
    })
    h.post.mockImplementation(async (url: string) => {
      if (url === '/hub/dr/standby/promote/plan')
        return {
          data: {
            data: {
              source: { kind: 'origin', where: 'https://hub-a.example.com' },
              primary: {
                reachable: false,
                role: null,
                epoch: null,
                error: 'x',
                down_since: null,
                down_minutes: 12
              },
              restored: { name: 'b.nhb', created_at: new Date().toISOString(), restored_at: null },
              fence_modes: ['down'],
              down_blocked: null,
              checklist: [
                { key: 'old_stopped', label: 'Old stopped' },
                { key: 'not_restarted', label: 'Not restarted' }
              ],
              new_epoch: 2,
              confirm_word: 'hub.example.com',
              warnings: [],
              plan_hash: 'h'
            }
          }
        }
      return { data: { data: {} } }
    })
    renderPage()
    expect(await screen.findByText(/standby copy and accepts no changes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Plan the promotion' }))
    const promote = await screen.findByRole('button', { name: /to primary/ })
    expect((promote as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type hub.example.com to promote'), {
      target: { value: 'hub.example.com' }
    })
    expect((promote as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Old stopped'))
    fireEvent.click(screen.getByLabelText('Not restarted'))
    expect((promote as HTMLButtonElement).disabled).toBe(false)
  })

  it('people who are not administrators see a plain sentence', () => {
    h.admin = false
    wire()
    renderPage()
    expect(screen.getByText(/Only administrators/)).toBeTruthy()
  })
})
