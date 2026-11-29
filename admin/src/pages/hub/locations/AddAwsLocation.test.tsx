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

const { PlanReview, locationDraftErrors, locationInputOf, EMPTY_LOCATION_DRAFT } = await import(
  './AddAwsLocation'
)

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

function mount(onBack = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <PlanReview plan={PLAN as never} onBack={onBack} />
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

  it('anywhere opens the agent port to 0.0.0.0/0', () => {
    expect(locationInputOf({ ...filled, anywhere: true }).hub_cidrs).toEqual(['0.0.0.0/0'])
    expect(locationDraftErrors({ ...filled, hubCidrs: '203.0.113.7' }).hubCidrs).toBeTruthy()
  })
})
