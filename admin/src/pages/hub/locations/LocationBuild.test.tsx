import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

// An AWS deploy location's build page: a stopped build lists what it made and what that costs,
// offers Retry and Remove, Remove asks for the typed key, the Hub-address banner plans the fix,
// and every error reads in plain words.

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

const { LocationBuildView } = await import('./LocationBuild')

const step = (key: string, status: string) => ({ key, status, at: null, note: null })

const FAILED = {
  id: 7,
  key: 'nv-east',
  kind: 'build',
  status: 'failed',
  driver_id: null,
  connection_id: 4,
  plan: {
    input: {
      key: 'nv-east',
      name: 'East (AWS)',
      region: 'us-east-1',
      tls_mode: 'letsencrypt',
      hub_cidrs: ['203.0.113.7/32']
    },
    steps: []
  },
  made: { resources: { vpc: 31, instance: 35 }, adopted: [], change_ids: {} },
  steps: [
    step('network', 'done'),
    step('machine', 'done'),
    step('wait', 'failed'),
    step('pin', 'pending'),
    step('enrol', 'pending'),
    step('register', 'pending')
  ],
  error_code: 'AGENT_NEVER_ANSWERED',
  error_text: 'cloud-init: docker: command not found',
  parts: [
    { resource_id: 31, type: 'aws.vpc', name: 'nv-east-vpc', monthly_cents: 0 },
    { resource_id: 35, type: 'aws.ec2_instance', name: 'nv-east', monthly_cents: 3047 },
    { resource_id: 36, type: 'aws.elastic_ip', name: 'nv-east-ip', monthly_cents: 365 },
    // Deleted by hand at AWS: gone, and no longer in the total.
    {
      role: 'route_table',
      resource_id: 37,
      type: 'aws.route_table',
      name: 'nv-east-rt',
      deleted: true,
      monthly_cents: 900
    }
  ],
  created_at: '2026-11-28T10:00:00Z',
  updated_at: '2026-11-28T10:20:00Z'
}

function mount(id = 7) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/hub/drivers/aws/${id}`]}>
        <Routes>
          <Route path='/hub/drivers/aws/:id' element={<LocationBuildView id={id} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function visibleText() {
  const copy = document.body.cloneNode(true) as HTMLElement
  for (const d of copy.querySelectorAll('[data-error-details]')) d.remove()
  return copy.textContent ?? ''
}

function serve(row: unknown, extra: Record<string, unknown> = {}) {
  h.get.mockImplementation((url: string) => {
    if (url === `/hub/locations/${(row as { id: number }).id}`)
      return Promise.resolve({ data: { data: row } })
    if (url in extra) return Promise.resolve({ data: { data: extra[url] } })
    return Promise.reject({ response: { status: 404, data: { code: 'NOT_FOUND' } } })
  })
}

afterEach(() => vi.clearAllMocks())

describe('LocationBuildView', () => {
  it('failed build shows Retry and Remove and the made parts', async () => {
    serve(FAILED)
    h.post.mockResolvedValue({ data: {} })
    mount()
    expect(await screen.findByText('East (AWS)')).toBeTruthy()
    const parts = screen.getByRole('table', { name: 'What this location made' })
    expect(within(parts).getByText('nv-east-ip')).toBeTruthy()
    expect(within(parts).getByText('$30.47')).toBeTruthy()
    expect(within(parts).getByText('$34.12')).toBeTruthy()
    expect(within(parts).getByText('· gone')).toBeTruthy()
    expect(
      screen.getByText('This location is half made and costs about $34.12 a month')
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: /Remove what was made/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/hub/locations/7/resume', {}))
  })

  it('errors go through describeError (no raw code text)', async () => {
    serve(FAILED)
    mount()
    expect(await screen.findByText('The new machine never answered')).toBeTruthy()
    // The scrubbed console tail is shown as what the machine said, never as the error's title.
    expect(screen.getByText(/docker: command not found/)).toBeTruthy()
    expect(visibleText()).not.toContain('AGENT_NEVER_ANSWERED')
  })

  it('remove needs the typed key', async () => {
    serve(FAILED)
    h.post.mockImplementation((url: string) =>
      url.endsWith('/remove/plan')
        ? Promise.resolve({
            data: { data: { parts: FAILED.parts, plan_hash: 'r'.repeat(64) } }
          })
        : Promise.resolve({ data: { data: { id: 8 } } })
    )
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Remove what was made/ }))
    const box = await screen.findByLabelText(
      'Type nv-east to remove this location and everything it made'
    )
    const go = screen.getByRole('button', { name: 'Remove everything' })
    expect((go as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'nv-wes' } })
    expect((go as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'nv-east' } })
    expect((go as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(go)
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/remove', {
        plan_hash: 'r'.repeat(64),
        confirm: 'nv-east'
      })
    )
  })

  it('a refused removal names the apps and shared deployments still placed there', async () => {
    serve({ ...FAILED, status: 'ready', driver_id: 5, error_code: null, error_text: null })
    h.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          code: 'LOCATION_IN_USE',
          error: 'Apps are still placed on this location (orders prod, shared deployment acme)',
          details: {
            environments: [{ app: 'orders', env: 'prod' }],
            shared_deployments: ['acme']
          }
        }
      }
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Remove/ }))
    expect(await screen.findByText('Apps still run on this location')).toBeTruthy()
    expect(screen.getByText('orders / prod')).toBeTruthy()
    expect(screen.getByText('shared deployment acme')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove everything' })).toBeNull()
    expect(visibleText()).not.toContain('LOCATION_IN_USE')
  })

  it('a removal refused for databases lists them', async () => {
    serve({ ...FAILED, status: 'ready', driver_id: 5, error_code: null, error_text: null })
    h.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          code: 'DATABASES_ON_LOCATION',
          error: 'Databases still live',
          details: { databases: ['orders_prod'] }
        }
      }
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Remove/ }))
    expect(
      await screen.findByText('Databases still live on its shared database server')
    ).toBeTruthy()
    expect(screen.getByText('database orders_prod')).toBeTruthy()
  })

  it('the Hub address update replaces only the old Hub address and starts every change', async () => {
    serve(
      {
        ...FAILED,
        status: 'ready',
        driver_id: 5,
        error_code: null,
        error_text: null,
        driver: {
          id: 5,
          name: 'East',
          suspended: false,
          hub_cidrs: ['203.0.113.7/32', '192.0.2.0/24']
        }
      },
      {
        '/hub/drivers/5/agent': {
          agent: 'HUB_ADDRESS_CHANGED',
          current_address: '198.51.100.4/32'
        }
      }
    )
    const change = (id: number, part: string, env: number | null) => ({
      part,
      id,
      environment_id: env,
      plan_hash: String(id).repeat(32).slice(0, 64),
      plan: { ops: [{}], gates: [], needsConfirm: null, needsApproval: false, blockers: [] }
    })
    h.post.mockImplementation((url: string) =>
      url.endsWith('/hub-address/plan')
        ? Promise.resolve({
            data: {
              data: { changes: [change(44, 'address', null), change(45, 'app_3', 12)], skipped: [] }
            }
          })
        : url.endsWith('/hub-address/settle')
          ? Promise.resolve({ data: { data: { closed: 0, open: 1 } } })
          : Promise.resolve({ data: { data: { started: [], closed: 0 } } })
    )
    mount()
    expect(await screen.findByText('Unreachable — the Hub’s address changed')).toBeTruthy()
    expect(document.body.textContent).toContain(
      'Replaces 203.0.113.7/32 with 198.51.100.4/32; keeps 192.0.2.0/24.'
    )
    fireEvent.click(screen.getByRole('button', { name: /Update the Hub address/ }))
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/hub-address/plan', {
        cidrs: ['192.0.2.0/24', '198.51.100.4/32']
      })
    )
    const list = await screen.findByRole('list', { name: 'Planned changes' })
    expect(within(list).getByText('The location’s agent port')).toBeTruthy()
    expect(within(list).getByText(/An app’s database access/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start all 2 changes' }))
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/hub-address/start', {
        changes: [
          { id: 44, plan_hash: change(44, '', null).plan_hash },
          { id: 45, plan_hash: change(45, '', null).plan_hash }
        ]
      })
    )
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/hub-address/settle', {})
    )
  })

  it('after a partial address start, Start again resends every change and settles', async () => {
    serve(
      {
        ...FAILED,
        status: 'ready',
        driver_id: 5,
        error_code: null,
        error_text: null,
        driver: { id: 5, name: 'East', suspended: false, hub_cidrs: ['203.0.113.7/32'] }
      },
      {
        '/hub/drivers/5/agent': { agent: 'HUB_ADDRESS_CHANGED', current_address: '198.51.100.4/32' }
      }
    )
    const ch = (id: number, part: string) => ({
      part,
      id,
      environment_id: null,
      plan_hash: 'd'.repeat(64),
      plan: { ops: [{}], needsConfirm: null, needsApproval: false, blockers: [] }
    })
    let starts = 0
    h.post.mockImplementation((url: string) => {
      if (url.endsWith('/hub-address/plan'))
        return Promise.resolve({
          data: { data: { changes: [ch(44, 'address'), ch(45, 'app_3')], skipped: [3] } }
        })
      if (url.endsWith('/hub-address/settle'))
        return Promise.resolve({ data: { data: { closed: 1, open: 0 } } })
      return starts++ === 0
        ? Promise.reject({
            isAxiosError: true,
            response: {
              status: 409,
              data: {
                code: 'APPROVAL_REQUIRED',
                error: 'needs approval',
                details: { started: [{ id: 44, status: 'applying' }], already: [] }
              }
            }
          })
        : Promise.resolve({
            data: { data: { started: [{ id: 45 }], already: [{ id: 44 }], closed: 1 } }
          })
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Update the Hub address/ }))
    expect(
      await screen.findByText('1 database group could not be updated automatically.')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start all 2 changes' }))
    // The plan stays open with what already started; Start resends the whole list.
    expect(await screen.findByText(/1 change started, 0 were already started/)).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Planned changes' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }))
    await waitFor(() =>
      expect(h.post.mock.calls.filter(([u]) => u.endsWith('/hub-address/start'))).toHaveLength(2)
    )
    const second = h.post.mock.calls.filter(([u]) => u.endsWith('/hub-address/start'))[1][1]
    expect(second.changes.map((c: { id: number }) => c.id)).toEqual([44, 45])
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/locations/7/hub-address/settle', {})
    )
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Planned changes' })).toBeNull())
  })

  it('a suspended location says so, hides Update agent and lifts on a second press', async () => {
    serve({
      ...FAILED,
      status: 'ready',
      driver_id: 5,
      error_code: null,
      error_text: null,
      suspended: true,
      driver: { id: 5, name: 'East', suspended: true, hub_cidrs: [] }
    })
    h.post.mockResolvedValue({ data: { data: { suspended: false } } })
    mount()
    expect(await screen.findByText('Suspended — the Hub stopped trusting this agent')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update agent' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Lift suspension' }))
    expect(h.post).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Lift it now/ }))
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/hub/locations/7/lift-suspension', {}))
  })

  it('a removal names its steps in words and the build lists its runs', async () => {
    serve({
      ...FAILED,
      id: 9,
      kind: 'removal',
      status: 'removing',
      error_code: null,
      error_text: null,
      steps: [step('driver', 'done'), step('part:instance', 'running')]
    })
    mount(9)
    expect(await screen.findByText(/Retire the deploy location/)).toBeTruthy()
    expect(screen.getAllByText(/Delete the machine/).length).toBeGreaterThan(0)
  })

  it('the build lists the runs that acted on it', async () => {
    serve(
      {
        ...FAILED,
        status: 'ready',
        error_code: null,
        error_text: null,
        driver_id: 5,
        runs: [
          {
            id: 11,
            kind: 'agent_update',
            status: 'failed',
            error_code: 'AGENT_FINGERPRINT_CHANGED'
          }
        ]
      },
      { '/hub/drivers/5/agent': { agent_version: '0.2.6', traefik_version: 3 } }
    )
    mount()
    expect(await screen.findByText('Runs on this location')).toBeTruthy()
    expect(screen.getByText('Agent update')).toBeTruthy()
    expect(screen.getByText('The agent came back with another certificate')).toBeTruthy()
    // Agent health gives the Traefik major as a number.
    expect(await screen.findByText('Traefik v3')).toBeTruthy()
    expect(screen.getByText('0.2.6')).toBeTruthy()
  })
})
