import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const who = vi.hoisted(() => ({ user: null as { id: string; is_admin: boolean } | null }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: who.user }) }))
// Role UI settings and special permissions (lib/permission-pages.ts): none unless a test sets them.
const gates = vi.hoisted(() => ({
  disabled: new Set<string>(),
  permissions: new Set<string>()
}))
vi.mock('@/lib/useUiPermissions', () => ({ useUiPermissions: () => gates.disabled }))
vi.mock('@/lib/use-page-access', () => ({
  usePageAccess: () => ({
    access: { isAdmin: !!who.user?.is_admin, permissions: gates.permissions },
    state: 'known'
  })
}))

import { APPS_HUB, DATABASE_HUB, HEALTH_HUB } from '@/lib/hubs'
import { HubPage, HubRedirect } from './hub-page'

// The shared setup stubs react-router's hooks; this file tests real routing.
vi.unmock('react-router')

function Where() {
  const { pathname, search, hash } = useLocation()
  return <output data-testid='where'>{`${pathname}${search}${hash}`}</output>
}

const screens = {
  '': () => <p>overview body</p>,
  tuning: () => <p>tuning body</p>,
  'sql-checks': () => <p>checks body</p>,
  redis: () => <p>redis body</p>
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route
          path='database/*'
          element={
            <>
              <HubPage hub={DATABASE_HUB} components={screens} />
              <Where />
            </>
          }
        />
        <Route path='db-tuning' element={<HubRedirect to='/database/tuning' />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('HubPage', () => {
  it('renders the first tab at the hub path and switches tabs by path', () => {
    renderAt('/database')
    expect(screen.getByRole('heading', { name: 'Database' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('overview body')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Tuning' }))
    expect(screen.getByTestId('where').textContent).toBe('/database/tuning')
    expect(screen.getByText('tuning body')).toBeInTheDocument()
  })

  it('moves between tabs with the arrow keys', () => {
    renderAt('/database')
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' })
    expect(screen.getByTestId('where').textContent).toBe('/database/connections')
    // Focus follows the selection, so the next arrow press keeps working.
    expect(screen.getByRole('tab', { name: 'Connections' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'End' })
    expect(screen.getByTestId('where').textContent).toBe('/database/caches')
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' })
    expect(screen.getByTestId('where').textContent).toBe('/database')
  })

  it('sends an unknown tab back to the hub', () => {
    renderAt('/database/nope')
    expect(screen.getByTestId('where').textContent).toBe('/database')
  })

  it('redirects an old path onto its tab with the query and hash kept', () => {
    renderAt('/db-tuning?proposal=12#evidence')
    expect(screen.getByTestId('where').textContent).toBe('/database/tuning?proposal=12#evidence')
    expect(screen.getByText('tuning body')).toBeInTheDocument()
  })

  it('keeps one strip for a hub without groups', () => {
    renderAt('/database')
    expect(screen.getAllByRole('tablist')).toHaveLength(1)
  })
})

describe('HubPage strip and special permissions', () => {
  afterEach(() => {
    gates.disabled = new Set()
    gates.permissions = new Set()
    who.user = null
  })
  const healthScreens = Object.fromEntries(
    HEALTH_HUB.tabs.map((t) => [t.path, () => <p>{`${t.path || 'status'} body`}</p>])
  )
  const renderHealth = (url: string) =>
    render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route
            path='health/*'
            element={<HubPage hub={HEALTH_HUB} components={healthScreens} />}
          />
        </Routes>
      </MemoryRouter>
    )
  const stripLabels = () => screen.getAllByRole('tab').map((t) => t.textContent)

  it('a holder whose role hides the hub sees only the tabs their permission opens', () => {
    who.user = { id: 'u1', is_admin: false }
    gates.disabled = new Set(['/health', '/monitors', '/telemetry', '/health/errors'])
    gates.permissions = new Set(['core.ops.view_health'])
    renderHealth('/health')
    expect(stripLabels()).toEqual(['Status', 'Monitors'])
  })

  it('a non-holder never gets a permission-only tab; administrators get every tab', () => {
    who.user = { id: 'u1', is_admin: false }
    renderHealth('/health/telemetry')
    expect(stripLabels()).not.toContain('Status')
    expect(stripLabels()).not.toContain('Monitors')
    cleanup()
    who.user = { id: 'a1', is_admin: true }
    renderHealth('/health')
    expect(stripLabels()).toEqual(HEALTH_HUB.tabs.map((t) => t.label))
  })
})

const appScreens = Object.fromEntries(
  APPS_HUB.tabs.map((t) => [t.path, () => <p>{`${t.path || 'apps'} body`}</p>])
)

function renderApps(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route
          path='hub/*'
          element={
            <>
              <HubPage hub={APPS_HUB} components={appScreens} />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  )
}

describe('HubPage with tab groups (Apps hub)', () => {
  it('an app owner gets no admin-only page in the strips, but the open one stays in its own', () => {
    who.user = { id: 'u1', is_admin: false }
    renderApps('/hub/storage')
    const [groups, tabs] = screen.getAllByRole('tablist')
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent)
    ).toEqual(['Storage', 'Cloud accounts'])
    expect(within(groups).queryByRole('tab', { name: 'Costs' })).not.toBeNull()
    // Access opens on the first page an owner can use, not on People.
    fireEvent.click(within(groups).getByRole('tab', { name: 'Access' }))
    expect(screen.getByTestId('where').textContent).toBe('/hub/signin')
    cleanup()
    // Followed a link to a page only administrators use: it is in its strip, and says so itself.
    renderApps('/hub/drivers')
    expect(
      within(screen.getAllByRole('tablist')[1])
        .getAllByRole('tab')
        .map((t) => t.textContent)
    ).toEqual(['Deploy locations', 'Storage', 'Cloud accounts'])
    who.user = null
  })

  it("shows the groups, then the open group's tabs", () => {
    renderApps('/hub/smoke')
    const [groups, tabs] = screen.getAllByRole('tablist')
    expect(groups).toHaveAccessibleName('Apps sections')
    expect(tabs).toHaveAccessibleName('Code and deploys pages')
    expect(screen.getByRole('tab', { name: 'Deploys' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Smoke checks' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.queryByRole('tab', { name: 'Health' })).toBeNull()
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'hub-tab-hub-smoke')
  })

  it('opens a group on its first tab, and a tab of the group by path', () => {
    renderApps('/hub/smoke')
    fireEvent.click(screen.getByRole('tab', { name: 'Monitoring' }))
    expect(screen.getByTestId('where').textContent).toBe('/hub/fleet')
    expect(screen.getByText('fleet body')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Health' }))
    expect(screen.getByTestId('where').textContent).toBe('/hub/health')
  })

  it('shows no second strip for a group of one, and names the panel by the group', () => {
    renderApps('/hub/domains')
    expect(screen.getAllByRole('tablist')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: 'Domains' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'hub-group-hub-domains')
  })

  describe('in the standalone Hub look', () => {
    beforeEach(() => document.documentElement.setAttribute('data-product', 'hub'))
    afterEach(() => document.documentElement.removeAttribute('data-product'))

    it('leaves the groups to the top bar: one strip, the open group\u2019s pages', () => {
      renderApps('/hub/health')
      const strips = screen.getAllByRole('tablist')
      expect(strips).toHaveLength(1)
      expect(strips[0]).toHaveAccessibleName('Monitoring and security pages')
      expect(screen.queryByRole('tab', { name: 'Monitoring' })).toBeNull()
      // Every page of the group is in the strip, the one the bar opens on included.
      expect(screen.getByRole('tab', { name: 'Fleet' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 1, name: 'Health' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('tab', { name: 'Issues' }))
      expect(screen.getByTestId('where').textContent).toBe('/hub/issues')
    })

    it('shows no strip for a group of one, and names the panel by the page heading', () => {
      renderApps('/hub/domains')
      expect(screen.queryByRole('tablist')).toBeNull()
      expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'hub-heading-hub')
      expect(
        screen.getByRole('heading', { level: 1, name: 'Domains & certificates' })
      ).toBeInTheDocument()
    })
  })
})
