// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import type { SpecialPermissionEntry } from '../../lib/use-permission'
import { TransitionForm } from './PipelineEditorView'
import { transitionWhoLabels } from './TransitionWhoField'

// Task 22: a transition's "Who can make this move" (required_roles) offers roles and
// special permissions, saves role ids and perm:<key> entries as written, and sends an
// emptied list as null (no limit). A form saved without touching it keeps what it had.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
const STATES = [
  { id: 's1', key: 'draft', label: 'Draft', color: '#888', is_initial: true },
  { id: 's2', key: 'review', label: 'Review', color: '#888' }
] as never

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

async function mount(node: ReactElement) {
  const request = vi.fn(async (cmd: { _path: string }) => {
    if (cmd._path === '/special-permissions') return { data: PERMS }
    if (cmd._path === '/roles') return { data: ROLES }
    return { data: [] }
  })
  const client = { url: '', getToken: () => null, request }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
}

function form(initial: Record<string, unknown>, onSave = vi.fn()) {
  return {
    onSave,
    node: createElement(TransitionForm, {
      initial: { label: 'Approve', from_state: 's1', to_states: ['s2'], ...initial },
      states: STATES,
      onSave,
      onCancel: () => {}
    })
  }
}

const who = () => host.querySelector<HTMLElement>('[data-transition-who]')
const clickButton = async (match: (b: HTMLButtonElement) => boolean) => {
  const b = [...document.querySelectorAll('button')].find(match)
  expect(b).toBeTruthy()
  await act(async () => b?.click())
  await flush()
}
const save = () => clickButton((b) => b.textContent === 'Save Transition')
const groupLabels = () =>
  [...document.querySelectorAll('[cmdk-group-heading]')].map((g) => g.textContent)
const option = (value: string) =>
  document.querySelector<HTMLElement>(`[role="option"][data-option="${value}"]`)

describe('Who can make this move (transition required_roles)', () => {
  it('round-trips a role id and a perm: entry through save and reload', async () => {
    const first = form({ required_roles: ['R-FIN'] })
    await mount(first.node)
    expect(who()?.textContent).toContain('Finance')
    expect(who()?.textContent).toContain('Administrators always can')

    await clickButton((b) => b.ariaLabel === 'Add a role or permission that can make this move')
    expect(groupLabels()).toEqual(['Special permissions'])
    // Administrators always can: their roles are not offered.
    expect(option('R-ADM')).toBeNull()
    await act(async () => option('perm:efp.alpha')?.click())
    await flush()
    await save()
    const saved = first.onSave.mock.calls.at(-1)?.[0]
    expect(saved.required_roles).toEqual(['R-FIN', 'perm:efp.alpha'])

    // Reload: the form opens on what was saved, by name — never the raw key.
    act(() => root?.unmount())
    host.remove()
    const second = form({ required_roles: saved.required_roles })
    await mount(second.node)
    expect(who()?.textContent).toContain('Finance')
    expect(who()?.textContent).toContain('Alpha access')
    expect(who()?.textContent).not.toContain('efp.alpha')
    // The read-back names both in words.
    expect(host.textContent).toContain('Finance or holders of “Alpha access”')
    await save()
    expect(second.onSave.mock.calls.at(-1)?.[0].required_roles).toEqual(['R-FIN', 'perm:efp.alpha'])
  })

  it('an emptied list saves as null (no limit)', async () => {
    const f = form({ required_roles: ['perm:efp.alpha'] })
    await mount(f.node)
    await clickButton((b) => b.ariaLabel === 'Remove Alpha access')
    expect(who()?.textContent).toContain('Anyone')
    await save()
    expect(f.onSave.mock.calls.at(-1)?.[0].required_roles).toBeNull()
  })

  it('the form still saves with the field untouched', async () => {
    const fresh = form({})
    await mount(fresh.node)
    await save()
    expect(fresh.onSave).toHaveBeenCalledTimes(1)
    expect(fresh.onSave.mock.calls[0][0]).toMatchObject({ label: 'Approve', required_roles: null })

    act(() => root?.unmount())
    host.remove()
    const kept = form({ required_roles: ['r-fin', 'perm:efp.beta'] })
    await mount(kept.node)
    await save()
    expect(kept.onSave.mock.calls[0][0].required_roles).toEqual(['r-fin', 'perm:efp.beta'])
  })

  it('with owner-only on, the hint says a person needs both', async () => {
    await mount(form({ require_owner: true }).node)
    expect(who()?.textContent).toContain('a person needs both')
  })
})

describe('transitionWhoLabels', () => {
  it('names roles without case and permissions as holders; unknown entries stay out', () => {
    expect(
      transitionWhoLabels(ROLES, PERMS, ['r-fin', 'perm:efp.beta', 'perm:gone', 'R-NONE'])
    ).toEqual({ 'r-fin': 'Finance', 'perm:efp.beta': 'holders of “Beta access”' })
  })
})
