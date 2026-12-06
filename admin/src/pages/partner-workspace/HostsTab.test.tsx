import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PartnerHost, PartnerWorkspace } from './api'

// The proof is a secret shown once: it must never sit in a react-query cache (query or mutation
// state is kept for minutes and reachable from devtools), and cloud mode hides what the control
// plane owns.

const PROOF = 'proof-secret-9f2c1e7a'

const h = vi.hoisted(() => ({
  hosts: [] as PartnerHost[],
  cloud: false,
  rotate: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  api: {
    get: async (url: string) => {
      if (url === '/version') return { data: { cloud: h.cloud } }
      if (url.endsWith('/hosts')) return { data: { data: h.hosts } }
      return { data: { data: [] } }
    },
    post: (url: string) => h.rotate(url),
    patch: vi.fn(),
    delete: vi.fn()
  }
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { HostsTab } = await import('./HostsTab')

const workspace: PartnerWorkspace = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Supplier portal',
  slug: 'partner-supplier-portal',
  org_collection: 'suppliers',
  frontend_origin: null,
  second_factor: 'app_or_email',
  partner_role: null,
  branding: {}
}

const host = (over: Partial<PartnerHost> = {}): PartnerHost => ({
  id: 7,
  workspace_id: workspace.id,
  hostname: 'partners.example.test',
  origin: null,
  status: 'pending',
  has_proof: false,
  created_at: null,
  ...over
})

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <HostsTab workspace={workspace} />
    </QueryClientProvider>
  )
  return qc
}

afterEach(() => {
  h.rotate.mockReset()
  h.cloud = false
})

describe('HostsTab proof', () => {
  it('shows the proof once and keeps it out of every query and mutation cache entry', async () => {
    h.hosts = [host()]
    h.rotate.mockResolvedValue({ data: { proof: PROOF } })
    const qc = renderTab()
    fireEvent.click(await screen.findByRole('button', { name: /create security key for/i }))
    expect(await screen.findByText(PROOF)).toBeInTheDocument()
    expect(h.rotate).toHaveBeenCalledWith('/admin/partner/hosts/7/rotate-proof')

    const cached = JSON.stringify([
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
      qc
        .getMutationCache()
        .getAll()
        .map((m) => m.state)
    ])
    expect(cached).not.toContain(PROOF)

    fireEvent.click(screen.getByRole('button', { name: 'I have stored it' }))
    await waitFor(() => expect(screen.queryByText(PROOF)).not.toBeInTheDocument())
    expect(
      JSON.stringify(
        qc
          .getMutationCache()
          .getAll()
          .map((m) => m.state)
      )
    ).not.toContain(PROOF)
  })

  it('asks twice before rotating the proof of an active host', async () => {
    h.hosts = [host({ status: 'active', has_proof: true })]
    h.rotate.mockResolvedValue({ data: { proof: PROOF } })
    renderTab()
    const button = await screen.findByRole('button', { name: /replace security key for/i })
    fireEvent.click(button)
    expect(h.rotate).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: /old key stops at once/i }))
    await waitFor(() => expect(h.rotate).toHaveBeenCalledTimes(1))
  })

  it('under Nivaro Cloud hides proof controls and says the control plane owns them', async () => {
    h.cloud = true
    h.hosts = [host()]
    renderTab()
    expect(await screen.findByText(/control plane activates each host/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /create security key/i })).not.toBeInTheDocument()
    expect(screen.queryByText('No key yet')).not.toBeInTheDocument()
  })
})
