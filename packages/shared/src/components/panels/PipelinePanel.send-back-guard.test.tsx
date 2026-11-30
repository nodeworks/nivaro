// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { PipelineTransitionButtons } from './PipelinePanel'

// HQ26-81459 (2026-11-30): a record at Level 1 with an empty required Description could not
// be sent back — the form's required-field check ran before every move, and Description is
// locked at Level 1. The panel now tells the form which moves are send backs, and the form
// skips the check for those.

type Cmd = { _method: string; _path: string; _body?: Record<string, unknown> }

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
  document.body.innerHTML = ''
})

const STATES = [
  { id: 'S-START', key: 'started', label: 'Started', color: null, sort: 0 },
  { id: 'S-L1', key: 'l1', label: 'Level 1', color: null, sort: 1 },
  { id: 'S-L2', key: 'l2', label: 'Level 2', color: null, sort: 2 }
]
const INSTANCE = {
  instance: {
    id: 'i-1',
    current_state: 'S-L1',
    current_state_obj: STATES[1],
    completed_at: null
  },
  states: STATES,
  available_transitions: [
    {
      id: 't-back',
      label: 'Send Back',
      from_state: 'S-L1',
      to_state: 'S-START',
      comment_mode: 'none'
    },
    {
      id: 't-approve',
      label: 'Approve',
      from_state: 'S-L1',
      to_state: 'S-L2',
      comment_mode: 'none'
    }
  ],
  all_transitions: [],
  history: [],
  binding: { id: 1, template: 'tpl', collection: 'workflows', state_field: null }
}

function render(onBeforeTransition: (move?: { sendBack: boolean }) => boolean) {
  const calls: Cmd[] = []
  const client = {
    url: '',
    getToken: () => null,
    request: vi.fn(async (cmd: Cmd) => {
      calls.push(cmd)
      if (cmd._path.startsWith('/pipelines/instance/') && cmd._method === 'GET')
        return { data: INSTANCE }
      return { data: { ok: true } }
    })
  } as unknown as NivaroClient
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client}>
          <PipelineTransitionButtons
            collection='workflows'
            item='381459'
            onBeforeTransition={onBeforeTransition}
          />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  return { calls }
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 40 && !ok(); i++) await act(() => new Promise((r) => setTimeout(r, 10)))
}
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined

describe('the form guard learns which moves are send backs', () => {
  it('Send Back passes sendBack: true', async () => {
    const guard = vi.fn(() => false)
    render(guard)
    await until(() => !!button('Send Back'))
    await act(async () => button('Send Back')?.click())
    await until(() => guard.mock.calls.length > 0)
    expect(guard).toHaveBeenCalledWith({ sendBack: true })
  })

  it('a forward move passes sendBack: false', async () => {
    const guard = vi.fn(() => false)
    render(guard)
    await until(() => !!button('Approve'))
    await act(async () => button('Approve')?.click())
    await until(() => guard.mock.calls.length > 0)
    expect(guard).toHaveBeenCalledWith({ sendBack: false })
  })
})
