// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { RevisionsPanel } from './RevisionsPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Partner workspaces (Task 15): a timeline entry a partner made on the partner site carries the
// organisation's badge; an ordinary entry does not.

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

const rev = (id: string, extra: Record<string, unknown>) => ({
  id,
  activity: Number(id),
  collection: 'quotes',
  item: '42',
  action: 'update',
  data: { price: 10 },
  delta: { price: 10 },
  timestamp: `2026-12-0${id}T10:00:00Z`,
  user_id: `U-${id}`,
  user_email: null,
  first_name: 'Person',
  last_name: id,
  ...extra
})

describe('RevisionsPanel partner entries', () => {
  it('badges an entry with origin partner with the organisation name', async () => {
    const client = {
      url: '',
      getToken: () => null,
      request: vi.fn(async (cmd: { _path?: string }) => {
        const path = String(cmd?._path ?? '')
        if (path === '/revisions')
          return {
            data: [rev('2', { origin: 'partner', partner_org_name: 'Acme Supply' }), rev('1', {})]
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
            <RevisionsPanel collection='quotes' item='42' open onOpenChange={() => {}} />
          </NivaroProvider>
        </QueryClientProvider>
      )
    )
    for (let i = 0; i < 40 && !document.body.querySelector('[data-partner-org-badge]'); i++)
      await act(async () => new Promise((r) => setTimeout(r, 10)))
    const badges = [...document.body.querySelectorAll('[data-partner-org-badge]')]
    expect(badges).toHaveLength(1)
    expect(badges[0].textContent).toContain('Acme Supply')
  })
})
