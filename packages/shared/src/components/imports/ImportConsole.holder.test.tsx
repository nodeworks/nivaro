// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../../context'
import { ImportConsole } from './ImportConsole'

// Special permission core.imports.run (Task 19): a holder who is not an administrator gets the
// collection imports tab and "New import"; definitions, stats and health stay with administrators
// and are never read for them.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Cmd = { _method?: string; _path: string }

function makeClient(permissions: string[]) {
  const calls: Cmd[] = []
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: Cmd) => {
      calls.push(cmd)
      if (cmd._path === '/auth/me')
        return { data: { id: 'u-1', role: 'r-1', is_admin: false, permissions } }
      if (cmd._path === '/staged-imports') return { data: [], total: 0 }
      return { data: [] }
    })
  }
  return { client, calls }
}

let root: Root | null = null
let host: HTMLElement | null = null

async function mount(isAdmin: boolean, permissions: string[]) {
  const { client, calls } = makeClient(permissions)
  host = document.createElement('div')
  document.body.appendChild(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root = createRoot(host as HTMLElement)
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin, userId: 'u-1' }}>
            <ImportConsole />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
  // Let /auth/me and the first reads settle.
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
  return calls
}

const buttons = () => [...(host?.querySelectorAll('button') ?? [])].map((b) => b.textContent ?? '')

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe('ImportConsole and core.imports.run', () => {
  it('a holder gets collection imports and New import, never definitions or stats', async () => {
    const calls = await mount(false, ['core.imports.run'])
    expect(buttons()).toContain('Collection imports')
    expect(buttons()).not.toContain('Definitions')
    expect(buttons().some((t) => t.includes('New import'))).toBe(true)
    const paths = calls.map((c) => c._path)
    expect(paths).not.toContain('/staged-imports/stats')
    expect(paths.some((p) => p.startsWith('/staged-imports/definition-health'))).toBe(false)
  })

  it('a non-holder: staged runs only, as before', async () => {
    await mount(false, [])
    expect(buttons()).not.toContain('Collection imports')
    expect(buttons().some((t) => t.includes('New import'))).toBe(false)
  })
})
