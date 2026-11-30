import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A Docker driver's private registries (Hub agent 0.2.8): the list never shows a token, the form
// sends a GitLab deploy token once, and the repositories are read one per line.

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string) => h.get(url),
    post: (url: string, body?: unknown) => h.post(url, body),
    patch: (url: string, body?: unknown) => h.patch(url, body),
    put: vi.fn(),
    delete: vi.fn()
  }
}))

const { DriverRegistriesCard } = await import('./DriverRegistriesCard')
const { repositoriesOf } = await import('./registries-api')

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <DriverRegistriesCard driverId={3} />
    </QueryClientProvider>
  )
}

afterEach(() => {
  h.get.mockReset()
  h.post.mockReset()
  h.patch.mockReset()
})

describe('Private registries', () => {
  it('reads repositories one per line or comma, each once, lower-case', () => {
    expect(repositoriesOf('A.io/x\n a.io/y/ , a.io/x\n\n')).toEqual(['a.io/x', 'a.io/y/'])
  })

  it('lists what is set up, never a token', async () => {
    h.get.mockResolvedValue({
      data: {
        data: [
          {
            id: 1,
            driver_id: 3,
            registry: 'registry.example.com',
            kind: 'basic',
            username: 'gitlab+deploy-token-4',
            secret_set: true,
            repositories: ['registry.example.com/group/'],
            connection_id: null,
            region: null,
            token_expires_at: null,
            last_check_at: null,
            last_check: 'ok'
          }
        ]
      }
    })
    mount()
    await waitFor(() => expect(screen.getByText('registry.example.com')).toBeTruthy())
    expect(screen.getByText('registry.example.com/group/')).toBeTruthy()
    expect(screen.getByText('Signed in')).toBeTruthy()
    expect(h.get).toHaveBeenCalledWith('/hub/drivers/3/registries')
  })

  it('adds a GitLab registry with a deploy token', async () => {
    h.get.mockResolvedValue({ data: { data: [] } })
    h.post.mockResolvedValue({ data: { data: { id: 2, agent_synced: true } } })
    mount()
    await waitFor(() => expect(screen.getByText(/None yet/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Add registry/ }))
    const add = () => screen.getAllByRole('button', { name: /Add registry/ }).at(-1) as HTMLElement
    expect((add() as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Registry'), {
      target: { value: 'Registry.Example.com' }
    })
    fireEvent.change(screen.getByLabelText('User name'), {
      target: { value: 'gitlab+deploy-token-4' }
    })
    fireEvent.change(screen.getByLabelText('Token or password'), { target: { value: 'tok' } })
    fireEvent.change(screen.getByLabelText(/Repositories this driver may run/), {
      target: { value: 'registry.example.com/group/' }
    })
    fireEvent.click(add())
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/hub/drivers/3/registries', {
        registry: 'registry.example.com',
        kind: 'basic',
        username: 'gitlab+deploy-token-4',
        secret: 'tok',
        repositories: ['registry.example.com/group/']
      })
    )
  })
})
