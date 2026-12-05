// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { PartnerSharePanelBody } from './PartnerSharePanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// cmdk (the organisation picker) measures its list.
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Element.prototype.scrollIntoView ??= () => {}

// Partner workspaces (Task 15): the "Share with…" panel lists every reason an organisation sees
// the record — a share made by staff, one a flow made, the record's sharing field — and only the
// first two can be removed here.

const WS = '11111111-2222-4333-8444-555555555555'
const ORG_A = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c01'
const ORG_B = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c02'
const ORG_C = '6b1f0c4e-2a51-4c3e-9a0e-0d8f5a7b1c03'

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

function share(id: number, org: string, name: string, source: 'manual' | 'code', extra = {}) {
  return {
    id,
    collection: 'quotes',
    item: '42',
    orgId: org,
    orgName: name,
    may: 'reply',
    source,
    sourceRef: source === 'code' ? 'flow:award' : null,
    expiresAt: null,
    expired: false,
    createdBy: null,
    createdAt: '2026-12-01T10:00:00Z',
    removable: true,
    ...extra
  }
}

async function mount(opts: { shares?: unknown[]; sharesFail?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const client = {
    url: '',
    getToken: () => null,
    request: vi.fn(async (cmd: { _path?: string; _method?: string; _body?: unknown }) => {
      const path = String(cmd?._path ?? '')
      const method = cmd._method ?? 'GET'
      calls.push({ method, path, body: cmd._body })
      if (method === 'DELETE') return undefined
      if (path === '/admin/partner/workspaces')
        return { data: [{ id: WS, name: 'Suppliers', org_collection: 'suppliers' }] }
      if (path === `/admin/partner/workspaces/${WS}/collections`)
        return {
          data: [{ collection: 'quotes', share_field: 'supplier', share_field_may: 'edit' }]
        }
      if (path === `/admin/partner/workspaces/${WS}/orgs`)
        return {
          data: [
            {
              id: ORG_A,
              workspace_id: WS,
              linked_item: '7',
              name: 'Acme Supply',
              status: 'active'
            },
            {
              id: ORG_B,
              workspace_id: WS,
              linked_item: '8',
              name: 'Beacon Parts',
              status: 'active'
            },
            { id: ORG_C, workspace_id: WS, linked_item: '9', name: 'Cobalt Co', status: 'active' }
          ]
        }
      if (path === '/admin/partner/shares') {
        if (opts.sharesFail) throw new Error('boom')
        return {
          data: opts.shares ?? [
            share(1, ORG_A, 'Acme Supply', 'manual', {
              expiresAt: '2026-12-31T23:59:59Z'
            }),
            share(2, ORG_B, 'Beacon Parts', 'code'),
            {
              ...share(0, ORG_C, 'Cobalt Co', 'manual'),
              id: null,
              source: 'field',
              sourceRef: 'supplier',
              may: 'edit',
              removable: false
            }
          ]
        }
      }
      return { data: [] }
    })
  } as unknown as NivaroClient
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <NivaroProvider client={client}>
          <PartnerSharePanelBody collection='quotes' item='42' />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (
    let i = 0;
    i < 40 &&
    host.querySelectorAll('[data-partner-share-row]').length < (opts.shares ? 1 : 3) &&
    !host.querySelector('[data-partner-share-add]');
    i++
  )
    await act(async () => new Promise((r) => setTimeout(r, 10)))
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
  return { host, calls }
}

const row = (host: HTMLElement, key: string) =>
  host.querySelector<HTMLElement>(`[data-partner-share-row="${key}"]`)

describe('PartnerSharePanel', () => {
  it('lists each organisation with where its access comes from', async () => {
    const { host } = await mount()
    const manual = row(host, 'row:1')
    const code = row(host, 'row:2')
    const field = row(host, `field:${ORG_C}:supplier`)
    expect(manual?.textContent).toContain('Acme Supply')
    expect(manual?.getAttribute('data-source')).toBe('manual')
    expect(manual?.textContent).toMatch(/until/i)
    expect(code?.textContent).toContain('Beacon Parts')
    expect(code?.getAttribute('data-source')).toBe('code')
    expect(field?.textContent).toContain('Cobalt Co')
    expect(field?.getAttribute('data-source')).toBe('field')
    expect(field?.textContent).toContain('Supplier')
  })

  it('removes a manual share through the admin API', async () => {
    const { host, calls } = await mount()
    const remove = row(host, 'row:1')
      ?.querySelector('[data-partner-share-remove]')
      ?.closest<HTMLButtonElement>('button')
    expect(remove).not.toBeNull()
    // Two presses: the first arms "Remove?", the second removes.
    await act(async () => remove?.click())
    await act(async () => remove?.click())
    for (let i = 0; i < 20 && !calls.some((c) => c.method === 'DELETE'); i++)
      await act(async () => new Promise((r) => setTimeout(r, 10)))
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe('/admin/partner/shares/1')
  })

  it('refuses removing a field-driven share and says why', async () => {
    const { host, calls } = await mount()
    const field = row(host, `field:${ORG_C}:supplier`)
    expect(field?.querySelector('[data-partner-share-remove]')).toBeNull()
    const why = field?.querySelector('[data-partner-share-field-why]')
    expect(why?.textContent).toMatch(/Supplier/)
    expect(why?.textContent).toMatch(/change that field/i)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('reads every workspace view once, not once per collection', async () => {
    const { calls } = await mount()
    expect(calls.filter((c) => c.path === '/admin/partner/workspaces')).toHaveLength(1)
    expect(calls.filter((c) => c.path.endsWith('/collections'))).toHaveLength(1)
  })

  it('the organisation picker marks who already sees the record; a field-driven one cannot be picked', async () => {
    const { host } = await mount()
    const trigger = host.querySelector<HTMLButtonElement>('[data-partner-share-org]')
    await act(async () => {
      trigger?.click()
    })
    for (let i = 0; i < 20 && !document.querySelector('[data-partner-share-org-option]'); i++)
      await act(async () => new Promise((r) => setTimeout(r, 10)))
    const opt = (id: string) =>
      document.querySelector<HTMLElement>(`[data-partner-share-org-option="${id}"]`)
    expect(opt(ORG_C)?.getAttribute('data-sees')).toBe('field')
    expect(opt(ORG_C)?.getAttribute('aria-disabled')).toBe('true')
    expect(opt(ORG_C)?.textContent).toMatch(/from Supplier/i)
    expect(opt(ORG_A)?.getAttribute('data-sees')).toBe('share')
    expect(opt(ORG_A)?.getAttribute('aria-disabled')).not.toBe('true')
    expect(opt(ORG_B)?.getAttribute('data-sees')).toBe('share')
  })

  it('says it cannot tell when the shares call fails, never "no organisation"', async () => {
    const { host } = await mount({ sharesFail: true })
    expect(host.querySelector('[data-partner-share-empty]')).toBeNull()
    expect(host.querySelector('[data-partner-share-field-unknown]')?.textContent).toMatch(
      /could not be read/i
    )
  })

  it('does not read the record or its relations to work out field shares', async () => {
    const { calls } = await mount()
    expect(
      calls.some((c) => c.path.startsWith('/items/') || c.path.startsWith('/collections/'))
    ).toBe(false)
  })

  it('keeps the Share form pinned to the popover bottom so a phone reaches the button', async () => {
    const { host } = await mount()
    const form = host.querySelector('[data-partner-share-add]')
    expect(form?.className).toMatch(/\bsticky\b/)
    expect(form?.className).toMatch(/\bbottom-0\b/)
  })
})
