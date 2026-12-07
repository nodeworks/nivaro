// @vitest-environment jsdom
import type { NivaroClient } from '@nivaro/sdk'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The recorder's command base (`pathBase`): a partner portal records through
 * /api/partner/telemetry/replay, and an events answer of `{ ok: false }` (the partner doorway has
 * no 409) stops the recorder like a 409 does. Plus the `@nivaro/react/telemetry` entry's import
 * graph: no CSS, no components.
 */

const rr = vi.hoisted(() => ({
  emit: null as ((event: unknown) => void) | null,
  stop: vi.fn()
}))
vi.mock('rrweb', () => {
  const record = Object.assign(
    (opts: { emit: (event: unknown) => void }) => {
      rr.emit = opts.emit
      return rr.stop
    },
    { addCustomEvent: vi.fn(), takeFullSnapshot: vi.fn() }
  )
  return { record }
})

import {
  DEFAULT_REPLAY_PATH_BASE,
  eventsAccepted,
  useSessionRecorder,
  withReplayPathBase
} from './useSessionRecorder'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Cmd = { _method?: string; _path?: string }
const PARTNER = '/partner/telemetry/replay'

function fakeClient(base: string, eventsAnswer: unknown = { data: { ok: true } }) {
  const calls: string[] = []
  const bodies: Array<{ path: string; body: unknown }> = []
  const client = {
    request: vi.fn(async (cmd: Cmd & { _body?: unknown }) => {
      calls.push(`${cmd._method} ${cmd._path}`)
      bodies.push({ path: String(cmd._path), body: cmd._body })
      if (cmd._path === `${base}/enabled`) return { data: { enabled: true } }
      if (cmd._path === `${base}/start`) return { data: { id: 'R1' } }
      if (cmd._path?.endsWith('/events')) return eventsAnswer
      return { data: { ended: true } }
    })
  }
  return { client: client as unknown as NivaroClient, calls, bodies }
}

type Signals = NonNullable<Parameters<typeof useSessionRecorder>[0]>['autoRecordSignals']
function Recorder({
  client,
  pathBase,
  signals
}: {
  client: NivaroClient
  pathBase?: string
  signals?: Signals
}) {
  useSessionRecorder({ client, app: 'test', pathBase, autoRecordSignals: signals })
  return null
}

const flushPromises = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

let root: Root | null = null
let host: HTMLDivElement | null = null
beforeEach(() => {
  rr.emit = null
  rr.stop.mockClear()
  sessionStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
})
afterEach(() => {
  act(() => root?.unmount())
  root = null
  host?.remove()
})

async function mount(client: NivaroClient, pathBase?: string, signals?: Signals) {
  root = createRoot(host as HTMLDivElement)
  await act(async () => {
    root?.render(createElement(Recorder, { client, pathBase, signals }))
    await flushPromises()
  })
  await act(async () => {
    await flushPromises()
  })
}

async function hide() {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
  })
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
}

describe('useSessionRecorder pathBase', () => {
  it('pathBase sends start and events to /partner/telemetry/replay', async () => {
    const { client, calls } = fakeClient(PARTNER)
    await mount(client, PARTNER)
    rr.emit?.({ type: 2, timestamp: 1 })
    await hide()
    expect(calls).toContain(`GET ${PARTNER}/enabled`)
    expect(calls).toContain(`POST ${PARTNER}/start`)
    expect(calls).toContain(`POST ${PARTNER}/R1/events`)
    expect(calls.some((c) => c.includes('/session-recordings'))).toBe(false)
    act(() => root?.unmount())
    root = null
    await flushPromises()
    expect(calls).toContain(`POST ${PARTNER}/R1/end`)
  })

  it('default pathBase keeps /session-recordings', async () => {
    const { client, calls } = fakeClient(DEFAULT_REPLAY_PATH_BASE)
    await mount(client)
    rr.emit?.({ type: 2, timestamp: 1 })
    await hide()
    expect(calls).toContain('GET /session-recordings/enabled')
    expect(calls).toContain('POST /session-recordings/start')
    expect(calls).toContain('POST /session-recordings/R1/events')
  })

  it('ok:false daily_cap stops the recorder', async () => {
    const { client, calls } = fakeClient(PARTNER, { data: { ok: false, reason: 'daily_cap' } })
    await mount(client, PARTNER)
    rr.emit?.({ type: 2, timestamp: 1 })
    await hide()
    const posts = () => calls.filter((c) => c.endsWith('/events')).length
    expect(posts()).toBe(1)
    expect(rr.stop).toHaveBeenCalled()
    rr.emit?.({ type: 3, timestamp: 2 })
    await hide()
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'))
      await flushPromises()
    })
    expect(posts()).toBe(1)
    act(() => root?.unmount())
    root = null
    await flushPromises()
    expect(calls.filter((c) => c.endsWith('/end'))).toEqual([])
  })

  it('withReplayPathBase and eventsAccepted', () => {
    const c = { _method: 'POST' as const, _path: '/session-recordings/R9/events' }
    expect(withReplayPathBase(c, PARTNER)._path).toBe(`${PARTNER}/R9/events`)
    expect(withReplayPathBase(c, DEFAULT_REPLAY_PATH_BASE)).toBe(c)
    expect(eventsAccepted({ data: { ok: true } })).toBe(true)
    expect(eventsAccepted({ data: { ok: true, duplicate: true } })).toBe(true)
    expect(eventsAccepted(null)).toBe(true)
    expect(eventsAccepted({ data: { ok: false, reason: 'off' } })).toBe(false)
  })
})

describe('a partner session is recorded whole, like a staff session', () => {
  it('records the whole session across page changes into one recording', async () => {
    const { client, calls, bodies } = fakeClient(PARTNER)
    await mount(client, PARTNER)
    rr.emit?.({ type: 2, timestamp: 1 })
    window.history.pushState({}, '', '/bids/42')
    window.dispatchEvent(new PopStateEvent('popstate'))
    rr.emit?.({ type: 3, timestamp: 2 })
    await hide()
    window.history.pushState({}, '', '/team')
    window.dispatchEvent(new PopStateEvent('popstate'))
    rr.emit?.({ type: 3, timestamp: 3 })
    await hide()
    expect(calls.filter((c) => c.endsWith('/start'))).toEqual([`POST ${PARTNER}/start`])
    const posts = bodies.filter((b) => b.path === `${PARTNER}/R1/events`)
    expect(posts.length).toBeGreaterThanOrEqual(2)
    const seqs = posts.map((p) => (p.body as { seq: number }).seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    const events = posts.flatMap((p) => (p.body as { events: unknown[] }).events)
    expect(events).toHaveLength(3)
    window.history.pushState({}, '', '/')
  })

  it('a reload in the same tab continues the same recording (no new start)', async () => {
    sessionStorage.setItem(
      'nvr_replay_resume:test',
      JSON.stringify({
        recordingId: 'R-PREV',
        nextSeq: 4,
        startedAt: Date.now() - 60_000,
        lastActivityAt: Date.now() - 5_000
      })
    )
    const { client, calls, bodies } = fakeClient(PARTNER)
    await mount(client, PARTNER)
    rr.emit?.({ type: 2, timestamp: 1 })
    await hide()
    expect(calls.filter((c) => c.endsWith('/start'))).toEqual([])
    const post = bodies.find((b) => b.path === `${PARTNER}/R-PREV/events`)
    expect((post?.body as { seq: number }).seq).toBe(4)
  })

  it('the server-started auto recording works on the partner route', async () => {
    let fire: ((p: { signal: string; minutes?: number }) => void) | null = null
    const signals: Signals = (on) => {
      fire = on
      return () => {
        fire = null
      }
    }
    // Recording is off on the instance: only the server's signal starts one.
    const calls: string[] = []
    const bodies: Array<{ path: string; body: unknown }> = []
    const client = {
      request: vi.fn(async (cmd: Cmd & { _body?: unknown }) => {
        calls.push(`${cmd._method} ${cmd._path}`)
        bodies.push({ path: String(cmd._path), body: cmd._body })
        if (cmd._path === `${PARTNER}/enabled`) return { data: { enabled: false } }
        if (cmd._path === `${PARTNER}/start`) return { data: { id: 'AUTO1' } }
        return { data: { ok: true } }
      })
    } as unknown as NivaroClient
    await mount(client, PARTNER, signals)
    expect(fire).toBeTypeOf('function')
    await act(async () => {
      fire?.({ signal: 'rage-click', minutes: 3 })
      await flushPromises()
    })
    const start = bodies.find((b) => b.path === `${PARTNER}/start`)
    expect(start?.body).toMatchObject({ auto: true })
    expect(JSON.stringify(start?.body)).not.toContain('auto_token')
    expect(calls.some((c) => c.includes('/session-recordings'))).toBe(false)
  })

  it('without a signal feed a custom base takes no auto recording', async () => {
    const { client, calls } = fakeClient(PARTNER)
    await mount(client, PARTNER)
    expect(calls.every((c) => !c.includes('/session-recordings'))).toBe(true)
  })
})

/** node:fs, loaded at run time (this package's typecheck has no Node types). */
type Fs = { existsSync(p: string): boolean; readFileSync(p: string, enc: 'utf8'): string }
const fs = (await import(/* @vite-ignore */ `node:${'fs'}`)) as unknown as Fs

/** `spec` (./x.js, ../y.js) relative to the file `from`, as a plain path. */
function joinPath(from: string, spec: string): string {
  const parts = from.split('/').slice(0, -1)
  for (const seg of spec.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.') parts.push(seg)
  }
  return parts.join('/')
}

describe('@nivaro/react/telemetry entry', () => {
  // A plain path (this file runs under jsdom, whose URL does not resolve file: URLs).
  const entry = decodeURIComponent(import.meta.url.replace(/^file:\/\//, '')).replace(
    /\/src\/hooks\/[^/]+$/,
    '/dist/telemetry.js'
  )
  const built = fs.existsSync(entry)
  if (!built)
    console.warn(
      '[telemetry entry] dist/telemetry.js not built: the import-graph check is skipped (run `npx vite build --emptyOutDir false` in packages/react).'
    )
  it.skipIf(!built)(
    'dist/telemetry.js imports no .css and no components/ (needs a built dist/)',
    () => {
      const seen = new Set<string>()
      const stack = [entry]
      while (stack.length) {
        const f = stack.pop() as string
        if (seen.has(f)) continue
        seen.add(f)
        const src = fs.readFileSync(f, 'utf8')
        for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g))
          if (m[1].startsWith('.')) stack.push(joinPath(f, m[1]))
      }
      const files = [...seen]
      expect(files.length).toBeGreaterThan(3)
      expect(files.filter((f) => f.endsWith('.css'))).toEqual([])
      expect(files.filter((f) => /\/dist\/(.*\/)?components\//.test(f))).toEqual([])
    }
  )
})
