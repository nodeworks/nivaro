// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { TeamsView } from './TeamsView'

// core.teams.manage (Task 19): a holder manages teams and members (canManage) but never gets the
// administrators' suggested teams or team scopes (canAdminister).
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLElement | null = null

async function mount(props: { canManage: boolean; canAdminister?: boolean }) {
  const calls: string[] = []
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: { _path: string }) => {
      calls.push(cmd._path)
      return { data: [] }
    })
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root = createRoot(host as HTMLElement)
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <TeamsView {...props} />
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
  for (let i = 0; i < 3; i++) await act(async () => new Promise((r) => setTimeout(r, 10)))
  return calls
}

const text = () => host?.textContent ?? ''

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
})

describe('TeamsView and core.teams.manage', () => {
  it('a holder: New team, no Suggested teams', async () => {
    await mount({ canManage: true, canAdminister: false })
    expect(text()).toContain('New team')
    expect(text()).not.toContain('Suggested teams')
  })

  it('an administrator (canAdminister defaults to canManage): both', async () => {
    await mount({ canManage: true })
    expect(text()).toContain('Suggested teams')
  })
})
