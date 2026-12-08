// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { type ResubmissionDiffData, ResubmissionStrip } from './ResubmissionDiff'

// efp-front-end #1395: "what changed since you last sent it back" opens folded to its one-line
// summary, even when something changed; the header opens the full list.

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)))

const DIFF: ResubmissionDiffData = {
  sent_back: {
    by: 'Beth',
    by_you: false,
    at: '2026-12-07T15:00:00.000Z',
    from_label: 'Approval',
    to_label: 'Draft',
    reason: null
  },
  returned: { by: 'Sam', at: '2026-12-08T15:00:00.000Z' },
  fields: [{ field: 'title', label: 'Title', before: 'Old', after: 'New' } as never],
  lines: [],
  files: [],
  total: 1
}

describe('ResubmissionStrip', () => {
  it('opens folded even when something changed, and the header opens it', async () => {
    const client = {
      request: vi.fn(async () => ({ data: DIFF }))
    } as unknown as NivaroClient
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <NivaroProvider client={client}>
            <ResubmissionStrip collection='workflows' itemId={7} />
          </NivaroProvider>
        </QueryClientProvider>
      )
    )
    await flush()
    await flush()
    const header = host.querySelector('[data-resubmission-strip] button') as HTMLButtonElement
    expect(header).toBeTruthy()
    expect(header.getAttribute('aria-expanded')).toBe('false')
    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')
  })
})
