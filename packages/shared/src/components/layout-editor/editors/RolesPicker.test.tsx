// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../../context'
import { RolesPicker } from './RolesPicker'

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
  { id: 'r-fin', name: 'Finance' },
  { id: 'r-eng', name: 'Engineering' }
]
const PERMS = [
  { key: 'efp.create_pub_request', label: 'Create PUB Request', source: 'extension' },
  { key: 'efp.set_priority', label: 'Set priority', source: 'extension' },
  { key: 'old.thing', label: 'Old thing', retired_at: '2026-11-01T00:00:00Z' }
]

let root: ReturnType<typeof createRoot> | null = null
let host: HTMLElement
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
})

async function flush() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
}

async function mount(value: string[], answer: unknown = { data: PERMS }) {
  const onChange = vi.fn()
  const request = vi.fn(async (cmd: { _path: string }) => {
    if (cmd._path === '/special-permissions') {
      if (answer instanceof Error) throw answer
      return answer
    }
    return { data: {} }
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
        createElement(
          NivaroProvider,
          { client: client as never } as never,
          createElement(RolesPicker, { value, roles: ROLES, onChange })
        )
      )
    )
  })
  await flush()
  return { onChange, request }
}

const openPicker = async () => {
  const add = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Add role')
  await act(async () => add?.click())
  await flush()
}
const groupLabels = () =>
  [...document.querySelectorAll('[cmdk-group-heading]')].map((g) => g.textContent)
const option = (dataOption: string) =>
  document.querySelector<HTMLElement>(`[role="option"][data-option="${dataOption}"]`)

describe('RolesPicker — special permissions group', () => {
  it('offers roles and, in a second group, live special permissions (never retired ones)', async () => {
    await mount([])
    await openPicker()
    expect(groupLabels()).toEqual(['Roles', 'Special permissions'])
    expect(option('perm:efp.create_pub_request')?.textContent).toContain('Create PUB Request')
    expect(option('perm:old.thing')).toBeNull()
  })

  it('picking a permission stores perm:<key> beside the role ids', async () => {
    const { onChange } = await mount(['r-fin'])
    await openPicker()
    await act(async () => option('perm:efp.set_priority')?.click())
    expect(onChange).toHaveBeenLastCalledWith(['r-fin', 'perm:efp.set_priority'])
  })

  it('shows a stored permission by label with a key glyph, never the raw key', async () => {
    await mount(['r-fin', 'perm:efp.create_pub_request', 'perm:old.thing', 'perm:gone'])
    const text = host.textContent ?? ''
    expect(text).toContain('Finance')
    expect(text).toContain('Create PUB Request')
    expect(text).not.toContain('efp.create_pub_request')
    expect(text).toContain('retired')
    expect(text).toContain('Unknown permission')
    expect(host.querySelectorAll('svg.lucide-key-round').length).toBe(3)
  })

  it('a chosen permission is not offered again; a failed catalog read leaves roles only', async () => {
    await mount(['perm:efp.create_pub_request'], new Error('Forbidden'))
    await openPicker()
    expect(groupLabels()).toEqual(['Roles'])
    // Catalog unknown: the stored entry shows its key rather than claiming it is unknown.
    expect(host.textContent).toContain('efp.create_pub_request')
  })
})
