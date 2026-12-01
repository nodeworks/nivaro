// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../context'
import { queryKeys } from '../lib/query-keys'
import type { SpecialPermissionEntry } from '../lib/use-permission'
import { RoleChips } from './help-videos/editor/PickerCombo'
import { RoleConditionRow } from './layout-editor/editors/lock-conditions'
import { BindingStartStateSettings } from './pipeline/BindingStartStateSettings'

// Task 20: the start-state binding picker offers special permissions (the server's
// start-state check honours perm:<key>); role-only lists (help-video visibility, field
// locks, locked_for_roles / hidden_for_roles placements) never do, even with the
// catalog already in the cache.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
const PERMS: SpecialPermissionEntry[] = [
  { key: 'efp.alpha', label: 'Alpha access', source: 'custom' },
  { key: 'efp.beta', label: 'Beta access', source: 'custom' }
]

let root: ReturnType<typeof createRoot> | null = null
let host: HTMLElement
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
})

async function flush() {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
}

async function mount(node: ReactElement, opts: { seedCatalog?: boolean } = {}) {
  const request = vi.fn(async (cmd: { _path: string }) => {
    if (cmd._path === '/special-permissions') return { data: PERMS }
    if (cmd._path === '/roles') return { data: ROLES }
    return { data: [] }
  })
  const client = { url: '', getToken: () => null, request }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (opts.seedCatalog) qc.setQueryData(queryKeys.specialPermissions(), PERMS)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(NivaroProvider, { client: client as never } as never, node)
      )
    )
  })
  await flush()
  return { request }
}

const groupLabels = () =>
  [...document.querySelectorAll('[cmdk-group-heading]')].map((g) => g.textContent)
const option = (value: string) =>
  document.querySelector<HTMLElement>(`[role="option"][data-option="${value}"]`)
const clickButton = async (match: (b: HTMLButtonElement) => boolean) => {
  const b = [...document.querySelectorAll('button')].find(match)
  await act(async () => b?.click())
  await flush()
}

describe('start-state roles (pipeline binding)', () => {
  const states = [
    { id: 's1', key: 'draft', label: 'Draft', is_initial: true },
    { id: 's2', key: 'review', label: 'Review' }
  ]

  it('shows stored perm: entries by label and saves a picked permission as perm:<key>', async () => {
    const onSave = vi.fn()
    await mount(
      createElement(BindingStartStateSettings, {
        collection: 'orders',
        roles: JSON.stringify(['R-FIN', 'perm:efp.alpha']),
        allowed: null,
        states,
        onSave
      })
    )
    expect(host.textContent).toContain('Finance')
    expect(host.textContent).toContain('Alpha access')
    expect(host.textContent).not.toContain('efp.alpha')
    await clickButton((b) => /special permission that may create records/.test(b.ariaLabel ?? ''))
    expect(groupLabels()).toEqual(['Special permissions'])
    // Administrator roles already may; Finance is chosen — no role is left to offer.
    expect(option('R-ADM')).toBeNull()
    await act(async () => option('perm:efp.beta')?.click())
    expect(onSave).toHaveBeenLastCalledWith({
      start_state_roles: ['R-FIN', 'perm:efp.alpha', 'perm:efp.beta']
    })
  })

  it('a list holding only a permission still shows the step limits', async () => {
    await mount(
      createElement(BindingStartStateSettings, {
        collection: 'orders',
        roles: ['perm:efp.alpha'],
        allowed: null,
        states,
        onSave: () => {}
      })
    )
    expect(host.textContent).toContain('Which steps')
  })
})

describe('role-only lists never offer special permissions', () => {
  it('help-video visibility (RoleChips)', async () => {
    const { request } = await mount(
      createElement(RoleChips, {
        roles: ROLES,
        selected: [],
        onChange: () => {},
        roleName: (id: string) => id,
        addLabel: 'Add a role that can watch'
      }),
      { seedCatalog: true }
    )
    await clickButton((b) => b.ariaLabel === 'Add a role that can watch')
    expect(document.body.textContent).toContain('Finance')
    expect(document.body.textContent).not.toContain('Special permissions')
    expect(document.body.textContent).not.toContain('Alpha access')
    expect(request.mock.calls.some(([c]) => c._path === '/special-permissions')).toBe(false)
  })

  it('field lock / locked_for_roles / hidden_for_roles (RoleConditionRow)', async () => {
    const { request } = await mount(
      createElement(RoleConditionRow, { roleIds: [], onRoleIdsChange: () => {} }),
      { seedCatalog: true }
    )
    expect(host.textContent).toContain('Finance')
    expect(host.textContent).not.toContain('Special permissions')
    expect(host.textContent).not.toContain('Alpha access')
    expect(request.mock.calls.some(([c]) => c._path === '/special-permissions')).toBe(false)
  })
})
