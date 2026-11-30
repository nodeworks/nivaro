import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Add an Azure deploy location (Hub program 2, idea #11): the form's checks and the input it sends
// (provider azure, the subscription, Let's Encrypt only, Azure or Neon shared database), and the
// shared plan review on an Azure plan (Ubuntu, Azure part names, the location's Azure page).

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), navigate: vi.fn() }))

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => h.navigate
}))
vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string, config?: unknown) => h.get(url, config),
    post: (url: string, body?: unknown) => h.post(url, body),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  }
}))
vi.mock('../providers/ResourcePickers', () => ({
  ConnectionPicker: ({ id, onChange }: { id: string; onChange: (v: number) => void }) => (
    <input id={id} onChange={(e) => onChange(Number(e.target.value))} />
  ),
  ManagedResourcePicker: ({ id, onChange }: { id: string; onChange: (v: number) => void }) => (
    <input id={id} onChange={(e) => onChange(Number(e.target.value))} />
  )
}))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { id: 'u1', is_admin: true } }) }))

const {
  default: AddAzureLocation,
  azureDraftErrors,
  azureInputOf,
  EMPTY_AZURE_DRAFT
} = await import('./AddAzureLocation')
const { PlanReview } = await import('./AddAwsLocation')

const SUB = '00000000-0000-4000-8000-000000000001'
const op = (type: string, name: string) => ({ action: 'create', type, fields: { name } })

const PLAN = {
  provider: 'azure',
  input: {
    provider: 'azure',
    key: 'west',
    name: 'West (Azure)',
    connection_id: 3,
    subscription_id: SUB,
    region: 'westeurope',
    network: { cidr: '10.40.0.0/16' },
    instance_type: 'Standard_B2s',
    root_volume_gb: 64,
    zone_resource_id: 17,
    tls_mode: 'letsencrypt',
    hub_cidrs: ['198.51.100.7/32']
  },
  ami: 'Canonical:ubuntu-24_04-lts:server:24.04.202411050',
  steps: [
    {
      key: 'network',
      ops: [
        op('azure.resource_group', 'nvr-west'),
        op('azure.virtual_network', 'nvr-west-vnet'),
        op('azure.subnet', 'nvr-west-box'),
        op('azure.network_security_group', 'nvr-west-nsg')
      ]
    },
    {
      key: 'machine',
      ops: [
        op('azure.public_ip', 'nvr-west-ip'),
        op('azure.network_interface', 'nvr-west-nic'),
        op('azure.virtual_machine', 'nvr-west')
      ]
    },
    { key: 'wait', ops: [] }
  ],
  exposure: ['edge 80/443 open to the world'],
  estimate: {
    monthly_cents: 3843,
    lines: [
      { label: 'azure.public_ip nvr-west-ip', monthly_cents: 365 },
      { label: 'azure.virtual_machine nvr-west', monthly_cents: 3478 }
    ]
  },
  removes: ['Virtual machine nvr-west', 'Resource group nvr-west'],
  plan_hash: 'b'.repeat(64)
}

afterEach(() => vi.clearAllMocks())

const filled = {
  ...EMPTY_AZURE_DRAFT,
  key: 'west',
  name: 'West',
  connectionId: 3,
  subscription: SUB,
  region: 'westeurope',
  zoneId: 17,
  acmeEmail: 'ops@example.org',
  hubCidrs: '198.51.100.7/32'
}

describe('the Azure form', () => {
  it('a filled form has no errors and sends an Azure, Let’s Encrypt input', () => {
    expect(Object.values(azureDraftErrors(filled)).filter(Boolean)).toEqual([])
    expect(azureInputOf(filled)).toEqual({
      provider: 'azure',
      key: 'west',
      name: 'West',
      connection_id: 3,
      subscription_id: SUB,
      region: 'westeurope',
      network: { cidr: '10.40.0.0/16' },
      instance_type: 'Standard_B2s',
      root_volume_gb: 64,
      ssh_public_key: null,
      zone_resource_id: 17,
      tls_mode: 'letsencrypt',
      acme_email: 'ops@example.org',
      hub_cidrs: ['198.51.100.7/32'],
      shared_database: null
    })
  })

  it('asks for what is missing or wrong', () => {
    const e = azureDraftErrors({
      ...EMPTY_AZURE_DRAFT,
      cidr: '10.0.0.0/29',
      diskGb: '10',
      sshKey: 'nope'
    })
    for (const k of ['key', 'name', 'connection', 'subscription', 'region', 'zone', 'acmeEmail'])
      expect(e[k]).not.toBe('')
    expect(e.cidr).toBe('A range from /16 to /27')
    expect(e.diskGb).toBe('From 30 to 1024 GiB')
    expect(e.sshKey).toBe('An OpenSSH public key')
  })

  it('an Azure shared database needs the Hub’s own address; Neon needs a region it serves', () => {
    const azureDb = { ...filled, sharedDb: true, dbProvider: 'azure' as const, anywhere: true }
    expect(azureDraftErrors(azureDb).hubCidrs).toMatch(/Hub’s address/)
    expect(azureInputOf({ ...azureDb, anywhere: false }).shared_database).toEqual({
      engine: 'postgres',
      provider: 'azure',
      sku_name: 'Standard_B1ms',
      storage_gb: 32,
      pg_version: '16'
    })
    // Only Azure's fixed storage sizes.
    expect(azureDraftErrors({ ...azureDb, anywhere: false, dbStorage: '50' }).dbStorage).toBe(
      'Pick one of Azure’s sizes'
    )
    expect(azureDraftErrors({ ...azureDb, anywhere: false, dbStorage: '128' }).dbStorage).toBe('')
    const neon = { ...filled, sharedDb: true, dbProvider: 'neon' as const, neonConnectionId: 8 }
    expect(azureDraftErrors(neon).neonRegion).toMatch(/Neon has no region in westeurope/)
    expect(azureDraftErrors({ ...neon, region: 'eastus2' }).neonRegion).toBe('')
  })

  it('the page renders its sections with plain labels', () => {
    h.get.mockImplementation(() => Promise.resolve({ data: { data: [] } }))
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <AddAzureLocation />
        </MemoryRouter>
      </QueryClientProvider>
    )
    expect(screen.getByRole('heading', { name: 'Add an Azure deploy location' })).toBeTruthy()
    for (const label of [
      'Azure connection',
      'DNS zone',
      'Email for Let’s Encrypt',
      'Address ranges'
    ])
      expect(screen.getByLabelText(label)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    expect(screen.getByText('Some fields need a look.')).toBeTruthy()
    expect(h.post).not.toHaveBeenCalled()
  })
})

describe('PlanReview on an Azure plan', () => {
  it('names Ubuntu and the Azure parts, and Start opens the location’s Azure page', async () => {
    h.post.mockImplementation((url: string) =>
      url === '/hub/locations'
        ? Promise.resolve({ data: { data: { id: 31 } } })
        : Promise.reject(new Error(url))
    )
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <PlanReview plan={PLAN as never} onBack={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    expect(document.body.textContent).toContain('Ubuntu 24.04 LTS')
    expect(document.body.textContent).toContain('The DNS zone always stays.')
    const rows = within(screen.getByRole('table', { name: 'Parts and monthly cost' }))
      .getAllByRole('row')
      .slice(1)
    expect(rows.find((r) => r.textContent?.includes('nvr-west-ip'))?.textContent).toContain(
      'Public IP'
    )
    expect(rows.find((r) => r.textContent?.includes('Virtual machine'))?.textContent).toContain(
      '$34.78'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    await waitFor(() =>
      expect(h.navigate).toHaveBeenCalledWith('/hub/drivers/azure/31', { replace: true })
    )
    expect(h.post).toHaveBeenCalledWith('/hub/locations', {
      input: PLAN.input,
      plan_hash: PLAN.plan_hash
    })
  })
})
