// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PartnerVisibilityCard } from './PartnerVisibilityCard'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const net = vi.hoisted(() => ({
  get: null as unknown,
  getStatus: 0,
  puts: [] as unknown[],
  putError: null as unknown
}))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('../../lib/error-toast', () => ({ toastError }))
vi.mock('../../context', async (orig) => ({
  ...(await orig<typeof import('../../context')>()),
  useNivaroClient: () => ({
    request: async (cmd: unknown) => {
      const c = cmd as { _method: string; _body?: unknown }
      if (c._method === 'PUT') {
        net.puts.push(c._body)
        if (net.putError) throw net.putError
        return { data: { visible_to_partners: true, eligible: true, label: 'Visible to vendors' } }
      }
      if (net.getStatus) throw { status: net.getStatus }
      return { data: net.get }
    }
  })
}))

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  net.puts.length = 0
  net.putError = null
  net.getStatus = 0
  toastError.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function render(props: { own?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(PartnerVisibilityCard, { userId: 'u-1', ...props })
      )
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('PartnerVisibilityCard', () => {
  it('hides for a non-admin target and for a non-admin caller', async () => {
    net.get = { visible_to_partners: false, eligible: false, label: 'Visible to vendors' }
    await render()
    expect(host.innerHTML).toBe('')
    net.getStatus = 403
    await render()
    expect(host.innerHTML).toBe('')
  })

  it('hides when the app has no partner workspace', async () => {
    net.get = {
      visible_to_partners: false,
      eligible: true,
      in_use: false,
      label: 'Visible to vendors'
    }
    await render()
    expect(host.innerHTML).toBe('')
  })

  it('saves the switch and names the noun', async () => {
    net.get = { visible_to_partners: false, eligible: true, label: 'Visible to vendors' }
    await render()
    expect(host.textContent).toContain('Visible to vendors')
    expect(host.textContent).toContain('Hidden from vendors')
    const sw = host.querySelector('[role="switch"]') as HTMLButtonElement
    await act(async () => {
      sw.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(net.puts).toEqual([{ visible_to_partners: true }])
    expect(host.textContent).toContain('Shown to vendors')
  })

  it('says plainly who still sees a hidden person: own profile and another person', async () => {
    net.get = { visible_to_partners: false, eligible: true, label: 'Visible to vendors' }
    await render({ own: true })
    expect(host.textContent).toContain(
      'Hidden from vendors, apart from organisations you work with directly.'
    )
    await render()
    expect(host.textContent).toContain(
      'Hidden from vendors, apart from organisations this person works with directly.'
    )
    expect(host.textContent).not.toContain('still shown to them')
  })

  it('a refusal goes through toastError', async () => {
    net.get = { visible_to_partners: false, eligible: true, label: 'Visible to vendors' }
    net.putError = Object.assign(new Error('Only administrators can be made visible.'), {
      status: 409,
      code: 'NOT_AN_ADMIN'
    })
    await render()
    await act(async () => {
      ;(host.querySelector('[role="switch"]') as HTMLButtonElement).click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(toastError).toHaveBeenCalled()
  })
})
