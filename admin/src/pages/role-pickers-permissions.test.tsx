import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { SettingsTab as ChaosSettingsTab } from './chaos/SettingsTab'
import { FeatureFlagsPage } from './FeatureFlags'
import type { SyncOptions } from './issue-trackers/api'
import { SyncOptionsCard } from './issue-trackers/SyncCards'
import { PageMetaForm } from './PagesAdmin'
import { AddendumsSection } from './TableEditor'

// Task 20: every admin role picker whose server check accepts `perm:<key>` offers the
// Special permissions group, stores perm:<key> and hands stored entries back unchanged.

vi.mock('@/lib/use-special-permissions', () => ({
  useSpecialPermissionCatalog: () => [
    { key: 'efp.alpha', label: 'Alpha access', source: 'custom' },
    { key: 'efp.beta', label: 'Beta access', source: 'custom' },
    { key: 'old.gone', label: 'Old gone', retired_at: '2026-11-01T00:00:00Z' }
  ]
}))

// cmdk measures and scrolls items; jsdom has neither.
if (!('ResizeObserver' in globalThis))
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => {})

const ROLES = [
  { id: 'R-FIN', name: 'Finance' },
  { id: 'R-ADM', name: 'Administrator', admin_access: true }
]

type Answer = (path: string) => unknown
function answerGets(fn: Answer) {
  vi.mocked(api.get).mockImplementation(async (path: string) => ({
    data: { data: fn(path) }
  }))
}

function wrap(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>)
}

/** Opens the picker named `name` and picks the option whose stored value is `entry`. */
async function pick(name: RegExp, entry: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  const option = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[role="option"][data-option="${entry}"]`)
    if (!el) throw new Error(`no option ${entry}`)
    return el
  })
  await act(async () => option.click())
}

const groupLabels = () =>
  [...document.querySelectorAll('[cmdk-group-heading]')].map((g) => g.textContent)

beforeEach(() => {
  vi.mocked(api.get).mockReset()
  vi.mocked(api.patch).mockReset()
  vi.mocked(api.patch).mockResolvedValue({ data: { data: {} } })
})

describe('tracker create_roles', () => {
  const SYNC = {
    status_map: {},
    labels: { always: [], by_severity: {}, by_source: {}, on_example: [] },
    similar: { enabled: false, join_at: 0.88, suggest_at: 0.78 },
    priority_map: {},
    lane_map: {},
    ticket_priority_map: {},
    ticket_lane_map: {},
    create_roles: ['R-FIN', 'perm:efp.alpha'],
    sources: { issue: true, ticket: true, record: true }
  } as unknown as SyncOptions

  it('shows a stored permission by label and adds one as perm:<key>', async () => {
    const onChange = vi.fn()
    wrap(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={onChange} />)
    expect(screen.getByText('Alpha access')).toBeTruthy()
    expect(screen.queryByText('efp.alpha')).toBeNull()
    await pick(/special permission that can create GitLab issues/, 'perm:efp.beta')
    expect(groupLabels()).not.toContain(undefined)
    expect(onChange).toHaveBeenLastCalledWith({
      create_roles: ['R-FIN', 'perm:efp.alpha', 'perm:efp.beta']
    })
  })

  it('never offers a retired permission', async () => {
    wrap(<SyncOptionsCard sync={SYNC} roles={ROLES} onChange={() => {}} />)
    fireEvent.click(
      screen.getByRole('button', { name: /special permission that can create GitLab issues/ })
    )
    await waitFor(() => expect(groupLabels()).toEqual(['Roles', 'Special permissions']))
    expect(document.querySelector('[data-option="perm:old.gone"]')).toBeNull()
  })
})

describe('feature flag role_ids', () => {
  it('keeps perm: entries and patches the picked permission', async () => {
    answerGets((path) =>
      path === '/feature-flags'
        ? [
            {
              id: 7,
              key: 'new_grid',
              label: 'New grid',
              description: null,
              enabled: true,
              role_ids: ['perm:efp.alpha'],
              percentage: null
            }
          ]
        : path === '/roles'
          ? ROLES
          : []
    )
    wrap(<FeatureFlagsPage />)
    await screen.findByText('Alpha access')
    await pick(/special permission for New grid/, 'perm:efp.beta')
    expect(api.patch).toHaveBeenLastCalledWith('/feature-flags/7', {
      id: 7,
      role_ids: ['perm:efp.alpha', 'perm:efp.beta']
    })
  })
})

describe('page allowed_roles', () => {
  it('submits the stored and picked permission entries', async () => {
    const onSubmit = vi.fn()
    wrap(
      <PageMetaForm
        initial={{
          name: 'Ops',
          slug: 'ops',
          icon: '',
          is_shared: true,
          role: null,
          allowed_roles: ['R-FIN', 'perm:efp.alpha'],
          sort: 0
        }}
        roles={ROLES}
        saving={false}
        submitLabel='Save page'
        onSubmit={onSubmit}
      />
    )
    expect(screen.getByText('Alpha access')).toBeTruthy()
    await pick(/special permission that can open the page/, 'perm:efp.beta')
    fireEvent.click(screen.getByRole('button', { name: 'Save page' }))
    expect(onSubmit.mock.calls[0][0].allowed_roles).toEqual([
      'R-FIN',
      'perm:efp.alpha',
      'perm:efp.beta'
    ])
  })
})

describe('chaos operator_roles', () => {
  it('saves perm: entries as written and role ids lower-case; admin roles not offered', async () => {
    const view = {
      settings: {
        operator_roles: ['perm:efp.alpha'],
        environments: {},
        monkey: {}
      },
      instance: 'dev',
      effective_caps: {
        allowed_faults: '*',
        max_share_pct: null,
        max_latency_ms: null,
        max_seconds: null,
        max_replicas: null
      },
      candidates: []
    }
    answerGets((path) =>
      path === '/chaos/operator'
        ? { operator: true, admin: true, allowed: true, instance: 'dev' }
        : path === '/chaos/settings'
          ? view
          : path === '/roles'
            ? ROLES
            : path === '/chaos/catalog'
              ? { faults: [], areas: [] }
              : []
    )
    vi.mocked(api.patch).mockResolvedValue({ data: { data: view } })
    wrap(<ChaosSettingsTab />)
    await screen.findByText('Alpha access')
    fireEvent.click(screen.getByRole('button', { name: /special permission for chaos operators/ }))
    await waitFor(() => expect(groupLabels()).toEqual(['Roles', 'Special permissions']))
    expect(document.querySelector('[data-option="R-ADM"]')).toBeNull()
    const fin = document.querySelector<HTMLElement>('[role="option"][data-option="R-FIN"]')
    await act(async () => fin?.click())
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(
        '/chaos/settings',
        expect.objectContaining({ operator_roles: ['perm:efp.alpha', 'r-fin'] })
      )
    )
  })
})

describe('collection addendum_allowed_roles', () => {
  it('reads perm: entries from the stored JSON and saves them back with the pick', async () => {
    answerGets((path) =>
      path === '/collections/orders'
        ? {
            addendums_enabled: true,
            addendum_allowed_roles: JSON.stringify(['R-FIN', 'perm:efp.alpha'])
          }
        : path === '/roles'
          ? ROLES
          : []
    )
    wrap(<AddendumsSection tableName='orders' />)
    await screen.findByText('Alpha access')
    await pick(/special permission that may create addendums/, 'perm:efp.beta')
    const saves = screen.getAllByRole('button', { name: 'Save' })
    fireEvent.click(saves[saves.length - 1])
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/collections/orders', {
        addendum_allowed_roles: JSON.stringify(['R-FIN', 'perm:efp.alpha', 'perm:efp.beta'])
      })
    )
  })
})
