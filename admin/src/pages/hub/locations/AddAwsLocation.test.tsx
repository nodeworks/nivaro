import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Add an AWS deploy location: the plan review shows every part with its monthly cost and what is
// open to the internet; Start sends exactly the plan_hash the review showed; refusals read in
// plain words, never as codes.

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

// The pickers are Radix popovers: plain inputs stand in for them on the whole-page test.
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
  default: AddAwsLocation,
  PlanReview,
  locationDraftErrors,
  locationInputOf,
  EMPTY_LOCATION_DRAFT,
  INSTANCE_TYPES,
  instanceTypeOptions
} = await import('./AddAwsLocation')

const op = (type: string, name: string) => ({ action: 'create', type, fields: { name } })

const PLAN = {
  input: {
    key: 'nv-east',
    name: 'East (AWS)',
    connection_id: 4,
    region: 'us-east-1',
    network: { cidr: '10.40.0.0/16' },
    instance_type: 't3.medium',
    root_volume_gb: 40,
    zone_resource_id: 9,
    tls_mode: 'letsencrypt',
    hub_cidrs: ['0.0.0.0/0']
  },
  ami: 'ami-0abc1234def567890',
  steps: [
    {
      key: 'network',
      ops: [
        op('aws.vpc', 'nv-east-vpc'),
        op('aws.subnet', 'nv-east-a'),
        op('aws.subnet', 'nv-east-b'),
        op('aws.internet_gateway', 'nv-east-igw'),
        op('aws.security_group', 'nv-east-agent'),
        op('aws.security_group', 'nv-east-edge')
      ]
    },
    {
      key: 'machine',
      ops: [op('aws.ec2_instance', 'nv-east'), op('aws.elastic_ip', 'nv-east-ip')]
    },
    { key: 'wait', ops: [] }
  ],
  exposure: ['edge 80/443 open to the world', 'agent port open to the world'],
  estimate: {
    monthly_cents: 3412,
    lines: [
      { label: 'aws.vpc nv-east-vpc', monthly_cents: 0 },
      { label: 'aws.subnet nv-east-a', monthly_cents: 0 },
      { label: 'aws.subnet nv-east-b', monthly_cents: 0 },
      { label: 'aws.internet_gateway nv-east-igw', monthly_cents: 0 },
      { label: 'aws.security_group nv-east-agent', monthly_cents: 0 },
      { label: 'aws.security_group nv-east-edge', monthly_cents: 0 },
      { label: 'aws.ec2_instance nv-east', monthly_cents: 3047 },
      { label: 'aws.elastic_ip nv-east-ip', monthly_cents: 365 }
    ]
  },
  removes: ['VPC nv-east-vpc', 'EC2 instance nv-east'],
  plan_hash: 'a'.repeat(64)
}

function mount(onBack = vi.fn(), plan: unknown = PLAN) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <PlanReview plan={plan as never} onBack={onBack} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/** What a person reads: the page without the collapsed "Details for support". */
function visibleText() {
  const copy = document.body.cloneNode(true) as HTMLElement
  for (const d of copy.querySelectorAll('[data-error-details]')) d.remove()
  return copy.textContent ?? ''
}

afterEach(() => vi.clearAllMocks())

describe('PlanReview', () => {
  it('plan review shows every part, its monthly cost and the exposure lines', () => {
    mount()
    const parts = screen.getByRole('table', { name: 'Parts and monthly cost' })
    const rows = within(parts).getAllByRole('row').slice(1)
    // One row per part the build makes, plus the total.
    expect(rows).toHaveLength(9)
    const machine = rows.find((r) => r.textContent?.includes('nv-east-ip'))
    expect(machine?.textContent).toContain('Elastic IP')
    expect(machine?.textContent).toContain('$3.65')
    expect(rows.find((r) => r.textContent?.includes('EC2 machine'))?.textContent).toContain(
      '$30.47'
    )
    expect(rows.at(-1)?.textContent).toContain('$34.12')
    expect(screen.getByText('Open to the whole internet')).toBeTruthy()
    expect(screen.getByText(/web ports, 80 and 443/)).toBeTruthy()
    expect(screen.getByText(/Only its token and pinned certificate guard it/)).toBeTruthy()
    expect(screen.getByText('VPC nv-east-vpc')).toBeTruthy()
  })

  it('start sends the plan_hash it showed', async () => {
    h.post.mockResolvedValue({ data: { data: { id: 12 } } })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1))
    const [url, body] = h.post.mock.calls[0]
    expect(url).toBe('/hub/locations')
    expect(body.plan_hash).toBe(PLAN.plan_hash)
    expect(body.input).toEqual(PLAN.input)
    await waitFor(() =>
      expect(h.navigate).toHaveBeenCalledWith('/hub/drivers/aws/12', { replace: true })
    )
  })

  it('a blocked plan still shows its prices, says why, and cannot be started', () => {
    const why =
      'This Hub release has no published images for a location yet (x), so it can be planned and priced but not built.'
    mount(vi.fn(), { ...PLAN, blockers: [{ code: 'IMAGES_NOT_RELEASED', message: why }] })
    const parts = screen.getByRole('table', { name: 'Parts and monthly cost' })
    expect(within(parts).getAllByRole('row').at(-1)?.textContent).toContain('$34.12')
    expect(screen.getByText("Priced, but it can't be built yet")).toBeTruthy()
    expect(screen.getByText(why)).toBeTruthy()
    const start = screen.getByRole('button', { name: 'Start building' }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    fireEvent.click(start)
    expect(h.post).not.toHaveBeenCalled()
  })

  it('errors go through describeError (no raw code text)', async () => {
    h.post.mockRejectedValue({
      isAxiosError: true,
      response: { status: 409, data: { code: 'STALE_PLAN', error: 'plan_hash mismatch' } }
    })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    expect(await screen.findByText('The plan changed since you read it')).toBeTruthy()
    expect(visibleText()).not.toContain('STALE_PLAN')
    expect(visibleText()).not.toContain('plan_hash mismatch')
  })
})

describe('the whole page', () => {
  it('STALE_PLAN → Plan again → Start sends the new hash', async () => {
    h.get.mockImplementation((url: string) =>
      url === '/hub/locations/hub-address'
        ? Promise.resolve({ data: { data: { address: '203.0.113.7/32' } } })
        : Promise.resolve({ data: { data: [] } })
    )
    const fresh = { ...PLAN, plan_hash: 'b'.repeat(64) }
    let plans = 0
    let starts = 0
    h.post.mockImplementation((url: string) => {
      if (url === '/hub/locations/plan')
        return Promise.resolve({ data: { data: plans++ === 0 ? PLAN : fresh } })
      if (url === '/hub/locations')
        return starts++ === 0
          ? Promise.reject({
              isAxiosError: true,
              response: { status: 409, data: { code: 'STALE_PLAN', error: 'stale' } }
            })
          : Promise.resolve({ data: { data: { id: 21 } } })
      return Promise.reject(new Error(url))
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <AddAwsLocation />
        </MemoryRouter>
      </QueryClientProvider>
    )
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'East (AWS)' } })
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'nv-east' } })
    fireEvent.change(screen.getByLabelText('AWS connection'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Region'), { target: { value: 'us-east-1' } })
    fireEvent.change(screen.getByLabelText('Hosted zone'), { target: { value: '9' } })
    await waitFor(() =>
      expect((screen.getByLabelText('Address ranges') as HTMLInputElement).value).toBe(
        '203.0.113.7/32'
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start building' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Plan again' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start building' }))
    await waitFor(() =>
      expect(h.navigate).toHaveBeenCalledWith('/hub/drivers/aws/21', { replace: true })
    )
    const starts_ = h.post.mock.calls.filter(([u]) => u === '/hub/locations')
    expect(starts_.map(([, b]) => b.plan_hash)).toEqual([PLAN.plan_hash, fresh.plan_hash])
  })
})

describe('the form', () => {
  const filled = {
    ...EMPTY_LOCATION_DRAFT,
    key: 'nv-east',
    name: 'East (AWS)',
    connectionId: 4,
    region: 'us-east-1',
    zoneId: 9,
    hubCidrs: '203.0.113.7/32'
  }

  it('a filled form has no errors and becomes the plan input', () => {
    expect(Object.values(locationDraftErrors(filled)).filter(Boolean)).toEqual([])
    expect(locationInputOf(filled)).toEqual({
      key: 'nv-east',
      name: 'East (AWS)',
      connection_id: 4,
      region: 'us-east-1',
      network: { cidr: '10.40.0.0/16' },
      instance_type: 't3.medium',
      root_volume_gb: 40,
      zone_resource_id: 9,
      tls_mode: 'letsencrypt',
      hub_cidrs: ['203.0.113.7/32'],
      shared_database: null
    })
  })

  it('a load balancer on an existing network needs a second subnet', () => {
    const e = locationDraftErrors({
      ...filled,
      networkMode: 'existing',
      vpcId: 3,
      subnetA: 5,
      tlsMode: 'load_balancer'
    })
    expect(e.subnetB).toMatch(/another availability zone/)
  })

  it('a Neon shared database becomes the Neon form of the input; RDS fields are not asked', () => {
    const neon = {
      ...filled,
      sharedDb: true,
      dbProvider: 'neon' as const,
      neonConnectionId: 12,
      dbClass: '',
      dbStorage: ''
    }
    expect(Object.values(locationDraftErrors(neon)).filter(Boolean)).toEqual([])
    expect(locationInputOf(neon).shared_database).toEqual({
      engine: 'postgres',
      provider: 'neon',
      connection_id: 12,
      pg_version: '17'
    })
    expect(locationDraftErrors({ ...neon, neonConnectionId: null }).neonConnection).toBeTruthy()
    // A region Neon does not serve is caught before the plan.
    expect(locationDraftErrors({ ...neon, region: 'ca-central-1' }).neonRegion).toMatch(
      /Neon has no region in ca-central-1/
    )
    // The RDS form is unchanged.
    expect(locationInputOf({ ...filled, sharedDb: true }).shared_database).toEqual({
      engine: 'postgres',
      instance_class: 'db.t4g.micro',
      storage_gb: 20
    })
  })

  it('anywhere opens the agent port to 0.0.0.0/0', () => {
    expect(locationInputOf({ ...filled, anywhere: true }).hub_cidrs).toEqual(['0.0.0.0/0'])
    expect(locationDraftErrors({ ...filled, hubCidrs: '203.0.113.7' }).hubCidrs).toBeTruthy()
  })
})

describe('instance type dropdown', () => {
  it('offers current Nitro types, x86 and Graviton, with the default among them', () => {
    const values = INSTANCE_TYPES.map((o) => o.value)
    expect(values).toContain(EMPTY_LOCATION_DRAFT.instanceType)
    expect(values).toContain('t4g.medium')
    // no Xen-era families (the console read needs Nitro)
    for (const v of values) expect(v).not.toMatch(/^(t2|m4|c4|r4|m3|c3|a1)\./)
    expect(new Set(values).size).toBe(values.length)
  })

  it('keeps a value that is not in the list so it still shows', () => {
    expect(instanceTypeOptions('t3.medium')).toBe(INSTANCE_TYPES)
    expect(instanceTypeOptions('m6i.large')[0]).toEqual({ value: 'm6i.large', label: 'm6i.large' })
  })
})
